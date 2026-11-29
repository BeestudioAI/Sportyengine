import { Queue, Worker } from 'bullmq';
import { redis, CONFIG, prisma } from './config.js';
import { twitterScraper } from './services/twitterService.js';
import { sportyApi } from './services/sportyService.js';
import { Telegraf } from 'telegraf';

export const betQueue = new Queue('sporty-bet-queue', { connection: redis });

// Background Worker: Polling X handles & executing automated bets with entitlement checks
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

      if (subscriptions.length === 0) {
        console.log(`[Worker] No active subscribers found for @${xHandle}`);
        return;
      }

      // 2. Resolve share code first to verify odds & outcomes
      const shareResult = await sportyApi.resolveShareCode(bookingCode);
      if (!shareResult.success) {
        console.log(`[Worker] Failed to resolve booking code ${bookingCode}: ${shareResult.error}`);
        return;
      }

      const totalOdds = shareResult.totalOdds || 1.0;

      // 3. Process each subscriber with entitlement check
      for (const sub of subscriptions) {
        const user = sub.user;

        // Entitlement check: not blocked AND (free pass OR active subscription)
        const now = new Date();
        const hasValidSub = user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) > now;
        const isEntitled = !user.isBlocked && (user.isFreePass || hasValidSub);

        if (!isEntitled) {
          console.log(`[Worker] User ${user.telegramId} subscription expired or blocked. Skipping.`);
          continue;
        }

        const stakeNum = Number(user.stake);
        const balanceNum = Number(user.balance);

        if (balanceNum < stakeNum) {
          console.log(`[Worker] User ${user.telegramId} has insufficient balance (₦${balanceNum}) for stake (₦${stakeNum})`);
          try {
            await bot.telegram.sendMessage(
              user.telegramId,
              `⚠️ *Insufficient Wallet Balance*\n\n` +
              `Booking code \`${bookingCode}\` was detected from *@${xHandle}* (Odds: *${totalOdds.toFixed(2)}*), but your wallet balance is ₦${balanceNum.toFixed(2)} (Stake: ₦${stakeNum.toFixed(2)}).\n\n` +
              `Please deposit funds using \`/deposit <amount>\``,
              { parse_mode: 'Markdown' }
            );
          } catch (e) {}
          continue;
        }

        const wallet = user.wallets[0];
        if (!wallet || !wallet.isActive) {
          console.log(`[Worker] User ${user.telegramId} has no active SportyBet wallet linked.`);
          continue;
        }

        // Execute transaction: deduct balance and record bet
        try {
          const betRecord = await prisma.$transaction(async (tx) => {
            const freshUser = await tx.user.findUnique({ where: { id: user.id } });
            if (!freshUser || Number(freshUser.balance) < stakeNum) {
              throw new Error('Insufficient balance at transaction time');
            }

            // Deduct balance
            await tx.user.update({
              where: { id: user.id },
              data: {
                balance: { decrement: stakeNum },
                totalBetsPlaced: { increment: 1 }
              }
            });

            // Create bet log & bet record
            await tx.betRecord.create({
              data: {
                userId: user.id,
                bookingCode,
                handle: xHandle,
                stake: stakeNum,
                status: 'PLACED'
              }
            });

            return await tx.bet.create({
              data: {
                userId: user.id,
                bookingCode,
                stake: stakeNum,
                potentialWin: stakeNum * totalOdds,
                status: 'PENDING'
              }
            });
          });

          // Place order via SportyBet API using user session cookie
          const orderResult = await sportyApi.placeOrder({
            phone: wallet.phone || '',
            sessionToken: wallet.encryptedPin || wallet.sessionData || '',
            bookingCode,
            stake: stakeNum
          });

          if (orderResult.success) {
            await prisma.bet.update({
              where: { id: betRecord.id },
              data: { status: 'PLACED', sportyOrderId: orderResult.orderId }
            });

            await prisma.betRecord.updateMany({
              where: { userId: user.id, bookingCode, status: 'PLACED' },
              data: { sportyBetRef: orderResult.orderId }
            });

            await bot.telegram.sendMessage(
              user.telegramId,
              `🎯 *Automated Bet Placed Successfully!*\n\n` +
              `📦 Booking Code: \`${bookingCode}\`\n` +
              `📡 Source: *@${xHandle}*\n` +
              `📈 Total Odds: *${totalOdds.toFixed(2)}*\n` +
              `💵 Stake: *₦${stakeNum.toFixed(2)}*\n` +
              `🏆 Potential Win: *₦{(stakeNum * totalOdds).toFixed(2)}*\n` +
              `🆔 Order ID: \`${orderResult.orderId}\``,
              { parse_mode: 'Markdown' }
            );
          } else {
            // Refund user balance on failure
            await prisma.$transaction([
              prisma.user.update({
                where: { id: user.id },
                data: { balance: { increment: stakeNum } }
              }),
              prisma.bet.update({
                where: { id: betRecord.id },
                data: { status: 'FAILED', errorReason: orderResult.error }
              })
            ]);

            await prisma.betRecord.updateMany({
              where: { userId: user.id, bookingCode, status: 'PLACED' },
              data: { status: 'FAILED' }
            });

            await bot.telegram.sendMessage(
              user.telegramId,
              `❌ *Bet Placement Failed*\n\n` +
              `Booking Code: \`${bookingCode}\`\n` +
              `Reason: \`${orderResult.error || 'API Rejected'}\`\n\n` +
              `Your stake of ₦${stakeNum.toFixed(2)} has been refunded to your wallet.`,
              { parse_mode: 'Markdown' }
            );
          }
        } catch (err: any) {
          console.error(`[Worker] Error processing bet for user ${user.telegramId}:`, err.message);
        }
      }
    },
    { connection: redis }
  );

  worker.on('completed', (job) => {
    console.log(`[Worker] Job ${job.id} completed.`);
  });

  worker.on('failed', (job, err) => {
    console.error(`[Worker] Job ${job?.id} failed:`, err.message);
  });

  return worker;
}

