// Server-side markdown → GitBook-style HTML (sidebar nav + rendered content).

import { Marked, Renderer } from "marked";
import { markdownShell, esc } from "./templates";
import { highlightCode, languageName } from "./highlight";
import { cacheSpace, getFile, listAll, sitePrefix } from "./storage";
import type { Sealed } from "./crypto";
import type { Gen } from "./generation";
import { encodePath } from "./ids";
import type { Env } from "./env";
import { RENDER_LIMITS, RENDER_VERSION } from "./config";

const usesMermaid = (md: string) => /```\s*mermaid/i.test(md);

function titleFromPath(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  return base.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// YAML front matter (Jekyll/Hugo/Obsidian convention). Marked has no notion of
// it: the opening `---` becomes an <hr> and the closing one turns the last YAML
// line into a setext <h2>. It's metadata, not content — strip it and keep only
// `title`. The block must open on line 1 and start with a `key:` so a document
// that merely begins with a thematic break isn't swallowed.
const FRONT_MATTER = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

export function splitFrontMatter(source: string): { title: string | null; body: string } {
  const m = FRONT_MATTER.exec(source);
  const yaml = m?.[1] ?? "";
  if (!m || !/^\s*[\w-]+[ \t]*:/.test(yaml)) return { title: null, body: source };
  // Trimmed outside the regex: a lazy capture before trailing blanks backtracks quadratically.
  const raw = /^title[ \t]*:(.*)$/m.exec(yaml)?.[1]?.trim();
  const title = raw?.replace(/^(["'])(.*)\1$/, "$2").trim() || null;
  return { title, body: source.slice(m[0].length) };
}

// Docs live at site-root-relative paths ("guide/intro.md"); links to them must be
// root-absolute so they work from any depth *without* a <base> tag — which would
// otherwise break relative links written inside a nested document.
export function docHref(path: string): string {
  return "/" + encodePath(path);
}

function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

// GitHub-ish slugs, deduped per document so repeated headings still deep-link.
function slugify(text: string, seen: Map<string, number>): string {
  const base =
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "") // drop the accents NFD just split off
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "section";
  const n = seen.get(base) ?? 0;
  seen.set(base, n + 1);
  return n ? `${base}-${n}` : base;
}

interface Heading {
  id: string;
  title: string;
  depth: number;
}

// A fresh parser per render: the heading renderer carries per-document state
// (slug dedupe, the collected outline), so a shared instance would leak it.
function createParser(headings: Heading[]) {
  const seen = new Map<string, number>();
  let highlightRemaining = RENDER_LIMITS.highlightTotalChars;
  let imageCount = 0;
  const parser = new Marked({ gfm: true, breaks: false });
  parser.use({
    renderer: {
      // ```mermaid becomes <pre class="mermaid"> for the client-side runtime the
      // shell loads; a known language gets highlighted here, at render time;
      // anything else stays plain, escaped text.
      //
      // Every code block is wrapped in a .codeblock div because <pre> is the
      // horizontal scroll container: the language label and the copy button are
      // positioned against the wrapper so they stay put while the code scrolls.
      code({ text, lang }) {
        const language = (lang ?? "").trim().split(/\s+/)[0]!;
        if (language === "mermaid") return `<pre class="mermaid">${esc(text)}</pre>`;
        const canHighlight = text.length <= RENDER_LIMITS.highlightBlockChars && text.length <= highlightRemaining;
        const highlighted = canHighlight ? highlightCode(text, language) : null;
        if (highlighted !== null) highlightRemaining -= text.length;
        const body =
          highlighted === null
            ? `<code${language ? ` class="language-${esc(language)}"` : ""}>${esc(text)}\n</code>`
            : `<code class="hljs">${highlighted}</code>`;
        const label = highlighted === null ? "" : ` data-lang="${esc(languageName(language) ?? language)}"`;
        return `<div class="codeblock"${label}><pre>${body}</pre></div>\n`;
      },
      heading({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        const title = plainText(html);
        const id = slugify(title, seen);
        if (depth >= 2 && depth <= 3) headings.push({ id, title, depth });
        // h1 is the page title — no self-link, it would only add noise.
        const anchor = depth === 1 ? "" : `<a class="anchor" href="#${id}" aria-label="Link to this section">#</a>`;
        return `<h${depth} id="${id}">${html}${anchor}</h${depth}>\n`;
      },
      // Wrap GFM tables at render time so the client doesn't reparent and reflow them on load.
      table(token) {
        return `<div class="scroll">${Renderer.prototype.table.call(this, token)}</div>\n`;
      },
      // Keep the first image eager for LCP; decode asynchronously and lazy-load the rest.
      image(token) {
        const html = Renderer.prototype.image.call(this, token);
        if (!html.startsWith("<img ")) return html;
        const attrs = imageCount++ === 0 ? ' decoding="async"' : ' loading="lazy" decoding="async"';
        return html.slice(0, -1) + attrs + ">";
      },
    },
  });
  return parser;
}

