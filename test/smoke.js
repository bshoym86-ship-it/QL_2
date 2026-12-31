'use strict';
// Smoke test against a fake Meta server (no real Meta calls).
const http = require('http');
const assert = require('assert');

const seen = [];
const graphSeen = [];
const MOCK_TOKEN = 'EAABmockToken1234567890abcdef';
let notices = [];
let createError = false;

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1');
    if (req.method === 'GET') {
      const url = new URL(req.url, 'http://mock');
      // Graph API (called with the extracted token, no cookies)
      if (url.pathname.startsWith('/v19.0/me/')) {
        graphSeen.push(url.pathname);
        if (url.searchParams.get('access_token') !== MOCK_TOKEN) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { message: 'Invalid OAuth access token', code: 190 } }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (url.pathname === '/v19.0/me/adaccounts') {
          return res.end(JSON.stringify({ data: [
            { name: 'Main Ad Account', account_id: '555000111', currency: 'EGP' },
            { name: 'Second Account', account_id: '555000222', currency: 'USD' },
          ] }));
        }
        return res.end(JSON.stringify({ data: [{ id: '261234567890123', name: 'Main Page' }] }));
      }
      if (!/xs=GOOD/.test(req.headers.cookie || '')) { res.writeHead(302, { location: '/login/?next=1' }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html>["DTSGInitialData",[],{"token":"NAabc:123"}] ["LSD",[],{"token":"lsdTok"}] "USER_ID":"1000111" '
        + `<script>window.adAccountTokens={"act_555000111":"${MOCK_TOKEN}"};</script></html>`);
    }
    const m = body.match(/fb_api_req_friendly_name(?:"\r\n\r\n|=)([A-Za-z]+)/);
    const name = m && m[1];
    seen.push(name);
    const send = o => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('for (;;);' + JSON.stringify(o)); };
    switch (name) {
      case 'LWIBizWebProductPickerViewQuery':
        return send({ data: { lwi: { eligible_product_data: { product_data: [{ product: 'BOOSTED_POST', target_id: 'T99' }] } } } });
      case 'LWICometAdAccountUploadImageMutation':
        return send({ data: { ad_account_upload_image: { image: { image_hash: 'hash' + seen.length } } } });
      case 'LWICometValidationNoticesProviderQuery':
        return send({ data: { lwi: { validate_spec: notices } } });
      case 'LWICometCreateBoostedComponentMutation':
        if (createError) return send({ error: 1357004, errorSummary: 'Something went wrong' });
        return send({ data: { create_boosted_component: { id: 'CAMP1', spec: { boosting_status: 'CREATING' } } } });
      case 'LWICometPostAdCreationConfirmationDialogOptimizedQuery':
        return send({ data: { payment_account: { ad_account: { id: '1' } } } });
      default:
        return send({ errors: [{ message: 'unknown ' + name }] });
    }
  });
});

function png(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}

