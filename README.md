# StatEnv - Secure API Proxy for Static Apps

Keep your API keys where they belong: on the server.

```bash
npm install -g statenv
```

Two ways to run it:

- **Cloudflare Worker** (recommended): deploy to Cloudflare's edge. See [Deployment](#deployment).
- **Self-hosted** (no Cloudflare): `statenv serve` runs the same proxy on Node.js. See [Self-Hosting (Node.js)](#self-hosting-nodejs).

## What Is StatEnv?

StatEnv is an API proxy for your static websites that runs on Cloudflare Workers or on your own server (Node.js). Instead of exposing API keys in your frontend code, the proxy keeps secrets secure and makes API calls on your behalf.

### The Problem

Traditional approaches expose secrets in the browser:

```js
// INSECURE: Anyone can steal this from DevTools!
const apiKey = 'sk_live_abc123';
const data = await fetch(`https://api.example.com?key=${apiKey}`);
```

Even using `.env` files does not help - the secrets get bundled into JavaScript:

```js
// Still INSECURE: Bundled into client JavaScript!
const apiKey = import.meta.env.VITE_API_KEY; // -> becomes "sk_live_abc123"
```

### The Solution

StatEnv keeps secrets on the server and proxies requests:

```js
// SECURE: API key never leaves the proxy!
const response = await fetch('https://worker.dev/myapp/weather?q=London');
const data = await response.json();
// StatEnv adds the secret key and calls the real API
```

---

## CLI Tool

StatEnv includes an interactive CLI for easy setup and management:

```bash
# Interactive app configuration wizard
statenv add-app

# Deploy to Cloudflare
statenv deploy

# Run self-hosted on your own server (no Cloudflare)
statenv serve

# Watch real-time logs
statenv tail

# Manage secrets
statenv secrets list
statenv secrets add

# Run tests
statenv test
```

See [cli/README.md](cli/README.md) for complete CLI documentation.

---

## Quick Start

### 1. Configure API Endpoints

Define which APIs your apps can access. The config shape is the same everywhere:

- **Self-hosted (npm)**: a `statenv.config.json` file next to your project (see [Self-Hosting](#self-hosting-nodejs))
- **Cloudflare**: the `APP_CONFIG` object in `src/index.js`

```json
{
  "myblog": {
    "origins": ["https://myblog.com", "http://localhost:3000"],
    "kv": true,
    "apis": {
      "weather": {
        "url": "https://api.weatherapi.com/v1/current.json",
        "secret": "MYBLOG_WEATHER_KEY",
        "method": "GET",
        "params": ["q"],
        "cache": 300
      }
    }
  }
}
```

### 2. Deploy the Worker

```bash
# Login to Cloudflare
wrangler login

# Set your secrets (never in code!)
wrangler secret put MYBLOG_WEATHER_KEY
wrangler secret put MYBLOG_ANALYTICS_KEY

# Deploy
wrangler deploy
```

For self-hosting instead, see [Self-Hosting (Node.js)](#self-hosting-nodejs) - secrets become environment variables, no `wrangler` needed.

### 3. Use in Your Static Site

Install the client helper (or load it from a CDN - see [Client Helper](#client-helper)):

```bash
npm install statenv
```

```js
import { createClient } from 'statenv/client';

const env = createClient({
  baseUrl: 'https://statenv.yourname.workers.dev', // or your self-hosted domain
  appName: 'myblog',
});

// GET request
const weather = await env.get('weather', { q: 'London' });
console.log(weather.current.temp_c);

// POST request
await env.post('analytics', { event: 'page_view', data: { page: '/home' } });

// Key-value storage (requires kv: true)
await env.kv.put('visits', 1);
```

No SDK? Plain `fetch` works too - see [Usage Examples](#usage-examples).

---

## How It Works

### Traditional Approach (INSECURE)

```
Browser -> External API (with exposed secret)
```

- Secrets bundled in JavaScript
- Users can extract from DevTools or localStorage
- XSS attacks can steal secrets

### StatEnv Approach (SECURE)

```
Browser -> StatEnv -> External API (with secret)
```

- Secrets stay on the proxy (Worker or Node server)
- Users never see the API keys
- Origin validation prevents abuse

### Request Flow

1. **Client calls the proxy**: `env.get('weather', { q: 'London' })`
2. **Proxy validates origin**: Checks if request is from an allowed domain
3. **Proxy adds the secret**: Fetches `MYBLOG_WEATHER_KEY` from secure storage
4. **Proxy calls the real API**: `api.weatherapi.com?key=SECRET&q=London`
5. **Proxy returns data**: Client gets the response, never the key

---

## Benefits

### vs Traditional .env Files

| Feature                    | .env (Bundled) | StatEnv Proxy    |
| -------------------------- | -------------- | ---------------- |
| **Secrets in browser**     | Yes (bundled)  | No (server-only) |
| **Extractable by users**   | Yes            | No               |
| **Rotate without rebuild** | No             | Yes              |
| **Origin validation**      | No             | Yes              |
| **Rate limiting**          | No             | Yes (built-in)   |
| **Edge caching**           | No             | Yes (global)     |
| **Actually secure**        | No             | Yes              |

### Key Advantages

- **Actually secure** - Secrets never leave the server
- **No DevTools exposure** - Users cannot extract keys
- **Fast** - Global edge caching reduces API calls
- **Rate limiting** - Prevents abuse per IP or app
- **Multi-app** - One proxy serves many static sites
- **Cost saving** - Cache reduces external API usage
- **Free tier friendly** - Cloudflare's generous limits
- **Easy rotation** - Update secrets without redeploying sites
- **Origin validation** - Only whitelisted domains can access
- **Monitorable** - Track API usage per app

---

## Client Helper

Skip hand-built URLs. `createClient` works in the browser (ESM) and Node 18+, with zero dependencies:

```js
// From the npm package (Node and all bundlers)
import { createClient } from 'statenv/client';

// Or in a browser, straight from a CDN, no install:
import { createClient } from 'https://esm.sh/statenv@1/client';
import { createClient } from 'https://cdn.jsdelivr.net/npm/statenv@1/src/client.js';

const env = createClient({
  baseUrl: 'https://statenv.example.com',
  appName: 'myblog',
  origin: 'https://myblog.com', // optional: browsers send Origin automatically, Node does not
});

const weather = await env.get('weather', { q: 'London' });
await env.post('analytics', { event: 'page_view' });
await env.kv.put('visits', 1); // requires kv: true for the app
const visits = await env.kv.get('visits');
```

Non-2xx responses throw an `Error` with `status` and the parsed body as `data`.

### Publishing (CMS Content)

For CMS clients that need versioned, authenticated writes (e.g. RatatUI's `cfAdapter`), enable publishing per app. `publish` is the name of the secret holding a write token:

```js
const APP_CONFIG = {
  myblog: {
    origins: ['https://myblog.com'],
    kv: true,
    publish: 'MYBLOG_PUBLISH_TOKEN', // enables /myblog/publish/{key}
    apis: { ... },
  },
};
```

The endpoint speaks the CMS adapter protocol:

```
GET  /{app}/publish/{key}                     -> { snapshot, version } | 404 (public)
PUT  /{app}/publish/{key}                     -> { version }
     headers: Authorization: Bearer <token>, X-Version: <current version>
     body:    the snapshot as JSON
     stale X-Version -> 409 { error, snapshot, version } (current state, for rebasing)
```

- Reads are public (visitors get the content); writes require the token (editors). The token is compared in constant time.
- Every write stores the snapshot in a `{ snapshot, version }` envelope and returns a fresh version, so two editors cannot silently overwrite each other.
- Values are capped at 1 MB and pass through the same origin check and rate limiting as everything else.
- Self-host token: set the `MYBLOG_PUBLISH_TOKEN` environment variable. Cloudflare: `wrangler secret put MYBLOG_PUBLISH_TOKEN`.

### Pairs with RatatUI

The publish endpoint is built to be a zero-glue backend for [RatatUI](https://github.com/Omodaka9375/ratatui) (`@omodaka/ratat-ui`), an editable-CMS layer for static pages. Its `cfAdapter` speaks exactly this protocol - verified end to end in [tests/ratatui.test.js](tests/ratatui.test.js), including the two-editor conflict and rebase flow.

One script tag on your page, no custom Worker needed:

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/@omodaka/ratat-ui@0/dist/ratatui-cms.min.js"
  data-ratatui-cms
  data-adapter="cf"
  data-endpoint="https://your-statenv.example.com/myblog/publish/site"
  data-gate="always"></script>
```

You get the full stack from two libraries: RatatUI owns the editing (inline editing, CMS bar, conflict UI), StatEnv owns the storage and security (write token, origin validation, rate limiting, KV on Cloudflare or self-hosted SQLite). Visitors read; editors with the token publish.

## Storage (Key-Value)

Apps can get simple state without a backend. Enable per app with `kv: true`, then use `/{app}/kv/{key}`:

```js
const APP_CONFIG = {
  myblog: {
    origins: ['https://myblog.com'],
    kv: true, // enables GET/PUT/DELETE /myblog/kv/{key}
    apis: { ... },
  },
};
```

- **Cloudflare**: create a namespace (`wrangler kv namespace create KV`) and uncomment the `[[kv_namespaces]]` block in `wrangler.toml`.
- **Self-host**: automatic. `src/serve.js` attaches a SQLite-backed adapter (`statenv-kv.db` in the working directory, override with `STATENV_KV_DB`). Requires Node 22+.
- Keys are namespaced per app internally; allowed characters are letters, digits, `.` `_` `/` `-` (no `..`), max 256 chars. Values are capped at 1 MB.
- All storage endpoints pass through the same origin check, rate limiting, and CORS as API routes.

---

## Configuration Guide

### App Structure

```js
const APP_CONFIG = {
  appName: {
    origins: ['https://yourdomain.com'], // Allowed domains
    kv: true, // Optional: enables /appName/kv/{key} storage
    credentials: true, // Optional: credentialed CORS for all APIs in this app
    apis: {
      apiName: {
        url: 'https://api.external.com/endpoint', // Real API URL
        secret: 'APPNAME_SECRETNAME', // Secret env var name
        method: 'GET', // or 'POST'
        params: ['param1', 'param2'], // Allowed query params (GET)
        bodyFields: ['field1', 'field2'], // Allowed body fields (POST)
        cache: 300, // Cache seconds (optional)
        passHeaders: ['Authorization'], // Client headers forwarded to the upstream (optional)
        passCookies: true, // Copy upstream Set-Cookie back to the browser (optional)
        // Optional secret placement. Default: query param "key" (GET),
        // body field "key" (POST). Override for APIs like Stripe:
        auth: { in: 'header', name: 'Authorization' }, // 'query' | 'header' | 'body'
      },
    },
  },
};
```

The same object is the content of `statenv.config.json` for self-hosting (plain JSON, no comments).

### Secret Naming Convention

Secrets follow the pattern: `{APPNAME}_{SECRETNAME}`

```bash
# Cloudflare
wrangler secret put MYBLOG_WEATHER_KEY
wrangler secret put MYSHOP_STRIPE_KEY

# Self-hosted: environment variables (e.g. in /etc/statenv.env)
MYBLOG_WEATHER_KEY=...
MYSHOP_STRIPE_KEY=...
```

### Secret Placement

By default the proxy sends the secret as a query parameter named `key` for GET requests and as a body field named `key` for POST requests. To target APIs that expect credentials elsewhere, set the optional `auth` property:

```js
apis: {
  stripe: {
    url: 'https://api.stripe.com/v1/payment_intents',
    secret: 'MYSHOP_STRIPE_KEY',
    method: 'POST',
    bodyFields: ['amount', 'currency'],
    auth: { in: 'header', name: 'Authorization' },
  }
}
```

Supported values for `in` are `query`, `header`, and `body`. The `name` value is the query parameter, header, or body field name the upstream API expects.

### Header Forwarding and Credentials

By default the proxy strips all client headers. Three opt-in features let session-based APIs work too:

```js
apis: {
  account: {
    url: 'https://api.example.com/v1/me',
    secret: 'MYBLOG_ACCOUNT_KEY',
    method: 'GET',
    passHeaders: ['Authorization'], // forward these client headers to the upstream
    auth: { in: 'query', name: 'key' }, // the proxy secret can coexist in another place
    passCookies: true, // copy upstream Set-Cookie back to the browser
    credentials: true, // or set credentials: true at app level
  }
}
```

- `passHeaders` is an explicit whitelist: only the listed headers are forwarded. Infrastructure headers (`Host`, `Content-Length`, `Connection`, `Transfer-Encoding`, `Set-Cookie`) are never forwarded even if listed.
- `passCookies: true` copies the upstream's `Set-Cookie` headers back to the browser (use with `credentials: true`). Responses from such APIs are never cached. Off by default.
- `credentials: true` makes the proxy answer with the exact origin echo plus `Access-Control-Allow-Credentials: true` and `Vary: Origin`, so browsers may send cookies and `Authorization` in credentialed mode. If an app sets `credentials: true`, its KV responses use it as well.

In the client, pass per-user headers on each call:

```js
const env = createClient({ baseUrl, appName: 'myblog', credentials: 'include' });
const me = await env.get('account', {}, { Authorization: `Bearer ${jwt}` });
```

### GET Requests

```js
apis: {
  weather: {
    url: 'https://api.weatherapi.com/v1/current.json',
    secret: 'MYBLOG_WEATHER_KEY',
    method: 'GET',
    params: ['q', 'lang'],  // Only these params are forwarded
    cache: 300              // Cache responses for 5 minutes
  }
}
```

Client usage:

```js
await env.get('weather', { q: 'London', lang: 'en' });
// Proxy calls: api.weatherapi.com?key=SECRET&q=London&lang=en
```

### POST Requests

```js
apis: {
  analytics: {
    url: 'https://api.analytics.com/track',
    secret: 'MYBLOG_ANALYTICS_KEY',
    method: 'POST',
    bodyFields: ['event', 'data', 'timestamp']  // Only these fields allowed
  }
}
```

Client usage:

```js
await env.post('analytics', {
  event: 'button_click',
  data: { button: 'signup' },
  timestamp: Date.now(),
});
```

---

## Project Structure

```
StatEnv/
├── README.md              <- You are here
├── LICENSE                <- Apache 2.0
├── wrangler.toml          <- Cloudflare Worker configuration
├── statenv.config.json    <- Example config (self-hosted npm use)
├── package.json           <- npm scripts and exports
│
├── src/
│   ├── index.js           <- Proxy handler (APP_CONFIG, routes, storage)
│   ├── serve.js           <- Self-hosted Node entrypoint (statenv serve / node src/serve.js)
│   └── client.js          <- Browser/Node client helper (statenv/client)
│
├── cli/
│   ├── statenv.js         <- CLI entrypoint (npm i -g statenv)
│   └── config.js          <- Config IO and validation
│
├── deploy/
│   ├── statenv.service    <- systemd unit (self-hosting)
│   └── Caddyfile          <- TLS termination (self-hosting)
│
├── docs/
│   ├── MONITORING.md      <- Complete monitoring guide
│   └── MONITORING_QUICK_REF.md <- Quick reference
│
└── tests/
    ├── README.md          <- Test documentation
    ├── worker.test.js     <- Cloudflare Worker tests (unstable_dev)
    └── selfhost.test.js   <- Self-host tests (local echo upstream)
```

## Self-Hosting (Node.js)

No Cloudflare required. Install the CLI and serve from any directory that has a `statenv.config.json` (same shape as `APP_CONFIG`):

```bash
npm install -g statenv

# in your project directory, next to statenv.config.json
PORT=8080 MYBLOG_WEATHER_KEY=... statenv serve
```

Or without a global install, from a clone of this repo:

```bash
node src/serve.js          # listens on 127.0.0.1:8080
```

- Configuration is read from `statenv.config.json` (or `.statenvrc`, `.statenv.json`) in the current directory, or the path in `STATENV_CONFIG`. Without a config file, the default `APP_CONFIG` baked into the package is used.
- Secrets come from environment variables (`PORT` for the listen port, plus your `{APPNAME}_{SECRETNAME}` keys). In production, use a root-owned `0600` EnvironmentFile (see `deploy/statenv.service`).
- The server binds to `127.0.0.1` only. TLS goes in front: see `deploy/Caddyfile` (Caddy provisions automatic HTTPS).
- Caching is an in-memory shim in the same process, which means it is truly global (on Cloudflare it is per-isolate).
- Rate limiting is in-memory per IP and global in a single process.

Example deployment files live in `deploy/`:

```bash
sudo cp deploy/statenv.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now statenv
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
```

---

## Monitoring

### Real-Time Logs (Zero Overhead)

```bash
# Watch all requests in real-time
wrangler tail

# Monitor errors only
wrangler tail --status error

# Monitor cache performance
wrangler tail --search "Cache"

# Monitor rate limiting
wrangler tail --search "Rate limit"
```

**See [docs/MONITORING.md](docs/MONITORING.md) for the complete guide or [docs/MONITORING_QUICK_REF.md](docs/MONITORING_QUICK_REF.md) for a quick reference.**

### Cloudflare Analytics (Free)

View detailed analytics in the Cloudflare Dashboard:

- Dashboard -> Workers & Pages -> statenv -> Analytics
- Request volume, error rates, response times
- Geographic distribution, status codes

---

## Testing

### Run Tests

```bash
# Install dependencies
pnpm install

# Run all tests
pnpm test

# Watch mode (for development)
pnpm run test:watch
```

### Test Coverage

- Origin validation (403 for unauthorized, including prefix-lookalike domains)
- Route validation (404 for unknown)
- Rate limiting (429 after limit)
- CORS handling (OPTIONS preflight)
- Response headers (X-StatEnv-_, X-RateLimit-_)
- Error handling (proper JSON errors)
- Storage: KV roundtrip, per-app isolation, key validation
- Header forwarding and credentials (against a local echo upstream)
- Set-Cookie passthrough (with passCookies and without)

See [tests/README.md](tests/README.md) for details.

---

## Deployment

### 1. Install Dependencies

```bash
pnpm install
```

### 2. Login to Cloudflare

```bash
wrangler login
```

### 3. Configure Your Apps

Edit `src/index.js` and define your apps and API endpoints.

### 4. Set Secrets

```bash
wrangler secret put APPNAME_SECRETNAME
# Enter the secret value when prompted
```

### 5. Deploy

```bash
pnpm run deploy
```

---

## Usage Examples

All examples use the client helper from the [Client Helper](#client-helper) section:

```js
import { createClient } from 'statenv/client';

const env = createClient({ baseUrl: 'https://statenv.me.workers.dev', appName: 'myblog' });
```

### Weather API (GET)

```js
const weather = await env.get('weather', { q: 'London' });
console.log(`${weather.location.name}: ${weather.current.temp_c}C`);
```

### Analytics Tracking (POST)

```js
await env.post('analytics', {
  event: 'page_view',
  data: { page: window.location.pathname, timestamp: Date.now() },
});
```

### Multiple APIs

```js
const weather = await env.get('weather', { q: 'London' });
const forecast = await env.get('forecast', { q: 'London', days: 3 });
await env.post('analytics', { event: 'api_call' });
```

### Without the helper (plain fetch)

```js
const WORKER_URL = 'https://statenv.me.workers.dev';
const APP_NAME = 'myblog';

const response = await fetch(`${WORKER_URL}/${APP_NAME}/weather?q=London`);
const weather = await response.json();
```

---

## Performance Features

### Worker-Side Caching

Responses are cached at the edge using Cloudflare's Cache API:

```js
apis: {
  weather: {
    url: 'https://api.weatherapi.com/v1/current.json',
    cache: 300  // Cache for 5 minutes (300 seconds)
  }
}
```

**How it works:**

1. **First request**: Proxy -> External API -> Cache + Return
2. **Subsequent requests**: Proxy -> Cache -> Return (instant)
3. **After cache expires**: Repeat from step 1

Only GET requests are cached (the Cache API does not cache other methods). The cache key contains the request path plus the whitelisted params only, so unrelated query parameters never create duplicate cache entries, and the secret is never part of the key. Responses from `passCookies` APIs are never cached.

**Benefits:**

- **Reduces API calls** - Save money on external API usage
- **Faster responses** - Cached responses return instantly
- **Global edge cache** - Shared across all Cloudflare regions
- **Respects rate limits** - Does not spam external APIs
- **Free** - Cloudflare Cache API is included

**Cache headers:**

```
X-Cache: HIT   (from cache)
X-Cache: MISS  (fetched from API)
```

**Disable caching:**

```js
apis: {
  realtime: {
    url: 'https://api.example.com/live',
    cache: 0  // or omit cache property
  }
}
```

---

## Security Features

### Rate Limiting

Built-in rate limiting prevents abuse and protects your API quotas:

```js
// Configure in src/index.js
const RATE_LIMIT = {
  maxRequests: 100, // Maximum requests per window
  windowMs: 60000, // Time window (1 minute)
  perIP: true, // Rate limit per IP (recommended)
  perApp: false, // Or rate limit per app
};
```

**Features:**

- **Global by default** - Uses Cloudflare's Rate Limiting binding (see `wrangler.toml`), so the limit holds across isolates in each Cloudflare location. Like all edge rate limiters, it is approximate. Per-isolate in-memory counting remains as a fallback for local development and tests.
- **Per-IP rate limiting** - Each IP gets its own quota
- **Standard headers** - Returns `X-RateLimit-*` headers
- **429 responses** - Clear "Too Many Requests" errors

**Response headers:**

```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 95
X-RateLimit-Reset: 1704126000000
Retry-After: 45  (only on 429 errors)
```

### Origin Validation

Only requests from whitelisted domains are allowed. Origins are compared as parsed URL origins (strict equality), so a lookalike domain such as `https://evilmyblog.com` cannot pass a `https://myblog.com` rule:

```js
myblog: {
  origins: [
    'https://myblog.com',
    'https://www.myblog.com',
    'http://localhost:3000', // For development
  ],
}
```

Requests from other domains get a 403 Forbidden response.

### Parameter Whitelisting

Only specified parameters are forwarded:

```js
params: ['q', 'lang']; // Other params are ignored
```

Prevents clients from injecting malicious parameters.

### Body Field Filtering

Only allowed fields in POST bodies:

```js
bodyFields: ['event', 'data']; // Other fields stripped
```

Protects against injection attacks.

### Secret Isolation

Each app/API can use different secrets. If one is compromised, others remain safe.

---

## FAQ

**Q: Is this more secure than .env files?**
A: **Yes!** With .env, secrets are bundled into JavaScript where users can extract them. With StatEnv, secrets never leave the proxy.

**Q: Does this add latency?**
A: First request adds ~20-50ms for the proxy hop. But with caching enabled, subsequent requests are served from Cloudflare's edge cache and are actually **faster** than calling the API directly!

**Q: Can users still abuse my APIs?**
A: Rate limiting and origin validation are built in. Much harder to abuse than exposed keys.

**Q: What if the proxy goes down?**
A: Cloudflare Workers have 99.99%+ uptime. Much more reliable than exposing keys that can be stolen forever.

**Q: How many API calls can I make?**
A: Cloudflare free tier allows 100,000 requests/day. Plenty for most use cases.

**Q: Can I use this with any API?**
A: Yes! Just configure the endpoint URL, method, and parameters in the config.

**Q: What about API rate limits?**
A: The built-in caching dramatically reduces external API calls. If 1000 users request weather data within 5 minutes, the external API is only called once!

**Q: How much does caching save?**
A: Example: Weather API costs $0.0001 per request. Without caching, 10,000 requests = $1. With 5-minute caching, maybe 100 requests = $0.01. **99% cost reduction!**

---

## Troubleshooting

### "Forbidden" error

Check that your domain is in the `origins` array:

```js
origins: ['https://yourdomain.com', 'http://localhost:3000'];
```

### "Configuration error"

The secret for the API is missing. Set it:

```bash
# Cloudflare
wrangler secret put APPNAME_SECRETNAME

# Self-hosted: add APPNAME_SECRETNAME=value to your environment
```

### CORS errors

The proxy handles CORS automatically. Make sure you're making requests from an allowed origin, and that the API does not need `credentials: true`.

### "Unknown API endpoint"

Check that the API name matches your config:

```js
apis: {
  weather: { ... }  // Call with env.get('weather') or fetch('/myblog/weather?...')
}
```

### "Too Many Requests" (429)

You've hit the rate limit. Check the response headers:

```js
const response = await fetch(url);
if (response.status === 429) {
  const retryAfter = response.headers.get('Retry-After');
  console.log(`Rate limited. Retry in ${retryAfter} seconds`);
}
```

To adjust limits, edit `RATE_LIMIT` in `src/index.js` and the `[[ratelimits]]` block in `wrangler.toml`:

```js
const RATE_LIMIT = {
  maxRequests: 200, // Increase limit
  windowMs: 60000, // Keep 1 minute window
};
```

---

## Similar Tools & Alternatives

### 1. Netlify Functions

- **What it does:** Lets you run serverless functions alongside static sites.
- **Similarities:** Can proxy API requests and hide secrets.
- **Differences:** Tied to Netlify hosting; less flexible for multi-app setups.

### 2. Vercel Edge Functions

- **What it does:** Serverless functions at the edge, optimized for frontend frameworks like Next.js.
- **Similarities:** Secure API calls, edge caching.
- **Differences:** Strongly integrated with Vercel's ecosystem; less generic than StatEnv.

### 3. AWS Lambda + API Gateway

- **What it does:** Full serverless backend with fine-grained control.
- **Similarities:** Secure, scalable, supports secret management.
- **Differences:** More complex setup; not edge-native; overkill for simple static sites.

### 4. Fastly Compute@Edge

- **What it does:** Runs serverless code at Fastly's edge locations.
- **Similarities:** Edge-native, fast, secure.
- **Differences:** More enterprise-focused; less beginner-friendly than Cloudflare Workers.

### 5. Firebase Cloud Functions

- **What it does:** Serverless backend for Firebase apps.
- **Similarities:** Secure API proxying possible.
- **Differences:** Tied to Firebase ecosystem; not ideal for generic static sites.

### What Makes StatEnv Unique

- **Minimal setup** - Just configure a single file
- **Multi-app support** - One proxy can serve many domains
- **Built-in origin validation and param filtering** - Security-first design
- **Free-tier friendly** - Cloudflare's generous limits make it ideal for indie devs
- **Edge-native** - Global deployment with zero configuration
- **No framework lock-in** - Works with any static site generator
- **Simple configuration** - No complex build processes or middleware
- **Production-ready** - Built-in rate limiting, caching, and monitoring

---

## TL;DR How do I use this?

1. Configure your apps (statenv.config.json for self-hosting, or APP_CONFIG in src/index.js for Cloudflare)
2. Set your secrets: environment variables (self-hosted) or `wrangler secret put` (Cloudflare)
3. Run it: `statenv serve` or `wrangler deploy`
4. Call your APIs with the client helper (`statenv/client`) or plain `fetch`
5. Test

---

**Keep your secrets secret.**

Ready to deploy? Run `wrangler deploy`, or `statenv serve` to self-host.
