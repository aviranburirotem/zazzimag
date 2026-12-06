// Daily check (vercel.json → crons): everything in lib/health.js, including the slower checks
// (Instagram connection, the scheduler still running, DeepL's free characters).
import { healthCheck } from "../lib/health.js";

export default async function handler(req, res) {
  // Vercel's timer sends "Bearer <CRON_SECRET>" when that's set in Vercel; without it, its user agent says vercel-cron.
  // (Running it is harmless: once a day at most, it only checks things and emails the owner.)
  const secret = process.env.CRON_SECRET, ua = String(req.headers["user-agent"] || "");
  const ok = secret ? req.headers.authorization === `Bearer ${secret}` : ua.startsWith("vercel-cron/");
  if (!ok) return res.status(401).json({ error: "Unauthorized" });
  try { res.json(await healthCheck({ daily: true })); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
}
