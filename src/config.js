// 《命运轮盘：百万召唤》数值配置
// 调参负责人：balance。可调整数值与标签，但请保留导出名与对象结构，
// 并保证 WHEEL 中每个条目的 label 与实际效果一致；代码与模拟共用本文件。
//
// 本版数值由 tools/sim.mjs 以真实引擎（GameEngine + 确定性 RNG）跑 1000–2000 局/策略校准，
// 目标形状：主动手动中位 ~8–13 分钟、自动 ~12–20 分钟、首次 VIP + 首次升级 ~45–90 秒。
// 完整表格、公式与模拟证据见 docs/BALANCE.md；调参旋钮与风险说明也在该文档。

export const SAVE_KEY = 'fate-wheel-save-v1';
export const SAVE_VERSION = 1;

/** 通关目标：累计赢取（落袋彩金总和） */
export const GOAL = 1_000_000;

/** 初始金币 */
export const START_COINS = 100;

/** 最低底注（取 VIP_TIERS[0].stake，单独导出便于校验） */
export const MIN_STAKE = 10;

/** 救济金：空闲且金币不足最低底注时自动发放（不计入累计赢取）；20 > 10，保证不卡死 */
export const BAILOUT_AMOUNT = 20;

/** 押上彩金再转：封顶次数与每次成功倍数 */
export const MAX_PUSH = 4;
export const PUSH_MULT = 2;

/** 召唤兽最高等级 */
export const FAMILIAR_MAX_LEVEL = 9;

/** 累计赢取里程碑（按顺序） */
export const MILESTONES = [
  { at: 10_000, title: '小有名气', line: '摊主开始记住你的名字。' },
  { at: 50_000, title: '夜市传说', line: '隔壁摊位都在传你的手气。' },
  { at: 100_000, title: '十万先生', line: '你听见轮盘在低声唱歌。' },
  { at: 250_000, title: '四分之一百万', line: '命运开始认真对待你。' },
  { at: 500_000, title: '半步百万', line: '只差最后一口气。' },
  { at: 750_000, title: '今夜主角', line: '整条街的灯都在为你亮。' },
  { at: 1_000_000, title: '百万达成', line: '你把名字从命运手里赎了回来。' },
];

/**
 * 贵宾手环：等级 0..5，每级解锁一档底注。
 * cost 为升到该等级所需金币（0 为初始等级）。
 * 校准后：VIP1 125（约 0:45–0:50 可买）；VIP2 1300 是早期主要节奏闸门；
 * VIP3–VIP5（1.5 万 / 8 万 / 40 万）决定中后段节奏。
 */
export const VIP_TIERS = [
  { level: 0, name: '木牌', stake: 10, cost: 0, tag: '散客' },
  { level: 1, name: '铜牌', stake: 50, cost: 125, tag: '熟客' },
  { level: 2, name: '银牌', stake: 250, cost: 1300, tag: '银徽' },
  { level: 3, name: '金牌', stake: 1000, cost: 15_000, tag: '金徽' },
  { level: 4, name: '铂金', stake: 5000, cost: 80_000, tag: '铂金' },
  { level: 5, name: '钻石', stake: 25_000, cost: 400_000, tag: '钻石' },
];

/**
 * 16 格命运轮盘，顺时针排列；index 0 在指针正上方（初始旋转 0 时）。
 * type:
 *   'coin'    金币格：彩金 = stake * mult * payoutMultiplier
 *   'summon'  召唤格：召唤 familiar + 彩金 = stake * summonPayoutMult * payoutMultiplier（满级另加）
 *   'jackpot' 命运之眼：彩金 = 大奖池 + jackpotStakeMult * stake
 *   'trap'    凶格：底注打水漂 / 押注归零
 * tone 用于绘制与语义配色；key 用于调试强制结果，必须唯一。
 * 结构：6 凶（空门×3、诅咒×3）、5 金币、4 召唤、1 大奖 = 16 格。
 * 10 吉 6 凶是核心手感：单次付费转命中吉格概率 62.5%（逢凶化吉后更高），
 * 单次押注的期望倍率为 2 × P(吉) = 1.25–1.70（结构性正期望，详见 BALANCE.md 风险说明）。
 */
