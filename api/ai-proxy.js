import { ensureProfile, getMockDb, isSupabaseConfigured, verifyUserJwt } from '../lib/supabase.js';
import { isProfilePremium } from '../lib/quota.js';

const DEFAULT_BASE_URL = 'https://api.freellmapi.com/v1/chat/completions';
const DEFAULT_MODELS = ['gpt-4o-mini', 'llama-3.3-70b-versatile', 'auto'];
const DEFAULT_GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.0-flash-lite'];
const MAX_PROMPT_CHARS = 12000;
const MAX_AUDIO_BASE64_CHARS = 3_700_000;
const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_MS = 60_000;

const rateBuckets = new Map();

function isRateLimited(userId) {
  const now = Date.now();
  const prev = (rateBuckets.get(userId) || []).filter(ts => now - ts < RATE_LIMIT_WINDOW_MS);
  if (prev.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(userId, prev);
    return true;
  }
  prev.push(now);
  rateBuckets.set(userId, prev);
  return false;
}

function redactSecrets(str) {
  return String(str || '').replace(/\b(?:AQ\.[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]');
}

function parseListEnv(val) {
  return String(val || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

function toGeminiPayload(messages, temperature, maxTokens) {
  const systemParts = [];
  const contents = [];
  for (const m of messages) {
    const content = String(m?.content || '').trim();
    if (!content) continue;
    if (m?.role === 'system') {
      systemParts.push({ text: content });
    } else {
      contents.push({
        role: m?.role === 'assistant' || m?.role === 'model' ? 'model' : 'user',
        parts: [{ text: content }],
      });
    }
  }
  const payload = {
    contents: contents.length ? contents : [{ role: 'user', parts: [{ text: 'Xin chào' }] }],
    generationConfig: {
      temperature,
      maxOutputTokens: maxTokens,
    },
  };
  if (systemParts.length) {
    payload.systemInstruction = { parts: systemParts };
  }
  return payload;
}

async function callGemini(model, apiKey, payload, timeoutMs = 25000) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const upstream = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!upstream.ok) {
    const errTxt = await upstream.text().catch(() => '');
    throw new Error(`HTTP ${upstream.status}: ${redactSecrets(errTxt).slice(0, 140)}`);
  }
  const data = await upstream.json();
  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts) ? parts.map(p => p?.text || '').join('').trim() : '';
  if (!text) throw new Error('Empty Gemini response');
  return text;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');

  try {
    const user = await verifyUserJwt(req);
    if (!user || !user.id) {
      return res.status(401).json({
        error: 'Vui lòng đăng nhập tài khoản Premium để sử dụng trợ lý AI.',
        code: 'AUTH_REQUIRED',
      });
    }

    if (!isSupabaseConfigured() && !getMockDb()) {
      return res.status(503).json({
        error: 'Hệ thống AI chưa sẵn sàng (chưa cấu hình Supabase).',
        code: 'DB_UNCONFIGURED',
      });
    }

    const profile = await ensureProfile(user);
    if (!isProfilePremium(profile)) {
      return res.status(403).json({
        error: 'Tính năng AI nâng cao dành riêng cho thành viên CoroPinyin Premium.',
        code: 'PREMIUM_REQUIRED',
      });
    }

    if (isRateLimited(user.id)) {
      return res.status(429).json({
        error: 'Bạn đang gửi yêu cầu AI quá nhanh, vui lòng thử lại sau vài giây.',
        code: 'RATE_LIMITED',
      });
    }

    const geminiKeys = parseListEnv(process.env.GEMINI_API_KEY);
    const freeLlmKeys = parseListEnv(process.env.FREELLMAPI_KEY);
    if (!geminiKeys.length && !freeLlmKeys.length) {
      return res.status(503).json({
        error: 'Máy chủ chưa cấu hình GEMINI_API_KEY hoặc FREELLMAPI_KEY.',
        code: 'AI_UNCONFIGURED',
      });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const envGeminiModels = parseListEnv(process.env.GEMINI_MODELS);
    const geminiModels = envGeminiModels.length ? envGeminiModels : DEFAULT_GEMINI_MODELS;
    const started = Date.now();
    let lastError = 'Upstream AI unavailable';

    // Mode A: Audio Transcribe via server-side Gemini Audio (PRO)
    if (body.mode === 'audio_transcribe') {
      if (!geminiKeys.length) {
        return res.status(503).json({
          error: 'Máy chủ chưa cấu hình GEMINI_API_KEY cho tính năng tách phụ đề Audio AI.',
          code: 'AI_UNCONFIGURED',
        });
      }
      const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
      if (!audioBase64 || audioBase64.length > MAX_AUDIO_BASE64_CHARS) {
        return res.status(400).json({
          error: 'Dữ liệu audio không hợp lệ hoặc vượt quá giới hạn (~2.6MB cho server proxy).',
          code: 'BAD_AUDIO',
        });
      }
      const audioMime = String(body.audioMime || 'audio/mp3').trim() || 'audio/mp3';
      const transcribePrompt = 'Transcribe this Mandarin Chinese audio into a JSON array of sentences with timestamps and natural Vietnamese translation. Return ONLY valid JSON array: [{"start":0,"end":5,"hz":"你好","vi":"Xin chào"}]';
      const audioPayload = {
        contents: [{
          role: 'user',
          parts: [
            { text: transcribePrompt },
            { inline_data: { mime_type: audioMime, data: audioBase64 } },
          ],
        }],
      };
      for (const key of geminiKeys) {
        for (const model of geminiModels) {
          try {
            const raw = await callGemini(model, key, audioPayload, 45000);
            const match = raw.match(/\[[\s\S]*\]/);
            const parsed = JSON.parse(match ? match[0] : raw);
            const segments = (Array.isArray(parsed) ? parsed : [])
              .map(s => ({
                start: Number(s?.start) || 0,
                end: Number(s?.end) || (Number(s?.start) || 0) + 5,
                hz: String(s?.hz || '').trim(),
                vi: String(s?.vi || '').trim(),
              }))
              .filter(s => /[\u4e00-\u9fff]/.test(s.hz));
            if (!segments.length) {
              lastError = 'No Chinese segments extracted from audio';
              continue;
            }
            return res.status(200).json({
              segments,
              model,
              provider: 'CoroPinyin Pro AI (Gemini Audio)',
              ms: Date.now() - started,
            });
          } catch (err) {
            lastError = redactSecrets(err?.message || err);
          }
        }
      }
      return res.status(502).json({
        error: `AI tách phụ đề Audio tạm thời lỗi (${redactSecrets(lastError)})`,
        code: 'AI_UPSTREAM_ERROR',
      });
    }

    // Mode B: Text Chat / Explanation / Translation / Pronunciation Coach
    let messages = Array.isArray(body.messages) ? body.messages : null;
    if (!messages || !messages.length) {
      const prompt = String(body.prompt || '').trim();
      if (!prompt) {
        return res.status(400).json({ error: 'Thiếu nội dung prompt', code: 'BAD_REQUEST' });
      }
      messages = [];
      if (body.system) {
        messages.push({ role: 'system', content: String(body.system).slice(0, 2000) });
      }
      messages.push({ role: 'user', content: prompt });
    }

    const totalLen = messages.reduce((sum, m) => sum + String(m?.content || '').length, 0);
    if (totalLen === 0 || totalLen > MAX_PROMPT_CHARS) {
      return res.status(400).json({ error: `Độ dài câu hỏi vượt quá giới hạn (${MAX_PROMPT_CHARS} ký tự).`, code: 'PROMPT_TOO_LONG' });
    }

    const temperature = Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : 0.3;
    const maxTokens = Math.min(2048, Math.max(128, Number(body.maxTokens) || 900));

    // 1. Primary: Google AI Studio Gemini (Server-side GEMINI_API_KEY)
    if (geminiKeys.length) {
      const geminiPayload = toGeminiPayload(messages, temperature, maxTokens);
      for (const key of geminiKeys) {
        for (const model of geminiModels) {
          try {
            const text = await callGemini(model, key, geminiPayload, 25000);
            return res.status(200).json({
              text,
              model,
              provider: 'CoroPinyin Pro AI (Gemini)',
              ms: Date.now() - started,
            });
          } catch (err) {
            lastError = redactSecrets(err?.message || err);
          }
        }
      }
    }

    // 2. Fallback: FreeLLMAPI
    if (freeLlmKeys.length) {
      const baseUrl = String(process.env.FREELLMAPI_BASE_URL || DEFAULT_BASE_URL).trim();
      const envModels = parseListEnv(process.env.FREELLMAPI_MODELS);
      const models = envModels.length ? envModels : DEFAULT_MODELS;

      for (const key of freeLlmKeys) {
        for (const model of models) {
          try {
            const upstream = await fetch(baseUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
              },
              body: JSON.stringify({
                model,
                messages,
                temperature,
                max_tokens: maxTokens,
              }),
              signal: AbortSignal.timeout(25000),
            });
            if (!upstream.ok) {
              const errTxt = await upstream.text().catch(() => '');
              lastError = `HTTP ${upstream.status}: ${redactSecrets(errTxt).slice(0, 120)}`;
              continue;
            }
            const data = await upstream.json();
            const text = String(data?.choices?.[0]?.message?.content || '').trim();
            if (!text) {
              lastError = 'Empty AI response';
              continue;
            }
            return res.status(200).json({
              text,
              model,
              provider: 'CoroPinyin Premium AI',
              ms: Date.now() - started,
            });
          } catch (err) {
            lastError = redactSecrets(err?.message || err);
          }
        }
      }
    }

    return res.status(502).json({ error: `AI tạm thời quá tải (${redactSecrets(lastError)})`, code: 'AI_UPSTREAM_ERROR' });
  } catch (err) {
    return res.status(500).json({ error: redactSecrets(err?.message || err), code: 'AI_PROXY_ERROR' });
  }
}
