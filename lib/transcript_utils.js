// ============================================================================
// CoroPinyin Transcript Engine v6.0 (100% Exact YouTube Sync + Word Timestamps)
// ----------------------------------------------------------------------------
// Fixes:
// 1. Preserves exact word-level timestamps (`words: [{ w, s, e }]`) from YouTube
//    `json3` (`tStartMs + seg.tOffsetMs`) and `srv3` (`<p t><s t>`) payloads.
// 2. Distinguishes rolling ASR captions (`aAppend` / overlapping 2-line windows)
//    from creator-uploaded manual subtitles (1 cue = 1 exact YouTube sentence).
// 3. Never chops creator subtitle cues mid-sentence with linear guesswork, and
//    never pre-truncates `seg.end` before the speaker finishes the final word.
// ============================================================================

const HTML_ENTITIES = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

export function decodeHtmlEntities(raw) {
  let s = String(raw ?? '');
  if (!s) return '';
  s = s.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, m => HTML_ENTITIES[m.toLowerCase()] || m);
  s = s.replace(/&#(\d+);/g, (_, dec) => {
    const code = Number(dec);
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
  });
  s = s.replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
    const code = parseInt(hex, 16);
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
  });
  s = s.replace(/<[^>]+>/g, '');
  return s;
}

export function stripSoundAnnotations(raw) {
  let txt = String(raw ?? '');
  if (!txt) return '';
  txt = txt.replace(/\[[^\]]{1,28}\]/g, ' ');
  txt = txt.replace(/【[^】]{1,28}】/g, ' ');
  txt = txt.replace(
    /[(\（]\s*(?:音乐|掌声|笑|笑声|欢呼|鼓掌|叹气|咳嗽|背景音乐|纯音乐|伴奏|Music|Applause|Laughter|Chuckles?|Sighs?|Background\s*music|Intro|Outro)\s*[)\）]/gi,
    ' '
  );
  txt = txt.replace(/[♪♫♬♩]+/g, ' ');
  return txt.replace(/\s+/g, ' ').trim();
}

export function cleanSubtitleText(raw) {
  return stripSoundAnnotations(decodeHtmlEntities(raw));
}

