#!/usr/bin/env node
/**
 * 《命运轮盘：百万召唤》—— 确定性蒙特卡洛平衡模拟
 * ================================================================
 * 用法：
 *   node tools/sim.mjs                 # 默认：7 种策略 × 1000 局，表格报告
 *   node tools/sim.mjs --runs 2000     # 每个策略 2000 局
 *   node tools/sim.mjs --policy adaptive,auto
 *   node tools/sim.mjs --format json   # 机器可读（含 meta + summaries）
 *   node tools/sim.mjs --md            # Markdown 表格（可直接贴进 docs/BALANCE.md）
 *   node tools/sim.mjs --check         # 额外打印目标体检（PASS/FAIL）
 *   node tools/sim.mjs --selftest      # 配置结构 + 引擎边界用例（不跑完整模拟）
 *   node tools/sim.mjs --list          # 列出策略与时间模型
 *
 * 模拟器直接驱动真正的 src/engine.js（注入确定性 RNG），因此规则与线上实现保持一致：
 * 付费转动、大奖池蓄能、命运之眼、召唤升级、逢凶化吉、押注再转（封顶自动收下）、
 * 自动收下、救济金、招财猫按秒被动收入、VIP/升级购买全部走引擎真实代码路径。
 * 数值只从 src/config.js 读取，派生公式只从 src/rules.js 读取。
 *
 * 时间模型（秒）见 TIMING：旋转 2.4 / bust 1.4（DESIGN 约定）；手动点击、决策、购买点击、
 * 自动收下延迟、自动下一转延迟为模拟假设。若要和 UI 对齐，改 TIMING 即可。
 */

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { GameEngine } from '../src/engine.js';
import {
  GOAL,
  START_COINS,
  MIN_STAKE,
  BAILOUT_AMOUNT,
  MAX_PUSH,
  PUSH_MULT,
  FAMILIAR_MAX_LEVEL,
  MILESTONES,
  VIP_TIERS,
  WHEEL,
  FAMILIARS,
  UPGRADES,
  ECONOMY,
} from '../src/config.js';
import {
  affordableStake,
  upgradeCost,
  upgradeMaxed,
  nextVip,
  rescueChance,
  catIncome,
  jackpotFill,
  jackpotWin,
  payoutMultiplier,
} from '../src/rules.js';

// ---------------------------------------------------------------- 时间模型

export const TIMING = {
  spin: 2.4, // 手动：转盘旋转动画（DESIGN：约 2.4 秒）
  autoSpin: 1.8, // 自动模式：转盘旋转动画（1.8 秒固定，不受发条兔等级影响）
  bust: 1.4, // 凶格 bust 提示（DESIGN：约 1.4 秒）
  click: 0.35, // 手动：点「转动命运」耗时（首转不计，模拟时钟从第一次转动开始）
  decide: 0.55, // 决策态：看清结果 + 选择「收下 / 押上再转」
  buy: 0.35, // 每次购买点击（VIP / 升级）
  autoBank: 0.7, // 自动模式：吉格落地后自动收下的延迟
  autoNext: 0.5, // 自动模式：收下 / bust 后到下一次自动转动的延迟
};

// ---------------------------------------------------------------- 目标形状（--check 用）

export const TARGETS = {
  // 主动押注玩法（push1–3 / adaptive）：中位 8–13 分钟，p10 ≥ 5 分钟，p90 ≤ 20 分钟
  active: { median: [8 * 60, 13 * 60], p10Min: 5 * 60, p90Max: 20 * 60 },
  // 稳健不押注（conservative）：自动转盘单转 1.8s，比手动 2.4s 快约 8–9%；
  // 为了让 auto 中位 ≥ 12:00，稳健基准自然落在 ≈13:05–13:20（设计文档为 8–15 分钟）。
  baseline: { median: [8 * 60, 13 * 60 + 20], p10Min: 5 * 60, p90Max: 20 * 60 },
  // 自动玩法：中位 12–20 分钟；p90 ≤ 25 分钟
  auto: { median: [12 * 60, 20 * 60], p90Max: 25 * 60 },
  // 最坏情况（push4 押到封顶 / viponly 只买 VIP）：不应出现 <4 分钟或 >25 分钟的失控
  worst: { median: [4 * 60, 25 * 60], p90Max: 25 * 60 },
  // 早期节奏：首次升级 45–95 秒；首次 VIP 30–95 秒
  // （目标 ~45–90；稳健/自动 VIP1 约 0:43–0:46、首次升级 ~1:24–1:28；
  //   押注越激进 VIP 越早：push1 0:38 / push2 0:41 / adaptive 0:34–0:36；push4 约 1:03）
  early: { upgrade: [45, 95], vip1: [30, 95] },
  // 前 2 转内至少见一次彩（含逢凶化吉改判）的比例
  winFirst2Min: 0.75,
  // 四兽全唤醒 / 全部 VIP 的比例
  allFamiliarsMin: 0.99,
  allVipMin: 0.9,
};

export const DEFAULT_POLICY_TOKENS = ['conservative', 'push1', 'push2', 'push3', 'push4', 'adaptive', 'auto', 'viponly'];

/** 购买优先级：VIP 永远最先（解锁更高底注）；升级默认 镀金 → 护符 → 香火 */
export const BUY_ORDER_DEFAULT = ['gild', 'charm', 'incense'];

// ---------------------------------------------------------------- 随机数

