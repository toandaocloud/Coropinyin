// ============================================================================
// CoroPinyin YouTube Transcript Extractor v5 (SaaS Shared Cache + Server Quota)
// ----------------------------------------------------------------------------
// Layer 0: Supabase Shared Cache (`video_transcripts`) -> <100ms, 0 YouTube calls
// Layer 1: Self-hosted Render/Cloudflare backend (`CUSTOM_TRANSCRIPT_BACKEND_URL`)
// Layer 2: Keyless extractors raced in parallel (InnerTube+Key, Invidious, Piped)
// Layer 3: Supadata zero-waste fallback (`SUPADATA_API_KEY`)
// All successful extractions check `isMostlyChinese` (>= 25% Hanzi) and are saved
// into Supabase `video_transcripts` so 1,000+ users share the exact transcript.
// ============================================================================

import {
  extractEmbeddedChineseSegments,
  isMostlyChinese,
  normalizeAndMergeChineseSegments,
  normalizeSentences,
  parseJson3,
  parseVttOrXml,
  pickBestAnyTrack,
  pickBestChineseTrack,
  trackLang,
} from '../lib/transcript_utils.js';
import { translateBatchLines } from '../lib/translate_utils.js';
import { getCachedTranscript, saveCachedTranscript } from '../lib/supabase.js';
import { checkVideoAllowed, recordVideoUsage } from '../lib/quota.js';
import { CURATED_VIDEO_IDS } from '../lib/curated_ids.js';

const UA_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

class NoCaptionsError extends Error {
  constructor() {
    super('NO_CAPTIONS');
    this.code = 'NO_CAPTIONS';
  }
}

async function fetchTrackPayload(baseUrl, timeoutMs = 9000, userAgent = UA_BROWSER) {
  const attempts = [baseUrl];
  if (baseUrl.includes('timedtext') && !/[?&]fmt=/.test(baseUrl)) {
    attempts.push(`${baseUrl}${baseUrl.includes('?') ? '&' : '?'}fmt=json3`);
  }
  for (const url of attempts) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) continue;
      const raw = await r.text();
      const trimmed = raw.trim();
      if (!trimmed || trimmed.length < 10) continue;
      if (/^<(?:!doctype|html)\b/i.test(trimmed)) continue;
      if (trimmed.startsWith('{')) {
        try {
          const parsed = parseJson3(JSON.parse(trimmed));
          if (parsed.length) return parsed;
        } catch {}
      }
      const parsed = parseVttOrXml(trimmed);
      if (parsed.length) return parsed;
    } catch {}
  }
  return [];
}

let cachedInnertubeKey = '';
let cachedInnertubeKeyAt = 0;

async function getInnertubeKey(videoId) {
  if (cachedInnertubeKey && Date.now() - cachedInnertubeKeyAt < 30 * 60 * 1000) {
    return cachedInnertubeKey;
  }
  const r = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
    headers: { 'User-Agent': UA_BROWSER, 'Accept-Language': 'en-US' },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error('watch page status ' + r.status);
  const html = await r.text();
  const m = html.match(/"INNERTUBE_API_KEY":\s*"([a-zA-Z0-9_-]+)"/);
  if (!m) throw new Error('no innertube key');
  cachedInnertubeKey = m[1];
  cachedInnertubeKeyAt = Date.now();
  return cachedInnertubeKey;
}

async function innertubePlayer(videoId, apiKey, client) {
  const endpoint = apiKey
    ? `https://www.youtube.com/youtubei/v1/player?key=${apiKey}&prettyPrint=false`
    : 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
  const { ua, ...clientCtx } = client;
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': ua || UA_BROWSER },
    body: JSON.stringify({ context: { client: clientCtx }, videoId }),
    signal: AbortSignal.timeout(9000),
  });
  if (!r.ok) throw new Error('player status ' + r.status);
  const data = await r.json();
  const play = data?.playabilityStatus?.status;
  if (play && play !== 'OK') throw new Error('playability ' + play);
  return data;
}

const INNERTUBE_CLIENTS = [
  {
    clientName: 'ANDROID',
    clientVersion: '20.10.38',
    hl: 'zh-CN',
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14)',
  },
  {
    clientName: 'IOS',
    clientVersion: '20.10.4',
    deviceModel: 'iPhone16,2',
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
    hl: 'zh-CN',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
  },
  {
    clientName: 'ANDROID_VR',
    clientVersion: '1.65.10',
    androidSdkVersion: 30,
    hl: 'zh-CN',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  },
];

