// Smoke test for the catalog player (headless Chromium via Playwright).
// Run:  node tests/player_check.mjs
// Serves the site on 127.0.0.1:8796, stubs HTMLAudioElement so no real audio is fetched,
// and walks: shelves -> results grid -> book page -> play part -> pause/resume -> next -> rate -> seek -> sleep -> close -> resume after reload.
// v32: home is shelves (#shelves) + search results (#results), side panel (#side) replaces the old .nav.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8796;
const URL = `http://127.0.0.1:${PORT}/`;
const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? 'ok   ' : 'FAIL ') + msg); };

const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1', '--directory', ROOT], { stdio: 'ignore' });
const stop = () => { try { server.kill(); } catch {} };
process.on('exit', stop);

const probe = () => new Promise(res => {
  const r = http.get(URL, s => { s.resume(); s.on('end', () => res(s.statusCode === 200)); });
  r.on('error', () => res(false));
});
for (let i = 0; i < 50; i++) {
  if (await probe()) break;
  await new Promise(r => setTimeout(r, 100));
}

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

await page.addInitScript(() => {
  class FakeAudio extends EventTarget {
    constructor() {
      super();
      this._src = ''; this.currentTime = 0; this.duration = NaN;
      this.paused = true; this.playbackRate = 1; this._t = 0;
      window.__lastAudio = this;
    }
    set src(v) {
      this._src = v; window.__src = v;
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
});

const A = 'https://archive.org/download/farsi-audio-vulture-capitalism/';
const txt = sel => page.locator(sel).textContent();

// 1) home: shelves + side panel
await page.goto(URL);
await page.waitForSelector('#shelves .shelf');
ok((await page.locator('#shelves .shelf').count()) === 10, 'home renders 10 shelves');
ok((await page.evaluate(() => new Set([...document.querySelectorAll('#shelves .cardwrap a.card')].map(a => a.getAttribute('href'))).size)) >= 44, 'shelves cover all book cards');
ok((await txt('.hd h1')).includes('مرور'), 'home heading present');
ok((await txt('.ver')).includes('نسخه ۳۵'), 'footer shows v32');
ok((await txt('#side .side-brand')).trim() === 'مرور صوتی کتاب', 'side panel brand present');

// 1b) playable badge: one per archive.org book (checked on the flat search-results grid)
// shelves repeat cards, so use #results: query «ا» matches every book.
const nBooksPage = await page.evaluate(() => BOOKS.length);
await page.locator('#q').fill('ا');
await page.waitForSelector('#results .cardwrap');
ok((await page.locator('#results .cardwrap').count()) === nBooksPage, `search shows all ${nBooksPage} books in #results`);
const badge = await page.evaluate(() => {
  const wraps = [...document.querySelectorAll('#results .cardwrap')];
  const pairs = wraps.map(w => ({ slug: w.querySelector('a.card').getAttribute('href').slice(2), pf: !!w.querySelector('.pf') }));
  const bad = pairs.filter(p => { const b = BOOKS.find(x => x.slug === p.slug); return p.pf !== !!(b && b.ia); }).map(p => p.slug);
  const n = pairs.filter(p => p.pf).length;
  const playable = BOOKS.filter(b => b.ia).length;
  const c = document.querySelector('#results .card .pf')?.closest('.shot');
  let geo = null;
  if (c) { const s = c.getBoundingClientRect(), p = c.querySelector('.pf').getBoundingClientRect();
    geo = { dx: Math.abs((p.left + p.width / 2) - (s.left + s.width / 2)), gap: Math.round(s.bottom - p.bottom), size: Math.round(p.width) }; }
  return { n, playable, bad, geo };
});
ok(badge.n === badge.playable && badge.playable >= 6 && badge.bad.length === 0, `one playable badge per archive.org book (${badge.n}${badge.bad.length ? ', mismatched: ' + badge.bad.join(',') : ''})`);
ok(!!badge.geo && badge.geo.dx <= 2 && badge.geo.gap >= 6 && badge.geo.gap <= 22 && badge.geo.size >= 48, 'badge centred at bottom of cover and at least 48px');
const pf = page.locator('#results .card .pf').first();
ok((await pf.evaluate(el => getComputedStyle(el).opacity)) === '0.75', 'play badge rests at 0.75 opacity');
await page.locator('#results .card:has(.pf)').first().hover();
await page.waitForTimeout(250);
ok((await pf.evaluate(el => getComputedStyle(el).opacity)) === '1', 'play badge goes opaque on cover hover');
const cols = () => page.evaluate(() => getComputedStyle(document.querySelector('#results')).gridTemplateColumns.split(' ').length);
ok((await cols()) === 6, 'wide viewport: 6 grid columns');
await page.setViewportSize({ width: 900, height: 900 });
ok((await cols()) === 4, 'medium viewport: 4 grid columns');
await page.setViewportSize({ width: 520, height: 900 });
ok((await cols()) === 2, 'narrow viewport: 2 grid columns');
await page.setViewportSize({ width: 1280, height: 900 });
await page.locator('#q').fill('');
await page.waitForTimeout(120);

// 2) book page with audio
await page.goto(URL + '#/vulture');
await page.waitForSelector('.pbtn');
ok((await page.locator('.pbtn').count()) === 53, 'vulture has 53 playable part buttons');
ok(await page.locator('#bar').isHidden(), 'player bar starts hidden');

// 3) play first part
await page.locator('.pbtn').first().click();
await page.waitForFunction(() => window.__src);
ok((await page.evaluate(() => window.__src)) === A + '01-introduction-1.m4a', 'first part loads archive.org mp3 URL');
ok(await page.locator('#bar').isVisible(), 'player bar shown after play');
ok((await page.locator('.pbtn.on').count()) === 1, 'active part highlighted');
await page.waitForFunction(() => document.getElementById('bDur').textContent.includes('16:40') || document.getElementById('bDur').textContent.includes('۱۶:۴۰'));
ok(true, 'duration formatted after metadata');

// 4) pause / resume via bar button
await page.locator('#bPlay').click();
ok(await page.evaluate(() => window.__lastAudio.paused) === true, 'play button pauses');
await page.locator('#bPlay').click();
ok(await page.evaluate(() => window.__lastAudio.paused) === false, 'play button resumes');

// 5) ended -> next part
await page.evaluate(() => window.__lastAudio.dispatchEvent(new Event('ended')));
await page.waitForFunction(() => (window.__src || '').endsWith('02-introduction-2.m4a'));
ok(true, 'ended advances to next part');
ok((await page.locator('.pbtn.on').count()) === 1, 'highlight follows the playing part');

// 6) rate via popover (v30: #bRate no longer cycles presets)
ok(await page.locator('#ratePop').isHidden(), 'speed popover starts hidden');
await page.locator('#bRate').click();
ok(await page.locator('#ratePop').isVisible(), '#bRate opens the speed popover');
ok((await page.locator('#ratePop [data-rate-range]').count()) === 1, 'popover has a speed range slider');
ok((await page.locator('#ratePop [data-rate]').count()) === 6, 'popover has 6 preset chips');
ok((await txt('#bRate')).startsWith('۱×'), 'rate label still shows 1x before choosing');
await page.locator('#ratePop [data-rate="1.25"]').click();
ok((await txt('#bRate')).startsWith('۱٫۲۵'), 'preset 1.25 updates the rate label');
ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 1.25, 'playbackRate applied to audio');
ok((await page.evaluate(() => JSON.parse(localStorage.getItem('morur-user')).rate)) === 1.25, 'rate persisted in morur-user');
await page.locator('#ratePop [data-rate-range]').evaluate(el => { el.value = '0.75'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 0.75 && (await txt('#bRate')).startsWith('۰٫۷۵'), 'slider changes playbackRate and label');
await page.locator('#ratePop [data-rate="1.25"]').click();
ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 1.25, 'preset restores 1.25');
await page.keyboard.press('Escape');
ok(await page.locator('#ratePop').isHidden(), 'Escape closes the speed popover');

// 7) seek
await page.locator('#bSeek').evaluate(el => { el.value = 500; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); });
ok((await page.evaluate(() => window.__lastAudio.currentTime)) === 500, 'seek slider sets currentTime');

