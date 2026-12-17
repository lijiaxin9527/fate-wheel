// ============================================================================
// 《命运轮盘：百万召唤》 · 程序化音频模块
// ----------------------------------------------------------------------------
// 纯 WebAudio 合成：没有任何外部音频文件、没有任何 npm 依赖。
// 接口契约见 docs/AUDIO_CONTRACT.md，详细设计与自测结果见 docs/AUDIO.md。
//
// 导出（与契约严格一致）：
//   unlockAudio(), setAudioEnabled(), setSfxEnabled(), setMusicEnabled(),
//   startMusic(), stopMusic(), playSfx(name, opts), getAudioState()
//
// 约定：
//   - 解锁前不创建 AudioContext、不建节点、不发声；playSfx 静默返回。
//   - 任何路径都不向调用方抛异常（内部 try/catch + 兜底返回）。
//   - 主输出结构：各声部 → 总线 → masterGain → 限幅压缩 → 软削波 → destination。
//   - 背景音乐：D 小调、3/4 拍、90 BPM、20 小节 = 40.000 s 无缝循环。
//
// 测试探针：仅当模块加载前 globalThis.__FATE_AUDIO_DEBUG__ 为真时，
// 会在输出链末端串入 AnalyserNode，并挂载 globalThis.__fateAudioDebug（非契约接口）。
// ============================================================================

/* ==========================================================================
 * 0. 常量与无副作用工具
 * ========================================================================== */

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[(Math.random() * arr.length) | 0];
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

/** 常用音高的 MIDI 编号（A4 = 69 = 440 Hz）。 */
const M = {
  C2: 36, D2: 38, E2: 40, F2: 41, G2: 43, A2: 45, Bb2: 46, B2: 47,
  C3: 48, Cs3: 49, D3: 50, E3: 52, F3: 53, Fs3: 54, G3: 55, A3: 57, Bb3: 58, B3: 59,
  C4: 60, Cs4: 61, D4: 62, E4: 64, F4: 65, Fs4: 66, G4: 67, A4: 69, Bb4: 70, B4: 71,
  C5: 72, Cs5: 73, D5: 74, E5: 76, F5: 77, Fs5: 78, G5: 79, A5: 81, Bb5: 82, B5: 83,
  C6: 84, Cs6: 85, D6: 86, E6: 88, F6: 89, Fs6: 90, G6: 91, A6: 93, Bb6: 94, B6: 95,
  C7: 96, D7: 98,
};

/** 主输出电平（契约建议 0.35–0.5，留足 headroom 给限幅器）。 */
const MASTER_LEVEL = 0.45;

/** 背景音乐总线电平（淡入淡出目标；音乐各声部经压缩后再由 MUSIC_MAKEUP 提响）。 */
const MUSIC_LEVEL = 1.0;

/**
 * 音乐总线压缩 + 补偿增益。
 * 重要：Web Audio 1.1 的 DynamicsCompressorNode 默认带自动 makeup gain（Chromium/Safari 已实现；
 * 本机 Chromium 156 实测：thr -24 / ratio 4 / knee 8 → 小信号自动 +9.21 dB）。
 * 因此这里刻意把阈值压低、把外部补偿设为 1.0：
 *   乐器原始混音（musicBus，干声）约 RMS -24 dBFS / 峰值 -4 dBFS（crest ~20 dB，强拍太跳）；
 *   压缩器按约 4:1 压峰值（实测约 -3~-4 dB），自动 makeup 把整体抬回，
 *   最终在 master 0.45 + 限幅器（+2.14 dB 自动 makeup）之后：
 *   约 RMS -23 dBFS、峰值约 -10 dBFS（详见 docs/AUDIO.md 实测表）。
 * 若浏览器不实现自动 makeup（旧版），音乐只会更轻、不会更响/削波，安全降级。
 */
const MUSIC_COMP = { threshold: -24, knee: 8, ratio: 4, attack: 0.006, release: 0.28 };
const MUSIC_MAKEUP = 1.0;

/** 限幅压缩器参数：阈值 -6 dBFS、12:1，接住所有大音效的瞬态。 */
const LIMITER = { threshold: -6, knee: 6, ratio: 12, attack: 0.003, release: 0.18 };

/** 软削波拐点与上限：|x| <= 0.55 完全线性，之后 tanh 收拢，理论上限约 0.855。 */
const SOFT_KNEE = 0.55;
const SOFT_SPAN = 0.36;

/** 背景音乐速度与结构。 */
const BPM = 90;
const BEATS_PER_BAR = 3;
const BARS = 20;
const BEAT_SEC = 60 / BPM;
const BAR_SEC = BEATS_PER_BAR * BEAT_SEC;
const LOOP_LEN = BARS * BAR_SEC; // 40.0 s

/** 单次音效全局并发上限（防止脚本疯狂调用时节点爆炸）。 */
const SFX_TOTAL_MAX = 36;

/** 背景音乐调度：每 90 ms 唤醒一次，提前 0.45 s 排音符。 */
const MUSIC_TICK_MS = 90;
const MUSIC_LOOKAHEAD = 0.45;

const DEBUG = (() => {
  try {
    return typeof globalThis !== 'undefined' && !!globalThis.__FATE_AUDIO_DEBUG__;
  } catch (_) {
    return false;
  }
})();

/* ==========================================================================
 * 1. 模块状态
 * ========================================================================== */

const state = {
  enabled: true,          // 总开关（setAudioEnabled）
  sfx: true,              // 音效开关（setSfxEnabled）
  music: true,            // 音乐开关（setMusicEnabled）
  musicWanted: false,     // startMusic 被调用且未被 stopMusic 取消
  musicPlaying: false,    // 音乐传送带当前是否在跑（= getAudioState().musicPlaying）
  hidden: false,          // 页面是否在后台（后台暂停音乐调度、静音音效）
};

let ctx = null;              // AudioContext（首次 unlockAudio 才创建）
let graph = null;            // 节点图（总线、混响、回声、限幅）
let noiseBuf = null;         // 共享白噪声缓冲（2 s）
let hooksAttached = false;   // 全局手势/可见性监听是否已挂
let audioBroken = false;     // 构造 AudioContext 失败时置真

const sfxActive = Object.create(null); // 每个音效当前活跃声部数
let sfxTotal = 0;
const sfxLastAt = Object.create(null); // minGapMs 用

const musicTransport = {
  running: false,
  timer: null,
  idx: 0,
  loopStart: 0,
  nodes: new Set(),
  stopAt: 0,
};

/* ==========================================================================
 * 2. 环境判断 / 上下文与节点图
 * ========================================================================== */

function hasWebAudio() {
  try {
    return typeof window !== 'undefined' && !!(window.AudioContext || window.webkitAudioContext);
  } catch (_) {
    return false;
  }
}

function isUnlocked() {
  return !!ctx && ctx.state === 'running';
}

const rampWatchdogs = new WeakMap();

/**
 * 总线/主输出平滑淡变（线性斜坡 + 看门狗兜底）。
 * 写法：cancelScheduledValues(0) 清空整条自动化时间线 → setValueAtTime(当前值, now) 锚定
 * → linearRampToValueAtTime(目标, now+sec)。不能只 cancelScheduledValues(now)：
 * Chrome 中更早的自动化事件仍在时间线上，快速反复开关时会让新目标失效（实测会“卡”在旧值）。
 * 看门狗：若浏览器时序异常导致 sec 之后仍未到目标值，则直接落到目标值，保证状态与声音一致。
 * 该卡死现象在本机 Chromium 156 上仅在高负载/长序列后偶发，详见 docs/AUDIO.md。
 */
function rampParam(param, target, seconds) {
  if (!param || !ctx) return;
  try {
    const now = ctx.currentTime;
    const cur = param.value;
    const sec = Math.max(0.012, seconds);
    param.cancelScheduledValues(0);
    param.setValueAtTime(cur, now);
    param.linearRampToValueAtTime(target, now + sec);
    try {
      const old = rampWatchdogs.get(param);
      if (old) clearTimeout(old);
      const timer = setTimeout(() => {
        try {
          if (Math.abs(param.value - target) > 0.03) {
            param.cancelScheduledValues(0);
            param.value = target;
          }
        } catch (_) {}
      }, Math.ceil(sec * 1000) + 120);
      if (timer && typeof timer.unref === 'function') timer.unref();
      rampWatchdogs.set(param, timer);
    } catch (_) {}
  } catch (_) {
    try { param.value = target; } catch (__) { /* ignore */ }
  }
}

function makePanner(pan) {
  try {
    const p = clamp(pan, -1, 1);
    if (Math.abs(p) < 0.01) return null;
    if (typeof ctx.createStereoPanner !== 'function') return null;
    const n = ctx.createStereoPanner();
    n.pan.value = p;
    return n;
  } catch (_) {
    return null;
  }
}

/**
 * 声部收尾：所有 source 结束后，断开整条节点链（让 GC 回收），
 * 另有兜底定时器，防止极端情况下 onended 不触发导致节点泄漏。
 */
function closeOnEnd(nodes, sources, endTime) {
  if (!sources || !sources.length) return;
  let remaining = sources.length;
  let done = false;
  let timer = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (timer) { try { clearTimeout(timer); } catch (_) {} timer = null; }
    for (const n of nodes) {
      if (n) { try { n.disconnect(); } catch (_) {} }
    }
  };
  for (const s of sources) {
    try {
      s.onended = () => {
        remaining -= 1;
        if (remaining <= 0) finish();
      };
    } catch (_) {}
    try {
      s.stop(endTime);
    } catch (_) {
      remaining -= 1;
      if (remaining <= 0) finish();
    }
  }
  try {
    const wait = Math.max(90, (endTime - (ctx ? ctx.currentTime : 0)) * 1000 + 350);
    timer = setTimeout(finish, wait);
  } catch (_) {}
}

