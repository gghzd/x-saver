// 测试服务：提供图片 / 24MB 伪视频 / 404 路由与命中统计；并提供飞书开放平台 mock（M3 端到端测试用）。
// 用法：node scripts/test-server.mjs [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_DIR = path.resolve(__dirname, '../server/media');
const PORT = Number(process.argv[2] || process.env.PORT || 8787);

const FILES = [
  { name: 'photo.png', file: 'photo1.png', type: 'image/png', route: '/media/photo1.png' },
  { name: 'photo.jpg', file: 'photo2.jpg', type: 'image/jpeg', route: '/media/photo2.jpg' },
  { name: 'clip.mp4', file: 'clip.mp4', type: 'video/mp4', route: '/media/clip.mp4' },
];

// clip.mp4 是 24MB 占位视频（测试流式写盘 / 大小上限），不入库：首次启动时自动生成。
function ensureMediaFiles() {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const clip = path.join(MEDIA_DIR, 'clip.mp4');
  if (!fs.existsSync(clip)) {
    const size = 24 * 1024 * 1024;
    const buf = Buffer.alloc(size, 0);
    buf.write('ftypisom', 4, 'ascii');
    for (let i = 16; i < size; i += 4096) buf[i] = i & 0xff; // 避免全 0 被压缩/去重
    fs.writeFileSync(clip, buf);
    console.log('已生成占位测试视频 server/media/clip.mp4（24MB）');
  }
}
ensureMediaFiles();

