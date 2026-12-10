import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { socksDispatcher } from 'fetch-socks';
import { CONFIG, prisma } from '../config.js';
import crypto from 'crypto';
import CryptoJS from 'crypto-js';

export function encryptPassword(password: string): string {
  const secret = process.env.ENCRYPTION_KEY || process.env.BOT_TOKEN || 'fallback_secret_key';
  const key = crypto.createHash('sha256').update(secret).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(password, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  return iv.toString('hex') + ':' + tag + ':' + encrypted;
}

export function decryptPassword(encryptedStr: string): string {
  const secret = process.env.ENCRYPTION_KEY || process.env.BOT_TOKEN || 'fallback_secret_key';
  const key = crypto.createHash('sha256').update(secret).digest();
  const parts = encryptedStr.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted format');
  const iv = Buffer.from(parts[0], 'hex');
  const tag = Buffer.from(parts[1], 'hex');
  const encrypted = parts[2];
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

interface SportyShareResult {
  secret?: string;
  success: boolean;
  outcomes?: any[];
  totalOdds?: number;
  error?: string;
  raw?: any;
}

interface PlaceOrderResult {
  success: boolean;
  orderId?: string;
  totalOdds?: number;
  potentialWin?: number;
  error?: string;
  raw?: any;
}

const SPORTY_RSA_MOD_HEX =
  "c207d6f2db3fa03c7545b7e73d97550f30ef5c3019c4ba5f303fe7b1d2059c22eebde8a8cbd87310e91f84f7ecf697d365dfdb7ad5522b6fb185ea33281cf456ed845320a2e59cbaf507b1741554a478f7c21e06996018a20f00b0baffc65aeeb3b36193f6992b0f240ce84bce3bc07a4187d5ba5c5543884a6b624aab0507cf";
const SPORTY_RSA_PUBLIC_KEY = crypto.createPublicKey({
  key: {
    kty: "RSA",
    n: Buffer.from(SPORTY_RSA_MOD_HEX, "hex").toString("base64url"),
    e: Buffer.from("010001", "hex").toString("base64url"),
  },
  format: "jwk",
});

const cipherSessionCache = new Map<string, { aesKey: any; transId: string; expiresAt: number }>();

function parseRelayJson(rawText: string, httpStatus: number): any {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    throw new Error(`Relay unreachable (HTTP ${httpStatus}) — will retry automatically.`);
  }
  return JSON.parse(trimmed);
}

function appendSetCookiesToMap(cookieMap: Map<string, string>, rawSetCookie: any): void {
  if (!rawSetCookie) return;
  const items: string[] = [];
  if (Array.isArray(rawSetCookie)) {
    for (const entry of rawSetCookie) {
      if (entry) items.push(String(entry));
    }
  } else if (typeof rawSetCookie === 'string') {
    const trimmed = rawSetCookie.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (entry) items.push(String(entry));
          }
        } else {
          items.push(trimmed);
        }
      } catch {
        items.push(trimmed);
      }
    } else if (trimmed.includes('; ') && !/;\s*(?:path|domain|expires|max-age|samesite|secure|httponly)/i.test(trimmed)) {
      for (const part of trimmed.split(';')) {
        if (part.trim()) items.push(part.trim());
      }
    } else {
      items.push(trimmed);
    }
  }

  for (const item of items) {
    const pair = item.split(';')[0]?.trim();
    const eqIdx = pair ? pair.indexOf('=') : -1;
    if (eqIdx > 0) {
      const name = pair.slice(0, eqIdx).trim();
      const val = pair.slice(eqIdx + 1).trim();
      if (name && val && val.toLowerCase() !== 'deleted' && val.toLowerCase() !== 'expired') {
        cookieMap.set(name, `${name}=${val}`);
      }
    }
  }
}

async function getSportyCipherSession(
  cookie: string,
  userAgent: string,
  sendPost: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
): Promise<{ aesKey: any; transId: string }> {
  const cacheKey = crypto.createHash("sha256").update(cookie).digest("hex");
  const cached = cipherSessionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { aesKey: cached.aesKey, transId: cached.transId };
  }

  const aesKey = CryptoJS.lib.WordArray.random(16);
  const rsaInput = Buffer.from(`password=${encodeURIComponent(aesKey.toString(CryptoJS.enc.Base64))}`, "utf8");
  const encryptedKey = crypto
    .publicEncrypt({ key: SPORTY_RSA_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING }, rsaInput)
    .toString("base64");

  const cipherUrl = "https://www.sportybet.com/api/ng/base/cipher";
  const cipherHeaders: Record<string, string> = {
    "Content-Type": "text/plain",
    Accept: "*/*",
    Operid: "2",
    Clientid: "wap",
    Platform: "wap",
    Origin: "https://www.sportybet.com",
    Referer: "https://www.sportybet.com/ng/m/",
    "User-Agent": userAgent,
    Cookie: cookie,
  };

  const res = await sendPost(cipherUrl, cipherHeaders, encryptedKey);
  console.log(`[SportyBetAPI] /base/cipher response status=${res.status} raw=${res.body.slice(0, 200)}`);
  const parsed = JSON.parse(res.body);
  if (parsed?.bizCode === 19414) {
    cipherSessionCache.delete(cacheKey);
  }
  if (parsed?.bizCode !== 10000 || !parsed?.data?.transId) {
    throw new Error(`SportyBet /base/cipher handshake failed: ${res.body}`);
  }

  const session = {
    aesKey,
    transId: String(parsed.data.transId),
    expiresAt: Date.now() + 50 * 60 * 1000,
  };
  cipherSessionCache.set(cacheKey, session);
  return { aesKey: session.aesKey, transId: session.transId };
}

async function getSportyPatronCipherSession(
  cookie: string,
  userAgent: string,
  sendPost: (url: string, headers: Record<string, string>, body?: string) => Promise<{ status: number; body: string }>
): Promise<{ aesKey: any; ursId: string }> {
  const cipherUrl = "https://www.sportybet.com/api/ng/patron/cipher";
  const cipherHeaders: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
    Operid: "2",
    Clientid: "wap",
    Platform: "wap",
    Origin: "https://www.sportybet.com",
    Referer: "https://www.sportybet.com/ng/m/",
    "User-Agent": userAgent,
  };
  if (cookie) {
    cipherHeaders.Cookie = cookie;
  }

  const res = await sendPost(cipherUrl, cipherHeaders, undefined);
  console.log(`[SportyBetAPI] /patron/cipher response status=${res.status} raw=${res.body.slice(0, 220)}`);
  const parsed = JSON.parse(res.body);
  if (parsed?.bizCode !== 10000 || !parsed?.data?.ursId || !parsed?.data?.password) {
    throw new Error(`SportyBet /patron/cipher handshake failed: ${res.body}`);
  }

  const aesKey = CryptoJS.enc.Base64.parse(String(parsed.data.password));
  return {
    aesKey,
    ursId: String(parsed.data.ursId),
  };
}

function encryptSportyPayload(plaintext: string, aesKey: any): string {
  const iv = CryptoJS.lib.WordArray.random(16);
  const encrypted = CryptoJS.AES.encrypt(plaintext, aesKey, {
    iv: iv,
    mode: CryptoJS.mode.CBC,
    padding: CryptoJS.pad.Pkcs7
  });
  return iv.clone().concat(encrypted.ciphertext).toString(CryptoJS.enc.Base64);
}

