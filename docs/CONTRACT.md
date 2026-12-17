# 工程契约（UI / QA / 队友共用）

## 稳定 DOM 钩子（data-testid）

实现时以下 `data-testid` 必须存在且语义稳定：

- 标题屏：`title-screen`、`btn-start`、`btn-continue`、`btn-rules-title`
  - 无存档：`btn-start` 为主按钮「入席开赌」；`btn-continue` 隐藏。
  - 有存档：`btn-continue` 为主按钮「继续上一局」（并摘要累计/金币/待收彩金/百万达成）；`btn-start` 降为次级「重新开席」，点击先出 `confirm-modal` 确认。
- 主界面：`game-screen`、`topbar`
- 目标 / 资源：`goal-bar`（`role="progressbar"`，`aria-valuenow` = 当前累计，`aria-valuemax="1000000"`）、`total-won`、`coins`、`jackpot-pool`
- 顶栏按钮：`btn-sound`、`btn-help`、`btn-settings`
- 轮盘：`wheel-canvas`、`wheel-pointer`、`phase-label`、`round-status`（`aria-live="polite"`）
- 彩金 / 操作：`pot-value`、`pot-card`、`stake-row`、`stake-<stake>`（如 `stake-10`、`stake-250`）、`btn-spin`、`btn-bank`、`btn-push`、`btn-auto`、`push-pips`、`result-banner`
- 召唤阵：`familiar-cat`、`familiar-lantern`、`familiar-fox`、`familiar-rabbit`；每个内部含 `familiar-level-<id>`、`familiar-effect-<id>`
- 升级：`upgrade-vip`、`upgrade-gild`、`upgrade-charm`、`upgrade-incense`；每个可购买项含 `cost-<id>`（`id` ∈ vip/gild/charm/incense）
- 弹层：`help-modal`、`settings-modal`、`victory-overlay`、`offline-modal`、`confirm-modal`；关闭按钮 `btn-close-help`、`btn-close-settings`、`btn-close-victory`、`btn-replay-victory`（重开）、`btn-confirm-reset`、`btn-cancel-reset`、`btn-continue-offline`
- 设置项：`toggle-sfx`、`toggle-music`、`toggle-motion`、`btn-reset-save`
- 其他：`toast-region`、`stage-jackpot`（<1080 宽度时在轮盘上方显示奖池的紧凑 chip；`jackpot-pool` 仍在商店卡中）、`btn-bailout`（本作采用自动救济，无手动按钮）
- 规则一览内：`rules-wheel-list`

按钮在不可用时用 `disabled` 属性，并在视觉与 `aria-disabled` 上体现。QA 用 Playwright 点击并读取这些节点；不要在重构时改名。

## 调试接口 `window.__FATE__`

游戏初始化完成后挂载，QA / 平衡 / 冒烟脚本依赖：

```js
window.__FATE__ = {
  version: 1,
  engine,                     // GameEngine 实例（见 src/engine.js）
  state,                      // engine.state（实时对象；测试只读）
  snapshot(),                 // 安全快照：{ ...state, phase, animating, spinMode, pot, round, derived }
  get phase(),                // 当前 phase（'idle'|'spinning'|'decision'|'bust'）
  get animating(),            // 轮盘旋转动画是否进行中
  debug: {
    fast(on = true),          // 加速动画/定时（QA 用）：旋转 0.18s，bust 0.1s，自动延迟 40ms；可快速跑多轮
    forceNext(input, opts),   // 强制下一次结果：'coin3' | ['coin3','jackpot'] | [{key:'void1', skipRescue:true}]
                              //   或 {type:'trap'} / {type:'summon'} / {type:'coin'} / {type:'jackpot'}（按类型随机）
    clearForced(),
    setRescueOverride(mode),  // true=凶格必被营救；false=必不营救；null=按概率
    setCoins(n),
    addCoins(n),
    setTotalWon(n),
    setVip(level),            // 直接设置 vipLevel 并同步可选底注
    setFamiliars({cat:2, fox:3, ...}),
    setUpgrades({gild:1, ...}),
    setJackpot(n),
    setAuto(on),
    reset(),                  // 重置存档并回到初始状态
    stopAuto(),               // 停止自动调度
  },
};
```

- `debug.fast(true)` 后仍应通过真实按钮/动画回调完成状态转换；不跳过引擎逻辑。
- 额外便捷接口（QA 可用）：`__FATE__.screen`、`hasSave`、`pot`、`getAudioState()`；`debug.selectStake(value)`；`debug.setVip(level)` 会把底注同步到新解锁的最高可负担档。`btn-replay-victory` 会先打开 `confirm-modal`（`btn-confirm-reset` 确认后才重开）。
- 强制结果为 `{key:'void1', skipRescue:true}` 时，即使有狐/护符也必为凶（用于测爆仓）。
- 若需要测「逢凶化吉」，用 `forceNext({key:'void1'})` + `setRescueOverride(true)` 或把白狐/护符拉高。
- **不要**在正式 UI 暴露 debug 入口；仅挂在 window 上。

## 事件 / 音效接口

`src/audio.js` 由音频负责人实现，签名如下（root 在 main.js 调用）：

```js
export async function unlockAudio(): Promise<boolean> // 首次用户手势时调用，创建/恢复 AudioContext
export function setAudioEnabled(enabled: boolean): void // 总开关（顶栏音效按钮）；false 时静音所有输出，true 恢复
export function setSfxEnabled(enabled: boolean): void
export function setMusicEnabled(enabled: boolean): void
export function startMusic(): void
export function stopMusic(): void
export function playSfx(name: string, opts?: { volume?: number, pitch?: number, rate?: number }): void
export function getAudioState(): { unlocked: boolean, enabled: boolean, sfx: boolean, music: boolean, musicPlaying: boolean, ctxState: string }
```

`name` 清单：`click`, `hover`（可省略）, `spin`, `tick`, `land-coin`, `land-summon`, `land-jackpot`, `land-trap`, `push`, `bank`, `bust`, `summon`, `jackpot`, `buy`, `vip`, `deny`, `milestone`, `goal`, `bailout`, `auto-on`, `auto-off`, `start`。
失败时**必须静默吞掉**，绝不抛异常。未 `unlockAudio()` 前不得创建/播放任何音频。

## 美术资源命名（`public/art/`）

见 `docs/ART_BRIEF.md`。root 的 `src/art.js` 会按以下路径加载：

- 轮盘/图标：`icon-coin.svg`, `icon-cat.svg`, `icon-lantern.svg`, `icon-fox.svg`, `icon-rabbit.svg`, `icon-eye.svg`, `icon-skull.svg`, `icon-void.svg`
- 升级：`icon-vip.svg`, `icon-gild.svg`, `icon-charm.svg`, `icon-incense.svg`
- 品牌：`crest.svg`（主纹章/轮盘中心）、`favicon.svg`、`ornament-corner.svg`
- 若某个文件缺失，UI 必须优雅回退（不空白、不报错）。

## 运行 / 测试

```bash
cd /root/wyc/games/fate-wheel
dev npm run dev -- --port 5173          # 或 dev npm run dev (Vite 默认 5173)
node tools/smoke.mjs http://127.0.0.1:5173/
env -u PORT npm run build
```

- 不要裸跑 `npm run dev`（PORT=3080 会被抢占）；用 `dev` 包装器。
- 不要修改 `node_modules`、锁文件以外的构建配置；vite base 为 `./`，所有资源相对路径，GitHub Pages 子路径可玩。
