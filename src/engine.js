// 《命运轮盘：百万召唤》核心逻辑（不依赖 DOM）
// 状态机：idle → spinning → (decision | bust) → idle；push: decision → spinning → (decision | bust | auto-banked)
// UI 负责轮盘动画/音效/自动调度；本文件只做可验证的规则与结算。

import {
  SAVE_KEY,
  SAVE_VERSION,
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
} from './config.js';
import {
  currentStake,
  nextVip,
  payoutMultiplier,
  rescueChance,
  catIncome,
  jackpotFill,
  jackpotWin,
  coinPayout,
  summonPayout,
  upgradeCost,
  upgradeMaxed,
  vipCost,
  affordableStake,
  unlockedStakes,
  rescuePool,
  newMilestones,
  rankFor,
} from './rules.js';

const FAMILIAR_IDS = Object.keys(FAMILIARS);
const UPGRADE_IDS = Object.keys(UPGRADES);
const STAKE_VALUES = VIP_TIERS.map((t) => t.stake);

function int(value, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function createInitialState(now = Date.now()) {
  return {
    version: SAVE_VERSION,
    createdAt: now,
    lastSeen: now,
    coins: START_COINS,
    totalWon: 0,
    vipLevel: 0,
    stake: VIP_TIERS[0].stake,
    familiars: Object.fromEntries(FAMILIAR_IDS.map((id) => [id, 0])),
    upgrades: Object.fromEntries(UPGRADE_IDS.map((id) => [id, 0])),
    jackpot: ECONOMY.jackpotBase,
    won: false,
    autoSpin: false,
    settings: { sound: true, sfx: true, music: true, reduceMotion: false },
    stats: {
      spins: 0,
      pushes: 0,
      pushWins: 0,
      banks: 0,
      busts: 0,
      jackpots: 0,
      summons: 0,
      rescues: 0,
      biggestWin: 0,
      bestPushStreak: 0,
      playSeconds: 0,
      bailouts: 0,
      vipPurchases: 0,
      upgradesPurchased: 0,
    },
    pot: 0,
    pushStreak: 0,
    roundStake: 0,
    phase: 'idle',
  };
}

/**
 * 校验/修复存档或外部输入的状态。永不抛出。
 * 返回一个完整、数值合法、阶段可恢复的状态。
 */
export function sanitizeState(raw, now = Date.now()) {
  const base = createInitialState(now);
  if (!raw || typeof raw !== 'object') return base;

  // 来自未来的存档：拒绝（由调用方视为损坏）；这里返回初始状态兜底。
  const rawVersion = Number(raw.version);
  if (Number.isFinite(rawVersion) && rawVersion > SAVE_VERSION) return base;

  const s = base;
  s.createdAt = int(raw.createdAt, now, 0);
  s.lastSeen = int(raw.lastSeen, now, 0);
  s.coins = int(raw.coins, START_COINS, 0);
  s.totalWon = int(raw.totalWon, 0, 0);
  s.vipLevel = int(raw.vipLevel, 0, 0, VIP_TIERS.length - 1);
  s.stake = int(raw.stake, currentStake(s), 0);
  if (!unlockedStakes(s).includes(s.stake)) s.stake = currentStake(s);
  if (!STAKE_VALUES.includes(s.stake)) s.stake = currentStake(s);

  const rawFams = raw.familiars && typeof raw.familiars === 'object' ? raw.familiars : {};
  for (const id of FAMILIAR_IDS) s.familiars[id] = int(rawFams[id], 0, 0, FAMILIAR_MAX_LEVEL);

  const rawUps = raw.upgrades && typeof raw.upgrades === 'object' ? raw.upgrades : {};
  for (const id of UPGRADE_IDS) s.upgrades[id] = int(rawUps[id], 0, 0, UPGRADES[id].maxLevel);

  s.jackpot = int(raw.jackpot, ECONOMY.jackpotBase, 0);
  s.won = Boolean(raw.won) || s.totalWon >= GOAL;
  s.autoSpin = Boolean(raw.autoSpin) && s.familiars.rabbit >= 1;

  const rawSettings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  s.settings = {
    sound: rawSettings.sound !== false,
    sfx: rawSettings.sfx !== false,
    music: rawSettings.music !== false,
    reduceMotion: rawSettings.reduceMotion === true,
  };

  const rawStats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
  for (const key of Object.keys(s.stats)) {
    if (key === 'playSeconds') s.stats[key] = Math.max(0, num(rawStats[key], 0));
    else s.stats[key] = int(rawStats[key], 0, 0);
  }

  // 只恢复稳定的 idle / decision 状态；其他阶段视为 idle。
  const savedPhase = raw.phase;
  const rawPot = Math.round(num(raw.pot, 0));
  const rawStreak = int(raw.pushStreak, 0, 0, MAX_PUSH);
  const rawRoundStake = int(raw.roundStake, s.stake, 0);
  if (savedPhase === 'decision' && rawPot > 0) {
    s.phase = 'decision';
    s.pot = rawPot;
    s.pushStreak = rawStreak;
    s.roundStake = rawRoundStake || s.stake;
  } else {
    s.phase = 'idle';
    s.pot = 0;
    s.pushStreak = 0;
    s.roundStake = 0;
  }
  if (!s.stats.biggestWin && raw.biggestWin) s.stats.biggestWin = int(raw.biggestWin, 0, 0);
  s.version = SAVE_VERSION;
  return s;
}

/** 从 storage 读取存档；损坏/不存在/未来版本返回 null */
export function readSavedState(storage, now = Date.now()) {
  if (!storage) return null;
  let text = null;
  try {
    text = storage.getItem(SAVE_KEY);
  } catch {
    return null;
  }
  if (!text) return null;
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object') return null;
    if (Number(raw.version) > SAVE_VERSION) return null;
    return sanitizeState(raw, now);
  } catch {
    return null;
  }
}

