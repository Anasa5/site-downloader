'use strict';

const { safeFetch } = require('../../lib/safe-fetch');

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': '*',
  'access-control-expose-headers': 'x-status, x-final-url, x-ct, x-error, x-too-big, x-skipped-type',
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS, body: '' };
  }

  const q = event.queryStringParameters || {};
  const target = q.url;
  if (!target) {
    return { statusCode: 400, headers: Object.assign({ 'content-type': 'text/plain' }, CORS), body: 'Missing url' };
  }

  const rejectMime = (q.rej || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 40);

  const headers = Object.assign({ 'cache-control': 'no-store', 'content-type': 'application/octet-stream' }, CORS);
  const r = await safeFetch(target, { maxBytes: 4000000, rejectMime, timeoutMs: 8500, bodyTimeoutMs: 9000 });

  if (r.error) {
    headers['x-error'] = encodeURIComponent(String(r.error).slice(0, 200));
    return { statusCode: 200, headers, body: '' };
  }
  if (r.tooBig) {
    headers['x-too-big'] = '1';
    return { statusCode: 200, headers, body: '' };
  }
  if (r.skippedType) {
    headers['x-skipped-type'] = '1';
    return { statusCode: 200, headers, body: '' };
  }

  headers['x-status'] = String(r.status);
  headers['x-final-url'] = String(r.finalUrl || target);
  headers['x-ct'] = encodeURIComponent(r.contentType || '');

  const buf = r.body ? Buffer.from(r.body) : Buffer.alloc(0);
  return {
    statusCode: 200,
    headers,
    body: buf.toString('base64'),
    isBase64Encoded: true,
  };
};
