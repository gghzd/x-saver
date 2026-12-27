# 更新日志

## v0.4.5 — 2026-12-27

- **文章图片原位内联增强（DOM 顺序兜底）**：v0.4.4 只识别 `longform-atomic` 块里的图片/视频，若真实 X 页面图片外层不是该结构（版式改版、懒加载结构变化），图片仍会全部堆到文末。现在未匹配到原子块的图片/视频，会按其在页面 DOM 中相对各段落的先后顺序插入对应位置：
  - 记录每个 Markdown 块对应的 DOM 元素，用 `compareDocumentPosition` 找到图片之后的第一个段落/标题/列表项并插在它前面
  - 图片本来就在原子块里时行为不变（优先走原子块）；完全找不到 DOM 节点的媒体仍在文末兜底
  - 去掉与文章标题重复的首块时同步对齐 DOM 索引
- 自动化：`verify:m1` 40/40（`/status/` Article 场景新增一张不在 `longform-atomic` 块内的图片，校验其落在第一段与列表之间、原子块图片落在列表与结尾段之间）、`test:m1` 25/25、`test:m3` 43/43
- **真实环境验收**：2026-12-27 在实际 X 长文（`x.com/renagonzaga/status/2136794692255703393`）重存确认，图片/附件已按原文位置插入，不再集中文末

## v0.4.4 — 2026-12-27

- **X Article 图片/视频按原文位置内联**：此前文章图片全部追加在 Markdown 文末，现在正文里的 `content_state` 原子块（图片/视频/图片组）位置会写入内联占位符，落盘时在该位置生成 `![alt](附件/xx.jpg)` / `[视频](附件/xx.mp4)`，附件序号按正文出现顺序编号：
  - GraphQL `content_state` 路径：解析 `atomic` 块里的 `MEDIA`/`IMAGE` 实体，按块顺序内联；未被任何块引用的 `media_entities` 仍保留在文末兜底
  - 页面 DOM 路径：`longform-atomic` 块内的图片/视频同样按位置内联，不再是全部堆到末尾
  - 非文章推文、纯文本文章、`saveImages=false`（远程链接）等行为不变
- 自动化：`test:m1` 25/25（新增内联位置断言）、`verify:m1` 40/40（DOM Article 与 `/status/` Article 均校验图片位于对应段落之间）、`test:m3` 43/43

## v0.4.3 — 2026-12-27

- **修复 X Article 正文图片一张都没保存**：文章 `media_entities` 的实际结构是 `{ media_id, media_info: { original_img_url, preview_image, variants } }`，旧代码只认推文媒体的 `type + media_url_https`，导致 `content_state` 里的图片块全部解析为空。现在：
  - 同时兼容 Article 新结构（`media_info.original_img_url` / 预览图 / `variants` 视频）与推文旧结构；`entity_map` 的 `media_items`、`mediaItems`、`mediaId`、`media_id` 都能匹配，图片 caption 写入 alt
  - `content_state` 块里没引用到（或字段名再变化）的 `media_entities` 图片自动兜底保留；只有 `plain_text` 的文章也会从 `media_entities` 取图
  - 修复「拦截到完整 ArticleEntity 后又被 DOM 全文分支覆盖」的问题：优先保留 `content_state` 全文与图片，并合并 DOM 提取的图片、按 URL 去重（`graphql+dom` 也合并两侧媒体）
  - DOM 兜底提取文章图片时优先取真实 http(s) 地址（`src` / `data-src` / `srcset` / `<picture><source>` / `background-image`），避免懒加载占位 `data:` 图导致漏图
- 自动化：`test:m1` 25/25（新增真实 Article 媒体结构解析、来源合并去重 2 项）、`verify:m1` 40/40、`test:m3` 43/43

## v0.4.2 — 2026-12-27

- **修复 X Article 只保存了第一段摘要**：发布在 `/status/<id>` 下的 X Article，推文 GraphQL 里 `article_results.result` 只有 `title` + `preview_text`（第一段摘要），完整正文没有拿到。现在：
  - 识别挂在 `/status/<id>` 下的文章阅读区（`twitterArticleReadView` / `twitter-article-title` / `longform-*`），按 Article 方式保存，并把 GraphQL 的统计、发布时间与 DOM 的完整正文合并（`source: "graphql+dom"`）
  - 解析 Article 的 `content_state`（Draft.js blocks + entity_map）为 Markdown（标题、段落、粗体/斜体/删除线/行内代码、链接、列表、引用、代码块、图片/分隔线/内嵌 Markdown），拦截桥也会捕获带完整正文的 `ArticleEntity` GraphQL 响应
  - 只能拿到摘要时不再假装成功：保存结果带 `warnings`，页面气泡提示「仅获取到文章摘要…」
- 自动化：`test:m1` 23/23（新增 preview-only 标记、content_state 转 Markdown、来源合并 3 项）、`verify:m1` 35/35（新增 `/status/` 下 Article 全文保存 4 项）

## v0.4.1 — 2026-12-23

