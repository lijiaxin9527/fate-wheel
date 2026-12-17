# 音频设计说明 · 命运轮盘：百万召唤

> 暗夜嘉年华 · 第 13 号摊位。音乐盒在转盘后面走调，低音拨弦像旧地毯上的脚步。
>
> 本文档说明 `src/audio.js` 的实现：接口与状态机、信号链与增益结构、22 个音效的合成配方、
> 40 秒无缝循环的 D 小调圆舞曲、自测方法与实测数据、已知限制与调参入口。
> 接口契约见 [`AUDIO_CONTRACT.md`](./AUDIO_CONTRACT.md)，视觉/氛围参见 [`DESIGN.md`](./DESIGN.md)。

---

## 0. 速览

| 项目 | 结论 |
|---|---|
| 实现 | `src/audio.js`：纯 WebAudio 合成，零外部音频文件、零 npm 依赖、无 `<audio>` 元素 |
| 契约 | 8 个导出函数与签名完全一致；**未解锁前不创建 AudioContext、不建节点、不发声**；任何路径都不向调用方抛错 |
| 音效 | 22 个命名 SFX（含可选 `hover`），全部有独立配方；另有未知名称/非法参数的静默兜底 |
| 音乐 | D 小调 · 3/4 拍 · 90 BPM · 20 小节 = **40.000 s** 无缝循环；音乐盒主旋律 + 大提琴拨弦低音 + 毛毡「恰-恰」和弦 + 弦乐 pad + 软底鼓/木块/沙锤 + 颤音琴/钟声/反向镲 |
| 输出链 | 各声部 → 总线 → `masterGain 0.45` → 限幅压缩（DynamicsCompressor）→ 软削波（WaveShaper）→ destination |
| 实测响度 | 音乐整圈：**RMS −23.38 dBFS / 峰值 0.345（−9.24 dBFS）/ crest 14.1 dB**；SFX 单发峰值 **0.046–0.480**（`goal` 最大 0.480）；最坏叠播压力峰值 **0.813**（完整模式；quick 另测最高 0.841，均 < 0.9），无削波 |
| 自测 | `tools/audio-test.html`（手动试听台）+ `tools/audio-test.mjs`（无头 Chromium + Playwright，自带静态服务器、不依赖 Vite） |
| 主要限制 | 无法人工听测（见 §9）；LUFS 未直接测量，用整圈 RMS 近似；Chromium 的 DynamicsCompressor 自动 makeup 与自动化时序差异见 §6/§9 |

**给 `main.js` 的接入要点**

```js
import {
  unlockAudio, setAudioEnabled, setSfxEnabled, setMusicEnabled,
  startMusic, stopMusic, playSfx, getAudioState,
} from './audio.js';

// 1) 第一次用户手势（「入席开赌」/「继续」）里 await unlockAudio()；
//    返回 true 表示 AudioContext 已在 running。可重复调用。
// 2) 解锁成功后再 startMusic()（或更早调用也可以：会记下意图，解锁后自动开始）。
// 3) playSfx(name, { volume?, pitch?, rate? }) 在未解锁/关闭时静默返回，可放心调用。
// 4) 顶栏音效按钮 → setAudioEnabled(on)；设置里的音效/音乐 → setSfxEnabled / setMusicEnabled。
```

- `startMusic()` / `stopMusic()` 幂等；`setMusicEnabled` / `setAudioEnabled` 恢复时会按当前意图续播（从循环头开始）。
- 音乐在 `startMusic` 被调用且 `unlocked && enabled && music && !hidden` 时播放；`getAudioState()` 同步反映。
- `tick` 建议 `rate ∈ [0.8, 1.25]`（或 `pitch` 调半音），每秒 ≤ 14 次非常安全；见 §4.3。

---

## 1. 文件与职责

| 文件 | 职责 |
|---|---|
| `src/audio.js` | 全部实现（约 2,240 行，含中文注释）：状态机、节点图、合成基元、22 个 SFX、音乐编配与调度、契约接口、仅测试用的调试探针 |
| `tools/audio-test.html` | 手动试听台：解锁、逐个音效、连发压力按钮、音乐启停、三个开关、实时 `getAudioState()`、电平表、日志、事件/节点探针 |
| `tools/audio-test.mjs` | 无头自测（Playwright + Chromium）：Node 降级、未解锁静默、22 SFX、压力连发、状态机、静音、挂起恢复、电平表、整圈音乐、真实点击手势、无 AudioContext 降级 |
| `docs/AUDIO.md` | 本文件 |

未改动 `src/main.js`、UI、`src/config.js`、`src/rules.js`、`index.html` 或任何其它文件。

### 1.1 测试探针（仅测试，不属契约）

模块加载前若 `globalThis.__FATE_AUDIO_DEBUG__ = true`，则：
- 主输出末端串入一只 `AnalyserNode`（fftSize 4096，位于软削波之后、destination 之前），供测试采样电平；
- 挂载 `globalThis.__fateAudioDebug`：`getContext/getGraph/getAnalyser/getEvents/getEventSummary/getTransport/getSfxActive/getMasterGain/getMusicBusGain/getSfxBusGain/getContextTime` 以及 `constants`（BPM、小节数、循环长度、限幅/压缩参数、trim 表、master 电平）。
- **正常游戏加载不设此标志**：不创建 Analyser、不挂调试对象，音频链完全一致（仅少一个透明分析节点）。
- 契约接口不依赖探针；`makeupGain` 等内部参数不暴露给游戏。

---

## 2. 接口与状态机

### 2.1 导出（与契约逐字一致）

```js
export async function unlockAudio(): Promise<boolean>
export function setAudioEnabled(enabled: boolean): void
export function setSfxEnabled(enabled: boolean): void
export function setMusicEnabled(enabled: boolean): void
export function startMusic(): void
export function stopMusic(): void
export function playSfx(name: string, opts?: { volume?: number, pitch?: number, rate?: number }): void
export function getAudioState(): { unlocked: boolean, enabled: boolean, sfx: boolean, music: boolean, musicPlaying: boolean, ctxState: string }
```

没有默认导出，没有额外契约内导出。未知 `name`、非对象 `opts`、`NaN`/越界参数、未解锁、已关闭、内部合成异常——全部静默吞掉，`playSfx` 恒返回 `undefined`。

### 2.2 `getAudioState()` 语义

| 字段 | 含义 |
|---|---|
| `unlocked` | `AudioContext` 已创建且当前处于 `running`（被系统挂起时为 `false`，见 §2.3） |
| `enabled` / `sfx` / `music` | 三个开关的**目标状态**（`setAudioEnabled` / `setSfxEnabled` / `setMusicEnabled` 写入；不是“此刻是否在响”） |
| `musicPlaying` | 音乐传送带**此刻实际在跑**：`unlocked && enabled && music && startMusic 已请求且未 stopMusic && 页面可见` |
| `ctxState` | `'uninitialized'`（尚未 unlock、浏览器支持 WebAudio）/ `'running'` / `'suspended'` / `'closed'` / `'unavailable'`（没有 `AudioContext` 或初始化失败） |

说明：`ctxState = 'uninitialized'` 是契约未规定的补充值（契约只强制无 WebAudio 时为 `'unavailable'`）；游戏 UI 若展示状态请按字符串处理即可。`musicPlaying` 在总开关关闭、音乐关闭、页面后台、挂起、`stopMusic` 后均为 `false`。

### 2.3 状态转换

