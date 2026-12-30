(() => {
  let settings = { foldSelf: true, foldOther: false };
  chrome.storage.sync.get(settings, (v) => { settings = v; scan(); });
  chrome.storage.onChanged.addListener((c) => {
    for (const k of Object.keys(settings)) if (c[k]) settings[k] = c[k].newValue;
    unfoldAll();
    scan();
  });

  function handleOf(article) {
    const nameBox = article.querySelector('[data-testid="User-Name"]');
    if (!nameBox) return null;
    for (const a of nameBox.querySelectorAll('a[href^="/"]')) {
      const m = a.getAttribute('href').match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
      if (m && a.textContent.trim().startsWith('@')) return m[1].toLowerCase();
    }
    return null;
  }

  // The "返信先: @handle" / "Replying to @handle" line, when X shows one.
  function replyingTo(article) {
    for (const el of article.querySelectorAll('div, span')) {
      const t = el.textContent.trim();
      if (t.length > 60 || !/^(返信先|Replying to)/.test(t)) continue;
      const a = el.querySelector('a[href^="/"]');
      const href = a && a.getAttribute('href').match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
      if (href) return href[1].toLowerCase();
      const m = t.match(/@([A-Za-z0-9_]{1,15})/);
      if (m) return m[1].toLowerCase();
    }
    return null;
  }

  // 'self' = hanging continuation, 'other' = reply to someone else, null = main post.
  function category(article, articles) {
    const author = handleOf(article);
    if (!author) return null;
    const to = replyingTo(article);
    if (to) return to === author ? 'self' : 'other';
    // Thread view omits the label. There, the hanging continuation is the
    // OP's initial consecutive run after the main post; once another author
    // appears, later OP posts are answers to other people.
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/\d+/);
    const op = m && m[1].toLowerCase();
    if (!op || author !== op) return null;
    const idx = articles.indexOf(article);
    if (idx <= 0) return null;
    return articles.slice(1, idx).every((a) => handleOf(a) === op) ? 'self' : 'other';
  }

  function fold(article) {
    if (article.dataset.xstf) return;
    article.dataset.xstf = '1';
    article.classList.add('xstf-folded');
    const bar = document.createElement('button');
    bar.type = 'button';
    bar.className = 'xstf-bar';
    bar.textContent = '本人のリプライを表示 ▾';
    bar.addEventListener('click', () => {
      const open = article.classList.toggle('xstf-open');
      bar.textContent = open ? '本人のリプライを隠す ▴' : '本人のリプライを表示 ▾';
    });
    article.parentNode.insertBefore(bar, article);
  }

  function unfoldAll() {
    document.querySelectorAll('.xstf-bar').forEach((b) => b.remove());
    document.querySelectorAll('.xstf-folded').forEach((a) => {
      a.classList.remove('xstf-folded', 'xstf-open');
      delete a.dataset.xstf;
    });
  }

  let timer = null;
  function scan() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const articles = [...document.querySelectorAll('article[data-testid="tweet"]')];
      for (const a of articles) {
        const c = category(a, articles);
        if ((c === 'self' && settings.foldSelf) || (c === 'other' && settings.foldOther)) fold(a);
      }
    }, 150);
  }

  unfoldAll();
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
  scan();
})();