export const WHEEL = [
  { key: 'coin2a', type: 'coin', mult: 2, icon: 'coin', tone: 'gold', short: '×2', label: '金币 ×2' },
  { key: 'curse1', type: 'trap', trap: 'curse', icon: 'skull', tone: 'trap', short: '诅咒', label: '诅咒' },
  { key: 'cat', type: 'summon', familiar: 'cat', mult: 1, icon: 'cat', tone: 'cat', short: '招财猫', label: '召唤 · 招财猫' },
  { key: 'void1', type: 'trap', trap: 'void', icon: 'void', tone: 'trap', short: '空门', label: '空门' },
  { key: 'coin3', type: 'coin', mult: 3, icon: 'coin', tone: 'gold', short: '×3', label: '金币 ×3' },
  { key: 'curse2', type: 'trap', trap: 'curse', icon: 'skull', tone: 'trap', short: '诅咒', label: '诅咒' },
  { key: 'lantern', type: 'summon', familiar: 'lantern', mult: 1, icon: 'lantern', tone: 'lantern', short: '灯灵', label: '召唤 · 灯灵' },
  { key: 'void2', type: 'trap', trap: 'void', icon: 'void', tone: 'trap', short: '空门', label: '空门' },
  { key: 'coin1_5', type: 'coin', mult: 1.5, icon: 'coin', tone: 'gold', short: '×1.5', label: '金币 ×1.5' },
  { key: 'curse3', type: 'trap', trap: 'curse', icon: 'skull', tone: 'trap', short: '诅咒', label: '诅咒' },
  { key: 'fox', type: 'summon', familiar: 'fox', mult: 1, icon: 'fox', tone: 'fox', short: '白狐', label: '召唤 · 白狐' },
  { key: 'void3', type: 'trap', trap: 'void', icon: 'void', tone: 'trap', short: '空门', label: '空门' },
  { key: 'coin5', type: 'coin', mult: 5, icon: 'coin', tone: 'gold', short: '×5', label: '金币 ×5' },
  { key: 'rabbit', type: 'summon', familiar: 'rabbit', mult: 1, icon: 'rabbit', tone: 'rabbit', short: '发条兔', label: '召唤 · 发条兔' },
  { key: 'coin2b', type: 'coin', mult: 2, icon: 'coin', tone: 'gold', short: '×2', label: '金币 ×2' },
  { key: 'jackpot', type: 'jackpot', icon: 'eye', tone: 'jackpot', short: '大奖', label: '命运之眼' },
];

/** 四只召唤兽：通过对应召唤格唤醒并升级；效果公式见 src/rules.js */
export const FAMILIARS = {
  cat: {
    id: 'cat',
    name: '招财猫',
    role: '聚财',
    icon: 'cat',
    color: '#F4C36A',
    effect: (lv, perSec) => (lv > 0 ? `每秒 +${Math.round(perSec).toLocaleString('en-US')} 金币` : '唤醒后持续产出金币'),
    hint: '每级持续产出被动金币；贵宾等级越高，招财猫越能赚。离线时也替你守摊。',
  },
  lantern: {
    id: 'lantern',
    name: '灯灵',
    role: '添彩',
    icon: 'lantern',
    color: '#6FE3D2',
    effect: (lv, _perSec, pct) => (lv > 0 ? `金币 / 召唤奖励 +${Math.round(pct * 100)}%` : '唤醒后提高轮盘彩金'),
    hint: '每级让金币格与召唤格的彩金 +6%。细水长流，翻倍时也跟着水涨船高。',
  },
  fox: {
    id: 'fox',
    name: '白狐',
    role: '护佑',
    icon: 'fox',
    color: '#FF9DB5',
    effect: (lv, _perSec, _pct, pct) => (lv > 0 ? `逢凶化吉 ${Math.round(pct * 100)}%` : '唤醒后有机会逢凶化吉'),
    hint: '每级让「逢凶化吉」概率 +3%：落到凶格时，有概率改成随机一个吉格。',
  },
  rabbit: {
    id: 'rabbit',
    name: '发条兔',
    role: '催动',
    icon: 'rabbit',
    color: '#A9B8FF',
    effect: (lv) => (lv > 0 ? `自动转盘已解锁 · 奖池蓄能 +${lv * 15}%` : '唤醒后解锁自动转盘'),
    hint: '唤醒即解锁自动转盘（自动转、自动收下）；每级让大奖池蓄能 +15%。',
  },
};