| 操作 | 行为 |
|---|---|
| 未解锁时调用 `playSfx` / `startMusic` / 开关 | 不创建 `AudioContext`、不建节点、不发声；`startMusic` 只记下“想播放”的意图（`musicWanted=true`），其余仅更新开关。 |
| `unlockAudio()`（首次） | 创建 `AudioContext({latencyHint:'interactive'})`（失败回退无参构造）→ 建图 → `resume()`（带 400 ms 防挂起保险）→ master 淡入 0.45；若此前 `startMusic` 过且开关允许则开始音乐。返回 `ctx.state === 'running'`。重复调用幂等。 |
| `unlockAudio()` 在无 WebAudio 环境 | 立即返回 `false`；`ctxState='unavailable'`；不抛错。 |
| `startMusic()` | `musicWanted=true`；满足 `unlocked && enabled && music && !hidden` 时启动传送带（约 0.22 s 后从循环头开始），否则等待条件满足。幂等。 |
| `stopMusic()` | `musicWanted=false`；音乐淡出约 0.2 s、0.24 s 后停止已排声部；`musicPlaying=false`；再次 `startMusic()` 从循环头开始。 |
| `setMusicEnabled(false)` | 停止传送带（保留 `musicWanted`）；重新开启且此前请求过音乐时，自动从循环头续播。 |
| `setAudioEnabled(false)` | master 淡出到 0（约 80 ms 斜坡）；停止音乐传送带；`playSfx` 被阻止；保留 `sfx/music/musicWanted`。重新开启时 master 恢复 0.45，并按当前意图恢复音乐。 |
| `setSfxEnabled(false)` | 立刻切断音效干声（`sfxBus`）与音效混响闸门（`sfxWetIn` / `sfxVerbReturn`），包含进行中的长音效与其混响尾音；`playSfx` 被阻止；**音乐与主输出不受影响**。重新开启立刻恢复。 |
| 页面切后台 | `hidden=true`：音乐淡出并停传送带；`playSfx` 被阻止（后台自动转盘不吵）；`musicPlaying=false`。回前台：重新按意图从循环头开始，**不会积压音符**。 |
| `AudioContext` 被系统挂起（如来电/省电） | `onstatechange` → 停传送带、`musicPlaying=false`、`unlocked=false`、`ctxState='suspended'`。用户在页面手势/下一次 `unlockAudio()` 时 `resume()`，恢复后自动续播音乐。 |

实现细节：`unlocked` 是动态读 `ctx.state === 'running'`，不缓存；`ctx.onstatechange`、`visibilitychange` 与首次解锁后挂载的 `pointerdown/keydown/touchstart`（只 `resume` 已存在的 ctx，**绝不**在 unlock 前创建 context）共同维持状态一致。

### 2.4 `playSfx` 选项

| 选项 | 范围（钳制） | 语义 |
|---|---|---|
| `volume` | 0–1（内部允许到 1.5；设计者 `trim` 另行缩放） | 线性相对音量；`0` 直接跳过。 |
| `pitch` | −24…+24 半音 | 仅移调：所有振荡器频率 × `2^(pitch/12)`，包络时长不变。 |
| `rate` | 0.25…4 | “磁带速率”：**同时**改变音高与时长（频率 × rate、时间 ÷ rate）；与 `pitch` 相乘。 |

设计者可用 `SFX_TRIM` 表（§4.1）统一校准每个音效的最终响度；`opts.volume` 仍在其上线性缩放。
`summon` 可按等级传 `pitch`（每级 +1~2 半音即可）；`tick` 可传 `rate` 或 `pitch`。

---

## 3. 架构与信号链

### 3.1 解锁后节点图

```
                        ┌──────────────────────────── 音乐（music） ────────────────────────────┐
 八音盒旋律 ─┐          │                                                                          │
 颤音琴/钟声 ─┼─ echoIn(0.9) → Delay(0.333s) → LP(2300Hz) → fb(0.27) ↺                                  │
 段落 Sparkle ┘                                    └→ echoWet(0.24) ┐                                 │
 主旋律/颤音琴/Sparkle ─────────────────────────────────────────────┼→ musicBus (fade)                │
 低音/和弦/Pad/鼓组/沙锤/木块/反向镲 ─────────────────────────────────┘        │                        │
                                                                          ▼                        │
                                                    musicComp (thr -24dB, knee 8, ratio 4:1,        │
                                                              atk 6ms, rel 280ms)                   │
                                                                          ▼                        │
                                                    musicPost (×1.0) ──→ master                     │
                                                          │                                        │
                                                          └→ musicWet(0.30) → reverb ─┐            │
                                                                                     ▼            │
                                                                                reverbReturn(0.85) │
                                                                                     │            │
                                                                                     ▼            │
 每个 SFX → out(1.0) ─┬→ sfxBus (1.0) ─────────────────────────────────────────────┐             │
                      │                                                           ▼             ▼
                      └→ wetGain(def.wet) → sfxWetIn(1.0) → sfxVerb → sfxVerbReturn(0.80) → master
                                                                                                  │
 masterGain (0.45) ←──────────────────────────────────────────────────────────────────────────────┘
        │
        ▼
   limiter (DynamicsCompressor: thr -6dB, knee 6, ratio 12:1, atk 3ms, rel 180ms)
        │
        ▼
   softClip (WaveShaper: |x|≤0.55 线性；之上 0.55+0.36·tanh((|x|-0.55)/0.36)，上限≈0.855；oversample 2×)
        │
        ▼
   [DEBUG 时串入 AnalyserNode] → destination
```

- **两条独立混响**：音乐与音效各用一只 `ConvolverNode`，共享同一份程序生成的 1.8 s 立体声脉冲响应。这样 `setSfxEnabled(false)` 能连同音效混响尾音一起切掉，而音乐混响继续；`setAudioEnabled(false)` 由 master 统一全静音。
- **回声（Echo）只给音乐盒/颤音琴/段落钟声**：0.333 s（八分音符）延迟、反馈 0.27、低通 2300 Hz、湿比 0.24；循环回绕时延迟线自然带过上一圈尾音，接缝更顺。
- **混响 IR**：1.8 s 立体声；白噪 × 指数衰减 `(1-t)^2.6` × 12 ms 预延迟 × 一阶低通（系数 0.32，约 2 kHz 滚降）。无外部 IR 文件。
- **SAFETY**：最终 `softClip` 的数学上限 ≈ 0.855，因此**任何输入组合都不可能数字削波**；限幅器负责把瞬态收在约 0.82 以下并让整体更饱满。

### 3.2 关键 WebAudio 实测发现（影响增益设计）

1. **`DynamicsCompressorNode` 在本机 Chromium 156 上有自动 makeup gain**（Web Audio API 1.1 的 `makeupGain: "automatic"` 行为）：
   - master 限幅器（thr −6 / ratio 12 / knee 6）在阈值以下实测增益 **+2.14 dB（×1.278）**；
   - 音乐压缩器（thr −24 / ratio 4 / knee 8）的小信号自动 makeup 实测 **+9.21 dB**。
   - 因此 **master 0.45 的实际小信号增益 ≈ 0.575**；音乐压缩器把 RMS 整体抬高约 +5~6 dB（扣除约 −3~−4 dB 的压缩衰减）。
   - 这一行为是规范化的；不支持自动 makeup 的旧浏览器会让音乐更轻约 9 dB、其余约 2 dB，但**不会更响或削波**，属安全降级。详见 §9。
2. **限幅器传递曲线（实测，master 0.45 → 限幅 → 软削波 → 输出）**：

   | 限幅器输入（post-master） | 输出峰值 | 等效增益 |
   |---:|---:|---:|
   | 0.045 | 0.058 | 1.28 |
   | 0.225 | 0.288 | 1.28 |
   | 0.450 | 0.575 | 1.28 |
   | 0.585 | 0.715 | 1.22 |
   | 0.720 | 0.771 | 1.07 |
   | 0.900 | 0.798 | 0.89 |
   | 1.350 | 0.817 | 0.61 |

   即：日常电平线性 ×1.28；超过约 0.35 后开始压缩；极端输入上限约 0.82；软削波再兜底。
