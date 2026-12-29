// v30 feature test for the static catalog site (headless Chromium via Playwright).
// Run:  node tests/features_v30.mjs
// Serves the site on 127.0.0.1:8796, stubs HTMLAudioElement (no real audio fetched),
// and walks every new v30 feature end to end. Exits non-zero when any check fails.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8796;
const URL = `http://127.0.0.1:${PORT}/`;
const fails = [];
let total = 0;
const ok = (cond, msg) => { total++; if (!cond) fails.push(msg); console.log((cond ? 'ok   ' : 'FAIL ') + msg); };
const deepEq = (a, b) => { try { assert.deepStrictEqual(a, b); return true; } catch { return false; } };
const fa = s => String(s).replace(/[0-9]/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]).replace(/\./g, '٫');
const mmss = s => { const r = Math.round(s); return fa(`${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`); };

const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1', '--directory', ROOT], { stdio: 'ignore' });
const stopServer = () => { try { server.kill(); } catch {} };
process.on('exit', stopServer);

const probe = () => new Promise(res => {
  const r = http.get(URL, s => { s.resume(); s.on('end', () => res(s.statusCode === 200)); });
  r.on('error', () => res(false));
});
let up = false;
for (let i = 0; i < 60; i++) { if (await probe()) { up = true; break; } await new Promise(r => setTimeout(r, 100)); }
if (!up) { console.error('could not reach ' + URL); stopServer(); process.exit(2); }

// ---------- fake audio + network spy ----------
function fakeAudioInit() {
  class FakeAudio extends EventTarget {
    constructor() {
      super();
      this._src = ''; this.currentTime = 0; this.duration = NaN;
      this.paused = true; this.playbackRate = 1; this._t = 0;
      window.__lastAudio = this;
    }
    set src(v) {
      this._src = v; window.__src = v;
      window.__srcLog = window.__srcLog || []; window.__srcLog.push(String(v));
      clearTimeout(this._t);
      this._t = setTimeout(() => { this.duration = 1000; this.dispatchEvent(new Event('loadedmetadata')); }, 0);
    }
    get src() { return this._src; }
    play() { this.paused = false; window.__plays = (window.__plays || 0) + 1; this.dispatchEvent(new Event('play')); return Promise.resolve(); }
    pause() { if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')); } }
    load() {}
    removeAttribute() { this._src = ''; }
  }
  window.Audio = FakeAudio;
}
function netSpyInit() {
  window.__net = [];
  try {
    const f = window.fetch;
    if (f) window.fetch = function (...a) { window.__net.push('fetch:' + String(a[0])); return f.apply(this, a); };
  } catch {}
  try {
    const xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u, ...r) { window.__net.push('xhr:' + String(u)); return xo.call(this, m, u, ...r); };
  } catch {}
  try {
    if (navigator.sendBeacon) {
      const sb = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (u, ...r) { window.__net.push('beacon:' + String(u)); return sb(u, ...r); };
    }
  } catch {}
  try {
    const WS = window.WebSocket;
    if (WS) window.WebSocket = class extends WS { constructor(u, ...r) { window.__net.push('ws:' + String(u)); super(u, ...r); } };
  } catch {}
}

const browser = await chromium.launch();

