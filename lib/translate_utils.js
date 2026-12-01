const UA_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function parseClients5Payload(data) {
  if (!Array.isArray(data) || !data.length) return '';
  if (typeof data[0] === 'string') return data[0].trim();
  if (Array.isArray(data[0]) && typeof data[0][0] === 'string') return data[0][0].trim();
  return '';
}

function parseGtxPayload(data) {
  if (!Array.isArray(data?.[0])) return '';
  return data[0].map(seg => seg?.[0] || '').join('').trim();
}

async function fetchClients5(text, sl, tl, timeoutMs = 6000) {
  const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&q=${encodeURIComponent(text)}`;
  const r = await fetch(url, {
    headers: { 'User-Agent': UA_BROWSER },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) return { ok: false, status: r.status, text: '' };
  const data = await r.json();
  return { ok: true, status: r.status, text: parseClients5Payload(data) };
}

async function fetchGtx(text, sl, tl, timeoutMs = 5000) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await fetch(url, {
    headers: { 'User-Agent': UA_BROWSER },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) return { ok: false, status: r.status, text: '' };
  const data = await r.json();
  return { ok: true, status: r.status, text: parseGtxPayload(data) };
}

async function callGeminiTranslate(lines, sl, tl) {
  const keys = String(process.env.GEMINI_API_KEY || '')
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);
  if (!keys.length || !lines.length) return null;

  const targetDesc = /^zh/i.test(tl)
    ? 'natural spoken Simplified Chinese (简体中文)'
    : /^vi/i.test(tl)
      ? 'natural Vietnamese (Tiếng Việt)'
      : tl;

  const prompt = `Translate each item in this JSON array from ${sl} to ${targetDesc}. Return ONLY a JSON array of strings with the EXACT same length (${lines.length}) and order.\n${JSON.stringify(lines)}`;

  for (const apiKey of keys) {
    for (const model of ['gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.5-flash']) {
      try {
        const generationConfig = { responseMimeType: 'application/json', temperature: 0.1 };
        if (model.startsWith('gemini-2.5')) {
          generationConfig.thinkingConfig = { thinkingBudget: 0 };
        }
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig,
            }),
            signal: AbortSignal.timeout(10000),
          }
        );
        if (!r.ok) continue;
        const data = await r.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length === lines.length) {
          return parsed.map(x => String(x || '').trim());
        }
      } catch {}
    }
  }
  return null;
}

/**
 * Translate a single string using clients5 -> gtx -> Gemini Flash fallback.
 */
export async function translateSingle(text, sl = 'auto', tl = 'vi') {
  const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return '';

  try {
    const c5 = await fetchClients5(clean, sl, tl, 6000);
    if (c5.text) return c5.text;
  } catch {}

  try {
    const gtx = await fetchGtx(clean, sl, tl, 5000);
    if (gtx.text) return gtx.text;
  } catch {}

  const gem = await callGeminiTranslate([clean], sl, tl);
  return gem?.[0] || '';
}

/**
 * Translate an array of strings with guaranteed 1:1 index alignment.
 */
export async function translateBatchLines(texts, sl = 'auto', tl = 'zh-CN') {
  const list = Array.isArray(texts) ? texts : [];
  const out = new Array(list.length).fill('');
  const todo = [];
  for (let i = 0; i < list.length; i++) {
    const clean = String(list[i] || '').replace(/[\r\n]+/g, ' ').trim();
    if (clean) todo.push({ idx: i, text: clean });
  }
  if (!todo.length) return out;

  const chunks = [];
  for (let i = 0; i < todo.length; i += 10) {
    chunks.push(todo.slice(i, i + 10));
  }

  let next = 0;
  let clients5Blocked = false;

  async function worker() {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      const joined = chunk.map(c => c.text).join('\n');
      let mapped = null;

      if (!clients5Blocked) {
        try {
          const c5 = await fetchClients5(joined, sl, tl, 6000);
          if (!c5.ok) {
            clients5Blocked = true;
          } else if (c5.text) {
            const lines = c5.text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            if (lines.length === chunk.length) mapped = lines;
          }
        } catch {}
      }

      if (mapped) {
        for (let k = 0; k < chunk.length; k++) {
          out[chunk[k].idx] = mapped[k];
        }
      } else {
        await Promise.all(
          chunk.map(async (item) => {
            if (!clients5Blocked) {
              try {
                const c5 = await fetchClients5(item.text, sl, tl, 5000);
                if (c5.text) {
                  out[item.idx] = c5.text;
                  return;
                }
              } catch {}
            }
            try {
              const gtx = await fetchGtx(item.text, sl, tl, 5000);
              if (gtx.text) out[item.idx] = gtx.text;
            } catch {}
          })
        );
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(8, chunks.length) }, worker));

  const missing = todo.filter(item => !out[item.idx]);
  if (missing.length > 0 && (process.env.GEMINI_API_KEY || '').trim()) {
    for (let i = 0; i < missing.length; i += 80) {
      const slice = missing.slice(i, i + 80);
      const translated = await callGeminiTranslate(slice.map(x => x.text), sl, tl);
      if (translated) {
        for (let k = 0; k < slice.length; k++) {
          if (translated[k]) out[slice[k].idx] = translated[k];
        }
      }
    }
  }

  return out;
}
