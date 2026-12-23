// 飞书多维表格同步：字段映射 + 凭证 + 去重写入（按推文 ID 更新/新增）。
// 纯逻辑、可注入 fetch，便于 Node 单测与 Service Worker 复用。
import { DEFAULT_SETTINGS } from './settings.js';
import { cleanHandle } from './templates.js';

export const FEISHU_DEFAULT_API_BASE = 'https://open.feishu.cn';
export const FEISHU_FIELD_KEYS = Object.keys(DEFAULT_SETTINGS.feishuFieldMap);

const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991664, 99991665, 99991668]);
const RECORD_NOT_FOUND_CODES = new Set([1254043, 1254044]);
// 91403 FORBIDDEN：tenant_access_token 对应的应用没有该云文档的权限
export const FEISHU_FORBIDDEN_CODE = 91403;
export const FEISHU_FORBIDDEN_HINT =
  '应用无此多维表格的编辑权限：请打开该多维表格，点右上角「…」→「更多」→「添加文档应用」，搜索你的应用并设为「可编辑」（若表格开了高级权限则需选「可管理」）；同时确认应用已开通 bitable:app 权限并已发布版本';

export function isFeishuForbidden(r) {
  if (!r) return false;
  return Number(r.code) === FEISHU_FORBIDDEN_CODE || r.httpStatus === 403;
}

// 配置项 → 是否齐全（缺哪几项）
export function feishuConfigFromSettings(settings = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const rawBase = String(s.feishuApiBase || FEISHU_DEFAULT_API_BASE).trim().replace(/\/+$/, '');
  const retriesNum = Number(s.feishuRetries);
  return {
    enabled: s.feishuEnabled === true,
    appId: String(s.feishuAppId || '').trim(),
    appSecret: String(s.feishuAppSecret || '').trim(),
    appToken: String(s.feishuAppToken || '').trim(),
    tableId: String(s.feishuTableId || '').trim(),
    apiBase: rawBase || FEISHU_DEFAULT_API_BASE,
    retries: Number.isFinite(retriesNum) ? Math.max(0, Math.min(5, Math.trunc(retriesNum))) : 3,
    dateMode: s.feishuDateMode === 'timestamp' ? 'timestamp' : 'text',
    fieldMap: { ...DEFAULT_SETTINGS.feishuFieldMap, ...(s.feishuFieldMap && typeof s.feishuFieldMap === 'object' ? s.feishuFieldMap : {}) },
  };
}

export function feishuConfigMissing(cfg) {
  const missing = [];
  if (!cfg || !cfg.appId) missing.push('App ID');
  if (!cfg || !cfg.appSecret) missing.push('App Secret');
  if (!cfg || !cfg.appToken) missing.push('多维表格 app_token');
  if (!cfg || !cfg.tableId) missing.push('数据表 table_id');
  return missing;
}

export function feishuTokenCacheKey(cfg) {
  return `${cfg.apiBase}|${cfg.appId}`;
}

function toTimestamp(value) {
  const t = Date.parse(String(value || ''));
  return Number.isFinite(t) ? t : null;
}

