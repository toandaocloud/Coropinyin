import { buildVietQrUrl, generateOrderCode, getBankConfig, getPlan } from '../../lib/plans.js';
import { createOrder, ensureProfile, isSupabaseConfigured, getMockDb, verifyUserJwt } from '../../lib/supabase.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');

  try {
    const user = await verifyUserJwt(req);
    if (!user || !user.id) {
      return res.status(401).json({
        error: 'Vui lòng đăng nhập bằng Google hoặc Email trước khi tạo đơn thanh toán Premium.',
        code: 'AUTH_REQUIRED',
      });
    }

    if (!isSupabaseConfigured() && !getMockDb()) {
      return res.status(503).json({
        error: 'Hệ thống thanh toán chưa cấu hình Supabase trên server.',
        code: 'DB_UNCONFIGURED',
      });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const plan = getPlan(body.planCode || body.plan);
    if (!plan) {
      return res.status(400).json({ error: 'Gói cước không hợp lệ (chỉ chấp nhận M30, Y365, LIFE).', code: 'INVALID_PLAN' });
    }

    await ensureProfile(user);

    let created = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const orderCode = generateOrderCode();
      try {
        created = await createOrder({
          order_code: orderCode,
          user_id: user.id,
          plan_code: plan.code,
          amount: plan.amount,
          duration_days: plan.durationDays,
          status: 'pending',
        });
        if (created) break;
      } catch (err) {
        if (attempt === 2) throw err;
      }
    }

    const { bankId, bankAccountNo, bankAccountName, bankDisplayName } = getBankConfig();
    const orderCode = created.order_code;
    const qrUrl = buildVietQrUrl({
      bankId,
      bankAccountNo,
      bankAccountName,
      amount: plan.amount,
      orderCode,
    });

    return res.status(200).json({
      orderCode,
      planCode: plan.code,
      label: plan.label,
      amount: plan.amount,
      durationDays: plan.durationDays,
      status: created.status || 'pending',
      qrUrl,
      bankConfigured: Boolean(bankId && bankAccountNo),
      bankId,
      bankAccountNo,
      bankAccountName,
      bankDisplayName,
      createdAt: created.created_at || new Date().toISOString(),
    });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err), code: 'ORDER_CREATE_ERROR' });
  }
}
