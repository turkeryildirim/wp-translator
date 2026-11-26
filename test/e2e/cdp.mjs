// Minimal Chrome DevTools Protocol driver (no dependencies).
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
export async function launch(dir, port = 9333) {
  const chrome = spawn(process.env.CHROME_BIN ?? 'google-chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}/chrome`,
    '--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions',
    '--window-size=1500,1000', 'about:blank'], { stdio: 'ignore' });
  let targets;
  for (let i = 0; i < 50; i += 1) {
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const pending = new Map(); const problems = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') problems.push('EXC ' + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 300));
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) problems.push(`CONSOLE.${m.params.type} ` + m.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300));
    if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) problems.push(`HTTP ${m.params.response.status} ${m.params.response.url}`);
    if (m.method === 'Network.requestWillBeSent' && !m.params.request.url.startsWith('http://127.0.0.1') && !m.params.request.url.startsWith('data:') && !m.params.request.url.startsWith('about:') && !m.params.request.url.startsWith('blob:')) problems.push(`EXTERNAL ${m.params.request.url}`);
  };
  const send = (method, params = {}) => new Promise((r) => { id += 1; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  for (const d of ['Runtime', 'Page', 'Network']) await send(`${d}.enable`);
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error('eval: ' + (r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text));
    return r.result.result.value;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__dialogs = []; window.confirm = (t) => { window.__dialogs.push('confirm: ' + t); return true; };
    window.alert = (t) => { window.__dialogs.push('alert: ' + t); }; window.prompt = (t, d) => { window.__dialogs.push('prompt: ' + t); return d ?? 'x'; };
    window.__vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    window.__txt = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || el.title || '').replace(/\\s+/g, ' ').trim();
    window.__click = (text, sel = 'button, a, .nav-item, [role=tab], label, summary') => {
      const els = [...document.querySelectorAll(sel)].filter(__vis);
      const el = els.find((e) => __txt(e) === text) ?? els.find((e) => __txt(e).includes(text));
      if (!el) return 'NOT FOUND: ' + text; if (el.disabled) return 'DISABLED: ' + text; el.click(); return 'ok';
    };
    window.__type = (sel, value, nth = 0) => {
      const el = [...document.querySelectorAll(sel)].filter(__vis)[nth]; if (!el) return 'NOT FOUND: ' + sel;
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); if (el.tagName !== 'SELECT') el.dispatchEvent(new Event('change', { bubbles: true })); return 'ok';
    };
    window.__controls = () => ({
      buttons: [...new Set([...document.querySelectorAll('main button, .content button, button')].filter(__vis).map((b) => __txt(b) + (b.disabled ? ' [disabled]' : '')).filter(Boolean))],
      selects: [...document.querySelectorAll('select')].filter(__vis).map((s) => [...s.options].map((o) => o.text.trim()).join(' | ')),
      inputs: [...document.querySelectorAll('input, textarea')].filter(__vis).map((i) => (i.type || 'textarea') + ':' + (i.placeholder || i.getAttribute('aria-label') || i.closest('label')?.innerText?.trim() || '')).filter((x, i, a) => a.indexOf(x) === i),
      headers: [...document.querySelectorAll('th')].filter(__vis).map(__txt).filter(Boolean),
      toasts: [...document.querySelectorAll('.toast, .notice, [role=alert], [role=status]')].filter(__vis).map(__txt).filter(Boolean),
    });` });
  return {
    send, ev, sleep, problems,
    goto: async (url) => { await send('Page.navigate', { url }); await sleep(1200); },
    click: async (text, sel) => { const r = await ev(`__click(${JSON.stringify(text)}${sel ? ',' + JSON.stringify(sel) : ''})`); await sleep(500); return r; },
    type: async (sel, value, nth = 0) => { const r = await ev(`__type(${JSON.stringify(sel)}, ${JSON.stringify(value)}, ${nth})`); await sleep(500); return r; },
    controls: () => ev('__controls()'),
    dialogs: () => ev('window.__dialogs.splice(0)'),
    shot: async (file) => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(file, Buffer.from(r.result.data, 'base64')); },
    close: () => { ws.close(); chrome.kill(); },
  };
}
