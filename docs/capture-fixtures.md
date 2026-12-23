# 录制 6 类真实 X 响应样本（供 M1 做解析与回归）

> 为什么需要你来做：开发环境访问不了 x.com / twimg.com，也没有你的登录态。样本只留在你本机，不含 Cookie/Token。
> 预计 10 分钟。Chrome 或 Edge 均可。

## 要录的 6 条

按帖子类型各找一条（可以是同一条帖子的不同部分，但建议 6 条不同帖子）：

| 编号 | 类型 | 建议特征 |
|---|---|---|
| 01 | 普通图文 | 1–2 张图片，含换行、链接、@提及、话题标签、emoji |
| 02 | 多图 | 3–4 张图片（最好含 png/jpg/webp 混合或敏感内容占位） |
| 03 | 视频 | 带 mp4 视频（最好能同时有 720p 和更高清晰度档位），时长 < 1 分钟 |
| 04 | GIF | 动图（X 会以 mp4 下发） |
| 05 | 引用推文 | 被引用帖也带图片或视频 |
| 06 | 长文 / 超长推文 | ① X Article（`x.com/<用户>/article/<id>`）一篇；② 或一条被折叠的超长推文（有“显示更多”）也可 |

## 方法一（推荐）：用 DevTools 保存 TweetDetail 响应

1. 用 Chrome/Edge 登录 `x.com`，打开 DevTools → **Network** 面板，筛选 `Fetch/XHR`，搜索框输入 `TweetDetail`。
2. 打开一条帖子详情页（点进推文，让地址栏是 `x.com/<user>/status/<id>`），Network 里会出现 `TweetDetail?variables=...` 请求。
3. 对该请求右键 → **Copy** → **Copy response**，保存为：
   `x-saver/fixtures/raw/01-text.json`（文件名用上表编号 + 类型）。
4. 对 6 类依次重复；其中 06 还需要：
   - 对于 Article：在打开长文时，Network 里搜 `Article` 或 `TweetResultByRestId`，把包含 `article_results` 的那条响应另存为 `06-article.json`；
   - 对于超长推文：保证 03 打开时详情页里该推文已展开，响应里会有 `note_tweet`。
5. 如果某类抓不到对应请求名：先把 Network 清空，再点开该推文详情页，看新增的 `graphql/<query>` 请求，找响应 JSON 里含 `"legacy"` 和 `"extended_entities"` 的那条即可。

保存后自检（每条都应满足）：

- [ ] 文件是合法 JSON，且包含 `data.threaded_conversation_with_injections_v2` 或 `data.tweet_result`（不同接口名字略有差异）。
- [ ] 能看到 `legacy.full_text`、`legacy.extended_entities.media`、`legacy.favorite_count` 等字段。
- [ ] **不包含** 你的 `auth_token`、`ct0` Cookie 或 `authorization` 请求头（Copy response 只含响应体，一般没有；提交前请扫一眼）。

## 方法二：用扩展的调试捕获（M1 实现后可用）

M1 会给拦截桥加一个“导出原始响应”的开关：打开帖子详情页后点扩展的“录制样本”，会把缓存的 GraphQL 响应存成 JSON。届时可直接用它补齐 06 长文类样本。

## 样本怎么用

- M1 写解析器（normalizeTweet）与 Markdown 生成器时，用这些样本做 fixtures 单测；
- 以后 X 改接口时，重录一遍就能做回归对比，不用靠猜。

## 录完告诉我

把 `fixtures/raw/` 下放好的文件名列给我（无需发内容），我会先用它们对齐字段路径，再开始 M1 的解析与渲染实现。
