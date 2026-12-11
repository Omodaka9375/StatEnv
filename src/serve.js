#!/usr/bin/env node
/**
 * StatEnv self-host entrypoint for Node.js.
 *
 * Runs the exact same Worker handler on Node. Two adapters, nothing else:
 * - env: process.env (secrets via EnvironmentFile in production)
 * - caches.default: in-memory shim (single process, so truly global)
 *
 * TLS is expected to be terminated by a reverse proxy. See deploy/Caddyfile.
 */

import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import worker from './index.js';

const PORT = Number(process.env.PORT) || 8080;

// Node has no Cache API. Store small text payloads with their TTL.
// The worker only caches GET responses and always passes a clone, so the
// response handed to put() is safe to consume here.
const cacheStore = new Map(); // cache key url -> { text, status, headers, expiresAt }

globalThis.caches = {
  default: {
    async match(request) {
      const entry = cacheStore.get(request.url);
      if (!entry) return undefined;
      if (Date.now() > entry.expiresAt) {
        cacheStore.delete(request.url);
        return undefined;
      }
      return new Response(entry.text, { status: entry.status, headers: entry.headers });
    },
    async put(request, response) {
      const maxAge = Number(
        (response.headers.get('Cache-Control') || '').match(/max-age=(\d+)/)?.[1] || 0
      );
      if (!maxAge) return;
      const clone = response.clone();
      cacheStore.set(request.url, {
        text: await clone.text(),
        status: clone.status,
        headers: Object.fromEntries(clone.headers),
        expiresAt: Date.now() + maxAge * 1000,
      });
    },
  },
};

async function handle(req, res) {
  try {
    const host = req.headers.host || `127.0.0.1:${PORT}`;
    const url = `http://${host}${req.url}`;

    // Buffer the body (proxy payloads are small JSON; no streaming needed)
    let body;
    if (!['GET', 'HEAD'].includes(req.method)) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = Buffer.concat(chunks);
    }

    const request = new Request(url, {
      method: req.method,
      headers: req.headers,
      body,
    });

    const response = await worker.fetch(request, process.env, {
      waitUntil: (promise) => promise.catch(() => {}),
    });

    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('StatEnv error:', error.message);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
    }
    res.end(JSON.stringify({ error: 'Internal server error' }));
  }
}

// Only auto-start when run directly (node src/serve.js). Importable for tests.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const server = createServer(handle);
  server.listen(PORT, '127.0.0.1', () => {
    console.log(
      `StatEnv listening on http://127.0.0.1:${PORT} (loopback only - put TLS in front, see deploy/Caddyfile)`
    );
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}
