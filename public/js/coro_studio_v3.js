/* ==========================================================================
 * CoroPinyin 3.0 Pro - Unified Frontend Upgrade Module (`coro_studio_v3.js`)
 * --------------------------------------------------------------------------
 * Integrates seamlessly with `public/index.html` & `playback_controller.js`:
 * 1. Sub-9s Dual-Race YouTube Transcript Extractor (`__fetchFromLocalBackend`):
 *    - Instant Supabase Shared Cache probe (`mode=check`, <120ms for 10k users)
 *    - Parallel race: Server v6 Multi-Engine + Residential Browser CORS Assist
 *      (Piped / Invidious from user's home IP -> `mode=commit_client`)
 * 2. Baolingo + Corodomo + NhaiHSK Studio Pro UI:
 *    - `🎬 Ẩn Video [Esc]` (zero iframe reload!), `🙈 Che Sub Gốc` (S/M/L mask)
 *    - `📜 Bản Chép` interactive sentence list with progress %, blind-mode mask
 *    - `🔗 Gộp 1–3 câu` & `🎯 Tinh chỉnh ngắt đuôi`
 *    - Dictation `Tab` word-hint peek + Corodomo Side-by-Side Mistake Diff
 *    - Shadowing 60fps Karaoke Rhythm Bar + Tone Sandhi Coach + Dual Voice Compare
 * ========================================================================== */