export function clearSavedState(storage) {
  try {
    storage?.removeItem(SAVE_KEY);
  } catch {
    /* ignore */
  }
}

/** 离线收益：只算招财猫，最多 offlineCapHours 小时，比例 offlineRate；不计入累计赢取 */
export function computeOffline(state, now = Date.now()) {
  const last = num(state.lastSeen, now);
  const rawSeconds = Math.max(0, (now - last) / 1000);
  const capSeconds = ECONOMY.offlineCapHours * 3600;
  const seconds = Math.min(rawSeconds, capSeconds);
  const rate = catIncome(state);
  let gain = 0;
  if (rate > 0 && seconds >= 30) {
    gain = Math.floor(rate * seconds * ECONOMY.offlineRate);
  }
  return {
    seconds: Math.floor(seconds),
    rawSeconds: Math.floor(rawSeconds),
    capped: rawSeconds > capSeconds,
    rate,
    gain,
  };
}

/** 把调试输入（string | object | array）规范成强制队列条目 */
function normalizeForcedInput(input) {
  if (input == null) return [];
  if (Array.isArray(input)) return input.flatMap(normalizeForcedInput);
  if (typeof input === 'string') {
    const key = input;
    if (!WHEEL.some((s) => s.key === key)) return [];
    return [{ key }];
  }
  if (typeof input === 'number') {
    const s = WHEEL[input];
    return s ? [{ key: s.key }] : [];
  }
  if (typeof input === 'object') {
    if (input.key && WHEEL.some((s) => s.key === input.key)) {
      return [{ key: input.key, skipRescue: input.skipRescue === true }];
    }
    if (input.type && ['coin', 'summon', 'jackpot', 'trap'].includes(input.type)) {
      return [{ type: input.type, skipRescue: input.skipRescue === true }];
    }
  }
  return [];
}

export class GameEngine {
  /**
   * @param {object} opts
   * @param {object|null} opts.state 已校验的存档状态（null 则新开）
   * @param {() => number} opts.rng
   * @param {() => number} opts.now
   * @param {Storage|null} opts.storage
   */
  constructor({ state = null, rng = Math.random, now = () => Date.now(), storage = null } = {}) {
    this.rng = typeof rng === 'function' ? rng : Math.random;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.storage = storage || null;
    this.state = state ? sanitizeState(state, this.now()) : createInitialState(this.now());
    this.forced = [];
    this.rescueOverride = null;
    this.pendingOutcome = null;
    this._passiveAcc = 0;
    this.spinMode = 'normal';
    this.offlineApplied = false;
  }

  // ---------- 只读辅助 ----------
  get phase() {
    return this.state.phase;
  }

