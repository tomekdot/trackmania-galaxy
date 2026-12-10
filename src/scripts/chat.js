// AI chat widget for the gallery.
//
// Two backends, same UI:
//  - a local chat server (npm run chat) when it is running with a key, so the
//    maintainer never puts a key in the browser;
//  - otherwise "bring your own key": the visitor's Gemini key is kept in this
//    browser's localStorage and sent directly to Google, never to this site.
// The context is built from the same map data and wiki text the site renders.

import '../styles/chat.css';
import { buildContext } from '../lib/chat-context.js';

const API = 'http://localhost:8787';
const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const KEY_NAME = 'galaxy-gemini-key';
const BASE = document.documentElement.dataset.base || '';

function esc(text) {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function inline(text) {
  return esc(text)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[(\d+)\]/g, '<sup class="chat-cite">[$1]</sup>')
    .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, href) =>
      /^(https?:\/\/|\/)/.test(href) ? `<a href="${href}" rel="noopener">${label}</a>` : m
    );
}

/* Tiny markdown subset: paragraphs, lists, code fences and the inline rules. */
function renderMarkdown(src) {
  const lines = String(src || '').split(/\r?\n/);
  const out = [];
  let para = [];
  let list = null;
  let fence = null;
  let code = [];

  const flushPara = () => {
    if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; }
  };
  const flushList = () => {
    if (list) {
      out.push('<' + list.tag + '>' + list.items.map((i) => '<li>' + inline(i) + '</li>').join('') + '</' + list.tag + '>');
      list = null;
    }
  };

  for (const line of lines) {
    if (fence !== null) {
      if (/^```/.test(line)) { out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>'); fence = null; code = []; }
      else code.push(line);
      continue;
    }
    if (/^```/.test(line)) { flushPara(); flushList(); fence = line.slice(3); continue; }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    const num = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (bullet) { flushPara(); if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; } list.items.push(bullet[1]); continue; }
    if (num) { flushPara(); if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; } list.items.push(num[1]); continue; }
    flushList();
    if (/^#{1,4}\s/.test(line)) { flushPara(); out.push('<p class="chat-h">' + inline(line.replace(/^#+\s/, '')) + '</p>'); continue; }
    para.push(line);
  }
  if (fence !== null) out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>');
  flushPara();
  flushList();
  return out.join('');
}

function readKey() {
  try { return localStorage.getItem(KEY_NAME) || ''; } catch { return ''; }
}
function writeKey(value) {
  try { value ? localStorage.setItem(KEY_NAME, value) : localStorage.removeItem(KEY_NAME); } catch { /* private mode */ }
}

