'use strict';

const $ = id => document.getElementById(id);

const COUNTRIES = {
  EG: 'مصر', SA: 'السعودية', AE: 'الإمارات', KW: 'الكويت', QA: 'قطر', BH: 'البحرين', OM: 'عُمان',
  IQ: 'العراق', JO: 'الأردن', LB: 'لبنان', SY: 'سوريا', PS: 'فلسطين', YE: 'اليمن', MA: 'المغرب',
  DZ: 'الجزائر', TN: 'تونس', LY: 'ليبيا', SD: 'السودان', US: 'USA', GB: 'UK', TR: 'تركيا',
  DE: 'ألمانيا', FR: 'فرنسا', IT: 'إيطاليا', IN: 'الهند', PK: 'باكستان', ID: 'إندونيسيا',
  NG: 'نيجيريا', ZA: 'جنوب أفريقيا', BR: 'البرازيل',
};
const GOAL_CTA = { '1': 'إعجاب', '2': 'إعجاب بالصفحة', '3': 'إرسال رسالة', '4': 'اعرف المزيد' };
const MANUAL = '__manual';
const MAX_FILES = 10;
const MAX_BYTES = 8 * 1024 * 1024;

let files = [];          // { file, url }
let launching = false;
let connected = false;
let accountsById = {};   // id -> { name, currency }
let pagesById = {};      // id -> { name }

// ─── helpers ────────────────────────────────────────────────────────────────
function say(el, text, cls) { el.textContent = text || ''; el.className = 'msg' + (cls ? ' ' + cls : ''); }

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function log(type, msg) {
  const box = $('log');
  const d = el('div', type, '> ' + msg); // textContent only — Meta/server text never parsed as HTML
  box.appendChild(d);
  box.scrollTop = box.scrollHeight;
  while (box.children.length > 200) box.removeChild(box.firstChild);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON */ }
  if (res.status === 401 && path !== '/api/login') { showLogin(); throw new Error('انتهت جلسة الدخول'); }
  if (!res.ok || !data?.ok) throw new Error(data?.error || `خطأ ${res.status}`);
  return data;
}

// ─── views ──────────────────────────────────────────────────────────────────
function showLogin() {
  $('card-login').classList.remove('hidden');
  $('app').classList.add('hidden');
  ['btn-logout', 'btn-refresh', 'btn-disconnect'].forEach(i => $(i).classList.add('hidden'));
  setConnected(false);
}
function showApp() {
  $('card-login').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('btn-logout').classList.remove('hidden');
}
function setConnected(on, uid) {
  connected = on;
  const chip = $('chip');
  chip.textContent = on ? `متصل · ${uid}` : 'غير متصل';
  chip.className = 'chip ' + (on ? 'on' : 'off');
  $('card-connect').classList.toggle('hidden', on);
  $('btn-refresh').classList.toggle('hidden', !on);
  $('btn-disconnect').classList.toggle('hidden', !on);
  if (!on) { setAssets(null); }
  refreshLaunch();
}
function refreshLaunch() {
  $('btn-launch').disabled = launching || !connected || files.length === 0;
}

// ─── assets (accounts / pages dropdowns) ────────────────────────────────────
function fillSelect(sel, items, placeholder, labelOf) {
  sel.textContent = '';
  const p = el('option', '', placeholder); p.value = '';
  sel.appendChild(p);
  items.forEach(it => { const o = el('option', '', labelOf(it)); o.value = it.id; sel.appendChild(o); });
  const m = el('option', '', 'إدخال يدوي…'); m.value = MANUAL;
  sel.appendChild(m);
}

function setAssets(assets, error) {
  const accounts = assets?.accounts || [];
  const pages = assets?.pages || [];
  accountsById = {}; accounts.forEach(a => { accountsById[a.id] = a; });
  pagesById = {}; pages.forEach(p => { pagesById[p.id] = p; });

  fillSelect($('f-act-sel'), accounts, accounts.length ? '— اختر حساب إعلاني —' : '—', a => a.currency ? `${a.name} · ${a.id} (${a.currency})` : `${a.name} · ${a.id}`);
  fillSelect($('f-page-sel'), pages, pages.length ? '— اختر صفحة —' : '—', p => `${p.name} · ${p.id}`);
  if (accounts.length === 1) $('f-act-sel').value = accounts[0].id;
  if (pages.length === 1) $('f-page-sel').value = pages[0].id;

  // no list available -> go straight to manual entry
  if (!accounts.length) $('f-act-sel').value = MANUAL;
  if (!pages.length) $('f-page-sel').value = MANUAL;

  if (error) say($('assets-msg'), error, 'wrn');
  else if (assets) say($('assets-msg'), `${accounts.length} حساب نشط · ${pages.length} صفحة`, 'ok');
  else say($('assets-msg'), '');
  syncAssetInputs();
  applyAccountCurrency();
  renderPreview();
}

