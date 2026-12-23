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
import { getDaCtx } from '../../src/utils/daCtx.js';
import { PREVIEW_HOST, UpstreamError } from '../../src/utils/upstream.js';

describe('MP4 routing and proxying', () => {
  let savedFetch;

  beforeEach(() => {
    savedFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
  });

  [
    { method: 'GET', path: '/site/media_example.mp4', status: 200 },
    {
      method: 'GET', path: '/site/media_example.MP4?download=1', range: 'bytes=0-63', status: 206,
    },
    { method: 'HEAD', path: '/site/media_example.mp4', status: 200 },
    {
      method: 'HEAD', path: '/site/media_example.mp4', range: 'bytes=0-63', status: 200,
    },
  ].forEach(({
    method, path, range, status,
  }) => {
    it(`proxies ${method} ${path} with range=${range ?? 'none'} without reading DA source`, async () => {
      const headers = { 'x-site-token': 'token site-secret' };
      if (range) headers.Range = range;
      const req = new Request(`https://main--site--org.preview.da.live${path}`, { method, headers });
      const handler = (await esmock(`../../src/handlers/${method.toLowerCase()}.js`, {
        '../../src/routes/da-admin.js': {
          daSourceGet: async () => assert.fail('MP4 must not read DA source'),
          daSourceHead: async () => assert.fail('MP4 must not read DA source'),
        },
      })).default;
      const bytes = Uint8Array.from({ length: 64 }, (_, i) => i);
      let upstream;
      globalThis.fetch = async (request) => {
        upstream = request;
        return new Response(method === 'HEAD' ? null : bytes, {
          status,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': '64',
            'Accept-Ranges': 'bytes',
            ...(status === 206 ? { 'Content-Range': 'bytes 0-63/692174' } : {}),
          },
        });
      };

      const response = await handler({ req, env: {}, daCtx: getDaCtx(req) });

      assert.strictEqual(upstream.method, method);
      assert.strictEqual(upstream.url, `https://main--site--org.aem.page${path}`);
      assert.strictEqual(upstream.headers.get('Range'), range ?? null);
      assert.strictEqual(upstream.headers.get('Authorization'), 'token site-secret');
      assert.strictEqual(response.status, status);
      assert.strictEqual(response.headers.get('Content-Type'), 'video/mp4');
      assert.strictEqual(response.headers.get('Content-Length'), '64');
      assert.strictEqual(response.headers.get('Accept-Ranges'), 'bytes');
      assert.strictEqual(response.headers.get('Content-Range'), status === 206 ? 'bytes 0-63/692174' : null);
      assert.deepStrictEqual(new Uint8Array(await response.arrayBuffer()), method === 'HEAD' ? new Uint8Array() : bytes);
    });
  });

  ['GET', 'HEAD'].forEach((method) => {
    [403, 404, 416].forEach((status) => {
      it(`preserves ${method} upstream ${status} responses`, async () => {
        const req = new Request('https://main--site--org.preview.da.live/media_example.mp4', { method });
        const handler = (await esmock(`../../src/handlers/${method.toLowerCase()}.js`)).default;
        globalThis.fetch = async () => new Response(null, {
          status, headers: { 'Content-Range': 'bytes */692174' },
        });

        const response = await handler({ req, env: {}, daCtx: getDaCtx(req) });

        assert.strictEqual(response.status, status);
        assert.strictEqual(response.headers.get('Content-Range'), 'bytes */692174');
        assert.strictEqual(await response.text(), '');
      });
    });
  });
});

