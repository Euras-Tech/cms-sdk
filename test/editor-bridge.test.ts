import { describe, expect, it, vi } from 'vitest';
import { cmsKey, cmsValue, editorBridgeScript } from '../src/editor-bridge.js';

// No DOM library in the workspace: a tiny fake covering exactly what the bridge touches.
class El {
  attrs = new Map<string, string>();
  textContent = '';
  style: Record<string, string> = {};
  src = '';
  parent: El | null = null;
  nodeType = 1;
  children: El[] = [];
  events: { type: string; detail: unknown }[] = [];
  handle = false;
  get parentNode() { return this.parent; }
  appendChild(c: El) { c.parent = this; this.children.push(c); this.doc.els.push(c); return c; }
  dispatchEvent(ev: { type: string; detail: unknown; defaultPrevented?: boolean }) {
    this.events.push(ev);
    return !this.handle;
  }
  querySelectorAll(sel: string) { return this.children.filter((c) => this.doc.match(c, sel)); }
  constructor(public tagName: string, private doc: FakeDoc, attrs: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  get childNodes() { return [{ nodeType: 3, nodeValue: this.textContent, nodeName: '#text' }]; }
  get innerText() { return this.textContent; }
  set innerText(v: string) { this.textContent = v; }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  removeAttribute(k: string) { this.attrs.delete(k); }
  toggleAttribute(k: string, on: boolean) { if (on) this.attrs.set(k, ''); else this.attrs.delete(k); }
  set contentEditable(v: string) { this.attrs.set('contenteditable', v); }
  get contentEditable() { return this.attrs.get('contenteditable') ?? 'inherit'; }
  get isContentEditable() { return this.attrs.has('contenteditable'); }
  matches(sel: string) { return this.doc.match(this, sel); }
  closest(sel: string): El | null { return this.matches(sel) ? this : (this.parent?.closest(sel) ?? null); }
  querySelector() { return null; }
  focus() { this.doc.activeElement = this; }
  blur() { this.doc.activeElement = null; }
  replaceChildren() {}
}
class FakeDoc {
  els: El[] = [];
  activeElement: El | null = null;
  readyState = 'complete';
  title = 'Page';
  head = { appendChild: vi.fn() };
  body = { appendChild: vi.fn() };
  documentElement = new El('HTML', this);
  match(el: El, sel: string) {
    return sel.split(',').some((s) => [...s.matchAll(/\[([\w-]+)\]/g)].every(([, a]) => el.hasAttribute(a)));
  }
  querySelectorAll(sel: string) { return this.els.filter((e) => this.match(e, sel)); }
  createElement(tag: string) { return new El(tag.toUpperCase(), this); }
  add(tag: string, attrs: Record<string, string>, text = '') {
    const el = new El(tag, this, attrs);
    el.textContent = text;
    this.els.push(el);
    return el;
  }
}

function setup() {
  const doc = new FakeDoc();
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const parent = { postMessage: vi.fn() };
  const observers: ((r: unknown[]) => void)[] = [];
  const win = {
    document: doc,
    CustomEvent: class { constructor(public type: string, o: { detail: unknown }) { Object.assign(this, o); } },
    MutationObserver: class {
      constructor(f: (r: unknown[]) => void) { observers.push(f); }
      observe() {}
    },
    parent,
    location: { pathname: '/agenda/' },
    addEventListener: (t: string, f: (e: unknown) => void) => (listeners[t] ??= []).push(f),
  };
  const fire = (type: string, e: Record<string, unknown>) => {
    const ev = { preventDefault: vi.fn(), stopPropagation: vi.fn(), ...e };
    for (const f of listeners[type] ?? []) f(ev);
    return ev;
  };
  const title = doc.add('H1', { 'data-cms': 'agenda:_:title' }, 'AGENDA');
  const twin = doc.add('SPAN', { 'data-cms': 'agenda:_:title' }, 'AGENDA');
  const img = doc.add('IMG', { 'data-cms-media': 'events:abc:poster' });
  const plain = doc.add('A', { href: '/x' });
  const start = () => new Function('window', editorBridgeScript)(win);
  const mutate = (added: El) => observers.forEach((f) => f([{ addedNodes: [added] }]));
  return { doc, win, parent, fire, title, twin, img, plain, start, mutate };
}

const ADMIN = 'http://admin.test';

describe('editor bridge', () => {
  it('posts cms:ready with the page keys, then talks only to the locked admin origin', () => {
    const t = setup();
    t.start();
    expect(t.parent.postMessage).toHaveBeenCalledWith(
      { source: 'asenfar-cms', type: 'cms:ready', path: '/agenda/', title: 'Page', keys: ['agenda:_:title', 'events:abc:poster'] },
      '*',
    );
    // Not from parent, or not edit-mode first: ignored.
    t.fire('message', { source: {}, origin: ADMIN, data: { source: 'asenfar-cms', type: 'cms:edit-mode', on: true } });
    t.fire('message', { source: t.parent, origin: ADMIN, data: { source: 'asenfar-cms', type: 'cms:set-text', key: 'agenda:_:title', value: 'X' } });
    expect(t.title.textContent).toBe('AGENDA');

    t.fire('message', { source: t.parent, origin: ADMIN, data: { source: 'asenfar-cms', type: 'cms:edit-mode', on: true } });
    expect(t.doc.documentElement.hasAttribute('data-cms-editing')).toBe(true);

    // Click on text: editable, default + propagation stopped. Click elsewhere: untouched.
    const ev = t.fire('click', { target: t.title });
    expect(ev.preventDefault).toHaveBeenCalled();
    expect(t.title.isContentEditable).toBe(true);
    expect(t.fire('click', { target: t.plain }).preventDefault).not.toHaveBeenCalled();

    // Typing syncs the twin and posts the change to the admin origin only.
    t.title.textContent = 'NEW\n';
    t.fire('input', { target: t.title });
    expect(t.twin.textContent).toBe('NEW');
    expect(t.parent.postMessage).toHaveBeenLastCalledWith({ source: 'asenfar-cms', type: 'cms:change', key: 'agenda:_:title', value: 'NEW' }, ADMIN);

    // Image click asks for a media pick; set-media swaps the src.
    t.fire('click', { target: t.img });
    expect(t.parent.postMessage).toHaveBeenLastCalledWith({ source: 'asenfar-cms', type: 'cms:pick-media', key: 'events:abc:poster' }, ADMIN);
    t.fire('message', { source: t.parent, origin: ADMIN, data: { source: 'asenfar-cms', type: 'cms:set-media', key: 'events:abc:poster', url: 'http://site/cms/media/1' } });
    expect(t.img.src).toBe('http://site/cms/media/1');

    // Other origins are now ignored; set-text from the admin updates every element with the key.
    t.fire('message', { source: t.parent, origin: 'http://evil', data: { source: 'asenfar-cms', type: 'cms:set-text', key: 'agenda:_:title', value: 'EVIL' } });
    t.title.blur();
    t.fire('message', { source: t.parent, origin: ADMIN, data: { source: 'asenfar-cms', type: 'cms:set-text', key: 'agenda:_:title', value: 'BACK' } });
    expect([t.title.textContent, t.twin.textContent]).toEqual(['BACK', 'BACK']);

    // Edit mode off: no editable state, clicks pass through.
    t.fire('message', { source: t.parent, origin: ADMIN, data: { source: 'asenfar-cms', type: 'cms:edit-mode', on: false } });
    expect(t.title.isContentEditable).toBe(false);
    expect(t.fire('click', { target: t.title }).preventDefault).not.toHaveBeenCalled();
  });

  it('arrays: chip opens the list editor, set-array refreshes media and reports whether the page followed', () => {
    const t = setup();
    const hero = t.doc.add('SECTION', { 'data-cms-array': 'home:_:slides', 'data-cms-array-label': 'Carrousel', 'data-cms-array-count': '2' });
    const slide = t.doc.add('IMG', { 'data-cms-media': 'home:_:slides.1.image' });
    t.start();
    expect(t.parent.postMessage.mock.calls[0]![0].keys).toContain('home:_:slides');
    const chip = hero.children.find((c) => c.hasAttribute('data-cms-chip'))!;
    expect(chip.textContent).toBe('\u{1F5BC} Carrousel · 2 images — Gérer');
    t.fire('message', { source: t.parent, origin: ADMIN, data: { source: 'asenfar-cms', type: 'cms:edit-mode', on: true } });

    const ev = t.fire('click', { target: chip });
    expect(ev.preventDefault).toHaveBeenCalled();
    expect(t.parent.postMessage).toHaveBeenLastCalledWith({ source: 'asenfar-cms', type: 'cms:edit-array', key: 'home:_:slides' }, ADMIN);

    // Same length, site does not handle the event: media updated in place, live.
    const set = (items: unknown[]) => t.fire('message', { source: t.parent, origin: ADMIN, data: { source: 'asenfar-cms', type: 'cms:set-array', key: 'home:_:slides', items } });
    set([{ url: 'u0' }, { url: 'u1' }]);
    expect(slide.src).toBe('u1');
    expect(hero.events[0]).toMatchObject({ type: 'cms:set-array', detail: { key: 'home:_:slides' } });
    expect(t.parent.postMessage).toHaveBeenLastCalledWith({ source: 'asenfar-cms', type: 'cms:array-applied', key: 'home:_:slides', live: true }, ADMIN);

    // Slide rendered later (carousel moved on) gets the pending url.
    const later = t.doc.add('IMG', { 'data-cms-media': 'home:_:slides.0.image' });
    t.mutate(later);
    expect(later.src).toBe('u0');

    // Length changed and not handled → admin must save + reload; chip count follows.
    set([{ url: 'a' }, { url: 'b' }, { url: 'c' }]);
    expect(t.parent.postMessage).toHaveBeenLastCalledWith({ source: 'asenfar-cms', type: 'cms:array-applied', key: 'home:_:slides', live: false }, ADMIN);
    expect(chip.textContent).toBe('\u{1F5BC} Carrousel · 3 images — Gérer');
    // Site re-renders itself (preventDefault) → live.
    hero.handle = true;
    set([{ url: 'a' }]);
    expect(t.parent.postMessage).toHaveBeenLastCalledWith({ source: 'asenfar-cms', type: 'cms:array-applied', key: 'home:_:slides', live: true }, ADMIN);
    expect(chip.textContent).toBe('\u{1F5BC} Carrousel · 1 image — Gérer');
  });

  it('does nothing outside an iframe', () => {
    const t = setup();
    (t.win as { parent: unknown }).parent = t.win;
    t.start();
    expect(t.parent.postMessage).not.toHaveBeenCalled();
  });

  it('normalizes values and keys', () => {
    expect(cmsValue('\na\n\n\n  b  c\n', true)).toBe('a\nb c');
    expect(cmsValue('\n   Home \nX\n', false)).toBe('Home X');
    expect(cmsKey(undefined, 'k')).toBeUndefined();
    expect(cmsKey('tok', 'k')).toBe('k');
  });
});
