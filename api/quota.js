import { getQuotaStatus } from '../lib/quota.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  try {
    const quota = await getQuotaStatus(req);
    return res.status(200).json(quota);
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err), code: 'QUOTA_ERROR' });
  }
}
