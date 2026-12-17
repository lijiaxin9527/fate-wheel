#!/usr/bin/env node
// ============================================================================
// tools/audio-test.mjs — 《命运轮盘：百万召唤》音频自测（无头 Chromium + Playwright）
// ----------------------------------------------------------------------------
// 用法（项目根目录）：
//   node tools/audio-test.mjs            # 完整自测（约 3 分钟 / 186 s，含整段 40s 音乐循环采样）
//   node tools/audio-test.mjs --quick    # 快速自测（约 100 秒，跳过逐个音效峰值表与整圈循环）
//   CHROMIUM_PATH=/path/to/chromium node tools/audio-test.mjs
//
// 本脚本自带一个只读静态 HTTP 服务（不依赖 Vite / 不触发 HMR），用 Playwright 驱动
// Chromium（默认 /usr/bin/chromium）。验证内容：
//   0) Node 无 DOM 环境可导入、不创建 AudioContext、接口安全降级
//   1) 页面加载、初始状态、未解锁前完全不创建/播放任何音频
//   2) unlockAudio（--autoplay-policy=no-user-gesture-required 下无手势直接成功）
//   3) 契约接口健壮性：未知音效、空参、非法 opts 全部静默吞掉，绝不抛错
//   4) 全部 22 个音效逐一调用 + 带 pitch/volume/rate 调用；声部自动回收
//   5) 快速连发 / 叠播：tick×240、click×120、hover×80、全部音效×4 轮、大奖叠播；
//      检查峰值、并发上限与限幅（不削波）
//   6) 状态机：音乐启停、music/sfx/总开关、静音期间无输出、恢复；
//      AudioContext 被系统挂起(suspend)后的恢复
//   7) 输出电平表：逐个音效峰值（仅完整模式）
//   8) 背景音乐：完整循环采样（默认 41s，覆盖 40s 回环）、峰值/RMS、无静音断档、
//      回环处连续无爆音、声部数量受控、压缩器工作正常（仅完整模式做整圈断言）
//   9) 真实点击手势路径（不带 autoplay flag 的浏览器）：点击按钮解锁、播放、开关
//  10) 无 AudioContext 环境降级：加载不报错、ctxState='unavailable'、全部调用安全
//
// 退出码：全部通过 0；任一断言失败 1。
// ============================================================================

import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const SCRIPT_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)));
const ROOT = resolve(SCRIPT_DIR, '..');
const QUICK = process.argv.includes('--quick');
const CHROMIUM_EXE = process.env.CHROMIUM_PATH
  || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : chromium.executablePath());

const EXPECTED_SFX = [
  'start', 'click', 'deny', 'spin', 'tick', 'land-coin', 'land-summon', 'land-jackpot',
  'land-trap', 'push', 'bank', 'bust', 'summon', 'jackpot', 'buy', 'vip', 'milestone',
  'goal', 'bailout', 'auto-on', 'auto-off', 'hover',
];
// 与 Object.keys(...).sort() 对齐（字典序）
const STATE_KEYS = ['ctxState', 'enabled', 'music', 'musicPlaying', 'sfx', 'unlocked'];
const API_NAMES = ['unlockAudio', 'setAudioEnabled', 'setSfxEnabled', 'setMusicEnabled', 'startMusic', 'stopMusic', 'playSfx', 'getAudioState'];

const CHECKS = [];
let FAILED = 0;
const T0 = Date.now();

function check(name, cond, detail = '') {
  const ok = !!cond;
  if (!ok) FAILED += 1;
  CHECKS.push({ name, ok, detail: String(detail || '') });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? '  [' + detail + ']' : ''}`);
  return ok;
}
function section(title) {
  console.log(`\n── ${title} ──`);
}
function info(text) {
  console.log(`  · ${text}`);
}
function db(x, digits = 1) {
  if (!Number.isFinite(x) || x <= 1e-9) return '-120.0 dB';
  return (20 * Math.log10(x)).toFixed(digits) + ' dB';
}
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
const SAMPLE_RATE_INFO = [];

/* -------------------------------------------------------------------------- */
/* 静态服务器                                                                  */
/* -------------------------------------------------------------------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.md': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function startStaticServer() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
        let p = decodeURIComponent(url.pathname);
        if (p === '/') p = '/tools/audio-test.html';
        const file = normalize(join(ROOT, p));
        if (!file.startsWith(ROOT + sep) || !existsSync(file) || !statSync(file).isFile()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        createReadStream(file).pipe(res);
      } catch (_) {
        res.writeHead(500);
        res.end('error');
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise({ server, port: addr.port, base: `http://127.0.0.1:${addr.port}` });
    });
  });
}

/* -------------------------------------------------------------------------- */
/* 浏览器工具                                                                  */
/* -------------------------------------------------------------------------- */
async function launchBrowser(extraArgs = []) {
  return chromium.launch({
    executablePath: CHROMIUM_EXE,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', ...extraArgs],
  });
}

