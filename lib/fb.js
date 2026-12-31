'use strict';
/**
 * Meta (Facebook) client — server side.
 * Ports the flow of the JAMAIKA extension: product picker -> image upload ->
 * validate -> create -> confirm, using the user's own logged-in session.
 */
const crypto = require('crypto');
const { fetch, FormData, ProxyAgent } = require('undici');

const FB_BASE = (process.env.FB_BASE || 'https://business.facebook.com').replace(/\/$/, '');
const GRAPH_BASE = (process.env.GRAPH_BASE || 'https://graph.facebook.com').replace(/\/$/, '');
const GRAPH_VERSION = String(process.env.GRAPH_VERSION || 'v19.0').replace(/^\/+/, '');

function adsManagerBase() {
  const override = String(process.env.ADSMANAGER_BASE || '').trim().replace(/\/$/, '');
  if (override) return override;
  try {
    // Real Ads Manager lives on adsmanager.facebook.com (same host the
    // original extension fetches the token from). A non-Facebook FB_BASE
    // (local mock in tests) is used as-is.
    if (/(^|\.)facebook\.com$/i.test(new URL(FB_BASE).hostname)) return 'https://adsmanager.facebook.com';
  } catch (_) { /* fall through to FB_BASE */ }
  return FB_BASE;
}

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_DOC_IDS = {
  upload: '9778970048838259',
  productPicker: '27207154105626543',
  validate: '27037101609252255',
  create: '9955578997835249',
  confirm: '28252858670975901',
};

function docIds() {
  let override = {};
  try { override = JSON.parse(process.env.DOC_IDS || '{}'); } catch (_) { /* ignore bad JSON */ }
  return { ...DEFAULT_DOC_IDS, ...override };
}

const dispatcher = process.env.PROXY_URL ? new ProxyAgent(process.env.PROXY_URL) : undefined;

class FbError extends Error {
  constructor(message, hint) {
    super(message);
    this.name = 'FbError';
    this.hint = hint || null;
  }
}

function hintFor(msg) {
  if (/persisted|doc_id|query.*not found/i.test(msg || '')) {
    return 'غالباً ميتا غيّرت الـ doc_id — حدّثه من متغير DOC_IDS (شوف README).';
  }
  return null;
}

// ─── Helpers ────────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

function parseCookies(input) {
  const s = String(input || '').trim();
  if (!s) throw new FbError('الصق الكوكيز أولاً');
  if (/[\r\n]/.test(s) && !s.startsWith('[')) throw new FbError('الكوكيز لازم تكون سطر واحد (name=value; name=value)');
  let pairs;
  if (s.startsWith('[')) {
    let arr;
    try { arr = JSON.parse(s); } catch (_) { throw new FbError('صيغة JSON للكوكيز غير صحيحة'); }
    pairs = arr.filter(c => c && c.name).map(c => [String(c.name), String(c.value ?? '')]);
  } else {
    pairs = s.split(/;\s*/).map(p => {
      const i = p.indexOf('=');
      return i > 0 ? [p.slice(0, i).trim(), p.slice(i + 1).trim()] : null;
    }).filter(Boolean);
  }
  const map = new Map(pairs);
  if (!map.get('c_user') || !map.get('xs')) throw new FbError('الكوكيز لازم تحتوي على c_user و xs على الأقل');
  const header = pairs.map(([k, v]) => `${k}=${v}`).join('; ');
  if (/[\r\n\0]/.test(header)) throw new FbError('الكوكيز فيها رموز غير مسموحة');
  return { header, uid: map.get('c_user') };
}

function firstMatch(text, regexes) {
  for (const re of regexes) {
    const m = text.match(re);
    if (m) {
      try { return JSON.parse(`"${m[1]}"`); } catch (_) { return m[1]; }
    }
  }
  return null;
}

function parseGql(raw) {
  const text = String(raw).replace(/^for\s*\(;;\);/, '').trim();
  if (!text) return null;
  if (text.startsWith('<')) return { __html: true };
  let result = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') {
        if (!result) result = obj;
        else {
          if (obj.data) result.data = Object.assign(result.data || {}, obj.data);
          if (obj.errors) result.errors = (result.errors || []).concat(obj.errors);
        }
      }
    } catch (_) { /* skip non-JSON lines */ }
  }
  return result;
}

function fbErrorMessage(parsed) {
  if (parsed.error) {
    return parsed.errorDescription || parsed.errorSummary || `خطأ من ميتا (code ${parsed.error})`;
  }
  if (parsed.errors?.length) {
    const e = parsed.errors[0];
    return e.message || e.summary || JSON.stringify(e).slice(0, 200);
  }
  return null;
}

