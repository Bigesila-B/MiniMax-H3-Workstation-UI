// Temporary loopback workstation with real hardware counters and no ComfyUI or AI calls.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createFixture } = require("./browser-fixture.cjs");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { chromium } = require("playwright");
const fixture = createFixture({collectPerformance:true});
const artifacts = process.env.TEST_ARTIFACTS;
const errors = [];
let base, browser;

async function main() {
  const routes = path.join(fixture.dir, "server", "routes.ps1");
  const body = fs.readFileSync(routes, "utf8")
    .replace("if (Invoke-AiSettingsRoute $ctx $path $method)", `
      if ($path -eq '/test/slow') { Start-Sleep -Milliseconds 2300; Send-Json $ctx @{done=$true} }
      elseif ($path -eq '/test/streams') { Send-Json $ctx @{count=$script:PerfShared.streams.Count; errors=$script:PerfCollector.Streams.Error.Count} }
      elseif ($path -eq '/test/exit') { Send-Json $ctx @{}; $ctx.Response.Close(); $listener.Stop() }
      elseif (Invoke-AiSettingsRoute $ctx $path $method)`);
  assert(body.includes("/test/exit"));
  fs.writeFileSync(routes, body);
  base = await fixture.start({errors});
  const get = route => fetch(base+route,{signal:AbortSignal.timeout(6500)}).then(r=>r.json());
  const snapshot = () => get("/api/system-stats");
  const streams = () => get("/test/streams");
  const seen = [];
  const stop = new AbortController();
  const watch = async()=>{
    const res=await fetch(base+"/api/system-stats/stream",{signal:stop.signal});
    assert.match(res.headers.get("content-type") || "", /^text\/event-stream/);
    let text="";
    const decoder=new TextDecoder();
    for await(const chunk of res.body){
      text+=decoder.decode(chunk,{stream:true});
      while(text.includes("\n\n")){
        const end=text.indexOf("\n\n");
        const row=JSON.parse(text.slice(0,end).replace(/^data: /,""));
        assert(Array.isArray(row.gpus)&&row.memory&&row.cpu&&row.sampleTimeMs);
        if(!seen.length)console.log("Collector",row.collector.mode,"GPU count",row.gpus.length,"errors",row.errors);
        seen.push(row.sampleTimeMs);
        text=text.slice(end+2);
      }
    }
  };
  const reading=watch().catch(e=>{ if(!stop.signal.aborted) errors.push(String(e)); });
  try{
    for(let i=0;i<65 && seen.length<3 && !errors.length;i++)await wait(200);
    console.log("Subscriptions",await streams(),"samples",seen.length,errors);
    assert(seen.length>=3,"Hardware stream did not publish");
    assert((await snapshot()).sampleTimeMs);
    const start=seen.length;
    assert((await get("/test/slow")).done);
    console.log("Pushes during 2300 ms blocking request",seen.length-start);
    assert(seen.length-start>=2);
    browser=await chromium.launch({executablePath:process.env.TEST_CHROMIUM||undefined});
    const page=await browser.newPage({viewport:{width:1440,height:930}});
    page.on("pageerror",e=>errors.push(e.message));
    page.setDefaultTimeout(12000);
    let streamRequests=0;
    let fallbackRequests=0;
    let simulate=false;
    const cleanRequests=[];
    let finishClean;
    const pendingClean=new Promise(resolve=>{finishClean=resolve});
    await page.route("**/*",route=>{
      const u=new URL(route.request().url());
      if(u.origin!==base)return route.abort();
      if(!u.pathname.startsWith("/api/")) return route.continue();
      // Never unload a real ComfyUI model in this UI test.
      if(u.pathname==="/api/free"){
        cleanRequests.push([route.request().method(),u.searchParams.get("comfy"),u.searchParams.has("soft")]);
        if(cleanRequests.length===1) return pendingClean.then(()=>route.fulfill({json:{ok:true,message:"模拟清理成功"}}));
        return route.fulfill({status:500,json:{error:"模拟队列繁忙，未清理显存"}});
      }
      if(u.pathname==="/api/model-list"){
        const files={diffusion_models:["minimax_h3_fl2va_pruned_int8_convrot.safetensors"],text_encoders:["qwen3vl_32b_minimax_h3_int8_convrot.safetensors"],vae:["minimax_h3_video_vae_int8_convrot.safetensors","minimax_h3_audio_vae_fp32.safetensors"]};
        return route.fulfill({json:files[u.searchParams.get("type")]||[]});
      }
      if(u.pathname==="/api/system-stats/stream"){
        streamRequests++;
        return simulate?route.fulfill({status:503,body:"unavailable"}):route.continue();
      }
      if(u.pathname==="/api/system-stats"){
        fallbackRequests++;
        return route.fulfill({json:{cpu:{name:"CPU",loadPercent:0},memory:{usedGb:8,totalGb:16,usedPercent:50},
          gpus:[{name:"GPU A",index:0,utilizationPercent:97,memoryUsedMb:null,memoryTotalMb:24576},
            {name:"GPU B",index:1,utilizationPercent:33,memoryUsedMb:4096,memoryTotalMb:8192}],errors:[],
          collector:{mode:"stream",fresh:true},sampleTimeMs:Date.now()}});
      }
      return route.fulfill({json:{connected:true,devices:[{name:"Test GPU"}],models:[],items:[],templates:[],modes:[],packages:[]}});
    });
    await page.goto(base,{waitUntil:"domcontentloaded"});
    const panel=page.locator("#perfPanel");
    assert(await panel.evaluate(e=>e.open));
    await page.waitForFunction(()=>["live","slow"].includes(document.querySelector("#perfPanel").dataset.state));
    await page.waitForFunction(()=>document.querySelector(".perf-line")?.getAttribute("d")?.includes(" L"));
    assert.equal(streamRequests,1);
    assert.equal(fallbackRequests,0);
    assert((await streams()).count>=2);
    const clean=panel.locator("#freeVramButton");
    assert.equal(await page.locator("#freeVramButton").count(),1);
    assert.equal(await page.locator(".advanced-params #cleanVram").count(),1);
    assert(await clean.isVisible());
    await clean.click();
    await page.locator("#freeVramButton:disabled").waitFor();
    assert.equal(await clean.textContent(),"清理中…");
    await clean.evaluate(el=>el.click());
    finishClean();
    await page.getByText("模拟清理成功").waitFor();
    assert(await clean.isEnabled());
    assert.deepEqual(cleanRequests,[["POST","http://127.0.0.1:8188",false]]);
    await page.locator('[data-workspace="qwen"]').click();
    await page.locator('body[data-studio="qwen"]').waitFor();
    await clean.click();
    await page.getByText("模拟队列繁忙，未清理显存").waitFor();
    assert(await clean.isEnabled());
    assert.equal(await clean.textContent(),"清理显存");
    assert.equal(cleanRequests.length,2);
    assert(await panel.evaluate(el=>el.open));
    await page.locator('[data-workspace="h3"]').click();
    await page.locator('body[data-studio="h3"]').waitFor();
    assert.equal(await page.locator("#cleanVram").isChecked(),false);
    assert.equal(streamRequests,1);
    console.log("PASS manual VRAM cleanup in H3 and Qwen, busy queue, duplicate clicks, automatic switch and live stream");
    if(process.env.TEST_PERF_WINDOW==="1"){
      const from=seen.length;
      await page.waitForFunction(()=>document.querySelector("#perfRange").textContent.includes("30 秒"),null,{timeout:37500});
      await page.waitForTimeout(3300);
      const times=seen.slice(from);
      const intervals=times.slice(1).map((t,i)=>t-times[i]).filter(v=>v>50).sort((a,b)=>a-b);
      const median=intervals[Math.floor(intervals.length/2)];
      const plotted=await page.locator('[data-perf-key="memory"] .perf-line').evaluate(el=>el.getAttribute("d").split(" L").length);
      console.log("Rolling history",times.length,"updates, median",median,"ms, plotted",plotted);
      assert(median>0&&median<1500&&plotted>15&&plotted<=128&&plotted<times.length);
      assert.equal(fallbackRequests,0);
    }
    if(artifacts) {
      await page.waitForTimeout(3500);
      fs.mkdirSync(artifacts,{recursive:true});
      await page.screenshot({path:path.join(artifacts,"performance-desktop.png")});
      await panel.screenshot({path:path.join(artifacts,"performance-panel.png")});
    }
    await page.evaluate(()=>window.scrollTo(0,450));
    await page.waitForTimeout(250);
    const a=await panel.boundingBox();
    await page.evaluate(()=>window.scrollTo(0,1050));
    await page.waitForTimeout(200);
    const b=await panel.boundingBox();
    assert(a.x>720&&Math.abs(a.y-b.y)<2&&a.y<=18,JSON.stringify({a,b}));
    assert(await page.locator(".tasks-scroll").evaluate(el=>{el.scrollTop=300;return el.scrollTop>0}));
    assert(Math.abs((await panel.boundingBox()).y-b.y)<2);
    await panel.locator("summary").click();
    await page.waitForFunction(()=>document.querySelector("#perfPanel").dataset.state==="paused");
    assert(await clean.isHidden());
    const old=await page.locator("#perfStamp").textContent();
    await wait(1400);
    assert.equal(await page.locator("#perfStamp").textContent(),old);
    simulate=true;
    await panel.locator("summary").click();
    await page.waitForFunction(()=>document.querySelector("#perfPanel").dataset.state==="poll");
    assert.equal(await page.locator('[data-perf-key="vram:0"] b').textContent(),"—");
    assert.equal(await page.locator('[data-perf-key="vram:1"] b').textContent(),"50%");
    assert.equal(await page.locator('[data-perf-key="cpu"] b').textContent(),"0%");
    assert.equal(await page.locator('[data-perf-key="gpu:0"]').getAttribute("data-level"),"high");
    assert.equal(await page.locator('[data-perf-key="gpu:0"] small').textContent(),"峰值 97%");
    assert(!await page.locator('[data-perf-key="gpu:0"] .perf-line').evaluate(el=>el.getAttribute("d").includes(" L")));
    await page.evaluate(()=>{Object.defineProperty(document,"hidden",{value:true,configurable:true});
      document.dispatchEvent(new Event("visibilitychange"));});
    const before=fallbackRequests;
    await wait(1350);
    assert.equal(fallbackRequests,before);
    simulate=false;
    await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event("visibilitychange"));});
    await page.waitForFunction(()=>["live","slow"].includes(document.querySelector("#perfPanel").dataset.state));
    assert.equal(streamRequests,3);
    await page.waitForFunction(()=>document.querySelector('[data-perf-key="memory"] .perf-line').getAttribute("d").includes(" L"));
    if (artifacts) await page.waitForTimeout(3200);
    for(const width of [1920,1280,1060,1024,768,390,320]){
      await page.setViewportSize({width,height:800});
      await page.evaluate(()=>window.scrollTo(0,0));
      await page.waitForTimeout(120);
      const box=await panel.boundingBox();
      const pageWidth=await page.evaluate(()=>document.documentElement.scrollWidth);
      console.log("width",width,"panel",Math.round(box.x),Math.round(box.y),Math.round(box.width),Math.round(box.height),"doc",pageWidth);
      assert(box.x>=0&&box.x+box.width<=width+1&&box.y<185);
      assert(pageWidth<=width+1);
      const button=await clean.boundingBox();
      const stamp=await page.locator("#perfStamp").boundingBox();
      assert(button&&button.x>=stamp.x+stamp.width&&button.x+button.width<=box.x+box.width&&
        button.y+button.height<=box.y+box.height, "VRAM action overflow at "+width);
      if(width===320&&artifacts)await panel.screenshot({path:path.join(artifacts,"performance-phone-panel.png")});
      if(width===390&&artifacts)await page.screenshot({path:path.join(artifacts,"performance-mobile.png")});
    }
    await page.close();
    assert.deepEqual(errors,[]);
  } finally {
    stop.abort();
    await reading;
  }
  for(let i=0;i<12&&(await streams()).count>0;i++)await wait(400);
  assert.equal((await streams()).count,0);
  console.log("PASS: SSE, concurrent requests, snapshots, desktop, mobile, pause/reconnect and cleanup.");
}
main().catch(e=>{console.error(e,errors);process.exitCode=1;}).finally(async()=>{
  await browser?.close();
  await fixture.close();
});
