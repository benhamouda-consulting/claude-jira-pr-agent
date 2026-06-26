// Push notifications for the daemons. Provider is config.notify.provider:
//   "telegram"  -> env TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID  (recommended, reliable)
//   "callmebot" -> env CALLMEBOT_PHONE + CALLMEBOT_APIKEY     (WhatsApp, free relay)
// Fire-and-forget: failures are logged, never thrown — a notify problem must never
// affect PR/review work. Only titles/links are sent — never code or secrets.
import { config } from "./config.js";

const set = (v) => v && !v.startsWith("PLACEHOLDER");

function eventEnabled(event) {
  const n = config.notify;
  if (!n?.enabled) return false;
  return !n.events || n.events.includes(event);
}

async function fetchTimeout(url, opts = {}, ms = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!set(token) || !set(chat)) return;
  const res = await fetchTimeout(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
  });
  if (!res.ok) console.warn(`  ⚠ Telegram notify failed (${res.status})`);
}

async function sendCallMeBot(text) {
  const phone = process.env.CALLMEBOT_PHONE;
  const apikey = process.env.CALLMEBOT_APIKEY;
  if (!set(phone) || !set(apikey)) return;
  const url =
    `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}` +
    `&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(apikey)}`;
  const res = await fetchTimeout(url);
  if (!res.ok) console.warn(`  ⚠ WhatsApp notify failed (${res.status})`);
}

export async function notify(event, text) {
  if (!eventEnabled(event)) return;
  const provider = config.notify?.provider || "telegram";
  try {
    if (provider === "telegram") await sendTelegram(text);
    else if (provider === "callmebot") await sendCallMeBot(text);
  } catch (e) {
    console.warn(`  ⚠ notify error: ${e.message}`);
  }
}
