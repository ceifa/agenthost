import { describe, expect, it } from "vitest";
import { apexApp } from "../src/apex";
import { sha256Hex } from "../src/ids";
import { getMeta } from "../src/storage";
import { runRetentionSweep } from "../src/sweep";
import { LIMITS, MAX_FILE_BYTES, MAX_RECORD_BYTES } from "../src/config";
import { signDirectUpload } from "../src/r2-signed";
import { testBucket, testKeyCheck } from "./test-bucket";
import { dekFor, fileKey, keyMd5, sseHeaders } from "../src/crypto";
import type { Env } from "../src/env";

const r2 = {
  R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  R2_BUCKET_NAME: "shares-bucket",
  R2_ACCESS_KEY_ID: "test-access-key",
  R2_SECRET_ACCESS_KEY: "test-secret-key",
};

describe("direct R2 upload signing", () => {
  const sse = sseHeaders("ab".repeat(32));
  const sseNames = "x-amz-server-side-encryption-customer-algorithm;x-amz-server-side-encryption-customer-key;x-amz-server-side-encryption-customer-key-md5";

  it("signs an exact-size PUT straight to the file's key in R2", async () => {
    const signed = await signDirectUpload(r2 as Env, "sites/user/demo/video.mp4", { bytes: 757_603_783, expiresIn: 900, sse });
    const url = new URL(signed.url);
    expect(url.host).toBe("0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com");
    expect(url.pathname).toBe("/shares-bucket/sites/user/demo/video.mp4");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
    // No content-disposition: the file opens inline unless a reader asks for ?download.
    // The length, which `curl -T` sets, and the file's key, which R2 then insists on.
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe(`content-length;host;${sseNames}`);
    expect(signed.headers).toEqual({ "content-length": "757603783", ...sse });
  });

  it("also signs a content type the caller forced", async () => {
    const signed = await signDirectUpload(r2 as Env, "sites/user/demo/video.bin", { bytes: 4, contentType: "video/webm", expiresIn: 900, sse });
    expect(new URL(signed.url).searchParams.get("X-Amz-SignedHeaders")).toBe(`content-length;content-type;host;${sseNames}`);
    expect(signed.headers).toEqual({ "content-length": "4", "content-type": "video/webm", ...sse });
  });

  it("refuses a key the URL would rewrite, rather than sign another one", async () => {
    await expect(signDirectUpload(r2 as Env, "sites/user/demo/a/./b.bin", { bytes: 4, expiresIn: 900, sse })).rejects.toThrow();
  });
});

