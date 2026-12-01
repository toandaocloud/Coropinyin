export function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseTimeToSec(t) {
  const s = String(t || '').trim().replace(',', '.');
  if (!s) return 0;
  if (s.endsWith('s') && !s.includes(':')) {
    return Number(s.slice(0, -1)) || 0;
  }
  const parts = s.split(':').map(Number);
  if (parts.some(Number.isNaN)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(s) || 0;
}

function countCjk(str) {
  return (String(str || '').match(/[\u4e00-\u9fff]/g) || []).length;
}

function countLatinWords(str) {
  return (String(str || '').match(/[A-Za-z0-9]+/g) || []).length;
}

export function splitChineseTextIntoClauses(hz, durationSec = 0) {
  const raw = String(hz || '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];

  // Pass 1: Strong sentence-ending punctuation (。！？!?；;)
  const pass1 = [];
  const rawPass1 = raw.split(/(?<=[。！？!?；;]+)\s*/);
  for (const seg of rawPass1) {
    const clean = seg.trim();
    if (!clean) continue;
    if (pass1.length && countCjk(clean) < 2) {
      pass1[pass1.length - 1] += ' ' + clean;
    } else if (pass1.length && countCjk(pass1[pass1.length - 1]) < 2) {
      pass1[pass1.length - 1] += ' ' + clean;
    } else {
      pass1.push(clean);
    }
  }
  const stage1 = pass1.length ? pass1 : [raw];

  // Pass 2: Whitespace-separated Chinese sentences/clauses (common in YouTube CC)
  const stage2 = [];
  const estDurPerPass1 = durationSec / Math.max(1, stage1.length);
  for (const chunk of stage1) {
    if (estDurPerPass1 >= 2.2 || countCjk(chunk) >= 9) {
      const pieces = chunk.split(/(?<=[\u4e00-\u9fff，,、])\s+(?=[\u4e00-\u9fff])/).map(x => x.trim()).filter(Boolean);
      if (pieces.length >= 2) {
        const merged = [];
        for (const p of pieces) {
          if (merged.length && countCjk(p) < 3) {
            merged[merged.length - 1] += ' ' + p;
          } else if (merged.length && countCjk(merged[merged.length - 1]) < 3) {
            merged[merged.length - 1] += ' ' + p;
          } else {
            merged.push(p);
          }
        }
        if (merged.length >= 2 && merged.every(m => countCjk(m) >= 3)) {
          stage2.push(...merged);
          continue;
        }
      }
    }
    stage2.push(chunk);
  }

  // Pass 3: Long multi-clause comma sentences (>=15 CJK chars and >=4.2s)
  const stage3 = [];
  const estDurPerPass2 = durationSec / Math.max(1, stage2.length);
  for (const chunk of stage2) {
    if (estDurPerPass2 >= 4.2 && countCjk(chunk) >= 15) {
      const pieces = chunk.split(/(?<=[，,])\s*/).map(x => x.trim()).filter(Boolean);
      if (pieces.length >= 2) {
        const merged = [];
        for (const p of pieces) {
          if (merged.length && countCjk(p) < 4) {
            merged[merged.length - 1] += p;
          } else if (merged.length && countCjk(merged[merged.length - 1]) < 4) {
            merged[merged.length - 1] += p;
          } else {
            merged.push(p);
          }
        }
        if (merged.length >= 2 && merged.every(m => countCjk(m) >= 4)) {
          stage3.push(...merged);
          continue;
        }
      }
    }
    stage3.push(chunk);
  }

  return stage3.length ? stage3 : [raw];
}

export function splitIntoSingleSentences(list) {
  const out = [];
  for (const item of (Array.isArray(list) ? list : [])) {
    const start = Math.round((Number(item.start) || 0) * 100) / 100;
    const end = Math.round(Math.max(start + 0.35, Number(item.end) || (start + 2)) * 100) / 100;
    const hz = String(item.hz || '').trim();
    if (!hz) continue;
    const dur = end - start;
    const parts = splitChineseTextIntoClauses(hz, dur);
    if (parts.length <= 1) {
      out.push({ start, end, hz, vi: item.vi || '' });
      continue;
    }
    const weights = parts.map(p => countCjk(p) + 0.5 * countLatinWords(p) + 0.35);
    const totalWeight = weights.reduce((a, b) => a + b, 0) || parts.length;
    const gap = 0.03;
    const usableDur = Math.max(parts.length * 0.35, dur - gap * (parts.length - 1));
    let cursor = start;
    for (let i = 0; i < parts.length; i++) {
      const isLast = i === parts.length - 1;
      const segDur = isLast
        ? Math.max(0.35, end - cursor)
        : Math.max(0.35, Math.round((usableDur * (weights[i] / totalWeight)) * 100) / 100);
      const segStart = Math.round(cursor * 100) / 100;
      const segEnd = isLast
        ? Math.round(Math.max(segStart + 0.35, end) * 100) / 100
        : Math.round(Math.min(end - (parts.length - 1 - i) * 0.35, segStart + segDur) * 100) / 100;
      out.push({ start: segStart, end: segEnd, hz: parts[i], vi: '' });
      cursor = Math.round((segEnd + gap) * 100) / 100;
    }
  }
  return out;
}

export function normalizeSentences(input) {
  const out = (Array.isArray(input) ? input : [])
    .map(s => ({
      start: Math.round((Number(s.start) || 0) * 100) / 100,
      end: Math.round((Number(s.end) || 0) * 100) / 100,
      hz: decodeHtmlEntities(s.hz || s.text || ''),
      vi: '',
    }))
    .filter(s => s.hz && s.end > s.start)
    .sort((a, b) => a.start - b.start);

  const deduped = [];
  for (const s of out) {
    const prev = deduped[deduped.length - 1];
    if (prev && s.start <= prev.start + 0.05) {
      if (s.hz.length > prev.hz.length) {
        prev.hz = s.hz;
      }
      prev.end = Math.round(Math.max(prev.end, s.end) * 100) / 100;
      continue;
    }
    if (prev && s.start < prev.end && prev.hz === s.hz) continue;
    if (prev && s.start < prev.end && s.hz.startsWith(prev.hz) && prev.hz.length >= 2) {
      deduped[deduped.length - 1] = s;
      continue;
    }
    if (prev && s.start < prev.end && prev.hz.startsWith(s.hz) && s.hz.length >= 2) {
      continue;
    }
    deduped.push(s);
  }
  const split = splitIntoSingleSentences(deduped);
  for (let i = 0; i < split.length - 1; i++) {
    const nxt = split[i + 1].start;
    if (nxt > split[i].start && split[i].end > nxt) {
      split[i].end = Math.round(Math.max(split[i].start + 0.35, nxt - 0.03) * 100) / 100;
    }
  }
  return split;
}

export function parseJson3(subJson) {
  const events = subJson?.events || [];
  const out = [];
  for (const ev of events) {
    if (!ev.segs) continue;
    const text = decodeHtmlEntities(ev.segs.map(s => s.utf8 || '').join(''));
    if (!text) continue;
    const start = Math.round(((ev.tStartMs || 0) / 1000) * 100) / 100;
    const dur = Math.max(0.6, (ev.dDurationMs || 3000) / 1000);
    out.push({ start, end: Math.round((start + dur) * 100) / 100, hz: text, vi: '' });
  }
  return out;
}

export function parseVttOrXml(rawText) {
  const out = [];
  const raw = String(rawText || '');
  if (raw.includes('<text')) {
    const re = /<text\b[^>]*\bstart="([\d.]+)"(?:[^>]*\bdur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const start = Math.round(parseFloat(m[1]) * 100) / 100;
      const dur = Math.max(0.6, parseFloat(m[2] || '3'));
      const text = decodeHtmlEntities(m[3].replace(/<br\s*\/?>/gi, ' '));
      if (text) out.push({ start, end: Math.round((start + dur) * 100) / 100, hz: text, vi: '' });
    }
    return out;
  }
  if (raw.includes('<p') && raw.includes('begin=')) {
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
    let m;
    while ((m = pRe.exec(raw)) !== null) {
      const attrs = m[1] || '';
      const beginM = attrs.match(/\bbegin="([^"]+)"/);
      if (!beginM) continue;
      const start = Math.round(parseTimeToSec(beginM[1]) * 100) / 100;
      const endM = attrs.match(/\bend="([^"]+)"/);
      const durM = attrs.match(/\bdur="([^"]+)"/);
      const rawEnd = endM
        ? parseTimeToSec(endM[1])
        : start + Math.max(0.6, parseTimeToSec(durM?.[1] || '3'));
      const end = Math.round(Math.max(rawEnd, start + 0.6) * 100) / 100;
      const text = decodeHtmlEntities(m[2].replace(/<br\s*\/?>/gi, ' '));
      if (text) out.push({ start, end, hz: text, vi: '' });
    }
    if (out.length) return out;
  }
  if (raw.includes('<p') && /\bt="\d+"/.test(raw)) {
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
    let m;
    while ((m = pRe.exec(raw)) !== null) {
      const attrs = m[1] || '';
      const tM = attrs.match(/\bt="(\d+)"/);
      if (!tM) continue;
      const dM = attrs.match(/\bd="(\d+)"/);
      const start = Math.round((Number(tM[1]) / 1000) * 100) / 100;
      const dur = Math.max(0.6, (Number(dM?.[1] || 3000)) / 1000);
      const text = decodeHtmlEntities(m[2].replace(/<br\s*\/?>/gi, ' '));
      if (text) out.push({ start, end: Math.round((start + dur) * 100) / 100, hz: text, vi: '' });
    }
    if (out.length) return out;
  }
  if (raw.includes('-->')) {
    const blocks = raw.replace(/\r\n/g, '\n').split(/\n\s*\n/);
    for (const b of blocks) {
      const lines = b.split('\n').map(l => l.trim()).filter(Boolean);
      const tIdx = lines.findIndex(l => l.includes('-->'));
      if (tIdx === -1) continue;
      const [sStr, eStr] = lines[tIdx].split('-->');
      const start = Math.round(parseTimeToSec(sStr) * 100) / 100;
      const end = Math.round(Math.max(parseTimeToSec(eStr.split(' ')[0]), start + 0.6) * 100) / 100;
      const text = decodeHtmlEntities(lines.slice(tIdx + 1).join(' '));
      if (text) out.push({ start, end, hz: text, vi: '' });
    }
    return out;
  }
  return [];
}

