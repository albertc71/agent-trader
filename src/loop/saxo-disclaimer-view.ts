import type { DisclaimerNotice } from '../broker/adapters/saxo/disclaimer-review.ts';

export type DisclaimerDecision = (action: 'accept' | 'dismiss', input: Record<string, unknown>) => Promise<void>;

// Shared by Electron and the local dashboard. The template is inert; only approved elements and
// text are copied out, never scripts, active links, styling, attributes or embedded resources.
export function renderSaxoDisclaimer(root: HTMLElement, notice: DisclaimerNotice, engine: string, decide: DisclaimerDecision, receipt: (message: string) => void, closed?: () => void) {
  const doc = root.ownerDocument;
  const dialog = doc.createElement('dialog');
  dialog.className = 'saxo-disclaimer';
  const title = doc.createElement('h2');
  title.textContent = notice.title;
  title.id = `saxo-disclaimer-${notice.id}`;
  dialog.setAttribute('aria-labelledby', title.id);
  const identity = doc.createElement('p');
  identity.textContent = engine;
  const body = doc.createElement('div');
  body.className = 'saxo-disclaimer-text';
  body.tabIndex = 0;
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', 'Saxo disclaimer text');
  body.style.cssText = 'max-height: 34vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;';
  const template = doc.createElement('template');
  template.innerHTML = notice.body;
  const permitted = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'DIV', 'BR', 'OL', 'UL', 'LI', 'STRONG', 'EM', 'B', 'I', 'TABLE', 'TBODY', 'THEAD', 'TR', 'TH', 'TD', 'BLOCKQUOTE']);
  const excluded = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IFRAME', 'OBJECT', 'SVG', 'MATH', 'NOSCRIPT']);
  function copy(container: Node, source: Node) {
    for (const node of source.childNodes) {
      if (node.nodeType === 3) container.appendChild(doc.createTextNode(node.textContent ?? ''));
      if (node.nodeType !== 1 || excluded.has(node.nodeName)) continue;
      if (permitted.has(node.nodeName)) {
        const next = doc.createElement(node.nodeName.toLowerCase());
        copy(next, node);
        container.appendChild(next);
      } else copy(container, node);
    }
  }
  copy(body, template.content);
  const hint = doc.createElement('p');
  hint.setAttribute('role', 'status');
  const error = doc.createElement('p');
  error.setAttribute('role', 'alert');
  const form = doc.createElement('form');
  const checks: HTMLInputElement[] = [];
  let text: { input: HTMLInputElement; expected: string } | null = null;
  const writable = notice.acceptLabel !== null && !notice.blocking && Boolean(body.textContent?.trim()) &&
    notice.conditions.every(condition => Boolean(condition.label.trim()));
  for (const condition of writable ? notice.conditions : []) {
    const label = doc.createElement('label');
    const input = doc.createElement('input');
    label.className = 'saxo-disclaimer-condition';
    if (condition.type === 'Checkbox') {
      input.type = 'checkbox';
      checks.push(input);
      label.append(input, doc.createTextNode(` ${condition.label}`));
    } else {
      input.type = 'text';
      input.autocomplete = 'off';
      input.maxLength = 1024;
      text = { input, expected: condition.text };
      label.append(doc.createTextNode(`${condition.label} — Type: ${condition.text}`), input);
    }
    form.append(label);
  }
  const buttons = doc.createElement('div');
  buttons.className = 'saxo-disclaimer-buttons';
  const close = doc.createElement('button');
  close.type = 'button';
  close.textContent = 'Dismiss';
  buttons.append(close);
  const accept = doc.createElement('button');
  accept.type = 'button';
  accept.className = 'saxo-disclaimer-accept';
  accept.textContent = notice.acceptLabel;
  if (writable) { accept.disabled = true; buttons.append(accept); }
  form.append(buttons);
  dialog.append(title, identity, body, hint, error, form);
  root.replaceChildren(dialog);

  let rendered = false;
  let readToEnd = false;
  let busy = false;
  let attempted = false;
  function update() {
    if (rendered && body.scrollHeight - body.scrollTop - body.clientHeight <= 1) readToEnd = true;
    if (writable) {
      accept.disabled = busy || !readToEnd || checks.some(check => !check.checked) || !!text && text.input.value !== text.expected;
      const message = readToEnd ? 'Complete the required conditions, then choose whether to accept.' : 'Scroll to the bottom before accepting.';
      if (hint.textContent !== message) hint.textContent = message;
    } else hint.textContent = notice.blocking ? 'Saxo blocked this order. This notice cannot be accepted.' : 'This notice is read only. No response can be sent.';
  }
  async function answer(action: 'accept' | 'dismiss') {
    update();
    if (action === 'dismiss') {
      if (busy) receipt('Review closed. Saxo has not yet confirmed the response.');
      else if (!attempted) receipt('Review closed.');
      dialog.close();
      if (!busy) await decide('dismiss', { id: notice.id }).catch(() => undefined);
      return;
    }
    if (busy || !writable || accept.disabled) return;
    busy = true;
    attempted = true;
    error.textContent = '';
    update();
    try {
      await decide('accept', { id: notice.id, confirm: 'accept', readToEnd,
        checks: checks.map(check => check.checked), ...(text ? { userInput: text.input.value } : {}) });
      receipt('Saxo recorded your response. No order was sent again.');
      if (dialog.open) dialog.close();
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      receipt(`Saxo did not confirm the response: ${message}`);
      error.textContent = message;
    } finally { busy = false; update(); }
  }
  form.addEventListener('submit', event => event.preventDefault());
  form.addEventListener('input', update);
  body.addEventListener('scroll', update);
  dialog.addEventListener('close', () => closed?.());
  dialog.addEventListener('cancel', event => { event.preventDefault(); void answer('dismiss'); });
  close.addEventListener('click', () => { void answer('dismiss'); });
  accept.addEventListener('click', () => { void answer('accept'); });
  dialog.showModal();
  body.focus();
  requestAnimationFrame(() => { if (dialog.isConnected) { rendered = true; update(); } });
}

