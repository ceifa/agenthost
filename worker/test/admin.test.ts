import { describe, expect, it, vi } from "vitest";
import { handleAdmin } from "../src/admin";
import { getUser } from "../src/storage";
import { testBucket } from "./test-bucket";

const user = { tokenHash: "x", plan: "free", createdAt: 0 };

function fixture() {
  const f = testBucket();
  f.json("_users/alice", user);
  const post = (path: string, body: BodyInit) => handleAdmin(new Request(`http://localhost/admin/api/${path}`, {
    method: "POST", body, headers: { "content-type": "application/json" },
  }), f.env);
  return { ...f, post };
}

describe("admin request bodies", () => {
  it.each(["plan", "rename", "takedown"])("answers a malformed %s body with 400, not a crash", async (path) => {
    const f = fixture();
    for (const body of ["{not json", "[]", "null", "{}"]) {
      const res = await f.post(path, body);
      expect(res.status, body).toBe(400);
      expect(await res.json<{ error: string }>()).toHaveProperty("error");
    }
    expect(f.put).not.toHaveBeenCalled();
  });

  it("rejects a non-boolean tombstone", async () => {
    const f = fixture();
    const res = await f.post("takedown", JSON.stringify({ username: "alice", siteId: "docs", tombstone: "yes" }));
    expect(res.status).toBe(400);
  });
});

describe("account list", () => {
  it("flags which accounts on the page have shares", async () => {
    const f = testBucket(3);
    for (const name of ["alice", "bob", "carol", "dan"]) f.json(`_users/${name}`, user);
    // Owners outside the page and a second LIST page around it.
    for (const name of ["aaron", "alice", "amy", "anna", "dave"]) f.records.set(`sites/${name}/docs/index.html`, { body: "x" });
    await f.share("_sites/alice/docs", { generation: 1, public: false }, "key", user.tokenHash);
    await f.file("sites/alice/docs/index.html", "hi");
    f.records.set("sites/carol/old/index.html", { body: "x" });
    f.records.set("sites/dan/video/demo.mp4", { body: "x" });
    const flags = async (cursor = "") => {
      const res = await handleAdmin(new Request(`http://localhost/admin/api/users${cursor && `?cursor=${cursor}`}`), f.env);
      return res.json<{ users: { username: string; hasShares: boolean }[]; cursor: string | null }>();
    };
    const first = await flags();
    const second = await flags(first.cursor!);
    expect(Object.fromEntries([...first.users, ...second.users].map((u) => [u.username, u.hasShares]))).toEqual({ alice: true, bob: false, carol: true, dan: true });
  });
});

describe("admin page loading", () => {
  it("overlaps user lookup and site listing on GET /admin/api/sites", async () => {
    const f = fixture();
    f.json("_sites/alice/docs", { generation: 1, bytes: 10, fileCount: 1, createdAt: 1, lastDeployAt: 1, public: false });
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const originalHead = f.head.getMockImplementation()!;
    f.head.mockImplementation(async (key: string) => {
      if (key === "_users/alice") await gate;
      return originalHead(key);
    });
    const req = handleAdmin(new Request("http://localhost/admin/api/sites?username=alice"), f.env);
    try {
      await vi.waitFor(() => expect(f.list).toHaveBeenCalledOnce());
    } finally {
      release();
    }
    const res = await req;
    expect(res.status).toBe(200);
    expect((await res.json<{ sites: { siteId: string }[] }>()).sites.map(s => s.siteId)).toEqual(["docs"]);
  });

  it("caches hashed admin assets immutably and forwards validators", async () => {
    const f = fixture();
    const fetch = vi.fn(async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (req.headers.get("if-none-match") === '"v1"') return new Response(null, { status: 304 });
      if (path === "/admin/assets/index-abc.js") return new Response("console.log(1)", { headers: { "content-type": "text/javascript" } });
      if (path === "/admin/index.html") return new Response("<html></html>", { headers: { "content-type": "text/html", etag: '"v1"' } });
      return new Response("not found", { status: 404 });
    });
    const env = { ...f.env, ASSETS: { fetch } as unknown as Fetcher };

    const asset = await handleAdmin(new Request("http://localhost/assets/index-abc.js"), env);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");

    const revalidated = await handleAdmin(new Request("http://localhost/", { headers: { "if-none-match": '"v1"' } }), env);
    expect(revalidated.status).toBe(304);
  });
});

describe("rename", () => {
  it("stops the old name publishing before it copies the account", async () => {
    const f = fixture();
    await f.share("_sites/alice/docs", { generation: 1, public: false }, "key", user.tokenHash);
    await f.file("sites/alice/docs/index.html", "hi");
    let suspendedDuringCopy: boolean | undefined;
    const get = f.get.getMockImplementation()!;
    f.get.mockImplementation(async (key: string, opts?: R2GetOptions) => {
      suspendedDuringCopy ??= (await getUser(f.bucket, "alice"))?.suspended;
      return get(key, opts);
    });
    expect((await f.post("rename", JSON.stringify({ from: "alice", to: "bob" }))).status).toBe(200);
    expect(suspendedDuringCopy).toBe(true);
    expect(await getUser(f.bucket, "bob")).toEqual(user);
    expect(f.records.has("_users/alice")).toBe(false);
  });

  it("does not overwrite an account that takes the name after it was checked", async () => {
    const f = fixture();
    f.json("_users/bob", { ...user, tokenHash: "bob" });
    const head = f.head.getMockImplementation()!;
    let first = true;
    f.head.mockImplementation(async (key: string) => {
      if (key === "_users/bob" && first) {
        first = false;
        return null;
      }
      return head(key);
    });
    expect((await f.post("rename", JSON.stringify({ from: "alice", to: "bob" }))).status).toBe(409);
    expect((await getUser(f.bucket, "bob"))!.tokenHash).toBe("bob");
    expect(await getUser(f.bucket, "alice")).toEqual(user);
  });
});