const manifestFiles = FILES.map((f) => {
  const abs = path.join(MEDIA_DIR, f.file);
  const buf = fs.readFileSync(abs);
  return {
    name: f.name,
    urlPath: f.route,
    contentType: f.type,
    size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
});

let stats = {};
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

// ---------- 飞书多维表格 mock ----------
const DEFAULT_FEISHU_FIELDS = ['标题', '作者', '账号', '链接', '发布时间', '保存时间', '点赞', '转发', '回复', '收藏', '浏览', '类型', '推文ID', '本地路径'];
const NUMERIC_FIELDS = new Set(['点赞', '转发', '回复', '收藏', '浏览']);

function freshFeishu() {
  return {
    config: { appId: 'cli_test_app', appSecret: 'test_secret', appToken: 'bascn_test_app', tableId: 'tbl_test_table' },
    fields: [...DEFAULT_FEISHU_FIELDS],
    tokenRequests: 0,
    tokens: new Set(),
    nextToken: 1,
    records: new Map(),
    nextRecord: 1,
    faults: [],
    log: [],
  };
}
let feishu = freshFeishu();

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({ _raw: text });
      }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, obj, cors) {
  res.writeHead(status, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function feishuLog(entry) {
  feishu.log.push({ at: new Date().toISOString(), ...entry });
  if (feishu.log.length > 300) feishu.log.splice(0, feishu.log.length - 300);
}

function validateFields(fields) {
  if (!fields || typeof fields !== 'object') return { code: 1254041, msg: 'InvalidFieldValue: fields is empty' };
  for (const [name, value] of Object.entries(fields)) {
    if (!feishu.fields.includes(name)) return { code: 1254045, msg: `FieldNameNotFound: ${name}` };
    if (NUMERIC_FIELDS.has(name) && typeof value !== 'number') {
      return { code: 1254041, msg: `InvalidFieldValue: ${name} 应为数字` };
    }
    if (!NUMERIC_FIELDS.has(name) && typeof value !== 'string') {
      return { code: 1254041, msg: `InvalidFieldValue: ${name} 应为文本` };
    }
  }
  return null;
}

async function handleFeishu(req, res, apiPath, cors) {
  const method = req.method || 'GET';
  const body = method === 'GET' ? {} : await readBody(req);

  // 测试控制接口
  if (apiPath === '/__reset' && method === 'POST') {
    feishu = freshFeishu();
    if (body.fields) feishu.fields = body.fields.slice();
    if (body.config) feishu.config = { ...feishu.config, ...body.config };
    sendJson(res, 200, { ok: true, state: feishuState() }, cors);
    return;
  }
  if (apiPath === '/__state' && method === 'GET') {
    sendJson(res, 200, { ok: true, ...feishuState() }, cors);
    return;
  }
  if (apiPath === '/__fault' && method === 'POST') {
    feishu.faults.push({
      method: body.method || '*',
      pathIncludes: body.pathIncludes || '',
      pathEndsWith: body.pathEndsWith || '',
      status: body.status || 200,
      code: body.code == null ? null : Number(body.code),
      msg: body.msg || 'injected failure',
      times: body.times == null ? 1 : Number(body.times),
    });
    sendJson(res, 200, { ok: true, faults: feishu.faults.length }, cors);
    return;
  }

  // 故障注入
  const fi = feishu.faults.findIndex(
    (f) =>
      (f.method === '*' || f.method === method) &&
      (!f.pathIncludes || apiPath.includes(f.pathIncludes)) &&
      (!f.pathEndsWith || apiPath.endsWith(f.pathEndsWith)) &&
      f.times > 0
  );
  if (fi >= 0) {
    const f = feishu.faults[fi];
    f.times -= 1;
    if (f.times <= 0) feishu.faults.splice(fi, 1);
    const payload = f.code != null ? { code: f.code, msg: f.msg } : { code: 0, msg: f.msg };
    feishuLog({ method, path: apiPath, fault: true, status: f.status, code: f.code, msg: f.msg });
    sendJson(res, f.status || 200, payload, cors);
    return;
  }

  // 获取 tenant_access_token
  if (apiPath === '/open-apis/auth/v3/tenant_access_token/internal' && method === 'POST') {
    feishu.tokenRequests += 1;
    if (body.app_id === feishu.config.appId && body.app_secret === feishu.config.appSecret) {
      const token = `t-test-token-${feishu.nextToken++}`;
      feishu.tokens.add(token);
      feishuLog({ method, path: apiPath, status: 200, code: 0, tokenIssued: true });
      sendJson(res, 200, { code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 }, cors);
    } else {
      feishuLog({ method, path: apiPath, status: 200, code: 10003, msg: 'invalid app credentials' });
      sendJson(res, 200, { code: 10003, msg: 'invalid app credentials' }, cors);
    }
    return;
  }

  // 多维表格 API：需要 Bearer token + 正确的 app/table
  const m = apiPath.match(/^\/open-apis\/bitable\/v1\/apps\/([^/]+)\/tables\/([^/]+)(\/.*)?$/);
  if (!m) {
    feishuLog({ method, path: apiPath, status: 404, code: 404, msg: 'mock route not found' });
    sendJson(res, 404, { code: 404, msg: `mock feishu route not found: ${method} ${apiPath}` }, cors);
    return;
  }
  const [, appToken, tableId, rest = ''] = m;
  const auth = String(req.headers.authorization || '');
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!feishu.tokens.has(token)) {
    feishuLog({ method, path: apiPath, status: 200, code: 99991663, msg: 'Invalid access token' });
    sendJson(res, 200, { code: 99991663, msg: 'Invalid access token for authorization' }, cors);
    return;
  }
  if (decodeURIComponent(appToken) !== feishu.config.appToken || decodeURIComponent(tableId) !== feishu.config.tableId) {
    feishuLog({ method, path: apiPath, status: 200, code: 1254002, msg: 'app or table not found' });
    sendJson(res, 200, { code: 1254002, msg: 'app or table not found' }, cors);
    return;
  }

  // 列出字段
  if (rest === '/fields' && method === 'GET') {
    sendJson(
      res,
      200,
      {
        code: 0,
        data: {
          has_more: false,
          items: feishu.fields.map((name, i) => ({ field_id: `fld_${i + 1}`, field_name: name, type: NUMERIC_FIELDS.has(name) ? 2 : 1 })),
        },
      },
      cors
    );
    feishuLog({ method, path: apiPath, status: 200, code: 0 });
    return;
  }

  // 查询记录（按字段等值过滤）
  if (rest === '/records/search' && method === 'POST') {
    const conds = (body.filter && Array.isArray(body.filter.conditions) && body.filter.conditions) || [];
    let items = [...feishu.records.values()];
    for (const c of conds) {
      const want = Array.isArray(c.value) && c.value.length ? String(c.value[0]) : '';
      items = items.filter((r) => String(r.fields[c.field_name]) === want);
    }
    const pageSize = 1; // 端到端只关心命中去重，限制 1 条足够
    sendJson(res, 200, { code: 0, data: { has_more: false, items: items.slice(0, pageSize) } }, cors);
    feishuLog({ method, path: apiPath, status: 200, code: 0, filter: conds, hits: items.length });
    return;
  }

  // 新增记录
  if (rest === '/records' && method === 'POST') {
    const bad = validateFields(body.fields);
    if (bad) {
      feishuLog({ method, path: apiPath, status: 200, ...bad });
      sendJson(res, 200, bad, cors);
      return;
    }
    const id = `rec_${feishu.nextRecord++}`;
    const record = { record_id: id, fields: { ...body.fields } };
    feishu.records.set(id, record);
    feishuLog({ method, path: apiPath, status: 200, code: 0, recordId: id });
    sendJson(res, 200, { code: 0, data: { record } }, cors);
    return;
  }

  // 更新记录
  const up = rest.match(/^\/records\/([^/]+)$/);
  if (up && (method === 'PUT' || method === 'PATCH')) {
    const id = decodeURIComponent(up[1]);
    const existing = feishu.records.get(id);
    if (!existing) {
      feishuLog({ method, path: apiPath, status: 200, code: 1254043, msg: 'RecordIdNotFound' });
      sendJson(res, 200, { code: 1254043, msg: 'RecordIdNotFound' }, cors);
      return;
    }
    const bad = validateFields(body.fields);
    if (bad) {
      feishuLog({ method, path: apiPath, status: 200, ...bad });
      sendJson(res, 200, bad, cors);
      return;
    }
    existing.fields = { ...existing.fields, ...body.fields };
    feishuLog({ method, path: apiPath, status: 200, code: 0, recordId: id, action: 'updated' });
    sendJson(res, 200, { code: 0, data: { record: existing } }, cors);
    return;
  }

  feishuLog({ method, path: apiPath, status: 404, code: 404, msg: 'not found' });
  sendJson(res, 404, { code: 404, msg: `mock feishu route not found: ${method} ${apiPath}` }, cors);
}

function feishuState() {
  return {
    config: feishu.config,
    fields: feishu.fields,
    tokenRequests: feishu.tokenRequests,
    tokensIssued: feishu.nextToken - 1,
    records: [...feishu.records.values()],
    faults: feishu.faults,
    log: feishu.log,
  };
}

// ---------- HTTP 服务 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;
  stats[p] = (stats[p] || 0) + 1;

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,OPTIONS',
    'Cache-Control': 'no-store',
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  try {
    if (p === '/feishu' || p.startsWith('/feishu/')) {
      await handleFeishu(req, res, p.slice('/feishu'.length) || '/', cors);
      return;
    }

    if (p === '/manifest.json') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ files: manifestFiles, generatedAt: new Date().toISOString() }));
      log('GET /manifest.json');
      return;
    }
    if (p === '/stats') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stats));
      return;
    }
    if (p === '/reset-stats') {
      stats = {};
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (p === '/health') {
      res.writeHead(200, { ...cors, 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    // 视频封面兜底测试路由：format=webp 返回 404（模拟 amplify_video_thumb 的 webp 没有 orig 尺寸），其余返回 photo2.jpg
    if (p === '/media/poster') {
      const fmt = (url.searchParams.get('format') || '').toLowerCase();
      if (fmt === 'webp') {
        res.writeHead(404, { ...cors, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'webp orig not found', path: p }));
        log(`GET ${p}?format=webp -> 404`);
        return;
      }
      const abs = path.join(MEDIA_DIR, 'photo2.jpg');
      const size = fs.statSync(abs).size;
      res.writeHead(200, { ...cors, 'Content-Type': 'image/jpeg', 'Content-Length': String(size) });
      log(`GET ${p}?format=${fmt || ''} -> 200 (${size} bytes)`);
      fs.createReadStream(abs).pipe(res);
      return;
    }

    const hit = FILES.find((f) => f.route === p);
    if (hit) {
      const abs = path.join(MEDIA_DIR, hit.file);
      const size = fs.statSync(abs).size;
      res.writeHead(200, {
        ...cors,
        'Content-Type': hit.type,
        'Content-Length': String(size),
      });
      log(`GET ${p} -> 200 (${size} bytes)`);
      const stream = fs.createReadStream(abs, { highWaterMark: 64 * 1024 });
      stream.pipe(res);
      stream.on('error', () => res.destroy());
      return;
    }

    log(`GET ${p} -> 404`);
    res.writeHead(404, { ...cors, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found', path: p }));
  } catch (err) {
    try {
      res.writeHead(500, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'mock server error', message: String(err && err.message ? err.message : err) }));
    } catch {
      /* ignore */
    }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`READY http://127.0.0.1:${PORT}`);
});
