'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

// Load local .env without overwriting externally injected host env vars (e.g. Vercel)
(function loadLocalEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (_) {}
})();

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const IS_VERCEL = Boolean(process.env.VERCEL);

const WALLET_UPI_ID = process.env.GROZA_UPI_ID || '9084772597.wallet@phonepe';
const WALLET_PAYEE_NAME = process.env.GROZA_UPI_NAME || 'Groza';
const ADMIN_PIN = process.env.GROZA_ADMIN_PIN || 'groza2026';
const WEBHOOK_SECRET = process.env.GROZA_WEBHOOK_SECRET || '';
const ORDER_TTL_MS = 15 * 60 * 1000;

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

// Cross-origin support so a separately hosted groza-admin panel can call /groza-api/*
app.use('/groza-api', (req, res, next) => {
  const allowedOrigin = process.env.GROZA_ADMIN_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, x-admin-pin, X-Groza-Language, X-Groza-Script, X-Groza-Duration, X-Groza-Translate, X-Groza-Emojis'
  );
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});

// Body parsers for local REST persistence API and Gemini audio upload
app.use('/groza-api', express.json({ limit: '50mb' }));
app.use('/groza-api', express.raw({ limit: '10mb', type: ['audio/*', 'video/*', 'application/octet-stream'] }));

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
    geminiConfigured: Boolean((process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim()),
  });
});

app.get('/api/country', (_req, res) => {
  res.json({ country: 'IN' });
});

// ============================================================================
// 1b. PhonePe Wallet Dynamic UPI QR Payments (/groza-api/payments/*)
// ============================================================================
const PLAN_INR_PRICES = {
  monthly: { editor: 670, creator: 950, business: 2400, studio: 2400 },
  yearly: { editor: 6700, creator: 9500, business: 24000, studio: 24000 },
};

const ADDON_PACK_PRICES_INR = {
  transcription: 199,
  translation: 199,
  audio_clean: 149,
  alpha: 249,
  mask: 199,
  storage: 149,
};

function readDbJson(fileName, fallbackVal) {
  const filePath = path.join(DATA_DIR, 'db', fileName);
  if (!fs.existsSync(filePath)) return fallbackVal;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallbackVal;
  }
}

function writeDbJson(fileName, value) {
  const dir = path.join(DATA_DIR, 'db');
  ensureDir(dir);
  fs.writeFileSync(path.join(dir, fileName), JSON.stringify(value, null, 2), 'utf8');
}

function getDefaultBillingState() {
  return {
    planCode: 'creator',
    planName: 'Creator',
    planId: 3,
    billingInterval: 'month',
    extraMotionCredits: 0,
    extraCredits: {
      transcription_sec: 0,
      translation_sec: 0,
      mask: 0,
      audio_clean: 0,
      storage_bytes: 0,
      alpha: 0,
    },
    updatedAt: null,
  };
}

function computeOrderQuote(body) {
  const kind = String(body.kind || body.planType || 'credits').toLowerCase();
  if (kind === 'plan' || PLAN_INR_PRICES.monthly[kind]) {
    const planKey = String(body.planCode || (PLAN_INR_PRICES.monthly[kind] ? kind : 'creator')).toLowerCase();
    const intervalRaw = String(body.interval || 'month').toLowerCase();
    const interval = intervalRaw.startsWith('year') ? 'yearly' : 'monthly';
    const amountInr = (PLAN_INR_PRICES[interval] && PLAN_INR_PRICES[interval][planKey]) || 950;
    const prettyName = planKey === 'business' ? 'Studio' : planKey.charAt(0).toUpperCase() + planKey.slice(1);
    return {
      kind: 'plan',
      planCode: planKey === 'studio' ? 'business' : planKey,
      planName: prettyName,
      interval: interval === 'yearly' ? 'year' : 'month',
      quantity: 1,
      amountInr: amountInr,
      itemLabel: `Groza ${prettyName} (${interval === 'yearly' ? 'Yearly' : 'Monthly'})`,
    };
  }

  if (kind === 'addon' || Array.isArray(body.packs)) {
    const packs = Array.isArray(body.packs) ? body.packs : [];
    let baseInr = 0;
    const summaryParts = [];
    for (const p of packs) {
      const feat = String(p.feature || '');
      const qty = Math.max(1, Math.min(100, Math.round(Number(p.quantity) || 1)));
      const unitPrice = ADDON_PACK_PRICES_INR[feat] || 199;
      baseInr += unitPrice * qty;
      summaryParts.push(`${qty}x ${feat}`);
    }
    if (baseInr <= 0) baseInr = 199;
    const gst = Math.ceil(baseInr * 0.18);
    return {
      kind: 'addon',
      packs: packs,
      quantity: packs.length || 1,
      amountInr: baseInr + gst,
      itemLabel: `Groza Add-on Credits (${summaryParts.join(', ') || 'Pack'})`,
    };
  }

  const qty = Math.max(1, Math.min(100, Math.round(Number(body.quantity || body.amount) || 5)));
  const subInr = Math.ceil(qty * 85);
  const gstInr = Math.ceil(subInr * 0.18);
  return {
    kind: 'credits',
    quantity: qty,
    amountInr: subInr + gstInr,
    itemLabel: `${qty} Motion Graphics Credits`,
  };
}

function applyVerifiedEntitlement(order) {
  const state = Object.assign(getDefaultBillingState(), readDbJson('billing_state.json', {}));
  state.extraCredits = Object.assign(getDefaultBillingState().extraCredits, state.extraCredits || {});

  if (order.kind === 'plan') {
    const mapId = { editor: 2, creator: 3, business: 4 };
    state.planCode = order.planCode || 'creator';
    state.planName = order.planName || 'Creator';
    state.planId = mapId[state.planCode] || 3;
    state.billingInterval = order.interval || 'month';
  } else if (order.kind === 'credits') {
    state.extraMotionCredits = Number(state.extraMotionCredits || 0) + Number(order.quantity || 0);
  } else if (order.kind === 'addon' && Array.isArray(order.packs)) {
    const unitGrant = {
      transcription: ['transcription_sec', 3600],
      translation: ['translation_sec', 3600],
      mask: ['mask', 600],
      audio_clean: ['audio_clean', 20],
      storage: ['storage_bytes', 2 * 1073741824],
      alpha: ['alpha', 10],
    };
    for (const p of order.packs) {
      const mapping = unitGrant[p.feature];
      const qty = Math.max(1, Math.round(Number(p.quantity) || 1));
      if (mapping) {
        state.extraCredits[mapping[0]] = Number(state.extraCredits[mapping[0]] || 0) + mapping[1] * qty;
      }
    }
  }
  state.updatedAt = new Date().toISOString();
  writeDbJson('billing_state.json', state);
  return state;
}

