import fetch from 'node-fetch';
import { CONFIG } from '../config.js';

interface TweetItem {
  id: string;
  text: string;
  authorHandle: string;
}

export class TwitterScraper {
  // Uses X GraphQL UserTweets endpoint with verified queryId + features + auth cookies
  async fetchUserTweets(handle: string): Promise<TweetItem[]> {
    try {
      const variables = encodeURIComponent(JSON.stringify({
        screen_name: handle,
        count: 20,
        includePromotedContent: false,
        withQuickPromoteEligibilityTweet: false,
        withVoice: false
      }));
      const features = encodeURIComponent(JSON.stringify({
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_timeline_navigation_enabled: true,
        react_native_timeline_trust_annotations_enabled: false,
        view_counts_everywhere_api_enabled: false,
        longform_notetweets_consumption_enabled: true,
        tweet_awards_web_tipping_enabled: false,
        freedom_of_speech_not_reach_fetch_enabled: true,
        standardized_nudges_misinfo: true,
        tweet_with_visibility_results_prefer_ts_stopped_enabled: false,
        super_feed_tweet_conversations_enabled: false,
        vibe_api_enabled: false,
        responsive_web_home_tweet_context_enabled: false,
        responsive_web_edit_tweet_api_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        view_counts_public_api_enabled: false,
        interactive_text_enabled: true,
        responsive_web_text_conversations_enabled: false,
        longform_notetweets_rich_text_read_enabled: true,
        longform_notetweets_inline_media_enabled: false,
        responsive_web_enhance_cards_enabled: false
      }));

      // Real X GraphQL UserTweets queryId
      const queryId = 'VwfqU-wK1OuyZxrcVVVVvg';
      const url = `https://x.com/i/api/graphql/${queryId}/UserTweets?variables=${variables}&features=${features}`;

      const headers: Record<string, string> = {
        'authorization': 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfkFKczT1daojciFshgCdZjzhcmuAKALv4IaTA',
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      };

      if (CONFIG.xAuthToken) {
        headers['cookie'] = `auth_token=${CONFIG.xAuthToken};`;
        if (CONFIG.xCt0) {
          headers['x-csrf-token'] = CONFIG.xCt0;
          headers['cookie'] += ` ct0=${CONFIG.xCt0};`;
        }
      }

      const res = await fetch(url, { headers });
      if (!res.ok) {
        console.warn(`[TwitterScraper] Failed to fetch tweets for @${handle}: HTTP ${res.status}`);
        return [];
      }

      const data: any = await res.json();
      const instructions = data?.data?.user?.result?.timeline_v2?.timeline?.instructions || 
                           data?.data?.user?.result?.legacy_timeline?.timeline?.instructions || [];

      const tweets: TweetItem[] = [];
      for (const instruction of instructions) {
        if (instruction.type === 'TimelineAddEntries') {
          for (const entry of instruction.entries || []) {
            const tweetResult = entry?.content?.itemContent?.tweet_results?.result;
            if (tweetResult) {
              const legacy = tweetResult.legacy || tweetResult.tweet?.legacy;
              const tweetId = tweetResult.rest_id || tweetResult.tweet?.rest_id;
              const text = legacy?.full_text || legacy?.text;
              if (tweetId && text) {
                tweets.push({
                  id: tweetId,
                  text,
                  authorHandle: handle
                });
              }
            }
          }
        }
      }

      return tweets;
    } catch (err: any) {
      console.error(`[TwitterScraper] Error fetching @${handle}:`, err.message);
      return [];
    }
  }

  // Tight booking code extraction: sportybet.com/ng share URLs + 6-char tokens matching /(?=.*\d)[A-Z0-9]{6}/
  extractBookingCodes(text: string): string[] {
    const codes = new Set<string>();

    // 1. SportyBet NG share URLs (e.g. sportybet.com/ng/order/share/8A4B2K or ?share=8A4B2K)
    const urlRegex = /sportybet\.com\/ng\/[^\s)]*?(?:share\/|share=)([A-Z0-9]{6})/gi;
    let match;
    while ((match = urlRegex.exec(text)) !== null) {
      if (match[1]) codes.add(match[1].toUpperCase());
    }

    // 2. Standalone 6-character tokens matching /(?=.*\d)[A-Z0-9]{6}/ (must contain at least one digit)
    const tokenRegex = /\b(?=.*\d)[A-Z0-9]{6}\b/g;
    while ((match = tokenRegex.exec(text)) !== null) {
      const token = match[0].toUpperCase();
      if (!['SUNDAY', 'MONDAY', 'BETWAY', 'BET9JA', 'PREMIER'].includes(token)) {
        codes.add(token);
      }
    }

    return Array.from(codes);
  }
}

export const twitterScraper = new TwitterScraper();
