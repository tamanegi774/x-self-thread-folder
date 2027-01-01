(() => {
  const defaults = {
    foldSelf: true, foldOther: false, foldFromOther: false, diag: false,
    foldPoll: true, foldImage: true, foldVideo: true, foldLink: true, foldQuote: true,
    foldBody: false, bodyLines: 3,
    // Which screens folding applies to (all on by default).
    surfaceHomeForYou: true,      // ホーム（おすすめ）
    surfaceHomeFollowing: true,   // ホーム（フォロー中）
    surfaceHomeOtherTab: true,    // ホーム（その他のタブ）
    surfaceProfile: true,         // プロフィール
    surfaceDetail: true,          // ポスト詳細
    surfaceSearch: true,          // 検索結果
    surfaceNotifications: true,   // 通知
    surfaceLists: true,           // リスト
    surfaceBookmarks: true,       // ブックマーク
    surfaceCommunities: true,     // コミュニティ
    surfaceOther: true,           // その他
  };
  let settings = { ...defaults };
  let timer = null;
  // Posts once classified as hanging continuations stay that way for the
  // page session: on virtualized timeline/profile lists the neighbouring
  // post can temporarily unmount, which would otherwise flip the
  // adjacency-based classification and make bars open/close by themselves
  // (reported 2027-01-01 on v0.3.9).
  const foldedIds = new Set();
  let observer = null;
  let lastScanAt = 0;
  // Fold/unfold event log for the diagnostic copy: if scroll flicker
  // persists, this shows whether the same post flips or new posts flash.
  const events = [];
  function logEvent(action, article) {
    events.push({ t: Date.now(), action, id: postId(article),
      y: Math.round(window.scrollY || 0) });
    if (events.length > 80) events.shift();
  }
  // After the extension is updated/reloaded, the old content script in an
  // already-open tab is orphaned: chrome.* throws "Extension context
  // invalidated" and its observer keeps folding with old logic. Detect
  // that, clean up, and stop; the tab reload injects the new script.
  function contextValid() {
    try { return !!chrome.runtime?.id; } catch { return false; }
  }
  chrome.storage.sync.get([...Object.keys(defaults), 'foldMedia'], (v) => {
    settings = { ...defaults, ...v };
    // foldMedia split into foldImage/foldVideo in v0.5.3.
    if (v.foldMedia !== undefined && v.foldImage === undefined) {
      settings.foldImage = v.foldMedia;
      settings.foldVideo = v.foldMedia;
    }
    scan();
  });
  chrome.storage.onChanged.addListener((c, area) => {
    // Only actual settings changes (sync area). The diagnostic snapshot
    // is written to local storage on scans; reacting to that with
    // unfoldAll() made fold -> diag write -> unfold -> refold loop,
    // the scroll open/close flicker (event log, 2027-01-01).
    if (area !== 'sync') return;
    if (!Object.keys(defaults).some((k) => c[k])) return;
    for (const k of Object.keys(defaults)) if (c[k]) settings[k] = c[k].newValue;
    unfoldAll();
    scan();
  });

  const RESERVED = new Set(['i', 'home', 'explore', 'notifications', 'messages',
    'search', 'settings', 'compose', 'intent', 'share', 'login', 'signup',
    'tos', 'privacy', 'about', 'download', 'jobs', 'status', 'hashtag']);

  // Which screen this is, by URL (and by selected tab on ホーム, where
  // おすすめ/フォロー中/その他のタブ share /home). Returns the settings
  // key gating folding here, plus a label for the diagnostic badge.
  let lastHomeTab = null;
  function surfaceOf() {
    const path = location.pathname;
    if (/^\/[A-Za-z0-9_]{1,15}\/status\/\d+/.test(path) ||
        /^\/i\/status\/\d+/.test(path)) {
      return { key: 'surfaceDetail', label: 'ポスト詳細' };
    }
    if (path === '/home' || path === '/') {
      const tab = document.querySelector('[role="tab"][aria-selected="true"]');
      const label = tab?.textContent.trim();
      if (label) lastHomeTab = label;
      const name = label || lastHomeTab || '';
      if (/おすすめ|For you/i.test(name)) {
        return { key: 'surfaceHomeForYou', label: 'ホーム（おすすめ）', tab: name };
      }
      if (/フォロー中|Following/i.test(name)) {
        return { key: 'surfaceHomeFollowing', label: 'ホーム（フォロー中）', tab: name };
      }
      return { key: 'surfaceHomeOtherTab', label: 'ホーム（その他のタブ）', tab: name || null };
    }
    if (path.startsWith('/search')) return { key: 'surfaceSearch', label: '検索結果' };
    if (path.startsWith('/notifications')) return { key: 'surfaceNotifications', label: '通知' };
    if (path.startsWith('/i/bookmarks')) return { key: 'surfaceBookmarks', label: 'ブックマーク' };
    if (path.startsWith('/i/lists') || /\/lists(\/|$)/.test(path)) {
      return { key: 'surfaceLists', label: 'リスト' };
    }
    if (path.startsWith('/i/communities')) return { key: 'surfaceCommunities', label: 'コミュニティ' };
    const profile = path.match(/^\/([A-Za-z0-9_]{1,15})(\/(with_replies|media|likes|highlights|articles))?\/?$/);
    if (profile && !RESERVED.has(profile[1].toLowerCase())) {
      return { key: 'surfaceProfile', label: 'プロフィール' };
    }
    return { key: 'surfaceOther', label: 'その他' };
  }

  function linkHandle(a) {
    // Accept both relative (/handle/...) and absolute
    // (https://x.com/handle/...) hrefs.
    let path;
    try { path = new URL(a.getAttribute('href') || '', location.origin).pathname; }
    catch { return null; }
    const m = path.match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
    if (!m || RESERVED.has(m[1].toLowerCase())) return null;
    return m[1].toLowerCase();
  }

  // Author handle from the header area only (no permalink fallback).
  function headerHandle(article) {
    // 1) The usual name block.
    const nameBox = article.querySelector('[data-testid="User-Name"]');
    if (nameBox) {
      for (const a of nameBox.querySelectorAll('a[href]')) {
        const h = linkHandle(a);
        if (h && a.textContent.trim().startsWith('@')) return h;
      }
    }
    // 2) Fallback if the name block's testid changed: a link whose whole
    //    text is "@handle" and which points at that handle's profile.
    for (const a of article.querySelectorAll('a[href]')) {
      const h = linkHandle(a);
      if (h && a.textContent.trim().toLowerCase() === '@' + h) return h;
    }
    return null;
  }

  function handleOf(article) {
    const header = headerHandle(article);
    if (header) return header;
    // Last resort: the post permalink /<handle>/status/<id>,
    // preferring the one that wraps the timestamp.
    const perma = [...article.querySelectorAll('a[href*="/status/"]')];
    perma.sort((x, y) => (y.querySelector('time') ? 1 : 0) - (x.querySelector('time') ? 1 : 0));
    for (const a of perma) {
      const h = linkHandle(a);
      if (h) return h;
    }
    return null;
  }

  // The "返信先: @handle" / "Replying to @handle" line, when X shows one.
  function replyingTo(article) {
    for (const el of article.querySelectorAll('div, span')) {
      const t = el.textContent.trim();
      if (t.length > 80 || !/^(返信先|Replying to)/.test(t)) continue;
      const a = el.querySelector('a[href]');
      const h = a && linkHandle(a);
      if (h) return h;
      const m = t.match(/@([A-Za-z0-9_]{1,15})/);
      if (m) return m[1].toLowerCase();
    }
    return null;
  }

  // 'self' = hanging continuation, 'other' = reply to someone else, null = main post.
  function category(article, articles) {
    const author = handleOf(article);
    if (!author) return null;
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/);
    let op = m && !RESERVED.has(m[1].toLowerCase()) ? m[1].toLowerCase() : null;
    const im = location.pathname.match(/^\/i\/status\/(\d+)/);
    const focalId = m ? m[2] : (im ? im[1] : null);
    // The post the detail page is about is never folded, even if it is
    // itself a self-reply with a 返信先 label.
    if (focalId && postId(article) === focalId) return null;
    if (!focalId) {
      const id = postId(article);
      if (id && foldedIds.has(id)) return 'self';
    }
    if (focalId) {
      let opHandle = op;
      if (!opHandle && im && articles.length) {
        const focal = articles.find((a) => postId(a) === focalId) || articles[0];
        opHandle = handleOf(focal);
      }
      if (opHandle && author !== opHandle) return 'from';
    }
    const to = replyingTo(article);
    if (to) return to === author ? 'self' : 'other';
    if (!focalId) {
      // Timeline/profile/search surfaces (diagnostic data, 2027-01-01):
      // standalone posts sit in <li> parents, while thread-grouped posts
      // sit in <div> parents, first post then continuations in
      // chronological (increasing status ID) order, usually with no
      // 返信先 label. A same-author post right after a thread-grouped
      // post with a newer ID is a hanging continuation; an ID drop
      // marks the next thread's first post, which stays visible.
      const idx = articles.indexOf(article);
      const prev = idx > 0 ? articles[idx - 1] : null;
      if (!prev || handleOf(prev) !== author) return null;
      if (article.parentElement?.tagName === 'LI' ||
          prev.parentElement?.tagName === 'LI') return null;
      const id = postId(article), prevId = postId(prev);
      if (!id || !prevId) return null;
      return BigInt(id) > BigInt(prevId) ? 'self' : null;
    }
    // Thread view omits the label. There, the hanging continuation is the
    // OP's initial consecutive run after the main post; once another author
    // appears, later OP posts are answers to other people.
    // /i/status/<id> style URLs carry no handle: the focal post is the OP's.
    if (!op && im && articles.length) {
      const focal = articles.find((a) => postId(a) === focalId) || articles[0];
      op = handleOf(focal);
    }
    if (!op || author !== op) return null;
    const idx = articles.indexOf(article);
    let focalIdx = focalId
      ? articles.findIndex((a) => postId(a) === focalId) : 0;
    // Safety first (user, 2027-01-01): the first non-hanging post on the
    // detail page must stay visible on every surface. If the focal post
    // cannot be identified by ID (its markup/permalink extraction may
    // differ), treat the first OP post as the focal one rather than
    // folding it; v0.3.7 folded the focal post itself this way.
    if (focalIdx < 0) focalIdx = articles.findIndex((a) => handleOf(a) === op);
    if (idx <= focalIdx) return null;
    return articles.slice(focalIdx + 1, idx)
      .every((a) => handleOf(a) === op) ? 'self' : 'other';
  }

  function postId(article) {
    // Prefer the permalink wrapping the timestamp, then one belonging to
    // the header author; a quoted post's link must not win (the focal
    // post's own date link can come after a quoted card in the DOM).
    const links = [...article.querySelectorAll('a[href*="/status/"]')];
    const idOf = (a) => {
      const m = a.getAttribute('href').match(/\/status\/(\d+)/);
      return m ? m[1] : null;
    };
    const author = headerHandle(article);
    const own = author ? links.filter((a) => linkHandle(a) === author) : [];
    const ownTimed = own.find((a) => a.querySelector('time'));
    if (ownTimed) return idOf(ownTimed);
    if (own.length) return idOf(own[0]);
    const timed = links.find((a) => a.querySelector('time'));
    if (timed) return idOf(timed);
    return links.length ? idOf(links[0]) : null;
  }
  // Remember open posts by ID: X may replace the DOM node on click,
  // and the fresh node must come back in the same state.
  // In-memory only: persisting across reloads made posts reopen on hover
  // when X re-rendered them after the ID became readable.
  const openIds = new Set();

  function applyState(article) {
    // Visibility is CSS class-driven (.xstf-folded:not(.xstf-open) hides
    // children with !important); touching inline styles here only fights
    // X's re-rendering and can flash posts open.
    const id = postId(article);
    const open = id ? openIds.has(id) : article.dataset.xstfOpen === '1';
    article.classList.toggle('xstf-open', open);
    const bar = article.querySelector(':scope > .xstf-bar');
    if (bar) {
      const name = { self: '本人の続き', other: '本人の返信', from: '他の人の返信' }[article.dataset.xstfCat] || '本人の続き';
      const label = name + (open ? 'を隠す ▴' : 'を表示 ▾');
      if (bar.textContent !== label) bar.textContent = label;
    }
  }

  function fold(article, cat) {
    article.dataset.xstfCat = cat;
    const id = postId(article);
    if (id) foldedIds.add(id);
    // Element recycled for a different post: reset before re-folding.
    if (article.dataset.xstf && article.dataset.xstfId !== (id || '')) unfold(article);
    if (!article.dataset.xstf) {
      article.dataset.xstf = '1';
      article.dataset.xstfId = id || '';
      article.classList.add('xstf-folded');
      const bar = document.createElement('button');
      bar.type = 'button';
      bar.className = 'xstf-bar';
      bar.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const id = postId(article);
        if (id) { openIds.has(id) ? openIds.delete(id) : openIds.add(id); }
        else article.dataset.xstfOpen = article.dataset.xstfOpen === '1' ? '' : '1';
        applyState(article);
      });
      article.prepend(bar);
      logEvent('fold', article);
    }
    applyState(article);
  }

  function unfold(article) {
    if (article.dataset.xstf) logEvent('unfold', article);
    article.querySelector(':scope > .xstf-bar')?.remove();
    article.classList.remove('xstf-folded', 'xstf-open');
    delete article.dataset.xstf; delete article.dataset.xstfOpen; delete article.dataset.xstfCat;
    delete article.dataset.xstfId;
  }

  function clearFolded(el) {
    el.classList.remove('xstf-el-hidden', 'xstf-el-open', 'xstf-in-quote',
      'xstf-body-clamped');
    el.style.height = '';
    el.style.maxHeight = '';
    delete el.dataset.xstfEl;
    delete el.dataset.xstfElKey;
    delete el.dataset.xstfBody;
    delete el.dataset.xstfBodyKey;
  }
  function unfoldAll() {
    document.querySelectorAll('.xstf-bar').forEach((b) => b.remove());
    document.querySelectorAll('.xstf-folded').forEach(unfold);
    document.querySelectorAll('[data-xstf-body]').forEach(clearFolded);
    document.querySelectorAll('[data-xstf-el]').forEach(clearFolded);
  }

  // Folding elements inside a post: アンケート / 画像・動画 / リンク.
  // X no longer exposes data-testid, so these use structural cues:
  // photo links and pbs.twimg.com/media images, <video>, poll vote
  // counts/percentages, and external link cards.
  const EL_LABELS = { poll: 'アンケート', image: '画像', video: '動画', link: 'リンク', quote: '引用ポスト' };
  // Climb to the frame container: hiding only the <video>/link card
  // leaves its aspect-ratio frame behind as empty space (reported
  // 2027-01-01). Climb while the parent adds no real content of its
  // own (at most overlay text like a duration), stopping before the
  // post element itself.
  function climbTarget(el, article, kind) {
    // Video/image players carry overlay text (duration, views) well
    // over 20 chars; stopping there left the bar inside the player,
    // rendered at its centre (reported 2027-01-01).
    const limit = (kind === 'video' || kind === 'image') ? 200 : 20;
    let target = el;
    while (target.parentElement && target.parentElement !== article) {
      const parent = target.parentElement;
      if (parent.classList.contains('xstf-bar')) break;
      // Never climb into the post's inner <article> wrapper or a
      // container holding the @handle header: short-body posts were
      // swallowed whole behind the image bar (diagnostic 2027-01-01).
      if (parent.tagName === 'ARTICLE') break;
      if (/@[A-Za-z0-9_]+/.test(parent.textContent) &&
          !/@[A-Za-z0-9_]+/.test(target.textContent)) break;
      // A sibling holding its own link/media is separate content
      // (e.g. a link card next to the video), not player overlay.
      // Same-kind media siblings are one grid: climb through them so
      // the whole grid frame folds behind a single bar instead of a
      // bar per cell with the frame left behind (2027-01-01).
      // Media frames contain credit avatars/links as siblings; that
      // guard stopped the climb inside the player and left the frame
      // (2027-01-01 screenshots). Only apply it to non-media kinds.
      const siblingContent = kind !== 'image' && kind !== 'video' &&
        [...parent.children].some((child) =>
          !child.contains(target) &&
          child.querySelector('a[href], img, video'));
      // A sibling with substantial text is body/card content, not
      // player overlay (duration/views/credit stay under this).
      const siblingText = [...parent.children].some((child) =>
        !child.contains(target) &&
        child.textContent.trim().length > 60);
      if (siblingText) break;
      if (siblingContent) break;
      const extra = parent.textContent.trim().length -
        target.textContent.trim().length;
      if (extra > limit) break;
      target = parent;
    }
    return target;
  }
  function foldElement(el, kind, article) {
    if (!el || el.closest('.xstf-bar')) return;
    // Already inside a folded frame (e.g. second image in a grid).
    if (el.parentElement?.closest('[data-xstf-el]')) return;
    // Poll/quote elements are already their own container; climbing
    // swallowed a whole post behind the poll bar (2027-01-01).
    if (kind !== 'poll' && kind !== 'quote') {
      el = climbTarget(el, article, kind);
    }
    // Place the bar outside flex-row containers: inside a row (quote
    // card media + text) the bar shares the row and squeezes the
    // opened image small / breaks the layout (2027-01-01).
    let anchor = el;
    while (anchor.parentElement && anchor.parentElement !== article) {
      const parent = anchor.parentElement;
      const cs = getComputedStyle(parent);
      if ((cs.display.includes('flex') && cs.flexDirection === 'row' &&
          parent.children.length > 1) || cs.display === 'inline') {
        anchor = parent;
      }
      else break;
    }
    const prev = anchor.previousElementSibling;
    const elKey = `${postId(article) || ''}:${kind}`;
    if (el.dataset.xstfEl === kind && el.dataset.xstfElKey !== elKey) {
      el.classList.remove('xstf-el-hidden', 'xstf-el-open', 'xstf-in-quote');
      el.style.height = '';
      delete el.dataset.xstfEl;
      if (prev?.classList.contains('xstf-el-bar')) prev.remove();
    }
    if (el.dataset.xstfEl === kind && prev?.classList.contains('xstf-el-bar')) return;
    if (prev?.classList.contains('xstf-el-bar')) prev.remove();
    const bar = document.createElement('button');
    bar.type = 'button';
    bar.className = 'xstf-bar xstf-el-bar';
    bar.dataset.kind = kind;
    bar.textContent = `${EL_LABELS[kind]}を表示 ▾`;
    bar.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const hidden = el.classList.toggle('xstf-el-hidden');
      el.classList.toggle('xstf-el-open', !hidden);
      if (!hidden) {
        // Multi-image frames reopen with height 0 (diagnostic
        // 2027-01-01: container h0, inner carousel h326), so images
        // overflow following posts and cannot scroll. Restore the
        // frame height from its content and nudge X to remeasure
        // the virtualized list item.
        requestAnimationFrame(() => {
          if (el.offsetHeight < el.scrollHeight) {
            el.style.height = `${el.scrollHeight}px`;
          }
          el.querySelectorAll('img').forEach((img) => {
            img.loading = 'eager';
            if (!img.complete) img.addEventListener('load', () => {
              if (el.offsetHeight < el.scrollHeight) {
                el.style.height = `${el.scrollHeight}px`;
              }
              window.dispatchEvent(new Event('resize'));
            }, { once: true });
          });
          window.dispatchEvent(new Event('resize'));
          setTimeout(() => window.dispatchEvent(new Event('resize')), 300);
        });
      } else {
        el.style.height = '';
      }
      bar.textContent = hidden
        ? `${EL_LABELS[kind]}を表示 ▾` : `${EL_LABELS[kind]}を隠す ▴`;
    });
    anchor.before(bar);
    // Only media inside a quote card gets the full-width treatment;
    // the quote card itself also matches closest(role=link) and was
    // shifted right when opened (2027-01-01).
    if ((kind === 'image' || kind === 'video') &&
        el.closest('[role="link"]') && anchor !== el) {
      el.classList.add('xstf-in-quote');
    }
    el.classList.add('xstf-el-hidden');
    el.dataset.xstfEl = kind;
    el.dataset.xstfElKey = elKey;
  }
  function unfoldElements(kind) {
    document.querySelectorAll(`.xstf-el-bar[data-kind="${kind}"]`)
      .forEach((b) => b.remove());
    document.querySelectorAll('.xstf-el-hidden').forEach((el) => {
      if (el.dataset.xstfEl === kind) {
        el.classList.remove('xstf-el-hidden', 'xstf-el-open', 'xstf-in-quote');
        el.style.height = '';
        delete el.dataset.xstfEl;
        delete el.dataset.xstfElKey;
      }
    });
  }
  function imageElements(article) {
    const out = [];
    for (const a of article.querySelectorAll('a[href*="/photo/"]')) out.push(a);
    for (const img of article.querySelectorAll('img[src*="pbs.twimg.com/media"]')) {
      if (img.closest('a[href*="/photo/"]')) continue;
      if (img.closest('a[href*="/video/"]')) continue;
      if (img.closest('[data-testid="tweetPhoto"]') &&
          img.closest('article')?.querySelector(
            '[data-testid="playButton"]')) continue;
      out.push(img.closest('a') || img);
    }
    return out;
  }
  function videoElements(article) {
    const out = [...article.querySelectorAll('video')];
    if (out.length) return out;
    // Classic markup shows a poster with a play button and no <video>
    // element until played (2027-01-01 list diagnostic).
    for (const a of article.querySelectorAll('a[href*="/video/"]')) out.push(a);
    if (!out.length) {
      for (const b of article.querySelectorAll(
        '[data-testid="playButton"], [data-testid="previewInterstitial"]')) {
        const frame = b.closest('a') || b.parentElement;
        if (frame) out.push(frame);
      }
    }
    return out;
  }
  function pollElement(article) {
    let best = null;
    for (const el of article.querySelectorAll('div')) {
      const t = el.textContent;
      if (t.length > 300) continue;
      // A poll never contains the post header.
      if (el.querySelector('time')) continue;
      if ([...el.querySelectorAll('a[href]')]
        .some((a) => a.textContent.trim().startsWith('@'))) continue;
      const percents = (t.match(/\d+(\.\d+)?%/g) || []).length;
      const voted = percents >= 2 && /(票|votes?)/i.test(t);
      // Remaining-time must carry a time unit: body text like
      // 残り枚数 with action buttons was a false poll (2027-01-01).
      const open = /残り\s*\d+\s*(時間|分|日|秒)|\d+\s*(hours?|mins?|days?)\s*left/i.test(t) &&
        t.length < 200 &&
        el.querySelectorAll('button, [role="button"]').length >= 2;
      if (!voted && !open) continue;
      if (!best || t.length < best.textContent.length) best = el;
    }
    return best;
  }
  function linkElements(article) {
    const out = [];
    // Classic markup link cards (e.g. YouTube) are card.wrapper
    // containers, not plain external anchors (2027-01-01 screenshot).
    for (const card of article.querySelectorAll(
      '[data-testid="card.wrapper"]')) out.push(card);
    for (const a of article.querySelectorAll('a[href^="http"]')) {
      let host;
      try { host = new URL(a.getAttribute('href')).hostname; } catch { continue; }
      if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) continue;
      if (a.getAttribute('href').includes('/photo/')) continue;
      if (a.closest('[data-testid="tweetText"]')) continue;
      const body = bodyElement(article);
      if (body && body.contains(a)) continue;
      // Link cards carry an image or substantial text; inline URL
      // links in the body are left alone.
      if (a.closest('[data-testid="card.wrapper"]')) continue;
      if (a.querySelector('img') || a.textContent.trim().length >= 40 ||
          (a.offsetWidth > 300 && a.offsetHeight > 60)) out.push(a);
    }
    return out;
  }
  function quoteElements(article) {
    // A quoted post is a nested post element with its own author and a
    // different status ID. The inner <article> wrapper of the post
    // itself shares the outer ID and must never be folded.
    const outerId = postId(article);
    const nested = [...article.querySelectorAll('[role="article"], article')]
      .filter((el) => el !== article && handleOf(el) &&
        postId(el) && postId(el) !== outerId &&
        el.textContent.length < article.textContent.length);
    const found = nested.filter((el) =>
      !nested.some((other) => other !== el && other.contains(el)));
    if (found.length) return found;
    // Real markup (diagnostic 2027-01-01): the quote card is an
    // <article> inside a div[role="link"], with no <time> and no
    // status link inside it. The post's own inner <article> wrapper
    // (role="none", one child, full width) is not inside role=link.
    for (const el of article.querySelectorAll('article')) {
      const link = el.closest('[role="link"]');
      if (!link || !article.contains(link)) continue;
      if (!/@[A-Za-z0-9_]+/.test(el.textContent)) continue;
      if (el.textContent.length >= article.textContent.length) continue;
      return [link];
    }
    // Classic markup (list tab diagnostic 2027-01-01): the quote card
    // is a div[role="link"] with no nested <article>, holding the
    // quoted header (@handle + time) and body/media.
    for (const link of article.querySelectorAll('div[role="link"]')) {
      const hasAuthor = /@[A-Za-z0-9_]+/.test(link.textContent) ||
        link.querySelector('img[src*="profile_images"]');
      const hasContent = link.querySelector(
        'time, [data-testid="tweetText"], img[src*="pbs.twimg.com/media"], video');
      if (!hasAuthor || !hasContent) continue;
      if (link.querySelector(
        '[data-testid="reply"], [data-testid="like"]')) continue;
      if (link.offsetWidth && article.offsetWidth &&
          link.offsetWidth > article.offsetWidth * 0.9) continue;
      if (link.textContent.length >= article.textContent.length) continue;
      if (link.querySelector('[data-testid="tweetText"]') &&
          link === article.querySelector('[data-testid="tweetText"]')
            ?.closest('div[role="link"]')) continue;
      return [link];
    }
    return [];
  }

  // Long body text: clamp to the configured number of lines behind a
  // 本文を表示 bar. Default OFF, 4 lines (user request 2027-01-01).
  function bodyElement(article) {
    // Classic markup (seen after account switching, 2027-01-01: the
    // other account gets data-testid markup) marks the body directly.
    const marked = article.querySelector('[data-testid="tweetText"]');
    if (marked && marked.textContent.trim().length >= 20) return marked;
    // Leaf-ish text container: long text, no media/quote, and no child
    // div carrying substantial text (that would be the content column
    // including header/actions). Mentions (@handle links) inside the
    // body are fine; excluding them missed posts (2027-01-01).
    let best = null;
    for (const el of article.querySelectorAll('div')) {
      // Emoji are <img> too; only media images disqualify a body
      // candidate (emoji in body missed folding, 2027-01-01).
      if (el.closest('.xstf-bar') ||
          el.querySelector('img[src*="pbs.twimg.com/media"], video')) continue;
      // Link-card containers carry card images; clamping one as body
      // clipped the card (2027-01-01 detail screenshot).
      if (el.querySelector(
        '[data-testid="card.wrapper"], img[src*="card_img"]')) continue;
      if ([...el.querySelectorAll('a[href^="http"]')].some((a) =>
        a.offsetWidth > 300 && a.offsetHeight > 60)) continue;
      if (el.querySelector('[role="link"], article')) continue;
      const t = el.textContent.trim();
      if (t.length < 20) continue;
      const childDivText = [...el.children]
        .filter((c) => c.tagName === 'DIV')
        .some((c) => c.textContent.trim().length > 20);
      if (childDivText) continue;
      if (!best || t.length > best.textContent.trim().length) best = el;
    }
    return best;
  }
  function processBody(articles) {
    if (!settings.foldBody) {
      document.querySelectorAll('.xstf-body-bar').forEach((b) => b.remove());
      document.querySelectorAll('[data-xstf-body]').forEach(clearFolded);
      return;
    }
    const lines = Math.max(1, Math.min(50, Number(settings.bodyLines) || 4));
    for (const article of articles) {
      const el = bodyElement(article);
      if (!el) continue;
      // Account switching / list recycling can reuse this element for
      // a different post or drop our bar while the marker remains,
      // which left body text unfolded (2027-01-01). Refold fresh.
      const bodyKey = `${postId(article) || ''}:${el.textContent.trim().length}`;
      if (el.dataset.xstfBody &&
          (el.dataset.xstfBodyKey !== bodyKey ||
           !el.nextElementSibling?.classList.contains('xstf-body-bar'))) {
        el.nextElementSibling?.classList.contains('xstf-body-bar') &&
          el.nextElementSibling.remove();
        el.classList.remove('xstf-body-clamped');
        el.style.maxHeight = '';
        delete el.dataset.xstfBody;
        delete el.dataset.xstfBodyKey;
      }
      if (el.dataset.xstfBody) continue;
      const cs = getComputedStyle(el);
      const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
      if (!lineHeight || el.scrollHeight <= lineHeight * lines + 2) continue;
      // Measure real line boxes: lineHeight*lines showed one line
      // fewer than configured (2027-01-01).
      let clampHeight = lineHeight * lines;
      try {
        const range = document.createRange();
        range.selectNodeContents(el);
        const tops = [...new Set([...range.getClientRects()]
          .map((r) => Math.round(r.top)))].sort((a, b) => a - b);
        if (tops.length > lines) {
          clampHeight = (tops[lines - 1] - tops[0]) + lineHeight +
            parseFloat(cs.paddingTop || 0);
        }
      } catch { /* keep estimate */ }
      el.dataset.xstfBody = '1';
      el.dataset.xstfBodyKey = bodyKey;
      el.classList.add('xstf-body-clamped');
      el.style.maxHeight = `${clampHeight}px`;
      const bar = document.createElement('button');
      bar.type = 'button';
      bar.className = 'xstf-bar xstf-el-bar xstf-body-bar';
      bar.dataset.kind = 'body';
      bar.textContent = '本文を表示 ▾';
      bar.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const clamped = el.classList.toggle('xstf-body-clamped');
        el.style.maxHeight = clamped ? `${clampHeight}px` : '';
        bar.textContent = clamped ? '本文を表示 ▾' : '本文を隠す ▴';
      });
      el.after(bar);
    }
  }
  function processElements(articles) {
    const kinds = [
      ['poll', settings.foldPoll, (a) => [pollElement(a)].filter(Boolean)],
      ['image', settings.foldImage, imageElements],
      ['video', settings.foldVideo, videoElements],
      ['link', settings.foldLink, linkElements],
      ['quote', settings.foldQuote, quoteElements],
    ];
    for (const [kind, enabled, find] of kinds) {
      if (!enabled) { unfoldElements(kind); continue; }
      for (const article of articles) {
        for (const el of find(article)) foldElement(el, kind, article);
      }
    }
  }

  // Post elements, with fallback selectors in case X renames its testid
  // or changes the element type (v0.3.5 found zero posts on a real thread
  // page with article-only selectors, so tag names are not assumed).
  // Nested posts (quoted posts) and ads are left out so they cannot
  // break the OP's consecutive run on a thread page.
  let candidateCount = 0;
  let selectorCounts = {};
  function collect(root, selector) {
    const found = [...root.querySelectorAll(selector)];
    candidateCount += found.length;
    return found.filter((a) =>
      !found.some((other) => other !== a && other.contains(a)) &&
      !a.querySelector('[data-testid="placementTracking"]') &&
      (handleOf(a) || postId(a)));
  }
  function postArticles() {
    const root = document.querySelector('main') || document;
    candidateCount = 0;
    selectorCounts = {
      main: !!document.querySelector('main'),
      tweet: root.querySelectorAll('[data-testid="tweet"]').length,
      roleArticle: root.querySelectorAll('[role="article"]').length,
      articleTag: root.querySelectorAll('article').length,
      cell: root.querySelectorAll('[data-testid="cellInnerDiv"]').length,
    };
    const primary = collect(root, '[data-testid="tweet"], [role="article"], article');
    // Merge in cell wrappers for any post the primary selectors missed
    // (one post per cell; cells already covering a found post are skipped
    // by containment or by duplicate status ID).
    const cells = collect(root, '[data-testid="cellInnerDiv"]');
    const knownIds = new Set(primary.map(postId).filter(Boolean));
    const merged = [...primary];
    for (const cell of cells) {
      if (primary.some((a) => cell.contains(a) || a.contains(cell))) continue;
      const id = postId(cell);
      if (id && knownIds.has(id)) continue;
      if (id) knownIds.add(id);
      merged.push(cell);
    }
    merged.sort((a, b) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    return merged;
  }

  // Diagnostic badge (bottom-right): shows how many posts were found and
  // how they were classified, so a breakage can be pinpointed at a glance.
  // Toggleable from the popup; remove once the cause is confirmed.
  function updateDiag(stats, surface) {
    let badge = document.getElementById('xstf-diag');
    if (!settings.diag) { badge?.remove(); return; }
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'xstf-diag';
      badge.className = 'xstf-diag';
      document.body.appendChild(badge);
    }
    const text = `xstf ${surface?.label || ''} 候補${stats.candidates} 投稿${stats.posts} 本${stats.focal} 続き${stats.self} 本人返信${stats.other} 他人返信${stats.from || 0}` +
      ` バー${stats.bars} 要素${stats.elBars || 0} 設定${settings.foldSelf ? 'ON' : 'OFF'}` +
      (surface && settings[surface.key] === false ? ' この画面は無効' : '');
    if (badge.textContent !== text) badge.textContent = text;
  }

  // Structural snapshot for the popup's copy button: element tags,
  // testids, handles and post IDs only, never post body text. This is
  // how the real X markup can be inspected when counts alone are not
  // enough to tell focal/continuation/separate posts apart.
  let lastDiagJson = '';
  let lastDiagAt = 0;
  function saveDiag(articles, cats, stats, surface) {
    if (!settings.diag || !contextValid() || !chrome.storage.local) return;
    const parentIds = new Map();
    const parentGroup = (a) => {
      const p = a.parentElement;
      if (!p) return null;
      if (!parentIds.has(p)) parentIds.set(p, parentIds.size);
      return parentIds.get(p);
    };
    const info = (a, i) => ({
      i, tag: a.tagName.toLowerCase(), parentGroup: parentGroup(a),
      grandparentTag: a.parentElement?.parentElement?.tagName.toLowerCase(),
      testid: a.getAttribute('data-testid'),
      role: a.getAttribute('role'),
      parentTag: a.parentElement?.tagName.toLowerCase(),
      parentTestid: a.parentElement?.getAttribute('data-testid'),
      handle: handleOf(a), postId: postId(a), replyTo: replyingTo(a),
      category: cats[i], folded: !!a.dataset.xstf,
      children: a.children.length,
      aria: (a.getAttribute('aria-label') || '').slice(0, 80) || null,
      testids: [...new Set([...a.querySelectorAll('[data-testid]')]
        .map((e) => e.getAttribute('data-testid')))].slice(0, 30),
    });
    // Element-folding structure dump (2027-01-01): ancestor chains of
    // media / quote-time / our bars with computed layout, so frame
    // climbing and quote detection can be fixed from evidence.
    const chain = (el, article) => {
      const out = [];
      let cur = el;
      while (cur && out.length < 14) {
        const cs = getComputedStyle(cur);
        const r = cur.getBoundingClientRect();
        out.push({
          tag: cur.tagName.toLowerCase(), role: cur.getAttribute('role'),
          children: cur.children.length,
          textLen: cur.textContent.trim().length,
          display: cs.display, flexDir: cs.flexDirection,
          justify: cs.justifyContent,
          w: Math.round(r.width), h: Math.round(r.height),
          xstfEl: cur.dataset?.xstfEl || null,
          hidden: cur.classList?.contains('xstf-el-hidden') || false,
        });
        if (cur === article) break;
        cur = cur.parentElement;
      }
      return out;
    };
    const elements = [];
    articles.forEach((a, i) => {
      if (elements.length >= 6) return;
      const media = a.querySelector('a[href*="/photo/"], video');
      const times = a.querySelectorAll('time');
      const bars = [...a.querySelectorAll('.xstf-el-bar')];
      if (!media && times.length < 2 && !bars.length) return;
      elements.push({
        i, handle: handleOf(a), postId: postId(a),
        times: times.length,
        mediaChain: media ? chain(media, a) : null,
        quoteTimeChain: times[1] ? chain(times[1], a) : null,
        bars: bars.map((b) => ({
          kind: b.dataset.kind, chain: chain(b, a).slice(0, 5),
        })),
      });
    });
    const snapshot = {
      version: chrome.runtime?.getManifest?.().version,
      path: location.pathname, surface, settings, stats, selectors: selectorCounts,
      events: [...events], elements,
      posts: articles.slice(0, 30).map(info),
    };
    const { events: _events, ...rest } = snapshot;
    const json = JSON.stringify(rest);
    if (json === lastDiagJson && Date.now() - lastDiagAt < 2000) return;
    lastDiagJson = json;
    lastDiagAt = Date.now();
    try { chrome.storage.local.set({ xstfDiag: snapshot }); } catch { /* orphaned */ }
  }

  function doScan() {
      lastScanAt = Date.now();
      if (!contextValid()) {
        observer?.disconnect();
        unfoldAll();
        document.getElementById('xstf-diag')?.remove();
        return;
      }
      const surface = surfaceOf();
      if (settings[surface.key] === false) {
        unfoldAll();
        const stats = { candidates: 0, posts: 0, focal: 0, self: 0, other: 0, from: 0, bars: 0 };
        updateDiag(stats, surface);
        saveDiag([], [], stats, surface);
        return;
      }
      const articles = postArticles();
      const focalMatch = location.pathname.match(/\/status\/(\d+)/);
      const stats = { candidates: candidateCount, posts: articles.length,
        focal: focalMatch && articles.some((a) => postId(a) === focalMatch[1]) ? 1 : 0,
        self: 0, other: 0, from: 0, bars: 0 };
      // A folded element recycled for another post must not keep its bar.
      for (const a of articles) {
        if (a.dataset.xstf && a.dataset.xstfId &&
            a.dataset.xstfId !== postId(a)) unfold(a);
      }
      const cats = articles.map((a) => category(a, articles));
      articles.forEach((a, i) => {
        const c = cats[i];
        if (c === 'self') stats.self++;
        else if (c === 'other') stats.other++;
        else if (c === 'from') stats.from++;
        const want = (c === 'self' && settings.foldSelf) ||
          (c === 'other' && settings.foldOther) ||
          (c === 'from' && settings.foldFromOther);
        if (want) fold(a, c);
        else if (a.dataset.xstf) unfold(a);
      });
      processElements(articles);
      processBody(articles);
      stats.bars = document.querySelectorAll('.xstf-bar:not(.xstf-el-bar)').length;
      stats.elBars = document.querySelectorAll('.xstf-el-bar').length;
      updateDiag(stats, surface);
      saveDiag(articles, cats, stats, surface);
  }

  function scan() {
    // Throttle, not debounce: continuous timeline mutations must not
    // keep postponing the scan while replaced posts sit unfolded.
    if (timer) return;
    timer = setTimeout(() => { timer = null; doScan(); }, 16);
  }

  unfoldAll();
  // Ignore mutations we caused ourselves (bar/badge insertion and text),
  // so folding does not retrigger scans.
  const ownNode = (n) => n.nodeType === 1 &&
    (n.classList.contains('xstf-bar') || n.id === 'xstf-diag');
  observer = new MutationObserver((records) => {
    const relevant = records.some((r) => {
      if (r.target.closest?.('.xstf-bar, #xstf-diag')) return false;
      const nodes = [...r.addedNodes, ...r.removedNodes];
      return !(nodes.length && nodes.every(ownNode));
    });
    if (!relevant) return;
    // Scrolling remounts posts in the virtualized list. Fold newly added
    // posts synchronously in this mutation microtask, before the browser
    // paints them unfolded; waiting even 50ms shows an open/close flash
    // (reported 2027-01-01). Other mutations use the throttled scan.
    const addedPost = records.some((r) =>
      r.target.closest?.('[role="article"], article') ||
      [...r.addedNodes].some((n) =>
        n.nodeType === 1 && !ownNode(n) &&
        (n.matches?.('[role="article"], article') ||
         n.querySelector?.('[role="article"], article'))));
    if (addedPost && Date.now() - lastScanAt >= 16) {
      if (timer) { clearTimeout(timer); timer = null; }
      doScan();
    } else {
      scan();
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  scan();
})();