function isSegmentStrongZh(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  if (!compact) return false;
  const hanzi = (compact.match(/[\u4e00-\u9fff]/g) || []).length;
  return hanzi > 0 && (hanzi / compact.length) >= 0.4;
}

async function translateSegmentsToZh(segments, srcLang) {
  const sl = (srcLang || 'auto').split('-')[0] || 'auto';
  const list = (Array.isArray(segments) ? segments : []).slice(0, 450);
  if (!list.length) return [];

  const out = new Array(list.length);
  const todo = [];
  for (let i = 0; i < list.length; i++) {
    const seg = list[i];
    if (isSegmentStrongZh(seg?.hz)) {
      out[i] = { start: seg.start, end: seg.end, hz: seg.hz, vi: seg.vi || '' };
    } else {
      const cleaned = String(seg?.hz || '').replace(/[\r\n]+/g, ' ').trim();
      if (cleaned) todo.push({ idx: i, seg, text: cleaned });
    }
  }

  if (todo.length) {
    const translated = await translateBatchLines(todo.map(t => t.text), sl, 'zh-CN');
    const keepVi = sl.toLowerCase().startsWith('vi');
    for (let k = 0; k < todo.length; k++) {
      const zh = translated[k];
      if (zh) {
        const { idx, seg, text } = todo[k];
        out[idx] = { start: seg.start, end: seg.end, hz: zh, vi: keepVi ? text : (seg.vi || '') };
      }
    }
  }
  return out.filter(Boolean);
}

async function extractFromTracks(videoId, title, tracks, sourcePrefix, ua, timeoutMs = 5500) {
  const zhTrack = pickBestChineseTrack(tracks);
  if (zhTrack && zhTrack.baseUrl) {
    const sentences = normalizeSentences(await fetchTrackPayload(zhTrack.baseUrl.replace('&fmt=srv3', ''), timeoutMs, ua));
    if (isMostlyChinese(sentences)) {
      return {
        title,
        lang: trackLang(zhTrack) || 'zh-Hans',
        sentences,
        source: `${sourcePrefix}-zh`,
      };
    }
  }

  const anyTrack = pickBestAnyTrack(tracks);
  if (anyTrack && anyTrack.baseUrl) {
    const cleanBase = anyTrack.baseUrl.replace('&fmt=srv3', '');
    const sep = cleanBase.includes('?') ? '&' : '?';
    const sentences = normalizeSentences(await fetchTrackPayload(`${cleanBase}${sep}tlang=zh-Hans`, timeoutMs, ua));
    if (isMostlyChinese(sentences)) {
      return {
        title,
        lang: 'zh-Hans',
        sentences,
        source: `${sourcePrefix}-tlang-${trackLang(anyTrack) || 'auto'}`,
      };
    }
    const rawSegs = await fetchTrackPayload(cleanBase, timeoutMs, ua);
    if (rawSegs.length) {
      const embedded = normalizeSentences(extractEmbeddedChineseSegments(rawSegs));
      if (isMostlyChinese(embedded)) {
        return {
          title,
          lang: 'zh-Hans',
          sentences: embedded,
          source: `${sourcePrefix}-embedded-zh`,
        };
      }
      const zhSegs = normalizeSentences(await translateSegmentsToZh(rawSegs, trackLang(anyTrack)));
      if (isMostlyChinese(zhSegs)) {
        return {
          title,
          lang: 'zh-Hans',
          sentences: zhSegs,
          source: `${sourcePrefix}-gtx-${trackLang(anyTrack) || 'auto'}-to-zh`,
        };
      }
    }
  }
  return null;
}

async function tryInnerTubeWithKey(videoId) {
  let sawTracks = false;
  let anyClientOk = false;

  const tryClient = async (client, apiKey = '') => {
    const data = await innertubePlayer(videoId, apiKey, client);
    anyClientOk = true;
    const title = data?.videoDetails?.title || '';
    const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    if (!tracks.length) throw new Error('no tracks');
    sawTracks = true;
    const hit = await extractFromTracks(videoId, title, tracks, `innertube-${client.clientName.toLowerCase()}`, client.ua || UA_BROWSER, 5500);
    if (hit) return hit;
    throw new Error('innertube: no usable zh track');
  };

  // Race ANDROID & IOS keyless clients simultaneously (< 5.5s)
  try {
    return await Promise.any(INNERTUBE_CLIENTS.slice(0, 2).map(c => tryClient(c, '')));
  } catch {}

  if (!sawTracks) {
    try {
      const apiKey = await getInnertubeKey(videoId);
      return await Promise.any(INNERTUBE_CLIENTS.slice(0, 2).map(c => tryClient(c, apiKey)));
    } catch {}
  }

  if (!sawTracks && anyClientOk) throw new NoCaptionsError();
  throw new Error('innertube: no usable zh track');
}

