import express from 'express';
import cors from 'cors';
import { CONFIG, prisma } from './config.js';
import { setupBot } from './bot.js';
import { paystackService } from './services/paystackService.js';
import { setupWorker, pollXHandles, pollPendingDeposits, startBackgroundWorkers, memorySeenCache, pruneMemorySeenCache } from './worker.js';

const app = express();
app.use(cors());
app.use(express.json());

process.on('unhandledRejection', (reason, promise) => {
  console.error('[UnhandledRejection] Unhandled Promise Rejection:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('[UncaughtException] Uncaught Exception:', error);
});
const bot = setupBot();
if (CONFIG.telegramToken) {
  bot.launch().then(() => console.log('[Telegram] Bot started successfully'));
}

// Initialize BullMQ Worker & Background Keep-Alive / Settlement Workers
const worker = setupWorker(bot);
startBackgroundWorkers(bot);
console.log('[Worker] BullMQ worker & background keep-alive/settlement workers initialized');

// Unified X poller: every unique subscribed handle every 10 seconds (6-way parallel batches)
setInterval(pollXHandles, 10 * 1000);
console.log('[X-Poller] Unified 10s parallel poller armed for all active handles');

// Keep the RAM fast-path bounded without touching Redis/DB: drop codes older than 24h.
setInterval(() => {
  pruneMemorySeenCache();
  console.log(`[X-Poller] Pruned memorySeenCache -> ${memorySeenCache.size} cached code(s)`);
}, 10 * 60 * 1000);

// Schedule Polling every 20 seconds for pending Paystack deposits
setInterval(() => pollPendingDeposits(bot), 20 * 1000);

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'SportyBet Multi-User Automation Engine',
    timestamp: new Date().toISOString()
  });
});

// Paystack Callback Route for browser redirects
app.get('/api/paystack/callback', async (req, res) => {
  const reference = (req.query.reference || req.query.trxref) as string;
  if (!reference) {
    return res.send(`<html><body><h2>❌ Missing transaction reference</h2></body></html>`);
  }

  try {
    const response = await fetch(`https://api.paystack.co/transaction/verify/${reference}`, {
      headers: {
        'Authorization': `Bearer ${CONFIG.paystackSecretKey}`
      }
    });
    const data = await response.json() as any;

    if (data && data.status && data.data && data.data.status === 'success') {
      const amount = data.data.amount / 100;
      const tx = await prisma.transaction.findUnique({ where: { reference } });
      
      if (tx && tx.status === 'PENDING') {
        const user = await prisma.user.findUnique({ where: { id: tx.userId } });
        if (user) {
          // Check if this was a ₦1,000 monthly pass or regular deposit
          const isPassPayment = amount >= 1000;
          if (isPassPayment) {
            const currentExpiry = user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt).getTime() : Date.now();
            const baseTime = Math.max(Date.now(), currentExpiry);
            const newExpiry = new Date(baseTime + 30 * 24 * 60 * 60 * 1000);

            await prisma.$transaction([
              prisma.transaction.update({
                where: { reference },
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

            try {
              await bot.telegram.sendMessage(
                user.telegramId,
                `💎 *Monthly Pass Subscribed / Renewed Successfully!*\n\n` +
                `Plan: *₦1,000 / 30-Day Pass*\n` +
                `Expires At: *${newExpiry.toISOString().split('T')[0]}*\n` +
                `Reference: \`${reference}\``,
                { parse_mode: 'Markdown' }
              );
            } catch (e) {}
          } else {
            // Regular wallet deposit fallback
            await prisma.$transaction([
              prisma.transaction.update({
                where: { reference },
                data: { status: 'SUCCESS' }
              }),
              prisma.user.update({
                where: { id: user.id },
                data: { balance: { increment: amount } }
              })
            ]);

            try {
              await bot.telegram.sendMessage(
                user.telegramId,
                `✅ *Deposit Successful!*\n\n` +
                `Amount Credited: *₦${amount.toFixed(2)}*\n` +
                `Reference: \`${reference}\``,
                { parse_mode: 'Markdown' }
              );
            } catch (e) {}
          }
        }
      }

      return res.send(`
        <html>
          <body style="font-family: Arial, sans-serif; text-align: center; padding-top: 50px; background: #0f172a; color: #fff;">
            <div style="max-width: 400px; margin: auto; background: #1e293b; padding: 30px; border-radius: 12px; box-shadow: 0 4px 15px rgba(0,0,0,0.3);">
              <h1 style="color: #22c55e;">Payment Successful! 🎉</h1>
              <p>Your SportyEngine subscription / deposit has been processed successfully.</p>
              <p style="color: #94a3b8; font-size: 14px;">You can now close this window and return to Telegram.</p>
            </div>
          </body>
        </html>
      `);
    } else {
      return res.send(`
        <html>
          <body style="font-family: Arial, sans-serif; text-align: center; padding-top: 50px; background: #0f172a; color: #fff;">
            <div style="max-width: 400px; margin: auto; background: #1e293b; padding: 30px; border-radius: 12px; box-shadow: 0 4px 15px rgba(0,0,0,0.3);">
              <h1 style="color: #ef4444;">Payment Pending or Failed ⚠️</h1>
              <p>We could not verify your payment status yet for reference <code>${reference}</code>.</p>
            </div>
          </body>
        </html>
      `);
    }
  } catch (err: any) {
    console.error('[Paystack Callback] Error verifying transaction:', err);
    return res.send(`<html><body style="background: #0f172a; color: #fff; text-align: center; padding-top: 50px;"><h2>⚠️ Error verifying transaction</h2><p>${err.message}</p></body></html>`);
  }
});
app.post('/api/webhook/paystack', async (req, res) => {
  const signature = req.headers['x-paystack-signature'] as string;
  const rawBody = JSON.stringify(req.body);

  if (signature && !paystackService.verifyWebhookSignature(rawBody, signature)) {
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  const event = req.body;
  if (event && event.event === 'charge.success') {
    const data = event.data;
    const reference = data.reference;
    const amount = data.amount / 100; // convert kobo to Naira

    const tx = await prisma.transaction.findUnique({ where: { reference } });
    if (tx && tx.status === 'PENDING') {
      await prisma.$transaction([
        prisma.transaction.update({
          where: { reference },
          data: { status: 'SUCCESS' }
        }),
        prisma.user.update({
          where: { id: tx.userId },
          data: { balance: { increment: amount } }
        })
      ]);
      console.log(`[Paystack Webhook] Successfully credited ₦${amount} to user ${tx.userId}`);
    }
  }

  res.json({ received: true });
});

const PORT = CONFIG.port;
app.listen(PORT, () => {
  console.log(`[SportyBet Engine] Server running on port ${PORT}`);
});

// Graceful shutdown
process.once('SIGINT', () => {
  bot.stop('SIGINT');
  worker.close();
});
process.once('SIGTERM', () => {
  bot.stop('SIGTERM');
  worker.close();
});
