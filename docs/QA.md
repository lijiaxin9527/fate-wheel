# QA 报告 · 《命运轮盘：百万召唤》

> 负责人：`qa`（Agent Teams）  
> 日期：2026-12-17（Asia/Shanghai）  
> 被测对象：`/root/wyc/games/fate-wheel`  
> 结论：**PASS** — 全部 138 项断言通过（138/138）；无阻塞或高严重度缺陷。D1（中）/ D2（低）/ D3（中，lead 发现）均已修复并在本次冻结构建上回归通过。

---

## 1. 被测构建与运行方式

| 项 | 值 |
|---|---|
| 源码冻结 | 2026-12-17 14:12:52（`src/main.js` / `src/style.css` 14:12:52：字体改为由 JS 在首屏后注入 `@font-face`；`index.html` 13:47:41；`src/config.js` 13:24:11 已冻结；`package.json` 14:07:28） |
| 构建 | `env -u PORT npx vite build --outDir /tmp/qa-dist --emptyOutDir`（Vite 7，`base: './'`）：`index-CSucYid3.js` 126.68KB（gzip 41.73KB）、`index-BI4V7-UX.css` 87.75KB（gzip 18.50KB）、15 个 SVG、3 个字体 subset（`zcool-xiaowei-subset` 173KB / `noto-sans-sc-subset` 237KB / `cinzel-subset` 26KB）；**构建哈希与 lead 的 `dist/` 及线上部署构建一致**（`index-CSucYid3.js` / `index-BI4V7-UX.css`），签核对象即部署对象 |
| 运行 | 最终冒烟跑在冻结源码构建的静态快照 `http://127.0.0.1:4190/`（`python3 -m http.server` 指向 `/tmp/qa-dist`）；`http://127.0.0.1:4180/` 为 lead 的同一构建 `dist/`；`http://127.0.0.1:5173/` 是同一源码的 Vite dev（HMR 会在其他 agent 改文件时整页刷新，故不作为最终计时依据） |
| 浏览器 | `/usr/bin/chromium` headless，`playwright-core` 1.66，Node v26.14.0 |
| 视口 | 1440×900、1024×768、768×1024、844×390（横屏触屏）、390×844（竖屏触屏） |
| 时间 | 2026-12-17 14:27–14:31（Asia/Shanghai） |
| 用例数 | **138 项断言，PASS 138 / FAIL 0**，耗时 249.6s |
| 证据 | `shots/smoke-summary.json`（逐条结果 + 详情）、`shots/*.png`（21 张截图）、本文件 |

> 构建对齐说明：QA 于 14:22:01 以当时最新源码（`src/main.js` / `src/style.css` 14:12:52，即字体从 CSS `@font-face` 改为 JS 注入 `@font-face` 的版本）重建快照，产物哈希 `index-CSucYid3.js` / `index-BI4V7-UX.css` 与 lead 的 `dist/` 及线上构建**完全一致**；最终 smoke6/smoke7（138/138）即跑在该快照上（`shots/smoke-summary.json` 记录）。lead 另在线上 Pages 独立复核了首屏、字体延后加载、双击防误触与自动续跑。

复跑方式（任何 base 均可；静态服务最稳定）：

```bash
# 1) 构建快照并起静态服务（推荐，避免 HMR 干扰）
cd /root/wyc/games/fate-wheel
env -u PORT npx vite build --outDir /tmp/qa-dist --emptyOutDir
python3 -m http.server 4190 --bind 127.0.0.1 --directory /tmp/qa-dist &
# 2) 跑冒烟（默认 http://127.0.0.1:5173/，可传 base；失败退出码 1）
node tools/smoke.mjs http://127.0.0.1:4190/
node tools/smoke.mjs            # 或直接对 dev server 5173
```

说明：`tools/smoke.mjs` 只读游戏状态（不写源码）；期望值由 `src/config.js` 当前数值 + `docs/DESIGN.md` 公式**独立计算**（不调用 `src/rules.js`），因此 balance 已冻结的数值直接生效，调参后无需改用例（仅 `src/config.js` 导出名保持）。每个套件使用独立 `BrowserContext`，失败互不串联；控制台/页面异常、4xx、失败请求在加载套件与各主要套件中均有监控。

---

## 2. 最终结果

**PASS** — 全部 138 项断言通过（138/138）；无阻塞或高严重度缺陷。D1（中）/ D2（低）/ D3（中，lead 发现）均已修复并在本次冻结构建上回归通过。

