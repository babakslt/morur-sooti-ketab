// v31 restyle test: SVG icon sprite, 5-theme system, RTL skip icons, layout at 1280×900 and 390×844.
// Run:  node tests/restyle_v31.mjs
// Serves the site on 127.0.0.1:8801, stubs HTMLAudioElement (no real audio fetched),
// and exits non-zero when any check fails.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8801;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const URL = ORIGIN + '/';
const THEMES = ['latte', 'cappuccino', 'solarized', 'gruvbox', 'tokyo', 'nord', 'dracula', 'mocha'];
const LIGHT = new Set(['latte', 'cappuccino', 'solarized']);
const fails = [];
let total = 0;
const ok = (cond, msg) => { total++; if (!cond) fails.push(msg); console.log((cond ? 'ok   ' : 'FAIL ') + msg); };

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

// ---------- fake audio + helpers ----------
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

function firstPaintProbe() {
  window.__thDCL = null; window.__bgDCL = null; window.__thLog = [];
  document.addEventListener('readystatechange', () => {
    window.__thLog.push([document.readyState, document.documentElement && document.documentElement.dataset.theme]);
  });
  document.addEventListener('DOMContentLoaded', () => {
    window.__thDCL = document.documentElement.dataset.theme;
    window.__bgDCL = getComputedStyle(document.documentElement).backgroundColor;
    window.__thLog.push(['DCL', window.__thDCL]);
  });
  window.addEventListener('load', () => window.__thLog.push(['load', document.documentElement.dataset.theme]));
}

const browser = await chromium.launch();

