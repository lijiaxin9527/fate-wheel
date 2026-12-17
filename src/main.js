// 《命运轮盘：百万召唤》入口：装配引擎、轮盘、粒子、音效、UI 与存档。
// 所有关键 DOM 钩子见 docs/CONTRACT.md；调试接口挂在 window.__FATE__。

import './style.css';
import zcoolFontUrl from './assets/fonts/zcool-xiaowei-subset.woff2?url';
import notoFontUrl from './assets/fonts/noto-sans-sc-subset.woff2?url';
import cinzelFontUrl from './assets/fonts/cinzel-subset.woff2?url';

import {
  SAVE_KEY,
  GOAL,
  MAX_PUSH,
  PUSH_MULT,
  FAMILIAR_MAX_LEVEL,
  VIP_TIERS,
  WHEEL,
  FAMILIARS,
  UPGRADES,
  ECONOMY,
} from './config.js';
import {
  nextVip,
  payoutMultiplier,
  rescueChance,
  catIncome,
  jackpotFill,
  upgradeCost,
  upgradeMaxed,
  wheelStats,
  rankFor,
  unlockedStakes,
} from './rules.js';
import { GameEngine, readSavedState } from './engine.js';
import { WheelRenderer } from './wheel.js';
import { FxLayer } from './fx.js';
import { preloadArt, iconUrl, iconImg } from './art.js';
import * as audio from './audio.js';

// ---------------------------------------------------------------------------
// 常量 / DOM
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const qs = (sel, root = document) => root.querySelector(sel);

const elApp = $('app');
const elTitle = $('title-screen');
const elGame = $('game-screen');
const elBtnStart = $('btn-start');
const elBtnContinue = $('btn-continue');
const elBtnContinueSub = $('continue-sub');
const elBtnRulesTitle = $('btn-rules-title');
const elBtnStartMain = qs('.btn-hero-main', elBtnStart);
const elBtnStartSub = qs('.btn-hero-sub', elBtnStart);
const elBtnStartArrow = qs('.btn-hero-arrow', elBtnStart);

const elStage = qs('.stage');
const elSound = $('btn-sound');
const elBtnHelp = $('btn-help');
const elBtnSettings = $('btn-settings');
const elRank = $('rank-label');
const elTotalWon = $('total-won');
const elCoins = $('coins');
const elGoalBar = $('goal-bar');
const elGoalFill = $('goal-fill');
const elGoalSpark = $('goal-spark');
const elWalletRate = $('wallet-rate');

const elModePill = $('mode-pill');
const elStageJackpot = $('stage-jackpot');
const elPhaseLabel = $('phase-label');
const elModeSub = $('mode-sub');
const elWheelWrap = $('wheel-wrap');
const elWheelCanvas = $('wheel-canvas');
const elPointer = $('wheel-pointer');
const elWheelAura = $('wheel-aura');
const elResultBanner = $('result-banner');
const elResultIcon = $('result-icon');
const elResultTitle = $('result-title');
const elResultSub = $('result-sub');
const elRoundStatus = $('round-status');
const elPotCard = $('pot-card');
const elPotValue = $('pot-value');
const elPotHint = $('pot-hint');
const elPushStreakText = $('push-streak-text');
const elMaxPushText = $('max-push-text');
const elPips = $('push-pips');
const elPotStreakNote = $('pot-streak-note');
const elStakeRow = $('stake-row');
const elBtnSpin = $('btn-spin');
const elSpinSub = $('spin-sub');
const elDecisionActions = $('decision-actions');
const elBtnBank = $('btn-bank');
const elBankSub = $('bank-sub');
const elBtnPush = $('btn-push');
const elPushSub = $('push-sub');
const elSpinWaiting = $('spin-waiting');
const elWaitingText = $('waiting-text');
const elBtnAuto = $('btn-auto');
const elAutoHint = $('auto-hint');
const elRoster = $('roster-list');
const elRosterTip = $('roster-tip');
const elOddsGood = $('odds-good');
const elOddsBad = $('odds-bad');
const elStatSpins = $('stat-spins');
const elStatBiggest = $('stat-biggest');
const elStatStreak = $('stat-streak');
const elUpgradeList = $('upgrade-list');
const elJackpot = $('jackpot-pool');
const elJackpotSub = $('jackpot-sub');
const elJackpotCard = $('jackpot-card');
const elToastRegion = $('toast-region');
const elSaveDesc = $('save-desc');

const elRulesWheelList = $('rules-wheel-list');
const elWheelOdds = $('wheel-odds');
const elHelpModal = $('help-modal');
const elSettingsModal = $('settings-modal');
const elConfirmModal = $('confirm-modal');
const elVictoryOverlay = $('victory-overlay');
const elOfflineModal = $('offline-modal');

const elBtnCloseHelp = $('btn-close-help');
const elBtnHelpGo = $('btn-help-go');
const elBtnCloseSettings = $('btn-close-settings');
const elBtnCloseVictory = $('btn-close-victory');
const elBtnReplayVictory = $('btn-replay-victory');
const elBtnContinueOffline = $('btn-continue-offline');
const elToggleSfx = $('toggle-sfx');
const elToggleMusic = $('toggle-music');
const elToggleMotion = $('toggle-motion');
const elBtnResetSave = $('btn-reset-save');
const elBtnConfirmReset = $('btn-confirm-reset');
const elBtnCancelReset = $('btn-cancel-reset');
const elConfirmKicker = $('confirm-kicker');
const elConfirmTitle = $('confirm-title');
const elConfirmDesc = $('confirm-desc');
const elOfflineText = $('offline-text');
const elOfflineGain = $('offline-gain');
const elOfflineNote = $('offline-note');

const elVictoryTotal = $('victory-total');
const elVictoryCoins = $('victory-coins');
const elVictoryBiggest = $('victory-biggest');
const elVictoryStreak = $('victory-streak');
const elVictorySpins = $('victory-spins');
const elVictoryJackpots = $('victory-jackpots');

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function fmt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Math.round(v).toLocaleString('en-US');
}

function fmtRate(rate) {
  if (!Number.isFinite(rate) || rate <= 0) return '0';
  if (rate >= 1000) return fmt(rate);
  if (rate >= 100) return String(Math.round(rate));
  if (rate >= 10) return rate.toFixed(0);
  return rate.toFixed(1).replace(/\.0$/, '');
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  if (s < 60) return `${Math.max(1, s)} 秒`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    return `${m} 分钟`;
  }
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}

