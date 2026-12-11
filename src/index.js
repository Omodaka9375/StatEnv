/**
 * StatEnv - Secure API Proxy for Static Apps
 *
 * Proxies API requests with secrets that never leave the Worker
 * Your static apps call the Worker, Worker calls external APIs with secrets
 * Secrets are never exposed to the browser - actually secure!
 */

// Rate Limiting Configuration
const RATE_LIMIT = {
  maxRequests: 100, // Maximum requests per window
  windowMs: 60000, // Time window in milliseconds (1 minute)
  perIP: true, // Rate limit per IP address
  perApp: false, // Rate limit per app (if true, limits apply to entire app)
};

// In-memory rate limit storage
// Fallback only (per-isolate, resets on restart). In production the
// Cloudflare Rate Limiting binding (see wrangler.toml) is used instead.
const rateLimitStore = new Map();

// App Configuration
// Define API endpoints that this Worker will proxy
export const APP_CONFIG = {
  myblog: {
    origins: ['http://localhost:5500'],
    kv: true, // enables /myblog/kv/{key} storage
    publish: 'MYBLOG_PUBLISH_TOKEN', // enables /myblog/publish/{key} (CMS writes)
    apis: {
      weather: {
        url: 'https://api.weatherapi.com/v1/current.json',
        secret: 'MYBLOG_WEATHER_KEY',
        method: 'GET',
        params: ['q'], // Allowed query params
        cache: 300, // Cache for 5 minutes
      },
      analytics: {
        url: 'https://api.example.com/track',
        secret: 'MYBLOG_ANALYTICS_KEY',
        method: 'POST',
        bodyFields: ['event', 'data'], // Allowed body fields
      },
    },
  },
  myshop: {
    origins: ['https://shop.com', 'http://localhost:8080'],
    kv: true,
    apis: {
      stripe: {
        url: 'https://api.stripe.com/v1/payment_intents',
        secret: 'MYSHOP_STRIPE_KEY',
        method: 'POST',
        bodyFields: ['amount', 'currency'],
      },
    },
  },
};

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx, APP_CONFIG);
  },
};

/**
 * Build a fetch handler from an explicit app config object.
 * Used for self-hosting (npm install, config from statenv.config.json).
 * Shape: { appName: { origins: [...], apis: { apiName: {...} } } }
 */
export function createFetch(appConfig) {
  return async function fetch(request, env, ctx) {
    return handleRequest(request, env, ctx, appConfig);
  };
}

