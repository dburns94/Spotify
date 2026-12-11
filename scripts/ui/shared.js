// --- Shared utilities for all pages ---

// API helper
async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(text || 'Unexpected response');
  }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// Toast notifications
function showToast(message, isError = false) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.className = 'toast visible' + (isError ? ' error' : '');
  clearTimeout(toast._timeout);
  toast._timeout = setTimeout(() => { toast.className = 'toast'; }, 4000);
}

// HTML/attribute escaping
function escHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escAttr(str) {
  if (!str) return '';
  return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;');
}

// Render a track's artist(s) as links to their library page (/artist/:name),
// mirroring how the Spotify catalog search links artists to their discography.
// Prefers a structured `artists` array; otherwise splits the comma-joined
// `artist` string. Each name links individually so collaborations resolve to
// each artist's own library page. Falls back to plain text when no artist.
// Pass a className (e.g. 'lib-link') to style links that sit outside a table
// cell, where the .data-table td a styling doesn't reach.
// Pass currentArtist to render that name as plain text instead of a link (used
// on the artist page so the artist you're already viewing isn't self-linked).
function libraryArtistLinks(track, className = '', currentArtist = '') {
  const names = (track.artists && track.artists.length)
    ? track.artists.map(a => (typeof a === 'string' ? a : a.name))
    : (track.artist ? track.artist.split(',').map(s => s.trim()) : []);
  if (!names.length) return escHtml(track.artist || '');
  const cls = className ? ` class="${className}"` : '';
  const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const current = norm(currentArtist);
  return names
    .filter(Boolean)
    .map(name => (current && norm(name) === current)
      ? escHtml(name)
      : `<a${cls} href="/artist/${encodeURIComponent(name)}" title="View ${escAttr(name)} in your library">${escHtml(name)}</a>`)
    .join(', ');
}

// Render a track's album as a link to its in-app album view (/album/:id) when
// the album id is known, mirroring how artist names link to their library page.
// Falls back to plain album-name text when no album id is present.
function albumLink(track) {
  const name = track.album || '';
  if (!name) return '';
  const id = track.album_id;
  if (!id) return escHtml(name);
  return `<a href="/album/${encodeURIComponent(id)}" title="View album ${escAttr(name)}">${escHtml(name)}</a>`;
}

// Build a case-insensitive playlist-name -> id lookup from a playlists array
// (as returned by /api/playlists). Used to turn playlist names shown in
// "In Playlists" / "Also in" columns into links to /playlist/:id.
function buildPlaylistNameIndex(playlistList) {
  const index = new Map();
  for (const p of (playlistList || [])) {
    // First occurrence wins; keep the id for each distinct name.
    if (!index.has(p.name)) index.set(p.name, p.id);
  }
  return index;
}

// Render a list of playlist names as links to their playlist page
// (/playlist/:id), mirroring how artist names link to their library page.
// `names` is an array (or comma-joined string) of playlist names. `nameIndex`
// is a Map from name -> id (see buildPlaylistNameIndex); it falls back to the
// global `playlists` array when omitted. Names with no known id render as
// plain text (e.g. a playlist not present in the current list).
function playlistLinks(names, nameIndex) {
  const list = Array.isArray(names)
    ? names
    : (names ? String(names).split(',').map(s => s.trim()) : []);
  if (!list.length) return '';
  const idx = nameIndex
    || (typeof playlists !== 'undefined' ? buildPlaylistNameIndex(playlists) : new Map());
  return list
    .filter(Boolean)
    .map(name => {
      const id = idx.get(name);
      if (!id) return escHtml(name);
      return `<a href="/playlist/${encodeURIComponent(id)}" title="Open playlist ${escAttr(name)}">${escHtml(name)}</a>`;
    })
    .join(', ');
}

// Formatting helpers
function formatDuration(ms) {
  if (!ms) return '-';
  const totalMin = Math.floor(ms / 60000);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours === 0) return `${mins}m`;
  return `${hours}h ${mins}m`;
}

