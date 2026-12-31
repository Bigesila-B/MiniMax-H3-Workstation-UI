// Keep the chat below the mascot, even after dragging, rotating a phone or opening its keyboard.
export function positionAssistant({onOpen, onClose}) {
  const host = document.getElementById("studioAssistant");
  const toggle = document.getElementById("assistantToggle");
  const peek = toggle.querySelector(".assistant-peek img");
  const panel = document.getElementById("assistantPanel");
  const thread = document.getElementById("assistantThread");
  const perf = document.getElementById("perfPanel");
  const storageKey = "h3-assistant-position-v1";
  const sizeKey = "h3-assistant-size-v1";
  const viewport = window.visualViewport;
  const clamp = (value, low, high) => Math.max(low,Math.min(high,value));
  let anchor, drag, resize, size, swallow = false, previousFocus;
  try {
    const point = JSON.parse(localStorage.getItem(storageKey));
    if (Number.isFinite(point?.x) && Number.isFinite(point?.y)) {
      anchor = {x:clamp(point.x,0,1),y:clamp(point.y,0,1)};
      if (point.edge === "left" || point.edge === "right") anchor.edge = point.edge;
    }
  } catch {}
  try {
    const saved = JSON.parse(localStorage.getItem(sizeKey));
    if (Number.isFinite(saved?.width) && Number.isFinite(saved?.height)) size = saved;
  } catch {}
  function remember() {
    try {
      for (const [key, value] of [[storageKey,anchor],[sizeKey,size]]) {
        if (value) localStorage.setItem(key,JSON.stringify(value));
        else localStorage.removeItem(key);
      }
    } catch {}
  }
  function bounds() {
    const w = viewport?.width || innerWidth, h = viewport?.height || innerHeight;
    const bw = toggle.offsetWidth, bh = toggle.offsetHeight;
    const maxW = Math.max(1,w-20), maxH = Math.max(1,h-bh-22);
    return {w,h,bw,bh,x0:viewport?.offsetLeft || 0,y0:viewport?.offsetTop || 0,
      maxW,maxH,minW:Math.min(320,maxW),minH:Math.min(340,maxH)};
  }
  const point = (left,top,b) => ({
    x:clamp((left-b.x0)/Math.max(1,b.w-b.bw),0,1),
    y:clamp((top-b.y0)/Math.max(1,b.h-b.bh),0,1),
  });
  // The saved edge describes the collapsed pose. Resizing the open panel can
  // move the standing mascot without detaching it from its preferred side.
  const side = () => anchor ? anchor.edge : "right";
  function snap(b) {
    const gap = Math.min(44, b.bw * .7, (b.w-b.bw) / 4);
    const x = anchor.x * (b.w-b.bw);
    if (x <= gap) Object.assign(anchor,{edge:"left",x:0});
    else if (b.w-b.bw-x <= gap) Object.assign(anchor,{edge:"right",x:1});
  }

  // On compact desktops the performance monitor sticks to the top while scrolling.
  // Collapse into its reserved margin without jumping while the user drags or chats.
  function dock() {
    if (drag || resize || !panel.hidden) return;
    const compact = !anchor && innerWidth > 1050 && innerWidth < 1620 &&
      perf.getBoundingClientRect().top < 96;
    if (compact === host.classList.contains("is-docked")) return;
    host.classList.toggle("is-docked",compact);
    perf.classList.toggle("has-mascot",compact);
  }
  function place() {
    dock();
    const {w,h,x0,y0,bw,bh,minW,minH,maxW,maxH} = bounds();
    const width = clamp(size?.width || 400,minW,maxW);
    const height = clamp(size?.height || 570,minH,maxH);
    const edge = panel.hidden && !drag?.moved && peek?.naturalWidth && side();
    if (edge) host.dataset.edge = edge;
    else delete host.dataset.edge;
    const x = edge === "left" ? 0 : edge === "right" ? w - toggle.getBoundingClientRect().width :
      clamp(anchor ? anchor.x * (w-bw) : w-bw-13,10,w-bw-10);
    const maxY = panel.hidden ? h-bh-9 : h-bh-(size ? height : Math.min(390,height))-17;
    const y = clamp(anchor ? anchor.y * (h-bh) : host.classList.contains("is-docked") ? 14 : 7,5,maxY);
    const align = Number.isFinite(size?.align) ? clamp(size.align,0,1) : 1;
    const left = clamp(x - (width-bw)*align,10,w-width-10);
    const actualHeight = Math.min(height,h-y-bh-17);
    const atEnd = !panel.hidden && document.getElementById("assistantWelcome").hidden &&
      thread.scrollHeight - thread.clientHeight - thread.scrollTop <= 6;
    const px = (key,value) => host.style.setProperty("--"+key,Math.round(value)+"px");
    host.style.setProperty("--assistant-x", (x+x0)+"px");
    px("assistant-y",y + y0);
    px("chat-x",left-x); px("panel-w",width); px("panel-h",actualHeight);
    host.classList.toggle("is-short",actualHeight < 450);
    if (atEnd) thread.scrollTop=thread.scrollHeight;
  }
  function show(open) {
    if (open === !panel.hidden) return;
    if (open) previousFocus = document.activeElement;
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded",String(open));
    toggle.setAttribute("aria-label",(open ? "收起创作助手 " : "打开创作助手 ") + document.getElementById("assistantTitle").textContent);
    place();
    if (open) {
      host.dataset.unread = "false";
      onOpen();
    } else {
      onClose();
      const target = previousFocus?.isConnected && previousFocus !== document.body ? previousFocus : toggle;
      target.focus({preventScroll:true});
    }
  }

  toggle.addEventListener("pointerdown", e => {
    if (!e.isPrimary || e.button !== 0 || resize) return;
    const rect = toggle.getBoundingClientRect();
    swallow = false;
    drag = {x:e.clientX,y:e.clientY,left:rect.left,top:rect.top,id:e.pointerId,origin:anchor};
    toggle.setPointerCapture(e.pointerId);
  });
  toggle.addEventListener("pointermove",e => {
    if (e.pointerId !== drag?.id) return;
    const dx=e.clientX-drag.x, dy=e.clientY-drag.y;
    if (!swallow && Math.hypot(dx,dy)<5) return;
    swallow = drag.moved = true;
    host.dataset.dragging="true";
    anchor = point(drag.left+dx,drag.top+dy,bounds());
    place();
  });
  // Chromium may suppress the next synthetic click after a fast touch drag.
  // Handle a stationary tap directly and suppress the compatibility click,
  // including when opening the chat moves the button away from the finger.
  toggle.addEventListener("pointerup",e => {
    if (e.pointerType !== "touch" || e.pointerId !== drag?.id || drag.moved) return;
    swallow = true;
    show(panel.hidden);
  });
  toggle.addEventListener("touchend",e => {
    if (e.cancelable) e.preventDefault();
  },{passive:false});
  toggle.addEventListener("pointercancel",e => {
    if (e.pointerId !== drag?.id) return;
    anchor = drag.origin;
    drag.moved = false;
  });
  toggle.addEventListener("lostpointercapture", e => {
    if (e.pointerId !== drag?.id) return;
    if (drag.moved) {
      snap(bounds());
      remember();
    }
    drag = null;
    delete host.dataset.dragging;
    place();
  });
  toggle.addEventListener("click",e => {
    if (!swallow || !e.detail) show(panel.hidden);
    swallow=false;
  });

  // Keep the handles outside the scrolling content. Opposite edges stay put and
  // the pet follows the same point along the panel's top edge.
  const frame = document.createElement("div");
  frame.className = "assistant-resizers";
  frame.setAttribute("aria-hidden","true");
  for (const edge of ["n","s","e","w","nw","ne","sw","se"]) {
    const handle = document.createElement("span");
    handle.dataset.resize = edge;
    handle.style.cursor = edge+"-resize";
    handle.title = "拖动调整聊天框大小 · 双击恢复默认尺寸";
    frame.append(handle);
  }
  panel.after(frame);
  frame.addEventListener("pointerdown", e => {
    const edge = e.target.dataset.resize;
    if (!edge || !e.isPrimary || e.button !== 0 || drag || resize) return;
    e.preventDefault();
    const box = panel.getBoundingClientRect();
    const pet = toggle.getBoundingClientRect();
    resize = {edge,box,pet,x:e.clientX,y:e.clientY,id:e.pointerId,
      align:clamp((pet.left-box.left)/Math.max(1,box.width-pet.width),0,1)};
    e.target.setPointerCapture(e.pointerId);
    host.dataset.resizing="true";
  });
  frame.addEventListener("pointermove", e => {
    if (resize?.id !== e.pointerId) return;
    const {edge,box,pet,align} = resize;
    const dx=e.clientX-resize.x, dy=e.clientY-resize.y;
    const b=bounds();
    const width=clamp(box.width+(edge.includes("w") ? -dx : edge.includes("e") ? dx : 0),b.minW,b.maxW);
    const height=clamp(box.height+(edge.includes("n") ? -dy : edge.includes("s") ? dy : 0),b.minH,b.maxH);
    if (!resize.moved && width === box.width && height === box.height) return;
    resize.moved=true;
    const left=clamp(edge.includes("w") ? box.right-width : box.left,b.x0+10,b.x0+b.w-width-10);
    const top=clamp(edge.includes("n") ? box.bottom-height : box.top,b.y0+b.bh+12,b.y0+b.h-height-10);
    const x=left+(width-pet.width)*align, y=top-b.bh-7;
    if (anchor || Math.abs(x-pet.left)>1 || Math.abs(y-pet.top)>1) anchor={...point(x,y,b),edge:side()};
    size={width:Math.round(width),height:Math.round(height),align};
    place();
  });
  frame.addEventListener("lostpointercapture", e => {
    if (e.pointerId !== resize?.id) return;
    if (resize.moved) remember();
    resize=null;
    delete host.dataset.resizing;
  });
  frame.addEventListener("dblclick", () => {
    size=undefined;
    remember();
    place();
  });
  document.getElementById("assistantResetLayout").onclick=() => {
    anchor=size=undefined;
    remember();
    place();
  };
  document.getElementById("assistantClose").onclick = () => show(false);
  document.addEventListener("keydown",e => {
    if (e.key !== "Escape" || panel.hidden || e.isComposing || e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey ||
        document.querySelector('dialog[open], [aria-modal="true"]:not(.hidden):not([hidden])')) return;
    e.preventDefault();
    show(false);
  });
  window.addEventListener("resize",place);
  window.addEventListener("scroll",() => {
    if (anchor || drag || !panel.hidden) return;
    const before = host.classList.contains("is-docked");
    dock();
    if (before !== host.classList.contains("is-docked")) place();
  },{passive:true});
  viewport?.addEventListener("resize",place);
  viewport?.addEventListener("scroll",place);
  peek?.addEventListener("load",place);
  peek?.addEventListener("error",place);
  place();
  return {show};
}
