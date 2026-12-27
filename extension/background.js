// Service Worker：消息路由与编排（不碰 DOM / 文件系统；实际写盘在 offscreen 文档）。
import { getHandle } from './shared/handle-store.js';
import { getSettings } from './shared/settings.js';
import { normalizeGraphqlTweet, normalizeDomPayload, mergePostSources } from './shared/normalize.js';
import { buildSaveJob } from './shared/markdown.js';
import {
  feishuConfigFromSettings,
  feishuConfigMissing,
  feishuTokenCacheKey,
  buildFeishuFields,
  syncRecordToFeishu,
  testFeishuConnection,
} from './shared/feishu.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const PENDING_KEY = 'pendingSave';
let creatingOffscreen = null;

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['WORKERS'],
        justification: '在后台文档中接收下载流并写入用户选择的本地目录',
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function sendToOffscreenWithRetry(message, attempts = 40) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      lastErr = err;
      const text = String(err && err.message ? err.message : err);
      if (!/Receiving end does not exist|Could not establish connection/i.test(text)) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw lastErr;
}

async function setBadge(text) {
  try {
    await chrome.action.setBadgeText({ text: text || '' });
    if (text) await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  } catch {
    /* ignore */
  }
}

function openPopupQuietly() {
  try {
    if (chrome.action && typeof chrome.action.openPopup === 'function') {
      const p = chrome.action.openPopup();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch {
    /* 需要用户手势时会被浏览器拒绝，忽略即可，由角标 + 按钮提示引导 */
  }
}

// 需要恢复目录授权时，直接弹一个独立的小窗口打开弹窗页：
// 用户在窗口里点「恢复授权并继续保存」即可（requestPermission 需要扩展页里的用户手势），授权后自动续存上次的保存。
let authWindowId = null;
async function openAuthWindow() {
  try {
    if (authWindowId != null) {
      const existing = await chrome.windows.get(authWindowId).catch(() => null);
      if (existing) {
        await chrome.windows.update(authWindowId, { focused: true }).catch(() => {});
        return true;
      }
      authWindowId = null;
    }
  } catch {
    /* ignore */
  }
  try {
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL('popup/popup.html') + '?auth=1',
      type: 'popup',
      width: 420,
      height: 680,
      focused: true,
    });
    authWindowId = win && win.id != null ? win.id : null;
    return !!authWindowId;
  } catch {
    // 退化成尝试打开工具栏弹窗
    openPopupQuietly();
    return false;
  }
}

try {
  chrome.windows.onRemoved.addListener((id) => {
    if (id === authWindowId) authWindowId = null;
  });
} catch {
  /* ignore */
}

async function runDiskJob(job, rootKey = 'root') {
  await ensureOffscreen();
  return sendToOffscreenWithRetry({ target: 'offscreen', type: 'RUN_JOB', job, rootKey });
}

// ---------- 飞书多维表格同步（M3）：成功写入后同步记录；失败按错误类型决定重试或排队 ----------
const FEISHU_QUEUE_KEY = 'feishuQueue';
const FEISHU_INDEX_KEY = 'feishuIndex';
const FEISHU_TOKEN_KEY = 'feishuToken';
const FEISHU_LAST_KEY = 'lastFeishu';
const FEISHU_ALARM = 'xsaver-feishu-flush';
const FEISHU_QUEUE_MAX = 200;
const FEISHU_INDEX_MAX = 1000;
const FEISHU_FLUSH_BATCH = 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let memFeishuToken = null;
const feishuTokenCache = {
  async get(cfg) {
    const key = feishuTokenCacheKey(cfg);
    const fresh = (e) => e && e.token && e.expireAt > Date.now() + 60000;
    if (fresh(memFeishuToken) && memFeishuToken.key === key) return memFeishuToken;
    try {
      const stored = await chrome.storage.local.get(FEISHU_TOKEN_KEY);
      const all = (stored && stored[FEISHU_TOKEN_KEY]) || {};
      const entry = all[key];
      if (fresh(entry)) {
        memFeishuToken = { key, ...entry };
        return memFeishuToken;
      }
    } catch {
      /* ignore */
    }
    return null;
  },
  async set(cfg, v) {
    const key = feishuTokenCacheKey(cfg);
    memFeishuToken = { key, token: v.token, expireAt: v.expireAt };
    try {
      const stored = await chrome.storage.local.get(FEISHU_TOKEN_KEY);
      const all = { ...((stored && stored[FEISHU_TOKEN_KEY]) || {}), [key]: { token: v.token, expireAt: v.expireAt } };
      const keys = Object.keys(all);
      if (keys.length > 6) {
        keys.sort((a, b) => (all[a].expireAt || 0) - (all[b].expireAt || 0));
        for (const k of keys.slice(0, keys.length - 6)) delete all[k];
      }
      await chrome.storage.local.set({ [FEISHU_TOKEN_KEY]: all });
    } catch {
      /* ignore */
    }
  },
};

