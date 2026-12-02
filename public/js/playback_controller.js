/* CoroPinyin v1.9 — 4-State Sentence Playback Controller (SEEK-GUARD + playToken + Auto-Loop) */
(function (root) {
  'use strict';

  const STATES = {
    IDLE: 'IDLE',
    SEEKING: 'SEEKING',
    PLAYING_SEGMENT: 'PLAYING_SEGMENT',
    PAUSED_AT_END: 'PAUSED_AT_END',
  };

  function createSentencePlaybackController(opts) {
    const getSentences = opts.getSentences || (() => []);
    const getSyncOffset = opts.getSyncOffset || (() => 0);
    const getTailPadding = opts.getTailPadding || (() => 0.12);
    const getPlaybackRate = opts.getPlaybackRate || (() => 1);
    const getLoopCurrent = opts.getLoopCurrent || (() => false);
    const getAutoPauseEnd = opts.getAutoPauseEnd || (() => true);
    const isSingleLockMode = opts.isSingleLockMode || (() => true);
    const isPlayerReady = opts.isPlayerReady || (() => true);
    const playerSeekAndPlay = opts.playerSeekAndPlay || (() => {});
    const playerPause = opts.playerPause || (() => {});
    const getCurrentTime = opts.getCurrentTime || (() => 0);
    const getPlayerState = opts.getPlayerState || (() => 0); // 1 === YT.PlayerState.PLAYING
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
    let minPlayMs = 220;
    let seekIssuedAt = 0;
    let playingConfirmedAt = 0;
    let rafId = null;
    let loopTimerId = null;
    let freeWatch = false;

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

    function computeWindow(idx) {
      const sents = getSentences();
      const seg = sents[idx];
      if (!seg) return null;
      const syncOffset = Number(getSyncOffset()) || 0;
      const tailPad = Number(getTailPadding());
      const effectiveTail = Number.isFinite(tailPad) ? Math.max(0.02, tailPad) : 0.12;
      const segStart = Number(seg.start) || 0;
      const segEnd = Math.max(segStart + 0.35, Number(seg.end) || (segStart + 2));

      let sAt = Math.max(0, segStart + syncOffset - 0.06);
      if (idx > 0 && sents[idx - 1]) {
        const prevEnd = (Number(sents[idx - 1].end) || 0) + syncOffset;
        sAt = Math.max(sAt, prevEnd);
      }

      let eAt = segEnd + syncOffset + effectiveTail;
      if (sents[idx + 1]) {
        const nextStart = (Number(sents[idx + 1].start) || 0) + syncOffset;
        if (nextStart > sAt + 0.25) {
          eAt = Math.min(eAt, nextStart - 0.03);
        }
      }
      eAt = Math.max(sAt + 0.25, eAt);

      const rate = Math.max(0.25, Number(getPlaybackRate()) || 1);
      const minMs = Math.max(220, ((segEnd - segStart) * 450) / rate);
      return { startAt: sAt, stopAt: eAt, minPlayMs: minMs };
    }

    function scheduleTick(token) {
      cancelRafFn(rafId);
      rafId = rafFn(() => tick(token));
    }

    function tick(token) {
      if (token !== playToken) return;
      rafId = null;

      if (freeWatch || !isSingleLockMode() || !getAutoPauseEnd()) {
        if (getPlayerState() === 1) {
          onFreeWatchTime(getCurrentTime());
          scheduleTick(token);
        }
        return;
      }

      if (state !== STATES.SEEKING && state !== STATES.PLAYING_SEGMENT) {
        return;
      }

      const pState = getPlayerState();
      const curTime = Number(getCurrentTime()) || 0;
      const now = nowFn();

      if (state === STATES.SEEKING) {
        const elapsedSeek = now - seekIssuedAt;
        const inValidWindow = curTime >= startAt - 1.0 && curTime < stopAt - 0.12;
        if (pState === 1 && (inValidWindow || elapsedSeek >= 1200)) {
          playingConfirmedAt = now;
          setState(STATES.PLAYING_SEGMENT);
        }
        if (token === playToken) scheduleTick(token);
        return;
      }

      // state === STATES.PLAYING_SEGMENT
      const playedMs = now - playingConfirmedAt;
      if (pState === 1 && playedMs >= minPlayMs && curTime >= stopAt) {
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
      playingConfirmedAt = 0;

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
      // Called when user manually clicks Play on the YouTube iframe directly
      if (state === STATES.SEEKING || state === STATES.PLAYING_SEGMENT) return;
      if (!isSingleLockMode() || state === STATES.IDLE || state === STATES.PAUSED_AT_END) {
        playToken += 1;
        const token = playToken;
        cancelPendingTimers();
        freeWatch = true;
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
      // Exposed for deterministic unit testing
      _stepForTest: () => tick(playToken),
    };
  }

  root.SentencePlaybackController = {
    STATES,
    createSentencePlaybackController,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
