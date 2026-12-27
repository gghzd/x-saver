// M1 单元测试：归一化 + Markdown 生成 + 命名/设置开关（合成 fixture，不依赖网络）
// 用法：node scripts/test-m1.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SETTINGS } from '../extension/shared/settings.js';
import { formatDateLocal, slugify, sanitizeName, renderTemplate } from '../extension/shared/templates.js';
import {
  normalizeGraphqlTweet,
  normalizeDomPayload,
  expandText,
  pickVideoVariant,
  toOrigUrl,
  extFromUrl,
  mediaFallbackUrls,
  articleDetailsFromEntity,
  mergePostSources,
} from '../extension/shared/normalize.js';
import { buildSaveJob, computeTitle } from '../extension/shared/markdown.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const loadFixture = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/synthetic', name), 'utf8'));
const resultOf = (fx) => fx.data.tweetResult.result;

const NOW = new Date('2026-12-23T03:00:00.000Z');
const DATE = formatDateLocal(NOW);

let passed = 0;
let failed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    failures.push({ name, error: err && err.message ? err.message : String(err) });
    console.log(`FAIL  ${name}\n      ${err && err.message ? err.message : err}`);
  }
}

const photosFx = loadFixture('tweet-photos-quote.json');
const videoFx = loadFixture('tweet-video.json');
const gifFx = loadFixture('tweet-gif.json');
const noteFx = loadFixture('tweet-note.json');

const photosPost = normalizeGraphqlTweet(resultOf(photosFx), { settings: DEFAULT_SETTINGS });
const videoPost = normalizeGraphqlTweet(resultOf(videoFx), { settings: DEFAULT_SETTINGS });
const gifPost = normalizeGraphqlTweet(resultOf(gifFx), { settings: DEFAULT_SETTINGS });
const notePost = normalizeGraphqlTweet(resultOf(noteFx), { settings: DEFAULT_SETTINGS });

// ---------------- 基础纯函数 ----------------
test('工具函数：模板 / 清洗 / slug / 日期', () => {
  assert.equal(renderTemplate('{date}_{handle}_{id}', { date: '2026-12-23', handle: 'NASA', id: '123' }), '2026-12-23_NASA_123');
  assert.equal(renderTemplate('{seq}_{key}.{ext}', { seq: 'q01', key: '3_A', ext: 'jpg' }), 'q01_3_A.jpg');
  assert.equal(sanitizeName('a/b:c*?"<>|  d'), 'a_b_c_d');
  assert.equal(sanitizeName('附件'), '附件');
  assert.equal(sanitizeName(''), 'untitled');
  assert.equal(slugify('Hello World! 你好'), 'hello-world');
  assert.equal(formatDateLocal(new Date(2026, 11, 23)), '2026-12-23');
});

test('expandText：展开 t.co、去掉媒体占位链接、保留 @ / # / 换行', () => {
  const out = expandText('看 @某人 #话题 https://t.co/x https://t.co/m', [{ url: 'https://t.co/x', expanded_url: 'https://example.com/a' }], [
    { url: 'https://t.co/m' },
  ]);
  assert.equal(out, '看 @某人 #话题 https://example.com/a');
});

test('toOrigUrl / extFromUrl：仅改写 twimg，本地地址原样保留', () => {
  assert.equal(toOrigUrl('https://pbs.twimg.com/media/AAA?format=jpg&name=small'), 'https://pbs.twimg.com/media/AAA?format=jpg&name=orig');
  assert.equal(toOrigUrl('https://pbs.twimg.com/media/AAA.jpg'), 'https://pbs.twimg.com/media/AAA.jpg?name=orig');
  assert.equal(toOrigUrl('http://127.0.0.1:8787/media/photo1.png'), 'http://127.0.0.1:8787/media/photo1.png');
  assert.equal(extFromUrl('https://pbs.twimg.com/media/AAA?format=png&name=orig', 'jpg'), 'png');
  assert.equal(extFromUrl('http://127.0.0.1:8787/media/photo2.jpg', 'jpg'), 'jpg');
});