function syncAssetInputs() {
  $('f-act').classList.toggle('hidden', $('f-act-sel').value !== MANUAL);
  $('f-page').classList.toggle('hidden', $('f-page-sel').value !== MANUAL);
}
function applyAccountCurrency() {
  const a = accountsById[$('f-act-sel').value];
  if (a?.currency) $('f-currency').value = a.currency;
}
function getAct() {
  const v = $('f-act-sel').value;
  return (v === MANUAL ? $('f-act').value : v).trim().replace(/^act_/, '');
}
function getPage() {
  const v = $('f-page-sel').value;
  return (v === MANUAL ? $('f-page').value : v).trim();
}
function pageName() {
  return pagesById[getPage()]?.name || '';
}

// ─── init ───────────────────────────────────────────────────────────────────
(function init() {
  const sel = $('f-country');
  for (const [code, name] of Object.entries(COUNTRIES)) {
    const o = el('option', '', `${name} (${code})`); o.value = code; sel.appendChild(o);
  }
  setAssets(null);

  api('/api/status').then(async s => {
    if (!s.authed) return showLogin();
    showApp();
    setConnected(s.connected, s.uid);
    if (s.connected) await loadAssets();
  }).catch(showLogin);
})();

async function loadAssets() {
  say($('assets-msg'), 'جاري تحميل الحسابات والصفحات...');
  try {
    const r = await api('/api/assets');
    setAssets(r.assets, r.assetsError);
  } catch (e) { setAssets(null, e.message); }
}

// ─── login / logout / connect ───────────────────────────────────────────────
async function doLogin() {
  try {
    await api('/api/login', { password: $('app-pass').value });
    $('app-pass').value = '';
    say($('login-msg'), '');
    const s = await api('/api/status');
    showApp();
    setConnected(s.connected, s.uid);
    if (s.connected) await loadAssets();
  } catch (e) { say($('login-msg'), e.message, 'err'); }
}
$('btn-login').onclick = doLogin;
$('app-pass').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
$('btn-logout').onclick = async () => {
  try { await api('/api/logout', {}); } catch (_) { /* ignore */ }
  showLogin();
};

$('btn-connect').onclick = async () => {
  const btn = $('btn-connect');
  btn.disabled = true;
  say($('connect-msg'), 'جاري الاتصال وتحميل الحسابات...');
  try {
    const r = await api('/api/connect', { cookies: $('f-cookies').value, userAgent: $('f-ua').value });
    $('f-cookies').value = ''; // don't keep secrets in the DOM after use
    say($('connect-msg'), '');
    setConnected(true, r.uid);
    setAssets(r.assets, r.assetsError);
  } catch (e) {
    say($('connect-msg'), e.message, 'err');
  } finally { btn.disabled = false; }
};
$('btn-refresh').onclick = loadAssets;
$('btn-disconnect').onclick = async () => {
  try { await api('/api/disconnect', {}); } catch (_) { /* ignore */ }
  setConnected(false);
};

// ─── form interactions ──────────────────────────────────────────────────────
function syncForm() {
  const saved = $('f-saved').value.trim();
  $('f-country').disabled = !!saved;
  if (saved) $('f-country').value = '';
  $('f-saved').disabled = !!$('f-country').value;
  $('f-days').disabled = $('f-cont').checked;
  $('f-delay').disabled = $('f-cont').checked;
  $('row-website').classList.toggle('hidden', $('f-goal').value !== '4');
}
$('f-act-sel').addEventListener('change', () => { syncAssetInputs(); applyAccountCurrency(); renderPreview(); });
$('f-page-sel').addEventListener('change', () => { syncAssetInputs(); renderPreview(); });

['f-saved', 'f-country', 'f-cont', 'f-goal'].forEach(id => {
  $(id).addEventListener('input', syncForm);
  $(id).addEventListener('change', syncForm);
});
['f-act', 'f-page', 'f-goal', 'f-country', 'f-gender', 'f-amin', 'f-amax', 'f-saved', 'f-website', 'f-budget',
  'f-currency', 'f-days', 'f-delay', 'f-cont', 'f-msg', 'f-name'].forEach(id => {
  $(id).addEventListener('input', renderPreview);
  $(id).addEventListener('change', renderPreview);
});
syncForm();

