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
  isMostlyChinese,
  normalizeSentences,
  parseJson3,
  parseVttOrXml,
  pickBestAnyTrack,
  pickBestChineseTrack,
  trackLang,
} from '../lib/transcript_utils.js';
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

async function translateSingleGtx(text, sl) {
  const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return '';
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=zh-CN&dt=t&q=${encodeURIComponent(clean)}`;
    const r = await fetch(url, {
      headers: { 'User-Agent': UA_BROWSER },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return '';
    const data = await r.json();
    return Array.isArray(data?.[0]) ? data[0].map(s => s?.[0] || '').join('').trim() : '';
  } catch {
    return '';
  }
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
      out[i] = { start: seg.start, end: seg.end, hz: seg.hz };
    } else {
      const cleaned = String(seg?.hz || '').replace(/[\r\n]+/g, ' ').trim();
      if (cleaned) todo.push({ idx: i, seg, text: cleaned });
    }
  }

  const chunks = [];
  for (let i = 0; i < todo.length; i += 10) {
    chunks.push(todo.slice(i, i + 10));
  }

  let next = 0;
  async function worker() {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      let mapped = null;
      try {
        const joined = chunk.map(c => c.text).join('\n');
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=zh-CN&dt=t&q=${encodeURIComponent(joined)}`;
        const r = await fetch(url, {
          headers: { 'User-Agent': UA_BROWSER },
          signal: AbortSignal.timeout(8000),
        });
        if (r.ok) {
          const data = await r.json();
          const full = Array.isArray(data?.[0]) ? data[0].map(s => s?.[0] || '').join('') : '';
          const lines = full.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          if (lines.length === chunk.length) {
            mapped = lines;
          }
        }
      } catch {}

      if (mapped) {
        for (let k = 0; k < chunk.length; k++) {
          const { idx, seg } = chunk[k];
          out[idx] = { start: seg.start, end: seg.end, hz: mapped[k] };
        }
      } else {
        for (const item of chunk) {
          const zh = await translateSingleGtx(item.text, sl);
          if (zh) out[item.idx] = { start: item.seg.start, end: item.seg.end, hz: zh };
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(6, chunks.length || 1) }, worker));
  return out.filter(Boolean);
}

async function tryInnerTubeWithKey(videoId) {
  let lastErr = null;
  let sawTracks = false;
  let anyClientOk = false;
  let triedGtxFallback = false;

  async function runClients(apiKey) {
    for (const client of INNERTUBE_CLIENTS) {
      try {
        const data = await innertubePlayer(videoId, apiKey, client);
        anyClientOk = true;
        const title = data?.videoDetails?.title || '';
        const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
        if (!tracks.length) continue;
        sawTracks = true;
        const ua = client.ua || UA_BROWSER;

        const zhTrack = pickBestChineseTrack(tracks);
        if (zhTrack && zhTrack.baseUrl) {
          const sentences = normalizeSentences(await fetchTrackPayload(zhTrack.baseUrl.replace('&fmt=srv3', ''), 9000, ua));
          if (isMostlyChinese(sentences)) {
            return {
              title,
              lang: trackLang(zhTrack) || 'zh-Hans',
              sentences,
              source: `innertube-${client.clientName.toLowerCase()}`,
            };
          }
        }

        const anyTrack = pickBestAnyTrack(tracks);
        if (anyTrack && anyTrack.baseUrl) {
          const cleanBase = anyTrack.baseUrl.replace('&fmt=srv3', '');
          const sep = cleanBase.includes('?') ? '&' : '?';
          const sentences = normalizeSentences(
            await fetchTrackPayload(`${cleanBase}${sep}tlang=zh-Hans`, 9000, ua)
          );
          if (isMostlyChinese(sentences)) {
            return {
              title,
              lang: 'zh-Hans',
              sentences,
              source: `innertube-tlang-${trackLang(anyTrack) || 'auto'}`,
            };
          }
          if (!triedGtxFallback) {
            triedGtxFallback = true;
            const rawSegs = await fetchTrackPayload(cleanBase, 9000, ua);
            if (rawSegs.length) {
              const zhSegs = normalizeSentences(await translateSegmentsToZh(rawSegs, trackLang(anyTrack)));
              if (isMostlyChinese(zhSegs)) {
                return {
                  title,
                  lang: 'zh-Hans',
                  sentences: zhSegs,
                  source: `innertube-gtx-${trackLang(anyTrack) || 'auto'}-to-zh`,
                };
              }
            }
          }
        }
      } catch (e) {
        lastErr = e;
      }
    }
    return null;
  }

  // 1. Keyless mobile InnerTube first (zero watch-page scrape overhead)
  const keylessHit = await runClients('');
  if (keylessHit) return keylessHit;

  // 2. Retry with scraped API key only if keyless did not find any captions yet
  if (!sawTracks) {
    try {
      const apiKey = await getInnertubeKey(videoId);
      const keyedHit = await runClients(apiKey);
      if (keyedHit) return keyedHit;
    } catch (e) {
      lastErr = lastErr || e;
    }
  }

  if (!sawTracks && anyClientOk) throw new NoCaptionsError();
  if (!sawTracks && lastErr) throw lastErr;
  if (!sawTracks) throw new NoCaptionsError();
  throw lastErr || new Error('innertube: no usable zh track');
}

