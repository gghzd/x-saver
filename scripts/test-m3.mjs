// M3 单元测试：飞书多维表格字段映射、凭证、去重创建/更新、错误分类与连接测试（全部用假 fetch，不访问网络）。
import assert from 'node:assert/strict';
import {
  FEISHU_FIELD_KEYS,
  feishuConfigFromSettings,
  feishuConfigMissing,
  feishuTokenCacheKey,
  buildFeishuFields,
  classifyFeishuFailure,
  requestTenantToken,
  syncRecordToFeishu,
  testFeishuConnection,
} from '../extension/shared/feishu.js';
import { DEFAULT_SETTINGS } from '../extension/shared/settings.js';

const checks = [];
function check(name, cond, detail) {
  checks.push({ name, pass: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` — ${JSON.stringify(detail)}`}`);
}

const samplePost = {
  id: '2134990052291920087',
  url: 'https://x.com/AIFinderLab/status/2134990052291920087',
  handle: '@AIFinderLab',
  author: 'AI 折腾哥',
  publishedAt: '2026-12-21T12:31:00.000Z',
  type: 'tweet',
  stats: { likes: 1237, retweets: 255, replies: 61, bookmarks: 1488, views: 81000 },
};
const sampleMeta = {
  title: '想做 AI 一人公司的兄弟，今晚一定要试试！',
  folderName: '2026-12-23_AIFinderLab_2134990052291920087',
  mdName: '2026-12-23_AIFinderLab_2134990052291920087.md',
  savedAt: '2026-12-23T04:00:00.000Z',
};
const baseSettings = {
  ...DEFAULT_SETTINGS,
  feishuEnabled: true,
  feishuAppId: 'cli_test_app',
  feishuAppSecret: 'test_secret',
  feishuAppToken: 'bascn_test_app',
  feishuTableId: 'tbl_test_table',
  feishuApiBase: 'https://open.feishu.cn',
};

// ---------- 1. 配置解析与缺失判断 ----------
{
  const cfg = feishuConfigFromSettings(baseSettings);
  check('配置解析：启用状态 / appId / appSecret / appToken / tableId / apiBase',
    cfg.enabled === true && cfg.appId === 'cli_test_app' && cfg.appSecret === 'test_secret' && cfg.appToken === 'bascn_test_app' && cfg.tableId === 'tbl_test_table' && cfg.apiBase === 'https://open.feishu.cn',
    cfg);
  check('配置解析：apiBase 末尾斜杠被去掉、retries 限幅 0–5、dateMode 默认 text',
    (() => {
      const c = feishuConfigFromSettings({ ...baseSettings, feishuApiBase: 'https://proxy.example.com///', feishuRetries: 99, feishuDateMode: 'weird' });
      return c.apiBase === 'https://proxy.example.com' && c.retries === 5 && c.dateMode === 'text';
    })(),
    feishuConfigFromSettings({ ...baseSettings, feishuApiBase: 'https://proxy.example.com///', feishuRetries: 99 }));
  const cfg0 = feishuConfigFromSettings({ ...baseSettings, feishuRetries: 0 });
  check('配置解析：retries=0 保留为 0（不被默认值覆盖）', cfg0.retries === 0, cfg0.retries);
  check('缺失判断：缺 appId / tableId 时列出中文项',
    JSON.stringify(feishuConfigMissing(feishuConfigFromSettings({ ...baseSettings, feishuAppId: '', feishuTableId: ' ' }))) === JSON.stringify(['App ID', '数据表 table_id']),
    feishuConfigMissing(feishuConfigFromSettings({ ...baseSettings, feishuAppId: '', feishuTableId: ' ' })));
  check('缺失判断：齐全时为空数组', feishuConfigMissing(cfg).length === 0, feishuConfigMissing(cfg));
  check('token 缓存 key 由 apiBase + appId 组成', feishuTokenCacheKey(cfg) === 'https://open.feishu.cn|cli_test_app', feishuTokenCacheKey(cfg));
}

// ---------- 2. 字段映射 ----------
{
  const fields = buildFeishuFields({ post: samplePost, meta: sampleMeta, settings: baseSettings });
  check('字段映射：默认 14 列全部写入，handle 归一化为 @AIFinderLab',
    fields['标题'] === sampleMeta.title && fields['作者'] === 'AI 折腾哥' && fields['账号'] === '@AIFinderLab' && fields['链接'] === samplePost.url && fields['推文ID'] === samplePost.id && fields['类型'] === 'tweet' && fields['本地路径'] === `${sampleMeta.folderName}/${sampleMeta.mdName}`,
    fields);
  check('字段映射：互动数为数字类型（不是字符串）',
    fields['点赞'] === 1237 && fields['转发'] === 255 && fields['回复'] === 61 && fields['收藏'] === 1488 && fields['浏览'] === 81000 &&
      [fields['点赞'], fields['转发'], fields['回复'], fields['收藏'], fields['浏览']].every((v) => typeof v === 'number'),
    fields);
  check('字段映射：发布时间/保存时间默认 ISO 文本',
    fields['发布时间'] === samplePost.publishedAt && fields['保存时间'] === sampleMeta.savedAt,
    { published: fields['发布时间'], saved: fields['保存时间'] });
  check('字段映射：映射键共 14 个（与设置默认值一致）', FEISHU_FIELD_KEYS.length === 14, FEISHU_FIELD_KEYS);

  const tsFields = buildFeishuFields({ post: samplePost, meta: sampleMeta, settings: { ...baseSettings, feishuDateMode: 'timestamp' } });
  check('字段映射：timestamp 模式写入毫秒时间戳数字',
    tsFields['发布时间'] === Date.parse(samplePost.publishedAt) && tsFields['保存时间'] === Date.parse(sampleMeta.savedAt) &&
      typeof tsFields['发布时间'] === 'number' && typeof tsFields['保存时间'] === 'number',
    { published: tsFields['发布时间'], saved: tsFields['保存时间'] });

  const noPublished = buildFeishuFields({ post: { ...samplePost, publishedAt: null, author: '', stats: {} }, meta: sampleMeta, settings: baseSettings });
  check('字段映射：空发布时间/空作者跳过不写，互动数缺省写 0',
    !('发布时间' in noPublished) && !('作者' in noPublished) && noPublished['点赞'] === 0 && noPublished['转发'] === 0 && noPublished['账号'] === '@AIFinderLab',
    noPublished);

  const custom = buildFeishuFields({
    post: samplePost,
    meta: sampleMeta,
    settings: { ...baseSettings, feishuFieldMap: { ...DEFAULT_SETTINGS.feishuFieldMap, title: 'Title', url: 'URL', likes: 'Likes', localPath: '' } },
  });
  check('字段映射：自定义列名生效 + 留空的列不写',
    custom['Title'] === sampleMeta.title && custom['URL'] === samplePost.url && custom['Likes'] === 1237 && !('本地路径' in custom) && custom['作者'] === 'AI 折腾哥',
    custom);

  const clearAll = buildFeishuFields({
    post: samplePost,
    meta: sampleMeta,
    settings: { ...baseSettings, feishuFieldMap: Object.fromEntries(FEISHU_FIELD_KEYS.map((k) => [k, ''])) },
  });
  check('字段映射：全部留空时 fields 为空对象', Object.keys(clearAll).length === 0, clearAll);

  const article = buildFeishuFields({ post: { ...samplePost, type: 'article' }, meta: sampleMeta, settings: baseSettings });
  check('字段映射：type=article 写 article', article['类型'] === 'article', article['类型']);
}

// ---------- 3. 错误分类 ----------
{
  check('错误分类：网络错误可重试', classifyFeishuFailure({ networkError: 'Failed to fetch' }) === true);
  check('错误分类：HTTP 502 / 429 可重试', classifyFeishuFailure({ httpStatus: 502 }) === true && classifyFeishuFailure({ httpStatus: 429 }) === true);
  check('错误分类：业务字段错误（1254045）不可重试', classifyFeishuFailure({ httpStatus: 200, code: 1254045, msg: 'FieldNameNotFound' }) === false);
  check('错误分类：凭证/应用配置错误（10003）不可重试', classifyFeishuFailure({ httpStatus: 200, code: 10003, msg: 'invalid app credentials' }) === false);
  check('错误分类：限流/超时文案可重试', classifyFeishuFailure({ httpStatus: 200, code: 1254290, msg: 'QPS limit exceeded' }) === true);
}

// ---------- 4. 假飞书服务（内存） ----------
function makeFakeFeishu(opts = {}) {
  const state = {
    tokenRequests: 0,
    tokens: new Set(),
    nextToken: 1,
    fields: opts.fields || ['标题', '作者', '账号', '链接', '发布时间', '保存时间', '点赞', '转发', '回复', '收藏', '浏览', '类型', '推文ID', '本地路径'],
    records: new Map(),
    nextRecord: 1,
    requests: [],
    faults: opts.faults || [],
  };
  const jsonResponse = (status, obj) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj) });

  async function fakeFetch(url, init = {}) {
    const u = new URL(url);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : {};
    const auth = (init.headers && init.headers.Authorization) || '';
    state.requests.push({ method, path: u.pathname, body, auth });

    // 故障注入
    const fi = state.faults.findIndex(
      (f) =>
        (f.method === '*' || f.method === method) &&
        (!f.pathIncludes || u.pathname.includes(f.pathIncludes)) &&
        (!f.pathEndsWith || u.pathname.endsWith(f.pathEndsWith)) &&
        f.times > 0
    );
    if (fi >= 0) {
      const f = state.faults[fi];
      f.times -= 1;
      if (f.networkError) throw new Error(f.networkError);
      return jsonResponse(f.status || 200, f.code != null ? { code: f.code, msg: f.msg || 'injected' } : { code: 0, msg: f.msg || 'injected' });
    }

    if (u.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      state.tokenRequests += 1;
      if (body.app_id !== 'cli_test_app' || body.app_secret !== 'test_secret') {
        return jsonResponse(200, { code: 10003, msg: 'invalid app credentials' });
      }
      const token = `t-fake-${state.nextToken++}`;
      state.tokens.add(token);
      return jsonResponse(200, { code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 });
    }

    const m = u.pathname.match(/^\/open-apis\/bitable\/v1\/apps\/([^/]+)\/tables\/([^/]+)(\/.*)?$/);
    if (!m) return jsonResponse(404, { code: 404, msg: 'not found' });
    if (decodeURIComponent(m[1]) !== 'bascn_test_app' || decodeURIComponent(m[2]) !== 'tbl_test_table') {
      return jsonResponse(200, { code: 1254002, msg: 'app or table not found' });
    }
    const token = auth.replace(/^Bearer\s+/i, '');
    if (!state.tokens.has(token)) return jsonResponse(200, { code: 99991663, msg: 'Invalid access token' });
    const rest = m[3] || '';

    if (rest === '/fields') {
      const numSet = new Set(['点赞', '转发', '回复', '收藏', '浏览']);
      return jsonResponse(200, {
        code: 0,
        data: {
          has_more: false,
          items: state.fields.map((n, i) => ({
            field_id: `f${i}`,
            field_name: n,
            type: opts.fieldTypes && opts.fieldTypes[n] != null ? opts.fieldTypes[n] : numSet.has(n) ? 2 : 1,
          })),
        },
      });
    }
    if (rest === '/records/search') {
      const c = (body.filter && body.filter.conditions && body.filter.conditions[0]) || {};
      const want = c.value ? String(c.value[0]) : '';
      const items = [...state.records.values()].filter((r) => String(r.fields[c.field_name]) === want);
      return jsonResponse(200, { code: 0, data: { has_more: false, items } });
    }
    if (rest === '/records' && method === 'POST') {
      // 只校验“未知字段”和数值类型（模拟飞书常见的 FieldNameNotFound / InvalidFieldValue）
      for (const k of Object.keys(body.fields)) if (!state.fields.includes(k)) return jsonResponse(200, { code: 1254045, msg: `FieldNameNotFound: ${k}` });
      for (const [k, v] of Object.entries(body.fields)) {
        if (['点赞', '转发', '回复', '收藏', '浏览'].includes(k) && typeof v !== 'number') return jsonResponse(200, { code: 1254041, msg: `InvalidFieldValue: ${k}` });
        if (!['点赞', '转发', '回复', '收藏', '浏览'].includes(k) && typeof v !== 'string') return jsonResponse(200, { code: 1254041, msg: `InvalidFieldValue: ${k}` });
      }
      const id = `rec_fake_${state.nextRecord++}`;
      const rec = { record_id: id, fields: { ...body.fields } };
      state.records.set(id, rec);
      return jsonResponse(200, { code: 0, data: { record: rec } });
    }
    const up = rest.match(/^\/records\/([^/]+)$/);
    if (up) {
      const id = decodeURIComponent(up[1]);
      const rec = state.records.get(id);
      if (!rec) return jsonResponse(200, { code: 1254043, msg: 'RecordIdNotFound' });
      rec.fields = { ...rec.fields, ...body.fields };
      return jsonResponse(200, { code: 0, data: { record: rec } });
    }
    return jsonResponse(404, { code: 404, msg: 'not found' });
  }

  return { state, fakeFetch, jsonResponse };
}

const cfg = feishuConfigFromSettings(baseSettings);
const fields = buildFeishuFields({ post: samplePost, meta: sampleMeta, settings: baseSettings });

// ---------- 5. 凭证 ----------
{
  const { state, fakeFetch, jsonResponse } = makeFakeFeishu();
  const t = await requestTenantToken({ cfg, fetchImpl: fakeFetch });
  check('获取 tenant_access_token：成功返回 token 与过期时间', t.ok && t.token === 't-fake-1' && t.expireAt > Date.now() + 3600 * 1000 && state.tokenRequests === 1, t);

  const wrong = await requestTenantToken({ cfg: { ...cfg, appSecret: 'wrong' }, fetchImpl: fakeFetch });
  check('获取 tenant_access_token：凭证错误返回 code 10003 且不可重试', wrong.ok === false && wrong.code === 10003 && wrong.retryable === false, wrong);

  const net = await requestTenantToken({ cfg, fetchImpl: async () => { throw new Error('offline'); } });
  check('获取 tenant_access_token：网络异常标记 retryable', net.ok === false && net.retryable === true, net);
  void jsonResponse;
}

// ---------- 6. 去重写入：首次新增 / 再次更新 ----------
{
  const { state, fakeFetch } = makeFakeFeishu();
  const tokenCache = { map: new Map(), async get(c) { return this.map.get(c.appId) || null; }, async set(c, v) { this.map.set(c.appId, v); } };

  const r1 = await syncRecordToFeishu({ cfg, fields, tweetId: samplePost.id, fetchImpl: fakeFetch, tokenCache });
  const summary1 = [...state.records.values()][0];
  check('首次同步：token → 查重(空) → 新增，返回 action=created 且字段完整落表',
    r1.ok === true && r1.action === 'created' && /^rec_fake_1$/.test(r1.recordId) &&
      state.records.size === 1 && summary1.fields['标题'] === sampleMeta.title && summary1.fields['推文ID'] === samplePost.id && summary1.fields['点赞'] === 1237,
    { r1, rec: summary1 });
  check('首次同步调用顺序：token → search → create（POST records）',
    state.requests.map((r) => `${r.method} ${r.path.split('/').pop()}`).join(' > ') === 'POST internal > POST search > POST records',
    state.requests.map((r) => `${r.method} ${r.path}`));
  check('token 写入缓存后不再重复请求', state.tokenRequests === 1, state.tokenRequests);

  const r2 = await syncRecordToFeishu({ cfg, fields: { ...fields, 标题: '更新后的标题', 点赞: 2000 }, tweetId: samplePost.id, fetchImpl: fakeFetch, tokenCache });
  check('再次同步：按推文ID查到已有记录 → PUT 更新同一 record_id，不新增重复行',
    r2.ok === true && r2.action === 'updated' && r2.recordId === r1.recordId && state.records.size === 1 && [...state.records.values()][0].fields['标题'] === '更新后的标题' && [...state.records.values()][0].fields['点赞'] === 2000,
    { r2, records: [...state.records.values()] });
  check('再次同步未重新获取 token（缓存命中）', state.tokenRequests === 1, state.tokenRequests);
  check('再次同步调用顺序：search → PUT records/:id',
    state.requests.slice(3).map((r) => `${r.method} ${r.path.split('/').pop()}`).join(' > ') === 'POST search > PUT rec_fake_1',
    state.requests.slice(3).map((r) => `${r.method} ${r.path}`));
}

// ---------- 7. 记录被删除 / token 过期重取 / 瞬时错误 ----------
{
  const { state, fakeFetch } = makeFakeFeishu();
  // 预先让 search 命中一个不存在的 record id（模拟表格里记录刚被删除）
  const realFetch = fakeFetch;
  const fetchDeleted = async (url, init) => {
    if (String(url).includes('/records/search')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { items: [{ record_id: 'rec_gone', fields: {} }] } }) };
    }
    return realFetch(url, init);
  };
  const r = await syncRecordToFeishu({ cfg, fields, tweetId: '999', fetchImpl: fetchDeleted });
  check('目标记录已被删除（PUT 返回 RecordIdNotFound）→ 自动改为新建议记录',
    r.ok === true && r.action === 'created' && state.records.size === 1 && r.recordId !== 'rec_gone',
    { r, records: [...state.records.values()] });
}

{
  const { state, fakeFetch } = makeFakeFeishu();
  // 让第一次 bitable 调用返回 token 失效，验证自动刷新一次 token 并重试
  const fetchExpireOnce = async (url, init) => {
    if (String(url).includes('/records/search') && !fetchExpireOnce.used) {
      fetchExpireOnce.used = true;
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 99991663, msg: 'Invalid access token' }) };
    }
    return fakeFetch(url, init);
  };
  const r = await syncRecordToFeishu({ cfg, fields, tweetId: '888', fetchImpl: fetchExpireOnce });
  check('token 失效（99991663）自动重新获取 token 并重试成功',
    r.ok === true && r.action === 'created' && state.tokenRequests === 2 && state.records.size === 1,
    { r, tokenRequests: state.tokenRequests });
}

{
  const { fakeFetch } = makeFakeFeishu({ faults: [{ method: 'POST', pathEndsWith: '/records', status: 502, times: 1 }] });
  const r = await syncRecordToFeishu({ cfg, fields, tweetId: '777', fetchImpl: fakeFetch });
  check('新增遇到 HTTP 502：返回 ok=false / stage=create / retryable=true', r.ok === false && r.stage === 'create' && r.retryable === true && r.httpStatus === 502, r);
}

{
  const { fakeFetch } = makeFakeFeishu({ fields: ['标题', '作者'] });
  const r = await syncRecordToFeishu({ cfg, fields, tweetId: '666', fetchImpl: fakeFetch });
  check('字段缺失（FieldNameNotFound）：不可重试并带 stage=create + 原始 code', r.ok === false && r.retryable === false && r.stage === 'create' && r.code === 1254045, r);
}

{
  // 模拟真实案例：读写权限不对称（查询返回空、但新增返回 91403 Forbidden）
  const fetchNoPerm = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('/auth/v3/tenant_access_token/internal')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, tenant_access_token: 't-fake', expire: 7200 }) };
    }
    if (s.includes('/records/search')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { has_more: false, items: [] } }) };
    }
    if (init.method === 'POST' && s.endsWith('/records')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 91403, msg: 'Forbidden' }) };
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ code: 404, msg: 'not found' }) };
  };
  const r = await syncRecordToFeishu({ cfg, fields, tweetId: '555', fetchImpl: fetchNoPerm });
  check('无编辑权限（91403 Forbidden）：不可重试、保留原 code、hint 指路「添加文档应用/可编辑」',
    r.ok === false && r.stage === 'create' && r.retryable === false && r.code === 91403 && /添加文档应用/.test(r.hint || '') && /可编辑/.test(r.hint || ''),
    r);
  check('无编辑权限不会误报成字段类型问题', !/字段类型（文本列/.test(r.hint || ''), r.hint);

  const { fakeFetch: fetchFieldsForbidden } = makeFakeFeishu({ faults: [{ method: 'GET', pathEndsWith: '/fields', status: 200, code: 91403, msg: 'Forbidden', times: 1 }] });
  const conn = await testFeishuConnection({ cfg, fetchImpl: fetchFieldsForbidden });
  check('连接测试读字段被拒 91403：stage=fields 且带权限指引 hint',
    conn.ok === false && conn.stage === 'fields' && conn.code === 91403 && /添加文档应用/.test(conn.hint || '') && /可编辑/.test(conn.hint || ''),
    conn);
}

// ---------- 8. 连接测试 ----------
{
  const { fakeFetch } = makeFakeFeishu();
  const ok = await testFeishuConnection({ cfg, fetchImpl: fakeFetch });
  check('连接测试：凭证 + 表可读 + 14 个映射列全部存在 → ok=true',
    ok.ok === true && ok.stage === 'done' && ok.tokenOk === true && ok.missing.length === 0 && ok.mapped.length === 14 && ok.fields.length === 14,
    ok);

  const sav = [];
  const tokenCache = { async set(c, v) { sav.push(v); }, async get() { return null; } };
  await testFeishuConnection({ cfg, fetchImpl: fakeFetch, tokenCache });
  check('连接测试：成功后把 token 写入缓存', sav.length === 1 && /^t-fake-/.test(sav[0].token) && sav[0].expireAt > Date.now(), sav);

  const { fakeFetch: fetchMissing } = makeFakeFeishu({ fields: ['标题', '作者', '推文ID'] });
  const missing = await testFeishuConnection({ cfg, fetchImpl: fetchMissing });
  check('连接测试：缺列时 stage=fieldmap 并列全缺失列',
    missing.ok === false && missing.stage === 'fieldmap' && missing.missing.includes('链接') && missing.missing.includes('点赞') && missing.tokenOk === true,
    missing);

  const { fakeFetch: fetchBadCreds } = makeFakeFeishu();
  const bad = await testFeishuConnection({ cfg: { ...cfg, appSecret: 'wrong' }, fetchImpl: fetchBadCreds });
  check('连接测试：App Secret 错误 stage=token 且不可重试', bad.ok === false && bad.stage === 'token' && bad.code === 10003 && bad.retryable === false, bad);

  const notCfg = await testFeishuConnection({ cfg: feishuConfigFromSettings({}), fetchImpl: fetchBadCreds });
  check('连接测试：未填写配置时直接报缺失项（不发请求）',
    notCfg.ok === false && notCfg.stage === 'config' && notCfg.missingConfig.length === 4,
    notCfg);

  check('连接测试：字段类型全部匹配时无 warnings', Array.isArray(ok.warnings) && ok.warnings.length === 0, ok.warnings);

  const { fakeFetch: fetchBadTypes } = makeFakeFeishu({ fieldTypes: { '点赞': 1, '发布时间': 5 } });
  const typed = await testFeishuConnection({ cfg, fetchImpl: fetchBadTypes });
  check('连接测试：列类型不匹配时仍连接成功但给出 warnings（数字列传成文本 / 日期列配 ISO 文本）',
    typed.ok === true && Array.isArray(typed.warnings) && typed.warnings.some((w) => w.includes('「点赞」') && w.includes('数字')) &&
      typed.warnings.some((w) => w.includes('「发布时间」') && w.includes('日期') && w.includes('毫秒时间戳')),
    typed.warnings);
}

// ---------- 汇总 ----------
const passed = checks.filter((c) => c.pass).length;
console.log(`\nM3 单测：${passed}/${checks.length} 通过`);
if (passed !== checks.length) {
  for (const c of checks.filter((x) => !x.pass)) console.log(`  FAIL ${c.name} → ${JSON.stringify(c.detail)}`);
  process.exit(1);
}
assert.ok(true);
