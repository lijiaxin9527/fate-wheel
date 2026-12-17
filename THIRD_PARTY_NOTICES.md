# 第三方声明（Third-Party Notices）

《命运轮盘：百万召唤》的游戏代码、玩法、文案、SVG 美术与 WebAudio 音乐/音效均为本项目原创（由 Agent Teams 在本仓库内生成与迭代；无外部图片、音频或代码素材）。以下仅为随包分发的开源字体：

| 字体 | 用途 | 授权 | 来源包 |
|---|---|---|---|
| ZCOOL XiaoWei（站酷小薇体） | 中文标题 / 展示字 | SIL Open Font License 1.1 | `@fontsource/zcool-xiaowei` |
| Cinzel | 拉丁标题 / 数字 | SIL Open Font License 1.1 | `@fontsource/cinzel` |
| Noto Sans SC | 中文正文 / UI | SIL Open Font License 1.1 | `@fontsource/noto-sans-sc` |

字体文件已按本游戏实际用字做**子集化**（仅保留界面所需字符），转换为 woff2 后自托管于 `src/assets/fonts/`，仅用于界面排版；未修改字形设计。SIL OFL 1.1 全文见 `docs/licenses/`（`zcool-xiaowei-OFL.txt`、`cinzel-OFL.txt`、`noto-sans-sc-OFL.txt`），版权信息如下：

- https://github.com/google/fonts/tree/main/ofl/zcoolxiaowei
- https://github.com/google/fonts/tree/main/ofl/cinzel
- https://github.com/notofonts/noto-cjk

构建工具：Vite（MIT）、Playwright（Apache-2.0，仅开发/测试使用）。游戏运行时不依赖任何第三方 JS 库。

> 本作仅供娱乐。所有金币均为虚拟游戏货币，不涉及真实货币、充值、提现或任何形式的真钱赌博。
