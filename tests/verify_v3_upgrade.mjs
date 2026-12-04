import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  normalizeAndMergeChineseSegments,
  parseJson3,
  parseVttOrXml,
  isMostlyChinese,
} from '../lib/transcript_utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

console.log('--- [1/4] Kiểm thử parseJson3 (YouTube ASR rolling window + Manual cues) ---');
{
  // Simulate YouTube rolling ASR json3 where dDurationMs=5000 overlaps next cue, and words have exact tOffsetMs!
  const mockAsrJson3 = {
    events: [
      {
        tStartMs: 1000,
        dDurationMs: 5200,
        wWinId: 1,
        segs: [
          { utf8: '早上', tOffsetMs: 0 },
          { utf8: '7', tOffsetMs: 360 },
          { utf8: '点', tOffsetMs: 580 },
        ],
      },
      { tStartMs: 2490, dDurationMs: 2710, aAppend: 1, segs: [{ utf8: '\n' }] },
      {
        tStartMs: 2600,
        dDurationMs: 5000,
        wWinId: 1,
        segs: [
          { utf8: '我', tOffsetMs: 0 },
          { utf8: '简单', tOffsetMs: 240 },
          { utf8: '整理', tOffsetMs: 620 },
          { utf8: '一下', tOffsetMs: 980 },
          { utf8: '被子', tOffsetMs: 1380 },
          { utf8: '和', tOffsetMs: 1760 },
          { utf8: '枕头。', tOffsetMs: 1960 },
        ],
      },
    ],
  };

  const parsed = parseJson3(mockAsrJson3);
  assert.equal(parsed.length, 2, 'ASR phải tách chuẩn thành đúng 2 câu độc lập theo khoảng nghỉ âm học & dấu câu');
  assert.equal(parsed[0].hz, '早上7点', 'Câu 1 phải giữ nguyên vẹn chữ số 7 trong 早上7点');
  assert.equal(parsed[1].hz, '我简单整理一下被子和枕头。', 'Câu 2 phải giữ trọn cụm 枕头 ở cuối câu');
  assert.ok(Array.isArray(parsed[1].words) && parsed[1].words.length === 7, 'Phải bảo toàn mảng thời gian từng từ words[]');
  assert.ok(parsed[1].lastWordEnd >= 4.56, 'lastWordEnd phải bao phủ trọn vẹn âm tiết cuối 枕头');
  assert.ok(isMostlyChinese(parsed), 'isMostlyChinese phải đạt chuẩn');
  console.log('   ✔ ASR json3 tách đúng 2 câu, giữ nguyên "早上7点" & "枕头", bảo toàn word timestamps!');
}

{
  // Creator manual cues: contiguous cues (cue1.end === cue2.start) MUST NOT be chopped at spaces or clamped -0.02s!
  const manualJson3 = {
    events: [
      { tStartMs: 5000, dDurationMs: 2400, segs: [{ utf8: '今天天气真不错 我们出去走走吧' }] },
      { tStartMs: 7400, dDurationMs: 2100, segs: [{ utf8: '好的，等我拿一下钥匙！' }] },
    ],
  };
  const manualOut = parseJson3(manualJson3);
  assert.equal(manualOut.length, 2, 'Phụ đề thủ công của YouTube phải khớp 1:1 (không bị tự ý chẻ đôi ở khoảng trắng)');
  assert.equal(manualOut[0].end, 7.4, 'Không được cắt sớm -0.02s khỏi mốc kết thúc 7.40s của phụ đề gốc');
  console.log('   ✔ Phụ đề thủ công YouTube giữ chuẩn 1:1 từng câu, không lệch mốc kết thúc!');
}

console.log('--- [2/4] Kiểm thử parseVttOrXml (srv3 <s t=".."> & WebVTT) ---');
{
  const srv3Xml = `
    <timedtext format="3">
      <body>
        <p t="1200" d="2300"><s t="0">大家</s><s t="420">好，</s><s t="900">欢迎</s><s t="1350">光临！</s></p>
      </body>
    </timedtext>
  `;
  const sents = parseVttOrXml(srv3Xml);
  assert.equal(sents.length, 1);
  assert.equal(sents[0].hz, '大家好，欢迎光临！');
  assert.equal(sents[0].words.length, 4);
  console.log('   ✔ Parser srv3 XML trích xuất thành công thời gian từng từ!');
}

