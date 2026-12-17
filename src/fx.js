// 全屏粒子层：环境金色浮尘、金币雨、彩纸、火花、爆仓烟雾、扩散光环。
// 纯 Canvas 2D；支持减少动效；不拦截指针事件。

const CONFETTI_COLORS = ['#F4CE86', '#FFE6A9', '#E0524C', '#6FE3D2', '#B18CFF', '#FF9DB5', '#F6EAD3', '#D9A85A'];
const GOLD = '#F4CE86';
const GOLD_LIGHT = '#FFE6A9';

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

export class FxLayer {
  constructor(canvas, { reduced = false } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.reduced = reduced;
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.particles = [];
    this.embers = [];
    this.time = 0;
    this.resize();
    this.initEmbers();
    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 800;
    this.dpr = dpr;
    this.w = w;
    this.h = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    if (!this.embers.length) this.initEmbers();
  }

  setReduced(v) {
    this.reduced = Boolean(v);
    if (v) this.particles = [];
  }

  initEmbers() {
    const count = this.reduced ? 8 : Math.max(12, Math.min(26, Math.round((this.w * this.h) / 65000)));
    this.embers = Array.from({ length: count }, () => this.makeEmber(true));
  }

  makeEmber(initial = false) {
    return {
      x: rand(0, this.w || 1280),
      y: initial ? rand(0, this.h || 800) : (this.h || 800) + rand(4, 40),
      r: rand(0.8, 2.3),
      vy: rand(8, 24),
      vx: rand(-8, 8),
      phase: rand(0, Math.PI * 2),
      speed: rand(0.3, 0.9),
      alpha: rand(0.12, 0.48),
      hue: Math.random() < 0.24 ? 'teal' : Math.random() < 0.24 ? 'rose' : 'gold',
    };
  }

  add(p) {
    if (this.particles.length > 720) this.particles.splice(0, this.particles.length - 700);
    this.particles.push(p);
  }

  /** 收下/金币格：金币向上喷涌 + 少量火花 */
  burstCoins(x, y, count = 16, opts = {}) {
    if (this.reduced) return;
    const power = opts.power ?? 1;
    for (let i = 0; i < count; i++) {
      const angle = rand(-Math.PI * 0.86, -Math.PI * 0.14);
      const speed = rand(180, 480) * power;
      this.add({
        type: 'coin',
        x: x + rand(-18, 18),
        y: y + rand(-10, 10),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - rand(40, 140),
        gravity: rand(650, 900),
        drag: 0.992,
        size: rand(4, 8.5),
        rot: rand(-1, 1),
        vr: rand(-9, 9),
        life: 0,
        maxLife: rand(0.85, 1.5),
        delay: rand(0, 0.08),
      });
    }
    this.burstSpark(x, y, Math.round(count * 0.5), GOLD_LIGHT, { speed: 1 });
  }

  /** 召唤：柔光星点 + 小光环 */
  burstSummon(x, y, color = '#FFE6A9', count = 14) {
    if (this.reduced) return;
    for (let i = 0; i < count; i++) {
      const angle = rand(0, Math.PI * 2);
      const speed = rand(70, 260);
      this.add({
        type: 'spark',
        x: x + rand(-12, 12),
        y: y + rand(-12, 12),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 30,
        gravity: 120,
        drag: 0.985,
        size: rand(1.4, 3.4),
        color: Math.random() < 0.45 ? color : GOLD_LIGHT,
        life: 0,
        maxLife: rand(0.5, 1.05),
        delay: rand(0, 0.06),
      });
    }
    this.add({ type: 'ring', x, y, vx: 0, vy: 0, radius: 26, growth: 230, life: 0, maxLife: 0.6, color });
  }