async function newCtx(opts = {}, initScripts = []) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true, ...opts });
  const page = await ctx.newPage();
  const errors = [], requests = [], dialogs = [];
  let dialogHandler = async d => { await d.accept(); };
  page.on('pageerror', e => errors.push('pageerror: ' + String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('request', r => {
    const u = r.url();
    if (!u.startsWith(URL) && !u.startsWith('blob:') && !u.startsWith('data:')) requests.push(u);
  });
  page.on('dialog', async d => {
    dialogs.push({ type: d.type(), message: d.message(), defaultValue: d.type() === 'prompt' ? d.defaultValue() : undefined });
    try { await dialogHandler(d); } catch { try { await d.dismiss(); } catch {} }
  });
  await page.addInitScript(fakeAudioInit);
  await page.addInitScript(netSpyInit);
  for (const s of initScripts) await ctx.addInitScript(s);
  return { ctx, page, errors, requests, dialogs, setDialog: fn => { dialogHandler = fn; } };
}

async function finishCtx(c, label) {
  const extReq = c.requests.slice();
  let net = [];
  try { net = await c.page.evaluate(() => window.__net || []); } catch {}
  const extNet = net.filter(u => !u.includes('127.0.0.1'));
  ok(extReq.length === 0, `[${label}] no external page requests${extReq.length ? ': ' + extReq.slice(0, 3).join(' ') : ''}`);
  ok(extNet.length === 0, `[${label}] no script network calls${extNet.length ? ': ' + extNet.slice(0, 3).join(' ') : ''}`);
  ok(c.errors.length === 0, `[${label}] no page/console errors${c.errors.length ? ': ' + c.errors.slice(0, 3).join(' | ') : ''}`);
  await c.ctx.close();
}

const getU = page => page.evaluate(() => JSON.parse(localStorage.getItem('morur-user') || 'null'));
const txt = (page, sel) => page.locator(sel).first().textContent();
async function nav(page, hash, kind) {
  await page.evaluate(h => { location.hash = h; }, hash);
  if (kind) await page.waitForFunction(k => typeof CUR !== 'undefined' && CUR.kind === k, kind);
  await page.waitForTimeout(60);
}
async function playFirstPbtn(page) {
  await page.waitForSelector('.pbtn');
  await page.locator('.pbtn').first().click();
  await page.waitForFunction(() => !!window.__src);
  await page.waitForTimeout(40);
}
async function waitSrc(page, kind, val, timeout = 5000) {
  try {
    await page.waitForFunction(([k, v]) => {
      const s = window.__src || '';
      return k === 'eq' ? s === v : k === 'starts' ? s.startsWith(v) : s.endsWith(v);
    }, [kind, val], { timeout });
    return true;
  } catch { return false; }
}
async function archiveUrlFor(page, slug, fname) {
  return page.evaluate(([s, f]) => { const b = BOOKS.find(x => x.slug === s); return aur(b, f); }, [slug, fname]);
}

// =====================================================================
// 1. routes + storage (fresh context)
// =====================================================================
{
  console.log('\n== routes + storage ==');
  const c = await newCtx();
  const { page } = c;
  // create a list first so a real #/list/<id> route exists
  await page.goto(URL + '#/lists');
  await page.waitForSelector('#newListName');
  await page.locator('#newListName').fill('فهرست آزمایشی');
  await page.locator('#newListBtn').click();
  await page.waitForFunction(() => {
    const u = JSON.parse(localStorage.getItem('morur-user') || 'null');
    return !!(u && u.lists && u.lists.length === 1);
  });
  await page.waitForTimeout(80);
  const u0 = await getU(page);
  ok(u0 && u0.lists && u0.lists.length === 1, 'list created before route sweep');
  const listHash = '#/list/' + u0.lists[0].id;
  ok((await page.locator(`a.tcard[href="${listHash}"]`).count()) === 1, 'new list appears as card on lists page');

  const routes = [
    ['', 'مرور'],
    ['#/vulture', null],
    ['#/dawn', null],
    ['#/inhuman-power', null],
    ['#/topics', null],
    ['#/topic/capital', null],
    ['#/authors', null],
    ['#/author/mike-davis', null],
    ['#/lists', null],
    [listHash, 'فهرست آزمایشی'],
    ['#/starred', null],
    ['#/stats', null],
  ];
  for (const [hash, h1Expect] of routes) {
    const eb = c.errors.length;
    const label = hash || '#/';
    await page.goto(URL + hash);
    await page.waitForSelector('#app h1');
    await page.waitForTimeout(120);
    const h1 = ((await page.locator('#app h1').first().textContent().catch(() => '')) || '').trim();
    ok(h1.length > 0, `route ${label} renders an h1 (${h1.slice(0, 26)})`);
    if (h1Expect) ok(h1.includes(h1Expect), `route ${label} h1 matches «${h1Expect}»`);
    const vers = page.locator('.ver');
    ok((await vers.count()) === 1 && (await vers.textContent()).includes('نسخه ۳۵'), `route ${label} shows single v33 footer`);
    ok((await page.title()).trim().length > 0, `route ${label} sets document.title`);
    ok(c.errors.length === eb, `route ${label} no console/page errors${c.errors.length > eb ? ': ' + c.errors.slice(eb).join(' | ') : ''}`);
  }
  // unknown route falls back home
  await page.goto(URL + '#/does-not-exist');
  await page.waitForSelector('#app h1');
  ok((await txt(page, '#app h1')).includes('مرور'), 'unknown route falls back to home');

  // storage shape + hygiene
  const keys = await page.evaluate(() => Object.keys(localStorage).sort());
  ok(keys.every(k => ['morur-user','fs-size','morur-theme','morur-side'].includes(k)), 'localStorage only holds morur-user (+ optional fs-size, morur-theme, morur-side): ' + keys.join(','));
  ok(keys.includes('morur-user'), 'morur-user key exists after mutation');
  const u = await getU(page);
  ok(deepEq(Object.keys(u).sort(), ['done', 'lists', 'pos', 'rate', 'star', 'stats', 'v']), 'morur-user top-level shape: ' + Object.keys(u).join(','));
  ok(u.v === 1, 'morur-user.v === 1');
  ok(u.star && typeof u.star === 'object' && !Array.isArray(u.star), 'star is an object');
  ok(Array.isArray(u.lists) && u.lists.length === 1 && typeof u.lists[0].id === 'string' && typeof u.lists[0].name === 'string' && Array.isArray(u.lists[0].slugs) && typeof u.lists[0].ts === 'number', 'lists entry has {id,name,slugs,ts}');
  ok(u.done && typeof u.done === 'object' && !Array.isArray(u.done), 'done is an object');
  ok(u.pos && typeof u.pos === 'object' && !Array.isArray(u.pos), 'pos is an object');
  ok(typeof u.rate === 'number' && u.rate >= 0.5 && u.rate <= 2.5, 'rate is a number in [0.5, 2.5]');
  ok(u.stats && typeof u.stats === 'object' && u.stats.days && typeof u.stats.days === 'object', 'stats.days is an object');

  // font-size button is the only other localStorage writer allowed
  await page.locator('#fsMore').click();
  await page.waitForTimeout(30);
  const keys2 = await page.evaluate(() => Object.keys(localStorage).sort());
  ok(keys2.every(k => ['morur-user','fs-size','morur-theme','morur-side'].includes(k)) && keys2.includes('fs-size') && keys2.includes('morur-user'), 'font button writes only fs-size (plus allowed keys) alongside morur-user: ' + keys2.join(','));
  ok((await page.evaluate(() => localStorage.getItem('fs-size'))) === '19', 'fs-size incremented from 18 to 19');
  const uAfterFs = await getU(page);
  ok(deepEq(uAfterFs, u), 'font-size change does not alter morur-user');

  // list page content + unknown list
  await page.goto(URL + listHash);
  await page.waitForSelector('#app h1');
  await page.waitForTimeout(80);
  ok((await txt(page, '#app h1')).trim() === 'فهرست آزمایشی', 'created list page h1 is the list name');
  ok((await txt(page, '#app')).includes('هنوز کتابی ندارد'), 'empty list shows empty message');
  await page.goto(URL + '#/list/nope-nope');
  await page.waitForSelector('#app .back');
  ok((await txt(page, '#app')).includes('این فهرست پیدا نشد'), 'unknown list id shows not-found message');
  ok((await page.locator('#app .back').getAttribute('href')) === '#/lists', 'unknown list links back to lists');

  await finishCtx(c, 'routes');
}

// =====================================================================
// 2. legacy migration + corrupt storage (fresh context)
// =====================================================================
{
  console.log('\n== legacy migration ==');
  const c = await newCtx({}, [() => {
    try {
      if (!localStorage.getItem('morur-user')) {
        localStorage.setItem('morur-pos', JSON.stringify({ s: 'vulture', ci: 1, pi: 0, t: 42 }));
        localStorage.setItem('morur-rate', '1.5');
        localStorage.setItem('fs-size', '19');
      }
    } catch {}
  }]);
  const { page } = c;
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.pbtn');
  await page.waitForTimeout(120);
  const u = await getU(page);
  ok(!!(u && u.pos && u.pos.vulture) && u.pos.vulture.ci === 1 && u.pos.vulture.pi === 0 && u.pos.vulture.t === 42 && typeof u.pos.vulture.ts === 'number', 'old morur-pos migrated to morur-user.pos with ts');
  ok(u.rate === 1.5, 'old morur-rate migrated to morur-user.rate');
  ok((await page.evaluate(() => localStorage.getItem('morur-pos'))) === null, 'old morur-pos key removed');
  ok((await page.evaluate(() => localStorage.getItem('morur-rate'))) === null, 'old morur-rate key removed');
  ok((await page.evaluate(() => localStorage.getItem('fs-size'))) === '19', 'fs-size key kept as is');
  ok((await page.evaluate(() => document.documentElement.style.fontSize)) === '19px', 'font size applied from fs-size');
  ok((await txt(page, '#bRate')).startsWith('۱٫۵'), 'migrated rate shown on #bRate');
  ok(await page.locator('#bar').isVisible(), 'bar shows resume for migrated position');
  const rb = page.locator('#app [data-resume="vulture"]');
  ok((await rb.count()) === 1 && (await rb.textContent()).includes('ادامه از') && (await rb.textContent()).includes(mmss(42)), 'book page resume button shows migrated time (0:42)');

  // corrupt json tolerated
  const eb = c.errors.length;
  await page.evaluate(() => localStorage.setItem('morur-user', '{not json'));
  await page.reload();
  await page.waitForSelector('.pbtn');
  await page.waitForTimeout(120);
  ok(c.errors.length === eb, 'corrupt morur-user does not throw' + (c.errors.length > eb ? ': ' + c.errors.slice(eb).join(' | ') : ''));
  ok(await page.locator('#bar').isHidden(), 'corrupt store falls back to defaults (no resume bar)');
  await finishCtx(c, 'migration');
}

// =====================================================================
// 3. stars
// =====================================================================
{
  console.log('\n== stars ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL);
  await page.waitForSelector('.card');
  const homeStar = page.locator('#shelves [data-star="vulture"]').first();
  await homeStar.click();
  await page.waitForTimeout(80);
  const h = await page.evaluate(() => location.hash);
  ok(h === '' || h === '#/', 'star click on home card does not navigate');
  let u = await getU(page);
  ok(u.star.vulture === 1, 'home card star writes U.star.vulture');
  ok(await homeStar.evaluate(el => el.classList.contains('on') && el.getAttribute('aria-pressed') === 'true' && !!el.querySelector('use[href="#i-star"]') && !/[★☆]/.test(el.textContent)), 'home star button shows on/i-star/aria-pressed');
  await page.reload();
  await page.waitForSelector('.card');
  ok(await page.locator('#shelves [data-star="vulture"]').first().evaluate(el => el.classList.contains('on') && el.getAttribute('aria-pressed') === 'true'), 'home star persists after reload');

  await page.goto(URL + '#/starred');
  await page.waitForSelector('#app h1');
  await page.waitForTimeout(80);
  ok((await txt(page, '#app h1')).trim() === 'ستاره‌دار', 'starred page h1');
  ok((await page.locator('#app .card[href="#/vulture"]').count()) === 1, 'starred page lists the starred book');
  ok(await page.locator('#app [data-star="vulture"]').evaluate(el => el.classList.contains('on')), 'starred page star button is on');

  // star from book page
  await page.goto(URL + '#/dawn');
  await page.waitForSelector('.ch');
  const sideStar = page.locator('.sideacts [data-star="dawn"]');
  ok((await sideStar.textContent()).trim() === 'ستاره' && await sideStar.evaluate(el => !!el.querySelector('use[href="#i-star"]') && el.getAttribute('aria-pressed') === 'false'), 'book page star label initially ستاره + i-star');
  await sideStar.click();
  await page.waitForTimeout(60);
  u = await getU(page);
  ok(u.star.dawn === 1, 'book page star writes U.star.dawn');
  ok((await sideStar.textContent()).trim() === 'ستاره‌دار' && await sideStar.evaluate(el => el.classList.contains('on') && el.getAttribute('aria-pressed') === 'true'), 'book page star label switches to ستاره‌دار + on');
  await page.reload();
  await page.waitForSelector('.ch');
  ok((await page.locator('.sideacts [data-star="dawn"]').textContent()).trim() === 'ستاره‌دار', 'book page star persists after reload');

  await page.goto(URL + '#/starred');
  await page.waitForSelector('#app h1');
  await page.waitForTimeout(60);
  ok((await page.locator('#app .card').count()) === 2, 'starred page lists both starred books');

  // unstar from starred page
  await page.locator('#app [data-star="vulture"]').click();
  await page.waitForTimeout(80);
  u = await getU(page);
  ok(!u.star.vulture, 'unstar removes U.star.vulture');
  ok((await page.locator('#app .card').count()) === 1 && (await page.locator('#app .card[href="#/dawn"]').count()) === 1, 'unstarred book disappears from starred page');

  // unstar from book page
  await page.goto(URL + '#/dawn');
  await page.waitForSelector('.ch');
  await page.locator('.sideacts [data-star="dawn"]').click();
  await page.waitForTimeout(60);
  u = await getU(page);
  ok(Object.keys(u.star).length === 0, 'unstar from book page empties star map');
  ok((await page.locator('.sideacts [data-star="dawn"]').textContent()).trim() === 'ستاره', 'book page star label back to ستاره');
  await page.goto(URL + '#/starred');
  await page.waitForSelector('.soonmsg');
  ok((await txt(page, '#app')).includes('هنوز کتابی را ستاره نکرده‌اید'), 'empty starred page message');
  await finishCtx(c, 'stars');
}

// =====================================================================
// 4. lists
// =====================================================================
{
  console.log('\n== lists ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL + '#/lists');
  await page.waitForSelector('#newListName');
  ok((await txt(page, '#app')).includes('هنوز فهرستی نساخته‌اید'), 'lists empty state text');
  await page.locator('#newListName').fill('کتاب‌های مهم');
  await page.locator('#newListBtn').click();
  await page.waitForFunction(() => {
    const u = JSON.parse(localStorage.getItem('morur-user') || 'null');
    return !!(u && u.lists && u.lists.length === 1);
  });
  await page.waitForTimeout(80);
  let u = await getU(page);
  ok(u.lists.length === 1 && u.lists[0].name === 'کتاب‌های مهم' && Array.isArray(u.lists[0].slugs) && u.lists[0].slugs.length === 0 && u.lists[0].ts > 0, 'list created from lists page stored in U.lists');
  const list1 = u.lists[0].id;
  ok((await page.locator(`a.tcard[href="#/list/${list1}"]`).count()) === 1, 'lists page shows a card for the new list');
  await page.locator(`a.tcard[href="#/list/${list1}"]`).click();
  await page.waitForFunction(() => typeof CUR !== 'undefined' && CUR.kind === 'list');
  await page.waitForTimeout(80);
  ok((await txt(page, '#app h1')).trim() === 'کتاب‌های مهم', 'list page h1 shows name');
  ok((await txt(page, '#app')).includes('این فهرست هنوز کتابی ندارد'), 'new list page empty message');

  // tick some progress on dawn so list progress bars have data, then add via dialog
  await page.goto(URL + '#/dawn');
  await page.waitForSelector('.ch');
  await page.locator('[data-tick="dawn/0/0"]').click();
  await page.locator('[data-addlist="dawn"]').click();
  await page.waitForFunction(() => document.getElementById('listDlg').open);
  ok((await txt(page, '#listDlg .dlg-sub')).includes(await page.evaluate(() => BOOKS.find(b => b.slug === 'dawn').t)), 'add-to-list dialog shows book title');
  const cb1 = page.locator(`#listDlg [data-lslug="${list1}"]`);
  ok((await cb1.count()) === 1 && !(await cb1.isChecked()), 'dialog lists the created list with unchecked checkbox');
  await cb1.check();
  await page.waitForTimeout(50);
  u = await getU(page);
  ok(u.lists[0].slugs.length === 1 && u.lists[0].slugs[0] === 'dawn', 'checking dialog checkbox adds book to list');
  await cb1.uncheck();
  await page.waitForTimeout(50);
  u = await getU(page);
  ok(u.lists[0].slugs.length === 0, 'unchecking dialog checkbox removes book from list');
  await cb1.check();
  await page.waitForTimeout(50);

  // create a list from the dialog (stays open, adds slug)
  await page.locator('#dlgNewName').fill('فهرست دوم');
  await page.locator('#dlgNewAdd').click();
  await page.waitForFunction(() => {
    const u = JSON.parse(localStorage.getItem('morur-user'));
    return u.lists.some(l => l.name === 'فهرست دوم');
  });
  u = await getU(page);
  ok(u.lists.length === 2, 'dialog create adds a second list');
  const list2 = u.lists.find(l => l.name === 'فهرست دوم').id;
  ok(Array.isArray(u.lists.find(l => l.name === 'فهرست دوم').slugs) && u.lists.find(l => l.name === 'فهرست دوم').slugs.includes('dawn'), 'dialog-created list contains the current book');
  ok(await page.evaluate(() => document.getElementById('listDlg').open), 'dialog stays open after creating list');
  ok(await page.locator(`#listDlg [data-lslug="${list2}"]`).isChecked(), 'new list checkbox appears checked');
  await page.locator('#dlgClose').click();
  ok(!(await page.evaluate(() => document.getElementById('listDlg').open)), 'dialog closes via بستن');

  // lists page cards + list page
  await page.goto(URL + '#/lists');
  await page.waitForSelector('.tcard');
  await page.waitForTimeout(60);
  ok((await page.locator('#app .tcard').count()) === 2, 'lists page shows two list cards (no star tile)');
  ok((await txt(page, '#app')).includes('کتاب‌های مهم') && (await txt(page, '#app')).includes('فهرست دوم'), 'lists page shows list names');
  ok((await page.locator('#app .tcard .pg').count()) >= 1, 'lists page shows aggregate progress bar on a list with progress');
  await page.locator(`#app a.tcard[href="#/list/${list1}"]`).click();
  await page.waitForFunction(() => CUR.kind === 'list');
  await page.waitForTimeout(80);
  ok((await txt(page, '#app h1')).trim() === 'کتاب‌های مهم', 'list card link opens the list page');
  ok((await txt(page, '#app .pagehead .stat')).includes('۱ کتاب'), 'list page meta shows 1 book');
  ok((await page.locator('#app .aggprog .num').count()) === 1 && (await txt(page, '#app .aggprog .num')).includes('٪'), 'list page shows aggregate progress text with ٪');
  ok((await page.locator('#app .grid .card[href="#/dawn"]').count()) === 1, 'list page grid shows the added book');
  await page.locator(`[data-unlist="${list1}"]`).click();
  await page.waitForTimeout(100);
  u = await getU(page);
  ok(u.lists.find(l => l.id === list1).slugs.length === 0, 'unlist button removes book from list');
  ok((await txt(page, '#app')).includes('این فهرست هنوز کتابی ندارد'), 'list page shows empty message after unlist');

  // rename + delete with stubbed dialogs
  await page.goto(URL + `#/list/${list1}`);
  await page.waitForSelector('[data-renamelist]');
  c.setDialog(async d => { await d.accept('نام تازه'); });
  await page.locator(`[data-renamelist="${list1}"]`).click();
  await page.waitForFunction(() => document.querySelector('#app h1') && document.querySelector('#app h1').textContent.trim() === 'نام تازه');
  u = await getU(page);
  ok(u.lists.find(l => l.id === list1).name === 'نام تازه', 'renameList stores the new name');
  ok((await txt(page, '#app h1')).trim() === 'نام تازه', 'renamed list h1 updates');
  const pd = c.dialogs[c.dialogs.length - 1];
  ok(pd.type === 'prompt' && pd.defaultValue === 'کتاب‌های مهم', 'rename prompt is prefilled with the old name');

  c.setDialog(async d => { await d.accept(); });
  await page.locator(`[data-dellist="${list1}"]`).click();
  await page.waitForFunction(() => location.hash === '#/lists' && typeof CUR !== 'undefined' && CUR.kind === 'lists');
  await page.waitForTimeout(80);
  u = await getU(page);
  ok(!u.lists.some(l => l.id === list1) && u.lists.length === 1, 'delete list removes it from U.lists');
  ok((await txt(page, '#app h1')).includes('فهرست'), 'delete navigates to lists page');
  const cd = c.dialogs[c.dialogs.length - 1];
  ok(cd.type === 'confirm' && cd.message.includes('حذف شود'), 'delete uses a confirm dialog');

  // list2 (with dawn) still shows progress text
  await page.goto(URL + `#/list/${list2}`);
  await page.waitForSelector('#app h1');
  await page.waitForTimeout(80);
  ok((await txt(page, '#app h1')).trim() === 'فهرست دوم', 'second list page h1');
  ok((await page.locator('#app .aggprog .num').count()) === 1 && (await txt(page, '#app .aggprog .num')).includes('٪'), 'progress bar text present on list with completed progress');
  ok((await page.locator('#app .grid .card[href="#/dawn"]').count()) === 1, 'second list still lists dawn');

  // Enter in the new list input creates a list
  await page.goto(URL + '#/lists');
  await page.waitForSelector('#newListName');
  await page.locator('#newListName').fill('فهرست سوم');
  await page.locator('#newListName').press('Enter');
  await page.waitForFunction(() => {
    const u = JSON.parse(localStorage.getItem('morur-user') || 'null');
    return !!(u && u.lists && u.lists.some(l => l.name === 'فهرست سوم'));
  });
  await page.waitForTimeout(80);
  u = await getU(page);
  ok(u.lists.length === 2 && u.lists.some(l => l.name === 'فهرست سوم'), 'Enter in list name input creates a list');
  ok((await page.locator('#app .tcard').count()) === 2, 'lists page shows the Enter-created list card');
  await finishCtx(c, 'lists');
}

// =====================================================================
// 5. progress ticks + progress UI + auto-mark
// =====================================================================
{
  console.log('\n== progress ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.pbtn');
  ok((await txt(page, '[data-pgtxt="vulture"]')) === 'هنوز شروع نشده', 'book progress text starts as هنوز شروع نشده');
  ok((await page.locator('[data-pg="vulture"] i').evaluate(el => parseFloat(el.style.width) || 0)) === 0, 'book progress bar starts at 0%');

  // episode tick
  await page.locator('[data-tick="vulture/0/0"]').click();
  await page.waitForTimeout(50);
  let st = await page.evaluate(() => bookStat(BOOKS.find(b => b.slug === 'vulture')));
  let u = await getU(page);
  ok(u.done.vulture && u.done.vulture['0'] && u.done.vulture['0']['0'] === 1, 'episode tick stored in U.done');
  ok((await page.locator('[data-tick="vulture/0/0"]').getAttribute('aria-pressed')) === 'true', 'episode tick aria-pressed true');
  ok(await page.locator('[data-tick="vulture/0/0"]').evaluate(el => el.closest('.epwrap').classList.contains('isdone')), 'ticked episode wrap gets .isdone');
  ok((await page.locator('[data-pg="vulture"] i').evaluate(el => parseFloat(el.style.width))) === st.pct, `book progress bar width updates (${st.pct}%)`);
  const ptxt = await txt(page, '[data-pgtxt="vulture"]');
  ok(ptxt.includes(fa(st.pct) + '٪') && ptxt.includes('از') && ptxt.includes('ساعت'), 'book progress text shows pct + hours: ' + ptxt);
  const ch0tick = await page.locator('[data-chtick="vulture/0"]').getAttribute('aria-pressed');
  ok(ch0tick === 'false', 'chapter tick stays unpressed for a partial chapter');

  // chapter tick marks all its parts; toggling again clears
  const len2 = await page.evaluate(() => BOOKS.find(b => b.slug === 'vulture').chapters[2].p.length);
  const ch2Ticks = page.locator('[data-tick^="vulture/2/"]');
  ok((await ch2Ticks.count()) === len2 && !(await ch2Ticks.first().getAttribute('aria-pressed') === 'true'), 'chapter 2 episodes start unticked');
  await page.locator('[data-chtick="vulture/2"]').click();
  await page.waitForTimeout(50);
  let all2 = true;
  for (let i = 0; i < len2; i++) if ((await page.locator(`[data-tick="vulture/2/${i}"]`).getAttribute('aria-pressed')) !== 'true') all2 = false;
  ok(all2, 'chapter tick marks all its episodes');
  ok((await page.locator('[data-chtick="vulture/2"]').getAttribute('aria-pressed')) === 'true', 'chapter tick becomes pressed');
  await page.locator('[data-chtick="vulture/2"]').click();
  await page.waitForTimeout(50);
  ok((await page.locator('[data-tick="vulture/2/0"]').getAttribute('aria-pressed')) === 'false' && (await page.locator('[data-chtick="vulture/2"]').getAttribute('aria-pressed')) === 'false', 'chapter tick again clears its episodes');
  await page.locator('[data-chtick="vulture/2"]').click();
  await page.waitForTimeout(50);

  // book tick marks everything
  await page.locator('[data-btick="vulture"]').click();
  await page.waitForTimeout(60);
  st = await page.evaluate(() => bookStat(BOOKS.find(b => b.slug === 'vulture')));
  ok(st.finished && st.pct === 100, 'book tick marks every episode (finished, 100%)');
  const allPressed = await page.evaluate(() => [...document.querySelectorAll('[data-tick^="vulture/"]')].every(x => x.getAttribute('aria-pressed') === 'true'));
  ok(allPressed, 'book tick sets every episode tick pressed');
  ok((await txt(page, '[data-pgtxt="vulture"]')) === 'شنیده شد', 'book progress text shows شنیده شد when finished');
  ok((await page.locator('[data-pg="vulture"] i').evaluate(el => parseFloat(el.style.width))) === 100, 'book progress bar width is 100%');
  ok(await page.locator('[data-pg="vulture"]').evaluate(el => el.classList.contains('done')), 'book progress bar gets .done class');

  // toggle book off and on again
  await page.locator('[data-btick="vulture"]').click();
  await page.waitForTimeout(60);
  st = await page.evaluate(() => bookStat(BOOKS.find(b => b.slug === 'vulture')));
  ok(st.doneEps === 0 && (await txt(page, '[data-pgtxt="vulture"]')) === 'هنوز شروع نشده', 'book tick again clears all progress');
  await page.locator('[data-btick="vulture"]').click();
  await page.waitForTimeout(60);

  // reload persists
  await page.reload();
  await page.waitForSelector('.pbtn');
  await page.waitForTimeout(80);
  ok((await txt(page, '[data-pgtxt="vulture"]')) === 'شنیده شد', 'finished state persists after reload');
  ok(await page.locator('[data-btick="vulture"]').evaluate(el => el.getAttribute('aria-pressed') === 'true'), 'book tick still pressed after reload');
  ok(await page.evaluate(() => [...document.querySelectorAll('[data-tick^="vulture/"]')].every(x => x.getAttribute('aria-pressed') === 'true')), 'episode ticks persist after reload');
  ok((await page.locator('.ch').nth(2).locator('.cf').textContent()).includes(`از ${fa(len2)} بخش`), 'chapter meta shows done count after re-render');

  // home card reflects progress + star
  await page.goto(URL);
  await page.waitForSelector('#shelves .card');
  const wrap = page.locator('#shelves .cardwrap:has(a[href="#/vulture"])').first();
  ok((await wrap.locator('.doned').count()) === 1, 'home card shows .doned check when finished');
  ok((await wrap.locator('[data-pg="vulture"] i').evaluate(el => parseFloat(el.style.width))) === 100, 'home card progress bar is full');
  ok(await wrap.locator('[data-pg="vulture"]').evaluate(el => el.classList.contains('done')), 'home card progress bar has .done');
  await wrap.locator('[data-star="vulture"]').click();
  await page.waitForTimeout(60);
  ok(await wrap.locator('[data-star="vulture"]').evaluate(el => el.classList.contains('on')), 'home card star reflects after starring');
  await page.reload();
  await page.waitForSelector('#shelves .card');
  ok(await page.locator('#shelves [data-star="vulture"]').first().evaluate(el => el.classList.contains('on')), 'home card star persists after reload');

  // auto-mark at >=95% playback
  await page.goto(URL + '#/plutonium');
  await page.waitForSelector('.pbtn');
  const firstBtn = page.locator('.pbtn').first();
  const ci = await firstBtn.getAttribute('data-ci');
  const pi = await firstBtn.getAttribute('data-pi');
  await firstBtn.click();
  await page.waitForFunction(() => !!window.__src);
  await page.waitForTimeout(40);
  ok((await page.locator(`[data-tick="plutonium/${ci}/${pi}"]`).getAttribute('aria-pressed')) === 'false', 'episode starts unticked');
  // 94% should NOT auto-mark
  await page.evaluate(() => { const a = window.__lastAudio; a.duration = 1000; a.currentTime = 940; a.dispatchEvent(new Event('timeupdate')); });
  await page.waitForTimeout(50);
  ok((await page.locator(`[data-tick="plutonium/${ci}/${pi}"]`).getAttribute('aria-pressed')) === 'false', 'at 94% episode is not auto-marked');
  // 95% should auto-mark
  await page.evaluate(() => { const a = window.__lastAudio; a.duration = 1000; a.currentTime = 955; a.dispatchEvent(new Event('timeupdate')); });
  await page.waitForTimeout(60);
  ok((await page.locator(`[data-tick="plutonium/${ci}/${pi}"]`).getAttribute('aria-pressed')) === 'true', 'at 95% episode auto-marks as done');
  const up = await getU(page);
  ok(up.done.plutonium && up.done.plutonium[ci] && up.done.plutonium[ci][pi] === 1, 'auto-mark written to U.done');
  st = await page.evaluate(() => bookStat(BOOKS.find(b => b.slug === 'plutonium')));
  const ptxt2 = await txt(page, '[data-pgtxt="plutonium"]');
  ok(ptxt2.includes(fa(st.pct) + '٪'), 'auto-mark updates book progress text');
  ok((await page.locator('[data-pg="plutonium"] i').evaluate(el => parseFloat(el.style.width))) === st.pct, 'auto-mark updates book progress bar');

  // ended marks the finished episode done and advances
  const second = page.locator('.pbtn').nth(1);
  const ci2 = await second.getAttribute('data-ci'), pi2 = await second.getAttribute('data-pi');
  await second.click();
  await waitSrc(page, 'ends', await page.evaluate(([c, p]) => { const b = BOOKS.find(x => x.slug === 'plutonium'); return b.chapters[+c].p[+p][2]; }, [ci2, pi2]));
  await page.waitForTimeout(40);
  await page.evaluate(() => window.__lastAudio.dispatchEvent(new Event('ended')));
  await page.waitForTimeout(120);
  const ue = await getU(page);
  ok(ue.done.plutonium && ue.done.plutonium[ci2] && ue.done.plutonium[ci2][pi2] === 1, 'ended event marks the finished episode done');

  // stats time accumulation while playing (wall clock delta capped, saved on pause)
  await page.locator('.pbtn').first().click();
  await page.waitForFunction(() => !!window.__src);
  await page.waitForTimeout(450);
  await page.evaluate(() => window.__lastAudio.dispatchEvent(new Event('timeupdate')));
  await page.locator('#bPlay').click(); // pause -> save
  await page.waitForTimeout(80);
  const us = await getU(page);
  const todayKey = await page.evaluate(() => dkey(new Date()));
  const secs = us && us.stats && us.stats.days ? (us.stats.days[todayKey] || 0) : 0;
  ok(secs > 0.1 && secs < 10, 'listening seconds accumulated for today in U.stats.days: ' + secs.toFixed(2));

  await finishCtx(c, 'progress');
}

// =====================================================================
// 6. continue shelf
// =====================================================================
{
  console.log('\n== continue shelf ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.pbtn');
  // play chapter 1 part 0 (not the first part)
  const target = await page.evaluate(() => {
    const b = BOOKS.find(x => x.slug === 'vulture');
    const ci = 1, pi = 0;
    return { ci, pi, f: b.chapters[ci].p[pi][2], cn: b.chapters[ci].n, t: b.t };
  });
  await page.locator(`.pbtn[data-ci="${target.ci}"][data-pi="${target.pi}"]`).click();
  const okSrc = await waitSrc(page, 'ends', target.f);
  ok(okSrc, 'saved-part playback started');
  await page.waitForTimeout(60);
  await page.evaluate(() => { window.__lastAudio.currentTime = 321; });
  await page.locator('#bPlay').click(); // pause -> save position
  await page.waitForTimeout(80);
  ok(await page.evaluate(() => window.__lastAudio.paused) === true, 'paused after play');
  const u = await getU(page);
  ok(!!(u.pos && u.pos.vulture) && u.pos.vulture.ci === target.ci && u.pos.vulture.pi === target.pi && u.pos.vulture.t === 321 && typeof u.pos.vulture.ts === 'number', 'pause saves U.pos.vulture {ci,pi,t,ts}');

  // side panel resume row
  await page.goto(URL);
  await page.waitForSelector('#shelves');
  await page.waitForTimeout(80);
  const secH = page.locator('#side .sidesec', { hasText: 'ادامهٔ شنیدن' });
  ok((await secH.count()) >= 1, 'side panel shows ادامهٔ شنیدن section');
  const sh = page.locator('#side .sres[data-resume="vulture"]');
  ok((await sh.count()) === 1, 'side panel shows one resume row');
  ok((await sh.locator('.sres-t b').textContent()).trim() === target.t, 'resume row shows book title');
  const meta = await sh.locator('.sres-t span').textContent();
  ok(meta.includes('فصل') && meta.includes(fa(target.cn)) && meta.includes('بخش') && meta.includes(fa(target.pi + 1)), 'resume row meta shows chapter/episode: ' + meta);
  ok(meta.includes('تا') && meta.includes(mmss(321)), 'resume row meta shows saved time: ' + meta);

  // resume row restarts the player at the saved part/time
  await sh.click();
  const okResumeSrc = await waitSrc(page, 'ends', target.f);
  ok(okResumeSrc, 'resume row loads the saved part URL');
  const gotTime = await page.waitForFunction(() => window.__lastAudio && window.__lastAudio.currentTime === 321, null, { timeout: 3000 }).then(() => true).catch(() => false);
  ok(gotTime, 'resume row seeks to the saved time (321s)');
  ok((await page.evaluate(() => window.__lastAudio.paused)) === false, 'resume row starts playback');
  ok(await page.locator('#bar').isVisible(), 'resume row shows the player bar');

  // book page resume button
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.ch');
  const rb = page.locator('#app [data-resume="vulture"]');
  ok((await rb.count()) === 1, 'book page shows resume button when U.pos exists');
  ok((await rb.textContent()).includes('ادامه از') && (await rb.textContent()).includes(mmss(321)), 'book resume button text shows saved time');
  await rb.click();
  ok(await waitSrc(page, 'ends', target.f), 'book resume loads the saved part URL');
  const gotTime2 = await page.waitForFunction(() => window.__lastAudio && window.__lastAudio.currentTime === 321, null, { timeout: 3000 }).then(() => true).catch(() => false);
  ok(gotTime2, 'book resume seeks to the saved time');
  await finishCtx(c, 'continue');
}

// =====================================================================
// 7. fullscreen player
// =====================================================================
{
  console.log('\n== fullscreen player ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.pbtn');
  await page.locator('.pbtn').first().click();
  await page.waitForFunction(() => !!window.__src);
  await page.waitForTimeout(60);
  const info = await page.evaluate(() => {
    const b = BOOKS.find(x => x.slug === 'vulture');
    return { t: b.t, a: b.a, as: (b.au && b.au[0]), c: b.c, chapters: b.chapters.map(ch => ({ n: ch.n, t: ch.t, len: (ch.p || []).length, files: (ch.p || []).map(p => p[2] || null) })) };
  });
  const firstFname = info.chapters[0].files[0];
  ok(await page.locator('#fs').isHidden(), 'fullscreen overlay starts hidden');
  await page.locator('#bExpand').click();
  await page.waitForTimeout(100);
  ok(await page.locator('#fs').isVisible(), '#bExpand opens the fullscreen player');
  ok(await page.evaluate(() => document.body.classList.contains('fs-open')), 'body gets .fs-open');
  const coverSrc = await page.locator('#fsCover').getAttribute('src');
  ok(coverSrc && coverSrc.includes(info.c), 'fullscreen shows the cover image');
  ok((await txt(page, '#fsBook')).trim() === info.t && (await page.locator('#fsBook').getAttribute('href')) === '#/vulture', 'fullscreen book title links to book page');
  ok((await txt(page, '#fsAuthor')).trim() === info.a && (await page.locator('#fsAuthor').getAttribute('href')) === `#/author/${info.as}`, 'fullscreen author links to author page');
  ok((await page.locator('#fsProg [data-pgtxt="vulture"]').count()) === 1, 'fullscreen shows book progress text');
  ok((await page.locator('#fsProg [data-pg="vulture"]').count()) === 1, 'fullscreen shows book progress bar');
  const chName = await txt(page, '#fsChName');
  const ch0HasN = info.chapters[0].n != null;
  ok(chName.includes(info.chapters[0].t) && chName.includes('بخش') && chName.includes('از') && (ch0HasN ? chName.includes('فصل') : !chName.includes('فصل')), 'fullscreen shows current chapter/episode line: ' + chName);
  ok((await page.locator('#fsChaps .plp-ch').count()) === info.chapters.length, 'fullscreen chapter chips list every chapter');
  ok((await page.locator('#fsEps .fsep').count()) === info.chapters[0].len, 'fullscreen episode rows match current chapter');
  ok((await page.locator('#fsEps .fsep.on').count()) === 1, 'fullscreen highlights the playing episode row');
  ok((await page.locator('#fsEps [data-tick]').count()) === info.chapters[0].len, 'fullscreen episode rows have tick buttons');
  ok((await page.locator('#fsSpeed [data-rate-range]').count()) === 1, 'fullscreen has the speed control');
  ok((await page.locator('#fsStar').count()) === 1 && (await page.locator('#fsList').count()) === 1 && (await page.locator('#fsClose').count()) === 1, 'fullscreen top bar has star/list/close');
  ok((await page.locator('#fsSeek').count()) === 1 && (await page.locator('#fsPlay').count()) === 1, 'fullscreen has seek and play controls');
  ok((await page.evaluate(() => window.__lastAudio.paused)) === false, 'opening fullscreen keeps playback running');

  // play/pause inside fullscreen stays in sync
  await page.locator('#fsPlay').click();
  await page.waitForTimeout(50);
  ok((await page.evaluate(() => window.__lastAudio.paused)) === true && await page.locator('#fsPlay').evaluate(el => !!el.querySelector('use[href="#i-play"]') && el.getAttribute('aria-label') === 'پخش'), 'fullscreen play button pauses and shows i-play/Pخش');
  await page.locator('#fsPlay').click();
  await page.waitForTimeout(50);
  ok((await page.evaluate(() => window.__lastAudio.paused)) === false && await page.locator('#fsPlay').evaluate(el => !!el.querySelector('use[href="#i-pause"]') && el.getAttribute('aria-label') === 'توقف'), 'fullscreen play button resumes and shows i-pause/توقف');

  // close via X and reopen via title; playback continues
  await page.locator('#fsClose').click();
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isHidden(), '✕ closes the fullscreen player');
  ok(!(await page.evaluate(() => document.body.classList.contains('fs-open'))), 'body loses .fs-open on close');
  ok((await page.evaluate(() => window.__lastAudio.paused)) === false, 'closing fullscreen does not pause audio');
  await page.locator('#bTitle').click();
  await page.waitForTimeout(80);
  ok(await page.locator('#fs').isVisible(), '#bTitle opens the fullscreen player');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isHidden(), 'Escape closes the fullscreen player');

  // route change closes it
  await page.locator('#bExpand').click();
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isVisible(), 'reopened again');
  await nav(page, '#/dawn', 'book');
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isHidden(), 'route change closes the fullscreen player');
  ok((await page.evaluate(() => window.__lastAudio.paused)) === false, 'route change keeps playback running');
  await nav(page, '#/vulture', 'book');
  await page.waitForSelector('.pbtn');
  await page.locator('#bExpand').click();
  await page.waitForTimeout(80);
  ok(await page.locator('#fs').isVisible(), 'fullscreen reopens on the book page');

  // chapter chips switch the episode list
  const ch1len = info.chapters[1].len;
  await page.locator('#fsChaps [data-vci="1"]').click();
  await page.waitForTimeout(60);
  ok((await page.locator('#fsEps .fsep').count()) === ch1len, 'chapter chip switches episode list');
  ok(await page.locator('#fsChaps [data-vci="1"]').evaluate(el => el.classList.contains('on')), 'clicked chapter chip becomes active');

  // episode row plays
  const ch1f = info.chapters[1].files[0];
  if (ch1f) {
    await page.locator('#fsEps [data-play]').first().click();
    ok(await waitSrc(page, 'ends', ch1f), 'episode row in fullscreen plays that episode');
    await page.waitForTimeout(60);
    ok((await page.locator('#fsEps .fsep.on').count()) === 1, 'fullscreen highlights the newly playing row');
    ok(await page.evaluate(() => { const e = P.q[P.i]; return !!e && e.ci === 1 && e.pi === 0; }), 'player queue position moved to the clicked row');
  }

  // tick inside fullscreen updates state
  await page.locator('#fsEps [data-tick="vulture/1/0"]').click();
  await page.waitForTimeout(80);
  const u = await getU(page);
  ok(u.done.vulture && u.done.vulture['1'] && u.done.vulture['1']['0'] === 1, 'tick inside fullscreen updates U.done');
  ok(await page.locator('#fsEps [data-tick="vulture/1/0"]').evaluate(el => el.getAttribute('aria-pressed') === 'true'), 'tick inside fullscreen shows pressed after re-render');
  ok((await page.locator('#fsEps .fsep.isdone').count()) >= 1, 'ticked row gets .isdone in fullscreen');
  ok((await page.locator('#fsProg [data-pgtxt="vulture"]').textContent()).includes('٪'), 'fullscreen progress text updates after tick');

  // star + add-to-list from fullscreen
  await page.locator('#fsStar').click();
  await page.waitForTimeout(80);
  const u2 = await getU(page);
  ok(u2.star.vulture === 1, 'fullscreen star toggles U.star for current book');
  ok((await txt(page, '#fsStar')).trim() === 'ستاره‌دار' && await page.locator('#fsStar').evaluate(el => el.classList.contains('on') && el.getAttribute('aria-pressed') === 'true' && !!el.querySelector('use[href="#i-star"]')), 'fullscreen star label/state updates');
  await page.locator('#fsStar').click();
  await page.waitForTimeout(60);
  ok(Object.keys((await getU(page)).star).length === 0 && (await txt(page, '#fsStar')).trim() === 'ستاره', 'fullscreen star toggles off again');
  await page.locator('#fsList').click();
  await page.waitForFunction(() => document.getElementById('listDlg').open);
  ok((await txt(page, '#listDlg .dlg-sub')).includes(info.t), 'fullscreen add-to-list opens dialog for current book');
  await page.locator('#dlgNewName').fill('لیست از پلیر');
  await page.locator('#dlgNewAdd').click();
  await page.waitForFunction(() => (JSON.parse(localStorage.getItem('morur-user') || '{}').lists || []).length === 1);
  const u3 = await getU(page);
  ok(u3.lists.length === 1 && u3.lists[0].name === 'لیست از پلیر' && u3.lists[0].slugs.includes('vulture'), 'fullscreen dialog creates list with current book');
  await page.locator('#dlgClose').click();
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isVisible(), 'fullscreen remains open after closing dialog');
  await finishCtx(c, 'fullscreen');
}