function watchPage(page, label) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(`${label} pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`${label} console.error: ${m.text()}`);
  });
  return errors;
}

async function installProbe(page) {
  await page.evaluate(() => {
    if (window.__probe) return;
    const dbg = () => window.__fateAudioDebug;
    const api = () => window.__audioTest.api;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function measureSfx(name) {
      const d = dbg();
      const apiFn = api();
      const an = d.getAnalyser();
      const buf = new Float32Array(an.fftSize);
      await sleep(380);
      const t0 = performance.now();
      apiFn.playSfx(name);
      let peak = 0;
      let peakAt = 0;
      let quiet = 0;
      while (performance.now() - t0 < 3600) {
        await sleep(16);
        an.getFloatTimeDomainData(buf);
        let p = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = buf[i];
          const a = v < 0 ? -v : v;
          if (a > p) p = a;
        }
        if (p > peak) { peak = p; peakAt = (performance.now() - t0) / 1000; }
        if (p < 0.0008) quiet += 1; else quiet = 0;
        if (performance.now() - t0 > 750 && quiet >= 5) break;
      }
      await sleep(340);
      return {
        name,
        peak: +peak.toFixed(4),
        peakDb: +(20 * Math.log10(peak + 1e-9)).toFixed(2),
        peakAt: +peakAt.toFixed(2),
      };
    }

    async function burst(kind, ms) {
      const d = dbg();
      const apiFn = api();
      const an = d.getAnalyser();
      const buf = new Float32Array(an.fftSize);
      await sleep(900);
      let peak = 0;
      let sumSq = 0;
      let n = 0;
      let maxTotal = 0;
      const maxActive = {};
      let stop = false;
      const sampler = (async () => {
        while (!stop) {
          await sleep(16);
          an.getFloatTimeDomainData(buf);
          let p = 0;
          let s = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = buf[i];
            const a = v < 0 ? -v : v;
            if (a > p) p = a;
            s += v * v;
          }
          if (p > peak) peak = p;
          sumSq += s / buf.length;
          n += 1;
          const act = d.getSfxActive();
          if ((act.total || 0) > maxTotal) maxTotal = act.total || 0;
          for (const k in act) {
            if (k === 'total') continue;
            maxActive[k] = Math.max(maxActive[k] || 0, act[k]);
          }
        }
      })();
      const names = d.sfxNames;
      let fired = 0;
      if (kind === 'tick') {
        for (let i = 0; i < 240; i++) setTimeout(() => apiFn.playSfx('tick', { rate: 0.85 + (i % 6) * 0.06 }), i * 5.5);
        fired = 240;
      } else if (kind === 'click') {
        for (let i = 0; i < 120; i++) setTimeout(() => apiFn.playSfx('click'), i * 4);
        fired = 120;
      } else if (kind === 'hover') {
        for (let i = 0; i < 80; i++) setTimeout(() => apiFn.playSfx('hover'), i * 6);
        fired = 80;
      } else if (kind === 'all') {
        for (let k = 0; k < 4; k++) for (const nm of names) setTimeout(() => apiFn.playSfx(nm), k * 28);
        fired = names.length * 4;
      } else if (kind === 'big') {
        apiFn.playSfx('goal');
        apiFn.playSfx('jackpot');
        apiFn.playSfx('land-jackpot');
        apiFn.playSfx('land-jackpot');
        apiFn.playSfx('bust');
        fired = 5;
      } else if (kind === 'unknown') {
        for (let i = 0; i < 60; i++) setTimeout(() => apiFn.playSfx('nope-' + i), i * 3);
        fired = 60;
      }
      await sleep(ms);
      stop = true;
      await sampler;
      const rms = Math.sqrt(sumSq / Math.max(1, n));
      return {
        kind,
        fired,
        peak: +peak.toFixed(4),
        peakDb: +(20 * Math.log10(peak + 1e-9)).toFixed(2),
        rms: +rms.toFixed(4),
        maxTotal,
        maxActive,
        samples: n,
      };
    }

    async function measureMusic(ms, winMs = 500) {
      const d = dbg();
      const apiFn = api();
      const an = d.getAnalyser();
      const buf = new Float32Array(an.fftSize);
      apiFn.stopMusic();
      await sleep(1900);
      apiFn.startMusic();
      await sleep(1000);
      const trBefore = d.getTransport();
      const stBefore = apiFn.getAudioState();
      let peak = 0;
      let sumSq = 0;
      let n = 0;
      let winStart = 0;
      let maxTracked = 0;
      let minTracked = 1e9;
      let maxRed = 0;
      let curPeak = 0;
      let curSum = 0;
      let curN = 0;
      const windows = [];
      const t0 = performance.now();
      while (performance.now() - t0 < ms) {
        await sleep(16);
        an.getFloatTimeDomainData(buf);
        let p = 0;
        let s = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = buf[i];
          const a = v < 0 ? -v : v;
          if (a > p) p = a;
          s += v * v;
        }
        const rms = Math.sqrt(s / buf.length);
        if (p > peak) peak = p;
        sumSq += rms * rms;
        n += 1;
        if (p > curPeak) curPeak = p;
        curSum += rms * rms;
        curN += 1;
        const tr = d.getTransport();
        if (tr.trackedSources > maxTracked) maxTracked = tr.trackedSources;
        if (tr.trackedSources < minTracked) minTracked = tr.trackedSources;
        const g = d.getGraph();
        if (g && g.musicComp) {
          const r = g.musicComp.reduction;
          if (r < maxRed) maxRed = r;
        }
        const el = (performance.now() - t0) / 1000;
        if (el - winStart >= winMs / 1000) {
          windows.push({
            t: +winStart.toFixed(1),
            peak: +curPeak.toFixed(3),
            rms: +Math.sqrt(curSum / Math.max(1, curN)).toFixed(4),
            tracked: tr.trackedSources,
          });
          curPeak = 0;
          curSum = 0;
          curN = 0;
          winStart = el;
        }
      }
      const trAfter = d.getTransport();
      const stAfter = apiFn.getAudioState();
      const rms = Math.sqrt(sumSq / Math.max(1, n));
      apiFn.stopMusic();
      await sleep(450);
      return {
        ms,
        peak: +peak.toFixed(4),
        peakDb: +(20 * Math.log10(peak + 1e-9)).toFixed(2),
        rms: +rms.toFixed(4),
        rmsDb: +(20 * Math.log10(rms + 1e-9)).toFixed(2),
        windows,
        trBefore,
        trAfter,
        stBefore,
        stAfter,
        maxTracked,
        minTracked: minTracked === 1e9 ? 0 : minTracked,
        maxRed: +maxRed.toFixed(1),
      };
    }

    window.__probe = { sleep, sample: (ms) => measureMusic(ms), measureSfx, burst, measureMusic };
  });
}

/* ========================================================================== */
/* 主流程                                                                      */
/* ========================================================================== */

async function main() {
  console.log('《命运轮盘：百万召唤》音频自测' + (QUICK ? '（--quick 快速模式）' : '（完整模式）'));
  console.log(`项目：${ROOT}`);
  console.log(`Chromium：${CHROMIUM_EXE}`);

  /* ---------------- 0. Node / 无 DOM 降级 ---------------- */
  section('0. 模块导出与 Node 无 DOM 环境');
  let nodeMod = null;
  try {
    nodeMod = await import(pathToFileURL(join(ROOT, 'src/audio.js')).href);
  } catch (e) {
    check('Node 可直接导入 src/audio.js（无 DOM）', false, e.message);
  }
  if (nodeMod) {
    check('Node 可直接导入 src/audio.js（无 DOM）', true);
    check('导出 8 个契约函数且类型正确', API_NAMES.every((n) => typeof nodeMod[n] === 'function'), API_NAMES.join(', '));
    const s0 = nodeMod.getAudioState();
    check('Node 下 getAudioState() 键集合正确', JSON.stringify(Object.keys(s0).sort()) === JSON.stringify(STATE_KEYS), JSON.stringify(s0));
    check('Node 下 ctxState = unavailable 且 unlocked=false', s0.ctxState === 'unavailable' && s0.unlocked === false, JSON.stringify(s0));
    const r = await nodeMod.unlockAudio();
    check('Node 下 unlockAudio() 解析为 false（不抛错）', r === false, String(r));
    let threw = null;
    try {
      nodeMod.playSfx('click');
      nodeMod.playSfx('goal', { volume: 1, pitch: 12, rate: 2 });
      nodeMod.startMusic();
      nodeMod.setAudioEnabled(false);
      nodeMod.setSfxEnabled(false);
      nodeMod.setMusicEnabled(false);
      nodeMod.stopMusic();
      nodeMod.setAudioEnabled(true);
      nodeMod.setSfxEnabled(true);
      nodeMod.setMusicEnabled(true);
      await wait(30);
    } catch (e) { threw = e; }
    const s1 = nodeMod.getAudioState();
    check('Node 下 playSfx/startMusic/set* 全部安全无异常', threw === null, threw ? threw.message : '');
    check('Node 下状态保持降级一致', s1.ctxState === 'unavailable' && s1.unlocked === false && s1.musicPlaying === false, JSON.stringify(s1));
  }

  const { server, base } = await startStaticServer();
  let browser = null;
  let browserUi = null;
  const summary = { checks: CHECKS, measurements: {} };

  try {
    /* ---------------- 1. 页面与未解锁静默 ---------------- */
    section('1. 页面加载与未解锁静默');
    browser = await launchBrowser(['--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling']);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = watchPage(page, 'main');
    await page.goto(`${base}/tools/audio-test.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => !!window.__audioTest && !!window.__fateAudioDebug, null, { timeout: 15000 });
    await installProbe(page);
    await page.waitForTimeout(250);

    const init = await page.evaluate(() => {
      const api = window.__audioTest.api;
      const d = window.__fateAudioDebug;
      return {
        state: api.getAudioState(),
        ctxNull: d.getContext() === null,
        exportsOk: ['unlockAudio', 'setAudioEnabled', 'setSfxEnabled', 'setMusicEnabled', 'startMusic', 'stopMusic', 'playSfx', 'getAudioState'].every((n) => typeof api[n] === 'function'),
        domSfx: window.__audioTest.sfxNames.slice().sort(),
        dbgSfx: d.sfxNames.slice().sort(),
        domState: JSON.parse(document.querySelector('#state-json').textContent),
        chips: {},
      };
    });
    check('测试页加载成功且模块导出完整', init.exportsOk, '8/8');
    check('页面初始状态：未解锁、未播放、ctxState=uninitialized',
      init.state.unlocked === false && init.state.musicPlaying === false && init.state.ctxState === 'uninitialized' && init.state.enabled === true && init.state.sfx === true && init.state.music === true,
      JSON.stringify(init.state));
    check('未解锁前没有创建任何 AudioContext', init.ctxNull === true, 'debug.getContext() === null');
    check('初始状态面板 DOM 与接口一致', init.domState.unlocked === false && init.domState.ctxState === 'uninitialized');
    check('SFX 名单与契约完全一致（22 个，页面/模块/契约三方一致）',
      JSON.stringify(init.domSfx) === JSON.stringify(EXPECTED_SFX.slice().sort())
      && JSON.stringify(init.dbgSfx) === JSON.stringify(EXPECTED_SFX.slice().sort()),
      `page=${init.domSfx.length} module=${init.dbgSfx.length} contract=${EXPECTED_SFX.length}`);

    const preSilent = await page.evaluate(async () => {
      const api = window.__audioTest.api;
      const d = window.__fateAudioDebug;
      const before = d.getContext();
      api.playSfx('click');
      api.playSfx('tick', { rate: 1.2 });
      api.playSfx('goal');
      api.playSfx('unknown-sound');
      api.startMusic();
      await new Promise((r) => setTimeout(r, 400));
      return {
        ctxStillNull: d.getContext() === null && before === null,
        active: d.getSfxActive(),
        transport: d.getTransport(),
        state: api.getAudioState(),
      };
    });
    check('未解锁时 playSfx / startMusic 不创建 context、不排程、不发声',
      preSilent.ctxStillNull && (preSilent.active.total || 0) === 0 && preSilent.transport.running === false,
      `active=${preSilent.active.total || 0} transport=${preSilent.transport.running}`);
    check('未解锁时状态不变（仅记录 startMusic 意图）',
      preSilent.state.unlocked === false && preSilent.state.musicPlaying === false && preSilent.state.ctxState === 'uninitialized',
      JSON.stringify(preSilent.state));

    /* ---------------- 2. unlockAudio ---------------- */
    section('2. unlockAudio（--autoplay-policy=no-user-gesture-required，无手势直接调用）');
    const unlock = await page.evaluate(async () => {
      const api = window.__audioTest.api;
      const d = window.__fateAudioDebug;
      const r1 = await api.unlockAudio();
      await new Promise((r) => setTimeout(r, 500));
      const s1 = api.getAudioState();
      const r2 = await api.unlockAudio();
      const s2 = api.getAudioState();
      const ctx = d.getContext();
      return {
        r1, r2, s1, s2,
        ctxState: ctx ? ctx.state : 'null',
        sampleRate: ctx ? ctx.sampleRate : 0,
        master: d.getMasterGain(),
        transport: d.getTransport(),
      };
    });
    SAMPLE_RATE_INFO.push(`ctx.sampleRate=${unlock.sampleRate}`);
    check('unlockAudio() 返回 true', unlock.r1 === true, String(unlock.r1));
    check('unlock 后 unlocked=true、ctxState=running', unlock.s1.unlocked === true && unlock.s1.ctxState === 'running' && unlock.ctxState === 'running');
    check('重复 unlockAudio() 幂等且仍返回 true', unlock.r2 === true && unlock.s2.unlocked === true);
    check('解锁前 startMusic 的意图在解锁后自动生效（等待解锁）',
      unlock.s1.musicPlaying === true && unlock.transport.running === true,
      `musicPlaying=${unlock.s1.musicPlaying} transport=${unlock.transport.running}`);
    check('master 增益已淡入至 0.45 附近', unlock.master > 0.4 && unlock.master <= 0.47, `master=${(unlock.master || 0).toFixed(3)}`);
    await page.evaluate(() => window.__audioTest.api.stopMusic());
    await page.waitForTimeout(700);

    /* ---------------- 3. 接口异常安全 ---------------- */
    section('3. 接口健壮性：垃圾参数 / 未知音效 / 状态键');
    const robust = await page.evaluate(async () => {
      const api = window.__audioTest.api;
      const d = window.__fateAudioDebug;
      const errs = [];
      const calls = [
        () => api.playSfx(), () => api.playSfx(null), () => api.playSfx(''), () => api.playSfx('nope'),
        () => api.playSfx(42), () => api.playSfx({}), () => api.playSfx('click', null), () => api.playSfx('tick', 'junk'),
        () => api.playSfx('tick', { volume: -3 }), () => api.playSfx('tick', { volume: 99 }),
        () => api.playSfx('tick', { pitch: 999, rate: 0 }), () => api.playSfx('tick', { pitch: -999, rate: 1e9 }),
        () => api.playSfx('unknown-sound', { volume: 1, pitch: 5 }),
        () => api.setAudioEnabled(true), () => api.setSfxEnabled(true), () => api.setMusicEnabled(true),
        () => api.startMusic(), () => api.stopMusic(), () => api.startMusic(), () => api.stopMusic(),
        () => api.setAudioEnabled(false), () => api.setAudioEnabled(true),
        () => api.setSfxEnabled(false), () => api.setSfxEnabled(true),
        () => api.setMusicEnabled(false), () => api.setMusicEnabled(true),
      ];
      for (const f of calls) {
        try { f(); } catch (e) { errs.push(String((e && e.message) || e)); }
      }
      await new Promise((r) => setTimeout(r, 400));
      const st = api.getAudioState();
      const types = Object.fromEntries(Object.entries(st).map(([k, v]) => [k, typeof v]));
      const activeNow = d.getSfxActive();
      await new Promise((r) => setTimeout(r, 2200));
      const activeLater = d.getSfxActive();
      return { errs, st, types, keys: Object.keys(st).sort(), activeNow, activeLater, transport: d.getTransport() };
    });
    check('空参 / null / 未知音效 / 非法 opts 全部不抛错', robust.errs.length === 0, robust.errs.join('; '));
    check('getAudioState() 恰好返回 6 个契约键', JSON.stringify(robust.keys) === JSON.stringify(STATE_KEYS), JSON.stringify(robust.keys));
    check('getAudioState() 字段类型正确',
      robust.types.unlocked === 'boolean' && robust.types.enabled === 'boolean' && robust.types.sfx === 'boolean'
      && robust.types.music === 'boolean' && robust.types.musicPlaying === 'boolean' && robust.types.ctxState === 'string',
      JSON.stringify(robust.types));
    check('杂项调用后状态自洽（stopMusic 后无音乐、开关恢复为开）',
      robust.st.musicPlaying === false && robust.st.music === true && robust.st.sfx === true && robust.st.enabled === true && robust.transport.running === false,
      JSON.stringify(robust.st));
    check('非法的 tick 参数被钳制且声部受控', (robust.activeNow.total || 0) <= 6, `activeNow=${JSON.stringify(robust.activeNow)}`);
    check('短音效全部自动回收', (robust.activeLater.total || 0) === 0, `activeLater=${JSON.stringify(robust.activeLater)}`);

    /* ---------------- 4. 全部音效调用 ---------------- */
    section('4. 全部 22 个音效逐一调用（默认 + 带 opts）');
    const sfxSmoke = await page.evaluate(async () => {
      const api = window.__audioTest.api;
      const d = window.__fateAudioDebug;
      const names = d.sfxNames;
      const errors = [];
      const returns = {};
      const run = (n, o) => {
        try { returns[n] = typeof api.playSfx(n, o); } catch (e) { errors.push(n + ': ' + ((e && e.message) || e)); }
      };
      for (const n of names) { run(n); await new Promise((r) => setTimeout(r, 45)); }
      await new Promise((r) => setTimeout(r, 300));
      const activeRound1 = d.getSfxActive();
      await new Promise((r) => setTimeout(r, 5200));
      for (const n of names) {
        const opts = n === 'summon' ? { volume: 0.6, pitch: 4, rate: 1 } : { volume: 0.45, pitch: 2, rate: 1.15 };
        run(n, opts);
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 600));
      const activeRound2 = d.getSfxActive();
      await new Promise((r) => setTimeout(r, 5600));
      const activeLater = d.getSfxActive();
      return { names, errors, returns, activeRound1, activeRound2, activeLater, state: api.getAudioState() };
    });
    check('22 个音效全部可调用且返回 undefined、无异常',
      sfxSmoke.errors.length === 0 && sfxSmoke.names.length === 22 && Object.values(sfxSmoke.returns).every((v) => v === 'undefined'),
      `calls=${Object.keys(sfxSmoke.returns).length} errors=${sfxSmoke.errors.length}`);
    check('逐一点名后 SFX 活跃声部受控（≤ 36）', (sfxSmoke.activeRound1.total || 0) <= 36, `active=${JSON.stringify(sfxSmoke.activeRound1)}`);
    check('带 opts（volume/pitch/rate）循环调用无异常（第二遍不抛错）',
      sfxSmoke.errors.length === 0 && Object.values(sfxSmoke.returns).every((v) => v === 'undefined'),
      `round2 active=${JSON.stringify(sfxSmoke.activeRound2)}`);
    check('全部声部在时长结束后自动回收（active=0）', (sfxSmoke.activeLater.total || 0) === 0, JSON.stringify(sfxSmoke.activeLater));
    check('音效调用不改变开关状态', sfxSmoke.state.enabled && sfxSmoke.state.sfx && sfxSmoke.state.music && sfxSmoke.state.unlocked);

    /* ---------------- 5. 快速连发 / 叠播 ---------------- */
    section('5. 快速连发 / 叠播压力测试（峰值不削波、并发受控）');
    const burstResults = {};
    const burstOrder = [
      ['tick', 1700], ['click', 1400], ['hover', 1200], ['unknown', 900],
      ['big', 2700], ['all', 1900],
    ];
    for (const [kind, ms] of burstOrder) {
      const r = await page.evaluate(([k, m]) => window.__probe.burst(k, m), [kind, ms]);
      burstResults[kind] = r;
      await page.waitForTimeout(kind === 'all' ? 5200 : 1500);
    }
    summary.measurements.bursts = burstResults;
    for (const kind of ['tick', 'click', 'hover', 'unknown', 'big', 'all']) {
      info(`${kind.padEnd(7)} fired=${String(burstResults[kind].fired).padEnd(3)} peak=${burstResults[kind].peak.toFixed(3)} (${burstResults[kind].peakDb} dBFS) rms=${burstResults[kind].rms.toFixed(3)} maxTotal=${burstResults[kind].maxTotal}`);
    }
    check('tick 连打 240 次：峰值轻（<0.35）、同名并发 ≤ 6', burstResults.tick.peak < 0.35 && (burstResults.tick.maxActive.tick || 0) <= 6 && (burstResults.tick.maxActive.tick || 0) >= 1, `peak=${burstResults.tick.peak} maxTick=${burstResults.tick.maxActive.tick || 0}`);
    check('click 连发 120 次：峰值 < 0.4、同名并发 ≤ 5', burstResults.click.peak < 0.4 && (burstResults.click.maxActive.click || 0) <= 5, `peak=${burstResults.click.peak} maxClick=${burstResults.click.maxActive.click || 0}`);
    check('hover 连发 80 次：极轻（峰值 < 0.15）、最小间隔生效（并发 ≤ 2）', burstResults.hover.peak < 0.15 && (burstResults.hover.maxActive.hover || 0) <= 2, `peak=${burstResults.hover.peak} maxHover=${burstResults.hover.maxActive.hover || 0}`);
    check('未知音效连发 60 次：完全静默、无活跃声部', burstResults.unknown.peak < 0.002 && (burstResults.unknown.maxTotal || 0) === 0, `peak=${burstResults.unknown.peak} maxTotal=${burstResults.unknown.maxTotal}`);
    check('大奖叠播（goal+jackpot+land-jackpot×2+bust）：峰值 < 0.9、并发受控', burstResults.big.peak < 0.9 && burstResults.big.maxTotal <= 10, `peak=${burstResults.big.peak} maxTotal=${burstResults.big.maxTotal}`);
    check('全部音效 ×4 轮（88 次 / ~300ms）压力：峰值 < 0.9、并发 ≤ 36、无爆炸',
      burstResults.all.peak < 0.9 && burstResults.all.maxTotal <= 36,
      `peak=${burstResults.all.peak} maxTotal=${burstResults.all.maxTotal}`);
    const afterBurst = await page.evaluate(async () => {
      await new Promise((r) => setTimeout(r, 2600));
      const d = window.__fateAudioDebug;
      return { active: d.getSfxActive(), errors: [] };
    });
    check('压力测试后活跃声部全部归零（无节点泄漏）', (afterBurst.active.total || 0) === 0, JSON.stringify(afterBurst.active));

    /* ---------------- 6. 状态机：音乐 / 开关 / 静音 / 挂起恢复 ---------------- */
    section('6. 状态机：音乐启停、开关、静音、AudioContext 挂起恢复');
    const stateFlow = await page.evaluate(async () => {
      const api = window.__audioTest.api;
      const d = window.__fateAudioDebug;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const sample = (ms) => new Promise((resolve) => {
        const an = d.getAnalyser();
        const buf = new Float32Array(an.fftSize);
        let peak = 0;
        const t0 = performance.now();
        const timer = setInterval(() => {
          an.getFloatTimeDomainData(buf);
          for (let i = 0; i < buf.length; i++) { const v = buf[i]; const a = v < 0 ? -v : v; if (a > peak) peak = a; }
          if (performance.now() - t0 >= ms) { clearInterval(timer); resolve(+peak.toFixed(4)); }
        }, 16);
      });
      const snap = () => ({ st: api.getAudioState(), tr: d.getTransport(), master: d.getMasterGain(), sfxBus: d.getSfxBusGain(), active: d.getSfxActive() });
      const out = {};

      api.stopMusic();
      await sleep(1800);
      out.initial = snap();

      api.startMusic();
      await sleep(1100);
      out.started = { ...snap(), level: await sample(700) };

      api.setMusicEnabled(false);
      await sleep(2400);
      out.musicOff = { ...snap(), level: await sample(500) };

      api.setMusicEnabled(true);
      await sleep(1100);
      out.musicOn = { ...snap(), level: await sample(700) };

      api.setAudioEnabled(false);
      await sleep(600);
      const beforeBlocked = snap();
      api.playSfx('goal');
      api.playSfx('jackpot');
      api.playSfx('click');
      await sleep(350);
      const afterBlocked = snap();
      await sleep(900);
      const muteLevel = await sample(500);
      out.muted = { beforeBlocked, afterBlocked, muteLevel, levelAfter: await sample(400) };

      api.setAudioEnabled(true);
      await sleep(1100);
      out.unmuted = { ...snap(), level: await sample(700) };

      api.setSfxEnabled(false);
      // 轮询等待音效总线淡出（避免音频线程在重负载后读数滞后造成误判）
      let sfxOffMs = 0;
      while (sfxOffMs < 2500) {
        await sleep(80);
        sfxOffMs += 80;
        if (d.getSfxBusGain() < 0.02) break;
      }
      await sleep(120);
      const sfxBefore = snap();
      api.playSfx('click');
      api.playSfx('tick');
      await sleep(300);
      const sfxBlocked = snap();
      const musicWhileSfxOff = await sample(500);
      out.sfxOff = { sfxBefore, sfxBlocked, musicWhileSfxOff, sfxOffMs };

      api.setSfxEnabled(true);
      await sleep(450);
      api.playSfx('click');
      await sleep(40);
      const sfxOnNow = snap();
      await sleep(500);
      const sfxOnLater = snap();
      out.sfxOn = { sfxOnNow, sfxOnLater };

      api.stopMusic();
      await sleep(1000);
      out.stopped = snap();
      api.startMusic();
      await sleep(1000);
      out.restarted = { ...snap(), level: await sample(500) };

      // 模拟系统挂起 AudioContext
      const ctx = d.getContext();
      await ctx.suspend();
      await sleep(500);
      out.suspended = snap();
      const resumed = await api.unlockAudio();
      await sleep(1100);
      out.resumed = { ok: resumed, ...snap(), level: await sample(500) };

      api.stopMusic();
      await sleep(600);
      out.final = snap();

      // 附加：音效开关对“进行中的长音效 + 混响尾音”的即时静音（音乐先停，避免干扰）
      await sleep(1500);
      api.playSfx('goal');
      await sleep(240);
      const goalOn = await sample(280);
      api.setSfxEnabled(false);
      await sleep(320);
      const goalMuted = await sample(420);
      await sleep(900);
      const goalMutedLater = await sample(360);
      const mutedVal = { sfxBus: d.getSfxBusGain(), active: d.getSfxActive() };
      api.setSfxEnabled(true);
      await sleep(500);
      api.playSfx('bank');
      await sleep(90);
      const bankAfterUnmute = await sample(320);
      out.sfxMute = { goalOn, goalMuted, goalMutedLater, mutedVal, bankAfterUnmute };
      return out;
    });
    summary.measurements.stateFlow = stateFlow;

    check('startMusic() → musicPlaying=true、传送带运行、有实际音频输出',
      stateFlow.started.st.musicPlaying === true && stateFlow.started.tr.running === true && stateFlow.started.level > 0.01,
      `level=${stateFlow.started.level}`);
    check('setMusicEnabled(false) → music=false、musicPlaying=false、传送带停、输出静音',
      stateFlow.musicOff.st.music === false && stateFlow.musicOff.st.musicPlaying === false && stateFlow.musicOff.tr.running === false && stateFlow.musicOff.level < 0.01,
      `level=${stateFlow.musicOff.level}`);
    check('setMusicEnabled(true) → 音乐恢复（musicPlaying=true、有输出）',
      stateFlow.musicOn.st.music === true && stateFlow.musicOn.st.musicPlaying === true && stateFlow.musicOn.tr.running === true && stateFlow.musicOn.level > 0.01,
      `level=${stateFlow.musicOn.level}`);
    check('setAudioEnabled(false) → enabled=false、音乐停、master→0、SFX 被阻止',
      stateFlow.muted.beforeBlocked.st.enabled === false && stateFlow.muted.beforeBlocked.st.musicPlaying === false
      && stateFlow.muted.afterBlocked.active.total === 0 && stateFlow.muted.beforeBlocked.master < 0.01,
      `master=${(stateFlow.muted.beforeBlocked.master || 0).toFixed(3)} active=${JSON.stringify(stateFlow.muted.afterBlocked.active)}`);
    check('总开关静音期间输出为静音（峰值 < 0.01）',
      stateFlow.muted.muteLevel < 0.01 && stateFlow.muted.levelAfter < 0.01,
      `peak=${stateFlow.muted.muteLevel}/${stateFlow.muted.levelAfter}`);
    check('setAudioEnabled(true) → 按当前音乐意图恢复（musicPlaying=true、master≈0.45、有输出）',
      stateFlow.unmuted.st.enabled === true && stateFlow.unmuted.st.musicPlaying === true && stateFlow.unmuted.tr.running === true
      && stateFlow.unmuted.master > 0.4 && stateFlow.unmuted.level > 0.01,
      `master=${(stateFlow.unmuted.master || 0).toFixed(3)} level=${stateFlow.unmuted.level}`);
    check('setSfxEnabled(false) → sfx=false、sfxBus→0、playSfx 不产生声部，但音乐继续',
      stateFlow.sfxOff.sfxBefore.st.sfx === false && stateFlow.sfxOff.sfxBlocked.active.total === 0
      && stateFlow.sfxOff.sfxBefore.sfxBus < 0.02 && stateFlow.sfxOff.sfxBlocked.st.musicPlaying === true
      && stateFlow.sfxOff.musicWhileSfxOff > 0.01,
      `bus=${(stateFlow.sfxOff.sfxBefore.sfxBus || 0).toFixed(3)} @${stateFlow.sfxOff.sfxOffMs}ms musicPeak=${stateFlow.sfxOff.musicWhileSfxOff}`);
    check('音效开关对进行中的长音效 + 混响尾音即时静音（goal 播放中 setSfxEnabled(false) 后输出 < 0.01）',
      stateFlow.sfxMute.goalOn > 0.05 && stateFlow.sfxMute.goalMuted < 0.01 && stateFlow.sfxMute.goalMutedLater < 0.01,
      `goalOn=${stateFlow.sfxMute.goalOn} muted=${stateFlow.sfxMute.goalMuted} mutedLater=${stateFlow.sfxMute.goalMutedLater}`);
    check('重新开启音效后 playSfx 正常发声',
      stateFlow.sfxMute.bankAfterUnmute > 0.05 && stateFlow.sfxMute.mutedVal.sfxBus < 0.02,
      `bank=${stateFlow.sfxMute.bankAfterUnmute} mutedBus=${(stateFlow.sfxMute.mutedVal.sfxBus || 0).toFixed(3)} mutedActive=${JSON.stringify(stateFlow.sfxMute.mutedVal.active)}`);
    check('setSfxEnabled(true) → sfx=true、被打断的 playSfx 恢复',
      stateFlow.sfxOn.sfxOnNow.st.sfx === true && (stateFlow.sfxOn.sfxOnNow.active.total || 0) >= 1 && (stateFlow.sfxOn.sfxOnLater.active.total || 0) === 0,
      `activeNow=${JSON.stringify(stateFlow.sfxOn.sfxOnNow.active)}`);
    check('stopMusic() → musicPlaying=false、传送带停止', stateFlow.stopped.st.musicPlaying === false && stateFlow.stopped.tr.running === false);
    check('再次 startMusic() → 音乐恢复',
      stateFlow.restarted.st.musicPlaying === true && stateFlow.restarted.tr.running === true && stateFlow.restarted.level > 0.01,
      `level=${stateFlow.restarted.level}`);
    check('AudioContext 被系统挂起：unlocked=false、ctxState=suspended、musicPlaying=false、传送带停止',
      stateFlow.suspended.st.unlocked === false && stateFlow.suspended.st.ctxState === 'suspended'
      && stateFlow.suspended.st.musicPlaying === false && stateFlow.suspended.tr.running === false,
      JSON.stringify(stateFlow.suspended.st));
    check('挂起后再次 unlockAudio() 恢复：返回 true、unlocked=true、ctxState=running、音乐恢复',
      stateFlow.resumed.ok === true && stateFlow.resumed.st.unlocked === true && stateFlow.resumed.st.ctxState === 'running'
      && stateFlow.resumed.st.musicPlaying === true && stateFlow.resumed.tr.running === true && stateFlow.resumed.level > 0.01,
      `ok=${stateFlow.resumed.ok} level=${stateFlow.resumed.level}`);
    check('状态机收尾：stopMusic 后 musicPlaying=false，上下文保持 running',
      stateFlow.final.st.musicPlaying === false && stateFlow.final.st.ctxState === 'running');

    /* ---------------- 7. 逐个音效峰值表（完整模式） ---------------- */
    section('7. 输出电平：逐个音效单发峰值（master=0.45 之后实测）');
    let sfxLevels = [];
    if (QUICK) {
      info('--quick：跳过逐个音效峰值测量');
    } else {
      await page.evaluate(async () => { window.__audioTest.api.stopMusic(); await new Promise((r) => setTimeout(r, 2600)); });
      sfxLevels = await page.evaluate(async () => {
        const out = [];
        for (const n of window.__fateAudioDebug.sfxNames) {
          out.push(await window.__probe.measureSfx(n));
        }
        return out;
      });
      summary.measurements.sfxPeaks = sfxLevels;
      console.log('  ' + '音效'.padEnd(14) + 'peak'.padStart(8) + '  dBFS'.padStart(9) + '  峰值时刻');
      for (const s of sfxLevels) {
        console.log('  ' + s.name.padEnd(14) + s.peak.toFixed(3).padStart(8) + (' ' + s.peakDb + ' dB').padStart(11) + `  @${s.peakAt}s`);
      }
      const by = Object.fromEntries(sfxLevels.map((s) => [s.name, s]));
      const maxPeak = Math.max(...sfxLevels.map((s) => s.peak));
      const maxName = sfxLevels.reduce((a, b) => (b.peak > a.peak ? b : a)).name;
      check('所有音效峰值均有输出（> 0.02）', sfxLevels.every((s) => s.peak > 0.02), `min=${Math.min(...sfxLevels.map((s) => s.peak)).toFixed(3)}`);
      check('所有音效峰值均无削波（< 0.65，理论软削波上限 0.855）', maxPeak < 0.65, `max=${maxPeak.toFixed(3)} @${maxName}`);
      check('最大声为 goal（百万达成），且 > 0.35', by.goal && by.goal.peak > 0.35 && by.goal.peak >= maxPeak - 0.02, `goal=${by.goal.peak}`);
      check('大奖类音效有分量：land-jackpot/jackpot/bust > 0.30', by['land-jackpot'].peak > 0.3 && by.jackpot.peak > 0.3 && by.bust.peak > 0.3,
        `land-jackpot=${by['land-jackpot'].peak} jackpot=${by.jackpot.peak} bust=${by.bust.peak}`);
      check('tick 轻于 click，hover 极轻（tick<click, tick<0.16, hover<0.09）',
        by.tick.peak < by.click.peak && by.tick.peak < 0.16 && by.hover.peak < 0.09,
        `tick=${by.tick.peak} click=${by.click.peak} hover=${by.hover.peak}`);
      check('常用反馈音效清晰可闻：start/land-coin/land-summon/land-trap/bank > 0.15',
        by.start.peak > 0.15 && by['land-coin'].peak > 0.15 && by['land-summon'].peak > 0.15 && by['land-trap'].peak > 0.15 && by.bank.peak > 0.15,
        `start=${by.start.peak} coin=${by['land-coin'].peak} summon=${by['land-summon'].peak} trap=${by['land-trap'].peak} bank=${by.bank.peak}`);
    }

    /* ---------------- 8. 音乐整圈采样 ---------------- */
    section('8. 背景音乐：' + (QUICK ? '快速采样（约 12s）' : '40s 循环整圈采样（约 41s）'));
    const musicMs = QUICK ? 12000 : 41000;
    const music = await page.evaluate((ms) => window.__probe.measureMusic(ms, 500), musicMs);
    summary.measurements.music = music;
    const wins = music.windows;
    const winRms = wins.map((w) => w.rms);
    const minWinRms = Math.min(...winRms);
    const maxWinRms = Math.max(...winRms);
    const maxWinPeak = Math.max(...wins.map((w) => w.peak));
    info(`时长采样 ${(music.ms / 1000).toFixed(0)}s · 整体 peak=${music.peak.toFixed(3)} (${music.peakDb} dBFS) · rms=${music.rms.toFixed(4)} (${music.rmsDb} dBFS) · 峰值/均值比≈${(music.peakDb - music.rmsDb).toFixed(1)} dB`);
    info(`0.5s 窗口：rms ∈ [${minWinRms.toFixed(4)}, ${maxWinRms.toFixed(4)}] · 窗口峰值最大 ${maxWinPeak.toFixed(3)} · tracked∈[${music.minTracked}, ${music.maxTracked}] · 压缩器最大衰减 ${music.maxRed} dB`);
    const loopDelta = music.trAfter.loopStart - music.trBefore.loopStart;
    check('音乐播放期间 musicPlaying=true、传送带持续运行', music.stBefore.musicPlaying === true && music.trBefore.running === true && music.stAfter.musicPlaying === true && music.trAfter.running === true);
    check('音乐输出无削波（峰值 < 0.6，目标 ~-11 dBFS）', music.peak < 0.6, `peak=${music.peak} (${music.peakDb} dBFS)`);
    check('音乐响度在目标区间：RMS ∈ [-25.5, -20.5] dBFS（目标约 -23 ~ -22）', music.rmsDb >= -25.5 && music.rmsDb <= -20.5, `${music.rmsDb} dBFS`);
    check('音乐峰值/均值比合理（< 16 dB，避免强拍过跳；含轻鼓/拨弦的常规音乐 crest 约 12–15 dB）', (music.peakDb - music.rmsDb) < 16, `${(music.peakDb - music.rmsDb).toFixed(1)} dB`);
    check('全程无静音断档（0.5s 窗口最小 RMS > 0.02）', minWinRms > 0.02, `minWinRms=${minWinRms.toFixed(4)}`);
    check('全程无异常爆音（0.5s 窗口峰值最大 < 0.6）', maxWinPeak < 0.6, `maxWinPeak=${maxWinPeak.toFixed(3)}`);
    check('音乐声部数量受控（tracked ≤ 150，无节点泄漏）', music.maxTracked > 5 && music.maxTracked <= 150, `tracked ∈ [${music.minTracked}, ${music.maxTracked}]`);
    check('音乐总线压缩器工作正常（最大衰减 ≤ 0 且 > -15 dB）', music.maxRed <= 0 && music.maxRed > -15, `maxRed=${music.maxRed} dB`);
    if (!QUICK) {
      check('音乐完整循环：采样期间循环起点前进了 40.0 s（20 小节 × 3 拍 × 90 BPM）', loopDelta >= 39.8 && loopDelta <= 40.6, `ΔloopStart=${loopDelta.toFixed(2)}s`);
      const seam = wins.filter((w) => w.t >= 38.5 && w.t <= 41.0);
      const seamMin = Math.min(...seam.map((w) => w.rms));
      const seamMaxPeak = Math.max(...seam.map((w) => w.peak));
      info('回环接缝窗口：' + seam.map((w) => `${w.t}s→rms ${w.rms.toFixed(3)}/peak ${w.peak.toFixed(2)}`).join('  '));
      check('回环接缝连续无静音、无爆音（38.5–41.0s 窗口 RMS > 0.02 且峰值 < 0.6）', seam.length >= 3 && seamMin > 0.02 && seamMaxPeak < 0.6, `seamMinRms=${seamMin.toFixed(3)} seamMaxPeak=${seamMaxPeak.toFixed(3)}`);
    }

    /* 音乐结构（由 debug 探针读取） */
    const musicMeta = await page.evaluate(() => {
      const d = window.__fateAudioDebug;
      return { constants: d.constants, summary: d.getEventSummary() };
    });
    summary.measurements.musicStructure = musicMeta;
    const c = musicMeta.constants;
    const byType = musicMeta.summary.byType;
    check('音乐参数：90 BPM、3/4 拍、20 小节、循环 40.0 s',
      c.bpm === 90 && c.beatsPerBar === 3 && c.bars === 20 && Math.abs(c.loopLen - 40) < 1e-6,
      `bpm=${c.bpm} beats/bar=${c.beatsPerBar} bars=${c.bars} loop=${c.loopLen}s`);
    check('音乐事件全部落在 [0, 40)s 内且时间轴覆盖整圈（首事件 0s、末事件 ≈39.67s）',
      musicMeta.summary.minT >= 0 && musicMeta.summary.maxT < 40 && musicMeta.summary.minT < 0.01 && musicMeta.summary.maxT > 39.0,
      `events=${musicMeta.summary.count} t∈[${musicMeta.summary.minT.toFixed(2)}, ${musicMeta.summary.maxT.toFixed(2)}]`);
    check('圆舞曲编配完整：20 底鼓 + 40 个「恰-恰」和弦 + 90+ 旋律音 + 铺底/低音/沙锤/木块/颤音琴/转场',
      byType.kick === 20 && byType.stab === 40 && (byType.melody || 0) >= 90 && (byType.pad || 0) >= 20
      && (byType.bass || 0) >= 20 && (byType.shaker || 0) >= 40 && (byType.wood || 0) >= 20
      && (byType.vibe || 0) >= 5 && (byType.riser || 0) === 3 && (byType.sparkle || 0) === 3,
      JSON.stringify(byType));

    /* ---------------- 9. UI 真实点击手势路径（不带 autoplay flag） ---------------- */
    section('9. 真实点击手势路径（不带 autoplay-policy flag，验证真实用户交互）');
    browserUi = await launchBrowser(['--disable-background-timer-throttling']);
    const pageUi = await browserUi.newPage({ viewport: { width: 1280, height: 900 } });
    const errorsUi = watchPage(pageUi, 'ui');
    await pageUi.goto(`${base}/tools/audio-test.html`, { waitUntil: 'load' });
    await pageUi.waitForFunction(() => !!window.__audioTest && !!window.__fateAudioDebug, null, { timeout: 15000 });
    await pageUi.waitForTimeout(300);
    const ui0 = await pageUi.evaluate(() => ({ state: window.__audioTest.state(), ctxNull: window.__fateAudioDebug.getContext() === null }));
    check('UI：点击前未解锁、未创建 AudioContext', ui0.state.unlocked === false && ui0.ctxNull === true && ui0.state.ctxState === 'uninitialized', JSON.stringify(ui0.state));

    await pageUi.click('[data-action="sfx-click"]');
    await pageUi.waitForTimeout(800);
    const ui1 = await pageUi.evaluate(() => ({
      state: window.__audioTest.state(),
      log: document.querySelector('#log').textContent,
      chip: document.querySelector('#chip-unlocked').textContent,
      json: JSON.parse(document.querySelector('#state-json').textContent),
    }));
    check('UI：真实点击音效按钮自动 unlockAudio 成功（无 autoplay flag，依赖用户手势）',
      ui1.state.unlocked === true && ui1.state.ctxState === 'running' && ui1.json.unlocked === true,
      `ctxState=${ui1.state.ctxState}`);
    check('UI：日志与状态面板反映解锁与播放', ui1.log.includes('unlockAudio() → true') && ui1.log.includes("playSfx('click')") && ui1.chip.includes('true'));

    await pageUi.click('#btn-music-start');
    await pageUi.waitForTimeout(1100);
    const ui2 = await pageUi.evaluate(() => ({
      state: window.__audioTest.state(),
      transport: window.__fateAudioDebug.getTransport(),
      meta: document.querySelector('#meta-transport').textContent,
      chip: document.querySelector('#chip-musicPlaying').textContent,
      json: JSON.parse(document.querySelector('#state-json').textContent),
    }));
    check('UI：点击「开始音乐」→ musicPlaying=true、传送带运行、DOM 同步',
      ui2.state.musicPlaying === true && ui2.transport.running === true && ui2.json.musicPlaying === true && ui2.chip.includes('true') && ui2.meta.includes('running'),
      `chip="${ui2.chip.trim()}" meta="${ui2.meta.trim()}"`);

    await pageUi.click('[data-action="sfx-goal"]');
    await pageUi.waitForTimeout(450);
    const ui3 = await pageUi.evaluate(() => ({ active: window.__fateAudioDebug.getSfxActive(), log: document.querySelector('#log').textContent }));
    check('UI：点击 goal 音效按钮触发播放', (ui3.active.goal || 0) >= 1 && ui3.log.includes("playSfx('goal')"), JSON.stringify(ui3.active));

    await pageUi.click('#btn-toggle-audio');
    await pageUi.waitForTimeout(700);
    const ui4 = await pageUi.evaluate(() => ({
      state: window.__audioTest.state(),
      cls: document.querySelector('#btn-toggle-audio').className,
      label: document.querySelector('#btn-toggle-audio').textContent,
      transport: window.__fateAudioDebug.getTransport(),
    }));
    check('UI：点击总开关关闭 → enabled=false、音乐停止、按钮切到关',
      ui4.state.enabled === false && ui4.state.musicPlaying === false && ui4.transport.running === false && ui4.cls.includes('off') && ui4.label.includes('关'),
      `state=${JSON.stringify(ui4.state)}`);

    await pageUi.click('#btn-toggle-audio');
    await pageUi.waitForTimeout(1100);
    const ui5 = await pageUi.evaluate(() => ({ state: window.__audioTest.state(), transport: window.__fateAudioDebug.getTransport() }));
    check('UI：再次点击总开关恢复 → enabled=true、音乐恢复、传送带运行',
      ui5.state.enabled === true && ui5.state.musicPlaying === true && ui5.transport.running === true,
      JSON.stringify(ui5.state));

    await pageUi.click('#btn-music-stop');
    await pageUi.waitForTimeout(700);
    const ui6 = await pageUi.evaluate(() => ({ state: window.__audioTest.state(), transport: window.__fateAudioDebug.getTransport() }));
    check('UI：点击停止音乐 → musicPlaying=false、传送带停止', ui6.state.musicPlaying === false && ui6.transport.running === false);
    check('UI：测试页全程无 console/page 错误', errorsUi.length === 0, errorsUi.join(' | '));

    /* ---------------- 10. 无 AudioContext 环境降级 ---------------- */
    section('10. 无 AudioContext 环境降级（SSR / 老旧浏览器）');
    if (!browserUi) browserUi = await launchBrowser();
    const ctxNoAudio = await browserUi.newContext({ viewport: { width: 1000, height: 700 } });
    await ctxNoAudio.addInitScript(() => {
      try { Object.defineProperty(window, 'AudioContext', { value: undefined, configurable: true, writable: true }); } catch (_) {}
      try { Object.defineProperty(window, 'webkitAudioContext', { value: undefined, configurable: true, writable: true }); } catch (_) {}
      window.__FATE_AUDIO_DEBUG__ = true;
    });
    const pageNo = await ctxNoAudio.newPage();
    const errorsNo = watchPage(pageNo, 'noaudio');
    await pageNo.goto(`${base}/tools/audio-test.html`, { waitUntil: 'load' });
    await pageNo.waitForFunction(() => !!window.__audioTest && !!window.__fateAudioDebug, null, { timeout: 15000 });
    await pageNo.waitForTimeout(300);
    const noAudio = await pageNo.evaluate(async () => {
      const api = window.__audioTest.api;
      const d = window.__fateAudioDebug;
      const out = { initial: api.getAudioState(), ctxNull: d.getContext() === null };
      const errs = [];
      try {
        out.unlock = await api.unlockAudio();
        out.unlock2 = await api.unlockAudio();
        for (const n of d.sfxNames) api.playSfx(n);
        api.playSfx('nope');
        api.startMusic();
        api.setMusicEnabled(false);
        api.setMusicEnabled(true);
        api.setAudioEnabled(false);
        api.setAudioEnabled(true);
        api.setSfxEnabled(false);
        api.setSfxEnabled(true);
        api.stopMusic();
        await new Promise((r) => setTimeout(r, 400));
      } catch (e) { errs.push(String((e && e.message) || e)); }
      out.errs = errs;
      out.after = api.getAudioState();
      out.ctxStillNull = d.getContext() === null;
      out.active = d.getSfxActive();
      out.transport = d.getTransport();
      return out;
    });
    check('无 AudioContext：加载不报错，ctxState=unavailable、unlocked=false',
      noAudio.initial.ctxState === 'unavailable' && noAudio.initial.unlocked === false && noAudio.ctxNull === true,
      JSON.stringify(noAudio.initial));
    check('无 AudioContext：unlockAudio() 解析为 false 且不抛错', noAudio.unlock === false && noAudio.unlock2 === false, `r=${noAudio.unlock}/${noAudio.unlock2}`);
    check('无 AudioContext：全部 playSfx / 音乐 / 开关调用安全无异常',
      noAudio.errs.length === 0 && noAudio.ctxStillNull === true && (noAudio.active.total || 0) === 0 && noAudio.transport.running === false,
      noAudio.errs.join('; '));
    check('无 AudioContext：状态始终降级一致（ctxState=unavailable、musicPlaying=false）',
      noAudio.after.ctxState === 'unavailable' && noAudio.after.unlocked === false && noAudio.after.musicPlaying === false,
      JSON.stringify(noAudio.after));

    // 无音频时点击 UI 也不应抛错
    await pageNo.click('[data-action="sfx-click"]');
    await pageNo.waitForTimeout(500);
    await pageNo.click('#btn-music-start');
    await pageNo.waitForTimeout(500);
    const noUi = await pageNo.evaluate(() => ({ state: window.__audioTest.state(), log: document.querySelector('#log').textContent }));
    check('无 AudioContext：点击试听页按钮安全（unlock 返回 false、不抛错、无音频）',
      noUi.state.ctxState === 'unavailable' && noUi.state.unlocked === false && noUi.state.musicPlaying === false,
      JSON.stringify(noUi.state));
    check('无 AudioContext：测试页全程无 console/page 错误', errorsNo.length === 0, errorsNo.join(' | '));

    /* ---------------- 11. 主页面错误汇总 ---------------- */
    section('11. 页面错误汇总');
    check('主测试页全程无 console.error / pageerror', errors.length === 0, errors.join(' | '));
    check('采样上下文信息', true, SAMPLE_RATE_INFO.join(', '));

  } catch (e) {
    FAILED += 1;
    console.error('\n[FATAL] 自测脚本异常：', e && e.stack ? e.stack : e);
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (browserUi) await browserUi.close(); } catch (_) {}
    try { await new Promise((r) => server.close(r)); } catch (_) {}
  }

  /* ---------------- 汇总 ---------------- */
  const elapsed = ((Date.now() - T0) / 1000).toFixed(1);
  const passed = CHECKS.filter((c) => c.ok).length;
  const failedList = CHECKS.filter((c) => !c.ok);
  console.log('\n' + '═'.repeat(72));
  console.log(`结果：${passed}/${CHECKS.length} 通过 · ${FAILED} 失败 · 用时 ${elapsed}s${QUICK ? '（--quick）' : ''}`);
  if (failedList.length) {
    console.log('失败项：');
    for (const f of failedList) console.log(`  ✗ ${f.name}${f.detail ? '  [' + f.detail + ']' : ''}`);
  } else {
    console.log('全部断言通过。');
  }
  console.log('═'.repeat(72));
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: FAILED === 0, elapsed, results: CHECKS, measurements: summary.measurements }, null, 2));
  }
  process.exitCode = FAILED === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
