import type { APIRoute } from 'astro';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseDoc } from '../lib/chat-context.js';

// Wiki text for the browser-side chat (visitors bring their own Gemini key).
// Same parser as the local chat server, so both see identical sections.
export const prerender = true;

export const GET: APIRoute = () => {
  const dir = path.join(process.cwd(), 'src/content/docs/docs');
  const docs = readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((file) => parseDoc(file.replace(/\.md$/, ''), readFileSync(path.join(dir, file), 'utf8')));
  return new Response(JSON.stringify({ count: docs.length, docs }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
};
