// 隔离世界 content script：
//  1) 每条推文注入清晰可见的蓝色实心「存 MD」按钮（操作栏放不下时自动改挂到推文末尾）；
//  2) 页面右下角常驻一个悬浮「保存为 Markdown」按钮（状态页存当前主推文；时间线存最靠近视口中心的推文），
//     保证无论 X 的 DOM 怎么改版，保存入口都足够显眼、可点；
//  3) 优先用拦截桥缓存的 GraphQL 数据，没有时用 DOM 兜底（适配新版 X 无 data-testid / 无 time / 中文 aria-label）；
//  4) 保存结果、授权引导、失败原因在页内右下角用气泡提示。
(() => {
  if (window.__XSAVER_CONTENT__) return;
  window.__XSAVER_CONTENT__ = true;

  const BTN_ATTR = 'data-xsaver-btn';
  const MAX_CACHE = 120;
  const tweets = new Map(); // tweetId -> raw GraphQL tweet result（来自 bridge）
  const articles = new Map(); // articleId -> raw ArticleEntity（带完整 content_state/plain_text，来自 bridge）

  // ---------- 自诊断（供 popup 显示：脚本是否在页面运行、匹配到多少推文/按钮） ----------
  const diag = {
    loaded: true,
    version: '',
    at: Date.now(),
    url: location.href,
    articles: 0,
    injected: 0,
    noInfo: 0,
    rootMethod: 'none',
    methods: {},
    cache: 0,
    articleCache: 0,
    bridge: null,
    fab: false,
    lastError: null,
  };
  try {
    diag.version = chrome.runtime.getManifest().version;
  } catch {
    /* ignore */
  }
  try {
    document.documentElement.setAttribute('data-xsaver-content', '1');
  } catch {
    /* ignore */
  }

  let diagTimer = null;
  let lastDiagKey = '';
  function diagKey() {
    return [diag.articles, diag.injected, diag.noInfo, diag.cache, diag.articleCache, diag.rootMethod, diag.fab, diag.lastError || '', JSON.stringify(diag.methods), JSON.stringify(diag.bridge)].join('|');
  }
  function sendDiagNow() {
    try {
      const payload = { type: 'CONTENT_DIAG', diag: { ...diag, at: Date.now() } };
      const p = chrome.runtime.sendMessage(payload);
      if (p && typeof p.catch === 'function') {
        // 发送失败（后台未就绪/上下文失效）时清空 key，下一次扫描会重发
        p.catch(() => {
          lastDiagKey = '';
        });
      }
    } catch {
      /* 扩展已重载时上下文会失效，忽略 */
    }
  }
  function reportDiag() {
    const key = diagKey();
    if (key === lastDiagKey) return;
    lastDiagKey = key;
    diag.at = Date.now();
    if (diagTimer) clearTimeout(diagTimer);
    diagTimer = setTimeout(() => {
      diagTimer = null;
      sendDiagNow();
    }, 250);
  }
  window.addEventListener('pagehide', () => {
    try {
      document.documentElement.removeAttribute('data-xsaver-content');
    } catch {
      /* ignore */
    }
  });

  // ---------- bridge 数据同步 ----------
  function remember(id, result) {
    if (tweets.has(id)) tweets.delete(id);
    tweets.set(id, result);
    while (tweets.size > MAX_CACHE) tweets.delete(tweets.keys().next().value);
    diag.cache = tweets.size;
  }
  function rememberArticle(id, result) {
    if (articles.has(id)) articles.delete(id);
    articles.set(id, result);
    while (articles.size > 30) articles.delete(articles.keys().next().value);
    diag.articleCache = articles.size;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__xsaver !== true || data.dir !== 'b2c') return;
    if (data.kind === 'tweet' && data.tweetId && data.result) {
      remember(String(data.tweetId), data.result);
      reportDiag();
    } else if (data.kind === 'article' && data.articleId && data.result) {
      rememberArticle(String(data.articleId), data.result);
      reportDiag();
    } else if (data.kind === 'hello-reply' && Array.isArray(data.items)) {
      for (const it of data.items) if (it && it.tweetId && it.result) remember(String(it.tweetId), it.result);
      if (Array.isArray(data.articles)) {
        for (const it of data.articles) if (it && it.articleId && it.result) rememberArticle(String(it.articleId), it.result);
      }
      reportDiag();
    } else if (data.kind === 'bridge-stats' && data.stats) {
      diag.bridge = data.stats;
      reportDiag();
    }
  });

  function sendHello() {
    try {
      window.postMessage({ __xsaver: true, dir: 'c2b', kind: 'hello' }, '*');
    } catch {
      /* ignore */
    }
  }

  // ---------- 按钮样式与状态（实心蓝底白字，保证在浅色/深色页面上都清晰） ----------
  const LABELS = {
    idle: '存 MD',
    saving: '保存中…',
    done: '✓ 已存',
    partial: '⚠ 部分',
    auth: '⚠ 授权',
    error: '✗ 失败',
  };
  const STATE_COLORS = {
    idle: '#1d9bf0',
    saving: '#8ecdf8',
    done: '#00ba7c',
    partial: '#ff9f0a',
    auth: '#ff7a00',
    error: '#f4212e',
  };
  const INLINE_CSS = [
    'display:inline-flex',
    'align-items:center',
    'justify-content:center',
    'height:32px',
    'min-width:60px',
    'padding:0 12px',
    'border:none',
    'border-radius:9999px',
    'background:#1d9bf0',
    'color:#fff',
    'cursor:pointer',
    'font-weight:700',
    'font-size:13px',
    'line-height:1',
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif',
    'white-space:nowrap',
    'box-shadow:0 2px 8px rgba(29,155,240,0.35)',
    'transition:filter .15s ease,background-color .15s ease,transform .1s ease',
  ].join(';');

  function setState(btn, state, titleMsg) {
    const s = LABELS[state] ? state : 'idle';
    btn.dataset.state = s;
    btn.textContent = LABELS[s] || LABELS.idle;
    btn.title = titleMsg || '保存为 Markdown 到本地（X Saver）';
    btn.setAttribute('aria-label', btn.title);
    btn.disabled = s === 'saving';
    btn.style.background = STATE_COLORS[s] || STATE_COLORS.idle;
    btn.style.color = '#fff';
    btn.style.opacity = s === 'saving' ? '0.9' : '1';
    btn.style.cursor = s === 'saving' ? 'progress' : 'pointer';
  }

  function createButton() {
    const wrap = document.createElement('div');
    wrap.setAttribute('data-xsaver-wrap', '1');
    wrap.style.cssText = 'display:flex;align-items:center;justify-content:center;margin-left:2px;';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute(BTN_ATTR, '1');
    btn.style.cssText = INLINE_CSS;
    setState(btn, 'idle');
    btn.addEventListener('mouseenter', () => {
      if (btn.dataset.state === 'saving') return;
      btn.style.filter = 'brightness(0.9)';
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.filter = '';
    });
    for (const evt of ['mousedown', 'pointerdown', 'mouseup', 'pointerup']) {
      btn.addEventListener(evt, (ev) => ev.stopPropagation());
    }
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      onSaveClick(btn);
    });
    wrap.appendChild(btn);
    return wrap;
  }

  // ---------- 从 article DOM 解析（适配无 data-testid / 无 <time> 的新版 X 页面） ----------
  function pageStatusInfo() {
    const m = location.pathname.match(/^\/([^/]+)\/status\/(\d+)/);
    if (!m) return null;
    const handle = m[1];
    return {
      handle,
      id: m[2],
      url: handle === 'i' ? `https://x.com/i/status/${m[2]}` : `https://x.com/${handle}/status/${m[2]}`,
    };
  }

  // 页面里是否出现了 X Article 阅读区（新版部分 Article 直接挂在 /<user>/status/<id> 下）
  function isArticleReaderPresent() {
    try {
      if (document.querySelector('[data-testid="twitterArticleReadView"], [data-testid="twitterArticleRichTextView"], [data-testid="twitter-article-title"]')) return true;
      const blocks = document.querySelectorAll('[class*="longform-"]');
      if (blocks.length >= 2) return true;
    } catch {
      /* ignore */
    }
    return false;
  }

  // X Article（长文页面）：x.com/<user>/article/<id>、x.com/i/article/<id>，或带文章阅读区的 /<user>/status/<id>
  function pageArticleInfo() {
    const m = location.pathname.match(/^\/([^/]+)\/article\/(\d+)/i);
    if (m) {
      const handle = m[1];
      return {
        handle,
        id: m[2],
        articleId: m[2],
        url: handle === 'i' ? `https://x.com/i/article/${m[2]}` : `https://x.com/${handle}/article/${m[2]}`,
        kind: 'article',
      };
    }
    if (isArticleReaderPresent()) {
      const s = pageStatusInfo();
      if (s) return { handle: s.handle, id: s.id, url: s.url, kind: 'article', articleFromStatus: true };
    }
    return null;
  }

  // 元素与容器处于同一条推文范围（排除嵌套推文里的元素；非 article 容器如改版卡片不受限）
  function isOwned(el, root) {
    const scope = root && typeof root.closest === 'function' ? root.closest('article') : null;
    if (!scope) return true;
    const owner = el && typeof el.closest === 'function' ? el.closest('article') : null;
    return !owner || owner === scope;
  }

  function collectStatusRefs(article) {
    const refs = [];
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      if (!isOwned(a, article)) continue;
      let u;
      try {
        u = new URL(a.getAttribute('href') || '', location.origin);
      } catch {
        continue;
      }
      if (!/(^|\.)(x|twitter)\.com$/i.test(u.hostname)) continue;
      const m = u.pathname.match(/^\/([^/]+)\/status\/(\d+)(?:\/([^/]+))?/);
      if (!m) continue;
      refs.push({ handle: m[1], id: m[2], suffix: m[3] || '', exact: !m[3] });
    }
    return refs;
  }

  // 推文 ID 识别：状态页优先匹配地址栏推文 ID；否则按出现次数优先、再按精确永久链接
  function getArticleInfo(article) {
    if (article && typeof article.getAttribute === 'function' && article.getAttribute('data-xsaver-article-root') === '1') {
      return pageArticleInfo();
    }
    const refs = collectStatusRefs(article);
    const page = pageStatusInfo();
    if (refs.length) {
      const byId = new Map();
      for (const r of refs) {
        const e = byId.get(r.id) || { id: r.id, handle: r.handle, count: 0, exact: 0 };
        e.count += 1;
        if (r.exact) {
          e.exact += 1;
          if (r.handle !== 'i') e.handle = r.handle;
        } else if (e.handle === 'i' && r.handle !== 'i') {
          e.handle = r.handle;
        }
        byId.set(r.id, e);
      }
      let best = null;
      if (page && byId.has(page.id) && (byId.size === 1 || byId.get(page.id).count >= 2)) {
        best = byId.get(page.id);
        if (best.handle === 'i' && page.handle !== 'i') best.handle = page.handle;
      }
      if (!best) best = [...byId.values()].sort((a, b) => b.count - a.count || b.exact - a.exact || Number(b.id) - Number(a.id))[0];
      const handle = best.handle;
      return {
        handle,
        id: best.id,
        url: handle === 'i' ? `https://x.com/i/status/${best.id}` : `https://x.com/${handle}/status/${best.id}`,
      };
    }
    // 状态页兜底：主推文在 DOM 里没有自身状态链接时（新版 X 常见），用地址栏的推文 ID
    if (page) {
      return {
        handle: page.handle,
        id: page.id,
        url: page.handle === 'i' ? `https://x.com/i/status/${page.id}` : `https://x.com/${page.handle}/status/${page.id}`,
      };
    }
    return null;
  }

  // ---------- 操作栏 / 推文容器识别（对 X 改版尽量宽容：testid、role、aria-label 多路识别） ----------
  function actionKindOf(el) {
    if (!el || !el.getAttribute) return null;
    if (el.closest && el.closest('[data-xsaver-wrap]')) return null;
    const tid = (el.getAttribute('data-testid') || '').toLowerCase();
    const aria = (el.getAttribute('aria-label') || el.textContent || '').trim().toLowerCase();
    if (tid === 'reply' || tid === 'unreply' || /reply|回复/.test(aria)) return 'reply';
    if (tid === 'retweet' || tid === 'unretweet' || /repost|retweet|转帖|转发/.test(aria)) return 'retweet';
    if (tid === 'like' || tid === 'unlike' || /like|喜欢|赞/.test(aria)) return 'like';
    if (tid === 'bookmark' || tid === 'removebookmark' || /bookmark|书签|收藏/.test(aria)) return 'bookmark';
    return null;
  }

  function actionKinds(root) {
    const kinds = new Set();
    if (!root || !root.querySelectorAll) return kinds;
    for (const el of root.querySelectorAll('button, [role="button"]')) {
      if (!isOwned(el, root)) continue;
      const k = actionKindOf(el);
      if (k) kinds.add(k);
      if (kinds.size >= 4) break;
    }
    return kinds;
  }

  function hasTimestampLink(root) {
    for (const a of root.querySelectorAll('a[href*="/status/"]')) {
      if (a.querySelector('time')) return true;
    }
    return false;
  }

  // 推文容器：① article[data-testid=tweet] → ② 任意 article（含时间戳链接或 ≥3 类互动按钮）→ ③ 从状态链接向上爬
  function collectTweetRoots() {
    const roots = [];
    const push = (el) => {
      if (el && !roots.includes(el)) roots.push(el);
    };
    const classic = document.querySelectorAll('article[data-testid="tweet"]');
    if (classic.length) {
      for (const a of classic) push(a);
      diag.rootMethod = 'testid';
      return roots;
    }
    for (const a of document.querySelectorAll('article')) {
      if (hasTimestampLink(a) || actionKinds(a).size >= 3) push(a);
    }
    if (roots.length) {
      diag.rootMethod = 'article';
      return roots;
    }
    for (const link of document.querySelectorAll('a[href*="/status/"]')) {
      let parent = link.parentElement;
      let depth = 0;
      while (parent && parent !== document.body && parent !== document.documentElement && depth++ < 16) {
        if (actionKinds(parent).size >= 2) {
          push(parent);
          break;
        }
        parent = parent.parentElement;
      }
    }
    diag.rootMethod = roots.length ? 'anchor' : 'none';
    return roots;
  }

  // 操作栏容器：role=group（含 ≥2 类互动按钮）→ 从任一互动按钮向上爬找最近含 ≥2 类互动控件的容器
  function findActionBar(root) {
    let best = null;
    let bestScore = 0;
    for (const g of root.querySelectorAll('[role="group"]')) {
      if (!isOwned(g, root)) continue;
      const s = actionKinds(g).size;
      if (s > bestScore) {
        best = g;
        bestScore = s;
      }
    }
    if (best && bestScore >= 2) return { el: best, method: 'group' };
    for (const b of root.querySelectorAll('button, [role="button"]')) {
      if (!isOwned(b, root)) continue;
      if (!actionKindOf(b)) continue;
      let n = b.parentElement;
      let depth = 0;
      while (n && depth++ < 10) {
        if (actionKinds(n).size >= 2) return { el: n, method: 'climb' };
        if (n === root) break;
        n = n.parentElement;
      }
    }
    return null;
  }

  function parseLooseCount(text) {
    const m = String(text || '').match(/(\d[\d,.]*)\s*([kKmM万wW]?)/);
    if (!m) return 0;
    let n = Number(m[1].replace(/,/g, ''));
    if (!Number.isFinite(n)) return 0;
    const suffix = m[2].toLowerCase();
    if (suffix === 'k') n *= 1000;
    else if (suffix === 'm') n *= 1e6;
    else if (suffix === '万' || suffix === 'w') n *= 10000;
    return Math.round(n);
  }

  function origDomUrl(url) {
    try {
      const u = new URL(url);
      if (/(^|\.)twimg\.com$/i.test(u.hostname)) {
        u.searchParams.set('name', 'orig');
        // 视频封面缩略图常为 format=webp&name=medium；webp 没有 orig 尺寸，换成 name=orig 会 404
        if ((u.searchParams.get('format') || '').toLowerCase() === 'webp') u.searchParams.set('format', 'jpg');
      }
      return u.toString();
    } catch {
      return url;
    }
  }

  // 作者名清洗：去掉 @handle / 认证标记 / 分隔符，保留中文或含空格昵称的完整名字
  function cleanAuthorText(raw, handle) {
    let s = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    const at = `@${handle}`;
    const idx = s.indexOf(at);
    if (idx > 0) s = s.slice(0, idx);
    else if (idx === 0) s = '';
    s = s.replace(/@[A-Za-z0-9_]+/g, ' ');
    s = s.replace(/认证账号|已验证账号|Verified account/gi, ' ');
    s = s.replace(/[·•|]/g, ' ');
    s = s.replace(/\s+/g, ' ').trim();
    if (!s || s.length > 40) return '';
    return s;
  }

  function findAuthorName(article, handle) {
    const atText = `@${handle}`;
    for (const a of article.querySelectorAll('a[href]')) {
      if (!isOwned(a, article)) continue;
      let path = a.getAttribute('href') || '';
      try {
        path = new URL(path, location.origin).pathname;
      } catch {
        /* ignore */
      }
      if (path !== `/${handle}`) continue;
      // ① 链接内的 span 通常是「昵称」「@handle」两段
      for (const sp of a.querySelectorAll('span')) {
        const t = (sp.textContent || '').trim();
        if (!t || t.startsWith('@')) continue;
        const name = cleanAuthorText(t, handle);
        if (name) return name;
      }
      // ② 整个链接文本「昵称 @handle 认证账号」
      const name = cleanAuthorText(a.innerText || a.textContent || '', handle);
      if (name) return name;
    }
    // ③ 从正文首行 "Name @handle" 推导
    const firstLine = String(article.innerText || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
    const idx = firstLine.indexOf(atText);
    if (idx > 0) {
      const pre = cleanAuthorText(firstLine.slice(0, idx), handle);
      if (pre) return pre;
    }
    return '';
  }

  // 发布时间文字 → ISO（新版 X 没有 <time>，页面显示为 "20:31 · 2026年12月21日" 或 "8:31 PM · Dec 21, 2026"）
  const EN_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  function toIsoLocal(y, mo, d, h, mi) {
    const dt = new Date(y, mo - 1, d, h, mi, 0, 0);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  function parsePublishedText(input) {
    const s = String(input || '').replace(/\s+/g, ' ').trim();
    if (!s) return null;
    let m = s.match(/(上午|下午|凌晨|晚上|中午)?\s*(\d{1,2}):(\d{2})\s*[·•]\s*(\d{4})年(\d{1,2})月(\d{1,2})日/);
    if (m) {
      let h = Number(m[2]);
      if ((m[1] === '下午' || m[1] === '晚上') && h < 12) h += 12;
      if (m[1] === '凌晨' && h === 12) h = 0;
      const iso = toIsoLocal(Number(m[4]), Number(m[5]), Number(m[6]), h, Number(m[3]));
      if (iso) return iso;
    }
    m = s.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
    if (m) {
      const iso = toIsoLocal(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0);
      if (iso) return iso;
    }
    m = s.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?\s*[·•]\s*([A-Za-z]{3,9})\.?\s+(\d{1,2}),\s*(\d{4})/i);
    if (m) {
      const mo = EN_MONTHS[(m[4] || '').slice(0, 3).toLowerCase()];
      if (mo) {
        let h = Number(m[1]);
        const ap = (m[3] || '').toUpperCase();
        if (ap === 'PM' && h < 12) h += 12;
        if (ap === 'AM' && h === 12) h = 0;
        const iso = toIsoLocal(Number(m[6]), mo, Number(m[5]), h, Number(m[2]));
        if (iso) return iso;
      }
    }
    m = s.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),\s*(\d{4})/);
    if (m) {
      const mo = EN_MONTHS[(m[1] || '').slice(0, 3).toLowerCase()];
      if (mo) {
        const iso = toIsoLocal(Number(m[3]), mo, Number(m[2]), 0, 0);
        if (iso) return iso;
      }
    }
    return null;
  }

  function parsePublishedFromArticle(article) {
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      if (!isOwned(a, article)) continue;
      const t = (a.innerText || a.textContent || '').trim();
      if (!t) continue;
      const iso = parsePublishedText(t);
      if (iso) return iso;
    }
    return parsePublishedText(String(article.innerText || ''));
  }

  function pickTweetText(article) {
    const old = article.querySelector('[data-testid="tweetText"]');
    if (old) return (old.innerText || old.textContent || '').trim();
    // 新版 X 去掉了 testid，但推文正文节点仍带 lang="xx"
    for (const el of article.querySelectorAll('[lang]')) {
      if (!isOwned(el, article)) continue;
      if (el.closest('[data-xsaver-wrap]')) continue;
      if (el.querySelector('button, [role="button"]')) continue;
      const t = (el.innerText || el.textContent || '').trim();
      if (t) return t;
    }
    // 最后退化：从整块 innerText 去掉首行（作者/账号）与按钮/数字噪音
    let lines = String(article.innerText || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((l) => !/^(存 MD|保存中…|✓ 已存|⚠ 部分|⚠ 授权|✗ 失败|保存为 Markdown)/.test(l));
    if (lines.length) {
      lines.shift();
      lines = lines.filter(
        (l) => !/^\d+[万千kKmM]?$/.test(l) && !/^(回复|转帖|转发|点赞|喜欢|书签|收藏|查看|Replies|Reposts|Likes|Bookmarks)$/.test(l)
      );
      return lines.join('\n').trim();
    }
    return '';
  }

  function extractDomMedia(article) {
    const out = [];
    const seen = new Set();
    const pushPhoto = (url, alt) => {
      if (!url || !/^https?:/i.test(url)) return;
      if (/profile_images|emoji|abs\.twimg\.com/i.test(url)) return;
      const clean = origDomUrl(url);
      if (seen.has(clean)) return;
      seen.add(clean);
      out.push({ kind: 'photo', url: clean, alt: alt || '' });
    };
    // 图片：优先 X 的 /photo/N 图片链接
    for (const a of article.querySelectorAll('a[href*="/photo/"]')) {
      if (!isOwned(a, article)) continue;
      for (const img of a.querySelectorAll('img')) {
        pushPhoto(img.currentSrc || img.getAttribute('src') || img.src || '', img.getAttribute('alt') || '');
      }
    }
    for (const img of article.querySelectorAll('[data-testid="tweetPhoto"] img, img[src*="/media/"]')) {
      if (!isOwned(img, article)) continue;
      pushPhoto(img.currentSrc || img.getAttribute('src') || img.src || '', img.getAttribute('alt') || '');
    }
    // 视频：DOM 兜底只拿可直接访问的 mp4 源与封面；拿不到时保存封面并记录原帖链接
    for (const v of article.querySelectorAll('video')) {
      if (!isOwned(v, article)) continue;
      const poster = v.getAttribute('poster') || '';
      let src = v.currentSrc || v.getAttribute('src') || '';
      if (!/^https?:/i.test(src)) {
        const so = v.querySelector('source[src]');
        if (so && /^https?:/i.test(so.getAttribute('src') || '')) src = so.getAttribute('src') || '';
      }
      const httpSrc = /^https?:/i.test(src) ? src : null;
      const httpPoster = poster && /^https?:/i.test(poster) ? poster : null;
      if (!httpSrc && !httpPoster) continue;
      const key = httpSrc || httpPoster;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: 'video', url: httpSrc, poster: httpPoster, alt: '' });
    }
    return out;
  }

  function extractDom(article, info) {
    let handle = info.handle;
    let author = '';
    const userNameEl = article.querySelector('[data-testid="User-Name"]');
    if (userNameEl) {
      const spans = [...userNameEl.querySelectorAll('span')]
        .map((s) => (s.textContent || '').trim())
        .filter(Boolean);
      const at = spans.find((t) => t.startsWith('@'));
      if (at) handle = at.slice(1);
      const name = spans.find((t) => !t.startsWith('@') && t !== '·' && !/^\d+[smhd]$/.test(t));
      if (name) author = name;
    }
    if (!author) author = findAuthorName(article, handle);

    const text = pickTweetText(article);
    let publishedAt = null;
    const timeEl = article.querySelector('time[datetime], time');
    if (timeEl && timeEl.getAttribute('datetime')) publishedAt = timeEl.getAttribute('datetime');
    if (!publishedAt) publishedAt = parsePublishedFromArticle(article);

    const media = extractDomMedia(article);

    const stats = { replies: 0, retweets: 0, likes: 0, bookmarks: 0, views: 0 };
    const statKey = { reply: 'replies', retweet: 'retweets', like: 'likes', bookmark: 'bookmarks' };
    for (const el of article.querySelectorAll('button, [role="button"]')) {
      if (!isOwned(el, article)) continue;
      if (el.closest('[data-xsaver-wrap]') || el.hasAttribute(BTN_ATTR)) continue;
      const kind = actionKindOf(el);
      if (!kind || !statKey[kind]) continue;
      const label = el.getAttribute('aria-label') || el.textContent || '';
      const n = parseLooseCount(label);
      if (n > 0) stats[statKey[kind]] = Math.max(stats[statKey[kind]], n);
    }
    const analytics = article.querySelector('a[href*="/analytics"]');
    if (analytics && isOwned(analytics, article)) {
      stats.views = parseLooseCount(analytics.getAttribute('aria-label') || analytics.textContent || '');
    }

    return { id: info.id, url: info.url, handle, author, text, publishedAt, media, stats };
  }

  // ---------- X Article 独立阅读页（x.com/<user>/article/<id>，结构与推文不同） ----------
  function findArticleRoot() {
    const read = document.querySelector('[data-testid="twitterArticleReadView"]');
    if (read) return read;
    const rich = document.querySelector('[data-testid="twitterArticleRichTextView"]');
    if (rich) return rich;
    const title = document.querySelector('[data-testid="twitter-article-title"]');
    if (title) {
      let n = title;
      for (let i = 0; i < 10 && n && n !== document.body; i++) {
        try {
          if (n.querySelector && (n.querySelector('[class*="longform-"]') || n.querySelectorAll('p').length >= 2)) return n;
        } catch {
          /* ignore */
        }
        n = n.parentElement;
      }
      return title.parentElement || title;
    }
    // 没有阅读区 testid 时：用 longform 正文块的首尾找最近公共容器
    try {
      const blocks = [...document.querySelectorAll('[class*="longform-"]')].filter((el) => {
        const cls = typeof el.className === 'string' ? el.className : '';
        return /(^|\s)longform-/.test(cls) && !(el.closest && el.closest('[data-xsaver-wrap]'));
      });
      if (blocks.length) {
        const last = blocks[blocks.length - 1];
        let n = blocks[0].parentElement;
        for (let i = 0; n && n !== document.body && i < 16; i++) {
          if (n.contains(last)) return n;
          n = n.parentElement;
        }
        return blocks[0].parentElement || blocks[0];
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  function articleInlineMd(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') return ' ';
    if (tag === 'img' || tag === 'svg' || tag === 'button' || tag === 'script' || tag === 'style' || tag === 'noscript') return '';
    let inner = '';
    for (const c of node.childNodes) inner += articleInlineMd(c);
    if (tag === 'strong' || tag === 'b') {
      const t = inner.trim();
      return t ? `**${t}**` : '';
    }
    if (tag === 'em' || tag === 'i') {
      const t = inner.trim();
      return t ? `*${t}*` : '';
    }
    if (tag === 'code') {
      const t = inner.trim();
      return t ? `\`${t}\`` : '';
    }
    if (tag === 'del' || tag === 's') {
      const t = inner.trim();
      return t ? `~~${t}~~` : '';
    }
    if (tag === 'a') {
      const t = inner.trim();
      if (!t) return '';
      let href = node.getAttribute('href') || '';
      try {
        href = new URL(href, location.origin).toString();
      } catch {
        /* ignore */
      }
      if (/^https?:\/\//i.test(href) && href.replace(/\/+$/, '') !== t.replace(/\/+$/, '')) return `[${t}](${href})`;
      return t;
    }
    return inner;
  }

  function articleBlockPlain(el) {
    return String(articleInlineMd(el) || '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function articleKindOf(el) {
    const cls = typeof el.className === 'string' ? el.className : '';
    let m = cls.match(/longform-(header-one|header-two|header-three|header-four|blockquote|unordered-list-item|ordered-list-item|code-block|atomic)/);
    if (m) return m[1];
    // Draft.js data-block 容器的样式类可能挂在内部节点上
    const innerCls = el.querySelector && el.querySelector('[class*="longform-"]');
    if (innerCls) {
      m = (typeof innerCls.className === 'string' ? innerCls.className : '').match(
        /longform-(header-one|header-two|header-three|header-four|blockquote|unordered-list-item|ordered-list-item|code-block|atomic)/
      );
      if (m) return m[1];
    }
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'h1') return 'header-one';
    if (tag === 'h2') return 'header-two';
    if (tag === 'h3' || tag === 'h4') return 'header-three';
    if (tag === 'blockquote') return 'blockquote';
    if (tag === 'pre') return 'code-block';
    if (tag === 'li') {
      const p = el.parentElement;
      return p && p.tagName && p.tagName.toLowerCase() === 'ol' ? 'ordered-list-item' : 'unordered-list-item';
    }
    return 'unstyled';
  }

  function articleBlockToMd(el) {
    const kind = articleKindOf(el);
    if (kind === 'atomic') return '';
    if (kind === 'code-block') {
      const raw = String(el.innerText || el.textContent || '').replace(/\u00a0/g, ' ').trim();
      return raw ? `\`\`\`\n${raw}\n\`\`\`` : '';
    }
    const text = articleBlockPlain(el);
    if (!text) return '';
    if (kind === 'header-one') return `# ${text}`;
    if (kind === 'header-two') return `## ${text}`;
    if (kind === 'header-three' || kind === 'header-four') return `### ${text}`;
    if (kind === 'blockquote') return `> ${text}`;
    if (kind === 'unordered-list-item') return `- ${text}`;
    if (kind === 'ordered-list-item') return `1. ${text}`;
    return text;
  }

  function collectArticleBlocks(root) {
    const inWrap = (el) => !!(el.closest && el.closest('[data-xsaver-wrap]'));
    const longform = [...root.querySelectorAll('[class*="longform-"]')].filter((el) => {
      const cls = typeof el.className === 'string' ? el.className : '';
      return /(^|\s)longform-/.test(cls) && !inWrap(el);
    });
    let blocks = longform.filter((el) => !longform.some((o) => o !== el && el.contains(o)));
    if (!blocks.length) blocks = longform;
    if (blocks.length === 1) {
      const dataBlocks = [...blocks[0].querySelectorAll('[data-block="true"]')];
      if (dataBlocks.length >= 2) blocks = dataBlocks;
    }
    if (blocks.length) {
      const seen = new Set();
      return blocks.filter((el) => {
        const key = el.getAttribute('data-offset-key') || '';
        if (!key) return true;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    // 兜底：没有 Draft.js 长文类名时按语义块遍历（取最内层块避免重复）
    return [...root.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, pre')].filter(
      (el) => !inWrap(el) && !el.querySelector('p, h1, h2, h3, h4, blockquote, pre')
    );
  }

  // 文章图片地址解析：X 的懒加载 img 常把 src 写成 data: 占位图，真实地址在 srcset / data-src / <picture><source> 里
  function articlePickHttpMedia(raw) {
    for (const part of String(raw || '').split(',')) {
      const u = part.trim().split(/\s+/)[0];
      if (/^https?:\/\//i.test(u) && /\/media\//i.test(u)) return u;
    }
    return '';
  }

  const ARTICLE_BG_RE = /url\(["']?(https?:\/\/[^"')]+\/media\/[^"')]+)["']?\)/i;

  function articleImgRealSrc(img) {
    if (!img) return '';
    for (const raw of [img.currentSrc || '', img.getAttribute('src') || '', img.getAttribute('data-src') || '', img.getAttribute('data-original') || '']) {
      if (/^https?:\/\//i.test(raw) && /\/media\//i.test(raw)) return raw;
    }
    let best = articlePickHttpMedia(img.getAttribute('srcset') || '');
    if (!best) {
      const pic = img.closest('picture');
      const sources = pic ? [...pic.querySelectorAll('source[srcset]')] : [];
      for (const s of sources) {
        best = articlePickHttpMedia(s.getAttribute('srcset') || '');
        if (best) break;
      }
    }
    if (!best) {
      const holders = [img, img.parentElement].filter(Boolean);
      for (const h of holders) {
        const m = String(h.getAttribute('style') || '').match(ARTICLE_BG_RE);
        if (m) {
          best = m[1];
          break;
        }
      }
    }
    return best || '';
  }

  function extractArticleMedia(root) {
    const out = [];
    const seen = new Set();
    const pushPhoto = (url, alt) => {
      if (!url || !/^https?:/i.test(url)) return;
      if (/profile_images|emoji|abs\.twimg\.com/i.test(url)) return;
      const clean = origDomUrl(url);
      if (seen.has(clean)) return;
      seen.add(clean);
      out.push({ kind: 'photo', url: clean, alt: alt || '' });
    };
    for (const img of root.querySelectorAll('img')) {
      if (img.closest('[data-xsaver-wrap]')) continue;
      const best = articleImgRealSrc(img);
      if (!best) continue;
      pushPhoto(best, img.getAttribute('alt') || '');
    }
    // 少数版式把正文图片画在 div 的 background-image 上
    for (const el of root.querySelectorAll('[style*="url("]')) {
      if (el.closest('[data-xsaver-wrap]')) continue;
      const m = String(el.getAttribute('style') || '').match(ARTICLE_BG_RE);
      if (m) pushPhoto(m[1], el.getAttribute('aria-label') || '');
    }
    for (const v of root.querySelectorAll('video')) {
      if (v.closest('[data-xsaver-wrap]')) continue;
      const poster = v.getAttribute('poster') || '';
      let src = v.currentSrc || v.getAttribute('src') || '';
      if (!/^https?:/i.test(src)) {
        const so = v.querySelector('source[src]');
        if (so && /^https?:/i.test(so.getAttribute('src') || '')) src = so.getAttribute('src') || '';
      }
      const httpSrc = /^https?:/i.test(src) ? src : null;
      const httpPoster = poster && /^https?:/i.test(poster) ? poster : null;
      if (!httpSrc && !httpPoster) continue;
      const key = httpSrc || httpPoster;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: 'video', url: httpSrc, poster: httpPoster, alt: '' });
    }
    return out;
  }

  function extractArticleDom(root, info) {
    let handle = info.handle;
    let author = '';
    const userNameEl = document.querySelector('[data-testid="User-Name"]');
    if (userNameEl) {
      const spans = [...userNameEl.querySelectorAll('span')].map((s) => (s.textContent || '').trim()).filter(Boolean);
      const at = spans.find((t) => t.startsWith('@'));
      if (at) handle = at.slice(1);
      const name = spans.find((t) => !t.startsWith('@') && t !== '·' && !/^\d+[smhd]$/.test(t));
      if (name) author = name;
    }
    if (!author) {
      try {
        author = findAuthorName(root, handle);
      } catch {
        author = '';
      }
    }

    const titleEl = document.querySelector('[data-testid="twitter-article-title"]') || root.querySelector('h1');
    const articleTitle = String((titleEl && (titleEl.innerText || titleEl.textContent)) || '').replace(/\s+/g, ' ').trim();

    const media = extractArticleMedia(root);
    media.forEach((m, i) => {
      if (!m.key) m.key = `dom${i + 1}`;
    });

    const blocks = collectArticleBlocks(root);
    const mdBlocks = [];
    // 与 mdBlocks 平行：记录每个 Markdown 块对应的 DOM 元素，供未匹配到原子块的图片按页面顺序定位
    const mdBlockEls = [];
    const pushMd = (md, el) => {
      mdBlocks.push(md);
      mdBlockEls.push(el || null);
    };
    let prevListKind = '';
    const mediaToken = (key) => `%%XSAVER_MEDIA:${key}%%`;
    const placedKeys = new Set();
    for (const el of blocks) {
      try {
        const kind = articleKindOf(el);
        // 原子块（正文图片 / 视频 / 嵌入内容）：在原文位置写入内联媒体占位符，由落盘阶段替换成 ![] / 视频链接
        if (kind === 'atomic') {
          const tokens = [];
          const pushToken = (key) => {
            if (!key) return;
            const t = mediaToken(key);
            if (!tokens.includes(t)) tokens.push(t);
            placedKeys.add(String(key));
          };
          const matchPhoto = (url) => {
            const clean = origDomUrl(url);
            const base = clean.split('?')[0];
            return media.find((m) => m.kind === 'photo' && (m.url === clean || m.url.split('?')[0] === base));
          };
          for (const img of el.querySelectorAll('img')) {
            const src = articleImgRealSrc(img);
            if (!src) continue;
            const hit = matchPhoto(src);
            if (hit) pushToken(hit.key);
          }
          for (const holder of [el, ...el.querySelectorAll('[style*="url("]')]) {
            const m = String(holder.getAttribute && holder.getAttribute('style') || '').match(ARTICLE_BG_RE);
            if (m) {
              const hit = matchPhoto(m[1]);
              if (hit) pushToken(hit.key);
            }
          }
          for (const v of el.querySelectorAll('video')) {
            let src = v.currentSrc || v.getAttribute('src') || '';
            if (!/^https?:/i.test(src)) {
              const so = v.querySelector('source[src]');
              if (so && /^https?:/i.test(so.getAttribute('src') || '')) src = so.getAttribute('src') || '';
            }
            const poster = v.getAttribute('poster') || '';
            const hit = media.find(
              (m) => m.kind === 'video' && ((m.url && src && m.url === src) || (m.poster && poster && m.poster === poster))
            );
            if (hit) pushToken(hit.key);
          }
          if (tokens.length) {
            pushMd(tokens.join('\n'), el);
            prevListKind = '';
          }
          continue;
        }
        const md = articleBlockToMd(el);
        if (!md) continue;
        const listKind = kind === 'unordered-list-item' || kind === 'ordered-list-item' ? kind : '';
        // 连续列表项合并为同一列表（单换行），避免每个条目之间多出空行
        if (listKind && listKind === prevListKind && mdBlocks.length) mdBlocks[mdBlocks.length - 1] += `\n${md}`;
        else pushMd(md, el);
        prevListKind = listKind;
      } catch {
        /* ignore */
      }
    }
    // 兜底：图片/视频不在 longform-atomic 块里时（X 版式改版、懒加载外层结构变化等），
    // 按媒体元素在页面 DOM 中相对各段落的先后顺序插入占位符，避免全部堆到文末。
    const unplaced = media.filter((m) => m.key && !placedKeys.has(String(m.key)));
    if (unplaced.length) {
      const findMediaEl = (m) => {
        if (m.kind === 'photo') {
          const want = origDomUrl(m.url || '');
          const wantBase = want.split('?')[0];
          for (const img of root.querySelectorAll('img')) {
            if (img.closest('[data-xsaver-wrap]')) continue;
            const src = origDomUrl(articleImgRealSrc(img) || '');
            if (src && (src === want || src.split('?')[0] === wantBase)) return img;
          }
          for (const el of root.querySelectorAll('[style*="url("]')) {
            if (el.closest('[data-xsaver-wrap]')) continue;
            const mm = String(el.getAttribute('style') || '').match(ARTICLE_BG_RE);
            if (mm && origDomUrl(mm[1]) === want) return el;
          }
          return null;
        }
        for (const v of root.querySelectorAll('video')) {
          if (v.closest('[data-xsaver-wrap]')) continue;
          let src = v.currentSrc || v.getAttribute('src') || '';
          if (!/^https?:/i.test(src)) {
            const so = v.querySelector('source[src]');
            if (so && /^https?:/i.test(so.getAttribute('src') || '')) src = so.getAttribute('src') || '';
          }
          const poster = v.getAttribute('poster') || '';
          if ((m.url && src && m.url === src) || (m.poster && poster && m.poster === poster)) return v;
        }
        return null;
      };
      const located = [];
      const tailKeys = [];
      for (const m of unplaced) {
        const el = findMediaEl(m);
        placedKeys.add(String(m.key));
        if (el) located.push({ token: mediaToken(m.key), el });
        else tailKeys.push(String(m.key));
      }
      located.sort((a, b) => (a.el === b.el ? 0 : a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      let minIdx = 0;
      for (const ins of located) {
        let idx = -1;
        for (let i = minIdx; i < mdBlockEls.length; i++) {
          const el = mdBlockEls[i];
          if (el && (ins.el.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) {
            idx = i;
            break;
          }
        }
        if (idx === -1) idx = mdBlocks.length;
        mdBlocks.splice(idx, 0, ins.token);
        mdBlockEls.splice(idx, 0, null);
        minIdx = idx + 1;
      }
      if (tailKeys.length) pushMd(tailKeys.map(mediaToken).join('\n'), null);
    }
    // 正文首块若与文章标题重复，去掉避免出现两个相同的一级标题
    if (mdBlocks.length && articleTitle && mdBlocks[0].replace(/^#+\s*/, '').trim() === articleTitle) {
      mdBlocks.shift();
      mdBlockEls.shift();
    }
    const text = mdBlocks.join('\n\n').trim();

    let publishedAt = null;
    const timeEl = document.querySelector('time[datetime]');
    if (timeEl) publishedAt = timeEl.getAttribute('datetime');
    if (!publishedAt) {
      try {
        publishedAt = parsePublishedText(String((document.body && document.body.innerText) || '').slice(0, 1500));
      } catch {
        publishedAt = null;
      }
    }

    const stats = { replies: 0, retweets: 0, likes: 0, bookmarks: 0, views: 0 };
    const statKey = { reply: 'replies', retweet: 'retweets', like: 'likes', bookmark: 'bookmarks' };
    for (const el of document.querySelectorAll('button, [role="button"]')) {
      if (el.closest('[data-xsaver-wrap]') || el.hasAttribute(BTN_ATTR)) continue;
      const kind = actionKindOf(el);
      if (!kind || !statKey[kind]) continue;
      const n = parseLooseCount(el.getAttribute('aria-label') || el.textContent || '');
      if (n > 0) stats[statKey[kind]] = Math.max(stats[statKey[kind]], n);
    }
    const analytics = document.querySelector('a[href*="/analytics"]');
    if (analytics) stats.views = parseLooseCount(analytics.getAttribute('aria-label') || analytics.textContent || '');

    return { id: info.id, url: info.url, handle, author, articleTitle, type: 'article', text, publishedAt, media, stats };
  }

  // ---------- 按钮注入 ----------
  // 只认属于当前容器的按钮（避免外层 article 把嵌套回复的按钮误当成自己的）
  function findOwnButton(article) {
    for (const b of article.querySelectorAll(`[${BTN_ATTR}="1"]`)) {
      if (b.closest('[data-xsaver-article-root="1"]') === article) return b;
      const owner = b.closest('article');
      if (!owner || owner === article) return b;
    }
    return null;
  }

  // 按钮与推文 ID 绑定：X 的 SPA 路由或 React 复用 DOM 后，旧推文的「✓ 已存」状态不能带到新推文上
  function syncButtonBinding(btn, info) {
    if (!btn || !info) return;
    const idStr = String(info.id);
    if (btn.dataset.xsaverId === idStr) return;
    btn.dataset.xsaverId = idStr;
    if (btn.dataset.busy === '1') return;
    setState(btn, 'idle');
  }

  function ensureButton(article) {
    const existing = findOwnButton(article);
    const info = getArticleInfo(article);
    if (existing) {
      syncButtonBinding(existing, info);
      return;
    }
    if (!info) {
      diag.noInfo += 1;
      return;
    }
    const wrap = createButton();
    const btn = wrap.firstElementChild || wrap;
    btn.dataset.xsaverId = String(info.id);
    article.setAttribute('data-xsaver-root', '1');
    const bar = findActionBar(article);
    let placed = false;
    if (bar) {
      bar.el.appendChild(wrap);
      // 操作栏已满时按钮可能被挤出容器/裁掉：检测到不可见就改挂到推文容器末尾单独一行
      try {
        // 量按钮本体：flex 容器可能把外层 wrap 压缩到 0，但按钮实际溢出被 overflow:hidden 裁掉
        const inner = wrap.firstElementChild || wrap;
        const br = inner.getBoundingClientRect();
        const ar = article.getBoundingClientRect();
        const barRect = bar.el.getBoundingClientRect();
        const clipped =
          br.width === 0 ||
          br.height === 0 ||
          br.left < ar.left - 1 ||
          br.right > ar.right + 1 ||
          (barRect.width > 0 && br.right > barRect.right + 1);
        if (!clipped) {
          placed = true;
          diag.methods[bar.method] = (diag.methods[bar.method] || 0) + 1;
        }
      } catch {
        placed = true;
        diag.methods[bar.method] = (diag.methods[bar.method] || 0) + 1;
      }
    }
    if (!placed) {
      wrap.style.marginTop = '10px';
      wrap.style.justifyContent = 'flex-start';
      article.appendChild(wrap);
      diag.methods.float = (diag.methods.float || 0) + 1;
    }
    diag.injected += 1;
  }

  // X Article 页：在正文容器顶部注入一个「存 MD」按钮（不依赖推文操作栏）
  function ensureArticleButton(root) {
    const info = getArticleInfo(root);
    const existing = findOwnButton(root);
    if (existing) {
      syncButtonBinding(existing, info);
      return;
    }
    if (!info) {
      diag.noInfo += 1;
      return;
    }
    const wrap = createButton();
    wrap.style.margin = '0 0 14px 0';
    wrap.style.justifyContent = 'flex-start';
    const btn = wrap.firstElementChild || wrap;
    btn.dataset.xsaverId = String(info.id);
    root.setAttribute('data-xsaver-article-root', '1');
    root.setAttribute('data-xsaver-root', '1');
    root.insertBefore(wrap, root.firstChild);
    diag.injected += 1;
    diag.methods.article = (diag.methods.article || 0) + 1;
  }

  function scan() {
    try {
      checkPathChange();
      const artInfo = pageArticleInfo();
      if (artInfo) {
        const artRoot = findArticleRoot();
        if (artRoot) {
          diag.rootMethod = artInfo.articleFromStatus ? 'article-status' : 'article-page';
          diag.articles = 1;
          if (artRoot.getAttribute('data-xsaver-article-root') !== '1') {
            artRoot.setAttribute('data-xsaver-article-root', '1');
            artRoot.setAttribute('data-xsaver-root', '1');
          }
          ensureArticleButton(artRoot);
          diag.url = location.href;
          diag.readyState = document.readyState;
          updateFabVisibility(true);
          reportDiag();
          return;
        }
      }
      const articles = collectTweetRoots();
      diag.articles = articles.length;
      for (const article of articles) {
        try {
          ensureButton(article);
        } catch (err) {
          diag.lastError = `inject: ${err && err.message ? err.message : err}`;
        }
      }
      diag.url = location.href;
      diag.readyState = document.readyState;
      updateFabVisibility(articles.length > 0 || !!pageStatusInfo());
      reportDiag();
    } catch (err) {
      diag.lastError = `scan: ${err && err.message ? err.message : err}`;
      reportDiag();
    }
  }

  // ---------- 悬浮保存按钮（Shadow DOM，页面右下角常驻，不依赖 React 管理的 DOM） ----------
  const FAB_HOST_ID = 'xsaver-fab-host';
  const FAB_LABELS = {
    idle: '保存为 Markdown',
    saving: '正在保存…',
    done: '已保存',
    partial: '部分成功',
    auth: '恢复授权并继续保存',
    error: '保存失败，点击重试',
  };
  const FAB_COLORS = {
    idle: '#1d9bf0',
    saving: '#6cbef5',
    done: '#00ba7c',
    partial: '#ff9f0a',
    auth: '#ff7a00',
    error: '#f4212e',
  };
  const fab = { host: null, btn: null, ic: null, txt: null, toast: null, toastTimer: null, state: 'idle', boundId: null, boundAt: 0 };

  function iconSvg(kind) {
    if (kind === 'spinner') {
      return '<svg class="sp" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/></svg>';
    }
    if (kind === 'check') {
      return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5l5 5L20 6.5"/></svg>';
    }
    if (kind === 'warn') {
      return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l10 18H2L12 3z"/><path d="M12 9v5"/><circle cx="12" cy="17.6" r="1" fill="currentColor" stroke="none"/></svg>';
    }
    if (kind === 'cross') {
      return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M6.5 10.5L12 16l5.5-5.5"/><path d="M4 20h16"/></svg>';
  }

  function ensureFab() {
    if (fab.host && fab.host.isConnected && fab.btn) return fab;
    let host = document.getElementById(FAB_HOST_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = FAB_HOST_ID;
      host.setAttribute('data-xsaver-host', '1');
      (document.documentElement || document.body).appendChild(host);
    }
    let root = host.shadowRoot;
    if (!root) {
      try {
        root = host.attachShadow({ mode: 'open' });
      } catch {
        return fab;
      }
    }
    root.innerHTML = [
      '<style>',
      ':host{all:initial}',
      '.wrap{position:fixed;right:20px;bottom:20px;z-index:2147483000;display:flex;flex-direction:column;align-items:flex-end;gap:10px;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}',
      '.toast{pointer-events:auto;display:none;max-width:360px;background:#0f1419;color:#fff;border:1px solid rgba(255,255,255,.14);font-size:13px;line-height:1.5;padding:10px 14px;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.32);white-space:pre-line;word-break:break-word}',
      '.toast.show{display:block}',
      '.toast.ok{border-left:4px solid #00ba7c}',
      '.toast.warn{border-left:4px solid #ff9f0a}',
      '.toast.err{border-left:4px solid #f4212e}',
      '.fab{pointer-events:auto;display:inline-flex;align-items:center;gap:8px;height:44px;padding:0 18px;border:none;border-radius:9999px;background:#1d9bf0;color:#fff;font-family:inherit;font-weight:700;font-size:14px;line-height:1;letter-spacing:.2px;cursor:pointer;box-shadow:0 8px 24px rgba(29,155,240,.45),0 2px 6px rgba(0,0,0,.18);transition:transform .12s ease,background-color .15s ease,box-shadow .15s ease}',
      '.fab:hover{filter:brightness(0.93);transform:translateY(-1px)}',
      '.fab:active{transform:translateY(0)}',
      '.fab:disabled{cursor:progress}',
      '.fab[data-state="saving"]{background:#6cbef5}',
      '.fab[data-state="done"]{background:#00ba7c;box-shadow:0 8px 24px rgba(0,186,124,.4),0 2px 6px rgba(0,0,0,.18)}',
      '.fab[data-state="partial"]{background:#ff9f0a;box-shadow:0 8px 24px rgba(255,159,10,.4),0 2px 6px rgba(0,0,0,.18)}',
      '.fab[data-state="auth"]{background:#ff7a00;box-shadow:0 8px 24px rgba(255,122,0,.45),0 2px 6px rgba(0,0,0,.18)}',
      '.fab[data-state="error"]{background:#f4212e;box-shadow:0 8px 24px rgba(244,33,46,.4),0 2px 6px rgba(0,0,0,.18)}',
      '.ic{display:inline-flex;width:16px;height:16px;align-items:center;justify-content:center}',
      '.sp{animation:xsaver-spin 1s linear infinite}',
      '@keyframes xsaver-spin{to{transform:rotate(360deg)}}',
      '</style>',
      '<div class="wrap">',
      '<div class="toast" role="status" aria-live="polite"></div>',
      '<button class="fab" type="button" data-state="idle" aria-label="保存当前推文为 Markdown（X Saver）"><span class="ic"></span><span class="txt"></span></button>',
      '</div>',
    ].join('');
    fab.host = host;
    fab.btn = root.querySelector('.fab');
    fab.ic = root.querySelector('.ic');
    fab.txt = root.querySelector('.txt');
    fab.toast = root.querySelector('.toast');
    fab.state = 'idle';
    fab.btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      onFabClick();
    });
    applyFabState('idle');
    host.style.display = 'none';
    diag.fab = true;
    return fab;
  }

  function applyFabState(state) {
    const s = FAB_LABELS[state] ? state : 'idle';
    fab.state = s;
    if (!fab.btn) return;
    fab.btn.dataset.state = s;
    fab.btn.disabled = s === 'saving';
    fab.btn.style.background = FAB_COLORS[s] || FAB_COLORS.idle;
    const kind = s === 'saving' ? 'spinner' : s === 'done' ? 'check' : s === 'partial' || s === 'auth' ? 'warn' : s === 'error' ? 'cross' : 'download';
    fab.ic.innerHTML = iconSvg(kind);
    fab.txt.textContent = FAB_LABELS[s];
    fab.btn.setAttribute('aria-label', `${FAB_LABELS[s]}（X Saver）`);
  }

  function setFabState(state) {
    ensureFab();
    applyFabState(state);
  }

  function setFabVisible(show) {
    ensureFab();
    if (fab.host) fab.host.style.display = show ? '' : 'none';
  }

  function updateFabVisibility(show) {
    ensureFab();
    if (fab.host) fab.host.style.display = show ? '' : 'none';
  }

  function showToast(msg, kind = 'ok', ms = 6000) {
    if (!msg) return;
    ensureFab();
    if (fab.host) fab.host.style.display = '';
    if (!fab.toast) return;
    fab.toast.textContent = msg;
    fab.toast.className = `toast show ${kind}`;
    if (fab.toastTimer) clearTimeout(fab.toastTimer);
    fab.toastTimer = setTimeout(() => {
      fab.toastTimer = null;
      if (fab.toast) fab.toast.className = 'toast';
    }, ms);
  }

  function clearToast() {
    if (!fab.toast) return;
    if (fab.toastTimer) {
      clearTimeout(fab.toastTimer);
      fab.toastTimer = null;
    }
    fab.toast.className = 'toast';
  }

  // 离开已保存的推文 / 切换页面后，悬浮按钮与气泡回到初始状态（不再对新推文显示「已保存」）
  function resetFabFeedback() {
    if (!fab.btn) return;
    if (fab.state === 'saving') return;
    fab.boundId = null;
    clearToast();
    applyFabState('idle');
  }

  // SPA 路由变化（pushState/replaceState/popstate）：地址变了就清掉上一条推文的保存反馈
  let lastPathKey = location.pathname + location.search;
  function checkPathChange() {
    const key = location.pathname + location.search;
    if (key === lastPathKey) return false;
    lastPathKey = key;
    resetFabFeedback();
    return true;
  }

  // 悬浮按钮当前指向的推文变了（时间线滚动 / 点击进入另一条推文）：清掉旧反馈
  function checkFabTargetChange() {
    if (!fab.boundId || fab.state === 'idle' || fab.state === 'saving') return;
    if (Date.now() - fab.boundAt < 700) return; // 保存完成瞬间目标可能还在稳定，给一点缓冲
    const target = pickFabTarget();
    const id = target && target.info ? String(target.info.id) : null;
    if (!id || id !== fab.boundId) resetFabFeedback();
  }

  // 悬浮按钮的目标：状态页 → 当前主推文；时间线/列表 → 最靠近视口中心的推文
  function pickNearestToViewport(cands) {
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const center = vh / 2;
    let best = null;
    let bestD = Infinity;
    for (const c of cands) {
      const r = c.article.getBoundingClientRect();
      if (!r || (r.width <= 0 && r.height <= 0)) continue;
      let d;
      if (r.bottom < 0) d = vh + -r.bottom;
      else if (r.top > vh) d = vh + (r.top - vh);
      else if (r.top <= center && r.bottom >= center) d = 0;
      else d = Math.min(Math.abs(r.top - center), Math.abs(r.bottom - center));
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    return best || cands[0] || null;
  }

  function pickFabTarget() {
    // X Article 独立页面：整个阅读区作为一条「文章」保存
    const artInfo = pageArticleInfo();
    if (artInfo) {
      const artRoot = findArticleRoot();
      if (artRoot) return { article: artRoot, info: artInfo };
    }
    const roots = collectTweetRoots();
    const cands = [];
    for (const article of roots) {
      const info = getArticleInfo(article);
      if (info) cands.push({ article, info });
    }
    if (!cands.length) return null;
    const page = pageStatusInfo();
    if (page) {
      const exact = cands.filter((c) => c.info.id === page.id);
      if (exact.length) return pickNearestToViewport(exact);
    }
    return pickNearestToViewport(cands);
  }

  async function onFabClick() {
    if (fab.state === 'saving') return;
    const target = pickFabTarget();
    if (!target) {
      setFabState('error');
      showToast('没有找到可保存的推文：请滚动到推文出现后再点一次。', 'err', 5000);
      return;
    }
    await runSave({ article: target.article, info: target.info, btn: null, viaFab: true });
  }

  // ---------- 保存 ----------
  let ownSaveAt = 0; // 本页发起的保存时间：用于忽略 storage 变更回放，避免重复提示

  function articleIdFromCachedTweet(cached) {
    try {
      const r =
        (cached && cached.article && cached.article.article_results && cached.article.article_results.result) ||
        (cached && cached.legacy && cached.legacy.article && cached.legacy.article.article_results && cached.legacy.article.article_results.result);
      if (!r) return '';
      const id = r.rest_id || r.id;
      return id != null && /^\d+$/.test(String(id)) ? String(id) : '';
    } catch {
      return '';
    }
  }

  // 文章 ID 也可能只出现在页面链接里（如「阅读全文」/ 评论区链接 x.com/<user>/article/<id>）
  function findArticleIdOnPage() {
    try {
      for (const a of document.querySelectorAll('a[href*="/article/"]')) {
        const m = String(a.getAttribute('href') || '').match(/\/article\/(\d+)/);
        if (m) return m[1];
      }
    } catch {
      /* ignore */
    }
    return '';
  }

  function feishuResultLine(feishu) {
    if (!feishu || feishu.skipped) return '';
    if (feishu.ok) return `飞书多维表格：${feishu.action === 'updated' ? '已更新记录' : '已写入记录'}`;
    if (feishu.queued) return `飞书多维表格：同步失败，已加入重试队列（${feishu.error || '网络/服务异常'}）`;
    if (feishu.errorCode === 'FEISHU_NOT_CONFIGURED') return `飞书多维表格：${feishu.error || '配置不完整'}`;
    if (feishu.errorCode === 'FEISHU_DISABLED') return `飞书多维表格：${feishu.error || '未开启同步'}（到设置页勾选启用后再保存一次）`;
    return `飞书多维表格：同步失败（${feishu.error || feishu.errorCode || '未知错误'}）`;
  }

  async function runSave({ article, info, btn, viaFab = false }) {
    if (btn && btn.dataset.busy === '1') return;
    if (!article || !info) {
      if (btn) setState(btn, 'error', '无法识别这条推文的链接');
      return;
    }
    if (btn) {
      btn.dataset.busy = '1';
      setState(btn, 'saving', '正在保存到本地…');
    }
    if (viaFab) {
      setFabState('saving');
      fab.boundId = String(info.id);
      fab.boundAt = Date.now();
    }
    ownSaveAt = Date.now();

    const isArticle = info && info.kind === 'article';
    const cached = tweets.get(String(info.id)) || null;
    let articleResult = null;
    if (isArticle) {
      const aid = info.articleId || articleIdFromCachedTweet(cached) || findArticleIdOnPage();
      if (aid && articles.has(String(aid))) articleResult = articles.get(String(aid));
    }
    const payload = {
      tweetId: info.id,
      pageUrl: location.href,
      tweetUrl: info.url,
      graphqlResult: cached,
      domFallback: isArticle ? extractArticleDom(article, info) : cached ? null : extractDom(article, info),
      ...(articleResult ? { articleResult } : {}),
    };

    let nextState = 'done';
    let titleMsg = '';
    let toastMsg = '';
    let toastKind = 'ok';
    let toastMs = 4200;
    let res = null;

    try {
      res = await chrome.runtime.sendMessage({ type: 'SAVE_TWEET', payload });
      if (!res) {
        nextState = 'error';
        titleMsg = toastMsg = '扩展后台没有响应，请重试';
        toastKind = 'err';
        toastMs = 8000;
      } else if (res.mdWritten && res.partial) {
        nextState = 'partial';
        const names = (res.errors || []).map((e) => `${e.filename}(${e.code})`).join('、');
        titleMsg = `文件已写入，但有附件失败：${names}`;
        toastMsg = `Markdown 已保存，但有 ${(res.errors || []).length} 个附件失败：\n${names}`;
        toastKind = 'warn';
        toastMs = 8000;
      } else if (res.ok && !res.partial) {
        nextState = 'done';
        const added = (res.attachments || []).length;
        const skipped = (res.skipped || []).length;
        titleMsg = `已保存到 ${res.folderName}/${res.mdName}（新写入附件 ${added}，跳过 ${skipped}）`;
        toastMsg = `已保存到 ${res.folderName}/\n${res.mdName}\n附件：新写入 ${added}，跳过 ${skipped}`;
      } else if (res.partial) {
        nextState = 'partial';
        const names = (res.errors || []).map((e) => `${e.filename}(${e.code})`).join('、');
        titleMsg = `文件已写入，但有附件失败：${names}`;
        toastMsg = `Markdown 已保存，但有 ${(res.errors || []).length} 个附件失败：\n${names}`;
        toastKind = 'warn';
        toastMs = 8000;
      } else if (res.errorCode === 'NEED_AUTH' || res.needsAuth) {
        nextState = 'auth';
        titleMsg = res.error || '需要恢复目录授权';
        toastMsg = '保存目录授权已过期：请在打开的授权窗口中点「恢复授权并继续保存」，授权后会自动续存这条推文。';
        toastKind = 'warn';
        toastMs = 10000;
      } else {
        nextState = 'error';
        titleMsg = res.error || res.errorCode || '保存失败';
        toastMsg = `保存失败：${titleMsg}`;
        toastKind = 'err';
        toastMs = 8000;
      }
    } catch (err) {
      nextState = 'error';
      titleMsg = `保存失败：${err && err.message ? err.message : err}`;
      toastMsg = titleMsg;
      toastKind = 'err';
      toastMs = 8000;
    }

    if (nextState !== 'error' && nextState !== 'auth') {
      const fl = feishuResultLine(res && res.feishu);
      if (fl) {
        toastMsg = toastMsg ? `${toastMsg}\n${fl}` : fl;
        if (!(res && res.feishu && res.feishu.ok)) {
          if (toastKind === 'ok') toastKind = 'warn';
          toastMs = Math.max(toastMs, 12000);
        }
      }
      const warns = res && Array.isArray(res.warnings) ? res.warnings.filter(Boolean) : [];
      if (warns.length) {
        toastMsg = toastMsg ? `${toastMsg}\n⚠ ${warns.join('\n⚠ ')}` : `⚠ ${warns.join('\n⚠ ')}`;
        if (toastKind === 'ok') toastKind = 'warn';
        toastMs = Math.max(toastMs, 12000);
      }
    }

    if (btn) {
      btn.dataset.busy = '0';
      btn.dataset.xsaverId = String(info.id);
      setState(btn, nextState, titleMsg);
    }
    // 只有保存的正是悬浮按钮当前指向的推文（或就是点悬浮按钮发起的）时才更新悬浮按钮状态；
    // 时间线里点别的推文的内联「存 MD」时，不把悬浮按钮标成「已保存」。
    const curTarget = pickFabTarget();
    const curTargetId = curTarget && curTarget.info ? String(curTarget.info.id) : null;
    const isCurrentTarget = !!curTargetId && curTargetId === String(info.id);
    const fabShouldUpdate = viaFab || isCurrentTarget;
    if (fabShouldUpdate) {
      setFabState(nextState);
      fab.boundId = String(info.id);
      fab.boundAt = Date.now();
    }
    if (
      fabShouldUpdate &&
      (nextState === 'done' || nextState === 'partial') &&
      res &&
      res.feishu &&
      !res.feishu.ok &&
      !res.feishu.skipped &&
      fab.txt
    ) {
      const label = nextState === 'partial' ? '部分成功 · 飞书未同步' : '已保存 · 飞书未同步';
      fab.txt.textContent = label;
      if (fab.btn) fab.btn.setAttribute('aria-label', `${label}（X Saver）`);
    }
    if (toastMsg) showToast(toastMsg, toastKind, toastMs);
  }

  function onSaveClick(btn) {
    const artRoot = btn.closest('[data-xsaver-article-root="1"]');
    if (artRoot) {
      const info = pageArticleInfo();
      return runSave({ article: artRoot, info, btn, viaFab: false });
    }
    const article = btn.closest('[data-xsaver-root="1"]') || btn.closest('article');
    const info = article ? getArticleInfo(article) : null;
    return runSave({ article, info, btn, viaFab: false });
  }

  // 其它上下文完成的保存（如弹窗恢复授权后自动续存）也同步反馈到页面上
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes || !changes.lastSave) return;
      const ls = changes.lastSave.newValue;
      if (!ls || !ls.at) return;
      if (Date.now() - ownSaveAt < 1500) return; // 本页发起的保存已在 runSave 里处理
      const at = new Date(ls.at).getTime();
      if (!at || Date.now() - at > 60000) return;
      applyExternalSave(ls);
    });
  } catch {
    /* ignore */
  }

  function applyExternalSave(ls) {
    const savedId = ls.postMeta && ls.postMeta.id ? String(ls.postMeta.id) : '';
    const target = pickFabTarget();
    const targetId = target && target.info ? String(target.info.id) : null;
    // 保存的是另一条推文（其它标签页 / 已切走）：忽略，避免当前页显示上一条推文的「已保存」
    if (savedId && targetId && savedId !== targetId) return;

    let state = 'done';
    let msg = '';
    let kind = 'ok';
    if (ls.ok && !ls.partial) {
      state = 'done';
      msg = `已保存到 ${ls.folderName}/\n${ls.mdName}`;
    } else if (ls.ok && ls.partial) {
      state = 'partial';
      const names = (ls.errors || []).map((e) => `${e.filename}(${e.code})`).join('、');
      msg = `Markdown 已保存，但有附件失败：\n${names}`;
      kind = 'warn';
    } else if (ls.errorCode === 'NEED_AUTH') {
      state = 'auth';
      msg = '保存目录尚未授权：请点击右下角按钮，在授权窗口中点「恢复授权并继续保存」。';
      kind = 'warn';
    } else {
      state = 'error';
      msg = `保存失败：${ls.error || ls.errorCode || ''}`;
      kind = 'err';
    }
    if (state !== 'error' && state !== 'auth') {
      const fl = feishuResultLine(ls.feishu);
      if (fl) {
        msg = msg ? `${msg}\n${fl}` : fl;
        if (!(ls.feishu && ls.feishu.ok) && kind === 'ok') kind = 'warn';
      }
      const warns = Array.isArray(ls.warnings) ? ls.warnings.filter(Boolean) : [];
      if (warns.length) {
        msg = msg ? `${msg}\n⚠ ${warns.join('\n⚠ ')}` : `⚠ ${warns.join('\n⚠ ')}`;
        if (kind === 'ok') kind = 'warn';
      }
    }
    setFabState(state);
    fab.boundId = savedId || targetId || null;
    fab.boundAt = Date.now();
    if ((state === 'done' || state === 'partial') && ls.feishu && !ls.feishu.ok && !ls.feishu.skipped && fab.txt) {
      const label = state === 'partial' ? '部分成功 · 飞书未同步' : '已保存 · 飞书未同步';
      fab.txt.textContent = label;
      if (fab.btn) fab.btn.setAttribute('aria-label', `${label}（X Saver）`);
    }
    const id = savedId;
    if (id) {
      for (const b of document.querySelectorAll(`[${BTN_ATTR}="1"]`)) {
        if (b.dataset.busy === '1') continue;
        const art = b.closest('[data-xsaver-root="1"]') || b.closest('article');
        const info = art ? getArticleInfo(art) : null;
        if (info && String(info.id) === String(id)) setState(b, state, msg);
      }
    }
    showToast(msg, kind, state === 'done' ? 5000 : 9000);
  }

  // ---------- 诊断样本采集：给 popup/选项页导出真实 GraphQL 响应与 DOM 结构 ----------
  function requestBridgeSamples(timeoutMs = 3000) {
    return new Promise((resolve) => {
      let finished = false;
      const onMsg = (ev) => {
        if (ev.source !== window) return;
        const d = ev.data;
        if (!d || d.__xsaver !== true || d.dir !== 'b2c' || d.kind !== 'samples') return;
        if (finished) return;
        finished = true;
        cleanup();
        resolve({ ok: true, items: Array.isArray(d.items) ? d.items : [], stats: d.stats || null });
      };
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve({ ok: false, items: [], stats: null, error: '拦截桥未响应（页面可能未注入或扩展刚重载，请刷新 X 页面）' });
      }, timeoutMs);
      function cleanup() {
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
      }
      window.addEventListener('message', onMsg);
      try {
        window.postMessage({ __xsaver: true, dir: 'c2b', kind: 'get-samples' }, '*');
      } catch (err) {
        finished = true;
        cleanup();
        resolve({ ok: false, items: [], stats: null, error: String(err && err.message ? err.message : err) });
      }
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'CAPTURE_SAMPLES') return;
    (async () => {
      const res = await requestBridgeSamples();
      let domSnippet = null;
      try {
        const artInfo = pageArticleInfo();
        const artRoot = artInfo ? findArticleRoot() : null;
        if (artInfo && artRoot) {
          domSnippet = {
            info: artInfo,
            rootMethod: 'article-page',
            extracted: extractArticleDom(artRoot, artInfo),
            innerTextPreview: String(artRoot.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
            htmlPreview: String(artRoot.outerHTML || '').slice(0, 2200),
          };
        } else {
          const roots = collectTweetRoots();
          const first = roots[0];
          if (first) {
            const info = getArticleInfo(first);
            if (info) {
              domSnippet = {
                info,
                rootMethod: diag.rootMethod,
                extracted: extractDom(first, info),
                innerTextPreview: String(first.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
                htmlPreview: String(first.outerHTML || '').slice(0, 2200),
              };
            }
          }
        }
      } catch (err) {
        domSnippet = { error: String(err && err.message ? err.message : err) };
      }
      sendResponse({
        ok: res.ok,
        error: res.error || null,
        items: res.items || [],
        bridgeStats: res.stats || diag.bridge || null,
        domSnippet,
        fab: { present: !!document.getElementById(FAB_HOST_ID), state: fab.state, label: fab.txt ? fab.txt.textContent : '' },
        contentDiag: { ...diag, at: Date.now() },
        href: location.href,
      });
    })();
    return true;
  });

  // ---------- 启动 ----------
  sendHello();
  setTimeout(sendHello, 500);

  let scanTimer = null;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, 120);
  }

  function start() {
    try {
      sendHello();
      ensureFab();
      scan();
      const mo = new MutationObserver(() => scheduleScan());
      mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
      window.addEventListener('popstate', scheduleScan);
      // React 可能原地复用/重建操作栏而不触发 childList，定时兜底很轻量
      setInterval(scheduleScan, 2000);
      // SPA 切换推文 / 时间线滚动到另一条推文：清掉上一条推文的悬浮按钮与气泡状态
      setInterval(() => {
        checkPathChange();
        checkFabTargetChange();
      }, 1000);
    } catch (err) {
      diag.lastError = `start: ${err && err.message ? err.message : err}`;
      reportDiag();
    }
  }

  try {
    if (document.readyState === 'loading') {
      reportDiag();
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  } catch (err) {
    diag.lastError = `boot: ${err && err.message ? err.message : err}`;
    reportDiag();
  }
})();