interface NavEntry {
  href: string;
  title: string;
  depth: number; // nesting level from SUMMARY.md indentation
}

const isSummary = (p: string) => /(^|\/)SUMMARY\.md$/i.test(p);

// SUMMARY.md (GitBook convention) defines nav order, titles and — through list
// indentation — the nav hierarchy.
export function parseSummary(summary: string): NavEntry[] {
  if (summary.length > RENDER_LIMITS.documentChars) return [];
  const out: NavEntry[] = [];
  const levels: number[] = []; // indent columns seen so far, ascending
  for (const line of summary.split(/\r?\n/)) {
    const m = /^(\s*)(?:[-*+]\s+|\d+[.)]\s+)?\[([^\]]*)\]\(([^)]+)\)/.exec(line);
    if (!m) continue;
    const href = m[3]!.trim().replace(/^\.?\//, "").split("#")[0]!;
    if (!/\.md$/i.test(href)) continue;
    const indent = m[1]!.replace(/\t/g, "    ").length;
    while (levels.length && levels[levels.length - 1]! > indent) levels.pop();
    if (!levels.length || levels[levels.length - 1]! < indent) levels.push(indent);
    out.push({ href, title: m[2]!.trim() || titleFromPath(href), depth: Math.min(levels.length - 1, 2) });
  }
  return out;
}

// Nav order: SUMMARY entries first (in its order), then any .md it forgot.
function navEntries(files: string[], nav: NavEntry[] | null): NavEntry[] {
  const pages = files.filter((f) => !isSummary(f)); // SUMMARY defines the nav, it isn't a page
  if (!nav?.length) return pages.map((p) => ({ href: p, title: titleFromPath(p), depth: 0 }));
  const listed = new Set(nav.map((n) => n.href));
  const pageSet = new Set(pages);
  return [
    ...nav.filter((n) => pageSet.has(n.href)),
    ...pages.filter((p) => !listed.has(p)).map((p) => ({ href: p, title: titleFromPath(p), depth: 0 })),
  ];
}

function renderSidebar(entries: NavEntry[], current: string): string {
  const items = entries
    .map(
      (e) =>
        `<li class="d${e.depth}"><a href="${esc(docHref(e.href))}"${e.href === current ? ' class="active" aria-current="page"' : ""}>${esc(e.title)}</a></li>`,
    )
    .join("");
  return `<ul>${items}</ul>`;
}

// "On this page" — only earns its column when there is something to navigate.
function renderToc(headings: Heading[]): string {
  if (headings.length < 3) return "";
  const items = headings
    .map((h) => `<li class="h${h.depth}"><a href="#${esc(h.id)}">${esc(h.title)}</a></li>`)
    .join("");
  return `<ul>${items}</ul>`;
}

function renderPager(entries: NavEntry[], current: string): string {
  const i = entries.findIndex((e) => e.href === current);
  if (i === -1) return "";
  const prev = entries[i - 1];
  const next = entries[i + 1];
  if (!prev && !next) return "";
  // The arrow sits on the label's line, not the title's: a long title wraps, and
  // an arrow beside it would end up floating next to whichever line it landed on.
  const arrow = (d: string) =>
    `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
  const label = { prev: `${arrow("M13 8H3M7 4 3 8l4 4")}Previous`, next: `Next${arrow("M3 8h10M9 4l4 4-4 4")}` };
  const link = (e: NavEntry, rel: "prev" | "next") =>
    `<a class="${rel}" href="${esc(docHref(e.href))}" rel="${rel}"><span class="dir">${label[rel]}</span>${esc(e.title)}</a>`;
  return `${prev ? link(prev, "prev") : "<span></span>"}${next ? link(next, "next") : ""}`;
}

async function loadSummaryNav(env: Env, username: string, siteId: string, files: string[], sealed: Sealed): Promise<NavEntry[] | null> {
  const summaryFile = files.find(isSummary);
  if (!summaryFile) return null;
  const obj = await getFile(env.SITES, sitePrefix(username, siteId) + summaryFile, sealed);
  if (!obj || !("body" in obj)) return null;
  if (obj.size > RENDER_LIMITS.documentChars * 4) {
    await obj.body.cancel();
    return null;
  }
  return parseSummary(await readMarkdownSource(obj));
}

// The site's .md listing + SUMMARY nav — loaded once per render and shareable
// across resolveTarget and the render so a request never lists twice.
export interface DocIndex {
  files: string[];
  nav: NavEntry[] | null;
}

export interface LoadedDocIndex extends DocIndex {
  listing?: R2Object[];
}

// Share the small navigation index across every page of this generation. The
// full listing, when needed for a file homepage, stays local to this request.
export async function loadDocIndexCached(env: Env, ctx: ExecutionContext, username: string, siteId: string, gen: Gen, sealed: Sealed): Promise<LoadedDocIndex> {
  const key = (g: number) => new Request(`https://as-doc-index.internal/${cacheSpace(username, siteId, sealed.tag)}/g${g}/r${RENDER_VERSION}`);
  if (gen.guess !== null) {
    const hit = await caches.default.match(key(gen.guess));
    if (hit) {
      gen.cached = true;
      return hit.json<DocIndex>();
    }
  }
  const prefix = sitePrefix(username, siteId);
  const listing = await listAll(env.SITES, prefix);
  const files = listing.map(o => o.key.slice(prefix.length))
    .filter(path => /\.md$/i.test(path) && !path.startsWith("_"))
    .sort();
  const index = { files, nav: await loadSummaryNav(env, username, siteId, files, sealed) };
  ctx.waitUntil(gen.confirmed.then(g => g === null ? undefined : caches.default.put(key(g), new Response(JSON.stringify(index), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=31536000, immutable" },
  }))).catch(() => {}));
  return files.length ? index : { ...index, listing };
}

