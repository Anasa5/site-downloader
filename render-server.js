'use strict';
/*
 * render-server.js — FULL MODE server (Render, Railway, Fly, your own PC…).
 * No npm packages needed. Run:  node render-server.js
 * Open access (no password, CORS enabled) so humans, bots, and AI agents can use it directly.
 *
 * Environment variables (all optional):
 *   PORT              port to listen on (Render sets this for you)
 *   MAX_PAGES_CAP     hard ceiling for "max pages"   (default 5000)
 *   MAX_MB_CAP        hard ceiling for "max size MB" (default 2048)
 *   MAX_JOBS          downloads running at once      (default 4)
 *   KEEP_MINUTES      how long finished zips stay available (default 30)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const Engine = require('./public/engine.js');
const { safeFetch, validatePublicUrl } = require('./lib/safe-fetch');
const { ZipWriter } = require('./lib/zip-writer');

const PORT = Number(process.env.PORT) || 3000;
const DOWNLOADER_KEY = process.env.DOWNLOADER_KEY || '';
const MAX_PAGES_CAP = Number(process.env.MAX_PAGES_CAP) || 5000;
const MAX_MB_CAP = Number(process.env.MAX_MB_CAP) || 2048;
const MAX_JOBS = Number(process.env.MAX_JOBS) || 4;
const KEEP_MS = (Number(process.env.KEEP_MINUTES) || 30) * 60000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const jobs = new Map();

function sameSecret(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function checkApiKey(req) {
  if (!DOWNLOADER_KEY) return true;
  return sameSecret(req.headers['x-api-key'], DOWNLOADER_KEY);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': '*',
  'access-control-expose-headers': 'x-status, x-final-url, x-ct, x-error, x-too-big, x-skipped-type',
};

function setCors(res) {
  Object.keys(CORS_HEADERS).forEach((k) => res.setHeader(k, CORS_HEADERS[k]));
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  setCors(res);
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body);
}

function readJson(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Request too large'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(new Error('Bad JSON'));
      }
    });
    req.on('error', reject);
  });
}

/* ---------------- jobs ---------------- */
function runningJobs() {
  let n = 0;
  jobs.forEach((j) => {
    if (j.status === 'running') n++;
  });
  return n;
}

