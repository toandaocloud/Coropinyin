import { getMockDb, getOrderByCode, getProfile, isSupabaseConfigured, verifyUserJwt } from '../../lib/supabase.js';
import { isProfilePremium } from '../../lib/quota.js';

const lastGasSyncByOrder = new Map();
const GAS_THROTTLE_MS = 3500;

async function triggerGasSyncIfNeeded(orderCode, force = false) {
  const gasUrl = String(process.env.GAS_SYNC_URL || '').trim();
  const webhookSecret = String(process.env.WEBHOOK_SECRET || '').trim();
  if (!gasUrl || !webhookSecret) return false;

  const now = Date.now();
  const lastAt = lastGasSyncByOrder.get(orderCode) || 0;
  if (!force && now - lastAt < GAS_THROTTLE_MS) return false;
  lastGasSyncByOrder.set(orderCode, now);

  try {
    const resp = await fetch(gasUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: webhookSecret, orderCode }),
      signal: AbortSignal.timeout(4500),
    });
    if (!resp.ok) return false;
    const data = await resp.json().catch(() => ({}));
    return Boolean(data && (Number(data.processed) > 0 || data.matchedOrder === true));
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');

  try {
    const user = await verifyUserJwt(req);
    if (!user || !user.id) {
      return res.status(401).json({ error: 'Unauthorized', code: 'AUTH_REQUIRED' });
    }
    if (!isSupabaseConfigured() && !getMockDb()) {
      return res.status(503).json({ error: 'Database unconfigured', code: 'DB_UNCONFIGURED' });
    }

    const orderCode = String((req.query && req.query.code) || '').trim().toUpperCase();
    if (!/^CORO[A-Z0-9]{6}$/.test(orderCode)) {
      return res.status(400).json({ error: 'Mã đơn hàng không hợp lệ', code: 'INVALID_CODE' });
    }

    let order = await getOrderByCode(orderCode);
    if (!order || order.user_id !== user.id) {
      return res.status(404).json({ error: 'Không tìm thấy đơn hàng', code: 'ORDER_NOT_FOUND' });
    }

    if (order.status === 'pending') {
      const force = String((req.query && req.query.force) || '') === '1';
      const synced = await triggerGasSyncIfNeeded(orderCode, force);
      if (synced) {
        const refreshed = await getOrderByCode(orderCode);
        if (refreshed) order = refreshed;
      }
    }

    const profile = await getProfile(user.id);
    const isPremium = isProfilePremium(profile);

    return res.status(200).json({
      orderCode: order.order_code,
      status: order.status,
      planCode: order.plan_code,
      amount: order.amount,
      durationDays: order.duration_days,
      paidAt: order.paid_at || null,
      profile: {
        plan: isPremium ? 'premium' : 'free',
        premiumExpiresAt: profile?.premium_expires_at || null,
        isPremium,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err), code: 'ORDER_STATUS_ERROR' });
  }
}