async function handleRequest(request, env, ctx, config) {
  // Handle CORS preflight
  if (request.method === 'OPTIONS') {
    return handleCORS(request);
  }

  try {
    const url = new URL(request.url);
    const pathParts = url.pathname.split('/').filter(Boolean);

    // Route: /{appName}/{apiName}
    if (pathParts.length < 2) {
      return jsonResponse(
        {
          error: 'Invalid route. Use /{appName}/{apiName}',
          example: '/myblog/weather?q=London',
        },
        404
      );
    }

    const [appName, apiName, ...keyParts] = pathParts;

    // Validate app exists
    const appConfig = config[appName];
    if (!appConfig) {
      return jsonResponse(
        {
          error: 'Unknown app',
          availableApps: Object.keys(config),
        },
        404
      );
    }

    // Validate API exists (the "kv" and "publish" names are reserved when enabled)
    const apiConfig = appConfig.apis[apiName];
    if (!apiConfig) {
      const reserved =
        (apiName === 'kv' && appConfig.kv) || (apiName === 'publish' && appConfig.publish);
      if (!reserved) {
        return jsonResponse(
          {
            error: 'Unknown API endpoint',
            availableApis: Object.keys(appConfig.apis),
          },
          404
        );
      }
    }

    // Validate origin (strict: compare parsed origins, not string prefixes)
    const origin = request.headers.get('Origin') || '';
    const referer = request.headers.get('Referer') || '';

    if (!isOriginAllowed(appConfig.origins, origin, referer)) {
      console.log(`Blocked request from origin: ${origin || referer}`);
      return jsonResponse({ error: 'Forbidden' }, 403);
    }

    // Rate limiting
    const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rateLimitKey = RATE_LIMIT.perIP ? clientIP : appName;
    const rateLimit = await checkRateLimit(rateLimitKey, env);

    if (!rateLimit.allowed) {
      const resetIn = Math.ceil((rateLimit.resetAt - Date.now()) / 1000);
      console.log(`Rate limit exceeded for ${rateLimitKey}`);
      return new Response(
        JSON.stringify({
          error: 'Too Many Requests',
          message: `Rate limit exceeded. Try again in ${resetIn} seconds.`,
          retryAfter: resetIn,
        }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': resetIn.toString(),
            'X-RateLimit-Limit': RATE_LIMIT.maxRequests.toString(),
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': rateLimit.resetAt.toString(),
            'Access-Control-Allow-Origin': origin || '*',
          },
        }
      );
    }

    // Key-value storage: /{app}/kv/{key} (must be enabled per app: kv: true)
    if (apiName === 'kv') {
      return handleKV(request, env, appName, keyParts, appConfig, origin, rateLimit);
    }

    // Content publishing: /{app}/publish/{key} (must be enabled per app:
    // publish: 'APP_PUBLISH_TOKEN'). Speaks the CMS adapter protocol.
    if (apiName === 'publish') {
      return handlePublish(request, env, appName, keyParts, appConfig, origin, rateLimit);
    }

    // Check cache first (GET only - the Cache API does not cache other methods)
    if (apiConfig.cache && apiConfig.method === 'GET') {
      const cache = caches.default;
      const cacheKey = buildCacheKey(request, apiConfig);
      const cachedResponse = await cache.match(cacheKey);

      if (cachedResponse) {
        console.log(`Cache HIT for ${appName}/${apiName}`);
        // Add rate limit headers to cached response
        const response = new Response(cachedResponse.body, cachedResponse);
        response.headers.set('X-Cache', 'HIT');
        response.headers.set('X-RateLimit-Limit', RATE_LIMIT.maxRequests.toString());
        response.headers.set('X-RateLimit-Remaining', rateLimit.remaining.toString());
        response.headers.set('X-RateLimit-Reset', rateLimit.resetAt.toString());
        return addCORSHeaders(response, origin, apiConfig.credentials || appConfig.credentials);
      }
      console.log(`Cache MISS for ${appName}/${apiName}`);
    }

    // Get the secret for this API
    const secretValue = env[apiConfig.secret];
    if (!secretValue) {
      console.error(`Secret ${apiConfig.secret} not found`);
      return jsonResponse({ error: 'Configuration error' }, 500);
    }

    // Build the API request
    const proxyUrl = new URL(apiConfig.url);

    // Secret placement. Default: query param "key" for GET, body field "key"
    // for POST. Override per API with:
    //   auth: { in: 'query' | 'header' | 'body', name: 'Authorization' }
    const auth =
      apiConfig.auth ||
      (apiConfig.method === 'GET' ? { in: 'query', name: 'key' } : { in: 'body', name: 'key' });

    // Forward whitelisted query params (GET)
    if (apiConfig.method === 'GET' && apiConfig.params) {
      for (const param of apiConfig.params) {
        const value = url.searchParams.get(param);
        if (value) {
          proxyUrl.searchParams.set(param, value);
        }
      }
    }

    // Make the proxied request with timeout
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000); // 10 second timeout

    const proxyOptions = {
      method: apiConfig.method,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'StatEnv-Proxy/1.0',
      },
      signal: controller.signal,
    };

    // Forward whitelisted client headers (per-user auth like JWTs).
    // Infrastructure headers are never forwarded; the secret (below) wins
    // on name collision.
    if (apiConfig.passHeaders) {
      for (const name of apiConfig.passHeaders) {
        if (FORBIDDEN_FORWARD_HEADERS.has(name.toLowerCase())) continue;
        const value = request.headers.get(name);
        if (value !== null) {
          proxyOptions.headers[name] = value;
        }
      }
    }

    if (auth.in === 'header') {
      proxyOptions.headers[auth.name] = secretValue;
    }

    // Handle POST requests with body
    if (apiConfig.method === 'POST' && apiConfig.bodyFields) {
      const clientBody = await request.json().catch(() => ({}));
      const allowedBody = {};

      // Only pass whitelisted fields
      for (const field of apiConfig.bodyFields) {
        if (field in clientBody) {
          allowedBody[field] = clientBody[field];
        }
      }

      // Add secret to body unless placed in query or headers above
      if (auth.in === 'body') {
        allowedBody[auth.name] = secretValue;
      }
      proxyOptions.body = JSON.stringify(allowedBody);
    }

    // Call the real API
    try {
      const apiResponse = await fetch(proxyUrl.toString(), proxyOptions);
      const apiData = await apiResponse.text();
      clearTimeout(timeout); // Clear timeout only after the body is fully read

      // Create the response with caching and rate limit info
      const responseHeaders = new Headers({
        'Content-Type': apiResponse.headers.get('Content-Type') || 'application/json',
        'Cache-Control': apiConfig.cache ? `public, max-age=${apiConfig.cache}` : 'no-cache',
        'X-StatEnv-App': appName,
        'X-StatEnv-API': apiName,
        'X-RateLimit-Limit': RATE_LIMIT.maxRequests.toString(),
        'X-RateLimit-Remaining': rateLimit.remaining.toString(),
        'X-RateLimit-Reset': rateLimit.resetAt.toString(),
        'X-Cache': 'MISS',
      });

      // Optional cookie passthrough: copy upstream Set-Cookie headers back
      // to the browser (per API: passCookies: true, best with credentials)
      if (apiConfig.passCookies) {
        for (const cookie of apiResponse.headers.getSetCookie()) {
          responseHeaders.append('Set-Cookie', cookie);
        }
      }

      const response = new Response(apiData, {
        status: apiResponse.status,
        headers: responseHeaders,
      });

      // Store in cache for future requests (if caching enabled).
      // passCookies responses are per-user and never cached.
      if (
        apiConfig.cache &&
        !apiConfig.passCookies &&
        apiConfig.method === 'GET' &&
        apiResponse.ok
      ) {
        const cache = caches.default;
        const cacheKey = buildCacheKey(request, apiConfig);
        // Clone response before caching (response body can only be read once)
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }

      return addCORSHeaders(response, origin, apiConfig.credentials || appConfig.credentials);
    } catch (fetchError) {
      clearTimeout(timeout);

      // Handle timeout specifically
      if (fetchError.name === 'AbortError') {
        console.error(`Timeout calling ${appName}/${apiName}`);
        return jsonResponse(
          { error: 'Gateway Timeout', message: 'External API took too long to respond' },
          504
        );
      }

      // Handle other fetch errors
      console.error(`Fetch error for ${appName}/${apiName}:`, fetchError.message);
      return jsonResponse({ error: 'Bad Gateway', message: 'Failed to reach external API' }, 502);
    }
  } catch (error) {
    console.error('Worker error:', error.message, error.stack);
    return jsonResponse({ error: 'Internal server error', message: error.message }, 500);
  }
}

