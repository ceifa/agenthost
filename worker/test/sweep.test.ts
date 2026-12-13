import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runRetentionSweep } from "../src/sweep";
import { testBucket } from "./test-bucket";

const DAY = 86400000;
const user = { tokenHash: "hash", plan: "free" as const, createdAt: 0 };
const meta = { generation: 1, public: false, keyCheck: "check", ownerKey: "sealed", bytes: 10, fileCount: 1, createdAt: 0, lastDeployAt: 0 };
const keys = (f: ReturnType<typeof testBucket>, prefix: string) => [...f.records.keys()].filter(k => k.startsWith(prefix)).sort();

function share(f: ReturnType<typeof testBucket>, username: string, id: string, lastDeployAt = 0) {
  f.json(`_sites/${username}/${id}`, { ...meta, lastDeployAt });
  f.records.set(`sites/${username}/${id}/index.html`, { body: "x" });
}

describe("retention sweep at scale", () => {
  // Regression: two LISTs per account. Every anonymous publish is an account, so
  // a few thousand of them passed the subrequest limit and the run died midway.
  it("reads every account, share, visit and file in five listings, however many accounts", async () => {
    const f = testBucket();
    const now = 5 * DAY;
    for (let i = 0; i < 300; i++) {
      const name = `user${String(i).padStart(3, "0")}`;
      f.json(`_users/${name}`, user);
      share(f, name, "docs", now);
      f.records.set(`_visits/${name}/docs`, { body: "", uploaded: new Date(now) });
    }
    const result = await runRetentionSweep(f.env, now);
    // Accounts, shares and visits for retention; files and shares again for orphans.
    expect(result).toMatchObject({ checked: 300, deletedCount: 0, complete: true, ops: 5, unowned: 0, orphans: 0 });
    expect(f.list).toHaveBeenCalledTimes(5);
  });

  it("joins the listings correctly when one username is the start of another, across pages", async () => {
    const f = testBucket(2);
    const now = 100 * DAY;
    for (const name of ["a1", "ab", "abc", "abcd", "b"]) f.json(`_users/${name}`, user);
    share(f, "a1", "stale");
    share(f, "ab", "stale");
    share(f, "ab", "visited");
    share(f, "abc", "fresh", now);
    share(f, "abcd", "stale");
    share(f, "abcd", "visited");
    share(f, "b", "stale");
    f.records.set("_visits/ab/visited", { body: "", uploaded: new Date(now - DAY) });
    f.records.set("_visits/abcd/visited", { body: "", uploaded: new Date(now - DAY) });
    f.records.set("_visits/abcd/stale", { body: "", uploaded: new Date(now - 20 * DAY) });
    const result = await runRetentionSweep(f.env, now);
    expect(result).toMatchObject({ checked: 7, complete: true });
    expect(keys(f, "_sites/")).toEqual(["_sites/ab/visited", "_sites/abc/fresh", "_sites/abcd/visited"]);
    expect(keys(f, "sites/")).toEqual(["sites/ab/visited/index.html", "sites/abc/fresh/index.html", "sites/abcd/visited/index.html"]);
    // Emptied, old, free accounts go; the ones with a share left stay.
    expect(keys(f, "_users/")).toEqual(["_users/ab", "_users/abc", "_users/abcd"]);
  });

  it("leaves rows whose account is gone or oddly named alone, without losing its place", async () => {
    const f = testBucket(1);
    for (const name of ["a", "ab"]) f.json(`_users/${name}`, { ...user, plan: "paid" });
    f.json("_users/a-b", user);
    share(f, "a", "old");
    share(f, "a-b", "old"); // sorts before "a/" here, after "a" among accounts
    share(f, "aa", "old"); // no account record
    share(f, "ab", "old");
    const result = await runRetentionSweep(f.env, 400 * DAY);
    expect(keys(f, "_sites/")).toEqual(["_sites/a-b/old", "_sites/aa/old"]);
    expect(keys(f, "_users/")).toEqual(["_users/a", "_users/a-b", "_users/ab"]);
    expect(result).toMatchObject({ checked: 2, unowned: 2, complete: true });
  });
});

