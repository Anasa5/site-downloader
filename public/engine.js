/*
 * engine.js — the crawler brain.
 * The same file runs in the browser (light mode, Vercel) and in Node (full mode, Render).
 * It does not know HOW bytes are fetched or saved: the caller passes in `io`:
 *   io.fetch(url, {maxBytes, rejectMime}) -> {status, finalUrl, contentType, body, error, tooBig, skippedType}
 *   io.save(path, bytes)                  -> store a file (zip entry)
 *   io.emit(event)                        -> progress / log / found / done events
 *   io.isCancelled()                      -> true when the user pressed Stop
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SiteEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* File-type knowledge                                                 */
  /* ------------------------------------------------------------------ */
  const HTML_EXT = ['.html', '.htm', '.xhtml'];
  const SERVER_EXT = ['.php', '.asp', '.aspx', '.jsp', '.jspx', '.cgi', '.cfm', '.shtml', '.do', '.action'];
  const OTHER_EXT = ['.json', '.xml', '.txt', '.map', '.webmanifest', '.csv', '.md', '.yml', '.yaml', '.wasm'];
  const TYPE_EXT = {
    images: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico', '.bmp', '.tif', '.tiff'],
    video: ['.mp4', '.webm', '.mov', '.avi', '.mkv', '.m4v', '.ogv', '.flv', '.wmv', '.m3u8'],
    audio: ['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus'],
    docs: ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf', '.epub'],
    archives: ['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.dmg', '.exe', '.msi', '.apk', '.iso', '.pkg', '.deb'],
    fonts: ['.woff', '.woff2', '.ttf', '.otf', '.eot'],
  };
  const EXT_TYPE = {};
  Object.keys(TYPE_EXT).forEach(function (t) { TYPE_EXT[t].forEach(function (e) { EXT_TYPE[e] = t; }); });

  const MIME_BY_TYPE = {
    images: ['image/'],
    video: ['video/', 'application/vnd.apple.mpegurl'],
    audio: ['audio/'],
    docs: ['application/pdf', 'application/msword', 'application/vnd.ms-', 'application/vnd.openxmlformats', 'application/rtf', 'application/epub'],
    archives: ['application/zip', 'application/x-zip', 'application/x-rar', 'application/x-7z', 'application/gzip', 'application/x-tar', 'application/x-msdownload', 'application/vnd.android', 'application/x-apple-diskimage'],
    fonts: ['font/', 'application/font', 'application/x-font', 'application/vnd.ms-fontobject'],
  };

  const PRESETS = {
    source: { images: true, video: true, audio: true, docs: true, archives: true, fonts: true },
    offline: { images: false, video: true, audio: true, docs: true, archives: true, fonts: false },
    everything: { images: false, video: false, audio: false, docs: false, archives: false, fonts: false },
  };

  /* Pages that are almost certainly private or useless to copy. */
  const SENSITIVE_EXACT = new Set([
    'admin', 'administrator', 'wp-admin', 'wp-login.php', 'login', 'logout', 'log-in', 'log-out', 'signin', 'sign-in',
    'signout', 'sign-out', 'signup', 'sign-up', 'register', 'registration', 'account', 'accounts', 'my-account',
    'myaccount', 'profile', 'dashboard', 'cart', 'basket', 'checkout', 'orders', 'billing', 'cpanel', 'phpmyadmin',
    'wp-json', 'xmlrpc.php', 'private', 'forgot-password', 'reset-password', 'backend',
  ]);
  const SENSITIVE_PREFIX = /^(admin|wp-admin|wp-login)/i;

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const enc = new TextEncoder();

  function extOf(name) { const m = /\.([a-z0-9]{1,8})$/i.exec(name || ''); return m ? '.' + m[1].toLowerCase() : ''; }
  function stripExt(name) { return name.replace(/\.[a-z0-9]{1,8}$/i, ''); }
  function hash8(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function safeDecode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
  function sanitizeSeg(s) {
    s = s.replace(/[<>:"|?*\\\/\u0000-\u001f]/g, '_').replace(/^\.+$/, '_').replace(/[. ]+$/, '');
    if (!s) s = '_';
    if (s.length > 90) { const e = extOf(s); s = s.slice(0, 70) + '_' + hash8(s) + e; }
    return s;
  }
  function encSeg(s) {
    return encodeURIComponent(s).replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); });
  }
  function stripWww(h) { return String(h).toLowerCase().replace(/^www\./, ''); }
  function baseOf(host, subdomains) {
    host = stripWww(host);
    if (!subdomains || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.indexOf(':') >= 0) return host;
    const p = host.split('.');
    if (p.length <= 2) return host;
    const sl = p[p.length - 2];
    const take = (p[p.length - 1].length === 2 && ['co', 'com', 'org', 'net', 'gov', 'ac', 'edu'].indexOf(sl) >= 0) ? 3 : 2;
    return p.slice(-take).join('.');
  }
  function keyOf(u) {
    let p = u.pathname.replace(/(^|\/)index\.(html?|php|aspx?)$/i, '$1');
    if (p.length > 1 && p.charAt(p.length - 1) === '/') p = p.slice(0, -1);
    if (!p) p = '/';
    return stripWww(u.host) + p + u.search;
  }
  function keyOfString(s) { try { return keyOf(new URL(s)); } catch (e) { return s; } }
  function decodeEntities(s) {
    return String(s)
      .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#0*39;/g, "'").replace(/&apos;/gi, "'")
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(+n); })
      .replace(/&#x([0-9a-f]+);/gi, function (m, n) { return String.fromCharCode(parseInt(n, 16)); });
  }
  function escAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
  function escHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

  function relPath(from, to) {
    const f = from.split('/'); f.pop();
    const t = to.split('/');
    let i = 0;
    while (i < f.length && i < t.length - 1 && f[i] === t[i]) i++;
    const up = f.length - i;
    let out = '';
    for (let k = 0; k < up; k++) out += '../';
    return out + t.slice(i).map(encSeg).join('/');
  }

  function decodeBytes(bytes, ct) {
    let cs = (/charset\s*=\s*["']?([\w-]+)/i.exec(ct || '') || [])[1];
    if (!cs) {
      let head = '';
      try { head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048)); } catch (e) { /* ignore */ }
      const m = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head) || /@charset\s+["']([\w-]+)["']/i.exec(head);
      cs = m && m[1];
    }
    cs = (cs || 'utf-8').toLowerCase();
    let text;
    try { text = new TextDecoder(cs).decode(bytes); } catch (e) { text = new TextDecoder('utf-8').decode(bytes); cs = 'utf-8'; }
    return { text: text, charset: cs === 'utf8' ? 'utf-8' : cs };
  }
  function getTitle(html) {
    const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  }
  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  /* ------------------------------------------------------------------ */
  /* robots.txt + sitemap                                                */
  /* ------------------------------------------------------------------ */
  function parseRobots(txt) {
    const groups = []; const sitemaps = []; let cur = null; let lastWasAgent = false;
    String(txt).split(/\r?\n/).forEach(function (line) {
      line = line.replace(/#.*/, '').trim();
      if (!line) return;
      const i = line.indexOf(':'); if (i < 0) return;
      const k = line.slice(0, i).trim().toLowerCase(); const v = line.slice(i + 1).trim();
      if (k === 'user-agent') {
        if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
        cur.agents.push(v.toLowerCase()); lastWasAgent = true;
      } else {
        lastWasAgent = false;
        if ((k === 'allow' || k === 'disallow') && cur) cur.rules.push({ allow: k === 'allow', path: v });
        else if (k === 'sitemap' && v) sitemaps.push(v);
      }
    });
    let rules = [];
    groups.forEach(function (g) { if (g.agents.indexOf('*') >= 0) rules = rules.concat(g.rules); });
    return { rules: rules, sitemaps: sitemaps };
  }
  function robotsMatch(pattern, p) {
    let anchor = false;
    if (pattern.charAt(pattern.length - 1) === '$') { anchor = true; pattern = pattern.slice(0, -1); }
    const re = '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + (anchor ? '$' : '');
    try { return new RegExp(re).test(p); } catch (e) { return false; }
  }
  function robotsAllows(rules, p) {
    let best = null;
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i];
      if (!r.path) continue;
      if (robotsMatch(r.path, p)) {
        if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
      }
    }
    return !best || best.allow;
  }
  function parseLocs(xml) {
    const out = []; const re = /<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)\s*(?:\]\]>)?\s*<\/loc>/gi; let m;
    while ((m = re.exec(xml))) out.push(decodeEntities(m[1]));
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* HTML + CSS rewriting. `sub(urlObj, kind)` returns the replacement   */
  /* string for a link, or null to leave it as it is.                    */
  /* ------------------------------------------------------------------ */
  function kindFor(tag, attr, info, rel) {
    if (attr === 'href') {
      if (tag === 'a' || tag === 'area') return 'page';
      if (tag === 'link') {
        if (/\bstylesheet\b/.test(rel)) return 'css';
        if (/\b(icon|apple-touch-icon|apple-touch-icon-precomposed|apple-touch-startup-image|mask-icon|manifest)\b/.test(rel)) return 'asset';
        if (/\b(preload|modulepreload|prefetch)\b/.test(rel)) {
          const as = (info.as || '').toLowerCase();
          return as === 'style' ? 'css' : as === 'script' ? 'js' : 'asset';
        }
      }
      return null;
    }
    if (attr === 'src') {
      if (tag === 'script') return 'js';
      if (tag === 'iframe') return 'page';
      if (['img', 'source', 'video', 'audio', 'track', 'embed', 'input'].indexOf(tag) >= 0) return 'asset';
      return null;
    }
    if (attr === 'data' && tag === 'object') return 'asset';
    if (attr === 'poster' && tag === 'video') return 'asset';
    if (['data-src', 'data-lazy-src', 'data-original', 'data-poster'].indexOf(attr) >= 0 && (tag === 'img' || tag === 'source' || tag === 'video')) return 'asset';
    if ((attr === 'srcset' || attr === 'data-srcset') && (tag === 'img' || tag === 'source')) return 'srcset';
    return null;
  }

  const SKIP_URL = /^(#|data:|javascript:|mailto:|tel:|blob:|about:|sms:|\{|<%|\$\{)/i;

  function processCss(css, baseHref, sub) {
    function res(raw, kind) {
      const t = (raw || '').trim();
      if (!t || /^(#|data:|about:|blob:|var\()/i.test(t)) return null;
      let u; try { u = new URL(t, baseHref); } catch (e) { return null; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return sub(u, kind);
    }
    css = css.replace(/(@import\s+)(?:url\(\s*(['"]?)([^'")]+)\2\s*\)|(['"])([^'"]+)\4)|(url\(\s*(['"]?)([^'")]*?)\7\s*\))/gi, function (m, imp, q1, u1, q2, u2, urlCall, q3, u3) {
      if (imp) {
        const u = u1 !== undefined ? u1 : u2;
        const q = (u1 !== undefined ? q1 : q2) || '"';
        const r = res(u, 'css');
        if (r === null) return m;
        const safe = r.replace(/"/g, '%22');
        return u1 !== undefined ? imp + 'url(' + q + safe + q + ')' : imp + q + safe + q;
      }
      const r = res(u3, 'asset');
      return r === null ? m : 'url(' + (q3 || '"') + r.replace(/"/g, '%22') + (q3 || '"') + ')';
    });
    return css;
  }

  function processHtml(html, baseUrl, sub, rewrite) {
    let base = baseUrl;
    const bm = /<base\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/i.exec(html);
    if (bm) { try { base = new URL(decodeEntities(bm[1] !== undefined ? bm[1] : bm[2]), baseUrl).href; } catch (e) { /* ignore */ } }
    let out = (bm && rewrite) ? html.replace(bm[0], '') : html;

    function refFor(raw, kind) {
      const t = (raw || '').trim();
      if (!t || SKIP_URL.test(t)) return null;
      let u; try { u = new URL(t, base); } catch (e) { return null; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return sub(u, kind);
    }

    const TAG_RE = /<(a|area|link|script|img|source|video|audio|track|iframe|embed|object|input)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
    const ATTR_RE = /([^\s"'<>\/=]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

    out = out.replace(TAG_RE, function (m, tagOrig, attrs) {
      const tag = tagOrig.toLowerCase();
      const info = {};
      attrs.replace(ATTR_RE, function (full, n, eq, a, b, c) {
        info[n.toLowerCase()] = a !== undefined ? a : b !== undefined ? b : c; return full;
      });
      const rel = (info.rel || '').toLowerCase();
      let newAttrs = attrs.replace(ATTR_RE, function (full, name, eq, a, b, c) {
        const kind = kindFor(tag, name.toLowerCase(), info, rel);
        if (!kind) return full;
        const val = decodeEntities(a !== undefined ? a : b !== undefined ? b : c);
        const q = (a !== undefined || (b === undefined && c === undefined)) ? '"' : (b !== undefined ? "'" : '"');
        let outVal = null;
        if (kind === 'srcset') {
          const entries = []; let any = false; let mm;
          const re2 = /\s*(\S+?)(?:\s+(\d+(?:\.\d+)?[wx]))?\s*(?:,\s*|$)/g;
          while ((mm = re2.exec(val)) && mm[0] !== '') {
            const url = mm[1]; const d = mm[2] ? ' ' + mm[2] : '';
            const r = refFor(url, 'asset');
            if (r !== null) any = true;
            entries.push((r !== null ? r : url) + d);
            if (re2.lastIndex >= val.length) break;
          }
          if (any) outVal = entries.join(', ');
        } else {
          outVal = refFor(val, kind);
        }
        if (outVal === null) return full;
        return name + eq + q + (q === '"' ? escAttr(outVal) : escAttr(outVal).replace(/'/g, '&#39;')) + q;
      });
      if (rewrite && (tag === 'link' || tag === 'script')) {
        newAttrs = newAttrs.replace(/\s(?:integrity|crossorigin|nonce)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '');
      }
      return '<' + tagOrig + newAttrs + '>';
    });

    out = out.replace(/(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, function (m, pre, a, b) {
      const val = a !== undefined ? a : b;
      if (!val || val.indexOf('url(') < 0) return m;
      const q = a !== undefined ? '"' : "'";
      return pre + q + escAttr(processCss(decodeEntities(val), base, sub)) + q;
    });

    out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, function (m, open, css, close) {
      return open + processCss(css, base, sub) + close;
    });
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Options                                                             */
  /* ------------------------------------------------------------------ */
  function normalizeOptions(p) {
    p = p || {};
    const num = function (v, d, min, max) { v = Number(v); if (!isFinite(v)) v = d; return Math.min(max, Math.max(min, v)); };
    const o = {
      startUrl: String(p.startUrl || '').trim(),
      mode: p.mode === 'scan' ? 'scan' : 'download',
      selected: Array.isArray(p.selected) ? p.selected : null,
      maxPages: Math.floor(num(p.maxPages, 100, 1, 100000)),
      maxBytes: Math.floor(num(p.maxMB, 200, 1, 100000) * 1048576),
      maxDepth: Math.floor(num(p.maxDepth, 5, 0, 50)),
      maxFileBytes: Math.floor(num(p.maxFileMB, 25, 0.1, 2000) * 1048576),
      delayMs: Math.floor(num(p.delayMs, 150, 0, 10000)),
      concurrency: Math.floor(num(p.concurrency, 4, 1, 8)),
      maxFiles: 60000,
      skip: Object.assign({}, PRESETS.offline, p.skip || {}),
      downloadAssets: p.downloadAssets !== false,
      externalAssets: p.externalAssets !== false,
      subdomains: !!p.subdomains,
      useSitemap: p.useSitemap !== false,
      respectRobots: p.respectRobots !== false,
      skipSensitive: p.skipSensitive !== false,
      skipQueryPages: p.skipQueryPages !== false,
      rewriteLinks: p.rewriteLinks !== false,
      exclude: (Array.isArray(p.exclude) ? p.exclude : []).map(function (s) { return String(s).trim(); }).filter(Boolean).slice(0, 200),
    };
    if (o.mode === 'scan') o.downloadAssets = false;
    return o;
  }

  /* ------------------------------------------------------------------ */
  /* The crawl                                                           */
  /* ------------------------------------------------------------------ */
  async function crawl(opts, io) {
    const o = normalizeOptions(opts);
    let start;
    try { start = new URL(o.startUrl); } catch (e) { throw new Error('That is not a valid web address.'); }
    if (start.protocol !== 'http:' && start.protocol !== 'https:') throw new Error('Only http:// and https:// addresses work.');
    start.hash = '';

    let baseHost = baseOf(start.hostname, o.subdomains);
    const seen = new Map(); const used = new Set(); const queue = []; const skipKeys = new Set();
    const skipList = []; const errList = []; const pageList = []; const skippedByType = {}; const assetCounts = {};
    const limitHit = { pages: false, size: false, depth: false };
    const state = { pages: 0, files: 0, bytes: 0, skipped: 0, errors: 0 };
    let qi = 0; let active = 0; let pagesAccepted = 0; let filesAccepted = 0;
    let stopAll = false; let lastTick = 0; let fatal = null;
    const t0 = Date.now();
    const rewrite = o.rewriteLinks && o.mode === 'download';
    const selected = (o.mode === 'download' && o.selected && o.selected.length) ? new Set(o.selected.map(keyOfString)) : null;

    const rejectMime = [];
    Object.keys(o.skip).forEach(function (t) { if (o.skip[t] && MIME_BY_TYPE[t]) rejectMime.push.apply(rejectMime, MIME_BY_TYPE[t]); });

    const excludeRes = o.exclude.map(function (pat) {
      if (pat.indexOf('*') >= 0) {
        try { return new RegExp(pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'), 'i'); } catch (e) { return null; }
      }
      const low = pat.toLowerCase();
      return { test: function (s) { return s.toLowerCase().indexOf(low) >= 0; } };
    }).filter(Boolean);

    const emit = function (e) { try { if (io.emit) io.emit(e); } catch (x) { /* ignore */ } };
    const log = function (level, msg) { emit({ type: 'log', level: level, msg: msg, t: Date.now() }); };
    const cancelled = function () { return !!(io.isCancelled && io.isCancelled()); };

    function snapshot() {
      return {
        pages: state.pages, files: state.files, bytes: state.bytes, skipped: state.skipped, errors: state.errors,
        queued: Math.max(0, queue.length - qi), pagesAccepted: pagesAccepted,
        maxPages: o.maxPages, maxBytes: o.maxBytes, elapsedMs: Date.now() - t0,
      };
    }
    function tick(current, force) {
      const now = Date.now();
      if (!force && now - lastTick < 150) return;
      lastTick = now;
      emit({ type: 'progress', stats: snapshot(), current: current || '' });
    }

    /* ---- scope + filters ---- */
    function inScope(u) {
      const h = stripWww(u.hostname);
      if (h === baseHost) return true;
      return o.subdomains && h.length > baseHost.length && h.slice(-(baseHost.length + 1)) === '.' + baseHost;
    }
    function isSensitive(u) {
      const segs = u.pathname.split('/');
      for (let i = 0; i < segs.length; i++) {
        const s = safeDecode(segs[i]).toLowerCase();
        if (!s) continue;
        if (s.charAt(0) === '.') return true;
        if (SENSITIVE_EXACT.has(s) || SENSITIVE_PREFIX.test(s)) return true;
      }
      return false;
    }
    function isExcluded(u) {
      const s = u.pathname + u.search;
      for (let i = 0; i < excludeRes.length; i++) if (excludeRes[i].test(s)) return true;
      return false;
    }
    const robotsData = new Map(); const robotsP = new Map();
    function loadRobots(u) {
      if (!o.respectRobots) return Promise.resolve();
      if (!robotsP.has(u.host)) {
        robotsP.set(u.host, (async function () {
          try {
            const r = await io.fetch(u.origin + '/robots.txt', { maxBytes: 1000000 });
            if (r && !r.error && r.status === 200 && r.body) {
              const txt = new TextDecoder().decode(r.body);
              if (!/<html/i.test(txt.slice(0, 500))) robotsData.set(u.host, parseRobots(txt));
            }
          } catch (e) { /* no robots.txt */ }
        })());
      }
      return robotsP.get(u.host);
    }
    function robotsOK(u) {
      if (!o.respectRobots) return true;
      const r = robotsData.get(u.host);
      return !r || robotsAllows(r.rules, u.pathname + u.search);
    }

    function classify(u, kind) {
      const ext = extOf(u.pathname.split('/').pop() || '');
      if (ext === '.css') return { cls: 'css', type: null };
      if (ext === '.js' || ext === '.mjs') return { cls: 'js', type: null };
      if (HTML_EXT.indexOf(ext) >= 0 || SERVER_EXT.indexOf(ext) >= 0) return { cls: 'page', type: null };
      if (EXT_TYPE[ext]) return { cls: 'asset', type: EXT_TYPE[ext] };
      if (OTHER_EXT.indexOf(ext) >= 0) return { cls: 'asset', type: null };
      if (kind === 'page') return { cls: 'page', type: null };
      if (kind === 'css') return { cls: 'css', type: null };
      if (kind === 'js') return { cls: 'js', type: null };
      return { cls: 'asset', type: null };
    }

    function pathFor(u, cls) {
      const segs = u.pathname.split('/').filter(function (s) { return s !== ''; }).map(function (s) { return sanitizeSeg(safeDecode(s)); });
      const endsSlash = u.pathname.slice(-1) === '/' || segs.length === 0;
      const q = u.search ? '_q' + hash8(u.search) : '';
      let dir; let name;
      if (cls === 'page') {
        const last = segs[segs.length - 1] || ''; const ext = extOf(last);
        if (endsSlash) { dir = segs; name = 'index' + q + '.html'; }
        else if (HTML_EXT.indexOf(ext) >= 0) { dir = segs.slice(0, -1); name = stripExt(last) + q + ext; }
        else if (SERVER_EXT.indexOf(ext) >= 0) { dir = segs.slice(0, -1); name = stripExt(last) + q + '.html'; }
        else { dir = segs; name = 'index' + q + '.html'; }
      } else if (endsSlash) {
        dir = segs; name = 'index' + q + (cls === 'css' ? '.css' : cls === 'js' ? '.js' : '.txt');
      } else {
        const last = segs[segs.length - 1]; const ext = extOf(last);
        dir = segs.slice(0, -1);
        name = ext ? stripExt(last) + q + ext : last + q + (cls === 'css' ? '.css' : cls === 'js' ? '.js' : '');
      }
      const prefix = stripWww(u.hostname) === baseHost ? [] : ['_hosts', sanitizeSeg(u.host.replace(':', '_'))];
      return prefix.concat(dir, [name]).join('/');
    }
    function alloc(p) {
      const slash = p.lastIndexOf('/'); const dot = p.lastIndexOf('.');
      const stem = dot > slash ? p.slice(0, dot) : p;
      const ext = dot > slash ? p.slice(dot) : '';
      let cand = p; let n = 1;
      while (used.has(cand.toLowerCase())) { n++; cand = stem + '_' + n + ext; }
      used.add(cand.toLowerCase());
      return cand;
    }

    function skip(key, reason, url) {
      if (skipKeys.has(key)) return;
      skipKeys.add(key); state.skipped++;
      if (skipList.length < 1500) skipList.push({ url: url || key, reason: reason });
    }

    function pageBlockReason(u, force) {
      if (o.skipSensitive && isSensitive(u)) return 'looks like an admin / login / account page';
      if (isExcluded(u)) return 'matches one of your exclude rules';
      if (!robotsOK(u)) return 'blocked by robots.txt';
      if (!force && o.skipQueryPages && u.search) return 'has a ?query (skipped to avoid endless variations)';
      return null;
    }

    function acceptPage(u, key, depth, force, isStart) {
      if (!inScope(u)) return null;
      if (selected && !selected.has(key) && !force) return null;
      const why = (selected || isStart) ? null : pageBlockReason(u, force);
      if (why) { skip(key, why, u.href); return null; }
      if (depth > o.maxDepth) { limitHit.depth = true; skip(key, 'deeper than Max depth', u.href); return null; }
      if (pagesAccepted >= o.maxPages) { limitHit.pages = true; skip(key, 'page limit reached', u.href); return null; }
      pagesAccepted++;
      const path = alloc(pathFor(u, 'page'));
      seen.set(key, { path: path });
      queue.push({ url: u.href, key: key, cls: 'page', kind: 'page', depth: depth, path: path, isStart: !!isStart });
      return path;
    }

    function acceptAsset(u, key, c, kind, depth) {
      if (!o.downloadAssets) return null;
      if (c.type && o.skip[c.type]) {
        if (!skipKeys.has(key)) { skipKeys.add(key); state.skipped++; skippedByType[c.type] = (skippedByType[c.type] || 0) + 1; }
        return null;
      }
      const inside = inScope(u);
      if (!inside && !o.externalAssets) return null;
      if (inside && o.skipSensitive && isSensitive(u)) { skip(key, 'looks like a private path', u.href); return null; }
      if (isExcluded(u)) { skip(key, 'matches one of your exclude rules', u.href); return null; }
      if (inside && !robotsOK(u)) { skip(key, 'blocked by robots.txt', u.href); return null; }
      if (state.bytes >= o.maxBytes - 51200) { limitHit.size = true; return null; }
      if (filesAccepted >= o.maxFiles) return null;
      filesAccepted++;
      const path = alloc(pathFor(u, c.cls));
      seen.set(key, { path: path });
      queue.push({ url: u.href, key: key, cls: c.cls, kind: kind, depth: depth, path: path });
      return path;
    }

    /* Called for every link found in a page/stylesheet. Returns local path or null. */
    function ref(u, kind, depth) {
      const key = keyOf(u);
      const known = seen.get(key);
      if (known) return known.path;
      const c = classify(u, kind);
      const clean = new URL(u.href); clean.hash = '';
      if (c.cls === 'page') return acceptPage(clean, key, depth + 1, false, false);
      return acceptAsset(clean, key, c, kind, depth);
    }
    function makeSub(fromPath, depth) {
      return function (u, kind) {
        const local = ref(u, kind, depth);
        if (local) return relPath(fromPath, local) + (u.hash || '');
        return rewrite ? u.href : null;
      };
    }

    /* ---- saving ---- */
    async function store(item, bytes) {
      if (state.bytes + bytes.length > o.maxBytes) {
        limitHit.size = true;
        skip(item.key, 'would pass the size limit', item.url);
        if (o.maxBytes - state.bytes < 51200) stopAll = true;
        return false;
      }
      await io.save(item.path, bytes);
      state.bytes += bytes.length; state.files++;
      if (item.cls === 'page') {
        state.pages++;
        if (pageList.length < 5000) pageList.push({ path: item.path, url: item.url, bytes: bytes.length });
      } else {
        const t = classify(new URL(item.url), item.kind).type || (item.cls === 'asset' ? 'other' : item.cls);
        assetCounts[t] = (assetCounts[t] || 0) + 1;
      }
      return true;
    }
    function fail(item, msg) {
      if (/^HTTP (404|410)$/.test(msg)) { skip(item.key, 'not found (' + msg.slice(5) + ')', item.url); if (item.cls === 'page') log('warn', msg + ' — ' + item.url); return; }
      state.errors++;
      if (errList.length < 500) errList.push({ url: item.url, reason: msg });
      if (item.cls === 'page') log('warn', msg + ' — ' + item.url);
    }
    async function fetchWithRetry(item) {
      let res;
      for (let i = 0; i < 2; i++) {
        try { res = await io.fetch(item.url, { maxBytes: o.maxFileBytes, rejectMime: item.cls === 'page' ? null : rejectMime }); }
        catch (e) { res = { error: (e && e.message) || String(e) }; }
        if (!res.error && !(res.status >= 500)) return res;
        await sleep(400);
      }
      return res;
    }

    async function runItem(item) {
      const url = new URL(item.url);
      if (inScope(url) && o.respectRobots) {
        await loadRobots(url);
        if (!robotsOK(url)) { skip(item.key, 'blocked by robots.txt', item.url); return; }
      }
      tick(item.url);
      const res = await fetchWithRetry(item);
      if (res.error) { fail(item, res.error); return; }
      if (res.skippedType) {
        if (!skipKeys.has(item.key)) { skipKeys.add(item.key); state.skipped++; }
        return;
      }
      if (res.tooBig) { skip(item.key, 'bigger than the per-file limit', item.url); return; }
      if (res.status >= 400 || !res.body) { fail(item, 'HTTP ' + (res.status || '?')); return; }

      const finalUrl = res.finalUrl || item.url;
      let fu; try { fu = new URL(finalUrl); } catch (e) { fu = url; }
      if (item.isStart && !inScope(fu)) {
        baseHost = baseOf(fu.hostname, o.subdomains);
        log('info', 'The address redirects to ' + fu.host + ' — staying on that site.');
      } else if (item.cls === 'page' && !inScope(fu)) {
        skip(item.key, 'redirects to another site (' + fu.host + ')', item.url); return;
      }
      if (finalUrl !== item.url) { const fk = keyOf(fu); if (!seen.has(fk)) seen.set(fk, { path: item.path }); }

      const ct = String(res.contentType || '').toLowerCase();
      let bytes = res.body;

      if (item.cls === 'page') {
        if (ct && !/html|xml/.test(ct)) { skip(item.key, 'not a web page (' + ct.split(';')[0] + ')', item.url); return; }
        const dec = decodeBytes(bytes, ct);
        const out = processHtml(dec.text, finalUrl, makeSub(item.path, item.depth), rewrite);
        if (o.mode === 'scan') {
          state.pages++; state.bytes += bytes.length;
          emit({ type: 'found', item: { url: item.url, depth: item.depth, bytes: bytes.length, title: getTitle(dec.text) } });
          log('page', 'Found ' + item.url);
          return;
        }
        let outBytes = bytes;
        if (rewrite) {
          let t = out;
          if (dec.charset !== 'utf-8') t = t.replace(/(<meta[^>]+charset\s*=\s*["']?)[\w-]+/i, '$1utf-8');
          outBytes = enc.encode(t);
        }
        if (await store(item, outBytes)) log('page', 'Saved ' + item.url);
        return;
      }

      if (item.cls === 'css') {
        const dec = decodeBytes(bytes, ct);
        const out = processCss(dec.text, finalUrl, makeSub(item.path, item.depth));
        if (rewrite) bytes = enc.encode(dec.charset === 'utf-8' ? out : out.replace(/@charset\s+["'][^"']+["']\s*;?/i, ''));
      }
      await store(item, bytes);
    }

    /* ---- sitemap ---- */
    async function sitemapSeeds(startU) {
      const found = []; const todo = []; const done = new Set();
      const rb = robotsData.get(startU.host);
      ((rb && rb.sitemaps) || []).concat([startU.origin + '/sitemap.xml']).forEach(function (s) { if (!done.has(s)) { done.add(s); todo.push(s); } });
      let fetched = 0;
      while (todo.length && fetched < 15 && found.length < 5000 && !cancelled()) {
        const sm = todo.shift(); fetched++;
        if (/\.gz($|\?)/i.test(sm)) continue;
        let r; try { r = await io.fetch(sm, { maxBytes: 4000000 }); } catch (e) { continue; }
        if (!r || r.error || r.status !== 200 || !r.body) continue;
        const xml = new TextDecoder().decode(r.body);
        if (xml.indexOf('<urlset') < 0 && xml.indexOf('<sitemapindex') < 0) continue;
        const locs = parseLocs(xml);
        if (xml.indexOf('<sitemapindex') >= 0) locs.forEach(function (l) { if (!done.has(l)) { done.add(l); todo.push(l); } });
        else locs.forEach(function (l) { if (found.length < 5000) found.push(l); });
      }
      return found;
    }

    /* ---- go ---- */
    log('info', (o.mode === 'scan' ? 'Scanning ' : 'Downloading ') + start.href);
    const startKey = keyOf(start);
    await loadRobots(start);

    if (selected) {
      (o.selected || []).forEach(function (str) {
        let u; try { u = new URL(str); } catch (e) { return; }
        const k = keyOf(u);
        if (!seen.has(k)) acceptPage(u, k, 0, true, false);
      });
    } else {
      acceptPage(start, startKey, 0, true, true);
    }

    async function worker() {
      while (!stopAll && !cancelled()) {
        if (qi >= queue.length) { if (active === 0) break; await sleep(30); continue; }
        const item = queue[qi]; queue[qi++] = null; active++;
        try { await runItem(item); }
        catch (e) { fatal = e; stopAll = true; }
        finally { active--; }
        if (o.delayMs) await sleep(o.delayMs);
      }
    }

    // Start page first, on its own, so its own links get queued before the sitemap's.
    if (!selected && queue.length) {
      const first = queue[qi]; queue[qi++] = null; active++;
      try { await runItem(first); } catch (e) { fatal = e; } finally { active--; }
      if (!fatal && o.useSitemap && !cancelled()) {
        try {
          const seeds = await sitemapSeeds(new URL(first.url));
          let added = 0;
          seeds.forEach(function (s) {
            try { const u = new URL(s); const before = pagesAccepted; ref(u, 'page', 0); if (pagesAccepted > before) added++; } catch (e) { /* ignore */ }
          });
          if (added) log('info', 'Found ' + added + ' more pages in the sitemap.');
        } catch (e) { /* ignore sitemap trouble */ }
      }
      if (state.pages === 0 && !fatal) {
        const why = (skipList[0] && skipList[0].reason) || (errList[0] && errList[0].reason) || 'no reason given';
        log('error', 'Could not load the first page (' + why + '). Check the address and try again.');
        stopAll = true;
      }
    }

    if (!fatal) {
      await Promise.all(Array.from({ length: o.concurrency }, worker));
    }

    tick('', true);
    const stopReason = fatal ? 'error' : cancelled() ? 'cancelled' : limitHit.size ? 'size' : limitHit.pages ? 'pages' : (state.pages === 0 ? 'failed' : 'complete');

    if (o.mode === 'download' && !fatal) {
      try { await io.save('_download-report.html', enc.encode(buildReport())); } catch (e) { /* ignore */ }
    }

    const result = {
      stopReason: stopReason, limitHit: limitHit, stats: snapshot(), skippedByType: skippedByType, assetCounts: assetCounts,
      error: fatal ? ((fatal && fatal.message) || String(fatal)) : null, baseHost: baseHost,
    };
    emit({ type: 'done', result: result });
    if (fatal) throw fatal;
    return result;

    /* ---- report written into the zip ---- */
    function buildReport() {
      const rows = pageList.map(function (p) {
        return '<tr><td><a href="' + escAttr(relPath('_download-report.html', p.path)) + '">' + escHtml(p.path) + '</a></td><td>' + escHtml(p.url) + '</td><td>' + fmtBytes(p.bytes) + '</td></tr>';
      }).join('');
      const skips = skipList.concat(errList.map(function (e) { return { url: e.url, reason: 'error: ' + e.reason }; })).map(function (s) {
        return '<tr><td>' + escHtml(s.url) + '</td><td>' + escHtml(s.reason) + '</td></tr>';
      }).join('');
      const types = Object.keys(assetCounts).map(function (k) { return escHtml(k) + ': ' + assetCounts[k]; }).join(' &middot; ') || 'none';
      const typeSkips = Object.keys(skippedByType).map(function (k) { return escHtml(k) + ': ' + skippedByType[k]; }).join(' &middot; ') || 'none';
      return '<!doctype html><meta charset="utf-8"><title>Download report</title>' +
        '<style>body{font:15px/1.5 system-ui,sans-serif;max-width:1000px;margin:2rem auto;padding:0 1rem;color:#101828}table{border-collapse:collapse;width:100%;margin:.5rem 0 2rem}td,th{border-bottom:1px solid #d5dbe6;padding:.4rem .6rem;text-align:left;vertical-align:top;word-break:break-all}th{background:#f2f4f8}h1{font-size:1.6rem}</style>' +
        '<h1>Download report</h1>' +
        '<p>Start address: <b>' + escHtml(start.href) + '</b><br>Date: ' + escHtml(new Date().toISOString()) + '<br>Result: <b>' + escHtml(stopReason) + '</b></p>' +
        '<p>Pages saved: <b>' + state.pages + '</b> &middot; Files saved: <b>' + state.files + '</b> &middot; Size: <b>' + fmtBytes(state.bytes) + '</b> &middot; Skipped: ' + state.skipped + ' &middot; Errors: ' + state.errors + '</p>' +
        '<p>Other files saved &mdash; ' + types + '<br>Skipped by type &mdash; ' + typeSkips + '</p>' +
        '<h2>Pages saved</h2><table><tr><th>File in this folder</th><th>Original address</th><th>Size</th></tr>' + rows + '</table>' +
        '<h2>Skipped or failed</h2><table><tr><th>Address</th><th>Why</th></tr>' + (skips || '<tr><td colspan="2">Nothing.</td></tr>') + '</table>';
    }
  }

  return { crawl: crawl, PRESETS: PRESETS, parseRobots: parseRobots, robotsAllows: robotsAllows, keyOfString: keyOfString, fmtBytes: fmtBytes, processHtml: processHtml, processCss: processCss };
});
