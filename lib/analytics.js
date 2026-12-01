// Analytics: one view (console → Analytics) built from two sources.
//
// 1. Vercel Web Analytics (the cookie-free counter on every page). Vercel keeps only 30 days on the free
//    plan, so every day the site copies each day's numbers into its own storage (Redis, one key per month:
//    "va:YYYY-MM" → { "YYYY-MM-DD": day }), where they stay for good. Days are UTC days.
//      day = { pv, v, p: [[path, pv, v]…], c: [[country, pv, v]…], r: [[site it came from, pv, v]…], d: [[device, pv, v]…] }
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
const rows = (d, key) => (d.data || []).filter((x) => x[key] != null && x[key] !== "Others").map((x) => [x[key] || "", x.pageviews || 0, x.visitors || 0]);
// copy the last `days` days (up to today) into storage
export async function archiveVercel(days = 3) {
  const cfg = await getJSON(AN.vercel, null);
  if (!cfg?.token) return { ok: false, error: "Vercel isn't connected." };
  const until = day(new Date()), since = addDays(until, -(days - 1));
  const totals = await vq(cfg, "/v1/query/web-analytics/visits/aggregate", { by: "day", since, until, limit: 100 });
  const list = (totals.data || []).map((x) => ({ date: String(x.timestamp).slice(0, 10), pv: x.pageviews || 0, v: x.visitors || 0 })).filter((x) => x.date >= since);
  const out = {};
  let i = 0;
  const work = async () => {
    while (i < list.length) {
      const t = list[i++];
      if (!t.pv) { out[t.date] = { pv: 0, v: 0, p: [], c: [], r: [], d: [] }; continue; }
      const q = (by, limit) => vq(cfg, "/v1/query/web-analytics/visits/aggregate", { by, since: t.date, until: t.date, limit });
      const [p, c, r, d] = await Promise.all([q("requestPath", 60), q("country", 60), q("referrerHostname", 40), q("deviceType", 10)]);
      out[t.date] = { pv: t.pv, v: t.v, p: rows(p, "requestPath"), c: rows(c, "country"), r: rows(r, "referrerHostname"), d: rows(d, "deviceType") };
    }
  };
  await Promise.all([work(), work(), work()]);
  // merge into the month keys
  const months = [...new Set(Object.keys(out).map((d) => d.slice(0, 7)))];
  const cur = await mgetJSON(months.map((m) => `va:${m}`), null);
  await Promise.all(months.map((m, k) => {
    const obj = cur[k] || {};
    for (const [d, v] of Object.entries(out)) if (d.startsWith(m)) obj[d] = v;
    return setJSON(`va:${m}`, obj);
  }));
  await setJSON(AN.last, { at: new Date().toISOString(), days: Object.keys(out).length });
  return { ok: true, days: Object.keys(out).length };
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
  const [a, b] = await Promise.all([
    gaBatch(cfg, [
      { dateRanges: range, dimensions: [{ name: "date" }], metrics: M("activeUsers", "screenPageViews", "sessions", "userEngagementDuration"), limit: 5000 },
      { dateRanges: range, dimensions: [{ name: "pagePath" }], metrics: M("screenPageViews", "activeUsers", "userEngagementDuration"), orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }], limit: 200 },
      { dateRanges: range, dimensions: [{ name: "countryId" }], metrics: M("activeUsers", "screenPageViews"), orderBys: [{ metric: { metricName: "activeUsers" }, desc: true }], limit: 100 },
      { dateRanges: range, dimensions: [{ name: "sessionSource" }, { name: "sessionMedium" }], metrics: M("sessions", "activeUsers"), orderBys: [{ metric: { metricName: "sessions" }, desc: true }], limit: 50 },
      { dateRanges: range, metrics: M("activeUsers", "newUsers", "screenPageViews", "sessions", "averageSessionDuration", "userEngagementDuration", "engagementRate") },
    ]),
    gaBatch(cfg, [{ dateRanges: range, dimensions: [{ name: "deviceCategory" }], metrics: M("activeUsers", "screenPageViews") }]),
  ]);
  const tot = gaRows(a[4])[0] || [];
  return {
    days: gaRows(a[0]).map(([d, users, views, sessions, eng]) => ({ date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, users, views, sessions, eng })),
    pages: gaRows(a[1]).map(([path, views, users, eng]) => ({ path, views, users, eng })),
    countries: gaRows(a[2]).map(([code, users, views]) => ({ code, users, views })),
    sources: gaRows(a[3]).map(([source, medium, sessions, users]) => ({ source, medium, sessions, users })),
    devices: gaRows(b[0]).map(([device, users, views]) => ({ device, users, views })),
    totals: { users: tot[0] || 0, newUsers: tot[1] || 0, views: tot[2] || 0, sessions: tot[3] || 0, avgSession: tot[4] || 0, eng: tot[5] || 0, engagementRate: tot[6] || 0 },
  };
}
