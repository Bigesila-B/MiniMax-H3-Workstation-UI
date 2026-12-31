// Each thumbnail owns its URL. The viewer only borrows it while that message is present.
const $ = id => document.getElementById(id);

export function createAssistantImages(attach) {
  const viewer = $("assistantPhotoViewer"), photo = $("assistantPhoto");
  const previous = $("assistantPhotoPrev"), next = $("assistantPhotoNext"), reuse = $("assistantPhotoAttach");
  const sources = new WeakMap();
  let group, index, items = [];
  function show(offset) {
    index = (offset + items.length) % items.length;
    const img = items[index];
    photo.src = img.src;
    photo.alt = img.alt;
    const mode = group.dataset.gallery;
    $("assistantPhotoCount").textContent = (mode === "history" ? "历史缩略图" : mode === "draft" ? "待发送" : "原图") +
      "　" + (index+1) + " / " + items.length;
    previous.hidden = next.hidden = items.length < 2;
    reuse.hidden = mode !== "sent" || !sources.has(img);
  }
  function open(parent,img) {
    group = parent;
    items = Array.from(group.querySelectorAll(".assistant-photo-tile img"));
    show(items.indexOf(img));
    viewer.showModal();
  }
  function reset() {
    group = null;
    items = [];
    photo.removeAttribute("src");
  }
  previous.onclick = () => show(index-1);
  next.onclick = () => show(index+1);
  $("assistantPhotoClose").onclick = () => viewer.close();
  viewer.onclick = event => { if (event.target === viewer) viewer.close(); };
  viewer.onclose = () => { if (!viewer.open) reset(); };
  viewer.onkeydown = event => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    show(index + (event.key === "ArrowLeft" ? -1 : 1));
  };
  reuse.onclick = () => {
    const file = sources.get(items[index]);
    if (!file || reuse.disabled) return;
    const privateOnly = group.dataset.shared !== "true";
    viewer.close();
    attach(file,privateOnly);
  };

  function tile(parent,file,ordinal,numbered) {
    const button = document.createElement("button"), img = document.createElement("img");
    button.type = "button";
    button.className = "assistant-photo-tile";
    button.title = "放大查看图片 " + ordinal;
    button.setAttribute("aria-label",button.title);
    if (numbered) button.dataset.number = ordinal;
    img.src = URL.createObjectURL(file);
    img.alt = "参考图 " + ordinal;
    img.draggable = false;
    if (parent.dataset.gallery === "sent") sources.set(img,file);
    if (parent.dataset.gallery === "history") img.loading = "lazy";
    button.append(img);
    button.onclick = () => open(parent,img);
    return button;
  }

  function release(container) {
    if (group && container.contains(group)) {
      viewer.close();
      reset();
    }
    for (const img of container.querySelectorAll(".assistant-photo-tile img")) {
      sources.delete(img);
      URL.revokeObjectURL(img.src);
    }
  }
  return {tile,release};
}

// Canvas re-encoding strips file names and metadata. These local thumbnails are never
// sent in chat history or substituted for a File in the generation workflow.
export async function chatThumbnail(img) {
  await img.decode();
  const scale = Math.min(1,384/Math.max(img.naturalWidth,img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1,Math.round(img.naturalWidth*scale));
  canvas.height = Math.max(1,Math.round(img.naturalHeight*scale));
  const ctx = canvas.getContext("2d",{alpha:false});
  ctx.fillStyle = "white";
  ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.drawImage(img,0,0,canvas.width,canvas.height);
  return new Promise(resolve=>canvas.toBlob(resolve,"image/jpeg",0.76));
}