async function tryWatchPageCaptions(videoId) {
  const r = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=zh-CN`, {
    headers: { 'User-Agent': UA_BROWSER, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
    signal: AbortSignal.timeout(5500),
  });
  if (!r.ok) throw new Error('watch status ' + r.status);
  const html = await r.text();
  const marker = '"captionTracks":';
  const idx = html.indexOf(marker);
  if (idx === -1) throw new Error('watch: no captionTracks');
  const start = html.indexOf('[', idx);
  if (start === -1) throw new Error('watch: bad captionTracks');
  let depth = 0;
  let end = -1;
  for (let i = start; i < Math.min(html.length, start + 30000); i++) {
    const ch = html[i];
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end === -1) throw new Error('watch: unclosed captionTracks');
  const tracks = JSON.parse(html.slice(start, end));
  if (!Array.isArray(tracks) || !tracks.length) throw new Error('watch: empty tracks');
  const titleM = html.match(/<title>(.*?)<\/title>/i);
  const title = titleM ? titleM[1].replace(/\s*-\s*YouTube\s*$/i, '').trim() : '';
  const hit = await extractFromTracks(videoId, title, tracks, 'watch-page', UA_BROWSER, 5500);
  if (hit) return hit;
  throw new Error('watch: no usable zh');
}

const SEED_INVIDIOUS_HOSTS = ['https://yt.chocolatemoo53.com'];
let invidiousHostCache = { hosts: SEED_INVIDIOUS_HOSTS, fetchedAt: 0, refreshing: false };

function refreshInvidiousHosts() {
  if (invidiousHostCache.refreshing) return;
  invidiousHostCache.refreshing = true;
  fetch('https://api.invidious.io/instances.json?sort_by=health', {
    headers: { 'User-Agent': UA_BROWSER },
    signal: AbortSignal.timeout(2500),
  })
    .then(r => (r.ok ? r.json() : null))
    .then(list => {
      if (!Array.isArray(list)) return;
      const dynamic = list
        .map(([, meta]) => meta)
        .filter(m => m && m.type === 'https' && m.uri && m.uri.startsWith('https://') && !/\.ygg$|\.onion/i.test(m.uri))
        .map(m => m.uri.replace(/\/+$/, ''));
      const merged = [...new Set([...SEED_INVIDIOUS_HOSTS, ...dynamic])].slice(0, 5);
      if (merged.length) {
        invidiousHostCache.hosts = merged;
        invidiousHostCache.fetchedAt = Date.now();
      }
    })
    .catch(() => {})
    .finally(() => {
      invidiousHostCache.refreshing = false;
    });
}

function getHealthyInvidiousHosts() {
  if (Date.now() - invidiousHostCache.fetchedAt >= 15 * 60 * 1000) {
    refreshInvidiousHosts();
  }
  return invidiousHostCache.hosts;
}

function customBackendBases() {
  return (process.env.CUSTOM_TRANSCRIPT_BACKEND_URL || '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(s => s.startsWith('https://') || s.startsWith('http://'));
}

async function tryCustomBackend(videoId, base, timeoutMs = 7500) {
  const r = await fetch(`${base}/extract?videoId=${encodeURIComponent(videoId)}`, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error('custom backend status ' + r.status);
  const d = await r.json();
  const sentences = normalizeSentences(d?.sentences || []);
  if (!isMostlyChinese(sentences)) throw new Error('custom backend: not zh');
  return {
    title: d.title || '',
    lang: d.lang || 'zh-Hans',
    sentences,
    source: d.source || 'custom-unlimited-backend',
  };
}

async function tryInvidious(videoId, host) {
  const r = await fetch(`${host}/api/v1/captions/${videoId}`, {
    headers: { Accept: 'application/json', 'User-Agent': UA_BROWSER },
    signal: AbortSignal.timeout(7500),
  });
  if (!r.ok) throw new Error('invidious status ' + r.status);
  const d = await r.json();
  const caps = Array.isArray(d.captions) ? d.captions : [];
  const chosen = pickBestChineseTrack(caps) || pickBestAnyTrack(caps);
  if (!chosen || !chosen.url) throw new Error('no invidious captions');
  const capUrl = chosen.url.startsWith('http') ? chosen.url : `${host}${chosen.url}`;
  const lang = trackLang(chosen);

  if (/^(zh|cmn|yue)/i.test(lang)) {
    const sentences = normalizeSentences(await fetchTrackPayload(capUrl, 7500));
    if (isMostlyChinese(sentences)) {
      return { title: '', lang: lang || 'zh-Hans', sentences, source: 'invidious' };
    }
  }

  const rawSegs = await fetchTrackPayload(capUrl, 7500);
  if (!rawSegs.length) throw new Error('invidious: empty track payload');
  const embedded = normalizeSentences(extractEmbeddedChineseSegments(rawSegs));
  if (isMostlyChinese(embedded)) {
    return {
      title: '',
      lang: 'zh-Hans',
      sentences: embedded,
      source: 'invidious-embedded-zh',
    };
  }
  const zhSegs = normalizeSentences(await translateSegmentsToZh(rawSegs, lang));
  if (isMostlyChinese(zhSegs)) {
    return {
      title: '',
      lang: 'zh-Hans',
      sentences: zhSegs,
      source: `invidious-tx-${lang || 'auto'}-to-zh`,
    };
  }
  throw new Error('invidious: no usable zh');
}

async function tryPiped(videoId, host) {
  const r = await fetch(`${host}/streams/${videoId}`, {
    headers: { Accept: 'application/json', 'User-Agent': UA_BROWSER },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error('piped status ' + r.status);
  const d = await r.json();
  const subs = Array.isArray(d.subtitles) ? d.subtitles : [];
  if (!subs.length) throw new Error('no piped subs');

  const zhChosen = pickBestChineseTrack(subs);
  if (zhChosen && zhChosen.url) {
    const sentences = normalizeSentences(await fetchTrackPayload(zhChosen.url, 9000));
    if (isMostlyChinese(sentences)) {
      return { title: d.title || '', lang: trackLang(zhChosen) || 'zh-Hans', sentences, source: 'piped' };
    }
  }

  const anyChosen = pickBestAnyTrack(subs);
  if (anyChosen && anyChosen.url) {
    const rawSegs = await fetchTrackPayload(anyChosen.url, 9000);
    if (rawSegs.length) {
      const lang = trackLang(anyChosen);
      const zhSegs = normalizeSentences(await translateSegmentsToZh(rawSegs, lang));
      if (isMostlyChinese(zhSegs)) {
        return {
          title: d.title || '',
          lang: 'zh-Hans',
          sentences: zhSegs,
          source: `piped-gtx-${lang || 'auto'}-to-zh`,
        };
      }
    }
  }
  throw new Error('piped: not zh');
}

async function trySupadataZeroWaste(videoId, extraKey = '', allowGenerate = true, dbg = null) {
  const rawKeys = [extraKey, ...(process.env.SUPADATA_API_KEY || '').split(',')].map(k => k.trim()).filter(Boolean);
  const note = (step, status) => { if (dbg) dbg.push({ source: 'supadata', step, status }); };
  if (!rawKeys.length) note('keys', 'missing');
  const parseSupa = (d) => {
    const list = Array.isArray(d?.content) ? d.content : [];
    return normalizeSentences(
      list.map(it => {
        const start = Math.round(((it.offset || 0) / 1000) * 100) / 100;
        const dur = Math.max(0.6, (it.duration || 3000) / 1000);
        return { start, end: Math.round((start + dur) * 100) / 100, hz: it.text || '' };
      })
    );
  };

  async function resolveSupaPayload(d, prefix) {
    const out = parseSupa(d);
    if (isMostlyChinese(out)) {
      return { title: '', lang: d?.lang || 'zh-Hans', sentences: out, source: `${prefix}-${d?.lang || 'zh'}` };
    }
    const avail = Array.isArray(d?.availableLangs) ? d.availableLangs : [];
    const exactZh =
      avail.find(al => /^zh-Hans$/i.test(al)) ||
      avail.find(al => /^zh-CN$/i.test(al)) ||
      avail.find(al => /^zh-Hant$/i.test(al)) ||
      avail.find(al => /^zh-TW$/i.test(al)) ||
      avail.find(al => /^(zh|cmn|yue)/i.test(al));
    if (exactZh && exactZh.toLowerCase() !== (d?.lang || '').toLowerCase()) {
      return { needsExactLang: exactZh };
    }
    if (out.length) {
      const srcLang = d?.lang || 'auto';
      const zhSegs = normalizeSentences(await translateSegmentsToZh(out, srcLang));
      if (isMostlyChinese(zhSegs)) {
        return {
          title: '',
          lang: 'zh-Hans',
          sentences: zhSegs,
          source: `${prefix}-gtx-${srcLang}-to-zh`,
        };
      }
    }
    return null;
  }

  for (const key of rawKeys) {
    try {
      const r1 = await fetch(`https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&lang=zh-Hans&text=false`, {
        headers: { 'x-api-key': key },
        signal: AbortSignal.timeout(4500),
      });
      note('zh-Hans', r1.status);
      if (r1.status === 402 || r1.status === 429 || r1.status === 401 || r1.status === 403) continue;

      if (r1.ok) {
        const d1 = await r1.json();
        const res1 = await resolveSupaPayload(d1, 'supadata');
        if (res1?.sentences) return res1;
        if (res1?.needsExactLang) {
          const rExact = await fetch(`https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&lang=${encodeURIComponent(res1.needsExactLang)}&text=false`, {
            headers: { 'x-api-key': key },
            signal: AbortSignal.timeout(4500),
          });
          if (rExact.ok) {
            const dExact = await rExact.json();
            const outExact = parseSupa(dExact);
            if (isMostlyChinese(outExact)) {
              return { title: '', lang: res1.needsExactLang, sentences: outExact, source: `supadata-${res1.needsExactLang}` };
            }
          }
        }
      }

      // Retry without lang filter to fetch any native track (and translate to zh-Hans if needed)
      const rNoLang = await fetch(`https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&text=false`, {
        headers: { 'x-api-key': key },
        signal: AbortSignal.timeout(4500),
      });
      note('any-lang', rNoLang.status);
      if (rNoLang.status === 402 || rNoLang.status === 429 || rNoLang.status === 401 || rNoLang.status === 403) continue;

      if (rNoLang.ok) {
        const d2 = await rNoLang.json();
        const res2 = await resolveSupaPayload(d2, 'supadata');
        if (res2?.sentences) return res2;
      }

      // Only invoke paid/credits generate mode if zero native captions were found
      if (allowGenerate) {
        const rg = await fetch(`https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&lang=zh-Hans&text=false&mode=generate`, {
          headers: { 'x-api-key': key },
          signal: AbortSignal.timeout(5000),
        });
        note('generate', rg.status);
        if (rg.status === 402 || rg.status === 429 || rg.status === 401 || rg.status === 403) continue;
        if (rg.ok) {
          let dg = await rg.json();
          if (dg?.jobId && !Array.isArray(dg?.content)) {
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 1000));
              const rPoll = await fetch(`https://api.supadata.ai/v1/transcript/${encodeURIComponent(dg.jobId)}`, {
                headers: { 'x-api-key': key },
                signal: AbortSignal.timeout(4000),
              });
              if (!rPoll.ok) break;
              const dPoll = await rPoll.json();
              if (dPoll.status === 'completed' || Array.isArray(dPoll.content)) {
                dg = dPoll;
                break;
              }
              if (dPoll.status === 'failed') break;
            }
          }
          const resG = await resolveSupaPayload(dg, 'supadata-ai-generate');
          if (resG?.sentences) return resG;
        }
      }
    } catch (e) {
      note('exception', String(e?.name || e?.message || e).slice(0, 80));
    }
  }
  return null;
}

