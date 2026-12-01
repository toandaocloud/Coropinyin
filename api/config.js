import { getBankConfig, PLANS } from '../lib/plans.js';

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'public, s-maxage=300');
  const bank = getBankConfig();
  return res.status(200).json({
    supabaseUrl: String(process.env.SUPABASE_URL || '').trim(),
    supabaseAnonKey: String(process.env.SUPABASE_ANON_KEY || '').trim(),
    bankId: bank.bankId,
    bankAccountNo: bank.bankAccountNo,
    bankAccountName: bank.bankAccountName,
    bankDisplayName: bank.bankDisplayName,
    strictPayment: process.env.STRICT_PAYMENT_MODE === 'true',
    plans: PLANS,
  });
}