| 领域 | 断言数 | PASS | FAIL | 说明 |
|---|---:|---:|---:|---|
| 加载 / 资源 / 字体 / 轮盘画布（LOAD） | 9 | 9 | 0 | 无控制台错误、无 4xx/失败请求；15/15 必需美术资源；轮盘非空像素 |
| 响应式布局（LAY，5 视口） | 27 | 27 | 0 | 无横向溢出；首屏可转；决策按钮/弹层/面板全部适配 |
| 核心玩法逻辑（CORE/PUSH/RESCUE/SUMMON/JACKPOT） | 20 | 20 | 0 | 强制结果验证彩金/翻倍/归零/营救/封顶/大奖池/召唤/被动收入 |
| 商店与贵宾（SHOP） | 11 | 11 | 0 | VIP、镀金/护符/香火、买不起反馈、满级、决策态购买不改底注 |
| 规则弹层（HELP） | 4 | 4 | 0 | 16 行与配置一致；X/Esc/遮罩/按钮关闭；焦点管理；关闭后 300ms 按住 |
| 设置与音效开关（SET） | 4 | 4 | 0 | sfx/music/reduceMotion/总音效；跨刷新持久；音频状态核对 |
| 键盘快捷键（KEY） | 7 | 7 | 0 | Space 转/收、P 押、Esc 关；按钮聚焦时不双触发 |
| 可访问性（A11Y） | 9 | 9 | 0 | 可访问名称、progressbar、aria-live、对话框语义、焦点圈/焦点陷阱、标题层级、reduced-motion |
| 存档 / 继续 / 重开 / 重置（SAVE） | 9 | 9 | 0 | 存档字段、刷新恢复、决策彩金恢复、重新开席、设置重置、弹层中重置 |
| 离线收益（OFFLINE） | 7 | 7 | 0 | 2h / 10h 封顶 / <30s；公式精确匹配；不计入 totalWon |
| 百万达成（VICTORY） | 3 | 3 | 0 | 结算触发、统计、重开确认、关闭后 won 持久、不重复触发 |
| 自动转盘（AUTO） | 8 | 8 | 0 | 多次自动转+自动收下、从不押注、低金币救济、跨刷新续跑 |
| 边界 / 竞争（EDGE） | 10 | 10 | 0 | 禁用按钮、双击转动、收下防误触、旋转中刷新、0 金币救济、损坏存档 |
| 移动端专项（MOBILE） | 10 | 10 | 0 | 触摸尺寸、弹层适配、保存后标题、双击防误触、移动端百万/离线 |
| **合计** | **138** | **138** | **0** | 无 FAIL；所有断言通过 |

逐条断言名称、期望/实际与读数见 `shots/smoke-summary.json`（同一次运行的完整原始结果）。

### 2.1 关键数字（本次运行实测）

**布局（无横向溢出 = `scrollWidth <= innerWidth`）**

| 视口 | 标题 | 游戏/空闲 | 决策 | 首屏可点「转动命运」 | 决策按钮在首屏 | 规则弹层适配 |
|---|---|---|---|---|---|---|
| 1440×900 | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 是（y 749–809） | 是（y 755–815） | 800×772，居中 |
| 1024×768 | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 是（y 663–723） | 是（y 669–729） | 820×676 |
| 768×1024 | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 是（y 696–756） | 是（y 701–761） | 720×901，全部在视口内 |
| 844×390（横屏） | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 是（y 289–343） | 是（y 289–343） | 796×343；舞台两栏（轮盘左 / 操作右） |
| 390×844（竖屏） | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 无溢出（scrollW==innerW） | 是（y 603–659） | 是（y 604–660） | 370×776，关闭按钮可点 |

- 所有面板/升级卡/召唤阵/商店在 5 个视口下 `right <= innerWidth + 1`，768×1024 的升级网格不再溢出（本次 `scrollW == 768`）。
- 移动端触摸目标：图标按钮 34×34、底注 chip 42–67×32、转动 340×56、收下 150×56、押上 211×56、自动转盘 155×32；标题 CTA 320×60；弹层关闭 33×33。可见按钮最小边 ≥ 32px（自动转盘 155×32）。无「图标无名称」按钮。
- 移动端保存后标题：`继续上一局`（320×60，主按钮，y 543–603）在上、`重新开席`（140×46，次按钮，y 612–658）在下，规则链接 y 667–699，全部在 844 高度首屏内。
- 移动端百万弹层：面板 370×623（y 111–734），两个按钮 340×46（y 586–687）在首屏；移动端离线弹层：370×344，按钮在首屏；设置 370×529；确认 370×276。

**逻辑（按配置公式独立计算；`round` 取整）**

