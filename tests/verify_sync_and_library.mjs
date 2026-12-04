import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  isMostlyChinese,
  normalizeAndMergeChineseSegments,
  stripSoundAnnotations,
} from '../lib/transcript_utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function loadPlaybackControllerClass() {
  const code = fs.readFileSync(path.join(ROOT, 'public', 'js', 'playback_controller.js'), 'utf8');
  const sandbox = { globalThis: {}, console, Math, Number, Array, Set, Map, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox.SentencePlaybackController;
}

async function main() {
  // 1. 100% Curated Library Audit
  console.log('\n=== 1. Curated Library 100% Sync & Quality Audit ===');
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'catalog.json'), 'utf8'));
  assert.ok(Array.isArray(catalog) && catalog.length >= 180, `Expected >= 180 videos, got ${catalog.length}`);

  let totalSentences = 0;
  let acousticCuts = 0;
  for (const item of catalog) {
    const tp = path.join(ROOT, 'public', 'data', 'transcripts', `${item.videoId}.json`);
    assert.equal(fs.existsSync(tp), true, `Missing transcript JSON: ${item.videoId}`);
    const sents = JSON.parse(fs.readFileSync(tp, 'utf8'));
    assert.ok(Array.isArray(sents) && sents.length >= 10, `Too few sentences in ${item.videoId}`);
    assert.equal(isMostlyChinese(sents), true, `Not mostly Chinese: ${item.videoId}`);

    for (let i = 0; i < sents.length; i++) {
      const s = sents[i];
      totalSentences++;
      const dur = Math.round((Number(s.end) - Number(s.start)) * 100) / 100;
      const cjk = (String(s.hz || '').match(/[\u4e00-\u9fff]/g) || []).length;
      assert.ok(dur >= 0.65, `Sentence < 0.65s (${dur}s) in ${item.videoId}#${i}: "${s.hz}"`);
      assert.ok(cjk >= 2, `Sentence < 2 Hanzi in ${item.videoId}#${i}: "${s.hz}"`);
      if (i < sents.length - 1) {
        assert.ok(
          Number(s.end) <= Number(sents[i + 1].start),
          `Timestamp overlap in ${item.videoId}#${i}: ${s.end} > ${sents[i + 1].start}`
        );
      }
      if (s.cut !== undefined) {
        acousticCuts++;
        assert.ok(Number(s.cut) >= Number(s.end) - 0.05, `Acoustic cut before speech end in ${item.videoId}#${i}`);
        if (i < sents.length - 1) {
          assert.ok(Number(s.cut) <= Number(sents[i + 1].start) - 0.02, `Acoustic cut bleeds into next sentence in ${item.videoId}#${i}`);
        }
      }
    }
  }
  console.log(`PASS: Audited ${catalog.length} videos (${totalSentences} sentences, ${acousticCuts} acoustic cut points) — 0 <0.65s cues, 0 overlaps, 0 <2-Hanzi stubs`);

  // 2. Smart Chinese Transcript Merger Unit Tests
  console.log('\n=== 2. Smart Chinese Transcript Merger Unit Tests ===');
  assert.equal(stripSoundAnnotations('[音乐] 你好 （笑） ♪'), '你好');
  const merged = normalizeAndMergeChineseSegments([
    { start: 0.0, end: 0.5, hz: '[音乐] 大家' },
    { start: 0.6, end: 1.4, hz: '好，今天' },
    { start: 1.5, end: 2.3, hz: '我们学中文。' },
    { start: 2.1, end: 4.0, hz: '请跟我读！' }, // overlaps previous 2.3 > 2.1
    { start: 5.0, end: 5.4, hz: '好' },        // < 0.65s and < 2 Hanzi orphan
    { start: 5.6, end: 7.2, hz: '开始吧！' },
  ]);
  assert.ok(merged.length >= 2, 'Expected merged output');
  assert.equal(merged[0].hz, '大家 好，今天');
  assert.equal(merged[0].start, 0.0);
  assert.ok(merged[0].end <= 1.5, 'Real subtitle lines must stay separate sentences');
  assert.ok(merged.some(m => m.hz.includes('我们学中文')), 'Full line stays its own sentence');
  for (let i = 0; i < merged.length; i++) {
    assert.ok(merged[i].end - merged[i].start >= 0.65, `Merged cue #${i} >= 0.65s`);
    assert.ok((merged[i].hz.match(/[\u4e00-\u9fff]/g) || []).length >= 2, `Merged cue #${i} >= 2 Hanzi`);
    if (i < merged.length - 1) {
      assert.ok(merged[i].end <= merged[i + 1].start, `No overlap between ${i} and ${i + 1}`);
    }
  }
  console.log('PASS: Smart Chinese Transcript Merger passed all cases');

  // 3. Sentence Playback State Machine Unit Tests (Seek-Guard, playToken, Auto-Loop)
  console.log('\n=== 3. Sentence Playback Controller State Machine Tests ===');
  const {
    STATES,
    computeSmartPlaybackWindow,
    normalizeChineseNumbersForPinyin,
    normalizeChineseNumbersWithMap,
    evaluateRealtimeDictation,
    buildShuffledWordTiles,
    buildFillInBlankSlots,
    createSentencePlaybackController,
  } = loadPlaybackControllerClass();

  // 3a. Chinese Number Normalization for Pinyin
  assert.equal(normalizeChineseNumbersForPinyin('早上7点'), '早上七点');
  assert.equal(normalizeChineseNumbersForPinyin('10点30分'), '十点三十分');
  assert.equal(normalizeChineseNumbersForPinyin('2026年'), '二零二六年');
  assert.equal(normalizeChineseNumbersForPinyin('2个人'), '两个人');
  assert.equal(normalizeChineseNumbersForPinyin('50%'), '百分之五十');
  const numMapRes = normalizeChineseNumbersWithMap('早上7点');
  assert.equal(numMapRes.text, '早上七点');
  assert.equal(JSON.stringify(numMapRes.digitAltsByToken), JSON.stringify([{ hanzi: '七', alt: '7' }]));

  // 3b. Smart Adaptive Tail-Padding
  const winGap = computeSmartPlaybackWindow(
    { start: 36.0, end: 40.0 },
    { start: 42.0, end: 44.0 },
    { start: 30.0, end: 34.0 },
    { userTailPadding: 0.35, syncOffset: 0, playbackRate: 1 }
  );
  assert.ok(winGap.stopAt >= 40.5 && winGap.stopAt < 41.8, `Expected stopAt in [40.5, 41.8), got ${winGap.stopAt}`);

  const winTight = computeSmartPlaybackWindow(
    { start: 36.0, end: 40.0 },
    { start: 40.1, end: 42.0 },
    null,
    { userTailPadding: 0.35, syncOffset: 0, playbackRate: 1 }
  );
  assert.ok(winTight.stopAt <= 40.07, `Expected tight stopAt <= 40.07 to avoid bleeding, got ${winTight.stopAt}`);

  // 3b'. Acoustic cut point (curated library, measured on real audio) wins over heuristics
  const winCut = computeSmartPlaybackWindow(
    { start: 36.63, end: 40.38, cut: 40.6, hz: '我简单整理一下被子和枕头' },
    { start: 42.3, end: 44.5 },
    { start: 30.2, end: 34.16 },
    { userTailPadding: 0.35, syncOffset: 0, playbackRate: 1 }
  );
  assert.ok(Math.abs(winCut.stopAt - 40.6) < 1e-9, `Expected acoustic cut stopAt 40.6, got ${winCut.stopAt}`);
  const winCutNudge = computeSmartPlaybackWindow(
    { start: 36.63, end: 40.38, cut: 40.6 }, { start: 42.3, end: 44.5 }, null,
    { userTailPadding: 0.5, syncOffset: 0, playbackRate: 1 }
  );
  assert.ok(Math.abs(winCutNudge.stopAt - 40.75) < 1e-9, 'Nhịp dừng still nudges acoustic cut');

  // 3c. Real-time Dictation Engine, Word Tiles & Fill-in-the-Blank
  const morningChars = [
    { hanzi: '早', pinyinBase: 'zao', alts: ['zao'] },
    { hanzi: '上', pinyinBase: 'shang', alts: ['shang'] },
    { hanzi: '七', pinyinBase: 'qi', alts: ['qi', '7'] },
    { hanzi: '点', pinyinBase: 'dian', alts: ['dian'] },
  ];
  const rtPart = evaluateRealtimeDictation('zao shang', morningChars);
  assert.equal(rtPart.matchedCount, 2);
  assert.equal(rtPart.isComplete, false);
  const rtFullPy = evaluateRealtimeDictation('zao shang qi dian', morningChars);
  assert.equal(rtFullPy.matchedCount, 4);
  assert.equal(rtFullPy.isComplete, true);
  const rtFullDigit = evaluateRealtimeDictation('zao shang 7 dian', morningChars);
  assert.equal(rtFullDigit.matchedCount, 4);
  assert.equal(rtFullDigit.isComplete, true);
  const rtFullHz = evaluateRealtimeDictation('早上7点', morningChars);
  assert.equal(rtFullHz.matchedCount, 4);
  assert.equal(rtFullHz.isComplete, true);

  const tiles = buildShuffledWordTiles(morningChars, 42);
  assert.ok(tiles.length >= 2);
  assert.equal(tiles.map(t => t.hz).join('').length, 4);

  const blanks = buildFillInBlankSlots(morningChars, 42);
  assert.ok(blanks.size >= 1 && blanks.size < morningChars.length);

  // Test A: Seek-Guard — stale getCurrentTime() = 25.0s for 300ms while seeking to 12.0s
  {
    let fakeNow = 1000;
    let fakeTime = 25.0; // stale time from later sentence!
    let fakePlayerState = 1; // PLAYING
    let pauseCalls = 0;
    const seekCalls = [];
    const timers = new Map();
    let nextTimerId = 1;

    const sents = [
      { start: 0.0, end: 3.0, hz: '第一句' },
      { start: 3.5, end: 8.0, hz: '第二句' },
      { start: 12.0, end: 15.0, hz: '第三句我们要练习' },
      { start: 16.0, end: 19.0, hz: '第四句' },
    ];

    const ctrl = createSentencePlaybackController({
      getSentences: () => sents,
      getSyncOffset: () => 0,
      getTailPadding: () => 0.12,
      getPlaybackRate: () => 1,
      getLoopCurrent: () => false,
      getAutoPauseEnd: () => true,
      isSingleLockMode: () => true,
      isPlayerReady: () => true,
      playerSeekAndPlay: (sec, idx) => seekCalls.push({ sec, idx }),
      playerPause: () => { pauseCalls++; fakePlayerState = 2; },
      getCurrentTime: () => fakeTime,
      getPlayerState: () => fakePlayerState,
      nowFn: () => fakeNow,
      rafFn: (cb) => { const id = nextTimerId++; timers.set(id, cb); return id; },
      cancelRafFn: (id) => timers.delete(id),
      setTimerFn: (cb) => { const id = nextTimerId++; timers.set(id, cb); return id; },
      clearTimerFn: (id) => timers.delete(id),
    });

    ctrl.playSegment(2);
    assert.equal(ctrl.getState(), STATES.SEEKING);
    assert.equal(seekCalls.length, 1);

    // Simulate 300ms where YouTube still reports stale fakeTime = 25.0 (> stopAt = 15.12!)
    for (let t = 0; t < 300; t += 50) {
      fakeNow += 50;
      ctrl._stepForTest();
      assert.equal(pauseCalls, 0, 'SEEK-GUARD must NEVER pause early while getCurrentTime is stale 25.0s');
      assert.equal(ctrl.getState(), STATES.SEEKING);
    }

    // Seek settles at 12.0s
    fakeTime = 12.0;
    fakeNow += 50;
    ctrl._stepForTest();
    assert.equal(ctrl.getState(), STATES.PLAYING_SEGMENT);
    assert.equal(pauseCalls, 0);

    // Advance within segment (playedMs < minPlayMs = 1350ms): even if time jumps, must wait minPlayMs
    fakeNow += 500;
    fakeTime = 14.2;
    ctrl._stepForTest();
    assert.equal(pauseCalls, 0);

    // Advance past minPlayMs (1950ms) and reach adaptive stopAt (15.55s)
    fakeNow += 1600;
    fakeTime = 15.60;
    ctrl._stepForTest();
    assert.equal(pauseCalls, 1, 'Must pause once at stopAt after minPlayMs');
    assert.equal(ctrl.getState(), STATES.PAUSED_AT_END);
  }

  // Test B: Rapid 5x segment switch within 200ms -> only final playToken controls playback
  {
    let fakeNow = 2000;
    let fakeTime = 0;
    let pauseCalls = 0;
    const seekCalls = [];
    const scheduled = [];
    let tid = 1;

    const sents = Array.from({ length: 6 }, (_, i) => ({
      start: i * 5,
      end: i * 5 + 3,
      hz: `第${i}句练习`,
    }));

    const ctrl = createSentencePlaybackController({
      getSentences: () => sents,
      getPlaybackRate: () => 1,
      getLoopCurrent: () => false,
      getAutoPauseEnd: () => true,
      isSingleLockMode: () => true,
      isPlayerReady: () => true,
      playerSeekAndPlay: (sec, idx) => seekCalls.push({ sec, idx }),
      playerPause: () => { pauseCalls++; },
      getCurrentTime: () => fakeTime,
      getPlayerState: () => 1,
      nowFn: () => fakeNow,
      rafFn: (cb) => { const id = tid++; scheduled.push({ id, cb }); return id; },
      cancelRafFn: (id) => {
        const i = scheduled.findIndex(x => x.id === id);
        if (i >= 0) scheduled.splice(i, 1);
      },
      setTimerFn: (cb) => { const id = tid++; scheduled.push({ id, cb }); return id; },
      clearTimerFn: (id) => {
        const i = scheduled.findIndex(x => x.id === id);
        if (i >= 0) scheduled.splice(i, 1);
      },
    });

    for (let i = 0; i < 5; i++) {
      fakeNow += 40;
      ctrl.playSegment(i);
    }
    assert.equal(ctrl.getPlayToken(), 5);
    assert.equal(ctrl.getActiveIdx(), 4);
    assert.equal(scheduled.length, 1, 'Only final playToken RAF should remain scheduled');
    assert.equal(pauseCalls, 0);
  }

  // Test C: Auto-Loop 650ms & Cancel on navigation
  {
    let fakeNow = 5000;
    let fakeTime = 0.0;
    let loopEnabled = true;
    const loopTimers = [];
    let tid = 1;
    const seekCalls = [];

    const sents = [
      { start: 0.0, end: 2.0, hz: '第一句' },
      { start: 3.0, end: 5.0, hz: '第二句' },
    ];

    const ctrl = createSentencePlaybackController({
      getSentences: () => sents,
      getLoopCurrent: () => loopEnabled,
      getAutoPauseEnd: () => true,
      isSingleLockMode: () => true,
      isPlayerReady: () => true,
      playerSeekAndPlay: (sec, idx) => seekCalls.push({ sec, idx }),
      playerPause: () => {},
      getCurrentTime: () => fakeTime,
      getPlayerState: () => 1,
      nowFn: () => fakeNow,
      rafFn: () => tid++,
      cancelRafFn: () => {},
      setTimerFn: (cb, ms) => { const id = tid++; loopTimers.push({ id, cb, ms }); return id; },
      clearTimerFn: (id) => {
        const i = loopTimers.findIndex(x => x.id === id);
        if (i >= 0) loopTimers.splice(i, 1);
      },
    });

    ctrl.playSegment(0);
    fakeNow += 50;
    ctrl._stepForTest(); // SEEKING -> PLAYING_SEGMENT
    fakeNow += 1400;
    fakeTime = 2.60;
    ctrl._stepForTest(); // hits adaptive stopAt (2.55s) -> PAUSED_AT_END + schedules 650ms loop
    assert.equal(ctrl.getState(), STATES.PAUSED_AT_END);
    assert.equal(loopTimers.length, 1);
    assert.equal(loopTimers[0].ms, 650);

    // User switches to segment 1 before 650ms fires -> loop timer must cancel!
    ctrl.playSegment(1);
    assert.equal(loopTimers.length, 0, 'Loop timer must be cancelled immediately when user switches sentence');
  }

  console.log('PASS: Sentence Playback Controller passed Seek-Guard, playToken race, and Auto-Loop tests');
  console.log('\nALL SYNC & LIBRARY VERIFICATION CHECKS PASSED 100%!');
}

main().catch((err) => {
  console.error('\nSYNC VERIFICATION FAILED:', err);
  process.exit(1);
});
