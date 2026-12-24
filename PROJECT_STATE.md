# AirBridge: Project State

_Updated 9 Dec 2026, branch `refactor/feature-modules-cloud-api` (not yet committed)._

## 1. At a glance

- **What:** WhatsApp shop selling Rechargely's catalogue (airtime, data, ZESA, bills), paid with EcoCash, fulfilled from AirBridge's Rechargely USD wallet.
- **Stack:** Node 18+, Express 4, PostgreSQL, Redis + BullMQ, WhatsApp Cloud API (+ WhatsApp Flows), Rechargely API, EcoCash Direct Merchant API.
- **Processes:** `app/api.js` (HTTP), `app/worker.js` (fulfilment), `app/scheduler.js` (timed jobs, one copy).
- **Tests:** 7 unit tests, 16 end-to-end tests against fake Rechargely/EcoCash/WhatsApp. All pass.
- **Not done yet:** nothing tested against real Rechargely, Meta or EcoCash. See section 5.

## 2. How an order works

1. Customer sends **hi**. If `WA_ORDER_FLOW_ID` is set, the bot sends the order Flow (flow_token = new order id); otherwise the text/list menu. **menu** always gives the list menu.
2. Customer picks category → provider → product, enters the reference (number, meter, smartcard…), amount and EcoCash number. Both UIs use `chat/ordering.js`, so the rules are identical:
   - reference format (and phone network must match the product's network)
   - amount within min/max, AirBridge cap ($200) and new-customer cap ($50)
   - wallet must cover it; product not paused after a Rechargely outage
   - **pre-auth** with Rechargely: catches a wrong number/meter before money moves and returns the account name for the summary. In the Flow it waits at most 4 s; if slower, the worker pre-auths later.
3. Customer confirms → order saved `PENDING` → EcoCash USSD push.
4. EcoCash callback (signature-checked, then confirmed by our own status lookup) or the scheduler's poll → `PAID` → job on the `fulfil` queue. Unpaid after 10 min → `EXPIRED`.
5. Worker: wallet check, fresh pre-auth if the token is old, writes **`FULFILLING`**, debits the ledger, sends **auth once**:
   - `00` → `DISPATCHED`, receipt (ZESA token grouped in 4s), reference saved for next time
   - 202 / `68` → `PROCESSING`, ops alerted
   - declined / refunded → `REFUND_DUE`, ledger reversed, customer told
   - timeout / unclear → `NEEDS_REVIEW`, ops alerted, **never retried**
   - Problems before `FULFILLING` retry with backoff (6 tries); if they run out → `REFUND_DUE`.
6. Scheduler moves anything stuck in `FULFILLING` for 10 min to `NEEDS_REVIEW`.
7. Ops close reviews (`POST /admin/orders/:ref/resolve`) after checking Rechargely's Transactions report, and record EcoCash refunds (`POST /admin/orders/:ref/refunded`).

## 3. Data (migrations in `src/db/migrations`)

- `transactions` (orders): category, biller, product, bill_reference, amount, fee, total, payer, Rechargely request id / pre-auth token, receipt JSON, review note, refund ref, timestamps per status.
- `products` (synced hourly; your columns: enabled, fees, max override, sort) and `category_settings`.
- `wallet_accounts` + `wallet_ledger` (TOPUP, DEBIT, REVERSAL, ADJUSTMENT; each reference unique, so nothing posts twice).
- `fulfilment_attempts`: every pre-auth/auth request and response.
- `customer_references`: saved numbers/meters, offered as buttons.
- `audit_log`: every status change.

Old airtime rows are back-filled by `003_rechargely.sql`. Run `npm run migrate`.

## 4. Decisions and deviations from the report

- **Baileys removed, not kept as a fallback.** A number on the Cloud API can't also run a WhatsApp Web session. `messaging/client.js` is the only place that sends, so another channel could be added there.
- **`redis5/` kept locally** (git-ignored); the report suggested deleting it, but it's the local Redis on port 6380.
- **Flow code from the zip was adapted, not copied:** sessions in Redis (`flow:{token}`, 30 min) instead of memory; our catalogue (database) instead of the sample JSON; our env names (`WHATSAPP_APP_SECRET` for signatures, required — the zip skipped the check when unset); Express 4.
- **A Flow completion can be used once** (the session is deleted when the order is placed) and only by the number it was sent to.
- **Rechargely 401 on auth** is re-sent once after a new login (a 401 means the request was refused before processing). Change this if Rechargely says otherwise.
- **Network-direct airtime code is gone** (Econet/NetOne/Telecel credentials in `.env` are no longer used).

## 5. Open questions for Rechargely

The partner docs weren't available, so the client reads these defensively (`pick()` in `fulfilment/rechargely.js`) and stores every raw response in `fulfilment_attempts`:

1. Exact response field names: account holder name (pre-auth), transaction reference, ZESA token and units (auth), product fields (category, provider, fixed/variable price, min/max).
2. How long a `preAuthToken` lives (we assume 5 min; `RECHARGELY_PREAUTH_TTL_SECONDS`).
3. Is there any way to look up a transaction by `requestId`? Without it, every unclear auth is a manual review.
4. What happens if the same `requestId` is authed twice (we never do, but a 409 is treated as unknown).
5. Wallet balance endpoint (we keep our own ledger; you reconcile daily).

## 6. Your to-dos before going live

- [ ] Rechargely **test** key (`rly_pk_test_…`) → run real test-number orders, compare the raw responses with section 5, adjust `pick()` names.
- [ ] Rechargely KYC and live key; fund the wallet; record the top-up in admin.
- [ ] Meta: permanent token, webhook, Flow keys + upload, create/publish the Flow, approved ops alert template.
- [ ] EcoCash live credentials and callback URL.
- [ ] Enable the products and set fees (`/admin/catalogue`).
- [ ] Hosting: three processes, one scheduler; Redis 6.2+ in production.
- [ ] Decide on the EcoCash refund process (manual today).

## 7. Commands

```bash
npm start / npm run start:worker / npm run start:scheduler
npm run migrate
npm test
npm run test:integration
```
