import type { components } from './generated/schema.js';

/** Path segment encoding: ids/slugs never escape their URL segment (e.g. `../`). */
const enc = encodeURIComponent;

export type Schemas = components['schemas'];
export type PageDocument = Schemas['PageDocument'];
export type ReleasePointer = Schemas['ReleasePointer'];
export type RouteList = Schemas['RouteList'];
export type DraftPage = Schemas['DraftPage'];
export type PublishResult = Schemas['PublishResult'];
/** Administration sections a super admin can hide from a site's admins; missing key = on. */
export type AdminFeatures = { collections?: boolean; members?: boolean; audit?: boolean };
export type MeSite = Omit<Schemas['MeSite'], 'admin_features'> & { admin_features: AdminFeatures };
export type MeResponse = Schemas['MeResponse'];
export type AddMemberRequest = Schemas['AddMemberRequest'];
export type AddMemberResult = Schemas['AddMemberResult'];
export type PageList = Schemas['PageList'];
export type MediaUploaded = Schemas['MediaUploaded'];
export type CreateSiteRequest = Schemas['CreateSiteRequest'];
export type CreateSiteResponse = Schemas['CreateSiteResponse'];
export type Member = Schemas['Member'];
export type MemberUpdate = Schemas['MemberUpdate'];
export type SiteRoleInfo = Schemas['SiteRoleInfo'];
export type SiteRoleBody = Schemas['SiteRoleBody'];
/** Permission keys a role can hold; `manage_site` opens Administration, the last four gate its sections. */
export const PERMISSIONS = ['read', 'preview', 'edit_content', 'publish', 'manage_site', 'collections', 'members', 'audit', 'tokens'] as const;
export type Permission = (typeof PERMISSIONS)[number];
export type AuditEntry = Schemas['AuditEntry'];
export type AuditPage = Schemas['AuditPage'];
export type SessionInfo = Schemas['SessionInfo'];
export type SessionsRevoked = Schemas['SessionsRevoked'];
export type FormSubmission = Schemas['FormSubmission'];
export type FormSubmissionList = Schemas['FormSubmissionList'];
export type FormStats = Schemas['FormStats'];
export const FORM_STATUSES = ['new', 'pending', 'replied', 'spam', 'archived'] as const;
export type FormStatus = (typeof FORM_STATUSES)[number];

export class CmsError extends Error {
  readonly status: number;
  readonly code: string;
  readonly errors: Array<{ pointer: string; detail: string }>;
  /** Remaining problem fields (e.g. current_etag, current_version). Never contains credentials. */
  readonly extra: Record<string, unknown>;
  constructor(status: number, code: string, detail: string, errors: Array<{ pointer: string; detail: string }> = [], extra: Record<string, unknown> = {}) {
    super(detail);
    this.name = 'CmsError';
    this.status = status;
    this.code = code;
    this.errors = errors;
    this.extra = extra;
  }
}

type Fetch = typeof globalThis.fetch;
export interface Fetched<T> {
  status: number;
  notModified: boolean;
  data: T;
  etag?: string;
  maxAgeSeconds?: number;
}

async function send(fetchImpl: Fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchImpl(url, init);
  } catch {
    throw new CmsError(0, 'api_unavailable', 'the CMS API could not be reached');
  }
}

async function fail(res: Response): Promise<never> {
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    /* non-JSON error body */
  }
  const { code, detail, errors, type: _t, title: _ti, status: _s, ...extra } = body;
  throw new CmsError(res.status, String(code ?? 'http_error'), String(detail ?? res.statusText), (errors as never) ?? [], extra);
}

function maxAge(cc: string | null): number | undefined {
  const m = /max-age=(\d+)/.exec(cc ?? '');
  return m ? Number(m[1]) : undefined;
}

async function read<T>(res: Response): Promise<Fetched<T>> {
  if (res.status === 304) return { status: 304, notModified: true, data: undefined as T, etag: res.headers.get('etag') ?? undefined };
  if (!res.ok) return fail(res);
  const data = res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  return { status: res.status, notModified: false, data, etag: res.headers.get('etag') ?? undefined, maxAgeSeconds: maxAge(res.headers.get('cache-control')) };
}

