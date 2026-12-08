// Public form submissions (Forms & Leads), safe to call from the browser: no token, the API checks the
// page's Origin against the site's URLs.
import type { components } from './generated/schema.js';

/** `extra`: form-specific fields (dates, guests...), up to 30 keys; the OpenAPI schema leaves it untyped. */
export type FormSubmitRequest = Omit<components['schemas']['FormSubmitRequest'], 'extra'> & {
  extra: Record<string, string | number | boolean>;
};

export interface SubmitFormOptions {
  apiUrl: string;
  siteId: string;
  fetch?: typeof globalThis.fetch;
}

/** One invalid field: `field` is the last segment of the error pointer, e.g. "email" or "arrival". */
export interface FormFieldError {
  field: string;
  detail: string;
}

export type SubmitFormResult =
  | { ok: true }
  /** status: 422 invalid fields (see errors), 429 too many, 403 origin not allowed, 0 network error, else server error. */
  | { ok: false; status: number; errors: FormFieldError[] };

export async function submitForm(o: SubmitFormOptions, body: FormSubmitRequest): Promise<SubmitFormResult> {
  const f = o.fetch ?? globalThis.fetch.bind(globalThis);
  const url = `${o.apiUrl.replace(/\/+$/, '')}/v1/forms/sites/${encodeURIComponent(o.siteId)}/submissions`;
  let res: Response;
  try {
    res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    return { ok: false, status: 0, errors: [] };
  }
  if (res.ok) return { ok: true };
  const problem = res.status === 422 ? ((await res.json().catch(() => ({}))) as { errors?: { pointer?: string; detail?: string }[] }) : {};
  const errors = (problem.errors ?? []).map((e) => ({ field: String(e.pointer ?? '').split('/').pop() ?? '', detail: e.detail ?? '' }));
  return { ok: false, status: res.status, errors };
}
