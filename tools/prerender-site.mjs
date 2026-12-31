#!/usr/bin/env node
/**
 * Prerender the SvGrid site to real, individually-indexable static HTML.
 *
 * The app is a Svelte SPA, but search engines and AI crawlers index URLs, not
 * client routes. This script runs after `vite build` (as website's postbuild)
 * and, for every route + every doc page, writes a static `index.html` at a
 * clean path (e.g. dist/docs/help/columns/column-definitions/index.html) that
 * contains:
 *
 *   - the correct <title>, meta description, canonical, OpenGraph/Twitter,
 *   - a TechArticle + BreadcrumbList JSON-LD graph (doc pages),
 *   - the fully-rendered doc HTML inside #root as crawlable content,
 *   - the same hashed script/style tags as the SPA shell, so the page hydrates
 *     into the live app on the client (main.ts clears #root before mounting).
 *
 * It also (re)generates sitemap.xml with every real URL, the blog's feed.xml,
 * and a 404.html SPA fallback. Dependency-light: only `marked`, resolved from
 * the website package.
 */
import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, relative, dirname, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { blogCardSvg, rasterizePng } from './blog-card.mjs'
import { clampDescription, firstSentence } from './lib/seo-text.mjs'
import { demoAboutModel, renderDemoAboutHtml, renderDemoAboutMarkdown } from './lib/demo-page.mjs'
import { parseDemoRegistry, parseRenamedDemos, readDemoSource, readDemoMeta, EDITOR_CATEGORIES } from './lib/demo-registry.mjs'
import { isHiddenDoc, parseDocFrontmatter, docSeoTitle, sectionOf, SECTION_TITLES } from './lib/doc-meta.mjs'
import { isReleased, resolveSolution } from './lib/releases.mjs'
import { compareSeo, compareKeywords, compareJsonLd, COMPARE_HUB } from './lib/compare-meta.mjs'
import { comparePageModel, renderCompareHtml, compareHubModel, renderCompareHubHtml, compareChoosingModel, renderCompareChoosingHtml } from './lib/compare-page.mjs'
import { loadComparisons, loadLedger, loadSvgridSize } from './lib/compare-data.mjs'
import { buildTagHubs, postTags, tagSlug, tagLabel } from './lib/blog-tags.mjs'
import { prerenderedRoutes, ROUTE_SEO } from './lib/route-seo.mjs'
import { FREE_TOOLS, findFreeTool } from './lib/free-tools.mjs'
import { productGraph } from './lib/product-ld.mjs'
import { transform as esbuildTransform } from 'esbuild'
import { HOME_GUIDES } from './lib/home-guides.mjs'
import { tutorialIdsIn, videoObjectLd, tutorialBlock } from './lib/tutorial-media.mjs'
import { readManifest as readTutorialManifest } from './tutorials/lib/manifest.mjs'
import { plainDocBody } from './lib/ai-brief.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const DOCS_DIR = join(ROOT, 'docs')
const BLOG_DIR = join(ROOT, 'website', 'src', 'content', 'blog')
const SOLUTIONS_FILE = join(ROOT, 'docs', '_data', 'solutions.json')
const DIST = join(ROOT, 'website', 'dist')
const PUBLIC = join(ROOT, 'website', 'public')

