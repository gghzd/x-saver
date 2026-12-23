// 扩展弹窗：显示保存目录权限状态；浏览器重启后权限变成 prompt 时，用一次用户手势恢复授权并自动继续上次保存。
import { getHandle } from '../shared/handle-store.js';

const $ = (sel) => document.querySelector(sel);
// 由页面按钮/后台在缺授权时弹出的小窗口打开（popup.html?auth=1）：只显示授权引导，不检测当前标签页
const AUTH_MODE = (() => {
  try {
    return new URLSearchParams(location.search).get('auth') === '1';
  } catch {
    return false;
  }
})();
let rootHandle = null;
let rootPerm = 'none';
let pendingSave = null;
let lastSave = null;
let contentDiag = null;
let probeInfo = null;
let probeError = null;
let feishuInfo = null;
let feishuErr = null;

function setMsg(text) {
  $('#status-msg').textContent = text || '';
}

async function readState() {
  try {
    rootHandle = await getHandle('root');
  } catch {
    rootHandle = null;
  }
  if (rootHandle) {
    try {
      rootPerm = await rootHandle.queryPermission({ mode: 'readwrite' });
    } catch {
      rootPerm = 'prompt';
    }
  } else {
    rootPerm = 'none';
  }
  const session = await chrome.storage.session.get('pendingSave');
  pendingSave = session.pendingSave || null;
  const local = await chrome.storage.local.get(['lastSave', 'contentDiag']);
  lastSave = local.lastSave || null;
  contentDiag = local.contentDiag || null;
}