// ─── images ─────────────────────────────────────────────────────────────────
function renderThumbs() {
  const box = $('thumbs');
  box.textContent = '';
  files.forEach((it, i) => {
    const d = el('div', 'thumb');
    const img = el('img'); img.src = it.url; img.alt = '';
    const x = el('button', '', '×'); x.type = 'button'; x.title = 'حذف';
    x.onclick = () => { URL.revokeObjectURL(it.url); files.splice(i, 1); renderThumbs(); };
    d.append(img, x);
    box.appendChild(d);
  });
  refreshLaunch();
  renderPreview();
}
$('btn-pick').onclick = () => $('f-files').click();
$('f-files').onchange = () => {
  const picked = Array.from($('f-files').files || []);
  $('f-files').value = '';
  for (const f of picked) {
    if (files.length >= MAX_FILES) { log('wrn', `الحد الأقصى ${MAX_FILES} صور`); break; }
    if (!/^image\/(jpeg|png)$/.test(f.type)) { log('wrn', `تم تجاهل "${f.name}" — JPG/PNG فقط`); continue; }
    if (f.size > MAX_BYTES) { log('wrn', `تم تجاهل "${f.name}" — أكبر من 8MB`); continue; }
    files.push({ file: f, url: URL.createObjectURL(f) });
  }
  renderThumbs();
};

// ─── preview ────────────────────────────────────────────────────────────────
function renderPreview() {
  const goal = $('f-goal').value;
  const name = pageName() || (getPage() ? `صفحة ${getPage()}` : 'اسم الصفحة');
  const msg = $('f-msg').value.trim();
  const headline = $('f-name').value.trim();
  const box = $('preview');
  box.textContent = '';

  const head = el('div', 'fb-head');
  head.appendChild(el('div', 'fb-av', (name.trim()[0] || 'P').toUpperCase()));
  const meta = el('div');
  meta.append(el('div', 'fb-name', name), el('div', 'fb-sub', 'ممول · 🌐'));
  head.appendChild(meta);
  box.appendChild(head);

  box.appendChild(el('div', 'fb-text' + (msg ? '' : ' empty'), msg || 'نص الإعلان هيظهر هنا...'));

  if (files.length > 1) {
    const car = el('div', 'fb-car');
    files.forEach(it => {
      const c = el('div', 'c');
      const img = el('img'); img.src = it.url; img.alt = '';
      c.append(img, el('div', 't', headline || ' '));
      car.appendChild(c);
    });
    box.appendChild(car);
  } else {
    const media = el('div', 'fb-media');
    if (files.length === 1) { const img = el('img'); img.src = files[0].url; img.alt = ''; media.appendChild(img); }
    else media.appendChild(el('div', 'fb-ph', 'الصورة هتظهر هنا'));
    box.appendChild(media);
  }

  const cta = el('div', 'fb-cta');
  cta.append(el('div', 'h', headline || name), el('div', 'b', GOAL_CTA[goal] || 'المزيد'));
  box.appendChild(cta);

  // summary
  const budget = parseFloat($('f-budget').value) || 0;
  const cur = ($('f-currency').value || 'USD').toUpperCase();
  const cont = $('f-cont').checked;
  const days = parseInt($('f-days').value, 10) || 0;
  const country = $('f-country').value;
  const saved = $('f-saved').value.trim();
  const rows = [
    ['الميزانية', `${budget} ${cur} / يوم`],
    ['المدة', cont ? 'مستمر' : `${days} يوم`],
    ['الإجمالي التقريبي', cont ? '—' : `${(budget * days).toFixed(2)} ${cur}`],
    ['الجمهور', saved ? `Saved ${saved}` : (country ? COUNTRIES[country] : '—')],
    ['السن', `${$('f-amin').value || 18}–${$('f-amax').value || 65}`],
    ['الصور', String(files.length)],
  ];
  const ul = $('summary');
  ul.textContent = '';
  rows.forEach(([k, v]) => {
    const li = el('li');
    li.append(document.createTextNode(k + ': '), el('b', '', v));
    ul.appendChild(li);
  });
}
renderPreview();