// =====================================================================
// 8. speed control
// =====================================================================
{
  console.log('\n== speed ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.pbtn');
  await page.locator('.pbtn').first().click();
  await page.waitForFunction(() => !!window.__src);
  await page.waitForTimeout(60);
  ok((await txt(page, '#bRate')).trim() === '۱×', '#bRate starts at ۱×');
  ok(await page.locator('#ratePop').isHidden(), 'speed popover starts hidden');
  await page.locator('#bRate').click();
  await page.waitForTimeout(60);
  ok(await page.locator('#ratePop').isVisible(), '#bRate opens the speed popover');
  const range = page.locator('#ratePop [data-rate-range]');
  ok((await range.getAttribute('min')) === '0.5' && (await range.getAttribute('max')) === '2.5' && (await range.getAttribute('step')) === '0.01', 'speed range has min 0.5 / max 2.5 / step 0.01');
  // popover sits right above the speed button
  const popPos = await page.evaluate(() => {
    const p = document.getElementById('ratePop').getBoundingClientRect(), b = document.getElementById('bRate').getBoundingClientRect();
    const cx = p.left + p.width / 2, bcx = b.left + b.width / 2;
    return { gap: Math.round(b.top - p.bottom), dx: Math.round(Math.abs(cx - bcx)), inView: p.left >= 0 && p.right <= innerWidth && p.top >= 0 };
  });
  ok(popPos.gap >= 0 && popPos.gap <= 24 && popPos.dx <= 40 && popPos.inView, 'speed popover sits directly above #bRate (gap ' + popPos.gap + 'px, dx ' + popPos.dx + 'px)');
  // dragging previews in the widget only; the button text commits on release
  await range.evaluate(el => { el.value = '1.37'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.waitForTimeout(40);
  ok((await txt(page, '#ratePop [data-rate-val]')).trim() === '۱٫۳۷×' && (await txt(page, '#bRate')).trim() === '۱×' && (await page.evaluate(() => window.__lastAudio.playbackRate)) === 1, 'dragging updates widget readout only (button text/audio wait for release)');
  await range.evaluate(el => { el.value = '1'; el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForTimeout(40);
  ok((await txt(page, '#ratePop [data-rate-val]')).trim() === '۱×', 'value display shows ۱×');
  ok((await page.locator('#ratePop [data-rate]').count()) === 6, 'six preset chips present');
  ok((await page.locator('#ratePop [data-rate-step="-0.05"]').count()) === 1 && (await page.locator('#ratePop [data-rate-step="0.05"]').count()) === 1, 'minus and plus step buttons present');

  // preset
  await page.locator('#ratePop [data-rate="1.5"]').click();
  await page.waitForTimeout(50);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 1.5, 'preset 1.5 sets audio.playbackRate 1.5');
  ok((await txt(page, '#bRate')).trim() === '۱٫۵×', '#bRate shows Persian ۱٫۵×');
  ok((await txt(page, '#ratePop [data-rate-val]')).trim() === '۱٫۵×', 'value display updates to ۱٫۵×');
  ok(await page.locator('#ratePop [data-rate="1.5"]').evaluate(el => el.classList.contains('on')), 'preset chip 1.5 is marked on');
  ok((await getU(page)).rate === 1.5, 'preset rate persisted in U.rate');

  // slider
  await range.evaluate(el => { el.value = '0.65'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForTimeout(50);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 0.65, 'slider sets audio.playbackRate 0.65');
  ok((await txt(page, '#bRate')).trim() === '۰٫۶۵×' && (await txt(page, '#ratePop [data-rate-val]')).trim() === '۰٫۶۵×', 'slider updates labels to ۰٫۶۵×');
  ok((await getU(page)).rate === 0.65, 'slider change persists rate in U.rate');
  ok((await page.locator('#ratePop [data-rate].on').count()) === 0, 'no preset chip is on for 0.65');

  // +/- step
  await page.locator('#ratePop [data-rate-step="0.05"]').click();
  await page.waitForTimeout(40);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 0.7 && (await getU(page)).rate === 0.7, 'plus button steps rate by 0.05');
  await page.locator('#ratePop [data-rate-step="-0.05"]').click();
  await page.waitForTimeout(40);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 0.65 && (await getU(page)).rate === 0.65, 'minus button steps rate back by 0.05');

  // clamp high
  await range.evaluate(el => { el.value = '2.5'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForTimeout(40);
  await page.locator('#ratePop [data-rate-step="0.05"]').click();
  await page.waitForTimeout(40);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 2.5 && (await getU(page)).rate === 2.5, 'rate clamps at 2.5');
  // clamp low
  await range.evaluate(el => { el.value = '0.5'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForTimeout(40);
  await page.locator('#ratePop [data-rate-step="-0.05"]').click();
  await page.waitForTimeout(40);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 0.5 && (await getU(page)).rate === 0.5, 'rate clamps at 0.5');

  // popover close behaviours
  await page.keyboard.press('Escape');
  await page.waitForTimeout(40);
  ok(await page.locator('#ratePop').isHidden(), 'Escape closes speed popover');
  await page.locator('#bRate').click();
  await page.waitForTimeout(40);
  ok(await page.locator('#ratePop').isVisible(), 'popover reopens');
  await page.locator('.det h1').click();
  await page.waitForTimeout(60);
  ok(await page.locator('#ratePop').isHidden(), 'outside click closes speed popover');

  // persist 1.5 across reload and apply on audio load
  await page.locator('#bRate').click();
  await page.locator('#ratePop [data-rate="1.5"]').click();
  await page.waitForTimeout(40);
  await page.reload();
  await page.waitForSelector('.pbtn');
  await page.waitForTimeout(80);
  ok((await txt(page, '#bRate')).trim() === '۱٫۵×', 'reload keeps rate 1.5 in #bRate');
  await page.locator('#bPlay').click(); // resume from saved pos
  await page.waitForFunction(() => !!window.__src);
  await page.waitForTimeout(60);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 1.5, 'audio.playbackRate is 1.5 after reload');
  await page.locator('#bRate').click();
  await page.waitForTimeout(40);
  ok((await page.locator('#ratePop [data-rate-range]').inputValue()) === '1.5', 'popover slider reflects persisted 1.5');
  ok(await page.locator('#ratePop [data-rate="1.5"]').evaluate(el => el.classList.contains('on')), 'popover chip 1.5 on after reload');

  // fs speed block shares state
  await page.keyboard.press('Escape');
  await page.locator('#bExpand').click();
  await page.waitForTimeout(80);
  ok((await page.locator('#fsSpeed [data-rate-range]').inputValue()) === '1.5', 'fullscreen speed slider shows current rate');
  await page.locator('#fsSpeed [data-rate="1.75"]').click();
  await page.waitForTimeout(50);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 1.75 && (await txt(page, '#bRate')).trim() === '۱٫۷۵×', 'fullscreen speed chip changes rate and bar label');
  await finishCtx(c, 'speed');
}

// =====================================================================
// 9. keyboard shortcuts
// =====================================================================
{
  console.log('\n== keyboard ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.pbtn');
  await page.locator('.pbtn').first().click();
  await page.waitForFunction(() => !!window.__src);
  await page.waitForTimeout(60);
  const blur = () => page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  await blur();
  // Space toggles play/pause
  await page.keyboard.press('Space');
  await page.waitForTimeout(50);
  ok((await page.evaluate(() => window.__lastAudio.paused)) === true, 'Space pauses');
  await page.keyboard.press('Space');
  await page.waitForTimeout(50);
  ok((await page.evaluate(() => window.__lastAudio.paused)) === false, 'Space plays');

  // ArrowLeft/Right seek
  await page.evaluate(() => { window.__lastAudio.currentTime = 100; });
  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(30);
  ok((await page.evaluate(() => window.__lastAudio.currentTime)) === 85, 'ArrowLeft seeks -15s');
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(30);
  ok((await page.evaluate(() => window.__lastAudio.currentTime)) === 115, 'ArrowRight seeks +30s');

  // ArrowUp/Down rate
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(40);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 1.05 && (await txt(page, '#bRate')).trim() === '۱٫۰۵×', 'ArrowUp raises rate by 0.05');
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(40);
  ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 1 && (await getU(page)).rate === 1, 'ArrowDown lowers rate by 0.05 and persists');

  // f toggles fullscreen
  await page.keyboard.press('f');
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isVisible(), 'f opens the fullscreen player');
  await page.keyboard.press('f');
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isHidden(), 'f closes the fullscreen player');

  // ? help overlay
  await page.keyboard.press('?');
  await page.waitForTimeout(60);
  ok(await page.locator('#kbd').isVisible(), '? opens the shortcuts help overlay');
  ok((await page.locator('#kbd .kbd-row').count()) >= 7, 'help overlay lists key rows');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(50);
  ok(await page.locator('#kbd').isHidden(), 'Escape closes the help overlay');

  // shortcuts ignored while typing in search input
  await page.goto(URL);
  await page.waitForSelector('#q');
  await page.locator('#q').click();
  await page.keyboard.type('f? ');
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isHidden(), 'typing f in search input does not open fullscreen');
  ok(await page.locator('#kbd').isHidden(), 'typing ? in search input does not open help');
  ok((await page.locator('#q').inputValue()).includes('f?'), 'search input receives the typed characters');
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(50);
  ok((await getU(page)).rate === 1 && (await txt(page, '#bRate')).trim() === '۱×', 'ArrowUp in search input does not change rate');
  const pausedBefore = await page.evaluate(() => window.__lastAudio ? window.__lastAudio.paused : null);
  await page.keyboard.press('Space');
  await page.waitForTimeout(50);
  const pausedAfter = await page.evaluate(() => window.__lastAudio ? window.__lastAudio.paused : null);
  ok(pausedBefore === pausedAfter, 'Space in search input does not toggle playback');
  ok((await page.locator('#q').inputValue()).includes('f? '), 'Space typed in search input');
  await finishCtx(c, 'keyboard');
}

