import { Queue, Worker } from 'bullmq';
import { redis, CONFIG, prisma } from './config.js';
import { twitterScraper } from './services/twitterService.js';
import { sportyApi } from './services/sportyService.js';
import { hasActiveSubscription } from './bot.js';
import { Telegraf } from 'telegraf';

export const betQueue = new Queue('sporty-bet-queue', {
  connection: redis,
  defaultJobOptions: {
    removeOnComplete: { age: 86400, count: 500 },
    removeOnFail: { age: 86400, count: 500 }
  }
});

import { resolveShareCodeCached, placeOrderWithResilience } from './services/shareCache.js';

let isPollingActive = false;

// Background Worker: Polling X handles & executing automated bets with concurrency 15 and per-user Redis lock
export function setupWorker(bot: Telegraf) {
  const worker = new Worker(
    'sporty-bet-queue',
    async (job) => {
      const { bookingCode, xHandle, tweetId, userId, preloadedSlipKey } = job.data;
      let preloadedShare: any = job.data.preloadedShare || null;
      if (!preloadedShare && preloadedSlipKey) {
        try {
          const cachedSlip = await redis.get(preloadedSlipKey);
          if (cachedSlip) preloadedShare = JSON.parse(cachedSlip);
        } catch (slipReadErr: any) {
          console.log(`[Worker] Slip cache read failed for ${bookingCode}: ${slipReadErr.message}`);
        }
      }
      console.log(`[Worker] Processing booking code ${bookingCode} from @${xHandle} for user ${userId || 'all'}`);

      const lockUserId = userId || 'global';
      const userLockKey = `user_bet_lock:${lockUserId}`;
      const acquired = await redis.set(userLockKey, 'locked', 'EX', 15, 'NX');
      if (!acquired) {
        console.log(`[Worker] User/Account ${lockUserId} locked by active bet execution.`);
        throw new Error('User locked by concurrent bet');
      }

      try {
        let subscriptions: any[] = [];
        if (userId) {
          const subRecord = await prisma.subscription.findFirst({
            where: { userId, isActive: true },
            include: { user: { include: { wallets: true } } }
          });
          if (subRecord) {
            const normalizedSubHandle = subRecord.xHandle.replace(/^@+/, '').trim().toLowerCase();
            const normalizedTargetHandle = xHandle.replace(/^@+/, '').trim().toLowerCase();
            if (normalizedSubHandle === normalizedTargetHandle) subscriptions = [subRecord];
          }
        }

        if (subscriptions.length === 0) {
          const allActiveSubs = await prisma.subscription.findMany({
            where: { isActive: true },
            include: { user: { include: { wallets: true } } }
          });
          const normalizedTarget = xHandle.replace(/^@+/, '').trim().toLowerCase();
          subscriptions = allActiveSubs.filter(s => s.xHandle.replace(/^@+/, '').trim().toLowerCase() === normalizedTarget);
        }

        if (subscriptions.length === 0) {
          console.log(`[Worker] No active subscribers found for @${xHandle} (userId=${userId || 'none'})`);
          return;
        }

        // 2. Resolve share code first to verify odds & outcomes
      const shareResult = (preloadedShare && preloadedShare.success && preloadedShare.raw?.data?.ticket)
        ? preloadedShare
        : await sportyApi.resolveShareCode(bookingCode);
      if (!shareResult.success) {
        console.log(`[Worker] Failed to resolve booking code ${bookingCode}: ${shareResult.error}`);
        return;
      }

      const totalOdds = shareResult.totalOdds || 1.0;

      // 3. Process each subscriber with unified entitlement check
      for (const sub of subscriptions) {
        const user = sub.user;
        const isEntitled = hasActiveSubscription(user, user.telegramId);

        if (!isEntitled) {
          console.log(`[Worker] User ${user.telegramId} subscription expired or blocked. Skipping.`);
          continue;
        }

        // Per-user Redis deduplication check
        const userDedupeKey = `seen:bet:${user.id}:${xHandle}:${bookingCode}`;
        const alreadyProcessed = await redis.get(userDedupeKey);
        if (alreadyProcessed) {
          continue;
        }
        await redis.set(userDedupeKey, '1', 'EX', 86400); // 24h dedup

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

          // Place order via SportyBet API using user session cookie and flex preference
          const orderResult = await sportyApi.placeOrder({
            phone: wallet.phone || '',
            sessionToken: wallet.encryptedPin || wallet.sessionData || '',
            bookingCode,
            stake: stakeNum,
            preferFlex: user.flexMode,
            userId: user.id,
            preloadedShare: shareResult
          } as any);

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
              `🏆 Potential Win: *₦${(stakeNum * totalOdds).toFixed(2)}*\n` +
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
      } finally {
        await redis.del(userLockKey);
      }
    },
    { connection: redis, concurrency: 40, drainDelay: 15, stalledInterval: 120000 }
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

// Scheduled Polling Job: concurrent multi-user fan-out polling with Promise.allSettled and 10s timeout / rate limit backoff
const inMemoryProcessedImages = new Set<string>();

async function isImageProcessed(imageUrl: string): Promise<boolean> {
  try {
    const key = 'ocr_v2:seen_img:' + imageUrl;
    const exists = await redis.get(key);
    if (exists) return true;
    if (inMemoryProcessedImages.has(imageUrl)) return true;
    return false;
  } catch (e) {
    if (inMemoryProcessedImages.has(imageUrl)) return true;
    return false;
  }
}

async function markImageProcessed(imageUrl: string): Promise<void> {
  try {
    const key = 'ocr_v2:seen_img:' + imageUrl;
    await redis.set(key, '1', 'EX', 7 * 86400, 'NX');
    inMemoryProcessedImages.add(imageUrl);
  } catch (e) {
    inMemoryProcessedImages.add(imageUrl);
  }
}

function isExcludedPost(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes('bet9ja') || lower.includes('#bet9jacode') || lower.includes('stake.com');
}

function isValidSportyCode(token: string, isOcr: boolean = false): boolean {
  if (!/^[A-Z0-9]{6}$/.test(token)) return false;
  if (token === 'NONE' || token === 'NULL') return false;
  if (!isOcr) {
    const hasLetter = /[A-Z]/.test(token);
    const hasDigit = /[0-9]/.test(token);
    if (!hasLetter || !hasDigit) return false;
  }
  const commonWords = ['SUNDAY', 'MONDAY', 'BETWAY', 'BET9JA', 'PREMIER', 'TELEGRAM', 'WINNER', 'FOOTBALL'];
  if (commonWords.includes(token)) return false;
  return true;
}

// Unified poller: every unique subscribed handle is polled equally on one 10s cycle,
// processed in parallel batches of 6 so 20-30 handles finish in seconds, not sequentially.
const POLL_BATCH_SIZE = 6;
const MIRROR_TIMEOUT_MS = 4000;
const HANDLE_TIMEOUT_MS = 20000;
const MIRROR_COOLDOWN_MS = 5 * 60 * 1000;
const GLOBAL_RSS_PROBE_INTERVAL_MS = 5 * 60 * 1000;
const MEMORY_SEEN_TTL_MS = 24 * 60 * 60 * 1000;
let pollTickCounter = 0;
let lastGlobalRssProbeAt = 0;

// RAM fast-path for booking codes already seen/processed. Lets the poller skip
// Prisma/Redis lookups on old timeline codes at 0ms on subsequent ticks.
export const memorySeenCache = new Map<string, number>();

export function pruneMemorySeenCache(): void {
  const cutoff = Date.now() - MEMORY_SEEN_TTL_MS;
  for (const [key, seenAt] of memorySeenCache) {
    if (seenAt < cutoff) memorySeenCache.delete(key);
  }
}

// Live health of each RSS mirror: mirrors that 4xx/451/DNS-fail/return anti-bot HTML
// are put on a 5-minute cooldown so they never eat the tick budget again immediately.
const mirrorCooldownUntil = new Map<string, number>();

function isMirrorCoolingDown(host: string): boolean {
  return Date.now() < (mirrorCooldownUntil.get(host) || 0);
}

function markMirrorDown(host: string, reason: string): void {
  const wasCooling = isMirrorCoolingDown(host);
  mirrorCooldownUntil.set(host, Date.now() + MIRROR_COOLDOWN_MS);
  if (!wasCooling) console.log(`[X-Poller] Mirror @${host} down (${reason}) — cooling down for 5m`);
}

function markMirrorUp(host: string): void {
  if (mirrorCooldownUntil.delete(host)) console.log(`[X-Poller] Mirror @${host} recovered`);
}

export async function pollXHandles() {
  if (isPollingActive) {
    console.log('[X-Poller] Previous 10s poll cycle still running, skipping overlap.');
    return;
  }
  isPollingActive = true;
  const tick = ++pollTickCounter;

  try {
    const activeSubs = await prisma.subscription.findMany({
      where: { isActive: true },
      include: { user: true }
    });

    const eligibleSubs = activeSubs.filter(sub => hasActiveSubscription(sub.user, sub.user.telegramId));
    const uniqueHandles = Array.from(new Set(eligibleSubs.map(s => s.xHandle.toLowerCase().replace(/^@/, ''))));

    if (uniqueHandles.length === 0) {
      console.log('[X-Poller] Cycle tick (10s): activeUniqueHandles=0 (nothing subscribed)');
      isPollingActive = false;
      return;
    }

    const batches: string[][] = [];
    for (let i = 0; i < uniqueHandles.length; i += POLL_BATCH_SIZE) {
      batches.push(uniqueHandles.slice(i, i + POLL_BATCH_SIZE));
    }

    console.log(`[X-Poller] Cycle tick (10s, tick #${tick}): activeUniqueHandles=${uniqueHandles.length}, batches=${batches.length}`);

    for (const batch of batches) {
      await Promise.allSettled(
        batch.map(async (handle) => {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), HANDLE_TIMEOUT_MS);

          let content = '';
          let res: Response | null = null;
          let items: Array<{ title: string; description: string; link: string; pubDate: string; mediaUrl?: string }> = [];

          // Rotate the starting mirror per handle/tick so no single mirror is hammered and
          // a flaky one cannot consistently sit first in line.
          const mirrorHosts = ['xcancel.com', 'nitter.poast.org', 'nitter.privacyredirect.com'];
          const rotateBy = (handle.length + tick + foundHandleOffset(handle)) % mirrorHosts.length;
          const rotatedHosts = [...mirrorHosts.slice(rotateBy), ...mirrorHosts.slice(0, rotateBy)];
          const liveHosts = rotatedHosts.filter(h => !isMirrorCoolingDown(h));
          // During full-mirror cooldown, bypass RSS entirely (0ms) and go straight to jina.
          // Only one single global recovery probe is allowed every 5 minutes across the poller.
          let attemptHosts: string[] = liveHosts;
          if (liveHosts.length === 0) {
            const now = Date.now();
            if (now - lastGlobalRssProbeAt >= GLOBAL_RSS_PROBE_INTERVAL_MS) {
              lastGlobalRssProbeAt = now;
              attemptHosts = [rotatedHosts[0]];
              console.log(`[X-Poller] All RSS mirrors cooling down — single global recovery probe @${attemptHosts[0]} (next in 5m)`);
            } else {
              console.log(`[X-Poller] All RSS mirrors cooling down — bypassing RSS (0ms), routing directly to r.jina.ai for @${handle}`);
            }
          }

          for (const rssHost of attemptHosts) {
            if (content) break;
            const rssUrl = `https://${rssHost}/${encodeURIComponent(handle)}/rss`;

            const mirrorController = new AbortController();
            const mirrorTimeoutId = setTimeout(() => mirrorController.abort(), MIRROR_TIMEOUT_MS);

            try {
              const rssRes = await fetch(rssUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1' },
                signal: mirrorController.signal
              });

              if (!rssRes.ok) {
                console.log(`[X-Poller] Mirror ${rssUrl} HTTP ${rssRes.status} — failing over`);
                markMirrorDown(rssHost, `HTTP ${rssRes.status}`);
                continue;
              }

              const rssXml = await rssRes.text();

              // Anti-bot / empty pages often return 200 with no feed XML at all.
              const hasItemTags = /<item(?:\s[^>]*)?>/i.test(rssXml);
              const hasEntryTags = /<entry(?:\s[^>]*)?>/i.test(rssXml);
              if (!hasItemTags && !hasEntryTags) {
                console.log(`[X-Poller] Mirror ${rssUrl} returned HTTP 200 with no <item>/<entry> tags (anti-bot or empty page) — failing over`);
                markMirrorDown(rssHost, 'HTTP 200 without feed XML');
                continue;
              }

              const itemRegex = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
              const entryRegex = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
              let match;

              while ((match = itemRegex.exec(rssXml)) !== null) {
                const itemHtml = match[1];
                const titleMatch = itemHtml.match(/<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
                const descMatch = itemHtml.match(/<description[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/);
                const mediaMatch = itemHtml.match(/<enclosure[^>]+url="([^"]+)"/i) || itemHtml.match(/<img[^>]+src="([^"]+)"/i);

                items.push({
                  title: titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : '',
                  description: descMatch ? descMatch[1].replace(/<[^>]+>/g, '').trim() : '',
                  link: '', pubDate: '',
                  mediaUrl: mediaMatch ? mediaMatch[1] : undefined
                });
              }

              if (items.length === 0) {
                while ((match = entryRegex.exec(rssXml)) !== null) {
                  const entryHtml = match[1];
                  const titleMatch = entryHtml.match(/<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
                  const descMatch = entryHtml.match(/<(?:content|summary)[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/(?:content|summary)>/);
                  const mediaMatch = entryHtml.match(/<enclosure[^>]+url="([^"]+)"/i) || entryHtml.match(/<img[^>]+src="([^"]+)"/i);

                  items.push({
                    title: titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : '',
                    description: descMatch ? descMatch[1].replace(/<[^>]+>/g, '').trim() : '',
                    link: '', pubDate: '',
                    mediaUrl: mediaMatch ? mediaMatch[1] : undefined
                  });
                }
              }

              if (items.length > 0) {
                content = items.map(i => i.title + '\n' + i.description).join('\n');
                console.log(`[X-Poller] Mirror ${rssUrl} -> ${items.length} feed item(s) (valid)`);
                markMirrorUp(rssHost);
                break;
              }

              console.log(`[X-Poller] Mirror ${rssUrl} had feed tags but 0 parseable items — failing over`);
              markMirrorDown(rssHost, 'feed tags but 0 items');
            } catch (mirrorErr: any) {
              const reason = mirrorErr?.name === 'AbortError' ? `${MIRROR_TIMEOUT_MS}ms timeout` : mirrorErr.message;
              console.log(`[X-Poller] Mirror ${rssUrl} failed (${reason}) — failing over`);
              markMirrorDown(rssHost, reason);
            } finally {
              clearTimeout(mirrorTimeoutId);
            }
          }

          if (!content) {
            const jinaUrl = `https://r.jina.ai/https://x.com/${handle}`;
            const headers: Record<string, string> = {
              'Accept': 'application/json',
              'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
              'X-Retain-Images': 'all',
              'X-With-Images-Summary': 'true',
              'X-No-Cache': 'true',
              'X-Cache-Tolerance': '0'
            };

            try {
              res = await fetch(jinaUrl, { headers, signal: controller.signal });
              if (res && res.ok) {
                const data = await res.json() as any;
                content = data?.data?.content || '';
              }
            } catch {}
          }

          if (!content) {
            const syndicationUrl = `https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`;
            try {
              const syndRes = await fetch(syndicationUrl, {
                headers: {
                  'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
                  'Accept': 'application/json, text/plain, */*'
                },
                signal: controller.signal
              });
              if (syndRes.ok) {
                const syndData = await syndRes.json() as any;
                if (syndData && syndData.tweets) {
                  const tweetTexts = Object.values(syndData.tweets).map((t: any) => t.text || '').join('\n');
                  content = tweetTexts;
                }
              }
            } catch {}
          }

          const textCodes: string[] = [];
          const foundCodes = new Set<string>();

          const lines = content.split('\n');
          for (const line of lines) {
            const trimmed = line.trim();
            const cleanedStandalone = trimmed.replace(/[^A-Z0-9]/g, '').toUpperCase();
            if (/^[A-Z0-9]{6}$/.test(cleanedStandalone) && isValidSportyCode(cleanedStandalone, true)) {
              textCodes.push(cleanedStandalone);
              foundCodes.add(cleanedStandalone);
            }

            if (trimmed.length > 10 && !isExcludedPost(trimmed)) {
              const matches = trimmed.match(/\b[A-Z0-9]{6}\b/g) || [];
              for (const m of matches) {
                const code = m.toUpperCase();
                if (isValidSportyCode(code, false)) {
                  textCodes.push(code);
                  foundCodes.add(code);
                }
              }
            }
          }

          if (!content) {
            console.log(`[X-Poller] No RSS/jina/syndication content for @${handle} this tick`);
          }

          const imageRegex = /https:\/\/pbs\.twimg\.com\/media\/[A-Za-z0-9_-]+(?:\?[A-Za-z0-9_=&.-]+)?/g;
          const rawImageUrls = (content.match(imageRegex) || []) as string[];
          const rssMediaUrls = items.map(i => i.mediaUrl).filter(Boolean) as string[];
          const allRawImages = [...rawImageUrls, ...rssMediaUrls];
          const imageUrls = Array.from(new Set(allRawImages.map(rawUrl => {
            return rawUrl.replace(/&amp;/g, '&').replace(/[)\]"']+$/, '');
          })));

          console.log(`[X-Poller] Polled @${handle} -> status=${res ? res.status : 200}, codes=${textCodes.length}, images=${imageUrls.length}`);

          const promptText = "Look at this image. If it is a SportyBet betslip or SportyBet 'Bet Successful' receipt, extract ONLY the 6-character uppercase SportyBet booking code (e.g. U83D7Q, N9QVAD, QV1MZQ). If it is Bet9ja, Stake, an advertisement, or has no SportyBet booking code, reply with exact text: NONE";

          for (const imgUrl of imageUrls) {
            const alreadySeen = await isImageProcessed(imgUrl);
            if (alreadySeen) {
              console.log(`[X-Poller] Image already seen, skipping: ${imgUrl}`);
              continue;
            }

            let imgRes: Response;
            try {
              imgRes = await fetch(imgUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0' }
              });
            } catch (err: any) {
              console.log(`[X-Poller] Image download failed (network error): ${imgUrl} - ${err.message}`);
              continue;
            }

            if (!imgRes.ok) {
              console.log(`[X-Poller] Image download failed (${imgRes.status}): ${imgUrl}`);
              continue;
            }

            const buffer = await imgRes.arrayBuffer();
            const base64Image = Buffer.from(buffer).toString('base64');
            const mimeType = imgRes.headers.get('content-type') || 'image/jpeg';

            let usedModel = 'none';
            let ocrResult = 'NONE';

            // Step A: Gemini Free Tier Pivot
            const geminiKey = process.env.GEMINI_API_KEY;
            if (geminiKey) {
              const geminiModels = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
              for (const gModel of geminiModels) {
                try {
                  const geminiUrl = 'https://generativelanguage.googleapis.com/v1beta/models/' + gModel + ':generateContent?key=' + geminiKey;
                  const geminiRes = await fetch(geminiUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      contents: [{
                        parts: [
                          { text: promptText },
                          { inline_data: { mime_type: mimeType, data: base64Image } }
                        ]
                      }]
                    })
                  });
                  if (geminiRes.ok) {
                    const geminiData = await geminiRes.json() as any;
                    const text = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
                    const trimmed = text.trim();
                    if (trimmed) {
                      usedModel = 'gemini/' + gModel;
                      ocrResult = trimmed;
                      break;
                    }
                  } else {
                    const errText = await geminiRes.text().catch(() => '');
                    console.log(`[X-Poller] Gemini ${gModel} failed (${geminiRes.status}): ${errText.slice(0, 150)}`);
                  }
                } catch (e: any) {
                  console.log(`[X-Poller] Gemini ${gModel} failed (error): ${e.message}`);
                }
              }
            }

            // Step B: OpenRouter Free Vision Pivot if Gemini didn't return valid result
            if (ocrResult === 'NONE' || !usedModel.startsWith('gemini')) {
              const openrouterKey = process.env.OPENROUTER_API_KEY;
              if (openrouterKey) {
                const openRouterModels = ['openrouter/free', 'google/gemma-4-26b-a4b-it:free', 'nvidia/nemotron-3.5-super-vl:free'];
                for (const orModel of openRouterModels) {
                  try {
                    const orUrl = 'https://openrouter.ai/api/v1/chat/completions';
                    const orRes = await fetch(orUrl, {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + openrouterKey
                      },
                      body: JSON.stringify({
                        model: orModel,
                        messages: [{
                          role: 'user',
                          content: [
                            { type: 'text', text: promptText },
                            { type: 'image_url', image_url: { url: 'data:' + mimeType + ';base64,' + base64Image } }
                          ]
                        }]
                      })
                    });
                    if (orRes.ok) {
                      const orData = await orRes.json() as any;
                      const text = orData?.choices?.[0]?.message?.content || '';
                      const trimmed = text.trim();
                      if (trimmed) {
                        usedModel = 'openrouter/' + orModel;
                        ocrResult = trimmed;
                        break;
                      }
                    } else {
                      const errText = await orRes.text().catch(() => '');
                      console.log(`[X-Poller] OpenRouter ${orModel} failed (${orRes.status}): ${errText.slice(0, 150)}`);
                    }
                  } catch (e: any) {
                    console.log(`[X-Poller] OpenRouter ${orModel} failed (error): ${e.message}`);
                  }
                }
              }
            }

            // Mark image as processed after attempt
            await markImageProcessed(imgUrl);

            const cleanedOcr = ocrResult.replace(/[^A-Z0-9]/g, '').trim().toUpperCase();
            console.log(`[X-Poller] OCR image ${imgUrl} via ${usedModel} -> result=${cleanedOcr}`);

            if (isValidSportyCode(cleanedOcr, true)) {
              foundCodes.add(cleanedOcr);
            }
          }

          const normalizedHandle = handle.toLowerCase().replace(/^@+/, '').trim();
          const handleSubs = eligibleSubs.filter(s => s.xHandle.toLowerCase().replace(/^@+/, '').trim() === normalizedHandle);
          const handleUsers = handleSubs.map(s => s.user);

          for (const code of foundCodes) {
            const memoryKey = `code:${handle}:${code}`;
            if (memorySeenCache.has(memoryKey)) {
              console.log(`[X-Poller] Skipping ${code} for @${handle}: memory cache hit (0ms)`);
              continue;
            }

            console.log(`[X-Poller] Code ${code} from @${handle} matched ${handleUsers.length} active subscriber(s)`);
            if (handleUsers.length === 0) {
              console.log(`[X-Poller] No active subscribers found for handle @${handle} (normalized: ${normalizedHandle}). Eligible handles in memory: ${eligibleSubs.map(s => s.xHandle).join(', ')}`);
              continue;
            }

            const globalDedupKey = `seen:code:${code}`;
            const isNewGlobal = await redis.set(globalDedupKey, '1', 'EX', 86400, 'NX');
            if (!isNewGlobal) {
              memorySeenCache.set(memoryKey, Date.now());
              console.log(`[X-Poller] Skipping ${code} for @${handle}: already processed (seen in Redis)`);
              continue;
            }
            memorySeenCache.set(memoryKey, Date.now());

            // Pre-fetch the slip ONCE so all subscriber jobs skip /orders/share/<code>.
            // The slip is stored ONCE in Redis (short TTL) — never duplicated across job payloads,
            // so a 200-user fan-out does not balloon the 30 MB Redis instance.
            let preloadedShare: any = null;
            let preloadedSlipKey: string | undefined;
            try {
              const prefetched = await resolveShareCodeCached(code);
              if (prefetched && prefetched.success && prefetched.raw?.data?.ticket) {
                preloadedShare = prefetched;
                preloadedSlipKey = `slip:prefetch:${code}`;
                const slimPreload = {
                  success: true,
                  totalOdds: prefetched.totalOdds,
                  outcomes: prefetched.outcomes || [],
                  raw: {
                    data: {
                      ticket: prefetched.raw?.data?.ticket,
                      outcomes: prefetched.raw?.data?.outcomes || [],
                      unavailableOutcomes: prefetched.raw?.data?.unavailableOutcomes || []
                    }
                  }
                };
                try {
                  await redis.set(preloadedSlipKey, JSON.stringify(slimPreload), 'EX', 900);
                } catch (slipStoreErr: any) {
                  preloadedSlipKey = undefined;
                  console.log(`[X-Poller] Could not cache slip ${code} in Redis (${slipStoreErr.message}) — workers will resolve.`);
                }
                const foldCount = (prefetched.raw?.data?.ticket?.selections || prefetched.outcomes || []).length;
                console.log(`[X-Poller] Pre-fetched slip ${code}: odds=${prefetched.totalOdds ?? 'n/a'}, folds=${foldCount}, cached=${Boolean(preloadedSlipKey)}`);
              } else {
                console.log(`[X-Poller] Pre-fetch failed for ${code}: ${prefetched?.error || 'invalid ticket'} — workers will resolve.`);
              }
            } catch (prefetchErr: any) {
              console.log(`[X-Poller] Pre-fetch error for ${code}: ${prefetchErr.message} — workers will resolve.`);
            }

            const jobs = handleUsers.map((u: any) => ({
              name: 'place-bet',
              data: {
                bookingCode: code,
                xHandle: handle,
                userId: u.id,
                ...(preloadedSlipKey ? { preloadedSlipKey } : {})
              }
            }));

            try {
              await betQueue.addBulk(jobs as any);
              console.log(`[Poller] Bulk-enqueued ${jobs.length} job(s) for new booking code ${code} from @${handle}.`);
            } catch (bulkErr: any) {
              console.error(`[X-Poller] addBulk failed for ${code} (${bulkErr.message}) — falling back to direct Promise.allSettled execution.`);
              await directExecuteBets(code, handle, handleUsers, preloadedShare);
            }
          }
        } catch (err: any) {
          if (err.name === 'AbortError') {
            console.error(`[X-Poller] Timeout fetching @${handle} (exceeded 10s)`);
          } else {
            console.error(`[X-Poller] Error polling @${handle}:`, err.message);
          }
        }
        })
      );
    }
  } catch (err: any) {
    console.error('[X-Poller] Error in 10s unified poll cycle:', err.message);
  } finally {
    isPollingActive = false;
  }
}

