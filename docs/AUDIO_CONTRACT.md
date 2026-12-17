# 音频契约 · 命运轮盘：百万召唤

音频负责人实现 `src/audio.js`（纯 WebAudio 合成，不引入外部音频文件/依赖）。root 的 `src/main.js` 按以下接口调用；请保持签名与行为稳定。

## 接口

```js
export async function unlockAudio(): Promise<boolean>
// 在第一次用户手势（点击「入席开赌」/「继续」等）时调用；创建或恢复 AudioContext。
// 返回 context 是否处于 running。失败返回 false，不抛异常。可重复调用。

export function setAudioEnabled(enabled: boolean): void  // 总开关，false = 全部静音（含音乐与 sfx）
export function setSfxEnabled(enabled: boolean): void
export function setMusicEnabled(enabled: boolean): void
export function startMusic(): void                       // 循环背景音乐；幂等；未解锁/未启用时 no-op 或等待解锁
export function stopMusic(): void
export function playSfx(name: string, opts?: { volume?: number, pitch?: number, rate?: number }): void
export function getAudioState(): { unlocked: boolean, enabled: boolean, sfx: boolean, music: boolean, musicPlaying: boolean, ctxState: string }
```

- 未解锁前不创建/播放任何 AudioContext / 声音；`playSfx` 在未解锁或关闭时静默返回。
- 任何音频异常都必须被捕获，**绝不向调用方抛错**，不能影响游戏逻辑/动画。
- `setAudioEnabled(false)` 时静音主输出；恢复时按当前 sfx/music 状态恢复。也可以直接断开/静音 master gain。
- 支持在无 `AudioContext` 的环境（SSR / 老旧浏览器）安全降级：模块加载不报错，`getAudioState().ctxState = 'unavailable'`。
- 首次手势后 `unlockAudio()` 成功；音乐建议在解锁后由 `main.js` 调用 `startMusic()`。
- 页签切到后台时可自动降音量/暂停调度（可选）；回来恢复，不产生积压音符。

## SFX 名称与听感

| name | 触发 | 听感 |
|---|---|---|
| `start` | 点击入席/继续 | 一声温暖的金铃 + 布帘拉开的气声 |
| `click` | 普通按钮 / 筹码选择 | 短促木头/金属轻击 |
| `deny` | 金币不足 / 不可购买 | 低沉闷响，不刺耳 |
| `spin` | 开始转动 | 轮盘加速的气流/呼哨，约 0.7s，起音上扬 |
| `tick` | 轮盘每跨过一格 | 清脆木鱼/拨片「嗒」，需可叠放、轻；由 main 随转速调整 `rate` 或 `pitch`，每秒最多约 14 次 |
| `land-coin` | 落金币格 | 金币碰撞 + 小铃，明亮 |
| `land-summon` | 落召唤格 | 魔法铃/竖琴上行小动机 + 卡片弹出感 |
| `land-jackpot` | 落命运之眼 | 华丽的大奖小号/钟琴琶音 + 低频冲击（约 1–1.5s） |
| `land-trap` | 落凶格 | 下行滑音/闷鼓/玻璃裂感（不要恐怖尖叫） |
| `push` | 点击「押上再转」 | 筹码推向桌中央的滑动 + 心跳/鼓点，紧张上扬 |
| `bank` | 收下彩金 | 钱袋落袋/收银机「叮」+ 金币串，满足 |
| `bust` | 爆仓（凶格清零） | 低沉重击 + 下行小调，短促不漫长 |
| `summon` | 召唤兽升级/唤醒 | 空灵铃音 + 小烟花，依等级略微升高 |
| `jackpot` | 赢走大奖池 | 比 land-jackpot 更盛大：钟琴/号角/音符雨，2s 内 |
| `buy` | 购买普通升级 | 硬币两枚 + 盖章「咚」 |
| `vip` | 购买贵宾手环解锁底注 | 金属手环扣合 + 上行琶音 |
| `milestone` | 达到里程碑 | 三音上行金铃动机 |
| `goal` | 累计达到 1,000,000 | 盛大胜利号角 + 铃鼓 + 长尾音，约 3s |
| `bailout` | 领取救济金 | 俏皮的铜管两音 + 钱币 |
| `auto-on` / `auto-off` | 开关自动转盘 | 发条上弦 / 松开，短 |
| `hover` | 可选，不要求 | 极轻的纸/木触碰，音量 0.05 左右 |

`opts.volume` 为相对音量 0–1（默认 1），`opts.pitch` 为半音偏移（默认 0），`opts.rate` 为播放速率倍率（可选）。tick 要轻且不会盖过其他音。

## 背景音乐

- 一段可无缝循环的**暗夜嘉年华圆舞曲**（3/4 拍，小调，约 84–96 BPM，时长 16–32 小节或 24–48 秒），用 WebAudio 合成：
  - 低音/大提琴拨弦或三角波低音，圆舞曲「蓬-恰-恰」轻鼓/沙锤/木块；
  - 音乐盒/钟琴/八音盒音色的主旋律（带摇摆/轻微走音更佳），和弦用柔和 pad 或手风琴感（方波/锯齿经低通）铺底；
  - 偶尔的颤音琴/钟声点缀，带一点神秘、旧嘉年华、微醺感；不要过于欢快洗脑，也不要阴森到压抑。
- 音量要低（约 -24 ~ -20 LUFS 感觉，主输出留 headroom）；循环处无爆音、无节奏断裂；调度用 lookahead（如每 100ms 排未来 0.5s 音符）避免 setTimeout 抖动。
- 实现可参考：用 `AudioContext.createOscillator` + `GainNode` + 滤波 + 简单混响（可省或用 feedback delay 做空间感）。不要用 `<audio>` 外链、不要自动播放（等 unlock）。
- 背景音乐只在 `music` 开启时播放；切页签可暂停；`getAudioState()` 正确反映。

## 质量要求

- 所有音效听起来干净、不削波；master 有压缩/限幅或保守 gain 结构。
- 连续快速点击不会产生爆音或堆积失控（tick 需 pooling 或限制；其他音可用短节点自动停止）。
- 请写一个简单自测（如 `tools/audio-test.html` 或 Node/Playwright 脚本）验证：解锁后所有 SFX 调用无异常、`getAudioState` 字段正确、反复快速触发不报错；并注明无法人工听测时的限制。
- 只写 `src/audio.js`、`tools/audio-test.*`、`docs/AUDIO.md`；不要改其他 `src/` 文件。完成后在 `docs/AUDIO.md` 写明设计、音量结构、自测结果与已知限制。
