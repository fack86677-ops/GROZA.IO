/**
 * Groza Local & Serverless Runtime Shim
 *
 * Intercepts Supabase, API, CDN, Realtime, and Analytics requests so the
 * Groza SPA runs seamlessly offline/locally or on Vercel with IndexedDB +
 * localStorage persistence and optional /groza-api server sync.
 */
(function () {
  'use strict';

  var STORAGE_AUTH_KEY = 'sb-backend-auth-token';
  var STORAGE_TABLES_KEY = 'groza_db_tables_v1';
  var STORAGE_TEXT_KEY = 'groza_text_files_v1';
  var IDB_NAME = 'groza_media_store_v1';
  var IDB_VERSION = 1;
  var DEMO_UUID = 'demo-groza-001';
  var DEMO_VIDEO_KEY = DEMO_UUID + '/demo-video.mp4';
  var DEMO_CDN_URL = '/cdn-media/Captioned%20Languages/One%20Standard/English.mp4';

  var GUEST_USER = {
    id: '00000000-0000-0000-0000-000000000001',
    aud: 'authenticated',
    role: 'authenticated',
    email: 'guest@groza.io',
    email_confirmed_at: '2026-01-01T00:00:00.000Z',
    phone: '',
    confirmed_at: '2026-01-01T00:00:00.000Z',
    last_sign_in_at: new Date().toISOString(),
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: new Date().toISOString(),
    app_metadata: {
      provider: 'email',
      providers: ['email'],
      account_status: 'active',
    },
    user_metadata: {
      full_name: 'Groza Creator',
      name: 'Groza Creator',
      displayName: 'Groza Creator',
      email: 'guest@groza.io',
      email_verified: true,
      storage_provider: 'R2',
      currency: 'USD',
      country: 'US',
    },
  };

  function toBase64Url(str) {
    return btoa(unescape(encodeURIComponent(str)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  function createGuestJwt(user) {
    var header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    var payload = toBase64Url(
      JSON.stringify({
        sub: user.id,
        email: user.email,
        role: 'authenticated',
        aud: 'authenticated',
        iat: Math.floor(Date.now() / 1000),
        exp: 4102444800,
      })
    );
    return header + '.' + payload + '.groza-local-sig';
  }

  function createSession(email, fullName) {
    var user = Object.assign({}, GUEST_USER, {
      email: email || GUEST_USER.email,
      last_sign_in_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      user_metadata: Object.assign({}, GUEST_USER.user_metadata, {
        email: email || GUEST_USER.email,
        full_name: fullName || GUEST_USER.user_metadata.full_name,
        name: fullName || GUEST_USER.user_metadata.name,
        displayName: fullName || GUEST_USER.user_metadata.displayName,
      }),
    });
    var jwt = createGuestJwt(user);
    return {
      access_token: jwt,
      token_type: 'bearer',
      expires_in: 315360000,
      expires_at: 4102444800,
      refresh_token: 'groza-guest-refresh-token',
      user: user,
    };
  }

  function isSigninPreviewMode() {
    var p = window.location.pathname.replace(/\/$/, '');
    var q = window.location.search;
    return /\/(signin|signup)$/.test(p) && /[?&](login|preview)=(1|signin)\b/i.test(q);
  }

  var previewSignin = isSigninPreviewMode();

  function getActiveSession() {
    try {
      var raw = localStorage.getItem(STORAGE_AUTH_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.access_token && parsed.user) return parsed;
      }
    } catch (_) {}
    return null;
  }

  function seedGuestSession() {
    var session = createSession();
    try {
      localStorage.setItem(STORAGE_AUTH_KEY, JSON.stringify(session));
    } catch (_) {}
    return session;
  }

  if (previewSignin) {
    try {
      localStorage.removeItem(STORAGE_AUTH_KEY);
    } catch (_) {}
  } else if (!getActiveSession()) {
    seedGuestSession();
  }

  // Intercept OAuth/Sign-in buttons only when user explicitly opens ?login=1 / ?preview=signin
  if (previewSignin) {
    document.addEventListener(
      'click',
      function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
        if (!btn) return;
        var label = (btn.textContent || '').toLowerCase();
        if (label.indexOf('google') !== -1 || label.indexOf('apple') !== -1) {
          ev.preventDefault();
          ev.stopPropagation();
          seedGuestSession();
          window.location.href = '/app';
        }
      },
      true
    );
  }

  // ---------------------------------------------------------------------------
  // Caption & Page Builders (matches Groza transcription.json & pages.json)
  // ---------------------------------------------------------------------------
  function buildCaptionsAndPages(rawWords) {
    var words = (rawWords || [])
      .map(function (w) {
        var text = String(w.text || '').trim();
        var start = Number(w.start || 0);
        var end = Math.max(start + 0.05, Number(w.end || start + 0.3));
        return text ? { type: 'word', text: text, start: start, end: end } : null;
      })
      .filter(Boolean);

    if (!words.length) {
      words = [
        { type: 'word', text: 'Welcome', start: 0.1, end: 0.55 },
        { type: 'word', text: 'to', start: 0.56, end: 0.72 },
        { type: 'word', text: 'Groza', start: 0.74, end: 1.25 },
        { type: 'word', text: 'captions.', start: 1.28, end: 1.9 },
      ];
    }

    var captionPages = [];
    var bucket = [];
    var MAX_WORDS = 4;
    var MAX_CHARS = 28;

    function flushBucket() {
      if (!bucket.length) return;
      var tokens = [];
      for (var i = 0; i < bucket.length; i++) {
        var item = bucket[i];
        var fromMs = Math.round(item.word.start * 1000);
        var toMs = Math.round(item.word.end * 1000);
        tokens.push({
          id: item.index,
          text: item.word.text,
          fromMs: fromMs,
          toMs: toMs,
        });
        if (i < bucket.length - 1) {
          tokens.push({ id: -1, text: ' ', fromMs: toMs, toMs: toMs });
        }
      }
      captionPages.push({
        text: tokens
          .map(function (t) {
            return t.text;
          })
          .join(''),
        startMs: tokens[0].fromMs,
        tokens: tokens,
      });
      bucket = [];
    }

    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      var prev = bucket.length ? bucket[bucket.length - 1].word : null;
      var currentChars = bucket.reduce(function (sum, b) {
        return sum + b.word.text.length + 1;
      }, 0);
      var hasPause = prev && w.start - prev.end > 0.65;
      var endsSentence = prev && /[.!?]$/.test(prev.text);

      if (
        bucket.length > 0 &&
        (bucket.length >= MAX_WORDS || currentChars + w.text.length > MAX_CHARS || hasPause || endsSentence)
      ) {
        flushBucket();
      }
      bucket.push({ index: i, word: w });
    }
    flushBucket();

    return {
      transcription: { words: words },
      pages: {
        captionPages: captionPages,
        structuredCaptionPages: captionPages,
        subjectBehindRanges: [],
      },
    };
  }

  var DEMO_SAMPLE_WORDS = [
    { text: 'Welcome', start: 0.2, end: 0.65 },
    { text: 'to', start: 0.66, end: 0.85 },
    { text: 'Groza,', start: 0.86, end: 1.38 },
    { text: 'the', start: 1.5, end: 1.68 },
    { text: 'fastest', start: 1.7, end: 2.2 },
    { text: 'way', start: 2.22, end: 2.55 },
    { text: 'to', start: 2.56, end: 2.75 },
    { text: 'create', start: 2.76, end: 3.2 },
    { text: 'studio', start: 3.22, end: 3.72 },
    { text: 'captions.', start: 3.74, end: 4.45 },
    { text: 'Edit', start: 4.75, end: 5.1 },
    { text: 'every', start: 5.12, end: 5.5 },
    { text: 'word,', start: 5.52, end: 5.95 },
    { text: 'customize', start: 6.1, end: 6.75 },
    { text: 'your', start: 6.76, end: 7.05 },
    { text: 'templates,', start: 7.06, end: 7.75 },
    { text: 'and', start: 7.9, end: 8.15 },
    { text: 'export', start: 8.16, end: 8.7 },
    { text: 'right', start: 8.72, end: 9.05 },
    { text: 'from', start: 9.06, end: 9.35 },
    { text: 'your', start: 9.36, end: 9.65 },
    { text: 'browser.', start: 9.66, end: 10.45 },
  ];

  // ---------------------------------------------------------------------------
  // Local Storage Tables + Text Files + IndexedDB Blobs
  // ---------------------------------------------------------------------------
  function defaultTables() {
    var demoRow = {
      id: 1,
      uuid: DEMO_UUID,
      uid: GUEST_USER.id,
      title: 'Groza Demo Video',
      file_type: 'video',
      video_key: DEMO_VIDEO_KEY,
      compressed_video_key: null,
      thumbnail_key: null,
      audio_key: null,
      cleaned_audio_key: null,
      transcription_key: DEMO_UUID + '/transcription.json',
      status: 'COMPLETED',
      language: 'en',
      language_script: 'latin',
      language_translation: null,
      secondary_language_script: null,
      secondary_language_translation: null,
      should_clean_audio: false,
      enable_emojis: true,
      storage_provider: 'R2',
      stream_video_id: null,
      stream_status: null,
      transcribe_on: 'browser',
      metadata: { width: 1080, height: 1920, duration: 12, fps: 30 },
      render_settings: { memory_assigned: { memory_720p: 4096, memory_1080p: 4096, memory_4k: 4096 } },
      created_at: '2026-11-30T10:00:00.000Z',
      updated_at: '2026-11-30T10:00:00.000Z',
      deleted_at: null,
    };

    return {
      profiles: [
        {
          user_id: GUEST_USER.id,
          onboarding_skipped: true,
          role: 'creator',
          discovery_source: 'web',
          full_name: 'Groza Creator',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      projects: [demoRow],
      projects_data: [],
      presets: [],
      custom_fonts: [],
      media_assets: [],
      media_folders: [],
      render_jobs: [],
      audio_clean_jobs: [],
      masking_jobs: [],
      plugin_licenses: [],
      plugin_releases: [],
      kalakar_academy: [],
      payout_methods: [],
      motion_graphics_credits: [],
    };
  }

  function loadTables() {
    var base = defaultTables();
    try {
      var raw = localStorage.getItem(STORAGE_TABLES_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        for (var k in parsed) {
          if (Object.prototype.hasOwnProperty.call(parsed, k)) base[k] = parsed[k];
        }
      }
    } catch (_) {}
    return base;
  }

  function saveTables(tables) {
    try {
      localStorage.setItem(STORAGE_TABLES_KEY, JSON.stringify(tables));
    } catch (_) {}
  }

  function loadTextFiles() {
    var map = {};
    try {
      var raw = localStorage.getItem(STORAGE_TEXT_KEY);
      if (raw) map = JSON.parse(raw) || {};
    } catch (_) {}
    if (!map[DEMO_UUID + '/transcription.json']) {
      var demoBuilt = buildCaptionsAndPages(DEMO_SAMPLE_WORDS);
      map[DEMO_UUID + '/transcription.json'] = demoBuilt.transcription;
      map[DEMO_UUID + '/pages.json'] = demoBuilt.pages;
      saveTextFiles(map);
    }
    return map;
  }

  function saveTextFiles(map) {
    try {
      localStorage.setItem(STORAGE_TEXT_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  var tables = loadTables();
  saveTables(tables);
  var textFiles = loadTextFiles();

  // In-memory cache of blob: URLs so jB() resolves synchronously
  window.__grozaBlobUrls = window.__grozaBlobUrls || {};
  window.__grozaResolveMediaUrl = function (key) {
    if (!key) return '';
    var cleanKey = String(key).replace(/^\/+/, '');
    if (cleanKey === DEMO_VIDEO_KEY) return DEMO_CDN_URL;
    if (window.__grozaBlobUrls[cleanKey]) return window.__grozaBlobUrls[cleanKey];
    if (/\.(json|srt|txt|vtt)$/i.test(cleanKey)) {
      return 'https://cdn.kalakario.com/' + cleanKey;
    }
    return '/groza-api/storage/' + cleanKey;
  };

  // IndexedDB wrapper for binary video/audio blobs
  var idbPromise = null;
  function openIdb() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise(function (resolve) {
      if (typeof indexedDB === 'undefined') return resolve(null);
      try {
        var req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = function (e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains('blobs')) {
            db.createObjectStore('blobs');
          }
        };
        req.onsuccess = function (e) {
          var db = e.target.result;
          // Hydrate all stored blobs into object URLs on boot
          try {
            var tx = db.transaction('blobs', 'readonly');
            var store = tx.objectStore('blobs');
            var cursorReq = store.openCursor();
            cursorReq.onsuccess = function (ev) {
              var cursor = ev.target.result;
              if (cursor) {
                var k = String(cursor.key);
                if (!window.__grozaBlobUrls[k] && cursor.value instanceof Blob) {
                  window.__grozaBlobUrls[k] = URL.createObjectURL(cursor.value);
                }
                cursor.continue();
              } else {
                resolve(db);
              }
            };
            cursorReq.onerror = function () {
              resolve(db);
            };
          } catch (_) {
            resolve(db);
          }
        };
        req.onerror = function () {
          resolve(null);
        };
      } catch (_) {
        resolve(null);
      }
    });
    return idbPromise;
  }

  async function idbPutBlob(key, blob) {
    var cleanKey = String(key).replace(/^\/+/, '');
    window.__grozaBlobUrls[cleanKey] = URL.createObjectURL(blob);
    var db = await openIdb();
    if (!db) return;
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction('blobs', 'readwrite');
        tx.objectStore('blobs').put(blob, cleanKey);
        tx.oncomplete = function () {
          resolve();
        };
        tx.onerror = function () {
          resolve();
        };
      } catch (_) {
        resolve();
      }
    });
  }

  async function idbGetBlob(key) {
    var cleanKey = String(key).replace(/^\/+/, '');
    var db = await openIdb();
    if (!db) return null;
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction('blobs', 'readonly');
        var req = tx.objectStore('blobs').get(cleanKey);
        req.onsuccess = function () {
          resolve(req.result || null);
        };
        req.onerror = function () {
          resolve(null);
        };
      } catch (_) {
        resolve(null);
      }
    });
  }

  // Start hydrating IndexedDB immediately
  var readyPromise = openIdb();

  // Best-effort server sync on localhost
  var nativeFetch = window.fetch.bind(window);
  function syncServerJson(path, payload) {
    try {
      nativeFetch('/groza-api/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(function () {});
    } catch (_) {}
  }

  // Multipart chunk staging
  var multipartUploads = {};
  var pendingTranscriptions = {};

  // ---------------------------------------------------------------------------
  // Mock Realtime WebSocket for Supabase Channels
  // ---------------------------------------------------------------------------
  var realtimeListeners = [];
  var NativeWebSocket = window.WebSocket;
  window.WebSocket = function (url, protocols) {
    var u = String(url || '');
    if (u.indexOf('kalakar') === -1) {
      return protocols ? new NativeWebSocket(url, protocols) : new NativeWebSocket(url);
    }
    var listeners = {};
    var fake = {
      url: u,
      readyState: 0,
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
      addEventListener: function (type, fn) {
        listeners[type] = listeners[type] || [];
        listeners[type].push(fn);
      },
      removeEventListener: function (type, fn) {
        if (!listeners[type]) return;
        listeners[type] = listeners[type].filter(function (f) {
          return f !== fn;
        });
      },
      dispatch: function (type, ev) {
        var handler = fake['on' + type];
        if (typeof handler === 'function') handler(ev);
        (listeners[type] || []).forEach(function (fn) {
          try {
            fn(ev);
          } catch (_) {}
        });
      },
      send: function (raw) {
        try {
          var msg = JSON.parse(raw);
          if (msg && msg.event === 'phx_join') {
            fake._topic = msg.topic;
          }
          if (msg && (msg.event === 'heartbeat' || msg.event === 'phx_join')) {
            setTimeout(function () {
              fake.dispatch('message', {
                data: JSON.stringify({
                  topic: msg.topic,
                  event: 'phx_reply',
                  payload: { status: 'ok', response: {} },
                  ref: msg.ref,
                }),
              });
            }, 10);
          }
        } catch (_) {}
      },
      close: function () {
        fake.readyState = 3;
        realtimeListeners = realtimeListeners.filter(function (item) {
          return item !== fake;
        });
        fake.dispatch('close', { code: 1000, reason: 'closed' });
      },
    };
    realtimeListeners.push(fake);
    setTimeout(function () {
      fake.readyState = 1;
      fake.dispatch('open', {});
    }, 10);
    return fake;
  };
  window.WebSocket.prototype = NativeWebSocket ? NativeWebSocket.prototype : {};
  window.WebSocket.CONNECTING = 0;
  window.WebSocket.OPEN = 1;
  window.WebSocket.CLOSING = 2;
  window.WebSocket.CLOSED = 3;

  function emitRealtimeUpdate(table, newRow, oldRow) {
    realtimeListeners.forEach(function (ws) {
      if (ws.readyState !== 1) return;
      ws.dispatch('message', {
        data: JSON.stringify({
          topic: ws._topic || 'realtime:public:' + table,
          event: 'postgres_changes',
          payload: {
            data: {
              schema: 'public',
              table: table,
              type: 'UPDATE',
              record: newRow,
              old_record: oldRow || newRow,
              columns: [],
            },
          },
          ref: null,
        }),
      });
    });
  }

  // ---------------------------------------------------------------------------
  // PostgREST Query Helpers
  // ---------------------------------------------------------------------------
  function matchFilters(rows, searchParams) {
    return rows.filter(function (row) {
      var entries = Array.from(searchParams.entries());
      for (var i = 0; i < entries.length; i++) {
        var key = entries[i][0];
        var expr = entries[i][1];
        if (
          key === 'select' ||
          key === 'order' ||
          key === 'limit' ||
          key === 'offset' ||
          key === 'on_conflict' ||
          key === 'or' ||
          key === 'and'
        ) {
          continue;
        }
        var val = row[key];
        if (expr.indexOf('eq.') === 0) {
          if (String(val) !== expr.slice(3)) return false;
        } else if (expr.indexOf('neq.') === 0) {
          if (String(val) === expr.slice(4)) return false;
        } else if (expr === 'is.null') {
          if (val !== null && val !== undefined) return false;
        } else if (expr === 'not.is.null') {
          if (val === null || val === undefined) return false;
        } else if (expr.indexOf('ilike.') === 0) {
          var needle = expr.slice(6).replace(/%/g, '').toLowerCase();
          if (String(val || '').toLowerCase().indexOf(needle) === -1) return false;
        } else if (expr.indexOf('like.') === 0) {
          var needle2 = expr.slice(5).replace(/%/g, '');
          if (String(val || '').indexOf(needle2) === -1) return false;
        } else if (expr.indexOf('in.(') === 0 && expr.endsWith(')')) {
          var allowed = expr
            .slice(4, -1)
            .split(',')
            .map(function (x) {
              return x.replace(/^"|"$/g, '').trim();
            });
          if (allowed.indexOf(String(val)) === -1) return false;
        }
      }
      return true;
    });
  }

  function applyOrderAndRange(rows, searchParams, headers) {
    var list = rows.slice();
    var order = searchParams.get('order');
    if (order) {
      var parts = order.split(',')[0].split('.');
      var field = parts[0];
      var desc = parts[1] === 'desc';
      list.sort(function (a, b) {
        var av = a[field] == null ? '' : a[field];
        var bv = b[field] == null ? '' : b[field];
        if (av < bv) return desc ? 1 : -1;
        if (av > bv) return desc ? -1 : 1;
        return 0;
      });
    }

    var total = list.length;
    var offset = Number(searchParams.get('offset') || 0);
    var limit = searchParams.has('limit') ? Number(searchParams.get('limit')) : null;
    var rangeHeader = headers['range'] || headers['Range'];
    if (rangeHeader && /^(\d+)-(\d+)$/.test(rangeHeader)) {
      var m = rangeHeader.match(/^(\d+)-(\d+)$/);
      offset = Number(m[1]);
      limit = Number(m[2]) - offset + 1;
    }
    if (limit !== null && !isNaN(limit)) {
      list = list.slice(offset, offset + limit);
    } else if (offset > 0) {
      list = list.slice(offset);
    }
    return { rows: list, total: total, offset: offset };
  }

  function jsonResult(status, data, extraHeaders) {
    return {
      status: status,
      headers: Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {}),
      body: JSON.stringify(data),
    };
  }

  function ensureJsonBody(body) {
    if (!body) return {};
    if (typeof body === 'string') {
      try {
        return JSON.parse(body);
      } catch (_) {
        return {};
      }
    }
    if (typeof body === 'object' && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) {
      return body;
    }
    return {};
  }

  function nextId(arr) {
    return (
      arr.reduce(function (m, r) {
        return Math.max(m, Number(r.id) || 0);
      }, 0) + 1
    );
  }

  function effectivePlanPayload() {
    return {
      is_org_context: false,
      is_org_member: false,
      is_org_owner: false,
      paid_subscription: {
        id: 1,
        uuid: 'sub-groza-creator',
        payment_provider: 'stripe',
      },
      subscription: {
        uuid: 'sub-groza-creator',
        plan_id: 3,
        payment_provider: 'stripe',
        external_sub_id: 'sub_groza_local',
        ended_at: null,
        period_end: '2099-01-01T00:00:00.000Z',
        cancel_at: null,
        billing_interval: 'month',
        plans: {
          code: 'creator',
          name: 'Creator',
          upload_quota_seconds: 36000,
          storage_quota_bytes: 53687091200,
          max_video_duration_seconds: 1800,
          max_translation_seconds: 36000,
          max_mask_seconds: 3600,
          audio_clean_credits: 100,
          permissions: {
            rendering: true,
            alphaChannelRendering: true,
            srt: true,
            greenScreenRendering: true,
            allowAudioCleaning: true,
            audioUpload: true,
          },
        },
      },
      usage: {
        upload_seconds_used: 15,
        storage_bytes_used: 1048576,
        translation_seconds_used: 0,
        mask_seconds_used: 0,
        audio_clean_credits_used: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      credits: [
        { feature: 'transcription_sec', balance: 36000 },
        { feature: 'translation_sec', balance: 36000 },
        { feature: 'mask', balance: 3600 },
      ],
      motion_graphics_credits: 100,
    };
  }

  // ---------------------------------------------------------------------------
  // Unified Request Router for Intercepted Hosts
  // ---------------------------------------------------------------------------
  var INTERCEPTED_HOSTS = {
    'backend.kalakar.io': true,
    'api.kalakar.io': true,
    'cdn.kalakario.com': true,
    'bunny-cdn.kalakar.io': true,
    'video-stream.kalakar.io': true,
    'data.kalakario.com': true,
    'us.i.posthog.com': true,
    'o4509111247896576.ingest.us.sentry.io': true,
  };

  function shouldIntercept(urlStr) {
    try {
      var u = new URL(urlStr, window.location.origin);
      return !!INTERCEPTED_HOSTS[u.hostname];
    } catch (_) {
      return false;
    }
  }

  async function handleRequest(method, urlStr, headers, rawBody) {
    await readyPromise;

    var u = new URL(urlStr, window.location.origin);
    var host = u.hostname;
    var path = u.pathname;
    var normalizedHeaders = {};
    for (var k in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, k)) {
        normalizedHeaders[k.toLowerCase()] = headers[k];
      }
    }

    // 1. Analytics / Sentry / PostHog
    if (host === 'data.kalakario.com' || host === 'us.i.posthog.com' || host === 'o4509111247896576.ingest.us.sentry.io') {
      if (path.indexOf('/flags') !== -1 || path.indexOf('/decide') !== -1) {
        var whisperPayload = JSON.stringify({ model: 'tiny', maxDurationSeconds: 1800 });
        return jsonResult(200, {
          flags: {
            'whisper-english': {
              enabled: true,
              variant: 'whisper',
              metadata: { payload: whisperPayload },
            },
            'enable-client-side-rendering': { enabled: true },
            'enable-motion-graphics': { enabled: true },
            'enable-multiple-templates': { enabled: true },
            'enable-desktop-local-rendering': { enabled: false },
            'enable-supabase-edge-function-file-uploads': { enabled: false },
            'enable-s3-storage-option': { enabled: false },
            'csr-constant-quality': { enabled: true },
            'csr-limited-range-color': { enabled: false },
          },
          featureFlags: {
            'whisper-english': 'whisper',
            'enable-client-side-rendering': true,
            'enable-motion-graphics': true,
            'enable-multiple-templates': true,
            'enable-desktop-local-rendering': false,
            'enable-supabase-edge-function-file-uploads': false,
            'enable-s3-storage-option': false,
            'csr-constant-quality': true,
            'csr-limited-range-color': false,
          },
          featureFlagPayloads: {
            'whisper-english': whisperPayload,
          },
          errorsWhileComputingFlags: false,
        });
      }
      return jsonResult(200, { status: 1 });
    }

    // 2. CDN Storage reads (transcription.json, pages.json, or uploaded blobs)
    if (host === 'cdn.kalakario.com' || host === 'bunny-cdn.kalakar.io') {
      var key = decodeURIComponent(path.replace(/^\/+/, ''));
      if (key === DEMO_VIDEO_KEY) {
        var resp = await nativeFetch(DEMO_CDN_URL);
        var buf = await resp.arrayBuffer();
        return {
          status: resp.status,
          headers: { 'Content-Type': 'video/mp4' },
          body: buf,
        };
      }
      if (textFiles[key]) {
        return jsonResult(200, textFiles[key]);
      }
      var blob = await idbGetBlob(key);
      if (blob) {
        var ab = await blob.arrayBuffer();
        return {
          status: 200,
          headers: { 'Content-Type': blob.type || 'application/octet-stream' },
          body: ab,
        };
      }
      return jsonResult(404, { error: 'Object not found', key: key });
    }

    // 3. Supabase Auth (/auth/v1/*)
    if (host === 'backend.kalakar.io' && path.indexOf('/auth/v1/') === 0) {
      if (path === '/auth/v1/user') {
        var cur = getActiveSession();
        if (!cur && previewSignin) {
          return jsonResult(401, { error: 'not_authenticated', message: 'Not authenticated' });
        }
        var sess = cur || seedGuestSession();
        if (method === 'PUT') {
          var body = ensureJsonBody(rawBody);
          if (body.data) {
            sess.user.user_metadata = Object.assign({}, sess.user.user_metadata, body.data);
            localStorage.setItem(STORAGE_AUTH_KEY, JSON.stringify(sess));
          }
        }
        return jsonResult(200, sess.user);
      }
      if (path === '/auth/v1/token' || path === '/auth/v1/signup' || path === '/auth/v1/otp') {
        var payload = ensureJsonBody(rawBody);
        var created = createSession(payload.email || 'guest@groza.io', payload.data && payload.data.full_name);
        localStorage.setItem(STORAGE_AUTH_KEY, JSON.stringify(created));
        previewSignin = false;
        return jsonResult(200, created);
      }
      if (path === '/auth/v1/logout') {
        localStorage.removeItem(STORAGE_AUTH_KEY);
        return jsonResult(204, '');
      }
      return jsonResult(200, { ok: true });
    }

    // 4. Supabase RPC (/rest/v1/rpc/*)
    if (host === 'backend.kalakar.io' && path.indexOf('/rest/v1/rpc/') === 0) {
      var fn = path.replace('/rest/v1/rpc/', '');
      if (fn === 'get_effective_plan_data') {
        return jsonResult(200, effectivePlanPayload());
      }
      return jsonResult(200, { ok: true });
    }

    // 5. Supabase PostgREST Tables (/rest/v1/<table>)
    if (host === 'backend.kalakar.io' && path.indexOf('/rest/v1/') === 0) {
      var tableName = path.replace('/rest/v1/', '').split('/')[0];
      if (!tables[tableName]) tables[tableName] = [];
      var rows = tables[tableName];
      var accept = normalizedHeaders['accept'] || '';
      var prefer = normalizedHeaders['prefer'] || '';
      var wantsSingle = accept.indexOf('application/vnd.pgrst.object+json') !== -1;

      if (method === 'GET' || method === 'HEAD') {
        var filtered = matchFilters(rows, u.searchParams);
        var paged = applyOrderAndRange(filtered, u.searchParams, normalizedHeaders);
        if (wantsSingle) {
          if (paged.rows.length === 0) {
            return jsonResult(406, {
              code: 'PGRST116',
              details: 'The result contains 0 rows',
              hint: null,
              message: 'JSON object requested, multiple (or no) rows returned',
            });
          }
          return jsonResult(200, paged.rows[0]);
        }
        var rangeStr =
          paged.rows.length > 0
            ? paged.offset + '-' + (paged.offset + paged.rows.length - 1) + '/' + paged.total
            : '*/0';
        return jsonResult(200, paged.rows, { 'Content-Range': rangeStr });
      }

      if (method === 'POST') {
        var bodyData = ensureJsonBody(rawBody);
        var items = Array.isArray(bodyData) ? bodyData : [bodyData];
        var onConflict = u.searchParams.get('on_conflict');
        var isUpsert = !!onConflict || prefer.indexOf('resolution=merge-duplicates') !== -1;
        var inserted = [];

        items.forEach(function (item) {
          var copy = Object.assign({}, item);
          if (tableName === 'projects') {
            if (!copy.id) copy.id = nextId(rows);
            if (!copy.created_at) copy.created_at = new Date().toISOString();
            copy.updated_at = new Date().toISOString();
            if (copy.deleted_at === undefined) copy.deleted_at = null;
            if (pendingTranscriptions[copy.uuid]) {
              copy.status = 'COMPLETED';
              copy.transcription_key = pendingTranscriptions[copy.uuid];
            } else if (copy.status === 'PENDING') {
              // Do not replace real uploads with fake demo text if browser Whisper didn't run
              copy.status = 'FAILED';
            }
          }

          if (isUpsert && onConflict) {
            var conflictKeys = onConflict.split(',');
            var existingIdx = rows.findIndex(function (r) {
              return conflictKeys.every(function (ck) {
                return String(r[ck]) === String(copy[ck]);
              });
            });
            if (existingIdx !== -1) {
              rows[existingIdx] = Object.assign({}, rows[existingIdx], copy, {
                updated_at: new Date().toISOString(),
              });
              inserted.push(rows[existingIdx]);
              return;
            }
          }
          if (!copy.id && tableName !== 'projects_data') copy.id = nextId(rows);
          rows.push(copy);
          inserted.push(copy);
        });

        saveTables(tables);
        syncServerJson('db/' + tableName, rows);

        if (wantsSingle) return jsonResult(201, inserted[0]);
        return jsonResult(201, Array.isArray(bodyData) ? inserted : inserted[0]);
      }

      if (method === 'PATCH') {
        var patchData = ensureJsonBody(rawBody);
        var updated = [];
        var matches = matchFilters(rows, u.searchParams);
        var matchSet = new Set(matches);
        for (var rIdx = 0; rIdx < rows.length; rIdx++) {
          if (matchSet.has(rows[rIdx])) {
            rows[rIdx] = Object.assign({}, rows[rIdx], patchData, {
              updated_at: new Date().toISOString(),
            });
            updated.push(rows[rIdx]);
          }
        }
        saveTables(tables);
        syncServerJson('db/' + tableName, rows);
        if (wantsSingle) return jsonResult(200, updated[0] || {});
        return jsonResult(200, updated);
      }

      if (method === 'DELETE') {
        var toRemove = new Set(matchFilters(rows, u.searchParams));
        tables[tableName] = rows.filter(function (r) {
          return !toRemove.has(r);
        });
        saveTables(tables);
        syncServerJson('db/' + tableName, tables[tableName]);
        return jsonResult(200, []);
      }
    }

    // 6. API v1 Endpoints (api.kalakar.io/api/v1/*)
    if (host === 'api.kalakar.io') {
      if (path === '/api/v1/files/multipart/initialize') {
        var initBody = ensureJsonBody(rawBody);
        var uploadId = 'up-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        var totalParts = Math.max(1, Number(initBody.totalParts || 1));
        multipartUploads[uploadId] = {
          key: initBody.key,
          contentType: initBody.contentType || 'video/mp4',
          parts: {},
        };
        var presignedUrls = [];
        for (var pn = 1; pn <= totalParts; pn++) {
          presignedUrls.push({
            partNumber: pn,
            url:
              'https://api.kalakar.io/api/v1/files/multipart/part?uploadId=' +
              encodeURIComponent(uploadId) +
              '&partNumber=' +
              pn,
          });
        }
        return jsonResult(200, { uploadId: uploadId, presignedUrls: presignedUrls });
      }

      if (path === '/api/v1/files/multipart/part' && method === 'PUT') {
        var uId = u.searchParams.get('uploadId');
        var partNum = Number(u.searchParams.get('partNumber') || 1);
        var blobPart = rawBody instanceof Blob ? rawBody : new Blob([rawBody || '']);
        if (multipartUploads[uId]) {
          multipartUploads[uId].parts[partNum] = blobPart;
        }
        var etag = '"groza-part-' + partNum + '-' + blobPart.size + '"';
        return {
          status: 200,
          headers: { ETag: etag, 'Content-Type': 'application/json' },
          body: JSON.stringify({ etag: etag }),
        };
      }

      if (path === '/api/v1/files/multipart/complete') {
        var compBody = ensureJsonBody(rawBody);
        var sessionUpload = multipartUploads[compBody.uploadId];
        var parts = (compBody.parts || []).slice().sort(function (a, b) {
          return a.PartNumber - b.PartNumber;
        });
        var blobList = [];
        if (sessionUpload) {
          parts.forEach(function (p) {
            if (sessionUpload.parts[p.PartNumber]) blobList.push(sessionUpload.parts[p.PartNumber]);
          });
          var finalBlob = new Blob(blobList, { type: sessionUpload.contentType || 'video/mp4' });
          await idbPutBlob(compBody.key, finalBlob);
          delete multipartUploads[compBody.uploadId];
        }
        return jsonResult(200, { ok: true, key: compBody.key });
      }

      if (path === '/api/v1/files/multipart/abort') {
        var abortBody = ensureJsonBody(rawBody);
        delete multipartUploads[abortBody.uploadId];
        return jsonResult(200, { ok: true });
      }

      if (path === '/api/v1/files/upload') {
        if (rawBody instanceof FormData) {
          var f = rawBody.get('file');
          var fKey = String(rawBody.get('key') || 'uploads/file-' + Date.now());
          if (f instanceof Blob) {
            await idbPutBlob(fKey, f);
          }
          return jsonResult(200, { ok: true, key: fKey, path: fKey });
        }
        return jsonResult(200, { ok: true });
      }

      if (path === '/api/v1/files/presigned-url/upload' || path === '/api/v1/files/presigned-url/download') {
        var pBody = ensureJsonBody(rawBody);
        return jsonResult(200, { url: window.__grozaResolveMediaUrl(pBody.key) });
      }

      var localTrMatch = path.match(/^\/api\/v1\/local-transcriptions\/([^/]+)$/);
      if (localTrMatch && method === 'PUT') {
        var uuid = decodeURIComponent(localTrMatch[1]);
        var trBody = ensureJsonBody(rawBody);
        var built = buildCaptionsAndPages(trBody.words || []);
        var tKey2 = uuid + '/transcription.json';
        var pKey2 = uuid + '/pages.json';
        textFiles[tKey2] = built.transcription;
        textFiles[pKey2] = built.pages;
        saveTextFiles(textFiles);
        pendingTranscriptions[uuid] = tKey2;

        var existingProj = tables.projects.find(function (p) {
          return p.uuid === uuid;
        });
        if (existingProj) {
          var oldCopy = Object.assign({}, existingProj);
          existingProj.status = 'COMPLETED';
          existingProj.transcription_key = tKey2;
          existingProj.updated_at = new Date().toISOString();
          saveTables(tables);
          emitRealtimeUpdate('projects', existingProj, oldCopy);
        }

        syncServerJson('transcriptions/' + encodeURIComponent(uuid), built);
        return jsonResult(200, { ok: true, transcription_key: tKey2, pages_key: pKey2 });
      }

      if (path === '/api/v1/user/country-currency') {
        return jsonResult(200, { country: 'US', currency: 'USD' });
      }

      if (path === '/api/v1/aura') {
        return jsonResult(200, {
          currentStreak: 3,
          longestStreak: 7,
          freezesAvailable: 2,
          totalActiveDays: 14,
          tier: 'Spark',
          xp: 450,
          history: [],
          referralCode: 'GROZA',
        });
      }

      if (path === '/api/v1/orgs/mine') {
        return jsonResult(200, { orgs: [], currentOrgUuid: null });
      }

      if (path === '/api/v1/orgs/teams') {
        return jsonResult(200, { teams: [] });
      }

      if (path === '/api/v1/billing/history') {
        return jsonResult(200, { invoices: [], payments: [] });
      }

      if (path === '/api/v1/billing/payment-methods') {
        return jsonResult(200, { paymentMethods: [] });
      }

      if (
        path === '/api/v1/billing/scheduled-change' ||
        path === '/api/v1/billing/custom-plan' ||
        path === '/api/v1/billing/outstanding-invoice'
      ) {
        return jsonResult(200, null);
      }

      if (path === '/api/v1/aura/video') {
        return jsonResult(200, { url: null });
      }

      if (path === '/api/v1/affiliate/payouts') {
        return jsonResult(200, { payouts: [] });
      }

      if (path === '/api/v1/affiliate/referrals') {
        return jsonResult(200, { referrals: [], total: 0 });
      }

      if (path === '/api/v1/renders') {
        return jsonResult(200, { id: 'render-' + Date.now(), renderId: 'render-' + Date.now(), status: 'COMPLETED' });
      }

      if (path === '/api/v1/renders/progress') {
        return jsonResult(200, { progress: 100, status: 'COMPLETED' });
      }

      if (path === '/api/v1/affiliate/me') {
        return jsonResult(200, { enrolled: false, code: 'GROZA', referrals: 0, earnings: 0 });
      }

      if (path === '/api/v1/desktop/release') {
        return jsonResult(200, { version: '2.0.0', notes: 'Groza Desktop' });
      }

      return jsonResult(200, { ok: true });
    }

    return jsonResult(200, { ok: true });
  }

  // ---------------------------------------------------------------------------
  // Patch window.fetch
  // ---------------------------------------------------------------------------
  window.fetch = async function (input, init) {
    var urlStr = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
    if (!shouldIntercept(urlStr)) {
      return nativeFetch(input, init);
    }

    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var headers = {};
    if (input && input.headers && typeof input.headers.forEach === 'function') {
      input.headers.forEach(function (v, k) {
        headers[k] = v;
      });
    }
    if (init && init.headers) {
      if (typeof init.headers.forEach === 'function') {
        init.headers.forEach(function (v, k) {
          headers[k] = v;
        });
      } else {
        for (var k in init.headers) {
          if (Object.prototype.hasOwnProperty.call(init.headers, k)) {
            headers[k] = init.headers[k];
          }
        }
      }
    }

    var body = init && init.body !== undefined ? init.body : undefined;
    if (body === undefined && input && typeof input.clone === 'function' && method !== 'GET' && method !== 'HEAD') {
      try {
        body = await input.clone().text();
      } catch (_) {}
    }

    var res = await handleRequest(method, urlStr, headers, body);
    if (res.status === 204) {
      return new Response(null, { status: 204, headers: res.headers });
    }
    return new Response(res.body, { status: res.status, headers: res.headers });
  };

  // ---------------------------------------------------------------------------
  // Patch XMLHttpRequest (used by Axios for multipart uploads & local API calls)
  // ---------------------------------------------------------------------------
  var NativeXHR = window.XMLHttpRequest;
  window.XMLHttpRequest = function () {
    var real = new NativeXHR();
    var state = {
      intercepted: false,
      method: 'GET',
      url: '',
      headers: {},
      responseHeaders: {},
      readyState: 0,
      status: 0,
      statusText: '',
      responseText: '',
      response: null,
      responseType: '',
      listeners: {},
      uploadListeners: {},
    };

    function fire(target, listenerMap, type, ev) {
      var fn = target['on' + type];
      if (typeof fn === 'function') {
        try {
          fn.call(target, ev);
        } catch (_) {}
      }
      (listenerMap[type] || []).forEach(function (cb) {
        try {
          cb.call(target, ev);
        } catch (_) {}
      });
    }

    var uploadProxy = {
      addEventListener: function (t, fn) {
        state.uploadListeners[t] = state.uploadListeners[t] || [];
        state.uploadListeners[t].push(fn);
      },
      removeEventListener: function (t, fn) {
        if (state.uploadListeners[t]) {
          state.uploadListeners[t] = state.uploadListeners[t].filter(function (f) {
            return f !== fn;
          });
        }
      },
    };

    var wrapper = {
      UNSENT: 0,
      OPENED: 1,
      HEADERS_RECEIVED: 2,
      LOADING: 3,
      DONE: 4,
      withCredentials: false,
      timeout: 0,
      upload: uploadProxy,
      get readyState() {
        return state.intercepted ? state.readyState : real.readyState;
      },
      get status() {
        return state.intercepted ? state.status : real.status;
      },
      get statusText() {
        return state.intercepted ? state.statusText : real.statusText;
      },
      get responseText() {
        return state.intercepted ? state.responseText : real.responseText;
      },
      get response() {
        return state.intercepted ? state.response : real.response;
      },
      get responseURL() {
        return state.intercepted ? state.url : real.responseURL;
      },
      get responseType() {
        return state.intercepted ? state.responseType : real.responseType;
      },
      set responseType(v) {
        state.responseType = v;
        if (!state.intercepted) real.responseType = v;
      },
      open: function (method, url, async, user, pass) {
        state.method = String(method || 'GET').toUpperCase();
        state.url = String(url || '');
        state.intercepted = shouldIntercept(state.url);
        if (!state.intercepted) {
          return real.open(method, url, async !== false, user, pass);
        }
        state.readyState = 1;
        fire(wrapper, state.listeners, 'readystatechange', new Event('readystatechange'));
      },
      setRequestHeader: function (k, v) {
        if (!state.intercepted) return real.setRequestHeader(k, v);
        state.headers[k] = v;
      },
      getResponseHeader: function (name) {
        if (!state.intercepted) return real.getResponseHeader(name);
        var lower = String(name || '').toLowerCase();
        for (var k in state.responseHeaders) {
          if (k.toLowerCase() === lower) return state.responseHeaders[k];
        }
        return null;
      },
      getAllResponseHeaders: function () {
        if (!state.intercepted) return real.getAllResponseHeaders();
        return Object.keys(state.responseHeaders)
          .map(function (k) {
            return k.toLowerCase() + ': ' + state.responseHeaders[k];
          })
          .join('\r\n');
      },
      overrideMimeType: function (m) {
        if (!state.intercepted) return real.overrideMimeType(m);
      },
      abort: function () {
        if (!state.intercepted) return real.abort();
        state.readyState = 0;
        fire(wrapper, state.listeners, 'abort', new ProgressEvent('abort'));
      },
      addEventListener: function (t, fn) {
        state.listeners[t] = state.listeners[t] || [];
        state.listeners[t].push(fn);
        if (!state.intercepted) real.addEventListener(t, fn);
      },
      removeEventListener: function (t, fn) {
        if (state.listeners[t]) {
          state.listeners[t] = state.listeners[t].filter(function (f) {
            return f !== fn;
          });
        }
        if (!state.intercepted) real.removeEventListener(t, fn);
      },
      send: function (body) {
        if (!state.intercepted) {
          ['readystatechange', 'load', 'error', 'abort', 'loadend', 'progress', 'timeout'].forEach(function (evName) {
            real['on' + evName] = function (e) {
              fire(wrapper, state.listeners, evName, e);
            };
          });
          return real.send(body);
        }

        if (body && (body instanceof Blob || body.byteLength !== undefined)) {
          var total = body.size || body.byteLength || 100;
          fire(
            uploadProxy,
            state.uploadListeners,
            'progress',
            new ProgressEvent('progress', { lengthComputable: true, loaded: total, total: total })
          );
        }

        handleRequest(state.method, state.url, state.headers, body)
          .then(function (res) {
            state.status = res.status;
            state.statusText = res.status >= 200 && res.status < 300 ? 'OK' : 'Error';
            state.responseHeaders = res.headers || {};
            state.readyState = 4;
            if (typeof res.body === 'string') {
              state.responseText = res.body;
              if (state.responseType === 'json') {
                try {
                  state.response = JSON.parse(res.body);
                } catch (_) {
                  state.response = null;
                }
              } else {
                state.response = res.body;
              }
            } else {
              state.responseText = '';
              state.response = res.body;
            }
            fire(wrapper, state.listeners, 'readystatechange', new Event('readystatechange'));
            fire(wrapper, state.listeners, 'load', new ProgressEvent('load'));
            fire(wrapper, state.listeners, 'loadend', new ProgressEvent('loadend'));
          })
          .catch(function (err) {
            state.status = 500;
            state.readyState = 4;
            state.responseText = JSON.stringify({ error: String(err) });
            state.response = state.responseText;
            fire(wrapper, state.listeners, 'error', new ProgressEvent('error'));
            fire(wrapper, state.listeners, 'loadend', new ProgressEvent('loadend'));
          });
      },
    };
    return wrapper;
  };
})();
