import crypto from 'crypto';
import { CONFIG } from '../config.js';

export class PaystackService {
  verifyWebhookSignature(body: string, signature: string): boolean {
    if (!CONFIG.paystackSecretKey) return false;
    const hash = crypto
      .createHmac('sha512', CONFIG.paystackSecretKey)
      .update(body)
      .digest('hex');
    return hash === signature;
  }
}

export const paystackService = new PaystackService();