async function updateFeishuIndex(tweetId, patch) {
  try {
    const stored = await chrome.storage.local.get(FEISHU_INDEX_KEY);
    const idx = stored && stored[FEISHU_INDEX_KEY] && typeof stored[FEISHU_INDEX_KEY] === 'object' ? { ...stored[FEISHU_INDEX_KEY] } : {};
    idx[String(tweetId)] = { ...(idx[String(tweetId)] || {}), ...patch };
    const keys = Object.keys(idx);
    if (keys.length > FEISHU_INDEX_MAX) {
      keys.sort((a, b) => String(idx[a].at || '').localeCompare(String(idx[b].at || '')));
      for (const k of keys.slice(0, keys.length - FEISHU_INDEX_MAX)) delete idx[k];
    }
    await chrome.storage.local.set({ [FEISHU_INDEX_KEY]: idx });
  } catch {
    /* ignore */
  }
}

async function readFeishuQueue() {
  try {
    const stored = await chrome.storage.local.get(FEISHU_QUEUE_KEY);
    return stored && Array.isArray(stored[FEISHU_QUEUE_KEY]) ? stored[FEISHU_QUEUE_KEY] : [];
  } catch {
    return [];
  }
}

async function ensureFeishuAlarm(need) {
  try {
    if (need) {
      const existing = await chrome.alarms.get(FEISHU_ALARM);
      if (!existing) await chrome.alarms.create(FEISHU_ALARM, { delayInMinutes: 1, periodInMinutes: 5 });
    } else {
      await chrome.alarms.clear(FEISHU_ALARM);
    }
  } catch {
    /* ignore */
  }
}

async function writeFeishuQueue(queue) {
  await chrome.storage.local.set({ [FEISHU_QUEUE_KEY]: queue }).catch(() => {});
  await ensureFeishuAlarm(queue.length > 0);
}

async function recordFeishuLast(entry) {
  const at = new Date().toISOString();
  await chrome.storage.local.set({ [FEISHU_LAST_KEY]: { at, ...entry } }).catch(() => {});
}

// 单次同步（含瞬时错误重试：网络 / 5xx / 限流）
async function attemptFeishuSync(cfg, fields, tweetId) {
  const attempts = 1 + Math.max(0, cfg.retries || 0);
  let last = null;
  for (let i = 0; i < attempts; i++) {
    last = await syncRecordToFeishu({ cfg, fields, tweetId, tokenCache: feishuTokenCache });
    if (last.ok) return last;
    if (!last.retryable || i === attempts - 1) return last;
    await sleep(Math.min(3000, 400 * 2 ** i));
  }
  return last;
}

function describeFeishuFailure(res) {
  const stage = res && res.stage ? res.stage : '';
  const map = {
    config: '配置不完整',
    token: '获取访问凭证失败（检查 App ID / App Secret，自建应用需已启用）',
    search: '查询已有记录失败',
    create: '新增记录失败',
    update: '更新已有记录失败',
  };
  const prefix = map[stage] || '同步失败';
  const raw = res && res.error ? String(res.error) : '未知错误';
  const code = res && res.code != null ? `（code ${res.code}）` : '';
  return `${prefix}：${raw}${code}${res && res.hint ? `；${res.hint}` : ''}`;
}

