// Weekly Vercel timer (see "crons" in vercel.json) that extends the Instagram token for another 60 days.
// The daily jobs (lib/health.js) do the same when the token is older than 5 days, so this is a backup.
import { refreshToken } from "../lib/token.js";
import { alert, resolved, CONSOLE } from "../lib/alerts.js";

export default async function handler(req, res) {
  // Vercel's timer sends "Bearer <CRON_SECRET>" when that's set in Vercel; without it, its user agent says vercel-cron.
  const secret = process.env.CRON_SECRET, ua = String(req.headers["user-agent"] || "");
  const ok = secret ? req.headers.authorization === `Bearer ${secret}` : ua.startsWith("vercel-cron/");
  if (!ok) return res.status(401).json({ error: "Unauthorized" });
  const r = await refreshToken();
  if (!r.ok) {
    await alert({ key: "igrefresh", title: "Instagram connection couldn't be renewed", text: `The renewal of the Instagram connection failed: "${r.error}". It runs out 60 days after it was last renewed, then the feed and scheduled posts stop.\n\nOpen the console → Instagram and connect it again.`, link: CONSOLE });
    return res.status(502).json({ error: r.error });
  }
  await resolved("igrefresh");
  res.status(200).json(r);
}