  get snapshot() {
    return {
      ...structuredCloneSafe(this.state),
      phase: this.state.phase,
      spinMode: this.spinMode,
      pot: this.state.pot,
      roundStake: this.state.roundStake,
      pushStreak: this.state.pushStreak,
      currentStake: currentStake(this.state),
      rescueChance: rescueChance(this.state),
      payoutMultiplier: payoutMultiplier(this.state),
      catIncome: catIncome(this.state),
      nextVip: nextVip(this.state),
      rank: rankFor(this.state.totalWon).title,
      pending: !!this.pendingOutcome,
    };
  }

  // ---------- 存档 / 离线 / 时间 ----------
  save() {
    if (!this.storage) return false;
    // 旋转中不落盘：保留上一次稳定状态（底注尚未在存档里扣除）
    if (this.state.phase === 'spinning') return false;
    try {
      this.state.lastSeen = this.now();
      const out = {
        ...this.state,
        phase: this.state.phase === 'decision' ? 'decision' : 'idle',
        pot: this.state.phase === 'decision' ? this.state.pot : 0,
        pushStreak: this.state.phase === 'decision' ? this.state.pushStreak : 0,
        roundStake: this.state.phase === 'decision' ? this.state.roundStake : 0,
      };
      this.storage.setItem(SAVE_KEY, JSON.stringify(out));
      return true;
    } catch {
      return false;
    }
  }

  /** 进入游戏时调用一次：结算离线招财猫收益 */
  applyOffline() {
    if (this.offlineApplied) return { gain: 0, seconds: 0, capped: false, rate: 0, already: true };
    this.offlineApplied = true;
    const info = computeOffline(this.state, this.now());
    if (info.gain > 0) this.state.coins += info.gain;
    this.state.lastSeen = this.now();
    return info;
  }

  /** 被动收入 + 游玩时长；由 UI 定时调用 */
  tick(dtSeconds) {
    const dt = clamp(num(dtSeconds, 0), 0, 60);
    if (dt <= 0) return { gain: 0 };
    this.state.stats.playSeconds = num(this.state.stats.playSeconds, 0) + dt;
    const rate = catIncome(this.state);
    if (rate > 0) {
      this._passiveAcc += rate * dt;
      const gain = Math.floor(this._passiveAcc);
      if (gain > 0) {
        this._passiveAcc -= gain;
        this.state.coins += gain;
        return { gain };
      }
    }
    return { gain: 0 };
  }

  // ---------- 底注 / 可玩性 ----------
  selectStake(value) {
    const v = int(value, 0, 0);
    if (this.state.phase !== 'idle') return { ok: false, reason: 'phase' };
    if (!unlockedStakes(this.state).includes(v)) return { ok: false, reason: 'locked' };
    if (v > this.state.coins) return { ok: false, reason: 'poor' };
    this.state.stake = v;
    return { ok: true, stake: v };
  }

  /**
   * 空闲时保证可玩：金币不足最低底注 → 发救济金；当前选中底注买不起 → 自动降到可负担的最高档。
   * 返回 { bailout, changed, stake }。
   */
  ensurePlayable() {
    if (this.state.phase !== 'idle') return { bailout: null, changed: false, stake: this.state.stake };
    let changed = false;
    let bailout = null;

    if (this.state.coins < MIN_STAKE) {
      const before = this.state.coins;
      this.state.coins += BAILOUT_AMOUNT;
      if (this.state.coins < MIN_STAKE) this.state.coins = MIN_STAKE;
      this.state.stats.bailouts = int(this.state.stats.bailouts, 0, 0) + 1;
      bailout = { amount: this.state.coins - before, before, after: this.state.coins };
      changed = true;
    }

    const unlocked = unlockedStakes(this.state);
    if (!unlocked.includes(this.state.stake)) {
      this.state.stake = currentStake(this.state);
      changed = true;
    }
    if (this.state.stake > this.state.coins) {
      const aff = affordableStake(this.state);
      if (aff != null && aff !== this.state.stake) {
        this.state.stake = aff;
        changed = true;
      }
    }
    return { bailout, changed, stake: this.state.stake };
  }

