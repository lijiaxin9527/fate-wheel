// 命运轮盘 Canvas 渲染与旋转动画。
// 16 格轮盘：外圈跑马灯、黄铜轮缘、宝石切片、图标 + 标签、静态中心纹章、落点高亮。
// 旋转采用缓出（easeOutQuart），逐格触发 onTick；落定时 resolve spinTo 的 Promise。

import { WHEEL } from './config.js';
import { getIcon, getCrest } from './art.js';

const TAU = Math.PI * 2;
export const SLICE_COUNT = WHEEL.length;
export const SLICE_ANGLE = TAU / SLICE_COUNT;

const FONT_NUM = '"Cinzel", "Times New Roman", serif';
const FONT_CN = '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif';
const FONT_DISPLAY = '"ZCOOL XiaoWei", "Noto Serif SC", serif';

const TONES = {
  coin: { in: '#74273C', out: '#3C1025', glow: '#FFD98A', ring: 'rgba(255,224,170,.42)', text: '#FFE9BC' },
  cat: { in: '#6F3D20', out: '#351A22', glow: '#FFD38A', ring: 'rgba(255,210,140,.4)', text: '#FFE5B8' },
  lantern: { in: '#104C49', out: '#0C2130', glow: '#A5F8EC', ring: 'rgba(150,245,230,.4)', text: '#C9FBF4' },
  fox: { in: '#5A2459', out: '#28132F', glow: '#FFB6CB', ring: 'rgba(255,170,200,.4)', text: '#FFD3DF' },
  rabbit: { in: '#273F80', out: '#121833', glow: '#B6C4FF', ring: 'rgba(170,190,255,.4)', text: '#D6DEFF' },
  jackpot: { in: '#B67C28', out: '#5D2418', glow: '#FFF0B8', ring: 'rgba(255,232,170,.7)', text: '#FFF4CB' },
  curse: { in: '#3B1732', out: '#110A17', glow: '#FF8B86', ring: 'rgba(255,120,120,.3)', text: '#FFA6A0' },
  void: { in: '#201D45', out: '#090813', glow: '#A99CFF', ring: 'rgba(150,140,255,.3)', text: '#C5BCFF' },
};

const FALLBACK_GLYPH = {
  coin: '金',
  cat: '猫',
  lantern: '灯',
  fox: '狐',
  rabbit: '兔',
  eye: '命',
  skull: '咒',
  void: '空',
};

const BULB_COUNT = 32;

function toneForSlice(slice) {
  if (slice.type === 'coin') return 'coin';
  if (slice.type === 'summon') return slice.familiar;
  if (slice.type === 'jackpot') return 'jackpot';
  return slice.trap === 'curse' ? 'curse' : 'void';
}

