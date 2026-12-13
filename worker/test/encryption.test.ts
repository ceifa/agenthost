import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apexApp } from "../src/apex";
import { handleAdmin } from "../src/admin";
import { handleSite } from "../src/serve";
import { handlePublish } from "../src/publish";
import { getMeta, getUser } from "../src/storage";
import { sha256Hex } from "../src/ids";
import { dekFor, fileKey, keyMd5 } from "../src/crypto";
import { testBucket, testKeyCheck } from "./test-bucket";
import { tar } from "./test-tar";
import type { Env } from "../src/env";

// One edge location: a Cache API that keeps what it is given.
beforeEach(() => {
  const entries = new Map<string, Response>();
  vi.stubGlobal("caches", {
    default: {
      match: async (req: Request) => {
        const hit = entries.get(req.url);
        return hit ? new Response(await hit.clone().arrayBuffer(), hit) : undefined;
      },
      put: async (req: Request, res: Response) => { entries.set(req.url, new Response(await res.arrayBuffer(), res)); },
      delete: async (req: Request) => entries.delete(req.url),
    },
  });
  vi.stubGlobal("HTMLRewriter", class {
    on() { return this; }
    transform(response: Response) { return response; }
  });
  vi.stubGlobal("FixedLengthStream", class extends TransformStream<Uint8Array> { constructor(_length: number) { super(); } });
});
afterEach(() => vi.unstubAllGlobals());

async function fixture(plan: "free" | "paid" = "free") {
  const f = testBucket();
  f.json("_users/alice", { tokenHash: await sha256Hex("owner"), plan, createdAt: 0 });
  const env = { ...f.env, ACCESS_LIMITER: { limit: async () => ({ success: true }) } } as Env;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
  const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
  const call = async (method: string, path: string, body?: unknown, token = "alice.owner") => {
    const res = await apexApp.fetch(new Request(`https://example.com${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
    return { status: res.status, body: await res.json<Record<string, unknown>>() };
  };
  const publish = async (files: { name: string; body: string }[], id = "docs") => {
    const res = await handlePublish(new Request(`https://example.com/shares/${id}`, {
      method: "PUT", body: tar(files), headers: { authorization: "Bearer alice.owner" }, ...({ duplex: "half" } as object),
    }), env, id);
    return res.json<{ url: string }>();
  };
  const open = async (path: string, headers?: HeadersInit, username = "alice", id = "docs") => {
    const host = `${username}-${id}.example.com`;
    const res = await handleSite(new Request(`https://${host}${path}`, { headers }), env, ctx, username, id, host);
    const text = await res.text();
    await settle();
    return { status: res.status, text, res };
  };
  const keyOf = (url: string) => new URL(url).searchParams.get("k")!;
  return { ...f, env, call, publish, open, keyOf, settle };
}

