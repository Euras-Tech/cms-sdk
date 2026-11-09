import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createContentClient } from '../src/content.js';
import { cloudflarePurge, createEdgeCache } from '../src/edge-cache.js';

// Minimal Cache: URL-keyed map, like the Workers Cache API for GETs.
function fakeCache() {
  const m = new Map<string, Response>();
  return {
    m,
    match: async (r: Request) => m.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => void m.set(r.url, res),
  } as unknown as Cache & { m: Map<string, Response> };
}
const get = (url = 'http://site/contact/', h: Record<string, string> = {}) => new Request(url, { headers: h });
const page = (text = 'hello', init: ResponseInit = {}) => () => Promise.resolve(new Response(text, { headers: { 'content-type': 'text/html' }, ...init }));

describe('edge cache', () => {
  it('MISS stores, HIT serves without rendering, with tags and a revalidating cache-control', async () => {
    const cache = fakeCache();
    const ec = createEdgeCache({ cache, buildId: 'b1' });
    const render = vi.fn((t) => (t.collections.add('contact'), page('A')()));
    const first = await ec.handle(get(), render);
    expect(first.headers.get('x-cms-cache')).toBe('MISS');
    expect(first.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(first.headers.get('cache-tag')).toBeNull();
    const stored = cache.m.get('http://site/contact/')!;
    expect(stored.headers.get('cache-tag')).toBe('cms,cms:contact');
    expect(stored.headers.get('cache-control')).toBe('public, s-maxage=86400');
    const second = await ec.handle(get(), render);
    expect(second.headers.get('x-cms-cache')).toBe('HIT');
    expect(await second.text()).toBe('A');
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('answers 304 on a matching If-None-Match', async () => {
    const ec = createEdgeCache({ cache: fakeCache() });
    const etag = (await ec.handle(get(), page())).headers.get('etag')!;
    const res = await ec.handle(get('http://site/contact/', { 'if-none-match': etag }), page());
    expect(res.status).toBe(304);
  });

  it('ignores copies from another build and does not cache degraded, cookie or private pages', async () => {
    const cache = fakeCache();
    await createEdgeCache({ cache, buildId: 'old' }).handle(get(), page('old'));
    const res = await createEdgeCache({ cache, buildId: 'new' }).handle(get(), page('new'));
    expect(await res.text()).toBe('new');
    expect(res.headers.get('x-cms-cache')).toBe('MISS');

    const c2 = fakeCache();
    const ec = createEdgeCache({ cache: c2 });
    await ec.handle(get('http://site/a/'), (t) => ((t.degraded = true), page()()));
    await ec.handle(get('http://site/b/'), page('x', { headers: { 'content-type': 'text/html', 'set-cookie': 'a=1' } }));
    await ec.handle(get('http://site/c/'), page('x', { headers: { 'content-type': 'text/html', 'cache-control': 'private' } }));
    expect(c2.m.size).toBe(0);
  });

  it('renders every time without a cache (dev)', async () => {
    const render = vi.fn(page());
    const ec = createEdgeCache();
    await ec.handle(get(), render);
    await ec.handle(get(), render);
    expect(render).toHaveBeenCalledTimes(2);
  });
});

describe('cloudflarePurge', () => {
  it('posts the collection tag (or the all-pages tag) and throws on refusal', async () => {
    const f = vi.fn(async () => new Response('{}', { status: 200 }));
    const purge = cloudflarePurge({ zoneId: 'z1', token: 't', fetch: f as never });
    await purge('contact');
    await purge();
    const calls = f.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe('https://api.cloudflare.com/client/v4/zones/z1/purge_cache');
    expect(JSON.parse(calls[0][1].body as string)).toEqual({ tags: ['cms:contact'] });
    expect(JSON.parse(calls[1][1].body as string)).toEqual({ tags: ['cms'] });
    const bad = cloudflarePurge({ zoneId: 'z1', token: 't', fetch: (async () => new Response('', { status: 429 })) as never });
    await expect(bad('x')).rejects.toThrow('HTTP 429');
  });
});

describe('content client with ttlSeconds 0 and a failing purge', () => {
  const SITE = '11111111-1111-1111-1111-111111111111';
  const sign = (b: string) => createHmac('sha256', 'shh').update(b).digest('hex');
  const hook = (b: string) => new Request('http://site/cms/revalidate', { method: 'POST', body: b, headers: { 'x-cms-signature': sign(b) } });

  it('reads the API every time (no memory cache), keeping the last answer for outages', async () => {
    let title = 'v1', down = false;
    const fetch = vi.fn(async () => {
      if (down) throw new Error('down');
      return Response.json({ items: [{ id: 'd', data: { title } }] });
    });
    const c = createContentClient({ apiUrl: 'http://api', siteId: SITE, token: 't', ttlSeconds: 0, fetch: fetch as never });
    expect(await c.singleton('home', { title: 'x' })).toEqual({ title: 'v1' });
    title = 'v2';
    expect(await c.singleton('home', { title: 'x' })).toEqual({ title: 'v2' });
    expect(fetch).toHaveBeenCalledTimes(2);
    down = true;
    expect(await c.singleton('home', { title: 'x' })).toEqual({ title: 'v2' });
  });

  it('webhook answers 502 when the purge fails, and the retry is not a duplicate', async () => {
    let ok = false;
    const onInvalidate = vi.fn(async () => { if (!ok) throw new Error('429'); });
    const c = createContentClient({ apiUrl: 'http://api', siteId: SITE, token: 't', revalidateSecret: 'shh', onInvalidate, fetch: (async () => Response.json({ items: [] })) as never });
    const body = JSON.stringify({ eventId: 'e1', kind: 'document.changed', payload: { collection: 'contact' } });
    expect((await c.revalidate(hook(body))).status).toBe(502);
    ok = true;
    const retry = await c.revalidate(hook(body));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ok: true });
    expect(onInvalidate).toHaveBeenCalledTimes(2);
  });
});