3. **AudioParam 自动化时序**：在高负载/长序列之后，Chromium 偶发让某只增益节点的 `linearRamp`/`setTargetAtTime` 自动化“卡住”（读回与声音都停在旧值）；直接 `.value = target` 始终生效。应对：
   - 所有总线淡变 `rampParam` 加**看门狗**：若 `sec + 120 ms` 后读数仍偏离目标 > 0.03，直接 `cancelScheduledValues(0); value = target`；
   - SFX 开关的三只闸门（`sfxBus` / `sfxWetIn` / `sfxVerbReturn`）直接赋值，保证 `setSfxEnabled` 在任何历史下都立即生效（音效很短，阶跃可忽略）。
   - 该现象由 `tools/audio-test.mjs` 快速 off/on 与 AudioParam 对照实验捕捉；详见 §9。

### 3.3 为什么这样分配增益

- **master 0.45**：契约建议 0.35–0.5；实测叠加限幅器 +2.14 dB 后有效小信号增益 ≈ 0.575，为最大值留出余量。
- **SFX 走 `sfxBus 1.0`**：单发峰值直接由合成器配方 × `SFX_TRIM` 决定（§4），方便逐个调音；全局上限 36 个并发声部。
- **音乐走压缩 + 低总线**：原始混音（干声）RMS ≈ −29 dBFS（master 之后）但强拍峰值约 −8.9 dBFS（crest ≈ 20 dB）。压缩器压掉约 3–4 dB 强拍、自动 makeup 把 RMS 抬到 **−23.38 dBFS**，最终 **峰值 0.345 / crest 14.1 dB**，与 SFX 的 0.20–0.48 峰值形成清晰层次。
- **混响发送后置**：音效湿声与音乐湿声均不经过对方总线；音乐湿声 post-makeup（0.30 × 0.85 ≈ 0.26 干湿比）；音效湿声按音效类型 0.03–0.50。

---

## 4. 音效（SFX）

### 4.1 统一机制

- 每个音效在 `SFX_DEFS` 中是一个 `build(t, out, o)` 合成函数（`o = { vol, pitch, rate, pf, fm, tm }`；`fm` 频率缩放 = 半音 × 速率；`tm` 时间缩放 = 1/速率）。全部使用模块内的合成基元（§4.2）。
- **响度**：`SFX_TRIM[name]` × `opts.volume`（默认 1）作为该音效内部增益系数；各配方按目标层次设计（见 §4.4 实测表）。
- **并发保护**：同名上限 `def.max`（tick 6、click 5、hover 2，其余 2–3，goal 1）；全局上限 36；超限的新触发**安全丢弃**。叠加时按活跃数做 6–12 ms 微错开（tick/click/hover），避免完全同相叠加。
- **声部预算与节点回收分离**：活跃计数按“实际发声时长”释放（`dur + 0.12 s`），节点/发送增益在 `dur + 0.7 s` 后断开；每个声源 `onended` 自动断开节点链，另有兜底定时器。
- **`hover`** 额外有 28 ms 最小间隔，适合鼠标移过按钮时轻触。
- **无爆音**：所有包络起点 0.0001 起、指数/线性收尾；`tick` 带 ±0.65 半音随机与随机声像避免机械重复；`click` ±0.5 半音；`start/land-*/jackpot/goal` 等带混响。

### 4.2 合成基元

| 基元 | 做法 |
|---|---|
| `ping` | 单振荡器 + ADSR 式包络（0→attack→hold→指数衰减）；可选滑音（`glideTo`）、低通/高通、声像、detune。所有振荡器带自动停止/断开。 |
| `noiseHit` | 共享 2 s 白噪缓冲（循环 + 随机偏移）→ 带通/低通/高通（可扫频）→ 包络 → pan。用于气声、沙锤、玻璃裂、亮片、反向镲、木块噪声。 |
| `bell` | 暖金铃：5 个正弦分音（1 : 2 : 3 : 4.2 : 5.4，越高衰减越快）+ 极短高通“槌击”噪声；常用于 `start/land-coin/land-summon/land-jackpot/bank/summon/jackpot/milestone/goal`。 |
| `harp` | 竖琴/拨弦：三角波 + 基频正弦 + 2×/3× 泛音 + 轻拨片噪声；用于 `land-summon`、`vip`。 |
| `coin` | 金币碰撞：4 个非谐金属分音（1 : 1.47 : 1.94 : 2.62）+ 带通噪声起音。 |
| `brass` | 铜管/号角：两把失谐锯齿（±5 音分）+ 三角波 → 低通（起音扫开）→ 包络；可带 5 Hz 颤音；用于 `land-jackpot/jackpot/bust/bailout/goal`。 |
| `thump` / `kickDrum` | 低频冲击：正弦下滑 + 低通噪声。 |
| `woodblock` / `shaker` | 木块：短正弦 + 1.92× 泛音 + 带通噪声；沙锤：带通/高通噪声。 |

### 4.3 逐音效配方与实测（完整模式，`master=0.45`，输出端 `AnalyserNode` 实测峰值）