async function newCtx({ viewport = { width: 1280, height: 900 }, storageState, initScripts = [] } = {}) {
  const ctx = await browser.newContext({ viewport, storageState });
  const page = await ctx.newPage();
  const errors = [], requests = [];
  page.on('pageerror', e => errors.push('pageerror: ' + String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('request', r => {
    const u = r.url();
    if (!u.startsWith(URL) && !u.startsWith('blob:') && !u.startsWith('data:')) requests.push(u);
  });
  await page.addInitScript(fakeAudioInit);
  for (const s of initScripts) await ctx.addInitScript(s);
  return { ctx, page, errors, requests };
}

const storageWithTheme = theme => ({
  cookies: [],
  origins: [{ origin: ORIGIN, localStorage: [{ name: 'morur-theme', value: theme }] }],
});

async function playFirstPbtn(page) {
  await page.waitForSelector('.pbtn');
  await page.locator('.pbtn').first().click();
  await page.waitForFunction(() => !!window.__src);
  await page.waitForTimeout(40);
}

// luminance helper injected into page.evaluate blocks (WCAG-ish on sRGB)
const LUM_FN = `const lumOf = s => {
  const m = String(s).match(/rgba?\\(([^)]+)\\)/);
  if (!m) return null;
  const [r, g, b] = m[1].split(',').slice(0, 3).map(parseFloat);
  const f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};`;

const ICON_AUDIT_FN = `() => {
  const symbols = [...document.querySelectorAll('svg symbol')].map(s => s.id);
  const set = new Set(symbols);
  const uses = [...document.querySelectorAll('use')];
  const bad = [];
  for (const u of uses) {
    const h = u.getAttribute('href') || u.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
    if (!h.startsWith('#') || !set.has(h.slice(1))) bad.push(h || '(empty)');
  }
  return { symbols: symbols.length, uses: uses.length, bad };
}`;

const GLYPH_RE = /[⏮⏭❚▶★☆⤢↗←→]/;

// =====================================================================
// 1. theme system: picker, persistence, aria-pressed, colours, routes
// =====================================================================
console.log('\n== theme system ==');
for (const theme of THEMES) {
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL);
  await page.waitForSelector('.card');
  await page.waitForTimeout(60);

  ok(await page.locator('#thPop').isHidden(), `[${theme}] theme popover starts hidden`);
  const thBtn = await page.evaluate(() => {
    const b = document.getElementById('thBtn');
    if (!b) return null;
    const use = b.querySelector('svg.ic use');
    const svg = b.querySelector('svg.ic');
    const r = svg ? svg.getBoundingClientRect() : { width: 0, height: 0 };
    return {
      href: use ? (use.getAttribute('href') || use.getAttributeNS('http://www.w3.org/1999/xlink', 'href')) : null,
      symbolExists: !!(use && document.getElementById((use.getAttribute('href') || '').slice(1))),
      size: [r.width, r.height],
    };
  });
  ok(!!thBtn && thBtn.href === '#i-palette' && thBtn.symbolExists && thBtn.size[0] > 0 && thBtn.size[1] > 0,
    `[${theme}] #thBtn has a visible palette icon`);

  await page.locator('#thBtn').click();
  await page.waitForTimeout(40);
  ok(await page.locator('#thPop').isVisible(), `[${theme}] #thBtn opens the theme popover`);
  const pop = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#thPop [data-th]')];
    const pp = rows.filter(r => r.getAttribute('aria-pressed') === 'true').map(r => r.dataset.th);
    return {
      ids: rows.map(r => r.dataset.th),
      rows: rows.length,
      pressed: pp,
      theme: document.documentElement.dataset.theme,
      allHaveCheck: rows.every(r => !!r.querySelector('use[href="#i-check"]')),
      hasHeader: !!document.querySelector('#thPop .th-h'),
    };
  });
  ok(pop.rows === THEMES.length && JSON.stringify(pop.ids) === JSON.stringify(THEMES), `[${theme}] popover has 5 rows [${pop.ids.join(',')}]`);
  ok(pop.pressed.length === 1 && pop.pressed[0] === pop.theme && pop.theme === 'latte',
    `[${theme}] exactly one current row matches initial light theme (${pop.pressed.join(',')})`);
  ok(pop.allHaveCheck, `[${theme}] every theme row carries the #i-check icon`);

  // click the row
  await page.locator(`#thPop [data-th="${theme}"]`).click();
  await page.waitForTimeout(40);
  const afterPick = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    ls: localStorage.getItem('morur-theme'),
    pressed: [...document.querySelectorAll('#thPop [data-th][aria-pressed="true"]')].map(r => r.dataset.th),
    allPressed: [...document.querySelectorAll('#thPop [data-th]')].map(r => [r.dataset.th, r.getAttribute('aria-pressed')]),
  }));
  ok(afterPick.theme === theme, `[${theme}] clicking row sets documentElement.dataset.theme (${afterPick.theme})`);
  ok(afterPick.ls === theme, `[${theme}] clicking row writes localStorage["morur-theme"] (${afterPick.ls})`);
  ok(afterPick.pressed.length === 1 && afterPick.pressed[0] === theme, `[${theme}] clicked row is the only aria-pressed=true row`);
  ok(afterPick.allPressed.every(([t, v]) => v === (t === theme ? 'true' : 'false')), `[${theme}] all other rows aria-pressed=false`);

  // outside click closes
  if (await page.locator('#thPop').isHidden()) await page.locator('#thBtn').click();
  await page.waitForTimeout(30);
  const hashBefore = await page.evaluate(() => location.hash);
  await page.locator('#app .hd h1').click();
  await page.waitForTimeout(50);
  ok(await page.locator('#thPop').isHidden(), `[${theme}] outside click closes the theme popover`);
  ok((await page.evaluate(() => location.hash)) === hashBefore, `[${theme}] outside click does not navigate (${hashBefore || '#'})`);

  // Esc closes
  await page.locator('#thBtn').click();
  await page.waitForTimeout(30);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(50);
  ok(await page.locator('#thPop').isHidden(), `[${theme}] Escape closes the theme popover`);
  ok((await page.evaluate(() => location.hash)) === hashBefore, `[${theme}] Escape on theme popover does not navigate`);

  // reload persistence
  await page.reload();
  await page.waitForSelector('.card');
  await page.waitForTimeout(60);
  const afterReload = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    ls: localStorage.getItem('morur-theme'),
    pressed: [...document.querySelectorAll('#thPop [data-th][aria-pressed="true"]')].map(r => r.dataset.th),
    popHidden: document.getElementById('thPop').hidden,
  }));
  ok(afterReload.theme === theme, `[${theme}] theme survives reload (${afterReload.theme})`);
  ok(afterReload.ls === theme, `[${theme}] morur-theme survives reload (${afterReload.ls})`);
  ok(afterReload.pressed.length === 1 && afterReload.pressed[0] === theme, `[${theme}] current row stays pressed after reload`);
  ok(afterReload.popHidden, `[${theme}] popover is closed after reload`);

  // text colour luminance on home, book page, stats
  for (const route of ['#/', '#/vulture', '#/stats']) {
    const eb = c.errors.length;
    if (route === '#/') {
      // already on home after reload
    } else {
      await page.goto(URL + route);
      await page.waitForSelector('#app h1');
      await page.waitForTimeout(100);
    }
    const col = await page.evaluate(`${LUM_FN} (() => {
      const body = getComputedStyle(document.body).color;
      const bg = getComputedStyle(document.documentElement).backgroundColor;
      return { body, bg, tl: lumOf(body), bl: lumOf(bg), theme: document.documentElement.dataset.theme, h1: !!document.querySelector('#app h1') };
    })()`);
    ok(col.theme === theme, `[${theme}] ${route} keeps theme after navigation (${col.theme})`);
    ok(col.h1, `[${theme}] ${route} renders an h1`);
    ok(c.errors.length === eb, `[${theme}] ${route} no console/page errors${c.errors.length > eb ? ': ' + c.errors.slice(eb).join(' | ') : ''}`);
    if (route !== '#/stats') {
      if (!LIGHT.has(theme)) {
        ok(col.tl > 0.5, `[${theme}] ${route} body text is light (luminance ${col.tl.toFixed(3)} > 0.5; ${col.body})`);
      } else {
        ok(col.tl < 0.5, `[${theme}] ${route} body text is dark (luminance ${col.tl.toFixed(3)} < 0.5; ${col.body})`);
      }
      const bgLight = LIGHT.has(theme);
      ok(bgLight ? col.bl > 0.5 : col.bl < 0.5, `[${theme}] ${route} page background brightness matches theme (${col.bl.toFixed(3)}; ${col.bg})`);
      ok(Math.abs(col.tl - col.bl) > 0.35, `[${theme}] ${route} text/background luminance contrast is clear (${Math.abs(col.tl - col.bl).toFixed(3)})`);
    }
  }
  ok(c.errors.length === 0, `[theme ${theme}] no page/console errors across #/, #/vulture, #/stats${c.errors.length ? ': ' + c.errors.slice(0, 3).join(' | ') : ''}`);
  ok(c.requests.length === 0, `[theme ${theme}] no external requests${c.requests.length ? ': ' + c.requests.slice(0, 3).join(' ') : ''}`);
  await c.ctx.close();
}

