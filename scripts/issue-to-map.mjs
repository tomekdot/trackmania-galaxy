#!/usr/bin/env node
/**
 * Turn a map-record / map-history issue into a change of src/data/maps.json.
 *
 * The GitHub issue forms render as "### <label>" sections, so this script maps
 * the form fields onto the entry shapes the site already renders:
 *
 *   map-record   -> screenshots[] / records[] (+ an events[] timeline entry)
 *   map-history -> events[] / memories[]
 *
 * It never deletes anything, validates every URL (http/https only) and every
 * field, and refuses to touch a map it cannot match exactly. The workflow runs
 * it, then tests, builds and opens a pull request - a human still merges.
 *
 * Usage
 * -----
 *   node scripts/issue-to-map.mjs --body-file body.md --issue 12 \
 *     --issue-url https://github.com/.../issues/12 --labels map-record
 *   node scripts/issue-to-map.mjs ... --maps /tmp/maps.json --dry-run
 *
 * Files written next to the report (for the workflow):
 *   issue-report.md  comment to post on the issue
 *   pr-body.md       pull request description (only when exit code is 0)
 *
 * Exit code 0 = a change is ready, 1 = the issue needs fixing.
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const MAX_SCREENSHOTS = 10;
const MAX_URL = 1000;
const MAX_CAPTION = 200;
const MAX_PLAYER = 60;
const MAX_NOTE = 500;
const MAX_STORY = 800;

function parseArgs(argv) {
  const args = {
    bodyFile: '', maps: 'src/data/maps.json', issue: '', issueUrl: '',
    labels: '', today: new Date().toISOString().slice(0, 10),
    dryRun: false, report: 'issue-report.md', prBody: 'pr-body.md',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => argv[++i] ?? '';
    if (a === '--body-file') args.bodyFile = value();
    else if (a === '--maps') args.maps = value();
    else if (a === '--issue') args.issue = value();
    else if (a === '--issue-url') args.issueUrl = value();
    else if (a === '--labels') args.labels = value();
    else if (a === '--today') args.today = value();
    else if (a === '--report') args.report = value();
    else if (a === '--pr-body') args.prBody = value();
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/issue-to-map.mjs --body-file FILE [--maps FILE] [--issue N] [--issue-url URL] [--labels a,b] [--today YYYY-MM-DD] [--dry-run]');
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (!args.bodyFile) {
    console.error('--body-file is required');
    process.exit(2);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const errors = [];
const changes = [];

function fail(message) {
  errors.push(message);
}

// ── parsing ────────────────────────────────────────────────────────────────

/** "### Map name\n\nLagoon City\n\n### ..." -> Map('Map name' -> 'Lagoon City') */
function parseSections(body) {
  const sections = new Map();
  let key = null;
  let buf = [];
  const flush = () => {
    if (key !== null) sections.set(key.trim(), cleanValue(buf.join('\n')));
  };
  for (const line of String(body || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      key = heading[1];
      buf = [];
    } else if (key !== null) {
      buf.push(line);
    }
  }
  flush();
  return sections;
}

function cleanValue(value) {
  const text = String(value || '').trim();
  return text === '_No response_' ? '' : text;
}

function field(sections, ...names) {
  for (const name of names) {
    const wanted = name.toLowerCase();
    for (const [key, value] of sections) {
      if (key.toLowerCase() === wanted) return value;
    }
  }
  // Tolerate suffixes such as "(optional)" so a label tweak cannot break parsing.
  for (const name of names) {
    const wanted = name.toLowerCase();
    for (const [key, value] of sections) {
      if (key.toLowerCase().startsWith(wanted)) return value;
    }
  }
  return '';
}

function stripMarkdown(value) {
  return String(value || '')
    .replace(/^\s*[-*]\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .trim();
}

function cleanText(value, max) {
  return stripMarkdown(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, max);
}

/** A URL is only accepted when it is a plain http(s) link. */
function cleanUrl(value, where) {
  const raw = stripMarkdown(value).replace(/^<|>$/g, '').replace(/[).,;]+$/, '');
  if (!raw) return '';
  if (!/^https?:\/\/\S+$/i.test(raw)) {
    fail(`${where}: "${raw.slice(0, 80)}" is not an http(s) link.`);
    return '';
  }
  if (raw.length > MAX_URL) {
    fail(`${where}: the link is longer than ${MAX_URL} characters.`);
    return '';
  }
  return raw;
}

/**
 * Link lines -> [{url, caption}].
 * Accepts "url , caption", bare URLs, markdown links/images (what GitHub
 * inserts when you drag a file in: ![image](https://...)) and <img src="...">.
 */
