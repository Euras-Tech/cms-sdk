import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createContentClient, mediaUrl, mergeDefaults, safeHref, type ReadTracker } from '../src/content.js';
import { createPageCache, etagMatches } from '../src/page-cache.js';

const SITE = '11111111-1111-1111-1111-111111111111';
const ID = '0199a3b2-7c1d-7e00-8000-0123456789ab';

function api() {
  const calls: string[] = [];
  let title = 'v1';
  let down = false;
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push(`${url} ${(init.headers as Record<string, string>).authorization}`);
    if (down) throw new Error('ECONNREFUSED');
    const draft = String(url).includes('/preview/');
    return Response.json({ items: [{ id: 'd1', locale: 'fr', data: { title: draft ? 'draft' : title }, updatedAt: '' }] });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls, set: (t: string) => (title = t), down: (d: boolean) => (down = d) };
}

const sign = (body: string) => createHmac('sha256', 'shh').update(body).digest('hex');
const hook = (body: string, sig = sign(body)) => new Request('http://site/cms/revalidate', { method: 'POST', body, headers: { 'x-cms-signature': sig } });

describe('content client', () => {
  it('caches, serves stale while refreshing, and falls back to defaults', async () => {
    vi.useFakeTimers();
    const a = api();
    const c = createContentClient({ apiUrl: 'http://api/', siteId: SITE, token: 'tok', fetch: a.fetch, ttlSeconds: 60 });
    expect(await c.singleton('home', { title: 'x', sub: 'kept' })).toEqual({ title: 'v1', sub: 'kept' });
    expect(a.calls).toEqual([`http://api/v1/delivery/sites/${SITE}/collections/home/documents Bearer tok`]);
    a.set('v2');
    await c.collection('home');
    expect(a.calls).toHaveLength(1); // fresh: cached
    vi.advanceTimersByTime(61_000);
    expect((await c.collection('home'))[0]!.data).toEqual({ title: 'v1' }); // stale served...
    await vi.waitFor(async () => expect((await c.collection('home'))[0]!.data).toEqual({ title: 'v2' })); // ...refreshed in background
    a.down(true);
    vi.advanceTimersByTime(61_000);
    expect((await c.collection('home'))[0]!.data).toEqual({ title: 'v2' }); // down: last value
    expect(await c.singleton('other', { title: 'def' })).toEqual({ title: 'def' }); // down, no cache: defaults
    vi.useRealTimers();
  });

  it('invalidate then CMS down: serves last known content, not defaults', async () => {
    const a = api();
    const c = createContentClient({ apiUrl: 'http://api', siteId: SITE, token: 'tok', fetch: a.fetch });
    a.set('published');
    await c.collection('home');
    c.invalidate('home');
    a.down(true);
    const track: ReadTracker = { collections: new Set() };
    expect(await c.singleton('home', { title: 'def' }, { track })).toEqual({ title: 'published' });
    expect(track.degraded).toBe(true); // not page-cached while degraded
    a.down(false);
    a.set('v2');
    expect((await c.collection('home'))[0]!.data).toEqual({ title: 'v2' });
  });

  it('keeps each document\'s locale', async () => {
    const a = api();
    const c = createContentClient({ apiUrl: 'https://cms.test', siteId: SITE, token: 't', fetch: a.fetch });
    expect(await c.collection('home')).toEqual([{ id: 'd1', locale: 'fr', data: { title: 'v1' } }]);
  });

  it('preview bypasses the cache and uses the preview token', async () => {
    const a = api();
    const c = createContentClient({ apiUrl: 'http://api', siteId: SITE, token: 'tok', fetch: a.fetch });
    expect((await c.collection('home', { preview: 'ptok' }))[0]!.data).toEqual({ title: 'draft' });
    expect(a.calls[0]).toBe(`http://api/v1/preview/sites/${SITE}/collections/home/documents Bearer ptok`);
    expect((await c.collection('home'))[0]!.data).toEqual({ title: 'v1' });
  });

  it('revalidate verifies the signature, dedupes eventId and clears the cache', async () => {
    const a = api();
    const c = createContentClient({ apiUrl: 'http://api', siteId: SITE, token: 'tok', revalidateSecret: 'shh', fetch: a.fetch });
    await c.collection('home');
    a.set('v2');
    const body = JSON.stringify({ eventId: 'e1', kind: 'document.changed' });
    expect((await c.revalidate(hook(body, sign('other')))).status).toBe(401);
    expect((await c.revalidate(hook(body, 'zz'))).status).toBe(401);
    expect((await c.collection('home'))[0]!.data).toEqual({ title: 'v1' });
    expect(await (await c.revalidate(hook(body))).json()).toEqual({ ok: true });
    expect((await c.collection('home'))[0]!.data).toEqual({ title: 'v2' });
    expect(await (await c.revalidate(hook(body))).json()).toEqual({ ok: true, duplicate: true });
  });

  it('mediaUrl maps uuids to the proxy and keeps paths; merge ignores empty values', () => {
    expect(mediaUrl(ID)).toBe(`/cms/media/${ID}`);
    expect(mediaUrl('/images/a.jpg')).toBe('/images/a.jpg');
    expect(mediaUrl(undefined)).toBe('');
    expect(mergeDefaults({ a: 'x', list: [1], nested: { b: 'y', c: 'z' } }, { a: '', list: [], nested: { b: 'B' }, extra: 1 })).toEqual({
      a: 'x', list: [1], nested: { b: 'B', c: 'z' }, extra: 1,
    });
  });

  it('document.changed invalidates only that collection; unknown kinds clear all', async () => {
    const a = api();
    const purged: (string | undefined)[] = [];
    const c = createContentClient({ apiUrl: 'http://api', siteId: SITE, token: 'tok', revalidateSecret: 'shh', fetch: a.fetch, onInvalidate: (s) => purged.push(s) });
    await c.collection('home');
    await c.collection('contact');
    a.set('v2');
    const ev = (id: string, kind: string, collection?: string) => JSON.stringify({ eventId: id, kind, siteId: SITE, payload: { collection, documentId: ID } });
    await c.revalidate(hook(ev('e1', 'document.changed', 'contact')));
    expect((await c.collection('contact'))[0]!.data).toEqual({ title: 'v2' });
    expect((await c.collection('home'))[0]!.data).toEqual({ title: 'v1' }); // still cached
    expect(a.calls).toHaveLength(3);
    await c.revalidate(hook(ev('e2', 'release.published')));
    expect((await c.collection('home'))[0]!.data).toEqual({ title: 'v2' });
    expect(purged).toEqual(['contact', undefined]);
  });

  it('single-flight: concurrent cold reads make one API call; invalidation drops the in-flight result', async () => {
    const a = api();
    const c = createContentClient({ apiUrl: 'http://api', siteId: SITE, token: 'tok', fetch: a.fetch });
    await Promise.all(Array.from({ length: 20 }, () => c.collection('home')));
    expect(a.calls).toHaveLength(1);
    const p = c.collection('contact'); // in flight with v1
    c.invalidate('contact');
    a.set('v2');
    expect((await p)[0]!.data).toEqual({ title: 'v1' });
    expect((await c.collection('contact'))[0]!.data).toEqual({ title: 'v2' }); // v1 was not written back
  });

  it('tracks read collections and flags default fallbacks', async () => {
    const a = api();
    const c = createContentClient({ apiUrl: 'http://api', siteId: SITE, token: 'tok', fetch: a.fetch });
    const t: ReadTracker = { collections: new Set() };
    await c.singleton('settings', {}, { track: t });
    await c.collection('home', { track: t });
    expect([...t.collections]).toEqual(['settings', 'home']);
    expect(t.degraded).toBeUndefined();
    a.down(true);
    await c.collection('events', { track: t });
    expect(t.degraded).toBe(true);
  });
});