// =====================================================================
// 2. no flash: theme is on <html> already at DOMContentLoaded
// =====================================================================
console.log('\n== no-flash (theme applied before paint) ==');
{
  const check = async (theme, state) => {
    const c = await newCtx({ storageState: state, initScripts: [firstPaintProbe] });
    const { page } = c;
    await page.goto(URL);
    await page.waitForSelector('.card');
    await page.waitForTimeout(80);
    const m = await page.evaluate(`${LUM_FN} (() => ({
      dcl: window.__thDCL,
      bgDCL: window.__bgDCL,
      bgl: lumOf(window.__bgDCL),
      log: window.__thLog,
      now: document.documentElement.dataset.theme,
      ls: localStorage.getItem('morur-theme'),
    }))()`);
    const expected = theme || 'latte';
    ok(m.dcl === expected, `[${expected}] dataset.theme is already "${expected}" at DOMContentLoaded (got ${m.dcl})`);
    ok(m.now === expected, `[${expected}] dataset.theme stays "${expected}" after load (got ${m.now})`);
    ok(m.ls === expected, `[${expected}] localStorage["morur-theme"] is "${expected}" (got ${m.ls})`);
    ok(Array.isArray(m.log) && m.log.length > 0 && m.log.every(([, t]) => t === expected),
      `[${expected}] no transient theme during readyState/log (${JSON.stringify(m.log)})`);
    const bgLight = LIGHT.has(expected);
    ok(bgLight ? m.bgl > 0.5 : m.bgl < 0.3,
      `[${expected}] theme background already applied at DOMContentLoaded (luminance ${m.bgl == null ? 'n/a' : m.bgl.toFixed(3)}; ${m.bgDCL})`);
    ok(c.errors.length === 0, `[${expected}] no console/page errors during early theme boot${c.errors.length ? ': ' + c.errors.join(' | ') : ''}`);
    await c.ctx.close();
  };
  await check(null, undefined); // default -> light
  for (const theme of THEMES) await check(theme, storageWithTheme(theme));
}

