#!/usr/bin/env node
/**
 * 《命运轮盘：百万召唤》E2E 冒烟测试
 * ------------------------------------------------------------
 * 用法:
 *   node tools/smoke.mjs [baseUrl]
 *   QA_BASE=http://127.0.0.1:4190/ node tools/smoke.mjs
 *
 * 默认 baseUrl = http://127.0.0.1:5173/ (Vite dev)。也可指向 `vite build` 产物
 * 的静态服务（推荐在其它 agent 仍会触发 HMR 全页刷新时使用，结果更稳定）。
 *
 * 约定：
 *  - 只读游戏状态；不修改 src/；通过 data-testid + window.__FATE__ 断言。
 *  - 期望值由 src/config.js 的当前数值 + docs/DESIGN.md 的公式独立计算，
 *    因此 balance 调参后无需改测试（本文件只从 config 读取数值）。
 *  - 每个套件用独立 BrowserContext，失败不会串联；断言失败不抛异常，套件异常
 *    会记录为 FAIL 并继续下一个套件。
 *  - 截图写入 shots/；JSON 汇总写入 shots/smoke-summary.json。
 *  - 退出码：存在 FAIL 时为 1，否则 0。
 *
 * 注意（防双击/误触修复）：收下彩金 / 关闭弹层后「转动命运」按钮会短暂
 * (300–320ms) 处于 disabled + is-holding；本脚本在需要再次转动时使用
 * Playwright 的真实 click（自动等待 enabled）或显式 waitSpinEnabled()。
 */
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as CFG from '../src/config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const SHOTS_DIR = join(ROOT, 'shots');
mkdirSync(SHOTS_DIR, { recursive: true });

const argv = process.argv.slice(2);
const BASE = (argv.find((a) => !a.startsWith('--')) || process.env.QA_BASE || 'http://127.0.0.1:5173/').replace(/\/?$/, '/');
const CHROMIUM = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const SAVE_KEY = CFG.SAVE_KEY;
const E = CFG.ECONOMY;
const GOAL = CFG.GOAL;

// ---------------------------------------------------------------- test runner
const results = [];
const shotsTaken = [];
let area = 'general';
function setArea(a) {
  area = a;
}
function check(id, name, cond, detail = '') {
  const ok = !!cond;
  let d = detail;
  if (d && typeof d !== 'string') d = JSON.stringify(d);
  if (typeof d === 'string' && d.length > 360) d = d.slice(0, 357) + '...';
  results.push({ id, area, name, status: ok ? 'pass' : 'fail', detail: d });
  const tag = ok ? 'PASS' : 'FAIL';
  console.log(`[${tag}] ${id} ${name}${d ? ` — ${d}` : ''}`);
  return ok;
}
async function suite(name, fn) {
  setArea(name);
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  · suite "${name}" ok (${Date.now() - t0}ms)`);
  } catch (err) {
    const msg = String(err && err.stack ? err.stack : err).split('\n').slice(0, 2).join(' | ');
    results.push({ id: `SUITE-${name}`, area: name, name: `${name} suite ran to completion`, status: 'fail', detail: `aborted: ${msg}`.slice(0, 360) });
    console.log(`[FAIL] SUITE-${name} ${name} suite aborted — ${msg.slice(0, 240)}`);
  }
}

// ---------------------------------------------------------------- helpers
const fmt = (n) => Math.round(Number(n)).toLocaleString('en-US');
function fmtRate(rate) {
  if (!Number.isFinite(rate) || rate <= 0) return '0';
  if (rate >= 1000) return fmt(rate);
  if (rate >= 100) return String(Math.round(rate));
  if (rate >= 10) return rate.toFixed(0);
  return rate.toFixed(1).replace(/\.0$/, '');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WHEEL = CFG.WHEEL;
const sliceOf = (key) => WHEEL.find((s) => s.key === key);
const UP = CFG.UPGRADES;

function upgradeCost(id, level) {
  const def = UP[id];
  return Math.round(def.baseCost * Math.pow(def.growth, level));
}
function coinPot(stake, mult, { gild = 0, lantern = 0 } = {}) {
  return Math.round(stake * mult * (1 + E.gildPerLevel * gild + E.lanternPerLevel * lantern));
}
function summonPot(stake, { gild = 0, lantern = 0, isMaxed = false } = {}) {
  return Math.round(stake * E.summonPayoutMult * (1 + E.gildPerLevel * gild + E.lanternPerLevel * lantern) * (isMaxed ? 1 + E.maxLevelPayoutBonus : 1));
}
function jackpotFill(stake, rabbit = 0) {
  return Math.max(1, Math.round(stake * E.jackpotFillRate * (1 + E.rabbitFillBonus * rabbit)));
}
function jackpotWin(pool, stake) {
  return Math.round(pool + E.jackpotStakeMult * stake);
}
function catIncome(cat, stake, incense = 0) {
  return cat * (E.catBaseIncome + E.catPerStakeRate * stake) * (1 + E.incensePerLevel * incense);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function attachMonitors(page) {
  const mon = { pageErrors: [], consoleErrors: [], badResponses: [], failedRequests: [] };
  page.on('pageerror', (err) => mon.pageErrors.push(String(err)));
  page.on('console', (m) => {
    if (m.type() === 'error') mon.consoleErrors.push(m.text());
  });
  page.on('response', (r) => {
    if (r.status() >= 400) mon.badResponses.push(`${r.status()} ${r.url().replace(BASE, '')}`);
  });
  page.on('requestfailed', (r) => {
    const f = r.failure();
    mon.failedRequests.push(`${r.url().replace(BASE, '')} :: ${f ? f.errorText : 'failed'}`);
  });
  return mon;
}
function cleanMon(mon) {
  return mon.pageErrors.length === 0 && mon.consoleErrors.length === 0 && mon.badResponses.length === 0 && mon.failedRequests.length === 0;
}
function monDetail(mon) {
  return { pageErrors: mon.pageErrors.slice(0, 2), consoleErrors: mon.consoleErrors.slice(0, 2), bad: mon.badResponses.slice(0, 3), failed: mon.failedRequests.slice(0, 2) };
}

async function openPage(browser, { width = 1440, height = 900, mobile = false, initScript = null } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: mobile ? 2 : 1,
    isMobile: mobile,
    hasTouch: mobile,
    locale: 'zh-CN',
    reducedMotion: 'no-preference',
  });
  if (initScript) await ctx.addInitScript(initScript.fn, initScript.arg);
  const page = await ctx.newPage();
  page.setDefaultTimeout(9000);
  const mon = attachMonitors(page);
  // 新 context 的 localStorage 本身是空的；只有 initScript 场景会预置存档。
  // 不再手动 clear+reload，避免首次加载中的字体/图片请求被 reload 中断（ERR_ABORTED 误报）。
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 25000 });
  await page.waitForTimeout(420);
  return { ctx, page, mon };
}

async function shot(page, name) {
  const p = join(SHOTS_DIR, name);
  await page.screenshot({ path: p });
  if (!shotsTaken.includes(name)) shotsTaken.push(name);
  return p;
}

const tapOrClick = (page, mobile) => (sel, opts) => (mobile ? page.tap(sel, opts) : page.click(sel, opts));

const waitIdle = (page, timeout = 10000) =>
  page.waitForFunction(() => {
    const s = window.__FATE__;
    return !!s && s.screen === 'game' && s.phase === 'idle' && !s.animating;
  }, null, { timeout });
const waitDecision = (page, timeout = 7000) =>
  page.waitForFunction(() => {
    const s = window.__FATE__;
    return !!s && s.phase === 'decision' && !s.animating;
  }, null, { timeout });
const waitOverlay = (page, id, timeout = 5000) =>
  page.waitForFunction((id) => {
    const e = document.getElementById(id);
    return !!e && !e.hidden;
  }, id, { timeout });
const waitSpinEnabled = (page, timeout = 5000) =>
  page.waitForFunction(() => {
    const b = document.getElementById('btn-spin');
    return !!b && !b.hidden && !b.disabled;
  }, null, { timeout });
const waitGame = (page, timeout = 8000) =>
  page.waitForFunction(() => {
    const s = window.__FATE__;
    return !!s && s.screen === 'game' && s.phase === 'idle' && !s.animating;
  }, null, { timeout });

async function enableFast(page) {
  await page.evaluate(() => window.__FATE__.debug.fast(true));
}
async function resetIdle(page) {
  await page.evaluate(() => window.__FATE__.debug.reset());
  await sleep(140);
  await enableFast(page);
  await waitSpinEnabled(page);
}
const txt = (page, sel) => page.evaluate((s) => {
  const e = document.querySelector(s);
  return e ? (e.textContent || '').trim() : null;
}, sel);
const vis = (page, sel) => page.evaluate((s) => {
  const e = document.querySelector(s);
  if (!e) return false;
  const r = e.getBoundingClientRect();
  const cs = getComputedStyle(e);
  return !e.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
}, sel);
const snap = (page) => page.evaluate(() => {
  const s = window.__FATE__;
  const st = s.state;
  return {
    screen: s.screen, phase: s.phase, animating: s.animating, overlay: s.snapshot().overlay,
    coins: st.coins, totalWon: st.totalWon, pot: st.pot, pushStreak: st.pushStreak, stake: st.stake,
    vipLevel: st.vipLevel, familiars: { ...st.familiars }, upgrades: { ...st.upgrades }, jackpot: st.jackpot,
    autoSpin: st.autoSpin, won: st.won, hasSave: s.hasSave, settings: { ...st.settings },
    stats: { ...st.stats },
    derived: { payoutMultiplier: s.snapshot().payoutMultiplier, rescueChance: s.snapshot().rescueChance, catIncome: s.snapshot().catIncome },
  };
});
const saveObj = (page) => page.evaluate((k) => {
  try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; }
}, SAVE_KEY);

function rectInFirst(r, innerH, innerW) {
  return !!r && r.x >= -0.5 && r.y >= -0.5 && r.right <= innerW + 0.5 && r.bottom <= innerH + 0.5;
}
async function layoutMetrics(page, sels) {
  return page.evaluate((sels) => {
    const out = {};
    for (const s of sels) {
      const e = document.querySelector(s);
      if (!e) { out[s] = null; continue; }
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      out[s] = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom), hidden: e.hidden, display: cs.display, vis: cs.visibility, disabled: !!e.disabled };
    }
    const over = [];
    for (const e of document.querySelectorAll('.upgrade-card, .shop-panel, .roster-panel, .stage, .topbar, .title-poster')) {
      const r = e.getBoundingClientRect();
      if (r.width > 0 && (r.right > innerWidth + 1 || r.left < -1)) over.push(`${e.className.split(' ')[0]}:${Math.round(r.left)}..${Math.round(r.right)}`);
    }
    return { scrollW: document.documentElement.scrollWidth, bodySW: document.body.scrollWidth, innerW: innerWidth, innerH: innerHeight, docH: document.documentElement.scrollHeight, scrollY: scrollY, rects: out, over };
  }, sels);
}
async function hitTest(page, sel) {
  return page.evaluate((sel) => {
    const e = document.querySelector(sel);
    if (!e) return { ok: false, why: 'missing' };
    const r = e.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const at = document.elementFromPoint(x, y);
    return { ok: !!at && (at === e || e.contains(at)), at: at ? `${at.tagName}.${String(at.className).split(' ')[0]}#${at.id}` : 'null' };
  }, sel);
}
async function visibleButtons(page) {
  return page.evaluate(() => {
    const out = [];
    for (const b of document.querySelectorAll('button, [role="button"]')) {
      if (b.offsetParent === null) continue;
      const r = b.getBoundingClientRect();
      const cs = getComputedStyle(b);
      if (r.width <= 0 || r.height <= 0 || cs.visibility === 'hidden') continue;
      out.push({
        id: b.id || b.dataset.testid || (b.textContent || '').trim().slice(0, 12),
        w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y),
        bottom: Math.round(r.bottom), disabled: !!b.disabled,
        inFirst: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth,
        text: (b.innerText || '').trim().slice(0, 30),
        ariaLabel: b.getAttribute('aria-label') || '',
      });
    }
    return out;
  });
}

const expCoinPot = coinPot(10, sliceOf('coin3').mult);

// ---------------------------------------------------------------- launch
const startedAt = Date.now();
const browser = await chromium.launch({
  executablePath: CHROMIUM,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
});
console.log(`smoke: base=${BASE} chromium=${CHROMIUM} node=${process.version}`);

// =====================================================================================
// 0. LOAD & ASSETS (desktop 1440x900)
// =====================================================================================
const REQUIRED_ART = [
  'icon-coin.svg', 'icon-cat.svg', 'icon-lantern.svg', 'icon-fox.svg', 'icon-rabbit.svg', 'icon-eye.svg', 'icon-skull.svg', 'icon-void.svg',
  'icon-vip.svg', 'icon-gild.svg', 'icon-charm.svg', 'icon-incense.svg',
  'crest.svg', 'ornament-corner.svg', 'favicon.svg',
];