// Minimal PNG/JPEG header reader (no dependency).
function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), mime: 'image/png' };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xff) { i++; continue; }
      if ((m >= 0xd0 && m <= 0xd9) || m === 0x01) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), mime: 'image/jpeg' };
      }
      i += 2 + len;
    }
  }
  return null;
}

// ─── Assets parsing (ad accounts / Pages for the dropdowns) ─────────────────
// Best-effort: Meta pages embed account/page JSON; we pull ids + names out of
// it. If nothing parses, the UI falls back to manual ID entry.

function unescapeFbText(s) {
  return String(s || '')
    .replace(/\\u0022/gi, '"')
    .replace(/&quot;/gi, '"')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'");
}

function cleanFbName(raw) {
  if (!raw) return '';
  const n = String(raw)
    .replace(/\\u([0-9a-f]{4})/gi, (m, h) => { try { return String.fromCharCode(parseInt(h, 16)); } catch (_) { return m; } })
    .trim();
  if (!n || n.length > 150) return '';
  if (/^(act_?\d+|\d{6,}|null|undefined|true|false)$/i.test(n)) return '';
  if (/^https?:\/\//i.test(n) || /[<>]/.test(n)) return '';
  return n;
}

function fbWindow(text, idx, before, after) {
  return text.slice(Math.max(0, idx - before), Math.min(text.length, idx + after));
}

function pickFbName(text, idx) {
  const pats = [
    /"(?:account_name|ad_account_name|acct_name|page_name|business_name)"\s*:\s*"([^"]{1,150})"/i,
    /"(?:name|title)"\s*:\s*"([^"]{1,150})"/i,
  ];
  for (const seg of [text.slice(idx, idx + 900), text.slice(Math.max(0, idx - 300), idx)]) {
    for (const re of pats) {
      const m = seg.match(re);
      if (m) { const n = cleanFbName(m[1]); if (n) return n; }
    }
  }
  return '';
}

function pickFbCurrency(text, idx) {
  const seg = text.slice(idx, idx + 900) + text.slice(Math.max(0, idx - 300), idx);
  const m = seg.match(/"(?:currency|account_currency|acct_currency)"\s*:\s*"([A-Za-z]{3})"/i);
  return m ? m[1].toUpperCase() : '';
}

function parseAccountsFromHtml(html, uid) {
  const text = unescapeFbText(html);
  const byId = new Map();
  const add = (id, idx, weak) => {
    if (!id || id === String(uid || '')) return;
    if (weak && !/act_|ad_?account/i.test(fbWindow(text, idx, 300, 500))) return;
    const prev = byId.get(id);
    const name = pickFbName(text, idx);
    const currency = pickFbCurrency(text, idx);
    if (!prev) byId.set(id, { id, name: name || 'حساب إعلاني', currency });
    else {
      if (prev.name === 'حساب إعلاني' && name) prev.name = name;
      if (!prev.currency && currency) prev.currency = currency;
    }
  };
  for (const m of text.matchAll(/\bact_(\d{6,})/g)) add(m[1], m.index, false);
  for (const m of text.matchAll(/"(?:ad_account_id|adAccountId|account_ref|ad_account_ref)"\s*:\s*"(\d{6,})"/g)) add(m[1], m.index, false);
  for (const m of text.matchAll(/"(?:account_id|acct_id)"\s*:\s*"(\d{6,})"/g)) add(m[1], m.index, true);
  for (const m of text.matchAll(/\bact=(\d{6,})/g)) add(m[1], m.index, false);
  return [...byId.values()].slice(0, 50);
}

function parsePagesFromHtml(html, uid, excludeIds) {
  const text = unescapeFbText(html);
  const excl = excludeIds instanceof Set ? excludeIds : new Set(excludeIds || []);
  const byId = new Map();
  const add = (id, idx, needPageCtx) => {
    if (!id || id === String(uid || '') || excl.has(id)) return;
    if (needPageCtx && !/page/i.test(fbWindow(text, idx, 250, 450))) return;
    const prev = byId.get(id);
    const name = pickFbName(text, idx);
    if (!prev) byId.set(id, { id, name: name || 'صفحة' });
    else if (prev.name === 'صفحة' && name) prev.name = name;
  };
  for (const m of text.matchAll(/"(?:page_id|pageID|pageId|fb_page_id)"\s*:\s*"(\d{9,})"/g)) add(m[1], m.index, false);
  for (const m of text.matchAll(/"(?:id|asset_id)"\s*:\s*"(\d{12,})"/g)) add(m[1], m.index, true);
  return [...byId.values()].slice(0, 100);
}