function decryptSportyResponse(rawBody: string, aesKey: any): string {
  const trimmed = rawBody.trim().replace(/^"|"$/g, "");
  if (!trimmed) {
    return trimmed;
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const envelope = JSON.parse(trimmed);
      if (envelope && typeof envelope === "object" && typeof envelope.data === "string") {
        try {
          const decryptedBytes = CryptoJS.AES.decrypt(envelope.data, aesKey, {
            mode: CryptoJS.mode.CBC,
            padding: CryptoJS.pad.Pkcs7
          });
          const decryptedText = decryptedBytes.toString(CryptoJS.enc.Utf8);
          if (decryptedText) return decryptedText;
        } catch {}
      }
      if (envelope && typeof envelope.body === "string" && envelope.body.length > 16) {
        const innerDecrypted = decryptSportyResponse(envelope.body, aesKey);
        try {
          const innerObj = JSON.parse(innerDecrypted);
          return JSON.stringify({ ...envelope, ...innerObj, decryptedBody: innerObj });
        } catch {
          return JSON.stringify({ ...envelope, decryptedBody: innerDecrypted });
        }
      }
    } catch {}
    return trimmed;
  }
  try {
    const rawWords = CryptoJS.enc.Base64.parse(trimmed);
    if (rawWords.sigBytes > 16) {
      const iv = CryptoJS.lib.WordArray.create(rawWords.words.slice(0, 4), 16);
      const ciphertext = CryptoJS.lib.WordArray.create(
        rawWords.words.slice(4),
        rawWords.sigBytes - 16
      );
      const cipherParams = CryptoJS.lib.CipherParams.create({ ciphertext });
      const decrypted = CryptoJS.AES.decrypt(cipherParams, aesKey, {
        iv,
        mode: CryptoJS.mode.CBC,
        padding: CryptoJS.pad.Pkcs7,
      });
      const utf8Text = decrypted.toString(CryptoJS.enc.Utf8);
      if (utf8Text) return utf8Text;
    }
  } catch {}
  try {
    const ciphertext = CryptoJS.enc.Base64.parse(trimmed);
    const decryptedBytes = CryptoJS.AES.decrypt({ ciphertext } as any, aesKey, {
      mode: CryptoJS.mode.CBC,
      padding: CryptoJS.pad.Pkcs7
    });
    const decryptedText = decryptedBytes.toString(CryptoJS.enc.Utf8);
    if (decryptedText) return decryptedText;
  } catch {}
  return rawBody;
}

export class SportyBetAPI {
  private baseUrl = 'https://www.sportybet.com/api/ng';
  private proxyDispatchers: any[] = [];
  private roundRobinIdx = 0;

  constructor() {
    cipherSessionCache.clear();
    const rawProxyEnv = process.env.SPORTY_PROXY_URL;
    if (rawProxyEnv && rawProxyEnv.trim().length > 0) {
      const entries = rawProxyEnv.split(',').map((s: string) => s.trim()).filter(Boolean);
      for (const entry of entries) {
        const normalizedUrl = this.normalizeProxyUrl(entry);
        const dispatcher = this.createDispatcher(normalizedUrl);
        if (dispatcher) {
          this.proxyDispatchers.push(dispatcher);
        }
      }
      console.log(`[SportyBetAPI] Proxy routing enabled with ${this.proxyDispatchers.length} configured proxy endpoint(s).`);
    } else {
      console.log(`[SportyBetAPI] Proxy routing: No SPORTY_PROXY_URL configured.`);
    }
  }

  private normalizeProxyUrl(raw: string): string {
    const trimmed = raw.trim();
    if (/^(https?|socks4|socks5|socks):\/\//i.test(trimmed)) {
      return trimmed;
    }
    const parts = trimmed.split(':');
    if (parts.length >= 4) {
      const host = parts[0].trim();
      const port = parts[1].trim();
      const user = parts[2].trim();
      const pass = parts.slice(3).join(':').trim();
      return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    }
    if (parts.length === 2) {
      return `http://${parts[0].trim()}:${parts[1].trim()}`;
    }
    return `http://${trimmed}`;
  }

  private parseProxyUrl(urlStr: string): { type: 4 | 5; host: string; port: number; userId?: string; password?: string } {
    try {
      const parsed = new URL(urlStr);
      const protocol = parsed.protocol.toLowerCase();
      let type: 4 | 5 = 5;
      if (protocol.includes('socks4')) {
        type = 4;
      }

      const host = parsed.hostname;
      const port = parsed.port ? parseInt(parsed.port, 10) : 1080;
      const userId = parsed.username ? decodeURIComponent(parsed.username) : undefined;
      const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;

      return { type, host, port, userId, password };
    } catch {
      return { type: 5, host: '127.0.0.1', port: 1080 };
    }
  }

  private createDispatcher(urlStr: string): any | null {
    try {
      const lower = urlStr.toLowerCase();
      if (lower.startsWith('socks4://') || lower.startsWith('socks5://') || lower.startsWith('socks://')) {
        const details = this.parseProxyUrl(urlStr);
        return socksDispatcher({
          type: details.type,
          host: details.host,
          port: details.port,
          userId: details.userId,
          password: details.password,
          timeout: 20000
        } as any);
      }
      return new ProxyAgent({
        uri: urlStr,
        connectTimeout: 20000,
        headersTimeout: 20000,
        bodyTimeout: 20000
      });
    } catch (err: any) {
      console.error(`[SportyBetAPI] Failed to initialize Proxy Dispatcher:`, err.message);
      return null;
    }
  }

  private getOrderedDispatchers(stickyKey?: string): Array<{ label: string; dispatcher: any }> {
    const total = this.proxyDispatchers.length;
    if (total === 0) return [];
    const startKey = stickyKey || 'default';
    const hash = crypto.createHash('sha256').update(String(startKey)).digest();
    const startIdx = hash.readUInt32BE(0) % total;

    const ordered: Array<{ label: string; dispatcher: any }> = [];
    const idx = startIdx % total;
    ordered.push({
      label: `Proxy#${idx + 1}`,
      dispatcher: this.proxyDispatchers[idx]
    });
    return ordered;
  }

  private async request(url: string, options: any = {}, customDispatcher?: any, timeoutMs = 20000): Promise<any> {
    const fetchOptions: any = { ...options };
    if (customDispatcher !== undefined && customDispatcher !== null) {
      fetchOptions.dispatcher = customDispatcher;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    fetchOptions.signal = controller.signal;

    try {
      const res = await undiciFetch(url, fetchOptions);
      clearTimeout(timeoutId);
      return res;
    } catch (err: any) {
      clearTimeout(timeoutId);
      const causeDetail = err?.cause?.code || err?.cause?.message || err?.message || 'Unknown network error';
      if (err.name === 'AbortError' || err.code === 'ABORT_ERR') {
        const timeoutErr: any = new Error(`Request timed out after ${timeoutMs}ms`);
        timeoutErr.code = 'UND_ERR_CONNECT_TIMEOUT';
        throw timeoutErr;
      }
      throw new Error(`${err.message} (${causeDetail})`);
    }
  }

  private async requestWithProxy(
    url: string,
    options: any = {},
    stickyKey?: string,
    timeoutMs = 20000
  ): Promise<any> {
    const candidates = this.getOrderedDispatchers(stickyKey);
    if (candidates.length === 0) {
      return this.request(url, options, undefined, timeoutMs);
    }

    let lastErr: any = null;
    for (const candidate of candidates) {
      try {
        return await this.request(url, options, candidate.dispatcher, timeoutMs);
      } catch (err: any) {
        lastErr = err;
        console.warn(`[SportyBetAPI] ${candidate.label} failed for ${url}: ${err.message}`);
      }
    }
    throw lastErr || new Error('All configured proxies failed');
  }

  private async fetchGet(
    targetUrl: string,
    extraHeaders: Record<string, string> = {},
    timeoutMs = 15000,
    stickyKey?: string
  ): Promise<{ status: number; bodyText: string }> {
    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-NG,en;q=0.9',
      'operid': '2',
      'clientid': 'wap',
      'platform': 'wap',
      'origin': 'https://www.sportybet.com',
      'referer': 'https://www.sportybet.com/ng/m/',
      ...extraHeaders,
    };

    if (this.proxyDispatchers.length > 0) {
      const res = await this.requestWithProxy(targetUrl, { method: 'GET', headers }, stickyKey, timeoutMs);
      return { status: res.status, bodyText: await res.text() };
    }

    const relayUrlEnv = process.env.SPORTY_RELAY_URL;
    if (relayUrlEnv && relayUrlEnv.trim().length > 0) {
      const relayUrl = relayUrlEnv.trim().replace(/\/$/, '');
      const relaySecret = process.env.SPORTY_RELAY_SECRET || 'sporty-ng-relay';
      const rRes = await this.request(
        `${relayUrl}/relay`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-relay-secret': relaySecret },
          body: JSON.stringify({ url: targetUrl, method: 'GET', headers }),
        },
        undefined,
        timeoutMs
      );
      const rRaw = await rRes.text();
      const rData = parseRelayJson(rRaw, rRes.status);
      const status = Number(rData?.status || 200);
      const bodyText = typeof rData?.body === 'string' ? rData.body : JSON.stringify(rData?.body ?? '');
      return { status, bodyText };
    }

