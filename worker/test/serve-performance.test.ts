import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_PEPPER, testKeyCheck } from "./test-bucket";
import { handleSite, cacheKeyPath, warmShare } from "../src/serve";
import { sha256Hex } from "../src/ids";
import { CACHE_MAX_BYTES, RECORD_TTL_MS, RENDER_VERSION } from "../src/config";
import { writeHint } from "../src/generation";
import type { Env } from "../src/env";
import type { SiteMeta } from "../src/storage";

const prefix = "sites/u/docs/";
const controlKeys = ["_sites/u/docs"];

function fixture(files: Record<string, string>, types: Record<string, string> = {}) {
  const meta: Omit<SiteMeta, "bytes" | "fileCount" | "createdAt"> = { generation: 1, lastDeployAt: 1, public: true, tombstone: false };
  const objects = new Map(Object.entries(files).map(([path, body]) => [prefix + path, body]));
  const cacheEntries = new Map<string, Response>();
  const pending: Promise<unknown>[] = [];
  const cache = {
    match: vi.fn(async (req: Request) => {
      const hit = cacheEntries.get(req.url);
      // Each match has its own body, not a tee of a retained, unread response
      // (cancelling one tee branch waits for the other branch to finish).
      return hit ? new Response(await hit.clone().arrayBuffer(), hit) : undefined;
    }),
    put: vi.fn(async (req: Request, res: Response) => {
      // Consume the cache branch as the Cache API does, including streamed bodies.
      cacheEntries.set(req.url, new Response(await res.arrayBuffer(), res));
    }),
    delete: vi.fn(async (req: Request) => cacheEntries.delete(req.url)),
  };
  const bucket = {
    get: vi.fn(async (key: string, _opts?: unknown) => {
      const control = key === "_sites/u/docs";
      const content = control ? "" : objects.get(key);
      if (content === undefined) return null;
      const response = new Response(content);
      return {
        body: response.body,
        customMetadata: control ? { json: JSON.stringify(meta) } : undefined,
        text: () => response.text(),
        json: () => response.json(),
        size: new TextEncoder().encode(content).length,
        httpEtag: '"fixture-etag"',
        uploaded: new Date("2026-01-01T00:00:00Z"),
        writeHttpMetadata: (headers: Headers) => { if (types[key.slice(prefix.length)]) headers.set("content-type", types[key.slice(prefix.length)]!); },
      };
    }),
    head: vi.fn(async (key: string) => {
      if (key === "_sites/u/docs") {
        return { key, size: 0, etag: '"meta-etag"', httpEtag: '"meta-etag"', uploaded: new Date("2026-01-01T00:00:00Z"), customMetadata: { json: JSON.stringify(meta) }, writeHttpMetadata: () => {} };
      }
      const content = objects.get(key);
      return content === undefined ? null : { key, size: content.length, httpEtag: '"fixture-etag"', uploaded: new Date("2026-01-01T00:00:00Z"), writeHttpMetadata: (headers: Headers) => { if (types[key.slice(prefix.length)]) headers.set("content-type", types[key.slice(prefix.length)]!); } };
    }),
    list: vi.fn(async () => ({ objects: [...objects].map(([key, body]) => ({ key, size: body.length })), truncated: false })),
    put: vi.fn(async () => ({})),
  };
  vi.stubGlobal("caches", { default: cache });
  // HTML rewriting is exercised by the workerd smoke check; this fixture tests
  // the request's storage/cache I/O and whether it hands off a streaming body.
  vi.stubGlobal("HTMLRewriter", class {
    on() { return this; }
    transform(response: Response) { return response; }
  });
  const limiter = { limit: vi.fn(async (_: { key: string }) => ({ success: true })) };
  const env = { SITES: bucket, APEX_HOST: "example.com", ACCESS_LIMITER: limiter, ENCRYPTION_PEPPER: TEST_PEPPER } as unknown as Env;
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
  const request = (path = "/", headers?: HeadersInit, method = "GET") =>
    handleSite(new Request("https://u-docs.example.com" + path, { headers, method }), env, ctx, "u", "docs", "u-docs.example.com");
  const settle = async () => { await Promise.all(pending.splice(0)); };
  const warm = async (path = "/") => {
    await (await request(path)).text();
    await settle();
    vi.clearAllMocks();
  };
  // Ages this location's copy of the record by `ms`; by default until it no
  // longer stands in for R2, as when the record changed somewhere else.
  const lapse = async (ms = RECORD_TTL_MS) => {
    for (const [url, res] of cacheEntries) {
      if (!url.startsWith("https://as-hints.internal/")) continue;
      const hint = await res.clone().json<{ at: number }>();
      cacheEntries.set(url, new Response(JSON.stringify({ ...hint, at: hint.at - ms }), res));
    }
  };
  // What this location would have kept after serving the share a while ago.
  const seen = async () => {
    await writeHint("u", "docs", meta as SiteMeta);
    await lapse();
  };
  // Makes the share private under `k`, encrypted as every share is now.
  const key = (k: string) => {
    delete meta.accessKey;
    meta.keyCheck = testKeyCheck("docs", k);
  };
  return { meta, objects, bucket, cache, cacheEntries, limiter, env, ctx, request, settle, warm, lapse, seen, key };
}

afterEach(() => vi.unstubAllGlobals());

// Which internal caches a request consulted, in order (visit bookkeeping aside).
const lookups = (f: ReturnType<typeof fixture>) =>
  f.cache.match.mock.calls.map(([req]) => new URL((req as Request).url).host).filter(host => host !== "as-visits.internal");

