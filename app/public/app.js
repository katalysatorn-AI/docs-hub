import DOMPurify from '/static/purify.js';

const $ = (s, root = document) => root.querySelector(s);
const main = $('#main'), sidebar = $('#sidebar'), toc = $('#toc'), crumbs = $('#crumbs');
const searchBox = $('#search'), live = $('#live'), toastEl = $('#toast');

const state = { project: null, tree: null, page: null, notFound: null, closedDirs: new Set() };

// ---------- utils ----------
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const label = (name) => (/^(readme|index)\.md$/i.test(name) ? 'Overview' : name.replace(/\.(md|markdown)$/i, ''));

function ago(ms) {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  const units = [[60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']];
  let v = s / 60;
  for (const [div, name] of units) {
    if (v < div) { v = Math.floor(v); return `${v} ${name}${v === 1 ? '' : 's'} ago`; }
    v /= div;
  }
}

async function api(url) {
  const r = await fetch(url);
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || r.statusText), { status: r.status });
  }
  return (r.headers.get('content-type') || '').includes('json') ? r.json() : r.text();
}

let toastTimer;
function toast(msg, isError = false) {
  toastEl.textContent = msg;
  toastEl.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.className = ''), isError ? 5000 : 1800);
}

// Rendered markdown can carry raw HTML: strip scripts, handlers, javascript: URLs,
// frames, forms and inline styles before it touches the DOM.
const sanitize = (html) => DOMPurify.sanitize(html, {
  FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'iframe', 'frame', 'object', 'embed', 'base', 'meta', 'link'],
  FORBID_ATTR: ['style', 'srcdoc', 'formaction'],
});

// ---------- routing ----------
function parseRoute() {
  if (location.pathname === '/search') {
    const sp = new URLSearchParams(location.search);
    return { search: true, q: sp.get('q') || '', project: sp.get('project') || null };
  }
  const parts = location.pathname.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  const sp = new URLSearchParams(location.search);
  if (parts[0] === 'p' && parts[1]) {
    return {
      project: parts[1], rest: parts.slice(2).join('/'),
      history: sp.has('history'), changes: sp.has('changes'), rev: sp.get('rev'), diff: sp.get('diff'),
      commit: sp.get('commit') || '',
    };
  }
  return { project: null };
}

function navigate(url, replace = false) {
  history[replace ? 'replaceState' : 'pushState'](null, '', url);
  document.body.classList.remove('nav-open');
  route();
}

async function route(opts = {}) {
  const r = parseRoute();
  if (r.project !== state.project) {
    state.project = r.project;
    state.tree = null;
    if (r.project) await loadTree(); else sidebar.innerHTML = '';
  }
  try {
    if (r.search) return await showSearch(r.q, r.project);
    if (!r.project) return await showHome();
    const p = r.project + (r.rest ? '/' + r.rest : '');
    if (r.changes) return await showChanges(r.project, r.commit);
    if (r.history) return await showHistory(p);
    if (r.diff) return await showDiff(p, r.diff);
    if (r.rev) return await showRevision(p, r.rev, opts);
    await showPage(p, opts);
  } catch (e) {
    main.innerHTML = `<h1>Something went wrong</h1><p>${esc(e.message)}</p>`;
  }
}

// ---------- views ----------
async function showHome() {
  document.body.classList.add('home');
  state.page = null; state.notFound = null;
  toc.innerHTML = ''; crumbs.innerHTML = '';
  document.title = 'Docs';
  const projects = await api('/api/projects');
  if (state.project || parseRoute().project) return; // navigated away meanwhile
  main.innerHTML = `
    <h1>Projects</h1>
    ${projects.length ? `<div class="cards">${projects.map((p) => `
      <a class="card" href="/p/${enc(p.name)}">
        <h3>${esc(p.title)}</h3>
        ${p.title !== p.name ? `<code>${esc(p.name)}</code>` : ''}
        <p>${esc(p.description)}</p>
        <small>${p.pages} page${p.pages === 1 ? '' : 's'} · updated ${ago(p.updated)}</small>
      </a>`).join('')}</div>`
      : '<p class="empty">No projects yet.</p>'}`;
}

async function loadTree() {
  const project = state.project;
  let tree = [];
  try { tree = await api('/api/tree?project=' + encodeURIComponent(project)); } catch { /* empty */ }
  if (project !== state.project) return;
  state.tree = tree;
  renderTree();
}