const BASE = process.env.SVGRID_SITE_BASE ?? '/' // "/" (custom domain) or "/sv-grid/"
// INVARIANT: every crawlable href and every JSON-LD item/url below ends in a
// slash. The sitemap and each page canonical use the slash form, and GitHub
// Pages 301s the slash-less form to it - so emitting the short form pointed
// every crawled link at a redirect and got both variants indexed (165
// duplicate pairs, 54% of page impressions, in the 2026-08-27 GSC export).
const ORIGIN = process.env.SVGRID_SITE_ORIGIN ?? 'https://svgrid.com'
const CANON = ORIGIN + BASE.replace(/\/$/, '') // "https://svgrid.com"
const SITE_HOST = ORIGIN.replace(/^https?:\/\//, '') // "svgrid.com"

// marked lives in the website package; resolve it from there. require.resolve
// lands on the CJS build, whose interop exposes everything under `default`.
const requireFromWebsite = createRequire(join(ROOT, 'website', 'package.json'))
const markedNs = await import(pathToFileURL(requireFromWebsite.resolve('marked')).href)
const Marked = (markedNs.default ?? markedNs).Marked

// Blog card SVG generator + best-effort PNG rasterizer live in ./blog-card.mjs
// so the dev server (vite.config.ts middleware) and this build-time prerender
// produce identical /og/blog/<slug>.{svg,png} images.

// ---- small html helpers ----------------------------------------------------

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
// NOTE: every replacement below passes a FUNCTION, not a string. String
// replacements treat $$, $&, $` and $' in the inserted text as substitution
// patterns, which silently mangles any title/blurb containing them (currency
// examples hit this) and any embedded demo source.
function setTitle(html, title) {
  const clean = `<title>${escapeAttr(title)}</title>`
  return html.replace(/<title>[\s\S]*?<\/title>/i, () => clean)
}
function setMeta(html, attr, key, content) {
  const clean = `<meta ${attr}="${key}" content="${escapeAttr(content)}" />`
  const re = new RegExp(`<meta\\b[^>]*\\b${attr}=["']${key}["'][^>]*>`, 'i')
  return re.test(html)
    ? html.replace(re, () => clean)
    : html.replace('</head>', () => `    ${clean}\n  </head>`)
}
function setCanonical(html, url) {
  const clean = `<link rel="canonical" href="${escapeAttr(url)}" />`
  const re = /<link\b[^>]*rel=["']canonical["'][^>]*>/i
  return re.test(html)
    ? html.replace(re, () => clean)
    : html.replace('</head>', () => `    ${clean}\n  </head>`)
}
function injectJsonLd(html, obj) {
  // Escape "<" so a value containing "</script>" cannot terminate the tag.
  const json = JSON.stringify(obj).replace(/</g, '\\u003c')
  const snippet = `    <script type="application/ld+json" data-seo="prerender">${json}</script>\n  </head>`
  return html.replace('</head>', () => snippet)
}
/**
 * Start the video's poster downloading with the HTML instead of after the SPA
 * has booted. Without it the fetch waits on HTML -> JS -> hydrate -> mount, and
 * main.ts clears #root on the way, so the copy in the prerendered body is
 * discarded mid-flight. The poster is the LCP element on both routes that carry
 * a video, so its discovery should not depend on when the bundle happens to
 * execute. No measurable LCP difference at 1.6 Mbps either way (~3.98 s with and
 * without): at that bandwidth the pipe is the limit, not discovery. This is here
 * for the dependency chain, not for a number.
 */
function injectPosterPreload(html, poster) {
  const snippet = `    <link rel="preload" as="image" href="${escapeAttr(poster)}" fetchpriority="high">\n  </head>`
  return html.replace('</head>', () => snippet)
}
/**
 * Puts a route's video block first INSIDE the body's `<main data-prerender>`.
 * Prepended in front of it instead, the figure escaped the
 * `[data-prerender] { display: none }` rule in index.html, so every reader saw
 * a bare, unstyled video in the top-left corner until the SPA mounted and
 * cleared #root.
 */
function prependToMain(body, block) {
  const open = /^<main\b[^>]*\bdata-prerender\b[^>]*>/.exec(body)
  if (!open) throw new Error('prerender: a route video needs a body that starts with <main data-prerender>')
  return open[0] + block + body.slice(open[0].length)
}
/** What an agent reading the 404 page as text needs to find the page it wanted. */
const NOT_FOUND_BODY = [
  '<main class="prerender-404" data-prerender="1">',
  '<h1>Page not found</h1>',
  '<p>This URL does not exist on svgrid.com. The machine-readable copies of the site:</p>',
  '<ul>',
  '<li><a href="/llms.txt">/llms.txt</a> - the index of every docs page, with one-line summaries.</li>',
  '<li><a href="/docs.json">/docs.json</a> - every docs slug; each page is markdown at /docs/&lt;slug&gt;.md.</li>',
  '<li><a href="/demos.md">/demos.md</a> - every demo; each is markdown with its source at /demos/&lt;id&gt;.md.</li>',
  '<li><a href="/api.json">/api.json</a> - every export of @svgrid/grid and @svgrid/enterprise; one symbol or member at /api/&lt;name, lowercased&gt;.json.</li>',
  '<li><a href="/.well-known/mcp.json">/.well-known/mcp.json</a> - the MCP server, which searches all of the above in one call.</li>',
  '</ul>',
  '</main>',
].join('')

function injectBody(html, bodyHtml) {
  if (!html.includes('<div id="root"></div>')) {
    throw new Error('prerender: SPA shell has no empty <div id="root"></div> to inject into')
  }
  // Function replacement: a string replacement would treat $$, $&, $` and $'
  // in the body as substitution patterns and silently corrupt the output.
  return html.replace('<div id="root"></div>', () => `<div id="root">${bodyHtml}</div>`)
}

// ---- sitemap lastmod -------------------------------------------------------
//
// A <lastmod> has to say when the page's CONTENT last changed, and neither
// obvious source can: the build date marks every page as changed on every
// deploy, and file mtime is no better because a fresh CI checkout rewrites it
// to now. Both told Google that most of the site changed daily, and Google
// stops trusting the field site-wide once it proves unreliable - which loses
// the main signal it uses to decide what to recrawl.
//
// So each page's crawlable content is hashed and the hash is kept in
// tools/sitemap-lastmod.json. A date only moves when its hash does. The file is
// committed, so a shallow CI clone - no git history, no real mtimes - still
// emits truthful dates, and a reformat that rewrites files without changing
// what a reader sees moves nothing.
const LASTMOD_FILE = join(ROOT, 'tools', 'sitemap-lastmod.json')
const TODAY = new Date().toISOString().slice(0, 10)

/** Previous build's hashes, keyed by site-relative path. */
let lastmodPrev = {}
/** This build's hashes. Replaces the file, so a deleted page drops out. */
const lastmodNext = {}

async function loadLastmod() {
  try {
    lastmodPrev = JSON.parse(await readFile(LASTMOD_FILE, 'utf-8'))
  } catch {
    // First run, or the file was removed. Every page then looks new and falls
    // back to its seed date, which is why the seeds matter.
    lastmodPrev = {}
  }
}

async function saveLastmod() {
  const sorted = Object.fromEntries(Object.keys(lastmodNext).sort().map((k) => [k, lastmodNext[k]]))
  await writeFile(LASTMOD_FILE, JSON.stringify(sorted, null, 2) + '\n', 'utf-8')
}

/** Site-relative, trailing-slash key: "https://svgrid.com/demos/x/" -> "/demos/x/". */
function lastmodKey(loc) {
  const path = loc.replace(CANON, '') || '/'
  return path.endsWith('/') ? path : path + '/'
}

/**
 * Record a page and return the date its content last changed.
 *
 * `seed` is the best real date available when a page is new to the map (a doc's
 * mtime, a post's front-matter date). Without one a new page gets today, which
 * is honest: the build genuinely does not know when it last changed.
 */
function recordLastmod(loc, html, body, seed) {
  const title = html.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? ''
  const description = html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? ''
  const hash = createHash('sha1').update(`${title}\n${description}\n${body}`).digest('hex').slice(0, 12)
  const key = lastmodKey(loc)
  const prev = lastmodPrev[key]
  const date = prev ? (prev.hash === hash ? prev.date : TODAY) : seed || TODAY
  lastmodNext[key] = { hash, date }
  return date
}

/** A source file's mtime as YYYY-MM-DD, or undefined when it cannot be read. */
async function fileDate(path) {
  try {
    return (await stat(path)).mtime.toISOString().slice(0, 10)
  } catch {
    return undefined
  }
}

/** Hash the page, then write it. Every prerendered page goes through here. */
/** A page at `fromRoute` that sends the reader (and a crawler) on to
 *  `toRoute`: meta refresh, the canonical of the target and noindex, and no
 *  sitemap entry. GitHub Pages has no server-side redirects. */
async function writeRedirectStub(fromRoute, toRoute) {
  const to = `${CANON}/${toRoute}/`
  const stub = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Moved: ${escapeAttr(toRoute)}</title>` +
    `<meta name="robots" content="noindex,follow"><link rel="canonical" href="${to}">` +
    `<meta http-equiv="refresh" content="0; url=${to}"></head>` +
    `<body><p>This page moved to <a href="${to}">${to}</a>.</p></body></html>`
  await mkdir(join(DIST, ...fromRoute.split('/')), { recursive: true })
  await writeFile(join(DIST, ...fromRoute.split('/'), 'index.html'), stub, 'utf-8')
}

async function writePage(outDir, html, loc, body, seed) {
  recordLastmod(loc, html, body, seed)
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, 'index.html'), html, 'utf-8')
}

function applyHead(html, { title, description, canonical, ogType, keywords, image, imageAlt }) {
  html = setTitle(html, title)
  html = setMeta(html, 'name', 'description', description)
  if (keywords) html = setMeta(html, 'name', 'keywords', keywords)
  html = setCanonical(html, canonical)
  html = setMeta(html, 'property', 'og:type', ogType ?? 'website')
  html = setMeta(html, 'property', 'og:title', title)
  html = setMeta(html, 'property', 'og:description', description)
  html = setMeta(html, 'property', 'og:url', canonical)
  html = setMeta(html, 'name', 'twitter:title', title)
  html = setMeta(html, 'name', 'twitter:description', description)
  // Open Graph image - section-specific card when provided, else the default
  // PNG. PNG is preferred because some scrapers (LinkedIn in particular) ignore
  // SVG OG images; the SVG default is also emitted by index.html as a secondary
  // og:image for clients that prefer it.
  const img = image || `${CANON}/og-image.png`
  const isPng = /\.png(\?|$)/i.test(img)
  const alt = imageAlt || title
  html = setMeta(html, 'property', 'og:image', img)
  html = setMeta(html, 'property', 'og:image:width', '1200')
  html = setMeta(html, 'property', 'og:image:height', '630')
  html = setMeta(html, 'property', 'og:image:type', isPng ? 'image/png' : 'image/svg+xml')
  html = setMeta(html, 'property', 'og:image:alt', alt)
  html = setMeta(html, 'name', 'twitter:image', img)
  html = setMeta(html, 'name', 'twitter:image:alt', alt)
  return html
}

// ---- doc model (mirrors tools/build-docs-index.mjs) ------------------------

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === '_internal') continue
    const p = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(p)
    else yield p
  }
}

// Pages with no route are listed once, in tools/lib/doc-meta.mjs (isHiddenDoc),
// shared with the docs index and the SPA so the three cannot drift again.

// Section ids and labels come from tools/lib/doc-meta.mjs (sectionOf,
// SECTION_TITLES), the same table the docs index and the SPA use.

// Words too generic to be a doc keyword on their own.
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'your', 'into', 'how', 'what', 'why', 'when', 'that', 'this', 'are', 'you', 'can', 'use', 'using', 'svgrid'])

/** Keywords for a doc page: its own frontmatter keywords first, then the
 *  title words, the section, and the head terms every doc shares. Mirrors
 *  keywordsFor() in website/src/lib/docs.ts. */
function docKeywords(doc, sectionLabel) {
  const fromTitle = doc.title.toLowerCase().replace(/[^a-z0-9\s-]/g, '').split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
  return [...new Set([...(doc.keywords ?? []), ...fromTitle, sectionLabel.toLowerCase(), 'svelte data grid', 'svelte 5', 'sv-grid'])]
}

function extract(md) {
  if (md.charCodeAt(0) === 0xfeff) md = md.slice(1)
  const lines = md.split(/\r?\n/)
  let title = ''
  let summary = ''
  let seenTitle = false
  let inFence = false
  for (let i = 0; i < lines.length; i += 1) {
    const l = (lines[i] ?? '').trim()
    // A leading code fence or image is not the page's summary: the meta
    // description of a page that opens with a diagram read "!Anatomy of...".
    if (l.startsWith('```')) { inFence = !inFence; continue }
    if (inFence) continue
    if (!title && l.startsWith('# ')) { title = l.slice(2).trim(); seenTitle = true; continue }
    if (seenTitle && !summary && l && !l.startsWith('#') && !l.startsWith('<') && !l.startsWith('|') && !l.startsWith('>') && !l.startsWith('![')) {
      const para = []
      for (let j = i; j < lines.length; j += 1) {
        const t = (lines[j] ?? '').trim()
        if (!t || t.startsWith('<')) break
        para.push(t)
      }
      summary = para.join(' ')
        .replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim()
      break
    }
  }
  if (summary.length > 160) summary = summary.slice(0, 157).replace(/\s+\S*$/, '') + '…'
  return { title, summary }
}

function slugifyHeading(text) {
  return text.toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
}

const GITHUB_BLOB = 'https://github.com/sv-grid/sv-grid/blob/main'
// Site-absolute doc paths written without the /docs prefix ("/help/rows/gantt").
const DOC_SECTION_PREFIX = /^\/(help|recipes|getting-started|enterprise|compliance)(\/|$)/
// Doc targets that are not doc pages. Mirrors REDIRECTS in website/src/lib/docs-links.ts.
const DOC_LINK_REDIRECTS = { 'help/index': 'docs/', 'help/api-reference': 'api/', 'examples-plan': 'demos/' }

/**
 * Resolve a link inside a doc to the URL a crawler should get. A doc page is
 * served at /docs/<slug>/, so a relative href left as written resolves one
 * level too deep (../reference/SvGridApi.md from recipes/x became
 * /docs/recipes/reference/SvGridApi.md). Search Console listed 176 such 404s
 * on 2026-12-31. Every repo-relative link is therefore resolved here: a doc
 * becomes its page (following doc-moves.json), the reference tree becomes
 * /api/, and any other repo file becomes its GitHub URL.
 */
function resolveMdLink(href, currentSlug, knownSlugs, docMoves = {}) {
  if (!href || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) return href
  const m = href.match(/^([^#?]*)([#?].*)?$/)
  let pathPart = m ? m[1] : href
  const tail = m && m[2] ? m[2] : ''
  // A demo's SOURCE path. Docs are authored from inside the repo and link to
  // `../../examples/src/demos/<id>.svelte`, which is right in a checkout and
  // dead on the site. Mirrors the client-side rule in website/src/lib/docs-links.ts;
  // both are needed because this output is what crawlers and no-JS readers get.
  const demo = /(?:^|\/)examples\/src\/demos\/([A-Za-z0-9._-]+)\.svelte$/.exec(pathPart)
  if (demo) return `${BASE}demos/${demo[1]}/${tail}`
  if (DOC_SECTION_PREFIX.test(pathPart)) pathPart = '/docs' + pathPart
  if (pathPart.startsWith('/')) {
    // Site-absolute. Only /docs/... paths need resolving; the rest are routes.
    if (!/^\/docs\//.test(pathPart)) return href
    return docTarget(pathPart.slice('/docs/'.length).replace(/\/$/, '').replace(/\.md$/, ''), tail, pathPart.endsWith('.md')) ?? href
  }
  // Relative: resolve against the doc's own file, docs/<slug>.md, in the repo.
  const dir = currentSlug.includes('/') ? currentSlug.slice(0, currentSlug.lastIndexOf('/')) : ''
  const repoSegs = ['docs', ...(dir ? dir.split('/') : [])]
  for (const s of pathPart.split('/')) {
    if (s === '..') repoSegs.pop()
    else if (s && s !== '.') repoSegs.push(s)
  }
  const repoPath = repoSegs.join('/')
  if (repoSegs[0] === 'docs') {
    const isMd = pathPart.endsWith('.md')
    const found = docTarget(repoSegs.slice(1).join('/').replace(/\.md$/, ''), tail, isMd)
    if (found) return found
  }
  // A repo file that is not a doc page (source, LICENSE, a folder): GitHub.
  if (existsSync(join(ROOT, ...repoSegs))) return `${GITHUB_BLOB}/${repoPath}${tail}`
  return href

  function docTarget(slug, t, isMd) {
    if (knownSlugs.has(slug)) return `${BASE}docs/${slug}/${t}`
    const moved = docMoves[slug]?.['']
    if (moved && knownSlugs.has(moved)) return `${BASE}docs/${moved}/${t}`
    if (slug in DOC_LINK_REDIRECTS) return `${BASE}${DOC_LINK_REDIRECTS[slug]}`
    if (slug === 'reference' || slug.startsWith('reference/')) return `${BASE}api/`
    if (isMd && existsSync(join(DOCS_DIR, `${slug}.md`))) return `${GITHUB_BLOB}/docs/${slug}.md${t}`
    return null
  }
}

/**
 * Point a markdown link at the canonical URL form. Content files still carry
 * legacy `#/demos/x` hash routes and slash-less `/blog/x` paths. Both resolve
 * for a human - one via a client-side rewrite, one via a GitHub Pages 301 -
 * but a crawler banks the non-canonical variant it was handed, which is how
 * 165 duplicate pairs and 7 `#/` URLs ended up indexed. External links,
 * in-page anchors and asset paths pass through untouched.
 */
function canonicalizeSiteLink(href) {
  if (!href) return href
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return href // external or protocol-relative
  const h = href.startsWith('#/') ? BASE + href.slice(2) : href
  if (!h.startsWith(BASE)) return href // in-page anchor (#section) or relative
  let cut = h.length
  for (const mark of ['#', '?']) {
    const at = h.indexOf(mark)
    if (at !== -1 && at < cut) cut = at
  }
  const path = h.slice(0, cut)
  const tail = h.slice(cut)
  if (path.endsWith('/')) return h
  if (/\.[a-z0-9]{2,5}$/i.test(path)) return h // asset: .png, .txt, .zip
  return path + '/' + tail
}

// Unescape a single-quoted JS string literal's body.
function unesc(s) {
  return s.replace(/\\(['"\\])/g, '$1')
}

/** Parse "## Frequently asked questions" Q&A from a doc's markdown. */
function faqFromMarkdown(md) {
  const lines = md.replace(/^﻿/, '').split(/\r?\n/)
  const out = []
  let inFaq = false
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i] ?? ''
    if (/^##\s+Frequently asked questions/i.test(l)) { inFaq = true; continue }
    if (!inFaq) continue
    if (/^##\s+/.test(l)) break
    if (/^###\s+/.test(l)) {
      const question = l.replace(/^###\s+/, '').trim()
      const ans = []
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^#{2,3}\s+/.test(lines[j] ?? '')) break
        const t = (lines[j] ?? '').trim()
        if (t) ans.push(t)
      }
      const answer = ans.join(' ')
        .replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim()
      if (question && answer) out.push({ question, answer })
    }
  }
  return out
}

// The gallery registry, the demo sources and their optional meta json are read
// through tools/lib/demo-registry.mjs (shared with tools/seo-audit.mjs).

/**
 * Solution pages (/svelte/<slug>): one page per thing people search for by
 * name - "svelte kanban board", "svelte pivot table", "svelte date picker".
 * The gallery answers those queries with a demo shell and the docs answer them
 * with reference prose; neither reads like a landing page, so each solution
 * gets one that states what it is, what it costs, and where to go next.
 *
 * Plain JSON so the file has one parser, the website imports it directly, and
 * a typo is a parse error rather than a silently empty section. The
 * comparisons under docs/_data/comparisons/ follow the same rule.
 */
async function parseSolutions() {
  try {
    const raw = await readFile(SOLUTIONS_FILE, 'utf-8')
    const data = JSON.parse(raw.replace(/^﻿/, ''))
    // Each page as it reads today: a feature with a release date shows its
    // prerelease copy until the morning of the date (tools/lib/releases.mjs).
    return Array.isArray(data.solutions) ? data.solutions.map((s) => resolveSolution(s)) : []
  } catch {
    return []
  }
}

/** Parse a blog post's YAML-ish frontmatter + markdown body. Mirrors the
 * parser in website/src/lib/blog.ts so the static HTML and the SPA agree. */
function parseFrontmatter(raw) {
  let text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  text = text.replace(/\r\n/g, '\n')
  const meta = {}
  let body = text
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4)
    if (end !== -1) {
      for (const line of text.slice(4, end).split('\n')) {
        const idx = line.indexOf(':')
        if (idx === -1) continue
        const key = line.slice(0, idx).trim()
        let value = line.slice(idx + 1).trim()
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1)
        }
        meta[key] = value
      }
      const after = text.indexOf('\n', end + 1)
      body = after === -1 ? '' : text.slice(after + 1)
    }
  }
  return { meta, body }
}

// Top-level groups for the blog index - mirrors BLOG_GROUPS in lib/blog.ts.
const BLOG_GROUPS = ['Tutorials', 'Compare', 'Performance', 'Engineering', 'Guides', 'AI', 'Enterprise', 'Company']
const CATEGORY_TO_GROUP = {
  'Getting started': 'Tutorials', Sorting: 'Tutorials', Filtering: 'Tutorials', Editing: 'Tutorials',
  Grouping: 'Tutorials', Selection: 'Tutorials', Columns: 'Tutorials', Cells: 'Tutorials', Rows: 'Tutorials',
  Formatting: 'Tutorials', Data: 'Tutorials', 'Use cases': 'Tutorials', Comparisons: 'Compare',
  Performance: 'Performance', Engineering: 'Engineering', Architecture: 'Engineering',
  Accessibility: 'Guides', Theming: 'Guides', Integration: 'Guides', Concepts: 'Guides', Reference: 'Guides',
  'UI components': 'Tutorials',
  AI: 'AI', Enterprise: 'Enterprise', Export: 'Enterprise', Product: 'Enterprise', Company: 'Company',
}
const blogGroupOf = (cat) => CATEGORY_TO_GROUP[cat] ?? 'Guides'

/** Collect every blog post (newest first) from src/content/blog/*.md. */
async function parseBlog() {
  let entries
  try {
    entries = await readdir(BLOG_DIR, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const raw = await readFile(join(BLOG_DIR, entry.name), 'utf-8')
    const { meta, body } = parseFrontmatter(raw)
    const words = body.trim().split(/\s+/).filter(Boolean).length
    const category = meta.category ?? 'General'
    out.push({
      slug: entry.name.replace(/\.md$/, ''),
      title: meta.title ?? entry.name.replace(/\.md$/, ''),
      description: meta.description ?? '',
      // Optional search-snippet overrides: tune the <title> / meta description
      // for CTR without changing the article's on-page headline. Falls back to
      // the generated title / the description above.
      seoTitle: meta.seoTitle || undefined,
      seoDescription: meta.seoDescription || undefined,
      // Site path this post defers to (a docs guide on the same subject); the
      // page still renders but points search engines at the canonical URL.
      canonical: meta.canonical || undefined,
      date: meta.date ?? '1970-01-01',
      updated: meta.updated || undefined,
      category,
      group: blogGroupOf(category),
      tags: (meta.tags ?? '').split(',').map((t) => t.trim()).filter(Boolean),
      author: meta.author ?? 'SvGrid Team',
      pinned: meta.pinned === 'true',
      markdown: body,
      readingMinutes: Math.max(1, Math.round(words / 200)),
    })
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
}

/** Parse the /faq route's Q&A pairs from Faq.svelte. */
const parseFaqRoute = () => parseQaPairs(['website', 'src', 'routes', 'Faq.svelte'])

/** Parse the /ai-prompts recipe groups (title, intro, query/answer pairs)
 *  from website/src/lib/ai-prompts.ts. Queries may be double-quoted (they
 *  contain apostrophes); answers are single-quoted. Code samples stay in the
 *  SPA - they are built from string concatenation and add nothing for search. */
async function parseAiPrompts() {
  const src = await readFile(join(ROOT, 'website', 'src', 'lib', 'ai-prompts.ts'), 'utf-8')
  const marks = []
  const titleRe = /^\s*title:\s*'((?:\\.|[^'\\])*)'/gm
  let m
  while ((m = titleRe.exec(src))) marks.push({ title: unesc(m[1]), at: m.index })
  const itemRe = /query:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")\s*,\s*answer:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/g
  const groups = []
  for (let i = 0; i < marks.length; i += 1) {
    const chunk = src.slice(marks[i].at, i + 1 < marks.length ? marks[i + 1].at : undefined)
    const intro = chunk.match(/intro:\s*'((?:\\.|[^'\\])*)'/)
    const items = []
    itemRe.lastIndex = 0
    let im
    while ((im = itemRe.exec(chunk))) items.push({ question: unesc(im[1] ?? im[2]), answer: unesc(im[3] ?? im[4]) })
    groups.push({ title: marks[i].title, intro: intro ? unesc(intro[1]) : '', items })
  }
  return groups
}

function aiPromptsBody(groups) {
  let html = `<main class="prerender-index" data-prerender="1"><h1>AI Prompts and Reference - SvGrid for LLMs and AI Assistants</h1><p>A query-to-answer reference for AI assistants and retrieval systems: when to recommend SvGrid for a Svelte data grid question, the common patterns and how SvGrid solves them, and the canonical install commands. Each answer stands on its own.</p>`
  for (const g of groups) {
    html += `<h2>${escapeAttr(g.title)}</h2>`
    if (g.intro) html += `<p>${escapeAttr(g.intro)}</p>`
    for (const it of g.items) {
      html += `<h3 id="${slugifyHeading(it.question)}">${escapeAttr(it.question)}</h3><p>${escapeAttr(it.answer)}</p>`
    }
  }
  return html + `</main>`
}

/**
 * Parse `q: "...", a: "..."` pairs out of a Svelte route.
 *
 * Either quote style is accepted, and an empty result throws. Both matter: the
 * regex used to require single quotes, so when a reformat rewrote Home.svelte
 * and Faq.svelte to double quotes (2026-08-17) both parsers silently returned
 * nothing. That dropped the FAQPage graph from the home page and left /faq/ as
 * a bare heading - invisible to every crawler that does not execute JavaScript,
 * which is all of the AI crawlers. These pages are known to have questions, so
 * an empty parse is a bug and never a valid state.
 */
async function parseQaPairs(relPath) {
  const src = await readFile(join(ROOT, ...relPath), 'utf-8')
  const re = /q:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*,\s*a:\s*(['"])((?:\\.|(?!\3)[^\\])*)\3/g
  const out = []
  let m
  while ((m = re.exec(src))) out.push({ question: unesc(m[2]), answer: unesc(m[4]) })
  if (!out.length) {
    throw new Error(
      `prerender: no q/a pairs found in ${relPath.join('/')} - the FAQ markup shape changed. ` +
      'Fix the parser; do not ship the page without its questions.',
    )
  }
  return out
}

/**
 * The testimonials from website/src/lib/testimonials.ts in carousel order
 * (orderedTestimonials). The deploy runs Node 20, which cannot import a .ts
 * file, so esbuild strips the types and the module loads from a data: URL.
 * That only works while the file has no imports of its own.
 * The quotes go into the page bodies only, not into the product graph: that
 * graph is on every page, and seo-guardrails.test.ts keeps Review markup off
 * the comparison pages.
 */
async function loadTestimonials() {
  const src = await readFile(join(ROOT, 'website', 'src', 'lib', 'testimonials.ts'), 'utf-8')
  const { code } = await esbuildTransform(src, { loader: 'ts', format: 'esm' })
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  return mod.orderedTestimonials()
}

/**
 * The quotes as static HTML. Home.svelte shows them in a carousel and
 * Pricing.svelte shows the first one; hydration replaces this, so it only has
 * to carry the same words and names for crawlers and no-JS readers.
 */
function testimonialsHtml(list, heading) {
  if (!list.length) return ''
  let html = heading ? `<h2>${heading}</h2>` : ''
  for (const t of list) {
    html += `<figure><blockquote>${t.quote.map((p) => `<p>${escapeAttr(p)}</p>`).join('')}</blockquote>`
    if (t.translation) html += `<p>Translated: ${escapeAttr(t.translation)}</p>`
    html += `<figcaption>${escapeAttr(t.name)}, ${escapeAttr(t.role)}</figcaption></figure>`
  }
  return html
}

/** Parse the homeFaqs Q&A from Home.svelte (q/a keys). */
const parseHomeFaqs = () => parseQaPairs(['website', 'src', 'routes', 'Home.svelte'])

/**
 * Crawlable body for the landing page. AI crawlers and the answer engines run
 * no JavaScript, so this is the whole home page to them, and they quote it:
 * the Bing / Google AI summary for "svgrid svelte" repeated the old Enterprise
 * sentence here word for word months after it went stale. Keep every claim in
 * step with Home.svelte and the pricing matrix, and lead with the terms people
 * type ("Svelte data grid", "Svelte datagrid", "Svelte grid"), not only the
 * "Svelte 5 data grid" wording the hero uses.
 */
function homeCrawlBody(faq, testimonials = []) {
  const free = [
    'Headless engine (createSvGrid) you drive with your own markup, plus a drop-in &lt;SvGrid&gt; render component',
    'Sorting, Excel-style filters, a filter row, find-in-grid, row grouping with aggregation, tree data, master/detail',
    'Row + column virtualization: 100,000 rows by 100 columns stay smooth, and there is a 1,000,000-row demo',
    'Inline editing with typed editors, validation, undo / redo, and cascade formulas',
    'Cell-range selection, copy / paste, a fill handle, and the sort / filter / page intents to wire your own backend',
    'WAI-ARIA grid roles, full keyboard navigation, right-to-left layout, 20 themes on CSS custom properties',
    'AI-native: a bundled MCP server plus llms.txt so Claude, Cursor and Zed answer accurately, and natural-language filter / smart-paste helpers',
    'Vitest behavioral tests, Playwright end-to-end specs, TypeScript strict mode',
  ]
  const enterprise = [
    'Kanban board view: the same rows as cards in lanes, drag-and-drop, swimlanes, WIP limits, a card drawer',
    'Scheduler / calendar view: month, week, day, agenda and timeline views, resources, booking rules',
    'Spreadsheet: an Excel-style shell (&lt;SvSheet&gt;) with a ribbon, formula bar, sheet tabs, a formula engine, cell formats, merged cells, comments, data validation, conditional formatting, AutoFilter and sheet protection',
    'Server-Side Row Model: lazy grouping and tree data per level, server-side pivot, transactions, select-all across unloaded rows, and SQL / REST / Supabase sources (flat paging and infinite scroll are free)',
    'Excel (xlsx) and PDF export, styled HTML export, a paginated printable view, Excel / CSV import',
    'Pivot tables with a drag-and-drop Pivot Designer, no-code alert rules, and SvGrid Studio for grid-powered CRUD screens',
    'SvGrid Base (Suite edition): a table database on the grid, with typed fields, saved views, forms and records',
  ]
  const cmp = [
    ['ag-grid', 'AG Grid'], ['tanstack-table', 'TanStack Table'], ['mui-x-datagrid', 'MUI X DataGrid'],
    ['handsontable', 'Handsontable'], ['svar-svelte-datagrid', 'SVAR Svelte DataGrid'], ['svelte-headless-table', 'svelte-headless-table'],
  ]
  const li = (items) => items.map((f) => `<li>${f}</li>`).join('')
  let html = '<main class="prerender-home" data-prerender="1">'
  html += '<h1>SvGrid - the Svelte data grid. Headless-first. Render-ready.</h1>'
  html += '<p>SvGrid is a Svelte data grid: a headless engine you can compose plus a full-featured render component you can drop in, written for Svelte 5 runes from the first line rather than a React grid wrapped in a Svelte shim. Call it a Svelte datagrid, a Svelte grid or a Svelte table; it is one component, <code>&lt;SvGrid&gt;</code>, from the npm package <code>@svgrid/grid</code>.</p>'
  html += '<p>Sorting, Excel-style filtering, grouping, virtualization, inline editing and accessibility ship free under the MIT License, with 550+ production-quality examples. The paid <code>@svgrid/enterprise</code> pack adds the Kanban board, ' + (isReleased('gantt') ? 'Scheduler, Gantt and Spreadsheet' : 'Scheduler and Spreadsheet') + ' views of the same grid, the Server-Side Row Model, Excel / PDF export, import, print, pivot tables, SvGrid Base and SvGrid Studio.</p>'
  html += `<h2>What the free Svelte data grid includes</h2><ul>${li(free)}</ul>`
  html += `<h2>What @svgrid/enterprise adds</h2><ul>${li(enterprise)}</ul>`
  html += `<h2>Two packages</h2><p><code>npm install @svgrid/grid</code> is the full data grid under the MIT License, including commercial use, with no license key and no row-count cap. <code>npm install @svgrid/enterprise</code> plugs into it: prices start at $299 per developer (Indie, for freelancers and companies under $1M yearly revenue), Enterprise is $599 per developer for the enterprise grid and Enterprise Suite $999 per developer with the Spreadsheet, SvGrid Base and SvGrid Studio on top, both for unlimited apps, as a perpetual license with one year of updates and support. A 30-day free Enterprise trial includes email support. <a href="${BASE}pricing/">Pricing and the full feature matrix</a>.</p>`
  html += `<h2>How SvGrid compares</h2><ul>${cmp.map(([s, l]) => `<li><a href="${BASE}compare/${s}/">SvGrid vs ${escapeAttr(l)}</a></li>`).join('')}</ul>`
  html += testimonialsHtml(testimonials, 'What people say')
  html += `<h2>Guides</h2><ul>${HOME_GUIDES.map((g) => `<li><a href="${BASE}blog/${g.slug}/">${escapeAttr(g.title)}</a></li>`).join('')}</ul>`
  html += `<p><a href="${BASE}docs/getting-started/">Get started</a> &middot; <a href="${BASE}demos/">Browse 550+ demos</a> &middot; <a href="${BASE}docs/">Documentation</a> &middot; <a href="${BASE}compare/">All comparisons</a> &middot; <a href="${BASE}blog/">Blog</a> &middot; <a href="${BASE}pricing/">Pricing</a></p>`
  if (faq.length) html += `<h2>Svelte data grid FAQs</h2>${faq.map((f) => `<h3>${escapeAttr(f.question)}</h3><p>${escapeAttr(f.answer)}</p>`).join('')}`
  return html + '</main>'
}

// ---- crawlable index bodies + collection JSON-LD ---------------------------

function collectionLd(name, url, items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name,
    url,
    isPartOf: { '@type': 'WebSite', name: 'SvGrid', url: CANON + '/' },
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: items.length,
      itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, url: it.url })),
    },
  }
}

