# ptraker-api — Claude Development Guide

## Project
Personal investment portfolio tracker backend.
Tracks holdings across brokerage, retirement and bank accounts.

Keep tracked files environment-neutral — environment values go in the untracked
`.env` and the notes loaded via the workspace `CLAUDE.local.md`.

## Repos
- API:    https://github.com/dschoepel/ptraker-api     (E:\ptraker\ptraker-api)
- Client: https://github.com/dschoepel/ptraker-client  (E:\ptraker\ptraker-client)

## Stack
- Node.js 23 / Express 4
- Supabase PostgreSQL (self-hosted)
- yahoo-finance2 v4 (YahooFinance class pattern, not default export; requires Node ≥22, already satisfied)
- nodemailer (GoTrue v2.186 bug — all auth emails sent manually via generateLink)
- Winston logger

## Dev Infrastructure
- Dev Supabase: self-hosted slim stack on the LAN (host/ports in private notes)
  - Stack: supabase-ptraker, containers: ptraker-supabase-*
- ENABLE_EMAIL_AUTOCONFIRM=false (required)
- GoTrue action links (invite/reset) are passed through `toPublicLink()` (`utils/publicLink.js`), which rewrites the origin to `SUPABASE_PUBLIC_URL` — set it in dev too
- GoTrue v2.186 bug: invite AND recovery emails silently skipped
  → Use generateLink + nodemailer for BOTH invite and password reset

## Key Patterns

### Supabase Clients
```javascript
getAnonClient()   // respects RLS — for user-scoped queries
getAdminClient()  // bypasses RLS — for cross-user ops, history inserts
```

### yahoo-finance2 v4
```javascript
const YahooFinance = require('yahoo-finance2').default;
const yf = new YahooFinance({ suppressNotices: ['yahooSurvey', 'ripHistorical'] });
// use yf.quote(), yf.search() — autoc decommissioned
// yf.historical() maps to chart() internally in v3.14+; suppress 'ripHistorical' notice
// historical() requires explicit period2 (not undefined) or validation fails
// omit events option entirely — passing events:'history' maps to '' and fails ChartOptions schema
```
v4's only breaking change vs v3 is a Node ≥22 engine requirement (no API changes) — already satisfied by the Node 23 runtime in both dev and prod (`node:23-alpine`).

### Supabase .catch() — NOT supported on query builder
```javascript
// WRONG:
await supabase.from('table').insert({...}).catch(e => ...)
// CORRECT:
const { error } = await supabase.from('table').insert({...});
if (error) logger.warn(error.message);
// OR wrap in try/catch
```

### Scheduler (`services/scheduler.js`)
Three cron jobs, all started once from `server.js`:
- **Nightly** (`PRICE_REFRESH_CRON`, default `0 17 * * 1-5` = 5pm CT) — full price refresh + `captureSnapshot()`.
- **Intraday** (`INTRADAY_PRICE_REFRESH_CRON`, default `30 9-15 * * 1-5` = 9:30am-3:30pm ET) — price refresh only, no snapshot. Always runs in `America/New_York` regardless of `TZ`, since market hours are ET-based.
- **Snapshot settle** (`SNAPSHOT_SETTLE_CRON`, default `25 9 * * 2-6` = 9:25am ET Tue-Sat, always `America/New_York`) — price refresh, then `captureSnapshot(previousWeekdayMarketDate())` to overwrite the previous weekday's snapshot. Mutual fund NAVs (e.g. VTTHX) reach Yahoo the next morning, so the nightly snapshot holds the prior NAV until this runs. Skips the re-snapshot if the refresh throws.
- Snapshot dates are Eastern-time calendar dates (`marketDate()` in `snapshotService.js`), not UTC.
- All three call `fetchPrices()` (`services/priceRefresh.js`), which sources tickers from `positions` ∪ `watchlist` (via `getAllTrackedTickers`) — not `positions` alone — so watchlist-only tickers stay fresh too.
- Tickers with `price_cache.fetch_source = 'manual'` (hand-priced private holdings) are skipped by both `fetchPrices()` and `fetchPricesForTickers()` — reported as `skipped`, manual price preserved.