// 8) sleep timer label
await page.locator('#bSleep').click();
ok((await txt('#bSleep')).includes('۱۵'), 'sleep timer cycles to 15 min');
await page.locator('#bSleep').click(); await page.locator('#bSleep').click(); await page.locator('#bSleep').click();

// 9) resume after reload
await page.evaluate(() => { const a = window.__lastAudio; a.currentTime = 123; a.dispatchEvent(new Event('pause')); });
await page.reload();
await page.waitForSelector('.pbtn');
ok(await page.locator('#bar').isVisible(), 'bar reappears after reload with saved position');
ok((await txt('#bCur')).includes('۲:۰۳'), 'saved position shown (2:03)');
ok((await txt('#bRate')).startsWith('۱٫۲۵'), 'rate persisted across reload');
await page.locator('#bPlay').click();
await page.waitForFunction(() => window.__src);
ok((await page.evaluate(() => window.__src)) === A + '02-introduction-2.m4a', 'resume loads the saved part');
await page.waitForFunction(() => window.__lastAudio.currentTime === 123).catch(() => {});
ok((await page.evaluate(() => window.__lastAudio.currentTime)) === 123, 'resume seeks to saved time');
ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 1.25, 'persisted rate applied on reload');

// 9b) chapter/episode list panel inside the player
ok((await page.locator('#bSub').getAttribute('href')) === '#/vulture', 'book title in bar links to the book page');
ok(await page.locator('#plpanel').isHidden(), 'episode panel starts hidden');
await page.locator('#bList').click();
ok(await page.locator('#plpanel').isVisible(), 'chapter list button opens the panel');
const vch = await page.evaluate(() => BOOKS.find(b => b.slug === 'vulture').chapters);
ok((await page.locator('.plp-ch').count()) === vch.length, 'panel lists every chapter');
ok((await page.locator('.plp-ch.on').count()) === 1, 'playing chapter is highlighted');
ok((await page.locator('.plp-p').count()) === vch[0].p.length, 'panel lists the episodes of the playing chapter');
ok((await page.locator('.plp-p.on').count()) === 1, 'playing episode is highlighted');
ok((await page.locator('.plp-book').getAttribute('href')) === '#/vulture', 'panel book link opens the dedicated page');
await page.locator('.plp-ch').nth(1).click();
ok((await page.locator('.plp-p').count()) === vch[1].p.length, 'choosing another chapter shows its episodes');
await page.locator('.plp-p').first().click();
await page.waitForFunction(f => (window.__src || '').endsWith(f), vch[1].p[0][2]).catch(() => {});
ok((await page.evaluate(() => window.__src)).endsWith(vch[1].p[0][2]), 'episode button in the panel plays that episode');
ok((await page.locator('.plp-p.on').count()) === 1, 'panel highlight follows the new episode');

// 10) close
await page.locator('#bClose').click();
ok(await page.locator('#bar').isHidden(), 'close hides the bar');
ok(await page.locator('#plpanel').isHidden(), 'close also hides the episode panel');
ok((await page.evaluate(() => localStorage.getItem('morur-pos'))) === null, 'legacy morur-pos key is never written');
const uAfterClose = await page.evaluate(() => JSON.parse(localStorage.getItem('morur-user')));
ok(!!(uAfterClose && uAfterClose.pos && uAfterClose.pos.vulture), 'close keeps saved position in morur-user for the continue shelf');

// 11) book without archive audio keeps telegram links
await page.goto(URL + '#/debt');
await page.waitForSelector('.ch');
ok((await page.locator('.pbtn').count()) === 0 && (await page.locator('.parts a.part').count()) > 0, 'non-audio book keeps telegram part links');

ok(errors.length === 0, 'no page errors: ' + errors.slice(0, 2).join(' | '));
await browser.close();
stop();
console.log(fails.length ? `\n${fails.length} FAILED` : '\nall checks passed');
process.exit(fails.length ? 1 : 0);
