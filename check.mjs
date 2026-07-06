// Shopee restock watcher — runs a real (Playwright) browser because Shopee blocks
// plain/logged-out requests (anti-bot error 90309999) even with a valid cookie.
// It reads live stock via Shopee's item API from inside the logged-in browser, and
// sends ONE Telegram alert when the item flips from out-of-stock to in-stock.
//
// State (for dedup) lives in ./state.json, persisted between GitHub Actions runs
// via actions/cache. Config comes from env vars (see the workflow / README).
import { chromium } from "playwright";
import { readFile, writeFile } from "node:fs/promises";

const ITEM = process.env.SHOPEE_ITEM_ID || "49113114415";
const SHOP = process.env.SHOPEE_SHOP_ID || "575939699";
const PRODUCT_URL = process.env.SHOPEE_ITEM_URL || `https://shopee.co.th/product/${SHOP}/${ITEM}`;
const COOKIE = process.env.SHOPEE_COOKIE || "";
const STATE_FILE = process.env.STATE_FILE || "state.json";
const DEBUG = process.env.DEBUG === "1";

if (!COOKIE) {
  console.error("SHOPEE_COOKIE is required.");
  process.exit(1);
}

function parseCookies(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    return JSON.parse(trimmed).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain || ".shopee.co.th",
      path: c.path || "/"
    }));
  }
  return trimmed
    .split(/;\s*/)
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf("=");
      return { name: pair.slice(0, i).trim(), value: pair.slice(i + 1).trim(), domain: ".shopee.co.th", path: "/" };
    });
}

function formatPrice(price) {
  if (typeof price !== "number" || price <= 0) return null;
  return `฿${(price / 100000).toLocaleString("th-TH", { maximumFractionDigits: 0 })}`;
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) {
    console.log("(no TELEGRAM_BOT_TOKEN/CHAT_ID — would have sent):\n" + text);
    return false;
  }
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true })
    });
    if (!r.ok) console.error("Telegram send failed:", r.status, await r.text());
    return r.ok;
  } catch (e) {
    console.error("Telegram send error:", e.message);
    return false;
  }
}

async function readState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