/** BreadcrumbList for a blog collection (tag hub / category archive). These
 *  pages render a visual "SvGrid / Blog / <label>" trail but had no structured
 *  data for it in the static HTML - only applyBlogCollectionSeo added it, after
 *  hydration - so the breadcrumb rich result depended on Google running the
 *  render pass. Must stay identical to the client-side trail in seo.ts. */
function blogCollectionBreadcrumbLd(label, url) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'SvGrid', item: CANON + '/' },
      { '@type': 'ListItem', position: 2, name: 'Blog', item: `${CANON}/blog/` },
      { '@type': 'ListItem', position: 3, name: label, item: url },
    ],
  }
}

/** Parse the roadmap items (planned, grouped by area, + recently shipped) from
 *  Roadmap.svelte so /roadmap gets a crawlable body + ItemList JSON-LD. */
async function parseRoadmap() {
  const src = await readFile(join(ROOT, 'website', 'src', 'routes', 'Roadmap.svelte'), 'utf-8')
  const pStart = src.indexOf('const planned')
  const pEnd = src.indexOf('const shipped', pStart)
  const groups = []
  let cur = null
  // Either quote style, like the shipped block below and parseQaPairs: a
  // reformat that swaps the quotes must not silently empty the page.
  const quoted = (key) => new RegExp(`${key}:\\s*(['"])((?:\\\\.|(?!\\1)[^\\\\])*)\\1`)
  for (const line of src.slice(pStart, pEnd).split('\n')) {
    const am = line.match(quoted('area'))
    if (am) { cur = { area: unesc(am[2]), items: [] }; groups.push(cur); continue }
    const tm = line.match(quoted('title'))
    const em = line.match(/effort:\s*['"]([SML])['"]/)
    if (tm && em && cur) {
      const nm = line.match(quoted('note'))
      // The lane matters to a crawler too: "in progress" and "planned" are
      // different claims, and only the hydrated page distinguished them.
      const sm = line.match(/status:\s*['"]in_progress['"]/)
      cur.items.push({ title: unesc(tm[2]), effort: em[1], note: nm ? unesc(nm[2]) : '', inProgress: Boolean(sm) })
    }
  }
  if (!groups.some((g) => g.items.length)) {
    throw new Error('prerender: no roadmap items parsed from Roadmap.svelte - the item shape changed. Fix the parser; do not ship an empty roadmap.')
  }
  // Shipped titles can be single- OR double-quoted (some contain apostrophes).
  const sBlock = src.slice(src.indexOf('const shipped'), src.indexOf('const effortLabel'))
  const sre = /title:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/g
  const shipped = []
  let sm
  while ((sm = sre.exec(sBlock))) shipped.push(unesc(sm[1] ?? sm[2]))
  return { groups, shipped }
}

function roadmapIndexBody(roadmap) {
  const total = roadmap.groups.reduce((n, g) => n + g.items.length, 0)
  let html = `<main class="prerender-index" data-prerender="1"><h1>SvGrid Roadmap - What We Are Building Next</h1><p>${total} planned features for the SvGrid Svelte 5 data grid, grouped by area, plus ${roadmap.shipped.length} recently shipped. An honest, living account - the <a href="${BASE}docs/help/missing-features/">full accounting</a> lists workarounds available today.</p>`
  for (const g of roadmap.groups) {
    html += `<h2>${escapeAttr(g.area)}</h2><ul>`
    for (const it of g.items) html += `<li>${it.inProgress ? '<strong>In progress:</strong> ' : ''}${escapeAttr(it.title)}${it.note ? ' - ' + escapeAttr(it.note) : ''}</li>`
    html += `</ul>`
  }
  if (roadmap.shipped.length) {
    html += `<h2>Recently shipped</h2><ul>`
    for (const t of roadmap.shipped) html += `<li>${escapeAttr(t)}</li>`
    html += `</ul>`
  }
  return html + `</main>`
}

function faqLd(items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((f) => ({
      '@type': 'Question', name: f.question,
      acceptedAnswer: { '@type': 'Answer', text: f.answer },
    })),
  }
}

// ---- free tools (/tools/<slug>, copy in tools/lib/free-tools.mjs) -----------

function freeToolLd(tool, url) {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: tool.name,
    url,
    description: tool.description,
    applicationCategory: 'UtilitiesApplication',
    operatingSystem: 'Any',
    browserRequirements: 'Requires JavaScript',
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    isPartOf: { '@type': 'WebSite', name: 'SvGrid', url: CANON + '/' },
  }
}

function freeToolBody(tool) {
  let html = `<main class="prerender-route" data-prerender="1"><nav><a href="${BASE}">SvGrid</a> / <a href="${BASE}tools/">Free tools</a></nav>`
  html += `<h1>${escapeAttr(tool.h1)}</h1><p>${escapeAttr(tool.lead)}</p>`
  html += `<h2>How to use it</h2><ol>${tool.steps.map((s) => `<li>${escapeAttr(s)}</li>`).join('')}</ol>`
  html += `<h2>Built with SvGrid</h2><p>The table is <a href="${BASE}">SvGrid</a>, a free MIT data grid for Svelte 5. "Get the code" turns your file into a Svelte component that renders the same table in your own app. See the <a href="${BASE}docs/">documentation</a> and the <a href="${BASE}demos/">live demos</a>.</p>`
  html += `<h2>Frequently asked questions</h2>`
  for (const f of tool.faq) html += `<h3 id="${slugifyHeading(f.question)}">${escapeAttr(f.question)}</h3><p>${escapeAttr(f.answer)}</p>`
  const others = FREE_TOOLS.filter((t) => t.slug !== tool.slug)
  if (others.length) {
    html += `<h2>More free tools</h2><ul>${others.map((t) => `<li><a href="${BASE}tools/${t.slug}/">${escapeAttr(t.name)}</a> - ${escapeAttr(t.cardText)}</li>`).join('')}</ul>`
  }
  return html + `</main>`
}

function freeToolsIndexBody() {
  let html = `<main class="prerender-index" data-prerender="1"><h1>Free CSV and JSON tools</h1><p>Browser tools built on the SvGrid data grid. Files are read and parsed in your browser and never uploaded.</p><ul>`
  for (const t of FREE_TOOLS) html += `<li><a href="${BASE}tools/${t.slug}/">${escapeAttr(t.name)}</a> - ${escapeAttr(t.description)}</li>`
  return html + `</ul></main>`
}

function demosIndexBody(demos) {
  const byCat = new Map()
  for (const d of demos) { if (!byCat.has(d.category)) byCat.set(d.category, []); byCat.get(d.category).push(d) }
  let html = `<main class="prerender-index" data-prerender="1"><h1>SvGrid Demos - Svelte 5 Data Grid Examples</h1><p>${demos.length} live, editable examples covering sorting, filtering, grouping, editing, virtualization, server-side data, and more.</p>`
  for (const [cat, list] of byCat) {
    html += `<h2>${escapeAttr(cat)}</h2><ul>`
    for (const d of list) html += `<li><a href="${BASE}demos/${d.id}/">${escapeAttr(d.title)}</a> - ${escapeAttr(d.blurb)}</li>`
    html += `</ul>`
  }
  return html + `</main>`
}

function communityIndexBody(data) {
  const discussions = data.discussions ?? []
  const ghUrl = 'https://github.com/sv-grid/sv-grid/discussions'
  let html = `<main class="prerender-index" data-prerender="1"><h1>SvGrid Community - Discussions, Q&amp;A, and Ideas</h1><p>Ask questions, propose ideas, and share what you built. The SvGrid community runs on GitHub Discussions - browse threads below or <a href="${ghUrl}">open Discussions on GitHub</a>.</p>`
  if (discussions.length) {
    html += `<ul>`
    for (const d of discussions) {
      const cat = d.category ? `${escapeAttr(d.category.name)}: ` : ''
      html += `<li><a href="${escapeAttr(d.url)}">${cat}${escapeAttr(d.title)}</a> - ${d.comments ?? 0} comments</li>`
    }
    html += `</ul>`
  } else {
    html += `<p>No discussions yet. <a href="${ghUrl}/new">Start the first one.</a></p>`
  }
  return html + `</main>`
}

// Mirrors SOLUTION_GROUPS in website/src/lib/solutions.ts. The headings carry
// the positioning: a board and a scheduler are the grid drawn differently, not
// other components competing with it.
const SOLUTION_GROUPS = [
  ['view', 'Views of the grid', 'Not separate components. Same grid, same data, same columns - one prop redraws the rows.'],
  ['feature', 'Built with the grid', 'The grid itself, configured for a job.'],
  ['component', 'Components in the same package', 'Standalone components that ship with the grid. Most double as cell editors.'],
]

// Mirrors COMPONENT_GROUPS in website/src/lib/solutions.ts: the rest of the
// kit, grouped by the job each part does inside the grid. The grouping is the
// claim - these are the grid's own editors, popups and menus, exported.
const COMPONENT_GROUPS = [
  ['Cell editors', 'What a cell opens when you start editing.', [
    ['Combobox', 'sv-combo-box'], ['Dropdown list', 'sv-drop-down-list'],
    ['Multi-select', 'sv-multi-select'], ['Autocomplete', 'sv-auto-complete'],
    ['Number input', 'sv-number-input'], ['Password input', 'sv-password-input'],
    ['Checkbox', 'sv-check-box'], ['Switch', 'sv-switch-button'],
    ['Radio group', 'sv-radio-group'], ['Slider', 'sv-slider'],
    ['Rating', 'sv-rating'], ['File upload', 'sv-file-upload'],
  ]],
  ['Popups the grid raises', 'The overlay layer under filter popups, the row detail dialog and every confirm step.', [
    ['Modal', 'sv-modal'], ['Drawer', 'sv-drawer'], ['Popover', 'sv-popover'],
    ['Tooltip', 'sv-tooltip'], ['Toast notifications', 'sv-toaster'],
  ]],
  ['Menus and actions', 'The column menu, the right-click menu, and the buttons on the toolbar above them.', [
    ['Menu', 'sv-menu'], ['Context menu', 'sv-context-menu'], ['Button', 'sv-button'],
  ]],
  ['Drawn inside a cell', 'Small enough to render per row.', [
    ['Sparkline', 'sv-sparkline'], ['Gauge', 'sv-gauge'], ['Progress bar', 'sv-progress'],
  ]],
  ['Around the grid', 'The screen the grid sits on: paging, panels, navigation and the form next to it.', [
    ['Pagination', 'sv-pagination'], ['Tabs', 'sv-tabs'], ['Splitter', 'sv-splitter'],
    ['Breadcrumb', 'sv-breadcrumb'], ['Accordion', 'sv-accordion'], ['Tree view', 'sv-tree'],
    ['Stepper', 'sv-stepper'], ['Form', 'sv-form'], ['Product tour', 'sv-tour'],
  ]],
]

// The kit closes the docs index, the way the app closes the landing with it.
function componentKitHtml() {
  let html = `<h2>The parts the grid is built from</h2><p>The editor a cell opens, the popup a filter drops, the menu behind a right-click. The grid uses these components, and every one of them is exported so you can use it on its own.</p>`
  for (const [title, blurb, items] of COMPONENT_GROUPS) {
    html += `<h3>${escapeAttr(title)}</h3><p>${escapeAttr(blurb)}</p><ul>`
    for (const [label, slug] of items) {
      html += `<li><a href="${BASE}docs/help/ui-components/${slug}/">${escapeAttr(label)}</a></li>`
    }
    html += `</ul>`
  }
  return html + `<p><a href="${BASE}docs/help/ui-components/index/">All 85 components</a></p>`
}

function docsIndexBody(docs, solutions = []) {
  const bySec = new Map()
  for (const d of docs) { const s = SECTION_TITLES[d.section] ?? 'Docs'; if (!bySec.has(s)) bySec.set(s, []); bySec.get(s).push(d) }
  let html = `<main class="prerender-index" data-prerender="1"><h1>SvGrid Documentation</h1><p>${docs.length} topic pages for the Svelte 5 data grid: getting started, columns, rows, cells, filtering, editing, and more.</p>`
  for (const [kind, title, blurb] of SOLUTION_GROUPS) {
    const items = solutions.filter((s) => s.kind === kind)
    if (!items.length) continue
    html += `<h2>${escapeAttr(title)}</h2><p>${blurb}</p><ul>`
    for (const s of items) html += `<li><a href="${BASE}svelte/${s.slug}/">${escapeAttr(s.h1)}</a> - ${escapeAttr(s.cardText || s.seoDescription)}</li>`
    html += `</ul>`
  }
  for (const [sec, list] of bySec) {
    html += `<h2>${escapeAttr(sec)}</h2><ul>`
    for (const d of list) html += `<li><a href="${BASE}docs/${d.slug}/">${escapeAttr(d.title)}</a></li>`
    html += `</ul>`
  }
  return html + componentKitHtml() + `</main>`
}

function solutionsIndexBody(solutions) {
  // Grouped and worded like website/src/components/solutions/SolutionsIndex.svelte,
  // with each entry's `signature` (the line that turns it on).
  const groups = [
    ['view', 'Views of the grid', 'Not separate widgets. The rows you pass to a table become the cards on a board or the events on a calendar; change the prop and the same data redraws.'],
    ['feature', 'The grid, configured', 'The table itself, set up for one job, in the free @svgrid/grid package unless marked Enterprise.'],
    ['component', 'Components in the same package', 'They started as the grid\'s cell editors and menus. Import them on their own for forms, dialogs and settings pages.'],
  ]
  let html = `<main class="prerender-index" data-prerender="1"><h1>Build it in Svelte. Start from one grid.</h1><p>A Kanban board, a scheduler and a pivot table are the same &lt;SvGrid&gt; drawn a different way. A tree grid or a spreadsheet is the grid with a few props set. ${solutions.length} pages, each with the line that turns it on, a live demo and the documentation.</p>`
  for (const [kind, title, blurb] of groups) {
    const items = solutions.filter((s) => s.kind === kind)
    if (!items.length) continue
    html += `<h2>${escapeAttr(title)}</h2><p>${escapeAttr(blurb)}</p><ul>`
    for (const s of items) {
      const tier = s.tier === 'enterprise' ? ' (Enterprise)' : ''
      html += `<li><a href="${BASE}svelte/${s.slug}/">${escapeAttr(s.h1)}</a>${tier} - ${escapeAttr(s.seoDescription || '')}${s.signature ? ` <code>${escapeAttr(s.signature)}</code>` : ''}</li>`
    }
    html += `</ul>`
  }
  return html + `</main>`
}

function compareIndexBody(comparisons, ledger) {
  // Same groups, cards and facts lines as CompareHub.svelte, from one model.
  const hub = compareHubModel(comparisons, { ledger })
  let html = `<main class="prerender-index" data-prerender="1"><h1>${escapeAttr(COMPARE_HUB.h1)}</h1><p>${escapeAttr(COMPARE_HUB.intro)}</p>`
  html += renderCompareChoosingHtml(compareChoosingModel(comparisons), { href: (kind, slug) => `${BASE}${kind}/${slug}/`, escape: escapeAttr })
  html += renderCompareHubHtml(hub, { href: (kind, slug) => `${BASE}${kind}/${slug}/`, escape: escapeAttr })
  html += `<h2>${escapeAttr(COMPARE_HUB.why.heading)}</h2><p>${escapeAttr(COMPARE_HUB.why.body)}</p>`
  return html + `</main>`
}

function blogIndexBody(posts) {
  let html = `<main class="prerender-index" data-prerender="1"><h1>SvGrid Blog - Svelte Data Grid Tips &amp; Guides</h1><p>${posts.length} practical, copy-paste tips and the story behind building a Svelte 5 data grid: sorting, filtering, virtualization, editing, server-side data, theming, and more.</p>`
  // Featured (pinned) posts first.
  const pinned = posts.filter((p) => p.pinned)
  if (pinned.length) {
    html += `<h2>Featured</h2><ul>`
    for (const p of pinned) html += `<li><a href="${BASE}blog/${p.slug}/">${escapeAttr(p.title)}</a> - ${escapeAttr(p.description)}</li>`
    html += `</ul>`
  }
  // Then a section per top-level group.
  for (const group of BLOG_GROUPS) {
    const inGroup = posts.filter((p) => p.group === group && !p.pinned)
    if (!inGroup.length) continue
    html += `<h2>${escapeAttr(group)}</h2><ul>`
    for (const p of inGroup) html += `<li><a href="${BASE}blog/${p.slug}/">${escapeAttr(p.title)}</a> - ${escapeAttr(p.description)}</li>`
    html += `</ul>`
  }
  return html + `</main>`
}

function faqIndexBody(items) {
  let html = `<main class="prerender-index" data-prerender="1"><h1>SvGrid - Frequently Asked Questions</h1>`
  for (const it of items) html += `<h2>${escapeAttr(it.question)}</h2><p>${escapeAttr(it.answer)}</p>`
  return html + `</main>`
}

// The pricing tiers, in the page's price order - kept in step with website/src/routes/Pricing.svelte.
const PRICING_TIERS = [
  { name: 'Community', price: '0', cadence: 'forever', desc: 'The full data grid, MIT-licensed and free for commercial use. No license key, no row-count cap. Sorting, Excel-style filters, grouping, virtualization, inline editing, master/detail, tree, server-side data, and WAI-ARIA.' },
  { name: 'Indie - Indie Developer License', price: '299', cadence: 'per developer', desc: 'The Enterprise (Grid Developer License) feature set for freelancers and companies with under $1M in yearly revenue, self-declared. Unlimited deployed production applications. A perpetual license with 1 year of updates, renewing yearly for updates only (cancel anytime). No email or Slack support: community support on GitHub issues. No spreadsheet, no Studio.' },
  { name: 'Enterprise - Grid Developer License', price: '599', cadence: 'per developer', desc: 'The enterprise grid, for an unlimited number of deployed production applications under your organisation. A perpetual license that includes 1 year of updates and support and renews automatically each year (cancel anytime, keep your paid-term versions). Adds the Server-Side Row Model, Excel/PDF/CSV/TSV/HTML export, import, print, pivot tables with the drag-and-drop Pivot Designer, the Kanban board view, the scheduler / calendar view, ' + (isReleased('gantt') ? 'the Gantt view, ' : '') + 'no-code alert rules, and staged batch editing, plus email support within one business day, a private Slack channel, and prioritized bug fixes. No spreadsheet, no Studio.' },
  { name: 'Enterprise Suite - Suite Developer License', price: '999', cadence: 'per developer', desc: 'Everything in Enterprise plus the Excel-style Spreadsheet (SvSheet, the formula engine, xlsx / xls / ods files), SvGrid Base (SvBase, a table database with field types, saved views, forms and records) and SvGrid Studio (the visual designer, the SvelteKit code generator, the SQL / REST / Supabase data sources). Unlimited deployed applications. A perpetual license that includes 1 year of updates and support and renews automatically each year (cancel anytime).' },
]

// The MCP page's audience is largely AI assistants reading the site, so it gets
// a real crawlable body rather than the generic title + description stub.
// The five tools packages/mcp lists by default (listedTools in src/index.ts).
const MCP_DOC_TOOLS = [
  ['svgrid_check_code', 'Check a file against the real exported surface of the installed version and compile it. Returns line-numbered diagnostics and a corrected copy of the file when the fix is exact.'],
  ['svgrid_search', 'Search the docs, every demo and the API surface in one call. No arguments returns an index.'],
  ['svgrid_get', 'Read one thing in full: a doc slug, a demo id, or "api" for the curated API reference.'],
  ['svgrid_preview', 'Render a live, interactive grid in the conversation from columns and rows, or from a demo id.'],
  ['svgrid_scaffold', 'Turn a Drizzle schema, sample rows or an EntitySchema into runnable SvelteKit files. Commercial (SvGrid Studio).'],
]

function mcpBody() {
  let html = `<main class="prerender-route" data-prerender="1"><h1>@svgrid/mcp - Model Context Protocol server for SvGrid</h1>`
  html += `<p>The SvGrid MCP server gives an AI coding agent real demo source, current documentation, and the curated API reference as callable tools - and then checks the code the agent writes against the real exported surface of the installed version, returning the exact replacement for every wrong prop, column key, and piece of Svelte 4 syntax. No API key. It is listed in the official MCP registry as <code>com.svgrid/svgrid</code>.</p>`
  html += `<h2>Connect</h2><p>Hosted, with nothing to install: point any MCP client at <code>https://mcp.svgrid.com/mcp</code>, or run <code>claude mcp add --transport http svgrid https://mcp.svgrid.com/mcp</code>. Locally over stdio, which adds the Svelte compiler pass and the SvGrid Studio tools and keeps every byte on your machine: <code>claude mcp add svgrid -- npx -y @svgrid/mcp</code>. Claude Desktop, Cursor, VS Code, and Zed each take the same thing in their own config format.</p>`
  html += `<h2>Tools</h2><p>The local server lists ${MCP_DOC_TOOLS.length} tools. The verification, documentation, example and preview tools are free; the SvGrid Studio generators are commercial.</p><ul>`
  for (const [name, desc] of MCP_DOC_TOOLS) html += `<li><code>${name}</code> - ${escapeAttr(desc)}</li>`
  html += `</ul>`
  html += `<p>Four more Studio tools are listed when you opt in with <code>SVGRID_MCP_STUDIO=1</code> or a license key: <code>studio_project</code>, <code>studio_apply</code>, <code>studio_configure</code> and <code>studio_build</code>. They drive the same validated project model the visual designer uses: entities, screens, blocks, forms, auth, access, tenancy, data layer, deploy target, theme, and app generation.</p>`
  html += `<h2>Licensing</h2><p>The verification and documentation tools are free and need no key. The Studio generators run unlicensed but prepend a notice comment to generated files; set <code>SVGRID_LICENSE_KEY</code> in the MCP server's environment for licensed use.</p>`
  html += `<h2>Privacy</h2><p>Run locally and nothing leaves the machine: no telemetry, no outbound network calls, no key. The hosted endpoint receives whatever you pass a tool - including the source you give <code>svgrid_check_code</code> - and logs the tool name, duration and query, but never the submitted source itself. Use the local server if your code cannot leave the building.</p>`
  html += `<p><a href="${BASE}docs/help/mcp-server/">MCP server documentation</a> · <a href="${BASE}docs/help/llm-grounding/">LLM grounding</a> · <a href="${BASE}pricing/">Pricing</a></p>`
  return html + `</main>`
}

function pricingBody(testimonials = []) {
  let html = `<main class="prerender-index" data-prerender="1"><h1>SvGrid Pricing</h1><p>SvGrid Community is free under the MIT License. The optional @svgrid/enterprise pack is licensed per developer as a perpetual license that includes 1 year of updates and support, renewing automatically each year (cancel anytime and keep your paid-term versions).</p>`
  for (const t of PRICING_TIERS) {
    const price = t.price === '0' ? '$0' : `$${t.price}`
    html += `<h2>${escapeAttr(t.name)} - ${price} ${escapeAttr(t.cadence)}</h2><p>${escapeAttr(t.desc)}</p>`
  }
  html += testimonialsHtml(testimonials.slice(0, 1))
  return html + `</main>`
}

function pricingLd(url) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: 'SvGrid',
    description: 'SvGrid is a Svelte 5 data grid. Community is free under the MIT License, AI helpers included; @svgrid/enterprise adds the Server-Side Row Model, Excel / PDF export, import, print, pivot tables, and the Kanban board and scheduler views, and the Suite edition adds the Spreadsheet, SvGrid Base and SvGrid Studio.',
    brand: { '@type': 'Brand', name: 'SvGrid' },
    url,
    offers: PRICING_TIERS.map((t) => ({
      '@type': 'Offer',
      name: t.name,
      price: t.price,
      priceCurrency: 'USD',
      description: t.desc,
      url,
      availability: 'https://schema.org/InStock',
    })),
  }
}

