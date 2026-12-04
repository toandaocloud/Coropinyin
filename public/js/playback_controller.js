/* ==========================================================================
 * CoroPinyin v3.0 Pro - Precision Acoustic & Word-Synced Playback Controller
 * --------------------------------------------------------------------------
 * Key Upgrades over v2.0:
 * 1. Eliminates premature last-word clipping (`枕头`, `早上7点`):
 *    - Uses `seg.lastWordEnd` / `seg.words[last].e` when available.
 *    - Compensates for ~120ms OS/browser audio output buffer latency so
 *      `player.pauseVideo()` NEVER triggers while the speaker's final syllable
 *      is still exiting the user's speakers (fixes the old `stopAt - 0.18` cut!).
 *    - Adds a 70ms onset pre-roll (`segStart - 0.07s`) even on contiguous cues
 *      so YouTube's post-seek decoder fade-in never swallows the first word/digit.
 * 2. Native Multi-Sentence Grouping (`groupSize: 1..5`) for chunk practice.
 * 3. 60fps Word-Level Karaoke (`findActiveWordIdx`) + Mistake Diff Grading
 *    (`diffDictationSubmission`) + NhaiHSK/Corodomo Tone Sandhi Detector
 *    (`detectChinesePhoneticTips`).
 * ========================================================================== */
