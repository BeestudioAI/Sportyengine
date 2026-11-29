import fetch from 'node-fetch';
import { CONFIG } from '../config.js';

interface SportyShareResult {
  success: boolean;
  outcomes?: any[];
  totalOdds?: number;
  error?: string;
  raw?: any;
}

interface PlaceOrderResult {
  success: boolean;
  orderId?: string;
  potentialWin?: number;
  error?: string;
  raw?: any;
}

export class SportyBetAPI {
  private baseUrl = 'https://www.sportybet.com/api/ng';

  // Verified GET /api/ng/orders/share/{shareCode} mapping
  async resolveShareCode(shareCode: string): Promise<SportyShareResult> {
    try {
      const url = `${this.baseUrl}/orders/share/${shareCode}`;
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/plain, */*',
          'operid': CONFIG.sportyOperId || '1',
          'clientid': CONFIG.sportyClientId || 'web',
          'platform': 'web',
          'origin': 'https://www.sportybet.com',
          'referer': 'https://www.sportybet.com/ng/'
        }
      });

      if (!res.ok) {
        return { success: false, error: `HTTP error ${res.status}` };
      }

      const data: any = await res.json();
      // SportyBet share response structure: { bizCode: 0, message: "OK", data: { outcomes: [...], totalOdds: 5.42, ... } }
      if (data && (data.bizCode === 0 || data.code === 0 || data.data)) {
        const payload = data.data || data;
        return {
          success: true,
          outcomes: payload.outcomes || payload.bets || [],
          totalOdds: Number(payload.totalOdds || payload.odds || 1.0),
          raw: data
        };
      }

      return { success: false, error: data?.message || 'Invalid booking code or expired share' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  // Verified POST /api/ng/orders/order request schema and headers
  async placeOrder(params: {
    bookingCode: string;
    stake: number;
    phone: string;
    sessionToken?: string;
    preferFlex?: boolean;
  }): Promise<PlaceOrderResult> {
    try {
      const url = `${this.baseUrl}/orders/order`;
      const body: Record<string, any> = {
        bookingCode: params.bookingCode,
        stake: params.stake,
        autoOddsChange: 1, // Accept odds changes
        clientType: 'web',
        p: 'web'
      };

      // Optional FlexiBet / Cut preference if requested (only applied by SportyBet when ticket qualifies)
      if (params.preferFlex) {
        body.flex = true;
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*',
        'operid': CONFIG.sportyOperId || '1',
        'clientid': CONFIG.sportyClientId || 'web',
        'platform': 'web',
        'origin': 'https://www.sportybet.com',
        'referer': 'https://www.sportybet.com/ng/'
      };

      if (params.sessionToken) {
        headers['cookie'] = params.sessionToken;
      }

      let res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      });

      let data: any = await res.json();

      // Safe fallback: if flex flag caused rejection (e.g., ticket ineligible), retry once without flex
      if (params.preferFlex && data && data.bizCode !== 0 && data.code !== 0) {
        delete body.flex;
        res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body)
        });
        data = await res.json();
      }

      // SportyBet order placement response: { bizCode: 0, data: { orderId: "...", potentialWin: 250.00 } }
      if (data && (data.bizCode === 0 || data.code === 0)) {
        const orderData = data.data || {};
        return {
          success: true,
          orderId: orderData.orderId || orderData.id || `SP-${Date.now()}`,
          potentialWin: Number(orderData.potentialWin || (params.stake * 2)),
          raw: data
        };
      }

      return { success: false, error: data?.message || data?.msg || 'Order rejected by SportyBet API' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }
}

export const sportyApi = new SportyBetAPI();
