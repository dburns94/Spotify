/**
 * Billboard genre charts (country, pop, rock, dance/electronic).
 *
 * The Hot 100 comes from the mhollingshead/billboard-hot-100 GitHub dataset.
 * No equivalent dataset exists for the genre charts, so this module scrapes
 * billboard.com/charts/<slug>/<YYYY-MM-DD>/ directly (plain HTTP works) and
 * caches every week to data/billboard-genres/<slug>/<year>/<date>.json using the
 * same shape as the Hot 100 files: { date, data: [{ song, artist, this_week,
 * last_week, peak_position, weeks_on_chart }] }.
 *
 * Billboard answers ANY date with HTTP 200. For a date that is not a chart week
 * (or is before the chart existed) it returns a different week's rankings. So the
 * page's own "Week of ..." heading is treated as the source of truth: charts are
 * cached under the heading's date, and requested->actual mismatches are recorded
 * in _aliases.json so they are not re-fetched.
 */

const fs = require('fs');
const path = require('path');

const CACHE_ROOT = path.resolve(__dirname, '..', 'data', 'billboard-genres');
const BASE_URL = 'https://www.billboard.com/charts';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// size = number of positions on the chart (used for scoring: rank 1 = size points).
const GENRE_CHARTS = {
  'country-songs': { slug: 'country-songs', label: 'Hot Country Songs', size: 50 },
  'pop-songs': { slug: 'pop-songs', label: 'Pop Airplay', size: 40 },
  'rock-songs': { slug: 'rock-songs', label: 'Hot Rock & Alternative Songs', size: 50 },
  'r-b-hip-hop-songs': { slug: 'r-b-hip-hop-songs', label: 'Hot R&B/Hip-Hop Songs', size: 50 },
  'dance-electronic-songs': { slug: 'dance-electronic-songs', label: 'Hot Dance/Electronic Songs', size: 25 },
};

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function decodeEntities(str) {
  return str
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function cleanText(html) {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function toIso(d) {
  return d.toISOString().substring(0, 10);
}

/** "December 26, 2026" -> "2026-12-26" (null if unparseable). */
function parseHeadingDate(text) {
  const m = /([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(text);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month === -1) return null;
  return `${m[3]}-${String(month + 1).padStart(2, '0')}-${String(parseInt(m[2], 10)).padStart(2, '0')}`;
}

function parseNumber(value) {
  const n = parseInt(value, 10);
  return Number.isNaN(n) ? null : n;
}

/** Parse a billboard.com chart page into { date, data }. */
function parseChartHtml(html) {
  const headingMatch = /Week of\s+([A-Za-z]+\s+\d{1,2},\s*\d{4})/.exec(html);
  const date = headingMatch ? parseHeadingDate(headingMatch[1]) : null;

  const chunks = html.split('o-chart-results-list-row-container').slice(1);
  const data = [];

  for (const chunk of chunks) {
    const rankMatch = /<span class="\s*c-label[^"]*"[^>]*>\s*(\d+)\s*<\/span>/.exec(chunk);
    const titleMatch = /<h3 id="title-of-a-story"[^>]*>([\s\S]*?)<\/h3>/.exec(chunk);
    if (!rankMatch || !titleMatch) continue;

    // The artist is the first c-label span after the title (its class attribute
    // starts with a space, so allow leading whitespace).
    const afterTitle = chunk.substring(titleMatch.index + titleMatch[0].length);
    const artistMatch = /<span class="\s*c-label[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(afterTitle);

    const stat = label => {
      const m = new RegExp(`>\\s*${label}\\s*</span>\\s*<ul[^>]*>\\s*<li[^>]*>\\s*<span[^>]*>\\s*([^<\\s]+)\\s*</span>`).exec(chunk);
      return m ? m[1] : null;
    };

    data.push({
      song: cleanText(titleMatch[1]),
      artist: artistMatch ? cleanText(artistMatch[1]) : '',
      this_week: parseInt(rankMatch[1], 10),
      last_week: parseNumber(stat('LW')),
      peak_position: parseNumber(stat('PEAK')),
      weeks_on_chart: parseNumber(stat('WEEKS ON CHART')),
    });
  }

  return { date, data };
}

async function fetchHtml(url, attempt = 1) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' } });
  if ((res.status === 429 || res.status >= 500) && attempt <= 4) {
    const retryAfter = parseInt(res.headers.get('retry-after') || '', 10);
    await sleep((Number.isNaN(retryAfter) ? attempt * 2 : retryAfter) * 1000);
    return fetchHtml(url, attempt + 1);
  }
  if (!res.ok) throw new Error(`Billboard returned ${res.status} for ${url}`);
  return res.text();
}

function chartDir(slug) {
  return path.join(CACHE_ROOT, slug);
}

function chartFile(slug, date) {
  return path.join(chartDir(slug), date.substring(0, 4), `${date}.json`);
}

function loadAliases(slug) {
  const file = path.join(chartDir(slug), '_aliases.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : {};
}

function saveAliases(slug, aliases) {
  fs.mkdirSync(chartDir(slug), { recursive: true });
  fs.writeFileSync(path.join(chartDir(slug), '_aliases.json'), JSON.stringify(aliases, null, 2));
}

function requireChart(slug) {
  if (!GENRE_CHARTS[slug]) {
    throw new Error(`Unknown chart "${slug}". Valid: ${Object.keys(GENRE_CHARTS).join(', ')}`);
  }
  return GENRE_CHARTS[slug];
}

/**
 * Get one chart week. `date` (YYYY-MM-DD) is optional; omit it for the latest week.
 * Returns { chart, fromCache } where chart is { date, data }, or { chart: null }
 * if Billboard served a different week than requested (not a chart week).
 */
async function getChartWeek(slug, date, aliases = loadAliases(slug)) {
  requireChart(slug);

  if (date) {
    if (aliases[date] && aliases[date] !== date) return { chart: null, fromCache: true };
    const file = chartFile(slug, date);
    if (fs.existsSync(file)) return { chart: JSON.parse(fs.readFileSync(file, 'utf-8')), fromCache: true };
  }

  const url = date ? `${BASE_URL}/${slug}/${date}/` : `${BASE_URL}/${slug}/`;
  const parsed = parseChartHtml(await fetchHtml(url));
  if (!parsed.date || parsed.data.length === 0) {
    throw new Error(`Could not parse chart page ${url} (page layout may have changed)`);
  }

  // Cache under the week the page actually shows.
  const file = chartFile(slug, parsed.date);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(parsed, null, 2));
  }

  if (date && parsed.date !== date) {
    aliases[date] = parsed.date;
    saveAliases(slug, aliases);
    return { chart: null, fromCache: false };
  }
  return { chart: parsed, fromCache: false };
}

