/**
 * Local web UI server for Spotify playlist tools.
 *
 * Usage:
 *   node scripts/server.js
 *   npm run ui
 *
 * Opens http://localhost:3000 with a playlist management dashboard.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync, spawn } = require('child_process');
const { authenticate, PROFILE } = require('./auth');
const { GENRE_CHARTS, getChartRange } = require('./billboard-genres');

const app = express();
const PORT = 3000;

const CACHE_FILE = path.resolve(__dirname, '..', 'data', `spotify-cache-${PROFILE}.json`);
const TOKEN_FILE = path.resolve(__dirname, '..', 'data', `.spotify-token-${PROFILE}.json`);
const DELETE_LOG = path.resolve(__dirname, '..', 'data', 'delete-log.json');
const SCAN_EXCLUSIONS_FILE = path.resolve(__dirname, '..', 'data', `scan-exclusions-${PROFILE}.json`);

// Load env
const envPath = path.resolve(__dirname, '..', '.env');
const envContent = fs.readFileSync(envPath, 'utf-8');
envContent.split('\n').forEach(line => {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return;
  const [key, ...valueParts] = trimmed.split('=');
  process.env[key.trim()] = valueParts.join('=').trim();
});

const CLIENT_ID = process.env[`SPOTIFY_${PROFILE}_CLIENT_ID`];
const CLIENT_SECRET = process.env[`SPOTIFY_${PROFILE}_CLIENT_SECRET`];
const REGISTERED_REDIRECT_URI = process.env[`SPOTIFY_${PROFILE}_REDIRECT_URI`] || 'http://127.0.0.1:8080/spotify_api';
const UI_REDIRECT_URI = `http://127.0.0.1:${PORT}/api/oauth-callback`;
const SCOPES = 'playlist-read-private playlist-read-collaborative playlist-modify-public playlist-modify-private user-library-read user-top-read user-modify-playback-state';

app.use(express.json());

// --- Page routes (multi-page UI) ---
const UI_DIR = path.resolve(__dirname, 'ui');
app.get('/', (req, res) => res.sendFile(path.join(UI_DIR, 'playlists.html')));
app.get('/playlist/:id', (req, res) => res.sendFile(path.join(UI_DIR, 'playlist.html')));
app.get('/artist/:name', (req, res) => res.sendFile(path.join(UI_DIR, 'artist.html')));
app.get('/discography/:name', (req, res) => res.sendFile(path.join(UI_DIR, 'discography.html')));
app.get('/album/:id', (req, res) => res.sendFile(path.join(UI_DIR, 'album.html')));
app.get('/artists', (req, res) => res.sendFile(path.join(UI_DIR, 'artists.html')));
app.get('/genres', (req, res) => res.sendFile(path.join(UI_DIR, 'genres.html')));
app.get('/genre/:name', (req, res) => res.sendFile(path.join(UI_DIR, 'genre.html')));
app.get('/billboard', (req, res) => res.sendFile(path.join(UI_DIR, 'billboard.html')));
app.get('/duplicates', (req, res) => res.sendFile(path.join(UI_DIR, 'duplicates.html')));
app.get('/search', (req, res) => res.sendFile(path.join(UI_DIR, 'search.html')));
app.get('/users', (req, res) => res.sendFile(path.join(UI_DIR, 'users.html')));
app.get('/user/:id', (req, res) => res.sendFile(path.join(UI_DIR, 'user.html')));
app.get('/user-playlist/:id', (req, res) => res.sendFile(path.join(UI_DIR, 'user-playlist.html')));

// Static files (CSS, JS)
app.use(express.static(UI_DIR));

// --- OAuth for web UI ---
let pendingAuthState = null;
let pendingCodeVerifier = null;

app.get('/api/login', (req, res) => {
  const codeVerifier = crypto.randomBytes(32).toString('hex').slice(0, 64);
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex').slice(0, 16);

  pendingAuthState = state;
  pendingCodeVerifier = codeVerifier;

  // Use the registered redirect URI
  const redirectUri = REGISTERED_REDIRECT_URI;
  const redirectUrl = new URL(redirectUri);
  const callbackPort = parseInt(redirectUrl.port, 10);
  const callbackPath = redirectUrl.pathname;

  // Start a temporary server on the callback port to catch the OAuth response
  const http = require('http');
  const callbackServer = http.createServer(async (cbReq, cbRes) => {
    const url = new URL(cbReq.url, `http://127.0.0.1:${callbackPort}`);
    if (url.pathname !== callbackPath) return;

    const code = url.searchParams.get('code');
    const returnedState = url.searchParams.get('state');
    const error = url.searchParams.get('error');

    if (error || returnedState !== pendingAuthState) {
      cbRes.writeHead(400, { 'Content-Type': 'text/html' });
      cbRes.end(`<h1>Auth Error</h1><p>${error || 'State mismatch'}</p>`);
      callbackServer.close();
      return;
    }

    try {
      const params = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        code_verifier: pendingCodeVerifier,
      });

      const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });

      if (!tokenRes.ok) {
        const err = await tokenRes.text();
        cbRes.writeHead(500, { 'Content-Type': 'text/html' });
        cbRes.end(`<h1>Token Error</h1><p>${err}</p>`);
        callbackServer.close();
        return;
      }

      const tokenData = await tokenRes.json();
      tokenData.obtained_at = Date.now();
      fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokenData, null, 2));

      cbRes.writeHead(200, { 'Content-Type': 'text/html' });
      cbRes.end('<h1>Authenticated!</h1><p>You can close this tab and return to the dashboard.</p><script>setTimeout(()=>window.close(),2000)</script>');
    } catch (err) {
      cbRes.writeHead(500, { 'Content-Type': 'text/html' });
      cbRes.end(`<h1>Error</h1><p>${err.message}</p>`);
    }

    callbackServer.close();
  });

  callbackServer.listen(callbackPort, '127.0.0.1', () => {
    const authUrl = new URL('https://accounts.spotify.com/authorize');
    authUrl.searchParams.set('client_id', CLIENT_ID);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', SCOPES);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('code_challenge', codeChallenge);

    res.json({ url: authUrl.toString() });
  });

  // Auto-close callback server after 2 minutes if unused
  setTimeout(() => { try { callbackServer.close(); } catch {} }, 120000);
});

app.get('/api/oauth-callback', async (req, res) => {
  // Fallback if the redirect URI points to port 3000
  const { code, state, error } = req.query;

  if (error) return res.status(400).send(`<h1>Auth Error</h1><p>${error}</p><script>setTimeout(()=>window.close(),3000)</script>`);
  if (state !== pendingAuthState) return res.status(400).send('<h1>State mismatch</h1>');

  try {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: UI_REDIRECT_URI,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code_verifier: pendingCodeVerifier,
    });

    const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!tokenRes.ok) {
      const err = await tokenRes.text();
      return res.status(500).send(`<h1>Token Error</h1><p>${err}</p>`);
    }

    const tokenData = await tokenRes.json();
    tokenData.obtained_at = Date.now();
    fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokenData, null, 2));

    res.send('<h1>Authenticated!</h1><p>You can close this tab and return to the dashboard.</p><script>setTimeout(()=>window.close(),2000)</script>');
  } catch (err) {
    res.status(500).send(`<h1>Error</h1><p>${err.message}</p>`);
  }
});

// --- Auth status ---
app.get('/api/auth-status', (req, res) => {
  if (!fs.existsSync(TOKEN_FILE)) {
    return res.json({ authenticated: false, message: 'No token file. Login required.' });
  }
  try {
    const token = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf-8'));
    const elapsed = Date.now() - (token.obtained_at || 0);
    const expired = elapsed >= (token.expires_in - 60) * 1000;
    if (expired && !token.refresh_token) {
      return res.json({ authenticated: false, message: 'Token expired. Login required.' });
    }
    // Has refresh token or not expired â€” good to go
    res.json({ authenticated: true });
  } catch {
    res.json({ authenticated: false, message: 'Token file corrupted. Login required.' });
  }
});

// --- Helpers ---
function loadCache() {
  if (!fs.existsSync(CACHE_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
  } catch {
    return null;
  }
}

function logDelete(entry) {
  let log = [];
  if (fs.existsSync(DELETE_LOG)) {
    try { log = JSON.parse(fs.readFileSync(DELETE_LOG, 'utf-8')); } catch {}
  }
  log.push({ ...entry, deletedAt: new Date().toISOString() });
  fs.writeFileSync(DELETE_LOG, JSON.stringify(log, null, 2));
}

function loadExclusions() {
  if (!fs.existsSync(SCAN_EXCLUSIONS_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(SCAN_EXCLUSIONS_FILE, 'utf-8')); } catch { return []; }
}

function saveExclusions(ids) {
  fs.writeFileSync(SCAN_EXCLUSIONS_FILE, JSON.stringify(ids, null, 2));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function spotifyFetch(url, accessToken, options = {}) {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    ...options,
  });

  if (response.status === 429) {
    const retryAfter = parseInt(response.headers.get('retry-after') || '5', 10);
    await sleep(retryAfter * 1000);
    return spotifyFetch(url, accessToken, options);
  }

  return response;
}

async function getPlaylistTracks(playlistId, accessToken) {
  const tracks = [];
  let url = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100&fields=items(added_at,track(id,name,uri,explicit,popularity,duration_ms,artists(name),album(name,release_date))),next`;

  while (url) {
    const res = await spotifyFetch(url, accessToken);
    if (!res.ok) {
      const err = new Error(`Failed to get tracks: ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    for (const item of data.items) {
      if (item.track && item.track.id) {
        tracks.push({
          id: item.track.id,
          name: item.track.name,
          uri: item.track.uri,
          artists: item.track.artists || [],
          album: item.track.album || {},
          duration_ms: item.track.duration_ms || 0,
          explicit: item.track.explicit || false,
          popularity: item.track.popularity || 0,
          added_at: item.added_at,
        });
      }
    }
    url = data.next;
    if (url) await sleep(100);
  }

  return tracks;
}

async function reorderPlaylist(playlistId, uris, accessToken) {
  const firstBatch = uris.slice(0, 100);
  const res = await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
    method: 'PUT',
    body: JSON.stringify({ uris: firstBatch }),
  });
  if (!res.ok) throw new Error(`Reorder failed: ${res.status}`);

  for (let i = 100; i < uris.length; i += 100) {
    const batch = uris.slice(i, i + 100);
    const addRes = await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
      method: 'POST',
      body: JSON.stringify({ uris: batch }),
    });
    if (!addRes.ok) throw new Error(`Reorder append failed: ${addRes.status}`);
    await sleep(150);
  }
}

function shuffleArray(arr) {
  const result = [...arr];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/**
 * Refetch a single playlist from Spotify and upsert it in the local cache.
 * Call after any playlist modification to keep cache in sync.
 */