function expireOrderIfNeeded(order) {
  if (order.status === 'PENDING_PAYMENT' && order.expiresAt && Date.now() > Date.parse(order.expiresAt)) {
    order.status = 'EXPIRED';
    return true;
  }
  return false;
}

function sanitizeOrder(order) {
  return {
    orderId: order.orderId,
    upiTr: order.upiTr,
    payeeName: WALLET_PAYEE_NAME,
    kind: order.kind,
    itemLabel: order.itemLabel,
    quantity: order.quantity,
    amountInr: order.amountInr,
    upiUri: order.upiUri,
    qrDataUrl: order.qrDataUrl,
    status: order.status,
    utr: order.utr || null,
    payerNote: order.payerNote || null,
    rejectionReason: order.rejectionReason || null,
    returnUrl: order.returnUrl || '/app',
    createdAt: order.createdAt,
    expiresAt: order.expiresAt,
    submittedAt: order.submittedAt || null,
    verifiedAt: order.verifiedAt || null,
  };
}

app.get('/groza-api/payments/billing-state', (_req, res) => {
  const state = Object.assign(getDefaultBillingState(), readDbJson('billing_state.json', {}));
  res.json(state);
});

app.post('/groza-api/payments/create-order', async (req, res) => {
  try {
    const body = req.body || {};
    const quote = computeOrderQuote(body);
    const tsPart = Date.now().toString(36).toUpperCase();
    const randPart = crypto.randomBytes(2).toString('hex').toUpperCase();
    const orderId = `GRZ${tsPart}${randPart}`;
    const upiTr = orderId;
    const note = `Groza ${quote.itemLabel}`.slice(0, 50);

    const params = new URLSearchParams({
      pa: WALLET_UPI_ID,
      pn: WALLET_PAYEE_NAME,
      am: quote.amountInr.toFixed(2),
      cu: 'INR',
      tr: upiTr,
      tn: note,
    });
    const upiUri = `upi://pay?${params.toString()}`;
    const qrDataUrl = await QRCode.toDataURL(upiUri, {
      width: 320,
      margin: 2,
      color: { dark: '#111827', light: '#ffffff' },
    });

    const now = Date.now();
    const order = {
      orderId,
      upiTr,
      kind: quote.kind,
      planCode: quote.planCode || null,
      planName: quote.planName || null,
      interval: quote.interval || null,
      packs: quote.packs || null,
      quantity: quote.quantity,
      amountInr: quote.amountInr,
      itemLabel: quote.itemLabel,
      customerPhone: body.customerPhone ? String(body.customerPhone).slice(0, 20) : '',
      returnUrl: typeof body.returnUrl === 'string' && body.returnUrl.startsWith('/') ? body.returnUrl : '/app',
      upiUri,
      qrDataUrl,
      status: 'PENDING_PAYMENT',
      utr: null,
      payerNote: null,
      rejectionReason: null,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ORDER_TTL_MS).toISOString(),
      entitlementApplied: false,
    };

    const orders = readDbJson('payments.json', []);
    orders.unshift(order);
    writeDbJson('payments.json', orders.slice(0, 200));

    return res.json({ ok: true, order: sanitizeOrder(order) });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to create payment order' });
  }
});

app.get('/groza-api/payments/order/:orderId', (req, res) => {
  const orderId = String(req.params.orderId || '').trim();
  const orders = readDbJson('payments.json', []);
  const order = orders.find((o) => o.orderId === orderId);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (expireOrderIfNeeded(order)) writeDbJson('payments.json', orders);
  return res.json({ ok: true, order: sanitizeOrder(order) });
});

app.post('/groza-api/payments/submit-utr', (req, res) => {
  const body = req.body || {};
  const orderId = String(body.orderId || '').trim();
  const utr = String(body.utr || '').replace(/[\s-]+/g, '').toUpperCase();
  const payerNote = String(body.payerNote || '').trim().slice(0, 120);

  if (!orderId) return res.status(400).json({ error: 'Order ID is required' });
  if (!/^[A-Z0-9]{10,24}$/.test(utr)) {
    return res.status(400).json({ error: 'Please enter a valid 12-digit UTR or UPI Transaction ID (10-24 alphanumeric chars)' });
  }

  const orders = readDbJson('payments.json', []);
  const order = orders.find((o) => o.orderId === orderId);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (expireOrderIfNeeded(order)) {
    writeDbJson('payments.json', orders);
    return res.status(400).json({ error: 'QR order expired. Please generate a fresh QR.' });
  }
  if (order.status === 'VERIFIED') {
    return res.json({ ok: true, order: sanitizeOrder(order) });
  }

  const duplicate = orders.find((o) => o.orderId !== orderId && o.utr === utr && o.status !== 'REJECTED');
  if (duplicate) {
    return res.status(409).json({ error: 'This UTR / Transaction ID is already submitted on another order' });
  }

  order.utr = utr;
  order.payerNote = payerNote || null;
  order.rejectionReason = null;
  order.status = 'PENDING_VERIFICATION';
  order.submittedAt = new Date().toISOString();
  writeDbJson('payments.json', orders);
  return res.json({ ok: true, order: sanitizeOrder(order) });
});

function isAdminAuthorized(req) {
  const supplied = String(req.headers['x-admin-pin'] || (req.body && req.body.pin) || req.query.pin || '');
  return supplied && supplied.length === ADMIN_PIN.length && crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(ADMIN_PIN));
}

app.get('/groza-api/payments/admin/orders', (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ error: 'Invalid admin PIN' });
  }
  const orders = readDbJson('payments.json', []);
  let dirty = false;
  for (const o of orders) {
    if (expireOrderIfNeeded(o)) dirty = true;
  }
  if (dirty) writeDbJson('payments.json', orders);
  return res.json({ ok: true, orders: orders.map(sanitizeOrder), billingState: readDbJson('billing_state.json', getDefaultBillingState()) });
});

app.post('/groza-api/payments/admin/verify', (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ error: 'Invalid admin PIN' });
  }
  const body = req.body || {};
  const orderId = String(body.orderId || '').trim();
  const utrLookup = String(body.utr || '').replace(/[\s-]+/g, '').toUpperCase();
  const action = String(body.action || '').toLowerCase();
  const reason = String(body.reason || '').trim().slice(0, 200);

  const orders = readDbJson('payments.json', []);
  const order = orderId
    ? orders.find((o) => o.orderId === orderId)
    : utrLookup
      ? orders.find((o) => String(o.utr || '').toUpperCase() === utrLookup)
      : null;
  if (!order) return res.status(404).json({ error: 'Order / UTR not found' });

  if (action === 'approve') {
    if (!order.entitlementApplied) {
      applyVerifiedEntitlement(order);
      order.entitlementApplied = true;
    }
    order.status = 'VERIFIED';
    order.rejectionReason = null;
    order.verifiedAt = order.verifiedAt || new Date().toISOString();
    writeDbJson('payments.json', orders);
    return res.json({ ok: true, order: sanitizeOrder(order), billingState: readDbJson('billing_state.json', getDefaultBillingState()) });
  }

  if (action === 'reject') {
    order.status = 'REJECTED';
    order.rejectionReason = reason || 'UTR could not be verified in PhonePe wallet';
    writeDbJson('payments.json', orders);
    return res.json({ ok: true, order: sanitizeOrder(order) });
  }

  return res.status(400).json({ error: 'Action must be approve or reject' });
});

