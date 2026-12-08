// Framework-agnostic content client for site renderers (Astro, SvelteKit, plain Node...).
// Contract: docs/plan-site-editing.md section 2. The site never breaks: on CMS errors it serves
// the last cached value, else the defaults shipped in the site repo.

export interface ContentOptions {
  apiUrl: string;
  siteId: string;
  /** Delivery service token (server-side only). */
  token: string;
  /** Shared secret used by the CMS worker to sign revalidation webhooks. */
  revalidateSecret?: string;
  /**
   * Freshness window of the in-memory cache; stale entries are served while refreshing. Default 3600:
   * freshness comes from revalidation webhooks, the TTL is only the safety net for a lost webhook.
   * 0 disables the in-memory cache (every read hits the API, concurrent reads share one call): use it when
   * a page cache in front already holds the result and instances can't be purged together (Workers).
   */
  ttlSeconds?: number;
  /**
   * Called after an invalidation: the changed collection, or undefined for "everything" (e.g. pageCache.purge).
   * The webhook awaits it and answers 502 if it throws, so the CMS retries the delivery.
   */
  onInvalidate?: (collection?: string) => void | Promise<void>;
  fetch?: typeof globalThis.fetch;
}

/** Per-render collector: which collections a page read, and whether it fell back to defaults (don't cache it). */
export interface ReadTracker {
  collections: Set<string>;
  degraded?: boolean;
}

export interface ContentDoc<T = Record<string, unknown>> {
  id: string;
  /** Document locale (e.g. "en"); absent on defaults. */
  locale?: string;
  data: T;
}

export interface ReadOptions {
  /** Preview token: reads draft (head revision) content, bypassing the cache. */
  preview?: string;
  /** Records the read in this tracker (page cache dependencies). */
  track?: ReadTracker;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Media field value (uuid) to the site's media proxy URL; plain paths/URLs are returned as-is. */
export function mediaUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  return UUID.test(value) ? `/cms/media/${value}` : value;
}

/**
 * CMS text used as a link target → safe href: relative paths, #anchors and http(s)/mailto/tel URLs pass,
 * anything else (javascript:, data:, vbscript:…) becomes '#'. Use on every editor-provided href.
 */
export function safeHref(value: unknown): string {
  if (typeof value !== 'string') return '#';
  const v = value.trim();
  if (/^(\/(?![/\\])|#|\?|\.)/.test(v)) return v;
  return /^(https?:|mailto:|tel:)/i.test(v) ? v : '#';
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
// Empty values from the admin (cleared field, untouched list) keep the site default.
const empty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

/** `data` deep-merged over `defaults`; arrays are replaced, empty values ignored. */
export function mergeDefaults<T>(defaults: T, data: unknown): T {
  if (!isObj(defaults) || !isObj(data)) return (empty(data) ? defaults : data) as T;
  const out: Record<string, unknown> = { ...defaults };
  for (const [k, v] of Object.entries(data)) out[k] = k in defaults ? mergeDefaults(defaults[k], v) : empty(v) ? out[k] : v;
  return out as T;
}

const hexToBytes = (hex: string) => {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return null;
  return new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16)));
};

