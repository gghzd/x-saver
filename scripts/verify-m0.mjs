// M0 自动化验证：启动本地媒体服务 + 带扩展的 Chromium 浏览器，运行自检并输出报告。
// 用法：node scripts/verify-m0.mjs [--headed] [--port 8787]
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
const PORT = Number(args[args.indexOf('--port') + 1]) || 8787;
const BASE = `http://127.0.0.1:${PORT}`;
const REPORT_PATH = path.join(ROOT, 'docs', 'm0-report.json');

function findBrowser() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const cftDir = path.join(ROOT, '.browsers', 'chrome');
  if (fs.existsSync(cftDir)) {
    for (const d of fs.readdirSync(cftDir)) {
      for (const rel of [
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-linux64/chrome',
      ]) {
        const p = path.join(cftDir, d, rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serverProc = await startServer();
console.log(`[verify] 测试媒体服务：${BASE}`);

const browserPath = findBrowser();
const browserName = path.basename(browserPath);
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xs-m0-'));
const browser = await puppeteer.launch({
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
    '--window-size=1200,900',
  ],
  defaultViewport: { width: 1200, height: 900 },
});

let exitCode = 0;
try {
  const swTarget = await browser.waitForTarget(
    (t) => t.type() === 'service_worker' && t.url().includes('/background.js'),
    { timeout: 15000 }
  );
  const extId = new URL(swTarget.url()).host;
  console.log(`[verify] 浏览器：${browserName} (${await browser.version()})`);
  console.log(`[verify] 扩展 ID：${extId}`);

  const page = await browser.newPage();
  page.on('console', (m) => {
    const text = m.text();
    if (m.type() === 'error' || m.type() === 'warning') console.log(`[page:${m.type()}] ${text}`);
  });
  page.on('pageerror', (e) => console.log(`[pageerror] ${e.message}`));

  let navErr;
  for (let i = 0; i < 10; i++) {
    try {
      await page.goto(`chrome-extension://${extId}/options/options.html`, { waitUntil: 'domcontentloaded', timeout: 10000 });
      navErr = null;
      break;
    } catch (e) {
      navErr = e;
      await sleep(300);
    }
  }
  if (navErr) throw navErr;
  await page.waitForSelector('#btn-selftest');
  await page.evaluate((base) => {
    document.querySelector('#server-url').value = base;
  }, BASE);
  console.log(`[verify] 选项页已打开：${await page.title()}`);

  await page.click('#btn-selftest');
  await page.waitForFunction('window.__M0_DONE__ === true', { timeout: 180000, polling: 200 });
  const result = await page.evaluate(() => window.__M0_RESULT__);

  // 阶段 B：把当前保存目录设为 OPFS 演示目录（走设置页按钮路径），再点“在当前保存目录试写”
  await page.click('#btn-opfs');
  await page.waitForFunction("document.querySelector('#dir-name').textContent === 'm0-demo'", { timeout: 8000 });
  await page.click('#btn-write-current');
  await page.waitForFunction('window.__M0_WRITE_DONE__ === true', { timeout: 120000, polling: 200 });
  const writeResult = await page.evaluate(() => window.__M0_WRITE_RESULT__);

  const stats = await (await fetch(`${BASE}/stats`)).json();
  const report = {
    verifiedAt: new Date().toISOString(),
    browser: { name: browserName, version: await browser.version(), headless: !HEADED, executable: browserPath },
    extensionId: extId,
    server: BASE,
    serverStats: stats,
    result,
    writeResult,
  };
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

  console.log('\n===== M0 自检结果（OPFS 沙箱，不碰 root） =====');
  for (const c of result.checks) {
    console.log(`${c.pass ? '✔ PASS' : '✘ FAIL'}  ${c.name}`);
    if (!c.pass) console.log(`         detail: ${JSON.stringify(c.detail)}`);
  }
  console.log(`\n通过：${result.passed}/${result.total}`);
  console.log('耗时：', JSON.stringify(result.timings));
  console.log('写入后的目录树：');
  for (const line of result.tree) console.log(`  ${line}`);

  console.log('\n===== 阶段 B：在当前保存目录试写（root = OPFS 演示目录 m0-demo） =====');
  for (const c of writeResult.checks) {
    console.log(`${c.pass ? '✔ PASS' : '✘ FAIL'}  ${c.name}`);
    if (!c.pass) console.log(`         detail: ${JSON.stringify(c.detail)}`);
  }
  console.log(`\n通过：${writeResult.passed}/${writeResult.total}  耗时：${writeResult.wallMs}ms`);
  console.log(`\n报告已写入：${REPORT_PATH}`);
  if (result.fatalError || writeResult.fatalError) console.log('fatalError:', result.fatalError || writeResult.fatalError);
  exitCode = result.allPassed && writeResult.allPassed ? 0 : 1;
} catch (err) {
  console.error('[verify] 失败：', err && err.stack ? err.stack : err);
  exitCode = 2;
} finally {
  await browser.close().catch(() => {});
  serverProc.kill('SIGTERM');
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
process.exit(exitCode);
