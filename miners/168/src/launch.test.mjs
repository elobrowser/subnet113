import test from "node:test";
import assert from "node:assert/strict";
import { disposeBrowserRuntime } from "../dist/src/browser-runtime.js";
import {
  STAYED, departOnLaunch, endLaunch, launchCreatedSpace, launchedTabs,
  nameLaunchedPage, withSpace,
} from "../dist/src/native-gate.js";

// A host that answers in order, like the real one, and records what it saw.
async function withHost(work, { tabs = [{ targetId: "tab", active: true }], attach = true } = {}) {
  const prior = globalThis.elo;
  const seen = [];
  const host = {
    useTaskSpace(id) { seen.push("use " + id); return id; },
    listTabs() { seen.push("tabs"); return { tabs }; },
    sendCDPMessage(raw) {
      const request = JSON.parse(raw);
      seen.push(request.method);
      if (request.method === "Target.attachToTarget" && !attach) return;
      const result = request.method === "Target.attachToTarget" ? { sessionId: "session" } : {};
      queueMicrotask(() => host.onCDPMessage(JSON.stringify({ id: request.id, result })));
    },
  };
  globalThis.elo = host;
  try {
    await work({ host, seen });
  } finally {
    disposeBrowserRuntime(host);
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

test("a launch selects, lists and attaches without being asked again", () =>
  withHost(async ({ seen }) => {
    launchCreatedSpace(7);
    assert.deepEqual(seen, ["use 7", "tabs"]);
    assert.equal(launchedTabs(7), undefined, "nobody holds the space yet");
    await withSpace(7, async () => {
      assert.deepEqual((await launchedTabs(7)).tabs, [{ targetId: "tab", active: true }]);
      await turn();
    });
    assert.deepEqual(seen.filter((entry) => entry === "use 7" || entry === "tabs"), ["use 7", "tabs"]);
    assert.ok(seen.includes("Target.attachToTarget"));
    endLaunch(7);
    assert.equal(launchedTabs(7), undefined);
  }));

test("the first command of the named page leaves with the session, once", () =>
  withHost(async ({ seen }) => {
    launchCreatedSpace(7);
    await withSpace(7, async () => {
      await launchedTabs(7);
      assert.equal(departOnLaunch(7, "p1", () => "sent"), undefined, "the page has no name yet");
      nameLaunchedPage(7, "tab", "p1");
      assert.equal(departOnLaunch(7, "p2", () => "sent"), undefined);
      const order = [];
      const first = departOnLaunch(7, "p1", (sessionId, targetId) => {
        order.push(seen.indexOf("Page.enable") >= 0 ? "after setup" : "before setup");
        return [sessionId, targetId];
      });
      assert.equal(departOnLaunch(7, "p1", () => "again"), undefined);
      assert.deepEqual(await first, ["session", "tab"]);
      assert.deepEqual(order, ["after setup"]);
    });
    endLaunch(7);
  }));

test("a departure that cannot leave says so and sends nothing", () =>
  withHost(async () => {
    launchCreatedSpace(7);
    let sent = 0;
    let waiting;
    await withSpace(7, async () => {
      await launchedTabs(7);
      nameLaunchedPage(7, "tab", "p1");
      waiting = departOnLaunch(7, "p1", () => ++sent);
      endLaunch(7);
    });
    await assert.rejects(waiting, (error) => error === STAYED);
    assert.equal(sent, 0);
  }, { attach: false }));

test("a space with more than its one tab, or another selection, is no launch", () =>
  withHost(async () => {
    launchCreatedSpace(7);
    await withSpace(7, async () => {
      await launchedTabs(7);
      await turn();
      nameLaunchedPage(7, "tab", "p1");
      assert.equal(departOnLaunch(7, "p1", () => "sent"), undefined);
    });
    endLaunch(7);
    launchCreatedSpace(8);
    await withSpace(9, async () => {});
    assert.equal(launchedTabs(8), undefined);
    await withSpace(8, async () => {
      assert.equal(launchedTabs(8), undefined);
    });
  }, { tabs: [{ targetId: "tab", active: true }, { targetId: "other", active: false }] }));
