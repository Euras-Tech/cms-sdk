import { describe, expect, it } from 'vitest';
import { submitForm } from '../src/forms.js';

const opts = (respond: () => Response | Promise<Response>, seen: { url?: string; body?: string } = {}) => ({
  apiUrl: 'https://api.example.com/',
  siteId: 'site-1',
  fetch: (async (url: string, init: RequestInit) => {
    seen.url = url;
    seen.body = String(init.body);
    return respond();
  }) as unknown as typeof globalThis.fetch,
});
const body = { form: 'contact', name: 'Amina', email: 'a@example.com', extra: {} };

describe('submitForm', () => {
  it('posts JSON to the public endpoint and reports success', async () => {
    const seen: { url?: string; body?: string } = {};
    expect(await submitForm(opts(() => Response.json({ status: 'received' }, { status: 202 }), seen), body)).toEqual({ ok: true });
    expect(seen.url).toBe('https://api.example.com/v1/forms/sites/site-1/submissions');
    expect(JSON.parse(seen.body!)).toEqual(body);
  });

  it('maps 422 pointers to field names', async () => {
    const r = await submitForm(opts(() => Response.json({ errors: [{ pointer: '/email', detail: 'invalid' }, { pointer: '/extra/arrival', detail: 'too long' }] }, { status: 422 })), body);
    expect(r).toEqual({ ok: false, status: 422, errors: [{ field: 'email', detail: 'invalid' }, { field: 'arrival', detail: 'too long' }] });
  });

  it('reports rate limits and network errors without throwing', async () => {
    expect(await submitForm(opts(() => new Response(null, { status: 429 })), body)).toEqual({ ok: false, status: 429, errors: [] });
    expect(await submitForm(opts(() => Promise.reject(new Error('offline'))), body)).toEqual({ ok: false, status: 0, errors: [] });
  });
});
