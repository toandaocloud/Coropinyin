/* CoroPinyin v2.0 — 4-State Sentence Playback Controller + Smart Adaptive Tail + Chinese Number Normalizer */
(function (root) {
  'use strict';

  const STATES = {
    IDLE: 'IDLE',
    SEEKING: 'SEEKING',
    PLAYING_SEGMENT: 'PLAYING_SEGMENT',
    PAUSED_AT_END: 'PAUSED_AT_END',
  };

  const DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const MEASURE_RE = /^(?:点|个|次|年|天|块|本|杯|只|件|张|碗|瓶|位|名|岁|小时|分钟|周|月|斤|公里|米|元|毛|分|号|楼|层|排|套|双|对|辆|台|家|间|门|节|课|篇|首|句|段|道|题|遍|回|趟|下)/;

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
    return Array.from(String(n)).map(d => DIGITS[Number(d)] || d).join('');
  }

  function normalizeChineseNumbersWithMap(rawText) {
    const src = String(rawText || '');
    const hasCjk = /[\u4e00-\u9fff]/.test(src);
    if ((!hasCjk && !/%/.test(src)) || !/\d/.test(src)) {
      return { text: src, digitAltsByToken: [] };
    }

    const digitAltsByToken = [];
    // Process percentages, years, decimals, and integers in Chinese context
    const converted = src.replace(/(\d+(?:\.\d+)?)(%?)/g, (match, numStr, pct, offset) => {
      const after = src.slice(offset + match.length);
      const before = src.slice(Math.max(0, offset - 1), offset);
      const nearCjk = /[\u4e00-\u9fff]/.test(before) || /[\u4e00-\u9fff]/.test(after);
      if (!nearCjk && !pct) return match;

      let hanziNum = '';
      if (pct === '%') {
        const inner = numStr.includes('.')
          ? numStr.split('.').map((p, i) => (i === 0 ? intToChinese(p, false) : Array.from(p).map(d => DIGITS[Number(d)]).join(''))).join('点')
          : intToChinese(numStr, false);
        hanziNum = '百分之' + inner;
      } else if (/^\d{4}$/.test(numStr) && /^年/.test(after)) {
        hanziNum = Array.from(numStr).map(d => DIGITS[Number(d)] || d).join('');
      } else if (numStr.includes('.')) {
        const [intPart, decPart] = numStr.split('.');
        hanziNum = intToChinese(intPart, false) + '点' + Array.from(decPart).map(d => DIGITS[Number(d)] || d).join('');
      } else {
        const isLiang = MEASURE_RE.test(after);
        hanziNum = intToChinese(numStr, isLiang);
      }

      if (/^\d$/.test(numStr) && hanziNum.length === 1) {
        digitAltsByToken.push({ hanzi: hanziNum, alt: numStr });
      }
      return hanziNum;
    });

    return { text: converted, digitAltsByToken };
  }

  function normalizeChineseNumbersForPinyin(rawText) {
    return normalizeChineseNumbersWithMap(rawText).text;
  }

  function evaluateRealtimeDictation(rawInput, expectedChars) {
    const chars = Array.isArray(expectedChars) ? expectedChars : [];
    const total = chars.length;
    const matchedFlags = new Array(total).fill(false);
    if (!total) return { matchedFlags, matchedCount: 0, total: 0, isComplete: false };

    const raw = String(rawInput || '').trim();
    if (!raw) return { matchedFlags, matchedCount: 0, total, isComplete: false };

    // Case A: User typed Hanzi (with optional digits, e.g. "早上7点" or "早上七点")
    if (/[\u4e00-\u9fff]/.test(raw)) {
      const normUser = normalizeChineseNumbersForPinyin(raw).replace(/[^\u4e00-\u9fff]/g, '');
      const uChars = Array.from(normUser);
      for (let i = 0; i < total && i < uChars.length; i++) {
        if (uChars[i] === chars[i].hanzi) {
          matchedFlags[i] = true;
        }
      }
      const matchedCount = matchedFlags.filter(Boolean).length;
      return { matchedFlags, matchedCount, total, isComplete: matchedCount === total };
    }

    // Case B: User typed toneless Pinyin (spaced or spaceless, with optional digits)
    const cleaned = raw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) return { matchedFlags, matchedCount: 0, total, isComplete: false };

    const tokens = cleaned.split(' ').filter(Boolean);
    if (tokens.length > 1 || cleaned.includes(' ')) {
      for (let i = 0; i < total && i < tokens.length; i++) {
        const alts = chars[i].alts || [chars[i].pinyinBase];
        if (alts.includes(tokens[i])) {
          matchedFlags[i] = true;
        }
      }
    } else {
      // Greedy prefix matching for spaceless typing (e.g. "zaoshangqidian" or "zao")
      const compact = tokens[0] || '';
      let pos = 0;
      for (let i = 0; i < total && pos < compact.length; i++) {
        const alts = (chars[i].alts || [chars[i].pinyinBase]).slice().sort((a, b) => b.length - a.length);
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

  function buildShuffledWordTiles(expectedChars, seed) {
    const chars = Array.isArray(expectedChars) ? expectedChars : [];
    const tiles = [];
    for (let i = 0; i < chars.length; ) {
      const takeTwo = (i + 1 < chars.length) && ((i % 2 === 0 && chars.length >= 4) || chars[i].hanzi === '不' || chars[i].hanzi === '一');
      const slice = takeTwo ? [chars[i], chars[i + 1]] : [chars[i]];
      tiles.push({
        id: `t_${i}`,
        hz: slice.map(c => c.hanzi).join(''),
        py: slice.map(c => c.pinyinBase).join(' '),
      });
      i += slice.length;
    }
    let s = Number(seed) || (chars.length * 131 + 17);
    for (let i = tiles.length - 1; i > 0; i--) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      const j = s % (i + 1);
      [tiles[i], tiles[j]] = [tiles[j], tiles[i]];
    }
    return tiles;
  }

  function buildFillInBlankSlots(expectedChars, seed) {
    const chars = Array.isArray(expectedChars) ? expectedChars : [];
    const total = chars.length;
    const blankSet = new Set();
    if (total <= 1) {
      if (total === 1) blankSet.add(0);
      return blankSet;
    }
    const targetBlanks = Math.max(1, Math.min(total - 1, Math.round(total * 0.32)));
    let s = Number(seed) || (total * 97 + 31);
    let guard = 0;
    while (blankSet.size < targetBlanks && guard < total * 4) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      const idx = s % total;
      blankSet.add(idx);
      guard++;
    }
    return blankSet;
  }

  function computeSmartPlaybackWindow(seg, nextSeg, prevSeg, opts) {
    if (!seg) return null;
    const o = opts || {};
    const syncOffset = Number(o.syncOffset) || 0;
    const rawUserTail = Number(o.userTailPadding);
    const userTailPadding = Number.isFinite(rawUserTail) ? rawUserTail : 0.35;
    const rate = Math.max(0.25, Number(o.playbackRate) || 1);

    const segStart = Number(seg.start) || 0;
    const segEnd = Math.max(segStart + 0.35, Number(seg.end) || (segStart + 2));

    let startAt = Math.max(0, segStart + syncOffset - 0.06);
    if (prevSeg) {
      const prevEnd = (Number(prevSeg.end) || 0) + syncOffset;
      startAt = Math.max(startAt, prevEnd);
    }

    const nextStart = nextSeg ? (Number(nextSeg.start) || 0) + syncOffset : null;
    const gapToNext = nextSeg ? ((Number(nextSeg.start) || 0) - segEnd) : 1.5;

    let stopAt;
    const acousticCut = Number(seg.cut);
    if (Number.isFinite(acousticCut) && acousticCut > segStart) {
      // Curated library: cut point measured on the real audio (start of the pause after the last syllable).
      // userTailPadding keeps working as a relative nudge around the default +0.35s.
      stopAt = Math.max(segEnd - 0.05, acousticCut + (userTailPadding - 0.35)) + syncOffset;
      if (nextStart !== null && nextStart > startAt + 0.25) {
        stopAt = Math.min(stopAt, nextStart - 0.03);
      }
    } else if (gapToNext > 0.20) {
      const adaptiveTail = Math.min(0.75, Math.max(0.35, gapToNext * 0.60));
      const effectiveTail = Math.max(adaptiveTail, userTailPadding);
      stopAt = segEnd + syncOffset + effectiveTail;
      if (nextStart !== null && nextStart > startAt + 0.25) {
        stopAt = Math.min(stopAt, nextStart - 0.03);
      }
    } else {
      const tightEnd = segEnd + syncOffset + 0.20;
      stopAt = nextStart !== null && nextStart > startAt + 0.25
        ? Math.max(segEnd + syncOffset, Math.min(tightEnd, nextStart - 0.03))
        : tightEnd;
    }

    stopAt = Math.max(startAt + 0.25, stopAt);
    const minPlayMs = Math.max(280, Math.min(6000, ((segEnd - segStart) * 650) / rate));
    return { startAt, stopAt, minPlayMs };
  }

  function createSentencePlaybackController(opts) {
    const getSentences = opts.getSentences || (() => []);
    const getSyncOffset = opts.getSyncOffset || (() => 0);
    const getTailPadding = opts.getTailPadding || (() => 0.35);
    const getPlaybackRate = opts.getPlaybackRate || (() => 1);
    const getLoopCurrent = opts.getLoopCurrent || (() => false);
    const getAutoPauseEnd = opts.getAutoPauseEnd || (() => true);
    const isSingleLockMode = opts.isSingleLockMode || (() => true);
    const isPlayerReady = opts.isPlayerReady || (() => true);
    const playerSeekAndPlay = opts.playerSeekAndPlay || (() => {});
    const playerPause = opts.playerPause || (() => {});
    const getCurrentTime = opts.getCurrentTime || (() => 0);
    const getPlayerState = opts.getPlayerState || (() => 0);
    const onFreeWatchTime = opts.onFreeWatchTime || (() => {});
    const onStateChange = opts.onStateChange || (() => {});
    const nowFn = opts.nowFn || (() => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()));
    const rafFn = opts.rafFn || ((cb) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : setTimeout(() => cb(nowFn()), 16)));
    const cancelRafFn = opts.cancelRafFn || ((id) => (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id)));
    const setTimerFn = opts.setTimerFn || ((cb, ms) => setTimeout(cb, ms));
    const clearTimerFn = opts.clearTimerFn || ((id) => clearTimeout(id));

    let state = STATES.IDLE;
    let playToken = 0;
    let activeIdx = -1;
    let startAt = 0;
    let stopAt = 0;
    let minPlayMs = 250;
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
      }
    }

    function getInterpolatedTime(rawTime, pState, now) {
      const rate = Math.max(0.25, Number(getPlaybackRate()) || 1);
      if (pState !== 1 || lastRawTime < 0 || Math.abs(rawTime - lastRawTime) > 0.001) {
        lastRawTime = rawTime;
        lastPollMs = now;
      }
      if (pState !== 1) return rawTime;
      const dt = Math.min(0.20, Math.max(0, (now - lastPollMs) / 1000) * rate);
      return lastRawTime + dt;
    }

    function computeWindow(idx) {
      const sents = getSentences();
      return computeSmartPlaybackWindow(sents[idx], sents[idx + 1], idx > 0 ? sents[idx - 1] : null, {
        syncOffset: Number(getSyncOffset()) || 0,
        userTailPadding: Number(getTailPadding()),
        playbackRate: Number(getPlaybackRate()) || 1,
      });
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
          scheduleTick(token);
        }
        return;
      }

      if (state !== STATES.SEEKING && state !== STATES.PLAYING_SEGMENT) {
        return;
      }

      if (state === STATES.SEEKING) {
        const elapsedSeek = now - seekIssuedAt;
        const nearStart = rawTime >= startAt - 0.8 && rawTime <= Math.min(stopAt - 0.25, startAt + 1.5);
        const movedFromOld = Math.abs(rawTime - seekInitialTime) > 0.25 && rawTime >= startAt - 0.8 && rawTime < stopAt - 0.15;
        if (pState === 1 && (nearStart || movedFromOld || elapsedSeek >= 1200)) {
          playingConfirmedAt = now;
          lastRawTime = rawTime;
          lastPollMs = now;
          setState(STATES.PLAYING_SEGMENT);
        }
        if (token === playToken) scheduleTick(token);
        return;
      }

      const playedMs = now - playingConfirmedAt;
      if (pState === 1 && playedMs >= minPlayMs && estTime >= stopAt && rawTime >= stopAt - 0.18) {
        playerPause();
        setState(STATES.PAUSED_AT_END);
        if (getLoopCurrent() && token === playToken) {
          loopTimerId = setTimerFn(() => {
            if (token !== playToken) return;
            playSegment(activeIdx);
          }, 650);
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

    return {
      STATES,
      playSegment,
      pause,
      stop,
      notifyNativePlay,
      refreshWindow,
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
    buildShuffledWordTiles,
    buildFillInBlankSlots,
    createSentencePlaybackController,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