app.post('/groza-api/payments/webhook', (req, res) => {
  if (!WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'Webhook verification secret is not configured' });
  }
  const sig = String(req.headers['x-groza-signature'] || '');
  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(JSON.stringify(req.body || {})).digest('hex');
  if (!sig || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }
  const { orderId, status, utr } = req.body || {};
  const orders = readDbJson('payments.json', []);
  const order = orders.find((o) => o.orderId === orderId);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (status === 'SUCCESS' || status === 'PAID') {
    if (utr) order.utr = String(utr);
    if (!order.entitlementApplied) {
      applyVerifiedEntitlement(order);
      order.entitlementApplied = true;
    }
    order.status = 'VERIFIED';
    order.verifiedAt = order.verifiedAt || new Date().toISOString();
    writeDbJson('payments.json', orders);
  }
  return res.json({ ok: true, order: sanitizeOrder(order) });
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
// 5. Web App SPA Routes & Payment Pages (must come BEFORE /app static)
// ============================================================================
app.get(['/app/pay', '/pay'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(APP_DIR, 'pay.html'));
});

app.get(['/app/redeem', '/redeem'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(APP_DIR, 'redeem.html'));
});

// ============================================================================
// 4b. License Key APIs (admin-protected endpoints + public key redemption)
// ============================================================================
const KEY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generateLicenseKey() {
  const seg = () => Array.from({ length: 4 }, () => KEY_CHARS[Math.floor(Math.random() * KEY_CHARS.length)]).join('');
  return `GROZA-${seg()}-${seg()}-${seg()}`;
}

function readKeysDb() {
  return readDbJson('keys.json', []);
}
function writeKeysDb(keys) {
  writeDbJson('keys.json', keys);
}

function parseDurationSpec(durationRaw, customValue, customUnit) {
  let val = Number(customValue);
  let unit = String(customUnit || '').toLowerCase().trim();
  const raw = String(durationRaw || '').toLowerCase().trim();

  if (raw && raw !== 'custom') {
    const m = raw.match(/^(\d+)\s*([hdmy])$/);
    if (m) {
      val = Number(m[1]);
      unit = m[2];
    }
  }
  const unitMap = { h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h', d: 'd', day: 'd', days: 'd', m: 'm', mo: 'm', month: 'm', months: 'm', y: 'y', yr: 'y', yrs: 'y', year: 'y', years: 'y' };
  const shortUnit = unitMap[unit];
  if (!shortUnit || !Number.isFinite(val) || val < 1 || val > 3650) return null;
  val = Math.round(val);

  const msMap = { h: 3600000, d: 86400000, m: 30 * 86400000, y: 365 * 86400000 };
  const wordMap = {
    h: val === 1 ? 'Hour' : 'Hours',
    d: val === 1 ? 'Day' : 'Days',
    m: val === 1 ? 'Month' : 'Months',
    y: val === 1 ? 'Year' : 'Years',
  };
  const intervalMap = { h: `${val}h`, d: val === 1 ? 'day' : `${val}d`, m: val === 1 ? 'month' : `${val}m`, y: val === 1 ? 'year' : `${val}y` };
  return {
    code: `${val}${shortUnit}`,
    value: val,
    unit: shortUnit,
    durationMs: val * msMap[shortUnit],
    label: `${val} ${wordMap[shortUnit]}`,
    billingInterval: intervalMap[shortUnit],
  };
}

app.post('/groza-api/keys/generate', (req, res) => {
  if (!isAdminAuthorized(req)) return res.status(401).json({ error: 'Invalid admin PIN' });
  const { duration, customValue, customUnit, planName, extraCredits, note } = req.body || {};
  const durSpec = parseDurationSpec(duration, customValue, customUnit);
  const validPlans = ['editor', 'creator', 'business'];
  if (!durSpec) return res.status(400).json({ error: 'Invalid duration (choose 1d/7d/1m/1y or custom value + unit)' });
  if (!validPlans.includes(planName)) return res.status(400).json({ error: 'Invalid plan' });
  const keys = readKeysDb();
  const newKey = {
    key: generateLicenseKey(),
    duration: durSpec.code,
    durationMs: durSpec.durationMs,
    durationLabel: durSpec.label,
    billingInterval: durSpec.billingInterval,
    planName,
    extraCredits: Math.max(0, Math.min(10000, Number(extraCredits) || 0)),
    note: String(note || '').slice(0, 200),
    createdAt: new Date().toISOString(),
    redeemedAt: null,
    redeemedBy: null,
  };
  keys.unshift(newKey);
  writeKeysDb(keys);
  res.json({ ok: true, key: newKey.key, ...newKey });
});

app.get('/groza-api/keys/list', (req, res) => {
  if (!isAdminAuthorized(req)) return res.status(401).json({ error: 'Invalid admin PIN' });
  res.json({ ok: true, keys: readKeysDb() });
});

app.post('/groza-api/keys/delete', (req, res) => {
  if (!isAdminAuthorized(req)) return res.status(401).json({ error: 'Invalid admin PIN' });
  const raw = String((req.body && req.body.key) || '').toUpperCase().trim();
  if (!raw) return res.status(400).json({ error: 'Key required' });
  const keys = readKeysDb();
  const filtered = keys.filter((k) => k.key !== raw);
  if (filtered.length === keys.length) return res.status(404).json({ error: 'Key not found' });
  writeKeysDb(filtered);
  res.json({ ok: true });
});

app.post('/groza-api/keys/redeem', (req, res) => {
  const { key, userId } = req.body || {};
  if (!key) return res.status(400).json({ error: 'Key required' });
  const compact = String(key).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const normalized = /^GROZA[A-Z0-9]{12}$/.test(compact)
    ? `GROZA-${compact.slice(5, 9)}-${compact.slice(9, 13)}-${compact.slice(13, 17)}`
    : String(key).toUpperCase().trim();
  const keys = readKeysDb();
  const idx = keys.findIndex((k) => k.key === normalized);
  if (idx === -1) return res.status(404).json({ error: 'Invalid key — not found.' });
  if (keys[idx].redeemedAt) return res.status(409).json({ error: 'Key already redeemed.' });

  const stored = keys[idx];
  const parsed = parseDurationSpec(stored.duration) || { code: '1m', durationMs: 30 * 86400000, label: '1 Month', billingInterval: 'month' };
  const durationMs = Number(stored.durationMs) || parsed.durationMs;
  const durLabel = stored.durationLabel || parsed.label;
  const billingInterval = stored.billingInterval || parsed.billingInterval;
  const planCode = stored.planName;
  const prettyPlan = planCode === 'business' ? 'Studio' : planCode.charAt(0).toUpperCase() + planCode.slice(1);
  const mapId = { editor: 2, creator: 3, business: 4 };
  const extra = Number(stored.extraCredits || 0);
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + durationMs).toISOString();

  stored.redeemedAt = nowIso;
  stored.redeemedBy = String(userId || 'user');
  writeKeysDb(keys);

  const state = Object.assign(getDefaultBillingState(), readDbJson('billing_state.json', {}));
  state.extraCredits = Object.assign(getDefaultBillingState().extraCredits, state.extraCredits || {});
  state.planCode = planCode;
  state.planName = prettyPlan;
  state.planId = mapId[planCode] || 3;
  state.billingInterval = billingInterval;
  state.billingIntervalLabel = durLabel;
  state.planActivatedAt = nowIso;
  state.planExpiresAt = expiresAt;
  state.extraMotionCredits = Number(state.extraMotionCredits || 0) + extra;
  state.updatedAt = nowIso;
  writeDbJson('billing_state.json', state);

  const info = {
    key: stored.key,
    plan: planCode,
    planName: prettyPlan,
    duration: stored.duration,
    durationLabel: durLabel,
    expiresAt,
    extraCredits: extra,
  };
  res.json({
    ok: true,
    message: `Key redeemed! ${prettyPlan} plan activated for ${durLabel}.`,
    plan: planCode,
    planName: prettyPlan,
    duration: stored.duration,
    durationLabel: durLabel,
    expiresAt,
    extraCredits: extra,
    info,
    billingState: state,
  });
});

