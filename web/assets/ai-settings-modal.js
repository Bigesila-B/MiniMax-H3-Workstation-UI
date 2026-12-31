import { createAiSettings } from './ai-settings.js?v=20261231-3';

export function createAiSettingsModal({ getSelection, onSave, toast }) {
  const dialog = document.getElementById('aiSettingsDialog');
  const content = document.getElementById('aiSettingsContent');
  const footer = document.getElementById('aiSettingsFooter');
  const triggers = Array.from(document.querySelectorAll('[data-ai-settings-section]'));
  let trigger = null;
  let editor = null, request = 0, previousOverflow = '', backdropStart = false;

  function requestClose() {
    if (!dialog.open || (editor && !editor.canClose())) return;
    dialog.close();
  }

  async function open(source = triggers[0]) {
    if (dialog.open) return;
    trigger = source;
    const section = source.dataset.aiSettingsSection || 'models';
    const current = ++request;
    previousOverflow = document.body.style.overflow;
    content.replaceChildren(); footer.replaceChildren(); footer.hidden = true;
    const loading = document.createElement('p'); loading.className = 'ai-settings-loading';
    loading.textContent = '正在读取 AI 配置…'; loading.setAttribute('role', 'status'); content.append(loading);
    dialog.showModal(); document.body.style.overflow = 'hidden'; trigger.setAttribute('aria-expanded', 'true');
    try {
      const response = await fetch('/ai-settings.html?v=20261231-3', { cache: 'no-cache' });
      if (!response.ok) throw new Error('配置界面读取失败，请重试。');
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      if (current !== request || !dialog.open) return;
      const shell = page.querySelector('.settings-shell'), confirmation = page.getElementById('deleteDialog');
      if (!shell || !confirmation) throw new Error('配置界面需要更新，请刷新工作站后重试。');
      shell.querySelector('.settings-header')?.remove();
      const saveGroup = shell.querySelector('.settings-save-group');
      if (!saveGroup) throw new Error('配置界面不完整，请刷新后重试。');
      content.replaceChildren(shell, confirmation); footer.append(saveGroup); footer.hidden = false;
      editor = createAiSettings(dialog, { embedded: true, selection: { ...getSelection(), section }, onSave, onBusy: () => toast('正在读取或保存配置，请稍候。') });
    } catch (error) {
      if (current !== request || !dialog.open) return;
      editor?.destroy(); editor = null; footer.replaceChildren(); footer.hidden = true;
      const message = document.createElement('p'); message.className = 'ai-settings-loading'; message.setAttribute('role', 'alert'); message.textContent = error.message;
      const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'button secondary'; retry.textContent = '重新打开';
      retry.addEventListener('click', () => { dialog.addEventListener('close', () => open(source), { once: true }); dialog.close(); });
      content.replaceChildren(message, retry);
    }
  }

  dialog.querySelector('[data-ai-settings-close]').addEventListener('click', requestClose);
  dialog.addEventListener('cancel', (event) => { if (event.target !== dialog) return; event.preventDefault(); requestClose(); });
  const outside = (event) => { const rect = dialog.getBoundingClientRect(); return event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom); };
  dialog.addEventListener('pointerdown', (event) => { backdropStart = outside(event); });
  dialog.addEventListener('click', (event) => { if (backdropStart && outside(event)) requestClose(); backdropStart = false; });
  dialog.addEventListener('close', (event) => {
    if (event.target !== dialog) return;
    ++request; editor?.destroy(); editor = null; content.replaceChildren(); footer.replaceChildren(); footer.hidden = true;
    document.body.style.overflow = previousOverflow;
    trigger.setAttribute('aria-expanded', 'false');
    // A delayed close event must not steal focus from the user's next input.
    if (document.activeElement === document.body || dialog.contains(document.activeElement)) trigger.focus({ preventScroll: true });
  });
  for (const button of triggers) button.addEventListener('click', () => open(button));
  return { open };
}
