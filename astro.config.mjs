import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { readFileSync } from 'node:fs';

// The same time-of-day theme script as the map gallery, injected into the docs
// <head> so wiki pages follow the choice made on the gallery (same origin, same
// "theme-mode" key). Read as text — it must run before paint.
const themeScript = readFileSync(new URL('./src/scripts/theme.js', import.meta.url), 'utf8');

// GitHub Pages project site: https://tomekdot.github.io/trackmania-galaxy/
// Hybrid: custom galaxy map gallery (src/pages) + Starlight docs (/docs/).
export default defineConfig({
  site: 'https://tomekdot.github.io',
  base: '/trackmania-galaxy',
  output: 'static',
  devToolbar: { enabled: false },
  integrations: [
    starlight({
      title: 'Trackmania Galaxy',
      customCss: ['./src/styles/tokens.css', './src/styles/starlight.css'],
      components: {
        Header: './src/components/starlight/Header.astro',
        Sidebar: './src/components/starlight/Sidebar.astro',
        TwoColumnContent: './src/components/starlight/TwoColumnContent.astro',
      },
      head: [{ tag: 'script', content: themeScript }],
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/tomekdot/trackmania-galaxy' },
      ],
      sidebar: [
        { label: 'Wiki', items: [{ autogenerate: { directory: 'docs' } }] },
      ],
    }),
  ],
});
