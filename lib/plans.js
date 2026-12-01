import crypto from 'node:crypto';

export const LIFETIME_EXPIRES_ISO = '2099-12-31T23:59:59.000Z';

export const DEFAULT_BANK_CONFIG = Object.freeze({
  bankId: '963388',
  bankAccountNo: '9021524171473',
  bankAccountName: 'DAO VAN TOAN',
  bankDisplayName: 'Timo Digital Bank by BVBank',
});

export function getBankConfig() {
  const bankId = String(process.env.BANK_ID || '').trim() || DEFAULT_BANK_CONFIG.bankId;
  const bankAccountNo = String(process.env.BANK_ACCOUNT_NO || '').trim() || DEFAULT_BANK_CONFIG.bankAccountNo;
  const bankAccountName = String(process.env.BANK_ACCOUNT_NAME || '').trim() || DEFAULT_BANK_CONFIG.bankAccountName;
  const bankDisplayName = String(process.env.BANK_DISPLAY_NAME || '').trim() || DEFAULT_BANK_CONFIG.bankDisplayName;
  return { bankId, bankAccountNo, bankAccountName, bankDisplayName };
}

export const PLANS = Object.freeze({
  M30: {
    code: 'M30',
    label: 'Gói 1 Tháng',
    amount: 30000,
    durationDays: 30,
  },
  Y365: {
    code: 'Y365',
    label: 'Gói 1 Năm',
    amount: 250000,
    durationDays: 365,
  },
  LIFE: {
    code: 'LIFE',
    label: 'Gói Vĩnh Viễn',
    amount: 500000,
    durationDays: 36500,
  },
});

export function getPlan(planCode) {
  const key = String(planCode || '').trim().toUpperCase();
  return PLANS[key] || null;
}

export function generateOrderCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `CORO${suffix}`;
}

export function calculateNewExpiry(currentExpiresAt, planCode, now = new Date()) {
  const plan = getPlan(planCode);
  if (!plan) throw new Error('Invalid planCode');
  if (plan.code === 'LIFE') {
    return LIFETIME_EXPIRES_ISO;
  }
  const nowMs = now.getTime();
  const curMs = currentExpiresAt ? new Date(currentExpiresAt).getTime() : 0;
  const baseMs = Number.isFinite(curMs) && curMs > nowMs ? curMs : nowMs;
  const nextMs = baseMs + plan.durationDays * 86400 * 1000;
  const lifeMs = new Date(LIFETIME_EXPIRES_ISO).getTime();
  return new Date(Math.min(nextMs, lifeMs)).toISOString();
}

export function buildVietQrUrl({ bankId, bankAccountNo, bankAccountName, amount, orderCode }) {
  const cleanBank = String(bankId || '').trim();
  const cleanAcc = String(bankAccountNo || '').trim();
  if (!cleanBank || !cleanAcc) return '';
  const qs = new URLSearchParams({
    amount: String(Math.round(Number(amount) || 0)),
    addInfo: String(orderCode || '').trim(),
    accountName: String(bankAccountName || '').trim(),
  });
  return `https://img.vietqr.io/image/${encodeURIComponent(cleanBank)}-${encodeURIComponent(cleanAcc)}-compact2.png?${qs.toString()}`;
}

export function extractOrderCodeFromText(text) {
  const raw = String(text || '').toUpperCase();
  const exact = raw.match(/(?<![A-Z0-9])CORO[\s_-]*([A-Z0-9]{6})(?![A-Z0-9])/);
  if (exact) return `CORO${exact[1]}`;
  const loose = raw.match(/CORO[\s_-]*([A-Z0-9]{6})/);
  return loose ? `CORO${loose[1]}` : null;
}
