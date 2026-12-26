#!/usr/bin/env node
/**
 * Add newly published maps to the wiki.
 *
 * Source of truth
 * ---------------
 * tomekdot/pursuit-maps tracks the official ManiaPlanet Feedback episode and
 * refreshes it every day (data/feedback_full.json: uid, hash, name, ratings).
 * This script reads that dataset, finds maps the wiki does not know yet,
 * enriches them through the ManiaExchange API and appends them to the site:
 *
 *   - src/data/maps.json   entry rendered by the gallery and the map page
 *   - data/maps.json       raw cache (uid + MX payload) used for de-duplication
 *   - public/thumbs/*.webp 512x512 WebP thumbnail, same as the existing ones
 *
 * Existing entries are never rewritten except for their rating numbers when
 * --ratings is passed; community fields (screenshots, records, events,
 * memories) are only ever created empty.
 *
 * Usage
 * -----
 *   node scripts/sync-pursuit-maps.mjs              # add every missing map
 *   node scripts/sync-pursuit-maps.mjs --dry-run    # report, write nothing
 *   node scripts/sync-pursuit-maps.mjs --limit 1    # smoke test
 *   node scripts/sync-pursuit-maps.mjs --ratings    # also refresh vote counts
 *   node scripts/sync-pursuit-maps.mjs --dataset ./feedback_full.json
 */

import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import sharp from 'sharp';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SITE_DATA = path.join(ROOT, 'src', 'data', 'maps.json');
const CACHE_DATA = path.join(ROOT, 'data', 'maps.json');
const THUMB_DIR = path.join(ROOT, 'public', 'thumbs');

// The pipeline keeps two caches: feedback_full_json (no dot) is the live one it
// rewrites every run, feedback_full.json is an older copy. Read the live one and
// fall back so a rename upstream cannot silently stop the sync.
const DATASET_URLS = [
  'https://raw.githubusercontent.com/tomekdot/pursuit-maps/master/data/feedback_full_json',
  'https://raw.githubusercontent.com/tomekdot/pursuit-maps/master/data/feedback_full.json',
];
const MX_API = 'https://tm.mania.exchange/api/maps/get_map_info/id/';
const THUMB_BASE = 'https://files-v4.live.maniaplanet.com/maps';
const UA = { 'User-Agent': 'GalaxyWiki-MapSync/1.0 (+https://tomekdot.github.io/trackmania-galaxy/)' };

const MODE_BY_TYPE = {
  PursuitArena: 'Pursuit',
  GoalHuntArena: 'Goal Hunt',
  HuntersArena: 'Hunters',
};

// ── helpers ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { dryRun: false, ratings: false, limit: 0, dataset: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--ratings') args.ratings = true;
    else if (a === '--limit') args.limit = Number(argv[++i]) || 0;
    else if (a === '--dataset') args.dataset = argv[++i] || '';
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/sync-pursuit-maps.mjs [--dry-run] [--ratings] [--limit N] [--dataset FILE|URL]');
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return args;
}

