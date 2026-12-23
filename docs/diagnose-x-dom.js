// 用途：在已登录的 X 页面手动诊断「存 MD」按钮为什么没出现 / 采到了什么 DOM 结构。
// 用法：打开 x.com 推文页面 → F12（⌥⌘I）→ Console 标签 → 粘贴整段代码回车。
// 把输出的 XSAVER_DIAG {...} 整段复制反馈即可（不含账号/登录凭据）。
(() => {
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

  const out = { href: location.href, ua: navigator.userAgent.slice(0, 80) };
  out.extension = {
    contentMarker: document.documentElement.getAttribute('data-xsaver-content') || null,
    injectedButtons: document.querySelectorAll('[data-xsaver-btn="1"]').length,
    bridge: typeof window.__XSAVER_BRIDGE__ !== 'undefined',
  };

  const testidCount = {};
  for (const el of document.querySelectorAll('[data-testid]')) {
    const k = el.getAttribute('data-testid');
    if (k) testidCount[k] = (testidCount[k] || 0) + 1;
  }
  out.topTestids = Object.entries(testidCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([k, n]) => `${k}×${n}`);

  const arts = [...document.querySelectorAll('article[data-testid="tweet"]')];
  const anyArts = [...document.querySelectorAll('article')];
  out.articleTweet = arts.length;
  out.articleAny = anyArts.length;
  const tsLinks = [...document.querySelectorAll('a[href*="/status/"]')].filter((a) => a.querySelector('time'));
  out.tsLinks = tsLinks.length;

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
  out.sampleArticles = anyArts.slice(0, 3).map(describe);
  out.firstTweetArticle = arts[0] ? describe(arts[0]) : null;

  // 从第一个时间戳永久链接向上爬：看哪一层容器同时含 ≥2 类互动按钮（插件就在这一层挂按钮）
  out.tsChain = [];
  const firstTs = tsLinks[0];
  if (firstTs) {
    let n = firstTs.parentElement;
    for (let i = 0; n && n !== document.body && i < 14; i++) {
      const cls = typeof n.className === 'string' ? n.className.split(/\s+/).slice(0, 1).join('') : '';
      const kinds = kindsOf(n);
      out.tsChain.push(
        `${n.tagName.toLowerCase()}${n.getAttribute('role') ? `[role=${n.getAttribute('role')}]` : ''}${n.getAttribute('data-testid') ? `[data-testid=${n.getAttribute('data-testid')}]` : ''}${cls ? '.' + cls.slice(0, 18) : ''} kinds=${kinds.join(',') || '-'}`
      );
      if (kinds.length >= 2) break;
      n = n.parentElement;
    }
  }
  console.log('XSAVER_DIAG ' + JSON.stringify(out, null, 2));
  return out;
})();