// =====================================================================
// 10. home tools (search, filters, sort)
// =====================================================================
{
  console.log('\n== home tools ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL);
  await page.waitForSelector('#shelves .shelf');
  const nBooks = await page.evaluate(() => BOOKS.length);
  ok(await page.locator('#shelves').isVisible() && await page.locator('#results').isHidden(), 'home starts in shelves mode (results hidden)');
  ok(await page.evaluate(() => { const hs = new Set([...document.querySelectorAll('#shelves a.card')].map(a => a.getAttribute('href'))); return BOOKS.every(b => hs.has('#/' + b.slug)); }), `shelves cover all ${nBooks} books`);
  ok(await page.locator('#count').isHidden(), '#count hidden initially');
  ok(await page.locator('#sort').inputValue() === 'default', 'sort defaults to default');
  ok(await page.locator('[data-filt="all"]').evaluate(el => el.classList.contains('on')), 'filter chip all starts active');

  // search blurb word
  const term = 'نابرابری';
  const expBlurb = await page.evaluate(q => BOOKS.filter(b => {
    const hs = norm([b.t, b.a, b.d].concat((b.chapters || []).map(c => c.t)).join(' '));
    return norm(q).trim().split(/\s+/).filter(Boolean).every(t => hs.indexOf(t) >= 0);
  }).length, term);
  await page.locator('#q').fill(term);
  await page.waitForTimeout(80);
  ok(await page.locator('#shelves').isHidden() && await page.locator('#results').isVisible() && await page.locator('#sortBox').isVisible(), 'searching switches home to results grid and shows sort');
  ok((await page.locator('#results .card').count()) === expBlurb && expBlurb >= 1, `blurb search filters grid (${expBlurb} hits for «${term}»)`);
  ok((await page.locator('#count').textContent()).includes(fa(expBlurb) + ' کتاب'), '#count shows hit count');
  ok(await page.locator('#count').isVisible(), '#count visible while searching');
  ok(await page.evaluate(() => document.activeElement && document.activeElement.id === 'q'), 'search keeps input focus (grid-only re-render)');
  ok(await page.locator('#results .cardwrap:has(a[href="#/dawn"])').count() > 0, 'blurb search finds the book whose blurb contains the word');

  // search a chapter title
  const chapTitle = await page.evaluate(() => BOOKS.find(b => b.slug === 'vulture').chapters[0].t);
  const expChap = await page.evaluate(q => BOOKS.filter(b => {
    const hs = norm([b.t, b.a, b.d].concat((b.chapters || []).map(c => c.t)).join(' '));
    return norm(q).trim().split(/\s+/).filter(Boolean).every(t => hs.indexOf(t) >= 0);
  }).length, chapTitle);
  await page.locator('#q').fill(chapTitle);
  await page.waitForTimeout(80);
  ok((await page.locator('#results .card').count()) === expChap, `chapter-title search filters grid (${expChap} hits)`);
  ok((await page.locator('#results .cardwrap:has(a[href="#/vulture"])').count()) === 1, 'chapter-title search finds vulture');

  // no results
  await page.locator('#q').fill('ززززق');
  await page.waitForTimeout(80);
  ok((await page.locator('#results .card').count()) === 0, 'nonsense search yields 0 cards');
  ok((await txt(page, '#results')).includes('کتابی پیدا نشد'), 'empty search state message');
  ok((await page.locator('#count').textContent()).includes('۰ کتاب'), '#count shows ۰ کتاب for empty result');

  // clear restores
  await page.locator('#q').fill('');
  await page.waitForTimeout(80);
  ok(await page.locator('#shelves').isVisible() && await page.locator('#results').isHidden() && await page.locator('#count').isHidden(), 'clearing search restores shelves and hides #count');

  // normalization: Arabic kaf vs Persian kaf
  await page.locator('#q').fill('كتاب');
  await page.waitForTimeout(80);
  const nAr = await page.locator('#results .card').count();
  await page.locator('#q').fill('کتاب');
  await page.waitForTimeout(80);
  const nFa = await page.locator('#results .card').count();
  ok(nAr === nFa && nFa > 0, 'search normalizes Arabic ك to Persian ک');
  await page.locator('#q').fill('');
  await page.waitForTimeout(60);

  // star dawn to exercise starred filter
  await page.locator('#shelves [data-star="dawn"]').first().click();
  await page.waitForTimeout(50);
  // give vulture partial progress (started, not finished) and dawn full progress (done)
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.ch');
  await page.locator('[data-chtick="vulture/0"]').click();
  await page.goto(URL + '#/dawn');
  await page.waitForSelector('.ch');
  await page.locator('[data-btick="dawn"]').click();
  await page.goto(URL);
  await page.waitForSelector('#shelves .shelf');

  await page.locator('[data-filt="starred"]').click();
  await page.waitForTimeout(80);
  ok((await page.locator('#results .card').count()) === 1 && (await page.locator('#results .card[href="#/dawn"]').count()) === 1, 'starred filter shows only the starred book');
  ok((await page.locator('#count').textContent()).includes('۱ کتاب') && await page.locator('#count').isVisible(), 'starred filter updates #count');
  ok(await page.locator('[data-filt="starred"]').evaluate(el => el.classList.contains('on')), 'starred chip marked active');
  ok((await page.locator('#results .card[href="#/inhuman-power"]').count()) === 0, 'filtered results exclude SOON (unpublished) books');

  await page.locator('[data-filt="started"]').click();
  await page.waitForTimeout(80);
  const expStarted = await page.evaluate(() => BOOKS.filter(b => { const st = bookStat(b); return st.started && !st.finished; }).map(b => b.slug));
  ok((await page.locator('#results .card').count()) === expStarted.length, `started filter shows ${expStarted.length} book(s)`);
  ok(await page.locator('#results .card[href="#/vulture"]').count() === 1, 'started filter includes partially listened book');
  ok(await page.locator('#results .card[href="#/dawn"]').count() === 0, 'started filter excludes finished book');

  await page.locator('[data-filt="done"]').click();
  await page.waitForTimeout(80);
  ok((await page.locator('#results .card').count()) === 1 && (await page.locator('#results .card[href="#/dawn"]').count()) === 1, 'done filter shows only finished book');

  await page.locator('[data-filt="all"]').click();
  await page.waitForTimeout(80);
  ok(await page.locator('#shelves').isVisible() && await page.locator('#results').isHidden() && await page.locator('#count').isHidden(), 'all filter returns to shelves and hides #count');

  // sort (needs the results grid; «ا» matches every book)
  await page.locator('#q').fill('ا');
  await page.waitForTimeout(80);
  ok((await page.locator('#results .card').count()) === nBooks, `broad search shows all ${nBooks} books in results`);
  ok((await page.locator('#results .card').first().getAttribute('href')) === '#/hitlers-american-model', 'default sort puts the newest book first (hitlers-american-model)');
  await page.locator('#sort').selectOption('short');
  await page.waitForTimeout(80);
  const expShort = await page.evaluate(() => BOOKS.map((b, i) => ({ b, i })).sort((x, y) => (x.b.h == null ? 1e9 : x.b.h) - (y.b.h == null ? 1e9 : y.b.h))[0].b.slug);
  ok((await page.locator('#results .card').first().getAttribute('href')) === '#/' + expShort, `sort short→ smallest hours first (${expShort})`);
  await page.locator('#sort').selectOption('long');
  await page.waitForTimeout(80);
  const expLong = await page.evaluate(() => BOOKS.map((b, i) => ({ b, i })).sort((x, y) => (y.b.h == null ? -1 : y.b.h) - (x.b.h == null ? -1 : x.b.h))[0].b.slug);
  ok((await page.locator('#results .card').first().getAttribute('href')) === '#/' + expLong, `sort long→ largest hours first (${expLong})`);
  await page.locator('#sort').selectOption('author');
  await page.waitForTimeout(80);
  const expAuthor = await page.evaluate(() => BOOKS.map((b, i) => ({ b, i })).sort((x, y) => x.b.a.localeCompare(y.b.a, 'fa') || x.b.slug.localeCompare(y.b.slug))[0].b.slug);
  ok((await page.locator('#results .card').first().getAttribute('href')) === '#/' + expAuthor, `sort author→ first by author (${expAuthor})`);
  await page.locator('#sort').selectOption('prog');
  await page.waitForTimeout(80);
  const expProg = await page.evaluate(() => BOOKS.map((b, i) => ({ b, i })).map(x => { const st = bookStat(x.b); return { ...x, k: (st.started && !st.finished) ? st.pct + 1 : -1 }; }).sort((x, y) => y.k - x.k || x.i - y.i)[0].b.slug);
  ok((await page.locator('#results .card').first().getAttribute('href')) === '#/' + expProg, `sort prog→ in-progress first (${expProg})`);
  await page.locator('#sort').selectOption('short');
  await page.waitForTimeout(60);

  // state resets after leaving and returning home
  await page.locator('#q').fill('باستان');
  await page.waitForTimeout(60);
  await nav(page, '#/topics', 'topics');
  await nav(page, '', 'home');
  await page.waitForSelector('#shelves .shelf');
  ok((await page.locator('#q').inputValue()) === '' && (await page.locator('#sort').inputValue()) === 'default', 'home search/sort state resets on return');
  ok(await page.locator('#shelves').isVisible() && await page.locator('#results').isHidden(), 'home returns to shelves');
  await finishCtx(c, 'home tools');
}

// =====================================================================
// 11. local files (IndexedDB + blob playback + delete fallback)
// =====================================================================
{
  console.log('\n== local files ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL + '#/stats');
  await page.waitForSelector('[data-locopen]');
  await page.waitForTimeout(80);
  ok((await txt(page, '#app')).includes('هیچ فایلی افزوده نشده'), 'stats page starts with no local files');
  await page.locator('[data-locopen]').first().click();
  await page.waitForFunction(() => document.getElementById('locDlg').open);
  ok((await txt(page, '#locBody')).includes('هیچ فایلی افزوده نشده'), 'local dialog starts empty');
  ok((await page.locator('#locAddFiles').count()) === 1 && (await page.locator('#locAddDir').count()) === 1, 'dialog has add files / add folder buttons');

  const fname = await page.evaluate(() => BOOKS.find(b => b.slug === 'vulture').chapters[0].p[0][2]);
  const dummy = Buffer.from('ID3-dummy-audio-'.repeat(64));
  await page.locator('#locFiles').setInputFiles([{ name: fname, mimeType: 'audio/mp4', buffer: dummy }]);
  const added = await page.waitForFunction(() => typeof LOCAL !== 'undefined' && LOCAL.names.size === 1, null, { timeout: 5000 }).then(() => true).catch(() => false);
  ok(added, 'known filename accepted into LOCAL');
  await page.waitForTimeout(120);
  ok((await page.locator('#toast').textContent()).includes('۱ فایل افزوده شد'), 'toast reports 1 file added');
  ok((await txt(page, '#locBody')).includes('۱ فایل') && (await txt(page, '#locBody')).includes('مگابایت'), 'dialog shows count and megabytes');
  // IndexedDB record keyed by filename
  const idbInfo = await page.evaluate(async name => await new Promise(res => {
    const r = indexedDB.open('morur-files');
    r.onerror = () => res({ err: true });
    r.onsuccess = () => {
      const db = r.result;
      const rq = db.transaction('f', 'readonly').objectStore('f').get(name);
      rq.onsuccess = () => {
        const v = rq.result;
        res(v ? { sz: v.sz, hasBlob: !!v.b, name: v.b && v.b.name, type: v.b && v.b.type } : null);
      };
      rq.onerror = () => res(null);
    };
  }), fname);
  ok(idbInfo && idbInfo.sz === dummy.length && idbInfo.hasBlob && idbInfo.name === fname, 'IndexedDB morur-files/f stores {b:File, sz} under the filename');
  const idbKeys = await page.evaluate(async () => await new Promise(res => {
    const r = indexedDB.open('morur-files');
    r.onerror = () => res([]);
    r.onsuccess = () => {
      const rq = r.result.transaction('f', 'readonly').objectStore('f').getAllKeys();
      rq.onsuccess = () => res(rq.result.map(String));
      rq.onerror = () => res([]);
    };
  }));
  ok(deepEq(idbKeys, [fname]), 'IndexedDB contains exactly the uploaded filename: ' + idbKeys.join(','));
  await page.locator('#locClose').click();
  await page.waitForTimeout(80);
  ok(!(await page.evaluate(() => document.getElementById('locDlg').open)), 'local dialog closes');
  ok((await txt(page, '#app')).includes('۱ فایل') && (await txt(page, '#app')).includes('مگابایت'), 'stats page reflects local file count and size');

  // playing that episode uses a blob: URL
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.pbtn');
  await page.locator('.pbtn').first().click();
  const isBlob = await waitSrc(page, 'starts', 'blob:', 5000);
  ok(isBlob, 'playing local episode sets audio src to blob: URL');
  ok((await page.evaluate(() => P.local)) === true, 'P.local is true for local playback');
  ok(await page.locator('#bLocal').isVisible() && (await txt(page, '#bLocal')).trim() === 'محلی', 'bar shows محلی indicator');
  await page.locator('#bExpand').click();
  await page.waitForTimeout(100);
  ok((await txt(page, '#fsSrc')).includes('محلی'), 'fullscreen source line shows محلی');
  ok((await page.locator('#fsEps .fsep').first().locator('.fbadge').count()) === 1 && (await txt(page, '#fsEps .fsep .fbadge')).trim() === 'محلی', 'fullscreen episode row has محلی badge');
  await page.locator('#fsClose').click();
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isHidden(), 'fullscreen closes for remaining local-file checks');

  // blob error falls back once to archive.org
  const arch = await archiveUrlFor(page, 'vulture', fname);
  await page.evaluate(() => window.__lastAudio.dispatchEvent(new Event('error')));
  const fb = await waitSrc(page, 'eq', arch, 3000);
  ok(fb, 'audio error on blob falls back to archive.org URL');
  ok((await page.evaluate(() => P.local)) === false, 'P.local false after fallback');
  ok(await page.locator('#bLocal').isHidden(), 'محلی indicator hides after fallback');

  // replay while still stored -> blob again
  await page.locator('.pbtn').first().click();
  ok(await waitSrc(page, 'starts', 'blob:', 5000), 're-playing stored episode uses blob again');

  // delete stored files via fs local dialog
  await page.locator('#bExpand').click();
  await page.waitForTimeout(80);
  await page.locator('#fsLocal').click();
  await page.waitForFunction(() => document.getElementById('locDlg').open);
  ok((await txt(page, '#locBody')).includes('۱ فایل'), 'dialog opened from fs shows stored count');
  c.setDialog(async d => { await d.accept(); });
  await page.locator('#locClear').click();
  const cleared = await page.waitForFunction(() => typeof LOCAL !== 'undefined' && LOCAL.names.size === 0, null, { timeout: 5000 }).then(() => true).catch(() => false);
  ok(cleared, 'clearing local files empties LOCAL');
  await page.waitForTimeout(120);
  ok((await page.locator('#toast').textContent()).includes('فایل‌های محلی پاک شد'), 'clear shows toast');
  ok((await txt(page, '#locBody')).includes('هیچ فایلی افزوده نشده'), 'dialog returns to empty state after clear');
  const keysAfter = await page.evaluate(async () => await new Promise(res => {
    const r = indexedDB.open('morur-files');
    r.onerror = () => res(['err']);
    r.onsuccess = () => {
      const rq = r.result.transaction('f', 'readonly').objectStore('f').getAllKeys();
      rq.onsuccess = () => res(rq.result.map(String));
      rq.onerror = () => res(['err']);
    };
  }));
  ok(keysAfter.length === 0, 'IndexedDB store cleared');
  await page.locator('#locClose').click();
  await page.locator('#fsClose').click();
  await page.waitForTimeout(60);

  // player falls back to archive.org after delete
  await page.locator('.pbtn').first().click();
  const archBack = await waitSrc(page, 'starts', 'https://archive.org/', 5000);
  ok(archBack, 'after deleting local file playback falls back to archive.org URL');
  ok((await page.evaluate(() => window.__src)) === arch, 'fallback src is the archive.org download URL');
  ok(await page.locator('#bLocal').isHidden(), 'محلی indicator hidden for streamed playback');
  // unknown file is skipped
  await page.locator('#bExpand').click();
  await page.waitForTimeout(80);
  await page.locator('#fsLocal').click();
  await page.waitForFunction(() => document.getElementById('locDlg').open);
  await page.locator('#locFiles').setInputFiles([{ name: 'not-a-real-episode.m4a', mimeType: 'audio/mp4', buffer: Buffer.from('x') }]);
  await page.waitForTimeout(200);
  ok((await page.evaluate(() => LOCAL.names.size)) === 0, 'unknown filename is ignored');
  ok((await page.locator('#toast').textContent()).includes('ناشناخته'), 'toast reports skipped unknown file');
  await page.locator('#locClose').click();
  await finishCtx(c, 'local files');
}

// =====================================================================
// 12. stats page (numbers, chart, export, import, wipe)
// =====================================================================
const seedStatsInit = () => {
  try {
    if (sessionStorage.getItem('v30-seeded')) return;
    sessionStorage.setItem('v30-seeded', '1');
    const dk = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const days = {};
    const now = new Date();
    days[dk(now)] = 3725;
    const y = new Date(); y.setDate(y.getDate() - 1); days[dk(y)] = 600;
    const old = new Date(); old.setDate(old.getDate() - 13); days[dk(old)] = 1200;
    const data = {
      v: 1,
      star: { dawn: 1, vulture: 1 },
      lists: [{ id: 'l1', name: 'فهرست نمونه', slugs: ['vulture', 'dawn'], ts: Date.now() }],
      done: { vulture: { 0: { 0: 1 } }, dawn: { 0: { 0: 1, 1: 1 } } },
      pos: {},
      rate: 1.25,
      stats: { days },
    };
    localStorage.setItem('morur-user', JSON.stringify(data));
  } catch {}
};
{
  console.log('\n== stats ==');
  const c = await newCtx({}, [seedStatsInit]);
  const { page } = c;
  await page.goto(URL + '#/stats');
  await page.waitForSelector('.stats');
  await page.waitForTimeout(100);
  const seedU = await getU(page);
  ok(seedU && seedU.stats && Object.keys(seedU.stats.days).length === 3, 'stats fixture seeded (3 listening days)');

  // headline numbers
  const labels = await page.locator('.stats').first().locator('.sl').allTextContents();
  ok(deepEq(labels.map(s => s.trim()), ['زمان شنیدن', 'امروز', '۷ روز گذشته', '۳۰ روز گذشته']), 'headline labels are the 4 spec labels');
  const vals = await page.locator('.stats').first().locator('.sv').allTextContents();
  const durTxt = s => { const m = Math.round(s / 60); return m >= 60 ? `${fa(Math.floor(m / 60))} ساعت و ${fa(m % 60)} دقیقه` : `${fa(m)} دقیقه`; };
  ok(vals[0].trim() === durTxt(3725 + 600 + 1200), 'زمان شنیدن total is correct: ' + vals[0]);
  ok(vals[1].trim() === durTxt(3725), 'امروز is correct: ' + vals[1]);
  ok(vals[2].trim() === durTxt(3725 + 600), '۷ روز گذشته is correct: ' + vals[2]);
  ok(vals[3].trim() === durTxt(3725 + 600 + 1200), '۳۰ روز گذشته is correct: ' + vals[3]);

  // done content numbers
  const doneExpected = await page.evaluate(() => {
    let doneSec = 0, doneEps = 0, totalEps = 0, fin = 0;
    BOOKS.forEach(b => { const st = bookStat(b); doneSec += st.doneSec; doneEps += st.doneEps; totalEps += st.eps; if (st.finished) fin++; });
    return { doneEps, totalEps, fin, n: BOOKS.length };
  });
  const dv = await page.locator('.stats').nth(1).locator('.sv').allTextContents();
  ok(dv[0].trim().length > 0, 'done content time shown: ' + dv[0]);
  ok(dv[1].trim() === `${fa(doneExpected.doneEps)} از ${fa(doneExpected.totalEps)}`, `done episodes count matches (${doneExpected.doneEps}/${doneExpected.totalEps})`);
  ok(dv[2].trim() === `${fa(doneExpected.fin)} از ${fa(doneExpected.n)} کتاب`, `finished books count «از ۴۴ کتاب» matches (${dv[2]})`);

  // 14 day chart
  ok((await page.locator('.chart .cbar').count()) === 14, 'chart has 14 bars');
  ok(await page.locator('.chart').evaluate(el => getComputedStyle(el).direction === 'ltr'), 'chart is direction ltr');
  const barTitles = await page.locator('.chart .cbar').evaluateAll(els => els.map(e => e.getAttribute('title')));
  const dates = await page.evaluate(() => {
    const out = []; const dk = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    for (let i = 13; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); out.push({ k: dk(d), wd: 'ی د س چ پ ج ش'.split(' ')[d.getDay()] }); }
    return out;
  });
  ok(barTitles[0].startsWith(dates[0].k), 'first bar is oldest day (13 days ago)');
  ok(barTitles[13].startsWith(dates[13].k), 'last bar is today');
  ok((await page.locator('.chart .cbar').first().locator('.cweek').textContent()).trim() === dates[0].wd, 'first bar weekday letter is correct (Saturday-first)');
  ok((await page.locator('.chart .cbar').last().locator('.cweek').textContent()).trim() === dates[13].wd, 'last bar weekday letter is correct');
  ok((await page.locator('.chart .cbar:not(.zero)').count()) === 3, 'exactly 3 non-zero bars for 3 seeded days');
  const wheights = await page.locator('.chart .cbar:not(.zero) .cbart i').evaluateAll(els => els.map(e => parseFloat(e.style.height)));
  ok(wheights.every(h => h > 0), 'non-zero bars have positive height');
  ok(wheights[Math.min(2, wheights.length - 1)] >= 99 || wheights[0] >= 99, 'largest bar reaches ~100% of max');
  ok((await page.locator('.chart .cbar.zero').count()) === 11, 'zero bars have .zero class');
  ok(barTitles[13].includes('ساعت') || barTitles[13].includes('دقیقه'), 'bar tooltip title includes duration');
  await page.screenshot({ path: path.join(os.tmpdir(), 'morur-stats.png') });

  // export triggers download
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 5000 }).catch(() => null),
    page.locator('#expBtn').click(),
  ]);
  ok(!!download, 'export triggers a download');
  if (download) {
    const sug = download.suggestedFilename();
    ok(/^morur-user-\d{4}-\d{2}-\d{2}\.json$/.test(sug), 'downloaded filename morur-user-YYYY-MM-DD.json: ' + sug);
    const expPath = path.join(os.tmpdir(), `morur-export-${Date.now()}.json`);
    await download.saveAs(expPath);
    const j = JSON.parse(fs.readFileSync(expPath, 'utf8'));
    ok(j.app === 'morur', 'export JSON has app:"morur"');
    ok(j.v === 1, 'export JSON has v:1');
    ok(typeof j.exported === 'string' && !isNaN(Date.parse(j.exported)), 'export JSON has ISO exported timestamp');
    ok(!!j.data && typeof j.data === 'object' && deepEq(j.data, seedU), 'export JSON data matches current U');

    // mutate state, then import the exported file back
    await nav(page, '', 'home');
    await page.waitForSelector('#shelves .card');
    await page.locator('#shelves [data-star="dawn"]').first().click();
    await page.locator('#shelves [data-star="vulture"]').first().click();
    await page.waitForTimeout(60);
    ok(Object.keys((await getU(page)).star).length === 0, 'state mutated before import (stars cleared)');
    await nav(page, '#/stats', 'stats');
    await page.waitForSelector('#expBtn');
    c.setDialog(async d => { await d.accept(); });
    await page.locator('#impFile').setInputFiles(expPath);
    const restored = await page.waitForFunction(s => {
      const u = JSON.parse(localStorage.getItem('morur-user') || '{}');
      return u.star && u.star.dawn === 1 && u.star.vulture === 1 && u.lists && u.lists.length === 1;
    }, null, { timeout: 5000 }).then(() => true).catch(() => false);
    ok(restored, 'import restores exported state into morur-user');
    ok(deepEq(await getU(page), j.data), 'imported state deep-equals exported data');
    const impDialog = c.dialogs[c.dialogs.length - 1];
    ok(impDialog.type === 'confirm' && impDialog.message.includes('جایگزین'), 'import asks for confirm() before replacing');
    await page.waitForTimeout(80);
    const rv = await page.locator('.stats').first().locator('.sv').allTextContents();
    ok(rv[1].trim() === durTxt(3725), 'stats page numbers reflect imported data');
    ok((await page.locator('.chart .cbar:not(.zero)').count()) === 3, 'stats chart reflects imported data');

    // invalid import shows alert, keeps state
    c.setDialog(async d => { await d.accept(); });
    await page.locator('#impFile').setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{"app":"other","v":1,"data":{}}') });
    await page.waitForFunction(() => true);
    await page.waitForTimeout(250);
    const lastDialog = c.dialogs[c.dialogs.length - 1];
    ok(lastDialog.type === 'alert' && lastDialog.message.includes('معتبر نیست'), 'invalid import alerts and aborts');
    ok(deepEq(await getU(page), j.data), 'invalid import leaves state untouched');
    fs.unlinkSync(expPath);
  }

  // wipe clears everything (confirm once)
  await page.locator('#wipeBtn').click();
  await page.waitForTimeout(200);
  const wiped = await page.waitForFunction(() => localStorage.getItem('morur-user') === null, null, { timeout: 3000 }).then(() => true).catch(() => false);
  ok(wiped, 'wipe removes morur-user key');
  const wipeDialog = c.dialogs[c.dialogs.length - 1];
  ok(wipeDialog.type === 'confirm' && wipeDialog.message.includes('پاک شود'), 'wipe asks for confirm()');
  ok((await txt(page, '#toast')).includes('داده‌های من پاک شد'), 'wipe shows toast');
  const afterWipe = await page.evaluate(() => ({ star: Object.keys(U.star).length, lists: U.lists.length, rate: U.rate, days: Object.keys(U.stats.days).length, done: Object.keys(U.done).length }));
  ok(afterWipe.star === 0 && afterWipe.lists === 0 && afterWipe.rate === 1 && afterWipe.days === 0 && afterWipe.done === 0, 'wipe resets in-memory U to defaults');
  await page.waitForTimeout(100);
  ok((await page.locator('.chart .cbar.zero').count()) === 14, 'stats chart is empty after wipe');
  ok((await page.locator('.stats').first().locator('.sv').first().textContent()).trim() === '۰ دقیقه', 'stats headline is zero after wipe');
  await page.reload();
  await page.waitForSelector('.stats');
  await page.waitForTimeout(80);
  ok((await page.locator('.stats').first().locator('.sv').first().textContent()).trim() === '۰ دقیقه', 'wipe persists after reload');
  await finishCtx(c, 'stats');
}

