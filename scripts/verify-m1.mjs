// M1 端到端验证：加载扩展 → 打开本地 mock X 页面（拦截请求模拟 x.com）→ 注入按钮 → GraphQL 路径保存 → DOM 兜底保存 → 校验 OPFS 落盘。
// 用法：node scripts/verify-m1.mjs [--port 8791] [--headed]
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const EXT_VERSION = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8')).version;
const args = process.argv.slice(2);
const HEADED = args.includes('--headed');
const PORT = Number(args[args.indexOf('--port') + 1]) || 8791;
const BASE = `http://127.0.0.1:${PORT}`;
const REPORT_PATH = path.join(ROOT, 'docs', 'm1-report.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const candidates = [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  const hit = candidates.find((p) => fs.existsSync(p));
  if (!hit) throw new Error('找不到可用浏览器，请设置 CHROME_BIN');
  return hit;
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'test-server.mjs'), String(PORT)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => reject(new Error('测试服务启动超时')), 10000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      if (buf.includes('READY')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on('data', (c) => process.stderr.write(`[server] ${c}`));
    child.on('exit', (code) => {
      if (code && code !== 0) reject(new Error(`测试服务退出 code=${code}`));
    });
  });
}

function localizeFixture(fixture, base) {
  const urlByKey = {
    '3_AAA': `${base}/media/photo1.png`,
    '3_AAB': `${base}/media/photo2.jpg`,
    '3_QAA': `${base}/media/photo1.png`,
  };
  const clone = structuredClone(fixture);
  const walk = (node) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node && typeof node === 'object') {
      if (typeof node.media_key === 'string' && urlByKey[node.media_key] && 'media_url_https' in node) {
        node.media_url_https = urlByKey[node.media_key];
      }
      for (const v of Object.values(node)) walk(v);
    }
  };
  walk(clone);
  return clone;
}

function mockHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Mock X</title>
<style>
  body { font-family: -apple-system, sans-serif; padding: 20px; background: #fff; }
  article { display: block; border: 1px solid #ddd; border-radius: 12px; padding: 12px; margin-bottom: 16px; max-width: 600px; }
  [role="group"] { display: flex; gap: 8px; margin-top: 8px; align-items: center; }
  [data-testid="tweetText"] { white-space: pre-wrap; }
  [data-testid="tweetPhoto"] img { max-width: 240px; display: block; }
</style>
</head>
<body>
  <article data-testid="tweet" id="tweet-a">
    <div data-testid="User-Name"><a href="/NASA"><span>NASA</span><span>@NASA</span></a></div>
    <div data-testid="tweetText">DOM占位文本不应出现</div>
    <a href="/NASA/status/2034567890123"><time datetime="2026-12-22T08:00:00.000Z">2026-12-22</time></a>
    <div role="group" aria-label="tweet actions">
      <button data-testid="reply" aria-label="7 Replies. Reply">7</button>
      <button data-testid="retweet" aria-label="56 Reposts. Repost">56</button>
      <button data-testid="like" aria-label="1,234 Likes. Like">1,234</button>
      <button data-testid="bookmark" aria-label="89 Bookmarks. Bookmark">89</button>
    </div>
  </article>

  <article data-testid="tweet" id="tweet-b">
    <div data-testid="User-Name"><a href="/DOMUser"><span>DOM 用户</span><span>@DOMUser</span></a></div>
    <div data-testid="tweetText">DOM 兜底文本 #测试
第二行</div>
    <div data-testid="tweetPhoto"><img src="${BASE}/media/photo2.jpg" alt="兜底图" /></div>
    <a href="/DOMUser/status/9999999999"><time datetime="2026-12-22T01:02:03.000Z">2026-12-22</time></a>
    <div role="group" aria-label="tweet actions">
      <button data-testid="reply" aria-label="5 Replies. Reply">5</button>
      <button data-testid="like" aria-label="12000 Likes. Like">12000</button>
      <button data-testid="bookmark" aria-label="1 Bookmark. Bookmark">1</button>
    </div>
  </article>

  <article data-testid="tweet" id="tweet-c">
    <div data-testid="User-Name"><a href="/ClimbUser"><span>爬升用户</span><span>@ClimbUser</span></a></div>
    <div data-testid="tweetText">DOM 改版：操作栏没有 role=group</div>
    <a href="/ClimbUser/status/8888888888"><time datetime="2026-12-20T10:00:00.000Z">2026-12-20</time></a>
    <div class="bar-plain">
      <div class="cell"><button data-testid="reply" aria-label="3 Replies. Reply">3</button></div>
      <div class="cell"><button data-testid="retweet" aria-label="4 Reposts. Repost">4</button></div>
      <div class="cell"><button data-testid="like" aria-label="50 Likes. Like">50</button></div>
    </div>
  </article>

  <script>
    window.__mockFetched = false;
    window.addEventListener('load', async () => {
      try {
        const r = await fetch('/i/api/graphql/mockhash/TweetDetail?variables=%7B%7D');
        await r.json();
        window.__mockFetched = true;
      } catch (e) {
        window.__mockError = String(e && e.message ? e.message : e);
      }
    });
  </script>
</body>
</html>`;
}

function redesignHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>Mock X Redesign</title></head>
<body>
  <article class="promo"><div>推荐卡片（无推文）</div><button>关注</button></article>
  <div class="tweet-card">
    <div class="author"><a href="/Redesign"><span>改版用户</span><span>@Redesign</span></a></div>
    <div class="text">改版 DOM：没有 data-testid=tweet，也没有 role=group</div>
    <div class="meta">
      <a href="/Redesign/status/7777777777"><time datetime="2026-12-19T08:00:00.000Z">2026-12-19</time></a>
    </div>
    <div class="actions">
      <div class="cell"><button aria-label="5 回复"><span>5</span></button></div>
      <div class="cell"><button aria-label="8 转帖"><span>8</span></button></div>
      <div class="cell"><button aria-label="90 喜欢"><span>90</span></button></div>
      <div class="cell"><button aria-label="12 书签"><span>12</span></button></div>
    </div>
  </div>
</body>
</html>`;
}

function newXHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Mock X New</title>
<style>
  body { font-family: -apple-system, sans-serif; padding: 20px; background: #fff; }
  article { display: block; border: 1px solid #ddd; border-radius: 12px; padding: 12px; margin-bottom: 16px; width: 260px; }
  .bar { display: flex; gap: 6px; width: 100%; overflow: hidden; margin-top: 8px; }
  .bar button { flex: 0 0 auto; width: 44px; height: 28px; border: none; background: #eee; border-radius: 6px; font-size: 10px; }
  .media img { width: 100px; height: 60px; object-fit: cover; display: block; }
</style>
</head>
<body>
  <article id="new-x-main">
    <div class="head">
      <a href="/AIFinderLab"><span>AI 折腾哥</span><span>@AIFinderLab</span><span>认证账号</span></a>
      <button aria-label="更多">...</button>
    </div>
    <div lang="zh" class="content">想做 AI 一人公司的兄弟，今晚一定要试试！

直接把这 8 张图丢给 AI。</div>
    <div class="media">
      <a href="/AIFinderLab/status/2134990052291920087/photo/1"><img src="${BASE}/media/photo1.png" alt="图像"></a>
      <a href="/AIFinderLab/status/2134990052291920087/photo/2"><img src="${BASE}/media/photo2.jpg" alt="图像"></a>
    </div>
    <div class="meta">20:31 · 2026年12月21日 · <a href="/AIFinderLab/status/2134990052291920087/analytics" aria-label="8.1万 浏览">8.1万 浏览</a></div>
    <div class="bar" role="group">
      <button aria-label="61 条回复。回复"><span>61</span></button>
      <button aria-label="255 次转帖。转帖"><span>255</span></button>
      <button aria-label="1237 次点赞。点赞"><span>1237</span></button>
      <button aria-label="1488 次加入书签。加入书签"><span>1488</span></button>
    </div>
  </article>
</body>
</html>`;
}

function articleHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Mock X Article</title>
<style>
  body { font-family: -apple-system, sans-serif; padding: 20px; background: #fff; }
  .article-page { max-width: 720px; }
  [data-testid="twitter-article-title"] { font-size: 24px; }
  [data-testid="tweetPhoto"] img { max-width: 240px; display: block; }
  .article-actions { display: flex; gap: 8px; margin-top: 12px; }
</style>
</head>
<body>
  <div class="article-page">
    <div data-testid="User-Name"><a href="/AIFinderLab"><span>AI 折腾哥</span><span>@AIFinderLab</span><span>认证账号</span></a></div>
    <div data-testid="twitterArticleReadView">
      <h1 data-testid="twitter-article-title">AI 一人公司：从 0 到 1 搭团队</h1>
      <div class="longform-unstyled" data-offset-key="a1"><span data-text="true">这是文章开头，</span><span data-text="true"><strong>重点是分工</strong></span><span data-text="true">。</span></div>
      <div class="longform-header-two" data-offset-key="a2"><span data-text="true">岗位怎么分</span></div>
      <div class="longform-unstyled" data-offset-key="a3"><span data-text="true">参考链接：</span><a href="/AIFinderLab/status/1">这里</a><span data-text="true"> 或 </span><a href="https://example.com/guide">外部指南</a></div>
      <div class="longform-unordered-list-item" data-offset-key="a4"><span data-text="true">先定流程</span></div>
      <div class="longform-unordered-list-item" data-offset-key="a5"><span data-text="true">再上工具</span></div>
      <div class="longform-blockquote" data-offset-key="a6"><span data-text="true">少即是多</span></div>
      <div class="longform-atomic" data-offset-key="a7"><div data-testid="tweetPhoto"><img src="${BASE}/media/photo1.png" alt="流程总览" /></div></div>
      <div class="longform-unstyled" data-offset-key="a8"><span data-text="true"><em>斜体提醒</em> 以及 <code>npx ai-team</code></span></div>
      <div class="longform-atomic" data-offset-key="a9"><div data-testid="tweetPhoto"><img src="${BASE}/media/photo2.jpg" alt="提示词示例" /></div></div>
      <div class="longform-unstyled" data-offset-key="a10"><span data-text="true">结尾段落。</span></div>
    </div>
    <div class="article-time"><a href="/AIFinderLab/article/1234567890123456789"><time datetime="2026-12-22T06:30:00.000Z">2026-12-22</time></a></div>
    <div class="article-actions">
      <button data-testid="reply" aria-label="61 Replies. Reply">61</button>
      <button data-testid="retweet" aria-label="255 Reposts. Repost">255</button>
      <button data-testid="like" aria-label="1237 Likes. Like">1237</button>
      <button data-testid="bookmark" aria-label="1488 Bookmarks. Bookmark">1488</button>
      <a href="/AIFinderLab/article/1234567890123456789/analytics" aria-label="8.2万 浏览">8.2万 浏览</a>
    </div>
  </div>
</body>
</html>`;
}

function statusArticleHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Mock X Status Article</title>
<style>
  body { font-family: -apple-system, sans-serif; padding: 20px; background: #fff; }
  .article-page { max-width: 720px; }
  [data-testid="twitter-article-title"] { font-size: 24px; }
  [data-testid="tweetPhoto"] img { max-width: 240px; display: block; }
  .article-actions { display: flex; gap: 8px; margin-top: 12px; }
</style>
</head>
<body>
  <div class="article-page">
    <div data-testid="User-Name"><a href="/renagonzaga"><span>生于Ai</span><span>@renagonzaga</span></a></div>
    <div data-testid="twitterArticleReadView">
      <h1 data-testid="twitter-article-title">公众号 100W 收益，今日违背祖训！5 大爆款赛道 0-1 实操全公开</h1>
      <div class="longform-unstyled" data-offset-key="s1"><span data-text="true">同样是在做公众号流量主，为什么有人每天苦熬两千字阅读不到两百？</span></div>
      <div class="longform-header-two" data-offset-key="s2"><span data-text="true">一、赛道怎么选</span></div>
      <div class="longform-unstyled" data-offset-key="s3"><span data-text="true">这是后面正文第一段，包含</span><span data-text="true"><strong>关键词</strong></span><span data-text="true">。</span></div>
      <div data-testid="tweetPhoto"><img src="${BASE}/media/photo2.jpg" alt="段落内图" /></div>
      <div class="longform-unordered-list-item" data-offset-key="s4"><span data-text="true">先看需求</span></div>
      <div class="longform-unordered-list-item" data-offset-key="s5"><span data-text="true">再看供给</span></div>
      <div class="longform-atomic" data-offset-key="s6"><div data-testid="tweetPhoto"><img src="${BASE}/media/photo1.png" alt="赛道图" /></div></div>
      <div class="longform-unstyled" data-offset-key="s7"><span data-text="true">结尾段落：全文完。</span></div>
    </div>
    <div class="article-time"><a href="/renagonzaga/status/2136794692255703393"><time datetime="2026-12-26T12:02:09.000Z">2026-12-26</time></a></div>
    <div class="article-actions">
      <button data-testid="reply" aria-label="49 回复。回复">49</button>
      <button data-testid="retweet" aria-label="68 次转帖。转帖">68</button>
      <button data-testid="like" aria-label="466 次点赞。点赞">466</button>
      <button data-testid="bookmark" aria-label="772 次加入书签。加入书签">772</button>
      <a href="/renagonzaga/status/2136794692255703393/analytics" aria-label="6.1万 浏览">6.1万 浏览</a>
    </div>
  </div>
  <script>
    window.__mockFetched = false;
    window.addEventListener('load', async () => {
      try {
        const r = await fetch('/i/api/graphql/mockhash/TweetDetail?variables=%7B%22article%22%3A1%7D');
        await r.json();
        window.__mockFetched = true;
      } catch (e) {
        window.__mockError = String(e && e.message ? e.message : e);
      }
    });
  </script>
</body>
</html>`;
}

function statusArticlePreviewJson() {
  return {
    data: {
      tweetResult: {
        result: {
          __typename: 'Tweet',
          rest_id: '2136794692255703393',
          core: { user_results: { result: { __typename: 'User', legacy: { screen_name: 'renagonzaga', name: '生于Ai' }, core: { screen_name: 'renagonzaga', name: '生于Ai' } } } },
          views: { count: '60660', state: 'EnabledWithCount' },
          legacy: {
            full_text: '',
            created_at: 'Sat Dec 26 12:02:09 +0000 2026',
            favorite_count: 466,
            retweet_count: 68,
            reply_count: 49,
            bookmark_count: 772,
            lang: 'zh',
            entities: { urls: [], media: [] },
          },
          article: {
            article_results: {
              result: {
                __typename: 'TweetArticle',
                rest_id: '9000000000000000001',
                title: '公众号 100W 收益，今日违背祖训！5 大爆款赛道 0-1 实操全公开',
                preview_text: '同样是在做公众号流量主，为什么有人每天苦熬两千字阅读不到两百？',
              },
            },
          },
        },
      },
    },
  };
}

function videoPosterHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>Mock X Video Poster Fallback</title></head>
<body>
  <article data-testid="tweet" id="vt-ok">
    <div data-testid="User-Name"><a href="/PosterUser"><span>封面用户</span><span>@PosterUser</span></a></div>
    <div data-testid="tweetText">视频封面兜底测试</div>
    <video poster="${BASE}/media/poster?format=webp&name=orig" playsinline></video>
    <a href="/PosterUser/status/2135543154183111001"><time datetime="2026-12-23T01:08:00.000Z">2026-12-23</time></a>
    <div role="group" aria-label="tweet actions">
      <button data-testid="reply" aria-label="5 回复。回复">5</button>
      <button data-testid="like" aria-label="55 次点赞。点赞">55</button>
      <button data-testid="bookmark" aria-label="65 次加入书签。加入书签">65</button>
    </div>
  </article>
</body>
</html>`;
}

function videoBadPosterHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>Mock X Video Poster Missing</title></head>
<body>
  <article data-testid="tweet" id="vt-bad">
    <div data-testid="User-Name"><a href="/PosterUser"><span>封面用户</span><span>@PosterUser</span></a></div>
    <div data-testid="tweetText">视频封面全部 404 的部分成功测试</div>
    <video poster="${BASE}/media/missing-poster?format=webp&name=orig" playsinline></video>
    <a href="/PosterUser/status/2135543154183111002"><time datetime="2026-12-23T01:08:00.000Z">2026-12-23</time></a>
    <div role="group" aria-label="tweet actions">
      <button data-testid="reply" aria-label="5 回复。回复">5</button>
      <button data-testid="like" aria-label="55 次点赞。点赞">55</button>
      <button data-testid="bookmark" aria-label="65 次加入书签。加入书签">65</button>
    </div>
  </article>
</body>
</html>`;
}

function spaHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Mock X SPA</title>
<style>
  body { margin: 0; padding: 20px; font-family: -apple-system, sans-serif; background: #fff; }
  article { display: block; border: 1px solid #ddd; border-radius: 12px; padding: 12px; width: 420px; box-sizing: border-box; }
  #spa-a { height: 180px; }
  #spa-b { margin-top: 900px; height: 180px; }
  [data-testid="tweetText"] { white-space: pre-wrap; }
</style>
</head>
<body>
  <article data-testid="tweet" id="spa-a">
    <div data-testid="User-Name"><a href="/Spauser"><span>SPA 用户</span><span>@Spauser</span></a></div>
    <div data-testid="tweetText">第一条推文（先保存这条）</div>
    <a href="/Spauser/status/7000000000000000001"><time datetime="2026-12-22T08:00:00.000Z">2026-12-22</time></a>
    <div role="group" aria-label="tweet actions">
      <button data-testid="reply" aria-label="1 回复。回复">1</button>
      <button data-testid="retweet" aria-label="2 次转帖。转帖">2</button>
      <button data-testid="like" aria-label="3 次点赞。点赞">3</button>
      <button data-testid="bookmark" aria-label="4 次加入书签。加入书签">4</button>
    </div>
  </article>

  <article data-testid="tweet" id="spa-b">
    <div data-testid="User-Name"><a href="/Spauser"><span>SPA 用户</span><span>@Spauser</span></a></div>
    <div data-testid="tweetText">第二条推文（切换到这条后不应显示已保存）</div>
    <a href="/Spauser/status/7000000000000000002"><time datetime="2026-12-22T09:00:00.000Z">2026-12-22</time></a>
    <div role="group" aria-label="tweet actions">
      <button data-testid="reply" aria-label="5 回复。回复">5</button>
      <button data-testid="retweet" aria-label="6 次转帖。转帖">6</button>
      <button data-testid="like" aria-label="7 次点赞。点赞">7</button>
      <button data-testid="bookmark" aria-label="8 次加入书签。加入书签">8</button>
    </div>
  </article>
</body>
</html>`;
}

const serverProc = await startServer();
console.log(`[verify-m1] 测试媒体服务：${BASE}`);

const checks = [];
const check = (name, pass, detail) => {
  checks.push({ name, pass: !!pass, detail });
  console.log(`${pass ? '✔ PASS' : '✘ FAIL'}  ${name}${pass ? '' : `\n         detail: ${JSON.stringify(detail)}`}`);
};

const browserPath = findBrowser();
const browserName = path.basename(browserPath);
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xs-m1-'));
let browser;
let exitCode = 1;
const report = {
  verifiedAt: new Date().toISOString(),
  browser: { name: browserName, version: null, headless: !HEADED },
  server: BASE,
};
let serverProcRef = serverProc;

try {
  browser = await puppeteer.launch({
    executablePath: browserPath,
    headless: HEADED ? false : true,
    userDataDir,
    pipe: true,
    args: [
      '--no-sandbox',
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1200,900',
    ],
    defaultViewport: { width: 1200, height: 900 },
  });
  report.browser.version = await browser.version();

  const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('/background.js'), {
    timeout: 15000,
  });
  const extId = new URL(swTarget.url()).host;
  report.extensionId = extId;
  console.log(`[verify-m1] 浏览器：${browserName} (${report.browser.version})  扩展 ID：${extId}`);

  // ---- 1. 打开选项页，把保存目录设为 OPFS 演示目录（避免碰真实文件夹） ----
  const optionsPage = await browser.newPage();
  optionsPage.on('pageerror', (e) => console.log('[options pageerror]', e.message));
  await optionsPage.goto(`chrome-extension://${extId}/options/options.html`, { waitUntil: 'domcontentloaded', timeout: 10000 });
  await optionsPage.waitForSelector('#btn-opfs');
  await optionsPage.click('#btn-opfs');
  await optionsPage.waitForFunction("document.querySelector('#dir-name').textContent === 'm0-demo'", { timeout: 8000 });
  check('选项页可加载，保存目录设为 OPFS 沙箱 m0-demo', true, { dir: 'm0-demo' });

  // ---- 2. mock X 页面：拦截 https://x.com/* 请求 ----
  const fixture = localizeFixture(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/synthetic/tweet-photos-quote.json'), 'utf8')),
    BASE
  );
  const page = await browser.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('[mock page error]', m.text());
  });
  page.on('pageerror', (e) => console.log('[mock pageerror]', e.message));
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    try {
      if (url === 'https://x.com/NASA/status/2034567890123') {
        req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: mockHtml() });
      } else if (url.includes('/i/api/graphql/')) {
        req.respond({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(fixture) });
      } else {
        req.abort();
      }
    } catch {
      /* ignore */
    }
  });
  await page.goto('https://x.com/NASA/status/2034567890123', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction('window.__mockFetched === true', { timeout: 10000 });

  // ---- 3. 按钮注入 ----
  await page.waitForSelector('article[data-testid="tweet"] [data-xsaver-btn="1"]', { timeout: 10000 });
  const injected = await page.evaluate(() => {
    const ids = ['#tweet-a', '#tweet-b'];
    return ids.map((sel) => {
      const a = document.querySelector(sel);
      const btn = a ? a.querySelector('[data-xsaver-btn="1"]') : null;
      return { sel, hasBtn: !!btn, state: btn ? btn.dataset.state : null, label: btn ? btn.textContent : null };
    });
  });
  check(
    '每条推文操作栏注入「存 MD」按钮（2/2）',
    injected.every((x) => x.hasBtn && x.state === 'idle' && x.label === '存 MD'),
    injected
  );

  const inlineStyle = await page.evaluate(() => {
    const b = document.querySelector('#tweet-a [data-xsaver-btn="1"]');
    const cs = getComputedStyle(b);
    return { bg: cs.backgroundColor, color: cs.color, h: Math.round(b.getBoundingClientRect().height) };
  });
  check(
    '内联「存 MD」按钮为蓝底白字实心胶囊（更醒目）',
    inlineStyle.bg === 'rgb(29, 155, 240)' && inlineStyle.color === 'rgb(255, 255, 255)' && inlineStyle.h >= 30,
    inlineStyle
  );

  const fabInfo = await page.evaluate(() => {
    const host = document.getElementById('xsaver-fab-host');
    const root = host && host.shadowRoot;
    const btn = root && root.querySelector('.fab');
    const txt = root && root.querySelector('.txt');
    return {
      hasHost: !!host,
      hidden: host ? host.style.display === 'none' : true,
      hasBtn: !!btn,
      label: txt ? txt.textContent : '',
      state: btn ? btn.dataset.state : '',
      bg: btn ? getComputedStyle(btn).backgroundColor : '',
      color: btn ? getComputedStyle(btn).color : '',
      h: btn ? Math.round(btn.getBoundingClientRect().height) : 0,
    };
  });
  check(
    '右下角常驻悬浮保存按钮：Shadow DOM 渲染、蓝底白字、默认可见',
    fabInfo.hasHost && !fabInfo.hidden && fabInfo.hasBtn && fabInfo.label === '保存为 Markdown' && fabInfo.state === 'idle' && fabInfo.bg === 'rgb(29, 155, 240)' && fabInfo.color === 'rgb(255, 255, 255)' && fabInfo.h >= 40,
    fabInfo
  );

  await sleep(500); // 等 bridge → content 的 postMessage 缓存同步

  // ---- 3b. 改版操作栏（无 role=group）→ 从互动按钮向上爬找容器 ----
  const climbInjected = await page.evaluate(() => {
    const a = document.querySelector('#tweet-c');
    const btn = a ? a.querySelector('[data-xsaver-btn="1"]') : null;
    return { hasBtn: !!btn, state: btn ? btn.dataset.state : null, label: btn ? btn.textContent : null, inPlainBar: !!(btn && btn.closest('.bar-plain')) };
  });
  check('改版操作栏（无 role=group）：向上爬找容器并注入按钮', climbInjected.hasBtn && climbInjected.label === '存 MD' && climbInjected.inPlainBar, climbInjected);

  const contentDiag = await optionsPage.evaluate(async () => (await chrome.storage.local.get('contentDiag')).contentDiag);
  check(
    '内容脚本自诊断上报到 storage.local（articles/injected/methods/rootMethod/bridge 统计）',
    !!(
      contentDiag &&
      contentDiag.articles === 3 &&
      contentDiag.injected === 3 &&
      contentDiag.methods &&
      contentDiag.methods.group === 2 &&
      contentDiag.methods.climb === 1 &&
      contentDiag.rootMethod === 'testid' &&
      contentDiag.version === EXT_VERSION &&
      contentDiag.bridge &&
      contentDiag.bridge.parsed >= 1 &&
      contentDiag.bridge.matched >= 2
    ),
    contentDiag
  );
  check(
    '拦截桥记录最近 GraphQL 响应元数据（op=TweetDetail / 命中>=2 / 顶层字段）',
    !!(contentDiag && contentDiag.bridge && Array.isArray(contentDiag.bridge.recent) &&
      contentDiag.bridge.recent.some((r) => r.op === 'TweetDetail' && /graphql\/mockhash\/TweetDetail/.test(r.path || '') && r.matched >= 2 && /data/.test(r.keys || ''))),
    contentDiag && contentDiag.bridge && contentDiag.bridge.recent
  );

  // ---- 3c. 诊断样本采集：原始 GraphQL 响应 + DOM 结构 ----
  const captureA = await optionsPage.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => (x.url || '').includes('x.com/NASA/status/2034567890123'));
    if (!t) return { error: 'tab not found', tabs: tabs.map((x) => x.url) };
    try {
      return await chrome.tabs.sendMessage(t.id, { type: 'CAPTURE_SAMPLES' });
    } catch (err) {
      return { error: String(err && err.message ? err.message : err) };
    }
  });
  check(
    'CAPTURE_SAMPLES：返回最近 GraphQL 原始响应（含 TweetDetail 正文）与 DOM 提取预览',
    !!(captureA && captureA.ok === true &&
      Array.isArray(captureA.items) && captureA.items.length >= 1 &&
      captureA.items.some((it) => it.op === 'TweetDetail' && it.path.includes('/i/api/graphql/mockhash/TweetDetail') && it.text.includes('火星日落真的很美') && it.matched >= 2) &&
      captureA.bridgeStats && captureA.bridgeStats.matched >= 2 &&
      captureA.domSnippet && captureA.domSnippet.extracted &&
      captureA.domSnippet.extracted.id === '2034567890123' &&
      captureA.domSnippet.extracted.handle === 'NASA' &&
      captureA.domSnippet.extracted.text === 'DOM占位文本不应出现'),
    captureA && { ok: captureA.ok, error: captureA.error, items: (captureA.items || []).map((it) => ({ op: it.op, path: it.path, bytes: it.bytes, matched: it.matched })), dom: captureA.domSnippet && { info: captureA.domSnippet.info, extracted: captureA.domSnippet.extracted } }
  );

  // ---- 4. 第一条：GraphQL 缓存路径 ----
  await page.click('#tweet-a [data-xsaver-btn="1"]');
  await page.waitForFunction(
    () => {
      const b = document.querySelector('#tweet-a [data-xsaver-btn="1"]');
      return b && ['done', 'partial', 'error', 'auth'].includes(b.dataset.state);
    },
    { timeout: 20000 }
  );
  const stateA = await page.evaluate(() => {
    const b = document.querySelector('#tweet-a [data-xsaver-btn="1"]');
    return { state: b.dataset.state, label: b.textContent, title: b.title };
  });
  const lastA = await optionsPage.evaluate(async () => (await chrome.storage.local.get('lastSave')).lastSave);
  check('GraphQL 路径：按钮状态为 done 且标题显示目标路径', stateA.state === 'done' && /NASA/.test(stateA.title), stateA);
  check(
    'GraphQL 路径：lastSave 成功、3 个附件新写入、来源 graphql',
    !!(lastA && lastA.ok === true && lastA.source === 'graphql' && lastA.attachments.length === 3 && lastA.skipped.length === 0 && lastA.errors.length === 0),
    lastA && { ok: lastA.ok, source: lastA.source, folderName: lastA.folderName, attachments: lastA.attachments, skipped: lastA.skipped, errors: lastA.errors }
  );
  const folderNameA = lastA.folderName;
  check(
    '目录命名：YYYY-MM-DD_NASA_2034567890123（.md 同名）',
    /^\d{4}-\d{2}-\d{2}_NASA_2034567890123$/.test(folderNameA) && lastA.mdName === `${folderNameA}.md`,
    { folderName: folderNameA, mdName: lastA.mdName }
  );

  // ---- 5. 校验 OPFS 中真实落盘内容 ----
  const snapshot = async () =>
    optionsPage.evaluate(async () => {
      const m = await import(chrome.runtime.getURL('shared/handle-store.js'));
      const root = await m.getHandle('root');
      const entries = [];
      async function walk(dir, prefix) {
        for await (const [name, h] of dir.entries()) {
          const p = prefix ? `${prefix}/${name}` : name;
          if (h.kind === 'directory') {
            entries.push({ path: `${p}/`, kind: 'dir' });
            await walk(h, p);
          } else {
            const f = await h.getFile();
            const rec = { path: p, kind: 'file', size: f.size };
            if (p.endsWith('.md')) rec.text = await f.text();
            entries.push(rec);
          }
        }
      }
      await walk(root, '');
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return entries;
    });
  const treeA = await snapshot();
  const mdEntryA = treeA.find((e) => e.path === `${folderNameA}/${folderNameA}.md`);
  const mdA = mdEntryA ? mdEntryA.text : '';
  const sizesA = Object.fromEntries(treeA.filter((e) => e.kind === 'file' && e.path.startsWith(`${folderNameA}/附件/`)).map((e) => [e.path.split('/').pop(), e.size]));
  check(
    '落盘结构：帖子目录 / 同名 .md / 附件/ 三个媒体文件，字节数与源文件一致',
    !!mdEntryA &&
      sizesA['01_3_AAA.png'] === 338114 &&
      sizesA['02_3_AAB.jpg'] === 180022 &&
      sizesA['q01_3_QAA.png'] === 338114 &&
      treeA.some((e) => e.path === `${folderNameA}/附件/`),
    { folderNameA, sizesA, files: treeA.map((e) => `${e.path}${e.kind === 'file' ? ` (${e.size}B)` : ''}`) }
  );
  const mdChecks = {
    frontmatter: mdA.startsWith('---\n') && mdA.includes('source: "https://x.com/NASA/status/2034567890123"'),
    stats: ['likes: 1234', 'retweets: 56', 'replies: 7', 'bookmarks: 89', 'views: 10000'].every((s) => mdA.includes(s)),
    bodyFromGraphql: mdA.includes('火星日落真的很美 🌅 https://example.com/mars') && !mdA.includes('DOM占位文本不应出现'),
    mediaRefs: mdA.includes('![火星日落](附件/01_3_AAA.png)') && mdA.includes('![](附件/02_3_AAB.jpg)'),
    quoteBlock: mdA.includes('> **引用推文** @ESA（European Space Agency） · https://x.com/ESA/status/2034567890001') && mdA.includes('> 引用推文正文 #太空 https://example.org/esa') && mdA.includes('> ![引用图](附件/q01_3_QAA.png)'),
    titleHeading: mdA.includes('# 火星日落真的很美 🌅 https://example.com/mars'),
  };
  check('Markdown（GraphQL 路径）：frontmatter / 统计 / 展开后的正文 / 附件引用 / 引用推文块', Object.values(mdChecks).every(Boolean), mdChecks);
  report.markdownPreviewA = mdA;

  // ---- 5b. 弹窗页渲染：目录/权限/最近保存/Markdown 预览 ----
  const popupPage = await browser.newPage();
  await popupPage.setViewport({ width: 380, height: 680 });
  popupPage.on('pageerror', (e) => console.log('[popup pageerror]', e.message));
  await popupPage.goto(`chrome-extension://${extId}/popup/popup.html`, { waitUntil: 'domcontentloaded', timeout: 10000 });
  await popupPage.waitForFunction("!!document.querySelector('#last-save .ls-status')", { timeout: 6000 });
  // 诊断卡片是异步拉取 storage 渲染的，等它出来再读，避免读到「检测中…」造成偶发失败
  await popupPage.waitForFunction("document.querySelector('#diag') && /扩展版本/.test(document.querySelector('#diag').textContent)", { timeout: 6000 }).catch(() => {});
  const popupInfo = await popupPage.evaluate(() => ({
    dir: document.querySelector('#dir-name').textContent,
    perm: document.querySelector('#dir-perm').textContent,
    authHidden: document.querySelector('#auth-box').hidden,
    pendingHidden: document.querySelector('#pending-box').hidden,
    status: document.querySelector('#last-save .ls-status').textContent,
    hasPreview: !!document.querySelector('#last-save details pre'),
    preview: document.querySelector('#last-save details pre') ? document.querySelector('#last-save details pre').textContent : '',
    diag: document.querySelector('#diag') ? document.querySelector('#diag').textContent : '',
    ver: document.querySelector('#ver') ? document.querySelector('#ver').textContent : '',
  }));
  check(
    '弹窗页：显示目录/权限 granted / 最近保存成功 / Markdown 预览可展开',
    popupInfo.dir === 'm0-demo' &&
      popupInfo.perm === 'granted' &&
      popupInfo.authHidden === true &&
      popupInfo.pendingHidden === true &&
      popupInfo.status.includes('成功') &&
      popupInfo.status.includes(folderNameA) &&
      popupInfo.hasPreview &&
      popupInfo.preview.includes('source: "https://x.com/NASA/status/2034567890123"'),
    { dir: popupInfo.dir, perm: popupInfo.perm, authHidden: popupInfo.authHidden, pendingHidden: popupInfo.pendingHidden, status: popupInfo.status, hasPreview: popupInfo.hasPreview, previewLen: popupInfo.preview.length }
  );
  check(
    `弹窗页：版本号 v${EXT_VERSION} + 诊断卡片显示最近上报（注入 3 / 推文 3 / 方式 group+climb）`,
    popupInfo.ver === `v${EXT_VERSION}` && /扩展版本/.test(popupInfo.diag) && /注入 3/.test(popupInfo.diag) && /climb/.test(popupInfo.diag) && /TweetDetail/.test(popupInfo.diag) && /最近 GraphQL 响应/.test(popupInfo.diag),
    { ver: popupInfo.ver, diag: popupInfo.diag }
  );
  report.popupDiag = popupInfo.diag;
  await popupPage.screenshot({ path: path.join(ROOT, 'docs', 'm1-popup.png') });
  await popupPage.close();

  // ---- 6. 重复保存：幂等跳过附件 ----
  await page.click('#tweet-a [data-xsaver-btn="1"]');
  await sleep(150);
  await page.waitForFunction(
    () => {
      const b = document.querySelector('#tweet-a [data-xsaver-btn="1"]');
      return b && ['done', 'partial', 'error', 'auth'].includes(b.dataset.state) && b.dataset.busy !== '1';
    },
    { timeout: 20000 }
  );
  const lastA2 = await optionsPage.evaluate(async () => (await chrome.storage.local.get('lastSave')).lastSave);
  check(
    '重复保存：3 个附件全部跳过、0 个新写入、md 仍写入成功',
    !!(lastA2 && lastA2.ok === true && lastA2.attachments.length === 0 && lastA2.skipped.length === 3),
    lastA2 && { attachments: lastA2.attachments.length, skipped: lastA2.skipped }
  );

  // ---- 7. 第二条：DOM 兜底路径 ----
  await page.click('#tweet-b [data-xsaver-btn="1"]');
  await page.waitForFunction(
    () => {
      const b = document.querySelector('#tweet-b [data-xsaver-btn="1"]');
      return b && ['done', 'partial', 'error', 'auth'].includes(b.dataset.state);
    },
    { timeout: 20000 }
  );
  const stateB = await page.evaluate(() => {
    const b = document.querySelector('#tweet-b [data-xsaver-btn="1"]');
    return { state: b.dataset.state, label: b.textContent, title: b.title };
  });
  const lastB = await optionsPage.evaluate(async () => (await chrome.storage.local.get('lastSave')).lastSave);
  const treeB = await snapshot();
  const mdEntryB = treeB.find((e) => e.path === `${lastB.folderName}/${lastB.folderName}.md`);
  const mdB = mdEntryB ? mdEntryB.text : '';
  const attachB = treeB.find((e) => e.path.startsWith(`${lastB.folderName}/附件/`) && e.kind === 'file');
  check(
    'DOM 兜底路径：按钮 done、来源 dom、1 个附件、目录名带 DOMUser_9999999999',
    !!(stateB.state === 'done' && lastB.ok === true && lastB.source === 'dom' && lastB.attachments.length === 1 && /_DOMUser_9999999999$/.test(lastB.folderName)),
    { stateB, ok: lastB.ok, source: lastB.source, folderName: lastB.folderName, attachments: lastB.attachments }
  );
  check(
    'DOM 兜底 Markdown：正文/标题来自 DOM、附件名为 01_dom1.jpg 且字节数 180022',
    mdB.includes('# DOM 兜底文本 #测试') &&
      mdB.includes('DOM 兜底文本 #测试\n第二行') &&
      mdB.includes('likes: 12000') &&
      mdB.includes('![兜底图](附件/01_dom1.jpg)') &&
      attachB &&
      attachB.size === 180022 &&
      attachB.path.endsWith('/附件/01_dom1.jpg'),
    { mdSnippet: mdB.slice(0, 600), attachB }
  );
  report.markdownPreviewB = mdB;

  // ---- 8. 服务端命中统计：photo1 共 2 次（主图 + 引用图），photo2 主图 1 次 + DOM 兜底 1 次 ----
  const stats = await (await fetch(`${BASE}/stats`)).json();
  report.serverStats = stats;
  check(
    '媒体服务命中统计与预期一致（photo1.png×2, photo2.jpg×2；重复保存未重复请求）',
    stats['/media/photo1.png'] === 2 && stats['/media/photo2.jpg'] === 2,
    stats
  );
  // ---- 9. X 改版兜底：无 data-testid=tweet、无 role=group、按钮只有中文 aria-label、推文容器不是 article ----
  const page2 = await browser.newPage();
  page2.on('pageerror', (e) => console.log('[redesign pageerror]', e.message));
  await page2.setRequestInterception(true);
  page2.on('request', (req) => {
    try {
      if (req.url() === 'https://x.com/Redesign/status/7777777777') {
        req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: redesignHtml() });
      } else {
        req.abort();
      }
    } catch {
      /* ignore */
    }
  });
  await page2.goto('https://x.com/Redesign/status/7777777777', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page2.waitForSelector('[data-xsaver-btn="1"]', { timeout: 8000 });
  const redesignInfo = await page2.evaluate(() => {
    const b = document.querySelector('[data-xsaver-btn="1"]');
    return { label: b ? b.textContent : null, inActions: !!(b && b.closest('.actions')), inCard: !!(b && b.closest('.tweet-card')), cardMarked: !!document.querySelector('.tweet-card[data-xsaver-root="1"]') };
  });
  check('改版兜底：无 data-testid / role=group / article 容器时，从时间戳链接向上爬并注入到操作栏', redesignInfo.label === '存 MD' && redesignInfo.inActions && redesignInfo.inCard && redesignInfo.cardMarked, redesignInfo);
  await sleep(450);
  const diagRedesign = await optionsPage.evaluate(async () => (await chrome.storage.local.get('contentDiag')).contentDiag);
  check(
    '改版兜底诊断：rootMethod=anchor、articles=1、injected=1、methods.climb=1',
    !!(diagRedesign && diagRedesign.rootMethod === 'anchor' && diagRedesign.articles === 1 && diagRedesign.injected === 1 && diagRedesign.methods && diagRedesign.methods.climb === 1),
    diagRedesign
  );
  const captureRedesign = await optionsPage.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => (x.url || '').includes('x.com/Redesign/status/7777777777'));
    if (!t) return { error: 'tab not found', tabs: tabs.map((x) => x.url) };
    try {
      return await chrome.tabs.sendMessage(t.id, { type: 'CAPTURE_SAMPLES' });
    } catch (err) {
      return { error: String(err && err.message ? err.message : err) };
    }
  });
  const rd = captureRedesign && captureRedesign.domSnippet && captureRedesign.domSnippet.extracted;
  check(
    '新版 DOM 提取（无 data-testid/无 article/无 time）：正文/作者/互动数/链接正确识别',
    !!(rd &&
      rd.id === '7777777777' && rd.handle === 'Redesign' && rd.author === '改版用户' &&
      rd.text.includes('改版 DOM：没有 data-testid=tweet') &&
      rd.stats.replies === 5 && rd.stats.retweets === 8 && rd.stats.likes === 90 && rd.stats.bookmarks === 12 &&
      rd.publishedAt === '2026-12-19T08:00:00.000Z'),
    rd
  );
  await page2.close();

  // ---- 10. 新版 X（无 testid / 无 time / 中文 aria-label / 操作栏挤不下 / 无 GraphQL 响应）----
  const page3 = await browser.newPage();
  page3.on('pageerror', (e) => console.log('[new-x pageerror]', e.message));
  await page3.setRequestInterception(true);
  page3.on('request', (req) => {
    const url = req.url();
    try {
      if (url === 'https://x.com/AIFinderLab/status/2134990052291920087') {
        req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: newXHtml() });
      } else if (url.startsWith(BASE)) {
        req.continue();
      } else {
        req.abort();
      }
    } catch {
      /* ignore */
    }
  });
  await page3.goto('https://x.com/AIFinderLab/status/2134990052291920087', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page3.waitForSelector('#new-x-main [data-xsaver-btn="1"]', { timeout: 8000 });
  await page3.waitForFunction('!!document.getElementById("xsaver-fab-host")', { timeout: 5000 });
  await sleep(700); // 等诊断上报

  const newXInject = await page3.evaluate(() => {
    const a = document.querySelector('#new-x-main');
    const btn = a.querySelector('[data-xsaver-btn="1"]');
    const wrap = btn ? btn.closest('[data-xsaver-wrap]') : null;
    return {
      hasBtn: !!btn,
      state: btn ? btn.dataset.state : '',
      label: btn ? btn.textContent : '',
      inBar: !!(btn && btn.closest('.bar')),
      wrapInArticle: !!(wrap && wrap.parentElement === a),
      marked: a.getAttribute('data-xsaver-root') === '1',
    };
  });
  const diagNewX = await optionsPage.evaluate(async () => (await chrome.storage.local.get('contentDiag')).contentDiag);
  check(
    '新版 X：操作栏挤不下时自动改挂推文末尾单独一行（仍清晰可见可点）',
    newXInject.hasBtn && newXInject.label === '存 MD' && !newXInject.inBar && newXInject.wrapInArticle && newXInject.marked &&
      !!(diagNewX && diagNewX.rootMethod === 'article' && diagNewX.articles === 1 && diagNewX.injected === 1 && diagNewX.methods && diagNewX.methods.float === 1),
    { newXInject, diagNewX: diagNewX && { rootMethod: diagNewX.rootMethod, articles: diagNewX.articles, injected: diagNewX.injected, methods: diagNewX.methods } }
  );

  const zhIso = new Date(2026, 11, 21, 20, 31, 0, 0).toISOString();
  const captureNewX = await optionsPage.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => (x.url || '').includes('x.com/AIFinderLab/status/2134990052291920087'));
    if (!t) return { error: 'tab not found' };
    try {
      return await chrome.tabs.sendMessage(t.id, { type: 'CAPTURE_SAMPLES' });
    } catch (err) {
      return { error: String(err && err.message ? err.message : err) };
    }
  });
  const nx = captureNewX && captureNewX.domSnippet && captureNewX.domSnippet.extracted;
  check(
    '新版 X DOM 提取：中文作者名「AI 折腾哥」/ 中文日期解析 / 中文 aria-label 互动数 / 2 张图',
    !!(nx &&
      nx.id === '2134990052291920087' && nx.handle === 'AIFinderLab' && nx.author === 'AI 折腾哥' &&
      nx.publishedAt === zhIso &&
      nx.text.includes('想做 AI 一人公司的兄弟') &&
      nx.stats.replies === 61 && nx.stats.retweets === 255 && nx.stats.likes === 1237 && nx.stats.bookmarks === 1488 && nx.stats.views === 81000 &&
      nx.media.length === 2 && nx.media[0].url === `${BASE}/media/photo1.png` && nx.media[1].url === `${BASE}/media/photo2.jpg`),
    { nx, zhIso, captureErr: captureNewX && captureNewX.error }
  );

  // 点右下角悬浮按钮 → 无 GraphQL 缓存时走 DOM 兜底 → 真实落盘
  await page3.evaluate(() => {
    const root = document.getElementById('xsaver-fab-host').shadowRoot;
    root.querySelector('.fab').click();
  });
  let lastNewX = null;
  for (let i = 0; i < 80; i++) {
    lastNewX = await optionsPage.evaluate(async () => (await chrome.storage.local.get('lastSave')).lastSave);
    if (lastNewX && lastNewX.at && new Date(lastNewX.at).getTime() >= Date.now() - 20000 && lastNewX.folderName && /AIFinderLab/.test(lastNewX.folderName)) break;
    await sleep(200);
  }
  check(
    '点右下角悬浮按钮即可保存：DOM 兜底路径成功、2 个图片附件落盘、来源 dom',
    !!(lastNewX && lastNewX.ok === true && lastNewX.source === 'dom' && lastNewX.partial === false &&
      /^\d{4}-\d{2}-\d{2}_AIFinderLab_2134990052291920087$/.test(lastNewX.folderName) &&
      lastNewX.mdName === `${lastNewX.folderName}.md` &&
      lastNewX.attachments.length === 2 && lastNewX.errors.length === 0),
    lastNewX && { ok: lastNewX.ok, source: lastNewX.source, errorCode: lastNewX.errorCode, error: lastNewX.error, folderName: lastNewX.folderName, attachments: lastNewX.attachments, errors: lastNewX.errors }
  );
  const treeNewX = await snapshot();
  const mdNewXEntry = lastNewX ? treeNewX.find((e) => e.path === `${lastNewX.folderName}/${lastNewX.folderName}.md`) : null;
  const mdNewX = mdNewXEntry ? mdNewXEntry.text : '';
  const sizesNewX = Object.fromEntries(treeNewX.filter((e) => e.kind === 'file' && lastNewX && e.path.startsWith(`${lastNewX.folderName}/附件/`)).map((e) => [e.path.split('/').pop(), e.size]));
  check(
    '新版 X 落盘 Markdown：中文作者/发布时间/互动数/正文/附件引用齐全，图片字节数与源文件一致',
    !!(mdNewX &&
      mdNewX.includes('author: "AI 折腾哥"') &&
      mdNewX.includes(`published: "${zhIso}"`) &&
      mdNewX.includes('likes: 1237') && mdNewX.includes('retweets: 255') && mdNewX.includes('replies: 61') && mdNewX.includes('bookmarks: 1488') && mdNewX.includes('views: 81000') &&
      mdNewX.includes('想做 AI 一人公司的兄弟') &&
      mdNewX.includes('![图像](附件/01_dom1.png)') && mdNewX.includes('![图像](附件/02_dom2.jpg)') &&
      sizesNewX['01_dom1.png'] === 338114 && sizesNewX['02_dom2.jpg'] === 180022),
    { mdNewX: mdNewX.slice(0, 900), sizesNewX }
  );

  const fabAfter = await page3.evaluate(() => {
    const root = document.getElementById('xsaver-fab-host').shadowRoot;
    const btn = root.querySelector('.fab');
    const toast = root.querySelector('.toast');
    return { state: btn.dataset.state, label: btn.textContent, toast: toast.textContent, toastShown: toast.className.includes('show') };
  });
  check(
    '保存后悬浮按钮切到「✓ 已保存」并在气泡里给出落盘路径',
    fabAfter.state === 'done' && fabAfter.label.includes('已保存') && fabAfter.toastShown && fabAfter.toast.includes(lastNewX.folderName) && fabAfter.toast.includes(lastNewX.mdName),
    fabAfter
  );
  report.markdownPreviewNewX = mdNewX;
  report.fabInfo = { fabInfo, fabAfter, newXInject };
  await page3.screenshot({ path: path.join(ROOT, 'docs', 'm1-newx.png') });
  await page3.close();

  // ---- 11. X Article 独立阅读页（x.com/<user>/article/<id>）----
  const page4 = await browser.newPage();
  page4.on('pageerror', (e) => console.log('[article pageerror]', e.message));
  await page4.setRequestInterception(true);
  page4.on('request', (req) => {
    const url = req.url();
    try {
      if (url === 'https://x.com/AIFinderLab/article/1234567890123456789') {
        req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: articleHtml() });
      } else if (url.startsWith(BASE)) {
        req.continue();
      } else {
        req.abort();
      }
    } catch {
      /* ignore */
    }
  });
  await page4.goto('https://x.com/AIFinderLab/article/1234567890123456789', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page4.waitForSelector('[data-testid="twitterArticleReadView"] [data-xsaver-btn="1"]', { timeout: 8000 });
  await page4.waitForFunction('!!document.getElementById("xsaver-fab-host")', { timeout: 5000 });
  await sleep(700);
  const articleInject = await page4.evaluate(() => {
    const read = document.querySelector('[data-testid="twitterArticleReadView"]');
    const btn = read.querySelector('[data-xsaver-btn="1"]');
    const fabHost = document.getElementById('xsaver-fab-host');
    const fabRoot = fabHost && fabHost.shadowRoot;
    const fabTxt = fabRoot && fabRoot.querySelector('.txt');
    return {
      hasBtn: !!btn,
      label: btn ? btn.textContent : '',
      inReadView: !!(btn && btn.closest('[data-testid="twitterArticleReadView"]')),
      rootMarked: read.getAttribute('data-xsaver-article-root') === '1',
      fabVisible: !!(fabHost && fabHost.style.display !== 'none'),
      fabLabel: fabTxt ? fabTxt.textContent : '',
    };
  });
  const diagArticle = await optionsPage.evaluate(async () => (await chrome.storage.local.get('contentDiag')).contentDiag);
  check(
    'X Article 页：阅读区顶部注入「存 MD」、悬浮按钮显示、诊断 rootMethod=article-page / methods.article',
    articleInject.hasBtn && articleInject.label === '存 MD' && articleInject.inReadView && articleInject.rootMarked && articleInject.fabVisible && articleInject.fabLabel === '保存为 Markdown' &&
      !!(diagArticle && diagArticle.rootMethod === 'article-page' && diagArticle.articles === 1 && diagArticle.injected === 1 && diagArticle.methods && diagArticle.methods.article === 1),
    { articleInject, diagArticle: diagArticle && { rootMethod: diagArticle.rootMethod, articles: diagArticle.articles, injected: diagArticle.injected, methods: diagArticle.methods } }
  );

  const captureArticle = await optionsPage.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => (x.url || '').includes('x.com/AIFinderLab/article/1234567890123456789'));
    if (!t) return { error: 'tab not found', tabs: tabs.map((x) => x.url) };
    try {
      return await chrome.tabs.sendMessage(t.id, { type: 'CAPTURE_SAMPLES' });
    } catch (err) {
      return { error: String(err && err.message ? err.message : err) };
    }
  });
  const artEx = captureArticle && captureArticle.domSnippet && captureArticle.domSnippet.extracted;
  check(
    'X Article DOM 提取：标题/作者/日期/互动数/正文 Markdown（小标题、粗体、斜体、行内代码、列表、引用、链接）/2 张图片',
    !!(artEx &&
      artEx.articleTitle === 'AI 一人公司：从 0 到 1 搭团队' &&
      artEx.type === 'article' &&
      artEx.handle === 'AIFinderLab' && artEx.author === 'AI 折腾哥' &&
      artEx.url === 'https://x.com/AIFinderLab/article/1234567890123456789' &&
      artEx.publishedAt === '2026-12-22T06:30:00.000Z' &&
      artEx.text.includes('这是文章开头，**重点是分工**。') &&
      artEx.text.includes('## 岗位怎么分') &&
      artEx.text.includes('- 先定流程') && artEx.text.includes('- 再上工具') &&
      artEx.text.includes('> 少即是多') &&
      artEx.text.includes('*斜体提醒* 以及 `npx ai-team`') &&
      artEx.text.includes('[外部指南](https://example.com/guide)') &&
      !artEx.text.includes('![流程总览]') &&
      artEx.media.length === 2 && artEx.media[0].url === `${BASE}/media/photo1.png` && artEx.media[0].alt === '流程总览' &&
      artEx.media[1].url === `${BASE}/media/photo2.jpg` && artEx.media[1].alt === '提示词示例' &&
      artEx.stats.replies === 61 && artEx.stats.retweets === 255 && artEx.stats.likes === 1237 && artEx.stats.bookmarks === 1488 &&
      artEx.stats.views === 82000),
    { artEx, err: captureArticle && captureArticle.error }
  );

  await page4.click('[data-testid="twitterArticleReadView"] [data-xsaver-btn="1"]');
  await page4.waitForFunction(
    () => {
      const b = document.querySelector('[data-testid="twitterArticleReadView"] [data-xsaver-btn="1"]');
      return b && ['done', 'partial', 'error', 'auth'].includes(b.dataset.state);
    },
    { timeout: 20000 }
  );
  const lastArticle = await optionsPage.evaluate(async () => (await chrome.storage.local.get('lastSave')).lastSave);
  check(
    'X Article 保存成功：source=dom / type=article / 标题进 lastSave.title / 目录与 md 同名 / 2 个附件',
    !!(lastArticle && lastArticle.ok === true && lastArticle.source === 'dom' && lastArticle.partial === false &&
      lastArticle.title === 'AI 一人公司：从 0 到 1 搭团队' &&
      /^\d{4}-\d{2}-\d{2}_AIFinderLab_1234567890123456789$/.test(lastArticle.folderName) &&
      lastArticle.mdName === `${lastArticle.folderName}.md` &&
      lastArticle.attachments.length === 2 && lastArticle.errors.length === 0 &&
      lastArticle.postMeta && lastArticle.postMeta.type === 'article' &&
      lastArticle.postMeta.url === 'https://x.com/AIFinderLab/article/1234567890123456789' &&
      lastArticle.postMeta.publishedAt === '2026-12-22T06:30:00.000Z'),
    lastArticle && { ok: lastArticle.ok, source: lastArticle.source, title: lastArticle.title, folderName: lastArticle.folderName, mdName: lastArticle.mdName, attachments: lastArticle.attachments, postMeta: lastArticle.postMeta, errors: lastArticle.errors }
  );
  const treeArticle = await snapshot();
  const mdArtEntry = lastArticle ? treeArticle.find((e) => e.path === `${lastArticle.folderName}/${lastArticle.folderName}.md`) : null;
  const mdArt = mdArtEntry ? mdArtEntry.text : '';
  const sizesArt = Object.fromEntries(treeArticle.filter((e) => e.kind === 'file' && lastArticle && e.path.startsWith(`${lastArticle.folderName}/附件/`)).map((e) => [e.path.split('/').pop(), e.size]));
  check(
    'X Article 落盘 Markdown：type=article / 标题 H1 / 正文层级与内联样式保留 / 附件引用与字节数一致',
    !!(mdArt &&
      mdArt.includes('type: "article"') &&
      mdArt.includes('source: "https://x.com/AIFinderLab/article/1234567890123456789"') &&
      mdArt.includes('# AI 一人公司：从 0 到 1 搭团队') &&
      mdArt.includes('## 岗位怎么分') &&
      mdArt.includes('> 少即是多') &&
      mdArt.includes('![流程总览](附件/01_dom1.png)') &&
      mdArt.includes('![提示词示例](附件/02_dom2.jpg)') &&
      (() => {
        const a = mdArt.indexOf('少即是多');
        const b = mdArt.indexOf('](附件/01_dom1.png)');
        const c = mdArt.indexOf('斜体提醒');
        const d = mdArt.indexOf('](附件/02_dom2.jpg)');
        const e = mdArt.indexOf('结尾段落。');
        return a >= 0 && a < b && b < c && c < d && d < e;
      })() &&
      mdArt.includes('likes: 1237') && mdArt.includes('views: 82000') &&
      sizesArt['01_dom1.png'] === 338114 && sizesArt['02_dom2.jpg'] === 180022),
    { mdArt: mdArt.slice(0, 1200), sizesArt }
  );
  report.markdownPreviewArticle = mdArt;
  await page4.screenshot({ path: path.join(ROOT, 'docs', 'm2-article.png') });
  await page4.close();

  // ---- 12. 视频封面兜底：webp→jpg 回退成功 / 全部 404 时为「部分成功」而非「保存失败」----
  const openMockPage = async (url, html, logTag) => {
    const pg = await browser.newPage();
    pg.on('pageerror', (e) => console.log(`[${logTag} pageerror]`, e.message));
    await pg.setRequestInterception(true);
    pg.on('request', (req) => {
      try {
        if (req.url() === url) req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
        else if (req.url().startsWith(BASE)) req.continue();
        else req.abort();
      } catch {
        /* ignore */
      }
    });
    await pg.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await pg.waitForSelector('[data-xsaver-btn="1"]', { timeout: 8000 });
    await pg.waitForFunction('!!document.getElementById("xsaver-fab-host")', { timeout: 5000 });
    return pg;
  };
  const readFab = (pg) =>
    pg.evaluate(() => {
      const root = document.getElementById('xsaver-fab-host').shadowRoot;
      const btn = root.querySelector('.fab');
      const toast = root.querySelector('.toast');
      return { state: btn.dataset.state, label: btn.textContent, toast: toast.textContent, toastShown: String(toast.className).includes('show') };
    });
  const waitLastSave = async (pred, timeoutMs = 20000) => {
    const t0 = Date.now();
    let ls = null;
    while (Date.now() - t0 < timeoutMs) {
      ls = await optionsPage.evaluate(async () => (await chrome.storage.local.get('lastSave')).lastSave);
      if (ls && pred(ls)) return ls;
      await sleep(150);
    }
    return ls;
  };

  const page5 = await openMockPage('https://x.com/PosterUser/status/2135543154183111001', videoPosterHtml(), 'poster-ok');
  await page5.click('#vt-ok [data-xsaver-btn="1"]');
  const lastPosterOk = await waitLastSave((ls) => ls.folderName && /PosterUser_2135543154183111001/.test(ls.folderName) && ls.errors && ls.errors.length !== undefined);
  const treePoster = await snapshot();
  const posterFilenames = lastPosterOk ? (treePoster.find((e) => e.path === `${lastPosterOk.folderName}/`) ? treePoster.filter((e) => e.kind === 'file' && e.path.startsWith(`${lastPosterOk.folderName}/附件/`)).map((e) => ({ name: e.path.split('/').pop(), size: e.size })) : []) : [];
  const lastPosterTree = await page5.evaluate(() => {
    const b = document.querySelector('#vt-ok [data-xsaver-btn="1"]');
    return { state: b ? b.dataset.state : '', label: b ? b.textContent : '' };
  });
  check(
    '视频封面 webp 原地址 404：自动回退 jpg 成功，封面以 01_dom1_poster.jpg 落盘（180022B）、无错误',
    !!(lastPosterOk && lastPosterOk.ok === true && lastPosterOk.partial === false && lastPosterOk.mdWritten === true && lastPosterOk.errors.length === 0 &&
      lastPosterOk.attachments.length === 1 && lastPosterOk.attachments[0].filename === '01_dom1_poster.jpg' && lastPosterOk.attachments[0].bytes === 180022 &&
      posterFilenames.some((f) => f.name === '01_dom1_poster.jpg' && f.size === 180022) && lastPosterTree.state === 'done'),
    { lastPosterOk: lastPosterOk && { ok: lastPosterOk.ok, partial: lastPosterOk.partial, errors: lastPosterOk.errors, attachments: lastPosterOk.attachments }, posterFilenames, lastPosterTree }
  );
  await page5.close();

  const page6 = await openMockPage('https://x.com/PosterUser/status/2135543154183111002', videoBadPosterHtml(), 'poster-bad');
  await page6.evaluate(() => document.getElementById('xsaver-fab-host').shadowRoot.querySelector('.fab').click());
  const lastPosterBad = await waitLastSave((ls) => ls.folderName && /PosterUser_2135543154183111002/.test(ls.folderName) && ls.errors && ls.errors.length !== undefined);
  let fabBad = await readFab(page6);
  for (let i = 0; i < 20 && !['partial', 'error'].includes(fabBad.state); i++) {
    await sleep(150);
    fabBad = await readFab(page6);
  }
  check(
    '封面所有候选都 404：Markdown 已写入并显示「部分成功 / ⚠ 部分」（不再误报保存失败），lastSave ok=true + partial=true',
    !!(lastPosterBad && lastPosterBad.ok === true && lastPosterBad.partial === true && lastPosterBad.mdWritten === true &&
      lastPosterBad.errors.length === 1 && lastPosterBad.errors[0].code === 'HTTP_404' && /_poster\.jpg$/.test(lastPosterBad.errors[0].filename) &&
      fabBad.state === 'partial' && fabBad.label === '部分成功' && fabBad.toastShown && fabBad.toast.includes('Markdown 已保存') && fabBad.toast.includes('1 个附件失败') && !fabBad.toast.includes('保存失败')),
    { lastPosterBad: lastPosterBad && { ok: lastPosterBad.ok, partial: lastPosterBad.partial, mdWritten: lastPosterBad.mdWritten, errors: lastPosterBad.errors }, fabBad }
  );
  await page6.close();

  // ---- 13. 换推文后状态不能带到新推文：SPA 路由切换 / React 复用 DOM / 时间线滚动目标变化 ----
  const page7 = await openMockPage('https://x.com/Spauser', spaHtml(), 'spa');
  const readButtons = (pg) =>
    pg.evaluate(() => {
      const info = (sel) => {
        const b = document.querySelector(`${sel} [data-xsaver-btn="1"]`);
        return b ? { state: b.dataset.state, label: b.textContent } : null;
      };
      return { a: info('#spa-a'), b: info('#spa-b') };
    });
  await page7.click('#spa-a [data-xsaver-btn="1"]');
  const lastSpaA = await waitLastSave((ls) => ls.folderName && /Spauser_7000000000000000001/.test(ls.folderName) && ls.errors && ls.errors.length !== undefined);
  let fabSpaA = await readFab(page7);
  for (let i = 0; i < 20 && fabSpaA.state !== 'done'; i++) {
    await sleep(150);
    fabSpaA = await readFab(page7);
  }
  const btnsSpaA = await readButtons(page7);
  check(
    '保存第一条推文后：该推文按钮与悬浮按钮显示已保存，另一条推文仍为「存 MD」',
    !!(lastSpaA && lastSpaA.ok === true && btnsSpaA.a && btnsSpaA.a.state === 'done' && btnsSpaA.a.label.includes('已存') &&
      btnsSpaA.b && btnsSpaA.b.state === 'idle' && btnsSpaA.b.label === '存 MD' &&
      fabSpaA.state === 'done' && fabSpaA.label.includes('已保存') && fabSpaA.toastShown),
    { btnsSpaA, fabSpaA }
  );

  // SPA 路由切换到另一条推文（pushState，不刷新页面）
  await page7.evaluate(() => history.pushState({}, '', '/Spauser/status/7000000000000000002'));
  await sleep(2600);
  const fabSpaNav = await readFab(page7);
  check(
    'SPA 切换到另一条推文后：悬浮按钮回到「保存为 Markdown」、旧气泡收起（不再显示已保存）',
    fabSpaNav.state === 'idle' && fabSpaNav.label === '保存为 Markdown' && !fabSpaNav.toastShown,
    fabSpaNav
  );

  // React 复用原 DOM 容器换成了另一条推文：旧「✓ 已存」按钮要重置
  await page7.evaluate(() => {
    const a = document.querySelector('#spa-a');
    const link = a.querySelector('a[href*="/status/"]');
    if (link) link.setAttribute('href', '/Spauser/status/7000000000000000003');
    const text = a.querySelector('[data-testid="tweetText"]');
    if (text) text.textContent = '复用容器里的另一条推文';
  });
  await sleep(2600);
  const btnsAfterReuse = await readButtons(page7);
  check(
    'React 复用 DOM 换成另一条推文后：旧推文的「✓ 已存」按钮重置为「存 MD」',
    btnsAfterReuse.a && btnsAfterReuse.a.state === 'idle' && btnsAfterReuse.a.label === '存 MD',
    btnsAfterReuse
  );

  // 时间线滚动：回到时间线地址（无单条推文 ID）、保存第二条推文后滚回第一条，悬浮按钮不应继续显示第二条的「已保存」
  await page7.evaluate(() => history.pushState({}, '', '/Spauser'));
  await sleep(1500);
  await page7.evaluate(() => document.querySelector('#spa-b').scrollIntoView({ block: 'center' }));
  await sleep(300);
  await page7.click('#spa-b [data-xsaver-btn="1"]');
  const lastSpaB = await waitLastSave((ls) => ls.folderName && /Spauser_7000000000000000002/.test(ls.folderName) && ls.errors && ls.errors.length !== undefined);
  let fabSpaB = await readFab(page7);
  for (let i = 0; i < 20 && fabSpaB.state !== 'done'; i++) {
    await sleep(150);
    fabSpaB = await readFab(page7);
  }
  await page7.evaluate(() => window.scrollTo(0, 0));
  await sleep(2400);
  const fabSpaBack = await readFab(page7);
  check(
    '时间线滚动到另一条推文后：悬浮按钮重置为「保存为 Markdown」，不残留上一条的已保存状态',
    !!(lastSpaB && lastSpaB.ok === true && lastSpaB.folderName.includes('Spauser_7000000000000000002') &&
      fabSpaB.state === 'done' && fabSpaBack.state === 'idle' && fabSpaBack.label === '保存为 Markdown' && !fabSpaBack.toastShown),
    { fabSpaB, fabSpaBack, folderB: lastSpaB && lastSpaB.folderName }
  );
  await page7.close();

  // ---- 14. /status/<id> 形式发布的 X Article：GraphQL 只有 preview_text，正文必须从阅读区 DOM 取全 ----
  const page8 = await browser.newPage();
  page8.on('pageerror', (e) => console.log('[status-article pageerror]', e.message));
  await page8.setRequestInterception(true);
  page8.on('request', (req) => {
    const url = req.url();
    try {
      if (url === 'https://x.com/renagonzaga/status/2136794692255703393') {
        req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: statusArticleHtml() });
      } else if (url.includes('/i/api/graphql/')) {
        req.respond({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(statusArticlePreviewJson()) });
      } else if (url.startsWith(BASE)) {
        req.continue();
      } else {
        req.abort();
      }
    } catch {
      /* ignore */
    }
  });
  await page8.goto('https://x.com/renagonzaga/status/2136794692255703393', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page8.waitForFunction('window.__mockFetched === true', { timeout: 10000 });
  await page8.waitForSelector('[data-testid="twitterArticleReadView"] [data-xsaver-btn="1"]', { timeout: 8000 });
  await sleep(600);
  const diagStatusArticle = await optionsPage.evaluate(async () => (await chrome.storage.local.get('contentDiag')).contentDiag);
  check(
    'status 地址下的 Article 页：识别为文章阅读区（rootMethod=article-status）、缓存 GraphQL 摘要推文',
    !!(diagStatusArticle && diagStatusArticle.rootMethod === 'article-status' && diagStatusArticle.articles === 1 &&
      diagStatusArticle.cache >= 1 && diagStatusArticle.methods && diagStatusArticle.methods.article === 1),
    diagStatusArticle && { rootMethod: diagStatusArticle.rootMethod, articles: diagStatusArticle.articles, cache: diagStatusArticle.cache, methods: diagStatusArticle.methods }
  );

  await page8.click('[data-testid="twitterArticleReadView"] [data-xsaver-btn="1"]');
  await page8.waitForFunction(
    () => {
      const b = document.querySelector('[data-testid="twitterArticleReadView"] [data-xsaver-btn="1"]');
      return b && ['done', 'partial', 'error', 'auth'].includes(b.dataset.state);
    },
    { timeout: 20000 }
  );
  const lastStatusArticle = await optionsPage.evaluate(async () => (await chrome.storage.local.get('lastSave')).lastSave);
  check(
    'Article 摘要推文保存：GraphQL 摘要 + DOM 全文合并（source=graphql+dom），保留推文统计，无误导警告',
    !!(lastStatusArticle && lastStatusArticle.ok === true && lastStatusArticle.partial === false &&
      lastStatusArticle.source === 'graphql+dom' && lastStatusArticle.title === '公众号 100W 收益，今日违背祖训！5 大爆款赛道 0-1 实操全公开' &&
      Array.isArray(lastStatusArticle.warnings) && lastStatusArticle.warnings.length === 0 &&
      lastStatusArticle.attachments.length === 2 && lastStatusArticle.errors.length === 0 &&
      lastStatusArticle.postMeta && lastStatusArticle.postMeta.type === 'article' &&
      lastStatusArticle.postMeta.id === '2136794692255703393' &&
      lastStatusArticle.postMeta.url === 'https://x.com/renagonzaga/status/2136794692255703393' &&
      lastStatusArticle.postMeta.stats.likes === 466 && lastStatusArticle.postMeta.stats.views === 60660),
    lastStatusArticle && { ok: lastStatusArticle.ok, source: lastStatusArticle.source, title: lastStatusArticle.title, warnings: lastStatusArticle.warnings, attachments: lastStatusArticle.attachments, postMeta: lastStatusArticle.postMeta, errors: lastStatusArticle.errors }
  );
  const treeStatusArticle = await snapshot();
  const mdStatusEntry = lastStatusArticle ? treeStatusArticle.find((e) => e.path === `${lastStatusArticle.folderName}/${lastStatusArticle.mdName}`) : null;
  const mdStatus = mdStatusEntry ? mdStatusEntry.text : '';
  check(
    '/status/ Article 落盘 Markdown 含完整正文（不是只有第一段摘要）：小标题/粗体/列表/结尾段/图片附件都在',
    !!(mdStatus &&
      mdStatus.includes('type: "article"') &&
      mdStatus.includes('source: "https://x.com/renagonzaga/status/2136794692255703393"') &&
      mdStatus.includes('# 公众号 100W 收益，今日违背祖训！5 大爆款赛道 0-1 实操全公开') &&
      mdStatus.includes('同样是在做公众号流量主') &&
      mdStatus.includes('## 一、赛道怎么选') &&
      mdStatus.includes('这是后面正文第一段，包含**关键词**。') &&
      mdStatus.includes('- 先看需求\n- 再看供给') &&
      mdStatus.includes('结尾段落：全文完。') &&
      mdStatus.includes('![段落内图](附件/01_dom1.jpg)') &&
      mdStatus.includes('![赛道图](附件/02_dom2.png)') &&
      (() => {
        // 非 atomic 块里的图片按页面顺序落在第一段与列表之间；atomic 块里的图片落在列表与结尾段之间
        const t1 = mdStatus.indexOf('这是后面正文第一段');
        const i1 = mdStatus.indexOf('](附件/01_dom1.jpg)');
        const l1 = mdStatus.indexOf('- 先看需求');
        const l2 = mdStatus.indexOf('- 再看供给');
        const i2 = mdStatus.indexOf('](附件/02_dom2.png)');
        const end = mdStatus.indexOf('结尾段落：全文完。');
        return t1 >= 0 && t1 < i1 && i1 < l1 && l1 < l2 && l2 < i2 && i2 < end;
      })() &&
      mdStatus.includes('likes: 466') && mdStatus.includes('views: 60660')),
    { mdStatus: mdStatus.slice(0, 1500) }
  );
  await page8.close();

  report.checks = checks;
  report.passed = checks.filter((c) => c.pass).length;
  report.total = checks.length;
  report.allPassed = report.passed === report.total;
  exitCode = report.allPassed ? 0 : 1;
} catch (err) {
  console.error('[verify-m1] 失败：', err && err.stack ? err.stack : err);
  report.fatalError = String(err && err.stack ? err.stack : err);
  exitCode = 2;
} finally {

  report.checks = checks;
  report.passed = checks.filter((c) => c.pass).length;
  report.total = checks.length;
  report.allPassed = report.passed === report.total && exitCode === 0;
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  if (browser) await browser.close().catch(() => {});
  if (serverProcRef) serverProcRef.kill('SIGTERM');
  fs.rmSync(userDataDir, { recursive: true, force: true });
  console.log(`\n通过：${report.passed}/${report.total}；报告已写入：${REPORT_PATH}`);
}
process.exit(exitCode);
