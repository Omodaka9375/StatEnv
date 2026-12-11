/**
 * StatEnv client helper for static sites.
 *
 * Zero dependencies. Works in the browser (ESM) and Node 18+.
 * Get it from the npm package, a CDN, or copy the file next to your site.
 *
 *   import { createClient } from 'statenv/src/client.js';
 *   const env = createClient({ baseUrl: 'https://statenv.example.com', appName: 'myblog' });
 *   const weather = await env.get('weather', { q: 'London' });
 *   await env.post('analytics', { event: 'page_view' });
 *   await env.kv.put('visits', 1);
 *
 * Throws on non-2xx responses; the error carries `status` and the parsed
 * response body as `data`.
 */

export function createClient({ baseUrl, appName, origin, credentials }) {
  if (!baseUrl) throw new Error('createClient: baseUrl is required');
  if (!appName) throw new Error('createClient: appName is required');

  const base = `${baseUrl.replace(/\/+$/, '')}/${appName}`;
  const extraHeaders = origin ? { Origin: origin } : {};

  async function call(path, options = {}) {
    const response = await fetch(`${base}${path}`, {
      ...options,
      ...(credentials ? { credentials } : {}),
      headers: { ...extraHeaders, ...options.headers },
    });
    const isJson = (response.headers.get('Content-Type') || '').includes('json');
    const data = isJson ? await response.json() : await response.text();
    if (!response.ok) {
      const detail =
        typeof data?.error === 'string'
          ? data.error
          : data?.error?.message || (data ? JSON.stringify(data) : `HTTP ${response.status}`);
      const error = new Error(detail);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  return {
    /** GET /{app}/{api}?params - returns parsed JSON. headers: extra request headers */
    get(api, params = {}, headers = {}) {
      const query = new URLSearchParams(
        Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
      );
      return call(`/${api}${query.toString() ? `?${query}` : ''}`, { headers });
    },

    /** POST /{app}/{api} with a JSON body. headers: extra request headers */
    post(api, body, headers = {}) {
      return call(`/${api}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    },

    /** Key-value storage (must be enabled for the app: kv: true) */
    kv: {
      get(key) {
        return call(`/kv/${key}`);
      },
      put(key, value) {
        return call(`/kv/${key}`, {
          method: 'PUT',
          body: typeof value === 'string' ? value : JSON.stringify(value),
        });
      },
      del(key) {
        return call(`/kv/${key}`, { method: 'DELETE' });
      },
    },
  };
}