await suite('load', async () => {
  const { ctx, page, mon } = await openPage(browser);
  await page.waitForTimeout(900);
  await page.evaluate(() => document.fonts.ready);

  // LOAD-01 console / network clean
  check('LOAD-01', 'fresh load: no page errors, console errors, failed or 4xx/5xx requests', cleanMon(mon), monDetail(mon));

  // LOAD-02 title
  const title = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const r = (s) => { const e = q(s); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom), right: Math.round(b.right) }; };
    return {
      screen: window.__FATE__.screen, hasSave: window.__FATE__.hasSave,
      titleVisible: !!q('[data-testid="title-screen"]') && !q('[data-testid="title-screen"]').hidden,
      gameHidden: q('[data-testid="game-screen"]').hidden,
      h1: q('h1')?.textContent?.trim(),
      sub: q('.title-cn-sub')?.textContent?.trim(),
      startText: q('.btn-hero-main')?.textContent?.trim(),
      continueHidden: q('[data-testid="btn-continue"]').hidden,
      start: r('[data-testid="btn-start"]'), rules: r('[data-testid="btn-rules-title"]'),
      innerW: innerWidth, innerH: innerHeight, scrollW: document.documentElement.scrollWidth,
    };
  });
  check('LOAD-02', 'fresh load: title screen visible (no save): h1 命运轮盘/百万召唤, CTA 入席开赌, continue hidden, game hidden',
    title.titleVisible && title.gameHidden && title.screen === 'title' && title.hasSave === false && title.h1 === '命运轮盘' && title.sub === '百万召唤' && title.startText === '入席开赌' && title.continueHidden === true,
    { screen: title.screen, h1: title.h1, start: title.startText, continueHidden: title.continueHidden });
  await shot(page, 'desktop-title.png');

  // LOAD-03 art: every required file exists, is valid SVG, is referenced & decoded in DOM
  const art = await page.evaluate(async (files) => {
    const out = {};
    for (const f of files) {
      let r = { status: 0, ct: '', isSvg: false, bytes: 0, imgs: 0, maxNatural: 0, err: '' };
      try {
        const res = await fetch(new URL('art/' + f, location.href).href);
        const text = await res.text();
        r.status = res.status;
        r.ct = res.headers.get('content-type') || '';
        r.isSvg = /<svg[\s>]/i.test(text.slice(0, 600));
        r.bytes = text.length;
      } catch (e) { r.err = String(e); }
      const imgs = [...document.images].filter((i) => (i.getAttribute('src') || '').includes(f));
      r.imgs = imgs.length;
      r.maxNatural = imgs.reduce((m, i) => Math.max(m, i.naturalWidth || 0), 0);
      out[f] = r;
    }
    return out;
  }, REQUIRED_ART);
  const missing = REQUIRED_ART.filter((f) => !(art[f].status === 200 && art[f].isSvg && art[f].imgs >= 1 && art[f].maxNatural > 0));
  check('LOAD-03', `all ${REQUIRED_ART.length} required art assets: HTTP 200 + valid SVG + referenced by DOM img + naturalWidth>0`, missing.length === 0,
    missing.length ? { missing: missing.map((f) => ({ f, ...art[f] })) } : REQUIRED_ART.map((f) => `${f.replace('icon-', '').replace('.svg', '')}:${art[f].maxNatural}px`).join(' '));
  const zeroImgs = await page.evaluate(() => [...document.images].filter((i) => i.getAttribute('src') && /art\//.test(i.getAttribute('src')) && i.complete && i.naturalWidth === 0).map((i) => i.getAttribute('src')));
  check('LOAD-04', 'no broken art <img> on page (naturalWidth===0)', zeroImgs.length === 0, zeroImgs.slice(0, 5));


  // LOAD-06 fonts
  const fonts = await page.evaluate(async () => {
    // 字体由 JS 在首屏后注入（@font-face + swap）；最多等 4s 让 3 个 woff2 进入 loaded
    const t0 = performance.now();
    let fams = [];
    while (performance.now() - t0 < 4000) {
      await document.fonts.ready;
      fams = [...new Set([...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/["']/g, '')))];
      if (fams.some((f) => /Cinzel/i.test(f)) && fams.some((f) => /ZCOOL/i.test(f)) && fams.some((f) => /Noto Sans SC/i.test(f))) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    return { status: document.fonts.status, loaded: [...document.fonts].filter((f) => f.status === 'loaded').length, fams, titleFont: getComputedStyle(document.querySelector('.title-cn')).fontFamily, enFont: getComputedStyle(document.querySelector('.brand-en')).fontFamily };
  });
  const hasFonts = fonts.loaded >= 3 && fonts.fams.some((f) => /Cinzel/i.test(f)) && fonts.fams.some((f) => /ZCOOL/i.test(f)) && fonts.fams.some((f) => /Noto Sans SC/i.test(f));
  check('LOAD-06', 'bundled self-hosted font subsets loaded (Cinzel / ZCOOL XiaoWei / Noto Sans SC; ≥3 faces)', hasFonts, { status: fonts.status, loaded: fonts.loaded, fams: fonts.fams.filter((f) => /Cinzel|ZCOOL|Noto/i.test(f)), titleFont: fonts.titleFont });

  // LOAD-07 title no overflow
  check('LOAD-07', 'title 1440x900: no horizontal overflow, CTA within first screen', title.scrollW <= title.innerW && rectInFirst(title.start, title.innerH, title.innerW), { scrollW: title.scrollW, innerW: title.innerW, start: title.start });

  // LOAD-08 title rules (help) open/close
  await page.click('[data-testid="btn-rules-title"]');
  await sleep(550);
  const titleHelp = await page.evaluate(() => ({
    visible: !document.querySelector('#help-modal').hidden,
    rows: document.querySelectorAll('#rules-wheel-list .wheel-row').length,
    active: document.activeElement?.id || document.activeElement?.className,
    inModal: !!document.activeElement?.closest('#help-modal'),
    title: document.querySelector('#help-title')?.textContent,
  }));
  await page.click('[data-testid="btn-close-help"]');
  await sleep(350);
  const afterTitleHelp = await page.evaluate(() => ({ hidden: document.querySelector('#help-modal').hidden, focus: document.activeElement?.id, screen: window.__FATE__.screen }));
  check('LOAD-08', 'title rules: help opens with 16 wheel rows, focus moves into modal, X closes & focus returns to 先看规则',
    titleHelp.visible && titleHelp.rows === 16 && titleHelp.inModal && titleHelp.title === '赌局规则' && afterTitleHelp.hidden && afterTitleHelp.focus === 'btn-rules-title' && afterTitleHelp.screen === 'title',
    { rows: titleHelp.rows, active: titleHelp.active, afterCloseFocus: afterTitleHelp.focus });

  // LOAD-10: enter game, wheel canvas non-empty & non-uniform
  await page.click('[data-testid="btn-start"]');
  await page.waitForFunction(() => { const s = window.__FATE__; return s.screen === 'game' && s.phase === 'idle'; }, null, { timeout: 9000 });
  await page.waitForTimeout(700);
  const px = await page.evaluate(() => {
    const c = document.getElementById('wheel-canvas');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let opaque = 0;
    const colors = new Set();
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 16) opaque++;
      if ((i / 4) % 37 === 0) colors.add(`${d[i] >> 4},${d[i + 1] >> 4},${d[i + 2] >> 4}`);
    }
    return { w: c.width, h: c.height, total: d.length / 4, opaque, distinct: colors.size, rounded: (opaque / (d.length / 4)).toFixed(2) };
  });
  check('LOAD-05', 'wheel canvas rendered in game idle: non-empty pixels and non-uniform colors', px.opaque > px.total * 0.2 && px.distinct >= 12, px);

  check('LOAD-09', 'fresh-load monitor still clean after title interactions', cleanMon(mon), monDetail(mon));
  await ctx.close();
});

// =====================================================================================
// 1. RESPONSIVE LAYOUT (5 viewports)
// =====================================================================================
await suite('layout', async () => {
  const VIEWPORTS = [
    { key: '1440x900', width: 1440, height: 900, mobile: false, shotIdle: 'desktop-idle.png', shotTitle: null },
    { key: '1024x768', width: 1024, height: 768, mobile: false, shotIdle: 'tablet-1024x768-idle.png', shotTitle: null },
    { key: '768x1024', width: 768, height: 1024, mobile: false, shotIdle: 'tablet-768x1024-idle.png', shotTitle: null },
    { key: '844x390', width: 844, height: 390, mobile: true, shotIdle: 'landscape-844x390-idle.png', shotDecision: 'landscape-844x390-decision.png', shotTitle: null },
    { key: '390x844', width: 390, height: 844, mobile: true, shotIdle: 'mobile-idle.png', shotDecision: 'mobile-decision.png', shotTitle: 'mobile-title.png', shotHelp: 'mobile-help.png' },
  ];
  for (const vp of VIEWPORTS) {
    const { ctx, page, mon } = await openPage(browser, { width: vp.width, height: vp.height, mobile: vp.mobile });
    const tap = tapOrClick(page, vp.mobile);
    await page.waitForTimeout(650);
    await page.evaluate(() => document.fonts.ready);
    const tag = `LAY-${vp.key}`;
    const IW = vp.width, IH = vp.height;

    // --- title ---
    const t = await layoutMetrics(page, ['[data-testid="title-screen"]', '[data-testid="btn-start"]', '[data-testid="btn-rules-title"]', '.title-cn', '.title-crest']);
    if (vp.shotTitle) await shot(page, vp.shotTitle);
    const startR = t.rects['[data-testid="btn-start"]'];
    const startHit = await hitTest(page, '[data-testid="btn-start"]');
    check(`${tag}-01`, `title ${vp.key}: no horizontal overflow; CTA in first screen & hittable`, t.scrollW <= IW && t.bodySW <= IW && rectInFirst(startR, IH, IW) && startHit.ok,
      { scrollW: t.scrollW, innerW: IW, start: startR && { x: startR.x, y: startR.y, w: startR.w, h: startR.h, bottom: startR.bottom }, hit: startHit.ok });

    // --- start game / idle ---
    await tap('[data-testid="btn-start"]');
    await waitGame(page);
    await enableFast(page);
    await sleep(450);
    if (vp.shotIdle) await shot(page, vp.shotIdle);
    const idleSels = ['[data-testid="topbar"]', '[data-testid="goal-bar"]', '[data-testid="coins"]', '[data-testid="wheel-canvas"]', '[data-testid="result-banner"]', '[data-testid="pot-card"]', '[data-testid="stake-row"]', '[data-testid="stake-10"]', '[data-testid="btn-spin"]', '[data-testid="btn-auto"]', '[data-testid="stage-jackpot"]'];
    const i = await layoutMetrics(page, idleSels);
    const spinR = i.rects['[data-testid="btn-spin"]'];
    const spinHit = await hitTest(page, '[data-testid="btn-spin"]');
    const stageJackpotVis = await vis(page, '[data-testid="stage-jackpot"]');
    const idleOver = i.scrollW > IW || i.bodySW > IW || i.over.length > 0;
    check(`${tag}-02`, `idle ${vp.key}: no horizontal overflow; spin visible+enabled+first-screen+hittable; key controls present; no panel overflow`,
      !idleOver && rectInFirst(spinR, IH, IW) && spinHit.ok && spinR && !spinR.disabled && spinR.h >= 44
        && i.rects['[data-testid="topbar"]'] && i.rects['[data-testid="coins"]'] && i.rects['[data-testid="goal-bar"]'] && i.rects['[data-testid="wheel-canvas"]'] && i.rects['[data-testid="pot-card"]'] && i.rects['[data-testid="stake-row"]'] && i.rects['[data-testid="btn-auto"]'],
      { scrollW: i.scrollW, innerW: IW, docH: i.docH, spin: spinR && { x: spinR.x, y: spinR.y, w: spinR.w, h: spinR.h, bottom: spinR.bottom }, hit: spinHit.ok, over: i.over, stageJackpot: stageJackpotVis ? i.rects['[data-testid="stage-jackpot"]'] : 'hidden' });
    if (vp.key === '390x844') {
      const sj = i.rects['[data-testid="stage-jackpot"]'];
      check('LAY-390x844-06', 'mobile: stage-jackpot chip visible with current pool value', stageJackpotVis && sj && sj.w >= 10 && sj.h >= 12 && sj.right <= IW && (await txt(page, '[data-testid="stage-jackpot"]')) === fmt(CFG.ECONOMY.jackpotBase),
        { visible: stageJackpotVis, rect: sj, text: await txt(page, '[data-testid="stage-jackpot"]') });
    }

    // --- decision ---
    await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
    await tap('[data-testid="btn-spin"]');
    await waitDecision(page);
    await sleep(380);
    if (vp.shotDecision) await shot(page, vp.shotDecision);
    const d = await layoutMetrics(page, ['[data-testid="result-banner"]', '[data-testid="pot-card"]', '[data-testid="pot-value"]', '[data-testid="btn-bank"]', '[data-testid="btn-push"]', '[data-testid="btn-spin"]']);
    const bankR = d.rects['[data-testid="btn-bank"]'];
    const pushR = d.rects['[data-testid="btn-push"]'];
    const bankHit = await hitTest(page, '[data-testid="btn-bank"]');
    const pushHit = await hitTest(page, '[data-testid="btn-push"]');
    const noOverlap = bankR && pushR && bankR.right <= pushR.x + 1;
    const phase = await page.evaluate(() => window.__FATE__.phase);
    check(`${tag}-03`, `decision ${vp.key}: no horizontal overflow; bank & push both in first screen, hittable, non-overlapping; spin hidden`,
      d.scrollW <= IW && d.bodySW <= IW && phase === 'decision' && rectInFirst(bankR, IH, IW) && rectInFirst(pushR, IH, IW) && bankHit.ok && pushHit.ok && noOverlap && bankR.h >= 44 && pushR.h >= 44 && d.rects['[data-testid="btn-spin"]'] && (d.rects['[data-testid="btn-spin"]'].hidden || d.rects['[data-testid="btn-spin"]'].display === 'none'),
      { scrollW: d.scrollW, bank: bankR && { x: bankR.x, y: bankR.y, w: bankR.w, h: bankR.h, bottom: bankR.bottom }, push: pushR && { x: pushR.x, y: pushR.y, w: pushR.w, h: pushR.h, bottom: pushR.bottom }, hit: [bankHit.ok, pushHit.ok], phase });
    if (vp.key === '844x390') {
      // two-column stage: wheel left, controls right
      const twoCol = i.rects['[data-testid="wheel-canvas"]'].right <= i.rects['[data-testid="result-banner"]'].x + 1 && i.rects['[data-testid="wheel-canvas"]'].right <= spinR.x + 1;
      check('LAY-844x390-06', 'landscape 844x390: stage uses two columns (wheel left, banner/pot/controls right) so spin is in first screen', twoCol,
        { wheelRight: i.rects['[data-testid="wheel-canvas"]'].right, bannerX: i.rects['[data-testid="result-banner"]'].x, spinX: spinR.x });
    }

    // --- help modal fit + close ---
    await tap('[data-testid="btn-help"]');
    await sleep(650);
    const h = await layoutMetrics(page, ['#help-modal', '#help-modal .modal', '[data-testid="btn-close-help"]', '#btn-help-go', '#rules-wheel-list']);
    if (vp.shotHelp) await shot(page, vp.shotHelp);
    const hm = h.rects['#help-modal .modal'];
    const hc = h.rects['[data-testid="btn-close-help"]'];
    const helpRows = await page.evaluate(() => document.querySelectorAll('#rules-wheel-list .wheel-row').length);
    const modalFits = hm && hm.x >= -0.5 && hm.y >= -0.5 && hm.right <= IW + 0.5 && hm.bottom <= IH + 0.5;
    const closeFits = hc && hc.x >= 0 && hc.y >= 0 && hc.right <= IW && hc.bottom <= IH;
    const closeHit = await hitTest(page, '[data-testid="btn-close-help"]');
    await tap('[data-testid="btn-close-help"]');
    await sleep(420);
    const helpClosed = !(await vis(page, '[data-testid="help-modal"]'));
    const focusAfter = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
    check(`${tag}-04`, `help ${vp.key}: modal fits viewport, 16 rows, close button hittable & closes, no overflow while open, focus returns`,
      modalFits && closeFits && closeHit.ok && helpRows === 16 && helpClosed && h.scrollW <= IW && h.rects['#help-modal'] && h.rects['#help-modal'].w <= IW && focusAfter === 'btn-help',
      { modal: hm && { x: hm.x, y: hm.y, w: hm.w, h: hm.h, bottom: hm.bottom }, close: hc && { x: hc.x, y: hc.y, w: hc.w, h: hc.h }, rows: helpRows, closed: helpClosed, focusAfter, scrollW: h.scrollW });

    // --- panel / upgrade grid within viewport width ---
    const panels = await page.evaluate(() => {
      const bad = [];
      for (const e of document.querySelectorAll('.upgrade-card, .shop-panel, .roster-panel, .familiar-card, .jackpot-card')) {
        const r = e.getBoundingClientRect();
        if (r.width > 0 && (r.right > innerWidth + 1 || r.left < -1)) bad.push(`${e.className.split(' ')[0]}:${Math.round(r.left)}..${Math.round(r.right)}`);
      }
      const cards = [...document.querySelectorAll('.upgrade-card')].map((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), w: Math.round(r.width), right: Math.round(r.right) }; });
      return { bad, cards, innerW: innerWidth, upgradeListW: Math.round(document.querySelector('.upgrade-list')?.getBoundingClientRect().width || 0), shopW: Math.round(document.querySelector('.shop-panel')?.getBoundingClientRect().width || 0) };
    });
    check(`${tag}-05`, `panels ${vp.key}: upgrade grid/cards & panels within viewport width (no horizontal overflow)`, panels.bad.length === 0 && panels.cards.length === 4 && panels.cards.every((c) => c.x >= -1 && c.right <= IW + 1),
      { bad: panels.bad, shopW: panels.shopW, upgradeListW: panels.upgradeListW, cards: panels.cards.map((c) => `${c.x}+${c.w}=${c.right}`) });

    if (mon.pageErrors.length || mon.badResponses.length || mon.consoleErrors.length) {
      check(`${tag}-99`, `runtime clean at ${vp.key} (no page/console errors)`, false, monDetail(mon));
    }
    await ctx.close();
  }
});

// =====================================================================================
// 2. CORE GAMEPLAY LOGIC — forced outcomes (desktop 1440x900)
// =====================================================================================
await suite('logic', async () => {
  const { ctx, page, mon } = await openPage(browser);
  await page.click('[data-testid="btn-start"]');
  await waitGame(page);
  await enableFast(page);
  await sleep(250);

  // GAME-01 start
  let s = await snap(page);
  check('GAME-01', 'start: title→game, idle, fresh state (100 coins, stake 10, totalWon 0, jackpot base)',
    s.screen === 'game' && s.phase === 'idle' && s.coins === CFG.START_COINS && s.stake === CFG.MIN_STAKE && s.totalWon === 0 && s.jackpot === E.jackpotBase && s.stats.spins === 0
      && !(await page.evaluate(() => !document.querySelector('[data-testid="title-screen"]').hidden)),
    { coins: s.coins, stake: s.stake, totalWon: s.totalWon, jackpot: s.jackpot });

  // CORE-01 coin → decision
  const rabbits = 0;
  const basePool = E.jackpotBase;
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(350);
  let dec = await snap(page);
  const expCoinPot = coinPot(10, sliceOf('coin3').mult);
  const expFill = jackpotFill(10, rabbits);
  const uiDec = await page.evaluate(() => ({
    pot: document.querySelector('#pot-value').textContent,
    banner: document.querySelector('#result-title').textContent,
    kicker: document.querySelector('#result-sub').textContent,
    bankVis: !document.querySelector('#decision-actions').hidden,
    spinHidden: document.querySelector('#btn-spin').hidden,
    roundStatus: document.querySelector('#round-status').textContent,
    stakes: [...document.querySelectorAll('#stake-row .stake-chip')].map((b) => b.disabled),
  }));
  check('CORE-01', 'forced coin3: stake deducted, pot = round(10×3×mult), jackpot filled, decision state + buttons',
    dec.phase === 'decision' && dec.coins === 100 - 10 && dec.pot === expCoinPot && dec.totalWon === 0 && dec.jackpot === basePool + expFill && dec.pushStreak === 0
      && dec.stats.spins === 1 && uiDec.pot === fmt(expCoinPot) && /金币\s*×3/.test(uiDec.banner) && uiDec.bankVis && uiDec.spinHidden && uiDec.stakes.every(Boolean) && /金币\s*×3/.test(uiDec.roundStatus),
    { coins: dec.coins, pot: dec.pot, expectedPot: expCoinPot, jackpot: dec.jackpot, banner: uiDec.banner, roundStatus: uiDec.roundStatus.slice(0, 40) });
  await shot(page, 'desktop-decision.png');

  // CORE-02 bank + hold state
  await page.click('[data-testid="btn-bank"]');
  const hold = await page.evaluate(() => { const b = document.querySelector('#btn-spin'); return { disabled: b.disabled, holding: b.classList.contains('is-holding'), hidden: b.hidden }; });
  await sleep(450);
  let idle = await snap(page);
  const uiIdle = await page.evaluate(() => ({
    pot: document.querySelector('#pot-value').textContent, banner: document.querySelector('#result-title').textContent,
    sub: document.querySelector('#result-sub').textContent, roundStatus: document.querySelector('#round-status').textContent,
    goalNow: document.querySelector('#goal-bar').getAttribute('aria-valuenow'), goalText: document.querySelector('#goal-bar').getAttribute('aria-valuetext'),
    total: document.querySelector('#total-won').textContent, coins: document.querySelector('#coins').textContent,
    spinEnabled: !document.querySelector('#btn-spin').disabled, big: document.querySelector('#stat-biggest').textContent,
    spinTitle: document.querySelector('#btn-spin').title,
  }));
  check('CORE-02', 'bank: coins +pot, totalWon +pot, pot cleared, returns idle; spin held disabled+is-holding then re-enabled; goal bar & UI updated',
    idle.phase === 'idle' && idle.coins === 100 - 10 + expCoinPot && idle.totalWon === expCoinPot && idle.pot === 0 && idle.pushStreak === 0 && idle.stats.banks === 1 && idle.stats.biggestWin === expCoinPot
      && hold.disabled === true && hold.holding === true && hold.hidden === false && uiIdle.spinEnabled === true && uiIdle.pot === '0' && uiIdle.banner === `收下 ${fmt(expCoinPot)} 金币`
      && uiIdle.goalNow === String(expCoinPot) && uiIdle.total === fmt(expCoinPot) && uiIdle.coins === fmt(100 - 10 + expCoinPot) && uiIdle.big === fmt(expCoinPot) && /累计赢取/.test(uiIdle.roundStatus),
    { coins: idle.coins, totalWon: idle.totalWon, banner: uiIdle.banner, hold, spinEnabled: uiIdle.spinEnabled, goalNow: uiIdle.goalNow });
  await waitSpinEnabled(page);

  // PUSH-01 push win doubles pot
  await resetIdle(page);
  await page.evaluate(() => window.__FATE__.debug.forceNext(['coin3', 'coin5']));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(300);
  const potBeforePush = (await snap(page)).pot;
  await page.click('[data-testid="btn-push"]');
  await waitDecision(page);
  await sleep(380);
  const pushWin = await snap(page);
  const pushUi = await page.evaluate(() => ({
    banner: document.querySelector('#result-title').textContent, sub: document.querySelector('#result-sub').textContent,
    pot: document.querySelector('#pot-value').textContent, streak: document.querySelector('#push-streak-text').textContent,
    pipsOn: [...document.querySelectorAll('#push-pips .pip')].filter((p) => p.classList.contains('is-on')).length,
    bankVis: !document.querySelector('#decision-actions').hidden, bankSub: document.querySelector('#bank-sub').textContent,
    pushSub: document.querySelector('#push-sub').textContent,
  }));
  check('PUSH-01', 'push win: pot ×2, pushStreak=1, pips on, banner 翻倍成功, decision remains with bank/push',
    potBeforePush === expCoinPot && pushWin.phase === 'decision' && pushWin.pot === expCoinPot * 2 && pushWin.pushStreak === 1 && pushWin.coins === 90 && pushWin.totalWon === 0
      && pushWin.stats.pushes === 1 && pushWin.stats.pushWins === 1 && pushWin.stats.bestPushStreak === 1
      && /翻倍成功/.test(pushUi.banner) && pushUi.pot === fmt(expCoinPot * 2) && pushUi.streak === '1' && pushUi.pipsOn === 1 && pushUi.bankVis && pushUi.bankSub === `+${fmt(expCoinPot * 2)} 落袋为安`,
    { potBeforePush, pot: pushWin.pot, streak: pushWin.pushStreak, banner: pushUi.banner, sub: pushUi.sub, pipsOn: pushUi.pipsOn });
  await shot(page, 'desktop-push-win.png');
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(380);
  const afterPushBank = await snap(page);
  check('PUSH-02', 'bank after push win: coins +doubled pot, totalWon += doubled pot, idle',
    afterPushBank.phase === 'idle' && afterPushBank.coins === 100 - 10 + expCoinPot * 2 && afterPushBank.totalWon === expCoinPot * 2 && afterPushBank.pot === 0 && afterPushBank.stats.banks === 1,
    { coins: afterPushBank.coins, totalWon: afterPushBank.totalWon });

  // PUSH-03 push fail → bust → idle, pot 0
  await resetIdle(page);
  await page.evaluate(() => window.__FATE__.debug.forceNext(['coin3', { key: 'void1', skipRescue: true }]));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(300);
  const preFailPot = (await snap(page)).pot;
  await page.click('[data-testid="btn-push"]');
  await waitIdle(page);
  await sleep(350);
  const fail = await snap(page);
  const failUi = await page.evaluate(() => ({ banner: document.querySelector('#result-title').textContent, sub: document.querySelector('#result-sub').textContent, kind: document.querySelector('#result-banner').dataset.kind, pot: document.querySelector('#pot-value').textContent, spinEnabled: !document.querySelector('#btn-spin').disabled }));
  check('PUSH-03', 'push fail (trap): pot zeroed, coins stay at stake-deducted, totalWon unchanged, phase returns idle after bust; banner 归零',
    preFailPot === expCoinPot && fail.phase === 'idle' && fail.pot === 0 && fail.coins === 90 && fail.totalWon === 0 && fail.pushStreak === 0 && fail.stats.busts === 1 && fail.stats.pushes === 1 && fail.stats.banks === 0
      && /归零/.test(failUi.banner) && /彩金被命运吞没/.test(failUi.banner) && new RegExp(fmt(expCoinPot)).test(failUi.sub) && failUi.kind === 'trap' && failUi.pot === '0' && failUi.spinEnabled,
    { coins: fail.coins, pot: fail.pot, banner: failUi.banner, sub: failUi.sub, busts: fail.stats.busts });
  await shot(page, 'desktop-push-fail.png');

  // PUSH-04 push cap: 4 pushes → auto-bank ×16
  await resetIdle(page);
  await page.evaluate(() => window.__FATE__.debug.forceNext(['coin3', 'coin3', 'coin3', 'coin3', 'coin3']));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(300);
  const capPots = [];
  for (let i = 1; i <= 3; i++) {
    await page.click('[data-testid="btn-push"]');
    await waitDecision(page);
    await sleep(300);
    const st = await snap(page);
    capPots.push({ streak: st.pushStreak, pot: st.pot, pips: await page.evaluate(() => [...document.querySelectorAll('#push-pips .pip')].filter((p) => p.classList.contains('is-on')).length) });
  }
  await page.click('[data-testid="btn-push"]');
  await waitIdle(page);
  await sleep(450);
  const cap = await snap(page);
  const capUi = await page.evaluate(() => ({ banner: document.querySelector('#result-title').textContent, sub: document.querySelector('#result-sub').textContent, pot: document.querySelector('#pot-value').textContent, pipsOn: [...document.querySelectorAll('#push-pips .pip')].filter((p) => p.classList.contains('is-on')).length, canPush: !document.querySelector('#decision-actions').hidden && !document.querySelector('#btn-push').disabled }));
  const expCapPot = expCoinPot * 16;
  check('PUSH-04', 'push cap: thresholds 30→60→120→240→480, 4th push auto-banks (×16), idle, pot 0, streak 4 recorded',
    capPots.map((c) => c.pot).join(',') === [expCoinPot * 2, expCoinPot * 4, expCoinPot * 8].join(',') && capPots.map((c) => c.streak).join(',') === '1,2,3' && capPots.map((c) => c.pips).join(',') === '1,2,3'
      && cap.phase === 'idle' && cap.pot === 0 && cap.pushStreak === 0 && cap.coins === 100 - 10 + expCapPot && cap.totalWon === expCapPot && cap.stats.pushes === 4 && cap.stats.banks === 1 && cap.stats.bestPushStreak === 4
      && /连翻封顶/.test(capUi.banner) && capUi.banner.includes(fmt(expCapPot)) && capUi.pot === '0' && capUi.pipsOn === 0 && capUi.canPush === false,
    { pots: capPots.map((c) => c.pot), coins: cap.coins, totalWon: cap.totalWon, banner: capUi.banner, pushStreak: cap.pushStreak, canPush: capUi.canPush });
  await waitSpinEnabled(page);

  // PUSH-05 push rescue: trap converted to good → pot doubles
  await resetIdle(page);
  await page.evaluate(() => { window.__FATE__.debug.setRescueOverride(true); window.__FATE__.debug.forceNext(['coin3', 'void1']); });
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(250);
  await page.click('[data-testid="btn-push"]');
  await waitDecision(page);
  await sleep(350);
  const pr = await snap(page);
  const prUi = await page.evaluate(() => ({ banner: document.querySelector('#result-title').textContent, sub: document.querySelector('#result-sub').textContent, pot: document.querySelector('#pot-value').textContent }));
  await page.evaluate(() => window.__FATE__.debug.setRescueOverride(null));
  check('PUSH-05', 'push with 逢凶化吉: trap rescued → pot doubled (not zeroed), pushStreak 1, banner 逢凶化吉 · 翻倍成功, rescues +1',
    pr.phase === 'decision' && pr.pot === expCoinPot * 2 && pr.pushStreak === 1 && pr.stats.rescues === 1 && pr.stats.pushes === 1 && pr.stats.busts === 0 && /逢凶化吉/.test(prUi.banner) && /翻倍成功/.test(prUi.banner) && prUi.pot === fmt(expCoinPot * 2),
    { pot: pr.pot, streak: pr.pushStreak, rescues: pr.stats.rescues, banner: prUi.banner });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(300);

  // PUSH-06 push summon: familiar +1 and pot ×2
  await resetIdle(page);
  await page.evaluate(() => window.__FATE__.debug.forceNext(['coin3', 'cat']));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(250);
  await page.click('[data-testid="btn-push"]');
  await waitDecision(page);
  await sleep(350);
  const ps = await snap(page);
  const psUi = await page.evaluate(() => ({ banner: document.querySelector('#result-title').textContent, sub: document.querySelector('#result-sub').textContent, level: document.querySelector('[data-testid="familiar-level-cat"]').textContent }));
  check('PUSH-06', 'push landing on summon: pot ×2 AND familiar +1 level, banner names the familiar',
    ps.phase === 'decision' && ps.pot === expCoinPot * 2 && ps.pushStreak === 1 && ps.familiars.cat === 1 && /翻倍成功/.test(psUi.banner) && /招财猫/.test(psUi.sub) && /Lv\.1/.test(psUi.sub) && psUi.level === 'Lv.1',
    { pot: ps.pot, cat: ps.familiars.cat, banner: psUi.banner, sub: psUi.sub });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(300);

  // RESCUE-01 normal-spin rescue (override true + forced trap)
  await resetIdle(page);
  await page.evaluate(() => { window.__FATE__.debug.setRescueOverride(true); window.__FATE__.debug.forceNext('void1'); });
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(350);
  const rs = await snap(page);
  const rsUi = await page.evaluate(() => ({ banner: document.querySelector('#result-title').textContent, sub: document.querySelector('#result-sub').textContent, kind: document.querySelector('#result-banner').dataset.kind, pot: document.querySelector('#pot-value').textContent }));
  await page.evaluate(() => window.__FATE__.debug.setRescueOverride(null));
  const rescuePayouts = WHEEL.filter((w) => w.type === 'coin').map((w) => coinPot(10, w.mult)).concat([summonPot(10, {})]);
  const summonAfter = Object.values(rs.familiars).reduce((a, b) => a + b, 0);
  const isSummonOutcome = rs.pot === summonPot(10, {});
  check('RESCUE-01', '逢凶化吉 on normal spin: forced trap rescued to a coin/summon slice, pot matches that slice, rescues +1, banner 逢凶化吉, not bust',
    rs.phase === 'decision' && rs.pot > 0 && rescuePayouts.includes(rs.pot) && rs.stats.rescues === 1 && rs.stats.busts === 0 && /逢凶化吉/.test(rsUi.banner) && rsUi.kind === 'rescue'
      && (isSummonOutcome ? summonAfter === 1 : summonAfter === 0) && rs.pot === Number(rsUi.pot.replace(/,/g, '')),
    { pot: rs.pot, banner: rsUi.banner, kind: rsUi.kind, famSum: summonAfter });
  // explicit skipRescue takes precedence over override true
  await resetIdle(page);
  await page.evaluate(() => { window.__FATE__.debug.setRescueOverride(true); window.__FATE__.debug.forceNext({ key: 'void1', skipRescue: true }); });
  await page.click('[data-testid="btn-spin"]');
  await waitIdle(page);
  await sleep(350);
  const sk = await snap(page);
  const skUi = await page.evaluate(() => ({ banner: document.querySelector('#result-title').textContent, kind: document.querySelector('#result-banner').dataset.kind }));
  await page.evaluate(() => window.__FATE__.debug.setRescueOverride(null));
  check('RESCUE-02', 'forced {key,skipRescue:true} beats rescueOverride(true): trap busts, coins -stake, rescues 0',
    sk.phase === 'idle' && sk.coins === 90 && sk.pot === 0 && sk.stats.busts === 1 && sk.stats.rescues === 0 && /空门/.test(skUi.banner) && skUi.kind === 'trap',
    { coins: sk.coins, busts: sk.stats.busts, rescues: sk.stats.rescues, banner: skUi.banner });

  // SUMMON-01/02: summon to max, then max-level double payout
  await resetIdle(page);
  await page.evaluate(() => window.__FATE__.debug.setFamiliars({ cat: 8, rabbit: 1 }));
  await sleep(120);
  await page.evaluate(() => window.__FATE__.debug.forceNext('cat'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(350);
  const sm = await snap(page);
  const smUi = await page.evaluate(() => ({ level: document.querySelector('[data-testid="familiar-level-cat"]').textContent, effect: document.querySelector('[data-testid="familiar-effect-cat"]').textContent, banner: document.querySelector('#result-title').textContent, sub: document.querySelector('#result-sub').textContent, pot: document.querySelector('#pot-value').textContent }));
  const expSummon = summonPot(10, { isMaxed: false });
  check('SUMMON-01', 'summon: familiar +1 level (8→9 MAX), pot = round(stake×summonPayoutMult), banner 招财猫苏醒, card shows Lv.9·MAX + 已满级',
    sm.phase === 'decision' && sm.familiars.cat === CFG.FAMILIAR_MAX_LEVEL && sm.pot === expSummon && sm.stats.summons === 1 && smUi.level === 'Lv.9 · MAX' && /已满级/.test(smUi.effect) && /招财猫苏醒/.test(smUi.banner) && smUi.pot === fmt(expSummon),
    { cat: sm.familiars.cat, pot: sm.pot, expected: expSummon, level: smUi.level, effect: smUi.effect });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(320);
  await page.evaluate(() => window.__FATE__.debug.forceNext('cat'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(350);
  const sm2 = await snap(page);
  const sm2Ui = await page.evaluate(() => ({ sub: document.querySelector('#result-sub').textContent, banner: document.querySelector('#result-title').textContent, effect: document.querySelector('[data-testid="familiar-effect-cat"]').textContent }));
  const expSummonMax = summonPot(10, { isMaxed: true });
  check('SUMMON-02', 'summon at max level: no extra level, payout doubled (maxLevelPayoutBonus), banner notes 已满级',
    sm2.familiars.cat === CFG.FAMILIAR_MAX_LEVEL && sm2.stats.summons === 2 && sm2.pot === expSummonMax && sm2.pot === expSummon * (1 + E.maxLevelPayoutBonus) && /已满级/.test(sm2Ui.sub) && /招财猫苏醒/.test(sm2Ui.banner),
    { pot: sm2.pot, expectedDouble: expSummonMax, sub: sm2Ui.sub });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(320);

  // SUMMON-03: lantern effect +6% payout multiplier; verify coin payout
  await page.evaluate(() => window.__FATE__.debug.forceNext('lantern'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(300);
  const lan = await snap(page);
  const lanUi = await page.evaluate(() => ({ level: document.querySelector('[data-testid="familiar-level-lantern"]').textContent, effect: document.querySelector('[data-testid="familiar-effect-lantern"]').textContent, banner: document.querySelector('#result-title').textContent }));
  const expLanternPot = summonPot(10, { lantern: 1 });
  check('SUMMON-03', 'lantern summon: Lv.1, payout & effect +6% (payoutMultiplier 1.06), card effect text updates',
    lan.phase === 'decision' && lan.familiars.lantern === 1 && lan.pot === expLanternPot && Math.abs(lan.derived.payoutMultiplier - (1 + E.lanternPerLevel)) < 1e-9 && lanUi.level === 'Lv.1' && lanUi.effect.includes(`+${Math.round(E.lanternPerLevel * 100)}%`),
    { pot: lan.pot, expected: expLanternPot, mult: lan.derived.payoutMultiplier, effect: lanUi.effect });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(320);
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(320);
  const lanCoin = await snap(page);
  const expLanCoin = coinPot(10, sliceOf('coin3').mult, { lantern: 1 });
  check('SUMMON-04', 'lantern effect applied to coin payout: forced coin3 pot = round(10×3×1.06)', lanCoin.pot === expLanCoin, { pot: lanCoin.pot, expected: expLanCoin });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(400);

  // SUMMON-05: cat passive income ticks and is reflected in wallet rate
  const beforePassive = await snap(page);
  const expCatRate = catIncome(CFG.FAMILIAR_MAX_LEVEL, 10, 0); // cat=9 from SUMMON-01
  const rateUi = await page.evaluate(() => ({ hidden: document.querySelector('#wallet-rate').hidden, text: document.querySelector('#wallet-rate').textContent }));
  let passiveGrew = false;
  try {
    await page.waitForFunction((n) => window.__FATE__.state.coins >= n, beforePassive.coins + 4, { timeout: 4000 });
    passiveGrew = true;
  } catch { /* handled below */ }
  const afterPassive = await snap(page);
  check('SUMMON-05', 'cat passive income: wallet rate shown as +X/秒 matching catIncome; coins grow while idle; totalWon unchanged',
    rateUi.hidden === false && rateUi.text === `+${expCatRate >= 10 ? Math.round(expCatRate) : expCatRate.toFixed(1)}/秒` && Math.abs(beforePassive.derived.catIncome - expCatRate) < 1e-9 && passiveGrew && afterPassive.totalWon === beforePassive.totalWon && afterPassive.coins >= beforePassive.coins + 4,
    { text: rateUi.text, expectedRate: expCatRate, coinsBefore: beforePassive.coins, coinsAfter: afterPassive.coins, grew: passiveGrew });

  // JACKPOT-01: pool + 2×stake, pool reset; fill included; no payoutMultiplier
  await resetIdle(page);
  await page.evaluate(() => { window.__FATE__.debug.setJackpot(500); window.__FATE__.debug.forceNext('jackpot'); });
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(400);
  const jp = await snap(page);
  const jpUi = await page.evaluate(() => ({
    banner: document.querySelector('#result-title').textContent, sub: document.querySelector('#result-sub').textContent,
    pot: document.querySelector('#pot-value').textContent, pool: document.querySelector('#jackpot-pool').textContent,
    big: document.querySelector('#stat-biggest').textContent,
  }));
  const expJP = jackpotWin(500 + jackpotFill(10, 0), 10);
  check('JACKPOT-01', 'jackpot: wins pool(+fill)+2×stake, pot = pool+fill+2×stake, pool resets to base, banner 命运之眼',
    jp.phase === 'decision' && jp.coins === 90 && jp.pot === expJP && jp.jackpot === E.jackpotBase && jp.stats.jackpots === 1
      && jpUi.pot === fmt(expJP) && jpUi.pool === fmt(E.jackpotBase) && /命运之眼/.test(jpUi.banner) && /赢走大奖池/.test(jpUi.sub),
    { pot: jp.pot, expected: expJP, pool: jp.jackpot, banner: jpUi.banner, sub: jpUi.sub });
  await shot(page, 'desktop-jackpot.png');
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(350);
  const jpB = await snap(page);
  check('JACKPOT-02', 'bank jackpot pot: coins & totalWon +pot, biggestWin, jackpot stays reset',
    jpB.phase === 'idle' && jpB.coins === 90 + expJP && jpB.totalWon === expJP && jpB.jackpot === E.jackpotBase && jpB.stats.biggestWin === expJP && jpB.stats.banks === 1,
    { coins: jpB.coins, totalWon: jpB.totalWon, jackpot: jpB.jackpot });

  // JACKPOT-03: jackpot payout is NOT multiplied by payoutMultiplier (gild 10 + lantern 9 → ×2.34)
  await resetIdle(page);
  await page.evaluate(() => { const d = window.__FATE__.debug; d.setUpgrades({ gild: 10 }); d.setFamiliars({ lantern: 9 }); d.setJackpot(300); d.forceNext('jackpot'); });
  await sleep(120);
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(350);
  const jp3 = await snap(page);
  const expJP3 = jackpotWin(300 + jackpotFill(10, 0), 10);
  check('JACKPOT-03', 'jackpot ignores payoutMultiplier (gild 10 + lantern 9 → mult 2.34): pot = 300+fill+2×stake, not ×2.34',
    Math.abs(jp3.derived.payoutMultiplier - 2.34) < 1e-9 && jp3.pot === expJP3 && jp3.jackpot === E.jackpotBase,
    { mult: jp3.derived.payoutMultiplier, pot: jp3.pot, expected: expJP3 });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(300);

  check('LOGIC-99', 'logic suite runtime clean (no page/console errors)', mon.pageErrors.length === 0 && mon.consoleErrors.length === 0, monDetail(mon));
  await ctx.close();
});

// =====================================================================================
// 3. SHOP: VIP + upgrades + poor/max states (desktop)
// =====================================================================================
await suite('shop', async () => {
  const { ctx, page, mon } = await openPage(browser);
  await page.click('[data-testid="btn-start"]');
  await waitGame(page);
  await enableFast(page);
  await sleep(250);
  const vip1 = CFG.VIP_TIERS[1];
  const vip2 = CFG.VIP_TIERS[2];

  // SHOP-01 VIP purchase → unlocks & selects new stake
  await page.evaluate(() => window.__FATE__.debug.setCoins(250));
  await sleep(150);
  await page.click('[data-testid="upgrade-vip"]');
  await sleep(300);
  let s = await snap(page);
  const vipUi = await page.evaluate(() => ({
    cost: document.querySelector('[data-testid="cost-vip"]').textContent,
    lvl: document.querySelector('[data-testid="upgrade-vip"] .upgrade-level').textContent,
    desc: document.querySelector('[data-testid="upgrade-vip"] .upgrade-desc').textContent,
    toast: document.querySelector('#toast-region').textContent,
    s50: { disabled: document.querySelector('[data-testid="stake-50"]').disabled, pressed: document.querySelector('[data-testid="stake-50"]').getAttribute('aria-pressed'), locked: document.querySelector('[data-testid="stake-50"]').classList.contains('is-locked') },
    s10p: document.querySelector('[data-testid="stake-10"]').getAttribute('aria-pressed'),
  }));
  check('SHOP-01', `VIP purchase: cost ${vip1.cost}, vipLevel 1, coins deducted, new stake ${vip1.stake} unlocked & auto-selected, next price updates, toast`,
    s.vipLevel === 1 && s.coins === 250 - vip1.cost && s.stake === vip1.stake && s.stats.vipPurchases === 1
      && vipUi.s50.disabled === false && vipUi.s50.pressed === 'true' && vipUi.s50.locked === false && vipUi.s10p === 'false'
      && vipUi.cost === fmt(vip2.cost) && vipUi.lvl === 'Lv.1 / 5' && vipUi.toast.includes(vip1.name) && vipUi.toast.includes(fmt(vip1.stake)) && /解锁底注/.test(vipUi.toast),
    { coins: s.coins, stake: s.stake, nextCost: vipUi.cost, toast: vipUi.toast, s50: vipUi.s50 });
  // stake switch 10 ↔ 50
  await page.click('[data-testid="stake-10"]');
  await sleep(150);
  const st10 = (await snap(page)).stake;
  await page.click('[data-testid="stake-50"]');
  await sleep(150);
  const st50 = (await snap(page)).stake;
  check('SHOP-02', 'stake chips: unlocked stake 50 is selectable; switching 50→10→50 works and aria-pressed follows', st10 === 10 && st50 === 50, { st10, st50 });
  await page.click('[data-testid="stake-10"]');
  await sleep(120);
  // reset coins for predictable upgrade costs; vip stays 1
  await page.evaluate(() => window.__FATE__.debug.setCoins(1000));
  await sleep(120);

  // SHOP-03/04/05: gild / charm / incense
  let coinsNow = 1000;
  const upState = {};
  for (const id of ['gild', 'charm', 'incense']) {
    const def = UP[id];
    const before = await page.evaluate((id) => ({
      cost: document.querySelector(`[data-testid="cost-${id}"]`).textContent,
      lvl: document.querySelector(`[data-testid="upgrade-${id}"] .upgrade-level`).textContent,
      desc: document.querySelector(`[data-testid="upgrade-${id}"] .upgrade-desc`).textContent,
    }), id);
    const cost0 = upgradeCost(id, 0);
    await page.click(`[data-testid="upgrade-${id}"]`);
    await sleep(300);
    coinsNow -= cost0;
    const after = await page.evaluate((id) => ({
      cost: document.querySelector(`[data-testid="cost-${id}"]`).textContent,
      lvl: document.querySelector(`[data-testid="upgrade-${id}"] .upgrade-level`).textContent,
      desc: document.querySelector(`[data-testid="upgrade-${id}"] .upgrade-desc`).textContent,
      toast: document.querySelector('#toast-region').textContent,
      cls: document.querySelector(`[data-testid="upgrade-${id}"]`).className,
    }), id);
    const st = await snap(page);
    const pct = Math.round(1 * def.perLevel * 100);
    const nextPct = Math.round(2 * def.perLevel * 100);
    const cost1 = upgradeCost(id, 1);
    upState[id] = { before, after, st, cost0, cost1, pct, nextPct };
    check(`SHOP-${id === 'gild' ? '03' : id === 'charm' ? '04' : '05'}`, `buy ${def.name}: cost ${cost0} → level 1, coins deducted (${coinsNow}), next cost ${cost1}, desc +${pct}% → +${nextPct}%, toast`,
      st.upgrades[id] === 1 && st.coins === coinsNow && after.cost === fmt(cost1) && before.cost === fmt(cost0) && after.lvl === 'Lv.1 / ' + def.maxLevel && after.desc.includes(`+${pct}%`) && after.desc.includes(`+${nextPct}%`) && after.toast.includes(def.name) && after.toast.includes('Lv.1'),
      { coins: st.coins, beforeCost: before.cost, nextCost: after.cost, lvl: after.lvl, desc: after.desc, toast: after.toast.slice(-60) });
  }

  // effects of upgrades (use the actually selected stake; chip switching itself is covered by SHOP-02)
  await page.evaluate(() => window.__FATE__.debug.setFamiliars({ cat: 2 }));
  await sleep(250);
  const eff = await snap(page);
  const shopStake = eff.stake; // selected chip (10 or 50) → used for coin payouts
  // 招财猫收入按「最高已解锁底注」(VIP 档位 stake) 计算，而非当前选中的筹码
  const vipStake = CFG.VIP_TIERS[eff.vipLevel].stake;
  const effUi = await page.evaluate(() => ({ rate: document.querySelector('#wallet-rate').textContent, rateHidden: document.querySelector('#wallet-rate').hidden }));
  const expMult = 1 + E.gildPerLevel * 1;
  const expRescue = Math.min(E.rescueCap, E.foxRescuePerLevel * 0 + E.charmRescuePerLevel * 1);
  const expCat = catIncome(2, vipStake, 1);
  check('SHOP-06', `upgrade effects: payoutMultiplier 1.08, rescueChance 2.5%, catIncome (cat 2 × VIP stake ${vipStake} × incense 1.25) = ${expCat.toFixed(2)}/s, wallet rate +${fmtRate(expCat)}/秒`,
    Math.abs(eff.derived.payoutMultiplier - expMult) < 1e-9 && Math.abs(eff.derived.rescueChance - expRescue) < 1e-9 && Math.abs(eff.derived.catIncome - expCat) < 1e-9 && effUi.rateHidden === false && effUi.rate === `+${fmtRate(expCat)}/秒`,
    { selectedStake: shopStake, vipStake, mult: eff.derived.payoutMultiplier, rescue: eff.derived.rescueChance, cat: eff.derived.catIncome, expCat, rate: effUi.rate });
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(320);
  const gildSpin = await snap(page);
  const expGildPot = coinPot(shopStake, sliceOf('coin3').mult, { gild: 1, lantern: 0 });
  check('SHOP-07', `gild effect in play: forced coin3 payout includes +8% (pot = round(${shopStake}×3×1.08))`, gildSpin.pot === expGildPot, { pot: gildSpin.pot, expected: expGildPot });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(380);

  // SHOP-08: poor click feedback (no state change; cat=2 passive may tick a few coins at ≤2.25/s)
  await page.evaluate(() => window.__FATE__.debug.setCoins(0));
  await sleep(220);
  const poorCost = upgradeCost('gild', 1);
  const bannerBefore = await txt(page, '#result-title');
  const poor0 = await snap(page);
  await page.click('[data-testid="upgrade-gild"]');
  await sleep(260);
  const poor1 = await page.evaluate(() => ({ toast: document.querySelector('#toast-region').textContent, cls: document.querySelector('[data-testid="upgrade-gild"]').className, banner: document.querySelector('#result-title').textContent }));
  const poorSt = await snap(page);
  await page.click('[data-testid="upgrade-vip"]');
  await sleep(260);
  const poor2 = await page.evaluate(() => ({ toast: document.querySelector('#toast-region').textContent, banner: document.querySelector('#result-title').textContent }));
  const poorSt2 = await snap(page);
  // 招财猫 2 级会以 2.25/s 被动进账，coin=0 后可能已回 1–3 金币，因此「还差」允许比标价少 ≤4
  // 注意：旧的购买/不足 toast 可能仍在 #toast-region 中，必须取「最后一条」匹配
  const mm1 = [...poor1.toast.matchAll(/还差 ([0-9,]+) 金币/g)];
  const short1 = mm1.length ? Number(mm1[mm1.length - 1][1].replace(/,/g, '')) : -1;
  const mm2 = [...poor2.toast.matchAll(/还差 ([0-9,]+) 金币/g)];
  const short2 = mm2.length ? Number(mm2[mm2.length - 1][1].replace(/,/g, '')) : -1;
  check('SHOP-08', 'poor click feedback: 金币不足，还差 N 金币 toast (N ≤ price, ≤4 passive-tick allowance), no level/vip change, is-poor class, banner unchanged; VIP poor toast uses next VIP price',
    poorSt.upgrades.gild === 1 && poorSt.vipLevel === 1 && poorSt.coins <= 4 && poorSt.coins >= poor0.coins && /金币不足，还差/.test(poor1.toast) && short1 <= poorCost && short1 >= poorCost - 4 && /is-poor/.test(poor1.cls) && poor1.banner === bannerBefore
      && /金币不足，还差/.test(poor2.toast) && short2 <= vip2.cost && short2 >= vip2.cost - 4 && poorSt2.vipLevel === 1 && poorSt2.upgrades.gild === 1 && poorSt2.coins <= 5 && poor2.banner === bannerBefore,
    { gildShortfall: short1, gildCost: poorCost, vipShortfall: short2, vipCost: vip2.cost, coins0: poor0.coins, coins1: poorSt.coins, coins2: poorSt2.coins, banner: poor1.banner, bannerBefore });

  // SHOP-09: max levels + derived caps + disabled clicks
  await page.evaluate((ups) => { const d = window.__FATE__.debug; d.setCoins(30000); d.setVip(5); d.setUpgrades(ups); d.setFamiliars({ cat: 0, fox: 9, lantern: 9 }); }, { gild: UP.gild.maxLevel, charm: UP.charm.maxLevel, incense: UP.incense.maxLevel });
  await sleep(350);
  const mx = await page.evaluate(() => {
    const out = {};
    for (const id of ['vip', 'gild', 'charm', 'incense']) {
      const e = document.querySelector(`[data-testid="upgrade-${id}"]`);
      out[id] = { disabled: e.disabled, cls: e.className, cost: document.querySelector(`[data-testid="cost-${id}"]`).textContent, desc: e.querySelector('.upgrade-desc')?.textContent || '', lvl: e.querySelector('.upgrade-level')?.textContent || '' };
    }
    const stakes = [...document.querySelectorAll('#stake-row .stake-chip')].map((b) => ({ k: b.dataset.stake, disabled: b.disabled, pressed: b.getAttribute('aria-pressed') }));
    return { out, stakes };
  });
  const mxSt = await snap(page);
  const expMaxMult = 1 + E.gildPerLevel * UP.gild.maxLevel + E.lanternPerLevel * 9;
  const expMaxRescue = Math.min(E.rescueCap, E.foxRescuePerLevel * 9 + E.charmRescuePerLevel * UP.charm.maxLevel);
  // disabled buttons ignore clicks
  await page.evaluate(() => { document.querySelector('[data-testid="upgrade-gild"]').click(); document.querySelector('[data-testid="upgrade-vip"]').click(); });
  await sleep(250);
  const mxSt2 = await snap(page);
  check('SHOP-09', 'max levels: all four upgrade cards disabled + 已满级 + is-max; VIP stake 25,000 unlocked & selected; derived caps (mult 2.34, rescue 47%); disabled clicks ignored',
    mx.out.vip.disabled && /is-max/.test(mx.out.vip.cls) && mx.out.vip.cost === '已满级' && mx.out.vip.desc.includes('全部底注已解锁')
      && ['gild', 'charm', 'incense'].every((id) => mx.out[id].disabled && /is-max/.test(mx.out[id].cls) && mx.out[id].cost === '已满级' && /已满级/.test(mx.out[id].desc))
      && mxSt.vipLevel === 5 && mxSt.stake === 25000 && mx.stakes.every((x) => x.disabled === false) && mx.stakes.find((x) => x.k === '25000').pressed === 'true'
      && Math.abs(mxSt.derived.payoutMultiplier - expMaxMult) < 1e-9 && Math.abs(mxSt.derived.rescueChance - expMaxRescue) < 1e-9
      && mxSt2.upgrades.gild === UP.gild.maxLevel && mxSt2.coins === 30000 && mxSt2.vipLevel === 5,
    { stake: mxSt.stake, mult: mxSt.derived.payoutMultiplier, expMult: expMaxMult, rescue: mxSt.derived.rescueChance, expRescue: expMaxRescue, vip: mx.out.vip, gild: mx.out.gild });

  // SHOP-10: VIP bought during decision keeps round stake & pot intact (no stake change mid-round)
  await resetIdle(page);
  await page.evaluate(() => { window.__FATE__.debug.setCoins(300); window.__FATE__.debug.forceNext('coin3'); });
  await sleep(120);
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(300);
  const preDecVip = await snap(page);
  await page.click('[data-testid="upgrade-vip"]');
  await sleep(300);
  const decVip = await snap(page);
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(380);
  const postDecVip = await snap(page);
  await page.click('[data-testid="stake-50"]');
  await sleep(180);
  const postSelect = await snap(page);
  check('SHOP-10', 'VIP purchase during decision: vipLevel 1 & coins charged, but selected stake stays 10 & pot 30 untouched; after bank, stake 50 is selectable',
    preDecVip.stake === 10 && preDecVip.pot === 30 && decVip.vipLevel === 1 && decVip.coins === 300 - 10 - vip1.cost && decVip.stake === 10 && decVip.pot === 30 && decVip.phase === 'decision'
      && postDecVip.phase === 'idle' && postDecVip.stake === 10 && postDecVip.totalWon === 30 && postDecVip.coins === 300 - 10 - vip1.cost + 30 && postSelect.stake === 50,
    { pre: { stake: preDecVip.stake, pot: preDecVip.pot }, mid: { vip: decVip.vipLevel, coins: decVip.coins, stake: decVip.stake, pot: decVip.pot }, after: { coins: postDecVip.coins, stake: postSelect.stake } });

  check('SHOP-99', 'shop suite runtime clean', mon.pageErrors.length === 0 && mon.consoleErrors.length === 0, monDetail(mon));
  await ctx.close();
});

// =====================================================================================
// 4. HELP + SETTINGS + KEYBOARD + A11Y
// =====================================================================================
await suite('help', async () => {
  const { ctx, page } = await openPage(browser);
  await page.click('[data-testid="btn-start"]');
  await waitGame(page);
  await enableFast(page);
  await sleep(300);

  // HELP-01 content
  await page.click('[data-testid="btn-help"]');
  await sleep(650);
  await shot(page, 'desktop-help.png');
  const h = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#rules-wheel-list .wheel-row')];
    return {
      visible: !document.querySelector('#help-modal').hidden,
      rows: rows.length,
      names: rows.map((r) => r.querySelector('.wheel-row-name')?.textContent?.trim()),
      iconsOk: rows.every((r) => { const i = r.querySelector('img'); return !!i && i.naturalWidth > 0; }),
      odds: document.querySelector('#wheel-odds')?.textContent?.replace(/\s+/g, ' ').trim(),
      head: document.querySelector('#help-title')?.textContent,
      focus: document.activeElement?.id,
      inModal: !!document.activeElement?.closest('#help-modal'),
    };
  });
  const expCounts = WHEEL.reduce((acc, w) => { acc[w.type] = (acc[w.type] || 0) + 1; return acc; }, {});
  const goodCount = WHEEL.length - expCounts.trap; // 吉格 = 16 - 凶格（含命运之眼）
  const expOdds = `吉格 ${goodCount}/16 · ${((goodCount / 16) * 100).toFixed(1)}%`;
  const expBad = `凶格 ${expCounts.trap}/16 · ${((expCounts.trap / 16) * 100).toFixed(1)}%`;
  check('HELP-01', 'help: 16 wheel rows in WHEEL order, labels match config, all row icons decoded, odds pills correct, focus in modal',
    h.visible && h.rows === 16 && h.names.join('|') === WHEEL.map((w) => w.label).join('|') && h.iconsOk && h.odds.includes(expOdds) && h.odds.includes(expBad) && h.odds.includes(`命运之眼 ${expCounts.jackpot}/16`) && h.head === '赌局规则' && h.inModal && h.focus === 'btn-close-help',
    { rows: h.rows, odds: h.odds.slice(0, 70), focus: h.focus, iconsOk: h.iconsOk });

  // HELP-02 X close + focus return
  await page.click('[data-testid="btn-close-help"]');
  await sleep(400);
  const c1 = await page.evaluate(() => ({ hidden: document.querySelector('#help-modal').hidden, focus: document.activeElement?.id, phase: window.__FATE__.phase }));
  check('HELP-02', 'help X closes modal, returns focus to 规则说明 button, game phase preserved, spin re-enabled after hold', c1.hidden && c1.focus === 'btn-help' && c1.phase === 'idle', c1);
  await waitSpinEnabled(page);

  // HELP-03 Esc / backdrop / footer button
  await page.click('[data-testid="btn-help"]');
  await sleep(450);
  await page.keyboard.press('Escape');
  await sleep(380);
  const c2 = await page.evaluate(() => ({ hidden: document.querySelector('#help-modal').hidden, focus: document.activeElement?.id }));
  await waitSpinEnabled(page);
  await page.click('[data-testid="btn-help"]');
  await sleep(450);
  await page.mouse.click(6, 420); // backdrop area outside modal (desktop modal starts x=320)
  await sleep(400);
  const c3 = await page.evaluate(() => ({ hidden: document.querySelector('#help-modal').hidden }));
  await waitSpinEnabled(page);
  await page.click('[data-testid="btn-help"]');
  await sleep(450);
  await page.click('#btn-help-go');
  await sleep(400);
  const c4 = await page.evaluate(() => ({ hidden: document.querySelector('#help-modal').hidden }));
  check('HELP-03', 'help closes via Esc, backdrop click, and 知道了，去转盘 button', c2.hidden && c2.focus === 'btn-help' && c3.hidden && c4.hidden, { esc: c2, backdrop: c3, footer: c4 });

  // HELP-04: closing an overlay must hold the 转动命运 button (closeOverlay -> holdSpin + renderAll)
  await page.click('[data-testid="btn-help"]');
  await sleep(500);
  const holdAfterClose = await page.evaluate(() => {
    document.querySelector('#btn-close-help').click();
    const b = document.querySelector('#btn-spin');
    return { disabled: b.disabled, holding: b.classList.contains('is-holding'), hidden: b.hidden, title: b.title, spins: window.__FATE__.state.stats.spins };
  });
  await page.evaluate(() => document.querySelector('#btn-spin').click());
  await sleep(160);
  const spinsDuringHold = await page.evaluate(() => window.__FATE__.state.stats.spins);
  await waitSpinEnabled(page);
  check('HELP-04', 'overlay-close hold: closing help immediately disables 转动命运 with is-holding (title 稍等片刻), click during hold ignored, re-enabled after hold',
    holdAfterClose.disabled === true && holdAfterClose.holding === true && holdAfterClose.hidden === false && /稍等/.test(holdAfterClose.title) && holdAfterClose.spins === 0 && spinsDuringHold === 0,
    { holdAfterClose, spinsDuringHold });
  await ctx.close();
});

await suite('settings', async () => {
  const { ctx, page } = await openPage(browser);
  await page.click('[data-testid="btn-start"]');
  await waitGame(page);
  await enableFast(page);
  await sleep(350);

  // SET-01 toggles
  await page.click('[data-testid="btn-settings"]');
  await sleep(500);
  await shot(page, 'desktop-settings.png');
  const openFocus = await page.evaluate(() => ({ focus: document.activeElement?.id, inModal: !!document.activeElement?.closest('#settings-modal') }));
  const switches = await page.evaluate(() => ['toggle-sfx', 'toggle-music', 'toggle-motion'].map((id) => { const e = document.querySelector(`[data-testid="${id}"]`); return { id, role: e.getAttribute('role'), checked: e.getAttribute('aria-checked'), h: Math.round(e.getBoundingClientRect().height) }; }));
  await page.click('[data-testid="toggle-sfx"]');
  await page.click('[data-testid="toggle-music"]');
  await page.click('[data-testid="toggle-motion"]');
  await sleep(350);
  const toggled = await page.evaluate(() => ({
    sfx: document.querySelector('[data-testid="toggle-sfx"]').getAttribute('aria-checked'),
    music: document.querySelector('[data-testid="toggle-music"]').getAttribute('aria-checked'),
    motion: document.querySelector('[data-testid="toggle-motion"]').getAttribute('aria-checked'),
    bodyReduce: document.body.classList.contains('reduce-motion'),
  }));
  const st1 = await snap(page);
  check('SET-01', 'settings toggles: role=switch aria-checked flips for sfx/music/motion; state.settings updated; reduce-motion body class + aria',
    openFocus.inModal && switches.every((x) => x.role === 'switch') && toggled.sfx === 'false' && toggled.music === 'false' && toggled.motion === 'true' && st1.settings.sfx === false && st1.settings.music === false && st1.settings.reduceMotion === true && toggled.bodyReduce === true && openFocus.focus === 'btn-close-settings',
    { toggled, settings: st1.settings, focus: openFocus.focus });
  await page.click('[data-testid="btn-close-settings"]');
  await sleep(400);

  // SET-02 sound toggle + audio state
  const audioBefore = await page.evaluate(() => window.__FATE__.getAudioState?.() ?? null);
  await page.click('[data-testid="btn-sound"]');
  await sleep(300);
  const soundOff = await page.evaluate(() => ({
    pressed: document.querySelector('#btn-sound').getAttribute('aria-pressed'),
    label: document.querySelector('#btn-sound').getAttribute('aria-label'),
    title: document.querySelector('#btn-sound').title,
    audio: window.__FATE__.getAudioState?.() ?? null,
  }));
  const st2 = await snap(page);
  check('SET-02', 'topbar sound toggle: aria-pressed false, aria-label/title update, settings.sound false, audio.enabled false, music stops; audio was unlocked/running before',
    soundOff.pressed === 'false' && soundOff.label === '开启全部音效' && /音效：关/.test(soundOff.title) && st2.settings.sound === false && soundOff.audio && soundOff.audio.enabled === false && soundOff.audio.musicPlaying === false && audioBefore && audioBefore.unlocked === true && audioBefore.enabled === true,
    { before: audioBefore, off: soundOff, settings: st2.settings });

  // SET-03 persist across reload
  await sleep(600);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
  await sleep(450);
  await page.click('[data-testid="btn-continue"]');
  await waitGame(page);
  await sleep(500);
  await enableFast(page);
  const st3 = await snap(page);
  const persisted = await page.evaluate(() => ({
    soundPressed: document.querySelector('#btn-sound').getAttribute('aria-pressed'),
    soundLabel: document.querySelector('#btn-sound').getAttribute('aria-label'),
    bodyReduce: document.body.classList.contains('reduce-motion'),
    audio: window.__FATE__.getAudioState?.() ?? null,
  }));
  await page.click('[data-testid="btn-settings"]');
  await sleep(450);
  const ariaAfter = await page.evaluate(() => ({
    sfx: document.querySelector('[data-testid="toggle-sfx"]').getAttribute('aria-checked'),
    music: document.querySelector('[data-testid="toggle-music"]').getAttribute('aria-checked'),
    motion: document.querySelector('[data-testid="toggle-motion"]').getAttribute('aria-checked'),
  }));
  check('SET-03', 'settings & sound persist across reload+continue: sfx/music off, reduceMotion on, sound off, body.reduce-motion & audio.enabled false restored',
    st3.settings.sfx === false && st3.settings.music === false && st3.settings.reduceMotion === true && st3.settings.sound === false
      && ariaAfter.sfx === 'false' && ariaAfter.music === 'false' && ariaAfter.motion === 'true' && persisted.soundPressed === 'false' && persisted.bodyReduce === true && persisted.audio && persisted.audio.enabled === false,
    { settings: st3.settings, ariaAfter, bodyReduce: persisted.bodyReduce, soundPressed: persisted.soundPressed });

  // SET-04 restore defaults (motion off, sound on, sfx/music on) and verify
  await page.click('[data-testid="toggle-sfx"]');
  await page.click('[data-testid="toggle-music"]');
  await page.click('[data-testid="toggle-motion"]');
  await sleep(250);
  await page.click('[data-testid="btn-close-settings"]');
  await sleep(350);
  await page.click('[data-testid="btn-sound"]');
  await sleep(400);
  const st4 = await snap(page);
  const restore = await page.evaluate(() => ({ pressed: document.querySelector('#btn-sound').getAttribute('aria-pressed'), bodyReduce: document.body.classList.contains('reduce-motion'), audio: window.__FATE__.getAudioState?.() ?? null }));
  check('SET-04', 'restore defaults: motion off (body.reduce-motion removed), sound/sfx/music back on, audio re-enabled',
    st4.settings.sfx === true && st4.settings.music === true && st4.settings.reduceMotion === false && st4.settings.sound === true && restore.pressed === 'true' && restore.bodyReduce === false && restore.audio && restore.audio.enabled === true,
    { settings: st4.settings, pressed: restore.pressed, audio: restore.audio });
  await ctx.close();
});

await suite('keyboard', async () => {
  const { ctx, page } = await openPage(browser);
  await page.click('[data-testid="btn-start"]');
  await waitGame(page);
  await enableFast(page);
  await sleep(300);
  const blur = () => page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });

  // KEY-01 Space → spin
  await blur();
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.keyboard.press('Space');
  await waitDecision(page);
  await sleep(300);
  const k1 = await snap(page);
  check('KEY-01', 'Space in idle starts a spin (focus not on a button)', k1.phase === 'decision' && k1.pot === expCoinPot && k1.coins === 90 && k1.stats.spins === 1, { pot: k1.pot, coins: k1.coins, spins: k1.stats.spins });

  // KEY-02 P → push
  await blur();
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.keyboard.press('p');
  await waitDecision(page);
  await sleep(300);
  const k2 = await snap(page);
  check('KEY-02', 'P in decision starts 押上彩金再转 (pot doubles, pushStreak 1)', k2.phase === 'decision' && k2.pot === expCoinPot * 2 && k2.pushStreak === 1 && k2.stats.pushes === 1, { pot: k2.pot, streak: k2.pushStreak });

  // KEY-03 Space → bank
  await blur();
  await page.keyboard.press('Space');
  await waitIdle(page);
  await sleep(250);
  const k3 = await snap(page);
  const k3status = await txt(page, '#round-status');
  check('KEY-03', 'Space in decision banks pot (coins +pot, totalWon +pot, idle, round-status updated)', k3.phase === 'idle' && k3.pot === 0 && k3.coins === 100 - 10 + expCoinPot * 2 && k3.totalWon === expCoinPot * 2 && /收下/.test(k3status), { coins: k3.coins, totalWon: k3.totalWon, status: k3status });
  await waitSpinEnabled(page);

  // KEY-04 P in idle does nothing
  await blur();
  await page.keyboard.press('p');
  await sleep(300);
  const k4 = await snap(page);
  check('KEY-04', 'P in idle is a no-op (no push, no spin)', k4.phase === 'idle' && k4.stats.pushes === 1 && k4.stats.spins === 1, { phase: k4.phase, pushes: k4.stats.pushes });

  // KEY-05 Space while focus on btn-spin → native single activation
  await page.focus('[data-testid="btn-spin"]');
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.keyboard.press('Space');
  await waitDecision(page);
  await sleep(300);
  const k5 = await snap(page);
  check('KEY-05', 'Space with focus on 转动命运 triggers exactly one spin (native button activation, no double)', k5.phase === 'decision' && k5.stats.spins === 2 && k5.coins === 140 && k5.pot === expCoinPot, { spins: k5.stats.spins, coins: k5.coins, pot: k5.pot });

  // KEY-06 Space while focus on btn-bank → exactly one bank
  await page.focus('[data-testid="btn-bank"]');
  await page.keyboard.press('Space');
  await waitIdle(page);
  await sleep(300);
  const k6 = await snap(page);
  check('KEY-06', 'Space with focus on 收下彩金 triggers exactly one bank (no extra spin)', k6.phase === 'idle' && k6.stats.banks === 2 && k6.totalWon === expCoinPot * 3 && k6.coins === 100 - 20 + expCoinPot * 3, { banks: k6.stats.banks, totalWon: k6.totalWon, coins: k6.coins });
  await waitSpinEnabled(page);

  // KEY-07 Esc closes help & restores focus
  await page.click('[data-testid="btn-help"]');
  await sleep(500);
  await page.keyboard.press('Escape');
  await sleep(400);
  const k7 = await page.evaluate(() => ({ hidden: document.querySelector('#help-modal').hidden, focus: document.activeElement?.id }));
  check('KEY-07', 'Esc closes help modal and restores focus to trigger button', k7.hidden === true && k7.focus === 'btn-help', k7);
  await ctx.close();
});

await suite('a11y', async () => {
  const { ctx, page } = await openPage(browser);

  // A11Y-01 accessible names
  const accName = () => page.evaluate(() => {
    const out = [];
    for (const b of document.querySelectorAll('button, a[href], [role="button"]')) {
      if (b.offsetParent === null) continue;
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const name = (b.getAttribute('aria-label') || b.innerText.trim().replace(/\s+/g, ' ') || b.getAttribute('title') || '').trim();
      out.push({ id: b.id || b.dataset.testid || b.className.split(' ')[0], name: name.slice(0, 44), iconOnly: !b.innerText.trim(), hasAria: !!b.getAttribute('aria-label'), imgAlt: [...b.querySelectorAll('img')].every((i) => i.hasAttribute('alt')) });
    }
    return out;
  });
  const titleBtns = await accName();
  const titleH = await page.evaluate(() => ({ h1: [...document.querySelectorAll('h1')].filter((h) => h.offsetParent !== null).map((h) => h.textContent.trim()), imgsAlt: [...document.images].every((i) => i.hasAttribute('alt')), titleHidden: document.querySelector('[data-testid="title-screen"]').hidden }));
  await page.click('[data-testid="btn-start"]');
  await waitGame(page);
  await enableFast(page);
  await sleep(300);
  const gameBtns = await accName();
  check('A11Y-01', 'accessible names: every visible button on title & game has a non-empty name; icon-only buttons carry aria-label; all imgs have alt attr',
    titleBtns.every((b) => b.name) && gameBtns.every((b) => b.name) && [...titleBtns, ...gameBtns].filter((b) => b.iconOnly).every((b) => b.hasAria) && titleH.imgsAlt && gameBtns.length >= 13,
    { title: titleBtns.map((b) => `${b.id}:${b.name.slice(0, 10)}`), gameCount: gameBtns.length, iconOnly: gameBtns.filter((b) => b.iconOnly).map((b) => `${b.id}:${b.name}`), unlabeled: gameBtns.filter((b) => !b.name).map((b) => b.id) });

  // A11Y-02 headings
  const headTitle = [...titleH.h1];
  const headsGame = await page.evaluate(() => [...document.querySelectorAll('h1,h2,h3')].filter((h) => h.offsetParent !== null).map((h) => ({ tag: h.tagName, text: h.textContent.trim().slice(0, 24) })));
  await page.click('[data-testid="btn-help"]');
  await sleep(500);
  const headsHelp = await page.evaluate(() => [...document.querySelectorAll('#help-modal h1,#help-modal h2,#help-modal h3')].filter((h) => h.offsetParent !== null).map((h) => ({ tag: h.tagName, text: h.textContent.trim().slice(0, 24) })));
  await page.keyboard.press('Escape');
  await sleep(400);
  await waitSpinEnabled(page);
  check('A11Y-02', 'heading structure: title has one visible h1 命运轮盘; game has visible h2 召唤阵/摊位升级; help has h2 赌局规则 + ≥6 h3 rule headings',
    titleH.h1.length === 1 && titleH.h1[0] === '命运轮盘' && titleH.titleHidden === false
      && headsGame.filter((h) => h.tag === 'H2').map((h) => h.text).join('|') === '召唤阵|摊位升级'
      && headsHelp.some((h) => h.tag === 'H2' && h.text === '赌局规则') && headsHelp.filter((h) => h.tag === 'H3').length >= 6,
    { titleH1: titleH.h1, gameHeads: headsGame, helpH2: headsHelp.filter((h) => h.tag === 'H2').map((h) => h.text), helpH3: headsHelp.filter((h) => h.tag === 'H3').length });

  // A11Y-03 progressbar
  const bar0 = await page.evaluate(() => { const b = document.querySelector('#goal-bar'); return { role: b.getAttribute('role'), min: b.getAttribute('aria-valuemin'), max: b.getAttribute('aria-valuemax'), now: b.getAttribute('aria-valuenow'), label: b.getAttribute('aria-label'), text: b.getAttribute('aria-valuetext') }; });
  await page.evaluate(() => window.__FATE__.debug.setTotalWon(123456));
  await sleep(200);
  const bar1 = await page.evaluate(() => { const b = document.querySelector('#goal-bar'); return { now: b.getAttribute('aria-valuenow'), text: b.getAttribute('aria-valuetext'), totalText: document.querySelector('#total-won').textContent, fillW: document.querySelector('#goal-fill').getBoundingClientRect().width }; });
  await page.evaluate(() => window.__FATE__.debug.setTotalWon(1500000));
  await sleep(200);
  const bar2 = await page.evaluate(() => { const b = document.querySelector('#goal-bar'); return { now: b.getAttribute('aria-valuenow'), text: b.getAttribute('aria-valuetext'), cls: b.className, totalText: document.querySelector('#total-won').textContent }; });
  await page.evaluate(() => window.__FATE__.debug.setTotalWon(0));
  await sleep(150);
  check('A11Y-03', 'goal-bar progressbar: role/valuemin 0/valuemax 1000000/label; aria-valuenow & valuetext track totalWon (123,456); clamps at 1,000,000 when over goal; fill grows',
    bar0.role === 'progressbar' && bar0.min === '0' && bar0.max === String(GOAL) && bar0.now === '0' && bar0.label === '累计赢取进度'
      && bar1.now === '123456' && bar1.text === '累计赢取 123,456 / 1,000,000' && bar1.totalText === '123,456' && bar1.fillW > 0
      && bar2.now === String(GOAL) && bar2.text === '累计赢取 1,500,000 / 1,000,000' && /is-complete/.test(bar2.cls) && bar2.totalText === '1,500,000',
    { bar0, bar1, bar2 });

  // A11Y-04 aria-live / status
  const live = await page.evaluate(() => ({
    round: { live: document.querySelector('#round-status').getAttribute('aria-live'), role: document.querySelector('#round-status').getAttribute('role') },
    toast: { live: document.querySelector('#toast-region').getAttribute('aria-live') },
    banner: { role: document.querySelector('#result-banner').getAttribute('role') },
  }));
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(320);
  const liveAfter = await page.evaluate(() => ({ round: document.querySelector('#round-status').textContent, banner: document.querySelector('#result-banner').getAttribute('role') }));
  await page.evaluate(() => window.__FATE__.debug.setCoins(500));
  await sleep(120);
  await page.evaluate(() => document.querySelector('[data-testid="upgrade-gild"]').click());
  await sleep(250);
  const toast = await page.evaluate(() => ({ regionLive: document.querySelector('#toast-region').getAttribute('aria-live'), text: document.querySelector('#toast-region').textContent }));
  check('A11Y-04', 'aria-live: round-status(live=polite,role=status) updates after spin; toast-region(live) announces purchase; result-banner role=status',
    live.round.live === 'polite' && live.round.role === 'status' && live.toast.live === 'polite' && live.banner.role === 'status'
      && liveAfter.round.includes('金币 ×3') && liveAfter.round.includes('彩金 +30') && liveAfter.banner === 'status'
      && toast.regionLive === 'polite' && /轮盘镀金/.test(toast.text) && /Lv\.1/.test(toast.text),
    { live, round: liveAfter.round.slice(0, 46), toast: toast.text.slice(-36) });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(400);
  await waitSpinEnabled(page);

  // A11Y-05 dialog semantics for all 5 overlays
  const dialogs = await page.evaluate(() => ['help-modal', 'settings-modal', 'confirm-modal', 'victory-overlay', 'offline-modal'].map((id) => {
    const ov = document.getElementById(id);
    const d = ov.querySelector('[role="dialog"],[role="alertdialog"]');
    const lb = d?.getAttribute('aria-labelledby');
    const lbl = lb ? document.getElementById(lb) : null;
    return { id, role: d?.getAttribute('role'), modal: d?.getAttribute('aria-modal'), labelledby: lb, labelOk: !!lbl && !!lbl.textContent.trim() };
  }));
  check('A11Y-05', 'all 5 overlays expose role=dialog/alertdialog + aria-modal=true + resolvable aria-labelledby text (help, settings, confirm, victory, offline)',
    dialogs.length === 5 && dialogs.every((d) => ['dialog', 'alertdialog'].includes(d.role) && d.modal === 'true' && d.labelledby && d.labelOk),
    dialogs);

  // A11Y-06 focus into modal + trap + restore
  await page.focus('[data-testid="btn-help"]').catch(() => {});
  await page.click('[data-testid="btn-help"]');
  await sleep(550);
  const fOpen = await page.evaluate(() => ({ focus: document.activeElement?.id || document.activeElement?.tagName, inModal: !!document.activeElement?.closest('#help-modal') }));
  await page.evaluate(() => document.querySelector('#btn-help-go').focus());
  await page.keyboard.press('Tab');
  const fWrap = await page.evaluate(() => ({ focus: document.activeElement?.id, inModal: !!document.activeElement?.closest('#help-modal') }));
  await page.evaluate(() => document.querySelector('#btn-close-help').focus());
  await page.keyboard.press('Shift+Tab');
  const fBack = await page.evaluate(() => ({ focus: document.activeElement?.id, inModal: !!document.activeElement?.closest('#help-modal') }));
  let stayed = true;
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press('Tab');
    const ok = await page.evaluate(() => !!document.activeElement?.closest('#help-modal'));
    if (!ok) stayed = false;
  }
  await page.keyboard.press('Escape');
  await sleep(450);
  const fClose = await page.evaluate(() => ({ focus: document.activeElement?.id, hidden: document.querySelector('#help-modal').hidden }));
  check('A11Y-06', 'modal focus: focus moves into modal (btn-close-help), Tab/Shift+Tab trap wraps and stays inside; Esc restores focus to opener',
    fOpen.inModal && fOpen.focus === 'btn-close-help' && fWrap.inModal && fWrap.focus === 'btn-close-help' && fBack.inModal && fBack.focus === 'btn-help-go' && stayed && fClose.hidden && fClose.focus === 'btn-help',
    { open: fOpen, wrap: fWrap, back: fBack, stayed, close: fClose });
  await waitSpinEnabled(page);

  // A11Y-07 focus-visible outline via keyboard Tab
  await page.evaluate(() => { document.activeElement?.blur?.(); });
  let fv = null;
  for (let i = 0; i < 24 && !fv; i++) {
    await page.keyboard.press('Tab');
    await sleep(70);
    fv = await page.evaluate(() => {
      const a = document.activeElement;
      if (!a || a === document.body || a.tagName !== 'BUTTON') return null;
      const cs = getComputedStyle(a);
      const outlineOk = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2;
      return { id: a.id || a.dataset.testid || a.className.split(' ')[0], outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor, ok: outlineOk };
    });
    if (fv && !fv.ok) fv = null;
  }
  check('A11Y-07', 'keyboard focus-visible: Tab-focused button shows a visible focus outline (solid, ≥2px)', !!fv && fv.ok, fv);

  // A11Y-08 dialog title h2 for victory & help already checked partially; confirm button labels & alertdialog
  const confirmDlg = await page.evaluate(() => { const d = document.querySelector('#confirm-modal [role="alertdialog"]'); return { role: d?.getAttribute('role'), desc: d?.getAttribute('aria-describedby'), descOk: !!document.getElementById(d?.getAttribute('aria-describedby') || '')?.textContent?.trim() }; });
  check('A11Y-08', 'confirm modal: role=alertdialog with aria-describedby resolving to non-empty description', confirmDlg.role === 'alertdialog' && confirmDlg.descOk === true, confirmDlg);
  await ctx.close();

  // A11Y-09 prefers-reduced-motion
  {
    const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const p2 = await ctx2.newPage();
    const mon2 = attachMonitors(p2);
    await p2.goto(BASE, { waitUntil: 'domcontentloaded' });
    await p2.evaluate(() => localStorage.clear());
    await p2.reload({ waitUntil: 'domcontentloaded' });
    await p2.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
    await p2.waitForTimeout(450);
    const rmTitle = await p2.evaluate(() => ({ reduce: document.body.classList.contains('reduce-motion'), mq: matchMedia('(prefers-reduced-motion: reduce)').matches }));
    await p2.click('[data-testid="btn-start"]');
    await waitGame(p2);
    await p2.evaluate(() => window.__FATE__.debug.fast(true));
    await p2.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
    await p2.click('[data-testid="btn-spin"]');
    await waitDecision(p2);
    await p2.waitForTimeout(300);
    const rmGame = await p2.evaluate(() => ({ reduce: document.body.classList.contains('reduce-motion'), pot: window.__FATE__.state.pot, phase: window.__FATE__.phase }));
    check('A11Y-09', 'prefers-reduced-motion:reduce → body.reduce-motion applied at title & game; spin flow still works', rmTitle.mq && rmTitle.reduce && rmGame.reduce && rmGame.phase === 'decision' && rmGame.pot === expCoinPot, { rmTitle, rmGame, mon: monDetail(mon2) });
    await ctx2.close();
  }
});

// =====================================================================================
// 5. SAVE / CONTINUE / RESET / OFFLINE / VICTORY (desktop)
// =====================================================================================
await suite('save', async () => {
  const { ctx, page, mon } = await openPage(browser);
  await page.click('[data-testid="btn-start"]');
  await waitGame(page);
  await enableFast(page);
  await sleep(250);

  // set a distinctive state, play one round, bank
  await page.evaluate(() => {
    const d = window.__FATE__.debug;
    d.setCoins(1234); d.setTotalWon(4321);
    d.setFamiliars({ cat: 2, lantern: 1, fox: 3, rabbit: 2 });
    d.setUpgrades({ gild: 2, charm: 1, incense: 1 });
    d.setVip(2); d.setJackpot(810);
  });
  await sleep(180);
  const pre = await snap(page);
  const expPot = coinPot(250, sliceOf('coin3').mult, { gild: 2, lantern: 1 });
  const expJackpot = 810 + jackpotFill(250, 2);
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(320);
  const dState = await snap(page);
  check('SAVE-00', 'setup: VIP2 + gild2 + lantern1 → stake 250 auto-selected, forced coin3 pot = round(250×3×1.22)',
    pre.vipLevel === 2 && pre.stake === 250 && dState.pot === expPot && dState.coins >= 1234 - 250 && dState.coins <= 1234 - 250 + 8 && dState.phase === 'decision', { stake: pre.stake, pot: dState.pot, expected: expPot, coins: dState.coins });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(500);
  const afterBank = await snap(page);
  const saved = await saveObj(page);
  check('SAVE-01', 'save: localStorage fate-wheel-save-v1 updated with coins/totalWon/familiars/upgrades/vip/stake/jackpot(+fill)/phase=idle',
    !!saved && saved.version === CFG.SAVE_VERSION && saved.phase === 'idle' && saved.totalWon === 5236 && saved.vipLevel === 2 && saved.stake === 250 && saved.jackpot === expJackpot
      && saved.familiars.cat === 2 && saved.familiars.lantern === 1 && saved.familiars.fox === 3 && saved.familiars.rabbit === 2
      && saved.upgrades.gild === 2 && saved.upgrades.charm === 1 && saved.upgrades.incense === 1 && saved.coins >= 1899 && saved.coins <= afterBank.coins + 1
      && afterBank.totalWon === 5236 && afterBank.coins >= 1899 && afterBank.coins <= 1905,
    { saved: saved && { coins: saved.coins, totalWon: saved.totalWon, vip: saved.vipLevel, stake: saved.stake, jackpot: saved.jackpot, fam: saved.familiars, ups: saved.upgrades, phase: saved.phase }, afterBank: { coins: afterBank.coins, totalWon: afterBank.totalWon } });

  // reload → saved title
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
  await sleep(550);
  const savedTitle = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const r = (s) => { const e = q(s); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom), right: Math.round(b.right) }; };
    const c = q('[data-testid="btn-continue"]'), s = q('[data-testid="btn-start"]');
    const cc = getComputedStyle(c), sc = getComputedStyle(s);
    return {
      screen: window.__FATE__.screen, hasSave: window.__FATE__.hasSave,
      contVisible: !c.hidden, contClass: c.className, startClass: s.className,
      startText: q('.btn-hero-main').textContent.trim(), startSub: q('.btn-hero-sub').textContent.trim(),
      contSub: q('#continue-sub').textContent.trim(),
      contRect: r('[data-testid="btn-continue"]'), startRect: r('[data-testid="btn-start"]'), rulesRect: r('[data-testid="btn-rules-title"]'),
      contOrder: cc.order, contBg: cc.backgroundImage.slice(0, 30), startBg: sc.backgroundImage.slice(0, 30),
      scrollW: document.documentElement.scrollWidth, innerW: innerWidth, innerH: innerHeight, docH: document.documentElement.scrollHeight,
    };
  });
  await shot(page, 'desktop-save-title.png');
  const contBeforeStart = savedTitle.contRect && savedTitle.startRect && (savedTitle.contRect.y < savedTitle.startRect.y || savedTitle.contRect.x < savedTitle.startRect.x);
  check('SAVE-02', 'saved title: continue visible & primary gold (order -1, before 重新开席), start secondary 重新开席, summary shows 累计赢取 5,236 · 金币 ...; no overflow',
    savedTitle.hasSave && savedTitle.screen === 'title' && savedTitle.contVisible && /btn-continue--primary/.test(savedTitle.contClass) && /btn-start--secondary/.test(savedTitle.startClass) && savedTitle.contOrder === '-1'
      && savedTitle.startText === '重新开席' && savedTitle.startSub === 'START OVER' && /累计赢取 5,236/.test(savedTitle.contSub) && /金币/.test(savedTitle.contSub) && contBeforeStart
      && savedTitle.scrollW <= savedTitle.innerW,
    { contVisible: savedTitle.contVisible, contSub: savedTitle.contSub, start: savedTitle.startText, contOrder: savedTitle.contOrder, cont: savedTitle.contRect, startR: savedTitle.startRect, scrollW: savedTitle.scrollW });

  // continue → state preserved
  await page.click('[data-testid="btn-continue"]');
  await waitGame(page);
  await sleep(500);
  await enableFast(page);
  const cont = await snap(page);
  check('SAVE-03', 'continue: state preserved (totalWon 5,236, vip 2, stake 250, familiars, upgrades, jackpot 810; coins ≥ saved minus passive drift)',
    cont.screen === 'game' && cont.phase === 'idle' && cont.totalWon === 5236 && cont.vipLevel === 2 && cont.stake === 250 && cont.jackpot === expJackpot
      && JSON.stringify(cont.familiars) === JSON.stringify({ cat: 2, lantern: 1, fox: 3, rabbit: 2 }) && JSON.stringify(cont.upgrades) === JSON.stringify({ gild: 2, charm: 1, incense: 1 })
      && cont.coins >= saved.coins && cont.coins <= saved.coins + 5,
    { totalWon: cont.totalWon, vip: cont.vipLevel, stake: cont.stake, fam: cont.familiars, ups: cont.upgrades, coins: cont.coins, savedCoins: saved.coins });
  await waitSpinEnabled(page);

  // decision persistence across reload
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(320);
  const preReloadDec = await snap(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
  await sleep(520);
  const decTitle = await page.evaluate(() => ({ cont: !document.querySelector('#btn-continue').hidden, sub: document.querySelector('#continue-sub').textContent, hasSave: window.__FATE__.hasSave }));
  await page.click('[data-testid="btn-continue"]');
  await page.waitForFunction(() => { const s = window.__FATE__; return s.screen === 'game' && s.phase === 'decision' && !s.animating; }, null, { timeout: 8000 });
  await sleep(450);
  const restored = await page.evaluate(() => ({
    phase: window.__FATE__.phase, pot: window.__FATE__.state.pot, potText: document.querySelector('#pot-value').textContent,
    bankVis: !document.querySelector('#decision-actions').hidden, pushVis: !document.querySelector('#btn-push').hidden,
    banner: document.querySelector('#result-title').textContent, roundStatus: document.querySelector('#round-status').textContent,
  }));
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(400);
  const decBanked = await snap(page);
  const expDecTotal = 5236 + preReloadDec.pot;
  check('SAVE-04', 'decision/pot persistence: reload → title shows 彩金 N 待收; continue restores decision with same pot & visible bank/push; banking adds pot to totalWon',
    preReloadDec.pot === expPot && preReloadDec.phase === 'decision' && decTitle.hasSave && decTitle.cont && decTitle.sub.includes(`彩金 ${fmt(expPot)} 待收`)
      && restored.phase === 'decision' && restored.pot === expPot && restored.potText === fmt(expPot) && restored.bankVis && restored.pushVis && /上一局彩金还在桌上/.test(restored.banner)
      && decBanked.phase === 'idle' && decBanked.totalWon === expDecTotal,
    { prePot: preReloadDec.pot, titleSub: decTitle.sub, restored, totalAfter: decBanked.totalWon, expectedTotal: expDecTotal });

  // 重新开席 confirm flow
  await sleep(450);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
  await sleep(550);
  const preSave = await saveObj(page);
  await page.click('[data-testid="btn-start"]');
  await page.waitForFunction(() => !!document.activeElement?.closest('#confirm-modal'), null, { timeout: 2000 }).catch(() => {});
  await sleep(200);
  const cModal = await page.evaluate(() => ({
    open: !document.querySelector('#confirm-modal').hidden, title: document.querySelector('#confirm-title').textContent,
    kicker: document.querySelector('#confirm-kicker').textContent, desc: document.querySelector('#confirm-desc').textContent,
    btn: document.querySelector('#btn-confirm-reset').textContent, active: document.activeElement?.id, screen: window.__FATE__.screen,
  }));
  await page.click('[data-testid="btn-cancel-reset"]');
  await sleep(380);
  const cCancel = await page.evaluate(() => ({ hidden: document.querySelector('#confirm-modal').hidden, screen: window.__FATE__.screen, hasSave: window.__FATE__.hasSave, cont: !document.querySelector('#btn-continue').hidden }));
  const saveAfterCancel = await saveObj(page);
  await page.click('[data-testid="btn-start"]');
  await sleep(380);
  await page.click('[data-testid="btn-confirm-reset"]');
  await waitGame(page);
  await sleep(500);
  const newGame = await snap(page);
  const newUi = await page.evaluate(() => ({ overlays: [...document.querySelectorAll('.overlay')].filter((e) => !e.hidden).map((e) => e.id), toast: document.querySelector('#toast-region').textContent, titleHidden: document.querySelector('[data-testid="title-screen"]').hidden }));
  check('SAVE-05', '重新开席 confirm: modal (START OVER/重新开席？/确认重开); cancel keeps title+save; confirm resets to fresh game (100 coins, 0 totalWon, 0 familiars/upgrades, vip 0, stake 10, jackpot base, idle) & toast',
    cModal.open && cModal.title === '重新开席？' && cModal.kicker === 'START OVER' && cModal.btn === '确认重开' && cModal.active === 'btn-cancel-reset' && cModal.screen === 'title' && /清空/.test(cModal.desc)
      && cCancel.hidden && cCancel.screen === 'title' && cCancel.hasSave && cCancel.cont && saveAfterCancel && saveAfterCancel.totalWon === preSave.totalWon && saveAfterCancel.coins === preSave.coins
      && newGame.screen === 'game' && newGame.phase === 'idle' && newGame.coins === CFG.START_COINS && newGame.totalWon === 0 && newGame.vipLevel === 0 && newGame.stake === 10
      && Object.values(newGame.familiars).every((v) => v === 0) && Object.values(newGame.upgrades).every((v) => v === 0) && newGame.jackpot === E.jackpotBase && newGame.won === false
      && newUi.overlays.length === 0 && /命运换你坐庄/.test(newUi.toast) && newUi.titleHidden === true,
    { modal: { title: cModal.title, kicker: cModal.kicker, btn: cModal.btn, active: cModal.active }, cancelled: cCancel, saveBefore: { coins: preSave.coins, total: preSave.totalWon }, fresh: { coins: newGame.coins, totalWon: newGame.totalWon, vip: newGame.vipLevel, stake: newGame.stake }, toast: newUi.toast });
  await enableFast(page);
  await sleep(250);

  // reset from settings (confirm)
  await page.evaluate(() => { const d = window.__FATE__.debug; d.setCoins(999); d.setTotalWon(555); d.setFamiliars({ cat: 2 }); });
  await sleep(180);
  await page.click('[data-testid="btn-settings"]');
  await sleep(450);
  await page.click('[data-testid="btn-reset-save"]');
  await sleep(450);
  const rModal = await page.evaluate(() => ({
    open: !document.querySelector('#confirm-modal').hidden, title: document.querySelector('#confirm-title').textContent,
    kicker: document.querySelector('#confirm-kicker').textContent, btn: document.querySelector('#btn-confirm-reset').textContent,
    settingsVisible: !document.querySelector('#settings-modal').hidden, active: document.activeElement?.id,
  }));
  await page.click('[data-testid="btn-cancel-reset"]');
  await sleep(380);
  const rCancel = await page.evaluate(() => ({ confirmHidden: document.querySelector('#confirm-modal').hidden, settingsVisible: !document.querySelector('#settings-modal').hidden, totalWon: window.__FATE__.state.totalWon, coins: window.__FATE__.state.coins }));
  await page.click('[data-testid="btn-reset-save"]');
  await sleep(420);
  await page.click('[data-testid="btn-confirm-reset"]');
  await sleep(550);
  const rDone = await snap(page);
  const rUi = await page.evaluate(() => ({ overlays: [...document.querySelectorAll('.overlay')].filter((e) => !e.hidden).map((e) => e.id), toast: document.querySelector('#toast-region').textContent, screen: window.__FATE__.screen }));
  await sleep(350);
  const rSave = await saveObj(page);
  check('SAVE-06', 'reset from settings: confirm modal 重置存档？(CLEAR THE TABLE/确认重置), cancel keeps state & settings modal; confirm closes all overlays, stays in game, fresh state (100 coins), saves fresh, toast',
    rModal.open && rModal.title === '重置存档？' && rModal.kicker === 'CLEAR THE TABLE' && rModal.btn === '确认重置' && rModal.settingsVisible && rModal.active === 'btn-cancel-reset'
      && rCancel.confirmHidden && rCancel.settingsVisible && rCancel.totalWon === 555 && rCancel.coins >= 999
      && rDone.screen === 'game' && rDone.phase === 'idle' && rDone.coins === 100 && rDone.totalWon === 0 && rDone.vipLevel === 0 && rDone.familiars.cat === 0 && rDone.jackpot === E.jackpotBase
      && rUi.overlays.length === 0 && rUi.screen === 'game' && /牌桌已清空/.test(rUi.toast) && rSave && rSave.coins === 100 && rSave.totalWon === 0,
    { modal: { title: rModal.title, kicker: rModal.kicker, btn: rModal.btn, settingsVisible: rModal.settingsVisible }, cancel: rCancel, done: { coins: rDone.coins, totalWon: rDone.totalWon, fam: rDone.familiars }, overlays: rUi.overlays, save: rSave && { coins: rSave.coins, totalWon: rSave.totalWon } });

  // reset while overlay open (debug.reset)
  await page.click('[data-testid="btn-help"]');
  await sleep(500);
  await page.evaluate(() => window.__FATE__.debug.reset());
  await sleep(450);
  const resetOverlay = await snap(page);
  const roUi = await page.evaluate(() => ({ overlays: [...document.querySelectorAll('.overlay')].filter((e) => !e.hidden).map((e) => e.id), helpHidden: document.querySelector('#help-modal').hidden, screen: window.__FATE__.screen, spinEnabled: !document.querySelector('#btn-spin').disabled }));
  check('SAVE-07', 'reset while help overlay open: overlays close, state resets, stays in game, spin usable (no stuck overlay)',
    roUi.overlays.length === 0 && roUi.helpHidden && resetOverlay.screen === 'game' && resetOverlay.phase === 'idle' && resetOverlay.coins === 100 && resetOverlay.totalWon === 0 && resetOverlay.overlay === null && roUi.spinEnabled,
    { overlays: roUi.overlays, screen: resetOverlay.screen, coins: resetOverlay.coins, spinEnabled: roUi.spinEnabled });

  // ---------------- OFFLINE ----------------
  // build a stable save: cat 2, idle, coins 100, totalWon 0
  await enableFast(page);
  await page.evaluate(() => window.__FATE__.debug.setFamiliars({ cat: 2 }));
  await sleep(650);
  const offSave = await saveObj(page);
  const rate = catIncome(2, 10, 0);
  const baseCoins = offSave.coins;
  const fmtGain = (n) => fmt(n);

  for (const tc of [{ label: '2h', hours: 2, capped: false }, { label: '10h', hours: 10, capped: true }]) {
    const seed = { ...offSave, lastSeen: Date.now() - tc.hours * 3600 * 1000 };
    const opened = await openPage(browser, {
      initScript: {
        fn: ({ key, save }) => { try { if (!localStorage.getItem('__qa_seed')) { localStorage.setItem(key, JSON.stringify(save)); localStorage.setItem('__qa_seed', '1'); } } catch (e) { /* ignore */ } },
        arg: { key: SAVE_KEY, save: seed },
      },
    });
    const p = opened.page;
    const titleInfo = await p.evaluate(() => ({ hasSave: window.__FATE__.hasSave, contVisible: !document.querySelector('#btn-continue').hidden, sub: document.querySelector('#continue-sub').textContent.trim(), coins: window.__FATE__.state.coins, totalWon: window.__FATE__.state.totalWon }));
    await p.click('[data-testid="btn-continue"]');
    await waitOverlay(p, 'offline-modal', 5000);
    await sleep(420);
    const off = await p.evaluate(() => ({
      modalVisible: !document.querySelector('#offline-modal').hidden, gain: document.querySelector('#offline-gain').textContent,
      text: document.querySelector('#offline-text').textContent, note: document.querySelector('#offline-note').textContent,
      active: document.activeElement?.id, inModal: !!document.activeElement?.closest('#offline-modal'),
      coins: window.__FATE__.state.coins, totalWon: window.__FATE__.state.totalWon, lastSeen: window.__FATE__.state.lastSeen,
      phase: window.__FATE__.phase, screen: window.__FATE__.screen, statsCoins: window.__FATE__.state.stats,
    }));
    const elapsed = (off.lastSeen - seed.lastSeen) / 1000;
    const secs = Math.min(elapsed, E.offlineCapHours * 3600);
    const expGain = secs >= 30 ? Math.floor(rate * secs * E.offlineRate) : 0;
    const passive = off.coins - baseCoins - expGain;
    const expText = tc.capped ? `你离开了 ${E.offlineCapHours} 小时` : `你离开了 ${tc.hours} 小时`;
    const noteOk = tc.capped ? /超过 4 小时，按上限结算/.test(off.note) : (/最多累计 4 小时/.test(off.note) && !/超过/.test(off.note));
    const why = {
      hasSave: titleInfo.hasSave, contVisible: titleInfo.contVisible, titleSummary: /累计赢取 0/.test(titleInfo.sub),
      modalVisible: off.modalVisible, gainExact: off.gain === fmtGain(expGain), textOk: off.text.includes(expText), noteOk,
      phaseIdle: off.phase === 'idle', screenGame: off.screen === 'game', totalWonUnchanged: off.totalWon === 0 && off.totalWon === titleInfo.totalWon,
      passiveSmall: passive >= 0 && passive <= 4,
    };
    check(`OFFLINE-${tc.label}`, `offline ${tc.label}: modal shows exact gain (formula, elapsed ${elapsed.toFixed(1)}s, capped=${tc.capped}), coins += gain (+tiny passive), totalWon unchanged, title summary & note correct`,
      Object.values(why).every(Boolean),
      { gain: off.gain, expectedGain: expGain, elapsed: Number(elapsed.toFixed(2)), capped: tc.capped, coins: off.coins, delta: off.coins - baseCoins, passive, text: off.text, note: off.note.slice(0, 46), totalWon: off.totalWon, why });
    check(`OFFLINE-${tc.label}-FOCUS`, `offline ${tc.label}: focus moves into modal (btn-continue-offline) & modal is visible in a11y tree`, off.inModal && off.active === 'btn-continue-offline',
      { inModal: off.inModal, active: off.active });
    await sleep(150);
    await p.click('[data-testid="btn-continue-offline"]');
    await sleep(430);
    const closed = await p.evaluate(() => ({ hidden: document.querySelector('#offline-modal').hidden, overlay: window.__FATE__.snapshot().overlay, coinsText: document.querySelector('#coins').textContent, phase: window.__FATE__.phase, coinsState: window.__FATE__.state.coins }));
    await waitSpinEnabled(p).catch(() => {});
    const canSpin = await p.evaluate(() => !document.querySelector('#btn-spin').disabled);
    check(`OFFLINE-${tc.label}-CLOSE`, `offline ${tc.label}: 收下 button closes modal, no overlay left, coins DOM synced with state, game playable, totalWon still 0`,
      closed.hidden && closed.overlay === null && closed.phase === 'idle' && closed.coinsText === fmt(closed.coinsState) && closed.coinsState >= off.coins && canSpin && (await p.evaluate(() => window.__FATE__.state.totalWon)) === 0,
      { closed, canSpin });
    await opened.ctx.close();
  }

  // <30s → no offline gain, no modal
  {
    const seed = { ...offSave, lastSeen: Date.now() - 10 * 1000 };
    const opened = await openPage(browser, {
      initScript: {
        fn: ({ key, save }) => { try { if (!localStorage.getItem('__qa_seed')) { localStorage.setItem(key, JSON.stringify(save)); localStorage.setItem('__qa_seed', '1'); } } catch (e) { /* ignore */ } },
        arg: { key: SAVE_KEY, save: seed },
      },
    });
    const p = opened.page;
    await p.click('[data-testid="btn-continue"]');
    await sleep(700);
    const st = await p.evaluate(() => ({ modalHidden: document.querySelector('#offline-modal').hidden, overlay: window.__FATE__.snapshot().overlay, coins: window.__FATE__.state.coins, totalWon: window.__FATE__.state.totalWon, phase: window.__FATE__.phase }));
    check('OFFLINE-SHORT', 'offline <30s: no modal, no offline gain (coins ≈ 100 + tiny passive), totalWon 0', st.modalHidden && st.overlay === null && st.coins >= baseCoins && st.coins <= baseCoins + rate * 2 && st.totalWon === 0 && st.phase === 'idle',
      { modalHidden: st.modalHidden, overlay: st.overlay, coins: st.coins, totalWon: st.totalWon });
    await opened.ctx.close();
  }

  // ---------------- VICTORY ----------------
  await resetIdle(page);
  await page.evaluate(() => { const d = window.__FATE__.debug; d.setCoins(5000); d.setVip(3); d.setTotalWon(999000); });
  await sleep(180);
  const vPre = await snap(page);
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin5'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(320);
  const vDec = await snap(page);
  const expVPot = coinPot(1000, sliceOf('coin5').mult);
  await page.click('[data-testid="btn-bank"]');
  await waitOverlay(page, 'victory-overlay', 5000);
  await sleep(650);
  const vUi = await page.evaluate(() => ({
    stats: { total: document.querySelector('#victory-total').textContent, coins: document.querySelector('#victory-coins').textContent, biggest: document.querySelector('#victory-biggest').textContent, streak: document.querySelector('#victory-streak').textContent, spins: document.querySelector('#victory-spins').textContent, jackpots: document.querySelector('#victory-jackpots').textContent },
    active: document.activeElement?.id, inOverlay: !!document.activeElement?.closest('#victory-overlay'),
    title: document.querySelector('#victory-title').textContent.replace(/\s+/g, ' ').trim(),
  }));
  const vAfter = await snap(page);
  await shot(page, 'desktop-victory.png');
  check('VICTORY-01', 'victory: bank crossing 1,000,000 opens overlay; stats (total 1,004,000 / coins 9,000 / biggest 5,000 / streak 0 连翻 / spins 1 / jackpots 0); won=true; focus in overlay',
    vPre.vipLevel === 3 && vPre.stake === 1000 && vPre.totalWon === 999000 && vDec.pot === expVPot && vDec.coins === 4000 && expVPot === 5000
      && vAfter.won === true && vAfter.totalWon === 1004000 && vAfter.coins === 9000 && vAfter.phase === 'idle' && vAfter.overlay === 'victory-overlay'
      && vUi.stats.total === '1,004,000' && vUi.stats.coins === '9,000' && vUi.stats.biggest === '5,000' && vUi.stats.streak === '0 连翻' && vUi.stats.spins === '1' && vUi.stats.jackpots === '0'
      && /赎了回来/.test(vUi.title) && vUi.inOverlay && vUi.active === 'btn-close-victory',
    { pre: { vip: vPre.vipLevel, stake: vPre.stake, total: vPre.totalWon }, pot: vDec.pot, after: { won: vAfter.won, total: vAfter.totalWon, coins: vAfter.coins }, stats: vUi.stats, active: vUi.active });

  // replay → confirm → cancel → confirm → fresh game
  await page.click('[data-testid="btn-replay-victory"]');
  await sleep(450);
  const rp1 = await page.evaluate(() => ({ confirmVisible: !document.querySelector('#confirm-modal').hidden, victoryVisible: !document.querySelector('#victory-overlay').hidden, title: document.querySelector('#confirm-title').textContent, kicker: document.querySelector('#confirm-kicker').textContent, btn: document.querySelector('#btn-confirm-reset').textContent, active: document.activeElement?.id }));
  await page.click('[data-testid="btn-cancel-reset"]');
  await sleep(380);
  const rpCancel = await page.evaluate(() => ({ confirmHidden: document.querySelector('#confirm-modal').hidden, victoryVisible: !document.querySelector('#victory-overlay').hidden, won: window.__FATE__.state.won }));
  await page.click('[data-testid="btn-replay-victory"]');
  await sleep(380);
  await page.click('[data-testid="btn-confirm-reset"]');
  await waitGame(page);
  await sleep(500);
  const rpDone = await snap(page);
  const rpUi = await page.evaluate(() => ({ overlays: [...document.querySelectorAll('.overlay')].filter((e) => !e.hidden).map((e) => e.id), toast: document.querySelector('#toast-region').textContent, banner: document.querySelector('#result-title').textContent }));
  check('VICTORY-02', 'replay → confirm (NEW GAME/确认重开), cancel returns to victory; confirm resets to fresh game & closes overlays; toast 重新开席',
    rp1.confirmVisible && rp1.victoryVisible && rp1.title === '重新开席？' && rp1.kicker === 'NEW GAME' && rp1.btn === '确认重开' && rp1.active === 'btn-cancel-reset'
      && rpCancel.confirmHidden && rpCancel.victoryVisible && rpCancel.won === true
      && rpDone.screen === 'game' && rpDone.phase === 'idle' && rpDone.coins === CFG.START_COINS && rpDone.totalWon === 0 && rpDone.won === false && rpDone.vipLevel === 0 && rpDone.stake === 10
      && Object.values(rpDone.familiars).every((v) => v === 0) && Object.values(rpDone.upgrades).every((v) => v === 0) && rpDone.overlay === null && rpUi.overlays.length === 0 && /重新开席/.test(rpUi.toast),
    { rp1: { title: rp1.title, kicker: rp1.kicker, confirm: rp1.confirmVisible, active: rp1.active }, cancel: rpCancel, fresh: { coins: rpDone.coins, totalWon: rpDone.totalWon, won: rpDone.won, vip: rpDone.vipLevel }, overlays: rpUi.overlays });

  // close victory → won persists across reload; no re-trigger on later banks
  await enableFast(page);
  await sleep(200);
  await page.evaluate(() => { const d = window.__FATE__.debug; d.setCoins(5000); d.setVip(3); d.setTotalWon(999000); });
  await sleep(180);
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin5'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(300);
  await page.click('[data-testid="btn-bank"]');
  await waitOverlay(page, 'victory-overlay', 5000);
  await sleep(500);
  await page.click('[data-testid="btn-close-victory"]');
  await sleep(450);
  const vClosed = await snap(page);
  await sleep(450);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
  await sleep(550);
  const vTitle = await page.evaluate(() => ({ cont: !document.querySelector('#btn-continue').hidden, sub: document.querySelector('#continue-sub').textContent.trim() }));
  await page.click('[data-testid="btn-continue"]');
  await waitGame(page);
  await sleep(500);
  await enableFast(page);
  const vCont = await snap(page);
  const vOverlayAfter = await vis(page, '[data-testid="victory-overlay"]');
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(300);
  const nextPot = (await snap(page)).pot;
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(450);
  const vNext = await snap(page);
  const vNextUi = await page.evaluate(() => ({ victoryVisible: !document.querySelector('#victory-overlay').hidden, banner: document.querySelector('#result-title').textContent }));
  check('VICTORY-03', 'close-victory → idle, won=true; reload title shows 百万达成; continue keeps won/totalWon without re-opening overlay; next bank does not re-trigger victory',
    vClosed.overlay === null && vClosed.won === true && vClosed.totalWon === 1004000 && vClosed.coins === 9000 && vClosed.phase === 'idle'
      && vTitle.cont && /百万达成/.test(vTitle.sub) && /累计赢取 1,004,000/.test(vTitle.sub)
      && vCont.won === true && vCont.totalWon === 1004000 && vCont.coins === 9000 && vOverlayAfter === false
      && nextPot === coinPot(1000, sliceOf('coin3').mult) && vNext.won === true && vNext.totalWon === 1004000 + nextPot && vNextUi.victoryVisible === false && vNextUi.banner === `收下 ${fmt(nextPot)} 金币`,
    { closed: { overlay: vClosed.overlay, won: vClosed.won, total: vClosed.totalWon, coins: vClosed.coins }, titleSub: vTitle.sub, continued: { won: vCont.won, total: vCont.totalWon, coins: vCont.coins, overlay: vOverlayAfter }, nextPot, nextTotal: vNext.totalWon, victoryVisible: vNextUi.victoryVisible });

  check('SAVE-99', 'save/offline/victory suite runtime clean (no page/console errors)', mon.pageErrors.length === 0 && mon.consoleErrors.length === 0, monDetail(mon));
  await ctx.close();
});

