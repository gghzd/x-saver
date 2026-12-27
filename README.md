# X Saver

![X Saver](docs/banner.svg)

<p>
  <img alt="version" src="https://img.shields.io/badge/version-0.4.5-1d9bf0?style=flat-square" />
  <img alt="license" src="https://img.shields.io/badge/license-MIT-00ba7c?style=flat-square" />
  <img alt="manifest" src="https://img.shields.io/badge/Manifest-V3-0f172a?style=flat-square" />
  <img alt="chrome" src="https://img.shields.io/badge/Chrome%20%2F%20Edge-%E2%89%A5120-4285F4?style=flat-square" />
  <img alt="unit tests" src="https://img.shields.io/badge/unit%20tests-61%20passed-00ba7c?style=flat-square" />
</p>

把 X（Twitter）上的单条推文、长推文与 X Article 一键保存为本地 **Markdown**：正文、图片、视频、引用推文全部落盘，附件统一放进 `附件/` 目录；保存成功后还可以把链接、保存时间与互动数据自动同步到**飞书多维表格**。

纯原生 ESM JavaScript 的 Chrome / Edge Manifest V3 扩展，**无需构建、无运行时依赖**，除了你自己配置的飞书 API 外不经过任何第三方服务器。

> 由「刚刚好知道」的 **刚刚好（Gavin）** 折腾并维护 · 用 AI，做点以前做不到的事。

## 功能特性

- **一键保存**：推文操作栏末尾「存 MD」+ 页面右下角常驻悬浮按钮「保存为 Markdown」。按钮状态实时反馈（保存中 / 已保存 / 部分成功 / 需要授权 / 失败），气泡直接写出保存路径或失败原因。
- **内容齐全**：
  - 正文：长推文（`note_tweet`）优先，展开 `t.co` 外链，去掉媒体占位链接
  - 图片：自动取 `name=orig` 原图
  - 视频 / GIF：按清晰度上限选 mp4 最高码率；仅 HLS 或受限视频退化为封面图 + 原帖链接
  - 引用推文：正文后以引用块写出，引用媒体以 `q01_` 前缀存入 `附件/`
- **X Article 长文页**：标题、正文小标题 / 列表 / 引用 / 粗体 / 斜体 / 行内代码 / 链接 / 代码块转 Markdown，内嵌图片存入 `附件/`。
- **保存到本地任意目录**：基于 File System Access API，目录句柄存 IndexedDB；浏览器重启后通过弹窗或独立授权窗口点一下即可恢复并自动续存刚才那条。
- **幂等且省心**：重复保存同一条推文会跳过已存在附件、仅更新 `.md`；附件并发下载、瞬时失败重试、可设视频大小上限，流式写入避免大文件占内存。
- **飞书多维表格同步（可选）**：14 列字段映射可配置，按推文 ID 查重（已存在则更新，否则新增）；`tenant_access_token` 本地缓存；瞬时错误立即重试，仍失败进入待重试队列并由定时器每 5 分钟自动重试。
- **所有参数可配置**：目录与文件名模板（带实时预览）、内容开关、清晰度、下载并发 / 重试、链接样式（Markdown / Obsidian `![[...]]`）、frontmatter、标题截断、飞书凭证与字段映射……修改后自动保存立即生效。
- **可诊断**：弹窗 / 设置页内置页面注入诊断（内容脚本与拦截桥状态、推文容器与按钮注入统计、GraphQL 命中数、最近保存、飞书状态与队列），支持一键复制或导出 JSON。

## 截图

| 页面内一键保存 | 工具栏弹窗（最近保存 + 飞书状态 + 诊断） |
| :---: | :---: |
| ![保存效果](docs/screenshots/save-on-page.png) | ![工具栏弹窗](docs/screenshots/popup.png) |

![设置页 · 飞书多维表格同步](docs/screenshots/options-feishu.png)

> 以上截图由自动化测试环境生成：页面截图为本地 mock 演示数据（非真实 X 界面），弹窗与设置页为扩展真实界面。

