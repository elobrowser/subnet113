import test from "node:test";
import assert from "node:assert/strict";
import {
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
} from "../../dist/src/page-model.js";
import {
  clearPreferredTarget,
  disposeBrowserRuntime,
} from "../../dist/src/browser-runtime.js";
import { resetSink } from "../../dist/src/output-sink.js";

async function exercise(id, run) {
  const previous = globalThis.elo;
  const calls = [];
  const page = { label: "p1", targetId: "initial", openedBy: "agent" };
  const host = {
    taken: false,
    active: "initial",
    useTaskSpace(space) {
      calls.push("use:" + space);
      if (this.taken)
        return { error: "taken", error_code: "ELO_TASK_SPACE_USER_IN_CONTROL" };
    },
    listTabs() {
      calls.push("tabs");
      if (this.taken)
        return { error: "taken", error_code: "ELO_TASK_SPACE_USER_IN_CONTROL" };
      return {
        tabs: [{ targetId: "initial", active: this.active === "initial" }],
      };
    },
    createTab() {
      return { targetId: "other" };
    },
    sendCDPMessage(payload) {
      const req = JSON.parse(payload);
      calls.push(req.method);
      const result =
        req.method === "Target.attachToTarget"
          ? { sessionId: "session:" + req.params.targetId }
          : req.method === "Runtime.evaluate"
            ? { result: { type: "number", value: 1 } }
            : {};
      queueMicrotask(() =>
        host.onCDPMessage(JSON.stringify({ id: req.id, result })),
      );
    },
  };
  const ledger = {
    async initializeCreatedSpace() {
      calls.push("record");
      return page;
    },
    async getPage() {
      return page;
    },
    async read() {
      return { pages: { p1: page }, unmanagedTargets: {} };
    },
    async reconcile() {
      return this.read();
    },
  };
  globalThis.elo = host;
  try {
    const task = createTaskSpaceHandle(
      { id, ownership: "agent", name: "created" },
      { ledger },
    );
    await run({ task, host, ledger, calls });
  } finally {
    disposeBrowserRuntime(host);
    clearPreferredTarget();
    resetSink();
    if (previous === undefined) delete globalThis.elo;
    else globalThis.elo = previous;
  }
}

test("fresh task attaches in the p1 write and rechecks foreground before first action", async () =>
  exercise(71, async ({ task, host, calls }) => {
    await initializeTaskSpaceHandle(task, { created: true });
    assert.equal(calls.filter((c) => c === "use:71").length, 1);
    assert.ok(calls.indexOf("Target.attachToTarget") >= 0);
    assert.ok(calls.indexOf("Target.attachToTarget") < calls.indexOf("record"));
    const before = calls.length;
    assert.equal(await task.page("p1").evaluate(() => 1), 1);
    assert.ok(calls.slice(before).includes("tabs"));
    assert.equal(calls.filter((c) => c === "Target.attachToTarget").length, 1);
    host.taken = true;
    await assert.rejects(
      task.page("p1").evaluate(() => 1),
      { error_code: "ELO_TASK_SPACE_USER_IN_CONTROL" },
    );
    assert.equal(calls.filter((c) => c === "Runtime.evaluate").length, 1);
  }));

test("a foreground change after p1 initialization forces selection", async () =>
  exercise(72, async ({ task, host, calls }) => {
    await initializeTaskSpaceHandle(task, { created: true });
    host.active = "other";
    assert.equal(await task.page("p1").evaluate(() => 1), 1);
    assert.equal(calls.filter((c) => c === "use:72").length, 2);
  }));

test("newPage rolls back a failed ledger write after joining the session request", async () =>
  exercise(73, async ({ task, ledger, calls }) => {
    ledger.addPage = async () => {
      calls.push("record");
      throw Error("write failed");
    };
    await assert.rejects(task.newPage(), /write failed/);
    assert.ok(calls.indexOf("Target.attachToTarget") >= 0);
    assert.ok(calls.indexOf("Target.attachToTarget") < calls.indexOf("record"));
    assert.ok(calls.indexOf("Page.enable") > 0);
    assert.ok(
      calls.indexOf("Page.enable") < calls.indexOf("Target.closeTarget"),
    );
  }));