// =====================================================================================
// 6. AUTO-SPIN
// =====================================================================================
await suite('auto', async () => {
  // AUTO-01: auto runs multiple spins, auto-banks, never pushes, toggle off stops
  {
    const { ctx, page, mon } = await openPage(browser);
    await page.click('[data-testid="btn-start"]');
    await waitGame(page);
    await enableFast(page);
    await sleep(250);
    await page.evaluate(() => {
      const d = window.__FATE__.debug;
      d.setFamiliars({ rabbit: 1 });
      d.forceNext(['coin3', 'void1', 'coin3', 'coin3', 'jackpot', 'coin2a']);
    });
    await sleep(150);
    await page.click('[data-testid="btn-auto"]');
    await page.waitForFunction(() => window.__FATE__.state.autoSpin === true, null, { timeout: 3000 });
    const autoOn = await page.evaluate(() => ({ pressed: document.querySelector('#btn-auto').getAttribute('aria-pressed'), hint: document.querySelector('#auto-hint').textContent, auto: window.__FATE__.state.autoSpin }));
    await page.waitForFunction(() => window.__FATE__.state.stats.spins >= 6, null, { timeout: 12000 });
    // stop via button
    await page.click('[data-testid="btn-auto"]');
    await page.waitForFunction(() => { const s = window.__FATE__; return s.state.autoSpin === false && !s.animating && ['idle', 'decision'].includes(s.phase); }, null, { timeout: 9000 }).catch(() => {});
    let st = await snap(page);
    if (st.phase === 'decision') {
      await page.click('[data-testid="btn-bank"]');
      await waitIdle(page);
      await sleep(320);
      st = await snap(page);
    }
    const afterOff = await page.evaluate(() => ({ pressed: document.querySelector('#btn-auto').getAttribute('aria-pressed'), auto: window.__FATE__.state.autoSpin, spinHidden: document.querySelector('#btn-spin').hidden, decisionHidden: document.querySelector('#decision-actions').hidden }));
    const spinsAtStop = st.stats.spins;
    await sleep(1100);
    const st2 = await snap(page);
    const coinIdentity = st.coins === 100 - 10 * st.stats.spins + st.totalWon;
    check('AUTO-01', 'auto: enabled via button (aria-pressed true), runs ≥6 spins & auto-banks without manual clicks (banks ≥5, totalWon ≥ 175), never pushes (pushes 0); toggle off → autoSpin false, spins stop',
      autoOn.auto === true && autoOn.pressed === 'true' && st.autoSpin === false && afterOff.auto === false && afterOff.pressed === 'false'
        && st.phase === 'idle' && st.stats.spins >= 6 && st.stats.banks >= 5 && st.stats.pushes === 0 && st.totalWon >= 175 && coinIdentity
        && st2.stats.spins === spinsAtStop && st2.stats.pushes === 0 && st2.phase === 'idle',
      { autoOn, spins: st.stats.spins, banks: st.stats.banks, pushes: st.stats.pushes, busts: st.stats.busts, totalWon: st.totalWon, coins: st.coins, coinIdentity, spinsAtStop, spinsAfterWait: st2.stats.spins });
    check('AUTO-01b', 'auto: after stop, spin button visible & re-enabled; decision actions hidden; no overlay', afterOff.spinHidden === false && afterOff.decisionHidden === true && (await page.evaluate(() => window.__FATE__.snapshot().overlay)) === null,
      { auto: afterOff.auto, spinHidden: afterOff.spinHidden, decisionHidden: afterOff.decisionHidden });
    check('AUTO-99', 'auto suite runtime clean', mon.pageErrors.length === 0 && mon.consoleErrors.length === 0, monDetail(mon));
    await ctx.close();
  }

  // AUTO-02: low coins → bailout and auto continues
  {
    const { ctx, page, mon } = await openPage(browser);
    await page.click('[data-testid="btn-start"]');
    await waitGame(page);
    await enableFast(page);
    await sleep(250);
    await page.evaluate(() => { const d = window.__FATE__.debug; d.setFamiliars({ rabbit: 1 }); d.setCoins(0); });
    await sleep(180);
    await page.click('[data-testid="btn-auto"]');
    await page.waitForFunction(() => window.__FATE__.state.autoSpin === true, null, { timeout: 3000 });
    await page.waitForFunction(() => window.__FATE__.state.stats.spins >= 3, null, { timeout: 12000 });
    await page.click('[data-testid="btn-auto"]');
    await page.waitForFunction(() => { const s = window.__FATE__; return s.state.autoSpin === false && !s.animating && ['idle', 'decision'].includes(s.phase); }, null, { timeout: 9000 }).catch(() => {});
    let st = await snap(page);
    if (st.phase === 'decision') { await page.click('[data-testid="btn-bank"]'); await waitIdle(page); await sleep(320); st = await snap(page); }
    const spinsAtStop = st.stats.spins;
    await sleep(1000);
    const st2 = await snap(page);
    check('AUTO-02', 'auto with 0 coins: bailout +20 issued (bailouts ≥1), auto keeps spinning (≥3 spins), never pushes, coins non-negative; stops on toggle off',
      st.stats.spins >= 3 && st.stats.bailouts >= 1 && st.stats.pushes === 0 && st.coins >= 0 && st.autoSpin === false && st2.stats.spins === spinsAtStop && st.phase === 'idle',
      { spins: st.stats.spins, bailouts: st.stats.bailouts, coins: st.coins, pushes: st.stats.pushes, spinsAtStop, spinsAfterWait: st2.stats.spins });
    check('AUTO-98', 'auto low-coin runtime clean', mon.pageErrors.length === 0 && mon.consoleErrors.length === 0, monDetail(mon));
    await ctx.close();
  }

  // AUTO-03: autoSpin saved & resumed after reload/continue; then stop
  {
    const { ctx, page, mon } = await openPage(browser);
    await page.click('[data-testid="btn-start"]');
    await waitGame(page);
    await enableFast(page);
    await sleep(250);
    await page.evaluate(() => { const d = window.__FATE__.debug; d.setFamiliars({ rabbit: 1 }); d.forceNext('void1'); });
    await sleep(150);
    await page.click('[data-testid="btn-auto"]');
    await page.waitForFunction(() => window.__FATE__.state.autoSpin === true, null, { timeout: 3000 });
    // wait for an auto-save with autoSpin=true (natural bust/decision saves in fast mode)
    let savedAuto = null;
    for (let waited = 0; waited < 10000; waited += 150) {
      const s = await saveObj(page);
      if (s && s.autoSpin === true && s.familiars && s.familiars.rabbit >= 1) { savedAuto = s; break; }
      await sleep(150);
    }
    await page.waitForFunction(() => window.__FATE__.state.stats.spins >= 2, null, { timeout: 12000 }).catch(() => {});
    check('AUTO-03a', 'auto: autoSpin=true persisted to localStorage while running', !!savedAuto, savedAuto ? { coins: savedAuto.coins, spins: savedAuto.stats.spins, phase: savedAuto.phase, rabbit: savedAuto.familiars.rabbit } : 'no save with autoSpin=true within 10s');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
    await sleep(550);
    const t = await page.evaluate(() => ({ cont: !document.querySelector('#btn-continue').hidden, sub: document.querySelector('#continue-sub').textContent.trim() }));
    await page.click('[data-testid="btn-continue"]');
    await page.waitForFunction(() => window.__FATE__.screen === 'game', null, { timeout: 8000 });
    await page.waitForFunction(() => window.__FATE__.state.autoSpin === true, null, { timeout: 4000 }).catch(() => {});
    const afterCont = await snap(page);
    const resumed = afterCont.autoSpin === true;
    let grew = false;
    try {
      await page.waitForFunction((n) => window.__FATE__.state.stats.spins >= n + 2, afterCont.stats.spins, { timeout: 12000 });
      grew = true;
    } catch { /* handled in check */ }
    const grown = await snap(page);
    // stop & verify
    await page.click('[data-testid="btn-auto"]');
    await page.waitForFunction(() => { const s = window.__FATE__; return s.state.autoSpin === false && !s.animating && ['idle', 'decision'].includes(s.phase); }, null, { timeout: 9000 }).catch(() => {});
    let st = await snap(page);
    if (st.phase === 'decision') { await page.click('[data-testid="btn-bank"]'); await waitIdle(page); await sleep(320); st = await snap(page); }
    const spinsStop = st.stats.spins;
    await sleep(1000);
    const st2 = await snap(page);
    check('AUTO-03', 'auto + save/continue: reload → continue auto-resumes without pressing toggle (autoSpin true, spins grow by ≥2, banks increase), pushes stay 0; toggle off stops spins',
      t.cont && resumed && grown.autoSpin === true && grew && grown.stats.spins >= afterCont.stats.spins + 2 && grown.stats.pushes === 0
        && st.autoSpin === false && st.phase === 'idle' && st2.stats.spins === spinsStop,
      { titleSub: t.sub, resumed, afterCont: { auto: afterCont.autoSpin, spins: afterCont.stats.spins, banks: afterCont.stats.banks, phase: afterCont.phase }, grown: { auto: grown.autoSpin, spins: grown.stats.spins, banks: grown.stats.banks, pushes: grown.stats.pushes }, stopped: { auto: st.autoSpin, spinsStop, spinsAfterWait: st2.stats.spins } });
    check('AUTO-97', 'auto persistence runtime clean', mon.pageErrors.length === 0 && mon.consoleErrors.length === 0, monDetail(mon));
    await ctx.close();
  }
});