const trim = (u: string) => u.replace(/\/+$/, '');

export interface DeliveryOptions {
  baseUrl: string;
  siteId: string;
  /** Delivery service token. Keep it server-side; never ship it to a browser bundle. */
  token: string;
  fetch?: Fetch;
}

export function createDeliveryClient(o: DeliveryOptions) {
  const f = o.fetch ?? globalThis.fetch.bind(globalThis);
  const base = `${trim(o.baseUrl)}/v1/delivery/sites/${o.siteId}`;
  const get = async <T>(path: string, extra: Record<string, string> = {}) =>
    read<T>(await send(f, `${base}${path}`, { method: 'GET', headers: { authorization: `Bearer ${o.token}`, accept: 'application/json', ...extra } }));
  return {
    /** Active release pointer; pass the previous etag to revalidate cheaply. */
    release: (opts: { etag?: string } = {}) => get<ReleasePointer>('/release', opts.etag ? { 'if-none-match': opts.etag } : {}),
    page: (q: { route: string; locale: string; release?: string }) => {
      const p = new URLSearchParams({ route: q.route, locale: q.locale });
      if (q.release) p.set('release', q.release);
      return get<PageDocument>(`/pages?${p}`);
    },
    routes: (q: { release?: string } = {}) => get<RouteList>(`/routes${q.release ? `?release=${q.release}` : ''}`),
    /** Published documents of a collection (data as authored in the admin). */
    documents: <T = Record<string, unknown>>(collection: string) =>
      get<{ items: { id: string; locale: string; data: T }[] }>(`/collections/${enc(collection)}/documents`),
    /** Raw media response (bytes) for a media id referenced by `release`. */
    media: async (id: string, release: string) =>
      send(f, `${base}/media/${id}?release=${release}`, { method: 'GET', headers: { authorization: `Bearer ${o.token}` } }),
  };
}

export function createPreviewClient(o: DeliveryOptions) {
  const f = o.fetch ?? globalThis.fetch.bind(globalThis);
  const base = `${trim(o.baseUrl)}/v1/preview/sites/${o.siteId}`;
  return {
    page: async (q: { route: string; locale: string }) =>
      read<PageDocument>(await send(f, `${base}/pages?${new URLSearchParams(q)}`, { method: 'GET', headers: { authorization: `Bearer ${o.token}` } })),
    media: async (id: string) => send(f, `${base}/media/${id}`, { method: 'GET', headers: { authorization: `Bearer ${o.token}` } }),
  };
}

export interface ManagementOptions {
  /** '' for same-origin (Studio dev proxy). */
  baseUrl: string;
  fetch?: Fetch;
}