async function syncFeishuForPost({ post, meta }) {
  let settings;
  try {
    settings = await getSettings();
  } catch {
    settings = null;
  }
  const cfg = feishuConfigFromSettings(settings || {});
  if (!cfg.enabled) {
    // 完全没配置 → 静默跳过；已经填了部分/全部配置却忘记勾选启用 → 明确告诉用户，避免「配了但没记录」
    const anyConfig = !!(cfg.appId || cfg.appSecret || cfg.appToken || cfg.tableId);
    if (!anyConfig) return { skipped: true };
    const res = {
      ok: false,
      errorCode: 'FEISHU_DISABLED',
      error: '飞书同步未开启：设置页没有勾选「保存成功后同步一条记录到飞书多维表格」',
    };
    await recordFeishuLast({
      kind: 'sync',
      ok: false,
      errorCode: res.errorCode,
      error: res.error,
      tweetId: String(post.id || ''),
      title: meta.title || '',
    });
    return res;
  }
  const missingCfg = feishuConfigMissing(cfg);
  if (missingCfg.length) {
    const res = { ok: false, errorCode: 'FEISHU_NOT_CONFIGURED', error: `飞书同步已开启但配置不完整：缺少 ${missingCfg.join('、')}（请到设置页填写）` };
    await recordFeishuLast({ kind: 'sync', ok: false, errorCode: res.errorCode, error: res.error, tweetId: String(post.id || ''), title: meta.title || '' });
    return res;
  }
  const tweetId = String(post.id || '');
  const fields = buildFeishuFields({ post, meta, settings });
  const res = await attemptFeishuSync(cfg, fields, tweetId);
  if (res.ok) {
    await updateFeishuIndex(tweetId, { recordId: res.recordId || null, action: res.action || 'created', at: new Date().toISOString() });
    // 成功则把队列里同一条旧任务清掉
    const queue = await readFeishuQueue();
    if (queue.some((j) => String(j.tweetId) === tweetId)) {
      await writeFeishuQueue(queue.filter((j) => String(j.tweetId) !== tweetId));
    }
    await recordFeishuLast({
      kind: 'sync',
      ok: true,
      action: res.action || 'created',
      recordId: res.recordId || null,
      tweetId,
      title: meta.title || '',
      url: post.url || '',
      queueLength: (await readFeishuQueue()).length,
    });
    return { ok: true, action: res.action || 'created', recordId: res.recordId || null };
  }
  const msg = describeFeishuFailure(res);
  if (res.retryable) {
    const queue = await readFeishuQueue();
    const item = {
      tweetId,
      title: meta.title || '',
      url: post.url || '',
      fields,
      at: new Date().toISOString(),
      attempts: 0,
      lastError: msg,
      lastCode: res.code != null ? res.code : null,
      lastStage: res.stage || null,
    };
    const next = queue.filter((j) => String(j.tweetId) !== tweetId);
    next.push(item);
    while (next.length > FEISHU_QUEUE_MAX) next.shift();
    await writeFeishuQueue(next);
    await recordFeishuLast({
      kind: 'sync',
      ok: false,
      queued: true,
      tweetId,
      title: meta.title || '',
      url: post.url || '',
      error: msg,
      errorCode: 'FEISHU_QUEUED',
      queueLength: next.length,
    });
    return { ok: false, queued: true, errorCode: 'FEISHU_QUEUED', error: msg, code: res.code != null ? res.code : null, stage: res.stage || null };
  }
  await recordFeishuLast({
    kind: 'sync',
    ok: false,
    tweetId,
    title: meta.title || '',
    url: post.url || '',
    error: msg,
    errorCode: 'FEISHU_FAILED',
    code: res.code != null ? res.code : null,
    stage: res.stage || null,
    queueLength: (await readFeishuQueue()).length,
  });
  return { ok: false, errorCode: 'FEISHU_FAILED', error: msg, code: res.code != null ? res.code : null, stage: res.stage || null };
}