// ---------- 页面注入诊断：主动在当前标签页里跑一次检测（不依赖内容脚本上报） ----------
async function probeActivePage() {
  probeInfo = null;
  probeError = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !/^https:\/\/(x|twitter)\.com\//.test(tab.url || '')) {
      probeError = tab && tab.url ? `当前标签页不是 X：${tab.url}` : '当前标签页不是 x.com';
      return;
    }
    const iso = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const uniq = (arr) => [...new Set(arr)];
        const attr = (el, name, max) => String(el.getAttribute(name) || '').slice(0, max || 60);
        const txt = (el, max) => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, max || 70);
        const actionKind = (el) => {
          const tid = (el.getAttribute('data-testid') || '').toLowerCase();
          const aria = (el.getAttribute('aria-label') || el.textContent || '').trim().toLowerCase();
          if (tid === 'reply' || tid === 'unreply' || /reply|回复/.test(aria)) return 'reply';
          if (tid === 'retweet' || tid === 'unretweet' || /repost|retweet|转帖|转发/.test(aria)) return 'retweet';
          if (tid === 'like' || tid === 'unlike' || /like|喜欢|赞/.test(aria)) return 'like';
          if (tid === 'bookmark' || tid === 'removebookmark' || /bookmark|书签|收藏/.test(aria)) return 'bookmark';
          return null;
        };
        const kindsOf = (root) => {
          const set = new Set();
          for (const b of root.querySelectorAll('button, [role="button"]')) {
            const k = actionKind(b);
            if (k) set.add(k);
            if (set.size >= 4) break;
          }
          return [...set];
        };
        const testidCount = {};
        for (const el of document.querySelectorAll('[data-testid]')) {
          const k = el.getAttribute('data-testid');
          if (k) testidCount[k] = (testidCount[k] || 0) + 1;
        }
        const topTestids = Object.entries(testidCount)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 30)
          .map(([k, n]) => `${k}×${n}`);
        const arts = [...document.querySelectorAll('article[data-testid="tweet"]')];
        const anyArts = [...document.querySelectorAll('article')];
        const describe = (el) => ({
          tag: el.tagName.toLowerCase(),
          testid: attr(el, 'data-testid', 40),
          role: attr(el, 'role', 20),
          aria: attr(el, 'aria-label', 40),
          text: txt(el, 60),
          timeLinks: [...el.querySelectorAll('a[href*="/status/"]')].filter((a) => a.querySelector('time')).length,
          statusLinks: [...el.querySelectorAll('a[href*="/status/"]')].slice(0, 3).map((a) => attr(a, 'href', 60)),
          kinds: kindsOf(el),
          buttons: [...el.querySelectorAll('button, [role="button"]')]
            .slice(0, 10)
            .map((b) => `${attr(b, 'data-testid', 16) || '-'}|${attr(b, 'aria-label', 36)}`),
          testids: uniq([...el.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid'))).slice(0, 18),
          media: { img: el.querySelectorAll('img').length, video: el.querySelectorAll('video').length },
        });
        const tsLinks = [...document.querySelectorAll('a[href*="/status/"]')].filter((a) => a.querySelector('time'));
        let chain = [];
        const firstTs = tsLinks[0];
        if (firstTs) {
          let n = firstTs.parentElement;
          for (let i = 0; n && n !== document.body && i < 14; i++) {
            const cls = typeof n.className === 'string' ? n.className.split(/\s+/).slice(0, 1).join('') : '';
            chain.push(
              `${n.tagName.toLowerCase()}${n.getAttribute('role') ? `[role=${n.getAttribute('role')}]` : ''}${n.getAttribute('data-testid') ? `[data-testid=${n.getAttribute('data-testid')}]` : ''}${cls ? '.' + cls.slice(0, 18) : ''} kinds=${kindsOf(n).join(',') || '-'}`
            );
            if (kindsOf(n).length >= 2) break;
            n = n.parentElement;
          }
        }
        const fabHost = document.getElementById('xsaver-fab-host');
        return {
          readyState: document.readyState,
          contentMarker: document.documentElement.getAttribute('data-xsaver-content'),
          fab: !!(fabHost && fabHost.shadowRoot),
          fabLabel: fabHost && fabHost.shadowRoot && fabHost.shadowRoot.querySelector('.txt') ? fabHost.shadowRoot.querySelector('.txt').textContent : '',
          fabVisible: !!(fabHost && fabHost.style.display !== 'none'),
          btns: document.querySelectorAll('[data-xsaver-btn="1"]').length,
          articleTweet: arts.length,
          articleAny: anyArts.length,
          tsLinks: tsLinks.length,
          topTestids,
          sampleArticles: anyArts.slice(0, 3).map(describe),
          firstTweetArticle: arts[0] ? describe(arts[0]) : null,
          tsChain: chain,
        };
      },
    });
    const isoVal = (iso && iso[0] && iso[0].result) || {};
    let mainVal = {};
    try {
      const main = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: () => ({ bridge: !!window.__XSAVER_BRIDGE__, href: location.href, title: document.title }),
      });
      mainVal = (main && main[0] && main[0].result) || {};
    } catch (err) {
      mainVal = { bridge: null, bridgeErr: String(err && err.message ? err.message : err) };
    }
    probeInfo = { ...isoVal, ...mainVal, url: tab.url };
  } catch (err) {
    probeError = String(err && err.message ? err.message : err);
  }
}

