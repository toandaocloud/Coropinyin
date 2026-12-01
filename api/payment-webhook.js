import crypto from 'node:crypto';
import { calculateNewExpiry, extractOrderCodeFromText } from '../lib/plans.js';
import {
  getMockDb,
  getOrderByCode,
  getProfile,
  isSupabaseConfigured,
  markOrderPaidIfPending,
  updateProfile,
} from '../lib/supabase.js';

function timingSafeEqualsStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractWebhookToken(req) {
  const headers = req?.headers || {};
  const auth = String(headers.authorization || headers.Authorization || '').trim();
  if (auth) {
    const m = auth.match(/^(?:Apikey|Bearer)\s+(.+)$/i);
    if (m) return m[1].trim();
    return auth;
  }
  return String(
    headers['secure-token'] ||
      headers['x-webhook-secret'] ||
      headers['x-api-key'] ||
      ''
  ).trim();
}

export function parseIncomingAmountFromText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return 0;

  // Reject negative currency amounts (-30,000 VND / -250.000) without matching dates (22-11-2026)
  if (/(?:^|[\s:(])-\s*(?:\d{1,3}(?:[.,]\d{3})+|\d{4,9}\s*(?:vnd|vnđ|đ))\b/iu.test(text)) {
    return 0;
  }

  // Reject outgoing / debit bank notifications
  if (/(?:^|[^\p{L}])(?:giảm|bị\s+trừ|chuyển\s+đi|rút\s+tiền|chi\s+tiêu|thanh\s+toán\s+thành\s+công\s+từ|decreased|debited|withdrawn)(?:$|[^\p{L}])/iu.test(text)) {
    return 0;
  }

  // Extract positive incoming VND amount tied to '+' or credit/deposit keywords
  const match = text.match(
    /(?:\+\s*|(?:^|[^\p{L}])(?:tăng(?:\s+thêm)?|nhận\s+được|được\s+cộng|cộng(?:\s+tiền)?|nạp(?:\s+tiền)?|increased\s+by|credited(?:\s+with)?|received)\s*[:\s]*)(?:\+\s*)?(\d{1,3}(?:[.,]\d{3})+|\d{4,9})(?:\s*(?:vnd|vnđ|đ))?/iu
  );
  if (!match) return 0;

  const digits = match[1].replace(/[.,]/g, '');
  const amount = Number(digits);
  if (!Number.isFinite(amount) || amount < 1000 || amount >= 1000000000) {
    return 0;
  }
  return Math.round(amount);
}

function normalizeTransactions(payload) {
  if (!payload || typeof payload !== 'object') return [];
  // Casso payload format: { error: 0, data: [{ id, tid, amount, description, ... }] }
  if (Array.isArray(payload.data)) {
    return payload.data
      .map(tx => ({
        txId: String(tx.tid || tx.id || ''),
        amount: Number(tx.amount || 0),
        content: String(tx.description || tx.content || ''),
      }))
      .filter(tx => tx.amount > 0);
  }
  // SePay + Raw Timo Notification (MacroDroid / Gmail Apps Script) payload format
  const transferType = String(payload.transferType || 'in').toLowerCase();
  if (transferType !== 'in') return [];

  const content = [
    payload.code,
    payload.subject,
    payload.text,
    payload.message,
    payload.body,
    payload.content,
    payload.description,
  ]
    .filter(Boolean)
    .join(' ');

  const explicitAmount = Number(payload.transferAmount ?? payload.amount ?? 0);
  const amount = explicitAmount > 0 ? explicitAmount : parseIncomingAmountFromText(content);
  if (!(amount > 0)) return [];

  return [
    {
      txId: String(payload.id || payload.txId || payload.referenceCode || payload.messageId || payload.source || ''),
      amount,
      content,
    },
  ];
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  try {
    const expectedSecret = String(process.env.WEBHOOK_SECRET || '').trim();
    if (!expectedSecret) {
      return res.status(500).json({ error: 'WEBHOOK_SECRET is not configured on server', code: 'SECRET_UNCONFIGURED' });
    }
    const providedToken = extractWebhookToken(req);
    if (!timingSafeEqualsStr(providedToken, expectedSecret)) {
      return res.status(401).json({ error: 'Invalid webhook secret', code: 'UNAUTHORIZED' });
    }

    if (!isSupabaseConfigured() && !getMockDb()) {
      return res.status(503).json({ error: 'Database unconfigured', code: 'DB_UNCONFIGURED' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const transactions = normalizeTransactions(body);
    const processed = [];

    for (const tx of transactions) {
      const orderCode = extractOrderCodeFromText(tx.content);
      if (!orderCode) continue;

      const order = await getOrderByCode(orderCode);
      if (!order || order.status !== 'pending') continue;
      if (tx.amount < Number(order.amount || 0)) continue;

      const paidAt = new Date().toISOString();
      const updatedOrder = await markOrderPaidIfPending(order.id, {
        gatewayTxId: tx.txId,
        paidAmount: tx.amount,
        paidAt,
      });
      if (!updatedOrder) continue; // Idempotent guard: already processed concurrently

      const profile = await getProfile(order.user_id);
      const nextExpiry = calculateNewExpiry(profile?.premium_expires_at, order.plan_code);
      await updateProfile(order.user_id, {
        plan: 'premium',
        premium_expires_at: nextExpiry,
      });

      processed.push({
        orderCode,
        userId: order.user_id,
        planCode: order.plan_code,
        amount: tx.amount,
        premiumExpiresAt: nextExpiry,
      });
    }

    return res.status(200).json({ success: true, processed });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err), code: 'WEBHOOK_ERROR' });
  }
}