| 场景 | 期望 | 实测 |
|---|---|---|
| 底注 10 · 强制 `coin3` | pot=30，coins 90，jackpot 40+1=41 | 一致 |
| 收下彩金 | coins 120，totalWon 30，goal aria-valuenow=30；按钮 `disabled + is-holding`（约 320ms 后恢复） | 一致 |
| 押上彩金 ×2（`coin3`→`coin5`） | pot 30→60，streak 1；收下后 coins 150 / totalWon 60 | 一致 |
| 押上失败（强制 `{key:'void1',skipRescue:true}`） | pot 0，coins 90，totalWon 0，bust 1，回到 idle | 一致 |
| 封顶（4 次押上均吉） | 30→60→120→240→480，第 4 次自动收下：coins 570 / totalWon 480，streak 4，banks 1，自动收下后 idle | 一致 |
| 逢凶化吉（override true + 凶格） | 转成随机吉格：pot ∈ {8,15,20,30,50}，banner「逢凶化吉」，rescues+1，非爆仓 | 一致（本次落灯灵：pot 8、灯灵 Lv.1） |
| 押上 + 逢凶化吉 | 凶格被救 → pot 30→60（不归零），streak 1，banner「逢凶化吉 · 翻倍成功」 | 一致 |
| 押上 + 召唤格 | pot 30→60 且对应召唤兽 +1 级 | 一致（招财猫 Lv.1） |
| 召唤满级 | 先 Lv.8→9（pot 8），满级再中：pot 16（×2），Lv.9·MAX、已满级 | 一致 |
| 灯灵 + 镀金 | payoutMultiplier 1.06 / 1.08；`coin3` pot 32（=round(10×3×1.06)）；香火下 catIncome 1.45→钱包 `+1.5/秒` | 一致 |
| 招财猫被动 | 9 级、底注 10：5.22/秒（钱包 `+5.2/秒`），空闲 4s 内金币增长且 totalWon 不变 | 一致 |
| 命运之眼 | 奖池 500：+1 蓄能、赢 501+20=521；池重置 40；收下后 coins 611 / totalWon 521 | 一致 |
| 命运之眼不吃 payoutMultiplier | 镀金10+灯灵9（×2.34）、池 300：pot=300+1+20=321（非 ×2.34） | 一致 |
| VIP1（125） | vip 1，coins 125，自动选中 50；下一档 1,300；50/10 可切换 | 一致 |
| 镀金/护符/香火首次价格 | 165 / 185 / 165；下一档 272 / 315 / 272；文案 +8→+16% / +3→+5% / +25→+50% | 一致 |
| 买不起 | toast「金币不足，还差 N 金币。」，等级/金币不变，is-poor，banner 不变 | 一致 |
| 满级/满 VIP | 4 张升级卡 disabled + 已满级 + is-max；VIP5 解锁 25,000 并选中；payoutMultiplier 2.34、rescueChance 0.47（≤0.5 上限） | 一致 |
| 决策态买 VIP | vip=1、扣 125；底注仍 10、pot 30 不变；收下后可选 50 | 一致 |
| 存档 | `fate-wheel-save-v1`：coins/totalWon 5,236/vip 2/stake 250/familiars/upgrades/jackpot 843（810+本次蓄能 33）/phase=idle | 一致 |
| 决策恢复 | 刷新后标题 `累计赢取 5,236 · 金币 … · 彩金 915 待收`；继续后 decision、pot 915、收下 totalWon 6,151 | 一致 |
| 离线 2h（猫 2 级、底注 10） | rate 1.16/s × 实际离线秒数 × 35% = 2,924；coins 100→3,024；totalWon 0 | 一致 |
| 离线 10h 封顶 | min(秒数, 4h) → 5,846；文案「你离开了 4 小时」+「超过 4 小时，按上限结算」 | 一致 |
| 离线 <30s | 不弹窗、无收益 | 一致 |
| 百万达成 | 999,000 + 5,000 → 1,004,000；coin 9,000；biggest 5,000；spins 1；streak「0 连翻」；overlay + won | 一致 |
| 重开确认 | 取消留在胜利页；确认后新局（100 金币/0 累计/0 召唤兽/0 升级/vip 0/stake 10） | 一致 |
| 关闭后持久 | 刷新 → 标题含「百万达成」；继续 won=true / 1,004,000 不重复弹；再收 3,000 后 1,007,000 且不弹 | 一致 |
| 自动转盘 | 6 次强制结果序列（含 1 次爆仓）→ 无手动点击下 banks≥5、totalWon≥175、pushes=0；停止后 spins 不再增加 | 一致（本次观测 spins 7、banks 5、busts 2、totalWon 175、coins 205、pushes 0；停止后 spins 7→7） |
| 自动 + 低金币 | 0 金币开启：bailout≥1，继续转（≥3 次），pushes=0 | 一致（本次 spins 4、bailouts 1、coins 49、pushes 0） |
| 自动持久 | 运行中存档 autoSpin=true；刷新→继续→自动续跑（auto=true，spins +2），再停 | 一致（本次 重载后 auto 续跑：spins 2→4、banks 1→2、pushes 0；停止后 spins 4→4） |

