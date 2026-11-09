// Full-page HTML cache on the Cloudflare edge (Workers Cache API), purged globally by tag through the
// Cloudflare API. Why not memory: a Worker runs many isolates, each with its own memory, and a webhook only
// reaches one. The edge cache is shared by every isolate of a datacenter, and one purge call clears them all.
// Cost per visit: one cache lookup, no CMS call. Wire `cloudflarePurge(...)` to the content client's `onInvalidate`.
import type { ReadTracker } from './content.js';
import { etagMatches, strongEtag } from './page-cache.js';

export interface EdgeCacheOptions {
  /** How long an edge copy lives if no purge arrives. Default 86400 (1 day: bounds the damage of a lost purge). */
  ttlSeconds?: number;
  /** Changes on every deploy: copies rendered by another build are ignored (their asset URLs may be gone). */
  buildId?: string;
  /** Default: `caches.default`. Without it (dev, tests) pages are rendered every time. */
  cache?: Cache;
}

const BUILD = 'x-cms-build';
/** Cache-Tag of every page, and of the pages that read `collection`. */
export const ALL_TAG = 'cms';
export const collectionTag = (collection: string) => `cms:${collection}`;

export function createEdgeCache(o: EdgeCacheOptions = {}) {
  const ttl = o.ttlSeconds ?? 86400;
  const build = o.buildId ?? '';

  function reply(request: Request, body: BodyInit, h: Headers, etag: string, state: 'HIT' | 'MISS'): Response {
    const headers = new Headers(h);
    for (const k of [BUILD, 'cache-tag']) headers.delete(k);
    headers.set('cache-control', 'public, max-age=0, must-revalidate'); // browsers always revalidate with the ETag
    headers.set('x-cms-cache', state);
    if (etagMatches(request.headers.get('if-none-match'), etag)) {
      headers.delete('content-length');
      headers.delete('content-type');
      return new Response(null, { status: 304, headers });
    }
    return new Response(body, { status: 200, headers });
  }

  /**
   * Serves GET `request` from the edge cache, else `render(track)` and stores the result if it is a 200
   * text/html without cookies, not private/no-store, and didn't fall back to defaults.
   * Callers must bypass it for personalised responses (preview mode, admin endpoints...).
   */
  async function handle(request: Request, render: (track: ReadTracker) => Promise<Response>): Promise<Response> {
    const track: ReadTracker = { collections: new Set() };
    const cache = o.cache ?? (globalThis as { caches?: { default?: Cache } }).caches?.default;
    if (!cache || request.method !== 'GET') return render(track);
    const key = new Request(request.url); // keyed by URL only: that is what a purge by URL would name
    const hit = await cache.match(key);
    if (hit && hit.headers.get(BUILD) === build) return reply(request, hit.body ?? '', hit.headers, hit.headers.get('etag') ?? '', 'HIT');

    const res = await render(track);
    if (
      res.status !== 200 ||
      !res.headers.get('content-type')?.startsWith('text/html') ||
      res.headers.has('set-cookie') ||
      /private|no-store/.test(res.headers.get('cache-control') ?? '') ||
      track.degraded
    ) {
      return res;
    }
    const body = await res.arrayBuffer();
    const etag = await strongEtag(body);
    const headers = new Headers(res.headers);
    headers.set('etag', etag);
    headers.set(BUILD, build);
    headers.set('cache-control', `public, s-maxage=${ttl}`);
    headers.set('cache-tag', [ALL_TAG, ...[...track.collections].map(collectionTag)].join(','));
    try {
      await cache.put(key, new Response(body.slice(0), { status: 200, headers }));
    } catch (e) {
      console.warn(`[cms] edge cache put failed: ${(e as Error).message}`); // still serve the page
    }
    return reply(request, body, headers, etag, 'MISS');
  }

  return { handle };
}

export type EdgeCache = ReturnType<typeof createEdgeCache>;

/** Purge by Cache-Tag for the whole Cloudflare zone, in every datacenter. Throws if Cloudflare refuses (the webhook then answers 502 and the CMS retries). */
export function cloudflarePurge(o: { zoneId: string; token: string; fetch?: typeof globalThis.fetch }) {
  const f = o.fetch ?? globalThis.fetch.bind(globalThis);
  return async (collection?: string): Promise<void> => {
    const res = await f(`https://api.cloudflare.com/client/v4/zones/${o.zoneId}/purge_cache`, {
      method: 'POST',
      headers: { authorization: `Bearer ${o.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tags: [collection ? collectionTag(collection) : ALL_TAG] }),
    });
    if (!res.ok) throw new Error(`Cloudflare purge: HTTP ${res.status}`);
  };
}