## 安装（加载已解压扩展）

**环境要求**：桌面版 Chrome 或 Edge 120 及以上（依赖 `showDirectoryPicker`、Offscreen Document）。Firefox / Safari 不支持。

```bash
git clone https://github.com/gghzd/x-saver.git x-saver
```

1. 打开 `chrome://extensions`（Edge 为 `edge://extensions`），打开右上角「开发者模式」。
2. 点「加载已解压的扩展程序」，选择本仓库的 `extension/` 目录。
3. 把 X Saver 图标固定到工具栏，点图标 →「打开设置与自检」→「选择本地文件夹」，选一个用来存 Markdown 的目录（目录可在设置页随时更换）。
4. 打开任意 X 推文页面即可看到「存 MD」与右下角悬浮按钮。

> 不需要运行测试服务也能正常保存；测试服务仅用于自动化测试与 M0 自检。

## 使用

### 保存推文 / 长文

- **推文详情页**：右下角「保存为 Markdown」保存当前主推文；主推文操作栏末尾的「存 MD」也只保存该条。
- **时间线 / 主页 / 搜索页**：每条推文各有自己的「存 MD」；悬浮按钮保存最靠近屏幕中央的那条。
- **X Article 长文页**（`x.com/<作者>/article/<id>`，以及新版挂在 `x.com/<作者>/status/<id>` 下的文章阅读页）：阅读区顶部出现「存 MD」，右下角同样有悬浮按钮。
- 保存完成后，按钮变绿「已保存」，气泡显示保存到的目录与文件名、附件新写入 / 跳过数量；若飞书同步失败也会在气泡里提示（已写入 / 已更新 / 失败原因 / 已加入重试队列）。

### 首次或浏览器重启后的目录授权

Chrome / Edge 不允许目录写权限跨浏览器会话持久化。重启后第一次点保存时，扩展会弹出一个独立小窗口，点「恢复授权并继续保存」并在系统弹窗点「允许」，即可自动继续保存刚才那条推文。若小窗口没弹出，点工具栏图标，弹窗里同样有「恢复目录授权」按钮。

### 输出结构

默认保存为 `<保存目录>/<日期>_<作者handle>_<推文ID>/<同名>.md` + 附件目录：

```
2026-12-23_demo_x_1900000000000000001/
├── 2026-12-23_demo_x_1900000000000000001.md
└── 附件/
    ├── 01_photo1.png
    └── 02_photo2.jpg
```

生成的 Markdown 示例（节选）：

```markdown
---
title: "把一条推文的正文、图片和视频一键存成 Markdown…"
source: "https://x.com/demo_x/status/1900000000000000001"
author: "Demo Author"
handle: "@demo_x"
published: "2026-12-23T04:30:00.000Z"
saved: "2026-12-23T05:10:00.000Z"
likes: 1237
retweets: 255
replies: 61
bookmarks: 1488
views: 128000
type: "tweet"
---

# 把一条推文的正文、图片和视频一键存成 Markdown…

把一条推文的正文、图片和视频一键存成 Markdown，附件全部放进 附件/ 目录……

![图像](附件/01_photo1.png)
![图像](附件/02_photo2.jpg)
```

引用推文会追加 `> **引用推文** @handle（作者） · 原帖链接` 及引用正文 / 媒体。

## 飞书多维表格同步（可选）

### 1. 创建飞书应用

