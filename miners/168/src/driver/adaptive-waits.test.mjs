import test from "node:test";
import assert from "node:assert/strict";
import {
  waitForLoadStateInPage,
  waitForSelectorInPage,
} from "../../dist/src/driver/page-waits.js";

test("a native observer covers an asynchronous update without a second trip", async () => {
  const prior = globalThis.elo;
  globalThis.elo = { sendCDPMessage() {} };
  try {
    let elapsed = 0,
      probes = 0;
    const services = {
      now: () => elapsed,
      sleep: async () => assert.fail("unexpected backoff"),
      async cdp(method, params, sessionId, timeoutMs) {
        probes++;
        assert.equal(method, "Runtime.evaluate");
        assert.equal(sessionId, "s");
        assert.equal(timeoutMs, 2000);
        assert.equal(params.awaitPromise, true);
        assert.match(params.expression, /MutationObserver/);
        assert.match(params.expression, /finish\("elapsed"\),400\)/);
        assert.match(params.expression, /window.length/);
        elapsed = 300;
        return { result: { value: "visible" } };
      },
    };
    assert.equal(
      await waitForSelectorInPage(
        services,
        "s",
        new Map(),
        "button",
        { timeout: 2000 },
        async () => assert.fail("frame query on a known main document"),
      ),
      true,
    );
    assert.equal(probes, 1);
  } finally {
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
});

test("long network idle intervals back off while retaining the final live child check", async () => {
  let now = 0;
  let last = 0;
  let checks = 0;
  const services = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    pageNetworkSessions: async () => (now < 400 ? ["top"] : ["top", "frame"]),
    ensureNetworkTracking: async () => {},
    networkActivity(ids) {
      ++checks;
      if (ids.includes("frame")) last = 400;
      return { tracking: true, inflight: 0, lastActivityAt: last };
    },
  };
  await waitForLoadStateInPage(services, "s", "networkidle", {
    timeout: 1200,
    idleMs: 500,
  });
  assert.equal(now, 900);
  assert(checks < 30);
});

async function lateFrameWait({ at, timeout, sendFrameChange }) {
  const prior = globalThis.elo;
  globalThis.elo = { sendCDPMessage() {} };
  let now = 0;
  const discoveries = [];
  const services = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    async cdp(method, params, id) {
      if (method === "Runtime.evaluate" && params.returnByValue) {
        const windowMs = Number(
          params.expression.match(/finish\("elapsed"\),(\d+)\)/)?.[1] || 0,
        );
        if (windowMs && now < at) {
          now = Math.min(now + windowMs, at);
          const changed =
            now === at &&
            sendFrameChange &&
            params.expression.includes('finish("frames")');
          return { result: { value: changed ? "frames" : "elapsed" } };
        }
        return { result: { value: "absent" } };
      }
      if (method === "Runtime.evaluate")
        return id === "child"
          ? { result: { objectId: "childButton" } }
          : { result: { type: "undefined" } };
      if (method === "Runtime.callFunctionOn")
        return { result: { value: true } };
      if (method === "Runtime.releaseObject") return {};
      throw Error("Unexpected command " + method);
    },
  };
  try {
    assert.equal(
      await waitForSelectorInPage(
        services,
        "main",
        new Map(),
        "button",
        { timeout },
        async (ms) => {
          assert(ms <= timeout - now);
          discoveries.push(now);
          return now >= at ? new Map([["frame", "child"]]) : new Map();
        },
      ),
      true,
    );
    return discoveries;
  } finally {
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
}

test("a missed late child signal cannot shift the first refresh past 500 ms", async () => {
  assert.deepEqual(
    await lateFrameWait({ at: 420, timeout: 650, sendFrameChange: false }),
    [400, 500],
  );
});

test("an observed new child wakes discovery before the next polling deadline", async () => {
  assert.deepEqual(
    await lateFrameWait({ at: 420, timeout: 650, sendFrameChange: true }),
    [400, 420],
  );
});

test("long native selector waits still refresh children every 500 ms", async () => {
  assert.deepEqual(
    await lateFrameWait({ at: 1450, timeout: 1600, sendFrameChange: false }),
    [400, 500, 1000, 1500],
  );
});