## Database Schema

### Tables
- `profiles` — display_name, role (user/admin/viewer), notification_settings JSONB, discoverable BOOLEAN
- `accounts` — institution, type, account_number_last4, is_active, include_in_snapshot, user_id
- `account_daily_snapshots` — user_id, account_id, snapshot_date DATE, total_value, total_cost_basis (NULL on backfill), is_backfilled; UNIQUE(account_id, snapshot_date)
- `positions` — ticker, shares, cost_basis, asset_type, as_of_date, account_id, user_id
- `price_cache` — shared, CASH always $1.00; `lowest_price` / `lowest_price_checked_at` hold the all-time low
- `import_history` — see constraints below
- `watchlist` — ticker, asset_name, asset_type, notes, added_from, added_at
- `importers` — id (PK, matches JS module key), name, description, instructions, file_types[], institutions[], is_default, is_active, is_manual, multi_account, display_order
- `user_importer_preferences` — (user_id, importer_id) PK, is_enabled; RLS per-user; default importers always shown regardless of preferences
- `user_invites` — invited_by, email, role, status
- `portfolio_shares` — owner_user_id, viewer_user_id, label
- `role_requests` — user_id, requested_role, message, status, reviewed_by

### Views (security_invoker=true)
- `portfolio_summary`, `account_summary` (includes last_imported_at), `net_worth_summary`
- `portfolio_summary` reports CASH cost as its current value (stored `cost_basis` is 0), so cash never counts as gain. Existing DBs need `docs/schema_cash_cost_basis.sql`; fresh installs get it from `schema.sql`.
- **Incomplete cost**: `portfolio_summary.cost_incomplete` is true when cost per share is zero or below the security's all-time low (`price_cache.lowest_price`, less 2%) — brokers send $0 for lots they have no history on. Gain/loss is NULL for those holdings and the rollups exclude them (`incomplete_cost_count`; `account_summary.tracked_cost_basis` is the cost that `total_gain_loss` covers). Don't compute gain as value − cost in the client. Migration: `docs/schema_cost_incomplete.sql`.
- `services/lowestPrice.js` fills `lowest_price` on startup, after the nightly job and after imports; re-read weekly because Yahoo closes are split-adjusted. It never throws, and skips if the columns don't exist yet.

### import_history Constraints
```sql
-- file_format CHECK: csv, qfx, ofx, manual ONLY
-- status CHECK: success, partial, failed ONLY
-- No rows_removed column
-- Columns: id, user_id, account_id, filename, file_format, institution,
--          status, rows_parsed, rows_imported, rows_skipped,
--          error_detail, as_of_date, imported_at
```

### Key SQL — handle_new_user trigger
```sql
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.profiles (id, display_name, role)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'display_name', split_part(NEW.email, '@', 1)),
    COALESCE(NEW.raw_user_meta_data->>'intended_role', 'user')
  );
  RETURN NEW;
END;
$$;
```

## Import Pipeline

### Importer Interface
All file importers must export:
- `id`, `name`, `description`, `fileTypes`, `institutions`
- `multiAccount: true` if handles multiple accounts
- `parseMulti(buffer)` → `{ accounts: [{ acctId, positions[] }], errors[] }` (multi-account)
- `parse(buffer)` → `positions[]` (single-account, legacy)
- `matchAccounts(parsedAccounts, dbAccounts)` → `{ matched, unmatched }`

### Current Importers
| Importer | File | Multi | Notes |
|---|---|---|---|
| `lpl_csv` | LPL Financial CSV | ✅ | Handles quoted newlines in descriptions; maps columns by **header name** (LPL reordered columns Nov 2026) — unrecognized layout returns an error, invalid symbols skipped |
| `ofx_qfx` | Any OFX/QFX | ✅ | Investment (INVSTMTMSGSRSV1) + Bank (BANKMSGSRSV1) |
| `cfcu_csv` | CFCU transaction CSV | ✅ | Multi-account, auto-matches by last4, uses first row balance per account |
| `manual` | No file | ❌ | Cash balance, or fund/stock by shares or market value |