(function () {
  'use strict';

  const BROWSER_PIPED_HOSTS = [
    'https://pipedapi.kavin.rocks',
    'https://pipedapi.adminforge.de',
  ];
  const BROWSER_INVIDIOUS_HOSTS = [
    'https://inv.nadeko.net',
    'https://yewtu.be',
  ];

  const uiState = {
    videoHidden: false,
    hardsubMask: false,
    hardsubSize: 'md',
    blindTranscript: true,
    groupSize: 1,
    completedIndices: new Set(),
    mediaRecorder: null,
    isRecording: false,
    lastAudioUrl: '',
  };

  // Safe lexical + window state resolver (`const state = ...` in index.html lives in global lexical scope)
  function getAppState() {
    try {
      // eslint-disable-next-line no-undef
      if (typeof state !== 'undefined' && state) return state;
    } catch {}
    return window.state || null;
  }

  function hasCachedStaticTranscript(videoId) {
    try {
      // eslint-disable-next-line no-undef
      if (typeof __transcriptCache !== 'undefined' && __transcriptCache && __transcriptCache.has(videoId)) {
        return true;
      }
    } catch {}
    return !!(window.__transcriptCache && window.__transcriptCache.has(videoId));
  }

  function countCjk(str) {
    return (String(str || '').match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
  }

  function isMostlyZhClient(sents) {
    if (!Array.isArray(sents) || !sents.length) return false;
    let tot = 0;
    let zh = 0;
    for (const s of sents) {
      const c = String(s?.hz || '').replace(/\s+/g, '');
      tot += c.length;
      zh += countCjk(c);
    }
    return tot > 0 && zh / tot >= 0.25;
  }

  function parseTimeSecClient(v) {
    const s = String(v || '').trim().replace(',', '.');
    if (!s) return 0;
    if (s.endsWith('s') && !s.includes(':')) return parseFloat(s) || 0;
    const parts = s.split(':').map(Number);
    if (parts.some(n => !Number.isFinite(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
  }

  function parseCaptionRawClient(raw) {
    const txt = String(raw || '').trim();
    if (!txt) return [];
    const out = [];
    if (txt.startsWith('{')) {
      try {
        const d = JSON.parse(txt);
        for (const ev of d.events || []) {
          if (!Array.isArray(ev.segs)) continue;
          const start = Math.max(0, (Number(ev.tStartMs) || 0) / 1000);
          const dur = Math.max(0.4, (Number(ev.dDurationMs) || 2400) / 1000);
          const hz = ev.segs
            .map(x => x.utf8 || '')
            .join('')
            .replace(/\s+/g, ' ')
            .trim();
          if (hz && countCjk(hz) > 0) {
            const words = [];
            if (ev.segs.length > 1 && ev.segs.some(x => Number(x.tOffsetMs) > 0)) {
              ev.segs.forEach((sg, idx) => {
                const w = String(sg.utf8 || '').trim();
                if (!w) return;
                const ws = start + (Number(sg.tOffsetMs) || 0) / 1000;
                const nxt =
                  idx + 1 < ev.segs.length && Number(ev.segs[idx + 1].tOffsetMs) > 0
                    ? start + Number(ev.segs[idx + 1].tOffsetMs) / 1000
                    : start + dur;
                words.push({ w, s: Number(ws.toFixed(3)), e: Number(Math.max(ws + 0.14, nxt).toFixed(3)) });
              });
            }
            out.push({
              start: Number(start.toFixed(2)),
              end: Number((start + dur).toFixed(2)),
              hz,
              ...(words.length ? { words, lastWordEnd: words[words.length - 1].e } : {}),
            });
          }
        }
        return out;
      } catch {}
    }

    if (txt.includes('-->')) {
      const blocks = txt.replace(/\r\n/g, '\n').split(/\n\s*\n/);
      for (const b of blocks) {
        const lines = b.split('\n').map(l => l.trim()).filter(Boolean);
        const idx = lines.findIndex(l => l.includes('-->'));
        if (idx === -1) continue;
        const [a, e] = lines[idx].split('-->');
        const start = parseTimeSecClient(a);
        const end = Math.max(start + 0.4, parseTimeSecClient(e.trim().split(/\s+/)[0]));
        const hz = lines
          .slice(idx + 1)
          .join(' ')
          .replace(/<[^>]+>/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (hz && countCjk(hz) > 0) {
          out.push({ start: Number(start.toFixed(2)), end: Number(end.toFixed(2)), hz });
        }
      }
      return out;
    }

    if (/<text\b/i.test(txt)) {
      const re = /<text\b[^>]*\bstart="([\d.]+)"(?:[^>]*\bdur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/gi;
      let m;
      while ((m = re.exec(txt)) !== null) {
        const start = parseFloat(m[1]) || 0;
        const dur = Math.max(0.4, parseFloat(m[2] || '2.4'));
        const hz = m[3]
          .replace(/<[^>]+>/g, '')
          .replace(/&#39;/g, "'")
          .replace(/&quot;/g, '"')
          .trim();
        if (hz && countCjk(hz) > 0) {
          out.push({ start: Number(start.toFixed(2)), end: Number((start + dur).toFixed(2)), hz });
        }
      }
    }
    return out;
  }

  async function tryBrowserResidentialExtract(videoId) {
    const tasks = [];

    for (const host of BROWSER_PIPED_HOSTS) {
      tasks.push(
        (async () => {
          const r = await fetch(`${host}/streams/${videoId}`, { signal: AbortSignal.timeout(4500) });
          if (!r.ok) throw new Error('piped http ' + r.status);
          const d = await r.json();
          const subs = Array.isArray(d?.subtitles) ? d.subtitles : [];
          const zh =
            subs.find(s => /^(zh|cmn)/i.test(s.code || s.lang || '') && !s.autoGenerated) ||
            subs.find(s => /^(zh|cmn)/i.test(s.code || s.lang || ''));
          if (!zh || !zh.url) throw new Error('no zh sub');
          const sr = await fetch(zh.url, { signal: AbortSignal.timeout(4000) });
          if (!sr.ok) throw new Error('sub fetch failed');
          const sents = parseCaptionRawClient(await sr.text());
          if (!isMostlyZhClient(sents)) throw new Error('not zh');
          return { title: d.title || '', lang: zh.code || 'zh-Hans', sentences: sents, source: 'browser-piped-zh' };
        })()
      );
    }

    for (const host of BROWSER_INVIDIOUS_HOSTS) {
      tasks.push(
        (async () => {
          const r = await fetch(`${host}/api/v1/captions/${videoId}`, { signal: AbortSignal.timeout(4500) });
          if (!r.ok) throw new Error('inv http ' + r.status);
          const d = await r.json();
          const caps = Array.isArray(d?.captions) ? d.captions : [];
          const zh = caps.find(c => /^(zh|cmn)/i.test(c.language_code || c.languageCode || ''));
          if (!zh || !zh.url) throw new Error('no inv zh');
          const url = zh.url.startsWith('http') ? zh.url : `${host}${zh.url}`;
          const sr = await fetch(url, { signal: AbortSignal.timeout(4000) });
          if (!sr.ok) throw new Error('inv sub failed');
          const sents = parseCaptionRawClient(await sr.text());
          if (!isMostlyZhClient(sents)) throw new Error('not zh');
          return { title: '', lang: zh.language_code || 'zh-Hans', sentences: sents, source: 'browser-invidious-zh' };
        })()
      );
    }

    return Promise.any(tasks);
  }

  /**
   * Upgraded Sub-9s Dual-Path Extractor (`window.__fetchFromLocalBackend`)
   */
  function installFastYoutubeExtractor() {
    const authHdrs = () => {
      try {
        // eslint-disable-next-line no-undef
        if (typeof getAuthHeaders === 'function') return getAuthHeaders();
      } catch {}
      return typeof window.getAuthHeaders === 'function' ? window.getAuthHeaders() : {};
    };

    const syncQuota = q => {
      const st = getAppState();
      if (q && st) {
        st.serverQuota = q;
        try {
          // eslint-disable-next-line no-undef
          if (typeof updateAuthAndQuotaUI === 'function') updateAuthAndQuotaUI();
          else if (typeof window.updateAuthAndQuotaUI === 'function') window.updateAuthAndQuotaUI();
        } catch {}
      }
    };

    window.__fetchFromLocalBackend = async function (videoId, modeVal) {
      const st = getAppState();

      // Path 0 (<50ms): Built-in Curated Static JSON
      if (st && Array.isArray(st.videos)) {
        const knownCurated = st.videos.find(v => v.videoId === videoId && v.hasExternalTranscript);
        if (knownCurated || hasCachedStaticTranscript(videoId)) {
          const pf = typeof window.prefetchVideoTranscript === 'function' ? window.prefetchVideoTranscript : null;
          if (pf) {
            const staticSents = await pf(videoId);
            if (Array.isArray(staticSents) && staticSents.length) {
              return {
                videoId,
                title: knownCurated?.title || '',
                lang: 'zh-Hans',
                sentences: staticSents,
                source: 'curated-cdn',
                curated: true,
              };
            }
          }
        }
      }

      // Path 1 (<150ms): Instant Shared Cache + Quota Check (`mode=check`)
      try {
        const checkRes = await fetch(`/api/youtube_extract?v=${encodeURIComponent(videoId)}&mode=check&cv=9`, {
          method: 'GET',
          headers: authHdrs(),
          signal: AbortSignal.timeout(2600),
        });
        const checkData = await checkRes.json().catch(() => ({}));
        syncQuota(checkData.quota);
        if (checkRes.status === 403) {
          const err = new Error(checkData.error || 'Đã hết lượt miễn phí hôm nay');
          err.code = checkData.code || 'QUOTA_EXCEEDED';
          err.status = 403;
          err.quota = checkData.quota || null;
          throw err;
        }
        if (checkRes.ok && checkData.cached && Array.isArray(checkData.sentences) && checkData.sentences.length) {
          return checkData;
        }
      } catch (e) {
        if (e && e.status === 403) throw e;
      }

      // Path 2 (<8.8s): Race Server v6 Multi-Engine AND Browser Residential IP simultaneously!
      const serverPromise = (async () => {
        const res = await fetch(`/api/youtube_extract?v=${encodeURIComponent(videoId)}&cv=9`, {
          method: 'GET',
          headers: authHdrs(),
          signal: AbortSignal.timeout(9500),
        });
        const data = await res.json().catch(() => ({}));
        syncQuota(data.quota);
        if (!res.ok) {
          const err = new Error(data.error || 'HTTP ' + res.status);
          err.code = data.code || '';
          err.status = res.status;
          err.quota = data.quota || null;
          throw err;
        }
        return data;
      })();

      const browserAssistPromise = (async () => {
        await new Promise(r => setTimeout(r, 250));
        const localHit = await tryBrowserResidentialExtract(videoId);
        const commitRes = await fetch('/api/youtube_extract?mode=commit_client', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHdrs() },
          body: JSON.stringify({
            videoId,
            title: localHit.title || '',
            lang: localHit.lang || 'zh-Hans',
            sentences: localHit.sentences,
            source: localHit.source,
          }),
          signal: AbortSignal.timeout(4000),
        });
        const commitData = await commitRes.json().catch(() => ({}));
        syncQuota(commitData.quota);
        if (commitRes.ok && Array.isArray(commitData.sentences) && commitData.sentences.length) {
          return commitData;
        }
        return localHit;
      })();

      try {
        return await Promise.any([serverPromise, browserAssistPromise]);
      } catch {
        try {
          return await serverPromise;
        } catch (srvErr) {
          if (
            ['localhost', '127.0.0.1'].includes(window.location.hostname) &&
            !srvErr.code &&
            (!srvErr.status || srvErr.status === 404)
          ) {
            const res2 = await fetch('/api/youtube-extract', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ videoId, mode: modeVal || 'auto' }),
            });
            const data2 = await res2.json().catch(() => ({}));
            if (!res2.ok) throw new Error(data2.error || 'HTTP ' + res2.status);
            return data2;
          }
          if (srvErr?.name === 'TimeoutError' || srvErr?.name === 'AbortError') {
            throw new Error('Kênh lấy phụ đề vượt quá 9.5 giây. Vui lòng bấm Tạo bài học lại lần nữa!');
          }
          throw srvErr;
        }
      }
    };
  }

  function formatSecMMSS(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? '0' : ''}${r}`;
  }

  function maskSentenceDots(hz) {
    const len = Math.max(3, Math.min(14, countCjk(hz) || 4));
    const punct = (String(hz || '').match(/[。！？!?]$/) || [''])[0];
    return Array(len).fill('•').join(' ') + (punct ? ' ' + punct : '');
  }

  function escapeHtmlSafe(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toggleVideoKeepAlive(forceVal) {
    const host = document.getElementById('normalVideoHost');
    if (!host) return;
    uiState.videoHidden = typeof forceVal === 'boolean' ? forceVal : !uiState.videoHidden;
    host.classList.toggle('coro-video-hidden-keepalive', uiState.videoHidden);

    let banner = document.getElementById('coroAudioFocusBanner');
    if (!banner && host.parentNode) {
      banner = document.createElement('div');
      banner.id = 'coroAudioFocusBanner';
      banner.innerHTML = `
        <div>
          <div style="font-weight:700;font-size:14px;">🎧 Đang bật Chế độ Tập Trung Nghe (Đã ẩn hình Video)</div>
          <div style="font-size:12px;opacity:0.8;">Âm thanh YouTube vẫn phát mượt từng câu không cần tải lại trình phát.</div>
        </div>
        <button type="button" class="coro-v3-pill is-active" id="btnRestoreVideoFocus">🎬 Hiện lại Video [Esc]</button>
      `;
      host.parentNode.insertBefore(banner, host);
      banner.querySelector('#btnRestoreVideoFocus')?.addEventListener('click', () => toggleVideoKeepAlive(false));
    }
    if (banner) banner.classList.toggle('is-visible', uiState.videoHidden);

    const btn = document.getElementById('coroBtnHideVideo');
    if (btn) btn.classList.toggle('is-active', uiState.videoHidden);
  }

  function ensureHardsubMask() {
    const stage = document.getElementById('videoStageBox');
    if (!stage || document.getElementById('coroHardsubMask')) return;
    if (getComputedStyle(stage).position === 'static') {
      stage.style.position = 'relative';
    }
    const mask = document.createElement('div');
    mask.id = 'coroHardsubMask';
    mask.setAttribute('data-size', uiState.hardsubSize);
    mask.innerHTML = `
      <div class="coro-mask-controls">
        <span>🙈 Đang che phụ đề gốc trên video</span>
        <button type="button" class="coro-mask-size-btn" data-sz="sm">Nhỏ</button>
        <button type="button" class="coro-mask-size-btn is-active" data-sz="md">Vừa</button>
        <button type="button" class="coro-mask-size-btn" data-sz="lg">Cao</button>
      </div>
    `;
    stage.appendChild(mask);
    mask.querySelectorAll('.coro-mask-size-btn').forEach(b => {
      b.addEventListener('click', ev => {
        ev.stopPropagation();
        uiState.hardsubSize = b.getAttribute('data-sz') || 'md';
        mask.setAttribute('data-size', uiState.hardsubSize);
        mask.querySelectorAll('.coro-mask-size-btn').forEach(x => x.classList.toggle('is-active', x === b));
      });
    });
  }

  function toggleHardsubMask(forceVal) {
    ensureHardsubMask();
    uiState.hardsubMask = typeof forceVal === 'boolean' ? forceVal : !uiState.hardsubMask;
    const mask = document.getElementById('coroHardsubMask');
    if (mask) mask.classList.toggle('is-visible', uiState.hardsubMask);
    const btn = document.getElementById('coroBtnMaskSub');
    if (btn) btn.classList.toggle('is-active', uiState.hardsubMask);
  }

  function renderBanChepDrawer() {
    const st = getAppState();
    const drawer = document.getElementById('coroBanChepDrawer');
    if (!drawer || !st?.currentVideo) return;
    const sents = Array.isArray(st.currentVideo.sentences) ? st.currentVideo.sentences : [];
    const curIdx = Number(st.currentSentenceIdx) || 0;
    const doneCnt = uiState.completedIndices.size;
    const pct = sents.length ? Math.round((doneCnt / sents.length) * 100) : 0;

    const countEl = document.getElementById('coroBanChepCount');
    const fillEl = document.getElementById('coroBanChepFill');
    if (countEl) countEl.textContent = `${doneCnt}/${sents.length} câu (${pct}%)`;
    if (fillEl) fillEl.style.width = `${pct}%`;

    const listEl = document.getElementById('coroBanChepList');
    if (!listEl || drawer.classList.contains('is-collapsed')) return;

    const isDictationTab = (st.studioTab || 'dictation') === 'dictation';
    const shouldMask = uiState.blindTranscript && isDictationTab;

    listEl.innerHTML = sents
      .map((s, idx) => {
        const isCur = idx === curIdx;
        const isDone = uiState.completedIndices.has(idx);
        const showPlain = !shouldMask || isDone;
        const hzHtml = showPlain
          ? `<div class="coro-banchep-hz">${escapeHtmlSafe(s.hz)}</div>`
          : `<div class="coro-banchep-hz coro-banchep-dots">${escapeHtmlSafe(maskSentenceDots(s.hz))}</div>`;
        const viHtml = showPlain && s.vi ? `<div class="coro-banchep-vi">${escapeHtmlSafe(s.vi)}</div>` : '';
        return `
          <div class="coro-banchep-item ${isCur ? 'is-current' : ''} ${isDone ? 'is-done' : ''}" data-bc-idx="${idx}">
            <span class="coro-banchep-idx">#${idx + 1}</span>
            <div class="coro-banchep-body">
              ${hzHtml}
              ${viHtml}
            </div>
            <span class="coro-banchep-time">${formatSecMMSS(s.start)}</span>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('.coro-banchep-item').forEach(row => {
      row.addEventListener('click', () => {
        const idx = Number(row.getAttribute('data-bc-idx')) || 0;
        if (st) st.currentSentenceIdx = idx;
        if (typeof window.renderSentenceStrip === 'function') window.renderSentenceStrip();
        if (typeof window.renderCurrentSentenceWorkspace === 'function') window.renderCurrentSentenceWorkspace();
        if (typeof window.seekAndPlay === 'function') {
          const targetS = st?.currentVideo?.sentences?.[idx];
          window.seekAndPlay(targetS ? targetS.start : 0, idx);
        }
        renderBanChepDrawer();
      });
    });

    const activeRow = listEl.querySelector('.coro-banchep-item.is-current');
    if (activeRow) {
      activeRow.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function renderShadowingCoach() {
    const st = getAppState();
    const panel = document.getElementById('studio-panel-shadowing');
    if (!panel || !st?.currentVideo) return;
    let box = document.getElementById('coroShadowCoachBox');
    if (!box) {
      box = document.createElement('div');
      box.id = 'coroShadowCoachBox';
      panel.insertBefore(box, panel.firstChild);
    }

    const idx = Number(st.currentSentenceIdx) || 0;
    const sent = st.currentVideo.sentences?.[idx];
    if (!sent) return;

    const words =
      Array.isArray(sent.words) && sent.words.length
        ? sent.words.map(w => w.w)
        : Array.from(String(sent.hz || '').replace(/\s+/g, ''));
    const tips = window.SentencePlaybackController?.detectChinesePhoneticTips
      ? window.SentencePlaybackController.detectChinesePhoneticTips(sent.hz)
      : [];

    box.innerHTML = `
      <div class="coro-shadow-steps">
        <span class="coro-shadow-step is-active" id="coroStep1">① Nghe câu mẫu</span>
        <span class="coro-shadow-step" id="coroStep2">② Nói đuổi theo thanh nhịp chạy</span>
        <span class="coro-shadow-step" id="coroStep3">③ Thu âm & So sánh giọng mẫu</span>
      </div>
      <div class="coro-karaoke-strip" id="coroKaraokeStrip">
        ${words.map((w, k) => `<span class="coro-karaoke-word" data-kw="${k}">${escapeHtmlSafe(w)}</span>`).join('')}
      </div>
      <div class="coro-rhythm-bar-track">
        <div class="coro-rhythm-bar-fill" id="coroRhythmFill"></div>
      </div>
      ${
        tips.length
          ? `<div class="coro-sandhi-tips">
              ${tips
                .map(t => `<span class="coro-sandhi-badge">💡 <b>${escapeHtmlSafe(t.tag)}:</b> ${escapeHtmlSafe(t.detail)}</span>`)
                .join('')}
            </div>`
          : ''
      }
      <div class="coro-rec-toolbar">
        <button type="button" class="coro-v3-pill" id="coroBtnPlayModel">▶ Nghe câu mẫu</button>
        <button type="button" class="coro-v3-pill ${uiState.isRecording ? 'is-active' : 'is-gold'}" id="coroBtnRecVoice">
          ${uiState.isRecording ? '⏹ Dừng thu âm' : '🎙 Thu âm nói nhại'}
        </button>
        <button type="button" class="coro-v3-pill" id="coroBtnCompareDual" ${uiState.lastAudioUrl ? '' : 'style="display:none"'}>
          🔄 Nghe đối chiếu (Mẫu → Bạn)
        </button>
      </div>
    `;

    box.querySelector('#coroBtnPlayModel')?.addEventListener('click', () => {
      if (typeof window.playCurrentClip === 'function') window.playCurrentClip();
    });

    box.querySelector('#coroBtnRecVoice')?.addEventListener('click', async () => {
      if (uiState.isRecording && uiState.mediaRecorder) {
        uiState.mediaRecorder.stop();
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const chunks = [];
        const rec = new MediaRecorder(stream);
        uiState.mediaRecorder = rec;
        uiState.isRecording = true;
        renderShadowingCoach();
        document.getElementById('coroStep2')?.classList.add('is-active');

        rec.ondataavailable = e => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };
        rec.onstop = () => {
          stream.getTracks().forEach(t => t.stop());
          uiState.isRecording = false;
          if (uiState.lastAudioUrl) URL.revokeObjectURL(uiState.lastAudioUrl);
          const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
          uiState.lastAudioUrl = URL.createObjectURL(blob);
          renderShadowingCoach();
          document.getElementById('coroStep3')?.classList.add('is-active');
        };
        rec.start();
        if (typeof window.playCurrentClip === 'function') window.playCurrentClip();
      } catch {
        if (typeof window.showToast === 'function') {
          window.showToast('Hãy cấp quyền Micro trên trình duyệt để thu âm giọng đọc của bạn!', 'warn');
        }
      }
    });

    box.querySelector('#coroBtnCompareDual')?.addEventListener('click', () => {
      if (!uiState.lastAudioUrl) return;
      if (typeof window.playCurrentClip === 'function') window.playCurrentClip();
      const durMs = Math.max(1200, (Number(sent.end) - Number(sent.start) || 2.2) * 1000 + 350);
      setTimeout(() => {
        const au = new Audio(uiState.lastAudioUrl);
        au.play().catch(() => {});
      }, durMs);
    });
  }

  window.__onCoroSegmentTick = function (curTimeSec, activeIdx) {
    const st = getAppState();
    const sent = st?.currentVideo?.sentences?.[activeIdx >= 0 ? activeIdx : st?.currentSentenceIdx || 0];
    if (!sent) return;
    const fill = document.getElementById('coroRhythmFill');
    const strip = document.getElementById('coroKaraokeStrip');
    const start = Number(sent.start) || 0;
    const end = Math.max(start + 0.35, Number(sent.end) || start + 2);
    const ratio = Math.max(0, Math.min(1, (curTimeSec - start) / (end - start)));
    if (fill) fill.style.width = `${(ratio * 100).toFixed(1)}%`;

    if (strip) {
      const nodes = strip.querySelectorAll('.coro-karaoke-word');
      if (!nodes.length) return;
      let activeWord = -1;
      if (
        Array.isArray(sent.words) &&
        sent.words.length === nodes.length &&
        window.SentencePlaybackController?.findActiveWordIdx
      ) {
        activeWord = window.SentencePlaybackController.findActiveWordIdx(sent, curTimeSec);
      } else {
        activeWord = Math.min(nodes.length - 1, Math.floor(ratio * nodes.length));
      }
      nodes.forEach((n, idx) => {
        n.classList.toggle('is-sung', idx < activeWord);
        n.classList.toggle('is-now', idx === activeWord);
      });
    }
  };

  function getActiveExpectedChars() {
    const st = getAppState();
    if (!st?.currentVideo) return null;
    if (Array.isArray(st._activeDictChars) && st._activeDictChars.length) return st._activeDictChars;
    const idx = Number(st.currentSentenceIdx) || 0;
    const sent = st.currentVideo.sentences?.[idx];
    if (!sent || typeof window.analyzeChineseSentence !== 'function') return null;
    return window.analyzeChineseSentence(sent.hz);
  }

  function enhanceDictationWorkspace() {
    const dictPanel = document.getElementById('studio-panel-dictation');
    const input = document.getElementById('pinyinInput');
    if (!dictPanel || !input) return;

    if (!document.getElementById('coroDictationHelperBar')) {
      const helper = document.createElement('div');
      helper.id = 'coroDictationHelperBar';
      helper.innerHTML = `
        <div>
          <span>⌨️ Phím tắt nhanh:</span>
          <span class="coro-v3-kbd">Ctrl+Space</span> Nghe lại •
          <span class="coro-v3-kbd">Tab</span> Gợi ý 1 chữ •
          <span class="coro-v3-kbd">Enter</span> Chấm / Câu tiếp
        </div>
        <button type="button" class="coro-v3-pill" id="coroBtnPeekWord">👁 Gợi ý chữ tiếp [Tab]</button>
      `;
      const diffBox = document.createElement('div');
      diffBox.id = 'coroDictationDiffBox';
      input.parentNode.insertAdjacentElement('afterend', diffBox);
      input.parentNode.insertAdjacentElement('afterend', helper);

      helper.querySelector('#coroBtnPeekWord')?.addEventListener('click', () => triggerOneWordHint());
    }

    if (!input.dataset.coroV3Bound) {
      input.dataset.coroV3Bound = '1';
      input.addEventListener('keydown', ev => {
        if (ev.key === 'Tab') {
          ev.preventDefault();
          triggerOneWordHint();
        } else if (ev.key === ' ' && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault();
          if (typeof window.playCurrentClip === 'function') window.playCurrentClip();
        }
      });
      input.addEventListener('input', () => {
        const st = getAppState();
        const idx = Number(st?.currentSentenceIdx) || 0;
        const chars = getActiveExpectedChars();
        if (!chars) return;
        const res = window.SentencePlaybackController?.evaluateRealtimeDictation(input.value, chars);
        if (res?.isComplete) {
          uiState.completedIndices.add(idx);
          renderBanChepDrawer();
          const diffBox = document.getElementById('coroDictationDiffBox');
          if (diffBox) diffBox.classList.remove('is-visible');
        }
      });
    }

    const checkBtn = document.getElementById('btnCheckPinyin');
    if (checkBtn && !checkBtn.dataset.coroDiffBound) {
      checkBtn.dataset.coroDiffBound = '1';
      checkBtn.addEventListener('click', () => {
        const st = getAppState();
        const idx = Number(st?.currentSentenceIdx) || 0;
        const diffBox = document.getElementById('coroDictationDiffBox');
        const chars = getActiveExpectedChars();
        if (!diffBox || !chars) return;
        const diff = window.SentencePlaybackController?.diffDictationSubmission(input.value, chars);
        if (!diff) return;
        if (diff.isComplete) {
          uiState.completedIndices.add(idx);
          diffBox.classList.remove('is-visible');
          renderBanChepDrawer();
          return;
        }
        diffBox.classList.add('is-visible');
        diffBox.innerHTML = `
          <div style="font-size:12px;font-weight:700;margin-bottom:6px;">
            🎯 Độ chính xác hiện tại: <span style="color:#059669">${diff.accuracy}%</span> (${diff.matchedCount}/${diff.total} chữ) — Chỗ màu đỏ cần nghe kỹ lại:
          </div>
          <div>
            ${diff.items
              .map(
                it => `
                <span class="coro-diff-char ${it.ok ? 'is-ok' : 'is-miss'}">
                  <span class="coro-diff-py">${escapeHtmlSafe(it.ok ? it.pinyin : (it.pinyinBase || '').slice(0, 1) + '··')}</span>
                  <span class="coro-diff-hz">${escapeHtmlSafe(it.ok ? it.hanzi : '？')}</span>
                </span>
              `
              )
              .join('')}
          </div>
        `;
      });
    }
  }

  function triggerOneWordHint() {
    const input = document.getElementById('pinyinInput');
    const chars = getActiveExpectedChars();
    if (!input || !chars) return;
    const evalRes = window.SentencePlaybackController?.evaluateRealtimeDictation(input.value, chars);
    if (!evalRes || evalRes.isComplete) return;

    const nextMissIdx = evalRes.matchedFlags.findIndex(f => !f);
    if (nextMissIdx === -1) return;
    const usesHanzi = /[\u4e00-\u9fff]/.test(input.value);
    const prefixTokens = chars.slice(0, nextMissIdx + 1).map(c => (usesHanzi ? c.hanzi : c.pinyinBase));
    input.value = usesHanzi ? prefixTokens.join('') : prefixTokens.join(' ') + ' ';
    input.focus();
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function mountStudioV3Chrome() {
    const strip = document.getElementById('studioSentenceStrip');
    if (!strip || document.getElementById('coroV3QuickBar')) return;

    const quickBar = document.createElement('div');
    quickBar.id = 'coroV3QuickBar';
    quickBar.innerHTML = `
      <div class="coro-v3-btn-group">
        <button type="button" class="coro-v3-pill" id="coroBtnHideVideo" title="Ẩn video để luyện nghe mù không cần tải lại trình phát">
          🎬 Ẩn Video <span class="coro-v3-kbd">Esc</span>
        </button>
        <button type="button" class="coro-v3-pill" id="coroBtnMaskSub" title="Phủ thanh mờ che phụ đề gắn cứng ở đáy video YouTube">
          🙈 Che Sub Gốc
        </button>
        <button type="button" class="coro-v3-pill is-active" id="coroBtnBlindMode" title="Ẩn chữ câu chưa chép trong danh sách Bản Chép như Baolingo">
          👁 Ẩn chữ Bản Chép
        </button>
      </div>
      <div class="coro-v3-btn-group">
        <span style="font-size:12px;font-weight:600;opacity:0.75;">🔗 Gộp câu:</span>
        <button type="button" class="coro-v3-pill is-active" data-grp="1">1 câu</button>
        <button type="button" class="coro-v3-pill" data-grp="2">2 câu</button>
        <button type="button" class="coro-v3-pill" data-grp="3">3 câu</button>
        <span style="font-size:12px;font-weight:600;opacity:0.75;margin-left:4px;">🎯 Ngắt cuối câu:</span>
        <button type="button" class="coro-v3-pill is-active" data-tail="0.35" title="Bù âm thanh tự động chuẩn xác từ cuối câu">Chuẩn 100%</button>
        <button type="button" class="coro-v3-pill" data-tail="0.50" title="Ngân thêm +0.15s cho video nói nối chữ nhanh">+Dư âm</button>
      </div>
    `;
    strip.parentNode.insertBefore(quickBar, strip);

    const banChep = document.createElement('div');
    banChep.id = 'coroBanChepDrawer';
    banChep.innerHTML = `
      <div class="coro-banchep-header">
        <div style="display:flex;align-items:center;gap:10px;">
          <strong style="font-size:13px;letter-spacing:0.03em;">📜 BẢN CHÉP TỪNG CÂU</strong>
          <span id="coroBanChepCount" style="font-size:12px;font-weight:600;color:var(--coro-emerald-600);">0/0 câu (0%)</span>
        </div>
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="coro-banchep-progress-wrap">
            <div class="coro-banchep-progress-fill" id="coroBanChepFill"></div>
          </div>
          <button type="button" class="coro-v3-pill" id="coroBtnToggleDrawer">Thu gọn</button>
        </div>
      </div>
      <div id="coroBanChepList"></div>
    `;

    const shadowPanel = document.getElementById('studio-panel-shadowing');
    if (shadowPanel && shadowPanel.parentNode) {
      shadowPanel.parentNode.appendChild(banChep);
    } else {
      strip.parentNode.appendChild(banChep);
    }

    quickBar.querySelector('#coroBtnHideVideo')?.addEventListener('click', () => toggleVideoKeepAlive());
    quickBar.querySelector('#coroBtnMaskSub')?.addEventListener('click', () => toggleHardsubMask());
    quickBar.querySelector('#coroBtnBlindMode')?.addEventListener('click', ev => {
      uiState.blindTranscript = !uiState.blindTranscript;
      ev.currentTarget.classList.toggle('is-active', uiState.blindTranscript);
      renderBanChepDrawer();
    });

    quickBar.querySelectorAll('[data-grp]').forEach(btn => {
      btn.addEventListener('click', () => {
        const g = Number(btn.getAttribute('data-grp')) || 1;
        uiState.groupSize = g;
        window.__coroGroupSize = g;
        quickBar.querySelectorAll('[data-grp]').forEach(x => x.classList.toggle('is-active', x === btn));
      });
    });

    quickBar.querySelectorAll('[data-tail]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tVal = parseFloat(btn.getAttribute('data-tail')) || 0.35;
        const st = getAppState();
        if (st) st.tailPadSec = tVal;
        quickBar.querySelectorAll('[data-tail]').forEach(x => x.classList.toggle('is-active', x === btn));
      });
    });

    banChep.querySelector('#coroBtnToggleDrawer')?.addEventListener('click', ev => {
      banChep.classList.toggle('is-collapsed');
      const collapsed = banChep.classList.contains('is-collapsed');
      ev.currentTarget.textContent = collapsed ? 'Mở rộng' : 'Thu gọn';
      if (!collapsed) renderBanChepDrawer();
    });

    ensureHardsubMask();
    enhanceDictationWorkspace();
    renderShadowingCoach();
    renderBanChepDrawer();
  }

  function hookGlobalStudioLifecycle() {
    const wrapFn = (fnName, afterCb) => {
      if (typeof window[fnName] !== 'function' || window[fnName].__coroV3Wrapped) return;
      const orig = window[fnName];
      const wrapped = function (...args) {
        const res = orig.apply(this, args);
        try {
          afterCb(...args);
        } catch {}
        return res;
      };
      wrapped.__coroV3Wrapped = true;
      window[fnName] = wrapped;
    };

    wrapFn('openVideoInStudio', () => {
      uiState.completedIndices.clear();
      setTimeout(() => {
        mountStudioV3Chrome();
        renderBanChepDrawer();
        renderShadowingCoach();
      }, 60);
    });

    wrapFn('renderCurrentSentenceWorkspace', () => {
      const diffBox = document.getElementById('coroDictationDiffBox');
      if (diffBox) diffBox.classList.remove('is-visible');
      enhanceDictationWorkspace();
      renderShadowingCoach();
      renderBanChepDrawer();
    });

    wrapFn('switchStudioTab', () => {
      renderShadowingCoach();
      renderBanChepDrawer();
    });

    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        const tag = (ev.target && ev.target.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          ev.target.blur();
          return;
        }
        if (getAppState()?.currentVideo) {
          toggleVideoKeepAlive();
        }
      }
    });
  }

  function bootCoroV3() {
    installFastYoutubeExtractor();
    mountStudioV3Chrome();
    hookGlobalStudioLifecycle();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootCoroV3);
  } else {
    bootCoroV3();
  }
  window.addEventListener('load', installFastYoutubeExtractor);
})();
