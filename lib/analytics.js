// Analytics: one view (console → Analytics) built from two sources.
//
// 1. Vercel Web Analytics (the cookie-free counter on every page). Vercel keeps only 30 days on the free
//    plan, so every day the site copies each day's numbers into its own storage (Redis, one key per month:
//    "va:YYYY-MM" → { "YYYY-MM-DD": day }), where they stay for good. Days are UTC days.
//      day = { pv, v, p: [[path, pv, v]…], c: [[country, pv, v]…], r: [[site it came from, pv, v]…], d: [[device, pv, v]…], full }
//      (up to 100 of each; the rest as "(other)"; full = the lists were copied too, not only the totals)
//    Needs a Vercel access token (console → Analytics → Connections).
// 2. Google Analytics (GA4 Data API): time spent, real unique visitors, sources. Google keeps its reports
//    for good, so they're read live. Needs a service account key and the property's number.
import crypto from "node:crypto";
import { getJSON, setJSON, mgetJSON } from "./token.js";

export const AN = { vercel: "an_vercel", ga: "an_ga", last: "an_archived" }; // Redis
const PROJECT = "zazzimag";
const day = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return day(d); };

// ---------- Vercel ----------
async function vq(cfg, path, params) {
  const u = new URL(`https://api.vercel.com${path}`);
  for (const [k, v] of Object.entries(params)) [].concat(v).forEach((x) => u.searchParams.append(k, x));
  u.searchParams.set("projectId", cfg.projectId || PROJECT);
  if (cfg.teamId) u.searchParams.set("teamId", cfg.teamId);
  const r = await fetch(u, { headers: { Authorization: `Bearer ${cfg.token}` } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error?.message || `Vercel answered ${r.status}`), { status: r.status });
  return d;
}
// check a token and find which account the project is in (a personal account, or one of the teams)
export async function connectVercel(token) {
  const tryCfg = async (cfg) => { await vq(cfg, "/v1/query/web-analytics/visits/count", {}); return cfg; };
  try { return await tryCfg({ token }); } catch (err) { if (err.status === 401) throw new Error("Vercel didn't accept that token."); }
  const r = await fetch("https://api.vercel.com/v2/teams", { headers: { Authorization: `Bearer ${token}` } });
  const teams = (await r.json().catch(() => ({}))).teams || [];
  for (const t of teams) { try { return await tryCfg({ token, teamId: t.id }); } catch {} }
  throw new Error("The token works, but the zazzimag project or its Web Analytics couldn't be found with it. Make the token for the account (or team) that owns the project.");
}
const rows = (d, key) => (d.data || []).filter((x) => x[key] != null).map((x) => [x[key] === "Others" ? "(other)" : x[key] || "", x.pageviews || 0, x.visitors || 0]);
// copy the last `days` days (up to today) into storage. Days already copied in full are skipped (except the
// last 2, which may still change), so a run picks up where the last one stopped. Vercel allows about 400 of
// these requests an hour (4 per day copied): when it says "too many", what's done is kept and the rest
// follows on the next run (the daily check, or "update now" later).
export async function archiveVercel(days = 3) {
  const cfg = await getJSON(AN.vercel, null);
  if (!cfg?.token) return { ok: false, error: "Vercel isn't connected." };
  const until = day(new Date()), since = addDays(until, -(days - 1)), fresh = addDays(until, -1);
  const months = []; for (let d = since; d <= until; d = addDays(d, 1)) if (!months.includes(d.slice(0, 7))) months.push(d.slice(0, 7));
  const stored = Object.assign({}, ...(await mgetJSON(months.map((m) => `va:${m}`), null)).map((x) => x || {}));
  const totals = await vq(cfg, "/v1/query/web-analytics/visits/aggregate", { by: "day", since: `${since}T00:00:00.000Z`, until: new Date().toISOString(), limit: 100 });
  const list = (totals.data || []).map((x) => ({ date: String(x.timestamp).slice(0, 10), pv: x.pageviews || 0, v: x.visitors || 0 }))
    .filter((x) => x.date >= since && !(stored[x.date]?.full && x.date < fresh && stored[x.date].pv === x.pv));
  const out = {};
  let i = 0, limited = false;
  const work = async () => {
    while (i < list.length && !limited) {
      const t = list[i++];
      if (!t.pv) { out[t.date] = { pv: 0, v: 0, p: [], c: [], r: [], d: [], full: true }; continue; }
      // the whole day (asking from a date to the same date gives only its first moment)
      const q = (by, limit) => vq(cfg, "/v1/query/web-analytics/visits/aggregate", { by, since: `${t.date}T00:00:00.000Z`, until: `${t.date}T23:59:59.999Z`, limit });
      try {
        const [p, c, r, d] = await Promise.all([q("requestPath", 100), q("country", 100), q("referrerHostname", 100), q("deviceType", 10)]);
        out[t.date] = { pv: t.pv, v: t.v, p: rows(p, "requestPath"), c: rows(c, "country"), r: rows(r, "referrerHostname"), d: rows(d, "deviceType"), full: true };
      } catch (err) {
        if (err.status === 429) { limited = true; if (!stored[t.date]) out[t.date] = { pv: t.pv, v: t.v, p: [], c: [], r: [], d: [] }; }
        else throw err;
      }
    }
  };
  await Promise.all([work(), work()]);
  for (const t of list) if (!out[t.date] && !stored[t.date]) out[t.date] = { pv: t.pv, v: t.v, p: [], c: [], r: [], d: [] }; // totals at least
  const touched = [...new Set(Object.keys(out).map((d) => d.slice(0, 7)))];
  const cur = await mgetJSON(touched.map((m) => `va:${m}`), null);
  await Promise.all(touched.map((m, k) => {
    const obj = cur[k] || {};
    for (const [d, v] of Object.entries(out)) if (d.startsWith(m)) obj[d] = v;
    return setJSON(`va:${m}`, obj);
  }));
  const done = Object.values(out).filter((x) => x.full).length, left = list.length - done;
  await setJSON(AN.last, { at: new Date().toISOString(), days: done, left });
  return { ok: true, days: done, left, limited };
}
// the stored days between from and to (YYYY-MM-DD, inclusive)
export async function readVercel(from, to) {
  const months = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); ) { months.push(m); const [y, mo] = m.split("-").map(Number); m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`; }
  const data = await mgetJSON(months.map((m) => `va:${m}`), null);
  const days = {};
  data.forEach((obj) => { for (const [d, v] of Object.entries(obj || {})) if (d >= from && d <= to) days[d] = v; });
  return days;
}

// ---------- Google Analytics ----------
const b64u = (b) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
let gaToken = { t: "", exp: 0, email: "" };
async function gaAccess(sa) {
  if (gaToken.t && gaToken.email === sa.client_email && Date.now() < gaToken.exp) return gaToken.t;
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/analytics.readonly", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const sig = b64u(crypto.sign("RSA-SHA256", Buffer.from(`${head}.${claim}`), sa.private_key));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claim}.${sig}` }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Google didn't accept the key: ${d.error_description || d.error || r.status}`);
  gaToken = { t: d.access_token, exp: Date.now() + 50 * 60000, email: sa.client_email };
  return gaToken.t;
}
async function gaBatch(cfg, requests) {
  const t = await gaAccess(cfg.sa);
  const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${cfg.propertyId}:batchRunReports`, { method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: JSON.stringify({ requests }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error?.status === "PERMISSION_DENIED" ? `Google says this key can't read property ${cfg.propertyId}. In Google Analytics → Admin → Property access management, add ${cfg.sa.client_email} as a Viewer.` : d.error?.message || `Google answered ${r.status}`);
  return d.reports || [];
}
const gaRows = (rep) => (rep?.rows || []).map((r) => [...(r.dimensionValues || []).map((x) => x.value), ...(r.metricValues || []).map((x) => Number(x.value))]);
export async function checkGA(cfg) { await gaBatch(cfg, [{ dateRanges: [{ startDate: "7daysAgo", endDate: "today" }], metrics: [{ name: "activeUsers" }] }]); }
export async function readGA(from, to) {
  const cfg = await getJSON(AN.ga, null);
  if (!cfg?.sa || !cfg.propertyId) return null;
  const range = [{ startDate: from, endDate: to }], M = (...n) => n.map((name) => ({ name }));
  const rep = (dims, mets, order, limit = 250) => ({ dateRanges: range, dimensions: dims.map((name) => ({ name })), metrics: M(...mets), ...(order ? { orderBys: [{ metric: { metricName: order }, desc: true }] } : {}), limit });
  const [a, b, c] = await Promise.all([
    gaBatch(cfg, [
      rep(["date"], ["activeUsers", "screenPageViews", "sessions", "userEngagementDuration"], null, 10000),
      rep(["pagePath"], ["screenPageViews", "activeUsers", "userEngagementDuration"], "screenPageViews", 2000),
      rep(["countryId"], ["activeUsers", "screenPageViews", "sessions"], "activeUsers", 300),
      rep(["sessionSource", "sessionMedium"], ["sessions", "activeUsers", "userEngagementDuration"], "sessions", 500),
      { dateRanges: range, metrics: M("activeUsers", "newUsers", "screenPageViews", "sessions", "averageSessionDuration", "userEngagementDuration", "engagementRate") },
    ]),
    gaBatch(cfg, [
      rep(["deviceCategory"], ["activeUsers", "screenPageViews"], "activeUsers", 20),
      rep(["city", "countryId"], ["activeUsers", "screenPageViews"], "activeUsers", 1000),
      rep(["language"], ["activeUsers"], "activeUsers", 200),
      rep(["browser"], ["activeUsers"], "activeUsers", 100),
      rep(["operatingSystem"], ["activeUsers"], "activeUsers", 100),
    ]),
    gaBatch(cfg, [
      rep(["landingPage"], ["sessions", "activeUsers", "userEngagementDuration"], "sessions", 1000),
      rep(["dayOfWeek"], ["activeUsers", "sessions"], null, 10),
      rep(["hour"], ["activeUsers", "sessions"], null, 30),
      rep(["newVsReturning"], ["activeUsers", "sessions"], null, 5),
      rep(["sessionDefaultChannelGroup"], ["sessions", "activeUsers"], "sessions", 30),
    ]),
  ]);
  const tot = gaRows(a[4])[0] || [];
  const two = (r) => gaRows(r).map(([k, n]) => ({ k, n }));
  return {
    days: gaRows(a[0]).map(([d, users, views, sessions, eng]) => ({ date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, users, views, sessions, eng })),
    pages: gaRows(a[1]).map(([path, views, users, eng]) => ({ path, views, users, eng })),
    countries: gaRows(a[2]).map(([code, users, views, sessions]) => ({ code, users, views, sessions })),
    sources: gaRows(a[3]).map(([source, medium, sessions, users, eng]) => ({ source, medium, sessions, users, eng })),
    devices: gaRows(b[0]).map(([device, users, views]) => ({ device, users, views })),
    cities: gaRows(b[1]).map(([city, code, users, views]) => ({ city, code, users, views })),
    languages: two(b[2]), browsers: two(b[3]), systems: two(b[4]),
    landing: gaRows(c[0]).map(([path, sessions, users, eng]) => ({ path, sessions, users, eng })),
    weekdays: gaRows(c[1]).map(([d, users, sessions]) => ({ d: +d, users, sessions })),
    hours: gaRows(c[2]).map(([h, users, sessions]) => ({ h: +h, users, sessions })),
    returning: two(c[3]), channels: gaRows(c[4]).map(([k, sessions, users]) => ({ k, sessions, users })),
    totals: { users: tot[0] || 0, newUsers: tot[1] || 0, views: tot[2] || 0, sessions: tot[3] || 0, avgSession: tot[4] || 0, eng: tot[5] || 0, engagementRate: tot[6] || 0 },
  };
}

