// ============================================================================
// CoroPinyin YouTube Transcript Extractor v6.0 (<8.5s SLA • 10,000+ Users Scale)
// ----------------------------------------------------------------------------
// Key Upgrades in v6.0:
// 1. In-Flight Request Coalescing (`inflightMap`) + Supabase Shared Cache v4:
//    10,000 users sharing popular videos hit <100ms cache with 0 YouTube load.
// 2. Full 5-Client InnerTube Parallel Race (`ANDROID_VR`, `TVHTML5_SIMPLY_EMBEDDED`,
//    `WEB_EMBEDDED_PLAYER`, `IOS`, `ANDROID`) — fixes old `.slice(0, 2)` bug!
// 3. Prioritizes `fmt=json3` first to preserve exact word-level `tOffsetMs`
//    timestamps (`words: [{ w, s, e }]`) for 100% last-word cut precision.
// 4. Strict <8.5s wall-clock budget (safe on Vercel Hobby 10s & Fluid 60s):
//    Races InnerTube + Consent-Bypassed WatchPage + Render Backend + Piped/Invidious
//    immediately at t=0, with staggered Supadata `mode=auto` rescue at t=1.4s.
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

const CACHE_SCHEMA_VERSION = 4;
const UA_BROWSER =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const YT_CONSENT_COOKIE = 'CONSENT=YES+cb.20210328-17-p0.en+FX+999; PREF=hl=zh-CN';

class NoCaptionsError extends Error {
  constructor() {
    super('NO_CAPTIONS');
    this.code = 'NO_CAPTIONS';
  }
}

function buildTimedTextUrls(baseUrl) {
  const clean = String(baseUrl || '').replace(/&fmt=srv[123]\b/g, '');
  if (!clean) return [];
  if (clean.includes('timedtext') || clean.includes('youtube.com/api')) {
    const withJson3 = /[?&]fmt=/.test(clean)
      ? clean.replace(/([?&]fmt=)[^&]+/, '$1json3')
      : `${clean}${clean.includes('?') ? '&' : '?'}fmt=json3`;
    return withJson3 !== clean ? [withJson3, clean] : [clean];
  }
  return [clean];
}