    const res = await this.request(targetUrl, { method: 'GET', headers }, undefined, timeoutMs);
    return { status: res.status, bodyText: await res.text() };
  }

  private async fetchLiveSelectionOdds(eventId: string, marketId: string, specifier: string, outcomeId: string): Promise<number | null> {
    const liveUrl = `${this.baseUrl}/facts/event?eventId=${encodeURIComponent(eventId)}`;
    try {
      const { status, bodyText } = await this.fetchGet(liveUrl, {}, 15000);
      if (status < 200 || status >= 300) return null;
      const data = JSON.parse(bodyText);

      const markets = data?.data?.markets || data?.markets || data?.data?.event?.markets || [];
      for (const m of markets) {
        if (String(m.marketId) === String(marketId) || String(m.id) === String(marketId)) {
          if (!specifier || String(m.specifier || m.specifiers || '') === String(specifier)) {
            const outcomes = m.outcomes || m.outcomeList || [];
            for (const o of outcomes) {
              if (String(o.outcomeId) === String(outcomeId) || String(o.id) === String(outcomeId)) {
                const oOdds = Number(o.odds || o.displayOdds || o.price || o.decimalOdds || 1.0);
                if (oOdds > 1.0) return oOdds;
              }
            }
          }
        }
      }
    } catch {}
    return null;
  }

  private parseSportyOrderResponse(status: number, rawText: string, contextLabel: string): PlaceOrderResult {
    if (status === 401) {
      return {
        success: false,
        error: 'SportyBet session expired (HTTP 401) — tap Link Credentials (Auto-Login) or Update Session to reconnect.',
        raw: rawText
      };
    }

    let data: any = null;
    try { data = JSON.parse(rawText); } catch {}

    if (data?.code === 401 || data?.bizCode === 401) {
      return {
        success: false,
        error: 'SportyBet session expired (HTTP 401) — tap Link Credentials (Auto-Login) or Update Session to reconnect.',
        raw: data || rawText
      };
    }

    const bizCode = data?.bizCode ?? data?.code;
    const isSuccessBiz = (bizCode === 0 || bizCode === '0' || bizCode === 10000 || bizCode === '10000') && (data?.success !== false);
    const hasDataSuccess = data?.success === true;
    const isOkStatus = status >= 200 && status < 300;

    console.log(`[SportyBetAPI] placeOrder response [${contextLabel}]: status=${status}, bizCode=${bizCode ?? 'none'}, message=${data?.message ?? 'none'}, innerMsg=${data?.innerMsg ?? 'none'}, raw=${rawText.slice(0, 800)}`);

    if (String(bizCode) === '4300' || bizCode === 4300) {
      const innerMsg = data?.innerMsg || data?.message || data?.msg || data?.data?.reason || data?.error;
      const detail = innerMsg || 'Risk limit or restricted market combination';
      const innerMsgPrefix = (data?.innerMsg && data?.message && data?.innerMsg !== data?.message) ? ` (${data.message})` : '';
      return {
        success: false,
        error: `${detail}${innerMsgPrefix} [BizCode: 4300]`,
        raw: data || rawText
      };
    }

    if (isOkStatus && (isSuccessBiz || (hasDataSuccess && bizCode === undefined))) {
      const orderData = data?.data || data;
      return {
        success: true,
        orderId: orderData?.orderId || orderData?.id || `SP-${Date.now()}`,
        totalOdds: Number(orderData?.totalOdds || orderData?.displayTotalOdds || 1.0),
        potentialWin: Number(orderData?.potentialWin || 0),
        raw: data
      };
    }

    const innerMsg = data?.innerMsg || data?.message || data?.msg || data?.data?.reason || data?.error;
    const errorMsg = innerMsg || (rawText && rawText.length < 300 ? rawText : null) || `Order rejected by SportyBet API (HTTP ${status})`;
    const bizCodeStr = bizCode !== undefined ? ` [BizCode: ${bizCode}]` : '';
    const innerMsgPrefix = (data?.innerMsg && data?.message && data?.innerMsg !== data?.message) ? ` (${data.message})` : '';

    return {
      success: false,
      error: `${errorMsg}${innerMsgPrefix}${bizCodeStr}`,
      raw: data || rawText
    };
  }

  async resolveShareCode(shareCode: string): Promise<SportyShareResult> {
    try {
      const url = `${this.baseUrl}/orders/share/${shareCode}`;
      const { status, bodyText } = await this.fetchGet(url, {}, 15000);

      if (status < 200 || status >= 300) {
        return { success: false, error: `HTTP error ${status}` };
      }

      const data: any = JSON.parse(bodyText);
      if (data && (data.bizCode === 0 || data.code === 0 || data.data)) {
        const payload = data.data || data;
        const ticket = payload?.ticket || payload?.data?.ticket || payload;
        const rawOdds = ticket?.displayTotalOdds ?? payload?.displayTotalOdds ?? payload?.totalOdds ?? payload?.odds ?? payload?.sumOdds ?? payload?.rate ?? 1.0;
        let odds = Number(rawOdds);
        if (isNaN(odds)) odds = 1.0;

        const liveOutcomes = payload.outcomes || payload.marketOutcomes || [];
        const rawSelections = ticket.selections || ticket.outcomes || payload.outcomes || [];
        const validSelections: any[] = [];

        const eventStatusMap = new Map<string, any>();
        const marketStatusMap = new Map<string, any>();
        const outcomeOddsMap = new Map<string, any>();

        if (Array.isArray(liveOutcomes)) {
          for (const ev of liveOutcomes) {
            const evId = String(ev.eventId || ev.matchId || ev.id || '');
            const productStatus = ev.productStatus;
            const matchStatus = ev.matchStatus;
            const closedStatuses = ['Ended', 'Closed', 'Cancelled', 'Postponed', 'Interrupted', 'Abandoned'];
            const isClosedEvent = (productStatus !== undefined && String(productStatus) === '900') ||
                                  (matchStatus !== undefined && closedStatuses.includes(String(matchStatus)));
            eventStatusMap.set(evId, { isClosedEvent, productStatus, matchStatus });

            const markets = ev.markets || ev.marketList || [];
            for (const m of markets) {
              const mId = String(m.marketId || m.id || '');
              const mStatus = m.status;
              const isMarketSuspended = mStatus !== undefined && Number(mStatus) !== 0;
              marketStatusMap.set(`${evId}:${mId}`, isMarketSuspended);

              const mOutcomes = m.outcomes || m.outcomeList || [];
              for (const o of mOutcomes) {
                const oId = String(o.outcomeId || o.id || '');
                const oOdds = Number(o.odds || o.displayOdds || o.price || o.decimalOdds || 1.0);
                const isActive = o.isActive;
                const isInactive = isActive === 0 || isActive === false;
                const isOutcomeSuspended = isInactive || (o.status !== undefined && Number(o.status) !== 0) || oOdds <= 1;
                outcomeOddsMap.set(`${evId}:${mId}:${oId}`, { odds: oOdds, isOutcomeSuspended });
              }
            }
          }
        }

        if (Array.isArray(rawSelections)) {
          for (const sel of rawSelections) {
            const selEvId = String(sel.eventId || sel.matchId || '');
            const selMarketId = String(sel.marketId || sel.market?.id || '');
            const selOutcomeId = String(sel.outcomeId || sel.outcomeInfo?.id || sel.id || '');

            const evStatus = eventStatusMap.get(selEvId);
            if (evStatus && evStatus.isClosedEvent) continue;

            const isSuspendedMarket = marketStatusMap.get(`${selEvId}:${selMarketId}`);
            if (isSuspendedMarket) continue;

            let liveOdds = 0;
            const outcomeInfo = outcomeOddsMap.get(`${selEvId}:${selMarketId}:${selOutcomeId}`);
            if (outcomeInfo) {
              if (outcomeInfo.isOutcomeSuspended) continue;
              liveOdds = outcomeInfo.odds;
            }

            if (liveOdds <= 1.0) {
              for (const [key, val] of outcomeOddsMap.entries()) {
                if (key.includes(selEvId) && key.includes(selOutcomeId)) {
                  if (!val.isOutcomeSuspended && val.odds > 1.0) {
                    liveOdds = val.odds;
                    break;
                  }
                }
              }
            }

            if (liveOdds <= 1.0 && selEvId && selMarketId && selOutcomeId) {
              try {
                const liveFetch = await this.fetchLiveSelectionOdds(selEvId, selMarketId, sel.specifier || sel.specifiers || '', selOutcomeId);
                if (liveFetch && liveFetch > 1.0) liveOdds = liveFetch;
              } catch {}
            }

            if (liveOdds > 1.0) {
              sel.odds = liveOdds;
              validSelections.push(sel);
            } else {
              const snapOdds = Number(sel.odds ?? sel.displayOdds ?? sel.price ?? sel.decimalOdds ?? 1.0);
              if (snapOdds > 1.0 && (!evStatus || !evStatus.isClosedEvent)) {
                sel.odds = snapOdds;
                validSelections.push(sel);
              }
            }
          }
        }

        const seenEventIds = new Set<string>();
        const uniqueValidSelections: any[] = [];
        for (const sel of validSelections) {
          const selEvId = String(sel.eventId || sel.matchId || '');
          if (selEvId && seenEventIds.has(selEvId)) {
            continue;
          }
          if (selEvId) seenEventIds.add(selEvId);
          uniqueValidSelections.push(sel);
        }

        if (uniqueValidSelections.length === 0) {
          return { success: false, error: 'All matches in this booking code have already started or closed.' };
        }

        let computedOdds = 1.0;
        for (const s of uniqueValidSelections) {
          const sOdds = Number(s.odds || 1.0);
          if (sOdds > 1.0) {
            computedOdds *= sOdds;
          }
        }

        if (ticket) {
          ticket.selections = uniqueValidSelections;
          if (uniqueValidSelections.length === 1) {
            ticket.orderType = 1;
            ticket.bets = [{
              stake: { value: 10000 },
              selectionRefs: [{ selectionIndex: 0 }]
            }];
          } else if (uniqueValidSelections.length >= 2) {
            ticket.orderType = 2;
            ticket.bets = [{
              selectedSystems: [uniqueValidSelections.length],
              stake: { value: 10000 }
            }];
          }
        }

        return {
          success: true,
          outcomes: uniqueValidSelections,
          totalOdds: computedOdds > 1.0 ? computedOdds : rawOdds,
          raw: data
        };
      }

      return { success: false, error: data?.message || 'Invalid booking code or expired share' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to resolve share code' };
    }
  }

  async placeOrder(params: {
    bookingCode: string;
    stake: number;
    phone: string;
    sessionToken?: string;
    preferFlex?: boolean;
    userId?: string;
    _retriedLogin?: boolean;
    preloadedShare?: SportyShareResult;
  }): Promise<PlaceOrderResult> {
    const stickyKey = params.userId || params.phone || 'default';
    const shareRes = (params.preloadedShare && params.preloadedShare.success && params.preloadedShare.raw?.data?.ticket)
      ? params.preloadedShare
      : await this.resolveShareCode(params.bookingCode);
    if (!shareRes.success || !shareRes.raw || !shareRes.raw.data || !shareRes.raw.data.ticket) {
      return { success: false, error: `Failed to resolve booking code ${params.bookingCode} for order placement: ${shareRes.error || 'Invalid ticket'}` };
    }

    const ticket = shareRes.raw.data.ticket || shareRes.raw.data || {};
    const stakeMinor = Math.round(params.stake * 10000);

    const rawSelections = ticket.selections || ticket.outcomes || shareRes.outcomes || [];
    const unavailableOutcomes = shareRes.raw?.data?.unavailableOutcomes || shareRes.raw?.unavailableOutcomes || ticket.unavailableOutcomes || [];
    const unavailableEventIds = new Set(unavailableOutcomes.map((u: any) => String(u.eventId || u.matchId || u.id || '')));

    const topOutcomes = shareRes.raw?.data?.outcomes || shareRes.raw?.outcomes || shareRes.outcomes || [];
    const activeTopEventIds = new Set(topOutcomes.map((ev: any) => String(ev.eventId || ev.matchId || ev.id || '')));

    const mappedSelections: any[] = [];
    let hasPrematch = false;
    let hasLive = false;

    for (let idx = 0; idx < rawSelections.length; idx++) {
      const s = rawSelections[idx];
      const evId = String(s.eventId || s.matchId || '');

      if (unavailableEventIds.has(evId)) continue;
      if (activeTopEventIds.size > 0 && evId && !activeTopEventIds.has(evId)) continue;

      let liveOutcomeOdds = 0;

      if (topOutcomes.length > 0) {
        for (const evObj of topOutcomes) {
          const topEvId = String(evObj.eventId || evObj.matchId || evObj.id || '');
          if (topEvId === evId) {
            const markets = evObj.markets || evObj.marketList || [];
            for (const m of markets) {
              const mId = String(m.marketId || m.id || '');
              const mSpec = String(m.specifier || m.specifiers || '');
              if (mId === String(s.marketId || '') && (!s.specifier || mSpec === String(s.specifier))) {
                const mOutcomes = m.outcomes || m.outcomeList || [];
                for (const o of mOutcomes) {
                  const oId = String(o.outcomeId || o.id || '');
                  if (oId === String(s.outcomeId || '')) {
                    const oOdds = Number(o.odds || o.displayOdds || o.price || o.decimalOdds || o.rate || 1.0);
                    if (oOdds > 1.0) { liveOutcomeOdds = oOdds; break; }
                  }
                }
              }
              if (liveOutcomeOdds > 1.0) break;
            }
          }
          if (liveOutcomeOdds > 1.0) break;
        }
      }

      if (liveOutcomeOdds <= 1.0 && s.markets && Array.isArray(s.markets)) {
        for (const m of s.markets) {
          if (!s.marketId || String(m.marketId) === String(s.marketId) || String(m.id) === String(s.marketId)) {
            const mOutcomes = m.outcomes || m.outcomeList || [];
            for (const o of mOutcomes) {
              if (!s.outcomeId || String(o.outcomeId) === String(s.outcomeId) || String(o.id) === String(s.outcomeId)) {
                const oOdds = Number(o.odds || o.displayOdds || o.price || o.decimalOdds || o.rate || 1.0);
                if (oOdds > 1.0) { liveOutcomeOdds = oOdds; break; }
              }
            }
          }
          if (liveOutcomeOdds > 1.0) break;
        }
      }

      let oddsVal = liveOutcomeOdds > 1.0
        ? liveOutcomeOdds
        : Number(
            s.liveOdds ?? s.odds ?? s.displayOdds ?? s.price ?? s.decimalOdds ?? s.backOdds ?? s.oddsRate ?? s.oddsValue ?? s.outcomeOdds ?? s.marketOdds ?? s.rate ?? s.ticketOdds ?? s.euOdds ?? 1.0
          );

      if ((isNaN(oddsVal) || oddsVal <= 1.0) && evId && s.marketId && s.outcomeId) {
        const liveOdds = await this.fetchLiveSelectionOdds(evId, s.marketId, s.specifier || s.specifiers || '', s.outcomeId);
        if (liveOdds && liveOdds > 1.0) oddsVal = liveOdds;
      }

      if (isNaN(oddsVal) || oddsVal <= 1.0) {
        throw new Error(`One or more selections in this booking code are closed/unavailable (odds <= 1.00)`);
      }

      const prodId = Number(s.productId || 3);
      if (prodId === 1 || prodId === 3) hasPrematch = true;
      if (prodId === 2) hasLive = true;

      const marketIdVal = String(s.marketId || s.market?.id || '');
      const outcomeIdVal = String(s.outcomeId || s.outcomeInfo?.id || s.id || '');
      const specifierVal = String(s.specifier || s.specifiers || s.market?.specifier || '');
      const selectionUniqueId = `uof:${prodId}/${s.sportId || 'sr:sport:1'}/${marketIdVal}/${outcomeIdVal}${specifierVal ? '?' + specifierVal : ''}`;

      mappedSelections.push({
        eventId: evId,
        id: selectionUniqueId,
        odds: String(oddsVal),
        probability: Number(s.probability ?? 0.5),
        banker: false,
        isRelatedBet: Boolean(s.isRelatedBet),
        betPosition: Number(s.betPosition || 0)
      });
    }

    const numSelections = mappedSelections.length;
    if (numSelections === 0) {
      throw new Error(`All selections in booking code ${params.bookingCode} were filtered out.`);
    }

    let subBizType = 3;
    if (hasPrematch && !hasLive) subBizType = 1;
    else if (!hasPrematch && hasLive) subBizType = 2;

    const rawOrderType = Number(ticket.orderType);
    const orderType = mappedSelections.length === 1 ? 1 : ((rawOrderType === 1 || rawOrderType === 2 || rawOrderType === 3) ? rawOrderType : 2);

    let bets: any[] = [];
    let totalStake = 0;

    if (orderType === 3) {
      bets = (ticket.bets && ticket.bets.length > 0) ? ticket.bets.map((b: any) => ({
        selectedSystems: b.selectedSystems || [numSelections],
        stake: { value: stakeMinor }
      })) : [{ selectedSystems: [numSelections], stake: { value: stakeMinor } }];
      totalStake = stakeMinor * bets.length;
    } else if (orderType === 2) {
      bets = [{ selectedSystems: [numSelections], stake: { value: stakeMinor } }];
      totalStake = stakeMinor;
    } else {
      bets = [{
        stake: { value: stakeMinor },
        selectionRefs: [{ selectionIndex: 0 }]
      }];
      totalStake = stakeMinor;
    }

    const body: Record<string, any> = {
      bizType: 1,
      subBizType,
      orderType,
      oddsChangeType: 2,
      ticket: {
        selections: mappedSelections,
        bets,
        oddsChangeType: 2
      },
      actualPayAmount: totalStake,
      paymentType: 0
    };

    const url = `${this.baseUrl}/orders/order`;
    let cookieHeader = params.sessionToken ? params.sessionToken.trim() : '';

    if ((!cookieHeader || cookieHeader.length < 30) && !params._retriedLogin) {
      try {
        let dbUser = params.userId ? await prisma.user.findUnique({ where: { id: params.userId } }) : null;
        if (!dbUser && params.phone) {
          dbUser = await prisma.user.findFirst({ where: { sportyPhone: params.phone } });
        }
        if (dbUser && dbUser.sportyPhone && dbUser.sportyPasswordEnc) {
          console.log('[SportyBetAPI] Missing/short session cookie — running autoLoginSportyBet before order...');
          const freshCookie = await this.autoLoginSportyBet(dbUser);
          if (freshCookie) {
            cookieHeader = freshCookie;
            params._retriedLogin = true;
          }
        }
      } catch (preLoginErr: any) {
        console.error('[SportyBetAPI] Pre-order auto-login failed:', preLoginErr.message);
      }
    }

    let operIdVal = CONFIG.sportyOperId || process.env.SPORTY_OPER_ID || '2';
    if (String(operIdVal).toLowerCase() === 'ng' || String(operIdVal).toLowerCase() === 'nigeria') operIdVal = '2';

    let clientIdVal = CONFIG.sportyClientId || process.env.SPORTY_CLIENT_ID || 'wap';
    if (String(clientIdVal).toLowerCase() === 'web') clientIdVal = 'wap';

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'X-Requested-With': 'XMLHttpRequest',
      'operid': String(operIdVal),
      'clientid': String(clientIdVal),
      'platform': String(clientIdVal),
      'origin': 'https://www.sportybet.com',
      'referer': 'https://www.sportybet.com/ng/m/'
    };

    const cookieLen = cookieHeader ? cookieHeader.length : 0;
    const hasSessionToken = Boolean(cookieHeader && cookieHeader.length >= 30);
    console.log(`[SportyBetAPI] placeOrder request -> cookieLen=${cookieLen}, hasSessionToken=${hasSessionToken}`);

    if (cookieHeader && cookieHeader.toLowerCase() !== 'undefined' && cookieHeader.toLowerCase() !== 'null') {
      headers['Cookie'] = cookieHeader;
      if (!cookieHeader.includes('=') && !cookieHeader.includes(';')) {
        headers['Authorization'] = `Bearer ${cookieHeader}`;
        headers['x-token'] = cookieHeader;
      }
    }

    const relayUrlEnv = process.env.SPORTY_RELAY_URL;
    const userAgentHeader = headers['User-Agent'] || 'Mozilla/5.0';

    const sendEncryptedPost = async (targetUrl: string, reqHeaders: Record<string, string>, reqBody: string): Promise<{ status: number; body: string }> => {
      if (this.proxyDispatchers.length > 0) {
        const res = await this.requestWithProxy(targetUrl, { method: 'POST', headers: reqHeaders, body: reqBody }, stickyKey, 25000);
        return { status: res.status, body: await res.text() };
      }
      if (relayUrlEnv && relayUrlEnv.trim().length > 0) {
        const relayUrl = relayUrlEnv.trim().replace(/\/$/, '');
        const relaySecret = process.env.SPORTY_RELAY_SECRET || 'sporty-ng-relay';
        const rRes = await this.request(`${relayUrl}/relay`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-relay-secret': relaySecret },
          body: JSON.stringify({ url: targetUrl, method: 'POST', headers: reqHeaders, body: reqBody })
        }, undefined, 25000);
        const rRaw = await rRes.text();
        const rData = parseRelayJson(rRaw, rRes.status);
        return { status: rData?.status || 200, body: typeof rData?.body === 'string' ? rData.body : JSON.stringify(rData?.body ?? '') };
      }
      const dRes = await this.request(targetUrl, { method: 'POST', headers: reqHeaders, body: reqBody }, undefined, 25000);
      return { status: dRes.status, body: await dRes.text() };
    };

    const executeOrderAttempt = async (cipherSession: { aesKey: any; transId: string }): Promise<PlaceOrderResult> => {
      const plaintextJson = JSON.stringify(body);
      const encryptedBody = encryptSportyPayload(plaintextJson, cipherSession.aesKey);

      headers['transId'] = cipherSession.transId;
      headers['Content-Type'] = 'application/json;charset=UTF-8';
      headers['Traceid'] = crypto.randomBytes(12).toString('hex');

      try {
        const { status: targetStatus, body: rawText } = await sendEncryptedPost(url, headers, encryptedBody);
        const decryptedText = decryptSportyResponse(rawText, cipherSession.aesKey);
        const label = this.proxyDispatchers.length > 0 ? 'ProxyPro' : 'Direct/Relay';
        const parsed = this.parseSportyOrderResponse(targetStatus, decryptedText, label);
        if (parsed.raw?.bizCode === 19414) cipherSessionCache.clear();
        if (parsed.success) {
          let currentTotalOdds = 1.0;
          if (Array.isArray(body?.ticket?.selections)) {
            for (const s of body.ticket.selections) {
              const so = Number(s.odds || 1.0);
              if (so > 1.0) currentTotalOdds *= so;
            }
          }
          const totalOdds = currentTotalOdds > 1.0 ? currentTotalOdds : (shareRes.totalOdds || parsed.totalOdds || 1.0);
          parsed.totalOdds = totalOdds;
          parsed.potentialWin = Number(parsed.potentialWin || (params.stake * totalOdds));
        }
        return parsed;
      } catch (err: any) {
        return { success: false, error: `Order request error: ${err.message}` };
      }
    };

    let retryCount = 0;
    const maxRetries = 1;
    let finalRes: PlaceOrderResult = { success: false, error: 'Not attempted' };

    while (retryCount <= maxRetries) {
      let cipherSession: { aesKey: any; transId: string };
      try {
        cipherSession = await getSportyCipherSession(cookieHeader, userAgentHeader, sendEncryptedPost);
      } catch (cipherErr: any) {
        return { success: false, error: 'Cipher handshake failed: ' + cipherErr.message };
      }

      const attemptRes = await executeOrderAttempt(cipherSession);
      finalRes = attemptRes;

      if (finalRes.success) {
        break;
      }

      const rawData = finalRes.raw;
      const bizCode = rawData?.bizCode ?? rawData?.code;
      const fcOutcomes = rawData?.fcOutcomes || rawData?.data?.fcOutcomes;

      if ((bizCode === 4510 || bizCode === '4510') && Array.isArray(fcOutcomes) && fcOutcomes.length > 0 && retryCount < maxRetries) {
        console.log('[SportyBetAPI] 4510 fcOutcomes raw:', JSON.stringify(fcOutcomes).slice(0, 800));

        const validSelections: any[] = [];
        const closedStatuses = ['Ended', 'Closed', 'Cancelled', 'Postponed'];

        for (const sel of body.ticket.selections) {
          const selEvId = String(sel.eventId || sel.matchId || '');
          const idParts = String(sel.id || '').split('/');
          const selMarketId = String(sel.marketId || sel.market?.id || idParts[2] || '');
          const selOutcomeId = String(sel.outcomeId || (idParts[3] ? idParts[3].split('?')[0] : '') || '');

          const fc = fcOutcomes.find((f: any) => String(f.eventId || f.matchId || '') === selEvId);
          if (!fc) {
            validSelections.push(sel);
            continue;
          }

          const matchStatus = fc.matchStatus;
          const isExplicitlyClosed = (matchStatus !== undefined && closedStatuses.includes(String(matchStatus))) ||
                                     fc.isAvailable === false;

          const fcMarkets = fc.markets || fc.marketList || [];
          let marketSuspended = false;
          let updatedOdd = 0;
          let updatedProb: any = undefined;

          for (const m of fcMarkets) {
            const mId = String(m.marketId || m.id || '');
            const mStatus = m.status;
            if (mStatus !== undefined && Number(mStatus) !== 0 && (!selMarketId || mId === selMarketId)) {
              marketSuspended = true;
            }

            const mOutcomes = m.outcomes || m.outcomeList || [];
            for (const o of mOutcomes) {
              const oId = String(o.outcomeId || o.id || '');
              const oOdds = Number(o.odds || o.displayOdds || o.price || o.decimalOdds || 1.0);
              const isActive = o.isActive;
              const isInactive = isActive === 0 || isActive === false;

              const matchesMarket = !selMarketId || mId === selMarketId;
              const matchesOutcome = oId === selOutcomeId;

              if (matchesMarket && matchesOutcome && oOdds > 1.0 && !isInactive) {
                updatedOdd = oOdds;
                if (o.probability !== undefined) updatedProb = o.probability;
              }
            }
          }

          if (updatedOdd <= 1.0 && fc.odds) {
            updatedOdd = Number(fc.odds);
          }

          if (fcMarkets.length > 0) {
            const matchingMarket = fcMarkets.find((m: any) => String(m.marketId || m.id || '') === selMarketId) || fcMarkets[0];
            if (matchingMarket && matchingMarket.status !== undefined && Number(matchingMarket.status) !== 0) {
              marketSuspended = true;
            }
          }

          if (isExplicitlyClosed || marketSuspended || updatedOdd <= 1.0) {
            continue;
          }

          sel.odds = String(updatedOdd);
          if (updatedProb !== undefined) sel.probability = updatedProb;
          validSelections.push(sel);
        }

        if (validSelections.length === 0) {
          return { success: false, error: 'All matches in this booking code are suspended or closed.' };
        }

        body.ticket.selections = validSelections;
        (body as any).shareCode = undefined;
        (body.ticket as any).shareCode = undefined;
        delete (body as any).shareCode;
        delete (body.ticket as any).shareCode;
        const numValid = validSelections.length;

        if (numValid === 1) {
          body.orderType = 1;
          body.ticket.orderType = 1;
          body.ticket.bets = [{
            stake: { value: stakeMinor },
            selectionRefs: [{ selectionIndex: 0 }]
          }];
          body.actualPayAmount = stakeMinor;
        } else if (numValid >= 2) {
          body.orderType = 2;
          body.ticket.orderType = 2;
          body.ticket.bets = [{
            selectedSystems: [numValid],
            stake: { value: stakeMinor }
          }];
          body.actualPayAmount = stakeMinor;
        }

        retryCount++;
        continue;
      }

      // BizCode 4801: "This code is too popular and used up" — one-shot auto-edit recovery.
      if ((bizCode === 4801 || bizCode === '4801') && body.ticket.selections.length >= 3 && retryCount < maxRetries) {
        const prevCount = body.ticket.selections.length;

        const selectionMeta = new Map<string, any>();
        for (const s of rawSelections) {
          const key = `${String(s.eventId || s.matchId || '')}|${String(s.marketId || s.market?.id || '')}|${String(s.outcomeId || s.outcomeInfo?.id || s.id || '')}`;
          selectionMeta.set(key, s);
        }

        const isSuspendedSelection = (meta: any): boolean => {
          if (!meta) return false;
          const active = meta.isActive ?? meta.active;
          if (active === false || active === 0) return true;
          const prodStatus = meta.productStatus;
          if (prodStatus !== undefined && prodStatus !== null && Number(prodStatus) !== 0) return true;
          const mktStatus = meta.marketStatus;
          if (mktStatus !== undefined && mktStatus !== null && Number(mktStatus) !== 0) return true;
          for (const m of (meta.markets || meta.marketList || [])) {
            const mStatus = m.status ?? m.marketStatus;
            if (mStatus !== undefined && mStatus !== null && Number(mStatus) !== 0) return true;
            for (const o of (m.outcomes || m.outcomeList || [])) {
              const oActive = o.isActive ?? o.active;
              if (oActive === false || oActive === 0) return true;
            }
          }
          return false;
        };

        const stillActive: any[] = [];
        for (const sel of body.ticket.selections) {
          const idParts = String(sel.id || '').split('/');
          const outcomePart = (idParts[3] || '').split('?')[0];
          const key = `${String(sel.eventId || '')}|${idParts[2] || ''}|${outcomePart}`;
          if (isSuspendedSelection(selectionMeta.get(key))) continue;
          stillActive.push(sel);
        }

        let nextSelections = stillActive;
        if (nextSelections.length === prevCount) {
          // Every leg is still active => SportyBet capped the identical viral combination.
          // Drop the single lowest-odds leg so the slip becomes a unique (N-1) fold.
          let lowestIdx = 0;
          let lowestOdds = Infinity;
          for (let i = 0; i < nextSelections.length; i++) {
            const o = Number(nextSelections[i].odds || 1);
            if (o > 0 && o < lowestOdds) { lowestOdds = o; lowestIdx = i; }
          }
          nextSelections = nextSelections.filter((_, i) => i !== lowestIdx);
        }

        if (nextSelections.length === 0) {
          return { success: false, error: 'All selections in this booking code are unavailable (BizCode 4801).' };
        }

        const nextCount = nextSelections.length;
        body.ticket.selections = nextSelections;
        (body as any).shareCode = undefined;
        (body.ticket as any).shareCode = undefined;
        delete (body as any).shareCode;
        delete (body.ticket as any).shareCode;

        if (nextCount === 1) {
          body.orderType = 1;
          body.ticket.orderType = 1;
          body.ticket.bets = [{
            stake: { value: stakeMinor },
            selectionRefs: [{ selectionIndex: 0 }]
          }];
          body.actualPayAmount = stakeMinor;
        } else {
          body.orderType = 2;
          body.ticket.orderType = 2;
          body.ticket.bets = [{
            selectedSystems: [nextCount],
            stake: { value: stakeMinor }
          }];
          body.actualPayAmount = stakeMinor;
        }

        console.log(`[SportyBetAPI] BizCode 4801 auto-edit retry: ${prevCount} -> ${nextCount} folds (shareCode stripped)`);
        retryCount++;
        continue;
      }

      break;
    }

    if (!finalRes.success && !params._retriedLogin && finalRes.error && (finalRes.error.includes('401') || finalRes.error.includes('session expired'))) {
      try {
        let dbUser = params.userId ? await prisma.user.findUnique({ where: { id: params.userId } }) : null;
        if (!dbUser && params.phone) {
          dbUser = await prisma.user.findFirst({ where: { sportyPhone: params.phone } });
        }
        if (dbUser && dbUser.sportyPhone && dbUser.sportyPasswordEnc) {
          console.log('[SportyBetAPI] HTTP 401 detected — running autoLoginSportyBet...');
          const freshCookie = await this.autoLoginSportyBet(dbUser);
          if (freshCookie) {
            await prisma.wallet.updateMany({
              where: { userId: dbUser.id },
              data: { encryptedPin: freshCookie, sessionUpdatedAt: new Date() }
            });
            return this.placeOrder({
              ...params,
              sessionToken: freshCookie,
              _retriedLogin: true
            });
          }
        }
      } catch (loginRetryErr: any) {
        console.error(`[SportyBetAPI] Auto-login retry failed:`, loginRetryErr.message);
      }
    }

    return finalRes;
  }

  private generateDeviceId(): string {
    return crypto.randomBytes(12).toString('hex');
  }

  async keepSessionAlive(account: { id: string; telegramId?: string; sportyPhone?: string | null; sportyPasswordEnc?: string | null; encryptedPin?: string | null; sessionData?: string | null; deviceId?: string | null }): Promise<string> {
    const sessionCookie = (account.encryptedPin || account.sessionData || '').trim();
    if (!sessionCookie || sessionCookie.length < 30) {
      if (account.sportyPhone && account.sportyPasswordEnc) {
        try {
          return await this.autoLoginSportyBet(account);
        } catch {
          return '';
        }
      }
      return '';
    }

    try {
      const url = `https://www.sportybet.com/api/ng/pocket/v1/wallet/accountInfo`;
      const headers: Record<string, string> = {
        'Cookie': sessionCookie,
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
        'Accept': 'application/json, text/plain, */*',
        'operid': '2',
        'clientid': 'wap',
        'platform': 'wap',
        'origin': 'https://www.sportybet.com',
        'referer': 'https://www.sportybet.com/ng/m/'
      };

      const cookieMap = new Map<string, string>();
      appendSetCookiesToMap(cookieMap, [sessionCookie]);

      const res = await this.requestWithProxy(url, { method: 'GET', headers }, account.id, 12000);
      const targetStatus = res.status;
      const targetBody = await res.text();
      const sc = typeof (res.headers as any).getSetCookie === 'function'
        ? (res.headers as any).getSetCookie()
        : res.headers.get('set-cookie');
      appendSetCookiesToMap(cookieMap, sc);

      let parsedBody: any = {};
      try { parsedBody = JSON.parse(targetBody); } catch {}

      if (targetStatus === 401 || parsedBody?.bizCode === 401 || parsedBody?.code === 401) {
        if (account.sportyPhone && account.sportyPasswordEnc) {
          console.log(`[SportyBetAPI] keepSessionAlive received HTTP 401 for ${account.sportyPhone}. Triggering background auto-login...`);
          return await this.autoLoginSportyBet(account);
        }
      }

      const updatedCookie = Array.from(cookieMap.values()).join('; ');
      if (updatedCookie && updatedCookie !== sessionCookie && updatedCookie.length >= 30) {
        await prisma.wallet.updateMany({
          where: { userId: account.id },
          data: { encryptedPin: updatedCookie, sessionUpdatedAt: new Date() }
        });
        return updatedCookie;
      }
      return sessionCookie;
    } catch (e: any) {
      if (e.message?.includes('401') && account.sportyPhone && account.sportyPasswordEnc) {
        try {
          return await this.autoLoginSportyBet(account);
        } catch {}
      }
      return sessionCookie;
    }
  }

  async autoLoginSportyBet(account: { id: string; sportyPhone?: string | null; sportyPasswordEnc?: string | null; deviceId?: string | null }): Promise<string> {
    if (!account.sportyPhone || !account.sportyPasswordEnc) {
      throw new Error("No saved SportyPhone credentials");
    }

    const stickyKey = account.id || account.sportyPhone;

    try {
      const userRecord = await prisma.user.findUnique({
        where: { id: account.id },
        include: { wallets: true }
      });
      const walletRecord = userRecord?.wallets?.[0];
      const recentPin = walletRecord?.encryptedPin || '';
      const sessionUpdated = userRecord?.sessionUpdatedAt || walletRecord?.sessionUpdatedAt;

      if (recentPin.length >= 30 && sessionUpdated && (Date.now() - new Date(sessionUpdated).getTime() < 15 * 60 * 1000)) {
        return recentPin;
      }

      const plainPass = decryptPassword(account.sportyPasswordEnc);
      let devId = account.deviceId;
      if (!devId) {
        const deviceSeed = account.id || account.sportyPhone || 'sporty-unknown';
        devId = crypto.createHash('sha256').update('sporty-dev:' + deviceSeed).digest('hex').slice(0, 24);
        if (account.id) {
          await prisma.user.update({
            where: { id: account.id },
            data: { deviceId: devId }
          }).catch(() => {});
        }
      }

      const relayUrlEnv = process.env.SPORTY_RELAY_URL;
      const relayUrl = relayUrlEnv ? relayUrlEnv.trim().replace(/\/$/, "") : "";
      const relaySecret = process.env.SPORTY_RELAY_SECRET || "sporty-ng-relay";

      const userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
      const cookieMap = new Map<string, string>();

      const sendRequest = async (
        targetUrl: string,
        method: "GET" | "POST",
        reqHeaders: Record<string, string>,
        reqBody?: string
      ): Promise<{ status: number; body: string }> => {
        if (this.proxyDispatchers.length > 0) {
          const res = await this.requestWithProxy(
            targetUrl,
            {
              method,
              headers: reqHeaders,
              ...(reqBody !== undefined ? { body: reqBody } : {}),
            },
            stickyKey,
            20000
          );
          const sc = typeof (res.headers as any).getSetCookie === 'function'
            ? (res.headers as any).getSetCookie()
            : res.headers.get("set-cookie");
          appendSetCookiesToMap(cookieMap, sc);
          return { status: res.status, body: await res.text() };
        }

        if (relayUrl) {
          const rRes = await this.request(`${relayUrl}/relay`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-relay-secret": relaySecret },
            body: JSON.stringify({
              url: targetUrl,
              method,
              headers: reqHeaders,
              ...(reqBody !== undefined ? { body: reqBody } : {}),
            }),
          }, undefined, 20000);
          const rRaw = await rRes.text();
          const rData = parseRelayJson(rRaw, rRes.status);
          const rHeaders = rData?.headers || {};
          appendSetCookiesToMap(
            cookieMap,
            rHeaders["set-cookie"] || rHeaders["Set-Cookie"] || rHeaders["x-relay-set-cookie"] || rData?.setCookies
          );
          const bodyStr = typeof rData?.body === "string" ? rData.body : JSON.stringify(rData?.body ?? "");
          return { status: rData?.status || 200, body: bodyStr };
        }

        const res = await this.request(
          targetUrl,
          {
            method,
            headers: reqHeaders,
            ...(reqBody !== undefined ? { body: reqBody } : {}),
          },
          undefined,
          20000
        );
        const sc = typeof (res.headers as any).getSetCookie === 'function'
          ? (res.headers as any).getSetCookie()
          : res.headers.get("set-cookie");
        appendSetCookiesToMap(cookieMap, sc);
        return { status: res.status, body: await res.text() };
      };

      // Step 1: Warm-up GET /ng/m/ to capture initial cookies
      try {
        await sendRequest("https://www.sportybet.com/ng/m/", "GET", {
          "User-Agent": userAgent,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-NG,en;q=0.9",
        });
      } catch {}

      const buildCookieHeader = () => Array.from(cookieMap.values()).join("; ");

      const digitsOnly = account.sportyPhone.trim().replace(/\D/g, "");
      const tenDigit = digitsOnly.startsWith("234") && digitsOnly.length === 13
        ? digitsOnly.slice(3)
        : digitsOnly.startsWith("0") && digitsOnly.length === 11
        ? digitsOnly.slice(1)
        : digitsOnly;
      const elevenDigit = `0${tenDigit}`;

      const loginUrl = "https://www.sportybet.com/api/ng/patron/accessToken";
      const md5Password = crypto.createHash("md5").update(plainPass).digest("hex");
      const fingerprint = crypto.createHash("sha256").update(devId).digest("hex").slice(0, 32);

      // Cooldown check via memory/prisma if redis not imported here

      const candidates: Array<{ label: string; formParams: Record<string, string> }> = [
        { label: "11-digit", formParams: { username: elevenDigit, password: md5Password, keepSignedIn: "true" } },
        { label: "10-digit", formParams: { username: tenDigit, password: md5Password, keepSignedIn: "true" } },
        { label: "10-digit+cc", formParams: { username: tenDigit, password: md5Password, keepSignedIn: "true", phoneCountryCode: "234" } },
      ];

      let attempt: { status: number; rawText: string; data: any; decryptedText: string } = {
        status: 500,
        rawText: "",
        data: {},
        decryptedText: "",
      };

      for (const candidate of candidates) {
        console.log(`[SportyBetAPI] Obtaining Mode 1 patron cipher session (/api/ng/patron/cipher) [${candidate.label}]...`);
        const patronCipher = await getSportyPatronCipherSession(
          buildCookieHeader(),
          userAgent,
          (cUrl, cHeaders, cBody) => sendRequest(cUrl, "POST", cHeaders, cBody)
        );

        const formBody = new URLSearchParams(candidate.formParams).toString();
        const encryptedFormBody = encryptSportyPayload(formBody, patronCipher.aesKey);

        const latestCookie = buildCookieHeader();
        const reqHeaders: Record<string, string> = {
          "Accept": "application/json, text/plain, */*",
          "Accept-Language": "en-NG,en;q=0.9",
          "Content-Type": "text/plain",
          "operid": "2",
          "clientid": "wap",
          "platform": "wap",
          "origin": "https://www.sportybet.com",
          "referer": "https://www.sportybet.com/ng/m/",
          "User-Agent": userAgent,
          "DeviceId": devId!,
          "Fingerprint": fingerprint,
          "ursId": patronCipher.ursId,
          "Traceid": crypto.randomBytes(12).toString("hex"),
          ...(latestCookie ? { Cookie: latestCookie } : {}),
        };

        const res = await sendRequest(loginUrl, "POST", reqHeaders, encryptedFormBody);
        const decryptedText = decryptSportyResponse(res.body, patronCipher.aesKey);
        let parsed: any = {};
        try { parsed = JSON.parse(decryptedText); } catch {
          try { parsed = JSON.parse(res.body); } catch {}
        }

        attempt = { status: res.status, rawText: res.body, data: parsed, decryptedText };
        const cookieNames = Array.from(cookieMap.keys()).join(",");
        console.log(`[SportyBetAPI] Login attempt [${candidate.label}] status=${res.status} bizCode=${parsed?.bizCode} cookies=[${cookieNames}] decrypted=${decryptedText.slice(0, 350)}`);

        if (parsed?.bizCode === 10000) {
          break;
        }
        if (parsed?.bizCode !== 11000 && parsed?.bizCode !== 11800 && parsed?.bizCode !== 19999) {
          break;
        }
      }

      const targetStatus = attempt.status;
      const rawText = attempt.rawText;
      const data = attempt.data;
      const cookieNames = Array.from(cookieMap.keys()).join(",");

      if (targetStatus !== 200) {
        const cleanSummary = rawText.trim().startsWith('<') ? 'SportyBet login endpoint returned HTML error page' : rawText.slice(0, 150);
        throw new Error(`SportyBet login HTTP ${targetStatus}: ${cleanSummary}`);
      }

      if (data?.bizCode && data.bizCode !== 10000) {
        throw new Error(`SportyBet login rejected (bizCode=${data.bizCode}): ${data.message || data.innerMsg || "Login failed"}`);
      }

      if (data?.code === 401 || data?.bizCode === 401 || data?.message?.includes("SMS") || data?.message?.includes("OTP")) {
        throw new Error("SMS OTP verification required by SportyBet. Please update session cookie manually via bot menu.");
      }

      const bodyToken = data?.token || data?.accessToken || data?.sessionToken || data?.data?.token || data?.data?.accessToken;
      if (bodyToken && !cookieMap.has("accessToken") && !cookieMap.has("Token")) {
        cookieMap.set("Token", `Token=${bodyToken}`);
      }

      const finalCookieStr = buildCookieHeader();
      const hasAuthToken = /(?:^|;\s*)(?:accessToken|sessionToken|token|Token|userCert|sid|userId|usrId|uid)=/i.test(finalCookieStr);
      if (!finalCookieStr || finalCookieStr.length < 30 || !hasAuthToken) {
        throw new Error(`Login failed or insufficient session cookie returned by SportyBet (cookieLen=${finalCookieStr.length}, cookies=[${cookieNames}]).`);
      }

      await prisma.user.update({
        where: { id: account.id },
        data: { sessionUpdatedAt: new Date() }
      }).catch(() => {});

      await prisma.wallet.updateMany({
        where: { userId: account.id },
        data: { encryptedPin: finalCookieStr, sessionUpdatedAt: new Date() }
      }).catch(() => {});

      console.log(`[SportyBetAPI] Auto-login succeeded for ${account.sportyPhone} (cookieLen=${finalCookieStr.length}, cookies=[${cookieNames}])`);
      return finalCookieStr;
    } catch (err: any) {
      throw new Error("Auto-login failed: " + err.message);
    }
  }

  async checkTicketStatus(sessionToken: string, orderId: string): Promise<{ winningStatus: number; totalWinnings: number; status: string }> {
    try {
      const url = `https://www.sportybet.com/api/ng/orders/order/v2/ticket/detail?orderId=${orderId}`;
      const { status: detailStatus, bodyText: rawText } = await this.fetchGet(
        url,
        { Cookie: sessionToken },
        12000,
        sessionToken
      );
      let data: any = {};
      if (detailStatus >= 200 && detailStatus < 300) {
        try { data = JSON.parse(rawText); } catch {}
      }

      const ticket = data?.data?.ticket || data?.ticket || data?.data;
      if (ticket) {
        const winningStatus = Number(ticket.winningStatus ?? ticket.winStatus ?? 0);
        const totalWinnings = Number(ticket.totalWinnings ?? ticket.bonus ?? ticket.winAmount ?? 0);
        const status = String(ticket.status || 'PENDING');
        return { winningStatus, totalWinnings, status };
      }

      const listUrl = `https://www.sportybet.com/api/ng/orders/order/v2/ticket/list?pageSize=20&pageNum=1`;
      const { status: listStatus, bodyText: listText } = await this.fetchGet(
        listUrl,
        { Cookie: sessionToken },
        12000
      );
      let listData: any = {};
      if (listStatus >= 200 && listStatus < 300) {
        try { listData = JSON.parse(listText); } catch {}
      }

      const tickets = listData?.data?.list || listData?.list || [];
      const found = tickets.find((t: any) => String(t.orderId || t.id) === String(orderId));
      if (found) {
        const winningStatus = Number(found.winningStatus ?? found.winStatus ?? 0);
        const totalWinnings = Number(found.totalWinnings ?? found.bonus ?? found.winAmount ?? 0);
        const status = String(found.status || 'PENDING');
        return { winningStatus, totalWinnings, status };
      }

      return { winningStatus: 0, totalWinnings: 0, status: 'PENDING' };
    } catch {
      return { winningStatus: 0, totalWinnings: 0, status: 'PENDING' };
    }
  }
}

export const sportyApi = new SportyBetAPI();