- **修复视频封面 404 导致保存被标成失败**：新版 X 的视频封面为 `amplify_video_thumb/...?format=webp&name=medium`，此前统一换成 `name=orig` 后 webp 没有该尺寸会 404。现在：`toOrigUrl` / DOM 提取把封面 `format=webp` 归一到 `jpg`；下载遇到 403/404 时按 `format=jpg` → `name=orig/large/medium` → 裸路径 / `.jpg` 依次回退（`mediaFallbackUrls`）；封面文件名统一用 `.jpg`
- **「部分成功」不再误报成「保存失败」**：Markdown 已写入但个别附件失败时，后台 `ok=true + partial=true`；页面悬浮按钮显示「部分成功」、气泡显示「Markdown 已保存，但有 N 个附件失败」，弹窗/设置页同步显示部分成功
- **换推文后不再残留「已保存」**：
  - SPA 路由切换（`pushState` / 地址变化）时，悬浮按钮与气泡重置为初始状态
  - 内联「存 MD」按钮与推文 ID 绑定，React 复用 DOM 容器换成另一条推文时自动重置回「存 MD」
  - 悬浮按钮绑定当前推文：时间线滚动到别的推文、或在别的推文上保存/其它标签页保存，都不会把当前推文显示成「已保存」
- 自动化：`test:m1` 20/20（新增封面归一与兜底候选、DOM 封面文件名）、`verify:m1` 新增 5 项（封面回退成功、全部 404 部分成功、SPA 切换重置、DOM 复用重置、滚动目标变化重置）

## v0.4.0 — 2026-12-23

- **X Article 长文页支持**：打开 `x.com/<作者>/article/<id>`（或 `x.com/i/article/<id>`）时，在阅读区顶部注入「存 MD」，右下角同样显示悬浮按钮
- 提取文章标题、作者、发布时间、互动数与内嵌图片（存入 `附件/`）
- 正文小标题 / 列表 / 引用 / 粗体 / 斜体 / 行内代码 / 链接 / 代码块转为 Markdown；frontmatter `type: "article"`，`source` 保留 `/article/` 原链接
- 自动化：`test:m1` 18/18、`verify:m1` 31/31
- 文档：补充作者信息与公众号「刚刚好知道」关注方式（README 顶部署名与尾部）

## v0.3.2 — 2026-12-23

- 修正飞书 `Forbidden (91403)` / HTTP 403 的错误提示：不再误报成「字段名或字段类型」问题，改为给出权限排查指引（把应用加为多维表格的「可编辑」协作者；开启高级权限时需「可管理」；确认 `bitable:app` 已开通并发布版本）
- 该错误标记为不可重试，不进入待重试队列
- 设置页「测试连接与字段」成功时提示：该测试仅验证了可读权限，写入还需要「可编辑」权限

## v0.3.1 — 2026-12-23

- 已填写飞书配置但未勾选「启用同步」时，保存气泡与悬浮按钮明确提示「飞书同步未开启」，不再静默跳过
- 「测试连接与字段」读取列类型，对数字列 / 日期列不匹配给出 warnings
- 诊断导出新增：飞书配置摘要（不含 App Secret）、最近一次保存的同步结果、同步状态与待重试队列

## v0.3.0 — 2026-12-23

- **飞书多维表格同步**：保存成功后按推文 ID 查重 → 已存在则更新、否则新增；14 列字段映射可配置；`tenant_access_token` 本地缓存复用
- 瞬时错误（网络 / 5xx / 429 / 限流）立即重试，仍失败进入待重试队列，并由 `chrome.alarms` 每 5 分钟自动重试；设置页与弹窗展示状态并支持手动重试
- **完整设置页**：保存目录、模板实时预览、内容开关、清晰度 / 链接样式 / 标题长度、下载并发 / 重试 / 大小上限、飞书凭证与字段映射、测试连接、恢复默认、自检与诊断
- 页面气泡、弹窗与设置页均显示同步结果

## v0.2.4 — 2026-12-23

- 新增右下角常驻悬浮按钮「保存为 Markdown」（Shadow DOM，不依赖 X 的 React 渲染），带状态切换与结果气泡
- 内联「存 MD」改为蓝底白字胶囊；被操作栏 `overflow: hidden` 裁切时自动改挂到推文末尾
- 目录授权失效时自动弹出独立授权窗口，点「恢复授权并继续保存」后自动续存
- DOM 兜底增强：保留完整中文作者名、无 `<time>` 时解析中文/英文日期、按所属推文过滤嵌套回复避免互动数串号
- 自动化：`verify:m1` 27/27

## v0.2.3 — 2026-12-23

- 拦截桥保留最近 GraphQL 原始响应样本与元数据；弹窗与设置页支持「下载诊断样本」
- DOM 兜底不再依赖 `data-testid` / `<article>` / `<time>` 等结构

## v0.2.2 — 2026-12-23

- 推文容器三级识别（`article[data-testid=tweet]` → 含时间戳链接或 ≥3 类互动按钮的 `article` → 从时间戳永久链接向上爬）
- 操作栏两级识别；互动按钮按 `data-testid` + 中英文 `aria-label` 识别

## v0.2.1 — 2026-12-23

- 操作栏识别增加「从互动按钮向上爬容器」与「挂到推文末尾」两级兜底
- 弹窗新增页面注入诊断，可一键复制诊断信息

## v0.1.0 — 2026-12-23

- 首个可用版本（M0 + M1）：本地目录授权（File System Access API + IndexedDB 句柄持久化）、Offscreen 流式写盘、并发 / 重试 / 大小上限、幂等跳过
- 保存按钮注入、MAIN world 拦截桥（GraphQL 缓存）+ DOM 兜底、统一 Post 模型、Markdown 生成（frontmatter / 引用推文 / 视频选档 / Obsidian 链接样式）
- 工具栏弹窗：目录与权限状态、恢复授权并续存、最近保存预览