async function fetchTrackPayload(baseUrl, timeoutMs = 4200, userAgent = UA_BROWSER) {
  // Prefer `fmt=json3` FIRST so we capture exact word-level `tOffsetMs` timestamps!
  const attempts = buildTimedTextUrls(baseUrl);
  for (const url of attempts) {
    try {
      const r = await fetch(url, {
        headers: {
          'User-Agent': userAgent,
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Cookie: YT_CONSENT_COOKIE,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) continue;
      const raw = (await r.text()).trim();
      if (!raw || raw.length < 10) continue;
      if (/^<(?:!doctype|html)\b/i.test(raw)) continue;
      if (raw.startsWith('{')) {
        try {
          const parsed = parseJson3(JSON.parse(raw));
          if (parsed.length) return parsed;
        } catch {}
      }
      const parsed = parseVttOrXml(raw);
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
  const r = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=zh-CN`, {
    headers: {
      'User-Agent': UA_BROWSER,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Cookie: YT_CONSENT_COOKIE,
    },
    signal: AbortSignal.timeout(3500),
  });
  if (!r.ok) throw new Error('watch page status ' + r.status);
  const html = await r.text();
  const m = html.match(/"INNERTUBE_API_KEY":\s*"([a-zA-Z0-9_-]+)"/);
  if (!m) throw new Error('no innertube key');
  cachedInnertubeKey = m[1];
  cachedInnertubeKeyAt = Date.now();
  return cachedInnertubeKey;
}

const INNERTUBE_CLIENTS = [
  {
    clientName: 'ANDROID_VR',
    clientVersion: '1.65.10',
    androidSdkVersion: 32,
    osName: 'Android',
    osVersion: '12L',
    hl: 'zh-CN',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  },
  {
    clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    clientVersion: '2.0',
    hl: 'zh-CN',
    embedded: true,
    ua: UA_BROWSER,
  },
  {
    clientName: 'WEB_EMBEDDED_PLAYER',
    clientVersion: '1.20250312.01.00',
    hl: 'zh-CN',
    embedded: true,
    ua: UA_BROWSER,
  },
  {
    clientName: 'IOS',
    clientVersion: '20.10.4',
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
    hl: 'zh-CN',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
  },
  {
    clientName: 'ANDROID',
    clientVersion: '20.10.38',
    androidSdkVersion: 34,
    osName: 'Android',
    osVersion: '14',
    hl: 'zh-CN',
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
  },
];

async function innertubePlayer(videoId, apiKey, client, timeoutMs = 3800) {
  const endpoint = apiKey
    ? `https://www.youtube.com/youtubei/v1/player?key=${apiKey}&prettyPrint=false`
    : 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
  const { ua, embedded, ...clientCtx } = client;
  const context = { client: clientCtx };
  if (embedded) {
    context.thirdParty = { embedUrl: `https://www.youtube.com/embed/${videoId}` };
  }
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': ua || UA_BROWSER,
      Origin: 'https://www.youtube.com',
      Referer: `https://www.youtube.com/watch?v=${videoId}`,
      Cookie: YT_CONSENT_COOKIE,
    },
    body: JSON.stringify({
      context,
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error('player status ' + r.status);
  const data = await r.json();
  const play = data?.playabilityStatus?.status;
  if (play && play !== 'OK') throw new Error('playability ' + play);
  return data;
}

function isSegmentStrongZh(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  if (!compact) return false;
  const hanzi = (compact.match(/[\u4e00-\u9fff]/g) || []).length;
  return hanzi > 0 && hanzi / compact.length >= 0.4;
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
      out[i] = { ...seg, vi: seg.vi || '' };
    } else {
      const cleaned = String(seg?.hz || '').replace(/[\r\n]+/g, ' ').trim();
      if (cleaned) todo.push({ idx: i, seg, text: cleaned });
    }
  }

  if (todo.length) {
    const translated = await translateBatchLines(
      todo.map(t => t.text),
      sl,
      'zh-CN'
    );
    const keepVi = sl.toLowerCase().startsWith('vi');
    for (let k = 0; k < todo.length; k++) {
      const zh = translated[k];
      if (zh) {
        const { idx, seg, text } = todo[k];
        out[idx] = {
          start: seg.start,
          end: seg.end,
          ...(seg.lastWordEnd ? { lastWordEnd: seg.lastWordEnd } : {}),
          hz: zh,
          vi: keepVi ? text : seg.vi || '',
        };
      }
    }
  }
  return out.filter(Boolean);
}

async function extractFromTracks(videoId, title, tracks, sourcePrefix, ua, timeoutMs = 3800) {
  const zhTrack = pickBestChineseTrack(tracks);
  if (zhTrack && (zhTrack.baseUrl || zhTrack.url)) {
    const trackUrl = zhTrack.baseUrl || zhTrack.url;
    const sentences = normalizeSentences(await fetchTrackPayload(trackUrl, timeoutMs, ua));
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
  if (anyTrack && (anyTrack.baseUrl || anyTrack.url)) {
    const cleanBase = String(anyTrack.baseUrl || anyTrack.url).replace(/&fmt=srv[123]\b/g, '');
    const sep = cleanBase.includes('?') ? '&' : '?';

    // Try YouTube built-in server translation (`tlang=zh-Hans`) AND raw track in parallel!
    const [tlangSegs, rawSegs] = await Promise.all([
      cleanBase.includes('timedtext')
        ? fetchTrackPayload(`${cleanBase}${sep}tlang=zh-Hans`, timeoutMs, ua).catch(() => [])
        : Promise.resolve([]),
      fetchTrackPayload(cleanBase, timeoutMs, ua).catch(() => []),
    ]);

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
    }

    const normTlang = normalizeSentences(tlangSegs);
    if (isMostlyChinese(normTlang)) {
      return {
        title,
        lang: 'zh-Hans',
        sentences: normTlang,
        source: `${sourcePrefix}-tlang-${trackLang(anyTrack) || 'auto'}`,
      };
    }

    if (rawSegs.length) {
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

async function tryInnerTubeAllClients(videoId) {
  let sawTracks = false;
  let anyClientOk = false;

  const runClient = async (client, apiKey = '') => {
    const data = await innertubePlayer(videoId, apiKey, client, 3800);
    anyClientOk = true;
    const title = data?.videoDetails?.title || '';
    const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    if (!tracks.length) throw new Error('no tracks');
    sawTracks = true;
    const hit = await extractFromTracks(
      videoId,
      title,
      tracks,
      `innertube-${client.clientName.toLowerCase()}`,
      client.ua || UA_BROWSER,
      3600
    );
    if (hit) return hit;
    throw new Error('innertube: no usable zh track');
  };

  // Race ALL 5 clients simultaneously (including ANDROID_VR & TV_EMBEDDED!)
  try {
    return await Promise.any(INNERTUBE_CLIENTS.map(c => runClient(c, '')));
  } catch {}

  if (!sawTracks) {
    try {
      const apiKey = await getInnertubeKey(videoId);
      return await Promise.any(INNERTUBE_CLIENTS.slice(0, 3).map(c => runClient(c, apiKey)));
    } catch {}
  }

  if (!sawTracks && anyClientOk) throw new NoCaptionsError();
  throw new Error('innertube: all clients blocked or no zh');
}

async function tryWatchPageCaptions(videoId) {
  const r = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=zh-CN&bpctr=9999999999&has_verified=1`, {
    headers: {
      'User-Agent': UA_BROWSER,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Cookie: YT_CONSENT_COOKIE,
    },
    signal: AbortSignal.timeout(3800),
  });
  if (!r.ok) throw new Error('watch status ' + r.status);
  const html = await r.text();
  if (cachedInnertubeKey === '') {
    const km = html.match(/"INNERTUBE_API_KEY":\s*"([a-zA-Z0-9_-]+)"/);
    if (km) {
      cachedInnertubeKey = km[1];
      cachedInnertubeKeyAt = Date.now();
    }
  }
  const marker = '"captionTracks":';
  const idx = html.indexOf(marker);
  if (idx === -1) throw new Error('watch: no captionTracks');
  const start = html.indexOf('[', idx);
  if (start === -1) throw new Error('watch: bad captionTracks');
  let depth = 0;
  let end = -1;
  for (let i = start; i < Math.min(html.length, start + 40000); i++) {
    const ch = html[i];
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end === -1) throw new Error('watch: unclosed captionTracks');
  const tracks = JSON.parse(html.slice(start, end));
  if (!Array.isArray(tracks) || !tracks.length) throw new Error('watch: empty tracks');
  const titleM = html.match(/<title>(.*?)<\/title>/i);
  const title = titleM ? titleM[1].replace(/\s*-\s*YouTube\s*$/i, '').trim() : '';
  const hit = await extractFromTracks(videoId, title, tracks, 'watch-page', UA_BROWSER, 3600);
  if (hit) return hit;
  throw new Error('watch: no usable zh');
}

const PIPED_HOSTS = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.in.projectsegfau.lt',
];

const SEED_INVIDIOUS_HOSTS = [
  'https://inv.nadeko.net',
  'https://yewtu.be',
  'https://yt.chocolatemoo53.com',
];

async function tryInvidious(videoId, host) {
  const r = await fetch(`${host}/api/v1/captions/${videoId}`, {
    headers: { Accept: 'application/json', 'User-Agent': UA_BROWSER },
    signal: AbortSignal.timeout(3800),
  });
  if (!r.ok) throw new Error('invidious status ' + r.status);
  const d = await r.json();
  const caps = Array.isArray(d?.captions) ? d.captions : [];
  const chosen = pickBestChineseTrack(caps) || pickBestAnyTrack(caps);
  if (!chosen || !chosen.url) throw new Error('no invidious captions');
  const capUrl = chosen.url.startsWith('http') ? chosen.url : `${host}${chosen.url}`;
  const lang = trackLang(chosen);
  const rawSegs = await fetchTrackPayload(capUrl, 3800);
  if (!rawSegs.length) throw new Error('invidious empty');

  if (/^(zh|cmn|yue)/i.test(lang)) {
    const sentences = normalizeSentences(rawSegs);
    if (isMostlyChinese(sentences)) {
      return { title: '', lang: lang || 'zh-Hans', sentences, source: 'invidious' };
    }
  }
  const embedded = normalizeSentences(extractEmbeddedChineseSegments(rawSegs));
  if (isMostlyChinese(embedded)) {
    return { title: '', lang: 'zh-Hans', sentences: embedded, source: 'invidious-embedded-zh' };
  }
  const zhSegs = normalizeSentences(await translateSegmentsToZh(rawSegs, lang));
  if (isMostlyChinese(zhSegs)) {
    return { title: '', lang: 'zh-Hans', sentences: zhSegs, source: `invidious-tx-${lang || 'auto'}` };
  }
  throw new Error('invidious not zh');
}

async function tryPiped(videoId, host) {
  const r = await fetch(`${host}/streams/${videoId}`, {
    headers: { Accept: 'application/json', 'User-Agent': UA_BROWSER },
    signal: AbortSignal.timeout(3800),
  });
  if (!r.ok) throw new Error('piped status ' + r.status);
  const d = await r.json();
  const subs = Array.isArray(d?.subtitles) ? d.subtitles : [];
  if (!subs.length) throw new Error('no piped subs');

  const zhChosen = pickBestChineseTrack(subs);
  if (zhChosen && zhChosen.url) {
    const sentences = normalizeSentences(await fetchTrackPayload(zhChosen.url, 3800));
    if (isMostlyChinese(sentences)) {
      return { title: d.title || '', lang: trackLang(zhChosen) || 'zh-Hans', sentences, source: 'piped' };
    }
  }
  const anyChosen = pickBestAnyTrack(subs);
  if (anyChosen && anyChosen.url) {
    const rawSegs = await fetchTrackPayload(anyChosen.url, 3800);
    if (rawSegs.length) {
      const embedded = normalizeSentences(extractEmbeddedChineseSegments(rawSegs));
      if (isMostlyChinese(embedded)) {
        return { title: d.title || '', lang: 'zh-Hans', sentences: embedded, source: 'piped-embedded-zh' };
      }
      const lang = trackLang(anyChosen);
      const zhSegs = normalizeSentences(await translateSegmentsToZh(rawSegs, lang));
      if (isMostlyChinese(zhSegs)) {
        return { title: d.title || '', lang: 'zh-Hans', sentences: zhSegs, source: `piped-gtx-${lang || 'auto'}` };
      }
    }
  }
  throw new Error('piped not zh');
}

function customBackendBases() {
  return (process.env.CUSTOM_TRANSCRIPT_BACKEND_URL || '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(s => s.startsWith('https://') || s.startsWith('http://'));
}

async function tryCustomBackend(videoId, base, timeoutMs = 5200) {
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
    source: d.source || 'render-backend',
  };
}

/**
 * Supadata Single-Round Fast Extractor (<4.5s native, <6.5s auto-generate)
 * Eliminates the old 3x4.5s = 13.5s sequential bottleneck!
 */
async function trySupadataFast(videoId, extraKey = '', allowGenerate = true) {
  const rawKeys = [extraKey, ...(process.env.SUPADATA_API_KEY || '').split(',')]
    .map(k => k.trim())
    .filter(Boolean);
  if (!rawKeys.length) throw new Error('no supadata key');

  const parseSupa = d => {
    const list = Array.isArray(d?.content) ? d.content : [];
    const rawItems = list.map(it => {
      const start = Math.round(((Number(it.offset) || 0) / 1000) * 1000) / 1000;
      const dur = Math.max(0.35, (Number(it.duration) || 2200) / 1000);
      return {
        start,
        end: Math.round((start + dur) * 1000) / 1000,
        hz: String(it.text || ''),
      };
    });
    return normalizeSentences(rawItems);
  };

  for (const key of rawKeys) {
    try {
      // Fire zh-Hans AND default track discovery in parallel so we NEVER pay sequential latency!
      const modeParam = allowGenerate ? '&mode=auto' : '&mode=native';
      const [rZh, rAny] = await Promise.allSettled([
        fetch(
          `https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&lang=zh-Hans&text=false&mode=native`,
          { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(3800) }
        ),
        fetch(
          `https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&text=false${modeParam}`,
          { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(4500) }
        ),
      ]);

      // 1. Check direct zh-Hans native response
      if (rZh.status === 'fulfilled' && rZh.value.ok) {
        const dZh = await rZh.value.json().catch(() => null);
        if (dZh) {
          const sents = parseSupa(dZh);
          if (isMostlyChinese(sents)) {
            return { title: '', lang: dZh.lang || 'zh-Hans', sentences: sents, source: `supadata-${dZh.lang || 'zh-Hans'}` };
          }
          // Check if `availableLangs` lists `zh-CN`, `zh-TW`, `zh`, `zh-Hant`, etc.
          const avail = Array.isArray(dZh.availableLangs) ? dZh.availableLangs : [];
          const exactZh =
            avail.find(a => /^zh-cn$/i.test(a)) ||
            avail.find(a => /^zh$/i.test(a)) ||
            avail.find(a => /^zh-tw$/i.test(a)) ||
            avail.find(a => /^zh-hant$/i.test(a)) ||
            avail.find(a => /^(zh|cmn|yue)/i.test(a));
          if (exactZh) {
            const rEx = await fetch(
              `https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&lang=${encodeURIComponent(exactZh)}&text=false`,
              { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(3400) }
            );
            if (rEx.ok) {
              const dEx = await rEx.json().catch(() => null);
              const exSents = parseSupa(dEx);
              if (isMostlyChinese(exSents)) {
                return { title: '', lang: exactZh, sentences: exSents, source: `supadata-${exactZh}` };
              }
            }
          }
        }
      }

      // 2. Check `rAny` (either native fallback track OR async `jobId` for videos without CC)
      if (rAny.status === 'fulfilled') {
        const resp = rAny.value;
        if (resp.status === 401 || resp.status === 402 || resp.status === 403 || resp.status === 429) {
          continue;
        }
        if (resp.ok || resp.status === 202) {
          let dAny = await resp.json().catch(() => null);
          if (dAny?.jobId && !Array.isArray(dAny?.content)) {
            const deadline = Date.now() + 4200;
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 850));
              const rPoll = await fetch(
                `https://api.supadata.ai/v1/transcript/${encodeURIComponent(dAny.jobId)}`,
                { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(3000) }
              );
              if (!rPoll.ok) break;
              const dPoll = await rPoll.json().catch(() => null);
              if (dPoll?.status === 'completed' || Array.isArray(dPoll?.content)) {
                dAny = dPoll;
                break;
              }
              if (dPoll?.status === 'failed') break;
            }
          }

          if (dAny && Array.isArray(dAny.content) && dAny.content.length) {
            const avail = Array.isArray(dAny.availableLangs) ? dAny.availableLangs : [];
            const exactZh =
              avail.find(a => /^zh-hans$/i.test(a)) ||
              avail.find(a => /^zh-cn$/i.test(a)) ||
              avail.find(a => /^zh$/i.test(a)) ||
              avail.find(a => /^(zh|cmn|yue)/i.test(a));
            if (exactZh && !/^(zh|cmn|yue)/i.test(dAny.lang || '')) {
              const rEx = await fetch(
                `https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&lang=${encodeURIComponent(exactZh)}&text=false`,
                { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(3200) }
              );
              if (rEx.ok) {
                const exSents = parseSupa(await rEx.json().catch(() => ({})));
                if (isMostlyChinese(exSents)) {
                  return { title: '', lang: exactZh, sentences: exSents, source: `supadata-${exactZh}` };
                }
              }
            }

            const sents = parseSupa(dAny);
            if (isMostlyChinese(sents)) {
              return { title: '', lang: dAny.lang || 'zh-Hans', sentences: sents, source: `supadata-${dAny.lang || 'auto'}` };
            }
            if (sents.length) {
              const embedded = normalizeSentences(extractEmbeddedChineseSegments(sents));
              if (isMostlyChinese(embedded)) {
                return { title: '', lang: 'zh-Hans', sentences: embedded, source: 'supadata-embedded-zh' };
              }
              const zhSegs = normalizeSentences(await translateSegmentsToZh(sents, dAny.lang || 'auto'));
              if (isMostlyChinese(zhSegs)) {
                return { title: '', lang: 'zh-Hans', sentences: zhSegs, source: `supadata-gtx-${dAny.lang || 'auto'}` };
              }
            }
          }
        }
      }
    } catch {}
  }
  throw new Error('supadata: no usable transcript');
}

