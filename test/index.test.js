/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

/* eslint-env mocha */
import assert from 'assert';
import esmock from 'esmock';
import actualWorker from '../src/index.js';

// everything but the POST handler, so a write can be driven through the real route
const READ_HANDLER_MOCKS = {
  '../src/handlers/get.js': {
    default: async () => new Response('get-handled', { status: 200 }),
  },
  '../src/handlers/options.js': {
    default: async () => new Response('options-handled', { status: 204 }),
  },
  '../src/handlers/head.js': {
    default: async () => new Response(null, { status: 200 }),
  },
  '../src/handlers/unknown.js': {
    default: () => new Response('unknown', { status: 405 }),
  },
};

const HANDLER_MOCKS = {
  ...READ_HANDLER_MOCKS,
  '../src/handlers/post.js': {
    default: async () => new Response('post-handled', { status: 200 }),
  },
};

const throwingWorker = async (handler) => (await esmock('../src/index.js', {
  ...HANDLER_MOCKS,
  [handler]: {
    default: async () => {
      throw new TypeError('fetch failed');
    },
  },
})).default;

describe('worker fetch handler', () => {
  describe('North Star preview cookie authentication', () => {
    let originalFetch;
    let exchanges;

    beforeEach(() => {
      originalFetch = globalThis.fetch;
      exchanges = 0;
      globalThis.fetch = async () => {
        exchanges += 1;
        return Response.json({});
      };
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    const cookieRequest = (origin, method) => new Request('https://main--site--org.preview.da.live/gimme_cookie', {
      method,
      headers: {
        Origin: origin,
        ...(method === 'OPTIONS' ? {
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization',
        } : { Authorization: 'Bearer test-token' }),
      },
    });

    [
      'https://main-ew.d2izcoqra2ta4u.amplifyapp.com',
      'https://edit-frame.d2izcoqra2ta4u.amplifyapp.com',
      'https://edit-tools.d2izcoqra2ta4u.amplifyapp.com',
      'https://main-ew.d2ue5tepvls5lx.amplifyapp.com',
      'https://aem.adobe.com',
    ].forEach((origin) => {
      it(`allows credentialed cookie authentication from ${origin}`, async () => {
        const env = { AEM_API: 'https://api.aem.live' };
        const preflight = await actualWorker.fetch(cookieRequest(origin, 'OPTIONS'), env);
        const cookie = await actualWorker.fetch(cookieRequest(origin, 'GET'), env);

        assert.strictEqual(preflight.status, 204);
        assert.strictEqual(cookie.status, 200);
        for (const res of [preflight, cookie]) {
          assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), origin);
          assert.strictEqual(res.headers.get('Access-Control-Allow-Credentials'), 'true');
        }
        assert.match(cookie.headers.get('Set-Cookie'), /^__Host-auth_token=test-token;/);
        assert.strictEqual(exchanges, 1);
      });
    });

    [
      'http://edit-frame.d2izcoqra2ta4u.amplifyapp.com',
      'https://edit-frame.otherapp.amplifyapp.com',
      'https://edit-frame.d2izcoqra2ta4u.amplifyapp.com.evil.example',
      'https://edit-frame.evil.d2izcoqra2ta4u.amplifyapp.com',
      'https://main-ew.d2ue5tepvls5lx.amplifyapp.com.evil.example',
      'http://aem.adobe.com',
      'https://aem.adobe.com.evil.example',
    ].forEach((origin) => {
      it(`refuses cookie authentication from ${origin}`, async () => {
        const responses = await Promise.all(['OPTIONS', 'GET'].map((method) => actualWorker.fetch(cookieRequest(origin, method), {})));

        for (const res of responses) {
          assert.strictEqual(res.status, 403);
          assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
          assert.strictEqual(res.headers.get('Access-Control-Allow-Credentials'), null);
          assert.strictEqual(res.headers.get('Set-Cookie'), null);
        }
        assert.strictEqual(exchanges, 0);
      });
    });
  });

  describe('when a handler throws', () => {
    // a throw used to reject worker.fetch, and the runtime answered a bare 500 with no CORS on it,
    // which the editor cannot read at all
    it('answers 500 rather than rejecting', async () => {
      const worker = await throwingWorker('../src/handlers/get.js');
      const req = new Request('https://main--site--org.ue.da.live/some/path');

      const res = await worker.fetch(req, {});

      assert.ok(res instanceof Response, 'must return a Response');
      assert.strictEqual(res.status, 500);
    });

    // the assertion that pins the catch inside the switch: wrapped around withCorsHeaders instead,
    // the status would still be 500 and the headers would be gone
    it('keeps the CORS headers on it', async () => {
      const worker = await throwingWorker('../src/handlers/get.js');
      const req = new Request('https://main--site--org.ue.da.live/some/path', {
        headers: { Origin: 'https://da.live' },
      });

      const res = await worker.fetch(req, {});

      assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), 'https://da.live');
      assert.strictEqual(res.headers.get('Access-Control-Allow-Credentials'), 'true');
    });

    it('answers the same on a POST', async () => {
      const worker = await throwingWorker('../src/handlers/post.js');
      const req = new Request('https://main--site--org.ue.da.live/some/path', { method: 'POST' });

      const res = await worker.fetch(req, {});

      assert.strictEqual(res.status, 500);
    });

    it('sends no body, so nothing internal reaches the browser', async () => {
      const worker = await throwingWorker('../src/handlers/get.js');
      const req = new Request('https://main--site--org.ue.da.live/some/path');

      const res = await worker.fetch(req, {});

      assert.strictEqual(await res.text(), '');
    });
  });

  describe('/.rum/ routing', () => {
    let worker;

    beforeEach(async () => {
      worker = (await esmock('../src/index.js', HANDLER_MOCKS)).default;
    });

    it('silently returns 200 for GET /.rum/100', async () => {
      const req = new Request('https://main--site--org.ue.da.live/.rum/100');
      const res = await worker.fetch(req, {});

      assert.ok(res instanceof Response, 'must return a Response');
      assert.strictEqual(res.status, 200);
    });

    it('silently returns 200 for POST /.rum/100 with JSON body', async () => {
      const req = new Request('https://main--site--org.ue.da.live/.rum/100', {
        method: 'POST',
        body: JSON.stringify({ cwv: { LCP: 1000 } }),
        headers: { 'Content-Type': 'application/json' },
      });
      const res = await worker.fetch(req, {});

      assert.ok(res instanceof Response, 'must return a Response');
      assert.strictEqual(res.status, 200);
    });

    it('silently returns 200 for /.rum/ on any hostname', async () => {
      const req = new Request('https://xyz.ue.da.live/.rum/100');
      const res = await worker.fetch(req, {});

      assert.ok(res instanceof Response, 'must return a Response');
      assert.strictEqual(res.status, 200);
    });
  });

  describe('CORS headers', () => {
    let worker;

    beforeEach(async () => {
      worker = (await esmock('../src/index.js', HANDLER_MOCKS)).default;
    });

    it('mirrors origin and sets credentials for a trusted origin', async () => {
      const req = new Request('https://main--site--org.ue.da.live/some/path', {
        headers: { Origin: 'https://da.live' },
      });
      const res = await worker.fetch(req, {});

      assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), 'https://da.live');
      assert.strictEqual(res.headers.get('Access-Control-Allow-Credentials'), 'true');
    });

    it('returns wildcard and no credentials for an untrusted origin', async () => {
      const req = new Request('https://main--site--org.ue.da.live/some/path', {
        headers: { Origin: 'https://evil.example.com' },
      });
      const res = await worker.fetch(req, {});

      assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
      assert.strictEqual(res.headers.get('Access-Control-Allow-Credentials'), null);
    });

    it('returns wildcard and no credentials when no Origin header is present', async () => {
      const req = new Request('https://main--site--org.ue.da.live/some/path');
      const res = await worker.fetch(req, {});

      assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
      assert.strictEqual(res.headers.get('Access-Control-Allow-Credentials'), null);
    });

    it('sets Allow-Methods and Allow-Headers on trusted origin responses', async () => {
      const req = new Request('https://main--site--org.ue.da.live/some/path', {
        headers: { Origin: 'https://da.live' },
      });
      const res = await worker.fetch(req, {});

      assert.strictEqual(res.headers.get('Access-Control-Allow-Methods'), 'GET, HEAD, POST, OPTIONS');
      assert.strictEqual(res.headers.get('Access-Control-Allow-Headers'), 'Authorization, Content-Type, x-site-token');
    });

    it('sets Allow-Methods and Allow-Headers on untrusted origin responses', async () => {
      const req = new Request('https://main--site--org.ue.da.live/some/path', {
        headers: { Origin: 'https://untrusted.example.com' },
      });
      const res = await worker.fetch(req, {});

      assert.strictEqual(res.headers.get('Access-Control-Allow-Methods'), 'GET, HEAD, POST, OPTIONS');
      assert.strictEqual(res.headers.get('Access-Control-Allow-Headers'), 'Authorization, Content-Type, x-site-token');
    });

    // the allowed origin depends on Origin, so a browser must not reuse a cached `*` answer (an
    // <img> load sends no Origin) for a credentialed fetch from a trusted origin
    it('varies on Origin for a trusted origin', async () => {
      const req = new Request('https://main--site--org.ue.da.live/some/path', {
        headers: { Origin: 'https://da.live' },
      });
      const res = await worker.fetch(req, {});

      assert.strictEqual(res.headers.get('Vary'), 'Origin');
    });

    it('varies on Origin when no Origin header is present', async () => {
      const req = new Request('https://main--site--org.ue.da.live/some/path');
      const res = await worker.fetch(req, {});

      assert.strictEqual(res.headers.get('Vary'), 'Origin');
    });

    it('keeps the Vary values the handler set', async () => {
      const varyWorker = (await esmock('../src/index.js', {
        ...HANDLER_MOCKS,
        '../src/handlers/get.js': {
          default: async () => new Response('js', { headers: { Vary: 'Accept-Encoding, Service-Worker' } }),
        },
      })).default;
      const req = new Request('https://main--site--org.preview.da.live/scripts/scripts.js');
      const res = await varyWorker.fetch(req, {});

      assert.strictEqual(res.headers.get('Vary'), 'Accept-Encoding, Service-Worker, Origin');
    });
  });

  // withCorsHeaders rebuilds every response from the handler, so a header the route set only
  // reaches the caller if that rebuild carries it
  describe('a refused write on a source-bus site', () => {
    const busWorker = async () => (await esmock('../src/index.js', READ_HANDLER_MOCKS, {
      '../src/storage/site.js': { default: async () => ({ exists: true, head: undefined, onSourceBus: true }) },
    })).default;

    const uePost = (origin) => {
      const body = new FormData();
      body.set('data', new File(['<body><main><p>x</p></main></body>'], 'c.html', { type: 'text/html' }));
      return new Request('https://main--site--org.ue.da.live/folder/content', {
        method: 'POST',
        body,
        headers: { Authorization: 'Bearer t', Origin: origin },
      });
    };

    it('keeps the Allow header alongside the CORS headers', async () => {
      const worker = await busWorker();

      const res = await worker.fetch(uePost('https://da.live'), {});

      assert.strictEqual(res.status, 405);
      assert.strictEqual(res.headers.get('Allow'), 'GET, HEAD, OPTIONS');
      assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), 'https://da.live');
      assert.strictEqual(res.headers.get('Access-Control-Allow-Credentials'), 'true');
    });

    it('keeps it for an untrusted origin too', async () => {
      const worker = await busWorker();

      const res = await worker.fetch(uePost('https://main--site--org.ue.da.live'), {});

      assert.strictEqual(res.headers.get('Allow'), 'GET, HEAD, OPTIONS');
      assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
    });
  });

  describe('service workers', () => {
    let worker;
    const env = { LOGIN_SITE_SUFFIX: '.preview.da.live' };
    const fetchAsWorker = (url, e = env, headers = { 'Service-Worker': 'script' }) => worker
      .fetch(new Request(url, { headers }), e);

    beforeEach(async () => {
      worker = (await esmock('../src/index.js', HANDLER_MOCKS)).default;
    });

    it('answers a service worker script on a preview site with one that removes itself', async () => {
      const res = await fetchAsWorker('https://main--site--org.preview.da.live/any/path/sw.js');

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('Content-Type'), 'text/javascript');
      assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
      const body = await res.text();
      assert.ok(body.includes('self.skipWaiting()'), body);
      assert.ok(body.includes('self.registration.unregister()'), body);
      assert.ok(!body.includes('fetch'), body);
    });

    it('serves the same script when it is not fetched as a service worker', async () => {
      const res = await fetchAsWorker('https://main--site--org.preview.da.live/sw.js', env, {});

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'get-handled');
    });

    it('does not touch editor hosts or dev', async () => {
      const editor = await fetchAsWorker('https://main--site--org.ue.da.live/sw.js');
      const dev = await fetchAsWorker('https://main--site--org.preview.da.live/sw.js', {});

      assert.strictEqual(editor.status, 200);
      assert.strictEqual(dev.status, 200);
    });
  });

  // GET, HEAD and POST reach the forward through their handlers; the other methods do not have a
  // handler that knows the site, so the worker sends them there itself
  describe('a method other than GET, HEAD and POST on a creator address', () => {
    const SETTING = {
      CREATOR_LLM: 'http://localhost:4330',
      CREATOR_LLM_SECRET: 'made-up-forward-secret-000000000',
      CREATOR_SITES: '*',
    };
    let worker;

    beforeEach(async () => {
      // a 204 cannot carry the body that names the handler, so this one answers 200
      worker = (await esmock('../src/index.js', {
        ...HANDLER_MOCKS,
        '../src/handlers/options.js': { default: async () => new Response('options-handled') },
      })).default;
    });

    const send = (method, url, env) => worker.fetch(new Request(url, {
      method,
      headers: {
        Origin: 'https://da.live',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    }), env);

    [
      ['a hosted address', 'https://main--site--org.ue.da.live/.creator/llm/api/x'],
      ['localhost', 'https://localhost:4712/org/site/.creator/llm/api/x'],
    ].forEach(([where, url]) => {
      ['OPTIONS', 'PUT', 'DELETE'].forEach((method) => {
        it(`answers ${method} with 405 on ${where}`, async () => {
          const res = await send(method, url, SETTING);

          assert.strictEqual(res.status, 405);
          assert.strictEqual(res.headers.get('Allow'), 'GET, POST');
          assert.strictEqual(res.headers.get('content-type'), 'application/json');
          assert.ok((await res.json()).error);
        });

        it(`answers ${method} as the worker did before the creator without the setting on ${where}`, async () => {
          const res = await send(method, url, {});

          if (method === 'OPTIONS') {
            assert.strictEqual(res.status, 200);
            assert.strictEqual(await res.text(), 'options-handled');
          } else {
            assert.strictEqual(res.status, 405);
            assert.strictEqual(await res.text(), 'unknown');
          }
        });
      });
    });

    it('leaves OPTIONS on any other address to the options handler', async () => {
      const optionsWorker = (await esmock('../src/index.js', {
        ...HANDLER_MOCKS,
        '../src/handlers/options.js': { default: async () => new Response('options-handled') },
      })).default;

      const res = await optionsWorker.fetch(new Request('https://main--site--org.ue.da.live/.creatorx/llm', {
        method: 'OPTIONS',
      }), SETTING);

      assert.strictEqual(await res.text(), 'options-handled');
    });
  });

  // through the whole worker, so withCorsHeaders, which trusts some origins with credentials,
  // is on the way out
  describe('the creator forward through the worker', () => {
    const env = {
      CREATOR_LLM: 'http://localhost:4330',
      CREATOR_LLM_SECRET: 'made-up-forward-secret-000000000',
      CREATOR_SITES: '*',
    };
    let worker;

    beforeEach(async () => {
      worker = (await import('../src/index.js')).default;
    });

    afterEach(() => {
      delete globalThis.fetch;
    });

    it('refuses a trusted origin with the author cookie before anything reaches the service', async () => {
      let fetched = 0;
      globalThis.fetch = async () => {
        fetched += 1;
        return new Response('{}');
      };

      const res = await worker.fetch(new Request('https://main--site--org.ue.da.live/.creator/llm/api/x', {
        method: 'POST',
        body: 'x',
        headers: {
          Origin: 'https://da.live',
          'Sec-Fetch-Site': 'same-site',
          'Sec-Fetch-Mode': 'cors',
          Cookie: '__Host-auth_token=a',
          'Content-Type': 'text/plain',
        },
      }), env);

      assert.strictEqual(res.status, 403);
      assert.strictEqual(fetched, 0);
    });

    it('streams the answer through the CORS headers', async () => {
      let feed;
      globalThis.fetch = async () => new Response(new ReadableStream({
        start(controller) {
          feed = controller;
        },
      }), { headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': 'https://evil.example' } });

      const res = await worker.fetch(new Request('https://main--site--org.ue.da.live/.creator/llm/api/stream', {
        headers: { 'Sec-Fetch-Site': 'same-origin', Cookie: '__Host-auth_token=a' },
      }), env);

      assert.notStrictEqual(res.headers.get('Access-Control-Allow-Origin'), 'https://evil.example');
      const reader = res.body.getReader();
      feed.enqueue(new TextEncoder().encode('data: first\n\n'));
      assert.strictEqual(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n');
      feed.close();
      assert.strictEqual((await reader.read()).done, true);
    });

    // Headers.get joins the values of a header set twice with ", "; each is compared with one value
    it('carries each of the forward\'s own headers exactly once after the CORS headers', async () => {
      globalThis.fetch = async () => new Response('{}', {
        headers: {
          'content-type': 'application/json',
          'cache-control': 'public, max-age=86400',
          'x-content-type-options': 'none',
          'content-security-policy': "default-src 'none'",
          'cross-origin-resource-policy': 'cross-origin',
        },
      });

      const res = await worker.fetch(new Request('https://main--site--org.ue.da.live/.creator/llm/api/x', {
        headers: { 'Sec-Fetch-Site': 'same-origin', Cookie: '__Host-auth_token=a' },
      }), env);

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('cache-control'), 'no-store');
      assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
      assert.strictEqual(res.headers.get('content-security-policy'), 'sandbox');
      assert.strictEqual(res.headers.get('cross-origin-resource-policy'), 'same-origin');
      assert.ok(res.headers.get('access-control-allow-origin'));
    });
  });

  // the worker with its real handlers and its real gate. Every route a request could reach is
  // counted and answers as itself; the creator's forward only records that it was entered. What
  // each request got before the creator was added is read off the code before it
  describe('a path under /.creator/ while the creator is off', () => {
    const SECRET = 'made-up-forward-secret-000000000';
    const TOO_LONG_SECRET = SECRET.padEnd(257, '0');
    const HOSTED = 'https://main--site--org.ue.da.live';
    const LOCAL = 'https://localhost:4712';
    const NO_SITE = 'https://da.live';
    const route = (name) => ({ status: 200, body: `from the ${name}`, routes: [name] });
    const CORS = { status: 204, body: '', routes: [] };
    const UNKNOWN = { status: 501, body: '{"message":"Unknown method."}', routes: [] };

    const BEFORE = [
      ['GET', `${HOSTED}/.creator/llm/overlay.js`, route('preview proxy')],
      ['GET', `${HOSTED}/.creator/notes`, route('store')],
      ['GET', `${LOCAL}/org/site/.creator/llm/overlay.js`, route('preview proxy')],
      ['GET', `${LOCAL}/org/site/.creator/notes`, route('store')],
      // on localhost the first two segments name the org and the site
      ['GET', `${LOCAL}/.creator/llm/gimme_cookie`, route('cookie route')],
      ['GET', `${NO_SITE}/.creator/llm/overlay.js`, { status: 404, body: '', routes: [] }],
      ['HEAD', `${HOSTED}/.creator/llm/overlay.js`, route('preview proxy')],
      ['HEAD', `${HOSTED}/.creator/notes`, route('store')],
      ['HEAD', `${LOCAL}/org/site/.creator/llm/overlay.js`, route('preview proxy')],
      ['HEAD', `${LOCAL}/org/site/.creator/notes`, route('store')],
      ['HEAD', `${NO_SITE}/.creator/llm/overlay.js`, { status: 404, body: '', routes: [] }],
      ['POST', `${HOSTED}/.creator/llm/api/x`, route('store')],
      ['POST', `${LOCAL}/org/site/.creator/llm/api/x`, route('store')],
      ['POST', `${NO_SITE}/.creator/llm/api/x`, { status: 404, body: '', routes: [] }],
      ['OPTIONS', `${HOSTED}/.creator/llm/api/x`, CORS],
      ['OPTIONS', `${LOCAL}/org/site/.creator/llm/api/x`, CORS],
      ['OPTIONS', `${NO_SITE}/.creator/llm/api/x`, CORS],
      ['PUT', `${HOSTED}/.creator/llm/api/x`, UNKNOWN],
      ['PUT', `${LOCAL}/org/site/.creator/llm/api/x`, UNKNOWN],
      ['PUT', `${NO_SITE}/.creator/llm/api/x`, UNKNOWN],
    ];

    let worker;
    let seen;
    let errors;
    let consoleError;

    before(async () => {
      const answer = (name) => async () => {
        seen.push(name);
        return new Response(`from the ${name}`, { status: 200 });
      };
      worker = (await esmock('../src/index.js', {}, {
        '../src/routes/aem-proxy.js': { handleAEMProxyRequest: answer('preview proxy') },
        '../src/routes/da-admin.js': {
          daSourceGet: answer('store'), daSourceHead: answer('store'), daSourcePost: answer('store'),
        },
        '../src/routes/cookie.js': { getCookie: answer('cookie route') },
        '../src/routes/creator.js': { handleCreatorRequest: answer('creator') },
      })).default;
    });

    beforeEach(() => {
      seen = [];
      errors = [];
      consoleError = console.error;
      console.error = (...args) => errors.push(args.join(' '));
    });

    afterEach(() => {
      console.error = consoleError;
    });

    const send = (method, url, env) => worker.fetch(new Request(url, {
      method,
      body: method === 'POST' ? '{"say":"hi"}' : undefined,
      headers: {
        Authorization: 'Bearer t',
        Origin: 'https://da.live',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    }), env);

    [
      ['without the service setting', {}, undefined],
      ['with an empty service setting', { CREATOR_LLM: '' }, undefined],
      [
        'with a service setting that has a query',
        { CREATOR_LLM: 'http://localhost:4330/?key=1', CREATOR_LLM_SECRET: SECRET },
        { setting: 'CREATOR_LLM', reason: /query/, hidden: /key=1/ },
      ],
      [
        'with a service setting that has a user name and a password',
        { CREATOR_LLM: 'http://zork:qux9@localhost:4330', CREATOR_LLM_SECRET: SECRET },
        { setting: 'CREATOR_LLM', reason: /user name or a password/, hidden: /zork|qux9/ },
      ],
      [
        'with a service setting of another scheme',
        { CREATOR_LLM: 'ftp://localhost:4330', CREATOR_LLM_SECRET: SECRET },
        { setting: 'CREATOR_LLM', reason: /http: or https:/, hidden: /ftp:/ },
      ],
      [
        'with an http service setting away from this computer',
        { CREATOR_LLM: 'http://creator.example', CREATOR_LLM_SECRET: SECRET },
        { setting: 'CREATOR_LLM', reason: /https:/, hidden: /creator\.example/ },
      ],
      ...[
        ['an array with an https address', ['https://service.example'], /service\.example/],
        ['an array with a local http address', ['http://localhost:4330'], /localhost|4330/],
        ['the number 123', 123, /123/],
        ['true', true, /true/],
        ['an object', {}, /\{\}|object Object/],
      ].map(([what, value, hidden]) => [
        `with a service setting that is ${what}`,
        { CREATOR_LLM: value, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: '*' },
        { setting: 'CREATOR_LLM', reason: /not a string/, hidden },
      ]),
      [
        'without the secret setting',
        { CREATOR_LLM: 'http://localhost:4330' },
        { setting: 'CREATOR_LLM_SECRET', reason: /missing/ },
      ],
      [
        'with a 31-character secret',
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000' },
        { setting: 'CREATOR_LLM_SECRET', reason: /shorter than 32 characters/, hidden: /made-up|00000000|31/ },
      ],
      [
        'with a 257-character secret',
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: TOO_LONG_SECRET },
        { setting: 'CREATOR_LLM_SECRET', reason: /longer than 256 characters/, hidden: /made-up|00000000|257/ },
      ],
      [
        'with a comma in the secret',
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000,' },
        { setting: 'CREATOR_LLM_SECRET', reason: /character it cannot have/, hidden: /made-up|00000000/ },
      ],
      [
        'with a space in the secret',
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000 ' },
        { setting: 'CREATOR_LLM_SECRET', reason: /character it cannot have/, hidden: /made-up|00000000/ },
      ],
      [
        'with a non-ASCII character in the secret',
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000é' },
        { setting: 'CREATOR_LLM_SECRET', reason: /character it cannot have/, hidden: /made-up|00000000|é/ },
      ],
      ...[
        ['the number 123', 123, /123/],
        ['a number of 40 digits', JSON.parse('1234567890123456789012345678901234567890'), /1\.23|e\+39/],
        ['true', true, /true/],
        ['an object', {}, /\{\}|object Object/],
        ['an array', ['a'], /\["a"\]/],
      ].map(([what, value, hidden]) => [
        `with a secret that is ${what}`,
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: value, CREATOR_SITES: '*' },
        { setting: 'CREATOR_LLM_SECRET', reason: /not a string/, hidden },
      ]),
      [
        'without the sites setting',
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: SECRET },
        undefined,
      ],
      [
        'with an empty sites setting',
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: '' },
        undefined,
      ],
      [
        'with a sites setting that names another site',
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: 'other/site' },
        undefined,
      ],
      [
        'with a sites setting that has no usable entry',
        { CREATOR_LLM: 'http://localhost:4330', CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: 'org, */site' },
        { setting: 'CREATOR_SITES', reason: /entry/, hidden: /org,|\*\/site/ },
      ],
    ].forEach(([title, env, log]) => {
      describe(title, () => {
        BEFORE.forEach(([method, url, before]) => {
          it(`answers ${method} ${url} as before and does not enter the creator`, async () => {
            const res = await send(method, url, env);

            assert.strictEqual(res.status, before.status);
            assert.strictEqual(await res.text(), before.body);
            assert.deepStrictEqual(seen, before.routes);
            assert.strictEqual(errors.length, log ? 1 : 0, errors.join('\n'));
          });
        });

        if (log) {
          it(`says once for each request why ${log.setting} is not used, and not what it is`, async () => {
            await send('GET', `${HOSTED}/products/`, env);
            await send('GET', `${HOSTED}/.creator/llm/overlay.js`, env);

            assert.strictEqual(errors.length, 2);
            errors.forEach((error) => {
              assert.match(error, new RegExp(log.setting));
              assert.match(error, log.reason);
              if (log.hidden) assert.doesNotMatch(error, log.hidden);
            });
          });
        }
      });
    });

    it('says that a non-string sites setting is not used and the creator is on for no site', async () => {
      await send('GET', `${HOSTED}/products/`, {
        CREATOR_LLM: 'http://localhost:4330',
        CREATOR_LLM_SECRET: SECRET,
        CREATOR_SITES: null,
      });

      assert.strictEqual(errors.length, 1);
      assert.match(errors[0], /CREATOR_SITES is not a string/);
      assert.match(errors[0], /the setting is not used by the creator, which is on for no site/);
      assert.doesNotMatch(errors[0], /null/);
    });

    // the same harness with a usable setting, in which the forward's stand-in is entered
    describe('with a usable setting', () => {
      ['GET', 'HEAD', 'POST', 'OPTIONS', 'PUT'].forEach((method) => {
        [`${HOSTED}/.creator/llm/api/x`, `${LOCAL}/org/site/.creator/llm/api/x`].forEach((url) => {
          it(`enters the creator for ${method} ${url}, and says nothing`, async () => {
            const res = await send(method, url, {
              CREATOR_LLM: 'http://localhost:4330',
              CREATOR_LLM_SECRET: SECRET,
              CREATOR_SITES: '*',
            });

            assert.strictEqual(res.status, 200);
            assert.deepStrictEqual(seen, ['creator']);
            assert.deepStrictEqual(errors, []);
          });
        });
      });

      // these are /.creator/llm/x once decoded, as the store reads a path
      ['GET', 'POST'].forEach((method) => {
        [`${HOSTED}/.%63reator/llm/x`, `${LOCAL}/org/site/.%63reator/llm/x`].forEach((url) => {
          it(`enters the creator for ${method} ${url}, with an escaped letter`, async () => {
            const res = await send(method, url, {
              CREATOR_LLM: 'http://localhost:4330',
              CREATOR_LLM_SECRET: SECRET,
              CREATOR_SITES: '*',
            });

            assert.strictEqual(res.status, 200);
            assert.deepStrictEqual(seen, ['creator']);
          });
        });
      });

      it('uses a valid site entry and logs an unusable entry once', async () => {
        const res = await send('GET', `${HOSTED}/.creator/llm/api/x`, {
          CREATOR_LLM: 'http://localhost:4330',
          CREATOR_LLM_SECRET: SECRET,
          CREATOR_SITES: 'org/site, not/a/site',
        });

        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(seen, ['creator']);
        assert.strictEqual(errors.length, 1);
        assert.match(errors[0], /CREATOR_SITES/);
        assert.match(errors[0], /entry/);
        assert.match(errors[0], /the unusable entry is ignored by the creator/);
        assert.doesNotMatch(errors[0], /not used/);
        assert.doesNotMatch(errors[0], /not\/a\/site/);
      });
    });

    describe('with a usable setting on a request that does not name both an org and a site', () => {
      const unnamed = [
        ['an empty site', HOSTED.replace('--site--', '----')],
        ['an empty org', `${LOCAL}//site`],
      ];
      const requests = [
        ['GET', '/.creator/llm/overlay.js'],
        ['GET', '/.creator/notes'],
        ['OPTIONS', '/.creator/llm/api/x'],
        ['PUT', '/.creator/llm/api/x'],
      ];

      unnamed.forEach(([what, base]) => {
        ['*', 'org/*'].forEach((sites) => {
          requests.forEach(([method, path]) => {
            it(
              `answers ${method} ${path} with ${what} as with no creator setting when CREATOR_SITES is ${sites}`,
              async () => {
                const beforeRes = await send(method, `${base}${path}`, {});
                const before = {
                  status: beforeRes.status,
                  body: await beforeRes.text(),
                  routes: [...seen],
                };
                seen = [];

                const res = await send(method, `${base}${path}`, {
                  CREATOR_LLM: 'http://localhost:4330',
                  CREATOR_LLM_SECRET: SECRET,
                  CREATOR_SITES: sites,
                });

                assert.strictEqual(res.status, before.status);
                assert.strictEqual(await res.text(), before.body);
                assert.deepStrictEqual(seen, before.routes);
                assert.deepStrictEqual(errors, []);
              },
            );
          });
        });
      });
    });
  });
});