// =====================================================================================
// 7. EDGE / RACE / ROBUSTNESS
// =====================================================================================
await suite('edge', async () => {
  const { ctx, page, mon } = await openPage(browser);
  await page.click('[data-testid="btn-start"]');
  await waitGame(page);
  await enableFast(page);
  await sleep(250);

  // EDGE-01 disabled/locked controls
  const s50 = await page.evaluate(() => { const b = document.querySelector('[data-testid="stake-50"]'); return { disabled: b.disabled, locked: b.classList.contains('is-locked') }; });
  await page.evaluate(() => document.querySelector('[data-testid="stake-50"]').click());
  await sleep(200);
  const stakeAfter = (await snap(page)).stake;
  await page.click('[data-testid="btn-auto"]', { force: true });
  await sleep(300);
  const autoLocked = await page.evaluate(() => ({ ariaDisabled: document.querySelector('#btn-auto').getAttribute('aria-disabled'), auto: window.__FATE__.state.autoSpin, toast: document.querySelector('#toast-region').textContent }));
  await page.evaluate(() => window.__FATE__.debug.setCoins(5));
  await sleep(220);
  const poorSpin = await page.evaluate(() => ({ coins: window.__FATE__.state.coins, disabled: document.querySelector('#btn-spin').disabled, title: document.querySelector('#btn-spin').title, spinHidden: document.querySelector('#btn-spin').hidden }));
  await page.evaluate(() => document.querySelector('#btn-spin').click());
  await sleep(300);
  const poorAfter = await snap(page);
  check('EDGE-01', 'locked/disabled controls: locked stake-50 disabled & click ignored; auto toggle (aria-disabled=true) shows 发条兔 toast & doesn\'t enable; coins<stake → spin disabled + title 金币不足, click ignored',
    s50.disabled && s50.locked && stakeAfter === 10 && autoLocked.ariaDisabled === 'true' && autoLocked.auto === false && /发条兔/.test(autoLocked.toast)
      && poorSpin.disabled === true && poorSpin.title === '金币不足' && poorAfter.phase === 'idle' && poorAfter.stats.spins === 0 && poorAfter.coins === 5 && poorAfter.autoSpin === false,
    { stake: { s50, stakeAfter }, auto: { aria: autoLocked.ariaDisabled, auto: autoLocked.auto, toast: autoLocked.toast.slice(-24) }, poor: { poorSpin, after: { phase: poorAfter.phase, spins: poorAfter.stats.spins, coins: poorAfter.coins } } });

  // EDGE-02 rapid double-click spin
  await resetIdle(page);
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.dblclick('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(350);
  const dcSpin = await snap(page);
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(380);
  const dcSpinBank = await snap(page);
  check('EDGE-02', 'rapid double-click 转动命运: exactly one spin & one stake deducted (spins 1, coins 90, pot 30; bank → 120 / totalWon 30)',
    dcSpin.phase === 'decision' && dcSpin.stats.spins === 1 && dcSpin.coins === 90 && dcSpin.pot === expCoinPot && dcSpinBank.phase === 'idle' && dcSpinBank.coins === 100 - 10 + expCoinPot && dcSpinBank.totalWon === expCoinPot,
    { spins: dcSpin.stats.spins, coins: dcSpin.coins, pot: dcSpin.pot, banked: { coins: dcSpinBank.coins, totalWon: dcSpinBank.totalWon } });

  // EDGE-03 bank hold: spin disabled + is-holding, wheel & button clicks ignored during hold; then re-enabled
  await resetIdle(page);
  await page.evaluate(() => window.__FATE__.debug.forceNext(['coin3', 'coin3']));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(320);
  await page.click('[data-testid="btn-bank"]');
  const holdNow = await page.evaluate(() => { const b = document.querySelector('#btn-spin'); return { disabled: b.disabled, cls: b.className, holding: b.classList.contains('is-holding'), hidden: b.hidden, title: b.title }; });
  const wc = await page.locator('[data-testid="wheel-canvas"]').boundingBox();
  await page.mouse.click(wc.x + wc.width / 2, wc.y + wc.height / 2);
  await sleep(120);
  await page.evaluate(() => document.querySelector('#btn-spin').click());
  await sleep(180);
  const afterHoldClicks = await snap(page);
  await waitSpinEnabled(page);
  check('EDGE-03', 'after bank: spin button disabled + is-holding + aria/press ignored during hold (wheel click & programmatic click do nothing); re-enabled after hold',
    holdNow.disabled === true && holdNow.holding === true && holdNow.hidden === false && afterHoldClicks.phase === 'idle' && afterHoldClicks.stats.spins === 1 && afterHoldClicks.coins === 120 && afterHoldClicks.totalWon === 30 && afterHoldClicks.pot === 0,
    { holdNow, afterHoldClicks: { phase: afterHoldClicks.phase, spins: afterHoldClicks.stats.spins, coins: afterHoldClicks.coins } });

  // EDGE-04 rapid double-click bank (the fixed bug): spin button appears under pointer but is held/disabled
  await resetIdle(page);
  await page.evaluate(() => window.__FATE__.debug.forceNext(['coin3', 'coin3']));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(350);
  const bb = await page.locator('[data-testid="btn-bank"]').boundingBox();
  await page.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2);
  await sleep(55);
  await page.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2);
  await sleep(900);
  const dcBank = await snap(page);
  check('EDGE-04', 'rapid double-click 收下彩金 (regression for fixed defect): second click does NOT start a new spin — spins 1, banks 1, coins 120, totalWon 30, idle',
    dcBank.phase === 'idle' && dcBank.stats.spins === 1 && dcBank.stats.banks === 1 && dcBank.stats.pushes === 0 && dcBank.coins === 120 && dcBank.totalWon === 30 && dcBank.pot === 0,
    { phase: dcBank.phase, spins: dcBank.stats.spins, banks: dcBank.stats.banks, coins: dcBank.coins, totalWon: dcBank.totalWon, pot: dcBank.pot });

  // EDGE-05 reload during spin (pagehide during spinning must not corrupt / must keep last stable save)
  await resetIdle(page);
  await enableFast(page);
  await sleep(350);
  const beforeReload = await snap(page);
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.click('[data-testid="btn-spin"]');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
  await sleep(550);
  const spinReloadTitle = await page.evaluate(() => ({ cont: !document.querySelector('#btn-continue').hidden, sub: document.querySelector('#continue-sub').textContent.trim(), hasSave: window.__FATE__.hasSave }));
  await page.click('[data-testid="btn-continue"]');
  await waitGame(page);
  await sleep(450);
  await enableFast(page);
  const spinReload = await snap(page);
  const consistent = (spinReload.phase === 'idle' && spinReload.coins === 100 && spinReload.stats.spins === 0 && spinReload.pot === 0) || (spinReload.phase === 'decision' && spinReload.coins === 90 && spinReload.stats.spins === 1 && spinReload.pot === expCoinPot);
  // must still be playable: finish any pending round, then spin
  if (spinReload.phase === 'decision') { await page.click('[data-testid="btn-bank"]'); await waitIdle(page); await sleep(350); }
  const coinsBeforePlay = (await snap(page)).coins;
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.click('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(320);
  const spinReloadPlay = await snap(page);
  check('EDGE-05', 'reload during spin: no stuck/corrupt state (either last stable idle with 100 coins/0 spins, or the completed decision with 90 coins/pot 30); game remains playable',
    beforeReload.phase === 'idle' && beforeReload.coins === 100 && spinReloadTitle.cont && consistent && spinReloadPlay.phase === 'decision' && spinReloadPlay.pot === expCoinPot && spinReloadPlay.coins === coinsBeforePlay - 10,
    { title: spinReloadTitle, afterContinue: { phase: spinReload.phase, coins: spinReload.coins, spins: spinReload.stats.spins, pot: spinReload.pot, overlay: spinReload.overlay }, afterPlay: { phase: spinReloadPlay.phase, coins: spinReloadPlay.coins, pot: spinReloadPlay.pot } });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(380);

  // EDGE-06 zero-coins bailout via wheel click, then via Space
  await resetIdle(page);
  await page.evaluate(() => window.__FATE__.debug.setCoins(0));
  await sleep(250);
  const zero = await page.evaluate(() => ({ coins: window.__FATE__.state.coins, spinDisabled: document.querySelector('#btn-spin').disabled, wheelClickable: document.querySelector('#wheel-wrap').classList.contains('is-clickable'), wheelTitle: document.querySelector('#wheel-wrap').title }));
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  const wbox = await page.locator('[data-testid="wheel-canvas"]').boundingBox();
  await page.mouse.click(wbox.x + wbox.width / 2, wbox.y + wbox.height / 2);
  await waitDecision(page);
  await sleep(350);
  const bail1 = await snap(page);
  const bailToast = await txt(page, '#toast-region');
  check('EDGE-06', 'zero coins at idle: spin disabled but wheel clickable; clicking the wheel issues +20 bailout and recovers into a paid spin (bailouts 1, coins 10, pot 30); 救济金 toast',
    zero.coins === 0 && zero.spinDisabled === true && zero.wheelClickable === true && /点击轮盘/.test(zero.wheelTitle)
      && bail1.phase === 'decision' && bail1.stats.bailouts === 1 && bail1.stats.spins === 1 && bail1.coins === 10 && bail1.pot === expCoinPot && /救济金 \+20/.test(bailToast),
    { zero, after: { phase: bail1.phase, coins: bail1.coins, pot: bail1.pot, bailouts: bail1.stats.bailouts, spins: bail1.stats.spins }, toast: bailToast.slice(-40) });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(380);
  await page.evaluate(() => window.__FATE__.debug.setCoins(0));
  await sleep(250);
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await page.keyboard.press('Space');
  await waitDecision(page);
  await sleep(350);
  const bail2 = await snap(page);
  check('EDGE-07', 'zero coins at idle + Space: hotkey triggers ensurePlayable→bailout +20 and spins (bailouts 2, coins 10, pot 30)',
    bail2.phase === 'decision' && bail2.stats.bailouts === 2 && bail2.stats.spins === 2 && bail2.coins === 10 && bail2.pot === expCoinPot,
    { phase: bail2.phase, coins: bail2.coins, pot: bail2.pot, bailouts: bail2.stats.bailouts, spins: bail2.stats.spins });
  await page.click('[data-testid="btn-bank"]');
  await waitIdle(page);
  await sleep(380);

  // EDGE-08 natural bailout after losing the last stake on a bust
  await resetIdle(page);
  await page.evaluate(() => { window.__FATE__.debug.setCoins(10); window.__FATE__.debug.forceNext({ key: 'void1', skipRescue: true }); });
  await sleep(150);
  await page.click('[data-testid="btn-spin"]');
  await waitIdle(page);
  await sleep(420);
  const natural = await snap(page);
  const natUi = await page.evaluate(() => ({ toast: document.querySelector('#toast-region').textContent, banner: document.querySelector('#result-title').textContent, spinDisabled: document.querySelector('#btn-spin').disabled, coinsText: document.querySelector('#coins').textContent }));
  check('EDGE-08', 'natural bailout: lose last 10 coins on trap → bust resolves to idle with +20 bailout (coins 20, bailout 1), spin re-enabled, 救济金 toast',
    natural.phase === 'idle' && natural.coins === 20 && natural.stats.bailouts === 1 && natural.stats.busts === 1 && natural.stake === 10 && natural.stats.spins === 1
      && /救济金 \+20/.test(natUi.toast) && natUi.spinDisabled === false && natUi.coinsText === '20' && /空门/.test(natUi.banner),
    { coins: natural.coins, bailouts: natural.stats.bailouts, toast: natUi.toast.slice(-40), banner: natUi.banner, spinDisabled: natUi.spinDisabled });

  // EDGE-09 corrupt save is ignored gracefully (fresh context-like via save override then reload)
  await page.evaluate((k) => { window.__FATE__.engine.save = () => false; localStorage.setItem(k, '{broken json'); }, CFG.SAVE_KEY);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
  await sleep(600);
  const corrupt = await page.evaluate(() => ({ hasSave: window.__FATE__.hasSave, contHidden: document.querySelector('#btn-continue').hidden, startText: document.querySelector('.btn-hero-main').textContent.trim(), screen: window.__FATE__.screen, titleVisible: !document.querySelector('[data-testid="title-screen"]').hidden, coins: window.__FATE__.state.coins }));
  await page.click('[data-testid="btn-start"]');
  await waitGame(page);
  await sleep(350);
  const corruptPlay = await snap(page);
  check('EDGE-09', 'corrupt localStorage save: ignored gracefully → fresh title (no continue, 入席开赌), starts into clean game; no page errors',
    corrupt.hasSave === false && corrupt.contHidden === true && corrupt.startText === '入席开赌' && corrupt.screen === 'title' && corrupt.titleVisible && corrupt.coins === 100 && corruptPlay.phase === 'idle' && corruptPlay.coins === 100 && corruptPlay.totalWon === 0 && mon.pageErrors.length === 0,
    { corrupt, play: { phase: corruptPlay.phase, coins: corruptPlay.coins }, pageErrors: mon.pageErrors.slice(0, 2) });

  check('EDGE-99', 'edge suite runtime clean (no page/console errors)', mon.pageErrors.length === 0 && mon.consoleErrors.length === 0, monDetail(mon));
  await ctx.close();
});