// ============================================================================
// 1d. Cloud Gemini Audio Transcription (/groza-api/transcribe)
// ============================================================================
const GEMINI_LANG_NAMES = {
  'hi-en': 'Hinglish (Hindi and English mixed)',
  hi: 'Hindi',
  en: 'English',
  ur: 'Urdu',
  pa: 'Punjabi',
  bn: 'Bengali',
  mr: 'Marathi',
  gu: 'Gujarati',
  ta: 'Tamil',
  te: 'Telugu',
  kn: 'Kannada',
  ml: 'Malayalam',
  ne: 'Nepali',
  ar: 'Arabic',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
};

function formatSpeechRegionsHint(islands) {
  if (!Array.isArray(islands) || !islands.length) return '';
  const merged = [];
  for (const isl of islands) {
    const prev = merged[merged.length - 1];
    if (prev && isl.start - prev.end <= 0.4) {
      prev.end = isl.end;
    } else {
      merged.push({ start: isl.start, end: isl.end });
    }
  }
  const shown = merged.slice(0, 12).map((r) => `${r.start.toFixed(2)}s-${r.end.toFixed(2)}s`);
  const endT = merged[merged.length - 1].end.toFixed(2);
  return { summary: shown.join(', '), lastActiveEnd: Number(endT), regions: merged };
}

function buildGeminiTranscribePrompt({ language, scriptLanguage, translationLanguage, enableEmojis, durationSeconds, islands }) {
  const rawLang = String(language || 'en').toLowerCase().trim();
  const baseLang = rawLang.split('-')[0];
  const langName = GEMINI_LANG_NAMES[rawLang] || GEMINI_LANG_NAMES[baseLang] || rawLang || 'the spoken language';
  const script = String(scriptLanguage || 'native').toLowerCase().trim();

  let scriptRule = `Write captions accurately in the standard script for ${langName}.`;
  if (rawLang === 'hi-en' || script === 'roman' || script === 'latin') {
    scriptRule = `Write ALL words strictly in readable Roman Latin script (A-Z letters only, e.g., "theek hai wo main kar lunga"), keeping English words in normal English spelling. NEVER use Devanagari or non-Latin characters in either "transcript" or "words".`;
  } else if (baseLang === 'hi') {
    scriptRule = 'Write Hindi words in clean Devanagari script and any English loanwords cleanly.';
  } else if (baseLang === 'pa' && script === 'gurmukhi') {
    scriptRule = 'Write Punjabi words in Gurmukhi script.';
  } else if (baseLang === 'ur' && script !== 'roman' && script !== 'latin') {
    scriptRule = 'Write Urdu words in clean Urdu Perso-Arabic script.';
  }

  const regionHint = formatSpeechRegionsHint(islands);
  const parts = [
    `Listen to the ENTIRE audio clip from 0.00s to ${durationSeconds > 0 ? `${durationSeconds.toFixed(2)}s` : 'the very end'}, continuing past EVERY pause or silence until the final spoken word finishes, and transcribe EVERY SINGLE spoken word verbatim with precise word-level start and end timestamps in seconds.`,
    `Expected spoken language: ${langName}.`,
    scriptRule,
  ];
  if (regionHint) {
    parts.push(`Detected active speech segments run up to ${regionHint.lastActiveEnd.toFixed(2)}s across [${regionHint.summary}]. You MUST cover ALL speech segments through ${regionHint.lastActiveEnd.toFixed(2)}s without stopping early at mid-clip pauses.`);
  }

  if (translationLanguage) {
    const trCode = String(translationLanguage).toLowerCase().trim();
    const trName = GEMINI_LANG_NAMES[trCode] || trCode;
    parts.push(`Translate the spoken caption words naturally into ${trName} while keeping EVERY word and exact word-level start and end timestamps aligned to the spoken rhythm.`);
  }
  if (enableEmojis) {
    parts.push('Include occasional fitting inline emojis attached at the end of expressive phrases where helpful for reels.');
  }

  parts.push(
    'Strict Completeness & Auto-Highlight Rules:\n' +
      '- First output "transcript": the complete, exact word-for-word spoken text across ALL spoken regions from start to finish. NEVER skip, drop, omit, merge, paraphrase, or summarize ANY spoken word—including soft, fast, filler, or tiny words like "the", "a", "an", "to", "is", "in", "and", "or", "yaar", "na", "hai", "ki", "ka", "ke", "ko", "mein", "bhi", "toh", "se", "par".\n' +
      '- Next output "words": MUST contain EVERY SINGLE word from "transcript" in the exact same order (1 item per word with decimal "start" and "end" in seconds starting from 0.0). Double-check that zero words between start and end were left out.\n' +
      '- Set "emphasis" on each word automatically to power kinetic captions:\n' +
      '  * "spotlight": ONLY 1-2 highest-impact peak/reveal hero words across this clip (~1 per 8-14 words, max ~10% of words) — the single main hook or punchline noun/verb/number. NEVER on stop-words or consecutive words.\n' +
      '  * "emphasize": meaningful content keywords (key actions, adjectives, numbers, topics, names — ~15-22% of words). NEVER on articles, prepositions, pronouns, or auxiliary verbs.\n' +
      '  * "none": all normal connecting and supporting words.\n' +
      '- Do not invent words during silence, and never quit before the last spoken segment completes.\n' +
      '- Return strictly valid JSON matching the schema.'
  );
  return parts.join('\n');
}