function startJob(body) {
  const mode = body.mode === 'scan' ? 'scan' : 'download';
  const options = Object.assign({}, body.options || {});
  options.mode = mode;
  options.selected = mode === 'download' && Array.isArray(body.selected) ? body.selected.slice(0, 100000) : null;
  options.maxPages = Math.min(Number(options.maxPages) || 100, MAX_PAGES_CAP);
  options.maxMB = Math.min(Number(options.maxMB) || 200, MAX_MB_CAP);
  options.concurrency = Math.min(Number(options.concurrency) || 4, 8);

  const id = crypto.randomBytes(8).toString('hex');
  const job = {
    id,
    mode,
    status: 'running',
    logs: [],
    found: [],
    stats: {},
    current: '',
    cancelled: false,
    zipPath: null,
    zipSize: 0,
    created: Date.now(),
    finished: 0,
    error: null,
    result: null,
    host: '',
  };
  try {
    job.host = new URL(/^https?:\/\//i.test(options.startUrl) ? options.startUrl : 'https://' + options.startUrl).hostname;
  } catch (e) {
    /* engine will complain */
  }

  let zip = null;
  if (mode === 'download') {
    job.zipPath = path.join(os.tmpdir(), 'sitedl-' + id + '.zip');
    zip = new ZipWriter(job.zipPath);
  }
  const io = {
    fetch: (u, f) => safeFetch(u, f),
    save: (p, b) => zip.addFile(p, b),
    isCancelled: () => job.cancelled,
    emit: (e) => {
      if (e.type === 'progress') {
        job.stats = e.stats;
        job.current = e.current;
      } else if (e.type === 'log') {
        if (job.logs.length < 4000) job.logs.push({ level: e.level, msg: e.msg, t: e.t });
      } else if (e.type === 'found') {
        if (job.found.length < 50000) job.found.push(e.item);
      } else if (e.type === 'done') {
        job.result = e.result;
        job.stats = e.result.stats;
      }
    },
  };

  jobs.set(id, job);
  Engine.crawl(options, io)
    .then(async () => {
      if (zip) {
        await zip.finish();
        try {
          job.zipSize = fs.statSync(job.zipPath).size;
        } catch (e) {
          /* ignore */
        }
      }
      job.status = job.cancelled ? 'cancelled' : 'done';
    })
    .catch(async (e) => {
      job.status = 'error';
      job.error = (e && e.message) || String(e);
      if (zip) {
        try {
          await zip.finish();
        } catch (x) {
          /* ignore */
        }
      }
    })
    .finally(() => {
      job.finished = Date.now();
    });
  return job;
}

setInterval(() => {
  const now = Date.now();
  jobs.forEach((j, id) => {
    if (j.finished && now - j.finished > KEEP_MS) {
      if (j.zipPath) fs.unlink(j.zipPath, () => {});
      jobs.delete(id);
    }
  });
}, 60000).unref();

/* ---------------- routes ---------------- */
async function handleDownloadZip(req, res, url) {
  if (!checkApiKey(req)) {
    return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
  }

  let rawUrl = '';
  let maxPages = 30;
  let maxMB = 18;
  if (req.method === 'POST') {
    let body;
    try {
      body = await readJson(req, 64 * 1024);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message || 'Invalid JSON body' });
    }
    rawUrl = String(body.url || '').trim();
    if (body.maxPages !== undefined) maxPages = Math.min(Math.max(1, Number(body.maxPages) || 30), 100);
    if (body.maxMB !== undefined) maxMB = Math.min(Math.max(1, Number(body.maxMB) || 18), 40);
  } else if (req.method === 'GET') {
    rawUrl = String(url.searchParams.get('url') || '').trim();
    if (url.searchParams.has('maxPages')) maxPages = Math.min(Math.max(1, Number(url.searchParams.get('maxPages')) || 30), 100);
    if (url.searchParams.has('maxMB')) maxMB = Math.min(Math.max(1, Number(url.searchParams.get('maxMB')) || 18), 40);
  } else {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  }

  if (!rawUrl) {
    return sendJson(res, 400, { ok: false, error: 'Missing url' });
  }

  const check = await validatePublicUrl(rawUrl);
  if (!check.ok) {
    return sendJson(res, 400, { ok: false, error: check.error });
  }

  const tmpZip = path.join(os.tmpdir(), 'bobdl-' + crypto.randomBytes(8).toString('hex') + '.zip');
  const zip = new ZipWriter(tmpZip);
  let cancelled = false;
  let timedOut = false;
  let lastErr = '';

  const onClose = () => { if (!res.writableEnded) cancelled = true; };
  res.on('close', onClose);
  const timer = setTimeout(() => { timedOut = true; cancelled = true; }, 30000);

  try {
    const io = {
      fetch: (u, f) => safeFetch(u, Object.assign({}, f, { blockPrivate: true, timeoutMs: 8000, bodyTimeoutMs: 8000 })),
      save: (p, b) => zip.addFile(p, b),
      isCancelled: () => cancelled,
      emit: (e) => {
        if (e.type === 'log' && (e.level === 'error' || e.level === 'warn')) lastErr = e.msg;
      },
    };

    const result = await Engine.crawl(
      {
        startUrl: check.url.href,
        mode: 'download',
        maxPages,
        maxMB,
        maxDepth: 3,
        maxFileMB: 4,
        delayMs: 50,
        concurrency: 4,
        skip: Engine.PRESETS.offline,
        downloadAssets: true,
        externalAssets: true,
        rewriteLinks: true,
        useSitemap: true,
        respectRobots: false,
        skipSensitive: true,
        skipQueryPages: true,
      },
      io
    );

    await zip.finish();

    if (!result || !result.stats || result.stats.pages === 0) {
      const msg = (result && result.error) || lastErr || (timedOut ? 'Crawl timed out' : 'Could not download any pages from the target URL');
      return sendJson(res, timedOut ? 504 : 502, { ok: false, error: msg });
    }

    const stat = fs.statSync(tmpZip);
    const domain = check.url.hostname.replace(/[^a-z0-9.-]/gi, '_') || 'website';
    setCors(res);
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="' + domain + '.zip"',
      'content-length': stat.size,
      'cache-control': 'no-store',
    });

    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(tmpZip);
      rs.on('error', reject);
      res.on('error', reject);
      res.on('finish', resolve);
      rs.pipe(res);
    });
  } catch (e) {
    if (!res.headersSent) {
      sendJson(res, timedOut ? 504 : 502, { ok: false, error: (e && e.message) || 'Download failed' });
    }
  } finally {
    clearTimeout(timer);
    res.removeListener('close', onClose);
    fs.unlink(tmpZip, () => {});
  }
}