async function flushFeishuQueue() {
  const queue = await readFeishuQueue();
  if (!queue.length) return { ok: true, total: 0, synced: 0, failed: 0, remaining: 0, results: [] };
  let settings;
  try {
    settings = await getSettings();
  } catch {
    settings = null;
  }
  const cfg = feishuConfigFromSettings(settings || {});
  if (!cfg.enabled) {
    return { ok: false, errorCode: 'FEISHU_DISABLED', error: '飞书同步未启用，队列保留', total: queue.length, synced: 0, failed: 0, remaining: queue.length, results: [] };
  }
  const missingCfg = feishuConfigMissing(cfg);
  if (missingCfg.length) {
    return {
      ok: false,
      errorCode: 'FEISHU_NOT_CONFIGURED',
      error: `配置不完整：缺少 ${missingCfg.join('、')}`,
      total: queue.length,
      synced: 0,
      failed: 0,
      remaining: queue.length,
      results: [],
    };
  }
  const batch = queue.slice(0, FEISHU_FLUSH_BATCH);
  const remaining = queue.slice(FEISHU_FLUSH_BATCH);
  const results = [];
  let synced = 0;
  const nowIso = new Date().toISOString();
  for (const job of batch) {
    let res;
    try {
      res = await attemptFeishuSync(cfg, job.fields || {}, String(job.tweetId));
    } catch (err) {
      res = { ok: false, error: String(err && err.message ? err.message : err), retryable: true };
    }
    if (res.ok) {
      synced += 1;
      await updateFeishuIndex(job.tweetId, { recordId: res.recordId || null, action: res.action || 'created', at: nowIso });
      results.push({ tweetId: job.tweetId, ok: true, action: res.action || 'created' });
    } else {
      const msg = describeFeishuFailure(res);
      remaining.push({
        ...job,
        attempts: (Number(job.attempts) || 0) + 1,
        lastError: msg,
        lastCode: res.code != null ? res.code : null,
        lastStage: res.stage || null,
        lastTriedAt: nowIso,
      });
      results.push({ tweetId: job.tweetId, ok: false, error: msg });
    }
  }
  await writeFeishuQueue(remaining);
  const summary = {
    ok: remaining.length === 0,
    total: queue.length,
    synced,
    failed: remaining.length,
    remaining: remaining.length,
    results,
    at: nowIso,
  };
  await recordFeishuLast({
    kind: 'flush',
    ok: summary.ok,
    synced,
    failed: remaining.length,
    queueLength: remaining.length,
    error: remaining.length ? remaining[remaining.length - 1].lastError || '部分记录同步失败' : null,
  });
  return summary;
}

async function feishuStatus() {
  let settings;
  try {
    settings = await getSettings();
  } catch {
    settings = null;
  }
  const cfg = feishuConfigFromSettings(settings || {});
  const missing = feishuConfigMissing(cfg);
  const local = await chrome.storage.local.get([FEISHU_LAST_KEY, FEISHU_INDEX_KEY, FEISHU_TOKEN_KEY]);
  const queue = await readFeishuQueue();
  const idx = local[FEISHU_INDEX_KEY] && typeof local[FEISHU_INDEX_KEY] === 'object' ? local[FEISHU_INDEX_KEY] : {};
  const cached = await feishuTokenCache.get(cfg).catch(() => null);
  let alarmActive = false;
  try {
    alarmActive = !!(await chrome.alarms.get(FEISHU_ALARM));
  } catch {
    /* ignore */
  }
  return {
    enabled: cfg.enabled,
    configured: missing.length === 0,
    missing,
    apiBase: cfg.apiBase,
    dateMode: cfg.dateMode,
    last: local[FEISHU_LAST_KEY] || null,
    queue: queue.slice(-20).map((j) => ({
      tweetId: j.tweetId,
      title: j.title || '',
      url: j.url || '',
      at: j.at || '',
      attempts: Number(j.attempts) || 0,
      lastError: j.lastError || '',
      lastTriedAt: j.lastTriedAt || '',
    })),
    queueCount: queue.length,
    indexCount: Object.keys(idx).length,
    tokenCached: !!(cached && cached.token),
    alarmActive,
  };
}