  // ---------- 转动核心 ----------
  _randomSliceOfType(type) {
    const pool = WHEEL.filter((s) => s.type === type);
    if (!pool.length) return null;
    return pool[Math.floor(this.rng() * pool.length) % pool.length];
  }

  _rollSlice() {
    if (this.forced.length) {
      const item = this.forced.shift();
      let slice = null;
      if (item.key) slice = WHEEL.find((s) => s.key === item.key) ?? null;
      else if (item.type) slice = this._randomSliceOfType(item.type);
      if (slice) return { slice, skipRescue: item.skipRescue === true, forced: true };
    }
    const slice = WHEEL[Math.floor(this.rng() * WHEEL.length) % WHEEL.length];
    return { slice, skipRescue: false, forced: false };
  }

  _rollOutcome() {
    const picked = this._rollSlice();
    let slice = picked.slice;
    let rescuedFrom = null;
    let rescued = false;

    if (slice.type === 'trap') {
      let shouldRescue = false;
      if (!picked.skipRescue) {
        if (this.rescueOverride === true) shouldRescue = true;
        else if (this.rescueOverride === false) shouldRescue = false;
        else shouldRescue = this.rng() < rescueChance(this.state);
      }
      if (shouldRescue) {
        const pool = rescuePool();
        const converted = pool[Math.floor(this.rng() * pool.length) % pool.length];
        if (converted) {
          rescuedFrom = slice;
          slice = converted;
          rescued = true;
        }
      }
    }

    return {
      slice,
      index: WHEEL.indexOf(slice),
      rescued,
      rescuedFrom: rescuedFrom ? rescuedFrom.key : null,
      rescuedFromLabel: rescuedFrom ? rescuedFrom.label : null,
    };
  }

  _applySummon(familiarId) {
    const def = FAMILIARS[familiarId];
    const before = int(this.state.familiars[familiarId], 0, 0, FAMILIAR_MAX_LEVEL);
    const maxed = before >= FAMILIAR_MAX_LEVEL;
    if (!maxed) this.state.familiars[familiarId] = before + 1;
    this.state.stats.summons = int(this.state.stats.summons, 0, 0) + 1;
    return {
      id: familiarId,
      name: def?.name ?? familiarId,
      before,
      after: this.state.familiars[familiarId] ?? before,
      maxed,
    };
  }

  /** 发起一次普通转动（扣除底注、决定结果；结算在 finishSpin） */
  startSpin() {
    if (this.state.phase !== 'idle' || this.pendingOutcome) return null;
    if (this.state.coins < this.state.stake || this.state.stake < MIN_STAKE) return null;
    const stake = this.state.stake;
    this.state.coins -= stake;
    this.state.phase = 'spinning';
    this.spinMode = 'normal';
    const rolled = this._rollOutcome();
    this.pendingOutcome = { mode: 'normal', stake, ...rolled };
    return this.pendingOutcome;
  }

  /** 在决策态发起「押上彩金再转」 */
  startPush() {
    if (this.state.phase !== 'decision' || this.pendingOutcome || this.state.pot <= 0) return null;
    this.state.phase = 'spinning';
    this.spinMode = 'push';
    const stake = this.state.roundStake || this.state.stake;
    const rolled = this._rollOutcome();
    this.pendingOutcome = { mode: 'push', stake, ...rolled };
    return this.pendingOutcome;
  }

