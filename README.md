# Site Downloader

Paste a website address, get a zip of its public pages (HTML, CSS, JS, images…) that opens offline.
Made for reading the source code of existing websites — and open to humans, bots, and AI agents with zero authentication or CORS restrictions.

No `npm install` needed. There are no dependencies.

```
site-downloader/
├── public/
│   ├── index.html          the whole interface (HTML + CSS + JS in one file)
│   └── engine.js           the crawler (runs in the browser AND in Node)
├── render-server.js        FULL mode server (Render / Railway / Fly / your PC)
├── api/                    LIGHT mode (Vercel)
│   ├── health.js           tells the page which mode & platform it is on
│   └── fetch.js            fetches one URL for the browser
├── netlify/functions/      LIGHT mode (Netlify)
│   ├── health.js           tells the page which mode & platform it is on
│   └── fetch.js            fetches one URL for the browser
├── lib/
│   ├── safe-fetch.js       HTTP/HTTPS downloader (redirects, gzip/deflate/br)
│   └── zip-writer.js       streaming zip writer
├── netlify.toml  vercel.json  render.yaml  package.json
```

## How to use

1. Type the address (or pass `?url=https://example.com&auto=scan`) and press **Scan pages first**. It lists every page it finds as a folder tree.
2. Untick what you do not want (or click **Copy URLs**), then press **Download N selected pages**.
   (Or press **Download everything** to skip the scan.)
3. Unzip the file and open `index.html`. `_download-report.html` lists what was saved and what was skipped, and why.

### Limits you can set
Max pages, max total size, max depth, max size per file, pause between requests, parallel downloads.
Also: skip images / video / audio / documents / archives / fonts, exclude address patterns,
subdomains, sitemap.xml, robots.txt, and a rule that skips admin / login / account / cart pages.
Presets: **Source code only**, **Looks the same offline**, **Everything**.

## Run it on your own computer (best for 1 GB+ sites)

```
node render-server.js
```
Open http://localhost:3000. Needs Node 18 or newer.

## Deploy on Render (full mode, big sites)

1. Put this folder in a GitHub repo.
2. Render dashboard → **New → Web Service** → pick the repo.
   Build command: `echo "nothing to build"` — Start command: `node render-server.js` (`render.yaml` already configures this).
3. Optional variables: `MAX_PAGES_CAP` (default 5000), `MAX_MB_CAP` (default 2048), `MAX_JOBS` (default 4), `KEEP_MINUTES` (default 30).

## Deploy on Vercel (light mode, small sites)

1. Import the repo in Vercel. Framework preset: **Other**. Leave build settings empty.
2. Deploy (`vercel.json` is already configured).

## Deploy on Netlify (light mode, small sites)

1. Import the repo in Netlify. Leave build command empty, publish directory `public`, functions directory `netlify/functions` (`netlify.toml` already configures this and the `/api/*` redirects).
2. Deploy.

In light mode (Vercel / Netlify), your **browser** does the crawling and builds the zip in memory. Each file is fetched through `/api/fetch` (files over 4 MB are skipped). Good for sites up to roughly 50 pages / 100 MB.

## Bot & AI API (Open Access, CORS `*`, No Auth)

All deployments expose `/api/health` and `/api/fetch?url=...`:
- `GET /api/health` — returns `{ ok, mode, platform, needsPassword: false }`
- `GET /api/fetch?url=<encodedUrl>&rej=<comma-separated-mime-prefixes>` — proxies any HTTP/HTTPS URL and returns raw bytes with `x-status`, `x-final-url`, `x-ct` headers.

Full mode (`render-server.js` / Render) also exposes:
- `POST /api/jobs` — body `{ url: "https://example.com", mode: "scan" | "download", options?: {...}, selected?: [...] }` → `{ id }`
- `GET /api/jobs` — lists jobs
- `GET /api/jobs/:id` — job status, stats, `found`, `logs`, `zipReady`
- `GET /api/jobs/:id/zip` — downloads the finished `.zip`
- `POST /api/jobs/:id/cancel` — cancels a running job