| 音效 | 触发 / 听感 | 主要合成 | 基准时长 | wet | 并发 | trim | 实测峰值 |
|---|---|---|---|---:|---:|---:|---:|
| `start` | 入席/继续：温暖金铃 + 布帘拉开 | 左右两股带通气声（320→1700 Hz / 1300→3600 Hz）；金铃 A4-D5-A5-D6 轻琶音（A5 为主铃）；D3 低音托底 | 2.1 s | 0.36 | 2 | 1.7 | **0.257** (−11.8 dBFS) |
| `click` | 普通按钮 / 筹码选择 | 560 Hz 正弦 + 2× 三角 + 4.2× 正弦 + 2.9 kHz 带通噪声；±0.5 半音抖动 | 0.24 s | 0.07 | 5 | 1.2 | **0.131** (−17.7 dBFS) |
| `deny` | 金币不足 / 不可购买 | 118→82 Hz 下滑正弦 + 低通噪声 + G2→F2 闷三角两音 | 0.55 s | 0.12 | 3 | 1.1 | **0.226** (−12.9 dBFS) |
| `spin` | 开始转动：加速气流/呼哨 | 左右带通扫频（300→2100 / 480→2700 Hz）+ 290→760 Hz 呼哨 + 78 Hz 轮盘低鸣 + 5 个加速小棘轮 | 0.95 s | 0.20 | 2 | 1.3 | **0.209** (−13.6 dBFS) |
| `tick` | 轮盘逐格「嗒」 | 1180 Hz 正弦（±0.65 半音、随机声像）+ 2.02× 三角 + 3.1× 正弦 + 3.1 kHz 带通噪声；详见下方 | 0.12 s | 0.05 | 6 | 1.15 | **0.090** (−21.0 dBFS) |
| `land-coin` | 落金币格 | 150→92 Hz 软垫 + 3 枚金币（2620/3180/2360 Hz）+ D6/A6 小铃 + 高频亮片 | 0.95 s | 0.25 | 3 | 1.6 | **0.203** (−13.8 dBFS) |
| `land-summon` | 落召唤格 | 竖琴 D5-F5-A5-D6-F6 上行；卡片弹出（带通扫频 + 190→100 Hz 轻 thump）；A5/D6 铃；D3/A3 底垫 | 1.65 s | 0.40 | 2 | 1.7 | **0.246** (−12.2 dBFS) |
| `land-jackpot` | 落命运之眼 | 72→42 Hz 低频冲击；小号 A4-D5-F5-A5-D6 动机；钟琴 8 音琶音（D5…A6）；4 枚金币雨；带通亮片；D6/A6 尾铃 | 2.1 s | 0.46 | 2 | 1.15 | **0.428** (−7.4 dBFS) |
| `land-trap` | 落凶格 | 3 簇玻璃裂（4.3–5.6 kHz 高 Q 带通）；E4→Bb3 三全音下滑（三角+锯齿低通）；闷鼓；A2+Bb2 小二度低音余味 | 1.35 s | 0.28 | 2 | 1.35 | **0.249** (−12.1 dBFS) |
| `push` | 押上再转：筹码滑动 + 心跳 | 750→2300 Hz 滑动气声；4 个筹码轻碰；两次心跳（74→44 / 68→42 Hz）；D3→A3 / A3→E4 上扬弦音；0.64 s 落点鼓 | 1.2 s | 0.22 | 2 | 1.25 | **0.297** (−10.5 dBFS) |
| `bank` | 收下彩金 | 132→68 Hz 钱袋落袋 + 收银机 D6/A6「叮」+ 两波 8 枚金币串 + A5/D6 尾铃 | 1.85 s | 0.28 | 3 | 1.65 | **0.281** (−11.0 dBFS) |
| `bust` | 爆仓 | 82→38 Hz 重击 + 低通噪声 + 3.2 kHz 轻裂；铜管 D4-C4-Bb3-A3 下行（低八度三角叠底）；60→40 Hz 落地 | 1.3 s | 0.24 | 2 | 1.15 | **0.414** (−7.7 dBFS) |
| `summon` | 召唤兽升级/唤醒 | 空灵铃 D5-A5-D6-F6-A6 上行；D3/A3 底光；三簇烟花噼啪（4.6–6.2 kHz 带通/高通）+ 带通亮片；D6 尾铃 | 2.0 s | 0.44 | 3 | 1.7 | **0.242** (−12.3 dBFS) |
| `jackpot` | 赢走大奖池（2 s 内） | 两记低频冲击（0 / 0.44 s）；D 大调号角两段（D4-A4-D5-F#5-A5-D6 + A5 和声）；D5-F#5-A5 和弦托底；14 音五声音符雨；D6/F#6/A6 大琶音；6 枚金币；亮片；D6/A6 终止长音 | 2.15 s | 0.50 | 2 | 1.2 | **0.437** (−7.2 dBFS) |
| `buy` | 购买普通升级 | 两枚金币（2740/3180 Hz）；128→58 Hz 盖章「咚」+ 820 Hz 带通拍印 + 低通噪声；A5 轻亮音 | 0.9 s | 0.16 | 3 | 1.25 | **0.272** (−11.3 dBFS) |
| `vip` | 贵金属手环 | 两次金属扣合（1830 Hz × 1/1.41/2.09/2.83/3.7 非谐分音 + 4.8 kHz 噪声 + 155→105 Hz 扣合）；D5-F5-A5-D6-F6 竖琴+铃上行；A5/D6 尾铃 | 2.15 s | 0.42 | 2 | 1.65 | **0.243** (−12.3 dBFS) |
| `milestone` | 里程碑 | 三音上行金铃 D5-F5-A5（+ D6 轻点，0.18 s 间隔）；D3/A3 托底；高频亮片 | 2.05 s | 0.46 | 2 | 1.55 | **0.295** (−10.6 dBFS) |
| `goal` | 百万达成（约 3 s） | 三记低音大鼓（0 / 0.95 / 1.82 s）；D 大调胜利号角 A4-D5-F#5-A5 / D5-F#5-A5-D6；D5-F#5-A5-D6 长和声；22 个铃鼓/沙锤；8 音钟琴 + 20 音音符雨；8 枚金币；两段亮片；D6/A6/D5 长尾金铃 | 3.45 s | 0.52 | 1 | 1.1 | **0.480** (−6.4 dBFS) |
| `bailout` | 领取救济金 | 俏皮铜管 F4→A4（带 5 Hz 颤音）+ 低八度三角；三枚金币；A5 轻铃 | 1.2 s | 0.22 | 2 | 1.6 | **0.223** (−13.1 dBFS) |
| `auto-on` | 自动转盘开：发条上弦 | 7 个加速棘轮齿（1250→1700 Hz + 3.2 kHz 噪声）；G3→D4 弹簧升调；到位轻响 + A5 铃 | 0.95 s | 0.10 | 2 | 1.5 | **0.087** (−21.2 dBFS) |
| `auto-off` | 自动转盘关：发条松开 | 5 个下行齿（1710→1040 Hz）；2400→850 Hz 泄气带通；112→68 Hz 落底 | 0.55 s | 0.10 | 2 | 1.1 | **0.130** (−17.7 dBFS) |
| `hover` | 悬浮轻触（可选） | 3 kHz 高通短噪声 + 1.05 kHz 正弦轻点；±1.5 半音抖动；最小间隔 28 ms | 0.12 s | 0.03 | 2 | 1.5 | **0.046** (−26.7 dBFS) |

> 峰值随每次运行 ±0.01–0.02 浮动（随机 detune/声像/相位）；实测来自完整模式整轮自测。`master` 参数为 0.45，限幅器自动 makeup 使其等效小信号增益 ≈ 0.575（§3.2）。

**`tick` 特别说明（供 `main.js` 调速率）**

- `playSfx('tick', { rate: 0.8..1.25 })` 或 `{ pitch: -2..+3 }` 均可；`rate` 会同时改变音高与时长（更快更尖），`pitch` 只变音高。
- 触发间隔 70 ms（≈14 次/秒）时，每声部占用约 0.24 s → 约 3–4 个并发，远低于上限 6，**不会丢音**；同刻再叠 12 ms 微错开，避免相位叠加变响。
- 实测 240 次 / 1.3 s 极限连打：峰值 **0.244**（−12.2 dBFS），并发 ≤ 6；单发 0.090。
- 建议：`rate = clamp(0.82 + 0.35 * speed, 0.8, 1.3)` 之类随转速微调即可；不要低于 0.5（会变成长音）或高于 2（会过尖）。
- 当前 `main.js` 调用为 `playSfx('tick', { volume: 0.42 + 0.32 * strength })`（仅音量、旋律感由内置 ±0.65 半音随机提供），已实测正常；若想让转速变化更“听得出来”，可再加 `rate: 0.85 + 0.3 * strength`（可选，不影响现有行为）。

---

## 5. 背景音乐：暗夜嘉年华圆舞曲

### 5.1 概况

| 项 | 值 |
|---|---|
| 调性 / 拍号 / 速度 | D 小调 · 3/4 · **90 BPM**（一拍 0.6667 s，一小节 2.0 s） |
| 长度 | **20 小节 = 40.000 s**（305 个调度事件；首事件 0.0 s，末事件 39.667 s，尾音自然延伸过回环点） |
| 结构 | A 段（1–8）→ B 段（9–16）→ C 段回归/转身（17–20）→ 回第 1 小节 |
| 音量 | master 后整圈实测 **RMS −23.38 dBFS / 峰值 0.345 / crest 14.1 dB**；约 −24…−22 LUFS 的“低音量背景乐”体感 |
| 循环 | 事件按相对 `loopStart` 排程，`loopStart += 40.000 s`；回环点无静音、无爆音（见 §8） |
| 编配 | 八音盒主旋律 + 大提琴拨弦低音 + 毛毡/手风琴感和弦「恰-恰」+ 弦乐 pad + 软底鼓 + 木块 + 沙锤 + 颤音琴/钟声 + 反向镲 + 段落 Sparkle |

### 5.2 和声进行

```
A 段（1–8 小节）    | Dm | Dm | Gm | A7 | Dm | Bb | Gm→A7 | A7 |
B 段（9–16 小节）   | F  | C  | Dm | Bb | Gm | A7 | Dm    | A7 |
C 段（17–20 小节）  | Dm | Bb | Gm | A7 |  → 回到第 1 小节 Dm
```

- 主调 D 自然小调（D E F G A Bb C），A7 使用和声小调导音 C#（A-C#-E-G），带来旧嘉年华的“微醺/秘仪”张力；B 段转入关系大调 F，再经 C、Dm、Bb、Gm 回到 A7，形成明暗起伏；C 段再现 A 段开头动机，停在 A7 属和弦上把张力带回循环头。
- 第 7 小节前两拍 Gm、第三拍切到 A7（低音 G2→A2、和弦与 Pad 同步切换），是全曲唯一的小节内转和弦，作为 A 段末尾的推进。
- Pad 与和弦排列做了就近声部连接（如 Dm `D4 F4 A4` → Gm `D4 G4 Bb4` → A7 `C#4 E4 G4 A4`），减少跳进与浑浊。

