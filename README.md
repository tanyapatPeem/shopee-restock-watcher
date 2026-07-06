# Shopee restock watcher

Pings a Telegram bot when a specific Shopee item comes back in stock. Runs entirely on
GitHub Actions (free on public repos) — no server, no always-on computer.

Default item: `https://shopee.co.th/product/575939699/49113114415`
(BANDAI One Piece Card Game Premium Card Collection — 29th Anniversary).

## Why it needs a cookie + a real browser

Shopee walls this item behind a **logged-in session** and blocks plain/automated
requests with anti-bot error `90309999` — even when you send a valid cookie. So the
check runs a real headless browser (Playwright) authenticated with **your** exported
Shopee cookie, and reads stock from Shopee's own item API inside that browser.

Trade-off: the cookie **expires every few days**. When it does you'll get a one-time
"Shopee cookie expired" Telegram alert (and the Actions run turns red) — just refresh
the `SHOPEE_COOKIE` secret.

## Setup

### 1. Add three GitHub secrets
Repo → **Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Value |
|---|---|
| `SHOPEE_COOKIE` | Your logged-in `shopee.co.th` cookie header (see below) |
| `TELEGRAM_BOT_TOKEN` | Your Telegram bot token (from @BotFather) |
| `TELEGRAM_CHAT_ID` | Your Telegram chat id (from @userinfobot) |

**Getting the cookie:** log in to shopee.co.th in Chrome → DevTools → Network → reload →
click any `shopee.co.th` request → Request Headers → copy the whole `cookie:` value.

### 2. That's it
The workflow (`.github/workflows/watch.yml`) runs every ~5 minutes. Trigger a test run
manually from the **Actions** tab → *Shopee restock watch* → **Run workflow**.

## Behaviour
- Alerts **once** when the item flips out-of-stock → in-stock.
- Stays quiet while it remains in stock, and re-arms after it sells out again.
- State is kept in `state.json`, persisted between runs via GitHub Actions cache.

## Watch a different item
Edit `SHOPEE_ITEM_ID` / `SHOPEE_SHOP_ID` in `.github/workflows/watch.yml` (find both in
the product URL: `shopee.co.th/product/<SHOP_ID>/<ITEM_ID>`).

## Test locally
```bash
npm install
SHOPEE_COOKIE="$(cat .shopee-cookie.local)" node check.mjs   # dry run, prints stock
# add TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID env vars to also send a real alert
```

## Notes
- GitHub schedules are best-effort; expect ~5–15 min granularity, not exact.
- GitHub auto-disables scheduled workflows after ~60 days of **no repo activity**. You'll
  get a warning email; push any commit (or re-enable in the Actions tab) to keep it alive.