(async () => {
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  process.env.FB_BASE = `http://127.0.0.1:${mock.address().port}`;
  process.env.GRAPH_BASE = `http://127.0.0.1:${mock.address().port}`;
  process.env.APP_PASSWORD = 'pw-test';
  const app = require('../server');
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  let cookie = '';
  const call = async (path, opt = {}) => {
    const res = await fetch(base + path, { ...opt, headers: { ...(opt.headers || {}), cookie } });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return res;
  };
  const jpost = (p, o) => call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) });
  const params = { act: '123456789', page: '555555', goal: '1', country: 'EG', gender: '0', ageMin: 18, ageMax: 65,
    budget: '3', currency: 'USD', days: 4, msg: 'hello', startDelayMin: 60 };
  const boost = async (p, n = 1) => {
    const fd = new FormData();
    fd.append('params', JSON.stringify(p));
    for (let i = 0; i < n; i++) fd.append('images', new Blob([png(300, 200)], { type: 'image/png' }), `a${i}.png`);
    const res = await call('/api/boost', { method: 'POST', body: fd });
    const text = await res.text();
    if (!(res.headers.get('content-type') || '').includes('ndjson')) return { status: res.status, json: JSON.parse(text) };
    const lines = text.trim().split('\n').map(l => JSON.parse(l));
    return { status: res.status, lines, done: lines.find(l => l.t === 'done') };
  };

  // auth
  assert.strictEqual((await call('/api/connect', { method: 'POST' })).status, 401);
  assert.strictEqual((await jpost('/api/login', { password: 'nope' })).status, 401);
  assert.strictEqual((await jpost('/api/login', { password: 'pw-test' })).status, 200);

  // connect: bad cookies / expired session / good
  assert.strictEqual((await jpost('/api/connect', { cookies: 'foo=bar' })).status, 400);
  let r = await jpost('/api/connect', { cookies: 'c_user=1000111; xs=BAD' });
  assert.strictEqual(r.status, 400); console.log('expired session ->', (await r.json()).error);
  r = await jpost('/api/connect', { cookies: 'c_user=1000111; xs=GOOD' });
  assert.strictEqual(r.status, 200);
  const connectJson = await r.json();
  assert.strictEqual(connectJson.uid, '1000111');
  // assets via Graph API (original extension's method): token from Ads Manager HTML
  assert.deepStrictEqual(graphSeen.sort(), ['/v19.0/me/accounts', '/v19.0/me/adaccounts']);
  assert.strictEqual(connectJson.assets.accounts.length, 2);
  assert.deepStrictEqual(connectJson.assets.accounts[0], { id: '555000111', name: 'Main Ad Account', currency: 'EGP' });
  assert.strictEqual(connectJson.assets.accounts[1].currency, 'USD');
  assert.deepStrictEqual(connectJson.assets.pages, [{ id: '261234567890123', name: 'Main Page' }]);
  assert.ok(!connectJson.assetsError, 'no assetsError expected: ' + connectJson.assetsError);
  console.log('assets (graph) ->', JSON.stringify(connectJson.assets));

  // bad input
  let b = await boost({ ...params, budget: '0' });
  assert.strictEqual(b.status, 400);

  // success, single image
  seen.length = 0;
  b = await boost(params);
  assert.ok(b.done.ok, JSON.stringify(b.done));
  assert.strictEqual(b.done.campaignId, 'CAMP1');
  console.log('flow ->', seen.join(' > '));
  assert.deepStrictEqual(seen, ['LWIBizWebProductPickerViewQuery', 'LWICometAdAccountUploadImageMutation',
    'LWICometValidationNoticesProviderQuery', 'LWICometCreateBoostedComponentMutation',
    'LWICometPostAdCreationConfirmationDialogOptimizedQuery']);

  // carousel
  seen.length = 0;
  b = await boost(params, 3);
  assert.ok(b.done.ok);
  assert.strictEqual(seen.filter(x => x === 'LWICometAdAccountUploadImageMutation').length, 3);

  // notices block unless ignored
  notices = [{ message: 'Policy warning' }];
  seen.length = 0;
  b = await boost(params);
  assert.ok(!b.done.ok && b.done.canIgnore);
  assert.ok(!seen.includes('LWICometCreateBoostedComponentMutation'), 'must not create when blocked');
  b = await boost({ ...params, ignoreNotices: true });
  assert.ok(b.done.ok);
  notices = [];

  // Meta-level error object
  createError = true;
  b = await boost(params);
  assert.ok(!b.done.ok); console.log('error ->', b.done.error);
  createError = false;

  // non-image rejected
  const fd = new FormData(); fd.append('params', JSON.stringify(params));
  fd.append('images', new Blob(['not an image'], { type: 'image/png' }), 'x.png');
  assert.strictEqual((await call('/api/boost', { method: 'POST', body: fd })).status, 400);

  // cross-origin POST rejected
  const x = await fetch(base + '/api/disconnect', { method: 'POST', headers: { origin: 'https://evil.example', cookie } });
  assert.strictEqual(x.status, 403);

  console.log('ALL OK');
  srv.close(); mock.close(); process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