function disconnectLater(nodes, seconds) {
  const list = (nodes || []).filter(Boolean);
  if (!list.length) return;
  try {
    const ms = Math.max(30, Math.ceil(seconds * 1000));
    const timer = setTimeout(() => {
      for (const n of list) { try { n.disconnect(); } catch (_) {} }
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch (_) {}
}

/** 2 s 白噪声，所有气声/沙锤/碎裂共用；循环播放 + 随机偏移避免重复感。 */
function getNoiseBuffer() {
  try {
    if (noiseBuf && ctx && noiseBuf.sampleRate === ctx.sampleRate) return noiseBuf;
    const rate = ctx.sampleRate || 44100;
    const len = Math.floor(rate * 2);
    const buf = ctx.createBuffer(1, len, rate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    noiseBuf = buf;
    return buf;
  } catch (_) {
    return null;
  }
}

/** 软削波曲线：小信号完全线性，大信号平滑收拢，防止任何情况下硬削波。 */
function makeSoftCurve() {
  const n = 2049;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const a = Math.abs(x);
    if (a <= SOFT_KNEE) {
      curve[i] = x;
    } else {
      const y = SOFT_KNEE + SOFT_SPAN * Math.tanh((a - SOFT_KNEE) / SOFT_SPAN);
      curve[i] = x < 0 ? -y : y;
    }
  }
  return curve;
}

/** 生成混响脉冲响应：低通白噪声 × 指数衰减，带 12 ms 预延迟，约 1.8 s 厅堂尾音。 */
function makeImpulse(seconds) {
  const rate = ctx.sampleRate || 44100;
  const len = Math.max(1, Math.floor(rate * seconds));
  const buf = ctx.createBuffer(2, len, rate);
  const pre = Math.floor(rate * 0.012);
  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const env = Math.pow(1 - t, 2.6) * (i < pre ? i / pre : 1);
      const white = Math.random() * 2 - 1;
      lp += (white - lp) * 0.32; // 一阶低通，约 2 kHz 处滚降，避免刺耳白噪混响
      data[i] = lp * env;
    }
  }
  return buf;
}

function buildGraph() {
  const c = ctx;
  const g = {};

  // 主输出链：master → 限幅 → 软削波 → (测试探针) → destination
  g.master = c.createGain();
  g.master.gain.value = 0;

  g.limiter = c.createDynamicsCompressor();
  try {
    g.limiter.threshold.value = LIMITER.threshold;
    g.limiter.knee.value = LIMITER.knee;
    g.limiter.ratio.value = LIMITER.ratio;
    g.limiter.attack.value = LIMITER.attack;
    g.limiter.release.value = LIMITER.release;
  } catch (_) {}

  g.softClip = c.createWaveShaper();
  g.softClip.curve = makeSoftCurve();
  try { g.softClip.oversample = '2x'; } catch (_) {}

  g.master.connect(g.limiter);
  g.limiter.connect(g.softClip);
  if (DEBUG) {
    g.analyser = c.createAnalyser();
    g.analyser.fftSize = 4096;
    g.analyser.smoothingTimeConstant = 0;
    g.softClip.connect(g.analyser);
    g.analyser.connect(c.destination);
  } else {
    g.softClip.connect(c.destination);
  }

  // 音效总线（独立静音用）
  g.sfxBus = c.createGain();
  g.sfxBus.gain.value = state.sfx ? 1 : 0;
  g.sfxBus.connect(g.master);

  // 音乐总线：淡入淡出 → 总线压缩 → 补偿增益 → master
  g.musicBus = c.createGain();
  g.musicBus.gain.value = 0;
  g.musicComp = c.createDynamicsCompressor();
  try {
    g.musicComp.threshold.value = MUSIC_COMP.threshold;
    g.musicComp.knee.value = MUSIC_COMP.knee;
    g.musicComp.ratio.value = MUSIC_COMP.ratio;
    g.musicComp.attack.value = MUSIC_COMP.attack;
    g.musicComp.release.value = MUSIC_COMP.release;
  } catch (_) {}
  g.musicPost = c.createGain();
  g.musicPost.gain.value = MUSIC_MAKEUP;
  g.musicBus.connect(g.musicComp);
  g.musicComp.connect(g.musicPost);
  g.musicPost.connect(g.master);

  // 混响：共用同一份脉冲响应，但音乐与音效各用一只 ConvolverNode。
  // 这样 setSfxEnabled(false) 可以立即切掉音效干声与混响尾音，而音乐混响不受影响；
  // 音乐/音效的混响尾音也可分别回收。
  const ir = makeImpulse(1.8);

  // 音乐混响：musicPost → musicWet → reverb → reverbReturn → master
  g.reverb = c.createConvolver();
  try {
    g.reverb.buffer = ir;
    g.reverb.normalize = true;
  } catch (_) {}
  g.reverbReturn = c.createGain();
  g.reverbReturn.gain.value = 0.85;
  g.reverb.connect(g.reverbReturn);
  g.reverbReturn.connect(g.master);

  // 音乐混响发送（post-fade / post-makeup，音乐停时发送也归零）
  g.musicWet = c.createGain();
  g.musicWet.gain.value = 0.3;
  g.musicPost.connect(g.musicWet);
  g.musicWet.connect(g.reverb);

  // 音效混响：sfxWetIn → sfxVerb → sfxVerbReturn → master（随 sfx 开关一起淡出）
  g.sfxWetIn = c.createGain();
  g.sfxWetIn.gain.value = state.sfx ? 1 : 0;
  g.sfxVerb = c.createConvolver();
  try {
    g.sfxVerb.buffer = ir;
    g.sfxVerb.normalize = true;
  } catch (_) {}
  g.sfxVerbReturn = c.createGain();
  g.sfxVerbReturn.gain.value = state.sfx ? 0.8 : 0;
  g.sfxWetIn.connect(g.sfxVerb);
  g.sfxVerb.connect(g.sfxVerbReturn);
  g.sfxVerbReturn.connect(g.master);

  // 音乐盒回声：delay 0.333 s（八分音符），反馈 0.27，低通 2300 Hz
  g.echoIn = c.createGain();
  g.echoIn.gain.value = 0.9;
  g.echoDelay = c.createDelay(1.0);
  g.echoDelay.delayTime.value = BEAT_SEC * 0.5;
  g.echoFilter = c.createBiquadFilter();
  g.echoFilter.type = 'lowpass';
  g.echoFilter.frequency.value = 2300;
  g.echoFilter.Q.value = 0.4;
  g.echoFb = c.createGain();
  g.echoFb.gain.value = 0.27;
  g.echoWet = c.createGain();
  g.echoWet.gain.value = 0.24;
  g.echoIn.connect(g.echoDelay);
  g.echoDelay.connect(g.echoFilter);
  g.echoFilter.connect(g.echoFb);
  g.echoFb.connect(g.echoDelay);
  g.echoFilter.connect(g.echoWet);
  g.echoWet.connect(g.musicBus);

  graph = g;
}

/** 解除阻塞式 resume：最多等 400 ms，避免无手势时 unlockAudio 永远挂起。 */
function resumeCtx() {
  return new Promise((resolve) => {
    if (!ctx || ctx.state === 'running' || ctx.state === 'closed') { resolve(); return; }
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    try {
      const p = ctx.resume();
      if (p && typeof p.then === 'function') p.then(finish, finish);
      else finish();
    } catch (_) {
      finish();
    }
    try { setTimeout(finish, 400); } catch (_) { finish(); }
  });
}

/* ==========================================================================
 * 3. 合成基元（SFX 与音乐共用）
 * ========================================================================== */

/**
 * 单个衰减振荡器（最常用的“音头”）。
 * 包络：0 → attack 到 peak → (hold) → 指数衰减到 0.0001。
 * 返回 osc（已 start / 已排 stop / 已挂自动断开）。
 */
function ping(dest, t, o = {}) {
  if (!ctx || !dest) return null;
  const {
    f = 440, type = 'sine', gain = 0.1, attack = 0.004, hold = 0, decay = 0.25,
    detune = 0, glideTo = 0, glideTime = 0.1, pan = 0, lowpass = 0, highpass = 0,
    q = 0.6, pool = null,
  } = o;
  try {
    const osc = ctx.createOscillator();
    osc.type = type;
    const f0 = Math.max(1, f);
    try {
      osc.frequency.setValueAtTime(f0, t);
      if (glideTo && glideTo !== f0) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(1, glideTo), t + Math.max(0.01, glideTime));
      }
    } catch (_) { osc.frequency.value = f0; }
    if (detune) { try { osc.detune.setValueAtTime(detune, t); } catch (_) {} }

    const g = ctx.createGain();
    const peak = Math.max(0.0003, gain);
    const atk = Math.max(0.001, attack);
    let end = t + atk + decay;
    try {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + atk);
      if (hold > 0) {
        g.gain.setValueAtTime(peak, t + atk + hold);
        end = t + atk + hold + decay;
      }
      g.gain.exponentialRampToValueAtTime(0.0001, end);
    } catch (_) { g.gain.value = peak; }

    const nodes = [osc, g];
    let prev = osc;
    if (highpass) {
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.setValueAtTime(Math.max(20, highpass), t);
      hp.Q.value = q;
      prev.connect(hp);
      prev = hp;
      nodes.push(hp);
    }
    if (lowpass) {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(Math.max(40, lowpass), t);
      lp.Q.value = q;
      prev.connect(lp);
      prev = lp;
      nodes.push(lp);
    }
    prev.connect(g);
    let tail = g;
    if (pan) {
      const p = makePanner(pan);
      if (p) { g.connect(p); tail = p; nodes.push(p); }
    }
    tail.connect(dest);
    osc.start(t);
    closeOnEnd(nodes, [osc], end + 0.03);
    if (pool) pool.push(osc);
    return osc;
  } catch (_) {
    return null;
  }
}

/**
 * 噪声打击/气声：共享白噪声 → 滤波器（可扫频）→ 包络 → pan → dest。
 */
function noiseHit(dest, t, o = {}) {
  if (!ctx || !dest) return null;
  const {
    gain = 0.1, attack = 0.002, hold = 0, decay = 0.12, type = 'bandpass',
    freq = 2000, freqTo = 0, freqTime = 0.2, q = 1, pan = 0, rate = 1, pool = null,
  } = o;
  try {
    const buf = getNoiseBuffer();
    if (!buf) return null;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    try { src.playbackRate.value = clamp(rate, 0.25, 4); } catch (_) {}
    const bufDur = buf.duration || 2;
    const offset = Math.random() * Math.max(0.01, bufDur - 0.08);

    const filter = ctx.createBiquadFilter();
    filter.type = type;
    const f0 = Math.max(20, freq);
    filter.frequency.setValueAtTime(f0, t);
    filter.Q.value = q;
    if (freqTo && freqTo !== f0) {
      try {
        filter.frequency.exponentialRampToValueAtTime(Math.max(20, freqTo), t + Math.max(0.01, freqTime || (attack + hold + decay)));
      } catch (_) {}
    }

    const g = ctx.createGain();
    const peak = Math.max(0.0003, gain);
    const atk = Math.max(0.001, attack);
    let end = t + atk + decay;
    try {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + atk);
      if (hold > 0) {
        g.gain.setValueAtTime(peak, t + atk + hold);
        end = t + atk + hold + decay;
      }
      g.gain.exponentialRampToValueAtTime(0.0001, end);
    } catch (_) { g.gain.value = peak; }

    const nodes = [src, filter, g];
    src.connect(filter);
    filter.connect(g);
    let tail = g;
    if (pan) {
      const p = makePanner(pan);
      if (p) { g.connect(p); tail = p; nodes.push(p); }
    }
    tail.connect(dest);
    src.start(t, offset);
    closeOnEnd(nodes, [src], end + 0.04);
    if (pool) pool.push(src);
    return src;
  } catch (_) {
    return null;
  }
}

/**
 * 暖金铃：一组非谐泛音 + 极短的槌击噪声。
 * 泛音比 1 : 2 : 3 : 4.2 : 5.4，越高衰减越快；整体偏暖，不刺耳。
 */
function bell(dest, t, o = {}) {
  if (!ctx || !dest) return null;
  const {
    f = 880, gain = 0.12, decay = 1.0, pan = 0, detune = 0, bright = 1, pool = null,
  } = o;
  const parts = [
    [1.0, 1.0, 1.0],
    [2.0, 0.34 * bright, 0.62],
    [3.0, 0.14 * bright, 0.42],
    [4.2, 0.075 * bright, 0.26],
    [5.4, 0.035 * bright, 0.16],
  ];
  for (const [ratio, pg, dm] of parts) {
    ping(dest, t, {
      f: f * ratio,
      type: 'sine',
      gain: gain * pg,
      attack: 0.004,
      decay: Math.max(0.05, decay * dm),
      detune: detune + (ratio > 1 ? ratio * 1.3 : 0),
      pan,
      pool,
    });
  }
  // 小槌触感：极短高通噪声
  noiseHit(dest, t, {
    gain: gain * 0.16,
    attack: 0.001,
    decay: 0.018,
    type: 'highpass',
    freq: Math.min(7200, Math.max(1800, f * 3.2)),
    q: 0.7,
    pan,
    pool,
  });
  return null;
}

/** 竖琴/拨弦：三角波 + 基频正弦 + 二次/三次泛音 + 轻拨片噪声。 */
function harp(dest, t, o = {}) {
  if (!ctx || !dest) return null;
  const { f = 587, gain = 0.1, decay = 0.6, pan = 0, pool = null } = o;
  ping(dest, t, { f, type: 'triangle', gain: gain * 0.75, attack: 0.004, decay, pan, pool });
  ping(dest, t, { f, type: 'sine', gain: gain * 0.55, attack: 0.003, decay: decay * 0.8, pan, pool });
  ping(dest, t, { f: f * 2, type: 'sine', gain: gain * 0.22, attack: 0.003, decay: decay * 0.45, pan, pool });
  ping(dest, t, { f: f * 3.01, type: 'sine', gain: gain * 0.06, attack: 0.002, decay: decay * 0.25, pan, pool });
  noiseHit(dest, t, { gain: gain * 0.11, attack: 0.001, decay: 0.012, type: 'highpass', freq: 3000, pan, pool });
  return null;
}

/** 金币/筹码碰撞：非谐金属泛音 + 轻噪声起音。 */
function coin(dest, t, o = {}) {
  if (!ctx || !dest) return null;
  const { base = 2600, gain = 0.09, pan = 0, pool = null } = o;
  const parts = [
    [1.0, 1.0, 0.115],
    [1.47, 0.62, 0.085],
    [1.94, 0.4, 0.06],
    [2.62, 0.22, 0.045],
  ];
  for (const [ratio, pg, decay] of parts) {
    ping(dest, t, { f: base * ratio, type: 'sine', gain: gain * pg, attack: 0.0012, decay, pan, pool });
  }
  noiseHit(dest, t, {
    gain: gain * 0.4, attack: 0.001, decay: 0.018, type: 'bandpass',
    freq: Math.min(7200, base * 1.9), q: 1.5, pan, pool,
  });
  return null;
}

/**
 * 铜管/号角：两把失谐锯齿 + 三角波 → 低通（起音时扫开）→ 包络 → 颤音。
 * 低通把锯齿的毛刺磨掉，得到温暖的小号/圆号感。
 */
function brass(dest, t, o = {}) {
  if (!ctx || !dest) return null;
  const {
    f = 440, gain = 0.12, attack = 0.03, hold = 0.12, decay = 0.22,
    pan = 0, vib = 5, vibDepth = 5, cutoff = 1900, pool = null,
  } = o;
  try {
    const atk = Math.max(0.005, attack);
    const env = ctx.createGain();
    const peak = Math.max(0.0005, gain);
    let end = t + atk + decay;
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + atk);
    if (hold > 0) {
      env.gain.setValueAtTime(peak, t + atk + hold);
      end = t + atk + hold + decay;
    }
    env.gain.exponentialRampToValueAtTime(0.0001, end);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.Q.value = 0.9;
    const cut = Math.max(300, cutoff);
    filter.frequency.setValueAtTime(Math.max(250, cut * 0.42), t);
    filter.frequency.exponentialRampToValueAtTime(cut, t + Math.min(0.09, atk + 0.03));
    filter.connect(env);

    const o1 = ctx.createOscillator();
    o1.type = 'sawtooth';
    o1.frequency.setValueAtTime(f, t);
    const o2 = ctx.createOscillator();
    o2.type = 'sawtooth';
    o2.frequency.setValueAtTime(f, t);
    o2.detune.setValueAtTime(5, t);
    const o3 = ctx.createOscillator();
    o3.type = 'triangle';
    o3.frequency.setValueAtTime(f, t);
    o3.detune.setValueAtTime(-4, t);

    const g1 = ctx.createGain(); g1.gain.value = 0.42;
    const g2 = ctx.createGain(); g2.gain.value = 0.42;
    const g3 = ctx.createGain(); g3.gain.value = 0.36;
    o1.connect(g1); o2.connect(g2); o3.connect(g3);
    g1.connect(filter); g2.connect(filter); g3.connect(filter);

    const nodes = [o1, o2, o3, g1, g2, g3, filter, env];
    const sources = [o1, o2, o3];
    if (vib > 0 && vibDepth > 0) {
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.setValueAtTime(vib, t);
      const lg = ctx.createGain();
      lg.gain.setValueAtTime(vibDepth, t);
      lfo.connect(lg);
      lg.connect(o1.detune);
      lg.connect(o2.detune);
      lfo.start(t + 0.03);
      nodes.push(lfo, lg);
      sources.push(lfo);
    }

    let tail = env;
    if (pan) {
      const p = makePanner(pan);
      if (p) { env.connect(p); tail = p; nodes.push(p); }
    }
    tail.connect(dest);
    for (const osc of [o1, o2, o3]) osc.start(t);
    closeOnEnd(nodes, sources, end + 0.07);
    if (pool) pool.push(...sources);
    return sources;
  } catch (_) {
    return null;
  }
}

/** 低频冲击/鼓：正弦下滑。 */
function thump(dest, t, o = {}) {
  const {
    f0 = 78, f1 = 44, gain = 0.2, attack = 0.005, decay = 0.2, glideTime = 0.1,
    pan = 0, lowpass = 0, pool = null,
  } = o;
  return ping(dest, t, { f: f0, glideTo: f1, glideTime, type: 'sine', gain, attack, decay, pan, lowpass, pool });
}

/** 软底鼓：正弦下滑 + 一点低通噪声。 */
function kickDrum(dest, t, o = {}) {
  const { gain = 0.15, vel = 1, pool = null } = o;
  thump(dest, t, { f0: 92, f1: 46, glideTime: 0.09, gain: gain * vel, attack: 0.006, decay: 0.16, pool });
  noiseHit(dest, t, { gain: gain * vel * 0.28, attack: 0.002, decay: 0.025, type: 'lowpass', freq: 260, q: 0.5, pool });
}