/**
 * Key-value storage. Backed by the KV binding on Cloudflare (env.KV) and a
 * SQLite adapter in self-host mode. Keys are namespaced per app internally.
 */
async function handleKV(request, env, appName, keyParts, appConfig, origin, rateLimit) {
  if (!appConfig.kv) {
    return jsonResponse({ error: 'Storage not enabled for this app' }, 404);
  }

  const key = keyParts.join('/');
  if (!key || key.length > 256 || !/^[a-zA-Z0-9._/-]+$/.test(key) || key.includes('..')) {
    return jsonResponse({ error: 'Invalid key' }, 400);
  }

  if (!env.KV || typeof env.KV.get !== 'function') {
    console.error('KV binding missing - enable storage for this deployment');
    return jsonResponse({ error: 'Storage not configured' }, 500);
  }

  const namespacedKey = `${appName}:${key}`;
  const method = request.method;
  const rateHeaders = {
    'X-RateLimit-Limit': RATE_LIMIT.maxRequests.toString(),
    'X-RateLimit-Remaining': rateLimit.remaining.toString(),
    'X-RateLimit-Reset': rateLimit.resetAt.toString(),
  };

  try {
    if (method === 'GET') {
      const value = await env.KV.get(namespacedKey);
      if (value === null || value === undefined) {
        return addCORSHeaders(
          new Response(JSON.stringify({ error: 'Not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json', ...rateHeaders },
          }),
          origin,
          appConfig.credentials
        );
      }
      return addCORSHeaders(
        new Response(value, { headers: rateHeaders }),
        origin,
        appConfig.credentials
      );
    }

    if (method === 'PUT' || method === 'POST') {
      const value = await request.text();
      if (value.length > 1024 * 1024) {
        return addCORSHeaders(
          new Response(JSON.stringify({ error: 'Value too large (1 MB limit)' }), {
            status: 413,
            headers: { 'Content-Type': 'application/json', ...rateHeaders },
          }),
          origin,
          appConfig.credentials
        );
      }
      await env.KV.put(namespacedKey, value);
      return addCORSHeaders(
        new Response(JSON.stringify({ ok: true, key }), {
          headers: { 'Content-Type': 'application/json', ...rateHeaders },
        }),
        origin,
        appConfig.credentials
      );
    }

    if (method === 'DELETE') {
      await env.KV.delete(namespacedKey);
      return addCORSHeaders(
        new Response(JSON.stringify({ ok: true, key }), {
          headers: { 'Content-Type': 'application/json', ...rateHeaders },
        }),
        origin,
        appConfig.credentials
      );
    }

    return jsonResponse({ error: 'Method not allowed' }, 405);
  } catch (error) {
    console.error('KV error:', error.message);
    return jsonResponse({ error: 'Storage error' }, 500);
  }
}

