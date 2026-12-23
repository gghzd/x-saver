// M3/M4 端到端验证：完整设置页（自动保存 + 模板预览 + 重置）→ 飞书测试连接/缺列提示 → 保存推文同步新增 → 再次保存更新去重 → 失败入队 + 定时重试标记 → 手动重试队列成功。
// 用法：node scripts/verify-m3.mjs [--port 8793] [--headed]
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const args = process.argv.slice(2);
const HEADED = args.includes('--headed');
const PORT = Number(args[args.indexOf('--port') + 1]) || 8793;
const BASE = `http://127.0.0.1:${PORT}`;
const REPORT_PATH = path.join(ROOT, 'docs', 'm3-report.json');
const EXPECTED_VERSION = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8')).version;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const candidates = [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  const hit = candidates.find((p) => fs.existsSync(p));
  if (!hit) throw new Error('找不到可用浏览器，请设置 CHROME_BIN');
  return hit;
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'test-server.mjs'), String(PORT)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => reject(new Error('测试服务启动超时')), 10000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      if (buf.includes('READY')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on('data', (c) => process.stderr.write(`[server] ${c}`));
    child.on('exit', (code) => {
      if (code && code !== 0) reject(new Error(`测试服务退出 code=${code}`));
    });
  });
}

function mockTweetHtml({ id, handle, author, text, likes, retweets, replies, bookmarks, viewsLabel, dateLine, photos }) {
  const photoLinks = photos
    .map(
      (p, i) =>
        `<a href="/${handle}/status/${id}/photo/${i + 1}"><img src="${BASE}/media/${p}" alt="图像"></a>`
    )
    .join('\n      ');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Mock X · ${handle}</title>
<style>
  body { font-family: -apple-system, sans-serif; padding: 20px; background: #fff; }
  article { display: block; border: 1px solid #ddd; border-radius: 12px; padding: 12px; margin-bottom: 16px; width: 300px; }
  .bar { display: flex; gap: 6px; width: 100%; overflow: hidden; margin-top: 8px; }
  .bar button { flex: 0 0 auto; width: 44px; height: 28px; border: none; background: #eee; border-radius: 6px; font-size: 10px; }
  .media img { width: 100px; height: 60px; object-fit: cover; display: block; }
  .content { white-space: pre-wrap; }
</style>
</head>
<body>
  <article id="mock-tweet">
    <div class="head">
      <a href="/${handle}"><span>${author}</span><span>@${handle}</span></a>
      <button aria-label="更多">...</button>
    </div>
    <div lang="zh" class="content">${text}</div>
    <div class="media">
      ${photoLinks}
    </div>
    <div class="meta">${dateLine} · <a href="/${handle}/status/${id}/analytics" aria-label="${viewsLabel}">${viewsLabel}</a></div>
    <div class="bar" role="group">
      <button aria-label="${replies} 条回复。回复"><span>${replies}</span></button>
      <button aria-label="${retweets} 次转帖。转帖"><span>${retweets}</span></button>
      <button aria-label="${likes} 次点赞。点赞"><span>${likes}</span></button>
      <button aria-label="${bookmarks} 次加入书签。加入书签"><span>${bookmarks}</span></button>
    </div>
  </article>
</body>
</html>`;
}

const TWEET_A = {
  id: '2134990052291920087',
  handle: 'AIFinderLab',
  author: 'AI 折腾哥',
  text: '想做 AI 一人公司的兄弟，今晚一定要试试！\n\n直接把这 8 张图丢给 AI。',
  likes: 1237,
  retweets: 255,
  replies: 61,
  bookmarks: 1488,
  viewsLabel: '8.1万 浏览',
  dateLine: '20:31 · 2026年12月21日',
  photos: ['photo1.png', 'photo2.jpg'],
};
const TWEET_B = {
  id: '3000000000000000002',
  handle: 'TestUserB',
  author: '测试用户B',
  text: '第二条测试推文：飞书队列重试',
  likes: 5,
  retweets: 4,
  replies: 3,
  bookmarks: 6,
  viewsLabel: '1,200 浏览',
  dateLine: '09:15 · 2026年12月22日',
  photos: ['photo2.jpg'],
};
const TWEET_A_TITLE = '想做 AI 一人公司的兄弟，今晚一定要试试！';

const checks = [];
const check = (name, pass, detail) => {
  checks.push({ name, pass: !!pass, detail });
  console.log(`${pass ? '✔ PASS' : '✘ FAIL'}  ${name}${pass ? '' : `\n         detail: ${JSON.stringify(detail)}`}`);
};

async function feishuState() {
  const r = await fetch(`${BASE}/feishu/__state`);
  return r.json();
}
async function feishuReset(body = {}) {
  const r = await fetch(`${BASE}/feishu/__reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}
async function feishuFault(body) {
  const r = await fetch(`${BASE}/feishu/__fault`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}

async function waitFor(fn, timeout = 15000, interval = 150) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = String(err && err.message ? err.message : err);
    }
    await sleep(interval);
  }
  throw new Error(`waitFor 超时（${timeout}ms）：最后结果 ${JSON.stringify(last)}`);
}

const serverProc = await startServer();
console.log(`[verify-m3] 测试服务（媒体 + 飞书 mock）：${BASE}`);

const browserPath = findBrowser();
const browserName = path.basename(browserPath);
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xs-m3-'));
let browser;
let exitCode = 1;
const report = {
  verifiedAt: new Date().toISOString(),
  browser: { name: browserName, version: null, headless: !HEADED },
  server: BASE,
  version: EXPECTED_VERSION,
};

try {
  await feishuReset();
  browser = await puppeteer.launch({
    executablePath: browserPath,
    headless: HEADED ? false : true,
    userDataDir,
    pipe: true,
    args: [
      '--no-sandbox',
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1200,1000',
    ],
    defaultViewport: { width: 1200, height: 1000 },
  });
  report.browser.version = await browser.version();

  const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('/background.js'), { timeout: 15000 });
  const extId = new URL(swTarget.url()).host;
  report.extensionId = extId;
  console.log(`[verify-m3] 浏览器：${browserName} (${report.browser.version})  扩展 ID：${extId}`);

  const optionsPage = await browser.newPage();
  optionsPage.on('pageerror', (e) => console.log('[options pageerror]', e.message));
  optionsPage.on('console', (m) => {
    if (m.type() === 'error') console.log('[options console.error]', m.text());
  });
  await optionsPage.goto(`chrome-extension://${extId}/options/options.html`, { waitUntil: 'domcontentloaded', timeout: 10000 });
  await optionsPage.waitForSelector('#btn-opfs');
  await optionsPage.click('#btn-opfs');
  await optionsPage.waitForFunction("document.querySelector('#dir-name').textContent === 'm0-demo'", { timeout: 8000 });

  // ---------- 1. 完整设置页（M4）----------
  await optionsPage.waitForFunction("document.querySelector('#settings-status').textContent === '修改后自动保存'", { timeout: 6000 });
  const ver = await optionsPage.evaluate(() => document.querySelector('#ver').textContent);
  check(`选项页可加载并显示版本 v${EXPECTED_VERSION}`, ver === `v${EXPECTED_VERSION}`, { ver });

  const initialForm = await optionsPage.evaluate(() => ({
    folderTemplate: document.querySelector('[data-setting="folderTemplate"]').value,
    mdNameTemplate: document.querySelector('[data-setting="mdNameTemplate"]').value,
    attachDirName: document.querySelector('[data-setting="attachDirName"]').value,
    attachNameTemplate: document.querySelector('[data-setting="attachNameTemplate"]').value,
    saveImages: document.querySelector('[data-setting="saveImages"]').checked,
    saveVideos: document.querySelector('[data-setting="saveVideos"]').checked,
    linkStyle: document.querySelector('[data-setting="linkStyle"]').value,
    maxVideoHeight: document.querySelector('[data-setting="maxVideoHeight"]').value,
    concurrency: document.querySelector('[data-setting="downloadConcurrency"]').value,
    retries: document.querySelector('[data-setting="downloadRetries"]').value,
    feishuEnabled: document.querySelector('[data-setting="feishuEnabled"]').checked,
    fieldMapTitle: document.querySelector('[data-fieldmap="title"]').value,
    fieldMapTweetId: document.querySelector('[data-fieldmap="tweetId"]').value,
    sections: ['#dir', '#settings', '#feishu', '#diag-section', '#diag', '#log-box'].map((s) => !!document.querySelector(s)),
  }));
  check(
    '设置表单按默认设置初始化（模板 / 开关 / 清晰度 / 下载 / 飞书字段映射），5 个分区都存在',
    initialForm.folderTemplate === '{date}_{handle}_{id}' &&
      initialForm.mdNameTemplate === '{date}_{handle}_{id}' &&
      initialForm.attachDirName === '附件' &&
      initialForm.attachNameTemplate === '{seq}_{key}.{ext}' &&
      initialForm.saveImages === true &&
      initialForm.saveVideos === true &&
      initialForm.linkStyle === 'markdown' &&
      initialForm.maxVideoHeight === '1080' &&
      initialForm.concurrency === '2' &&
      initialForm.retries === '1' &&
      initialForm.feishuEnabled === false &&
      initialForm.fieldMapTitle === '标题' &&
      initialForm.fieldMapTweetId === '推文ID' &&
      initialForm.sections.length === 6 && initialForm.sections.every(Boolean),
    initialForm
  );

  const preview0 = await optionsPage.evaluate(() => document.querySelector('#name-preview').textContent);
  check(
    '模板实时预览：默认设置下展示示例目录/Markdown/附件名与正文引用',
    preview0.includes('示例目录：2026-12-23_AIFinderLab_2134990052291920087/') &&
      preview0.includes('2026-12-23_AIFinderLab_2134990052291920087.md') &&
      preview0.includes('附件/01_photo1.jpg') &&
      preview0.includes('附件/03_clip.mp4') &&
      preview0.includes('![图像](附件/01_photo1.jpg)'),
    preview0
  );

  const setField = async (selector, value, isCheckbox = false) => {
    await optionsPage.evaluate(
      (sel, val, cb) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error(`找不到元素 ${sel}`);
        if (cb) el.checked = !!val;
        else el.value = String(val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      },
      selector,
      value,
      isCheckbox
    );
  };
  const getSettings = () => optionsPage.evaluate(async () => (await chrome.storage.local.get('settings')).settings || null);

  await setField('[data-setting="folderTemplate"]', '{date}_{id}');
  await setField('[data-setting="attachDirName"]', 'assets');
  await setField('[data-setting="linkStyle"]', 'obsidian');
  await setField('[data-setting="saveImages"]', false, true);
  await setField('[data-setting="maxTitleLength"]', '20');
  await waitFor(async () => {
    const s = await getSettings();
    return s && s.folderTemplate === '{date}_{id}' && s.attachDirName === 'assets' && s.linkStyle === 'obsidian' && s.saveImages === false && s.maxTitleLength === 20;
  }, 6000);
  await sleep(200);
  const preview1 = await optionsPage.evaluate(() => document.querySelector('#name-preview').textContent);
  check(
    '修改表单后自动保存到 storage，且预览即时反映（文件夹模板 / 附件目录 / Obsidian 链接 / 关闭图片下载只留视频附件 / 标题截断）',
    preview1.includes('示例目录：2026-12-23_2134990052291920087/') &&
      preview1.includes('示例附件：assets/01_clip.mp4') &&
      preview1.includes('![[assets/01_clip.mp4]]') &&
      !preview1.includes('01_photo1.jpg') &&
      preview1.includes('标题：想做 AI 一人公司的兄弟，今晚一定要…'),
    { preview1, storage: await getSettings() }
  );

  // 恢复默认设置（带确认弹窗）
  optionsPage.once('dialog', (d) => d.accept());
  await optionsPage.click('#btn-reset-settings');
  await waitFor(async () => {
    const v = await optionsPage.evaluate(() => document.querySelector('[data-setting="folderTemplate"]').value);
    const stored = await getSettings();
    return v === '{date}_{handle}_{id}' && (!stored || stored.folderTemplate === '{date}_{handle}_{id}');
  }, 6000);
  const afterReset = await optionsPage.evaluate(() => ({
    folderTemplate: document.querySelector('[data-setting="folderTemplate"]').value,
    attachDirName: document.querySelector('[data-setting="attachDirName"]').value,
    linkStyle: document.querySelector('[data-setting="linkStyle"]').value,
    saveImages: document.querySelector('[data-setting="saveImages"]').checked,
    preview: document.querySelector('#name-preview').textContent,
    status: document.querySelector('#settings-status').textContent,
  }));
  check(
    '「恢复默认设置」：表单与预览恢复默认，互动数/附件/链接样式全部还原',
    afterReset.folderTemplate === '{date}_{handle}_{id}' &&
      afterReset.attachDirName === '附件' &&
      afterReset.linkStyle === 'markdown' &&
      afterReset.saveImages === true &&
      afterReset.preview.includes('附件/01_photo1.jpg') &&
      afterReset.status.includes('已恢复默认设置'),
    afterReset
  );

  // 配置飞书（全部走设置页表单，验证 UI → storage → 后台链路）
  await setField('[data-setting="feishuEnabled"]', true, true);
  await setField('[data-setting="feishuAppId"]', 'cli_test_app');
  await setField('[data-setting="feishuAppSecret"]', 'test_secret');
  await setField('[data-setting="feishuAppToken"]', 'bascn_test_app');
  await setField('[data-setting="feishuTableId"]', 'tbl_test_table');
  await setField('[data-setting="feishuApiBase"]', `${BASE}/feishu`);
  await setField('[data-setting="feishuRetries"]', '2');
  await waitFor(async () => {
    const s = await getSettings();
    return (
      s &&
      s.feishuEnabled === true &&
      s.feishuAppId === 'cli_test_app' &&
      s.feishuAppSecret === 'test_secret' &&
      s.feishuAppToken === 'bascn_test_app' &&
      s.feishuTableId === 'tbl_test_table' &&
      s.feishuApiBase === `${BASE}/feishu` &&
      s.feishuRetries === 2
    );
  }, 6000);
  const cfgSaved = await getSettings();
  check(
    '飞书配置经设置页自动保存到 storage（含测试用 API 地址与重试次数）',
    cfgSaved.feishuEnabled && cfgSaved.feishuApiBase === `${BASE}/feishu` && cfgSaved.feishuRetries === 2,
    cfgSaved
  );

  // 测试连接成功
  await optionsPage.click('#btn-feishu-test');
  const testOkText = await waitFor(async () => {
    const t = await optionsPage.evaluate(() => document.querySelector('#feishu-test-result').textContent);
    return t.includes('连接成功') || t.includes('测试失败') ? t : null;
  }, 10000);
  const stateAfterTest = await feishuState();
  check(
    '「测试连接与字段」成功：token → 读字段 → 14 个映射列全部存在，并缓存访问凭证',
    testOkText.includes('连接成功') && testOkText.includes('14 个映射字段全部存在') &&
      stateAfterTest.tokenRequests === 1 &&
      stateAfterTest.log.some((l) => l.path.endsWith('/fields') && l.code === 0),
    { testOkText, tokenRequests: stateAfterTest.tokenRequests, log: stateAfterTest.log }
  );
  const tokenCached = await optionsPage.evaluate(async () => !!(await chrome.storage.local.get('feishuToken')).feishuToken);
  check('访问凭证写入本地缓存（下次保存直接复用）', !!tokenCached, tokenCached);

  // 缺列提示
  await feishuReset({ fields: ['标题', '作者', '推文ID'] });
  await optionsPage.click('#btn-feishu-test');
  const testMissingText = await waitFor(async () => {
    const t = await optionsPage.evaluate(() => document.querySelector('#feishu-test-result').textContent);
    return t.includes('测试失败') ? t : null;
  }, 10000);
  check(
    '「测试连接与字段」缺列时明确列出缺少的列（链接 / 点赞 / 推文ID 存在等），并给建议',
    testMissingText.includes('数据表缺少列') && testMissingText.includes('链接') && testMissingText.includes('本地路径') && testMissingText.includes('建议'),
    testMissingText
  );

  // 恢复完整表并再次测试
  await feishuReset();
  await optionsPage.click('#btn-feishu-test');
  const testOk2 = await waitFor(async () => {
    const t = await optionsPage.evaluate(() => document.querySelector('#feishu-test-result').textContent);
    return t.includes('连接成功') ? t : null;
  }, 10000);
  check('换回完整数据表后重新测试连接成功', testOk2.includes('连接成功'), testOk2);

  // ---------- 2. 保存推文 → 飞书首次新增 ----------
  const openMockTweet = async (tweet) => {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.log('[mock pageerror]', e.message));
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      try {
        if (url === `https://x.com/${tweet.handle}/status/${tweet.id}`) {
          req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: mockTweetHtml(tweet) });
        } else if (url.startsWith(BASE)) {
          req.continue();
        } else {
          req.abort();
        }
      } catch {
        /* ignore */
      }
    });
    await page.goto(`https://x.com/${tweet.handle}/status/${tweet.id}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('[data-xsaver-btn="1"]', { timeout: 10000 });
    await page.waitForFunction('!!document.getElementById("xsaver-fab-host")', { timeout: 5000 });
    return page;
  };
  const getLastSaveAt = () => optionsPage.evaluate(async () => ((await chrome.storage.local.get('lastSave')).lastSave || {}).at || null);
  const waitNewLastSave = (tweetId, prevAt, timeout = 20000) =>
    waitFor(async () => {
      const ls = await optionsPage.evaluate(async () => (await chrome.storage.local.get('lastSave')).lastSave);
      if (ls && ls.at !== prevAt && ls.postMeta && String(ls.postMeta.id) === String(tweetId)) return ls;
      return null;
    }, timeout, 200);

  const stateBeforeA = await feishuState();
  const pageA = await openMockTweet(TWEET_A);
  const prevAtA1 = await getLastSaveAt();
  await pageA.evaluate(() => document.getElementById('xsaver-fab-host').shadowRoot.querySelector('.fab').click());
  const lastA = await waitNewLastSave(TWEET_A.id, prevAtA1);
  const stateA = await feishuState();
  const recA = stateA.records[0];
  check(
    '保存成功后自动写入飞书：新增 1 条记录，14 列字段齐全且类型正确',
    lastA.ok === true && lastA.feishu && lastA.feishu.ok === true && lastA.feishu.action === 'created' &&
      stateA.records.length === 1 &&
      recA.fields['标题'] === TWEET_A_TITLE &&
      recA.fields['作者'] === 'AI 折腾哥' &&
      recA.fields['账号'] === '@AIFinderLab' &&
      recA.fields['链接'] === `https://x.com/AIFinderLab/status/${TWEET_A.id}` &&
      recA.fields['推文ID'] === TWEET_A.id &&
      recA.fields['类型'] === 'tweet' &&
      recA.fields['点赞'] === 1237 &&
      recA.fields['转发'] === 255 &&
      recA.fields['回复'] === 61 &&
      recA.fields['收藏'] === 1488 &&
      recA.fields['浏览'] === 81000 &&
      typeof recA.fields['点赞'] === 'number' &&
      recA.fields['本地路径'] === `${lastA.folderName}/${lastA.mdName}` &&
      recA.fields['发布时间'] === '2026-12-21T12:31:00.000Z' &&
      typeof recA.fields['保存时间'] === 'string' &&
      Math.abs(Date.parse(recA.fields['保存时间']) - Date.parse(lastA.at)) < 8000,
    { feishu: lastA.feishu, rec: recA && recA.fields, records: stateA.records.length }
  );
  report.recordA = recA;
  check(
    '同步复用了「测试连接」缓存的访问凭证，没有重新申请 token；调用顺序为查重 → 新增',
    stateA.tokenRequests === stateBeforeA.tokenRequests &&
      stateA.log.slice(-2).some((l) => l.path.endsWith('/records/search')) &&
      stateA.log[stateA.log.length - 1].path.endsWith('/records') &&
      stateA.log[stateA.log.length - 1].code === 0,
    { before: stateBeforeA.tokenRequests, after: stateA.tokenRequests, logTail: stateA.log.slice(-4) }
  );

  const fabToastA = await pageA.evaluate(() => {
    const root = document.getElementById('xsaver-fab-host').shadowRoot;
    const toast = root.querySelector('.toast');
    return { text: toast.textContent, shown: toast.className.includes('show'), state: root.querySelector('.fab').dataset.state };
  });
  check(
    '页面气泡在保存路径后追加「飞书多维表格：已写入记录」，悬浮按钮变为已保存',
    fabToastA.state === 'done' && fabToastA.shown && fabToastA.text.includes('已保存到') && fabToastA.text.includes('飞书多维表格：已写入记录'),
    fabToastA
  );

  const optStatusA = await waitFor(async () => {
    const t = await optionsPage.evaluate(() => document.querySelector('#feishu-status').textContent);
    return t.includes('已同步推文：1 条') && t.includes('新增记录') ? t : null;
  }, 8000);
  check(
    '设置页飞书状态自动刷新：显示已同步 1 条、最近同步为新增记录及 record_id',
    optStatusA.includes('已同步推文：1 条') && optStatusA.includes('新增记录') && optStatusA.includes(recA.record_id) && optStatusA.includes('待重试队列：0 条'),
    optStatusA
  );

  // ---------- 3. 再次保存同一推文 → 更新同一条记录（去重） ----------
  const recIdA = recA.record_id;
  await sleep(1100); // lastSave.at 精度到毫秒但给页面同步留缓冲
  const prevAtA2 = await getLastSaveAt();
  await pageA.evaluate(() => document.getElementById('xsaver-fab-host').shadowRoot.querySelector('.fab').click());
  const lastA2 = await waitNewLastSave(TWEET_A.id, prevAtA2);
  const stateA2 = await feishuState();
  check(
    '同一条推文再次保存：按推文 ID 去重 → 更新原记录（action=updated，record_id 不变），表里仍只有 1 行',
    lastA2.ok === true && lastA2.feishu && lastA2.feishu.ok === true && lastA2.feishu.action === 'updated' &&
      lastA2.feishu.recordId === recIdA &&
      stateA2.records.length === 1 &&
      stateA2.records[0].record_id === recIdA &&
      stateA2.log.some((l) => l.method === 'PUT' && l.path.endsWith(`/records/${recIdA}`) && l.code === 0),
    { feishu: lastA2.feishu, records: stateA2.records }
  );
  await pageA.close();

  // ---------- 4. 连续瞬时可重试失败 → 入队 + 定时重试标记 ----------
  await feishuFault({ method: 'POST', pathEndsWith: '/records/search', status: 502, msg: 'injected gateway error', times: 3 });
  const pageB = await openMockTweet(TWEET_B);
  const prevAtB = await getLastSaveAt();
  await pageB.evaluate(() => document.getElementById('xsaver-fab-host').shadowRoot.querySelector('.fab').click());
  const lastB = await waitNewLastSave(TWEET_B.id, prevAtB, 25000);
  const queueAfterFail = await optionsPage.evaluate(async () => (await chrome.storage.local.get('feishuQueue')).feishuQueue || []);
  const stateB = await feishuState();
  check(
    '飞书接口 502：按 feishuRetries 重试 3 次仍失败 → 进入待重试队列（标记 queued），本地仍保存成功、飞书记录未写入',
    lastB.ok === true && lastB.feishu && lastB.feishu.ok === false && lastB.feishu.queued === true && lastB.feishu.errorCode === 'FEISHU_QUEUED' &&
      queueAfterFail.length === 1 &&
      String(queueAfterFail[0].tweetId) === TWEET_B.id &&
      queueAfterFail[0].fields['标题'] === '第二条测试推文：飞书队列重试' &&
      queueAfterFail[0].fields['点赞'] === 5 &&
      stateB.records.length === 1,
    { feishu: lastB.feishu, queue: queueAfterFail, records: stateB.records.length }
  );
  const alarmActive = await optionsPage.evaluate(async () => {
    const a = await chrome.alarms.get('xsaver-feishu-flush');
    return a ? { exists: true, periodInMinutes: a.periodInMinutes } : null;
  });
  check('入队后创建 5 分钟定时重试 alarm', !!(alarmActive && alarmActive.exists && alarmActive.periodInMinutes === 5), alarmActive);

  const fabToastB = await pageB.evaluate(() => {
    const root = document.getElementById('xsaver-fab-host').shadowRoot;
    const toast = root.querySelector('.toast');
    return { text: toast.textContent, kind: toast.className };
  });
  check(
    '页面气泡提示「飞书多维表格：同步失败，已加入重试队列（…）」，使用警告样式',
    fabToastB.text.includes('已保存到') && fabToastB.text.includes('飞书多维表格：同步失败，已加入重试队列') && fabToastB.kind.includes('warn'),
    fabToastB
  );

  await waitFor(async () => {
    const t = await optionsPage.evaluate(() => document.querySelector('#feishu-status').textContent);
    return t.includes('待重试队列：1 条') ? t : null;
  }, 8000);
  await optionsPage.bringToFront();
  await optionsPage.click('#btn-feishu-refresh');
  const statusQueued = await waitFor(async () => {
    const t = await optionsPage.evaluate(() => document.querySelector('#feishu-status').textContent);
    return t.includes('待重试任务') && t.includes('第二条测试推文：飞书队列重试') ? t : null;
  }, 6000);
  check(
    '设置页状态展示待重试队列 1 条及任务标题、失败原因',
    statusQueued.includes('待重试队列：1 条') && statusQueued.includes('第二条测试推文：飞书队列重试') && statusQueued.includes('injected gateway error') && statusQueued.includes('已试 0 次'),
    statusQueued
  );
  report.queueStatusText = statusQueued;

  // ---------- 5. 手动「立即重试队列」→ 成功写入并清空队列 ----------
  await optionsPage.bringToFront();
  await optionsPage.click('#btn-feishu-flush');
  const flushed = await waitFor(async () => {
    const q = await optionsPage.evaluate(async () => (await chrome.storage.local.get('feishuQueue')).feishuQueue || []);
    const lf = await optionsPage.evaluate(async () => (await chrome.storage.local.get('lastFeishu')).lastFeishu);
    if (q.length === 0 && lf && lf.kind === 'flush' && lf.ok === true) return { q, lf };
    return null;
  }, 15000);
  const stateAfterFlush = await feishuState();
  const recB = stateAfterFlush.records.find((r) => r.fields['推文ID'] === TWEET_B.id);
  check(
    '手动重试队列：队列清空、飞书写入第二条记录（字段与首条映射一致），lastFeishu 记录 flush 成功 1 条',
    flushed.q.length === 0 && flushed.lf.synced === 1 && flushed.lf.failed === 0 &&
      !!recB &&
      recB.fields['标题'] === '第二条测试推文：飞书队列重试' &&
      recB.fields['作者'] === '测试用户B' &&
      recB.fields['账号'] === '@TestUserB' &&
      recB.fields['点赞'] === 5 &&
      recB.fields['转发'] === 4 &&
      recB.fields['回复'] === 3 &&
      recB.fields['收藏'] === 6 &&
      recB.fields['浏览'] === 1200 &&
      recB.fields['链接'] === `https://x.com/TestUserB/status/${TWEET_B.id}` &&
      stateAfterFlush.records.length === 2,
    { flush: flushed.lf, recB: recB && recB.fields, records: stateAfterFlush.records.length }
  );
  const alarmCleared = await optionsPage.evaluate(async () => !(await chrome.alarms.get('xsaver-feishu-flush')));
  check('队列清空后自动清除定时重试 alarm', alarmCleared === true, alarmCleared);

  await optionsPage.click('#btn-feishu-refresh');
  const statusAfterFlush = await waitFor(async () => {
    const t = await optionsPage.evaluate(() => document.querySelector('#feishu-status').textContent);
    return t.includes('待重试队列：0 条') && t.includes('已同步推文：2 条') ? t : null;
  }, 6000);
  check(
    '设置页状态刷新为已同步 2 条 / 待重试队列 0 条，并显示最近队列重试结果',
    statusAfterFlush.includes('已同步推文：2 条') && statusAfterFlush.includes('待重试队列：0 条') && statusAfterFlush.includes('最近队列重试') && statusAfterFlush.includes('全部成功'),
    statusAfterFlush
  );
  await pageB.close();

  // ---------- 6. 配置不完整提示（缺 app_token）----------
  await setField('[data-setting="feishuAppToken"]', '');
  await waitFor(async () => {
    const s = await getSettings();
    return s && s.feishuAppToken === '';
  }, 6000);
  await optionsPage.click('#btn-feishu-test');
  const testMissingCfg = await waitFor(async () => {
    const t = await optionsPage.evaluate(() => document.querySelector('#feishu-test-result').textContent);
    return t.includes('测试失败') ? t : null;
  }, 8000);
  check(
    '清空 app_token 后测试连接明确报「缺少配置：多维表格 app_token」',
    testMissingCfg.includes('配置不完整') && testMissingCfg.includes('多维表格 app_token'),
    testMissingCfg
  );
  await setField('[data-setting="feishuAppToken"]', 'bascn_test_app');
  await waitFor(async () => {
    const s = await getSettings();
    return s && s.feishuAppToken === 'bascn_test_app';
  }, 6000);
  await optionsPage.click('#btn-feishu-test');
  const testOkFinal = await waitFor(async () => {
    const t = await optionsPage.evaluate(() => document.querySelector('#feishu-test-result').textContent);
    return t.includes('连接成功') ? t : null;
  }, 10000);
  check('补回 app_token 后连接测试恢复成功', testOkFinal.includes('连接成功'), testOkFinal);

  // ---------- 7. 已填配置但忘记勾选启用 → 明确提示（不再静默无记录） ----------
  await setField('[data-setting="feishuEnabled"]', false, true);
  await waitFor(async () => {
    const s = await getSettings();
    return s && s.feishuEnabled === false;
  }, 6000);
  const pageC = await openMockTweet(TWEET_B);
  const prevAtC = await getLastSaveAt();
  await pageC.evaluate(() => document.getElementById('xsaver-fab-host').shadowRoot.querySelector('.fab').click());
  const lastC = await waitNewLastSave(TWEET_B.id, prevAtC, 20000);
  const fabToastC = await pageC.evaluate(() => {
    const root = document.getElementById('xsaver-fab-host').shadowRoot;
    return {
      text: root.querySelector('.toast').textContent,
      kind: root.querySelector('.toast').className,
      label: root.querySelector('.txt').textContent,
    };
  });
  const stateC = await feishuState();
  const queueC = await optionsPage.evaluate(async () => (await chrome.storage.local.get('feishuQueue')).feishuQueue || []);
  check(
    '已填配置但未勾选启用：本地保存成功且气泡/悬浮按钮明确提示「飞书同步未开启」，不写入、不入队',
    lastC.ok === true && lastC.feishu && lastC.feishu.ok === false && lastC.feishu.errorCode === 'FEISHU_DISABLED' &&
      fabToastC.text.includes('飞书同步未开启') && !fabToastC.text.includes('已加入重试队列') && fabToastC.kind.includes('warn') &&
      fabToastC.label.includes('飞书未同步') && stateC.records.length === 2 && queueC.length === 0,
    { feishu: lastC.feishu, fabToastC, records: stateC.records.length, queueC }
  );
  await pageC.close();
  await setField('[data-setting="feishuEnabled"]', true, true);
  await waitFor(async () => {
    const s = await getSettings();
    return s && s.feishuEnabled === true;
  }, 6000);

  // 截图交付：设置页飞书分区
  await optionsPage.evaluate(() => document.querySelector('#feishu').scrollIntoView({ block: 'start' }));
  await sleep(300);
  await optionsPage.screenshot({ path: path.join(ROOT, 'docs', 'm3-settings.png') });
  report.feishuStatusText = statusAfterFlush;

  report.checks = checks;
  report.passed = checks.filter((c) => c.pass).length;
  report.total = checks.length;
  report.allPassed = report.passed === report.total;
  exitCode = report.allPassed ? 0 : 1;
} catch (err) {
  console.error('[verify-m3] 失败：', err && err.stack ? err.stack : err);
  report.fatalError = String(err && err.stack ? err.stack : err);
  exitCode = 2;
} finally {
  report.checks = checks;
  report.passed = checks.filter((c) => c.pass).length;
  report.total = checks.length;
  report.allPassed = report.passed === report.total && exitCode === 0;
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  if (browser) await browser.close().catch(() => {});
  if (serverProc) serverProc.kill('SIGTERM');
  fs.rmSync(userDataDir, { recursive: true, force: true });
  console.log(`\n通过：${report.passed}/${report.total}；报告已写入：${REPORT_PATH}`);
}
process.exit(exitCode);