/** All Saturdays in [from, to] (YYYY-MM-DD, inclusive). */
function saturdaysBetween(from, to) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + ((6 - d.getUTCDay() + 7) % 7));
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end) {
    out.push(toIso(d));
    d.setUTCDate(d.getUTCDate() + 7);
  }
  return out;
}

/**
 * Load every chart week in [from, to] (YYYY-MM-DD). Fetches missing weeks politely
 * (one at a time, ~300ms apart) and skips weeks Billboard didn't publish.
 * onProgress(done, total) is optional.
 */
async function getChartRange(slug, from, to, onProgress) {
  requireChart(slug);
  const latest = (await getChartWeek(slug)).chart; // also seeds the cache with the newest week
  const end = to < latest.date ? to : latest.date;
  const dates = saturdaysBetween(from, end);

  const aliases = loadAliases(slug);
  const charts = new Map();
  if (latest.date >= from && latest.date <= end) charts.set(latest.date, latest);

  let done = 0;
  for (const date of dates) {
    if (!charts.has(date)) {
      const { chart, fromCache } = await getChartWeek(slug, date, aliases);
      if (chart) charts.set(chart.date, chart);
      if (!fromCache) await sleep(300);
    }
    done++;
    if (onProgress) onProgress(done, dates.length);
  }

  return [...charts.values()].sort((a, b) => a.date.localeCompare(b.date));
}

module.exports = { GENRE_CHARTS, getChartWeek, getChartRange, parseChartHtml, saturdaysBetween };
