#!/usr/bin/env node
/**
 * Rebuild every local map thumbnail from its original Feedback image.
 *
 * The source images are wide (usually 1920x1080) with baked-in map names at the
 * top and bottom. Squaring them crops those labels, so this script keeps the
 * original aspect ratio (max 640px wide) and the card letterboxes it over the
 * blurred backdrop instead.
 *
 * Usage
 * -----
 *   node scripts/rebuild-thumbs.mjs             # rebuild all
 *   node scripts/rebuild-thumbs.mjs --limit 5   # smoke test
 *   node scripts/rebuild-thumbs.mjs --only ghc3 # just matching slugs
 *   node scripts/rebuild-thumbs.mjs --dry-run
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CACHE = path.join(ROOT, 'data', 'maps.json');
const THUMB_DIR = path.join(ROOT, 'public', 'thumbs');
const UA = { 'User-Agent': 'GalaxyWiki-Thumbs/1.0' };
const CONCURRENCY = 6;

function parseArgs(argv) {
  const args = { limit: 0, only: '', dryRun: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--limit') args.limit = Number(argv[++i]) || 0;
    else if (a === '--only') args.only = (argv[++i] || '').toLowerCase();
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--force') args.force = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/rebuild-thumbs.mjs [--limit N] [--only TEXT] [--dry-run] [--force]');
      process.exit(0);
    } else { console.error(`unknown argument: ${a}`); process.exit(2); }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

async function fetchBuffer(url, tries = 4) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { headers: UA, redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastError = err;
      if (attempt < tries) await new Promise((r) => setTimeout(r, 700 * attempt));
    }
  }
  throw lastError;
}

const maps = JSON.parse(await readFile(CACHE, 'utf8'));
const queue = maps
  .filter((m) => m.slug && (m.thumbnail || (m.hash && m.uid)))
  .filter((m) => !args.only || m.slug.includes(args.only) || String(m.name).toLowerCase().includes(args.only))
  .slice(0, args.limit || undefined);

console.log(`${queue.length} thumbnail(s) to rebuild`);

let done = 0;
let failed = 0;

async function worker() {
  for (;;) {
    const map = queue.shift();
    if (!map) return;
    const url = /^https?:/.test(map.thumbnail || '')
      ? map.thumbnail
      : `https://files-v4.live.maniaplanet.com/maps/${map.hash}/${map.uid}.jpg`;
    try {
      if (args.dryRun) {
        console.log(`would rebuild ${map.slug} from ${url}`);
      } else {
        const src = await fetchBuffer(url);
        const img = sharp(src);
        const meta = await img.metadata();
        const width = Math.min(640, meta.width || 640);
        await img
          .resize({ width, withoutEnlargement: true })
          .webp({ quality: 80, effort: 4 })
          .toFile(path.join(THUMB_DIR, `${map.slug}.webp`));
        console.log(`rebuilt ${map.slug} (${meta.width}x${meta.height} -> ${width}px wide)`);
      }
      done++;
    } catch (err) {
      failed++;
      console.warn(`! skipped ${map.slug}: ${err.message || err}`);
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));
console.log(`done: ${done} rebuilt, ${failed} failed`);
process.exitCode = failed && !done ? 1 : 0;