describe('native AEM HEAD proxying', () => {
  let savedFetch;

  beforeEach(() => {
    savedFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
  });

  [
    '/styles/styles.css',
    '/scripts/scripts.js',
    '/fonts/font.woff2',
    '/folder/content.html',
    '/image.png',
    '/config.json',
    '/taxonomy.json?sheet=tags&offset=0&limit=1',
  ].forEach((path) => {
    it(`forwards HEAD for ${path} without reading a response body`, async () => {
      const req = new Request(`https://main--site--org.preview.da.live${path}`, {
        method: 'HEAD',
        headers: { 'x-site-token': 'token site-secret', Cookie: '__Host-auth_token=ims-secret' },
      });
      const handler = (await esmock('../../src/handlers/head.js', {
        '../../src/routes/da-admin.js': {
          daSourceHead: async () => new Response(null, { status: 404 }),
        },
      })).default;
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '12345',
        'Content-Encoding': 'gzip',
        ETag: '"origin-etag"',
      };
      let upstreamCalls = 0;
      globalThis.fetch = async (upstreamReq, options) => {
        upstreamCalls += 1;
        assert.strictEqual(upstreamReq.method, 'HEAD');
        assert.strictEqual(upstreamReq.url, `https://main--site--org.aem.page${path}`);
        assert.strictEqual(upstreamReq.headers.get('Origin'), 'https://main--site--org.aem.page');
        assert.strictEqual(upstreamReq.headers.get('Authorization'), 'token site-secret');
        assert.strictEqual(upstreamReq.headers.get('Cookie'), null);
        assert.strictEqual(options.cf.cacheTtl, 0);
        const response = new Response(null, { headers });
        response.text = () => assert.fail('HEAD must not read the upstream body');
        return response;
      };

      const response = await handler({ req, env: {}, daCtx: getDaCtx(req) });

      assert.strictEqual(upstreamCalls, 1);
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.body, null);
      Object.entries(headers).forEach(([name, value]) => {
        assert.strictEqual(response.headers.get(name), value);
      });
    });
  });

  [200, 304, 403, 404, 503].forEach((status) => {
    it(`preserves HEAD status ${status} and headers for an entry script`, async () => {
      const req = new Request('https://main--site--org.preview.da.live/scripts/scripts.js', {
        method: 'HEAD',
        headers: { 'Accept-Encoding': 'gzip' },
      });
      const { handleAEMProxyRequest } = await esmock('../../src/routes/aem-proxy.js');
      const headers = {
        'Content-Type': 'application/javascript',
        'Content-Length': '12345',
        'Content-Encoding': 'gzip',
        ETag: '"script-etag"',
      };
      globalThis.fetch = async (upstreamReq) => {
        assert.strictEqual(upstreamReq.method, 'HEAD');
        assert.strictEqual(upstreamReq.headers.get('Accept-Encoding'), 'gzip');
        return new Response(null, { status, statusText: 'Origin status', headers });
      };

      const response = await handleAEMProxyRequest({ req, env: {}, daCtx: getDaCtx(req) });

      assert.strictEqual(response.status, status);
      assert.strictEqual(response.statusText, 'Origin status');
      assert.strictEqual(response.body, null);
      Object.entries(headers).forEach(([name, value]) => {
        assert.strictEqual(response.headers.get(name), value);
      });
    });
  });
});

describe('JSON sheet query routing', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  ['GET', 'HEAD'].forEach((method) => {
    it(`sends ${method} sheet parameters only to AEM, not DA source`, async () => {
      const req = new Request('https://main--site--org.preview.da.live/taxonomy.json?sheet=tags&offset=0&limit=1', {
        method,
      });
      let sourceReads = 0;
      const readSource = async () => {
        sourceReads += 1;
        return new Response('DA source');
      };
      const handler = (await esmock(`../../src/handlers/${method.toLowerCase()}.js`, {
        '../../src/routes/da-admin.js': {
          daSourceGet: readSource,
          daSourceHead: readSource,
        },
      })).default;
      const upstreamUrls = [];
      globalThis.fetch = async (upstreamReq) => {
        assert.strictEqual(upstreamReq.method, method);
        upstreamUrls.push(upstreamReq.url);
        return new Response(method === 'HEAD' ? null : 'AEM sheet', {
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const res = await handler({ req, env: {}, daCtx: getDaCtx(req) });

      assert.deepStrictEqual(upstreamUrls, [
        'https://main--site--org.aem.page/taxonomy.json?sheet=tags&offset=0&limit=1',
      ]);
      assert.strictEqual(sourceReads, 0);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), method === 'HEAD' ? '' : 'AEM sheet');
    });
  });
});

