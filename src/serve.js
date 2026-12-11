#!/usr/bin/env node
/**
 * StatEnv self-host entrypoint for Node.js.
 *
 * Runs the same Worker handler on Node. Adapters, nothing else:
 * - env: process.env (secrets via EnvironmentFile in production)
 * - caches.default: in-memory shim (single process, so truly global)
 * - KV storage: SQLite-backed env.KV (statenv-kv.db, or STATENV_KV_DB path)
 * - config: statenv.config.json (or .statenvrc / .statenv.json) in the
 *   current directory, or the path in STATENV_CONFIG. Without a config
 *   file, the APP_CONFIG baked into the package is used.
 *
 * TLS is expected to be terminated by a reverse proxy. See deploy/Caddyfile.
 */

import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import worker, { createFetch } from './index.js';

const CONFIG_FILES = ['statenv.config.json', '.statenvrc', '.statenv.json'];

/**
 * SQLite-backed KV adapter matching the Cloudflare KV binding API
 * (get/put/delete). One database file; the worker namespaces keys per app.
 * Uses node:sqlite (Node 22+).
 */
async function createSqliteKV(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)');
  const getStmt = db.prepare('SELECT value FROM kv WHERE key = ?');
  const putStmt = db.prepare(
    'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  const delStmt = db.prepare('DELETE FROM kv WHERE key = ?');
  return {
    async get(key) {
      const row = getStmt.get(key);
      return row ? row.value : null;
    },
    async put(key, value) {
      putStmt.run(key, value);
    },
    async delete(key) {
      delStmt.run(key);
    },
  };
}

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

function loadConfigFile() {
  const explicit = process.env.STATENV_CONFIG;
  const candidates = explicit ? [explicit] : CONFIG_FILES;
  for (const file of candidates) {
    const path = resolve(process.cwd(), file);
    if (existsSync(path)) {
      return { config: JSON.parse(readFileSync(path, 'utf-8')), source: path };
    }
  }
  return { config: null, source: null };
}

async function handle(req, res, handler, env) {
  try {
    const host = req.headers.host || `127.0.0.1:${res.socket.localPort}`;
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

    const response = await handler(request, env, {
      waitUntil: (promise) => promise.catch(() => {}),
    });

    // Use the raw array form of writeHead: it is the only way to keep
    // multiple Set-Cookie headers (object form collapses duplicates).
    const cookies = response.headers.getSetCookie();
    if (cookies.length) {
      const raw = [];
      for (const [k, v] of Object.entries(response.headers)) {
        if (k.toLowerCase() !== 'set-cookie') raw.push(k, v);
      }
      for (const cookie of cookies) raw.push('Set-Cookie', cookie);
      res.writeHead(response.status, raw);
    } else {
      res.writeHead(response.status, Object.fromEntries(response.headers));
    }
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('StatEnv error:', error.message);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
    }
    res.end(JSON.stringify({ error: 'Internal server error' }));
  }
}

/**
 * Start the self-hosted server. Returns the http.Server.
 * Config: pass an explicit app config object, or null to use the
 * APP_CONFIG baked into the package. A SQLite KV adapter is attached
 * asynchronously; until it is ready, kv endpoints return 500.
 */
export function start({ port = Number(process.env.PORT) || 8080, config = null } = {}) {
  const handler = config ? createFetch(config) : worker.fetch;
  const env = { ...process.env };

  const dbPath = process.env.STATENV_KV_DB || resolve(process.cwd(), 'statenv-kv.db');
  createSqliteKV(dbPath)
    .then((kv) => {
      env.KV = kv;
    })
    .catch((error) => {
      console.warn(`KV storage unavailable (${error.message}) - apps with kv: true will 500`);
    });

  const server = createServer((req, res) => handle(req, res, handler, env));
  server.listen(port, '127.0.0.1', () => {
    console.log(
      `StatEnv listening on http://127.0.0.1:${port} (loopback only - put TLS in front, see deploy/Caddyfile)`
    );
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
  return server;
}

// Only auto-start when run directly (node src/serve.js). Importable for tests.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { config, source } = loadConfigFile();
  if (source) {
    console.log(`Using config from ${source}`);
  } else {
    console.log('No config file found - using the default APP_CONFIG baked into the package');
  }
  start({ config });
}
