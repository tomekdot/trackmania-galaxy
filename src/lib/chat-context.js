// Shared retrieval + prompt builder for the Trackmania Galaxy chat.
// Used by scripts/chat-server.mjs (local server) and src/scripts/chat.js
// (browser, when a visitor brings their own Gemini key).

const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'you', 'jak', 'jest', 'sie', 'nie',
  'co', 'na', 'do', 'z', 'i', 'w', 'o', 'to', 'czy', 'mi', 'moj', 'moja', 'map', 'mapy', 'mapa',
]);

export function normalize(text) {
  return String(text).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

export function tokenize(query) {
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

export function slugify(text) {
  return String(text)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// One markdown file -> { slug, title, sections: [{ id, heading, text }] }
export function parseDoc(slug, raw) {
  const body = String(raw).replace(/^---[\s\S]*?---/, '');
  const title = (body.match(/^#\s+(.+)$/m) || [])[1] || slug;
  const sections = [];
  let current = { id: 'doc-top', heading: title, text: '' };
  for (const line of body.split(/\r?\n/)) {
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
}

// Maps normally carry stars_avg/stars_total; the gallery JSON uses stars/votes.
function starsOf(m) {
  return m.stars_avg != null ? m.stars_avg : m.stars;
}
function votesOf(m) {
  return m.stars_total != null ? m.stars_total : m.votes;
}

export function buildContext({ query, scope = 'all', maps, docs, siteBase = '' }) {
  const tokens = tokenize(query);
  const sources = [];
  const blocks = [];

  const envCounts = {};
  const modeCounts = {};
  for (const m of maps) {
    if (m.environment) envCounts[m.environment] = (envCounts[m.environment] || 0) + 1;
    if (m.mode) modeCounts[m.mode] = (modeCounts[m.mode] || 0) + 1;
  }

  const summary = [
    `Total maps: ${maps.length}`,
    `Modes: ${Object.entries(modeCounts).map(([k, v]) => `${k}: ${v}`).join(', ')}`,
    `Environments: ${Object.entries(envCounts).map(([k, v]) => `${k}: ${v}`).join(', ')}`,
    `Wiki pages: ${docs.map((d) => d.title).join(', ')}`,
  ].join('\n');

  if (scope !== 'docs') {
    /* A query naming a mode or environment filters the pool first, so
       "stadium maps" means the Stadium maps, not maps with Stadium in the name. */
    const envHits = Object.keys(envCounts).filter((e) => tokens.includes(normalize(e)));
    const modeHits = Object.keys(modeCounts).filter((m) => normalize(m).split(/\s+/).every((t) => tokens.includes(t)));
    let pool = maps;
    if (envHits.length) pool = pool.filter((m) => envHits.includes(m.environment));
    if (modeHits.length) pool = pool.filter((m) => modeHits.includes(m.mode));

    const ranked = pool
      .map((m) => {
        const hay = `${m.name} ${m.mapper || ''} ${m.mode || ''} ${m.environment || ''} ${m.uid || ''}`;
        return { m, s: score(hay, tokens) };
      })
      .sort((a, b) => b.s - a.s || (starsOf(b.m) || 0) - (starsOf(a.m) || 0));
    const picked = tokens.length ? ranked.filter((r) => r.s > 0).slice(0, 8) : ranked.slice(0, 5);

    if (picked.length) {
      const filterLabel = [...envHits, ...modeHits].join(' · ');
      const lines = picked.map(({ m }) => {
        const index = sources.length + 1;
        sources.push({ index, kind: 'map', title: m.name, href: `${siteBase}/maps/${m.slug}/` });
        const st = starsOf(m);
        const stars = st != null ? `★${Number(st).toFixed(1)} (${votesOf(m) || 0} votes)` : 'no rating';
        return `[Source ${index}] ${m.name} | ${m.mode || 'unknown mode'} | ${m.environment || 'unknown env'} | by ${m.mapper || 'unknown'} | ${stars} | UID ${m.uid || 'unknown'} | ${m.uploaded || ''}`;
      });
      blocks.push(`### Matching Maps${filterLabel ? ` (filtered: ${filterLabel}, ${pool.length} candidates)` : ''}\n` + lines.join('\n'));
    }
  }

  if (scope !== 'maps' && docs.length) {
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
        const href = section.id === 'doc-top'
          ? `${siteBase}/docs/${doc.slug}/`
          : `${siteBase}/docs/${doc.slug}/#${section.id}`;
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

  return { instruction, sources, tokens };
}