async function handleApi(req, res, url) {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  if (url.pathname === '/api/download-zip') {
    return handleDownloadZip(req, res, url);
  }

  if (url.pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      mode: 'full',
      platform: 'render',
      needsPassword: false,
      caps: { maxPages: MAX_PAGES_CAP, maxMB: MAX_MB_CAP },
    });
  }

  if (url.pathname === '/api/fetch' && req.method === 'GET') {
    const target = url.searchParams.get('url');
    if (!target) return sendJson(res, 400, { error: 'Missing url' });
    const rejectMime = (url.searchParams.get('rej') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 40);

    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-type', 'application/octet-stream');
    const r = await safeFetch(target, { maxBytes: 25 * 1024 * 1024, rejectMime });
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
    return res.end(r.body);
  }

  if (url.pathname === '/api/jobs' && req.method === 'GET') {
    const list = [];
    jobs.forEach((j) => {
      list.push({
        id: j.id,
        mode: j.mode,
        status: j.status,
        host: j.host,
        stats: j.stats,
        zipReady: !!j.zipPath && j.status !== 'running' && j.zipSize > 0,
        zipSize: j.zipSize,
        created: j.created,
        finished: j.finished,
      });
    });
    return sendJson(res, 200, { jobs: list });
  }

  if (url.pathname === '/api/jobs' && req.method === 'POST') {
    if (runningJobs() >= MAX_JOBS) {
      return sendJson(res, 429, { error: 'The server is busy with other downloads. Try again in a minute.' });
    }
    let body;
    try {
      body = await readJson(req);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    if (!body.options) body.options = {};
    if (!body.options.startUrl && body.url) body.options.startUrl = body.url;
    if (!body.options.startUrl) return sendJson(res, 400, { error: 'Enter a website address first.' });
    if (!/^https?:\/\//i.test(body.options.startUrl)) body.options.startUrl = 'https://' + body.options.startUrl;
    const job = startJob(body);
    return sendJson(res, 200, { id: job.id });
  }

  const m = /^\/api\/jobs\/([a-f0-9]+)(?:\/(cancel|zip))?$/.exec(url.pathname);
  if (!m) return sendJson(res, 404, { error: 'Not found' });
  const job = jobs.get(m[1]);
  if (!job) return sendJson(res, 404, { error: 'This job is gone (finished jobs are removed after a while).' });

  if (m[2] === 'cancel' && req.method === 'POST') {
    job.cancelled = true;
    return sendJson(res, 200, { ok: true });
  }

  if (m[2] === 'zip') {
    if (!job.zipPath || job.status === 'running' || !fs.existsSync(job.zipPath)) {
      return sendJson(res, 404, { error: 'The zip is not ready.' });
    }
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const name = (job.host || 'website').replace(/[^a-z0-9.-]/gi, '_') + '-' + stamp + '.zip';
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': fs.statSync(job.zipPath).size,
      'content-disposition': 'attachment; filename="' + name + '"',
    });
    return fs.createReadStream(job.zipPath).pipe(res);
  }

  const since = Math.max(0, parseInt(url.searchParams.get('since'), 10) || 0);
  const foundSince = Math.max(0, parseInt(url.searchParams.get('foundSince'), 10) || 0);
  return sendJson(res, 200, {
    status: job.status,
    mode: job.mode,
    stats: job.stats,
    current: job.current,
    error: job.error,
    result: job.result,
    logs: job.logs.slice(since),
    logNext: job.logs.length,
    found: job.found.slice(foundSince),
    foundNext: job.found.length,
    zipReady: !!job.zipPath && job.status !== 'running' && job.zipSize > 0,
    zipSize: job.zipSize,
  });
}

function serveStatic(req, res, url) {
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch (e) {
    res.writeHead(400);
    return res.end('Bad request');
  }
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((e) => {
      console.error(e);
      if (!res.headersSent) sendJson(res, 500, { error: 'Server error' });
    });
  } else if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, url);
  } else {
    res.writeHead(405);
    res.end();
  }
});
server.requestTimeout = 0;
server.listen(PORT, '0.0.0.0', () => {
  console.log('Site Downloader (full mode, open access) running on http://localhost:' + PORT);
});
process.on('uncaughtException', (e) => console.error('uncaught:', e));
process.on('unhandledRejection', (e) => console.error('unhandled:', e));
