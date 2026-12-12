import { describe, expect, it, vi } from "vitest";
import { apexApp } from "../src/apex";
import { handleAdmin } from "../src/admin";
import { getMeta, getUser } from "../src/storage";
import { sha256Hex } from "../src/ids";
import { testBucket } from "./test-bucket";
import { tar } from "./test-tar";

async function fixture(meta: Record<string, unknown> = {}) {
  const f = testBucket();
  f.json("_users/alice", { tokenHash: await sha256Hex("owner"), plan: "free", createdAt: 0 });
  f.json("_sites/alice/docs", { generation: 1, public: false, accessKey: "key", bytes: 5, fileCount: 2, createdAt: 0, lastDeployAt: 0, ...meta });
  f.records.set("sites/alice/docs/index.html", { body: "hi" });
  f.records.set("sites/alice/docs/a b.css", { body: "a{}" });
  const call = (method: string, path: string, body?: unknown, token = "alice.owner") => apexApp.fetch(new Request(`https://example.com${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), f.env);
  return { ...f, call };
}

describe("owner token", () => {
  it.each([
    ["no username in it", "owner", 401],
    ["the wrong secret", "alice.nope", 403],
    ["an unknown account", "bob.owner", 403],
  ])("refuses a token with %s", async (_, token, status) => {
    const f = await fixture();
    expect((await f.call("GET", "/shares/docs", undefined, token)).status).toBe(status);
  });

  // Regression: only publish and prepare were throttled, so one token could loop
  // LISTs and record writes from as many addresses as it had.
  it("is throttled per account on every owner call, before any write", async () => {
    const f = await fixture();
    const limit = vi.fn(async (_: { key: string }) => ({ success: false }));
    (f.env as { OWNER_LIMITER: unknown }).OWNER_LIMITER = { limit };
    for (const [method, path, body] of [
      ["GET", "/shares", undefined],
      ["PATCH", "/shares/docs", { public: true }],
      ["POST", "/shares/docs/key", undefined],
      ["DELETE", "/shares/docs/files/index.html", undefined],
      ["PATCH", "/account", { email: "me@x.com" }],
      ["POST", "/shares/docs/uploads/complete/a.mp4", undefined],
    ] as const) {
      const res = await f.call(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(429);
      expect(await res.json()).toEqual({ error: "rate limit exceeded — slow down and retry shortly" });
    }
    expect(limit.mock.calls.every(([arg]) => arg.key === "alice")).toBe(true);
    expect(f.put).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
    expect(f.del).not.toHaveBeenCalled();
    expect((await f.call("GET", "/shares", undefined, "alice.nope")).status).toBe(403);
    expect(limit).toHaveBeenCalledTimes(6);
  });
});

describe("/shares", () => {
  it("returns a share's keyed url whenever asked", async () => {
    const f = await fixture();
    expect(await (await f.call("GET", "/shares/docs")).json()).toMatchObject({ id: "docs", url: "https://alice-docs.example.com/?k=key", public: false });
    const list = await (await f.call("GET", "/shares")).json<{ shares: { id: string; url: string }[] }>();
    expect(list.shares).toEqual([expect.objectContaining({ id: "docs", url: "https://alice-docs.example.com/?k=key" })]);
    expect((await f.call("GET", "/shares/nope")).status).toBe(404);
  });

  it.each([undefined, {}, { public: "true" }])("refuses %j as a visibility change", async (body) => {
    const f = await fixture();
    expect((await f.call("PATCH", "/shares/docs", body)).status).toBe(400);
    expect((await getMeta(f.bucket, "alice", "docs"))!.public).toBe(false);
  });

  it("makes a share public, then rotating the key makes it private again", async () => {
    const f = await fixture();
    expect(await (await f.call("PATCH", "/shares/docs", { public: true })).json()).toMatchObject({ public: true, url: "https://alice-docs.example.com/" });
    const rotated = await (await f.call("POST", "/shares/docs/key")).json<{ url: string; public: boolean }>();
    const key = new URL(rotated.url).searchParams.get("k");
    expect(rotated.public).toBe(false);
    expect(key).toBeTruthy();
    expect(key).not.toBe("key");
    expect((await getMeta(f.bucket, "alice", "docs"))!.accessKey).toBe(key);
  });

  it("swaps a key stored only as a hash for one it can hand back", async () => {
    const f = await fixture({ accessKey: undefined, keyHash: await sha256Hex("old") });
    expect(await (await f.call("GET", "/shares/docs")).json()).toMatchObject({ url: "https://alice-docs.example.com/" });
    await f.call("POST", "/shares/docs/key");
    const meta = (await getMeta(f.bucket, "alice", "docs"))!;
    expect(meta.keyHash).toBeUndefined();
    expect(meta.accessKey).toBeTruthy();
  });

  // Regression: each delete subtracted the size it had seen, so two at once
  // counted one file twice and the share undercounted its storage.
  it("counts a file once when two deletes of it race", async () => {
    const f = await fixture();
    // Both requests find the file before either deletes it.
    let release!: () => void;
    const bothFound = new Promise<void>(resolve => (release = resolve));
    const original = f.del.getMockImplementation()!;
    f.del.mockImplementation(async key => {
      await bothFound;
      return original(key);
    });
    const deletes = [f.call("DELETE", "/shares/docs/files/a%20b.css"), f.call("DELETE", "/shares/docs/files/a%20b.css")];
    await vi.waitFor(() => expect(f.del).toHaveBeenCalledTimes(2));
    release();
    await Promise.all(deletes);
    expect(await getMeta(f.bucket, "alice", "docs")).toMatchObject({ bytes: 2, fileCount: 1 });
  });

  it("deletes one file as a new generation, then the whole share", async () => {
    const f = await fixture();
    expect(await (await f.call("DELETE", "/shares/docs/files/a%20b.css")).json()).toMatchObject({ bytes: 2, fileCount: 1 });
    expect(f.records.has("sites/alice/docs/a b.css")).toBe(false);
    expect((await getMeta(f.bucket, "alice", "docs"))!.generation).toBe(2);
    expect((await f.call("DELETE", "/shares/docs/files/a%20b.css")).status).toBe(404);
    expect((await f.call("DELETE", "/shares/docs/files/..%2F..%2Fx")).status).toBe(404);
    expect(await (await f.call("DELETE", "/shares/docs")).json()).toEqual({ ok: true });
    expect([...f.records.keys()].filter(k => k.includes("/docs"))).toEqual([]);
  });

  it("finds the file path after the share id, even in a share named files", async () => {
    const f = await fixture();
    f.json("_sites/alice/files", { generation: 1, public: false, accessKey: "key", bytes: 3, fileCount: 1, createdAt: 0, lastDeployAt: 0 });
    f.records.set("sites/alice/files/a.css", { body: "a{}" });
    expect((await f.call("DELETE", "/shares/files/files/a.css")).status).toBe(200);
    expect(f.records.has("sites/alice/files/a.css")).toBe(false);
  });
});

describe("PUT /shares/{id}/files/{path}", () => {
  const put = (f: Awaited<ReturnType<typeof fixture>>, path: string, body: BodyInit) => apexApp.fetch(new Request(`https://example.com/shares/docs/files/${path}`, {
    method: "PUT", body, headers: { authorization: "Bearer alice.owner" },
  }), f.env);

  it("writes one file at its URL path and keeps the rest of the share", async () => {
    const f = await fixture();
    const res = await put(f, "m%C3%ADdia/v%C3%ADdeo%20%231.bin", new Uint8Array([0, 1, 2, 3]));
    expect(await res.json()).toMatchObject({ id: "docs", fileCount: 3, bytes: 9 });
    expect(f.records.get("sites/alice/docs/mídia/vídeo #1.bin")).toBeTruthy();
    expect(f.records.get("sites/alice/docs/index.html")!.body).toBe("hi");
    expect((await getMeta(f.bucket, "alice", "docs"))!.generation).toBe(2);
  });

  it("stores a tarball as the named file instead of unpacking it", async () => {
    const f = await fixture();
    const body = tar([{ name: "inner.html", body: "x" }]);
    expect((await put(f, "site.tar", body)).status).toBe(200);
    expect(f.records.get("sites/alice/docs/site.tar")!.body.length).toBe(body.length);
    expect(f.records.has("sites/alice/docs/inner.html")).toBe(false);
  });

  it.each(["", "..%2Fx", "_gen"])("refuses the path %j", async path => {
    const f = await fixture();
    expect((await put(f, path, "x")).status).toBe(400);
    expect((await getMeta(f.bucket, "alice", "docs"))!.generation).toBe(1);
  });
});