1. 在[飞书开放平台](https://open.feishu.cn/)创建「企业自建应用」，记下 **App ID** 与 **App Secret**。
2. 在应用的「权限管理」中开通 `bitable:app` 权限，然后**创建版本并发布**（修改权限后必须重新发布才生效）。

### 2. 给应用表格的编辑权限

1. 新建一个多维表格，打开表格右上角 **「···」→「更多」→「添加文档应用」**，搜索上面的应用并设为 **「可编辑」**（若开启了高级权限，需要设为「可管理」）。
2. 从表格 URL 中取两个值：`https://xxx.feishu.cn/base/<app_token>?table=<table_id>`。

> 只读或未添加应用时，读表可能成功但写入会报 `91403 Forbidden`。插件会针对该错误码直接提示权限排查步骤。

### 3. 建好列

按下表在多维表格里建列（列名可在设置页「字段映射」里改成你自己的列名，留空则该列不写）：

| 列名 | 推荐类型 | 内容 |
|---|---|---|
| 标题 | 文本 | 推文首行 / 文章标题（按标题最大长度截断） |
| 作者 | 文本 | 作者显示名 |
| 账号 | 文本 | `@handle` |
| 链接 | 文本 | 原帖 URL（Article 为 `/article/` 链接） |
| 发布时间 | 文本（或「日期」+ 时间戳模式） | 推文发布时间 |
| 保存时间 | 文本（或「日期」+ 时间戳模式） | 保存时刻 |
| 点赞 / 转发 / 回复 / 收藏 / 浏览 | **数字** | 互动数（0 也写） |
| 类型 | 文本 | `tweet` 或 `article` |
| 推文ID | 文本 | 去重键，**不要改名或清空映射** |
| 本地路径 | 文本 | 保存到的目录名 / 文件名 |

> 时间列默认写入 ISO 文本（对应「文本」列）；如果你的时间列建成「日期」列，请在设置页把「发布时间 / 保存时间写入格式」切到「毫秒时间戳」。

### 4. 在扩展里配置并测试

1. 设置页 →「飞书多维表格同步」→ 勾选「保存成功后同步一条记录到飞书多维表格」。
2. 填入 App ID、App Secret、`app_token`、`table_id`。
3. 点 **「测试连接与字段」**：会校验凭证、确认表格可读、列出缺失的列，并提示数字 / 日期列类型不匹配。
4. 之后每次保存成功后自动同步；气泡、弹窗、设置页都会显示结果。同步失败时可在弹窗或设置页点「立即重试队列」，扩展也会通过 `chrome.alarms` 每 5 分钟自动重试。

## 配置项一览

全部项都在设置页可视化编辑并自动保存，这里只列主要项（默认值）：

| 分类 | 设置 | 默认 | 说明 |
|---|---|---|---|
| 存储 | `folderTemplate` | `{date}_{handle}_{id}` | 每条帖子的文件夹名模板 |
| | `mdNameTemplate` | `{date}_{handle}_{id}` | Markdown 文件名模板（可省略 `.md`） |
| | `attachDirName` | `附件` | 附件目录名 |
| | `attachNameTemplate` | `{seq}_{key}.{ext}` | 附件文件名模板 |
| | `skipExisting` | `true` | 重复保存跳过已存在附件 |
| 内容 | `saveImages` / `saveVideos` | `true` | 是否下载图片 / 视频与 GIF |
| | `maxVideoHeight` | `1080` | 视频清晰度上限（`0` 不限制） |
| | `saveQuotes` / `saveQuoteMedia` | `true` | 保存引用推文 / 引用内媒体 |
| | `linkStyle` | `markdown` | `markdown` 或 `obsidian`（`![[附件/…]]`） |
| | `includeFrontmatter` / `includeStats` | `true` | 写入 YAML frontmatter / 互动数 |
| | `maxTitleLength` | `100` | 标题最大长度（字符） |
| 下载 | `downloadConcurrency` | `2` | 附件并发下载数（1–4） |
| | `downloadRetries` | `1` | 单个附件瞬时错误重试次数（0–5） |
| | `maxVideoBytes` | `0` | 单个视频大小上限（MB，`0` 不限制） |
| 飞书 | `feishuEnabled` | `false` | 是否开启同步 |
| | `feishuAppId` / `feishuAppSecret` | — | 自建应用凭证（只保存在本机） |
| | `feishuAppToken` / `feishuTableId` | — | 多维表格 `app_token` / `table_id` |
| | `feishuRetries` | `3` | 同步失败时立即重试次数（0–5） |
| | `feishuDateMode` | `text` | `text`（ISO 文本）或 `timestamp`（毫秒时间戳） |
| | `feishuFieldMap` | 见上表 | 14 项字段映射 |

**模板占位符**：文件夹名 / 文件名模板可用 `{date}` `{handle}` `{id}` `{title}` `{slug}` `{author}`；附件模板额外可用 `{seq}` `{n}` `{key}` `{ext}`。重名自动追加 `-2` 去重。

## 隐私与权限

- **只有两个网络出口**：下载 X 的图片 / 视频（`pbs.twimg.com`、`video.twimg.com` 等），以及在你开启飞书同步后调用飞书开放平台 API（`open.feishu.cn`）。
- **凭证只存在本机**：飞书 App Secret 保存在 `chrome.storage.local`，只用于获取 `tenant_access_token` 并直连飞书官方 API，不会发送到任何其他地方。
- **文件只写入你选择的目录**：保存位置由你通过系统目录选择器指定，扩展只拥有该目录的写权限，且跨会话需你手动恢复授权。
- **权限用途**：
  - `storage` / `unlimitedStorage`：保存设置、token 缓存、待重试队列与历史保存记录
  - `offscreen`：在后台文档中执行下载与流式写盘
  - `scripting`：弹窗与设置页对当前 X 标签页做注入诊断
  - `alarms`：每 5 分钟重试飞书同步队列
  - 站点权限：`x.com`、`twitter.com`（读取页面与注入按钮）、`pbs.twimg.com` 等（下载媒体）、`open.feishu.cn`（飞书 API）、`127.0.0.1`（仅本地测试服务用）

## 工作原理

![架构](docs/architecture.svg)

1. **内容脚本**（`content.js` + MAIN world 的 `bridge.js`）负责注入保存按钮、拦截页面 GraphQL 响应缓存推文数据；拦截不到时用 DOM 兜底提取正文 / 作者 / 时间 / 媒体 / 互动数。
2. **后台 Service Worker**（`background.js`）接收保存请求，检查目录授权，生成 Markdown 与附件清单，交给 Offscreen 文档写盘；写盘成功后按需同步飞书。
3. **Offscreen 文档**（`offscreen.js`）并发下载附件（自动重试、流式写入、大小上限），通过目录句柄写入 `<文件夹>/<同名>.md` 与 `附件/`。
4. **飞书同步**（`shared/feishu.js`）负责字段映射、token 缓存、查重 → 更新 / 新增，以及错误分类（可重试 / 不可重试）。

## 开发与测试

```bash
npm install

# 纯 Node 单元测试（不需要浏览器）
npm run test:m1       # 归一化 / Markdown / 模板 / 开关 / Article，25 项
npm run test:m3       # 飞书同步：字段映射 / token / 去重 / 错误分类 / 权限报错 / 连接测试，43 项
npm test              # 以上两个一起跑

# 端到端验证（需要本机安装 Edge 或 Chrome；可用 CHROME_BIN 指定浏览器路径）
npm run verify:m0     # M0 自检：目录句柄 / 流式写盘 / 幂等 / 部分失败，13 项 + 7 项当前目录试写
npm run verify:m1     # M1：按钮注入 / 两种保存路径 / 改版页面 / X Article（含 /status/ 形式）/ 弹窗，40 项
npm run verify:m3     # M3+M4：设置页自动保存 / 预览 / 重置 + Mock 飞书全流程，25 项
```

说明：

- 端到端验证用 Puppeteer 加载真实扩展（headless），通过请求拦截构造本地 mock X 页面与 mock 飞书开放平台，**不访问真实 X / 飞书**；三个 `verify:*` 脚本都会自动启动测试服务。
- 可选的 GitHub Actions 单元测试工作流在 `docs/ci-workflow.yml`：复制到 `.github/workflows/ci.yml` 即可在 push / PR 时自动跑 `test:m1` 与 `test:m3`（通过网页端添加该文件，或使用带 `workflow` 权限的 token）。
- 默认端口 `8787` 被占用时可用 `--port 8791` 指定；`--headed` 可看到界面；结果写入 `docs/*-report.json`。
- 测试媒体服务首次启动会自动生成 24MB 占位视频 `server/media/clip.mp4`（已列入 `.gitignore`）。
- 真实环境验收清单与诊断工具见 [`docs/m1-checklist.md`](docs/m1-checklist.md)、[`docs/m3-checklist.md`](docs/m3-checklist.md)、[`docs/diagnose-x-dom.js`](docs/diagnose-x-dom.js)；录制真实 X 响应的说明见 [`docs/capture-fixtures.md`](docs/capture-fixtures.md)。

## 已知限制

- **新版 X 直开推文页走 DOM 兜底**：直接打开推文详情页时页面为服务端渲染，拦截桥常常收不到 `TweetDetail`，此时：视频退化为封面图 + 原帖链接，引用推文只保存主帖。从时间线点进推文（SPA 跳转）通常能拦截到 GraphQL，可完整保存视频与引用。
- **X Article 图片位置**：v0.4.4 起正文图片/视频按原文位置内联输出，v0.4.5 增加页面 DOM 顺序兜底（图片不在 `longform-atomic` 块里也插回原段落之间）；仅在完全找不到位置信息时，才会统一追加到正文末尾。已在真实 X 长文（`/status/<id>` 形式）验证通过。
- **视频格式**：仅保存 X 提供的 mp4 variant；HLS-only、受限或已删除视频退化为封面图 + 原帖链接。
- **重启授权**：浏览器重启后目录写权限必须由一次用户手势恢复（浏览器安全模型限制）。
- **定时重试**：由 `chrome.alarms` 约每 5 分钟触发；浏览器关闭期间不重试，下次启动后继续。
- **飞书去重**：依赖「推文ID」列的等值查询；若该列改名或清空映射会导致重复新增。自动化对 5 分钟定时触发只验证了入队 / 创建 alarm / 手动重试，未实际等待 5 分钟观察。
- **浏览器支持**：仅桌面版 Chrome / Edge 120+。

## 版本记录

见 [CHANGELOG.md](CHANGELOG.md)。当前版本 **v0.4.5**（2026-12-27）：X Article 正文图片/视频按原文位置内联插入（`content_state` 原子块 + 页面 DOM 顺序兜底，即使页面图片不再包在 `longform-atomic` 块里也能落回原段落之间）；v0.4.3 修复文章正文图片全部没保存的问题。

## 关注「刚刚好知道」

嗨，我是刚刚好（Gavin），一个喜欢折腾 AI 的 IT 从业者。

工作和生活中遇到问题，总喜欢先想想，这事儿 AI 能不能搞定？实在找不到趁手的工具，就自己做一个——X Saver 就是这么折腾出来的：把 X 上看到的推文和长文真正留在自己手里，顺手再归档到飞书。

如果你也在折腾 AI，欢迎来公众号「**刚刚好知道**」坐坐。这里会写：

- **AI 工具实测**：哪些真能省事，哪些只是看着热闹
- **应用实践**：工作与生活里用 AI 解决了什么问题，哪一步还得自己判断
- **踩过的坑**：我走过的弯路，你少走一点

**用 AI，做点以前做不到的事。**

希望我折腾过的东西，刚刚好对你有用。

<p align="center">
  <img src="docs/wechat-gzh.jpg" alt="微信公众号：刚刚好知道" width="240">
  <br>
  <sub>微信扫码关注「刚刚好知道」 · 公众号 ID：GGH_Know</sub>
</p>

| 联系方式 | 信息 |
| --- | --- |
| 公众号 | 刚刚好知道（ID：`GGH_Know`） |
| 商务合作 | qgp0407@foxmail.com |
| 交流微信 | `gghzd_gzh`（添加请备注来意，比如「X Saver」） |

也欢迎在 GitHub 提 [Issue](https://github.com/gghzd/x-saver/issues) 反馈问题、使用体验或想要的功能。

## 许可证

[MIT](LICENSE)

---

<sub>Made by 刚刚好（Gavin）·「刚刚好知道」· 用 AI，做点以前做不到的事。</sub>