// Returns { cookieValid, stockKnown, inStock, stock, name, priceLabel, method }.
async function checkStock() {
  const browser = await chromium.launch({ headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  const ctx = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    locale: "th-TH",
    timezoneId: "Asia/Bangkok",
    viewport: { width: 1280, height: 900 },
    extraHTTPHeaders: { "Accept-Language": "th-TH,th;q=0.9,en;q=0.8" }
  });
  await ctx.addCookies(parseCookies(COOKIE));
  await ctx.addInitScript(() => Object.defineProperty(navigator, "webdriver", { get: () => false }));
  const page = await ctx.newPage();

  try {
    await page.goto("https://shopee.co.th/", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(2500);

    // 1) Preferred: call the item API from inside the logged-in browser (it computes
    //    Shopee's anti-bot signature for us).
    const api = await page.evaluate(async ([shop, item]) => {
      try {
        const r = await fetch(`/api/v4/item/get?itemid=${item}&shopid=${shop}`, {
          headers: { "x-api-source": "pc", "x-shopee-language": "th" }
        });
        const j = await r.json();
        if (!j || (j.error && j.error !== 0) || !j.data) return { error: j?.error ?? "no-data" };
        const d = j.data;
        const modelStock = (d.models || []).reduce((a, m) => a + (m.stock || 0), 0);
        const stock = typeof d.stock === "number" ? d.stock : d.normal_stock ?? modelStock;
        return { stock, status: d.status, name: d.name, price: d.price ?? d.price_min };
      } catch (e) {
        return { fetchError: String(e) };
      }
    }, [SHOP, ITEM]);

    if (api && api.stock !== undefined && !api.error && !api.fetchError) {
      return {
        cookieValid: true,
        stockKnown: true,
        inStock: (api.stock ?? 0) > 0 && api.status !== 0,
        stock: api.stock ?? null,
        name: api.name ?? null,
        priceLabel: formatPrice(api.price),
        method: "api"
      };
    }
    if (DEBUG) console.log("API path unavailable:", JSON.stringify(api));

    // 2) Fallback: render the product page and read the DOM.
    await page.goto(PRODUCT_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(6000);
    const info = await page.evaluate(() => {
      const t = document.body.innerText || "";
      return {
        oos: /(สินค้าหมด|หมดแล้ว|Out of Stock|สินค้าหมดชั่วคราว)/i.test(t),
        buy: /(ซื้อสินค้า|หยิบใส่ตะกร้า|เพิ่มลงในรถเข็น|Add to Cart|Buy Now)/i.test(t),
        loginWall: /(ยังไม่ได้เข้าสู่ระบบ|โปรดเข้าสู่ระบบ|please log ?in)/i.test(t),
        snippet: t.slice(0, 300)
      };
    });
    if (DEBUG) console.log("DOM snippet:", info.snippet);
    if (info.loginWall) return { cookieValid: false, stockKnown: false, method: "loginwall" };
    if (info.buy || info.oos) {
      return { cookieValid: true, stockKnown: true, inStock: info.buy && !info.oos, stock: null, name: null, priceLabel: null, method: "dom" };
    }
    // Couldn't tell — don't guess.
    return { cookieValid: true, stockKnown: false, method: "unknown" };
  } catch (e) {
    console.error("Browser check failed:", e.message);
    return { cookieValid: true, stockKnown: false, method: "error" };
  } finally {
    await browser.close();
  }
}

const prev = await readState();
const result = await checkStock();
console.log("check:", JSON.stringify({ itemId: ITEM, ...result }));

const next = { ...prev, lastCheckedAt: new Date().toISOString(), lastMethod: result.method };

if (!result.cookieValid) {
  // Cookie expired/invalid — alert once so you know to refresh the SHOPEE_COOKIE secret.
  if (!prev.cookieErrorNotified) {
    await sendTelegram(
      `⚠️ <b>Shopee cookie expired</b>\nThe restock watcher can't log in anymore.\nRefresh the SHOPEE_COOKIE GitHub secret.\n${PRODUCT_URL}`
    );
    next.cookieErrorNotified = true;
  }
  await writeFile(STATE_FILE, JSON.stringify(next, null, 2));
  console.error("Cookie invalid/expired — exiting non-zero so the run is flagged.");
  process.exit(2);
}

next.cookieErrorNotified = false;

if (!result.stockKnown) {
  // Inconclusive read (transient). Keep previous stock state, don't alert.
  await writeFile(STATE_FILE, JSON.stringify(next, null, 2));
  console.log("Stock read inconclusive this run; no change made.");
  process.exit(0);
}

const alreadyNotified = prev.notifiedInStock === true;
let sent = false;
if (result.inStock && !alreadyNotified) {
  const name = result.name || "Shopee item";
  const priceLine = result.priceLabel ? `\nPrice: <b>${result.priceLabel}</b>` : "";
  const stockLine = typeof result.stock === "number" ? `\nStock left: ${result.stock}` : "";
  sent = await sendTelegram(`🟢 <b>BACK IN STOCK</b>\n<b>${name}</b>${priceLine}${stockLine}\n${PRODUCT_URL}`);
}

// notifiedInStock stays true for the whole in-stock streak (alert once), and resets
// when the item goes out of stock, so the next restock alerts again.
next.inStock = result.inStock;
next.notifiedInStock = result.inStock ? alreadyNotified || sent : false;
next.lastStock = result.stock ?? prev.lastStock ?? null;
next.name = result.name ?? prev.name ?? null;

await writeFile(STATE_FILE, JSON.stringify(next, null, 2));
console.log(`done: inStock=${result.inStock} notified=${sent} (alreadyNotified=${alreadyNotified})`);