/** 木块/拨片：短促正弦 + 高频泛音 + 带通噪声。 */
function woodblock(dest, t, o = {}) {
  const { f = 760, gain = 0.06, pan = 0, decay = 0.045, pool = null, noise = 1 } = o;
  ping(dest, t, { f, type: 'sine', gain, attack: 0.0018, decay, pan, pool });
  ping(dest, t, { f: f * 1.92, type: 'sine', gain: gain * 0.35, attack: 0.0012, decay: decay * 0.55, pan, pool });
  if (noise) {
    noiseHit(dest, t, {
      gain: gain * 0.55, attack: 0.001, decay: decay * 0.6, type: 'bandpass',
      freq: f * 2.8, q: 2.0, pan, pool,
    });
  }
}

/** 沙锤：带通噪声短促“恰”。 */
function shaker(dest, t, o = {}) {
  const { gain = 0.035, pan = 0, decay = 0.055, freq = 6400, pool = null } = o;
  noiseHit(dest, t, { gain, attack: 0.006, decay, type: 'bandpass', freq, q: 1.5, pan, pool });
  noiseHit(dest, t, { gain: gain * 0.4, attack: 0.004, decay: decay * 1.5, type: 'highpass', freq: freq * 0.75, q: 0.7, pan, pool });
}

/* ==========================================================================
 * 4. 音效（SFX）：22 个命名音效 + 一个统一入口
 * ========================================================================== */

/**
 * 每个音效定义：
 *   dur       基准时长（秒，最长声部；用于并发回收定时器）
 *   dry/wet   干声/混响发送比例
 *   max       同名并发上限
 *   stagger   多次叠加时的微量错开（秒），避免完全同相叠加
 *   minGapMs  最小触发间隔（毫秒，防连点刷屏）
 *   build(t, out, o)  合成函数；o = { vol, pitch, rate, pf, fm, tm }
 *      o.fm：频率缩放（半音 × 速率）；o.tm：时间缩放（1/速率）
 */
