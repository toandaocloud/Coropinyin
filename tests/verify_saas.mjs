import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  LIFETIME_EXPIRES_ISO,
  PLANS,
  buildVietQrUrl,
  calculateNewExpiry,
  extractOrderCodeFromText,
  getBankConfig,
} from '../lib/plans.js';
import { resetMemoryQuotaCache } from '../lib/quota.js';
import { buildServiceHeaders, setMockDb } from '../lib/supabase.js';
import {
  extractEmbeddedChineseSegments,
  isMostlyChinese,
  normalizeSentences,
  parseTimeToSec,
  parseVttOrXml,
  pickBestAnyTrack,
} from '../lib/transcript_utils.js';
import { CURATED_VIDEO_IDS } from '../lib/curated_ids.js';

import aiProxyHandler from '../api/ai-proxy.js';
import configHandler from '../api/config.js';
import licenseHandler from '../api/license.js';
import orderCreateHandler from '../api/orders/create.js';
import orderStatusHandler from '../api/orders/status.js';
import paymentWebhookHandler, { parseIncomingAmountFromText } from '../api/payment-webhook.js';
import quotaHandler from '../api/quota.js';
import youtubeExtractHandler, { clearTranscriptMemoryCache } from '../api/youtube_extract.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function walkJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function createMockReq({ method = 'GET', headers = {}, query = {}, body = undefined, ip = '203.0.113.10' } = {}) {
  const normHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    normHeaders[k.toLowerCase()] = v;
  }
  return {
    method,
    headers: normHeaders,
    query,
    body,
    socket: { remoteAddress: ip },
  };
}

function createMockRes() {
  const out = {
    statusCode: 200,
    headers: {},
    body: null,
  };
  const res = {
    setHeader(k, v) {
      out.headers[String(k).toLowerCase()] = v;
    },
    status(code) {
      out.statusCode = code;
      return res;
    },
    json(payload) {
      out.body = payload;
      return res;
    },
  };
  return { res, out };
}

function runSection(name, fn) {
  console.log(`\n=== ${name} ===`);
  return fn();
}

