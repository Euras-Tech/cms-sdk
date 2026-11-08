// Visual editor bridge (contract: docs/plan-visual-editor.md). Sites inline `editorBridgeScript` in preview
// mode only; it talks to the admin (parent window) with postMessage. `bridge` is stringified, so it must stay
// self-contained (no imports, no outer references): everything it needs comes in as arguments.

/**
 * Text value sent to the admin for an edited element. Source whitespace is collapsed like the browser renders it;
 * multiline keeps one line per paragraph (blank lines collapsed), single line becomes one line.
 */
export function cmsValue(text: string, multiline: boolean): string {
  const lines = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim());
  return multiline ? lines.filter(Boolean).join('\n') : lines.join(' ').trim();
}

/** `data-cms` attribute value for a site element, or undefined outside preview (attribute then not rendered). */
export const cmsKey = (preview: unknown, key: string): string | undefined => (preview ? key : undefined);

type Msg = { source?: string; type?: string; on?: boolean; key?: string; value?: string; url?: string; items?: { url?: string }[] };

function bridge(w: Window & typeof globalThis, value: typeof cmsValue): void {
  const S = 'asenfar-cms';
  const d = w.document;
  const parent = w.parent;
  if (!parent || parent === w || (w as unknown as { __asenfarBridge?: boolean }).__asenfarBridge) return;
  (w as unknown as { __asenfarBridge?: boolean }).__asenfarBridge = true;

  let origin: string | null = null;
  let editing = false;
  const SEL = '[data-cms],[data-cms-media]';
  const post = (m: Record<string, unknown>) => parent.postMessage({ source: S, ...m }, origin ?? '*');
  const all = (attr: string, key: string) =>
    Array.prototype.filter.call(d.querySelectorAll('[' + attr + ']'), (el: Element) => el.getAttribute(attr) === key) as HTMLElement[];
  const multi = (el: Element) => el.hasAttribute('data-cms-multiline');
  // Raw text with line breaks from <br>/blocks. Not innerText: it applies CSS text-transform (uppercase titles).
  const textOf = (n: Node): string => {
    let s = '';
    n.childNodes.forEach((c) => {
      if (c.nodeType === 3) s += c.nodeValue;
      else if (c.nodeName === 'BR') s += '\n';
      else if (c.nodeType === 1) {
        const nl = /^(P|DIV|LI|H[1-6])$/.test(c.nodeName) ? '\n' : '';
        s += nl + textOf(c) + nl;
      }
    });
    return s;
  };

  function setText(el: HTMLElement, v: string) {
    if (multi(el) && el.querySelector('p')) {
      el.replaceChildren(
        ...v.split('\n').filter((t) => t.trim()).map((t) => {
          const p = d.createElement('p');
          p.textContent = t;
          return p;
        }),
      );
    } else if (multi(el)) el.innerText = v;
    else el.textContent = v;
  }

  function stopEditing(el: Element) {
    el.removeAttribute('contenteditable');
  }

  function setMode(on: boolean) {
    editing = on;
    d.documentElement.toggleAttribute('data-cms-editing', on);
    if (!on) d.querySelectorAll('[data-cms][contenteditable]').forEach(stopEditing);
  }

  // Text key → value typed here or set by the admin. Re-applied when the site re-renders it (island hydration
  // resets SSR text to its props, so pending edits re-sent on cms:ready would otherwise revert).
  const texts = new Map<string, string>();
  function applyTexts() {
    texts.forEach((v, k) => {
      for (const el of all('data-cms', k)) if (el !== d.activeElement && value(textOf(el), multi(el)) !== v) setText(el, v);
    });
  }

  // Media key → url set by the admin. Re-applied to elements the site renders later (carousel slides).
  const overrides = new Map<string, string>();
  const arrays = new Map<string, { url?: string }[]>(); // array key → items from cms:set-array
  const urlFor = (k: string): string | undefined => {
    if (overrides.has(k)) return overrides.get(k);
    for (const [ak, items] of arrays) {
      if (!k.startsWith(ak + '.')) continue;
      const url = items[Number(k.slice(ak.length + 1).split('.')[0])]?.url;
      if (typeof url === 'string' && url) return url;
    }
  };
  function applyMedia(el: HTMLElement, url: string) {
    if (el.tagName === 'IMG') {
      el.removeAttribute('srcset');
      if ((el as HTMLImageElement).getAttribute('src') !== url) (el as HTMLImageElement).src = url;
    } else el.style.backgroundImage = 'url("' + url.replace(/"/g, '%22') + '")';
  }

  // Arrays (carousels): a persistent chip "Carrousel · N images — Gérer" inside the marked element.
  const chipText = (el: Element) => {
    const n = el.getAttribute('data-cms-array-count');
    const label = el.getAttribute('data-cms-array-label') || 'Liste';
    return '\u{1F5BC} ' + label + (n === null ? '' : ' · ' + n + ' image' + (n === '1' ? '' : 's')) + ' — Gérer';
  };
  const chipOf = new WeakMap<Element, HTMLElement>();
  function chips() {
    d.querySelectorAll('[data-cms-array]').forEach((el) => {
      let chip = chipOf.get(el);
      if (!chip || chip.parentNode !== el) {
        if (w.getComputedStyle && w.getComputedStyle(el).position === 'static') (el as HTMLElement).style.position = 'relative';
        chip = d.createElement('button');
        chip.setAttribute('type', 'button');
        chip.setAttribute('data-cms-chip', '');
        chipOf.set(el, chip);
        el.appendChild(chip);
      }
      const t = chipText(el);
      if (chip.textContent !== t) chip.textContent = t;
    });
  }

  // Hover badge over the media under the cursor. pointer-events:none: the click lands on the media itself.
  const badge = d.createElement('div');
  badge.setAttribute('data-cms-badge', '');
  badge.textContent = '\u{1F4F7} Remplacer l’image';
  function showBadge(el: HTMLElement | null) {
    if (!el || !editing || !el.getBoundingClientRect) return void badge.removeAttribute('data-show');
    const r = el.getBoundingClientRect();
    const vw = w.innerWidth, vh = w.innerHeight;
    badge.style.left = (Math.max(r.left, 0) + Math.min(r.right, vw)) / 2 + 'px';
    badge.style.top = (Math.max(r.top, 0) + Math.min(r.bottom, vh)) / 2 + 'px';
    badge.setAttribute('data-show', '');
  }

  const E = 'html[data-cms-editing] ';
  const style = d.createElement('style');
  style.textContent =
    E + '[data-cms],' + E + '[data-cms-media]{pointer-events:auto;cursor:text}' +
    E + '[data-cms-media]{cursor:pointer;outline:2px dashed rgba(59,68,240,.75);outline-offset:-3px}' +
    E + '[data-cms]:hover{outline:2px dashed #3b44f0;outline-offset:2px}' +
    E + '[data-cms-media]:hover{outline:3px solid #3b44f0;outline-offset:-3px}' +
    E + '[data-cms][contenteditable]{outline:2px solid #3b44f0;outline-offset:2px}' +
    '[data-cms-chip],[data-cms-badge]{display:none;font:600 13px/1 Geist,system-ui,-apple-system,sans-serif;letter-spacing:0;text-transform:none;white-space:nowrap}' +
    E + '[data-cms-chip]{display:flex;align-items:center;gap:6px;position:absolute;right:16px;bottom:16px;z-index:2147483000;' +
    'padding:10px 14px;border:0;border-radius:999px;background:#3b44f0;color:#fff;cursor:pointer;pointer-events:auto;' +
    'box-shadow:0 0 0 3px rgba(255,255,255,.9),0 8px 24px rgba(0,0,0,.35)}' +
    E + '[data-cms-chip]:hover{background:#2c34d6}' +
    E + '[data-cms-badge][data-show]{display:block;position:fixed;z-index:2147483001;transform:translate(-50%,-50%);pointer-events:none;' +
    'padding:10px 16px;border-radius:999px;background:rgba(255,255,255,.96);color:#14151a;box-shadow:0 8px 24px rgba(0,0,0,.35)}';
  d.head.appendChild(style);
  d.body?.appendChild(badge);

  // Capture phase on window: runs before the page's own handlers, so links/buttons/labels don't act in edit mode.
  w.addEventListener(
    'click',
    (e) => {
      if (!editing) return;
      const el = (e.target as Element | null)?.closest?.(SEL + ',[data-cms-chip]') as HTMLElement | null;
      if (!el) return;
      e.preventDefault();
      e.stopPropagation();
      if (el.hasAttribute('data-cms-chip')) {
        post({ type: 'cms:edit-array', key: (el.parentNode as Element).getAttribute('data-cms-array') });
      } else if (el.hasAttribute('data-cms')) {
        if (el.getAttribute('contenteditable') === null) {
          el.contentEditable = 'plaintext-only';
          if (el.contentEditable !== 'plaintext-only') el.contentEditable = 'true';
        }
        el.focus();
      } else post({ type: 'cms:pick-media', key: el.getAttribute('data-cms-media') });
    },
    true,
  );

  w.addEventListener(
    'keydown',
    (e) => {
      const el = e.target as HTMLElement;
      if (e.key === 'Enter' && el.hasAttribute?.('data-cms') && el.isContentEditable && !multi(el)) {
        e.preventDefault();
        el.blur();
      }
    },
    true,
  );

  w.addEventListener('focusout', (e) => {
    const el = e.target as HTMLElement;
    if (el.hasAttribute?.('data-cms')) stopEditing(el);
  });

  w.addEventListener('input', (e) => {
    const el = e.target as HTMLElement;
    const key = el.getAttribute?.('data-cms');
    if (!key || !editing) return;
    const v = value(textOf(el), multi(el));
    texts.set(key, v);
    for (const other of all('data-cms', key)) if (other !== el) setText(other, v);
    post({ type: 'cms:change', key, value: v });
  });

  w.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== parent) return;
    const m = e.data as Msg;
    if (!m || m.source !== S) return;
    if (origin === null) {
      if (m.type !== 'cms:edit-mode') return;
      origin = e.origin;
    } else if (e.origin !== origin) return;
    if (m.type === 'cms:edit-mode') setMode(!!m.on);
    else if (m.type === 'cms:set-text' && m.key && typeof m.value === 'string') {
      texts.set(m.key, m.value);
      applyTexts();
    } else if (m.type === 'cms:set-media' && m.key && typeof m.url === 'string') {
      overrides.set(m.key, m.url);
      for (const el of all('data-cms-media', m.key)) applyMedia(el, m.url);
    } else if (m.type === 'cms:set-array' && m.key && Array.isArray(m.items)) {
      // Whole array replaced. Item i's url goes to the media keyed `<key>.<i>.…`; the site may re-render the list
      // itself by handling the cancelable `cms:set-array` DOM event (preventDefault = handled). Otherwise the page
      // can only follow if the length is unchanged; `live:false` tells the admin to save + reload.
      const key = m.key;
      const items = m.items;
      for (const k of [...overrides.keys()]) if (k.startsWith(key + '.')) overrides.delete(k);
      const els = all('data-cms-array', key);
      let handled = false;
      let same = true;
      for (const el of els) {
        same = same && el.getAttribute('data-cms-array-count') === String(items.length);
        const ev = new w.CustomEvent('cms:set-array', { cancelable: true, detail: { key, items } });
        if (!el.dispatchEvent(ev)) handled = true;
        el.setAttribute('data-cms-array-count', String(items.length));
      }
      arrays.set(key, items);
      d.querySelectorAll('[data-cms-media]').forEach((el) => {
        const url = urlFor(el.getAttribute('data-cms-media')!);
        if (url) applyMedia(el as HTMLElement, url);
      });
      chips();
      post({ type: 'cms:array-applied', key, live: handled || (same && els.length > 0) });
    }
  });

  // Newly rendered nodes (carousel slide change, island re-render): pending media urls and chips stay applied.
  if (w.MutationObserver) {
    new w.MutationObserver((records) => {
      for (const r of records)
        r.addedNodes.forEach((n) => {
          if (n.nodeType !== 1) return;
          const el = n as HTMLElement;
          [el, ...Array.prototype.slice.call(el.querySelectorAll('[data-cms-media]'))].forEach((x: HTMLElement) => {
            const url = urlFor(x.getAttribute('data-cms-media') ?? '');
            if (url) applyMedia(x, url);
          });
        });
      applyTexts();
      chips();
    }).observe(d.documentElement, { childList: true, subtree: true, characterData: true });
  }

  w.addEventListener('mouseover', (e) => showBadge((e.target as Element | null)?.closest?.('[data-cms-media]') as HTMLElement | null));
  w.addEventListener('scroll', () => showBadge(null), true);

  function ready() {
    const keys = new Set<string>();
    d.querySelectorAll(SEL + ',[data-cms-array]').forEach((el) => {
      const k = el.getAttribute('data-cms') ?? el.getAttribute('data-cms-media') ?? el.getAttribute('data-cms-array');
      if (k) keys.add(k);
    });
    if (!badge.parentNode) d.body?.appendChild(badge);
    chips();
    post({ type: 'cms:ready', path: w.location.pathname, title: d.title, keys: [...keys] });
  }
  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', ready);
  else ready();
}

/** Plain-JS IIFE to inline in a `<script>` on preview pages only. */
export const editorBridgeScript = `(${bridge.toString()})(window, ${cmsValue.toString()});`;