const GROZA_STOP_WORDS = new Set([
  'a','an','the','and','or','but','if','so','yet','for','nor','of','on','in','to','at','by','from','with','as',
  'is','am','are','was','were','be','been','being','have','has','had','do','does','did','will','would','shall',
  'should','can','could','may','might','must','this','that','these','those','it','its','i','me','my','we','us',
  'our','you','your','he','him','his','she','her','they','them','their','who','what','which','when','where',
  'why','how','all','some','no','not','just','very','also','too','then','than','there','here','up','down','out',
  // Common Hinglish romanized stop/connecting words
  'hai','hain','tha','thi','the','ho','hota','hoti','hote','hun','hoon','ka','ki','ke','ko','se','pe','par',
  'mein','me','mai','main','aur','ya','bhi','to','toh','hi','na','ne','ye','yeh','wo','woh','vo','voh','jo',
  'kya','kaise','jab','tab','ab','ek','koi','kuch','sab','hum','tum','aap','tu','mera','meri','mere','tera',
  'apna','apne','apni','iske','uske','jaise','waise','wala','wali','wale','kar','karna','karke','karo','karenge',
  'raha','rahi','rahe','gaya','gayi','gaye','liya','diya','bol','baat','matlab','yaar','arre','are','bhai','ji',
  // Common Devanagari Hindi stop/connecting words
  'है','हैं','था','थी','थे','हो','हुआ','हुई','हुए','का','की','के','को','से','में','पर','और','या','भी','तो','ही',
  'ना','ने','यह','ये','वह','वो','जो','क्या','एक','कोई','कुछ','सब','हम','तुम','आप','मैं','मेरा','मेरी','मेरे',
  'अपने','कर','रहा','रही','रहे','गया','गई','नहीं','हाँ','हां','मतलब','यार','भाई','जैसे'
]);

function normalizeHighlightTag(val) {
  const s = String(val || '').toLowerCase().trim();
  if (s === 'spotlight') return 'spotlight';
  if (s === 'emphasize' || s === 'emphasis') return 'emphasize';
  return undefined;
}

function isStopWordToken(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (!clean || clean.length < 2) return true;
  if (/^\d+$/.test(clean)) return false;
  return GROZA_STOP_WORDS.has(clean);
}

function normalizeTokenForMatch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function expandRawGeminiWords(rawWords) {
  const expanded = [];
  for (const item of Array.isArray(rawWords) ? rawWords : []) {
    if (!item) continue;
    const rawText = String(item.text || '').trim();
    if (!rawText) continue;
    const sRaw = Number(item.start);
    const eRaw = Number(item.end);
    const start = Number.isFinite(sRaw) && sRaw >= 0 ? sRaw : 0;
    const end = Number.isFinite(eRaw) && eRaw > start ? eRaw : start + 0.25;
    const emp = normalizeHighlightTag(item.emphasis);
    const tokens = rawText.split(/\s+/).filter(Boolean);
    if (tokens.length === 1) {
      expanded.push({ text: tokens[0], start, end, ...(emp ? { emphasis: emp } : {}) });
    } else {
      const weights = tokens.map((tok) => syllableWeight(tok));
      const sumW = weights.reduce((a, b) => a + b, 0) || tokens.length;
      const span = Math.max(0.08 * tokens.length, end - start);
      let cur = start;
      tokens.forEach((tok, idx) => {
        const dt = (weights[idx] / sumW) * span;
        const tokEmp = emp && !isStopWordToken(tok) && idx === tokens.length - 1 ? emp : undefined;
        expanded.push({
          text: tok,
          start: cur,
          end: cur + dt,
          ...(tokEmp ? { emphasis: tokEmp } : {}),
        });
        cur += dt;
      });
    }
  }
  return expanded;
}

function allocateSpanWords(tokens, spanStart, spanEnd) {
  const out = [];
  if (!tokens.length) return out;
  const s0 = Math.max(0, spanStart);
  const s1 = Math.max(s0 + 0.06 * tokens.length, spanEnd);
  const span = s1 - s0;
  const weights = tokens.map((tok) => syllableWeight(tok));
  const sumW = weights.reduce((a, b) => a + b, 0) || tokens.length;
  let cur = s0;
  for (let i = 0; i < tokens.length; i++) {
    const dt = (weights[i] / sumW) * span;
    out.push({ text: tokens[i], start: cur, end: cur + dt });
    cur += dt;
  }
  return out;
}