// =====================================================================
// 3. icon integrity + RTL skip icons + player buttons
// =====================================================================
console.log('\n== icon integrity ==');
{
  const c = await newCtx();
  const { page } = c;
  await page.goto(URL);
  await page.waitForSelector('.card');
  await page.waitForTimeout(60);

  const lede = (await page.locator('#app .lede').first().textContent()) || '';
  ok(!lede.includes('▶'), 'hero lede contains no ▶ glyph');
  ok(lede.includes('ابزارهای ماشینی') && lede.includes('دوستان خود هم معرفی کنید'), 'hero lede uses the new subtitle copy');

  const homeStars = await page.evaluate(() => {
    const els = [...document.querySelectorAll('#shelves .star')];
    return {
      n: els.length,
      noStarIcon: els.filter(e => !e.querySelector('use[href="#i-star"]')).length,
      glyph: els.filter(e => /[★☆]/.test(e.textContent || '')).length,
      pressedAttrs: els.every(e => e.getAttribute('aria-pressed') === 'true' || e.getAttribute('aria-pressed') === 'false'),
    };
  });
  ok(homeStars.n > 0, `home cards render star buttons (${homeStars.n})`);
  ok(homeStars.noStarIcon === 0, 'every card star button uses #i-star');
  ok(homeStars.glyph === 0, 'card star buttons contain no ★/☆ text');
  ok(homeStars.pressedAttrs, 'card star buttons carry aria-pressed');

  // pick a topic + author route to include in the walk
  await page.goto(URL + '#/topics');
  await page.waitForSelector('#app h1');
  await page.waitForTimeout(80);
  const topicHref = await page.locator('#app a[href^="#/topic/"]').first().getAttribute('href');
  await page.goto(URL + '#/authors');
  await page.waitForSelector('#app h1');
  await page.waitForTimeout(80);
  const authorHref = await page.locator('#app a[href^="#/author/"]').first().getAttribute('href');

  const routes = ['#/', '#/vulture', '#/stats', '#/topics', '#/authors', '#/lists', '#/starred', topicHref, authorHref].filter(Boolean);
  for (const r of routes) {
    const eb = c.errors.length;
    await page.goto(URL + r);
    await page.waitForSelector('#app h1');
    await page.waitForTimeout(80);
    const a = await page.evaluate(`(${ICON_AUDIT_FN})()`);
    ok(a.symbols >= 25, `route ${r}: sprite has at least 25 <symbol> ids (${a.symbols})`);
    ok(a.uses > 0 && a.bad.length === 0, `route ${r}: every <use> resolves to a symbol (${a.uses} uses${a.bad.length ? ', bad: ' + [...new Set(a.bad)].slice(0, 5).join(',') : ''})`);
    ok(c.errors.length === eb, `route ${r}: no console/page errors${c.errors.length > eb ? ': ' + c.errors.slice(eb).join(' | ') : ''}`);
  }

  // book page: ticks + label star
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.ch');
  await page.waitForTimeout(80);
  const book = await page.evaluate(() => {
    const all = [...document.querySelectorAll('[data-tick],[data-chtick],[data-btick]')];
    const star = document.querySelector('.sideacts [data-star-label]');
    return {
      ticks: all.length,
      tick: document.querySelectorAll('[data-tick]').length,
      chtick: document.querySelectorAll('[data-chtick]').length,
      btick: document.querySelectorAll('[data-btick]').length,
      badCheck: all.filter(e => !e.querySelector('use[href="#i-check"]')).length,
      glyph: all.filter(e => /[✓]/.test(e.textContent || '')).length,
      starIcon: star && star.querySelector('use') ? (star.querySelector('use').getAttribute('href') || star.querySelector('use').getAttributeNS('http://www.w3.org/1999/xlink', 'href')) : null,
      starText: star ? star.textContent.trim() : null,
      starGlyph: star ? /[★☆]/.test(star.textContent || '') : null,
    };
  });
  ok(book.tick > 0 && book.chtick > 0 && book.btick > 0, `book page renders ticks (${book.tick} part, ${book.chtick} chapter, ${book.btick} book)`);
  ok(book.badCheck === 0, 'book page ticks all contain use #i-check');
  ok(book.glyph === 0, 'book page ticks contain no ✓ text');
  ok(book.starIcon === '#i-star' && book.starText === 'ستاره' && book.starGlyph === false,
    `book page star label button is icon + ستاره (icon ${book.starIcon}, text «${book.starText}»)`);

  // player bar
  await playFirstPbtn(page);
  await page.waitForFunction(() => !document.getElementById('bar').hidden);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(80);

  const bar = await page.evaluate(`(() => {
    const q = s => document.querySelector(s);
    const href = el => { const u = el && el.querySelector('use'); return u ? (u.getAttribute('href') || u.getAttributeNS('http://www.w3.org/1999/xlink', 'href')) : null; };
    const glyph = ${GLYPH_RE};
    const acts = [...document.querySelectorAll('#bar button, #bar a')];
    const blbl = q('#bList .blbl');
    return {
      bPlay: href(q('#bPlay')), bPlayAria: q('#bPlay').getAttribute('aria-label'),
      bListIcon: href(q('#bList')), bListLabel: blbl ? blbl.textContent.trim() : null,
      bListLabelDisplay: blbl ? getComputedStyle(blbl).display : null,
      bListHasLabelInSpan: !!blbl,
      bSleepIcon: href(q('#bSleep')), bSleepText: q('#bSleep').textContent.trim(),
      glyphBtns: acts.filter(e => glyph.test(e.textContent || '')).map(e => e.id || e.className),
      glyphRegion: glyph.test(q('#bar').textContent || ''),
      paused: window.__lastAudio.paused,
    };
  })()`);
  ok(bar.paused === false, 'audio is playing before bar icon checks');
  ok(bar.bPlay === '#i-pause' && bar.bPlayAria === 'توقف', `#bPlay shows #i-pause + aria-label توقف while playing (${bar.bPlay}, ${bar.bPlayAria})`);
  ok(bar.bListIcon === '#i-list' && bar.bListHasLabelInSpan && bar.bListLabel === 'فصل‌ها' && bar.bListLabelDisplay !== 'none',
    `#bList has #i-list icon + visible span.blbl «${bar.bListLabel}» on desktop`);
  ok(bar.bSleepIcon === '#i-moon' && bar.bSleepText.includes('خواب'), `#bSleep has moon icon + خواب label (${bar.bSleepText})`);
  ok(bar.glyphBtns.length === 0, `#bar buttons/links contain no mechanical glyphs${bar.glyphBtns.length ? ': ' + bar.glyphBtns.join(',') : ''}`);
  ok(bar.glyphRegion === false, '#bar text contains no mechanical glyphs');

  await page.locator('#bPlay').click();
  await page.waitForTimeout(60);
  const barPaused = await page.evaluate(() => {
    const b = document.getElementById('bPlay');
    const u = b.querySelector('use');
    return { paused: window.__lastAudio.paused, href: u && u.getAttribute('href'), aria: b.getAttribute('aria-label') };
  });
  ok(barPaused.paused === true && barPaused.href === '#i-play' && barPaused.aria === 'پخش',
    `#bPlay pause switches to #i-play + aria-label پخش (${barPaused.href}, ${barPaused.aria})`);
  await page.locator('#bPlay').click();
  await page.waitForTimeout(60);
  const barResumed = await page.evaluate(() => {
    const b = document.getElementById('bPlay');
    const u = b.querySelector('use');
    return { paused: window.__lastAudio.paused, href: u && u.getAttribute('href'), aria: b.getAttribute('aria-label') };
  });
  ok(barResumed.paused === false && barResumed.href === '#i-pause' && barResumed.aria === 'توقف',
    `#bPlay resume switches back to #i-pause + aria-label توقف (${barResumed.href}, ${barResumed.aria})`);

  // sleep cycle keeps the moon icon + label
  await page.locator('#bSleep').click();
  await page.waitForTimeout(60);
  const sleep = await page.evaluate(() => {
    const b = document.getElementById('bSleep');
    const u = b.querySelector('use');
    return { href: u && u.getAttribute('href'), text: b.textContent.trim() };
  });
  ok(sleep.href === '#i-moon' && sleep.text.includes('۱۵′'), `#bSleep cycle keeps moon icon + shows 15′ (${sleep.href}, ${sleep.text})`);

  // open fullscreen
  await page.locator('#bExpand').click();
  await page.waitForFunction(() => !document.getElementById('fs').hidden);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(100);

  const fs = await page.evaluate(`(() => {
    const q = s => document.querySelector(s);
    const href = el => { const u = el && el.querySelector('use'); return u ? (u.getAttribute('href') || u.getAttributeNS('http://www.w3.org/1999/xlink', 'href')) : null; };
    const glyph = ${GLYPH_RE};
    const acts = [...document.querySelectorAll('#fs button, #fs a')];
    const ticks = [...document.querySelectorAll('#fsEps [data-tick]')];
    const prevRect = q('#i-prev rect'), nextRect = q('#i-next rect');
    return {
      fsPrev: href(q('#fsPrev')), fsNext: href(q('#fsNext')),
      fsPlay: href(q('#fsPlay')), fsPlayAria: q('#fsPlay').getAttribute('aria-label'),
      fsStarIcon: href(q('#fsStar')), fsStarLabel: q('#fsStar').textContent.trim(), fsStarPressed: q('#fsStar').getAttribute('aria-pressed'),
      fsSleepIcon: href(q('#fsSleep')), fsSleepLabel: q('#fsSleep').textContent.trim(),
      ticks: ticks.length,
      ticksBad: ticks.filter(e => !e.querySelector('use[href="#i-check"]')).length,
      ticksGlyph: ticks.filter(e => /[✓]/.test(e.textContent || '')).length,
      glyphBtns: acts.filter(e => glyph.test(e.textContent || '')).map(e => e.id || e.className),
      glyphRegion: glyph.test(q('#fs').textContent || ''),
      prevX: prevRect ? parseFloat(prevRect.getAttribute('x')) : NaN,
      nextX: nextRect ? parseFloat(nextRect.getAttribute('x')) : NaN,
    };
  })()`);
  ok(fs.fsPrev === '#i-prev', `#fsPrev uses #i-prev (${fs.fsPrev})`);
  ok(fs.fsNext === '#i-next', `#fsNext uses #i-next (${fs.fsNext})`);
  ok(fs.fsPlay === '#i-pause' && fs.fsPlayAria === 'توقف', `#fsPlay shows #i-pause + توقف while playing (${fs.fsPlay}, ${fs.fsPlayAria})`);
  ok(fs.fsStarIcon === '#i-star' && fs.fsStarLabel === 'ستاره' && fs.fsStarPressed === 'false',
    `#fsStar is icon + ستاره (pressed=${fs.fsStarPressed})`);
  ok(fs.fsSleepIcon === '#i-moon' && fs.fsSleepLabel.includes('۱۵′'), `#fsSleep has moon icon + synced label (${fs.fsSleepLabel})`);
  ok(fs.ticks > 0 && fs.ticksBad === 0 && fs.ticksGlyph === 0,
    `#fsEps ticks (${fs.ticks}) all use #i-check and carry no ✓ text`);
  ok(fs.glyphBtns.length === 0, `#fs buttons/links contain no mechanical glyphs${fs.glyphBtns.length ? ': ' + fs.glyphBtns.join(',') : ''}`);
  ok(fs.glyphRegion === false, '#fs text contains no mechanical glyphs');
  ok(fs.prevX > 12, `#i-prev bar rect x=${fs.prevX} > 12 (bar on the right, RTL-correct)`);
  ok(fs.nextX < 8, `#i-next bar rect x=${fs.nextX} < 8 (bar on the left, RTL-correct)`);

  // fs play toggle
  await page.locator('#fsPlay').click();
  await page.waitForTimeout(60);
  const fsPaused = await page.evaluate(() => {
    const b = document.getElementById('fsPlay');
    const u = b.querySelector('use');
    return { paused: window.__lastAudio.paused, href: u && u.getAttribute('href'), aria: b.getAttribute('aria-label'), barHref: (document.querySelector('#bPlay use') || {}).getAttribute && document.querySelector('#bPlay use').getAttribute('href') };
  });
  ok(fsPaused.paused === true && fsPaused.href === '#i-play' && fsPaused.aria === 'پخش' && fsPaused.barHref === '#i-play',
    `#fsPlay pause -> #i-play/پخش and #bPlay stays in sync (${fsPaused.href}, ${fsPaused.aria}, bar ${fsPaused.barHref})`);
  await page.locator('#fsPlay').click();
  await page.waitForTimeout(60);
  const fsResumed = await page.evaluate(() => {
    const b = document.getElementById('fsPlay');
    const u = b.querySelector('use');
    return { paused: window.__lastAudio.paused, href: u && u.getAttribute('href'), aria: b.getAttribute('aria-label') };
  });
  ok(fsResumed.paused === false && fsResumed.href === '#i-pause' && fsResumed.aria === 'توقف',
    `#fsPlay resume -> #i-pause/توقف (${fsResumed.href}, ${fsResumed.aria})`);

  // fs star toggle via icon/label/state
  await page.locator('#fsStar').click();
  await page.waitForTimeout(80);
  const fsStarOn = await page.evaluate(() => {
    const b = document.getElementById('fsStar');
    const u = b.querySelector('use');
    return { href: u && u.getAttribute('href'), text: b.textContent.trim(), on: b.classList.contains('on'), pressed: b.getAttribute('aria-pressed') };
  });
  ok(fsStarOn.href === '#i-star' && fsStarOn.text === 'ستاره‌دار' && fsStarOn.on && fsStarOn.pressed === 'true',
    `#fsStar toggles to ستاره‌دار + .on + aria-pressed=true (${fsStarOn.text})`);
  await page.locator('#fsStar').click();
  await page.waitForTimeout(60);
  const fsStarOff = await page.evaluate(() => {
    const b = document.getElementById('fsStar');
    return { text: b.textContent.trim(), on: b.classList.contains('on'), pressed: b.getAttribute('aria-pressed') };
  });
  ok(fsStarOff.text === 'ستاره' && !fsStarOff.on && fsStarOff.pressed === 'false', `#fsStar toggles back to ستاره`);

  // all <use> valid with bar + fullscreen open
  const a2 = await page.evaluate(`(${ICON_AUDIT_FN})()`);
  ok(a2.symbols >= 25 && a2.uses > 0 && a2.bad.length === 0,
    `open player + fullscreen: all ${a2.uses} <use> refs resolve (${a2.symbols} symbols${a2.bad.length ? ', bad: ' + [...new Set(a2.bad)].slice(0, 5).join(',') : ''})`);

  ok(c.errors.length === 0, `icon/player block: no console/page errors${c.errors.length ? ': ' + c.errors.slice(0, 3).join(' | ') : ''}`);
  ok(c.requests.length === 0, `icon/player block: no external requests`);
  await c.ctx.close();
}