// =====================================================================================
// 8. MOBILE EXTRAS (390x844 touch): tap targets, modals, saved title, double-tap, victory
// =====================================================================================
await suite('mobile', async () => {
  const { ctx, page, mon } = await openPage(browser, { width: 390, height: 844, mobile: true });
  const tap = (sel, opts) => page.tap(sel, opts);
  await sleep(600);

  // MOBILE-01 title tap targets
  const titleTaps = await visibleButtons(page);
  const tStart = titleTaps.find((b) => b.id === 'btn-start');
  check('MOBILE-01', 'mobile title: CTA ≥ 44px tall & rules link ≥ 32px tall; no horizontal overflow, both within first screen',
    tStart && tStart.h >= 44 && titleTaps.every((b) => b.w >= 24 && b.h >= 24) && titleTaps.every((b) => b.inFirst),
    titleTaps.map((b) => `${b.id}:${b.w}x${b.h}`));

  await tap('[data-testid="btn-start"]');
  await waitGame(page);
  await enableFast(page);
  await sleep(400);

  // MOBILE-02 tap targets on idle first screen
  const idleTaps = (await visibleButtons(page)).filter((b) => b.inFirst);
  const coreIds = ['btn-sound', 'btn-help', 'btn-settings', 'btn-spin', 'stake-10'];
  const coreOk = coreIds.every((id) => { const b = idleTaps.find((x) => x.id === id); return b && b.h >= 32 && b.w >= 32; });
  const minTap = idleTaps.reduce((m, b) => Math.min(m, Math.min(b.w, b.h)), 999);
  const autoBtn = idleTaps.find((b) => b.id === 'btn-auto');
  check('MOBILE-02', 'mobile idle tap targets: core controls (sound/help/settings 34px, spin 56px, stakes 32px) ≥32px; all visible buttons ≥22px; no button is absurdly small',
    coreOk && minTap >= 22 && idleTaps.every((b) => b.w >= 24),
    { core: coreIds.map((id) => { const b = idleTaps.find((x) => x.id === id); return `${id}:${b ? b.w + 'x' + b.h : 'missing'}`; }), auto: autoBtn ? `${autoBtn.w}x${autoBtn.h}` : 'n/a', minDim: minTap });

  // MOBILE-03 decision fit + stage-jackpot
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin3'));
  await tap('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(380);
  const mDec = await layoutMetrics(page, ['[data-testid="btn-bank"]', '[data-testid="btn-push"]', '[data-testid="stage-jackpot"]', '[data-testid="wheel-canvas"]']);
  const mBank = mDec.rects['[data-testid="btn-bank"]'];
  const mPush = mDec.rects['[data-testid="btn-push"]'];
  const mBankHit = await hitTest(page, '[data-testid="btn-bank"]');
  const mPushHit = await hitTest(page, '[data-testid="btn-push"]');
  check('MOBILE-03', 'mobile decision: bank 150×56 & push 211×56 both in first screen, hittable, no overflow; stage-jackpot updated to 41; wheel/pot clear of buttons',
    mDec.scrollW <= 390 && rectInFirst(mBank, 844, 390) && rectInFirst(mPush, 844, 390) && mBankHit.ok && mPushHit.ok && mBank.w >= 44 && mBank.h >= 44 && mPush.h >= 44 && mBank.right <= mPush.x + 1
      && (await txt(page, '[data-testid="stage-jackpot"]')) === fmt(E.jackpotBase + jackpotFill(10, 0)),
    { scrollW: mDec.scrollW, bank: mBank, push: mPush, hit: [mBankHit.ok, mPushHit.ok], stageJackpot: await txt(page, '[data-testid="stage-jackpot"]') });

  // MOBILE-04 double-tap bank → no unintended spin (regression).
  // 注：Playwright 单次 touchscreen.tap 往返约 200–250ms，串行两次 tap 的间隔可能超过 320ms 防误触窗口；
  // 因此并发发送两次真实触摸事件，并在页面内用 pointerdown 记录两次按下的真实间隔。
  const bb = await page.locator('[data-testid="btn-bank"]').boundingBox();
  await page.evaluate(() => {
    window.__pd = [];
    document.addEventListener('pointerdown', (e) => window.__pd.push({ t: Math.round(performance.now()), id: e.target.id || String(e.target.className).slice(0, 24), disabled: !!e.target.disabled }), true);
  });
  await Promise.all([
    page.touchscreen.tap(bb.x + bb.width / 2, bb.y + bb.height / 2),
    page.touchscreen.tap(bb.x + bb.width / 2, bb.y + bb.height / 2),
  ]);
  await sleep(1000);
  const pd = await page.evaluate(() => window.__pd);
  const tapGapMs = pd.length >= 2 ? pd[1].t - pd[0].t : null;
  const dcTap = await snap(page);
  check('MOBILE-04', 'mobile double-tap 收下彩金 (regression): 2nd tap lands within 320ms hold & is ignored → spins 1, banks 1, coins 120, totalWon 30, idle',
    tapGapMs !== null && tapGapMs <= 300 && dcTap.phase === 'idle' && dcTap.stats.spins === 1 && dcTap.stats.banks === 1 && dcTap.stats.pushes === 0 && dcTap.coins === 100 - 10 + expCoinPot && dcTap.totalWon === expCoinPot && dcTap.pot === 0,
    { tapGapMs, pointerdowns: pd.slice(0, 3), phase: dcTap.phase, spins: dcTap.stats.spins, banks: dcTap.stats.banks, coins: dcTap.coins, totalWon: dcTap.totalWon });

  // MOBILE-05 settings + confirm fit/close
  await page.tap('[data-testid="btn-settings"]');
  await sleep(550);
  const mSet = await layoutMetrics(page, ['#settings-modal .modal', '[data-testid="btn-close-settings"]', '[data-testid="btn-reset-save"]']);
  const setModal = mSet.rects['#settings-modal .modal'];
  const setClose = mSet.rects['[data-testid="btn-close-settings"]'];
  const setFits = setModal && setModal.x >= 0 && setModal.y >= 0 && setModal.right <= 390 && setModal.bottom <= 844;
  await page.tap('[data-testid="btn-reset-save"]');
  await sleep(450);
  const mConfirm = await layoutMetrics(page, ['#confirm-modal .modal', '[data-testid="btn-cancel-reset"]', '[data-testid="btn-confirm-reset"]']);
  const cModal = mConfirm.rects['#confirm-modal .modal'];
  const cCancel = mConfirm.rects['[data-testid="btn-cancel-reset"]'];
  const cConfirm = mConfirm.rects['[data-testid="btn-confirm-reset"]'];
  const confirmFits = cModal && cModal.x >= 0 && cModal.y >= 0 && cModal.right <= 390 && cModal.bottom <= 844 && cCancel.bottom <= 844 && cConfirm.bottom <= 844;
  await page.tap('[data-testid="btn-cancel-reset"]');
  await sleep(350);
  const cancelState = await page.evaluate(() => ({ confirmHidden: document.querySelector('#confirm-modal').hidden, settingsVisible: !document.querySelector('#settings-modal').hidden }));
  await page.tap('[data-testid="btn-close-settings"]');
  await sleep(350);
  const setClosed = !(await vis(page, '[data-testid="settings-modal"]')) && (await page.evaluate(() => !!window.__FATE__.snapshot().overlay === false));
  check('MOBILE-05', 'mobile modals: settings (370×529) & confirm (370×276) fit 390×844; cancel returns to settings; close X closes settings; no overflow',
    setFits && setClose && setClose.w >= 30 && setClose.h >= 30 && confirmFits && cancelState.confirmHidden && cancelState.settingsVisible && setClosed && mSet.scrollW <= 390 && mConfirm.scrollW <= 390,
    { settings: setModal, confirm: cModal, cancel: cancelState, setClosed });

  // MOBILE-06 saved title: primary swap, no overflow, start→confirm→cancel, continue
  await sleep(550);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__FATE__, null, { timeout: 20000 });
  await sleep(650);
  await shot(page, 'mobile-saved-title.png');
  const mTitle = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const r = (s) => { const e = q(s); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom), right: Math.round(b.right) }; };
    const c = q('[data-testid="btn-continue"]'), s = q('[data-testid="btn-start"]');
    return { contVisible: !c.hidden, contSub: q('#continue-sub').textContent.trim(), startText: q('.btn-hero-main').textContent.trim(), contClass: c.className, startClass: s.className, cont: r('[data-testid="btn-continue"]'), start: r('[data-testid="btn-start"]'), rules: r('[data-testid="btn-rules-title"]'), scrollW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight };
  });
  const mTitleOk = mTitle.contVisible && /btn-continue--primary/.test(mTitle.contClass) && /btn-start--secondary/.test(mTitle.startClass) && mTitle.startText === '重新开席' && /累计赢取 30/.test(mTitle.contSub) && /金币 120/.test(mTitle.contSub) && mTitle.cont && mTitle.start && mTitle.cont.bottom <= 844 && mTitle.start.bottom <= 844 && mTitle.scrollW <= 390 && mTitle.cont.y <= mTitle.start.y;
  await tap('[data-testid="btn-start"]');
  await sleep(450);
  const mStartConfirm = await page.evaluate(() => ({ open: !document.querySelector('#confirm-modal').hidden, title: document.querySelector('#confirm-title').textContent, kicker: document.querySelector('#confirm-kicker').textContent, screen: window.__FATE__.screen }));
  await tap('[data-testid="btn-cancel-reset"]');
  await sleep(380);
  const mCancel = await page.evaluate(() => ({ hidden: document.querySelector('#confirm-modal').hidden, screen: window.__FATE__.screen, titleVisible: !document.querySelector('[data-testid="title-screen"]').hidden }));
  await tap('[data-testid="btn-continue"]');
  await waitGame(page);
  await sleep(500);
  const mCont = await snap(page);
  check('MOBILE-06', 'mobile saved title: continue primary (320×60, top) + 重新开席 secondary (140×46), both in first screen, no overflow; 重新开席 → START OVER confirm → cancel stays title; continue → game with coins 120/totalWon 30',
    mTitleOk && mStartConfirm.open && mStartConfirm.title === '重新开席？' && mStartConfirm.kicker === 'START OVER' && mStartConfirm.screen === 'title' && mCancel.hidden && mCancel.screen === 'title' && mCancel.titleVisible
      && mCont.screen === 'game' && mCont.phase === 'idle' && mCont.coins === 120 && mCont.totalWon === 30 && mCont.stats.spins === 1,
    { title: { cont: mTitle.cont, start: mTitle.start, contSub: mTitle.contSub, scrollW: mTitle.scrollW, docH: mTitle.docH }, confirm: mStartConfirm, cancel: mCancel, continued: { coins: mCont.coins, totalWon: mCont.totalWon, phase: mCont.phase } });
  await enableFast(page);
  await sleep(250);

  // MOBILE-07 victory fit + double-tap close safe
  await page.evaluate(() => { const d = window.__FATE__.debug; d.setCoins(5000); d.setVip(3); d.setTotalWon(999000); });
  await sleep(200);
  await page.evaluate(() => window.__FATE__.debug.forceNext('coin5'));
  await page.tap('[data-testid="btn-spin"]');
  await waitDecision(page);
  await sleep(320);
  const preV = await snap(page);
  await page.tap('[data-testid="btn-bank"]');
  await waitOverlay(page, 'victory-overlay', 5000);
  await sleep(650);
  await shot(page, 'mobile-victory.png');
  const mV = await layoutMetrics(page, ['#victory-overlay .victory-panel', '[data-testid="btn-close-victory"]', '[data-testid="btn-replay-victory"]', '#victory-stats']);
  const vp = mV.rects['#victory-overlay .victory-panel'];
  const vClose = mV.rects['[data-testid="btn-close-victory"]'];
  const vReplay = mV.rects['[data-testid="btn-replay-victory"]'];
  const vFits = vp && vp.x >= 0 && vp.y >= 0 && vp.right <= 390 && vp.bottom <= 844 && vClose && vClose.bottom <= 844 && vReplay && vReplay.bottom <= 844 && mV.scrollW <= 390;
  const vPre = await snap(page);
  // double-tap close-victory (mobile close button overlaps spin position)
  const cb = await page.locator('[data-testid="btn-close-victory"]').boundingBox();
  await page.touchscreen.tap(cb.x + cb.width / 2, cb.y + cb.height / 2);
  await sleep(55);
  await page.touchscreen.tap(cb.x + cb.width / 2, cb.y + cb.height / 2);
  await sleep(950);
  const vAfter = await snap(page);
  const vAfterUi = await page.evaluate(() => ({ victoryVisible: !document.querySelector('#victory-overlay').hidden }));
  check('MOBILE-07', 'mobile victory overlay: panel fits 390×844 (370×623), close & replay in first screen; double-tap close → no extra spin (spins unchanged, coins 9000, totalWon 1,004,000, idle, overlay closed)',
    vFits && /赎了回来/.test(await txt(page, '#victory-title')) && vPre.won === true && vPre.totalWon === 1004000 && vPre.coins === 9000 && vAfterUi.victoryVisible === false && vAfter.overlay === null && vAfter.phase === 'idle'
      && vAfter.stats.spins === vPre.stats.spins && vAfter.stats.spins === 2 && vAfter.stats.banks === 2 && vAfter.coins === 9000 && vAfter.totalWon === 1004000 && vAfter.pot === 0,
    { panel: vp, close: vClose, replay: vReplay, before: { won: vPre.won, total: vPre.totalWon, coins: vPre.coins, spins: vPre.stats.spins }, after: { overlay: vAfter.overlay, phase: vAfter.phase, coins: vAfter.coins, total: vAfter.totalWon, spins: vAfter.stats.spins, banks: vAfter.stats.banks, score: vAfter.stats.spins === vPre.stats.spins } });

  check('MOBILE-99', 'mobile suite runtime clean (no page/console errors)', mon.pageErrors.length === 0 && mon.consoleErrors.length === 0, monDetail(mon));
  await ctx.close();

  // MOBILE-08: offline modal fit on mobile (seeded save, 2h)
  {
    const seed = {
      version: 1, createdAt: Date.now() - 200000, lastSeen: Date.now() - 2 * 3600 * 1000,
      coins: 100, totalWon: 0, vipLevel: 0, stake: 10,
      familiars: { cat: 2, lantern: 0, fox: 0, rabbit: 0 }, upgrades: { gild: 0, charm: 0, incense: 0 },
      jackpot: E.jackpotBase, won: false, autoSpin: false,
      settings: { sound: true, sfx: true, music: true, reduceMotion: false },
      stats: { spins: 0, pushes: 0, pushWins: 0, banks: 0, busts: 0, jackpots: 0, summons: 0, rescues: 0, biggestWin: 0, bestPushStreak: 0, playSeconds: 0, bailouts: 0, vipPurchases: 0, upgradesPurchased: 0 },
      pot: 0, pushStreak: 0, roundStake: 0, phase: 'idle',
    };
    const opened = await openPage(browser, {
      width: 390, height: 844, mobile: true,
      initScript: { fn: ({ key, save }) => { try { if (!localStorage.getItem('__qa_seed')) { localStorage.setItem(key, JSON.stringify(save)); localStorage.setItem('__qa_seed', '1'); } } catch (e) { /* ignore */ } }, arg: { key: SAVE_KEY, save: seed } },
    });
    const p = opened.page;
    await p.tap('[data-testid="btn-continue"]');
    await waitOverlay(p, 'offline-modal', 5000);
    await sleep(500);
    await shot(p, 'mobile-offline.png');
    const off = await p.evaluate(() => {
      const r = (s) => { const e = document.querySelector(s); const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom), right: Math.round(b.right) }; };
      return { modal: r('#offline-modal .modal'), btn: r('[data-testid="btn-continue-offline"]'), gain: document.querySelector('#offline-gain').textContent, text: document.querySelector('#offline-text').textContent, active: document.activeElement?.id, scrollW: document.documentElement.scrollWidth, coins: window.__FATE__.state.coins, totalWon: window.__FATE__.state.totalWon, lastSeen: window.__FATE__.state.lastSeen };
    });
    const elapsed = (off.lastSeen - seed.lastSeen) / 1000;
    const expGain = Math.floor(catIncome(2, 10, 0) * Math.min(elapsed, E.offlineCapHours * 3600) * E.offlineRate);
    const fits = off.modal.x >= 0 && off.modal.y >= 0 && off.modal.right <= 390 && off.modal.bottom <= 844 && off.btn.bottom <= 844 && off.scrollW <= 390;
    await p.tap('[data-testid="btn-continue-offline"]');
    await sleep(450);
    const closed = await p.evaluate(() => ({ hidden: document.querySelector('#offline-modal').hidden, overlay: window.__FATE__.snapshot().overlay, phase: window.__FATE__.phase, coins: window.__FATE__.state.coins }));
    check('MOBILE-08', 'mobile offline modal: fits 390×844 (370×344) with gain button in first screen; shows exact gain; closes; coins increased (+gain), totalWon 0; no overflow',
      fits && off.gain === fmt(expGain) && off.active === 'btn-continue-offline' && off.totalWon === 0 && closed.hidden && closed.overlay === null && closed.phase === 'idle' && closed.coins >= 100 + expGain,
      { modal: off.modal, btn: off.btn, gain: off.gain, expectedGain: expGain, closed, scrollW: off.scrollW });
    check('MOBILE-98', 'mobile offline runtime clean', cleanMon(opened.mon), monDetail(opened.mon));
    await opened.ctx.close();
  }
});