export function parseTimeToSec(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? Math.max(0, val) : 0;
  const s = String(val ?? '').trim().replace(',', '.');
  if (!s) return 0;
  if (s.endsWith('ms')) {
    const v = parseFloat(s.slice(0, -2));
    return Number.isFinite(v) ? Math.max(0, v / 1000) : 0;
  }
  if (s.endsWith('s') && !s.includes(':')) {
    const v = parseFloat(s.slice(0, -1));
    return Number.isFinite(v) ? Math.max(0, v) : 0;
  }
  const parts = s.split(':').map(p => parseFloat(p));
  if (parts.some(n => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
  if (parts.length === 2) return Math.max(0, parts[0] * 60 + parts[1]);
  return Math.max(0, parts[0] || 0);
}

export function countCjk(text) {
  return (String(text ?? '').match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
}

export function countLatinWords(text) {
  return (String(text ?? '').match(/[A-Za-zÀ-ỹ]{2,}/g) || []).length;
}

export function hasVietnameseDiacritics(text) {
  return /[ăâđêôơưĂÂĐÊÔƠƯáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/i.test(
    String(text ?? '')
  );
}

const PINYIN_TONE_RE = /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/i;

export function extractChineseFromCueLines(raw) {
  const src = String(raw ?? '');
  const lines = src
    .split(/<br\s*\/?>|\r?\n/i)
    .map(ln => cleanSubtitleText(ln))
    .filter(Boolean);
  if (!lines.length) return { hz: '', vi: '' };
  if (lines.length === 1) return { hz: lines[0], vi: '' };

  const zhLines = [];
  const viLines = [];
  for (const ln of lines) {
    const cjk = countCjk(ln);
    if (cjk >= 1) {
      zhLines.push(ln);
    } else if (hasVietnameseDiacritics(ln) && !PINYIN_TONE_RE.test(ln)) {
      viLines.push(ln);
    }
  }
  if (zhLines.length) {
    return {
      hz: zhLines.join(' ').replace(/\s+/g, ' ').trim(),
      vi: viLines.join(' ').replace(/\s+/g, ' ').trim(),
    };
  }
  return { hz: lines.join(' ').replace(/\s+/g, ' ').trim(), vi: '' };
}

export function extractEmbeddedChineseSegments(segments) {
  const list = Array.isArray(segments) ? segments : [];
  if (!list.length) return [];
  const extracted = [];
  for (const seg of list) {
    let { hz, vi } = extractChineseFromCueLines(seg?.hz || seg?.text || '');
    if (countCjk(hz) >= 2 && countLatinWords(hz) >= 3) {
      const m = hz.match(/[\u4e00-\u9fff][\u4e00-\u9fff\d\s，。！？、；：“”‘’（）《》,.!?:;…—-]*[\u4e00-\u9fff。！？!?]/);
      if (m && countCjk(m[0]) >= 2) hz = m[0].trim();
    }
    if (countCjk(hz) >= 2) {
      extracted.push({
        start: Number(seg.start) || 0,
        end: Number(seg.end) || (Number(seg.start) || 0) + 1.5,
        hz,
        vi: vi || seg?.vi || '',
        ...(Array.isArray(seg?.words) && seg.words.length ? { words: seg.words } : {}),
      });
    }
  }
  if (extracted.length / Math.max(1, list.length) >= 0.25) {
    return extracted;
  }
  return [];
}

export function isMostlyChinese(sentences) {
  if (!Array.isArray(sentences) || !sentences.length) return false;
  let totalChars = 0;
  let hanziChars = 0;
  for (const s of sentences) {
    const compact = String(s?.hz || '').replace(/\s+/g, '');
    if (!compact) continue;
    totalChars += compact.length;
    hanziChars += countCjk(compact);
  }
  if (!totalChars || !hanziChars) return false;
  return hanziChars / totalChars >= 0.25;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function estimateNaturalSpeakDur(text) {
  const cjk = countCjk(text);
  const digits = (String(text || '').match(/\d/g) || []).length;
  const units = Math.max(1, cjk + digits);
  // Typical Mandarin syllable duration is ~0.22s-0.28s + 0.18s sentence coda decay
  return Math.min(2.4, Math.max(0.28, units * 0.24 + 0.16));
}

function joinZhText(a, b) {
  const s1 = String(a || '').trim();
  const s2 = String(b || '').trim();
  if (!s1) return s2;
  if (!s2) return s1;
  // Do not insert artificial space between two pure CJK characters unless punctuation/Latin separates them
  const lastIsCjk = /[\u3400-\u9fff\d]$/.test(s1);
  const nextIsCjk = /^[\u3400-\u9fff\d]/.test(s2);
  if (lastIsCjk && nextIsCjk) return `${s1}${s2}`;
  return `${s1} ${s2}`.replace(/\s+/g, ' ').trim();
}

const HARD_SENTENCE_END_RE = /[。！？!?…]+['"”’）)\]]*\s*$/;
const HARD_SPLIT_RE = /([^。！？!?]+[。！？!?]+['"”’）)\]]*)/g;

export function splitChineseTextIntoClauses(text, durationSec = 0) {
  const clean = cleanSubtitleText(text);
  if (!clean) return [];
  // Only split on true sentence-ending punctuation (`。！？!?`), NOT arbitrary spaces or commas,
  // unless an unpunctuated giant paragraph (> 34 Hanzi and > 9s) must be broken at `；;` or `，,`.
  const parts = [];
  let lastIdx = 0;
  HARD_SPLIT_RE.lastIndex = 0;
  let m;
  while ((m = HARD_SPLIT_RE.exec(clean)) !== null) {
    if (m[0].trim()) parts.push(m[0].trim());
    lastIdx = HARD_SPLIT_RE.lastIndex;
  }
  if (lastIdx < clean.length) {
    const rem = clean.slice(lastIdx).trim();
    if (rem) parts.push(rem);
  }

  const base = parts.length ? parts : [clean];
  const out = [];
  for (const p of base) {
    if (countCjk(p) > 34 && durationSec > 9.0 && /[；;，,]/.test(p)) {
      const sub = p.split(/(?<=[；;，,])/).map(x => x.trim()).filter(Boolean);
      let acc = '';
      for (const piece of sub) {
        if (!acc) {
          acc = piece;
        } else if (countCjk(acc) < 10) {
          acc = joinZhText(acc, piece);
        } else {
          out.push(acc);
          acc = piece;
        }
      }
      if (acc) out.push(acc);
    } else {
      out.push(p);
    }
  }
  return out.length ? out : [clean];
}

function sliceWordsForClauses(words, clauses, segStart, segEnd) {
  if (!Array.isArray(words) || !words.length || clauses.length <= 1) return null;
  const result = [];
  let wIdx = 0;
  for (let c = 0; c < clauses.length; c++) {
    const targetCjk = countCjk(clauses[c]);
    if (targetCjk <= 0) continue;
    let seenCjk = 0;
    const bucket = [];
    while (wIdx < words.length) {
      const wObj = words[wIdx];
      bucket.push(wObj);
      seenCjk += countCjk(wObj.w);
      wIdx++;
      if (c < clauses.length - 1 && seenCjk >= targetCjk) break;
    }
    if (!bucket.length) return null;
    const s = bucket[0].s;
    const lastW = bucket[bucket.length - 1];
    const nextFirstS = wIdx < words.length ? words[wIdx].s : segEnd;
    const e = Math.max(s + 0.3, Math.min(segEnd, Math.max(lastW.e, Math.min(nextFirstS, lastW.s + estimateNaturalSpeakDur(lastW.w)))));
    result.push({
      start: round3(s),
      end: round3(e),
      lastWordEnd: round3(lastW.e),
      hz: clauses[c],
      words: bucket,
    });
  }
  return result.length === clauses.length ? result : null;
}

export function splitIntoSingleSentences(segments) {
  const list = Array.isArray(segments) ? segments : [];
  const out = [];
  for (const item of list) {
    const start = Math.max(0, Number(item?.start) || 0);
    const end = Math.max(start + 0.35, Number(item?.end) || start + 1.5);
    const { hz, vi } = extractChineseFromCueLines(item?.hz || item?.text || '');
    if (!hz) continue;
    const dur = end - start;
    const clauses = splitChineseTextIntoClauses(hz, dur);
    if (clauses.length <= 1) {
      out.push({
        start: round3(start),
        end: round3(end),
        ...(Number.isFinite(item?.lastWordEnd) ? { lastWordEnd: round3(item.lastWordEnd) } : {}),
        ...( Number.isFinite(item?.cut) ? { cut: round3(item.cut) } : {}),
        hz: clauses[0] || hz,
        vi: vi || item?.vi || '',
        ...(Array.isArray(item?.words) && item.words.length ? { words: item.words } : {}),
      });
      continue;
    }

    // Multi-sentence cue: use real word timestamps first if available!
    const wordSliced = sliceWordsForClauses(item?.words, clauses, start, end);
    if (wordSliced) {
      wordSliced.forEach((sl, idx) => {
        out.push({
          ...sl,
          vi: idx === 0 ? (vi || item?.vi || '') : '',
        });
      });
      continue;
    }

    // Fallback proportional split ONLY across true sentence punctuation (`。！？!?`)
    const weights = clauses.map(c => Math.max(1, countCjk(c) + countLatinWords(c) * 1.5));
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = start;
    for (let i = 0; i < clauses.length; i++) {
      const isLast = i === clauses.length - 1;
      const pieceDur = isLast ? (end - cursor) : Math.max(0.4, (dur * weights[i]) / totalW);
      const pieceEnd = isLast ? end : Math.min(end - 0.15, cursor + pieceDur);
      out.push({
        start: round3(cursor),
        end: round3(Math.max(cursor + 0.35, pieceEnd)),
        hz: clauses[i],
        vi: i === 0 ? (vi || item?.vi || '') : '',
      });
      cursor = round3(pieceEnd);
    }
  }
  return out;
}

/**
 * Core Chinese Sentence Normalizer & Merger (v6)
 * - Keeps 100% of exact YouTube manual cues intact (1 YouTube subtitle = 1 lesson sentence).
 * - Deduplicates ASR rolling overlaps without chopping real speech tails.
 * - Preserves `words` and `lastWordEnd` so `playback_controller.js` stops AFTER the final syllable finishes.
 */
export function normalizeAndMergeChineseSegments(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const hasAnyCjk = rawList.some(item => countCjk(String(item?.hz ?? item?.text ?? '')) > 0);

  // Step 1: Clean text & unpack trilingual lines while keeping exact millisecond precision
  const cleaned = [];
  for (const item of rawList) {
    if (!item) continue;
    const start = round3(Math.max(0, Number(item.start) || 0));
    const rawEnd = Number(item.end);
    const { hz, vi } = extractChineseFromCueLines(item.hz ?? item.text ?? '');
    if (!hz || (hasAnyCjk && countCjk(hz) === 0 && !/\d/.test(hz))) continue;

    const words = Array.isArray(item.words)
      ? item.words
          .filter(w => w && String(w.w || '').trim())
          .map(w => ({
            w: cleanSubtitleText(w.w) || String(w.w).trim(),
            s: round3(Math.max(0, Number(w.s) || start)),
            e: round3(Math.max(Number(w.s) || start, Number(w.e) || (Number(w.s) || start) + 0.24)),
          }))
          .filter(w => w.w)
      : undefined;

    let end = Number.isFinite(rawEnd) && rawEnd > start ? round3(rawEnd) : round3(start + estimateNaturalSpeakDur(hz));
    let lastWordEnd = Number.isFinite(Number(item.lastWordEnd)) ? round3(Number(item.lastWordEnd)) : undefined;
    if (words && words.length) {
      const lw = words[words.length - 1];
      lastWordEnd = round3(Math.max(lw.e, lw.s + estimateNaturalSpeakDur(lw.w)));
      end = round3(Math.max(end, Math.min(lastWordEnd, start + 12)));
    }

    const entry = {
      start,
      end,
      hz,
      vi: cleanSubtitleText(vi || item.vi || ''),
    };
    if (words && words.length) entry.words = words;
    if (lastWordEnd !== undefined) entry.lastWordEnd = lastWordEnd;
    if (Number.isFinite(Number(item.cut))) entry.cut = round3(Number(item.cut));
    if (item.isAsr) entry.isAsr = true;
    cleaned.push(entry);
  }

  if (!cleaned.length) return [];
  cleaned.sort((a, b) => a.start - b.start || a.end - b.end);

  // Step 2: Deduplicate YouTube rolling-window / duplicate cues
  const deduped = [];
  for (const s of cleaned) {
    if (deduped.length) {
      const prev = deduped[deduped.length - 1];
      // Identical start timestamp: keep fuller line
      if (Math.abs(s.start - prev.start) <= 0.04) {
        if (s.hz.length > prev.hz.length) {
          prev.hz = s.hz;
          if (s.words) prev.words = s.words;
          if (s.lastWordEnd) prev.lastWordEnd = s.lastWordEnd;
        }
        if (!prev.vi && s.vi) prev.vi = s.vi;
        prev.end = round3(Math.max(prev.end, s.end));
        continue;
      }
      // Exact duplicate text overlapping or back-to-back within 0.25s
      if (s.hz === prev.hz && s.start <= prev.end + 0.25) {
        prev.end = round3(Math.max(prev.end, s.end));
        if (s.lastWordEnd) prev.lastWordEnd = round3(Math.max(prev.lastWordEnd || 0, s.lastWordEnd));
        continue;
      }
      // Rolling progressive prefix cue: `prev = "我简单整理"`, `s = "我简单整理一下被子和枕头"`
      if (s.start < prev.end && countCjk(prev.hz) >= 2 && s.hz.startsWith(prev.hz)) {
        prev.hz = s.hz;
        prev.end = round3(Math.max(prev.end, s.end));
        prev.vi = s.vi || prev.vi;
        if (s.words) prev.words = [...(prev.words || []), ...s.words.filter(w => w.s >= (prev.words?.at(-1)?.e || 0) - 0.02)];
        if (s.lastWordEnd) prev.lastWordEnd = s.lastWordEnd;
        continue;
      }
      if (s.start < prev.end && countCjk(s.hz) >= 2 && prev.hz.startsWith(s.hz)) {
        prev.end = round3(Math.max(prev.end, s.end));
        continue;
      }
    }
    deduped.push(s);
  }

  // Step 3: Split multi-sentence cues ONLY at hard terminators (`。！？!?`)
  const singleSents = hasAnyCjk ? splitIntoSingleSentences(deduped) : deduped;

  // Step 4: Resolve true overlaps WITHOUT subtracting 0.02s from contiguous cues!
  // If cue[i].end === cue[i+1].start (standard SRT/VTT/YouTube), keep `cue[i].end = cue[i+1].start` EXACT!
  const resolved = [];
  for (let i = 0; i < singleSents.length; i++) {
    const cur = { ...singleSents[i] };
    const nxt = singleSents[i + 1] || null;

    // Repair unrealistically tiny cue duration (`<= 0.45s`) if there is open silence before next cue
    const curDur = cur.end - cur.start;
    const minSpeak = estimateNaturalSpeakDur(cur.hz);
    if (curDur < Math.min(0.65, minSpeak)) {
      const ceiling = nxt ? nxt.start : cur.start + minSpeak;
      if (ceiling > cur.end) {
        cur.end = round3(Math.min(ceiling, cur.start + minSpeak));
      }
    }

    if (nxt && cur.end > nxt.start) {
      // Overlapping cues (common in unmerged ASR display windows):
      // If `cur` has word-level timing, use `cur.lastWordEnd` bounded cleanly by `nxt.start + 0.06`
      if (cur.lastWordEnd && cur.lastWordEnd >= cur.start + 0.25 && cur.lastWordEnd <= nxt.start + 0.15) {
        cur.end = round3(Math.min(cur.lastWordEnd, nxt.start));
      } else if (nxt.start - cur.start < 0.28 && countCjk(cur.hz) + countCjk(nxt.hz) <= 24) {
        // Simultaneous dual-line cue -> merge into next
        nxt.start = cur.start;
        nxt.hz = joinZhText(cur.hz, nxt.hz);
        nxt.vi = [cur.vi, nxt.vi].filter(Boolean).join(' ');
        if (cur.words && nxt.words) nxt.words = [...cur.words, ...nxt.words];
        continue;
      } else {
        // Clamp right to `nxt.start` (NOT `nxt.start - 0.02`) so zero speech is shaved off
        cur.end = round3(Math.max(cur.start + 0.3, nxt.start));
      }
    }
    resolved.push(cur);
  }

  // Step 5: Merge ONLY true tiny dangling stubs (1 Hanzi orphan or < 0.42s micro-fragment)
  // while keeping every real YouTube subtitle line 1:1 with YouTube's native player!
  const merged = hasAnyCjk ? [] : resolved;
  if (hasAnyCjk) {
    for (let i = 0; i < resolved.length; i++) {
      const seg = resolved[i];
      const cjk = countCjk(seg.hz);

      if (merged.length) {
        const prev = merged[merged.length - 1];
        const gap = seg.start - prev.end;
        const prevHasTerm = HARD_SENTENCE_END_RE.test(prev.hz);
        const combinedCjk = countCjk(prev.hz) + cjk;

        // Glue trailing 1-char particle/digit stub (e.g. "吗" / "了" / "点" split into separate cue)
        if (gap <= 0.35 && !prevHasTerm && cjk <= 1 && combinedCjk <= 26) {
          prev.hz = joinZhText(prev.hz, seg.hz);
          prev.end = round3(Math.max(prev.end, seg.end));
          if (seg.lastWordEnd) prev.lastWordEnd = seg.lastWordEnd;
          if (prev.words && seg.words) prev.words = [...prev.words, ...seg.words];
          if (!prev.vi && seg.vi) prev.vi = seg.vi;
          continue;
        }

        // Glue leading 1-char stub (e.g. "第" or "在" alone before the rest of the phrase)
        if (
          gap <= 0.35 &&
          !prevHasTerm &&
          (countCjk(prev.hz) <= 1 || (prev.end - prev.start) < 0.42) &&
          combinedCjk <= 26
        ) {
          prev.hz = joinZhText(prev.hz, seg.hz);
          prev.end = round3(Math.max(prev.end, seg.end));
          if (seg.lastWordEnd) prev.lastWordEnd = seg.lastWordEnd;
          if (prev.words && seg.words) prev.words = [...prev.words, ...seg.words];
          prev.vi = [prev.vi, seg.vi].filter(Boolean).join(' ');
          continue;
        }
      }

      merged.push(seg);
    }
  }

  // Final pass: ensure clean 2-decimal/3-decimal numbers & non-empty content
  return merged
    .filter(s => (hasAnyCjk ? countCjk(s.hz) >= 1 : Boolean(s.hz && s.hz.trim())) && s.end > s.start)
    .map(s => {
      const out = {
        start: round2(s.start),
        end: round2(Math.max(s.start + 0.35, s.end)),
        hz: s.hz.trim(),
        vi: (s.vi || '').trim(),
      };
      if (s.lastWordEnd) out.lastWordEnd = round3(s.lastWordEnd);
      if (s.cut) out.cut = round3(s.cut);
      if (Array.isArray(s.words) && s.words.length) out.words = s.words;
      return out;
    });
}

export function normalizeSentences(rawList) {
  return normalizeAndMergeChineseSegments(rawList);
}

/**
 * Word-Level YouTube `json3` Parser (Handles BOTH Manual Subtitles & Rolling ASR!)
 */
export function parseJson3(dataOrStr) {
  const data = typeof dataOrStr === 'string' ? JSON.parse(dataOrStr) : dataOrStr;
  const events = Array.isArray(data?.events) ? data.events : [];
  if (!events.length) return [];

  // Detect whether this `json3` track is YouTube ASR (auto-generated rolling captions)
  // ASR events have `wWinId` / `aAppend: 1` or per-token `tOffsetMs > 0` across many segs.
  let appendCount = 0;
  let offsetSegCount = 0;
  for (const ev of events) {
    if (ev?.aAppend) appendCount++;
    if (Array.isArray(ev?.segs)) {
      for (const sg of ev.segs) {
        if (Number(sg?.tOffsetMs) > 0) offsetSegCount++;
      }
    }
  }
  const isRollingAsr = appendCount >= 2 || offsetSegCount >= Math.max(5, events.length);

  if (isRollingAsr) {
    // Reconstruct exact word stream from `tStartMs + tOffsetMs` so rolling 5s window durations NEVER skew sentence cuts!
    const allWords = [];
    for (const ev of events) {
      const segs = ev?.segs;
      if (!Array.isArray(segs) || !segs.length) continue;
      const baseMs = Number(ev.tStartMs) || 0;
      const evDurMs = Number(ev.dDurationMs) || 2500;
      for (const sg of segs) {
        const rawUtf8 = String(sg?.utf8 ?? '');
        if (!rawUtf8 || rawUtf8 === '\n') continue;
        const wClean = cleanSubtitleText(rawUtf8);
        if (!wClean) continue;
        const sSec = (baseMs + (Number(sg.tOffsetMs) || 0)) / 1000;
        allWords.push({
          w: wClean,
          s: round3(Math.max(0, sSec)),
          maxEnd: round3((baseMs + evDurMs) / 1000),
          hadBreakAfter: rawUtf8.includes('\n'),
        });
      }
    }

    if (!allWords.length) return [];
    allWords.sort((a, b) => a.s - b.s);

    // Deduplicate identical tokens at same timestamp & compute exact acoustic end of each token
    const tokens = [];
    for (const tk of allWords) {
      const prev = tokens[tokens.length - 1];
      if (prev && Math.abs(tk.s - prev.s) <= 0.03 && tk.w === prev.w) continue;
      tokens.push(tk);
    }
    for (let i = 0; i < tokens.length; i++) {
      const cur = tokens[i];
      const nxt = tokens[i + 1] || null;
      const nat = estimateNaturalSpeakDur(cur.w);
      if (nxt) {
        const gap = nxt.s - cur.s;
        // Token speech ends either right when next token begins, or after natural syllable duration during a pause
        cur.e = round3(Math.max(cur.s + 0.12, gap > 0.05 ? Math.min(nxt.s, cur.s + nat) : cur.s + Math.min(0.28, nat)));
      } else {
        cur.e = round3(Math.min(cur.maxEnd, cur.s + nat));
      }
    }

    // Group tokens into natural spoken Chinese sentences based on:
    // 1) Hard punctuation (`。！？!?`)
    // 2) Acoustic silence pause (`nxt.s - cur.e >= 0.36s`) once clause has >= 3 Hanzi
    // 3) Natural line length cap (`>= 18 Hanzi` at a slight pause `>= 0.16s` or `>= 26 Hanzi`)
    const sentences = [];
    let buf = [];
    let bufCjk = 0;

    const flushBuf = () => {
      if (!buf.length) return;
      let text = '';
      for (const b of buf) text = joinZhText(text, b.w);
      const first = buf[0];
      const last = buf[buf.length - 1];
      if (countCjk(text) >= 1) {
        sentences.push({
          start: first.s,
          end: last.e,
          lastWordEnd: last.e,
          hz: text,
          words: buf.map(b => ({ w: b.w, s: b.s, e: b.e })),
          isAsr: true,
        });
      }
      buf = [];
      bufCjk = 0;
    };

    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      const nxt = tokens[i + 1] || null;
      buf.push(tk);
      bufCjk += countCjk(tk.w);

      const endsWithPunct = HARD_SENTENCE_END_RE.test(tk.w);
      const silenceGap = nxt ? nxt.s - tk.e : 99;
      const totalDur = tk.e - buf[0].s;

      if (
        !nxt ||
        endsWithPunct ||
        (silenceGap >= 0.38 && bufCjk >= 3) ||
        (silenceGap >= 0.22 && bufCjk >= 12) ||
        (tk.hadBreakAfter && bufCjk >= 7 && silenceGap >= 0.10) ||
        bufCjk >= 24 ||
        totalDur >= 7.5
      ) {
        flushBuf();
      }
    }
    flushBuf();
    return normalizeAndMergeChineseSegments(sentences);
  }

  // Manual / Creator-uploaded `json3` subtitles: 1 event = 1 exact YouTube subtitle cue!
  const out = [];
  for (const ev of events) {
    const segs = ev?.segs;
    if (!Array.isArray(segs) || !segs.length) continue;
    const baseMs = Number(ev.tStartMs) || 0;
    const durMs = Number(ev.dDurationMs);
    const startSec = round3(Math.max(0, baseMs / 1000));
    const rawText = segs.map(s => String(s?.utf8 ?? '')).join('');
    const { hz, vi } = extractChineseFromCueLines(rawText);
    if (!hz) continue;

    const endSec = Number.isFinite(durMs) && durMs > 0
      ? round3(startSec + durMs / 1000)
      : round3(startSec + estimateNaturalSpeakDur(hz));

    const words = [];
    const hasWordOffsets = segs.length > 1 && segs.some(s => Number(s?.tOffsetMs) > 0);
    if (hasWordOffsets) {
      for (let k = 0; k < segs.length; k++) {
        const wTxt = cleanSubtitleText(segs[k]?.utf8 || '');
        if (!wTxt) continue;
        const ws = round3(startSec + (Number(segs[k]?.tOffsetMs) || 0) / 1000);
        const nextOff = k + 1 < segs.length && Number(segs[k + 1]?.tOffsetMs) > 0
          ? round3(startSec + Number(segs[k + 1].tOffsetMs) / 1000)
          : endSec;
        const we = round3(Math.max(ws + 0.12, Math.min(endSec, nextOff)));
        words.push({ w: wTxt, s: ws, e: we });
      }
    }

    out.push({
      start: startSec,
      end: Math.max(startSec + 0.35, endSec),
      ...(words.length ? { words, lastWordEnd: words[words.length - 1].e } : {}),
      hz,
      vi,
    });
  }
  return normalizeAndMergeChineseSegments(out);
}

/**
 * Parser for srv3 XML (`<p t=".." d=".."><s t="..">`), TimedText `<text>`, TTML `<p begin="..">`, and WebVTT / SRT
 */
export function parseVttOrXml(raw) {
  const rawStr = String(raw ?? '').trim();
  if (!rawStr) return [];
  if (rawStr.startsWith('{')) {
    try {
      return parseJson3(JSON.parse(rawStr));
    } catch {
      return [];
    }
  }

  const out = [];

  // Format A: YouTube srv3 XML `<p t="1230" d="3400">...<s t="450">word</s>...</p>`
  if (/<p\b[^>]*\bt="\d+"/i.test(rawStr)) {
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let m;
    const srvEvents = [];
    while ((m = pRe.exec(rawStr)) !== null) {
      const attrs = m[1];
      const body = m[2];
      const tm = attrs.match(/\bt="(\d+)"/i);
      if (!tm) continue;
      const dm = attrs.match(/\bd="(\d+)"/i);
      const aAppend = /\ba="1"/i.test(attrs) ? 1 : 0;
      const tStartMs = parseInt(tm[1], 10);
      const dDurationMs = dm ? parseInt(dm[1], 10) : 2800;

      if (/<s\b/i.test(body)) {
        const segs = [];
        const sRe = /<s\b([^>]*)>([\s\S]*?)<\/s>/gi;
        let sm;
        while ((sm = sRe.exec(body)) !== null) {
          const offM = sm[1].match(/\bt="(\d+)"/i);
          segs.push({
            utf8: decodeHtmlEntities(sm[2]),
            tOffsetMs: offM ? parseInt(offM[1], 10) : 0,
          });
        }
        if (segs.length) {
          srvEvents.push({ tStartMs, dDurationMs, aAppend, segs });
          continue;
        }
      }

      const { hz, vi } = extractChineseFromCueLines(body);
      if (hz) {
        srvEvents.push({
          tStartMs,
          dDurationMs,
          aAppend,
          segs: [{ utf8: vi ? `${hz}\n${vi}` : hz, tOffsetMs: 0 }],
        });
      }
    }
    if (srvEvents.length) {
      return parseJson3({ events: srvEvents });
    }
  }

  // Format B: Classic YouTube TimedText `<text start="1.23" dur="2.45">...</text>`
  if (/<text\b/i.test(rawStr)) {
    const tRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let m;
    while ((m = tRe.exec(rawStr)) !== null) {
      const attrs = m[1];
      const body = m[2];
      const sm = attrs.match(/\bstart="([\d.]+)"/i);
      if (!sm) continue;
      const dm = attrs.match(/\bdur="([\d.]+)"/i);
      const start = parseFloat(sm[1]) || 0;
      const dur = dm ? parseFloat(dm[1]) : 2.5;
      const { hz, vi } = extractChineseFromCueLines(body);
      if (hz) {
        out.push({ start, end: start + Math.max(0.35, dur), hz, vi });
      }
    }
    if (out.length) return normalizeAndMergeChineseSegments(out);
  }

  // Format C: TTML `<p begin="00:00:01.200" end="00:00:03.500">...</p>`
  if (/<p\b[^>]*\bbegin="/i.test(rawStr)) {
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = pRe.exec(rawStr)) !== null) {
      const attrs = m[1];
      const body = m[2];
      const bm = attrs.match(/\bbegin="([^"]+)"/i);
      if (!bm) continue;
      const em = attrs.match(/\bend="([^"]+)"/i);
      const dm = attrs.match(/\bdur="([^"]+)"/i);
      const start = parseTimeToSec(bm[1]);
      const end = em
        ? parseTimeToSec(em[1])
        : start + Math.max(0.35, dm ? parseTimeToSec(dm[1]) : 2.5);
      const { hz, vi } = extractChineseFromCueLines(body);
      if (hz) {
        out.push({ start, end: Math.max(start + 0.35, end), hz, vi });
      }
    }
    if (out.length) return normalizeAndMergeChineseSegments(out);
  }

  // Format D: WebVTT / SRT (`00:00:01.000 --> 00:00:03.500`)
  if (rawStr.includes('-->')) {
    const blocks = rawStr.replace(/\r\n/g, '\n').split(/\n\s*\n/);
    const vttWordEvents = [];
    let hasKaraokeTags = false;

    for (const block of blocks) {
      const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
      const arrowIdx = lines.findIndex(l => l.includes('-->'));
      if (arrowIdx === -1) continue;
      const [sRaw, eRaw] = lines[arrowIdx].split('-->');
      const start = parseTimeToSec(sRaw.trim());
      const end = parseTimeToSec(eRaw.trim().split(/\s+/)[0]);
      const bodyRaw = lines.slice(arrowIdx + 1).join('\n');
      if (!bodyRaw) continue;

      // Detect WebVTT rolling karaoke tags like `我<00:00:01.320><c>简单</c>`
      if (/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{2,3}>/.test(bodyRaw)) {
        hasKaraokeTags = true;
        const segs = [];
        const parts = bodyRaw.split(/(<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{2,3}>)/);
        let curOffMs = 0;
        for (const p of parts) {
          if (/^<\d/.test(p)) {
            const tSec = parseTimeToSec(p.slice(1, -1));
            curOffMs = Math.max(0, Math.round((tSec - start) * 1000));
          } else {
            const txt = cleanSubtitleText(p);
            if (txt) segs.push({ utf8: txt, tOffsetMs: curOffMs });
          }
        }
        if (segs.length) {
          vttWordEvents.push({
            tStartMs: Math.round(start * 1000),
            dDurationMs: Math.max(400, Math.round((end - start) * 1000)),
            aAppend: 1,
            segs,
          });
        }
        continue;
      }

      const { hz, vi } = extractChineseFromCueLines(bodyRaw);
      if (hz) {
        out.push({ start, end: Math.max(start + 0.35, end), hz, vi });
      }
    }

    if (hasKaraokeTags && vttWordEvents.length) {
      return parseJson3({ events: vttWordEvents });
    }
    return normalizeAndMergeChineseSegments(out);
  }

  return [];
}

export function trackLang(track) {
  if (!track) return '';
  return String(
    track.languageCode ||
      track.language_code ||
      track.code ||
      track.lang ||
      track.srclang ||
      ''
  ).trim();
}

export function isAutoTrack(track) {
  if (!track) return false;
  if (track.kind === 'asr' || track.autoGenerated === true || track.is_generated === true) return true;
  const label = String(
    track?.name?.simpleText ||
      track?.name?.runs?.[0]?.text ||
      track?.label ||
      ''
  ).toLowerCase();
  return label.includes('auto-generated') || label.includes('tự động') || label.includes('自动生成');
}

const ZH_PRIORITY = ['zh-hans', 'zh-cn', 'zh-sg', 'zh', 'cmn', 'cmn-hans', 'zh-hant', 'zh-tw', 'zh-hk'];

export function pickBestChineseTrack(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  if (!list.length) return null;

  const zhTracks = list.filter(t => {
    const code = trackLang(t).toLowerCase();
    return /^(zh|cmn|yue)(\b|-|_)/.test(code);
  });
  if (!zhTracks.length) return null;

  zhTracks.sort((a, b) => {
    const autoDiff = (isAutoTrack(a) ? 1 : 0) - (isAutoTrack(b) ? 1 : 0);
    if (autoDiff !== 0) return autoDiff;
    const ca = trackLang(a).toLowerCase();
    const cb = trackLang(b).toLowerCase();
    const ia = ZH_PRIORITY.findIndex(p => ca === p || ca.startsWith(p + '-'));
    const ib = ZH_PRIORITY.findIndex(p => cb === p || cb.startsWith(p + '-'));
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  return zhTracks[0];
}

export function pickBestAnyTrack(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  if (!list.length) return null;
  const zh = pickBestChineseTrack(list);
  if (zh) return zh;

  const sorted = [...list].sort((a, b) => {
    const autoDiff = (isAutoTrack(a) ? 1 : 0) - (isAutoTrack(b) ? 1 : 0);
    if (autoDiff !== 0) return autoDiff;
    const ca = trackLang(a).toLowerCase();
    const cb = trackLang(b).toLowerCase();
    const score = c => (c.startsWith('en') ? 0 : c.startsWith('vi') ? 1 : 2);
    return score(ca) - score(cb);
  });
  return sorted[0] || null;
}
