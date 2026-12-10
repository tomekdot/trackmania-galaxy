# AGENTS.md — Trackmania Galaxy

This file is the shared source of truth for every agent working in this repo.
Read it before editing. Update it whenever a convention below changes — that is
how agents stay in sync across sessions. Do not delete this file.

## Project

Community wiki for the TrackMania² Galaxy title pack: every Pursuit & Goal Hunt
map from the official Feedback episode, with thumbnails, ratings, search, filters,
per-map galleries, records, history and memories, plus documentation. Static site,
no server, no database.

- Astro 7 + Starlight, GitHub Pages at tomekdot.github.io/trackmania-galaxy/
- Node.js 22+
- Push to `main` runs `.github/workflows/deploy.yml` (withastro/action) — no manual deploy.

## Commands

```
npm install
npm run dev       # http://localhost:4321/trackmania-galaxy/
npm run build     # static output in dist/
npm run preview
npm test          # checks videoEmbed() URL recognition
npm run sync:maps # import new maps from tomekdot/pursuit-maps
```

Run `npm test` and `npm run build` before committing; both must pass.

## Map data — weekly sync from pursuit-maps

`src/data/maps.json` is the site's map list. It is topped up from
[tomekdot/pursuit-maps](https://github.com/tomekdot/pursuit-maps), a public
dataset that follows the official ManiaPlanet Feedback episode and refreshes
daily. `.github/workflows/sync-maps.yml` runs the sync every Monday at 06:00 UTC
(and on demand) and dispatches `deploy.yml` afterwards, because a push made with
`GITHUB_TOKEN` does not start other workflows.

`scripts/sync-pursuit-maps.mjs`:

- reads `data/feedback_full_json` (the live pipeline cache; `feedback_full.json`
  is an older copy used only as a fallback), which carries uid, hash, name and
  ratings
- skips every uid already present in `data/maps.json` (the raw cache) and every
  row whose name matches a map already on the site, because the sheet sometimes
  keeps two rows for one map after a re-upload
- enriches new maps through the ManiaExchange API (author, environment,
  map type, upload date, MX id)
- writes the entry to `src/data/maps.json` in alphabetical position, adds the
  cache row to `data/maps.json`, and renders a 512×512 WebP thumbnail into
  `public/thumbs/<slug>.webp` with sharp
- never touches `screenshots`, `records`, `events` or `memories`, so community
  submissions survive a sync; `--ratings` refreshes only the vote numbers

Flags: `--dry-run`, `--limit N`, `--ratings`, `--dataset FILE|URL`.
Commits made by the workflow are SSH-signed with the `SYNC_SIGNING_KEY` secret.
A map listed on Feedback before ManiaExchange indexes it is skipped and picked
up on the next run.

## Issue forms → pull requests

`.github/workflows/map-issue.yml` turns a `map-record` or `map-history` issue
into a pull request; nothing is auto-merged.

- `scripts/issue-to-map.mjs` parses the form body (`### <label>` sections),
  matches the map by exact normalized name (or slug; a unique partial name is
  accepted), validates every URL as http(s) and writes the entries into
  `src/data/maps.json` without deleting anything or adding duplicates.
- Exit codes: `0` change ready, `3` nothing new, `1` the issue needs fixing.
  On `1` the bot comments what to fix and adds `needs-info`.
- The workflow runs `npm test` and `npm run build` BEFORE pushing the branch,
  then opens or updates `map-issue-<issue number>` and comments on the issue.
  The comment is updated in place (marker `<!-- map-issue-bot -->`), not stacked.
- Merging the PR closes the issue and deploys the site.

## Layout

- `src/pages/index.astro` — map gallery (filters, thumbnails)
- `src/pages/maps/[slug].astro` — per-map page; imports `videoEmbed` from the lib
- `src/components/Layout.astro` — SEO head, theme
- `src/data/maps.json` — data consumed by the gallery (source cache: `data/maps.json`)
- `src/content/docs/docs/*.md` — Starlight wiki pages
- `src/lib/video-embed.js` — video URL → inline embed logic
- `scripts/check-video-embed.mjs` — URL recognition checks (`npm test`)
- `scripts/sync-pursuit-maps.mjs` — weekly map import (`npm run sync:maps`)
- `public/thumbs/` — 512×512 WebP thumbnails, one per slug
- `.github/ISSUE_TEMPLATE/map-record.yml`, `map-history.yml` — community submission forms
- `src/styles/`, `public/`, `assets/`
- `scripts/chat-server.mjs` + `src/scripts/chat.js` + `src/styles/chat.css` — local AI chat (see below)

## AI chat (bring your own key)

The gallery has an "Ask about Galaxy" chat. Its code (`src/scripts/chat.js`,
`src/styles/chat.css`) is loaded on first click, so pages pay nothing up front.
It answers from `src/data/maps.json` and the wiki text served by `/docs.json`,
with the prompt built by `src/lib/chat-context.js` (shared with the chat server).

Visitors use their own Gemini API key: it is kept in that browser's
localStorage and sent directly to Google, never to this site. `npm run chat`
starts `scripts/chat-server.mjs` on http://127.0.0.1:8787 with no dependencies;
when it runs with `GEMINI_API_KEY` in `.env.local`, localhost uses it instead so
no key has to be pasted into the browser. Never put a key in client code or in
the repo. Override the model with `GEMINI_MODEL`.

## Video embeds — links only, never uploads

Videos are always LINKED. Do not upload video files to the repo. Replays may be
attached as `.replay.gbx`; screenshots go in the images folder or stay as URLs.

`videoEmbed()` in `src/lib/video-embed.js` returns `{ kind: 'iframe' | 'video', src, label }`
or `null` (then the URL stays a plain link). Recognized sources:

- YouTube (watch/shorts/embed/live/youtu.be), Medal.tv, Twitch clips/VODs, Streamable
- Discord: `cdn.discordapp.com`, `media.discordapp.net`, `ephemeral-attachments`
- File hosts: Google Drive, Dropbox (rewritten to `?raw=1`), MEGA
- Any direct `.mp4`/`.webm`/`.mov`/`.m4v`/`.ogv` URL

When adding a host: add a matcher to that module AND a case to
`scripts/check-video-embed.mjs`. Require `^https?://` — never emit `javascript:`.

## Git identity — never override

- Name: `tomekdot`
- Email: `73403480+tomekdot@users.noreply.github.com` (the id-noreply form)
- Config is global; do not set per-repo `user.name`/`user.email`.
- Workers and agents must never change this identity.

### Commit style

Lowercase Conventional Commits — `type(scope): description` with a lowercase type
and a lowercase first word of the description, English, e.g.
`fix(video): repair Medal.tv clip detection`.
Types: `feat | fix | docs | style | refactor | perf | test | build | ci | chore | revert | demo`.
Always add a scope when one applies (`feat(docs):`, `fix(maps):`, `feat(sync):`): it is
how everyone reading the log sees what exactly is being changed right now. Scopes
used here: `maps`, `docs`, `wiki`, `sync`, `issues`, `header`, `theme`, `thumbs`, `search`.
A global `commit.template` (C:/Users/tomekdot/.gitmessage) holds the reminder.

### Verification

Every commit MUST be signed with the GitHub-registered key so it shows Verified:

- global `commit.gpgsign=true`, `gpg.format=ssh`
- signing key: C:/Users/tomekdot/.ssh/id_ed25519_goalmas_signing.pub
- key is registered on GitHub as a signing key ("goalmas-dev signing")
- verify locally with `git log -1 --format="%G? | %GS | %s"` — `%G?` must be `G`
- DO NOT set a repo-local `user.signingkey`: a Hermes scratch key was once set
  here and produced `%G? = U` with unverified commits. Use the global key.

History rewrites (`rebase`, `filter-branch`, `commit-tree`) silently DROP
signatures (`%G? = N`). A scripted rewrite that runs `git commit --amend` per
commit (with `commit.gpgsign=true`) re-signs them — verify with `%G?` afterwards.
Use `--allow-empty` when amending empty commits, or rebase silently drops them.
Never force-push a shared branch without explicit user consent.

After any root-to-tip rewrite, re-point the `jekyll-final` tag to the new hash of
the Jekyll-era tip; tags never move automatically and a stale tag breaks links.

### Branch hygiene

- One clean commit per PR. Iterate on a personal fork branch with
  `git commit --amend` + `git push --force`, not a stack of commits.
- If a maintainer leaves feedback the user chooses not to act on, leave the PR
  open and post a polite handoff comment — do not keep editing.
- Do NOT commit `memory/` or `.memory/` — they are tooling artifacts, not project files.
- Stage only the files you intentionally changed. Other agents may commit
  concurrently; check `git status` and `git log` before and after your work.

## Working with the user

- Chat in Polish, but never CJK characters in Polish output.
- Decode typo-heavy Polish intent instead of asking for clarification.
- Prefer direct action; ask only when the choice is destructive or genuinely ambiguous.
- No `**` bold around file paths — the desktop passes them through literally.
- Public bug reports: anonymize names/links unless told otherwise; English-only
  text in issues/PRs of public repos (Polish stays in the chat).