function customBackendBases() {
  return (process.env.CUSTOM_TRANSCRIPT_BACKEND_URL || '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(s => s.startsWith('https://') || s.startsWith('http://'));
}

async function tryCustomBackend(videoId, base) {
  const endpoints = [
    { url: `${base}/extract?videoId=${encodeURIComponent(videoId)}`, method: 'GET' },
    {
      url: `${base}/api/youtube-extract`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId, forceAi: false }),
    },
  ];
  let lastErr = new Error('custom backend failed');
  for (const ep of endpoints) {
    try {
      const r = await fetch(ep.url, {
        method: ep.method,
        headers: ep.headers,
        body: ep.body,
        signal: AbortSignal.timeout(18000),
      });
      if (!r.ok) {
        lastErr = new Error('custom backend status ' + r.status);
        continue;
      }
      const d = await r.json();
      const sentences = normalizeSentences(d?.sentences || []);
      if (!isMostlyChinese(sentences)) {
        lastErr = new Error('custom backend: not zh');
        continue;
      }
      return {
        title: d.title || '',
        lang: d.lang || 'zh-Hans',
        sentences,
        source: d.source || 'custom-unlimited-backend',
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function tryInvidious(videoId, host) {
  const r = await fetch(`${host}/api/v1/captions/${videoId}`, {
    headers: { Accept: 'application/json', 'User-Agent': UA_BROWSER },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error('invidious status ' + r.status);
  const d = await r.json();
  const caps = Array.isArray(d.captions) ? d.captions : [];
  const chosen = pickBestChineseTrack(caps) || pickBestAnyTrack(caps);
  if (!chosen || !chosen.url) throw new Error('no invidious captions');
  const capUrl = chosen.url.startsWith('http') ? chosen.url : `${host}${chosen.url}`;
  const lang = trackLang(chosen);

  if (/^(zh|cmn|yue)/i.test(lang)) {
    const sentences = normalizeSentences(await fetchTrackPayload(capUrl, 8000));
    if (isMostlyChinese(sentences)) {
      return { title: '', lang: lang || 'zh-Hans', sentences, source: 'invidious' };
    }
  }

  const rawSegs = await fetchTrackPayload(capUrl, 8000);
  if (rawSegs.length) {
    const zhSegs = normalizeSentences(await translateSegmentsToZh(rawSegs, lang));
    if (isMostlyChinese(zhSegs)) {
      return {
        title: '',
        lang: 'zh-Hans',
        sentences: zhSegs,
        source: `invidious-gtx-${lang || 'auto'}-to-zh`,
      };
    }
  }

  const tlangSep = capUrl.includes('?') ? '&' : '?';
  const tlangSegs = normalizeSentences(await fetchTrackPayload(`${capUrl}${tlangSep}tlang=zh-Hans`, 8000));
  if (isMostlyChinese(tlangSegs)) {
    return { title: '', lang: 'zh-Hans', sentences: tlangSegs, source: 'invidious-tlang' };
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

async function trySupadataZeroWaste(videoId, extraKey = '', allowGenerate = true) {
  const rawKeys = [extraKey, ...(process.env.SUPADATA_API_KEY || '').split(',')].map(k => k.trim()).filter(Boolean);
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
        signal: AbortSignal.timeout(8000),
      });
      if (r1.status === 402 || r1.status === 429 || r1.status === 401 || r1.status === 403) continue;

      if (r1.ok) {
        const d1 = await r1.json();
        const res1 = await resolveSupaPayload(d1, 'supadata');
        if (res1?.sentences) return res1;
        if (res1?.needsExactLang) {
          const rExact = await fetch(`https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&lang=${encodeURIComponent(res1.needsExactLang)}&text=false`, {
            headers: { 'x-api-key': key },
            signal: AbortSignal.timeout(8000),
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
        signal: AbortSignal.timeout(8000),
      });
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
          signal: AbortSignal.timeout(20000),
        });
        if (rg.ok) {
          let dg = await rg.json();
          if (dg?.jobId && !Array.isArray(dg?.content)) {
            const deadline = Date.now() + 20000;
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 1500));
              const rPoll = await fetch(`https://api.supadata.ai/v1/transcript/${encodeURIComponent(dg.jobId)}`, {
                headers: { 'x-api-key': key },
                signal: AbortSignal.timeout(6000),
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
    } catch {}
  }
  return null;
}

const memCache = new Map();

export function clearTranscriptMemoryCache() {
  memCache.clear();
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');

  try {
    const body = req.method === 'POST' ? (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})) : {};
    const videoId = String((req.query && req.query.v) || body.videoId || '').trim();
    const clientSupadataKey = String(body.supadataKey || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      return res.status(400).json({ error: 'Link YouTube không hợp lệ', code: 'BAD_LINK' });
    }

    // 1. Server-side Quota Check (3 free videos/day, reset 00:00 UTC+7; built-in curated library is always free)
    const isCuratedLibrary = CURATED_VIDEO_IDS.has(videoId);
    if (!isCuratedLibrary) {
      const quotaCheck = await checkVideoAllowed(req, videoId);
      if (!quotaCheck.allowed) {
        return res.status(403).json({
          error: 'Bạn đã dùng hết 3/3 video miễn phí hôm nay. Nâng cấp Premium để học vô hạn!',
          code: 'QUOTA_EXCEEDED',
          quota: quotaCheck.quota,
        });
      }
    }

    // 2. Layer 0: Shared Cache (In-memory -> Supabase Postgres `video_transcripts`)
    let winner = null;
    const memHit = memCache.get(videoId);
    if (memHit && isMostlyChinese(memHit.sentences)) {
      winner = memHit;
    } else {
      const dbHit = await getCachedTranscript(videoId);
      if (dbHit && isMostlyChinese(dbHit.sentences)) {
        memCache.set(videoId, dbHit);
        winner = dbHit;
      }
    }

    if (winner) {
      const updatedQuota = isCuratedLibrary ? null : await recordVideoUsage(req, videoId);
      res.setHeader('X-Transcript-Source', winner.source || 'supabase-cache');
      return res.status(200).json(updatedQuota ? { ...winner, quota: updatedQuota } : { ...winner, curated: true });
    }

    // 3. Layer 1 + Layer 2 raced in parallel (Custom Backend + InnerTube + Piped + Invidious)
    let noCaptions = false;
    const bases = customBackendBases();
    const racers = [
      ...bases.map(b => tryCustomBackend(videoId, b)),
      tryInnerTubeWithKey(videoId),
      tryPiped(videoId, 'https://api.piped.private.coffee'),
      tryPiped(videoId, 'https://pipedapi.kavin.rocks'),
      tryInvidious(videoId, 'https://inv.nadeko.net'),
      tryInvidious(videoId, 'https://invidious.nerdvpn.de'),
    ];
    try {
      const raceWin = await Promise.any(racers);
      if (raceWin && isMostlyChinese(raceWin.sentences)) {
        winner = raceWin;
      }
    } catch (aggErr) {
      const errs = (aggErr && aggErr.errors) || [];
      noCaptions = errs.some(e => e && e.code === 'NO_CAPTIONS');
    }

    // 4. Layer 3: Supadata zero-waste fallback (supports non-zh translate + AI generate)
    if (!winner) {
      const supaRes = await trySupadataZeroWaste(
        videoId,
        clientSupadataKey,
        process.env.SUPADATA_ALLOW_GENERATE !== 'false'
      );
      if (supaRes && isMostlyChinese(supaRes.sentences)) {
        winner = supaRes;
      }
    }

    if (winner && isMostlyChinese(winner.sentences)) {
      memCache.set(videoId, winner);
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
      });
    }
    return res.status(502).json({
      error: 'Tất cả nguồn lấy phụ đề miễn phí đều đang bị YouTube giới hạn tạm thời với video này. Hãy cấu hình backend Render/Cloudflare Tunnel, thử lại sau ít phút, hoặc dùng tab "Tải MP3/MP4" / "Dán bản chép lời".',
      code: 'ALL_SOURCES_BLOCKED',
    });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err), code: 'INTERNAL' });
  }
}