  /** 结算当前旋转（由 UI 在动画结束后调用） */
  finishSpin() {
    if (this.state.phase !== 'spinning' || !this.pendingOutcome) return null;
    const outcome = this.pendingOutcome;
    const state = this.state;
    const stake = outcome.stake;
    const slice = outcome.slice;
    const kind = slice.type;

    const baseResult = {
      mode: outcome.mode,
      stake,
      kind,
      sliceKey: slice.key,
      sliceIndex: outcome.index,
      sliceLabel: slice.label,
      short: slice.short,
      icon: slice.icon,
      rescued: outcome.rescued,
      rescuedFrom: outcome.rescuedFrom,
      rescuedFromLabel: outcome.rescuedFromLabel,
      pushStreak: state.pushStreak,
      maxPush: MAX_PUSH,
      fill: 0,
      jackpotWon: 0,
      summon: null,
      autoBanked: false,
      bankedAmount: 0,
      bankInfo: null,
      wonNow: false,
      milestones: [],
    };

    if (outcome.mode === 'normal') {
      state.stats.spins = int(state.stats.spins, 0, 0) + 1;
      state.stats.pushes = int(state.stats.pushes, 0, 0) + 0;
      state.roundStake = stake;
      state.pushStreak = 0;

      // 大奖池蓄能：每次付费转动都蓄能；命运之眼按含本次蓄能的奖池结算后重置。
      const fill = jackpotFill(state, stake);
      state.jackpot = int(state.jackpot, 0, 0) + fill;
      baseResult.fill = fill;

      if (kind === 'trap') {
        state.pot = 0;
        state.phase = 'bust';
        state.stats.busts = int(state.stats.busts, 0, 0) + 1;
        if (outcome.rescued) state.stats.rescues = int(state.stats.rescues, 0, 0) + 1;
        this.pendingOutcome = null;
        return {
          ...baseResult,
          sliceKey: outcome.rescued ? baseResult.sliceKey : slice.key,
          trap: slice.trap ?? 'void',
          pot: 0,
          phase: 'bust',
          stakeLost: stake,
        };
      }

      if (outcome.rescued) state.stats.rescues = int(state.stats.rescues, 0, 0) + 1;

      if (kind === 'coin') {
        state.pot = coinPayout(state, slice, stake);
      } else if (kind === 'summon') {
        const famId = slice.familiar;
        const before = state.familiars[famId] ?? 0;
        const isMaxed = before >= FAMILIAR_MAX_LEVEL;
        const payout = summonPayout(state, slice, stake, isMaxed);
        const summon = this._applySummon(famId);
        state.pot = payout;
        baseResult.summon = summon;
      } else if (kind === 'jackpot') {
        const jwin = jackpotWin(state, stake);
        state.jackpot = ECONOMY.jackpotBase;
        state.pot = jwin;
        state.stats.jackpots = int(state.stats.jackpots, 0, 0) + 1;
        baseResult.jackpotWon = jwin;
      } else {
        // 未知类型按凶处理，保证不崩
        state.pot = 0;
        state.phase = 'bust';
        state.stats.busts = int(state.stats.busts, 0, 0) + 1;
        this.pendingOutcome = null;
        return { ...baseResult, pot: 0, phase: 'bust', stakeLost: stake };
      }

      state.phase = 'decision';
      this.pendingOutcome = null;
      return {
        ...baseResult,
        pot: state.pot,
        previousPot: 0,
        pushStreak: 0,
        phase: 'decision',
        autoBanked: false,
        wonNow: false,
        milestones: [],
      };
    }

    // ---------- push 模式 ----------
    const previousPot = state.pot;
    state.stats.pushes = int(state.stats.pushes, 0, 0) + 1;

    if (kind === 'trap') {
      state.pot = 0;
      state.pushStreak = 0;
      state.phase = 'bust';
      state.stats.busts = int(state.stats.busts, 0, 0) + 1;
      state.stats.pushes = Math.max(0, int(state.stats.pushes, 0, 0));
      if (outcome.rescued) state.stats.rescues = int(state.stats.rescues, 0, 0) + 1;
      this.pendingOutcome = null;
      return {
        ...baseResult,
        pot: 0,
        previousPot,
        lostPot: previousPot,
        phase: 'bust',
        trap: slice.trap ?? 'void',
        pushStreak: 0,
      };
    }

    if (outcome.rescued) state.stats.rescues = int(state.stats.rescues, 0, 0) + 1;

    let newPot = Math.round(previousPot * PUSH_MULT);
    let jwin = 0;

    if (kind === 'summon') {
      baseResult.summon = this._applySummon(slice.familiar);
    } else if (kind === 'jackpot') {
      jwin = jackpotWin(state, stake);
      state.jackpot = ECONOMY.jackpotBase;
      state.stats.jackpots = int(state.stats.jackpots, 0, 0) + 1;
      newPot += jwin;
      baseResult.jackpotWon = jwin;
    } else if (kind !== 'coin') {
      newPot = previousPot;
    }

    state.pot = newPot;
    state.pushStreak = int(state.pushStreak, 0, 0, MAX_PUSH) + 1;
    state.stats.pushWins = int(state.stats.pushWins, 0, 0) + 1;
    state.stats.bestPushStreak = Math.max(int(state.stats.bestPushStreak, 0, 0), state.pushStreak);
    state.phase = 'decision';

    this.pendingOutcome = null;

    let result = {
      ...baseResult,
      pot: state.pot,
      previousPot,
      pushStreak: state.pushStreak,
      phase: 'decision',
      autoBanked: false,
      doubled: true,
    };

    if (state.pushStreak >= MAX_PUSH) {
      // 连翻封顶：自动收下
      const bankInfo = this.bank();
      result = {
        ...result,
        autoBanked: true,
        bankedAmount: bankInfo?.amount ?? 0,
        bankInfo: bankInfo ?? null,
        phase: this.state.phase,
        wonNow: bankInfo?.wonNow ?? false,
        milestones: bankInfo?.milestones ?? [],
      };
    }

    return result;
  }

