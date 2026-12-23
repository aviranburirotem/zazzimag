// Instagram token storage.
// The token from Meta lasts 60 days. A weekly job refreshes it and saves the
// new one in Redis (Upstash, connected through Vercel → Storage). If Redis is
// not connected yet, the token from the IG_ACCESS_TOKEN env variable is used.

const KEY = "ig_access_token";

function redisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}

async function redis(cmd) {
  const cfg = redisConfig();
  if (!cfg) return null;
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  if (!res.ok) throw new Error(`Redis error ${res.status}`);
  const data = await res.json();
  return data.result ?? null;
}

export function hasStore() {
  return Boolean(redisConfig());
}

export async function getToken() {
  try {
    const stored = await redis(["GET", KEY]);
    if (stored) return stored;
  } catch (err) {
    console.error("Could not read token from Redis:", err.message);
  }
  return process.env.IG_ACCESS_TOKEN || null;
}

export async function saveToken(token, { expiresIn = 60 * 86400 } = {}) {
  await redis(["SET", KEY, token]);
  const now = Date.now();
  await redis(["SET", INFO, JSON.stringify({ renewedAt: new Date(now).toISOString(), expiresAt: new Date(now + expiresIn * 1000).toISOString() })]);
}

// When the token was last renewed and when it runs out (kept next to it).
const INFO = "ig_token_info";
export async function tokenInfo() {
  try { const v = await redis(["GET", INFO]); return v ? JSON.parse(v) : null; } catch { return null; }
}

// Extend the token for another 60 days. Meta allows this once the token is at least a day old.
// Runs from the daily jobs (when it's older than 5 days) and from the weekly Vercel timer.
export async function refreshToken({ ifOlderThanDays = 0 } = {}) {
  if (!redisConfig()) return { ok: false, error: "Storage (Upstash Redis) isn't connected." };
  const token = await getToken();
  if (!token) return { ok: false, error: "Instagram isn't connected." };
  if (ifOlderThanDays) {
    const info = await tokenInfo();
    // no record yet (a token saved before this was kept): count it from today, and renew it in 5 days
    if (!info) { await redis(["SET", INFO, JSON.stringify({ renewedAt: new Date().toISOString() })]); return { ok: true, skipped: true }; }
    if (info?.renewedAt && Date.now() - Date.parse(info.renewedAt) < ifOlderThanDays * 86400e3) return { ok: true, skipped: true };
  }
  const r = await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(token)}`);
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.access_token) return { ok: false, error: data.error?.message || `Instagram error ${r.status}` };
  await saveToken(data.access_token, { expiresIn: data.expires_in || 60 * 86400 });
  return { ok: true, validForDays: Math.round((data.expires_in || 0) / 86400) };
}

// ---- Hidden Instagram posts (chosen in the console → Instagram tab) ----
const HIDDEN_KEY = "ig_hidden";

export async function getHiddenPosts() {
  try {
    const raw = await redis(["GET", HIDDEN_KEY]);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.map(String) : [];
  } catch (err) {
    console.error("Could not read hidden posts:", err.message);
    return [];
  }
}

export async function setHiddenPosts(ids) {
  return redis(["SET", HIDDEN_KEY, JSON.stringify(ids.map(String))]);
}

// ---- small JSON store helpers (used by the Instagram posting queue) ----
export async function getJSON(key, fallback) {
  try { const raw = await redis(["GET", key]); return raw ? JSON.parse(raw) : fallback; }
  catch (err) { console.error(`Could not read ${key}:`, err.message); return fallback; }
}
// several keys in one request (missing ones come back as fallback)
export async function mgetJSON(keys, fallback = null) {
  if (!keys.length) return [];
  const raw = (await redis(["MGET", ...keys])) || [];
  return keys.map((_, i) => { try { return raw[i] ? JSON.parse(raw[i]) : fallback; } catch { return fallback; } });
}
export async function setJSON(key, value) {
  return redis(["SET", key, JSON.stringify(value)]);
}
// true if we got the lock (it expires by itself after `seconds`)
export async function lock(key, seconds) {
  return (await redis(["SET", key, String(Date.now()), "NX", "EX", String(seconds)])) === "OK";
}
export async function unlock(key) {
  return redis(["DEL", key]);
}