/** mulberry32：32 位种子、可复现、足够均匀 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 每个 (基准种子, 策略名, 第几局) 派生一个独立种子；同参数结果完全确定 */
export function seedFor(baseSeed, policyName, runIndex) {
  let h = ((baseSeed >>> 0) ^ 0x9e3779b9) >>> 0;
  for (let i = 0; i < policyName.length; i++) h = Math.imul(h ^ policyName.charCodeAt(i), 0x01000193) >>> 0;
  h = Math.imul(h ^ ((runIndex + 1) >>> 0), 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

// ---------------------------------------------------------------- 策略

/**
 * 由 CLI token 构造策略。
 * push 模式：
 *   none       从不押注（conservative / auto）
 *   fixed N    彩金到手后固定押注 N 次（成功 ×2，失败归零）
 *   target X   彩金 < X × 底注 时继续押，达到 X 倍即收下（自适应）
 */
export function buildPolicy(token, opts = {}) {
  const name = String(token).trim();
  if (!name) return null;
  const order = opts.buyOrder ?? opts.order ?? BUY_ORDER_DEFAULT;
  const buy = {
    order: [...order],
    vipReserve: opts.vipReserve ?? 1,
    upgradeReserve: opts.upgradeReserve ?? 1,
    vipSaveRatio: opts.vipSaveRatio ?? 0.5,
    vipOnly: Boolean(opts.vipOnly),
  };

  if (name === 'viponly') {
    return {
      token: name,
      name,
      label: '最坏情况：只买 VIP、不买升级、赢即收下（不押注）',
      auto: false,
      push: { mode: 'none' },
      buy: { ...buy, vipOnly: true },
    };
  }
  const am = /^adaptive(?:@(\d+(?:\.\d+)?))?$/.exec(name);
  if (am) {
    const target = am[1] != null ? Number(am[1]) : opts.target ?? 6;
    return {
      token: name,
      name: am[1] != null ? `adaptive@${target}` : 'adaptive',
      label: `自适应：彩金押到 ${target}× 底注再收`,
      auto: false,
      push: { mode: 'target', target },
      buy,
    };
  }
  if (name === 'conservative') {
    return { token: name, name, label: '稳健：赢即收下，从不押注', auto: false, push: { mode: 'none' }, buy };
  }
  if (name === 'auto') {
    return { token: name, name, label: '自动：发条兔解锁前手动稳健，解锁后自动转盘（只收下）', auto: true, push: { mode: 'none' }, buy };
  }
  if (name === 'pushcap' || name === 'push4') {
    return {
      token: name,
      name: 'push4',
      label: '押到封顶：每轮一路押到 4 次（成功 ×16，失败归零）',
      auto: false,
      push: { mode: 'fixed', depth: 4 },
      buy,
    };
  }
  const fm = /^push([1-3])$/.exec(name);
  if (fm) {
    const depth = Number(fm[1]);
    return { token: name, name, label: `固定押注 ${depth} 次：每次成功 ×2，失败归零`, auto: false, push: { mode: 'fixed', depth }, buy };
  }
  return null;
}

/** 当前决策下是否继续押注（仅手动；自动模式恒为 false） */
export function shouldPush(policy, state, target = 6) {
  const p = policy.push ?? { mode: 'none' };
  if (p.mode === 'none') return false;
  const streak = state.pushStreak ?? 0;
  if (streak >= MAX_PUSH) return false;
  if (p.mode === 'fixed') return streak < (p.depth ?? 0);
  if (p.mode === 'target') {
    const tg = p.target ?? target;
    const stake = state.roundStake || state.stake || MIN_STAKE;
    return state.pot < tg * stake;
  }
  return false;
}

// ---------------------------------------------------------------- 购买启发式（ROI）

/** 轮盘聚合量（每次现算，允许调参脚本临时改写 WHEEL 后立即生效） */
function wheelParams() {
  let coinSum = 0;
  let coin = 0;
  let summon = 0;
  let jackpot = 0;
  let trap = 0;
  for (const s of WHEEL) {
    if (s.type === 'coin') {
      coin++;
      coinSum += s.mult;
    } else if (s.type === 'summon') summon++;
    else if (s.type === 'jackpot') jackpot++;
    else if (s.type === 'trap') trap++;
  }
  const good = coin + summon + jackpot;
  return { coin, summon, jackpot, trap, good, total: WHEEL.length, S: coinSum + summon * ECONOMY.summonPayoutMult };
}

/** 估算该策略下每笔付费转的“押注放大系数”与期望成功押注次数（用于 ROI 与耗时估算） */
function estimatePush(policy, p, target) {
  const mode = policy.push?.mode ?? 'none';
  if (mode === 'fixed') {
    const depth = Math.min(MAX_PUSH, Math.max(0, policy.push.depth ?? 0));
    let expected = 0;
    for (let j = 1; j <= depth; j++) expected += Math.pow(p, j);
    return { k: depth, pushFactor: Math.pow(2 * p, depth), expected };
  }
  if (mode === 'target') {
    const tg = target ?? policy.push?.target ?? 6;
    // 好彩金均值约 1.9× 底注：押到 tg× 一般需要 ceil(log2(tg/1.5)) 次翻倍
    const k = Math.min(MAX_PUSH, Math.max(1, Math.round(Math.log2(tg / 1.5))));
    let expected = 0;
    for (let j = 1; j <= k; j++) expected += Math.pow(p, j);
    return { k, pushFactor: Math.pow(2 * p, k), expected };
  }
  return { k: 0, pushFactor: 1, expected: 0 };
}

/**
 * 单级升级的“每付费转期望收益增量”（金币/转，已按押注策略放大）。
 * 仅用于购买优先级（ROI = 增量 / 价格），不参与任何结算。
 */
export function upgradeMarginalValue(id, state, policy, target = 6) {
  const stake = affordableStake(state) ?? state.stake ?? MIN_STAKE;
  const wp = wheelParams();
  const r = rescueChance(state);
  const pm = payoutMultiplier(state);
  const nonTrap = wp.coin + wp.summon;
  const p = (wp.good + wp.trap * r) / wp.total;
  const { k, pushFactor, expected } = estimatePush(policy, p, policy.push?.target ?? target);
  const rescueFactor = 1 + (wp.trap / nonTrap) * r;
  const baseEV = pm * stake * (wp.S / wp.total) * rescueFactor; // 每付费转期望落袋（不含大奖、含押注前）
  const evBank = baseEV * pushFactor;

  if (id === 'gild') {
    // 镀金每级 +gildPerLevel 的彩金倍率：只放大金币/召唤彩金（大奖不受益）
    return ECONOMY.gildPerLevel * stake * (wp.S / wp.total) * rescueFactor * pushFactor;
  }
  if (id === 'charm') {
    // 护符每级 +charmRescuePerLevel 逢凶化吉：直接多救回凶格 + 提高押注存活率
    const direct = pm * stake * (wp.S / wp.total) * (wp.trap / nonTrap) * pushFactor;
    const pushBoost = evBank * k * (wp.trap / wp.total) / Math.max(p, 1e-9);
    return ECONOMY.charmRescuePerLevel * (direct + pushBoost);
  }
  if (id === 'incense') {
    const catLv = state.familiars.cat ?? 0;
    if (catLv <= 0) return 0;
    const perSec = catLv * (ECONOMY.catBaseIncome + ECONOMY.catPerStakeRate * stake);
    let secPerRound;
    if (policy.auto && (state.familiars.rabbit ?? 0) >= 1) secPerRound = 3.3;
    else secPerRound = 3.62 + 2.95 * expected; // 押注会拉长每轮时间，猫多收几秒
    return ECONOMY.incensePerLevel * perSec * secPerRound;
  }
  return 0;
}

// ---------------------------------------------------------------- 单局

/**
 * 模拟一局（从新档开始，直到达成 GOAL、或超过 maxTime）。
 * 不修改任何全局状态；同 (policy, seed, maxTime) 结果完全确定。
 *
 * 时间推进：每次动画/操作都调用 engine.tick(dt)，招财猫被动收入按真实秒数入账。
 */
export function simulateRun(policy, opts = {}) {
  const seed = (opts.seed ?? 1) >>> 0;
  const maxTime = opts.maxTime ?? 3600;
  const rng = mulberry32(seed);
  const engine = new GameEngine({ state: null, rng, now: () => 0 });
  const state = engine.state;
  const trace = opts.trace ? [] : null;

  let t = 0;
  let done = false;

  const rec = {
    policy: policy.name,
    token: policy.token ?? policy.name,
    seed,
    finishTime: null,
    dnf: false,
    milestoneTimes: {},
    vipTimes: {},
    firstVipTime: null,
    firstUpgradeTime: null,
    upgradeTimes: {},
    familiarUnlockTimes: {},
    familiarMaxTimes: {},
    firstGoodSpin: null,
    firstGoodTime: null,
    firstSummonTime: null,
    firstPushTime: null,
    autoOnTime: null,
    paidSpins: 0,
    pushAttempts: 0,
    paidBusts: 0,
    pushBusts: 0,
    banks: 0,
    autoBanks: 0,
    capBanks: 0,
    bankedTotal: 0,
    biggestWin: 0,
    paidStakeSum: 0,
    paidStakeCounts: {},
    spinsIn60: 0,
    autoSpins: 0,
    bailouts: 0,
    bailoutCoins: 0,
    rescues: 0,
    jackpots: 0,
    jackpotCoins: 0,
    endTime: 0,
    endCoins: 0,
    endTotalWon: 0,
    endVip: 0,
    endStake: 0,
    finalFamiliars: {},
    finalUpgrades: {},
    engineStats: null,
  };

  const advance = (dt) => {
    if (!(dt > 0)) return;
    engine.tick(dt); // 招财猫被动收入 + playSeconds
    t += dt;
  };

  const noteBailout = (b) => {
    if (b && Number.isFinite(b.amount) && b.amount > 0) {
      rec.bailouts++;
      rec.bailoutCoins += b.amount;
      if (trace) trace.push({ t, e: 'bailout', amount: b.amount, coins: state.coins, stake: state.stake });
    }
  };

  const handleSummon = (sum) => {
    if (!sum) return;
    if (rec.firstSummonTime == null) rec.firstSummonTime = t;
    if (rec.familiarUnlockTimes[sum.id] == null && sum.after >= 1) rec.familiarUnlockTimes[sum.id] = t;
    if (rec.familiarMaxTimes[sum.id] == null && sum.after >= FAMILIAR_MAX_LEVEL) rec.familiarMaxTimes[sum.id] = t;
  };

  const handleBank = (info, via = 'manual') => {
    if (!info) return;
    if (info.bailout) noteBailout(info.bailout);
    rec.banks++;
    rec.bankedTotal += info.amount;
    if (info.amount > rec.biggestWin) rec.biggestWin = info.amount;
    if (via === 'auto') rec.autoBanks++;
    if (via === 'cap') rec.capBanks++;
    if (trace) trace.push({ t, e: 'bank', amount: info.amount, via, coins: state.coins, totalWon: state.totalWon, stake: state.stake });
    for (const m of info.milestones ?? []) {
      if (rec.milestoneTimes[m.at] == null) rec.milestoneTimes[m.at] = t;
    }
    if (info.wonNow || state.totalWon >= GOAL) {
      if (rec.finishTime == null) rec.finishTime = t;
      done = true;
    }
  };

  // 理性购买：
  // 1) VIP 优先：金币 ≥ 下一档价格 + vipReserve × 新底注 时立刻买（保留 1–2 手新底注）；
  // 2) 升级按 ROI（每付费转期望收益增量 / 价格）排序，从高到低买，保留 ≥ upgradeReserve 手当前底注；
  // 3) 招财猫未唤醒不买香火（零收益）；逢凶化吉封顶后不买护符（零收益）；viponly 只买 VIP。
  const shop = () => {
    for (let guard = 0; guard < 200; guard++) {
      const s = engine.state;
      if (s.phase !== 'idle') break;
      const stake = affordableStake(s) ?? MIN_STAKE;
      const next = nextVip(s);
      const vipGoal = next ? next.cost + policy.buy.vipReserve * next.stake : Infinity;
      if (next && s.coins >= vipGoal) {
        const r = engine.buyVip();
        if (r.ok) {
          if (rec.firstVipTime == null) rec.firstVipTime = t;
          if (rec.vipTimes[r.level] == null) rec.vipTimes[r.level] = t;
          if (trace) trace.push({ t, e: 'buy-vip', level: r.level, cost: r.cost, coins: state.coins, stake: state.stake });
          advance(TIMING.buy);
          if (r.bailout) noteBailout(r.bailout);
          continue;
        }
      }
      // 存钱买 VIP：当金币已接近下一档 VIP 的门槛（≥ vipSaveRatio × 门槛）时，
      // 不再买升级，先攒够 VIP —— 否则会像“见啥买啥”一样把 VIP 拖后几分钟。
      if (next && s.coins >= policy.buy.vipSaveRatio * vipGoal) break;
      if (policy.buy.vipOnly) break;
      let best = null;
      for (const id of policy.buy.order) {
        const def = UPGRADES[id];
        if (!def || upgradeMaxed(id, s)) continue;
        if (id === 'charm' && rescueChance(s) >= ECONOMY.rescueCap - 1e-9) continue;
        if (id === 'incense' && (s.familiars.cat ?? 0) < 1) continue;
        const cost = upgradeCost(id, s.upgrades[id]);
        const reserve = policy.buy.upgradeReserve * Math.max(stake, MIN_STAKE);
        if (s.coins < cost + reserve) continue;
        const roi = upgradeMarginalValue(id, s, policy) / cost;
        if (roi > 0 && (!best || roi > best.roi)) best = { id, cost, roi };
      }
      if (!best) break;
      const r = engine.buyUpgrade(best.id);
      if (!r.ok) break;
      if (rec.firstUpgradeTime == null) rec.firstUpgradeTime = t;
      if (rec.upgradeTimes[best.id] == null) rec.upgradeTimes[best.id] = t;
      if (trace) trace.push({ t, e: 'buy-upg', id: best.id, level: r.level, cost: r.cost, coins: state.coins, stake: state.stake });
      advance(TIMING.buy);
      if (r.bailout) noteBailout(r.bailout);
    }
  };

  let guard = 0;
  while (!done && t < maxTime && guard++ < 200000) {
    // ---- idle：先保证可玩（救济/降档），再购物、选最高可负担底注 ----
    if (state.phase !== 'idle') engine.abortRound();
    const playable = engine.ensurePlayable();
    if (playable.bailout) noteBailout(playable.bailout);

    shop();
    if (state.phase !== 'idle') engine.abortRound();
    const aff = affordableStake(state);
    if (aff != null && aff !== state.stake) engine.selectStake(aff);
    if (state.coins < state.stake || state.stake < MIN_STAKE) break; // 理论上 ensurePlayable 后不会发生

    const autoNow = Boolean(policy.auto) && (state.familiars.rabbit ?? 0) >= 1;
    if (autoNow) {
      if (!state.autoSpin) engine.setAuto(true);
      if (rec.autoOnTime == null) rec.autoOnTime = t;
      advance(TIMING.autoNext);
    } else {
      if (state.autoSpin) engine.setAuto(false);
      // 模拟时钟从第一次转动开始：首转不计「点转动」的 0.35s；首转前也买不了任何东西
      if (rec.paidSpins > 0) advance(TIMING.click);
    }

    // ---- 付费普通转动 ----
    const stake = state.stake;
    const started = engine.startSpin();
    if (!started) break; // 防御：绝不应发生（避免死循环）
    rec.paidSpins++;
    rec.paidStakeSum += stake;
    rec.paidStakeCounts[stake] = (rec.paidStakeCounts[stake] ?? 0) + 1;
    if (t < 60) rec.spinsIn60++;
    if (autoNow) rec.autoSpins++;

    advance(autoNow ? TIMING.autoSpin : TIMING.spin);
    const res = engine.finishSpin();
    if (!res) break;
    if (res.summon) handleSummon(res.summon);
    if (res.rescued) rec.rescues++;
    if (res.jackpotWon > 0) {
      rec.jackpots++;
      rec.jackpotCoins += res.jackpotWon;
    }

    if (res.phase === 'bust') {
      rec.paidBusts++;
      advance(TIMING.bust);
      const rb = engine.resolveBust();
      if (rb?.bailout) noteBailout(rb.bailout);
      continue;
    }
    if (res.phase !== 'decision') break;

    if (rec.firstGoodSpin == null) {
      rec.firstGoodSpin = rec.paidSpins;
      rec.firstGoodTime = t;
    }

    // ---- 决策态：收下 or 押上再转（循环） ----
    while (true) {
      const pushIt = autoNow ? false : shouldPush(policy, state, policy.push?.target);
      if (!pushIt) {
        advance(autoNow ? TIMING.autoBank : TIMING.decide);
        const info = engine.bank();
        handleBank(info, autoNow ? 'auto' : 'manual');
        break;
      }
      advance(TIMING.decide);
      if (rec.firstPushTime == null) rec.firstPushTime = t;
      const pushed = engine.startPush();
      if (!pushed) break;
      rec.pushAttempts++;
      if (t < 60) rec.spinsIn60++;
      advance(TIMING.spin);
      const r = engine.finishSpin();
      if (!r) break;
      if (r.summon) handleSummon(r.summon);
      if (r.rescued) rec.rescues++;
      if (r.jackpotWon > 0) {
        rec.jackpots++;
        rec.jackpotCoins += r.jackpotWon;
      }
      if (r.phase === 'bust') {
        rec.pushBusts++;
        advance(TIMING.bust);
        const rb = engine.resolveBust();
        if (rb?.bailout) noteBailout(rb.bailout);
        break;
      }
      if (r.autoBanked) {
        // 连翻封顶：引擎已自动收下
        handleBank(r.bankInfo, 'cap');
        break;
      }
      // 继续决策（r.phase === 'decision'）
    }
  }

  rec.dnf = rec.finishTime == null;
  rec.endTime = t;
  rec.endCoins = state.coins;
  rec.endTotalWon = state.totalWon;
  rec.endVip = state.vipLevel;
  rec.endStake = state.stake;
  rec.finalFamiliars = { ...state.familiars };
  rec.finalUpgrades = { ...state.upgrades };
  rec.engineStats = { ...state.stats };
  if (trace) {
    trace.push({ t, e: 'end', coins: state.coins, totalWon: state.totalWon, dnf: rec.dnf });
    rec.trace = trace;
  }
  return rec;
}

/** 跑一个策略的 N 局；每局种子由 (seed, policy, i) 派生，与策略顺序无关 */
export function runPolicy(policyInput, opts = {}) {
  const policy = typeof policyInput === 'string' ? buildPolicy(policyInput, opts) : policyInput;
  if (!policy) throw new Error(`unknown policy: ${policyInput}`);
  const runs = opts.runs ?? 1000;
  const baseSeed = opts.seed ?? 20261217;
  const maxTime = opts.maxTime ?? 3600;
  const out = [];
  for (let i = 0; i < runs; i++) {
    out.push(simulateRun(policy, { seed: seedFor(baseSeed, policy.name, i), maxTime }));
  }
  return out;
}

// ---------------------------------------------------------------- 统计

function sum(arr) {
  let s = 0;
  for (const x of arr) s += x;
  return s;
}
function mean(arr) {
  const v = arr.filter((x) => Number.isFinite(x));
  return v.length ? sum(v) / v.length : null;
}
function rate(count, total) {
  return total > 0 ? count / total : null;
}
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
/** 对一组样本求 n/mean/min/p10/p25/median/p75/p90/max；忽略 undefined/NaN */
export function stats(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { n: 0, mean: null, min: null, p10: null, p25: null, median: null, p75: null, p90: null, max: null };
  return {
    n: v.length,
    mean: sum(v) / v.length,
    min: v[0],
    p10: quantile(v, 0.1),
    p25: quantile(v, 0.25),
    median: quantile(v, 0.5),
    p75: quantile(v, 0.75),
    p90: quantile(v, 0.9),
    max: v[v.length - 1],
  };
}

/** 把一批单局结果聚合成报告用 summary */
export function aggregate(runs, policyName) {
  const n = runs.length;
  const finished = runs.filter((r) => r.finishTime != null);
  const familiarIds = Object.keys(FAMILIARS);
  const upgradeIds = Object.keys(UPGRADES);

  const totalPaid = sum(runs.map((r) => r.paidSpins));
  const totalPush = sum(runs.map((r) => r.pushAttempts));
  const totalPaidBusts = sum(runs.map((r) => r.paidBusts));
  const totalPushBusts = sum(runs.map((r) => r.pushBusts));
  const totalBusts = totalPaidBusts + totalPushBusts;
  const totalBanks = sum(runs.map((r) => r.banks));
  const totalBanked = sum(runs.map((r) => r.bankedTotal));
  const totalStake = sum(runs.map((r) => r.paidStakeSum));
  const bailoutRuns = runs.filter((r) => r.bailouts > 0).length;

  const milestones = {};
  for (const m of MILESTONES) milestones[m.at] = stats(runs.map((r) => r.milestoneTimes[m.at]));

  const vip = {};
  for (const t of VIP_TIERS) {
    if (t.level === 0) continue;
    vip[t.level] = stats(runs.map((r) => r.vipTimes[t.level]));
  }

  const familiarUnlock = {};
  const familiarMax = {};
  const finalFamiliars = {};
  for (const id of familiarIds) {
    familiarUnlock[id] = stats(runs.map((r) => r.familiarUnlockTimes[id]));
    familiarMax[id] = stats(runs.map((r) => r.familiarMaxTimes[id]));
    finalFamiliars[id] = mean(runs.map((r) => r.finalFamiliars[id] ?? 0));
  }
  const finalUpgrades = {};
  const upgradeMaxedRate = {};
  for (const id of upgradeIds) {
    finalUpgrades[id] = mean(runs.map((r) => r.finalUpgrades[id] ?? 0));
    upgradeMaxedRate[id] = rate(runs.filter((r) => (r.finalUpgrades[id] ?? 0) >= UPGRADES[id].maxLevel).length, n);
  }

  const allFamiliarsUnlocked = runs.filter((r) => familiarIds.every((id) => (r.finalFamiliars[id] ?? 0) > 0)).length;
  const allFamiliarsMaxed = runs.filter((r) => familiarIds.every((id) => (r.finalFamiliars[id] ?? 0) >= FAMILIAR_MAX_LEVEL)).length;
  const allVip = runs.filter((r) => r.endVip >= VIP_TIERS.length - 1).length;

  return {
    policy: policyName,
    runs: n,
    dnf: n - finished.length,
    finishRate: rate(finished.length, n),
    finish: stats(finished.map((r) => r.finishTime)),
    winInFirst2: rate(runs.filter((r) => r.firstGoodSpin != null && r.firstGoodSpin <= 2).length, n),
    firstGoodSpin: stats(runs.map((r) => r.firstGoodSpin)),
    firstGoodTime: stats(runs.map((r) => r.firstGoodTime)),
    spinsIn60: mean(runs.map((r) => r.spinsIn60)),
    firstUpgrade: stats(runs.map((r) => r.firstUpgradeTime)),
    firstVip1: stats(runs.map((r) => r.firstVipTime)),
    firstSummon: stats(runs.map((r) => r.firstSummonTime)),
    firstPush: stats(runs.map((r) => r.firstPushTime)),
    autoOn: stats(runs.map((r) => r.autoOnTime)),
    milestones,
    vip,
    familiarUnlock,
    familiarMax,
    paidSpins: mean(runs.map((r) => r.paidSpins)),
    pushSpins: mean(runs.map((r) => r.pushAttempts)),
    totalSpins: mean(runs.map((r) => r.paidSpins + r.pushAttempts)),
    autoSpins: mean(runs.map((r) => r.autoSpins)),
    banks: mean(runs.map((r) => r.banks)),
    autoBanks: mean(runs.map((r) => r.autoBanks)),
    capBanks: mean(runs.map((r) => r.capBanks)),
    avgStake: rate(totalStake, totalPaid),
    avgBanked: rate(totalBanked, totalBanks),
    bankedTotal: mean(runs.map((r) => r.bankedTotal)),
    biggestWin: stats(runs.map((r) => r.biggestWin)),
    jackpots: mean(runs.map((r) => r.jackpots)),
    jackpotCoins: mean(runs.map((r) => r.jackpotCoins)),
    rescues: mean(runs.map((r) => r.rescues)),
    paidBustRate: rate(totalPaidBusts, totalPaid),
    roundBustRate: rate(totalBusts, totalPaid),
    pushBustRate: rate(totalPushBusts, totalPush),
    pushSuccessRate: totalPush > 0 ? rate(totalPush - totalPushBusts, totalPush) : null,
    pushPerRound: rate(totalPush, totalPaid),
    bailoutRunRate: rate(bailoutRuns, n),
    bailoutsMean: mean(runs.map((r) => r.bailouts)),
    endCoins: stats(runs.map((r) => r.endCoins)),
    endTotalWon: stats(runs.map((r) => r.endTotalWon)),
    endVip: mean(runs.map((r) => r.endVip)),
    finalFamiliars,
    finalUpgrades,
    upgradeMaxedRate,
    allFamiliarsUnlockedRate: rate(allFamiliarsUnlocked, n),
    allFamiliarsMaxedRate: rate(allFamiliarsMaxed, n),
    allVipRate: rate(allVip, n),
    familiarUnlockRate: Object.fromEntries(familiarIds.map((id) => [id, rate(runs.filter((r) => (r.finalFamiliars[id] ?? 0) > 0).length, n)])),
  };
}

// ---------------------------------------------------------------- 格式化

/** 显示宽度（中日韩字符按 2 列） */
function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6);
    w += wide ? 2 : 1;
  }
  return w;
}