/** Constant-time string compare (token checks must not leak via timing). */
function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Parse a stored publish value into { snapshot, version }. Plain values get version null. */
function unwrapPublishValue(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && 'snapshot' in parsed && 'version' in parsed) {
      return parsed;
    }
    return { snapshot: parsed, version: null };
  } catch {
    return { snapshot: raw, version: null };
  }
}

/**
 * Content publishing endpoint for CMS clients (e.g. RatatUI's cfAdapter).
 * Protocol: GET returns { snapshot, version } (public, 404 when missing);
 * PUT with JSON body and optional X-Version header requires the app's
 * publish token as Bearer auth, returns { version }; a stale X-Version
 * yields 409 with the current { snapshot, version }. DELETE requires the
 * token too. Values are stored as { snapshot, version } envelopes in KV.
 * appConfig.publish is the name of the secret holding the token.
 */
async function handlePublish(request, env, appName, keyParts, appConfig, origin, rateLimit) {
  if (!appConfig.publish) {
    return jsonResponse({ error: 'Publishing not enabled for this app' }, 404);
  }

  const key = keyParts.join('/');
  if (!key || key.length > 256 || !/^[a-zA-Z0-9._/-]+$/.test(key) || key.includes('..')) {
    return jsonResponse({ error: 'Invalid key' }, 400);
  }

  if (!env.KV || typeof env.KV.get !== 'function') {
    console.error('KV binding missing - enable storage for this deployment');
    return jsonResponse({ error: 'Storage not configured' }, 500);
  }

  const namespacedKey = `${appName}:${key}`;
  const method = request.method;
  const rateHeaders = {
    'X-RateLimit-Limit': RATE_LIMIT.maxRequests.toString(),
    'X-RateLimit-Remaining': rateLimit.remaining.toString(),
    'X-RateLimit-Reset': rateLimit.resetAt.toString(),
  };
  const cors = (status, body) =>
    addCORSHeaders(
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...rateHeaders },
      }),
      origin,
      appConfig.credentials
    );

  try {
    if (method === 'GET') {
      const raw = await env.KV.get(namespacedKey);
      if (raw === null || raw === undefined) {
        return cors(404, { error: 'Not found' });
      }
      return cors(200, unwrapPublishValue(raw));
    }

    // Writes are authenticated with the app's publish token
    const expected = env[appConfig.publish];
    if (!expected || typeof expected !== 'string') {
      console.error(`Publish token ${appConfig.publish} not configured`);
      return cors(500, { error: 'Publishing not configured' });
    }
    const auth = request.headers.get('Authorization') || '';
    const provided = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!provided || !tokensEqual(provided, expected)) {
      return cors(401, { error: 'Unauthorized' });
    }

    if (method === 'PUT') {
      let snapshot;
      try {
        snapshot = JSON.parse(await request.text());
      } catch {
        return cors(400, { error: 'Body must be JSON' });
      }

      const clientVersion = request.headers.get('X-Version') || null;
      const current = await env.KV.get(namespacedKey);
      if (current !== null && current !== undefined) {
        const { snapshot: serverSnapshot, version: serverVersion } = unwrapPublishValue(current);
        if (serverVersion && serverVersion !== clientVersion) {
          // Stale write: hand back the current state so the client can rebase
          return cors(409, {
            error: 'Version conflict',
            snapshot: serverSnapshot,
            version: serverVersion,
          });
        }
      }

      const version = crypto.randomUUID();
      await env.KV.put(namespacedKey, JSON.stringify({ snapshot, version }));
      return cors(200, { ok: true, version });
    }

    if (method === 'DELETE') {
      await env.KV.delete(namespacedKey);
      return cors(200, { ok: true, key });
    }

    return cors(405, { error: 'Method not allowed' });
  } catch (error) {
    console.error('Publish error:', error.message);
    return cors(500, { error: 'Publishing error' });
  }
}

// Client-controlled headers that must never reach the upstream API
const FORBIDDEN_FORWARD_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'connection',
  'transfer-encoding',
  'set-cookie',
]);

/**
 * Handle CORS preflight requests
 */
