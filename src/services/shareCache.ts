import { redis } from '../config.js';
import { sportyApi } from './sportyService.js';

// In-flight request deduplication map
const inFlightShareResolves = new Map<string, Promise<any>>();

export async function resolveShareCodeCached(shareCode: string, country = 'ng'): Promise<any> {
  const cacheKey = `share_code:${country}:${shareCode}`;
  
  // 1. Check Redis cache first (10s TTL)
  const cached = await redis.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch {}
  }

  // 2. Check in-flight deduplication
  if (inFlightShareResolves.has(cacheKey)) {
    return inFlightShareResolves.get(cacheKey);
  }

  // 3. Resolve from SportyBet API
  const promise = (async () => {
    try {
      const result = await sportyApi.resolveShareCode(shareCode);
      if (result && result.success) {
        await redis.set(cacheKey, JSON.stringify(result), 'EX', 10);
      }
      return result;
    } finally {
      inFlightShareResolves.delete(cacheKey);
    }
  })();

  inFlightShareResolves.set(cacheKey, promise);
  return promise;
}

export async function placeOrderWithResilience(params: {
  phone: string;
  sessionToken: string;
  bookingCode: string;
  stake: number;
  preferFlex?: boolean;
}): Promise<any> {
  let attempts = 0;
  const maxAttempts = 3;

  while (attempts < maxAttempts) {
    attempts++;
    try {
      const res = await sportyApi.placeOrder(params);
      if (res.success) {
        return res;
      }

      // Check for odds changed or error 4300 / 4004 / odds update
      const errStr = JSON.stringify(res.raw || res.error || '');
      if (errStr.includes('4300') || errStr.includes('odds') || errStr.includes('changed') || errStr.includes('price')) {
        console.warn(`[Order Resilience] Odds changed or error 4300 on attempt ${attempts} for code ${params.bookingCode}. Retrying...`);
        if (attempts < maxAttempts) {
          await new Promise(r => setTimeout(r, 1000));
          continue;
        }
      }

      return res;
    } catch (err: any) {
      const errStr = err?.message || '';
      if ((errStr.includes('4300') || errStr.includes('odds') || errStr.includes('changed')) && attempts < maxAttempts) {
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      if (attempts >= maxAttempts) {
        return { success: false, error: errStr };
      }
    }
  }

  return { success: false, error: 'Max attempts reached for placeOrderWithResilience' };
}
