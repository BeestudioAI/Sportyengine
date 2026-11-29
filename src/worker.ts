import { Queue, Worker } from 'bullmq';
import { redis, CONFIG, prisma } from './config.js';
import { twitterScraper } from './services/twitterService.js';
import { sportyApi } from './services/sportyService.js';
import { Telegraf } from 'telegraf';

export const betQueue = new Queue('sporty-bet-queue', { connection: redis });

// Background Worker: Polling X handles & executing automated bets with Prisma atomic transaction
export function setupWorker(bot: Telegraf) {
  const worker = new Worker(
    'sporty-bet-queue',
    async (job) => {
      const { bookingCode, xHandle, tweetId } = job.data;
      console.log(`[Worker] Processing booking code ${bookingCode} from @${xHandle}`);

      // 1. Find all active subscribers for this handle
      const subscriptions = await prisma.subscription.findMany({
        where: { xHandle, isActive: true },
        include: { user: { include: { wallets: true } } }
      });

      for (const sub of subscriptions) {
        const user = sub.user;
        if (!user.isActive) continue;

        const wallet = user.wallets.find(w => w.isActive);
        const stakeAmount = Number(user.stake);
        const balanceNum = Number(user.balance);

        if (!wallet || !wallet.phone) {
          console.log(`[Worker] User ${user.telegramId} has no linked SportyBet wallet.`);
          continue;
        }

        if (balanceNum < stakeAmount) {
          console.log(`[Worker] User ${user.telegramId} has insufficient balance (₦${balanceNum} < ₦${stakeAmount})`);
          try {
            await bot.telegram.sendMessage(
              user.telegramId,
              `⚠️ *Insufficient Wallet Balance*\n\n` +
              `Detected booking code \`${bookingCode}\` from *@${xHandle}*, but your wallet balance is ₦${balanceNum.toFixed(2)} (Stake: ₦${stakeAmount.toFixed(2)}).\n` +
              `Please deposit funds using \`/deposit <amount>\``,
              { parse_mode: 'Markdown' }
            );
          } catch (e) {}
          continue;
        }

        // 2. Resolve share code first to verify odds & outcomes
        const shareRes = await sportyApi.resolveShareCode(bookingCode);
        if (!shareRes.success) {
          console.log(`[Worker] Invalid/expired booking code ${bookingCode}: ${shareRes.error}`);
          continue;
        }

        const totalOdds = shareRes.totalOdds || 2.0;
        const potentialWin = stakeAmount * totalOdds;

        // 3. Execute atomic Prisma transaction: deduct balance & create pending bet
        let placedBet: any;
        try {
          placedBet = await prisma.$transaction(async (tx) => {
            // Re-verify balance atomically
            const freshUser = await tx.user.findUnique({ where: { id: user.id } });
            if (!freshUser || Number(freshUser.balance) < stakeAmount) {
              throw new Error('Insufficient balance during atomic transaction');
            }

            // Deduct balance
            await tx.user.update({
              where: { id: user.id },
              data: { balance: { decrement: stakeAmount } }
            });

            // Create bet record
            return await tx.bet.create({
              data: {
                userId: user.id,
                bookingCode,
                stake: stakeAmount,
                potentialWin,
                status: 'PENDING'
              }
            });
          });
        } catch (txErr: any) {
          console.error(`[Worker] Atomic transaction failed for user ${user.telegramId}:`, txErr.message);
          continue;
        }

        // 4. Place order on SportyBet API
        const orderRes = await sportyApi.placeOrder({
          bookingCode,
          stake: stakeAmount,
          phone: wallet.phone,
          sessionToken: wallet.sessionData || undefined
        });

        if (orderRes.success) {
          await prisma.bet.update({
            where: { id: placedBet.id },
            data: { status: 'PLACED', sportyOrderId: orderRes.orderId }
          });

          console.log(`[Worker] ✅ Bet placed successfully! Order ID: ${orderRes.orderId}`);
          try {
            await bot.telegram.sendMessage(
              user.telegramId,
              `🎯 *SportyBet Auto-Bet Placed Successfully!*\n\n` +
              `• Code: \`${bookingCode}\`\n` +
              `• Source: *@${xHandle}*\n` +
              `• Stake: *₦${stakeAmount.toFixed(2)}*\n` +
              `• Total Odds: *${totalOdds.toFixed(2)}*\n` +
              `• Potential Win: *₦${potentialWin.toFixed(2)}*\n` +
              `• Order ID: \`${orderRes.orderId}\`\n` +
              `• Remaining Balance: *₦${(balanceNum - stakeAmount).toFixed(2)}*`,
              { parse_mode: 'Markdown' }
            );
          } catch (e) {}
        } else {
          // Refund balance on failure
          await prisma.$transaction([
            prisma.user.update({
              where: { id: user.id },
              data: { balance: { increment: stakeAmount } }
            }),
            prisma.bet.update({
              where: { id: placedBet.id },
              data: { status: 'FAILED', errorReason: orderRes.error }
            })
          ]);

          console.log(`[Worker] ❌ Bet placement failed: ${orderRes.error}. Balance refunded.`);
          try {
            await bot.telegram.sendMessage(
              user.telegramId,
              `❌ *SportyBet Auto-Bet Failed & Refunded*\n\n` +
              `Code: \`${bookingCode}\`\n` +
              `Reason: ${orderRes.error}\n` +
              `Your ₦${stakeAmount.toFixed(2)} stake has been refunded to your wallet.`,
              { parse_mode: 'Markdown' }
            );
          } catch (e) {}
        }
      }
    },
    { connection: redis, concurrency: 5 }
  );

  worker.on('completed', (job) => {
    console.log(`[Worker] Job ${job.id} completed.`);
  });

  worker.on('failed', (job, err) => {
    console.error(`[Worker] Job ${job?.id} failed:`, err.message);
  });

  return worker;
}

// Scheduled Polling Job: checks X handles every 2 minutes
export async function pollXHandles() {
  try {
    const activeSubs = await prisma.subscription.findMany({
      where: { isActive: true },
      select: { xHandle: true },
      distinct: ['xHandle']
    });

    for (const sub of activeSubs) {
      const handle = sub.xHandle;
      const tweets = await twitterScraper.fetchUserTweets(handle);
      for (const tweet of tweets) {
        const codes = twitterScraper.extractBookingCodes(tweet.text);
        for (const code of codes) {
          const existing = await prisma.processedCode.findUnique({
            where: { bookingCode: code }
          });

          if (!existing) {
            await prisma.processedCode.create({
              data: { bookingCode: code, xHandle: handle, tweetId: tweet.id }
            });

            await betQueue.add('place-bet', {
              bookingCode: code,
              xHandle: handle,
              tweetId: tweet.id
            });
            console.log(`[Poller] Found new booking code ${code} from @${handle}. Enqueued.`);
          }
        }
      }
    }
  } catch (err: any) {
    console.error('[Poller] Error polling X handles:', err.message);
  }
}