async function tryGeminiYouTubeExtract(videoId, startSec = 0, endSec = 75) {
  const keys = String(process.env.GEMINI_API_KEY || '')
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);
  if (!keys.length) throw new Error('no gemini key');

  const s0 = Math.max(0, Math.floor(Number(startSec) || 0));
  const s1 = Math.max(s0 + 30, Math.floor(Number(endSec) || s0 + 75));
  const prompt =
    `Transcribe this Mandarin Chinese YouTube video (${s0}s to ${s1}s) accurately sentence by sentence. ` +
    `Return ONLY a JSON array of tuples: [[startSec, endSec, "简体中文原句", "Nghĩa tiếng Việt"], ...]. ` +
    `Ensure endSec covers the complete pronunciation of the final word of each sentence.`;

  const callModel = async (apiKey, model, timeoutMs = 6800) => {
    const generationConfig = {
      responseMimeType: 'application/json',
      temperature: 0.1,
      maxOutputTokens: 1400,
    };
    if (model.startsWith('gemini-2.5')) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  fileData: { mimeType: 'video/*', fileUri: `https://www.youtube.com/watch?v=${videoId}` },
                  videoMetadata: { startOffset: `${s0}s`, endOffset: `${s1}s`, fps: 0.5 },
                },
                { text: prompt },
              ],
            },
          ],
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
    if (!Array.isArray(parsed) || !parsed.length) throw new Error('gemini empty');

    const mapped = parsed
      .map(item =>
        Array.isArray(item)
          ? { start: Number(item[0]) || 0, end: Number(item[1]) || 0, hz: String(item[2] || '').trim(), vi: String(item[3] || '').trim() }
          : { start: Number(item?.start) || 0, end: Number(item?.end) || 0, hz: String(item?.hz || item?.text || '').trim(), vi: String(item?.vi || '').trim() }
      )
      .filter(x => x.hz);
    if (!mapped.length) throw new Error('gemini no mapped');

    const maxRawEnd = Math.max(...mapped.map(x => x.end || x.start));
    const needsOffset = s0 > 0 && maxRawEnd <= s1 - s0 + 5;
    const adjusted = mapped.map(x => {
      const st = needsOffset ? x.start + s0 : x.start;
      const en = needsOffset ? x.end + s0 : x.end;
      return { start: Math.max(s0, st), end: Math.max(Math.max(s0, st) + 0.5, en), hz: x.hz, vi: x.vi };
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
        callModel(apiKey, 'gemini-2.5-flash-lite', 6800),
        callModel(apiKey, 'gemini-2.0-flash', 6800),
      ]);
    } catch {}
  }
  throw new Error('gemini failed');
}