// ---------- 保存一条推文：解析 → 生成 Markdown → 写盘 ----------
async function saveTweetFlow(payload, opts = {}) {
  const t0 = performance.now();
  const at = new Date().toISOString();
  let settings;
  try {
    settings = await getSettings();
  } catch {
    settings = undefined;
  }

  let root = null;
  try {
    root = await getHandle('root');
  } catch {
    root = null;
  }
  if (!root) {
    await chrome.storage.session.remove(PENDING_KEY).catch(() => {});
    const out = { ok: false, errorCode: 'NO_ROOT', error: '尚未设置保存目录：请打开扩展设置页，点「选择本地文件夹」选一个目录。' };
    await chrome.storage.local.set({ lastSave: { at, ...out } }).catch(() => {});
    return out;
  }

  let perm = 'prompt';
  try {
    perm = await root.queryPermission({ mode: 'readwrite' });
  } catch {
    perm = 'prompt';
  }
  if (perm !== 'granted') {
    await chrome.storage.session.set({ [PENDING_KEY]: { payload, at } }).catch(() => {});
    await setBadge('!');
    await openAuthWindow();
    const out = {
      ok: false,
      errorCode: 'NEED_AUTH',
      error: '保存目录授权已过期：请在打开的授权窗口中点击「恢复授权并继续保存」（若窗口未弹出，点工具栏的 X Saver 图标），授权后会自动继续保存。',
      needsAuth: true,
    };
    await chrome.storage.local.set({ lastSave: { at, ...out } }).catch(() => {});
    return out;
  }

  let post = null;
  try {
    const parseOpts = { settings: settings || undefined };
    const graphqlPost = payload && payload.graphqlResult ? normalizeGraphqlTweet(payload.graphqlResult, parseOpts) : null;
    const domPost = payload && payload.domFallback ? normalizeDomPayload(payload.domFallback, parseOpts) : null;
    post = mergePostSources({
      graphqlPost,
      domPost,
      articleResult: payload && payload.articleResult ? payload.articleResult : null,
      settings: settings || {},
    });
  } catch {
    post = null;
  }
  if (!post) {
    await chrome.storage.session.remove(PENDING_KEY).catch(() => {});
    const out = { ok: false, errorCode: 'PARSE_FAILED', error: '无法从当前页面解析推文内容（X 接口或页面结构可能已变化），请重试或录制样本。' };
    await chrome.storage.local.set({ lastSave: { at, ...out } }).catch(() => {});
    return out;
  }

  const now = new Date();
  const built = buildSaveJob(post, settings || {}, { now });
  let res;
  try {
    res = await runDiskJob(built.job, 'root');
  } catch (err) {
    res = { ok: false, errorCode: err && err.code ? err.code : 'SW_ERROR', error: String(err && err.message ? err.message : err) };
  }

  // 竞态兜底：写盘时才发现权限失效
  if (res && res.ok === false && res.errorCode === 'NEED_AUTH') {
    await chrome.storage.session.set({ [PENDING_KEY]: { payload, at } }).catch(() => {});
    await setBadge('!');
    await openAuthWindow();
    const out = {
      ok: false,
      errorCode: 'NEED_AUTH',
      error: '保存目录授权已过期：请在打开的授权窗口中点击「恢复授权并继续保存」（若窗口未弹出，点工具栏的 X Saver 图标），授权后会自动继续保存。',
      needsAuth: true,
    };
    await chrome.storage.local.set({ lastSave: { at, ...out } }).catch(() => {});
    return out;
  }

  if (res && res.ok) {
    await chrome.storage.session.remove(PENDING_KEY).catch(() => {});
    await setBadge('');
  }

  const mdWritten = !!(res && res.md);
  let feishu = null;
  if (mdWritten) {
    try {
      feishu = await syncFeishuForPost({
        post,
        meta: {
          title: built.title,
          folderName: built.job.folderName,
          mdName: built.job.mdName,
          savedAt: (built.meta && built.meta.savedAt) || at,
        },
      });
      if (feishu && feishu.skipped) feishu = null;
    } catch (err) {
      feishu = { ok: false, errorCode: 'FEISHU_ERROR', error: `飞书同步异常：${err && err.message ? err.message : err}` };
      await recordFeishuLast({ kind: 'sync', ok: false, error: feishu.error, errorCode: feishu.errorCode }).catch(() => {});
    }
  }

  const warnings = [];
  if (post.articlePreviewOnly) {
    warnings.push('仅获取到文章摘要（正文没有在这页展开）：请在 X 上打开文章全文后再保存一次。');
  }
  const out = {
    // 部分附件失败但 Markdown 已写入：仍视为「部分成功」（ok=true + partial=true），避免页面/弹窗误报「保存失败」
    ok: !!(res && (res.ok || res.md)),
    partial: !!(res && res.partial),
    mdWritten,
    errorCode: res && res.errorCode ? res.errorCode : null,
    error: res && res.error ? res.error : null,
    warnings,
    errors: (res && res.errors) || [],
    folderName: built.job.folderName,
    mdName: built.job.mdName,
    attachDirName: built.job.attachDirName,
    attachments: (res && res.attachments) || [],
    skipped: (res && res.skipped) || [],
    ms: res && res.ms != null ? res.ms : null,
    orchestrationMs: Math.round(performance.now() - t0),
    title: built.title,
    source: post.source,
    feishu: feishu || null,
  };
  await chrome.storage.local
    .set({
      lastSave: {
        at,
        ...out,
        postMeta: {
          id: post.id,
          url: post.url,
          handle: post.handle,
          author: post.author,
          publishedAt: post.publishedAt || null,
          type: post.type || 'tweet',
          articleId: post.articleId || null,
          articlePreviewOnly: !!post.articlePreviewOnly,
          stats: post.stats,
        },
        markdown: built.markdown,
      },
    })
    .catch(() => {});
  return out;
}