// =====================================================================
// 4a. layout 1280×900: fullscreen fits without scroll in every theme
// =====================================================================
console.log('\n== layout 1280×900 fullscreen ==');
{
  const c = await newCtx();
  const { page } = c;
  for (const theme of THEMES) {
    await page.goto(URL + '#/vulture');
    await page.evaluate(t => { try { localStorage.setItem('morur-theme', t); } catch (e) {} }, theme);
    await page.reload();
    await page.waitForSelector('.pbtn');
    const applied = await page.evaluate(() => document.documentElement.dataset.theme);
    ok(applied === theme, `[${theme}] theme applied before layout measurement (${applied})`);
    await playFirstPbtn(page);
    await page.waitForFunction(() => !document.getElementById('bar').hidden);
    await page.locator('#bExpand').click();
    await page.waitForFunction(() => !document.getElementById('fs').hidden);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(120);
    const m = await page.evaluate(() => {
      const f = document.getElementById('fs');
      return {
        sh: f.scrollHeight, ch: f.clientHeight,
        sw: f.scrollWidth, cw: f.clientWidth,
        theme: document.documentElement.dataset.theme,
        docSW: document.documentElement.scrollWidth, iw: innerWidth,
        closeVisible: !!(document.getElementById('fsClose').offsetParent || document.getElementById('fsClose').getClientRects().length),
      };
    });
    ok(m.theme === theme, `[${theme}] documentElement theme is ${theme} while measuring`);
    ok(m.sh <= m.ch, `[${theme}] 1280×900 #fs fits without vertical scroll (scrollHeight ${m.sh} ≤ clientHeight ${m.ch})`);
    ok(m.sw <= m.cw, `[${theme}] 1280×900 #fs has no horizontal overflow (${m.sw} ≤ ${m.cw})`);
    ok(m.docSW <= m.iw, `[${theme}] 1280×900 page has no horizontal overflow (${m.docSW} ≤ ${m.iw})`);
    ok(m.closeVisible, `[${theme}] #fsClose visible in fullscreen`);
  }
  ok(c.errors.length === 0, `layout desktop: no console/page errors${c.errors.length ? ': ' + c.errors.slice(0, 3).join(' | ') : ''}`);
  await c.ctx.close();
}