describe("an encrypted share", () => {
  it("opens with its key and nothing else, and keeps no key in its record", async () => {
    const f = await fixture();
    const { url } = await f.publish([{ name: "index.html", body: "<body>secret</body>" }, { name: "app.css", body: "a{}" }]);
    const key = f.keyOf(url);
    expect((await f.open(`/?k=${key}`)).text).toContain("secret");
    expect((await f.open("/app.css", { cookie: `__Host-as_auth_docs=${key}` })).text).toBe("a{}");
    expect((await f.open("/app.css", { cookie: "__Host-as_auth_docs=wrongkey12" })).status).toBe(401);
    expect((await f.open("/?k=wrongkey12")).status).toBe(401);

    const record = JSON.stringify(await getMeta(f.bucket, "alice", "docs"));
    expect(record).not.toContain(key);
    // Without the key R2 doesn't hand the bytes over at all.
    await expect(f.bucket.get("sites/alice/docs/app.css")).rejects.toThrow(/10034/);
    await expect(f.bucket.get("sites/alice/docs/app.css", { ssecKey: await dekFor(f.env, "docs", key) })).rejects.toThrow(/10003/);
  });

  it("gives its owner the link back from the token alone", async () => {
    const f = await fixture();
    const { url } = await f.publish([{ name: "index.html", body: "hi" }]);
    expect((await f.call("GET", "/shares/docs")).body.url).toBe(url);
    expect((await f.call("GET", "/shares")).body.shares).toMatchObject([{ id: "docs", url }]);
  });

  it("stops opening under a rotated key at once, and opens under the new one without rewriting a file", async () => {
    const f = await fixture();
    const { url } = await f.publish([{ name: "index.html", body: "<body>v1</body>" }]);
    const old = f.keyOf(url);
    const written = f.records.get("sites/alice/docs/index.html")!.ssecKeyMd5;
    const rotated = await f.call("POST", "/shares/docs/key");
    const key = f.keyOf(rotated.body.url as string);
    expect(key).not.toBe(old);
    expect((await f.open(`/?k=${old}`)).status).toBe(401);
    expect((await f.open(`/?k=${key}`)).text).toContain("v1");
    expect(f.records.get("sites/alice/docs/index.html")!.ssecKeyMd5).toBe(written);
    // Republishing after the rotation writes under the same file keys and keeps the new link.
    const republished = await f.publish([{ name: "index.html", body: "<body>v2</body>" }]);
    expect(republished.url).toBe(rotated.body.url);
    expect((await f.open(`/?k=${key}`)).text).toContain("v2");
  });

  it("opens without a key while public, and goes back to its key when private again", async () => {
    const f = await fixture();
    const { url } = await f.publish([{ name: "index.html", body: "<body>doc</body>" }]);
    const key = f.keyOf(url);
    expect((await f.call("PATCH", "/shares/docs", { public: true })).body.url).toBe("https://alice-docs.example.com/");
    expect((await getMeta(f.bucket, "alice", "docs"))!.openKey).toBe(key);
    expect((await f.open("/")).text).toContain("doc");
    expect((await f.call("PATCH", "/shares/docs", { public: false })).body.url).toBe(url);
    expect(await getMeta(f.bucket, "alice", "docs")).not.toHaveProperty("openKey");
    expect((await f.open("/")).status).toBe(401);
  });

  it("refuses to write anything on an instance without a pepper", async () => {
    const f = await fixture();
    delete (f.env as { ENCRYPTION_PEPPER?: string }).ENCRYPTION_PEPPER;
    const res = await handlePublish(new Request("https://example.com/shares/docs", { method: "PUT", body: "# hi", headers: { authorization: "Bearer alice.owner" } }), f.env, "docs");
    expect(res.status).toBe(503);
    expect(f.put).not.toHaveBeenCalled();
  });
});