function diagText(withDump = false) {
  const lines = [];
  let ver = '?';
  try {
    ver = chrome.runtime.getManifest().version;
  } catch {
    /* ignore */
  }
  lines.push(`扩展版本：v${ver}`);
  if (probeError) {
    lines.push(`页面检测：${probeError}`);
  } else if (probeInfo) {
    const p = probeInfo;
    lines.push(`页面：${p.href || p.url || ''}`);
    lines.push(`内容脚本：${p.contentMarker ? '已运行' : '未运行（请在 chrome://extensions 重新加载扩展，再刷新 X 页面）'}`);
    lines.push(`拦截桥(MAIN)：${p.bridge === null || p.bridge === undefined ? '未知' : p.bridge ? '已运行' : '未运行'}`);
    lines.push(
      `推文容器：article[data-testid=tweet] ×${p.articleTweet} ｜ 全部 article ×${p.articleAny} ｜ 时间戳链接(a>time) ×${p.tsLinks}`
    );
    lines.push(`已注入「存 MD」按钮：${p.btns} 个`);
    lines.push(`右下角悬浮保存按钮：${p.fab ? (p.fabVisible ? `已显示（${p.fabLabel || '保存为 Markdown'}）` : '已注入但当前页面无推文，未显示') : '未注入'}`);
    const tids = p.topTestids || [];
    if (tids.length) lines.push(`页面 data-testid：${(withDump ? tids : tids.slice(0, 10)).join('、')}${!withDump && tids.length > 10 ? ' …' : ''}`);
    if (p.tsChain && p.tsChain.length) lines.push(`时间戳爬升：${p.tsChain.join(' → ')}`);
    if (withDump) {
      for (const [i, a] of (p.sampleArticles || []).entries()) {
        lines.push(`article#${i + 1}：testid=${a.testid || '-'} role=${a.role || '-'} 文本="${a.text}" 时间链接=${a.timeLinks} kinds=${a.kinds.join(',') || '-'}`);
        lines.push(`  按钮：${a.buttons.join(' ; ') || '-'}`);
        lines.push(`  内部testid：${a.testids.join(',') || '-'} ｜ img=${a.media.img} video=${a.media.video}`);
        if (a.statusLinks.length) lines.push(`  状态链接：${a.statusLinks.join(' , ')}`);
      }
    }
  } else {
    lines.push('页面检测：未执行');
  }
  if (contentDiag) {
    const t = new Date(contentDiag.receivedAt || contentDiag.at || Date.now()).toLocaleTimeString();
    lines.push(
      `最近上报 ${t}：注入 ${contentDiag.injected || 0} / 推文 ${contentDiag.articles || 0} / 容器识别 ${contentDiag.rootMethod || '-'} / 缓存 ${contentDiag.cache || 0} / 方式 ${JSON.stringify(contentDiag.methods || {})}${contentDiag.lastError ? ` / 错误 ${contentDiag.lastError}` : ''}`
    );
    const b = contentDiag.bridge;
    if (b) {
      lines.push(
        `拦截桥统计：graphql 响应 ${b.gqlSeen || 0}，已解析 ${b.parsed || 0}，命中推文 ${b.matched || 0}${b.nonOk ? `，非 2xx ${b.nonOk}` : ''}${b.lastOp ? `（最近 ${b.lastOp}，${b.lastBytes || 0} 字节）` : ''}${b.lastError ? ` 错误 ${b.lastError}` : ''}`
      );
      const recent = Array.isArray(b.recent) ? b.recent.slice(-6) : [];
      if (recent.length) {
        lines.push('最近 GraphQL 响应（op | 路径 | 状态 | 字节 | 命中 | 顶层字段）：');
        for (const r of recent) {
          const tail = r.error
            ? ` | 错误 ${r.error}`
            : r.snippet
              ? ` | ${String(r.snippet).replace(/\s+/g, ' ').slice(0, 140)}`
              : r.dataKeys
                ? ` | data{${r.dataKeys}}`
                : '';
          lines.push(`  - ${r.op || '?'} | ${r.path || '?'} | ${r.status || '?'} | ${r.bytes || 0}B | 命中 ${r.matched || 0}${r.keys ? ` | {${r.keys}}` : ''}${tail}`);
        }
      }
    }
  } else {
    lines.push('最近上报：无（内容脚本从未向后台发送过消息）');
  }
  if (lastSave) {
    const lsState = lastSave.ok ? (lastSave.partial ? '部分成功' : '成功') : `失败（${lastSave.errorCode || 'ERR'}）`;
    let fText = '未触发（飞书未开启或未配置）';
    if (lastSave.feishu) {
      const f = lastSave.feishu;
      if (f.ok) fText = f.action === 'updated' ? `已更新记录${f.recordId ? `（${f.recordId}）` : ''}` : `已写入记录${f.recordId ? `（${f.recordId}）` : ''}`;
      else if (f.queued) fText = `同步失败已入重试队列（${f.error || '网络/服务异常'}）`;
      else fText = `未同步（${f.errorCode || 'ERR'}${f.error ? `：${f.error}` : ''}）`;
    }
    lines.push(`最近一次保存：${lsState} · ${lastSave.folderName || ''}/${lastSave.mdName || ''} ｜ 飞书：${fText}`);
  }
  if (feishuErr) {
    lines.push(`飞书状态：读取失败（${feishuErr}）`);
  } else if (feishuInfo) {
    const f = feishuInfo;
    const bits = [
      `开关 ${f.enabled ? '已启用' : '未启用'}`,
      `配置 ${f.configured ? '完整' : `不完整（缺 ${(f.missing || []).join('、')}）`}`,
      `已同步 ${f.indexCount || 0} 条`,
      `待重试 ${f.queueCount || 0} 条`,
    ];
    if (f.last) {
      const when = new Date(f.last.at).toLocaleString();
      if (f.last.kind === 'flush') bits.push(`最近队列重试 ${when}：${f.last.ok ? `成功 ${f.last.synced || 0} 条` : `成功 ${f.last.synced || 0} / 失败 ${f.last.failed || 0}`}`);
      else bits.push(`最近同步 ${when}：${f.last.ok ? (f.last.action === 'updated' ? '已更新记录' : '已写入记录') : `失败（${f.last.error || '未知'}${f.last.queued ? '，已排队' : ''}）`}`);
    } else bits.push('尚无同步记录');
    lines.push(`飞书状态：${bits.join(' ｜ ')}`);
  } else {
    lines.push('飞书状态：未读取');
  }
  if (withDump) {
    lines.push('--- 详细结构（整段复制反馈即可）---');
    lines.push(
      JSON.stringify(
        {
          probe: probeInfo,
          contentDiag,
          lastSaveSummary: lastSave ? (({ markdown, ...rest }) => rest)(lastSave) : null,
          feishuStatus: feishuInfo || null,
        },
        null,
        1
      )
    );
  }
  return lines.join('\n');
}