function formatTrackDuration(ms) {
  if (!ms) return '-';
  const min = Math.floor(ms / 60000);
  const sec = Math.floor((ms % 60000) / 1000);
  return `${min}:${sec.toString().padStart(2, '0')}`;
}

function formatDate(isoStr) {
  if (!isoStr) return '-';
  const d = new Date(isoStr);
  const now = new Date();
  const diffDays = Math.floor((now - d) / 86400000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 30) return `${diffDays}d ago`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo ago`;
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

function timeAgo(isoStr) {
  if (!isoStr) return '';
  const diff = Date.now() - new Date(isoStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

// Modal helper
function closeModal(id) {
  document.getElementById(id).classList.remove('visible');
}

// Queue track
async function queueTrack(uri, btn) {
  btn.disabled = true;
  btn.textContent = '...';
  try {
    await api('/api/queue', { method: 'POST', body: JSON.stringify({ uri }) });
    btn.textContent = '\u2713';
    btn.style.color = '#1DB954';
    btn.style.borderColor = '#1DB954';
    setTimeout(() => { btn.textContent = '+ Queue'; btn.style.color = ''; btn.style.borderColor = ''; btn.disabled = false; }, 2000);
  } catch (err) {
    showToast(err.message, true);
    btn.textContent = '+ Queue';
    btn.disabled = false;
  }
}

// Add tracks with duplicate check
async function addTracksWithDuplicateCheck(playlistId, uris, targetName) {
  const checkData = await api(`/api/playlist/${playlistId}/add-tracks`, {
    method: 'POST',
    body: JSON.stringify({ uris, checkOnly: true }),
  });

  if (checkData.duplicates > 0) {
    return new Promise((resolve) => {
      const text = document.getElementById('duplicatesModalText');
      const checkbox = document.getElementById('duplicatesIncludeCheckbox');
      checkbox.checked = false;

      const updateText = () => {
        const addCount = checkbox.checked ? checkData.total : checkData.newCount;
        text.textContent = `${checkData.duplicates} of ${checkData.total} track(s) already exist in "${targetName}". ${addCount} track(s) will be added.`;
      };
      updateText();
      checkbox.onchange = updateText;

      document.getElementById('duplicatesModal').classList.add('visible');

      document.getElementById('duplicatesConfirmBtn').onclick = async () => {
        closeModal('duplicatesModal');
        const skipDuplicates = !checkbox.checked;
        showToast(`Adding track(s) to "${targetName}"...`);
        const data = await api(`/api/playlist/${playlistId}/add-tracks`, {
          method: 'POST',
          body: JSON.stringify({ uris, skipDuplicates }),
        });
        resolve(data);
      };
    });
  } else {
    showToast(`Adding ${uris.length} track(s) to "${targetName}"...`);
    return await api(`/api/playlist/${playlistId}/add-tracks`, {
      method: 'POST',
      body: JSON.stringify({ uris, skipDuplicates: true }),
    });
  }
}

// Auth check
async function checkAuth() {
  try {
    const data = await api('/api/auth-status');
    const banner = document.getElementById('authBanner');
    if (!banner) return;
    if (!data.authenticated) {
      banner.classList.add('visible');
    } else {
      banner.classList.remove('visible');
    }
  } catch {
    const banner = document.getElementById('authBanner');
    if (banner) banner.classList.add('visible');
  }
}

async function startLogin() {
  try {
    const data = await api('/api/login');
    window.open(data.url, '_blank', 'width=500,height=700');
    showToast('Complete login in the popup, then actions will work.');
    const pollInterval = setInterval(async () => {
      const status = await api('/api/auth-status');
      if (status.authenticated) {
        clearInterval(pollInterval);
        const banner = document.getElementById('authBanner');
        if (banner) banner.classList.remove('visible');
        showToast('Authenticated successfully!');
      }
    }, 2000);
    setTimeout(() => clearInterval(pollInterval), 120000);
  } catch (err) {
    showToast('Login failed: ' + err.message, true);
  }
}

// Stale cache check
function checkCacheAge(cachedAt) {
  const cacheAge = Date.now() - new Date(cachedAt).getTime();
  const warning = document.getElementById('staleCacheWarning');
  if (!warning) return;
  if (cacheAge > 24 * 60 * 60 * 1000) {
    warning.classList.add('visible');
  } else {
    warning.classList.remove('visible');
  }
}

// --- URL view-state persistence (shared across pages) ---
// Read the current query string as a plain object.
function getUrlParams() {
  const out = {};
  for (const [k, v] of new URLSearchParams(window.location.search)) out[k] = v;
  return out;
}

// Write view state into the URL without reloading or adding history entries.
// Pass a plain object of key -> value; falsy/empty values are omitted so the
// URL only carries state that differs from the page defaults. Values may be
// strings, numbers, booleans, or arrays (arrays are comma-joined).
// Debounced by default so typing in a filter box doesn't thrash the address bar.
let _persistTimeout = null;
function persistParams(obj, { debounce = 0 } = {}) {
  const write = () => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null || v === false || v === '') continue;
      if (Array.isArray(v)) { if (v.length) params.set(k, v.join(',')); }
      else params.set(k, String(v));
    }
    const qs = params.toString();
    history.replaceState(null, '', qs ? `?${qs}` : window.location.pathname);
  };
  clearTimeout(_persistTimeout);
  if (debounce > 0) _persistTimeout = setTimeout(write, debounce);
  else write();
}

// Page subheader — a one-line, muted description shown under a page's h2 title
// explaining what the page shows. Keeps subhead copy/markup consistent across
// pages. `text` is treated as plain text and escaped. Returns markup for a
// full-width row so it drops below titles that live in a flex controls row.
function pageSubhead(text) {
  return `<p class="page-subhead" style="width:100%; flex-basis:100%;">${escHtml(text)}</p>`;
}

// Common header HTML generator
function getHeaderHtml(activePage) {
  return `
  <div class="header">
    <div class="header-inner">
      <div class="header-top">
        <h1><a href="/">Spotify Playlist Tools</a></h1>
        <div class="header-cache">
          <span class="header-info" id="headerInfo"></span>
          <button class="btn btn-secondary btn-small" id="cacheBtn" onclick="updateCache()">Update Cache</button>
        </div>
        <div class="header-actions">
          <a class="nav-link ${activePage === 'search' ? 'active' : ''}" href="/search">Search</a>
          <a class="nav-link ${activePage === 'playlists' ? 'active' : ''}" href="/">Playlists</a>
          <a class="nav-link ${activePage === 'artists' ? 'active' : ''}" href="/artists">Artists</a>
          <a class="nav-link ${activePage === 'users' ? 'active' : ''}" href="/users">Users</a>
          <a class="nav-link ${activePage === 'genres' ? 'active' : ''}" href="/genres">Genres</a>
          <a class="nav-link ${activePage === 'billboard' ? 'active' : ''}" href="/billboard">Billboard</a>
          <a class="nav-link ${activePage === 'duplicates' ? 'active' : ''}" href="/duplicates">Duplicates</a>
        </div>
      </div>
    </div>
  </div>`;
}

// --- Cache update progress panel ---
// A cache refresh can take minutes when many playlists changed, so the panel
// names each playlist as it's pulled from Spotify rather than leaving the user
// with an opaque spinner. Built lazily and appended to <body>, so every page
// gets it just by loading shared.js.
let _cacheUi = null;         // element refs for the panel, built once
let _cacheActiveLine = null; // the "in flight" log line, rewritten when it lands
let _cacheKind = 'cache';    // which job the panel is showing: 'cache' (own library) or 'users'

const CACHE_TITLES = {
  cache: { running: 'Updating cache', done: 'Cache updated', failed: 'Cache update failed' },
  users: { running: 'Updating users', done: 'Users updated', failed: 'User update failed' },
};

function cacheProgressPanel() {
  if (_cacheUi) return _cacheUi;

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };

  const panel = el('div', 'cache-progress');
  const head = el('div', 'cache-progress-head');
  const spinner = el('span', 'spinner');
  const title = el('span', 'cache-progress-title', 'Updating cache');
  const close = el('button', 'cache-progress-close', '\u00d7');
  close.title = 'Hide (the update keeps running)';
  close.onclick = cacheProgressHide;
  head.appendChild(spinner);
  head.appendChild(title);
  head.appendChild(close);

  const body = el('div', 'cache-progress-body');
  const status = el('div', 'cache-progress-status', 'Starting...');
  const bar = el('div', 'cache-progress-bar indeterminate');
  const fill = el('div', 'cache-progress-bar-fill');
  bar.appendChild(fill);
  const log = el('div', 'cache-progress-log');
  body.appendChild(status);
  body.appendChild(bar);
  body.appendChild(log);

  panel.appendChild(head);
  panel.appendChild(body);
  document.body.appendChild(panel);

  _cacheUi = { panel, spinner, title, status, bar, fill, log };
  return _cacheUi;
}

function cacheProgressShow() {
  cacheProgressPanel().panel.classList.add('visible');
}

function cacheProgressHide() {
  if (_cacheUi) _cacheUi.panel.classList.remove('visible');
}

function cacheProgressReset(kind = 'cache') {
  const ui = cacheProgressPanel();
  ui.log.innerHTML = '';
  _cacheActiveLine = null;
  _cacheKind = kind;
  ui.title.textContent = CACHE_TITLES[kind].running;
  ui.status.textContent = 'Starting...';
  ui.spinner.style.display = '';
  cacheProgressBar(null, null);
}

function cacheProgressStatus(text) {
  cacheProgressPanel().status.textContent = text;
}

// Stop the spinner and retitle the panel once the job reaches a terminal state.
function cacheProgressFinished(title) {
  const ui = cacheProgressPanel();
  ui.spinner.style.display = 'none';
  ui.title.textContent = title;
}

// Pass (null, null) for the indeterminate state used before a count is known.
function cacheProgressBar(current, total) {
  const ui = cacheProgressPanel();
  if (!total || total <= 0) {
    ui.bar.classList.add('indeterminate');
    ui.fill.style.width = '';
    return;
  }
  ui.bar.classList.remove('indeterminate');
  ui.fill.style.width = `${Math.min(100, Math.round((current / total) * 100))}%`;
}

// Appends a log line and returns it, so a later event can rewrite it in place
// (e.g. turning the in-flight "⟳ Playlist" line into "✓ Playlist").
function cacheProgressLog(html, cls = '') {
  const log = cacheProgressPanel().log;
  const line = document.createElement('div');
  line.className = 'line' + (cls ? ` ${cls}` : '');
  line.innerHTML = html;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
  return line;
}

const CACHE_KIND_LABELS = {
  changed: 'Refreshing changed playlists',
  new: 'Adding new playlists',
  full: 'Fetching playlists',
  update: 'Refreshing playlist',
};

// Translate one progress event from cache-data.js into panel updates.
function handleCacheEvent(ev) {
  switch (ev.phase) {
    case 'listing':
      cacheProgressStatus(ev.mode === 'full'
        ? 'Full re-fetch — reading your playlist list...'
        : 'Checking Spotify for changes...');
      cacheProgressBar(null, null);
      break;

    case 'user':
      cacheProgressStatus(ev.total > 1
        ? `Checking ${ev.name} \u2014 ${ev.current} of ${ev.total}`
        : `Checking ${ev.name}...`);
      cacheProgressBar(ev.total > 1 ? ev.current - 1 : null, ev.total > 1 ? ev.total : null);
      break;

    case 'user-error':
      cacheProgressLog(`\u2717 ${escHtml(ev.name)}: ${escHtml(ev.message)}`, 'err');
      break;

    case 'playlist-error':
      if (_cacheActiveLine) {
        _cacheActiveLine.className = 'line err';
        _cacheActiveLine.innerHTML =
          `\u2717 ${escHtml(ev.name)} <span class="count">(${escHtml(ev.message)})</span>`;
        _cacheActiveLine = null;
      }
      cacheProgressBar(ev.current, ev.total);
      break;

    case 'listed':
      cacheProgressLog(`Found ${ev.total} playlists on Spotify` + (ev.label ? ` for ${escHtml(ev.label)}` : ''));
      break;

    case 'plan':
      cacheProgressLog(
        (ev.label ? `${escHtml(ev.label)}: ` : '') +
        `${ev.changed} changed, ${ev.new} new, ${ev.unchanged} unchanged` +
        (ev.deleted ? `, ${ev.deleted} deleted` : '')
      );
      if (ev.toFetch > 0) cacheProgressBar(0, ev.toFetch);
      break;

    case 'up-to-date':
      cacheProgressLog((ev.label ? `${escHtml(ev.label)}: ` : '') + 'Everything already up to date', 'ok');
      break;

    case 'renamed':
      cacheProgressLog(`Renamed: ${escHtml(ev.from)} \u2192 ${escHtml(ev.to)}`, 'warn');
      break;

    case 'removed':
      (ev.names || []).forEach(n => cacheProgressLog(`Removed ${escHtml(n)}`, 'warn'));
      break;

    case 'playlist': {
      const label = CACHE_KIND_LABELS[ev.kind] || 'Fetching playlists';
      cacheProgressStatus(ev.total > 1
        ? `${label} \u2014 ${ev.current} of ${ev.total}`
        : `${label}...`);
      // Fill reflects completed work, so hold at current-1 until this one lands.
      cacheProgressBar(ev.current - 1, ev.total);
      _cacheActiveLine = cacheProgressLog(
        `\u27f3 ${escHtml(ev.name)} <span class="count">(${ev.tracks} tracks)</span>`,
        'active'
      );
      break;
    }

    case 'playlist-done':
      if (_cacheActiveLine) {
        _cacheActiveLine.className = 'line ok';
        _cacheActiveLine.innerHTML =
          `\u2713 ${escHtml(ev.name)} <span class="count">(${ev.tracks} tracks)</span>`;
        _cacheActiveLine = null;
      }
      cacheProgressBar(ev.current, ev.total);
      break;

    case 'liked-check':
      cacheProgressStatus('Checking Liked Songs...');
      _cacheActiveLine = cacheProgressLog('\u27f3 Liked Songs', 'active');
      break;

    case 'liked':
      cacheProgressStatus('Refreshing Liked Songs...');
      // A full pull emits this without a preceding check, so make the line then.
      if (!_cacheActiveLine) _cacheActiveLine = cacheProgressLog('\u27f3 Liked Songs', 'active');
      break;

    case 'liked-done':
      if (_cacheActiveLine) {
        _cacheActiveLine.className = 'line ok';
        _cacheActiveLine.innerHTML =
          `\u2713 Liked Songs <span class="count">(${ev.tracks} tracks)</span>`;
        _cacheActiveLine = null;
      }
      break;

    case 'liked-unchanged':
      if (_cacheActiveLine) {
        _cacheActiveLine.className = 'line';
        _cacheActiveLine.innerHTML =
          `\u2713 Liked Songs <span class="count">(unchanged, ${ev.tracks} tracks)</span>`;
        _cacheActiveLine = null;
      }
      break;

    case 'saving':
      cacheProgressStatus('Writing cache file...');
      cacheProgressBar(null, null);
      break;

    case 'genres':
      cacheProgressStatus(`Fetching genres for ${ev.newArtists} new artists...`);
      cacheProgressBar(0, ev.batches);
      break;

    case 'genres-batch':
      cacheProgressStatus(`Fetching artist genres \u2014 batch ${ev.current} of ${ev.total}`);
      cacheProgressBar(ev.current, ev.total);
      break;

    case 'genres-skipped':
      cacheProgressStatus('Artist genres already up to date');
      break;

    case 'complete':
      cacheProgressFinished(CACHE_TITLES[_cacheKind].done);
      cacheProgressStatus(ev.playlists
        ? `${ev.playlists} playlists, ${ev.tracks} tracks (${ev.sizeMB} MB)` + (ev.failed ? `, ${ev.failed} user(s) failed` : '')
        : (ev.failed ? `${ev.failed} user(s) failed` : 'Done.'));
      cacheProgressBar(1, 1);
      break;

    case 'error':
      cacheProgressFinished(CACHE_TITLES[_cacheKind].failed);
      cacheProgressStatus(ev.message || 'Unknown error');
      cacheProgressLog(escHtml(ev.message || 'Unknown error'), 'err');
      cacheProgressBar(null, 1);
      break;
  }
}

// Stream progress for the running job. Resolves with { error } once the job
// reaches a terminal event. Prefers SSE; falls back to polling if the stream
// can't be established.
function streamCacheProgress(base = '/api/cache') {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const consume = (ev) => {
      handleCacheEvent(ev);
      if (ev.phase === 'complete') finish({ error: null });
      if (ev.phase === 'error') finish({ error: ev.message || 'Cache update failed' });
      if (ev.phase === 'idle') finish({ error: 'Cache job not found.' });
    };

    // Polling fallback — used only if SSE never connects.
    const poll = async () => {
      let since = 0;
      let seenTerminal = false;
      while (!seenTerminal) {
        let data;
        try {
          data = await api(`${base}/status?since=${since}`);
        } catch (err) {
          return finish({ error: err.message });
        }
        since = data.nextIndex;
        for (const ev of data.events) {
          consume(ev);
          if (ev.phase === 'complete' || ev.phase === 'error' || ev.phase === 'idle') seenTerminal = true;
        }
        if (seenTerminal) return;
        if (!data.running) return finish({ error: data.error || null });
        await new Promise(r => setTimeout(r, 700));
      }
    };

    if (typeof EventSource === 'undefined') { poll(); return; }

    const source = new EventSource(`${base}/progress`);

    source.onmessage = (msg) => {
      let ev;
      try { ev = JSON.parse(msg.data); } catch { return; }
      consume(ev);
      if (settled) source.close();
    };

    source.onerror = () => {
      source.close();
      // A closed stream after the terminal event is expected. Otherwise the
      // stream dropped early (or never connected), so pick up via polling.
      if (!settled) poll();
    };
  });
}

// Update cache (shared across all pages via the header button).
// Pages may define window.onCacheUpdated() to re-render themselves after a
// successful update; otherwise the page is reloaded to pick up fresh data.
//
// Success and failure are reported in the progress panel, not via showToast:
// the panel is already on screen saying the same thing, and a toast would put
// half the message in the opposite corner on a wide display.
async function updateCache() {
  const btn = document.getElementById('cacheBtn');
  const restoreBtn = () => {
    if (btn) { btn.disabled = false; btn.textContent = 'Update Cache'; }
  };

  if (btn) { btn.disabled = true; btn.textContent = 'Updating...'; }
  cacheProgressReset();
  cacheProgressShow();

  try {
    const start = await api('/api/cache', { method: 'POST' });
    if (start.alreadyRunning) cacheProgressLog('Joined an update already in progress', 'warn');
  } catch (err) {
    // Couldn't even start the job — the stream never opens, so report it here.
    handleCacheEvent({ phase: 'error', message: err.message });
    restoreBtn();
    return;
  }

  // Any failure from here on is rendered by handleCacheEvent as it streams in.
  const result = await streamCacheProgress();
  restoreBtn();
  if (result.error) return;

  setTimeout(cacheProgressHide, 4000);
  try {
    if (typeof window.onCacheUpdated === 'function') {
      await window.onCacheUpdated();
    } else {
      window.location.reload();
    }
  } catch (err) {
    // The cache itself is fine; only re-rendering this page failed.
    showToast('Cache updated, but the page could not refresh: ' + err.message, true);
  }
}

// --- Other users' cache ---
// Cached user data older than this is flagged as outdated.
const USER_CACHE_STALE_MS = 7 * 24 * 60 * 60 * 1000;

function isUserCacheStale(cachedAt) {
  return !cachedAt || (Date.now() - new Date(cachedAt).getTime()) > USER_CACHE_STALE_MS;
}

// Sync other users' playlists into the per-user cache, using the same progress panel as
// "Update Cache". Pass a list of user IDs, or null/undefined for every user on the Users page.
// Pages may define window.onUserCacheUpdated() to re-render; otherwise the page reloads.
async function updateUserCache(ids, btn) {
  const original = btn ? btn.textContent : '';
  const restoreBtn = () => { if (btn) { btn.disabled = false; btn.textContent = original; } };

  if (btn) { btn.disabled = true; btn.textContent = 'Updating...'; }
  cacheProgressReset('users');
  cacheProgressShow();

  try {
    const start = await api('/api/users-cache', { method: 'POST', body: JSON.stringify(ids ? { ids } : {}) });
    if (start.alreadyRunning) cacheProgressLog('Joined an update already in progress', 'warn');
  } catch (err) {
    handleCacheEvent({ phase: 'error', message: err.message });
    restoreBtn();
    return;
  }

  const result = await streamCacheProgress('/api/users-cache');
  restoreBtn();
  if (result.error) return;

  setTimeout(cacheProgressHide, 4000);
  try {
    if (typeof window.onUserCacheUpdated === 'function') await window.onUserCacheUpdated();
    else window.location.reload();
  } catch (err) {
    showToast('Users updated, but the page could not refresh: ' + err.message, true);
  }
}

// Load and display cache info in header (shared across all pages)
let _cacheTimestamp = null;
let _cacheInterval = null;

async function loadHeaderInfo() {
  try {
    const data = await api('/api/playlists');
    _cacheTimestamp = data.cached_at;
    updateHeaderAgo();
    if (_cacheInterval) clearInterval(_cacheInterval);
    _cacheInterval = setInterval(updateHeaderAgo, 30000); // update every 30s
    checkCacheAge(data.cached_at);
    return data;
  } catch { return null; }
}

function updateHeaderAgo() {
  const el = document.getElementById('headerInfo');
  if (!el || !_cacheTimestamp) return;
  el.textContent = `Cached: ${timeAgo(_cacheTimestamp)}`;
}

// Duplicates modal HTML (shared across pages that add tracks)
function getDuplicatesModalHtml() {
  return `
  <div class="modal-overlay" id="duplicatesModal">
    <div class="modal">
      <h3>Duplicates Detected</h3>
      <p id="duplicatesModalText"></p>
      <label style="display:inline-flex; align-items:center; gap:6px; margin-bottom:16px; font-size:13px; color:#888; cursor:pointer; line-height:1;">
        <input type="checkbox" id="duplicatesIncludeCheckbox" style="accent-color:#1DB954; width:14px; height:14px; flex-shrink:0; margin:0;"> Include duplicates anyway
      </label>
      <div class="modal-actions">
        <button class="btn btn-secondary" onclick="closeModal('duplicatesModal')">Cancel</button>
        <button class="btn btn-primary" id="duplicatesConfirmBtn">Add Tracks</button>
      </div>
    </div>
  </div>`;
}
