/**
 * Server-side IndexNow helper for Bing and compatible search engines.
 * Keeps INDEXNOW_KEY strictly in server environment variables (never exposed in client bundle).
 */

import { env } from '../config/env.js';

const PUBLIC_INDEXABLE_PATHS = [
  '/',
  '/features',
  '/faq',
  '/contact',
  '/privacy',
  '/crm-software-india',
  '/crm-software-madhya-pradesh',
  '/crm-software-indore',
  '/crm-software-ujjain',
  '/crm-software-bhopal',
  '/crm-software-dewas',
  '/guides',
  '/guides/what-is-sales-crm-software',
  '/guides/how-to-manage-sales-leads-efficiently',
  '/guides/sales-pipeline-management-guide',
  '/guides/how-to-choose-crm-software-in-india',
];

export function getIndexNowKey() {
  const key = String(env.indexNowKey || '').trim();
  // IndexNow keys must be 8-128 hex/alphanumeric/dash characters
  if (!/^[a-zA-Z0-9-]{8,128}$/.test(key)) {
    return '';
  }
  return key;
}

export async function submitIndexNowUrls(origin, paths = PUBLIC_INDEXABLE_PATHS) {
  const key = getIndexNowKey();
  if (!key) {
    return { submitted: false, reason: 'INDEXNOW_KEY not configured on server.' };
  }

  const parsedOrigin = new URL(origin);
  if (parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1') {
    return { submitted: false, reason: 'Skipping IndexNow submission for localhost.' };
  }

  // Only allow verified canonical public paths (never private, auth, or noindex routes)
  const safeUrls = paths
    .filter((p) => PUBLIC_INDEXABLE_PATHS.includes(p))
    .map((p) => `${parsedOrigin.origin}${p === '/' ? '/' : p}`);

  if (safeUrls.length === 0) {
    return { submitted: false, reason: 'No valid public URLs supplied.' };
  }

  const payload = {
    host: parsedOrigin.host,
    key,
    keyLocation: `${parsedOrigin.origin}/${key}.txt`,
    urlList: safeUrls,
  };

  const response = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  });

  return {
    submitted: response.ok,
    status: response.status,
    urlCount: safeUrls.length,
  };
}
