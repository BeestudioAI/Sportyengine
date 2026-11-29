import { PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import dotenv from 'dotenv';

dotenv.config();

export const prisma = new PrismaClient();

export const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  maxRetriesPerRequest: null
});

export const CONFIG = {
  port: process.env.PORT || 7860,
  telegramToken: process.env.TELEGRAM_BOT_TOKEN || '',
  paystackSecretKey: process.env.PAYSTACK_SECRET_KEY || '',
  sportyOperId: process.env.SPORTY_OPER_ID || 'ng',
  sportyClientId: process.env.SPORTY_CLIENT_ID || 'web',
  xAuthToken: process.env.X_AUTH_TOKEN || '',
  xCt0: process.env.X_CT0 || '',
  adminTelegramIds: (process.env.ADMIN_TELEGRAM_IDS || '').split(',').map(id => id.trim()).filter(Boolean)
};