export function trackLang(t) {
  return (t.languageCode || t.code || t.language_code || '').toLowerCase();
}

export function pickBestChineseTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const pref = ['zh-hans', 'zh-cn', 'zh', 'zh-hant', 'zh-tw', 'zh-hk'];
  for (const lang of pref) {
    const t = tracks.find(x => trackLang(x) === lang && x.kind !== 'asr');
    if (t) return t;
  }
  for (const lang of pref) {
    const t = tracks.find(x => trackLang(x) === lang);
    if (t) return t;
  }
  return tracks.find(x => /^(zh|cmn|yue)/.test(trackLang(x))) || null;
}

export function pickBestAnyTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  return tracks.find(x => x.kind === 'asr') || tracks[0];
}

export function isMostlyChinese(sentences) {
  if (!Array.isArray(sentences) || !sentences.length) return false;
  let totalNonSpace = 0;
  let hanziCount = 0;
  for (const s of sentences) {
    const compact = String(s?.hz || '').replace(/\s+/g, '');
    if (!compact) continue;
    totalNonSpace += compact.length;
    const matches = compact.match(/[\u4e00-\u9fff]/g);
    if (matches) hanziCount += matches.length;
  }
  if (!totalNonSpace || !hanziCount) return false;
  return (hanziCount / totalNonSpace) >= 0.25;
}
