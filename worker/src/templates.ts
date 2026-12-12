// Branded HTML the Worker generates: interstitial, share widget, live-reload probe, markdown shell, file index, 404.

import { LIVE } from "./config";
// Browser scripts, written readably in ./client/*.ts and minified into strings by
// scripts/build-client.mjs. Each reads its parameters from data- attributes on
// its own <script> tag.
import { encodePath } from "./ids";
import LIVE_JS from "./client/gen/live";
import COPY_LINK_JS from "./client/gen/copy-link";
import DOC_JS from "./client/gen/doc";
import ENTRANCE_JS from "./client/gen/entrance";

export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function compactCss(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s*\n\s*/g, "").trim();
}

const SHELL_CSS = compactCss(`
:root{--bg:#0c0d0f;--fg:#e9e7e2;--muted:#83868c;--accent:#f2b544;--card:#141518;--border:#23252a}
*{box-sizing:border-box}
body{margin:0;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--fg)}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
`);

export function interstitialHtml(opts: { siteId: string; apexHost: string; wrong?: boolean; abuse?: string | null }): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Private share · agenthost</title>
<style>${SHELL_CSS}
.wrap{min-height:100vh;display:grid;place-items:center;padding:24px}
.card{width:100%;max-width:380px;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:28px}
h1{font-size:18px;margin:0 0 6px}p{color:var(--muted);margin:0 0 20px;font-size:14px}
form{display:flex;gap:8px}
input{flex:1;background:#0c0d0f;border:1px solid var(--border);color:var(--fg);border-radius:9px;padding:11px 12px;font-size:15px}
input:focus{outline:2px solid var(--accent);border-color:transparent}
button{background:var(--accent);color:#0c0d0f;border:0;border-radius:9px;padding:0 16px;font-size:15px;font-weight:600;cursor:pointer}
.err{color:#ff6b6b;font-size:13px;margin-top:12px}.brand{font-size:12px;color:var(--muted);margin-top:18px;text-align:center}
</style></head><body><div class="wrap"><div class="card">
<h1>🔒 This share is private</h1>
<p>Enter the access key to continue.</p>
<form method="GET" action="">
<input name="k" type="text" autocomplete="off" autofocus placeholder="access key" aria-label="access key">
<button type="submit">Enter</button>
</form>
${opts.wrong ? '<div class="err">Incorrect key — try again.</div>' : ""}
<div class="brand">hosted on <a href="https://${esc(opts.apexHost)}">${esc(opts.apexHost)}</a>${opts.abuse ? ` · <a href="${esc(opts.abuse)}">Report abuse</a>` : ""}</div>
</div></div></body></html>`;
}

export function shareWidget(shareUrl: string): string {
  return `<div id="as-share" style="position:fixed;right:16px;bottom:16px;z-index:2147483647;font:13px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
<button id="as-share-btn" style="display:flex;align-items:center;gap:7px;background:#16181c;color:#e9e7e2;border:1px solid #32343a;border-radius:999px;padding:9px 15px;font-weight:500;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.28)">
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
<span id="as-share-label">Share</span></button></div>
<script data-url="${esc(shareUrl)}" data-button="as-share-btn" data-label="as-share-label">${COPY_LINK_JS}</script>`;
}

// Drops a just-used access key from the address bar, history and later Referers
// without the round trip a redirect costs. Injected as early in the page as the
// markup allows, so the page's own scripts see the URL they would after one.
export const STRIP_KEY_SCRIPT = `<script>(function(){try{var u=new URL(location.href);u.searchParams.delete("k");history.replaceState(history.state,"",u.pathname+u.search+u.hash)}catch(e){}})()</script>`;

const LIVE_CFG = esc(JSON.stringify(LIVE));

// Live reload, injected next to the Share widget on every served HTML page. The
// behaviour is documented in client/live.ts; the version tag and the LIVE tuning
// constants ride along as data- attributes so config.ts stays the single source.
export function liveScript(version: string, lastDeployAt = 0): string {
  return `<script data-version="${esc(version)}" data-deployed-at="${lastDeployAt}" data-cfg="${LIVE_CFG}">${LIVE_JS}</script>`;
}

// Docs shell: a reading page. Prose is set in a system old-style serif at a
// ~90-character measure, centered on the page; navigation, tables and labels
// are in the system sans, code in mono. No accent color — ink, one muted grey
// and a wash for code — so the document's own content is the only thing that
// stands out. Follows the reader's color scheme both ways.
const DOC_CSS = compactCss(`
:root{color-scheme:light dark;--measure:800px;--gutter:48px;
--bg:#fff;--fg:#242422;--dim:#6d6c68;--line:#e6e5e1;--wash:#f4f4f1;--sel:rgba(36,36,34,.14);
--serif:"Iowan Old Style","Palatino Linotype",Palatino,"URW Palladio L",P052,Georgia,serif;
--sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
--add:#1b6b3a;--del:#a32b2b;
/* VS Code Light+ token colors */
--t-comment:#008000;--t-keyword:#0000ff;--t-type:#267f99;--t-function:#795e26;--t-string:#a31515;
--t-number:#098658;--t-variable:#001080;--t-tag:#800000;--t-regexp:#811f3f;--t-meta:#0000ff;
/* the tick of a done task, in the page color; a data URI cannot read var(--bg) */
--tick:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23fff' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3.6 8.4l2.9 2.9 5.9-6.4'/%3E%3C/svg%3E")}
@media(prefers-color-scheme:dark){:root{--bg:#191918;--fg:#e6e4df;--dim:#9b9993;--line:#30302d;--wash:#232321;--sel:rgba(230,228,223,.2);--tick:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23191918' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3.6 8.4l2.9 2.9 5.9-6.4'/%3E%3C/svg%3E");--add:#7bc98e;--del:#f08a8a;/* VS Code Dark+ */--t-comment:#6a9955;--t-keyword:#569cd6;--t-type:#4ec9b0;--t-function:#dcdcaa;--t-string:#ce9178;--t-number:#b5cea8;--t-variable:#9cdcfe;--t-tag:#569cd6;--t-regexp:#d16969;--t-meta:#569cd6}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:400 18px/1.65 var(--serif);font-kerning:normal}
::selection{background:var(--sel)}
a{color:inherit;text-decoration:none}
:focus-visible{outline:2px solid var(--fg);outline-offset:3px;border-radius:2px}

/* Three tracks with the reading column in the middle one, so the text is
   centered on the page whether or not it has a sidebar or an outline. */
.layout{position:relative;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,calc(var(--measure) + 2*var(--gutter))) minmax(0,1fr);align-items:start;max-width:1520px;margin-inline:auto}
/* With a sidebar the two rails are fixed and the column centers in the space
   between them, so whatever width is left over becomes air on both sides of
   the text. The outline rail stays reserved on a page that has no outline:
   the column must not jump sideways from one page of a share to the next. */
.layout.has-nav{grid-template-columns:264px minmax(0,1fr) 240px}

/* ---- sidebar: only on a share with more than one page ---- */
.sidebar{grid-column:1;grid-row:1;position:sticky;top:0;max-height:100vh;overflow-y:auto;width:264px;padding:98px 24px 48px 32px;font:400 14px/1.4 var(--sans)}
.site{display:block;margin-bottom:12px;font-weight:600;overflow-wrap:anywhere}
.sidebar ul{list-style:none;margin:0;padding:0}
.sidebar li a{display:block;padding:5px 0;color:var(--dim);transition:color .15s}
.sidebar,.toc,pre,.scroll{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dim) 45%,transparent) transparent}
.sidebar li a:hover{color:var(--fg)}
.sidebar li a.active{color:var(--fg);font-weight:600}
.sidebar .d1 a{padding-left:14px}.sidebar .d2 a{padding-left:28px}
.nav-btn,.nav-state{display:none}

/* ---- content ---- */
.content{grid-column:2;grid-row:1;padding:88px var(--gutter) 120px;min-width:0}
article,.pager,.raw{max-width:var(--measure);margin-inline:auto}
article>:first-child{margin-top:0}
h1,h2,h3,h4,h5,h6{font-weight:600;line-height:1.25;overflow-wrap:break-word;text-wrap:balance}
h1{font-size:2.1em;line-height:1.15;letter-spacing:-.012em;margin:0 0 .8em}
h2{font-size:1.5em;margin:2.1em 0 .6em}
h3{font-size:1.2em;margin:1.8em 0 .5em}
h4{font-size:1em;margin:1.7em 0 .4em}
h5,h6{font:600 .78em/1.4 var(--sans);color:var(--dim);margin:2em 0 .5em}
/* a deep-linked heading stops short of the window's edge */
h1,h2,h3,h4,h5,h6{scroll-margin-top:28px}
/* the section link hangs in the margin, so showing it never moves the heading */
h2,h3,h4{position:relative}
.anchor{position:absolute;right:100%;top:0;padding-right:.3em;opacity:0;color:var(--dim);font-weight:400;transition:opacity .15s}
h2:hover .anchor,h3:hover .anchor,h4:hover .anchor,.anchor:focus{opacity:1}
p,ul,ol,dl,blockquote,table,pre,details{margin:0 0 1.3em}
p{text-wrap:pretty}
ul,ol{padding-left:1.4em}li{margin:.3em 0}li>ul,li>ol{margin:.3em 0}
li::marker{color:var(--dim)}
/* a thematic break is a pause, not a wall: a short rule in the middle */
hr{border:0;border-top:1px solid var(--dim);width:72px;margin:3em auto;opacity:.55}
blockquote{border-left:2px solid color-mix(in srgb,var(--dim) 50%,transparent);padding:.1em 0 .1em 1.2em}
blockquote>:last-child{margin-bottom:0}
img,video{max-width:100%;height:auto}
strong{font-weight:600}
summary{cursor:pointer;font-weight:600}
summary::marker{color:var(--dim)}
details[open]>summary{margin-bottom:.6em}
mark{background:color-mix(in srgb,#f5c542 40%,transparent);color:inherit;padding:.05em .15em;border-radius:2px}
sup,sub{line-height:0;font-size:.72em}
figure{margin:0 0 1.3em}
figcaption{margin-top:.6em;color:var(--dim);font:400 13.5px/1.45 var(--sans);text-align:center}
dt{font-weight:600}dd{margin:0 0 .6em 1.4em}
kbd{font:500 .72em var(--mono);border:1px solid var(--line);border-bottom-width:2px;border-radius:4px;padding:1px 5px;background:var(--wash)}
abbr{text-decoration-color:var(--dim)}
article a{text-decoration:underline;text-decoration-thickness:1px;text-decoration-color:color-mix(in srgb,currentColor 38%,transparent);text-underline-offset:.2em;transition:text-decoration-color .15s}
article a:hover{text-decoration-color:currentColor}
article .anchor{text-decoration:none}

/* GFM task lists — no bullet, and a drawn box instead of the native one: the
   checkboxes are disabled, which the browser would grey out as if unavailable */
li:has(>input[type=checkbox]){list-style:none;margin-left:-1.4em;padding-left:1.4em}
li>input[type=checkbox]{-webkit-appearance:none;appearance:none;width:.86em;height:.86em;margin:0 .54em 0 -1.4em;border:1px solid var(--dim);border-radius:3px;vertical-align:-.07em;opacity:1}
li>input[type=checkbox]:checked{border-color:var(--fg);background:var(--fg) var(--tick) center/100% no-repeat}

/* ---- source view: the same pure-CSS checkbox trick as the nav, so the raw
   markdown is one click away and still there with JS off ---- */
.raw-state{position:absolute;width:1px;height:1px;opacity:0;margin:0}
/* above the outline: its sticky column reaches the top of the page and, coming
   later in the document, would otherwise sit over these and swallow the clicks */
.doc-actions{position:absolute;z-index:1;top:20px;right:24px;display:flex;gap:2px}
.act{background:0;border:0;border-radius:6px;color:var(--dim);font:400 13px/1 var(--sans);padding:8px 10px;cursor:pointer;transition:color .15s,background-color .15s}
.act:hover{color:var(--fg);background:var(--wash)}
#raw:focus-visible~.layout .act[for=raw]{outline:2px solid var(--fg);outline-offset:3px}
.act .rendered{display:none}
/* the copy button doc.ts adds belongs to the source view only */
.copy-src{display:none}
#raw:checked~.layout .copy-src{display:block}
.raw{display:none;white-space:pre-wrap;overflow-wrap:anywhere;background:0;border-radius:0;padding:0;font:400 14px/1.7 var(--mono)}
#raw:checked~.layout .act .rendered{display:inline}
#raw:checked~.layout .act .source{display:none}
/* the toc column stays reserved while its links are hidden, so toggling the
   source never shifts the text sideways */
#raw:checked~.layout article,#raw:checked~.layout .pager,#raw:checked~.layout .toc{display:none}
#raw:checked~.layout .raw{display:block}

/* ---- code ---- */
code,samp{font-family:var(--mono);font-size:.84em}
:not(pre)>code{background:var(--wash);padding:.12em .36em;border-radius:4px;overflow-wrap:anywhere}
pre{background:var(--wash);border-radius:8px;padding:16px 18px;overflow-x:auto;font:400 13.5px/1.6 var(--mono)}
pre code{background:0;padding:0;font-size:inherit}
pre.mermaid{background:0;padding:0;text-align:center;line-height:normal}
pre.mermaid svg{max-width:100%;height:auto}
/* the wrapper, not the <pre>, is the positioning context: <pre> scrolls, so
   anything absolute inside it would scroll away with the code */
.codeblock{position:relative;margin:0 0 1.3em}
.codeblock pre{margin:0}
/* A block hangs into the gutter by its own padding, so the code's first column
   lines up with the prose and the wash is what sticks out. */
.codeblock,article>pre{margin-inline:-18px}
.copy{position:absolute;top:8px;right:8px;opacity:0;transition:opacity .12s;background:var(--bg);color:var(--dim);border:1px solid var(--line);border-radius:5px;padding:4px 9px;font:400 12px var(--sans);cursor:pointer}
.codeblock:hover .copy,.copy:focus{opacity:1}.copy:hover{color:var(--fg)}
/* the language label hands its corner over to the copy button on hover; its
   own patch of wash keeps a long first line from running through it */
.codeblock[data-lang]::before{content:attr(data-lang);position:absolute;top:7px;right:8px;padding:3px 7px;border-radius:5px;background:var(--wash);font:400 12px var(--sans);color:var(--dim);transition:opacity .12s}
.codeblock[data-lang]:hover::before{opacity:0}

/* Syntax: VS Code's own token colors — Dark+ and Light+ — because a code block
   should look like the editor the reader already reads code in. */
.hljs-comment,.hljs-quote{color:var(--t-comment)}
.hljs-keyword,.hljs-literal,.hljs-selector-tag,.hljs-doctag,.hljs-meta .hljs-keyword{color:var(--t-keyword)}
.hljs-built_in,.hljs-type,.hljs-title.class_,.hljs-class .hljs-title{color:var(--t-type)}
.hljs-title,.hljs-title.function_,.hljs-section{color:var(--t-function)}
.hljs-string,.hljs-meta .hljs-string,.hljs-char.escape_{color:var(--t-string)}
.hljs-number,.hljs-symbol,.hljs-bullet{color:var(--t-number)}
.hljs-attr,.hljs-attribute,.hljs-variable,.hljs-template-variable,.hljs-property,.hljs-params,.hljs-selector-attr,.hljs-selector-pseudo,.hljs-link{color:var(--t-variable)}
.hljs-name,.hljs-selector-class,.hljs-selector-id{color:var(--t-tag)}
.hljs-regexp{color:var(--t-regexp)}
.hljs-meta{color:var(--t-meta)}
.hljs-emphasis{font-style:italic}.hljs-strong{font-weight:600}
.hljs-addition{color:var(--add)}.hljs-deletion{color:var(--del)}

/* ---- tables: sans with aligned figures, ruled between rows only. No
   text-align on the cells themselves — that would override the column
   alignment Markdown sets through the align attribute. ---- */
.scroll{overflow-x:auto;margin:0 0 1.3em}
.scroll>table{margin:0}
table{border-collapse:collapse;width:100%;font:400 14.5px/1.5 var(--sans);font-variant-numeric:tabular-nums}
th,td{border-bottom:1px solid var(--line);padding:9px 24px 9px 0;vertical-align:top}
th:last-child,td:last-child{padding-right:0}
th{font-weight:600;border-bottom-color:var(--dim)}
th:not([align]){text-align:left}
td code,th code{font-size:.9em}

/* ---- on this page ---- */
.toc{grid-column:3;grid-row:1;position:sticky;top:0;max-height:100vh;overflow-y:auto;width:220px;margin-left:32px;padding:98px 16px 48px 0;font:400 13px/1.45 var(--sans)}
.has-nav .toc{width:auto;margin-left:0;padding-right:24px}
.toc h2{all:unset;display:block;font-weight:600;margin-bottom:10px}
.toc ul{position:relative;list-style:none;margin:0;padding:0;border-left:1px solid var(--line)}
.toc li{margin:0}
.toc a{display:block;padding:4px 0 4px 14px;color:var(--dim);transition:color .15s}
.toc a:hover,.toc a[aria-current]{color:var(--fg)}
.toc .h3 a{padding-left:26px}
/* where the reader is: one bar on the list's rule, moved by doc.ts through
   --y and --h. Without JS both stay unset and the bar has no height. */
.toc ul::before{content:"";position:absolute;left:-1px;top:0;width:1px;height:var(--h,0px);transform:translateY(var(--y,0px));background:var(--fg);transition:transform .28s cubic-bezier(.2,.7,.2,1),height .28s cubic-bezier(.2,.7,.2,1)}

/* ---- prev / next: the neighbouring pages, each under a small direction
   label with its arrow. Hovering nudges the arrow the way the link goes. ---- */
.pager{display:flex;justify-content:space-between;gap:32px;margin-top:88px;border-top:1px solid var(--line);padding-top:28px}
.pager a{flex:0 1 46%;font-size:1.1em;font-weight:600;line-height:1.3;text-wrap:balance}
.pager .next{margin-left:auto;text-align:right}
.pager .dir{display:flex;align-items:center;gap:6px;margin-bottom:5px;color:var(--dim);font:400 13px/1.6 var(--sans);transition:color .15s}
.pager .next .dir{justify-content:flex-end}
.pager svg{flex:none;width:15px;height:15px;transition:transform .2s cubic-bezier(.2,.7,.2,1)}
.pager a:hover .dir{color:var(--fg)}
.pager .prev:hover svg{transform:translateX(-3px)}
.pager .next:hover svg{transform:translateX(3px)}

/* ---- motion: one entrance — the text rises into place and the outline
   follows it in. The sidebar never animates, so it holds still while pages
   change beside it. client/entrance.ts sets .still to skip the entrance on a
   reload and under a view transition; moving between the pages of a share is
   that cross-fade. ---- */
@keyframes rise{from{opacity:0;transform:translateY(14px)}}
@keyframes fade{from{opacity:0}}
@media(prefers-reduced-motion:no-preference){
html{scroll-behavior:smooth}
@view-transition{navigation:auto}
::view-transition-old(root),::view-transition-new(root){animation-duration:.22s}
article,.raw{animation:rise .7s cubic-bezier(.16,1,.3,1) backwards}
.toc{animation:fade .6s ease .3s backwards}
.copy-src{animation:fade .25s ease backwards}
@media(max-width:900px){#nav:checked~.layout .sidebar ul{animation:fade .2s ease backwards}}
.still article,.still .raw,.still .toc{animation:none}
}
@media(prefers-reduced-motion:reduce){*,::before,::after{transition:none!important}}

/* ---- too narrow to keep the outline at a comfortable distance from the
   text: it goes, and with a sidebar the column centers in what is left ---- */
@media(max-width:1439px){
.layout.has-nav{grid-template-columns:264px minmax(0,1fr)}
.toc{display:none}
}

/* ---- mobile: the sidebar collapses behind a pure-CSS toggle ---- */
@media(max-width:900px){
:root{--gutter:22px}
body{font-size:17px}
.layout,.layout.has-nav{display:block}
.sidebar{position:static;max-height:none;width:auto;border-bottom:1px solid var(--line);padding:14px var(--gutter)}
.site{display:inline-block;margin:0;line-height:26px}
/* the checkbox is the open/closed state: invisible, but still tab-reachable */
.nav-state{display:block;position:absolute;width:1px;height:1px;opacity:0;margin:0}
.nav-btn{display:block;float:right;color:var(--dim);cursor:pointer;padding:1px 0 0}
.nav-btn svg{display:block;width:22px;height:22px}
.nav-btn .close{display:none}
#nav:checked~.layout .nav-btn .open{display:none}
#nav:checked~.layout .nav-btn .close{display:block}
#nav:focus-visible~.layout .nav-btn{outline:2px solid var(--fg);outline-offset:4px;border-radius:3px}
.sidebar ul{display:none;padding-top:10px;clear:both}
#nav:checked~.layout .sidebar ul{display:block}
.content{padding:16px var(--gutter) 88px}
.doc-actions{position:static;justify-content:flex-end;margin:0 -10px 18px 0}
h1{font-size:1.75em}h2{font-size:1.35em}
pre{font-size:13px}.raw{font-size:13px}
/* a table scrolls in its wrapper instead of squeezing into four unreadable columns */
table{min-width:34em}
}
@media print{
.sidebar,.toc,.pager,.copy,.anchor,.doc-actions,.raw,#as-share{display:none!important}
article{animation:none}
.layout,.layout.has-nav{display:block;max-width:none}
.content{padding:0}article{display:block!important;max-width:none}
pre,:not(pre)>code{background:0}
}
`);

// An exact version: a published one never changes, so no later release reaches these pages unreviewed.
const MERMAID_URL = "https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.esm.min.mjs";
const MERMAID_HEAD = `<link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin><link rel="modulepreload" href="${MERMAID_URL}">`;
// Prefetch sibling doc pages on hover/pointerdown: Chromium's speculation rules
// cache serves them even with Cache-Control: private, no-cache.
const DOC_PREFETCH = `<script type="speculationrules">{"prefetch":[{"where":{"and":[{"selector_matches":".sidebar a, .pager a"},{"not":{"selector_matches":"[aria-current]"}}]},"eagerness":"moderate"}]}</script>`;

// Hamburger / close, drawn once and swapped by the nav checkbox in CSS.
const MENU_ICONS =
  '<svg class="open" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 6h18M3 12h18M3 18h18"/></svg>' +
  '<svg class="close" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/></svg>';

export function markdownShell(opts: {
  siteId: string;
  title: string;
  contentHtml: string;
  source: string;
  sidebarHtml: string;
  tocHtml?: string;
  pagerHtml?: string;
  mermaid?: boolean;
}): string {
  // Mermaid diagrams render client-side from <pre class="mermaid"> blocks. Loaded
  // lazily as an ES module only on pages that actually use a ```mermaid fence,
  // and themed to whatever scheme the reader's OS is in.
  const mermaidScript = opts.mermaid
    ? `<script type="module">import m from "${MERMAID_URL}";m.initialize({startOnLoad:true,theme:matchMedia("(prefers-color-scheme:dark)").matches?"dark":"neutral"});</script>`
    : "";
  const toc = opts.tocHtml
    ? `<aside class="toc"><h2>On this page</h2>${opts.tocHtml}</aside>`
    : "";
  const pager = opts.pagerHtml ? `<nav class="pager">${opts.pagerHtml}</nav>` : "";
  // A share with a single page has nothing to navigate to: no sidebar, no menu.
  const nav = opts.sidebarHtml
    ? `<nav class="sidebar"><label class="nav-btn" for="nav" aria-hidden="true">${MENU_ICONS}</label><a class="site" href="/">${esc(opts.siteId)}</a>${opts.sidebarHtml}</nav>`
    : "";
  const prefetch = nav || pager ? DOC_PREFETCH : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(opts.title)} · ${esc(opts.siteId)}</title>${opts.mermaid ? `\n${MERMAID_HEAD}` : ""}
<style>${DOC_CSS}</style><script>${ENTRANCE_JS}</script></head><body>
${nav ? '<input type="checkbox" id="nav" class="nav-state" aria-label="Menu">' : ""}
<input type="checkbox" id="raw" class="raw-state" aria-label="Show markdown source">
<div class="layout${toc ? " has-toc" : ""}${nav ? " has-nav" : ""}">
${nav}
<main class="content">
<div class="doc-actions"><label class="act" for="raw"><span class="source">View Markdown</span><span class="rendered">View page</span></label></div>
<article>${opts.contentHtml}</article><pre class="raw" id="raw-src">${esc(opts.source)}</pre>${pager}</main>
${toc}</div>
<script>${DOC_JS}</script>${prefetch}${mermaidScript}</body></html>`;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

const fileHref = (path: string) => "/" + encodePath(path);

function preview(path: string, contentType: string): string {
  const src = esc(fileHref(path));
  const type = contentType.split(";")[0]!;
  if (type.startsWith("image/")) return `<img class="preview" src="${src}" alt="" fetchpriority="high" decoding="async">`;
  if (type.startsWith("video/")) return `<video class="preview" src="${src}" controls preload="metadata"></video>`;
  if (type.startsWith("audio/")) return `<audio class="preview" src="${src}" controls preload="metadata"></audio>`;
  if (type === "application/pdf") return `<iframe class="preview pdf" src="${src}" title="${esc(path)}"></iframe>`;
  return "";
}

// What `/` shows for a share with no index.html and no Markdown: the one file,
// previewed when the browser can show it, or the list of files.
export function fileIndexHtml(opts: { siteId: string; files: { path: string; bytes: number; contentType: string }[] }): string {
  const { files } = opts;
  const single = files.length === 1 ? files[0]! : null;
  const preload = single && single.contentType.split(";")[0]!.startsWith("image/")
    ? `<link rel="preload" as="image" href="${esc(fileHref(single.path))}">`
    : "";
  const download = (path: string) => `${esc(fileHref(path))}?download`;
  const body = single
    ? `${preview(single.path, single.contentType)}
<h1>${esc(single.path)}</h1><div class="meta">${esc(formatBytes(single.bytes))} · ${esc(single.contentType.split(";")[0]!)}</div>
<div class="actions"><a class="button primary" href="${download(single.path)}">Download</a><a class="button" href="${esc(fileHref(single.path))}">Open</a></div>`
    : `<h1>${esc(opts.siteId)}</h1><div class="meta">${files.length} files · ${esc(formatBytes(files.reduce((n, f) => n + f.bytes, 0)))}</div>
${files.length ? `<ul class="files">${files.map(f => `<li><a href="${esc(fileHref(f.path))}">${esc(f.path)}</a><span>${esc(formatBytes(f.bytes))}</span><a class="dl" href="${download(f.path)}" aria-label="Download ${esc(f.path)}">↓</a></li>`).join("")}</ul>` : ""}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(single?.path ?? opts.siteId)} · agenthost</title>${preload}
<style>
:root{color-scheme:light dark;--bg:#f5f7fa;--surface:#fff;--text:#111827;--muted:#667085;--line:#d9dee7;--button:#1d4ed8;--button-text:#fff;--shadow:0 18px 50px rgba(28,39,60,.10)}
@media(prefers-color-scheme:dark){:root{--bg:#0d1117;--surface:#161b22;--text:#f0f3f6;--muted:#9aa7b5;--line:#30363d;--button:#4f8cff;--button-text:#07101f;--shadow:0 18px 50px rgba(0,0,0,.32)}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.card{width:min(100%,${single ? "760px" : "620px"});background:var(--surface);border:1px solid var(--line);box-shadow:var(--shadow);padding:32px}
h1{font-size:22px;line-height:1.25;letter-spacing:-.02em;overflow-wrap:anywhere;margin:0 0 8px}.meta{color:var(--muted);font-size:13px;margin-bottom:24px}
.preview{display:block;width:100%;max-height:70vh;object-fit:contain;background:#000;margin-bottom:24px}audio.preview{background:none}.pdf{height:70vh;border:1px solid var(--line);background:#fff}
.actions{display:flex;gap:10px;flex-wrap:wrap}
.button{min-height:46px;display:flex;align-items:center;justify-content:center;border:1px solid var(--line);padding:0 18px;color:var(--text);font:600 14px/1 inherit;text-decoration:none}.button.primary{background:var(--button);border-color:var(--button);color:var(--button-text)}.button:hover{filter:brightness(.96)}
.files{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
.files li{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:16px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line)}
.files a{color:var(--text);overflow-wrap:anywhere;text-decoration:none}.files a:hover{text-decoration:underline}.files span{color:var(--muted);font-size:13px}.files .dl{color:var(--button);font-weight:600}
.brand{margin-top:24px;color:var(--muted);font-size:12px}.brand a{color:inherit}
@media(max-width:460px){.card{padding:24px}.button{flex:1}}
</style></head><body><main class="card">
${body}
<div class="brand">Shared with <a href="https://agenthost.page">agenthost</a></div>
</main></body></html>`;
}

function errorHtml(code: number, heading: string, message: string, h1Size: number): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${code} · agenthost</title>
<style>${SHELL_CSS}.wrap{min-height:100vh;display:grid;place-items:center;text-align:center;padding:24px}
h1{font-size:${h1Size}px;margin:0}p{color:var(--muted)}</style></head>
<body><div class="wrap"><div><h1>${heading}</h1><p>${message}</p></div></div></body></html>`;
}

export const notFoundHtml = () => errorHtml(404, "404", "This page could not be found.", 64);
export const goneHtml = () => errorHtml(410, "410 Gone", "This share has been removed.", 48);