function renderDiag() {
  const pre = $('#diag');
  if (pre) pre.textContent = diagText(false);
}

function renderLastSave() {
  const host = $('#last-save');
  host.textContent = '';
  if (!lastSave) {
    host.textContent = '暂无记录';
    return;
  }
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const failed = !lastSave.ok && !lastSave.partial;
  const statusText = lastSave.ok
    ? lastSave.partial
      ? '部分成功'
      : '成功'
    : `失败（${lastSave.errorCode || 'ERR'}）`;
  if (failed) {
    host.appendChild(el('div', 'ls-status fail', lastSave.error || `失败：${lastSave.errorCode || '未知错误'}`));
  } else {
    host.appendChild(el('div', `ls-status ${lastSave.partial ? 'warn' : 'ok'}`, `${statusText} · ${lastSave.folderName}/${lastSave.mdName}`));
  }
  if (lastSave.at) host.appendChild(el('div', 'hint', `时间：${new Date(lastSave.at).toLocaleString()}`));
  if (!failed && (lastSave.attachments || lastSave.skipped || lastSave.errors)) {
    host.appendChild(
      el(
        'div',
        'hint',
        `附件：新写入 ${(lastSave.attachments || []).length}，跳过 ${(lastSave.skipped || []).length}，失败 ${(lastSave.errors || []).length}`
      )
    );
    for (const e of lastSave.errors || []) {
      host.appendChild(el('div', 'hint fail-text', `${e.filename}：${e.code}`));
    }
  }
  if (lastSave.feishu) {
    const f = lastSave.feishu;
    let text;
    let cls = 'hint';
    if (f.ok) text = `飞书多维表格：${f.action === 'updated' ? '已更新记录' : '已写入记录'}${f.recordId ? `（${f.recordId}）` : ''}`;
    else if (f.queued) {
      text = `飞书多维表格：同步失败，已加入重试队列（${f.error || '网络/服务异常'}）`;
      cls = 'hint fail-text';
    } else text = `飞书多维表格：未同步（${f.error || f.errorCode || '未知错误'}）`;
    host.appendChild(el('div', cls, text));
  }
  if (lastSave.postMeta && lastSave.postMeta.url) host.appendChild(el('div', 'hint', `原帖：${lastSave.postMeta.url}`));
  if (lastSave.markdown) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '查看 Markdown 预览';
    const pre = document.createElement('pre');
    pre.textContent = lastSave.markdown;
    details.appendChild(summary);
    details.appendChild(pre);
    host.appendChild(details);
  }
}