async function main() {
  // -------------------------------------------------------------------------
  // 1. Syntax checks, Vercel Hobby limit & Python backend check
  // -------------------------------------------------------------------------
  await runSection('1. Syntax checks & Vercel Hobby limit', async () => {
    const apiFiles = walkJs(path.join(ROOT, 'api'));
    const libFiles = walkJs(path.join(ROOT, 'lib'));
    assert.ok(apiFiles.length <= 12, `Vercel Hobby max 12 functions, got ${apiFiles.length}`);
    console.log(`PASS: api/ function count = ${apiFiles.length} (<= 12)`);

    for (const f of [...apiFiles, ...libFiles]) {
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    }
    console.log(`PASS: node --check passed for all ${apiFiles.length + libFiles.length} JS modules`);

    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const scriptMatches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)];
    let inlineChecked = 0;
    for (const m of scriptMatches) {
      const openTag = m[0].slice(0, m[0].indexOf('>') + 1);
      if (/\bsrc\s*=/.test(openTag)) continue;
      new vm.Script(m[1], { filename: `public/index.html#script-${inlineChecked}` });
      inlineChecked++;
    }
    assert.ok(inlineChecked >= 1, 'Expected at least 1 inline <script> in public/index.html');
    console.log(`PASS: public/index.html inline <script> syntax OK (${inlineChecked} block)`);

    execFileSync('python', ['-m', 'py_compile', path.join(ROOT, 'transcript-backend', 'app.py')], { stdio: 'pipe' });
    console.log('PASS: python -m py_compile transcript-backend/app.py OK');
  });

  // -------------------------------------------------------------------------
  // 2. Unit tests: transcript utils & plan helpers
  // -------------------------------------------------------------------------
  await runSection('2. Unit tests (lib/transcript_utils.js & lib/plans.js)', async () => {
    assert.equal(isMostlyChinese([{ start: 0, end: 3, hz: 'Hallo Welt, das ist ein deutsches Video' }]), false);
    assert.equal(isMostlyChinese([{ start: 0, end: 3, hz: 'This is mostly English text 好' }]), false);
    assert.equal(isMostlyChinese([{ start: 0, end: 3, hz: '大家好，欢迎来到我的频道！' }]), true);

    const norm = normalizeSentences([
      { start: 1.234, end: 3.456, hz: '你好' },
      { start: 3.5, end: 6.789, hz: '大家好' },
    ]);
    assert.equal(norm.length, 2);
    assert.equal(norm[0].start, 1.23);
    assert.equal(norm[0].end, 3.46);
    assert.equal(norm[1].end, 6.79);

    const splitNorm = normalizeSentences([
      { start: 25.8, end: 31.7, hz: '我叫佳佳 我是中国人' },
      { start: 32.0, end: 36.0, hz: '你好！你叫什么名字？' },
    ]);
    assert.equal(splitNorm.length, 4);
    assert.deepEqual(splitNorm.map(x => x.hz), ['我叫佳佳', '我是中国人', '你好！', '你叫什么名字？']);
    for (let i = 0; i < splitNorm.length - 1; i++) {
      assert.ok(splitNorm[i].end < splitNorm[i + 1].start, `Expected monotonic gap between ${i} and ${i + 1}`);
    }

    assert.equal(parseTimeToSec('01:02:03.500'), 3723.5);
    assert.equal(parseTimeToSec('02:15.25'), 135.25);
    assert.equal(parseTimeToSec('12.5s'), 12.5);

    const ttmlSample = `<?xml version="1.0" encoding="utf-8" ?><tt xmlns="http://www.w3.org/ns/ttml"><body><div>
      <p begin="00:00:22.133" end="00:00:25.566" style="s2">Guten Morgen!<br/>Wie geht es?</p>
      <p begin="00:00:26.000" dur="3.25s">Alles gut</p>
    </div></body></tt>`;
    const ttmlParsed = parseVttOrXml(ttmlSample);
    assert.equal(ttmlParsed.length, 2);
    assert.equal(ttmlParsed[0].start, 22.13);
    assert.equal(ttmlParsed[0].end, 25.57);
    assert.equal(ttmlParsed[0].hz, 'Guten Morgen! Wie geht es?');
    assert.equal(ttmlParsed[1].start, 26);
    assert.equal(ttmlParsed[1].end, 29.25);

    const srv3Sample = `<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><body>
      <p t="2100" d="3400"><s>大家好</s><s>！</s></p>
      <p t="5600" d="2500">欢迎来到<br/>这里</p>
    </body></timedtext>`;
    const srv3Parsed = parseVttOrXml(srv3Sample);
    assert.equal(srv3Parsed.length, 2);
    assert.equal(srv3Parsed[0].start, 2.1);
    assert.equal(srv3Parsed[0].end, 5.5);
    assert.equal(srv3Parsed[0].hz, '大家好！');
    assert.equal(srv3Parsed[1].hz, '欢迎来到 这里');

    // Trilingual cue unpacking (V1inpdn0Vco format: Pinyin + Hanzi + English) & manual track preference
    const bestTrack = pickBestAnyTrack([
      { languageCode: 'ar', label: 'Arabic (auto-generated)' },
      { languageCode: 'en', label: 'English' },
      { languageCode: 'fr', kind: 'asr', label: 'French (auto-generated)' },
    ]);
    assert.equal(bestTrack?.languageCode, 'en', 'pickBestAnyTrack must prefer manual English over Arabic ASR');

    const trilingualVtt = [
      'WEBVTT',
      '',
      '00:00:07.400 --> 00:00:09.966',
      'Nǐ hǎo, wǒ jiào Shuò',
      '你好，我叫硕',
      'Hello, my name is Shuo',
      '',
      '00:00:10.333 --> 00:00:13.100',
      'Wǒ shì zhōngguó rén',
      '我是中国人',
      'I am Chinese',
    ].join('\n');
    const triParsed = normalizeSentences(parseVttOrXml(trilingualVtt));
    assert.equal(triParsed.length, 2);
    assert.equal(triParsed[0].hz, '你好，我叫硕');
    assert.equal(triParsed[1].hz, '我是中国人');
    assert.equal(isMostlyChinese(triParsed), true);

    const mixedSingleLine = extractEmbeddedChineseSegments([
      { start: 1, end: 4, hz: 'Nǐ hǎo 你好，我叫硕 Hello my name is Shuo' },
      { start: 4.5, end: 7, hz: 'Wǒ xǐhuan 我喜欢喝茶 I like drinking tea' },
    ]);
    assert.equal(isMostlyChinese(normalizeSentences(mixedSingleLine)), true);

    // normalizeSentences must preserve vi translation
    const viPreserved = normalizeSentences([
      { start: 0, end: 2.5, hz: '你好', vi: 'Xin chào' },
    ]);
    assert.equal(viPreserved[0].vi, 'Xin chào');

    assert.equal(extractOrderCodeFromText('CHUYEN KHOAN CORO7K9M2A NGAY'), 'CORO7K9M2A');
    assert.equal(extractOrderCodeFromText('ck coroabc123 nhanh'), 'COROABC123');
    assert.equal(extractOrderCodeFromText('random text without code'), null);

    const now = new Date('2026-06-01T00:00:00.000Z');
    const expM30 = calculateNewExpiry(null, 'M30', now);
    assert.equal(Math.round((new Date(expM30) - now) / 86400000), 30);

    const stacked = calculateNewExpiry(expM30, 'Y365', now);
    assert.equal(Math.round((new Date(stacked) - now) / 86400000), 395);

    assert.equal(calculateNewExpiry(expM30, 'LIFE', now), LIFETIME_EXPIRES_ISO);

    const qr = buildVietQrUrl({
      bankId: 'MB',
      bankAccountNo: '0123456789',
      bankAccountName: 'NGUYEN VAN A',
      amount: 250000,
      orderCode: 'CORO7K9M2A',
    });
    assert.ok(qr.startsWith('https://img.vietqr.io/image/MB-0123456789-compact2.png?'));
    assert.ok(qr.includes('amount=250000'));
    assert.ok(qr.includes('addInfo=CORO7K9M2A'));

    // Default Timo BVBank configuration when BANK_* env vars are unset
    const savedBankEnv = {
      BANK_ID: process.env.BANK_ID,
      BANK_ACCOUNT_NO: process.env.BANK_ACCOUNT_NO,
      BANK_ACCOUNT_NAME: process.env.BANK_ACCOUNT_NAME,
      BANK_DISPLAY_NAME: process.env.BANK_DISPLAY_NAME,
    };
    delete process.env.BANK_ID;
    delete process.env.BANK_ACCOUNT_NO;
    delete process.env.BANK_ACCOUNT_NAME;
    delete process.env.BANK_DISPLAY_NAME;
    try {
      const bank = getBankConfig();
      assert.equal(bank.bankId, '963388');
      assert.equal(bank.bankAccountNo, '9021524171473');
      assert.equal(bank.bankAccountName, 'DAO VAN TOAN');
      for (const p of Object.values(PLANS)) {
        const planQr = buildVietQrUrl({ ...bank, amount: p.amount, orderCode: `CORO${p.code.padEnd(6, 'X').slice(0, 6)}` });
        assert.ok(planQr.startsWith('https://img.vietqr.io/image/963388-9021524171473-compact2.png?'));
        assert.ok(planQr.includes(`amount=${p.amount}`));
        assert.ok(planQr.includes('accountName=DAO+VAN+TOAN') || planQr.includes('accountName=DAO%20VAN%20TOAN'));
      }
    } finally {
      for (const [k, v] of Object.entries(savedBankEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // Supabase sb_secret_ vs legacy JWT header checks
    const sbSecretHdrs = buildServiceHeaders('sb_secret_test_abc123');
    assert.equal(sbSecretHdrs.apikey, 'sb_secret_test_abc123');
    assert.equal('Authorization' in sbSecretHdrs, false, 'sb_secret_ keys must NOT be sent in Authorization Bearer');
    const legacyJwtHdrs = buildServiceHeaders('eyJhbGci.eyJyb2xl.sig');
    assert.equal(legacyJwtHdrs.apikey, 'eyJhbGci.eyJyb2xl.sig');
    assert.equal(legacyJwtHdrs.Authorization, 'Bearer eyJhbGci.eyJyb2xl.sig');

    // Timo VN/EN notification & email amount parser
    assert.equal(
      parseIncomingAmountFromText('Tài khoản 9021524171473 vừa tăng 30,000 VND lúc 22/11/2026. Nội dung: CORO7K9M2A. Số dư: 1,530,000 VND'),
      30000
    );
    assert.equal(
      parseIncomingAmountFromText('Timo Digital Bank +250.000 VNĐ • Nội dung: CORO88AABB'),
      250000
    );
    assert.equal(
      parseIncomingAmountFromText('Your Timo Spend Account increased by 500,000 VND on 22-11-2026. Description: COROABC123'),
      500000
    );
    assert.equal(
      parseIncomingAmountFromText('Tài khoản 9021524171473 vừa giảm 30,000 VND lúc 22/11/2026. Nội dung: CORO7K9M2A'),
      0
    );
    assert.equal(
      parseIncomingAmountFromText('Giao dịch -250,000 VND từ tài khoản 9021524171473 CORO7K9M2A'),
      0
    );
    assert.equal(
      parseIncomingAmountFromText('Thông báo tài khoản 9021524171473 ngày 22/11/2026'),
      0
    );

    console.log('PASS: all unit assertions passed');
  });

  // -------------------------------------------------------------------------
  // 3. End-to-End Integration tests (setMockDb + mocked fetch)
  // -------------------------------------------------------------------------
  await runSection('3. E2E API Integration tests (Quota, Cache, VietQR Webhook, AI Proxy, License)', async () => {
    const prevEnv = { ...process.env };
    const origFetch = globalThis.fetch;

    const usersByToken = {
      'token-free-1': { id: 'user-free-1', email: 'free1@example.com', user_metadata: { full_name: 'Free User 1' } },
      'token-free-2': { id: 'user-free-2', email: 'free2@example.com', user_metadata: { full_name: 'Free User 2' } },
    };
    const db = {
      profiles: new Map(),
      transcripts: new Map(),
      orders: new Map(),
      guestUsage: new Map(),
    };
    let upstreamExtractCalls = 0;

    try {
      process.env.SUPABASE_URL = 'https://example.supabase.co';
      process.env.SUPABASE_ANON_KEY = 'test-anon-key';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
      process.env.CUSTOM_TRANSCRIPT_BACKEND_URL = 'https://mock-transcript.local';
      process.env.BANK_ID = 'MB';
      process.env.BANK_ACCOUNT_NO = '0123456789';
      process.env.BANK_ACCOUNT_NAME = 'COROPINYIN TEST';
      process.env.WEBHOOK_SECRET = 'test-webhook-secret-999';
      process.env.FREELLMAPI_KEY = 'test-freellm-key-123';
      process.env.ADMIN_SECRET = 'test-admin-secret-777';

      clearTranscriptMemoryCache();
      resetMemoryQuotaCache();

      setMockDb({
        async verifyUserJwt(token) {
          return usersByToken[token] || null;
        },
        async getProfile(userId) {
          return db.profiles.get(userId) || null;
        },
        async ensureProfile(user) {
          if (!db.profiles.has(user.id)) {
            db.profiles.set(user.id, {
              id: user.id,
              email: user.email,
              full_name: user.user_metadata?.full_name || '',
              plan: 'free',
              premium_expires_at: null,
              daily_video_count: 0,
              daily_reset_date: null,
              daily_video_ids: [],
            });
          }
          return db.profiles.get(user.id);
        },
        async updateProfile(userId, patch) {
          const cur = db.profiles.get(userId) || { id: userId };
          const next = { ...cur, ...patch, updated_at: new Date().toISOString() };
          db.profiles.set(userId, next);
          return next;
        },
        async getCachedTranscript(videoId) {
          const hit = db.transcripts.get(videoId);
          return hit ? { ...hit, source: 'supabase-cache' } : null;
        },
        async saveCachedTranscript({ videoId, title, lang, sentences, source }) {
          db.transcripts.set(videoId, { videoId, title, lang, sentences, source });
        },
        async createOrder(orderRow) {
          const row = { ...orderRow, id: `ord_${db.orders.size + 1}`, created_at: new Date().toISOString() };
          db.orders.set(row.order_code, row);
          return row;
        },
        async getOrderByCode(orderCode) {
          return db.orders.get(orderCode) || null;
        },
        async markOrderPaidIfPending(orderId, { gatewayTxId, paidAmount, paidAt }) {
          for (const [code, row] of db.orders.entries()) {
            if (row.id === orderId && row.status === 'pending') {
              const updated = { ...row, status: 'paid', gateway_tx_id: gatewayTxId, paid_amount: paidAmount, paid_at: paidAt };
              db.orders.set(code, updated);
              return updated;
            }
          }
          return null;
        },
        async getGuestUsage(keys, resetDate) {
          return keys.map(k => db.guestUsage.get(`${k}:${resetDate}`)).filter(Boolean);
        },
        async upsertGuestUsage(key, resetDate, videoIds) {
          db.guestUsage.set(`${key}:${resetDate}`, { guest_key: key, reset_date: resetDate, video_ids: videoIds, video_count: videoIds.length });
        },
      });

      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith('https://mock-transcript.local/extract')) {
          upstreamExtractCalls++;
          const vid = new URL(u).searchParams.get('videoId');
          return new Response(JSON.stringify({
            title: `Video ${vid}`,
            lang: 'zh-Hans',
            sentences: [
              { start: 0.12, end: 2.34, hz: '大家好欢迎来到中文课堂' },
              { start: 2.45, end: 5.67, hz: '今天我们学习声调和拼音' },
            ],
            source: 'mock-render-backend',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u === 'https://api.freellmapi.com/v1/chat/completions') {
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'Giải thích ngữ pháp mẫu từ FreeLLMAPI.' } }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent') {
          const hdrs = new Headers(init?.headers || {});
          assert.ok(hdrs.get('x-goog-api-key'), 'Expected x-goog-api-key header on Gemini call');
          assert.equal(u.includes('key='), false, 'Gemini API key must never be sent in query string');
          return new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Giải thích ngữ pháp mẫu từ Gemini Pro.' }] } }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`Unexpected external fetch during test: ${u}`);
      };

      // Config endpoint does not expose backend secrets
      {
        const { res, out } = createMockRes();
        await configHandler(createMockReq(), res);
        assert.equal(out.statusCode, 200);
        assert.equal(out.body.supabaseUrl, 'https://example.supabase.co');
        assert.equal(out.body.supabaseAnonKey, 'test-anon-key');
        assert.equal(out.body.serviceRoleKey, undefined);
        assert.equal(out.body.webhookSecret, undefined);
      }

      // Flow 1: Free user opens 3 videos, repeated video uses Supabase Cache + does not count twice, #4 returns 403 QUOTA_EXCEEDED
      const authFree1 = { authorization: 'Bearer token-free-1' };
      {
        const { res, out } = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'VIDTEST0001' }, headers: authFree1 }), res);
        assert.equal(out.statusCode, 200);
        assert.equal(out.body.quota.used, 1);
        assert.equal(upstreamExtractCalls, 1);

        // Clear L1 memory cache so next request proves Supabase Shared Cache hit
        clearTranscriptMemoryCache();
        const rRepeat = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'VIDTEST0001' }, headers: authFree1 }), rRepeat.res);
        assert.equal(rRepeat.out.statusCode, 200);
        assert.equal(rRepeat.out.body.source, 'supabase-cache');
        assert.equal(upstreamExtractCalls, 1, 'Repeated video must serve from cache without hitting upstream');
        assert.equal(rRepeat.out.body.quota.used, 1, 'Repeated video today must not consume quota');

        const r2 = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'VIDTEST0002' }, headers: authFree1 }), r2.res);
        assert.equal(r2.out.statusCode, 200);
        assert.equal(r2.out.body.quota.used, 2);

        const r3 = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'VIDTEST0003' }, headers: authFree1 }), r3.res);
        assert.equal(r3.out.statusCode, 200);
        assert.equal(r3.out.body.quota.used, 3);
        assert.equal(r3.out.body.quota.isLocked, true);

        // Re-opening VIDTEST0001 even at 3/3 still allowed
        const rReopen1 = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'VIDTEST0001' }, headers: authFree1 }), rReopen1.res);
        assert.equal(rReopen1.out.statusCode, 200);

        // 4th new video -> 403 QUOTA_EXCEEDED
        const r4 = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'VIDTEST0004' }, headers: authFree1 }), r4.res);
        assert.equal(r4.out.statusCode, 403);
        assert.equal(r4.out.body.code, 'QUOTA_EXCEEDED');
        assert.equal(r4.out.body.quota.used, 3);
        assert.equal(r4.out.body.quota.isLocked, true);

        // /api/quota reflects lock
        const rq = createMockRes();
        await quotaHandler(createMockReq({ headers: authFree1 }), rq.res);
        assert.equal(rq.out.statusCode, 200);
        assert.equal(rq.out.body.isLocked, true);
        assert.equal(rq.out.body.used, 3);
        assert.equal(rq.out.body.remaining, 0);

        // mode=check & mode=commit_client preserve quota & shared Supabase cache
        const chkBlocked = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'VIDTEST0004', mode: 'check' }, headers: authFree1 }), chkBlocked.res);
        assert.equal(chkBlocked.out.statusCode, 403);
        assert.equal(chkBlocked.out.body.code, 'QUOTA_EXCEEDED');

        const chkCached = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'VIDTEST0001', mode: 'check' }, headers: authFree1 }), chkCached.res);
        assert.equal(chkCached.out.statusCode, 200);
        assert.equal(chkCached.out.body.cached, true);
        assert.equal(chkCached.out.body.sentences.length, 2);

        const commitNew = createMockRes();
        await youtubeExtractHandler(createMockReq({
          method: 'POST',
          headers: { 'x-guest-token': 'cg_commit_test_guest_999' },
          ip: '198.51.100.88',
          body: {
            videoId: 'COMMITVID01',
            mode: 'commit_client',
            title: 'Commit Client Test',
            lang: 'zh-Hans',
            sentences: [
              { start: 0.5, end: 2.5, hz: '你好，欢迎来到中文课堂！' },
              { start: 2.6, end: 5.0, hz: '今天我们学习声调。' },
            ],
            source: 'browser-invidious-zh',
          },
        }), commitNew.res);
        assert.equal(commitNew.out.statusCode, 200);
        assert.equal(commitNew.out.body.cached, true);
        assert.equal(commitNew.out.body.quota.used, 1);

        clearTranscriptMemoryCache();
        const chkCommitted = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'COMMITVID01', mode: 'check' }, headers: { 'x-guest-token': 'cg_commit_test_guest_999' }, ip: '198.51.100.88' }), chkCommitted.res);
        assert.equal(chkCommitted.out.statusCode, 200);
        assert.equal(chkCommitted.out.body.cached, true);
        assert.equal(chkCommitted.out.body.sentences.length, 2);
      }

      // Guest quota isolation check (by IP/token)
      {
        const guestHdr = { 'x-guest-token': 'cg_guest_test_token_123' };
        for (const vid of ['GVIDTEST001', 'GVIDTEST002', 'GVIDTEST003']) {
          const rg = createMockRes();
          await youtubeExtractHandler(createMockReq({ query: { v: vid }, headers: guestHdr, ip: '198.51.100.22' }), rg.res);
          assert.equal(rg.out.statusCode, 200);
        }
        const rg4 = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'GVIDTEST004' }, headers: guestHdr, ip: '198.51.100.22' }), rg4.res);
        assert.equal(rg4.out.statusCode, 403);
        assert.equal(rg4.out.body.code, 'QUOTA_EXCEEDED');
      }

      // Flow 2: Create dynamic VietQR order
      let y365Code = '';
      {
        const unauth = createMockRes();
        await orderCreateHandler(createMockReq({ method: 'POST', body: { planCode: 'Y365' } }), unauth.res);
        assert.equal(unauth.out.statusCode, 401);

        const oc = createMockRes();
        await orderCreateHandler(createMockReq({ method: 'POST', headers: authFree1, body: { planCode: 'Y365' } }), oc.res);
        assert.equal(oc.out.statusCode, 200);
        assert.match(oc.out.body.orderCode, /^CORO[A-Z0-9]{6}$/);
        assert.equal(oc.out.body.amount, 250000);
        assert.equal(oc.out.body.durationDays, 365);
        assert.equal(oc.out.body.status, 'pending');
        assert.ok(oc.out.body.qrUrl.includes('amount=250000'));
        assert.ok(oc.out.body.qrUrl.includes(`addInfo=${oc.out.body.orderCode}`));
        y365Code = oc.out.body.orderCode;
      }

      // Flow 3: Payment webhook (bad secret -> 401, SePay -> upgrades, duplicate replay -> idempotent, Casso -> extends)
      let expAfterY365 = '';
      {
        const badSec = createMockRes();
        await paymentWebhookHandler(createMockReq({
          method: 'POST',
          headers: { authorization: 'Apikey wrong-secret' },
          body: { id: 1, transferType: 'in', transferAmount: 250000, content: y365Code },
        }), badSec.res);
        assert.equal(badSec.out.statusCode, 401);

        const okSepay = createMockRes();
        await paymentWebhookHandler(createMockReq({
          method: 'POST',
          headers: { authorization: 'Apikey test-webhook-secret-999' },
          body: { id: 1001, transferType: 'in', transferAmount: 250000, content: `MBVCB ${y365Code} COROPINYIN` },
        }), okSepay.res);
        assert.equal(okSepay.out.statusCode, 200);
        assert.equal(okSepay.out.body.processed.length, 1);
        expAfterY365 = db.profiles.get('user-free-1').premium_expires_at;
        assert.equal(db.profiles.get('user-free-1').plan, 'premium');
        assert.ok(new Date(expAfterY365).getTime() > Date.now() + 360 * 86400000);

        // Idempotency: replay exact webhook -> 0 processed, expiry unchanged
        const replay = createMockRes();
        await paymentWebhookHandler(createMockReq({
          method: 'POST',
          headers: { authorization: 'Apikey test-webhook-secret-999' },
          body: { id: 1001, transferType: 'in', transferAmount: 250000, content: `MBVCB ${y365Code} COROPINYIN` },
        }), replay.res);
        assert.equal(replay.out.statusCode, 200);
        assert.equal(replay.out.body.processed.length, 0);
        assert.equal(db.profiles.get('user-free-1').premium_expires_at, expAfterY365);

        // Create second M30 order & pay via Casso payload -> stacks +30 days
        const oc2 = createMockRes();
        await orderCreateHandler(createMockReq({ method: 'POST', headers: authFree1, body: { planCode: 'M30' } }), oc2.res);
        const m30Code = oc2.out.body.orderCode;
        const okCasso = createMockRes();
        await paymentWebhookHandler(createMockReq({
          method: 'POST',
          headers: { 'secure-token': 'test-webhook-secret-999' },
          body: { error: 0, data: [{ tid: 'CASSO88', amount: 30000, description: `CK ${m30Code}` }] },
        }), okCasso.res);
        assert.equal(okCasso.out.statusCode, 200);
        assert.equal(okCasso.out.body.processed.length, 1);
        const stackedExp = db.profiles.get('user-free-1').premium_expires_at;
        const diffDays = Math.round((new Date(stackedExp) - new Date(expAfterY365)) / 86400000);
        assert.equal(diffDays, 30);

        // Dual-source Timo verification (Cách 3): MacroDroid approves M30 once, then Gmail Apps Script replay is idempotent
        const ocTimo = createMockRes();
        await orderCreateHandler(createMockReq({ method: 'POST', headers: authFree1, body: { planCode: 'M30' } }), ocTimo.res);
        const m30TimoCode = ocTimo.out.body.orderCode;

        const macroRes = createMockRes();
        await paymentWebhookHandler(createMockReq({
          method: 'POST',
          headers: { 'x-webhook-secret': 'test-webhook-secret-999' },
          body: {
            source: 'macrodroid',
            text: `Timo Tài khoản 9021524171473 vừa tăng 30,000 VND lúc 22/11/2026. Nội dung: ${m30TimoCode}`,
          },
        }), macroRes.res);
        assert.equal(macroRes.out.statusCode, 200);
        assert.equal(macroRes.out.body.processed.length, 1);
        const expAfterMacro = db.profiles.get('user-free-1').premium_expires_at;
        assert.equal(Math.round((new Date(expAfterMacro) - new Date(stackedExp)) / 86400000), 30);

        const gmailReplay = createMockRes();
        await paymentWebhookHandler(createMockReq({
          method: 'POST',
          headers: { authorization: 'Apikey test-webhook-secret-999' },
          body: {
            source: 'gmail-apps-script',
            messageId: 'msg-timo-991',
            subject: 'Biến động số dư tài khoản Timo',
            body: `Your Timo Spend Account increased by 30,000 VND on 22-11-2026. Description: ${m30TimoCode}. Balance: 5,000,000 VND`,
          },
        }), gmailReplay.res);
        assert.equal(gmailReplay.out.statusCode, 200);
        assert.equal(gmailReplay.out.body.processed.length, 0, 'Gmail Apps Script after MacroDroid must be idempotent');
        assert.equal(db.profiles.get('user-free-1').premium_expires_at, expAfterMacro);
      }

      // Flow 4: Order status reflects paid & premium profile
      {
        const st = createMockRes();
        await orderStatusHandler(createMockReq({ headers: authFree1, query: { code: y365Code } }), st.res);
        assert.equal(st.out.statusCode, 200);
        assert.equal(st.out.body.status, 'paid');
        assert.equal(st.out.body.profile.isPremium, true);
        assert.equal(st.out.body.profile.plan, 'premium');
      }

      // Flow 5: Upgraded Premium user opens 4th video & accesses /api/ai-proxy; Free user gets 403 PREMIUM_REQUIRED
      {
        const r4Prem = createMockRes();
        await youtubeExtractHandler(createMockReq({ query: { v: 'VIDTEST0004' }, headers: authFree1 }), r4Prem.res);
        assert.equal(r4Prem.out.statusCode, 200);

        const aiFree = createMockRes();
        await aiProxyHandler(createMockReq({
          method: 'POST',
          headers: { authorization: 'Bearer token-free-2' },
          body: { prompt: 'Giải thích câu 你好' },
        }), aiFree.res);
        assert.equal(aiFree.out.statusCode, 403);
        assert.equal(aiFree.out.body.code, 'PREMIUM_REQUIRED');

        const aiPrem = createMockRes();
        await aiProxyHandler(createMockReq({
          method: 'POST',
          headers: authFree1,
          body: { prompt: 'Giải thích câu 你好' },
        }), aiPrem.res);
        assert.equal(aiPrem.out.statusCode, 200);
        assert.ok(aiPrem.out.body.text.includes('FreeLLMAPI'));

        // Flow 5b: GEMINI_API_KEY primary mode (PRO user gets Gemini Pro; Free user still blocked 403)
        process.env.GEMINI_API_KEY = 'AQ.TestMockGeminiKeyValue123456';
        try {
          const aiGeminiPrem = createMockRes();
          await aiProxyHandler(createMockReq({
            method: 'POST',
            headers: authFree1,
            body: { prompt: 'Giải thích câu 你好' },
          }), aiGeminiPrem.res);
          assert.equal(aiGeminiPrem.out.statusCode, 200);
          assert.ok(aiGeminiPrem.out.body.provider.includes('Gemini'));
          assert.ok(aiGeminiPrem.out.body.text.includes('Gemini Pro'));

          const aiGeminiFree = createMockRes();
          await aiProxyHandler(createMockReq({
            method: 'POST',
            headers: { authorization: 'Bearer token-free-2' },
            body: { prompt: 'Giải thích câu 你好' },
          }), aiGeminiFree.res);
          assert.equal(aiGeminiFree.out.statusCode, 403);
          assert.equal(aiGeminiFree.out.body.code, 'PREMIUM_REQUIRED');
        } finally {
          delete process.env.GEMINI_API_KEY;
        }
      }

      // Flow 6: Admin License issue/verify guard
      {
        const badIssue = createMockRes();
        await licenseHandler(createMockReq({ method: 'POST', body: { action: 'issue', adminSecret: 'nope', plan: 'LIFE' } }), badIssue.res);
        assert.equal(badIssue.out.statusCode, 403);

        const goodIssue = createMockRes();
        await licenseHandler(createMockReq({ method: 'POST', body: { action: 'issue', adminSecret: 'test-admin-secret-777', plan: 'LIFE' } }), goodIssue.res);
        assert.equal(goodIssue.out.statusCode, 200);
        const key = goodIssue.out.body.licenseKey;
        assert.match(key, /^CORO-LIFE-[A-Z0-9]{6}-[A-Z0-9]{4}$/);

        const verifyRes = createMockRes();
        await licenseHandler(createMockReq({
          method: 'POST',
          headers: { authorization: 'Bearer token-free-2' },
          body: { action: 'verify', licenseKey: key },
        }), verifyRes.res);
        assert.equal(verifyRes.out.statusCode, 200);
        assert.equal(verifyRes.out.body.valid, true);
        assert.equal(db.profiles.get('user-free-2').plan, 'premium');
        assert.equal(db.profiles.get('user-free-2').premium_expires_at, LIFETIME_EXPIRES_ISO);
      }

      console.log('PASS: all E2E API integration flows passed');
    } finally {
      setMockDb(null);
      globalThis.fetch = origFetch;
      for (const k of Object.keys(process.env)) {
        if (!(k in prevEnv)) delete process.env[k];
      }
      Object.assign(process.env, prevEnv);
    }
  });

  // -------------------------------------------------------------------------
  // 4. Static Frontend Security & UI Assertions
  // -------------------------------------------------------------------------
  await runSection('4. Static Frontend Security & Required SaaS UI Checks', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

    const forbiddenSecrets = [
      'SUPABASE_SERVICE_ROLE_KEY',
      'FREELLMAPI_KEY',
      'GEMINI_API_KEY',
      'AQ.Ab8RN6',
      'WEBHOOK_SECRET',
      'SUPADATA_API_KEY',
      'ADMIN_SECRET',
      'COROPINYIN_2026_',
    ];
    for (const s of forbiddenSecrets) {
      assert.equal(html.includes(s), false, `Frontend must NEVER contain ${s}`);
    }

    const removedLegacy = [
      'computeLicenseChecksum',
      'generateSignedLicenseKey',
      'verifyLicenseKeyLocal',
      'coropinyin_users_db_v1',
      'btnConfirmPaidGetLicense',
    ];
    for (const s of removedLegacy) {
      assert.equal(html.includes(s), false, `Legacy fake logic ${s} must be removed`);
    }

    const requiredMarkers = [
      '@supabase/supabase-js',
      'quotaLockedBanner',
      'vietQrImg',
      'btnQuickSyncMinus',
      'btnCinemaSyncMinus',
      '/api/ai-proxy',
      '/api/orders/create',
      '/api/orders/status',
    ];
    for (const m of requiredMarkers) {
      assert.equal(html.includes(m), true, `Frontend missing required SaaS element/call: ${m}`);
    }
    console.log('PASS: Frontend static security & SaaS UI markers verified');
  });

  // -------------------------------------------------------------------------
  // 5. Curated 100% Instant-Open Catalog & Transcript Integrity
  // -------------------------------------------------------------------------
  await runSection('5. Curated 100% Instant-Open Catalog & Transcript Integrity', async () => {
    const catalogPath = path.join(ROOT, 'public', 'data', 'catalog.json');
    const transcriptsDir = path.join(ROOT, 'public', 'data', 'transcripts');
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    assert.ok(Array.isArray(catalog) && catalog.length >= 180, `Expected >= 180 curated videos, got ${catalog.length}`);
    assert.equal(CURATED_VIDEO_IDS.size, catalog.length, `Expected CURATED_VIDEO_IDS.size (${CURATED_VIDEO_IDS.size}) === catalog.length (${catalog.length})`);

    const seenIds = new Set();
    for (const item of catalog) {
      assert.ok(/^[a-zA-Z0-9_-]{11}$/.test(item.videoId), `Invalid videoId in catalog: ${item.videoId}`);
      assert.equal(seenIds.has(item.videoId), false, `Duplicate videoId in catalog: ${item.videoId}`);
      seenIds.add(item.videoId);
      assert.equal(CURATED_VIDEO_IDS.has(item.videoId), true, `CURATED_VIDEO_IDS missing ${item.videoId}`);
      assert.equal(item.hasExternalTranscript, true, `Catalog item ${item.videoId} must have hasExternalTranscript: true`);
      assert.equal(item.autoExtractOnOpen, false, `Catalog item ${item.videoId} must have autoExtractOnOpen: false`);

      const tp = path.join(transcriptsDir, `${item.videoId}.json`);
      assert.equal(fs.existsSync(tp), true, `Missing static transcript JSON for ${item.videoId}`);
      const sents = JSON.parse(fs.readFileSync(tp, 'utf8'));
      assert.ok(Array.isArray(sents) && sents.length >= 10, `Empty/short transcript for ${item.videoId}`);
      assert.equal(isMostlyChinese(sents), true, `Transcript failed isMostlyChinese for ${item.videoId}`);
    }
    console.log(`PASS: Verified ${catalog.length} unique 100% instant-open static Chinese transcripts`);
  });

  // -------------------------------------------------------------------------
  // 6. All-in-One Learning Hub Assets & Module Integrity (v1.8)
  // -------------------------------------------------------------------------
  await runSection('6. All-in-One Learning Hub Assets & Module Integrity', async () => {
    const hubJsPath = path.join(ROOT, 'public', 'js', 'learning_hub.js');
    assert.equal(fs.existsSync(hubJsPath), true, 'Missing public/js/learning_hub.js');
    execFileSync(process.execPath, ['--check', hubJsPath], { stdio: 'pipe' });

    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    for (const marker of ['view-reading', 'view-speaking', 'view-exam', '/js/learning_hub.js', 'CoroBridge']) {
      assert.equal(html.includes(marker), true, `Frontend missing v1.8 Learning Hub marker: ${marker}`);
    }

    const hskVocab = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'hsk_vocab.json'), 'utf8'));
    assert.ok(Array.isArray(hskVocab) && hskVocab.length >= 150, `Expected >= 150 HSK vocab items, got ${hskVocab.length}`);
    for (const lv of [1, 2, 3, 4, 5, 6]) {
      assert.ok(hskVocab.some(w => w.hsk === lv), `hsk_vocab.json missing HSK ${lv}`);
    }

    const readings = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'readings.json'), 'utf8'));
    assert.ok(Array.isArray(readings) && readings.length >= 12, `Expected >= 12 reading articles, got ${readings.length}`);

    const dialogues = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'dialogues.json'), 'utf8'));
    assert.ok(Array.isArray(dialogues) && dialogues.length >= 10, `Expected >= 10 speaking dialogues, got ${dialogues.length}`);

    const exams = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'hsk_exams.json'), 'utf8'));
    assert.ok(Array.isArray(exams) && exams.length >= 6, `Expected >= 6 HSK exams, got ${exams.length}`);
    for (const ex of exams) {
      assert.ok(Array.isArray(ex.questions) && ex.questions.length >= 12, `Exam ${ex.id} must have >= 12 questions`);
    }

    console.log(`PASS: Verified Learning Hub (${hskVocab.length} HSK words, ${readings.length} readings, ${dialogues.length} dialogues, ${exams.length} HSK exams)`);
  });

  console.log('\nALL SAAS VERIFICATION CHECKS PASSED SUCCESSFULLY!');
}

main().catch((err) => {
  console.error('\nVERIFICATION FAILED:', err);
  process.exit(1);
});
