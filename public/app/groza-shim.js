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
      currency: 'INR',
      country: 'IN',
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

  function isSigninRoute() {
    var p = window.location.pathname.replace(/\/$/, '');
    return /\/(signin|signup)$/.test(p);
  }

  function isSigninPreviewMode() {
    var p = window.location.pathname.replace(/\/$/, '');
    var q = window.location.search;
    return /\/(signin|signup)$/.test(p) || /[?&](login|preview)=(1|signin)\b/i.test(q);
  }

  var previewSignin = isSigninPreviewMode();
  var userSignedOut = false;

  function getActiveSession() {
    try {
      var raw = localStorage.getItem(STORAGE_AUTH_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.access_token && parsed.user) {
          if (parsed.user.id === GUEST_USER.id && parsed.user.user_metadata) {
            parsed.user.user_metadata.currency = 'INR';
            parsed.user.user_metadata.country = 'IN';
            try { localStorage.setItem(STORAGE_AUTH_KEY, JSON.stringify(parsed)); } catch (_) {}
          }
          return parsed;
        }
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

  // Handle Google / Apple OAuth buttons on Sign-In & Sign-Up routes
  document.addEventListener(
    'click',
    function (ev) {
      if (!isSigninRoute() && !previewSignin) return;
      var btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
      if (!btn) return;
      var label = (btn.textContent || '').toLowerCase();
      if (label.indexOf('google') !== -1 || label.indexOf('apple') !== -1) {
        ev.preventDefault();
        ev.stopPropagation();
        userSignedOut = false;
        previewSignin = false;
        seedGuestSession();
        window.location.href = '/app';
      }
    },
    true
  );

  // ---------------------------------------------------------------------------
  // Script & Language Normalization (Indic / Perso-Arabic -> Roman / Native)
  // ---------------------------------------------------------------------------
  var INDIC_BLOCKS = [0x0900, 0x0980, 0x0a00, 0x0a80, 0x0b00, 0x0b80, 0x0c00, 0x0c80, 0x0d00];
  var INDIC_OFFSET_ROMAN = {
    0x02: 'n', 0x03: 'h',
    0x05: 'a', 0x06: 'aa', 0x07: 'i', 0x08: 'ee', 0x09: 'u', 0x0a: 'oo',
    0x0b: 'ri', 0x0f: 'e', 0x10: 'ai', 0x13: 'o', 0x14: 'au',
    0x15: 'k', 0x16: 'kh', 0x17: 'g', 0x18: 'gh', 0x19: 'ng',
    0x1a: 'ch', 0x1b: 'chh', 0x1c: 'j', 0x1d: 'jh', 0x1e: 'ny',
    0x1f: 't', 0x20: 'th', 0x21: 'd', 0x22: 'dh', 0x23: 'n',
    0x24: 't', 0x25: 'th', 0x26: 'd', 0x27: 'dh', 0x28: 'n',
    0x2a: 'p', 0x2b: 'ph', 0x2c: 'b', 0x2d: 'bh', 0x2e: 'm',
    0x2f: 'y', 0x30: 'r', 0x32: 'l', 0x33: 'l', 0x35: 'v',
    0x36: 'sh', 0x37: 'sh', 0x38: 's', 0x39: 'h',
    0x58: 'q', 0x59: 'kh', 0x5a: 'g', 0x5b: 'z', 0x5c: 'r', 0x5d: 'rh', 0x5e: 'f', 0x5f: 'y',
    0x72: 'k', 0x73: 'kh', 0x74: 'g',
  };
  var INDIC_MATRA_ROMAN = {
    0x3e: 'a', 0x3f: 'i', 0x40: 'ee', 0x41: 'u', 0x42: 'oo', 0x43: 'ri',
    0x47: 'e', 0x48: 'ai', 0x4b: 'o', 0x4c: 'au', 0x4d: '',
    0x01: 'n', 0x02: 'n', 0x03: 'h', 0x70: 'n', 0x71: '',
  };

  // Shared table: Perso-Arabic word -> [Roman, Devanagari, Gurmukhi]
  var URDU_WORD_LEXICON = {
    'میں': ['mein', 'में', 'ਮੈਂ'], 'آپ': ['aap', 'आप', 'ਆਪ'], 'آپکا': ['aapka', 'आपका', 'ਆਪਕਾ'],
    'ہم': ['hum', 'हम', 'ਅਸੀਂ'], 'تم': ['tum', 'तुम', 'ਤੁਸੀਂ'], 'کا': ['ka', 'का', 'ਦਾ'],
    'کی': ['ki', 'की', 'ਦੀ'], 'کے': ['ke', 'के', 'ਦੇ'], 'کو': ['ko', 'को', 'ਨੂੰ'],
    'سے': ['se', 'से', 'ਤੋਂ'], 'پر': ['par', 'पर', 'ਤੇ'], 'نے': ['ne', 'ने', 'ਨੇ'],
    'ہے': ['hai', 'है', 'ਹੈ'], 'ہیں': ['hain', 'हैं', 'ਹਨ'], 'ہوں': ['hoon', 'हूँ', 'ਹਾਂ'],
    'ہو': ['ho', 'हो', 'ਹੋ'], 'تھا': ['tha', 'था', 'ਸੀ'], 'تھی': ['thi', 'थी', 'ਸੀ'],
    'تھے': ['the', 'थे', 'ਸਨ'], 'اور': ['aur', 'और', 'ਅਤੇ'], 'یا': ['ya', 'या', 'ਜਾਂ'],
    'تو': ['to', 'तो', 'ਤਾਂ'], 'بھی': ['bhi', 'भी', 'ਵੀ'], 'نہیں': ['nahi', 'नहीं', 'ਨਹੀਂ'],
    'نا': ['na', 'ना', 'ਨਾ'], 'اب': ['ab', 'अब', 'ਹੁਣ'], 'اگر': ['agar', 'अगर', 'ਜੇ'],
    'جیسے': ['jaise', 'जैसे', 'ਜਿਵੇਂ'], 'کیسے': ['kaise', 'कैसे', 'ਕਿਵੇਂ'], 'ویسے': ['waise', 'वैसे', 'ਉਵੇਂ'],
    'ایسے': ['aise', 'ऐसे', 'ਇਵੇਂ'], 'کیا': ['kya', 'क्या', 'ਕੀ'], 'کیوں': ['kyon', 'क्यों', 'ਕਿਉਂ'],
    'کب': ['kab', 'कब', 'ਕਦੋਂ'], 'کہاں': ['kahan', 'कहाँ', 'ਕਿੱਥੇ'], 'کون': ['kaun', 'कौन', 'ਕੌਣ'],
    'کوئی': ['koi', 'कोई', 'ਕੋਈ'], 'کچھ': ['kuch', 'कुछ', 'ਕੁਝ'], 'سب': ['sab', 'सब', 'ਸਭ'],
    'بہت': ['bahut', 'बहुत', 'ਬਹੁਤ'], 'ایک': ['ek', 'एक', 'ਇੱਕ'], 'دو': ['do', 'दो', 'ਦੋ'],
    'یہ': ['yeh', 'यह', 'ਇਹ'], 'وہ': ['woh', 'वह', 'ਉਹ'], 'اس': ['is', 'इस', 'ਇਸ'],
    'ان': ['in', 'इन', 'ਇਹਨਾਂ'], 'اسے': ['ise', 'इसे', 'ਇਸਨੂੰ'], 'انہیں': ['unhein', 'उन्हें', 'ਉਹਨਾਂ'],
    'کرنا': ['karna', 'करना', 'ਕਰਨਾ'], 'کرتا': ['karta', 'करता', 'ਕਰਦਾ'], 'کرتے': ['karte', 'करते', 'ਕਰਦੇ'],
    'کر': ['kar', 'कर', 'ਕਰ'], 'کیجیے': ['kijiye', 'कीजिए', 'ਕਰੋ'], 'چاہتے': ['chahte', 'चाहते', 'ਚਾਹੁੰਦੇ'],
    'چاہیے': ['chahiye', 'चाहिए', 'ਚਾਹੀਦਾ'], 'دیکھ': ['dekh', 'देख', 'ਵੇਖ'], 'دیکھیں': ['dekhein', 'देखें', 'ਵੇਖੋ'],
    'رہے': ['rahe', 'रहे', 'ਰਹੇ'], 'رہا': ['raha', 'रहा', 'ਰਿਹਾ'], 'رہی': ['rahi', 'रही', 'ਰਹੀ'],
    'ہوتا': ['hota', 'होता', 'ਹੁੰਦਾ'], 'ہوتی': ['hoti', 'होती', 'ਹੁੰਦੀ'], 'ہوتے': ['hote', 'होते', 'ਹੁੰਦੇ'],
    'جا': ['ja', 'जा', 'ਜਾ'], 'جاتا': ['jata', 'जाता', 'ਜਾਂਦਾ'], 'سکتے': ['sakte', 'सकते', 'ਸਕਦੇ'],
    'سکتا': ['sakta', 'सकता', 'ਸਕਦਾ'], 'سکتی': ['sakti', 'सकती', 'ਸਕਦੀ'], 'بس': ['bas', 'बस', 'ਬੱਸ'],
    'ہی': ['hi', 'ही', 'ਹੀ'], 'نیچے': ['neeche', 'नीचे', 'ਹੇਠਾਂ'], 'نیچھے': ['neeche', 'नीचे', 'ਹੇਠਾਂ'],
    'دیے': ['diye', 'दिए', 'ਦਿੱਤੇ'], 'دیگہ': ['diye gaye', 'दिए गए', 'ਦਿੱਤੇ ਗਏ'], 'گئے': ['gaye', 'गए', 'ਗਏ'],
    'بھاشا': ['bhasha', 'भाषा', 'ਭਾਸ਼ਾ'], 'کلاکار': ['kalakar', 'कलाकार', 'ਕਲਾਕਾਰ'],
    'سواگت': ['swagat', 'स्वागत', 'ਸੁਆਗਤ'], 'لیجیے': ['lijiye', 'लीजिए', 'ਲਓ'],
    'چن': ['chun', 'चुन', 'ਚੁਣ'], 'چنگلیچے': ['chun lijiye', 'चुन लीजिए', 'ਚੁਣ ਲਓ'],
    'بیچ': ['beech', 'बीच', 'ਵਿੱਚ'], 'والا': ['wala', 'वाला', 'ਵਾਲਾ'], 'والے': ['wale', 'वाले', 'ਵਾਲੇ'],
    'والی': ['wali', 'वाली', 'ਵਾਲੀ'], 'بنا': ['bana', 'बना', 'ਬਣਾ'], 'لیا': ['liya', 'लिया', 'ਲਿਆ'],
    'دیا': ['diya', 'दिया', 'ਦਿੱਤਾ'], 'پھر': ['phir', 'फिर', 'ਫਿਰ'], 'صرف': ['sirf', 'सिर्फ', 'ਸਿਰਫ਼'],
    'ساتھ': ['saath', 'साथ', 'ਨਾਲ'], 'پاس': ['paas', 'पास', 'ਕੋਲ'], 'لیے': ['liye', 'लिए', 'ਲਈ'],
    'تک': ['tak', 'तक', 'ਤੱਕ'], 'بغیر': ['bagair', 'बगैर', 'ਬਿਨਾਂ'], 'بنا': ['bina', 'बिना', 'ਬਿਨਾਂ'],
    'پہلے': ['pehle', 'पहले', 'ਪਹਿਲਾਂ'], 'بعد': ['baad', 'बाद', 'ਬਾਅਦ'], 'آج': ['aaj', 'आज', 'ਅੱਜ'],
    'کل': ['kal', 'कल', 'ਕੱਲ੍ਹ'], 'ابھی': ['abhi', 'अभी', 'ਹੁਣੇ'], 'یہاں': ['yahan', 'यहाँ', 'ਇੱਥੇ'],
    'وہاں': ['wahan', 'वहाँ', 'ਉੱਥੇ'], 'جہاں': ['jahan', 'जहाँ', 'ਜਿੱਥੇ'], 'جب': ['jab', 'जब', 'ਜਦੋਂ'],
    'تب': ['tab', 'तब', 'ਤਦੋਂ'], 'اتنا': ['itna', 'इतना', 'ਇੰਨਾ'], 'کتنا': ['kitna', 'कितना', 'ਕਿੰਨਾ'],
    'اچھا': ['achha', 'अच्छा', 'ਚੰਗਾ'], 'صحیح': ['sahi', 'सही', 'ਸਹੀ'], 'غلط': ['galat', 'गलत', 'ਗਲਤ'],
    'کام': ['kaam', 'काम', 'ਕੰਮ'], 'نام': ['naam', 'नाम', 'ਨਾਂ'], 'بات': ['baat', 'बात', 'ਗੱਲ'],
    'لوگ': ['log', 'लोग', 'ਲੋਕ'], 'وقت': ['waqt', 'वक़्त', 'ਸਮਾਂ'], 'چل': ['chal', 'चल', 'ਚੱਲ'],
    'مل': ['mil', 'मिल', 'ਮਿਲ'], 'سمجھ': ['samajh', 'समझ', 'ਸਮਝ'], 'بتا': ['bata', 'बता', 'ਦੱਸ'],
    'دیکھو': ['dekho', 'देखो', 'ਵੇਖੋ'], 'کرو': ['karo', 'करो', 'ਕਰੋ'], 'لگ': ['lag', 'लग', 'ਲੱਗ'],
    'دے': ['de', 'दे', 'ਦੇ'], 'لے': ['le', 'ले', 'ਲੈ'], 'آ': ['aa', 'आ', 'ਆ'],
    'گیا': ['gaya', 'गया', 'ਗਿਆ'], 'گئی': ['gayi', 'गई', 'ਗਈ'],
    'ہوا': ['hua', 'हुआ', 'ਹੋਇਆ'], 'ہوئی': ['hui', 'हुई', 'ਹੋਈ'], 'ہوئے': ['hue', 'हुए', 'ਹੋਏ'],
  };

  // Shared character map for Perso-Arabic letters -> [Roman, Devanagari, Gurmukhi]
  var URDU_CHAR_TABLE = {
    'آ': ['aa', 'आ', 'ਆ'], 'ا': ['a', 'अ', 'ਅ'], 'أ': ['a', 'अ', 'ਅ'], 'إ': ['i', 'इ', 'ਇ'],
    'ب': ['b', 'ब', 'ਬ'], 'پ': ['p', 'प', 'ਪ'], 'ت': ['t', 'त', 'ਤ'], 'ٹ': ['t', 'ट', 'ਟ'],
    'ث': ['s', 'स', 'ਸ'], 'ج': ['j', 'ज', 'ਜ'], 'چ': ['ch', 'च', 'ਚ'], 'ح': ['h', 'ह', 'ਹ'],
    'خ': ['kh', 'ख़', 'ਖ'], 'د': ['d', 'द', 'ਦ'], 'ڈ': ['d', 'ड', 'ਡ'], 'ذ': ['z', 'ज़', 'ਜ਼'],
    'ر': ['r', 'र', 'ਰ'], 'ڑ': ['r', 'ड़', 'ੜ'], 'ز': ['z', 'ज़', 'ਜ਼'], 'ژ': ['zh', 'झ़', 'ਜ਼'],
    'س': ['s', 'स', 'स'], 'ش': ['sh', 'श', 'ਸ਼'], 'ص': ['s', 'स', 'ਸ'], 'ض': ['z', 'ज़', 'ਜ਼'],
    'ط': ['t', 'त', 'ਤ'], 'ظ': ['z', 'ज़', 'ਜ਼'], 'ع': ['a', 'अ', 'ਅ'], 'غ': ['gh', 'ग़', 'ਗ'],
    'ف': ['f', 'फ़', 'ਫ਼'], 'ق': ['q', 'क़', 'ਕ'], 'ک': ['k', 'क', 'ਕ'], 'ك': ['k', 'क', 'ਕ'],
    'گ': ['g', 'ग', 'ਗ'], 'ل': ['l', 'ल', 'ਲ'], 'م': ['m', 'म', 'ਮ'], 'ن': ['n', 'न', 'ਨ'],
    'ں': ['n', 'ं', 'ਂ'], 'و': ['o', 'व', 'ਵ'], 'ہ': ['h', 'ह', 'ਹ'], 'ھ': ['h', 'ह', 'ਹ'],
    'ة': ['h', 'ह', 'ਹ'], 'ء': ['', '', ''], 'ی': ['i', 'य', 'ਯ'], 'ي': ['i', 'य', 'ਯ'],
    'ے': ['e', 'ए', 'ਏ'], 'ئ': ['i', 'इ', 'ਇ'], 'ؤ': ['o', 'ओ', 'ਓ'], '۔': ['.', '।', '।'],
    '،': [',', ',', ','], '؟': ['?', '?', '?'], '۰': ['0', '0', '0'], '۱': ['1', '1', '1'],
    '۲': ['2', '2', '2'], '۳': ['3', '3', '3'], '۴': ['4', '4', '4'], '۵': ['5', '5', '5'],
    '۶': ['6', '6', '6'], '۷': ['7', '7', '7'], '۸': ['8', '8', '8'], '۹': ['9', '9', '9'],
  };
  URDU_CHAR_TABLE['س'][2] = 'ਸ';

  function getIndicBlockBase(code) {
    for (var b = 0; b < INDIC_BLOCKS.length; b++) {
      if (code >= INDIC_BLOCKS[b] && code < INDIC_BLOCKS[b] + 0x80) return INDIC_BLOCKS[b];
    }
    return -1;
  }

  function transliterateIndicWordToRoman(word) {
    var out = '';
    for (var i = 0; i < word.length; i++) {
      var code = word.charCodeAt(i);
      var base = getIndicBlockBase(code);
      if (base === -1) {
        out += word[i];
        continue;
      }
      var off = code - base;
      if (off >= 0x66 && off <= 0x6f) {
        out += String(off - 0x66);
        continue;
      }
      if (INDIC_MATRA_ROMAN.hasOwnProperty(off)) {
        out += INDIC_MATRA_ROMAN[off];
        continue;
      }
      if (INDIC_OFFSET_ROMAN.hasOwnProperty(off)) {
        var rom = INDIC_OFFSET_ROMAN[off];
        var isConsonant = (off >= 0x15 && off <= 0x39) || (off >= 0x58 && off <= 0x5f) || (off >= 0x72 && off <= 0x74);
        out += rom;
        if (isConsonant) {
          var nextCode = i + 1 < word.length ? word.charCodeAt(i + 1) : -1;
          var nextBase = nextCode !== -1 ? getIndicBlockBase(nextCode) : -1;
          var nextOff = nextBase !== -1 ? nextCode - nextBase : -1;
          var nextStopsVowel = nextOff === 0x4d || (nextOff >= 0x3e && nextOff <= 0x4c);
          if (!nextStopsVowel && i < word.length - 1 && nextBase !== -1) {
            out += 'a';
          }
        }
      }
    }
    return out;
  }

  function convertArabicToken(core, targetIdx) {
    if (URDU_WORD_LEXICON.hasOwnProperty(core)) {
      return URDU_WORD_LEXICON[core][targetIdx];
    }
    var out = '';
    for (var i = 0; i < core.length; i++) {
      var ch = core[i];
      if (URDU_CHAR_TABLE.hasOwnProperty(ch)) {
        out += URDU_CHAR_TABLE[ch][targetIdx];
      } else if (/[\u064B-\u065F\u0670]/.test(ch)) {
        // skip Arabic diacritic marks
      } else {
        out += ch;
      }
    }
    return out;
  }

  function mapIndicToGurmukhi(word) {
    var out = '';
    for (var i = 0; i < word.length; i++) {
      var code = word.charCodeAt(i);
      if (code >= 0x0900 && code <= 0x097f) {
        var off = code - 0x0900;
        var mapped = 0x0a00 + off;
        if ((off >= 0x05 && off <= 0x4d && off !== 0x0b && off !== 0x0d && off !== 0x11 && off !== 0x29 && off !== 0x31 && off !== 0x34 && off !== 0x37 && off !== 0x43 && off !== 0x44 && off !== 0x45 && off !== 0x49) || (off >= 0x66 && off <= 0x6f)) {
          out += String.fromCharCode(mapped);
        } else {
          out += transliterateIndicWordToRoman(word[i]);
        }
      } else {
        out += word[i];
      }
    }
    return out;
  }

  function normalizeTranscriptWords(rawWords, language, scriptLanguage) {
    var lang = String(language || 'en').toLowerCase().split('-')[0];
    var rawLang = String(language || 'en').toLowerCase();
    var script = String(scriptLanguage || 'native').toLowerCase();
    var wantRoman = script === 'roman' || rawLang === 'hi-en';
    var wantDeva = !wantRoman && lang === 'hi';
    var wantGurmukhi = !wantRoman && lang === 'pa';

    if (!wantRoman && !wantDeva && !wantGurmukhi) {
      return rawWords || [];
    }

    return (rawWords || []).map(function (w) {
      var text = String(w.text || '').trim();
      if (!text) return w;

      var match = text.match(/^([^\w\u0600-\u06FF\u0900-\u0D7F]*)([\w\u0600-\u06FF\u0900-\u0D7F'-]+)([^\w\u0600-\u06FF\u0900-\u0D7F]*)$/);
      var lead = match ? match[1] : '';
      var core = match ? match[2] : text;
      var trail = match ? match[3] : '';
      var hasArabic = /[\u0600-\u06FF]/.test(core);
      var hasIndic = /[\u0900-\u0D7F]/.test(core);
      var converted = core;

      if (wantRoman) {
        if (hasArabic) converted = convertArabicToken(core, 0);
        else if (hasIndic) converted = transliterateIndicWordToRoman(core);
      } else if (wantDeva) {
        if (hasArabic) converted = convertArabicToken(core, 1);
      } else if (wantGurmukhi) {
        if (hasArabic) converted = convertArabicToken(core, 2);
        else if (/[\u0900-\u097F]/.test(core)) converted = mapIndicToGurmukhi(core);
      }

      return Object.assign({}, w, { text: lead + converted + trail });
    });
  }

  // ---------------------------------------------------------------------------
  // Caption & Page Builders (matches Groza transcription.json & pages.json)
  // ---------------------------------------------------------------------------
  var SHIM_STOP_WORDS = {
    a:1,an:1,the:1,and:1,or:1,but:1,if:1,so:1,of:1,on:1,in:1,to:1,at:1,by:1,from:1,with:1,as:1,
    is:1,am:1,are:1,was:1,were:1,be:1,been:1,have:1,has:1,had:1,do:1,does:1,did:1,will:1,would:1,
    can:1,could:1,this:1,that:1,these:1,those:1,it:1,its:1,i:1,me:1,my:1,we:1,our:1,you:1,your:1,
    he:1,him:1,his:1,she:1,her:1,they:1,them:1,their:1,for:1,not:1,just:1,also:1,too:1,there:1,here:1,
    hai:1,hain:1,tha:1,thi:1,the:1,ho:1,hota:1,hoti:1,hun:1,hoon:1,ka:1,ki:1,ke:1,ko:1,se:1,pe:1,par:1,
    mein:1,me:1,mai:1,main:1,aur:1,ya:1,bhi:1,toh:1,hi:1,na:1,ne:1,ye:1,yeh:1,wo:1,woh:1,vo:1,voh:1,
    jo:1,kya:1,ek:1,koi:1,kuch:1,sab:1,hum:1,tum:1,aap:1,mera:1,meri:1,mere:1,kar:1,raha:1,rahi:1,rahe:1,
    matlab:1,yaar:1,arre:1,bhai:1,ji:1
  };

  function isShimStopWord(text) {
    var clean = String(text || '').toLowerCase().replace(/^[^\w\u0600-\u06FF\u0900-\u0D7F]+|[^\w\u0600-\u06FF\u0900-\u0D7F]+$/g, '');
    if (!clean || clean.length < 2) return true;
    if (/^\d+$/.test(clean)) return false;
    return !!SHIM_STOP_WORDS[clean];
  }

  function applyShimAutoEmphasis(words) {
    if (!words || !words.length) return words || [];
    var hasSpot = words.some(function (w) { return w.emphasis === 'spotlight'; });
    var hasEmp = words.some(function (w) { return w.emphasis === 'emphasize'; });
    if (words.length < 3 || (hasSpot && hasEmp)) return words;

    var durs = words.map(function (w) { return Math.max(0.05, w.end - w.start); }).sort(function (a, b) { return a - b; });
    var med = durs[Math.floor(durs.length * 0.5)] || 0.25;
    var candidates = words.map(function (w, idx) {
      if (isShimStopWord(w.text)) return { idx: idx, score: -1 };
      var clean = String(w.text || '').replace(/[^\w\u0600-\u06FF\u0900-\u0D7F]/g, '');
      var score = Math.min(5, clean.length * 0.55);
      if (/\d/.test(clean)) score += 4.5;
      if (idx > 0 && /^[A-Z]/.test(w.text) && !/[.!?]$/.test(words[idx - 1].text)) score += 2.2;
      score += Math.max(0.5, Math.min(2.2, (w.end - w.start) / med)) * 1.6;
      if (/[!?,]$/.test(w.text)) score += 1.4;
      return { idx: idx, score: score };
    }).filter(function (c) { return c.score > 0; }).sort(function (a, b) { return b.score - a.score; });

    var spotIndices = [];
    words.forEach(function (w, i) { if (w.emphasis === 'spotlight') spotIndices.push(i); });
    var targetSpots = hasSpot ? spotIndices.length : Math.max(1, Math.round(words.length / 12));
    for (var s = 0; s < candidates.length && spotIndices.length < targetSpots; s++) {
      var ci = candidates[s].idx;
      var tooClose = spotIndices.some(function (si) { return Math.abs(si - ci) < 6; });
      if (tooClose) continue;
      words[ci].emphasis = 'spotlight';
      spotIndices.push(ci);
    }
    var targetEmp = Math.max(1, Math.round(words.length * 0.18));
    var curEmp = words.filter(function (w) { return w.emphasis === 'emphasize'; }).length;
    for (var e = 0; e < candidates.length && curEmp < targetEmp; e++) {
      var wi = candidates[e].idx;
      if (words[wi].emphasis) continue;
      if (wi > 0 && words[wi - 1].emphasis && wi + 1 < words.length && words[wi + 1].emphasis) continue;
      words[wi].emphasis = 'emphasize';
      curEmp++;
    }
    return words;
  }

  function buildCaptionsAndPages(rawWords) {
    var words = (rawWords || [])
      .map(function (w) {
        var text = String(w.text || '').trim();
        var start = Number(w.start || 0);
        var end = Math.max(start + 0.05, Number(w.end || start + 0.3));
        if (!text) return null;
        var out = { type: 'word', text: text, start: start, end: end };
        if (w.emphasis === 'emphasize' || w.emphasis === 'spotlight') {
          out.emphasis = w.emphasis;
        }
        if (w.nativeText) {
          out.nativeText = w.nativeText;
        }
        return out;
      })
      .filter(Boolean);

    if (!words.length) {
      words = [
        { type: 'word', text: 'Welcome', start: 0.1, end: 0.55 },
        { type: 'word', text: 'to', start: 0.56, end: 0.72 },
        { type: 'word', text: 'Groza', start: 0.74, end: 1.25, emphasis: 'spotlight' },
        { type: 'word', text: 'captions.', start: 1.28, end: 1.9, emphasis: 'emphasize' },
      ];
    }

    words = applyShimAutoEmphasis(words);

    var captionPages = [];
    var bucket = [];
    var MAX_WORDS = 4;
    var MAX_CHARS = 28;

    function makeWordToken(item) {
      var fromMs = Math.round(item.word.start * 1000);
      var toMs = Math.round(item.word.end * 1000);
      var tok = {
        id: item.index,
        text: item.word.text,
        fromMs: fromMs,
        toMs: toMs,
      };
      if (item.word.emphasis) tok.emphasis = item.word.emphasis;
      if (item.word.nativeText) tok.nativeText = item.word.nativeText;
      return tok;
    }

    function flushBucket() {
      if (!bucket.length) return;
      var tokens = [];
      for (var i = 0; i < bucket.length; i++) {
        var tok = makeWordToken(bucket[i]);
        tokens.push(tok);
        if (i < bucket.length - 1) {
          tokens.push({ id: -1, text: ' ', fromMs: tok.toMs, toMs: tok.toMs });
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
      if (w.emphasis === 'spotlight') {
        flushBucket();
        var sTok = makeWordToken({ index: i, word: w });
        captionPages.push({
          text: sTok.text,
          startMs: sTok.fromMs,
          tokens: [sTok],
        });
        continue;
      }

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
    { text: 'Groza,', start: 0.86, end: 1.38, emphasis: 'spotlight' },
    { text: 'the', start: 1.5, end: 1.68 },
    { text: 'fastest', start: 1.7, end: 2.2, emphasis: 'emphasize' },
    { text: 'way', start: 2.22, end: 2.55 },
    { text: 'to', start: 2.56, end: 2.75 },
    { text: 'create', start: 2.76, end: 3.2 },
    { text: 'studio', start: 3.22, end: 3.72, emphasis: 'emphasize' },
    { text: 'captions.', start: 3.74, end: 4.45 },
    { text: 'Edit', start: 4.75, end: 5.1 },
    { text: 'every', start: 5.12, end: 5.5 },
    { text: 'word,', start: 5.52, end: 5.95, emphasis: 'spotlight' },
    { text: 'customize', start: 6.1, end: 6.75, emphasis: 'emphasize' },
    { text: 'your', start: 6.76, end: 7.05 },
    { text: 'templates,', start: 7.06, end: 7.75 },
    { text: 'and', start: 7.9, end: 8.15 },
    { text: 'export', start: 8.16, end: 8.7, emphasis: 'emphasize' },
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

  function loadBillingState() {
    try {
      var raw = localStorage.getItem('groza_billing_state_v1');
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return {};
  }

  async function refreshBillingState() {
    try {
      var res = await nativeFetch('/groza-api/payments/billing-state');
      if (res && res.ok) {
        var st = await res.json();
        try { localStorage.setItem('groza_billing_state_v1', JSON.stringify(st)); } catch (_) {}
        return st;
      }
    } catch (_) {}
    return loadBillingState();
  }

  function effectivePlanPayload(overrideState) {
    var bs = overrideState || loadBillingState() || {};
    var planCode = bs.planCode || 'creator';
    var planName = bs.planName || 'Creator';
    var planId = Number(bs.planId) || 3;
    var billingInterval = bs.billingIntervalLabel || bs.billingInterval || 'month';
    var extraMotion = Number(bs.extraMotionCredits) || 0;
    var extra = bs.extraCredits || {};
    return {
      is_org_context: false,
      is_org_member: false,
      is_org_owner: false,
      paid_subscription: {
        id: 1,
        uuid: 'sub-groza-creator',
        payment_provider: 'upi',
      },
      subscription: {
        uuid: 'sub-groza-creator',
        plan_id: planId,
        payment_provider: 'upi',
        external_sub_id: 'sub_groza_local',
        ended_at: null,
        period_end: bs.planExpiresAt || '2099-01-01T00:00:00.000Z',
        cancel_at: null,
        billing_interval: billingInterval,
        plans: {
          code: planCode,
          name: planName,
          upload_quota_seconds: 36000,
          storage_quota_bytes: 53687091200,
          max_video_duration_seconds: 1800,
          max_translation_seconds: 36000,
          max_mask_seconds: 3600,
          audio_clean_credits: 100 + (Number(extra.audio_clean) || 0),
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
        { feature: 'transcription_sec', balance: 36000 + (Number(extra.transcription_sec) || 0) },
        { feature: 'translation_sec', balance: 36000 + (Number(extra.translation_sec) || 0) },
        { feature: 'mask', balance: 3600 + (Number(extra.mask) || 0) },
        { feature: 'storage_bytes', balance: Number(extra.storage_bytes) || 0 },
        { feature: 'alpha', balance: Number(extra.alpha) || 0 },
      ],
      motion_graphics_credits: 100 + extraMotion,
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
    'api.exchangerate-api.com': true,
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

    // 1b. Exchange Rate lock (ensures UI INR matches server QR INR quote)
    if (host === 'api.exchangerate-api.com') {
      return jsonResult(200, { result: 'success', base: 'USD', rates: { INR: 85 } });
    }

    // 1. Analytics / Sentry / PostHog
    if (host === 'data.kalakario.com' || host === 'us.i.posthog.com' || host === 'o4509111247896576.ingest.us.sentry.io') {
      if (path.indexOf('/flags') !== -1 || path.indexOf('/decide') !== -1) {
        var whisperPayload = JSON.stringify({ model: 'base', maxDurationSeconds: 1800 });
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
        if (!cur && (previewSignin || userSignedOut || isSigninRoute())) {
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
        userSignedOut = false;
        return jsonResult(200, created);
      }
      if (path === '/auth/v1/logout') {
        userSignedOut = true;
        localStorage.removeItem(STORAGE_AUTH_KEY);
        return jsonResult(204, '');
      }
      return jsonResult(200, { ok: true });
    }

    // 4. Supabase RPC (/rest/v1/rpc/*)
    if (host === 'backend.kalakar.io' && path.indexOf('/rest/v1/rpc/') === 0) {
      var fn = path.replace('/rest/v1/rpc/', '');
      if (fn === 'get_effective_plan_data') {
        var freshBilling = await refreshBillingState();
        return jsonResult(200, effectivePlanPayload(freshBilling));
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
        var normalizedWords = normalizeTranscriptWords(
          trBody.words || [],
          trBody.language,
          trBody.scriptLanguage
        );
        var built = buildCaptionsAndPages(normalizedWords);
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
        return jsonResult(200, { country: 'IN', currency: 'INR' });
      }

      async function createDynamicQrOrder(quotePayload) {
        var resp = await nativeFetch('/groza-api/payments/create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(quotePayload),
        });
        var data = await resp.json();
        if (!resp.ok || !data.ok || !data.order) {
          return jsonResult(resp.status || 500, { error: (data && data.error) || 'Failed to create UPI QR order' });
        }
        var payUrl = '/app/pay?orderId=' + encodeURIComponent(data.order.orderId);
        return jsonResult(200, {
          ok: true,
          url: payUrl,
          link_url: payUrl,
          payment_link: { link_url: payUrl },
          action: 'upgrade',
          orderId: data.order.orderId,
          order: data.order,
        });
      }

      if (path === '/api/v1/billing/checkout' && method === 'POST') {
        var bBody = ensureJsonBody(rawBody);
        if (String(bBody.planType || '').toLowerCase() === 'credits') {
          return await createDynamicQrOrder({
            kind: 'credits',
            quantity: Number(bBody.amount) || 5,
            returnUrl: bBody.returnUrl || '/app',
          });
        }
        return await createDynamicQrOrder({
          kind: 'plan',
          planCode: bBody.planType || 'creator',
          interval: bBody.interval || 'monthly',
          returnUrl: '/app/subscriptions',
        });
      }

      if (path === '/api/v1/billing/cashfree/payment-link' && method === 'POST') {
        var cBody = ensureJsonBody(rawBody);
        return await createDynamicQrOrder({
          kind: 'credits',
          quantity: Number(cBody.quantity) || 5,
          customerPhone: cBody.customer_phone || '',
          returnUrl: '/app',
        });
      }

      if (path === '/api/v1/billing/credits/checkout' && method === 'POST') {
        var aBody = ensureJsonBody(rawBody);
        return await createDynamicQrOrder({
          kind: 'addon',
          packs: Array.isArray(aBody.packs) ? aBody.packs : [],
          customerPhone: aBody.phone || '',
          returnUrl: '/app/subscriptions',
        });
      }

      if ((path === '/api/v1/upi/subscriptions' || path.indexOf('/api/v1/upi/subscriptions/') === 0) && (method === 'POST' || method === 'PUT')) {
        var uBody = ensureJsonBody(rawBody);
        var rawPlanId = String(uBody.new_plan_id || uBody.plan_id || 'creator_monthly');
        var parts = rawPlanId.split('_');
        return await createDynamicQrOrder({
          kind: 'plan',
          planCode: parts[0] || 'creator',
          interval: parts[1] || 'monthly',
          customerPhone: uBody.phone_number || '',
          returnUrl: '/app/subscriptions',
        });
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