function renderTree() {
  const p = state.project;
  const node = (n) => n.type === 'dir'
    ? `<details data-path="${esc(n.path)}" ${state.closedDirs.has(n.path) ? '' : 'open'}><summary>${esc(n.name)}</summary>${n.children.map(node).join('')}</details>`
    : `<a href="/p/${enc(n.path)}" data-path="${esc(n.path)}">${esc(label(n.name))}</a>`;
  sidebar.innerHTML = `
    <div class="side-head">
      <a href="/p/${enc(p)}" class="proj">${esc(p)}</a>
      <a href="/p/${enc(p)}?changes" class="changes-link" title="Recent changes in this project">Changes</a>
    </div>
    <div class="tree">${(state.tree || []).map(node).join('') || '<p class="empty">No pages.</p>'}</div>`;
  for (const d of sidebar.querySelectorAll('details')) {
    d.addEventListener('toggle', () => (d.open ? state.closedDirs.delete(d.dataset.path) : state.closedDirs.add(d.dataset.path)));
  }
  markActive();
}

function markActive() {
  const cur = state.page?.path;
  for (const a of sidebar.querySelectorAll('a[data-path]')) a.classList.toggle('active', a.dataset.path === cur);
}

function renderCrumbs(path) {
  const parts = path.replace(/\/$/, '').split('/');
  let acc = '';
  crumbs.innerHTML = parts.map((part, i) => {
    acc += (i ? '/' : '') + part;
    const last = i === parts.length - 1;
    const text = last ? label(part) : part;
    return last ? `<span>${esc(text)}</span>` : `<a href="/p/${enc(acc)}">${esc(text)}</a>`;
  }).join('<span class="sep">/</span>');
}

async function showPage(p, { keepScroll = false } = {}) {
  document.body.classList.remove('home');
  const scrollY = window.scrollY;
  let page;
  try {
    page = await api('/api/page?path=' + encodeURIComponent(p));
  } catch (e) {
    if (e.status !== 404) throw e;
    state.page = null; state.notFound = p;
    toc.innerHTML = ''; renderCrumbs(p); markActive();
    main.innerHTML = `<h1>Not found</h1><p><code>${esc(p)}</code> doesn't exist (yet).</p>`;
    const h = /\.(md|markdown)$/i.test(p) ? await api('/api/history?path=' + encodeURIComponent(p)).catch(() => null) : null;
    if (h?.versions.length && state.notFound === p) {
      main.insertAdjacentHTML('beforeend', `<p>It was deleted ${ago(h.versions[0].ts)}. <a href="/p/${enc(p)}?history">See its history</a>.</p>`);
    }
    return;
  }
  state.page = page; state.notFound = null;
  document.title = `${page.title} · ${state.project}`;
  main.innerHTML = `
    <div class="page-actions">
      <span class="meta">Updated ${ago(page.mtime)}</span>
      ${sourceBadges(page)}
      <span class="spacer"></span>
      ${page.generated ? '' : `<a class="btn" href="/p/${enc(page.path)}?history">History</a>
      <a class="btn" href="/api/raw/${enc(page.path)}" target="_blank">Raw</a>`}
    </div>
    <article class="md">${sanitize(page.html)}</article>`;
  renderArticle(page, keepScroll, scrollY);
}

// What the page documents: `commit:` and `version:` from its frontmatter.
function sourceBadges(v) {
  return (v.version ? `<span class="badge" title="Documents version">v${esc(String(v.version).replace(/^v/, ''))}</span>` : '')
    + (v.commit ? `<span class="badge mono" title="Documents commit ${esc(v.commit)}">${esc(String(v.commit).slice(0, 7))}</span>` : '');
}

function renderArticle(page, keepScroll, scrollY) {
  const article = $('article', main);
  fixLinks(article, page.path);
  buildToc(article);
  addCopyButtons(article);
  renderCrumbs(page.path);
  markActive();

  if (keepScroll) window.scrollTo(0, scrollY);
  else if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
  else window.scrollTo(0, 0);
}

// ---------- history views ----------
const fmtDate = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function historyChrome(p, title) {
  document.body.classList.remove('home');
  state.page = { path: p, history: true }; state.notFound = null;
  toc.innerHTML = '';
  renderCrumbs(p);
  markActive();
  document.title = `${title} · ${state.project}`;
}

