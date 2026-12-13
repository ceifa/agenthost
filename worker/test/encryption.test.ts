import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apexApp } from "../src/apex";
import { handleAdmin } from "../src/admin";
import { handleSite } from "../src/serve";
import { handlePublish } from "../src/publish";
import { getMeta, getUser } from "../src/storage";
import { sha256Hex } from "../src/ids";
import { dekFor } from "../src/crypto";
import { testBucket } from "./test-bucket";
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

async function fixture() {
  const f = testBucket();
  f.json("_users/alice", { tokenHash: await sha256Hex("owner"), plan: "free", createdAt: 0 });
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

describe("renaming an encrypted account", () => {
  const rename = (f: { env: Env }) => handleAdmin(new Request("http://localhost/admin/api/rename", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "alice", to: "bob" }),
  }), f.env);

  it("moves every share to the new name, still readable under the same links", async () => {
    const f = await fixture();
    const { url } = await f.publish([{ name: "index.html", body: "<body>moved</body>" }]);
    f.records.set("_visits/alice/docs", { body: "" });
    expect(await (await rename(f)).json()).toEqual({ ok: true, from: "alice", to: "bob" });
    expect([...f.records.keys()].some(k => k.includes("alice"))).toBe(false);
    const key = f.keyOf(url);
    expect((await f.open(`/?k=${key}`, undefined, "bob")).text).toContain("moved");
    expect((await f.call("GET", "/shares/docs", undefined, "bob.owner")).body.url).toBe(`https://bob-docs.example.com/?k=${key}`);
  });

  it("takes back what it copied when it fails halfway, so it can be retried", async () => {
    const f = await fixture();
    await f.publish([{ name: "index.html", body: "a" }, { name: "b.css", body: "b" }]);
    const put = f.put.getMockImplementation()!;
    f.put.mockImplementation(async (key, body, opts) => {
      if (key === "sites/bob/docs/b.css") throw new Error("R2 down");
      return put(key, body, opts);
    });
    expect((await rename(f)).status).toBe(500);
    expect([...f.records.keys()].some(k => k.includes("/bob/") || k === "_users/bob")).toBe(false);
    expect(await getUser(f.bucket, "alice")).not.toHaveProperty("suspended");
    expect((await f.call("GET", "/shares/docs")).status).toBe(200);
  });
});
