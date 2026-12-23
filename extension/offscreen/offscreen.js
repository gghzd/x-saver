// Offscreen 写入器：读取 IndexedDB 里的目录句柄，创建目录、并发流式下载附件、写入 Markdown。
// 支持：并发池、可重试错误重试、单文件大小上限、部分失败隔离、无附件时不创建附件目录。
import { getHandle } from '../shared/handle-store.js';
import { mediaFallbackUrls } from '../shared/normalize.js';

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fileExists(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (err) {
    if (err && (err.name === 'NotFoundError' || err.name === 'TypeMismatchError')) return false;
    throw err;
  }
}

function isRetryable(err) {
  const code = String(err && err.code ? err.code : '');
  return code === 'NETWORK' || code === 'STREAM_ERROR' || /^HTTP_5\d\d$/.test(code);
}

async function downloadToFile(dir, media) {
  const candidates = [media.url, ...mediaFallbackUrls(media.url)];
  let resp = null;
  let firstHttpErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const url = candidates[i];
    let r;
    try {
      r = await fetch(url, { cache: 'no-store' });
    } catch (err) {
      throw codedError('NETWORK', `网络请求失败: ${err && err.message ? err.message : err}`);
    }
    if (r.ok) {
      resp = r;
      break;
    }
    const err = codedError(`HTTP_${r.status}`, `下载失败 HTTP ${r.status}: ${media.url}`);
    // 403/404 时尝试兜底地址（如视频封面 webp→jpg、name=orig→large）；其它错误保持原有重试逻辑
    if ((r.status === 404 || r.status === 403) && i < candidates.length - 1) {
      if (!firstHttpErr) firstHttpErr = err;
      try {
        if (r.body) await r.body.cancel();
      } catch {
        /* ignore */
      }
      continue;
    }
    throw err;
  }
  if (!resp) throw firstHttpErr || codedError('HTTP_404', `下载失败: ${media.url}`);
  if (!resp.body) {
    throw codedError('NO_BODY', `响应没有可读流: ${media.url}`);
  }
  const maxBytes = Number(media.maxBytes) || 0;
  const declared = Number(resp.headers.get('content-length') || 0);
  if (maxBytes > 0 && declared > maxBytes) {
    throw codedError('TOO_LARGE', `文件超过大小上限（${maxBytes} 字节）: ${media.url}`);
  }
  const fh = await dir.getFileHandle(media.filename, { create: true });
  const writable = await fh.createWritable();
  try {
    await resp.body.pipeTo(writable);
  } catch (err) {
    try {
      await writable.abort();
    } catch {
      /* ignore */
    }
    try {
      await dir.removeEntry(media.filename);
    } catch {
      /* ignore */
    }
    throw codedError('STREAM_ERROR', `写入失败: ${err && err.message ? err.message : err}`);
  }
  const file = await fh.getFile();
  if (maxBytes > 0 && file.size > maxBytes) {
    try {
      await dir.removeEntry(media.filename);
    } catch {
      /* ignore */
    }
    throw codedError('TOO_LARGE', `文件超过大小上限（${maxBytes} 字节）: ${media.url}`);
  }
  return file.size;
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(limit || 1, items.length));
  await Promise.all(Array.from({ length: n }, () => run()));
  return results;
}

async function saveJob(job, rootKey = 'root') {
  const t0 = performance.now();
  const root = await getHandle(rootKey);
  if (!root) throw codedError('NO_ROOT', '尚未设置保存目录');

  if (typeof root.queryPermission === 'function') {
    const state = await root.queryPermission({ mode: 'readwrite' });
    if (state !== 'granted') {
      throw codedError('NEED_AUTH', `保存目录授权状态为 ${state}，请在扩展弹窗中恢复目录授权`);
    }
  }

  const opts = job.options || {};
  const concurrency = Math.max(1, Math.min(4, Number(opts.concurrency) || 1));
  const retries = Math.max(0, Math.min(5, Number(opts.retries) || 0));
  const mediaList = Array.isArray(job.media) ? job.media : [];

  const postDir = await root.getDirectoryHandle(job.folderName, { create: true });
  let attachDir = null;
  if (mediaList.length > 0) {
    attachDir = await postDir.getDirectoryHandle(job.attachDirName || '附件', { create: true });
  }

  const result = {
    ok: true,
    partial: false,
    rootName: root.name,
    postPath: postDir.name,
    attachments: [],
    skipped: [],
    errors: [],
  };

  const outcomes = await runPool(mediaList, concurrency, async (media) => {
    const mStart = performance.now();
    try {
      if (!attachDir) throw codedError('NO_ATTACH_DIR', '附件目录未创建');
      if (media.skipIfExists !== false && (await fileExists(attachDir, media.filename))) {
        return { type: 'skipped', filename: media.filename };
      }
      let lastErr = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const bytes = await downloadToFile(attachDir, media);
          return { type: 'saved', filename: media.filename, bytes, ms: Math.round(performance.now() - mStart) };
        } catch (err) {
          lastErr = err;
          if (attempt < retries && isRetryable(err)) {
            await sleep(250 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
      throw lastErr;
    } catch (err) {
      return {
        type: 'error',
        error: {
          filename: media.filename,
          code: err && err.code ? err.code : 'ERR',
          message: String(err && err.message ? err.message : err),
        },
      };
    }
  });

  for (const o of outcomes) {
    if (!o) continue;
    if (o.type === 'saved') result.attachments.push({ filename: o.filename, bytes: o.bytes, ms: o.ms });
    else if (o.type === 'skipped') result.skipped.push(o.filename);
    else result.errors.push(o.error);
  }

  // Markdown 最后写入，保证它出现时附件已落盘（失败附件见 errors）
  const mdFh = await postDir.getFileHandle(job.mdName, { create: true });
  const mdWritable = await mdFh.createWritable();
  await mdWritable.write(job.md);
  await mdWritable.close();
  result.md = { name: job.mdName, bytes: (await mdFh.getFile()).size };

  result.ok = result.errors.length === 0;
  result.partial = result.errors.length > 0;
  result.ms = Math.round(performance.now() - t0);
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen' || msg.type !== 'RUN_JOB') return;
  saveJob(msg.job, msg.rootKey || 'root')
    .then((res) => sendResponse(res))
    .catch((err) =>
      sendResponse({
        ok: false,
        partial: false,
        errorCode: err && err.code ? err.code : 'OFFSCREEN_ERROR',
        error: String(err && err.message ? err.message : err),
      })
    );
  return true; // 异步响应
});