**可访问性 / 键盘**

- 标题/游戏内全部可见按钮均有非空可访问名称；3 个纯图标顶栏按钮（音效/规则/设置）与弹层关闭按钮均带 `aria-label`；全部 `<img>` 有 `alt`。
- `goal-bar`：`role=progressbar`、`aria-valuemin=0`、`aria-valuemax=1000000`、`aria-label=累计赢取进度`；`totalWon=123,456` → `aria-valuenow=123456`、`aria-valuetext="累计赢取 123,456 / 1,000,000"`、进度条填充 >0；超 1M（1,500,000）时 `aria-valuenow` 夹到 1000000、`aria-valuetext` 保留实际值、`is-complete`。
- `#round-status`：`aria-live=polite role=status`，落地后更新为「金币 ×3！。彩金 +30 · 收下，还是再转？」；`#result-banner role=status`；`#toast-region aria-live=polite`，购买/救济/里程碑/重开 toast 均写入；储物 `toast` 播报。
- 弹层：help/settings/offline/victory 为 `role=dialog`，confirm 为 `role=alertdialog`，全部 `aria-modal=true` 且 `aria-labelledby` 可解析；confirm 另含 `aria-describedby`。
- 焦点：打开弹层后焦点进入弹层（help → 关闭按钮；settings → 关闭按钮；offline → 收下按钮；confirm → 再想想；victory → 继续留在嘉年华）；Tab/Shift+Tab 焦点陷阱在首尾回绕、连按 16 次 Tab 不逃逸；Esc / X 关闭后焦点回到触发按钮（实测 help 回 `btn-help`，标题规则回 `btn-rules-title`）。
- 键盘焦点可见：Tab 聚焦按钮时 `outline: solid 2px`（rgb(255,233,184)）。
- 标题层级：标题屏 1 个可见 `h1`「命运轮盘」；游戏内可见 `h2`「召唤阵」「摊位升级」；帮助弹层 `h2`「赌局规则」+ 7 个 `h3`。
- `prefers-reduced-motion: reduce`：标题/游戏均挂 `body.reduce-motion`，转盘流程仍正常完成（pot 30）。
- 快捷键：Space（空闲转 / 决策收下）、P（决策押上）、Esc（关弹层）均生效；P 在空闲无效；Space 聚焦在「转动命运」/「收下彩金」按钮时仅触发一次原生点击（不叠加全局快捷键）；无重复下注/重复收下。

**美术 / 资源 / 字体**

- `public/art` 15 个必需文件全部存在：`icon-coin/cat/lantern/fox/rabbit/eye/skull/void`、`icon-vip/gild/charm/incense`、`crest`、`ornament-corner`、`favicon`；静态构建中全部 HTTP 200 且 `content-type` 为 SVG，文件内容 `<svg …>`，DOM 中均被引用且 `naturalWidth>0`（icon 96、crest 400、ornament 120、favicon 64）。
- 新字体方案（14:12：3 个自托管 WOFF2 子集，由 `main.js` 在首屏后注入 `@font-face`，首屏系统回退 + `swap`）：3 个 woff2 全部加载；`document.fonts` 已加载字体族含 Cinzel、ZCOOL XiaoWei、Noto Sans SC；标题/英文使用对应字体；无 `@fontsource` 请求、无字体请求失败。CSS 87.75KB / JS 126.68KB / 资源 3 字体 + 15 SVG（dist ≈ 0.86MB）。
- 轮盘 canvas：进入游戏空闲后 720×720 内部画布采样：非透明像素占比 151,808 / 186,624（81.3%）、抽样颜色 377 种（非空且非纯色）。

---

## 3. 缺陷与修复记录

### D1（中 · 已修复并回归）快速双击/双点「收下彩金」会误触一次付费转动