describe('page cache', () => {
  const html = (body: string, headers: Record<string, string> = {}) => new Response(body, { headers: { 'content-type': 'text/html', ...headers } });
  const req = (path: string, h: Record<string, string> = {}) => new Request(`http://site${path}`, { headers: h });

  it('caches HTML per path, purges by dependency, answers If-None-Match with 304', async () => {
    const pc = createPageCache();
    let renders = 0;
    const deps: Record<string, string[]> = { '/': ['settings', 'home'], '/contact/': ['settings', 'contact'] };
    const render = (path: string) => (t: ReadTracker) => {
      renders++;
      deps[path]!.forEach((d) => t.collections.add(d));
      return Promise.resolve(html(`${path} #${renders}`));
    };
    const get = (path: string, h?: Record<string, string>) => pc.handle(req(path, h), render(path));
    const first = await get('/');
    expect(first.headers.get('x-cms-cache')).toBe('MISS');
    const etag = first.headers.get('etag')!;
    expect(etag).toMatch(/^"[^"]+"$/);
    const hit = await get('/');
    expect([hit.headers.get('x-cms-cache'), await hit.text()]).toEqual(['HIT', '/ #1']);
    const nm = await get('/', { 'if-none-match': etag });
    expect([nm.status, await nm.text()]).toEqual([304, '']);
    await get('/contact/');
    pc.purge('contact');
    expect((await get('/')).headers.get('x-cms-cache')).toBe('HIT');
    expect(await (await get('/contact/')).text()).toBe('/contact/ #3');
    pc.purge('settings');
    expect((await get('/')).headers.get('x-cms-cache')).toBe('MISS');
    expect((await get('/contact/')).headers.get('x-cms-cache')).toBe('MISS');
  });

  it('skips non-200, non-HTML, private, degraded and purged-during-render responses; bounds entries', async () => {
    const pc = createPageCache({ maxEntries: 2 });
    const once = async (path: string, mk: (t: ReadTracker) => Response | Promise<Response>) => {
      await pc.handle(req(path), async (t) => mk(t));
      return (await pc.handle(req(path), async () => html('again'))).headers.get('x-cms-cache');
    };
    expect(await once('/404/', () => new Response('x', { status: 404, headers: { 'content-type': 'text/html' } }))).toBe('MISS');
    expect(await once('/x.xml', () => new Response('x', { headers: { 'content-type': 'application/xml' } }))).toBe('MISS');
    expect(await once('/p/', () => html('x', { 'cache-control': 'private, no-store' }))).toBe('MISS');
    expect(await once('/d/', (t) => ((t.degraded = true), html('x')))).toBe('MISS');
    expect(await once('/r/', () => (pc.purge('home'), html('x')))).toBe('MISS');
    for (const p of ['/a/', '/b/', '/c/']) await pc.handle(req(p), async () => html(p));
    expect(pc.size()).toBeLessThanOrEqual(2);
    expect(etagMatches('W/"abc", "def"', '"abc"')).toBe(true);
    expect(etagMatches('"abd"', '"abc"')).toBe(false);
  });

  it('safeHref keeps safe links and neutralizes script URLs', () => {
    for (const ok of ['/agenda/', '#top', 'https://x.com', 'mailto:a@b.c', 'tel:+33']) expect(safeHref(ok)).toBe(ok);
    for (const bad of ['javascript:alert(1)', ' JavaScript:x', 'data:text/html,x', '//evil.com', '/\\evil.com', null]) expect(safeHref(bad)).toBe('#');
  });
});
