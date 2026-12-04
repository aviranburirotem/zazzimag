// The morning email: yesterday's visitors in plain words (console → Analytics → Daily email).
// Sent by the daily check (vercel.json → crons → /api/health, about 07:15 in Israel), through Resend like the alerts.
// Numbers: visitors and page views from the site counter (Vercel, every visitor, UTC days); new vs returning,
// time on page and how people got here from Google Analytics (Israel days). Each part is left out if its source
// isn't connected.
import fs from "node:fs";
import path from "node:path";
import { getJSON } from "./token.js";
import { sendEmail, AK } from "./alerts.js";
import { AN, readVercel, readGA } from "./analytics.js";

export const DAILY = "an_daily"; // Redis: { on, to }
const day = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return day(d); };
const fmtTime = (s) => { s = Math.round(s || 0); return s < 60 ? `${s} sec` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} sec`; };
let regions; try { regions = new Intl.DisplayNames(["en"], { type: "region" }); } catch { regions = null; }
const country = (c) => { if (!c || c === "(not set)" || c === "(other)") return "Other"; try { return regions?.of(c.toUpperCase()) || c; } catch { return c; } };
const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// article titles from the files that came with this deployment (newer articles fall back to their address)
let titles = null;
function articleTitles() {
  if (titles) return titles;
  titles = {};
  try {
    const dir = path.join(process.cwd(), "content", "articles");
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".md")) {
      const m = /^title:\s*["']?(.+?)["']?\s*$/m.exec(fs.readFileSync(path.join(dir, f), "utf8"));
      if (m) titles[f.slice(0, -3)] = m[1];
    }
  } catch {}
  return titles;
}
const LN = { he: "Hebrew", ja: "Japanese", ko: "Korean", de: "German", es: "Spanish", fr: "French" };
function pageName(p) {
  const m = /^(?:\/([a-z]{2}))?\/articles\/([^/]+)\/?$/.exec(p || "");
  if (m) { const t = articleTitles()[m[2]] || m[2].replace(/-/g, " "); return m[1] ? `${t} (${LN[m[1]] || m[1]})` : t; }
  const named = { "/": "Home page", "/preview/": "Home page (full site)", "/articles/": "All articles", "/issues/": "Issues", "/about/": "Info", "/store/": "Store", "/privacy/": "Privacy policy", "/accessibility/": "Accessibility statement" };
  const k = (p || "/").replace(/^\/[a-z]{2}(?=\/)/, "");
  return named[k] ? named[k] + (k !== p ? ` (${LN[p.slice(1, 3)] || p.slice(1, 3)})` : "") : p;
}
const norm = (p) => (p || "/").replace(/\/?$/, "/");
// how someone got here, in plain words
function howCame(source, medium = "") {
  const s = String(source || "").toLowerCase(), m = String(medium || "").toLowerCase();
  if (!s || s === "(direct)" || s === "direct") return "Typed the address, a bookmark or an app";
  if (s.includes("instagram")) return "Instagram";
  if (s.includes("facebook") || s === "fb" || s.includes("m.facebook")) return "Facebook";
  if (s.includes("google")) return m === "organic" || !m || m === "referral" ? "Google search" : "Google";
  if (s.includes("bing")) return "Bing search";
  if (s.includes("t.co") || s.includes("twitter") || s === "x.com") return "X (Twitter)";
  if (s.includes("tiktok")) return "TikTok";
  if (s.includes("whatsapp")) return "WhatsApp";
  if (s.includes("pinterest")) return "Pinterest";
  if (s.includes("zazzimag")) return "Another page of the site";
  return source;
}
const list = (o, n = 8) => { const e = Object.entries(o).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]); const top = e.slice(0, n), rest = e.slice(n).reduce((t, [, v]) => t + v, 0); return rest ? [...top, ["Others", rest]] : top; };

// the report for one day (YYYY-MM-DD; yesterday by default)
export async function dailyReport(date) {
  const today = day(new Date()); date ||= addDays(today, -1);
  const prev = addDays(date, -1);
  const [vercelOn, V, G, Gp] = await Promise.all([
    getJSON(AN.vercel, null).then((c) => Boolean(c?.token)),
    readVercel(prev, date),
    readGA(date, date).catch((err) => ({ error: err.message })),
    readGA(prev, prev).catch(() => null),
  ]);
  const ga = G && !G.error ? G : null, gap = Gp && !Gp.error ? Gp : null;
  const vd = V[date], vp = V[prev];
  const visitors = vd ? vd.v : ga ? ga.totals.users : null, before = vp ? vp.v : gap ? gap.totals.users : null;
  const views = vd ? vd.pv : ga ? ga.totals.views : null;
  // countries: the counter (everyone) or Google
  const countries = {};
  if (vd?.c?.length) for (const [c, , v] of vd.c) countries[country(c)] = (countries[country(c)] || 0) + v;
  else for (const x of ga?.countries || []) countries[country(x.code)] = (countries[country(x.code)] || 0) + x.users;
  // how they got here: Google's sources, else the counter's sites
  const came = {};
  if (ga?.sources?.length) for (const x of ga.sources) { const k = howCame(x.source, x.medium); came[k] = (came[k] || 0) + x.users; }
  else for (const [r, , v] of vd?.r || []) { const k = r === "(other)" ? "Other sites" : howCame(r); came[k] = (came[k] || 0) + v; }
  // pages: views from the counter, time from Google
  const P = {};
  for (const [p, pv] of vd?.p || []) if (p !== "(other)") { const k = norm(p); (P[k] ||= { views: 0, gv: 0, eng: 0 }); P[k].views += pv; }
  for (const x of ga?.pages || []) { const k = norm(x.path); (P[k] ||= { views: 0, gv: 0, eng: 0 }); P[k].gv += x.views; P[k].eng += x.eng; }
  const pages = Object.entries(P).map(([p, x]) => ({ name: pageName(p), views: x.views || x.gv, time: x.gv ? x.eng / x.gv : null })).filter((x) => x.views).sort((a, b) => b.views - a.views).slice(0, 15);
  const ret = Object.fromEntries((ga?.returning || []).map((x) => [x.k, x.n]));
  return { date, prev, visitors, before, views, newV: ret.new ?? null, returning: ret.returning ?? null, countries: list(countries), came: list(came), pages, gaError: G?.error || "", connected: { vercel: vercelOn, ga: Boolean(ga) } };
}

// the email itself: short sentences and plain lists, nothing to decode
export function reportEmail(r) {
  const nice = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  const diff = r.visitors != null && r.before != null ? r.visitors - r.before : null;
  const compare = diff == null ? "" : diff === 0 ? `the same as the day before (${r.before})` : `${diff > 0 ? "up" : "down"} from ${r.before} the day before (${diff > 0 ? "+" : "−"}${Math.abs(diff)})`;
  const subject = r.visitors == null ? `Zazzi yesterday: no numbers yet` : `Zazzi yesterday: ${r.visitors} visitor${r.visitors === 1 ? "" : "s"}${r.before != null ? ` (day before: ${r.before})` : ""}`;
  const lines = [];
  const html = [];
  const H = (t) => { lines.push("", t.toUpperCase()); html.push(`<h2 style="font-size:15px;margin:22px 0 8px;padding-top:14px;border-top:1px solid #eee">${esc(t)}</h2>`); };
  const P = (t, big) => { lines.push(t); html.push(`<p style="margin:0 0 6px;${big ? "font-size:22px;font-weight:700" : ""}">${esc(t)}</p>`); };
  const L = (rows) => { if (!rows.length) return P("Nothing recorded."); rows.forEach(([a, b]) => lines.push(`• ${a}: ${b}`)); html.push(`<table style="border-collapse:collapse;width:100%;max-width:520px">${rows.map(([a, b]) => `<tr><td style="padding:5px 0;border-bottom:1px solid #f2f2f2">${esc(a)}</td><td style="padding:5px 0 5px 12px;border-bottom:1px solid #f2f2f2;text-align:right;white-space:nowrap;font-weight:600">${esc(b)}</td></tr>`).join("")}</table>`); };

  P(nice(r.date));
  if (r.visitors == null) P("No visitor numbers for this day yet.");
  else {
    P(`${r.visitors} visitor${r.visitors === 1 ? "" : "s"}`, true);
    if (compare) P(compare.charAt(0).toUpperCase() + compare.slice(1) + ".");
    if (r.views != null) P(`${r.views} page${r.views === 1 ? "" : "s"} viewed.`);
    if (r.newV != null || r.returning != null) {
      const g = (r.newV || 0) + (r.returning || 0);
      P(`${r.newV ?? 0} were new and ${r.returning ?? 0} had visited before${g !== r.visitors ? ` (of the ${g} Google could count)` : ""}.`);
    }
  }
  H("Where they're from"); L(r.countries.map(([k, v]) => [k, `${v}`]));
  H("How they got to the site"); L(r.came.map(([k, v]) => [k, `${v}`]));
  H("What they read");
  L(r.pages.map((p) => [p.name, `${p.views} view${p.views === 1 ? "" : "s"}${p.time != null ? ` · ${fmtTime(p.time)} each` : ""}`]));
  if (!r.connected.ga) P(r.gaError ? `(Google Analytics couldn't be read: ${r.gaError})` : "(Connect Google Analytics in the console to also see new vs returning visitors, time on each page and how people got here.)");
  return { subject, text: lines.join("\n"), html };
}

// send it (from the daily check, or "Send a test now")
export async function sendDailyReport({ force = false, to } = {}) {
  const cfg = await getJSON(DAILY, {});
  if (!force && !cfg.on) return { ok: true, skipped: true };
  const recipient = to || cfg.to || (await getJSON(AK.cfg, {})).to;
  if (!recipient) return { ok: false, error: "Add the email address for the daily summary." };
  const r = await dailyReport();
  const e = reportEmail(r);
  const alerts = await getJSON(AK.cfg, {});
  return sendEmail({ subject: e.subject, text: e.text, html: e.html, link: "https://www.zazzimag.com/admin/", linkLabel: "Open the full analytics" }, { cfg: { ...alerts, to: recipient }, plain: true });
}