// 启动时如果保存目录权限是 prompt，直接给角标提示，用户点图标即可恢复
async function checkPermissionOnStartup() {
  try {
    const root = await getHandle('root');
    if (!root) return;
    let perm = 'prompt';
    try {
      perm = await root.queryPermission({ mode: 'readwrite' });
    } catch {
      perm = 'prompt';
    }
    await setBadge(perm === 'granted' ? '' : '!');
  } catch {
    /* ignore */
  }
  try {
    const q = await readFeishuQueue();
    await ensureFeishuAlarm(q.length > 0);
  } catch {
    /* ignore */
  }
}

chrome.runtime.onStartup.addListener(checkPermissionOnStartup);
chrome.runtime.onInstalled.addListener(checkPermissionOnStartup);

try {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === FEISHU_ALARM) {
      flushFeishuQueue().catch(() => {});
    }
  });
} catch {
  /* ignore */
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return; // 不拦截发给 offscreen 的消息

  // 内容脚本自诊断上报：popup 读取 contentDiag 展示“脚本是否在 X 页面运行 / 注入情况”
  if (msg.type === 'CONTENT_DIAG') {
    const tab = sender && sender.tab ? sender.tab : null;
    chrome.storage.local
      .set({
        contentDiag: {
          ...(msg.diag || {}),
          tabId: tab ? tab.id : null,
          tabUrl: (tab && tab.url) || (msg.diag && msg.diag.url) || '',
          receivedAt: Date.now(),
        },
      })
      .catch(() => {});
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'SAVE_JOB') {
    (async () => {
      const t0 = performance.now();
      await ensureOffscreen();
      const res = await sendToOffscreenWithRetry({
        target: 'offscreen',
        type: 'RUN_JOB',
        job: msg.job,
        rootKey: msg.rootKey || 'root',
      });
      return {
        ...res,
        orchestrationMs: Math.round(performance.now() - t0),
        offscreenAlive: await hasOffscreen(),
      };
    })()
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          errorCode: err && err.code ? err.code : 'SW_ERROR',
          error: String(err && err.message ? err.message : err),
        })
      );
    return true;
  }

  if (msg.type === 'SAVE_TWEET') {
    saveTweetFlow(msg.payload, { retry: false })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, errorCode: 'SW_ERROR', error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (msg.type === 'RETRY_PENDING') {
    (async () => {
      const stored = await chrome.storage.session.get(PENDING_KEY);
      const pending = stored && stored[PENDING_KEY];
      if (!pending || !pending.payload) {
        return { ok: false, errorCode: 'NO_PENDING', error: '没有待继续的保存' };
      }
      return saveTweetFlow(pending.payload, { retry: true });
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, errorCode: 'SW_ERROR', error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (msg.type === 'OPEN_AUTH_WINDOW') {
    openAuthWindow()
      .then((ok) => sendResponse({ ok: !!ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'FEISHU_TEST') {
    (async () => {
      const settings = await getSettings();
      const merged = msg.settings ? { ...settings, ...msg.settings } : settings;
      const cfg = feishuConfigFromSettings(merged);
      const res = await testFeishuConnection({ cfg, tokenCache: feishuTokenCache });
      return res;
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, stage: 'error', error: String(err && err.message ? err.message : err), retryable: false }));
    return true;
  }

  if (msg.type === 'FEISHU_FLUSH') {
    flushFeishuQueue()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, errorCode: 'SW_ERROR', error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (msg.type === 'FEISHU_STATUS') {
    feishuStatus()
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (msg.type === 'PING') {
    sendResponse({ ok: true, pong: true, at: Date.now() });
  }
});
