// 推文数据归一化（纯函数）：GraphQL tweet result / 页面 DOM 兜底数据 → 统一的 Post 模型。
// Post = { id, url, handle, author, publishedAt, text, articleTitle, type, stats, media[], quote, source }
import { cleanHandle } from './templates.js';

const PHOTO_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp']);

export function toInt(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.trunc(v));
  if (typeof v === 'string') {
    const s = v.replace(/,/g, '').trim();
    if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Math.trunc(Number(s)));
  }
  return 0;
}

function toIso(value) {
  if (!value) return null;
  if (typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const s = String(value).trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

function cleanKey(input) {
  const s = String(input ?? '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return s || 'media';
}

function unwrapTweetResult(input) {
  let cur = input;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i++) {
    if (cur.__typename === 'TweetWithVisibilityResults' && cur.tweet) {
      cur = cur.tweet;
      continue;
    }
    if (cur.tweet && typeof cur.tweet === 'object' && !cur.legacy) {
      cur = cur.tweet;
      continue;
    }
    break;
  }
  if (!cur || typeof cur !== 'object') return null;
  if (cur.__typename === 'TweetTombstone' || cur.__typename === 'TweetUnavailable') return null;
  return cur;
}

// pbs.twimg.com 图片统一换成 name=orig；非 twimg 域名（含本地测试服务）原样返回
// 注意：视频封面（amplify_video_thumb）等缩略图常带 format=webp，webp 往往只有 small/medium 尺寸，
// 换成 name=orig 后会 404，所以同时把 format 归一到 jpg（X 的原图/封面都有 jpg 版本）。
export function toOrigUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (!/(^|\.)twimg\.com$/i.test(u.hostname)) return url;
    const hasName = u.searchParams.has('name');
    const mediaPath = /\/media\/|\/ext_tw_video_thumb\/|\/tweet_video_thumb\/|\/amplify_video_thumb\/|\/card_img\//.test(u.pathname);
    if (hasName || mediaPath) {
      u.searchParams.set('name', 'orig');
      if ((u.searchParams.get('format') || '').toLowerCase() === 'webp') u.searchParams.set('format', 'jpg');
    }
    return u.toString();
  } catch {
    return url;
  }
}

// 图片 / 封面的下载兜底候选：当原图地址返回 403/404 时，按顺序尝试其它尺寸与格式。
// 背景：实测新版 X 的视频封面为 pbs.twimg.com/amplify_video_thumb/...?format=webp&name=medium，
// 换成 name=orig 后 404（webp 没有 orig 尺寸）；改为 format=jpg / name=large / 裸路径即可下载。
export function mediaFallbackUrls(url) {
  const out = [];
  if (!url || typeof url !== 'string') return out;
  let base;
  try {
    base = new URL(url);
  } catch {
    return out;
  }
  const isTwimg = /(^|\.)twimg\.com$/i.test(base.hostname);
  const fmt = (base.searchParams.get('format') || '').toLowerCase();
  const isThumb = /\/amplify_video_thumb\/|\/ext_tw_video_thumb\/|\/tweet_video_thumb\//i.test(base.pathname);
  const isMedia = /\/media\//i.test(base.pathname);
  if (!isTwimg && !fmt) return out; // 无 format 参数的本地/测试 URL 不生成候选
  const add = (u) => {
    const s = u.toString();
    if (s && s !== url && !out.includes(s)) out.push(s);
  };
  const clone = () => new URL(base.toString());
  if (fmt === 'webp') {
    const v = clone();
    v.searchParams.set('format', 'jpg');
    add(v);
  }
  if (isThumb) {
    for (const name of ['orig', 'large', 'medium']) {
      const v = clone();
      v.searchParams.set('format', 'jpg');
      v.searchParams.set('name', name);
      add(v);
    }
    const bare = clone();
    bare.search = '';
    add(bare);
    if (!/\.[a-z0-9]{2,5}$/i.test(bare.pathname)) {
      const jpg = clone();
      jpg.search = '';
      jpg.pathname = `${jpg.pathname}.jpg`;
      add(jpg);
    }
  } else if (isTwimg || isMedia) {
    for (const name of ['orig', 'large']) {
      const v = clone();
      v.searchParams.set('format', 'jpg');
      v.searchParams.set('name', name);
      add(v);
    }
    const bare = clone();
    bare.search = '';
    add(bare);
  }
  return out;
}

