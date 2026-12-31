// Uses an isolated server/config and a fake AI endpoint. Never submits GPU work.
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert/strict');
const crypto = require('crypto');
const {createFixture} = require('./browser-fixture.cjs');
const {chromium} = require('playwright');
const ROOT = path.resolve(__dirname, '..');
const host = createFixture();
const TEMP = process.env.AI_SETTINGS_TEST_ARTIFACTS || path.join(host.dir, 'reports');
const CONFIG = path.join(TEMP, 'config.json');
let BASE;
const FAKE_AI = 'http://127.0.0.1:8912/v1';
const secret = 'fixture-secret-one', replacement = 'fixture-secret-replacement';
const digest = (file) => fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
const realConfig = path.join(ROOT, 'AI提示词配置.json'), realBefore = digest(realConfig);
const checks = [];
function check(name, condition) { assert.ok(condition, name); checks.push(name); }
const read = () => JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, ''));
const api = async () => (await fetch(BASE+'/api/ai-settings')).json();
const post = (body, headers = {}) => fetch(BASE+'/api/ai-settings', {method:'POST',headers:{'Content-Type':'application/json','X-H3UI-Config':'1',...headers},body:JSON.stringify(body)});
const writable = (view) => ({...view,models:view.models.map(m=>({...m,apiKey:'',clearApiKey:false}))});
let browser, captured;
const upstream = http.createServer((req,res)=>{
  let text='';req.on('data',b=>text+=b);req.on('end',()=>{
    captured={body:JSON.parse(text),authorization:req.headers.authorization};
    const question=captured.body.messages.at(-1).content;
    res.writeHead(question==='provider-error'?401:200,{'Content-Type':'application/json'});
    if(question==='provider-error')return res.end(JSON.stringify({error:{message:'private-detail '+captured.authorization}}));
    if(question==='provider-broken')return res.end('private-detail '+captured.authorization+'{');
    const content=question==='provider-echo'?'Echo '+captured.authorization:'A cinematic landscape.';
    res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
});
(async()=>{
  fs.mkdirSync(TEMP,{recursive:true});
  const fixture={'说明':'Preserve this field','默认模型':'fixture-vision','默认模板':'fixture-template',模型:[{id:'fixture-vision',url:FAKE_AI,api_key:secret,supports_images:true,temperature:0.7,max_tokens:8192,retry_count:2,timeout_seconds:123,custom_field:'keep'},{id:'fixture-text',url:FAKE_AI,api_key:'fixture-secret-two',supports_images:false,temperature:0.5,max_tokens:4096,retry_count:0}],提示词模板:[{id:'fixture-template',name:'电影镜头',system_prompt:'Turn ideas into clear cinematic prompts.'},{id:'fixture-empty',name:'直接使用输入',system_prompt:''}]};
  fs.writeFileSync(CONFIG,JSON.stringify(fixture,null,2));
  await new Promise((resolve,reject)=>{upstream.once('error',reject);upstream.listen(8912,'127.0.0.1',resolve);});
  BASE = await host.start({config:CONFIG});
  const first=await api();
  check('Editor reads models, full templates and default selections',first.models.length===2&&first.templates[0].systemPrompt.includes('cinematic')&&first.defaultModel==='fixture-vision');
  check('Stored keys never appear in editor response',!JSON.stringify(first).includes(secret)&&first.models[0].hasApiKey&&!('api_key' in first.models[0]));
  const publicConfig=await(await fetch(BASE+'/api/ai-config')).json();check('Generation dropdown API stays minimal',!JSON.stringify(publicConfig).includes('http')&&!JSON.stringify(publicConfig).includes(secret)&&!('systemPrompt' in publicConfig.templates[0]));
  const originalHash=digest(CONFIG);
  for (const maxTokens of [0, -1, 1.25, null, '', true, [512], Number.MAX_SAFE_INTEGER+1]) {
    const request=writable(first);
    request.models[0].maxTokens=maxTokens;
    const response=await post(request);
    check('Reject invalid output budget '+JSON.stringify(maxTokens),
      response.status===400 && (await response.json()).error.includes('Token') && digest(CONFIG)===originalHash);
  }
  for (const maxTokens of [1,262144,262145,524288,2147483648,Number.MAX_SAFE_INTEGER]) {
    const request=writable(await api());
    request.models[0].maxTokens=maxTokens;
    const response=await post(request);
    check('Settings round-trip '+maxTokens+' exactly',response.ok && (await response.json()).models[0].maxTokens===maxTokens &&
      read().模型[0].max_tokens===maxTokens && (await api()).models[0].maxTokens===maxTokens);
    const completion=await fetch(BASE+'/api/ai-prompt',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({modelId:'fixture-vision',templateId:'fixture-template',question:'Budget test'})});
    check('Provider receives numeric max_tokens '+maxTokens,completion.ok && captured.body.max_tokens===maxTokens);
  }
  fs.writeFileSync(CONFIG,JSON.stringify(fixture,null,2));
  let invalid=writable(first);invalid.models[1].id=invalid.models[0].id;
  check('Duplicate IDs are rejected without changing the file',(await post(invalid)).status===400&&digest(CONFIG)===originalHash);
  invalid=writable(first);invalid.models[0].url='file:///C:/private';check('Non-HTTP model URLs are rejected',(await post(invalid)).status===400);
  for (const [label, url] of [
    ['Changing the host cannot reuse a stored credential', 'https://different.invalid/v1'],
    ['Changing the endpoint path cannot reuse it either', FAKE_AI + '/other'],
    ['Changing the port cannot reuse a saved key', 'http://127.0.0.1:8913/v1'],
    ['URL credentials are rejected', 'http://user:pw@127.0.0.1:8912/v1'],
    ['Keys cannot be stored in the URL', FAKE_AI+'?api_key=fixture-url-secret'],
  ]) {
    invalid=writable(first);invalid.models[0].url=url;
    const response=await post(invalid);
    check(label,response.status===400 && digest(CONFIG)===originalHash && !(await response.text()).includes(secret));
  }
  invalid=writable(first);invalid.models[0].apiKey='***';
  check('The displayed mask cannot overwrite a key',(await post(invalid)).status===400 && digest(CONFIG)===originalHash);
  const legacy=JSON.parse(JSON.stringify(fixture));
  legacy.模型[0].url=FAKE_AI+'?%61pi_key=fixture-url-secret';
  fs.writeFileSync(CONFIG,JSON.stringify(legacy));
  const legacyRead=await api();
  check('Legacy URL credentials are hidden on read',legacyRead.models[0].url==='' && !JSON.stringify(legacyRead).includes('fixture-url-secret'));
  fs.writeFileSync(CONFIG,'{"api_key":"fixture-parse-secret",');
  for(const suffix of ['ai-config','ai-settings']){
    const bad=await fetch(BASE+'/api/'+suffix);
    check('Malformed config is never echoed by '+suffix,!bad.ok && !(await bad.text()).includes('fixture-parse-secret'));
  }
  fs.writeFileSync(CONFIG,JSON.stringify(fixture,null,2));
  for(const suffix of ['/AI提示词配置.json','/AI提示词配置.json.bak']){
    const res=await fetch(BASE+suffix);
    check('Static routing does not serve '+suffix,!(await res.text()).includes(secret));
  }
  for(const [question,ok] of [['provider-error',false],['provider-echo',true],['provider-broken',false]]){
    const r=await fetch(BASE+'/api/ai-prompt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({modelId:'fixture-text',templateId:'fixture-template',question})});
    const body=await r.text();
    check('No provider credential in '+question,r.ok===ok && !body.includes('fixture-secret-two') && (ok?body.includes('***'):!body.includes('private-detail')));
  }
  const edited=writable(first); edited.models[0].url=FAKE_AI+'/changed'; edited.models[0].apiKey='fixture-alternate-key';
  const altResponse=await post(edited);
  check('A new endpoint works with a new credential and never returns it',altResponse.ok && !(await altResponse.text()).includes('fixture-alternate-key') && read().模型[0].api_key==='fixture-alternate-key');
  const cleared=writable(await api()); cleared.models[0].url=FAKE_AI; cleared.models[0].clearApiKey=true;
  check('Explicit clearing allows a new endpoint without forwarding credentials',(await post(cleared)).ok && read().模型[0].api_key==='');
  fs.writeFileSync(CONFIG,JSON.stringify(fixture,null,2));
  check('Cross-site writes are rejected',(await post(writable(first),{Origin:'https://other.example'})).status===403);
  check('Different-port origins are rejected',(await post(writable(first),{Origin:'http://127.0.0.1:8912'})).status===403);
  check('Writes require the editor request header',(await post(writable(first),{'X-H3UI-Config':''})).status===403);
  check('Unsupported methods are rejected',(await fetch(BASE+'/api/ai-settings',{method:'DELETE'})).status===405);
  const malformed=await fetch(BASE+'/api/ai-settings',{method:'POST',headers:{'Content-Type':'application/json','X-H3UI-Config':'1'},body:'{"apiKey":"DO-NOT-ECHO",'});check('Malformed JSON errors do not echo request contents',malformed.status===400&&!(await malformed.text()).includes('DO-NOT-ECHO'));
  const oversized=await fetch(BASE+'/api/ai-settings',{method:'POST',headers:{'Content-Type':'application/json','X-H3UI-Config':'1'},body:' '.repeat(2097153)});check('Oversized settings requests are rejected',oversized.status===413);
  browser=await chromium.launch(process.env.TEST_CHROMIUM ? {executablePath:process.env.TEST_CHROMIUM} : {});const context=await browser.newContext({viewport:{width:1440,height:1050}});const errors=[];context.on('page',page=>page.on('pageerror',e=>errors.push(e.message)));
  await context.route('**/api/**',route=>{const u=new URL(route.request().url());if(['/api/ai-config','/api/ai-settings/mcp','/api/ai-settings','/api/ai-prompt'].includes(u.pathname))return route.continue();return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(u.pathname==='/api/check-update'?{configured:false}:{models:[],templates:[],items:[],connected:false})});});
  const main=await context.newPage();await main.goto(BASE);await main.waitForFunction(()=>document.querySelector('#aiModelSelect').value==='fixture-vision');
  const openAndWait=async(selector,section)=>{
    await main.locator(selector).click();
    await main.waitForFunction(id=>document.querySelector('#'+id)?.getAttribute('aria-pressed')==='true' && document.querySelector('#settingsWorkspace')?.getAttribute('aria-busy')==='false',section);
  };
  const closeSettings=async()=>{
    await main.locator('[data-ai-settings-close]').click();
    await main.waitForFunction(()=>!document.querySelector('#aiSettingsDialog').open&&!document.querySelector('#editorForm'));
  };
  const headerFits=async (studio)=>{
    for (const width of [320,390,611,768,1024,1051,1280,1440]) {
      await main.setViewportSize({width,height:width<600?844:768});
      const valid=await main.evaluate(()=>{
        const bar=document.querySelector('.topbar');
        const rect=id=>document.querySelector(id).getBoundingClientRect();
        const settings=rect('#aiSettingsButton'), update=rect('#checkUpdateButton'), status=rect('#connectionPill'), studio=rect('.studio-switch');
        const overlap=(a,b)=>a.left<b.right && b.left<a.right && a.top<b.bottom && b.top<a.bottom;
        return bar.scrollWidth<=bar.clientWidth+1 && settings.width>55 && settings.height>24 &&
          !overlap(settings,update) && !overlap(settings,status) && !overlap(settings,studio) && status.right<=innerWidth;
      });
      check(studio+' top bar fits '+width+'px',valid);
      if(width===1280||width===390)await main.locator('.topbar').screenshot({path:path.join(TEMP,studio+'-'+width+'.png')});
    }
    await main.setViewportSize({width:1440,height:1050});
  };
  await headerFits('H3');
  await main.locator('[data-workspace="qwen"]').click();
  await headerFits('Qwen');
  await main.locator('#qPrompt').fill('Keep this image draft');
  await openAndWait('#aiSettingsButton','modelsTab');
  check('Qwen top bar opens the same masked LLM configuration',await main.locator('#modelApiKey').getAttribute('placeholder')==='***' && await main.locator('#modelApiKey').inputValue()==='');
  await closeSettings();
  check('Qwen selection, focus and draft survive editor close',await main.locator('#qPrompt').inputValue()==='Keep this image draft' && await main.locator('#aiSettingsButton').evaluate(b=>document.activeElement===b) && await main.locator('body').getAttribute('data-studio')==='qwen');
  await main.locator('[data-workspace="h3"]').click();
  await openAndWait('#aiTemplateSettingsLink','templatesTab');
  await main.locator('#aiSettingsDialog').screenshot({path:path.join(TEMP,'templates.png')});
  check('Template shortcut opens the selected template',await main.locator('#templateName').inputValue()==='电影镜头');
  await closeSettings();
  await openAndWait('#aiSettingsButton','modelsTab');
  check('Existing credentials are absent from all rendered fields and markup',await main.evaluate(s=>!document.documentElement.outerHTML.includes(s) && ![...document.querySelectorAll('input,textarea')].some(n=>n.value.includes(s)),secret));
  check('Saved key is shown with a constant three-star placeholder only',await main.locator('#modelApiKey').getAttribute('type')==='password' && await main.locator('#modelApiKey').getAttribute('placeholder')==='***' && await main.locator('#keyStatus').textContent()==='已保存' && !(await main.locator('#toggleKeyButton').count()));
  await main.setViewportSize({width:1280,height:720});
  await main.locator('#aiSettingsDialog').screenshot({path:path.join(TEMP,'compact.png')});
  check('Key status stays visible on a 720p desktop',await main.locator('#keyStatus').evaluate(el=>el.getBoundingClientRect().bottom<=document.querySelector('#aiSettingsFooter').getBoundingClientRect().top));
  const screenshot=async name=>{
    if(process.env.TEST_ARTIFACTS) await main.locator('#aiSettingsDialog').screenshot({path:path.join(process.env.TEST_ARTIFACTS,'settings-'+name+'.png')});
  };
  check('Six protocols and a provider-default effort are available',await main.locator('#modelProtocol option').count()===6 && await main.locator('#modelReasoningEffort').inputValue()==='auto');
  await main.locator('#modelProtocol').selectOption('deepseek');
  await main.locator('#modelReasoningEffort').selectOption('high');
  check('DeepSeek hides unsupported medium effort and disables unused temperature',await main.locator('#modelReasoningEffort option[value=medium]').count()===0 && await main.locator('#modelTemperature').isDisabled());
  await screenshot('compact');
  await main.locator('#modelProtocol').selectOption('gemini');
  check('Protocol changes reset effort and prompt for different credentials', await main.locator('#keyStatus').innerText()==='需重填' && await main.locator('#modelReasoningEffort').inputValue()==='auto');
  await main.locator('#modelId').fill('gemini-2.5-pro');
  check('Gemini 2.5 uses token budgets; Pro cannot disable reasoning', (await main.locator('#modelReasoningEffort option[value=high]').innerText()).includes('8192') && await main.locator('#modelReasoningEffort option[value=none]').count()===0);
  await main.locator('#modelId').fill('fixture-vision');
  await main.locator('#modelProtocol').selectOption('openai-chat');
  await main.locator('#mcpTab').click();
  await main.waitForFunction(()=>!document.getElementById('mcpCopy').disabled);
  const config=JSON.parse(await main.locator('#mcpConfig').inputValue());
  check('MCP tab shows only copyable stdio arguments with the active workstation port',config.mcpServers.minimax_h3.args.includes(new URL(BASE).port) && !JSON.stringify(config).includes(secret) && !JSON.stringify(config).includes('enable-submit'));
  await screenshot('mcp');
  for(const [width,height] of [[320,600],[390,844],[768,860],[1440,1050]]){
    await main.setViewportSize({width,height});
    for(const tab of ['mcp','models']){
      await main.locator('#'+tab+'Tab').click();
      const fit=await main.locator('#aiSettingsContent').evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.querySelector('.settings-tabs').scrollWidth<=el.querySelector('.settings-tabs').clientWidth+1);
      check(tab+' tab fits '+width+'px',fit);
      if(width===390 || width===1440) await screenshot(tab+'-'+width);
    }
  }
  await main.setViewportSize({width:1440,height:1050});
  await main.locator('#modelUrl').fill(FAKE_AI+'/new');
  await main.locator('#saveButton').click();
  check('UI stops credential reuse when the interface changes',(await main.locator('#settingsError').textContent()).includes('接口地址已更改') && digest(CONFIG)===originalHash);
  await main.locator('#modelUrl').fill(FAKE_AI);
  await main.locator('#modelApiKey').fill('***');
  await main.locator('#saveButton').click();
  check('UI rejects literal mask as the secret',(await main.locator('#settingsError').textContent()).includes('星号') && digest(CONFIG)===originalHash);
  main.once('dialog',d=>d.accept());
  await closeSettings();
  check('Main page has one unified SVG settings gear',await main.locator('.ai-settings-gear svg').count()===1);
  const mainUrl=main.url();await main.locator('#promptInput').fill('Keep this video idea');
  const editor=main;await main.locator('#aiSettingsLink').click();await editor.waitForFunction(()=>!document.querySelector('#modelId')?.disabled&&document.querySelector('#modelId')?.value==='fixture-vision');
  check('Gear opens the selected model in a modal on the current page',await main.locator('#aiSettingsDialog').isVisible()&&context.pages().length===1&&main.url()===mainUrl&&await main.locator('#aiSettingsDialog').evaluate(d=>d.getBoundingClientRect().width>1000));
  check('Opening settings locks background scroll and exposes dialog semantics',await main.evaluate(()=>document.body.style.overflow==='hidden')&&await main.locator('#aiSettingsLink').getAttribute('aria-expanded')==='true');
  await editor.locator('#modelId').fill('unsaved-model');main.once('dialog',d=>d.dismiss());await main.locator('[data-ai-settings-close]').click();check('Canceling a close keeps the unsaved draft',await main.locator('#aiSettingsDialog').isVisible()&&await editor.locator('#modelId').inputValue()==='unsaved-model');
  main.once('dialog',d=>d.accept());await main.keyboard.press('Escape');await main.waitForFunction(()=>!document.querySelector('#aiSettingsDialog').open&&document.querySelector('#modelId')===null);check('Confirmed Escape discards drafts and restores the original page',await main.locator('#promptInput').inputValue()==='Keep this video idea'&&await main.evaluate(()=>document.body.style.overflow!=='hidden')&&await main.locator('#aiSettingsLink').evaluate(b=>document.activeElement===b));
  await main.locator('#aiSettingsLink').click();await editor.waitForFunction(()=>document.querySelector('#modelId')?.value==='fixture-vision'&&!document.querySelector('#modelId').disabled);check('Reopening reads saved configuration without stale drafts',await editor.locator('#modelApiKey').inputValue()==='');
  check('Stored API key is represented by an empty password field',await editor.locator('#modelApiKey').inputValue()===''&&(await editor.locator('#modelApiKey').getAttribute('placeholder'))==='***' && (await editor.locator('#keyHint').textContent()).includes('留空保留'));
  const save=async()=>{await editor.locator('#saveButton').click();await editor.waitForFunction(()=>document.querySelector('#saveState').textContent==='所有修改已保存');};
  let releaseSave;const saveGate=new Promise(resolve=>{releaseSave=resolve;});await main.route('**/api/ai-settings',async route=>{if(route.request().method()==='POST')await saveGate;return route.continue();});
  const changedRequest=main.waitForRequest(req=>req.url()===BASE+'/api/ai-settings' && req.method()==='POST');
  await editor.locator('#modelId').fill('fixture-vision-renamed');const pendingSave=save();await main.waitForFunction(()=>document.querySelector('#editorForm').inert);await main.locator('[data-ai-settings-close]').click();check('Closing is blocked while a save is in progress',await main.locator('#aiSettingsDialog').isVisible()&&read().模型[0].id==='fixture-vision');releaseSave();await pendingSave;await main.unroute('**/api/ai-settings');
  const changedPayload=(await changedRequest).postDataJSON();
  check('A normal edit sends no API keys, mask values or saved-key metadata',changedPayload.models.every(m=>!('apiKey' in m)&&!('hasApiKey' in m)&&!('originalUrl' in m))&&!JSON.stringify(changedPayload).includes(secret));
  check('Blank key preserves the original while renaming',read().模型[0].api_key===secret&&read().模型[0].id==='fixture-vision-renamed');
  check('Unknown fields and blank templates survive saves',read().模型[0].timeout_seconds===123&&read().模型[0].custom_field==='keep'&&read().说明==='Preserve this field'&&read().提示词模板[1].system_prompt==='');
  check('Atomic save keeps the previous configuration backup',fs.existsSync(CONFIG+'.bak')&&JSON.parse(fs.readFileSync(CONFIG+'.bak','utf8').replace(/^\uFEFF/,'' )).模型[0].id==='fixture-vision');
  await editor.locator('#modelFields .settings-advanced summary').click();
  const budget=editor.locator('#modelMaxTokens');
  for (const value of ['','0','-1','1.5','9007199254740992']) {
    await budget.fill(value);
    await editor.locator('#saveButton').click();
    check('UI rejects invalid output budget '+JSON.stringify(value),
      (await editor.locator('#settingsError').innerText()).includes('Token') && read().模型[0].max_tokens===8192);
  }
  await budget.fill('1048576');
  check('HTML accepts a million-token output limit',await budget.evaluate(el=>el.checkValidity()));
  await save();
  await closeSettings();
  await openAndWait('#aiSettingsButton','modelsTab');
  check('Large budget survives closing and reopening, with the key untouched',
    await budget.inputValue()==='1048576' && read().模型[0].api_key===secret && (await api()).models[0].maxTokens===1048576);
  await editor.locator('#assistantTab').click();
  const displayedBudget=async()=> (await editor.locator('#assistantModelStatus').innerText()).replaceAll(',','');
  check('Assistant shows the selected default model budget',(await displayedBudget()).includes('1048576 Token'));
  await editor.locator('#assistantModel').selectOption('fixture-text');
  check('Assistant budget follows the actual conversation model',(await displayedBudget()).includes('4096 Token'));
  await editor.locator('#assistantModel').selectOption('');
  await editor.locator('#assistantEditModel').click();
  await main.waitForFunction(()=>document.querySelector('#aiModelSelect').value==='fixture-vision-renamed');check('Saved edits update the original page without a reload',await main.locator('#aiModelSelect option').count()===2);
  await editor.locator('#modelApiKey').fill(replacement);await save();check('A new API key replaces the old one and clears the input',read().模型[0].api_key===replacement&&await editor.locator('#modelApiKey').inputValue()==='');
  check('Successful save leaves only a mask and no replacement key in the page',await editor.locator('#modelApiKey').getAttribute('placeholder')==='***' && await editor.evaluate(s=>![...document.querySelectorAll('input,textarea')].some(n=>n.value.includes(s)) && !document.documentElement.outerHTML.includes(s),replacement));
  await editor.locator('#clearApiKey').check();await save();check('Explicit key clearing works',read().模型[0].api_key==='');
  await editor.locator('#modelApiKey').fill(replacement);await save();
  await editor.locator('#templatesTab').click();await editor.locator('#templateName').fill('镜头语言');await editor.locator('#templatePrompt').fill('Describe camera movement and lighting.');await save();
  check('Full template text and display name can be edited',read().提示词模板[0].name==='镜头语言'&&read().提示词模板[0].system_prompt==='Describe camera movement and lighting.');
  await main.waitForFunction(()=>document.querySelector('#aiTemplateSelect').selectedOptions[0].textContent==='镜头语言');
  check('Switching configuration tabs keeps the workstation URL unchanged',main.url()===mainUrl&&await editor.locator('#templateId').inputValue()===await main.locator('#aiTemplateSelect').inputValue());
  await editor.locator('#duplicateButton').click();check('Template duplication makes an independent draft',await editor.locator('#templateName').inputValue()==='镜头语言 副本');await save();
  await editor.locator('#deleteButton').click();await main.keyboard.press('Escape');await main.waitForFunction(()=>!document.querySelector('#deleteDialog').open);check('Escape closes only the nested delete confirmation',await main.locator('#aiSettingsDialog').isVisible());await editor.locator('#deleteButton').click();await editor.locator('#confirmDeleteButton').click();check('Deletion stays a draft until save',read().提示词模板.length===3);await save();check('Confirmed template deletion persists',read().提示词模板.length===2);
  await editor.locator('#modelsTab').click();await editor.locator('#addButton').click();await editor.locator('#modelId').fill('fixture-new');await editor.locator('#modelUrl').fill(FAKE_AI);await editor.locator('#modelApiKey').fill('fixture-new-key');
  await editor.locator('#templatesTab').click();await editor.locator('#modelsTab').click();check('Switching sections preserves unsaved fields',await editor.locator('#modelApiKey').inputValue()==='fixture-new-key');
  await editor.locator('#defaultButton').click();await save();check('New models and default selection persist',read().模型.length===3&&read().默认模型==='fixture-new');
  await main.waitForFunction(()=>document.querySelector('#aiModelSelect').options.length===3);check('Refreshing config preserves a still-valid generation selection',await main.locator('#aiModelSelect').inputValue()==='fixture-vision-renamed');
  const generation=await fetch(BASE+'/api/ai-prompt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({modelId:'fixture-vision-renamed',templateId:'fixture-template',question:'A mountain landscape'})});
  check('Saved configuration is used immediately by actual AI requests',generation.status===200&&(await generation.json()).prompt==='A cinematic landscape.'&&captured.body.model==='fixture-vision-renamed'&&captured.body.messages[0].content==='Describe camera movement and lighting.'&&captured.authorization==='Bearer '+replacement);
  check('The UI budget reaches the selected model without clamping',captured.body.max_tokens===1048576);
  await editor.locator('#modelProtocol').selectOption('deepseek');
  await editor.locator('#modelReasoningEffort').selectOption('high');
  await save();
  const createdModel=read().模型.find(item=>item.id==='fixture-new');
  check('UI saves per-model protocol and effort, retaining a key for an identical chat endpoint',
    createdModel.protocol==='deepseek' && createdModel.reasoning_effort==='high' && createdModel.api_key==='fixture-new-key');
  const thought=await fetch(BASE+'/api/ai-prompt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({modelId:'fixture-new',templateId:'fixture-template',question:'A quiet room'})});
  check('UI effort reaches the server-side provider',thought.status===200 && captured.body.reasoning_effort==='high' && captured.body.thinking.type==='enabled' && !('temperature' in captured.body));
  check('Keys are not persisted in browser storage',!(await editor.evaluate(()=>JSON.stringify(localStorage))).includes('fixture-new-key'));
  await main.locator('#aiSettingsDialog').screenshot({path:path.join(TEMP,'desktop.png')});await main.setViewportSize({width:390,height:844});await main.locator('#aiSettingsDialog').screenshot({path:path.join(TEMP,'mobile.png')});check('Mobile layout has no horizontal overflow',await editor.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  check('Mobile modal and editor fit the viewport with a visible save button',await main.locator('#aiSettingsDialog').evaluate(d=>d.scrollWidth<=d.clientWidth&&d.getBoundingClientRect().width===innerWidth)&&await main.locator('#aiSettingsContent').evaluate(n=>n.scrollWidth<=n.clientWidth)&&await main.locator('#saveButton').isVisible());
  await main.setViewportSize({width:1440,height:1050});await main.locator('[data-ai-settings-close]').click();await main.waitForFunction(()=>!document.querySelector('#aiSettingsDialog').open&&document.querySelector('#modelId')===null);await main.locator('#aiModelSelect').selectOption('fixture-text');await main.locator('#aiTemplateSelect').selectOption('fixture-empty');await main.locator('#aiSettingsLink').click();await main.waitForFunction(()=>document.querySelector('#modelId')?.value==='fixture-text');await main.locator('#templatesTab').click();check('Reopening retains both selected model and template',await main.locator('#templateId').inputValue()==='fixture-empty');await main.locator('#modelsTab').click();
  await main.locator('#modelUrl').fill(FAKE_AI+'/chat/completions');await main.locator('#modelUrl').press('Control+s');await main.waitForFunction(()=>document.querySelector('#saveState').textContent==='所有修改已保存');check('Ctrl S saves inside the current-page editor',read().模型.find(m=>m.id==='fixture-text').url===FAKE_AI+'/chat/completions');
  await editor.locator('#modelUrl').fill(FAKE_AI+'/draft');await editor.locator('#modelApiKey').fill('throwaway-draft-key');const external=read();external.说明='Changed elsewhere';fs.writeFileSync(CONFIG,JSON.stringify(external,null,2));await editor.locator('#saveButton').click();await editor.waitForFunction(()=>document.querySelector('#settingsError').textContent.includes('别处修改'));check('Conflict protection keeps both external changes and the browser draft',read().说明==='Changed elsewhere'&&await editor.locator('#modelUrl').inputValue()===FAKE_AI+'/draft');
  editor.once('dialog',dialog=>dialog.accept());await editor.locator('#reloadButton').click();await editor.waitForFunction(()=>document.querySelector('#saveState').textContent==='所有修改已保存');
  const empty=writable(await api());empty.models=[];empty.templates=[];empty.defaultModel='';empty.defaultTemplate='';check('Empty libraries can be saved intentionally',(await post(empty)).status===200);await editor.locator('#reloadButton').click();await editor.locator('#emptyAddButton').waitFor({state:'visible'});check('Empty library has an actionable add state',await editor.locator('#emptyAddButton').isVisible());
  const emptyOptions=await(await fetch(BASE+'/api/ai-config')).json();check('Empty model and template options remain arrays',Array.isArray(emptyOptions.models)&&emptyOptions.models.length===0&&Array.isArray(emptyOptions.templates)&&emptyOptions.templates.length===0);
  fs.unlinkSync(CONFIG);const missing=await api();check('Missing configuration opens as an empty editable library',missing.models.length===0&&missing.templates.length===0&&!!missing.revision);
  const created=writable(missing);created.models=[{...first.models[0],originalId:'',apiKey:'fixture-create-key',clearApiKey:false}];created.defaultModel=created.models[0].id;check('First save can create a missing configuration file',(await post(created)).status===200&&read().模型[0].api_key==='fixture-create-key');
  const singleOptions=await(await fetch(BASE+'/api/ai-config')).json();check('A single configured model remains an array',Array.isArray(singleOptions.models)&&singleOptions.models.length===1&&Array.isArray(singleOptions.templates));
  await main.locator('[data-ai-settings-close]').click();await main.waitForFunction(()=>!document.querySelector('#aiSettingsDialog').open);await main.locator('#aiSettingsLink').click();await main.waitForFunction(()=>document.querySelector('#modelId')?.value==='fixture-vision');await main.mouse.click(5,5);await main.waitForFunction(()=>!document.querySelector('#aiSettingsDialog').open&&document.body.style.overflow!=='hidden');check('Backdrop closes a clean modal without losing the video draft',await main.locator('#promptInput').inputValue()==='Keep this video idea'&&context.pages().length===1);
  check('Closing removes editor keyboard handlers',await main.evaluate(()=>{const e=new KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true});document.querySelector('#promptInput').dispatchEvent(e);return !e.defaultPrevented;}));
  let failInterface=true;await main.route('**/ai-settings.html?*',route=>{if(failInterface){failInterface=false;return route.fulfill({status:503,body:'Unavailable'});}return route.continue();});await main.locator('#aiSettingsLink').click();await main.locator('#aiSettingsContent [role=alert]').waitFor();check('A failed interface load offers a retry without leaving the page',await main.locator('#aiSettingsContent .button').isVisible()&&main.url()===mainUrl);await main.locator('#aiSettingsContent .button').click();await main.waitForFunction(()=>document.querySelector('#modelId')?.value==='fixture-vision'&&!document.querySelector('#modelId').disabled);check('Retry rebuilds the modal after a failed load',await main.locator('#editorForm').isVisible());await main.locator('[data-ai-settings-close]').click();await main.waitForFunction(()=>!document.querySelector('#aiSettingsDialog').open);await main.unroute('**/ai-settings.html?*');
  const standalone=await context.newPage();await standalone.goto(BASE+'/ai-settings.html?section=templates');await standalone.waitForFunction(()=>document.querySelector('#settingsWorkspace').getAttribute('aria-busy')==='false');check('Direct configuration URL remains usable',await standalone.locator('#templatesTab').getAttribute('aria-pressed')==='true');await standalone.close();
  check('No JavaScript runtime errors',errors.length===0);check('Personal AI configuration was never modified',digest(realConfig)===realBefore);
  fs.writeFileSync(path.join(TEMP,'report.json'),JSON.stringify({passed:checks.length,checks,errors},null,2));console.log(JSON.stringify({passed:checks.length,checks,errors},null,2));
})().catch(e=>{console.error(e.stack);console.error(JSON.stringify({passed:checks.length,checks}));process.exitCode=1;}).finally(async()=>{
  if(browser)await browser.close();
  await host.close();
  if(upstream.listening)await new Promise(r=>upstream.close(r));
});