async function refreshFeishu() {
  feishuErr = null;
  try {
    feishuInfo = await chrome.runtime.sendMessage({ type: 'FEISHU_STATUS' });
  } catch (err) {
    feishuInfo = null;
    feishuErr = String(err && err.message ? err.message : err);
  }
  renderFeishu();
}

function renderFeishu() {
  const statusEl = $('#feishu-status');
  const queueEl = $('#feishu-queue');
  const flushBtn = $('#btn-feishu-flush');
  if (!statusEl) return;
  if (feishuErr) {
    statusEl.textContent = `读取飞书状态失败：${feishuErr}`;
    if (queueEl) queueEl.textContent = '';
    if (flushBtn) flushBtn.hidden = true;
    return;
  }
  const f = feishuInfo || {};
  if (!f.enabled) {
    statusEl.textContent = '未启用（保存时只写本地，不同步飞书）。点下方「飞书同步设置」开启。';
    if (queueEl) queueEl.textContent = '';
    if (flushBtn) flushBtn.hidden = true;
    return;
  }
  if (!f.configured) {
    statusEl.textContent = `已启用但配置不完整：缺少 ${(f.missing || []).join('、')}（点「飞书同步设置」补全）。`;
  } else {
    let line = `已启用 · 已同步 ${f.indexCount || 0} 条推文`;
    if (f.last) {
      const when = new Date(f.last.at).toLocaleString();
      if (f.last.kind === 'flush') {
        line += `\n最近队列重试 ${when}：${f.last.ok ? `成功 ${f.last.synced || 0} 条` : `失败 ${f.last.failed || 0} 条`}`;
      } else if (f.last.ok) {
        line += `\n最近同步 ${when}：${f.last.action === 'updated' ? '已更新记录' : '已写入记录'}${f.last.title ? `「${f.last.title}」` : ''}`;
      } else {
        line += `\n最近同步失败 ${when}：${f.last.error || '未知错误'}${f.last.queued ? '（已排队）' : ''}`;
      }
    } else {
      line += '\n尚无同步记录：保存一条推文后自动写入。';
    }
    statusEl.textContent = line;
  }
  const qn = f.queueCount || 0;
  if (qn > 0) {
    const items = (f.queue || []).slice(-3).map((j) => `· ${j.title || j.tweetId}（重试 ${j.attempts} 次）${j.lastError ? `：${j.lastError}` : ''}`);
    if (queueEl) queueEl.textContent = `待重试队列：${qn} 条\n${items.join('\n')}`;
    if (flushBtn) flushBtn.hidden = false;
  } else {
    if (queueEl) queueEl.textContent = '';
    if (flushBtn) flushBtn.hidden = true;
  }
}