describe("PATCH /account", () => {
  it("refuses an email too long to fit the account record", async () => {
    const f = await fixture();
    expect((await f.call("PATCH", "/account", { email: `${"a".repeat(7000)}@x.com` })).status).toBe(400);
    expect(await (await f.call("PATCH", "/account", { email: "me@x.com" })).json()).toEqual({ username: "alice", email: "me@x.com" });
    expect((await getUser(f.bucket, "alice"))!.email).toBe("me@x.com");
  });

  it("cannot undo a suspension that lands while its body is still arriving", async () => {
    const f = await fixture();
    let send!: (text: string) => void;
    let end!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(ctrl) {
      send = text => ctrl.enqueue(new TextEncoder().encode(text));
      end = () => ctrl.close();
    } });
    const res = apexApp.fetch(new Request("https://example.com/account", {
      method: "PATCH", body, headers: { authorization: "Bearer alice.owner", "content-type": "application/json" },
      ...({ duplex: "half" } as object),
    }), f.env);
    send('{"email":"me@x.com"');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect((await handleAdmin(adminSuspend("alice"), f.env)).status).toBe(200);
    send("}");
    end();
    expect(await (await res).json()).toEqual({ error: "account suspended" });
    expect(await getUser(f.bucket, "alice")).toMatchObject({ suspended: true });
  });

  it("cannot undo a suspension that lands after the token was checked", async () => {
    const f = await fixture();
    const read = f.head.getMockImplementation()!;
    let reads = 0;
    f.head.mockImplementation(async (key: string) => {
      const obj = await read(key);
      if (key === "_users/alice" && ++reads === 1) {
        f.json("_users/alice", { tokenHash: await sha256Hex("owner"), plan: "free", createdAt: 0, suspended: true });
        f.records.get("_users/alice")!.body = "suspended";
      }
      return obj;
    });
    const res = await f.call("PATCH", "/account", { email: "me@x.com" });
    expect(res.status).toBe(403);
    expect(await getUser(f.bucket, "alice")).toMatchObject({ suspended: true });
    expect((await getUser(f.bucket, "alice"))!.email).toBeUndefined();
  });

  it("writes nothing when the email is unchanged", async () => {
    const f = await fixture();
    expect((await f.call("PATCH", "/account", { email: "me@x.com" })).status).toBe(200);
    f.put.mockClear();
    expect((await f.call("PATCH", "/account", { email: "me@x.com" })).status).toBe(200);
    expect(f.put).not.toHaveBeenCalled();
  });
});

const adminSuspend = (username: string) => new Request("http://localhost/admin/api/suspend", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username }),
});