// ─── launch ─────────────────────────────────────────────────────────────────
function collect() {
  return {
    act: getAct(),
    page: getPage(),
    goal: $('f-goal').value,
    country: $('f-country').value,
    savedAudienceId: $('f-saved').value.trim(),
    gender: $('f-gender').value,
    ageMin: $('f-amin').value,
    ageMax: $('f-amax').value,
    budget: $('f-budget').value,
    currency: $('f-currency').value.trim(),
    continuous: $('f-cont').checked,
    days: $('f-days').value,
    startDelayMin: $('f-delay').value,
    msg: $('f-msg').value.trim(),
    storeName: $('f-name').value.trim(),
    website: $('f-website').value.trim(),
    ignoreNotices: $('f-ignore').checked,
  };
}

function clientCheck(p) {
  if (!/^\d{6,}$/.test(p.act)) return 'اختر الحساب الإعلاني (أو أدخل ID أرقام فقط)';
  if (!/^\d{5,}$/.test(p.page)) return 'اختر الصفحة (أو أدخل ID أرقام فقط)';
  if (!p.country && !p.savedAudienceId) return 'اختر دولة أو أدخل Saved Audience ID';
  if (!p.msg) return 'نص الإعلان مطلوب';
  if (!(parseFloat(p.budget) >= 1)) return 'الميزانية لازم تكون 1 على الأقل';
  if (p.goal === '4' && !/^https?:\/\//i.test(p.website)) return 'أدخل رابط الموقع (http/https)';
  if (!files.length) return 'اختر صورة واحدة على الأقل';
  return null;
}

$('btn-launch').onclick = async () => {
  if (launching) return;
  const p = collect();
  const bad = clientCheck(p);
  if (bad) return log('err', bad);

  const acct = accountsById[p.act];
  const summary = [
    `الحساب: ${acct ? acct.name : p.act}`,
    `الصفحة: ${pageName() || p.page}`,
    `الميزانية: ${p.budget} ${p.currency.toUpperCase()} / يوم`,
    p.country ? `الدولة: ${p.country}` : `Saved Audience: ${p.savedAudienceId}`,
    p.continuous ? 'تشغيل مستمر' : `${p.days} يوم — يبدأ بعد ${p.startDelayMin} دقيقة`,
    `عدد الصور: ${files.length}`,
  ].join('\n');
  if (!confirm('تأكيد جدولة الإعلان؟\n\n' + summary)) return;

  launching = true;
  refreshLaunch();
  $('btn-launch').textContent = '⏳ جاري التنفيذ...';

  const fd = new FormData();
  fd.append('params', JSON.stringify(p));
  files.forEach(it => fd.append('images', it.file, it.file.name));

  try {
    const res = await fetch('/api/boost', { method: 'POST', body: fd, credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); throw new Error('انتهت جلسة الدخول'); }
    const ctype = res.headers.get('content-type') || '';
    if (!ctype.includes('ndjson')) {
      let data = null;
      try { data = await res.json(); } catch (_) { /* ignore */ }
      throw new Error(data?.error || `خطأ ${res.status}`);
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let final = null;
    const handle = line => {
      if (!line.trim()) return;
      let o; try { o = JSON.parse(line); } catch (_) { return; }
      if (o.t === 'log') log(o.type, o.msg);
      else if (o.t === 'done') final = o;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
    }
    handle(buf);

    if (!final) {
      log('err', 'انقطع الاتصال قبل ما النتيجة توصل — راجع مركز الإعلانات قبل ما تعيد المحاولة عشان ما يتكررش الإعلان');
    } else if (final.ok) {
      log('ok', `✅ تمت الجدولة — Campaign ID: ${final.campaignId}`);
      if (final.startTime) log('ok', 'يبدأ: ' + new Date(final.startTime * 1000).toLocaleString('ar-EG'));
      else log('ok', 'تشغيل مستمر من الآن');
      if (final.confirmWarning) log('wrn', 'الإعلان اتنشأ لكن خطوة التأكيد فشلت — راجعه في مركز الإعلانات');
    } else {
      log('err', final.error || 'فشل غير معروف');
      if (final.hint) log('wrn', final.hint);
      if (final.canIgnore) log('wrn', 'لو عايز تكمل رغم الملاحظات فعّل "تجاهل ملاحظات ميتا" وأعد المحاولة');
    }
  } catch (e) {
    log('err', e.message);
  } finally {
    launching = false;
    $('btn-launch').textContent = '🚀 جدولة الإعلان';
    refreshLaunch();
  }
};
