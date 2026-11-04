// The library browses assets; generation controls remain on the workstation.
const ICONS = {
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.6-1.8L20 8M4 16l2.3 2.8A7 7 0 0 0 17.9 17"/>',
  star: '<path d="m12 3 2.8 5.7 6.3.9-4.5 4.4 1.1 6.3L12 17.3l-5.7 3 1.1-6.3L2.9 9.6l6.3-.9L12 3Z"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3V7Z"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="8" cy="8" r="1.5"/><path d="m3 16 6-6 5 5 3-3 4 4"/>',
  select: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="m8 12 3 3 5-6"/>',
  play: '<path d="m9 5 11 7-11 7V5Z"/>',
};
const svg = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.grid}</svg>`;
export function createLoraLibrary(host) {
  const root = document.getElementById('loraLibrary');
  const state = { items: [], selected: new Set(), query: '', category: '', sort: 'name', scope: 'all', folder: null, multi: false, limit: 24, loading: false, error: '', note: '', request: 0, busy: false, comfy: '' };
  root.innerHTML = `
    <dialog class="ll-browser" id="llBrowser" aria-labelledby="llBrowserTitle">
      <header class="ll-browser-header"><div class="ll-browser-heading"><span class="ll-library-mark">${svg('grid')}</span><div><span class="ll-eyebrow">MODEL LIBRARY</span><h2 id="llBrowserTitle">LoRA 模型库</h2></div></div><button class="ll-icon-button" type="button" data-close aria-label="关闭模型库">${svg('x')}</button></header>
      <div class="ll-browser-layout"><aside class="ll-sidebar"><div id="llNavigation" class="ll-navigation" aria-label="模型范围"></div><div class="ll-folder-heading">文件夹</div><div id="llFolders" class="ll-folders" aria-label="模型文件夹"></div><p class="ll-sidebar-note">选好模型后，回到工作站调整启停与强度。</p></aside>
        <section class="ll-browser-main"><div class="ll-toolbar"><div class="ll-search-row"><label class="ll-search">${svg('search')}<input type="search" placeholder="搜索模型名称、作者或描述" aria-label="搜索 LoRA" id="llSearch"></label><button type="button" class="ll-icon-button" id="llRefresh" title="刷新模型库" aria-label="刷新模型库">${svg('refresh')}</button></div>
        <div class="ll-filter-row"><div class="ll-filters"><select id="llCategory" aria-label="基础模型分类"><option value="">全部基础模型</option></select><select id="llSort" aria-label="排序"><option value="name">名称 A–Z</option><option value="recent">最近使用</option><option value="updated">最近更新</option><option value="size">文件大小</option><option value="favorite">收藏优先</option></select></div><div class="ll-selection-tools"><button type="button" id="llSelectAll" class="ll-filter-button" hidden>全选本页</button><button type="button" class="ll-filter-button" id="llMultiSelect" aria-pressed="false">${svg('select')}<span>多选</span></button></div></div></div>
        <div class="ll-results-heading"><strong id="llScopeTitle">全部模型</strong><span class="ll-status" id="llStatus" role="status" aria-live="polite"></span></div><p class="ll-note" id="llNote" hidden></p>
        <div class="ll-grid-scroll" id="llScroll"><div class="ll-grid" id="llGrid"></div><button type="button" class="ll-more" id="llMore" hidden>加载更多模型</button></div></section></div>
      <footer class="ll-browser-footer"><div class="ll-batch" id="llBatch" hidden><span id="llSelectedCount"></span><button type="button" data-batch="add">添加到生成</button><button type="button" data-batch="favorite">收藏</button><button type="button" data-batch="unfavorite">取消收藏</button><button type="button" data-batch="clear">清除选择</button></div><span class="ll-generation-count" id="llGenerationCount"></span><button class="ll-done" id="llDone" type="button" data-close>完成选择，返回工作站</button></footer>
    </dialog>
    <dialog class="ll-dialog ll-detail" id="llDetail" aria-labelledby="llDetailTitle"><div class="ll-dialog-top"><span class="ll-eyebrow">LORA / 模型详情</span><button type="button" class="ll-icon-button" data-close aria-label="关闭详情">×</button></div><div id="llDetailBody"></div></dialog>
    <dialog class="ll-dialog ll-edit" id="llEdit" aria-labelledby="llEditTitle"><form id="llEditForm"><div class="ll-dialog-top"><h3 id="llEditTitle">编辑 LoRA 资料</h3><button type="button" class="ll-icon-button" data-close aria-label="关闭编辑">×</button></div>
      <div class="ll-edit-grid"><label>显示名称<input name="title" required maxlength="200"></label><label>作者<input name="author" maxlength="200" placeholder="未填写"></label><label>基础模型<input name="baseModel" maxlength="200" placeholder="例如 MiniMax H3"></label><label>推荐强度<input name="recommendedStrength" type="number" min="-4" max="4" step="0.05" placeholder="未填写时使用 1"><small>仅在首次添加模型时应用。</small></label><label class="ll-full">触发词（选填）<input name="triggerWords" maxlength="2000" placeholder="记录模型需要的触发词，可在详情中复制"></label><label class="ll-full">描述<textarea name="description" rows="5" maxlength="10000" placeholder="记录模型风格和使用方式"></textarea></label></div>
      <div class="ll-upload-section"><label class="ll-preview-upload">模型预览<input name="preview" type="file" accept=".jpg,.jpeg,.png,.webp,.gif,.mp4,.webm"><small>支持图片、GIF 或视频，最大 100 MB。未选择新文件时保留现有预览。</small></label><p id="llPreviewHint" class="ll-upload-hint"></p><details id="llPosterOptions" class="ll-poster-options" hidden><summary>自定义封面（可选）</summary><label>播放前显示的静态图片<input name="poster" type="file" accept=".jpg,.jpeg,.png,.webp"><small id="llPosterHint">支持 JPG / PNG / WebP，最大 100 MB。</small></label></details></div>
      <p class="ll-note">只修改显示资料，模型文件名和已有元数据保持不变。</p><p id="llEditError" class="ll-error" role="alert"></p><div class="ll-dialog-actions"><button type="button" class="button secondary" data-close>取消</button><button type="submit" class="button primary" id="llSave">保存资料</button></div></form></dialog>`;
  const el = (id) => root.querySelector('#' + id);
  const grid = el('llGrid');
  document.body.append(root);
  const browser = el('llBrowser');
  let detailId = '', editingId = '', bodyOverflow = '';
  const dialogFocus = new Map();
  const dialogs = [...root.querySelectorAll('dialog')];
  const make = (tag, className, text) => { const n = document.createElement(tag); if (className) n.className = className; if (text != null) n.textContent = text; return n; };
  const button = (label, action, className = 'll-action-button') => { const b = make('button', className, label); b.type = 'button'; b.addEventListener('click', action); return b; };
  const get = (id) => state.items.find((i) => i.id === id);
  const url = (path) => host.apiUrl(path);
  const mediaUrl = (item, kind = 'preview') => url(`/api/lora-library/media?id=${encodeURIComponent(item.id)}&kind=${kind}&v=${encodeURIComponent(item.revision || item.updatedAt || '')}`);
  const bytes = (size) => { if (size == null) return '大小未知'; if (size < 1024) return `${size} B`; const index = Math.min(3, Math.floor(Math.log(size) / Math.log(1024))); return `${(size / 1024 ** index).toFixed(1)} ${['B','KB','MB','GB'][index]}`; };
  const date = (value) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleDateString('zh-CN') : '更新时间未知';
  const isAdded = (item) => host.getLoras().some((l) => l.name === item.name);
  const selection = (item) => host.getLoras().find((l) => l.name === item.name);
  const folderOf = (item) => item.name.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  let recent = {};
  try { const saved = JSON.parse(localStorage.getItem('h3ui-lora-recent-v1') || '{}'); if (saved && typeof saved === 'object' && !Array.isArray(saved)) recent = saved; } catch {}
  const lastUsed = (item) => Number(recent[`${host.getComfy()}|${item.id}`]) || 0;
  function recordUsed(names) {
    const now = Date.now(); state.items.filter((i) => names.includes(i.name)).forEach((i) => { recent[`${host.getComfy()}|${i.id}`] = now; });
    recent = Object.fromEntries(Object.entries(recent).filter(([, time]) => Number.isFinite(time)).sort((a,b) => b[1]-a[1]).slice(0,300));
    try { localStorage.setItem('h3ui-lora-recent-v1', JSON.stringify(recent)); } catch {}
    if (browser.open) render();
  }
  const coverCache = new Map(), coverQueue = [];
  let coverJobs = 0;
  function queueCover(video) {
    const source = video.dataset.coverSource;
    if (!source || video.dataset.coverQueued) return;
    video.dataset.coverQueued = '1';
    if (coverCache.has(source)) { video.poster = coverCache.get(source); video.parentElement.querySelector('.ll-placeholder').hidden = true; return; }
    coverQueue.push({ video, source }); pumpCovers();
  }
  function pumpCovers() {
    while (coverJobs < 2 && coverQueue.length) {
      const {video, source} = coverQueue.shift(); if (!video.isConnected) continue;
      coverJobs++;
      const probe = document.createElement('video'); probe.muted = true; probe.playsInline = true; probe.preload = 'auto';
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(timeout); probe.pause(); probe.removeAttribute('src'); probe.load(); coverJobs--; pumpCovers(); };
      const timeout = setTimeout(finish, 8000);
      probe.addEventListener('loadedmetadata', () => { probe.currentTime = Math.min(0.05, Number.isFinite(probe.duration) ? probe.duration / 2 : 0.05); });
      probe.addEventListener('seeked', () => {
        try {
          const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = Math.max(1, Math.round(320 * probe.videoHeight / probe.videoWidth));
          canvas.getContext('2d').drawImage(probe, 0, 0, canvas.width, canvas.height);
          const cover = canvas.toDataURL('image/jpeg', 0.8); coverCache.set(source, cover);
          if (coverCache.size > 100) coverCache.delete(coverCache.keys().next().value);
          if (video.isConnected) { video.poster = cover; video.parentElement.querySelector('.ll-placeholder').hidden = true; }
        } catch {} finally { finish(); }
      }, { once: true });
      probe.addEventListener('error', finish, { once: true }); probe.src = source;
    }
  }
  function stopMedia(container) { container.querySelectorAll('video').forEach((v) => { v.pause(); v.removeAttribute('src'); v.load(); }); }
  function stopGrid() { stopMedia(grid); }
  function open(dialog) {
    if (dialog.open) return;
    dialogFocus.set(dialog, document.activeElement);
    root.querySelectorAll('video').forEach((video)=>video.pause());stopGrid();dialog.showModal();
    if (dialog === browser) {
      bodyOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden';
      document.getElementById('openLoraLibrary').setAttribute('aria-expanded','true');
      el('llSearch').focus(); render();
    } else dialog.querySelector('button, input')?.focus();
  }
  function close(dialog) { if (state.busy) return; dialog.close(); }
  document.getElementById('openLoraLibrary').addEventListener('click', () => open(browser));
  dialogs.forEach((dialog) => {
    dialog.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => close(dialog)));
    dialog.addEventListener('cancel', (event) => { if (state.busy) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      stopMedia(dialog);
      if (dialog === browser) {
        document.body.style.overflow = bodyOverflow;
        document.getElementById('openLoraLibrary').setAttribute('aria-expanded','false');
        state.multi = false; state.selected.clear(); renderBatch();
        root.querySelectorAll('.ll-menu[open]').forEach((menu) => { menu.open = false; });
      }
      const focus = dialogFocus.get(dialog); if (focus?.isConnected) focus.focus(); dialogFocus.delete(dialog);
    });
    dialog.addEventListener('click', (event) => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close(dialog); } });
  });
  function placeholder() {
    const p = make('div', 'll-placeholder');
    p.innerHTML = '<svg viewBox="0 0 64 64" fill="none" aria-hidden="true"><rect x="12" y="12" width="40" height="40" rx="10" stroke="currentColor" stroke-width="2"/><path d="M19 42l10-12 8 8 5-6 5 10" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="40" cy="24" r="3" fill="currentColor"/></svg><span>暂无预览</span>';
    return p;
  }
  function preview(item, large = false) {
    const box = make('div', `ll-preview${large ? ' ll-preview-large' : ''}`);
    const fallback = placeholder(); box.append(fallback);
    if (!item.hasPreview) return box;
    const videoType = ['mp4', 'webm'].includes(item.mediaType);
    const gif = item.mediaType === 'gif';
    const fail = () => { box.querySelectorAll('img,video,.ll-media-badge').forEach((n) => n.remove()); fallback.hidden = false; fallback.querySelector('span').textContent = '预览加载失败'; };
    if (videoType) {
      const video = make('video'); video.muted = true; video.loop = !large; video.playsInline = true; video.preload = large ? 'metadata' : 'none'; video.controls = large;
      video.setAttribute('aria-label', `${item.title} 视频预览`);
      if (item.hasPoster) { video.poster = mediaUrl(item, 'poster'); fallback.hidden = true; }
      else { fallback.querySelector('span').textContent = '视频预览'; if (!large) video.dataset.coverSource = mediaUrl(item); }
      video.addEventListener('loadeddata', () => { fallback.hidden = true; }); video.addEventListener('error', fail, { once: true });
      box.append(video);
      if (large) video.src = mediaUrl(item);
      else {
        let hovering = false;
        box.addEventListener('mouseenter', () => { if (!matchMedia('(hover: hover)').matches || document.hidden) return; hovering = true; if (!video.getAttribute('src')) video.src = mediaUrl(item); video.play().then(() => { if (!hovering) video.pause(); }).catch(() => {}); });
        box.addEventListener('mouseleave', () => { hovering = false; video.pause(); if (video.readyState) video.currentTime = 0; if (video.poster) { video.removeAttribute('src'); video.load(); } });
      }
    } else {
      const img = make('img'); img.alt = `${item.title} 预览`; img.loading = 'lazy'; img.decoding = 'async';
      img.src = gif && !large && item.hasPoster ? mediaUrl(item, 'poster') : mediaUrl(item);
      img.addEventListener('load', () => { fallback.hidden = true; }); img.addEventListener('error', fail, { once: true }); box.append(img);
      if (gif && !large && item.hasPoster) { box.addEventListener('mouseenter', () => { img.src = mediaUrl(item); }); box.addEventListener('mouseleave', () => { img.src = mediaUrl(item, 'poster'); }); }
    }
    const badge = make('span','ll-media-badge'); badge.innerHTML = videoType ? svg('play') : ''; badge.append(document.createTextNode(videoType ? '视频' : gif ? 'GIF' : item.mediaType.toUpperCase())); box.append(badge);
    return box;
  }
  function filtered() {
    const q = state.query.trim().toLocaleLowerCase();
    return state.items.filter((i) => (!q || [i.title,i.name,i.author,i.description].join(' ').toLocaleLowerCase().includes(q)) && (!state.category || (i.baseModel || '未标注') === state.category) && (state.folder === null || (state.folder === '' ? folderOf(i) === '' : folderOf(i) === state.folder || folderOf(i).startsWith(state.folder+'/'))) && (state.scope === 'all' || state.scope === 'favorites' && i.favorite || state.scope === 'recent' && lastUsed(i) > 0 || state.scope === 'used' && isAdded(i))).sort((a,b) => {
      if (state.sort === 'recent' || state.scope === 'recent') return lastUsed(b)-lastUsed(a) || a.title.localeCompare(b.title,'zh-CN');
      if (state.sort === 'updated') return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.title.localeCompare(b.title, 'zh-CN');
      if (state.sort === 'size') return (b.size || 0) - (a.size || 0) || a.title.localeCompare(b.title, 'zh-CN');
      if (state.sort === 'favorite' && a.favorite !== b.favorite) return Number(b.favorite) - Number(a.favorite);
      return a.title.localeCompare(b.title, 'zh-CN', { numeric: true });
    });
  }
  function populateFilters() {
    for (const [id, values, label, key] of [['llCategory',[...new Set(state.items.map((i) => i.baseModel || '未标注'))],'全部基础模型','category']]) {
      const select = el(id); select.replaceChildren(new Option(label, ''));
      values.sort((a,b) => a.localeCompare(b, 'zh-CN')).forEach((v) => select.add(new Option(v,v)));
      if (values.includes(state[key])) select.value = state[key]; else state[key] = '';
    }
  }
  function renderBatch() {
    browser.classList.toggle('is-multi', state.multi);
    el('llBatch').hidden = !state.multi || !state.selected.size;
    el('llGenerationCount').hidden = state.multi && state.selected.size > 0;
    el('llSelectAll').hidden = !state.multi;
    el('llMultiSelect').setAttribute('aria-pressed',String(state.multi));
    el('llMultiSelect').querySelector('span').textContent = state.multi ? '退出多选' : '多选';
    el('llSelectedCount').textContent = `已选择 ${state.selected.size} 项`;
    const visible = filtered().slice(0,state.limit);
    el('llSelectAll').textContent = visible.length && visible.every((i) => state.selected.has(i.id)) ? '取消本页全选' : '全选本页';
    grid.querySelectorAll('.ll-select').forEach((label) => { label.hidden = !state.multi; });
    root.querySelectorAll('[data-batch]').forEach((b) => { b.disabled = state.busy; });
  }
  function navigate(scope, folder = null) { state.scope = scope; state.folder = folder; state.limit = 24; el('llScroll').scrollTop=0; render(); }
  function renderSidebar() {
    const nav = el('llNavigation'); nav.replaceChildren();
    for (const [scope,label,icon,count] of [['all','全部模型','grid',state.items.length],['favorites','收藏模型','star',state.items.filter((i)=>i.favorite).length],['recent','最近使用','clock',state.items.filter((i)=>lastUsed(i)>0).length],['used','本次配置','check',state.items.filter(isAdded).length]]) {
      const b=button('',()=>navigate(scope),'ll-nav-item'); b.innerHTML=svg(icon);b.append(make('span','',label),make('span','ll-nav-count',String(count)));b.classList.toggle('is-current',state.scope===scope&&state.folder===null);b.setAttribute('aria-pressed',String(state.scope===scope&&state.folder===null));b.dataset.scope=scope;if(scope==='favorites')b.id='llFavorites';nav.append(b);
    }
    const folders = new Set(state.items.length ? [''] : []);
    state.items.forEach((item)=>{const parts=folderOf(item).split('/').filter(Boolean);parts.forEach((_,i)=>folders.add(parts.slice(0,i+1).join('/')));});
    const list=el('llFolders');list.replaceChildren();
    [...folders].sort((a,b)=>a.localeCompare(b,'zh-CN')).forEach((folder)=>{
      const count=state.items.filter((i)=>folder===''?folderOf(i)==='':folderOf(i)===folder||folderOf(i).startsWith(folder+'/')).length;if(!count)return;
      const b=button('',()=>navigate('all',folder),'ll-folder-item');b.dataset.folder=folder;b.title=folder||'根目录';b.innerHTML=svg('folder');b.append(make('span','',folder.split('/').pop()||'根目录'),make('span','ll-nav-count',String(count)));b.style.setProperty('--folder-depth',Math.min(3,folder.split('/').length-1));b.classList.toggle('is-current',state.folder===folder);list.append(b);
    });
    if(!list.children.length)list.append(make('span','ll-sidebar-empty','扫描后显示文件夹'));
    el('llScopeTitle').textContent = state.folder!==null ? state.folder||'根目录' : {all:'全部模型',favorites:'收藏模型',recent:'最近使用',used:'本次配置'}[state.scope];
  }
  function addItem(item) { if(state.busy)return;host.add(item.name,typeof item.recommendedStrength==='number'?item.recommendedStrength:1);updateSelection();if(state.scope==='used')render(); }
  function toggleItem(item) {
    if(state.selected.has(item.id))state.selected.delete(item.id);else state.selected.add(item.id);
    const card=grid.querySelector(`[data-id="${item.id}"]`);if(card){card.classList.toggle('is-selected',state.selected.has(item.id));card.querySelector('input[type=checkbox]').checked=state.selected.has(item.id);}renderBatch();
  }
  function card(item) {
    const c = make('article', `ll-card${isAdded(item) ? ' is-added' : ''}${state.selected.has(item.id) ? ' is-selected' : ''}`); c.dataset.id = item.id;
    const media = preview(item); const opener = button('', () => state.multi ? toggleItem(item) : showDetail(item.id), 'll-preview-open'); opener.setAttribute('aria-label', `查看 ${item.title} 详情`); media.append(opener);
    const selectLabel = make('label', 'll-select'); const checkbox = make('input'); checkbox.type = 'checkbox'; checkbox.checked = state.selected.has(item.id); checkbox.setAttribute('aria-label', `选择 ${item.title}`);
    checkbox.addEventListener('change', () => toggleItem(item)); selectLabel.append(checkbox);selectLabel.hidden=!state.multi;media.append(selectLabel);
    const stateBadge=make('span','ll-card-state');media.append(stateBadge);
    const star = button('', () => favorite([item.id], !item.favorite), 'll-star');star.innerHTML=svg('star'); star.classList.toggle('is-favorite', item.favorite); star.setAttribute('aria-label', `${item.favorite ? '取消收藏' : '收藏'} ${item.title}`); star.setAttribute('aria-pressed', String(item.favorite)); media.append(star);
    if(!item.hasPreview){const edit=button('添加预览',()=>showEdit(item.id),'ll-preview-add');edit.innerHTML=svg('plus')+'<span>添加预览</span>';media.append(edit);}
    const info = make('div', 'll-card-info'); const title = button(item.title, () => state.multi ? toggleItem(item) : showDetail(item.id), 'll-card-title'); title.title = item.name;
    const byline = make('div', 'll-byline');if(item.author)byline.append(make('span','ll-author',item.author));if(item.baseModel)byline.append(make('span','ll-model-badge',item.baseModel));
    const actions = make('div','ll-card-actions'); const add = button('', () => addItem(item),'ll-add');
    const menu = make('details','ll-menu'); const summary = make('summary');summary.innerHTML=svg('more');summary.setAttribute('aria-label', `${item.title} 操作`); const menuBody = make('div','ll-menu-body');
    for (const [label,action] of [['查看详情',()=>showDetail(item.id)],['编辑资料',()=>showEdit(item.id)],['复制路径',()=>copyPath(item)]]) {
      const b=button(label,()=>{ menu.open=false; action(); }); menuBody.append(b);
    }
    menu.addEventListener('toggle', () => { if (!menu.open) return; menu.classList.remove('ll-menu-up'); if (menuBody.getBoundingClientRect().bottom > Math.min(window.innerHeight - 90,el('llScroll').getBoundingClientRect().bottom - 8)) menu.classList.add('ll-menu-up'); });
    menu.append(summary,menuBody); actions.append(make('span','ll-card-size',item.size==null?'':bytes(item.size)),add,menu);info.append(title,byline,actions); c.append(media,info);paintSelection(c,item);return c;
  }
  function render() {
    const scroll=el('llScroll').scrollTop;
    stopGrid(); grid.replaceChildren();
    const items = filtered();
    renderSidebar();
    el('llStatus').textContent = state.loading ? '正在读取…' : state.error ? `刷新失败：${state.error}。已保留原有模型与生成配置。` : `${items.length} 个模型${items.length>state.limit?` · 已显示 ${state.limit} 个`:''}`;
    el('llStatus').classList.toggle('ll-error', !!state.error);
    el('llRefresh').disabled=state.loading;
    el('llNote').textContent=state.note; el('llNote').hidden=!state.note;
    if (state.loading && !state.items.length) { for (let n=0;n<4;n++) grid.append(make('div','ll-skeleton')); }
    else if (!items.length) {
      const empty=make('div','ll-empty');empty.innerHTML=svg(state.scope==='recent'?'clock':'folder');empty.append(make('span','',state.scope==='recent'?'还没有使用记录':state.items.length ? '没有匹配的模型' : state.error ? '暂时无法读取模型库' : '模型库还是空的'),make('p','',state.scope==='recent'?'提交视频生成后，使用过的 LoRA 会出现在这里。':state.items.length ? '试试其他关键词，或清除筛选条件。' : '将 LoRA 放入 ComfyUI 的 models/loras 目录后刷新。'));
      if (state.items.length) empty.append(button('查看全部模型',()=>{ state.query='';state.category='';el('llSearch').value='';el('llCategory').value='';navigate('all'); })); grid.append(empty);
    } else items.slice(0,state.limit).forEach((i)=>grid.append(card(i)));
    el('llMore').hidden=state.loading || items.length<=state.limit;renderBatch();updateSelection();el('llScroll').scrollTop=scroll;
  }
  async function refresh() {
    const request=++state.request, comfy=host.getComfy();
    if (state.comfy && state.comfy !== comfy) { state.items=[]; state.selected.clear();state.folder=null;state.scope='all';dialogs.filter((d)=>d!==browser&&d.open).forEach(close); }
    state.comfy=comfy;state.loading=true;state.error='';render();
    try {
      const result=await host.fetchJson(url('/api/lora-library?fresh=1'),{},45000);
      if (request!==state.request || comfy!==host.getComfy()) return;
      if (!Array.isArray(result.items)) throw new Error('模型库接口尚未就绪，请重启工作站服务后刷新页面。');
      state.items=result.items;state.note=result.note || '';state.selected=new Set([...state.selected].filter((id)=>get(id)));host.syncNames(state.items.map((i)=>i.name));populateFilters();
      if (detailId && el('llDetail').open) { if (get(detailId)) buildDetail(get(detailId)); else close(el('llDetail')); }
    } catch (error) { if (request===state.request) { state.error=error.message; } }
    finally { if (request===state.request) { state.loading=false;render(); } }
  }
  async function post(path, body) { return host.fetchJson(url(path),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},45000); }
  async function favorite(ids,value) {
    if (state.busy) return; state.busy=true;renderBatch();
    try { await post('/api/lora-library/favorite',{ids,favorite:value}); state.items.forEach((i)=>{ if(ids.includes(i.id))i.favorite=value; }); if(detailId && el('llDetail').open)buildDetail(get(detailId));render(); }
    catch(error){host.toast(error.message,'error');}
    finally{state.busy=false;renderBatch();}
  }
  async function copyPath(item) {
    try { if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(item.path); else { const input=make('textarea');input.value=item.path;input.className='ll-copy-buffer';root.append(input);input.select();const ok=document.execCommand('copy');input.remove();if(!ok)throw new Error('copy'); } host.toast('模型路径已复制。','success'); }
    catch { const detail=el('llDetail'); if(!detail.open)showDetail(item.id); const input=el('llDetailBody').querySelector('.ll-path');input?.focus();input?.select();host.toast('自动复制不可用，路径已选中，可手动复制。'); }
  }
  function buildDetail(item) {
    if(!item)return;const body=el('llDetailBody');stopMedia(body);body.replaceChildren();
    const content=make('div','ll-detail-content');const info=make('div','ll-detail-info');const title=make('h3','',item.title);title.id='llDetailTitle';
    const chosen=selection(item);
    const meta=make('dl','ll-metadata');for(const [label,value]of [['使用状态',chosen?chosen.active===false?'已添加 · 已停用':'本次启用':'尚未添加'],['推荐强度',typeof item.recommendedStrength==='number'?String(item.recommendedStrength):'未设置（首次添加使用 1）'],['作者',item.author||'未填写'],['基础模型',item.baseModel||'未标注'],['文件大小',bytes(item.size)],['更新时间',date(item.updatedAt)],['文件名',item.name]])meta.append(make('dt','',label),make('dd','',value));
    const description=make('p','ll-full-description',item.description||'暂无描述');const pathLabel=make('label','ll-path-label','文件路径');const path=make('textarea','ll-path');path.value=item.path;path.readOnly=true;path.rows=2;pathLabel.append(path);
    info.append(title,meta,description,pathLabel);content.append(preview(item,true),info);
    if(item.triggerWords){const triggers=make('div','ll-trigger-words');triggers.append(make('span','','触发词'),make('p','',item.triggerWords),button('复制触发词',()=>copyText(item.triggerWords),'ll-inline-button'));info.insertBefore(triggers,description);}
    const actions=make('div','ll-dialog-actions');const add=button(chosen?chosen.active===false?'启用这个模型':'已启用':'+ 添加到生成',()=>{addItem(item);buildDetail(item);},'button primary');add.disabled=!!chosen&&chosen.active!==false;
    const star=button(item.favorite?'已收藏':'收藏',()=>favorite([item.id],!item.favorite),'button secondary');star.insertAdjacentHTML('afterbegin',svg('star'));
    actions.append(add,star,button('编辑',()=>showEdit(item.id),'button secondary'),button('复制路径',()=>copyPath(item),'button secondary'));
    body.append(content,actions);
  }
  function showDetail(id){detailId=id;buildDetail(get(id));open(el('llDetail'));}
  function showEdit(id){
    const item=get(id);if(!item)return;editingId=id;const form=el('llEditForm');form.reset();el('llPosterOptions').open=false;for(const key of ['title','author','baseModel','description','triggerWords'])form.elements.namedItem(key).value=item[key]||'';form.elements.namedItem('recommendedStrength').value=item.recommendedStrength??'';updatePreviewOptions();el('llEditError').textContent='';open(el('llEdit'));
  }
  function updatePreviewOptions(){
    const item=get(editingId),form=el('llEditForm'),file=form.elements.namedItem('preview').files[0];
    const type=file?file.name.split('.').pop().toLowerCase():item?.mediaType;
    const video=['mp4','webm'].includes(type),animated=video||type==='gif',options=el('llPosterOptions');
    options.hidden=!animated;form.elements.namedItem('poster').disabled=!animated;
    if(!animated){options.open=false;form.elements.namedItem('poster').value='';}
    el('llPreviewHint').textContent=animated?(item?.hasPoster?'已有封面，未上传新封面时继续使用，悬停预览时播放。':video?'视频默认使用首帧作为封面，也可以自定义。':'GIF 默认自动播放，也可以设置静态封面，悬停时播放。'):'';
    el('llPreviewHint').hidden=!animated;
    el('llPosterHint').textContent='支持 JPG / PNG / WebP，最大 100 MB。'+(item?.hasPoster?'未选择新文件时保留已有封面。':'不上传也可以正常显示预览。');
  }
  el('llEditForm').elements.namedItem('preview').addEventListener('change',updatePreviewOptions);
  el('llEditForm').addEventListener('submit',async(event)=>{
    event.preventDefault();if(state.busy)return;state.busy=true;el('llSave').disabled=true;el('llEditError').textContent='';
    const form=event.currentTarget;const data={id:editingId};for(const key of ['title','author','baseModel','description','triggerWords'])data[key]=form.elements.namedItem(key).value;const strength=form.elements.namedItem('recommendedStrength').value;data.recommendedStrength=strength===''?null:Number(strength);
    let metadataSaved=false;
    try{
      const uploads=[];for(const kind of ['preview','poster']){const input=form.elements.namedItem(kind);const file=input.files[0];if(input.disabled||!file)continue;if(file.size>100*1024*1024)throw new Error('预览文件不能超过 100 MB。');uploads.push({kind,file});}
      await post('/api/lora-library/edit',data);metadataSaved=true;
      for(const {kind,file}of uploads){const ext='.'+file.name.split('.').pop().toLowerCase();await host.fetchJson(url(`/api/lora-library/upload?id=${editingId}&kind=${kind}&ext=${encodeURIComponent(ext)}`),{method:'POST',headers:{'Content-Type':file.type||'application/octet-stream','X-Lora-Upload':'1'},body:file},120000);}
      state.busy=false;close(el('llEdit'));await refresh();host.toast('LoRA 资料已保存。','success');
    }catch(error){el('llEditError').textContent=(metadataSaved?'文字资料已保存，预览上传未完成：':'保存失败：')+error.message;}
    finally{state.busy=false;el('llSave').disabled=false;renderBatch();}
  });
  async function copyText(value){try{if(navigator.clipboard&&window.isSecureContext)await navigator.clipboard.writeText(value);else{const input=make('textarea');input.value=value;input.className='ll-copy-buffer';el('llDetailBody').append(input);input.select();const ok=document.execCommand('copy');input.remove();if(!ok)throw new Error();}host.toast('触发词已复制。','success');}catch{host.toast('自动复制不可用，请选中文字手动复制。','error');}}
  function paintSelection(card,item){
    const chosen=selection(item),enabled=!!chosen&&chosen.active!==false;card.dataset.state=chosen?enabled?'active':'paused':'unused';card.classList.toggle('is-added',!!chosen);
    const badge=card.querySelector('.ll-card-state');badge.hidden=!chosen;badge.innerHTML=enabled?svg('check'):svg('clock');badge.append(document.createTextNode(enabled?'本次启用':'已停用'));
    const add=card.querySelector('.ll-add');add.disabled=enabled;add.innerHTML=svg(enabled?'check':'plus');add.append(make('span','',enabled?'已启用':chosen?'启用模型':'添加使用'));add.title=enabled?'已在本次生成中启用':chosen?'恢复启用，保留已有强度':typeof item.recommendedStrength==='number'?`按推荐强度 ${item.recommendedStrength} 添加`:'按默认强度 1 添加';
  }
  function updateSelection(){grid.querySelectorAll('.ll-card').forEach((card)=>{const item=get(card.dataset.id);if(item)paintSelection(card,item);});const active=host.getLoras().filter((l)=>l.name&&l.active!==false).length,paused=host.getLoras().filter((l)=>l.name&&l.active===false).length;document.getElementById('loraLibraryCount').textContent=`${state.items.length} 个模型 · ${active} 个启用`;el('llGenerationCount').innerHTML=svg('check')+'<span></span>';el('llGenerationCount').querySelector('span').textContent=`本次启用 ${active} 个${paused?` · 停用 ${paused} 个`:''}`;if(browser.open)renderSidebar();}
  el('llSearch').addEventListener('input',(e)=>{state.query=e.target.value;state.limit=24;el('llScroll').scrollTop=0;render();});
  for(const [id,key]of [['llCategory','category'],['llSort','sort']])el(id).addEventListener('change',(e)=>{state[key]=e.target.value;state.limit=24;el('llScroll').scrollTop=0;render();});
  el('llMultiSelect').addEventListener('click',()=>{state.multi=!state.multi;if(!state.multi)state.selected.clear();render();});
  el('llSelectAll').addEventListener('click',()=>{const ids=filtered().slice(0,state.limit).map((i)=>i.id);const all=ids.length&&ids.every((id)=>state.selected.has(id));ids.forEach((id)=>{if(all)state.selected.delete(id);else state.selected.add(id);});render();});
  root.querySelectorAll('[data-batch]').forEach((b)=>b.addEventListener('click',()=>{if(state.busy)return;const ids=[...state.selected];switch(b.dataset.batch){case'add':ids.map(get).filter(Boolean).forEach((item)=>addItem(item));host.toast(`已将 ${ids.length} 个模型加入本次生成。`,'success');break;case'favorite':favorite(ids,true);break;case'unfavorite':favorite(ids,false);break;case'clear':state.selected.clear();render();break;}}));
  el('llRefresh').addEventListener('click',refresh);el('llMore').addEventListener('click',()=>{state.limit+=24;render();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden){root.querySelectorAll('video').forEach((v)=>v.pause());}});
  const observer=new IntersectionObserver((entries)=>entries.forEach((entry)=>{entry.target.querySelectorAll('video').forEach((v)=>{if(!entry.isIntersecting)v.pause();else queueCover(v);});}),{root:el('llScroll')});
  const gridObserver=new MutationObserver(()=>{observer.disconnect();grid.querySelectorAll('.ll-preview').forEach((n)=>observer.observe(n));updateSelection();});gridObserver.observe(grid,{childList:true});
  document.addEventListener('click',(event)=>{root.querySelectorAll('.ll-menu[open]').forEach((m)=>{if(!m.contains(event.target))m.open=false;});});
  render();return {refresh,updateSelection,recordUsed};
}