async function fetchWithRetry(url, { as = 'json', tries = 4 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { headers: UA, redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      if (as === 'buffer') return Buffer.from(await res.arrayBuffer());
      const text = await res.text();
      return as === 'json' ? JSON.parse(text) : text;
    } catch (err) {
      lastError = err;
      if (attempt < tries) await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
  throw lastError;
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Same rule as the Python generator, so regenerated slugs stay stable. */
function slugify(name, uid) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');
  return slug || `map-${String(uid).slice(0, 8).toLowerCase()}`;
}

function sortKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function normalizeName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Insert before the first entry whose sort key is greater, keeping the list alphabetical. */
function insertAlphabetically(list, entry) {
  const key = sortKey(entry.name);
  const at = list.findIndex((m) => sortKey(m.name) > key);
  if (at === -1) list.push(entry);
  else list.splice(at, 0, entry);
}

async function fileExists(p) {
  try { await access(p); return true; } catch { return false; }
}

function thumbUrl(row) {
  return row.hash ? `${THUMB_BASE}/${row.hash}/${row.uid}.jpg` : '';
}

function buildEntry(row, mx, slug, thumb) {
  const name = decodeEntities(mx?.Name || row.name || row.uid);
  return {
    slug,
    name,
    mode: MODE_BY_TYPE[mx?.MapType] || 'Pursuit',
    map_type: mx?.MapType || '',
    environment: mx?.EnvironmentName || '',
    mapper: mx?.Username || mx?.AuthorLogin || '',
    mx_url: mx?.TrackID ? `https://tm.mania.exchange/maps/${mx.TrackID}` : '',
    mx_id: mx?.TrackID ?? null,
    thumbnail: thumb,
    uploaded: mx?.UploadedAt ? String(mx.UploadedAt).slice(0, 10) : '',
    titlepack: mx?.TitlePack || '',
    stars_avg: row.stars_avg ?? null,
    stars_total: row.stars_total ?? null,
    yn_rating: row.yn_rating ?? null,
    yn_votes: row.yn_votes ?? null,
    screenshots: [],
    records: [],
    events: [],
    memories: [],
  };
}

function buildCacheEntry(row, mx, slug, thumb) {
  return {
    name: decodeEntities(mx?.Name || row.name || row.uid),
    uid: row.uid,
    hash: row.hash || '',
    thumbnail: thumb,
    yn_rating: row.yn_rating ?? null,
    yn_votes: row.yn_votes ?? null,
    stars_avg: row.stars_avg ?? null,
    stars_total: row.stars_total ?? null,
    source_episode: 106,
    mx: mx || null,
    slug,
  };
}

// ── main ───────────────────────────────────────────────────────────────────

const args = parseArgs(process.argv.slice(2));
const site = JSON.parse(await readFile(SITE_DATA, 'utf8'));
const cache = JSON.parse(await readFile(CACHE_DATA, 'utf8'));

const dataset = args.dataset
  ? /^https?:/i.test(args.dataset)
    ? await fetchWithRetry(args.dataset)
    : JSON.parse(await readFile(args.dataset, 'utf8'))
  : await loadDataset();

async function loadDataset() {
  let lastError;
  for (const url of DATASET_URLS) {
    try {
      const data = await fetchWithRetry(url, { tries: 2 });
      if (Array.isArray(data) && data.length) return data;
      lastError = new Error(`empty dataset at ${url}`);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

if (!Array.isArray(dataset)) throw new Error('dataset is not an array');

const knownUids = new Set(cache.map((m) => m.uid));
const usedSlugs = new Set(site.map((m) => m.slug));
const pending = dataset.filter((row) => row && row.uid && !knownUids.has(row.uid));

// The sheet occasionally keeps two rows for the same map (a re-upload gets a new
// UID), so a UID check alone would publish a second page with the same name.
// Names are compared without spacing/punctuation; a shared prefix counts too,
// because some rows carry a truncated title.
const knownNames = site.map((m) => normalizeName(m.name)).filter((n) => n.length >= 12);

function isDuplicateName(name) {
  const n = normalizeName(name);
  if (!n) return false;
  if (knownNames.includes(n)) return true;
  if (n.length < 18) return false;
  return knownNames.some((e) => e.length >= 18 && (e.startsWith(n) || n.startsWith(e)));
}

console.log(`dataset: ${dataset.length} maps, wiki: ${site.length}, missing: ${pending.length}`);

const added = [];
const duplicates = [];
const failed = [];
let refreshed = 0;
let healed = 0;

for (const row of pending) {
  if (args.limit && added.length >= args.limit) break;

  let mx = null;
  try {
    mx = await fetchWithRetry(MX_API + encodeURIComponent(row.uid), { tries: 3 });
  } catch (err) {
    // A map can be listed on Feedback before ManiaExchange indexes it; retry next run.
    failed.push({ uid: row.uid, name: decodeEntities(row.name), reason: String(err.message || err) });
    continue;
  }

  const displayName = decodeEntities(mx?.Name || row.name);
  if (isDuplicateName(displayName)) {
    duplicates.push({ uid: row.uid, name: displayName });
    continue;
  }

  const base = slugify(displayName, row.uid);
  let slug = base;
  for (let n = 2; usedSlugs.has(slug); n++) slug = `${base}-${n}`;
  usedSlugs.add(slug);
  knownNames.push(normalizeName(displayName));
  const thumb = thumbUrl(row);
  if (!args.dryRun && thumb) {
    try {
      const jpg = await fetchWithRetry(thumb, { as: 'buffer', tries: 3 });
      await mkdir(THUMB_DIR, { recursive: true });
      const img = sharp(jpg);
      const meta = await img.metadata();
      const width = Math.min(640, meta.width || 640);
      await img
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: 80, effort: 4 })
        .toFile(path.join(THUMB_DIR, `${slug}.webp`));
    } catch (err) {
      failed.push({ uid: row.uid, name: decodeEntities(row.name), reason: `thumbnail: ${err.message || err}` });
    }
  }

  const entry = buildEntry(row, mx, slug, thumb);
  const cacheEntry = buildCacheEntry(row, mx, slug, thumb);
  added.push(entry);

  if (!args.dryRun) {
    insertAlphabetically(site, entry);
    insertAlphabetically(cache, cacheEntry);
    knownUids.add(row.uid);
  }

  console.log(`+ ${entry.name}  [${entry.mode} · ${entry.environment}]  /maps/${slug}/`);
}

if (args.ratings) {
  const byUid = new Map(dataset.map((row) => [row.uid, row]));
  for (const c of cache) {
    const row = byUid.get(c.uid);
    if (!row) continue;
    const next = {
      stars_avg: row.stars_avg ?? null,
      stars_total: row.stars_total ?? null,
      yn_rating: row.yn_rating ?? null,
      yn_votes: row.yn_votes ?? null,
    };
    const changed = Object.entries(next).some(([k, v]) => c[k] !== v);
    if (!changed) continue;
    refreshed++;
    if (args.dryRun) continue;
    Object.assign(c, next);
    const entry = site.find((m) => m.slug === c.slug);
    if (entry) Object.assign(entry, next);
  }
  console.log(`ratings: ${refreshed} map(s) changed`);
}

// Self-healing: a map can sit on Feedback before ManiaExchange indexes it, which
// leaves environment/author empty. Retry those on every run so they fill in later.
const unenriched = cache.filter((c) => !c.mx || !c.mx.TrackID);
for (const c of unenriched) {
  let mx = null;
  try {
    mx = await fetchWithRetry(MX_API + encodeURIComponent(c.uid), { tries: 2 });
  } catch {
    continue;
  }
  if (!mx || !mx.TrackID) continue;
  healed++;
  if (args.dryRun) continue;
  c.mx = mx;
  const entry = site.find((m) => m.slug === c.slug);
  if (entry) {
    entry.name = decodeEntities(mx.Name || entry.name);
    entry.mode = MODE_BY_TYPE[mx.MapType] || entry.mode;
    entry.map_type = mx.MapType || entry.map_type;
    entry.environment = mx.EnvironmentName || entry.environment;
    entry.mapper = mx.Username || mx.AuthorLogin || entry.mapper;
    entry.mx_url = `https://tm.mania.exchange/maps/${mx.TrackID}`;
    entry.mx_id = mx.TrackID;
    entry.uploaded = mx.UploadedAt ? String(mx.UploadedAt).slice(0, 10) : entry.uploaded;
    entry.titlepack = mx.TitlePack || entry.titlepack;
  }
  console.log(`~ ${decodeEntities(c.name)} filled in from ManiaExchange`);
}

for (const d of duplicates) console.log(`= ${d.name} already on the site, skipped`);
for (const f of failed) console.warn(`! skipped ${f.name} (${f.uid}): ${f.reason}`);

if (args.dryRun) {
  console.log(`dry run: ${added.length} map(s) would be added, ${healed} would be enriched`);
} else if (added.length || refreshed || healed) {
  // indent 1 matches the existing files, so a sync only adds lines instead of
  // reformatting the whole dataset.
  await writeFile(SITE_DATA, JSON.stringify(site, null, 1) + '\n');
  await writeFile(CACHE_DATA, JSON.stringify(cache, null, 1) + '\n');
  console.log(`added ${added.length} map(s), enriched ${healed}, refreshed ${refreshed} rating set(s) -> ${site.length} maps total`);
} else {
  console.log('nothing to do, no files written');
}

if (failed.length && !added.length && !refreshed) process.exitCode = 1;
