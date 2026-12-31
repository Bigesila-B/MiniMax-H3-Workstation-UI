// Disposable workstation + in-process HTTP doubles. No real Manager, registry, model repository or GPU.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright");
const { createFixture } = require("./browser-fixture.cjs");
const fixture = createFixture();
const manifestPath = path.join(fixture.dir,"server","comfy","dependencies.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath,"utf8"));
const pkg = id => manifest.packages.find(p => p.id === id);
const kj = "ComfyUI-KJNodes", prompt = "ComfyUI-Fantastic-MiniMaxH3-PromptBuilder";
const te = "TE-Speed-MiniMaxH3", easy = "ComfyUI-Easy-Use", vhs = "VideoHelperSuite";
const editor = "comfyui-h3-editor", memory="h3-director-memory";
const model = manifest.models.find(m => m.id === "h3-fl");
model.size=3;
model.sha256="ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
fs.writeFileSync(manifestPath,JSON.stringify(manifest));
let browser, base, comfy, page;
const errors = [], writes = [];
let running = false, managerBusy = false, failedImport = "", rejectGit = false, offline = false;
let install, pending=0, registryStatus="NodeVersionStatusActive", manager=true, rejectedReboot=false;
let deferred = null, pauseAfterInstall=false, keepOldVersion=false;
const absent = new Set([kj,prompt,te,easy,editor]), absentModels=new Set([model.id]);
const installed={ [easy]:{cnr_id:pkg(easy).registry,enabled:false,ver:pkg(easy).version} };
let imported=structuredClone(installed);
let managerTask=null;
const schemas=()=>{
  const result=Object.fromEntries(manifest.packages.filter(p => !absent.has(p.id)).flatMap(p => p.nodes.map(name=>[name,{}])));
  result.LoraLoaderModelOnly={}; result.LoraLoader={};
  result["Lora Loader (LoraManager)"]={input:{required:{loras:["STACK"]}},output:["MODEL","CLIP"]};
  if (result.TESpeedMiniMaxH3) result.TESpeedMiniMaxH3={input:{required:{model:["MODEL"]}},output:["MODEL"]};
  if (result.MiniMaxH3SafeAVSaveT8Advanced) result.MiniMaxH3SafeAVSaveT8Advanced={input:{required:{output_mode:["COMBO"],preserve_audio_length:["BOOLEAN"]}}};
  return result;
};
const fake = http.createServer(async(req,res) => {
  const route=decodeURIComponent(req.url);
  function reply(data,code=200) {
    res.writeHead(code,{"Content-Type":"application/json"});
    res.end(typeof data==="string"?data:JSON.stringify(data));
  }
  if(offline) return reply({},503);
  if(req.method==="GET") {
    if(route==="/system_stats") return reply({system:{comfyui_version:"0.45.2",python_version:"3.11.9",pytorch_version:"2.9.1+cu130"},devices:[{name:"测试 GPU"}]});
    if(route==="/object_info") return reply(schemas());
    if(route.startsWith("/object_info/")) {
      const k=route.slice("/object_info/".length);
      return reply({[k]:schemas()[k]});
    }
    if(route.startsWith("/models/")) {
      if(fs.existsSync(path.join(fixture.dir,"standin","models",model.path))) absentModels.delete(model.id);
      return reply(manifest.models.filter(m=>!absentModels.has(m.id)&&m.path.startsWith(route.slice(8)+"/")).map(m=>m.path.split("/")[1]));
    }
    if(route==="/manager/version") return reply("V3.42",manager?200:404);
    if(route==="/customnode/installed") return reply(installed);
    if(route==="/customnode/installed?mode=imported") return reply(imported);
    if(route==="/queue") return reply({queue_running:running?[[1,"simulation"]]:[],queue_pending:[]});
    if(route==="/manager/queue/status") return reply({total_count:pending + Number(managerBusy),done_count:0,in_progress_count:Number(managerBusy),is_processing:managerBusy});
    if(route.startsWith("/registry/")) {
      const [, , id, , version]=route.split("/");
      const p=manifest.packages.find(p=>p.registry===id);
      if(!p) return reply({},404);
      return reply(version?{node_id:id,version,status:registryStatus,dependencies:[],deprecated:false}:{id,repository:"https://github.com/"+p.repo});
    }
    return reply({},404);
  }
  const chunks=[];
  for await (const part of req) chunks.push(part);
  const data=JSON.parse(Buffer.concat(chunks).toString() || "{}");
  writes.push({route,data});
  if(running || !req.headers["content-type"]?.startsWith("application/json")) errors.push("Unsafe operation "+route);
  if(route==="/manager/queue/install" || route==="/manager/queue/fix") {
    const p=manifest.packages.find(p=>p.registry===data.id);
    if (!p || data.version!==p.version || data.selected_version!==data.version || pending || !data.ui_id) errors.push("Wrong version or busy queue");
    if(data.skip_post_install) { installed[p.id].enabled=true; return reply({}); }
    pending=1;
    install=p;
    return reply({});
  }
  if(route==="/manager/queue/start") {
    if(!install || pending!==1) { errors.push("Wrong queue"); return reply({},400); }
    pending=0; managerBusy=true;
    managerTask=setTimeout(()=>{
      const record={cnr_id:install.registry,enabled:true,ver:install.version};
      if (installed[install.id] && installed[install.id].ver !== install.version) deferred={id:install.id, record};
      else installed[install.id]=record;
      if(pauseAfterInstall) running=true;
      install=null; managerBusy=false;
    },135);
    return reply({});
  }
  if(route==="/customnode/install/git_url") {
    if(data.url!=="https://github.com/"+pkg(te).repo) errors.push("unexpected git source");
    if(rejectGit) return reply("allow_git_url_install",403);
    installed[te]={aux_id:pkg(te).repo,enabled:true,ver:"abcdef0"};
    return reply({});
  }
  if(route==="/manager/reboot") {
    if(rejectedReboot) return reply({},403);
    if(deferred && !keepOldVersion) installed[deferred.id]=deferred.record;
    deferred=null;
    imported=structuredClone(installed);
    for (const [id,info] of Object.entries(installed)) if(info.enabled && id!==failedImport) absent.delete(id);
    return reply({});
  }
  errors.push("unexpected write "+route);
  return reply({},400);
});
let assertions = 0;
const ok = (value,why) => {assert.ok(value,why); assertions++;};
const api=(suffix="")=>base+"/api/dependencies"+suffix+"?comfy="+encodeURIComponent(comfy);
async function scan() {
  const r=await fetch(api()+"&fresh=1");
  const d=await r.json();
  ok(r.ok&&d.connected,"scan available "+JSON.stringify(d.error));
  return d;
}
async function post(suffix,body,headers={},dest=api(suffix)) {
  const r=await fetch(dest,{method:"POST",headers:{"Content-Type":"application/json","X-H3-Dependencies":"1",Origin:base,...headers},body:JSON.stringify(body)});
  return {code:r.status,...await r.json()};
}
const apply=(token,ids,restart=false)=>post("/apply",{token,ids,restart});
async function status() { return (await fetch(api("/job"))).json(); }
async function waitFor(test,message,ms=18000) {
  const end=Date.now()+ms;
  while(Date.now()<end) {
    const job=await status();
    if(test(job)) return job;
    await delay(150);
  }
  throw new Error(message+" "+JSON.stringify(await status()));
}
const finished=()=>waitFor(job=>job.jobId&&!job.running,"job did not finish");
async function shot(name,locator="#dependencyDialog") {
  if(process.env.TEST_ARTIFACTS) await page.locator(locator).screenshot({path:path.join(process.env.TEST_ARTIFACTS,"dep-"+name+".png")});
}
async function test(){
  fake.listen(0,"127.0.0.1");
  await once(fake,"listening");
  comfy="http://127.0.0.1:"+fake.address().port;
  for(const folder of ["models/diffusion_models","custom_nodes","Lib/site-packages/xformers-0.0.33.post2.dist-info"]) fs.mkdirSync(path.join(fixture.dir,"standin",folder),{recursive:true});
  fs.writeFileSync(path.join(fixture.dir,"standin","Lib/site-packages/xformers-0.0.33.post2.dist-info/METADATA"),"Requires-Dist: torch==2.9.1");
  // Only the temporary copy sees these doubles. An unexpected target must fail before any HTTP request.
  const testOverrides = [
    "",
    "$script:MockUrl = '"+comfy+"'",
    "function Get-DependencyRuntime([string]$ComfyUrl) {",
    "  if ($ComfyUrl -cne $script:MockUrl) {throw 'Wrong address'}",
    "  return @{directory=(Join-Path $root 'standin');instance='fake';site=(Join-Path $root 'standin\\Lib\\site-packages');layout='模拟环境';gitAllowed=$true}",
    "}",
    "$script:FixtureRequest = (Get-Command Invoke-Comfy).ScriptBlock",
    "function Invoke-Comfy($Method,$Url,$Body,$ContentType,$Headers) {",
    "  $Url=$Url.Replace('https://api.comfy.org/nodes/', ($script:MockUrl+'/registry/'))",
    "  if (!$Url.StartsWith($script:MockUrl+'/')) { throw 'External requests forbidden' }",
    "  & $script:FixtureRequest $Method $Url $Body $ContentType $Headers",
    "}",
    "function Open-DependencyModelStream($Client,$Model) {return @{stream=[IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes('abc'))}}",
    ""
  ].join("\n");
  fs.appendFileSync(path.join(fixture.dir,"server","load.ps1"),testOverrides);
  base=await fixture.start({errors});
  const initial=await scan();
  ok(initial.packages.length===12 && initial.models.length===10 && initial.modes.length===8,"first connection");
  ok(initial.packages.find(p=>p.id===easy).action==="enable","disabled recognized");
  ok(initial.models.filter(p=>p.action).length===1,"model download opt-in");
  ok(initial.writable && initial.token && !writes.length,"detect does not install");
  const args={token:initial.token,ids:[kj],restart:false};
  ok((await post("/apply",args,{Origin:base+"9"})).code===403,"foreign origin");
  ok((await post("/apply",args,{"X-H3-Dependencies":"0"})).code===403,"required header");
  ok((await post("/apply",args,{"Content-Type":"text/plain"})).code===415,"JSON required");
  ok((await post("/apply",{...args,repo:"invalid"})).code===400,"no arbitrary source");
  ok((await apply(initial.token,[editor])).code===400,"restricted node manual");
  ok((await apply(initial.token,[model.id,kj])).code===400,"model never in batch");
  ok((await post("/apply",args,{},base+"/api/install-package")).code===410,"legacy route closed");
  ok((await post("/apply",args,{},base+"/api/dependencies/apply?comfy=http://192.168.1.2:8188")).code===403,"no LAN write");
  manager=false;
  ok(!(await scan()).packages.some(p=>p.action),"no Manager");
  manager=true;
  offline=true;
  const down=await (await fetch(api())).json();
  ok(down.connected===false&&!down.packages,"offline distinct from missing");
  offline=false;
  running=true;
  const queued=await apply(initial.token,[kj]);
  ok(queued.code===202,"start async job "+JSON.stringify(queued));
  await waitFor(j=>j.stage==="waiting","did not wait for queue");
  ok((await apply(initial.token,[kj])).code===409,"no concurrent run");
  ok((await post("/cancel",{jobId:"wrong"})).code===409,"cannot cancel different job");
  ok((await post("/cancel",{jobId:queued.jobId})).ok,"cancel request");
  ok((await finished()).stage==="cancelled"&&!writes.length,"cancel preserves queue");
  running=false;
  ok((await apply(initial.token,[kj])).code===409,"no token replay");
  pending=1;
  await apply((await scan()).token,[kj]);
  ok((await finished()).stage==="failed"&&!writes.length,"other queued Manager work is untouched");
  pending=0;
  registryStatus="NodeVersionStatusFlagged";
  await apply((await scan()).token,[kj]);
  let job=await finished();
  ok(job.stage==="partial"&&job.items[0].detail.includes("注册表")&&!writes.length,"reject risky release "+JSON.stringify(job));
  registryStatus="NodeVersionStatusActive";
  console.log("PASS HTTP authorization, read-only scan, offline, cancellation, queue isolation, registry pinning");

  browser=await chromium.launch({executablePath:process.env.TEST_CHROMIUM || undefined,args:["--disable-gpu"]});
  page=await browser.newPage({viewport:{width:1440,height:950}});
  page.setDefaultTimeout(11500);
  page.on("pageerror",e=>errors.push(e.message));
  await page.addInitScript(url => localStorage.setItem("minimax-h3-workstation-settings-v2",JSON.stringify({comfyUrl:url,mode:"ref2va"})),comfy);
  await page.route("**/*",route=>{
    const u=new URL(route.request().url());
    if(u.origin!==base) return route.abort();
    if(!u.pathname.startsWith("/api/") || u.pathname.startsWith("/api/dependencies")) return route.continue();
    if(u.pathname==="/api/system-stats/stream") return route.fulfill({contentType:"text/event-stream",body:"event: status\ndata: {}\n\n"});
    if(u.pathname.startsWith("/api/lora-library")) return route.fulfill({json:{items:[]}});
    if(u.searchParams.get("comfy")===comfy && route.request().method()==="GET") return route.continue();
    return route.fulfill({json:{configured:false,items:[],models:[],templates:[]}});
  });
  await page.goto(base);
  const button=(text)=>page.getByRole("button",{name:text,exact:true});
  const dialog=page.locator("#dependencyDialog");
  const open=async()=>{ await page.click("#dependenciesButton"); await dialog.waitFor(); };
  const result=async()=>{await page.waitForFunction(()=>document.querySelector(".dep-step h3")?.textContent==="处理结果");};
  const list=async()=>{await button("查看检测结果").click(); await page.locator("#depOverview").waitFor();};
  const recheck=async()=>{
    const loaded=page.waitForResponse(r=>r.url().includes("/api/dependencies?fresh=1"));
    await page.click("#depRefresh"); await loaded; await page.locator("#depOverview").waitFor();
  };
  const row = id=>page.locator('[data-dep-id="'+id+'"]');
  await page.locator("#depBadge").waitFor();
  ok(await page.locator("#depBadge").innerText()==="4","automatic detection before opening");
  await open();
  ok((await page.locator("#depHeadline").innerText()).includes("4 项"),"count mandatory dependencies, no duplicate modes");
  await shot("missing");
  await page.check("#depIssues");
  ok(await page.locator(".dep-row").count()===5,"only affected packages");
  await page.selectOption("#depScope","t2v");
  ok(await button("仅安装必需依赖").isDisabled() && !(await button("一键补齐全部依赖").isDisabled()),"scope excludes unrelated nodes");
  await page.uncheck("#depIssues");
  await page.selectOption("#depScope","seamless");
  await row(kj).locator(".dep-row-main").click();
  ok((await row(kj).innerText()).includes("ImageResizeKJv2"),"expand and inspect classes");
  for(const width of [320,390,611,768,1024,1051,1151,1280,1440]) {
    await page.setViewportSize({width,height:width<600?844:790});
    const fits=await page.evaluate(()=>{
      const sections=[".topbar","#dependencyDialog","#depContent","#depFooter"];
      const boxes=[...document.querySelectorAll(".topbar-actions > *, .studio-switch")].map(node=>node.getBoundingClientRect());
      return sections.every(s=>{const n=document.querySelector(s);return n.scrollWidth<=n.clientWidth+1;}) &&
        boxes.every((a,i)=>boxes.slice(i+1).every(b=>a.right<=b.left||b.right<=a.left||a.bottom<=b.top||b.bottom<=a.top)) &&
        document.querySelector("#depFooter").getBoundingClientRect().bottom<=innerHeight;
    });
    ok(fits,"header and dialog fit "+width);
    if(width===390) await shot("mobile");
  }
  await page.setViewportSize({width:1440,height:950});
  await button("仅安装必需依赖").click();
  ok(await page.locator(".dep-confirm-item").count()===2 && !writes.length,"confirmation contains only actionable mandatory packages");
  ok((await page.locator(".dep-skips").innerText()).includes("H3 编辑遮罩") && (await page.locator(".dep-skips").innerText()).includes("模型文件"),"manual items and model exclusions explained");
  ok(!(await dialog.innerText()).includes("TE-Speed"),"scope excludes optional git package");
  await page.keyboard.press("Escape");
  ok(await dialog.isVisible() && !writes.length,"cancel before dispatch");
  await button("一键补齐全部依赖").click();
  await page.keyboard.press("Escape");
  ok(await dialog.isVisible() && await dialog.getAttribute("data-step")==="list" && !writes.length,
     "repeated keyboard cancellation stays on the dependency list");
  await button("仅安装必需依赖").click();
  await page.check("#depRestart");
  await shot("confirm");
  running=true;
  await button("确认执行").click();
  await waitFor(j=>j.stage==="waiting","queue was not respected");
  await button("后台运行").click();
  ok(!(await dialog.isVisible())&&!writes.length,"close during wait keeps job");
  await open();
  await page.locator("#depStop").waitFor();
  running=false;
  await result();
  job=await finished();
  ok(job.stage==="done"&&job.items.length===2&&job.items.every(i=>i.state==="done"),"registry packages installed and rechecked "+JSON.stringify(job));
  ok(writes.map(w=>w.route).join(",")==="/manager/queue/install,/manager/queue/start,/manager/queue/install,/manager/queue/start,/manager/reboot","one restart after both");
  ok(writes.every(w=>w.route!=="/manager/queue/install" || [pkg(kj).registry,pkg(prompt).registry].includes(w.data.id)),"only approved CNR IDs");
  await shot("checked");
  await list();
  ok(!(await row(kj).locator(".dep-action").count()),"no duplicate install after restart");
  await page.selectOption("#depScope","all");
  await button("一键补齐全部依赖").click();
  ok(await page.locator(".dep-confirm-item").count()===2 && (await dialog.innerText()).includes("作者仓库"),"git with explicit origin plus disabled entry");
  await page.check("#depRestart");
  await button("确认执行").click();
  await result();
  job=await finished();
  ok(job.stage==="done"&&writes.some(w=>w.data.skip_post_install)&&writes.some(w=>w.data.url===("https://github.com/"+pkg(te).repo)),"enable and Git installation");
  await list();
  await button("查看待核对的模型").click();
  ok(await page.locator(".dep-row").count()===1 && await row(model.id).isVisible(),"jump to just the missing models");
  await row(model.id).locator(".dep-action").click();
  ok(await page.locator(".dep-confirm-item").count()===1 && (await dialog.innerText()).includes(model.sha256) && !(await page.locator("#depRestart").count()),"single model details");
  await page.locator("#depFooter .primary").click();
  await result();
  job=await finished();
  ok(job.stage==="done" && job.items[0].bytes===3 && fs.readFileSync(path.join(fixture.dir,"standin","models",model.path),"utf8")==="abc","tiny fixture weight verification "+JSON.stringify(job));
  await list();
  await page.uncheck("#depIssues");
  ok(!(await row(model.id).locator(".dep-action").count()),"new model visible after verification");
  await page.click('[data-dep-tab="environment"]');
  ok((await dialog.innerText()).includes("2.9.1+cu130") && (await dialog.innerText()).includes("0.0.33.post2"),"environment metadata");
  await shot("environment");
  await page.click("#depClose");
  await page.click('[data-workspace="qwen"]');
  await page.locator(".qwen-only [data-dep-current]").click();
  ok((await page.inputValue("#depScope")).startsWith("qwen-"),"Qwen side panel");
  await page.click("#depClose");
  await page.click('[data-workspace="h3"]');
  await page.locator(".h3-only [data-dep-current]").click();
  ok((await page.inputValue("#depScope"))==="ref2va","H3 side panel");
  await recheck();
  await page.click("#depClose");
  console.log("PASS browser modes, narrow layouts, batch confirmation, background jobs, opt-in model, activation, automatic restart and recheck");

  delete installed[te];delete imported[te];absent.add(te);rejectGit=true;
  const before=writes.length;
  await apply((await scan()).token,[te],true);
  job=await finished();
  ok(job.stage==="partial"&&job.items[0].detail.includes("Git")&&writes.length===before+1,"Manager 403 no restart");
  rejectGit=false;
  absent.add(vhs);failedImport=vhs;
  await apply((await scan()).token,[vhs],true);
  job=await finished();
  ok(job.stage==="partial"&&job.items[0].state==="failed","HTTP success without the actual node fails verification");
  failedImport="";
  // Manager can reserve a version switch until startup, and a new job can arrive before reboot.
  installed[kj].ver="1.3.4";
  imported=structuredClone(installed);
  absent.add(kj);
  pauseAfterInstall=true;
  const beforeReboot=writes.filter(w=>w.route==="/manager/reboot").length;
  const deferredJob=await apply((await scan()).token,[kj],true);
  await waitFor(j=>j.jobId===deferredJob.jobId&&j.stage==="waiting"&&j.items[0].deferred,"deferred version waiting on the GPU");
  ok(writes.filter(w=>w.route==="/manager/reboot").length===beforeReboot && installed[kj].ver==="1.3.4","recheck queue before reboot");
  pauseAfterInstall=false;
  running=false;
  job=await finished();
  ok(job.stage==="done" && installed[kj].ver===pkg(kj).version,"deferred update verified");
  installed[kj].ver="1.3.4";
  imported=structuredClone(installed);
  absent.add(kj);
  keepOldVersion=true;
  await apply((await scan()).token,[kj],true);
  job=await finished();
  ok(job.stage==="partial" && job.items[0].detail.includes("目标版本"),"old version despite registered nodes is not success");
  keepOldVersion=false;
  absent.add(kj);
  installed[kj].ver=pkg(kj).version; imported=structuredClone(installed);
  const directory=path.join(fixture.dir,"standin","custom_nodes",kj);
  fs.mkdirSync(directory);
  fs.mkdirSync(path.join(fixture.dir,"standin","Lib","site-packages","color_matcher-1.2.0.dist-info"));
  fs.writeFileSync(path.join(directory,"requirements.txt"),"color-matcher>=1.3.0");
  const repair=await scan();
  ok(repair.packages.find(p=>p.id===kj).action==="repair","detected Python dependency issue");
  const repairJob=await apply(repair.token,[kj],true);
  ok(repairJob.code===202,"repair accepted");
  job=await finished();
  ok(job.stage==="partial" && job.items[0].detail.includes("Python"),"unresolved dependency after repair");
  ok(writes.some(w=>w.route==="/manager/queue/fix"&&w.data.id===pkg(kj).registry),"Manager handles Python repair");
  rejectedReboot=true;
  await apply((await scan()).token,[te],true);
  job=await finished();
  ok(job.needsRestart&&job.stage==="failed"&&job.message.includes("重启"),"restart refusal preserved");
  rejectedReboot=false;
  absent.add(memory);
  const count=writes.length;
  await apply((await scan()).token,[memory]);
  job=await finished();
  ok(job.stage==="pending"&&job.needsRestart&&writes.length===count,"manual restart works without reboot POST");
  ok(fs.existsSync(path.join(fixture.dir,"standin","custom_nodes","h3_director_memory.py")),"local bundled node copied only to fixture");
  ok(!writes.some(w=>w.route==="/prompt"),"zero generation requests");
  console.log("PASS permission refusal, unchanged node definitions, manual restart, safe local copy");
  ok(!errors.length, JSON.stringify(errors));
  console.log("PASS "+assertions+" dependency integration checks with isolated fake services");
}
test().catch(async e=>{
  console.error(e);
  console.error("Fake job", await status().catch(()=>null), "HTTP requests", writes.map(w=>w.route), errors.slice(-2));
  if(page) await shot("diagnostic-error","body").catch(()=>{});
  process.exitCode=1;
}).finally(async()=>{
  clearTimeout(managerTask);
  if (browser) await browser.close();
  await fixture.close();
  fake.closeAllConnections();
  fake.close();
});