describe("retention sweep and taken-down shares", () => {
  // Regression: the sweep deleted a taken-down record like any other, and the
  // owner's next PUT to the id brought the address back.
  it("empties a taken-down share past retention but keeps its record and account", async () => {
    const f = testBucket();
    const now = 100 * DAY;
    f.json("_users/mallory", user);
    f.json("_sites/mallory/phish", { ...meta, tombstone: true, pending: { "x.bin": { bytes: 5, expiresAt: now + DAY } } });
    f.records.set("sites/mallory/phish/index.html", { body: "x" });
    f.records.set("_visits/mallory/phish", { body: "", uploaded: new Date(0) });
    await runRetentionSweep(f.env, now);
    expect(keys(f, "sites/")).toEqual([]);
    expect(keys(f, "_visits/")).toEqual([]);
    expect(keys(f, "_users/")).toEqual(["_users/mallory"]);
    const record = JSON.parse(f.records.get("_sites/mallory/phish")!.customMetadata!.json!);
    expect(record).toMatchObject({ tombstone: true, bytes: 0, fileCount: 0 });
    expect(record.pending).toBeUndefined();
    // Once emptied, later runs leave it as it is.
    f.put.mockClear();
    await runRetentionSweep(f.env, now + DAY);
    expect(f.put).not.toHaveBeenCalled();
  });
});

describe("retention sweep of a taken-down share", () => {
  // Regression: the record was zeroed after the files were listed, so a file
  // published in between stayed stored with nothing counting it.
  it("counts a file that lands while the share is emptied", async () => {
    const f = testBucket();
    const now = 100 * DAY;
    f.json("_users/mallory", user);
    f.json("_sites/mallory/phish", { ...meta, tombstone: true });
    f.records.set("sites/mallory/phish/index.html", { body: "x" });
    const del = f.del.getMockImplementation()!;
    f.del.mockImplementation(async key => {
      await del(key);
      if ([key].flat().includes("sites/mallory/phish/index.html")) f.records.set("sites/mallory/phish/late.html", { body: "late" });
    });
    await runRetentionSweep(f.env, now);
    const record = JSON.parse(f.records.get("_sites/mallory/phish")!.customMetadata!.json!);
    expect(record).toMatchObject({ tombstone: true, bytes: 4, fileCount: 1 });
  });
});

describe("retention sweep failures", () => {
  // Regression: one share's failed write threw out of the run, so every account
  // sorted after it went unswept, night after night.
  it("counts a share that fails and carries on with the rest", async () => {
    const f = testBucket();
    const now = 100 * DAY;
    for (const name of ["a", "b"]) f.json(`_users/${name}`, user);
    f.json("_sites/a/busy", { ...meta, lastDeployAt: now, pending: { "x.bin": { bytes: 5, expiresAt: 0 } } });
    share(f, "a", "stuck");
    share(f, "b", "old");
    const put = f.put.getMockImplementation()!;
    f.put.mockImplementation((key, ...rest) => key === "_sites/a/busy" ? Promise.reject(new Error("429")) : put(key, ...rest));
    const del = f.del.getMockImplementation()!;
    f.del.mockImplementation(keys => [keys].flat().includes("_sites/a/stuck") ? Promise.reject(new Error("R2 unavailable")) : del(keys));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runRetentionSweep(f.env, now);
    error.mockRestore();
    expect(result).toMatchObject({ errors: 2, complete: true });
    expect(keys(f, "_sites/")).toEqual(["_sites/a/busy", "_sites/a/stuck"]);
    // An account whose shares could not all be handled is not judged empty.
    expect(keys(f, "_users/")).toEqual(["_users/a"]);
  });
});

