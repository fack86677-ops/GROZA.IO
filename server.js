'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const IS_VERCEL = Boolean(process.env.VERCEL);

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const WWW_DIR = path.join(PUBLIC_DIR, 'www');
const APP_DIR = path.join(PUBLIC_DIR, 'app');
const CDN_LOCAL_DIR = path.resolve(ROOT_DIR, '../KALAKAR/kalakar-cdn.b-cdn.net');

const DATA_DIR = IS_VERCEL ? '/tmp/groza-data' : path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = IS_VERCEL ? '/tmp/groza-uploads' : path.join(ROOT_DIR, 'uploads');

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

// Load precomputed Next.js /_next/image mapping generated from HTTrack cache
const NEXT_IMAGE_MAP_PATH = path.join(ROOT_DIR, 'data', 'next-image-map.json');
let nextImageMap = { exact: {}, byInner: {} };
try {
  if (fs.existsSync(NEXT_IMAGE_MAP_PATH)) {
    nextImageMap = JSON.parse(fs.readFileSync(NEXT_IMAGE_MAP_PATH, 'utf8'));
  }
} catch (err) {
  console.warn('[Groza] Failed to load next-image-map.json:', err.message);
}

// Body parsers for local REST persistence API
app.use('/groza-api', express.json({ limit: '50mb' }));

// Ensure .wasm and font MIME types are served properly
function setStaticHeaders(res, filePath) {
  if (filePath.endsWith('.wasm')) {
    res.setHeader('Content-Type', 'application/wasm');
  } else if (filePath.endsWith('.svg')) {
    res.setHeader('Content-Type', 'image/svg+xml');
  } else if (filePath.endsWith('.webmanifest')) {
    res.setHeader('Content-Type', 'application/manifest+json');
  }
}

// Safely resolve a file path inside a base directory to prevent traversal
function safeResolve(baseDir, relPath) {
  const cleanRel = String(relPath || '').replace(/^\/+/, '');
  const resolved = path.resolve(baseDir, cleanRel);
  if (!resolved.startsWith(path.resolve(baseDir) + path.sep) && resolved !== path.resolve(baseDir)) {
    return null;
  }
  return resolved;
}

// ============================================================================
// 1. Groza Local REST Persistence API (/groza-api/*)
// ============================================================================
app.get('/groza-api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'groza.io',
    localCdnAvailable: fs.existsSync(CDN_LOCAL_DIR),
  });
});

app.get('/api/country', (_req, res) => {
  res.json({ country: 'US' });
});

