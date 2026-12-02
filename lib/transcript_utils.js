export function stripSoundAnnotations(str) {
  return String(str || '')
    .replace(/\[[^\]]{1,24}\]/g, ' ')
    .replace(/【[^】]{1,24}】/g, ' ')
    .replace(/[（(]\s*(?:音乐|掌声|笑|笑声|欢呼|鼓掌|叹气|咳嗽|Music|Applause|Laughter|Chuckles?|Sighs?|Background\s*music)\s*[）)]/gi, ' ')
    .replace(/[♪♫♬♩]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function decodeHtmlEntities(str) {
  return stripSoundAnnotations(
    String(str || '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/<[^>]+>/g, '')
  );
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

function hasVietnameseDiacritics(str) {
  return /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(String(str || ''));
}

/**
 * Extract pure Chinese text (and optional Vietnamese translation) from a multi-line cue.
 * Handles creator-authored trilingual subtitles such as:
 *   "Nǐ hǎo, wǒ jiào Shuò\n你好，我叫硕\nHello, my name is Shuo"
 */
export function extractChineseFromCueLines(rawBlock) {
  const rawLines = String(rawBlock || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .split(/\r?\n/)
    .map(l => decodeHtmlEntities(l))
    .filter(Boolean);

  if (!rawLines.length) return { hz: '', vi: '' };

  if (rawLines.length === 1) {
    return { hz: rawLines[0], vi: '' };
  }

  const zhLines = [];
  const viLines = [];
  for (const ln of rawLines) {
    const cjk = countCjk(ln);
    if (cjk >= 2 || (cjk >= 1 && ln.length <= 6)) {
      zhLines.push(ln);
    } else if (hasVietnameseDiacritics(ln)) {
      viLines.push(ln);
    }
  }

  if (zhLines.length) {
    const cleanedZh = zhLines.map(ln => {
      const latinLen = (ln.match(/[A-Za-z]/g) || []).length;
      const cjk = countCjk(ln);
      if (latinLen > cjk * 2) {
        const chunks = ln.match(/[\u4e00-\u9fff][\u4e00-\u9fff0-9A-Za-z，。！？、；：“”‘’（）《》·—…\s]{1,}/g);
        if (chunks) {
          const picked = chunks.map(c => c.trim()).filter(c => countCjk(c) >= 2).join(' ').trim();
          if (picked) return picked;
        }
      }
      return ln;
    }).join(' ').replace(/\s+/g, ' ').trim();
    return { hz: cleanedZh, vi: viLines.join(' ').trim() };
  }

  return { hz: rawLines.join(' ').replace(/\s+/g, ' ').trim(), vi: '' };
}

/**
 * For single-line mixed cues ("Nǐ hǎo 你好，我叫硕 Hello, my name is Shuo"),
 * salvage embedded Chinese clauses when >= 30% of cues contain >= 2 Hanzi.
 */
export function extractEmbeddedChineseSegments(segments) {
  const list = Array.isArray(segments) ? segments : [];
  if (!list.length) return [];
  const cuesWithZh = list.filter(s => countCjk(s?.hz || s?.text || '') >= 2).length;
  if (cuesWithZh / list.length < 0.3) return [];

  const extracted = [];
  for (const s of list) {
    const raw = decodeHtmlEntities(s?.hz || s?.text || '');
    if (!raw) continue;
    const cjk = countCjk(raw);
    if (!cjk) continue;
    const compactLen = raw.replace(/\s+/g, '').length;
    let hz = raw;
    if (compactLen > 0 && cjk / compactLen < 0.45) {
      // Extract Chinese spans including adjacent punctuation/digits/HSK tokens
      const parts = raw.match(/[\u4e00-\u9fff0-9]+(?:[，。！？、；：“”‘’（）《》·—…\s]*[\u4e00-\u9fff0-9A-Za-z]+)*/g);
      if (parts) {
        const zhOnly = parts
          .map(p => p.replace(/\s+[A-Za-z][A-Za-zÀ-ỹ\s,'’.-]*$/, '').trim())
          .filter(p => countCjk(p) >= 2 || (countCjk(p) >= 1 && p.length <= 4))
          .join(' ')
          .trim();
        if (zhOnly) hz = zhOnly;
      }
    }
    if (countCjk(hz) >= 1) {
      extracted.push({ start: s.start, end: s.end, hz, vi: s.vi || '' });
    }
  }
  return extracted;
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
      vi: decodeHtmlEntities(s.vi || ''),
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
      if (!prev.vi && s.vi) prev.vi = s.vi;
      prev.end = Math.round(Math.max(prev.end, s.end) * 100) / 100;
      continue;
    }
    if (prev && s.start < prev.end && prev.hz === s.hz) {
      if (!prev.vi && s.vi) prev.vi = s.vi;
      continue;
    }
    if (prev && s.start < prev.end && s.hz.startsWith(prev.hz) && prev.hz.length >= 2) {
      deduped[deduped.length - 1] = { ...s, vi: s.vi || prev.vi || '' };
      continue;
    }
    if (prev && s.start < prev.end && prev.hz.startsWith(s.hz) && s.hz.length >= 2) {
      if (!prev.vi && s.vi) prev.vi = s.vi;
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

const TERMINAL_PUNCT_RE = /[。！？.!?]\s*$/;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function joinChineseParts(a, b) {
  const s1 = String(a || '').trim();
  const s2 = String(b || '').trim();
  if (!s1) return s2;
  if (!s2) return s1;
  return `${s1} ${s2}`.replace(/\s+/g, ' ').trim();
}

/**
 * Smart Chinese Transcript Pipeline (Corodomo / Baolingo standard):
 * 1. Cleans HTML/XML & sound annotations ([音乐], [掌声], （笑）, ♪...).
 * 2. Deduplicates rolling ASR windows & repairs truncated <= 0.65s cues using real next-cue gaps.
 * 3. Clamps overlaps strictly: seg[i].end <= seg[i+1].start - 0.02.
 * 4. Smart Sentence Merger: merges fragmented cues (gap <= 0.45s, no terminal punct,
 *    cur < 5 Hanzi / < 1.3s OR both fragments <= 9 Hanzi & merged <= 22 Hanzi && <= 8.0s).
 * 5. Absorbs remaining ultra-short orphans (< 0.65s or < 2 Hanzi) into nearest neighbor.
 */
export function normalizeAndMergeChineseSegments(rawSegments) {
  const cleaned = (Array.isArray(rawSegments) ? rawSegments : [])
    .map(s => {
      const start = round2(Math.max(0, Number(s?.start) || 0));
      const rawEnd = Number(s?.end);
      const end = round2(Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : start + 0.6);
      const hz = decodeHtmlEntities(s?.hz || s?.text || '');
      const vi = decodeHtmlEntities(s?.vi || '');
      return { start, end, hz, vi };
    })
    .filter(s => s.hz && countCjk(s.hz) > 0)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (!cleaned.length) return [];

  // Step 1: Deduplicate rolling ASR windows
  const deduped = [];
  for (const s of cleaned) {
    const prev = deduped[deduped.length - 1];
    if (prev && s.start <= prev.start + 0.05) {
      if (s.hz.length > prev.hz.length) prev.hz = s.hz;
      if (!prev.vi && s.vi) prev.vi = s.vi;
      prev.end = round2(Math.max(prev.end, s.end));
      continue;
    }
    if (prev && s.start < prev.end && prev.hz === s.hz) {
      prev.end = round2(Math.max(prev.end, s.end));
      if (!prev.vi && s.vi) prev.vi = s.vi;
      continue;
    }
    if (prev && s.start < prev.end && s.hz.startsWith(prev.hz) && prev.hz.length >= 2) {
      deduped[deduped.length - 1] = {
        start: prev.start,
        end: round2(Math.max(prev.end, s.end)),
        hz: s.hz,
        vi: s.vi || prev.vi || '',
      };
      continue;
    }
    if (prev && s.start < prev.end && prev.hz.startsWith(s.hz) && s.hz.length >= 2) {
      prev.end = round2(Math.max(prev.end, s.end));
      if (!prev.vi && s.vi) prev.vi = s.vi;
      continue;
    }
    deduped.push({ ...s });
  }

  // Step 2: Repair truncated <= 0.65s cues using real space before next.start
  for (let i = 0; i < deduped.length; i++) {
    const cur = deduped[i];
    const nxt = deduped[i + 1];
    const dur = cur.end - cur.start;
    const cjk = countCjk(cur.hz);
    if (dur <= 0.65) {
      const naturalDur = Math.min(6.0, Math.max(0.85, cjk * 0.27 + 0.45));
      if (nxt) {
        const room = nxt.start - cur.start - 0.03;
        if (room > dur) {
          cur.end = round2(cur.start + Math.min(room, naturalDur));
        }
      } else {
        cur.end = round2(cur.start + naturalDur);
      }
    }
  }

  // Step 3: Strict Overlap Clamp
  const clamped = [];
  for (const s of deduped) {
    const prev = clamped[clamped.length - 1];
    if (prev && prev.end > s.start) {
      if (s.start - prev.start < 0.4) {
        prev.hz = joinChineseParts(prev.hz, s.hz);
        prev.vi = prev.vi && s.vi ? `${prev.vi} ${s.vi}`.trim() : '';
        prev.end = round2(Math.max(prev.end, s.end));
        continue;
      }
      prev.end = round2(Math.max(prev.start + 0.35, s.start - 0.02));
    }
    clamped.push({ ...s });
  }

  // Step 4: Smart Sentence Merger
  const merged = [];
  for (const seg of clamped) {
    if (!merged.length) {
      merged.push({ ...seg });
      continue;
    }
    const cur = merged[merged.length - 1];
    const gap = round2(seg.start - cur.end);
    const curDur = cur.end - cur.start;
    const curCjk = countCjk(cur.hz);
    const segCjk = countCjk(seg.hz);
    const mergedHz = joinChineseParts(cur.hz, seg.hz);
    const mergedCjk = countCjk(mergedHz);
    const mergedDur = seg.end - cur.start;
    const hasTerminal = TERMINAL_PUNCT_RE.test(cur.hz);

    const shouldMerge =
      gap <= 0.45 &&
      !hasTerminal &&
      (
        ((curCjk < 5 || curDur < 1.3) && mergedCjk <= 28 && mergedDur <= 9.5) ||
        ((curCjk < 10 || segCjk < 10) && mergedCjk <= 22 && mergedDur <= 8.0)
      );

    if (shouldMerge) {
      cur.hz = mergedHz;
      cur.end = round2(Math.max(cur.end, seg.end));
      cur.vi = cur.vi && seg.vi ? `${cur.vi} ${seg.vi}`.trim() : '';
    } else {
      merged.push({ ...seg });
    }
  }

  // Step 5: Absorb remaining ultra-short orphans (< 0.65s or < 2 Hanzi)
  let pass = merged;
  for (let round = 0; round < 3; round++) {
    let changed = false;
    const nextPass = [];
    for (let i = 0; i < pass.length; i++) {
      const s = pass[i];
      const dur = s.end - s.start;
      const cjk = countCjk(s.hz);
      const isOrphan = dur < 0.65 || cjk < 2;
      if (!isOrphan || pass.length === 1) {
        nextPass.push(s);
        continue;
      }
      const prev = nextPass[nextPass.length - 1];
      const nxt = pass[i + 1];
      const gapPrev = prev ? s.start - prev.end : Infinity;
      const gapNext = nxt ? nxt.start - s.end : Infinity;
      const maxGap = cjk < 2 ? 2.5 : 0.85;

      if (gapPrev <= gapNext && gapPrev <= maxGap && prev) {
        prev.hz = joinChineseParts(prev.hz, s.hz);
        prev.end = round2(Math.max(prev.end, s.end));
        prev.vi = '';
        changed = true;
      } else if (gapNext <= maxGap && nxt) {
        nxt.hz = joinChineseParts(s.hz, nxt.hz);
        nxt.start = round2(Math.min(s.start, nxt.start));
        nxt.vi = '';
        changed = true;
      } else {
        if (dur < 0.65) {
          const maxEnd = nxt ? nxt.start - 0.02 : s.start + 0.8;
          if (maxEnd >= s.start + 0.65) {
            s.end = round2(Math.min(maxEnd, s.start + 0.75));
          } else if (prev) {
            prev.hz = joinChineseParts(prev.hz, s.hz);
            prev.end = round2(Math.max(prev.end, s.end));
            prev.vi = '';
            changed = true;
            continue;
          } else if (nxt) {
            nxt.hz = joinChineseParts(s.hz, nxt.hz);
            nxt.start = round2(Math.min(s.start, nxt.start));
            nxt.vi = '';
            changed = true;
            continue;
          }
        }
        if (cjk < 2 && prev) {
          prev.hz = joinChineseParts(prev.hz, s.hz);
          prev.end = round2(Math.max(prev.end, s.end));
          prev.vi = '';
          changed = true;
          continue;
        }
        nextPass.push(s);
      }
    }
    pass = nextPass;
    if (!changed) break;
  }

  // Step 6: Final strict invariant enforcement (no overlap, duration >= 0.65s, >= 2 Hanzi)
  const finalOut = [];
  for (let i = 0; i < pass.length; i++) {
    const s = { ...pass[i] };
    const nxt = pass[i + 1];
    if (nxt && s.end > nxt.start - 0.02) {
      s.end = round2(nxt.start - 0.02);
    }
    if (s.end - s.start < 0.65) {
      if (nxt && nxt.start - s.start >= 0.67) {
        s.end = round2(Math.min(nxt.start - 0.02, s.start + 0.7));
      } else if (finalOut.length) {
        const prev = finalOut[finalOut.length - 1];
        prev.hz = joinChineseParts(prev.hz, s.hz);
        prev.end = round2(Math.max(prev.end, s.end));
        prev.vi = '';
        continue;
      } else if (!nxt) {
        s.end = round2(s.start + 0.7);
      }
    }
    if (countCjk(s.hz) >= 2 && s.end - s.start >= 0.65) {
      finalOut.push(s);
    } else if (finalOut.length) {
      const prev = finalOut[finalOut.length - 1];
      prev.hz = joinChineseParts(prev.hz, s.hz);
      prev.end = round2(Math.max(prev.end, s.end));
      prev.vi = '';
    }
  }

  return finalOut;
}

export function parseJson3(subJson) {
  const events = subJson?.events || [];
  const out = [];
  for (const ev of events) {
    if (!ev.segs) continue;
    const raw = ev.segs.map(s => s.utf8 || '').join('');
    const { hz, vi } = extractChineseFromCueLines(raw);
    if (!hz) continue;
    const start = Math.round(((ev.tStartMs || 0) / 1000) * 100) / 100;
    const dur = Math.max(0.6, (ev.dDurationMs || 3000) / 1000);
    out.push({ start, end: Math.round((start + dur) * 100) / 100, hz, vi });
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
      const { hz, vi } = extractChineseFromCueLines(m[3]);
      if (hz) out.push({ start, end: Math.round((start + dur) * 100) / 100, hz, vi });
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
      const { hz, vi } = extractChineseFromCueLines(m[2]);
      if (hz) out.push({ start, end, hz, vi });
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
      const { hz, vi } = extractChineseFromCueLines(m[2]);
      if (hz) out.push({ start, end: Math.round((start + dur) * 100) / 100, hz, vi });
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
      const { hz, vi } = extractChineseFromCueLines(lines.slice(tIdx + 1).join('\n'));
      if (hz) out.push({ start, end, hz, vi });
    }
    return out;
  }
  return [];
}

export function trackLang(t) {
  return (t.languageCode || t.code || t.language_code || '').toLowerCase();
}

function isAutoTrack(t) {
  return t?.kind === 'asr' || /\bauto(?:-generated)?\b/i.test(String(t?.label || t?.name?.simpleText || ''));
}

export function pickBestChineseTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const pref = ['zh-hans', 'zh-cn', 'zh', 'zh-hant', 'zh-tw', 'zh-hk'];
  for (const lang of pref) {
    const t = tracks.find(x => trackLang(x) === lang && !isAutoTrack(x));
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
  const langPref = ['en', 'en-us', 'en-gb', 'vi', 'ja', 'ko', 'es', 'fr', 'de', 'ru'];
  const manual = tracks.filter(t => !isAutoTrack(t));
  if (manual.length) {
    for (const l of langPref) {
      const hit = manual.find(t => trackLang(t) === l || trackLang(t).startsWith(l + '-'));
      if (hit) return hit;
    }
    return manual[0];
  }
  for (const l of langPref) {
    const hit = tracks.find(t => trackLang(t) === l || trackLang(t).startsWith(l + '-'));
    if (hit) return hit;
  }
  return tracks[0];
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
