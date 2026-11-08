import { describe, expect, it } from 'vitest';
import { CmsError, createDeliveryClient, createManagementClient } from '../src/index.js';

type Call = { url: string; init: RequestInit };
function stub(responses: Array<{ status?: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const fetch = async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const r = responses.shift() ?? { status: 200, body: {} };
    const ct = r.status && r.status >= 400 ? 'application/problem+json' : 'application/json';
    return new Response(r.status === 204 || r.status === 304 ? null : JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
      headers: { 'content-type': ct, ...(r.headers ?? {}) },
    });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}
const SITE = '11111111-1111-1111-1111-111111111111';

describe('delivery client', () => {
  it('sends the bearer token and encodes route/locale/release', async () => {
    const s = stub([{ body: { page: { title: 'x' } }, headers: { etag: '"r1"', 'cache-control': 'public, max-age=15, must-revalidate' } }]);
    const c = createDeliveryClient({ baseUrl: 'http://api/', siteId: SITE, token: 'secret', fetch: s.fetch });
    const r = await c.page({ route: '/a b', locale: 'fr', release: 'rel-1' });
    expect(s.calls[0]!.url).toBe(`http://api/v1/delivery/sites/${SITE}/pages?route=%2Fa+b&locale=fr&release=rel-1`);
    expect((s.calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer secret');
    expect(r.etag).toBe('"r1"');
    expect(r.maxAgeSeconds).toBe(15);
  });

  it('turns problem+json into CmsError with stable code and pointers, never echoing the token', async () => {
    const s = stub([{ status: 404, body: { code: 'route_not_found', detail: 'no published page', status: 404, errors: [{ pointer: '/route', detail: 'x' }] } }]);
    const c = createDeliveryClient({ baseUrl: 'http://api', siteId: SITE, token: 'secret', fetch: s.fetch });
    const err = await c.page({ route: '/x', locale: 'fr' }).catch((e) => e);
    expect(err).toBeInstanceOf(CmsError);
    expect(err.code).toBe('route_not_found');
    expect(err.status).toBe(404);
    expect(err.errors[0].pointer).toBe('/route');
    expect(JSON.stringify(err)).not.toContain('secret');
  });

  it('revalidates the release pointer with If-None-Match and reports not-modified', async () => {
    const s = stub([{ status: 304, headers: { etag: '"r1"' } }]);
    const c = createDeliveryClient({ baseUrl: 'http://api', siteId: SITE, token: 't', fetch: s.fetch });
    const r = await c.release({ etag: '"r1"' });
    expect((s.calls[0]!.init.headers as Record<string, string>)['if-none-match']).toBe('"r1"');
    expect(r.notModified).toBe(true);
  });

  it('wraps network failure as an explicit unavailable error', async () => {
    const c = createDeliveryClient({ baseUrl: 'http://api', siteId: SITE, token: 't', fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
    const err = await c.release().catch((e) => e);
    expect(err).toBeInstanceOf(CmsError);
    expect(err.code).toBe('api_unavailable');
  });
});

describe('management client', () => {
  it('stores the csrf token at login and sends it only on unsafe requests, with cookies', async () => {
    const s = stub([{ body: { user_id: 'u', csrf_token: 'csrf-1' } }, { body: { items: [] } }, { body: { etag: '"3"' }, headers: { etag: '"3"' } }]);
    const c = createManagementClient({ baseUrl: '', fetch: s.fetch });
    await c.login('a@x', 'pw');
    await c.listPages(SITE);
    await c.savePage(SITE, 'p1', '"2"', { title: 't', blocks: [] });
    const [login, list, save] = s.calls;
    expect(login!.init.credentials).toBe('include');
    expect((list!.init.headers as Record<string, string>)['x-csrf-token']).toBeUndefined();
    const h = save!.init.headers as Record<string, string>;
    expect(h['x-csrf-token']).toBe('csrf-1');
    expect(h['if-match']).toBe('"2"');
    expect(save!.init.method).toBe('PUT');
  });

  it('surfaces revision conflicts with the current etag', async () => {
    const s = stub([{ status: 412, body: { code: 'revision_conflict', current_etag: '"5"', status: 412, detail: 'changed' } }]);
    const c = createManagementClient({ baseUrl: '', fetch: s.fetch });
    const err = await c.savePage(SITE, 'p', '"1"', { title: 't', blocks: [] }).catch((e) => e);
    expect(err.code).toBe('revision_conflict');
    expect(err.extra.current_etag).toBe('"5"');
  });

  it('encodes path segments of site config endpoints', async () => {
    const s = stub([{ status: 201, body: { id: 't1', name: 'n', token: 'secret' } }, { status: 204 }, { status: 204 }]);
    const c = createManagementClient({ baseUrl: '', fetch: s.fetch });
    expect((await c.createDeliveryToken(SITE)).token).toBe('secret');
    await c.revokeDeliveryToken(SITE, 'a/b');
    await c.deleteCollection(SITE, 'x y');
    expect(s.calls.map((x) => `${x.init.method} ${x.url}`)).toEqual([
      `POST /v1/management/sites/${SITE}/delivery-tokens`,
      `DELETE /v1/management/sites/${SITE}/delivery-tokens/a%2Fb`,
      `DELETE /v1/management/sites/${SITE}/collections/x%20y`,
    ]);
  });

  it('members, audit log and session endpoints', async () => {
    const s = stub([
      { body: { csrf_token: 'c' } }, { body: { items: [] } }, { body: { userId: 'u/1' } }, { status: 204 },
      { status: 409, body: { code: 'last_admin', detail: 'last admin', status: 409 } },
      { body: { items: [], nextCursor: null } }, { body: { expiresAt: 'x' } }, { body: { revoked: 2 } },
    ]);
    const c = createManagementClient({ baseUrl: '', fetch: s.fetch });
    await c.login('a@b.c', 'pw');
    await c.listMembers(SITE);
    await c.updateMember(SITE, 'u/1', { role: 'reader', canPublish: false });
    await c.removeMember(SITE, 'u/1');
    const err = await c.removeMember(SITE, 'u2').catch((e) => e);
    expect(err).toBeInstanceOf(CmsError);
    expect([err.status, err.code]).toEqual([409, 'last_admin']);
    await c.listAuditLog(SITE, { before: 50, limit: 20, action: 'member.removed' });
    expect((await c.refreshSession()).expiresAt).toBe('x');
    expect((await c.logoutOtherSessions()).revoked).toBe(2);
    expect(s.calls.slice(1).map((x) => `${x.init.method} ${x.url}`)).toEqual([
      `GET /v1/management/sites/${SITE}/members`,
      `PATCH /v1/management/sites/${SITE}/members/u%2F1`,
      `DELETE /v1/management/sites/${SITE}/members/u%2F1`,
      `DELETE /v1/management/sites/${SITE}/members/u2`,
      `GET /v1/management/sites/${SITE}/audit-log?before=50&limit=20&action=member.removed`,
      'POST /v1/management/auth/session/refresh',
      'POST /v1/management/auth/logout-others',
    ]);
    const h = (i: number) => s.calls[i]!.init.headers as Record<string, string>;
    expect(h(2)['x-csrf-token']).toBe('c');
    expect(h(2)['content-type']).toBe('application/json');
    expect(h(6)['x-csrf-token']).toBe('c');
    expect(h(7)['x-csrf-token']).toBe('c');
  });
});