export function saxoDisclaimerPage(token: string, engine: 'sim' | 'live', recorded: boolean): string {
  const identity = `Saxo ${engine === 'sim' ? 'Sim' : 'Live'}${recorded ? ' · Recorded replay' : ''}`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review Saxo disclaimers</title>
<style>
:root{color-scheme:light dark;font:16px/1.5 system-ui}body{max-width:50rem;margin:2rem auto;padding:0 1rem}
button,input{font:inherit} button{padding:0.35rem 0.65rem} h1,h2{line-height:1.25}
.saxo-disclaimer{max-width:min(40rem,85vw);width:100%;border:1px solid GrayText;border-radius:0.6rem;padding:1.25rem}
.saxo-disclaimer::backdrop{background:#0008}.saxo-disclaimer-text{border:1px solid GrayText;padding:0.8rem}
.saxo-disclaimer-condition{display:block;margin:0.6rem 0}.saxo-disclaimer-condition input[type=text]{display:block;width:100%;box-sizing:border-box}
.saxo-disclaimer-buttons{display:flex;justify-content:flex-end;gap:0.5rem} [role=alert]{color:#bc3526}
</style>
<body><main><a href="/">Return to the engine dashboard</a><h1>Review Saxo disclaimers</h1>
<p>${identity}</p>
<p>Accepting a disclaimer does not retry the order. Saxo may ask you to review it again on a new order.</p>
<p id="receipt" role="status"></p><ul id="notices"></ul><div id="review"></div></main>
<script nonce="${token}">
const renderSaxoDisclaimer = (${renderSaxoDisclaimer.toString()});
const list = document.getElementById('notices');
const review = document.getElementById('review');
const receipt = document.getElementById('receipt');
let firstRead = true;
async function refresh() {
  if (review.querySelector('dialog[open]')) return;
  try {
    const response = await fetch('/api/saxo-disclaimers', { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not read Saxo disclaimers.');
    const items = await response.json();
    if (review.querySelector('dialog[open]')) return;
    if (firstRead || items.map(item => item.id).join(',') !== list.dataset.ids) {
      firstRead = false;
      list.dataset.ids = items.map(item => item.id).join(',');
      list.replaceChildren();
      if (!items.length) {
        const empty = document.createElement('li');
        empty.textContent = 'No Saxo disclaimers are waiting.';
        list.append(empty);
      }
      for (const item of items) {
        const entry = document.createElement('li');
        const button = document.createElement('button');
        button.textContent = 'Review ' + item.title;
        button.addEventListener('click', () => renderSaxoDisclaimer(review, item, ${JSON.stringify(identity)}, async (action, input) => {
          const result = await fetch('/api/saxo-disclaimers', { method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': ${JSON.stringify(token)} },
            body: JSON.stringify({ ...input, action }) });
          if (!result.ok) throw new Error((await result.json()).error);
          entry.remove();
          list.dataset.ids = '';
          firstRead = true;
        }, message => { receipt.textContent = message; }));
        entry.append(button);
        list.append(entry);
      }
    }
  } catch { if (!receipt.textContent) receipt.textContent = 'Could not read Saxo disclaimers.'; }
}
void refresh();
setInterval(refresh, 2000);
</script></body></html>`;
}