export function createContentClient(o: ContentOptions) {
  const f = o.fetch ?? globalThis.fetch.bind(globalThis);
  const ttl = (o.ttlSeconds ?? 3600) * 1000;
  const api = o.apiUrl.replace(/\/+$/, '');
  const cache = new Map<string, { at: number; items: ContentDoc[] }>();
  // Last value of invalidated collections: served if the refetch right after a webhook fails (CMS down).
  const lastGood = new Map<string, ContentDoc[]>();
  const inflight = new Map<string, Promise<ContentDoc[]>>(); // single-flight: one API call per collection at a time
  const seen = new Set<string>();
  // Generations bumped on invalidation (all / per collection) so in-flight loads can't write stale data back.
  let epoch = 0;
  const gens = new Map<string, number>();
  const gen = (slug: string) => `${epoch}:${gens.get(slug) ?? 0}`;

  async function load(slug: string, preview?: string): Promise<ContentDoc[]> {
    const scope = preview ? 'preview' : 'delivery';
    const res = await f(`${api}/v1/${scope}/sites/${o.siteId}/collections/${encodeURIComponent(slug)}/documents`, {
      headers: { authorization: `Bearer ${preview ?? o.token}`, accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`CMS ${scope} ${slug}: HTTP ${res.status}`);
    const body = (await res.json()) as { items: ContentDoc[] };
    return body.items.map(({ id, locale, data }) => ({ id, locale, data }));
  }

  function refresh(slug: string): Promise<ContentDoc[]> {
    const running = inflight.get(slug);
    if (running) return running;
    const g = gen(slug);
    const p: Promise<ContentDoc[]> = load(slug)
      .then((items) => {
        if (g === gen(slug)) {
          if (ttl > 0) { cache.set(slug, { at: Date.now(), items }); lastGood.delete(slug); }
          else lastGood.set(slug, items); // no memory cache: keep the last answer for CMS outages
        }
        return items;
      })
      .finally(() => {
        if (inflight.get(slug) === p) inflight.delete(slug);
      });
    inflight.set(slug, p);
    return p;
  }

  /** Drops one collection (or everything) from the cache. */
  function clear(slug?: string) {
    if (slug) {
      const old = cache.get(slug);
      if (old) lastGood.set(slug, old.items);
      cache.delete(slug);
      inflight.delete(slug);
      gens.set(slug, (gens.get(slug) ?? 0) + 1);
    } else {
      epoch++;
      for (const [k, v] of cache) lastGood.set(k, v.items);
      cache.clear();
      inflight.clear();
    }
  }

  /** Drops one collection (or everything) from the cache and notifies `onInvalidate`. */
  function invalidate(slug?: string) {
    clear(slug);
    return o.onInvalidate?.(slug);
  }

  async function collection<T = Record<string, unknown>>(slug: string, opts: ReadOptions & { defaults?: T[] } = {}): Promise<ContentDoc<T>[]> {
    opts.track?.collections.add(slug);
    if (opts.preview) {
      try {
        return (await load(slug, opts.preview)) as ContentDoc<T>[];
      } catch (e) {
        console.warn(`[cms] preview read failed, serving published content: ${(e as Error).message}`);
      }
    }
    const entry = ttl > 0 ? cache.get(slug) : undefined;
    if (entry) {
      if (Date.now() - entry.at > ttl && !inflight.has(slug)) refresh(slug).catch((e) => console.warn(`[cms] ${e.message}`));
      return entry.items as ContentDoc<T>[];
    }
    try {
      return (await refresh(slug)) as ContentDoc<T>[];
    } catch (e) {
      if (opts.track) opts.track.degraded = true;
      const last = lastGood.get(slug);
      if (last) {
        console.warn(`[cms] ${(e as Error).message}; serving last known content`);
        return last as ContentDoc<T>[];
      }
      console.warn(`[cms] ${(e as Error).message}; serving defaults`);
      return (opts.defaults ?? []).map((data, i) => ({ id: `default-${i}`, data }));
    }
  }

  async function singleton<T>(slug: string, defaults: T, opts: ReadOptions = {}): Promise<T> {
    const [first] = await collection(slug, opts);
    return mergeDefaults(defaults, first?.data);
  }

  /**
   * Webhook handler: verifies `x-cms-signature` (hex HMAC-SHA256 of the raw body), dedupes eventId, then
   * invalidates `payload.collection` for `document.changed` events and everything for any other kind.
   */
  async function revalidate(request: Request): Promise<Response> {
    const body = await request.text();
    const sig = hexToBytes(request.headers.get('x-cms-signature') ?? '');
    if (!o.revalidateSecret || !sig) return Response.json({ error: 'invalid signature' }, { status: 401 });
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(o.revalidateSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(body)))) return Response.json({ error: 'invalid signature' }, { status: 401 });
    let eventId = '';
    let target: string | undefined;
    try {
      const ev = JSON.parse(body) as { eventId?: unknown; kind?: unknown; payload?: { collection?: unknown } };
      eventId = String(ev.eventId ?? '');
      const c = ev.payload?.collection;
      if (ev.kind === 'document.changed' && typeof c === 'string' && c) target = c;
    } catch {
      /* signed but not JSON: still a valid "clear everything" */
    }
    if (eventId && seen.has(eventId)) return Response.json({ ok: true, duplicate: true });
    if (eventId) {
      seen.add(eventId);
      if (seen.size > 1000) seen.delete(seen.values().next().value!);
    }
    clear(target);
    try {
      await o.onInvalidate?.(target);
    } catch (e) {
      if (eventId) seen.delete(eventId); // the retry must not be taken for a duplicate
      console.warn(`[cms] invalidation failed: ${(e as Error).message}`);
      return Response.json({ error: 'invalidation failed' }, { status: 502 });
    }
    return Response.json({ ok: true });
  }

  return { collection, singleton, revalidate, invalidate, mediaUrl };
}

export type ContentClient = ReturnType<typeof createContentClient>;