const SFX_DEFS = {
  /* 入席/继续：温暖金铃 + 布帘拉开的气声 */
  start: {
    dur: 2.1, dry: 1, wet: 0.36, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 布帘：左右两股由低到高的气声
      noiseHit(out, t, { gain: 0.13 * v, attack: d(0.22), hold: d(0.04), decay: d(0.55), type: 'bandpass', freq: 320 * o.fm, freqTo: 1700 * o.fm, freqTime: d(0.7), q: 0.85, pan: -0.32 });
      noiseHit(out, t + d(0.04), { gain: 0.08 * v, attack: d(0.24), hold: d(0.02), decay: d(0.48), type: 'bandpass', freq: 1300 * o.fm, freqTo: 3600 * o.fm, freqTime: d(0.6), q: 1.0, pan: 0.32 });
      // 低音托底
      ping(out, t + d(0.05), { f: f(M.D3), type: 'sine', gain: 0.2 * v, attack: d(0.01), hold: d(0.03), decay: d(0.35), lowpass: 260 * o.fm });
      // 金铃上行 A4-D5-A5-D6（轻琶音，主铃落在 A5）
      bell(out, t + d(0.08), { f: f(M.A4), gain: 0.07 * v, decay: d(0.9), pan: -0.15 });
      bell(out, t + d(0.13), { f: f(M.D5), gain: 0.12 * v, decay: d(1.1), pan: -0.05 });
      bell(out, t + d(0.19), { f: f(M.A5), gain: 0.15 * v, decay: d(1.35), pan: 0.1 });
      bell(out, t + d(0.27), { f: f(M.D6), gain: 0.1 * v, decay: d(1.5), pan: 0.22 });
      noiseHit(out, t + d(0.19), { gain: 0.03 * v, attack: 0.001, decay: d(0.02), type: 'highpass', freq: 5200 * o.fm, q: 0.7, pan: 0.1 });
      // 温柔的中音铺底
      ping(out, t + d(0.22), { f: f(M.D4), type: 'triangle', gain: 0.05 * v, attack: d(0.06), hold: d(0.1), decay: d(0.55), lowpass: 700 * o.fm });
    },
  },

  /* 普通按钮 / 筹码选择：短促木头/金属轻击 */
  click: {
    dur: 0.24, dry: 1, wet: 0.07, max: 5, stagger: 0.006,
    build(t, out, o) {
      const v = o.vol;
      const d = (s) => s * o.tm;
      const j = Math.pow(2, rand(-0.5, 0.5) / 12); // 轻微音高抖动
      const base = 560 * j * o.fm;
      ping(out, t, { f: base, type: 'sine', gain: 0.16 * v, attack: 0.002, decay: d(0.05), lowpass: 2200 * o.fm });
      ping(out, t, { f: base * 2, type: 'triangle', gain: 0.065 * v, attack: 0.0015, decay: d(0.035) });
      ping(out, t, { f: base * 4.2, type: 'sine', gain: 0.035 * v, attack: 0.001, decay: d(0.022) });
      noiseHit(out, t, { gain: 0.055 * v, attack: 0.001, decay: d(0.022), type: 'bandpass', freq: 2900 * o.fm, q: 1.2, pan: rand(-0.12, 0.12) });
    },
  },

  /* 金币不足 / 不可购买：低沉闷响，不刺耳 */
  deny: {
    dur: 0.55, dry: 1, wet: 0.12, max: 3,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      ping(out, t, { f: 118 * o.fm, glideTo: 82 * o.fm, glideTime: d(0.12), type: 'sine', gain: 0.34 * v, attack: 0.006, decay: d(0.2), lowpass: 320 * o.fm });
      noiseHit(out, t, { gain: 0.12 * v, attack: 0.004, decay: d(0.1), type: 'lowpass', freq: 240 * o.fm, q: 0.6 });
      // 闷闷的两声下行 "不行"
      ping(out, t + d(0.06), { f: f(M.G2), type: 'triangle', gain: 0.11 * v, attack: 0.01, hold: d(0.03), decay: d(0.18), lowpass: 300 * o.fm });
      ping(out, t + d(0.17), { f: f(M.F2), type: 'triangle', gain: 0.1 * v, attack: 0.01, hold: d(0.02), decay: d(0.22), lowpass: 280 * o.fm });
    },
  },

  /* 开始转动：约 0.7s 的加速气流 / 上扬呼哨 */
  spin: {
    dur: 0.95, dry: 1, wet: 0.2, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const d = (s) => s * o.tm;
      noiseHit(out, t, { gain: 0.15 * v, attack: d(0.2), hold: d(0.08), decay: d(0.38), type: 'bandpass', freq: 300 * o.fm, freqTo: 2100 * o.fm, freqTime: d(0.62), q: 0.8, pan: -0.35 });
      noiseHit(out, t + d(0.03), { gain: 0.13 * v, attack: d(0.22), hold: d(0.08), decay: d(0.35), type: 'bandpass', freq: 480 * o.fm, freqTo: 2700 * o.fm, freqTime: d(0.58), q: 0.9, pan: 0.35 });
      // 上扬的呼哨（正弦滑音，避免哨音刺耳）
      ping(out, t, { f: 290 * o.fm, glideTo: 760 * o.fm, glideTime: d(0.58), type: 'sine', gain: 0.075 * v, attack: d(0.14), hold: d(0.16), decay: d(0.28), pan: -0.1 });
      ping(out, t + d(0.05), { f: 440 * o.fm, glideTo: 1180 * o.fm, glideTime: d(0.5), type: 'triangle', gain: 0.035 * v, attack: d(0.18), hold: d(0.12), decay: d(0.24), lowpass: 2200 * o.fm, pan: 0.15 });
      // 轮盘的低沉转动
      ping(out, t, { f: 78 * o.fm, type: 'sine', gain: 0.16 * v, attack: d(0.12), hold: d(0.25), decay: d(0.35), lowpass: 180 * o.fm });
      // 加速的小棘轮
      for (let i = 0; i < 5; i++) {
        const tt = t + d(0.1 + i * 0.11);
        ping(out, tt, { f: (900 + i * 110) * o.fm, type: 'sine', gain: 0.028 * v, attack: 0.0015, decay: d(0.018), pan: -0.2 + i * 0.1 });
      }
    },
  },

  /* 轮盘每跨一格：清脆木鱼/拨片「嗒」；轻、可叠放；随 main 的 rate/pitch 变化 */
  tick: {
    dur: 0.12, dry: 1, wet: 0.05, max: 6, stagger: 0.009,
    build(t, out, o) {
      const v = o.vol;
      const d = (s) => s * o.tm;
      const j = Math.pow(2, rand(-0.65, 0.65) / 12);
      const base = 1180 * j * o.fm;
      ping(out, t, { f: base, type: 'sine', gain: 0.105 * v, attack: 0.0015, decay: d(0.032), lowpass: 4200 * o.fm });
      ping(out, t, { f: base * 2.02, type: 'triangle', gain: 0.04 * v, attack: 0.0012, decay: d(0.022) });
      ping(out, t, { f: base * 3.1, type: 'sine', gain: 0.02 * v, attack: 0.001, decay: d(0.014) });
      noiseHit(out, t, { gain: 0.05 * v, attack: 0.001, decay: d(0.016), type: 'bandpass', freq: 3100 * o.fm, q: 2.4, pan: rand(-0.16, 0.16) });
    },
  },

  /* 落金币格：金币碰撞 + 小铃，明亮 */
  'land-coin': {
    dur: 0.95, dry: 1, wet: 0.25, max: 3,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      ping(out, t, { f: 150 * o.fm, glideTo: 92 * o.fm, glideTime: d(0.08), type: 'sine', gain: 0.17 * v, attack: 0.004, decay: d(0.12), lowpass: 320 * o.fm });
      coin(out, t + d(0.01), { base: 2620 * o.fm, gain: 0.085 * v, pan: -0.28 });
      coin(out, t + d(0.075), { base: 3180 * o.fm, gain: 0.07 * v, pan: 0.3 });
      coin(out, t + d(0.145), { base: 2360 * o.fm, gain: 0.065 * v, pan: 0.02 });
      bell(out, t + d(0.04), { f: f(M.D6), gain: 0.085 * v, decay: d(0.55), pan: -0.12 });
      bell(out, t + d(0.1), { f: f(M.A6), gain: 0.045 * v, decay: d(0.42), pan: 0.18 });
      noiseHit(out, t + d(0.06), { gain: 0.028 * v, attack: d(0.02), decay: d(0.22), type: 'highpass', freq: 5600 * o.fm, q: 0.7, pan: 0.2 });
    },
  },

  /* 落召唤格：魔法铃/竖琴上行小动机 + 卡片弹出感 */
  'land-summon': {
    dur: 1.65, dry: 1, wet: 0.4, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      const seq = [[M.D5, 0.0, 0.1], [M.F5, 0.07, 0.085], [M.A5, 0.14, 0.09], [M.D6, 0.21, 0.1], [M.F6, 0.29, 0.075]];
      seq.forEach(([m, at, g], i) => harp(out, t + d(at), { f: f(m), gain: g * v, decay: d(0.62), pan: -0.3 + i * 0.15 }));
      // 卡片弹出：轻"啪" + 气声
      noiseHit(out, t + d(0.24), { gain: 0.075 * v, attack: d(0.01), hold: d(0.02), decay: d(0.12), type: 'bandpass', freq: 1100 * o.fm, freqTo: 3600 * o.fm, freqTime: d(0.12), q: 1.0, pan: 0.1 });
      ping(out, t + d(0.24), { f: 190 * o.fm, glideTo: 100 * o.fm, glideTime: d(0.07), type: 'sine', gain: 0.13 * v, attack: 0.004, decay: d(0.1), lowpass: 380 * o.fm });
      bell(out, t + d(0.3), { f: f(M.A5), gain: 0.075 * v, decay: d(0.9), pan: 0.15 });
      bell(out, t + d(0.36), { f: f(M.D6), gain: 0.09 * v, decay: d(1.0), pan: -0.1 });
      noiseHit(out, t + d(0.3), { gain: 0.032 * v, attack: d(0.06), decay: d(0.45), type: 'highpass', freq: 5200 * o.fm, q: 0.7, pan: -0.2 });
      // 温柔底垫
      ping(out, t + d(0.02), { f: f(M.D3), type: 'triangle', gain: 0.07 * v, attack: d(0.08), hold: d(0.12), decay: d(0.6), lowpass: 420 * o.fm });
      ping(out, t + d(0.02), { f: f(M.A3), type: 'sine', gain: 0.05 * v, attack: d(0.08), hold: d(0.12), decay: d(0.55), lowpass: 520 * o.fm });
    },
  },

  /* 落命运之眼：华丽的大奖小号/钟琴琶音 + 低频冲击（约 1–1.5s） */
  'land-jackpot': {
    dur: 2.1, dry: 1, wet: 0.46, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 低频冲击
      ping(out, t, { f: 72 * o.fm, glideTo: 42 * o.fm, glideTime: d(0.16), type: 'sine', gain: 0.5 * v, attack: 0.005, hold: d(0.02), decay: d(0.45), lowpass: 150 * o.fm });
      noiseHit(out, t, { gain: 0.15 * v, attack: 0.004, decay: d(0.22), type: 'lowpass', freq: 200 * o.fm, q: 0.6 });
      // 小号号角动机 A4-D5-F5-A5-D6
      const fan = [[M.A4, 0.0, 0.1, 0.16], [M.D5, 0.11, 0.11, 0.14], [M.F5, 0.23, 0.11, 0.12], [M.A5, 0.35, 0.12, 0.16], [M.D6, 0.5, 0.28, 0.13]];
      fan.forEach(([m, at, hold, g], i) => brass(out, t + d(at), { f: f(m), gain: g * v, attack: 0.025, hold: d(hold), decay: d(0.22), pan: -0.12 + i * 0.06 }));
      // 钟琴琶音
      const glk = [M.D5, M.F5, M.A5, M.D6, M.F6, M.A6, M.D6, M.A6];
      glk.forEach((m, i) => bell(out, t + d(0.1 + i * 0.052), { f: f(m), gain: (i === 5 ? 0.1 : 0.075) * v, decay: d(0.8), pan: -0.35 + (i % 4) * 0.22 }));
      // 金币雨
      for (let i = 0; i < 4; i++) {
        coin(out, t + d(0.42 + i * 0.11), { base: (2500 + i * 240) * o.fm, gain: 0.045 * v, pan: rand(-0.4, 0.4) });
      }
      // 亮片与尾音
      noiseHit(out, t + d(0.12), { gain: 0.05 * v, attack: d(0.16), hold: d(0.06), decay: d(0.75), type: 'bandpass', freq: 3600 * o.fm, freqTo: 7200 * o.fm, freqTime: d(0.8), q: 0.8, pan: 0.28 });
      bell(out, t + d(0.52), { f: f(M.D6), gain: 0.075 * v, decay: d(1.2), pan: 0.1 });
      bell(out, t + d(0.52), { f: f(M.A6), gain: 0.05 * v, decay: d(1.0), pan: -0.12 });
    },
  },

  /* 落凶格：下行滑音 / 闷鼓 / 玻璃裂感（不恐怖尖叫） */
  'land-trap': {
    dur: 1.35, dry: 1, wet: 0.28, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 玻璃裂：短促高频颗粒（带通 + 高 Q，音量克制）
      noiseHit(out, t, { gain: 0.055 * v, attack: 0.001, decay: d(0.03), type: 'bandpass', freq: 4300 * o.fm, q: 3.2, pan: -0.22 });
      noiseHit(out, t + d(0.05), { gain: 0.045 * v, attack: 0.001, decay: d(0.025), type: 'bandpass', freq: 5600 * o.fm, q: 3.8, pan: 0.26 });
      noiseHit(out, t + d(0.12), { gain: 0.035 * v, attack: 0.001, decay: d(0.035), type: 'bandpass', freq: 4900 * o.fm, q: 3.0, pan: 0.05 });
      noiseHit(out, t + d(0.02), { gain: 0.025 * v, attack: 0.004, decay: d(0.16), type: 'highpass', freq: 6500 * o.fm, q: 0.7, pan: 0 });
      // 下行滑音：E4 → Bb3（三全音，阴暗但不尖叫）
      ping(out, t + d(0.02), { f: f(M.E4), glideTo: f(M.Bb3), glideTime: d(0.52), type: 'triangle', gain: 0.15 * v, attack: d(0.03), hold: d(0.12), decay: d(0.48), lowpass: 1200 * o.fm, pan: -0.1 });
      ping(out, t + d(0.02), { f: f(M.E4) * 0.5, glideTo: f(M.Bb3) * 0.5, glideTime: d(0.52), type: 'sawtooth', gain: 0.07 * v, attack: d(0.04), hold: d(0.1), decay: d(0.42), lowpass: 420 * o.fm, pan: 0.1 });
      // 闷鼓
      ping(out, t, { f: 112 * o.fm, glideTo: 62 * o.fm, glideTime: d(0.12), type: 'sine', gain: 0.28 * v, attack: 0.004, hold: d(0.02), decay: d(0.24), lowpass: 300 * o.fm });
      noiseHit(out, t, { gain: 0.09 * v, attack: 0.003, decay: d(0.12), type: 'lowpass', freq: 220 * o.fm, q: 0.6 });
      // 结尾小二度低音，余味不安
      ping(out, t + d(0.34), { f: f(M.A2), type: 'triangle', gain: 0.1 * v, attack: d(0.05), hold: d(0.15), decay: d(0.45), lowpass: 320 * o.fm });
      ping(out, t + d(0.36), { f: f(M.Bb2), type: 'triangle', gain: 0.085 * v, attack: d(0.05), hold: d(0.15), decay: d(0.45), lowpass: 320 * o.fm });
    },
  },

  /* 押上再转：筹码滑向桌中央 + 心跳/鼓点，紧张上扬 */
  push: {
    dur: 1.2, dry: 1, wet: 0.22, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 筹码滑动
      noiseHit(out, t, { gain: 0.11 * v, attack: d(0.07), hold: d(0.08), decay: d(0.24), type: 'bandpass', freq: 750 * o.fm, freqTo: 2300 * o.fm, freqTime: d(0.36), q: 1.1, pan: -0.2 });
      for (let i = 0; i < 4; i++) {
        const tt = t + d(0.02 + i * 0.065);
        ping(out, tt, { f: (1450 + i * 90) * o.fm, type: 'sine', gain: (0.05 - i * 0.006) * v, attack: 0.0015, decay: d(0.03), pan: -0.25 + i * 0.12 });
        noiseHit(out, tt, { gain: 0.022 * v, attack: 0.001, decay: d(0.014), type: 'bandpass', freq: 3400 * o.fm, q: 2.0, pan: -0.2 + i * 0.1 });
      }
      // 心跳两下
      ping(out, t + d(0.2), { f: 74 * o.fm, glideTo: 44 * o.fm, glideTime: d(0.1), type: 'sine', gain: 0.34 * v, attack: 0.005, decay: d(0.2), lowpass: 160 * o.fm });
      ping(out, t + d(0.4), { f: 68 * o.fm, glideTo: 42 * o.fm, glideTime: d(0.1), type: 'sine', gain: 0.4 * v, attack: 0.005, decay: d(0.24), lowpass: 160 * o.fm });
      // 上扬的紧张弦音 D3→A3 / A3→E4
      ping(out, t + d(0.12), { f: f(M.D3), glideTo: f(M.A3), glideTime: d(0.48), type: 'triangle', gain: 0.09 * v, attack: d(0.16), hold: d(0.12), decay: d(0.22), lowpass: 900 * o.fm, pan: 0.15 });
      ping(out, t + d(0.12), { f: f(M.A3), glideTo: f(M.E4), glideTime: d(0.48), type: 'sine', gain: 0.045 * v, attack: d(0.2), hold: d(0.1), decay: d(0.2), pan: 0.25 });
      // 推出去的落点
      ping(out, t + d(0.64), { f: 86 * o.fm, glideTo: 46 * o.fm, glideTime: d(0.09), type: 'sine', gain: 0.3 * v, attack: 0.004, decay: d(0.2), lowpass: 200 * o.fm });
      noiseHit(out, t + d(0.64), { gain: 0.07 * v, attack: 0.004, decay: d(0.08), type: 'lowpass', freq: 240 * o.fm, q: 0.5 });
    },
  },

  /* 收下彩金：钱袋落袋 + 收银机「叮」+ 金币串，满足 */
  bank: {
    dur: 1.85, dry: 1, wet: 0.28, max: 3,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 钱袋落袋
      ping(out, t, { f: 132 * o.fm, glideTo: 68 * o.fm, glideTime: d(0.1), type: 'sine', gain: 0.26 * v, attack: 0.005, decay: d(0.2), lowpass: 260 * o.fm });
      noiseHit(out, t, { gain: 0.09 * v, attack: 0.004, decay: d(0.1), type: 'lowpass', freq: 350 * o.fm, q: 0.6 });
      // 收银机「叮」
      bell(out, t + d(0.06), { f: f(M.D6), gain: 0.12 * v, decay: d(0.7), pan: 0.08 });
      bell(out, t + d(0.08), { f: f(M.A6), gain: 0.07 * v, decay: d(0.6), pan: -0.1 });
      noiseHit(out, t + d(0.08), { gain: 0.03 * v, attack: 0.001, decay: d(0.05), type: 'bandpass', freq: 5200 * o.fm, q: 2.0, pan: 0.1 });
      // 金币串（两波）
      const seq = [[0.13, 2760], [0.19, 3120], [0.25, 2520], [0.34, 3360], [0.4, 2980], [0.46, 2650], [0.53, 3180], [0.6, 2400]];
      seq.forEach(([at, base], i) => coin(out, t + d(at), { base: base * o.fm, gain: 0.052 * v, pan: -0.35 + (i % 4) * 0.23 }));
      // 满足的尾音
      bell(out, t + d(0.42), { f: f(M.A5), gain: 0.06 * v, decay: d(0.9), pan: -0.12 });
      bell(out, t + d(0.56), { f: f(M.D6), gain: 0.055 * v, decay: d(1.0), pan: 0.12 });
    },
  },

  /* 爆仓：低沉重击 + 下行小调，短促 */
  bust: {
    dur: 1.3, dry: 1, wet: 0.24, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 沉重一击
      ping(out, t, { f: 82 * o.fm, glideTo: 38 * o.fm, glideTime: d(0.16), type: 'sine', gain: 0.55 * v, attack: 0.004, hold: d(0.02), decay: d(0.4), lowpass: 160 * o.fm });
      noiseHit(out, t, { gain: 0.18 * v, attack: 0.003, decay: d(0.2), type: 'lowpass', freq: 190 * o.fm, q: 0.6 });
      noiseHit(out, t, { gain: 0.035 * v, attack: 0.001, decay: d(0.06), type: 'bandpass', freq: 3200 * o.fm, q: 2.2, pan: 0.15 });
      // 下行小调 D4-C4-Bb3-A3
      const line = [[M.D4, 0.08], [M.C4, 0.2], [M.Bb3, 0.32], [M.A3, 0.46]];
      line.forEach(([m, at], i) => {
        const tt = t + d(at);
        brass(out, tt, { f: f(m), gain: (0.11 - i * 0.01) * v, attack: 0.018, hold: d(0.05), decay: d(0.24), cutoff: 1150 * o.fm, vib: 0, pan: -0.15 + i * 0.1 });
        ping(out, tt, { f: f(m) * 0.5, type: 'triangle', gain: 0.08 * v, attack: 0.02, hold: d(0.05), decay: d(0.3), lowpass: 500 * o.fm, pan: -0.15 + i * 0.1 });
      });
      // 最后落地
      ping(out, t + d(0.62), { f: 60 * o.fm, glideTo: 40 * o.fm, glideTime: d(0.18), type: 'sine', gain: 0.24 * v, attack: 0.01, decay: d(0.35), lowpass: 140 * o.fm });
    },
  },

  /* 召唤兽升级/唤醒：空灵铃音 + 小烟花；pitch 可随等级升高 */
  summon: {
    dur: 2.0, dry: 1, wet: 0.44, max: 3,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 空灵铃音上行 D5-A5-D6-F6-A6
      const seq = [[M.D5, 0.0, 0.1, -0.25], [M.A5, 0.11, 0.1, 0.22], [M.D6, 0.22, 0.11, -0.12], [M.F6, 0.33, 0.085, 0.26], [M.A6, 0.46, 0.06, 0]];
      seq.forEach(([m, at, g, pan]) => bell(out, t + d(at), { f: f(m), gain: g * v, decay: d(1.15), pan }));
      // 轻薄的底光
      ping(out, t + d(0.02), { f: f(M.D3), type: 'sine', gain: 0.09 * v, attack: d(0.1), hold: d(0.15), decay: d(0.7) });
      ping(out, t + d(0.02), { f: f(M.A3), type: 'triangle', gain: 0.06 * v, attack: d(0.12), hold: d(0.12), decay: d(0.65), lowpass: 700 * o.fm, pan: 0.1 });
      // 小烟花：三簇细碎噼啪
      for (let i = 0; i < 3; i++) {
        const tt = t + d(0.34 + i * 0.12);
        noiseHit(out, tt, { gain: 0.04 * v, attack: d(0.004), decay: d(0.05), type: 'bandpass', freq: (4600 + i * 900) * o.fm, q: 2.6, pan: -0.3 + i * 0.3 });
        noiseHit(out, tt + d(0.03), { gain: 0.028 * v, attack: d(0.003), decay: d(0.07), type: 'highpass', freq: 6200 * o.fm, q: 0.8, pan: 0.2 - i * 0.15 });
      }
      noiseHit(out, t + d(0.3), { gain: 0.028 * v, attack: d(0.1), decay: d(0.45), type: 'bandpass', freq: 3200 * o.fm, freqTo: 6800 * o.fm, freqTime: d(0.5), q: 1.0, pan: 0.15 });
      bell(out, t + d(0.54), { f: f(M.D6), gain: 0.09 * v, decay: d(1.2), pan: 0.05 });
    },
  },

  /* 赢走大奖池：比 land-jackpot 更盛大；钟琴/号角/音符雨，2s 内 */
  jackpot: {
    dur: 2.15, dry: 1, wet: 0.5, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 两记低频冲击
      ping(out, t, { f: 70 * o.fm, glideTo: 36 * o.fm, glideTime: d(0.18), type: 'sine', gain: 0.55 * v, attack: 0.004, hold: d(0.02), decay: d(0.45), lowpass: 150 * o.fm });
      noiseHit(out, t, { gain: 0.16 * v, attack: 0.004, decay: d(0.25), type: 'lowpass', freq: 190 * o.fm, q: 0.6 });
      ping(out, t + d(0.44), { f: 64 * o.fm, glideTo: 38 * o.fm, glideTime: d(0.14), type: 'sine', gain: 0.34 * v, attack: 0.004, decay: d(0.38), lowpass: 150 * o.fm });
      // 号角：D 大调两段上行（胜利的暖色）
      const fan = [
        [M.D4, 0.0, 0.1, 0.1], [M.A4, 0.11, 0.1, 0.12], [M.D5, 0.22, 0.1, 0.13],
        [M.Fs5, 0.33, 0.1, 0.13], [M.A5, 0.44, 0.1, 0.14],
        [M.D6, 0.58, 0.3, 0.15], [M.A5, 0.58, 0.3, 0.09],
      ];
      fan.forEach(([m, at, hold, g], i) => brass(out, t + d(at), { f: f(m), gain: g * v, attack: 0.026, hold: d(hold), decay: d(0.26), pan: -0.18 + (i % 3) * 0.16 }));
      // 和弦号角托底
      [M.D5, M.Fs5, M.A5].forEach((m, i) => brass(out, t + d(0.84), { f: f(m), gain: 0.075 * v, attack: 0.05, hold: d(0.4), decay: d(0.5), pan: -0.15 + i * 0.15, cutoff: 1650 * o.fm }));
      // 钟琴音符雨（D 大调五声）
      const pent = [M.D5, M.E5, M.Fs5, M.A5, M.B5, M.D6, M.E6, M.Fs6, M.A6];
      for (let i = 0; i < 14; i++) {
        const tt = t + d(0.14 + i * 0.065 + rand(0, 0.015));
        bell(out, tt, { f: f(pick(pent)), gain: rand(0.045, 0.068) * v, decay: d(0.72), pan: rand(-0.45, 0.45) });
      }
      // 大琶音
      [M.D6, M.Fs6, M.A6, M.D6].forEach((m, i) => bell(out, t + d(0.62 + i * 0.08), { f: f(m), gain: 0.085 * v, decay: d(0.95), pan: -0.3 + i * 0.2 }));
      // 亮片 / 金币雨 / 终止长音
      noiseHit(out, t + d(0.15), { gain: 0.05 * v, attack: d(0.16), hold: d(0.06), decay: d(0.75), type: 'bandpass', freq: 3800 * o.fm, freqTo: 7600 * o.fm, freqTime: d(0.8), q: 0.8, pan: 0.25 });
      for (let i = 0; i < 6; i++) coin(out, t + d(0.48 + i * 0.09), { base: (2450 + i * 170) * o.fm, gain: 0.04 * v, pan: rand(-0.45, 0.45) });
      bell(out, t + d(0.95), { f: f(M.D6), gain: 0.085 * v, decay: d(1.0), pan: 0.05 });
      bell(out, t + d(0.95), { f: f(M.A6), gain: 0.06 * v, decay: d(0.9), pan: -0.12 });
      noiseHit(out, t + d(1.0), { gain: 0.03 * v, attack: d(0.15), decay: d(0.7), type: 'highpass', freq: 6000 * o.fm, q: 0.7, pan: 0.2 });
    },
  },

  /* 购买普通升级：硬币两枚 + 盖章「咚」 */
  buy: {
    dur: 0.9, dry: 1, wet: 0.16, max: 3,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      coin(out, t, { base: 2740 * o.fm, gain: 0.1 * v, pan: -0.2 });
      coin(out, t + d(0.085), { base: 3180 * o.fm, gain: 0.085 * v, pan: 0.22 });
      // 盖章「咚」
      ping(out, t + d(0.22), { f: 128 * o.fm, glideTo: 58 * o.fm, glideTime: d(0.07), type: 'sine', gain: 0.36 * v, attack: 0.004, decay: d(0.18), lowpass: 240 * o.fm });
      noiseHit(out, t + d(0.22), { gain: 0.14 * v, attack: 0.003, decay: d(0.07), type: 'bandpass', freq: 820 * o.fm, q: 1.1, pan: 0.05 });
      noiseHit(out, t + d(0.22), { gain: 0.07 * v, attack: 0.003, decay: d(0.1), type: 'lowpass', freq: 280 * o.fm, q: 0.6 });
      bell(out, t + d(0.27), { f: f(M.A5), gain: 0.05 * v, decay: d(0.45), pan: 0.1 });
    },
  },

  /* 购买贵宾手环：金属手环扣合 + 上行琶音 */
  vip: {
    dur: 2.15, dry: 1, wet: 0.42, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 金属手环扣合（两次）
      for (let k = 0; k < 2; k++) {
        const tt = t + d(k * 0.075);
        [1.0, 1.41, 2.09, 2.83, 3.7].forEach((r, i) => ping(out, tt, {
          f: 1830 * r * o.fm * (k ? 1.06 : 1), type: 'sine', gain: (0.06 - i * 0.01) * v,
          attack: 0.0012, decay: d(0.12 - i * 0.015), pan: k ? 0.15 : -0.1,
        }));
        noiseHit(out, tt, { gain: 0.045 * v, attack: 0.001, decay: d(0.025), type: 'bandpass', freq: 4800 * o.fm, q: 1.8, pan: 0.05 });
        ping(out, tt, { f: 155 * o.fm, glideTo: 105 * o.fm, glideTime: d(0.05), type: 'sine', gain: 0.14 * v, attack: 0.003, decay: d(0.08), lowpass: 300 * o.fm });
      }
      // 上行琶音 D5-F5-A5-D6-F6
      [[M.D5, 0.17], [M.F5, 0.25], [M.A5, 0.33], [M.D6, 0.41], [M.F6, 0.51]].forEach(([m, at], i) => {
        harp(out, t + d(at), { f: f(m), gain: (0.085 + i * 0.008) * v, decay: d(0.75), pan: -0.28 + i * 0.14 });
        bell(out, t + d(at), { f: f(m), gain: 0.04 * v, decay: d(0.9), pan: -0.2 + i * 0.1 });
      });
      bell(out, t + d(0.62), { f: f(M.A5), gain: 0.075 * v, decay: d(1.2), pan: 0.12 });
      bell(out, t + d(0.62), { f: f(M.D6), gain: 0.09 * v, decay: d(1.3), pan: -0.1 });
      noiseHit(out, t + d(0.3), { gain: 0.03 * v, attack: d(0.12), decay: d(0.55), type: 'highpass', freq: 5600 * o.fm, q: 0.7, pan: 0.2 });
    },
  },

  /* 达到里程碑：三音上行金铃动机（D5-F5-A5，+ D6 轻点） */
  milestone: {
    dur: 2.05, dry: 1, wet: 0.46, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      bell(out, t, { f: f(M.D5), gain: 0.16 * v, decay: d(1.2), pan: -0.14 });
      bell(out, t + d(0.18), { f: f(M.F5), gain: 0.17 * v, decay: d(1.25), pan: 0.08 });
      bell(out, t + d(0.36), { f: f(M.A5), gain: 0.19 * v, decay: d(1.45), pan: -0.04 });
      bell(out, t + d(0.54), { f: f(M.D6), gain: 0.075 * v, decay: d(1.3), pan: 0.16 });
      // 轻托底
      ping(out, t, { f: f(M.D3), type: 'sine', gain: 0.1 * v, attack: d(0.12), hold: d(0.2), decay: d(0.8), lowpass: 420 * o.fm });
      ping(out, t + d(0.18), { f: f(M.A3), type: 'triangle', gain: 0.065 * v, attack: d(0.14), hold: d(0.16), decay: d(0.8), lowpass: 700 * o.fm });
      noiseHit(out, t + d(0.42), { gain: 0.03 * v, attack: d(0.1), decay: d(0.55), type: 'highpass', freq: 5800 * o.fm, q: 0.7, pan: 0.15 });
    },
  },

  /* 累计达到 1,000,000：盛大胜利号角 + 铃鼓 + 长尾音，约 3s */
  goal: {
    dur: 3.45, dry: 1, wet: 0.52, max: 1,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 低音大鼓：三记
      [[0.0, 0.5], [0.95, 0.42], [1.82, 0.52]].forEach(([at, g]) => {
        ping(out, t + d(at), { f: 70 * o.fm, glideTo: 36 * o.fm, glideTime: d(0.16), type: 'sine', gain: g * v, attack: 0.005, hold: d(0.03), decay: d(0.55), lowpass: 150 * o.fm });
        noiseHit(out, t + d(at), { gain: g * 0.32 * v, attack: 0.004, decay: d(0.22), type: 'lowpass', freq: 190 * o.fm, q: 0.6 });
      });
      // 胜利号角（D 大调）：A4-D5-F#5-A5 / D5-F#5-A5-D6
      const fan = [
        [M.A4, 0.0, 0.16, 0.11], [M.D5, 0.16, 0.16, 0.12], [M.Fs5, 0.32, 0.16, 0.13], [M.A5, 0.48, 0.34, 0.15],
        [M.D5, 0.98, 0.15, 0.12], [M.Fs5, 1.14, 0.15, 0.13], [M.A5, 1.3, 0.16, 0.14], [M.D6, 1.48, 0.7, 0.16],
      ];
      fan.forEach(([m, at, hold, g], i) => brass(out, t + d(at), { f: f(m), gain: g * v, attack: 0.03, hold: d(hold), decay: d(0.34), pan: -0.2 + (i % 4) * 0.13 }));
      // 和声长音
      [M.D5, M.Fs5, M.A5, M.D6].forEach((m, i) => brass(out, t + d(1.5), { f: f(m), gain: 0.065 * v, attack: 0.06, hold: d(0.7), decay: d(0.7), pan: -0.2 + i * 0.13, cutoff: 1600 * o.fm }));
      // 铃鼓 / 沙锤
      for (let i = 0; i < 22; i++) {
        const at = 0.02 + i * 0.115;
        if (at > 2.55) break;
        shaker(out, t + d(at), { gain: (i % 4 === 0 ? 0.07 : 0.045) * v, pan: -0.3 + (i % 2) * 0.6, decay: d(0.065), freq: 6800 * o.fm });
      }
      // 钟琴 + 音符雨
      const notes = [M.D6, M.Fs6, M.A6, M.D6, M.A6, M.Fs6, M.D6, M.A6];
      notes.forEach((m, i) => bell(out, t + d(0.3 + i * 0.09), { f: f(m), gain: (0.075 + (i === 2 || i === 4 ? 0.025 : 0)) * v, decay: d(1.2), pan: -0.35 + (i % 4) * 0.23 }));
      const pent = [M.D5, M.E5, M.Fs5, M.A5, M.B5, M.D6, M.E6, M.Fs6, M.A6, M.B6];
      for (let i = 0; i < 20; i++) {
        const at = 0.7 + i * 0.08 + rand(0, 0.03);
        bell(out, t + d(at), { f: f(pick(pent)), gain: rand(0.04, 0.062) * v, decay: d(0.9), pan: rand(-0.5, 0.5) });
      }
      // 金币雨 & 亮片
      for (let i = 0; i < 8; i++) coin(out, t + d(1.05 + i * 0.1), { base: (2400 + i * 150) * o.fm, gain: 0.045 * v, pan: rand(-0.45, 0.45) });
      noiseHit(out, t + d(0.2), { gain: 0.055 * v, attack: d(0.3), hold: d(0.2), decay: d(1.2), type: 'bandpass', freq: 3600 * o.fm, freqTo: 7800 * o.fm, freqTime: d(1.1), q: 0.8, pan: 0.2 });
      noiseHit(out, t + d(1.6), { gain: 0.045 * v, attack: d(0.2), decay: d(1.1), type: 'highpass', freq: 5800 * o.fm, q: 0.7, pan: -0.2 });
      // 长尾金铃
      bell(out, t + d(1.68), { f: f(M.D6), gain: 0.11 * v, decay: d(1.35), pan: 0.08 });
      bell(out, t + d(1.68), { f: f(M.A6), gain: 0.075 * v, decay: d(1.2), pan: -0.12 });
      bell(out, t + d(1.8), { f: f(M.D5), gain: 0.08 * v, decay: d(1.3), pan: 0 });
    },
  },

  /* 领取救济金：俏皮的铜管两音 + 钱币 */
  bailout: {
    dur: 1.2, dry: 1, wet: 0.22, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 俏皮铜管两音 F4 → A4（带颤音）
      brass(out, t, { f: f(M.F4), gain: 0.16 * v, attack: 0.022, hold: d(0.1), decay: d(0.16), cutoff: 1500 * o.fm, vib: 5.2, vibDepth: 7 });
      brass(out, t + d(0.2), { f: f(M.A4), gain: 0.18 * v, attack: 0.022, hold: d(0.16), decay: d(0.2), cutoff: 1700 * o.fm, vib: 5.4, vibDepth: 8 });
      ping(out, t, { f: f(M.F3), type: 'triangle', gain: 0.08 * v, attack: 0.02, hold: d(0.08), decay: d(0.16), lowpass: 700 * o.fm });
      ping(out, t + d(0.2), { f: f(M.A3), type: 'triangle', gain: 0.08 * v, attack: 0.02, hold: d(0.1), decay: d(0.18), lowpass: 700 * o.fm });
      // 钱币
      coin(out, t + d(0.42), { base: 2680 * o.fm, gain: 0.075 * v, pan: -0.2 });
      coin(out, t + d(0.5), { base: 3180 * o.fm, gain: 0.065 * v, pan: 0.22 });
      coin(out, t + d(0.58), { base: 2900 * o.fm, gain: 0.055 * v, pan: 0.02 });
      bell(out, t + d(0.46), { f: f(M.A5), gain: 0.06 * v, decay: d(0.6), pan: 0.1 });
    },
  },

  /* 自动转盘开：发条上弦，短 */
  'auto-on': {
    dur: 0.95, dry: 1, wet: 0.1, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const f = (m) => mtof(m) * o.fm;
      const d = (s) => s * o.tm;
      // 发条棘轮：一串加速的小齿声
      const ts = [0.0, 0.075, 0.135, 0.185, 0.228, 0.266, 0.3];
      ts.forEach((at, i) => {
        const tt = t + d(at);
        ping(out, tt, { f: (1250 + i * 75) * o.fm, type: 'sine', gain: (0.06 + i * 0.004) * v, attack: 0.0015, decay: d(0.025), lowpass: 4000 * o.fm, pan: -0.15 + i * 0.05 });
        noiseHit(out, tt, { gain: 0.03 * v, attack: 0.001, decay: d(0.012), type: 'bandpass', freq: 3200 * o.fm, q: 2.4, pan: -0.15 + i * 0.05 });
      });
      // 弹簧收紧的升调
      ping(out, t + d(0.02), { f: f(M.G3), glideTo: f(M.D4), glideTime: d(0.32), type: 'triangle', gain: 0.07 * v, attack: d(0.05), hold: d(0.1), decay: d(0.18), lowpass: 900 * o.fm });
      // 到位的轻响
      ping(out, t + d(0.33), { f: 1560 * o.fm, type: 'sine', gain: 0.07 * v, attack: 0.002, decay: d(0.05) });
      bell(out, t + d(0.34), { f: f(M.A5), gain: 0.055 * v, decay: d(0.45), pan: 0.12 });
    },
  },

  /* 自动转盘关：发条松开，短 */
  'auto-off': {
    dur: 0.55, dry: 1, wet: 0.1, max: 2,
    build(t, out, o) {
      const v = o.vol;
      const d = (s) => s * o.tm;
      // 松开：一串下行的小齿声
      const pitches = [1710, 1520, 1340, 1180, 1040];
      pitches.forEach((p, i) => {
        const tt = t + d(i * 0.05);
        ping(out, tt, { f: p * o.fm, type: 'sine', gain: (0.06 - i * 0.006) * v, attack: 0.0015, decay: d(0.028), lowpass: 3600 * o.fm, pan: 0.15 - i * 0.06 });
        noiseHit(out, tt, { gain: 0.026 * v, attack: 0.001, decay: d(0.012), type: 'bandpass', freq: 3000 * o.fm, q: 2.2, pan: 0.15 - i * 0.06 });
      });
      // 泄气的气声 + 落底
      noiseHit(out, t + d(0.04), { gain: 0.07 * v, attack: d(0.04), hold: d(0.03), decay: d(0.18), type: 'bandpass', freq: 2400 * o.fm, freqTo: 850 * o.fm, freqTime: d(0.24), q: 1.0 });
      ping(out, t + d(0.16), { f: 112 * o.fm, glideTo: 68 * o.fm, glideTime: d(0.09), type: 'sine', gain: 0.18 * v, attack: 0.005, decay: d(0.14), lowpass: 240 * o.fm });
    },
  },

  /* hover：极轻的纸/木触碰，约 0.05 输出音量；带最小间隔防刷 */
  hover: {
    dur: 0.12, dry: 1, wet: 0.03, max: 2, minGapMs: 28, stagger: 0.012,
    build(t, out, o) {
      const v = o.vol;
      const d = (s) => s * o.tm;
      const j = Math.pow(2, rand(-1.5, 1.5) / 12);
      noiseHit(out, t, { gain: 0.06 * v, attack: 0.002, decay: d(0.026), type: 'highpass', freq: 3000 * o.fm, q: 0.7, pan: rand(-0.2, 0.2) });
      ping(out, t, { f: 1050 * j * o.fm, type: 'sine', gain: 0.045 * v, attack: 0.002, decay: d(0.022), lowpass: 3000 * o.fm, pan: rand(-0.15, 0.15) });
    },
  },
};