- **发现时间**：约 13:36（第一轮桌面/移动探测）。**状态**：已由 lead 修复（13:41–13:47，`holdSpin`/`is-holding`），QA 已回归通过。
- **复现（修复前）**：空闲 100 金币、底注 10 → 强制 `coin3` 转动 → 彩金 30 → 在「收下彩金」按钮上快速双击（或两次 60ms 间隔的鼠标点击 / 移动端 50ms 两次触摸）。
- **期望**：只收下一次：coins 120、totalWon 30、spins 1、idle；第二次点击被忽略。
- **实际（修复前）**：第一次收下后「转动命运」按钮出现在同一坐标，第二次点击命中它 → 额外扣 10 金币并开转：coins 110、spins 2、pot 30（或转出凶格直接爆仓：coins 110、totalWon 30、idle，banner「空门 · 底注打水漂」）。移动端同样复现。
- **修复**：收下后 `holdSpin(320)`、关闭弹层后 `holdSpin(300)`：`#btn-spin` 保持可见但 `disabled` + `is-holding`（title「筹码刚落袋，稍等片刻再开下一局」），滚轮点击 / 按钮点击在该窗口内被忽略；键盘 Space 仍允许立即下一转；Playwright 真实 click 自动等 enabled。
- **回归证据（最终运行）**：`EDGE-04`（桌面两次 55ms 间隔点击）、`MOBILE-04`（并发两次真实触摸，页面内 `pointerdown` 间隔 ≤300ms）均只产生 1 次收下、spins=1、coins=120、totalWon=30；`EDGE-03` 验证按住期间 `disabled+is-holding`、滚轮与按钮点击均被忽略、约 320ms 后恢复；`HELP-04` 验证关闭帮助弹层后同样进入按住态。移动端万人弹层关闭按钮与「转动命运」位置重叠，`MOBILE-07` 连点两次关闭后 spins 保持 2、无额外下注。
- **残余风险**：极慢设备上若第二次物理点击发生在 320ms 之后，会被视为一次正常的新转动（设计如此）；320ms 窗口经 lead 与 QA 实测足够覆盖常规双击（Playwright 串行两次 tap 往返约 475ms，因此移动端回归用并发触摸 + 页面内间隔验证）。

### D2（低 · 已修复并验证）关闭 help/settings/confirm/offline 后的 300ms 按住未渲染到「转动命运」按钮

- **发现时间**：约 13:45（`closeOverlay()` 设置了 `holdSpin(300)` 但未 `renderAll()`；滚轮点击有 `holdSpinUntil` 检查，按钮点击无）。
- **复现（修复前）**：空闲 → 打开规则 → 点 X 关闭 → 立刻读 `#btn-spin.disabled === false`、无 `is-holding`，立即点击会直接开转（victory 关闭因 handler 调用了 `renderAll()` 所以正常）。
- **实际影响**：低。核查 5 个视口下各关闭按钮与「转动命运」按钮坐标均不重叠（唯一重叠的移动端胜利关闭按钮走 `renderAll` 路径），未发现真实误触向量；仅与修复说明「关闭任意弹层均 disabled」不一致。
- **修复**：lead 在 13:47 让 `closeOverlay()` 在 `holdSpin(300)` 后调用 `renderAll()`。
- **回归证据**：`HELP-04`：程序化点击关闭帮助后同步读取 `#btn-spin.disabled=true`、`is-holding`、title 含「稍等」；按住期间点击 `#btn-spin` 不产生转动；随后自动恢复 enabled。

### D3（中 · lead 发现并修复，QA 回归）自动转盘存档丢失 `autoSpin=true`

- **发现者**：lead 边缘探测（13:50）。**状态**：已修复（`finishOutcome` 落地即 `saveNow(false)`；`scheduleSave` 在 spinning 时延后重试；`toggleAuto` 立即保存）。
- **修复前问题**：`debug.fast` 下自动转盘存档定时器常在 `spinning` 阶段触发被跳过，刷新后可能恢复成旧存档（`autoSpin=false`），自动转盘不续跑。
- **回归证据**：`AUTO-03`：开启自动 → 运行中 localStorage 出现 `autoSpin=true` 存档 → 刷新 → 标题「继续上一局」→ 继续后 `autoSpin=true` 且自动续跑（spins 增加 ≥2、pushes 0），点按钮关闭后 spins 停止；`AUTO-01/02` 覆盖正常自动、自动收下、不押注、低金币救济；`EDGE-05` 覆盖旋转中刷新回退到最近稳定存档。

### 3.1 测试脚本自身的修正（非游戏缺陷，供复跑者参考）

首轮/次轮冒烟曾出现若干 FAIL，排查后**全部是 QA 脚本的期望或采集方式问题**，游戏行为与 lead 的独立复现一致；已在 `tools/smoke.mjs` 中修正并注明原因：