// Redis-independent fallback: place bets directly for every subscriber in parallel.
async function directExecuteBets(code: string, xHandle: string, users: any[], preloadedShare: any) {
  await Promise.allSettled(users.map(async (u: any) => {
    try {
      const dbUser = await prisma.user.findUnique({ where: { id: u.id }, include: { wallets: true } });
      if (!dbUser || !hasActiveSubscription(dbUser, dbUser.telegramId)) return;

      const wallet = dbUser.wallets[0];
      if (!wallet || !wallet.isActive || (!wallet.encryptedPin && !wallet.sessionData)) return;

      const dedupeKey = `seen:bet:${dbUser.id}:${xHandle}:${code}`;
      const firstSeen = await redis.set(dedupeKey, '1', 'EX', 86400, 'NX').catch(() => '1');
      if (!firstSeen) return;

      const stakeNum = Number(dbUser.stake);
      if (Number(dbUser.balance) < stakeNum) return;

      const orderResult = await sportyApi.placeOrder({
        phone: wallet.phone || '',
        sessionToken: wallet.encryptedPin || wallet.sessionData || '',
        bookingCode: code,
        stake: stakeNum,
        preferFlex: dbUser.flexMode,
        userId: dbUser.id,
        preloadedShare
      } as any);

      if (orderResult.success) {
        await prisma.betRecord.create({
          data: {
            userId: dbUser.id,
            bookingCode: code,
            handle: xHandle,
            stake: stakeNum,
            status: 'PLACED',
            sportyBetRef: orderResult.orderId
          }
        }).catch(() => {});
        await prisma.user.update({
          where: { id: dbUser.id },
          data: { totalBetsPlaced: { increment: 1 } }
        }).catch(() => {});
        console.log(`[X-Poller] Fallback placed bet ${code} for user ${dbUser.telegramId} (order ${orderResult.orderId}).`);
      } else {
        console.error(`[X-Poller] Fallback placement failed for user ${dbUser.telegramId}: ${orderResult.error}`);
      }
    } catch (e: any) {
      console.error(`[X-Poller] Fallback execution error for user ${u.telegramId || u.id}:`, e.message);
    }
  }));
}