// Post + 保存结果 → 多维表格 fields（按 fieldMap 的中文字段名做 key）
export function buildFeishuFields({ post, meta, settings }) {
  const cfg = feishuConfigFromSettings(settings);
  const p = post || {};
  const m = meta || {};
  const stats = p.stats || {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

  const logical = {
    title: m.title || '',
    author: p.author || '',
    handle: p.handle ? `@${cleanHandle(p.handle)}` : '',
    url: p.url || '',
    publishedAt: p.publishedAt || '',
    savedAt: m.savedAt || '',
    likes: num(stats.likes),
    retweets: num(stats.retweets),
    replies: num(stats.replies),
    bookmarks: num(stats.bookmarks),
    views: num(stats.views),
    type: p.type === 'article' ? 'article' : 'tweet',
    tweetId: p.id != null ? String(p.id) : '',
    localPath: m.folderName && m.mdName ? `${m.folderName}/${m.mdName}` : '',
  };

  const fields = {};
  for (const key of FEISHU_FIELD_KEYS) {
    const target = String(cfg.fieldMap[key] || '').trim();
    if (!target) continue;
    let value = logical[key];
    if (key === 'publishedAt' || key === 'savedAt') {
      if (!value) continue;
      if (cfg.dateMode === 'timestamp') {
        const ms = toTimestamp(value);
        if (ms !== null) value = ms;
      }
    } else if (typeof value === 'string' && value === '') {
      continue; // 不写空文本列
    }
    fields[target] = value;
  }
  return fields;
}

// 从飞书响应判断是否可重试（网络/限流/5xx/凭证过期）
export function classifyFeishuFailure({ httpStatus, code, msg, networkError }) {
  if (networkError) return true;
  if (httpStatus && (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500)) return true;
  if (code && (TOKEN_INVALID_CODES.has(Number(code)) || RECORD_NOT_FOUND_CODES.has(Number(code)))) return false;
  if (/rate|qps|too many|limit|timeout|timed out|busy|try again|internal|system/i.test(String(msg || ''))) return true;
  return false;
}

function isTokenFailure(r) {
  if (!r) return false;
  if (r.httpStatus === 401) return true;
  return r.code != null && TOKEN_INVALID_CODES.has(Number(r.code));
}

export function isRecordNotFound(r) {
  if (!r) return false;
  if (r.code != null && RECORD_NOT_FOUND_CODES.has(Number(r.code))) return true;
  return /record.?id.?not.?found|record not found|记录不存在/i.test(String(r.msg || r.error || ''));
}

async function feishuHttp({ apiBase, path, method = 'GET', token, body, fetchImpl = fetch, timeoutMs = 15000 }) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  let resp;
  let text = '';
  try {
    resp = await fetchImpl(`${apiBase}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl ? ctrl.signal : undefined,
    });
    text = await resp.text();
  } catch (err) {
    return {
      ok: false,
      networkError: String(err && err.message ? err.message : err),
      msg: `网络请求失败：${err && err.message ? err.message : err}`,
      retryable: true,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const code = json && json.code !== undefined && json.code !== null ? Number(json.code) : null;
  const msg = (json && (json.msg || json.message)) || (text ? String(text).slice(0, 200) : '') || `HTTP ${resp.status}`;
  if (resp.ok && (code === null || code === 0)) {
    return { ok: true, data: json && json.data !== undefined ? json.data : json || {}, json };
  }
  return {
    ok: false,
    httpStatus: resp.ok ? undefined : resp.status,
    code: resp.ok ? code : code || null,
    msg,
    retryable: classifyFeishuFailure({ httpStatus: resp.status, code, msg }),
  };
}

// 获取 tenant_access_token（自建应用）
export async function requestTenantToken({ cfg, fetchImpl = fetch }) {
  const r = await feishuHttp({
    apiBase: cfg.apiBase,
    path: '/open-apis/auth/v3/tenant_access_token/internal',
    method: 'POST',
    body: { app_id: cfg.appId, app_secret: cfg.appSecret },
    fetchImpl,
  });
  if (!r.ok) {
    const retryable = r.retryable !== undefined ? r.retryable : classifyFeishuFailure(r);
    return { ok: false, error: r.msg || '获取 tenant_access_token 失败', code: r.code ?? null, httpStatus: r.httpStatus ?? null, retryable };
  }
  const d = r.json || {};
  if (!d.tenant_access_token) {
    return { ok: false, error: d.msg || '飞书未返回 tenant_access_token', code: d.code ?? null, retryable: false };
  }
  const expire = Math.max(60, Number(d.expire) || 7200);
  return { ok: true, token: d.tenant_access_token, expireAt: Date.now() + expire * 1000 };
}

function bitableBase(cfg) {
  return `/open-apis/bitable/v1/apps/${encodeURIComponent(cfg.appToken)}/tables/${encodeURIComponent(cfg.tableId)}`;
}

async function feishuListFields({ cfg, token, fetchImpl }) {
  const names = [];
  const fieldTypes = {};
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const q = `?page_size=100${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
    const r = await feishuHttp({ apiBase: cfg.apiBase, path: `${bitableBase(cfg)}/fields${q}`, method: 'GET', token, fetchImpl });
    if (!r.ok) return r;
    const d = r.data || {};
    for (const it of Array.isArray(d.items) ? d.items : []) {
      if (it && it.field_name) {
        const name = String(it.field_name);
        names.push(name);
        if (it.type !== undefined && it.type !== null && Number.isFinite(Number(it.type))) fieldTypes[name] = Number(it.type);
      }
    }
    if (!d.has_more || !d.page_token) break;
    pageToken = d.page_token;
  }
  return { ok: true, data: { fields: names, fieldTypes } };
}

// 多维表格字段类型（飞书开放平台 type 值）→ 可读名称
export const FEISHU_FIELD_TYPE_NAMES = {
  1: '文本',
  2: '数字',
  3: '单选',
  4: '多选',
  5: '日期',
  6: '复选框',
  7: '人员',
  8: '电话',
  9: '超链接',
  10: '附件',
  11: '关联',
  12: '公式',
  13: '双向关联',
  14: '地理位置',
  15: '查找引用',
  16: '流程',
  17: '评分',
  18: '按钮',
  19: '自动编号',
  20: '创建时间',
  21: '最后更新时间',
  22: '创建人',
  23: '修改人',
};

export function feishuFieldTypeName(type) {
  return FEISHU_FIELD_TYPE_NAMES[Number(type)] || `类型${type}`;
}

async function feishuSearchRecord({ cfg, token, tweetId, fieldName, fetchImpl }) {
  const r = await feishuHttp({
    apiBase: cfg.apiBase,
    path: `${bitableBase(cfg)}/records/search?page_size=1`,
    method: 'POST',
    token,
    body: {
      automatic_fields: false,
      filter: {
        conjunction: 'and',
        conditions: [{ field_name: fieldName, operator: 'is', value: [String(tweetId)] }],
      },
    },
    fetchImpl,
  });
  if (!r.ok) return r;
  const items = (r.data && Array.isArray(r.data.items) && r.data.items) || [];
  const hit = items[0];
  return { ok: true, data: { recordId: hit && hit.record_id ? String(hit.record_id) : null } };
}

async function feishuCreateRecord({ cfg, token, fields, fetchImpl }) {
  const r = await feishuHttp({
    apiBase: cfg.apiBase,
    path: `${bitableBase(cfg)}/records`,
    method: 'POST',
    token,
    body: { fields },
    fetchImpl,
  });
  if (!r.ok) return r;
  const rec = r.data && r.data.record ? r.data.record : r.data || {};
  return { ok: true, data: { recordId: rec.record_id ? String(rec.record_id) : null } };
}

async function feishuUpdateRecord({ cfg, token, recordId, fields, fetchImpl, tweetId, fieldName }) {
  const r = await feishuHttp({
    apiBase: cfg.apiBase,
    path: `${bitableBase(cfg)}/records/${encodeURIComponent(recordId)}`,
    method: 'PUT',
    token,
    body: { fields },
    fetchImpl,
  });
  if (!r.ok) return r;
  return { ok: true, data: { recordId: String(recordId) } };
}

// 高层：按推文 ID 去重 → 命中则更新，否则新增。tokenCache 由调用方提供（可为 null，则每次重新取 token）。
export async function syncRecordToFeishu({ cfg, fields, tweetId, fetchImpl = fetch, tokenCache = null }) {
  const idField = String(cfg.fieldMap.tweetId || '').trim() || '推文ID';
  let token = null;

  const ensureToken = async (force) => {
    // 同一次同步内已取到 token 就直接复用，避免每个接口调用都重新取
    if (!force && token) return null;
    if (!force && tokenCache && typeof tokenCache.get === 'function') {
      try {
        const cached = await tokenCache.get(cfg);
        if (cached && cached.token && cached.expireAt > Date.now() + 60000) {
          token = cached.token;
          return null;
        }
      } catch {
        /* ignore */
      }
    }
    const t = await requestTenantToken({ cfg, fetchImpl });
    if (!t.ok) return t;
    token = t.token;
    if (tokenCache && typeof tokenCache.set === 'function') {
      try {
        await tokenCache.set(cfg, { token: t.token, expireAt: t.expireAt });
      } catch {
        /* ignore */
      }
    }
    return null;
  };

  const fail = (stage, r, extra = {}) => ({
    ok: false,
    stage,
    error: r.networkError || r.msg || r.error || '飞书接口调用失败',
    code: r.code != null ? r.code : null,
    httpStatus: r.httpStatus != null ? r.httpStatus : null,
    retryable: r.retryable !== undefined ? !!r.retryable : classifyFeishuFailure(r),
    ...extra,
  });

  const call = async (stage, fn) => {
    const e0 = await ensureToken(false);
    if (e0) return { ok: false, stage: 'token', error: e0.error, code: e0.code ?? null, httpStatus: e0.httpStatus ?? null, retryable: !!e0.retryable };
    let r = await fn(token);
    if (!r.ok && isTokenFailure(r)) {
      const e1 = await ensureToken(true);
      if (e1) return { ok: false, stage: 'token', error: e1.error, code: e1.code ?? null, httpStatus: e1.httpStatus ?? null, retryable: !!e1.retryable };
      r = await fn(token);
    }
    return r;
  };

  // 1) 查重（按推文 ID 字段）
  const fieldHint = (r, text) => {
    if (isFeishuForbidden(r)) return { hint: FEISHU_FORBIDDEN_HINT };
    return !r.retryable && r.code != null ? { hint: text } : {};
  };
  const found = await call('search', (t) => feishuSearchRecord({ cfg, token: t, tweetId, fieldName: idField, fetchImpl }));
  if (!found.ok) return fail('search', found, fieldHint(found, `按「${idField}」字段查询记录失败，请确认该字段存在且类型为文本`));
  const existingId = found.data && found.data.recordId;

  if (existingId) {
    const upd = await call('update', (t) => feishuUpdateRecord({ cfg, token: t, recordId: existingId, fields, fetchImpl }));
    if (upd.ok) return { ok: true, action: 'updated', recordId: existingId, fields };
    if (!isRecordNotFound(upd)) {
      return fail('update', upd, { recordId: existingId, ...fieldHint(upd, '更新已有记录失败，请确认字段类型与字段名（含互动数数字列）') });
    }
    // 记录已被删除：继续走新增
  }

  const created = await call('create', (t) => feishuCreateRecord({ cfg, token: t, fields, fetchImpl }));
  if (!created.ok) {
    return fail('create', created, fieldHint(created, '新增记录失败，请确认表字段与字段类型（文本列 / 数字列 / 日期列）'));
  }
  return { ok: true, action: 'created', recordId: created.data && created.data.recordId, fields };
}

// 测试连接：校验凭证 + 表可读 + 映射字段是否齐全（不写入数据）
export async function testFeishuConnection({ cfg, fetchImpl = fetch, tokenCache = null }) {
  const missingConfig = feishuConfigMissing(cfg);
  if (!cfg || !cfg.enabled) {
    // 未开启也允许测试配置，只要字段齐全
  }
  if (missingConfig.length) {
    return { ok: false, stage: 'config', missingConfig, error: `配置不完整：缺少 ${missingConfig.join('、')}`, retryable: false };
  }
  let token = null;
  let t = await requestTenantToken({ cfg, fetchImpl });
  if (!t.ok) return { ok: false, stage: 'token', error: t.error, code: t.code ?? null, httpStatus: t.httpStatus ?? null, retryable: !!t.retryable };
  token = t.token;
  if (tokenCache && typeof tokenCache.set === 'function') {
    try {
      await tokenCache.set(cfg, { token: t.token, expireAt: t.expireAt });
    } catch {
      /* ignore */
    }
  }

  let fieldsRes = await feishuListFields({ cfg, token, fetchImpl });
  if (!fieldsRes.ok && isTokenFailure(fieldsRes)) {
    t = await requestTenantToken({ cfg, fetchImpl });
    if (!t.ok) return { ok: false, stage: 'token', error: t.error, code: t.code ?? null, httpStatus: t.httpStatus ?? null, retryable: !!t.retryable };
    token = t.token;
    fieldsRes = await feishuListFields({ cfg, token, fetchImpl });
  }
  if (!fieldsRes.ok) {
    return {
      ok: false,
      stage: 'fields',
      tokenOk: true,
      error: fieldsRes.networkError || fieldsRes.msg || '读取数据表字段失败',
      code: fieldsRes.code ?? null,
      httpStatus: fieldsRes.httpStatus ?? null,
      retryable: fieldsRes.retryable !== undefined ? !!fieldsRes.retryable : classifyFeishuFailure(fieldsRes),
      hint: isFeishuForbidden(fieldsRes)
        ? FEISHU_FORBIDDEN_HINT
        : '请确认 App 已开通 bitable:app 权限、已被添加为多维表格协作者，且 app_token / table_id 正确',
    };
  }
  const fields = fieldsRes.data.fields || [];
  const fieldSet = new Set(fields);
  const mapped = [];
  for (const key of FEISHU_FIELD_KEYS) {
    const name = String(cfg.fieldMap[key] || '').trim();
    if (name && !mapped.includes(name)) mapped.push(name);
  }
  const missing = mapped.filter((n) => !fieldSet.has(n));
  if (!mapped.length) {
    return { ok: false, stage: 'fieldmap', tokenOk: true, fields, missing: [], error: '字段映射为空：至少映射「推文ID」和「链接」等列', retryable: false };
  }
  if (missing.length) {
    return {
      ok: false,
      stage: 'fieldmap',
      tokenOk: true,
      fields,
      mapped,
      missing,
      error: `数据表缺少列：${missing.join('、')}`,
      hint: '请在多维表格里新建这些列（或把字段映射改成表里已有的列名）后重试',
      retryable: false,
    };
  }
  // 字段类型提示：连接能通过但类型不匹配时，写入可能失败（只提示、不算测试失败）
  const fieldTypes = fieldsRes.data.fieldTypes || {};
  const warnings = [];
  const numericKeys = ['likes', 'retweets', 'replies', 'bookmarks', 'views'];
  for (const key of numericKeys) {
    const name = String(cfg.fieldMap[key] || '').trim();
    const t = name ? fieldTypes[name] : undefined;
    if (name && t !== undefined && t !== 2) {
      warnings.push(`「${name}」当前是${feishuFieldTypeName(t)}类型，互动数需要「数字」列（否则写入数字可能被拒）`);
    }
  }
  for (const key of ['publishedAt', 'savedAt']) {
    const name = String(cfg.fieldMap[key] || '').trim();
    const t = name ? fieldTypes[name] : undefined;
    if (!name || t === undefined) continue;
    if (cfg.dateMode === 'text' && t !== 1) {
      warnings.push(`「${name}」当前是${feishuFieldTypeName(t)}类型，而写入格式是 ISO 文本；请把该列建成文本列，或在设置页把时间格式切到「毫秒时间戳」`);
    }
    if (cfg.dateMode === 'timestamp' && t !== 5) {
      warnings.push(`「${name}」当前是${feishuFieldTypeName(t)}类型，而写入格式是毫秒时间戳；请把该列建成日期列，或把时间格式切回「ISO 文本」`);
    }
  }
  const uniqWarnings = [...new Set(warnings)];
  return { ok: true, stage: 'done', tokenOk: true, fields, fieldTypes, mapped, missing: [], warnings: uniqWarnings };
}
