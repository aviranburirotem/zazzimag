// Admin console API: /api/admin?action=...
// Saves articles and photos straight into the GitHub repository. Each save is one
// commit, and Vercel publishes it automatically about a minute later.
//
// Needs these Vercel environment variables:
//   ADMIN_PASSWORD  the console password
//   GITHUB_TOKEN    fine-grained token with "Contents: Read and write" on the repo
//   GITHUB_REPO     optional, defaults to aviranburirotem/zazzimag
import crypto from "node:crypto";
import { frontmatter } from "../lib/markdown.js";
import { SCHEMA, TRANSLATABLE, texts as siteTexts } from "../lib/site-schema.js";
import { FREE as FREE_FONTS, ROLES as FONT_ROLES } from "../lib/fonts.js";
import { TARGETS, translateArticle, translateStrings, deeplUsage, googleCheck, sourceOf } from "../lib/i18n.js";
import { getToken, saveToken, getHiddenPosts, setHiddenPosts, hasStore, getJSON, setJSON, tokenInfo } from "../lib/token.js";
import { run as runIgQueue, KEYS as IGK, DEFAULT_SCHEDULE } from "../lib/ig-publish.js";
import { fetchPosts } from "./instagram.js";
import { alert, sendEmail, AK } from "../lib/alerts.js";
import { healthCheck } from "../lib/health.js";
import { AN, connectVercel, archiveVercel, readVercel, checkGA, readGA, readGAHours } from "../lib/analytics.js";
import { igTiming } from "../lib/ig-insights.js";
import { DAILY, dailyReport, reportEmail, sendDailyReport } from "../lib/daily-report.js";
import { MODE as LIVE_MODE } from "../lib/site-config.js";

const REPO = process.env.GITHUB_REPO || "aviranburirotem/zazzimag";
const BRANCH = process.env.GITHUB_BRANCH || "main";
const COOKIE = "zz_admin";
const SESSION_DAYS = 14;
const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
const IMG_NAME = /^[a-z0-9][a-z0-9._-]{0,100}\.(jpe?g|png|webp|gif)$/;

// ---------- auth ----------
const sign = (exp) => crypto.createHmac("sha256", process.env.ADMIN_PASSWORD || "").update(`admin:${exp}`).digest("hex");