export function createManagementClient(o: ManagementOptions) {
  const f = o.fetch ?? globalThis.fetch.bind(globalThis);
  const base = `${trim(o.baseUrl)}/v1/management`;
  let csrf: string | undefined;
  const call = async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, raw?: BodyInit) => {
    const h: Record<string, string> = { accept: 'application/json', ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    if (method !== 'GET' && csrf) h['x-csrf-token'] = csrf;
    const init: RequestInit = { method, headers: h, credentials: 'include' };
    if (raw !== undefined) init.body = raw;
    else if (body !== undefined) init.body = JSON.stringify(body);
    return read<T>(await send(f, `${base}${path}`, init));
  };
  const site = (id: string) => `/sites/${enc(id)}`;
  return {
    async login(email: string, password: string) {
      const r = await call<Schemas['LoginResponse']>('POST', '/auth/login', { email, password });
      csrf = r.data.csrf_token;
      return r.data;
    },
    async logout() {
      await call('POST', '/auth/logout');
      csrf = undefined;
    },
    /** Sliding session expiry: extends the current session. */
    refreshSession: async () => (await call<SessionInfo>('POST', '/auth/session/refresh')).data,
    logoutOtherSessions: async () => (await call<SessionsRevoked>('POST', '/auth/logout-others')).data,
    /** Public (no session): brand of the site whose domain is `domain`, for the login page of admin.<domain>. */
    branding: async (domain: string) => (await call<Schemas['SiteBranding']>('GET', `/branding?domain=${encodeURIComponent(domain)}`)).data,
    me: async () => {
      const r = (await call<MeResponse & { csrf_token?: string }>('GET', '/me')).data;
      if (r.csrf_token) csrf = r.csrf_token;
      return r;
    },
    listPages: async (siteId: string) => (await call<PageList>('GET', `${site(siteId)}/pages`)).data,
    getPage: async (siteId: string, pageId: string) => {
      const r = await call<DraftPage>('GET', `${site(siteId)}/pages/${pageId}`);
      return { data: r.data, etag: r.etag ?? '' };
    },
    createPage: async (siteId: string, body: { route: string; locale: string; template: string; title: string; blocks?: unknown[] }) => {
      const r = await call<{ id: string }>('POST', `${site(siteId)}/pages`, body);
      return { id: r.data.id, etag: r.etag ?? '' };
    },
    savePage: async (siteId: string, pageId: string, ifMatch: string, body: Schemas['SavePageRequest']) => {
      const r = await call<Schemas['SaveResult']>('PUT', `${site(siteId)}/pages/${pageId}`, body, { 'if-match': ifMatch });
      return { etag: r.etag ?? r.data.etag };
    },
    publication: async (siteId: string) =>
      (await call<{ version: number; activeReleaseId: string | null; releases: Array<{ id: string; number: number; note: string | null; createdAt: string }> }>('GET', `${site(siteId)}/publication`)).data,
    publish: async (siteId: string, body: Schemas['PublishRequestBody']) => (await call<PublishResult>('POST', `${site(siteId)}/publish`, body)).data,
    rollback: async (siteId: string, body: Schemas['RollbackRequestBody']) => (await call<PublishResult>('POST', `${site(siteId)}/rollback`, body)).data,
    listMedia: async (siteId: string) => (await call<{ items: Array<{ id: string; width: number; height: number; name: string | null; url: string }> }>('GET', `${site(siteId)}/media`)).data,
    uploadMedia: async (siteId: string, file: Blob, name?: string) =>
      (await call<MediaUploaded>('POST', `${site(siteId)}/media`, undefined, { 'content-type': file.type, ...(name ? { 'x-filename': name } : {}) }, file)).data,
    previewToken: async (siteId: string) => (await call<Schemas['PreviewToken']>('POST', `${site(siteId)}/preview-tokens`, {})).data,
    createSite: async (body: Schemas['CreateSiteRequest']) => (await call<Schemas['CreateSiteResponse']>('POST', '/sites', body)).data,
    /** Site settings (site admin or super). */
    getSite: async (siteId: string) => (await call<SiteSettings>('GET', site(siteId))).data,
    updateSite: async (siteId: string, body: { name?: string; domain?: string; siteUrl?: string; revalidateUrl?: string; logoUrl?: string; cloudflareZoneId?: string; deliveryTokensVisible?: boolean; adminMenuVisible?: boolean; adminFeatures?: AdminFeatures; mediaSettings?: MediaSettings }) =>
      (await call<SiteSettings>('PUT', site(siteId), body)).data,
    addMember: async (siteId: string, body: AddMemberRequest) =>
      (await call<AddMemberResult>('POST', `${site(siteId)}/members`, body)).data,
    /** Site admins only (403 otherwise). */
    listMembers: async (siteId: string) => (await call<Schemas['MemberList']>('GET', `${site(siteId)}/members`)).data,
    /** 409 `last_admin`-style conflict when it would remove the site's last admin. */
    updateMember: async (siteId: string, userId: string, body: MemberUpdate) =>
      (await call<Member>('PATCH', `${site(siteId)}/members/${enc(userId)}`, body)).data,
    /** 409 when removing the site's last admin. */
    removeMember: async (siteId: string, userId: string) => {
      await call<undefined>('DELETE', `${site(siteId)}/members/${enc(userId)}`);
    },
    /** Role catalog (any signed-in user). */
    listRoles: async () => (await call<Schemas['SiteRoleList']>('GET', '/roles')).data,
    /** Super admin. 409 `role_exists`. */
    createRole: async (body: SiteRoleBody) => (await call<SiteRoleInfo>('POST', '/roles', body)).data,
    /** Super admin. 409 when Admin would lose a permission or a site would lose its last admin. */
    updateRole: async (key: string, body: Omit<SiteRoleBody, 'key'>) => (await call<SiteRoleInfo>('PUT', `/roles/${enc(key)}`, body)).data,
    /** Super admin. 409 for built-ins or roles still assigned. */
    deleteRole: async (key: string) => {
      await call<undefined>('DELETE', `/roles/${enc(key)}`);
    },
    /** Newest first; pass the previous page's `nextCursor` as `before`. */
    listAuditLog: async (siteId: string, q: { before?: number; limit?: number; action?: string } = {}) => {
      const p = new URLSearchParams();
      if (q.before != null) p.set('before', String(q.before));
      if (q.limit != null) p.set('limit', String(q.limit));
      if (q.action) p.set('action', q.action);
      const qs = p.toString();
      return (await call<AuditPage>('GET', `${site(siteId)}/audit-log${qs ? `?${qs}` : ''}`)).data;
    },
    // ── Forms & leads (needs edit_content) ──
    /** Newest first; `total` counts every match for pagination. */
    listFormSubmissions: async (siteId: string, q: { status?: FormStatus; form?: string; limit?: number; offset?: number } = {}) => {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(q)) if (v != null && v !== '') p.set(k, String(v));
      const qs = p.toString();
      return (await call<FormSubmissionList>('GET', `${site(siteId)}/form-submissions${qs ? `?${qs}` : ''}`)).data;
    },
    /** Counts for the dashboard; `tz` (IANA) defines "today" and "this week" (default UTC). */
    formSubmissionStats: async (siteId: string, tz?: string) =>
      (await call<FormStats>('GET', `${site(siteId)}/form-submissions/stats${tz ? `?tz=${encodeURIComponent(tz)}` : ''}`)).data,
    getFormSubmission: async (siteId: string, id: string) =>
      (await call<FormSubmission>('GET', `${site(siteId)}/form-submissions/${enc(id)}`)).data,
    /** Status and/or internal note (empty string clears the note). Audited. */
    updateFormSubmission: async (siteId: string, id: string, body: { status?: FormStatus; note?: string }) =>
      (await call<FormSubmission>('PATCH', `${site(siteId)}/form-submissions/${enc(id)}`, body)).data,
    /** Delete for good; only spam or archived submissions (409 otherwise). Audited. */
    deleteFormSubmission: async (siteId: string, id: string) => {
      await call<undefined>('DELETE', `${site(siteId)}/form-submissions/${enc(id)}`);
    },
    /** Mint a delivery token for the site's renderer; the plain `token` is only returned here. */
    createDeliveryToken: async (siteId: string, name?: string) =>
      (await call<{ id: string; name: string; token: string }>('POST', `${site(siteId)}/delivery-tokens`, name ? { name } : {})).data,
    listDeliveryTokens: async (siteId: string) =>
      (await call<{ items: DeliveryTokenInfo[] }>('GET', `${site(siteId)}/delivery-tokens`)).data,
    revokeDeliveryToken: async (siteId: string, tokenId: string) => {
      await call<undefined>('DELETE', `${site(siteId)}/delivery-tokens/${enc(tokenId)}`);
    },
    /** Same-origin URL of a media item's bytes (session auth). */
    mediaContentUrl: (siteId: string, mediaId: string) => `${base}${site(siteId)}/media/${mediaId}/content`,

    // ── Collections ──
    listCollections: async (siteId: string) =>
      (await call<{ items: CollectionDef[] }>('GET', `${site(siteId)}/collections`)).data,
    createCollection: async (siteId: string, body: CreateCollectionBody) =>
      (await call<CollectionDef>('POST', `${site(siteId)}/collections`, body)).data,
    updateCollection: async (siteId: string, slug: string, body: UpdateCollectionBody) =>
      (await call<CollectionDef>('PUT', `${site(siteId)}/collections/${enc(slug)}`, body)).data,
    /** 409 `collection_not_empty` while the collection still has documents. */
    deleteCollection: async (siteId: string, slug: string) => {
      await call<undefined>('DELETE', `${site(siteId)}/collections/${enc(slug)}`);
    },

    // ── Documents ──
    listDocuments: async (siteId: string, collectionSlug: string) =>
      (await call<{ items: DocumentSummary[] }>('GET', `${site(siteId)}/collections/${enc(collectionSlug)}/documents`)).data,
    createDocument: async (siteId: string, collectionSlug: string, body: { locale?: string; data: Record<string, unknown> }) => {
      const r = await call<DocumentDraft>('POST', `${site(siteId)}/collections/${enc(collectionSlug)}/documents`, body);
      return { data: r.data, etag: r.etag ?? '' };
    },
    getDocument: async (siteId: string, collectionSlug: string, docId: string) => {
      const r = await call<DocumentDraft>('GET', `${site(siteId)}/collections/${enc(collectionSlug)}/documents/${enc(docId)}`);
      return { data: r.data, etag: r.etag ?? '' };
    },
    saveDocument: async (siteId: string, collectionSlug: string, docId: string, ifMatch: string, body: { data: Record<string, unknown>; status?: string }) => {
      const r = await call<{ etag: string }>('PUT', `${site(siteId)}/collections/${enc(collectionSlug)}/documents/${enc(docId)}`, body, { 'if-match': ifMatch });
      return { etag: r.etag ?? r.data.etag };
    },
    deleteDocument: async (siteId: string, collectionSlug: string, docId: string) => {
      await call<undefined>('DELETE', `${site(siteId)}/collections/${enc(collectionSlug)}/documents/${enc(docId)}`);
    },
  };
}