function reconcileTranscriptAndWords(transcript, rawWords, durationSeconds) {
  const expanded = expandRawGeminiWords(rawWords);
  const tTokens = String(transcript || '')
    .trim()
    .split(/\s+/)
    .filter((t) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(t));
  if (!tTokens.length) return expanded;
  const effDur = Number.isFinite(durationSeconds) && durationSeconds > 0
    ? durationSeconds
    : expanded.length
      ? Math.max(expanded[expanded.length - 1].end, 0.5)
      : Math.max(1, tTokens.length * 0.35);
  if (!expanded.length) {
    return allocateSpanWords(tTokens, 0.05, Math.max(0.3, effDur - 0.05));
  }
  if (tTokens.length * expanded.length > 25000) {
    return expanded;
  }

  const m = tTokens.length;
  const n = expanded.length;
  const tNorm = tTokens.map(normalizeTokenForMatch);
  const wNorm = expanded.map((w) => normalizeTokenForMatch(w.text));

  // Standard LCS table to align transcript tokens cleanly with timed words
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (tNorm[i] && tNorm[i] === wNorm[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const anchors = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (tNorm[i] && tNorm[i] === wNorm[j]) {
      anchors.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }

  const out = [];
  let prevTi = -1;
  let prevWi = -1;
  const anchorList = [...anchors, [m, n]];

  for (const [ti, wi] of anchorList) {
    const gapT = tTokens.slice(prevTi + 1, ti);
    const gapW = expanded.slice(prevWi + 1, wi);

    if (gapT.length && !gapW.length) {
      const s0 = prevWi >= 0 ? expanded[prevWi].end : Math.max(0, (wi < n ? expanded[wi].start : effDur) - gapT.length * 0.25);
      const s1 = wi < n ? expanded[wi].start : effDur;
      out.push(...allocateSpanWords(gapT, s0, Math.max(s0 + 0.06 * gapT.length, s1)));
    } else if (gapT.length && gapW.length) {
      const s0 = gapW[0].start;
      const s1 = gapW[gapW.length - 1].end;
      if (gapT.length > gapW.length) {
        const filled = allocateSpanWords(gapT, s0, Math.max(s0 + 0.06 * gapT.length, s1));
        for (let k = 0; k < filled.length; k++) {
          const wRef = gapW[Math.min(gapW.length - 1, Math.floor((k * gapW.length) / filled.length))];
          if (wRef && wRef.emphasis && !isStopWordToken(filled[k].text)) {
            filled[k].emphasis = wRef.emphasis;
          }
        }
        out.push(...filled);
      } else {
        out.push(...gapW);
      }
    } else if (!gapT.length && gapW.length) {
      out.push(...gapW);
    }

    if (ti < m && wi < n) {
      const matched = expanded[wi];
      out.push({
        text: matched.text.length >= tTokens[ti].length ? matched.text : tTokens[ti],
        start: matched.start,
        end: matched.end,
        ...(matched.emphasis ? { emphasis: matched.emphasis } : {}),
      });
    }
    prevTi = ti;
    prevWi = wi;
  }

  return out;
}

function sanitizeGeminiWords(rawWords, durationSeconds) {
  const expanded = Array.isArray(rawWords) && rawWords.length && rawWords[0].start !== undefined && !String(rawWords[0].text || '').includes(' ')
    ? rawWords.map((w) => ({
        text: String(w.text || '').trim(),
        start: Number(w.start) || 0,
        end: Math.max((Number(w.start) || 0) + 0.05, Number(w.end) || (Number(w.start) || 0) + 0.25),
        ...(normalizeHighlightTag(w.emphasis) ? { emphasis: normalizeHighlightTag(w.emphasis) } : {}),
      })).filter((w) => w.text)
    : expandRawGeminiWords(rawWords);

  const maxDur = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds + 0.25 : Infinity;
  let cursor = 0;
  const cleaned = [];
  for (const w of expanded) {
    let start = Math.max(cursor, w.start);
    if (Number.isFinite(maxDur) && start >= maxDur) {
      start = Math.max(0, maxDur - 0.08);
    }
    let end = Math.max(start + 0.05, w.end);
    if (Number.isFinite(maxDur) && end > maxDur) {
      end = Math.max(start + 0.05, maxDur);
    }
    cleaned.push({
      text: w.text,
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      ...(w.emphasis ? { emphasis: w.emphasis } : {}),
    });
    cursor = end;
  }
  return cleaned;
}

function applyAutoEmphasis(words) {
  if (!Array.isArray(words) || !words.length) return [];
  const items = words.map((w) => {
    const rawEmp = normalizeHighlightTag(w.emphasis);
    const emp = rawEmp && !isStopWordToken(w.text) ? rawEmp : undefined;
    return {
      text: w.text,
      start: w.start,
      end: w.end,
      ...(emp ? { emphasis: emp } : {}),
    };
  });

  const durs = items.map((w) => Math.max(0.05, w.end - w.start)).sort((a, b) => a - b);
  const medDur = durs[Math.floor(durs.length * 0.5)] || 0.25;

  const scored = items.map((w, idx) => {
    if (isStopWordToken(w.text)) return { idx, score: -1 };
    const clean = String(w.text || '').replace(/[^\p{L}\p{N}]/gu, '');
    let score = Math.min(5, clean.length * 0.55);
    if (/\d/.test(clean)) score += 4.5;
    if (idx > 0 && /^[A-Z]/.test(String(w.text || '')) && !/[.!?]$/.test(items[idx - 1].text)) score += 2.2;
    const durRatio = Math.max(0.5, Math.min(2.2, (w.end - w.start) / medDur));
    score += durRatio * 1.6;
    if (/[!?,]$/.test(w.text)) score += 1.4;
    if (idx >= Math.floor(items.length * 0.15) && idx <= Math.floor(items.length * 0.9)) score += 0.6;
    return { idx, score };
  });
  const scoreMap = new Map(scored.map((s) => [s.idx, s.score]));

  if (items.length < 3) return items;

  // Balance existing Spotlight tags: keep spacing >= 5 words & max ~1 per 8 words
  const maxSpots = Math.max(1, Math.round(items.length / 8));
  const minSpotGap = 5;
  const spotRanked = items
    .map((w, idx) => (w.emphasis === 'spotlight' ? { idx, score: scoreMap.get(idx) || 0 } : null))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  const keptSpots = [];
  for (const s of spotRanked) {
    if (keptSpots.length < maxSpots && !keptSpots.some((k) => Math.abs(k - s.idx) < minSpotGap)) {
      keptSpots.push(s.idx);
    } else {
      items[s.idx].emphasis = 'emphasize';
    }
  }

  const candidates = scored.filter((c) => c.score > 0).sort((a, b) => b.score - a.score);
  const targetSpots = keptSpots.length > 0 ? keptSpots.length : Math.max(1, Math.round(items.length / 12));
  for (const c of candidates) {
    if (keptSpots.length >= targetSpots) break;
    if (keptSpots.some((sIdx) => Math.abs(sIdx - c.idx) < minSpotGap)) continue;
    items[c.idx].emphasis = 'spotlight';
    keptSpots.push(c.idx);
  }

  // Balance Emphasize tags: avoid over-cluttering short clips while ensuring key words stand out
  const maxEmp = Math.max(2, Math.round(items.length * 0.25));
  const targetEmp = Math.max(1, Math.min(maxEmp, Math.round(items.length * 0.22)));
  const existingEmp = items
    .map((w, idx) => (w.emphasis === 'emphasize' ? { idx, score: scoreMap.get(idx) || 0 } : null))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  if (existingEmp.length > maxEmp) {
    for (let k = maxEmp; k < existingEmp.length; k++) {
      delete items[existingEmp[k].idx].emphasis;
    }
  }

  let curEmp = items.filter((w) => w.emphasis === 'emphasize').length;
  for (const c of candidates) {
    if (curEmp >= targetEmp) break;
    const w = items[c.idx];
    if (w.emphasis) continue;
    const prevEmp = c.idx > 0 && items[c.idx - 1].emphasis;
    const nextEmp = c.idx + 1 < items.length && items[c.idx + 1].emphasis;
    if (prevEmp && nextEmp) continue;
    w.emphasis = 'emphasize';
    curEmp++;
  }

  return items;
}

function analyzeWavRms(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  const sr = buf.readUInt32LE(24) || 16000;
  const ch = buf.readUInt16LE(22) || 1;
  const bits = buf.readUInt16LE(34) || 16;
  if (bits !== 16) return null;
  const align = (bits / 8) * ch;
  let off = 12;
  let ds = -1;
  let dsz = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    if (id === 'data') {
      ds = off + 8;
      dsz = Math.min(sz, buf.length - ds);
      break;
    }
    off += 8 + sz + (sz & 1);
  }
  if (ds < 0 || dsz <= 0) return null;

  const totalFrames = Math.floor(dsz / align);
  const winFrames = Math.max(1, Math.floor(sr * 0.01)); // 10ms analysis frame
  const bins = [];
  for (let f = 0; f < totalFrames; f += winFrames) {
    let sumSq = 0;
    let count = 0;
    const endF = Math.min(totalFrames, f + winFrames);
    for (let i = f; i < endF; i++) {
      const sample = buf.readInt16LE(ds + i * align) / 32768;
      sumSq += sample * sample;
      count++;
    }
    bins.push({ t0: f / sr, t1: endF / sr, rms: Math.sqrt(sumSq / Math.max(1, count)) });
  }
  if (!bins.length) return null;

  const sorted = bins.map((b) => b.rms).sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.12)] || 0;
  const p95 = sorted[Math.floor(sorted.length * 0.95)] || 0.05;
  const thr = Math.max(0.0045, floor * 1.65, Math.min(0.022, p95 * 0.038));

  const rawActive = bins.map((b) => b.rms >= thr);
  const active = rawActive.slice();
  let lastTrue = -999;
  for (let i = 0; i < rawActive.length; i++) {
    if (rawActive[i]) {
      if (i - lastTrue > 1 && i - lastTrue <= 16) {
        for (let k = lastTrue + 1; k < i; k++) active[k] = true;
      }
      lastTrue = i;
    }
  }
  for (let i = 0; i < active.length; i++) {
    if (!active[i]) continue;
    let j = i;
    while (j < active.length && active[j]) j++;
    if (j - i < 3) {
      for (let k = i; k < j; k++) active[k] = false;
    }
    i = j - 1;
  }

  const islands = [];
  for (let i = 0; i < active.length; i++) {
    if (!active[i]) continue;
    let j = i;
    while (j < active.length && active[j]) j++;
    islands.push({ start: bins[i].t0, end: bins[j - 1].t1 });
    i = j - 1;
  }

  let totalW = 0;
  const cumW = [0];
  for (let i = 0; i < bins.length; i++) {
    const w = active[i] ? Math.pow(Math.max(bins[i].rms, thr * 0.6), 0.55) : 0;
    totalW += w;
    cumW.push(totalW);
  }
  return { dur: totalFrames / sr, bins, active, islands, cumW, totalW };
}

