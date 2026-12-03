'use strict';
/*
 * safe-fetch.js — downloads one URL from the server side.
 * Supports optional SSRF protection (`blockPrivate: true`) to block private/loopback/link-local IPs.
 * Follows redirects, decompresses gzip/deflate/br, and caps response size & timeout.
 */
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const zlib = require('zlib');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::' || l === '::1') return true;
    if (l.startsWith('::ffff:')) {
      const v4 = l.slice(7);
      return net.isIPv4(v4) ? isPrivateIp(v4) : true;
    }
    return /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || l.startsWith('ff');
  }
  return true;
}

function guardedLookup(hostname, options, cb) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return cb(err);
    const list = Array.isArray(address) ? address : [{ address, family }];
    for (const a of list) {
      if (isPrivateIp(a.address)) return cb(new Error('blocked: private or internal IP address'));
    }
    cb(null, address, family);
  });
}

async function validatePublicUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch (e) {
    return { ok: false, error: 'Invalid URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: 'Only http and https URLs are allowed' };
  }
  const bare = u.hostname.replace(/^\[|\]$/g, '');
  if (!bare) return { ok: false, error: 'Invalid hostname' };
  if (/^localhost$|\.local$|\.internal$/i.test(bare)) {
    return { ok: false, error: 'Private or local addresses are not allowed' };
  }
  if (net.isIP(bare)) {
    if (isPrivateIp(bare)) return { ok: false, error: 'Private or local IP addresses are not allowed' };
    return { ok: true, url: u };
  }
  try {
    const addrs = await dns.promises.lookup(bare, { all: true });
    if (!addrs || !addrs.length) return { ok: false, error: 'Could not resolve hostname' };
    for (const a of addrs) {
      if (isPrivateIp(a.address)) return { ok: false, error: 'Private or local IP addresses are not allowed' };
    }
  } catch (e) {
    return { ok: false, error: 'Could not resolve hostname' };
  }
  return { ok: true, url: u };
}

function once(u, timeout, blockPrivate) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method: 'GET',
        headers: {
          'user-agent': UA,
          accept: '*/*',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
        },
        lookup: blockPrivate ? guardedLookup : undefined,
        timeout,
      },
      resolve
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end();
  });
}

function readBody(res, { maxBytes, rejectMime, bodyTimeoutMs }) {
  return new Promise((resolve) => {
    const ct = String(res.headers['content-type'] || '').toLowerCase();
    const cl = parseInt(res.headers['content-length'] || '0', 10);
    if (rejectMime && rejectMime.some((p) => ct.startsWith(p))) {
      res.destroy();
      return resolve({ skippedType: ct });
    }
    if (cl && cl > maxBytes && !res.headers['content-encoding']) {
      res.destroy();
      return resolve({ tooBig: true });
    }

    let stream = res;
    const enc = String(res.headers['content-encoding'] || '').toLowerCase();
    if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
    else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
    else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());

    const chunks = [];
    let size = 0;
    let done = false;
    const timer = setTimeout(() => {
      finish({ error: 'timed out' });
      res.destroy();
    }, bodyTimeoutMs || 60000);

    function finish(v) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    }

    stream.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBytes) {
        finish({ tooBig: true });
        res.destroy();
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => finish({ body: Buffer.concat(chunks), contentType: ct }));
    stream.on('error', (e) => finish({ error: e.message }));
    res.on('error', (e) => finish({ error: e.message }));
    res.on('close', () => {
      if (!res.complete) finish({ error: 'connection closed early' });
    });
  });
}

async function safeFetch(rawUrl, opts = {}) {
  const maxBytes = opts.maxBytes || 25 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs || 20000;
  const bodyTimeoutMs = opts.bodyTimeoutMs || Math.max(timeoutMs * 2, 30000);
  const blockPrivate = !!opts.blockPrivate;
  let u;
  try {
    u = new URL(rawUrl);
  } catch (e) {
    return { error: 'bad address' };
  }

  for (let hop = 0; hop <= 10; hop++) {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { error: 'unsupported protocol' };
    }
    if (blockPrivate) {
      const bare = u.hostname.replace(/^\[|\]$/g, '');
      if (/^localhost$|\.local$|\.internal$/i.test(bare) || (net.isIP(bare) && isPrivateIp(bare))) {
        return { error: 'blocked: private or internal IP address' };
      }
    }
    let res;
    try {
      res = await once(u, timeoutMs, blockPrivate);
    } catch (e) {
      return { error: e.message || 'request failed' };
    }
    const st = res.statusCode;
    if ([301, 302, 303, 307, 308].includes(st) && res.headers.location) {
      res.resume();
      try {
        u = new URL(res.headers.location, u);
      } catch (e) {
        return { error: 'bad redirect' };
      }
      continue;
    }
    const body = await readBody(res, { maxBytes, rejectMime: opts.rejectMime, bodyTimeoutMs });
    return Object.assign(
      {
        status: st,
        finalUrl: u.href,
        contentType: String(res.headers['content-type'] || '').toLowerCase(),
      },
      body
    );
  }
  return { error: 'too many redirects' };
}

module.exports = { safeFetch, isPrivateIp, validatePublicUrl };