/** 向调用方公开的 SFX 名单（供测试页/文档；不属于契约接口）。 */
const SFX_NAMES = Object.keys(SFX_DEFS);

/**
 * 音效整体响度微调（乘在合成器内部增益之上，playSfx 时统一作用）。
 * 目标（master 0.45 之后、输出端实测峰值）：
 *   tick/hover ≈ 0.05–0.09；click/auto ≈ 0.09–0.14；普通事件 ≈ 0.20–0.30；
 *   land-jackpot/jackpot/bust ≈ 0.40–0.47；goal ≈ 0.50–0.55。
 * 实测表见 docs/AUDIO.md。
 */
const SFX_TRIM = {
  start: 1.7,
  click: 1.2,
  deny: 1.1,
  spin: 1.3,
  tick: 1.15,
  'land-coin': 1.6,
  'land-summon': 1.7,
  'land-jackpot': 1.15,
  'land-trap': 1.35,
  push: 1.25,
  bank: 1.65,
  bust: 1.15,
  summon: 1.7,
  jackpot: 1.2,
  buy: 1.25,
  vip: 1.65,
  milestone: 1.55,
  goal: 1.1,
  bailout: 1.6,
  'auto-on': 1.5,
  'auto-off': 1.1,
  hover: 1.5,
};