  /** 大奖：金币雨 + 彩纸 + 金色光环 + 大量火花 */
  burstJackpot(x, y) {
    if (this.reduced) return;
    this.burstCoins(x, y, 42, { power: 1.35 });
    for (let i = 0; i < 70; i++) {
      this.add({
        type: 'confetti',
        x: x + rand(-140, 140),
        y: y + rand(-80, 40),
        vx: rand(-360, 360),
        vy: rand(-560, -140),
        gravity: rand(420, 680),
        drag: 0.992,
        w: rand(5, 11),
        h: rand(7, 15),
        rot: rand(0, Math.PI * 2),
        vr: rand(-10, 10),
        flutter: rand(0, Math.PI * 2),
        color: pick(CONFETTI_COLORS),
        life: 0,
        maxLife: rand(1.6, 3.0),
        delay: rand(0, 0.2),
      });
    }
    for (let i = 0; i < 3; i++) {
      this.add({
        type: 'ring',
        x,
        y,
        vx: 0,
        vy: 0,
        radius: 40 + i * 34,
        growth: 420 + i * 80,
        life: 0,
        maxLife: 0.8 + i * 0.18,
        color: GOLD_LIGHT,
      });
    }
    this.burstSpark(x, y, 36, GOLD_LIGHT, { speed: 1.6 });
  }

  /** 百万达成：全屏彩纸雨 + 金币 */
  burstGoal() {
    if (this.reduced) return;
    const w = this.w;
    const h = this.h;
    for (let i = 0; i < 190; i++) {
      const fromTop = i < 130;
      this.add({
        type: 'confetti',
        x: fromTop ? rand(0, w) : rand(0, w),
        y: fromTop ? rand(-h * 0.35, -10) : rand(-40, h * 0.2),
        vx: rand(-120, 120),
        vy: fromTop ? rand(160, 420) : rand(80, 260),
        gravity: rand(30, 90),
        drag: 0.997,
        w: rand(6, 13),
        h: rand(9, 18),
        rot: rand(0, Math.PI * 2),
        vr: rand(-7, 7),
        flutter: rand(0, Math.PI * 2),
        color: pick(CONFETTI_COLORS),
        life: 0,
        maxLife: rand(3.2, 6.2),
        delay: rand(0, 0.7),
      });
    }
    for (let i = 0; i < 46; i++) {
      const angle = rand(-Math.PI * 0.9, -Math.PI * 0.1);
      const speed = rand(260, 760);
      this.add({
        type: 'coin',
        x: w / 2 + rand(-80, 80),
        y: h * 0.54 + rand(-30, 30),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - rand(60, 200),
        gravity: rand(520, 800),
        drag: 0.994,
        size: rand(5, 10),
        rot: rand(-1, 1),
        vr: rand(-10, 10),
        life: 0,
        maxLife: rand(1.8, 3.2),
        delay: rand(0, 0.45),
      });
    }
    this.burstSpark(w / 2, h * 0.45, 60, GOLD_LIGHT, { speed: 2.2 });
  }

  /** 爆仓：暗紫烟雾 + 少量下坠余烬 */
  burstBust(x, y) {
    if (this.reduced) return;
    for (let i = 0; i < 18; i++) {
      const angle = rand(0, Math.PI * 2);
      const speed = rand(20, 130);
      this.add({
        type: 'smoke',
        x: x + rand(-24, 24),
        y: y + rand(-14, 20),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - rand(10, 60),
        gravity: -30,
        drag: 0.97,
        size: rand(18, 48),
        color: Math.random() < 0.35 ? '#7C1F3D' : '#2C1B3D',
        life: 0,
        maxLife: rand(0.7, 1.5),
        delay: rand(0, 0.08),
      });
    }
    for (let i = 0; i < 12; i++) {
      this.add({
        type: 'spark',
        x: x + rand(-24, 24),
        y: y + rand(-10, 12),
        vx: rand(-130, 130),
        vy: rand(-200, -30),
        gravity: 520,
        drag: 0.99,
        size: rand(1.2, 2.6),
        color: '#E0524C',
        life: 0,
        maxLife: rand(0.45, 0.9),
        delay: rand(0, 0.06),
      });
    }
  }