### 5.3 旋律与装饰

- 主旋律 95 音（+4 个装饰音）全部为八音盒音色，围绕和弦音写作，非和弦音只作级进经过（如 E 经过音、G 的 7 音、Bb 上的 A/G 挂留色彩）；完整音表在 `src/audio.js` 的 `MELODY` 数组中（`[小节, 拍, MIDI, 书写时值(拍), 力度]`）。
- 动机示例：
  - A 段开头（第 1–2 小节）：`A4 – D5 F5 | E5 D5`，`F5 – E5 D5 | C5 D5`（上行到 F5 再回落，怀旧而不过分甜）；
  - B 段（第 9–12 小节）：`A5 – G5 F5 – A5`，`G5 – E5 G5 – C6`，`A5 – F5 A5 – D6`，进入高音区后逐步下行；
  - C 段（第 17–20 小节）回到 `A4 – D5 F5 E5 D5` 的起始动机，末小节 `A4 C#5 E5 G5 E5 C#5` 属和弦分解，引回开头。
- **装饰音**：第 5 小节 D5 前 C#5、第 9 小节 A5 前 G5、第 13 小节 G5 前 A5、第 17 小节 D5 前 C#5（提前 75 ms、弱力度、短衰减）。
- **轻微走音/摇摆**：每个八音盒音随机 detune ±4.5 音分、声像 ±0.24、随机力度微差；小节内和弦/木块有 ±4 ms 的人性化偏移；不做整体 swing（保持圆舞曲的端庄）。
- **颤音琴/钟声点缀**：第 4 小节 `E5+A5`、第 8 小节 `A5+E6`、第 12 小节 `F5+Bb5`、第 16 小节 `A5+E6`、第 20 小节 `A5`；4.4–5.3 Hz 颤音、长衰减、送回声。
- **段落 Sparkle**：第 1 小节 `A5+D6`、第 9 小节 `A5+C6`、第 17 小节 `D6+A5` 的轻钟声 + 带通亮片，轻轻标出 A/B/C 起点。
- **回环接缝**：第 20 小节末尾为 A7 解决到第 1 小节 Dm；反向镲从第 20 小节第 2 拍后半上扬至第 1 小节强拍；第 20 小节末尾的旋律音与回声/混响尾音自然带过回环点。

### 5.4 编配与事件数（实测 `getEventSummary()`）

| 声部 | 事件数 | 写法 |
|---|---:|---|
| `melody` | 99 | 95 主旋律 + 4 装饰音；八音盒 5 分音（1 : 2 : 3 : 4.2 : 5.4），衰减 0.52+时值×0.42 s（短音 ~0.73 s，长音 ~1.36 s），极短齿音噪声，回声发送 0.9 |
| `bass` | 29 | 20 小节根音 + 第 7 小节切分多 1 个 + B 段 8 个第三拍轻五度；三角波基频 + 八度正弦 + 少量锯齿，低通 520 Hz，起音 12 ms，衰减 0.56 s（轻五度 0.34 s） |
| `stab` | 40 | 每小节第 2、3 拍各一次「恰-恰」（3–4 音和弦：三角 + 0.32 锯齿 + 0.5 正弦，低通 1250 Hz，衰减 0.30 s）；第 4/10/12/14/16/20 小节第 3 拍改为 38 ms 滚奏；每音 ±3 音分抖动与 ≤4 ms 人性化 |
| `pad` | 21 | 每小节（第 7 小节切为 2 段）铺底：每音 2 把 ±7 音分锯齿 + 0.55 锯齿，低通 600→980→620 Hz 呼吸；起音 0.22–0.55 s、释放 0.8 s，跨小节交叠 |
| `kick` | 20 | 每小节第 1 拍：正弦 92→46 Hz + 低通噪声；B 段略强（0.95 vs 0.82） |
| `wood` | 25 | 每小节第 1 拍木块（720 Hz）+ 第 4/8/12/16/20 小节第 3 拍轻木块（高 1.16×） |
| `shaker` | 56 | 每小节第 2、3 拍各一（6400 Hz 带通 + 高通）；B 段加 1.5/2.5 拍幽灵沙锤，制造圆舞曲的旋转感 |
| `vibe` | 9 | 5 处颤音琴点缀（见 §5.3） |
| `sparkle` | 3 | 第 1/9/17 小节开头的轻钟声 + 亮片 |
| `riser` | 3 | 第 8、16、20 小节第 2 拍后半起的反向镲/气流（1.0 s），推向下一段强拍 |
| **合计** | **305** | `pad 21 / bass 29 / kick 20 / wood 25 / melody 99 / sparkle 3 / stab 40 / shaker 56 / vibe 9 / riser 3` |

声部开销：调度时刻活跃 source 数实测 19–81（含短音与回声/混响节点），每 40 s 约 1,200 个短命节点，全部自动 stop + 断开；对平板/桌面浏览器负担很小（未在实体 Android 上跑 profiler，见 §9）。

### 5.5 Lookahead 调度

- `setInterval(musicTick, 90 ms)`；每次排未来 `MUSIC_LOOKAHEAD = 0.45 s` 内的事件（事件按 `t` 升序，指针 `idx` 顺序推进；到末尾 `idx=0; loopStart += 40.0`）。
- 事件绝对时间 = `loopStart + ev.t`；`loopStart` 在 `startMusic` 时设为 `ctx.currentTime + 0.22 s`（等前一次停止的旧声部收尾后从循环头开始），并随每次回绕 +40 s。
- 若定时器迟到：`abs < now - 0.04` 的事件**直接丢弃**（绝不积压补发）；过期事件每 tick 最多跳过 160 个，防止主线程卡顿后一次性涌出音符。
- 每个事件 `try/catch` 独立包裹；调度器整函数也包 `try/catch`，单个音符出错不影响后续。
- 声源登记到 `musicTransport.nodes`，`stopMusic` / 开关 / 切后台时统一 `stop(now + 0.24)`；`onended` 自动摘除并断开节点。
- 停播：`musicBus` 线性淡出 0.2 s；旧声部 0.24 s 后停止；回声/混响尾音自然衰减（音乐混响返回仍在 master 前）。重启：等待旧尾部（0.22–0.6 s）后从循环头淡入。
- 切后台：停调度并停播；回前台从循环头开始（不续接、不积压）；`musicPlaying` 在后台为 `false`。

---

## 6. 增益结构与实测响度

### 6.1 常量和旋钮（`src/audio.js` 顶部）

| 常量 | 值 | 说明 |
|---|---:|---|
| `MASTER_LEVEL` | 0.45 | master 增益；经限幅器自动 makeup 后等效小信号 ≈ 0.575 |
| `LIMITER` | thr −6 dB, knee 6, ratio 12:1, atk 3 ms, rel 180 ms | 末级限幅；实测极端输入输出 ≤ ~0.82 |
| `SOFT_KNEE` / `SOFT_SPAN` | 0.55 / 0.36 | 软削波：|x|≤0.55 线性，之上 `0.55+0.36·tanh((|x|−0.55)/0.36)`，上限 ≈0.855；oversample 2× |
| `MUSIC_GAIN.*` | 见 §5.4 | 各声部进入 musicBus 前的基准增益 |
| `MUSIC_COMP` | thr −24 dB, knee 8, ratio 4:1, atk 6 ms, rel 280 ms | 音乐总线压缩（自动 makeup 实测 +9.2 dB 小信号） |
| `MUSIC_MAKEUP` | 1.0 | 压缩后补偿（保持 1.0；响度由压缩器自动 makeup + 各声部增益决定） |
| `musicWet` | 0.30 → reverb → 0.85 | 音乐混响干湿比 |
| `SFX_TRIM` | 逐音效 1.1–1.7 | 音效整体响度校准表 |
| `SFX_TOTAL_MAX` | 36 | 全音效并发上限 |
| `MUSIC_TICK_MS` / `MUSIC_LOOKAHEAD` | 90 ms / 0.45 s | lookahead 调度 |
| `BPM` / `BARS` / `LOOP_LEN` | 90 / 20 / 40.0 s | 音乐结构 |