function syllableWeight(word) {
  const clean = String(word || '').replace(/[^\p{L}\p{N}]/gu, '');
  const vowels = clean.match(/[aeiouy\u0905-\u0914\u093e-\u094c]+/gi);
  const base = Math.max(1, vowels ? vowels.length : Math.ceil(clean.length / 2.5));
  return base + 0.35 * Math.min(8, clean.length);
}

function alignWordsToAcousticEnvelope(words, wavInfo) {
  if (!words.length || !wavInfo || !wavInfo.islands.length || wavInfo.totalW <= 0) {
    return words;
  }
  const vStart = wavInfo.islands[0].start;
  const vEnd = wavInfo.islands[wavInfo.islands.length - 1].end;
  const gStart = words[0].start;
  const gEnd = Math.max(gStart + 0.12, words[words.length - 1].end);
  const gSpan = gEnd - gStart;

  const weights = words.map((w) => syllableWeight(w.text));
  const sumW = weights.reduce((a, b) => a + b, 0) || 1;
  let cumSyl = 0;

  function activeTimeAtFrac(frac) {
    if (frac <= 0) return vStart;
    if (frac >= 1) return vEnd;
    const target = frac * wavInfo.totalW;
    for (let i = 0; i < wavInfo.bins.length; i++) {
      if (wavInfo.cumW[i + 1] >= target && wavInfo.active[i]) {
        const w0 = wavInfo.cumW[i];
        const w1 = wavInfo.cumW[i + 1];
        const loc = w1 > w0 ? (target - w0) / (w1 - w0) : 0;
        return wavInfo.bins[i].t0 + loc * (wavInfo.bins[i].t1 - wavInfo.bins[i].t0);
      }
    }
    return vEnd;
  }

  function clampIntoActive(t) {
    for (const isl of wavInfo.islands) {
      if (t >= isl.start && t <= isl.end) return t;
      if (t < isl.start) return isl.start;
    }
    return vEnd;
  }

  let cursor = vStart;
  return words.map((w, idx) => {
    const fG0 = (w.start - gStart) / gSpan;
    const fG1 = (w.end - gStart) / gSpan;
    const fS0 = cumSyl / sumW;
    cumSyl += weights[idx];
    const fS1 = cumSyl / sumW;

    const f0 = 0.55 * fS0 + 0.45 * fG0;
    const f1 = 0.55 * fS1 + 0.45 * fG1;

    let start = Math.max(cursor, clampIntoActive(activeTimeAtFrac(f0)));
    if (start > vEnd - 0.05) start = Math.max(cursor, vEnd - 0.05);
    let end = Math.max(start + 0.055, activeTimeAtFrac(Math.max(f0 + 0.012, f1)));
    const sIsl = wavInfo.islands.find((isl) => start >= isl.start && start <= isl.end);
    if (sIsl && end > sIsl.end) {
      end = Math.max(start + 0.055, sIsl.end);
    }
    end = Math.min(wavInfo.dur, Math.max(start + 0.05, end));
    cursor = end;
    return {
      text: w.text,
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      ...(w.emphasis ? { emphasis: w.emphasis } : {}),
    };
  });
}

