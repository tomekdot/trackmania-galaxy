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
import { buildContext, parseDoc } from '../src/lib/chat-context.js';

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
for (const m of maps) m.uid = uidBySlug.get(m.slug) || '';

const docsDir = path.join(ROOT, 'src/content/docs/docs');
const docs = readdirSync(docsDir)
  .filter((f) => f.endsWith('.md'))
  .sort()
  .map((file) => parseDoc(file.replace(/\.md$/, ''), readFileSync(path.join(docsDir, file), 'utf8')));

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
  const ctx = buildContext({ query: last.text, scope, maps, docs, siteBase: SITE_BASE });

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
      const ctx = buildContext({ query: url.searchParams.get('q') || '', scope: url.searchParams.get('scope') || 'all', maps, docs, siteBase: SITE_BASE });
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
