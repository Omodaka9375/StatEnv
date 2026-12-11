import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../src/serve.js';
import { createClient } from '../src/client.js';

// Local echo upstream: answers with the request's method and headers as JSON.
// Endpoints starting with /cookies also set two Set-Cookie headers.
const echo = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/cookies')) {
      res.setHeader('Set-Cookie', ['session=abc; Path=/', 'theme=dark; Path=/']);
    }
    res.end(JSON.stringify({ method: req.method, headers: req.headers }));
  });
});

describe('Header forwarding and credentials (self-host)', () => {
  let server;
  let port;
  let env;

  beforeAll(async () => {
    await new Promise((resolve) => echo.listen(0, '127.0.0.1', resolve));
    const echoPort = echo.address().port;

    process.env.STATENV_KV_DB = join(mkdtempSync(join(tmpdir(), 'statenv-test-')), 'kv.db');
    process.env.DEMO_WHOAMI_KEY = 'test-secret';
    process.env.DEMO_COOKIES_KEY = 'test-secret';
    process.env.DEMO_PUBLISH_TOKEN = 'publish-secret';

    const config = {
      demo: {
        origins: ['https://demo.test'],
        credentials: true, // app-wide: KV responses and API defaults
        publish: 'DEMO_PUBLISH_TOKEN', // enables /demo/publish/{key}
        apis: {
          whoami: {
            url: `http://127.0.0.1:${echoPort}/whoami`,
            secret: 'DEMO_WHOAMI_KEY',
            method: 'GET',
            passHeaders: ['Authorization', 'X-Trace'],
            auth: { in: 'header', name: 'X-Api-Key' },
          },
          cookies: {
            url: `http://127.0.0.1:${echoPort}/cookies/with`,
            secret: 'DEMO_COOKIES_KEY',
            method: 'GET',
            passCookies: true,
          },
          nocookies: {
            url: `http://127.0.0.1:${echoPort}/cookies/without`,
            secret: 'DEMO_COOKIES_KEY',
            method: 'GET',
          },
        },
      },
    };

    server = start({ port: 0, config });
    await new Promise((resolve) => server.on('listening', resolve));
    port = server.address().port;

    env = createClient({
      baseUrl: `http://127.0.0.1:${port}`,
      appName: 'demo',
      origin: 'https://demo.test',
    });
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => echo.close(resolve));
  });

  it('forwards whitelisted client headers and injects the secret header', async () => {
    const echoResponse = await env.get(
      'whoami',
      {},
      { Authorization: 'Bearer user-jwt', 'X-Trace': 'abc' }
    );

    expect(echoResponse.headers.authorization).toBe('Bearer user-jwt');
    expect(echoResponse.headers['x-trace']).toBe('abc');
    expect(echoResponse.headers['x-api-key']).toBe('test-secret');
  });

  it('does not forward non-whitelisted headers', async () => {
    const echoResponse = await env.get('whoami', {}, { 'X-Evil': 'payload' });
    expect(echoResponse.headers['x-evil']).toBeUndefined();
  });

  it('sends credentials CORS headers with exact origin echo', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/demo/whoami`, {
      headers: { Origin: 'https://demo.test' },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://demo.test');
    expect(response.headers.get('Vary')).toContain('Origin');
  });

  it('does not send allow-credentials for other origins', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/demo/whoami`, {
      headers: { Origin: 'https://evil.test' },
    });

    expect(response.status).toBe(403);
  });

  it('forwards upstream Set-Cookie when passCookies is enabled', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/demo/cookies`, {
      headers: { Origin: 'https://demo.test' },
    });

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual(['session=abc; Path=/', 'theme=dark; Path=/']);
  });

  it('strips Set-Cookie by default', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/demo/nocookies`, {
      headers: { Origin: 'https://demo.test' },
    });

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('preflight advertises credentials and the KV methods', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/demo/whoami`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://demo.test' },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(response.headers.get('Access-Control-Allow-Methods')).toContain('DELETE');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://demo.test');
  });

  describe('Publishing (CMS)', () => {
    const ORIGIN = { Origin: 'https://demo.test' }; // browsers send Origin on every cross-origin fetch
    const token = { Authorization: 'Bearer publish-secret', ...ORIGIN };
    const base = () => `http://127.0.0.1:${port}/demo/publish/page`;

    it('stores and returns a versioned snapshot', async () => {
      const put = await fetch(base(), {
        method: 'PUT',
        headers: { ...token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Hello' }),
      });
      expect(put.status).toBe(200);
      const putData = await put.json();
      expect(putData.version).toEqual(expect.any(String));

      const get = await fetch(base(), { headers: ORIGIN });
      expect(get.status).toBe(200);
      const getData = await get.json();
      expect(getData.snapshot).toEqual({ title: 'Hello' });
      expect(getData.version).toBe(putData.version);
    });

    it('rejects stale versions with 409 and the current snapshot', async () => {
      // Writer A creates the first version
      const a = await (
        await fetch(base(), { method: 'PUT', headers: token, body: '{"v":1}' })
      ).json();

      // Writer B rebases on A and wins
      const b = await fetch(base(), {
        method: 'PUT',
        headers: { ...token, 'X-Version': a.version },
        body: JSON.stringify({ v: 2 }),
      });
      expect(b.status).toBe(200);
      const bVersion = (await b.json()).version;

      // Writer C is still on A's (now stale) version
      const conflict = await fetch(base(), {
        method: 'PUT',
        headers: { ...token, 'X-Version': a.version },
        body: JSON.stringify({ v: 3 }),
      });
      expect(conflict.status).toBe(409);
      const conflictData = await conflict.json();
      expect(conflictData.snapshot).toEqual({ v: 2 });
      expect(conflictData.version).toBe(bVersion);

      // Rebasing on the current version succeeds
      const ok = await fetch(base(), {
        method: 'PUT',
        headers: { ...token, 'X-Version': bVersion },
        body: JSON.stringify({ v: 3 }),
      });
      expect(ok.status).toBe(200);
    });

    it('requires the publish token for writes', async () => {
      const noToken = await fetch(base(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...ORIGIN },
        body: JSON.stringify({ hack: true }),
      });
      expect(noToken.status).toBe(401);

      const wrongToken = await fetch(base(), {
        method: 'PUT',
        headers: { Authorization: 'Bearer nope', ...ORIGIN },
        body: JSON.stringify({ hack: true }),
      });
      expect(wrongToken.status).toBe(401);
    });

    it('reads stay public and unauthenticated PUTs never change stored data', async () => {
      const get = await fetch(base(), { headers: ORIGIN });
      expect(get.status).toBe(200);
      expect((await get.json()).snapshot).toEqual({ v: 3 }); // unchanged by the 401 attempts
    });

    it('speaks the RatatUI cfAdapter protocol end to end', async () => {
      // Minimal re-implementation of RatatUI's cfAdapter contract:
      // load() -> { snapshot, version } | null; persist() -> { version } | 409 CommitConflict
      const adapterBase = () => `http://127.0.0.1:${port}/demo/publish/cms-page`;
      const adapter = {
        async load() {
          const res = await fetch(adapterBase(), { headers: ORIGIN });
          if (res.status === 404) return null;
          if (!res.ok) throw new Error(`cf load: ${res.status}`);
          const data = await res.json();
          return { snapshot: data.snapshot, version: data.version ?? null };
        },
        async persist(snapshot, { version }) {
          const res = await fetch(adapterBase(), {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer publish-secret',
              ...ORIGIN,
              ...(version ? { 'X-Version': version } : {}),
            },
            body: JSON.stringify(snapshot),
          });
          if (res.status === 409) {
            const server = await res.json().catch(() => null);
            const err = new Error('CommitConflict');
            err.conflict = { snapshot: server?.snapshot ?? null, version: server?.version ?? null };
            throw err;
          }
          if (!res.ok) throw new Error(`cf persist: ${res.status}`);
          const result = await res.json();
          return { version: result.version ?? null };
        },
      };

      const first = await adapter.persist({ headline: 'v1' }, { version: null });
      const loaded = await adapter.load();
      expect(loaded).toEqual({ snapshot: { headline: 'v1' }, version: first.version });

      // Two editors: B loads while still on the first version, A publishes first.
      // B's write is then stale and gets the current state back.
      const staleVersion = first.version;
      await adapter.persist({ headline: 'v2' }, { version: staleVersion });

      let conflict;
      try {
        await adapter.persist({ headline: 'v3' }, { version: staleVersion });
      } catch (e) {
        conflict = e;
      }
      expect(conflict.conflict).toEqual({
        snapshot: { headline: 'v2' },
        version: expect.any(String),
      });

      // rebase and succeed
      const rebased = await adapter.persist(
        { headline: 'v3' },
        { version: conflict.conflict.version }
      );
      expect((await adapter.load()).snapshot).toEqual({ headline: 'v3' });
      expect(rebased.version).not.toBe(staleVersion);
    });
  });
});
