// Local AI chat backend for the Trackmania Galaxy site.
//
// No dependencies: Node's http/fetch talk to the Gemini REST API, and the
// context is built from the same maps.json and wiki markdown the site renders.
// The site itself stays static; this server runs only where you start it.
//
//   npm run chat          (reads GEMINI_API_KEY from .env / .env.local)
//
// Endpoints (CORS-limited to localhost:4321):
//   GET  /api/health
//   GET  /api/context?q=...   the exact prompt stats, for testing without a key
//   POST /api/chat           { messages, scope } -> text/event-stream

import http from 'node:http';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.CHAT_PORT) || 8787;
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const SITE_BASE = process.env.SITE_BASE || '/trackmania-galaxy';
const ALLOWED_ORIGINS = new Set(['http://localhost:4321', 'http://127.0.0.1:4321']);

// ── env ─────────────────────────────────────────────────────────────────────
function loadEnv() {
  const found = {};
  for (const file of ['.env', '.env.local']) {
    const full = path.join(ROOT, file);
    if (!existsSync(full)) continue;
    for (const line of readFileSync(full, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let value = m[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      found[m[1]] = value;
    }
  }
  for (const [key, value] of Object.entries(found)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

// ── data ───────────────────────────────────────────────────────────────────
const maps = JSON.parse(readFileSync(path.join(ROOT, 'src/data/maps.json'), 'utf8'));
const cache = JSON.parse(readFileSync(path.join(ROOT, 'data/maps.json'), 'utf8'));
const uidBySlug = new Map(cache.map((c) => [c.slug, c.uid]));

function slugify(text) {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function loadDocs() {
  const dir = path.join(ROOT, 'src/content/docs/docs');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((file) => {
      const raw = readFileSync(path.join(dir, file), 'utf8').replace(/^---[\s\S]*?---/, '');
      const slug = file.replace(/\.md$/, '');
      const title = (raw.match(/^#\s+(.+)$/m) || [])[1] || slug;
      const sections = [];
      let current = { id: 'doc-top', heading: title, text: '' };
      for (const line of raw.split(/\r?\n/)) {
        const h = line.match(/^(#{2,3})\s+(.+)$/);
        if (h) {
          if (current.text.trim()) sections.push(current);
          current = { id: slugify(h[2]), heading: h[2], text: '' };
        } else {
          current.text += line + '\n';
        }
      }
      if (current.text.trim()) sections.push(current);
      return { slug, title, sections };
    });
}

const docs = loadDocs();

// ── context ────────────────────────────────────────────────────────────────
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'you', 'jak', 'jest', 'sie', 'nie', 'co', 'na', 'do', 'z', 'i', 'w', 'o', 'to', 'czy', 'mi', 'moj', 'moja', 'map', 'mapy', 'mapa']);

function normalize(text) {
  return text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

function tokenize(query) {
  return [...new Set(normalize(query).split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t)))];
}

function score(haystack, tokens) {
  const text = normalize(haystack);
  let n = 0;
  for (const t of tokens) {
    let at = text.indexOf(t);
    while (at !== -1) { n++; at = text.indexOf(t, at + t.length); }
  }
  return n;
}

function buildContext(query, scope) {
  const tokens = tokenize(query);
  const sources = [];
  const blocks = [];

  const envCounts = {};
  const modeCounts = {};
  const mapperCounts = {};
  for (const m of maps) {
    if (m.environment) envCounts[m.environment] = (envCounts[m.environment] || 0) + 1;
    if (m.mode) modeCounts[m.mode] = (modeCounts[m.mode] || 0) + 1;
    if (m.mapper) mapperCounts[m.mapper] = (mapperCounts[m.mapper] || 0) + 1;
  }

  const summary = [
    `Total maps: ${maps.length}`,
    `Modes: ${Object.entries(modeCounts).map(([k, v]) => `${k}: ${v}`).join(', ')}`,
    `Environments: ${Object.entries(envCounts).map(([k, v]) => `${k}: ${v}`).join(', ')}`,
    `Wiki pages: ${docs.map((d) => d.title).join(', ')}`,
  ].join('\n');

  if (scope !== 'docs') {
    /* A query that names a mode or environment filters the pool first, so
       "stadium maps" means the Stadium maps, not maps with Stadium in the name. */
    const envHits = Object.keys(envCounts).filter((e) => tokens.includes(normalize(e)));
    const modeHits = Object.keys(modeCounts).filter((m) => normalize(m).split(/\s+/).every((t) => tokens.includes(t)));
    let pool = maps;
    if (envHits.length) pool = pool.filter((m) => envHits.includes(m.environment));
    if (modeHits.length) pool = pool.filter((m) => modeHits.includes(m.mode));

    const ranked = pool
      .map((m) => {
        const uid = uidBySlug.get(m.slug) || '';
        const hay = `${m.name} ${m.mapper || ''} ${m.mode || ''} ${m.environment || ''} ${uid}`;
        return { m, uid, s: score(hay, tokens) };
      })
      .sort((a, b) => b.s - a.s || (b.m.stars_avg || 0) - (a.m.stars_avg || 0));
    const picked = tokens.length ? ranked.filter((r) => r.s > 0).slice(0, 8) : ranked.slice(0, 5);
    if (picked.length) {
      const filterLabel = [envHits.join('/'), modeHits.join('/')].filter(Boolean).join(' · ');
      const lines = picked.map(({ m, uid }) => {
        const index = sources.length + 1;
        sources.push({ index, kind: 'map', title: m.name, href: `${SITE_BASE}/maps/${m.slug}/` });
        const stars = m.stars_avg != null ? `★${m.stars_avg.toFixed(1)} (${m.stars_total || 0} votes)` : 'no rating';
        return `[Source ${index}] ${m.name} | ${m.mode || 'unknown mode'} | ${m.environment || 'unknown env'} | by ${m.mapper || 'unknown'} | ${stars} | UID ${uid || 'unknown'} | ${m.uploaded || ''}`;
      });
      blocks.push(`### Matching Maps${filterLabel ? ` (filtered: ${filterLabel}, ${pool.length} candidates)` : ''}\n` + lines.join('\n'));
    }
  }

  if (scope !== 'maps') {
    const ranked = [];
    for (const doc of docs) {
      for (const section of doc.sections) {
        const s = score(`${doc.title} ${section.heading}`, tokens) * 4 + score(section.text, tokens);
        if (s > 0 || scope === 'docs') ranked.push({ doc, section, s });
      }
    }
    ranked.sort((a, b) => b.s - a.s);
    const picked = ranked.slice(0, 6);
    if (picked.length) {
      const lines = picked.map(({ doc, section }) => {
        const href = section.id === 'doc-top' ? `${SITE_BASE}/docs/${doc.slug}/` : `${SITE_BASE}/docs/${doc.slug}/#${section.id}`;
        const index = sources.length + 1;
        sources.push({ index, kind: 'doc', title: `${doc.title} — ${section.heading}`, href });
        return `[Source ${index}] ${section.heading}:\n${section.text.slice(0, 1600)}`;
      });
      blocks.push('### Matching Wiki Documentation\n' + lines.join('\n\n'));
    }
  }

  const instruction = [
    'You are the Trackmania Galaxy Wiki & Maps AI Assistant.',
    'Answer concisely and accurately in the same language as the user (Polish in, Polish out; English in, English out).',
    'Base every fact strictly on the catalog and wiki excerpts below. Never invent ratings, vote counts, UIDs, mappers or records.',
    'When a fact comes from a [Source N] entry, cite it inline as [N].',
    'Format with short paragraphs, bullet lists and inline code for UIDs.',
    '',
    '### Catalog Overview',
    summary,
    '',
    ...blocks,
  ].join('\n');

  return { instruction, sources, tokens, mapCount: maps.length, docCount: docs.length };
}

// ── http ───────────────────────────────────────────────────────────────────
function cors(req) {
  const origin = req.headers.origin;
  const allow = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'http://localhost:4321';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function sendJson(req, res, code, body) {
  res.writeHead(code, { ...cors(req), 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100_000) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function streamChat(req, res) {
  const key = (process.env.GEMINI_API_KEY || '').trim();
  if (!key || key === 'MY_GEMINI_API_KEY') {
    sendJson(req, res, 503, { error: 'GEMINI_API_KEY is not configured. Put it in .env.local and restart npm run chat.' });
    return;
  }

  const body = JSON.parse(await readBody(req));
  const incoming = Array.isArray(body.messages) ? body.messages.slice(-20) : [];
  const messages = [];
  for (const raw of incoming) {
    if (!raw || typeof raw !== 'object') continue;
    const role = raw.role === 'assistant' ? 'model' : raw.role === 'user' ? 'user' : null;
    const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, 2000) : '';
    if (role && text) messages.push({ role, text });
  }
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') {
    sendJson(req, res, 400, { error: 'The latest message must be a non-empty user question.' });
    return;
  }
  const scope = body.scope === 'maps' || body.scope === 'docs' ? body.scope : 'all';
  const ctx = buildContext(last.text, scope);

  const upstream = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:streamGenerateContent?alt=sse`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: ctx.instruction }] },
        contents: messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
      }),
    }
  );

  res.writeHead(upstream.ok ? 200 : 502, {
    ...cors(req),
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });

  if (!upstream.ok) {
    const detail = await upstream.text();
    res.write(`data: ${JSON.stringify({ type: 'error', error: `Gemini HTTP ${upstream.status}: ${detail.slice(0, 300)}` })}\n\n`);
    res.end();
    return;
  }

  res.write(`data: ${JSON.stringify({ type: 'sources', sources: ctx.sources })}\n\n`);

  const decoder = new TextDecoder();
  let buffer = '';
  let textSeen = false;
  for await (const chunk of upstream.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = buffer.indexOf('\n\n')) !== -1) {
      const event = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      for (const line of event.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        try {
          const json = JSON.parse(data);
          const text = (json.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
          if (text) {
            textSeen = true;
            res.write(`data: ${JSON.stringify({ type: 'delta', text })}\n\n`);
          }
        } catch { /* keep-alive or partial frame */ }
      }
    }
  }
  if (!textSeen) {
    res.write(`data: ${JSON.stringify({ type: 'error', error: 'Gemini returned no text for this request.' })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors(req)); res.end(); return; }
    if (url.pathname === '/api/health' && req.method === 'GET') {
      sendJson(req, res, 200, {
        ok: true,
        maps: maps.length,
        docs: docs.length,
        model: MODEL,
        key: Boolean((process.env.GEMINI_API_KEY || '').trim() && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'),
      });
      return;
    }
    if (url.pathname === '/api/context' && req.method === 'GET') {
      const ctx = buildContext(url.searchParams.get('q') || '', url.searchParams.get('scope') || 'all');
      sendJson(req, res, 200, {
        chars: ctx.instruction.length,
        sources: ctx.sources,
        tokens: ctx.tokens,
        maps: ctx.mapCount,
        docs: ctx.docCount,
      });
      return;
    }
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      await streamChat(req, res);
      return;
    }
    sendJson(req, res, 404, { error: 'Not found' });
  } catch (err) {
    if (!res.headersSent) sendJson(req, res, 500, { error: String(err && err.message || err) });
    else res.end();
  }
});

loadEnv();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Galaxy chat on http://127.0.0.1:${PORT} (model ${MODEL})`);
  console.log(`  key: ${process.env.GEMINI_API_KEY ? 'configured' : 'MISSING - put GEMINI_API_KEY in .env.local'}`);
});
