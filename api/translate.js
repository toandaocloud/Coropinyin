export default async function handler(req, res) {
  try {
    // Accept GET ?q= (legacy) and POST {q, sl, tl}
    let q = String((req.query && req.query.q) || '').trim();
    let sl = String((req.query && req.query.sl) || 'zh-CN');
    let tl = String((req.query && req.query.tl) || 'vi');
    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      if (body.q) q = String(body.q).trim();
      if (body.sl) sl = String(body.sl);
      if (body.tl) tl = String(body.tl);
    }
    if (!q) return res.status(400).json({ error: 'Missing q' });
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(q.slice(0, 1800))}`;
    const upstream = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(9000)
    });
    if (!upstream.ok) return res.status(502).json({ error: 'Google Translate upstream error' });
    const data = await upstream.json();
    const translated = Array.isArray(data?.[0]) ? data[0].map(seg => seg?.[0] || '').join('').trim() : '';
    res.setHeader('Cache-Control', 'public, s-maxage=2592000, stale-while-revalidate=86400');
    return res.status(200).json({ translated });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