  burstSpark(x, y, count = 18, color = GOLD_LIGHT, { speed = 1 } = {}) {
    if (this.reduced) return;
    for (let i = 0; i < count; i++) {
      const angle = rand(0, Math.PI * 2);
      const v = rand(90, 340) * speed;
      this.add({
        type: 'spark',
        x: x + rand(-10, 10),
        y: y + rand(-10, 10),
        vx: Math.cos(angle) * v,
        vy: Math.sin(angle) * v,
        gravity: 180,
        drag: 0.985,
        size: rand(1.3, 3.2),
        color,
        life: 0,
        maxLife: rand(0.35, 0.85),
        delay: rand(0, 0.05),
      });
    }
  }

  /** 居中光环（入席/升级） */
  ringPulse(x, y, color = GOLD, count = 1) {
    if (this.reduced) return;
    for (let i = 0; i < count; i++) {
      this.add({
        type: 'ring',
        x,
        y,
        vx: 0,
        vy: 0,
        radius: 10,
        growth: 260,
        life: 0,
        maxLife: 0.55 + i * 0.12,
        color,
      });
    }
  }

  clear() {
    this.particles = [];
  }

  render(now, dt) {
    const ctx = this.ctx;
    if (!ctx || !this.w || !this.h) return;
    const dpr = this.dpr;
    const step = Math.min(0.05, Math.max(0.001, dt || 0.016));
    this.time += step;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);

    // 环境浮尘
    for (const e of this.embers) {
      e.y -= e.vy * step * (this.reduced ? 0.25 : 1);
      e.x += Math.sin(this.time * e.speed + e.phase) * 10 * step + e.vx * step;
      if (e.y < -12) {
        Object.assign(e, this.makeEmber(false));
      }
      const alpha = e.alpha * (0.6 + 0.4 * Math.sin(this.time * 1.3 + e.phase));
      ctx.beginPath();
      const color = e.hue === 'teal' ? '111,227,210' : e.hue === 'rose' ? '255,157,181' : '244,206,134';
      ctx.fillStyle = `rgba(${color},${Math.max(0, alpha).toFixed(3)})`;
      ctx.arc(e.x, e.y, e.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // 粒子
    const alive = [];
    for (const p of this.particles) {
      if (p.delay > 0) {
        p.delay -= step;
        alive.push(p);
        continue;
      }
      p.life += step;
      const t = p.life / p.maxLife;
      if (t >= 1) continue;
      p.vy += (p.gravity ?? 0) * step;
      if (p.drag) {
        p.vx *= Math.pow(p.drag, step * 60);
        p.vy *= Math.pow(p.drag, step * 60);
      }
      p.x += p.vx * step;
      p.y += p.vy * step;
      if (p.rot != null) p.rot += (p.vr ?? 0) * step;

      if (p.type === 'coin') {
        const alpha = 1 - Math.max(0, (t - 0.72) / 0.28);
        const sx = Math.abs(Math.cos(p.rot ?? 0)) * 0.8 + 0.2;
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha);
        ctx.translate(p.x, p.y);
        ctx.scale(sx, 1);
        const r = p.size;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fillStyle = '#D9A85A';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.82, 0, Math.PI * 2);
        ctx.fillStyle = '#FFE6A9';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(-r * 0.25, -r * 0.28, r * 0.28, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,255,255,.65)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(90,48,18,.55)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
        alive.push(p);
      } else if (p.type === 'spark') {
        const alpha = 1 - t;
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = Math.max(0, alpha);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (1 - t * 0.5), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        alive.push(p);
      } else if (p.type === 'confetti') {
        const alpha = 1 - Math.max(0, (t - 0.78) / 0.22);
        const flutter = Math.sin(p.life * 6 + p.flutter) * 0.7;
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha);
        ctx.translate(p.x + flutter * 8, p.y);
        ctx.rotate(p.rot);
        ctx.scale(1, Math.cos(p.life * 7 + p.flutter) * 0.65 + 0.35);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
        alive.push(p);
      } else if (p.type === 'ring') {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = Math.max(0, (1 - t) * 0.7);
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 2.2 * (1 - t * 0.6);
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius + p.growth * t, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
        alive.push(p);
      } else if (p.type === 'smoke') {
        const alpha = (1 - t) * 0.32;
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (0.7 + t * 1.4), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        alive.push(p);
      }
    }
    this.particles = alive;
  }
}