async function refresh() {
  await readState();
  $('#dir-name').textContent = rootHandle ? rootHandle.name || '(根目录)' : '未设置';
  $('#dir-perm').textContent = rootHandle ? rootPerm : '—';
  $('#perm-pill').textContent = '';

  const needAuth = !!rootHandle && rootPerm !== 'granted';
  $('#auth-box').hidden = !needAuth;
  if (needAuth) {
    if (AUTH_MODE) {
      $('#auth-hint').textContent =
        '① 点下方按钮 → ② 在浏览器弹窗里点「允许」→ ③ 会自动继续保存刚才的推文，不用重新点保存。';
    } else {
      $('#auth-hint').textContent =
        rootPerm === 'prompt'
          ? '浏览器重启后目录权限会回到未授权状态，点下方按钮并在系统弹窗中允许一次即可。'
          : `当前权限状态：${rootPerm}`;
    }
  }
  const authBtn = $('#btn-auth');
  if (authBtn) authBtn.textContent = pendingSave ? '恢复授权并继续保存' : '恢复目录授权';
  if (AUTH_MODE) {
    try {
      document.title = 'X Saver · 恢复目录授权';
    } catch {
      /* ignore */
    }
    if (needAuth) $('#auth-box').classList.add('auth-highlight');
  }
  const canRetry = !!pendingSave && !!rootHandle && rootPerm === 'granted';
  $('#pending-box').hidden = !canRetry;

  if (!rootHandle) setMsg('尚未设置保存目录：请点下方「打开设置与自检」选择本地文件夹。');
  else if (canRetry) setMsg('目录已授权，但还有一次保存待继续。');
  renderLastSave();
  await refreshFeishu();
  renderDiag();
}

async function retryPending({ silent = false } = {}) {
  const btn = $('#btn-retry');
  if (btn) btn.disabled = true;
  if (!silent) setMsg('正在继续保存上次的推文…');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'RETRY_PENDING' });
    if (res && res.ok) {
      setMsg(res.partial ? `已保存，但有 ${res.errors.length} 个附件失败` : `已保存到 ${res.folderName}/${res.mdName}`);
    } else if (res && res.errorCode === 'NO_PENDING') {
      setMsg('没有待继续的保存');
    } else {
      setMsg(`保存失败：${(res && (res.error || res.errorCode)) || '未知错误'}`);
    }
  } catch (err) {
    setMsg(`保存失败：${err && err.message ? err.message : err}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

$('#btn-auth').addEventListener('click', async () => {
  if (!rootHandle) return;
  const btn = $('#btn-auth');
  btn.disabled = true;
  let state;
  try {
    // 注意：必须在用户手势调用栈里直接调用 requestPermission（之前不能有 await）
    state = await rootHandle.requestPermission({ mode: 'readwrite' });
  } catch (err) {
    setMsg(`授权失败：${err && err.message ? err.message : err}`);
    btn.disabled = false;
    return;
  }
  if (state !== 'granted') {
    setMsg(`授权未通过（当前状态：${state}）`);
    btn.disabled = false;
    return;
  }
  try {
    await chrome.action.setBadgeText({ text: '' });
  } catch {
    /* ignore */
  }
  const hadPending = !!pendingSave;
  setMsg(hadPending ? '授权成功，正在继续上次保存…' : '授权成功，现在可以回到 X 页面保存推文了。');
  if (hadPending) await retryPending({ silent: true });
  await refresh();
  if (hadPending && lastSave && lastSave.ok) setMsg(`已保存到 ${lastSave.folderName}/${lastSave.mdName}`);
});

$('#btn-retry').addEventListener('click', async () => {
  await retryPending();
  await refresh();
  if (lastSave && lastSave.ok) setMsg(`已保存到 ${lastSave.folderName}/${lastSave.mdName}`);
});

$('#btn-options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

$('#btn-open-feishu').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') + '#feishu' });
  window.close();
});

$('#btn-feishu-flush').addEventListener('click', async () => {
  const btn = $('#btn-feishu-flush');
  if (btn) btn.disabled = true;
  setMsg('正在重试飞书队列…');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'FEISHU_FLUSH' });
    if (res && res.ok) setMsg(res.total ? `飞书队列已清空：成功同步 ${res.synced} 条` : '飞书队列为空');
    else if (res && res.errorCode === 'FEISHU_DISABLED') setMsg('飞书同步未启用：请先在设置页开启');
    else if (res) {
      setMsg(`飞书同步：成功 ${res.synced || 0} 条，仍有 ${res.remaining != null ? res.remaining : '—'} 条待重试${res.error ? `（${res.error}）` : ''}`);
    }
  } catch (err) {
    setMsg(`重试失败：${err && err.message ? err.message : err}`);
  } finally {
    if (btn) btn.disabled = false;
    await refreshFeishu();
  }
});

$('#btn-probe').addEventListener('click', async () => {
  if ($('#ver')) $('#ver').textContent = '';
  await probeActivePage();
  renderDiag();
});

$('#btn-copy-diag').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(diagText(true));
    setMsg('诊断信息已复制到剪贴板，可直接粘贴反馈。');
  } catch (err) {
    setMsg(`复制失败：${err && err.message ? err.message : err}`);
  }
});

// ---------- 导出诊断样本（含最近拦截到的 GraphQL 原始响应 + DOM 结构） ----------
async function captureSamplesFromTab(tabId) {
  let resp = null;
  try {
    resp = await chrome.tabs.sendMessage(tabId, { type: 'CAPTURE_SAMPLES' });
  } catch (err) {
    resp = {
      ok: false,
      error: `内容脚本未响应（请在 chrome://extensions 重新加载扩展后刷新 X 页面）：${err && err.message ? err.message : err}`,
      items: [],
    };
  }
  return resp || { ok: false, error: '内容脚本无返回', items: [] };
}