  /** 空闲态转盘（凶格）结束后确认，回到 idle 并处理救济/降档 */
  resolveBust() {
    if (this.state.phase !== 'bust') return null;
    this.state.phase = 'idle';
    this.state.pot = 0;
    this.state.pushStreak = 0;
    this.state.roundStake = 0;
    this.pendingOutcome = null;
    const playable = this.ensurePlayable();
    return { phase: 'idle', bailout: playable.bailout, stake: this.state.stake };
  }

  /** 收下彩金 */
  bank() {
    if (this.state.phase !== 'decision' || this.state.pot <= 0) return null;
    const state = this.state;
    const amount = Math.round(state.pot);
    const before = state.totalWon;
    state.coins = int(state.coins, 0, 0) + amount;
    state.totalWon = before + amount;
    state.stats.banks = int(state.stats.banks, 0, 0) + 1;
    state.stats.biggestWin = Math.max(int(state.stats.biggestWin, 0, 0), amount);
    const milestones = newMilestones(before, state.totalWon);
    state.pot = 0;
    state.pushStreak = 0;
    state.roundStake = 0;
    state.phase = 'idle';
    const playable = this.ensurePlayable();
    let wonNow = false;
    if (!state.won && state.totalWon >= GOAL) {
      state.won = true;
      wonNow = true;
    }
    return {
      amount,
      totalWon: state.totalWon,
      coins: state.coins,
      before,
      wonNow,
      milestones,
      rank: rankFor(state.totalWon),
      bailout: playable.bailout,
      phase: state.phase,
      stake: state.stake,
    };
  }

  // ---------- 商店 ----------
  buyVip() {
    if (this.state.phase === 'spinning' || this.state.phase === 'bust') return { ok: false, reason: 'busy' };
    const next = nextVip(this.state);
    if (!next) return { ok: false, reason: 'max' };
    if (this.state.coins < next.cost) return { ok: false, reason: 'poor' };
    this.state.coins -= next.cost;
    this.state.vipLevel = next.level;
    this.state.stats.vipPurchases = int(this.state.stats.vipPurchases, 0, 0) + 1;
    // 仅在空闲态同步下一局底注；决策态中本轮底注已锁定（roundStake），不改选中的筹码以免误导。
    if (this.state.phase === 'idle') {
      const unlocked = unlockedStakes(this.state);
      if (unlocked.includes(next.stake) && this.state.coins >= next.stake) this.state.stake = next.stake;
      else {
        const aff = affordableStake(this.state);
        if (aff != null) this.state.stake = aff;
      }
    }
    const playable = this.state.phase === 'idle' ? this.ensurePlayable() : { bailout: null, changed: false };
    return {
      ok: true,
      level: next.level,
      cost: next.cost,
      stake: next.stake,
      name: next.name,
      coins: this.state.coins,
      selectedStake: this.state.stake,
      bailout: playable.bailout,
    };
  }

  buyUpgrade(id) {
    if (this.state.phase === 'spinning' || this.state.phase === 'bust') return { ok: false, reason: 'busy' };
    const def = UPGRADES[id];
    if (!def) return { ok: false, reason: 'unknown' };
    if (upgradeMaxed(id, this.state)) return { ok: false, reason: 'max' };
    const level = this.state.upgrades[id] ?? 0;
    const cost = upgradeCost(id, level);
    if (this.state.coins < cost) return { ok: false, reason: 'poor' };
    this.state.coins -= cost;
    this.state.upgrades[id] = level + 1;
    this.state.stats.upgradesPurchased = int(this.state.stats.upgradesPurchased, 0, 0) + 1;
    const playable = this.state.phase === 'idle' ? this.ensurePlayable() : { bailout: null, changed: false };
    return {
      ok: true,
      id,
      level: level + 1,
      cost,
      coins: this.state.coins,
      bailout: playable.bailout,
    };
  }

