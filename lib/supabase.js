function getEnvConfig() {
  return {
    url: String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, ''),
    anonKey: String(process.env.SUPABASE_ANON_KEY || '').trim(),
    serviceRoleKey: String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
  };
}

export function isSupabaseConfigured() {
  const cfg = getEnvConfig();
  return Boolean(cfg.url && cfg.serviceRoleKey);
}

export function setMockDb(adapter) {
  globalThis.__CORO_TEST_ADAPTER__ = adapter || null;
}

export function getMockDb() {
  return globalThis.__CORO_TEST_ADAPTER__ || null;
}

function getBearerToken(req) {
  const h = req?.headers?.authorization || req?.headers?.Authorization || '';
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

export function buildServiceHeaders(serviceRoleKey, extra = {}) {
  const key = String(serviceRoleKey || '').trim();
  const isLegacyJwt = key.split('.').length === 3;
  const headers = {
    apikey: key,
    'Content-Type': 'application/json',
  };
  if (isLegacyJwt) {
    headers.Authorization = `Bearer ${key}`;
  }
  return { ...headers, ...extra };
}

async function sbRest(path, init = {}) {
  const cfg = getEnvConfig();
  if (!cfg.url || !cfg.serviceRoleKey) {
    throw new Error('Supabase server environment variables are not configured');
  }
  if (cfg.serviceRoleKey.startsWith('sb_publishable_')) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY trên Vercel đang dán nhầm Publishable Key (sb_publishable_...). Hãy đổi sang Secret Key (sb_secret_...) rồi Redeploy!');
  }
  const headers = buildServiceHeaders(cfg.serviceRoleKey, init.headers || {});
  const res = await fetch(`${cfg.url}/rest/v1/${path}`, {
    method: init.method || 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    let msg = (data && (data.message || data.error_description || data.error)) || `Supabase HTTP ${res.status}`;
    if (/permission denied/i.test(String(msg))) {
      msg += ' — Hãy chạy lệnh GRANT trong Supabase SQL Editor và kiểm tra SUPABASE_SERVICE_ROLE_KEY phải là Secret Key (sb_secret_...).';
    }
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function verifyUserJwt(req) {
  const token = getBearerToken(req);
  if (!token) return null;

  const mock = getMockDb();
  if (mock && typeof mock.verifyUserJwt === 'function') {
    return mock.verifyUserJwt(token);
  }

  const cfg = getEnvConfig();
  if (!cfg.url || !(cfg.anonKey || cfg.serviceRoleKey)) return null;

  try {
    const res = await fetch(`${cfg.url}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: cfg.anonKey || cfg.serviceRoleKey,
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !data.id) return null;
    return {
      id: data.id,
      email: data.email || '',
      user_metadata: data.user_metadata || {},
    };
  } catch {
    return null;
  }
}

export async function getProfile(userId) {
  const mock = getMockDb();
  if (mock && typeof mock.getProfile === 'function') {
    return mock.getProfile(userId);
  }
  if (!isSupabaseConfigured()) return null;
  const rows = await sbRest(`profiles?id=eq.${encodeURIComponent(userId)}&select=*`);
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

export async function ensureProfile(user) {
  if (!user || !user.id) return null;
  const existing = await getProfile(user.id);
  if (existing) return existing;

  const mock = getMockDb();
  if (mock && typeof mock.ensureProfile === 'function') {
    return mock.ensureProfile(user);
  }
  if (!isSupabaseConfigured()) return null;

  const meta = user.user_metadata || {};
  const payload = {
    id: user.id,
    email: user.email || '',
    full_name: meta.full_name || meta.name || (user.email ? user.email.split('@')[0] : ''),
    avatar_url: meta.avatar_url || meta.picture || '',
  };
  const rows = await sbRest('profiles?on_conflict=id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: payload,
  });
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

export async function updateProfile(userId, patch) {
  const mock = getMockDb();
  if (mock && typeof mock.updateProfile === 'function') {
    return mock.updateProfile(userId, patch);
  }
  if (!isSupabaseConfigured()) return null;
  const body = { ...patch, updated_at: new Date().toISOString() };
  const rows = await sbRest(`profiles?id=eq.${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body,
  });
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

export async function getCachedTranscript(videoId) {
  const mock = getMockDb();
  if (mock && typeof mock.getCachedTranscript === 'function') {
    return mock.getCachedTranscript(videoId);
  }
  if (!isSupabaseConfigured()) return null;
  try {
    const rows = await sbRest(
      `video_transcripts?video_id=eq.${encodeURIComponent(videoId)}&select=video_id,title,lang,segments_json,source,created_at`
    );
    const row = Array.isArray(rows) && rows.length ? rows[0] : null;
    if (!row || !Array.isArray(row.segments_json) || !row.segments_json.length) return null;
    return {
      videoId: row.video_id,
      title: row.title || '',
      lang: row.lang || 'zh-Hans',
      sentences: row.segments_json,
      source: 'supabase-cache',
      originSource: row.source || '',
    };
  } catch {
    return null;
  }
}

export async function saveCachedTranscript({ videoId, title, lang, sentences, source }) {
  const mock = getMockDb();
  if (mock && typeof mock.saveCachedTranscript === 'function') {
    return mock.saveCachedTranscript({ videoId, title, lang, sentences, source });
  }
  if (!isSupabaseConfigured()) return;
  try {
    await sbRest('video_transcripts?on_conflict=video_id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: {
        video_id: videoId,
        title: String(title || '').slice(0, 300),
        lang: String(lang || 'zh-Hans').slice(0, 32),
        segments_json: sentences,
        source: String(source || '').slice(0, 64),
      },
    });
  } catch {
    // Non-fatal cache write error
  }
}

export async function createOrder(orderRow) {
  const mock = getMockDb();
  if (mock && typeof mock.createOrder === 'function') {
    return mock.createOrder(orderRow);
  }
  const rows = await sbRest('orders', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: orderRow,
  });
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

export async function getOrderByCode(orderCode) {
  const mock = getMockDb();
  if (mock && typeof mock.getOrderByCode === 'function') {
    return mock.getOrderByCode(orderCode);
  }
  const rows = await sbRest(`orders?order_code=eq.${encodeURIComponent(orderCode)}&select=*`);
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

export async function markOrderPaidIfPending(orderId, { gatewayTxId, paidAmount, paidAt }) {
  const mock = getMockDb();
  if (mock && typeof mock.markOrderPaidIfPending === 'function') {
    return mock.markOrderPaidIfPending(orderId, { gatewayTxId, paidAmount, paidAt });
  }
  const rows = await sbRest(
    `orders?id=eq.${encodeURIComponent(orderId)}&status=eq.pending`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: {
        status: 'paid',
        gateway_tx_id: String(gatewayTxId || ''),
        paid_amount: Number(paidAmount) || 0,
        paid_at: paidAt || new Date().toISOString(),
      },
    }
  );
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

export async function getGuestUsage(keys, resetDate) {
  const cleanKeys = (keys || []).filter(Boolean);
  if (!cleanKeys.length) return [];

  const mock = getMockDb();
  if (mock && typeof mock.getGuestUsage === 'function') {
    return mock.getGuestUsage(cleanKeys, resetDate);
  }
  if (!isSupabaseConfigured()) return [];

  const inExpr = cleanKeys.map(k => `"${String(k).replace(/"/g, '')}"`).join(',');
  try {
    const rows = await sbRest(
      `guest_daily_usage?reset_date=eq.${encodeURIComponent(resetDate)}&guest_key=in.(${encodeURIComponent(inExpr)})&select=*`
    );
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

export async function upsertGuestUsage(key, resetDate, videoIds) {
  const mock = getMockDb();
  if (mock && typeof mock.upsertGuestUsage === 'function') {
    return mock.upsertGuestUsage(key, resetDate, videoIds);
  }
  if (!isSupabaseConfigured()) return;
  try {
    await sbRest('guest_daily_usage?on_conflict=guest_key,reset_date', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: {
        guest_key: key,
        reset_date: resetDate,
        video_ids: videoIds,
        video_count: videoIds.length,
        updated_at: new Date().toISOString(),
      },
    });
  } catch {
    // Non-fatal fallback
  }
}
