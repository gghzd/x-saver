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

// 正文中的内联媒体占位符：normalize 阶段写入原子块位置，buildSaveJob 落盘时替换成 ![](附件/xx) / [视频](附件/xx)
export const INLINE_MEDIA_TOKEN_RE = /%%XSAVER_MEDIA:([A-Za-z0-9_-]+)%%/g;
export function inlineMediaToken(key) {
  return `%%XSAVER_MEDIA:${String(key || '')}%%`;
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

// ---------- X Article（长文）：content_state（Draft.js blocks）/ plain_text / preview_text ----------
// 真实 X 的推文内嵌 Article 平时只带标题 + preview_text（摘要）；完整正文要么在
// article_results.result.content_state 里，要么在文章阅读页的 DOM / ArticleEntity 响应里。

function getArticleResultFromTweet(t) {
  if (!t || typeof t !== 'object') return null;
  const cands = [
    t.article && t.article.article_results && t.article.article_results.result,
    t.legacy && t.legacy.article && t.legacy.article.article_results && t.legacy.article.article_results.result,
    t.article_results && t.article_results.result,
    t.article_result,
  ];
  for (const c of cands) {
    if (c && typeof c === 'object' && !Array.isArray(c)) return c;
  }
  if (typeof t.title === 'string' && (t.content_state || t.contentState || t.plain_text || t.preview_text)) return t;
  return null;
}

function parseContentState(raw) {
  let cs = raw;
  if (typeof cs === 'string') {
    try {
      cs = JSON.parse(cs);
    } catch {
      return null;
    }
  }
  if (!cs || typeof cs !== 'object') return null;
  const blocksRaw = cs.blocks;
  const blocks = Array.isArray(blocksRaw) ? blocksRaw : blocksRaw && typeof blocksRaw === 'object' ? Object.values(blocksRaw) : [];
  if (!blocks.length) return null;
  const emRaw = cs.entity_map ?? cs.entityMap ?? null;
  const entities = new Map();
  const add = (key, value) => {
    if (key == null || value == null) return;
    let v = value;
    if (typeof v === 'string') {
      try {
        v = JSON.parse(v);
      } catch {
        return;
      }
    }
    if (v && typeof v === 'object') entities.set(String(key), v);
  };
  if (Array.isArray(emRaw)) {
    for (const item of emRaw) {
      if (!item || typeof item !== 'object') continue;
      if (item.key != null && item.value != null) add(item.key, item.value);
    }
  } else if (emRaw && typeof emRaw === 'object') {
    for (const [k, v] of Object.entries(emRaw)) add(k, v);
  }
  return { blocks, entities };
}

// X Article 的 media_entities 与推文媒体结构不同：
// { media_id, media_info: { original_img_url, preview_image.original_img_url, variants: [{ content_type, url, bit_rate }] } }
// 兼容推文风格（type + media_url_https）与 Article 风格两种字段。
function normalizeArticleMediaEntity(m, i, settings) {
  const info = m.media_info || m.mediaInfo || null;
  const key = cleanKey(m.media_key || m.id_str || m.media_id || m.mediaId || `art${i + 1}`);
  const idStr = String(m.media_id ?? m.mediaId ?? m.id_str ?? m.id ?? `art${i + 1}`);
  if (!info || typeof info !== 'object') return null;
  const original = String(info.original_img_url || info.originalImgUrl || '');
  const preview = String(
    (info.preview_image && (info.preview_image.original_img_url || info.preview_image.originalImgUrl)) ||
      (info.previewImage && (info.previewImage.original_img_url || info.previewImage.originalImgUrl)) ||
      ''
  );
  const variants = Array.isArray(info.variants) ? info.variants : [];
  const videoVariants = variants
    .filter((v) => v && typeof v.url === 'string' && /^video\//i.test(String(v.content_type || v.contentType || '')))
    .sort((a, b) => (Number(b.bit_rate ?? b.bitRate ?? 0) || 0) - (Number(a.bit_rate ?? a.bitRate ?? 0) || 0));
  const alt = String(m.ext_alt_text || m.extAltText || m.alt || '').trim();
  if (videoVariants.length) {
    const best = videoVariants[0];
    const poster = toOrigUrl(preview || original || '');
    const isGif =
      /gif/i.test(String(info.__typename || m.__typename || m.type || '')) || /\.gif(\?|$)/i.test(original || poster);
    return {
      idStr,
      item: {
        kind: isGif ? 'gif' : 'video',
        key,
        url: best.url || null,
        poster: poster || null,
        alt,
        width: best.width ?? null,
        height: best.height ?? null,
        bitrate: best.bit_rate ?? best.bitRate ?? null,
        ext: 'mp4',
        durationMs: info.duration_millis ?? info.durationMs ?? null,
        missingVariant: !best.url,
      },
    };
  }
  const imageVariant = variants.find((v) => v && typeof v.url === 'string' && /^image\//i.test(String(v.content_type || v.contentType || '')));
  const url = toOrigUrl(original || preview || (imageVariant && imageVariant.url) || '');
  if (!url) return null;
  return {
    idStr,
    item: {
      kind: 'photo',
      key,
      url,
      alt,
      width: info.original_img_width ?? info.originalImgWidth ?? null,
      height: info.original_img_height ?? info.originalImgHeight ?? null,
      ext: extFromUrl(url, 'jpg'),
    },
  };
}

function articleMediaBag(articleRes, settings) {
  const raw = articleRes.media_entities || articleRes.mediaEntities || [];
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : [];
  const list = [];
  const byId = new Map();
  const indexItem = (m, item, idStr) => {
    if (!item) return;
    list.push(item);
    const keys = [idStr, m.media_id, m.mediaId, m.id_str, m.id, m.media_key, m.mediaKey, m.entity_key, m.entityKey];
    for (const k of keys) if (k != null && String(k)) byId.set(String(k), item);
  };
  arr.forEach((m, i) => {
    if (!m || typeof m !== 'object') return;
    if (m.media_info || m.mediaInfo) {
      const norm = normalizeArticleMediaEntity(m, i, settings || {});
      if (norm) indexItem(m, norm.item, norm.idStr);
      return;
    }
    const type = m.type || (m.media_url_https || m.media_url ? 'photo' : '');
    if (!type) return;
    const idStr = String(m.id_str || m.media_id || m.mediaId || m.media_key || `art${i + 1}`);
    const normList = normalizeMediaList([{ ...m, type, id_str: idStr }], settings || {});
    if (normList.length) indexItem(m, normList[0], idStr);
  });
  return { list, byId };
}

function renderArticleInline(text, inlineStyles, entityRanges, entities) {
  const str = String(text ?? '');
  const len = str.length;
  if (!len) return '';
  const styles = (Array.isArray(inlineStyles) ? inlineStyles : [])
    .map((r) => ({
      start: Math.max(0, Math.min(len, Number(r && r.offset) || 0)),
      end: Math.max(0, Math.min(len, (Number(r && r.offset) || 0) + (Number(r && r.length) || 0))),
      style: String((r && r.style) || '').toLowerCase(),
    }))
    .filter((r) => r.end > r.start && r.style);
  const links = [];
  for (const r of Array.isArray(entityRanges) ? entityRanges : []) {
    if (!r) continue;
    const start = Math.max(0, Math.min(len, Number(r.offset) || 0));
    const end = Math.max(0, Math.min(len, (Number(r.offset) || 0) + (Number(r.length) || 0)));
    if (end <= start) continue;
    const ent = entities.get(String(r.key));
    if (!ent) continue;
    const type = String(ent.type || '').toUpperCase();
    const data = ent.data || {};
    if (type === 'LINK') {
      const url = String(data.url || data.href || '').trim();
      if (url) links.push({ start, end, url });
    }
  }
  const bounds = new Set([0, len]);
  for (const r of [...styles, ...links]) {
    bounds.add(r.start);
    bounds.add(r.end);
  }
  const pts = [...bounds].sort((a, b) => a - b);
  let out = '';
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (b <= a) continue;
    const active = styles.filter((r) => r.start <= a && r.end >= b);
    const link = links.find((r) => r.start <= a && r.end >= b);
    let seg = str.slice(a, b);
    const m = seg.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (m && m[2]) {
      let core = m[2];
      const has = (name) => active.some((s) => s.style === name);
      if (has('code')) core = `\`${core}\``;
      if (has('bold')) core = `**${core}**`;
      if (has('italic')) core = `*${core}*`;
      if (has('strikethrough')) core = `~~${core}~~`;
      if (link) core = `[${core}](${link.url})`;
      seg = m[1] + core + m[3];
    }
    out += seg;
  }
  return out;
}

function contentStateToMarkdown(articleRes, settings) {
  const parsed = parseContentState(articleRes.content_state ?? articleRes.contentState);
  if (!parsed) return null;
  const mediaBag = articleMediaBag(articleRes, settings);
  const blocks = [];
  const media = [];
  const addMedia = (m, alt = '') => {
    if (!m) return null;
    const existed = media.find((x) => x.key === m.key || (x.url && m.url && x.url === m.url));
    if (existed) {
      if (!existed.alt && alt) existed.alt = alt;
      return existed;
    }
    const copy = { ...m, alt: m.alt || alt || '' };
    media.push(copy);
    return copy;
  };
  let lastWasList = false;
  const pushBlock = (line, isList = false) => {
    if (!line) return;
    if (isList && lastWasList && blocks.length) blocks[blocks.length - 1] += `\n${line}`;
    else blocks.push(line);
    lastWasList = !!isList;
  };
  for (const block of parsed.blocks) {
    if (!block || typeof block !== 'object') continue;
    const type = String(block.type || 'unstyled').toLowerCase();
    const text = String(block.text ?? '');
    const inlineStyles = block.inline_style_ranges || block.inlineStyleRanges || [];
    const entityRanges = block.entity_ranges || block.entityRanges || [];
    if (type === 'atomic') {
      let handled = false;
      const tokens = [];
      const pushInline = (m, caption) => {
        const item = addMedia(m, caption);
        if (!item) return;
        const tok = inlineMediaToken(item.key);
        if (!tokens.includes(tok)) tokens.push(tok);
      };
      for (const r of Array.isArray(entityRanges) ? entityRanges : []) {
        const ent = parsed.entities.get(String(r && r.key));
        if (!ent) continue;
        const etype = String(ent.type || '').toUpperCase();
        const data = ent.data || {};
        if (etype === 'MEDIA' || etype === 'IMAGE') {
          const caption = String(data.caption || '').trim();
          const items = Array.isArray(data.media_items)
            ? data.media_items
            : Array.isArray(data.mediaItems)
              ? data.mediaItems
              : [];
          const ids = items
            .map((it) => String((it && (it.media_id ?? it.mediaId ?? it.id_str ?? it.id)) ?? ''))
            .filter(Boolean);
          if (!ids.length) {
            const single = data.media_id ?? data.mediaId ?? data.id_str ?? data.id;
            if (single != null && String(single)) ids.push(String(single));
          }
          if (!ids.length && (data.entity_key || data.entityKey)) {
            const ek = String(data.entity_key || data.entityKey);
            const hit = mediaBag.byId.get(ek);
            if (hit) pushInline(hit, caption);
          }
          for (const id of ids) pushInline(mediaBag.byId.get(id), caption);
          // 兜底：entity 里直接带图片地址（部分版本 IMAGE entity 不走 media_items）
          const direct = String(data.url || data.src || data.image_url || data.imageUrl || '').trim();
          if (direct && /^https?:\/\//i.test(direct)) {
            const url = toOrigUrl(direct);
            pushInline(
              { kind: 'photo', key: cleanKey(`art_${r && r.key != null ? r.key : 'img'}`), url, alt: caption, ext: extFromUrl(url, 'jpg') },
              caption
            );
          }
          handled = true;
        } else if (etype === 'DIVIDER') {
          pushBlock('---');
          handled = true;
        } else if (etype === 'MARKDOWN') {
          const md = String(data.markdown ?? data.text ?? '').trim();
          if (md) pushBlock(md);
          handled = true;
        } else if (etype === 'TWEET') {
          const tid = data.tweet_id ?? data.tweetId;
          if (tid != null && String(tid).trim()) pushBlock(`https://x.com/i/status/${String(tid).trim()}`);
          handled = true;
        }
      }
      if (tokens.length) pushBlock(tokens.join('\n'));
      else if (!handled && text.trim()) pushBlock(text.trim());
      continue;
    }
    if (type === 'code-block') {
      const raw = text.replace(/\u00a0/g, ' ').trim();
      if (raw) pushBlock(`\`\`\`\n${raw}\n\`\`\``);
      continue;
    }
    let mdText = renderArticleInline(text, inlineStyles, entityRanges, parsed.entities).trim();
    if (!mdText) continue;
    if (type === 'header-one') mdText = `# ${mdText}`;
    else if (type === 'header-two') mdText = `## ${mdText}`;
    else if (type === 'header-three' || type === 'header-four') mdText = `### ${mdText}`;
    else if (type === 'blockquote') mdText = mdText.split('\n').map((l) => `> ${l}`).join('\n');
    else if (type === 'unordered-list-item') {
      pushBlock(`- ${mdText}`, true);
      continue;
    } else if (type === 'ordered-list-item') {
      pushBlock(`1. ${mdText}`, true);
      continue;
    }
    pushBlock(mdText);
  }
  // media_entities 里属于文章正文的媒体若没有被 atomic 块引用到（字段名随 X 改版变化），也一并保留，避免丢图
  for (const m of mediaBag.list) addMedia(m);
  const text = blocks.join('\n\n').trim();
  return text || media.length ? { text, media } : null;
}

// ArticleEntity → { articleId, title, text, media, bodyFrom, complete }
export function articleDetailsFromEntity(articleRes, options = {}) {
  if (!articleRes || typeof articleRes !== 'object' || Array.isArray(articleRes)) return null;
  const title = String(articleRes.title || '').replace(/\s+/g, ' ').trim();
  const articleId = String(articleRes.rest_id || articleRes.id || '').trim();
  const fromState = contentStateToMarkdown(articleRes, options.settings || {});
  let text = '';
  let media = [];
  let bodyFrom = '';
  if (fromState && fromState.text) {
    text = fromState.text;
    media = fromState.media;
    bodyFrom = 'content_state';
  }
  if (!text) {
    for (const k of ['plain_text', 'plainText', 'text']) {
      if (typeof articleRes[k] === 'string' && articleRes[k].trim()) {
        text = articleRes[k].replace(/\r\n?/g, '\n').trim();
        bodyFrom = 'plain_text';
        break;
      }
    }
  }
  if (!text) {
    for (const k of ['preview_text', 'previewText']) {
      if (typeof articleRes[k] === 'string' && articleRes[k].trim()) {
        text = articleRes[k].replace(/\r\n?/g, '\n').trim();
        bodyFrom = 'preview_text';
        break;
      }
    }
  }
  if (!text && !title) return null;
  // 没有 content_state 解析出正文（如只有 plain_text）时，也从 media_entities 补齐图片
  if (!media.length) media = articleMediaBag(articleRes, options.settings || {}).list;
  const complete = bodyFrom === 'content_state' || bodyFrom === 'plain_text';
  return { articleId, title, text, media, bodyFrom, complete };
}

function mediaDedupeKey(m) {
  if (!m) return '';
  const raw = String(m.url || m.poster || '').trim();
  if (raw) return raw.split('?')[0].replace(/^http:\/\//i, 'https://');
  return `key:${String(m.key || '')}|${String(m.kind || '')}`;
}

function mergeMediaLists(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const m of Array.isArray(list) ? list : []) {
      if (!m) continue;
      const k = mediaDedupeKey(m);
      if (k && seen.has(k)) continue;
      if (k) seen.add(k);
      out.push({ ...m });
    }
  }
  return out;
}

function statsTotal(stats) {
  const s = stats || {};
  return (Number(s.likes) || 0) + (Number(s.retweets) || 0) + (Number(s.replies) || 0) + (Number(s.bookmarks) || 0) + (Number(s.views) || 0);
}

// 合并保存来源：GraphQL 推文 / DOM 兜底 / 拦截到的 ArticleEntity（完整正文）
// 解决「推文内嵌 Article 的 GraphQL 只有 preview_text 摘要，保存时只落了第一段」的问题。
export function mergePostSources({ graphqlPost = null, domPost = null, articleResult = null, settings = {} } = {}) {
  let post = graphqlPost || domPost || null;
  if (!post) return null;
  const fromGqlOnly = !!(graphqlPost && post === graphqlPost);
  let articleApplied = false;

  if (articleResult) {
    const details = articleDetailsFromEntity(articleResult, { settings });
    if (details && details.complete && (details.text || details.media.length)) {
      post = {
        ...post,
        type: 'article',
        articleTitle: details.title || post.articleTitle || '',
        text: details.text || post.text,
        // 文章 media_entities 的图片优先，再合并页面 DOM 提取的图片（防止接口字段变化时丢图）
        media: mergeMediaLists(details.media, domPost && domPost.media, post.media),
        ...(details.articleId ? { articleId: details.articleId } : {}),
        articlePreviewOnly: false,
      };
      if (fromGqlOnly && !graphqlPost.articleTitle && details.title) post.articleTitle = details.title;
      articleApplied = true;
    }
  }

  // GraphQL 只有文章摘要，页面 DOM 拿到了完整文章正文 → 用 DOM 正文/媒体补齐，保留 GraphQL 的统计与时间
  if (!articleApplied && fromGqlOnly && graphqlPost.articlePreviewOnly && domPost && domPost.type === 'article' && domPost.text && domPost.text.trim()) {
    const gqlLen = String(graphqlPost.text || '').trim().length;
    const domLen = String(domPost.text || '').trim().length;
    if (domLen > gqlLen) {
      post = {
        ...graphqlPost,
        type: 'article',
        articleTitle: graphqlPost.articleTitle || domPost.articleTitle || '',
        text: domPost.text,
        media: mergeMediaLists(domPost.media, graphqlPost.media),
        stats: statsTotal(graphqlPost.stats) > 0 || statsTotal(domPost.stats) === 0 ? graphqlPost.stats : domPost.stats,
        publishedAt: graphqlPost.publishedAt || domPost.publishedAt || null,
        author: graphqlPost.author && graphqlPost.author !== '未知作者' ? graphqlPost.author : domPost.author || graphqlPost.author,
        source: 'graphql+dom',
        articlePreviewOnly: false,
      };
    }
  }
  return post;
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

  const articleRes = getArticleResultFromTweet(t);
  const article = articleRes ? articleDetailsFromEntity(articleRes, options) : null;
  const articleTitle = article && article.title ? article.title : '';
  const articleText = article && article.text ? article.text : '';

  const note = legacy.note_tweet?.note_tweet_results?.result || null;
  const noteText = note && typeof note.text === 'string' ? note.text : '';
  const usingArticle = !noteText && !!(articleRes && articleText);
  const rawText = noteText || articleText || (typeof legacy.full_text === 'string' ? legacy.full_text : '');
  const entities = (note && note.entity_set) || legacy.entities || {};
  const mediaList = legacy.extended_entities?.media || legacy.entities?.media || [];
  const text = usingArticle ? rawText.trim() : expandText(rawText, entities.urls, mediaList);
  const tweetMedia = normalizeMediaList(mediaList, options.settings || {});
  const media = usingArticle && article && article.media.length ? article.media : tweetMedia;
  const articlePreviewOnly = !!(articleRes && !noteText && (!article || !article.complete));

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
    ...(article && article.articleId ? { articleId: article.articleId } : {}),
    ...(articlePreviewOnly ? { articlePreviewOnly: true } : {}),
    type: articleTitle || articleText || articleRes ? 'article' : 'tweet',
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
