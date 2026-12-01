// ============================================================================
// CoroPinyin Batch Translate (Multi-engine: clients5 -> gtx -> Gemini Flash)
// Guarantees 1:1 alignment with input texts[] so original timestamps stay intact.
// ============================================================================

import { translateBatchLines } from '../lib/translate_utils.js';

const memCache = new Map();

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

    const translations = new Array(texts.length).fill('');
    const missingIdx = [];
    const missingTexts = [];

    for (let i = 0; i < texts.length; i++) {
      const clean = texts[i].trim();
      if (!clean) continue;
      const cacheKey = `${sl}|${tl}|${clean}`;
      if (memCache.has(cacheKey)) {
        translations[i] = memCache.get(cacheKey);
      } else {
        missingIdx.push(i);
        missingTexts.push(clean);
      }
    }

    if (missingTexts.length) {
      const batchOut = await translateBatchLines(missingTexts, sl, tl);
      for (let k = 0; k < missingIdx.length; k++) {
        const val = batchOut[k] || '';
        if (val) {
          translations[missingIdx[k]] = val;
          memCache.set(`${sl}|${tl}|${missingTexts[k]}`, val);
        }
      }
    }

    return res.status(200).json({ translations });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