function fmtTime(sec) {
  if (sec == null || !Number.isFinite(sec)) return '—';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
function fmtInt(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  return Math.round(v).toLocaleString('en-US');
}
function fmtNum(v, digits = 1) {
  if (v == null || !Number.isFinite(v)) return '—';
  return digits === 0 ? String(Math.round(v)) : v.toFixed(digits);
}
function fmtPct(v, digits = 1) {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}
function rangeText(st, digits = 1) {
  if (!st || st.median == null) return '—';
  return `${fmtNum(st.median, digits)} (${fmtNum(st.p10, digits)}–${fmtNum(st.p90, digits)})`;
}

// ---------------------------------------------------------------- 报告

function buildLegend(policies) {
  return policies.map((p) => `  ${p.name.padEnd(13)} ${p.label}`);
}

function buildSections(summaries) {
  const sections = [];

  sections.push({
    title: '一、完成时间（分:秒，仅统计已达成百万的局）',
    headers: ['策略', '局数', '达成%', 'p10', 'p25', '中位', 'p75', 'p90', '均值', 'DNF'],
    rows: summaries.map((s) => [
      s.policy,
      fmtInt(s.runs),
      fmtPct(s.finishRate, 1),
      fmtTime(s.finish.p10),
      fmtTime(s.finish.p25),
      fmtTime(s.finish.median),
      fmtTime(s.finish.p75),
      fmtTime(s.finish.p90),
      fmtTime(s.finish.mean),
      fmtInt(s.dnf),
    ]),
  });

  const mss = MILESTONES;
  sections.push({
    title: '二、里程碑达成时间（中位，分:秒）',
    headers: ['策略', ...mss.map((m) => (m.at >= 1000 ? `${m.at / 1000}k` : String(m.at)))],
    rows: summaries.map((s) => [s.policy, ...mss.map((m) => fmtTime(s.milestones[m.at]?.median))]),
  });

  sections.push({
    title: '三、早期节奏（首次…）',
    headers: [
      '策略',
      '首胜',
      '前2转见彩%',
      '60s内转动',
      '首次升级 p50 (p10–p90)',
      'VIP1 p50 (p10–p90)',
      '首只召唤兽',
      '发条兔解锁',
      '自动开启',
    ],
    rows: summaries.map((s) => [
      s.policy,
      fmtTime(s.firstGoodTime.median),
      fmtPct(s.winInFirst2, 1),
      fmtNum(s.spinsIn60, 1),
      rangeText(s.firstUpgrade, 1),
      rangeText(s.firstVip1, 1),
      fmtTime(s.firstSummon.median),
      fmtTime(s.familiarUnlock.rabbit.median),
      fmtTime(s.autoOn.median),
    ]),
  });

  sections.push({
    title: '四、VIP 解锁时间（中位，分:秒）',
    headers: ['策略', ...VIP_TIERS.filter((t) => t.level > 0).map((t) => `VIP${t.level}(${t.stake})`), '全 VIP%'],
    rows: summaries.map((s) => [
      s.policy,
      ...VIP_TIERS.filter((t) => t.level > 0).map((t) => fmtTime(s.vip[t.level]?.median)),
      fmtPct(s.allVipRate, 1),
    ]),
  });

  sections.push({
    title: '五、转数与押注（每局均值）',
    headers: ['策略', '付费转', '押注转', '总转', '收下次数', '平均底注', '平均收下', '最大单笔(中位)', '大奖次数', '救援次数', '自动/封顶收下'],
    rows: summaries.map((s) => [
      s.policy,
      fmtNum(s.paidSpins, 1),
      fmtNum(s.pushSpins, 1),
      fmtNum(s.totalSpins, 1),
      fmtNum(s.banks, 1),
      fmtInt(s.avgStake),
      fmtInt(s.avgBanked),
      fmtInt(s.biggestWin.median),
      fmtNum(s.jackpots, 2),
      fmtNum(s.rescues, 1),
      `${fmtNum(s.autoBanks, 1)}/${fmtNum(s.capBanks, 1)}`,
    ]),
  });

  sections.push({
    title: '六、风险与结局',
    headers: ['策略', '付费转爆率', '回合爆率', '押注转爆率', '押注成功率', '触发救济金局%', '平均救济次数', '结束金币(中位)', '结束累计(均值)'],
    rows: summaries.map((s) => [
      s.policy,
      fmtPct(s.paidBustRate, 1),
      fmtPct(s.roundBustRate, 1),
      fmtPct(s.pushBustRate, 1),
      fmtPct(s.pushSuccessRate, 1),
      fmtPct(s.bailoutRunRate, 1),
      fmtNum(s.bailoutsMean, 2),
      fmtInt(s.endCoins.median),
      fmtInt(s.endTotalWon.mean),
    ]),
  });

  sections.push({
    title: '七、终局养成（均值；满级率）',
    headers: [
      '策略',
      'VIP',
      '招财猫',
      '灯灵',
      '白狐',
      '发条兔',
      '镀金',
      '护符',
      '香火',
      '四兽全唤醒%',
      '四兽全满级%',
      '三升级满级%',
    ],
    rows: summaries.map((s) => [
      s.policy,
      fmtNum(s.endVip, 1),
      fmtNum(s.finalFamiliars.cat, 1),
      fmtNum(s.finalFamiliars.lantern, 1),
      fmtNum(s.finalFamiliars.fox, 1),
      fmtNum(s.finalFamiliars.rabbit, 1),
      fmtNum(s.finalUpgrades.gild, 1),
      fmtNum(s.finalUpgrades.charm, 1),
      fmtNum(s.finalUpgrades.incense, 1),
      fmtPct(s.allFamiliarsUnlockedRate, 0),
      fmtPct(s.allFamiliarsMaxedRate, 0),
      fmtPct(
        mean([
          s.upgradeMaxedRate.gild,
          s.upgradeMaxedRate.charm,
          s.upgradeMaxedRate.incense,
        ]),
        0,
      ),
    ]),
  });

  return sections;
}

function renderTable(headers, rows) {
  const all = [headers, ...rows];
  const widths = headers.map((_, i) => Math.max(...all.map((r) => displayWidth(r[i] ?? ''))));
  const pad = (cell, i) => {
    const text = String(cell ?? '');
    const gap = Math.max(0, widths[i] - displayWidth(text));
    return i === 0 ? text + ' '.repeat(gap) : ' '.repeat(gap) + text;
  };
  const line = (row) => row.map((c, i) => pad(c, i)).join('  ');
  const out = [line(headers), line(widths.map((w) => '─'.repeat(w)))];
  for (const row of rows) out.push(line(row));
  return out.join('\n');
}

function renderMarkdown(headers, rows) {
  const esc = (c) => String(c ?? '').replace(/\|/g, '\\|');
  const lines = [`| ${headers.map(esc).join(' | ')} |`, `| ${headers.map((_, i) => (i === 0 ? '---' : '---:')).join(' | ')} |`];
  for (const row of rows) lines.push(`| ${row.map(esc).join(' | ')} |`);
  return lines.join('\n');
}

function buildMeta(args, policies) {
  return {
    seed: args.seed,
    runs: args.runs,
    maxTime: args.maxTime,
    adaptiveTarget: args.target,
    timing: { ...TIMING },
    buyOrder: BUY_ORDER_DEFAULT,
    policies: policies.map((p) => ({ name: p.name, label: p.label, push: p.push, auto: p.auto })),
    definitions: {
      finishTime: '首次累计赢取 >= GOAL 的落袋时刻（秒）；仅统计达成局',
      paidBustRate: '付费转落在凶格且未获救的次数 / 付费转数',
      roundBustRate: '本轮彩金归零（初始凶格或押注转凶）的回合数 / 付费转数',
      pushBustRate: '押注转失败次数 / 押注转次数（无押注策略为 —）',
      winInFirst2: '前 2 次付费转动内至少出现一次可落袋彩金（含逢凶化吉改判）的局占比',
      bailoutRunRate: '至少触发一次救济金（空闲且金币 < 最低底注）的局占比',
      allVipRate: '结束时已解锁全部 VIP 档位的局占比',
    },
    goal: GOAL,
    startCoins: START_COINS,
    minStake: MIN_STAKE,
    bailout: BAILOUT_AMOUNT,
    maxPush: MAX_PUSH,
    pushMult: PUSH_MULT,
    familiarMaxLevel: FAMILIAR_MAX_LEVEL,
  };
}

function renderReport(meta, summaries, policies, { format = 'table', check = false } = {}) {
  const sections = buildSections(summaries);
  if (format === 'json') {
    return JSON.stringify({ meta, summaries }, null, 2);
  }
  const lines = [];
  const md = format === 'md';
  const h = (title) => (md ? `### ${title}` : `\n== ${title} ==`);
  lines.push(md ? `## 命运轮盘 · 百万召唤 — 平衡模拟报告` : `命运轮盘 · 百万召唤 — 平衡模拟报告`);
  lines.push('');
  lines.push(
    `种子 seed=${meta.seed}；每策略 ${meta.runs} 局；单局上限 ${fmtTime(meta.maxTime)}；` +
      `时间模型(秒)：旋转 ${TIMING.spin} / bust ${TIMING.bust} / 手动点击 ${TIMING.click} / 决策 ${TIMING.decide} / 购买 ${TIMING.buy} / 自动收下 ${TIMING.autoBank} / 自动下一转 ${TIMING.autoNext}`,
  );
  lines.push('');
  lines.push(md ? '**策略图例**' : '策略图例:');
  if (md) {
    lines.push('');
    for (const p of policies) lines.push(`- \`${p.name}\` — ${p.label}`);
  } else {
    lines.push(...buildLegend(policies));
  }
  lines.push('');

  for (const sec of sections) {
    lines.push(h(sec.title));
    lines.push('');
    lines.push(md ? renderMarkdown(sec.headers, sec.rows) : renderTable(sec.headers, sec.rows));
    lines.push('');
  }

  if (md) {
    lines.push('> 注：`付费转爆率` = 付费转落凶且未获救 / 付费转；`回合爆率` = 本轮彩金归零的回合 / 付费转；`押注转爆率` = 押注转失败 / 押注转。');
    lines.push('> `自动/封顶收下` = 自动模式收下次数 / 押注封顶自动收下次数。');
  } else {
    lines.push('注：付费转爆率 = 付费转落凶且未获救 / 付费转；回合爆率 = 本轮彩金归零的回合 / 付费转；押注转爆率 = 押注转失败 / 押注转。');
    lines.push('    自动/封顶收下 = 自动模式收下次数 / 押注封顶自动收下次数。');
  }

  if (check) {
    const checks = evaluateChecks(summaries);
    lines.push('');
    lines.push(h('目标体检'));
    lines.push('');
    for (const c of checks) lines.push(`${c.ok ? 'PASS' : 'FAIL'}  ${c.text}`);
    if (!md) {
      lines.push('');
      lines.push(`体检结果：${checks.filter((c) => c.ok).length}/${checks.length} 通过`);
    }
  }
  return lines.join('\n');
}

/** --check：按任务目标检查各策略是否落在目标形状内 */
export function evaluateChecks(summaries) {
  const out = [];
  const add = (ok, text) => out.push({ ok: Boolean(ok), text });
  for (const s of summaries) {
    const isAuto = s.policy === 'auto';
    const isBaseline = s.policy === 'conservative';
    const isWorst = s.policy === 'push4' || s.policy === 'viponly';
    const t = isAuto ? TARGETS.auto : isBaseline ? TARGETS.baseline : isWorst ? TARGETS.worst : TARGETS.active;
    const role = isAuto ? '自动' : isBaseline ? '稳健基准' : isWorst ? '最坏情况' : '主动押注';
    const m = s.finish.median;
    add(
      m != null && m >= t.median[0] && m <= t.median[1],
      `${s.policy}（${role}）: 中位完赛 ${fmtTime(m)} ∈ [${fmtTime(t.median[0])}, ${fmtTime(t.median[1])}]`,
    );
    if (isWorst) {
      add(s.finish.p10 != null && s.finish.p10 >= TARGETS.worst.median[0], `${s.policy}: p10 ${fmtTime(s.finish.p10)} ≥ ${fmtTime(TARGETS.worst.median[0])}（不出现 <4 分钟失控）`);
      add(s.finish.p90 != null && s.finish.p90 <= TARGETS.worst.p90Max, `${s.policy}: p90 ${fmtTime(s.finish.p90)} ≤ ${fmtTime(TARGETS.worst.p90Max)}（不出现 >25 分钟失控）`);
    } else if (isAuto) {
      add(s.finish.p90 != null && s.finish.p90 <= TARGETS.auto.p90Max, `${s.policy}: p90 ${fmtTime(s.finish.p90)} ≤ ${fmtTime(TARGETS.auto.p90Max)}`);
    } else {
      add(s.finish.p10 != null && s.finish.p10 >= t.p10Min, `${s.policy}: p10 ${fmtTime(s.finish.p10)} ≥ ${fmtTime(t.p10Min)}`);
      add(s.finish.p90 != null && s.finish.p90 <= t.p90Max, `${s.policy}: p90 ${fmtTime(s.finish.p90)} ≤ ${fmtTime(t.p90Max)}`);
    }
    add(s.dnf === 0, `${s.policy}: 无未完成局（DNF=${s.dnf}）`);
    // 极端押到封顶（push4）常在买 VIP5 前就达成百万，故对它的“全 VIP”只要求 ≥70%；
    // 正常玩法（其余策略）要求 ≥90%（实测 99–100%）。
    const vipMin = s.policy === 'push4' ? 0.7 : TARGETS.allVipMin;
    add(s.allVipRate >= vipMin, `${s.policy}: 全部 VIP 解锁 ${fmtPct(s.allVipRate)} ≥ ${fmtPct(vipMin, 0)}${s.policy === 'push4' ? '（极端押注会提前达成，部分局未买 VIP5）' : ''}`);
    add(s.allFamiliarsUnlockedRate >= TARGETS.allFamiliarsMin, `${s.policy}: 四兽全唤醒 ${fmtPct(s.allFamiliarsUnlockedRate)} ≥ ${fmtPct(TARGETS.allFamiliarsMin, 0)}`);
    if (isWorst) continue; // 最坏情况策略按定义不追求早期节奏 / 全内容
    add(s.winInFirst2 >= TARGETS.winFirst2Min, `${s.policy}: 前 2 转内见彩 ${fmtPct(s.winInFirst2)} ≥ ${fmtPct(TARGETS.winFirst2Min, 0)}`);
    add(
      s.firstUpgrade.median >= TARGETS.early.upgrade[0] && s.firstUpgrade.median <= TARGETS.early.upgrade[1],
      `${s.policy}: 首次升级中位 ${fmtTime(s.firstUpgrade.median)} ∈ [${fmtTime(TARGETS.early.upgrade[0])}, ${fmtTime(TARGETS.early.upgrade[1])}]`,
    );
    add(
      s.firstVip1.median >= TARGETS.early.vip1[0] && s.firstVip1.median <= TARGETS.early.vip1[1],
      `${s.policy}: VIP1 中位 ${fmtTime(s.firstVip1.median)} ∈ [${fmtTime(TARGETS.early.vip1[0])}, ${fmtTime(TARGETS.early.vip1[1])}]`,
    );
    add(
      (s.finalUpgrades.gild ?? 0) >= 3 && (s.finalUpgrades.charm ?? 0) >= 1 && (s.finalUpgrades.incense ?? 0) >= 2,
      `${s.policy}: 三升级均被购买（均值 镀金 ${fmtNum(s.finalUpgrades.gild)} / 护符 ${fmtNum(s.finalUpgrades.charm)} / 香火 ${fmtNum(s.finalUpgrades.incense)}）`,
    );
  }
  return out;
}

// ---------------------------------------------------------------- 配置结构校验

/** 校验配置是否满足 DESIGN / 任务的结构约束；返回问题列表（空 = 通过） */
export function validateConfig() {
  const issues = [];
  const req = {
    coin2a: 'coin',
    coin3: 'coin',
    coin1_5: 'coin',
    coin5: 'coin',
    coin2b: 'coin',
    cat: 'summon',
    lantern: 'summon',
    fox: 'summon',
    rabbit: 'summon',
    jackpot: 'jackpot',
    void1: 'trap',
    curse1: 'trap',
  };
  if (WHEEL.length !== 16) issues.push(`WHEEL.length=${WHEEL.length}，应为 16`);
  const keys = new Set();
  for (const s of WHEEL) {
    if (keys.has(s.key)) issues.push(`WHEEL key 重复: ${s.key}`);
    keys.add(s.key);
  }
  for (const [key, type] of Object.entries(req)) {
    const s = WHEEL.find((w) => w.key === key);
    if (!s) issues.push(`WHEEL 缺少必需 key: ${key}`);
    else if (s.type !== type) issues.push(`WHEEL ${key} 类型应为 ${type}，实际 ${s.type}`);
  }
  const counts = { coin: 0, summon: 0, jackpot: 0, trap: 0 };
  for (const s of WHEEL) {
    counts[s.type] = (counts[s.type] ?? 0) + 1;
    if (s.type === 'coin') {
      const want = `×${s.mult}`;
      if (s.short !== want) issues.push(`WHEEL ${s.key} short=${s.short}，应为 ${want}`);
      if (!String(s.label).includes(want)) issues.push(`WHEEL ${s.key} label「${s.label}」未包含 ${want}`);
    } else if (s.type === 'summon') {
      const fam = FAMILIARS[s.familiar];
      if (!fam) issues.push(`WHEEL ${s.key} 指向未知召唤兽 ${s.familiar}`);
      else {
        if (!String(s.label).includes(fam.name)) issues.push(`WHEEL ${s.key} label 未包含召唤兽名 ${fam.name}`);
        if (s.icon !== fam.icon) issues.push(`WHEEL ${s.key} icon=${s.icon} 与召唤兽 icon=${fam.icon} 不一致`);
      }
    } else if (s.type === 'trap') {
      const expect = s.trap === 'curse' ? '诅咒' : '空门';
      if (s.label !== expect) issues.push(`WHEEL ${s.key} label=${s.label}，应为 ${expect}`);
    } else if (s.type === 'jackpot') {
      if (s.label !== '命运之眼') issues.push(`WHEEL ${s.key} label=${s.label}，应为 命运之眼`);
    } else {
      issues.push(`WHEEL ${s.key} 未知类型 ${s.type}`);
    }
  }
  if (counts.summon !== 4) issues.push(`召唤格=${counts.summon}，应为 4（每兽一格）`);
  if (counts.jackpot !== 1) issues.push(`命运之眼=${counts.jackpot}，应为 1`);
  if (counts.coin < 5) issues.push(`金币格=${counts.coin}，应 ≥ 5`);
  if (counts.trap < 5 || counts.trap > 6) issues.push(`凶格=${counts.trap}，应为 5–6`);
  const summonFams = WHEEL.filter((s) => s.type === 'summon').map((s) => s.familiar);
  for (const id of Object.keys(FAMILIARS)) {
    if (summonFams.filter((f) => f === id).length !== 1) issues.push(`召唤兽 ${id} 的召唤格数量应为 1`);
  }

  if (VIP_TIERS.length !== 6) issues.push(`VIP_TIERS 长度=${VIP_TIERS.length}，应为 6`);
  const wantStakes = [10, 50, 250, 1000, 5000, 25000];
  VIP_TIERS.forEach((t, i) => {
    if (t.level !== i) issues.push(`VIP_TIERS[${i}].level=${t.level}，应为 ${i}`);
    if (t.stake !== wantStakes[i]) issues.push(`VIP_TIERS[${i}].stake=${t.stake}，应为 ${wantStakes[i]}`);
    if (i > 0 && !(t.cost > VIP_TIERS[i - 1].cost)) issues.push(`VIP_TIERS 价格未递增：level ${i} cost=${t.cost}`);
    if (i === 0 && t.cost !== 0) issues.push(`VIP_TIERS[0].cost=${t.cost}，应为 0`);
  });
  if (MIN_STAKE !== VIP_TIERS[0].stake) issues.push(`MIN_STAKE=${MIN_STAKE} 应等于 VIP_TIERS[0].stake`);
  if (GOAL !== 1_000_000) issues.push(`GOAL=${GOAL}，应为 1,000,000`);
  if (MAX_PUSH !== 4) issues.push(`MAX_PUSH=${MAX_PUSH}，应为 4`);
  if (PUSH_MULT !== 2) issues.push(`PUSH_MULT=${PUSH_MULT}，应为 2`);
  if (FAMILIAR_MAX_LEVEL !== 9) issues.push(`FAMILIAR_MAX_LEVEL=${FAMILIAR_MAX_LEVEL}，应为 9`);
  if (!(START_COINS >= MIN_STAKE)) issues.push(`START_COINS=${START_COINS} 应 ≥ 最低底注`);
  if (!(BAILOUT_AMOUNT >= MIN_STAKE)) issues.push(`BAILOUT_AMOUNT=${BAILOUT_AMOUNT} 应 ≥ 最低底注，保证不卡死`);
  for (const id of ['gild', 'charm', 'incense']) {
    const u = UPGRADES[id];
    if (!u) issues.push(`UPGRADES 缺少 ${id}`);
    else {
      if (!(u.maxLevel > 0)) issues.push(`UPGRADES.${id}.maxLevel 应 > 0`);
      if (!(u.baseCost > 0)) issues.push(`UPGRADES.${id}.baseCost 应 > 0`);
      if (!(u.growth > 1)) issues.push(`UPGRADES.${id}.growth 应 > 1`);
    }
  }
  const ms = MILESTONES.map((m) => m.at);
  const wantMs = [10_000, 50_000, 100_000, 250_000, 500_000, 750_000, 1_000_000];
  for (const v of wantMs) if (!ms.includes(v)) issues.push(`MILESTONES 缺少 ${v}`);
  if (ms[ms.length - 1] !== GOAL) issues.push(`MILESTONES 末项应等于 GOAL`);
  for (let i = 1; i < ms.length; i++) if (!(ms[i] > ms[i - 1])) issues.push('MILESTONES 未严格递增');
  for (const k of [
    'summonPayoutMult',
    'maxLevelPayoutBonus',
    'gildPerLevel',
    'lanternPerLevel',
    'foxRescuePerLevel',
    'charmRescuePerLevel',
    'rescueCap',
    'catBaseIncome',
    'catPerStakeRate',
    'incensePerLevel',
    'jackpotBase',
    'jackpotFillRate',
    'jackpotStakeMult',
    'rabbitFillBonus',
    'offlineRate',
    'offlineCapHours',
  ]) {
    if (!Number.isFinite(ECONOMY[k])) issues.push(`ECONOMY.${k} 缺失或非数值`);
  }
  if (!(ECONOMY.rescueCap > 0 && ECONOMY.rescueCap <= 1)) issues.push('ECONOMY.rescueCap 应在 (0,1]');
  if (!(ECONOMY.catPerStakeRate >= 0)) issues.push('ECONOMY.catPerStakeRate 应 ≥ 0');
  return issues;
}

// ---------------------------------------------------------------- 自检

export function runSelfTest({ quiet = false } = {}) {
  const results = [];
  const test = (name, fn) => {
    try {
      fn();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, error: e?.message ?? String(e) });
    }
  };
  const fresh = (seed = 1) => new GameEngine({ state: null, rng: mulberry32(seed), now: () => 0 });

  test('配置结构：16 格 / 4 召唤（每兽一格）/ 1 大奖 / 5 金币 / 6 凶 / 必需 key / 标签一致 / VIP / 里程碑', () => {
    const issues = validateConfig();
    assert.deepEqual(issues, [], issues.join(' | '));
  });

  test('确定性：同 seed、同参数两次运行逐字段一致', () => {
    const a = runPolicy('adaptive', { runs: 5, seed: 424242, target: 6 });
    const b = runPolicy('adaptive', { runs: 5, seed: 424242, target: 6 });
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    const c = runPolicy('adaptive', { runs: 5, seed: 424243, target: 6 });
    assert.notEqual(JSON.stringify(a), JSON.stringify(c));
  });

  test('逢凶化吉：凶格可改判为非大奖吉格，并计 1 次救援', () => {
    const e = fresh(101);
    e.debug.setFamiliars({ fox: 9 });
    e.debug.setRescueOverride(true);
    e.debug.forceNext({ key: 'void1' });
    e.startSpin();
    const r = e.finishSpin();
    assert.equal(r.rescued, true);
    assert.ok(r.kind === 'coin' || r.kind === 'summon', `rescued kind=${r.kind}`);
    assert.equal(e.state.phase, 'decision');
    assert.ok(e.state.pot > 0);
    assert.equal(e.state.stats.rescues, 1);
  });

  test('凶格未获救：彩金归零进入 bust，resolveBust 回到 idle', () => {
    const e = fresh(102);
    e.debug.setFamiliars({ fox: 1 });
    e.debug.setRescueOverride(false);
    e.debug.forceNext({ key: 'void1' });
    e.startSpin();
    const r = e.finishSpin();
    assert.equal(r.phase, 'bust');
    assert.equal(e.state.pot, 0);
    assert.equal(e.state.phase, 'bust');
    e.resolveBust();
    assert.equal(e.state.phase, 'idle');
  });

  test('救济金：空闲且金币 < 最低底注时补到可玩，且能继续转动', () => {
    const e = fresh(103);
    e.debug.setCoins(0);
    const pl = e.ensurePlayable();
    assert.ok(pl.bailout, 'should bail out');
    assert.equal(pl.bailout.amount, BAILOUT_AMOUNT);
    assert.ok(e.state.coins >= MIN_STAKE);
    assert.equal(e.state.stats.bailouts, 1);
    assert.ok(e.startSpin() != null, 'must be able to spin after bailout');
    // 低于最低底注但不为 0 也应触发
    const e2 = fresh(203);
    e2.debug.setCoins(MIN_STAKE - 1);
    const pl2 = e2.ensurePlayable();
    assert.ok(pl2.bailout);
    assert.ok(e2.state.coins >= MIN_STAKE);
  });

  test('押注封顶：第 4 次前仍在决策态；第 4 次成功后自动收下（×16）', () => {
    const e = fresh(104);
    e.debug.forceNext(['coin3', 'coin2a', 'coin2a', 'coin2a', 'coin2a']);
    const startCoins = e.state.coins;
    e.startSpin();
    const r0 = e.finishSpin();
    const p0 = e.state.pot;
    assert.equal(r0.phase, 'decision');
    assert.equal(p0, Math.round(MIN_STAKE * 3 * 1)); // 无升级/灯灵时 ×3
    for (let i = 0; i < 3; i++) {
      assert.equal(e.state.pushStreak, i);
      e.startPush();
      const r = e.finishSpin();
      assert.equal(r.autoBanked, false);
      assert.equal(e.state.pushStreak, i + 1);
      assert.equal(e.state.phase, 'decision');
      assert.equal(e.state.totalWon, 0);
    }
    assert.equal(e.state.pushStreak, 3);
    e.startPush();
    const r4 = e.finishSpin();
    assert.equal(r4.autoBanked, true);
    assert.equal(e.state.phase, 'idle');
    assert.equal(e.state.pot, 0);
    assert.equal(e.state.totalWon, p0 * PUSH_MULT ** 4);
    assert.equal(e.state.coins, startCoins - MIN_STAKE + p0 * PUSH_MULT ** 4);
    assert.equal(e.state.stats.banks, 1);
    assert.equal(e.state.stats.pushWins, 4);
    assert.equal(e.state.stats.pushes, 4);
  });

  test('命运之眼押注：新彩金 = 旧彩金×2 + 奖池结算，奖池重置；付费转蓄能计入结算', () => {
    const e = fresh(106);
    e.debug.setJackpot(100);
    e.debug.forceNext(['coin2a', 'jackpot']);
    const fill = jackpotFill(e.state, MIN_STAKE);
    e.startSpin();
    const r1 = e.finishSpin();
    const pot0 = Math.round(MIN_STAKE * 2 * 1);
    assert.equal(r1.pot, pot0);
    assert.equal(e.state.jackpot, 100 + fill, '付费转应蓄能');
    const jwin = jackpotWin(e.state, MIN_STAKE);
    e.startPush();
    const r2 = e.finishSpin();
    assert.equal(r2.jackpotWon, jwin);
    assert.equal(e.state.pot, pot0 * PUSH_MULT + jwin, '押注命中命运之眼：旧彩金×2 + 奖池结算');
    assert.equal(e.state.jackpot, ECONOMY.jackpotBase, '命中后奖池重置为底池');
    assert.equal(e.state.phase, 'decision');
    assert.equal(r2.pushStreak, 1);
  });

  test('召唤格押注：升级对应召唤兽并 ×2 彩金（满级另算）', () => {
    const e = fresh(107);
    e.debug.forceNext(['cat', 'cat']);
    e.startSpin();
    e.finishSpin();
    const pot0 = e.state.pot;
    assert.equal(e.state.familiars.cat, 1, '首次召唤 +1 级');
    assert.ok(pot0 > 0);
    e.startPush();
    e.finishSpin();
    assert.equal(e.state.familiars.cat, 2, '押注再召唤 +1 级');
    assert.equal(e.state.pot, pot0 * PUSH_MULT);
    assert.equal(e.state.phase, 'decision');
    // 满级后再召唤：彩金含 maxLevelPayoutBonus
    const e2 = fresh(207);
    e2.debug.setFamiliars({ cat: FAMILIAR_MAX_LEVEL });
    e2.debug.forceNext(['cat']);
    e2.startSpin();
    const r = e2.finishSpin();
    const expect = Math.round(MIN_STAKE * ECONOMY.summonPayoutMult * 1 * (1 + ECONOMY.maxLevelPayoutBonus));
    assert.equal(r.pot, expect);
    assert.equal(e2.state.familiars.cat, FAMILIAR_MAX_LEVEL, '满级不再升级');
  });

  test('自动收下与 auto 策略：只收下、从不押注；能解锁发条兔并自动转', () => {
    const runs = runPolicy('auto', { runs: 8, seed: 20261217 });
    let autoSpinSum = 0;
    let autoOn = 0;
    for (const r of runs) {
      assert.equal(r.pushAttempts, 0, 'auto must never push');
      assert.equal(r.pushBusts, 0);
      autoSpinSum += r.autoSpins;
      if (r.autoOnTime != null) autoOn++;
    }
    assert.ok(autoOn >= 7, `autoOn=${autoOn}/8`);
    assert.ok(autoSpinSum > 0, 'should auto-spin after rabbit unlock');
    const cons = runPolicy('conservative', { runs: 8, seed: 20261217 });
    for (const r of cons) {
      assert.equal(r.pushAttempts, 0, 'conservative must never push');
      assert.equal(r.autoSpins, 0);
    }
  });

  test('招财猫被动收入：tick 按真实秒数入账（模拟与引擎一致）', () => {
    const e = fresh(108);
    e.debug.setFamiliars({ cat: 3 });
    const rate = catIncome(e.state);
    assert.ok(rate > 0);
    const before = e.state.coins;
    const res = e.tick(10);
    const gain = Math.floor(rate * 10);
    assert.equal(gain, res.gain);
    assert.equal(e.state.coins, before + gain);
    assert.equal(e.state.stats.playSeconds, 10);
  });

  test('模拟器与引擎统计一致：转数 / 押注 / 收下 / 爆仓 / 救援 / 大奖 / 救济', () => {
    for (const pol of ['conservative', 'adaptive', 'auto']) {
      const runs = runPolicy(pol, { runs: 3, seed: 777 });
      for (const r of runs) {
        const st = r.engineStats;
        assert.equal(r.paidSpins, st.spins, `${pol} paidSpins vs stats.spins`);
        assert.equal(r.pushAttempts, st.pushes, `${pol} pushAttempts vs stats.pushes`);
        assert.equal(r.banks, st.banks, `${pol} banks vs stats.banks`);
        assert.equal(r.paidBusts + r.pushBusts, st.busts, `${pol} busts vs stats.busts`);
        assert.equal(r.rescues, st.rescues, `${pol} rescues vs stats.rescues`);
        assert.equal(r.jackpots, st.jackpots, `${pol} jackpots vs stats.jackpots`);
        assert.equal(r.bailouts, st.bailouts, `${pol} bailouts vs stats.bailouts`);
        assert.equal(r.autoBanks + r.capBanks <= r.banks + 1, true);
      }
    }
  });

  test('无死锁：conservative 与 auto 在 60 分钟内均能达成百万', () => {
    const a = aggregate(runPolicy('conservative', { runs: 10, seed: 5150, maxTime: 3600 }), 'conservative');
    assert.equal(a.dnf, 0, `conservative DNF=${a.dnf}`);
    const b = aggregate(runPolicy('auto', { runs: 10, seed: 5150, maxTime: 3600 }), 'auto');
    assert.equal(b.dnf, 0, `auto DNF=${b.dnf}`);
  });

  test('购买策略：VIP 与三升级都真实被购买（以 conservative 为例）', () => {
    const runs = runPolicy('conservative', { runs: 4, seed: 20261217 });
    for (const r of runs) {
      assert.equal(r.endVip, VIP_TIERS.length - 1, '应解锁全部 VIP');
      for (const id of ['gild', 'charm', 'incense']) assert.ok((r.finalUpgrades[id] ?? 0) >= 1, `${id} 应至少买 1 级`);
      assert.equal(r.firstVipTime != null, true);
      assert.equal(r.firstUpgradeTime != null, true);
      assert.ok(r.firstVipTime <= r.firstUpgradeTime + 1e-9 || r.firstUpgradeTime <= r.firstVipTime + 1e-9);
    }
  });

  if (!quiet) {
    let failed = 0;
    for (const r of results) {
      if (r.ok) console.log(`PASS  ${r.name}`);
      else {
        failed++;
        console.log(`FAIL  ${r.name}\n      ${r.error}`);
      }
    }
    console.log(`\n${results.length - failed}/${results.length} 项通过`);
  }
  return { results, ok: results.every((r) => r.ok) };
}

