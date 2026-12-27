// 页面主世界（MAIN world, document_start）拦截桥：
// 只在内存里被动缓存 X GraphQL 响应中的推文结果（按 rest_id），并通过 window.postMessage 同步给隔离世界的 content script。
// 解析策略刻意保持"结构无关"：递归遍历任何 GraphQL JSON，凡是带 legacy.full_text/created_at 的 tweet result 都收录，
// 不依赖 TweetDetail 顶层字段名或 queryId，降低 X 改接口后的失效率。
// 同时保留最近若干条原始响应样本（含 URL / 状态 / 命中数 / 顶层字段），供弹窗/选项页导出以校准真实接口结构。
(() => {
  if (window.__XSAVER_BRIDGE__) return;
  window.__XSAVER_BRIDGE__ = true;

  const MAX_CACHE = 80;
  const MAX_TEXT_LEN = 12 * 1024 * 1024;
  const MAX_SAMPLES = 8;
  const MAX_SAMPLE_CHARS = 1500000;
  const MAX_RECENT = 12;
  const MAX_ARTICLE_CACHE = 20;

  const cache = new Map(); // tweetId -> { result, op, cachedAt }
  const articleCache = new Map(); // articleId -> { result, op, cachedAt }（只收带完整正文的 ArticleEntity）
  const samples = []; // 最近 GraphQL 原始响应样本：{ at, url, path, op, status, ok, bytes, matched, text }
  const recent = []; // 紧凑诊断列表：{ at, op, path, status, ok, bytes, matched, keys, dataKeys, error, snippet }

  // 自诊断统计：让 popup 能看到「拦截到多少 graphql 响应 / 解析出多少推文 / 最近 op / 最近响应结构」
  const stats = {
    gqlSeen: 0,
    parsed: 0,
    matched: 0,
    nonOk: 0,
    lastOp: '',
    lastBytes: 0,
    lastMatched: 0,
    lastAt: 0,
    lastError: null,
    recent: [],
  };
  let statsTimer = null;
  function emitStats() {
    if (statsTimer) return;
    statsTimer = setTimeout(() => {
      statsTimer = null;
      postToContent({ kind: 'bridge-stats', stats: { ...stats, recent: recent.slice(-MAX_RECENT) } });
    }, 120);
  }

  function isGraphqlUrl(url) {
    return typeof url === 'string' && url.includes('/graphql/');
  }

  function pathOf(url) {
    try {
      const u = new URL(url, location.href);
      return `${u.host}${u.pathname}`.slice(0, 200);
    } catch {
      return String(url || '').split('?')[0].slice(0, 200);
    }
  }

  function opFromUrl(url) {
    const s = String(url || '');
    // 常见形态：/i/api/graphql/<queryId>/<operationName>?variables=...
    let m = s.match(/\/graphql\/[^/?#]+\/([^/?#]+)/);
    if (m) return decodeURIComponent(m[1]);
    // 兼容：带 operationName 查询参数，或只有一段路径
    m = s.match(/[?&]operationName=([^&#]+)/);
    if (m) return decodeURIComponent(m[1]);
    m = s.match(/\/graphql\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function asTweetResult(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (obj.__typename === 'TweetWithVisibilityResults' && obj.tweet && typeof obj.tweet === 'object') {
      return asTweetResult(obj.tweet) ? obj : null;
    }
    if (typeof obj.rest_id === 'string' && obj.legacy && typeof obj.legacy === 'object') {
      const l = obj.legacy;
      if (typeof l.full_text === 'string' || typeof l.created_at === 'string') return obj;
    }
    return null;
  }

  function idOf(result) {
    if (!result) return '';
    if (typeof result.rest_id === 'string') return result.rest_id;
    if (result.tweet && typeof result.tweet.rest_id === 'string') return result.tweet.rest_id;
    return '';
  }

  // ArticleEntity：带完整正文（content_state.blocks 或 plain_text）的文章对象；只有 preview_text 的摘要对象不算
  function asArticleEntity(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const cs = obj.content_state || obj.contentState;
    let hasBlocks = false;
    if (cs && typeof cs === 'object') {
      const b = cs.blocks;
      hasBlocks = Array.isArray(b) ? b.length > 0 : !!(b && typeof b === 'object' && Object.keys(b).length > 0);
    } else if (typeof cs === 'string' && cs.length > 2) {
      hasBlocks = /\bblocks\b/.test(cs);
    }
    const hasPlain = typeof obj.plain_text === 'string' && obj.plain_text.trim().length > 0;
    if (!hasBlocks && !hasPlain) return null;
    const id = obj.rest_id || obj.article_id || obj.id;
    if (id == null || String(id).trim() === '') return null;
    return obj;
  }

  function addArticle(art, articles) {
    const id = String(art.rest_id || art.article_id || art.id || '');
    if (id) articles.set(id, art);
  }

  function collect(node, found, articles, seen) {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) collect(item, found, articles, seen);
      return;
    }
    const tw = asTweetResult(node);
    if (tw) {
      const id = idOf(tw);
      if (id) {
        found.set(id, tw);
        // 仅继续向下找引用推文（quoted_status_result）、内嵌 Article 与包装层，不遍历无关字段
        if (tw.tweet) collect(tw.tweet, found, articles, seen);
        if (tw.legacy && tw.legacy.quoted_status_result) collect(tw.legacy.quoted_status_result, found, articles, seen);
        const emb = (tw.article && tw.article.article_results && tw.article.article_results.result) || (tw.legacy && tw.legacy.article && tw.legacy.article.article_results && tw.legacy.article.article_results.result);
        const artEmb = asArticleEntity(emb);
        if (artEmb) addArticle(artEmb, articles);
      }
      return;
    }
    const art = asArticleEntity(node);
    if (art) {
      addArticle(art, articles);
      return;
    }
    for (const key of Object.keys(node)) collect(node[key], found, articles, seen);
  }

  function postToContent(payload) {
    try {
      window.postMessage({ __xsaver: true, dir: 'b2c', ...payload }, '*');
    } catch {
      /* ignore */
    }
  }

  function publish(result, op, url) {
    const id = idOf(result);
    if (!id) return;
    if (cache.has(id)) cache.delete(id);
    cache.set(id, { result, op, cachedAt: Date.now() });
    while (cache.size > MAX_CACHE) {
      const first = cache.keys().next().value;
      cache.delete(first);
    }
    postToContent({ kind: 'tweet', tweetId: id, op, url: String(url || '').slice(0, 300), result });
  }

  function publishArticle(articleId, result, op, url) {
    const id = String(articleId || '');
    if (!id) return;
    const prev = articleCache.get(id);
    if (prev && prev.result === result) return;
    articleCache.set(id, { result, op, cachedAt: Date.now() });
    while (articleCache.size > MAX_ARTICLE_CACHE) articleCache.delete(articleCache.keys().next().value);
    postToContent({ kind: 'article', articleId: id, op, url: String(url || '').slice(0, 300), result });
  }

  function pushRecent(entry) {
    recent.push(entry);
    while (recent.length > MAX_RECENT) recent.shift();
    stats.recent = recent.slice();
  }

  function pushSample(text, meta) {
    const item = {
      at: Date.now(),
      url: String(meta.url || '').slice(0, 800),
      path: meta.path || '',
      op: meta.op || '',
      status: meta.status || 0,
      ok: meta.ok !== false,
      bytes: meta.bytes || 0,
      matched: meta.matched || 0,
      text: String(text || '').slice(0, MAX_SAMPLE_CHARS),
    };
    samples.push(item);
    while (samples.length > MAX_SAMPLES) samples.shift();
  }

  function keysOf(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
    return Object.keys(obj).slice(0, 10).join(',');
  }

  function handleJsonText(text, op, url, status, ok) {
    stats.parsed += 1;
    stats.lastOp = op || '';
    stats.lastBytes = text ? text.length : 0;
    stats.lastAt = Date.now();
    stats.lastError = null;
    const path = pathOf(url);
    let json = null;
    let parseError = null;
    try {
      json = JSON.parse(text);
    } catch (err) {
      parseError = `JSON 解析失败: ${err && err.message ? err.message : err}`;
    }
    const entry = {
      at: Date.now(),
      op: op || '',
      path,
      status: status || 0,
      ok: ok !== false,
      bytes: text ? text.length : 0,
      matched: 0,
      keys: keysOf(json),
      dataKeys: keysOf(json && json.data),
      error: parseError,
      snippet: '',
    };
    if (!parseError && json && typeof json === 'object') {
      let matched = 0;
      try {
        const found = new Map();
        const arts = new Map();
        collect(json, found, arts, new WeakSet());
        for (const [id, result] of found) {
          matched += 1;
          const prev = cache.get(id);
          if (prev && prev.result === result) continue;
          publish(result, op, url);
        }
        for (const [aid, art] of arts) publishArticle(aid, art, op, url);
      } catch (err) {
        /* 拦截失败不能影响页面本身 */
        entry.error = String(err && err.message ? err.message : err);
        stats.lastError = entry.error;
      }
      entry.matched = matched;
      stats.lastMatched = matched;
      stats.matched += matched;
    } else if (parseError) {
      entry.snippet = String(text || '').slice(0, 300);
      stats.lastError = parseError;
    }
    // 很小的响应多半是错误/提示，摘录出来方便直接定位
    if (!entry.snippet && text && text.length <= 4000) entry.snippet = String(text).slice(0, 400);
    pushRecent(entry);
    pushSample(parseError ? String(text || '').slice(0, 2000) : text, {
      url,
      path,
      op,
      status,
      ok,
      bytes: text ? text.length : 0,
      matched: entry.matched,
    });
    emitStats();
  }

  function recordNonOk(op, url, status, error) {
    stats.nonOk += 1;
    stats.lastOp = op || '';
    stats.lastAt = Date.now();
    stats.lastError = error || `HTTP ${status || '?'}`;
    pushRecent({
      at: Date.now(),
      op: op || '',
      path: pathOf(url),
      status: status || 0,
      ok: false,
      bytes: 0,
      matched: 0,
      keys: '',
      dataKeys: '',
      error: error || `HTTP ${status || '?'}`,
      snippet: '',
    });
    emitStats();
  }

  // ---- fetch hook ----
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const input = args[0];
      const url = typeof input === 'string' ? input : input && typeof input.url === 'string' ? input.url : '';
      const promise = origFetch.apply(this, args);
      if (isGraphqlUrl(url)) {
        const op = opFromUrl(url);
        stats.gqlSeen += 1;
        stats.lastOp = op;
        emitStats();
        promise
          .then((resp) => {
            try {
              const status = resp ? resp.status : 0;
              const ok = !!(resp && resp.ok);
              if (!ok) {
                recordNonOk(op, url, status, `HTTP ${status}`);
                return;
              }
              resp
                .clone()
                .text()
                .then((text) => {
                  if (!text || text.length > MAX_TEXT_LEN) {
                    recordNonOk(op, url, status, text ? `响应过大: ${text.length} 字符` : '空响应');
                    return;
                  }
                  handleJsonText(text, op, url, status, true);
                })
                .catch((err) => {
                  stats.lastError = `读取响应失败: ${err && err.message ? err.message : err}`;
                  recordNonOk(op, url, status, stats.lastError);
                });
            } catch {
              /* ignore */
            }
          })
          .catch((err) => {
            recordNonOk(op, url, 0, `请求失败: ${err && err.message ? err.message : err}`);
          });
      }
      return promise;
    };
  }

  // ---- XMLHttpRequest hook ----
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;
    XHR.prototype.open = function (method, url, ...rest) {
      try {
        this.__xsaverUrl = typeof url === 'string' ? url : String(url || '');
      } catch {
        /* ignore */
      }
      return origOpen.call(this, method, url, ...rest);
    };
    XHR.prototype.send = function (...args) {
      try {
        const url = this.__xsaverUrl || '';
        if (isGraphqlUrl(url)) {
          const op = opFromUrl(url);
          stats.gqlSeen += 1;
          stats.lastOp = op;
          emitStats();
          this.addEventListener('load', () => {
            try {
              const status = this.status || 0;
              const ok = status >= 200 && status < 300;
              if (!ok) {
                recordNonOk(op, url, status, `HTTP ${status}`);
                return;
              }
              let text = '';
              if (this.responseType === '' || this.responseType === 'text') {
                text = this.responseText || '';
              } else if (this.responseType === 'json') {
                try {
                  text = JSON.stringify(this.response);
                } catch {
                  text = '';
                }
              } else if (this.responseType === 'arraybuffer' && this.response) {
                try {
                  text = new TextDecoder('utf-8').decode(this.response);
                } catch {
                  text = '';
                }
              }
              if (!text) {
                emitStats();
                return;
              }
              if (text.length > MAX_TEXT_LEN) {
                recordNonOk(op, url, status, `响应过大: ${text.length} 字符`);
                return;
              }
              handleJsonText(text, op, url, status, true);
            } catch (err) {
              stats.lastError = `xhr-parse: ${err && err.message ? err.message : err}`;
              emitStats();
            }
          });
        }
      } catch {
        /* ignore */
      }
      return origSend.apply(this, args);
    };
  }

  // content script 可通过 postMessage 主动索取原始响应样本（用于导出校准）
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__xsaver !== true || data.dir !== 'c2b') return;
    if (data.kind === 'hello') {
      const items = [];
      for (const [id, entry] of cache) items.push({ tweetId: id, op: entry.op, result: entry.result });
      const articles = [];
      for (const [aid, entry] of articleCache) articles.push({ articleId: aid, op: entry.op, result: entry.result });
      postToContent({ kind: 'hello-reply', items, articles });
      return;
    }
    if (data.kind === 'get-samples') {
      postToContent({
        kind: 'samples',
        items: samples.slice(),
        stats: { ...stats, recent: recent.slice() },
      });
    }
  });
})();