export function extFromUrl(url, fallback = 'jpg') {
  try {
    const u = new URL(url);
    for (const k of ['format', 'ext']) {
      const v = (u.searchParams.get(k) || '').toLowerCase();
      if (v && (PHOTO_EXT.has(v) || v === 'mp4')) return v === 'jpeg' ? 'jpg' : v;
    }
    const m = u.pathname.match(/\.([A-Za-z0-9]{2,5})$/);
    if (m) {
      const e = m[1].toLowerCase();
      if (e === 'jpeg') return 'jpg';
      return e;
    }
  } catch {
    /* ignore */
  }
  return fallback;
}

function parseVariantDim(url) {
  const m = String(url || '').match(/\/vid\/(\d+)x(\d+)\//);
  if (!m) return { width: null, height: null };
  return { width: Number(m[1]), height: Number(m[2]) };
}

// 从 video_info.variants 里挑 mp4：优先不超过 maxHeight 的最高码率；都超限时取最小的；无 mp4 返回 null
export function pickVideoVariant(variants, maxHeight = 0) {
  const list = (Array.isArray(variants) ? variants : [])
    .filter((v) => v && typeof v.url === 'string' && /video\/mp4/i.test(String(v.content_type || '')) && !/\/aud\//.test(v.url))
    .map((v) => {
      const dim = parseVariantDim(v.url);
      return { url: v.url, bitrate: toInt(v.bitrate), width: dim.width, height: dim.height };
    });
  if (list.length === 0) return null;
  const byBitrateDesc = [...list].sort((a, b) => (b.bitrate - a.bitrate) || ((b.height || 0) - (a.height || 0)));
  const limit = toInt(maxHeight);
  if (limit > 0) {
    const within = byBitrateDesc.filter((v) => v.height && v.height <= limit);
    if (within.length > 0) return within[0];
    const asc = [...list].sort((a, b) => ((a.height || 1e9) - (b.height || 1e9)) || (a.bitrate - b.bitrate));
    return asc[0];
  }
  return byBitrateDesc[0];
}

export function normalizeMediaList(mediaList, settings = {}) {
  const out = [];
  (Array.isArray(mediaList) ? mediaList : []).forEach((m, i) => {
    if (!m || typeof m !== 'object') return;
    const key = cleanKey(m.media_key || m.id_str || `m${i + 1}`);
    const type = m.type;
    if (type === 'photo') {
      const url = toOrigUrl(m.media_url_https || m.media_url || '');
      if (!url) return;
      out.push({
        kind: 'photo',
        key,
        url,
        alt: m.ext_alt_text || '',
        width: m.original_info?.width ?? null,
        height: m.original_info?.height ?? null,
        ext: extFromUrl(url, 'jpg'),
      });
      return;
    }
    if (type === 'video' || type === 'animated_gif') {
      const isGif = type === 'animated_gif';
      const poster = m.media_url_https || m.media_url ? toOrigUrl(m.media_url_https || m.media_url) : null;
      const best = pickVideoVariant(m.video_info?.variants, settings.maxVideoHeight);
      out.push({
        kind: isGif ? 'gif' : 'video',
        key,
        url: best ? best.url : null,
        poster,
        alt: m.ext_alt_text || '',
        width: best?.width ?? null,
        height: best?.height ?? null,
        bitrate: best?.bitrate ?? null,
        ext: 'mp4',
        durationMs: m.video_info?.duration_millis ?? null,
        missingVariant: !best,
      });
    }
  });
  return out;
}

// 展开 t.co：去掉媒体占位 t.co，把普通外链替换为 expanded_url；保留 @ 与 #话题
export function expandText(raw, urls, media) {
  let out = String(raw ?? '').replace(/\r\n?/g, '\n');
  for (const m of Array.isArray(media) ? media : []) {
    if (m && typeof m.url === 'string' && m.url) out = out.split(m.url).join('');
  }
  for (const u of Array.isArray(urls) ? urls : []) {
    if (u && typeof u.url === 'string' && typeof u.expanded_url === 'string' && u.expanded_url) {
      out = out.split(u.url).join(u.expanded_url);
    }
  }
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeGraphqlTweet(input, options = {}) {
  const depth = options._depth || 0;
  const t = unwrapTweetResult(input);
  if (!t || !t.legacy || typeof t.legacy !== 'object') return null;
  const legacy = t.legacy;
  const id = String(t.rest_id || legacy.id_str || '');
  if (!id) return null;

  const userRes = t.core?.user_results?.result || legacy.user?.result || {};
  const userLegacy = userRes.legacy || {};
  const userCore = userRes.core || {};
  const handle = cleanHandle(userLegacy.screen_name || userCore.screen_name || '') || 'unknown';
  const author = String(userCore.name || userLegacy.name || handle || '未知作者');

  // 长文（Article）字段路径为宽松探测，待真实样本校准
  const articleRes = t.article?.article_results?.result || legacy.article?.article_results?.result || null;
  const articleTitle = articleRes && typeof articleRes.title === 'string' ? articleRes.title.trim() : '';
  let articleText = '';
  if (articleRes) {
    for (const k of ['plain_text', 'text', 'preview_text']) {
      if (typeof articleRes[k] === 'string' && articleRes[k].trim()) {
        articleText = articleRes[k];
        break;
      }
    }
  }

  const note = legacy.note_tweet?.note_tweet_results?.result || null;
  const noteText = note && typeof note.text === 'string' ? note.text : '';
  const rawText = noteText || articleText || (typeof legacy.full_text === 'string' ? legacy.full_text : '');
  const entities = (note && note.entity_set) || legacy.entities || {};
  const mediaList = legacy.extended_entities?.media || legacy.entities?.media || [];
  const text = expandText(rawText, entities.urls, mediaList);
  const media = normalizeMediaList(mediaList, options.settings || {});

  let quote = null;
  const wantQuotes = options.settings ? options.settings.saveQuotes !== false : true;
  if (wantQuotes && depth < 2) {
    const qRes = legacy.quoted_status_result?.result;
    if (qRes) quote = normalizeGraphqlTweet(qRes, { ...options, _depth: depth + 1 });
  }

  if (!text && media.length === 0 && !quote && !articleTitle) return null;

  const url = handle !== 'unknown' ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/status/${id}`;
  return {
    id,
    url,
    handle,
    author,
    publishedAt: toIso(legacy.created_at),
    text,
    articleTitle: articleTitle || undefined,
    type: articleTitle || articleText ? 'article' : 'tweet',
    stats: {
      likes: toInt(legacy.favorite_count),
      retweets: toInt(legacy.retweet_count),
      replies: toInt(legacy.reply_count),
      bookmarks: toInt(legacy.bookmark_count),
      views: toInt(t.views?.count ?? legacy.ext_views?.count ?? legacy.views?.count),
    },
    media,
    quote,
    source: 'graphql',
    lang: legacy.lang || null,
  };
}

// DOM 兜底：content script 提取的原始结构 → Post（仅主推文，不含引用/thread；也用于 X Article 独立页面）
export function normalizeDomPayload(dom, options = {}) {
  if (!dom || typeof dom !== 'object') return null;
  const id = String(dom.id || '').trim();
  if (!/^\d+$/.test(id)) return null;
  const handle = cleanHandle(dom.handle || '') || 'unknown';
  const author = String(dom.author || handle || '未知作者');
  const text = String(dom.text || '').replace(/\r\n?/g, '\n').trim();
  const articleTitle = String(dom.articleTitle || '').replace(/\s+/g, ' ').trim();

  const media = [];
  (Array.isArray(dom.media) ? dom.media : []).forEach((m, i) => {
    if (!m || typeof m !== 'object') return;
    const key = cleanKey(m.key || `dom${i + 1}`);
    if (m.kind === 'photo') {
      const url = toOrigUrl(m.url || '');
      if (!url) return;
      media.push({ kind: 'photo', key, url, alt: m.alt || '', ext: extFromUrl(url, 'jpg') });
    } else if (m.kind === 'video' || m.kind === 'gif') {
      const poster = m.poster ? toOrigUrl(m.poster) : null;
      const url = m.url && /^https?:/i.test(m.url) ? m.url : null;
      if (!poster && !url) return;
      media.push({ kind: m.kind, key, url, poster, alt: m.alt || '', ext: 'mp4', missingVariant: !url });
    }
  });

  if (!text && media.length === 0) return null;
  const stats = dom.stats || {};
  // Article 页地址为 /<handle>/article/<id>（与 status 推文不同）；优先采用 DOM 提取时提供的 URL
  const explicitUrl = typeof dom.url === 'string' && /^https?:\/\/(x|twitter)\.com\//i.test(dom.url) ? dom.url : '';
  const fallbackUrl = handle !== 'unknown' ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/status/${id}`;
  const isArticle = dom.type === 'article' || !!articleTitle;
  return {
    id,
    url: explicitUrl || fallbackUrl,
    handle,
    author,
    publishedAt: toIso(dom.publishedAt),
    text,
    articleTitle: articleTitle || undefined,
    type: isArticle ? 'article' : 'tweet',
    stats: {
      likes: toInt(stats.likes),
      retweets: toInt(stats.retweets),
      replies: toInt(stats.replies),
      bookmarks: toInt(stats.bookmarks),
      views: toInt(stats.views),
    },
    media,
    quote: null,
    source: 'dom',
    lang: null,
  };
}