// ── Collection/Document types ──

export interface CollectionDef {
  id: string;
  slug: string;
  label: string;
  labelSingular: string;
  fields: FieldDef[];
  settings: Record<string, unknown>;
  sortOrder: number;
  document_count?: number;
}

export interface FieldDef {
  name: string;
  type: string;
  required: boolean;
  label: string;
  admin?: { position?: string; width?: string; sizeHint?: string; editor?: string };
  [key: string]: unknown;
}

export interface CreateCollectionBody {
  slug: string;
  label: string;
  labelSingular: string;
  fields?: FieldDef[];
  settings?: Record<string, unknown>;
}

export interface UpdateCollectionBody {
  label?: string;
  labelSingular?: string;
  fields?: FieldDef[];
  settings?: Record<string, unknown>;
}

export interface MediaSettings {
  maxUploadBytes?: number;
  maxWidth?: number;
  maxHeight?: number;
  convertToWebp?: boolean;
  webpQuality?: number;
}

export interface SiteSettings {
  id: string;
  slug: string;
  name: string;
  domain: string | null;
  siteUrl: string | null;
  revalidateUrl: string | null;
  logoUrl: string | null;
  cloudflareZoneId: string | null;
  deliveryTokensVisible: boolean;
  adminMenuVisible: boolean;
  adminFeatures: AdminFeatures;
  mediaSettings?: MediaSettings;
  /** Seed runner ledger: migration file → ops done. */
  seedState?: Record<string, number>;
}

export interface DeliveryTokenInfo {
  id: string;
  name: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface DocumentSummary {
  id: string;
  locale: string;
  status: string;
  etag: string;
  createdAt: string;
  updatedAt: string;
  title?: string;
  /** Head revision's `data.date` as raw text, null when the document has none. */
  date?: string | null;
  publishedRev?: number | null;
  hasUnpublishedChanges?: boolean;
}

export interface DocumentDraft {
  id: string;
  collectionId: string;
  locale: string;
  status: string;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  publishedRev?: number | null;
  hasUnpublishedChanges?: boolean;
}
export * from './content.js';
export * from './page-cache.js';
export * from './editor-bridge.js';
export * from './edge-cache.js';
export * from './forms.js';
