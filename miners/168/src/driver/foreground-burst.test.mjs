import test from "node:test";
import assert from "node:assert/strict";
import {
  browserCdp, disposeBrowserRuntime, ensureSession, forgetForeground,
} from "../../dist/src/browser-runtime.js";
import { noteCreatedTab, withPage } from "../../dist/src/native-gate.js";

async function exercise(operation) {
  const prior = globalThis.elo;
  const page = { spaceId: 100, targetId: "main" };
  const id = "primary-session";
  let reads = 0;
  const host = {
    taken: false,
    multiple: false,
    useTaskSpace() { return page.spaceId; },
    listTabs() {
      reads++;
      if (this.taken) return { error: "manual_takeover", error_code: "ELO_TASK_SPACE_USER_IN_CONTROL" };
      return { tabs: [{ targetId: "main", active: true },
        ...(this.multiple ? [{ targetId: "two", active: false }] : [])] };
    },
    sendCDPMessage(raw) {
      const request = JSON.parse(raw);
      const result = request.method === "Target.attachToTarget" ? { sessionId: id } : {};
      queueMicrotask(() => host.onCDPMessage(JSON.stringify({id:request.id, result})));
    },
  };
  globalThis.elo = host;
  const send = (method,params={}) => host.onCDPMessage(JSON.stringify({sessionId:id,method,params}));
  const navigate = () => send("Page.frameNavigated", {frame:{id:page.targetId}});
  const run = (allowSingleTab=true) => withPage(page,ctx=>ctx.sessionId,{allowSingleTab});
  try {
    await browserCdp("Target.setDiscoverTargets", { discover: true });
    assert.equal(await ensureSession(page.targetId),id);
    navigate();
    noteCreatedTab(page.spaceId,page.targetId,true);
    await operation({run,send,navigate,host,reads:()=>reads});
  } finally {
    disposeBrowserRuntime(host);
    if (prior === undefined) delete globalThis.elo;
    else globalThis.elo = prior;
  }
}
// One confirmation by the host covers 256 calls or a quarter of a second,
// whichever ends first, and never survives a target event.
test("a single attached foreground document is reused only for a bounded burst",() =>
  exercise(async ({run,reads})=>{
    for(let i=0;i<257;i++) await run();
    assert.equal(reads(),1);
    await run();
    assert.equal(reads(),2);
    await run(false);
    assert.equal(reads(),3);
  }));
test("the tab's own navigation keeps foreground reuse; a popup and a handoff end it",() =>
  exercise(async ({run,reads,host,navigate,send})=>{
    await run();
    navigate(); await run();
    assert.equal(reads(),1);
    send("Page.windowOpen"); host.multiple=true;
    await run(); await run();
    assert.equal(reads(),3);
    host.multiple=false; await run();
    forgetForeground();host.taken=true;
    await assert.rejects(run(),{error_code:"ELO_TASK_SPACE_USER_IN_CONTROL"});
    assert.equal(reads(),5);
  }));
test("gaps and a disabled discovery channel require a new observation",() =>
  exercise(async ({run,reads})=>{
    await run();
    await new Promise(resolve=>setTimeout(resolve,270));
    await run();
    assert.equal(reads(),2);
    await browserCdp("Target.setDiscoverTargets",{discover:false});
    await run(); await run();
    assert.equal(reads(),4);
  }));
test("ambiguous tab inventories cannot authorize a burst",() =>
  exercise(async ({run,reads,host})=>{
    host.multiple=true;
    await run();
    await run();
    await run();
    assert.equal(reads(),3);
  }));
