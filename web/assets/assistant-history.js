// Conversation text and optional thumbnails belong to this browser and model destination.
// No originals, provider credentials, object URLs or executable cards are serialized.
export function localId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join("");
}

const dbName="h3-assistant-chats-v1";
const $=id=>document.getElementById(id);
const validId=id=>typeof id==="string" && /^[a-f0-9]{32}$/.test(id);
const cleanTitle=text=>Array.from(text.replace(/\s+/g," ").trim()).slice(0,48).join("");
const titleOf=doc=>doc.name || cleanTitle(doc.turns[0]?.pair[0].content || "") || "未命名对话";
const conflict="此对话已在另一页面更新或删除。请重新打开记录，避免覆盖新的内容。";
const unavailable="浏览器无法保存聊天记录。当前对话仍可使用，请检查站点存储权限或剩余空间。";

function attachmentInfo(row) {
  const attachmentCount=Number.isInteger(row.attachmentCount) && row.attachmentCount>0 && row.attachmentCount<=16 ? row.attachmentCount : 0;
  if (!attachmentCount) return {attachmentCount};
  const previews=Array.isArray(row.previews) && row.previews.length<=attachmentCount &&
    row.previews.every(img=>img instanceof Blob && !(img instanceof File) && img.type==="image/jpeg" && img.size>0 && img.size<=192*1024)
    ? row.previews : [];
  return {attachmentCount,previews,imageOnly:row.imageOnly===true,
    imageStatus:["sent","local","fallback"].includes(row.imageStatus)?row.imageStatus:""};
}

export function chatSnapshot(history,submitted) {
  const turns=history.map(row=>({
    id:row.id,reasoningTokens:row.reasoningTokens,...attachmentInfo(row),
    pair:row.pair.map(({role,content})=>({role,content})),
  }));
  // Task IDs can be matched to the existing workbench history, never to a URL from a chat.
  const tasks=Array.from(submitted,([task,entry])=>({turn:entry.id,taskId:String(task.id),mode:task.mode}));
  return {turns,tasks};
}

function validTurn(row) {
  const [user,answer]=Array.isArray(row?.pair)?row.pair:[];
  return validId(row?.id) && row.pair.length===2 &&
    user?.role==="user" && typeof user.content==="string" && user.content.length<=12000 &&
    answer?.role==="assistant" && typeof answer.content==="string" && answer.content.length<=50000;
}

function restoreData(doc) {
  const turns=[], ids=new Set();
  for (const row of doc.turns) {
    if (!validTurn(row) || ids.has(row.id)) continue;
    const [user,answer]=row.pair;
    ids.add(row.id);
    turns.push({id:row.id,...attachmentInfo(row),
      reasoningTokens:Number.isSafeInteger(row.reasoningTokens)?row.reasoningTokens:undefined,
      pair:[{role:"user",content:user.content},{role:"assistant",content:answer.content}]});
  }
  const tasks=Array.isArray(doc.tasks)?doc.tasks.filter(t=>ids.has(t?.turn) && typeof t.taskId==="string" &&
    t.taskId.length<=256 && typeof t.mode==="string"):[];
  return {turns,tasks};
}

function openDatabase() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(dbName,1);
    request.onupgradeneeded=()=>{
      const db=request.result;
      db.createObjectStore("threads",{keyPath:"id"}).createIndex("connection","connection");
      db.createObjectStore("selection");
    };
    request.onsuccess=()=>{
      const db=request.result;
      db.onversionchange=()=>db.close();
      resolve(db);
    };
    request.onblocked=request.onerror=()=>reject(new Error(unavailable));
  });
}

// Check the revision and write both the thread and active selection in one transaction.
// A late edit from another tab must never recreate a removed thread.
function transact(db, action) {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(["threads","selection"],"readwrite");
    const threads=tx.objectStore("threads"), selection=tx.objectStore("selection");
    let result, failure;
    const fail=e=>{ failure=e; tx.abort(); };
    tx.oncomplete=()=>resolve(result);
    tx.onabort=()=>reject(failure || tx.error);
    const read=(request,callback)=>{
      request.onsuccess=()=>{ try {callback(request.result);} catch(e){fail(e);} };
    };
    action({threads,selection,read,done:value=>{result=value;}});
  });
}

function emptyThread(connection) {
  return {id:localId(),connection,revision:0,name:"",updated:0,turns:[],tasks:[]};
}