function easeOutQuart(t) {
  return 1 - Math.pow(1 - t, 4);
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function normalizeAngle(a) {
  return ((a % TAU) + TAU) % TAU;
}

export class WheelRenderer {
  constructor(canvas, { onTick = null, reducedMotion = false } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.size = 0;
    this.dpr = 1;
    this.rotation = 0;
    this.mode = 'normal';
    this.highlight = null;
    this.spin = null;
    this.spinResolve = null;
    this.lastTickIndex = 0;
    this.lastTickAt = 0;
    this.reducedMotion = Boolean(reducedMotion);
    this.onTick = onTick;
    this.time = 0;
    this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => this.resize());
      this.ro.observe(canvas);
    }
    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    if (!this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    const size = Math.max(0, Math.round(Math.min(rect.width, rect.height)));
    if (size < 10) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (size === this.size && dpr === this.dpr) return;
    this.size = size;
    this.dpr = dpr;
    this.canvas.width = Math.round(size * dpr);
    this.canvas.height = Math.round(size * dpr);
  }

  setReducedMotion(v) {
    this.reducedMotion = Boolean(v);
  }

  setMode(mode) {
    this.mode = mode === 'push' ? 'push' : 'normal';
  }

  setHighlight(index, kind = 'win', now = performance.now()) {
    if (!Number.isInteger(index) || index < 0 || index >= SLICE_COUNT) {
      this.highlight = null;
      return;
    }
    this.highlight = { index, kind, since: now };
  }

  clearHighlight() {
    this.highlight = null;
  }

  get isSpinning() {
    return !!this.spin;
  }

  /** 中断当前旋转（重开/重置时用）；resolve(-1)，调用方用 epoch 忽略结果 */
  cancelSpin() {
    if (!this.spin) return;
    this.spin = null;
    this.lastTickAt = 0;
    const resolve = this.spinResolve;
    this.spinResolve = null;
    if (resolve) resolve(-1);
  }

  /** 指针（顶部 -90°）当前指向的格子索引 */
  sliceAt(rotation) {
    const raw = -rotation / SLICE_ANGLE;
    const idx = Math.round(raw) % SLICE_COUNT;
    return (idx + SLICE_COUNT) % SLICE_COUNT;
  }

  /**
   * 旋转到指定切片。返回 Promise，落定时 resolve。
   * @param {number} index 目标切片索引
   * @param {{duration?:number, turns?:number, jitter?:boolean, now?:number}} opts
   */
  spinTo(index, { duration = 2400, turns = 6, jitter = true, now = performance.now() } = {}) {
    const targetIndex = clamp(Math.round(index), 0, SLICE_COUNT - 1);
    const current = this.rotation;
    const targetBase = -targetIndex * SLICE_ANGLE;
    const curNorm = normalizeAngle(current);
    const targetNorm = normalizeAngle(targetBase);
    let delta = normalizeAngle(targetNorm - curNorm);
    // 保证至少多转一点，避免 delta 很小时显得没转起来
    if (delta < SLICE_ANGLE * 0.5) delta += TAU;
    const jit = jitter ? (Math.random() * 2 - 1) * SLICE_ANGLE * 0.27 : 0;
    const total = turns * TAU + delta + jit;
    this.highlight = null;
    this.lastTickIndex = this.sliceAt(current);
    this.lastTickAt = 0;
    this.spin = {
      from: current,
      to: current + total,
      start: now,
      duration: Math.max(120, duration),
      index: targetIndex,
    };
    return new Promise((resolve) => {
      this.spinResolve = resolve;
    });
  }

  _update(now) {
    this.time = now;
    if (!this.spin) return;
    const s = this.spin;
    const t = clamp((now - s.start) / s.duration, 0, 1);
    const eased = easeOutQuart(t);
    this.rotation = s.from + (s.to - s.from) * eased;

    const idx = this.sliceAt(this.rotation);
    if (idx !== this.lastTickIndex) {
      // 拨片节流：高速段不要疯狂触发
      if (now - this.lastTickAt >= 26) {
        this.lastTickIndex = idx;
        this.lastTickAt = now;
        try {
          this.onTick?.(idx, t);
        } catch {
          /* 音效/回调失败不影响动画 */
        }
      }
    }

    if (t >= 1) {
      this.rotation = s.to;
      const landed = s.index;
      this.spin = null;
      const resolve = this.spinResolve;
      this.spinResolve = null;
      if (resolve) resolve(landed);
    }
  }

  /** 每帧绘制（内部推进旋转） */
  draw(now = performance.now()) {
    if (!this.ctx) return;
    if (!this.size) this.resize();
    if (!this.size) return;
    this._update(now);

    const ctx = this.ctx;
    const size = this.size;
    const cx = size / 2;
    const cy = size / 2;
    const R = size * 0.468;
    const rimIn = R * 0.885;
    const Rw = rimIn;
    const hubR = R * 0.235;
    const seg = SLICE_ANGLE;
    const rotation = this.rotation;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    // 轮盘下方投影 / 柔光
    const halo = ctx.createRadialGradient(cx, cy, R * 0.7, cx, cy, R * 1.1);
    halo.addColorStop(0, 'rgba(0,0,0,0)');
    halo.addColorStop(0.68, 'rgba(0,0,0,.35)');
    halo.addColorStop(0.86, 'rgba(0,0,0,.42)');
    halo.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 1.12, 0, TAU);
    ctx.fill();

    // 外圈黄铜轮缘
    const rimGrad = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
    rimGrad.addColorStop(0, '#8C652F');
    rimGrad.addColorStop(0.22, '#F3D28C');
    rimGrad.addColorStop(0.48, '#B17E39');
    rimGrad.addColorStop(0.74, '#6B4A22');
    rimGrad.addColorStop(1, '#D7AC60');
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, TAU);
    ctx.fillStyle = rimGrad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(35,20,8,.9)';
    ctx.lineWidth = Math.max(1.5, R * 0.012);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.988, 0, TAU);
    ctx.strokeStyle = 'rgba(255,239,196,.5)';
    ctx.lineWidth = Math.max(1, R * 0.006);
    ctx.stroke();
    // 轮缘内侧深色凹槽
    ctx.beginPath();
    ctx.arc(cx, cy, rimIn * 1.035, 0, TAU);
    ctx.fillStyle = '#1A0F10';
    ctx.fill();
    ctx.restore();

    // 跑马灯
    this._drawBulbs(ctx, cx, cy, R, now);

    // 切片
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, Rw, 0, TAU);
    ctx.clip();

    for (let i = 0; i < SLICE_COUNT; i++) {
      const slice = WHEEL[i];
      const tone = TONES[toneForSlice(slice)];
      const a0 = -Math.PI / 2 - seg / 2 + i * seg + rotation;
      const a1 = a0 + seg;
      const mid = (a0 + a1) / 2;

      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, Rw, a0, a1);
      ctx.closePath();
      const g = ctx.createRadialGradient(cx, cy, hubR * 0.8, cx, cy, Rw);
      g.addColorStop(0, tone.in);
      g.addColorStop(0.72, tone.in);
      g.addColorStop(1, tone.out);
      ctx.fillStyle = g;
      ctx.fill();

      // 轻微明暗交替，增加层次
      ctx.fillStyle = i % 2 === 0 ? 'rgba(255,230,180,.035)' : 'rgba(0,0,0,.08)';
      ctx.fill();
    }

    // 中心透光 + 边缘暗角
    const sheen = ctx.createRadialGradient(cx - R * 0.28, cy - R * 0.34, R * 0.06, cx, cy, Rw * 1.05);
    sheen.addColorStop(0, 'rgba(255,238,200,.16)');
    sheen.addColorStop(0.42, 'rgba(255,230,180,.03)');
    sheen.addColorStop(0.82, 'rgba(0,0,0,.02)');
    sheen.addColorStop(1, 'rgba(0,0,0,.28)');
    ctx.fillStyle = sheen;
    ctx.fillRect(cx - Rw, cy - Rw, Rw * 2, Rw * 2);

    // 分隔线（金线 + 暗线）
    for (let i = 0; i < SLICE_COUNT; i++) {
      const a = -Math.PI / 2 - seg / 2 + i * seg + rotation;
      const x2 = cx + Math.cos(a) * Rw;
      const y2 = cy + Math.sin(a) * Rw;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = 'rgba(20,10,8,.55)';
      ctx.lineWidth = Math.max(2, R * 0.012);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = 'rgba(255,225,165,.5)';
      ctx.lineWidth = Math.max(1, R * 0.0055);
      ctx.stroke();
    }

    // 内圈描边
    ctx.beginPath();
    ctx.arc(cx, cy, Rw - 1, 0, TAU);
    ctx.strokeStyle = 'rgba(255,228,172,.55)';
    ctx.lineWidth = Math.max(2, R * 0.011);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, Rw * 1.0 - 5, 0, TAU);
    ctx.strokeStyle = 'rgba(30,15,10,.55)';
    ctx.lineWidth = Math.max(1.5, R * 0.008);
    ctx.stroke();

    // 图标与标签
    for (let i = 0; i < SLICE_COUNT; i++) {
      const slice = WHEEL[i];
      const tone = TONES[toneForSlice(slice)];
      const mid = -Math.PI / 2 + i * seg + rotation;
      this._drawSliceContent(ctx, cx, cy, Rw, hubR, mid, slice, tone, R);
    }

    ctx.restore();

    // 落点高亮
    this._drawHighlight(ctx, cx, cy, Rw, now);

    // 静态中心纹章
    this._drawHub(ctx, cx, cy, hubR, R, now);

    // 最外圈细金边
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.995, 0, TAU);
    ctx.strokeStyle = 'rgba(255,234,186,.38)';
    ctx.lineWidth = Math.max(1, R * 0.006);
    ctx.stroke();
  }

  _drawBulbs(ctx, cx, cy, R, now) {
    const fast = this.spin ? 58 : this.reducedMotion ? 10000000 : this.highlight ? 190 : 420;
    const step = Math.floor(now / fast);
    const bulbR = Math.max(2.4, R * 0.0175);
    const ringR = R * 0.944;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < BULB_COUNT; i++) {
      const a = (i / BULB_COUNT) * TAU - Math.PI / 2;
      const x = cx + Math.cos(a) * ringR;
      const y = cy + Math.sin(a) * ringR;
      const phase = (i + step) % 4;
      let intensity = phase === 0 ? 1 : phase === 1 ? 0.8 : phase === 2 ? 0.42 : 0.26;
      if (this.spin) intensity = phase === 0 || phase === 1 ? 1 : 0.42;
      const warm = i % 4 === 2 ? '111,227,210' : i % 3 === 1 ? '255,146,120' : '255,224,160';
      // 柔光
      const gr = ctx.createRadialGradient(x, y, 0, x, y, bulbR * 4.2);
      gr.addColorStop(0, `rgba(${warm},${0.55 * intensity})`);
      gr.addColorStop(0.4, `rgba(${warm},${0.25 * intensity})`);
      gr.addColorStop(1, `rgba(${warm},0)`);
      ctx.fillStyle = gr;
      ctx.beginPath();
      ctx.arc(x, y, bulbR * 4.2, 0, TAU);
      ctx.fill();
    }
    ctx.restore();
    // 灯芯（正常混合，保证灯泡实体感）
    for (let i = 0; i < BULB_COUNT; i++) {
      const a = (i / BULB_COUNT) * TAU - Math.PI / 2;
      const x = cx + Math.cos(a) * ringR;
      const y = cy + Math.sin(a) * ringR;
      const phase = (i + step) % 4;
      const intensity = phase === 0 ? 1 : phase === 1 ? 0.85 : phase === 2 ? 0.5 : 0.34;
      ctx.beginPath();
      ctx.arc(x, y, bulbR, 0, TAU);
      ctx.fillStyle = `rgba(255,${Math.round(214 + 24 * intensity)},${Math.round(154 + 65 * intensity)},${0.45 + 0.55 * intensity})`;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x - bulbR * 0.28, y - bulbR * 0.32, bulbR * 0.42, 0, TAU);
      ctx.fillStyle = `rgba(255,255,245,${0.35 + 0.45 * intensity})`;
      ctx.fill();
    }
  }

  _drawSliceContent(ctx, cx, cy, Rw, hubR, mid, slice, tone, R) {
    const push = this.mode === 'push';
    const isTrap = slice.type === 'trap';
    const iconName = slice.icon;
    const img = getIcon(iconName);
    const labelSize = clamp(R * 0.073, 11, 16.5);
    const iconSize = Rw * (push ? 0.275 : 0.29);
    const rIcon = Rw * (push ? 0.585 : 0.6);
    const rLabel = Rw * (push ? 0.82 : 0.855);
    const rSub = Rw * 0.955;

    // 图标底盘
    const ix = cx + Math.cos(mid) * rIcon;
    const iy = cy + Math.sin(mid) * rIcon;
    const medR = iconSize * 0.64;
    ctx.save();
    const medGrad = ctx.createRadialGradient(ix, iy - medR * 0.35, 0, ix, iy, medR);
    medGrad.addColorStop(0, 'rgba(28,15,28,.72)');
    medGrad.addColorStop(0.72, 'rgba(12,7,18,.62)');
    medGrad.addColorStop(1, 'rgba(8,5,12,.35)');
    ctx.beginPath();
    ctx.arc(ix, iy, medR, 0, TAU);
    ctx.fillStyle = medGrad;
    ctx.fill();
    ctx.strokeStyle = isTrap ? 'rgba(255,160,150,.3)' : tone.ring;
    ctx.lineWidth = Math.max(1, R * 0.0055);
    ctx.stroke();
    // 内圈细环
    ctx.beginPath();
    ctx.arc(ix, iy, medR * 0.86, 0, TAU);
    ctx.strokeStyle = isTrap ? 'rgba(255,160,150,.14)' : 'rgba(255,240,210,.16)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    // 图标
    ctx.save();
    ctx.translate(ix, iy);
    ctx.rotate(mid + Math.PI / 2);
    if (img && img.complete && img.naturalWidth > 0) {
      const sz = iconSize * 1.04;
      ctx.drawImage(img, -sz / 2, -sz / 2, sz, sz);
    } else {
      const glyph = FALLBACK_GLYPH[iconName] ?? '✦';
      ctx.fillStyle = isTrap ? '#D9B8C4' : tone.glow;
      ctx.font = `700 ${Math.round(iconSize * 0.52)}px ${FONT_DISPLAY}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(glyph, 0, 1);
    }
    ctx.restore();

    // 标签
    const lx = cx + Math.cos(mid) * rLabel;
    const ly = cy + Math.sin(mid) * rLabel;
    ctx.save();
    ctx.translate(lx, ly);
    ctx.rotate(mid + Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,.72)';
    ctx.shadowBlur = Math.max(3, R * 0.022);
    ctx.shadowOffsetY = Math.max(1, R * 0.006);
    if (!push) {
      const isNum = slice.type === 'coin';
      ctx.font = isNum
        ? `700 ${Math.round(labelSize * 1.06)}px ${FONT_NUM}`
        : `700 ${Math.round(labelSize * 0.94)}px ${FONT_CN}`;
      let color = tone.text;
      if (isTrap) color = slice.trap === 'curse' ? '#FF9E98' : '#BFB4FF';
      if (slice.type === 'jackpot') color = '#FFF1BE';
      ctx.fillStyle = color;
      ctx.fillText(slice.short || slice.label, 0, 0);
    } else {
      // 押注模式：吉格 → 翻倍；凶格 → 归零
      ctx.font = `800 ${Math.round(labelSize * 1.0)}px ${FONT_CN}`;
      ctx.fillStyle = isTrap ? '#FF9E98' : slice.type === 'jackpot' ? '#FFF4C9' : '#FFE8B5';
      ctx.fillText(isTrap ? '归零' : '翻倍', 0, 0);

      // 副标签
      let sub = '';
      if (isTrap) sub = slice.short;
      else if (slice.type === 'coin') sub = slice.short;
      else if (slice.type === 'jackpot') sub = '＋奖池';
      else if (slice.type === 'summon') sub = slice.short;
      if (sub && R > 128) {
        const sx = cx + Math.cos(mid) * rSub;
        const sy = cy + Math.sin(mid) * rSub;
        ctx.restore();
        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(mid + Math.PI / 2);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.shadowColor = 'rgba(0,0,0,.75)';
        ctx.shadowBlur = 3;
        ctx.shadowOffsetY = 1;
        ctx.fillStyle = isTrap ? 'rgba(255,180,175,.8)' : 'rgba(255,236,200,.78)';
        ctx.font = `600 ${Math.round(clamp(R * 0.05, 8, 11))}px ${slice.type === 'coin' ? FONT_NUM : FONT_CN}`;
        ctx.fillText(sub, 0, 0);
        ctx.restore();
      } else {
        ctx.restore();
      }
      return;
    }
    ctx.restore();
  }

  _drawHighlight(ctx, cx, cy, Rw, now) {
    if (!this.highlight) return;
    const { index, kind, since } = this.highlight;
    const seg = SLICE_ANGLE;
    const a0 = -Math.PI / 2 - seg / 2 + index * seg + this.rotation;
    const a1 = a0 + seg;
    const pulse = 0.72 + 0.28 * Math.sin((now - since) / 260);
    let color = '255,220,140';
    let alpha = 0.2;
    if (kind === 'trap') {
      color = '255,92,86';
      alpha = 0.22;
    } else if (kind === 'jackpot') {
      color = '255,240,180';
      alpha = 0.34;
    } else if (kind === 'rescue') {
      color = '127,242,225';
      alpha = 0.22;
    }
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, Rw, a0, a1);
    ctx.closePath();
    const gr = ctx.createRadialGradient(cx, cy, Rw * 0.35, cx, cy, Rw);
    gr.addColorStop(0, `rgba(${color},${alpha * 0.25})`);
    gr.addColorStop(0.7, `rgba(${color},${alpha * 0.75})`);
    gr.addColorStop(1, `rgba(${color},${alpha * 1.4})`);
    ctx.fillStyle = gr;
    ctx.fill();
    // 落点外弧高光
    ctx.beginPath();
    ctx.arc(cx, cy, Rw - 3, a0 + 0.025, a1 - 0.025);
    ctx.strokeStyle = `rgba(${color},${0.6 * pulse})`;
    ctx.lineWidth = Math.max(3, Rw * 0.022);
    ctx.shadowColor = `rgba(${color},${0.8 * pulse})`;
    ctx.shadowBlur = Rw * 0.06;
    ctx.stroke();
    ctx.restore();
  }

  _drawHub(ctx, cx, cy, hubR, R, now) {
    const pulse = 0.5 + 0.5 * Math.sin(now / 900);
    // 外沿光晕
    const glow = ctx.createRadialGradient(cx, cy, hubR * 0.7, cx, cy, hubR * 1.85);
    glow.addColorStop(0, 'rgba(255,214,130,.2)');
    glow.addColorStop(0.55, 'rgba(255,196,104,.08)');
    glow.addColorStop(1, 'rgba(255,196,104,0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, hubR * 1.85, 0, TAU);
    ctx.fill();

    // 金环
    const ringGrad = ctx.createLinearGradient(cx - hubR, cy - hubR, cx + hubR, cy + hubR);
    ringGrad.addColorStop(0, '#F7DE9F');
    ringGrad.addColorStop(0.3, '#C89244');
    ringGrad.addColorStop(0.55, '#7C5322');
    ringGrad.addColorStop(0.78, '#E7C177');
    ringGrad.addColorStop(1, '#8B6029');
    ctx.beginPath();
    ctx.arc(cx, cy, hubR * 1.2, 0, TAU);
    ctx.fillStyle = ringGrad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(32,18,8,.9)';
    ctx.lineWidth = Math.max(1.5, R * 0.01);
    ctx.stroke();

    // 铆钉
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * TAU + Math.PI / 12;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(a) * hubR * 1.105, cy + Math.sin(a) * hubR * 1.105, Math.max(1.2, hubR * 0.035), 0, TAU);
      ctx.fillStyle = 'rgba(38,22,10,.8)';
      ctx.fill();
    }

    // 内盘
    const inner = ctx.createRadialGradient(cx - hubR * 0.3, cy - hubR * 0.36, 0, cx, cy, hubR);
    inner.addColorStop(0, '#3B2142');
    inner.addColorStop(0.55, '#20122E');
    inner.addColorStop(1, '#0A0614');
    ctx.beginPath();
    ctx.arc(cx, cy, hubR, 0, TAU);
    ctx.fillStyle = inner;
    ctx.fill();
    ctx.strokeStyle = `rgba(255,230,170,${0.45 + 0.25 * pulse})`;
    ctx.lineWidth = Math.max(1.4, R * 0.008);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, hubR * 0.86, 0, TAU);
    ctx.strokeStyle = 'rgba(255,230,170,.16)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // 中心纹章 / 眼睛
    const crest = getCrest();
    const eye = getIcon('eye');
    const emblem = crest || eye;
    if (emblem && emblem.complete && emblem.naturalWidth > 0) {
      const sz = hubR * (crest ? 1.74 : 1.32);
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,.65)';
      ctx.shadowBlur = hubR * 0.22;
      ctx.drawImage(emblem, cx - sz / 2, cy - sz / 2, sz, sz);
      ctx.restore();
    } else {
      ctx.save();
      ctx.fillStyle = '#FFE6A9';
      ctx.font = `700 ${Math.round(hubR * 0.8)}px ${FONT_DISPLAY}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('命', cx, cy + hubR * 0.03);
      ctx.restore();
    }

    // 顶部小星点
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = `rgba(255,238,190,${0.5 + 0.4 * pulse})`;
    for (let i = 0; i < 3; i++) {
      const a = -Math.PI / 2 + (i - 1) * 0.4;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(a) * hubR * 1.34, cy + Math.sin(a) * hubR * 1.34, Math.max(1.2, hubR * 0.035), 0, TAU);
      ctx.fill();
    }
    ctx.restore();
  }
}

export { TONES, FONT_CN, FONT_NUM, FONT_DISPLAY };