function observeBlank(host, targetId = "initial") {
  host.onCDPMessage(JSON.stringify({
    method: "Target.targetCreated",
    params: { targetInfo: { targetId, type: "page", url: "about:blank" } },
  }));
}

test("one live inventory initializes the active blank tab without skipping first-use control", async () =>
  exercise(74, async ({ task, host, calls }) => {
    const list = host.listTabs.bind(host);
    host.listTabs = () => {
      observeBlank(host);
      const result = list();
      if (result.tabs) result.tabs[0].url = "about:blank";
      return result;
    };
    await initializeTaskSpaceHandle(task, { created: true });
    assert.equal(calls.filter((c) => c === "tabs").length, 1);
    assert.equal(calls.filter((c) => c === "record").length, 1);
    assert.ok(!calls.includes("Page.navigate"));
    host.taken = true;
    await assert.rejects(task.page("p1").evaluate(() => 1), {
      error_code: "ELO_TASK_SPACE_USER_IN_CONTROL",
    });
    assert.equal(calls.filter((c) => c === "tabs").length, 2);
    assert.ok(!calls.includes("Runtime.evaluate"));
  }));

test("an opener observed during p1 creation retains live child reconciliation", async () =>
  exercise(75, async ({ task, host, ledger, calls }) => {
    const tabs = [{ targetId: "initial", url: "about:blank", active: true }];
    const child = { targetId: "child", type: "page", openerId: "initial" };
    host.listTabs = () => {
      calls.push("tabs");
      return { tabs: [...tabs] };
    };
    const initialize = ledger.initializeCreatedSpace;
    ledger.initializeCreatedSpace = async () => {
      observeBlank(host);
      tabs.push(child);
      host.onCDPMessage(JSON.stringify({
        method: "Target.targetCreated", params: { targetInfo: child },
      }));
      return initialize();
    };
    const adopted = [];
    ledger.addPage = async (id, targetId) => {
      adopted.push(targetId);
      return { label: "p2", targetId, openedBy: "agent" };
    };
    await initializeTaskSpaceHandle(task, { created: true });
    assert.equal(calls.filter((c) => c === "tabs").length, 2);
    assert.deepEqual(adopted, ["child"]);
  }));

test("nonblank initial pages still check for child pages", async () =>
  exercise(76, async ({ task, host, calls }) => {
    const list = host.listTabs.bind(host);
    host.listTabs = () => {
      const result = list();
      result.tabs[0].url = "chrome://newtab/";
      return result;
    };
    await initializeTaskSpaceHandle(task, { created: true });
    assert.equal(calls.filter((c) => c === "tabs").length, 2);
  }));

test("an acknowledged discovery without events still checks the live tab inventory", async () =>
  exercise(77, async ({ task, host, calls }) => {
    const list = host.listTabs.bind(host);
    host.listTabs = () => {
      const result = list();
      result.tabs[0].url = "about:blank";
      return result;
    };
    await initializeTaskSpaceHandle(task, { created: true });
    assert.equal(calls.filter((c) => c === "tabs").length, 2);
  }));

test("additional targets without CDP opener data preserve native child recovery", async () =>
  exercise(78, async ({ task, host, ledger, calls }) => {
    const tabs = [{ targetId: "initial", url: "about:blank", active: true }];
    host.listTabs = () => {
      calls.push("tabs");
      return { tabs: [...tabs] };
    };
    const initialize = ledger.initializeCreatedSpace;
    ledger.initializeCreatedSpace = async () => {
      observeBlank(host);
      for (const [targetId, openerId] of [["child", "initial"], ["nested", "child"]]) {
        observeBlank(host, targetId);
        tabs.push({ targetId, openerId });
      }
      return initialize();
    };
    const adopted = [];
    ledger.addPage = async (id, targetId) => {
      adopted.push(targetId);
      return { label: "p" + (adopted.length + 1), targetId, openedBy: "agent" };
    };
    await initializeTaskSpaceHandle(task, { created: true });
    assert.equal(calls.filter((c) => c === "tabs").length, 2);
    assert.deepEqual(adopted, ["child", "nested"]);
  }));
