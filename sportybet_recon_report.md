# SportyBet Architecture & Automation Report

## 1. Executive Summary & Architecture Overview
SportyBet (`https://www.sportybet.com/ng/`) is a high-performance sports betting platform utilizing a Cloudflare-protected edge architecture (`cloudfront`, `nginx`), dynamic client-side rendering (Vue.js / single-page application core bundles), and localized API gateways (`/api/ng/...`).

### Key Domain & CDN Infrastructure
- **Base Domain:** `https://www.sportybet.com/ng/`
- **API Gateway Base:** `https://www.sportybet.com/api/ng/`
- **Static Assets & Core JS Bundles:** `https://s.sporty.net/`
- **Telemetry / Metrics:** `https://faro-sportybet.sportydog.net/collect`, `https://event.pls-696e7465726e616c.link/`

---

## 2. Core API Endpoints Mapped & Verified

### A. Sports & Facts Center (Live & Prematch Odds)
1. **Sport List (Sports / Categories):**
   - `GET /api/ng/factsCenter/sportList?timeline=24&productId=1&option=1`
   - *Response Structure:* Returns available sports (`sr:sport:1` for Football, `sr:sport:20` for Table Tennis, etc.) and event counts.
2. **Ordered Sport List:**
   - `GET /api/ng/factsCenter/orderedSportList`
3. **Live or Prematch Events:**
   - `GET /api/ng/factsCenter/liveOrPrematchEvents?sportId=sr%3Asport%3A1`
   - *Response Structure:* Real-time fixtures, markets, and odds arrays.
4. **Important Events:**
   - `GET /api/ng/factsCenter/importantEvents?sportId=sr%3Asport%3A1`
5. **Odds Key & Flexible Bet V2:**
   - `GET /api/ng/factsCenter/flexiblebet/v2/getOddsKey`
6. **Banned Events / Markets:**
   - `GET /api/ng/factsCenter/banned/events`

### B. Betting, Orders & Slip Configuration
1. **Order Config / Cut-Bet:**
   - `POST /api/ng/orders/config/cutbet`
2. **Order Sharing / Placement:**
   - `POST /api/ng/orders/order` / `POST /api/ng/orders/share`
3. **Bonus Plans & Promotions:**
   - `GET /api/ng/promotion/v2/bonus/plans/valid`
   - `POST /api/ng/promotion/v1/sp/query`

### C. Account, Patron & Wallet Endpoints
1. **Wallet / Games Lobby Info:**
   - `GET /api/ng/games/lobby/v2/games/wallet_info`
2. **User Info / Inbox:**
   - `GET /inbox/v1/userInfos`
   - `GET /patron/account/cert/status`
   - `GET /patron/account/info/odds/format`
3. **Authentication & Session:**
   - `/patron/register/otp/v2/session`
   - `/patron/email/auth/verify`
   - `/patron/user/devices/refresh`

---

## 3. Automation Strategy & Edge Challenges
- **Cloudflare / WAF Protections:** Direct stateless HTTP requests to `/api/ng/` without proper headers (`User-Agent`, `Referer: https://www.sportybet.com/ng/`, `clientid: web`, `operid: 2`, cookies, TLS fingerprint) result in CloudFront 403 or WAF blocks.
- **Recommended Automation Engine:** Puppeteer / Playwright headless browser session paired with API interceptors or automated state preservation (`localStorage` / cookies).
- **Deployment Target:** Railway (`nixpacks.toml` / Dockerfile) with environment variables for credentials and headless browser drivers.