// Same token extraction as the original extension's background.js:
// 1) window.adAccountTokens = {"act_…": "EAAB…", …}
// 2) any bare EAAB… token in the Ads Manager HTML
function extractAccessToken(html) {
  const text = String(html || '');
  const m1 = text.match(/window\.adAccountTokens\s*=\s*(\{[^;]+?\});/);
  if (m1) {
    try {
      const token = Object.values(JSON.parse(m1[1])).find(v => typeof v === 'string' && v);
      if (token) return token;
    } catch (_) { /* malformed JSON — fall through to the EAAB scan */ }
  }
  const m2 = text.match(/(EAAB\w{20,})/);
  return m2 ? m2[1] : null;
}

// Exact mapping from the original extension's background.js — no heuristics.
function parseGraphAccounts(data) {
  return (Array.isArray(data) ? data : [])
    .filter(a => a?.account_id)
    .map(a => ({
      id: String(a.account_id),
      name: a.name || 'Ad Account',
      currency: a.currency || '',
    }));
}

function parseGraphPages(data) {
  return (Array.isArray(data) ? data : [])
    .filter(p => p?.id)
    .map(p => ({ id: String(p.id), name: p.name || '' }));
}

// ─── Client ─────────────────────────────────────────────────────────────────
class FbClient {
  constructor({ cookieInput, userAgent }) {
    const { header, uid } = parseCookies(cookieInput);
    this.cookie = header;
    this.uid = uid;
    this.ua = (userAgent || '').trim() || DEFAULT_UA;
    if (/[\r\n]/.test(this.ua)) throw new FbError('User-Agent غير صالح');
    this.dtsg = '';
    this.lsd = '';
    this.jazoest = '';
    this.tokensAt = 0;
    this.connectedAt = Date.now();
  }

  headers(extra = {}) {
    return {
      'user-agent': this.ua,
      'accept-language': 'ar,en-US;q=0.9,en;q=0.8',
      cookie: this.cookie,
      ...extra,
    };
  }

  trustedHost(u) {
    const base = new URL(FB_BASE);
    return u.host === base.host || /(^|\.)facebook\.com$/i.test(u.hostname);
  }