$('#btn-export').addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !/^https:\/\/(x|twitter)\.com\//.test(tab.url || '')) {
      setMsg('请先切到 X 标签页（推文详情页）再导出样本。');
      return;
    }
    const capture = await captureSamplesFromTab(tab.id);
    let feishuStatus = null;
    try {
      feishuStatus = await chrome.runtime.sendMessage({ type: 'FEISHU_STATUS' });
    } catch (err) {
      feishuStatus = { ok: false, error: String(err && err.message ? err.message : err) };
    }
    const localAll = await chrome.storage.local.get(['lastSave', 'settings', 'feishuQueue', 'lastFeishu']);
    const lastSaveSummary = localAll.lastSave ? (({ markdown, ...rest }) => rest)(localAll.lastSave) : null;
    const st = localAll.settings && typeof localAll.settings === 'object' ? localAll.settings : {};
    const settingsSummary = {
      feishuEnabled: st.feishuEnabled === true,
      feishuAppId: st.feishuAppId || '',
      hasFeishuAppSecret: !!st.feishuAppSecret,
      feishuAppToken: st.feishuAppToken || '',
      feishuTableId: st.feishuTableId || '',
      feishuRetries: st.feishuRetries,
      feishuDateMode: st.feishuDateMode || '',
      feishuApiBase: st.feishuApiBase || '',
      feishuFieldMap: st.feishuFieldMap || null,
    };
    const payload = {
      exportedAt: new Date().toISOString(),
      version: chrome.runtime.getManifest().version,
      pageUrl: tab.url,
      probe: probeInfo,
      contentDiag,
      capture,
      feishuStatus,
      lastSaveSummary,
      settingsSummary,
      feishuQueue: Array.isArray(localAll.feishuQueue) ? localAll.feishuQueue : [],
      lastFeishu: localAll.lastFeishu || null,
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
    setMsg(
      `已导出诊断样本（JSON 已下载）：GraphQL 原始响应 ${(capture.items || []).length} 条，含飞书配置/最近同步状态与队列${capture.ok === false && capture.error ? `，注意：${capture.error}` : ''}`
    );
  } catch (err) {
    setMsg(`导出失败：${err && err.message ? err.message : err}`);
  }
});

(async () => {
  await readState();
  if ($('#ver')) $('#ver').textContent = `v${chrome.runtime.getManifest().version}`;
  if (!AUTH_MODE) await probeActivePage();
  await refresh();
  if (AUTH_MODE) {
    if (rootHandle && rootPerm !== 'granted') setMsg('请点击上方「恢复授权并继续保存」，授权后会自动继续保存刚才那条推文。');
    else if (pendingSave) setMsg('目录已授权，正在继续上次的保存…');
  }
})().catch((err) => setMsg(`初始化失败：${err && err.message ? err.message : err}`));
