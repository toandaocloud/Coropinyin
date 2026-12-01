import crypto from 'node:crypto';
import { calculateNewExpiry } from '../lib/plans.js';
import { ensureProfile, getMockDb, isSupabaseConfigured, updateProfile, verifyUserJwt } from '../lib/supabase.js';

function computeChecksum(planCode, randPart) {
  const raw = `COROPINYIN_2026_${planCode}_${randPart}_VIP`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0).toString(36).toUpperCase().padStart(4, 'X')).slice(0, 4);
}

function generateKey(planCode) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let rand = '';
  for (let i = 0; i < 6; i++) rand += chars[bytes[i] % chars.length];
  return `CORO-${planCode}-${rand}-${computeChecksum(planCode, rand)}`;
}

function verifyKey(keyStr) {
  const clean = String(keyStr || '').trim().toUpperCase();
  const m = clean.match(/^CORO-(M30|Y365|LIFE)-([A-Z0-9]{6})-([A-Z0-9]{4})$/);
  if (!m) return null;
  const [, plan, rand, sig] = m;
  if (computeChecksum(plan, rand) !== sig) return null;
  const days = plan === 'M30' ? 30 : (plan === 'Y365' ? 365 : 36500);
  return {
    key: clean,
    plan,
    activatedAt: Date.now(),
    expiresAt: plan === 'LIFE' ? null : Date.now() + days * 86400 * 1000,
  };
}

function timingSafeEqualsStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = body.action || 'verify';

    if (action === 'verify') {
      const lic = verifyKey(body.licenseKey);
      if (!lic) {
        return res.status(200).json({ valid: false, license: null });
      }

      const user = await verifyUserJwt(req);
      if (user && user.id && (isSupabaseConfigured() || getMockDb())) {
        const profile = await ensureProfile(user);
        const nextExpiry = calculateNewExpiry(profile?.premium_expires_at, lic.plan);
        const updatedProfile = await updateProfile(user.id, {
          plan: 'premium',
          premium_expires_at: nextExpiry,
        });
        return res.status(200).json({
          valid: true,
          license: {
            ...lic,
            expiresAt: lic.plan === 'LIFE' ? null : new Date(nextExpiry).getTime(),
            premiumExpiresAt: nextExpiry,
          },
          profile: updatedProfile,
        });
      }

      return res.status(200).json({ valid: true, license: lic });
    }

    if (action === 'issue') {
      const adminSecret = String(process.env.ADMIN_SECRET || '').trim();
      const providedSecret = String(body.adminSecret || '').trim();
      if (!adminSecret || !timingSafeEqualsStr(providedSecret, adminSecret)) {
        return res.status(403).json({ error: 'Chỉ Admin mới có quyền cấp License Key.', code: 'FORBIDDEN' });
      }
      const plan = ['M30', 'Y365', 'LIFE'].includes(body.plan) ? body.plan : 'M30';
      const key = generateKey(plan);
      return res.status(200).json({ licenseKey: key, plan });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
