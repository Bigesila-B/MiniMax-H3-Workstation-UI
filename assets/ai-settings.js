export function createAiSettings(root, options = {}) {
const $ = (id) => root.querySelector('#' + id);
const params = new URLSearchParams(options.selection || location.search);
const state = { section: params.get('section') === 'templates' ? 'templates' : 'models', data: null, selected: { models: null, templates: null }, dirty: false, busy: false, query: '' };
const fields = { modelId: 'id', modelUrl: 'url', modelApiKey: 'apiKey', modelSupportsImages: 'supportsImages', modelTemperature: 'temperature', modelMaxTokens: 'maxTokens', modelRetryCount: 'retryCount', modelTextFallback: 'textFallback', clearApiKey: 'clearApiKey', templateId: 'id', templateName: 'name', templatePrompt: 'systemPrompt' };
let tokenSequence = 0;
const active = () => state.data?.[state.section].find((item) => item.token === state.selected[state.section]);
const defaultKey = () => state.section === 'models' ? 'defaultModel' : 'defaultTemplate';
const recordName = (item) => state.section === 'models' ? item.id || '未命名模型' : item.name || '未命名模板';
const element = (tag, className, text) => { const node = document.createElement(tag); node.className = className; if (text != null) node.textContent = text; return node; };

function status(message = '') {
  $('saveState').textContent = message || (state.busy ? '正在保存…' : state.dirty ? '有未保存的修改' : state.data ? '所有修改已保存' : '正在读取…');
  $('saveState').classList.toggle('is-dirty', state.dirty && !state.busy);
  $('saveButton').disabled = !state.data || state.busy || !state.dirty;
  $('addButton').disabled = !state.data || state.busy;
  $('reloadButton').disabled = state.busy;
}
function error(message) { $('settingsError').textContent = message; $('settingsError').hidden = !message; }
function markDirty() { state.dirty = true; status(); }
async function request(options = {}) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch('/api/ai-settings', { cache: 'no-store', ...options, signal: controller.signal });
    let result; try { result = await response.json(); } catch { throw new Error('配置接口尚未就绪，请重启工作站服务后再打开此页面。'); }
    if (!response.ok) throw new Error(result.error || `请求失败（HTTP ${response.status}）`);
    if (!Array.isArray(result.models) || !Array.isArray(result.templates) || !result.revision) throw new Error('配置接口尚未就绪，请重启工作站服务后重新读取。');
    return result;
  } catch (failure) {
    if (failure.name === 'AbortError') throw new Error('配置请求超时，请检查工作站服务后重试。');
    throw failure;
  } finally { clearTimeout(timer); }
}
function adopt(data, preferences = {}) {
  for (const kind of ['models', 'templates']) {
    data[kind] = data[kind].map((item) => ({ ...item, token: ++tokenSequence, apiKey: '', clearApiKey: false }));
    const preferred = preferences[kind] || (kind === 'models' ? params.get('model') : params.get('template')) || data[kind === 'models' ? 'defaultModel' : 'defaultTemplate'];
    state.selected[kind] = (data[kind].find((item) => item.id === preferred) || data[kind][0])?.token ?? null;
  }
  state.data = data; state.dirty = false; state.query = ''; $('listSearch').value = ''; error(''); render();
}
async function load() {
  if (state.busy || (state.dirty && !confirm('重新读取会丢弃当前未保存的修改，是否继续？'))) return;
  state.busy = true; $('settingsWorkspace').setAttribute('aria-busy', 'true'); status('正在读取…');
  try { adopt(await request()); }
  catch (failure) { error(failure.message); if (!state.data) { $('emptyTitle').textContent = '暂时无法读取配置'; $('emptyDescription').textContent = '请确认工作站服务已更新，再点击“重新读取配置”。'; } }
  finally { state.busy = false; $('settingsWorkspace').setAttribute('aria-busy', 'false'); render(); }
}
function renderList() {
  const list = $('settingsList'); list.replaceChildren();
  $('modelsCount').textContent = state.data?.models.length || 0;
  $('templatesCount').textContent = state.data?.templates.length || 0;
  if (!state.data) return;
  const items = state.data[state.section].filter((item) => [item.id, item.name, state.section === 'models' ? item.url : item.systemPrompt].join(' ').toLocaleLowerCase().includes(state.query));
  for (const item of items) {
    const row = element('button', 'settings-list-item'); row.type = 'button'; row.classList.toggle('is-active', item.token === state.selected[state.section]); row.setAttribute('aria-current', item.token === state.selected[state.section] ? 'true' : 'false');
    const text = element('span', 'settings-item-text'); text.append(element('span', 'settings-item-title', recordName(item)));
    let detail = '';
    if (state.section === 'models') {
      try { detail = new URL(item.url).host; } catch { detail = '尚未填写接口地址'; }
      detail += item.clearApiKey ? ' · 将清除 Key' : item.hasApiKey || item.apiKey ? ' · Key 已设置' : ' · 未设置 Key';
    } else { detail = `${(item.systemPrompt || '').length.toLocaleString('zh-CN')} 字 · ${item.id}`; }
    text.append(element('span', 'settings-item-detail', detail)); row.append(element('span', 'settings-item-icon', state.section === 'models' ? 'AI' : 'T'), text);
    if (item.id && item.id === state.data[defaultKey()]) row.append(element('span', 'settings-default-badge', '默认'));
    row.addEventListener('click', () => { if (state.busy) return; state.selected[state.section] = item.token; render(); }); list.append(row);
  }
  if (!items.length) list.append(element('div', 'settings-list-empty', state.query ? '没有找到匹配的配置' : state.section === 'models' ? '还没有模型，点击新增开始配置。' : '还没有模板，点击新增开始编写。'));
  keepSelectionVisible();
}
function keepSelectionVisible() {
  if (!matchMedia('(max-width: 600px)').matches) return;
  const list = $('settingsList'), row = list.querySelector('.is-active'); if (!row) return;
  const bounds = list.getBoundingClientRect(), selected = row.getBoundingClientRect();
  if (selected.left < bounds.left) list.scrollLeft += selected.left - bounds.left;
  else if (selected.right > bounds.right) list.scrollLeft += selected.right - bounds.right;
}
function renderDefault() {
  const item = active(), isDefault = !!item?.id && item.id === state.data?.[defaultKey()];
  $('defaultButton').textContent = isDefault ? '✓ 默认使用' : '设为默认'; $('defaultButton').setAttribute('aria-pressed', String(isDefault));
}
function render() {
  const models = state.section === 'models';
  root.querySelectorAll('[data-section]').forEach((button) => { const selected = button.dataset.section === state.section; button.classList.toggle('is-active', selected); button.setAttribute('aria-pressed', String(selected)); });
  $('listTitle').textContent = models ? '我的模型' : '我的模板'; $('listSearch').placeholder = models ? '搜索模型' : '搜索模板'; $('addButton').setAttribute('aria-label', models ? '新增模型' : '新增模板');
  renderList(); const item = active(); $('editorForm').hidden = !item; $('editorEmpty').hidden = !!item;
  $('emptyAddButton').hidden = !state.data; $('emptyAddButton').textContent = models ? '新增模型' : '新增模板';
  if (!item) {
    if (state.data) { $('emptyTitle').textContent = models ? '连接你的第一个模型' : '写下你的第一份模板'; $('emptyDescription').textContent = models ? '支持 OpenAI 兼容的云端与本地接口。' : '把常用规则保存成模板，生成时一键选用。'; }
    status(); return;
  }
  $('editorEyebrow').textContent = models ? 'MODEL CONNECTION' : 'PROMPT TEMPLATE';
  $('editorTitle').textContent = recordName(item);
  $('editorSubtitle').textContent = models ? '填写 OpenAI 兼容接口，连接云端或本地模型。' : '用清晰的规则，定义 AI 的角色与输出方式。';
  $('modelFields').hidden = !models; $('modelFields').disabled = !models || state.busy;
  $('templateFields').hidden = models; $('templateFields').disabled = models || state.busy;
  $('duplicateButton').hidden = models; $('deleteButton').textContent = models ? '删除模型配置' : '删除模板';
  for (const [id, key] of Object.entries(fields)) {
    const input = $(id), relevant = models ? id.startsWith('model') || id === 'clearApiKey' : id.startsWith('template');
    if (!relevant) continue;
    if (input.type === 'checkbox') input.checked = !!item[key]; else input.value = item[key] ?? '';
  }
  $('modelApiKey').type = 'password'; $('toggleKeyButton').setAttribute('aria-pressed', 'false');
  $('toggleKeyButton').setAttribute('aria-label', '显示新输入的 API Key');
  $('modelApiKey').placeholder = item.hasApiKey ? '已保存，留空保留原 Key' : '填写 API Key';
  $('keyHint').textContent = item.hasApiKey ? '已有密钥不会回显；留空保留，填写新值则替换。' : '只需填写一次；保存后不会回显。';
  $('clearKeyLabel').hidden = !item.hasApiKey; $('modelApiKey').disabled = !!item.clearApiKey || state.busy;
  $('templateLength').textContent = `${(item.systemPrompt || '').length.toLocaleString('zh-CN')} 字`;
  renderDefault(); status();
}
function update(event) {
  const item = active(), input = event.target, key = fields[input.id]; if (!item || !key || state.busy) return;
  const oldId = item.id;
  item[key] = input.type === 'checkbox' ? input.checked : input.type === 'number' ? input.value === '' ? '' : Number(input.value) : input.value;
  if (key === 'id' && state.data[defaultKey()] === oldId) state.data[defaultKey()] = item.id;
  if (key === 'apiKey' && item.apiKey) { item.clearApiKey = false; $('clearApiKey').checked = false; }
  if (key === 'clearApiKey') { if (item.clearApiKey) { item.apiKey = ''; $('modelApiKey').value = ''; } $('modelApiKey').disabled = item.clearApiKey; }
  $('editorTitle').textContent = recordName(item);
  if (key === 'systemPrompt') $('templateLength').textContent = `${item.systemPrompt.length.toLocaleString('zh-CN')} 字`;
  renderList(); renderDefault(); markDirty();
}
function add(copy = false) {
  if (!state.data || state.busy) return;
  const models = state.section === 'models'; if (state.data[state.section].length >= 100) return error('每类最多 100 项配置。');
  const item = models ? { id: '', url: '', originalId: '', hasApiKey: false, apiKey: '', supportsImages: true, temperature: 0.7, maxTokens: 8192, retryCount: 2, textFallback: true, clearApiKey: false } : { id: `template-${Date.now().toString(36)}-${tokenSequence + 1}`, name: copy ? `${active()?.name || '模板'} 副本` : '', systemPrompt: copy ? active()?.systemPrompt || '' : '', originalId: '' };
  item.token = ++tokenSequence; state.data[state.section].push(item); state.selected[state.section] = item.token;
  state.query = ''; $('listSearch').value = ''; markDirty(); error(''); render(); $(models ? 'modelId' : 'templateName').focus();
}
function validate() {
  for (const kind of ['models', 'templates']) {
    const ids = new Set();
    for (const item of state.data[kind]) {
      let message = '', field = '';
      const id = item.id.trim();
      if (!id || /[\x00-\x1f]/.test(id)) { message = kind === 'models' ? '请填写有效的模型 ID。' : '请填写有效的模板 ID。'; field = kind === 'models' ? 'modelId' : 'templateId'; }
      else if (ids.has(id.toLocaleLowerCase())) { message = kind === 'models' ? '模型 ID 不能重复。' : '模板 ID 不能重复。'; field = kind === 'models' ? 'modelId' : 'templateId'; }
      ids.add(id.toLocaleLowerCase());
      if (!message && kind === 'models') {
        try { const url = new URL(item.url); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error(); } catch { message = '请填写有效的 HTTP 或 HTTPS 接口地址。'; field = 'modelUrl'; }
        for (const [key, min, max, integer, label, input] of [['temperature',0,2,false,'温度','modelTemperature'],['maxTokens',1,262144,true,'最大输出 Token 数','modelMaxTokens'],['retryCount',0,5,true,'重试次数','modelRetryCount']]) {
          if (message) break; const value = item[key]; if (value === '' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) { message = `${label}需在 ${min} 至 ${max} 之间${integer ? '，并且是整数' : ''}。`; field = input; }
        }
      }
      if (!message && kind === 'templates' && !item.name.trim()) { message = '请填写模板名称。'; field = 'templateName'; }
      if (message) {
        state.section = kind; state.selected[kind] = item.token; state.query = ''; $('listSearch').value = ''; render();
        const input = $(field); if (input.closest('details')) input.closest('details').open = true; input.focus(); error(message); return false;
      }
    }
  }
  return true;
}
function notify() {
  // Only a change marker is shared between tabs, never credentials or template contents.
  try { localStorage.setItem('h3ui-ai-config-changed', `${Date.now()}-${Math.random()}`); } catch {}
  try { const channel = new BroadcastChannel('h3ui-ai-config'); channel.postMessage({ type: 'saved' }); channel.close(); } catch {}
  options.onSave?.();
}
async function save() {
  if (!state.data || !state.dirty || state.busy || !validate()) return;
  const preferences = { models: state.data.models.find((i) => i.token === state.selected.models)?.id.trim(), templates: state.data.templates.find((i) => i.token === state.selected.templates)?.id.trim() };
  const payload = {
    revision: state.data.revision, defaultModel: state.data.defaultModel.trim(), defaultTemplate: state.data.defaultTemplate.trim(),
    models: state.data.models.map(({ token, hasApiKey, ...item }) => ({ ...item, id: item.id.trim() })),
    templates: state.data.templates.map(({ token, apiKey, clearApiKey, ...item }) => ({ ...item, id: item.id.trim() })),
  };
  state.busy = true; error(''); $('editorForm').inert = true; $('settingsWorkspace').setAttribute('aria-busy', 'true'); status();
  try {
    const data = await request({ method: 'POST', headers: { 'Content-Type': 'application/json', 'X-H3UI-Config': '1' }, body: JSON.stringify(payload) });
    adopt(data, preferences); notify();
  } catch (failure) { error(failure.message); }
  finally { state.busy = false; $('editorForm').inert = false; $('settingsWorkspace').setAttribute('aria-busy', 'false'); render(); }
}
$('saveButton').addEventListener('click', save);
$('reloadButton').addEventListener('click', load);
$('editorForm').addEventListener('submit', (event) => { event.preventDefault(); save(); });
$('editorForm').addEventListener('input', update);
root.querySelectorAll('[data-section]').forEach((button) => button.addEventListener('click', () => { if (state.busy) return; state.section = button.dataset.section; state.query = ''; $('listSearch').value = ''; if (!options.embedded) { const next = new URL(location.href); next.searchParams.set('section', state.section); history.replaceState(null, '', next); } render(); }));
$('listSearch').addEventListener('input', () => { state.query = $('listSearch').value.trim().toLocaleLowerCase(); renderList(); });
$('addButton').addEventListener('click', () => add()); $('emptyAddButton').addEventListener('click', () => add());
$('duplicateButton').addEventListener('click', () => add(true));
$('defaultButton').addEventListener('click', () => {
  if (state.busy) return; const item = active(); if (!item) return;
  if (!item.id.trim()) { error('请先填写 ID，再设为默认。'); $(state.section === 'models' ? 'modelId' : 'templateId').focus(); return; }
  state.data[defaultKey()] = item.id; markDirty(); renderDefault(); renderList();
});
$('toggleKeyButton').addEventListener('click', () => { const show = $('modelApiKey').type === 'password'; $('modelApiKey').type = show ? 'text' : 'password'; $('toggleKeyButton').setAttribute('aria-pressed', String(show)); $('toggleKeyButton').setAttribute('aria-label', show ? '隐藏新输入的 API Key' : '显示新输入的 API Key'); });
$('deleteButton').addEventListener('click', () => {
  if (state.busy || !active()) return;
  $('deleteDialogTitle').textContent = state.section === 'models' ? '删除模型配置' : '删除提示词模板';
  $('deleteDialogDescription').textContent = `将删除“${recordName(active())}”。点击保存配置后生效。`;
  $('deleteDialog').showModal(); $('cancelDeleteButton').focus();
});
$('cancelDeleteButton').addEventListener('click', () => $('deleteDialog').close());
$('confirmDeleteButton').addEventListener('click', () => {
  if (state.busy) return; const item = active(); if (!item) return;
  const index = state.data[state.section].indexOf(item); state.data[state.section].splice(index, 1);
  if (state.data[defaultKey()] === item.id) state.data[defaultKey()] = state.data[state.section][0]?.id || '';
  state.selected[state.section] = state.data[state.section][Math.min(index, state.data[state.section].length - 1)]?.token ?? null;
  $('deleteDialog').close(); markDirty(); render();
});
const beforeUnload = (event) => { if (state.dirty || state.busy) { event.preventDefault(); event.returnValue = ''; } };
const keydown = (event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); save(); } };
window.addEventListener('beforeunload', beforeUnload);
root.addEventListener('keydown', keydown);
window.addEventListener('resize', keepSelectionVisible);
render(); load();
return {
  canClose() {
    if (state.busy) { options.onBusy?.(); return false; }
    return !state.dirty || confirm('还有未保存的修改，关闭会丢弃这些修改，是否继续？');
  },
  destroy() {
    window.removeEventListener('beforeunload', beforeUnload);
    root.removeEventListener('keydown', keydown);
    window.removeEventListener('resize', keepSelectionVisible);
    state.data = null;
  },
};
}

if (location.pathname === '/ai-settings.html') createAiSettings(document);