调参入口都在 `src/audio.js` 顶部常量、`SFX_TRIM`、`SFX_DEFS[*].build`、`MUSIC_GAIN` 与 `CHORDS/MELODY` 数据表；改完重跑 `node tools/audio-test.mjs` 即可核对电平/结构断言。

### 6.2 实测电平汇总

**音乐整圈（41 s 采样，含回环；Chromium 156 / 44.1 kHz，master 0.45）**

| 指标 | 实测 |
|---|---|
| 整体峰值 | **0.345**（−9.24 dBFS） |
| 整体 RMS | **0.0678**（−23.38 dBFS） |
| 峰值/均值比（crest） | **14.1 dB** |
| 0.5 s 窗口 RMS 范围 | 0.0465 – 0.0853 |
| 0.5 s 窗口峰值最大 | 0.345 |
| 活跃声源（tracked sources） | 19 – 81（≤ 150 断言） |
| 音乐压缩器最大衰减 | −10.3 dB（平均约 −3~−4 dB） |
| 回环接缝窗口（38.7 / 39.2 / 39.7 / 40.2 s） | 峰值 0.22 / 0.30 / 0.24 / 0.23；RMS 0.072 / 0.074 / 0.061 / 0.070 |
| 循环起点前进 | 40.00 s（整圈回绕验证） |

> 目标为“−24 ~ −20 LUFS 体感”。未使用专业 LUFS 表；以整圈 RMS −23.4 dBFS 近似（本曲 crest 14 dB，LUFS 通常在 RMS 与峰值之间、约 −23…−22 区间），头寸余量（峰值 −9 dBFS）充足。见 §9。

**SFX 单发峰值（完整模式实测，按 `playSfx(name)` 默认参数）**

见 §4.3 表：最小 `hover` 0.046（−26.7 dBFS），日常点击 `click` 0.131，普通事件 0.20–0.30，大奖/爆仓 0.41–0.44，最大 `goal` 0.480（−6.4 dBFS）。

**快速连发 / 叠播压力（实测，均无削波）**

| 场景 | 调用量 | 峰值 | 说明 |
|---|---:|---:|---|
| tick 连打（约 1.3 s 内 240 次，rate 0.85–1.15） | 240 | 0.244（−12.2 dBFS） | 峰值轻；并发触顶 6；不丢正常 14/s 速率 |
| click 连发（0.5 s 内 120 次） | 120 | 0.253（−11.9） | 并发 ≤ 5 |
| hover 连发（0.5 s 内 80 次） | 80 | 0.070（−23.1） | 28 ms 最小间隔 + 并发 ≤ 2，有效限流 |
| 未知音效连发 | 60 | 0.000 | 完全静默 |
| 大奖叠播 `goal + jackpot + land-jackpot×2 + bust` | 5 | 0.710（−2.97） | 并发 5；限幅器 + 软削波收口 |
| 全部音效 ×4 轮（88 次 / ~300 ms） | 88 | 0.813（−1.80） | 并发触顶 36；限幅器工作，无硬削波 |
| 全部音效顺序单发（一轮 22 个，间隔 45 ms） | 22 | —（活跃 16） | 全部成功入队/自动回收，无异常 |

> 叠播峰值随随机相位/调度时序有约 ±0.1 波动：`--quick` 另测大奖叠播 0.815、全部 ×4 轮 0.841；仍 < 0.9 且低于软削波上限 0.855。

理论保证：软削波上限 ≈0.855 且位于 destination 之前，因此**任何**输入组合都不会产生数字削波（>1.0）；正常使用下 SFX 峰值 ≤ 0.5、音乐 ≤ 0.36，极端叠播才进入限幅区（0.8 左右）。

---

## 7. 自测

### 7.1 手动试听台 `tools/audio-test.html`

- 打开方式：`dev npm run dev -- --port 5173` 后访问 `http://127.0.0.1:5173/tools/audio-test.html`；或直接 `node tools/audio-test.mjs` 时其内置静态服务器也会提供同页。
- 功能：解锁按钮；▶ 开始音乐 / ■ 停止音乐；总开关 / 音效 / 音乐三个切换按钮；22 个音效按钮（标注触发场景）；连发压力按钮（tick ×60、hover ×20、全部 ×3、大奖叠播）；实时 `getAudioState()` 与彩色状态芯片；输出峰值/RMS 电平表（经调试探针 Analyser）；音乐传送带/声部计数；操作日志。
- 首次点击任意按钮会自动 `unlockAudio()`（真实手势）；未解锁前可观察到 `ctxState: uninitialized` 且不创建 AudioContext。建议顺序：解锁 → 开始音乐 → 逐个点音效 → 连发测试。
- 页面同时暴露 `window.__audioTest = { api, sfxNames, state, debug, log }` 供 `audio-test.mjs` 的 UI 点击冒烟使用（非游戏接口）。

### 7.2 无头自测 `tools/audio-test.mjs`

```bash
# 项目根目录（node 26；playwright-core 已在 devDependencies）
node tools/audio-test.mjs            # 完整模式，约 3 分钟 / 186 s（含整圈 41 s 音乐 + 逐个音效峰值）
node tools/audio-test.mjs --quick    # 快速模式，约 100 s / 1.7 min（跳过逐音效峰值表与整圈回环断言）
CHROMIUM_PATH=/usr/bin/chromium node tools/audio-test.mjs
```

- 自带只读静态 HTTP 服务器（`127.0.0.1` 随机端口，只服务项目根目录，`/favicon.ico` 返回 204），**不依赖 Vite、不受 HMR 重载影响**。
- 启动 Playwright Chromium（默认 `/usr/bin/chromium`，headless；`--no-sandbox --disable-dev-shm-usage`；主页面加 `--autoplay-policy=no-user-gesture-required`）。
- 每个断言输出 `✓/✗` 与实测值；失败项汇总在末尾；退出码 0/1；`--json` 追加结构化结果（含测量数据与窗口序列）。
- 不会写任何文件；可反复运行。

**覆盖项（完整模式共 88 项断言）**

| # | 内容 | 结果 |
|---|---|---|
| 0 | Node 直接导入 `src/audio.js`（无 DOM）：8 个导出、状态键、`ctxState=unavailable`、`unlockAudio()→false`、全部调用无异常 | 8/8 |
| 1 | 页面加载；初始未解锁/未创建 ctx；`uninitialized`；DOM 状态面板一致；22 个 SFX 名单三方一致；未解锁时 `playSfx`/`startMusic` 完全不创建 ctx、不排程、不发声 | 7/7 |
| 2 | 无手势（autoplay flag）直接 `unlockAudio()`：返回 true、running、幂等、解锁前 `startMusic` 意图自动生效、master 淡入 ~0.45 | 5/5 |
| 3 | 垃圾参数（空/null/未知/非法 opts/极端 pitch/rate/volume）全部静默不抛错；状态键/类型；非法 tick 声部受控；自动回收 | 6/6 |
| 4 | 22 个音效逐一调用 + 带 pitch/volume/rate 再一轮：全部触发、返回 `undefined`、无异常、声部受控、结束后活跃归零、不改开关 | 5/5 |
| 5 | 快速连发/叠播：tick 240、click 120、hover 80、未知 60、大奖叠播、全部 ×4 轮：峰值/并发/静默/回收 | 7/7 |
| 6 | 状态机：音乐启停与恢复、`setMusicEnabled` 开关+静音、`setAudioEnabled` 总静音（峰值 0）+恢复、`setSfxEnabled` 静音/恢复 + 进行中 `goal` 与混响尾音即时静音、`stopMusic`/`startMusic`、`ctx.suspend()` 后 `unlockAudio()` 恢复 | 15/15 |
| 7 | 逐个音效单发峰值表及层次断言：全部 >0.02 且 <0.65、`goal` 最大、大奖类 >0.30、tick<click、hover<0.09 等 | 6/6（仅完整模式） |
| 8 | 音乐整圈采样：无削波、RMS 目标区间、crest、无静音断档、声部受控、压缩器工作、回绕 40.00 s、接缝连续、参数/事件结构、圆舞曲编配计数 | 13/13（仅完整模式；quick 用 12 s 采样并跳过回绕/接缝 2 项） |
| 9 | 真实点击手势（**不带** autoplay flag 的第二个浏览器）：未解锁 → 点击音效按钮自动解锁并播放 → 开始音乐 → 点 `goal` → 关/开总开关 → 停止音乐；DOM 状态芯片/面板/日志同步；无 console/page 错误 | 9/9 |
| 10 | 无 AudioContext 环境（init script 置空 `AudioContext`/`webkitAudioContext`）：加载不报错、`ctxState=unavailable`、`unlockAudio→false`、全部调用安全、点击试听页按钮安全、无错误 | 6/6 |
| 11 | 主页面无 console.error / pageerror；记录 sampleRate（44.1 kHz） | 2/2 |