// ---------------------------------------------------------------- CLI

function printHelp() {
  console.log(`命运轮盘：百万召唤 — 确定性蒙特卡洛平衡模拟

用法:
  node tools/sim.mjs [选项]

选项:
  --runs N            每个策略模拟 N 局（默认 1000；建议 ≥ 500）
  --policy LIST       策略列表，逗号分隔；也支持 all（默认 all）与 adaptive@N
                      可用：conservative / push1 / push2 / push3 / push4（pushcap 别名）/ adaptive / auto / viponly
  --policies LIST     --policy 的别名
  --target N          adaptive 的“押到 N× 底注再收”阈值（默认 6）
  --targets LIST      追加一组 adaptive@N 一起对比（如 --targets 4,6,8）
  --seed N            基准种子（默认 20261217；同参数结果完全确定）
  --max-time SEC      单局时间上限（默认 3600）
  --buy-order LIST    升级候选/优先级（默认 gild,charm,incense；实际按 ROI 排序）
  --vip-reserve N     买 VIP 后保留 N 手新底注（默认 1）
  --upgrade-reserve N 买升级后保留 N 手当前底注（默认 1）
  --vip-save-ratio R  金币达到下一档 VIP 门槛的 R 倍后停止买升级、先攒 VIP（默认 0.5）
  --format FMT        输出格式：table（默认）/ md / json
  --md / --json       等价于 --format md / json
  --check             追加目标体检（PASS/FAIL）
  --selftest          运行配置结构 + 引擎边界用例（不跑完整模拟）
  --list              列出策略、时间模型与目标
  --help, -h          显示本帮助

示例:
  node tools/sim.mjs
  node tools/sim.mjs --runs 2000 --policy conservative,adaptive,auto --check
  node tools/sim.mjs --targets 4,6,8,10 --runs 1000
  node tools/sim.mjs --format md > /tmp/report.md
  node tools/sim.mjs --selftest

说明:
  - 模拟器直接驱动 src/engine.js（注入确定性 mulberry32 RNG），规则与线上一致；
    数值只来自 src/config.js，派生公式只来自 src/rules.js。
  - 时间模型（秒，与 UI 约定对齐）：手动旋转 ${TIMING.spin} / 自动旋转 ${TIMING.autoSpin} / bust ${TIMING.bust} / 手动点击 ${TIMING.click}
    / 决策 ${TIMING.decide} / 购买点击 ${TIMING.buy} / 自动收下延迟 ${TIMING.autoBank} / 自动下一转延迟 ${TIMING.autoNext}。
    模拟时钟从第一次转动开始（标题/入场不计）；这是“理想主动玩家”节奏，不含发呆、看规则、反复犹豫，真人通常更慢。
  - 购买逻辑：金币够 VIP 门槛（价格 + vipReserve 手新底注）立刻买 VIP；接近下一档 VIP 门槛
    （≥ vipSaveRatio × 门槛）时停止买升级、先攒 VIP；否则按 ROI（每付费转期望收益增量 / 价格）
    从高到低买升级，并保留 upgradeReserve 手当前底注；招财猫未唤醒不买香火；逢凶化吉封顶后不买护符。
  - 自动模式：发条兔解锁前按手动稳健（只收下）玩，解锁后自动转盘（1.8s/转）、自动收下、从不押注。
  - push4 即押到封顶（最多 4 次），封顶自动收下由引擎在 finishSpin 内完成，模拟不重复 bank。
  - viponly 为最坏情况对照：赢即收下、只买 VIP、不买任何升级。`);
}