function getStorage() {
  try {
    const s = window.localStorage;
    const probe = '__fate_wheel_probe__';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 引擎 / 状态
// ---------------------------------------------------------------------------
const storage = getStorage();
const savedState = readSavedState(storage);
let hasSave = !!savedState;
const engine = new GameEngine({ state: savedState, storage });

// UI 运行时变量
let screen = 'title';
let uiAnimating = false;
let pendingOutcome = null;
let roundPushed = false;
let session = 0; // 会话/重置代次：作废离线的异步回调
let fastMode = false;
let lastResultKind = null;
let lastTickSoundAt = 0;
let pointerAnim = null;
let shakeTimer = null;
let holdSpinUntil = 0;
let holdSpinTimer = null;
let bannerPopTimer = null;
let bustTimer = null;
let autoNextTimer = null;
let autoBankTimer = null;
let saveTimer = null;
let saveAcc = 0;
let incomeUiAcc = 0;
let saveWarned = false;
let offlineTimer = null;
let pendingConfirm = null;

// 轮盘 / 音效 / 粒子
const wheel = new WheelRenderer(elWheelCanvas, {
  onTick: handleWheelTick,
  reducedMotion: false,
});
const fx = new FxLayer($('fx-canvas'));
let audioUnlocked = false;
let audioUnlockPromise = null;

const overlayEls = {
  'help-modal': elHelpModal,
  'settings-modal': elSettingsModal,
  'confirm-modal': elConfirmModal,
  'victory-overlay': elVictoryOverlay,
  'offline-modal': elOfflineModal,
};
const overlayStack = [];
const prevFocus = new Map();

// 已构建的引用
const famRefs = {};
const stakeRefs = {};
const upgradeRefs = {};

// 初始 banner
let bannerState = {
  kind: 'idle',
  title: '转动命运',
  sub: '吉格赢彩金 · 凶格失底注',
  icon: null,
};

// ---------------------------------------------------------------------------
// 音效
// ---------------------------------------------------------------------------
function sfx(name, opts) {
  try {
    audio.playSfx?.(name, opts);
  } catch {
    /* 音效失败不影响游戏 */
  }
}

function applyAudioSettings() {
  const s = engine.state.settings;
  try {
    audio.setAudioEnabled?.(!!s.sound);
    audio.setSfxEnabled?.(!!s.sfx);
    audio.setMusicEnabled?.(!!s.music);
    if (audioUnlocked && s.sound && s.music) audio.startMusic?.();
    else audio.stopMusic?.();
  } catch {
    /* ignore */
  }
}

function ensureAudio() {
  if (audioUnlocked) return Promise.resolve(true);
  if (!audioUnlockPromise) {
    audioUnlockPromise = (async () => {
      try {
        const ok = await audio.unlockAudio?.();
        audioUnlocked = ok !== false;
      } catch {
        audioUnlocked = false;
      }
      applyAudioSettings();
      return audioUnlocked;
    })();
  }
  return audioUnlockPromise;
}

// ---------------------------------------------------------------------------
// 视觉反馈辅助
// ---------------------------------------------------------------------------
function isReduced() {
  return document.body.classList.contains('reduce-motion');
}

function wheelCenter() {
  const rect = elWheelWrap?.getBoundingClientRect();
  if (!rect || rect.width < 10) {
    return { x: window.innerWidth / 2, y: window.innerHeight * 0.42 };
  }
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function shakeStage(kind = 'small') {
  if (isReduced()) return;
  const cls = kind === 'big' ? 'is-shaking is-shaking-big' : 'is-shaking';
  elStage.classList.remove('is-shaking', 'is-shaking-big');
  // 强制重排以重启动画
  void elStage.offsetWidth;
  elStage.classList.add(...cls.split(' '));
  clearTimeout(shakeTimer);
  shakeTimer = setTimeout(() => elStage.classList.remove('is-shaking', 'is-shaking-big'), 380);
}

function pulsePointer(strength = 1) {
  if (isReduced() || !elPointer || typeof elPointer.animate !== 'function') return;
  try {
    pointerAnim?.cancel?.();
    pointerAnim = elPointer.animate(
      [
        { transform: 'translateX(-50%) rotate(0deg) translateY(0)' },
        { transform: `translateX(-50%) rotate(${4 + 3 * strength}deg) translateY(${2 + 2 * strength}px)` },
        { transform: 'translateX(-50%) rotate(0deg) translateY(0)' },
      ],
      { duration: 160, easing: 'cubic-bezier(.2,.8,.2,1)' }
    );
  } catch {
    /* ignore */
  }
}

function floatGain(text, variant = 'coin') {
  if (isReduced() || !text) return;
  const old = elStage.querySelector('.float-gain');
  if (old) old.remove();
  const el = document.createElement('div');
  el.className = `float-gain${variant === 'bad' ? ' float-gain--bad' : variant === 'jackpot' ? ' float-gain--jackpot' : ''}`;
  el.textContent = text;
  el.setAttribute('aria-hidden', 'true');
  elStage.appendChild(el);
  setTimeout(() => {
    if (el.parentNode) el.parentNode.removeChild(el);
  }, 1250);
}

function flashFamiliar(id) {
  const ref = famRefs[id];
  if (!ref) return;
  const el = ref.root;
  el.classList.remove('is-just-summoned');
  void el.offsetWidth;
  el.classList.add('is-just-summoned');
  setTimeout(() => el.classList.remove('is-just-summoned'), 820);
}

function flashUpgrade(id) {
  const ref = upgradeRefs[id];
  if (!ref) return;
  const el = ref.root;
  el.classList.remove('is-flash');
  void el.offsetWidth;
  el.classList.add('is-flash');
  setTimeout(() => el.classList.remove('is-flash'), 680);
}

function pulseJackpotCard() {
  elJackpotCard.classList.remove('is-hit');
  void elJackpotCard.offsetWidth;
  elJackpotCard.classList.add('is-hit');
  setTimeout(() => elJackpotCard.classList.remove('is-hit'), 900);
}

function wiggle(el) {
  if (!el || isReduced() || typeof el.animate !== 'function') return;
  try {
    el.animate(
      [
        { transform: 'translateX(0)' },
        { transform: 'translateX(-4px)' },
        { transform: 'translateX(4px)' },
        { transform: 'translateX(-2px)' },
        { transform: 'translateX(0)' },
      ],
      { duration: 260, easing: 'ease-out' }
    );
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Banner / Toast
// ---------------------------------------------------------------------------
function setBanner(kind, title, sub, icon = null, { pop = true, live = true } = {}) {
  bannerState = { kind, title, sub, icon };
  elResultBanner.dataset.kind = kind;
  elResultTitle.textContent = title;
  elResultSub.textContent = sub;
  if (icon) {
    elResultIcon.innerHTML = iconImg(icon, '');
  } else {
    elResultIcon.innerHTML = '✦';
  }
  if (live) {
    elRoundStatus.textContent = `${title}。${sub}`;
  }
  if (pop) {
    elResultBanner.classList.remove('is-pop');
    void elResultBanner.offsetWidth;
    elResultBanner.classList.add('is-pop');
    clearTimeout(bannerPopTimer);
    bannerPopTimer = setTimeout(() => elResultBanner.classList.remove('is-pop'), 380);
  }
}

function showToast(text, type = 'info', duration = 2800) {
  const el = document.createElement('div');
  el.className = `toast${type && type !== 'info' ? ` toast--${type}` : ''}`;
  el.textContent = text;
  elToastRegion.appendChild(el);
  while (elToastRegion.children.length > 4) {
    elToastRegion.removeChild(elToastRegion.firstElementChild);
  }
  const timer = setTimeout(() => {
    el.classList.add('is-out');
    setTimeout(() => {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 320);
  }, duration);
  el._timer = timer;
}

function showMilestoneToast(milestone) {
  const el = document.createElement('div');
  el.className = 'toast toast--milestone';
  const strong = document.createElement('strong');
  strong.textContent = milestone.title;
  const span = document.createElement('span');
  span.textContent = milestone.line;
  el.appendChild(strong);
  el.appendChild(span);
  elToastRegion.appendChild(el);
  while (elToastRegion.children.length > 4) {
    elToastRegion.removeChild(elToastRegion.firstElementChild);
  }
  setTimeout(() => {
    el.classList.add('is-out');
    setTimeout(() => {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 320);
  }, 3600);
}

function showBailout(bailout) {
  if (!bailout) return;
  sfx('bailout');
  showToast(`救济金 +${fmt(bailout.amount)} 金币：别让命运看你笑话。`, 'good', 3200);
}

// ---------------------------------------------------------------------------
// 构建静态结构
// ---------------------------------------------------------------------------
function buildRoster() {
  elRoster.innerHTML = Object.values(FAMILIARS)
    .map(
      (f) => `
      <article class="familiar-card" data-testid="familiar-${f.id}" data-familiar="${f.id}">
        <div class="familiar-icon" data-icon="familiar-${f.id}">${iconImg(f.icon, '')}</div>
        <div class="familiar-body">
          <div class="familiar-head">
            <span class="familiar-name">${f.name}</span>
            <span class="fam-role">${f.role}</span>
            <span class="familiar-level" data-testid="familiar-level-${f.id}">未唤醒</span>
          </div>
          <div class="familiar-effect is-locked" data-testid="familiar-effect-${f.id}"></div>
          <div class="familiar-hint">${f.hint}</div>
          <div class="familiar-meter" aria-hidden="true">${Array.from({ length: FAMILIAR_MAX_LEVEL }, () => '<i></i>').join('')}</div>
        </div>
      </article>`
    )
    .join('');

  for (const id of Object.keys(FAMILIARS)) {
    const root = qs(`[data-familiar="${id}"]`, elRoster);
    famRefs[id] = {
      root,
      level: qs(`[data-testid="familiar-level-${id}"]`, root),
      effect: qs(`[data-testid="familiar-effect-${id}"]`, root),
      bars: [...root.querySelectorAll('.familiar-meter i')],
      icon: qs('.familiar-icon', root),
    };
  }
}

const LOCK_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8 10.5V7.6a4 4 0 0 1 8 0v2.9"/></svg>`;

function buildStakes() {
  elStakeRow.innerHTML =
    `<span class="stake-label" aria-hidden="true">底注</span>` +
    VIP_TIERS.map(
      (t) => `
      <button class="stake-chip" type="button" data-testid="stake-${t.stake}" data-stake="${t.stake}" aria-pressed="false" aria-label="底注 ${fmt(t.stake)}">
        <span class="stake-coin" aria-hidden="true">✦</span>
        <span class="stake-lock" aria-hidden="true">${LOCK_SVG}</span>
        <span class="stake-num">${fmt(t.stake)}</span>
      </button>`
    ).join('');

  for (const t of VIP_TIERS) {
    const btn = qs(`[data-stake="${t.stake}"]`, elStakeRow);
    stakeRefs[t.stake] = {
      btn,
      coin: qs('.stake-coin', btn),
      lock: qs('.stake-lock', btn),
    };
  }
}

function buildUpgrades() {
  const items = [
    { id: 'vip', icon: 'vip', name: '贵宾手环', tag: '底注' },
    ...Object.values(UPGRADES).map((u) => ({ id: u.id, icon: u.icon, name: u.name, tag: u.tag || '升级' })),
  ];
  elUpgradeList.innerHTML = items
    .map(
      (it) => `
      <button class="upgrade-card" type="button" data-upgrade="${it.id}" data-testid="upgrade-${it.id}">
        <span class="upgrade-icon" data-icon="upgrade-${it.id}">${iconImg(it.icon, '')}</span>
        <span class="upgrade-main">
          <span class="upgrade-head">
            <span class="upgrade-name"><span class="upgrade-title-text">${it.name}</span><em></em></span>
            <span class="upgrade-level"></span>
          </span>
          <span class="upgrade-desc"></span>
          <span class="upgrade-foot">
            <span class="upgrade-cost"><i aria-hidden="true">✦</i><span class="cost-num" data-testid="cost-${it.id}"></span></span>
            <span class="upgrade-cta"></span>
          </span>
        </span>
      </button>`
    )
    .join('');

  for (const it of items) {
    const root = qs(`[data-upgrade="${it.id}"]`, elUpgradeList);
    upgradeRefs[it.id] = {
      root,
      title: qs('.upgrade-title-text', root),
      em: qs('.upgrade-name em', root),
      level: qs('.upgrade-level', root),
      desc: qs('.upgrade-desc', root),
      cost: qs(`[data-testid="cost-${it.id}"]`, root),
      cta: qs('.upgrade-cta', root),
    };
  }
}

function buildPips() {
  elMaxPushText.textContent = String(MAX_PUSH);
  elPips.innerHTML = Array.from({ length: MAX_PUSH }, () => '<span class="pip"></span>').join('');
}

function buildHelpWheel() {
  const stats = wheelStats();
  const good = stats.total - stats.counts.trap;
  const goodPct = ((good / stats.total) * 100).toFixed(1);
  const trapPct = ((stats.counts.trap / stats.total) * 100).toFixed(1);
  elWheelOdds.innerHTML = `
    <span class="odds-pill odds-pill--good">吉格 ${good}/${stats.total} · ${goodPct}%</span>
    <span class="odds-pill odds-pill--bad">凶格 ${stats.counts.trap}/${stats.total} · ${trapPct}%</span>
    <span class="odds-pill odds-pill--jackpot">命运之眼 ${stats.counts.jackpot}/${stats.total}</span>`;
  if (elOddsGood) elOddsGood.textContent = `${good} / ${stats.total}`;
  if (elOddsBad) elOddsBad.textContent = `${stats.counts.trap} / ${stats.total}`;

  elRulesWheelList.innerHTML = WHEEL.map((slice) => {
    const isTrap = slice.type === 'trap';
    const isJackpot = slice.type === 'jackpot';
    const tag = isTrap ? '凶' : isJackpot ? '大奖' : slice.type === 'summon' ? '召唤' : '金币';
    const tagClass = isTrap ? 'tag-bad' : isJackpot ? 'tag-jackpot' : 'tag-good';
    return `
      <div class="wheel-row${isTrap ? ' is-trap' : ''}${isJackpot ? ' is-jackpot' : ''}">
        <span class="wheel-row-icon">${iconImg(slice.icon, '')}</span>
        <span class="wheel-row-name">${slice.label}</span>
        <span class="wheel-row-tag ${tagClass}">${tag}</span>
        <span class="wheel-row-odds">1 / ${stats.total}</span>
      </div>`;
  }).join('');
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------
function updateHeader() {
  const s = engine.state;
  elCoins.textContent = fmt(s.coins);
  elTotalWon.textContent = fmt(s.totalWon);
  const pct = Math.max(0, Math.min(100, (s.totalWon / GOAL) * 100));
  elGoalFill.style.width = `${pct}%`;
  elGoalSpark.style.left = `${pct}%`;
  elGoalBar.setAttribute('aria-valuenow', String(Math.min(GOAL, Math.max(0, Math.round(s.totalWon)))));
  elGoalBar.setAttribute('aria-valuetext', `累计赢取 ${fmt(s.totalWon)} / 1,000,000`);
  elGoalBar.classList.toggle('is-complete', s.totalWon >= GOAL);
  elRank.textContent = rankFor(s.totalWon).title;

  elStatSpins.textContent = fmt(s.stats.spins);
  elStatBiggest.textContent = fmt(s.stats.biggestWin);
  elStatStreak.textContent = String(s.stats.bestPushStreak ?? 0);

  elJackpot.textContent = fmt(s.jackpot);
  if (elStageJackpot) elStageJackpot.textContent = fmt(s.jackpot);
  elJackpotSub.textContent = `本次转动蓄能 +${fmt(jackpotFill(s, s.stake))} · 命中命运之眼全数赢走`;

  const rate = catIncome(s);
  if (rate > 0) {
    elWalletRate.hidden = false;
    elWalletRate.textContent = `+${fmtRate(rate)}/秒`;
  } else {
    elWalletRate.hidden = true;
  }
}

function renderRoster() {
  const s = engine.state;
  for (const f of Object.values(FAMILIARS)) {
    const ref = famRefs[f.id];
    if (!ref) continue;
    const lv = s.familiars[f.id] ?? 0;
    const owned = lv > 0;
    const maxed = lv >= FAMILIAR_MAX_LEVEL;
    const payoutPct = Math.max(0, payoutMultiplier(s) - 1);
    const rescuePct = rescueChance(s);
    let effect = '';
    if (f.id === 'cat') effect = f.effect(lv, catIncome(s));
    else if (f.id === 'lantern') effect = f.effect(lv, 0, payoutPct);
    else if (f.id === 'fox') effect = f.effect(lv, 0, 0, rescuePct);
    else effect = f.effect(lv);
    if (maxed) effect += ' · 已满级';

    ref.root.classList.toggle('is-owned', owned);
    ref.root.classList.toggle('is-max', maxed);
    ref.root.dataset.level = String(lv);
    ref.level.textContent = owned ? `Lv.${lv}${maxed ? ' · MAX' : ''}` : '未唤醒';
    ref.effect.textContent = effect;
    ref.effect.classList.toggle('is-locked', !owned);
    ref.bars.forEach((bar, i) => bar.classList.toggle('on', i < lv));
  }
}

function renderStakes() {
  const s = engine.state;
  const idle = s.phase === 'idle';
  const auto = s.autoSpin;
  const canSelect = idle && !auto;
  for (const t of VIP_TIERS) {
    const ref = stakeRefs[t.stake];
    if (!ref) continue;
    const unlocked = t.level <= s.vipLevel;
    const affordable = t.stake <= s.coins;
    const selected = s.stake === t.stake;
    const disabled = !canSelect || !unlocked || !affordable;
    ref.btn.disabled = disabled;
    ref.btn.classList.toggle('is-locked', !unlocked);
    ref.btn.setAttribute('aria-pressed', String(selected));
    ref.coin.hidden = !unlocked;
    ref.lock.hidden = unlocked;
    let title = '';
    if (!unlocked) title = `升级贵宾手环解锁底注 ${fmt(t.stake)}`;
    else if (!affordable) title = `金币不足，需要 ${fmt(t.stake)} 金币`;
    else title = `底注 ${fmt(t.stake)}${selected ? ' · 当前' : ''}`;
    if (!canSelect && unlocked && affordable) title += '（结算后可选）';
    ref.btn.title = title;
  }
}

function renderUpgrades() {
  const s = engine.state;
  const busy = s.phase === 'spinning' || s.phase === 'bust' || uiAnimating;

  // 贵宾手环
  {
    const ref = upgradeRefs.vip;
    if (ref) {
      const next = nextVip(s);
      const tier = VIP_TIERS[s.vipLevel] || VIP_TIERS[0];
      const maxed = !next;
      const cost = next?.cost ?? 0;
      const poor = !maxed && s.coins < cost;
      ref.root.disabled = busy || maxed;
      ref.root.classList.toggle('is-max', maxed);
      ref.root.classList.toggle('is-poor', poor);
      ref.root.classList.toggle('is-busy', busy);
      ref.title.textContent = '贵宾手环';
      ref.em.textContent = tier.name;
      ref.level.textContent = `Lv.${s.vipLevel} / ${VIP_TIERS.length - 1}`;
      if (next) {
        ref.desc.innerHTML = `当前底注 <b>${fmt(tier.stake)}</b> · 升级解锁 <b>${next.name}</b> 底注 <b>${fmt(next.stake)}</b>`;
      } else {
        ref.desc.innerHTML = `全部底注已解锁 · 最高底注 <b>${fmt(tier.stake)}</b>`;
      }
      ref.cost.textContent = maxed ? '已满级' : fmt(cost);
      ref.cta.textContent = maxed ? '已满级' : poor ? '金币不足' : '升级手环';
      ref.root.dataset.cost = maxed ? '0' : String(cost);
      ref.root.title = maxed ? '贵宾席已满' : `解锁 ${next.name} · 底注 ${fmt(next.stake)}（${fmt(cost)} 金币）`;
    }
  }

  for (const def of Object.values(UPGRADES)) {
    const ref = upgradeRefs[def.id];
    if (!ref) continue;
    const lv = s.upgrades[def.id] ?? 0;
    const maxed = upgradeMaxed(def.id, s);
    const cost = upgradeCost(def.id, lv);
    const poor = !maxed && s.coins < cost;
    const pct = Math.round(lv * def.perLevel * 100);
    const nextPct = Math.round((lv + 1) * def.perLevel * 100);
    ref.root.disabled = busy || maxed;
    ref.root.classList.toggle('is-max', maxed);
    ref.root.classList.toggle('is-poor', poor);
    ref.root.classList.toggle('is-busy', busy);
    ref.title.textContent = def.name;
    ref.em.textContent = def.tag || '升级';
    ref.level.textContent = `Lv.${lv} / ${def.maxLevel}`;
    let currentLabel = '';
    if (def.id === 'gild') currentLabel = '金币 / 召唤奖励';
    else if (def.id === 'charm') currentLabel = '逢凶化吉概率';
    else currentLabel = '招财猫被动收入';
    ref.desc.innerHTML = maxed
      ? `${currentLabel} <b>+${pct}%</b> · 已满级`
      : `${currentLabel} <b>+${pct}%</b> → <b>+${nextPct}%</b>`;
    ref.cost.textContent = maxed ? '已满级' : fmt(cost);
    ref.cta.textContent = maxed ? '已满级' : poor ? '金币不足' : '升级';
    ref.root.dataset.cost = maxed ? '0' : String(cost);
    ref.root.title = maxed ? `${def.name}已满级` : `${def.name}：${def.desc}（${fmt(cost)} 金币）`;
  }
}

function renderPhase() {
  const s = engine.state;
  const phase = s.phase;
  const auto = s.autoSpin;
  const idle = phase === 'idle';
  const spinning = phase === 'spinning';
  const decision = phase === 'decision';
  const bust = phase === 'bust';
  const rabbit = s.familiars.rabbit ?? 0;

  elModePill.dataset.phase = phase;
  elWheelWrap.classList.toggle('is-clickable', idle && !auto && !uiAnimating);
  if (elWheelWrap.classList.contains('is-clickable')) {
    elWheelWrap.title = '点击轮盘也能转动';
  } else {
    elWheelWrap.removeAttribute('title');
  }

  // 模式标题
  let label = '等待转动';
  let sub = '选好底注，转动命运';
  if (spinning) {
    if (pendingOutcome?.mode === 'push') {
      label = '押上彩金 · 转动中';
      sub = '吉格翻倍，凶格归零';
    } else if (auto) {
      label = '自动转盘 · 转动中';
      sub = '命运正在自行选择';
    } else {
      label = '命运转动中';
      sub = '指针停下的地方，就是答案';
    }
  } else if (decision) {
    if (auto) {
      label = '自动收下中';
      sub = '自动转盘只收下，不押注翻倍';
    } else {
      label = '彩金待定';
      const left = Math.max(0, MAX_PUSH - (s.pushStreak || 0));
      sub = `收下，或押上再转 · 还可连翻 ${left} 次`;
    }
  } else if (bust) {
    label = '厄运降临';
    sub = '彩金清零，下一把换个手气';
  } else if (auto) {
    label = '自动转盘';
    sub = '自动收下彩金，不主动押注';
  }
  elPhaseLabel.textContent = label;
  elModeSub.textContent = sub;

  // 轮盘模式 / 光环
  wheel.setMode(roundPushed ? 'push' : 'normal');
  elWheelAura.classList.toggle('is-spinning', spinning);
  elWheelAura.classList.toggle('is-jackpot', lastResultKind === 'jackpot' && (decision || bust));

  // 彩金条
  const pot = s.pot || 0;
  const active = decision && pot > 0;
  elPotCard.dataset.active = active ? 'true' : 'false';
  elPotValue.textContent = fmt(pot);
  elPushStreakText.textContent = String(s.pushStreak || 0);
  [...elPips.children].forEach((pip, i) => pip.classList.toggle('is-on', i < (s.pushStreak || 0)));
  if (active) {
    elPotHint.textContent = s.pushStreak > 0 ? '已连翻，继续还是收手？' : '落袋为安，或押上再转';
    if (s.pushStreak > 0) {
      const left = Math.max(0, MAX_PUSH - s.pushStreak);
      elPotStreakNote.textContent = left > 0 ? `再翻 ${left} 次封顶 · 封顶自动收下` : '封顶自动收下';
    } else {
      elPotStreakNote.textContent = '封顶自动收下';
    }
  } else if (bust) {
    elPotHint.textContent = '彩金已归零';
    elPotStreakNote.textContent = '下一把重新来过';
  } else if (spinning) {
    elPotHint.textContent = '命运揭晓前，彩金暂未定';
    elPotStreakNote.textContent = '封顶自动收下';
  } else {
    elPotHint.textContent = '转动后赢取的彩金会先放在这里';
    elPotStreakNote.textContent = '封顶自动收下';
  }

  // 操作区
  const spinHeld = idle && !auto && performance.now() < holdSpinUntil;
  const showWaiting = spinning || bust || (auto && (idle || decision));
  const showSpin = idle && !auto && !spinning && !bust;
  const showDecision = decision && !auto;
  elBtnSpin.hidden = !showSpin;
  elDecisionActions.hidden = !showDecision;
  elSpinWaiting.hidden = !showWaiting;

  if (showWaiting) {
    if (spinning) {
      elWaitingText.textContent = pendingOutcome?.mode === 'push' ? '押上彩金 · 命运正在转动…' : auto ? '自动转盘 · 命运正在转动…' : '命运正在转动…';
    } else if (bust) {
      elWaitingText.textContent = auto ? '厄运降临 · 自动转盘重新蓄势…' : '厄运降临，重新蓄势…';
    } else if (auto && decision) {
      elWaitingText.textContent = '自动收下彩金…';
    } else {
      elWaitingText.textContent = '自动转盘蓄势中…';
    }
  }

  if (showSpin) {
    elBtnSpin.disabled = s.coins < s.stake || spinHeld;
    elBtnSpin.classList.toggle('is-holding', spinHeld);
    elSpinSub.textContent = `底注 ${fmt(s.stake)} · 空格键`;
    elBtnSpin.title = spinHeld
      ? '筹码刚落袋，稍等片刻再开下一局'
      : s.coins < s.stake
        ? '金币不足'
        : `底注 ${fmt(s.stake)}，转动命运（空格）`;
  } else {
    elBtnSpin.disabled = true;
    elBtnSpin.classList.remove('is-holding');
  }

  if (showDecision) {
    elBtnBank.disabled = false;
    elBtnPush.disabled = false;
    elBankSub.textContent = `+${fmt(pot)} 落袋为安`;
    elPushSub.textContent = `翻倍至 ${fmt(pot * PUSH_MULT)} · 凶格归零`;
    elBtnBank.title = `收下 ${fmt(pot)} 彩金（空格）`;
    elBtnPush.title = `押上 ${fmt(pot)} 彩金再转：吉格翻倍，凶格归零（P）`;
  }

  // 自动转盘开关
  const autoAvailable = rabbit >= 1;
  elBtnAuto.setAttribute('aria-pressed', String(auto));
  elBtnAuto.setAttribute('aria-disabled', String(!autoAvailable));
  elBtnAuto.classList.toggle('is-locked', !autoAvailable);
  if (!autoAvailable) {
    elAutoHint.textContent = '召唤发条兔解锁';
    elBtnAuto.title = '先转到「发条兔」格把它唤醒，才能解锁自动转盘';
  } else if (auto) {
    elAutoHint.textContent = `运转中 · 蓄能 +${rabbit * 15}%`;
    elBtnAuto.title = '自动转盘运转中：自动转动、自动收下；点击停止';
  } else {
    elAutoHint.textContent = '自动收下 · 不押注';
    elBtnAuto.title = '自动转盘：自动转动并收下彩金，不主动押注翻倍';
  }
}

function renderSettingsState() {
  const s = engine.state.settings;
  const setSwitch = (el, on) => {
    if (el) el.setAttribute('aria-checked', String(Boolean(on)));
  };
  setSwitch(elToggleSfx, s.sfx);
  setSwitch(elToggleMusic, s.music);
  setSwitch(elToggleMotion, s.reduceMotion);

  elSound.setAttribute('aria-pressed', String(!!s.sound));
  elSound.title = s.sound ? '音效：开（点击静音）' : '音效：关（点击开启）';
  elSound.setAttribute('aria-label', s.sound ? '关闭全部音效' : '开启全部音效');

  const st = engine.state;
  if (st.stats.spins > 0 || st.totalWon > 0) {
    elSaveDesc.textContent = `已记录 ${fmt(st.stats.spins)} 次转动 · 累计赢取 ${fmt(st.totalWon)} · 金币 ${fmt(st.coins)}。进度自动保存在本机浏览器。`;
  } else {
    elSaveDesc.textContent = '进度自动保存在本机浏览器。累计赢取、金币、召唤兽与升级都会保留。';
  }
}

function getRosterTip() {
  const s = engine.state;
  if (s.phase === 'decision' && s.pot > 0) {
    return s.pushStreak > 0
      ? '已经连翻成功：落袋为安，还是再贪一倍？封顶会自动收下。'
      : '彩金已在桌上：收下落袋，或押上再转——吉格翻倍，凶格归零。';
  }
  if (s.phase === 'spinning') return '命运正在转动。吉格与凶格的比例不会变，变的是你押上了多少。';
  if (s.phase === 'bust') return '凶格不会记住你，但账本会。下一把换个注码，或者先落袋为安。';
  if ((s.familiars.rabbit ?? 0) < 1) return '先转到「发条兔」格：唤醒它就能开启自动转盘，忙的时候也有人替你看摊。';
  if ((s.familiars.fox ?? 0) + (s.upgrades.charm ?? 0) === 0) return '白狐和幸运护符能让你「逢凶化吉」：落到凶格，也有机会改判成吉格。';
  if ((s.familiars.lantern ?? 0) === 0) return '灯灵会放大金币格与召唤格的彩金；押注翻倍时，这份加成也跟着滚。';
  if ((s.familiars.cat ?? 0) === 0) return '招财猫每秒都在替你攒金币，离线时也守摊——越早唤醒越划算。';
  return '押上彩金再转：吉格翻倍、凶格归零；连翻 4 次封顶自动收下。贪心可以，别忘了收手。';
}

function renderTip() {
  if (!elRosterTip) return;
  elRosterTip.textContent = getRosterTip();
}

function renderAll() {
  updateHeader();
  renderRoster();
  renderStakes();
  renderUpgrades();
  renderPhase();
  renderSettingsState();
  renderTip();
}

// ---------------------------------------------------------------------------
// 标题屏 / 进入游戏
// ---------------------------------------------------------------------------
function updateTitleActions() {
  elBtnContinue.hidden = !hasSave;
  elBtnContinue.classList.toggle('btn-continue--primary', hasSave);
  elBtnStart.classList.toggle('btn-start--secondary', hasSave);
  if (hasSave) {
    const st = engine.state;
    const bits = [`累计赢取 ${fmt(st.totalWon)}`, `金币 ${fmt(st.coins)}`];
    if (st.phase === 'decision' && st.pot > 0) bits.push(`彩金 ${fmt(st.pot)} 待收`);
    if (st.won) bits.push('百万达成');
    elBtnContinueSub.textContent = bits.join(' · ');
    elBtnStartMain.textContent = '重新开席';
    elBtnStartSub.textContent = 'START OVER';
    elBtnStartArrow.textContent = '↺';
    elBtnStart.title = '从第一把重新开始（当前存档会被覆盖，需确认）';
  } else {
    elBtnContinueSub.textContent = '';
    elBtnStartMain.textContent = '入席开赌';
    elBtnStartSub.textContent = 'ENTER THE WHEEL';
    elBtnStartArrow.textContent = '→';
    elBtnStart.title = '从第一把开始，今晚赢够一百万';
  }
}

function setScreen(next) {
  screen = next;
  elApp.dataset.screen = next;
  const isGame = next === 'game';
  elTitle.hidden = isGame;
  elGame.hidden = !isGame;
  document.body.classList.toggle('is-playing', isGame);
  if (isGame) {
    elGame.classList.remove('is-entering');
    void elGame.offsetWidth;
    elGame.classList.add('is-entering');
  } else {
    document.body.classList.remove('is-playing');
  }
}

function enterGame({ offline = false, fresh = false } = {}) {
  setScreen('game');
  roundPushed = engine.state.phase === 'decision' && (engine.state.pushStreak || 0) > 0;
  uiAnimating = false;
  pendingOutcome = null;
  lastResultKind = null;
  wheel.cancelSpin();
  wheel.setMode(roundPushed ? 'push' : 'normal');
  wheel.clearHighlight();
  elWheelAura.classList.remove('is-spinning', 'is-jackpot');

  if (engine.state.phase === 'decision') {
    lastResultKind = 'win';
    setBanner(
      roundPushed ? 'push' : 'win',
      '上一局彩金还在桌上',
      `收下，或押上再转 · 已连翻 ${engine.state.pushStreak || 0} 次`,
      'coin',
      { pop: false, live: true }
    );
  } else {
    setBanner('idle', '转动命运', '吉格赢彩金 · 凶格失底注', null, { pop: false, live: false });
  }

  let offlineInfo = null;
  if (offline) {
    offlineInfo = engine.applyOffline();
  } else {
    engine.offlineApplied = true;
  }

  if (!fresh) {
    const p = engine.ensurePlayable();
    if (p.bailout) showBailout(p.bailout);
  }

  renderAll();
  applyReducedMotion();
  applyAudioSettings();
  requestAnimationFrame(() => {
    wheel.resize();
    if (fresh && screen === 'game' && !isReduced()) {
      const c = wheelCenter();
      fx.ringPulse(c.x, c.y, '#FFE6A9', 2);
    }
  });
  scheduleSave(100);

  if (offlineInfo && offlineInfo.gain > 0) {
    showOfflineModal(offlineInfo);
  } else if (engine.state.autoSpin) {
    resumeAutoIfNeeded();
  }
}

async function startNewGame() {
  await ensureAudio();
  session += 1;
  resetGameState();
  hasSave = true;
  enterGame({ offline: false, fresh: true });
  sfx('start');
  showToast('午夜嘉年华开席——选好底注，转动命运。', 'good', 3200);
  scheduleSave(100);
}

async function continueGame() {
  await ensureAudio();
  if (!hasSave) {
    await startNewGame();
    return;
  }
  session += 1;
  closeAllOverlays();
  enterGame({ offline: true, fresh: false });
  sfx('start');
}

function showOfflineModal(info) {
  elOfflineGain.textContent = fmt(info.gain);
  elOfflineText.textContent = `你离开了 ${formatDuration(info.seconds)}，招财猫一直在替你招呼客人。`;
  const ratePct = Math.round(ECONOMY.offlineRate * 100);
  let note = `离线收益按招财猫 ${ratePct}% 的效率结算，最多累计 ${ECONOMY.offlineCapHours} 小时；不计入累计赢取。`;
  if (info.capped) {
    note = `离线时间超过 ${ECONOMY.offlineCapHours} 小时，按上限结算；收益按招财猫 ${ratePct}% 的效率计算，不计入累计赢取。`;
  }
  elOfflineNote.textContent = note;
  openOverlay('offline-modal');
}

// ---------------------------------------------------------------------------
// 重置
// ---------------------------------------------------------------------------
function resetGameState() {
  session += 1;
  clearAutoTimers();
  clearTimeout(bustTimer);
  bustTimer = null;
  clearTimeout(saveTimer);
  saveTimer = null;
  clearTimeout(offlineTimer);
  offlineTimer = null;
  clearHoldSpin();
  wheel.cancelSpin();
  uiAnimating = false;
  pendingOutcome = null;
  roundPushed = false;
  lastResultKind = null;
  engine.reset();
  engine.offlineApplied = true;
  wheel.clearHighlight();
  wheel.setMode('normal');
  elWheelAura.classList.remove('is-spinning', 'is-jackpot');
  elStage.querySelectorAll('.float-gain').forEach((n) => n.remove());
  setBanner('idle', '转动命运', '吉格赢彩金 · 凶格失底注', null, { pop: false, live: false });
  closeAllOverlays();
}

function resetFromSettings() {
  resetGameState();
  renderAll();
  applyReducedMotion();
  scheduleSave(80);
  sfx('start');
  showToast('牌桌已清空，重新开席。', 'good', 2600);
}

function replayFromVictory() {
  resetGameState();
  renderAll();
  applyReducedMotion();
  scheduleSave(80);
  sfx('start');
  showToast('重新开席——这一次，命运换你坐庄。', 'good', 3000);
}

// ---------------------------------------------------------------------------
// 轮盘交互
// ---------------------------------------------------------------------------
function spinTiming(mode) {
  if (fastMode) return { duration: 180, turns: 2, jitter: true };
  if (isReduced()) return { duration: 320, turns: 1, jitter: false };
  if (mode === 'push') return { duration: 2400, turns: 6, jitter: true };
  if (engine.state.autoSpin) return { duration: 1800, turns: 5, jitter: true };
  return { duration: 2400, turns: 6, jitter: true };
}

function handleWheelTick(idx, t = 1) {
  const now = performance.now();
  const strength = 0.45 + 0.65 * Math.min(1, Math.max(0, t));
  if (!isReduced()) pulsePointer(strength);
  const interval = fastMode ? 26 : 42;
  if (now - lastTickSoundAt >= interval) {
    lastTickSoundAt = now;
    sfx('tick', { volume: 0.42 + 0.32 * strength });
  }
}

function handleWheelClick() {
  if (hasOverlay() || screen !== 'game') return;
  if (performance.now() < holdSpinUntil) return;
  if (engine.state.autoSpin || uiAnimating) return;
  if (engine.phase === 'idle') {
    ensureAudio();
    doSpin();
  }
}

function clearAutoTimers() {
  clearTimeout(autoNextTimer);
  clearTimeout(autoBankTimer);
  autoNextTimer = null;
  autoBankTimer = null;
}

/**
 * 收下/关闭弹层后短暂锁住「转动命运」按钮，避免同一位置的快速双击/双点把第二下变成一次付费转动。
 * 仅禁用鼠标/触摸点击；空格快捷键仍可立即开始下一转（键盘不会误触）。Playwright click 会自动等待可用。
 */
function holdSpin(ms = 300) {
  const until = performance.now() + ms;
  if (until <= holdSpinUntil) return;
  holdSpinUntil = until;
  clearTimeout(holdSpinTimer);
  holdSpinTimer = setTimeout(() => {
    holdSpinTimer = null;
    if (screen === 'game') renderAll();
  }, ms + 20);
}

function clearHoldSpin() {
  holdSpinUntil = 0;
  clearTimeout(holdSpinTimer);
  holdSpinTimer = null;
}

async function doSpin() {
  if (screen !== 'game' || hasOverlay() || uiAnimating || engine.phase !== 'idle') return;
  const playable = engine.ensurePlayable();
  if (playable?.bailout) {
    showBailout(playable.bailout);
    scheduleSave(100);
  }
  if (engine.state.coins < engine.state.stake) {
    renderAll();
    return;
  }
  const outcome = engine.startSpin();
  if (!outcome) {
    renderAll();
    return;
  }
  clearHoldSpin();
  const mySession = session;
  clearAutoTimers();
  roundPushed = false;
  lastResultKind = null;
  pendingOutcome = outcome;
  uiAnimating = true;
  wheel.setMode('normal');
  wheel.clearHighlight();
  elWheelAura.classList.remove('is-jackpot');
  setBanner(
    'spin',
    autoSpinCopy(),
    engine.state.autoSpin ? '自动转盘正在替你转动命运。' : '指针停下的地方，就是今晚的答案。',
    'coin',
    { pop: false, live: false }
  );
  renderAll();
  sfx('spin');
  try {
    const landed = await wheel.spinTo(outcome.index, spinTiming('normal'));
    if (mySession !== session || landed === -1) return;
    finishOutcome(outcome, mySession);
  } catch (err) {
    console.error('[fate-wheel] spin error', err);
    if (mySession === session) {
      uiAnimating = false;
      pendingOutcome = null;
      engine.abortRound();
      renderAll();
    }
  }
}

function autoSpinCopy() {
  return engine.state.autoSpin ? '自动转盘 · 命运正在转动' : '命运正在转动…';
}

async function doPush() {
  if (screen !== 'game' || hasOverlay() || uiAnimating || engine.phase !== 'decision' || engine.state.autoSpin) return;
  const outcome = engine.startPush();
  if (!outcome) return;
  const mySession = session;
  clearAutoTimers();
  roundPushed = true;
  lastResultKind = null;
  pendingOutcome = outcome;
  uiAnimating = true;
  wheel.setMode('push');
  wheel.clearHighlight();
  elWheelAura.classList.remove('is-jackpot');
  setBanner('spin', '押上彩金 · 再赌一次', '吉格翻倍，凶格归零——命运不会提前揭晓。', 'coin', { pop: false, live: false });
  renderAll();
  sfx('push');
  try {
    const landed = await wheel.spinTo(outcome.index, spinTiming('push'));
    if (mySession !== session || landed === -1) return;
    finishOutcome(outcome, mySession);
  } catch (err) {
    console.error('[fate-wheel] push error', err);
    if (mySession === session) {
      uiAnimating = false;
      pendingOutcome = null;
      engine.abortRound();
      renderAll();
    }
  }
}

function finishOutcome(outcome, mySession) {
  if (mySession !== session) return;
  const result = engine.finishSpin();
  if (!result) {
    uiAnimating = false;
    pendingOutcome = null;
    renderAll();
    return;
  }
  uiAnimating = false;
  pendingOutcome = null;

  // 落地即落盘：此刻一定处于稳定阶段（decision / bust / 自动封顶后的 idle）。
  // 自动模式节奏快（尤其 QA/加速）或页面在下一转中途被刷新时，定时存档常落在 spinning 被跳过；
  // 这里先存一份稳定态，保证自动开关、彩金与累计不会因刷新丢失。
  saveNow(false);

  const stateNow = engine.state;
  const auto = stateNow.autoSpin;
  const center = wheelCenter();
  const isPush = result.mode === 'push';
  const isJackpot = result.kind === 'jackpot';
  const isSummon = result.kind === 'summon';
  const rescued = result.rescued;
  const fam = result.summon;
  const bStamp = performance.now();

  // ---------- 凶格 ----------
  if (result.kind === 'trap') {
    roundPushed = isPush;
    lastResultKind = 'trap';
    wheel.setHighlight(result.sliceIndex, 'trap', bStamp);
    sfx('land-trap');
    if (isPush) {
      sfx('bust');
      setBanner(
        'trap',
        '归零 · 彩金被命运吞没',
        `本轮 ${fmt(result.previousPot)} 彩金清零，底注不退。`,
        result.icon
      );
    } else {
      setBanner('trap', `${result.short || '凶格'} · 底注打水漂`, `失去 ${fmt(result.stake)} 金币，下一把换个手气。`, result.icon);
    }
    fx.burstBust(center.x, center.y);
    shakeStage('small');
    floatGain(isPush ? `-${fmt(result.previousPot)}` : `-${fmt(result.stake)}`, 'bad');
    renderAll();
    scheduleSave(120);

    clearTimeout(bustTimer);
    const delay = fastMode ? 120 : 1400;
    bustTimer = setTimeout(() => {
      bustTimer = null;
      if (mySession !== session) return;
      const res = engine.resolveBust();
      roundPushed = false;
      wheel.setMode('normal');
      if (res?.bailout) showBailout(res.bailout);
      renderAll();
      scheduleSave(120);
      if (engine.state.autoSpin) scheduleAutoNext();
    }, delay);
    return;
  }

  // ---------- 吉格：成功 ----------
  roundPushed = isPush;
  lastResultKind = isJackpot ? 'jackpot' : isPush ? 'push' : isSummon ? 'summon' : 'win';
  const highlightKind = isJackpot ? 'jackpot' : rescued ? 'rescue' : isSummon ? 'win' : 'win';
  wheel.setHighlight(result.sliceIndex, highlightKind, bStamp);

  if (isJackpot) {
    pulseJackpotCard();
    sfx('land-jackpot', { volume: 0.85 });
    setTimeout(() => sfx('jackpot'), 130);
    fx.burstJackpot(center.x, center.y);
    shakeStage('big');
  } else if (isSummon) {
    sfx('land-summon');
    setTimeout(() => sfx('summon', { volume: 0.85 }), 90);
    const color = FAMILIARS[fam?.id]?.color || '#FFE6B0';
    fx.burstSummon(center.x, center.y, color, isPush ? 20 : 14);
    fx.burstCoins(center.x, center.y, isPush ? 14 : 7, { power: 0.86 });
    if (isPush) shakeStage('small');
  } else {
    sfx('land-coin');
    fx.burstCoins(center.x, center.y, isPush ? 22 : 12, { power: isPush ? 1.15 : 0.9 });
    if (isPush) shakeStage('small');
  }
  if (rescued) {
    fx.ringPulse(center.x, center.y, '#6FE3D2', 1);
  }
  if (fam?.id) flashFamiliar(fam.id);

  if (!result.autoBanked) {
    if (isPush) floatGain('×2', isJackpot ? 'jackpot' : 'coin');
    else floatGain(`+${fmt(result.pot)}`, isJackpot ? 'jackpot' : 'coin');
  }

  // 文案
  let bkind;
  let title;
  let sub;
  let icon;
  if (isPush) {
    if (isJackpot) {
      bkind = 'jackpot';
      icon = 'eye';
      title = '命运之眼 · 翻倍＋大奖！';
      sub = `彩金 ${fmt(result.previousPot)} → ${fmt(result.pot)}（含大奖 ${fmt(result.jackpotWon)}）${auto ? ' · 自动收下中' : ''}`;
    } else {
      bkind = rescued ? 'rescue' : 'push';
      icon = rescued ? 'fox' : isSummon ? fam?.icon || 'cat' : 'coin';
      title = rescued ? '逢凶化吉 · 翻倍成功！' : '翻倍成功！×2';
      sub =
        `彩金 ${fmt(result.previousPot)} → ${fmt(result.pot)}` +
        (isSummon && fam ? ` · ${fam.name} Lv.${fam.after}` : '') +
        (rescued ? ' · 白狐护佑' : '') +
        (auto ? ' · 自动收下中' : '');
    }
  } else if (isJackpot) {
    bkind = 'jackpot';
    icon = 'eye';
    title = '命运之眼！';
    sub = `赢走大奖池与底注共 ${fmt(result.pot)}${auto ? ' · 自动收下中' : ' · 收下，还是再转？'}`;
  } else if (isSummon) {
    bkind = rescued ? 'rescue' : 'summon';
    icon = fam?.icon || 'cat';
    title = rescued ? `逢凶化吉 · ${fam?.name || '召唤兽'}苏醒！` : `${fam?.name || '召唤兽'}苏醒！`;
    sub =
      `彩金 +${fmt(result.pot)} · ${fam?.name || ''} Lv.${fam?.after ?? 0}` +
      (fam?.maxed ? '（已满级，额外彩金）' : '') +
      (auto ? ' · 自动收下中' : ' · 收下，还是再转？');
  } else {
    bkind = rescued ? 'rescue' : 'win';
    icon = rescued ? 'fox' : 'coin';
    title = rescued ? `逢凶化吉 · 金币 ${result.short || ''}！` : `金币 ${result.short || ''}！`;
    sub = `彩金 +${fmt(result.pot)}${auto ? ' · 自动收下中' : ' · 收下，还是再转？'}`;
  }

  // 封顶自动收下 / 自动模式
  if (result.autoBanked && result.bankInfo) {
    roundPushed = false;
    wheel.setMode('normal');
    holdSpin(300);
    const won = applyBankResult(result.bankInfo, { auto: true, autoBanked: true, result });
    renderAll();
    scheduleSave(100);
    if (!won && engine.state.autoSpin) scheduleAutoNext();
    return;
  }

  setBanner(bkind, title, sub, icon);
  renderAll();
  scheduleSave(150);
  if (auto) scheduleAutoBank();
}

// ---------------------------------------------------------------------------
// 收下 / 自动调度 / 胜利
// ---------------------------------------------------------------------------
function applyBankResult(info, { auto = false, autoBanked = false, result = null } = {}) {
  if (!info) return false;
  const center = wheelCenter();
  if (autoBanked && result) {
    const jack = result.kind === 'jackpot';
    setBanner(
      jack ? 'jackpot' : 'push',
      jack ? `大奖落袋 · 自动收下 +${fmt(info.amount)}` : `连翻封顶 · 自动收下 +${fmt(info.amount)}`,
      `累计赢取 ${fmt(info.totalWon)} / 1,000,000`,
      jack ? 'eye' : 'coin'
    );
  } else if (auto) {
    setBanner('win', `自动收下 +${fmt(info.amount)}`, `累计赢取 ${fmt(info.totalWon)} / 1,000,000`, 'coin');
  } else {
    setBanner('win', `收下 ${fmt(info.amount)} 金币`, `累计赢取 ${fmt(info.totalWon)} / 1,000,000`, 'coin');
  }

  sfx('bank');
  fx.burstCoins(center.x, center.y, autoBanked ? 30 : 18, { power: 1.06 });
  fx.ringPulse(center.x, center.y, '#FFE6A9', 1);
  floatGain(`+${fmt(info.amount)}`, info.amount >= 100000 ? 'jackpot' : 'coin');
  if (info.amount >= 5000) shakeStage('small');
  if (info.bailout) showBailout(info.bailout);

  const ms = info.milestones || [];
  for (const m of ms) {
    if (m.at >= GOAL) continue;
    showMilestoneToast(m);
  }
  if (ms.length) sfx('milestone');

  scheduleSave(100);

  if (info.wonNow) {
    triggerVictory(info);
    return true;
  }
  return false;
}

function triggerVictory(info = null) {
  clearAutoTimers();
  if (engine.state.autoSpin) engine.setAuto(false);
  roundPushed = false;
  wheel.setMode('normal');
  const s = engine.state;
  elVictoryTotal.textContent = fmt(s.totalWon);
  elVictoryCoins.textContent = fmt(s.coins);
  elVictoryBiggest.textContent = fmt(s.stats.biggestWin);
  elVictoryStreak.textContent = `${s.stats.bestPushStreak ?? 0} 连翻`;
  elVictorySpins.textContent = fmt(s.stats.spins);
  elVictoryJackpots.textContent = fmt(s.stats.jackpots);
  renderSettingsState();
  // 胜利是最高优先级弹层：若帮助/设置还开着，先收起，避免叠层与焦点竞争
  if (overlayStack.length) closeAllOverlays();
  openOverlay('victory-overlay');
  fx.burstGoal();
  sfx('goal');
  scheduleSave(100);
}

function doBank() {
  if (screen !== 'game' || hasOverlay() || uiAnimating || engine.phase !== 'decision') return;
  if (engine.state.autoSpin) return;
  clearAutoTimers();
  const info = engine.bank();
  if (!info) return;
  holdSpin(320);
  roundPushed = false;
  wheel.setMode('normal');
  elWheelAura.classList.remove('is-spinning', 'is-jackpot');
  const won = applyBankResult(info, { auto: false });
  renderAll();
  scheduleSave(100);
  if (!won) {
    // 收下后若已可继续，玩家可再转；无需自动。
  }
}

function scheduleAutoNext() {
  clearTimeout(autoNextTimer);
  autoNextTimer = null;
  if (screen !== 'game' || !engine.state.autoSpin || engine.phase !== 'idle' || hasOverlay() || document.hidden) return;
  const delay = fastMode ? 40 : 500;
  autoNextTimer = setTimeout(async () => {
    autoNextTimer = null;
    if (screen !== 'game' || !engine.state.autoSpin || engine.phase !== 'idle' || hasOverlay() || document.hidden) return;
    const p = engine.ensurePlayable();
    if (p?.bailout) {
      showBailout(p.bailout);
      scheduleSave(80);
    }
    if (engine.state.coins < engine.state.stake) {
      engine.setAuto(false);
      renderAll();
      scheduleSave(80);
      return;
    }
    if (engine.phase === 'idle') await doSpin();
  }, delay);
}

function scheduleAutoBank() {
  clearTimeout(autoBankTimer);
  autoBankTimer = null;
  if (screen !== 'game' || !engine.state.autoSpin || engine.phase !== 'decision' || hasOverlay() || document.hidden) return;
  const delay = fastMode ? 40 : 700;
  autoBankTimer = setTimeout(() => {
    autoBankTimer = null;
    if (screen !== 'game' || !engine.state.autoSpin || engine.phase !== 'decision' || hasOverlay() || document.hidden) return;
    autoBankNow();
  }, delay);
}

function autoBankNow() {
  if (screen !== 'game' || !engine.state.autoSpin || engine.phase !== 'decision' || hasOverlay()) return;
  const info = engine.bank();
  if (!info) return;
  roundPushed = false;
  wheel.setMode('normal');
  elWheelAura.classList.remove('is-spinning', 'is-jackpot');
  const won = applyBankResult(info, { auto: true });
  renderAll();
  scheduleSave(100);
  if (!won && engine.state.autoSpin) scheduleAutoNext();
}

function resumeAutoIfNeeded() {
  if (screen !== 'game' || !engine.state.autoSpin || hasOverlay() || document.hidden) return;
  if (engine.phase === 'idle') scheduleAutoNext();
  else if (engine.phase === 'decision') scheduleAutoBank();
}

// ---------------------------------------------------------------------------
// 底注 / 自动 / 商店交互
// ---------------------------------------------------------------------------
function chooseStake(value) {
  if (hasOverlay() || screen !== 'game') return;
  if (engine.phase !== 'idle' || engine.state.autoSpin || uiAnimating) return;
  const res = engine.selectStake(value);
  if (!res.ok) {
    sfx('deny');
    if (res.reason === 'locked') showToast('这一档底注还没解锁，先升级贵宾手环。', 'info', 2400);
    else if (res.reason === 'poor') showToast('金币不足，换一档更低的底注吧。', 'info', 2400);
    return;
  }
  sfx('click');
  renderAll();
  scheduleSave(120);
}

function toggleAuto() {
  if (hasOverlay() || screen !== 'game') return;
  const rabbit = engine.state.familiars.rabbit ?? 0;
  if (rabbit < 1) {
    sfx('deny');
    wiggle(elBtnAuto);
    showToast('先转到「发条兔」格把它唤醒，才能解锁自动转盘。', 'info', 3000);
    return;
  }
  const next = !engine.state.autoSpin;
  engine.setAuto(next);
  sfx(next ? 'auto-on' : 'auto-off');
  if (next) {
    if (engine.phase === 'decision') scheduleAutoBank();
    else if (engine.phase === 'idle') scheduleAutoNext();
  } else {
    clearAutoTimers();
  }
  renderAll();
  saveNow(false);
  scheduleSave(120);
}

function handleUpgradeClick(id) {
  if (hasOverlay() || screen !== 'game') return;
  if (engine.phase === 'spinning' || engine.phase === 'bust' || uiAnimating) return;
  const s = engine.state;
  const ref = upgradeRefs[id];
  const centerEl = ref?.root;
  const rect = centerEl?.getBoundingClientRect();
  const pos = rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : wheelCenter();

  if (id === 'vip') {
    const next = nextVip(s);
    if (!next) return;
    if (s.coins < next.cost) {
      denyUpgrade(ref, next.cost - s.coins);
      return;
    }
    const res = engine.buyVip();
    if (!res.ok) {
      sfx('deny');
      return;
    }
    sfx('vip');
    flashUpgrade('vip');
    if (!isReduced()) fx.ringPulse(pos.x, pos.y, '#FFE6A9', 1);
    showToast(`贵宾手环升级 · ${res.name}！解锁底注 ${fmt(res.stake)}。`, 'good', 3000);
    if (res.bailout) showBailout(res.bailout);
    renderAll();
    scheduleSave(100);
    return;
  }

  const def = UPGRADES[id];
  if (!def) return;
  if (upgradeMaxed(id, s)) return;
  const lv = s.upgrades[id] ?? 0;
  const cost = upgradeCost(id, lv);
  if (s.coins < cost) {
    denyUpgrade(ref, cost - s.coins);
    return;
  }
  const res = engine.buyUpgrade(id);
  if (!res.ok) {
    sfx('deny');
    return;
  }
  sfx('buy');
  flashUpgrade(id);
  if (!isReduced()) fx.ringPulse(pos.x, pos.y, '#FFE6A9', 1);
  const effectText = {
    gild: `金币 / 召唤奖励 +${Math.round(res.level * def.perLevel * 100)}%`,
    charm: `逢凶化吉 +${Math.round(res.level * def.perLevel * 100)}%`,
    incense: `招财猫收入 +${Math.round(res.level * def.perLevel * 100)}%`,
  }[id];
  showToast(`${def.name} Lv.${res.level} · ${effectText}`, 'good', 2600);
  if (res.bailout) showBailout(res.bailout);
  renderAll();
  scheduleSave(100);
}

function denyUpgrade(ref, shortfall) {
  sfx('deny');
  if (ref?.root) wiggle(ref.root);
  showToast(`金币不足，还差 ${fmt(shortfall)} 金币。`, 'bad', 2400);
}

// ---------------------------------------------------------------------------
// 弹层管理
// ---------------------------------------------------------------------------
function hasOverlay() {
  return overlayStack.length > 0;
}

function openOverlay(id) {
  const el = overlayEls[id];
  if (!el || overlayStack.includes(id)) return;
  clearAutoTimers();
  prevFocus.set(id, document.activeElement);
  el.hidden = false;
  overlayStack.push(id);
  if (id === 'settings-modal') renderSettingsState();
  requestAnimationFrame(() => {
    const target =
      el.querySelector('[data-autofocus]') ||
      el.querySelector('.modal-close') ||
      el.querySelector('button:not([disabled])');
    try {
      target?.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  });
}

function dismissOverlay(id) {
  if (id === 'confirm-modal') pendingConfirm = null;
  closeOverlay(id);
}

function closeOverlay(id) {
  const el = overlayEls[id];
  if (!el) return;
  el.hidden = true;
  const idx = overlayStack.indexOf(id);
  if (idx >= 0) overlayStack.splice(idx, 1);
  const prev = prevFocus.get(id);
  prevFocus.delete(id);
  if (screen === 'game') {
    holdSpin(300);
    // 让 300ms 防误触锁立刻反映在「转动命运」按钮上（尤其 help/settings/offline/confirm 的关闭路径）
    renderAll();
  }
  if (overlayStack.length === 0) {
    try {
      if (prev && prev.isConnected && !prev.hidden && prev.offsetParent !== null) prev.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
    resumeAutoIfNeeded();
  } else {
    try {
      if (prev && prev.isConnected && !prev.hidden && prev.offsetParent !== null) prev.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function closeAllOverlays() {
  for (const id of [...overlayStack]) {
    const el = overlayEls[id];
    if (el) el.hidden = true;
  }
  overlayStack.length = 0;
  prevFocus.clear();
  pendingConfirm = null;
}

function openConfirmFor(action) {
  if (!action) return;
  pendingConfirm = action;
  const cfg = {
    reset: {
      kicker: 'CLEAR THE TABLE',
      title: '重置存档？',
      desc: '当前金币、累计赢取、召唤兽与升级都会清空，从第一把重新开始。此操作无法撤销。',
      btn: '确认重置',
    },
    newGame: {
      kicker: 'START OVER',
      title: '重新开席？',
      desc: '当前存档会被覆盖，金币、累计赢取、召唤兽与升级都会清空。从第一把重新开始。',
      btn: '确认重开',
    },
    replay: {
      kicker: 'NEW GAME',
      title: '重新开席？',
      desc: '当前百万战绩与存档会被清空，从第一把重新开始。此操作无法撤销。',
      btn: '确认重开',
    },
  }[action];
  if (!cfg) return;
  elConfirmKicker.textContent = cfg.kicker;
  elConfirmTitle.textContent = cfg.title;
  elConfirmDesc.textContent = cfg.desc;
  elBtnConfirmReset.textContent = cfg.btn;
  openOverlay('confirm-modal');
}

function confirmPending() {
  const action = pendingConfirm;
  pendingConfirm = null;
  closeOverlay('confirm-modal');
  if (!action) return;
  sfx('click');
  if (action === 'reset') {
    resetFromSettings();
  } else if (action === 'newGame') {
    resetGameState();
    hasSave = true;
    enterGame({ offline: false, fresh: true });
    sfx('start');
    showToast('午夜嘉年华开席——这一次，命运换你坐庄。', 'good', 3200);
    scheduleSave(100);
  } else if (action === 'replay') {
    replayFromVictory();
  }
}

// ---------------------------------------------------------------------------
// 存档
// ---------------------------------------------------------------------------
function saveNow(warn = true) {
  if (screen !== 'game') return;
  if (engine.phase === 'spinning') return;
  const ok = engine.save();
  if (!ok && warn && !saveWarned) {
    saveWarned = true;
    if (!storage) showToast('浏览器没有开放本地存储，本局进度不会自动保留。', 'bad', 3800);
    else showToast('存档写入失败，进度可能不会保留。', 'bad', 3800);
  }
}

function scheduleSave(delay = 200) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (screen === 'game' && engine.phase === 'spinning') {
      // 轮盘旋转中不落盘（保持上一稳定态），稍后重试
      scheduleSave(fastMode ? 50 : 220);
      return;
    }
    saveNow(true);
  }, delay);
}

// ---------------------------------------------------------------------------
// 设置 / 音效开关
// ---------------------------------------------------------------------------
function toggleSetting(key) {
  if (!['sfx', 'music', 'reduceMotion'].includes(key)) return;
  const next = !engine.state.settings[key];
  engine.setSetting(key, next);
  if (key === 'reduceMotion') applyReducedMotion();
  applyAudioSettings();
  renderSettingsState();
  sfx('click');
  scheduleSave(100);
}

function toggleSound() {
  const next = !engine.state.settings.sound;
  engine.setSetting('sound', next);
  applyAudioSettings();
  renderSettingsState();
  scheduleSave(100);
  if (next) {
    ensureAudio().then(() => sfx('click'));
  }
}

function applyReducedMotion() {
  const osReduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const reduced = Boolean(engine.state.settings.reduceMotion || osReduce);
  document.body.classList.toggle('reduce-motion', reduced);
  wheel.setReducedMotion(reduced);
  fx.setReduced(reduced);
}

// ---------------------------------------------------------------------------
// 键盘
// ---------------------------------------------------------------------------
function isTypingTarget(target) {
  if (!target || !target.tagName) return false;
  const tag = target.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
}

function onKeydown(ev) {
  if (ev.defaultPrevented) return;

  // 弹层焦点圈 + Esc
  if (overlayStack.length > 0) {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      dismissOverlay(overlayStack[overlayStack.length - 1]);
      sfx('click');
      return;
    }
    if (ev.key === 'Tab') {
      const top = overlayEls[overlayStack[overlayStack.length - 1]];
      if (!top) return;
      const focusables = [...top.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
        (el) => el.offsetParent !== null
      );
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
    return;
  }

  if (screen !== 'game' || isTypingTarget(ev.target)) return;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;

  const target = ev.target;
  const tag = target?.tagName?.toLowerCase();
  const isVisibleButton = target && target.closest && target.closest('button, a, [role="button"]') && target.offsetParent !== null;

  if (ev.code === 'Space') {
    if (isVisibleButton && (tag === 'button' || tag === 'a' || target.getAttribute?.('role') === 'button')) return;
    if (engine.state.autoSpin || uiAnimating) return;
    ev.preventDefault();
    if (engine.phase === 'idle') {
      ensureAudio();
      doSpin();
    } else if (engine.phase === 'decision') {
      doBank();
    }
    return;
  }

  if (ev.code === 'KeyP') {
    if (engine.state.autoSpin || uiAnimating) return;
    if (engine.phase === 'decision') {
      ev.preventDefault();
      doPush();
    }
  }
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------
function bindEvents() {
  // 首次手势解锁音频
  const firstGesture = () => {
    ensureAudio();
  };
  window.addEventListener('pointerdown', firstGesture, { once: true, capture: true, passive: true });
  window.addEventListener('keydown', firstGesture, { once: true, capture: true });

  // 标题屏
  elBtnStart.addEventListener('click', () => {
    ensureAudio();
    if (hasSave) {
      openConfirmFor('newGame');
      sfx('click');
    } else {
      startNewGame();
    }
  });
  elBtnContinue.addEventListener('click', () => {
    ensureAudio();
    sfx('click');
    continueGame();
  });
  elBtnRulesTitle.addEventListener('click', () => {
    ensureAudio();
    sfx('click');
    openOverlay('help-modal');
  });

  // 顶栏
  elSound.addEventListener('click', () => {
    ensureAudio();
    toggleSound();
  });
  elBtnHelp.addEventListener('click', () => {
    ensureAudio();
    sfx('click');
    openOverlay('help-modal');
  });
  elBtnSettings.addEventListener('click', () => {
    ensureAudio();
    sfx('click');
    openOverlay('settings-modal');
  });

  // 转盘与操作
  elBtnSpin.addEventListener('click', () => {
    ensureAudio();
    doSpin();
  });
  elBtnBank.addEventListener('click', () => {
    ensureAudio();
    doBank();
  });
  elBtnPush.addEventListener('click', () => {
    ensureAudio();
    doPush();
  });
  elBtnAuto.addEventListener('click', () => {
    ensureAudio();
    toggleAuto();
  });
  elWheelWrap.addEventListener('click', handleWheelClick);

  // 底注
  elStakeRow.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('[data-stake]');
    if (!btn || btn.disabled) return;
    ensureAudio();
    chooseStake(Number(btn.dataset.stake));
  });

  // 升级
  elUpgradeList.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('[data-upgrade]');
    if (!btn || btn.disabled) return;
    ensureAudio();
    handleUpgradeClick(btn.dataset.upgrade);
  });

  // 规则弹层
  elBtnCloseHelp.addEventListener('click', () => {
    sfx('click');
    closeOverlay('help-modal');
  });
  elBtnHelpGo.addEventListener('click', () => {
    sfx('click');
    closeOverlay('help-modal');
  });

  // 设置弹层
  elBtnCloseSettings.addEventListener('click', () => {
    sfx('click');
    closeOverlay('settings-modal');
  });
  elToggleSfx.addEventListener('click', () => {
    ensureAudio();
    toggleSetting('sfx');
  });
  elToggleMusic.addEventListener('click', () => {
    ensureAudio();
    toggleSetting('music');
  });
  elToggleMotion.addEventListener('click', () => toggleSetting('reduceMotion'));
  elBtnResetSave.addEventListener('click', () => {
    sfx('click');
    openConfirmFor('reset');
  });

  // 确认弹层
  elBtnConfirmReset.addEventListener('click', confirmPending);
  elBtnCancelReset.addEventListener('click', () => {
    pendingConfirm = null;
    sfx('click');
    closeOverlay('confirm-modal');
  });

  // 胜利弹层
  elBtnCloseVictory.addEventListener('click', () => {
    sfx('click');
    closeOverlay('victory-overlay');
    renderAll();
    scheduleSave(100);
  });
  elBtnReplayVictory.addEventListener('click', () => {
    sfx('click');
    openConfirmFor('replay');
  });

  // 离线弹层
  elBtnContinueOffline.addEventListener('click', () => {
    sfx('click');
    closeOverlay('offline-modal');
    scheduleSave(80);
  });

  // 点击遮罩关闭
  for (const [id, el] of Object.entries(overlayEls)) {
    el.addEventListener('click', (ev) => {
      if (ev.target === el) {
        dismissOverlay(id);
        sfx('click');
      }
    });
  }

  // 键盘
  document.addEventListener('keydown', onKeydown);

  // 可见性 / 离开页面
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearAutoTimers();
      if (screen === 'game') saveNow(false);
    } else {
      if (screen === 'game') {
        resumeAutoIfNeeded();
      }
    }
  });
  window.addEventListener('pagehide', () => {
    if (screen === 'game') {
      try {
        engine.save();
      } catch {
        /* ignore */
      }
    }
  });
  window.addEventListener('beforeunload', () => {
    if (screen === 'game') {
      try {
        engine.save();
      } catch {
        /* ignore */
      }
    }
  });

  // 系统减少动效偏好变化
  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (mq.addEventListener) mq.addEventListener('change', applyReducedMotion);
    else if (mq.addListener) mq.addListener(applyReducedMotion);
  }
}

// ---------------------------------------------------------------------------
// 主循环
// ---------------------------------------------------------------------------
let lastFrame = performance.now();
function frame(now) {
  const dt = Math.min(0.05, Math.max(0, (now - lastFrame) / 1000));
  lastFrame = now;

  if (screen === 'game') {
    wheel.draw(now);
    const res = engine.tick(dt);
    if (res.gain > 0) {
      updateHeader();
      incomeUiAcc += dt;
      if (incomeUiAcc >= 0.28) {
        incomeUiAcc = 0;
        if (!uiAnimating) {
          renderStakes();
          renderUpgrades();
        }
      }
    }
    saveAcc += dt;
    if (saveAcc >= 5) {
      saveAcc = 0;
      saveNow(false);
    }
  }
  fx.render(now, dt);
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------
// 调试接口
// ---------------------------------------------------------------------------
function makeSnapshot() {
  return {
    ...engine.snapshot,
    screen,
    animating: uiAnimating || wheel.isSpinning,
    hasOverlay: hasOverlay(),
    overlay: overlayStack[overlayStack.length - 1] || null,
    fast: fastMode,
    autoAvailable: (engine.state.familiars.rabbit ?? 0) >= 1,
    autoSpin: engine.state.autoSpin,
    remainingPush: Math.max(0, MAX_PUSH - (engine.state.pushStreak || 0)),
    wheelMode: roundPushed ? 'push' : 'normal',
    saved: hasSave,
  };
}

const debugApi = {
  fast(on = true) {
    fastMode = Boolean(on);
    return fastMode;
  },
  forceNext(input) {
    return engine.debug.forceNext(input);
  },
  clearForced() {
    return engine.debug.clearForced();
  },
  setRescueOverride(mode) {
    return engine.debug.setRescueOverride(mode);
  },
  setCoins(n) {
    const v = engine.debug.setCoins(n);
    renderAll();
    scheduleSave(80);
    return v;
  },
  addCoins(n) {
    const v = engine.debug.addCoins(n);
    renderAll();
    scheduleSave(80);
    return v;
  },
  setTotalWon(n) {
    const v = engine.debug.setTotalWon(n);
    renderAll();
    scheduleSave(80);
    return v;
  },
  setVip(level) {
    const r = engine.debug.setVip(level);
    renderAll();
    scheduleSave(80);
    return r;
  },
  setFamiliars(obj = {}) {
    const r = engine.debug.setFamiliars(obj);
    renderAll();
    scheduleSave(80);
    return r;
  },
  setUpgrades(obj = {}) {
    const r = engine.debug.setUpgrades(obj);
    renderAll();
    scheduleSave(80);
    return r;
  },
  setJackpot(n) {
    const v = engine.debug.setJackpot(n);
    renderAll();
    scheduleSave(80);
    return v;
  },
  setAuto(on) {
    const r = engine.setAuto(on);
    if (on) {
      if (engine.phase === 'decision') scheduleAutoBank();
      else if (engine.phase === 'idle') scheduleAutoNext();
    } else {
      clearAutoTimers();
    }
    renderAll();
    scheduleSave(80);
    return r;
  },
  stopAuto() {
    clearAutoTimers();
    engine.setAuto(false);
    renderAll();
    scheduleSave(80);
    return true;
  },
  reset() {
    const wasGame = screen === 'game';
    resetGameState();
    if (wasGame) {
      hasSave = true;
      renderAll();
      scheduleSave(50);
    } else {
      hasSave = false;
      try {
        storage?.removeItem(SAVE_KEY);
      } catch {
        /* ignore */
      }
      updateTitleActions();
    }
    return makeSnapshot();
  },
  selectStake(value) {
    const res = engine.selectStake(value);
    if (res.ok) {
      renderAll();
      scheduleSave(80);
    }
    return res;
  },
};

const api = {
  version: 1,
  engine,
  get state() {
    return engine.state;
  },
  get phase() {
    return engine.phase;
  },
  get animating() {
    return uiAnimating || wheel.isSpinning;
  },
  get screen() {
    return screen;
  },
  get hasSave() {
    return hasSave;
  },
  get pot() {
    return engine.state.pot;
  },
  getAudioState() {
    try {
      return audio.getAudioState?.() ?? null;
    } catch {
      return null;
    }
  },
  snapshot() {
    return makeSnapshot();
  },
  debug: debugApi,
};
window.__FATE__ = api;

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
/**
 * 自托管字体延迟注入：首屏先用系统回退字体绘制，JS 执行后再请求 3 个 woff2 并 swap。
 * 这样慢网/高延迟下字体请求不会与首屏脚本争抢连接，游戏更快可交互。
 */
function injectFontFaces() {
  if (document.getElementById('fate-font-faces')) return;
  const style = document.createElement('style');
  style.id = 'fate-font-faces';
  style.textContent = `
    @font-face { font-family: 'ZCOOL XiaoWei'; font-style: normal; font-weight: 400; font-display: swap; src: url('${zcoolFontUrl}') format('woff2'); }
    @font-face { font-family: 'Cinzel'; font-style: normal; font-weight: 400 900; font-display: swap; src: url('${cinzelFontUrl}') format('woff2'); }
    @font-face { font-family: 'Noto Sans SC'; font-style: normal; font-weight: 100 900; font-display: swap; src: url('${notoFontUrl}') format('woff2'); }
  `;
  document.head.appendChild(style);
}

function init() {
  injectFontFaces();
  buildRoster();
  buildStakes();
  buildUpgrades();
  buildPips();
  buildHelpWheel();
  bindEvents();

  // 初始界面
  screen = 'title';
  elApp.dataset.screen = 'title';
  elTitle.hidden = false;
  elGame.hidden = true;
  document.body.classList.remove('is-playing');
  updateTitleActions();
  setBanner('idle', '转动命运', '吉格赢彩金 · 凶格失底注', null, { pop: false, live: false });
  renderSettingsState();
  applyReducedMotion();
  preloadArt();

  // 让首屏像素先稳定，再启动渲染循环
  lastFrame = performance.now();
  requestAnimationFrame(frame);
  requestAnimationFrame(() => {
    wheel.resize();
  });
}

init();
