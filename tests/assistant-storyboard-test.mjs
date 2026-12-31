// No HTTP, GPU, credentials or browser. The browser suite also tests the real PowerShell graphs.
import assert from "node:assert/strict";
import { File as NodeFile } from "node:buffer";
import { validatePlan } from "../web/assets/assistant-plan.js";
import { bindStoryboard, completeStoryboard, needsStoryboardPlan, shotCount, storyboardPrompts, storyboardSession } from "../web/assets/assistant-storyboard.js";

globalThis.File ??= NodeFile;
const defaults={overlap:39,assembly:"auto",noMusic:true};
const story=validatePlan({mode:"director",storyboard:true,duration:120,prompt:"在雾中寻找航标。",strategy:"cut"});
const fixture=() => new File(["mock"],"frame.png",{type:"image/png"});
assert.equal(shotCount(story),12);
assert.ok(needsStoryboardPlan(story));
await assert.rejects(completeStoryboard(story,defaults,async()=>({shots:[]})),/分镜数量/);
const finished=await completeStoryboard(story,defaults,async req=>{
  assert.equal(req.segments.length,12);
  assert.ok(req.segments.every(s=>s.pictures===2 && s.duration===10));
  return {characterPrompt:"红衣船长",shots:req.segments.map((s,i)=>({
    title:"甲板 "+i,prompt:"航标 "+i,transition:"continue",imagePrompt:"近景 "+i,imageNames:["attempt.png"]
  }))};
});
assert.equal(finished.shots[0].transition,"start");
assert.ok(finished.shots.slice(1).every(row=>row.transition==="cut" && !row.imageNames));
assert.ok(!needsStoryboardPlan(finished));
const single=validatePlan({...story,duration:9,strategy:"auto",shots:[{duration:9,prompt:"雨声中船长转身。\noverall_soundscape: 雨声\nnon_diegetic_music: N/A"}]});
const short=await completeStoryboard(single,defaults,()=>assert.fail("unexpected LLM call"));
assert.doesNotMatch(storyboardPrompts(short,false)[1],/soundscape|non_diegetic/);
assert.match(storyboardPrompts(short,true)[0],/参考图/);
const prompts=storyboardPrompts(finished,false);
assert.equal(prompts.length,13);
assert.match(prompts[0],/红衣船长/);
assert.match(prompts[12],/近景 11/);
assert.throws(()=>bindStoryboard(finished.shots,Array(13).fill(fixture())),/不完整/);
assert.throws(()=>bindStoryboard(finished.shots,[fixture()]),/不完整/);

const ui={status(){},preview(){},sending(){}};
const accept=()=>({image:true});
function setup(overrides={}) {
  const seen=[],results=[],renders=[];
  const session=storyboardSession({
    inputs:[],prompts,guard(){},validate(){},tasks:()=>seen,result:accept,read:async()=>fixture(),
    wait:async()=>assert.fail("unexpected wait"),
    async render(i,text,files,check,guard,report,submit) {
      assert.equal(text,prompts[i]);
      assert.equal(check,false);
      guard(); submit();
      renders.push({i,files});
      const task={status:"success",id:"mock-"+seen.length};
      seen.push(task);
      return {task};
    },
    async finish(images,guard,submit) {
      guard(); submit();
      results.push(bindStoryboard(finished.shots,images));
      return {task:{id:"film"}};
    },
    ...overrides
  });
  return {session,results,renders,seen};
}
const complete=setup();
assert.equal((await complete.session.run(ui)).task.id,"film");
assert.equal(complete.renders.length,13);
assert.equal(complete.results.length,1);
assert.equal(complete.renders[0].files.length,0);
for (const [i,row] of complete.results[0].entries()){
  assert.deepEqual(row.imageNames,["frame.png","frame ("+(i+2)+").png"]);
  assert.strictEqual(complete.renders[i+1].files[0],complete.renders[1].files[0]);
  assert.match(row.prompt,/<Picture 1>.*<Picture 2>/);
  assert.ok(row.prompt.includes("航标 "+i));
}
await assert.rejects(complete.session.run(ui),/已提交/);

for (const problem of [
  {result:()=>null}, {result:()=>({image:false})}, {tasks:()=>[]},
  {read:async()=>{throw new Error("read error");}}, {validate(){throw new Error("bad dimensions");}},
  {guard(){throw new Error("changed profile");}}
]) {
  const interrupted=setup(problem);
  await assert.rejects(interrupted.session.run(ui));
  assert.equal(interrupted.results.length,0);
  assert.ok(interrupted.renders.length<=1);
}
let changed=false;
const stale=setup({guard:()=>{if(changed) throw new Error("changed");},async read(){changed=true;return fixture();}});
await assert.rejects(stale.session.run(ui),/changed/);
assert.equal(stale.results.length,0);
assert.equal(stale.renders.length,1);

const ambiguous=setup({async render(i,p,files,check,guard,report,submit){
  submit(); throw new Error("unknown submission outcome");
}});
await assert.rejects(ambiguous.session.run(ui),/unknown submission/);
assert.ok(ambiguous.session.uncertain());
await assert.rejects(ambiguous.session.run(ui),/已提交/);
const interruptedFilm=setup({async finish(images,guard,submit){guard();submit();throw new Error("link lost");}});
await assert.rejects(interruptedFilm.session.run(ui),/link lost/);
assert.ok(interruptedFilm.session.uncertain());
await assert.rejects(interruptedFilm.session.run(ui),/已提交/);
console.log("PASS storyboard planning, 120s / 13 distinct files, fixed transitions, failed media, stale input and uncertain submissions");