// =====================================================================
// 4b/4c. layout 390×844: bar buttons inside viewport, fullscreen reachability
// =====================================================================
console.log('\n== layout 390×844 ==');
{
  const c = await newCtx({ viewport: { width: 390, height: 844 } });
  const { page } = c;
  await page.goto(URL + '#/vulture');
  await page.waitForSelector('.pbtn');
  await page.waitForTimeout(80);
  const preBar = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth }));
  ok(preBar.sw <= preBar.iw, `390×844 book page no horizontal overflow (${preBar.sw} ≤ ${preBar.iw})`);

  await playFirstPbtn(page);
  await page.waitForFunction(() => !document.getElementById('bar').hidden);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(120);

  const bar = await page.evaluate(() => {
    const kids = [...document.querySelectorAll('.bacts > *')].map(e => {
      const r = e.getBoundingClientRect();
      return { id: e.id || e.className, left: r.left, right: r.right, width: r.width, height: r.height };
    });
    const blbl = document.querySelector('#bList .blbl');
    const th = document.getElementById('thBtn');
    const tr = th.getBoundingClientRect();
    const hit = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2);
    return {
      kids,
      blblDisplay: blbl ? getComputedStyle(blbl).display : null,
      docSW: document.documentElement.scrollWidth, iw: innerWidth,
      thInView: tr.left >= 0 && tr.right <= innerWidth && tr.top >= 0 && tr.bottom <= innerHeight,
      thHitSelf: !!hit && (hit === th || th.contains(hit)),
    };
  });
  ok(bar.kids.length >= 5, `390×844 .bacts has its action buttons (${bar.kids.length})`);
  for (const k of bar.kids) {
    ok(k.width > 0 && k.left >= 0 && k.right <= 390,
      `390×844 .bacts child ${k.id} inside viewport (left ${k.left.toFixed(1)} ≥ 0, right ${k.right.toFixed(1)} ≤ 390)`);
  }
  ok(bar.blblDisplay === 'none', `390×844 #bList .blbl is hidden on mobile (display: ${bar.blblDisplay})`);
  ok(bar.docSW <= bar.iw, `390×844 with bar open no horizontal overflow (scrollWidth ${bar.docSW} ≤ innerWidth ${bar.iw})`);
  ok(bar.thInView, '390×844 #thBtn within viewport with bar open');
  ok(bar.thHitSelf, '390×844 #thBtn reachable (hit-test) with bar open');

  // mobile theme popover fits and works
  await page.locator('#thBtn').click();
  await page.waitForTimeout(50);
  const pop = await page.evaluate(() => {
    const p = document.getElementById('thPop');
    const r = p.getBoundingClientRect();
    return {
      visible: !p.hidden,
      rows: p.querySelectorAll('[data-th]').length,
      inView: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
      pressed: [...p.querySelectorAll('[data-th][aria-pressed="true"]')].map(x => x.dataset.th),
      rect: [r.left, r.top, r.right, r.bottom].map(v => Math.round(v)),
      iw: innerWidth, ih: innerHeight,
    };
  });
  ok(pop.visible && pop.rows === THEMES.length && pop.inView,
    `390×844 theme popover visible with 5 rows inside viewport (${pop.rect.join(',')} in ${pop.iw}×${pop.ih})`);
  ok(pop.pressed.length === 1 && pop.pressed[0] === 'latte', '390×844 theme popover marks exactly latte as current initially');
  await page.locator('#thPop [data-th="tokyo"]').click();
  await page.waitForTimeout(50);
  ok(await page.evaluate(() => document.documentElement.dataset.theme === 'tokyo' && localStorage.getItem('morur-theme') === 'tokyo'),
    '390×844 picking tokyo writes dataset.theme + morur-theme');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(50);
  ok(await page.locator('#thPop').isHidden(), '390×844 Escape closes the theme popover');

  // fullscreen
  await page.locator('#bExpand').click();
  await page.waitForFunction(() => !document.getElementById('fs').hidden);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(120);
  const fs = await page.evaluate(() => {
    const desc = el => {
      if (!el) return 'null';
      const btn = el.closest && el.closest('button');
      const base = el.tagName + (el.id ? '#' + el.id : '') + (el.getAttribute && el.getAttribute('href') ? '[' + el.getAttribute('href') + ']' : '');
      return btn ? `${base} in #${btn.id}` : base;
    };
    const close = document.getElementById('fsClose');
    const cr = close.getBoundingClientRect();
    const clHit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
    const th = document.getElementById('fsTh');
    const tr = th.getBoundingClientRect();
    const thHit = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2);
    const f = document.getElementById('fs');
    return {
      docSW: document.documentElement.scrollWidth, iw: innerWidth,
      fsSW: f.scrollWidth, fsCW: f.clientWidth,
      closeInView: cr.left >= 0 && cr.right <= innerWidth && cr.top >= 0 && cr.bottom <= innerHeight,
      closeHitSelf: !!clHit && (clHit === close || close.contains(clHit)),
      closeHitDesc: desc(clHit),
      thInView: tr.left >= 0 && tr.right <= innerWidth && tr.top >= 0 && tr.bottom <= innerHeight,
      thHitSelf: !!thHit && (thHit === th || th.contains(thHit)),
      thHitDesc: desc(thHit),
      thRect: [tr.left, tr.top, tr.right, tr.bottom].map(v => Math.round(v)),
      closeRect: [cr.left, cr.top, cr.right, cr.bottom].map(v => Math.round(v)),
    };
  });
  ok(fs.docSW <= fs.iw, `390×844 fullscreen no page horizontal overflow (scrollWidth ${fs.docSW} ≤ innerWidth ${fs.iw})`);
  ok(fs.fsSW <= fs.fsCW, `390×844 fullscreen #fs no horizontal overflow (${fs.fsSW} ≤ ${fs.fsCW})`);
  ok(fs.closeInView, `390×844 #fsClose inside viewport (${fs.closeRect.join(',')})`);
  ok(fs.closeHitSelf, `390×844 #fsClose reachable/hit-testable in fullscreen (hit: ${fs.closeHitDesc})`);
  ok(fs.thInView, `390×844 #fsTh theme button within viewport bounds in fullscreen (${fs.thRect.join(',')})`);
  ok(fs.thHitSelf, `390×844 #fsTh reachable while fullscreen open (hit-test hit: ${fs.thHitDesc})`);
  await page.locator('#fsTh').click();
  await page.waitForTimeout(80);
  ok(await page.locator('#thPop').isVisible(), '390×844 #fsTh opens the theme popover inside fullscreen');
  await page.locator('#thPop [data-th="nord"]').click();
  await page.waitForTimeout(60);
  ok(await page.evaluate(() => document.documentElement.dataset.theme) === 'nord', '390×844 switching theme from fullscreen applies (nord)');
  ok(await page.locator('#fs').isVisible(), '390×844 fullscreen stays open after picking a theme');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(60);
  ok(await page.locator('#thPop').isHidden(), '390×844 Esc closes theme popover first');
  ok(await page.locator('#fs').isVisible(), '390×844 Esc did not close fullscreen while popover was open');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(60);
  ok(await page.locator('#fs').isHidden(), '390×844 second Esc closes fullscreen');
  await page.locator('#bExpand').click();
  await page.waitForTimeout(80);
  ok(await page.locator('#fs').isVisible(), '390×844 fullscreen reopens for close-button check');

  await page.locator('#fsClose').click();
  await page.waitForTimeout(80);
  ok(await page.locator('#fs').isHidden(), '390×844 clicking #fsClose closes fullscreen');
  await page.locator('#thBtn').click();
  await page.waitForTimeout(50);
  ok(await page.locator('#thPop').isVisible(), '390×844 #thBtn usable again after closing fullscreen');
  await page.keyboard.press('Escape');

  ok(c.errors.length === 0, `390×844 block: no console/page errors${c.errors.length ? ': ' + c.errors.slice(0, 3).join(' | ') : ''}`);
  ok(c.requests.length === 0, `390×844 block: no external requests${c.requests.length ? ': ' + c.requests.slice(0, 3).join(' ') : ''}`);
  await c.ctx.close();
}

await browser.close();
stopServer();
console.log(`\n${total - fails.length}/${total} checks passed`);
if (fails.length) {
  console.log(`\n${fails.length} FAILED:`);
  for (const f of fails) console.log(' - ' + f);
}
process.exit(fails.length ? 1 : 0);