function parseLinkLines(value, where) {
  const out = [];
  for (const rawLine of String(value || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const urls = [];
    let caption = '';

    const markdown = [...line.matchAll(/!?\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => m[1]);
    const htmlImg = [...line.matchAll(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/gi)].map((m) => m[1]);
    if (markdown.length || htmlImg.length) {
      urls.push(...markdown, ...htmlImg);
      const comma = line.lastIndexOf(',');
      if (comma !== -1) caption = cleanText(line.slice(comma + 1), MAX_CAPTION);
    } else {
      const comma = line.indexOf(',');
      const urlPart = comma === -1 ? line : line.slice(0, comma);
      caption = comma === -1 ? '' : cleanText(line.slice(comma + 1), MAX_CAPTION);
      const bare = urlPart.match(/https?:\/\/\S+/);
      if (bare) urls.push(bare[0]);
      else fail(`${where}: "${urlPart.trim().slice(0, 80)}" is not an http(s) link.`);
    }

    for (const candidate of urls) {
      const url = cleanUrl(candidate, where);
      if (url) out.push({ url, caption });
      if (out.length >= MAX_SCREENSHOTS) {
        fail(`${where}: at most ${MAX_SCREENSHOTS} entries per issue.`);
        return out;
      }
    }
  }
  return out;
}

function validDate(value, where) {
  const text = String(value || '').trim();
  if (!text) return args.today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(text))) {
    fail(`${where}: "${text}" is not a date in YYYY-MM-DD format.`);
    return args.today;
  }
  return text;
}

function validTime(value) {
  const text = String(value || '').trim();
  const match = /^(\d{1,2}):(\d{2})[.,](\d{3})$/.exec(text);
  if (!match) return '';
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  if (seconds > 59) return '';
  return `${minutes}:${match[2]}.${match[3]}`;
}

// ── map matching ───────────────────────────────────────────────────────────

function normalizeName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** /trackmania-galaxy/maps/my-map/ -> my-map */
function slugFromUrl(url) {
  const match = /\/maps\/([a-z0-9-]+)\/?/i.exec(String(url || ''));
  return match ? match[1].toLowerCase() : '';
}

function findMap(maps, query) {
  const q = normalizeName(query);
  if (!q) return { error: 'Map name is empty.' };
  const exact = maps.filter((m) => normalizeName(m.name) === q);
  if (exact.length === 1) return { map: exact[0] };
  if (exact.length > 1) return { error: `Several maps are called "${query}" - add the mode or a longer name.` };
  const bySlug = maps.filter((m) => m.slug === String(query).trim());
  if (bySlug.length === 1) return { map: bySlug[0] };
  const partial = maps.filter((m) => {
    const n = normalizeName(m.name);
    return n.includes(q) || (q.length >= 8 && q.includes(n));
  });
  if (partial.length === 1) return { map: partial[0] };
  const suggestions = (partial.length ? partial : maps)
    .slice(0, 5)
    .map((m) => `"${m.name}"`)
    .join(', ');
  return {
    error: `Map name "${query}" does not match exactly one map on the site.` +
      (partial.length > 1 ? ` It could be one of: ${suggestions}.` : ' Check the exact name on its map page.'),
  };
}

// ── main ──────────────────────────────────────────────────────────────────

const maps = JSON.parse(await readFile(args.maps, 'utf8'));
const body = await readFile(args.bodyFile, 'utf8');
const sections = parseSections(body);
const labels = args.labels.split(',').map((l) => l.trim()).filter(Boolean);

const mapName = cleanText(field(sections, 'Map name'), 200);
const kind = cleanText(field(sections, 'What are you adding?'), 80);
const mode = cleanText(field(sections, 'Game mode'), 60);
const player = cleanText(field(sections, 'Player name'), MAX_PLAYER);
const timeRaw = cleanText(field(sections, 'Record time'), 20);
const dateRaw = cleanText(field(sections, 'Date'), 20);
const screenshotLinks = field(sections, 'Screenshot links');
const replayRaw = field(sections, 'Replay link');
const clipRaw = field(sections, 'Video / clip link');
const notes = cleanText(field(sections, 'Notes'), MAX_NOTE);
const story = cleanText(field(sections, 'What happened / the memory'), MAX_STORY);
const people = cleanText(field(sections, 'Who was involved'), MAX_PLAYER);
const historyLinks = field(sections, 'Links, screenshots, clips, memes');
const confirmation = field(sections, 'Confirmation');
const mapPage = cleanText(field(sections, 'Map page link'), MAX_URL);

if (!mapName && !mapPage) fail('Map name is required.');
if (!kind) fail('"What are you adding?" is required.');
if (!/\[x\]/i.test(confirmation)) fail('The confirmation checkbox must be ticked.');

const isHistory = labels.includes('map-history') || /event|memory/i.test(kind);
const isRecord = labels.includes('map-record') || !isHistory;

let map = null;
if (mapName || mapPage) {
  // The name is the primary key; the pasted map page link is the fallback for
  // names that are hard to reproduce exactly.
  let match = mapName ? findMap(maps, mapName) : { error: 'Map name is empty.' };
  if (match.error && slugFromUrl(mapPage)) match = findMap(maps, slugFromUrl(mapPage));
  if (match.error) fail(match.error);
  else map = match.map;
}

const issueRef = args.issue ? `#${args.issue}` : 'this issue';
const issueUrl = args.issueUrl || '';
const date = validDate(dateRaw, 'Date');

