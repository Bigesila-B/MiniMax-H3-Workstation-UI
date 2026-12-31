// Exercise real Chromium IndexedDB with fake assistant replies. All other API requests are blocked.
const {chromium}=require("playwright");
const assert=require("node:assert/strict");
const {createFixture}=require("./browser-fixture.cjs");
const fixture=createFixture();
let browser,base;
const errors=[],requests=[],jobs=[];
async function app(ctx,deny=false) {
  const page=await ctx.newPage();
  let connection="one",effort="auto";
  const view={modelId:"shared-name",name:"测试",ready:true,supportsImages:true};
  page.on("pageerror",error=>errors.push(error.message));
  page.on("dialog",dialog=>dialog.accept());
  if (deny) await page.addInitScript(()=>{Object.defineProperty(window,"indexedDB",{get(){throw new Error("blocked");}});});
  await page.route("**/*",route=>{
    const req=route.request(), u=new URL(req.url());
    if (u.origin!==base) return route.abort();
    if (!u.pathname.startsWith("/api/")) return route.continue();
    if (u.pathname==="/api/ai-config") return route.fulfill({json:{models:[{id:view.modelId}],templates:[],
      assistant:{...view,connectionId:connection,reasoningEffort:effort}}});
    if (u.pathname==="/api/assistant/chat"){
      const body=req.postDataJSON();
      requests.push(body);
      return route.fulfill({json:{reply:"记住 "+body.question.slice(0,40),plan:null,reasoningTokens:body.question.endsWith("11轮")?1500:undefined}});
    }
    if (/\/api\/(?:generate|preflight|upload)/.test(u.pathname)) jobs.push(u.pathname);
    return route.fulfill({json:{configured:false,models:[],templates:[],items:[]}});
  });
  page.setDefaultTimeout(6000);
  const $=id=>page.locator("#"+id);
  async function ready() {
    await page.waitForSelector('#assistantProvider[data-ready="true"]',{state:"attached"});
    await $("assistantToggle").click();
    await $("assistantInput").waitFor();
  }
  async function refresh(id=connection,level=effort) {
    connection=id;effort=level;
    await page.reload();
    await ready();
  }
  const idle=()=>page.waitForSelector('#studioAssistant[data-busy=false]');
  async function send(text,blocked=false) {
    const count=requests.length;
    await $("assistantInput").fill(text);
    await $("assistantInput").press("Enter");
    await idle();
    assert.equal(requests.length,count+Number(!blocked));
    return requests.at(-1);
  }
  const log=$("assistantLog");
  const turns=log.locator(".assistant-turn");
  await page.goto(base);
  await ready();
  return {page,$,send,refresh,log,turns,idle};
}
async function main(){
  base=await fixture.start();
  browser=await chromium.launch({args:["--disable-gpu"]});
  const ctx=await browser.newContext({viewport:{width:1280,height:840}});
  const a=await app(ctx);
  for(let n=1;n<=11;n++) await a.send("独立消息第"+n+"轮");
  await a.refresh("one","high");
  assert.equal(await a.turns.count(),11);
  assert.equal(await a.log.locator(".assistant-usage").count(),1);
  assert.match(await a.log.locator(".assistant-usage").innerText(),/1,500 Token/);
  assert.match(await a.$("assistantProvider").innerText(),/思考高/);
  const follow=await a.send("前面说了什么");
  assert.equal(follow.history.length,16);
  assert.doesNotMatch(JSON.stringify(follow.history),/reasoningTokens|1,500/);
  assert.equal(follow.history[0].content,"独立消息第4轮");
  assert.equal(JSON.parse(follow.history.at(-1).content).reply,"记住 独立消息第11轮");
  await a.refresh("two");
  assert.equal(await a.turns.count(),0);
  assert.deepEqual((await a.send("新接口")).history,[]);
  await a.refresh("one");
  assert.equal(await a.turns.count(),12);
  assert.doesNotMatch(await a.log.innerText(),/新接口/);
  console.log("PASS 12-turn history, last 8 rounds on wire, endpoint separation, and same conversation after effort change");

  const b=await app(ctx);
  assert.equal(await b.turns.count(),12);
  await a.send("原始窗口继续聊");
  await b.send("旧窗口的编辑",true);
  assert.match(await b.$("assistantStorageStatus").innerText(),/另一页面/);
  await b.refresh();
  assert.match(await b.log.innerText(),/原始窗口继续聊/);
  assert.doesNotMatch(await b.log.innerText(),/旧窗口的编辑/);
  await a.$("assistantHistoryButton").click();
  await a.$("assistantHistoryList").locator(".assistant-delete").click();
  await a.idle();
  assert.equal(await a.turns.count(),0);
  await b.send("在已删除记录上继续输入",true);
  assert.match(await b.$("assistantStorageStatus").innerText(),/另一页面/);
  await b.refresh();
  assert.equal(await b.turns.count(),0);
  await a.refresh("two");
  assert.equal(await a.turns.count(),1);
  await a.turns.first().locator(".assistant-recall").click();
  await a.$("assistantHistoryButton").click();
  await a.$("assistantHistoryList").locator(".assistant-history-empty").waitFor();
  await a.refresh();
  assert.equal(await a.turns.count(),0);
  console.log("PASS two-tab edits and deletion do not overwrite or resurrect another conversation, full recall persists");

  await a.send("要保留的记录");
  await a.send("紧接着刷新时撤回这一条");
  // Simulate closing the tab after the synchronous marker and before the database commit.
  await a.page.evaluate(async()=>{
    const db=await new Promise(resolve=>{
      const open=indexedDB.open("h3-assistant-chats-v1");
      open.onsuccess=()=>resolve(open.result);
    });
    const [doc]=await new Promise(resolve=>{
      const get=db.transaction("threads").objectStore("threads").index("connection").getAll("two");
      get.onsuccess=()=>resolve(get.result);
    });
    db.close();
    localStorage.setItem("h3-assistant-remove:"+doc.id+":"+doc.turns.at(-1).id,String(doc.revision));
  });
  await a.refresh();
  assert.equal(await a.turns.count(),1);
  const after=await a.send("继续");
  assert.equal(after.history[0].content,"要保留的记录");
  assert.doesNotMatch(JSON.stringify(after),/紧接着刷新/);
  assert.equal(await a.page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith("h3-assistant-remove:")).length),0);
  console.log("PASS interrupted recall committed before reopening or sending more messages");

  const c=await app(await browser.newContext(),true);
  assert.match(await c.$("assistantStorageStatus").innerText(),/无法保存/);
  await c.send("本轮仅内存");
  assert.equal((await c.send("记住了吗")).history[0].content,"本轮仅内存");
  await c.refresh();
  assert.equal(await c.turns.count(),0);
  console.log("PASS blocked browser storage still permits in-memory conversation and gives a visible warning");
  assert.deepEqual(jobs,[]);
  assert.deepEqual(errors,[]);
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await browser?.close();await fixture.close();});
