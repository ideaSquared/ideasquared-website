import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const root = new URL('..', import.meta.url).pathname;
const read = (file) => readFileSync(join(root, file), 'utf8');

const walk = (dir) =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.') || ['node_modules', 'test', 'blog-src'].includes(entry.name))
      return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });

const files = walk('.');
const pages = files.filter((file) => file.endsWith('.html'));

// Comments out: only the rules count.
const headers = read('_headers').replace(/^\s*#.*$/gm, '');
const headerValue = (name) => headers.match(new RegExp(`^\\s+${name}:\\s*(.+)$`, 'm'))?.[1];
const csp = headerValue('Content-Security-Policy') ?? '';
const directive = (name) =>
  csp
    .split(';')
    .map((d) => d.trim().split(/\s+/))
    .find(([n]) => n === name)
    ?.slice(1) ?? [];

const wrangler = JSON.parse(
  read('wrangler.jsonc')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,(\s*[}\]])/g, '$1'),
);

describe('security headers (SITE-04)', () => {
  it('sets every required header for all paths', () => {
    assert.match(headers, /^\/\*$/m);
    assert.equal(headerValue('Strict-Transport-Security'), 'max-age=63072000; includeSubDomains');
    assert.equal(headerValue('X-Content-Type-Options'), 'nosniff');
    assert.equal(headerValue('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.equal(headerValue('Cross-Origin-Opener-Policy'), 'same-origin');
    const permissions = headerValue('Permissions-Policy') ?? '';
    ['camera=()', 'microphone=()', 'geolocation=()'].forEach((p) =>
      assert.ok(permissions.includes(p), p),
    );
  });

  it('has a CSP that blocks inline scripts and framing', () => {
    assert.ok(!directive('script-src').includes("'unsafe-inline'"));
    assert.deepEqual(directive('frame-ancestors'), ["'none'"]);
  });
});

describe('the CSP matches what the pages load', () => {
  it('allows every inline script by hash', () => {
    const allowed = directive('script-src');
    const inline = pages.flatMap((page) =>
      [...read(page).matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => ({
        page,
        hash: `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`,
      })),
    );
    inline.forEach(({ page, hash }) =>
      assert.ok(allowed.includes(hash), `${page}: ${hash} is not in script-src`),
    );
  });

  it('lists no inline script hash that no page uses', () => {
    const used = new Set(
      pages.flatMap((page) =>
        [...read(page).matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
          (m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`,
        ),
      ),
    );
    directive('script-src')
      .filter((source) => source.startsWith("'sha256-"))
      .forEach((hash) => assert.ok(used.has(hash), `${hash} is unused`));
  });

  it('allows every external origin in the directive for its resource type', () => {
    // CSP fallback chain: the first directive present wins, default-src is last.
    const allowedFor = (...names) =>
      directive(names.find((name) => directive(name).length) ?? 'default-src');
    const loads = files
      .filter((file) => /\.(html|css)$/.test(file))
      .flatMap((file) => {
        const text = read(file);
        const tags = [...text.matchAll(/<(script|img|link|iframe)\b([^>]*)>/g)].flatMap(
          ([, tag, attrs]) => {
            const url = attrs.match(/\s(?:src|href)="(https?:\/\/[^"]+)"/)?.[1];
            if (!url) return [];
            if (tag === 'script') return [{ url, names: ['script-src-elem', 'script-src'] }];
            if (tag === 'img') return [{ url, names: ['img-src'] }];
            if (tag === 'iframe') return [{ url, names: ['frame-src', 'child-src'] }];
            return /rel="stylesheet"/.test(attrs)
              ? [{ url, names: ['style-src-elem', 'style-src'] }]
              : [];
          },
        );
        const imports = [...text.matchAll(/@import\s+url\(["']?(https?:\/\/[^"')]+)/g)].map(
          (m) => ({
            url: m[1],
            names: ['style-src-elem', 'style-src'],
          }),
        );
        const fonts = [...text.matchAll(/@font-face\s*\{[^}]*url\(["']?(https?:\/\/[^"')]+)/g)].map(
          (m) => ({
            url: m[1],
            names: ['font-src'],
          }),
        );
        return [...tags, ...imports, ...fonts];
      });
    loads.forEach(({ url, names }) => {
      const origin = new URL(url).origin;
      assert.ok(
        allowedFor(...names).includes(origin),
        `${origin} is loaded as ${names.at(-1)} but not allowed there`,
      );
    });
  });

  it('self-hosts its fonts, so no page makes a third-party request for them', () => {
    const css = files
      .filter((file) => file.endsWith('.css'))
      .map(read)
      .join('\n');
    assert.doesNotMatch(css, /fonts\.(googleapis|gstatic)\.com/);
    const fontFiles = [...css.matchAll(/@font-face\s*\{[^}]*url\(["']?([^"')]+)/g)].map(
      (m) => m[1],
    );
    assert.ok(fontFiles.length > 0);
    fontFiles.forEach((url) => {
      assert.match(url, /^\/assets\/fonts\//, `${url} is not self-hosted`);
      assert.ok(existsSync(join(root, url)), `${url} is missing`);
    });
    assert.deepEqual(directive('font-src'), ["'self'"]);
  });

  it('stores nothing in the browser, as the privacy notice says', () => {
    const scripts = files
      .filter((file) => file.endsWith('.js'))
      .map(read)
      .join('\n');
    assert.doesNotMatch(scripts, /localStorage|sessionStorage|document\.cookie|indexedDB/);
  });
});

describe('caching (SITE-05)', () => {
  it('uses immutable only for fingerprinted paths', () => {
    const rules = headers.split(/^(?=\S)/m).filter((block) => /immutable/.test(block));
    rules.forEach((block) => {
      const pattern = block.split('\n')[0] ?? '';
      assert.match(pattern, /\.[0-9a-f]{6,}\./, `${pattern} is not a fingerprinted path`);
    });
  });
});

describe('Workers static assets config (SITE-12, SITE-14, SITE-16, SITE-18)', () => {
  it('is assets-only with a 404 page', () => {
    assert.equal(wrangler.main, undefined);
    assert.ok(wrangler.assets.directory);
    assert.equal(wrangler.assets.not_found_handling, '404-page');
    assert.ok(wrangler.assets.html_handling);
    assert.ok(existsSync(join(root, wrangler.assets.directory, '404.html')));
  });

  it('keeps preview URLs on for the production Worker, whatever workers_dev says', () => {
    assert.equal(wrangler.preview_urls, true);
    assert.equal(wrangler.env.staging.preview_urls, false);
  });

  it('serves production on the apex and www, and staging on its own subdomain, as custom domains', () => {
    const hosts = (routes) =>
      routes.map((route) =>
        route.custom_domain === true ? route.pattern : `not a custom domain: ${route.pattern}`,
      );
    assert.deepEqual(hosts(wrangler.routes), ['ideasquared.co.uk', 'www.ideasquared.co.uk']);
    assert.deepEqual(hosts(wrangler.env.staging.routes), ['staging.ideasquared.co.uk']);
  });

  it('turns workers.dev off for both Workers while previews stay on', () => {
    assert.equal(wrangler.workers_dev, false);
    assert.equal(wrangler.env.staging.workers_dev, false);
    assert.equal(wrangler.preview_urls, true);
  });

  it('checks every served hostname after a deploy (ship.yaml health and smoke)', () => {
    const ship = read('ship.yaml');
    assert.match(ship, /staging: \{ url: 'https:\/\/staging\.ideasquared\.co\.uk\/'/);
    assert.match(ship, /production: \{ url: 'https:\/\/ideasquared\.co\.uk\/'/);
    const smoke = ship.slice(ship.indexOf('\nsmoke:'));
    [
      'https://staging.ideasquared.co.uk/',
      'https://ideasquared.co.uk/',
      'https://www.ideasquared.co.uk/',
    ].forEach((url) => assert.ok(smoke.includes(`'${url}'`), `${url} is not smoke-checked`));
  });

  it('defines a staging environment with its own name', () => {
    assert.match(wrangler.env.staging.name, /-staging$/);
  });

  it('needs no secrets', () => {
    assert.equal(wrangler.vars, undefined);
    assert.equal(wrangler.secrets, undefined);
  });
});

describe('deploy and preview flow', () => {
  const ci = read('.github/workflows/ci.yml');
  const preview = read('.github/workflows/preview.yml');
  const upload = read('.github/workflows/preview-upload.yml');

  it('deploys production after staging, in the same run, through shipper', () => {
    assert.match(
      ci,
      /deploy-production:[\s\S]*?needs: deploy-staging[\s\S]*?environment: production/,
    );
    assert.match(read('ship.yaml'), /production:\s*\n\s*requires: \[staging\]/);
    assert.doesNotMatch(ci + preview + upload, /wrangler (pages )?deploy( |$)/m);
  });

  it('lets the shipper gate read workflow runs in every job that calls it', () => {
    const callers = readdirSync(join(root, '.github/workflows')).flatMap((file) =>
      read(`.github/workflows/${file}`)
        .split(/^(?= {2}[\w-]+:\s*$)/m)
        .filter((job) =>
          /^ {4}uses: ideaSquared\/shipper\/\.github\/workflows\/(deploy|gate)\.yml@/m.test(job),
        )
        .map((job) => ({ file, job })),
    );
    assert.equal(callers.length, 4);
    callers.forEach(({ file, job }) =>
      assert.match(job, /^ {4}permissions:\n(?: {6}.*\n)*? {6}actions: read\b/m, file),
    );
  });

  it('previews only same-repo PRs, with write access on the upload job alone', () => {
    assert.match(preview, /head\.repo\.full_name == github\.repository/);
    assert.match(preview, /github\.event\.pull_request\.user\.login != 'dependabot\[bot\]'/);
    assert.match(upload, /workflow_run\.head_repository\.full_name == github\.repository/);
    assert.match(upload, /workflow_run\.conclusion == 'success'/);
    assert.match(upload, /environment: preview/);
    assert.match(upload, /--preview-alias "pr-\$\{PR_NUMBER\}"/);
    [preview, upload].forEach((workflow) =>
      assert.match(workflow, /^permissions:\n {2}contents: read\n/m),
    );
    assert.doesNotMatch(preview, /: write/);
    assert.equal(upload.match(/: write/g)?.length, 1);
    assert.match(upload, /pull-requests: write/);
  });

  it('gives no workflow that runs on pull requests a secret or the preview Environment', () => {
    const onPullRequest = readdirSync(join(root, '.github/workflows'))
      .map((file) => read(`.github/workflows/${file}`).replace(/^\s*#.*$/gm, ''))
      .filter((workflow) => /^ {2}pull_request(_target)?:/m.test(workflow));
    assert.equal(onPullRequest.length, 2);
    onPullRequest.forEach((workflow) => {
      assert.doesNotMatch(workflow, /pull_request_target/);
      assert.doesNotMatch(workflow, /secrets\s*[.[]/);
      assert.doesNotMatch(workflow, /environment:\s*(name:\s*)?['"]?preview/);
    });
  });

  it("uploads the PR's files with main's tools and settings", () => {
    assert.match(upload, /^ {2}workflow_run:\n {4}workflows: \[Preview\]$/m);
    assert.match(upload, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
    assert.equal(upload.match(/actions\/checkout@/g)?.length, 1);
    assert.match(upload, /--config wrangler\.jsonc --assets "\$SITE"/);
    assert.match(upload, /cp \.assetsignore "\$SITE\/\.assetsignore"/);
  });

  it('never interpolates event data into a run script', () => {
    const runs = [
      ...upload.matchAll(
        /^ +(?:- )?run: [|>]?-?\n?([\s\S]*?)(?=^ {6}- |^ {6}[a-z-]+:|(?![\s\S]))/gm,
      ),
    ].map((m) => m[1]);
    assert.ok(runs.length >= 4);
    assert.ok(runs.some((script) => script.includes('pnpm install')));
    runs.forEach((script) => assert.doesNotMatch(script, /\$\{\{ *github\.event/));
  });
});

describe('robots.txt and sitemap.xml (SITE-10)', () => {
  const origin = 'https://ideasquared.co.uk';
  const pageUrl = (page) =>
    `${origin}/${page === 'index.html' ? '' : page.replace(/index\.html$/, '')}`;
  const publicPages = pages.filter((page) => page !== '404.html');
  const locs = [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);

  it('robots.txt allows everything and points at the sitemap', () => {
    const robots = read('robots.txt');
    assert.match(robots, /^User-agent: \*$/m);
    assert.match(robots, /^Allow: \/$/m);
    assert.doesNotMatch(robots, /^Disallow: \/\S*/m);
    assert.match(robots, new RegExp(`^Sitemap: ${origin}/sitemap\\.xml$`, 'm'));
  });

  it('sitemap.xml lists every public page once, and nothing else', () => {
    assert.deepEqual([...locs].sort(), publicPages.map(pageUrl).sort());
    assert.equal(new Set(locs).size, locs.length);
  });

  it('does not list a URL that _redirects sends elsewhere, and uses each page canonical URL', () => {
    const sources = read('_redirects')
      .split('\n')
      .map((line) => line.trim().split(/\s+/)[0])
      .filter((source) => source && !source.startsWith('#'))
      .map((source) => source.replace(/\*$/, ''));
    locs.forEach((loc) => {
      const path = new URL(loc).pathname;
      sources.forEach((source) =>
        assert.ok(!path.startsWith(source) || source === '/', `${loc} is redirected`),
      );
    });
    publicPages.forEach((page) =>
      assert.ok(
        read(page).includes(`<link rel="canonical" href="${pageUrl(page)}">`),
        `${page} canonical differs from the sitemap`,
      ),
    );
  });

  it('publishes robots.txt and sitemap.xml (not in .assetsignore)', () => {
    const ignored = read('.assetsignore')
      .split('\n')
      .map((line) => line.trim());
    ['robots.txt', 'sitemap.xml'].forEach((file) => {
      assert.ok(existsSync(join(root, file)));
      assert.ok(!ignored.includes(file) && !ignored.includes(`/${file}`), `${file} is ignored`);
    });
  });
});

describe('Lighthouse gate (SITE-07)', () => {
  const assertions = JSON.parse(read('lighthouserc.json')).ci.assert.assertions;

  it('fails the build below 0.95 accessibility', () => {
    assert.deepEqual(assertions['categories:accessibility'], ['error', { minScore: 0.95 }]);
  });
});

describe('navigation', () => {
  const navLinks = (page) =>
    [
      ...(read(page).match(/<nav class="nav-links"[\s\S]*?<\/nav>/)?.[0] ?? '').matchAll(
        /href="([^"]+)"/g,
      ),
    ].map((m) => m[1]);
  const expected = ['/ventures/', '/how-we-work/', '/tools/', '/journal/', '/blog/', '/about/'];

  it('gives every page the same primary nav, and every link is a page', () => {
    pages.forEach((page) => assert.deepEqual(navLinks(page), expected, page));
    expected.forEach((href) =>
      assert.ok(existsSync(join(root, href, 'index.html')), `${href} has no page`),
    );
  });

  it('links every blog post from the blog index', () => {
    const index = read('blog/index.html');
    pages
      .filter((page) => /^blog\/[^/]+\/index\.html$/.test(page))
      .forEach((page) =>
        assert.ok(index.includes(`href="/${page.replace(/index\.html$/, '')}"`), page),
      );
  });
});

describe('scheduled blog (blog-src)', async () => {
  const { build, loadSchedule } = await import('../blog-src/build.mjs');
  const { posts } = loadSchedule();
  const live = readdirSync(join(root, 'blog'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const today = new Date().toISOString().slice(0, 10);

  it('publishes no post before its date', () => {
    live.forEach((slug) => {
      const post = posts.find((p) => p.slug === slug);
      assert.ok(post, `blog/${slug}/ is not in blog-src/schedule.json`);
      assert.ok(post.date <= today, `blog/${slug}/ is dated ${post.date}, after today`);
    });
  });

  it('matches a fresh build for the newest live date (run pnpm blog:build after editing blog-src)', () => {
    const newest = posts
      .filter((p) => live.includes(p.slug))
      .map((p) => p.date)
      .sort()
      .at(-1);
    const { files, remove } = build(newest);
    assert.deepEqual(remove, []);
    assert.deepEqual(
      [...files.keys()].filter(
        (path) => !path.startsWith('blog/index') && !path.endsWith('index.html'),
      ),
      [],
    );
    files.forEach((text, path) => assert.equal(read(path), text, `${path} is out of date`));
    assert.deepEqual(
      posts
        .filter((p) => p.date <= newest)
        .map((p) => p.slug)
        .sort(),
      [...live].sort(),
      'a post due by the newest live date is missing',
    );
  });

  it('keeps blog-src off the live site', () => {
    const ignored = read('.assetsignore')
      .split('\n')
      .map((line) => line.trim());
    assert.ok(ignored.includes('blog-src'));
  });
});

describe('keyboard order (UI-05)', () => {
  it('puts the menu button before the links it opens, so Tab moves from the button into the menu', () => {
    pages.forEach((page) => {
      const html = read(page);
      const toggle = html.indexOf('<button class="nav-toggle"');
      assert.ok(toggle > -1, `${page} has no menu button`);
      assert.ok(toggle < html.indexOf('<nav class="nav-links"'), page);
    });
  });
});

describe('colour contrast of the token pairs used together (UI-14)', () => {
  const tokens = read('styles/tokens.css');
  const declarations = (block) =>
    Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]));
  const light = declarations(tokens.match(/:root \{[\s\S]*?\n\}/)[0]);
  const themes = {
    light,
    dark: {
      ...light,
      ...declarations(tokens.match(/@media \(prefers-color-scheme: dark\) \{[\s\S]*\n\}/)[0]),
    },
  };

  // A colour as [r, g, b, alpha]; var() references are followed.
  const colour = (theme, value) => {
    const v = value.trim();
    const ref = v.match(/^var\((--[\w-]+)\)$/);
    if (ref) return colour(theme, theme[ref[1]]);
    const hex = v.match(/^#([0-9a-f]{6})$/i);
    if (hex) return [...[0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)), 1];
    const rgba = v.match(/^rgba\(([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)\)$/);
    assert.ok(rgba, `cannot read the colour "${v}"`);
    return rgba.slice(1).map(Number);
  };
  const over = ([r, g, b, a], under) => [r, g, b].map((c, i) => c * a + under[i] * (1 - a));
  const luminance = (rgb) =>
    rgb
      .map((c) => c / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  // WCAG contrast of a token on a stack of surface tokens (the first is the top layer).
  const contrast = (theme, token, ...surfaces) => {
    const background = surfaces
      .map((name) => colour(theme, theme[name]))
      .reduceRight((under, layer) => over(layer, under), [0, 0, 0]);
    const [a, b] = [over(colour(theme, theme[token]), background), background]
      .map(luminance)
      .sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  };
  const check = (min, token, ...surfaces) =>
    Object.entries(themes).forEach(([name, theme]) => {
      const ratio = contrast(theme, token, ...surfaces);
      assert.ok(
        ratio >= min,
        `${name}: ${token} on ${surfaces.join(' over ')} is ${ratio.toFixed(2)}:1, below ${min}:1`,
      );
    });
  const pageSurfaces = ['--bg', '--bg-raised', '--bg-sunken'];

  it('gives every text token 4.5:1 on every page surface, in light and dark', () => {
    [
      '--fg',
      '--fg-body',
      '--fg-muted',
      '--fg-subtle',
      '--link',
      '--link-hover',
      '--accent-text',
      '--go',
      '--stop',
    ].forEach((token) => pageSurfaces.forEach((surface) => check(4.5, token, surface)));
  });

  it('gives text on a fill 4.5:1, in light and dark', () => {
    check(4.5, '--accent-fg', '--accent');
    check(4.5, '--on-accent-soft', '--accent-soft');
    // The success chip: --go on the --go-soft tint, on a page or a card.
    check(4.5, '--go', '--go-soft', '--bg');
    check(4.5, '--go', '--go-soft', '--bg-raised');
  });

  it('gives control borders and the focus ring 3:1 on every page surface, in light and dark', () => {
    ['--line-strong', '--focus-ring'].forEach((token) =>
      pageSurfaces.forEach((surface) => check(3, token, surface)),
    );
  });

  it('keeps a link in a callout at the callout text colour on hover (--link-hover fails on the dark --accent-soft)', () => {
    assert.match(read('styles/site.css'), /\.callout a:hover \{ color: var\(--on-accent-soft\);/);
  });
});

describe('reflow at 320px (UI-10)', () => {
  it('caps the venture page title by the viewport width, so a one-word name fits', () => {
    assert.match(
      read('styles/site.css'),
      /\.venture-hero h1 \{[^}]*font-size: min\(var\(--t-display-2\), 12vw\);[^}]*overflow-wrap: break-word;/,
    );
  });
});

describe('venture cards', () => {
  const data = read('scripts/ventures-data.js');
  const slugs = [...data.matchAll(/slug: '([^']+)'/g)].map((m) => m[1]);
  const urls = [...data.matchAll(/^ {6}url: '([^']+)'/gm)].map((m) => m[1]);

  it('finds the ventures in the data file', () => {
    assert.ok(slugs.length >= 4);
  });

  it('has a page for every venture card that links to one here', () => {
    slugs.forEach((slug) =>
      assert.ok(existsSync(join(root, 'ventures', slug, 'index.html')), slug),
    );
  });

  it('links a venture with its own site over https, and keeps no page for it here', () => {
    assert.deepEqual(urls, ['https://wellybootgames.com/']);
    assert.ok(!existsSync(join(root, 'ventures', 'wellyboot-games')));
  });

  it('lists top-level ventures only: a game is not a card', () => {
    assert.ok(!slugs.includes('muck-in'));
    assert.match(read('ventures/index.html'), /href="\/ventures\/muck-in\/"/);
  });
});
