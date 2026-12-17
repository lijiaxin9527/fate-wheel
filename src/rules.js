// 派生公式：游戏逻辑（src/engine.js）与平衡模拟（tools/sim.mjs）共用。
// 请勿在别处重复实现同一公式。数值全部来自 src/config.js。

import {
  GOAL,
  MILESTONES,
  VIP_TIERS,
  WHEEL,
  FAMILIARS,
  UPGRADES,
  ECONOMY,
  FAMILIAR_MAX_LEVEL,
  MAX_PUSH,
  PUSH_MULT,
} from './config.js';

/** 当前贵宾等级对应的最高底注（= 最高已解锁底注） */
export function currentStake(state) {
  const tier = VIP_TIERS[Math.min(Math.max(state.vipLevel | 0, 0), VIP_TIERS.length - 1)];
  return tier.stake;
}

/** 下一档贵宾手环（已满级返回 null） */
export function nextVip(state) {
  return VIP_TIERS[state.vipLevel + 1] ?? null;
}

/** 当前彩金加成倍率：轮盘镀金 + 灯灵（加算） */
export function payoutMultiplier(state) {
  return 1 + ECONOMY.gildPerLevel * (state.upgrades?.gild ?? 0) + ECONOMY.lanternPerLevel * (state.familiars?.lantern ?? 0);
}

/** 逢凶化吉概率（0..rescueCap） */
export function rescueChance(state) {
  const raw =
    ECONOMY.foxRescuePerLevel * (state.familiars?.fox ?? 0) +
    ECONOMY.charmRescuePerLevel * (state.upgrades?.charm ?? 0);
  return Math.min(ECONOMY.rescueCap, Math.max(0, raw));
}

/** 招财猫每秒被动金币（可为小数；展示取整，结算离线时向下取整） */
export function catIncome(state) {
  const lv = state.familiars?.cat ?? 0;
  if (lv <= 0) return 0;
  const base = ECONOMY.catBaseIncome + ECONOMY.catPerStakeRate * currentStake(state);
  return lv * base * (1 + ECONOMY.incensePerLevel * (state.upgrades?.incense ?? 0));
}

/** 本次付费转动为大奖池蓄能的金额（至少 1） */
export function jackpotFill(state, stake) {
  const rabbit = state.familiars?.rabbit ?? 0;
  return Math.max(1, Math.round(stake * ECONOMY.jackpotFillRate * (1 + ECONOMY.rabbitFillBonus * rabbit)));
}

/** 命中命运之眼时赢走的金额：当前奖池 + jackpotStakeMult × 本局底注 */
export function jackpotWin(state, stake) {
  return Math.round(state.jackpot + ECONOMY.jackpotStakeMult * stake);
}

/** 金币格彩金 */
export function coinPayout(state, slice, stake) {
  return Math.round(stake * slice.mult * payoutMultiplier(state));
}

/** 召唤格彩金；isMaxed = 该召唤兽在本次召唤前是否已满级 */
export function summonPayout(state, slice, stake, isMaxed = false) {
  const bonus = isMaxed ? 1 + ECONOMY.maxLevelPayoutBonus : 1;
  return Math.round(stake * ECONOMY.summonPayoutMult * payoutMultiplier(state) * bonus);
}

/** 升级价格：当前等级 level 时，升到下一级的价格（level 从 0 开始） */
export function upgradeCost(id, level) {
  const def = UPGRADES[id];
  if (!def) return Infinity;
  return Math.round(def.baseCost * Math.pow(def.growth, level));
}

export function upgradeMaxed(id, state) {
  const def = UPGRADES[id];
  return !def || (state.upgrades?.[id] ?? 0) >= def.maxLevel;
}

/** 贵宾手环下一级价格（已满级返回 null） */
export function vipCost(state) {
  return nextVip(state)?.cost ?? null;
}

/** 当前金币可负担的最高已解锁底注（都不够则返回 null） */
export function affordableStake(state) {
  let best = null;
  for (const tier of VIP_TIERS) {
    if (tier.level > state.vipLevel) break;
    if (tier.stake <= state.coins) best = tier.stake;
  }
  return best;
}

/** 下一次可解锁的底注（从贵宾配置看） */
export function unlockedStakes(state) {
  return VIP_TIERS.filter((t) => t.level <= state.vipLevel).map((t) => t.stake);
}

/** 逢凶化吉可改判的吉格池：排除凶格与命运之眼 */
export function rescuePool() {
  return WHEEL.filter((s) => s.type === 'coin' || s.type === 'summon');
}

/** 各类型格子的概率（用于规则一览 / 展示） */
export function wheelStats() {
  const total = WHEEL.length;
  const counts = { coin: 0, summon: 0, jackpot: 0, trap: 0 };
  for (const s of WHEEL) counts[s.type] = (counts[s.type] ?? 0) + 1;
  const traps = WHEEL.filter((s) => s.type === 'trap');
  return {
    total,
    counts,
    probabilities: {
      coin: counts.coin / total,
      summon: counts.summon / total,
      jackpot: counts.jackpot / total,
      trap: counts.trap / total,
    },
    traps,
  };
}

/** 段位 / 称号：取已达到的最高里程碑 */
export function rankFor(totalWon) {
  let current = { at: 0, title: '见习赌徒', line: '命运还没记住你的脸。' };
  for (const m of MILESTONES) {
    if (totalWon >= m.at) current = m;
  }
  return current;
}

/** 本次收下会跨过哪些里程碑（只看 totalWon 从 before 到 after） */
export function newMilestones(before, after) {
  return MILESTONES.filter((m) => after >= m.at && before < m.at);
}

/** 下一个里程碑（已达成的跳过；全部达成返回 null） */
export function nextMilestone(totalWon) {
  return MILESTONES.find((m) => totalWon < m.at) ?? null;
}

/** 派生值汇总（UI / 测试 / 模拟共用） */
export function derived(state) {
  return {
    currentStake: currentStake(state),
    nextVip: nextVip(state),
    payoutMultiplier: payoutMultiplier(state),
    rescueChance: rescueChance(state),
    catIncome: catIncome(state),
    rescuePool: rescuePool(),
    goal: GOAL,
    maxPush: MAX_PUSH,
    pushMult: PUSH_MULT,
    familiarMaxLevel: FAMILIAR_MAX_LEVEL,
    familiarNames: Object.fromEntries(Object.values(FAMILIARS).map((f) => [f.id, f.name])),
  };
}