  /** Load fb_dtsg / lsd from a page opened with the user's cookies. */
  async bootstrap(act) {
    const start = act
      ? `${FB_BASE}/adsmanager/manage/campaigns?act=${encodeURIComponent(act)}`
      : `${FB_BASE}/latest/home`;
    let url = start;
    let html = '';
    for (let hop = 0; hop < 4; hop++) {
      let res;
      try {
        res = await fetch(url, {
          headers: this.headers({
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'none',
            'upgrade-insecure-requests': '1',
          }),
          redirect: 'manual',
          dispatcher,
          signal: AbortSignal.timeout(45000),
        });
      } catch (e) {
        throw new FbError('تعذر الوصول لميتا: ' + (e.cause?.code || e.message));
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch (_) { /* ignore */ }
        if (!loc) break;
        const next = new URL(loc, url);
        if (/login|checkpoint|recover|confirmemail/i.test(next.pathname)) {
          throw new FbError('الجلسة غير صالحة: ميتا حولتك لتسجيل الدخول/checkpoint. جدد الكوكيز أو أكّد الحساب من المتصفح.');
        }
        if (!this.trustedHost(next)) throw new FbError('تحويل غير متوقع لدومين خارجي');
        url = next.href;
        continue;
      }
      html = await res.text();
      break;
    }

    const dtsg = firstMatch(html, [
      /"DTSGInitialData",\[\],\{"token":"([^"]+)"/,
      /"DTSGInitData",\[\],\{"token":"([^"]+)"/,
      /name="fb_dtsg" value="([^"]+)"/,
      /"fb_dtsg":"([^"]+)"/,
    ]);
    if (!dtsg) {
      throw new FbError('تعذر قراءة fb_dtsg — الكوكيز منتهية، أو الحساب عليه checkpoint، أو ميتا غيرت شكل الصفحة.');
    }
    const pageUid = firstMatch(html, [/"USER_ID":"(\d+)"/, /"ACCOUNT_ID":"(\d+)"/]);
    if (pageUid && pageUid !== '0' && pageUid !== this.uid) {
      throw new FbError('الكوكيز مش بتطابق حساب واحد (c_user مختلف عن الجلسة الفعلية)');
    }
    this.dtsg = dtsg;
    this.lsd = firstMatch(html, [/"LSD",\[\],\{"token":"([^"]+)"/, /name="lsd" value="([^"]+)"/]) || '';
    this.jazoest =
      firstMatch(html, [/name="jazoest" value="(\d+)"/]) ||
      '2' + Array.from(dtsg).reduce((s, c) => s + c.charCodeAt(0), 0);
    this.tokensAt = Date.now();
    return { uid: this.uid, hasLsd: !!this.lsd };
  }

  async ensureFresh(act, maxAgeMs = 15 * 60 * 1000) {
    if (!this.dtsg || Date.now() - this.tokensAt > maxAgeMs) await this.bootstrap(act);
  }

  baseParams(name, docId, variables) {
    return {
      av: this.uid,
      __user: this.uid,
      __a: '1',
      fb_dtsg: this.dtsg,
      ...(this.jazoest ? { jazoest: this.jazoest } : {}),
      ...(this.lsd ? { lsd: this.lsd } : {}),
      fb_api_caller_class: 'RelayModern',
      fb_api_req_friendly_name: name,
      server_timestamps: 'true',
      variables: JSON.stringify(variables),
      doc_id: docId,
    };
  }

  async post(name, body, referer) {
    let res;
    try {
      res = await fetch(`${FB_BASE}/api/graphql/`, {
        method: 'POST',
        headers: this.headers({
          origin: FB_BASE,
          referer,
          accept: '*/*',
          'sec-fetch-dest': 'empty',
          'sec-fetch-mode': 'cors',
          'sec-fetch-site': 'same-origin',
          'x-fb-friendly-name': name,
          ...(this.lsd ? { 'x-fb-lsd': this.lsd } : {}),
          ...(typeof body === 'string' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        }),
        body,
        redirect: 'manual',
        dispatcher,
        signal: AbortSignal.timeout(90000),
      });
    } catch (e) {
      throw new FbError('تعذر الاتصال بميتا: ' + (e.cause?.code || e.message));
    }
    if (res.status >= 300 && res.status < 400) {
      throw new FbError('الجلسة انتهت: ميتا حولت الطلب لتسجيل الدخول. اتصل من جديد بكوكيز حديثة.');
    }
    const raw = await res.text();
    const parsed = parseGql(raw);
    if (!parsed) throw new FbError(`رد غير مفهوم من ميتا (HTTP ${res.status})`);
    if (parsed.__html) throw new FbError('ميتا رجعت صفحة HTML بدل البيانات — الجلسة منتهية أو محتاجة تأكيد.');
    return parsed;
  }

  async gql(name, docId, variables, referer) {
    const body = new URLSearchParams(this.baseParams(name, docId, variables)).toString();
    return this.post(name, body, referer);
  }

  // ── Steps ─────────────────────────────────────────────────────────────────
  async uploadImage({ buffer, filename, mime, w, h, act }, referer) {
    const p = this.baseParams('LWICometAdAccountUploadImageMutation', docIds().upload, {
      input: {
        ad_account_id: act,
        hide_in_ad_image_library: false,
        actor_id: this.uid,
        client_mutation_id: '1',
      },
      imageWidth: w || 1200,
      imageHeight: h || 628,
    });
    const fd = new FormData();
    for (const [k, v] of Object.entries(p)) fd.append(k, v);
    fd.append('file', new Blob([buffer], { type: mime }), filename);
    const parsed = await this.post('LWICometAdAccountUploadImageMutation', fd, referer);
    const msg = fbErrorMessage(parsed);
    const hash = parsed?.data?.ad_account_upload_image?.image?.image_hash || null;
    if (!hash && msg) throw new FbError(msg, hintFor(msg));
    return hash;
  }

  async fetchTargetId(page, goalProduct, referer) {
    const parsed = await this.gql('LWIBizWebProductPickerViewQuery', docIds().productPicker, {
      caller: 'PRODUCT_PICKER_VIEW',
      draftCount: 10,
      excluded_products: null,
      filtered_products: [
        'BOOSTED_AUTOMATED_ADS', 'BOOSTED_AUTOMOTIVE_INVENTORY', 'BOOSTED_CATALOG_SALES',
        'BOOSTED_CONSOLIDATED_PRODUCT', 'BOOSTED_CTA', 'BOOSTED_EVENT', 'BOOSTED_INSTAGRAM_MEDIA',
        'BOOSTED_INTEGRATED_BUSINESS', 'BOOSTED_LEAD_GEN', 'BOOSTED_LOCAL_AWARENESS', 'BOOSTED_PAGELIKE',
        'BOOSTED_POST', 'BOOSTED_PURCHASE', 'BOOSTED_WEBSITE', 'BOOSTED_POST_AB_TEST', 'BOOSTED_CALL_NOW',
        'BOOSTED_FB_STORY', 'BOOSTED_IG_STORY',
      ],
      lwiAssetID: { id: page },
      pageID: page,
      scale: 2,
      shouldSkipFetchingCreativeSpec: true,
    }, referer);
    const products = parsed?.data?.lwi?.eligible_product_data?.product_data || [];
    return products.find(p => p.product === goalProduct)?.target_id || null;
  }

  async validate(input, referer) {
    const parsed = await this.gql('LWICometValidationNoticesProviderQuery', docIds().validate, {
      input,
      previous_input: null,
      validate_options: { is_blocking_ads_creation: true },
      scale: 1,
    }, referer);
    const msg = fbErrorMessage(parsed);
    if (msg) return { ok: false, error: msg, hint: hintFor(msg) };
    const notices = parsed?.data?.lwi?.validate_spec || [];
    return { ok: true, notices };
  }

  async create(input, referer) {
    const parsed = await this.gql('LWICometCreateBoostedComponentMutation', docIds().create, { input }, referer);
    const msg = fbErrorMessage(parsed);
    if (msg) return { ok: false, error: msg, hint: hintFor(msg) };
    const comp = parsed?.data?.create_boosted_component;
    const campaignId = comp?.id || comp?.campaign?.id;
    if (!campaignId) return { ok: false, error: 'ميتا ما رجعتش Campaign ID' };
    return { ok: true, campaignId, status: comp?.spec?.boosting_status || null };
  }

  async confirm(input, act, referer) {
    // eslint-disable-next-line no-unused-vars
    const { actor_id, client_mutation_id, external_dependent_ent_id, ...confirmInput } = input;
    const parsed = await this.gql('LWICometPostAdCreationConfirmationDialogOptimizedQuery', docIds().confirm, {
      input: confirmInput,
      paymentAccountID: act,
      __relay_internal__pv__IsSiteBizWebrelayprovider: true,
    }, referer);
    const msg = fbErrorMessage(parsed);
    if (msg) return { ok: false, error: msg };
    return { ok: true };
  }

  async getHtml(url, timeoutMs = 10000) {
    let cur = url;
    let html = '';
    for (let hop = 0; hop < 4; hop++) {
      let res;
      try {
        res = await fetch(cur, {
          headers: this.headers({
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'none',
            'upgrade-insecure-requests': '1',
          }),
          redirect: 'manual',
          dispatcher,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        throw new FbError('تعذر الوصول لميتا: ' + (e.cause?.code || e.message));
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch (_) { /* ignore */ }
        if (!loc) break;
        const next = new URL(loc, cur);
        if (/login|checkpoint|recover|confirmemail/i.test(next.pathname)) {
          throw new FbError('الجلسة انتهت: ميتا حولت الطلب لتسجيل الدخول. اتصل من جديد بكوكيز حديثة.');
        }
        if (!this.trustedHost(next)) throw new FbError('تحويل غير متوقع لدومين خارجي');
        cur = next.href;
        continue;
      }
      html = await res.text();
      break;
    }
    return html;
  }

  /** One Graph API list call with the Ads Manager user token. Throws FbError. */
  async graphList(token, pathWithQuery) {
    const url = `${GRAPH_BASE}/${GRAPH_VERSION}${pathWithQuery}&access_token=${encodeURIComponent(token)}`;
    let res;
    try {
      res = await fetch(url, {
        headers: { accept: 'application/json' },
        dispatcher,
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      throw new FbError('تعذر الاتصال بـ Graph API: ' + (e.cause?.code || e.message));
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { /* handled below */ }
    if (!data || data.error) {
      const err = data?.error;
      const msg = err?.message || `Graph API HTTP ${res.status}`;
      throw new FbError(err?.code ? `${msg} (code ${err.code})` : msg);
    }
    return Array.isArray(data.data) ? data.data : [];
  }

  /**
   * Ad accounts + Pages for the dropdowns. Never throws.
   * Mirrors the original extension exactly: pull the EAAB token out of the
   * Ads Manager HTML, then Graph /me/adaccounts + /me/accounts. No other
   * source — if Graph fails, the lists stay empty and the error is surfaced.
   */
  async fetchAssets(preferredAct) {
    const errors = [];
    const accountsById = new Map();
    const pagesById = new Map();
    const mergeAccounts = list => { for (const a of list || []) if (!accountsById.has(a.id)) accountsById.set(a.id, a); };
    const mergePages = list => { for (const p of list || []) if (!pagesById.has(p.id)) pagesById.set(p.id, p); };

    // 1) Graph API (original extension's method)
    try {
      const html = await this.getHtml(`${adsManagerBase()}/adsmanager/manage/campaigns`, 15000);
      const token = extractAccessToken(html);
      if (!token) {
        throw new FbError('لم يُعثر على Access Token في Ads Manager — تأكد أن كوكيز فيسبوك سليمة، أو أدخل الـ ID يدوياً.');
      }
      const [actRes, pgRes] = await Promise.allSettled([
        this.graphList(token, '/me/adaccounts?fields=name,account_id,currency&limit=200'),
        this.graphList(token, '/me/accounts?fields=name,id&limit=200'),
      ]);
      if (actRes.status === 'fulfilled') mergeAccounts(parseGraphAccounts(actRes.value));
      else errors.push('الحسابات: ' + actRes.reason.message);
      if (pgRes.status === 'fulfilled') mergePages(parseGraphPages(pgRes.value));
      else errors.push('الصفحات: ' + pgRes.reason.message);
    } catch (e) {
      errors.push(e.message);
    }

    const accounts = [...accountsById.values()];
    const accIds = new Set(accounts.map(a => a.id));
    const pages = [...pagesById.values()].filter(p => !accIds.has(p.id));
    // Graph succeeded -> authoritative lists (possibly empty, like the
    // original). Only surface an error when a Graph step actually failed.
    const error = errors.length ? errors[0] : null;
    return { accounts, pages, error };
  }
}

// ─── Options ────────────────────────────────────────────────────────────────
const GOAL_PRODUCT = { '1': 'BOOSTED_POST', '2': 'BOOSTED_PAGELIKE', '3': 'BOOSTED_CTA', '4': 'BOOSTED_WEBSITE' };

function normalizeOptions(raw) {
  const fail = m => { throw new FbError(m); };
  const digits = (v, label, min = 3) => {
    const s = String(v ?? '').trim().replace(/^act_/, '');
    if (!new RegExp(`^\\d{${min},}$`).test(s)) fail(`${label} لازم يكون أرقام فقط`);
    return s;
  };
  const o = {};
  o.act = digits(raw.act, 'Ad Account ID', 6);
  o.page = digits(raw.page, 'Page ID', 5);
  o.country = String(raw.country || '').trim().toUpperCase();
  o.savedAudienceId = String(raw.savedAudienceId || '').trim();
  if (o.savedAudienceId) o.savedAudienceId = digits(o.savedAudienceId, 'Saved Audience ID', 5);
  if (o.country && !/^[A-Z]{2}$/.test(o.country)) fail('كود الدولة غير صحيح');
  if (!o.country && !o.savedAudienceId) fail('اختر دولة أو أدخل Saved Audience ID');
  if (o.country && o.savedAudienceId) o.country = '';

  o.gender = String(raw.gender ?? '0');
  if (!['0', '1', '2'].includes(o.gender)) fail('قيمة الجنس غير صحيحة');
  o.ageMin = parseInt(raw.ageMin, 10) || 18;
  o.ageMax = parseInt(raw.ageMax, 10) || 65;
  if (o.ageMin < 13 || o.ageMax > 65 || o.ageMin > o.ageMax) fail('نطاق السن غير صحيح (13–65 والحد الأدنى ≤ الأقصى)');

  o.goal = String(raw.goal || '1');
  if (!GOAL_PRODUCT[o.goal]) fail('الهدف غير معروف');

  const budget = parseFloat(raw.budget);
  if (!Number.isFinite(budget) || budget < 1) fail('الميزانية اليومية لازم تكون 1 على الأقل');
  if (budget > 10000) fail('الميزانية اليومية كبيرة بشكل مريب — راجعها');
  o.budget = Math.round(budget * 100); // minor units
  o.currency = String(raw.currency || 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(o.currency)) fail('كود العملة غير صحيح');

  o.continuous = !!raw.continuous;
  o.days = parseInt(raw.days, 10) || 4;
  if (!o.continuous && (o.days < 1 || o.days > 90)) fail('عدد الأيام بين 1 و 90');
  o.startDelayMin = Math.max(5, Math.min(parseInt(raw.startDelayMin, 10) || 60, 60 * 24 * 14));

  o.msg = String(raw.msg || '').trim();
  if (!o.msg) fail('نص الإعلان مطلوب');
  if (o.msg.length > 2000) fail('نص الإعلان أطول من 2000 حرف');
  o.storeName = String(raw.storeName || '').trim().slice(0, 100);
  o.website = String(raw.website || '').trim();
  if (o.goal === '4') {
    if (!/^https?:\/\/[^\s]+$/i.test(o.website)) fail('الهدف "زيارات الموقع" يحتاج رابط موقع يبدأ بـ http(s)://');
  }
  o.ignoreNotices = !!raw.ignoreNotices;
  return o;
}

function buildBoostInput(client, opts, imgHashes, targetId) {
  const { act, page, country, gender, ageMin, ageMax, goal, budget, currency, continuous, days, msg,
    storeName, savedAudienceId, startDelayMin, website } = opts;
  const isMessages = goal === '3';
  const startTime = continuous ? null : Math.floor(Date.now() / 1e3) + startDelayMin * 60;

  const targetingObj = {
    genders: gender === '0' ? [0] : [parseInt(gender, 10)],
    age_min: ageMin,
    age_max: ageMax,
    targeting_optimization: 'expansion_all',
    targeting_automation: { advantage_audience: 1 },
    user_age_unknown: true,
  };
  if (country) targetingObj.geo_locations = { countries: [country], location_types: ['home', 'recent'] };
  const targetingSpecString = JSON.stringify(targetingObj);
  const audienceOption = savedAudienceId ? 'SAVED_AUDIENCE' : 'AUTO_TARGETING';
  const abTestAudiences = [{
    audience_option: audienceOption,
    saved_audience_id: savedAudienceId || null,
    targeting_spec_string: targetingSpecString,
  }];

  let adsGoal, objective, ctaObj, publisherPlatforms;
  if (goal === '1') {
    adsGoal = 'POST_ENGAGEMENT'; objective = 'POST_ENGAGEMENT';
    ctaObj = { type: 'LIKE_PAGE', value: { page } }; publisherPlatforms = [];
  } else if (goal === '2') {
    adsGoal = 'GET_PAGE_LIKES'; objective = 'PAGE_LIKES';
    ctaObj = { type: 'LIKE_PAGE', value: { page } }; publisherPlatforms = [];
  } else if (goal === '3') {
    adsGoal = 'GET_MULTI_MESSAGES'; objective = 'MESSAGES';
    ctaObj = { type: 'MESSAGE_PAGE', value: { app_destination: 'MESSENGER' } };
    publisherPlatforms = ['FACEBOOK', 'MESSENGER'];
  } else {
    adsGoal = 'GET_WEBSITE_VISITORS'; objective = 'LINK_CLICKS';
    ctaObj = null; publisherPlatforms = [];
  }

  const adLink = goal === '4' ? website : (isMessages ? `https://facebook.com/${page}` : `https://www.facebook.com/${page}`);
  const isCarousel = imgHashes.length > 1;
  const linkData = { call_to_action: ctaObj, link: adLink, message: msg };
  if (storeName) linkData.name = storeName;
  if (isCarousel) {
    linkData.child_attachments = imgHashes.map(h => {
      const child = { link: adLink, image_hash: h };
      if (storeName) child.name = storeName;
      return child;
    });
    linkData.multi_share_end_card = false;
    linkData.multi_share_optimized = true;
  } else {
    linkData.image_hash = imgHashes[0];
  }

  const creationSpec = {
    ab_test_audiences: abTestAudiences,
    ads_lwi_goal: adsGoal,
    audience_option: audienceOption,
    auto_boost_settings_id: null,
    auto_targeting_sources: [],
    billing_event: 'IMPRESSIONS',
    budget,
    budget_type: 'DAILY_BUDGET',
    currency,
    dayparting_specs: [],
    draft_id: null,
    dsa_beneficiary: '',
    dsa_payor: '',
    duration_in_days: continuous ? -1 : days,
    enable_clo: false,
    impression_id: crypto.randomUUID(),
    is_automatic_goal: false,
    is_budget_flex: false,
    is_gen_ai_media: false,
    is_in_subscription_subsidy: false,
    is_instant_ad: false,
    is_link_click_defaulted_ad: false,
    is_sgc_opted_in: false,
    legacy_ad_account_id: act,
    legacy_entry_point: 'business_content_manager_list_view',
    local_ads_location_page_id: null,
    pacing_type: null,
    partner_app_welcome_message: null,
    pixel_event_type: null,
    pixel_id: null,
    placement_spec: { publisher_platforms: publisherPlatforms },
    regional_regulated_categories: [],
    regulated_categories: [],
    regulated_category: 'NONE',
    retargeting_enabled: false,
    run_continuously: continuous,
    sabr_version: 'v1_v2',
    saved_audience_id: savedAudienceId || null,
    similar_advertiser_budget_recommendation: 0,
    similar_advertiser_conversion_count: 0,
    special_ad_category_countries: [],
    start_time: startTime,
    surface: 'BIZ_WEB',
    targeting_spec_string: targetingSpecString,
    zero_outcomes_budget_recommendation: 0,
    adgroup_specs: [{
      creative: {
        body: msg,
        branded_content: {},
        call_to_action: ctaObj,
        creative_sourcing_spec: {},
        degrees_of_freedom_spec: { degrees_of_freedom_type: 'USER_ENROLLED_LWI_ACO' },
        facebook_branded_content: {},
        instagram_branded_content: {},
        object_story_spec: { link_data: linkData, page_id: page, product_data: [] },
        use_page_actor_override: null,
      },
    }],
    cta_data: isMessages ? null : (ctaObj ? { is_cta_share_post: false, link: adLink, type: ctaObj.type } : null),
    objective,
  };

  if (isMessages) {
    creationSpec.messenger_welcome_message = {
      auto_follow_up: 'مرحباً {{user_first_name}}، هل لديك أي استفسار؟',
      auto_follow_up_message_edited: false,
      ai_generated_icebreaker_toggle_enabled: false,
      call_prompt_message: '',
      greeting: 'أهلاً {{user_first_name}}! كيف يمكننا مساعدتك؟',
      icebreaker_model_version: null,
      icebreakers: ['ما هي خدماتكم؟', 'ما هي الأسعار؟', 'كيف يمكنني الطلب؟'],
      icebreakers_enabled: true,
      image_url: '',
      is_call_prompt_enabled: false,
      lwi_web_ai_generated_icebreakers_enabled: false,
      prefill: 'مرحباً، أريد الاستفسار',
      prefill_enabled: false,
      responses: ['', '', ''],
    };
  }

  return {
    startTime,
    input: {
      boost_id: null,
      creation_spec: creationSpec,
      external_dependent_ent_id: null,
      flow_id: crypto.randomUUID(),
      lwi_asset_id: { id: page },
      manual_review_requested: false,
      page_id: page,
      product: 'BOOSTED_CONSOLIDATED_PRODUCT',
      target_id: targetId,
      actor_id: client.uid,
      client_mutation_id: '1',
    },
  };
}

// ─── Full flow ──────────────────────────────────────────────────────────────
/**
 * images: [{ buffer, filename, mime, w, h }]
 * log(type, msg) — type: inf | ok | wrn | err
 * Never retries the create step (would risk duplicate ads).
 */
async function runBoost(client, opts, images, log) {
  const referer = `${FB_BASE}/latest/posts/published_posts?asset_id=${opts.page}`;

  log('inf', 'تحديث بيانات الجلسة...');
  await client.ensureFresh(opts.act);

  // 1) target id
  log('inf', 'جلب target_id...');
  let targetId = opts.page;
  try {
    const tid = await client.fetchTargetId(opts.page, GOAL_PRODUCT[opts.goal], referer);
    if (tid) { targetId = tid; log('ok', `target_id: ${tid}`); }
    else log('wrn', 'target_id غير موجود — هيتم استخدام page_id');
  } catch (e) {
    log('wrn', 'فشل جلب target_id — هيتم استخدام page_id (' + e.message + ')');
  }

  // 2) images
  const hashes = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    log('inf', `صورة ${i + 1}/${images.length}: رفع...`);
    let hash = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 2 && !hash; attempt++) {
      try {
        hash = await client.uploadImage({ ...img, act: opts.act }, referer);
        if (!hash) lastErr = new Error('ميتا ما رجعتش image_hash');
      } catch (e) {
        lastErr = e;
        if (attempt < 2 && !e.hint) await sleep(1200);
        else break;
      }
    }
    if (hash) { hashes.push(hash); log('ok', `صورة ${i + 1}/${images.length}: تم`); }
    else log('err', `صورة ${i + 1}/${images.length}: ${lastErr?.message || 'فشل الرفع'}`);
    if (i < images.length - 1) await sleep(800);
  }
  if (!hashes.length) return { ok: false, error: 'فشل رفع كل الصور — ما اتعملش إعلان' };
  if (hashes.length < images.length) {
    log('wrn', `${images.length - hashes.length} صورة فشلت — هيكمل بـ ${hashes.length}`);
  }
  if (hashes.length > 1) log('inf', `إعلان كاروسيل (${hashes.length} صور)`);

  // 3) validate
  const { input, startTime } = buildBoostInput(client, opts, hashes, targetId);
  log('inf', 'التحقق قبل الإنشاء...');
  const val = await client.validate(input, referer);
  if (!val.ok) return { ok: false, error: val.error, hint: val.hint };
  if (val.notices.length) {
    const text = val.notices.map(n => n.message || n.title || JSON.stringify(n).slice(0, 160)).join(' | ');
    if (!opts.ignoreNotices) {
      return { ok: false, error: 'ميتا رجّعت ملاحظات قبل الإنشاء: ' + text, notices: val.notices, canIgnore: true };
    }
    log('wrn', 'ملاحظات تم تجاهلها: ' + text);
  } else {
    log('ok', 'التحقق سليم');
  }

  // 4) create (no retry)
  log('inf', 'إنشاء الإعلان...');
  const created = await client.create(input, referer);
  if (!created.ok) return { ok: false, error: created.error, hint: created.hint };
  log('ok', `تم الإنشاء — الحالة: ${created.status || 'CREATING'}`);

  // 5) confirm
  log('inf', 'تأكيد ما بعد الإنشاء...');
  let confirmWarning = null;
  try {
    const conf = await client.confirm(input, opts.act, referer);
    if (conf.ok) log('ok', 'تم التأكيد النهائي');
    else { confirmWarning = conf.error; log('wrn', 'فشل التأكيد النهائي: ' + conf.error); }
  } catch (e) {
    confirmWarning = e.message;
    log('wrn', 'فشل التأكيد النهائي: ' + e.message);
  }

  return { ok: true, campaignId: created.campaignId, startTime, confirmWarning };
}

module.exports = { FbClient, FbError, runBoost, normalizeOptions, imageSize, parseCookies, parseGql, parseAccountsFromHtml, parsePagesFromHtml, extractAccessToken, parseGraphAccounts, parseGraphPages, FB_BASE, GRAPH_BASE };
