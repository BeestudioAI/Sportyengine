import express from 'express';
import cors from 'cors';
import { CONFIG, prisma } from './config.js';
import { setupBot } from './bot.js';
import { paystackService } from './services/paystackService.js';
import { setupWorker, pollXHandles } from './worker.js';

const app = express();
app.use(cors());
app.use(express.json());

// Initialize Telegram Bot
const bot = setupBot();
if (CONFIG.telegramToken) {
  bot.launch().then(() => console.log('[Telegram] Bot started successfully'));
}

// Initialize BullMQ Worker
const worker = setupWorker(bot);
console.log('[Worker] BullMQ worker initialized');

// Schedule Polling every 2 minutes
setInterval(pollXHandles, 2 * 60 * 1000);

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'SportyBet Multi-User Automation Engine',
    timestamp: new Date().toISOString()
  });
});

// Paystack Webhook for automated deposits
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
