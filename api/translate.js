import { translateSingle } from '../lib/translate_utils.js';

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

    const translated = await translateSingle(q.slice(0, 1800), sl, tl);
    if (!translated) {
      return res.status(502).json({ error: 'Translate upstream unavailable' });
    }
    res.setHeader('Cache-Control', 'public, s-maxage=2592000, stale-while-revalidate=86400');
    return res.status(200).json({ translated });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