/**
 * 可购买升级（贵宾手环在 VIP_TIERS 单独定义）。
 * 说明：perLevel 仅用于 UI 展示，实际结算以 ECONOMY 中对应系数为准（两处保持一致）。
 */
export const UPGRADES = {
  gild: {
    id: 'gild',
    name: '轮盘镀金',
    icon: 'gild',
    tag: '收益',
    desc: '金币格与召唤格的彩金 +8% / 级',
    perLevel: 0.08,
    maxLevel: 10,
    baseCost: 165,
    growth: 1.65,
  },
  charm: {
    id: 'charm',
    name: '幸运护符',
    icon: 'charm',
    tag: '护佑',
    desc: '「逢凶化吉」概率 +2.5% / 级',
    perLevel: 0.025,
    maxLevel: 8,
    baseCost: 185,
    growth: 1.7,
  },
  incense: {
    id: 'incense',
    name: '招财香火',
    icon: 'incense',
    tag: '聚财',
    desc: '招财猫的被动收入 +25% / 级',
    perLevel: 0.25,
    maxLevel: 8,
    baseCost: 165,
    growth: 1.65,
  },
};

/**
 * 核心经济系数。balance 可调；公式在 src/rules.js，改动时两边同步并重跑模拟。
 * 校准后的关键关系：
 *  - 满配彩金倍率 = 1 + 10×8% + 9×6% = 2.34（镀金 10 级 + 灯灵 9 级）；
 *  - 逢凶化吉上限 50%，白狐 9 级 27% + 护符 8 级 20% = 47%（不浪费任何一级）；
 *  - 招财猫每级 = (0.5 + 0.008 × 最高已解锁底注) × 香火加成；贵宾越高越值钱；
 *  - 大奖池：底池 40，每次付费转蓄能 10%×底注×(1+15%×发条兔)，命中另加 2×底注。
 */
export const ECONOMY = {
  // 召唤格基础彩金倍数（× 底注，再乘 payoutMultiplier）
  summonPayoutMult: 0.8,
  // 召唤兽已满级时，召唤格额外彩金倍数（1 = 额外 +100%，即 ×2）
  maxLevelPayoutBonus: 1.0,
  // 每级轮盘镀金 / 灯灵提供的彩金加成
  gildPerLevel: 0.08,
  lanternPerLevel: 0.06,
  // 逢凶化吉：白狐每级 +3%，幸运护符每级 +2.5%，总上限 50%（满配 27%+20%=47%）
  foxRescuePerLevel: 0.03,
  charmRescuePerLevel: 0.025,
  rescueCap: 0.50,
  // 招财猫：每级 = (catBaseIncome + catPerStakeRate × 最高已解锁底注) × (1 + 香火)
  catBaseIncome: 0.5,
  catPerStakeRate: 0.008,
  incensePerLevel: 0.25,
  // 大奖池：初始/重置底池；每次付费转动按底注比例蓄能；命中额外给 jackpotStakeMult × 底注
  jackpotBase: 40,
  jackpotFillRate: 0.10,
  jackpotStakeMult: 2,
  // 发条兔：每级奖池蓄能 +15%（只影响蓄能与自动转盘解锁，不影响自动转速）
  rabbitFillBonus: 0.15,
  // 离线收益：招财猫离线产出比例（0.35 = 35%），最多 4 小时
  offlineRate: 0.35,
  offlineCapHours: 4,
};
