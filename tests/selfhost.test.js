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

    const config = {
      demo: {
        origins: ['https://demo.test'],
        credentials: true, // app-wide: KV responses and API defaults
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
});
