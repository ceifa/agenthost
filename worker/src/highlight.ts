// Syntax highlighting at render time: highlight.js core plus a curated language
// set. Server-side because the render is cached per deploy — the reader pays
// nothing, and the page needs no script and no CDN to be complete.
//
// Only *declared* languages are highlighted. Auto-detection is a coin flip on
// short snippets and costs CPU on every fence, so an unlabelled block stays
// plain text, which is what it actually is.

import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import lua from "highlight.js/lib/languages/lua";
import markdown from "highlight.js/lib/languages/markdown";
import nginx from "highlight.js/lib/languages/nginx";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

// Register each grammar on demand rather than at module load: Worker cold
// starts for the landing page, static assets, HTML sites, /_gen, and cached
// Markdown skip compiling all 27 highlight.js grammars up front.
const LANGUAGES = {
  bash,
  c,
  cpp,
  csharp,
  css,
  diff,
  dockerfile,
  go,
  graphql,
  ini,
  java,
  javascript,
  json,
  kotlin,
  lua,
  markdown,
  nginx,
  php,
  python,
  ruby,
  rust,
  scss,
  sql,
  swift,
  typescript,
  xml,
  yaml,
};

type LanguageKey = keyof typeof LANGUAGES;

const ALIASES = new Map<string, LanguageKey>(Object.entries({
  bash: "bash", sh: "bash", zsh: "bash",
  c: "c", h: "c",
  cpp: "cpp", cc: "cpp", "c++": "cpp", "h++": "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", cxx: "cpp",
  csharp: "csharp", cs: "csharp", "c#": "csharp",
  css: "css",
  diff: "diff", patch: "diff",
  dockerfile: "dockerfile", docker: "dockerfile",
  go: "go", golang: "go",
  graphql: "graphql", gql: "graphql",
  ini: "ini", toml: "ini",
  java: "java", jsp: "java",
  javascript: "javascript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", json5: "json",
  kotlin: "kotlin", kt: "kotlin", kts: "kotlin", ktm: "kotlin", ktx: "kotlin",
  lua: "lua", pluto: "lua",
  markdown: "markdown", md: "markdown", mkdown: "markdown", mkd: "markdown",
  nginx: "nginx", nginxconf: "nginx",
  php: "php",
  python: "python", py: "python", gyp: "python", ipython: "python",
  ruby: "ruby", rb: "ruby", gemspec: "ruby", podspec: "ruby", thor: "ruby", irb: "ruby",
  rust: "rust", rs: "rust",
  scss: "scss",
  sql: "sql",
  swift: "swift",
  typescript: "typescript", ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  xml: "xml", html: "xml", xhtml: "xml", rss: "xml", atom: "xml", xjb: "xml", xsd: "xml", xsl: "xml", plist: "xml", wsf: "xml", svg: "xml",
  yaml: "yaml", yml: "yaml",
}) as [string, LanguageKey][]);

// Grammars whose subLanguage rules delegate into sibling grammars.
const SUBLANGUAGES: Partial<Record<LanguageKey, readonly LanguageKey[]>> = {
  dockerfile: ["bash"],
  javascript: ["xml", "css", "graphql"],
  markdown: ["xml"],
  typescript: ["xml", "css", "graphql"],
  xml: ["css", "javascript"],
  yaml: ["ruby"],
};

const registered = new Set<LanguageKey>();

function ensureLanguage(language: string): LanguageKey | null {
  if (!language) return null;
  const key = ALIASES.get(language.toLowerCase());
  if (!key) return null;
  if (!registered.has(key)) {
    registered.add(key);
    hljs.registerLanguage(key, LANGUAGES[key]);
    for (const dep of SUBLANGUAGES[key] ?? []) ensureLanguage(dep);
  }
  return key;
}

// Returns highlighted HTML, or null when we don't know the language — the caller
// then falls back to marked's plain, escaped code block.
export function highlightCode(code: string, language: string): string | null {
  const key = ensureLanguage(language);
  if (!key) return null;
  // ignoreIllegals: a doc snippet is often a fragment, and a strict parse error
  // should downgrade the colors, never throw on the page.
  return hljs.highlight(code, { language: key, ignoreIllegals: true }).value;
}

// The canonical name for a resolved alias ("yml" → "yaml"), for the class we put
// on <code> and for the label on the block.
export function languageName(language: string): string | null {
  const key = ensureLanguage(language);
  return key ? hljs.getLanguage(key)?.name?.toLowerCase() ?? null : null;
}
