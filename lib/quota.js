import crypto from 'node:crypto';
import {
  ensureProfile,
  getGuestUsage,
  getMockDb,
  isSupabaseConfigured,
  updateProfile,
  upsertGuestUsage,
  verifyUserJwt,
} from './supabase.js';

export const FREE_DAILY_LIMIT = 3;

const memGuestUsage = new Map();

export function resetMemoryQuotaCache() {
  memGuestUsage.clear();
}

export function getVietnamDateStr(now = new Date()) {
  const vnMs = now.getTime() + 7 * 3600 * 1000;
  return new Date(vnMs).toISOString().slice(0, 10);
}

export function isProfilePremium(profile, now = new Date()) {
  if (!profile || profile.plan !== 'premium') return false;
  if (!profile.premium_expires_at) return false;
  const expMs = new Date(profile.premium_expires_at).getTime();
  return Number.isFinite(expMs) && expMs > now.getTime();
}

function sha256Short(val) {
  return crypto.createHash('sha256').update(String(val || '')).digest('hex').slice(0, 32);
}

export function getGuestKeys(req) {
  const headers = req?.headers || {};
  const fwd = String(headers['x-forwarded-for'] || headers['X-Forwarded-For'] || '').split(',')[0].trim();
  const realIp = String(headers['x-real-ip'] || headers['X-Real-IP'] || '').trim();
  const sockIp = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || '').trim();
  const ip = fwd || realIp || sockIp || 'local';
  const guestToken = String(headers['x-guest-token'] || headers['X-Guest-Token'] || '').trim();

  const keys = [`ip:${sha256Short(ip)}`];
  if (guestToken && guestToken.length >= 8 && guestToken.length <= 128) {
    keys.push(`tok:${sha256Short(guestToken)}`);
  }
  return keys;
}

function readMemGuestIds(keys, resetDate) {
  const merged = new Set();
  for (const k of keys) {
    const list = memGuestUsage.get(`${resetDate}:${k}`);
    if (Array.isArray(list)) {
      list.forEach(id => merged.add(id));
    }
  }
  return Array.from(merged);
}

function writeMemGuestIds(keys, resetDate, videoIds) {
  for (const k of keys) {
    memGuestUsage.set(`${resetDate}:${k}`, [...videoIds]);
  }
}

export async function getQuotaStatus(req, now = new Date()) {
  const resetDate = getVietnamDateStr(now);
  const user = await verifyUserJwt(req);
  const dbReady = isSupabaseConfigured() || Boolean(getMockDb());

  if (user && user.id) {
    const profile = dbReady ? await ensureProfile(user) : null;
    const isPremium = isProfilePremium(profile, now);
    const sameDay = profile?.daily_reset_date === resetDate;
    const rawIds = sameDay && Array.isArray(profile?.daily_video_ids) ? profile.daily_video_ids : [];
    const usedVideoIds = Array.from(new Set(rawIds.filter(Boolean)));
    const storedCount = sameDay ? Number(profile?.daily_video_count || 0) : 0;
    const used = Math.max(usedVideoIds.length, storedCount);

    return {
      isAuthenticated: true,
      userId: user.id,
      email: user.email || profile?.email || '',
      isPremium,
      plan: isPremium ? 'premium' : 'free',
      premiumExpiresAt: profile?.premium_expires_at || null,
      used,
      limit: FREE_DAILY_LIMIT,
      remaining: isPremium ? null : Math.max(0, FREE_DAILY_LIMIT - used),
      resetDate,
      usedVideoIds,
      isLocked: !isPremium && used >= FREE_DAILY_LIMIT,
    };
  }

  const keys = getGuestKeys(req);
  let usedVideoIds = [];
  if (dbReady) {
    const rows = await getGuestUsage(keys, resetDate);
    const merged = new Set();
    let maxCount = 0;
    for (const row of rows) {
      if (Array.isArray(row.video_ids)) {
        row.video_ids.forEach(id => id && merged.add(id));
      }
      maxCount = Math.max(maxCount, Number(row.video_count || 0));
    }
    usedVideoIds = Array.from(merged);
    const used = Math.max(usedVideoIds.length, maxCount);
    return {
      isAuthenticated: false,
      userId: null,
      email: '',
      isPremium: false,
      plan: 'free',
      premiumExpiresAt: null,
      used,
      limit: FREE_DAILY_LIMIT,
      remaining: Math.max(0, FREE_DAILY_LIMIT - used),
      resetDate,
      usedVideoIds,
      isLocked: used >= FREE_DAILY_LIMIT,
    };
  }

  usedVideoIds = readMemGuestIds(keys, resetDate);
  const used = usedVideoIds.length;
  return {
    isAuthenticated: false,
    userId: null,
    email: '',
    isPremium: false,
    plan: 'free',
    premiumExpiresAt: null,
    used,
    limit: FREE_DAILY_LIMIT,
    remaining: Math.max(0, FREE_DAILY_LIMIT - used),
    resetDate,
    usedVideoIds,
    isLocked: used >= FREE_DAILY_LIMIT,
  };
}

export async function checkVideoAllowed(req, videoId, now = new Date()) {
  const quota = await getQuotaStatus(req, now);
  if (quota.isPremium) {
    return { allowed: true, alreadyCounted: true, quota };
  }
  if (videoId && quota.usedVideoIds.includes(videoId)) {
    return { allowed: true, alreadyCounted: true, quota };
  }
  if (quota.used >= FREE_DAILY_LIMIT) {
    return { allowed: false, code: 'QUOTA_EXCEEDED', quota };
  }
  return { allowed: true, alreadyCounted: false, quota };
}

export async function recordVideoUsage(req, videoId, now = new Date()) {
  const quota = await getQuotaStatus(req, now);
  if (!videoId || quota.isPremium) {
    return quota;
  }

  const resetDate = quota.resetDate;
  const dbReady = isSupabaseConfigured() || Boolean(getMockDb());

  if (quota.usedVideoIds.includes(videoId)) {
    return quota;
  }

  const nextIds = [...quota.usedVideoIds, videoId];
  const nextCount = Math.max(nextIds.length, quota.used + 1);

  if (quota.isAuthenticated && quota.userId) {
    if (dbReady) {
      await updateProfile(quota.userId, {
        daily_reset_date: resetDate,
        daily_video_ids: nextIds,
        daily_video_count: nextCount,
      });
    }
  } else {
    const keys = getGuestKeys(req);
    if (dbReady) {
      await Promise.all(keys.map(k => upsertGuestUsage(k, resetDate, nextIds)));
    } else {
      writeMemGuestIds(keys, resetDate, nextIds);
    }
  }

  return {
    ...quota,
    used: nextCount,
    remaining: Math.max(0, FREE_DAILY_LIMIT - nextCount),
    usedVideoIds: nextIds,
    isLocked: nextCount >= FREE_DAILY_LIMIT,
  };
}