| 现象 | 根因 | 修正 |
|---|---|---|
| 首次加载报字体请求 `ERR_ABORTED` | `openPage` 先 `goto` 再 `reload`，中断了首次加载中的字体请求 | 新 `BrowserContext` 的 localStorage 本为空，不再 clear+reload；仅离线用例用 `addInitScript` 预置存档 |
| 字体加载断言 `loaded>10` 失败（14:12 字体子集化后） | 34 个分片字体改为 3 个 woff2，且由 JS 首屏后注入 | 轮询等待 3 族（Cinzel/ZCOOL/Noto Sans SC）loaded，断言 `≥3` |
| 轮盘 canvas 采样全透明 | 标题屏不绘制轮盘（`wheel.draw` 仅在 game 屏） | 像素检查移到进入游戏空闲态后（432×432 内部画布，非透明像素约 81%、抽样颜色数百种，非纯色） |
| SHOP-06 期望 1.45/s，实测 2.25/s | `catIncome` 按「最高已解锁底注」(VIP 档位 = 50)，不是当前选中的筹码(10) | 期望改用 `VIP_TIERS[vipLevel].stake` 计算（2×0.9×1.25=2.25） |
| SHOP-08 期望「还差 272」实测「还差 271」 | 金币归零后招财猫(2 级, 2.25/s)被动进账 1 金币，且旧购买 toast 仍在 `#toast-region` | 从 toast 解析 shortfall，允许比标价少 ≤4；仅断言 banner 未变、等级/VIP 未变 |
| SHOP-09 期望 coins 30000，实测更高 | 上一项测试遗留 `cat=2`；VIP5 下猫收入 501/s，`setCoins(30000)` 后几百 ms 就漂移 | 该用例显式 `setFamiliars({ cat: 0, fox: 9, lantern: 9 })`；并验证 disabled 卡的 JS click 不改变 coins/等级 |
| SAVE-05 找不到「重新开席」toast | 确认重开(toast「午夜嘉年华开席——这一次，命运换你坐庄。」)与胜利重开(toast「重新开席——…」)文案不同 | 改匹配「命运换你坐庄」 |
| `CFG` / `UP` / `expCoinPot` 在 `page.evaluate` 内未定义 | node 侧符号被写进浏览器上下文 | 改为字面量或通过 `evaluate` 参数传入；`expCoinPot` 提升为顶层常量 |
| 移动端双击收下在自动化里变成两次转动 | Playwright 单次 `touchscreen.tap` 往返 ~200ms，串行两次 tap 间隔约 475ms，已超过 320ms 防误触窗口（并非游戏回归） | 并发发送两次真实触摸，并在页面内用 `pointerdown` 记录实际间隔（≤300ms）；`MOBILE-04` 实测间隔 ≈0–1ms，仅 1 次收下/1 次转动 |
| SAVE-05 焦点偶发仍在 `btn-start` | rAF 聚焦尚未完成就读取 | 增加「焦点进入 confirm 弹层」的显式等待，再断言 `activeElement === btn-cancel-reset` |

> 说明：单次运行中这些断言失败时，游戏本身的对应行为（商店无扣款、等级不变、弹层行为等）经 lead 独立复现与 QA 二次定向探测均为正确；修正仅涉及测试期望与等待方式，未改动任何游戏源码。

### 其他通过的小修复 / 观察（非阻塞）

| 项 | 来源 | 状态 / 验证 |
|---|---|---|
| 移动端自动转盘开关 152×22 偏小 | QA 首轮实测 | lead 14:07 前调整为 155×32；`MOBILE-02` 实测 `auto:"155x32"`、minDim=32；首屏仍容纳（actions 至 y665，helper 至 y697） |
| 保存后标题视觉顺序（继续在前）与 DOM 顺序（重新开席在前）不一致，Tab 先到「重新开席」 | QA 首轮发现（低） | lead 13:47 调整 DOM 顺序为 continue→start→rules；`SAVE-02` 校验 continue 主按钮 class/order -1 且位于 start 之前、均在首屏 |
| 角色/关卡图标等 7 个必需美术文件在 QA 首轮缺失 | 进行中状态 | 13:37–13:38 全部补齐；`LOAD-03` 15/15 通过；`icon-auto`/`icon-flame` 可选引用已移除，静态构建 0 个 404 |
| 静态构建下 `icon-auto.svg` / `icon-flame.svg` 404（可选资源） | QA 首轮 | lead 移除 `art.js` 中可选引用；`LOAD-01/03` 0 失败请求 |
| `#round-status` 文本出现「金币 ×3！。彩金…」双标点 | QA 观察（极低，仅读屏） | 未改；为 `setBanner` 拼接 `${title}。${sub}` 与标题自带「！」叠加；不影响功能，可后续润色 |
| 1024×768 标题屏垂直滚动 5px（docH 773 vs 768） | QA 观察（低） | 无横向溢出，CTA/规则/步骤均在首屏；未改 |
| 自动转盘锁定时 `aria-disabled=true` 而非 `disabled`（仍可点击弹提示） | 设计如此 | 真实点击会显示「先转到发条兔…」提示；注意 Playwright 会把 `aria-disabled=true` 视为 disabled（回归脚本对该次点击用 `force:true`，真实用户点击不受影响） |

