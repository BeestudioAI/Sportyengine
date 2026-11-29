import fetch from 'node-fetch';
import { CONFIG } from '../config.js';

interface TweetItem {
  id: string;
  text: string;
  authorHandle: string;
}

export class TwitterScraper {
  // Uses robust Jina reader endpoint for X public timeline extraction with browser user-agent
  async fetchUserTweets(handle: string): Promise<TweetItem[]> {
    try {
      const url = `https://r.jina.ai/https://x.com/${handle}`;
      const res = await fetch(url, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
        }
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from Twitter fallback scraper`);
      }

      const data = await res.json() as any;
      const content = data?.data?.content || '';
      
      const items: TweetItem[] = [];
      const lines = content.split('\n');
      for (const line of lines) {
        if (line.trim().length > 10) {
          items.push({
            id: Date.now().toString(),
            text: line.trim(),
            authorHandle: handle
          });
        }
      }

      return items;
    } catch (err: any) {
      console.error(`[TwitterScraper] Failed to fetch tweets for @${handle}: ${err.message}`);
      return [];
    }
  }

  // Extract booking codes (6-10 alphanumeric characters) from tweet texts or string
  extractBookingCodes(input: TweetItem[] | string): string[] {
    const codes = new Set<string>();
    const regex = /\b[A-Z0-9]{6,10}\b/g;

    const tweets = typeof input === 'string' ? [{ id: '1', text: input, authorHandle: '' }] : input;

    for (const tweet of tweets) {
      const matches = tweet.text.match(regex);
      if (!matches) continue;

      for (const match of matches) {
        const token = match.toUpperCase();
        // Exclude common non-code words
        if (!['SUNDAY', 'MONDAY', 'BETWAY', 'BET9JA', 'PREMIER', 'TELEGRAM'].includes(token)) {
          codes.add(token);
        }
      }
    }

    return Array.from(codes);
  }
}

export const twitterScraper = new TwitterScraper();
