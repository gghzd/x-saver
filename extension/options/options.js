import { putHandle, getHandle, deleteHandle } from '../shared/handle-store.js';
import { DEFAULT_SETTINGS, getSettings, updateSettings, resetSettings } from '../shared/settings.js';
import { buildSaveJob } from '../shared/markdown.js';

const $ = (sel) => document.querySelector(sel);
const DEMO_DIR = 'm0-demo';
const SELFTEST_DIR = 'm0-selftest-demo'; // 自检专用沙箱目录，与「初始化演示目录」互不影响
const ATTACH = '附件';
const SELFTEST_KEY = 'selftest'; // 自检专用沙箱句柄，独立于用户选择的 root

window.__M0_DONE__ = false;
window.__M0_RESULT__ = null;
window.__M0_WRITE_DONE__ = false;
window.__M0_WRITE_RESULT__ = null;

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function fetchManifest(server) {
  try {
    const resp = await fetch(`${server}/manifest.json`, { cache: 'no-store' });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

function log(line) {
  const el = $('#log');
  if (!el) return;
  const ts = new Date().toTimeString().slice(0, 8);
  el.textContent += `[${ts}] ${line}\n`;
  el.scrollTop = el.scrollHeight;
}

async function sha256Hex(handle) {
  const buf = await (await handle.getFile()).arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function walk(dirHandle, prefix = '') {
  const entries = [];
  const handles = new Map();
  for await (const [name, handle] of dirHandle.entries()) {
    const p = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === 'directory') {
      entries.push({ path: `${p}/`, kind: 'directory' });
      const sub = await walk(handle, p);
      entries.push(...sub.entries);
      for (const [k, v] of sub.handles) handles.set(k, v);
    } else {
      const file = await handle.getFile();
      entries.push({ path: p, kind: 'file', size: file.size });
      handles.set(p, handle);
    }
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { entries, handles };
}

async function setRoot(handle, kind) {
  await putHandle('root', handle);
  await chrome.storage.local.set({ rootMeta: { kind, name: handle.name || '(root)' } });
  await refreshDirInfo();
}

async function refreshDirInfo() {
  const handle = await getHandle('root');
  if (!handle) {
    $('#dir-name').textContent = '未设置';
    $('#dir-kind').textContent = '—';
    $('#dir-perm').textContent = '—';
    return null;
  }
  const { rootMeta } = await chrome.storage.local.get('rootMeta');
  $('#dir-name').textContent = handle.name || '(root)';
  $('#dir-kind').textContent = rootMeta && rootMeta.kind === 'opfs' ? 'OPFS 演示目录' : '本地文件夹（showDirectoryPicker）';
  let perm = 'unknown';
  try {
    perm = await handle.queryPermission({ mode: 'readwrite' });
  } catch (err) {
    perm = `query 失败: ${err.message || err}`;
  }
  $('#dir-perm').textContent = perm;
  return { handle, perm };
}

async function resetOpfsDir(dirName) {
  const opfsRoot = await navigator.storage.getDirectory();
  try {
    await opfsRoot.removeEntry(dirName, { recursive: true });
  } catch (err) {
    if (!err || err.name !== 'NotFoundError') throw err;
  }
  return opfsRoot.getDirectoryHandle(dirName, { create: true });
}

function buildMarkdown({ title, folderName, savedAt, mediaLines }) {
  return [
    '---',
    `title: "${title}"`,
    'source: "https://x.com/example/status/2034567890123"',
    'author: "风之旅人"',
    'handle: "@windtraveler"',
    'published: "2026-12-22T08:00:00.000Z"',
    `saved: "${savedAt}"`,
    `folder: "${folderName}"`,
    'likes: 1234',
    'retweets: 56',
    'replies: 7',
    'bookmarks: 89',
    'views: 10000',
    '---',
    '',
    `# ${title}`,
    '',
    '第一行正文，包含 emoji 🚀 与话题 #测试。',
    '',
    ...mediaLines,
    '',
  ].join('\n');
}

function makeJob({ folderName, title, media, savedAt }) {
  const lines = [];
  const mediaPayload = [];
  media.forEach((m, i) => {
    const idx = String(i + 1).padStart(2, '0');
    const filename = `${idx}_${m.name}`;
    mediaPayload.push({ filename, url: m.url });
    if (/\.(png|jpe?g|webp|gif)$/i.test(filename)) {
      lines.push(`![图片 ${idx}](${ATTACH}/${filename})`, '');
    } else {
      lines.push(`[视频 ${idx}](${ATTACH}/${filename})`, '');
    }
  });
  const md = buildMarkdown({ title, folderName, savedAt, mediaLines: lines });
  return { folderName, mdName: `${folderName}.md`, attachDirName: ATTACH, md, media: mediaPayload };
}

async function runSelfTest() {
  window.__M0_DONE__ = false;
  window.__M0_RESULT__ = null;
  const server = $('#server-url').value.trim().replace(/\/+$/, '');
  const checks = [];
  const add = (name, pass, detail) => {
    checks.push({ name, pass: !!pass, detail });
    log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  };
  const result = {
    startedAt: new Date().toISOString(),
    server,
    checks,
    timings: {},
    runs: {},
    tree: [],
    runtime: {
      userAgent: navigator.userAgent,
      extensionVersion: chrome.runtime.getManifest().version,
      sw: navigator.serviceWorker ? 'n/a' : 'n/a',
    },
  };

  try {
    // ---- 1. 目录句柄：自检专用 OPFS 沙箱（不改动用户已选的保存目录 root） ----
    log(`自检使用独立的 OPFS 沙箱目录 ${SELFTEST_DIR}，不会改动你已选择的保存目录。`);
    const demo = await resetOpfsDir(SELFTEST_DIR);
    await putHandle(SELFTEST_KEY, demo);
    const stored = await getHandle(SELFTEST_KEY);
    add('目录句柄存入 IndexedDB 并读回', !!stored && stored.name === SELFTEST_DIR, stored ? `${stored.kind}:${stored.name}` : 'null');
    const opfsPerm = await stored.queryPermission({ mode: 'readwrite' });
    result.runtime.opfsPermission = opfsPerm;
    add('queryPermission 返回 granted', opfsPerm === 'granted', opfsPerm);

    // ---- 2. 媒体清单（先探测服务是否已启动，避免只看到一句 Failed to fetch） ----
    const manifest = await fetchManifest(server);
    if (!manifest) {
      add('测试媒体服务可达', false, `连不上 ${server}。请先在终端 x-saver/ 下运行：node scripts/test-server.mjs，再重新点“运行自检”。`);
      throw codedError('SERVER_UNREACHABLE', '测试媒体服务不可达');
    }
    add('测试媒体服务可达', true, server);
    const byName = new Map(manifest.files.map((f) => [f.name, f]));
    await fetch(`${server}/reset-stats`);

    // ---- 3. 第一次保存 ----
    const folder1 = '2026-12-23_风之旅人_2034567890123';
    const title1 = 'M0 原型测试帖';
    const job1 = makeJob({
      folderName: folder1,
      title: title1,
      savedAt: new Date().toISOString(),
      media: manifest.files.map((f) => ({
        name: f.name,
        url: server + f.urlPath,
      })),
    });

    const w0 = performance.now();
    const r1 = await chrome.runtime.sendMessage({ type: 'SAVE_JOB', job: job1, rootKey: SELFTEST_KEY });
    const wall1 = Math.round(performance.now() - w0);
    result.runs.first = r1;
    result.timings.firstWallMs = wall1;
    if (!r1 || r1.error) log(`首次保存返回异常：${JSON.stringify(r1)}`);

    add('Service Worker 拉起 Offscreen 文档', !!(r1 && r1.offscreenAlive === true), r1 && r1.offscreenAlive);
    add(
      '首次保存全部附件成功',
      !!(r1 && r1.ok === true && Array.isArray(r1.attachments) && r1.attachments.length === manifest.files.length && (r1.errors || []).length === 0),
      r1 ? { ok: r1.ok, attachments: (r1.attachments || []).length, errors: r1.errors } : 'no response'
    );

    // ---- 4. 读回文件树并核对 ----
    const tree1 = await walk(stored);
    result.tree = tree1.entries.map((e) => `${e.path}${e.kind === 'file' ? ` (${e.size}B)` : ''}`);
    const paths = new Set(tree1.entries.map((e) => e.path));
    const expectedAttachPaths = manifest.files.map((f, i) => `${folder1}/${ATTACH}/${String(i + 1).padStart(2, '0')}_${f.name}`);
    add(
      '目录结构：帖子目录 / md / 附件/ / 媒体文件',
      paths.has(`${folder1}/`) &&
        paths.has(`${folder1}/${job1.mdName}`) &&
        paths.has(`${folder1}/${ATTACH}/`) &&
        expectedAttachPaths.every((p) => paths.has(p)),
      { expectedAttachPaths, tree: result.tree }
    );
    add('中文目录名与 附件/ 原样保留（未做 Unicode 规范化损坏）', paths.has(`${folder1}/${ATTACH}/`) && tree1.entries.some((e) => e.path === `${folder1}/${ATTACH}/`), `${folder1}/${ATTACH}/`);

    const mdHandle = tree1.handles.get(`${folder1}/${job1.mdName}`);
    const mdText = mdHandle ? await (await mdHandle.getFile()).text() : null;
    add('Markdown 内容逐字节一致', mdText === job1.md, mdText ? `${mdText.length} chars` : 'missing');

    let bytesOk = true;
    let shaOk = true;
    const attachDetails = [];
    expectedAttachPaths.forEach((p, i) => {
      const f = manifest.files[i];
      const handle = tree1.handles.get(p);
      if (!handle) {
        bytesOk = false;
        shaOk = false;
        return;
      }
      attachDetails.push({ p });
    });
    for (let i = 0; i < expectedAttachPaths.length; i++) {
      const p = expectedAttachPaths[i];
      const f = manifest.files[i];
      const handle = tree1.handles.get(p);
      if (!handle) continue;
      const file = await handle.getFile();
      if (file.size !== f.size) bytesOk = false;
      const sha = await sha256Hex(handle);
      if (sha !== f.sha256) shaOk = false;
      attachDetails[i] = { file: `${String(i + 1).padStart(2, '0')}_${f.name}`, expectedBytes: f.size, actualBytes: file.size, shaOk: sha === f.sha256 };
    }
    add('附件字节数与原文件一致', bytesOk, attachDetails);
    add('附件 SHA-256 与原文件一致', shaOk, attachDetails);

    // ---- 5. 幂等：重复保存应跳过已存在附件且不再请求 ----
    const statsBefore = await (await fetch(`${server}/stats`)).json();
    const r2 = await chrome.runtime.sendMessage({ type: 'SAVE_JOB', job: job1, rootKey: SELFTEST_KEY });
    const statsAfter = await (await fetch(`${server}/stats`)).json();
    result.runs.second = r2;
    const mediaHits = (s) => Object.fromEntries(Object.entries(s).filter(([k]) => k.startsWith('/media/')));
    const hitsBefore = mediaHits(statsBefore);
    const hitsAfter = mediaHits(statsAfter);
    add(
      '重复保存：3 个附件全部跳过、0 次媒体请求',
      !!(r2 && r2.ok === true && r2.attachments.length === 0 && r2.skipped.length === manifest.files.length && JSON.stringify(hitsBefore) === JSON.stringify(hitsAfter)),
      { skipped: r2 && r2.skipped, attachments: r2 && r2.attachments.length, hitsBefore, hitsAfter }
    );

    // ---- 6. 部分失败：404 附件不落盘、md 照常写入、结构可读 ----
    const folder3 = '2026-12-23_失败用例_2034567890999';
    const job3 = makeJob({
      folderName: folder3,
      title: '部分失败用例',
      savedAt: new Date().toISOString(),
      media: [
        { name: 'missing.jpg', url: `${server}/media/missing.jpg` },
        { name: 'photo.png', url: `${server}${byName.get('photo.png').urlPath}` },
      ],
    });
    const r3 = await chrome.runtime.sendMessage({ type: 'SAVE_JOB', job: job3, rootKey: SELFTEST_KEY });
    result.runs.partial = r3;
    const tree3 = await walk(stored);
    const paths3 = new Set(tree3.entries.map((e) => e.path));
    const err0 = r3 && r3.errors && r3.errors[0];
    add(
      '部分失败：返回 partial=true、1 个 HTTP_404 错误',
      !!(r3 && r3.ok === false && r3.partial === true && r3.errors.length === 1 && err0.filename === '01_missing.jpg' && err0.code === 'HTTP_404'),
      r3 && { ok: r3.ok, partial: r3.partial, errors: r3.errors, attachments: r3.attachments }
    );
    add(
      '部分失败：失败附件不落盘，其余附件与 md 正常写入',
      !paths3.has(`${folder3}/${ATTACH}/01_missing.jpg`) &&
        paths3.has(`${folder3}/${ATTACH}/02_photo.png`) &&
        paths3.has(`${folder3}/${job3.mdName}`),
      { tree3: tree3.entries.map((e) => e.path) }
    );

    // ---- 7. 汇总耗时 ----
    if (r1 && r1.attachments) {
      const totalBytes = r1.attachments.reduce((s, a) => s + a.bytes, 0);
      result.timings.totalBytes = totalBytes;
      result.timings.saveMs = r1.ms;
      result.timings.mbPerSec = r1.ms > 0 ? Number(((totalBytes / 1048576) / (r1.ms / 1000)).toFixed(2)) : null;
      result.timings.perAttachment = r1.attachments;
    }
    result.runtime.offscreenAliveAfter = r1 && r1.offscreenAlive;
    result.runtime.opfsTreeAfter = result.tree;
  } catch (err) {
    if (!(err && err.code === 'SERVER_UNREACHABLE')) {
      add('自检执行未抛异常', false, `${err && err.name}: ${err && err.message}`);
    }
    result.fatalError = String(err && err.stack ? err.stack : err);
  }

  const passed = checks.filter((c) => c.pass).length;
  result.passed = passed;
  result.total = checks.length;
  result.allPassed = passed === checks.length;
  result.finishedAt = new Date().toISOString();

  $('#result').textContent =
    `M0 自检：${passed}/${checks.length} 通过\n\n` +
    checks.map((c) => `[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`).join('\n') +
    `\n\n耗时：${JSON.stringify(result.timings, null, 2)}`;
  window.__M0_RESULT__ = result;
  window.__M0_DONE__ = true;
  return result;
}

// 对“当前已选保存目录（root）”做一次真实试写：真实 showDirectoryPicker 目录就是走这条路径。
async function runCurrentDirWriteTest() {
  const server = $('#server-url').value.trim().replace(/\/+$/, '');
  const checks = [];
  const add = (name, pass, detail) => {
    checks.push({ name, pass: !!pass, detail });
    const d = detail === undefined || detail === null ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    log(`[当前目录试写] ${pass ? 'PASS' : 'FAIL'} ${name}${d}`);
  };
  const out = { startedAt: new Date().toISOString(), server, checks, passed: 0, total: 0, allPassed: false };
  window.__M0_WRITE_DONE__ = false;
  window.__M0_WRITE_RESULT__ = null;

  try {
    const info = await refreshDirInfo();
    if (!info || !info.handle) {
      add('已设置保存目录', false, '请先点“选择本地文件夹”选一个目录（或“初始化演示目录”）');
      throw codedError('NO_DIR', 'NO_DIR');
    }
    add('保存目录已设置', true, `${info.handle.name}（${info.perm}）`);
    if (info.perm !== 'granted') {
      add('保存目录权限为 granted', false, `当前为 ${info.perm}，请先点“重新授权”并在系统弹窗中允许`);
      throw codedError('NO_PERM', 'NO_PERM');
    }
    add('保存目录权限为 granted', true, info.perm);

    const manifest = await fetchManifest(server);
    if (!manifest) {
      add('测试媒体服务可达', false, `连不上 ${server}。请先在终端 x-saver/ 下运行：node scripts/test-server.mjs`);
      throw codedError('SERVER_UNREACHABLE', 'SERVER_UNREACHABLE');
    }
    add('测试媒体服务可达', true, server);

    const folder = '2026-12-23_当前目录试写_2034567890123';
    const job = makeJob({
      folderName: folder,
      title: '当前目录试写',
      savedAt: new Date().toISOString(),
      media: manifest.files.map((f) => ({ name: f.name, url: server + f.urlPath })),
    });
    const w0 = performance.now();
    const res = await chrome.runtime.sendMessage({ type: 'SAVE_JOB', job, rootKey: 'root' });
    const wall = Math.round(performance.now() - w0);
    out.run = res;
    out.wallMs = wall;
    const savedCount = res && res.attachments ? res.attachments.length : 0;
    const skipCount = res && res.skipped ? res.skipped.length : 0;
    add(
      '写入成功（新写入或已存在被跳过）',
      !!(res && res.ok === true && savedCount + skipCount === manifest.files.length),
      res && { ok: res.ok, attachments: savedCount, skipped: skipCount, errors: res.errors, ms: res.ms, wallMs: wall }
    );

    const tree = await walk(info.handle);
    const paths = new Set(tree.entries.map((e) => e.path));
    let bytesOk = true;
    let shaOk = true;
    for (let i = 0; i < manifest.files.length; i++) {
      const f = manifest.files[i];
      const p = `${folder}/${ATTACH}/${String(i + 1).padStart(2, '0')}_${f.name}`;
      const h = tree.handles.get(p);
      if (!h) {
        bytesOk = false;
        shaOk = false;
        continue;
      }
      if ((await h.getFile()).size !== f.size) bytesOk = false;
      if ((await sha256Hex(h)) !== f.sha256) shaOk = false;
    }
    add(
      '目录结构（帖子目录 / md / 附件/ / 3 个媒体）与字节数一致',
      paths.has(`${folder}/`) &&
        paths.has(`${folder}/${job.mdName}`) &&
        paths.has(`${folder}/${ATTACH}/`) &&
        manifest.files.every((f, i) => paths.has(`${folder}/${ATTACH}/${String(i + 1).padStart(2, '0')}_${f.name}`)) &&
        bytesOk,
      { folder, tree: tree.entries.map((e) => `${e.path}${e.kind === 'file' ? ` (${e.size}B)` : ''}`) }
    );
    add('附件 SHA-256 一致', shaOk, null);
    const mdHandle = tree.handles.get(`${folder}/${job.mdName}`);
    const mdText = mdHandle ? await (await mdHandle.getFile()).text() : null;
    add('Markdown 内容逐字节一致', mdText === job.md, mdText ? `${mdText.length} chars` : 'missing');
  } catch (err) {
    if (!err || !['NO_DIR', 'NO_PERM', 'SERVER_UNREACHABLE'].includes(err.code)) {
      add('试写执行未抛异常', false, `${err && err.name}: ${err && err.message}`);
    }
    out.fatalError = String(err && (err.stack || err.message || err));
  }

  out.passed = checks.filter((c) => c.pass).length;
  out.total = checks.length;
  out.allPassed = out.passed === out.total;
  out.finishedAt = new Date().toISOString();
  $('#result').textContent =
    `当前保存目录试写：${out.passed}/${out.total} 通过\n\n` +
    checks.map((c) => `[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}${c.detail !== null && c.detail !== undefined && typeof c.detail === 'string' ? ` — ${c.detail}` : ''}`).join('\n');
  window.__M0_WRITE_RESULT__ = out;
  window.__M0_WRITE_DONE__ = true;
  log(`当前目录试写完成：${out.passed}/${out.total}`);
  return out;
}

$('#btn-pick').addEventListener('click', async () => {
  try {
    const handle = await window.showDirectoryPicker({ id: 'x-saver-root', mode: 'readwrite' });
    const perm = await handle.queryPermission({ mode: 'readwrite' });
    await setRoot(handle, 'picked');
    log(`已选择本地文件夹：${handle.name}（queryPermission=${perm}）`);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      log('已取消选择目录');
      return;
    }
    log(`选择目录失败：${err && err.name} ${err && err.message}`);
  }
});

$('#btn-opfs').addEventListener('click', async () => {
  try {
    const demo = await resetOpfsDir(DEMO_DIR);
    await setRoot(demo, 'opfs');
    log(`已初始化 OPFS 演示目录：${DEMO_DIR}`);
  } catch (err) {
    log(`初始化 OPFS 失败：${err && err.message}`);
  }
});

$('#btn-reauth').addEventListener('click', async () => {
  try {
    const handle = await getHandle('root');
    if (!handle) return log('还没有设置目录');
    const state = await handle.requestPermission({ mode: 'readwrite' });
    await refreshDirInfo();
    log(`requestPermission 返回：${state}`);
  } catch (err) {
    log(`重新授权失败：${err && err.name} ${err && err.message}`);
  }
});

$('#btn-clear').addEventListener('click', async () => {
  await deleteHandle('root');
  await chrome.storage.local.remove('rootMeta');
  await refreshDirInfo();
  log('已清除保存目录设置');
});

$('#btn-selftest').addEventListener('click', async () => {
  const btn = $('#btn-selftest');
  btn.disabled = true;
  $('#result').textContent = '自检运行中…';
  try {
    await runSelfTest();
  } finally {
    btn.disabled = false;
  }
});

$('#btn-write-current').addEventListener('click', async () => {
  const btn = $('#btn-write-current');
  btn.disabled = true;
  $('#result').textContent = '试写运行中…';
  try {
    await runCurrentDirWriteTest();
  } finally {
    btn.disabled = false;
  }
});

// ---------- 版本号与 X 页面内容脚本上报状态 ----------
function renderVersion() {
  const el = document.getElementById('ver');
  if (el) el.textContent = `v${chrome.runtime.getManifest().version}`;
}

function renderContentDiag() {
  const el = document.getElementById('diag');
  if (!el) return;
  chrome.storage.local
    .get('contentDiag')
    .then(({ contentDiag }) => {
      if (!contentDiag) {
        el.textContent = '尚未收到 X 页面内容脚本的上报（说明内容脚本还没在 X 页面运行：请重新加载扩展并刷新 X 页面）。';
        return;
      }
      el.textContent = JSON.stringify(contentDiag, null, 2);
    })
    .catch((err) => {
      el.textContent = `读取失败：${err && err.message ? err.message : err}`;
    });
}

try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.contentDiag) renderContentDiag();
    if (changes.lastFeishu || changes.feishuQueue || changes.feishuToken) refreshFeishuStatus();
  });
} catch {
  /* ignore */
}