> 最近一次实测：完整模式 **88/88 通过**（186.1 s）；`--quick` **80/80 通过**（102.3 s）。详见 §8.2。

### 7.3 本轮验证过的实现要点

- **未解锁静默**：`getContext() === null`、`sfxActive.total === 0`、`transport.running === false`；`startMusic` 仅记意图，解锁后自动开始（含真实点击路径）。
- **无异常**：未知音效/空参/字符串 opts/极端数值/无 AudioContext/Node SSR/`ctx.suspend()` 全部不抛错。
- **真实手势**：在不带 `--autoplay-policy=no-user-gesture-required` 的浏览器里，点击试听页按钮（受信任手势）成功创建并跑起 AudioContext；反之未点击前不创建。
- **自动回收**：全部音效/压力测试结束后 `getSfxActive().total === 0`；音乐停止后 `trackedSources` 归零。
- **静音真实有效**：总静音期间输出峰值 0；`setSfxEnabled(false)` 对进行中的 `goal` 及其混响尾音输出 0（不是只挡新调用）；`setMusicEnabled(false)` 后 2.4 s 输出 0。
- **挂起恢复**：`ctx.suspend()` → `unlocked=false/ctxState=suspended/musicPlaying=false/transport stopped`；`unlockAudio()` → 恢复 running 且音乐续播。
- **不削波**：单发最大 0.480；整圈音乐 0.345；最坏叠播 0.813（quick 另测最高 0.841）；软削波数学上限 0.855。
- **无缝回环**：整圈 41 s 采样中回绕 40.00 s、0.5 s 窗口 RMS 0.0465–0.0853、接缝处无静音/无爆音。
- **真实游戏页端到端**（`http://127.0.0.1:5173/`，`src/main.js` 已接入）：标题屏时 `getAudioState() = {unlocked:false, ctxState:'uninitialized', musicPlaying:false}`（未创建 AudioContext）；点击「入席开赌」后变为 `{unlocked:true, ctxState:'running', musicPlaying:true}`，进入主界面，`window.__FATE__.getAudioState()` 可读，0 console/page 错误。

---

## 8. 实测与测试记录

### 8.1 环境

- Node v26（`node --input-type=module --check` 语法检查）；Playwright-core 1.66 + Chromium **156.0.8078.79**（`/usr/bin/chromium`，headless，`--autoplay-policy=no-user-gesture-required`；输出 `ctx.sampleRate = 44100`）。
- 容器内 Android 平板 Debian proot；未在实体 Android 浏览器上做 CPU/发热/真实扬声器听感测试。
- 测试脚本使用静态服务器（不经过 Vite）；手动试听台经 Vite 5173 验证过可打开（`dev npm run dev -- --port 5173`）；真实游戏页 `http://127.0.0.1:5173/` 的接入也在 Chromium 156 上实测通过（见 §7.3 与 §8.2）。

### 8.2 最近一次完整自测输出（摘要）

```
结果：88/88 通过 · 0 失败 · 用时 186.1 s（完整模式）
0. 模块导出与 Node 无 DOM 环境 ............ 8/8
1. 页面加载与未解锁静默 ................... 7/7
2. unlockAudio（autoplay flag，无手势） ... 5/5
3. 接口健壮性 ............................. 6/6
4. 全部 22 个音效逐一调用 ................. 5/5
5. 快速连发 / 叠播压力 ................... 7/7
6. 状态机（音乐/开关/静音/挂起恢复） ..... 15/15
7. 逐个音效峰值表 ......................... 6/6
8. 音乐整圈采样与编配 ..................... 13/13
9. 真实点击手势路径 ....................... 9/9
10. 无 AudioContext 降级 .................. 6/6
11. 页面错误汇总 .......................... 2/2
```

关键实测值（完整模式本轮）：音乐整圈 `peak 0.345 (−9.24 dBFS) / RMS 0.0678 (−23.38 dBFS) / crest 14.1 dB`，`tracked 19–81`，压缩器最大衰减 `−10.3 dB`，回绕 `ΔloopStart = 40.00 s`，接缝窗口 `RMS 0.061–0.074 / peak 0.22–0.30`；压力：`tick 0.244`、`click 0.253`、`hover 0.070`、`大奖叠播 0.710`、`全部 ×4 0.813`；`setSfxEnabled(false)` 时进行中 `goal` 输出 0（静音前 0.153）、音乐峰值 0.288 不受影响；SFX 峰值表见 §4.3。

`--quick` 本轮：**80/80 通过**，用时 102.3 s；音乐 12 s 采样正常；叠播/全部连发峰值 0.815 / 0.841（随机相位差异，仍 < 0.9）。

> 完整原始输出可用 `node tools/audio-test.mjs --json` 复现；数值随随机抖动 ±0.01–0.02。
> `--quick` 模式（约 100 s）保留除 §7.2 表第 7 项（6 项峰值断言）与音乐整圈/回绕/接缝（2 项）之外的全部功能检查，便于改动后快速回归。

### 8.3 调试过程中发现并修复的问题（留档）

1. **音乐响度/峰值失控**：最初把音乐压缩器设为 −16 dB / 2.5:1，并把混响发送放在 makeup 之后；实测音乐 RMS −19.3 dBFS、峰值 0.75。定位到 Chromium 的 DynamicsCompressor **自动 makeup**（+9.2 dB）与 post-makeup 湿声叠加，改为 −24 dB / 4:1 + `MUSIC_MAKEUP=1.0` + 干湿后置，最终 RMS −23.38 / 峰值 0.345。
2. **`setSfxEnabled(false)` 后仍有残响**：音效湿声最初直接进共享混响，绕过了 `sfxBus`；进行中的 `goal` 静音后仍有 0.057–0.070 峰值。改为**独立音效混响链**（`sfxWetIn → sfxVerb → sfxVerbReturn`）并随开关一起切断，实测静音后输出 0，音乐不受影响。
3. **快速开关时总线自动化偶发卡住**：在高负载/长序列后，`cancelScheduledValues(now)+ramp` 或 `cancelAndHoldAtTime+...` 在 Chromium 上偶发让 `sfxBus.gain` 停在旧值（读回与声音一致）。定位实验 + 修复：`cancelScheduledValues(0)` 全清 + 锚定 + 线性斜坡 + 看门狗兜底；SFX 三闸门直接赋值。自测加入“真实点击关/开总开关”“快速 off/on”和“进行中 goal 静音”覆盖。
4. **tick 并发预算误吞正常速率**：最初活跃声部要等 `dur + 0.5 s` 才释放，14 次/秒时会在 0.6 s 后开始丢弃 tick。拆成“声部预算按实际发声时长释放（~0.24 s）”与“节点断开延后”，保证正常速率不丢音且极限连打仍封顶 6。