---

## 4. 截图（`shots/`）

| 文件 | 内容 |
|---|---|
| `desktop-title.png` | 1440×900 标题屏（无存档：入席开赌主按钮、纹章、规则入口） |
| `desktop-idle.png` | 1440×900 进入游戏后的空闲态（轮盘、三栏、首屏全控制） |
| `desktop-decision.png` | 1440×900 强制 `coin3` 后的决策态（pot 30、收下/押上） |
| `desktop-push-win.png` | 1440×900 押上翻倍成功（pot 60、streak 1、pips） |
| `desktop-push-fail.png` | 1440×900 押上失败归零（banner「归零 · 彩金被命运吞没」） |
| `desktop-jackpot.png` | 1440×900 命运之眼命中（pot 521、池重置 40） |
| `desktop-help.png` | 1440×900 规则弹层（16 行轮盘一览 + 概率） |
| `desktop-settings.png` | 1440×900 设置弹层（音效/音乐/减少动效/重置档案） |
| `desktop-save-title.png` | 1440×900 有存档标题（继续上一局主按钮 + 重新开席次按钮 + 摘要） |
| `desktop-victory.png` | 1440×900 百万达成弹层（统计 1,004,000 / 9,000 / 5,000 / 0 连翻 / 1 / 0） |
| `mobile-title.png` | 390×844 标题屏首屏 |
| `mobile-idle.png` | 390×844 空闲态首屏（转盘 + 首屏可点「转动命运」） |
| `mobile-decision.png` | 390×844 决策态（收下/押上在首屏） |
| `mobile-help.png` | 390×844 帮助弹层（370×776 适配） |
| `mobile-saved-title.png` | 390×844 有存档标题（继续主按钮 + 重新开席） |
| `mobile-victory.png` | 390×844 百万达成弹层（370×623） |
| `mobile-offline.png` | 390×844 离线收益弹层（370×344，+2,924） |
| `tablet-1024x768-idle.png` | 1024×768 空闲态 |
| `tablet-768x1024-idle.png` | 768×1024 竖屏平板空闲态（升级网格修复后） |
| `landscape-844x390-idle.png` | 844×390 横屏空闲态（两栏舞台、首屏可点） |
| `landscape-844x390-decision.png` | 844×390 横屏决策态（收下/押上在首屏） |

说明：本环境模型**无法查看图片内容**，截图仅作为交付证据与人工复核素材；布局/视觉断言全部来自 DOM 几何、计算样式、像素采样与状态读数。`shots/` 中除上表 21 张 QA 截图外，另有 lead 的展示用 `showcase-*.png`（13:44–13:45 生成，非本次 QA 产物）以及本次逐条结果 `smoke-summary.json`。

---

## 5. 覆盖对照（任务要求 → 用例）

| 任务要求 | 对应断言（节选） |
|---|---|
| 首次加载：标题可见、无控制台/页面错误、美术全部加载 | `LOAD-01/02/03/04`、`LOAD-09` |
| 开始→游戏、1440/1024 无溢出、关键控件可见 | `GAME-01`、`LAY-1440x900-*`、`LAY-1024x768-*`、`LAY-768x1024-*` |
| 强制结果：金币→决策→收下 | `CORE-01/02` |
| 押上翻倍 / 押上失败归零回空闲 | `PUSH-01/02/03` |
| 逢凶化吉（override + 凶格） | `RESCUE-01/02`、`PUSH-05` |
| 召唤升级与效果 | `SUMMON-01…05`、`PUSH-06` |
| 命运之眼奖池+2×底注+重置 | `JACKPOT-01/02/03` |
| 封顶自动收下 | `PUSH-04` |
| VIP 解锁/新底注可选 | `SHOP-01/02/10` |
| 镀金/护符/香火 等级/效果/价格 | `SHOP-03/04/05/06/07` |
| 买不起反馈 / 满级 | `SHOP-08/09` |
| 自动转盘：多次转、自动收下、不押注、关闭 | `AUTO-01/01b` |
| 存档/继续、摘要、重新开席确认、设置重置、决策持久 | `SAVE-01…07` |
| 离线收益（2h、封顶、不计 totalWon、<30s） | `OFFLINE-2h`、`OFFLINE-10h`、`OFFLINE-SHORT`（+ 各自 CLOSE/FOCUS） |
| 百万达成：结算触发、统计、关闭、重开确认、won 持久 | `VICTORY-01/02/03`、`MOBILE-07` |
| 规则：16 行、X/Esc/遮罩关闭、焦点 | `LOAD-08`、`HELP-01/02/03/04` |
| 设置开关持久、顶栏音效、快捷键 | `SET-01…04`、`KEY-01…07` |
| 移动端：无横向溢出、首屏可转、决策适配、弹层适配/关闭、触摸尺寸 | `LAY-390x844-*`、`MOBILE-01…08` |
| 横屏/平板无溢出、首屏可转 | `LAY-844x390-*`、`LAY-1024x768-*`、`LAY-768x1024-*` |
| 可访问性：名称、progressbar、aria-live、焦点、图标按钮、标题 | `A11Y-01…09`、`HELP-01/02`、`SAVE-05`、`OFFLINE-*-FOCUS` |
| 美术：15 文件 200/引用/渲染；轮盘 canvas 非空像素 | `LOAD-03/04/05` |
| 边界：决策中刷新、双击转动、禁用按钮、弹层中重置、0 金币救济、自动低金币 | `EDGE-01…09`、`SAVE-07`、`AUTO-02`、`MOBILE-04` |

