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
});
