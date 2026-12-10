// Local AI chat widget for the gallery. It talks to scripts/chat-server.mjs,
// which is the only place an API key ever lives. Shown on localhost only:
// the published GitHub Pages build is static and has no chat backend.

import '../styles/chat.css';

const API = 'http://localhost:8787';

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
    if (list) { out.push('<' + list.tag + '>' + list.items.map((i) => '<li>' + inline(i) + '</li>').join('') + '</' + list.tag + '>'); list = null; }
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

export function initChat() {
  const root = document.getElementById('chat');
  const launcher = document.getElementById('chat-launcher');
  if (!root || !launcher) return;
  // No backend on the published static site: keep the widget local-only.
  if (!/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return;

  const log = document.getElementById('chat-log');
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');
  const sendBtn = document.getElementById('chat-send');
  const closeBtn = document.getElementById('chat-close');
  const scopeBtns = Array.from(root.querySelectorAll('.chat-scope'));

  const messages = [];
  let scope = 'all';
  let busy = false;
  let abort = null;

  launcher.hidden = false;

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
    let sources = [];
    abort = new AbortController();

    try {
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

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let frame = '';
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
            try { frame = JSON.parse(data); } catch { continue; }
            if (frame.type === 'sources') {
              sources = frame.sources || [];
              const block = sourcesBlock(sources);
              if (block) reply.wrap.appendChild(block);
            } else if (frame.type === 'delta') {
              answer += frame.text;
              reply.body.innerHTML = renderMarkdown(answer);
            } else if (frame.type === 'error') {
              throw new Error(frame.error);
            }
            scrollLog();
          }
        }
      }
      if (!answer) throw new Error('Empty answer');
      messages.push({ role: 'assistant', text: answer });
    } catch (err) {
      if (err.name === 'AbortError') {
        reply.wrap.remove();
      } else {
        reply.body.innerHTML = '<p class="chat-error">' + esc(String(err.message || err)) + '</p>';
      }
    } finally {
      busy = false;
      sendBtn.disabled = false;
      abort = null;
      input.focus();
    }
  }

  function open() {
    root.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    input.focus();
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
}