const memCache = new Map();
const inflightMap = new Map();

export function clearTranscriptMemoryCache() {
  memCache.clear();
  inflightMap.clear();
}

function withGeminiContinuation(payload) {
  if (!payload) return payload;
  if (payload.source === 'gemini-youtube-ai' && payload.partial !== false) {
    const maxEnd = Array.isArray(payload.sentences) && payload.sentences.length
      ? Math.max(...payload.sentences.map(s => Number(s.end) || 0))
      : 75;
    return {
      ...payload,
      partial: true,
      nextStartSec: payload.nextStartSec || Math.ceil(maxEnd),
    };
  }
  return payload;
}

async function getCachedHit(videoId, forceRefresh = false) {
  if (forceRefresh) return null;
  const memHit = memCache.get(videoId);
  if (memHit && memHit.version === CACHE_SCHEMA_VERSION && isMostlyChinese(memHit.sentences)) {
    return withGeminiContinuation(memHit);
  }
  const dbHit = await getCachedTranscript(videoId);
  if (dbHit && isMostlyChinese(dbHit.sentences)) {
    if (dbHit.version === CACHE_SCHEMA_VERSION) {
      memCache.set(videoId, dbHit);
      return withGeminiContinuation(dbHit);
    }
    // Re-normalize legacy v1..v3 cached entries with v6 non-clipping engine
    const clean = normalizeAndMergeChineseSegments(dbHit.sentences);
    if (isMostlyChinese(clean)) {
      const upgraded = { ...dbHit, sentences: clean, version: CACHE_SCHEMA_VERSION };
      memCache.set(videoId, upgraded);
      return withGeminiContinuation(upgraded);
    }
  }
  return null;
}