// Background Polling Job: checks pending Paystack deposits / subscriptions every 20 seconds
export async function pollPendingDeposits(bot: Telegraf) {
  try {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    const pendingTxs = await prisma.transaction.findMany({
      where: {
        gateway: 'paystack',
        status: 'PENDING',
        createdAt: { gte: tenMinutesAgo }
      },
      include: { user: true }
    });

    for (const tx of pendingTxs) {
      try {
        const response = await fetch(`https://api.paystack.co/transaction/verify/${tx.reference}`, {
          headers: {
            'Authorization': `Bearer ${CONFIG.paystackSecretKey}`
          }
        });
        const data = await response.json() as any;

        if (data && data.status && data.data && data.data.status === 'success') {
          const amount = data.data.amount / 100;
          
          const currentTx = await prisma.transaction.findUnique({ where: { reference: tx.reference } });
          if (currentTx && currentTx.status === 'PENDING') {
            const user = tx.user;
            if (user) {
              const isPassPayment = amount >= 1000;
              if (isPassPayment) {
                const currentExpiry = user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt).getTime() : Date.now();
                const baseTime = Math.max(Date.now(), currentExpiry);
                const newExpiry = new Date(baseTime + 30 * 24 * 60 * 60 * 1000);

                await prisma.$transaction([
                  prisma.transaction.update({
                    where: { reference: tx.reference },
                    data: { status: 'SUCCESS' }
                  }),
                  prisma.user.update({
                    where: { id: user.id },
                    data: {
                      subscriptionPlan: 'MONTHLY_1000',
                      subscriptionExpiresAt: newExpiry
                    }
                  })
                ]);

                if (user.telegramId) {
                  await bot.telegram.sendMessage(
                    user.telegramId,
                    `💎 *Monthly Pass Verified & Activated!* 🎉\n\n` +
                    `Plan: *₦1,000 / 30-Day Pass*\n` +
                    `Expires At: *${newExpiry.toISOString().split('T')[0]}*\n` +
                    `Reference: \`${tx.reference}\``,
                    { parse_mode: 'Markdown' }
                  );
                }
              } else {
                await prisma.$transaction([
                  prisma.transaction.update({
                    where: { reference: tx.reference },
                    data: { status: 'SUCCESS' }
                  }),
                  prisma.user.update({
                    where: { id: user.id },
                    data: { balance: { increment: amount } }
                  })
                ]);

                if (user.telegramId) {
                  await bot.telegram.sendMessage(
                    user.telegramId,
                    `✅ *Deposit Verified & Credited!*\n\n` +
                    `Amount: *₦${amount.toFixed(2)}*\n` +
                    `Reference: \`${tx.reference}\``,
                    { parse_mode: 'Markdown' }
                  );
                }
              }
            }
            console.log(`[Deposit Poller] Successfully verified pending transaction ${tx.reference}`);
          }
        }
      } catch (err: any) {
        console.error(`[Deposit Poller] Error verifying ${tx.reference}:`, err.message);
      }
    }
  } catch (err: any) {
    console.error('[Deposit Poller] Error fetching pending transactions:', err.message);
  }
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
