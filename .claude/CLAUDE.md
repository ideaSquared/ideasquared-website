# CLAUDE.md

ideasquared-website is the public ideaSquared studio site: plain HTML, CSS and a little JavaScript, served as-is by
a Cloudflare Worker with static assets (`wrangler.jsonc`) and deployed through shipper (`ship.yaml`). Read
`README.md` first.

## Commands

- Type-check: none; the repo has no TypeScript.
- Test: `pnpm test` (Node's test runner over `test/`).
- Before you call a change done: `pnpm format:check && pnpm lint && pnpm check:html && pnpm test`, and
  `pnpm check:deploy` when `wrangler.jsonc`, `.assetsignore` or `_headers` change.
- Look at it: `pnpm exec wrangler dev --env staging` (serves the site with the real `_headers`).

## Working here

- The repo root is the published folder; files that are not part of the site go in `.assetsignore`.
- Do not reformat or "tidy" the published HTML, CSS or JS; Prettier ignores them on purpose.
- `_headers` carries the CSP. The pages load own files only (no inline scripts, self-hosted fonts). A new external origin or an inline
  `<script>` needs a matching CSP change;
  `pnpm test` says what is missing. Never add `'unsafe-inline'` to `script-src`.
- The site targets WCAG 2.2 AA.
- Lighthouse accessibility is an error below 0.95. Keep heading levels in order: an h4 look under an h2 is an `h3` with
  class `h4-look`; the footer headings are `h2.footer-heading`.
- A new page needs a canonical link and a `sitemap.xml` entry (`pnpm test` checks both).
- Blog posts are edited in `blog-src/`, never in `blog/` directly; run `pnpm blog:build` afterwards. A post goes live
  only on its `schedule.json` date, and only after the posts it links to (README, Blog).
- Only fingerprinted files may get `Cache-Control: immutable`. Nothing is fingerprinted today.
- No secrets, `vars` or API keys anywhere in the published files or `wrangler.jsonc`.
- Never run `wrangler deploy` yourself and do not create Cloudflare resources; deploys go through shipper.
- Deploy flow: a same-repo PR gets a preview version of the production Worker (alias `pr-<number>`, one sticky PR
  comment, no traffic): `preview.yml` packs the files and must never get secrets; `preview-upload.yml` uploads them
  from `main`. A merge to `main` deploys staging then production in one `ci.yml` run, with no manual step and no
  reviewer; production's gate is the merge plus a healthy staging deploy. Keep
  `preview_urls: true` in `wrangler.jsonc`: it must survive `workers_dev: false`.
- Hostnames: production is the custom domains `ideasquared.co.uk` and `www.ideasquared.co.uk` (same content, no
  redirect), staging is `staging.ideasquared.co.uk`; `workers_dev` is `false`. A new hostname needs a `routes`
  entry, a `ship.yaml` smoke check and an update to the test that asserts them.
- Conventional commits, one change per PR, tests with behaviour changes.

## Logging

- This site has no server code. If a Worker script is ever added, it logs through `@ideasquared/log` only, never
  `console.*`, and CI must fail on console calls.
- No personal data or secrets in logs. Log ids, not people.
- Load the `logging` skill (`.claude/skills/logging/SKILL.md`) before adding or changing any log line. It is a
  byte-identical copy of the canonical one in `agent-idea`; change it there first.

## Standards exceptions

None.