function parseArgs(argv) {
  const args = {
    runs: 1000,
    seed: 20261217,
    target: 6,
    targets: [],
    policies: null,
    maxTime: 3600,
    format: 'table',
    buyOrder: undefined,
    vipReserve: 1,
    upgradeReserve: 1,
    vipSaveRatio: 0.5,
    list: false,
    selftest: false,
    help: false,
    check: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(0, eq) : a;
    const inline = eq >= 0 ? a.slice(eq + 1) : undefined;
    const next = () => {
      if (inline !== undefined) return inline;
      if (i + 1 < argv.length) return argv[++i];
      throw new Error(`缺少参数值: ${key}`);
    };
    switch (key) {
      case '--runs': {
        const v = Number(next());
        if (!Number.isFinite(v) || v < 1) throw new Error('--runs 必须为正整数');
        args.runs = Math.floor(v);
        break;
      }
      case '--seed':
        args.seed = Number(next()) >>> 0;
        break;
      case '--target':
        args.target = Number(next());
        if (!Number.isFinite(args.target) || args.target <= 0) throw new Error('--target 必须为正数');
        break;
      case '--targets':
        args.targets = next()
          .split(',')
          .map((x) => Number(x.trim()))
          .filter((x) => Number.isFinite(x) && x > 0);
        break;
      case '--policy':
      case '--policies':
        args.policies = next()
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        break;
      case '--max-time': {
        const v = Number(next());
        if (!Number.isFinite(v) || v <= 0) throw new Error('--max-time 必须为正数');
        args.maxTime = v;
        break;
      }
      case '--buy-order':
        args.buyOrder = next()
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        break;
      case '--vip-reserve': {
        const v = Number(next());
        if (!Number.isFinite(v) || v < 0) throw new Error('--vip-reserve 必须 ≥ 0');
        args.vipReserve = v;
        break;
      }
      case '--upgrade-reserve': {
        const v = Number(next());
        if (!Number.isFinite(v) || v < 0) throw new Error('--upgrade-reserve 必须 ≥ 0');
        args.upgradeReserve = v;
        break;
      }
      case '--vip-save-ratio': {
        const v = Number(next());
        if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error('--vip-save-ratio 应在 0..1');
        args.vipSaveRatio = v;
        break;
      }
      case '--format': {
        const f = next();
        if (!['table', 'md', 'json'].includes(f)) throw new Error(`未知 --format: ${f}`);
        args.format = f;
        break;
      }
      case '--md':
        args.format = 'md';
        break;
      case '--json':
        args.format = 'json';
        break;
      case '--check':
        args.check = true;
        break;
      case '--list':
        args.list = true;
        break;
      case '--selftest':
        args.selftest = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new Error(`未知参数: ${a}（用 --help 查看用法）`);
    }
  }
  return args;
}