// A reload can abort an IndexedDB transaction between reading the revision and
// committing a removal. Journal only opaque IDs synchronously, never message text.
const removalPrefix="h3-assistant-remove:";
function markRemoval(doc,turn) {
  const key=removalPrefix+doc.id+":"+(turn || "all");
  try {localStorage.setItem(key,String(doc.revision));} catch {}
  return ()=>{try {localStorage.removeItem(key);} catch {}};
}
async function recoverRemovals(db) {
  let keys;
  try { keys=Object.keys(localStorage).filter(k=>k.startsWith(removalPrefix)); }
  catch { return; }
  if (!keys.length) return;
  const grouped=new Map();
  for(const key of keys) {
    const [id,turn]=key.slice(removalPrefix.length).split(":");
    if (!validId(id) || (!validId(turn) && turn!=="all")) continue;
    if (!grouped.has(id)) grouped.set(id,new Map());
    grouped.get(id).set(turn,Number(localStorage.getItem(key)));
  }
  await transact(db,({threads,selection,read})=>{
    for(const [id,removed] of grouped) read(threads.get(id),doc=>{
      if(!doc) return;
      const kept=doc.turns.filter(row=>!removed.has(row.id));
      if(!kept.length || removed.get("all")===doc.revision) {
        threads.delete(id);
        read(selection.get(doc.connection),selected=>{if(selected===id) selection.delete(doc.connection);});
      } else if(kept.length!==doc.turns.length) {
        threads.put({...doc,revision:doc.revision+1,turns:kept,tasks:doc.tasks.filter(task=>!removed.has(task.turn))});
      }
    });
  });
  try {for(const key of keys) localStorage.removeItem(key);} catch {}
}