async function showHistory(p) {
  const h = await api('/api/history?path=' + encodeURIComponent(p));
  historyChrome(h.path, `History of ${label(h.path.split('/').pop())}`);
  const live = h.versions[0] && h.versions[0].event !== 'delete';
  main.innerHTML = `
    <div class="page-actions"><a class="btn" href="/p/${enc(h.path)}">← Current page</a></div>
    <h1>History</h1>
    <p class="meta"><code>${esc(h.path)}</code> · ${h.versions.length} change${h.versions.length === 1 ? '' : 's'}</p>
    ${h.versions.length ? `<table class="history">
      <thead><tr><th>Saved</th><th>Documents</th><th>Change</th><th></th></tr></thead>
      <tbody>${h.versions.map((v, i) => `<tr>
        <td title="${esc(fmtDate(v.ts))}">${esc(fmtDate(v.ts))}<div class="meta">${ago(v.ts)}</div></td>
        <td>${sourceBadges(v) || '<span class="meta">–</span>'}</td>
        <td>${v.event === 'delete' ? '<span class="ev del">deleted</span>'
          : `<span class="ev ${v.event}">${v.event === 'create' ? 'created' : 'edited'}</span>${i === 0 && live ? ' <span class="ev cur">current</span>' : ''}`}</td>
        <td class="actions">${v.rev ? `<a href="/p/${enc(h.path)}?rev=${v.rev}">View</a> · <a href="/p/${enc(h.path)}?diff=${v.rev}">Diff</a>` : ''}</td>
      </tr>`).join('')}</tbody></table>` : '<p class="empty">No history recorded yet.</p>'}`;
  window.scrollTo(0, 0);
}

async function showRevision(p, rev, { keepScroll = false } = {}) {
  const scrollY = window.scrollY;
  const page = await api(`/api/page?path=${encodeURIComponent(p)}&rev=${encodeURIComponent(rev)}`);
  historyChrome(page.path, `${page.title} (old version)`);
  main.innerHTML = `
    <div class="rev-banner">
      <span>Old version saved ${page.mtime ? esc(fmtDate(page.mtime)) : ''}</span> ${sourceBadges(page)}
      <span class="spacer"></span>
      <a class="btn" href="/p/${enc(page.path)}?diff=${rev}">Diff</a>
      <a class="btn" href="/p/${enc(page.path)}?history">History</a>
      <a class="btn" href="/p/${enc(page.path)}">Current</a>
    </div>
    <article class="md">${sanitize(page.html)}</article>`;
  renderArticle(page, keepScroll, scrollY);
}

async function showDiff(p, rev) {
  const h = await api('/api/history?path=' + encodeURIComponent(p));
  const saves = h.versions.filter((v) => v.rev);
  const i = saves.findIndex((v) => v.rev === rev);
  if (i < 0) throw Object.assign(new Error('revision not found'), { status: 404 });
  const prev = saves[i + 1];
  const raw = (r) => api(`/api/raw/${enc(h.path)}?rev=${r}`);
  const [before, after] = await Promise.all([prev ? raw(prev.rev) : '', raw(rev)]);
  historyChrome(h.path, `Changes in ${label(h.path.split('/').pop())}`);
  const ops = lineDiff(before, after);
  const side = (v) => (v ? `${esc(fmtDate(v.ts))} ${sourceBadges(v)}` : '<span class="meta">nothing (new page)</span>');
  main.innerHTML = `
    <div class="page-actions">
      <a class="btn" href="/p/${enc(h.path)}?history">← History</a>
      <a class="btn" href="/p/${enc(h.path)}?rev=${rev}">View this version</a>
    </div>
    <h1>Changes</h1>
    <p class="meta"><code>${esc(h.path)}</code></p>
    <div class="diff-sides"><div><b>From</b> ${side(prev)}</div><div><b>To</b> ${side(saves[i])}</div></div>
    ${ops ? renderDiff(ops) : '<p class="empty">Too large to diff in the browser. Compare the raw versions instead.</p>'}`;
  window.scrollTo(0, 0);
}