describe("a share from before encryption", () => {
  const legacy = { generation: 1, public: false, bytes: 7, fileCount: 2, createdAt: 0, lastDeployAt: 0 };
  async function legacyFixture(meta: Record<string, unknown>) {
    const f = await fixture();
    f.json("_sites/alice/docs", { ...legacy, ...meta });
    f.records.set("sites/alice/docs/index.html", { body: "<p>old</p>", httpMetadata: { contentType: "text/html" } });
    f.records.set("sites/alice/docs/a.css", { body: "a{}" });
    return f;
  }
  const admin = (env: Env, after: string | null = null) => handleAdmin(new Request("http://localhost/admin/api/encrypt", {
    method: "POST", body: JSON.stringify({ after }), headers: { "content-type": "application/json" },
  }), env).then(res => res.json<Record<string, unknown>>());

  it("is encrypted by the admin under the key its links carry", async () => {
    const f = await legacyFixture({ accessKey: "oldkey1234" });
    expect(await admin(f.env)).toMatchObject({ encrypted: 1, awaitingReader: 0, busy: 0, failed: [], after: null });
    const meta = (await getMeta(f.bucket, "alice", "docs"))!;
    expect(meta).not.toHaveProperty("accessKey");
    expect(meta.keyCheck).toBe(testKeyCheck("docs", "oldkey1234"));
    const dek = await dekFor(f.env, "docs", "oldkey1234");
    expect(f.records.get("sites/alice/docs/a.css")!.ssecKeyMd5).toBe(keyMd5(await fileKey(dek, "a.css")));
    // The old link still opens it, and its owner still gets the link back.
    expect((await f.open("/?k=oldkey1234")).text).toContain("old");
    expect((await f.call("GET", "/shares/docs")).body.url).toBe("https://alice-docs.example.com/?k=oldkey1234");
    // The key sealed under the pepper alone moves under the owner's token at the first write.
    expect(meta.legacyKey).toBeDefined();
    await f.publish([{ name: "index.html", body: "<p>new</p>" }]);
    const claimed = (await getMeta(f.bucket, "alice", "docs"))!;
    expect(claimed).not.toHaveProperty("legacyKey");
    expect(claimed.ownerKey).toBeDefined();
    expect((await f.open("/?k=oldkey1234")).text).toContain("new");
    expect((await admin(f.env)).encrypted).toBe(0);
  });

  it("waits for a reader when only the key's hash was kept, and is encrypted on that reader's visit", async () => {
    const f = await legacyFixture({ keyHash: await sha256Hex("hashedkey1") });
    expect(await admin(f.env)).toMatchObject({ encrypted: 0, awaitingReader: 1 });
    expect((await f.open("/?k=hashedkey1")).text).toContain("old");
    const meta = (await getMeta(f.bucket, "alice", "docs"))!;
    expect(meta.keyCheck).toBe(testKeyCheck("docs", "hashedkey1"));
    expect(meta).not.toHaveProperty("keyHash");
    expect(f.records.get("sites/alice/docs/index.html")!.ssecKeyMd5).toBeDefined();
    expect((await f.open("/a.css", { cookie: "__Host-as_auth_docs=hashedkey1" })).text).toBe("a{}");
  });

  it("serves a file the migration already encrypted while its record still says clear", async () => {
    const f = await legacyFixture({ accessKey: "oldkey1234" });
    const ssecKey = await fileKey(await dekFor(f.env, "docs", "oldkey1234"), "a.css");
    f.records.set("sites/alice/docs/a.css", { body: "a{}", ssecKeyMd5: keyMd5(ssecKey) });
    expect((await f.open("/a.css", { cookie: "__Host-as_auth_docs=oldkey1234" })).text).toBe("a{}");
  });

  it("leaves a share with an upload in flight for a later run", async () => {
    const f = await legacyFixture({ accessKey: "oldkey1234", pending: { "big.bin": { bytes: 1, expiresAt: 1e15 } } });
    expect(await admin(f.env)).toMatchObject({ encrypted: 0, busy: 1 });
    expect((await getMeta(f.bucket, "alice", "docs"))!.accessKey).toBe("oldkey1234");
  });
});

describe("renaming an encrypted account", () => {
  it("moves every share to the new name, still readable under the same links", async () => {
    const f = await fixture("paid");
    const { url } = await f.publish([{ name: "index.html", body: "<body>moved</body>" }]);
    f.records.set("_visits/alice/docs", { body: "" });
    const res = await f.call("PATCH", "/account", { username: "bob" });
    expect(res).toEqual({ status: 200, body: { username: "bob", ownerToken: "bob.owner" } });
    expect([...f.records.keys()].some(k => k.includes("alice"))).toBe(false);
    expect(await getUser(f.bucket, "bob")).toMatchObject({ plan: "paid" });
    const key = f.keyOf(url);
    expect((await f.open(`/?k=${key}`, undefined, "bob")).text).toContain("moved");
    expect((await f.call("GET", "/shares/docs", undefined, "bob.owner")).body.url).toBe(`https://bob-docs.example.com/?k=${key}`);
  });

  it("is a paid feature, and refuses a name that is taken", async () => {
    const f = await fixture();
    expect((await f.call("PATCH", "/account", { username: "bob" })).status).toBe(403);
    const g = await fixture("paid");
    g.json("_users/bob", { tokenHash: "x", plan: "free", createdAt: 0 });
    expect((await g.call("PATCH", "/account", { username: "bob" })).status).toBe(409);
    expect(await getUser(g.bucket, "alice")).not.toHaveProperty("suspended");
  });

  it("takes back what it copied when it fails halfway, so the owner can retry", async () => {
    const f = await fixture("paid");
    await f.publish([{ name: "index.html", body: "a" }, { name: "b.css", body: "b" }]);
    const put = f.put.getMockImplementation()!;
    f.put.mockImplementation(async (key, body, opts) => {
      if (key === "sites/bob/docs/b.css") throw new Error("R2 down");
      return put(key, body, opts);
    });
    expect((await f.call("PATCH", "/account", { username: "bob" })).status).toBe(500);
    expect([...f.records.keys()].some(k => k.includes("/bob/") || k === "_users/bob")).toBe(false);
    expect(await getUser(f.bucket, "alice")).not.toHaveProperty("suspended");
    expect((await f.call("GET", "/shares/docs")).status).toBe(200);
  });
});