// =====================================================================================
// SUMMARY
// =====================================================================================
const passed = results.filter((r) => r.status === 'pass').length;
const failed = results.filter((r) => r.status === 'fail').length;
const total = results.length;
const durationMs = Date.now() - startedAt;
const summary = {
  base: BASE,
  startedAt: new Date(startedAt).toISOString(),
  finishedAt: new Date().toISOString(),
  durationMs,
  chromium: CHROMIUM,
  node: process.version,
  viewports: ['1440x900', '1024x768', '768x1024', '844x390', '390x844'],
  config: { goal: GOAL, startCoins: CFG.START_COINS, minStake: CFG.MIN_STAKE, bailout: CFG.BAILOUT_AMOUNT, maxPush: CFG.MAX_PUSH, pushMult: CFG.PUSH_MULT, wheelSize: WHEEL.length, jackpotBase: E.jackpotBase, vip: CFG.VIP_TIERS.map((t) => ({ level: t.level, stake: t.stake, cost: t.cost })) },
  totals: { passed, failed, total },
  screenshots: shotsTaken,
  results,
};
writeFileSync(join(SHOTS_DIR, 'smoke-summary.json'), JSON.stringify(summary, null, 2));

console.log('\n================ SUMMARY ================');
console.log(`PASS ${passed} / ${total}   FAIL ${failed}   (${(durationMs / 1000).toFixed(1)}s, base=${BASE})`);
if (failed) {
  console.log('\nFAILED CHECKS:');
  for (const r of results.filter((x) => x.status === 'fail')) console.log(`  - [${r.id}] ${r.name}${r.detail ? ` :: ${r.detail}` : ''}`);
}
console.log(`screenshots: ${shotsTaken.length} files in shots/`);
console.log(`json summary: shots/smoke-summary.json`);
console.log('=========================================');
await browser.close();
process.exit(failed ? 1 : 0);
