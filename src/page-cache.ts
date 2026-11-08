// Full-page in-memory HTML cache for SSR sites, purged by CMS collection (wire `purge` to the content
// client's `onInvalidate`). Framework-agnostic: works on any (Request) => Promise<Response> renderer.
import type { ReadTracker } from './content.js';

export interface PageCacheOptions {
  /** Max cached pages; least recently used is evicted. Default 500. */
  maxEntries?: number;
  /** Safety net if a webhook is lost: older pages are re-rendered. Default 3600. */
  ttlSeconds?: number;
}

interface Page {
  body: ArrayBuffer;
  headers: Headers;
  etag: string;
  at: number;
  deps: Set<string>;
}

/** True when `If-None-Match` matches the strong `etag` (weak comparison, as RFC 9110 requires for GET). */
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch.trim() === '*' || ifNoneMatch.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

export async function strongEtag(body: ArrayBuffer): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', body));
  return `"${btoa(String.fromCharCode(...d)).replace(/=+$/, '')}"`;
}

function reply(request: Request, p: Page, state: 'HIT' | 'MISS'): Response {
  const headers = new Headers(p.headers);
  headers.set('x-cms-cache', state);
  if (etagMatches(request.headers.get('if-none-match'), p.etag)) {
    headers.delete('content-length');
    headers.delete('content-type');
    return new Response(null, { status: 304, headers });
  }
  return new Response(p.body.slice(0), { status: 200, headers });
}

export function createPageCache(o: PageCacheOptions = {}) {
  const max = o.maxEntries ?? 500;
  const ttl = (o.ttlSeconds ?? 3600) * 1000;
  const pages = new Map<string, Page>(); // insertion order = LRU order
  let epoch = 0; // bumped on purge: a render that started before it may hold stale data, so it isn't stored

  /** Drops pages that read `collection` (all pages when undefined). */
  function purge(collection?: string) {
    epoch++;
    for (const [k, p] of pages) if (!collection || p.deps.has(collection)) pages.delete(k);
  }

  /**
   * Serves GET `request` from cache (with ETag / 304), else calls `render(track)` and caches the result if it
   * is a 200 text/html without cookies, not private/no-store, and didn't fall back to defaults.
   * Callers must bypass it for personalised responses (preview mode, admin endpoints...).
   */
  async function handle(request: Request, render: (track: ReadTracker) => Promise<Response>): Promise<Response> {
    const track: ReadTracker = { collections: new Set() };
    if (request.method !== 'GET') return render(track);
    const url = new URL(request.url);
    const key = url.pathname + url.search;
    const hit = pages.get(key);
    if (hit) {
      pages.delete(key);
      if (Date.now() - hit.at < ttl) {
        pages.set(key, hit); // bump to most recently used
        return reply(request, hit, 'HIT');
      }
    }
    const start = epoch;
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
    const page: Page = { body, headers, etag, at: Date.now(), deps: track.collections };
    // ponytail: any purge during the render skips the store (not only purges of its deps); next request re-renders.
    if (start === epoch) {
      pages.set(key, page);
      if (pages.size > max) pages.delete(pages.keys().next().value!);
    }
    return reply(request, page, 'MISS');
  }

  return { handle, purge, size: () => pages.size };
}

export type PageCache = ReturnType<typeof createPageCache>;
