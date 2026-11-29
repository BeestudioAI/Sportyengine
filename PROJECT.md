# SportyBet Booking-Code Telegram Bot — Project Charter

## Locked Goal (single source of truth)

Build a **multi-user Telegram bot** that:

1. **Scans X (Twitter) handles** known for leaking/booking SportyBet NG acca codes.
2. **Extracts SportyBet booking codes** — bare 6-character codes (e.g. `8A4B2K`) and
   `sportybet.com/ng` share URLs (`.../ng/order/share/...` or `?share=...` deep links).
3. **Lets Telegram users** (multi-tenant, isolated wallets) configure:
   - follow list (which X handles to watch),
   - **fixed stake range ₦10 – ₦200** per detected code,
   - optional per-handle enable/disable, delay/jitter, and kill-switch.
4. **Places bets automatically** on the operator's SportyBet NG account via the
   authenticated `/api/ng/orders/order` flow (session-replay of a real browser login).
5. **Funds wallets via Paystack NGN** — users deposit naira (test→live keys),
   each deposit credits that user's **isolated Naira wallet**. Bet placement deducts
   stake atomically (`prisma.$task`