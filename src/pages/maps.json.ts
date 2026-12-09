import type { APIRoute } from 'astro';
import maps from '../data/maps.json';
import cache from '../../data/maps.json';

// Machine-readable catalog for the in-game Openplanet plugin (and any other
// client). Same data as the gallery, minus the presentation fields.
export const prerender = true;

const uidBySlug = new Map(cache.map((c) => [c.slug, c.uid]));

export const GET: APIRoute = () => {
  const slim = maps.map((m) => ({
    slug: m.slug,
    name: m.name,
    mapper: m.mapper || '',
    mode: m.mode || '',
    environment: m.environment || '',
    stars: m.stars_avg ?? null,
    votes: m.stars_total ?? 0,
    uid: uidBySlug.get(m.slug) || '',
    uploaded: m.uploaded || '',
  }));
  const updated = slim.map((m) => m.uploaded).filter(Boolean).sort().pop() || '';
  const payload = {
    name: 'Trackmania Galaxy',
    url: 'https://tomekdot.github.io/trackmania-galaxy/',
    updated,
    count: slim.length,
    maps: slim,
  };
  return new Response(JSON.stringify(payload), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
};