function renderExportHint(text) {
  const el = document.getElementById('export-hint');
  if (el) el.textContent = text;
}

$('#btn-export').addEventListener('click', async () => {
  const btn = $('#btn-export');
  btn.disabled = true;
  try {
    const tabs = await chrome.tabs.query({});
    const xTabs = tabs.filter((t) => t.id && /^https:\/\/(x|twitter)\.com\//.test(t.url || ''));
    const tab = xTabs.find((t) => t.active) || xTabs[0];
    if (!tab) {
      renderExportHint('没有找到已打开的 X 标签页：请先打开一条 X 推文详情页，再回来点导出。');
      log('导出诊断样本：未找到 X 标签页');
      return;
    }
    let capture = null;
    try {
      capture = await chrome.tabs.sendMessage(tab.id, { type: 'CAPTURE_SAMPLES' });
    } catch (err) {
      capture = {
        ok: false,
        error: `内容脚本未响应（请在 chrome://extensions 重新加载扩展后刷新 X 页面）：${err && err.message ? err.message : err}`,
        items: [],
      };
    }
    const { contentDiag } = await chrome.storage.local.get('contentDiag');
    const payload = {
      exportedAt: new Date().toISOString(),
      version: chrome.runtime.getManifest().version,
      pageUrl: tab.url,
      contentDiag: contentDiag || null,
      capture: capture || { ok: false, error: '内容脚本无返回', items: [] },
    };
    const blob = new Blob([JSON.stringify(payload, null, 1)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xsaver-diag-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    const count = (capture && Array.isArray(capture.items) && capture.items.length) || 0;
    const msg = `已导出诊断样本：GraphQL 原始响应 ${count} 条${capture && capture.error ? `（${capture.error}）` : ''}，JSON 已下载到浏览器下载目录。`;
    renderExportHint(msg);
    log(msg);
  } catch (err) {
    const msg = `导出失败：${err && err.message ? err.message : err}`;
    renderExportHint(msg);
    log(msg);
  } finally {
    btn.disabled = false;
  }
});

// ---------- M4 完整设置页：设置表单自动保存 + 模板实时预览 + 飞书配置与测试 ----------
const SAMPLE_POST = {
  id: '2134990052291920087',
  url: 'https://x.com/AIFinderLab/status/2134990052291920087',
  handle: 'AIFinderLab',
  author: 'AI 折腾哥',
  publishedAt: '2026-12-21T12:31:00.000Z',
  type: 'tweet',
  text: '想做 AI 一人公司的兄弟，今晚一定要试试！\n把这 8 张图丢给 AI。',
  stats: { likes: 1237, retweets: 255, replies: 61, bookmarks: 1488, views: 81000 },
  media: [
    { kind: 'photo', url: 'https://pbs.twimg.com/media/sample1.jpg', key: 'photo1', ext: 'jpg', alt: '图像' },
    { kind: 'photo', url: 'https://pbs.twimg.com/media/sample2.jpg', key: 'photo2', ext: 'jpg', alt: '图像' },
    { kind: 'video', url: 'https://video.twimg.com/sample.mp4', key: 'clip', ext: 'mp4', poster: 'https://pbs.twimg.com/poster.jpg' },
  ],
  quote: null,
  articleTitle: '',
};

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function collectSettingsFromForm() {
  const next = {};
  for (const el of document.querySelectorAll('[data-setting]')) {
    const key = el.dataset.setting;
    const kind = el.dataset.kind || '';
    if (el.type === 'checkbox') next[key] = !!el.checked;
    else if (key === 'maxVideoHeight') {
      const n = Number(el.value);
      next[key] = [0, 720, 1080, 2160].includes(n) ? n : 1080;
    } else if (key === 'maxTitleLength') next[key] = Math.round(clampNum(el.value, 4, 300, 100));
    else if (key === 'downloadConcurrency') next[key] = Math.round(clampNum(el.value, 1, 4, 2));
    else if (key === 'downloadRetries') next[key] = Math.round(clampNum(el.value, 0, 5, 1));
    else if (key === 'feishuRetries') next[key] = Math.round(clampNum(el.value, 0, 5, 3));
    else if (kind === 'mb') {
      const n = Number(el.value);
      next[key] = Number.isFinite(n) && n > 0 ? Math.round(n * 1048576) : 0;
    } else if (kind === 'number') {
      const n = Number(el.value);
      next[key] = Number.isFinite(n) ? n : 0;
    } else next[key] = el.value;
  }
  const fm = {};
  for (const el of document.querySelectorAll('[data-fieldmap]')) {
    fm[el.dataset.fieldmap] = String(el.value || '').trim();
  }
  next.feishuFieldMap = fm;
  return next;
}

function renderSettingsForm(settings) {
  const s = settings || DEFAULT_SETTINGS;
  for (const el of document.querySelectorAll('[data-setting]')) {
    const v = s[el.dataset.setting];
    if (el.type === 'checkbox') el.checked = !!v;
    else if (el.dataset.kind === 'mb') el.value = String(Math.round(((Number(v) || 0) / 1048576) * 100) / 100);
    else el.value = v === undefined || v === null ? '' : String(v);
  }
  const fm = s.feishuFieldMap || DEFAULT_SETTINGS.feishuFieldMap;
  for (const el of document.querySelectorAll('[data-fieldmap]')) {
    el.value = fm[el.dataset.fieldmap] || '';
  }
  updateNamePreview(s);
}

function updateNamePreview(settings) {
  const el = $('#name-preview');
  if (!el) return;
  try {
    const s = settings || collectSettingsFromForm();
    const built = buildSaveJob(SAMPLE_POST, s, { now: new Date(2026, 11, 23, 12, 0, 0) });
    const lines = [
      `示例目录：${built.job.folderName}/`,
      `示例 Markdown：${built.job.folderName}/${built.job.mdName}`,
      `示例附件：${built.job.media.map((m) => `${built.job.attachDirName}/${m.filename}`).join('、') || '（无）'}`,
      `标题：${built.title} ｜ 链接样式：${s.linkStyle === 'obsidian' ? 'Obsidian ![[…]]' : '标准 Markdown ![alt](…)'} ｜ 下载并发 ${s.downloadConcurrency}、重试 ${s.downloadRetries}`,
    ];
    const attachLine = built.markdown.split('\n').find((l) => l.includes(`${built.job.attachDirName}/`));
    if (attachLine) lines.push(`正文引用示例：${attachLine}`);
    el.textContent = lines.join('\n');
  } catch (err) {
    el.textContent = `预览失败：${err && err.message ? err.message : err}`;
  }
}

let settingsSaveTimer = null;
function scheduleSettingsSave() {
  updateNamePreview(collectSettingsFromForm());
  if (settingsSaveTimer) clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(() => {
    settingsSaveTimer = null;
    saveSettingsFromForm();
  }, 300);
}

async function saveSettingsFromForm() {
  const status = $('#settings-status');
  try {
    const next = await updateSettings(collectSettingsFromForm());
    if (status) {
      status.className = '';
      status.textContent = `已自动保存 ✓ ${new Date().toTimeString().slice(0, 8)}`;
    }
    return next;
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (status) {
      status.className = 'err';
      status.textContent = `保存失败：${msg}`;
    }
    log(`保存设置失败：${msg}`);
    return null;
  }
}

try {
  const main = document.querySelector('main');
  main.addEventListener('input', (ev) => {
    const t = ev.target;
    if (t && t.matches && (t.matches('[data-setting]') || t.matches('[data-fieldmap]'))) scheduleSettingsSave();
  });
  main.addEventListener('change', (ev) => {
    const t = ev.target;
    if (t && t.matches && (t.matches('[data-setting]') || t.matches('[data-fieldmap]'))) scheduleSettingsSave();
  });
} catch (err) {
  log(`设置表单事件绑定失败：${err && err.message ? err.message : err}`);
}

$('#btn-reset-settings').addEventListener('click', async () => {
  if (!window.confirm('恢复默认设置？（保存目录、日志与飞书已同步记录不受影响）')) return;
  try {
    const s = await resetSettings();
    renderSettingsForm(s);
    const status = $('#settings-status');
    if (status) {
      status.className = '';
      status.textContent = `已恢复默认设置 ✓ ${new Date().toTimeString().slice(0, 8)}`;
    }
    log('已恢复默认设置');
    await refreshFeishuStatus();
  } catch (err) {
    log(`恢复默认设置失败：${err && err.message ? err.message : err}`);
  }
});

function formatFeishuStatus(st) {
  if (!st || !st.ok) return `读取飞书状态失败：${(st && st.error) || '后台无响应'}`;
  const lines = [];
  lines.push(`开关：${st.enabled ? '已启用' : '未启用'} ｜ 配置：${st.configured ? '完整' : `缺少 ${(st.missing || []).join('、')}`} ｜ API：${st.apiBase}`);
  lines.push(
    `已同步推文：${st.indexCount || 0} 条 ｜ 待重试队列：${st.queueCount || 0} 条 ｜ 访问凭证缓存：${st.tokenCached ? '有' : '无'} ｜ 定时重试：${st.alarmActive ? '已开启（每 5 分钟）' : '未开启'}`
  );
  if (st.last) {
    const when = new Date(st.last.at).toLocaleString();
    if (st.last.kind === 'flush') {
      lines.push(
        `最近队列重试 ${when}：${st.last.ok ? `全部成功（${st.last.synced || 0} 条）` : `成功 ${st.last.synced || 0} 条，仍失败 ${st.last.failed || 0} 条`}${st.last.error ? ` — ${st.last.error}` : ''}`
      );
    } else if (st.last.ok) {
      lines.push(
        `最近同步 ${when}：${st.last.action === 'updated' ? '更新记录' : '新增记录'}${st.last.recordId ? `（record_id=${st.last.recordId}）` : ''}${st.last.title ? ` · ${st.last.title}` : ''}`
      );
    } else {
      lines.push(`最近同步失败 ${when}：${st.last.error || '未知错误'}${st.last.queued ? '（已进入重试队列）' : ''}`);
    }
  } else {
    lines.push('尚无同步记录：保存一条推文后会自动同步。');
  }
  if (st.queue && st.queue.length) {
    lines.push('待重试任务（最近 5 条）：');
    for (const j of st.queue.slice(-5)) lines.push(`  · ${j.title || j.tweetId}（已试 ${j.attempts || 0} 次）${j.lastError ? `：${j.lastError}` : ''}`);
  }
  return lines.join('\n');
}

async function refreshFeishuStatus() {
  const pre = $('#feishu-status');
  if (!pre) return null;
  try {
    const st = await chrome.runtime.sendMessage({ type: 'FEISHU_STATUS' });
    pre.textContent = formatFeishuStatus(st);
    return st;
  } catch (err) {
    pre.textContent = `读取飞书状态失败：${err && err.message ? err.message : err}`;
    return null;
  }
}

$('#btn-feishu-refresh').addEventListener('click', async () => {
  await refreshFeishuStatus();
  log('已刷新飞书同步状态');
});

$('#btn-feishu-test').addEventListener('click', async () => {
  const btn = $('#btn-feishu-test');
  const box = $('#feishu-test-result');
  btn.disabled = true;
  box.hidden = false;
  box.className = 'status-box';
  box.textContent = '正在测试连接与字段…';
  try {
    if (settingsSaveTimer) {
      clearTimeout(settingsSaveTimer);
      settingsSaveTimer = null;
    }
    await saveSettingsFromForm();
    const res = await chrome.runtime.sendMessage({ type: 'FEISHU_TEST' });
    if (res && res.ok) {
      const warns = Array.isArray(res.warnings) ? res.warnings : [];
      box.className = warns.length ? 'status-box warn' : 'status-box pass';
      let okText = `✓ 连接成功：凭证有效，数据表可读，${(res.mapped || []).length} 个映射字段全部存在。\n数据表共 ${(res.fields || []).length} 列：${(res.fields || []).slice(0, 30).join('、')}`;
      okText += '\n\n提示：这里只验证了「可读」；写入还要求应用是此表格的「可编辑」协作者。若保存时提示 91403/Forbidden，请到表格右上角「…」→「更多」→「添加文档应用」把应用加为可编辑（开启高级权限时需可管理）。';
      if (warns.length) okText += `\n\n⚠ 字段类型提醒（连接正常，但写入时可能失败）：\n${warns.map((w) => `  · ${w}`).join('\n')}`;
      box.textContent = okText;
      log(`飞书测试连接成功（${(res.fields || []).length} 列${warns.length ? `，${warns.length} 条字段类型提醒` : ''}）`);
    } else {
      box.className = 'status-box fail';
      const lines = [`✗ 测试失败${res && res.stage ? `（阶段：${res.stage}）` : ''}`];
      if (res && res.missingConfig && res.missingConfig.length) lines.push(`缺少配置：${res.missingConfig.join('、')}`);
      if (res && res.error) lines.push(`错误：${res.error}${res.code != null ? `（code ${res.code}）` : ''}`);
      if (res && res.missing && res.missing.length) lines.push(`数据表缺少列：${res.missing.join('、')}`);
      if (res && res.hint) lines.push(`建议：${res.hint}`);
      if (res && res.fields && res.fields.length) lines.push(`数据表现有列：${res.fields.join('、')}`);
      box.textContent = lines.join('\n');
      log(`飞书测试连接失败：${(res && res.error) || '未知错误'}`);
    }
    await refreshFeishuStatus();
  } catch (err) {
    box.className = 'status-box fail';
    box.textContent = `测试异常：${err && err.message ? err.message : err}`;
    log(`飞书测试异常：${err && err.message ? err.message : err}`);
  } finally {
    btn.disabled = false;
  }
});

$('#btn-feishu-flush').addEventListener('click', async () => {
  const btn = $('#btn-feishu-flush');
  const box = $('#feishu-status');
  btn.disabled = true;
  try {
    if (settingsSaveTimer) {
      clearTimeout(settingsSaveTimer);
      settingsSaveTimer = null;
      await saveSettingsFromForm();
    }
    const res = await chrome.runtime.sendMessage({ type: 'FEISHU_FLUSH' });
    let msg;
    if (res && res.ok) msg = res.total ? `飞书重试队列已清空：成功同步 ${res.synced} 条` : '飞书重试队列为空';
    else if (res && res.errorCode === 'FEISHU_DISABLED') msg = '飞书同步未启用：请先勾选上方开关';
    else if (res && res.errorCode === 'FEISHU_NOT_CONFIGURED') msg = `飞书配置不完整：${res.error}`;
    else msg = `飞书重试结果：成功 ${(res && res.synced) || 0} 条，仍有 ${(res && res.remaining) != null ? res.remaining : '—'} 条待重试${res && res.error ? `（${res.error}）` : ''}`;
    log(msg);
    const st = await refreshFeishuStatus();
    if (box && st) box.textContent = `${msg}\n\n${box.textContent}`;
  } catch (err) {
    log(`重试飞书队列异常：${err && err.message ? err.message : err}`);
  } finally {
    btn.disabled = false;
  }
});

log('options 页就绪');
renderVersion();
renderContentDiag();
refreshDirInfo();
(async () => {
  try {
    const s = await getSettings();
    renderSettingsForm(s);
    const status = $('#settings-status');
    if (status) status.textContent = '修改后自动保存';
  } catch (err) {
    log(`读取设置失败：${err && err.message ? err.message : err}`);
  }
  await refreshFeishuStatus();
})();
