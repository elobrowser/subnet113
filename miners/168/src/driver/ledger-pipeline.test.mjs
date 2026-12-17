import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PageLedgerStore } from "../../dist/src/page-ledger.js";
import {
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
} from "../../dist/src/page-model.js";

async function withStore(run) {
  const temp = await mkdtemp(join(tmpdir(), "elo-prepared-"));
  const rootDir = join(temp, "state");
  try {
    let reads = 0;
    const store = new PageLedgerStore({
      rootDir,
      browserInstanceId() {
        reads++;
        return "owner-a";
      },
    });
    await Promise.all([store.prepareForCreation(), store.prepareForCreation()]);
    assert.equal(reads, 1);
    assert.deepEqual(await readdir(rootDir), []);
    await store.initializeCreatedSpace(8, "item-A");
    assert.equal(reads, 1);
    await run(store, rootDir);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

test("prepared ledger recognizes a replacement even at the same path and size", () =>
  withStore(async (store, rootDir) => {
    const first = await store.getPage(8, "p1");
    first.targetId = "tampered";
    assert.equal((await store.getPage(8, "p1")).targetId, "item-A");
    const file = join(rootDir, (await readdir(rootDir))[0]);
    const content = await readFile(file, "utf8");
    await writeFile(file, content.replace("item-A", "item-B"));
    assert.equal((await store.getPage(8, "p1")).targetId, "item-B");
    await store.discard(8);
    await assert.rejects(store.getPage(8, "p1"), /not found/);
  }));

test("prepared reads still observe another writer's new version", () =>
  withStore(async (store, rootDir) => {
    const other = new PageLedgerStore({
      rootDir,
      browserInstanceId: "owner-a",
    });
    await store.getPage(8, "p1");
    await store.getPage(8, "p1");
    await other.closePage(8, "p1");
    await assert.rejects(store.getPage(8, "p1"), /closed/);
  }));

test("new inventories without openers can skip a read, while child tabs are adopted", async () => {
  for (const withChild of [false, true]) {
    const calls = [];
    const task = createTaskSpaceHandle(
      { id: 82, name: "startup", ownership: "agent" },
      {
        gate: {
          async withSpace(_space, run) {
            return run();
          },
        },
        supportsBackgroundPageDiscovery: () => true,
        ensureTargetDiscovery: async () => true,
        subscribeBrowserEvents: () => () => {},
        listTabs: async () => [
          { targetId: "parent" },
          ...(withChild ? [{ targetId: "child", openerId: "parent" }] : []),
        ],
        ledger: {
          async read() {
            calls.push("read");
            return {
              pages: { p1: { targetId: "parent" } },
              unmanagedTargets: {},
            };
          },
          async addPage() {
            calls.push("child");
            return { label: "p2", targetId: "child", openedBy: "agent" };
          },
        },
      },
    );
    await initializeTaskSpaceHandle(task);
    assert.deepEqual(calls, withChild ? ["read", "child"] : []);
  }
});

test("preparing an empty directory never overwrites a newer version", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "elo-contended-"));
  try {
    const store = new PageLedgerStore({
      rootDir,
      browserInstanceId: "owner-a",
    });
    await store.prepareForCreation();
    const writer = new PageLedgerStore({
      rootDir,
      browserInstanceId: "owner-a",
    });
    await writer.initializeCreatedSpace(8, "before");
    const [oldName] = await readdir(rootDir);
    await store.initializeCreatedSpace(8, "after");
    const [newName] = await readdir(rootDir);
    assert.notEqual(newName, oldName);
    assert.equal((await writer.getPage(8, "p1")).targetId, "after");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("prepared first publish can recover from a removed state directory", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "elo-restored-"));
  try {
    const store = new PageLedgerStore({
      rootDir,
      browserInstanceId: "owner-a",
    });
    await store.prepareForCreation();
    await rm(rootDir, { recursive: true, force: true });
    await store.initializeCreatedSpace(9, "new");
    const next = new PageLedgerStore({ rootDir, browserInstanceId: "owner-a" });
    assert.equal((await next.getPage(9, "p1")).targetId, "new");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