---

## 9. 已知限制与注意事项

1. **没有人工听测**：本环境无法用耳朵验收。音效/音乐按乐理（D 小调、和声进行、声部连接、和弦音/经过音）、经典合成配方（八音盒/钟琴/铜管/拨弦/噪声音效）与客观电平/时序指标设计；音色审美与混音平衡建议用 `tools/audio-test.html` 在真实扬声器/耳机上再听一遍，重点：`start`、`land-jackpot`、`jackpot`、`goal` 是否够“贵”，`click`/`tick` 是否够轻，音乐 40 s 循环 10 分钟是否耐听。若需调整，旋钮都在 `SFX_TRIM`、`MUSIC_GAIN`、`MUSIC_COMP`、`CHORDS/MELODY` 数据表。
2. **LUFS 未直接测量**：用整圈 RMS（−23.4 dBFS）与峰值/crest 近似目标“−24…−20 LUFS 体感”；没有 `ebur128`/真峰值表参与。若需严格达标，可在 Chromium/浏览器端录 WAV 后用 `ffmpeg -af ebur128` 复测再微调 `MUSIC_GAIN`/`MUSIC_MAKEUP`。
3. **Chromium 的 DynamicsCompressor 自动 makeup 与自动化时序**：
   - 现代规范（Web Audio API 1.1）包含 `makeupGain: "automatic"`；本机 Chromium 156 实测 master 限幅 +2.14 dB、音乐压缩 +9.21 dB。不支持该行为的旧浏览器会让音乐比本机轻约 9 dB（仍清晰可闻、绝不更响/削波）；若需跨浏览器一致响度，可在运行时检测 `makeupGain` 支持或改用固定增益 + WaveShaper 方案（未做，避免增加复杂度）。
   - 自动化“卡住”现象在本机高负载/长序列后偶发；已用看门狗 + SFX 直接赋值 + 自测覆盖。若在其它浏览器遇到总线淡变异常，`rampParam` 的看门狗（约 `sec+120 ms` 强制落到目标）会兜底。
4. **无实体 Android 性能数据**：活跃源 19–81、每 40 s ≈1,200 个短命节点、2 只 Convolver（1.8 s IR）；在 Chromium 156 桌面无头下稳定。低端手机/WebView 的 CPU/发热/首音延迟未测；若遇到卡顿，可先降低 `shaker/wood/melody` 分音数或在构造时关闭音效混响（把 `SFX_DEFS[*].wet` 调小/置 0）。
5. **切后台行为**：音乐会被暂停并在回前台后**从循环头重新开始**（不是原位置续播）；后台期间 `playSfx` 被抑制（自动转盘不会在后台吵）；回前台不会补发积压音符。若希望后台继续播放音乐，可调整 `onVisibility` / `syncMusic`，但移动端通常不建议。
6. **`stopMusic` 后立即 `startMusic`**：会等待约 0.22–0.6 s 让旧声部与尾音收干净再从头开始，因此极快连续开关时听到的是“从头再来”而非无缝续接；这是为避免新旧声部叠在一起。
7. **播放中切 `setSfxEnabled(false)` 再打开**：进行中的长音效（如 `goal`）会被静音并在重新开启后继续播剩余部分（声源并未被提前 `stop`，只是闸门切断）；如需“关闭即取消长音效”，可在 `setSfxEnabled(false)` 中清空/停止活跃 SFX 节点（当前未做，保持简单）。
8. **音效并发上限/丢弃策略**：同名声部达到上限或全局 36 时，新触发被**丢弃**而非排队；`hover` 28 ms 最小间隔；这是快速连点/脚本疯狂调用时不爆音、不堆节点的设计，正常游戏节奏（tick ≤14/s、其他手速）不会触发。
9. **未知音效名**：静默忽略（调试模式下 `console.warn` 一次）；不会合成替代音。若 `main.js` 拼错名字不会报错但也无声——自测已核对 22 个契约名单。
10. **`getAudioState().ctxState` 额外值**：未解锁时为 `'uninitialized'`（契约只要求无 WebAudio 时 `'unavailable'`）；若 UI 以固定枚举渲染请兼容该值。被系统挂起时为 `'suspended'`、`unlocked=false`。
11. **测试环境**：仅 Chromium 156 / headless / 44.1 kHz 验证；Safari/Firefox 的代码路径（前缀 `webkitAudioContext`、无 `createStereoPanner`、无 `makeupGain`）做了防御性兜底但未实机验证。
12. **Node 端**：仅保证可导入、不抛错、状态降级（无 AudioContext 时 `unavailable`）；不做音频渲染（非 OfflineAudioContext 实现）。

---

## 10. 调参速查

| 想改什么 | 改哪里 |
|---|---|
| 某个音效更响/更轻 | `SFX_TRIM[name]`（整体）或该音效 `build` 内增益（分层） |
| 某个音效音色 | `SFX_DEFS[name].build` + 对应基元（`bell/harp/coin/brass/...`） |
| 音效混响量 | `SFX_DEFS[name].wet`（0–0.52）；全局音效混响返回 `sfxVerbReturn`（0.8） |
| 音乐整体响度 | `MUSIC_GAIN.*` 或 `MUSIC_MAKEUP`；再跑自测确认 RMS ∈ [−25.5, −20.5]、峰值 < 0.6、crest < 16 |
| 音乐各声部平衡 | `MUSIC_GAIN.melody/bass/stab/pad/kick/shaker/wood/vibe/sparkle/riser` |
| 音乐压缩/峰值控制 | `MUSIC_COMP`（注意自动 makeup 随阈值/比率变化）+ `MUSIC_MAKEUP` |
| 主输出/安全上限 | `MASTER_LEVEL`、`LIMITER`、`SOFT_KNEE/SOFT_SPAN` |
| 旋律/和弦/节奏 | `MELODY`、`GRACES`、`VIBES`、`SPARKLES`、`PROGRESSION`、`CHORDS` |
| tick 手感 | 调用侧 `{ rate }` / `{ pitch }`；`tick` 的 `max`、`stagger`、`SFX_TRIM.tick` |
| 自动转盘音 | `auto-on` / `auto-off` 配方；均为短促机械声 |
| 后台行为 | `onVisibility` / `syncMusic` |

**改后回归**：`node tools/audio-test.mjs --quick`（功能/状态/结构，约 100 s）→ 完整模式（含电平表与整圈，约 3 分钟）。

---

## 11. 交付清单

- `src/audio.js`（约 2,240 行，含注释）—— 契约实现、22 SFX、40 s 圆舞曲、调度器、安全兜底、调试探针。
- `tools/audio-test.html` —— 手动试听台（暗夜嘉年华风格，含实时状态/电平/事件探针）。
- `tools/audio-test.mjs` —— 无头自测（Node SSR + 主流程 + 真实手势 + 无音频降级 + 电平/压力/状态机/整圈）。
- `docs/AUDIO.md` —— 本文件。
- 未改动 `main.js` / UI / `config.js` / `rules.js` / 其它文件；`main.js` 只需按契约导入 8 个函数即可。

**对接确认**：`main.js` 当前调用方式完全匹配——首次手势 `unlockAudio()`；`startMusic()` 在 `unlocked && sound && music` 时调用（提前调用也可，解锁/条件满足后自动开始）；`playSfx` 覆盖 `spin/tick/land-*/push/bank/bust/summon/jackpot/buy/vip/milestone/goal/bailout/auto-on/auto-off/click/deny/start`（22 个全部存在，另有可选 `hover`）；`startMusic`/`stopMusic` 幂等；`setAudioEnabled` 为顶栏总开关，`setSfxEnabled`/`setMusicEnabled` 为设置项。