async function refreshPlaylistCache(playlistId, accessToken) {
  const cache = loadCache();
  if (!cache) return;

  // Fetch playlist metadata
  const metaRes = await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}?fields=id,name,owner(id),public`, accessToken);
  if (!metaRes.ok) return; // silently fail if playlist was deleted
  const meta = await metaRes.json();

  // Fetch tracks
  const tracks = await getPlaylistTracks(playlistId, accessToken);

  // Upsert in cache
  const idx = cache.user_playlists.findIndex(p => p.id === playlistId);
  const entry = {
    id: meta.id,
    name: meta.name,
    owner: meta.owner?.id || '',
    public: meta.public,
    tracks,
  };

  if (idx >= 0) {
    cache.user_playlists[idx] = entry;
  } else {
    cache.user_playlists.unshift(entry);
  }

  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
}

// --- API Routes ---

// Get all playlists from cache
app.get('/api/playlists', (req, res) => {
  const cache = loadCache();
  if (!cache) return res.status(404).json({ error: 'No cache found. Run npm run cache first.' });

  // Determine the current user's owner identifiers (could be user ID or display name)
  const ownerCounts = new Map();
  for (const p of cache.user_playlists) {
    if (p.owner) ownerCounts.set(p.owner, (ownerCounts.get(p.owner) || 0) + 1);
  }
  // The owner with the most playlists is the current user; also include "You" (Liked Songs)
  const currentUserOwners = new Set(['You']);
  if (ownerCounts.size > 0) {
    const topOwner = [...ownerCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    currentUserOwners.add(topOwner);
    // Also add second-most if close (handles mixed ID/display name from different cache sources)
    const sorted = [...ownerCounts.entries()].sort((a, b) => b[1] - a[1]);
    if (sorted.length > 1 && sorted[1][1] > sorted.length * 0.2) {
      currentUserOwners.add(sorted[1][0]);
    }
  }

  const playlists = cache.user_playlists.map((p, i) => {
    // Compute last modified (most recent added_at)
    let lastModified = null;
    let totalDurationMs = 0;
    for (const track of p.tracks) {
      if (track.added_at && (!lastModified || track.added_at > lastModified)) {
        lastModified = track.added_at;
      }
      totalDurationMs += track.duration_ms || 0;
    }

    return {
      id: p.id,
      name: p.name,
      tracks: p.tracks.length,
      owner: p.owner,
      isOwned: currentUserOwners.has(p.owner),
      public: p.public,
      lastModified,
      durationMs: totalDurationMs,
      index: i,
    };
  });

  res.json({ playlists, cached_at: cache.cached_at, profile: PROFILE, scanExclusions: loadExclusions() });
});

// Get/set scan exclusions
app.get('/api/scan-exclusions', (req, res) => {
  res.json({ exclusions: loadExclusions() });
});

app.put('/api/scan-exclusions/:id', (req, res) => {
  const exclusions = loadExclusions();
  if (!exclusions.includes(req.params.id)) {
    exclusions.push(req.params.id);
    saveExclusions(exclusions);
  }
  res.json({ success: true, excluded: true });
});

app.delete('/api/scan-exclusions/:id', (req, res) => {
  let exclusions = loadExclusions();
  exclusions = exclusions.filter(id => id !== req.params.id);
  saveExclusions(exclusions);
  res.json({ success: true, excluded: false });
});

// --- Cache update job ---
//
// cache-data.js is spawned (not execSync'd) so its progress can be streamed to
// the browser while it runs. The script prints `##PROGRESS##{json}` lines when
// given --progress; those are parsed here, buffered on the job, and pushed to
// any connected SSE listeners. Buffering matters: the client POSTs to start the
// job and only then opens the stream, so early events must be replayed.
const CACHE_PROGRESS_SENTINEL = '##PROGRESS##';
const CACHE_JOB_TIMEOUT_MS = 30 * 60 * 1000; // a full pull of a large library is slow
let cacheJob = null;

function startCacheJob() {
  if (cacheJob && cacheJob.running) return cacheJob;

  const scriptPath = path.resolve(__dirname, 'cache-data.js');
  const child = spawn(process.execPath, [scriptPath, '--progress'], {
    cwd: path.resolve(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const job = {
    child,
    running: true,
    startedAt: Date.now(),
    events: [],
    error: null,
    listeners: new Set(),
  };
  cacheJob = job;

  const emit = (event) => {
    job.events.push(event);
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of job.listeners) {
      try { res.write(payload); } catch {}
    }
  };

  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString();
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop(); // keep the trailing partial line
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith(CACHE_PROGRESS_SENTINEL)) {
        try { emit(JSON.parse(trimmed.slice(CACHE_PROGRESS_SENTINEL.length))); } catch {}
      } else if (trimmed) {
        console.log(`  [cache] ${trimmed}`); // mirror human output to the server console
      }
    }
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString();
    process.stderr.write(chunk);
  });

  child.on('error', (err) => { job.error = err.message; });

  const timeout = setTimeout(() => {
    if (!job.running) return;
    job.error = 'Cache update timed out.';
    try { child.kill(); } catch {}
  }, CACHE_JOB_TIMEOUT_MS);

  child.on('close', (code) => {
    clearTimeout(timeout);
    job.running = false;
    job.exitCode = code;
    if (code !== 0 && !job.error) {
      const tail = stderrBuf.trim().split('\n').slice(-3).join(' ').trim();
      job.error = tail || `cache-data.js exited with code ${code}`;
    }
    // Guarantee a terminal event so clients always know the job ended.
    const last = job.events[job.events.length - 1];
    if (!last || (last.phase !== 'complete' && last.phase !== 'error')) {
      emit(job.error ? { phase: 'error', message: job.error } : { phase: 'complete' });
    }
    for (const res of job.listeners) {
      try { res.end(); } catch {}
    }
    job.listeners.clear();
  });

  return job;
}

// Start a cache update (smart sync). Returns immediately â€” progress is streamed
// from /api/cache/progress so the UI can show which playlist is being pulled.
app.post('/api/cache', (req, res) => {
  const alreadyRunning = !!(cacheJob && cacheJob.running);
  startCacheJob();
  res.json({ success: true, started: !alreadyRunning, alreadyRunning });
});

// Live progress stream for the running (or most recent) cache job.
app.get('/api/cache/progress', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const job = cacheJob;
  if (!job) {
    res.write(`data: ${JSON.stringify({ phase: 'idle' })}\n\n`);
    return res.end();
  }

  // Replay everything so far, then attach for the rest.
  for (const event of job.events) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  if (!job.running) return res.end();

  job.listeners.add(res);
  const keepAlive = setInterval(() => {
    try { res.write(': keep-alive\n\n'); } catch {}
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAlive);
    job.listeners.delete(res);
  });
});

// Polling fallback for clients that can't hold an SSE connection open.
// Pass ?since=<nextIndex> to get only events emitted since the last poll.
app.get('/api/cache/status', (req, res) => {
  if (!cacheJob) {
    return res.json({ running: false, error: null, events: [], nextIndex: 0 });
  }
  const since = Math.max(0, parseInt(req.query.since, 10) || 0);
  res.json({
    running: cacheJob.running,
    error: cacheJob.error,
    events: cacheJob.events.slice(since),
    nextIndex: cacheJob.events.length,
  });
});