// =====================================================================
// 13. authors / topics (counts + no dead links)
// =====================================================================
{
  console.log('\n== authors + topics ==');
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL);
  await page.waitForSelector('#shelves .card');
  const links = new Set();
  const collectLinks = async () => {
    const arr = await page.evaluate(() => [...document.querySelectorAll('a[href^="#/topic/"], a[href^="#/author/"]')].map(a => a.getAttribute('href')));
    arr.forEach(h => links.add(h));
  };
  await collectLinks();
  await nav(page, '#/topics', 'topics');
  await page.waitForSelector('.tcard');
  await collectLinks();
  // topic index cards: counts + hours match TOPICS data
  const topicCards = await page.locator('.tcard').evaluateAll(els => els.map(e => ({ href: e.getAttribute('href'), title: e.querySelector('h2').textContent.trim(), meta: [...e.querySelectorAll('.tstats span')].map(x => x.textContent.replace(/\s+/g, ' ').trim()).join(' · '), th: (e.querySelector('.th') || {}).textContent })));
  const expTopics = await page.evaluate(() => TOPICS.map(t => { const st = slugsStat(t.b); return { href: '#/topic/' + t.s, title: t.t, meta: `${fa(st.n)} کتاب · ${hoursTxt(st.hours)}`, th: t.h }; }));
  ok(topicCards.length === expTopics.length, `topics index has ${expTopics.length} cards`);
  let allTopicsOk = true;
  for (const e of expTopics) {
    const got = topicCards.find(x => x.href === e.href);
    if (!got || got.title !== e.title || got.meta !== e.meta || got.th !== e.th) { allTopicsOk = false; console.log('   topic mismatch', e.href, got, e); }
  }
  ok(allTopicsOk, 'topic cards show correct title/hashtag/count/hours');

  // topic page capital
  await nav(page, '#/topic/capital', 'topic');
  await page.waitForSelector('.pagehead h1');
  const cap = await page.evaluate(() => { const t = TOPICS.find(x => x.s === 'capital'); const st = slugsStat(t.b); return { t: t.t, n: t.b.length, meta: `${fa(st.n)} کتاب` }; });
  ok((await txt(page, '#app h1')).trim() === cap.t, 'topic page h1 is the topic title');
  ok((await txt(page, '#app .pagehead .stat')).includes(cap.meta), 'topic page stat shows member count');
  ok((await page.locator('#app .grid .card').count()) === cap.n, `topic page lists all ${cap.n} member books`);
  const capTeachers = await page.locator('#app .grid .card').evaluateAll(els => els.map(e => e.getAttribute('href')));
  const capSlugs = await page.evaluate(() => TOPICS.find(x => x.s === 'capital').b.map(s => '#/' + s));
  ok(deepEq(capTeachers.slice().sort(), capSlugs.slice().sort()), 'topic page book cards match TOPICS.b');

  // authors index counts
  await nav(page, '#/authors', 'authors');
  await page.waitForSelector('.arow');
  const aRows = await page.locator('.arow').evaluateAll(els => els.map(e => ({ href: e.getAttribute('href'), meta: e.querySelector('.ameta').textContent.trim(), name: e.querySelector('.aname').textContent.trim() })));
  const expAuthors = await page.evaluate(() => {
    return AUTHORS.map(a => ({ ...a, books: BOOKS.filter(b => (b.au || []).includes(a.s)) })).filter(a => a.books.length)
      .sort((x, y) => y.books.length - x.books.length || x.n.localeCompare(y.n, 'fa'))
      .map(a => ({ href: '#/author/' + a.s, name: a.n, meta: `${fa(a.books.length)} کتاب · ${hoursTxt(a.books.reduce((s, b) => s + (b.h || 0), 0))}` }));
  });
  ok(aRows.length === expAuthors.length, `authors index lists ${expAuthors.length} authors`);
  ok(deepEq(aRows.map(r => r.href), expAuthors.map(a => a.href)), 'authors index is sorted by count desc then name');
  ok(aRows.every((r, i) => r.name === expAuthors[i].name && r.meta === expAuthors[i].meta), 'author rows show correct name/count/hours');

  // author page mike-davis
  await nav(page, '#/author/mike-davis', 'author');
  await page.waitForSelector('.pagehead h1');
  const md = await page.evaluate(() => {
    const bs = BOOKS.filter(b => (b.au || []).includes('mike-davis'));
    return { name: AUTHORS.find(a => a.s === 'mike-davis').n, n: bs.length, slugs: bs.map(b => '#/' + b.slug), meta: `${fa(bs.length)} کتاب` };
  });
  // author photo + split co-authors
  ok((await page.locator('#app .pagehead img.ahero').count()) === 1, 'author page shows the author photo');
  ok(await page.locator('#app .pagehead img.ahero').evaluate(img => img.complete && img.naturalWidth > 0), 'author photo actually loads');
  await nav(page, '#/dawn', 'book');
  await page.waitForSelector('.by');
  const dawnLinks = await page.locator('.by a').evaluateAll(els => els.map(e => [e.getAttribute('href'), e.textContent.trim()]));
  ok(dawnLinks.length === 2 && dawnLinks[0][0] === '#/author/david-graeber' && dawnLinks[1][0] === '#/author/david-wengrow', 'co-authors are split: dawn shows two separate author links: ' + JSON.stringify(dawnLinks));
  await nav(page, '#/author/david-graeber', 'author');
  await page.waitForSelector('.pagehead h1');
  ok((await txt(page, '#app .grid')).includes('بدهی') && (await txt(page, '#app .grid')).includes('سپیده‌دم'), 'merged author page (david-graeber) lists books from both solo and co-authored entries');
  await nav(page, '#/authors', 'authors');
  await page.waitForSelector('.arow');
  ok((await page.locator('.arow img.aphoto').count()) === aRows.length, 'authors index shows one photo per author');
  await nav(page, '#/author/mike-davis', 'author');
  await page.waitForSelector('.pagehead h1');
  ok((await txt(page, '#app h1')).trim() === md.name, 'author page h1 is the author name');
  ok((await txt(page, '#app .pagehead .stat')).includes(md.meta), 'author page stat shows book count');
  ok((await page.locator('#app .grid .card').count()) === md.n, 'author page lists all their books');
  const mdHrefs = await page.locator('#app .grid .card').evaluateAll(els => els.map(e => e.getAttribute('href')));
  ok(deepEq(mdHrefs.slice().sort(), md.slugs.slice().sort()), 'author page books match BOOKS with that as');

  // unknown author/topic graceful
  await nav(page, '#/author/no-such-author');
  await page.waitForTimeout(80);
  ok((await txt(page, '#app')).includes('پیدا نشد'), 'unknown author shows not-found message');
  await nav(page, '#/topic/no-such-topic');
  await page.waitForTimeout(80);
  ok((await txt(page, '#app')).includes('پیدا نشد'), 'unknown topic shows not-found message');

  // gather every topic/author link from every book page (live + SOON)
  const slugs = await page.evaluate(() => BOOKS.map(b => b.slug).concat((window.SOON || []).map(b => b.slug)));
  for (const s of slugs) {
    await page.evaluate(x => { location.hash = '#/' + x; }, s);
    await page.waitForFunction(x => typeof CUR !== 'undefined' && CUR.kind === 'book' && CUR.arg && CUR.arg.slug === x, s, { timeout: 3000 }).catch(() => {});
    await collectLinks();
  }
  // a book page's topic chips should exist for vulture's tg
  const vTg = await page.evaluate(() => BOOKS.find(b => b.slug === 'vulture').tg || []);
  const vHrefs = await page.evaluate(() => { location.hash = '#/vulture'; return true; });
  await page.waitForFunction(() => typeof CUR !== 'undefined' && CUR.kind === 'book' && CUR.arg.slug === 'vulture');
  await page.waitForTimeout(50);
  const chipHrefs = await page.locator('.tchips a').evaluateAll(els => els.map(e => e.getAttribute('href')));
  ok(vTg.every(s => chipHrefs.includes('#/topic/' + s)), 'book page renders topic chips for every tg slug');
  ok((await page.locator('.by a').getAttribute('href')) === '#/author/grace-blakeley', 'book page author is a link to author page');

  // every collected topic/author link resolves to a page with an h1
  const linksArr = [...links].sort();
  ok(linksArr.length >= 8 + 20, `collected ${linksArr.length} distinct topic/author links across the site`);
  let dead = 0;
  for (const h of linksArr) {
    await page.evaluate(x => { location.hash = x; }, h);
    const isTopic = h.startsWith('#/topic/');
    const got = await page.waitForFunction(tt => {
      if (typeof CUR === 'undefined') return false;
      if (tt && CUR.kind !== 'topic') return false;
      if (!tt && CUR.kind !== 'author') return false;
      const h1 = document.querySelector('#app h1');
      return !!(h1 && h1.textContent.trim().length > 0);
    }, isTopic, { timeout: 2500 }).then(() => true).catch(() => false);
    if (!got) { dead++; console.log('   dead link:', h); }
  }
  ok(dead === 0, `all ${linksArr.length} topic/author links resolve to a page with an h1 (dead: ${dead})`);
  ok(c.errors.length === 0, 'no console errors while walking all book/topic/author pages' + (c.errors.length ? ': ' + c.errors[0] : ''));
  await finishCtx(c, 'authors+topics');
}

// =====================================================================
await browser.close();
stopServer();
console.log(`\n${total - fails.length}/${total} checks passed`);
if (fails.length) {
  console.log(`\n${fails.length} FAILED:`);
  for (const f of fails) console.log(' - ' + f);
}
process.exit(fails.length ? 1 : 0);
