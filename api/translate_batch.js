// ============================================================================
// CoroPinyin Batch Translate (Google Translate, free "gtx" endpoint)
// ----------------------------------------------------------------------------
// WHY THIS EXISTS: the old frontend joined up to 15 sentences with '\n' into
// ONE Google Translate request and split the result by '\n'. Google often
// merges or drops newlines, so a Vietnamese line could be assigned to the
// WRONG Chinese sentence and every following line shifted by one -> the
// "sub gốc và sub dịch lệch nhau" bug.
//
// This endpoint translates EACH sentence in its own request (concurrency 8)
// and returns an array aligned 1:1 with the input: translations[i] always
// belongs to texts[i], with the sentence's original start/end timestamps
// untouched on the client. A failed sentence returns '' so the client can
// retry just that one line.
// ============================================================================

const memCache = new Map();

async function translateOne(text, sl, tl) {
  const cacheKey = `${sl}|${tl}|${text}`;
  if (memCache.has(cacheKey)) return memCache.get(cacheKey);
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const upstream = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(8000)
      });
      if (!upstream.ok) throw new Error('gtx status ' + upstream.status);
      const data = await upstream.json();
      const translated = Array.isArray(data?.[0]) ? data[0].map(seg => seg?.[0] || '').join('').trim() : '';
      if (translated) { memCache.set(cacheKey, translated); return translated; }
      lastErr = new Error('empty translation');
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('translate failed');
}

async function pool(items, size, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run));
  return results;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const texts = Array.isArray(body.texts) ? body.texts.slice(0, 300).map(t => String(t || '').slice(0, 600)) : [];
    if (!texts.length) return res.status(400).json({ error: 'Missing texts[]' });
    const sl = String(body.sl || 'zh-CN');
    const tl = String(body.tl || 'vi');
    const translations = await pool(texts, 8, async (text) => {
      if (!text.trim()) return '';
      try { return await translateOne(text, sl, tl); } catch (e) { return ''; }
    });
    // Same length, same order as input. Guaranteed 1:1 alignment.
    return res.status(200).json({ translations });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