async function showChanges(project, commit) {
  const q = commit ? '&commit=' + encodeURIComponent(commit) : '';
  const list = await api(`/api/history?project=${encodeURIComponent(project)}${q}`);
  document.body.classList.remove('home');
  state.page = null; state.notFound = null;
  toc.innerHTML = ''; markActive();
  crumbs.innerHTML = `<a href="/p/${enc(project)}">${esc(project)}</a><span class="sep">/</span><span>Changes</span>`;
  document.title = `Changes · ${project}`;
  main.innerHTML = `
    <h1>Changes</h1>
    <p class="meta">${commit ? `Pages that document commit <code>${esc(commit)}</code> · <a href="/p/${enc(project)}?changes">all changes</a>`
      : 'Most recent page changes in this project. Click a commit to see every page saved for it.'}</p>
    ${list.length ? `<table class="history">
      <thead><tr><th>Saved</th><th>Page</th><th>Documents</th><th>Change</th></tr></thead>
      <tbody>${list.map((v) => `<tr>
        <td title="${esc(fmtDate(v.ts))}">${ago(v.ts)}</td>
        <td><a href="/p/${enc(v.path)}${v.rev ? `?diff=${v.rev}` : '?history'}">${esc(v.path.slice(project.length + 1))}</a></td>
        <td>${v.version ? `<span class="badge">v${esc(String(v.version).replace(/^v/, ''))}</span>` : ''}${v.commit
          ? `<a class="badge mono" href="/p/${enc(project)}?changes&commit=${encodeURIComponent(v.commit)}">${esc(String(v.commit).slice(0, 7))}</a>` : ''}</td>
        <td><span class="ev ${v.event === 'delete' ? 'del' : v.event}">${v.event === 'delete' ? 'deleted' : v.event === 'create' ? 'created' : 'edited'}</span></td>
      </tr>`).join('')}</tbody></table>` : '<p class="empty">No changes recorded.</p>'}`;
  window.scrollTo(0, 0);
}

/** Line diff (LCS). Returns [[' '|'+'|'-', line], ...], or null when too large. */
function lineDiff(a, b) {
  const A = a ? a.split('\n') : [], B = b ? b.split('\n') : [];
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let ea = A.length, eb = B.length;
  while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
  const a2 = A.slice(s, ea), b2 = B.slice(s, eb), n = a2.length, m = b2.length;
  if (n * m > 4e6) return null;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    L[i][j] = a2[i] === b2[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  }
  const ops = A.slice(0, s).map((t) => [' ', t]);
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a2[i] === b2[j]) { ops.push([' ', a2[i++]]); j++; }
    else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) ops.push(['-', a2[i++]]);
    else ops.push(['+', b2[j++]]);
  }
  for (let k = ea; k < A.length; k++) ops.push([' ', A[k]]);
  return ops;
}

function renderDiff(ops, context = 3) {
  const near = new Uint8Array(ops.length);
  ops.forEach(([t], i) => {
    if (t === ' ') return;
    for (let k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++) near[k] = 1;
  });
  if (!near.some(Boolean)) return '<p class="empty">No changes.</p>';
  const rows = [];
  let skipped = 0;
  ops.forEach(([t, line], i) => {
    if (!near[i]) { skipped++; return; }
    if (skipped) { rows.push(`<div class="skip">⋯ ${skipped} unchanged line${skipped === 1 ? '' : 's'}</div>`); skipped = 0; }
    rows.push(`<div class="${t === '+' ? 'add' : t === '-' ? 'del' : 'ctx'}"><span>${t}</span>${esc(line) || ' '}</div>`);
  });
  if (skipped) rows.push(`<div class="skip">⋯ ${skipped} unchanged line${skipped === 1 ? '' : 's'}</div>`);
  return `<pre class="diff">${rows.join('')}</pre>`;
}