### OFX/QFX Parser — Two Message Types
```
INVSTMTMSGSRSV1 → investment positions from <INVPOSLIST>
BANKMSGSRSV1    → bank balance from <LEDGERBAL> as CASH position
```

### Cost Basis Behaviour
- `ofx_qfx`: preserves existing cost_basis on update (OFX has no cost basis data)
- `lpl_csv`: full upsert — writes cost_basis from file
- `manual`: writes cost_basis as provided; blank keeps the existing cost, explicit 0 clears it

### Account Matching
All multi-account importers match by last-4 digits of account number.
```javascript
const last4 = String(parsed.acctId).slice(-4);
const dbAcct = dbAccounts.find(a => String(a.account_number_last4).trim() === last4);
```

## API Routes (all under /api/v1/)
- auth: login, logout, refresh, profile GET/PATCH, forgot-password, reset-password
- accounts: GET, POST, PATCH/:id, DELETE/:id  (`includeInSnapshot` bool accepted on PATCH)
- positions: GET list, DELETE/:id
- import: GET /importers (DB-filtered by user prefs), POST /upload (multipart + file type validation), POST /manual, GET /history
- prices: POST /refresh
- dashboard: GET
- analytics: GET /history?days=N, POST /backfill `{ lookbackDays }` (see snapshotService.js)
- watchlist: GET, GET /search, GET /:ticker/history, POST, PATCH/:ticker, DELETE/:ticker
- admin: GET/POST/DELETE /users, POST /invite, GET/PATCH /role-requests/:id, GET/PATCH/POST /notification-settings(/test), GET/POST/PATCH /importers
- shares: GET /, GET /discoverable-users, POST /, DELETE /:id, GET /:ownerId/dashboard
- user: POST /request-upgrade, GET /upgrade-request, GET /export, DELETE /account, GET/PATCH /importer-preferences

### Route Registration Order — matters!
```javascript
router.get('/discoverable-users', ...); // BEFORE /:ownerId/dashboard
router.get('/search', ...);             // BEFORE /:ticker
```

## Notifications
Stored in `profiles.notification_settings` JSONB:
```json
{
  "ntfy":  { "enabled": true, "url": "https://ntfy.example.com", "topic": "ptraker-alerts", "token": "" },
  "email": { "enabled": true, "recipient": "admin@example.com" }
}
```
Ntfy headers: sanitize with `str.replace(/[^\x00-\x7F]/g, '')`

## Environment Variables
Real values live in the untracked `.env` (and the private notes loaded via `CLAUDE.local.md`) — never in this file.
```
SUPABASE_URL=<internal Supabase/Kong URL>
SUPABASE_PUBLIC_URL=<browser-reachable Supabase URL — stored avatar URLs + GoTrue action-link rewrite>
SUPABASE_SERVICE_ROLE_KEY=<key>
SMTP_HOST=<smtp host>
SMTP_PORT=587
SMTP_USER=<smtp user>
SMTP_PASS=<password>
SMTP_SENDER_NAME=portfolioTraker
SMTP_FROM_EMAIL=<from address>
CLIENT_URL=http://localhost:5173
PRICE_REFRESH_CRON=0 17 * * 1-5          # nightly full refresh + snapshot, TZ env (default America/Chicago)
INTRADAY_PRICE_REFRESH_CRON=30 9-15 * * 1-5   # intraday refresh only, always America/New_York
SNAPSHOT_SETTLE_CRON=25 9 * * 2-6           # morning re-snapshot of previous weekday (fund NAVs), always America/New_York
```

## Pending / TODO
- [ ] Merrill Lynch CSV importer
- [ ] Schwab CSV importer