console.log('--- [3/4] Kiểm thử PlaybackController v3.0 (Chống mất từ cuối & Chấm chính tả) ---');
{
  const code = fs.readFileSync(path.join(rootDir, 'public', 'js', 'playback_controller.js'), 'utf8');
  const sandbox = { globalThis: {} };
  sandbox.window = sandbox.globalThis;
  vm.runInNewContext(code, sandbox);
  const SPC = sandbox.globalThis.SentencePlaybackController;
  assert.ok(SPC, 'SentencePlaybackController phải khởi tạo thành công');

  // Verify contiguous cue (`seg.end === nextSeg.start === 10.00s`) gets OS audio buffer compensation (+0.14s)
  // instead of old premature cut (`9.97s - 0.18s = 9.79s`)!
  const seg1 = { start: 7.2, end: 10.0, hz: '我简单整理一下被子和枕头' };
  const seg2 = { start: 10.0, end: 12.5, hz: '然后去厨房做早饭' };
  const win = SPC.computeSmartPlaybackWindow(seg1, seg2, null, {
    syncOffset: 0,
    userTailPadding: 0.35,
    playbackRate: 1,
  });
  assert.ok(win.startAt <= 7.15, `Pre-roll đầu câu phải <= 7.15s để không nuốt âm đầu (thực tế: ${win.startAt})`);
  assert.ok(win.stopAt >= 10.12 && win.stopAt <= 10.16, `Điểm dừng bù trễ loa cho câu liền kề phải đạt ~10.14s (thực tế: ${win.stopAt})`);

  // Verify controller does NOT pause prematurely when rawTime is 9.95s (190ms before stopAt)!
  let pausedCount = 0;
  let mockTime = 7.13;
  let mockNow = 1000;
  const ctrl = SPC.createSentencePlaybackController({
    getSentences: () => [seg1, seg2],
    isPlayerReady: () => true,
    getPlayerState: () => 1,
    getCurrentTime: () => mockTime,
    playerSeekAndPlay: t => { mockTime = t; },
    playerPause: () => { pausedCount++; },
    nowFn: () => mockNow,
    rafFn: () => 1,
    cancelRafFn: () => {},
  });

  ctrl.playSegment(0);
  mockNow = 1050;
  mockTime = 7.20;
  ctrl._stepForTest(); // Confirms PLAYING_SEGMENT
  assert.equal(ctrl.getState(), SPC.STATES.PLAYING_SEGMENT);

  // At rawTime = 9.96s (speaker is still pronouncing "枕头"!), controller MUST NOT pause!
  mockNow = 3800;
  mockTime = 9.96;
  ctrl._stepForTest();
  assert.equal(pausedCount, 0, 'KHÔNG ĐƯỢC ngắt sớm tại 9.96s khi người nói đang phát âm từ cuối "枕头"!');

  // Once rawTime reaches 10.14s (full syllable exited OS audio buffer), controller pauses cleanly!
  mockNow = 3980;
  mockTime = 10.14;
  ctrl._stepForTest();
  assert.equal(pausedCount, 1, 'Phải tự động dừng chính xác sau khi từ cuối câu đã phát trọn vẹn!');

  // Verify "早上7点" number normalization & dictation evaluation (accepts "zaoshang7dian", "zaoshangqidian", "早上7点", "早上七点")
  const norm = SPC.normalizeChineseNumbersWithMap('早上7点');
  assert.equal(norm.text, '早上七点');
  const expectedChars = [
    { hanzi: '早', pinyinBase: 'zao', alts: ['zao'] },
    { hanzi: '上', pinyinBase: 'shang', alts: ['shang'] },
    { hanzi: '七', pinyinBase: 'qi', alts: ['qi', '7'] },
    { hanzi: '点', pinyinBase: 'dian', alts: ['dian'] },
  ];
  for (const input of ['zao shang qi dian', 'zaoshangqidian', 'zaoshang7dian', '早上7点', '早上七点']) {
    const ev = SPC.evaluateRealtimeDictation(input, expectedChars);
    assert.ok(ev.isComplete, `Phải chấm ĐÚNG 100% cho cách gõ: "${input}"`);
  }
  console.log('   ✔ PlaybackController giữ trọn từ cuối câu & chấm chuẩn mọi biến thể "早上7点"!');
}

console.log('--- [4/4] Kiểm thử Phonetic Coach & Mistake Diff ---');
{
  const code = fs.readFileSync(path.join(rootDir, 'public', 'js', 'playback_controller.js'), 'utf8');
  const sandbox = { globalThis: {} };
  vm.runInNewContext(code, sandbox);
  const SPC = sandbox.globalThis.SentencePlaybackController;
  const tips = SPC.detectChinesePhoneticTips('你好，我整理一下被子');
  assert.ok(tips.length >= 2, 'Phải tự động phát hiện biến điệu T3+T3 (你好) và biến điệu 一 (一下)');
  console.log('   ✔ Hệ thống gợi ý biến điệu Shadowing & chấm lỗi chi tiết hoạt động hoàn hảo!');
}

console.log('\n✅ TẤT CẢ BÀI KIỂM THỬ COROPINYIN 3.0 PRO ĐỀU ĐẠT 100%!');