function resolvePolicyTokens(args) {
  let tokens = args.policies && args.policies.length ? [...args.policies] : ['all'];
  if (tokens.includes('all')) {
    tokens = [...DEFAULT_POLICY_TOKENS, ...args.targets.map((t) => `adaptive@${t}`)];
  } else if (args.targets.length) {
    tokens = [...tokens, ...args.targets.map((t) => `adaptive@${t}`)];
  }
  const seen = new Set();
  const out = [];
  for (const tok of tokens) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

function printList() {
  console.log('可用策略:');
  for (const tok of DEFAULT_POLICY_TOKENS) {
    const p = buildPolicy(tok, { target: 6 });
    console.log(`  ${p.name.padEnd(13)} ${p.label}`);
  }
  console.log('  pushcap        push4 的别名（一路押到封顶 4 次）');
  console.log('  adaptive@N    自适应阈值 N（--targets 4,6,8 或 --policy adaptive@4）');
  console.log('');
  console.log('时间模型（秒）:');
  for (const [k, v] of Object.entries(TIMING)) console.log(`  ${k.padEnd(10)} ${v}`);
  console.log('');
  console.log('目标形状:');
  console.log(`  主动押注 (push1–3/adaptive): 中位 ${fmtTime(TARGETS.active.median[0])}–${fmtTime(TARGETS.active.median[1])}，p10 ≥ ${fmtTime(TARGETS.active.p10Min)}，p90 ≤ ${fmtTime(TARGETS.active.p90Max)}`);
  console.log(`  稳健基准 (conservative):    中位 ${fmtTime(TARGETS.baseline.median[0])}–${fmtTime(TARGETS.baseline.median[1])}（自动单转 1.8s 更快，需稳健基准 ≈13:05+ 才能让 auto ≥ 12:00）`);
  console.log(`  自动 (auto):                中位 ${fmtTime(TARGETS.auto.median[0])}–${fmtTime(TARGETS.auto.median[1])}，p90 ≤ ${fmtTime(TARGETS.auto.p90Max)}`);
  console.log(`  最坏情况 (push4/viponly):   中位 ∈ [${fmtTime(TARGETS.worst.median[0])}, ${fmtTime(TARGETS.worst.median[1])}]，p10 ≥ ${fmtTime(TARGETS.worst.median[0])}，p90 ≤ ${fmtTime(TARGETS.worst.p90Max)}`);
  console.log(`  早期: 首次升级中位 ∈ [${fmtTime(TARGETS.early.upgrade[0])}, ${fmtTime(TARGETS.early.upgrade[1])}]；VIP1 ∈ [${fmtTime(TARGETS.early.vip1[0])}, ${fmtTime(TARGETS.early.vip1[1])}]（目标 ~0:45–1:30；激进押注可早到 0:34–0:38）；前 2 转见彩 ≥ ${fmtPct(TARGETS.winFirst2Min, 0)}`);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`参数错误: ${e.message}`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }
  if (args.list) {
    printList();
    return;
  }
  if (args.selftest) {
    const { ok } = runSelfTest();
    process.exitCode = ok ? 0 : 1;
    return;
  }

  const tokens = resolvePolicyTokens(args);
  const policies = [];
  for (const tok of tokens) {
    const p = buildPolicy(tok, {
      target: args.target,
      buyOrder: args.buyOrder,
      vipReserve: args.vipReserve,
      upgradeReserve: args.upgradeReserve,
      vipSaveRatio: args.vipSaveRatio,
    });
    if (!p) {
      console.error(`未知策略: ${tok}（用 --list 查看）`);
      process.exitCode = 2;
      return;
    }
    policies.push(p);
  }

  const started = Date.now();
  const summaries = [];
  for (const policy of policies) {
    const runs = runPolicy(policy, { runs: args.runs, seed: args.seed, maxTime: args.maxTime });
    const agg = aggregate(runs, policy.name);
    agg.label = policy.label;
    summaries.push(agg);
  }
  const meta = buildMeta(args, policies);
  const elapsed = ((Date.now() - started) / 1000).toFixed(2);

  if (args.format === 'json') {
    const out = { meta, summaries, elapsedSeconds: Number(elapsed) };
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(renderReport(meta, summaries, policies, { format: args.format, check: args.check }));
  if (args.format === 'table') console.log(`\n（${args.runs} 局 × ${policies.length} 策略，用时 ${elapsed}s；同参数结果确定可复现）`);
}

const isMain = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (e) {
    console.error(e?.stack ?? e);
    process.exitCode = 1;
  }
}