export function createChatHistory({restore,canSwitch,loading,notify}) {
  const panel=$("assistantHistory"), toggle=$("assistantHistoryButton");
  const list=$("assistantHistoryList"), filter=$("assistantHistorySearch");
  let database, active, epoch=0, chain=Promise.resolve(), entries=[], request=0, failure="";
  const queue=action=>{
    const work=chain.then(async()=>{
      if (!database) {
        database=await openDatabase();
        await recoverRemovals(database);
      }
      return transact(database,action);
    });
    chain=work.catch(()=>{});
    return work;
  };
  function report(error) {
    failure=error?.message===conflict?conflict:unavailable;
    $("assistantHistoryWarning").textContent=failure;
    $("assistantHistoryWarning").hidden=false;
    notify(failure);
  }
  function hide() {
    ++request;
    panel.hidden=true;
    $("assistantPanel").removeAttribute("data-history");
    toggle.setAttribute("aria-expanded","false");
    entries=[];
    list.replaceChildren();
    filter.value="";
  }
  function activate(doc) {
    active=doc; failure="";
    $("assistantHistoryWarning").hidden=true;
    hide();
    restore(restoreData(doc));
  }
  async function connect(connection) {
    const version=++epoch;
    active=null;
    hide();
    loading(true);
    try {
      const saved=connection && await queue(({read,threads,selection,done})=>{
        read(selection.get(connection),id=>{
          if (validId(id)) read(threads.get(id),doc=>done(doc?.connection===connection?doc:null));
        });
      });
      if (version===epoch) activate(saved || emptyThread(connection));
    } catch(e) {
      if (version===epoch) { activate(emptyThread(connection)); report(e); }
    } finally { if (version===epoch) loading(false); }
  }
  async function checkCurrent() {
    const doc=active;
    if (failure===conflict) throw new Error(conflict);
    if (!doc?.revision || failure) return;
    const expected=doc.revision;
    try {
      await queue(({threads,read})=>read(threads.get(doc.id),old=>{
        if (old?.revision!==expected || old.connection!==doc.connection) throw new Error(conflict);
      }));
    } catch(e) {
      if (doc===active) report(e);
      if (e.message===conflict) throw e;
    }
  }
  async function save(history,submitted,withdrawn) {
    const doc=active;
    const unmark=withdrawn && doc?.revision ? markRemoval(doc,withdrawn) : null;
    if (!doc?.connection || failure) return;
    if (!history.length && !doc.revision) return;
    const expected=doc.revision;
    Object.assign(doc,chatSnapshot(history,submitted),{updated:Date.now(),revision:expected+1});
    const snapshot={...doc};
    // Last message withdrawn. A later question starts with a fresh identity.
    if (!snapshot.turns.length) active=emptyThread(doc.connection);
    const version=epoch;
    try {
      await queue(({threads,selection,read})=>{
        read(threads.get(snapshot.id),old=>{
          if (expected ? old?.revision!==expected || old.connection!==snapshot.connection : !!old) throw new Error(conflict);
          if (snapshot.turns.length) {
            threads.put(snapshot);
            selection.put(snapshot.id,snapshot.connection);
          } else {
            threads.delete(snapshot.id);
            read(selection.get(snapshot.connection),id=>{ if(id===snapshot.id) selection.delete(snapshot.connection); });
          }
        });
      });
      unmark?.();
    } catch(e) { if(version===epoch) report(e); return e.message!==conflict; }
    return true;
  }
  async function select(id) {
    if (!active || (id===active.id && !failure)) { hide(); return; }
    if (!canSwitch(!!failure)) return;
    const connection=active.connection, version=++epoch;
    loading(true);
    try {
      const doc=await queue(({threads,selection,read,done})=>{
        if (!id) { selection.delete(connection); return; }
        read(threads.get(id),item=>{
          if (!item || item.connection!==connection) throw new Error(conflict);
          selection.put(item.id,connection);
          done(item);
        });
      });
      if (version===epoch) activate(doc || emptyThread(connection));
    } catch(e) {
      if (version===epoch) {
        if (!id) activate(emptyThread(connection));
        report(e);
      }
    } finally { if(version===epoch) loading(false); }
  }
  async function change(doc,name) {
    const version=epoch, remove=name==null;
    if (remove && !confirm("删除对话「"+titleOf(doc)+"」？本机聊天记录将移除，已生成的文件和工作台任务会保留。")) return;
    if (remove && doc.id===active?.id && !canSwitch(!!failure)) return;
    const unmark=remove ? markRemoval(doc) : null;
    loading(true);
    try {
      await queue(({threads,selection,read})=>{
        read(threads.get(doc.id),old=>{
          if (!old || old.connection!==doc.connection || old.revision!==doc.revision) throw new Error(conflict);
          if (remove) {
            threads.delete(doc.id);
            read(selection.get(doc.connection),id=>{if(id===doc.id) selection.delete(doc.connection);});
          } else { threads.put({...old,name,revision:old.revision+1}); }
        });
      });
      unmark?.();
      if (version!==epoch) return;
      if (doc.id===active?.id) {
        if (remove) { activate(emptyThread(doc.connection)); return; }
        active.name=name;active.revision=doc.revision+1;
      }
      await show(false);
    } catch(e) { if(version===epoch) report(e); }
    finally { if(version===epoch) loading(false); }
  }
  const create=(tag,cls,text)=>{
    const element=document.createElement(tag);
    element.className=cls;
    if (text!=null) element.textContent=text;
    return element;
  };
  function button(label,cls,fn) {
    const b=create("button",cls,label);
    b.type="button";b.onclick=fn;
    return b;
  }
  function rename(row,doc) {
    const input=create("input","assistant-rename");
    input.value=titleOf(doc);input.maxLength=48;input.setAttribute("aria-label","对话标题");
    const saveName=()=>{
      const name=cleanTitle(input.value);
      if (!name) {input.focus();return;}
      if (name===titleOf(doc)) render();else change(doc,name);
    };
    input.onkeydown=e=>{
      if (e.isComposing) return;
      if(e.key==="Enter") {e.preventDefault();saveName();}
      if(e.key==="Escape") {e.preventDefault();e.stopPropagation();render();}
    };
    row.replaceChildren(input,button("保存","",saveName),button("取消","",render));
    input.focus();input.select();
  }
  function render() {
    list.replaceChildren();
    const needle=filter.value.trim().toLocaleLowerCase();
    for (const doc of entries) {
      const title=titleOf(doc);
      if (needle && !title.toLocaleLowerCase().includes(needle) &&
          !doc.turns.some(row=>row.pair.some(line=>line.content.toLocaleLowerCase().includes(needle)))) continue;
      const row=create("div","assistant-history-row");
      const open=button("","assistant-history-open",()=>select(doc.id));
      open.title=title;
      if (active?.id===doc.id) open.setAttribute("aria-current","true");
      const date=new Date(doc.updated).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
      open.append(create("strong","",title),create("small","",(active?.id===doc.id?"当前 · ":"")+doc.turns.length+" 轮 · "+date));
      const edit=button("改名","",()=>rename(row,doc)), del=button("删除","assistant-delete",()=>change(doc,null));
      edit.setAttribute("aria-label","重命名 "+title);
      del.setAttribute("aria-label","删除 "+title);
      row.append(open,edit,del);
      list.append(row);
    }
    if (!list.childElementCount) list.append(create("p","assistant-history-empty",needle?"没有匹配的对话":"还没有保存的对话"));
  }
  async function show(focus=true) {
    if (!active?.connection) return;
    const id=++request,connection=active.connection;
    panel.hidden=false;
    $("assistantPanel").dataset.history="true";
    toggle.setAttribute("aria-expanded","true");
    list.textContent="正在读取…";
    if(focus && matchMedia("(pointer:fine)").matches) filter.focus({preventScroll:true});
    try {
      const docs=await queue(({threads,read,done})=>read(threads.index("connection").getAll(connection),done));
      if (id!==request) return;
      entries=docs.filter(doc=>validId(doc.id) && Array.isArray(doc.turns) && doc.turns.every(validTurn))
        .sort((a,b)=>b.updated-a.updated);
      render();
    } catch(e) {
      if(id===request) { list.textContent=unavailable; report(e); }
    }
  }
  toggle.onclick=()=>{if(panel.hidden) show(); else hide();};
  $("assistantHistoryBack").onclick=()=>{hide();toggle.focus();};
  filter.oninput=render;
  panel.onkeydown=e=>{if(e.key==="Escape"){e.stopPropagation();hide();toggle.focus();}};
  return {connect,save,checkCurrent,newChat:()=>select(null)};
}
