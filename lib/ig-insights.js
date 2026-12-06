// Instagram numbers for "best time to post": each post's time with its reach and interactions,
// when followers are online (by hour), and where followers live. Read-only.
const API = "https://graph.instagram.com/v26.0";
async function ig(path, token) {
  const r = await fetch(`${API}${path}${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}`);
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(d.error?.message || `Instagram answered ${r.status}`);
  return d;
}
export async function igTiming(token, max = 80) {
  const out = { posts: [], online: null, onlineError: "", countries: null, countriesError: "" };
  let url = `/me/media?fields=id,timestamp,media_type,like_count,comments_count,permalink&limit=50`;
  while (url && out.posts.length < max) {
    const d = await ig(url, token);
    out.posts.push(...(d.data || []));
    url = d.paging?.next ? d.paging.next.replace(API, "").replace(/&access_token=[^&]+/, "") : null;
  }
  out.posts = out.posts.slice(0, max);
  let i = 0;
  const work = async () => {
    while (i < out.posts.length) {
      const p = out.posts[i++];
      const metrics = p.media_type === "VIDEO" ? "reach,saved,shares,total_interactions,views" : "reach,saved,shares,total_interactions,views";
      try { const d = await ig(`/${p.id}/insights?metric=${metrics}`, token); for (const m of d.data || []) p[m.name] = m.values?.[0]?.value ?? m.total_value?.value ?? null; }
      catch (err) { p.insightsError = err.message; }
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  try { const d = await ig(`/me/insights?metric=online_followers&period=lifetime`, token); out.online = d.data?.[0]?.values || null; } catch (err) { out.onlineError = err.message; }
  try { const d = await ig(`/me/insights?metric=follower_demographics&period=lifetime&metric_type=total_value&breakdown=country`, token); out.countries = d.data?.[0]?.total_value?.breakdowns?.[0]?.results || null; } catch (err) { out.countriesError = err.message; }
  return out;
}
