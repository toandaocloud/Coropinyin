/* CoroPinyin v1.8 — All-in-One Chinese Learning Hub (HSK Vocab/SRS/Games, MacDoc Reading, Speaking Roleplay, HSK 1-6 Mock Exams) */
(function () {
  'use strict';

  const HUB_STATS_KEY = 'coropinyin_hub_stats_v1';
  const cache = { hskVocab: null, readings: null, dialogues: null, exams: null };
  const inFlight = {};

  function B() {
    return window.CoroBridge || {};
  }

  function esc(str) {
    return typeof B().escapeHtml === 'function'
      ? B().escapeHtml(str)
      : String(str ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }

  function toast(msg, type) {
    if (typeof B().showToast === 'function') B().showToast(msg, type);
  }

  function sfx(type) {
    if (typeof B().playSfx === 'function') B().playSfx(type);
  }

  function speak(text, rate = 0.9, onEnd) {
    if (typeof B().speakChineseTts === 'function' && !onEnd) {
      B().speakChineseTts(text, rate);
      return;
    }
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(String(text || ''));
        u.lang = 'zh-CN';
        u.rate = rate;
        if (typeof onEnd === 'function') u.onend = onEnd;
        window.speechSynthesis.speak(u);
      } catch (e) {
        if (typeof onEnd === 'function') setTimeout(onEnd, 1200);
      }
    } else if (typeof onEnd === 'function') {
      setTimeout(onEnd, 1200);
    }
  }

  async function loadJson(key, url) {
    if (cache[key]) return cache[key];
    if (inFlight[key]) return inFlight[key];
    inFlight[key] = fetch(url, { cache: 'force-cache' })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(data => {
        cache[key] = data;
        return data;
      })
      .finally(() => {
        delete inFlight[key];
      });
    return inFlight[key];
  }

  function loadStats() {
    try {
      const raw = JSON.parse(localStorage.getItem(HUB_STATS_KEY) || '{}');
      return {
        xp: Number(raw.xp) || 0,
        readIds: Array.isArray(raw.readIds) ? raw.readIds : [],
        examBest: raw.examBest && typeof raw.examBest === 'object' ? raw.examBest : {},
        examHistory: Array.isArray(raw.examHistory) ? raw.examHistory : [],
        roleplayDone: Array.isArray(raw.roleplayDone) ? raw.roleplayDone : [],
      };
    } catch {
      return { xp: 0, readIds: [], examBest: {}, examHistory: [], roleplayDone: [] };
    }
  }

  function saveStats(st) {
    try {
      localStorage.setItem(HUB_STATS_KEY, JSON.stringify(st));
    } catch {}
    renderHomeHubBar();
  }

  function addXp(amount, reason) {
    const st = loadStats();
    st.xp += amount;
    saveStats(st);
    if (reason) toast(`✨ +${amount} XP — ${reason}`, 'success');
  }

  function renderHomeHubBar() {
    const xpEl = document.getElementById('hubHomeXpValue');
    const srsEl = document.getElementById('hubHomeSrsDue');
    const readEl = document.getElementById('hubHomeReadCount');
    const examEl = document.getElementById('hubHomeExamBest');
    const st = loadStats();
    const vocab = B().state?.vocab || [];
    const now = Date.now();
    const dueCount = vocab.filter(v => v.status !== 'mastered' && (!v.nextReviewAt || v.nextReviewAt <= now)).length;
    if (xpEl) xpEl.textContent = `${st.xp} XP`;
    if (srsEl) srsEl.textContent = `${dueCount} từ cần ôn`;
    if (readEl) readEl.textContent = `${st.readIds.length}/12 bài`;
    const bestVals = Object.values(st.examBest || {});
    const topPct = bestVals.length ? Math.max(...bestVals) : 0;
    if (examEl) examEl.textContent = bestVals.length ? `Cao nhất ${topPct}%` : '6 đề HSK 1–6';
  }

  // =========================================================================
  // 1. HSK VOCABULARY BANK + SRS + 4 STUDY GAMES (view-vocab)
  // =========================================================================
  const vocabState = {
    subTab: 'hsk-bank',
    hskLevel: 1,
    topic: 'all',
    search: '',
    gameMode: 'quiz',
    gameSource: 'hsk',
    quizList: [],
    quizIdx: 0,
    quizScore: 0,
    quizStreak: 0,
    quizAnswered: false,
    typeList: [],
    typeIdx: 0,
    typeScore: 0,
    matchCards: [],
    matchSelected: [],
    matchMatched: new Set(),
    matchMoves: 0,
    matchStartTs: 0,
    hskFcList: [],
    hskFcIdx: 0,
    hskFcFlipped: false,
  };

  function isSavedWord(hz) {
    return (B().state?.vocab || []).some(v => v.hz === hz);
  }

  function saveHskWordToSrs(item, silent = false) {
    if (!item || !item.hz) return false;
    const st = B().state;
    if (!st) return false;
    const exists = st.vocab.find(v => v.hz === item.hz);
    if (exists) {
      if (!silent) B().toggleSaveVocab(item);
      return false;
    }
    const newItem = {
      hz: item.hz,
      py: item.py || '',
      boi: item.boi || '',
      vi: item.vi || B().CHAR_VI_DICT?.[item.hz] || '',
      hv: item.hv || '',
      status: 'unlearned',
      srsIntervalDays: 0,
      nextReviewAt: Date.now(),
      savedAt: Date.now(),
    };
    st.vocab.unshift(newItem);
    B().safeSetStorage?.(B().STORAGE_KEYS?.vocab, st.vocab);
    B().syncVocabItemToCloud?.(newItem);
    B().updateSidebarBadges?.();
    B().renderVocabView?.();
    renderSrsBar();
    renderHomeHubBar();
    if (!silent) toast(`⭐ Đã lưu "${item.hz}" vào Sổ Từ SRS!`, 'success');
    return true;
  }

  function gradeSrsWord(hz, quality) {
    // quality: 'again' (10m), 'hard' (1d), 'good' (3d), 'easy' (7d)
    const st = B().state;
    if (!st) return;
    const item = st.vocab.find(v => v.hz === hz);
    if (!item) return;
    const curDays = Number(item.srsIntervalDays) || 0;
    const now = Date.now();
    if (quality === 'again') {
      item.status = 'unlearned';
      item.srsIntervalDays = 0;
      item.nextReviewAt = now + 10 * 60 * 1000;
    } else if (quality === 'hard') {
      item.status = 'almost';
      item.srsIntervalDays = 1;
      item.nextReviewAt = now + 1 * 86400000;
    } else if (quality === 'good') {
      item.status = curDays >= 3 ? 'mastered' : 'almost';
      item.srsIntervalDays = Math.max(3, curDays * 2);
      item.nextReviewAt = now + item.srsIntervalDays * 86400000;
    } else {
      item.status = 'mastered';
      item.srsIntervalDays = Math.max(7, curDays * 3);
      item.nextReviewAt = now + item.srsIntervalDays * 86400000;
    }
    B().safeSetStorage?.(B().STORAGE_KEYS?.vocab, st.vocab);
    B().syncVocabItemToCloud?.(item);
    B().renderVocabView?.();
    renderSrsBar();
    renderHomeHubBar();
  }

  function renderSrsBar() {
    const bar = document.getElementById('vocabSrsDueBar');
    if (!bar) return;
    const vocab = B().state?.vocab || [];
    const now = Date.now();
    const due = vocab.filter(v => v.status !== 'mastered' && (!v.nextReviewAt || v.nextReviewAt <= now));
    const mastered = vocab.filter(v => v.status === 'mastered').length;
    bar.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center font-black text-base">🧠</div>
          <div>
            <div class="text-sm font-extrabold text-slate-900">Lịch Ôn Tập Ngắt Quãng (SRS)</div>
            <div class="text-xs text-slate-500">
              Cần ôn hôm nay: <b class="text-amber-600">${due.length} từ</b> • Đã thuộc vững: <b class="text-emerald-600">${mastered}/${vocab.length}</b>
            </div>
          </div>
        </div>
        <button id="btnStartSrsDueSession" type="button" class="coro-btn coro-btn-primary px-4 py-2 text-xs">
          ⚡ Ôn ngay ${due.length ? due.length + ' từ đến hạn' : 'Flashcard'}
        </button>
      </div>
    `;
    document.getElementById('btnStartSrsDueSession')?.addEventListener('click', () => {
      if (!vocab.length) {
        toast('Sổ từ đang trống! Hãy bấm "Nạp nhanh 10 từ" ở Kho HSK 1–6 nhé.', 'warn');
        switchVocabSubTab('hsk-bank');
        return;
      }
      const list = due.length ? due : vocab;
      B().state.fcList = list;
      B().state.fcIdx = 0;
      B().state.fcFlipped = false;
      document.getElementById('vocabFlashcardPlayer')?.classList.remove('hidden');
      const item = list[0];
      if (item) {
        document.getElementById('fcCounterLabel').textContent = `1 / ${list.length}`;
        document.getElementById('fcHanzi').textContent = item.hz;
        document.getElementById('fcBackHanzi').textContent = item.hz;
        document.getElementById('fcBackPinyin').textContent = item.py || '';
        document.getElementById('fcBackBoi').textContent = `🗣️ Đọc bồi: ${item.boi || '—'}`;
        document.getElementById('fcBackVi').textContent = `🇻🇳 ${item.vi || '—'}`;
        document.getElementById('fcFrontContent')?.classList.remove('hidden');
        document.getElementById('fcBackContent')?.classList.add('hidden');
      }
    });
  }

  function switchVocabSubTab(tab) {
    vocabState.subTab = tab;
    ['hsk-bank', 'notebook', 'games'].forEach(t => {
      document.getElementById(`vocab-panel-${t}`)?.classList.toggle('hidden', t !== tab);
    });
    document.querySelectorAll('.vocab-sub-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.vsub === tab);
    });
    if (tab === 'hsk-bank') renderHskBank();
    if (tab === 'notebook') {
      renderSrsBar();
      B().renderVocabView?.();
    }
    if (tab === 'games') startOrRenderVocabGame();
  }

  async function renderHskBank() {
    const grid = document.getElementById('hskBankGrid');
    const topicSel = document.getElementById('hskBankTopicFilter');
    if (!grid) return;
    if (!cache.hskVocab) {
      grid.innerHTML = '<div class="col-span-full coro-card p-6 text-center text-xs text-slate-500">⏳ Đang tải kho từ vựng HSK 1–6...</div>';
    }
    try {
      const list = await loadJson('hskVocab', '/data/hsk_vocab.json');
      const levelItems = list.filter(w => w.hsk === vocabState.hskLevel);
      if (topicSel) {
        const topics = [...new Set(levelItems.map(w => w.topic))];
        const cur = vocabState.topic;
        topicSel.innerHTML = '<option value="all">Tất cả chủ đề</option>' +
          topics.map(t => `<option value="${esc(t)}"${t === cur ? ' selected' : ''}>${esc(t)}</option>`).join('');
      }
      const q = vocabState.search.trim().toLowerCase();
      const filtered = levelItems.filter(w => {
        if (vocabState.topic !== 'all' && w.topic !== vocabState.topic) return false;
        if (!q) return true;
        return w.hz.includes(q) || w.pyPlain.toLowerCase().includes(q) || w.vi.toLowerCase().includes(q) || w.hv.toLowerCase().includes(q);
      });
      const countEl = document.getElementById('hskBankCountLabel');
      if (countEl) countEl.textContent = `${filtered.length} từ • HSK ${vocabState.hskLevel}`;

      if (!filtered.length) {
        grid.innerHTML = '<div class="col-span-full coro-card p-6 text-center text-sm text-slate-500">Không tìm thấy từ vựng khớp bộ lọc.</div>';
        return;
      }

      grid.innerHTML = filtered.map(w => {
        const saved = isSavedWord(w.hz);
        return `
          <div class="coro-card p-4 flex flex-col justify-between gap-2.5">
            <div class="flex items-start justify-between gap-2">
              <div>
                <div class="flex items-center gap-2">
                  <span class="font-hanzi text-2xl font-black text-slate-900">${esc(w.hz)}</span>
                  <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700">HSK ${w.hsk}</span>
                </div>
                <div class="text-xs font-mono font-bold text-rose-600 mt-0.5">${esc(w.py)}</div>
                <div class="text-[11px] text-slate-500">Hán-Việt: <b class="text-slate-700">${esc(w.hv)}</b> • Bồi: <span class="text-emerald-700 font-semibold">${esc(w.boi)}</span></div>
              </div>
              <button type="button" class="hsk-speak-btn coro-btn coro-btn-soft w-8 h-8 p-0 text-xs shrink-0" data-hz="${esc(w.hz)}" title="Nghe phát âm">🔊</button>
            </div>
            <div class="text-xs font-bold text-slate-800">🇻🇳 ${esc(w.vi)}</div>
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-100 text-[11px] space-y-0.5">
              <div class="flex items-center justify-between gap-2">
                <span class="font-hanzi font-bold text-slate-900">${esc(w.exHz)}</span>
                <button type="button" class="hsk-speak-btn text-emerald-600 font-bold shrink-0" data-hz="${esc(w.exHz)}">🔊</button>
              </div>
              <div class="text-slate-500 font-mono">${esc(w.exPy)}</div>
              <div class="text-slate-600">${esc(w.exVi)}</div>
            </div>
            <div class="flex items-center justify-between pt-1">
              <span class="text-[10px] font-bold text-slate-400 uppercase">${esc(w.topic)}</span>
              <button type="button" class="hsk-save-btn coro-btn ${saved ? 'coro-btn-soft' : 'coro-btn-outline'} px-2.5 py-1 text-[11px]" data-id="${esc(w.id)}">
                ${saved ? '✓ Đã lưu SRS' : '⭐ Lưu vào SRS'}
              </button>
            </div>
          </div>
        `;
      }).join('');

      grid.querySelectorAll('.hsk-speak-btn').forEach(btn => {
        btn.addEventListener('click', () => speak(btn.dataset.hz, 0.85));
      });
      grid.querySelectorAll('.hsk-save-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = list.find(x => x.id === btn.dataset.id);
          if (!item) return;
          if (isSavedWord(item.hz)) {
            B().toggleSaveVocab?.(item);
          } else {
            saveHskWordToSrs(item);
          }
          renderHskBank();
        });
      });
    } catch (e) {
      grid.innerHTML = '<div class="col-span-full coro-card p-6 text-center text-sm text-rose-600">Không tải được kho từ HSK. Vui lòng thử lại.</div>';
    }
  }

  async function getGamePool() {
    const hskList = await loadJson('hskVocab', '/data/hsk_vocab.json');
    if (vocabState.gameSource === 'notebook') {
      const userVocab = B().state?.vocab || [];
      if (userVocab.length >= 4) {
        return userVocab.map(v => ({
          hz: v.hz,
          py: v.py || '',
          pyPlain: (v.py || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(),
          hv: v.hv || '',
          boi: v.boi || '',
          vi: v.vi || 'Từ đã lưu',
        }));
      }
      toast('Sổ từ cá nhân cần ít nhất 4 từ để chơi game, tạm dùng bộ HSK đã chọn nhé!', 'info');
    }
    return hskList.filter(w => w.hsk === vocabState.hskLevel);
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  async function startOrRenderVocabGame() {
    const stage = document.getElementById('vocabGameStage');
    if (!stage) return;
    document.querySelectorAll('.vgame-mode-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.gmode === vocabState.gameMode);
    });
    const pool = await getGamePool();
    if (!pool.length) {
      stage.innerHTML = '<div class="text-center text-sm text-slate-500 py-8">Chưa có dữ liệu từ vựng cho chế độ này.</div>';
      return;
    }

    if (vocabState.gameMode === 'quiz') {
      vocabState.quizList = shuffle(pool).slice(0, 10);
      vocabState.quizIdx = 0;
      vocabState.quizScore = 0;
      vocabState.quizStreak = 0;
      renderGameQuiz(pool);
    } else if (vocabState.gameMode === 'typing') {
      vocabState.typeList = shuffle(pool).slice(0, 10);
      vocabState.typeIdx = 0;
      vocabState.typeScore = 0;
      renderGameTyping();
    } else if (vocabState.gameMode === 'matching') {
      const chosen = shuffle(pool).slice(0, 6);
      const cards = [];
      chosen.forEach((w, i) => {
        cards.push({ key: `p${i}`, type: 'hz', text: w.hz, sub: w.py });
        cards.push({ key: `p${i}`, type: 'vi', text: w.vi, sub: w.hv ? `HV: ${w.hv}` : '' });
      });
      vocabState.matchCards = shuffle(cards);
      vocabState.matchSelected = [];
      vocabState.matchMatched = new Set();
      vocabState.matchMoves = 0;
      vocabState.matchStartTs = Date.now();
      renderGameMatching();
    } else {
      vocabState.hskFcList = shuffle(pool);
      vocabState.hskFcIdx = 0;
      vocabState.hskFcFlipped = false;
      renderGameFlashcard();
    }
  }

  function renderGameQuiz(pool) {
    const stage = document.getElementById('vocabGameStage');
    if (!stage) return;
    const list = vocabState.quizList;
    if (vocabState.quizIdx >= list.length) {
      const pct = Math.round((vocabState.quizScore / list.length) * 100);
      addXp(vocabState.quizScore * 5, 'Hoàn thành Trắc nghiệm từ vựng');
      stage.innerHTML = `
        <div class="text-center py-6 space-y-3">
          <div class="text-4xl">🏆</div>
          <div class="text-xl font-black text-slate-900">Hoàn thành ${vocabState.quizScore}/${list.length} câu (${pct}%)</div>
          <p class="text-xs text-slate-500">Bạn đã ghi nhớ thêm từ vựng HSK ${vocabState.hskLevel}!</p>
          <button id="btnRetryVGame" type="button" class="coro-btn coro-btn-primary px-5 py-2.5 text-xs">🔄 Chơi lượt mới</button>
        </div>
      `;
      document.getElementById('btnRetryVGame')?.addEventListener('click', startOrRenderVocabGame);
      return;
    }

    const q = list[vocabState.quizIdx];
    vocabState.quizAnswered = false;
    const distractors = shuffle(pool.filter(x => x.hz !== q.hz)).slice(0, 3);
    const options = shuffle([q, ...distractors]);

    stage.innerHTML = `
      <div class="max-w-xl mx-auto space-y-4">
        <div class="flex items-center justify-between text-xs font-bold text-slate-500">
          <span>Câu ${vocabState.quizIdx + 1}/${list.length}</span>
          <span class="text-emerald-600">🔥 Combo: ${vocabState.quizStreak} • Điểm: ${vocabState.quizScore}</span>
        </div>
        <div class="p-6 rounded-2xl bg-emerald-50/50 border border-emerald-200 text-center space-y-2">
          <div class="font-hanzi text-5xl font-black text-slate-900">${esc(q.hz)}</div>
          <div class="text-sm font-mono font-bold text-rose-600">${esc(q.py)}</div>
          <button id="btnQuizSpeakWord" type="button" class="coro-btn coro-btn-soft px-3 py-1 text-xs">🔊 Nghe phát âm</button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          ${options.map(opt => `
            <button type="button" class="vquiz-opt coro-btn coro-btn-outline p-3.5 text-left justify-start text-xs font-bold" data-hz="${esc(opt.hz)}">
              ${esc(opt.vi)}
            </button>
          `).join('')}
        </div>
      </div>
    `;
    speak(q.hz, 0.85);
    document.getElementById('btnQuizSpeakWord')?.addEventListener('click', () => speak(q.hz, 0.85));
    stage.querySelectorAll('.vquiz-opt').forEach(btn => {
      btn.addEventListener('click', () => {
        if (vocabState.quizAnswered) return;
        vocabState.quizAnswered = true;
        const ok = btn.dataset.hz === q.hz;
        if (ok) {
          vocabState.quizScore++;
          vocabState.quizStreak++;
          btn.classList.add('!bg-emerald-600', '!text-white', '!border-emerald-600');
          sfx('correct');
        } else {
          vocabState.quizStreak = 0;
          btn.classList.add('!bg-rose-600', '!text-white', '!border-rose-600');
          stage.querySelectorAll('.vquiz-opt').forEach(o => {
            if (o.dataset.hz === q.hz) o.classList.add('!bg-emerald-100', '!text-emerald-800', '!border-emerald-400');
          });
          sfx('wrong');
        }
        setTimeout(() => {
          vocabState.quizIdx++;
          renderGameQuiz(pool);
        }, 700);
      });
    });
  }

  function renderGameTyping() {
    const stage = document.getElementById('vocabGameStage');
    if (!stage) return;
    const list = vocabState.typeList;
    if (vocabState.typeIdx >= list.length) {
      addXp(vocabState.typeScore * 6, 'Hoàn thành Game Gõ Pinyin');
      stage.innerHTML = `
        <div class="text-center py-6 space-y-3">
          <div class="text-4xl">⌨️</div>
          <div class="text-xl font-black text-slate-900">Đạt ${vocabState.typeScore}/${list.length} từ chính xác!</div>
          <button id="btnRetryTypeGame" type="button" class="coro-btn coro-btn-primary px-5 py-2.5 text-xs">🔄 Chơi lại</button>
        </div>
      `;
      document.getElementById('btnRetryTypeGame')?.addEventListener('click', startOrRenderVocabGame);
      return;
    }
    const q = list[vocabState.typeIdx];
    stage.innerHTML = `
      <div class="max-w-lg mx-auto space-y-4">
        <div class="flex items-center justify-between text-xs font-bold text-slate-500">
          <span>Từ ${vocabState.typeIdx + 1}/${list.length}</span>
          <span class="text-emerald-600">Điểm: ${vocabState.typeScore}</span>
        </div>
        <div class="p-6 rounded-2xl bg-slate-50 border border-slate-200 text-center space-y-2">
          <div class="font-hanzi text-5xl font-black text-slate-900">${esc(q.hz)}</div>
          <div class="text-sm font-bold text-slate-700">🇻🇳 ${esc(q.vi)}</div>
          <button id="btnTypeSpeak" type="button" class="coro-btn coro-btn-soft px-3 py-1 text-xs">🔊 Nghe gợi ý</button>
        </div>
        <div class="flex gap-2">
          <input id="vtypeInput" type="text" placeholder="Gõ Pinyin không dấu (vd: ni hao)..." class="flex-1 px-4 py-2.5 rounded-xl border border-slate-300 text-sm font-mono font-bold focus:outline-none focus:border-emerald-500" autocomplete="off" />
          <button id="btnTypeCheck" type="button" class="coro-btn coro-btn-primary px-5 py-2.5 text-xs">Kiểm tra</button>
        </div>
        <div id="vtypeFeedback" class="text-xs font-bold min-h-[20px]"></div>
      </div>
    `;
    const inp = document.getElementById('vtypeInput');
    inp?.focus();
    document.getElementById('btnTypeSpeak')?.addEventListener('click', () => speak(q.hz, 0.85));
    const check = () => {
      const val = (inp?.value || '').trim().toLowerCase().replace(/\s+/g, '');
      const target = (q.pyPlain || '').toLowerCase().replace(/[^a-z]/g, '');
      const fb = document.getElementById('vtypeFeedback');
      if (!val) return;
      if (val === target) {
        vocabState.typeScore++;
        sfx('correct');
        if (fb) fb.innerHTML = `<span class="text-emerald-600">✅ Chính xác! ${esc(q.py)}</span>`;
      } else {
        sfx('wrong');
        if (fb) fb.innerHTML = `<span class="text-rose-600">❌ Đáp án đúng: ${esc(q.py)} (${esc(q.pyPlain)})</span>`;
      }
      setTimeout(() => {
        vocabState.typeIdx++;
        renderGameTyping();
      }, 900);
    };
    document.getElementById('btnTypeCheck')?.addEventListener('click', check);
    inp?.addEventListener('keydown', e => { if (e.key === 'Enter') check(); });
  }

  function renderGameMatching() {
    const stage = document.getElementById('vocabGameStage');
    if (!stage) return;
    const cards = vocabState.matchCards;
    if (vocabState.matchMatched.size === 6) {
      const secs = Math.max(1, Math.round((Date.now() - vocabState.matchStartTs) / 1000));
      addXp(30, 'Ghép cặp Hán–Việt thành công');
      stage.innerHTML = `
        <div class="text-center py-6 space-y-3">
          <div class="text-4xl">🧩</div>
          <div class="text-xl font-black text-slate-900">Xuất sắc! Hoàn thành trong ${secs} giây (${vocabState.matchMoves} lượt)</div>
          <button id="btnRetryMatchGame" type="button" class="coro-btn coro-btn-primary px-5 py-2.5 text-xs">🔄 Chơi ván mới</button>
        </div>
      `;
      document.getElementById('btnRetryMatchGame')?.addEventListener('click', startOrRenderVocabGame);
      return;
    }

    stage.innerHTML = `
      <div class="space-y-3">
        <div class="flex items-center justify-between text-xs font-bold text-slate-500">
          <span>Đã ghép: <b class="text-emerald-600">${vocabState.matchMatched.size}/6 cặp</b></span>
          <span>Số lượt thử: ${vocabState.matchMoves}</span>
        </div>
        <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
          ${cards.map((c, idx) => {
            const matched = vocabState.matchMatched.has(c.key);
            const selected = vocabState.matchSelected.includes(idx);
            return `
              <button type="button" class="match-card coro-card p-3 min-h-[82px] flex flex-col items-center justify-center text-center cursor-pointer transition ${
                matched ? 'opacity-40 bg-emerald-50 border-emerald-300' : selected ? 'ring-2 ring-emerald-500 bg-emerald-50/70' : 'hover:border-emerald-400'
              }" data-idx="${idx}" ${matched ? 'disabled' : ''}>
                <div class="${c.type === 'hz' ? 'font-hanzi text-xl font-black text-slate-900' : 'text-xs font-bold text-slate-800'}">${esc(c.text)}</div>
                ${c.sub ? `<div class="text-[10px] text-slate-500 mt-0.5">${esc(c.sub)}</div>` : ''}
              </button>
            `;
          }).join('')}
        </div>
      </div>
    `;
    stage.querySelectorAll('.match-card').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.idx);
        if (vocabState.matchSelected.includes(idx) || vocabState.matchSelected.length >= 2) return;
        const card = cards[idx];
        if (card.type === 'hz') speak(card.text, 0.85);
        vocabState.matchSelected.push(idx);
        if (vocabState.matchSelected.length === 2) {
          vocabState.matchMoves++;
          const [i1, i2] = vocabState.matchSelected;
          if (cards[i1].key === cards[i2].key && i1 !== i2) {
            vocabState.matchMatched.add(cards[i1].key);
            vocabState.matchSelected = [];
            sfx('correct');
            renderGameMatching();
          } else {
            sfx('wrong');
            renderGameMatching();
            setTimeout(() => {
              vocabState.matchSelected = [];
              renderGameMatching();
            }, 450);
          }
        } else {
          renderGameMatching();
        }
      });
    });
  }

  function renderGameFlashcard() {
    const stage = document.getElementById('vocabGameStage');
    if (!stage) return;
    const list = vocabState.hskFcList;
    const item = list[vocabState.hskFcIdx];
    if (!item) return;
    stage.innerHTML = `
      <div class="max-w-lg mx-auto space-y-4">
        <div class="flex items-center justify-between text-xs font-bold text-slate-500">
          <span>Thẻ ${vocabState.hskFcIdx + 1}/${list.length}</span>
          <button id="btnHskFcSpeak" type="button" class="coro-btn coro-btn-soft px-3 py-1 text-xs">🔊 Nghe</button>
        </div>
        <div id="hskFcBody" class="min-h-[210px] rounded-2xl bg-emerald-50/50 border-2 border-emerald-200 p-6 flex flex-col items-center justify-center text-center cursor-pointer select-none">
          ${!vocabState.hskFcFlipped ? `
            <div class="font-hanzi text-5xl font-black text-slate-900">${esc(item.hz)}</div>
            <div class="text-xs text-slate-400 mt-2">Bấm vào thẻ để lật xem nghĩa & Pinyin</div>
          ` : `
            <div class="font-hanzi text-3xl font-black text-slate-900">${esc(item.hz)}</div>
            <div class="font-mono text-lg font-bold text-rose-600 mt-1">${esc(item.py)}</div>
            <div class="text-xs font-bold text-emerald-700">Hán-Việt: ${esc(item.hv || '—')} • Bồi: ${esc(item.boi || '—')}</div>
            <div class="text-base font-extrabold text-slate-800 mt-1">🇻🇳 ${esc(item.vi)}</div>
          `}
        </div>
        <div class="flex items-center justify-between gap-2">
          <button id="btnHskFcPrev" type="button" class="coro-btn coro-btn-outline flex-1 py-2.5 text-xs">← Trước</button>
          <button id="btnHskFcSave" type="button" class="coro-btn coro-btn-soft flex-1 py-2.5 text-xs">${isSavedWord(item.hz) ? '✓ Đã lưu SRS' : '⭐ Lưu SRS'}</button>
          <button id="btnHskFcNext" type="button" class="coro-btn coro-btn-primary flex-1 py-2.5 text-xs">Tiếp →</button>
        </div>
      </div>
    `;
    document.getElementById('btnHskFcSpeak')?.addEventListener('click', () => speak(item.hz, 0.85));
    document.getElementById('hskFcBody')?.addEventListener('click', () => {
      vocabState.hskFcFlipped = !vocabState.hskFcFlipped;
      renderGameFlashcard();
    });
    document.getElementById('btnHskFcPrev')?.addEventListener('click', () => {
      vocabState.hskFcIdx = (vocabState.hskFcIdx - 1 + list.length) % list.length;
      vocabState.hskFcFlipped = false;
      renderGameFlashcard();
    });
    document.getElementById('btnHskFcNext')?.addEventListener('click', () => {
      vocabState.hskFcIdx = (vocabState.hskFcIdx + 1) % list.length;
      vocabState.hskFcFlipped = false;
      renderGameFlashcard();
    });
    document.getElementById('btnHskFcSave')?.addEventListener('click', () => {
      saveHskWordToSrs(item);
      renderGameFlashcard();
    });
  }

  // =========================================================================
  // 2. CONTEXTUAL GRADED READING — MAC DOC STYLE (view-reading)
  // =========================================================================
  const readState = {
    hskFilter: 'all',
    search: '',
    currentArticle: null,
    showPinyin: true,
    showVi: true,
    fontSize: 'md', // sm | md | lg
    ttsRate: 0.9,
    readingLoopActive: false,
    quizAnswers: {},
    quizSubmitted: false,
  };

  async function renderReadingView() {
    const libEl = document.getElementById('readingLibraryGrid');
    if (!libEl) return;
    if (readState.currentArticle) {
      document.getElementById('readingLibraryWrap')?.classList.add('hidden');
      document.getElementById('readingArticleWrap')?.classList.remove('hidden');
      renderReadingArticle(readState.currentArticle);
      return;
    }
    document.getElementById('readingLibraryWrap')?.classList.remove('hidden');
    document.getElementById('readingArticleWrap')?.classList.add('hidden');

    try {
      const articles = await loadJson('readings', '/data/readings.json');
      const stats = loadStats();
      const q = readState.search.trim().toLowerCase();
      const filtered = articles.filter(a => {
        if (readState.hskFilter !== 'all' && a.hsk !== Number(readState.hskFilter)) return false;
        if (!q) return true;
        return a.titleHz.includes(q) || a.titleVi.toLowerCase().includes(q) || a.topic.toLowerCase().includes(q);
      });
      libEl.innerHTML = filtered.map(a => {
        const done = stats.readIds.includes(a.id);
        return `
          <div class="reading-card coro-card p-4 flex flex-col justify-between gap-3 cursor-pointer hover:border-emerald-400" data-id="${esc(a.id)}">
            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-700">HSK ${a.hsk} • ${esc(a.topic)}</span>
                <span class="text-[11px] font-bold ${done ? 'text-emerald-600' : 'text-slate-400'}">${done ? '✓ Đã đọc' : `⏱️ ${a.readMins} phút`}</span>
              </div>
              <h3 class="font-hanzi text-lg font-black text-slate-900">${esc(a.titleHz)}</h3>
              <p class="text-xs font-semibold text-slate-600">${esc(a.titleVi)}</p>
            </div>
            <div class="flex items-center justify-between pt-2 border-t border-slate-100 text-[11px] font-bold text-emerald-700">
              <span>📖 Bấm từng chữ tra từ điển</span>
              <span>Đọc ngay →</span>
            </div>
          </div>
        `;
      }).join('');
      libEl.querySelectorAll('.reading-card').forEach(card => {
        card.addEventListener('click', () => {
          const art = articles.find(x => x.id === card.dataset.id);
          if (!art) return;
          readState.currentArticle = art;
          readState.quizAnswers = {};
          readState.quizSubmitted = false;
          renderReadingView();
        });
      });
    } catch {
      libEl.innerHTML = '<div class="col-span-full coro-card p-6 text-center text-sm text-rose-600">Không tải được thư viện bài đọc.</div>';
    }
  }

  function showWordDictionaryCard(wordObj) {
    const box = document.getElementById('readingWordDictCard');
    if (!box) return;
    const saved = isSavedWord(wordObj.hz);
    box.classList.remove('hidden');
    box.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="space-y-0.5">
          <div class="flex items-center gap-2">
            <span class="font-hanzi text-2xl font-black text-slate-900">${esc(wordObj.hz)}</span>
            <span class="font-mono text-sm font-bold text-rose-600">${esc(wordObj.py || '—')}</span>
            ${wordObj.hv ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">HV: ${esc(wordObj.hv)}</span>` : ''}
          </div>
          <div class="text-xs font-bold text-slate-700">🇻🇳 ${esc(wordObj.vi || B().CHAR_VI_DICT?.[wordObj.hz] || 'Đang tra nghĩa...')}</div>
        </div>
        <div class="flex items-center gap-2">
          <button id="btnDictSpeak" type="button" class="coro-btn coro-btn-soft px-3 py-1.5 text-xs">🔊 Nghe</button>
          <button id="btnDictSaveSrs" type="button" class="coro-btn coro-btn-primary px-3 py-1.5 text-xs">${saved ? '✓ Đã lưu SRS' : '⭐ Lưu vào Sổ Từ'}</button>
        </div>
      </div>
    `;
    document.getElementById('btnDictSpeak')?.addEventListener('click', () => speak(wordObj.hz, 0.85));
    document.getElementById('btnDictSaveSrs')?.addEventListener('click', () => {
      saveHskWordToSrs({ hz: wordObj.hz, py: wordObj.py, hv: wordObj.hv, vi: wordObj.vi || B().CHAR_VI_DICT?.[wordObj.hz] || '' });
      showWordDictionaryCard(wordObj);
    });
    if (!wordObj.vi && !B().CHAR_VI_DICT?.[wordObj.hz]) {
      fetch(`/api/translate?text=${encodeURIComponent(wordObj.hz)}`)
        .then(r => (r.ok ? r.json() : null))
        .then(d => {
          if (d?.vi) {
            wordObj.vi = d.vi;
            showWordDictionaryCard(wordObj);
          }
        }).catch(() => {});
    }
  }

  function renderReadingArticle(art) {
    const bodyEl = document.getElementById('readingArticleBody');
    const titleEl = document.getElementById('readingArticleTitle');
    const metaEl = document.getElementById('readingArticleMeta');
    const quizEl = document.getElementById('readingArticleQuiz');
    if (!bodyEl) return;

    if (titleEl) titleEl.textContent = `${art.titleHz} — ${art.titleVi}`;
    if (metaEl) metaEl.textContent = `HSK ${art.hsk} • ${art.topic} • ⏱️ ${art.readMins} phút • Bấm vào bất kỳ từ tiếng Trung nào để tra nghĩa & lưu SRS`;

    const sizeClass = readState.fontSize === 'lg' ? 'text-2xl leading-loose' : readState.fontSize === 'sm' ? 'text-base leading-relaxed' : 'text-xl leading-loose';
    bodyEl.innerHTML = art.paragraphs.map((p, pIdx) => `
      <div id="readPara_${pIdx}" class="p-4 rounded-2xl border border-slate-200 bg-white/70 space-y-2 transition">
        <div class="flex items-start justify-between gap-2">
          <div class="font-hanzi ${sizeClass} font-bold text-slate-900 flex flex-wrap items-baseline gap-x-1 gap-y-1">
            ${p.words.map((w, wIdx) => {
              const isPunct = /^[，。！？：、“”‘’,.!?:;]+$/.test(w.hz);
              if (isPunct) return `<span class="text-slate-500">${esc(w.hz)}</span>`;
              return `<button type="button" class="reading-word px-1 py-0.5 rounded-lg hover:bg-emerald-100 hover:text-emerald-800 transition cursor-pointer" data-p="${pIdx}" data-w="${wIdx}">${esc(w.hz)}</button>`;
            }).join('')}
          </div>
          <button type="button" class="read-para-speak coro-btn coro-btn-soft w-8 h-8 p-0 text-xs shrink-0" data-p="${pIdx}" title="Nghe đoạn này">🔊</button>
        </div>
        ${readState.showPinyin ? `<div class="text-xs font-mono font-semibold text-rose-600">${esc(p.py)}</div>` : ''}
        ${readState.showVi ? `<div class="text-xs font-medium text-slate-600">🇻🇳 ${esc(p.vi)}</div>` : ''}
      </div>
    `).join('');

    bodyEl.querySelectorAll('.reading-word').forEach(btn => {
      btn.addEventListener('click', () => {
        bodyEl.querySelectorAll('.reading-word').forEach(x => x.classList.remove('bg-emerald-600', 'text-white'));
        btn.classList.add('bg-emerald-600', 'text-white');
        const w = art.paragraphs[Number(btn.dataset.p)]?.words[Number(btn.dataset.w)];
        if (w) {
          speak(w.hz, 0.85);
          showWordDictionaryCard({ ...w });
        }
      });
    });

    bodyEl.querySelectorAll('.read-para-speak').forEach(btn => {
      btn.addEventListener('click', () => {
        const p = art.paragraphs[Number(btn.dataset.p)];
        if (p) speak(p.hz, readState.ttsRate);
      });
    });

    if (quizEl && Array.isArray(art.quiz)) {
      quizEl.innerHTML = `
        <div class="coro-card p-5 space-y-4">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-extrabold text-slate-900">✅ Bài tập Đọc hiểu (${art.quiz.length} câu)</h3>
            <button id="btnSubmitReadingQuiz" type="button" class="coro-btn coro-btn-primary px-4 py-1.5 text-xs">Chấm điểm</button>
          </div>
          ${art.quiz.map((q, qi) => `
            <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
              <div class="text-xs font-bold text-slate-900">${qi + 1}. ${esc(q.q)}</div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                ${q.options.map((opt, oi) => {
                  const chosen = readState.quizAnswers[qi] === oi;
                  let cls = chosen ? 'coro-btn-primary' : 'coro-btn-outline';
                  if (readState.quizSubmitted) {
                    if (oi === q.answer) cls = '!bg-emerald-600 !text-white !border-emerald-600';
                    else if (chosen) cls = '!bg-rose-600 !text-white !border-rose-600';
                  }
                  return `<button type="button" class="rquiz-opt coro-btn ${cls} px-3 py-2 text-left justify-start text-xs" data-qi="${qi}" data-oi="${oi}">${esc(opt)}</button>`;
                }).join('')}
              </div>
              ${readState.quizSubmitted ? `<div class="text-[11px] font-semibold text-emerald-700">💡 ${esc(q.explainVi)}</div>` : ''}
            </div>
          `).join('')}
        </div>
      `;
      quizEl.querySelectorAll('.rquiz-opt').forEach(btn => {
        btn.addEventListener('click', () => {
          if (readState.quizSubmitted) return;
          readState.quizAnswers[Number(btn.dataset.qi)] = Number(btn.dataset.oi);
          renderReadingArticle(art);
        });
      });
      document.getElementById('btnSubmitReadingQuiz')?.addEventListener('click', () => {
        readState.quizSubmitted = true;
        let correct = 0;
        art.quiz.forEach((q, qi) => { if (readState.quizAnswers[qi] === q.answer) correct++; });
        const st = loadStats();
        if (!st.readIds.includes(art.id)) {
          st.readIds.push(art.id);
          saveStats(st);
          addXp(25, `Hoàn thành bài đọc "${art.titleVi}"`);
        }
        sfx(correct >= 2 ? 'correct' : 'wrong');
        toast(`📖 Kết quả đọc hiểu: ${correct}/${art.quiz.length} câu đúng!`, 'success');
        renderReadingArticle(art);
      });
    }
  }

  // =========================================================================
  // 3. COMMUNICATION & AI ROLEPLAY SPEAKING (view-speaking)
  // =========================================================================
  const spkState = {
    hskFilter: 'all',
    currentDialogue: null,
    activeTurnIdx: 0,
    showPinyin: true,
    showBoi: true,
    showVi: true,
    recognition: null,
    turnScores: {},
  };

  function scoreChineseSpeech(expectedHz, spokenText) {
    const clean = s => String(s || '').replace(/[^\u4e00-\u9fff]/g, '');
    const exp = clean(expectedHz);
    const spk = clean(spokenText);
    if (!exp) return { pct: 0, chars: [] };
    const spkSet = new Set(spk.split(''));
    let hit = 0;
    const chars = exp.split('').map(ch => {
      const ok = spkSet.has(ch);
      if (ok) hit++;
      return { ch, ok };
    });
    return { pct: Math.round((hit / exp.length) * 100), chars };
  }

  async function renderSpeakingView() {
    const listEl = document.getElementById('speakingScenarioGrid');
    if (!listEl) return;
    if (spkState.currentDialogue) {
      document.getElementById('speakingGalleryWrap')?.classList.add('hidden');
      document.getElementById('speakingStudioWrap')?.classList.remove('hidden');
      renderSpeakingStudio(spkState.currentDialogue);
      return;
    }
    document.getElementById('speakingGalleryWrap')?.classList.remove('hidden');
    document.getElementById('speakingStudioWrap')?.classList.add('hidden');

    try {
      const dlgs = await loadJson('dialogues', '/data/dialogues.json');
      const filtered = dlgs.filter(d => spkState.hskFilter === 'all' || d.hsk === Number(spkState.hskFilter));
      listEl.innerHTML = filtered.map(d => `
        <div class="dlg-card coro-card p-4 flex flex-col justify-between gap-3 cursor-pointer hover:border-emerald-400" data-id="${esc(d.id)}">
          <div class="space-y-1.5">
            <div class="flex items-center justify-between">
              <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-700">HSK ${d.hsk} • ${esc(d.topic)}</span>
              <span class="text-[11px] font-bold text-slate-400">${d.turns.length} lượt thoại</span>
            </div>
            <h3 class="text-sm font-black text-slate-900">${esc(d.title)}</h3>
            <p class="text-xs text-slate-500">${esc(d.desc)}</p>
          </div>
          <div class="flex flex-wrap gap-1">
            ${d.keyPhrases.slice(0, 2).map(k => `<span class="px-2 py-0.5 rounded-lg bg-slate-100 text-[11px] font-hanzi font-bold text-slate-700">${esc(k)}</span>`).join('')}
          </div>
        </div>
      `).join('');
      listEl.querySelectorAll('.dlg-card').forEach(c => {
        c.addEventListener('click', () => {
          spkState.currentDialogue = dlgs.find(x => x.id === c.dataset.id) || null;
          spkState.activeTurnIdx = 0;
          spkState.turnScores = {};
          renderSpeakingView();
        });
      });
    } catch {
      listEl.innerHTML = '<div class="col-span-full coro-card p-6 text-center text-sm text-rose-600">Không tải được kho hội thoại giao tiếp.</div>';
    }
  }

  function renderSpeakingStudio(dlg) {
    const titleEl = document.getElementById('spkStudioTitle');
    const descEl = document.getElementById('spkStudioDesc');
    const turnsEl = document.getElementById('spkTurnsContainer');
    const phrasesEl = document.getElementById('spkKeyPhrases');
    if (titleEl) titleEl.textContent = `${dlg.title} (HSK ${dlg.hsk})`;
    if (descEl) descEl.textContent = dlg.desc;
    if (phrasesEl) {
      phrasesEl.innerHTML = dlg.keyPhrases.map(p => `
        <button type="button" class="spk-phrase-btn px-2.5 py-1 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-hanzi font-bold text-emerald-800 hover:bg-emerald-100" data-hz="${esc(p)}">🔊 ${esc(p)}</button>
      `).join('');
      phrasesEl.querySelectorAll('.spk-phrase-btn').forEach(b => b.addEventListener('click', () => speak(b.dataset.hz, 0.85)));
    }
    if (!turnsEl) return;

    turnsEl.innerHTML = dlg.turns.map((t, i) => {
      const isB = t.role === 'B';
      const active = i === spkState.activeTurnIdx;
      const sc = spkState.turnScores[i];
      return `
        <div class="p-4 rounded-2xl border ${active ? 'border-emerald-500 ring-2 ring-emerald-500/20' : 'border-slate-200'} ${isB ? 'bg-emerald-50/50 ml-0 md:ml-8' : 'bg-white mr-0 md:mr-8'} space-y-1.5">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-extrabold ${isB ? 'text-emerald-700' : 'text-slate-600'}">${isB ? '🎤 ' : '🗣️ '}${esc(t.speaker)}</span>
            <div class="flex items-center gap-1.5">
              ${sc ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold ${sc.pct >= 70 ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-800'}">Khớp ${sc.pct}%</span>` : ''}
              <button type="button" class="spk-turn-play coro-btn coro-btn-soft px-2.5 py-1 text-[11px]" data-i="${i}">🔊 Nghe</button>
              ${isB ? `<button type="button" class="spk-turn-mic coro-btn coro-btn-primary px-2.5 py-1 text-[11px]" data-i="${i}">🎤 Nói vai B</button>` : ''}
            </div>
          </div>
          <div class="font-hanzi text-lg font-black text-slate-900">
            ${sc ? sc.chars.map(c => `<span class="${c.ok ? 'text-emerald-600' : 'text-rose-500'}">${esc(c.ch)}</span>`).join('') : esc(t.hz)}
          </div>
          ${spkState.showPinyin ? `<div class="text-xs font-mono font-bold text-rose-600">${esc(t.py)}</div>` : ''}
          ${spkState.showBoi ? `<div class="text-[11px] font-semibold text-emerald-700">🗣️ Bồi: ${esc(t.boi)}</div>` : ''}
          ${spkState.showVi ? `<div class="text-xs text-slate-600">🇻🇳 ${esc(t.vi)}</div>` : ''}
        </div>
      `;
    }).join('');

    turnsEl.querySelectorAll('.spk-turn-play').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.i);
        spkState.activeTurnIdx = i;
        speak(dlg.turns[i].hz, 0.85);
      });
    });

    turnsEl.querySelectorAll('.spk-turn-mic').forEach(btn => {
      btn.addEventListener('click', () => startRoleplayMic(dlg, Number(btn.dataset.i)));
    });
  }

  function startRoleplayMic(dlg, turnIdx) {
    const turn = dlg.turns[turnIdx];
    if (!turn) return;
    spkState.activeTurnIdx = turnIdx;
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      speak(turn.hz, 0.85);
      spkState.turnScores[turnIdx] = { pct: 100, chars: turn.hz.replace(/[^\u4e00-\u9fff]/g, '').split('').map(ch => ({ ch, ok: true })) };
      toast('Trình duyệt chưa hỗ trợ Mic nhận diện giọng nói — đã phát mẫu chuẩn để bạn đọc theo!', 'info');
      renderSpeakingStudio(dlg);
      return;
    }
    try {
      const rec = new SpeechRec();
      rec.lang = 'zh-CN';
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      toast('🎙️ Đang nghe bạn nói tiếng Trung...', 'info');
      rec.onresult = (ev) => {
        const transcript = ev.results?.[0]?.[0]?.transcript || '';
        const res = scoreChineseSpeech(turn.hz, transcript);
        spkState.turnScores[turnIdx] = res;
        sfx(res.pct >= 70 ? 'correct' : 'wrong');
        toast(`🎯 Bạn nói: "${transcript}" — Đạt ${res.pct}%!`, res.pct >= 70 ? 'success' : 'warn');
        if (res.pct >= 70) addXp(15, 'Luyện nói Roleplay');
        renderSpeakingStudio(dlg);
      };
      rec.onerror = () => {
        toast('Không thu được âm thanh rõ, hãy thử lại hoặc nghe mẫu chuẩn.', 'warn');
      };
      rec.start();
    } catch {
      speak(turn.hz, 0.85);
    }
  }

  async function askSpeakingAiCoach(promptText) {
    const outEl = document.getElementById('spkAiCoachOutput');
    if (!outEl) return;
    outEl.classList.remove('hidden');
    outEl.textContent = '🤖 AI Coach đang phân tích tình huống...';
    const headers = { 'Content-Type': 'application/json' };
    const tok = B().state?.accessToken;
    if (tok) headers.Authorization = `Bearer ${tok}`;
    try {
      const r = await fetch('/api/ai-proxy', {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: promptText }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        outEl.textContent = d?.code === 'PREMIUM_REQUIRED'
          ? '👑 Tính năng AI Coach chuyên sâu dành cho thành viên Premium (Free vẫn dùng đầy đủ Roleplay & Chấm điểm phát âm miễn phí!).'
          : (d?.error || 'AI Coach đang bận, bạn hãy thử lại sau giây lát.');
        return;
      }
      outEl.textContent = d?.text || d?.reply || 'Đã sẵn sàng!';
    } catch {
      outEl.textContent = 'Không thể kết nối AI Coach lúc này.';
    }
  }

  // =========================================================================
  // 4. HSK 1-6 MOCK EXAM CENTER (view-exam)
  // =========================================================================
  const examState = {
    activeExam: null,
    qIdx: 0,
    answers: {},
    submitted: false,
    secondsLeft: 0,
    timerId: null,
    ttsRate: 0.9,
  };

  function stopExamTimer() {
    if (examState.timerId) {
      clearInterval(examState.timerId);
      examState.timerId = null;
    }
  }

  async function renderExamView() {
    const lobbyEl = document.getElementById('examLobbyGrid');
    if (!lobbyEl) return;
    if (examState.activeExam) {
      document.getElementById('examLobbyWrap')?.classList.add('hidden');
      document.getElementById('examRunnerWrap')?.classList.remove('hidden');
      renderExamRunner();
      return;
    }
    stopExamTimer();
    document.getElementById('examLobbyWrap')?.classList.remove('hidden');
    document.getElementById('examRunnerWrap')?.classList.add('hidden');

    try {
      const exams = await loadJson('exams', '/data/hsk_exams.json');
      const stats = loadStats();
      lobbyEl.innerHTML = exams.map(ex => {
        const best = stats.examBest?.[ex.id];
        return `
          <div class="coro-card p-5 flex flex-col justify-between gap-3">
            <div class="space-y-2">
              <div class="flex items-center justify-between">
                <span class="px-2.5 py-0.5 rounded-full text-xs font-black bg-emerald-100 text-emerald-700">HSK ${ex.hsk}</span>
                ${best !== undefined ? `<span class="text-xs font-extrabold ${best >= 60 ? 'text-emerald-600' : 'text-amber-600'}">Cao nhất: ${best}%</span>` : '<span class="text-xs text-slate-400">Chưa thi</span>'}
              </div>
              <h3 class="text-base font-black text-slate-900">${esc(ex.title)}</h3>
              <p class="text-xs text-slate-500">${esc(ex.desc)}</p>
            </div>
            <div class="flex items-center justify-between pt-3 border-t border-slate-100">
              <span class="text-[11px] font-bold text-slate-500">📝 ${ex.questions.length} câu • ⏱️ ${ex.durationMins} phút</span>
              <button type="button" class="exam-start-btn coro-btn coro-btn-primary px-4 py-2 text-xs" data-id="${esc(ex.id)}">Bắt đầu thi →</button>
            </div>
          </div>
        `;
      }).join('');
      lobbyEl.querySelectorAll('.exam-start-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const ex = exams.find(x => x.id === btn.dataset.id);
          if (!ex) return;
          examState.activeExam = ex;
          examState.qIdx = 0;
          examState.answers = {};
          examState.submitted = false;
          examState.secondsLeft = ex.durationMins * 60;
          stopExamTimer();
          examState.timerId = setInterval(() => {
            if (examState.submitted) { stopExamTimer(); return; }
            examState.secondsLeft = Math.max(0, examState.secondsLeft - 1);
            const tEl = document.getElementById('examTimerDisplay');
            if (tEl) {
              const m = String(Math.floor(examState.secondsLeft / 60)).padStart(2, '0');
              const s = String(examState.secondsLeft % 60).padStart(2, '0');
              tEl.textContent = `${m}:${s}`;
            }
            if (examState.secondsLeft === 0) submitActiveExam();
          }, 1000);
          renderExamView();
        });
      });
    } catch {
      lobbyEl.innerHTML = '<div class="col-span-full coro-card p-6 text-center text-sm text-rose-600">Không tải được ngân hàng đề thi HSK.</div>';
    }
  }

  function submitActiveExam() {
    const ex = examState.activeExam;
    if (!ex || examState.submitted) return;
    examState.submitted = true;
    stopExamTimer();
    let totalCorrect = 0;
    const secStats = {};
    ex.questions.forEach((q, idx) => {
      if (!secStats[q.section]) secStats[q.section] = { right: 0, total: 0 };
      secStats[q.section].total++;
      if (examState.answers[idx] === q.answer) {
        totalCorrect++;
        secStats[q.section].right++;
      }
    });
    const pct = Math.round((totalCorrect / ex.questions.length) * 100);
    const st = loadStats();
    st.examBest[ex.id] = Math.max(st.examBest[ex.id] || 0, pct);
    st.examHistory.unshift({ id: ex.id, title: ex.title, pct, at: Date.now() });
    st.examHistory = st.examHistory.slice(0, 15);
    saveStats(st);
    if (pct >= ex.passScore) {
      sfx('correct');
      addXp(50, `Đỗ bài thi ${ex.title}`);
    } else {
      sfx('wrong');
    }
    renderExamRunner(secStats, pct, totalCorrect);
  }

  function renderExamRunner(secStats, pct, totalCorrect) {
    const ex = examState.activeExam;
    if (!ex) return;
    const titleEl = document.getElementById('examRunnerTitle');
    const navEl = document.getElementById('examQuestionNav');
    const cardEl = document.getElementById('examQuestionCard');
    const resEl = document.getElementById('examResultSummary');
    if (titleEl) titleEl.textContent = ex.title;

    if (navEl) {
      navEl.innerHTML = ex.questions.map((q, idx) => {
        const answered = examState.answers[idx] !== undefined;
        let cls = idx === examState.qIdx ? 'ring-2 ring-emerald-500 bg-emerald-600 text-white' : answered ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600';
        if (examState.submitted) {
          cls = examState.answers[idx] === q.answer ? 'bg-emerald-600 text-white' : 'bg-rose-500 text-white';
        }
        return `<button type="button" class="exam-q-pill w-8 h-8 rounded-lg text-xs font-extrabold ${cls}" data-idx="${idx}">${idx + 1}</button>`;
      }).join('');
      navEl.querySelectorAll('.exam-q-pill').forEach(b => {
        b.addEventListener('click', () => {
          examState.qIdx = Number(b.dataset.idx);
          renderExamRunner();
        });
      });
    }

    if (resEl) {
      if (examState.submitted) {
        let rightCnt = 0;
        const calcSec = {};
        ex.questions.forEach((q, idx) => {
          if (!calcSec[q.section]) calcSec[q.section] = { right: 0, total: 0 };
          calcSec[q.section].total++;
          if (examState.answers[idx] === q.answer) { rightCnt++; calcSec[q.section].right++; }
        });
        const finalPct = Math.round((rightCnt / ex.questions.length) * 100);
        const passed = finalPct >= ex.passScore;
        resEl.classList.remove('hidden');
        resEl.innerHTML = `
          <div class="coro-card p-5 border-2 ${passed ? 'border-emerald-400 bg-emerald-50/50' : 'border-amber-400 bg-amber-50/50'} space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="text-lg font-black text-slate-900">${passed ? '🎉 ĐẠT CHUẨN' : '💪 CẦN ÔN THÊM'} — ${rightCnt}/${ex.questions.length} câu (${finalPct}%)</div>
              <button id="btnRetryExam" type="button" class="coro-btn coro-btn-primary px-4 py-2 text-xs">🔄 Làm lại đề này</button>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
              ${Object.entries(calcSec).map(([sec, s]) => `
                <div class="p-2.5 rounded-xl bg-white border border-slate-200 text-xs font-bold flex items-center justify-between">
                  <span>${esc(sec)}</span>
                  <span class="text-emerald-700">${s.right}/${s.total}</span>
                </div>
              `).join('')}
            </div>
          </div>
        `;
        document.getElementById('btnRetryExam')?.addEventListener('click', () => {
          examState.qIdx = 0;
          examState.answers = {};
          examState.submitted = false;
          examState.secondsLeft = ex.durationMins * 60;
          renderExamRunner();
        });
      } else {
        resEl.classList.add('hidden');
      }
    }

    if (!cardEl) return;
    const q = ex.questions[examState.qIdx];
    const chosen = examState.answers[examState.qIdx];
    cardEl.innerHTML = `
      <div class="space-y-4">
        <div class="flex items-center justify-between">
          <span class="px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-emerald-100 text-emerald-700">${esc(q.section)} • Câu ${examState.qIdx + 1}/${ex.questions.length}</span>
          ${q.audioText ? `<button id="btnExamSpeakQ" type="button" class="coro-btn coro-btn-soft px-3 py-1.5 text-xs">🔊 Nghe câu hỏi</button>` : ''}
        </div>
        <div class="space-y-1">
          <div class="font-hanzi text-lg font-black text-slate-900">${esc(q.promptHz)}</div>
          ${q.promptPy ? `<div class="text-xs font-mono text-rose-600 font-semibold">${esc(q.promptPy)}</div>` : ''}
        </div>
        <div class="space-y-2">
          ${q.options.map((opt, oi) => {
            let cls = chosen === oi ? 'coro-btn-primary' : 'coro-btn-outline';
            if (examState.submitted) {
              if (oi === q.answer) cls = '!bg-emerald-600 !text-white !border-emerald-600';
              else if (chosen === oi) cls = '!bg-rose-600 !text-white !border-rose-600';
            }
            return `<button type="button" class="exam-opt-btn coro-btn ${cls} w-full p-3.5 text-left justify-start text-xs font-bold" data-oi="${oi}">${String.fromCharCode(65 + oi)}. ${esc(opt)}</button>`;
          }).join('')}
        </div>
        ${examState.submitted ? `<div class="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800">💡 Giải thích: ${esc(q.explainVi)}</div>` : ''}
        <div class="flex items-center justify-between pt-2">
          <button id="btnExamPrevQ" type="button" class="coro-btn coro-btn-outline px-4 py-2 text-xs" ${examState.qIdx === 0 ? 'disabled' : ''}>← Câu trước</button>
          <div class="flex gap-2">
            ${!examState.submitted ? `<button id="btnExamSubmitNow" type="button" class="coro-btn coro-btn-dark px-4 py-2 text-xs">✅ Nộp bài</button>` : ''}
            <button id="btnExamNextQ" type="button" class="coro-btn coro-btn-primary px-4 py-2 text-xs" ${examState.qIdx >= ex.questions.length - 1 ? 'disabled' : ''}>Câu tiếp →</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('btnExamSpeakQ')?.addEventListener('click', () => speak(q.audioText, examState.ttsRate));
    cardEl.querySelectorAll('.exam-opt-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (examState.submitted) return;
        examState.answers[examState.qIdx] = Number(btn.dataset.oi);
        renderExamRunner();
      });
    });
    document.getElementById('btnExamPrevQ')?.addEventListener('click', () => {
      if (examState.qIdx > 0) { examState.qIdx--; renderExamRunner(); }
    });
    document.getElementById('btnExamNextQ')?.addEventListener('click', () => {
      if (examState.qIdx < ex.questions.length - 1) { examState.qIdx++; renderExamRunner(); }
    });
    document.getElementById('btnExamSubmitNow')?.addEventListener('click', submitActiveExam);
  }

  // =========================================================================
  // 5. EVENT BINDINGS & LIFECYCLE
  // =========================================================================
  function bindEventsOnce() {
    if (window.__coroHubBound) return;
    window.__coroHubBound = true;

    // Home Quick Hub navigation buttons
    document.querySelectorAll('[data-jump-view]').forEach(el => {
      el.addEventListener('click', () => B().switchView?.(el.dataset.jumpView));
    });

    // Vocab sub-tabs
    document.querySelectorAll('.vocab-sub-tab').forEach(btn => {
      btn.addEventListener('click', () => switchVocabSubTab(btn.dataset.vsub));
    });
    document.querySelectorAll('.hsk-level-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        vocabState.hskLevel = Number(btn.dataset.hsk);
        vocabState.topic = 'all';
        document.querySelectorAll('.hsk-level-pill').forEach(b => b.classList.toggle('active', b === btn));
        if (vocabState.subTab === 'hsk-bank') renderHskBank();
        if (vocabState.subTab === 'games') startOrRenderVocabGame();
      });
    });
    document.getElementById('hskBankTopicFilter')?.addEventListener('change', e => {
      vocabState.topic = e.target.value;
      renderHskBank();
    });
    document.getElementById('hskBankSearch')?.addEventListener('input', e => {
      vocabState.search = e.target.value;
      renderHskBank();
    });
    document.getElementById('btnHskImportBatch')?.addEventListener('click', async () => {
      const list = await loadJson('hskVocab', '/data/hsk_vocab.json');
      const batch = list.filter(w => w.hsk === vocabState.hskLevel).slice(0, 10);
      let added = 0;
      batch.forEach(w => { if (saveHskWordToSrs(w, true)) added++; });
      toast(added ? `📚 Đã nạp ${added} từ HSK ${vocabState.hskLevel} vào Sổ SRS!` : 'Các từ này đã có sẵn trong Sổ SRS!', 'success');
      renderHskBank();
    });

    // Vocab Games
    document.querySelectorAll('.vgame-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        vocabState.gameMode = btn.dataset.gmode;
        startOrRenderVocabGame();
      });
    });
    document.getElementById('vgameSourceSelect')?.addEventListener('change', e => {
      vocabState.gameSource = e.target.value;
      startOrRenderVocabGame();
    });

    // SRS Grading buttons inside Flashcard player
    document.querySelectorAll('.srs-grade-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const cur = B().state?.fcList?.[B().state?.fcIdx];
        if (!cur) return;
        gradeSrsWord(cur.hz, btn.dataset.srs);
        B().state.fcIdx = (B().state.fcIdx + 1) % B().state.fcList.length;
        B().state.fcFlipped = false;
        const next = B().state.fcList[B().state.fcIdx];
        if (next) {
          document.getElementById('fcCounterLabel').textContent = `${B().state.fcIdx + 1} / ${B().state.fcList.length}`;
          document.getElementById('fcHanzi').textContent = next.hz;
          document.getElementById('fcBackHanzi').textContent = next.hz;
          document.getElementById('fcBackPinyin').textContent = next.py || '';
          document.getElementById('fcBackBoi').textContent = `🗣️ Đọc bồi: ${next.boi || '—'}`;
          document.getElementById('fcBackVi').textContent = `🇻🇳 ${next.vi || '—'}`;
          document.getElementById('fcFrontContent')?.classList.remove('hidden');
          document.getElementById('fcBackContent')?.classList.add('hidden');
        }
      });
    });

    // Reading controls
    document.querySelectorAll('.read-hsk-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        readState.hskFilter = btn.dataset.hsk;
        document.querySelectorAll('.read-hsk-pill').forEach(b => b.classList.toggle('active', b === btn));
        renderReadingView();
      });
    });
    document.getElementById('readingSearchInput')?.addEventListener('input', e => {
      readState.search = e.target.value;
      renderReadingView();
    });
    document.getElementById('btnReadingBack')?.addEventListener('click', () => {
      readState.readingLoopActive = false;
      window.speechSynthesis?.cancel();
      readState.currentArticle = null;
      renderReadingView();
    });
    document.getElementById('btnToggleReadPinyin')?.addEventListener('click', () => {
      readState.showPinyin = !readState.showPinyin;
      if (readState.currentArticle) renderReadingArticle(readState.currentArticle);
    });
    document.getElementById('btnToggleReadVi')?.addEventListener('click', () => {
      readState.showVi = !readState.showVi;
      if (readState.currentArticle) renderReadingArticle(readState.currentArticle);
    });
    document.getElementById('btnReadAllArticle')?.addEventListener('click', () => {
      const art = readState.currentArticle;
      if (!art) return;
      if (readState.readingLoopActive) {
        readState.readingLoopActive = false;
        window.speechSynthesis?.cancel();
        return;
      }
      readState.readingLoopActive = true;
      let idx = 0;
      const playNext = () => {
        if (!readState.readingLoopActive || idx >= art.paragraphs.length) {
          readState.readingLoopActive = false;
          return;
        }
        speak(art.paragraphs[idx].hz, readState.ttsRate, () => {
          idx++;
          playNext();
        });
      };
      playNext();
    });

    // Speaking controls
    document.querySelectorAll('.spk-hsk-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        spkState.hskFilter = btn.dataset.hsk;
        document.querySelectorAll('.spk-hsk-pill').forEach(b => b.classList.toggle('active', b === btn));
        renderSpeakingView();
      });
    });
    document.getElementById('btnSpkBack')?.addEventListener('click', () => {
      window.speechSynthesis?.cancel();
      spkState.currentDialogue = null;
      renderSpeakingView();
    });
    document.getElementById('btnSpkPlayAll')?.addEventListener('click', () => {
      const dlg = spkState.currentDialogue;
      if (!dlg) return;
      let i = 0;
      const next = () => {
        if (i >= dlg.turns.length) return;
        spkState.activeTurnIdx = i;
        renderSpeakingStudio(dlg);
        speak(dlg.turns[i].hz, 0.85, () => { i++; next(); });
      };
      next();
    });
    document.getElementById('btnSpkAiCoach')?.addEventListener('click', () => {
      const dlg = spkState.currentDialogue;
      if (!dlg) return;
      askSpeakingAiCoach(`Giải thích ngắn gọn bằng tiếng Việt 3 mẫu câu giao tiếp quan trọng nhất trong chủ đề "${dlg.title}": ${dlg.keyPhrases.join(', ')}`);
    });

    // Exam controls
    document.getElementById('btnExamBackLobby')?.addEventListener('click', () => {
      examState.activeExam = null;
      stopExamTimer();
      renderExamView();
    });
  }

  window.CoroLearningHub = {
    onViewActivated(viewName) {
      bindEventsOnce();
      renderHomeHubBar();
      if (viewName === 'vocab') switchVocabSubTab(vocabState.subTab || 'hsk-bank');
      if (viewName === 'reading') renderReadingView();
      if (viewName === 'speaking') renderSpeakingView();
      if (viewName === 'exam') renderExamView();
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      bindEventsOnce();
      renderHomeHubBar();
    });
  } else {
    bindEventsOnce();
    renderHomeHubBar();
  }
})();
