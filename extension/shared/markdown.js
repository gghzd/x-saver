// Post → 本地保存任务（Markdown 文本 + 附件清单 + 目录/文件命名）。纯函数，便于单测。
import { DEFAULT_SETTINGS } from './settings.js';
import { cleanHandle, formatDateLocal, pad2, renderTemplate, sanitizeName, slugify } from './templates.js';
import { extFromUrl, INLINE_MEDIA_TOKEN_RE } from './normalize.js';

function yamlStr(v) {
  return JSON.stringify(String(v ?? ''));
}

function oneLine(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

function altText(alt) {
  return String(alt ?? '').replace(/[\[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
}

function splitExt(filename) {
  const m = filename.match(/^(.*?)(\.[A-Za-z0-9]{1,8})?$/);
  return m ? [m[1], m[2] || ''] : [filename, ''];
}

export function computeTitle(post, maxLen = 100) {
  let base = oneLine(post.articleTitle || '');
  if (!base) {
    const first = String(post.text || '')
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean);
    base = oneLine(first || '');
  }
  if (!base) base = `@${cleanHandle(post.handle) || 'unknown'} 的推文`;
  const limit = Math.max(4, Number(maxLen) || 100);
  if (base.length > limit) base = `${base.slice(0, limit - 1).trimEnd()}…`;
  return base;
}

export function buildSaveJob(post, rawSettings = {}, opts = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const now = opts.now instanceof Date ? opts.now : opts.now ? new Date(opts.now) : new Date();
  const savedIso = now.toISOString();
  const date = formatDateLocal(now);
  const handlePath = cleanHandle(post.handle) || 'unknown';
  const title = computeTitle(post, settings.maxTitleLength);
  const slug = slugify(title) || slugify(post.id) || 'post';
  const baseVars = { date, handle: handlePath, id: post.id, title, slug, author: post.author || '' };

  const folderName = sanitizeName(renderTemplate(settings.folderTemplate, baseVars), `x_${post.id}`, 120);
  const mdBase = sanitizeName(renderTemplate(settings.mdNameTemplate, baseVars), folderName, 120);
  const mdName = mdBase.toLowerCase().endsWith('.md') ? mdBase : `${mdBase}.md`;
  const attachDirName = sanitizeName(settings.attachDirName || '附件', '附件', 40);

  const attachments = [];
  const usedNames = new Set();
  let seqMain = 0;
  let seqQuote = 0;

  const makeFilename = (item, quoteMode) => {
    const n = quoteMode ? ++seqQuote : ++seqMain;
    const seq = quoteMode ? `q${pad2(n)}` : pad2(n);
    const key = sanitizeName(item.key || `media${n}`, `media${n}`, 48);
    const ext = String(item.ext || 'bin').replace(/^\./, '').toLowerCase() || 'bin';
    const vars = { ...baseVars, seq, n: String(n), key, ext };
    const filename = sanitizeName(renderTemplate(settings.attachNameTemplate, vars), `${seq}_${key}.${ext}`, 120);
    const [stem, suffix] = splitExt(filename);
    let candidate = filename;
    let dupe = 1;
    while (usedNames.has(candidate.toLowerCase())) {
      dupe += 1;
      candidate = `${stem}-${dupe}${suffix}`;
    }
    usedNames.add(candidate.toLowerCase());
    return candidate;
  };

  const target = (filename) => `${attachDirName}/${filename}`;
  const imageFrag = (filename, alt) => {
    if (settings.linkStyle === 'obsidian') return `![[${target(filename)}]]`;
    return `![${altText(alt)}](${target(filename)})`;
  };
  const videoFrag = (filename, kind) => {
    if (settings.linkStyle === 'obsidian') return `![[${target(filename)}]]`;
    return `[${kind === 'gif' ? 'GIF 动图' : '视频'}](${target(filename)})`;
  };

  const renderOne = (item, quoteMode) => {
    const frags = [];
    if (!item) return frags;
    if (item.kind === 'photo') {
      if (settings.saveImages && item.url) {
        const filename = makeFilename(item, quoteMode);
        attachments.push({ filename, url: item.url, kind: 'photo' });
        frags.push(imageFrag(filename, item.alt));
      } else if (item.url) {
        frags.push(`![${altText(item.alt)}](${item.url})`);
      }
      return frags;
    }
    if (item.kind !== 'video' && item.kind !== 'gif') return frags;

    const canDownloadVideo = settings.saveVideos && !!item.url;
    if (canDownloadVideo) {
      const filename = makeFilename(item, quoteMode);
      const payload = { filename, url: item.url, kind: item.kind };
      if (Number(settings.maxVideoBytes) > 0) payload.maxBytes = Number(settings.maxVideoBytes);
      attachments.push(payload);
      frags.push(videoFrag(filename, item.kind));
    } else if (settings.saveVideos && !item.url && item.poster && settings.saveImages) {
      // 仅 HLS / 受限视频：退化为保存封面图，并记录原帖链接
      // 封面若为 webp（常见于 amplify_video_thumb），orig 尺寸通常不存在，下载时会回退到 jpg，文件名同用 .jpg
      const rawPosterExt = extFromUrl(item.poster, 'jpg');
      const posterExt = rawPosterExt === 'webp' ? 'jpg' : rawPosterExt;
      const filename = makeFilename({ key: `${item.key}_poster`, ext: posterExt }, quoteMode);
      attachments.push({ filename, url: item.poster, kind: 'photo' });
      frags.push(imageFrag(filename, item.alt || '视频封面'));
      frags.push(`[原帖链接](${post.url})`);
    } else {
      frags.push(`[${item.kind === 'gif' ? 'GIF（未保存）' : '视频（未保存）'}](${post.url})`);
    }
    return frags;
  };

  const processMedia = (mediaList, quoteMode) => {
    const frags = [];
    for (const item of Array.isArray(mediaList) ? mediaList : []) frags.push(...renderOne(item, quoteMode));
    return frags;
  };

  // 正文内联媒体：文章 content_state / DOM 原子块位置写入的占位符 → 该位置生成附件并替换为 ![] / 视频链接
  const mainMedia = Array.isArray(post.media) ? post.media : [];
  const mediaByKey = new Map();
  for (const m of mainMedia) {
    if (m && m.key != null) {
      const k = String(m.key);
      if (!mediaByKey.has(k)) mediaByKey.set(k, m);
    }
  }
  const inlinedKeys = new Set();
  let body = String(post.text || '').replace(/\r\n?/g, '\n').trim();
  if (body.includes('%%XSAVER_MEDIA:')) {
    body = body
      .replace(INLINE_MEDIA_TOKEN_RE, (_, rawKey) => {
        const key = String(rawKey || '');
        const item = mediaByKey.get(key);
        if (!item || inlinedKeys.has(key)) return '';
        inlinedKeys.add(key);
        return renderOne(item, false).join('\n');
      })
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // 先处理未被内联的媒体（保留原顺序），使其附件序号接在内联图片之后
  const mainFrags = processMedia(
    mainMedia.filter((m) => !(m && inlinedKeys.has(String(m.key)))),
    false
  );

  const quoteLines = [];
  if (post.quote && settings.saveQuotes) {
    const q = post.quote;
    const qFrags = settings.saveQuoteMedia ? processMedia(q.media, true) : [];
    const qHandle = cleanHandle(q.handle) || 'unknown';
    quoteLines.push(`> **引用推文** @${qHandle}${q.author ? `（${q.author}）` : ''} · ${q.url}`);
    quoteLines.push('>');
    const qBody = String(q.text || '').trim();
    if (qBody) {
      for (const line of qBody.split('\n')) quoteLines.push(line ? `> ${line}` : '>');
    }
    if (qFrags.length) {
      if (qBody) quoteLines.push('>');
      for (const f of qFrags) quoteLines.push(`> ${f}`);
    }
  }

  const lines = [];
  if (settings.includeFrontmatter) {
    lines.push('---');
    lines.push(`title: ${yamlStr(title)}`);
    lines.push(`source: ${yamlStr(post.url)}`);
    lines.push(`author: ${yamlStr(post.author)}`);
    lines.push(`handle: ${yamlStr(`@${handlePath}`)}`);
    if (post.publishedAt) lines.push(`published: ${yamlStr(post.publishedAt)}`);
    lines.push(`saved: ${yamlStr(savedIso)}`);
    if (settings.includeStats) {
      const s = post.stats || {};
      lines.push(`likes: ${Number(s.likes) || 0}`);
      lines.push(`retweets: ${Number(s.retweets) || 0}`);
      lines.push(`replies: ${Number(s.replies) || 0}`);
      lines.push(`bookmarks: ${Number(s.bookmarks) || 0}`);
      lines.push(`views: ${Number(s.views) || 0}`);
    }
    lines.push(`type: ${yamlStr(post.type === 'article' ? 'article' : 'tweet')}`);
    lines.push('---');
    lines.push('');
  }

  lines.push(`# ${title}`);
  lines.push('');
  if (body) {
    lines.push(body);
    lines.push('');
  }
  if (mainFrags.length) {
    for (const f of mainFrags) lines.push(f);
    lines.push('');
  }
  if (quoteLines.length) {
    lines.push(...quoteLines);
    lines.push('');
  }

  const md = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/g, '')}\n`;

  return {
    job: {
      folderName,
      mdName,
      attachDirName,
      md,
      media: attachments,
      options: {
        concurrency: Math.max(1, Number(settings.downloadConcurrency) || 1),
        retries: Math.max(0, Number(settings.downloadRetries) || 0),
      },
    },
    title,
    markdown: md,
    meta: {
      folderName,
      mdName,
      attachDirName,
      attachments: attachments.map((a) => a.filename),
      title,
      savedAt: savedIso,
    },
  };
}