if (map && isRecord && !isHistory) {
  const wantsScreenshot = /screenshot|both/i.test(kind);
  const wantsRecord = /record|both/i.test(kind);

  if (!wantsScreenshot && !wantsRecord) fail(`Unknown choice "${kind}" - pick Screenshot, Record time or Both.`);

  if (wantsScreenshot) {
    const shots = parseLinkLines(screenshotLinks, 'Screenshot links');
    if (!shots.length) fail('Screenshot links: add at least one image link (or pick another option).');
    for (const shot of shots) {
      const duplicate = (map.screenshots || []).some((s) => s.url === shot.url);
      if (duplicate) continue;
      const entry = { url: shot.url, caption: shot.caption || `${map.name} screenshot`, author: player, date };
      map.screenshots = map.screenshots || [];
      map.screenshots.push(entry);
      changes.push(`screenshot ${entry.url}${entry.caption ? ` (${entry.caption})` : ''}`);
    }
  }

  if (wantsRecord) {
    const time = validTime(timeRaw);
    if (!timeRaw) fail('Record time is required when you pick "Record time".');
    else if (!time) fail(`Record time "${timeRaw}" is not in m:ss.mmm format (e.g. 0:42.123).`);
    if (!player) fail('Player name is required for a record.');
    if (time && player) {
      const replay = replayRaw ? cleanUrl(replayRaw.split(/\s+/)[0], 'Replay link') : '';
      const clip = clipRaw ? cleanUrl(clipRaw.split(/\s+/)[0], 'Video / clip link') : '';
      const duplicate = (map.records || []).some((r) => r.player === player && r.time === time);
      if (!duplicate) {
        const record = { player, time, date, mode: mode || map.mode || '', replay, clip, note: notes };
        map.records = map.records || [];
        map.records.push(record);
        changes.push(`record ${time} by ${player}`);
        map.events = map.events || [];
        map.events.push({
          date,
          text: `Record ${time} set by ${player}`,
          author: player,
          link: issueUrl,
        });
      }
    }
  }
}

if (map && isHistory) {
  if (!story) fail('The story / memory text is required.');
  const links = parseLinkLines(historyLinks, 'Links');
  const kindText = kind.toLowerCase();
  const addEvent = /event|both/i.test(kindText) || (!/memory/i.test(kindText) && !/event/i.test(kindText));
  const addMemory = /memory|both/i.test(kindText);
  const author = people || player;

  if (story && addEvent) {
    const duplicate = (map.events || []).some((e) => e.text === story && e.date === date);
    if (!duplicate) {
      map.events = map.events || [];
      map.events.push({ date, text: story, author, link: links[0]?.url || issueUrl });
      changes.push(`event ${date}: ${story.slice(0, 80)}`);
    }
  }
  if (story && addMemory) {
    const duplicate = (map.memories || []).some((m) => m.text === story && m.date === date);
    if (!duplicate) {
      map.memories = map.memories || [];
      map.memories.push({ date, text: story, author, url: links[0]?.url || '' });
      changes.push(`memory ${date}: ${story.slice(0, 80)}`);
    }
  }
}

// ── report ────────────────────────────────────────────────────────────────

const status = errors.length === 0 && changes.length > 0;
// 0 = a change is ready, 3 = nothing new (already applied), 1 = the issue needs fixing.
const noop = errors.length === 0 && changes.length === 0;
const mapLine = map ? `[${map.name}](https://tomekdot.github.io/trackmania-galaxy/maps/${map.slug}/)` : mapName ? `"${mapName}"` : '(no map name)';

let report = status
  ? `### Queued as a pull request\n\n${mapLine} - ${issueRef}\n\n`
  : noop
    ? `### Nothing new to add\n\n${mapLine}\n\n`
    : `### This issue needs a small fix\n\n${mapLine}\n\n`;

if (errors.length) {
  report += errors.map((e) => `- ${e}`).join('\n') + '\n\nEdit the issue fields and it will be processed again automatically.\n';
} else if (!changes.length) {
  report += '- Nothing new to add: the same entries are already on the page.\n';
} else {
  report += changes.map((c) => `- ${c}`).join('\n') + '\n';
  report += '\nA maintainer reviews and merges the pull request; the site is rebuilt after the merge.\n';
}

await writeFile(args.report, report + '\n');

if (status) {
  const prBody = [
    `Applies ${issueRef} to the map data.`,
    '',
    `Map: ${mapLine}`,
    '',
    '### Changes',
    ...changes.map((c) => `- ${c}`),
    '',
    'Generated by `.github/workflows/map-issue.yml` from the issue form.',
    'Validated with `npm test` and `npm run build` before this pull request was opened.',
    '',
    `Closes ${issueRef}`,
  ].join('\n');
  await writeFile(args.prBody, prBody + '\n');
  if (!args.dryRun) {
    // indent 1 keeps the diff to the touched entries
    await writeFile(args.maps, JSON.stringify(maps, null, 1) + '\n');
  }
  console.log(report);
  console.log(`wrote ${args.report} and ${args.prBody}${args.dryRun ? ' (dry run, maps untouched)' : ''}`);
  process.exit(0);
}

console.log(report);
if (noop) {
  console.error('no change needed');
  process.exit(3);
}
console.error(`no change written; ${errors.length} error(s)`);
process.exit(1);