// Deterministic per-handle offset so mirror rotation differs per handle within the same tick.
function foundHandleOffset(handle: string): number {
  let hash = 0;
  for (let i = 0; i < handle.length; i++) {
    hash = (hash * 31 + handle.charCodeAt(i)) % 1000003;
  }
  return hash;
}

// Background Keep-Alive & Settlement Workers
export function startBackgroundWorkers(bot: Telegraf) {
  // Idle session keep-alive loop disabled to stop idle proxy pings. Sessions refresh lazily on HTTP 401.

  // 2. Ticket Settlement Checker (every 5 minutes)
  setInterval(async () => {
    try {
      const pendingBets = await prisma.betRecord.findMany({
        where: {
          status: 'PLACED',
          sportyBetRef: { not: null }
        },
        include: { user: true }
      });

      for (const bet of pendingBets) {
        if (!bet.sportyBetRef || !bet.user) continue;
        const wallet = await prisma.wallet.findFirst({
          where: { userId: bet.userId, isActive: true }
        });
        const sessionCookie = wallet?.encryptedPin || wallet?.sessionData;
        if (!sessionCookie) continue;

        const ticketInfo = await sportyApi.checkTicketStatus(sessionCookie, bet.sportyBetRef);
        const { winningStatus, totalWinnings } = ticketInfo;

        if (winningStatus === 20 || Number(totalWinnings) > 0) {
          await prisma.betRecord.update({
            where: { id: bet.id },
            data: { status: 'WON' }
          });
          const wonMsg = `🎉 *Bet Won!*\n\n📦 Code: \`${bet.bookingCode}\`\n💵 Stake: ₦${bet.stake}\n🏆 Won: *₦${totalWinnings}*\n🆔 Order ID: \`${bet.sportyBetRef}\``;
          await bot.telegram.sendMessage(bet.user.telegramId, wonMsg, { parse_mode: 'Markdown' }).catch(() => {});
          console.log(`[Settlement] Bet ${bet.id} marked WON for user ${bet.user.telegramId} (Won: ₦${totalWinnings})`);
        } else if (winningStatus === 30) {
          await prisma.betRecord.update({
            where: { id: bet.id },
            data: { status: 'LOST' }
          });
          console.log(`[Settlement] Bet ${bet.id} marked LOST for user ${bet.user.telegramId}`);
        } else if (winningStatus === 40) {
          await prisma.betRecord.update({
            where: { id: bet.id },
            data: { status: 'VOID' }
          });
          console.log(`[Settlement] Bet ${bet.id} marked VOID for user ${bet.user.telegramId}`);
        }
      }
    } catch (err: any) {
      console.error('[Settlement Worker] Error:', err.message);
    }
  }, 5 * 60 * 1000);
}