// Search tracks
app.get('/api/search', (req, res) => {
  const query = (req.query.q || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (!query) return res.json({ results: [] });

  const cache = loadCache();
  if (!cache) return res.status(404).json({ error: 'No cache' });

  const results = new Map();
  for (const pl of cache.user_playlists) {
    for (const track of pl.tracks) {
      const name = track.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const artists = track.artists
        ? track.artists.map(a => a.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')).join(' ')
        : (track.artist || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (name.includes(query) || artists.includes(query)) {
        if (!results.has(track.id)) {
          results.set(track.id, {
            id: track.id,
            name: track.name,
            uri: track.uri,
            artist: track.artists ? track.artists.map(a => a.name).join(', ') : (track.artist || ''),
            popularity: track.popularity || 0,
            playlists: [],
          });
        }
        results.get(track.id).playlists.push(pl.name);
      }
    }
  }

  const sorted = [...results.values()]
    .map(r => ({ ...r, playlists: [...new Set(r.playlists)] }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 100);

  res.json({ results: sorted, total: results.size });
});

// Shuffle a playlist
app.post('/api/shuffle/:id', async (req, res) => {
  try {
    const accessToken = await authenticate();
    const playlistId = req.params.id;

    const tracks = await getPlaylistTracks(playlistId, accessToken);
    const shuffled = shuffleArray(tracks);
    const uris = shuffled.map(t => t.uri);

    await reorderPlaylist(playlistId, uris, accessToken);
    await refreshPlaylistCache(playlistId, accessToken);
    res.json({ success: true, message: `Shuffled ${tracks.length} tracks.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Sort a playlist
app.post('/api/sort/:id', async (req, res) => {
  try {
    const accessToken = await authenticate();
    const playlistId = req.params.id;
    const sortBy = req.body.sortBy || 'title';

    const tracks = await getPlaylistTracks(playlistId, accessToken);
    const sorted = [...tracks];

    switch (sortBy) {
      case 'title':
        sorted.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
        break;
      case 'artist':
        sorted.sort((a, b) => {
          const aArtist = (a.artists?.[0]?.name || '').toLowerCase();
          const bArtist = (b.artists?.[0]?.name || '').toLowerCase();
          const cmp = aArtist.localeCompare(bArtist);
          return cmp !== 0 ? cmp : a.name.toLowerCase().localeCompare(b.name.toLowerCase());
        });
        break;
      case 'date-added':
        sorted.sort((a, b) => new Date(b.added_at) - new Date(a.added_at));
        break;
      case 'date-added-asc':
        sorted.sort((a, b) => new Date(a.added_at) - new Date(b.added_at));
        break;
      case 'release-date':
        sorted.sort((a, b) => (a.album?.release_date || '').localeCompare(b.album?.release_date || ''));
        break;
      case 'release-date-desc':
        sorted.sort((a, b) => (b.album?.release_date || '').localeCompare(a.album?.release_date || ''));
        break;
      case 'popularity':
        sorted.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
        break;
      case 'popularity-asc':
        sorted.sort((a, b) => (a.popularity || 0) - (b.popularity || 0));
        break;
      default:
        return res.status(400).json({ error: `Unknown sort: ${sortBy}` });
    }

    const uris = sorted.map(t => t.uri);
    await reorderPlaylist(playlistId, uris, accessToken);
    await refreshPlaylistCache(playlistId, accessToken);
    res.json({ success: true, message: `Sorted ${tracks.length} tracks by ${sortBy}.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete a playlist
app.delete('/api/playlist/:id', async (req, res) => {
  try {
    const accessToken = await authenticate();
    const playlistId = req.params.id;

    // Grab playlist info from cache before deleting
    const cache = loadCache();
    const playlist = cache?.user_playlists?.find(p => p.id === playlistId);

    const delRes = await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/followers`, accessToken, {
      method: 'DELETE',
    });

    if (!delRes.ok) {
      const err = await delRes.text();
      throw new Error(`Delete failed: ${delRes.status} - ${err}`);
    }

    // Log the deletion
    logDelete({
      type: 'playlist',
      playlist: playlist?.name || playlistId,
      trackCount: playlist?.tracks?.length || 0,
      tracks: (playlist?.tracks || []).map(t => t.name),
    });

    // Remove from cache
    if (cache) {
      cache.user_playlists = cache.user_playlists.filter(p => p.id !== playlistId);
      fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
    }

    res.json({ success: true, message: 'Playlist deleted.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Combine playlists into a shuffled random playlist
app.post('/api/combine', async (req, res) => {
  try {
    const { playlistIds, name } = req.body;
    if (!playlistIds || playlistIds.length === 0) {
      return res.status(400).json({ error: 'No playlists selected.' });
    }

    const cache = loadCache();
    if (!cache) return res.status(404).json({ error: 'No cache' });

    const accessToken = await authenticate();

    // Collect all tracks, deduplicate
    const seen = new Set();
    const allTracks = [];
    const selectedNames = [];

    for (const id of playlistIds) {
      const pl = cache.user_playlists.find(p => p.id === id);
      if (!pl) continue;
      selectedNames.push(pl.name);
      for (const track of pl.tracks) {
        if (!seen.has(track.id)) {
          seen.add(track.id);
          allTracks.push(track);
        }
      }
    }

    // Shuffle
    const shuffled = shuffleArray(allTracks);
    const uris = shuffled.map(t => t.uri);

    // Determine playlist name
    const playlistName = (name || `${selectedNames.join(' + ')} - Random`).slice(0, 100);
    const description = `Shuffled: ${selectedNames.join(', ')}. Generated ${new Date().toISOString().split('T')[0]}.`.slice(0, 300);

    // Get user ID
    const meRes = await spotifyFetch('https://api.spotify.com/v1/me', accessToken);
    const me = await meRes.json();
    const userId = me.id;

    // Check if playlist exists
    let targetPlaylist;
    let url = 'https://api.spotify.com/v1/me/playlists?limit=50';
    while (url) {
      const plRes = await spotifyFetch(url, accessToken);
      const plData = await plRes.json();
      const match = plData.items.find(p => p.name === playlistName && p.owner.id === userId);
      if (match) { targetPlaylist = match; break; }
      url = plData.next;
      if (url) await sleep(100);
    }

    if (targetPlaylist) {
      // Update description
      await spotifyFetch(`https://api.spotify.com/v1/playlists/${targetPlaylist.id}`, accessToken, {
        method: 'PUT',
        body: JSON.stringify({ description }),
      });
    } else {
      // Create new
      const createRes = await spotifyFetch(`https://api.spotify.com/v1/users/${userId}/playlists`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ name: playlistName, public: false, description }),
      });
      targetPlaylist = await createRes.json();
    }

    // Add tracks
    await reorderPlaylist(targetPlaylist.id, uris, accessToken);
    await refreshPlaylistCache(targetPlaylist.id, accessToken);

    res.json({
      success: true,
      message: `"${playlistName}" â€” ${uris.length} tracks (shuffled).`,
      playlistName,
      trackCount: uris.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get tracks for a specific playlist
app.get('/api/playlist/:id/tracks', (req, res) => {
  const cache = loadCache();
  if (!cache) return res.status(404).json({ error: 'No cache' });

  const pl = cache.user_playlists.find(p => p.id === req.params.id);
  if (!pl) return res.status(404).json({ error: 'Playlist not found' });

  // Build cross-reference map if requested
  let xrefMap = null;
  if (req.query.xref === '1') {
    xrefMap = new Map();
    for (const other of cache.user_playlists) {
      if (other.id === req.params.id) continue;
      for (const t of other.tracks) {
        if (!xrefMap.has(t.id)) xrefMap.set(t.id, []);
        if (!xrefMap.get(t.id).includes(other.name)) xrefMap.get(t.id).push(other.name);
      }
    }
  }

  // Build genre map if requested
  let genreMap = null;
  if (req.query.genres === '1') {
    genreMap = new Map(); // artistName (lowercase) -> genres[]
    const GENRE_CACHE_FILE = path.resolve(__dirname, '..', 'cli', 'data', 'artist-genres-cache.json');
    if (fs.existsSync(GENRE_CACHE_FILE)) {
      try {
        const genreCache = JSON.parse(fs.readFileSync(GENRE_CACHE_FILE, 'utf-8'));
        for (const entry of Object.values(genreCache)) {
          if (entry.name && entry.genres && entry.genres.length > 0) {
            genreMap.set(entry.name.toLowerCase(), entry.genres);
          }
        }
      } catch {}
    }
  }

  const tracks = pl.tracks.map(t => {
    const track = {
      id: t.id,
      name: t.name,
      uri: t.uri,
      artist: t.artists ? t.artists.map(a => a.name).join(', ') : (t.artist || ''),
      album: t.album?.name || '',
      release_date: t.album?.release_date || '',
      duration_ms: t.duration_ms,
      explicit: t.explicit,
      popularity: t.popularity,
      added_at: t.added_at,
    };
    if (xrefMap) {
      track.alsoIn = xrefMap.get(t.id) || [];
    }
    if (genreMap) {
      const artists = t.artists ? t.artists.map(a => a.name) : [t.artist || ''];
      const allGenres = new Set();
      for (const name of artists) {
        const g = genreMap.get(name.toLowerCase());
        if (g) g.forEach(genre => allGenres.add(genre));
      }
      track.genres = [...allGenres];
    }
    return track;
  });

  res.json({ name: pl.name, id: pl.id, tracks });
});

// --- Users (playlist owners + manually added friends) ---
// Spotify's API can't list who you follow, so "users" are the owners of playlists
// in the cache plus IDs you add by hand. Only public data is visible for others.
// One file holds everything we know about other users, keyed by Spotify user ID:
//   { "<id>": { "name": "Spotify display name", "alias": "your nickname", "pinned": true } }
// Missing keys mean "not set". Entries with nothing set are removed.
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, `users-${PROFILE}.json`);

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return fallback; }
}

function loadUserStore() {
  return readJson(USERS_FILE, {});
}

function updateUser(id, patch) {
  const store = loadUserStore();
  const entry = { ...store[id] };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === '' || value === false || value === null) delete entry[key];
    else entry[key] = value;
  }
  if (Object.keys(entry).length === 0) delete store[id]; else store[id] = entry;
  fs.writeFileSync(USERS_FILE, JSON.stringify(store, null, 2));
}

// One-time merge of the earlier three-file layout (friends / user-names / user-aliases)
(function migrateLegacyUserFiles() {
  if (fs.existsSync(USERS_FILE)) return;
  const legacy = {
    friends: path.join(DATA_DIR, `friends-${PROFILE}.json`),
    names: path.join(DATA_DIR, `user-names-${PROFILE}.json`),
    aliases: path.join(DATA_DIR, `user-aliases-${PROFILE}.json`),
  };
  if (!Object.values(legacy).some(f => fs.existsSync(f))) return;

  const store = {};
  const entryFor = id => (store[id] = store[id] || {});
  for (const id of readJson(legacy.friends, [])) entryFor(id).pinned = true;
  for (const [id, name] of Object.entries(readJson(legacy.names, {}))) if (name) entryFor(id).name = name;
  for (const [id, alias] of Object.entries(readJson(legacy.aliases, {}))) if (alias) entryFor(id).alias = alias;

  fs.writeFileSync(USERS_FILE, JSON.stringify(store, null, 2));
  for (const f of Object.values(legacy)) if (fs.existsSync(f)) fs.unlinkSync(f);
  console.log(`Migrated user data into ${path.basename(USERS_FILE)}`);
})();

// --- Users debug log ---
// Every Spotify call made for the Users feature is logged (JSON lines) to
// data/logs/users-<profile>.log and the server console, with status code, timing and,
// for failures, the start of Spotify's response body. Rotates at 1 MB.
const LOG_DIR = path.join(DATA_DIR, 'logs');
const USERS_LOG = path.join(LOG_DIR, `users-${PROFILE}.log`);
const USERS_LOG_MAX_BYTES = 1024 * 1024;

function userLog(entry) {
  const line = JSON.stringify({ t: new Date().toISOString(), ...entry });
  console.log(`  [users] ${line}`);
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(USERS_LOG) && fs.statSync(USERS_LOG).size > USERS_LOG_MAX_BYTES) {
      fs.renameSync(USERS_LOG, USERS_LOG + '.old');
    }
    fs.appendFileSync(USERS_LOG, line + '\n');
  } catch {}
}

async function userApiFetch(label, url, accessToken, options) {
  const started = Date.now();
  const shortUrl = url.replace('https://api.spotify.com/v1', '');
  const method = options?.method || 'GET';
  try {
    const res = await spotifyFetch(url, accessToken, options);
    const entry = { label, method, url: shortUrl, status: res.status, ms: Date.now() - started };
    if (!res.ok) {
      try { entry.body = (await res.clone().text()).slice(0, 300); } catch {}
    }
    userLog(entry);
    return res;
  } catch (err) {
    userLog({ label, method, url: shortUrl, error: err.message, ms: Date.now() - started });
    throw err;
  }
}

// --- Per-user cache ---
// data/user-cache-<profile>/<userId>.json holds one user's profile, public playlist
// list and (when readable) each playlist's tracks. Syncing compares snapshot_id so only
// new or changed playlists are re-downloaded. Safe to delete; it rebuilds on update.
const USER_CACHE_DIR = path.join(DATA_DIR, `user-cache-${PROFILE}`);

function userCacheFile(id) {
  return path.join(USER_CACHE_DIR, encodeURIComponent(id).replace(/\./g, '%2E') + '.json');
}

function loadUserCache(id) {
  return readJson(userCacheFile(id), null);
}

function saveUserCache(id, data) {
  fs.mkdirSync(USER_CACHE_DIR, { recursive: true });
  const file = userCacheFile(id);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
  return fs.statSync(file).size;
}

// Users shown on the Users page: owners of playlists in your cache (except you) plus pinned users.
function collectUsers(cache) {
  const mine = currentUserOwnerIds(cache);
  const users = new Map();
  for (const p of cache.user_playlists) {
    if (!p.owner || mine.has(p.owner)) continue;
    const u = users.get(p.owner) || { id: p.owner, savedPlaylists: [], isFriend: false };
    u.savedPlaylists.push({ id: p.id, name: p.name, tracks: p.tracks.length });
    users.set(p.owner, u);
  }
  const store = loadUserStore();
  for (const [id, info] of Object.entries(store)) {
    if (info.pinned && !users.has(id)) users.set(id, { id, savedPlaylists: [], isFriend: false });
  }
  for (const u of users.values()) {
    const info = store[u.id] || {};
    u.isFriend = !!info.pinned;
    u.name = info.name || '';
    u.alias = info.alias || '';
  }
  return users;
}

// Pull one user's profile and playlists from Spotify into their cache file.
// `emit` sends progress events in the same shape the own-cache progress window understands.
async function syncUserCache(id, accessToken, emit, label, totals) {
  const enc = encodeURIComponent(id);

  const profileRes = await userApiFetch('sync: profile', `https://api.spotify.com/v1/users/${enc}`, accessToken);
  if (!profileRes.ok) throw new Error(`profile lookup returned ${profileRes.status}`);
  const profile = await profileRes.json();
  updateUser(id, { name: profile.display_name || id });

  const listed = [];
  let url = `https://api.spotify.com/v1/users/${enc}/playlists?limit=50`;
  while (url) {
    const r = await userApiFetch('sync: playlists', url, accessToken);
    if (!r.ok) throw new Error(`playlist list returned ${r.status}`);
    const data = await r.json();
    for (const p of data.items || []) if (p) listed.push(p);
    url = data.next;
    if (url) await sleep(100);
  }

  const previous = loadUserCache(id);
  const prevById = new Map((previous?.playlists || []).map(p => [p.id, p]));

  const entries = [];
  const toFetch = []; // { entry, kind }
  for (const p of listed) {
    const entry = {
      id: p.id,
      name: p.name,
      description: p.description || '',
      image: p.images?.[0]?.url || null,
      url: p.external_urls?.spotify || `https://open.spotify.com/playlist/${p.id}`,
      tracks_total: p.tracks?.total ?? p.items?.total ?? null,
      snapshot_id: p.snapshot_id || null,
      tracks: null,
    };
    const old = prevById.get(p.id);
    if (!old) {
      toFetch.push({ entry, kind: 'new' });
    } else if (!entry.snapshot_id || old.snapshot_id !== entry.snapshot_id) {
      toFetch.push({ entry, kind: 'changed' });
    } else if (!old.tracks && !old.tracks_blocked) {
      toFetch.push({ entry, kind: 'changed' }); // earlier fetch failed for a transient reason
    } else {
      entry.tracks = old.tracks;
      entry.tracks_error = old.tracks_error;
      entry.tracks_blocked = old.tracks_blocked;
    }
    entries.push(entry);
  }

  const listedIds = new Set(listed.map(p => p.id));
  const removed = (previous?.playlists || []).filter(p => !listedIds.has(p.id)).map(p => p.name);

  const changedCount = toFetch.filter(f => f.kind === 'changed').length;
  const newCount = toFetch.filter(f => f.kind === 'new').length;
  emit({ phase: 'listed', label, total: listed.length });
  emit({ phase: 'plan', label, changed: changedCount, new: newCount, unchanged: listed.length - toFetch.length, deleted: removed.length, toFetch: toFetch.length });
  if (removed.length) emit({ phase: 'removed', names: removed });
  if (toFetch.length === 0) emit({ phase: 'up-to-date', label });

  try {
    for (let i = 0; i < toFetch.length; i++) {
      const { entry, kind } = toFetch[i];
      emit({ phase: 'playlist', kind, name: entry.name, tracks: entry.tracks_total ?? '?', current: i + 1, total: toFetch.length });
      const started = Date.now();
      try {
        entry.tracks = await getPlaylistTracks(entry.id, accessToken);
        userLog({ label: 'sync: tracks', user: id, playlist: entry.id, tracks: entry.tracks.length, ms: Date.now() - started });
        emit({ phase: 'playlist-done', kind, name: entry.name, tracks: entry.tracks.length, current: i + 1, total: toFetch.length });
      } catch (err) {
        entry.tracks = null;
        entry.tracks_error = err.message;
        entry.tracks_blocked = err.status === 403 || err.status === 404;
        userLog({ label: 'sync: tracks', user: id, playlist: entry.id, error: err.message, ms: Date.now() - started });
        emit({ phase: 'playlist-error', name: entry.name, message: err.message, current: i + 1, total: toFetch.length });
      }
      await sleep(100);
    }
  } finally {
    // Save whatever was fetched, even if the run was interrupted.
    const bytes = saveUserCache(id, {
      id,
      fetched_at: new Date().toISOString(),
      profile: {
        name: profile.display_name || id,
        image: profile.images?.[0]?.url || null,
        followers: profile.followers?.total ?? null,
        url: profile.external_urls?.spotify || `https://open.spotify.com/user/${enc}`,
      },
      playlists: entries,
    });
    updateUser(id, { playlistCount: entries.length });
    totals.bytes += bytes;
    totals.playlists += entries.length;
    totals.tracks += entries.reduce((s, p) => s + (p.tracks?.length || 0), 0);
  }
}

// One sync job at a time. In-process (no child process); progress is buffered on the
// job so a client that connects after the job starts still sees every event.
let userSyncJob = null;

function startUserSyncJob(requestedIds) {
  if (userSyncJob && userSyncJob.running) return { job: userSyncJob, started: false };

  const job = { running: true, events: [], error: null, listeners: new Set() };
  userSyncJob = job;

  const emit = (event) => {
    job.events.push(event);
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of job.listeners) { try { res.write(payload); } catch {} }
  };

  (async () => {
    const totals = { bytes: 0, playlists: 0, tracks: 0, failed: 0 };
    try {
      let ids = requestedIds;
      if (!ids) {
        const cache = loadCache();
        // Owners stored as display names (they contain spaces) aren't valid Spotify IDs
        ids = cache ? [...collectUsers(cache).keys()].filter(id => !/\s/.test(id)) : [];
      }
      const accessToken = await authenticate();
      const store = loadUserStore();
      userLog({ label: 'sync: start', users: ids.length });

      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const label = store[id]?.alias || store[id]?.name || id;
        emit({ phase: 'user', name: label, current: i + 1, total: ids.length });
        try {
          await syncUserCache(id, accessToken, emit, ids.length > 1 ? label : '', totals);
        } catch (err) {
          totals.failed++;
          userLog({ label: 'sync: user failed', user: id, error: err.message });
          emit({ phase: 'user-error', name: label, message: err.message });
        }
      }

      userLog({ label: 'sync: done', ...totals });
      emit({ phase: 'complete', playlists: totals.playlists, tracks: totals.tracks, sizeMB: (totals.bytes / 1024 / 1024).toFixed(2), failed: totals.failed, users: ids.length });
    } catch (err) {
      job.error = err.message;
      userLog({ label: 'sync: fatal', error: err.message });
      emit({ phase: 'error', message: err.message });
    } finally {
      job.running = false;
      for (const res of job.listeners) { try { res.end(); } catch {} }
      job.listeners.clear();
    }
  })();

  return { job, started: true };
}