function normalizeSfxOpts(opts) {
  const p = opts && typeof opts === 'object' ? opts : {};
  const vol = clamp(num(p.volume, 1), 0, 1.5);
  const pitch = clamp(num(p.pitch, 0), -24, 24);
  const rate = clamp(num(p.rate, 1), 0.25, 4);
  const pf = Math.pow(2, pitch / 12);
  return { vol, pitch, rate, pf, fm: pf * rate, tm: 1 / rate };
}

function canPlaySfx() {
  return state.enabled && state.sfx && !state.hidden && isUnlocked() && !!graph;
}

/**
 * 播放一个命名音效。未知名称、未解锁、被关闭、并发超限、内部异常 —— 一律静默返回。
 * opts: { volume?: 0–1, pitch?: 半音偏移, rate?: 播放速率倍率（同时影响音高与时长） }
 */
export function playSfx(name, opts) {
  try {
    if (!canPlaySfx()) return;
    const def = SFX_DEFS[name];
    if (!def || typeof def.build !== 'function') {
      if (DEBUG) { try { console.warn('[audio] unknown sfx:', name); } catch (_) {} }
      return;
    }
    const o = normalizeSfxOpts(opts);
    // 设计者微调：把合成器内部增益统一缩放到目标输出响度；opts.volume 仍在其上线性缩放
    o.vol = clamp(o.vol * (SFX_TRIM[name] || 1), 0, 2.5);
    if (o.vol <= 0) return;

    const now = ctx.currentTime;
    // 最小间隔（hover）
    if (def.minGapMs) {
      const last = sfxLastAt[name] || -1e9;
      if ((now - last) * 1000 < def.minGapMs) return;
      sfxLastAt[name] = now;
    }
    // 同名并发上限
    const active = sfxActive[name] || 0;
    if (active >= (def.max || 3)) return;
    if (sfxTotal >= SFX_TOTAL_MAX) return;

    // 叠加时轻微错开，避免完全同相相加
    const stagger = (def.stagger || 0) * Math.min(active, 8);
    const t = now + 0.012 + stagger;

    // 输出节点：干声 → sfxBus，湿声 → 共享混响
    const out = ctx.createGain();
    out.gain.value = 1;
    const links = [];
    try {
      const dry = def.dry == null ? 1 : def.dry;
      if (dry >= 0.999) {
        out.connect(graph.sfxBus);
      } else if (dry > 0) {
        const g = ctx.createGain();
        g.gain.value = dry;
        out.connect(g);
        g.connect(graph.sfxBus);
        links.push(g);
      }
      const wet = def.wet || 0;
      if (wet > 0) {
        const g = ctx.createGain();
        g.gain.value = wet;
        out.connect(g);
        g.connect(graph.sfxWetIn);
        links.push(g);
      }
    } catch (_) {
      try { out.connect(graph.sfxBus); } catch (__) {}
    }

    sfxActive[name] = active + 1;
    sfxTotal += 1;

    try {
      def.build(t, out, o);
    } catch (_) {
      // 单个音效合成失败不应影响游戏与其它音效
    }

    // 回收分两步：
    //   1) 声部预算：按“实际发声时长”释放（tick 约 0.25s），保证高速连发不被并发上限误吞；
    //   2) 节点回收：多等约 0.6s（混响/回声尾音走共享混响，不占此节点），再断开输出与发送。
    const voiceMs = Math.max(70, Math.ceil(((def.dur || 0.5) * o.tm + stagger + 0.12) * 1000));
    const cleanupMs = Math.max(voiceMs + 350, Math.ceil(((def.dur || 0.5) * o.tm + stagger + 0.7) * 1000));
    try {
      setTimeout(() => {
        const cur = sfxActive[name] || 1;
        sfxActive[name] = Math.max(0, cur - 1);
        sfxTotal = Math.max(0, sfxTotal - 1);
      }, voiceMs);
      setTimeout(() => {
        try { out.disconnect(); } catch (_) {}
        for (const l of links) { try { l.disconnect(); } catch (_) {} }
      }, cleanupMs);
    } catch (_) {
      sfxActive[name] = Math.max(0, (sfxActive[name] || 1) - 1);
      sfxTotal = Math.max(0, sfxTotal - 1);
    }
  } catch (_) {
    // 契约要求：绝不向调用方抛错
  }
}

/* ==========================================================================
 * 5. 背景音乐：暗夜嘉年华圆舞曲（D 小调 · 3/4 · 90 BPM · 20 小节 = 40 s）
 * --------------------------------------------------------------------------
 * 和声进行：
 *   A 段（1–8 小节）  Dm | Dm | Gm | A7 | Dm | Bb | Gm→A7 | A7
 *   B 段（9–16 小节） F  | C  | Dm | Bb | Gm | A7 | Dm    | A7
 *   C 段（17–20 小节）Dm | Bb | Gm | A7   → 回到第 1 小节
 * 编配：八音盒主旋律（带回声/轻微走音）+ 大提琴拨弦低音 + 毛毡和弦「恰-恰」
 *       + 慢起音弦乐 pad + 软底鼓/木块/沙锤 + 颤音琴/钟声/反向镲点缀。
 * ========================================================================== */

const CHORDS = {
  // bass: 根音；fifth: B 段第三拍的轻五度；pad: 铺底；stab: 第二、三拍和弦
  Dm: { bass: M.D2, fifth: M.A2, pad: [M.D3, M.A3, M.F4], stab: [M.D4, M.F4, M.A4] },
  Gm: { bass: M.G2, fifth: M.D3, pad: [M.G3, M.Bb3, M.D4], stab: [M.D4, M.G4, M.Bb4] },
  A7: { bass: M.A2, fifth: M.E3, pad: [M.A3, M.Cs4, M.E4, M.G4], stab: [M.Cs4, M.E4, M.G4, M.A4] },
  Bb: { bass: M.Bb2, fifth: M.F2, pad: [M.Bb3, M.D4, M.F4], stab: [M.D4, M.F4, M.Bb4] },
  F: { bass: M.F2, fifth: M.C3, pad: [M.F3, M.A3, M.C4], stab: [M.F4, M.A4, M.C5] },
  C: { bass: M.C2, fifth: M.G2, pad: [M.E3, M.G3, M.C4], stab: [M.E4, M.G4, M.C5] },
};

/** 20 小节和声；`{ at, next }` 表示小节内后半段换和弦（第 7 小节 Gm→A7）。 */
const PROGRESSION = [
  { chord: 'Dm' }, { chord: 'Dm' }, { chord: 'Gm' }, { chord: 'A7' },
  { chord: 'Dm' }, { chord: 'Bb' }, { chord: 'Gm', at: 2, next: 'A7' }, { chord: 'A7' },
  { chord: 'F' }, { chord: 'C' }, { chord: 'Dm' }, { chord: 'Bb' },
  { chord: 'Gm' }, { chord: 'A7' }, { chord: 'Dm' }, { chord: 'A7' },
  { chord: 'Dm' }, { chord: 'Bb' }, { chord: 'Gm' }, { chord: 'A7' },
];

/** 八音盒主旋律：[小节(0起), 拍(0起), MIDI, 书写时值(拍), 力度]。 */
const MELODY = [
  // A1 (1–8)
  [0, 0, M.A4, 1, 0.8], [0, 1, M.D5, 0.5, 0.72], [0, 1.5, M.F5, 0.5, 0.8], [0, 2, M.E5, 0.5, 0.68], [0, 2.5, M.D5, 0.5, 0.74],
  [1, 0, M.F5, 1, 0.82], [1, 1, M.E5, 0.5, 0.68], [1, 1.5, M.D5, 0.5, 0.7], [1, 2, M.C5, 0.5, 0.66], [1, 2.5, M.D5, 0.5, 0.72],
  [2, 0, M.Bb4, 1, 0.74], [2, 1, M.D5, 0.5, 0.7], [2, 1.5, M.G5, 0.5, 0.84], [2, 2, M.F5, 0.5, 0.72], [2, 2.5, M.D5, 0.5, 0.7],
  [3, 0, M.E5, 1, 0.82], [3, 1, M.D5, 0.5, 0.68], [3, 1.5, M.Cs5, 0.5, 0.74], [3, 2, M.A4, 1, 0.74],
  [4, 0, M.D5, 1, 0.84], [4, 1, M.F5, 0.5, 0.72], [4, 1.5, M.A5, 0.5, 0.86], [4, 2, M.G5, 0.5, 0.72], [4, 2.5, M.F5, 0.5, 0.74],
  [5, 0, M.D5, 1, 0.78], [5, 1, M.F5, 0.5, 0.72], [5, 1.5, M.G5, 0.5, 0.82], [5, 2, M.F5, 1, 0.78],
  [6, 0, M.G5, 0.5, 0.82], [6, 0.5, M.F5, 0.5, 0.7], [6, 1, M.D5, 0.5, 0.7], [6, 1.5, M.Bb4, 0.5, 0.68], [6, 2, M.Cs5, 0.5, 0.74], [6, 2.5, M.E5, 0.5, 0.78],
  [7, 0, M.A4, 0.5, 0.72], [7, 0.5, M.Cs5, 0.5, 0.72], [7, 1, M.E5, 0.5, 0.78], [7, 1.5, M.G5, 0.5, 0.84], [7, 2, M.E5, 0.5, 0.74], [7, 2.5, M.Cs5, 0.5, 0.72],
  // B (9–16)
  [8, 0, M.A5, 1, 0.86], [8, 1, M.G5, 0.5, 0.72], [8, 1.5, M.F5, 0.5, 0.74], [8, 2, M.A5, 1, 0.82],
  [9, 0, M.G5, 1, 0.82], [9, 1, M.E5, 0.5, 0.7], [9, 1.5, M.G5, 0.5, 0.76], [9, 2, M.C6, 1, 0.86],
  [10, 0, M.A5, 1, 0.86], [10, 1, M.F5, 0.5, 0.7], [10, 1.5, M.A5, 0.5, 0.8], [10, 2, M.D6, 1, 0.88],
  [11, 0, M.F5, 0.5, 0.76], [11, 0.5, M.D5, 0.5, 0.68], [11, 1, M.F5, 0.5, 0.74], [11, 1.5, M.Bb5, 0.5, 0.84], [11, 2, M.A5, 0.5, 0.74], [11, 2.5, M.G5, 0.5, 0.72],
  [12, 0, M.G5, 1, 0.84], [12, 1, M.Bb5, 0.5, 0.8], [12, 1.5, M.A5, 0.5, 0.74], [12, 2, M.G5, 0.5, 0.72], [12, 2.5, M.F5, 0.5, 0.7],
  [13, 0, M.E5, 1, 0.8], [13, 1, M.A5, 0.5, 0.8], [13, 1.5, M.G5, 0.5, 0.74], [13, 2, M.E5, 0.5, 0.72], [13, 2.5, M.Cs5, 0.5, 0.74],
  [14, 0, M.D5, 1, 0.8], [14, 1, M.E5, 0.5, 0.7], [14, 1.5, M.F5, 0.5, 0.76], [14, 2, M.A5, 1, 0.86],
  [15, 0, M.A5, 1, 0.86], [15, 1, M.G5, 0.5, 0.74], [15, 1.5, M.E5, 0.5, 0.74], [15, 2, M.Cs5, 1, 0.78],
  // C (17–20)
  [16, 0, M.A4, 1, 0.8], [16, 1, M.D5, 0.5, 0.74], [16, 1.5, M.F5, 0.5, 0.82], [16, 2, M.E5, 0.5, 0.7], [16, 2.5, M.D5, 0.5, 0.76],
  [17, 0, M.D5, 1, 0.8], [17, 1, M.F5, 0.5, 0.72], [17, 1.5, M.G5, 0.5, 0.82], [17, 2, M.F5, 1, 0.78],
  [18, 0, M.G5, 1, 0.84], [18, 1, M.F5, 0.5, 0.72], [18, 1.5, M.D5, 0.5, 0.72], [18, 2, M.Bb4, 1, 0.74],
  [19, 0, M.A4, 0.5, 0.74], [19, 0.5, M.Cs5, 0.5, 0.74], [19, 1, M.E5, 0.5, 0.78], [19, 1.5, M.G5, 0.5, 0.82], [19, 2, M.E5, 0.5, 0.74], [19, 2.5, M.Cs5, 0.5, 0.72],
];

/** 装饰音（提前 75 ms 的轻音）：[小节, 拍, MIDI]。 */
const GRACES = [
  [4, 0, M.Cs5],   // 第 5 小节 D5 前
  [8, 0, M.G5],    // 第 9 小节 A5 前
  [12, 0, M.A5],   // 第 13 小节 G5 前
  [16, 1, M.Cs5],  // 第 17 小节 D5 前
];