function handleCORS(request) {
  const origin = request.headers.get('Origin');

  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };

  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Vary'] = 'Origin';
  } else {
    headers['Access-Control-Allow-Origin'] = '*';
  }

  return new Response(null, { status: 204, headers });
}

/**
 * Add CORS headers to response. With credentials, the origin is echoed
 * exactly (never *) and Access-Control-Allow-Credentials is sent.
 */
function addCORSHeaders(response, origin, credentials = false) {
  const newResponse = new Response(response.body, response);

  // Response-init copies collapse duplicate Set-Cookie headers; re-append them
  const cookies = response.headers.getSetCookie();
  newResponse.headers.delete('Set-Cookie');
  for (const cookie of cookies) {
    newResponse.headers.append('Set-Cookie', cookie);
  }

  if (credentials && origin) {
    newResponse.headers.set('Access-Control-Allow-Origin', origin);
    newResponse.headers.set('Access-Control-Allow-Credentials', 'true');
    newResponse.headers.append('Vary', 'Origin');
  } else {
    newResponse.headers.set('Access-Control-Allow-Origin', origin || '*');
  }
  newResponse.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  return newResponse;
}

/**
 * Strict origin check: compare parsed origins instead of string prefixes
 * (prefix matching would let https://evilmyblog.com pass https://myblog.com)
 */
function isOriginAllowed(allowedOrigins, origin, referer) {
  const allowed = [];
  for (const entry of allowedOrigins) {
    try {
      allowed.push(new URL(entry).origin);
    } catch {
      // Invalid config entry - never treat as allowed
    }
  }

  for (const header of [origin, referer]) {
    if (!header) continue;
    try {
      if (allowed.includes(new URL(header).origin)) return true;
    } catch {
      // Malformed header
    }
  }
  return false;
}

/**
 * Build a normalized cache key: path + whitelisted params only, so junk
 * query params neither vary the cache key nor leak into it. The secret is
 * never part of the cache key.
 */
function buildCacheKey(request, apiConfig) {
  const requestUrl = new URL(request.url);
  const normalized = new URL(requestUrl.pathname, requestUrl.origin);
  for (const param of apiConfig.params || []) {
    const value = requestUrl.searchParams.get(param);
    if (value !== null) {
      normalized.searchParams.set(param, value);
    }
  }
  return new Request(normalized.toString(), { method: 'GET' });
}

/**
 * Create JSON response with proper headers
 */
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

/**
 * Check rate limit for a given identifier (IP or app).
 * Uses the Cloudflare Rate Limiting binding when available (global across
 * isolates, approximate per Cloudflare location). Falls back to per-isolate
 * in-memory counting for local dev and tests.
 * Returns { allowed: boolean, remaining: number, resetAt: number }
 */
async function checkRateLimit(identifier, env) {
  if (env && env.RATE_LIMITER) {
    try {
      const { success } = await env.RATE_LIMITER.limit({ key: identifier });
      return {
        allowed: success,
        remaining: success ? RATE_LIMIT.maxRequests : 0,
        resetAt: Date.now() + RATE_LIMIT.windowMs,
      };
    } catch {
      // Binding misconfigured - fall back to in-memory limiting
    }
  }
  return checkRateLimitInMemory(identifier);
}

function checkRateLimitInMemory(identifier) {
  const now = Date.now();
  const key = identifier;

  // Clean up expired entries periodically (every ~100 requests)
  if (Math.random() < 0.01) {
    for (const [k, v] of rateLimitStore.entries()) {
      if (now > v.resetAt) {
        rateLimitStore.delete(k);
      }
    }
  }

  // Get or create rate limit data
  if (!rateLimitStore.has(key)) {
    rateLimitStore.set(key, {
      count: 1,
      resetAt: now + RATE_LIMIT.windowMs,
    });
    return {
      allowed: true,
      remaining: RATE_LIMIT.maxRequests - 1,
      resetAt: now + RATE_LIMIT.windowMs,
    };
  }

  const data = rateLimitStore.get(key);

  // Reset if window expired
  if (now > data.resetAt) {
    rateLimitStore.set(key, {
      count: 1,
      resetAt: now + RATE_LIMIT.windowMs,
    });
    return {
      allowed: true,
      remaining: RATE_LIMIT.maxRequests - 1,
      resetAt: now + RATE_LIMIT.windowMs,
    };
  }

  // Check if limit exceeded
  if (data.count >= RATE_LIMIT.maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      resetAt: data.resetAt,
    };
  }

  // Increment and allow
  data.count++;
  return {
    allowed: true,
    remaining: RATE_LIMIT.maxRequests - data.count,
    resetAt: data.resetAt,
  };
}