  // ---------- 设置 / 自动 ----------
  setAuto(on) {
    if (on && (this.state.familiars.rabbit ?? 0) < 1) return { ok: false, reason: 'locked' };
    this.state.autoSpin = Boolean(on);
    return { ok: true, autoSpin: this.state.autoSpin };
  }

  setSetting(key, value) {
    if (!['sound', 'sfx', 'music', 'reduceMotion'].includes(key)) return false;
    this.state.settings[key] = Boolean(value);
    return true;
  }

  /** 清空当前局（不重置金币/进度；仅调试或异常恢复用） */
  abortRound() {
    this.pendingOutcome = null;
    this.state.pot = 0;
    this.state.pushStreak = 0;
    this.state.roundStake = 0;
    this.state.phase = 'idle';
    this.spinMode = 'normal';
    const playable = this.ensurePlayable();
    return { playable };
  }

  reset() {
    const settings = { ...this.state.settings };
    this.state = createInitialState(this.now());
    this.state.settings = settings;
    this.forced = [];
    this.rescueOverride = null;
    this.pendingOutcome = null;
    this._passiveAcc = 0;
    return this.state;
  }

  // ---------- 调试 API（供 QA / 冒烟；不暴露在正式 UI） ----------
  debug = {
    forceNext: (input) => {
      const items = normalizeForcedInput(input);
      this.forced.push(...items);
      return this.forced.length;
    },
    clearForced: () => {
      this.forced = [];
      return true;
    },
    setRescueOverride: (mode) => {
      this.rescueOverride = mode === true ? true : mode === false ? false : null;
      return this.rescueOverride;
    },
    setCoins: (n) => {
      this.state.coins = int(n, 0, 0);
      return this.state.coins;
    },
    addCoins: (n) => {
      this.state.coins = int(this.state.coins + int(n, 0), 0, 0);
      return this.state.coins;
    },
    setTotalWon: (n) => {
      this.state.totalWon = int(n, 0, 0);
      return this.state.totalWon;
    },
    setVip: (level) => {
      this.state.vipLevel = int(level, 0, 0, VIP_TIERS.length - 1);
      // 方便调试/测试：优先选中新解锁的最高底注；买不起则退回可负担的最高档。
      const top = currentStake(this.state);
      if (this.state.coins >= top) this.state.stake = top;
      else {
        const aff = affordableStake(this.state);
        this.state.stake = aff != null ? aff : top;
      }
      return { vipLevel: this.state.vipLevel, stake: this.state.stake, unlocked: unlockedStakes(this.state) };
    },
    setFamiliars: (obj = {}) => {
      for (const id of FAMILIAR_IDS) {
        if (obj[id] != null) this.state.familiars[id] = int(obj[id], 0, 0, FAMILIAR_MAX_LEVEL);
      }
      if (this.state.familiars.rabbit < 1) this.state.autoSpin = false;
      return { ...this.state.familiars };
    },
    setUpgrades: (obj = {}) => {
      for (const id of UPGRADE_IDS) {
        if (obj[id] != null) this.state.upgrades[id] = int(obj[id], 0, 0, UPGRADES[id].maxLevel);
      }
      return { ...this.state.upgrades };
    },
    setJackpot: (n) => {
      this.state.jackpot = int(n, ECONOMY.jackpotBase, 0);
      return this.state.jackpot;
    },
    setAuto: (on) => this.setAuto(on),
    reset: () => {
      const s = this.reset();
      return { ...s };
    },
  };
}

/** 轻量深拷贝，避免把方法/Set 带进快照 */
function structuredCloneSafe(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return { ...value };
  }
}

export { GOAL, VIP_TIERS, WHEEL, FAMILIARS, UPGRADES, ECONOMY, MAX_PUSH, PUSH_MULT, FAMILIAR_MAX_LEVEL, MILESTONES };