describe("serving I/O budgets", () => {
  it("uses a single content GET on a cold HTML route", async () => {
    const f = fixture({ "index.html": "<body>Home</body>" });
    expect(await (await f.request()).text()).toContain("Home");
    expect(f.bucket.get.mock.calls.filter(([key]) => key === prefix + "index.html")).toHaveLength(1);
    expect(f.bucket.head.mock.calls.map(([key]) => key)).toEqual(controlKeys);
    await f.settle();
  });

  it("authorizes before HTML 304s and invalidates validators on policy changes", async () => {
    const f = fixture({ "index.html": "<body>Home</body>" });
    const first = await f.request();
    const etag = first.headers.get("etag")!;
    await first.text();
    await f.settle();
    vi.clearAllMocks();
    const unchanged = await f.request("/", { "if-none-match": etag });
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe("");
    expect(f.bucket.get).not.toHaveBeenCalled();
    expect(f.bucket.head).not.toHaveBeenCalled();
    // The route, from where this location last left off; no body lookup.
    expect(lookups(f)).toEqual(["as-hints.internal", "as-routes.internal"]);
    f.meta.public = false;
    f.key("secret");
    await f.lapse();
    expect((await f.request("/", { "if-none-match": etag })).status).toBe(401);
    const authorized = await f.request("/", { "if-none-match": etag, cookie: "as_auth_docs=secret" });
    expect(authorized.status).toBe(200);
    expect(authorized.headers.get("etag")).not.toBe(etag);
    await authorized.text();
    f.meta.tombstone = true;
    await f.settle();
    await f.lapse();
    expect((await f.request("/", { "if-none-match": etag, cookie: "as_auth_docs=secret" })).status).toBe(410);
    await f.settle();
  });

  it("serves cold HEADs without loading a content body and honors static validators", async () => {
    const f = fixture({ "index.html": "<body>Home</body>", "app.css": "body{}" });
    const html = await f.request("/", undefined, "HEAD");
    expect(html.status).toBe(200);
    expect(await html.text()).toBe("");
    expect(html.headers.get("etag")).toBeTruthy();
    const css = await f.request("/app.css", undefined, "HEAD");
    expect(css.headers.get("content-length")).toBe("6");
    expect(await css.text()).toBe("");
    expect((await f.request("/app.css", { "if-none-match": 'W/"fixture-etag"' }, "HEAD")).status).toBe(304);
    expect(f.bucket.get).not.toHaveBeenCalled();
    await f.settle();
  });

  it("rebuilds the document index after publishing a different navigation tree", async () => {
    const f = fixture({ "README.md": "# Home", "old.md": "# Old" });
    await f.warm();
    f.objects.delete(prefix + "old.md");
    f.objects.set(prefix + "new.md", "# New");
    f.meta.generation = 2;
    await f.lapse();
    const html = await (await f.request()).text();
    expect(html).toContain('href="/new.md"');
    expect(html).not.toContain('href="/old.md"');
    expect(f.bucket.list).toHaveBeenCalledOnce();
    await f.settle();
  });
  it.each<{ name: string; files: Record<string, string>; path: string }>([
    { name: "static asset", files: { "app.css": "body{}" }, path: "/app.css" },
    { name: "directory HTML", files: { "guide/index.html": "<body>Guide</body>" }, path: "/guide" },
    { name: "Markdown homepage", files: { "README.md": "# Home", "SUMMARY.md": "- [Home](README.md)" }, path: "/" },
  ])("reads nothing from R2 for a warm $name, and only the record once its copy lapses", async ({ files, path }) => {
    const f = fixture(files);
    await f.warm(path);
    for (const record of [[], controlKeys]) {
      const res = await f.request(path);
      expect(res.status).toBe(200);
      await res.text();
      await f.settle();
      expect(f.bucket.get).not.toHaveBeenCalled();
      expect(f.bucket.head.mock.calls.map(([key]) => key)).toEqual(record);
      expect(f.bucket.list).not.toHaveBeenCalled();
      await f.lapse();
    }
  });

  it("resolves a new homepage immediately after the generation changes", async () => {
    const f = fixture({ "README.md": "# Old home" });
    await f.warm();
    f.objects.set(prefix + "index.html", "<body>New home</body>");
    f.meta.generation = 2;
    await f.lapse();
    expect(await (await f.request()).text()).toContain("New home");
    expect(f.bucket.get).toHaveBeenCalledWith(prefix + "index.html", undefined);
    await f.settle();
  });

  it("rebuilds a Markdown body when the route survives body-cache eviction", async () => {
    const f = fixture({ "README.md": "# Home", "next.md": "# Next" });
    await f.warm();
    f.cacheEntries.delete(cacheKeyPath("u", "docs", 1, { kind: "md", relPath: "README.md" }, false));
    const html = await (await f.request()).text();
    expect(html).toContain("Home");
    expect(html).toContain('href="/next.md"');
    expect(f.bucket.head).not.toHaveBeenCalled();
    expect(f.bucket.list).not.toHaveBeenCalled();
    await f.settle();
  });

  it("loads navigation alongside a cold Markdown page fetch and during evicted-body rebuilds", async () => {
    const f = fixture({ "guide.md": "# Guide", "next.md": "# Next" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const original = f.bucket.get.getMockImplementation()!;
    f.bucket.get.mockImplementation(async (key, opts) => {
      if (key === prefix + "guide.md") await gate;
      return original(key, opts);
    });
    const serving = f.request("/guide.md");
    try {
      // The doc index listing starts while guide.md is still in flight, not after.
      await vi.waitFor(() => expect(f.bucket.list).toHaveBeenCalledOnce());
    } finally {
      release();
      await serving;
    }
    const html = await (await serving).text();
    expect(html).toContain('<h1 id="guide">');
    expect(html).toContain('href="/next.md"');
    await f.settle();

    // Evicting both the body and doc-index caches still overlaps the R2 GET and LIST.
    f.cacheEntries.delete(cacheKeyPath("u", "docs", 1, { kind: "md", relPath: "guide.md" }, false));
    f.cacheEntries.delete(`https://as-doc-index.internal/u/docs/g1/r${RENDER_VERSION}`);
    vi.clearAllMocks();
    let releaseRebuild!: () => void;
    const rebuildGate = new Promise<void>(resolve => (releaseRebuild = resolve));
    f.bucket.get.mockImplementation(async (key, opts) => {
      if (key === prefix + "guide.md") await rebuildGate;
      return original(key, opts);
    });
    const rebuilding = f.request("/guide.md");
    try {
      await vi.waitFor(() => expect(f.bucket.list).toHaveBeenCalledOnce());
    } finally {
      releaseRebuild();
      await rebuilding;
    }
    expect(await (await rebuilding).text()).toContain('<h1 id="guide">');
    await f.settle();
  });

  it("keeps raw Markdown separate from the rendered page", async () => {
    const f = fixture({ "README.md": "# Home" });
    await f.warm();
    const raw = await f.request("/?raw");
    expect(await raw.text()).toBe("# Home");
    expect(raw.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    await f.settle();
    expect(await (await f.request()).text()).toContain('<h1 id="home">');
  });

  it("does not cache missing routes", async () => {
    const f = fixture({});
    expect((await f.request("/new.css")).status).toBe(404);
    await f.settle();
    expect([...f.cacheEntries.keys()].filter(url => !url.startsWith("https://as-hints.internal/"))).toEqual([]);
    f.objects.set(prefix + "new.css", "body{}");
    expect(await (await f.request("/new.css")).text()).toBe("body{}");
    await f.settle();
  });

  // The share was last seen public here, so the cached page is already being
  // fetched when the record says otherwise. It is let go, not sent.
  it("honors a public-to-private change and takedown before sending any cached content", async () => {
    const f = fixture({ "index.html": "<body>Secret</body>" });
    await f.warm();
    const opened: { cancelled: boolean }[] = [];
    const original = f.cache.match.getMockImplementation()!;
    f.cache.match.mockImplementation(async req => {
      const hit = await original(req);
      if (!hit?.body || !req.url.startsWith("https://as-cache.internal/")) return hit;
      const state = { cancelled: false };
      opened.push(state);
      return new Response(new ReadableStream<Uint8Array>({ cancel() { state.cancelled = true; } }), hit);
    });
    f.meta.public = false;
    f.key("new-key");
    await f.lapse();
    const denied = await f.request();
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain("Secret");
    await f.settle();
    f.meta.tombstone = true;
    const gone = await f.request();
    expect(gone.status).toBe(410);
    expect(await gone.text()).not.toContain("Secret");
    await f.settle();
    expect(opened.map(o => o.cancelled)).toEqual([true]);
    // The record's answer is where the next request starts from: the second
    // one, with no key to offer, fetched nothing.
    expect(f.bucket.get).not.toHaveBeenCalled();
    expect(f.bucket.head.mock.calls.map(([key]) => key)).toEqual(["_sites/u/docs", "_sites/u/docs"]);
  });

  it("checks rotated keys on warm routes without caching reader credentials", async () => {
    const f = fixture({ "index.html": "<body>Secret</body>" });
    f.meta.public = false;
    f.key("old-key");
    expect((await f.request("/", { cookie: "as_auth_docs=old-key" })).status).toBe(200);
    await f.settle();
    f.key("new-key");
    await f.lapse();
    expect((await f.request("/", { cookie: "as_auth_docs=old-key" })).status).toBe(401);
    expect((await f.request("/", { cookie: "as_auth_docs=new-key" })).status).toBe(200);
    const login = await f.request("/?k=new-key");
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("as_auth_docs=new-key");
    await login.text();
    await f.settle();
    for (const [key, response] of f.cacheEntries) {
      expect(key).not.toMatch(/old-key|new-key/);
      expect(await response.clone().text()).not.toMatch(/old-key|new-key/);
    }
  });
});

describe("opening a share link", () => {
  const cookie = "__Host-as_auth_docs=key; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=31536000";
  const locked = (files: Record<string, string>) => {
    const f = fixture(files);
    f.meta.public = false;
    f.key("key");
    return f;
  };

  it("logs the reader in on the page itself: one request, one record read", async () => {
    const f = locked({ "index.html": "<body>Home</body>" });
    const res = await f.request("/?k=key");
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBe(cookie);
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(await res.text()).toContain("Home");
    await f.settle();
    expect(f.bucket.head.mock.calls.filter(([key]) => key === "_sites/u/docs")).toHaveLength(1);
    for (const [url, cached] of f.cacheEntries) {
      expect(url).not.toContain("key");
      expect(cached.headers.get("set-cookie")).toBeNull();
    }
  });

  it("gives a login the page even when the browser holds a matching validator", async () => {
    const f = locked({ "README.md": "# Home" });
    const first = await f.request("/", { cookie: "as_auth_docs=key" });
    const etag = first.headers.get("etag")!;
    await first.text();
    await f.settle();
    expect((await f.request("/", { cookie: "as_auth_docs=key", "if-none-match": etag })).status).toBe(304);
    const login = await f.request("/?k=key", { "if-none-match": etag });
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toBe(cookie);
    expect(await login.text()).toContain('<h1 id="home">');
    await f.settle();
  });

  it("sets no cookie for a reader who already has one", async () => {
    const f = locked({ "index.html": "<body>Home</body>" });
    const res = await f.request("/?k=key", { cookie: "as_auth_docs=key" });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    await res.text();
    await f.settle();
  });

  // Regression: a sibling share can set an as_auth_ cookie for the whole domain,
  // which the browser sends ahead of the reader's own.
  it("finds the reader's cookie behind one planted for the whole domain", async () => {
    const f = locked({ "index.html": "<body>Home</body>" });
    expect((await f.request("/", { cookie: "as_auth_docs=planted; __Host-as_auth_docs=key" })).status).toBe(200);
    // One set before the __Host- name is still taken, wherever it sits.
    expect((await f.request("/", { cookie: "as_auth_docs=planted; as_auth_docs=key" })).status).toBe(200);
    await f.settle();
  });

  // Regression: shares named alike by different owners counted their guesses together.
  it("counts wrong keys per owner and share", async () => {
    const f = locked({ "index.html": "<body>Home</body>" });
    f.limiter.limit.mockResolvedValue({ success: false });
    const res = await f.request("/?k=wrong", { "cf-connecting-ip": "203.0.113.9" });
    expect(res.status).toBe(429);
    expect(f.limiter.limit.mock.calls.map(([{ key }]) => key).filter(key => !key.endsWith(":ahead"))).toEqual(["203.0.113.9:u-docs"]);
    await res.text();
    await f.settle();
  });

  // Regression: the reader's cookie rides same-site loads from any sibling
  // share, which could then run or measure a private share's files.
  it("keeps what a private share answers to its own origin", async () => {
    const files = { "index.html": "<body>Home</body>", "app.css": "body{}", "404.html": "<body>Lost</body>" };
    const f = locked(files);
    const reader = { cookie: "__Host-as_auth_docs=key" };
    const page = await f.request("/", reader);
    const etag = page.headers.get("etag")!;
    const answers = {
      page,
      file: await f.request("/app.css", reader),
      "file HEAD": await f.request("/app.css", reader, "HEAD"),
      "page 304": await f.request("/", { ...reader, "if-none-match": etag }),
      "custom 404": await f.request("/missing", reader),
      login: await f.request("/app.css?k=key"),
      prompt: await f.request("/"),
    };
    for (const [name, res] of Object.entries(answers)) {
      expect([name, res.headers.get("cross-origin-resource-policy"), res.headers.get("x-content-type-options")]).toEqual([name, "same-origin", "nosniff"]);
      await res.text();
    }
    expect(answers.page.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect(answers["custom 404"].headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    await f.settle();
    for (const [url, cached] of f.cacheEntries) {
      if (url.startsWith("https://as-cache.internal/")) expect(cached.headers.get("cross-origin-resource-policy")).toBeNull();
    }

    // A public share can still be embedded anywhere.
    const g = fixture(files);
    for (const path of ["/", "/app.css", "/missing"]) {
      const res = await g.request(path);
      expect(res.headers.get("cross-origin-resource-policy")).toBeNull();
      expect(res.headers.get("x-content-type-options")).toBeNull();
      expect(res.headers.get("content-security-policy")).toBeNull();
      await res.text();
    }
    await g.settle();
  });

  // Only a page can drop the key from its own URL.
  it.each<{ name: string; path: string; method?: string; location: string }>([
    { name: "a static file", path: "/app.css?k=key", location: "/app.css" },
    { name: "a download", path: "/index.html?download&k=key", location: "/index.html?download=" },
    { name: "raw Markdown", path: "/notes.md?raw&k=key", location: "/notes.md?raw=" },
    { name: "a HEAD", path: "/?k=key", method: "HEAD", location: "/" },
    { name: "a missing path", path: "/nope?k=key", location: "/nope" },
    // Regression: a Location of //evil.com/x is another host to the browser.
    { name: "a path that names another host", path: "//evil.com/x?k=key&download", location: "/evil.com/x?download=" },
    { name: "a backslashed path that names another host", path: "/\\evil.com/x?k=key&download", location: "/evil.com/x?download=" },
  ])("still redirects $name", async ({ path, method, location }) => {
    const f = locked({ "index.html": "<body>Home</body>", "app.css": "body{}", "notes.md": "# Notes" });
    const res = await f.request(path, undefined, method);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(location);
    expect(res.headers.get("set-cookie")).toBe(cookie);
    expect(await res.text()).toBe("");
    await f.settle();
    expect(f.bucket.put).not.toHaveBeenCalled(); // not a visit yet
  });

  // The real rewriter runs in workerd; this checks what it is asked to do.
  describe("the key in the page's URL", () => {
    function rewritten(tags: string[]) {
      const inserted: string[] = [];
      vi.stubGlobal("HTMLRewriter", class {
        private handlers = new Map<string, { element(e: unknown): void }>();
        on(selector: string, handler: { element(e: unknown): void }) { this.handlers.set(selector, handler); return this; }
        transform(response: Response) {
          for (const tag of tags) {
            this.handlers.get(tag)?.element({
              prepend: (html: string) => inserted.push(`${tag}<${html}`),
              append: (html: string) => inserted.push(`${tag}>${html}`),
            });
          }
          return response;
        }
      });
      return inserted;
    }
    const strip = (inserted: string[]) => inserted.filter(i => i.includes("replaceState")).map(i => i.slice(0, 5));

    it.each<{ tags: string[]; at: string[] }>([
      { tags: ["head", "body"], at: ["head<"] },
      { tags: ["body"], at: ["body<"] },
    ])("is dropped once, as early as $tags allows", async ({ tags, at }) => {
      const f = locked({ "index.html": "<body>Home</body>" });
      const inserted = rewritten(tags);
      await (await f.request("/?k=key")).text();
      expect(strip(inserted)).toEqual(at);
      expect(inserted.at(-1)).toMatch(/^body>.*as-share/s);
      await f.settle();
    });

    it("is left alone when it is not the reader's key, or there is none", async () => {
      const f = locked({ "index.html": "<body>Home</body>" });
      const inserted = rewritten(["head", "body"]);
      await (await f.request("/?k=other", { cookie: "as_auth_docs=key" })).text();
      await (await f.request("/", { cookie: "as_auth_docs=key" })).text();
      expect(strip(inserted)).toEqual([]);
      await (await f.request("/?k=key", { cookie: "as_auth_docs=key" })).text();
      expect(strip(inserted)).toEqual(["head<"]);
      await f.settle();
    });
  });
});

describe("cold route lookups", () => {
  // A body whose cancellation is visible, in place of one file's.
  function watch(f: ReturnType<typeof fixture>, path: string) {
    const cancel = vi.fn();
    const original = f.bucket.get.getMockImplementation()!;
    f.bucket.get.mockImplementation(async (key, opts) => {
      const obj = await original(key, opts);
      return key === prefix + path && obj ? { ...obj, body: new ReadableStream<Uint8Array>({ cancel }) } : obj;
    });
    return cancel;
  }
  // Holds one file's read open until released.
  function hold(f: ReturnType<typeof fixture>, path: string) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const original = f.bucket.get.getMockImplementation()!;
    f.bucket.get.mockImplementation(async (key, opts) => {
      if (key === prefix + path) await gate;
      return original(key, opts);
    });
    return release;
  }
  const reads = (f: ReturnType<typeof fixture>) => f.bucket.get.mock.calls.map(([key]) => key).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));

  it("reads a Markdown home once, alongside the listing that names it", async () => {
    const f = fixture({ "README.md": "# Home", "next.md": "# Next" });
    const release = hold(f, "index.html");
    const serving = f.request();
    // Neither waits for the index.html miss.
    await vi.waitFor(() => {
      expect(reads(f)).toContain("README.md");
      expect(f.bucket.list).toHaveBeenCalledOnce();
    });
    release();
    const html = await (await serving).text();
    expect(html).toContain('<h1 id="home">');
    expect(html).toContain('href="/next.md"');
    expect(reads(f).sort()).toEqual(["README.md", "index.html"]);
    expect(f.bucket.list).toHaveBeenCalledOnce();
    await f.settle();
  });

  it("lets go of the README it fetched when the share has a page, or another home", async () => {
    const f = fixture({ "index.html": "<body>Page</body>", "README.md": "# Repo" });
    const dropped = watch(f, "README.md");
    expect(await (await f.request()).text()).toContain("Page");
    await f.settle();
    expect(dropped).toHaveBeenCalledOnce();

    const g = fixture({ "README.md": "# Repo", "intro.md": "# Intro", "SUMMARY.md": "- [Intro](intro.md)" });
    const unused = watch(g, "README.md");
    expect(await (await g.request()).text()).toContain('<h1 id="intro">');
    await g.settle();
    expect(unused).toHaveBeenCalledOnce();
  });

  it("does not fetch a README for requests that would not render it", async () => {
    const f = fixture({ "notes.md": "# Notes" });
    await (await f.request("/?raw")).text();
    expect(reads(f)).not.toContain("README.md");
    await f.settle();
    const g = fixture({ "notes.md": "# Notes" });
    expect((await g.request("/", undefined, "HEAD")).status).toBe(200);
    expect(reads(g)).toEqual([]);
    expect(g.bucket.head.mock.calls.map(([key]) => key).filter(key => key.startsWith(prefix))).toEqual([prefix + "index.html"]);
    await g.settle();
  });

  it("asks for an extensionless path and its directory index together", async () => {
    const f = fixture({ "guide/index.html": "<body>Guide</body>" });
    const release = hold(f, "guide");
    const serving = f.request("/guide");
    await vi.waitFor(() => expect(reads(f).sort()).toEqual(["guide", "guide/index.html"]));
    release();
    expect(await (await serving).text()).toContain("Guide");
    await f.settle();
  });

  it("serves the file itself when both exist, and lets go of the index", async () => {
    const f = fixture({ "LICENSE": "MIT", "LICENSE/index.html": "<body>Dir</body>" });
    const dropped = watch(f, "LICENSE/index.html");
    expect(await (await f.request("/LICENSE")).text()).toBe("MIT");
    await f.settle();
    expect(dropped).toHaveBeenCalledOnce();
  });

  it("probes one at a time when the name has an extension", async () => {
    const f = fixture({ "app.css": "body{}" });
    expect(await (await f.request("/app.css")).text()).toBe("body{}");
    expect((await f.request("/gone.css")).status).toBe(404);
    expect(reads(f)).toEqual(["app.css", "gone.css", "gone.css/index.html", "404.html"]);
    await f.settle();
  });

  it.each(["/", "/app.css"])("serves %s from the object it resolved, without asking the body cache", async path => {
    const f = fixture({ "index.html": "<body>Home</body>", "app.css": "body{}" });
    const res = await f.request(path);
    expect(res.status).toBe(200);
    await res.text();
    await f.settle();
    expect(f.cache.match.mock.calls.map(([req]) => (req as Request).url).filter(url => url.startsWith("https://as-cache.internal/"))).toEqual([]);
    // …and the next request finds it there.
    vi.clearAllMocks();
    await (await f.request(path)).text();
    expect(reads(f)).toEqual([]);
    await f.settle();
  });
});

describe("work started while the record is read", () => {
  // Holds the share record back until released; everything else answers at once.
  function holdRecord(f: ReturnType<typeof fixture>) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const original = f.bucket.head.getMockImplementation()!;
    f.bucket.head.mockImplementation(async (key) => {
      if (key === "_sites/u/docs") await gate;
      return original(key);
    });
    return release;
  }
  const contentReads = (f: ReturnType<typeof fixture>) => f.bucket.get.mock.calls.map(([key]) => key).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  const stored = (f: ReturnType<typeof fixture>) => [...f.cacheEntries.keys()].filter(url => !url.startsWith("https://as-hints.internal/") && !url.startsWith("https://as-visits.internal/"));
  const locked = (files: Record<string, string>) => {
    const f = fixture(files);
    f.meta.public = false;
    f.key("key");
    return f;
  };

  it.each<{ name: string; files: Record<string, string>; path: string; reads: string[] }>([
    { name: "an HTML page", files: { "index.html": "<body>Home</body>" }, path: "/?k=key", reads: ["README.md", "index.html"] },
    { name: "a Markdown home", files: { "README.md": "# Home" }, path: "/?k=key", reads: ["README.md", "index.html"] },
    { name: "an asset", files: { "app.css": "body{}" }, path: "/app.css", reads: ["app.css"] },
  ])("reads $name from R2 alongside the record on a first visit with a key", async ({ files, path, reads }) => {
    const f = locked(files);
    const release = holdRecord(f);
    const serving = f.request(path, { cookie: path.includes("k=") ? "" : "__Host-as_auth_docs=key" });
    // The content is on its way before the record has answered.
    await vi.waitFor(() => expect(contentReads(f).sort()).toEqual(reads));
    expect(lookups(f)).toEqual(["as-hints.internal"]);
    release();
    const res = await serving;
    expect(res.status).toBe(200);
    await res.text();
    await f.settle();
    // Each file was read once, and the route is cached under the record's
    // generation, behind the tag only the key derives.
    expect(contentReads(f).sort()).toEqual(reads);
    expect(stored(f).some(url => /^https:\/\/as-routes\.internal\/u\/docs\/[\w-]{22}\/g1\//.test(url))).toBe(true);
  });

  it("waits for the record on a first visit once the caller has used its allowance", async () => {
    const f = locked({ "index.html": "<body>Home</body>" });
    f.limiter.limit.mockImplementation(async ({ key }) => ({ success: !key.endsWith(":ahead") }));
    const release = holdRecord(f);
    const serving = f.request("/?k=key");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(contentReads(f)).toEqual([]);
    expect(f.bucket.list).not.toHaveBeenCalled();
    release();
    expect((await serving).status).toBe(200);
    await f.settle();
  });

  it("asks the caches alongside the record once this location knows the share", async () => {
    const f = locked({ "index.html": "<body>Home</body>" });
    await (await f.request("/", { cookie: "as_auth_docs=key" })).text();
    await f.settle();
    vi.clearAllMocks();
    const release = holdRecord(f);
    const serving = f.request("/", { cookie: "as_auth_docs=key" });
    await vi.waitFor(() => expect(lookups(f)).toEqual(["as-hints.internal", "as-routes.internal", "as-cache.internal"]));
    release();
    expect(await (await serving).text()).toContain("Home");
    await f.settle();
    // No second lookup for what was already fetched, and no file read at all.
    expect(lookups(f)).toEqual(["as-hints.internal", "as-routes.internal", "as-cache.internal"]);
    expect(contentReads(f)).toEqual([]);
  });

  it("starts nothing for a request with no key to a share not known to be public", async () => {
    const f = locked({ "index.html": "<body>Secret</body>" });
    expect((await f.request()).status).toBe(401);
    expect((await f.request("/app.css")).status).toBe(401);
    await f.settle();
    expect(contentReads(f)).toEqual([]);
    expect(lookups(f)).toEqual(["as-hints.internal", "as-hints.internal"]);
    // …nor for a share that does not exist.
    const g = fixture({});
    g.bucket.head.mockImplementation(async () => null);
    g.bucket.get.mockImplementation(async () => null);
    expect((await g.request("/", { cookie: "as_auth_docs=anything" })).status).toBe(404);
    await g.settle();
    expect(stored(g)).toEqual([]);
  });

  it("lets go of what it read, and stores none of it, when the key was rotated meanwhile", async () => {
    const f = locked({ "index.html": "<body>Secret</body>", "README.md": "# Secret" });
    await f.seen();
    f.key("rotated");
    const cancelled: string[] = [];
    const original = f.bucket.get.getMockImplementation()!;
    f.bucket.get.mockImplementation(async (key, opts) => {
      const obj = await original(key, opts);
      return obj && key.startsWith(prefix) ? { ...obj, body: new ReadableStream<Uint8Array>({ cancel() { cancelled.push(key.slice(prefix.length)); } }) } : obj;
    });
    const res = await f.request("/", { cookie: "__Host-as_auth_docs=key" });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("Secret");
    await f.settle();
    expect(cancelled.sort()).toEqual(["README.md", "index.html"]);
    expect(stored(f)).toEqual([]);
  });

  it("keeps a file read from R2 when the generation it guessed was wrong, and caches it under the right one", async () => {
    const f = fixture({ "index.html": "<body>Home</body>", "app.css": "body{}" });
    await f.warm(); // this location now expects generation 1
    f.objects.set(prefix + "app.css", "body{color:red}");
    f.meta.generation = 2;
    await f.lapse();
    expect(await (await f.request("/app.css")).text()).toBe("body{color:red}");
    await f.settle();
    expect(contentReads(f)).toEqual(["app.css"]);
    expect(stored(f).filter(url => url.includes("app.css")).sort()).toEqual([
      "https://as-cache.internal/u/docs/g2/app.css",
      `https://as-routes.internal/u/docs/g2/r${RENDER_VERSION}/app.css`,
    ]);
  });

  it("sets aside what the caches said under an outdated generation", async () => {
    const f = fixture({ "app.css": "body{}" });
    await f.warm("/app.css");
    f.objects.set(prefix + "app.css", "body{color:red}");
    f.meta.generation = 2;
    await f.lapse();
    expect(await (await f.request("/app.css")).text()).toBe("body{color:red}");
    await f.settle();
    // The next request starts from generation 2.
    vi.clearAllMocks();
    expect(await (await f.request("/app.css")).text()).toBe("body{color:red}");
    expect(contentReads(f)).toEqual([]);
    await f.settle();
  });

  // Regression: any ?k or cookie at all used to start the route's R2 reads (a
  // LIST and GETs for "/") before the record had a say.
  describe("costs only the record read for a credential that cannot pass, past the caller's allowance", () => {
    const offers = [
      { name: "a junk key", path: "/?k=junk" },
      { name: "a fake cookie", headers: { cookie: "__Host-as_auth_docs=junk" } },
      { name: "a fake legacy cookie", headers: { cookie: "as_auth_docs=junk" } },
    ];
    const r2 = (f: ReturnType<typeof fixture>) => ({
      heads: f.bucket.head.mock.calls.map(([key]) => key),
      gets: f.bucket.get.mock.calls.length,
      lists: f.bucket.list.mock.calls.length,
    });
    const onlyTheRecord = { heads: controlKeys, gets: 0, lists: 0 };

    const spent = (f: ReturnType<typeof fixture>) => f.limiter.limit.mockImplementation(async ({ key }) => ({ success: !key.endsWith(":ahead") }));

    it.each(offers)("on a share that does not exist: $name", async ({ path = "/", headers }) => {
      const f = fixture({ "index.html": "<body>Home</body>" });
      spent(f);
      f.bucket.head.mockImplementation(async () => null);
      expect((await f.request(path, headers)).status).toBe(404);
      await f.settle();
      expect(r2(f)).toEqual(onlyTheRecord);
    });

    it.each(offers)("on a private share: $name", async ({ path = "/", headers }) => {
      const f = locked({ "index.html": "<body>Secret</body>", "README.md": "# Secret" });
      spent(f);
      expect((await f.request(path, headers)).status).toBe(401);
      await f.settle();
      expect(r2(f)).toEqual(onlyTheRecord);
      // …and once this location holds its record too.
      vi.clearAllMocks();
      expect((await f.request(path, headers)).status).toBe(401);
      await f.settle();
      expect(r2(f)).toEqual(onlyTheRecord);
    });
  });

  it("answers from the record alone when starting early fails", async () => {
    const f = locked({ "index.html": "<body>Home</body>" });
    await f.seen();
    const original = f.bucket.get.getMockImplementation()!;
    let failed = false;
    f.bucket.get.mockImplementation(async (key, opts) => {
      if (key === prefix + "index.html" && !failed) {
        failed = true;
        throw new Error("R2 hiccup");
      }
      return original(key, opts);
    });
    const res = await f.request("/", { cookie: "as_auth_docs=key" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Home");
    await f.settle();
  });
});

describe("the record this location keeps", () => {
  const locked = (files: Record<string, string>) => {
    const f = fixture(files);
    f.meta.public = false;
    f.key("old-key");
    return f;
  };

  it("lets the key a share was rotated to in at once, and the old one only until the copy lapses", async () => {
    const f = locked({ "index.html": "<body>Home</body>" });
    await f.warm("/?k=old-key");
    f.key("new-key");
    // A refusal from the copy is checked against the record itself.
    expect((await f.request("/", { cookie: "as_auth_docs=new-key" })).status).toBe(200);
    expect(f.bucket.head.mock.calls.map(([key]) => key)).toEqual(controlKeys);
    await f.settle();
    // That read is now the copy; elsewhere the old key holds until it lapses.
    const g = locked({ "index.html": "<body>Home</body>" });
    await g.warm("/?k=old-key");
    g.key("new-key");
    expect((await g.request("/", { cookie: "as_auth_docs=old-key" })).status).toBe(200);
    await g.settle();
    await g.lapse();
    expect((await g.request("/", { cookie: "as_auth_docs=old-key" })).status).toBe(401);
    await g.settle();
  });

  it("renews its copy in the background once half its life is gone", async () => {
    const f = fixture({ "app.css": "body{}" });
    await f.warm("/app.css");
    await f.lapse(RECORD_TTL_MS / 2);
    f.meta.generation = 2;
    // Served from the copy, while the record is read for the next request.
    expect(await (await f.request("/app.css")).text()).toBe("body{}");
    await f.settle();
    expect(f.bucket.head.mock.calls.map(([key]) => key)).toEqual(controlKeys);
    vi.clearAllMocks();
    await (await f.request("/app.css")).text();
    await f.settle();
    expect(f.bucket.head).not.toHaveBeenCalled();
    expect([...f.cacheEntries.keys()]).toContain("https://as-cache.internal/u/docs/g2/app.css");
  });

  it("leaves what was just published ready for its first reader", async () => {
    const f = fixture({ "README.md": "# Home", "guide.md": "# Guide", "app.css": "body{}" });
    f.meta.public = false;
    f.key("key");
    await warmShare(f.env, f.ctx, "u", "docs", { ...f.meta, createdAt: 1, bytes: 0, fileCount: 3 }, "key", ["guide.md", "app.css"]);
    await f.settle();
    vi.clearAllMocks();
    for (const path of ["/?k=key", "/guide.md", "/app.css"]) {
      const res = await f.request(path, { cookie: "as_auth_docs=key" });
      expect(res.status).toBe(200);
      await res.text();
    }
    await f.settle();
    expect(f.bucket.get).not.toHaveBeenCalled();
    expect(f.bucket.list).not.toHaveBeenCalled();
    expect(f.bucket.head).not.toHaveBeenCalled();
  });
});

describe("streamed HTML", () => {
  it.each([false, true])("returns HTML before its source closes (cached: %s)", async (cached) => {
    const f = fixture({ "index.html": "<body>Home</body>" });
    if (cached) await f.warm();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    controller.enqueue(new TextEncoder().encode("<body>First"));
    if (cached) {
      const original = f.cache.match.getMockImplementation()!;
      f.cache.match.mockImplementation(async (req) =>
        req.url === cacheKeyPath("u", "docs", 1, { kind: "html", relPath: "index.html" }, false)
          ? new Response(stream) : original(req));
    } else {
      const original = f.bucket.get.getMockImplementation()!;
      f.bucket.get.mockImplementation(async (key, opts) => {
        const obj = await original(key, opts);
        return key === prefix + "index.html" && obj ? {
          ...obj, body: stream,
          text: () => { throw new Error("HTML must not be buffered"); },
        } : obj;
      });
    }
    let response: Response | undefined;
    const serving = f.request().then((res) => { response = res; });
    try {
      // The tail is deliberately withheld until handleSite returns a response.
      await vi.waitFor(() => expect(response).toBeDefined(), { timeout: 1000 });
    } finally {
      controller.enqueue(new TextEncoder().encode("Last</body>"));
      controller.close();
      await serving;
    }
    expect(await response!.text()).toBe("<body>FirstLast</body>");
    expect(response!.headers.get("cache-control")).toBe("private, no-cache");
    expect(response!.headers.get("x-robots-tag")).toContain("noindex");
    await f.settle();
  });
});

describe("static conditional cache requests", () => {
  it.each<{ headers: Record<string, string>; status: number; body: string | null }>([
    { headers: { "if-none-match": '"fixture-etag"' }, status: 304, body: null },
    { headers: { "if-modified-since": "Thu, 01 Jan 2026 00:00:00 GMT" }, status: 304, body: null },
    { headers: { range: "bytes=0-3" }, status: 206, body: "body" },
  ])("delegates $headers to the edge cache without reading the object", async ({ headers, status, body }) => {
    const f = fixture({ "app.css": "body{}" });
    await f.warm("/app.css");
    const original = f.cache.match.getMockImplementation()!;
    f.cache.match.mockImplementation(async (req) => {
      if (req.url === cacheKeyPath("u", "docs", 1, { kind: "static", relPath: "app.css" }, false)) {
        expect(Object.fromEntries(req.headers)).toEqual(headers);
        return new Response(body, { status, headers: { "cache-control": "public, max-age=31536000" } });
      }
      return original(req);
    });
    const res = await f.request("/app.css", { ...headers, cookie: "unrelated=private" });
    expect(res.status).toBe(status);
    expect(await res.text()).toBe(body ?? "");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    expect(f.bucket.get).not.toHaveBeenCalled();
    expect(f.bucket.head).not.toHaveBeenCalled();
  });

  it("stores length and modification time for native cache range/validator support", async () => {
    const f = fixture({ "app.css": "body{}" });
    await f.warm("/app.css");
    const cached = f.cacheEntries.get(cacheKeyPath("u", "docs", 1, { kind: "static", relPath: "app.css" }, false))!;
    expect(cached.headers.get("content-length")).toBe("6");
    expect(cached.headers.get("last-modified")).toBe("Thu, 01 Jan 2026 00:00:00 GMT");
    expect(cached.headers.get("etag")).toBe('"fixture-etag"');
  });

  it("preserves conditional R2 options when the body cache misses", async () => {
    const f = fixture({ "app.css": "body{}" });
    await f.warm("/app.css");
    f.cacheEntries.delete(cacheKeyPath("u", "docs", 1, { kind: "static", relPath: "app.css" }, false));
    await (await f.request("/app.css", { "if-none-match": '"old"' })).text();
    const [, opts] = f.bucket.get.mock.calls.find(([key]) => key === prefix + "app.css")!;
    expect((opts as { onlyIf: Headers }).onlyIf.get("if-none-match")).toBe('"old"');
    expect(f.cache.put).not.toHaveBeenCalled();
  });

  it.each([
    { header: "if-modified-since", value: "Thu, 01 Jan 2026 00:00:00 GMT", missing: "last-modified" },
    { header: "range", value: "bytes=0-3", missing: "content-length" },
  ])("falls back to R2 when a legacy cache entry lacks $missing", async ({ header, value, missing }) => {
    const f = fixture({ "app.css": "body{}" });
    await f.warm("/app.css");
    const cached = f.cacheEntries.get(cacheKeyPath("u", "docs", 1, { kind: "static", relPath: "app.css" }, false))!;
    cached.headers.delete(missing);
    await (await f.request("/app.css", { [header]: value })).text();
    expect(f.bucket.get.mock.calls.some(([key]) => key === prefix + "app.css")).toBe(true);
    await f.settle();
  });
});

describe("shares without a page of their own", () => {
  it("previews a single file at / and lists several", async () => {
    const f = fixture({ "demo.mp4": "data" });
    const single = await (await f.request()).text();
    expect(single).toContain('<video class="preview" src="/demo.mp4"');
    expect(single).toContain('href="/demo.mp4?download"');
    await f.settle();

    const img = fixture({ "shot.png": "png" });
    const imgHtml = await (await img.request()).text();
    expect(imgHtml).toContain('<link rel="preload" as="image" href="/shot.png">');
    expect(imgHtml).toContain('<img class="preview" src="/shot.png" alt="" fetchpriority="high" decoding="async">');
    await img.settle();

    const g = fixture({ "a b.csv": "1,2", "data/b.csv": "3,4", "late.bin": "x" });
    g.meta.pending = { "late.bin": { bytes: 1, expiresAt: 0 } };
    const list = await (await g.request()).text();
    expect(list).toContain('href="/a%20b.csv"');
    expect(list).toContain('href="/data/b.csv?download"');
    // An upload not yet completed isn't part of the share.
    expect(list).not.toContain("late.bin");
    expect(g.bucket.list).toHaveBeenCalledOnce();
    await g.settle();
  });

  it("serves the stored type, falling back to the extension when an upload stored none", async () => {
    const f = fixture(
      { "forced.mp4": "data", "none.mp4": "data", "generic.mp4": "data" },
      { "forced.mp4": "video/webm", "generic.mp4": "application/octet-stream" },
    );
    for (const [path, type] of [["forced.mp4", "video/webm"], ["none.mp4", "video/mp4"], ["generic.mp4", "video/mp4"]]) {
      expect((await f.request(`/${path}`)).headers.get("content-type")).toBe(type);
      await f.settle();
      // Same answer from the edge cache.
      expect((await f.request(`/${path}`)).headers.get("content-type")).toBe(type);
      await f.settle();
    }
  });

  it("lists files on a site that only lacks an index.html", async () => {
    const f = fixture({ "about.html": "<p>about</p>", "app.css": "body{}" });
    const res = await f.request();
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('href="/about.html"');
    await f.settle();
  });

  it("hands over the file itself on ?download, HTML and Markdown included", async () => {
    const f = fixture({ "dir/Relatório final.pdf": "%PDF", "index.html": "<body>Home</body>", "README.md": "# Hi" });
    const pdf = await f.request("/dir/Relat%C3%B3rio%20final.pdf?download");
    expect(pdf.headers.get("content-disposition")).toBe(`attachment; filename="Relatorio final.pdf"; filename*=UTF-8''Relat%C3%B3rio%20final.pdf`);
    expect(await pdf.text()).toBe("%PDF");
    const html = await f.request("/index.html?download");
    expect(html.headers.get("content-disposition")).toContain('filename="index.html"');
    expect(await html.text()).toBe("<body>Home</body>");
    const md = await f.request("/README.md?download");
    expect(await md.text()).toBe("# Hi");
    await f.settle();
    // The cached copy carries no per-request disposition.
    const cached = await f.request("/dir/Relat%C3%B3rio%20final.pdf");
    expect(cached.headers.get("content-disposition")).toBeNull();
    await f.settle();
  });

  it("streams files too large for the Cache API without storing them", async () => {
    const f = fixture({ "big.bin": "x" });
    const original = f.bucket.get.getMockImplementation()!;
    f.bucket.get.mockImplementation(async (key, opts) => {
      const obj = await original(key, opts);
      return key === prefix + "big.bin" && obj ? { ...obj, size: CACHE_MAX_BYTES + 1 } : obj;
    });
    expect(await (await f.request("/big.bin")).text()).toBe("x");
    await f.settle();
    expect(f.cache.put.mock.calls.map(([req]) => (req as Request).url).filter(u => u.includes("as-cache"))).toEqual([]);
  });

  it("still admits readers holding a key minted before keys were stored", async () => {
    const f = fixture({ "index.html": "<body>Old link</body>" });
    f.meta.public = false;
    f.meta.keyHash = await sha256Hex("legacy");
    expect((await f.request()).status).toBe(401);
    const login = await f.request("/?k=legacy");
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("as_auth_docs=legacy");
    expect((await f.request("/", { cookie: "as_auth_docs=legacy" })).status).toBe(200);
    await f.settle();
  });
});

describe("visits", () => {
  it("records a served visit once a day, and never a denied or missing one", async () => {
    // A fresh module: the isolate's memory of today's visits is per process.
    vi.resetModules();
    const { handleSite: serve } = await import("../src/serve");
    const f = fixture({ "index.html": "<body>Home</body>" });
    f.meta.public = false;
    f.key("key");
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
    const env = { SITES: f.bucket, APEX_HOST: "example.com", ENCRYPTION_PEPPER: TEST_PEPPER } as unknown as Env;
    const request = async (path: string, headers?: HeadersInit) => {
      await (await serve(new Request("https://u-docs.example.com" + path, { headers }), env, ctx, "u", "docs", "u-docs.example.com")).text();
      await Promise.all(pending.splice(0));
    };
    await request("/");
    await request("/missing.css", { cookie: "as_auth_docs=key" });
    expect(f.bucket.put).not.toHaveBeenCalled();
    await request("/", { cookie: "as_auth_docs=key" });
    expect(f.bucket.put).toHaveBeenCalledWith("_visits/u/docs", "");
    await request("/", { cookie: "as_auth_docs=key" });
    expect(f.bucket.put).toHaveBeenCalledOnce();
  });
});
