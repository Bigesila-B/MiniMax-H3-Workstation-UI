// No browser, network, models, GPU or fixture files.
import assert from "node:assert/strict";
import { hybridDurations, hybridLayout, checkHybridPlan, parseStoryboard, savedShots, replayConfig } from "../web/assets/hybrid-director.js";
import { mapSegmentFiles, applyLiveProgress } from "../web/assets/task-tools.js";

let cases=0;
for (let t=1; t<=120; t++) {
  for (let count=0; count<=12; count++) {
    const durations=hybridDurations(t,count);
    assert.ok(durations.length>=1 && durations.length<=12);
    assert.equal(durations.reduce((x,y)=>x+y,0),t);
    assert.ok(durations.every(x=>x>=1 && x<=12 && Number.isInteger(x)));
    for (const overlap of [22,39,56]) {
      for (const strategy of ["cut","continue","auto"]) {
        const config={directorHybrid:{totalSeconds:t,overlap,strategy},
          directorSegments:durations.map((duration,i)=>({duration,transition:strategy==="auto" ? (i%2 ? "continue":"cut") : strategy}))};
        const shots=hybridLayout(config);
        let start=0;
        for (const [i,s] of shots.entries()) {
          assert.equal(s.start,start);
          assert.equal(s.frames,durations[i]*24);
          assert.ok([0,22,39,56].includes(s.overlap));
          assert.ok(s.overlap<=overlap);
          assert.equal(s.overlap>0,s.transition==="continue");
          assert.ok(!s.overlap || s.overlap<shots[i-1].frames);
          assert.ok(s.padding>=0 && s.padding<=16);
          assert.equal(s.sampleFrames%17,5);
          assert.ok(s.sampleFrames<=362);
          assert.equal(s.frames+s.overlap+s.padding,s.sampleFrames);
          start+=s.frames;
        }
        assert.equal(start,24*t);
        checkHybridPlan(config,{frames:start,director:{shots,fps:24,frames:start,reused:0}});
        cases++;
      }
    }
  }
}
const rows=["start","cut","continue","continue","cut","continue"].map((transition,i)=>({
  prompt:"Scene "+(i+1),duration:8,transition,title:"镜头 "+(i+1),sourcePromptId:"old",imageNames:["scene.png","actor.png"]
}));
const directorHybrid={totalSeconds:48,strategy:"auto",context:"story",overlap:39,noMusic:true};
const config={directorHybrid,directorSegments:rows,prompt:"story",comfyUrl:"ignored"};
const data=JSON.stringify({format:"H3-Director-1",config});
const parsed=parseStoryboard(data);
assert.equal(parsed.board.shots[0].title,"镜头 1");
assert.equal(parsed.board.shots[0].sourcePromptId,undefined);
assert.equal(parsed.board.comfyUrl,undefined);
assert.throws(()=>parseStoryboard(data.replace("actor.png","../actor.png")));
assert.throws(()=>parseStoryboard(data.replace('"totalSeconds":48','"totalSeconds":49')));
const mapped=mapSegmentFiles(rows,{images:[{name:"actor.png"},{name:"scene.png"}],audios:[]},
  {directorImages:[{file:"dir/b.png"},{file:"dir/a.png"}],directorAudios:[]});
assert.deepEqual(mapped[0].imageNames,["a.png","b.png"]);
assert.throws(()=>mapSegmentFiles([{imageNames:["lost.png"]}],{images:[]},{directorImages:[]}),/素材缺失/);
assert.throws(()=>mapSegmentFiles([{imageNames:["actor.png"]}],{images:[{name:"actor.png"}]},{directorImages:[]}),/素材缺失/);
const changed=hybridLayout(config);
changed[2].overlap=0;
assert.throws(()=>checkHybridPlan(config,{frames:1152,director:{fps:24,frames:1152,shots:changed,reused:6}}));
const sources=cfg=>cfg.directorSegments.map(s=>s.sourcePromptId ?? null);
const parts=rows.map(()=>({sourcePromptId:"id"}));
const redo=replayConfig(config,parts,1,1111);
assert.deepEqual(sources(redo),["id",null,null,null,"id","id"]);
assert.equal(redo.directorSegments[1].seed,1111);
assert.equal(rows[1].sourcePromptId,"old");
parts[2]=null;
assert.deepEqual(sources(replayConfig(config,parts,-1,2222)),["id","id",null,null,"id","id"]);
const task={id:"test",hybridSource:{directorSegments:[{},{}]},steps:8};
const file={filename:"shot01_0123456789ABCDEF1234_00001_.mp4",subfolder:"video\\H3Director\\parts",type:"output"};
assert.deepEqual(savedShots(task,{outputs:{shot01_save:{images:[file]},shot02_save:{images:[{...file,type:"input"}]}}}),
  [{sourcePromptId:"test",file},null]);
applyLiveProgress(task,{promptId:"test",source:"websocket",status:"running",nodeType:"SamplerCustomAdvanced",node:"shot02_sample",value:3,max:8});
assert.match(task.message,/第 2 \/ 2 镜.*3 \/ 8/);
console.log("PASS: "+cases+" time layouts, stale planning, reference order, import guard, progress, redo and resume");