// Start syncing. Body: { ids?: string[] }. Omit ids to sync every user on the Users page.
app.post('/api/users-cache', (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.filter(x => typeof x === 'string' && x).slice(0, 500)
    : null;
  const { started } = startUserSyncJob(ids);
  res.json({ success: true, started, alreadyRunning: !started });
});

app.get('/api/users-cache/progress', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const job = userSyncJob;
  if (!job) {
    res.write(`data: ${JSON.stringify({ phase: 'idle' })}\n\n`);
    return res.end();
  }
  for (const event of job.events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  if (!job.running) return res.end();

  job.listeners.add(res);
  const keepAlive = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch {} }, 20000);
  req.on('close', () => { clearInterval(keepAlive); job.listeners.delete(res); });
});

// Polling fallback, same contract as /api/cache/status
app.get('/api/users-cache/status', (req, res) => {
  if (!userSyncJob) return res.json({ running: false, error: null, events: [], nextIndex: 0 });
  const since = Math.max(0, parseInt(req.query.since, 10) || 0);
  res.json({
    running: userSyncJob.running,
    error: userSyncJob.error,
    events: userSyncJob.events.slice(since),
    nextIndex: userSyncJob.events.length,
  });
});

// Accepts a bare ID, spotify:user:ID, or https://open.spotify.com/user/ID?si=...
function parseUserId(input) {
  const s = String(input || '').trim();
  const m = s.match(/(?:spotify:user:|open\.spotify\.com\/user\/)([^?/#\s]+)/i);
  const id = decodeURIComponent(m ? m[1] : s);
  return /^[\w.\-~%+@ ]{1,100}$/.test(id) ? id : null;
}

// Owner IDs that belong to the current user (most common owner, plus "You")
function currentUserOwnerIds(cache) {
  const counts = new Map();
  for (const p of cache.user_playlists) if (p.owner) counts.set(p.owner, (counts.get(p.owner) || 0) + 1);
  const ids = new Set(['You']);
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (sorted.length) ids.add(sorted[0][0]);
  if (sorted.length > 1 && sorted[1][1] > sorted.length * 0.2) ids.add(sorted[1][0]);
  return ids;
}

app.get('/api/users', (req, res) => {
  const cache = loadCache();
  if (!cache) return res.status(404).json({ error: 'No cache found. Run npm run cache first.' });

  const users = collectUsers(cache);
  for (const u of users.values()) {
    // File mtime == last sync time; avoids parsing every user's (large) cache file here.
    try { u.cachedAt = fs.statSync(userCacheFile(u.id)).mtime.toISOString(); } catch { u.cachedAt = null; }
    // Their total public playlists, as of the last sync. Stored on sync; for caches
    // written before that, read it from the cache file once. Null if never synced.
    const stored = loadUserStore()[u.id]?.playlistCount;
    u.playlistCount = stored ?? (u.cachedAt ? (loadUserCache(u.id)?.playlists?.length ?? null) : null);
  }
  res.json({ users: [...users.values()], cached_at: cache.cached_at });
});

// Set or clear (empty string) a nickname for a user
app.put('/api/users/:id/alias', (req, res) => {
  const alias = String(req.body.alias || '').trim().slice(0, 60);
  updateUser(req.params.id, { alias });
  res.json({ success: true, alias });
});

// Look up display names for users that don't have one stored yet (one-time per user)
app.post('/api/users/resolve-names', async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.slice(0, 200) : [];
    const namesOf = () => Object.fromEntries(Object.entries(loadUserStore()).filter(([, u]) => u.name).map(([id, u]) => [id, u.name]));
    const store = loadUserStore();
    const missing = ids.filter(id => typeof id === 'string' && id && !store[id]?.name);
    if (missing.length === 0) return res.json({ names: namesOf() });

    const accessToken = await authenticate();
    for (const id of missing) {
      const r = await userApiFetch('resolve-name', `https://api.spotify.com/v1/users/${encodeURIComponent(id)}`, accessToken);
      if (r.ok) {
        const p = await r.json();
        updateUser(id, { name: p.display_name || id });
      } else if (r.status === 400 || r.status === 404) {
        // Not a real user ID (the cache sometimes stores a display name as the owner).
        // Remember it as its own name so we don't look it up on every page load.
        updateUser(id, { name: id });
      }
      await sleep(100);
    }
    res.json({ names: namesOf() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/friends', async (req, res) => {
  try {
    const id = parseUserId(req.body.user);
    if (!id) return res.status(400).json({ error: 'Enter a Spotify user ID, URI, or profile link.' });

    const accessToken = await authenticate();
    const profileRes = await userApiFetch('add-user', `https://api.spotify.com/v1/users/${encodeURIComponent(id)}`, accessToken);
    if (profileRes.status === 404) return res.status(404).json({ error: `No Spotify user "${id}".` });
    if (!profileRes.ok) throw new Error(`Spotify returned ${profileRes.status} looking up that user.`);

    const profile = await profileRes.json();
    const name = profile.display_name || profile.id;
    updateUser(profile.id, { name, pinned: true });
    res.json({ success: true, id: profile.id, name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/friends/:id', (req, res) => {
  updateUser(req.params.id, { pinned: false });
  res.json({ success: true });
});

// Probe every Spotify call the Users feature depends on for one user and report
// which work. Open in the browser: /api/users/diagnose/<userId>
// Results are also written to the users log.
app.get('/api/users/diagnose/:id', async (req, res) => {
  const results = [];
  try {
    const accessToken = await authenticate();
    const id = encodeURIComponent(req.params.id);

    const check = async (label, url) => {
      const r = await userApiFetch(`diagnose: ${label}`, url, accessToken);
      let json = null;
      let detail = '';
      if (r.ok) json = await r.json().catch(() => null);
      else detail = (await r.text().catch(() => '')).slice(0, 200);
      results.push({ check: label, ok: r.ok, status: r.status, detail });
      return json;
    };

    await check('user profile', `https://api.spotify.com/v1/users/${id}`);
    const list = await check('user playlists', `https://api.spotify.com/v1/users/${id}/playlists?limit=5`);

    const first = (list?.items || []).find(Boolean);
    if (!first) {
      results.push({ check: 'sample playlist', ok: false, status: null, detail: 'No playlist returned to test with.' });
    } else {
      results.push({ check: 'snapshot_id present in playlist listing', ok: !!first.snapshot_id, status: null, detail: first.snapshot_id ? '' : 'Missing, so change detection would not work.' });
      await check('playlist metadata', `https://api.spotify.com/v1/playlists/${first.id}?fields=id,name,snapshot_id`);
      await check('playlist tracks via /tracks', `https://api.spotify.com/v1/playlists/${first.id}/tracks?limit=1&fields=total,items(track(id,name))`);
      await check('playlist tracks via /items', `https://api.spotify.com/v1/playlists/${first.id}/items?limit=1`);
    }

    userLog({ label: 'diagnose summary', user: req.params.id, playlist: first?.name || null, passed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length });
    res.json({ user: req.params.id, samplePlaylist: first ? { id: first.id, name: first.name } : null, results });
  } catch (err) {
    userLog({ label: 'diagnose', user: req.params.id, error: err.message });
    res.status(500).json({ error: err.message, results });
  }
});

// Profile + public playlists for one user, served from the per-user cache.
// Nothing is fetched from Spotify here; use POST /api/users-cache to (re)sync.
app.get('/api/users/:id', (req, res) => {
  const id = req.params.id;
  const cached = loadUserCache(id);
  const info = loadUserStore()[id] || {};
  const savedIds = new Set((loadCache()?.user_playlists || []).map(p => p.id));

  res.json({
    id,
    name: cached?.profile?.name || info.name || id,
    image: cached?.profile?.image || null,
    followers: cached?.profile?.followers ?? null,
    url: cached?.profile?.url || `https://open.spotify.com/user/${encodeURIComponent(id)}`,
    alias: info.alias || '',
    isFriend: !!info.pinned,
    cachedAt: cached?.fetched_at || null,
    playlists: (cached?.playlists || []).map(p => ({
      id: p.id,
      name: p.name,
      description: p.description,
      image: p.image,
      url: p.url,
      tracks: p.tracks ? p.tracks.length : p.tracks_total,
      tracksCached: !!p.tracks,
      tracksError: p.tracks_error || null,
      saved: savedIds.has(p.id),
    })),
    playlistsError: null,
  });
});

// Tracks of a playlist you don't necessarily own, with "also in" cross-references against
// your own playlists. Pass ?user=<ownerId> to read from that user's cache; otherwise
// (or if the playlist isn't cached) it is fetched live from Spotify.
app.get('/api/spotify-playlist/:id/tracks', async (req, res) => {
  try {
    const playlistId = req.params.id;
    let tracks = null;
    let name = '';
    let owner = '';
    let cachedAt = null;

    const userId = typeof req.query.user === 'string' ? req.query.user : '';
    const cachedUser = userId ? loadUserCache(userId) : null;
    const cachedPlaylist = cachedUser?.playlists?.find(p => p.id === playlistId);
    if (cachedPlaylist?.tracks) {
      tracks = cachedPlaylist.tracks;
      name = cachedPlaylist.name;
      owner = userId;
      cachedAt = cachedUser.fetched_at;
    }

    if (!tracks) {
      const accessToken = await authenticate();
      const started = Date.now();
      try {
        tracks = await getPlaylistTracks(playlistId, accessToken);
        userLog({ label: 'playlist-tracks', playlist: playlistId, tracks: tracks.length, ms: Date.now() - started });
      } catch (err) {
        userLog({ label: 'playlist-tracks', playlist: playlistId, error: err.message, ms: Date.now() - started });
        throw err;
      }
      const metaRes = await userApiFetch('playlist-meta', `https://api.spotify.com/v1/playlists/${playlistId}?fields=name,owner(id,display_name)`, accessToken);
      if (metaRes.ok) {
        const meta = await metaRes.json();
        name = meta.name || '';
        owner = meta.owner?.id || '';
      }
    }

    // Which of your own playlists already contain each track (cross-playlist comparison)
    const cache = loadCache();
    const xref = new Map();
    for (const pl of cache?.user_playlists || []) {
      if (pl.id === playlistId) continue;
      for (const t of pl.tracks) {
        if (!xref.has(t.id)) xref.set(t.id, []);
        const list = xref.get(t.id);
        if (!list.includes(pl.name)) list.push(pl.name);
      }
    }

    res.json({
      name,
      owner,
      cachedAt,
      tracks: tracks.map(t => ({
        id: t.id,
        name: t.name,
        uri: t.uri,
        artist: (t.artists || []).map(a => a.name).join(', '),
        album: t.album?.name || '',
        release_date: t.album?.release_date || '',
        duration_ms: t.duration_ms,
        explicit: t.explicit,
        popularity: t.popularity,
        added_at: t.added_at,
        alsoIn: xref.get(t.id) || [],
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// Map cached track indexes to real playlist positions.
// The cache skips items without a track id (local/unavailable), so positions can differ.
async function getRealPositions(playlistId, accessToken, cachedCount) {
  const metaRes = await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}?fields=snapshot_id,tracks(total)`, accessToken);
  if (!metaRes.ok) throw new Error(`Failed to read playlist: ${metaRes.status}`);
  const meta = await metaRes.json();

  // Fast path: nothing skipped, so cache index === real position
  if (meta.tracks.total === cachedCount) {
    return { snapshotId: meta.snapshot_id, positions: null };
  }

  const positions = [];
  let pos = 0;
  let url = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100&fields=items(track(id)),next`;
  while (url) {
    const res = await spotifyFetch(url, accessToken);
    if (!res.ok) throw new Error(`Failed to read tracks: ${res.status}`);
    const data = await res.json();
    for (const item of data.items) {
      if (item.track && item.track.id) positions.push(pos);
      pos++;
    }
    url = data.next;
    if (url) await sleep(100);
  }
  return { snapshotId: meta.snapshot_id, positions };
}

// Move a single track to a new position (native Spotify reorder; keeps added_at)
// Body: { from, to, uri } where from/to are 0-based indexes in the playlist's current order.
app.post('/api/playlist/:id/move-track', async (req, res) => {
  try {
    const playlistId = req.params.id;
    const { from, to, uri } = req.body;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0) {
      return res.status(400).json({ error: 'from and to must be non-negative integers.' });
    }
    if (from === to) return res.json({ success: true, message: 'No change.' });

    const cache = loadCache();
    const pl = cache?.user_playlists?.find(p => p.id === playlistId);
    if (!pl) return res.status(404).json({ error: 'Playlist not found in cache.' });
    if (from >= pl.tracks.length || to >= pl.tracks.length) {
      return res.status(400).json({ error: 'Position out of range.' });
    }
    if (uri && pl.tracks[from].uri !== uri) {
      return res.status(409).json({ error: 'Playlist changed since it was loaded. Refresh and try again.' });
    }

    const accessToken = await authenticate();
    const { snapshotId, positions } = await getRealPositions(playlistId, accessToken, pl.tracks.length);
    const realFrom = positions ? positions[from] : from;
    const realTo = positions ? positions[to] : to;

    const moveRes = await spotifyFetch(`https://api.spotify.com/v1/playlists/${playlistId}/tracks`, accessToken, {
      method: 'PUT',
      body: JSON.stringify({
        range_start: realFrom,
        insert_before: realTo > realFrom ? realTo + 1 : realTo,
        range_length: 1,
        snapshot_id: snapshotId,
      }),
    });
    if (!moveRes.ok) {
      const detail = await moveRes.text().catch(() => '');
      throw new Error(`Move failed: ${moveRes.status} ${detail}`.trim());
    }

    // Mirror the move in the local cache
    const [moved] = pl.tracks.splice(from, 1);
    pl.tracks.splice(to, 0, moved);
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));

    res.json({ success: true, message: `Moved "${moved.name}" to position ${to + 1}.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Remove tracks from a playlist
app.post('/api/playlist/:id/remove-tracks', async (req, res) => {
  try {
    const accessToken = await authenticate();
    const { uris, trackNames, playlistName } = req.body;
    if (!uris || uris.length === 0) return res.status(400).json({ error: 'No tracks provided.' });

    // Spotify accepts max 100 tracks per request
    for (let i = 0; i < uris.length; i += 100) {
      const batch = uris.slice(i, i + 100);
      const removeRes = await spotifyFetch(`https://api.spotify.com/v1/playlists/${req.params.id}/tracks`, accessToken, {
        method: 'DELETE',
        body: JSON.stringify({ tracks: batch.map(uri => ({ uri })) }),
      });
      if (!removeRes.ok) {
        const err = await removeRes.text();
        throw new Error(`Remove failed: ${removeRes.status} - ${err}`);
      }
      if (i + 100 < uris.length) await sleep(150);
    }

    // Log the removal
    logDelete({
      type: 'track-removal',
      playlist: playlistName || req.params.id,
      tracks: trackNames || uris,
    });

    await refreshPlaylistCache(req.params.id, accessToken);
    res.json({ success: true, message: `Removed ${uris.length} track(s).` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add tracks to an existing playlist (append, no replace)
app.post('/api/playlist/:id/add-tracks', async (req, res) => {
  try {
    const accessToken = await authenticate();
    const { uris, skipDuplicates, checkOnly } = req.body;
    if (!uris || uris.length === 0) return res.status(400).json({ error: 'No tracks provided.' });

    // Check for duplicates against current playlist tracks
    const cache = loadCache();
    const pl = cache?.user_playlists?.find(p => p.id === req.params.id);
    const existingUris = new Set();
    if (pl) {
      for (const t of pl.tracks) {
        existingUris.add(t.uri);
      }
    }

    const duplicateUris = uris.filter(uri => existingUris.has(uri));
    const newUris = uris.filter(uri => !existingUris.has(uri));

    // If checkOnly, just return the duplicate info without adding
    if (checkOnly) {
      return res.json({ duplicates: duplicateUris.length, total: uris.length, newCount: newUris.length });
    }

    const toAdd = skipDuplicates ? newUris : uris;

    if (toAdd.length === 0) {
      return res.json({ success: true, message: 'All tracks already in playlist. Nothing added.', added: 0, skipped: duplicateUris.length });
    }

    for (let i = 0; i < toAdd.length; i += 100) {
      const batch = toAdd.slice(i, i + 100);
      const addRes = await spotifyFetch(`https://api.spotify.com/v1/playlists/${req.params.id}/tracks`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ uris: batch }),
      });
      if (!addRes.ok) {
        const err = await addRes.text();
        throw new Error(`Add tracks failed: ${addRes.status} - ${err}`);
      }
      if (i + 100 < toAdd.length) await sleep(150);
    }

    await refreshPlaylistCache(req.params.id, accessToken);
    const skippedMsg = (skipDuplicates && duplicateUris.length > 0) ? ` (${duplicateUris.length} duplicate(s) skipped)` : '';
    res.json({ success: true, message: `Added ${toAdd.length} track(s).${skippedMsg}`, added: toAdd.length, skipped: duplicateUris.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create a new playlist
app.post('/api/playlist', async (req, res) => {
  try {
    const accessToken = await authenticate();
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Name required.' });

    const meRes = await spotifyFetch('https://api.spotify.com/v1/me', accessToken);
    const me = await meRes.json();

    const createRes = await spotifyFetch(`https://api.spotify.com/v1/users/${me.id}/playlists`, accessToken, {
      method: 'POST',
      body: JSON.stringify({ name, public: false }),
    });

    if (!createRes.ok) {
      const err = await createRes.text();
      throw new Error(`Create failed: ${createRes.status} - ${err}`);
    }

    const newPlaylist = await createRes.json();

    await refreshPlaylistCache(newPlaylist.id, accessToken);
    res.json({ success: true, message: `Created "${name}".`, playlist: { id: newPlaylist.id, name: newPlaylist.name } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rename a playlist
app.put('/api/playlist/:id/rename', async (req, res) => {
  try {
    const accessToken = await authenticate();
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Name required.' });

    const renameRes = await spotifyFetch(`https://api.spotify.com/v1/playlists/${req.params.id}`, accessToken, {
      method: 'PUT',
      body: JSON.stringify({ name }),
    });

    if (!renameRes.ok) {
      const err = await renameRes.text();
      throw new Error(`Rename failed: ${renameRes.status} - ${err}`);
    }

    await refreshPlaylistCache(req.params.id, accessToken);
    res.json({ success: true, message: `Renamed to "${name}".` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Toggle playlist visibility (public/private)
app.put('/api/playlist/:id/visibility', async (req, res) => {
  try {
    const accessToken = await authenticate();
    const { isPublic } = req.body;
    if (typeof isPublic !== 'boolean') return res.status(400).json({ error: 'isPublic (boolean) required.' });

    const visRes = await spotifyFetch(`https://api.spotify.com/v1/playlists/${req.params.id}`, accessToken, {
      method: 'PUT',
      body: JSON.stringify({ public: isPublic }),
    });

    if (!visRes.ok) {
      const err = await visRes.text();
      throw new Error(`Visibility change failed: ${visRes.status} - ${err}`);
    }

    // Update locally â€” no need to refetch tracks for a visibility change
    const cache = loadCache();
    if (cache) {
      const pl = cache.user_playlists.find(p => p.id === req.params.id);
      if (pl) {
        pl.public = isPublic;
        fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
      }
    }

    res.json({ success: true, message: `Playlist is now ${isPublic ? 'public' : 'private'}.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get all tracks by an artist
app.get('/api/artist/:name', (req, res) => {
  const cache = loadCache();
  if (!cache) return res.status(404).json({ error: 'No cache' });

  const searchName = req.params.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const results = new Map(); // trackId -> { track, playlists[] }

  for (const pl of cache.user_playlists) {
    for (const track of pl.tracks) {
      const trackArtists = track.artists || [{name: track.artist || ''}];
      const matches = trackArtists.some(a =>
        a.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '') === searchName
      );
      if (matches) {
        if (!results.has(track.id)) {
          results.set(track.id, {
            id: track.id,
            name: track.name,
            uri: track.uri,
            artist: trackArtists.map(a => a.name).join(', '),
            album: track.album?.name || '',
            release_date: track.album?.release_date || '',
            duration_ms: track.duration_ms,
            explicit: track.explicit,
            popularity: track.popularity,
            added_at: track.added_at,
            playlists: [],
          });
        }
        results.get(track.id).playlists.push(pl.name);
      }
    }
  }

  const tracks = [...results.values()].map(t => ({
    ...t,
    playlists: [...new Set(t.playlists)],
  }));

  // Look up genres for this artist
  const GENRE_CACHE_FILE = path.resolve(__dirname, '..', 'cli', 'data', 'artist-genres-cache.json');
  let genres = [];
  if (fs.existsSync(GENRE_CACHE_FILE)) {
    try {
      const genreCache = JSON.parse(fs.readFileSync(GENRE_CACHE_FILE, 'utf-8'));
      for (const entry of Object.values(genreCache)) {
        if (entry.name && entry.name.toLowerCase() === searchName) {
          genres = entry.genres || [];
          break;
        }
      }
    } catch {}
  }

  res.json({ artist: req.params.name, tracks, total: tracks.length, genres });
});

// Find duplicates across playlists
app.post('/api/duplicates', (req, res) => {
  try {
    const { playlistIds, mode } = req.body; // mode: 'include' or 'exclude'
    const cache = loadCache();
    if (!cache) return res.status(404).json({ error: 'No cache' });

    // Determine which playlists to scan
    // First, determine current user's owner identifiers
    const ownerCounts = new Map();
    for (const p of cache.user_playlists) {
      if (p.owner) ownerCounts.set(p.owner, (ownerCounts.get(p.owner) || 0) + 1);
    }
    const currentUserOwners = new Set(['You']);
    if (ownerCounts.size > 0) {
      const sorted = [...ownerCounts.entries()].sort((a, b) => b[1] - a[1]);
      currentUserOwners.add(sorted[0][0]);
      if (sorted.length > 1 && sorted[1][1] > sorted.length * 0.2) {
        currentUserOwners.add(sorted[1][0]);
      }
    }

    let scanPlaylists;
    if (mode === 'include') {
      scanPlaylists = cache.user_playlists.filter(p => playlistIds.includes(p.id) && currentUserOwners.has(p.owner));
    } else {
      scanPlaylists = cache.user_playlists.filter(p => !playlistIds.includes(p.id) && currentUserOwners.has(p.owner));
    }

    // --- Exact duplicates (same track ID) ---
    const trackMap = new Map(); // trackId -> [{ playlist, track }]
    const withinPlaylist = []; // { track, playlist, count }

    for (const pl of scanPlaylists) {
      const seenInPlaylist = new Map(); // trackId -> count
      for (const track of pl.tracks) {
        // Within-playlist tracking
        seenInPlaylist.set(track.id, (seenInPlaylist.get(track.id) || 0) + 1);

        // Cross-playlist tracking
        if (!trackMap.has(track.id)) trackMap.set(track.id, []);
        trackMap.get(track.id).push({
          playlist: pl.name,
          playlistId: pl.id,
          name: track.name,
          artist: track.artists ? track.artists.map(a => a.name).join(', ') : (track.artist || ''),
          uri: track.uri,
          popularity: track.popularity || 0,
        });
      }
      // Flag within-playlist duplicates
      for (const [trackId, count] of seenInPlaylist) {
        if (count > 1) {
          const track = pl.tracks.find(t => t.id === trackId);
          withinPlaylist.push({
            id: trackId,
            name: track.name,
            artist: track.artists ? track.artists.map(a => a.name).join(', ') : (track.artist || ''),
            uri: track.uri,
            popularity: track.popularity || 0,
            playlist: pl.name,
            playlistId: pl.id,
            count,
          });
        }
      }
    }

    // Cross-playlist exact duplicates (appear in 2+ playlists)
    const exactDuplicates = [];
    for (const [trackId, entries] of trackMap) {
      const uniquePlaylists = [...new Set(entries.map(e => e.playlist))];
      if (uniquePlaylists.length > 1) {
        exactDuplicates.push({
          id: trackId,
          name: entries[0].name,
          artist: entries[0].artist,
          uri: entries[0].uri,
          popularity: entries[0].popularity,
          playlists: uniquePlaylists,
          matchType: 'exact',
        });
      }
    }

    // --- Fuzzy duplicates (same normalized name+artist, different track IDs) ---
    function normalize(str) {
      return str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/\(feat[^)]*\)/gi, '').replace(/\(ft[^)]*\)/gi, '').replace(/\(with[^)]*\)/gi, '')
        .replace(/- remaster(ed)?( \d+)?/gi, '').replace(/- radio edit/gi, '').replace(/- single version/gi, '')
        .replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim();
    }

    const fuzzyMap = new Map(); // normalizedKey -> [{ trackId, name, artist, playlists }]
    for (const pl of scanPlaylists) {
      for (const track of pl.tracks) {
        const artist = track.artists ? track.artists[0]?.name || '' : (track.artist || '');
        const key = `${normalize(track.name)}::${normalize(artist)}`;
        if (!fuzzyMap.has(key)) fuzzyMap.set(key, []);
        fuzzyMap.get(key).push({
          id: track.id,
          name: track.name,
          artist: track.artists ? track.artists.map(a => a.name).join(', ') : (track.artist || ''),
          uri: track.uri,
          popularity: track.popularity || 0,
          playlist: pl.name,
          playlistId: pl.id,
        });
      }
    }

    const fuzzyDuplicates = [];
    for (const [key, entries] of fuzzyMap) {
      const uniqueIds = [...new Set(entries.map(e => e.id))];
      if (uniqueIds.length > 1) {
        // Different track IDs with same normalized name â€” these are fuzzy matches
        // Skip if already caught as exact duplicates
        const playlists = [...new Set(entries.map(e => e.playlist))];
        fuzzyDuplicates.push({
          normalizedKey: key,
          variants: entries.map(e => ({ id: e.id, name: e.name, artist: e.artist, uri: e.uri, popularity: e.popularity, playlist: e.playlist })),
          playlists,
          matchType: 'fuzzy',
        });
      }
    }

    res.json({
      scannedPlaylists: scanPlaylists.length,
      exactDuplicates: exactDuplicates.sort((a, b) => b.playlists.length - a.playlists.length),
      fuzzyDuplicates: fuzzyDuplicates.sort((a, b) => b.variants.length - a.variants.length),
      withinPlaylist: withinPlaylist.sort((a, b) => b.count - a.count),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get all artists with track counts
app.get('/api/artists', (req, res) => {
  const cache = loadCache();
  if (!cache) return res.status(404).json({ error: 'No cache' });

  const artistMap = new Map(); // name -> { count, playlists, playlistCounts }
  const seenTracks = new Set();
  for (const pl of cache.user_playlists) {
    for (const track of pl.tracks) {
      if (seenTracks.has(track.id)) continue;
      seenTracks.add(track.id);
      const trackArtists = track.artists || [{name: track.artist || ''}];
      for (const a of trackArtists) {
        if (!a.name) continue;
        if (!artistMap.has(a.name)) artistMap.set(a.name, { name: a.name, count: 0, playlists: new Set(), playlistCounts: new Map() });
        const entry = artistMap.get(a.name);
        entry.count++;
        entry.playlists.add(pl.name);
        entry.playlistCounts.set(pl.name, (entry.playlistCounts.get(pl.name) || 0) + 1);
      }
    }
  }

  // Load genre cache
  const GENRE_CACHE_FILE = path.resolve(__dirname, '..', 'cli', 'data', 'artist-genres-cache.json');
  const artistGenres = new Map(); // artistName (lowercase) -> genres[]
  if (fs.existsSync(GENRE_CACHE_FILE)) {
    try {
      const genreCache = JSON.parse(fs.readFileSync(GENRE_CACHE_FILE, 'utf-8'));
      for (const entry of Object.values(genreCache)) {
        if (entry.name && entry.genres) {
          artistGenres.set(entry.name.toLowerCase(), entry.genres);
        }
      }
    } catch {}
  }

  const artists = [...artistMap.values()].map(a => ({
    name: a.name,
    count: a.count,
    playlistCount: a.playlists.size,
    playlists: [...a.playlists],
    playlistCounts: Object.fromEntries(a.playlistCounts),
    genres: artistGenres.get(a.name.toLowerCase()) || [],
  }));

  res.json({ artists, total: artists.length });
});

// Get all genres with artist/track counts
app.get('/api/genres', (req, res) => {
  const cache = loadCache();
  if (!cache) return res.status(404).json({ error: 'No cache' });

  const GENRE_CACHE_FILE = path.resolve(__dirname, '..', 'cli', 'data', 'artist-genres-cache.json');
  let genreCache = {};
  if (fs.existsSync(GENRE_CACHE_FILE)) {
    try { genreCache = JSON.parse(fs.readFileSync(GENRE_CACHE_FILE, 'utf-8')); } catch {}
  }

  // Build artist name -> genres map
  const artistGenres = new Map(); // artistName -> genres[]
  for (const entry of Object.values(genreCache)) {
    if (entry.name && entry.genres && entry.genres.length > 0) {
      artistGenres.set(entry.name.toLowerCase(), entry.genres);
    }
  }

  // Count tracks per genre
  const genreMap = new Map(); // genre -> { artists: Set, trackCount }
  const seenTracks = new Set();
  for (const pl of cache.user_playlists) {
    for (const track of pl.tracks) {
      if (seenTracks.has(track.id)) continue;
      seenTracks.add(track.id);
      const trackArtists = track.artists || [{name: track.artist || ''}];
      for (const a of trackArtists) {
        const genres = artistGenres.get(a.name.toLowerCase()) || [];
        for (const genre of genres) {
          if (!genreMap.has(genre)) genreMap.set(genre, { name: genre, artists: new Set(), trackCount: 0 });
          const entry = genreMap.get(genre);
          entry.artists.add(a.name);
          entry.trackCount++;
        }
      }
    }
  }

  const genres = [...genreMap.values()].map(g => ({
    name: g.name,
    artistCount: g.artists.size,
    trackCount: g.trackCount,
  }));

  res.json({ genres, total: genres.length });
});

// Get all tracks for a specific genre
app.get('/api/genre/:name', (req, res) => {
  const cache = loadCache();
  if (!cache) return res.status(404).json({ error: 'No cache' });

  const GENRE_CACHE_FILE = path.resolve(__dirname, '..', 'cli', 'data', 'artist-genres-cache.json');
  let genreCache = {};
  if (fs.existsSync(GENRE_CACHE_FILE)) {
    try { genreCache = JSON.parse(fs.readFileSync(GENRE_CACHE_FILE, 'utf-8')); } catch {}
  }

  const targetGenre = decodeURIComponent(req.params.name).toLowerCase();

  // Find all artist names that have this genre
  const artistsInGenre = new Set();
  for (const entry of Object.values(genreCache)) {
    if (entry.genres && entry.genres.some(g => g.toLowerCase() === targetGenre)) {
      artistsInGenre.add(entry.name.toLowerCase());
    }
  }

  // Find all tracks by those artists
  const results = new Map();
  for (const pl of cache.user_playlists) {
    for (const track of pl.tracks) {
      const trackArtists = track.artists || [{name: track.artist || ''}];
      const matches = trackArtists.some(a => artistsInGenre.has(a.name.toLowerCase()));
      if (matches) {
        if (!results.has(track.id)) {
          results.set(track.id, {
            id: track.id,
            name: track.name,
            uri: track.uri,
            artist: trackArtists.map(a => a.name).join(', '),
            album: track.album?.name || '',
            release_date: track.album?.release_date || '',
            duration_ms: track.duration_ms || 0,
            explicit: track.explicit || false,
            popularity: track.popularity || 0,
            playlists: [],
          });
        }
        results.get(track.id).playlists.push(pl.name);
      }
    }
  }

  const tracks = [...results.values()].map(t => ({ ...t, playlists: [...new Set(t.playlists)] }));
  res.json({ genre: req.params.name, tracks, total: tracks.length, artistCount: artistsInGenre.size });
});

// Get matching artist names for search suggestions
app.get('/api/artists/search', (req, res) => {
  const cache = loadCache();
  if (!cache) return res.json({ artists: [] });

  const query = (req.query.q || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (!query) return res.json({ artists: [] });

  const artistCounts = new Map();
  const seenTracks = new Set();
  for (const pl of cache.user_playlists) {
    for (const track of pl.tracks) {
      if (seenTracks.has(track.id)) continue;
      seenTracks.add(track.id);
      const trackArtists = track.artists || [{name: track.artist || ''}];
      for (const a of trackArtists) {
        const norm = a.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        if (norm.includes(query)) {
          artistCounts.set(a.name, (artistCounts.get(a.name) || 0) + 1);
        }
      }
    }
  }

  const artists = [...artistCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([name, count]) => ({ name, count }));

  res.json({ artists });
});

// Billboard scoring
app.get('/api/billboard', async (req, res) => {
  try {
    const year = req.query.year || new Date().getFullYear().toString();
    const top = parseInt(req.query.top) || 50;

    // 'hot-100' (default) or one of the genre charts (country-songs, pop-songs, ...)
    const chartSlug = req.query.chart || 'hot-100';
    const genreChart = chartSlug === 'hot-100' ? null : GENRE_CHARTS[chartSlug];
    if (chartSlug !== 'hot-100' && !genreChart) {
      return res.status(400).json({ error: `Unknown chart "${chartSlug}".` });
    }

    const charts = [];
    let chartDates;

    if (genreChart) {
      // Genre charts: scraped from billboard.com and cached in data/billboard-genres/
      let fromDate, toDate;
      if (req.query.from || req.query.to) {
        let fromStr = req.query.from || '1958-08';
        let toStr = req.query.to || '9999-12';
        if (/^\d{2}-\d{4}$/.test(fromStr)) fromStr = fromStr.split('-').reverse().join('-');
        if (/^\d{2}-\d{4}$/.test(toStr)) toStr = toStr.split('-').reverse().join('-');
        // Accept a reversed range (from later than to) by swapping the two
        if (fromStr > toStr) [fromStr, toStr] = [toStr, fromStr];
        fromDate = `${fromStr}-01`;
        const [ty, tm] = toStr.split('-').map(Number);
        toDate = new Date(Date.UTC(ty, tm, 0)).toISOString().substring(0, 10); // last day of month
      } else {
        fromDate = `${year}-01-01`;
        toDate = `${year}-12-31`;
      }
      charts.push(...await getChartRange(chartSlug, fromDate, toDate));
      if (charts.length === 0) throw new Error(`No ${genreChart.label} charts found for that period`);
      chartDates = charts.map(c => c.date);
    } else {

    const VALID_DATES_URL = 'https://raw.githubusercontent.com/mhollingshead/billboard-hot-100/main/valid_dates.json';
    const CHART_BASE_URL = 'https://raw.githubusercontent.com/mhollingshead/billboard-hot-100/main/date';
    const BILLBOARD_CACHE_DIR = path.resolve(__dirname, '..', 'data', 'billboard');
    if (!fs.existsSync(BILLBOARD_CACHE_DIR)) fs.mkdirSync(BILLBOARD_CACHE_DIR, { recursive: true });

    // Get valid dates
    const datesRes = await fetch(VALID_DATES_URL);
    if (!datesRes.ok) throw new Error('Failed to fetch chart dates');
    const allDates = await datesRes.json();

    if (req.query.from || req.query.to) {
      // Normalize: accept YYYY-MM or MM-YYYY formats
      let fromStr = req.query.from || '1958-08';
      let toStr = req.query.to || '9999-12';
      // If format is MM-YYYY, flip it
      if (/^\d{2}-\d{4}$/.test(fromStr)) fromStr = fromStr.split('-').reverse().join('-');
      if (/^\d{2}-\d{4}$/.test(toStr)) toStr = toStr.split('-').reverse().join('-');
      if (fromStr > toStr) [fromStr, toStr] = [toStr, fromStr];
      chartDates = allDates.filter(d => d >= fromStr && d <= (toStr + '-99'));
    } else {
      chartDates = allDates.filter(d => d.startsWith(year + '-'));
    }

    if (chartDates.length === 0) throw new Error(`No chart dates found for ${year}`);

    // Fetch charts (with cache)
    for (const date of chartDates) {
      const dateYear = date.substring(0, 4);
      const yearDir = path.join(BILLBOARD_CACHE_DIR, dateYear);
      if (!fs.existsSync(yearDir)) fs.mkdirSync(yearDir, { recursive: true });
      const cacheFile = path.join(yearDir, `${date}.json`);
      if (fs.existsSync(cacheFile)) {
        charts.push(JSON.parse(fs.readFileSync(cacheFile, 'utf-8')));
      } else {
        // Check old location (flat structure) for migration
        const oldFile = path.join(BILLBOARD_CACHE_DIR, `${date}.json`);
        if (fs.existsSync(oldFile)) {
          // Migrate to year folder
          fs.renameSync(oldFile, cacheFile);
          charts.push(JSON.parse(fs.readFileSync(cacheFile, 'utf-8')));
        } else {
          const chartRes = await fetch(`${CHART_BASE_URL}/${date}.json`);
          if (chartRes.ok) {
            const chart = await chartRes.json();
            fs.writeFileSync(cacheFile, JSON.stringify(chart, null, 2));
            charts.push(chart);
          }
          await sleep(50);
        }
      }
    }
    } // end Hot 100 branch

    // Score (rank 1 = full chart size in points; Hot 100 = 100, so 101 - rank)
    const scores = new Map();
    for (const chart of charts) {
      const maxPoints = genreChart ? chart.data.length : 100;
      for (const entry of chart.data) {
        const key = `${entry.song}::${entry.artist}`;
        if (!scores.has(key)) {
          scores.set(key, { song: entry.song, artist: entry.artist, totalScore: 0, appearances: 0 });
        }
        const s = scores.get(key);
        s.totalScore += (maxPoints + 1 - entry.this_week);
        s.appearances++;
      }
    }

    // Rank all
    const ranked = [...scores.values()].sort((a, b) => b.totalScore - a.totalScore);
    ranked.forEach((entry, i) => entry.overallRank = i + 1);

    // Check which are in library
    const cache = loadCache();
    const existingNames = new Map(); // key -> [playlist names]
    if (cache) {
      for (const pl of cache.user_playlists) {
        for (const track of pl.tracks) {
          const normName = track.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\(feat[^)]*\)/gi, '').replace(/\(ft[^)]*\)/gi, '').replace(/\(with[^)]*\)/gi, '').replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim();
          const normArtist = (track.artists[0]?.name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim();
          const key = `${normName}::${normArtist}`;
          if (!existingNames.has(key)) existingNames.set(key, []);
          if (!existingNames.get(key).includes(pl.name)) existingNames.get(key).push(pl.name);
        }
      }
    }

    function simplifyNorm(str) {
      return str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\(feat[^)]*\)/gi, '').replace(/\(ft[^)]*\)/gi, '').replace(/\(with[^)]*\)/gi, '').replace(/\(from[^)]*\)/gi, '').replace(/&/g, 'and').replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim();
    }

    function extractArtist(artist) {
      return artist.replace(/\([^)]*\)/g, '').split(/[,&:]|\bfeaturing\b|\bfeat\b\.?|\bft\b\.?|\bwith\b|\bduet\b/i)[0].trim().split(/\sx\s/i)[0].trim();
    }

    const results = ranked.map(entry => {
      const normSong = simplifyNorm(entry.song);
      const normArtist = simplifyNorm(extractArtist(entry.artist));
      const key = `${normSong}::${normArtist}`;
      const inLibrary = existingNames.has(key);
      const inPlaylists = existingNames.get(key) || [];
      return { ...entry, inLibrary, inPlaylists };
    });

    // Return top N not in library, but also flag all
    const notInLibrary = results.filter(r => !r.inLibrary);
    const inLibraryResults = results.filter(r => r.inLibrary).map((entry, i) => ({ ...entry, filterRank: i + 1 }));
    const topResults = notInLibrary.slice(0, top).map((entry, i) => ({ ...entry, filterRank: i + 1 }));

    res.json({
      year,
      chart: chartSlug,
      chartLabel: genreChart ? genreChart.label : 'Hot 100',
      chartsAnalyzed: charts.length,
      dateRange: `${chartDates[0]} to ${chartDates[chartDates.length - 1]}`,
      totalScored: ranked.length,
      inLibrary: inLibraryResults.length,
      results: topResults,
      inLibraryResults,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add a track to playback queue
app.post('/api/queue', async (req, res) => {
  try {
    const { uri } = req.body;
    if (!uri) return res.status(400).json({ error: 'URI required.' });

    const accessToken = await authenticate();
    const queueRes = await spotifyFetch(`https://api.spotify.com/v1/me/player/queue?uri=${encodeURIComponent(uri)}`, accessToken, {
      method: 'POST',
    });

    if (queueRes.status === 404) {
      return res.status(404).json({ error: 'No active Spotify session. Start playing something first.' });
    }
    if (!queueRes.ok) {
      const err = await queueRes.text();
      throw new Error(`Queue failed: ${queueRes.status} - ${err}`);
    }

    res.json({ success: true, message: 'Added to queue.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Search Spotify catalog (and cross-reference with library)
app.get('/api/spotify-catalog-search', async (req, res) => {
  try {
    const query = req.query.q;
    if (!query) return res.json({ results: [] });

    const accessToken = await authenticate();
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 30, 1), 50);
    const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=${limit}`;
    const searchRes = await spotifyFetch(url, accessToken);
    if (!searchRes.ok) throw new Error(`Spotify search failed: ${searchRes.status}`);
    const data = await searchRes.json();
    const items = data.tracks?.items || [];

    // Build a set of track IDs in library for cross-reference
    const cache = loadCache();
    const libraryIds = new Map(); // trackId -> [playlist names]
    if (cache) {
      for (const pl of cache.user_playlists) {
        for (const track of pl.tracks) {
          if (!libraryIds.has(track.id)) libraryIds.set(track.id, []);
          libraryIds.get(track.id).push(pl.name);
        }
      }
    }

    const results = items.map(t => ({
      id: t.id,
      uri: t.uri,
      name: t.name,
      artist: t.artists.map(a => a.name).join(', '),
      artists: t.artists.map(a => a.name),
      album: t.album?.name || '',
      album_id: t.album?.id || '',
      release_date: t.album?.release_date || '',
      explicit: t.explicit,
      popularity: t.popularity,
      inLibrary: libraryIds.has(t.id),
      playlists: libraryIds.get(t.id) || [],
    }));

    res.json({ results, total: data.tracks?.total || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get an artist's full discography from Spotify (cross-referenced with library)
app.get('/api/spotify-discography', async (req, res) => {
  try {
    const artistName = req.query.artist;
    if (!artistName) return res.status(400).json({ error: 'artist required' });

    const accessToken = await authenticate();

    // 1. Resolve the artist. Prefer an explicit id, otherwise search by name.
    let artist = null;
    if (req.query.id) {
      const aRes = await spotifyFetch(`https://api.spotify.com/v1/artists/${req.query.id}`, accessToken);
      if (aRes.ok) artist = await aRes.json();
    }
    if (!artist) {
      const searchUrl = `https://api.spotify.com/v1/search?q=${encodeURIComponent(artistName)}&type=artist&limit=5`;
      const searchRes = await spotifyFetch(searchUrl, accessToken);
      if (!searchRes.ok) throw new Error(`Artist search failed: ${searchRes.status}`);
      const searchData = await searchRes.json();
      const candidates = searchData.artists?.items || [];
      const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      artist = candidates.find(a => norm(a.name) === norm(artistName)) || candidates[0] || null;
    }
    if (!artist) return res.json({ artist: artistName, found: false, tracks: [], total: 0 });

    // 2. Fetch all albums/singles/compilations for the artist.
    const albums = [];
    const seenAlbumIds = new Set();
    let albumUrl = `https://api.spotify.com/v1/artists/${artist.id}/albums?include_groups=album,single&limit=50&market=US`;
    while (albumUrl) {
      const albRes = await spotifyFetch(albumUrl, accessToken);
      if (!albRes.ok) throw new Error(`Failed to fetch albums: ${albRes.status}`);
      const albData = await albRes.json();
      for (const alb of albData.items || []) {
        if (!seenAlbumIds.has(alb.id)) {
          seenAlbumIds.add(alb.id);
          albums.push(alb);
        }
      }
      albumUrl = albData.next;
      if (albumUrl) await sleep(80);
    }

    // 3. Fetch tracks for each album (batched album lookups, 20 at a time).
    const trackMap = new Map(); // trackId -> track
    for (let i = 0; i < albums.length; i += 20) {
      const batch = albums.slice(i, i + 20);
      const ids = batch.map(a => a.id).join(',');
      const fullRes = await spotifyFetch(`https://api.spotify.com/v1/albums?ids=${ids}&market=US`, accessToken);
      if (!fullRes.ok) throw new Error(`Failed to fetch album tracks: ${fullRes.status}`);
      const fullData = await fullRes.json();
      for (const alb of fullData.albums || []) {
        if (!alb) continue;
        const albumRelease = alb.release_date || '';
        const albumName = alb.name || '';
        const albumId = alb.id || '';
        for (const t of alb.tracks?.items || []) {
          // Only keep tracks where this artist actually appears.
          const onTrack = (t.artists || []).some(a => a.id === artist.id);
          if (!onTrack) continue;
          if (!trackMap.has(t.id)) {
            trackMap.set(t.id, {
              id: t.id,
              uri: t.uri,
              name: t.name,
              artist: (t.artists || []).map(a => a.name).join(', '),
              artists: (t.artists || []).map(a => ({ name: a.name, id: a.id })),
              album: albumName,
              album_id: albumId,
              release_date: albumRelease,
              duration_ms: t.duration_ms || 0,
              explicit: t.explicit || false,
              popularity: 0,
              track_number: t.track_number || 0,
            });
          }
        }
      }
      await sleep(80);
    }

    // 3.5. Album-track objects are "simplified" and omit popularity.
    // Hydrate it with the full-track endpoint (up to 50 ids per call).
    const allIds = [...trackMap.keys()];
    for (let i = 0; i < allIds.length; i += 50) {
      const idBatch = allIds.slice(i, i + 50);
      const trRes = await spotifyFetch(`https://api.spotify.com/v1/tracks?ids=${idBatch.join(',')}&market=US`, accessToken);
      if (!trRes.ok) throw new Error(`Failed to fetch track details: ${trRes.status}`);
      const trData = await trRes.json();
      for (const t of trData.tracks || []) {
        if (t && trackMap.has(t.id)) {
          trackMap.get(t.id).popularity = t.popularity || 0;
        }
      }
      await sleep(80);
    }

    // 4. Cross-reference with the local library cache.
    const cache = loadCache();
    const libraryIds = new Map(); // trackId -> [playlist names]
    if (cache) {
      for (const pl of cache.user_playlists) {
        for (const track of pl.tracks) {
          if (!libraryIds.has(track.id)) libraryIds.set(track.id, []);
          libraryIds.get(track.id).push(pl.name);
        }
      }
    }

    const tracks = [...trackMap.values()].map(t => ({
      ...t,
      inLibrary: libraryIds.has(t.id),
      playlists: [...new Set(libraryIds.get(t.id) || [])],
    }));

    res.json({
      artist: artist.name,
      artistId: artist.id,
      found: true,
      genres: artist.genres || [],
      albumCount: albums.length,
      tracks,
      total: tracks.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get a single album's tracks from Spotify (cross-referenced with library)
app.get('/api/album/:id', async (req, res) => {
  try {
    const albumId = req.params.id;
    if (!albumId) return res.status(400).json({ error: 'album id required' });

    const accessToken = await authenticate();

    // 1. Fetch the album (metadata + first page of simplified track objects).
    const albRes = await spotifyFetch(`https://api.spotify.com/v1/albums/${albumId}?market=US`, accessToken);
    if (albRes.status === 404) return res.status(404).json({ error: 'Album not found on Spotify' });
    if (!albRes.ok) throw new Error(`Failed to fetch album: ${albRes.status}`);
    const album = await albRes.json();

    const albumName = album.name || '';
    const albumRelease = album.release_date || '';
    const albumArtists = (album.artists || []).map(a => a.name).join(', ');
    const albumImage = album.images?.[0]?.url || '';

    // 2. Collect all track items, paging through if the album has >50 tracks.
    //    Album track objects are "simplified" and preserve album order.
    const items = [...(album.tracks?.items || [])];
    let nextUrl = album.tracks?.next;
    while (nextUrl) {
      const pageRes = await spotifyFetch(nextUrl, accessToken);
      if (!pageRes.ok) throw new Error(`Failed to fetch album tracks: ${pageRes.status}`);
      const pageData = await pageRes.json();
      items.push(...(pageData.items || []));
      nextUrl = pageData.next;
      if (nextUrl) await sleep(80);
    }

    const trackMap = new Map(); // trackId -> track
    items.forEach((t, i) => {
      if (!t || !t.id || trackMap.has(t.id)) return;
      trackMap.set(t.id, {
        id: t.id,
        uri: t.uri,
        name: t.name,
        artist: (t.artists || []).map(a => a.name).join(', '),
        artists: (t.artists || []).map(a => a.name),
        album: albumName,
        album_id: albumId,
        release_date: albumRelease,
        duration_ms: t.duration_ms || 0,
        explicit: t.explicit || false,
        popularity: 0,
        disc_number: t.disc_number || 1,
        track_number: t.track_number || (i + 1),
        _index: i,
      });
    });

    // 3. Simplified album tracks omit popularity; hydrate via the full-track
    //    endpoint (up to 50 ids per call).
    const allIds = [...trackMap.keys()];
    for (let i = 0; i < allIds.length; i += 50) {
      const idBatch = allIds.slice(i, i + 50);
      const trRes = await spotifyFetch(`https://api.spotify.com/v1/tracks?ids=${idBatch.join(',')}&market=US`, accessToken);
      if (!trRes.ok) throw new Error(`Failed to fetch track details: ${trRes.status}`);
      const trData = await trRes.json();
      for (const t of trData.tracks || []) {
        if (t && trackMap.has(t.id)) trackMap.get(t.id).popularity = t.popularity || 0;
      }
      if (i + 50 < allIds.length) await sleep(80);
    }

    // 4. Cross-reference with the local library cache.
    const cache = loadCache();
    const libraryIds = new Map(); // trackId -> [playlist names]
    if (cache) {
      for (const pl of cache.user_playlists) {
        for (const track of pl.tracks) {
          if (!libraryIds.has(track.id)) libraryIds.set(track.id, []);
          libraryIds.get(track.id).push(pl.name);
        }
      }
    }

    const tracks = [...trackMap.values()].map(t => ({
      ...t,
      inLibrary: libraryIds.has(t.id),
      playlists: [...new Set(libraryIds.get(t.id) || [])],
    }));

    res.json({
      id: albumId,
      name: albumName,
      artist: albumArtists,
      release_date: albumRelease,
      image: albumImage,
      total_tracks: album.total_tracks || tracks.length,
      tracks,
      total: tracks.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Search Spotify for a specific track (for billboard add)
app.post('/api/spotify-search', async (req, res) => {
  try {
    const { song, artist } = req.body;
    if (!song || !artist) return res.status(400).json({ error: 'song and artist required' });

    const accessToken = await authenticate();
    const primaryArtist = artist
      .replace(/\([^)]*\)/g, '')
      .split(/[,&:]|\bfeaturing\b|\bfeat\b\.?|\bft\b\.?|\bwith\b|\bduet\b/i)[0]
      .trim()
      .split(/\sx\s/i)[0]
      .trim();

    const query = encodeURIComponent(`track:${song} artist:${primaryArtist}`);
    let url = `https://api.spotify.com/v1/search?q=${query}&type=track&limit=10`;

    let searchRes = await spotifyFetch(url, accessToken);
    if (!searchRes.ok) throw new Error(`Search failed: ${searchRes.status}`);
    let data = await searchRes.json();
    let results = data.tracks?.items || [];

    // Fallback: unstructured search
    if (results.length === 0) {
      const fallbackQuery = encodeURIComponent(`${song} ${primaryArtist}`);
      searchRes = await spotifyFetch(`https://api.spotify.com/v1/search?q=${fallbackQuery}&type=track&limit=10`, accessToken);
      if (searchRes.ok) {
        data = await searchRes.json();
        results = data.tracks?.items || [];
      }
    }

    if (results.length === 0) {
      return res.json({ found: false, song, artist });
    }

    // Pick best match â€” prefer explicit
    const pick = results.find(r => r.explicit) || results[0];
    res.json({
      found: true,
      track: { id: pick.id, uri: pick.uri, name: pick.name, artist: pick.artists.map(a => a.name).join(', ') },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Start Server ---
app.listen(PORT, () => {
  console.log(`\n  Spotify Playlist Tools UI`);
  console.log(`  Profile: ${PROFILE}`);
  console.log(`  http://localhost:${PORT}\n`);

  // Open in browser (cross-platform)
  const url = `http://localhost:${PORT}`;
  try {
    const cmd = process.platform === 'win32' ? `start "" "${url}"`
      : process.platform === 'darwin' ? `open "${url}"`
      : `xdg-open "${url}"`;
    execSync(cmd);
  } catch {}
});