test('pickVideoVariant：过滤 HLS / 纯音频，按清晰度上限选最高码率', () => {
  const variants = videoFx.data.tweetResult.result.legacy.extended_entities.media[0].video_info.variants;
  assert.match(pickVideoVariant(variants, 1080).url, /1920x1080\/vid1080\.mp4(\?|$)/);
  assert.match(pickVideoVariant(variants, 720).url, /1280x720\/vid720\.mp4(\?|$)/);
  assert.match(pickVideoVariant(variants, 0).url, /1920x1080\/vid1080\.mp4(\?|$)/);
  // 上限低于所有档位时取最小档，而不是不选或选最大
  assert.match(pickVideoVariant(variants, 240).url, /640x360\/vid360\.mp4(\?|$)/);
  assert.equal(pickVideoVariant([{ content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/x.m3u8' }], 1080), null);
});

// ---------------- 归一化 ----------------
test('图文 + 引用：解析字段、统计、图片 orig、引用递归', () => {
  assert.equal(photosPost.id, '2034567890123');
  assert.equal(photosPost.handle, 'NASA');
  assert.equal(photosPost.author, 'NASA');
  assert.equal(photosPost.url, 'https://x.com/NASA/status/2034567890123');
  assert.equal(photosPost.publishedAt, '2026-12-22T08:00:00.000Z');
  assert.equal(photosPost.text, '火星日落真的很美 🌅 https://example.com/mars');
  assert.deepEqual(photosPost.stats, { likes: 1234, retweets: 56, replies: 7, bookmarks: 89, views: 10000 });
  assert.equal(photosPost.media.length, 2);
  assert.equal(photosPost.media[0].url, 'https://pbs.twimg.com/media/AAA?format=jpg&name=orig');
  assert.equal(photosPost.media[0].ext, 'jpg');
  assert.equal(photosPost.media[0].alt, '火星日落');
  assert.equal(photosPost.media[1].url, 'https://pbs.twimg.com/media/AAB?format=png&name=orig');
  assert.equal(photosPost.media[1].ext, 'png');
  assert.ok(photosPost.quote, '应解析出引用推文');
  assert.equal(photosPost.quote.handle, 'ESA');
  assert.equal(photosPost.quote.author, 'European Space Agency');
  assert.equal(photosPost.quote.text, '引用推文正文 #太空 https://example.org/esa');
  assert.equal(photosPost.quote.media.length, 1);
  assert.equal(photosPost.quote.media[0].url, 'https://pbs.twimg.com/media/QAA?format=jpg&name=orig');
  assert.equal(photosPost.source, 'graphql');
});

test('Video：按 maxVideoHeight 选 mp4，poster 取 orig', () => {
  assert.equal(videoPost.media.length, 1);
  assert.equal(videoPost.media[0].kind, 'video');
  assert.match(videoPost.media[0].url, /1920x1080\/vid1080\.mp4(\?|$)/);
  assert.equal(videoPost.media[0].height, 1080);
  assert.equal(videoPost.media[0].ext, 'mp4');
  assert.equal(videoPost.media[0].poster, 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/poster.jpg?name=orig');
  const p720 = normalizeGraphqlTweet(resultOf(videoFx), { settings: { maxVideoHeight: 720 } });
  assert.match(p720.media[0].url, /1280x720\/vid720\.mp4(\?|$)/);
  assert.equal(p720.media[0].height, 720);
});

test('GIF：animated_gif → mp4，kind=gif', () => {
  assert.equal(gifPost.media[0].kind, 'gif');
  assert.equal(gifPost.media[0].url, 'https://video.twimg.com/tweet_video/CCC.mp4');
  assert.equal(gifPost.media[0].ext, 'mp4');
  assert.equal(gifPost.media[0].poster, 'https://pbs.twimg.com/tweet_video_thumb/CCC.jpg?name=orig');
});

test('长推文（note_tweet）+ TweetWithVisibilityResults 包装：取全文与 entity_set 展开', () => {
  assert.equal(notePost.id, '2040000000003');
  assert.equal(notePost.author, '长文作者');
  assert.equal(
    notePost.text,
    '这是完整长文第一段，包含 @朋友 与 #长文测试。\n\n第二段继续展开，末尾是链接 https://example.net/long-article'
  );
  assert.ok(!notePost.text.includes('旧版截断文本'));
  assert.equal(notePost.stats.views, 8888);
});

test('DOM 兜底：normalizeDomPayload 生成最小 Post', () => {
  const dom = {
    id: '9999999999',
    handle: 'DOMUser',
    author: 'DOM 用户',
    text: 'DOM 兜底文本 #测试\n第二行',
    publishedAt: '2026-12-22T01:02:03.000Z',
    stats: { likes: 12000, replies: 5, retweets: 2, bookmarks: 1, views: 300 },
    media: [{ kind: 'photo', url: 'https://pbs.twimg.com/media/DOM?format=jpg&name=small', alt: '兜底图' }],
  };
  const post = normalizeDomPayload(dom, { settings: DEFAULT_SETTINGS });
  assert.equal(post.source, 'dom');
  assert.equal(post.url, 'https://x.com/DOMUser/status/9999999999');
  assert.equal(post.handle, 'DOMUser');
  assert.equal(post.media[0].url, 'https://pbs.twimg.com/media/DOM?format=jpg&name=orig');
  assert.equal(post.media[0].ext, 'jpg');
  assert.equal(normalizeDomPayload({ id: 'abc', text: 'x' }), null);
});

test('toOrigUrl / 封面兜底：webp 缩略图归一到 jpg，amplify_video_thumb 有兜底候选', () => {
  // 新版 X 视频封面：format=webp&name=medium → 换 orig 时同时把 format 归一到 jpg
  const posterRaw = 'https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC?format=webp&name=medium';
  assert.equal(toOrigUrl(posterRaw), 'https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC?format=jpg&name=orig');

  const fb = mediaFallbackUrls('https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC?format=webp&name=orig');
  assert.equal(fb[0], 'https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC?format=jpg&name=orig');
  assert.ok(fb.includes('https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC?format=jpg&name=large'));
  assert.ok(fb.includes('https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC?format=jpg&name=medium'));
  assert.ok(fb.includes('https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC'));
  assert.ok(fb.includes('https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC.jpg'));
  assert.ok(!fb.includes('https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC?format=webp&name=orig'));

  // 普通图文原图（jpg+orig）：原地址失败时退到 large 与无参数裸地址
  assert.deepEqual(mediaFallbackUrls('https://pbs.twimg.com/media/AAA?format=jpg&name=orig'), [
    'https://pbs.twimg.com/media/AAA?format=jpg&name=large',
    'https://pbs.twimg.com/media/AAA',
  ]);
  // 非 twimg 且无 format 参数：不生成候选
  assert.deepEqual(mediaFallbackUrls('http://127.0.0.1:8787/media/photo1.png'), []);
  // 带 format=webp 的任意 URL（测试服务模拟兜底）：先试 format=jpg，再试 large / 裸地址
  assert.deepEqual(mediaFallbackUrls('http://127.0.0.1:8787/media/poster?format=webp&name=orig'), [
    'http://127.0.0.1:8787/media/poster?format=jpg&name=orig',
    'http://127.0.0.1:8787/media/poster?format=jpg&name=large',
    'http://127.0.0.1:8787/media/poster',
  ]);
});

test('DOM 视频封面（webp）：poster 归一为 jpg+orig，退化为封面图时文件名用 .jpg', () => {
  const dom = {
    id: '2135543154183111114',
    handle: 'realxds',
    author: '真诚小道士',
    text: '视频封面兜底测试',
    publishedAt: '2026-12-23T01:08:00.000Z',
    stats: { likes: 55, retweets: 1, replies: 5, bookmarks: 65, views: 5813 },
    media: [
      {
        kind: 'video',
        url: null,
        poster: 'https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC?format=webp&name=medium',
        alt: '',
      },
    ],
  };
  const post = normalizeDomPayload(dom, { settings: DEFAULT_SETTINGS });
  assert.equal(post.media[0].poster, 'https://pbs.twimg.com/amplify_video_thumb/2135543092078166016/img/mhrHOeFkLLsgFvHC?format=jpg&name=orig');
  const built = buildSaveJob(post, DEFAULT_SETTINGS, { now: NOW });
  assert.deepEqual(built.job.media.map((m) => m.filename), ['01_dom1_poster.jpg']);
  assert.ok(built.markdown.includes('![视频封面](附件/01_dom1_poster.jpg)'));
  assert.ok(built.markdown.includes('[原帖链接](https://x.com/realxds/status/2135543154183111114)'));

  // 未经 toOrigUrl 的 webp URL（例如非 twimg 域名）也统一按 jpg 命名
  const raw = structuredClone(post);
  raw.media[0].poster = 'https://pbs.twimg.com/amplify_video_thumb/1/img/X?format=webp&name=orig';
  const built2 = buildSaveJob(raw, DEFAULT_SETTINGS, { now: NOW });
  assert.deepEqual(built2.job.media.map((m) => m.filename), ['01_dom1_poster.jpg']);
});

test('X Article GraphQL：真实形状只有 preview_text 时标记 articlePreviewOnly，不把摘要当全文', () => {
  const previewTweet = {
    rest_id: '2136794692255703393',
    core: { user_results: { result: { core: { screen_name: 'renagonzaga', name: '生于Ai' } } } },
    views: { count: '60660' },
    legacy: {
      full_text: '',
      created_at: 'Sat Dec 26 12:02:09 +0000 2026',
      favorite_count: 466,
      retweet_count: 68,
      reply_count: 49,
      bookmark_count: 772,
    },
    article: {
      article_results: {
        result: {
          rest_id: '9000000000000000001',
          title: '公众号 100W 收益，今日违背祖训！5 大爆款赛道 0-1 实操全公开',
          preview_text: '同样是在做公众号流量主，为什么有人每天苦熬两千字阅读不到两百？',
        },
      },
    },
  };
  const p = normalizeGraphqlTweet(previewTweet, { settings: DEFAULT_SETTINGS });
  assert.equal(p.type, 'article');
  assert.equal(p.articlePreviewOnly, true);
  assert.equal(p.articleId, '9000000000000000001');
  assert.equal(p.articleTitle, '公众号 100W 收益，今日违背祖训！5 大爆款赛道 0-1 实操全公开');
  assert.equal(p.text, '同样是在做公众号流量主，为什么有人每天苦熬两千字阅读不到两百？');
  assert.equal(p.stats.likes, 466);
  assert.equal(p.stats.views, 60660);
});

test('X Article GraphQL：content_state（blocks/entity_map）转 Markdown（标题/粗体/链接/列表/图片/引用）', () => {
  const artRes = {
    rest_id: '9002',
    title: '长文标题',
    preview_text: '摘要第一段',
    media_entities: [
      { media_id: '111', media_key: '3_ART1', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/ART1?format=jpg&name=large' },
    ],
    content_state: {
      blocks: [
        { key: 'b1', type: 'header-one', text: '小标题', inlineStyleRanges: [], entityRanges: [] },
        {
          key: 'b2',
          type: 'unstyled',
          text: '第一段 有粗体和链接',
          inlineStyleRanges: [{ offset: 4, length: 2, style: 'Bold' }],
          entityRanges: [{ offset: 8, length: 2, key: 0 }],
        },
        { key: 'b3', type: 'unordered-list-item', text: '要点一', inlineStyleRanges: [], entityRanges: [] },
        { key: 'b4', type: 'unordered-list-item', text: '要点二', inlineStyleRanges: [], entityRanges: [] },
        { key: 'b5', type: 'atomic', text: ' ', inlineStyleRanges: [], entityRanges: [{ offset: 0, length: 1, key: 1 }] },
        { key: 'b6', type: 'blockquote', text: '引用一句', inlineStyleRanges: [], entityRanges: [] },
      ],
      entity_map: [
        { key: 0, value: { type: 'LINK', data: { url: 'https://example.com/a' } } },
        { key: 1, value: { type: 'MEDIA', data: { media_items: [{ media_id: '111' }] } } },
      ],
    },
  };
  const details = articleDetailsFromEntity(artRes, { settings: DEFAULT_SETTINGS });
  assert.equal(details.complete, true);
  assert.equal(details.bodyFrom, 'content_state');
  assert.ok(details.text.includes('第一段 **有粗**体和[链接](https://example.com/a)'), details.text);
  assert.ok(details.text.includes('# 小标题'));
  assert.ok(details.text.includes('- 要点一\n- 要点二'));
  assert.ok(details.text.includes('> 引用一句'));
  assert.ok(!details.text.includes('摘要第一段'));
  assert.equal(details.media.length, 1);
  assert.equal(details.media[0].url, 'https://pbs.twimg.com/media/ART1?format=jpg&name=orig');

  // 嵌进推文 GraphQL 结果：不再标记 preview-only
  const tweet = {
    rest_id: '2136794692255703399',
    core: { user_results: { result: { core: { screen_name: 'renagonzaga', name: '生于Ai' } } } },
    legacy: { full_text: '', created_at: 'Sat Dec 26 12:02:09 +0000 2026' },
    article: { article_results: { result: artRes } },
  };
  const post = normalizeGraphqlTweet(tweet, { settings: DEFAULT_SETTINGS });
  assert.equal(post.type, 'article');
  assert.equal(!!post.articlePreviewOnly, false);
  assert.ok(post.text.includes('引用一句'));
  assert.equal(post.media.length, 1);
});

test('mergePostSources：GraphQL 只有摘要 + DOM 拿到全文 → 保留 GraphQL 统计、正文用 DOM、清除 preview 标记', () => {
  const previewTweet = {
    rest_id: '2136794692255703393',
    core: { user_results: { result: { core: { screen_name: 'renagonzaga', name: '生于Ai' } } } },
    views: { count: '60660' },
    legacy: { full_text: '', created_at: 'Sat Dec 26 12:02:09 +0000 2026', favorite_count: 466, bookmark_count: 772 },
    article: { article_results: { result: { rest_id: '9001', title: '文章标题', preview_text: '只有第一段摘要' } } },
  };
  const gqlPost = normalizeGraphqlTweet(previewTweet, { settings: DEFAULT_SETTINGS });
  const domPost = normalizeDomPayload(
    {
      id: '2136794692255703393',
      url: 'https://x.com/renagonzaga/status/2136794692255703393',
      handle: 'renagonzaga',
      author: '生于Ai',
      articleTitle: '文章标题',
      type: 'article',
      text: '# 小标题\n\n第一段摘要\n\n## 第二部分\n\n后面还有很多内容。',
      publishedAt: '2026-12-26T12:02:09.000Z',
      stats: { likes: 1 },
      media: [{ kind: 'photo', url: 'https://pbs.twimg.com/media/FULL?format=jpg&name=orig', alt: '' }],
    },
    { settings: DEFAULT_SETTINGS }
  );
  const merged = mergePostSources({ graphqlPost: gqlPost, domPost, articleResult: null, settings: DEFAULT_SETTINGS });
  assert.equal(merged.source, 'graphql+dom');
  assert.equal(merged.type, 'article');
  assert.equal(!!merged.articlePreviewOnly, false);
  assert.ok(merged.text.includes('后面还有很多内容。'));
  assert.equal(merged.stats.likes, 466);
  assert.equal(merged.stats.views, 60660);
  assert.equal(merged.media.length, 1);

  // 只有摘要、没有 DOM 全文：保持 preview 标记（后台据此给出警告）
  const noDom = mergePostSources({ graphqlPost: gqlPost, domPost: null, articleResult: null, settings: DEFAULT_SETTINGS });
  assert.equal(noDom.articlePreviewOnly, true);

  // 拦截到完整 ArticleEntity：优先用 content_state 正文，保留推文统计
  const fullArt = {
    rest_id: '9001',
    title: '文章标题',
    content_state: {
      blocks: [
        { key: 'a', type: 'unstyled', text: '完整第一段', inlineStyleRanges: [], entityRanges: [] },
        { key: 'b', type: 'unstyled', text: '完整第二段', inlineStyleRanges: [], entityRanges: [] },
      ],
      entity_map: [],
    },
  };
  const withArt = mergePostSources({ graphqlPost: gqlPost, domPost: null, articleResult: fullArt, settings: DEFAULT_SETTINGS });
  assert.equal(!!withArt.articlePreviewOnly, false);
  assert.equal(withArt.text, '完整第一段\n\n完整第二段');
  assert.equal(withArt.stats.likes, 466);
  assert.equal(withArt.articleTitle, '文章标题');
});

test('X Article 兜底：normalizeDomPayload 保留 /article/ 链接、type=article 与文章标题', () => {
  const dom = {
    id: '1234567890123456789',
    url: 'https://x.com/AIFinderLab/article/1234567890123456789',
    handle: 'AIFinderLab',
    author: 'AI 折腾哥',
    articleTitle: 'AI 一人公司：从 0 到 1 搭团队',
    type: 'article',
    text: '## 岗位怎么分\n\n- 先定流程\n- 再上工具',
    publishedAt: '2026-12-22T06:30:00.000Z',
    stats: { likes: 1237, retweets: 255, replies: 61, bookmarks: 1488, views: 82000 },
    media: [{ kind: 'photo', url: 'https://pbs.twimg.com/media/ART?format=png', alt: '流程总览' }],
  };
  const post = normalizeDomPayload(dom, { settings: DEFAULT_SETTINGS });
  assert.equal(post.source, 'dom');
  assert.equal(post.type, 'article');
  assert.equal(post.articleTitle, 'AI 一人公司：从 0 到 1 搭团队');
  assert.equal(post.url, 'https://x.com/AIFinderLab/article/1234567890123456789');
  assert.equal(post.handle, 'AIFinderLab');
  assert.equal(post.author, 'AI 折腾哥');
  assert.equal(post.stats.views, 82000);
  assert.equal(post.media[0].url, 'https://pbs.twimg.com/media/ART?format=png&name=orig');

  const built = buildSaveJob(post, DEFAULT_SETTINGS, { now: NOW });
  assert.ok(built.markdown.includes('type: "article"'));
  assert.ok(built.markdown.includes('# AI 一人公司：从 0 到 1 搭团队'));
  assert.ok(built.markdown.includes('## 岗位怎么分'));
  assert.equal(built.job.folderName, `${DATE}_AIFinderLab_1234567890123456789`);

  // 未显式给类型/标题时仍是普通推文，不误标 article
  const plain = normalizeDomPayload({ id: '42', handle: 'X', text: 'hi' });
  assert.equal(plain.type, 'tweet');
  assert.equal(plain.articleTitle, undefined);
});

// ---------------- Markdown 生成 ----------------
test('图文 + 引用：默认设置生成完整 Markdown 与附件清单', () => {
  const built = buildSaveJob(photosPost, DEFAULT_SETTINGS, { now: NOW });
  const folder = `${DATE}_NASA_2034567890123`;
  assert.equal(built.job.folderName, folder);
  assert.equal(built.job.mdName, `${folder}.md`);
  assert.equal(built.job.attachDirName, '附件');
  assert.deepEqual(
    built.job.media.map((m) => m.filename),
    ['01_3_AAA.jpg', '02_3_AAB.png', 'q01_3_QAA.jpg']
  );
  assert.equal(built.job.media[0].url, 'https://pbs.twimg.com/media/AAA?format=jpg&name=orig');
  assert.equal(built.job.media[2].url, 'https://pbs.twimg.com/media/QAA?format=jpg&name=orig');
  assert.deepEqual(built.job.options, { concurrency: 2, retries: 1 });

  const md = built.markdown;
  assert.ok(md.startsWith('---\n'));
  assert.ok(md.includes('title: "火星日落真的很美 🌅 https://example.com/mars"'));
  assert.ok(md.includes('source: "https://x.com/NASA/status/2034567890123"'));
  assert.ok(md.includes('author: "NASA"'));
  assert.ok(md.includes('handle: "@NASA"'));
  assert.ok(md.includes('published: "2026-12-22T08:00:00.000Z"'));
  assert.ok(md.includes('saved: "2026-12-23T03:00:00.000Z"'));
  assert.ok(md.includes('likes: 1234'));
  assert.ok(md.includes('retweets: 56'));
  assert.ok(md.includes('replies: 7'));
  assert.ok(md.includes('bookmarks: 89'));
  assert.ok(md.includes('views: 10000'));
  assert.ok(md.includes('type: "tweet"'));
  assert.ok(md.includes('# 火星日落真的很美 🌅 https://example.com/mars'));
  assert.ok(md.includes('![火星日落](附件/01_3_AAA.jpg)'));
  assert.ok(md.includes('![](附件/02_3_AAB.png)'));
  assert.ok(md.includes('> **引用推文** @ESA（European Space Agency） · https://x.com/ESA/status/2034567890001'));
  assert.ok(md.includes('> 引用推文正文 #太空 https://example.org/esa'));
  assert.ok(md.includes('> ![引用图](附件/q01_3_QAA.jpg)'));
  assert.ok(md.endsWith('\n'));
  assert.ok(!md.includes('\r'));
  assert.equal(built.title, '火星日落真的很美 🌅 https://example.com/mars');
});

test('Video：默认保存 mp4；关闭 saveVideos 改为原帖链接；仅 HLS 时退化为封面图', () => {
  const built = buildSaveJob(videoPost, DEFAULT_SETTINGS, { now: NOW });
  assert.deepEqual(built.job.media.map((m) => m.filename), ['01_7_BBB.mp4']);
  assert.match(built.job.media[0].url, /1920x1080\/vid1080\.mp4(\?|$)/);
  assert.ok(built.markdown.includes('[视频](附件/01_7_BBB.mp4)'));

  const builtNoVideo = buildSaveJob(videoPost, { saveVideos: false }, { now: NOW });
  assert.equal(builtNoVideo.job.media.length, 0);
  assert.ok(builtNoVideo.markdown.includes('[视频（未保存）](https://x.com/Nature/status/2040000000001)'));

  const noVariantPost = structuredClone(videoPost);
  noVariantPost.media[0].url = null;
  const builtPoster = buildSaveJob(noVariantPost, DEFAULT_SETTINGS, { now: NOW });
  assert.deepEqual(builtPoster.job.media.map((m) => m.filename), ['01_7_BBB_poster.jpg']);
  assert.equal(builtPoster.job.media[0].url, 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/poster.jpg?name=orig');
  assert.ok(builtPoster.markdown.includes('![一段视频封面](附件/01_7_BBB_poster.jpg)'));
  assert.ok(builtPoster.markdown.includes('[原帖链接](https://x.com/Nature/status/2040000000001)'));
});

test('GIF：默认保存 mp4 并用 GIF 链接语法', () => {
  const built = buildSaveJob(gifPost, DEFAULT_SETTINGS, { now: NOW });
  assert.deepEqual(built.job.media.map((m) => m.filename), ['01_16_CCC.mp4']);
  assert.ok(built.markdown.includes('[GIF 动图](附件/01_16_CCC.mp4)'));
});

test('长推文标题：默认取首行；maxTitleLength 超长截断加省略号', () => {
  assert.equal(notePost.articleTitle, undefined);
  const built = buildSaveJob(notePost, { maxTitleLength: 12 }, { now: NOW });
  assert.equal(built.title.length, 12);
  assert.ok(built.title.endsWith('…'));
  assert.ok(built.markdown.includes(`# ${built.title}`));
  // {slug} 对纯中文标题为空时回退到推文 ID
  const builtSlug = buildSaveJob(notePost, { folderTemplate: '{date}_{slug}' }, { now: NOW });
  assert.equal(builtSlug.job.folderName, `${DATE}_2040000000003`);
  const builtSlugEn = buildSaveJob(
    { ...notePost, text: 'Hello World! 这是标题' },
    { folderTemplate: '{date}_{slug}' },
    { now: NOW }
  );
  assert.equal(builtSlugEn.job.folderName, `${DATE}_hello-world`);
  assert.equal(computeTitle({ handle: 'x', text: '' }, 100), '@x 的推文');
});

test('开关：saveImages=false 改用远程原图链接，不下载附件', () => {
  const built = buildSaveJob(photosPost, { saveImages: false }, { now: NOW });
  assert.equal(built.job.media.length, 0);
  assert.ok(built.markdown.includes('![火星日落](https://pbs.twimg.com/media/AAA?format=jpg&name=orig)'));
  assert.ok(built.markdown.includes('![引用图](https://pbs.twimg.com/media/QAA?format=jpg&name=orig)'));
  assert.ok(!built.markdown.includes('附件/'));
});

test('开关：saveQuotes=false 不输出引用；saveQuoteMedia=false 保留引用文字但不下载引用媒体', () => {
  const noQuotePost = normalizeGraphqlTweet(resultOf(photosFx), { settings: { saveQuotes: false } });
  assert.equal(noQuotePost.quote, null);
  const builtNoQuote = buildSaveJob(noQuotePost, { saveQuotes: false }, { now: NOW });
  assert.deepEqual(builtNoQuote.job.media.map((m) => m.filename), ['01_3_AAA.jpg', '02_3_AAB.png']);
  assert.ok(!builtNoQuote.markdown.includes('引用推文'));

  const builtNoQuoteMedia = buildSaveJob(photosPost, { saveQuoteMedia: false }, { now: NOW });
  assert.deepEqual(builtNoQuoteMedia.job.media.map((m) => m.filename), ['01_3_AAA.jpg', '02_3_AAB.png']);
  assert.ok(builtNoQuoteMedia.markdown.includes('> 引用推文正文 #太空 https://example.org/esa'));
  assert.ok(!builtNoQuoteMedia.markdown.includes('q01_3_QAA'));
});

test('样式与自定义：Obsidian 链接 / 自定义目录名 / 命名模板 / 关闭 frontmatter 与统计', () => {
  const obsidian = buildSaveJob(photosPost, { linkStyle: 'obsidian' }, { now: NOW });
  assert.ok(obsidian.markdown.includes('![[附件/01_3_AAA.jpg]]'));
  assert.ok(obsidian.markdown.includes('> ![[附件/q01_3_QAA.jpg]]'));
  assert.ok(!obsidian.markdown.includes('![](附件/'));

  const custom = buildSaveJob(
    photosPost,
    {
      folderTemplate: '{date}-{handle}',
      mdNameTemplate: '{id}',
      attachDirName: 'media',
      attachNameTemplate: '{seq}-{key}.{ext}',
    },
    { now: NOW }
  );
  assert.equal(custom.job.folderName, `${DATE}-NASA`);
  assert.equal(custom.job.mdName, '2034567890123.md');
  assert.equal(custom.job.attachDirName, 'media');
  assert.deepEqual(custom.job.media.map((m) => m.filename), ['01-3_AAA.jpg', '02-3_AAB.png', 'q01-3_QAA.jpg']);
  assert.ok(custom.markdown.includes('(media/01-3_AAA.jpg)'));

  const minimal = buildSaveJob(photosPost, { includeFrontmatter: false, includeStats: false }, { now: NOW });
  assert.ok(!minimal.markdown.startsWith('---'));
  assert.ok(!minimal.markdown.includes('likes:'));
  assert.ok(minimal.markdown.startsWith('# '));

  const noStats = buildSaveJob(photosPost, { includeStats: false }, { now: NOW });
  assert.ok(noStats.markdown.startsWith('---\n'));
  assert.ok(noStats.markdown.includes('title: '));
  assert.ok(!noStats.markdown.includes('likes:'));
});

test('重复附件名去重；无附件的纯文本推文不生成附件引用', () => {
  const dupPost = structuredClone(photosPost);
  dupPost.quote = null;
  dupPost.media = [
    { ...photosPost.media[0], key: 'Same' },
    { ...photosPost.media[1], key: 'Same', ext: 'jpg' },
  ];
  const builtDup = buildSaveJob(dupPost, { folderTemplate: 'dup', mdNameTemplate: 'dup', attachNameTemplate: '{key}.{ext}' }, { now: NOW });
  assert.deepEqual(builtDup.job.media.map((m) => m.filename), ['Same.jpg', 'Same-2.jpg']);

  const textOnly = { ...photosPost, media: [], quote: null };
  const builtText = buildSaveJob(textOnly, DEFAULT_SETTINGS, { now: NOW });
  assert.equal(builtText.job.media.length, 0);
  assert.ok(!builtText.markdown.includes('附件/'));
});

test('X Article 真实结构：media_info.original_img_url + camelCase mediaItems → 图片/视频不丢失', () => {
  const artRes = {
    rest_id: '9100',
    title: '带图长文',
    media_entities: [
      {
        media_id: '5001',
        media_info: {
          __typename: 'ApiImage',
          original_img_url: 'https://pbs.twimg.com/media/PIC1?format=jpg&name=large',
          original_img_width: 1200,
          original_img_height: 800,
        },
      },
      {
        media_id: '5002',
        media_info: {
          __typename: 'ApiImage',
          original_img_url: 'https://pbs.twimg.com/media/PIC2?format=png&name=small',
        },
      },
      {
        media_id: '5003',
        media_info: {
          __typename: 'ApiVideo',
          preview_image: { original_img_url: 'https://pbs.twimg.com/amplify_video_thumb/VID1/img/thumb?format=webp&name=medium' },
          variants: [
            { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/pl.m3u8' },
            { content_type: 'video/mp4', bit_rate: 832000, url: 'https://video.twimg.com/low.mp4' },
            { content_type: 'video/mp4', bit_rate: 2176000, url: 'https://video.twimg.com/high.mp4' },
          ],
        },
      },
    ],
    content_state: {
      blocks: [
        { key: 'b1', type: 'unstyled', text: '第一段文字', inline_style_ranges: [], entity_ranges: [] },
        { key: 'b2', type: 'atomic', text: ' ', entity_ranges: [{ key: 0, offset: 0, length: 1 }], inline_style_ranges: [] },
        { key: 'b3', type: 'unstyled', text: '第二段文字', entity_ranges: [], inline_style_ranges: [] },
        { key: 'b4', type: 'atomic', text: ' ', entity_ranges: [{ key: 1, offset: 0, length: 1 }], inline_style_ranges: [] },
        { key: 'b5', type: 'atomic', text: ' ', entity_ranges: [{ key: 2, offset: 0, length: 1 }], inline_style_ranges: [] },
      ],
      entity_map: [
        { key: 0, value: { type: 'MEDIA', data: { caption: '第一张图', mediaItems: [{ mediaId: '5001' }] } } },
        { key: 1, value: { type: 'MEDIA', data: { mediaItems: [{ media_id: '5002' }] } } },
        { key: 2, value: { type: 'MEDIA', data: { entity_key: '5003', media_items: [{ media_id: '5003' }] } } },
      ],
    },
  };
  const details = articleDetailsFromEntity(artRes, { settings: DEFAULT_SETTINGS });
  assert.equal(details.complete, true);
  assert.equal(details.media.length, 3);
  // 内联占位符在原文原子块位置，而不是全部堆到文末
  const pA = details.text.indexOf('第一段文字');
  const tA = details.text.indexOf('%%XSAVER_MEDIA:5001%%');
  const pB = details.text.indexOf('第二段文字');
  const tB = details.text.indexOf('%%XSAVER_MEDIA:5002%%');
  const tV = details.text.indexOf('%%XSAVER_MEDIA:5003%%');
  assert.ok(pA >= 0 && tA > pA && tA < pB && tB > pB && tV > tB, details.text);
  assert.equal(details.media[0].kind, 'photo');
  assert.equal(details.media[0].url, 'https://pbs.twimg.com/media/PIC1?format=jpg&name=orig');
  assert.equal(details.media[0].alt, '第一张图');
  assert.equal(details.media[1].url, 'https://pbs.twimg.com/media/PIC2?format=png&name=orig');
  const video = details.media[2];
  assert.equal(video.kind, 'video');
  assert.equal(video.url, 'https://video.twimg.com/high.mp4');
  assert.equal(video.poster, 'https://pbs.twimg.com/amplify_video_thumb/VID1/img/thumb?format=jpg&name=orig');
  assert.ok(!details.text.includes('![](http'), details.text);

  // 生成 Markdown 时图片全部进入附件清单并落盘为 ![](附件/...)
  const tweet = {
    rest_id: '2136794692255703401',
    core: { user_results: { result: { core: { screen_name: 'renagonzaga', name: '生于Ai' } } } },
    legacy: { full_text: '', created_at: 'Sat Dec 26 12:02:09 +0000 2026' },
    article: { article_results: { result: artRes } },
  };
  const post = normalizeGraphqlTweet(tweet, { settings: DEFAULT_SETTINGS });
  assert.equal(post.media.length, 3);
  const built = buildSaveJob(post, DEFAULT_SETTINGS, { now: NOW });
  assert.equal(built.job.media.length, 3);
  assert.ok(built.job.media[0].filename.endsWith('.jpg'));
  assert.ok(built.markdown.includes('](附件/'), built.markdown.slice(-400));
  // 图片/视频引用出现在原文对应段落之间，且不再残留占位符
  const m = built.markdown;
  const i1 = m.indexOf('第一段文字');
  const img1 = m.indexOf('](附件/01_');
  const i2 = m.indexOf('第二段文字');
  const img2 = m.indexOf('](附件/02_');
  const vid = m.indexOf('](附件/03_');
  assert.ok(i1 >= 0 && i1 < img1 && img1 < i2 && i2 < img2 && img2 < vid, m.slice(m.indexOf('# 带图长文')));
  assert.ok(!m.includes('%%XSAVER_MEDIA:'), m);
  assert.ok(/\]\(附件\/03_[^)]+\)$/.test(m.trimEnd()), m.slice(-120));

  // 块里引用缺失/字段再改版时，media_entities 的图片仍全部保留（兜底）
  const loose = { ...artRes, content_state: { blocks: [{ key: 'x', type: 'unstyled', text: '正文', entity_ranges: [] }], entity_map: [] } };
  const looseDetails = articleDetailsFromEntity(loose, { settings: DEFAULT_SETTINGS });
  assert.equal(looseDetails.media.length, 3);

  // 只有 plain_text 时也从 media_entities 取图
  const plain = { rest_id: '9101', title: '只有纯文本', plain_text: '正文', media_entities: artRes.media_entities };
  assert.equal(articleDetailsFromEntity(plain, { settings: DEFAULT_SETTINGS }).media.length, 3);
});

test('mergePostSources：文章 media_entities 图片 + DOM 图片合并去重', () => {
  const gqlPost = {
    id: '2136794692255703402',
    url: 'https://x.com/renagonzaga/status/2136794692255703402',
    handle: 'renagonzaga',
    author: '生于Ai',
    type: 'article',
    text: '摘要',
    articleTitle: '标题',
    articlePreviewOnly: true,
    stats: { likes: 1, retweets: 0, replies: 0, bookmarks: 0, views: 0 },
    media: [],
    source: 'graphql',
  };
  const artRes = {
    rest_id: '9102',
    title: '标题',
    media_entities: [
      { media_id: '6001', media_info: { original_img_url: 'https://pbs.twimg.com/media/A?format=jpg&name=large' } },
      { media_id: '6002', media_info: { original_img_url: 'https://pbs.twimg.com/media/B?format=jpg&name=large' } },
    ],
    content_state: {
      blocks: [
        { key: 'p', type: 'unstyled', text: '全文第一段', entity_ranges: [] },
        { key: 'a', type: 'atomic', text: ' ', entity_ranges: [{ key: 0, offset: 0, length: 1 }] },
      ],
      entity_map: [{ key: 0, value: { type: 'MEDIA', data: { media_items: [{ media_id: '6001' }] } } }],
    },
  };
  const domPost = normalizeDomPayload(
    {
      id: '2136794692255703402',
      url: 'https://x.com/renagonzaga/status/2136794692255703402',
      handle: 'renagonzaga',
      author: '生于Ai',
      articleTitle: '标题',
      type: 'article',
      text: '全文第一段',
      media: [
        { kind: 'photo', url: 'https://pbs.twimg.com/media/A?format=jpg&name=orig', alt: '' },
        { kind: 'photo', url: 'https://pbs.twimg.com/media/C?format=jpg&name=orig', alt: '' },
      ],
    },
    { settings: DEFAULT_SETTINGS }
  );
  const merged = mergePostSources({ graphqlPost: gqlPost, domPost, articleResult: artRes, settings: DEFAULT_SETTINGS });
  // A 在文章与 DOM 中重复，只保留一次；B 来自文章；C 来自 DOM 兜底
  assert.deepEqual(
    merged.media.map((m) => m.url.split('?')[0]),
    ['https://pbs.twimg.com/media/A', 'https://pbs.twimg.com/media/B', 'https://pbs.twimg.com/media/C']
  );
});

console.log(`\n结果：${passed}/${passed + failed} 通过`);
if (failed) {
  console.log('失败项：');
  for (const f of failures) console.log(`- ${f.name}: ${f.error}`);
  process.exit(1);
}