describe('AEM proxy script compatibility', () => {
  let handleAEMProxyRequest;
  const env = { UE_HOST: 'test-host', UE_SERVICE: 'test-service' };

  beforeEach(async () => {
    const mod = await esmock('../../src/routes/aem-proxy.js');
    handleAEMProxyRequest = mod.handleAEMProxyRequest;
  });

  afterEach(() => {
    delete globalThis.fetch;
  });

  [
    'export function decorateMain() {}',
    'export async function reloadEditable() {}',
    'const decorateMain = () => {}; export { decorateMain };',
    'const edit = () => {}; export { edit as reloadEditable };',
    "import('https://da.live/nx/public/plugins/quick-edit/quick-edit-init.js');",
  ].forEach((code) => {
    it(`preserves the source and headers of an already supported script: ${code}`, async () => {
      const req = new Request('https://main--site--org.ue.da.live/scripts/scripts.js', {
        headers: { 'Accept-Encoding': 'gzip' },
      });
      const bytes = new TextEncoder().encode(code);
      const upstreamResponse = new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': 'application/javascript',
          'Content-Length': String(bytes.length),
          'Content-Encoding': 'gzip',
          ETag: '"script-etag"',
        },
      });
      globalThis.fetch = async (upstreamReq) => {
        assert.strictEqual(upstreamReq.headers.get('Accept-Encoding'), null);
        return upstreamResponse;
      };

      const res = await handleAEMProxyRequest({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(new Uint8Array(await res.arrayBuffer()), bytes);
      assert.deepStrictEqual([...res.headers], [...upstreamResponse.headers]);
    });
  });

  const jsResponse = (code, status = 200) => new Response(code, {
    status,
    statusText: 'Origin status',
    headers: {
      'Content-Type': 'application/javascript',
      'Content-Length': String(code.length),
      'Content-Encoding': 'gzip',
      ETag: '"script-etag"',
    },
  });

  [
    'https://main--site--org.ue.da.live/scripts/scripts.js',
    'https://main--site--org.ue.da.live/subfolder/scripts.js?v=1',
    'https://localhost/org/site/subfolder/scripts.js',
  ].forEach((url) => {
    it(`appends the compatibility bootstrap without a cookie for ${url}`, async () => {
      const req = new Request(url, { headers: { 'Accept-Encoding': 'gzip' } });
      const daCtx = getDaCtx(req);
      const code = 'function decorateMain() {}';
      globalThis.fetch = async (upstreamReq) => {
        assert.strictEqual(new URL(upstreamReq.url).pathname, daCtx.aemPathname);
        assert.strictEqual(upstreamReq.headers.get('Accept-Encoding'), null);
        return jsResponse(code);
      };

      const res = await handleAEMProxyRequest({ req, env, daCtx });

      assert.strictEqual(await res.text(), `${code}
;globalThis.daQuickEditCompat = {
  decorateMain: typeof decorateMain === 'function' ? decorateMain : undefined,
  loadBlocks: typeof loadBlocks === 'function' ? loadBlocks : undefined,
  loadPage: typeof loadPage === 'function' ? loadPage : undefined,
};
`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.statusText, 'Origin status');
      assert.strictEqual(res.headers.get('Content-Length'), null);
      assert.strictEqual(res.headers.get('Content-Encoding'), null);
      assert.strictEqual(res.headers.get('Content-Type'), 'application/javascript');
      assert.strictEqual(res.headers.get('ETag'), '"script-etag"');
      assert.strictEqual(res.headers.get('Set-Cookie'), null);
    });
  });

  [
    { path: '/scripts/aem.js', status: 200, encoding: 'gzip' },
    { path: '/scripts/not-scripts.js', status: 200, encoding: 'gzip' },
    { path: '/scripts.js.bak', status: 200, encoding: 'gzip' },
    { path: '/scripts/scripts.js', status: 404, encoding: null },
    { path: '/scripts/scripts.js', status: 503, encoding: null },
  ].forEach(({ path, status, encoding }) => {
    it(`passes ${path} with status ${status} through unchanged`, async () => {
      const req = new Request(`https://main--site--org.ue.da.live${path}`, {
        headers: { 'Accept-Encoding': 'gzip' },
      });
      const code = 'export function loadPage() {}';
      globalThis.fetch = async (upstreamReq) => {
        assert.strictEqual(upstreamReq.headers.get('Accept-Encoding'), encoding);
        return jsResponse(code, status);
      };

      const res = await handleAEMProxyRequest({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, status);
      assert.strictEqual(await res.text(), code);
      assert.strictEqual(res.headers.get('Content-Length'), String(code.length));
      assert.strictEqual(res.headers.get('Content-Encoding'), 'gzip');
    });
  });

  it('passes a non-JavaScript response through unchanged', async () => {
    const req = new Request('https://main--site--org.ue.da.live/scripts/scripts.js', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    globalThis.fetch = async (upstreamReq) => {
      assert.strictEqual(upstreamReq.headers.get('Accept-Encoding'), null);
      return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
    };

    const res = await handleAEMProxyRequest({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(await res.text(), '<html></html>');
  });
});

describe('AEM proxy Vary: Service-Worker', () => {
  let handleAEMProxyRequest;
  const env = { LOGIN_SITE_SUFFIX: '.preview.da.live' };
  const proxy = (url, contentType, headers = {}) => {
    globalThis.fetch = async () => new Response('x', { headers: { 'Content-Type': contentType, ...headers } });
    const req = new Request(url);
    return handleAEMProxyRequest({ req, env, daCtx: getDaCtx(req) });
  };

  beforeEach(async () => {
    ({ handleAEMProxyRequest } = await esmock('../../src/routes/aem-proxy.js'));
  });

  afterEach(() => {
    delete globalThis.fetch;
  });

  it('varies a script on a preview site, keeping its Vary', async () => {
    const res = await proxy('https://main--site--org.preview.da.live/sw.js', 'application/javascript', { Vary: 'Accept-Encoding' });
    assert.strictEqual(res.headers.get('Vary'), 'Accept-Encoding, Service-Worker');
  });

  it('varies the compatibility-patched scripts.js too', async () => {
    const res = await proxy('https://main--site--org.preview.da.live/scripts/scripts.js', 'text/javascript');
    assert.ok(await res.text() !== 'x');
    assert.strictEqual(res.headers.get('Vary'), 'Service-Worker');
  });

  it('leaves anything that is not a script alone', async () => {
    const res = await proxy('https://main--site--org.preview.da.live/styles/styles.css', 'text/css');
    assert.strictEqual(res.headers.get('Vary'), null);
  });

  it('leaves scripts on editor hosts alone', async () => {
    const res = await proxy('https://main--site--org.ue.da.live/sw.js', 'application/javascript');
    assert.strictEqual(res.headers.get('Vary'), null);
  });
});

describe('AEM proxy upstream failures', () => {
  let handleAEMProxyRequest;
  const env = { UE_HOST: 'test-host', UE_SERVICE: 'test-service' };

  beforeEach(async () => {
    const mod = await esmock('../../src/routes/aem-proxy.js');
    handleAEMProxyRequest = mod.handleAEMProxyRequest;
  });

  afterEach(() => {
    delete globalThis.fetch;
  });

  it('names the preview host when the read cannot be made', async () => {
    const req = new Request('https://main--site--org.ue.da.live/styles/styles.css');
    const daCtx = getDaCtx(req);

    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };

    await assert.rejects(
      () => handleAEMProxyRequest({ req, env, daCtx }),
      (e) => e instanceof UpstreamError && e.upstream === PREVIEW_HOST,
    );
  });

  it('logs only upstream 5xx responses', async () => {
    const req = new Request('https://main--site--org.ue.da.live/styles/styles.css');
    const daCtx = getDaCtx(req);
    const logged = [];
    const { log, warn } = console;
    console.log = (...args) => logged.push(['log', ...args]);
    console.warn = (...args) => logged.push(['warn', ...args]);
    try {
      globalThis.fetch = async () => new Response('ok', { status: 200 });
      await handleAEMProxyRequest({ req, env, daCtx });
      assert.deepStrictEqual(logged, []);

      globalThis.fetch = async () => new Response('down', { status: 503, statusText: 'Service Unavailable' });
      await handleAEMProxyRequest({ req, env, daCtx });
      assert.strictEqual(logged.length, 1);
      assert.strictEqual(logged[0][0], 'warn');
      assert.match(logged[0][1], /^<- .*styles\.css\. 503 Service Unavailable$/);
    } finally {
      console.log = log;
      console.warn = warn;
    }
  });
});