/** 颤音琴点缀：[小节, 拍, [MIDI...], 力度]。 */
const VIBES = [
  [3, 2, [M.E5, M.A5], 0.32],
  [7, 2, [M.A5, M.E6], 0.3],
  [11, 2, [M.F5, M.Bb5], 0.3],
  [15, 2, [M.A5, M.E6], 0.3],
  [19, 2, [M.A5], 0.32],
];

/** 段落开头的轻钟声点缀：[小节, [MIDI...], 力度]。 */
const SPARKLES = [
  [0, [M.A5, M.D6], 0.55],
  [8, [M.A5, M.C6], 0.5],
  [16, [M.D6, M.A5], 0.5],
];

const ACCENT_WOOD_BARS = new Set([3, 7, 11, 15, 19]);
const ROLLED_STAB_BARS = new Set([3, 9, 11, 13, 15, 19]);
const RISER_BARS = [7, 15, 19];
const B_SECTION_START = 8;
const B_SECTION_END = 15;

let musicEventsCache = null;

function buildMusicEvents() {
  const ev = [];
  const add = (t, type, data) => { ev.push({ t, type, ...(data || {}) }); };
  const beatAt = (bar, beat) => ((bar * BEATS_PER_BAR + beat) * 60) / BPM;

  PROGRESSION.forEach((p, bar) => {
    const hasSplit = p.next && p.at != null;
    const segs = hasSplit
      ? [{ chord: p.chord, from: 0, beats: p.at }, { chord: p.next, from: p.at, beats: BEATS_PER_BAR - p.at }]
      : [{ chord: p.chord, from: 0, beats: BEATS_PER_BAR }];

    for (const seg of segs) {
      const c = CHORDS[seg.chord];
      if (!c) continue;
      const t0 = beatAt(bar, seg.from);
      const dur = (seg.beats * 60) / BPM;
      add(t0, 'pad', { midis: c.pad, dur, vel: 0.9 });
      add(t0, 'bass', { midi: c.bass, vel: seg.from === 0 ? 0.9 : 0.62, ring: seg.from === 0 ? 0.56 : 0.34 });
    }

    // 「恰-恰」：第 2、3 拍的和弦
    const chordAt = (beat) => (hasSplit && beat >= p.at ? p.next : p.chord);
    for (const beat of [1, 2]) {
      const c = CHORDS[chordAt(beat)];
      if (!c) continue;
      add(beatAt(bar, beat), 'stab', {
        midis: c.stab,
        vel: beat === 1 ? 0.82 : 0.74,
        rolled: beat === 2 && ROLLED_STAB_BARS.has(bar),
      });
    }

    // B 段第三拍加轻五度低音，走路感
    if (bar >= B_SECTION_START && bar <= B_SECTION_END && !hasSplit) {
      const c = CHORDS[p.chord];
      if (c) add(beatAt(bar, 2), 'bass', { midi: c.fifth, vel: 0.5, ring: 0.34 });
    }

    // 鼓组
    add(beatAt(bar, 0), 'kick', { vel: bar >= B_SECTION_START && bar <= B_SECTION_END ? 0.95 : 0.82 });
    add(beatAt(bar, 0), 'wood', { vel: 0.8, pan: -0.2, pitch: 1.0 });
    if (ACCENT_WOOD_BARS.has(bar)) add(beatAt(bar, 2), 'wood', { vel: 0.55, pan: 0.2, pitch: 1.16 });
    add(beatAt(bar, 1), 'shaker', { vel: 0.82, pan: -0.26 });
    add(beatAt(bar, 2), 'shaker', { vel: 0.72, pan: 0.26 });
    if (bar >= B_SECTION_START && bar <= B_SECTION_END) {
      add(beatAt(bar, 1.5), 'shaker', { vel: 0.3, pan: 0.06 });
      add(beatAt(bar, 2.5), 'shaker', { vel: 0.26, pan: -0.06 });
    }
  });

  // 主旋律
  for (const [bar, beat, midi, beats, vel] of MELODY) {
    add(beatAt(bar, beat), 'melody', {
      midi,
      vel,
      ring: 0.52 + Math.min(beats, 2) * 0.42,
    });
  }
  // 装饰音
  for (const [bar, beat, midi] of GRACES) {
    const t = Math.max(0, beatAt(bar, beat) - 0.075);
    add(t, 'melody', { midi, vel: 0.34, ring: 0.24, grace: true });
  }
  // 颤音琴 / 钟声 / 反向镲
  for (const [bar, beat, midis, vel] of VIBES) {
    for (const midi of midis) add(beatAt(bar, beat), 'vibe', { midi, vel });
  }
  for (const [bar, midis, vel] of SPARKLES) {
    add(beatAt(bar, 0), 'sparkle', { midis, vel });
  }
  for (const bar of RISER_BARS) {
    add(beatAt(bar, 1.5), 'riser', { dur: 1.5 * (60 / BPM), vel: 1.0 });
  }

  ev.sort((a, b) => a.t - b.t);
  return ev;
}

function getMusicEvents() {
  if (!musicEventsCache) musicEventsCache = buildMusicEvents();
  return musicEventsCache;
}

/* ==========================================================================
 * 6. 音乐乐器与调度
 * ========================================================================== */

/** 各声部进入音乐总线前的基准增益（均按低音量、留 headroom 设定）。 */
const MUSIC_GAIN = {
  melody: 0.135,
  sparkle: 0.1,
  vibe: 0.105,
  bass: 0.3,
  stab: 0.048,
  pad: 0.036,
  kick: 0.15,
  shaker: 0.034,
  wood: 0.055,
  riser: 0.06,
};

/** 八音盒泛音：基频 + 2x + 3x + 4.2x（非谐）+ 5.4x；越高衰减越快。 */
const MUSICBOX_PARTIALS = [
  [1.0, 1.0, 1.0],
  [2.0, 0.3, 0.62],
  [3.0, 0.13, 0.42],
  [4.2, 0.07, 0.26],
  [5.4, 0.032, 0.16],
];

/**
 * 音乐音符输出节点：汇总 → (立体声 pan) → musicBus；可选再送一份到回声。
 * 返回 { input, nodes }；nodes 需在音符结束后 disconnect。
 */
function makeMusicOut(pan = 0, echoSend = 0) {
  const input = ctx.createGain();
  input.gain.value = 1;
  let tail = input;
  const nodes = [input];
  if (pan && typeof ctx.createStereoPanner === 'function') {
    const p = ctx.createStereoPanner();
    p.pan.value = clamp(pan, -1, 1);
    input.connect(p);
    tail = p;
    nodes.push(p);
  }
  tail.connect(graph.musicBus);
  if (echoSend > 0) {
    const s = ctx.createGain();
    s.gain.value = echoSend;
    tail.connect(s);
    s.connect(graph.echoIn);
    nodes.push(s);
  }
  return { input, nodes };
}

/** 把音乐声部登记进当前传送带，便于 stopMusic 时立刻收声；结束时自动移除。 */
function trackMusic(sources) {
  const tr = musicTransport;
  if (!tr.running || !sources) return;
  for (const s of sources) {
    if (!s) continue;
    tr.nodes.add(s);
    try {
      s.addEventListener('ended', () => { try { tr.nodes.delete(s); } catch (_) {} });
    } catch (_) {}
  }
}

/** 八音盒主旋律：暖而通透的拨铃，带轻微走音/随机声像；送入回声。 */
function mMusicBox(t, midi, vel, ring, opts = {}) {
  try {
    const f = mtof(midi);
    const out = makeMusicOut(rand(-0.24, 0.24), 0.9);
    const srcs = [];
    const g = MUSIC_GAIN.melody * vel;
    const detune = rand(-4.5, 4.5);
    for (const [ratio, pg, dm] of MUSICBOX_PARTIALS) {
      ping(out.input, t, {
        f: f * ratio,
        type: 'sine',
        gain: g * pg,
        attack: opts.grace ? 0.002 : 0.004,
        decay: Math.max(0.06, ring * dm),
        detune: detune + (ratio > 1 ? ratio * 1.6 : 0),
        pool: srcs,
      });
    }
    // 八音盒小齿的机械碰音
    noiseHit(out.input, t, {
      gain: g * 0.1,
      attack: 0.001,
      decay: 0.012,
      type: 'bandpass',
      freq: 4200,
      q: 0.8,
      pool: srcs,
    });
    trackMusic(srcs);
    disconnectLater(out.nodes, ring + 0.35);
  } catch (_) {}
}

/** 颤音琴/钟声：正弦 + 少量泛音 + 4–5 Hz 颤音，长衰减，送入回声与混响。 */
function mVibes(t, midi, vel) {
  try {
    const f = mtof(midi);
    const out = makeMusicOut(rand(-0.34, 0.34), 0.55);
    const srcs = [];
    const g = MUSIC_GAIN.vibe * vel;
    const ring = 1.9;

    const trem = ctx.createGain();
    trem.gain.value = 0.72;
    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = rand(4.4, 5.3);
    const lg = ctx.createGain();
    lg.gain.value = 0.28;
    lfo.connect(lg);
    lg.connect(trem.gain);
    trem.connect(out.input);

    ping(trem, t, { f, type: 'sine', gain: g, attack: 0.006, hold: 0.02, decay: ring, pool: srcs });
    ping(trem, t, { f: f * 2, type: 'sine', gain: g * 0.16, attack: 0.005, hold: 0.01, decay: ring * 0.55, pool: srcs });
    ping(trem, t, { f: f * 4, type: 'sine', gain: g * 0.1, attack: 0.003, decay: ring * 0.3, pool: srcs });
    ping(trem, t, { f: f * 9.8, type: 'sine', gain: g * 0.03, attack: 0.002, decay: ring * 0.1, pool: srcs });

    lfo.start(t);
    srcs.push(lfo);
    trackMusic(srcs);
    closeOnEnd([lfo, lg, trem, ...out.nodes], [lfo], t + ring + 0.12);
    disconnectLater(out.nodes, ring + 0.3);
  } catch (_) {}
}

/** 段落开头的轻钟声 + 亮片。 */
function mSparkle(t, midis, vel) {
  try {
    const out = makeMusicOut(rand(-0.2, 0.2), 0.75);
    const srcs = [];
    let offset = 0;
    for (const midi of (midis || [])) {
      const f = mtof(midi);
      const g = MUSIC_GAIN.sparkle * vel;
      const detune = rand(-4, 4);
      for (const [ratio, pg, dm] of MUSICBOX_PARTIALS) {
        ping(out.input, t + offset, {
          f: f * ratio,
          type: 'sine',
          gain: g * pg,
          attack: 0.003,
          decay: 1.1 * dm,
          detune: detune + (ratio > 1 ? ratio * 1.2 : 0),
          pool: srcs,
        });
      }
      offset += 0.06;
    }
    noiseHit(out.input, t, {
      gain: 0.03 * vel,
      attack: 0.04,
      decay: 0.5,
      type: 'bandpass',
      freq: 5200,
      freqTo: 7800,
      freqTime: 0.55,
      q: 0.9,
      pan: 0.2,
      pool: srcs,
    });
    trackMusic(srcs);
    disconnectLater(out.nodes, 2.2);
  } catch (_) {}
}

/** 柔和 pad：每个和弦音 2 把微失谐锯齿 → 低通（缓慢呼吸）→ 慢起慢落包络。 */
function mPad(t, midis, durSec, vel = 1) {
  try {
    const out = makeMusicOut(0, 0);
    const srcs = [];
    const dur = Math.max(0.3, durSec);
    const atk = clamp(dur * 0.32, 0.22, 0.55);
    const rel = 0.8;
    const end = t + dur;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(1, t + atk);
    env.gain.setValueAtTime(1, end);
    env.gain.exponentialRampToValueAtTime(0.0001, end + rel);

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.5;
    lp.frequency.setValueAtTime(600, t);
    lp.frequency.linearRampToValueAtTime(980, t + atk + 0.2);
    lp.frequency.linearRampToValueAtTime(620, end + rel);
    lp.connect(env);
    env.connect(out.input);

    const nodes = [lp, env];
    const g = MUSIC_GAIN.pad * vel;
    for (const midi of (midis || [])) {
      const f = mtof(midi);
      for (const [detune, mul] of [[-7, 1], [7, 1], [0, 0.55]]) {
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(f, t);
        osc.detune.setValueAtTime(detune, t);
        const og = ctx.createGain();
        og.gain.value = g * mul;
        osc.connect(og);
        og.connect(lp);
        osc.start(t);
        srcs.push(osc);
        nodes.push(osc, og);
      }
    }
    trackMusic(srcs);
    closeOnEnd(nodes, srcs, end + rel + 0.08);
    disconnectLater(out.nodes, end + rel + 0.25);
  } catch (_) {}
}

/** 大提琴拨弦低音：三角波基频 + 八度正弦 + 少量锯齿琴体，经低通。 */
function mBass(t, midi, vel, ring = 0.5) {
  try {
    const out = makeMusicOut(0, 0);
    const srcs = [];
    const f = mtof(midi);
    const g = MUSIC_GAIN.bass * vel;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(520, t);
    lp.Q.value = 0.5;
    lp.connect(out.input);

    ping(lp, t, { f, type: 'triangle', gain: g, attack: 0.012, hold: 0.06, decay: ring, pool: srcs });
    ping(lp, t, { f: f * 2, type: 'sine', gain: g * 0.34, attack: 0.01, hold: 0.02, decay: ring * 0.5, pool: srcs });
    ping(lp, t, { f, type: 'sawtooth', gain: g * 0.16, attack: 0.014, hold: 0.04, decay: ring * 0.7, pool: srcs });
    // 拨弦触感
    noiseHit(lp, t, { gain: g * 0.1, attack: 0.002, decay: 0.03, type: 'lowpass', freq: 500, q: 0.5, pool: srcs });

    trackMusic(srcs);
    disconnectLater([lp, ...out.nodes], ring + 0.6);
  } catch (_) {}
}