function isLoggedIn(req) {
  const raw = (req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(COOKIE + "="));
  if (!raw || !process.env.ADMIN_PASSWORD) return false;
  const [exp, mac] = raw.slice(COOKIE.length + 1).split(".");
  if (!exp || !mac || Number(exp) < Date.now()) return false;
  const a = Buffer.from(mac, "hex"), b = Buffer.from(sign(exp), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setSession(res, on) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const value = on ? `${exp}.${sign(exp)}` : "";
  res.setHeader("Set-Cookie", `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${on ? SESSION_DAYS * 86400 : 0}`);
}

function passwordMatches(input) {
  const a = crypto.createHash("sha256").update(String(input || "")).digest();
  const b = crypto.createHash("sha256").update(process.env.ADMIN_PASSWORD || "").digest();
  return Boolean(process.env.ADMIN_PASSWORD) && crypto.timingSafeEqual(a, b);
}

// ---------- GitHub ----------
async function gh(pathname, { method = "GET", body, raw = false } = {}) {
  const r = await fetch(`https://api.github.com${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "zazzimag-admin",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 404 && method === "GET") return null;
  if (!r.ok) {
    const text = await r.text();
    const err = new Error(`GitHub ${r.status}: ${text.slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  return raw ? r.text() : r.json();
}

const repo = (p) => `/repos/${REPO}${p}`;

async function listArticles() {
  const files = (await gh(repo(`/contents/content/articles?ref=${BRANCH}`))) || [];
  const md = files.filter((f) => f.type === "file" && f.name.endsWith(".md"));
  const items = await Promise.all(md.map(async (f) => {
    const text = await gh(repo(`/contents/${f.path}?ref=${BRANCH}`), { raw: true });
    const { data } = frontmatter(text || "");
    return {
      slug: f.name.replace(/\.md$/, ""),
      title: data.title || f.name,
      date: data.date || "",
      category: data.category || "",
      cover: data.cover || "",
      draft: data.draft === true,
      pinned: data.pinned === true,
    };
  }));
  return items.sort((a, b) => (a.date < b.date ? 1 : -1));
}

// One commit containing every change. Entries: {path, content} | {path, sha} | {path, remove: true}
// ---- article translations (see lib/i18n.js) ----
const TRK = { key: "deepl_key", google: "google_tr_key", index: "tr_index", used: "tr_used" }; // Redis: the keys, a summary of every translation, characters sent per month
async function trKeys() {
  if (!hasStore()) return {};
  const [deepl, google] = await Promise.all([getJSON(TRK.key, ""), getJSON(TRK.google, "")]);
  return { ...(deepl ? { deepl } : {}), ...(google ? { google } : {}) };
}
const trPath = (slug, lang) => `content/translations/${slug}/${lang}.json`;
async function readTr(slug, lang) {
  try { const t = await gh(repo(`/contents/${trPath(slug, lang)}?ref=${BRANCH}`), { raw: true }); return t ? JSON.parse(t) : null; } catch { return null; }
}
const fmOf = (content) => { const { data, body } = frontmatter(content); return { title: String(data.title || ""), dek: String(data.dek || ""), body: body.replace(/^\n+/, ""), coverCaption: String(data.coverCaption || ""), coverAlt: String(data.coverAlt || "") }; };
// Translate an article into every language (or the ones given). Returns { entries, done, errors, index }.
async function translateAll(slug, content, { langs = null, force = false } = {}) {
  const keys = await trKeys();
  if (!keys.deepl && !keys.google) return { entries: [], done: [], errors: [], skipped: true };
  const src = fmOf(content), en = sourceOf(src.title, src.dek, src.body, [src.coverCaption, src.coverAlt].filter(Boolean).join("\n"));
  const index = await getJSON(TRK.index, {});
  const entry = (index[slug] = { en, langs: { ...(index[slug]?.langs || {}) } });
  const out = { entries: [], done: [], errors: [], used: {} };
  await Promise.all(TARGETS.filter((l) => !langs || langs.includes(l.code)).map(async (l) => {
    try {
      const prev = await readTr(slug, l.code);
      const t = await translateArticle(src, l.code, prev, keys, { force });
      if (t.chars && t.engine) out.used[t.engine] = (out.used[t.engine] || 0) + t.chars;
      if (!prev || JSON.stringify(prev) !== JSON.stringify(t)) out.entries.push({ path: trPath(slug, l.code), content: JSON.stringify(t, null, 1) + "\n" });
      entry.langs[l.code] = { src: t.src, edited: !!t.edited, outdated: !!t.outdated, at: t.at, engine: t.engine || "" };
      out.done.push(l.code);
    } catch (err) { out.errors.push(`${l.name}: ${err.message}`); }
  }));
  out.index = index;
  await countUsed(out.used);
  return out;
}

// The site's own words in every language (content/translations/site/<lang>.json).
// siteJson: the saved site texts (null = read them from GitHub); cats: article categories to make sure of.
async function translateSite({ siteJson = null, cats = [], force = false } = {}) {
  const keys = await trKeys();
  if (!keys.deepl && !keys.google) return { entries: [], done: [], errors: [], skipped: true };
  if (!siteJson) { try { siteJson = JSON.parse((await gh(repo(`/contents/content/site.json?ref=${BRANCH}`), { raw: true })) || "{}"); } catch { siteJson = {}; } }
  const T = siteTexts(siteJson);
  const out = { entries: [], done: [], errors: [], used: {} };
  await Promise.all(TARGETS.map(async (l) => {
    try {
      const prev = force ? null : await readTr("site", l.code);
      const oldCats = Object.keys(prev?.strings || {}).filter((k) => k.startsWith("cat:")).map((k) => k.slice(4));
      const items = [
        ...TRANSLATABLE.map((f) => ({ k: f.key, en: T(f.key), kind: f.type })),
        ...[...new Set([...oldCats, ...cats.map(String)])].filter(Boolean).map((c) => ({ k: "cat:" + c, en: c, kind: "text" })),
      ];
      const t = await translateStrings(items, l.code, prev, keys);
      if (t.chars && t.engine) out.used[t.engine] = (out.used[t.engine] || 0) + t.chars;
      const { chars, ...keep } = t;
      if (!prev || JSON.stringify(prev.strings) !== JSON.stringify(t.strings) || JSON.stringify(prev.edited) !== JSON.stringify(t.edited)) out.entries.push({ path: trPath("site", l.code), content: JSON.stringify(keep, null, 1) + "\n" });
      out.done.push(l.code);
    } catch (err) { out.errors.push(`${l.name}: ${err.message}`); }
  }));
  await countUsed(out.used);
  return out;
}
// ---------- Publish: saves go to GitHub only; the site is rebuilt when the Publish button is pressed ----------
// (vercel.json turns off Vercel's build-on-every-save; a Vercel "Deploy Hook" builds the newest saved version)
const PUB = { hook: "deploy_hook", last: "publish_last" }; // Redis
const CONSOLE_URL = "https://www.zazzimag.com/admin/";
const HOOK_RE = /^https:\/\/api\.vercel\.com\/v1\/integrations\/deploy\/[A-Za-z0-9_]+\/[A-Za-z0-9_]+(\?.*)?$/;
async function headSha() { return (await gh(repo(`/git/ref/heads/${BRANCH}`))).object.sha; }
async function publishNow(reason) {
  const auto = reason !== "button";
  const hook = await getJSON(PUB.hook, "");
  if (!hook) {
    if (auto) await alert({ key: "pubhook", title: "New photos couldn't be published", text: "Photos for a scheduled Instagram post were saved, but the site couldn't be published because publishing isn't set up.\n\nOpen the console → Publish, add the Deploy Hook link and press Publish now.", link: CONSOLE_URL });
    return { ok: false, error: "Publishing isn't set up yet." };
  }
  const sha = await headSha();
  const r = await fetch(hook, { method: "POST" }).catch(() => ({ ok: false, status: 0 }));
  if (!r.ok) {
    if (auto) await alert({ key: `pubauto:${sha.slice(0, 12)}`, title: "New photos couldn't be published", text: `Photos for a scheduled Instagram post were saved, but Vercel didn't accept the publish (${r.status || "no answer"}). The post can't go out until they're on the site.\n\nOpen the console → Publish and press Publish now.`, link: CONSOLE_URL });
    return { ok: false, error: r.status === 429 ? "Vercel's daily publish limit is reached. Try again later (it frees up within a day)." : `Vercel didn't accept the request (${r.status || "no answer"}).` };
  }
  const last = { sha, at: new Date().toISOString(), reason };
  await setJSON(PUB.last, last);
  return { ok: true, last };
}
async function publishStatus() {
  const [hook, last] = await Promise.all([getJSON(PUB.hook, ""), getJSON(PUB.last, null)]);
  const head = await headSha();
  let waiting = null, changes = [];
  if (last?.sha) {
    try {
      const c = await gh(repo(`/compare/${last.sha}...${head}`));
      waiting = c.ahead_by || 0;
      changes = (c.commits || []).slice(-30).reverse().map((x) => ({ msg: (x.commit.message || "").split("\n")[0], at: x.commit.author?.date }));
    } catch {}
  }
  // what Vercel reported for the last published version (building / live / failed)
  let state = "", note = "";
  if (last?.sha) {
    try {
      const st = await gh(repo(`/commits/${last.sha}/statuses`));
      const v = (st || []).find((x) => /vercel/i.test(x.context || ""));
      if (v) { state = v.state; note = v.description || ""; }
    } catch {}
  }
  return { hook: Boolean(hook), last, head, waiting, changes, state, note };
}
async function countUsed(used) { // characters sent this month, per service
  if (!hasStore() || !Object.keys(used).length) return;
  const month = new Date().toISOString().slice(0, 7), u = await getJSON(TRK.used, {});
  u[month] = u[month] || {};
  for (const [e, n] of Object.entries(used)) u[month][e] = (u[month][e] || 0) + n;
  await setJSON(TRK.used, u);
}

async function commit(entries, message) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const ref = await gh(repo(`/git/ref/heads/${BRANCH}`));
    const parent = await gh(repo(`/git/commits/${ref.object.sha}`));
    const tree = await gh(repo("/git/trees"), {
      method: "POST",
      body: {
        base_tree: parent.tree.sha,
        tree: entries.map((e) => e.remove
          ? { path: e.path, mode: "100644", type: "blob", sha: null }
          : e.sha
            ? { path: e.path, mode: "100644", type: "blob", sha: e.sha }
            : { path: e.path, mode: "100644", type: "blob", content: e.content }),
      },
    });
    const c = await gh(repo("/git/commits"), { method: "POST", body: { message, tree: tree.sha, parents: [ref.object.sha] } });
    try {
      await gh(repo(`/git/refs/heads/${BRANCH}`), { method: "PATCH", body: { sha: c.sha } });
      return c.sha;
    } catch (err) {
      if (err.status !== 422 || attempt === 1) throw err; // someone else committed first: retry once
    }
  }
}

async function imagePaths(slug) {
  const ref = await gh(repo(`/git/ref/heads/${BRANCH}`));
  const parent = await gh(repo(`/git/commits/${ref.object.sha}`));
  const tree = await gh(repo(`/git/trees/${parent.tree.sha}?recursive=1`));
  const prefix = `public/images/articles/${slug}/`;
  return (tree.tree || []).filter((t) => t.type === "blob" && t.path.startsWith(prefix)).map((t) => t.path);
}

// ---------- Instagram token check ----------
async function igStatus(token) {
  if (!token) return { connected: false };
  const API = "https://graph.instagram.com/v26.0";
  try {
    const me = await (await fetch(`${API}/me?fields=user_id,username&access_token=${encodeURIComponent(token)}`)).json();
    if (me.error || !me.user_id) return { connected: false, error: me.error?.message };
    // only tokens with the publishing permission may read the publishing limit
    const lim = await (await fetch(`${API}/${me.user_id}/content_publishing_limit?access_token=${encodeURIComponent(token)}`)).json();
    return { connected: true, username: me.username, canPublish: !lim.error };
  } catch (err) {
    return { connected: false, error: err.message };
  }
}

// ---------- handler ----------
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const action = req.query?.action;
  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const fail = (code, error) => res.status(code).json({ error });

  try {
    if (action === "login" && req.method === "POST") {
      if (!process.env.ADMIN_PASSWORD) return fail(500, "ADMIN_PASSWORD is not set in Vercel.");
      if (!passwordMatches(body.password)) {
        await new Promise((r) => setTimeout(r, 800));
        return fail(401, "Wrong password.");
      }
      setSession(res, true);
      return res.json({ ok: true });
    }
    if (action === "logout") { setSession(res, false); return res.json({ ok: true }); }
    if (action === "me") return res.json({ loggedIn: isLoggedIn(req), github: Boolean(process.env.GITHUB_TOKEN) });

    if (!isLoggedIn(req)) return fail(401, "Please log in again.");

    // Instagram: list recent posts and choose which ones the site hides (stored in Redis, no redeploy needed)
    // ---- Instagram connection: which account the token belongs to, and whether it may publish posts ----
    if (action === "igStatus") return res.json({ ...(await igStatus(await getToken())), ...((await tokenInfo()) || {}) });
    if (action === "saveIgToken" && req.method === "POST") {
      const token = String(body.token || "").trim();
      if (!/^[A-Za-z0-9_.|-]{40,1000}$/.test(token)) return fail(400, "That doesn't look like an Instagram token. Copy the whole token from the Meta dashboard.");
      const s = await igStatus(token);
      if (!s.connected) return fail(400, `Instagram didn't accept this token${s.error ? `: ${s.error}` : "."}`);
      if (!hasStore()) return fail(500, "The token store (Redis) isn't connected, so the token can't be saved here.");
      await saveToken(token); // the weekly job keeps renewing it from here
      return res.json(s);
    }

    // ---- Instagram posting queue (Scheduled posts tab) ----
    if (action === "igQueue") {
      const [queue, schedule, history, logos] = await Promise.all([getJSON(IGK.queue, []), getJSON(IGK.schedule, {}), getJSON(IGK.history, []), getJSON(IGK.logos, [])]);
      return res.json({ queue, schedule: { ...DEFAULT_SCHEDULE, ...schedule, logo: { ...DEFAULT_SCHEDULE.logo, ...(schedule.logo || {}) }, frame: { ...DEFAULT_SCHEDULE.frame, ...(schedule.frame || {}) } }, history, logos, store: hasStore() });
    }
    if (action === "saveIgQueue" && req.method === "POST") {
      if (!hasStore()) return fail(500, "The store (Redis) isn't connected, so the queue can't be saved.");
      const LOGO = /^[a-z0-9][a-z0-9-]{0,60}\.png$/;
      const logos = await getJSON(IGK.logos, []); // the gallery is saved on its own (igLogoAdd / igLogoRemove)
      const logoOk = (id) => id === "default" || logos.some((l) => l.file === id);
      const USER = /^[A-Za-z0-9._]{1,30}$/;
      const FILE = /^[a-z0-9][a-z0-9-]{0,80}\.jpg$/, SHA = /^[a-f0-9]{40}$/, AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
      const posted = new Set((await getJSON(IGK.history, [])).map((h) => h.id));
      const old = new Map((await getJSON(IGK.queue, [])).map((it) => [it.id, it]));
      const queue = [];
      for (const it of Array.isArray(body.queue) ? body.queue.slice(0, 100) : []) {
        const id = String(it.id || "");
        if (!/^[a-z0-9]{6,24}$/.test(id) || posted.has(id)) continue; // never bring back something already posted
        const images = (Array.isArray(it.images) ? it.images : []).slice(0, 10)
          .filter((p) => FILE.test(p.file) && (!p.orig || FILE.test(p.orig)))
          .map((p) => ({ file: p.file, orig: p.orig || p.file, ...(FILE.test(p.first || "") ? { first: p.first } : {}), logo: p.logo !== false, frame: p.frame === true,
            tags: (Array.isArray(p.tags) ? p.tags : []).filter((t) => USER.test(t.u || "")).slice(0, 20)
              .map((t) => ({ u: t.u.toLowerCase(), x: Math.round(Math.min(1, Math.max(0, +t.x || 0)) * 1000) / 1000, y: Math.round(Math.min(1, Math.max(0, +t.y || 0)) * 1000) / 1000 })) }));
        if (!images.length) continue;
        const caption = String(it.caption || "").slice(0, 2200);
        const custom = it.custom === true && AT.test(it.at || "");
        const was = old.get(id);
        let status = it.status === "queued" ? "queued" : (was?.status || "queued"); // "Try again" sends queued
        if (was?.status === "posting") status = "posting";
        queue.push({ id, images, caption, custom, at: custom ? it.at : "", corner: ["tl", "tc", "tr", "bl", "bc", "br", "c"].includes(it.corner) ? it.corner : "", logoSrc: logoOk(it.logoSrc) ? it.logoSrc : "", collabs: [...new Set((Array.isArray(it.collabs) ? it.collabs : []).filter((c) => USER.test(c)).map((c) => c.toLowerCase()))].slice(0, 3), status, error: status === "error" ? was?.error || "" : "", created: it.created || new Date().toISOString(),
          // made in the carousel editor: which article, and what the editor last put in (so its Save can update the post)
          ...(SLUG.test(it.from || "") ? { from: it.from, fromCaption: String(it.fromCaption || "").slice(0, 2200), fromSnap: /^[a-z0-9]{1,16}$/.test(it.fromSnap || "") ? it.fromSnap : "" } : {}) });
      }
      const s = body.schedule || {}, prev = await getJSON(IGK.schedule, {});
      const schedule = {
        on: s.on === true, every: Math.min(30, Math.max(1, Math.round(Number(s.every) || 1))),
        time: /^\d{1,2}:\d{2}$/.test(s.time || "") ? s.time : "18:00", lastAuto: prev.lastAuto || null,
        notBefore: /^\d{4}-\d{2}-\d{2}$/.test(s.notBefore || "") ? s.notBefore : null, nowReplaces: s.nowReplaces !== false,
        frame: { on: s.frame?.on !== false, size: Math.min(12, Math.max(0, Math.round(Number(s.frame?.size ?? 5)))) },
        logo: { src: logoOk(s.logo?.src) ? s.logo.src : "default", on: s.logo?.on !== false, corner: ["tl", "tc", "tr", "bl", "bc", "br", "c"].includes(s.logo?.corner) ? s.logo.corner : "br",
          size: Math.min(40, Math.max(6, Number(s.logo?.size) || 16)), opacity: Math.min(100, Math.max(20, Number(s.logo?.opacity) || 90)) },
      };
      // photos: add the new ones, remove the ones no post uses any more (one commit)
      const keep = new Set(queue.flatMap((it) => it.images.flatMap((p) => [p.file, p.orig, p.first].filter(Boolean))));
      const adds = (Array.isArray(body.files) ? body.files : []).filter((f) => FILE.test(f.file) && SHA.test(f.sha) && keep.has(f.file))
        .map((f) => ({ path: `public/ig-queue/${f.file}`, sha: f.sha }));
      // (logo files are added by igLogoAdd and never removed here)
      const ref = await gh(repo(`/git/ref/heads/${BRANCH}`));
      const parent = await gh(repo(`/git/commits/${ref.object.sha}`));
      const tree = await gh(repo(`/git/trees/${parent.tree.sha}?recursive=1`));
      // a post must never point at a photo that isn't there (an upload that never arrived): refuse, so nothing is half-saved
      if (!tree.truncated) {
        const have = new Set((tree.tree || []).filter((t) => t.path.startsWith("public/ig-queue/")).map((t) => t.path.slice("public/ig-queue/".length)));
        for (const a of adds) have.add(a.path.slice("public/ig-queue/".length));
        const before = new Set([...old.values()].flatMap((it) => (it.images || []).flatMap((p) => [p.file, p.orig, p.first].filter(Boolean))));
        const missing = [...keep].filter((f) => !have.has(f) && !before.has(f));
        if (missing.length) return fail(400, `${missing.length} photo${missing.length === 1 ? "" : "s"} didn't upload, so nothing was saved. Please try again.`);
      }
      const removes = (tree.tree || []).filter((t) => t.type === "blob" && (
        t.path.startsWith("public/ig-queue/") && !keep.has(t.path.slice("public/ig-queue/".length)))).map((t) => ({ path: t.path, remove: true }));
      if (adds.length || removes.length) await commit([...adds, ...removes], `Instagram queue: ${adds.length} file${adds.length === 1 ? "" : "s"} added`);
      await setJSON(IGK.queue, queue);
      await setJSON(IGK.schedule, schedule);
      const photosAdded = adds.filter((a) => a.path.startsWith("public/ig-queue/")).length;
      // Instagram fetches queued photos from the live site, so new photos are published right away
      let published = false;
      if (photosAdded) { try { published = (await publishNow("queue photos")).ok; } catch {} }
      return res.json({ ok: true, queue, schedule, logos, photosAdded, published });
    }
    // ---- logo gallery: saved straight away, stays until you remove it ----
    if (action === "igLogoAdd" && req.method === "POST") {
      if (!hasStore()) return fail(500, "The store (Redis) isn't connected.");
      const file = String(body.file || ""), name = String(body.name || "Logo").slice(0, 40);
      const data = String(body.data || "").replace(/^data:image\/png;base64,/, "");
      if (!/^[a-z0-9][a-z0-9-]{0,60}\.png$/.test(file) || !data) return fail(400, "That logo couldn't be read.");
      if (data.length > 4_000_000) return fail(413, "That logo is too large. Try a smaller PNG.");
      const blob = await gh(repo("/git/blobs"), { method: "POST", body: { content: data, encoding: "base64" } });
      await commit([{ path: `public/ig-logos/${file}`, sha: blob.sha }], `Logo gallery: add ${name}`);
      const logos = (await getJSON(IGK.logos, [])).filter((l) => l.file !== file);
      logos.push({ file, name });
      await setJSON(IGK.logos, logos);
      return res.json({ ok: true, logos });
    }
    if (action === "igLogoRemove" && req.method === "POST") {
      const file = String(body.file || "");
      const logos = (await getJSON(IGK.logos, [])).filter((l) => l.file !== file);
      await setJSON(IGK.logos, logos);
      const sch = await getJSON(IGK.schedule, {});
      if (sch.logo?.src === file) await setJSON(IGK.schedule, { ...sch, logo: { ...sch.logo, src: "default" } });
      // the file itself stays on the site, so photos already made with it are unaffected
      return res.json({ ok: true, logos });
    }

    if (action === "igPostNow" && req.method === "POST") {
      const out = await runIgQueue({ onlyId: String(body.id || "") });
      if (!out.ok) return fail(400, out.error || "Couldn't post.");
      return res.json(out);
    }

    if (action === "igPosts") {
      const token = await getToken();
      if (!token) return fail(503, "Instagram isn't connected (IG_ACCESS_TOKEN is missing in Vercel).");
      let posts;
      try { posts = await fetchPosts(token, 50); }
      catch (err) {
        const s = await igStatus(token);
        return fail(503, s.connected ? `Instagram didn't send the posts: ${err.message}` : `Instagram isn't connected${s.error ? ` (${s.error})` : ""}. Add a new token below.`);
      }
      const [hidden, covers] = await Promise.all([getHiddenPosts(), getJSON("ig_covers", {})]);
      return res.json({ posts, hidden, covers: covers || {} });
    }
    // a post's picture on the site, replaced by your own (e.g. a reel whose new cover Instagram doesn't pass on)
    if ((action === "igSetCover" || action === "igClearCover") && req.method === "POST") {
      if (!hasStore()) return fail(500, "Storage (Upstash Redis) isn't connected in Vercel.");
      const id = String(body.id || "");
      if (!/^[0-9_]{1,40}$/.test(id)) return fail(400, "Invalid post.");
      const covers = (await getJSON("ig_covers", {})) || {};
      const entries = [];
      if (covers[id]) entries.push({ path: `public${covers[id]}`, remove: true });
      if (action === "igSetCover") {
        const data = String(body.data || "").replace(/^data:image\/jpeg;base64,/, "");
        if (!data || data.length > 4_000_000) return fail(400, "That picture couldn't be used. Try a smaller one.");
        const blob = await gh(repo("/git/blobs"), { method: "POST", body: { content: data, encoding: "base64" } });
        const url = `/ig-covers/${id}-${Date.now().toString(36)}.jpg`;
        entries.push({ path: `public${url}`, sha: blob.sha });
        covers[id] = url;
      } else delete covers[id];
      if (entries.length) await commit(entries, action === "igSetCover" ? "Instagram: custom cover for a post" : "Instagram: back to Instagram's cover");
      await setJSON("ig_covers", covers);
      return res.json({ ok: true, covers });
    }
    if (action === "saveIgHidden" && req.method === "POST") {
      if (!hasStore()) return fail(500, "Storage (Upstash Redis) isn't connected in Vercel, so hidden posts can't be saved.");
      const ids = (Array.isArray(body.hidden) ? body.hidden : []).map(String).filter((id) => /^[0-9_]{1,40}$/.test(id)).slice(0, 200);
      await setHiddenPosts(ids);
      return res.json({ ok: true, hidden: ids });
    }

    if (!process.env.GITHUB_TOKEN) return fail(500, "GITHUB_TOKEN is not set in Vercel, so the console can't save.");

    if (action === "publishStatus") return res.json(await publishStatus());
    if (action === "saveDeployHook" && req.method === "POST") {
      const url = String(body.url || "").trim();
      if (url && !HOOK_RE.test(url)) return fail(400, "That doesn't look like a Vercel Deploy Hook. It starts with https://api.vercel.com/v1/integrations/deploy/");
      await setJSON(PUB.hook, url);
      return res.json({ ok: true, hook: Boolean(url) });
    }
    if (action === "publish" && req.method === "POST") {
      const r = await publishNow("button");
      if (!r.ok) return fail(400, r.error);
      return res.json(r);
    }

    // ---- alerts (lib/alerts.js): where emails go, the Resend key, what happened lately ----
    if (action === "alerts") {
      const [cfg, key, log] = await Promise.all([getJSON(AK.cfg, {}), getJSON(AK.key, ""), getJSON(AK.log, [])]);
      return res.json({ store: hasStore(), to: cfg.to || "", on: cfg.on !== false, from: cfg.from || "", hasKey: Boolean(key), keyEnd: key ? key.slice(-4) : "", log });
    }
    if (action === "saveAlerts" && req.method === "POST") {
      if (!hasStore()) return fail(500, "Storage (Upstash Redis) isn't connected in Vercel.");
      const cfg = await getJSON(AK.cfg, {});
      if (body.to !== undefined) {
        const to = String(body.to || "").trim();
        if (to && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return fail(400, "That email address doesn't look right.");
        cfg.to = to;
      }
      if (body.on !== undefined) cfg.on = Boolean(body.on);
      if (body.from !== undefined) cfg.from = String(body.from || "").trim().slice(0, 120);
      await setJSON(AK.cfg, cfg);
      if (body.key !== undefined) {
        const k = String(body.key || "").trim();
        if (k && !/^re_[A-Za-z0-9_]{10,}$/.test(k)) return fail(400, "That doesn't look like a Resend API key (it starts with re_).");
        await setJSON(AK.key, k);
      }
      return res.json({ ok: true });
    }
    if (action === "alertTest" && req.method === "POST") {
      const r = await sendEmail({ subject: "Test alert", text: "This is a test from the console. If you're reading it, alerts reach you by email.\n\nNothing is wrong." });
      if (!r.ok) return fail(400, r.error);
      return res.json({ ok: true });
    }
    if (action === "alertCheck" && req.method === "POST") return res.json(await healthCheck({ daily: true, force: true }));
    if (action === "alertClear" && req.method === "POST") { await setJSON(AK.log, []); return res.json({ ok: true }); }

    // ---- site status: live / coming soon / under construction (lib/site-config.js, takes effect on publish) ----
    if (action === "siteMode") {
      const src = await gh(repo(`/contents/lib/site-config.js?ref=${BRANCH}`), { raw: true });
      const m = /export const MODE = "(\w+)"/.exec(src || "");
      return res.json({ mode: m ? m[1] : "soon", live: LIVE_MODE });
    }
    if (action === "setSiteMode" && req.method === "POST") {
      const mode = String(body.mode || "");
      if (!["live", "soon", "construction"].includes(mode)) return fail(400, "Unknown site status.");
      const src = await gh(repo(`/contents/lib/site-config.js?ref=${BRANCH}`), { raw: true });
      if (!/export const MODE = "\w+";/.test(src || "")) return fail(500, "The site status setting couldn't be found.");
      const next = src.replace(/export const MODE = "\w+";/, `export const MODE = "${mode}";`);
      const names = { live: "Live", soon: "Coming soon", construction: "Under construction" };
      if (next !== src) await commit([{ path: "lib/site-config.js", content: next }], `Site status: ${names[mode]}`);
      let published = null;
      if (body.publish) { const r = await publishNow("button"); published = r.ok; if (!r.ok) return res.json({ ok: true, mode, published: false, publishError: r.error }); }
      return res.json({ ok: true, mode, published });
    }

    // ---- analytics (lib/analytics.js): Vercel's counter kept for good + Google Analytics ----
    if (action === "anStatus") {
      const [v, g, last] = await Promise.all([getJSON(AN.vercel, null), getJSON(AN.ga, null), getJSON(AN.last, null)]);
      return res.json({ store: hasStore(), vercel: Boolean(v?.token), archived: last, ga: g?.sa ? { email: g.sa.client_email, propertyId: g.propertyId } : null });
    }
    if (action === "anSaveVercel" && req.method === "POST") {
      if (!hasStore()) return fail(500, "Storage (Upstash Redis) isn't connected in Vercel.");
      const token = String(body.token || "").trim();
      if (!token) { await setJSON(AN.vercel, null); return res.json({ ok: true, vercel: false }); }
      let cfg; try { cfg = await connectVercel(token); } catch (err) { return fail(400, err.message); }
      await setJSON(AN.vercel, cfg);
      const r = await archiveVercel(31).catch((err) => ({ ok: false, error: err.message })); // the 30 days Vercel still has
      return res.json({ ok: true, vercel: true, archived: r });
    }
    if (action === "anSaveGA" && req.method === "POST") {
      if (!hasStore()) return fail(500, "Storage (Upstash Redis) isn't connected in Vercel.");
      if (body.remove) { await setJSON(AN.ga, null); return res.json({ ok: true }); }
      const prev = await getJSON(AN.ga, null);
      let sa = prev?.sa;
      if (body.key) {
        try { sa = JSON.parse(String(body.key)); } catch { return fail(400, "That file isn't a Google key file (JSON)."); }
        if (!sa?.client_email || !sa?.private_key) return fail(400, "That file is missing client_email or private_key. Download a JSON key for a service account.");
        sa = { client_email: sa.client_email, private_key: sa.private_key };
      }
      const propertyId = String(body.propertyId || prev?.propertyId || "").replace(/\D/g, "");
      if (!sa) return fail(400, "Add the key file.");
      if (!propertyId) return fail(400, "Add the property ID (a number, in Google Analytics → Admin → Property details).");
      try { await checkGA({ sa, propertyId }); } catch (err) { return fail(400, err.message); }
      await setJSON(AN.ga, { sa, propertyId });
      return res.json({ ok: true, email: sa.client_email, propertyId });
    }
    if (action === "anArchive" && req.method === "POST") {
      const r = await archiveVercel(31).catch((err) => ({ ok: false, error: err.message }));
      if (!r.ok) return fail(400, r.error);
      return res.json(r);
    }
    if (action === "anReport") {
      const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      const from = ok(req.query.from) ? req.query.from : "2025-01-01", to = ok(req.query.to) ? req.query.to : new Date().toISOString().slice(0, 10);
      const [vercel, ga] = await Promise.all([readVercel(from, to), readGA(from, to).then((g) => g, (err) => ({ error: err.message }))]);
      return res.json({ from, to, vercel, ga });
    }

    // ---- the morning summary email (lib/daily-report.js) ----
    if (action === "anDaily") {
      const [cfg, alerts, key] = await Promise.all([getJSON(DAILY, {}), getJSON(AK.cfg, {}), getJSON(AK.key, "")]);
      return res.json({ on: Boolean(cfg.on), to: cfg.to || "", alertsTo: alerts.to || "", hasKey: Boolean(key) });
    }
    if (action === "anDailySave" && req.method === "POST") {
      const to = String(body.to || "").trim();
      if (to && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return fail(400, "That email address doesn't look right.");
      await setJSON(DAILY, { on: Boolean(body.on), to });
      return res.json({ ok: true });
    }
    if (action === "anDailyPreview") {
      const e = reportEmail(await dailyReport());
      return res.json({ subject: e.subject, html: e.html.join("") });
    }
    if (action === "anDailyTest" && req.method === "POST") {
      const r = await sendDailyReport({ force: true, to: String(body.to || "").trim() || undefined });
      if (!r.ok) return fail(400, r.error);
      return res.json({ ok: true });
    }

    // best time to post: site visits by hour (Google) + Instagram posts' reach by time and followers' online hours
    if (action === "anBestTime") {
      const token = await getToken();
      const [ga, insta] = await Promise.all([
        readGAHours("2025-01-01", new Date().toISOString().slice(0, 10)).catch((err) => ({ error: err.message })),
        token ? igTiming(token).catch((err) => ({ error: err.message })) : { error: "Instagram isn't connected." },
      ]);
      const history = (await getJSON(IGK.history, [])).map((h) => ({ id: h.id, postedAt: h.postedAt, permalink: h.permalink, how: h.how }));
      return res.json({ ga, insta, history });
    }

    // ---- Instagram carousel: the saved design of each article's carousel ----
    // car:<slug> holds the slides, texts, positions and style; photos uploaded into the editor are kept
    // one per key (carph:<id>) so the design itself stays small.
    if (action === "carGet") {
      const slug = String(req.query.slug || "");
      if (!SLUG.test(slug)) return fail(400, "Invalid article address.");
      return res.json({ design: await getJSON(`car:${slug}`, null) });
    }
    if (action === "carSave" && req.method === "POST") {
      const slug = String(body.slug || "");
      if (!SLUG.test(slug)) return fail(400, "Invalid article address.");
      const d = body.design;
      if (!d || !Array.isArray(d.slides) || !d.slides.length) return fail(400, "Nothing to save.");
      const json = JSON.stringify(d);
      if (json.length > 900_000) return fail(413, "The carousel is too large to save.");
      if (/data:image\//.test(json)) return fail(400, "Photos must be uploaded first.");
      const design = { ...d, savedAt: new Date().toISOString() };
      await setJSON(`car:${slug}`, design);
      return res.json({ ok: true, savedAt: design.savedAt });
    }
    if (action === "carPhoto" && req.method === "POST") {
      const data = String(body.data || "");
      if (!/^data:image\/(jpeg|png|webp);base64,/.test(data)) return fail(400, "No photo received.");
      if (data.length > 4_000_000) return fail(413, "That photo is too large. Try a smaller one.");
      const id = crypto.createHash("sha256").update(data).digest("hex").slice(0, 24);
      await setJSON(`carph:${id}`, data);
      return res.json({ id });
    }
    if (action === "carPhotoGet") {
      const id = String(req.query.id || "");
      if (!/^[a-f0-9]{24}$/.test(id)) return fail(400, "Invalid photo.");
      const data = await getJSON(`carph:${id}`, null);
      return data ? res.json({ data }) : fail(404, "Photo not found.");
    }

    if (action === "list") return res.json({ articles: await listArticles() });

    if (action === "article") {
      const slug = String(req.query.slug || "");
      if (!SLUG.test(slug)) return fail(400, "Invalid article address.");
      const text = await gh(repo(`/contents/content/articles/${slug}.md?ref=${BRANCH}`), { raw: true });
      return text == null ? fail(404, "Article not found.") : res.json({ slug, raw: text });
    }

    // Upload one photo (base64). Returns a blob id that the next save attaches.
    if (action === "upload" && req.method === "POST") {
      const data = String(body.data || "").replace(/^data:[^,]+,/, "");
      if (!data) return fail(400, "No photo received.");
      if (data.length > 6_000_000) return fail(413, "That photo is too large. Try a smaller one.");
      const blob = await gh(repo("/git/blobs"), { method: "POST", body: { content: data, encoding: "base64" } });
      return res.json({ sha: blob.sha });
    }

    if (action === "save" && req.method === "POST") {
      const slug = String(body.slug || "");
      const content = String(body.content || "");
      if (!SLUG.test(slug)) return fail(400, "The article address can only use lowercase letters, numbers and dashes.");
      if (!content.startsWith("---\n") || !/\ntitle:\s*\S/.test(content)) return fail(400, "The article needs a title.");
      if (body.isNew) {
        const exists = await gh(repo(`/contents/content/articles/${slug}.md?ref=${BRANCH}`));
        if (exists) return fail(409, "An article with this address already exists. Change the address.");
      }
      let content2 = content;
      const entries = [];
      // a changed web address: move the article and its photos, and forward the old address to the new one
      const from = body.renameFrom ? String(body.renameFrom) : "";
      if (from && from !== slug && !body.isNew) {
        if (!SLUG.test(from)) return fail(400, "Invalid old address.");
        if (await gh(repo(`/contents/content/articles/${slug}.md?ref=${BRANCH}`))) return fail(409, "Another article already uses this address. Change the address.");
        content2 = content.split(`/images/articles/${from}/`).join(`/images/articles/${slug}/`);
        const ref = await gh(repo(`/git/ref/heads/${BRANCH}`));
        const parent = await gh(repo(`/git/commits/${ref.object.sha}`));
        const tree = await gh(repo(`/git/trees/${parent.tree.sha}?recursive=1`));
        for (const t of tree.tree || []) {
          if (t.type === "blob" && t.path.startsWith(`public/images/articles/${from}/`)) {
            entries.push({ path: `public/images/articles/${slug}/${t.path.slice(`public/images/articles/${from}/`.length)}`, sha: t.sha }, { path: t.path, remove: true });
          }
        }
        entries.push({ path: `content/articles/${from}.md`, remove: true });
        let redirects = {};
        try { redirects = JSON.parse((await gh(repo(`/contents/content/redirects.json?ref=${BRANCH}`), { raw: true })) || "{}"); } catch {}
        const oldUrl = `/articles/${from}/`, newUrl = `/articles/${slug}/`;
        for (const k of Object.keys(redirects)) if (redirects[k] === oldUrl) redirects[k] = newUrl; // keep older links working too
        redirects[oldUrl] = newUrl;
        delete redirects[newUrl]; // the new address is a real page again
        entries.push({ path: "content/redirects.json", content: JSON.stringify(redirects, null, 2) + "\n" });
      }
      entries.unshift({ path: `content/articles/${slug}.md`, content: content2 });
      for (const img of body.images || []) {
        const name = String(img.name || "");
        if (!IMG_NAME.test(name) || !/^[a-f0-9]{40}$/.test(img.sha)) return fail(400, `Invalid photo: ${name}`);
        entries.push({ path: `public/images/articles/${slug}/${name}`, sha: img.sha });
      }
      // translations move with a renamed article
      if (from && from !== slug && !body.isNew) {
        const ref = await gh(repo(`/git/ref/heads/${BRANCH}`));
        const parent = await gh(repo(`/git/commits/${ref.object.sha}`));
        const tree = await gh(repo(`/git/trees/${parent.tree.sha}?recursive=1`));
        for (const t of tree.tree || []) if (t.type === "blob" && t.path.startsWith(`content/translations/${from}/`)) {
          entries.push({ path: `content/translations/${slug}/${t.path.slice(`content/translations/${from}/`.length)}`, sha: t.sha }, { path: t.path, remove: true });
        }
        if (hasStore()) { const ix = await getJSON(TRK.index, {}); if (ix[from]) { ix[slug] = ix[from]; delete ix[from]; await setJSON(TRK.index, ix); } }
      }
      // translate (only what changed); a translation problem never stops the article from saving
      let tr = { done: [], errors: [] };
      if (!/\ndraft:\s*true/.test(content2)) {
        try {
          tr = await translateAll(slug, content2);
          entries.push(...tr.entries.filter((e) => !entries.some((x) => x.path === e.path && !x.remove)));
          const fm = frontmatter(content2).data, cats = [].concat(fm.category || []).map(String);
          const st = await translateSite({ cats }); // new categories get their names in every language
          entries.push(...st.entries);
          tr.errors.push(...st.errors.filter((e) => !tr.errors.includes(e)));
        } catch (err) { tr.errors = [err.message]; }
      }
      const title = (content.match(/\ntitle:\s*(.+)/) || [])[1] || slug;
      const sha = await commit(entries, `${body.isNew ? "Add" : from && from !== slug ? "Rename" : "Update"} article: ${title.slice(0, 70)}`);
      if (tr.index) await setJSON(TRK.index, tr.index);
      return res.json({ ok: true, commit: sha, translated: tr.done, translateErrors: tr.errors, translateOff: !!tr.skipped });
    }

    // Site texts (content/site.json)
    if (action === "settings") {
      const text = await gh(repo(`/contents/content/site.json?ref=${BRANCH}`), { raw: true });
      let saved = {};
      try { saved = JSON.parse(text || "{}"); } catch {}
      return res.json({ saved });
    }

    if (action === "saveSettings" && req.method === "POST") {
      const input = body.values || {};
      // start from what's saved, so a tab that sends only its own settings keeps everyone else's
      let out = {};
      try { out = JSON.parse((await gh(repo(`/contents/content/site.json?ref=${BRANCH}`), { raw: true })) || "{}"); } catch {}
      for (const g of SCHEMA) for (const f of g.fields) {
        const v = input[f.key];
        if (v === undefined) continue;
        if (typeof v !== "string" || v.length > 5000) return fail(400, `"${f.label}" is too long.`);
        const [a, b] = f.key.split(".");
        (out[a] ??= {})[b] = v.replace(/\r/g, "");
      }
      if (out.brand?.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(out.brand.email.trim())) return fail(400, "The contact email doesn't look right.");
      const hideable = new Set(SCHEMA.flatMap((g) => g.fields).filter((f) => ["text", "long", "list"].includes(f.type)).map((f) => f.key));
      if (Array.isArray(body.hidden)) out.hidden = body.hidden.map(String).filter((k) => hideable.has(k));
      // a logo uploaded in the Top strip tab (stored as a blob first, added with this save)
      const extra = [];
      for (const f of Array.isArray(body.files) ? body.files : []) {
        if (/^\/strip\/[a-z0-9][a-z0-9-]{0,70}\.(png|jpe?g|webp|svg|gif)$/.test(f.file || "") && /^[0-9a-f]{40}$/.test(f.sha || "")) extra.push({ path: "public" + f.file, sha: f.sha });
      }
      let st = { entries: [], errors: [] };
      try { st = await translateSite({ siteJson: out }); } catch (err) { st.errors = [err.message]; }
      await commit([{ path: "content/site.json", content: JSON.stringify(out, null, 2) + "\n" }, ...st.entries, ...extra], "Update site texts");
      return res.json({ ok: true, translateErrors: st.errors || [], translated: !st.skipped });
    }

    // Store products (content/products.json)
    // Languages: the DeepL key, the state of every translation, translating and editing
    if (action === "trStatus") {
      const keys = await trKeys();
      let usage = null, keyError = "";
      if (keys.deepl) { try { usage = await deeplUsage(keys.deepl); } catch (err) { keyError = err.message; } }
      const index = hasStore() ? await getJSON(TRK.index, {}) : {};
      const used = hasStore() ? (await getJSON(TRK.used, {}))[new Date().toISOString().slice(0, 7)] || {} : {};
      return res.json({ hasKey: !!keys.deepl, keyEnd: keys.deepl ? keys.deepl.slice(-6) : "", usage, keyError,
        hasGoogle: !!keys.google, googleEnd: keys.google ? keys.google.slice(-4) : "", used, index, store: hasStore() });
    }
    if (action === "saveDeeplKey" && req.method === "POST") {
      if (!hasStore()) return fail(500, "The store (Redis) isn't connected.");
      const key = String(body.key || "").trim();
      if (!key) { await setJSON(TRK.key, ""); return res.json({ ok: true, removed: true }); }
      if (!/^[\w-]{20,}(:fx)?$/.test(key)) return fail(400, "That doesn't look like a DeepL key.");
      let usage;
      try { usage = await deeplUsage(key); } catch (err) { return fail(400, err.message); }
      await setJSON(TRK.key, key);
      return res.json({ ok: true, usage });
    }
    if (action === "saveGoogleKey" && req.method === "POST") {
      if (!hasStore()) return fail(500, "The store (Redis) isn't connected.");
      const key = String(body.key || "").trim();
      if (!key) { await setJSON(TRK.google, ""); return res.json({ ok: true, removed: true }); }
      if (!/^AIza[\w-]{30,}$/.test(key)) return fail(400, "That doesn't look like a Google API key (it starts with AIza).");
      try { await googleCheck(key); } catch (err) { return fail(400, err.message); }
      await setJSON(TRK.google, key);
      return res.json({ ok: true });
    }
    if (action === "translate" && req.method === "POST") {
      const slug = String(body.slug || "");
      if (!SLUG.test(slug)) return fail(400, "Invalid article address.");
      const content = await gh(repo(`/contents/content/articles/${slug}.md?ref=${BRANCH}`), { raw: true });
      if (!content) return fail(404, "That article isn't on the site yet. Save it first.");
      const langs = Array.isArray(body.langs) ? body.langs.map(String) : null;
      const tr = await translateAll(slug, content, { langs, force: !!body.force });
      if (tr.skipped) return fail(400, "Add a DeepL or Google key first (Languages tab).");
      if (tr.entries.length) await commit(tr.entries, `Translate article: ${slug}`);
      await setJSON(TRK.index, tr.index);
      return res.json({ ok: !tr.errors.length, done: tr.done, errors: tr.errors, changed: tr.entries.length, index: tr.index[slug] });
    }
    if (action === "translateSite" && req.method === "POST") {
      const st = await translateSite({ cats: Array.isArray(body.categories) ? body.categories : [], force: !!body.force });
      if (st.skipped) return fail(400, "Add a DeepL or Google key first (Languages tab).");
      if (st.entries.length) await commit(st.entries, "Translate the site's words");
      return res.json({ ok: !st.errors.length, errors: st.errors, changed: st.entries.length });
    }
    if (action === "siteTrGet") {
      const lang = String(req.query.lang || "");
      if (!TARGETS.some((l) => l.code === lang)) return fail(400, "Invalid language.");
      const t = await readTr("site", lang);
      return res.json({ strings: t?.strings || {}, edited: Object.keys(t?.edited || {}), at: t?.at || "" });
    }
    if (action === "siteTrSave" && req.method === "POST") {
      const lang = String(body.lang || "");
      if (!TARGETS.some((l) => l.code === lang)) return fail(400, "Invalid language.");
      const prev = await readTr("site", lang);
      if (!prev) return fail(404, "Translate the site's words first.");
      let siteJson = {}; try { siteJson = JSON.parse((await gh(repo(`/contents/content/site.json?ref=${BRANCH}`), { raw: true })) || "{}"); } catch {}
      const T = siteTexts(siteJson), { hash } = await import("../lib/i18n.js");
      const changes = body.strings && typeof body.strings === "object" ? body.strings : {};
      const t = { ...prev, strings: { ...prev.strings }, edited: { ...(prev.edited || {}) } };
      for (const [k, v] of Object.entries(changes)) {
        if (!(k in prev.strings)) continue;
        const val = String(v ?? "").replace(/\r/g, "").slice(0, 5000);
        if (val === prev.strings[k]) continue;
        t.strings[k] = val; t.edited[k] = hash(k.startsWith("cat:") ? k.slice(4) : T(k));
      }
      await commit([{ path: trPath("site", lang), content: JSON.stringify(t, null, 1) + "\n" }], `Edit ${lang} site words`);
      return res.json({ ok: true });
    }
    if (action === "trGet") {
      const slug = String(req.query.slug || ""), lang = String(req.query.lang || "");
      if (!SLUG.test(slug) || !TARGETS.some((l) => l.code === lang)) return fail(400, "Invalid request.");
      const t = await readTr(slug, lang);
      return res.json({ translation: t ? { title: t.title, dek: t.dek, body: t.body, coverCaption: t.coverCaption || "", coverAlt: t.coverAlt || "", edited: !!t.edited, outdated: !!t.outdated, at: t.at } : null });
    }
    if (action === "trSave" && req.method === "POST") {
      const slug = String(body.slug || ""), lang = String(body.lang || "");
      if (!SLUG.test(slug) || !TARGETS.some((l) => l.code === lang)) return fail(400, "Invalid request.");
      const prev = await readTr(slug, lang);
      if (!prev) return fail(404, "There's no translation to edit yet.");
      const one = (v, max) => String(v ?? "").replace(/\s*\n\s*/g, " ").trim().slice(0, max);
      const t = { ...prev, title: one(body.title, 300), dek: one(body.dek, 600), body: String(body.body || "").replace(/\r/g, "").slice(0, 200000), edited: true, outdated: false, at: new Date().toISOString().slice(0, 10) };
      if (body.coverCaption !== undefined) t.coverCaption = one(body.coverCaption, 600);
      if (body.coverAlt !== undefined) t.coverAlt = one(body.coverAlt, 600);
      await commit([{ path: trPath(slug, lang), content: JSON.stringify(t, null, 1) + "\n" }], `Edit ${lang} translation: ${slug}`);
      if (hasStore()) { const ix = await getJSON(TRK.index, {}); ix[slug] = ix[slug] || { en: prev.src, langs: {} }; ix[slug].langs[lang] = { src: t.src, edited: true, outdated: false, at: t.at }; await setJSON(TRK.index, ix); }
      return res.json({ ok: true });
    }

    // Fonts (content/fonts.json, uploaded font files in public/fonts/)
    if (action === "fonts") {
      const text = await gh(repo(`/contents/content/fonts.json?ref=${BRANCH}`), { raw: true }).catch(() => "");
      let data = {};
      try { data = JSON.parse(text || "{}"); } catch {}
      return res.json({ roles: data.roles || {}, custom: data.custom || [] });
    }
    // one font file: stored as a blob now, added to the site with the next "saveFonts"
    if (action === "stripLogo" && req.method === "POST") {
      const file = String(body.file || ""), data = String(body.data || "").replace(/^data:[^,]*,/, "");
      if (!/^[a-z0-9][a-z0-9-]{0,70}\.(png|jpe?g|webp|svg|gif)$/.test(file) || !data) return fail(400, "That image couldn't be read. Use a PNG, JPG, WebP, SVG or GIF.");
      if (data.length > 4_000_000) return fail(413, "That image is too large (up to about 3 MB).");
      const blob = await gh(repo("/git/blobs"), { method: "POST", body: { content: data, encoding: "base64" } });
      return res.json({ ok: true, file: `/strip/${file}`, sha: blob.sha });
    }
    if (action === "fontFile" && req.method === "POST") {
      const file = String(body.file || ""), data = String(body.data || "").replace(/^data:[^,]*,/, "");
      if (!/^[a-z0-9][a-z0-9-]{0,70}\.(woff2|woff|ttf|otf)$/.test(file) || !data) return fail(400, "That font file couldn't be read. Use a .woff2, .woff, .ttf or .otf file.");
      if (data.length > 4_000_000) return fail(413, "That font file is too large (up to about 3 MB).");
      const blob = await gh(repo("/git/blobs"), { method: "POST", body: { content: data, encoding: "base64" } });
      return res.json({ ok: true, file: `/fonts/${file}`, sha: blob.sha });
    }
    if (action === "saveFonts" && req.method === "POST") {
      const clean = (v, max) => String(v ?? "").replace(/[^\p{L}\p{N} .&'-]/gu, "").replace(/\s+/g, " ").trim().slice(0, max);
      const custom = [];
      for (const c of (Array.isArray(body.custom) ? body.custom : []).slice(0, 30)) {
        const name = clean(c.name, 60);
        if (!name) return fail(400, "Every custom font needs a name.");
        if (FREE_FONTS.some((f) => f.name.toLowerCase() === name.toLowerCase())) return fail(400, `"${name}" is already in the free fonts list.`);
        if (custom.some((x) => x.name.toLowerCase() === name.toLowerCase())) return fail(400, `There are two custom fonts called "${name}".`);
        const fallback = ["sans-serif", "serif", "monospace"].includes(c.fallback) ? c.fallback : "sans-serif";
        if (c.kind === "link") {
          const url = String(c.url || "").trim();
          if (!/^https:\/\/[^\s"'<>]+$/.test(url)) return fail(400, `The stylesheet link for "${name}" must start with https://`);
          custom.push({ name, kind: "link", url, fallback });
        } else {
          const files = (Array.isArray(c.files) ? c.files : []).filter((f) => /^\/fonts\/[a-z0-9][a-z0-9-]{0,70}\.(woff2|woff|ttf|otf)$/.test(f.file || ""))
            .slice(0, 12).map((f) => ({ file: f.file, weight: Math.min(900, Math.max(100, Math.round((Number(f.weight) || 400) / 100) * 100)), italic: !!f.italic }));
          if (!files.length) return fail(400, `Add at least one font file for "${name}".`);
          custom.push({ name, kind: "files", files, fallback });
        }
      }
      const names = new Set([...FREE_FONTS.map((f) => f.name), ...custom.map((c) => c.name)]);
      const roles = {};
      for (const r of FONT_ROLES) { const v = String(body.roles?.[r.key] || ""); roles[r.key] = names.has(v) ? v : r.default; }
      const entries = [{ path: "content/fonts.json", content: JSON.stringify({ roles, custom }, null, 2) + "\n" }];
      for (const f of Array.isArray(body.newFiles) ? body.newFiles : []) {
        if (/^\/fonts\/[a-z0-9][a-z0-9-]{0,70}\.(woff2|woff|ttf|otf)$/.test(f.file || "") && /^[0-9a-f]{40}$/.test(f.sha || "")) entries.push({ path: "public" + f.file, sha: f.sha });
      }
      await commit(entries, "Update fonts");
      return res.json({ ok: true, roles, custom });
    }

    if (action === "products") {
      const text = await gh(repo(`/contents/content/products.json?ref=${BRANCH}`), { raw: true });
      let data = { products: [] };
      try { data = JSON.parse(text || '{"products":[]}'); } catch {}
      return res.json({ products: data.products || [] });
    }

    if (action === "saveProducts" && req.method === "POST") {
      const list = Array.isArray(body.products) ? body.products : [];
      if (list.length > 200) return fail(400, "That's too many products.");
      const str = (v, max) => String(v ?? "").replace(/\s*\n\s*/g, " ").trim().slice(0, max);
      const products = [];
      for (const p of list) {
        const name = str(p.name, 120);
        if (!name) return fail(400, "Every product needs a name.");
        const link = str(p.link, 500);
        if (link && !/^https?:\/\//.test(link)) return fail(400, `The link for "${name}" must start with https://`);
        const image = str(p.image, 500);
        if (image && !/^(\/images\/store\/[a-z0-9._-]+|https:\/\/\S+)$/.test(image)) return fail(400, `The photo for "${name}" isn't valid.`);
        const ils = Number(String(p.price ?? "").replace(/[^0-9.]/g, "")) || 0;
        let slug = String(name).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 70) || "item";
        const base = slug; let n = 2;
        while (products.some((x) => x.slug === slug)) slug = `${base}-${n++}`;
        products.push({
          name, slug, price: ils ? String(Math.round(ils * 100) / 100) : "", description: String(p.description ?? "").replace(/\r/g, "").trim().slice(0, 3000),
          image, imageAlt: str(p.imageAlt, 200),
          status: ["available", "soon", "soldout"].includes(p.status) ? p.status : "soon",
          link, hidden: p.hidden === true,
        });
      }
      const entries = [{ path: "content/products.json", content: JSON.stringify({ products }, null, 2) + "\n" }];
      for (const img of body.images || []) {
        const name = String(img.name || "");
        if (!IMG_NAME.test(name) || !/^[a-f0-9]{40}$/.test(img.sha)) return fail(400, `Invalid photo: ${name}`);
        if (products.some((p) => p.image === `/images/store/${name}`)) entries.push({ path: `public/images/store/${name}`, sha: img.sha });
      }
      await commit(entries, "Update store products");
      return res.json({ ok: true });
    }

    // Issues: flip-through magazines (content/issues/<slug>.json + public/images/issues/<slug>/)
    if (action === "issues") {
      const files = (await gh(repo(`/contents/content/issues?ref=${BRANCH}`))) || [];
      const list = await Promise.all(files.filter((f) => f.type === "file" && f.name.endsWith(".json")).map(async (f) => {
        let d = {};
        try { d = JSON.parse(await gh(repo(`/contents/${f.path}?ref=${BRANCH}`), { raw: true })); } catch {}
        return { slug: f.name.replace(/\.json$/, ""), title: d.title || f.name, date: d.date || "", cover: d.pages?.[0]?.image || "", pages: (d.pages || []).length, draft: d.draft === true, pinned: d.pinned === true };
      }));
      return res.json({ issues: list.sort((a, b) => (a.date < b.date ? 1 : -1)) });
    }
    if (action === "issue") {
      const slug = String(req.query.slug || "");
      if (!SLUG.test(slug)) return fail(400, "Invalid issue address.");
      const text = await gh(repo(`/contents/content/issues/${slug}.json?ref=${BRANCH}`), { raw: true });
      if (text == null) return fail(404, "Issue not found.");
      return res.json({ slug, issue: JSON.parse(text) });
    }
    if (action === "saveIssue" && req.method === "POST") {
      const slug = String(body.slug || "");
      const d = body.issue || {};
      if (!SLUG.test(slug)) return fail(400, "The web address can only use lowercase letters, numbers and dashes.");
      const title = String(d.title || "").trim().slice(0, 160);
      if (!title) return fail(400, "The issue needs a title.");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d.date || ""))) return fail(400, "Choose a date.");
      const pagesIn = Array.isArray(d.pages) ? d.pages.slice(0, 200) : [];
      const pages = [];
      for (const p of pagesIn) {
        const image = String(p.image || "");
        if (!/^(\/images\/issues\/[a-z0-9-]+\/[a-z0-9._-]+|https:\/\/\S+)$/.test(image)) return fail(400, "One of the pages has an invalid photo.");
        pages.push({ image, caption: String(p.caption || "").replace(/\s*\n\s*/g, " ").trim().slice(0, 300), alt: String(p.alt || "").replace(/\s*\n\s*/g, " ").trim().slice(0, 200), ...(p.hidden === true ? { hidden: true } : {}) });
      }
      if (!pages.length && d.draft !== true) return fail(400, "Add at least one page, or untick Published to save a draft.");
      if (body.isNew && (await gh(repo(`/contents/content/issues/${slug}.json?ref=${BRANCH}`)))) return fail(409, "An issue with this address already exists. Change the address.");
      const issue = { title, dek: String(d.dek || "").replace(/\s*\n\s*/g, " ").trim().slice(0, 400), date: d.date, ...(d.draft === true ? { draft: true } : {}), ...(d.pinned === true ? { pinned: true } : {}), pages };
      const entries = [{ path: `content/issues/${slug}.json`, content: JSON.stringify(issue, null, 2) + "\n" }];
      for (const img of body.images || []) {
        const name = String(img.name || "");
        if (!IMG_NAME.test(name) || !/^[a-f0-9]{40}$/.test(img.sha)) return fail(400, `Invalid photo: ${name}`);
        if (pages.some((p) => p.image === `/images/issues/${slug}/${name}`)) {
          entries.push({ path: `public/images/issues/${slug}/${name}`, sha: img.sha });
          if (/^[a-f0-9]{40}$/.test(img.smallSha || "")) entries.push({ path: `public/images/issues/${slug}/m/${name}`, sha: img.smallSha }); // phone copy
        }
      }
      await commit(entries, `${body.isNew ? "Add" : "Update"} issue: ${title.slice(0, 70)}`);
      return res.json({ ok: true });
    }
    if (action === "deleteIssue" && req.method === "POST") {
      const slug = String(body.slug || "");
      if (!SLUG.test(slug)) return fail(400, "Invalid issue address.");
      const ref = await gh(repo(`/git/ref/heads/${BRANCH}`));
      const parent = await gh(repo(`/git/commits/${ref.object.sha}`));
      const tree = await gh(repo(`/git/trees/${parent.tree.sha}?recursive=1`));
      const imgs = (tree.tree || []).filter((t) => t.type === "blob" && t.path.startsWith(`public/images/issues/${slug}/`)).map((t) => t.path);
      await commit([{ path: `content/issues/${slug}.json`, remove: true }, ...imgs.map((p) => ({ path: p, remove: true }))], `Delete issue: ${slug}`);
      return res.json({ ok: true });
    }

    // ---- footer video (Video tab) ----
    // The console shrinks the video in the browser, then sends it in parts small enough for the server.
    if (action === "video") {
      const text = await gh(repo(`/contents/content/video/footer.json?ref=${BRANCH}`), { raw: true });
      return res.json({ video: text ? JSON.parse(text) : null });
    }
    if (action === "videoPart" && req.method === "POST") {
      const data = String(body.data || "").replace(/^data:[^,]+,/, "");
      if (!data) return fail(400, "No video data received.");
      if (data.length > 4_000_000) return fail(413, "That part is too large.");
      const blob = await gh(repo("/git/blobs"), { method: "POST", body: { content: data, encoding: "base64" } });
      return res.json({ sha: blob.sha });
    }
    if ((action === "saveVideo" || action === "resetVideo") && req.method === "POST") {
      const SHA = /^[a-f0-9]{40}$/;
      const ref = await gh(repo(`/git/ref/heads/${BRANCH}`));
      const parent = await gh(repo(`/git/commits/${ref.object.sha}`));
      const tree = await gh(repo(`/git/trees/${parent.tree.sha}?recursive=1`));
      const old = (tree.tree || []).filter((t) => t.type === "blob" && t.path.startsWith("content/video/")).map((t) => ({ path: t.path, remove: true }));
      if (action === "resetVideo") {
        if (!old.length) return res.json({ ok: true });
        await commit(old, "Footer video: back to the original");
        return res.json({ ok: true });
      }
      const id = Date.now().toString(36);
      const manifest = { id, updated: new Date().toISOString(), start: Number(body.start) || 0, length: Number(body.length) || 0 };
      const entries = [];
      for (const kind of ["wide", "small", "poster"]) {
        const shas = Array.isArray(body[kind]) ? body[kind] : [];
        if (!shas.length || shas.length > 30 || !shas.every((s) => SHA.test(s))) return fail(400, "The video upload is incomplete. Please try again.");
        manifest[kind] = shas.map((_, i) => `${kind}.${String(i).padStart(3, "0")}`);
        shas.forEach((sha, i) => entries.push({ path: `content/video/${id}/${manifest[kind][i]}`, sha }));
      }
      entries.push({ path: "content/video/footer.json", content: JSON.stringify(manifest, null, 2) + "\n" });
      await commit([...old.filter((o) => o.path !== "content/video/footer.json"), ...entries], "Footer video: new video");
      return res.json({ ok: true, id });
    }

    // One-click show/hide for an article or issue (from the console lists)
    if (action === "setVisibility" && req.method === "POST") {
      const slug = String(body.slug || ""), hide = body.hidden === true;
      if (!SLUG.test(slug)) return fail(400, "Invalid address.");
      if (body.type === "article") {
        const path = `content/articles/${slug}.md`;
        const text = await gh(repo(`/contents/${path}?ref=${BRANCH}`), { raw: true });
        if (text == null) return fail(404, "Article not found.");
        const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
        if (!m) return fail(400, "This article's header couldn't be read.");
        let fm = m[1].split("\n").filter((l) => !/^draft\s*:/.test(l));
        if (hide) fm.push("draft: true");
        await commit([{ path, content: `---\n${fm.join("\n")}\n---\n${m[2]}` }], `${hide ? "Hide" : "Show"} article: ${slug}`);
        return res.json({ ok: true });
      }
      if (body.type === "issue") {
        const path = `content/issues/${slug}.json`;
        const text = await gh(repo(`/contents/${path}?ref=${BRANCH}`), { raw: true });
        if (text == null) return fail(404, "Issue not found.");
        const d = JSON.parse(text);
        if (hide) d.draft = true; else delete d.draft;
        if (!hide && !(d.pages || []).length) return fail(400, "This issue has no pages yet, so it can't be shown.");
        await commit([{ path, content: JSON.stringify(d, null, 2) + "\n" }], `${hide ? "Hide" : "Show"} issue: ${slug}`);
        return res.json({ ok: true });
      }
      return fail(400, "Unknown item type.");
    }

    if (action === "delete" && req.method === "POST") {
      const slug = String(body.slug || "");
      if (!SLUG.test(slug)) return fail(400, "Invalid article address.");
      const imgs = await imagePaths(slug);
      const entries = [{ path: `content/articles/${slug}.md`, remove: true }, ...imgs.map((p) => ({ path: p, remove: true }))];
      for (const l of TARGETS) if (await readTr(slug, l.code)) entries.push({ path: trPath(slug, l.code), remove: true });
      await commit(entries, `Delete article: ${slug}`);
      if (hasStore()) { const ix = await getJSON(TRK.index, {}); delete ix[slug]; await setJSON(TRK.index, ix); }
      return res.json({ ok: true });
    }

    return fail(404, "Unknown action.");
  } catch (err) {
    console.error(err);
    const gh = (String(err.message).match(/"message":"([^"]+)"/) || [])[1] || "";
    let msg = "Something went wrong while talking to GitHub. Try again in a moment.";
    if (err.status === 401) msg = "GitHub doesn't recognise GITHUB_TOKEN (it may be mistyped or expired). Create a new token and update it in Vercel.";
    else if (err.status === 403 || /not accessible/i.test(gh)) msg = "GITHUB_TOKEN can read the site but isn't allowed to save. On GitHub, edit the token and set Contents to \"Read and write\" for the zazzimag repository.";
    else if (err.status === 404) msg = "GITHUB_TOKEN can't see the zazzimag repository. On GitHub, edit the token and add zazzimag under Repository access.";
    if (gh) msg += ` (GitHub said: ${gh})`;
    return fail(502, msg);
  }
}