async function callGeminiTranscribe({ apiKey, audioBase64, mimeType, prompt }) {
  const configured = (process.env.GEMINI_MODEL || '').trim();
  const candidates = [
    configured,
    'gemini-3.5-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-3.1-flash-lite',
    'gemini-3.1-flash-lite-preview',
    'gemini-flash-latest',
    'gemini-3-flash-preview',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.7-flash',
    'gemini-3.8-flash',
    'gemini-2.5-flash-lite',
  ].filter((m, i, arr) => Boolean(m) && arr.indexOf(m) === i);

  const bodyObj = {
    contents: [
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType, data: audioBase64 } },
          { text: prompt },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          transcript: { type: 'STRING' },
          words: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                text: { type: 'STRING' },
                start: { type: 'NUMBER' },
                end: { type: 'NUMBER' },
                emphasis: { type: 'STRING', enum: ['none', 'emphasize', 'spotlight'] },
              },
              required: ['text', 'start', 'end'],
            },
          },
        },
        required: ['transcript', 'words'],
      },
    },
  };

  let lastErr = 'Gemini transcription failed';
  let lastStatus = 502;
  const retryableModels = new Set();

  for (let pass = 0; pass < 2; pass++) {
    const passList = pass === 0 ? candidates : Array.from(retryableModels).slice(0, 4);
    if (!passList.length) break;
    if (pass === 1) {
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
    for (const model of passList) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 50000);
      try {
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj),
            signal: controller.signal,
          }
        );
        const txt = await resp.text();
        if (!resp.ok) {
          lastStatus = resp.status;
          lastErr = txt.slice(0, 300);
          if (resp.status === 429 || resp.status === 503 || resp.status === 500) {
            retryableModels.add(model);
            continue;
          }
          if (resp.status === 404 || resp.status === 400) {
            continue;
          }
          throw Object.assign(new Error(lastErr), { statusCode: resp.status });
        }
        const parsed = JSON.parse(txt);
        const rawJsonText = parsed?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
        const resultObj = JSON.parse(rawJsonText);
        return {
          model,
          transcript: typeof resultObj.transcript === 'string' ? resultObj.transcript : '',
          words: resultObj.words || [],
        };
      } catch (err) {
        if (err && err.statusCode && err.statusCode < 500 && err.statusCode !== 404 && err.statusCode !== 429) {
          throw err;
        }
        lastErr = err && err.message ? err.message : String(err);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const finalErr = new Error(lastErr);
  finalErr.statusCode = lastStatus;
  throw finalErr;
}

app.post('/groza-api/transcribe', async (req, res) => {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(503).json({ ok: false, error: 'GEMINI_API_KEY is not configured' });
  }

  try {
    let audioBuffer = null;
    let mimeType = 'audio/wav';
    let language = req.headers['x-groza-language'] || 'en';
    let scriptLanguage = req.headers['x-groza-script'] || 'native';
    let translationLanguage = req.headers['x-groza-translate'] || '';
    let enableEmojis = String(req.headers['x-groza-emojis'] || '') === '1';
    let durationSeconds = Number(req.headers['x-groza-duration'] || 0);

    if (Buffer.isBuffer(req.body)) {
      audioBuffer = req.body;
      const rawCt = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (rawCt && rawCt !== 'application/octet-stream') {
        mimeType = rawCt;
      }
    } else if (req.body && typeof req.body === 'object') {
      if (req.body.audioBase64) {
        audioBuffer = Buffer.from(String(req.body.audioBase64), 'base64');
      }
      if (req.body.mimeType) mimeType = String(req.body.mimeType).split(';')[0].trim();
      if (req.body.language) language = req.body.language;
      if (req.body.scriptLanguage) scriptLanguage = req.body.scriptLanguage;
      if (req.body.translationLanguage) translationLanguage = req.body.translationLanguage;
      if (req.body.enableEmojis !== undefined) enableEmojis = Boolean(req.body.enableEmojis);
      if (req.body.durationSeconds !== undefined) durationSeconds = Number(req.body.durationSeconds || 0);
    }

    if (!audioBuffer || audioBuffer.length < 32) {
      return res.status(400).json({ ok: false, error: 'Valid audio payload is required' });
    }

    const wavInfo = analyzeWavRms(audioBuffer);
    const effectiveDur = durationSeconds > 0 ? durationSeconds : wavInfo ? wavInfo.dur : 0;
    const regionHint = formatSpeechRegionsHint(wavInfo ? wavInfo.islands : []);

    const prompt = buildGeminiTranscribePrompt({
      language,
      scriptLanguage,
      translationLanguage: translationLanguage || null,
      enableEmojis,
      durationSeconds: effectiveDur,
      islands: wavInfo ? wavInfo.islands : [],
    });

    let out = await callGeminiTranscribe({
      apiKey,
      audioBase64: audioBuffer.toString('base64'),
      mimeType,
      prompt,
    });

    let sanitized = sanitizeGeminiWords(
      reconcileTranscriptAndWords(out.transcript, out.words, effectiveDur),
      effectiveDur
    );

    // Verify all substantial acoustic speech regions were covered (guards against stopping early at pauses)
    if (regionHint && regionHint.regions.length) {
      const missedRegions = regionHint.regions.filter(
        (reg) =>
          reg.end - reg.start >= 0.65 &&
          !sanitized.some((w) => w.end >= reg.start - 0.15 && w.start <= reg.end + 0.15)
      );
      const rawLastEnd = sanitized.length ? sanitized[sanitized.length - 1].end : 0;
      const truncatedTail = regionHint.lastActiveEnd - rawLastEnd >= 1.1;
      if (missedRegions.length || truncatedTail) {
        const uncoveredStr = (missedRegions.length
          ? missedRegions.map((r) => `${r.start.toFixed(2)}s-${r.end.toFixed(2)}s`).join(', ')
          : `${rawLastEnd.toFixed(2)}s-${regionHint.lastActiveEnd.toFixed(2)}s`);
        const retryPrompt = `${prompt}\n\nCRITICAL CORRECTION: The previous pass missed spoken audio around [${uncoveredStr}]. Transcribe ALL speech from 0.00s through ${regionHint.lastActiveEnd.toFixed(2)}s without stopping early at pauses, including EVERY word from every spoken sentence.`;
        try {
          const retryOut = await callGeminiTranscribe({
            apiKey,
            audioBase64: audioBuffer.toString('base64'),
            mimeType,
            prompt: retryPrompt,
          });
          const retrySanitized = sanitizeGeminiWords(
            reconcileTranscriptAndWords(retryOut.transcript, retryOut.words, effectiveDur),
            effectiveDur
          );
          if (retrySanitized.length > sanitized.length) {
            out = retryOut;
            sanitized = retrySanitized;
          }
        } catch (retryErr) {
          console.warn('[Groza Gemini] completeness retry skipped:', retryErr && retryErr.message);
        }
      }
    }

    const aligned = alignWordsToAcousticEnvelope(sanitized, wavInfo);
    const words = applyAutoEmphasis(aligned);
    return res.json({
      ok: true,
      provider: 'gemini',
      model: out.model,
      transcript: out.transcript,
      words,
      count: words.length,
    });
  } catch (err) {
    console.error('[Groza Gemini] transcribe error:', err && err.message ? err.message : err);
    return res.status(Number(err && err.statusCode) || 502).json({
      ok: false,
      error: (err && err.message) || 'Gemini transcription failed',
    });
  }
});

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