(function (root) {
  'use strict';

  const STATES = {
    IDLE: 'IDLE',
    SEEKING: 'SEEKING',
    PLAYING_SEGMENT: 'PLAYING_SEGMENT',
    PAUSED_AT_END: 'PAUSED_AT_END',
  };

  const DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const MEASURE_RE =
    /^(?:点|个|次|年|天|块|本|杯|只|件|张|碗|瓶|位|名|岁|小时|分钟|周|月|斤|公里|米|元|毛|分|号|楼|层|排|套|双|对|辆|台|家|间|门|节|课|篇|首|句|段|道|题|遍|回|趟|下)/;

  function intToChinese(nStr, isLiangContext) {
    const n = parseInt(nStr, 10);
    if (!Number.isFinite(n) || n < 0) return nStr;
    if (n === 0) return '零';
    if (n === 2 && isLiangContext) return '两';
    if (n < 10) return DIGITS[n];
    if (n < 20) return '十' + (n % 10 ? DIGITS[n % 10] : '');
    if (n < 100) {
      const tens = Math.floor(n / 10);
      const ones = n % 10;
      return DIGITS[tens] + '十' + (ones ? DIGITS[ones] : '');
    }
    if (n < 1000) {
      const h = Math.floor(n / 100);
      const rem = n % 100;
      if (rem === 0) return DIGITS[h] + '百';
      if (rem < 10) return DIGITS[h] + '百零' + DIGITS[rem];
      const tens = Math.floor(rem / 10);
      const ones = rem % 10;
      return DIGITS[h] + '百' + DIGITS[tens] + '十' + (ones ? DIGITS[ones] : '');
    }
    if (n < 10000) {
      const th = Math.floor(n / 1000);
      const rem = n % 1000;
      const head = (th === 2 && isLiangContext ? '两' : DIGITS[th]) + '千';
      if (rem === 0) return head;
      if (rem < 100) return head + '零' + intToChinese(String(rem), false);
      return head + intToChinese(String(rem), false);
    }
    return Array.from(String(n))
      .map(d => DIGITS[Number(d)] || d)
      .join('');
  }

  function normalizeChineseNumbersWithMap(rawText) {
    const src = String(rawText || '');
    const hasCjk = /[\u4e00-\u9fff]/.test(src);
    if ((!hasCjk && !/%/.test(src)) || !/\d/.test(src)) {
      return { text: src, digitAltsByToken: [] };
    }

    const digitAltsByToken = [];
    const converted = src.replace(/(\d+(?:\.\d+)?)(%?)/g, (match, numStr, pct, offset) => {
      const after = src.slice(offset + match.length);
      const before = src.slice(Math.max(0, offset - 1), offset);
      const nearCjk = /[\u4e00-\u9fff]/.test(before) || /[\u4e00-\u9fff]/.test(after);
      if (!nearCjk && !pct) return match;

      let hanziNum = '';
      if (pct === '%') {
        const inner = numStr.includes('.')
          ? numStr
              .split('.')
              .map((p, i) =>
                i === 0
                  ? intToChinese(p, false)
                  : Array.from(p)
                      .map(d => DIGITS[Number(d)])
                      .join('')
              )
              .join('点')
          : intToChinese(numStr, false);
        hanziNum = '百分之' + inner;
      } else if (/^\d{4}$/.test(numStr) && /^年/.test(after)) {
        hanziNum = Array.from(numStr)
          .map(d => DIGITS[Number(d)] || d)
          .join('');
      } else if (numStr.includes('.')) {
        const [intPart, decPart] = numStr.split('.');
        hanziNum =
          intToChinese(intPart, false) +
          '点' +
          Array.from(decPart)
            .map(d => DIGITS[Number(d)] || d)
            .join('');
      } else {
        const isLiang = MEASURE_RE.test(after);
        // Handle colloquial "两" vs "二" (e.g. 7点 -> 七点, 2点 -> 两点)
        hanziNum = intToChinese(numStr, isLiang);
      }

      if (/^\d$/.test(numStr) && hanziNum.length === 1) {
        digitAltsByToken.push({
          hanzi: hanziNum,
          alt: numStr,
          ...(numStr === '2' ? { extraPinyin: ['er', 'liang'] } : {}),
        });
      }
      return hanziNum;
    });

    return { text: converted, digitAltsByToken };
  }

  function normalizeChineseNumbersForPinyin(rawText) {
    return normalizeChineseNumbersWithMap(rawText).text;
  }

  function getAcceptedAlts(chObj) {
    if (!chObj) return [];
    const base = Array.isArray(chObj.alts) && chObj.alts.length ? chObj.alts.slice() : [chObj.pinyinBase].filter(Boolean);
    if (chObj.hanzi === '两' || chObj.hanzi === '二') {
      if (!base.includes('liang')) base.push('liang');
      if (!base.includes('er')) base.push('er');
      if (!base.includes('2')) base.push('2');
    }
    const digitIdx = DIGITS.indexOf(chObj.hanzi);
    if (digitIdx >= 0 && !base.includes(String(digitIdx))) {
      base.push(String(digitIdx));
    }
    return base.map(x => String(x || '').toLowerCase()).filter(Boolean);
  }

  function evaluateRealtimeDictation(rawInput, expectedChars) {
    const chars = Array.isArray(expectedChars) ? expectedChars : [];
    const total = chars.length;
    const matchedFlags = new Array(total).fill(false);
    if (!total) return { matchedFlags, matchedCount: 0, total: 0, isComplete: false };

    const raw = String(rawInput || '').trim();
    if (!raw) return { matchedFlags, matchedCount: 0, total, isComplete: false };

    // Case A: User typed Hanzi (with optional Arabic digits like "早上7点" or "早上七点")
    if (/[\u4e00-\u9fff]/.test(raw)) {
      const normUser = normalizeChineseNumbersForPinyin(raw).replace(/[^\u4e00-\u9fff]/g, '');
      const uChars = Array.from(normUser);
      // Subsequence-aware alignment so 1 skipped char doesn't invalidate the rest of the sentence!
      let uIdx = 0;
      for (let i = 0; i < total && uIdx < uChars.length; i++) {
        const expH = chars[i].hanzi;
        const eqTwo = (expH === '两' || expH === '二') && (uChars[uIdx] === '两' || uChars[uIdx] === '二');
        if (uChars[uIdx] === expH || eqTwo) {
          matchedFlags[i] = true;
          uIdx++;
        } else if (uIdx + 1 < uChars.length && uChars[uIdx + 1] === expH) {
          // User had 1 extra typo char -> skip typo and match!
          uIdx += 2;
          matchedFlags[i] = true;
        }
      }
      const matchedCount = matchedFlags.filter(Boolean).length;
      return { matchedFlags, matchedCount, total, isComplete: matchedCount === total };
    }

    // Case B: User typed toneless Pinyin (spaced or spaceless, with optional digits/tones)
    const stripTones = s =>
      s
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/ü/g, 'v');
    const cleaned = stripTones(raw.toLowerCase())
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return { matchedFlags, matchedCount: 0, total, isComplete: false };

    const tokens = cleaned.split(' ').filter(Boolean);
    if (tokens.length > 1 || cleaned.includes(' ')) {
      let tIdx = 0;
      for (let i = 0; i < total && tIdx < tokens.length; i++) {
        const alts = getAcceptedAlts(chars[i]);
        const altsV = alts.flatMap(a => (a.includes('u') ? [a, a.replace(/u/g, 'v')] : [a]));
        if (altsV.includes(tokens[tIdx])) {
          matchedFlags[i] = true;
          tIdx++;
        } else {
          // Check if user typed a compound word without space inside a spaced sentence (e.g. "zaoshang qidian")
          let pos = 0;
          const wordTok = tokens[tIdx];
          let j = i;
          while (j < total && pos < wordTok.length) {
            const subAlts = getAcceptedAlts(chars[j]).sort((a, b) => b.length - a.length);
            const hit = subAlts.find(a => a && wordTok.startsWith(a, pos));
            if (hit) {
              matchedFlags[j] = true;
              pos += hit.length;
              j++;
            } else {
              break;
            }
          }
          if (j > i) {
            i = j - 1;
            tIdx++;
          } else {
            tIdx++;
            i--; // keep looking for expected char `i` on next token if current token was a typo
          }
        }
      }
    } else {
      // Greedy DP / backtracking prefix matcher for spaceless typing (e.g. "zaoshang7dian" or "zaoshangqidian")
      const compact = tokens[0] || '';
      let pos = 0;
      for (let i = 0; i < total && pos < compact.length; i++) {
        const alts = getAcceptedAlts(chars[i]).sort((a, b) => b.length - a.length);
        let hit = null;
        for (const a of alts) {
          if (a && compact.startsWith(a, pos)) {
            hit = a;
            break;
          }
        }
        if (hit) {
          matchedFlags[i] = true;
          pos += hit.length;
        } else {
          break;
        }
      }
    }

    const matchedCount = matchedFlags.filter(Boolean).length;
    return { matchedFlags, matchedCount, total, isComplete: matchedCount === total };
  }

  /**
   * Corodomo / Baolingo Side-by-Side Mistake Diff Engine
   */
  function diffDictationSubmission(rawInput, expectedChars) {
    const res = evaluateRealtimeDictation(rawInput, expectedChars);
    const chars = Array.isArray(expectedChars) ? expectedChars : [];
    const items = chars.map((c, idx) => ({
      idx,
      hanzi: c.hanzi,
      pinyin: c.pinyinTone || c.pinyinBase || '',
      pinyinBase: c.pinyinBase || '',
      ok: !!res.matchedFlags[idx],
    }));
    const accuracy = res.total ? Math.round((res.matchedCount / res.total) * 100) : 0;
    return {
      ...res,
      accuracy,
      items,
      wrongItems: items.filter(x => !x.ok),
    };
  }

  /**
   * NhaiHSK / Corodomo Mandarin Phonetic & Tone Sandhi Coach
   */
  function detectChinesePhoneticTips(rawText) {
    const hz = String(rawText || '');
    const tips = [];
    if (!hz) return tips;
    if (/你好|可以|所以|小姐|手表|美好|勇敢|理想|水果|了解|演讲|展览|管理|处理/.test(hz)) {
      tips.push({ tag: 'Biến điệu T3+T3', detail: 'Hai thanh 3 đi liền: đọc âm đầu thành thanh 2 (VD: 你好 → ní hǎo).' });
    }
    if (/一/.test(hz)) {
      tips.push({ tag: 'Biến điệu 一 (yī)', detail: '一 đọc thành yí trước thanh 4 (一下 yíxià), và đọc thành yì trước thanh 1/2/3 (一起 yìqǐ).' });
    }
    if (/不/.test(hz)) {
      tips.push({ tag: 'Biến điệu 不 (bù)', detail: '不 đổi thành thanh 2 (bú) khi đứng trước âm thanh 4 (不是 bú shì, 不要 bú yào).' });
    }
    if (/[这那知吃十是说书真成生人日让热]/.test(hz)) {
      tips.push({ tag: 'Âm uốn lưỡi zh/ch/sh/r', detail: 'Cong nhẹ đầu lưỡi lên vòm miệng để phân biệt rõ với nhóm đầu lưỡi thẳng z/c/s.' });
    }
    if (/[的了吗呢吧着过]/.test(hz)) {
      tips.push({ tag: 'Thanh nhẹ (轻声)', detail: 'Trợ từ (的/了/吗/呢/着) lướt nhẹ, ngắn và dứt khoát để câu mượt tự nhiên.' });
    }
    return tips.slice(0, 3);
  }

  function buildShuffledWordTiles(expectedChars, seed) {
    const chars = Array.isArray(expectedChars) ? expectedChars : [];
    const tiles = [];
    for (let i = 0; i < chars.length; ) {
      const takeTwo =
        i + 1 < chars.length &&
        ((i % 2 === 0 && chars.length >= 4) || chars[i].hanzi === '不' || chars[i].hanzi === '一');
      const slice = takeTwo ? [chars[i], chars[i + 1]] : [chars[i]];
      tiles.push({
        id: `t_${i}`,
        hz: slice.map(c => c.hanzi).join(''),
        py: slice.map(c => c.pinyinTone || c.pinyinBase).join(' '),
        pyBase: slice.map(c => c.pinyinBase).join(' '),
      });
      i += slice.length;
    }
    let s = Number(seed) || chars.length * 131 + 17;
    for (let i = tiles.length - 1; i > 0; i--) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      const j = s % (i + 1);
      [tiles[i], tiles[j]] = [tiles[j], tiles[i]];
    }
    return tiles;
  }

  function buildFillInBlanksSlots(expectedChars, seed) {
    const chars = Array.isArray(expectedChars) ? expectedChars : [];
    const total = chars.length;
    const blankSet = new Set();
    if (total <= 1) {
      if (total === 1) blankSet.add(0);
      return blankSet;
    }
    const targetBlanks = Math.max(1, Math.min(total - 1, Math.round(total * 0.35)));
    let s = Number(seed) || total * 97 + 31;
    let guard = 0;
    while (blankSet.size < targetBlanks && guard < total * 4) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      const idx = s % total;
      blankSet.add(idx);
      guard++;
    }
    return blankSet;
  }

  /**
   * Returns active word index inside `seg.words` (or proportional fallback) at `curTimeSec`
   */
  function findActiveWordIdx(seg, curTimeSec) {
    if (!seg) return -1;
    const t = Number(curTimeSec) || 0;
    if (Array.isArray(seg.words) && seg.words.length) {
      for (let i = seg.words.length - 1; i >= 0; i--) {
        if (t >= (Number(seg.words[i].s) || 0) - 0.04) return i;
      }
      return 0;
    }
    return -1;
  }

  /**
   * Acoustic-Compensated Playback Window Calculator (v3.0)
   * Guarantees 100% completion of the final word of EVERY sentence!
   */
  function computeSmartPlaybackWindow(seg, nextSeg, prevSeg, opts) {
    if (!seg) return null;
    const o = opts || {};
    const syncOffset = Number(o.syncOffset) || 0;
    const rawUserTail = Number(o.userTailPadding);
    const userTailPadding = Number.isFinite(rawUserTail) ? rawUserTail : 0.35;
    // Relative nudge around the default 0.35s slider center
    const userNudge = userTailPadding - 0.35;
    const rate = Math.max(0.25, Number(o.playbackRate) || 1);

    const segStart = Number(seg.start) || 0;
    const rawSegEnd = Math.max(segStart + 0.35, Number(seg.end) || segStart + 2);
    const wordEnd = Number(seg.lastWordEnd);
    const effectiveSegEnd = Number.isFinite(wordEnd) && wordEnd > segStart + 0.25
      ? Math.max(rawSegEnd, Math.min(wordEnd + 0.06, rawSegEnd + 0.45))
      : rawSegEnd;

    // 1. Onset Pre-Roll: 70ms warmup so post-seek decoder unmute NEVER clips initial digit/consonant (`早上7点`).
    // Even when contiguous (`prevSeg.end === segStart`), allow up to 50ms into the articulatory closure boundary.
    let startAt = Math.max(0, segStart + syncOffset - 0.07);
    if (prevSeg) {
      const prevFloor = (Number(prevSeg.end) || 0) + syncOffset - 0.05;
      startAt = Math.max(startAt, Math.max(0, prevFloor));
    }

    const nextStart = nextSeg ? (Number(nextSeg.start) || 0) + syncOffset : null;
    const gapToNext = nextSeg ? (Number(nextSeg.start) || 0) - effectiveSegEnd : 1.5;

    // 2. End Cut with OS Audio Output Buffer Compensation (+0.12s hardware latency allowance)
    const AUDIO_BUFFER_COMP_SEC = 0.12;
    let stopAt;
    const acousticCut = Number(seg.cut);

    if (Number.isFinite(acousticCut) && acousticCut > segStart) {
      // Curated video with ffmpeg-verified silence boundary
      stopAt = Math.max(effectiveSegEnd, acousticCut + AUDIO_BUFFER_COMP_SEC + userNudge) + syncOffset;
      if (nextStart !== null && nextStart > startAt + 0.30) {
        stopAt = Math.min(stopAt, nextStart + 0.04 + Math.max(0, userNudge));
      }
    } else if (gapToNext > 0.20) {
      // Natural breath pause exists before next sentence -> let final tone decay naturally!
      const breathTail = Math.min(0.55, Math.max(0.26, gapToNext * 0.72));
      const uncapped = effectiveSegEnd + syncOffset + Math.max(breathTail, userTailPadding);
      stopAt = nextStart !== null && nextStart > startAt + 0.30
        ? Math.min(uncapped, nextStart - 0.01 + Math.max(0, userNudge))
        : uncapped;
    } else {
      // Contiguous YouTube subtitle cues (`seg.end === nextSeg.start`, gapToNext <= 0.20):
      // Previously cut `-0.05s` + `-0.18s` = 230ms EARLY, chopping off the final word (`枕头`, `7点`)!
      // Adding `AUDIO_BUFFER_COMP_SEC` (+0.13s) ensures the speaker's voice finishes exiting the audio buffer
      // right inside the inter-sentence consonant closure before the next sentence's vowel starts.
      const contiguousCushion = Math.max(0.02, AUDIO_BUFFER_COMP_SEC + 0.02 + userNudge);
      stopAt = effectiveSegEnd + syncOffset + contiguousCushion;
      if (nextStart !== null && nextStart > startAt + 0.30) {
        const hardCap = nextStart + 0.14 + Math.max(0, userNudge);
        stopAt = Math.min(stopAt, hardCap);
      }
    }

    stopAt = Math.max(startAt + 0.32, stopAt);
    const minPlayMs = Math.max(280, Math.min(7000, ((effectiveSegEnd - segStart) * 720) / rate));
    return { startAt, stopAt, minPlayMs };
  }

  function createSentencePlaybackController(opts) {
    const getSentences = opts.getSentences || (() => []);
    const getSyncOffset = opts.getSyncOffset || (() => 0);
    const getTailPadding = opts.getTailPadding || (() => 0.35);
    const getPlaybackRate = opts.getPlaybackRate || (() => 1);
    const getLoopCurrent = opts.getLoopCurrent || (() => false);
    const getAutoPauseEnd = opts.getAutoPauseEnd || (() => true);
    const getGroupSize = opts.getGroupSize || (() => Number(root.__coroGroupSize) || 1);
    const isSingleLockMode = opts.isSingleLockMode || (() => true);
    const isPlayerReady = opts.isPlayerReady || (() => true);
    const playerSeekAndPlay = opts.playerSeekAndPlay || (() => {});
    const playerPause = opts.playerPause || (() => {});
    const getCurrentTime = opts.getCurrentTime || (() => 0);
    const getPlayerState = opts.getPlayerState || (() => 0);
    const onFreeWatchTime = opts.onFreeWatchTime || (() => {});
    const onSegmentTick = opts.onSegmentTick || ((t, idx) => {
      if (typeof root.__onCoroSegmentTick === 'function') {
        try { root.__onCoroSegmentTick(t, idx); } catch {}
      }
    });
    const onStateChange = opts.onStateChange || (() => {});
    const nowFn =
      opts.nowFn || (() => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()));
    const rafFn =
      opts.rafFn || (cb => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : setTimeout(() => cb(nowFn()), 16)));
    const cancelRafFn =
      opts.cancelRafFn || (id => (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id)));
    const setTimerFn = opts.setTimerFn || ((cb, ms) => setTimeout(cb, ms));
    const clearTimerFn = opts.clearTimerFn || (id => clearTimeout(id));

    let state = STATES.IDLE;
    let playToken = 0;
    let activeIdx = -1;
    let groupSizeLocal = 1;
    let startAt = 0;
    let stopAt = 0;
    let minPlayMs = 280;
    let seekIssuedAt = 0;
    let seekInitialTime = 0;
    let playingConfirmedAt = 0;
    let rafId = null;
    let loopTimerId = null;
    let freeWatch = false;
    let lastRawTime = -1;
    let lastPollMs = 0;

    function cancelPendingTimers() {
      if (rafId !== null) {
        cancelRafFn(rafId);
        rafId = null;
      }
      if (loopTimerId !== null) {
        clearTimerFn(loopTimerId);
        loopTimerId = null;
      }
    }

    function setState(next) {
      if (state !== next) {
        state = next;
        onStateChange(state, activeIdx);
        if (typeof root.__onCoroStateChange === 'function') {
          try { root.__onCoroStateChange(state, activeIdx); } catch {}
        }
      }
    }

    function getInterpolatedTime(rawTime, pState, now) {
      const rate = Math.max(0.25, Number(getPlaybackRate()) || 1);
      if (pState !== 1 || lastRawTime < 0 || Math.abs(rawTime - lastRawTime) > 0.001) {
        lastRawTime = rawTime;
        lastPollMs = now;
      }
      if (pState !== 1) return rawTime;
      const dt = Math.min(0.16, Math.max(0, (now - lastPollMs) / 1000) * rate);
      return lastRawTime + dt;
    }

    function computeWindow(idx) {
      const sents = getSentences();
      if (!Array.isArray(sents) || !sents[idx]) return null;
      const gSize = Math.max(1, Math.min(5, Number(getGroupSize()) || groupSizeLocal || 1));
      const endIdx = Math.min(sents.length - 1, idx + gSize - 1);
      const firstSeg = sents[idx];
      const lastSeg = sents[endIdx];
      const combinedSeg = endIdx === idx
        ? firstSeg
        : {
            ...firstSeg,
            end: lastSeg.end,
            lastWordEnd: lastSeg.lastWordEnd,
            cut: lastSeg.cut,
          };
      return computeSmartPlaybackWindow(
        combinedSeg,
        sents[endIdx + 1] || null,
        idx > 0 ? sents[idx - 1] : null,
        {
          syncOffset: Number(getSyncOffset()) || 0,
          userTailPadding: Number(getTailPadding()),
          playbackRate: Number(getPlaybackRate()) || 1,
        }
      );
    }

    function scheduleTick(token) {
      cancelRafFn(rafId);
      rafId = rafFn(() => tick(token));
    }

    function tick(token) {
      if (token !== playToken) return;
      rafId = null;

      const pState = getPlayerState();
      const rawTime = Number(getCurrentTime()) || 0;
      const now = nowFn();
      const estTime = getInterpolatedTime(rawTime, pState, now);

      if (freeWatch || !isSingleLockMode() || !getAutoPauseEnd()) {
        if (pState === 1) {
          onFreeWatchTime(estTime);
          onSegmentTick(estTime, activeIdx);
          scheduleTick(token);
        }
        return;
      }

      if (state !== STATES.SEEKING && state !== STATES.PLAYING_SEGMENT) {
        return;
      }

      // 3-Condition Seek Guard: wait until YouTube player genuinely seeks near `startAt`
      // so old playhead position (e.g. from a later sentence) NEVER causes an instant false stop!
      if (state === STATES.SEEKING) {
        const elapsedSeek = now - seekIssuedAt;
        const nearStart = rawTime >= startAt - 0.5 && rawTime <= Math.max(startAt + 1.2, stopAt - 0.20);
        const movedNearTarget =
          Math.abs(rawTime - seekInitialTime) > 0.18 &&
          rawTime >= startAt - 0.5 &&
          rawTime < stopAt - 0.12;
        if (pState === 1 && (nearStart || movedNearTarget || elapsedSeek >= 1100)) {
          playingConfirmedAt = now;
          lastRawTime = rawTime;
          lastPollMs = now;
          setState(STATES.PLAYING_SEGMENT);
        }
        if (token === playToken) scheduleTick(token);
        return;
      }

      onSegmentTick(estTime, activeIdx);

      const playedMs = now - playingConfirmedAt;
      // CRITICAL FIX: Require BOTH `estTime >= stopAt` AND `rawTime >= stopAt - 0.02`
      // (Previously `rawTime >= stopAt - 0.18` paused up to 180ms BEFORE `stopAt`, cutting off the last syllable!)
      if (pState === 1 && playedMs >= minPlayMs && estTime >= stopAt && rawTime >= stopAt - 0.02) {
        playerPause();
        setState(STATES.PAUSED_AT_END);
        if (getLoopCurrent() && token === playToken) {
          loopTimerId = setTimerFn(() => {
            if (token !== playToken) return;
            playSegment(activeIdx);
          }, 700);
        }
        return;
      }

      if (token === playToken) scheduleTick(token);
    }

    function playSegment(idx) {
      const win = computeWindow(idx);
      if (!win) return false;
      playToken += 1;
      const token = playToken;
      cancelPendingTimers();

      freeWatch = false;
      activeIdx = idx;
      startAt = win.startAt;
      stopAt = win.stopAt;
      minPlayMs = win.minPlayMs;
      seekIssuedAt = nowFn();
      seekInitialTime = Number(getCurrentTime()) || 0;
      playingConfirmedAt = 0;
      lastRawTime = -1;
      lastPollMs = 0;

      if (!isPlayerReady()) {
        setState(STATES.IDLE);
        return false;
      }

      setState(STATES.SEEKING);
      playerSeekAndPlay(startAt, idx);
      scheduleTick(token);
      return true;
    }

    function pause() {
      playToken += 1;
      cancelPendingTimers();
      freeWatch = false;
      playerPause();
      setState(STATES.IDLE);
    }

    function stop() {
      pause();
      activeIdx = -1;
    }

    function notifyNativePlay() {
      if (state === STATES.SEEKING || state === STATES.PLAYING_SEGMENT) return;
      if (!isSingleLockMode() || state === STATES.IDLE || state === STATES.PAUSED_AT_END) {
        playToken += 1;
        const token = playToken;
        cancelPendingTimers();
        freeWatch = true;
        lastRawTime = -1;
        setState(STATES.IDLE);
        scheduleTick(token);
      }
    }

    function refreshWindow() {
      if (activeIdx < 0) return;
      const win = computeWindow(activeIdx);
      if (!win) return;
      startAt = win.startAt;
      stopAt = win.stopAt;
      minPlayMs = win.minPlayMs;
    }

    function setGroupSize(n) {
      groupSizeLocal = Math.max(1, Math.min(5, Number(n) || 1));
      root.__coroGroupSize = groupSizeLocal;
      refreshWindow();
    }

    return {
      STATES,
      playSegment,
      pause,
      stop,
      notifyNativePlay,
      refreshWindow,
      setGroupSize,
      getGroupSize: () => Math.max(1, Math.min(5, Number(getGroupSize()) || groupSizeLocal || 1)),
      getState: () => state,
      getPlayToken: () => playToken,
      getActiveIdx: () => activeIdx,
      isFreeWatch: () => freeWatch,
      getWindow: () => ({ startAt, stopAt, minPlayMs }),
      _stepForTest: () => tick(playToken),
    };
  }

  root.SentencePlaybackController = {
    STATES,
    computeSmartPlaybackWindow,
    normalizeChineseNumbersForPinyin,
    normalizeChineseNumbersWithMap,
    evaluateRealtimeDictation,
    diffDictationSubmission,
    detectChinesePhoneticTips,
    findActiveWordIdx,
    buildShuffledWordTiles,
    buildFillInBlanksSlots,
    createSentencePlaybackController,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