async function fixture() {
  const f = testBucket();
  f.json("_users/alice", { tokenHash: await sha256Hex("owner"), plan: "free", createdAt: 0 });
  const env = { ...f.env, ...r2 } as Env;
  const call = (method: string, path: string, body?: unknown) => apexApp.fetch(new Request(`https://example.com${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: "Bearer alice.owner", "content-type": "application/json" },
  }), env);
  return { ...f, env, call };
}

describe("uploads into a share", () => {
  it("creates the share, reserves the bytes and hands back a keyed url", async () => {
    const f = await fixture();
    const res = await f.call("POST", "/shares/demo/uploads/prepare/video.mp4", { bytes: 4 });
    expect(res.status).toBe(200);
    const body = await res.json<{ uploadUrl: string; uploadHeaders: Record<string, string>; url: string }>();
    expect(new URL(body.uploadUrl).pathname).toBe("/shares-bucket/sites/alice/demo/video.mp4");
    const meta = (await getMeta(f.bucket, "alice", "demo"))!;
    const key = new URL(body.url).searchParams.get("k")!;
    expect(body.url).toBe(`https://alice-demo.example.com/?k=${key}`);
    expect(meta).toMatchObject({ generation: 0, bytes: 0, fileCount: 0, public: false, pending: { "video.mp4": { bytes: 4 } } });
    // A new share is encrypted: its record keeps no key, and R2 takes the file
    // only under the key signed into the URL, one that opens that file alone.
    expect(meta.keyCheck).toBe(testKeyCheck("demo", key));
    expect(JSON.stringify(meta)).not.toContain(key);
    const ssec = await fileKey(await dekFor(f.env, "demo", key), "video.mp4");
    expect(body.uploadHeaders).toEqual({ "content-length": "4", ...sseHeaders(ssec) });
    expect(new URL(body.uploadUrl).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;host;x-amz-server-side-encryption-customer-algorithm;x-amz-server-side-encryption-customer-key;x-amz-server-side-encryption-customer-key-md5");
  });

  it("refuses a completed upload stored under another key", async () => {
    const f = await fixture();
    const prepared = await (await f.call("POST", "/shares/demo/uploads/prepare/video.mp4", { bytes: 4 })).json<{ url: string }>();
    f.records.set("sites/alice/demo/video.mp4", { body: "data", ssecKeyMd5: keyMd5("ab".repeat(32)) });
    expect((await f.call("POST", "/shares/demo/uploads/complete/video.mp4")).status).toBe(400);
    expect(f.records.has("sites/alice/demo/video.mp4")).toBe(false);
    const key = new URL(prepared.url).searchParams.get("k")!;
    f.records.set("sites/alice/demo/video.mp4", { body: "data", ssecKeyMd5: keyMd5(await fileKey(await dekFor(f.env, "demo", key), "video.mp4")) });
    expect((await f.call("POST", "/shares/demo/uploads/prepare/video.mp4", { bytes: 4 })).status).toBe(200);
    expect((await f.call("POST", "/shares/demo/uploads/complete/video.mp4")).status).toBe(200);
  });

  it("commits a completed upload as a new generation and recounts the tree", async () => {
    const f = await fixture();
    await f.share("_sites/alice/demo", { generation: 3, bytes: 2, fileCount: 1, public: false, createdAt: 0, lastDeployAt: 0 });
    await f.file("sites/alice/demo/index.html", "hi");
    await f.call("POST", "/shares/demo/uploads/prepare/media/video.mp4", { bytes: 4 });
    expect((await f.call("POST", "/shares/demo/uploads/complete/media/video.mp4")).status).toBe(409);
    await f.file("sites/alice/demo/media/video.mp4", "data");
    const res = await f.call("POST", "/shares/demo/uploads/complete/media/video.mp4");
    expect(await res.json()).toEqual({ url: "https://alice-demo.example.com/?k=key", id: "demo", path: "media/video.mp4", bytes: 6, fileCount: 2 });
    const meta = (await getMeta(f.bucket, "alice", "demo"))!;
    expect(meta).toMatchObject({ generation: 4, bytes: 6, fileCount: 2 });
    expect(meta.pending).toBeUndefined();
    expect((await f.call("POST", "/shares/demo/uploads/complete/media/video.mp4")).status).toBe(404);
  });

  it("signs a forced content type and refuses a malformed one", async () => {
    const f = await fixture();
    const res = await f.call("POST", "/shares/demo/uploads/prepare/clip.bin", { bytes: 4, contentType: "Video/WebM" });
    expect((await res.json<{ uploadHeaders: Record<string, string> }>()).uploadHeaders).toMatchObject({ "content-length": "4", "content-type": "video/webm" });
    expect((await f.call("POST", "/shares/demo/uploads/prepare/other.bin", { bytes: 4, contentType: "not a type" })).status).toBe(400);
    expect((await getMeta(f.bucket, "alice", "demo"))!.pending).not.toHaveProperty(["other.bin"]);
  });

  it("names the file only in the URL, encoded like any other path", async () => {
    const f = await fixture();
    const prepared = await f.call("POST", "/shares/demo/uploads/prepare/m%C3%ADdia/v%C3%ADdeo%20%231.mp4", { bytes: 4 });
    const key = new URL((await prepared.json<{ url: string }>()).url).searchParams.get("k")!;
    expect((await getMeta(f.bucket, "alice", "demo"))!.pending).toHaveProperty(["mídia/vídeo #1.mp4"]);
    await f.file("sites/alice/demo/mídia/vídeo #1.mp4", "data", key);
    const res = await f.call("POST", "/shares/demo/uploads/complete/m%C3%ADdia/v%C3%ADdeo%20%231.mp4");
    expect(await res.json()).toMatchObject({ path: "mídia/vídeo #1.mp4", bytes: 4, fileCount: 1 });
  });

  // Regression: reservations grew the record without bound, so an owner could
  // fill R2's metadata limit and leave a takedown no room to write.
  it("keeps the record under its size budget however long the pending paths", async () => {
    const f = await fixture();
    const long = (i: number) => encodeURIComponent(`${i}`.padEnd(500, "€"));
    let refused: Response | undefined;
    for (let i = 0; i < 20 && !refused; i++) {
      const res = await f.call("POST", `/shares/demo/uploads/prepare/${long(i)}`, { bytes: 1 });
      if (res.status !== 200) refused = res;
    }
    expect(refused?.status).toBe(413);
    expect(await refused!.json()).toEqual({ error: expect.stringContaining("too many uploads pending") });
    const json = f.records.get("_sites/alice/demo")!.customMetadata!.json!;
    expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(MAX_RECORD_BYTES);
  });

  it("deletes an upload whose size doesn't match the reservation", async () => {
    const f = await fixture();
    await f.call("POST", "/shares/demo/uploads/prepare/video.mp4", { bytes: 4 });
    f.records.set("sites/alice/demo/video.mp4", { body: "too long" });
    expect((await f.call("POST", "/shares/demo/uploads/complete/video.mp4")).status).toBe(400);
    expect(f.records.has("sites/alice/demo/video.mp4")).toBe(false);
    expect((await getMeta(f.bucket, "alice", "demo"))!.pending).toEqual({});
  });

  it("counts reservations against the account, replacing a file at the same path", async () => {
    const f = await fixture();
    f.json("_sites/alice/other", { generation: 1, bytes: LIMITS.free.perUser - 10, fileCount: 1, public: true, createdAt: 0, lastDeployAt: 0 });
    await f.share("_sites/alice/demo", { generation: 1, bytes: 6, fileCount: 1, public: false, createdAt: 0, lastDeployAt: 0 });
    await f.file("sites/alice/demo/a.bin", "123456");
    // Replacing a.bin frees its 6 bytes; 10 fit, 11 don't.
    expect((await f.call("POST", "/shares/demo/uploads/prepare/a.bin", { bytes: 11 })).status).toBe(413);
    expect((await f.call("POST", "/shares/demo/uploads/prepare/a.bin", { bytes: 10 })).status).toBe(200);
    // That reservation now holds the rest of the account.
    expect((await f.call("POST", "/shares/demo/uploads/prepare/b.bin", { bytes: 1 })).status).toBe(413);
    expect((await f.call("POST", "/shares/demo/uploads/prepare/big.bin", { bytes: MAX_FILE_BYTES + 1 })).status).toBe(413);
  });

  it("caps a paid account at 1 TB", async () => {
    const f = await fixture();
    f.json("_users/alice", { tokenHash: await sha256Hex("owner"), plan: "paid", createdAt: 0 });
    f.json("_sites/alice/other", { generation: 1, bytes: 1024 ** 4 - 10, fileCount: 1, public: true, createdAt: 0, lastDeployAt: 0 });
    expect((await f.call("POST", "/shares/demo/uploads/prepare/a.bin", { bytes: 11 })).status).toBe(413);
    expect((await f.call("POST", "/shares/demo/uploads/prepare/a.bin", { bytes: 10 })).status).toBe(200);
  });

  it("lets one file take the whole account: plans cap storage, not shares or files", async () => {
    const f = await fixture();
    expect((await f.call("POST", "/shares/demo/uploads/prepare/all.bin", { bytes: LIMITS.free.perUser })).status).toBe(200);
    expect((await f.call("POST", "/shares/other/uploads/prepare/one.bin", { bytes: 1 })).status).toBe(413);
  });

  it.each([
    ["no JSON", "a.bin", undefined],
    ["no path", "", { bytes: 1 }],
    ["an unsafe path", "..%2Fx", { bytes: 1 }],
    ["a dot segment", "a%5C.%5Cb.bin", { bytes: 1 }],
    ["the live-reload path", "_gen", { bytes: 1 }],
    ["a zero size", "a.bin", { bytes: 0 }],
  ])("refuses %s without reserving anything", async (_, path, body) => {
    const f = await fixture();
    expect((await f.call("POST", `/shares/demo/uploads/prepare/${path}`, body)).status).toBe(400);
    expect(f.records.has("_sites/alice/demo")).toBe(false);
  });

  it("sweeps uploads never completed, along with whatever landed", async () => {
    const f = await fixture();
    await f.share("_sites/alice/demo", {
      generation: 1, bytes: 2, fileCount: 1, public: false, createdAt: 0, lastDeployAt: 1000,
      pending: { "old.mp4": { bytes: 4, expiresAt: 1500 }, "new.mp4": { bytes: 4, expiresAt: 5000 } },
    });
    f.records.set("sites/alice/demo/index.html", { body: "hi" });
    f.records.set("sites/alice/demo/old.mp4", { body: "data" });
    await runRetentionSweep(f.env, 2000);
    expect(f.records.has("sites/alice/demo/old.mp4")).toBe(false);
    expect(f.records.has("sites/alice/demo/index.html")).toBe(true);
    expect(Object.keys((await getMeta(f.bucket, "alice", "demo"))!.pending!)).toEqual(["new.mp4"]);
  });
});
