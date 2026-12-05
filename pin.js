// Vercel serverless function (api/pin.js): turns a Pinterest link (pin.it, share link or pin page)
// into the pin's image. It tries several ways and reports what happened if all fail.
const PIN_HOST = /(^|\.)(pin\.it|pinterest\.[a-z.]+)$/i;
const IMG_HOST = /(^|\.)pinimg\.com$/i;
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
const HEAD = { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9' };
const T = () => AbortSignal.timeout(8000);

function findImage(html) {
  const h = String(html).replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const pats = [
    /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::src)?["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:og:image|twitter:image)["']/i,
    /"orig"\s*:\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i,
    /(https:\/\/i\.pinimg\.com\/(?:originals|1200x|736x|564x)\/[^"'\s\\)]+?\.(?:jpg|jpeg|png|webp))/i
  ];
  for (const p of pats) {
    const m = h.match(p);
    if (m) { try { const u = new URL(m[1]); if (IMG_HOST.test(u.hostname)) return u.href; } catch (e) {} }
  }
  return null;
}

async function resolvePin(raw, log) {
  const u = new URL(raw);
  if (!PIN_HOST.test(u.hostname)) throw new Error('Only Pinterest links are supported.');
  let pageUrl = u.href;
  if (/(^|\.)pin\.it$/i.test(u.hostname)) {
    try {
      const r = await fetch(u, { redirect: 'manual', headers: HEAD, signal: T() });
      const loc = r.headers.get('location');
      log.push('short link ' + r.status);
      if (loc) pageUrl = new URL(loc, u).href;
    } catch (e) { log.push('short link failed'); }
  }
  if (!PIN_HOST.test(new URL(pageUrl).hostname)) throw new Error('Unexpected redirect.');
  const id = (pageUrl.match(/\/pin\/(?:[^/?#]*--)?(\d+)/) || [])[1] || (raw.match(/\/pin\/(?:[^/?#]*--)?(\d+)/) || [])[1];
  const canonical = id ? 'https://www.pinterest.com/pin/' + id + '/' : pageUrl;

  // 1) the pin page itself
  try {
    const r = await fetch(canonical, { redirect: 'follow', headers: HEAD, signal: T() });
    log.push('page ' + r.status);
    if (r.ok) { const img = findImage(await r.text()); if (img) return img; log.push('page had no image'); }
  } catch (e) { log.push('page failed'); }

  // 2) Pinterest widget data
  if (id) {
    try {
      const r = await fetch('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=' + id, { headers: HEAD, signal: T() });
      log.push('widget ' + r.status);
      if (r.ok) {
        const j = await r.json();
        const im = j && j.data && j.data[0] && j.data[0].images;
        const cand = im && ((im.orig && im.orig.url) || (im['736x'] && im['736x'].url) || (im['564x'] && im['564x'].url));
        if (cand && IMG_HOST.test(new URL(cand).hostname)) return cand;
        log.push('widget had no image');
      }
    } catch (e) { log.push('widget failed'); }
  }

  // 3) oEmbed
  try {
    const r = await fetch('https://www.pinterest.com/oembed.json?url=' + encodeURIComponent(canonical), { headers: HEAD, signal: T() });
    log.push('oembed ' + r.status);
    if (r.ok) {
      const j = await r.json();
      if (j && j.thumbnail_url && IMG_HOST.test(new URL(j.thumbnail_url).hostname)) return j.thumbnail_url;
    }
  } catch (e) { log.push('oembed failed'); }
  return null;
}

module.exports = async (req, res) => {
  const log = [];
  try {
    const image = await resolvePin(String(req.query.url || ''), log);
    if (!image) return res.status(404).json({ error: 'Pinterest did not give back an image for this link.', debug: log.join(', ') });
    if (!req.query.img) return res.status(200).json({ image });

    const r = await fetch(image, { headers: { 'user-agent': UA, referer: 'https://www.pinterest.com/' }, signal: T() });
    if (!r.ok) return res.status(502).json({ error: 'Could not download the image.', debug: 'image ' + r.status });
    res.setHeader('content-type', r.headers.get('content-type') || 'image/jpeg');
    res.setHeader('cache-control', 'public, max-age=86400');
    return res.status(200).send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    return res.status(500).json({ error: String(e.message || 'Could not read that pin.'), debug: log.join(', ') });
  }
};