async function executeMasterExtraction(videoId, clientSupadataKey = '') {
  // Coalesce concurrent requests for the same videoId across 10,000 users!
  if (inflightMap.has(videoId)) {
    return inflightMap.get(videoId);
  }

  const job = (async () => {
    const bases = customBackendBases();
    let sawNoCaptions = false;

    const wrapDiag = p =>
      p.catch(err => {
        if (err?.code === 'NO_CAPTIONS') sawNoCaptions = true;
        throw err;
      });

    // Wave 1 (t = 0ms): All free, ultra-fast native caption extractors race simultaneously!
    const wave1Tasks = [
      wrapDiag(tryInnerTubeAllClients(videoId)),
      wrapDiag(tryWatchPageCaptions(videoId)),
      ...bases.map(b => wrapDiag(tryCustomBackend(videoId, b, 5200))),
      ...PIPED_HOSTS.slice(0, 2).map(h => wrapDiag(tryPiped(videoId, h))),
      ...SEED_INVIDIOUS_HOSTS.slice(0, 2).map(h => wrapDiag(tryInvidious(videoId, h))),
    ];

    // Wave 2 (staggered at t = 1350ms so free Wave 1 wins 0-cost whenever unblocked,
    // while still finishing well inside our <8.5s total budget!)
    const delayedSupadata = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        trySupadataFast(videoId, clientSupadataKey, true).then(resolve, reject);
      }, 1350);
      if (typeof t?.unref === 'function') t.unref();
    });

    const delayedGemini = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        tryGeminiYouTubeExtract(videoId, 0, 75).then(resolve, reject);
      }, 1600);
      if (typeof t?.unref === 'function') t.unref();
    });

    // Hard 8.4s ceiling so Vercel NEVER hits a 10s serverless timeout
    const overallDeadline = new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error('EXTRACTION_DEADLINE_8400MS')), 8400);
      if (typeof t?.unref === 'function') t.unref();
    });

    const winner = await Promise.race([
      Promise.any([...wave1Tasks, delayedSupadata, delayedGemini]),
      overallDeadline,
    ]).catch(err => {
      if (sawNoCaptions) {
        const nc = new NoCaptionsError();
        throw nc;
      }
      throw err;
    });

    const cleanSentences = normalizeAndMergeChineseSegments(winner.sentences || []);
    if (!isMostlyChinese(cleanSentences)) {
      throw new NoCaptionsError();
    }

    const payload = {
      videoId,
      title: String(winner.title || '').slice(0, 300),
      lang: String(winner.lang || 'zh-Hans').slice(0, 32),
      sentences: cleanSentences,
      source: String(winner.source || 'coropinyin-v6'),
      version: CACHE_SCHEMA_VERSION,
      ...(winner.partial ? { partial: true, nextStartSec: winner.nextStartSec || 75 } : {}),
    };

    memCache.set(videoId, payload);
    // Persist asynchronously/safely so 10,000 users get <100ms instant load next time
    saveCachedTranscript(payload).catch(() => {});
    return payload;
  })();

  inflightMap.set(videoId, job);
  try {
    return await job;
  } finally {
    inflightMap.delete(videoId);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');

  try {
    const body =
      req.method === 'POST'
        ? typeof req.body === 'string'
          ? JSON.parse(req.body || '{}')
          : req.body || {}
        : {};
    const videoId = String((req.query && req.query.v) || body.videoId || '').trim();
    const mode = String((req.query && req.query.mode) || body.mode || '')
      .trim()
      .toLowerCase();
    const forceRefresh = String((req.query && req.query.refresh) || body.refresh || '') === '1';
    const clientSupadataKey = String(body.supadataKey || '').trim();

    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      return res.status(400).json({ error: 'Link YouTube không hợp lệ', code: 'BAD_LINK' });
    }

    // 1. Server-side Quota Check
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

    // Fast Mode A: `check` -> instant quota + shared cache probe (<120ms)
    if (mode === 'check') {
      const hit = await getCachedHit(videoId, forceRefresh);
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

    // Fast Mode B: `commit_client` -> validate & persist residential browser transcript to shared cache
    if (mode === 'commit_client') {
      const rawSents = Array.isArray(body.sentences) ? body.sentences.slice(0, 1000) : [];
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
        source: String(body.source || 'browser-residential').slice(0, 64),
        version: CACHE_SCHEMA_VERSION,
      };
      memCache.set(videoId, payload);
      await saveCachedTranscript(payload);
      const updatedQuota = isCuratedLibrary ? null : await recordVideoUsage(req, videoId);
      res.setHeader('X-Transcript-Source', payload.source);
      return res.status(200).json({
        ...payload,
        ok: true,
        cached: true,
        curated: isCuratedLibrary,
        quota: updatedQuota,
      });
    }

    // Fast Mode C: `extend_gemini` -> extract next slice [startSec, endSec] and merge into cache
    if (mode === 'extend_gemini') {
      const s0 = Math.max(0, Math.floor(Number(body.startSec) || 75));
      const s1 = Math.max(s0 + 30, Math.floor(Number(body.endSec) || s0 + 120));
      const existing = await getCachedHit(videoId, false);
      const prevSents = Array.isArray(existing?.sentences) ? existing.sentences : [];
      let slice = null;
      try {
        slice = await tryGeminiYouTubeExtract(videoId, s0, s1);
      } catch {}
      if (!slice || !slice.sentences.length) {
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
        source: existing?.source || 'gemini-youtube-ai',
        version: CACHE_SCHEMA_VERSION,
        partial: !!slice.partial,
        nextStartSec: slice.nextStartSec || s1,
      };
      memCache.set(videoId, updatedPayload);
      await saveCachedTranscript(updatedPayload);
      return res.status(200).json(updatedPayload);
    }

    // Standard Full Extraction: Layer 0 Cache -> Coalesced Parallel Race (<8.5s)
    const hit = await getCachedHit(videoId, forceRefresh);
    if (hit) {
      const updatedQuota = isCuratedLibrary ? null : await recordVideoUsage(req, videoId);
      res.setHeader('X-Transcript-Source', `${hit.source || 'supabase'}-cache`);
      return res.status(200).json(
        updatedQuota
          ? { ...hit, cached: true, quota: updatedQuota }
          : { ...hit, cached: true, curated: true }
      );
    }

    const extracted = await executeMasterExtraction(videoId, clientSupadataKey);
    const updatedQuota = isCuratedLibrary ? null : await recordVideoUsage(req, videoId);
    res.setHeader('X-Transcript-Source', extracted.source);
    return res.status(200).json(
      updatedQuota ? { ...extracted, quota: updatedQuota } : { ...extracted, curated: isCuratedLibrary }
    );
  } catch (err) {
    const isNoCap = err?.code === 'NO_CAPTIONS';
    const status = isNoCap ? 404 : 502;
    return res.status(status).json({
      error: isNoCap
        ? 'Video YouTube này không bật phụ đề (CC) tiếng Trung/Anh hoặc là phụ đề cứng gắn chết vào hình. Hãy thử video có nút [CC] trên YouTube!'
        : 'Tất cả kênh lấy phụ đề tự động đang bận hoặc video bị giới hạn vùng. Vui lòng bấm Thử lại hoặc dán nội dung phụ đề vào tab Dán Phụ Đề Thủ Công.',
      code: isNoCap ? 'NO_CAPTIONS' : 'ALL_SOURCES_BLOCKED',
      detail: String(err?.message || err),
    });
  }
}
