// Smoke test for the catalog player (headless Chromium via Playwright).
// Run:  node tests/player_check.mjs
// Serves the site on 127.0.0.1:8765, stubs HTMLAudioElement so no real audio is fetched,
// and walks: grid -> book page -> play part -> pause/resume -> next -> rate -> seek -> sleep -> close -> resume after reload.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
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

for (let i = 0; i < 50; i++) {
  try { const r = await fetch(URL); if (r.ok) break; } catch {}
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

// 1) grid
await page.goto(URL);
await page.waitForSelector('.card');
ok((await page.locator('.card').count()) >= 33, 'grid renders book cards');
ok((await txt('.hd h1')).includes('مرور'), 'grid heading present');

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

// 6) rate
await page.locator('#bRate').click();
ok((await txt('#bRate')).startsWith('۱٫۲۵'), 'rate button cycles to 1.25');
ok((await page.evaluate(() => window.__lastAudio.playbackRate)) === 1.25, 'playbackRate applied to audio');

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
await page.locator('#bPlay').click();
await page.waitForFunction(() => window.__src);
ok((await page.evaluate(() => window.__src)) === A + '02-introduction-2.m4a', 'resume loads the saved part');
await page.waitForFunction(() => window.__lastAudio.currentTime === 123).catch(() => {});
ok((await page.evaluate(() => window.__lastAudio.currentTime)) === 123, 'resume seeks to saved time');

// 10) close
await page.locator('#bClose').click();
ok(await page.locator('#bar').isHidden(), 'close hides the bar');
ok((await page.evaluate(() => localStorage.getItem('morur-pos'))) === null, 'close clears saved position');

// 11) book without archive audio keeps telegram links
await page.goto(URL + '#/debt');
await page.waitForSelector('.ch');
ok((await page.locator('.pbtn').count()) === 0 && (await page.locator('.parts a.part').count()) > 0, 'non-audio book keeps telegram part links');

ok(errors.length === 0, 'no page errors: ' + errors.slice(0, 2).join(' | '));
await browser.close();
stop();
console.log(fails.length ? `\n${fails.length} FAILED` : '\nall checks passed');
process.exit(fails.length ? 1 : 0);