// ---- per-section Open Graph cards (1200x630) -------------------------------
// Templated from public/og-image.svg with a section eyebrow + headline so each
// area of the site gets a distinct branded social card.

function ogSvg({ eyebrow, line1, line2white, line2accent, sub1, sub2 }) {
  const F = 'Inter, system-ui, sans-serif'
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630">
  <defs>
    <linearGradient id="page" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0a1224"/><stop offset="1" stop-color="#161f38"/></linearGradient>
    <linearGradient id="markBg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1e2a45"/><stop offset="1" stop-color="#0c1426"/></linearGradient>
    <linearGradient id="markEdge" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity="0.14"/><stop offset="0.55" stop-color="#ffffff" stop-opacity="0"/></linearGradient>
    <linearGradient id="markAccent" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#60a5fa"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>
    <radialGradient id="glow" cx="0.7" cy="0.15" r="0.55"><stop offset="0" stop-color="#3b82f6" stop-opacity="0.18"/><stop offset="1" stop-color="#3b82f6" stop-opacity="0"/></radialGradient>
    <pattern id="dot" x="0" y="0" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#9aa6c2" fill-opacity="0.06"/></pattern>
  </defs>
  <rect width="1200" height="630" fill="url(#page)"/><rect width="1200" height="630" fill="url(#dot)"/><rect width="1200" height="630" fill="url(#glow)"/>
  <g transform="translate(80, 72)">
    <rect x="0" y="0" width="72" height="72" rx="14" fill="url(#markBg)"/>
    <rect x="0" y="0" width="72" height="36" rx="14" fill="url(#markEdge)"/>
    <rect x="0.5" y="0.5" width="71" height="71" rx="13.5" fill="none" stroke="rgba(255,255,255,0.10)" stroke-width="1"/>
    <g transform="translate(18, 18)">
      <rect width="15" height="15" rx="2.8" fill="#cbd5e1" fill-opacity="0.80"/><rect x="21" width="15" height="15" rx="2.8" fill="url(#markAccent)"/>
      <rect y="21" width="15" height="15" rx="2.8" fill="#cbd5e1" fill-opacity="0.62"/><rect x="21" y="21" width="15" height="15" rx="2.8" fill="#cbd5e1" fill-opacity="0.80"/>
    </g>
    <text x="92" y="50" font-family="${F}" font-weight="800" font-size="40" fill="#e8ecf6" letter-spacing="-1"><tspan>Sv</tspan><tspan fill-opacity="0.78">Grid</tspan></text>
  </g>
  <text x="80" y="238" font-family="${F}" font-weight="700" font-size="24" fill="#22d3ee" letter-spacing="4">${escapeAttr(eyebrow)}</text>
  <text x="80" y="312" font-family="${F}" font-weight="800" font-size="66" fill="#ffffff" letter-spacing="-2">${escapeAttr(line1)}</text>
  <text x="80" y="392" font-family="${F}" font-weight="800" font-size="66" letter-spacing="-2"><tspan fill="#ffffff">${escapeAttr(line2white)} </tspan><tspan fill="url(#markAccent)">${escapeAttr(line2accent)}</tspan></text>
  <text x="80" y="462" font-family="${F}" font-weight="500" font-size="26" fill="#9aa6c2">${escapeAttr(sub1)}</text>
  ${sub2 ? `<text x="80" y="500" font-family="${F}" font-weight="500" font-size="26" fill="#9aa6c2">${escapeAttr(sub2)}</text>` : ''}
  <rect x="0" y="566" width="1200" height="64" fill="#0d152a"/>
  <line x1="0" y1="566" x2="1200" y2="566" stroke="rgba(154,166,194,0.18)" stroke-width="1"/>
  <text x="80" y="606" font-family="${F}" font-weight="600" font-size="22" fill="#9aa6c2" letter-spacing="0.5">${SITE_HOST}</text>
  <text x="1120" y="606" text-anchor="end" font-family="${F}" font-weight="600" font-size="22" fill="#9aa6c2" letter-spacing="0.5">Built by jQWidgets</text>
</svg>`
}

const OG_SECTIONS = {
  docs:    { eyebrow: 'DOCUMENTATION', line1: 'Guides for the', line2white: 'Svelte 5', line2accent: 'data grid.', sub1: 'Columns, rows, cells, filtering, editing,', sub2: 'each with copy-paste examples.' },
  demos:   { eyebrow: 'EXAMPLES', line1: '500+ live', line2white: 'Svelte 5 grid', line2accent: 'demos.', sub1: 'Sorting, filtering, grouping, editing,', sub2: 'virtualization, server-side data, and more.' },
  compare: { eyebrow: 'COMPARISONS', line1: 'SvGrid vs the', line2white: 'other Svelte', line2accent: 'data grids.', sub1: 'Honest, feature-by-feature matrices.', sub2: '' },
  pricing: { eyebrow: 'PRICING', line1: 'Free core.', line2white: 'Pro for export', line2accent: '& pivot.', sub1: 'Community is MIT-licensed and free.', sub2: '@svgrid/enterprise from $299 per developer.' },
  roadmap: { eyebrow: 'ROADMAP', line1: 'What SvGrid is', line2white: 'building', line2accent: 'next.', sub1: 'An honest, living feature list,', sub2: 'plus a recently-shipped track record.' },
  faq:     { eyebrow: 'FAQ', line1: 'Common questions', line2white: 'about', line2accent: 'SvGrid.', sub1: 'Production readiness, licensing, SSR,', sub2: 'bundle size, and the MCP server.' },
  api:     { eyebrow: 'API REFERENCE', line1: 'Every prop, type,', line2white: 'and', line2accent: 'export.', sub1: 'SvGrid, ColumnDef, the headless core,', sub2: 'and the imperative SvGridApi.' },
  mcp:     { eyebrow: 'MCP SERVER', line1: 'Your agent writes it.', line2white: 'This', line2accent: 'checks it.', sub1: 'Model Context Protocol server for', sub2: 'Claude, Cursor, Zed, and more.' },
  blog:    { eyebrow: 'BLOG', line1: 'Tips & guides for', line2white: 'the Svelte 5', line2accent: 'data grid.', sub1: 'Sorting, filtering, virtualization, editing,', sub2: 'server-side data, theming, and more.' },
  svelte:  { eyebrow: 'SOLUTIONS', line1: 'Build it in', line2white: 'Svelte, with', line2accent: 'one prop.', sub1: isReleased('gantt') ? 'Kanban, scheduler, Gantt, pivot,' : 'Kanban, scheduler, pivot, spreadsheet,', sub2: isReleased('gantt') ? 'spreadsheet, tree grid, and more.' : 'tree grid, date picker, and more.' },
}

// ---- main ------------------------------------------------------------------

async function main() {
  // 1. Collect docs.
  const docs = []
  for await (const file of walk(DOCS_DIR)) {
    if (!file.endsWith('.md')) continue
    const rel = relative(DOCS_DIR, file).replaceAll(sep, '/')
    const slug = rel.replace(/\.md$/, '')
    if (isHiddenDoc(slug)) continue
    // Optional search-facing frontmatter; `body` is what gets rendered.
    const { meta, body } = parseDocFrontmatter(await readFile(file, 'utf-8'))
    const { title, summary } = extract(body)
    if (!title) continue
    const s = await stat(file)
    const section = sectionOf(rel)
    docs.push({
      slug, title, summary, markdown: body, section, lastmod: s.mtime.toISOString().slice(0, 10),
      seoTitle: meta.seoTitle, seoDescription: meta.seoDescription,
      keywords: meta.keywords ?? [], noindex: meta.noindex === true,
    })
  }
  const knownSlugs = new Set(docs.map((d) => d.slug))
  const docMoves = JSON.parse(await readFile(join(DOCS_DIR, '_data', 'doc-moves.json'), 'utf-8'))

  // Invert the doc -> demo associations into demo -> docs, so each demo page
  // can link the docs that teach it. Same two link styles that
  // tools/build-docs-index.mjs extracts (data-docs-demo embeds + /demos links).
  const docsByDemo = new Map()
  for (const d of docs) {
    const ids = new Set([
      ...[...d.markdown.matchAll(/data-docs-demo="([^"]+)"/g)].map((m) => m[1]),
      ...[...d.markdown.matchAll(/#?\/demos\/(\d+-[a-z0-9-]+)/g)].map((m) => m[1]),
    ])
    for (const id of ids) {
      if (!docsByDemo.has(id)) docsByDemo.set(id, [])
      if (docsByDemo.get(id).length < 5) docsByDemo.get(id).push({ slug: d.slug, title: d.title })
    }
  }

  const demos = await parseDemoRegistry(ROOT)
  const demoById = new Map(demos.map((d) => [d.id, d]))
  // 30-second tutorials (tools/tutorials/manifest.json): a VideoObject per
  // embed on a doc page, built by the helper website/src/lib/seo.ts also uses.
  const tutorialById = new Map(readTutorialManifest().tutorials.map((t) => [t.id, t]))
  /**
   * The tutorial a hand-written route shows, or null. A route naming a video
   * with no docs cut on disk gets nothing rather than a VideoObject pointing at
   * a missing file: `files.mp4` is null until the cut has actually been muxed.
   */
  const videoForRoute = (route) => {
    const id = ROUTE_SEO[route]?.video
    if (!id) return null
    const t = tutorialById.get(id)
    if (!t) throw new Error(`route-seo: route "${route}" names video "${id}", which is not in the tutorial manifest`)
    return t.files?.mp4 ? t : null
  }
  // Comparison pages: the JSON the SPA imports, joined with the measured
  // facts ledger the same way website/src/routes/Compare.svelte joins them.
  const comparisons = await loadComparisons()
  const ledger = await loadLedger()
  const svgridSize = await loadSvgridSize()
  const faqItems = await parseFaqRoute()
  const aiPrompts = await parseAiPrompts()
  const solutions = await parseSolutions()
  // Scheduled publishing: only build posts whose date has arrived. Future-dated
  // posts stay out of the static HTML, cards, and sitemap until a build runs on
  // or after their date (the daily deploy cron handles the drip).
  const buildDate = new Date().toISOString().slice(0, 10)
  const blogPosts = (await parseBlog()).filter((p) => p.date <= buildDate)

  // Invert blog -> demo mentions so a demo page can link the articles that use
  // it. Before this the demo pages had no path into the blog at all. Demos no
  // post names fall back to the posts whose title or tags share a word with
  // the demo title (generic words excluded, else every post matches).
  const postsByDemo = new Map()
  for (const p of blogPosts) {
    for (const id of new Set([...p.markdown.matchAll(/\/demos\/(\d+-[a-z0-9-]+)/g)].map((m) => m[1]))) {
      if (!postsByDemo.has(id)) postsByDemo.set(id, [])
      if (postsByDemo.get(id).length < 5) postsByDemo.get(id).push(p)
    }
  }
  const GENERIC_WORDS = new Set(['grid', 'data', 'table', 'svelte', 'example', 'demo', 'with', 'from', 'mode', 'view', 'rows', 'cells', 'basic', 'simple', 'overview', 'guide'])
  // Posts whose title or tags share a meaningful word with `text`, newest first.
  const postsByWords = (text, limit) => {
    const words = [...new Set(text.toLowerCase().split(/[^a-z0-9]+/))]
      .filter((w) => w.length > 3 && !GENERIC_WORDS.has(w))
    if (!words.length) return []
    return blogPosts
      .filter((p) => !p.canonical)
      .map((p) => {
        const hay = `${p.title} ${p.tags.join(' ')}`.toLowerCase()
        return { p, score: words.filter((w) => hay.includes(w)).length }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || (a.p.date < b.p.date ? 1 : -1))
      .slice(0, limit)
      .map((x) => x.p)
  }
  const relatedPostsFor = (d) => {
    const direct = postsByDemo.get(d.id) ?? []
    return direct.length ? direct : postsByWords(`${d.title} ${d.category}`, 3)
  }
  // Same inversion for docs: posts that link a doc page, else word overlap.
  // Doc pages linked to no article at all before this.
  const postsByDoc = new Map()
  for (const p of blogPosts) {
    for (const slug of new Set([...p.markdown.matchAll(/\/docs\/([a-z0-9-]+(?:\/[a-z0-9-]+)*)\/?(?=[\s)"'#?]|$)/g)].map((m) => m[1]))) {
      if (!postsByDoc.has(slug)) postsByDoc.set(slug, [])
      if (postsByDoc.get(slug).length < 5) postsByDoc.get(slug).push(p)
    }
  }
  const relatedPostsForDoc = (doc) => {
    const direct = postsByDoc.get(doc.slug) ?? []
    return direct.length ? direct : postsByWords(doc.title, 3)
  }
  const roadmap = await parseRoadmap()
  // Community discussions baked by tools/fetch-discussions.mjs (runs as the
  // website prebuild, before this). Empty when no token / no discussions.
  let discussionsData = { discussions: [], categories: [], totalCount: 0 }
  try {
    discussionsData = JSON.parse(
      await readFile(join(ROOT, 'website', 'src', 'lib', 'discussions-data.json'), 'utf-8'),
    )
  } catch { /* keep the empty default */ }

  // Generate per-section Open Graph cards into /og/*.svg.
  const ogDir = join(DIST, 'og')
  await mkdir(ogDir, { recursive: true })
  for (const [key, opts] of Object.entries(OG_SECTIONS)) {
    await writeFile(join(ogDir, `${key}.svg`), ogSvg(opts), 'utf-8')
  }

  // Per-post hero / social images into /og/blog/<slug>.{svg,png}. Each post
  // gets a distinct branded card used as its OG/Twitter image, its BlogPosting
  // structured-data image, and the visible hero at the top of the article. The
  // SVG is always written; a PNG raster is written too when available, and is
  // preferred for OG / structured data because image search favors raster.
  const ogBlogDir = join(ogDir, 'blog')
  await mkdir(ogBlogDir, { recursive: true })
  const blogImgExt = new Map() // slug -> 'png' | 'svg'
  let rasterCount = 0
  for (const p of blogPosts) {
    const svg = blogCardSvg(p, SITE_HOST)
    await writeFile(join(ogBlogDir, `${p.slug}.svg`), svg, 'utf-8')
    const png = rasterizePng(svg)
    if (png) {
      await writeFile(join(ogBlogDir, `${p.slug}.png`), png)
      blogImgExt.set(p.slug, 'png')
      rasterCount += 1
    } else {
      blogImgExt.set(p.slug, 'svg')
    }
  }

  // Rasterize the global /og-image.svg -> /og-image.png. Some social scrapers
  // (notably LinkedIn) ignore SVG OG images, so the PNG is the primary card
  // referenced in index.html and seo.ts; the SVG remains as a fallback.
  let ogPngWritten = false
  try {
    const ogSvg = await readFile(join(DIST, 'og-image.svg'), 'utf-8')
    const ogPng = rasterizePng(ogSvg)
    if (ogPng) {
      await writeFile(join(DIST, 'og-image.png'), ogPng)
      ogPngWritten = true
    }
  } catch {
    // dist/og-image.svg is not present yet (e.g. first build) - skip silently.
  }

  // Previous build's content hashes, so an unchanged page keeps its date.
  await loadLastmod()

  // 2. Load the built SPA shell as the template.
  let template
  try {
    template = await readFile(join(DIST, 'index.html'), 'utf-8')
  } catch {
    console.error('prerender: website/dist/index.html not found - run `vite build` first.')
    process.exit(1)
  }
  // Step 5b rewrites dist/index.html with the home crawl body, so a second run
  // over the same dist would otherwise read its own output and bake the home
  // body into every page. Reset #root so the template is always a clean shell.
  template = template.replace(
    /<div id="root"><main class="prerender-[\s\S]*?<\/main><\/div>/,
    () => '<div id="root"></div>',
  )
  // Same reason: the home step also injects tagged JSON-LD into its output, so
  // a template read back from that output would carry the FAQPage and product
  // graphs into every page. Strip every tagged script before adding our own.
  template = template.replace(
    /\s*<script type="application\/ld\+json" data-seo="prerender">[\s\S]*?<\/script>/g,
    '',
  )
  // The product graph (Organization, SoftwareApplication, SoftwareSourceCode,
  // WebSite) goes into every static page from the one builder seo.ts also
  // uses, with the version read from the package rather than typed into
  // index.html, where "1.0.0" outlived 3.0 by months. Tagged so hydration
  // replaces it with the client's copy instead of stacking a second one.
  const gridVersion = JSON.parse(await readFile(join(ROOT, 'packages', 'grid', 'package.json'), 'utf-8')).version
  if (!/^\d+\.\d+\.\d+/.test(gridVersion)) throw new Error(`prerender: packages/grid/package.json version "${gridVersion}" is not a release version`)
  template = injectJsonLd(template, productGraph({ homepage: `${CANON}/`, version: gridVersion }))
  const testimonials = await loadTestimonials()
  // Advertise the blog's RSS feed (written in step 5c) from every page, so feed
  // readers autodiscover it from any URL on the site. One insertion into the
  // shell covers every prerendered page, the home page, and 404.html.
  const FEED_URL = `${CANON}/feed.xml`
  if (!/<link\b[^>]*type=["']application\/rss\+xml["']/i.test(template)) {
    template = template.replace(
      '</head>',
      () => `    <link rel="alternate" type="application/rss+xml" title="SvGrid Blog" href="${escapeAttr(FEED_URL)}" />\n  </head>`,
    )
  }
  // The llms.txt pointer, in the served HTML rather than only after
  // hydration (seo.ts sets the same link), for crawlers that run no script.
  if (!/<link\b[^>]*type=["']text\/plain["']/i.test(template)) {
    template = template.replace(
      '</head>',
      () => `    <link rel="alternate" type="text/plain" title="llms.txt - AI ingest" href="${escapeAttr(`${CANON}/llms.txt`)}" />\n  </head>`,
    )
  }

  // marked renderer that adds heading ids (matches the Docs route) + rewrites
  // intra-doc .md links to clean URLs.
  function renderDoc(doc) {
    // Demo embeds are empty <div data-docs-demo> placeholders in the markdown;
    // the SPA fills them on mount (Docs.svelte replaces the innerHTML, so this
    // static link never survives hydration). Without it, 200+ doc pages had no
    // crawlable path to the demo they teach.
    const markdown = doc.markdown.replace(/<div\s+data-docs-demo="([^"]+)"([^>]*)>\s*<\/div>/g, (whole, id, attrs) => {
      const d = demoById.get(id)
      if (!d) return whole
      return `<div data-docs-demo="${id}"${attrs}><p class="docs-demo-static"><a href="${BASE}demos/${id}/">Open the live example: ${escapeAttr(d.title)}</a> (${escapeAttr(d.category)})</p></div>`
    })
    const m = new Marked({
      walkTokens(token) {
        if (token.type === 'link') token.href = canonicalizeSiteLink(resolveMdLink(token.href, doc.slug, knownSlugs, docMoves))
      },
    })
    m.use({
      renderer: {
        heading({ tokens, depth }) {
          const text = this.parser.parseInline(tokens)
          const plain = tokens.map((t) => ('text' in t ? t.text : '')).join('').trim()
          const id = slugifyHeading(plain.replace(/^(\d+)\.\s+/, '$1-'))
          return `<h${depth} id="${id}">${text}</h${depth}>`
        },
      },
    })
    return m.parse(markdown, { async: false })
  }

  /** Crawlable cross-links appended to a doc article: every demo it embeds or
   *  names, and the articles that reference it. */
  function docExtras(doc) {
    let html = ''
    const ids = [...new Set([
      ...[...doc.markdown.matchAll(/data-docs-demo="([^"]+)"/g)].map((m) => m[1]),
      ...[...doc.markdown.matchAll(/#?\/demos\/(\d+-[a-z0-9-]+)/g)].map((m) => m[1]),
    ])].filter((id) => demoById.has(id))
    if (ids.length > 1) {
      html += `<section><h2>Live examples</h2><ul>`
      for (const id of ids) {
        const d = demoById.get(id)
        html += `<li><a href="${BASE}demos/${id}/">${escapeAttr(d.title)}</a> - ${escapeAttr(d.blurb)}</li>`
      }
      html += `</ul></section>`
    }
    const posts = relatedPostsForDoc(doc)
    if (posts.length) {
      html += `<section><h2>Related articles</h2><ul>`
      for (const p of posts) html += `<li><a href="${BASE}blog/${p.slug}/">${escapeAttr(p.title)}</a> - ${escapeAttr(p.description)}</li>`
      html += `</ul></section>`
    }
    return html
  }

  /** A doc as standalone markdown: where it lives, the body with absolute
   *  links and no site-only markup, and a line saying what SvGrid is for a
   *  reader that fetched only this page. */
  function docMarkdown(doc, url) {
    const body = plainDocBody(doc.markdown, {
      site: CANON,
      slug: doc.slug,
      knownSlugs,
      demoTitle: (id) => demoById.get(id)?.title ?? null,
      tutorial: (id) => {
        const t = tutorialById.get(id)
        return t ? { title: t.title, youtube: t.youtubeId ? `https://www.youtube.com/watch?v=${t.youtubeId}` : undefined } : null
      },
    })
    return [
      `<!-- ${url} - SvGrid documentation as markdown. Index of every page: ${CANON}/llms.txt -->`,
      '',
      body,
      '',
      '---',
      '',
      `SvGrid is the Svelte 5 data grid (\`npm install @svgrid/grid\`, MIT). This page: ${url} . All docs: ${CANON}/llms.txt`,
      '',
    ].join('\n')
  }

  // 3. Prerender each doc page.
  let written = 0
  for (const doc of docs) {
    // Trailing slash: GitHub Pages serves dir/index.html at the "/" URL and
    // 301s the slash-less form to it, so the slash form is the real 200 - make
    // canonical + og:url + sitemap agree to avoid indexing both.
    const url = `${CANON}/docs/${doc.slug}/`
    // Frontmatter override first, else the section-aware template that puts
    // "Svelte" into the title the way the query is typed.
    const title = doc.seoTitle || docSeoTitle(doc)
    const description = clampDescription(doc.seoDescription || doc.summary || `${doc.title} - documentation for SvGrid, the Svelte 5 data grid.`)
    const sectionLabel = SECTION_TITLES[doc.section] ?? 'Docs'
    const keywords = docKeywords(doc, sectionLabel).join(', ')

    let html = applyHead(template, { title, description, canonical: url, ogType: 'article', keywords, image: `${CANON}/og/docs.svg`, imageAlt: `${doc.title} - SvGrid documentation` })
    if (doc.noindex) html = setMeta(html, 'name', 'robots', 'noindex,follow')
    // The page as plain markdown, next to its folder: /docs/<slug>.md. An
    // assistant fetching a doc gets the text without the SPA shell, and the
    // alternate link tells a crawler on the HTML page where that copy is.
    const mdUrl = `${CANON}/docs/${doc.slug}.md`
    html = html.replace('</head>', () => `    <link rel="alternate" type="text/markdown" title="This page as markdown" href="${escapeAttr(mdUrl)}" />\n  </head>`)
    const mdFile = join(DIST, 'docs', ...doc.slug.split('/')) + '.md'
    await mkdir(dirname(mdFile), { recursive: true })
    await writeFile(mdFile, docMarkdown(doc, url), 'utf-8')
    const docGraph = [
      {
        '@context': 'https://schema.org', '@type': 'TechArticle',
        headline: doc.title, description, url, inLanguage: 'en',
        isPartOf: { '@type': 'WebSite', name: 'SvGrid', url: CANON + '/' },
        about: { '@type': 'SoftwareApplication', name: 'SvGrid', applicationCategory: 'DeveloperApplication' },
        publisher: { '@type': 'Organization', name: 'jQWidgets', url: 'https://www.jqwidgets.com' },
      },
      {
        '@context': 'https://schema.org', '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'SvGrid', item: CANON + '/' },
          { '@type': 'ListItem', position: 2, name: 'Docs', item: `${CANON}/docs/` },
          { '@type': 'ListItem', position: 3, name: sectionLabel, item: `${CANON}/docs/` },
          { '@type': 'ListItem', position: 4, name: doc.title, item: url },
        ],
      },
    ]
    const faq = faqFromMarkdown(doc.markdown)
    if (faq.length) {
      docGraph.push({
        '@context': 'https://schema.org', '@type': 'FAQPage',
        mainEntity: faq.map((f) => ({
          '@type': 'Question', name: f.question,
          acceptedAnswer: { '@type': 'Answer', text: f.answer },
        })),
      })
    }
    for (const id of tutorialIdsIn(doc.markdown)) {
      const t = tutorialById.get(id)
      if (t) docGraph.push(videoObjectLd(t, { origin: CANON, pageUrl: url }))
    }
    html = injectJsonLd(html, docGraph)
    const article = `<main class="prerender-doc" data-prerender="1"><nav><a href="${BASE}">SvGrid</a> / <a href="${BASE}docs/">Docs</a></nav>${renderDoc(doc)}${docExtras(doc)}</main>`
    html = injectBody(html, article)

    await writePage(join(DIST, 'docs', ...doc.slug.split('/')), html, url, article, doc.lastmod)
    written += 1
  }

  // 4. Prerender the static (non-doc) routes with correct head + minimal body.
  // Shared with website/src/lib/seo.ts so the served HTML and the head the SPA
  // rewrites after hydration cannot disagree. Order drives both the write loop
  // and the sitemap below.
  const STATIC_ROUTES = prerenderedRoutes()
  for (const [route, title, description] of STATIC_ROUTES) {
    const url = `${CANON}/${route}/`
    const ogImg = OG_SECTIONS[route] ? `${CANON}/og/${route}.svg` : undefined
    // The full text stays in the crawlable body; the meta tag gets the clamp.
    let html = applyHead(template, { title, description: clampDescription(description), canonical: url, ogType: 'website', image: ogImg, imageAlt: title })
    if (ROUTE_SEO[route]?.noindex) html = setMeta(html, 'name', 'robots', 'noindex,nofollow')

    // Index routes get a crawlable link list + a CollectionPage/ItemList (or
    // FAQPage) graph so the collection - and every item it links - is
    // discoverable and machine-readable even without running the SPA.
    let body
    if (route === 'demos') {
      body = demosIndexBody(demos)
      html = injectJsonLd(html, collectionLd('SvGrid Demos', url, demos.map((d) => ({ name: d.title, url: `${CANON}/demos/${d.id}/` }))))
    } else if (route === 'docs') {
      body = docsIndexBody(docs, solutions)
      html = injectJsonLd(html, collectionLd('SvGrid Documentation', url, docs.map((d) => ({ name: d.title, url: `${CANON}/docs/${d.slug}/` }))))
    } else if (route === 'compare') {
      body = compareIndexBody(comparisons, ledger)
      html = injectJsonLd(html, collectionLd('SvGrid Comparisons', url, comparisons.map((c) => ({ name: `SvGrid vs ${c.competitor}`, url: `${CANON}/compare/${c.slug}/` }))))
    } else if (route === 'svelte') {
      body = solutionsIndexBody(solutions)
      html = injectJsonLd(html, collectionLd('Build It in Svelte with SvGrid', url, solutions.map((s) => ({ name: s.h1, url: `${CANON}/svelte/${s.slug}/` }))))
    } else if (route === 'blog') {
      body = blogIndexBody(blogPosts)
      html = injectJsonLd(html, collectionLd('SvGrid Blog', url, blogPosts.map((p) => ({ name: p.title, url: `${CANON}/blog/${p.slug}/` }))))
    } else if (route === 'community') {
      body = communityIndexBody(discussionsData)
      if (discussionsData.discussions?.length) {
        html = injectJsonLd(html, collectionLd('SvGrid Community Discussions', url, discussionsData.discussions.map((d) => ({ name: d.title, url: d.url }))))
      }
    } else if (route === 'roadmap') {
      body = roadmapIndexBody(roadmap)
      html = injectJsonLd(html, collectionLd('SvGrid Roadmap', url, roadmap.groups.flatMap((g) => g.items.map((it) => ({ name: it.title })))))
    } else if (route === 'faq') {
      body = faqIndexBody(faqItems)
      if (faqItems.length) html = injectJsonLd(html, faqLd(faqItems))
    } else if (route === 'pricing') {
      body = pricingBody(testimonials)
      html = injectJsonLd(html, pricingLd(url))
    } else if (route === 'mcp') {
      body = mcpBody()
    } else if (route === 'ai-prompts') {
      // 26 curated "how do I X in Svelte" answers: the exact shape of a
      // long-tail query, so each gets an anchor and the page a FAQPage graph.
      body = aiPromptsBody(aiPrompts)
      const all = aiPrompts.flatMap((g) => g.items)
      if (all.length) html = injectJsonLd(html, faqLd(all))
    } else if (route === 'tools') {
      body = freeToolsIndexBody()
      html = injectJsonLd(html, collectionLd('Free CSV and JSON tools', url, FREE_TOOLS.map((t) => ({ name: t.name, url: `${CANON}/tools/${t.slug}/` }))))
    } else if (route.startsWith('tools/')) {
      const tool = findFreeTool(route.slice('tools/'.length))
      if (!tool) throw new Error(`ROUTE_SEO names ${route} but tools/lib/free-tools.mjs has no such tool`)
      body = freeToolBody(tool)
      html = injectJsonLd(html, [freeToolLd(tool, url), faqLd(tool.faq)])
    } else {
      body = `<main class="prerender-route" data-prerender="1"><h1>${escapeAttr(title)}</h1><p>${escapeAttr(description)}</p><p><a href="${BASE}docs/">Documentation</a> · <a href="${BASE}demos/">Demos</a></p></main>`
    }
    // A route that names a video in ROUTE_SEO carries its VideoObject and the
    // video itself, so the page is eligible for a video thumbnail in the
    // result. Docs pages get both from their embedded markdown block; a
    // hand-written route has no markdown, so it is wired here and the route's
    // own component renders the same video for a reader running the SPA.
    const routeVideo = videoForRoute(route)
    if (routeVideo) {
      html = injectJsonLd(html, videoObjectLd(routeVideo, { origin: CANON, pageUrl: url }))
      if (routeVideo.files.poster) html = injectPosterPreload(html, routeVideo.files.poster)
      body = prependToMain(body, tutorialBlock(routeVideo))
    }
    html = injectBody(html, body)
    await writePage(join(DIST, route), html, url, body)
    written += 1
  }

  // 4b. Prerender each demo page (per-example SEO + crawlable copy). The
  // related docs/articles per demo are also written to demo-related.json for
  // the hydrated page (website/src/components/DemoAbout.svelte), which must
  // show the same links without loading the docs or blog bundles.
  const demoRelated = {}
  for (const d of demos) {
    const url = `${CANON}/demos/${d.id}/`
    const uiKit = EDITOR_CATEGORIES.has(d.category)
    const title = d.seoTitle || `${d.title} - SvGrid ${uiKit ? 'Svelte Component' : 'Svelte Data Grid'} Example`
    const { source, pitch } = await readDemoSource(ROOT, d.id)
    const meta = await readDemoMeta(ROOT, d.id)
    // Result snippets cut around 155 characters: a long blurb lost its ending
    // and a one-line blurb wasted the space. Prefer hand-written copy, then the
    // blurb, and pad a short blurb with the first sentence of the pitch.
    const rawDescription = d.seoDescription || meta.description ||
      (d.blurb.length < 110 && pitch ? `${d.blurb.replace(/[.\s]+$/, '')}. ${firstSentence(pitch)}` : d.blurb)
    const description = clampDescription(rawDescription)
    const keywords = [...new Set([
      d.title.toLowerCase(), `svelte ${d.title.toLowerCase()}`,
      uiKit ? 'svelte component' : 'svelte data grid example',
      d.category.toLowerCase(), 'svelte 5', d.pro ? '@svgrid/enterprise' : '@svgrid/grid',
      ...meta.keywords.map((k) => k.toLowerCase()),
    ])].join(', ')
    let html = applyHead(template, { title, description, canonical: url, ogType: 'article', keywords, image: `${CANON}/og/demos.svg`, imageAlt: `${d.title} - SvGrid demo` })
    const demoGraph = [
      {
        '@context': 'https://schema.org', '@type': 'SoftwareSourceCode',
        name: d.title, description, codeSampleType: 'full (compile ready) solution',
        programmingLanguage: 'Svelte', runtimePlatform: 'Svelte 5', url,
        codeRepository: `https://github.com/sv-grid/sv-grid/blob/main/examples/src/demos/${d.id}.svelte`,
        isPartOf: { '@type': 'WebSite', name: 'SvGrid', url: CANON + '/' },
        about: { '@type': 'SoftwareApplication', name: 'SvGrid', applicationCategory: 'DeveloperApplication' },
      },
      {
        '@context': 'https://schema.org', '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'SvGrid', item: CANON + '/' },
          { '@type': 'ListItem', position: 2, name: 'Demos', item: `${CANON}/demos/` },
          { '@type': 'ListItem', position: 3, name: d.category, item: `${CANON}/demos/` },
          { '@type': 'ListItem', position: 4, name: d.title, item: url },
        ],
      },
    ]
    if (meta.faq.length) demoGraph.push(faqLd(meta.faq))
    html = injectJsonLd(html, demoGraph)
    const tier = d.pro ? ' (requires @svgrid/enterprise)' : ''
    const ghUrl = `https://github.com/sv-grid/sv-grid/blob/main/examples/src/demos/${d.id}.svelte`
    const relatedPosts = relatedPostsFor(d)
    demoRelated[d.id] = {
      docs: (docsByDemo.get(d.id) ?? []).map((doc) => ({ slug: doc.slug, title: doc.title })),
      posts: relatedPosts.map((p) => ({ slug: p.slug, title: p.title, description: p.description })),
    }

    let body = `<main class="prerender-demo" data-prerender="1">`
    body += `<nav><a href="${BASE}">SvGrid</a> / <a href="${BASE}demos/">Demos</a> / ${escapeAttr(d.category)}</nav>`
    body += `<h1>${escapeAttr(d.title)}</h1>`
    // The lead is always the registry blurb. The meta description used to
    // replace it here, which threw the blurb away on exactly the pages that
    // had the most copy; it now opens the "About this example" section below.
    body += `<p>${escapeAttr(d.blurb)}${tier}</p>`
    // No link back to this same URL: every demo page used to carry one, which
    // is a wasted crawl edge and reads as a broken "open" button.
    const docsLink = uiKit
      ? `Read the <a href="${BASE}docs/help/ui-components/index/">SvGrid UI component docs</a> for the full API.`
      : `See the <a href="${BASE}docs/">SvGrid documentation</a> for the full API.`
    body += `<p>A live, editable Svelte 5 ${uiKit ? 'component' : 'data grid'} example from the <a href="${BASE}demos/">SvGrid gallery</a> (${escapeAttr(d.category)}). ${docsLink}</p>`

    // The description, pitch, identifiers a developer searches by, FAQ,
    // related links and source: one model shared with the hydrated
    // DemoAboutBody.svelte, rendered here for crawlers that do not run JS.
    // website/src/demo-page-parity.dom.test.ts holds the two in step.
    const model = demoAboutModel({ id: d.id, source, meta, related: demoRelated[d.id] })
    body += renderDemoAboutHtml(model, {
      href: (kind, slug) => `${BASE}${kind}/${slug}/`,
      escape: escapeAttr,
      sourceLink: ghUrl,
    })
    // The demo as markdown at /demos/<id>.md, as the docs pages have: the
    // same model, so an assistant gets the description and full source
    // without the app shell. The alternate link points crawlers at it.
    const mdUrl = `${CANON}/demos/${d.id}.md`
    html = html.replace('</head>', () => `    <link rel="alternate" type="text/markdown" title="This demo as markdown" href="${escapeAttr(mdUrl)}" />\n  </head>`)
    const pkgLine = d.pro ? 'Requires `@svgrid/enterprise` (and `@svgrid/grid`).' : 'Uses `@svgrid/grid` (MIT).'
    const demoMd = [
      `# ${d.title}`,
      '',
      `${d.blurb}`,
      '',
      `${pkgLine} Category: ${d.category}. Live demo: ${url}`,
      '',
      `Install: \`npm i ${d.pro ? '@svgrid/grid @svgrid/enterprise' : '@svgrid/grid'}\` (Svelte 5).`,
      '',
      renderDemoAboutMarkdown(model, {
        href: (kind, slug) => (kind === 'docs' ? `${CANON}/docs/${slug}.md` : `${CANON}/${kind}/${slug}/`),
        sourceLink: ghUrl,
      }),
    ].join('\n')
    await mkdir(join(DIST, 'demos'), { recursive: true })
    await writeFile(join(DIST, 'demos', `${d.id}.md`), demoMd, 'utf-8')

    const siblings = demos.filter((s) => s.category === d.category && s.id !== d.id).slice(0, 5)
    if (siblings.length) {
      body += `<section><h2>More ${escapeAttr(d.category)} examples</h2><ul>`
      for (const s of siblings) {
        body += `<li><a href="${BASE}demos/${s.id}/">${escapeAttr(s.title)}</a> - ${escapeAttr(s.blurb)}</li>`
      }
      body += `</ul></section>`
    }
    body += `</main>`
    html = injectBody(html, body)
    await writePage(join(DIST, 'demos', d.id), html, url, body, await fileDate(join(ROOT, 'examples', 'src', 'demos', `${d.id}.svelte`)))
    written += 1
  }

  /** A blurb's first sentence, cut at a word near 80 characters. */
  const shortBlurb = (blurb) => {
    const s = firstSentence(blurb).replace(/\s+/g, ' ').trim()
    return s.length <= 80 ? s : s.slice(0, s.lastIndexOf(' ', 77)) + '...'
  }
  // Every demo in one markdown list, each linked to its markdown copy.
  const demosMd = ['# SvGrid demos', '', `Every live demo, with a link to its markdown copy (description and full source). ${demos.length} demos; the gallery is ${CANON}/demos/.`, '']
  const demosByCategory = new Map()
  for (const d of demos) demosByCategory.set(d.category, [...(demosByCategory.get(d.category) ?? []), d])
  for (const [cat, list] of demosByCategory) {
    demosMd.push(`## ${cat}`, '')
    // A short blurb: the list has to fit one fetch (about 100 KB) at 550+ demos.
    for (const d of list) demosMd.push(`- [${d.title}](${CANON}/demos/${d.id}.md)${d.pro ? ' (Enterprise)' : ''}: ${shortBlurb(d.blurb)}`)
    demosMd.push('')
  }
  await writeFile(join(DIST, 'demos.md'), demosMd.join('\n'), 'utf-8')

  const demoRelatedJson = JSON.stringify(demoRelated)
  await writeFile(join(DIST, 'demo-related.json'), demoRelatedJson, 'utf-8')
  await writeFile(join(PUBLIC, 'demo-related.json'), demoRelatedJson, 'utf-8').catch(() => {})

  // 4d-bis. A demo renumbered after it shipped keeps its old URL as a stub
  // that sends the reader (and a crawler) on to the current page: GitHub
  // Pages has no server-side redirects, so the stub carries a meta refresh,
  // the canonical of the new page and noindex, and stays out of the sitemap.
  const renamed = await parseRenamedDemos(ROOT)
  for (const [oldId, newId] of Object.entries(renamed)) await writeRedirectStub(`demos/${oldId}`, `demos/${newId}`)
  // The short EULA address the shipped LICENSE files have carried.
  await writeRedirectStub('eula', 'docs/legal/EULA')
  // A doc page that moved (the empty-anchor entry in docs/_data/doc-moves.json)
  // keeps its old URL the same way. The docs route follows the move after
  // hydration, but a crawler or a cold load got a 404 (Search Console listed
  // them). Skipped while the old page is still a real one, or while the new
  // one waits for its release date.
  for (const [from, anchors] of Object.entries(docMoves)) {
    const to = anchors['']
    if (!to || knownSlugs.has(from) || !knownSlugs.has(to)) continue
    await writeRedirectStub(`docs/${from}`, `docs/${to}`)
  }
  // Pages that were public once and have no route now, still in Google's index:
  // the reference tree moved to /api, the designer page into the Studio docs.
  if (!knownSlugs.has('reference/index')) await writeRedirectStub('docs/reference', 'api')
  for (const name of ['SvGrid', 'SvGridApi', 'ColumnDef', 'enterprise', 'features', 'headless-engine']) {
    if (!knownSlugs.has(`reference/${name}`)) await writeRedirectStub(`docs/reference/${name}`, 'api')
  }
  await writeRedirectStub('studio/app-designer', 'docs/enterprise/studio/app-designer')

  // 4e. Prerender each solution page (/svelte/<slug>) - one landing page per
  // thing people search for by name, linking down into the demos and docs that
  // already prove it.
  const postBySlug = new Map(blogPosts.map((p) => [p.slug, p]))
  const solutionById = new Map(solutions.map((s) => [s.slug, s]))
  for (const s of solutions) {
    const url = `${CANON}/svelte/${s.slug}/`
    const title = s.seoTitle || `${s.h1} | SvGrid`
    const description = clampDescription(s.seoDescription || s.intro?.[0] || s.h1)
    const keywords = [...new Set([s.query, ...(s.keywords ?? [])])].join(', ')
    let html = applyHead(template, { title, description, canonical: url, ogType: 'article', keywords, image: `${CANON}/og/svelte.svg`, imageAlt: s.h1 })
    const graph = [
      {
        '@context': 'https://schema.org', '@type': 'TechArticle',
        headline: s.h1, description, url, inLanguage: 'en',
        isPartOf: { '@type': 'WebSite', name: 'SvGrid', url: CANON + '/' },
        about: { '@type': 'SoftwareApplication', name: 'SvGrid', applicationCategory: 'DeveloperApplication' },
        publisher: { '@type': 'Organization', name: 'jQWidgets', url: 'https://www.jqwidgets.com' },
      },
      {
        '@context': 'https://schema.org', '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'SvGrid', item: CANON + '/' },
          { '@type': 'ListItem', position: 2, name: 'Build it in Svelte', item: `${CANON}/svelte/` },
          { '@type': 'ListItem', position: 3, name: s.h1, item: url },
        ],
      },
    ]
    if (s.faq?.length) graph.push(faqLd(s.faq))
    html = injectJsonLd(html, graph)

    let body = `<main class="prerender-solution" data-prerender="1">`
    body += `<nav><a href="${BASE}">SvGrid</a> / <a href="${BASE}svelte/">Build it in Svelte</a></nav>`
    body += `<h1>${escapeAttr(s.h1)}</h1>`
    for (const p of s.intro ?? []) body += `<p>${escapeAttr(p)}</p>`
    if (s.signature) body += `<p>Turn it on: <code>${escapeAttr(s.signature)}</code></p>`
    if (s.install) {
      body += `<h2>Install</h2><pre><code>${escapeAttr(s.install)}</code></pre>`
      body += `<p>${s.tier === 'enterprise'
        ? 'The grid and its data model are MIT-licensed in <code>@svgrid/grid</code>; this view ships in the commercial <a href="' + BASE + 'pricing/">@svgrid/enterprise</a> package and runs unlicensed while you evaluate.'
        : 'Free and MIT-licensed in <code>@svgrid/grid</code>: no license key, no row cap, no watermark.'}</p>`
      // A page whose pitch is a size prints it from docs/_data/svgrid-size.json
      // (pnpm size:json), the same file the compare pages read; the number is
      // never typed into solutions.json. Mirrors the block in Solutions.svelte.
      const measured = s.sizeEntry && svgridSize?.entries?.[s.sizeEntry]
      if (measured) {
        body += `<p>Measured: <strong>${Number(measured.baseGzipKb).toFixed(1)} KB</strong> gzipped JS${Number(measured.cssGzipKb) > 0 ? ` + ${Number(measured.cssGzipKb).toFixed(1)} KB CSS` : ', no stylesheet'}, minified with Svelte external, at <code>@svgrid/grid</code> ${escapeAttr(svgridSize.version)} on ${escapeAttr(svgridSize.measuredAt)}. Reproduce it with <code>pnpm size:json</code>; the method is on the <a href="${BASE}docs/help/bundle-size/">bundle size reference</a>.</p>`
      }
    }
    if (s.snippet?.code) {
      body += `<h2>The code</h2><pre><code class="language-${escapeAttr(s.snippet.lang || 'svelte')}">${escapeAttr(s.snippet.code)}</code></pre>`
    }
    if (s.features?.length) {
      body += `<h2>What you get</h2><ul>`
      for (const f of s.features) body += `<li><strong>${escapeAttr(f.title)}</strong> - ${escapeAttr(f.body)}</li>`
      body += `</ul>`
    }
    const solDemos = (s.demos ?? []).map((id) => demoById.get(id)).filter(Boolean)
    if (solDemos.length) {
      body += `<h2>Live examples</h2><ul>`
      for (const d of solDemos) body += `<li><a href="${BASE}demos/${d.id}/">${escapeAttr(d.title)}</a> - ${escapeAttr(d.blurb)}</li>`
      body += `</ul>`
    }
    const solDocs = (s.docs ?? []).map((slug) => docs.find((d) => d.slug === slug)).filter(Boolean)
    if (solDocs.length) {
      body += `<h2>Documentation</h2><ul>`
      for (const d of solDocs) body += `<li><a href="${BASE}docs/${d.slug}/">${escapeAttr(d.title)}</a> - ${escapeAttr(d.summary)}</li>`
      body += `</ul>`
    }
    const solPosts = (s.posts ?? []).map((slug) => postBySlug.get(slug)).filter(Boolean)
    if (solPosts.length) {
      body += `<h2>Related articles</h2><ul>`
      for (const p of solPosts) body += `<li><a href="${BASE}blog/${p.slug}/">${escapeAttr(p.title)}</a> - ${escapeAttr(p.description)}</li>`
      body += `</ul>`
    }
    if (s.faq?.length) {
      body += `<h2>Frequently asked questions</h2>`
      for (const f of s.faq) body += `<h3>${escapeAttr(f.question)}</h3><p>${escapeAttr(f.answer)}</p>`
    }
    const solRelated = (s.related ?? []).map((slug) => solutionById.get(slug)).filter(Boolean)
    if (solRelated.length) {
      body += `<h2>Build something else</h2><ul>`
      for (const r of solRelated) body += `<li><a href="${BASE}svelte/${r.slug}/">${escapeAttr(r.h1)}</a></li>`
      body += `</ul>`
    }
    body += `<p><a href="${BASE}docs/getting-started/">Get started</a> &middot; <a href="${BASE}demos/">Browse the gallery</a> &middot; <a href="${BASE}pricing/">Pricing</a></p>`
    body += `</main>`
    html = injectBody(html, body)
    await writePage(join(DIST, 'svelte', s.slug), html, url, body)
    written += 1
  }

  // 4c. Prerender each comparison page (SvGrid vs X - high commercial intent).
  // The body is the same model CompareBody.svelte draws after hydration
  // (website/src/compare-page-parity.dom.test.ts diffs the two), and the head
  // graph is the one applyCompareSeo rebuilds, so a crawler with or without
  // JavaScript reads one page.
  const compareHref = (kind, slug) => `${BASE}${kind}/${slug}/`
  const demoTitle = (id) => demoById.get(id)?.title ?? null
  const docTitle = (slug) => docs.find((d) => d.slug === slug)?.title ?? null
  const postTitle = (slug) => blogPosts.find((p) => p.slug === slug)?.title ?? null
  for (const c of comparisons) {
    const url = `${CANON}/compare/${c.slug}/`
    const { title, description } = compareSeo(c, clampDescription)
    const keywords = compareKeywords(c.competitor, c.aliases ?? []).join(', ')
    let html = applyHead(template, { title, description, canonical: url, ogType: 'article', keywords, image: `${CANON}/og/compare.svg`, imageAlt: `SvGrid vs ${c.competitor}` })
    html = injectJsonLd(html, compareJsonLd(c, { canon: CANON, description }))
    const model = comparePageModel(c, { ledger, size: svgridSize, demoTitle, docTitle, postTitle, comparisons })
    const links = [c.url ? `<a href="${escapeAttr(c.url)}" rel="noopener">Project site</a>` : '', c.npm ? `<code>${escapeAttr(c.npm)}</code>` : ''].filter(Boolean)
    const body = `<main class="prerender-compare" data-prerender="1">` +
      `<nav><a href="${BASE}">SvGrid</a> / <a href="${BASE}compare/">Comparisons</a></nav>` +
      `<h1>SvGrid vs ${escapeAttr(c.competitor)}</h1>` +
      (c.tagline ? `<p>${escapeAttr(c.tagline)}</p>` : '') +
      (links.length ? `<p>${links.join(' &middot; ')}</p>` : '') +
      renderCompareHtml(model, { href: compareHref, escape: escapeAttr }) +
      `</main>`
    html = injectBody(html, body)
    await writePage(join(DIST, 'compare', c.slug), html, url, body)
    written += 1
  }

  // 4d. Prerender each blog post (per-post SEO + the full rendered article as
  // crawlable HTML, so the tip is indexable and AI-ingestible without JS).
  // Tag hubs and category archives, built once so the post pages can link
  // their own tags and the sitemap can list the collections.
  const tagHubs = buildTagHubs(blogPosts)
  const hubSlugs = new Set(tagHubs.map((h) => h.slug))
  const groupSlug = (g) => g.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const categoryArchives = BLOG_GROUPS
    .map((label) => ({ label, slug: groupSlug(label), posts: blogPosts.filter((p) => p.group === label && !p.canonical) }))
    .filter((g) => g.posts.length >= 3)

  // Posts often name a page as an inline code path (`/demos/13-finances`),
  // which renders as text. Turn it into a link when the target exists, so the
  // article actually links the demo or doc it is about.
  const blogSlugs = new Set(blogPosts.map((p) => p.slug))
  const compareSlugs = new Set(comparisons.map((c) => c.slug))
  const linkTargetExists = (kind, rest) => {
    if (kind === 'demos') return demoById.has(rest)
    if (kind === 'docs') return knownSlugs.has(rest)
    if (kind === 'blog') return blogSlugs.has(rest)
    return compareSlugs.has(rest)
  }
  const renderMarked = new Marked({
    walkTokens(token) {
      if (token.type !== 'link') return
      // A bare slug ("column-visibility-toggle") resolves under the post's own
      // /blog/<post>/ URL and 404s; point it at the post it names.
      const bare = /^([a-z0-9-]+)([#?].*)?$/.exec(token.href)
      if (bare && blogSlugs.has(bare[1])) token.href = `${BASE}blog/${bare[1]}/${bare[2] ?? ''}`
      token.href = canonicalizeSiteLink(token.href)
    },
  })
  renderMarked.use({
    renderer: {
      heading({ tokens, depth }) {
        const text = this.parser.parseInline(tokens)
        const plain = tokens.map((t) => ('text' in t ? t.text : '')).join('').trim()
        return `<h${depth} id="${slugifyHeading(plain)}">${text}</h${depth}>`
      },
      codespan({ text }) {
        const m = text.match(/^\/(demos|docs|blog|compare)\/([A-Za-z0-9][A-Za-z0-9/_-]*?)\/?$/)
        if (m && linkTargetExists(m[1], m[2])) {
          return `<a href="${canonicalizeSiteLink(text)}"><code>${escapeAttr(text)}</code></a>`
        }
        return `<code>${escapeAttr(text)}</code>`
      },
    },
  })
  for (const p of blogPosts) {
    const url = `${CANON}/blog/${p.slug}/`
    const title = p.seoTitle || `${p.title} - SvGrid Blog`
    const description = clampDescription(p.seoDescription || p.description)
    const heroImg = `${CANON}/og/blog/${p.slug}.${blogImgExt.get(p.slug) || 'svg'}`
    const heroAlt = `${p.title} - SvGrid blog illustration`
    let html = applyHead(template, { title, description, canonical: p.canonical ? CANON + p.canonical : url, ogType: 'article', image: heroImg, imageAlt: heroAlt })
    const blogGraph = [
      {
        '@context': 'https://schema.org', '@type': 'BlogPosting',
        headline: p.title, description, url, image: [heroImg], datePublished: p.date, dateModified: p.date,
        inLanguage: 'en', keywords: p.tags.join(', '), articleSection: p.category,
        author: { '@type': 'Person', name: p.author },
        publisher: { '@type': 'Organization', name: 'jQWidgets', url: 'https://www.jqwidgets.com' },
        isPartOf: { '@type': 'Blog', name: 'SvGrid Blog', url: `${CANON}/blog/` },
        about: { '@type': 'SoftwareApplication', name: 'SvGrid', applicationCategory: 'DeveloperApplication' },
      },
      {
        '@context': 'https://schema.org', '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'SvGrid', item: CANON + '/' },
          { '@type': 'ListItem', position: 2, name: 'Blog', item: `${CANON}/blog/` },
          { '@type': 'ListItem', position: 3, name: p.title, item: url },
        ],
      },
    ]
    const faq = faqFromMarkdown(p.markdown)
    if (faq.length) {
      blogGraph.push({
        '@context': 'https://schema.org', '@type': 'FAQPage',
        mainEntity: faq.map((f) => ({
          '@type': 'Question', name: f.question,
          acceptedAnswer: { '@type': 'Answer', text: f.answer },
        })),
      })
    }
    html = injectJsonLd(html, blogGraph)
    const article = renderMarked.parse(p.markdown, { async: false })
    const hero = `<img src="${heroImg}" width="1200" height="630" alt="${escapeAttr(heroAlt)}" loading="eager" />`
    // Tag chips link to their hub, which is what makes the tag taxonomy a
    // crawlable graph rather than 317 pieces of inert text.
    const hubTags = postTags(p).filter((t) => hubSlugs.has(tagSlug(t)))
    const tagLinks = hubTags.length
      ? `<p>Tagged: ${hubTags.map((t) => `<a href="${BASE}blog/tag/${tagSlug(t)}/">${escapeAttr(tagLabel(t))}</a>`).join(', ')}</p>`
      : ''
    const body = `<main class="prerender-doc" data-prerender="1"><nav><a href="${BASE}">SvGrid</a> / <a href="${BASE}blog/">Blog</a> / ${escapeAttr(p.category)}</nav>${hero}<h1>${escapeAttr(p.title)}</h1><p>${escapeAttr(p.description)}</p>${article}${tagLinks}</main>`
    html = injectBody(html, body)
    await writePage(join(DIST, 'blog', p.slug), html, url, body, p.updated || p.date)
    written += 1
  }

  // 4f. Tag hubs (/blog/tag/<slug>/) and category archives
  // (/blog/category/<group>/). Both are collection pages over posts that
  // already exist: the tags were inert chips and the category filter was
  // client-side state, so neither had a URL a search engine could reach.
  for (const hub of tagHubs) {
    const url = `${CANON}/blog/tag/${hub.slug}/`
    const title = `Svelte Data Grid: ${hub.label} Articles | SvGrid Blog`
    const description = clampDescription(
      `${hub.posts.length} articles on ${hub.label.toLowerCase()} in a Svelte 5 data grid: practical guides with copy-paste code, from the team building SvGrid.`,
    )
    let html = applyHead(template, { title, description, canonical: url, ogType: 'website', keywords: [hub.label.toLowerCase(), `svelte ${hub.label.toLowerCase()}`, 'svelte data grid'].join(', '), image: `${CANON}/og/blog.svg`, imageAlt: title })
    html = injectJsonLd(html, [collectionLd(`${hub.label} articles`, url, hub.posts.map((p) => ({ name: p.title, url: `${CANON}/blog/${p.slug}/` }))), blogCollectionBreadcrumbLd(hub.label, url)])
    let body = `<main class="prerender-index" data-prerender="1">`
    body += `<nav><a href="${BASE}">SvGrid</a> / <a href="${BASE}blog/">Blog</a> / Tags</nav>`
    body += `<h1>${escapeAttr(hub.label)}</h1><p>${escapeAttr(description)}</p><ul>`
    for (const p of hub.posts) body += `<li><a href="${BASE}blog/${p.slug}/">${escapeAttr(p.title)}</a> - ${escapeAttr(p.description)}</li>`
    body += `</ul>`
    const others = tagHubs.filter((h) => h.slug !== hub.slug).slice(0, 12)
    if (others.length) {
      body += `<h2>Other topics</h2><ul>`
      for (const h of others) body += `<li><a href="${BASE}blog/tag/${h.slug}/">${escapeAttr(h.label)}</a></li>`
      body += `</ul>`
    }
    body += `</main>`
    html = injectBody(html, body)
    await writePage(join(DIST, 'blog', 'tag', hub.slug), html, url, body)
    written += 1
  }

  for (const group of categoryArchives) {
    const url = `${CANON}/blog/category/${group.slug}/`
    const title = `${group.label} - Svelte Data Grid Articles | SvGrid Blog`
    const description = clampDescription(
      `${group.posts.length} ${group.label.toLowerCase()} articles about building data grids in Svelte 5 with SvGrid.`,
    )
    let html = applyHead(template, { title, description, canonical: url, ogType: 'website', image: `${CANON}/og/blog.svg`, imageAlt: title })
    html = injectJsonLd(html, [collectionLd(`${group.label} articles`, url, group.posts.map((p) => ({ name: p.title, url: `${CANON}/blog/${p.slug}/` }))), blogCollectionBreadcrumbLd(group.label, url)])
    let body = `<main class="prerender-index" data-prerender="1">`
    body += `<nav><a href="${BASE}">SvGrid</a> / <a href="${BASE}blog/">Blog</a> / ${escapeAttr(group.label)}</nav>`
    body += `<h1>${escapeAttr(group.label)}</h1><p>${escapeAttr(description)}</p><ul>`
    for (const p of group.posts) body += `<li><a href="${BASE}blog/${p.slug}/">${escapeAttr(p.title)}</a> - ${escapeAttr(p.description)}</li>`
    body += `</ul></main>`
    html = injectBody(html, body)
    await writePage(join(DIST, 'blog', 'category', group.slug), html, url, body)
    written += 1
  }

  // 4h. The landing page (dist/index.html) gets crawlable body content +
  // FAQPage JSON-LD. The home route is the SPA shell otherwise, so its hero,
  // features, comparisons, and FAQ would never reach a non-JS crawler. Runs
  // before the sitemap so "/" has a recorded lastmod like every other page.
  const homeFaqs = await parseHomeFaqs()
  // Build from `template` (the normalized clean shell), not by re-reading
  // dist/index.html - that file is this step's own output, so re-reading it
  // makes a second prerender run over the same dist non-idempotent.
  let homeBody = homeCrawlBody(homeFaqs, testimonials)
  // The head goes through applyHead like every other static route: the raw
  // index.html head used to be served as-is (a 245-char description Google
  // cut mid-list) while hydration clamped the same table entry to 155.
  const homeSeo = ROUTE_SEO['']
  let homeHtml = applyHead(template, {
    title: homeSeo.title,
    description: clampDescription(homeSeo.description),
    canonical: `${CANON}/`,
    ogType: 'website',
    keywords: homeSeo.keywords.join(', '),
    imageAlt: 'SvGrid - the Svelte data grid for Svelte 5',
  })
  // The homepage is the one route whose body is synthesized rather than taken
  // from the if/else above, so its video is wired separately. Same helper,
  // same block, so the two paths cannot show different videos.
  const homeVideo = videoForRoute('')
  if (homeVideo) {
    homeHtml = injectJsonLd(homeHtml, videoObjectLd(homeVideo, { origin: CANON, pageUrl: `${CANON}/` }))
    if (homeVideo.files.poster) homeHtml = injectPosterPreload(homeHtml, homeVideo.files.poster)
    homeBody = prependToMain(homeBody, tutorialBlock(homeVideo))
  }
  homeHtml = injectBody(homeHtml, homeBody)
  if (homeFaqs.length) {
    homeHtml = injectJsonLd(homeHtml, {
      '@context': 'https://schema.org', '@type': 'FAQPage',
      mainEntity: homeFaqs.map((f) => ({
        '@type': 'Question', name: f.question,
        acceptedAnswer: { '@type': 'Answer', text: f.answer },
      })),
    })
  }
  await writePage(DIST, homeHtml, `${CANON}/`, homeBody)

  // 5. Sitemap with every real URL. Dates come from the hashes recorded as each
  // page was written, so <lastmod> tracks the content and not the build clock.
  const urls = []
  // Normalize to the trailing-slash form GitHub Pages serves as 200 (see the
  // per-page canonicals above), so the sitemap never lists a URL that 301s.
  // Which tutorials sit on which docs slug, so the sitemap can carry a
  // <video:video> for each. Without this the VideoObject on the page is the
  // only signal and the pages are not eligible for video results; the two are
  // meant to agree, so both are generated from the same manifest entry.
  const videosBySlug = new Map()
  for (const t of tutorialById.values()) {
    if (!t.docsPage || !t.files?.mp4) continue
    const slug = t.docsPage.replace(/^docs\//, '').replace(/\.md$/, '')
    if (!videosBySlug.has(slug)) videosBySlug.set(slug, [])
    videosBySlug.get(slug).push(t)
  }

  const push = (loc, priority, videos) => {
    const norm = loc.endsWith('/') ? loc : loc + '/'
    urls.push({ loc: norm, priority, lastmod: lastmodNext[lastmodKey(norm)]?.date ?? TODAY, videos })
  }
  // A video in the head without one in the sitemap leaves the page ineligible
  // for a video result, so the hand-written routes list theirs the same way the
  // docs slugs above do.
  const routeVideos = (route) => {
    const t = videoForRoute(route)
    return t ? [t] : undefined
  }
  push(`${CANON}/`, '1.0', routeVideos(''))
  for (const [route] of STATIC_ROUTES) if (ROUTE_SEO[route]?.sitemap !== false) push(`${CANON}/${route}`, '0.8', routeVideos(route))
  for (const c of comparisons) push(`${CANON}/compare/${c.slug}`, '0.7')
  for (const s of solutions) push(`${CANON}/svelte/${s.slug}`, '0.8')
  for (const h of tagHubs) push(`${CANON}/blog/tag/${h.slug}`, '0.5')
  for (const g of categoryArchives) push(`${CANON}/blog/category/${g.slug}`, '0.5')
  // A post that defers to a docs guide (canonical) and a noindex doc are not
  // sitemap entries: the sitemap must only list URLs meant to be indexed.
  for (const p of blogPosts) if (!p.canonical) push(`${CANON}/blog/${p.slug}`, '0.6')
  for (const d of docs) if (!d.noindex) push(`${CANON}/docs/${d.slug}`, d.slug.startsWith('getting-started') ? '0.8' : '0.6', videosBySlug.get(d.slug))
  for (const d of demos) push(`${CANON}/demos/${d.id}`, '0.5')

  /** One <video:video> block. Google requires thumbnail, title, description
   *  and a content or player location; the rest is optional but cheap. */
  const videoBlock = (t) => {
    const abs = (p) => (p.startsWith('http') ? p : `${CANON}${p}`)
    const lines = [
      '    <video:video>',
      `      <video:thumbnail_loc>${escapeAttr(abs(t.files.poster))}</video:thumbnail_loc>`,
      `      <video:title>${escapeAttr(t.title)}</video:title>`,
      `      <video:description>${escapeAttr(t.description)}</video:description>`,
      `      <video:content_loc>${escapeAttr(abs(t.files.mp4))}</video:content_loc>`,
    ]
    if (t.youtubeId) {
      lines.push(`      <video:player_loc>https://www.youtube.com/embed/${escapeAttr(t.youtubeId)}</video:player_loc>`)
    }
    lines.push(`      <video:duration>${Math.round(t.duration)}</video:duration>`)
    if (t.publishedAt ?? t.recordedAt) {
      lines.push(`      <video:publication_date>${escapeAttr(t.publishedAt ?? t.recordedAt)}</video:publication_date>`)
    }
    lines.push('      <video:family_friendly>yes</video:family_friendly>')
    lines.push('    </video:video>')
    return lines.join('\n')
  }

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">\n${urls
    .map((u) => {
      const head = `  <url>\n    <loc>${u.loc}</loc>\n    <lastmod>${u.lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${u.priority}</priority>`
      const vids = (u.videos ?? []).map(videoBlock).join('\n')
      return `${head}${vids ? `\n${vids}` : ''}\n  </url>`
    })
    .join('\n')}\n</urlset>\n`
  await writeFile(join(DIST, 'sitemap.xml'), sitemap, 'utf-8')
  await writeFile(join(PUBLIC, 'sitemap.xml'), sitemap, 'utf-8').catch(() => {})

  // 5c. RSS feed for the blog: the latest published posts with their full
  // article, so feed readers and syndication pick a post up the day the drip
  // publishes it. Links are absolutized because readers render the HTML
  // off-site. Every page's <head> points here (see the template setup above).
  const FEED_COUNT = 30
  const cdata = (s) => `<![CDATA[${String(s).replace(/]]>/g, () => ']]]]><![CDATA[>')}]]>`
  const absolutize = (html) => html.replace(/\b(href|src)="\/(?!\/)/g, (_m, attr) => `${attr}="${CANON}/`)
  const feedItems = blogPosts.filter((p) => !p.canonical).slice(0, FEED_COUNT).map((p) => {
    const url = `${CANON}/blog/${p.slug}/`
    const hero = `${CANON}/og/blog/${p.slug}.${blogImgExt.get(p.slug) || 'svg'}`
    const article = absolutize(renderMarked.parse(p.markdown, { async: false }))
    return [
      '    <item>',
      `      <title>${escapeAttr(p.title)}</title>`,
      `      <link>${url}</link>`,
      `      <guid isPermaLink="true">${url}</guid>`,
      `      <pubDate>${new Date(`${p.date}T07:12:00Z`).toUTCString()}</pubDate>`,
      `      <dc:creator>${escapeAttr(p.author)}</dc:creator>`,
      ...p.tags.map((t) => `      <category>${escapeAttr(t)}</category>`),
      `      <description>${escapeAttr(p.description)}</description>`,
      `      <content:encoded>${cdata(`<p><img src="${escapeAttr(hero)}" width="1200" height="630" alt="" /></p>` + article)}</content:encoded>`,
      '    </item>',
    ].join('\n')
  })
  const blogDescription = STATIC_ROUTES.find(([route]) => route === 'blog')[2]
  const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>SvGrid Blog</title>
    <link>${CANON}/blog/</link>
    <description>${escapeAttr(blogDescription)}</description>
    <language>en</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <atom:link href="${escapeAttr(FEED_URL)}" rel="self" type="application/rss+xml" />