---

## 6. 未覆盖 / 残余风险

1. **视觉与音频审美无法由 QA 模型判定**：模型无图像输入，未对截图做主观审美评审；音频仅验证 `getAudioState()` 状态（unlocked/running/musicPlaying/静音联动）与无异常，未试听音质与音量平衡。
2. **数值/节奏平衡**：由 balance 负责人用 `tools/sim.mjs` 校准（`docs/BALANCE.md`）；QA 仅独立按公式核对单步结算与离线/封顶/满级数值，不重新模拟 1000 局时长曲线。
3. **实时网络与 GitHub Pages 子路径**：本地静态快照与 dev server 均验证；线上 Pages 的子路径/缓存/弱网加载耗时不在本次浏览器自动化内（lead 另测线上：desktop 首屏 ~3.7s / mobile ~7.9s、3 个 woff2 延后加载、0 坏请求/0 控制台错误、双击与自动续跑均正常；QA 本地未直接连公网复测）。
4. **HMR 干扰**：源码仍被编辑时，Vite dev（5173）会触发整页刷新，可能让长流程用例中出现状态重置；最终冒烟在 14:12:52 冻结源码重建的快照（与部署构建同哈希 `index-CSucYid3.js` / `index-BI4V7-UX.css`）上完成。`tools/smoke.mjs` 支持任意 base，部署后可直接对线上地址复跑（注意线上可能缺少 `window.__FATE__` 调试接口以外的差异，但该接口在构建中保留）。
5. **字体裁剪的罕见符号回退**：14:07 起字体改为 813 字子集自托管，`↺`、`✦`、`·` 等极少数装饰符号使用系统回退；本次只验证三族字体加载与布局无溢出，未逐像素比对字形差异。
6. **真实设备触控时延**：移动端回归使用 Chromium 触屏仿真（`isMobile/hasTouch`，`deviceScaleFactor=2`）；真实 Android/iOS 的 300ms 双击窗口与滚动惯性未在真机测。
7. **测试稳定性**：脚本对动画有少量固定等待（弹层入场、防误触窗口、toast），在极端负载机器上可能变慢；`openPage` 用独立 context 保证清洁存档，离线用例通过 `addInitScript` 预置 `lastSeen`（避免 `pagehide` 覆盖）。本次运行 FAIL=0。
8. **非目标的“低”观察**：`#round-status` 双标点、1024×768 标题 5px 垂直滚动，见第 3 节；均不影响功能与验收。

---

## 7. 签核

- 功能：核心循环（转→决策→收下/押上→爆仓/封顶/大奖/召唤）、商店/VIP、自动转盘、存档/离线/百万达成、重开/重置、帮助/设置/键盘全部通过；无阻塞或高严重度缺陷。
- 布局：1440×900 / 1024×768 / 768×1024 / 844×390 / 390×844 无横向溢出，首屏可转/决策按钮可点；弹层与触摸尺寸达标。
- 资源：15/15 美术、3/3 字体子集加载成功；静态构建 0 个 4xx/失败请求、0 个控制台错误、0 个页面异常。
- 已知缺陷：D1（中）、D2（低）、D3（中，lead 发现）均已修复并在本次最终构建上回归通过；无未关闭的阻塞项。

**PASS（可部署）** — QA `qa`，2026-12-17 14:31（Asia/Shanghai）
