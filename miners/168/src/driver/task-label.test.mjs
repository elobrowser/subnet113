import {test} from "node:test";
import assert from "node:assert/strict";
import {forgetTaskLabel,showTaskLabel} from "../../dist/src/driver/task-label.js";
test("only acknowledged automatic hints may coalesce in the same space",async()=>{
  let sends=0;
  const host={};
  const once=(auto=true)=>showTaskLabel(host,"State",auto,async()=>{++sends;forgetTaskLabel(host)});
  await once();await once();assert.equal(sends,1);
  await once(false);assert.equal(sends,2);
  await once();assert.equal(sends,3);
  forgetTaskLabel(host);
  await once();assert.equal(sends,4);
  await showTaskLabel({},"State",true,async()=>{++sends});
  assert.equal(sends,5);
});
test("failed, superseded and late hints cannot suppress updates",async()=>{
  const host={},d=Promise.withResolvers();let sent=0;
  const late=showTaskLabel(host,"Text",true,()=>d.promise);
  forgetTaskLabel(host);
  d.resolve();await late;
  await assert.rejects(showTaskLabel(host,"Text",true,async()=>{throw Error("unavailable")}),/unavailable/);
  await showTaskLabel(host,"Text",true,async()=>{sent++});
  assert.equal(sent,1);
});