describe("files no share record points at", () => {
  const old = new Date(0);
  const now = 2 * DAY;

  // Regression: a first publish that failed after writing files, or a presigned
  // URL used after its share was deleted, left files under sites/ that no record
  // named. The sweep walked records only, so they stayed forever, uncounted.
  it("are deleted once they are a day old", async () => {
    const f = testBucket(2);
    f.json("_users/alice", { ...user, createdAt: now });
    share(f, "alice", "docs", now);
    f.records.set("sites/alice/gone/big.bin", { body: "x", uploaded: old });
    f.records.set("sites/alice/gone/deep/a.html", { body: "x", uploaded: old });
    f.records.set("sites/ghost/leak/big.bin", { body: "x", uploaded: old }); // no account either
    const result = await runRetentionSweep(f.env, now);
    expect(keys(f, "sites/")).toEqual(["sites/alice/docs/index.html"]);
    expect(result).toMatchObject({ orphans: 3, complete: true });
    expect(result.deleted).toEqual(["orphan:alice/gone/big.bin", "orphan:alice/gone/deep/a.html", "orphan:ghost/leak/big.bin"]);
  });

  it("are left alone while a publish could still be writing them", async () => {
    const f = testBucket();
    f.records.set("sites/newcomer/first/index.html", { body: "x", uploaded: new Date(now - DAY + 1000) });
    f.records.set("sites/newcomer/first/old.html", { body: "x", uploaded: new Date(now - DAY - 1000) });
    await runRetentionSweep(f.env, now);
    expect(keys(f, "sites/")).toEqual(["sites/newcomer/first/index.html"]);
  });

  it("never touches a recorded share, whatever its id sorts like", async () => {
    const f = testBucket(1);
    f.json("_users/u", { ...user, createdAt: now });
    // Among files "a-b/" sorts before "a/"; among records "a" sorts before "a-b".
    for (const id of ["a", "a-b", "a.b", "a_b", "ab"]) {
      f.json(`_sites/u/${id}`, { ...meta, lastDeployAt: now });
      f.records.set(`sites/u/${id}/index.html`, { body: "x", uploaded: old });
    }
    f.records.set("sites/u/a-c/index.html", { body: "x", uploaded: old });
    const result = await runRetentionSweep(f.env, now);
    expect(keys(f, "sites/")).toEqual(["a", "a-b", "a.b", "a_b", "ab"].map(id => `sites/u/${id}/index.html`).sort());
    expect(result.orphans).toBe(1);
  });

  it("leaves an upload in flight and an oddly named owner alone", async () => {
    const f = testBucket();
    f.json("_users/u", { ...user, createdAt: now });
    f.json("_sites/u/vid", { ...meta, lastDeployAt: now, pending: { "demo.mp4": { bytes: 5, expiresAt: now + DAY } } });
    f.records.set("sites/u/vid/demo.mp4", { body: "x", uploaded: old });
    f.records.set("sites/odd-name/x/index.html", { body: "x", uploaded: old });
    await runRetentionSweep(f.env, now);
    expect(keys(f, "sites/")).toEqual(["sites/odd-name/x/index.html", "sites/u/vid/demo.mp4"]);
  });

  it("stops with the budget and finishes on a later run", async () => {
    const f = testBucket(1);
    for (const name of ["a", "b", "c", "d", "e"]) f.records.set(`sites/${name}/leak/x.bin`, { body: "x", uploaded: old });
    const first = await runRetentionSweep(f.env, now, { maxOps: 5, maxMs: 60_000 });
    expect(first.complete).toBe(false);
    let runs = 1;
    while (!(await runRetentionSweep(f.env, now, { maxOps: 5, maxMs: 60_000 })).complete) {
      if (++runs > 20) throw new Error("the sweep stopped making progress");
    }
    expect(keys(f, "sites/")).toEqual([]);
  });
});

describe("retention sweep budget", () => {
  function crowded() {
    const f = testBucket();
    for (const name of ["a", "b", "c", "d"]) {
      f.json(`_users/${name}`, user);
      share(f, name, "old");
      share(f, name, "older");
    }
    return f;
  }

  it("stops cleanly when the budget runs out and finishes on later runs", async () => {
    const f = crowded();
    const now = 100 * DAY;
    const first = await runRetentionSweep(f.env, now, { maxOps: 10, maxMs: 60_000 });
    expect(first.complete).toBe(false);
    expect(first.deletedCount).toBeGreaterThan(0);
    expect(keys(f, "_sites/").length).toBeLessThan(8);
    expect(keys(f, "_sites/").length).toBeGreaterThan(0);
    // An account whose shares were not all read is not judged empty.
    for (const key of keys(f, "_sites/")) expect(f.records.has(`_users/${key.split("/")[1]}`)).toBe(true);

    let runs = 1;
    while (!(await runRetentionSweep(f.env, now, { maxOps: 10, maxMs: 60_000 })).complete) {
      if (++runs > 20) throw new Error("the sweep stopped making progress");
    }
    expect(keys(f, "_sites/")).toEqual([]);
    expect(keys(f, "sites/")).toEqual([]);
    expect(keys(f, "_users/")).toEqual([]);
  });

  it("stops when it runs out of time", async () => {
    const f = crowded();
    const result = await runRetentionSweep(f.env, 100 * DAY, { maxOps: 1_000_000, maxMs: 0 });
    expect(result).toMatchObject({ complete: false, deletedCount: 0 });
    expect(keys(f, "_sites/")).toHaveLength(8);
  });
});

describe("cron handler", () => {
  it("fails the invocation when the sweep fails, instead of losing the error", async () => {
    const f = testBucket();
    f.list.mockRejectedValueOnce(new Error("R2 unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(worker.scheduled!({} as ScheduledController, f.env, {} as ExecutionContext)).rejects.toThrow("R2 unavailable");
    expect(error).toHaveBeenCalledWith("retention sweep failed:", expect.any(Error));
    error.mockRestore();
  });

  it("logs what a run did", async () => {
    const f = testBucket();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.scheduled!({} as ScheduledController, f.env, {} as ExecutionContext);
    expect(JSON.parse(log.mock.calls[0]![1] as string)).toMatchObject({ checked: 0, complete: true, ops: 2, orphans: 0 });
    log.mockRestore();
  });
});