async function tryGeminiYouTubeExtract(videoId, startSec = 0, endSec = 60, dbg = null) {
  const keys = String(process.env.GEMINI_API_KEY || '')
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);
  if (!keys.length) return null;

  const s0 = Math.max(0, Math.floor(Number(startSec) || 0));
  const s1 = Math.max(s0 + 30, Math.floor(Number(endSec) || (s0 + 60)));
  const prompt =
    `Listen to this Mandarin Chinese YouTube video segment (${s0}s to ${s1}s) and read any on-screen/spoken Chinese. ` +
    `Return ONLY a compact JSON array of short single-sentence tuples: [[startSec, endSec, "简体中文单句", "Nghĩa tiếng Việt"], ...]. ` +
    `Use absolute video timestamps in seconds between ${s0} and ${s1}. Keep each Chinese sentence concise (1 clause/sentence).`;

  const callModel = async (apiKey, model, timeoutMs = 7500) => {
    const generationConfig = {
      responseMimeType: 'application/json',
      temperature: 0.1,
      maxOutputTokens: 1200,
    };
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
          contents: [{
            role: 'user',
            parts: [
              {
                fileData: {
                  mimeType: 'video/*',
                  fileUri: `https://www.youtube.com/watch?v=${videoId}`,
                },
                videoMetadata: {
                  startOffset: `${s0}s`,
                  endOffset: `${s1}s`,
                  fps: 0.5,
                },
              },
              { text: prompt },
            ],
          }],
          generationConfig,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      }
    );
    if (!r.ok) throw new Error(`gemini ${model} HTTP ${r.status}`);
    const data = await r.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const match = raw.match(/\[[\s\S]*\]/);
    const parsed = JSON.parse(match ? match[0] : raw);
    if (!Array.isArray(parsed) || !parsed.length) throw new Error('gemini empty array');

    const mapped = parsed.map(item => {
      if (Array.isArray(item)) {
        return {
          start: Number(item[0]) || 0,
          end: Number(item[1]) || 0,
          hz: String(item[2] || '').trim(),
          vi: String(item[3] || '').trim(),
        };
      }
      return {
        start: Number(item?.start) || 0,
        end: Number(item?.end) || 0,
        hz: String(item?.hz || item?.text || '').trim(),
        vi: String(item?.vi || '').trim(),
      };
    }).filter(x => x.hz);

    if (!mapped.length) throw new Error('gemini no mapped');
    const maxRawEnd = Math.max(...mapped.map(x => x.end || x.start));
    const needsOffset = s0 > 0 && maxRawEnd <= (s1 - s0 + 5);
    const adjusted = mapped.map(x => {
      const st = needsOffset ? x.start + s0 : x.start;
      const en = needsOffset ? x.end + s0 : x.end;
      return {
        start: Math.max(s0, st),
        end: Math.max(Math.max(s0, st) + 0.6, en),
        hz: x.hz,
        vi: x.vi,
      };
    });

    const sentences = normalizeSentences(adjusted);
    if (!isMostlyChinese(sentences)) throw new Error('gemini not zh');
    const maxEnd = Math.max(...sentences.map(s => s.end));
    return {
      title: '',
      lang: 'zh-Hans',
      sentences,
      source: 'gemini-youtube-ai',
      partial: maxEnd >= s1 - 12,
      nextStartSec: s1,
    };
  };

  for (const apiKey of keys) {
    try {
      return await Promise.any([
        callModel(apiKey, 'gemini-2.5-flash-lite', 7500),
        callModel(apiKey, 'gemini-2.0-flash', 7500),
      ]);
    } catch (e) {
      if (dbg) (e?.errors || [e]).forEach(x => dbg.push({ source: 'gemini', error: String(x?.message || x).slice(0, 90) }));
    }
    try {
      return await callModel(apiKey, 'gemini-2.5-flash', 7500);
    } catch (e) {
      if (dbg) dbg.push({ source: 'gemini', error: String(e?.message || e).slice(0, 90) });
    }
  }
  return null;
}