app.get('/groza-api/db/:table', (req, res) => {
  const safeName = String(req.params.table || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeName) return res.status(400).json({ error: 'Invalid table name' });
  const filePath = path.join(DATA_DIR, 'db', `${safeName}.json`);
  if (!fs.existsSync(filePath)) return res.json([]);
  try {
    return res.json(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/groza-api/db/:table', (req, res) => {
  const safeName = String(req.params.table || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeName) return res.status(400).json({ error: 'Invalid table name' });
  try {
    const dir = path.join(DATA_DIR, 'db');
    ensureDir(dir);
    fs.writeFileSync(path.join(dir, `${safeName}.json`), JSON.stringify(req.body ?? [], null, 2), 'utf8');
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/groza-api/transcriptions/:uuid', (req, res) => {
  const safeUuid = String(req.params.uuid || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeUuid) return res.status(400).json({ error: 'Invalid uuid' });
  try {
    const dir = path.join(DATA_DIR, 'transcriptions', safeUuid);
    ensureDir(dir);
    const { transcription, pages } = req.body || {};
    if (transcription) {
      fs.writeFileSync(path.join(dir, 'transcription.json'), JSON.stringify(transcription, null, 2), 'utf8');
    }
    if (pages) {
      fs.writeFileSync(path.join(dir, 'pages.json'), JSON.stringify(pages, null, 2), 'utf8');
    }
    return res.json({ ok: true, uuid: safeUuid });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.put('/groza-api/storage/*', express.raw({ type: '*/*', limit: '250mb' }), (req, res) => {
  const key = req.params[0];
  const target = safeResolve(UPLOADS_DIR, key);
  if (!target) return res.status(400).json({ error: 'Invalid storage key' });
  try {
    ensureDir(path.dirname(target));
    fs.writeFileSync(target, req.body);
    return res.json({ ok: true, key });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/groza-api/storage/*', (req, res) => {
  const key = req.params[0];
  const target = safeResolve(UPLOADS_DIR, key);
  if (target && fs.existsSync(target) && fs.statSync(target).isFile()) {
    return res.sendFile(target);
  }
  return res.status(404).json({ error: 'Stored object not found' });
});

// ============================================================================
// 2. Local CDN Media Proxy/Static (/cdn-media/*)
//    Serves ../KALAKAR/kalakar-cdn.b-cdn.net locally (if non-empty); falls back to CDN
// ============================================================================
app.get('/cdn-media/*', (req, res) => {
  const rawSuffix = req.url.replace(/^\/cdn-media\/?/, '');
  const cleanSuffix = rawSuffix.split('?')[0];
  let decoded = cleanSuffix;
  try {
    decoded = decodeURIComponent(cleanSuffix);
  } catch (_) {}

  if (fs.existsSync(CDN_LOCAL_DIR)) {
    const localFile = safeResolve(CDN_LOCAL_DIR, decoded);
    if (localFile && fs.existsSync(localFile)) {
      const st = fs.statSync(localFile);
      if (st.isFile() && st.size > 0) {
        return res.sendFile(localFile);
      }
    }
  }

  return res.redirect(302, `https://kalakar-cdn.b-cdn.net/${rawSuffix}`);
});

// ============================================================================
// 3. Next.js /_next/image Resolver & /images/* Fallback
// ============================================================================
app.get('/_next/image', (req, res) => {
  const fullKey = req.originalUrl;
  const innerUrl = typeof req.query.url === 'string' ? req.query.url : '';

  let mappedRel = nextImageMap.exact[fullKey] || (innerUrl ? nextImageMap.byInner[innerUrl] : null);
  if (mappedRel) {
    const target = safeResolve(WWW_DIR, mappedRel);
    if (target && fs.existsSync(target) && fs.statSync(target).size > 0) {
      return res.sendFile(target);
    }
  }

  if (innerUrl) {
    const direct = safeResolve(WWW_DIR, innerUrl);
    if (direct && fs.existsSync(direct)) {
      const st = fs.statSync(direct);
      if (st.isFile() && st.size > 0) {
        return res.sendFile(direct);
      }
    }
  }

  return res.redirect(302, `https://www.kalakar.io${req.originalUrl}`);
});

app.get('/images/*', (req, res, next) => {
  const rel = `/images/${req.params[0]}`;
  const direct = safeResolve(WWW_DIR, rel);
  if (direct && fs.existsSync(direct)) {
    const st = fs.statSync(direct);
    if (st.isFile() && st.size > 0) {
      return res.sendFile(direct);
    }
  }
  const mappedRel = nextImageMap.byInner[rel];
  if (mappedRel) {
    const mapped = safeResolve(WWW_DIR, mappedRel);
    if (mapped && fs.existsSync(mapped) && fs.statSync(mapped).size > 0) {
      return res.sendFile(mapped);
    }
  }
  return res.redirect(302, `https://www.kalakar.io${req.originalUrl}`);
});

// ============================================================================
// 4. App Static Assets, Favicons & Shared Fonts
// ============================================================================
const STATIC_OPTS = { index: false, redirect: false, setHeaders: setStaticHeaders };

app.get(['/favicon-groza.svg', '/app/favicon-groza.svg', '/favicon.ico'], (_req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.sendFile(path.join(WWW_DIR, 'favicon-groza.svg'));
});

app.get(['/groza-shim.js', '/app/groza-shim.js'], (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(APP_DIR, 'groza-shim.js'));
});

app.use('/assets', express.static(path.join(APP_DIR, 'assets'), STATIC_OPTS));
app.use('/app/assets', express.static(path.join(APP_DIR, 'assets'), STATIC_OPTS));

app.use('/fonts', express.static(path.join(WWW_DIR, 'fonts'), STATIC_OPTS));
app.use('/fonts', express.static(path.join(APP_DIR, 'fonts'), STATIC_OPTS));
app.use('/app/fonts', express.static(path.join(APP_DIR, 'fonts'), STATIC_OPTS));

// ============================================================================
// 5. Web App SPA Routes (must come BEFORE /app static so /app never 301s)
// ============================================================================
const APP_SPA_ROUTES = [
  '/app',
  '/app/',
  '/app/signin',
  '/app/signup',
  '/app/plugins',
  '/app/editor',
  '/app/recent',
  '/app/onboarding',
  '/app/profile',
  '/app/settings',
  '/app/subscriptions',
  '/app/subscriptions/*',
  '/app/team',
  '/app/academy',
  '/app/affiliate',
  '/app/aura',
  '/app/notification',
  '/app/welcome',
  '/app/forgot-password',
  '/app/verify-code',
  '/app/auth/*',
  '/app/verify-email',
  '/app/new-password',
  '/app/orgs/*',
  '/editor',
  '/recent',
  '/signin',
  '/signup',
  '/onboarding',
  '/profile',
  '/settings',
  '/plugins',
  '/subscriptions',
  '/subscriptions/*',
  '/team',
  '/academy',
  '/affiliate',
  '/aura',
  '/notification',
  '/welcome',
  '/forgot-password',
  '/verify-code',
  '/auth/*',
  '/verify-email',
  '/new-password',
  '/orgs/*',
];

app.get(APP_SPA_ROUTES, (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(APP_DIR, 'index.html'));
});

app.use('/app', express.static(APP_DIR, STATIC_OPTS));

// Catch-all for any nested /app/* SPA sub-routes not matched by a static file above
app.get('/app/*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(APP_DIR, 'index.html'));
});

// ============================================================================
// 6. Marketing Site Clean Extensionless HTML Routes & Static Assets (public/www/)
// ============================================================================
const STATIC_WWW_PAGES = {
  '/': 'index.html',
  '/captions': 'captions.html',
  '/blogs': 'blogs.html',
  '/privacypolicy': 'privacypolicy.html',
  '/termsandconditions': 'termsandconditions.html',
  '/delete-account': 'delete-account.html',
};

app.get(Object.keys(STATIC_WWW_PAGES), (req, res) => {
  const cleanPath = req.path.replace(/\/+$/, '') || '/';
  const fileName = STATIC_WWW_PAGES[cleanPath] || 'index.html';
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(WWW_DIR, fileName));
});

app.use(express.static(WWW_DIR, STATIC_OPTS));

app.get('/captions/:lang', (req, res, next) => {
  const slug = String(req.params.lang || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const target = safeResolve(path.join(WWW_DIR, 'captions'), `${slug}.html`);
  if (target && fs.existsSync(target)) {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(target);
  }
  return next();
});

app.get('/blogs/:slug', (req, res, next) => {
  const slug = String(req.params.slug || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const target = safeResolve(path.join(WWW_DIR, 'blogs'), `${slug}.html`);
  if (target && fs.existsSync(target)) {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(target);
  }
  return next();
});

// Fallback for any other root-level app asset files (manifest/icons) or 404
app.use(express.static(APP_DIR, STATIC_OPTS));

app.use((req, res) => {
  res.status(404).send(`Not found: ${req.path}`);
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`[Groza] Server listening on http://localhost:${PORT}`);
  });
}

module.exports = app;