/** 毛毡/手风琴感和弦「恰」：每个音 三角+锯齿+正弦，经低通，短促衰减；可滚奏。 */
function mStab(t, midis, vel, rolled = false) {
  try {
    const out = makeMusicOut(0, 0);
    const srcs = [];
    const g = MUSIC_GAIN.stab * vel;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1250, t);
    lp.Q.value = 0.7;
    lp.connect(out.input);

    let i = 0;
    for (const midi of (midis || [])) {
      const tt = t + (rolled ? i * 0.038 : 0) + (rolled ? 0 : rand(0, 0.004));
      const f = mtof(midi);
      ping(lp, tt, { f, type: 'triangle', gain: g, attack: 0.012, hold: 0.012, decay: 0.3, detune: rand(-3, 3), pool: srcs });
      ping(lp, tt, { f, type: 'sawtooth', gain: g * 0.32, attack: 0.016, hold: 0.008, decay: 0.24, pool: srcs });
      ping(lp, tt, { f, type: 'sine', gain: g * 0.5, attack: 0.01, hold: 0.01, decay: 0.28, pool: srcs });
      i++;
    }
    trackMusic(srcs);
    disconnectLater([lp, ...out.nodes], rolled ? 1.0 : 0.8);
  } catch (_) {}
}

function mKick(t, vel) {
  try {
    const srcs = [];
    kickDrum(graph.musicBus, t, { gain: MUSIC_GAIN.kick, vel, pool: srcs });
    trackMusic(srcs);
  } catch (_) {}
}

function mShaker(t, vel, pan) {
  try {
    const srcs = [];
    shaker(graph.musicBus, t, { gain: MUSIC_GAIN.shaker, pan, decay: 0.055, freq: 6400, pool: srcs });
    trackMusic(srcs);
  } catch (_) {}
}

function mWood(t, vel, pan, pitch = 1) {
  try {
    const srcs = [];
    woodblock(graph.musicBus, t, { f: 720 * pitch, gain: MUSIC_GAIN.wood, pan, decay: 0.045, pool: srcs });
    trackMusic(srcs);
  } catch (_) {}
}

/** 反向镲/气流上扬，铺垫段落转场（在下一小节强拍前收束）。 */
function mRiser(t, dur, vel = 1) {
  try {
    const srcs = [];
    noiseHit(graph.musicBus, t, {
      gain: MUSIC_GAIN.riser * vel,
      attack: dur * 0.82,
      hold: 0,
      decay: dur * 0.22,
      type: 'bandpass',
      freq: 900,
      freqTo: 5600,
      freqTime: dur * 0.9,
      q: 0.8,
      pan: 0.15,
      pool: srcs,
    });
    noiseHit(graph.musicBus, t, {
      gain: MUSIC_GAIN.riser * 0.55 * vel,
      attack: dur * 0.85,
      hold: 0,
      decay: dur * 0.2,
      type: 'highpass',
      freq: 5000,
      q: 0.7,
      pan: -0.2,
      pool: srcs,
    });
    trackMusic(srcs);
  } catch (_) {}
}

function scheduleMusicEvent(ev, when) {
  switch (ev.type) {
    case 'melody': mMusicBox(when, ev.midi, ev.vel, ev.ring, ev); break;
    case 'bass': mBass(when, ev.midi, ev.vel, ev.ring); break;
    case 'stab': mStab(when, ev.midis, ev.vel, ev.rolled); break;
    case 'pad': mPad(when, ev.midis, ev.dur, ev.vel); break;
    case 'kick': mKick(when, ev.vel); break;
    case 'shaker': mShaker(when, ev.vel, ev.pan); break;
    case 'wood': mWood(when, ev.vel, ev.pan, ev.pitch); break;
    case 'vibe': mVibes(when, ev.midi, ev.vel); break;
    case 'riser': mRiser(when, ev.dur, ev.vel); break;
    case 'sparkle': mSparkle(when, ev.midis, ev.vel); break;
    default: break;
  }
}

/* ---------- 传送带（lookahead 调度） ---------- */

function musicTick() {
  const tr = musicTransport;
  if (!tr.running || !ctx) return;
  try {
    const events = getMusicEvents();
    if (!events.length) return;
    const now = ctx.currentTime;
    const horizon = now + MUSIC_LOOKAHEAD;
    let guard = 0;
    while (guard++ < 160) {
      const ev = events[tr.idx];
      if (!ev) { tr.idx = 0; tr.loopStart += LOOP_LEN; continue; }
      const abs = tr.loopStart + ev.t;
      if (abs > horizon) break;
      tr.idx += 1;
      if (tr.idx >= events.length) { tr.idx = 0; tr.loopStart += LOOP_LEN; }
      // 丢弃过期音符（例如主线程卡顿/定时器迟到），防止积压音符一次性涌出
      if (abs < now - 0.04) continue;
      const when = abs < now + 0.006 ? now + 0.006 : abs;
      try { scheduleMusicEvent(ev, when); } catch (_) {}
    }
  } catch (_) {}
}

function startTransport() {
  if (musicTransport.running || !ctx || !graph) return;
  const tr = musicTransport;
  const now = ctx.currentTime;
  tr.running = true;
  tr.nodes = new Set();
  tr.idx = 0;
  // 若刚停止过，等旧声部收尾后再从循环头开始，避免新旧叠在一起
  const wait = clamp((tr.stopAt || 0) - now + 0.04, 0.22, 0.6);
  tr.loopStart = now + wait;
  rampParam(graph.musicBus.gain, MUSIC_LEVEL, Math.max(0.26, wait * 0.85));
  try { tr.timer = setInterval(musicTick, MUSIC_TICK_MS); } catch (_) { tr.timer = null; }
  state.musicPlaying = true;
  musicTick();
}

function stopTransport() {
  const tr = musicTransport;
  if (!tr.running) { state.musicPlaying = false; return; }
  tr.running = false;
  state.musicPlaying = false;
  if (tr.timer) { try { clearInterval(tr.timer); } catch (_) {} tr.timer = null; }
  if (ctx && graph) {
    try {
      rampParam(graph.musicBus.gain, 0, 0.2);
      const now = ctx.currentTime;
      const stopAt = now + 0.24;
      tr.stopAt = stopAt;
      for (const s of tr.nodes) { try { s.stop(stopAt); } catch (_) {} }
    } catch (_) {}
  }
  tr.nodes = new Set();
}

/** 让音乐传送带与状态（musicWanted / enabled / music / hidden / context）保持一致。 */
function syncMusic() {
  try {
    const running = isUnlocked();
    const want = running && !!graph && state.musicWanted && state.enabled && state.music && !state.hidden;
    if (want && !musicTransport.running) startTransport();
    else if (!want && musicTransport.running) stopTransport();
    if (!running && musicTransport.running) stopTransport();
    state.musicPlaying = musicTransport.running;
  } catch (_) {
    state.musicPlaying = false;
  }
}

/* ==========================================================================
 * 7. 页面钩子：手势恢复 + 后台静音
 * ========================================================================== */

function onUserGesture() {
  try {
    // 只恢复已经创建的 context；未 unlock 时绝不创建 AudioContext
    if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch (_) {}
}

function onVisibility() {
  try {
    state.hidden = typeof document !== 'undefined' && !!document.hidden;
    if (!state.hidden && ctx && ctx.state === 'suspended') {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
    syncMusic();
  } catch (_) {
    state.musicPlaying = false;
  }
}

function attachHooks() {
  if (hooksAttached) return;
  hooksAttached = true;
  try {
    state.hidden = typeof document !== 'undefined' && !!document.hidden;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointerdown', onUserGesture, { passive: true, capture: true });
      window.addEventListener('keydown', onUserGesture, { passive: true, capture: true });
      window.addEventListener('touchstart', onUserGesture, { passive: true, capture: true });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility);
    }
  } catch (_) {}
}

/* ==========================================================================
 * 8. 契约接口
 * ========================================================================== */

/**
 * 在第一次用户手势时调用：创建或恢复 AudioContext，并启动之前已请求的音乐。
 * 可重复调用；失败返回 false；绝不抛异常。
 */
export async function unlockAudio() {
  try {
    if (!hasWebAudio()) {
      audioBroken = true;
      return false;
    }
    if (ctx && ctx.state === 'closed') { ctx = null; graph = null; noiseBuf = null; }
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      let created = null;
      try {
        created = new AC({ latencyHint: 'interactive' });
      } catch (_) {
        try { created = new AC(); } catch (__) { created = null; }
      }
      if (!created) { audioBroken = true; return false; }
      audioBroken = false;
      ctx = created;
      try {
        ctx.onstatechange = () => {
          try { syncMusic(); } catch (_) {}
        };
      } catch (_) {}
      try {
        buildGraph();
      } catch (_) {
        try { ctx.close(); } catch (__) {}
        ctx = null;
        graph = null;
        audioBroken = true;
        return false;
      }
    }
    attachHooks();
    if (ctx.state !== 'running' && ctx.state !== 'closed') await resumeCtx();
    if (ctx.state === 'running') {
      if (graph) rampParam(graph.master.gain, state.enabled ? MASTER_LEVEL : 0, 0.12);
      syncMusic();
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

/** 总开关：false 时静音全部输出（音乐停、音效静默）；恢复时按当前 sfx/music/音乐播放意图恢复。 */
export function setAudioEnabled(enabled) {
  try {
    state.enabled = !!enabled;
    if (graph) rampParam(graph.master.gain, state.enabled ? MASTER_LEVEL : 0, 0.08);
    syncMusic();
  } catch (_) {}
}

/**
 * 音效开关：false 时静音音效干声与音效混响（含尾音）并拒绝新的 playSfx；音乐不受影响。
 * 这里对三只音效闸门直接赋值（不经 AudioParam 自动化）：实测 Chromium 在长序列/高负载后
 * 偶尔会让某只增益节点的自动化失效，而直接赋值 100% 生效；音效本身都很短，切换瞬间的
 * 阶跃可忽略（且三只闸门同时动作，不会留下混响尾巴）。音乐/主输出仍用平滑斜坡。
 */
export function setSfxEnabled(enabled) {
  try {
    state.sfx = !!enabled;
    if (graph) {
      const on = state.sfx;
      try { graph.sfxBus.gain.cancelScheduledValues(0); graph.sfxBus.gain.value = on ? 1 : 0; } catch (_) {}
      try { graph.sfxWetIn.gain.cancelScheduledValues(0); graph.sfxWetIn.gain.value = on ? 1 : 0; } catch (_) {}
      try { graph.sfxVerbReturn.gain.cancelScheduledValues(0); graph.sfxVerbReturn.gain.value = on ? 0.8 : 0; } catch (_) {}
    }
  } catch (_) {}
}

/** 音乐开关：false 时淡出并停止音乐；重新开启且之前请求过音乐时从循环头开始。 */
export function setMusicEnabled(enabled) {
  try {
    state.music = !!enabled;
    syncMusic();
  } catch (_) {}
}

/** 请求播放循环背景音乐；幂等。未解锁/未启用时记下意图，待条件满足时自动开始。 */
export function startMusic() {
  try {
    state.musicWanted = true;
    syncMusic();
  } catch (_) {}
}

/** 停止背景音乐并取消播放意图（淡出后停调度；重开会从循环头开始）。 */
export function stopMusic() {
  try {
    state.musicWanted = false;
    syncMusic();
  } catch (_) {}
}

/**
 * 读取当前音频状态。
 *   unlocked      AudioContext 已创建且处于 running
 *   enabled/sfx/music  三个开关的目标状态
 *   musicPlaying  音乐传送带此刻是否在跑（= 已解锁 & 总开关开 & music 开 & 已请求 & 页面可见 & 未停止）
 *   ctxState      'uninitialized' | 'running' | 'suspended' | 'closed' | 'unavailable'
 *                 （没有 WebAudio 或初始化失败时固定为 'unavailable'）
 */
export function getAudioState() {
  try {
    let ctxState;
    if (ctx) ctxState = ctx.state || 'suspended';
    else if (audioBroken || !hasWebAudio()) ctxState = 'unavailable';
    else ctxState = 'uninitialized';
    const running = !!ctx && ctx.state === 'running';
    return {
      unlocked: running,
      enabled: state.enabled,
      sfx: state.sfx,
      music: state.music,
      musicPlaying: musicTransport.running && running,
      ctxState,
    };
  } catch (_) {
    return {
      unlocked: false,
      enabled: state.enabled,
      sfx: state.sfx,
      music: state.music,
      musicPlaying: false,
      ctxState: 'unavailable',
    };
  }
}

/* ==========================================================================
 * 9. 仅测试用探针（不属契约接口）
 * ========================================================================== */

if (DEBUG) {
  try {
    Object.defineProperty(globalThis, '__fateAudioDebug', {
      configurable: true,
      value: {
        sfxNames: SFX_NAMES.slice(),
        constants: {
          masterLevel: MASTER_LEVEL,
          musicLevel: MUSIC_LEVEL,
          musicComp: { ...MUSIC_COMP },
          musicMakeup: MUSIC_MAKEUP,
          limiter: { ...LIMITER },
          sfxTrim: { ...SFX_TRIM },
          bpm: BPM,
          beatsPerBar: BEATS_PER_BAR,
          bars: BARS,
          beatSec: BEAT_SEC,
          barSec: BAR_SEC,
          loopLen: LOOP_LEN,
          lookahead: MUSIC_LOOKAHEAD,
          tickMs: MUSIC_TICK_MS,
        },
        getContext: () => ctx,
        getGraph: () => graph,
        getAnalyser: () => (graph && graph.analyser) || null,
        getEvents: () => getMusicEvents().map((e) => ({ t: e.t, type: e.type })),
        getEventSummary: () => {
          const evs = getMusicEvents();
          const byType = {};
          let minT = Infinity;
          let maxT = -Infinity;
          for (const e of evs) {
            byType[e.type] = (byType[e.type] || 0) + 1;
            if (e.t < minT) minT = e.t;
            if (e.t > maxT) maxT = e.t;
          }
          return { count: evs.length, byType, minT, maxT };
        },
        getTransport: () => ({
          running: musicTransport.running,
          idx: musicTransport.idx,
          loopStart: musicTransport.loopStart,
          trackedSources: musicTransport.nodes.size,
          stopAt: musicTransport.stopAt,
        }),
        getSfxActive: () => {
          const out = { total: sfxTotal };
          for (const k of Object.keys(sfxActive)) if (sfxActive[k] > 0) out[k] = sfxActive[k];
          return out;
        },
        getMasterGain: () => (graph && graph.master ? graph.master.gain.value : null),
        getMusicBusGain: () => (graph && graph.musicBus ? graph.musicBus.gain.value : null),
        getSfxBusGain: () => (graph && graph.sfxBus ? graph.sfxBus.gain.value : null),
        getContextTime: () => (ctx ? ctx.currentTime : null),
      },
    });
  } catch (_) {}
}