const memCache = new Map();

export function clearTranscriptMemoryCache() {
  memCache.clear();
}

async function getCachedHit(videoId) {
  const withGeminiContinuation = (hit) => {
    // Gemini AI fallback only transcribes the first window -> let the client keep extending in background
    const origin = String(hit.originSource || hit.source || '');
    if (/gemini/i.test(origin) && !/complete/i.test(origin) && Array.isArray(hit.sentences) && hit.sentences.length) {
      const lastEnd = Math.max(...hit.sentences.map(s => Number(s.end) || 0));
      return { ...hit, partial: true, nextStartSec: Math.ceil(lastEnd) };
    }
    return hit;
  };
  const memHit = memCache.get(videoId);
  if (memHit && isMostlyChinese(memHit.sentences)) {
    return withGeminiContinuation(memHit);
  }
  const dbHit = await getCachedTranscript(videoId);
  if (dbHit && isMostlyChinese(dbHit.sentences)) {
    const clean = dbHit.version === 3 ? dbHit.sentences : normalizeAndMergeChineseSegments(dbHit.sentences);
    const out = isMostlyChinese(clean) ? { ...dbHit, sentences: clean, version: 3 } : dbHit;
    memCache.set(videoId, out);
    return withGeminiContinuation(out);
  }
  return null;
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');

  try {
    const body = req.method === 'POST' ? (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})) : {};
    const videoId = String((req.query && req.query.v) || body.videoId || '').trim();
    const mode = String((req.query && req.query.mode) || body.mode || '').trim().toLowerCase();
    const clientSupadataKey = String(body.supadataKey || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      return res.status(400).json({ error: 'Link YouTube không hợp lệ', code: 'BAD_LINK' });
    }

    // 1. Server-side Quota Check (3 free videos/day, reset 00:00 UTC+7; built-in curated library is always free)
    const isCuratedLibrary = CURATED_VIDEO_IDS.has(videoId);
    let quotaCheck = null;
    if (!isCuratedLibrary) {
      quotaCheck = await checkVideoAllowed(req, videoId);
      if (!quotaCheck.allowed) {
        return res.status(403).json({
          error: 'Bạn đã dùng hết 3/3 video miễn phí hôm nay. Nâng cấp Premium để học vô hạn!',
          code: 'QUOTA_EXCEEDED',
          quota: quotaCheck.quota,
        });
      }
    }

    // Fast Mode A: `check` -> instant quota + shared cache probe (<150ms)
    if (mode === 'check') {
      const hit = await getCachedHit(videoId);
      if (hit) {
        const updatedQuota = isCuratedLibrary ? null : await recordVideoUsage(req, videoId);
        res.setHeader('X-Transcript-Source', hit.source || 'supabase-cache');
        return res.status(200).json(
          updatedQuota
            ? { ...hit, cached: true, allowed: true, quota: updatedQuota }
            : { ...hit, cached: true, allowed: true, curated: true }
        );
      }
      return res.status(200).json({
        cached: false,
        allowed: true,
        curated: isCuratedLibrary,
        quota: quotaCheck?.quota || null,
      });
    }

    // Fast Mode B: `commit_client` -> validate & persist browser-extracted transcript to shared cache
    if (mode === 'commit_client') {
      const rawSents = Array.isArray(body.sentences) ? body.sentences.slice(0, 800) : [];
      const cleanSentences = normalizeAndMergeChineseSegments(rawSents);
      if (!isMostlyChinese(cleanSentences)) {
        return res.status(422).json({
          error: 'Phụ đề không đạt chuẩn tiếng Trung (>= 25% Hán tự).',
          code: 'NOT_CHINESE',
        });
      }
      const payload = {
        videoId,
        title: String(body.title || '').slice(0, 300),
        lang: String(body.lang || 'zh-Hans').slice(0, 32),
        sentences: cleanSentences,
        source: String(body.source || 'browser-invidious').slice(0, 64),
      };
      memCache.set(videoId, payload);
      await saveCachedTranscript(payload);
      const updatedQuota = isCuratedLibrary ? null : await recordVideoUsage(req, videoId);
      res.setHeader('X-Transcript-Source', payload.source);
      return res.status(200).json({
        ok: true,
        cached: true,
        curated: isCuratedLibrary,
        quota: updatedQuota,
      });
    }

    // Fast Mode C: `extend_gemini` -> extract next slice [startSec, endSec] and merge into cache
    if (mode === 'extend_gemini') {
      const s0 = Math.max(0, Math.floor(Number(body.startSec) || 150));
      const s1 = Math.max(s0 + 30, Math.floor(Number(body.endSec) || (s0 + 150)));
      const slice = await tryGeminiYouTubeExtract(videoId, s0, s1);
      const existing = await getCachedHit(videoId);
      const prevSents = Array.isArray(existing?.sentences) ? existing.sentences : [];
      if (!slice || !slice.sentences.length) {
        if (existing && prevSents.length) {
          const donePayload = {
            videoId,
            title: existing.title || '',
            lang: existing.lang || 'zh-Hans',
            sentences: prevSents,
            source: 'gemini-youtube-ai-complete',
          };
          memCache.set(videoId, { ...donePayload, originSource: donePayload.source });
          await saveCachedTranscript(donePayload);
        }
        return res.status(200).json({
          sentences: prevSents,
          partial: false,
          nextStartSec: s1,
        });
      }
      const merged = normalizeAndMergeChineseSegments([...prevSents, ...slice.sentences]);
      const updatedPayload = {
        videoId,
        title: existing?.title || slice.title || '',
        lang: existing?.lang || 'zh-Hans',
        sentences: merged,
        source: 'gemini-youtube-ai',
      };
      memCache.set(videoId, { ...updatedPayload, originSource: updatedPayload.source });
      await saveCachedTranscript(updatedPayload);
      return res.status(200).json({
        sentences: merged,
        partial: Boolean(slice.partial),
        nextStartSec: slice.nextStartSec,
      });
    }

    // 2. Layer 0: Shared Cache (In-memory -> Supabase Postgres `video_transcripts`)
    let winner = await getCachedHit(videoId);

    if (winner) {
      const updatedQuota = isCuratedLibrary ? null : await recordVideoUsage(req, videoId);
      res.setHeader('X-Transcript-Source', winner.source || 'supabase-cache');
      return res.status(200).json(updatedQuota ? { ...winner, quota: updatedQuota } : { ...winner, curated: true });
    }

    // 3. Tier 2 (parallel, hard cap): Render backend + keyless scrapers. Gemini starts at t=0 as a free hedge.
    let noCaptions = false;
    const debugSources = [];
    const t0 = Date.now();
    const tracked = (name, p) => p.then(
      v => { debugSources.push({ source: name, ok: true, ms: Date.now() - t0 }); return v; },
      e => { debugSources.push({ source: name, ok: false, ms: Date.now() - t0, error: String(e?.message || e).slice(0, 140) }); throw e; }
    );
    const withCap = (p, ms, label) => Promise.race([
      p,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}_TIMEOUT_${ms}ms`)), ms)),
    ]);
    const bases = customBackendBases();
    const isMockEnv = bases.includes('https://mock-transcript.local');
    const tier2Cap = isMockEnv ? 9500 : 3800;
    const invHosts = getHealthyInvidiousHosts();
    const geminiOn = Boolean((process.env.GEMINI_API_KEY || '').trim() && !isMockEnv);
    const geminiPromise = geminiOn
      ? tracked('gemini-yt', tryGeminiYouTubeExtract(videoId, 0, 60, debugSources).then(g => {
          if (g && isMostlyChinese(g.sentences)) return g;
          throw new Error('gemini: no zh');
        }))
      : null;
    if (geminiPromise) geminiPromise.catch(() => {});

    const racers = [
      ...bases.map(b => tracked('render-backend', tryCustomBackend(videoId, b, tier2Cap))),
      tracked('innertube', tryInnerTubeWithKey(videoId)),
      tracked('watch-page', tryWatchPageCaptions(videoId)),
      ...invHosts.map(h => tracked(`invidious:${h.replace(/^https?:\/\//, '')}`, tryInvidious(videoId, h))),
      tracked('piped', tryPiped(videoId, 'https://api.piped.private.coffee')),
    ];
    try {
      const raceWin = await withCap(Promise.any(racers), tier2Cap, 'TIER2');
      if (raceWin && isMostlyChinese(raceWin.sentences)) winner = raceWin;
    } catch (aggErr) {
      const errs = (aggErr && aggErr.errors) || [];
      noCaptions = errs.some(e => e && e.code === 'NO_CAPTIONS');
      if (!aggErr?.errors) debugSources.push({ source: 'tier2', ok: false, ms: Date.now() - t0, error: String(aggErr?.message || aggErr).slice(0, 80) });
    }

    // 4. Tier 3 (immediate insurance): Supadata raced against the already-running Gemini hedge (<= ~4.6s)
    if (!winner) {
      const supaDbg = [];
      const tier3 = [
        tracked('supadata', trySupadataZeroWaste(
          videoId,
          clientSupadataKey,
          process.env.SUPADATA_ALLOW_GENERATE !== 'false',
          supaDbg
        ).then(s => {
          if (s && isMostlyChinese(s.sentences)) return s;
          throw new Error('supadata: no zh ' + JSON.stringify(supaDbg).slice(0, 120));
        })),
      ];
      if (geminiPromise) tier3.push(geminiPromise);
      try {
        const t3 = await withCap(Promise.any(tier3), isMockEnv ? 9500 : 4600, 'TIER3');
        if (t3 && isMostlyChinese(t3.sentences)) winner = t3;
      } catch {}
      debugSources.push(...supaDbg);
    }

    if (winner && isMostlyChinese(winner.sentences)) {
      const mergedWinnerSents = normalizeAndMergeChineseSegments(winner.sentences);
      if (isMostlyChinese(mergedWinnerSents)) {
        winner = { ...winner, sentences: mergedWinnerSents, version: 3 };
      }
      memCache.set(videoId, { ...winner, originSource: winner.source || 'extract' });
      await saveCachedTranscript({
        videoId,
        title: winner.title || '',
        lang: winner.lang || 'zh-Hans',
        sentences: winner.sentences,
        source: winner.source || 'extract',
      });
      const updatedQuota = isCuratedLibrary ? null : await recordVideoUsage(req, videoId);
      res.setHeader('X-Transcript-Source', winner.source || 'extract');
      return res.status(200).json(updatedQuota ? { ...winner, quota: updatedQuota } : { ...winner, curated: true });
    }

    if (noCaptions) {
      return res.status(404).json({
        error: 'Video này không có bất kỳ phụ đề nào trên YouTube (kể cả phụ đề tự động) nên không dịch sang tiếng Trung được. Hãy dùng tab "Tải MP3/MP4" để AI nghe và tạo phụ đề, hoặc tab "Dán bản chép lời".',
        code: 'NO_CAPTIONS',
        debugSources,
      });
    }
    return res.status(502).json({
      error: 'Tất cả nguồn lấy phụ đề miễn phí đều đang bị YouTube giới hạn tạm thời với video này. Hãy cấu hình backend Render/Cloudflare Tunnel, thử lại sau ít phút, hoặc dùng tab "Tải MP3/MP4" / "Dán bản chép lời".',
      code: 'ALL_SOURCES_BLOCKED',
      debugSources,
    });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err), code: 'INTERNAL' });
  }
}