// Read only enough to decide whether this is a render or a source preview.
// Large uploaded documents remain available through the unchanged ?raw stream.
export async function readMarkdownSource(obj: R2ObjectBody): Promise<string> {
  const reader = obj.body.getReader();
  const decoder = new TextDecoder();
  let source = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return source + decoder.decode();
      source += decoder.decode(value, { stream: true });
      if (source.length > RENDER_LIMITS.documentChars) {
        await reader.cancel();
        // One extra character marks an oversized source for renderDoc.
        return source.slice(0, RENDER_LIMITS.documentChars + 1);
      }
    }
  } finally { reader.releaseLock(); }
}

// marked walks each container level (blockquote, list item) by copying what is
// left of it and recursing, with no depth limit, so a document of deep nesting
// costs time per level and can overflow the stack. A line's leading markers and
// indentation give an upper bound on its depth; past this one the page shows its
// source. Real documents stay far below it.
const MAX_NESTING = 40;
function tooDeep(body: string): boolean {
  for (const [prefix] of body.matchAll(/^(?:[ \t>]|(?:[*+-]|\d{1,9}[.)])(?=[ \t]))+/gm)) {
    let depth = 0;
    let indent = 0;
    for (const ch of prefix) {
      if (ch === " ") indent++;
      else if (ch === "\t") indent += 4;
      else if (ch === ">" || ch === "*" || ch === "+" || ch === "-" || ch === "." || ch === ")") depth++;
    }
    // Indentation alone is a code block or a continuation, not a new level.
    if (depth && depth + (indent >> 1) > MAX_NESTING) return true;
  }
  return false;
}

// Pure part of the render, so it can be exercised without R2.
export function renderDoc(siteId: string, mdPath: string, source: string, index: DocIndex): string {
  const headings: Heading[] = [];
  const oversized = source.length > RENDER_LIMITS.documentChars;
  if (oversized) source = source.slice(0, RENDER_LIMITS.documentChars);
  const front = splitFrontMatter(source);
  const h1 = front.body.match(/^#\s+(.+)$/m);
  // A front-matter title with no H1 of its own becomes the page heading, the way
  // static site generators show it.
  const body = front.title && !h1 ? `# ${front.title}\n\n${front.body}` : front.body;
  const preview = (why: string) =>
    `<p>${why} <a href="${esc(docHref(mdPath))}?raw">Open the complete source</a>.</p><pre>${esc(source)}</pre>`;
  let contentHtml: string;
  if (oversized) contentHtml = preview("Preview of a large document.");
  else if (tooDeep(body)) contentHtml = preview("This document nests too deeply to render.");
  else {
    try { contentHtml = createParser(headings).parse(body, { async: false }); }
    // marked recurses once per nesting level, so a level the scan above missed
    // can still overflow the stack: the page then shows its source instead of a 500.
    catch { headings.length = 0; contentHtml = preview("This document could not be rendered."); }
  }
  const entries = navEntries(index.files, index.nav);

  const title = front.title ?? (h1 ? h1[1]!.trim() : titleFromPath(mdPath));

  return markdownShell({
    siteId,
    title,
    contentHtml,
    source,
    // The sidebar is for getting to the other pages; a lone document has none.
    sidebarHtml: entries.some((e) => e.href !== mdPath) ? renderSidebar(entries, mdPath) : "",
    tocHtml: renderToc(headings),
    pagerHtml: renderPager(entries, mdPath),
    mermaid: !oversized && usesMermaid(source),
  });
}

// The doc shown at `/` for a markdown-only site: first SUMMARY entry, else README.
export function homeDoc({ files, nav }: DocIndex): string | null {
  if (!files.length) return null;
  const fileSet = new Set(files);
  const first = nav?.find((n) => fileSet.has(n.href));
  return first?.href ?? files.find((f) => /^readme\.md$/i.test(f)) ?? files.find((f) => !isSummary(f)) ?? files[0]!;
}