export function initChat(openNow = false) {
  const root = document.getElementById('chat');
  const launcher = document.getElementById('chat-launcher');
  if (!root || !launcher) return;
  if (root.dataset.ready === '1') {
    if (openNow) launcher.click();
    return;
  }
  root.dataset.ready = '1';

  const log = document.getElementById('chat-log');
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');
  const sendBtn = document.getElementById('chat-send');
  const closeBtn = document.getElementById('chat-close');
  const keyBtn = document.getElementById('chat-key-btn');
  const keybar = document.getElementById('chat-keybar');
  const keyInput = document.getElementById('chat-key');
  const keySave = document.getElementById('chat-key-save');
  const keyForget = document.getElementById('chat-key-forget');
  const scopeBtns = Array.from(root.querySelectorAll('.chat-scope'));

  const messages = [];
  let scope = 'all';
  let busy = false;
  let abort = null;
  let serverMode = null;
  let docsPromise = null;

  /* Map data ships inline with the gallery; the wiki text is fetched once. */
  const mapDataEl = document.getElementById('map-data');
  const maps = mapDataEl ? JSON.parse(mapDataEl.textContent) : [];

  function loadDocs() {
    if (!docsPromise) {
      docsPromise = fetch(BASE + '/docs.json')
        .then((r) => (r.ok ? r.json() : { docs: [] }))
        .then((j) => j.docs || [])
        .catch(() => []);
    }
    return docsPromise;
  }

  async function checkServer() {
    if (serverMode !== null) return serverMode;
    serverMode = false;
    if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
      try {
        const res = await fetch(API + '/api/health', { signal: AbortSignal.timeout(900) });
        const health = await res.json();
        serverMode = Boolean(health && health.ok && health.key);
      } catch { /* no local server */ }
    }
    return serverMode;
  }

  function scrollLog() { log.scrollTop = log.scrollHeight; }

  function bubble(role, text) {
    const wrap = document.createElement('div');
    wrap.className = 'chat-msg chat-' + role;
    const body = document.createElement('div');
    body.className = 'chat-text';
    body.innerHTML = role === 'assistant' ? renderMarkdown(text) : '<p>' + esc(text).replace(/\n/g, '<br>') + '</p>';
    wrap.appendChild(body);
    log.appendChild(wrap);
    scrollLog();
    return { wrap, body };
  }

  function sourcesBlock(sources) {
    if (!sources || !sources.length) return null;
    const box = document.createElement('div');
    box.className = 'chat-sources';
    const label = document.createElement('span');
    label.className = 'chat-sources-label';
    label.textContent = 'Sources';
    box.appendChild(label);
    for (const s of sources) {
      const a = document.createElement('a');
      a.className = 'chat-source';
      a.href = s.href;
      a.textContent = '[' + s.index + '] ' + s.title;
      box.appendChild(a);
    }
    return box;
  }

  async function readSSE(res, onFrame) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) !== -1) {
        const event = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        for (const line of event.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          try { onFrame(JSON.parse(data)); } catch { /* partial frame */ }
        }
      }
    }
  }

  function geminiFrame(json) {
    const text = (json.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    return text ? { type: 'delta', text } : null;
  }

  async function ask(text) {
    if (busy) return;
    busy = true;
    sendBtn.disabled = true;
    input.value = '';
    messages.push({ role: 'user', text });
    bubble('user', text);

    const reply = bubble('assistant', '');
    reply.body.innerHTML = '<p class="chat-typing">Thinking…</p>';
    let answer = '';
    abort = new AbortController();

    const onFrame = (frame) => {
      if (frame.type === 'sources') {
        const block = sourcesBlock(frame.sources);
        if (block) reply.wrap.appendChild(block);
      } else if (frame.type === 'delta') {
        answer += frame.text;
        reply.body.innerHTML = renderMarkdown(answer);
      } else if (frame.type === 'error') {
        throw new Error(frame.error);
      }
      scrollLog();
    };

    try {
      if (await checkServer()) {
        const res = await fetch(API + '/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages, scope }),
          signal: abort.signal,
        });
        if (!res.ok) {
          let detail = 'Chat server error ' + res.status;
          try { detail = (await res.json()).error || detail; } catch { /* not json */ }
          throw new Error(detail);
        }
        await readSSE(res, onFrame);
      } else {
        const key = readKey();
        if (!key) {
          reply.wrap.remove();
          showKeybar();
          throw new Error('Add your Gemini API key to ask a question.');
        }
        const docs = scope === 'maps' ? [] : await loadDocs();
        const ctx = buildContext({ query: text, scope, maps, docs, siteBase: BASE });
        onFrame({ type: 'sources', sources: ctx.sources });

        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
            signal: abort.signal,
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: ctx.instruction }] },
              contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] })),
            }),
          }
        );
        if (!res.ok) {
          let detail = 'Gemini error ' + res.status;
          try {
            const j = await res.json();
            detail = j.error?.message || detail;
          } catch { /* not json */ }
          if (res.status === 400 || res.status === 403) detail += ' (check the API key)';
          throw new Error(detail);
        }
        await readSSE(res, (frame) => {
          const mapped = geminiFrame(frame);
          if (mapped) onFrame(mapped);
        });
      }
      if (!answer) throw new Error('The model returned no text.');
      messages.push({ role: 'assistant', text: answer });
    } catch (err) {
      if (err.name === 'AbortError') {
        reply.wrap.remove();
      } else {
        reply.body.innerHTML = '<p class="chat-error">' + esc(String(err.message || err)) + '</p>';
        if (/key/i.test(String(err.message))) showKeybar();
      }
    } finally {
      busy = false;
      sendBtn.disabled = false;
      abort = null;
      input.focus();
    }
  }

  function showKeybar() {
    keybar.hidden = false;
    keyBtn.setAttribute('aria-expanded', 'true');
    keyInput.value = readKey();
    keyInput.focus();
  }
  function hideKeybar() {
    keybar.hidden = true;
    keyBtn.setAttribute('aria-expanded', 'false');
  }

  function open() {
    root.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    input.focus();
    checkServer().then((hasServer) => {
      if (!hasServer && !readKey() && keybar.hidden) showKeybar();
    });
  }
  function close() {
    if (abort) abort.abort();
    root.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    launcher.focus();
  }

  launcher.addEventListener('click', () => (root.hidden ? open() : close()));
  closeBtn.addEventListener('click', close);
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });

  keyBtn.addEventListener('click', () => (keybar.hidden ? showKeybar() : hideKeybar()));
  keySave.addEventListener('click', () => {
    const value = keyInput.value.trim();
    if (!value) return;
    writeKey(value);
    hideKeybar();
    input.focus();
  });
  keyForget.addEventListener('click', () => {
    writeKey('');
    keyInput.value = '';
    showKeybar();
  });

  scopeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      scope = btn.dataset.scope;
      scopeBtns.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      input.focus();
    });
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (text) ask(text);
  });

  if (openNow) open();
}