async function showSearch(q, project) {
  document.body.classList.toggle('home', !project);
  state.page = null; state.notFound = null;
  toc.innerHTML = ''; crumbs.innerHTML = '<span>Search</span>';
  if (searchBox.value !== q && document.activeElement !== searchBox) searchBox.value = q;
  const results = await api(`/api/search?q=${encodeURIComponent(q)}${project ? '&project=' + encodeURIComponent(project) : ''}`);
  const re = new RegExp(esc(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  main.innerHTML = `
    <h1>Search: “${esc(q)}”</h1>
    <p class="meta">${results.length} result${results.length === 1 ? '' : 's'}${project
      ? ` in <b>${esc(project)}</b> · <a href="/search?q=${encodeURIComponent(q)}">search all projects</a>` : ' across all projects'}</p>
    ${results.map((r) => `
      <a class="result" href="/p/${enc(r.path)}">
        <div class="r-title">${esc(r.title)}</div>
        <div class="r-path">${esc(r.path)}</div>
        ${r.snippet ? `<div class="r-snip">${esc(r.snippet).replace(re, (m) => `<mark>${m}</mark>`)}</div>` : ''}
      </a>`).join('')}`;
}

// ---------- page enhancements ----------
const ABS_URL = /^([a-z][\w+.-]*:|\/\/)/i;

function fixLinks(root, docPath) {
  const base = new URL('/p/' + enc(docPath), location.origin);
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (ABS_URL.test(href)) { a.target = '_blank'; a.rel = 'noopener'; continue; }
    if (href.startsWith('#') || href.startsWith('/')) continue;
    const u = new URL(href, base);
    const last = u.pathname.split('/').pop();
    const isPage = /\.(md|markdown)$/i.test(last) || !last.includes('.');
    a.setAttribute('href', isPage ? u.pathname + u.hash : '/files/' + u.pathname.slice(3));
  }
  for (const img of root.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src');
    if (ABS_URL.test(src) || src.startsWith('/') || src.startsWith('data:')) continue;
    img.src = '/files/' + new URL(src, base).pathname.slice(3);
  }
}

function buildToc(article) {
  const used = new Map();
  const items = [];
  for (const h of article.querySelectorAll('h1, h2, h3, h4')) {
    const text = h.textContent.trim();
    let slug = text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-') || 'section';
    const n = used.get(slug) || 0;
    used.set(slug, n + 1);
    if (n) slug += `-${n}`;
    h.id = slug;
    h.insertAdjacentHTML('beforeend', `<a class="anchor" href="#${slug}" aria-hidden="true">#</a>`);
    if (h.tagName !== 'H1') items.push(`<a href="#${slug}" class="l${h.tagName[1]}">${esc(text)}</a>`);
  }
  toc.innerHTML = items.length > 1 ? `<div class="toc-title">On this page</div>${items.join('')}` : '';
}

function addCopyButtons(article) {
  for (const pre of article.querySelectorAll('pre')) {
    const b = document.createElement('button');
    b.className = 'copy'; b.textContent = 'Copy';
    b.onclick = async () => {
      await navigator.clipboard?.writeText(pre.querySelector('code')?.innerText ?? pre.innerText);
      b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1200);
    };
    pre.appendChild(b);
  }
}

// ---------- live updates ----------
let treeTimer, pageTimer, homeTimer;

function onChange(paths) {
  const r = parseRoute();
  live.classList.remove('pulse'); void live.offsetWidth; live.classList.add('pulse');

  if (!r.project && !r.search) {
    clearTimeout(homeTimer);
    homeTimer = setTimeout(() => route(), 100);
    return;
  }
  const proj = state.project;
  if (!proj || !paths.some((p) => p === proj || p.startsWith(proj + '/'))) return;

  clearTimeout(treeTimer);
  treeTimer = setTimeout(loadTree, 100);

  const cur = state.page?.path;
  // History is written a moment after the file changes, so history views wait a little longer.
  const delay = r.history || r.changes || r.diff || r.rev ? 800 : 100;
  const affectsPage = r.changes || state.notFound || state.page?.generated || (cur && paths.includes(cur))
    // images or linked files next to the current page
    || (cur && paths.some((p) => !/\.(md|markdown)$/i.test(p) && p.startsWith(cur.replace(/[^/]*$/, ''))));
  if (affectsPage) {
    clearTimeout(pageTimer);
    pageTimer = setTimeout(async () => {
      await route({ keepScroll: true });
      if (state.page) toast('Page updated');
    }, delay);
  }
}

function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => { live.classList.add('on'); live.title = 'Live updates: connected'; };
  es.onerror = () => { live.classList.remove('on'); live.title = 'Live updates: reconnecting…'; };
  es.onmessage = (e) => { try { onChange(JSON.parse(e.data).paths || []); } catch { /* ignore */ } };
}

// ---------- global events ----------
document.addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target) return;
  const href = a.getAttribute('href') || '';
  if (href.startsWith('#')) {
    e.preventDefault();
    document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ behavior: 'smooth' });
    history.replaceState(null, '', href);
    return;
  }
  const u = new URL(a.href);
  if (u.origin !== location.origin) return;
  if (!(u.pathname === '/' || u.pathname.startsWith('/p/') || u.pathname === '/search')) return;
  e.preventDefault();
  navigate(u.pathname + u.search + u.hash);
});

window.addEventListener('popstate', () => route());

let searchTimer;
searchBox.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const q = searchBox.value.trim();
    const onSearch = location.pathname === '/search';
    if (q.length < 2) { if (onSearch && !q) history.back(); return; }
    const proj = state.project ? '&project=' + encodeURIComponent(state.project) : '';
    navigate(`/search?q=${encodeURIComponent(q)}${proj}`, onSearch);
  }, 250);
});
searchBox.addEventListener('keydown', (e) => { if (e.key === 'Escape') { searchBox.value = ''; searchBox.blur(); } });
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) { e.preventDefault(); searchBox.focus(); }
});
$('#menu').onclick = () => document.body.classList.toggle('nav-open');

connect();
route();