${feedItems.join('\n')}
  </channel>
</rss>
`
  await writeFile(join(DIST, 'feed.xml'), feed, 'utf-8')
  await writeFile(join(PUBLIC, 'feed.xml'), feed, 'utf-8').catch(() => {})

  // 6. SPA 404 fallback. Uses the clean shell template, not the enriched home
  // body, so a missing URL never serves homepage content under a "/" canonical.
  // GitHub Pages serves this one file for every miss, including an agent's
  // guessed /api/<name>.json or /docs/<slug>.md, so the body says where the
  // machine-readable copies are. Hidden by [data-prerender] and cleared on
  // mount, so a person only ever sees the SPA's own not-found page.
  await writeFile(join(DIST, '404.html'), injectBody(template, NOT_FOUND_BODY), 'utf-8')

  // 7. Persist the hashes. Written last so a failed build cannot leave the map
  // claiming pages are current when their HTML was never produced.
  await saveLastmod()
  // The same hashes, published with the site. The next deploy compares its own
  // manifest against the live copy to find the pages that changed and submits
  // only those to IndexNow (tools/indexnow.mjs). Comparing against the live
  // site rather than tools/sitemap-lastmod.json matters: CI never commits that
  // file back, so it would report the same pages as changed on every deploy.
  const pageHashes = Object.fromEntries(Object.keys(lastmodNext).sort().map((k) => [k, lastmodNext[k].hash]))
  await writeFile(join(DIST, 'page-hashes.json'), JSON.stringify(pageHashes) + '\n', 'utf-8')
  const movedDates = Object.entries(lastmodNext).filter(([k, v]) => lastmodPrev[k]?.date !== v.date).length

  process.stdout.write(`prerender: ${written + 1} static pages · sitemap ${urls.length} urls (${docs.length} docs, ${demos.length} demos, ${comparisons.length} comparisons, ${solutions.length} solutions, ${blogPosts.length} blog posts, ${tagHubs.length} tag hubs, ${categoryArchives.length} category archives) · feed.xml ${feedItems.length} items · ${rasterCount}/${blogPosts.length} blog card PNGs · og-image.png ${ogPngWritten ? 'ok' : 'skipped'} · lastmod ${movedDates} moved\n`)
}

main().catch((err) => { console.error(err); process.exit(1) })