// When are people around? Site visits by Israel hour × country and weekday × hour (Google), for "best time to post".
export async function readGAHours(from, to) {
  const cfg = await getJSON(AN.ga, null);
  if (!cfg?.sa || !cfg.propertyId) return null;
  const range = [{ startDate: from, endDate: to }], M = (...n) => n.map((name) => ({ name }));
  const r = await gaBatch(cfg, [
    { dateRanges: range, dimensions: [{ name: "hour" }, { name: "countryId" }], metrics: M("activeUsers", "sessions", "userEngagementDuration"), limit: 5000 },
    { dateRanges: range, dimensions: [{ name: "dayOfWeek" }, { name: "hour" }], metrics: M("activeUsers", "sessions"), limit: 500 },
    { dateRanges: range, dimensions: [{ name: "date" }, { name: "hour" }, { name: "sessionSource" }], metrics: M("sessions"), limit: 10000 },
  ]);
  return {
    byHourCountry: gaRows(r[0]).map(([h, c, users, sessions, eng]) => ({ h: +h, c, users, sessions, eng })),
    byDayHour: gaRows(r[1]).map(([d, h, users, sessions]) => ({ d: +d, h: +h, users, sessions })),
    byDateHourSource: gaRows(r[2]).map(([date, h, src, sessions]) => ({ date, h: +h, src, sessions })),
  };
}
