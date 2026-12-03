'use strict';
// Vercel function — fetches ONE url for the browser (the browser does the crawling and builds the zip).
const { safeFetch } = require('../lib/safe-fetch');

function setCors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', '*');
  res.setHeader('access-control-expose-headers', 'x-status, x-final-url, x-ct, x-error, x-too-big, x-skipped-type');
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  const q = new URL(req.url, 'http://localhost').searchParams;
  const target = q.get('url');
  if (!target) {
    res.statusCode = 400;
    return res.end('Missing url');
  }
  const rejectMime = (q.get('rej') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 40);

  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-type', 'application/octet-stream');
  const r = await safeFetch(target, { maxBytes: 4000000, rejectMime, timeoutMs: 15000, bodyTimeoutMs: 22000 });

  if (r.error) {
    res.setHeader('x-error', encodeURIComponent(String(r.error).slice(0, 200)));
    return res.end();
  }
  if (r.tooBig) {
    res.setHeader('x-too-big', '1');
    return res.end();
  }
  if (r.skippedType) {
    res.setHeader('x-skipped-type', '1');
    return res.end();
  }
  res.setHeader('x-status', String(r.status));
  res.setHeader('x-final-url', String(r.finalUrl || target));
  res.setHeader('x-ct', encodeURIComponent(r.contentType || ''));
  res.end(r.body);
};
