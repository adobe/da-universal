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
import reqs from '../mocks/req.js';

const { getDaCtx } = await import('../../src/utils/daCtx.js');
const { PREVIEW_HOST, UpstreamError } = await import('../../src/utils/upstream.js');

describe('GET handler', () => {
  describe('early returns', () => {
    let getHandler;

    beforeEach(async () => {
      getHandler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': { daSourceGet: async () => new Response() },
        '../../src/routes/aem-proxy.js': { handleAEMProxyRequest: async () => new Response() },
      })).default;
    });

    it('returns 404 when site is missing', async () => {
      const daCtx = getDaCtx(reqs.invalid);
      const env = {};

      const res = await getHandler({ req: reqs.invalid, env, daCtx });

      assert.strictEqual(res.status, 404);
    });

    it('returns 404 for /favicon.ico', async () => {
      const req = new Request('https://main--site--org.ue.da.live/favicon.ico');
      const daCtx = getDaCtx(req);
      const env = {};

      const res = await getHandler({ req, env, daCtx });

      assert.strictEqual(res.status, 404);
    });

    it('returns robots.txt for /robots.txt', async () => {
      const req = new Request('https://main--site--org.ue.da.live/robots.txt');
      const daCtx = getDaCtx(req);
      const env = {};

      const res = await getHandler({ req, env, daCtx });

      assert.strictEqual(res.status, 200);
      const body = await res.text();
      assert.ok(body.includes('User-agent:'));
      assert.ok(body.includes('Disallow:'));
    });
  });

  describe('gimme_cookie', () => {
    let getHandler;
    let getCookieArgs;

    beforeEach(async () => {
      getCookieArgs = undefined;
      getHandler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': { daSourceGet: async () => new Response() },
        '../../src/routes/aem-proxy.js': { handleAEMProxyRequest: async () => new Response() },
        '../../src/routes/cookie.js': {
          getCookie: async (args) => {
            getCookieArgs = args;
            return new Response('cookie-set', { status: 200 });
          },
        },
      })).default;
    });

    it('returns getCookie response for /gimme_cookie', async () => {
      const req = new Request('https://main--site--org.ue.da.live/gimme_cookie');
      const daCtx = getDaCtx(req);
      const env = {};

      const res = await getHandler({ req, env, daCtx });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'cookie-set');
      assert.strictEqual(getCookieArgs.req, req);
      assert.strictEqual(getCookieArgs.env, env);
      assert.strictEqual(getCookieArgs.daCtx, daCtx);
    });
  });

  describe('login', () => {
    let getHandler;
    let called;
    const env = {
      IMS_HOST: 'https://ims.example',
      IMS_CLIENT_ID: 'darkalley',
      IMS_CLIENT_SECRET: 'shh',
      LOGIN_STATE_SIGN_SECRET: 'secret',
      LOGIN_HOST: 'login.preview.da.live',
      LOGIN_SITE_SUFFIX: '.preview.da.live',
    };
    const route = (name) => async () => {
      called = name;
      return new Response(name);
    };

    beforeEach(async () => {
      called = undefined;
      getHandler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': { daSourceGet: route('daSourceGet') },
        '../../src/routes/aem-proxy.js': { handleAEMProxyRequest: route('aem') },
        '../../src/routes/login.js': {
          startLogin: route('startLogin'),
          confirmLogin: route('confirmLogin'),
          relayAck: route('relayAck'),
          logout: route('logout'),
        },
      })).default;
    });

    const get = (url, e = env) => {
      const req = new Request(url);
      return getHandler({ req, env: e, daCtx: getDaCtx(req) });
    };

    it('relays the IMS callback on the login host, which has no site', async () => {
      await get('https://login.preview.da.live/.login/ack?code=c&state=s');
      assert.strictEqual(called, 'relayAck');
    });

    it('asks to confirm the site on the login host', async () => {
      await get('https://login.preview.da.live/.login?h=main--site--org.preview.da.live&path=/x');
      assert.strictEqual(called, 'confirmLogin');
    });

    it('answers nothing else on the login host', async () => {
      const res = await get('https://login.preview.da.live/index.html');
      assert.strictEqual(res.status, 404);
      assert.strictEqual(called, undefined);
    });

    it('starts the login on a site', async () => {
      await get('https://main--site--org.preview.da.live/.login?path=/x');
      assert.strictEqual(called, 'startLogin');
    });

    it('takes no code or token by GET on a site, and goes home', async () => {
      const res = await get('https://main--site--org.preview.da.live/.login/ack?code=c&state=s&token=t');
      assert.strictEqual(res.status, 303);
      assert.strictEqual(res.headers.get('Location'), 'https://main--site--org.preview.da.live/');
      assert.strictEqual(res.headers.getSetCookie().length, 0);
      assert.strictEqual(called, undefined);
    });

    it('leaves /.login to the site when login is not configured', async () => {
      await get('https://main--site--org.preview.da.live/.login', {});
      assert.strictEqual(called, 'daSourceGet');
    });

    it('signs out on a site', async () => {
      await get('https://main--site--org.preview.da.live/.logout?path=/x');
      assert.strictEqual(called, 'logout');
    });

    it('leaves /.login to the site when the state signing secret is not set', async () => {
      await get('https://main--site--org.preview.da.live/.login', { ...env, LOGIN_STATE_SIGN_SECRET: undefined });
      assert.strictEqual(called, 'daSourceGet');
    });

    it('leaves /.logout to the site when login is not configured', async () => {
      await get('https://main--site--org.preview.da.live/.logout', {});
      assert.strictEqual(called, 'daSourceGet');
    });
  });

  describe('resource extensions', () => {
    let getHandler;

    beforeEach(async () => {
      getHandler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': { daSourceGet: async () => new Response() },
        '../../src/routes/aem-proxy.js': {
          handleAEMProxyRequest: async () => new Response('proxied-resource', { status: 200 }),
        },
      })).default;
    });

    it('proxies to AEM for .css', async () => {
      const req = new Request('https://main--site--org.ue.da.live/style.css');
      const daCtx = getDaCtx(req);
      const env = {};

      const res = await getHandler({ req, env, daCtx });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'proxied-resource');
    });

    it('proxies to AEM for .js', async () => {
      const req = new Request('https://main--site--org.ue.da.live/script.js');
      const daCtx = getDaCtx(req);
      const env = {};

      const res = await getHandler({ req, env, daCtx });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'proxied-resource');
    });

    it('proxies to AEM for explicit .html', async () => {
      const req = new Request('https://main--site--org.preview.da.live/folder/content.html');
      const daCtx = getDaCtx(req);
      const env = {};

      const res = await getHandler({ req, env, daCtx });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'proxied-resource');
    });
  });

  describe('JSON sheets', () => {
    ['sheet=tags', 'offset=0', 'limit=255'].forEach((query) => {
      it(`proxies JSON with ${query} directly to AEM`, async () => {
        const req = new Request(`https://main--site--org.preview.da.live/taxonomy.json?${query}`);
        const response = new Response('AEM response');
        const handler = (await esmock('../../src/handlers/get.js', {
          '../../src/routes/da-admin.js': {
            daSourceGet: async () => assert.fail('Sheet requests must not read DA'),
          },
          '../../src/routes/aem-proxy.js': {
            handleAEMProxyRequest: async ({ req: proxiedReq }) => {
              assert.strictEqual(proxiedReq, req);
              return response;
            },
          },
        })).default;

        const res = await handler({ req, env: {}, daCtx: getDaCtx(req) });

        assert.strictEqual(res, response);
      });
    });

    it('preserves AEM 404 for uppercase JSON with combined sheet parameters', async () => {
      const req = new Request('https://main--site--org.preview.da.live/taxonomy.JSON?sheet=tags&offset=0&limit=255');
      const response = new Response(null, { status: 404 });
      const handler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': {
          daSourceGet: async () => assert.fail('Sheet requests must not read DA'),
        },
        '../../src/routes/aem-proxy.js': {
          handleAEMProxyRequest: async ({ req: proxiedReq }) => {
            assert.strictEqual(proxiedReq.url, req.url);
            return response;
          },
        },
      })).default;

      assert.strictEqual(await handler({ req, env: {}, daCtx: getDaCtx(req) }), response);
    });

    it('keeps JSON with an unrelated query DA-first', async () => {
      const req = new Request('https://main--site--org.preview.da.live/taxonomy.json?cache=123');
      const response = new Response('DA response');
      const handler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': { daSourceGet: async () => response },
        '../../src/routes/aem-proxy.js': {
          handleAEMProxyRequest: async () => new Response('AEM response'),
        },
      })).default;

      assert.strictEqual(await handler({ req, env: {}, daCtx: getDaCtx(req) }), response);
    });

    it('returns 503 without reading DA when a sheet request cannot reach AEM', async () => {
      const req = new Request('https://main--site--org.preview.da.live/taxonomy.json?sheet=tags');
      const handler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': {
          daSourceGet: async () => assert.fail('Parameterized JSON must not read DA'),
        },
        '../../src/routes/aem-proxy.js': {
          handleAEMProxyRequest: async () => {
            throw new UpstreamError(PREVIEW_HOST, new TypeError('fetch failed'));
          },
        },
      })).default;

      const res = await handler({ req, env: {}, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 503);
      assert.strictEqual(await res.text(), '');
    });

    it('starts the AEM read before the DA JSON read settles', async () => {
      const req = new Request('https://main--site--org.preview.da.live/config.json');
      let resolveSource;
      const source = new Promise((resolve) => {
        resolveSource = resolve;
      });
      let aemStarted = false;
      const handler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': { daSourceGet: async () => source },
        '../../src/routes/aem-proxy.js': {
          handleAEMProxyRequest: async () => {
            aemStarted = true;
            return new Response('{"code":true}');
          },
        },
      })).default;

      const pending = handler({ req, env: {}, daCtx: getDaCtx(req) });
      const startedBeforeSourceSettled = aemStarted;
      resolveSource(new Response(null, { status: 404 }));
      const res = await pending;

      assert.ok(startedBeforeSourceSettled);
      assert.strictEqual(await res.text(), '{"code":true}');
    });

    ['json', 'JSON'].forEach((ext) => {
      it(`falls back to AEM for code-stored .${ext} when DA returns 404`, async () => {
        const req = new Request(`https://main--site--org.preview.da.live/config.${ext}`);
        const daCtx = getDaCtx(req);
        const body = '{"code":true}';
        let sourceRead = false;
        const handler = (await esmock('../../src/handlers/get.js', {
          '../../src/routes/da-admin.js': {
            daSourceGet: async () => {
              sourceRead = true;
              return new Response(null, { status: 404 });
            },
          },
          '../../src/routes/aem-proxy.js': {
            handleAEMProxyRequest: async (args) => {
              assert.ok(sourceRead);
              assert.strictEqual(args.req, req);
              assert.strictEqual(args.daCtx, daCtx);
              return new Response(body, { headers: { 'Content-Type': 'application/json' } });
            },
          },
        })).default;

        const res = await handler({ req, env: {}, daCtx });

        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('Content-Type'), 'application/json');
        assert.strictEqual(await res.text(), body);
      });
    });

    [401, 403, 500, 503].forEach((status) => {
      it(`prefers AEM 200 for JSON when DA returns ${status}`, async () => {
        const req = new Request('https://main--site--org.preview.da.live/config.json');
        const response = new Response('{"code":true}', {
          headers: { 'Content-Type': 'application/json' },
        });
        const handler = (await esmock('../../src/handlers/get.js', {
          '../../src/routes/da-admin.js': {
            daSourceGet: async () => new Response(null, { status }),
          },
          '../../src/routes/aem-proxy.js': {
            handleAEMProxyRequest: async () => response,
          },
        })).default;

        const res = await handler({ req, env: {}, daCtx: getDaCtx(req) });

        assert.strictEqual(res, response);
      });
    });

    [500, 503].forEach((status) => {
      [404, 'failure'].forEach((result) => {
        it(`preserves DA ${status} for JSON when AEM returns ${result}`, async () => {
          const req = new Request('https://main--site--org.preview.da.live/config.json');
          const response = new Response('DA error', { status });
          const handler = (await esmock('../../src/handlers/get.js', {
            '../../src/routes/da-admin.js': { daSourceGet: async () => response },
            '../../src/routes/aem-proxy.js': {
              handleAEMProxyRequest: async () => {
                if (result === 'failure') {
                  throw new UpstreamError(PREVIEW_HOST, new TypeError('fetch failed'));
                }
                return new Response(null, { status: result });
              },
            },
          })).default;

          const res = await handler({ req, env: {}, daCtx: getDaCtx(req) });

          assert.strictEqual(res, response);
        });
      });
    });

    [404, 'failure'].forEach((result) => {
      it(`handles AEM ${result} after DA returns 404 for JSON`, async () => {
        const req = new Request('https://main--site--org.preview.da.live/config.json');
        const handler = (await esmock('../../src/handlers/get.js', {
          '../../src/routes/da-admin.js': {
            daSourceGet: async () => new Response(null, { status: 404 }),
          },
          '../../src/routes/aem-proxy.js': {
            handleAEMProxyRequest: async () => {
              if (result === 'failure') {
                throw new UpstreamError(PREVIEW_HOST, new TypeError('fetch failed'));
              }
              return new Response(null, { status: result });
            },
          },
        })).default;

        const res = await handler({ req, env: {}, daCtx: getDaCtx(req) });

        assert.strictEqual(res.status, 404);
        assert.strictEqual(await res.text(), '');
      });
    });

    ['json', 'JSON'].forEach((ext) => {
      it(`reads an unpreviewed .${ext} sheet from DA without changing the JSON`, async () => {
        const body = '{"total":1,"data":[{"title":"Unpreviewed"}]}';
        const req = new Request(`https://main--site--org.preview.da.live/folder/content.${ext}`, {
          headers: { Authorization: 'Bearer test-token' },
        });
        const daCtx = getDaCtx(req);
        const { daSourceGet } = await esmock('../../src/routes/da-admin.js', {
          '../../src/storage/site.js': {
            default: async () => ({ exists: true, onSourceBus: false }),
          },
        });
        const handler = (await esmock('../../src/handlers/get.js', {
          '../../src/routes/da-admin.js': { daSourceGet },
          '../../src/routes/aem-proxy.js': {
            handleAEMProxyRequest: async () => new Response('{"code":true}', {
              headers: { 'Content-Type': 'application/json' },
            }),
          },
        })).default;
        const env = {
          DA_ADMIN: 'https://admin.da.live',
          daadmin: {
            fetch: async (url, init) => {
              assert.strictEqual(url.toString(), 'https://admin.da.live/source/org/site/folder/content.json');
              assert.strictEqual(init.method, 'GET');
              assert.strictEqual(init.headers.get('Authorization'), 'Bearer test-token');
              return new Response(body, { headers: { 'Content-Type': 'application/json' } });
            },
          },
        };

        const res = await handler({ req, env, daCtx });

        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('Content-Type'), 'application/json');
        assert.strictEqual(await res.text(), body);
      });
    });
  });

  describe('assets', () => {
    describe('when daSourceGet returns 200', () => {
      let getHandler;

      beforeEach(async () => {
        getHandler = (await esmock('../../src/handlers/get.js', {
          '../../src/routes/da-admin.js': {
            daSourceGet: async () => new Response('<svg/>', {
              status: 200,
              headers: { 'Content-Type': 'image/svg+xml' },
            }),
          },
          '../../src/routes/aem-proxy.js': {
            handleAEMProxyRequest: async () => new Response('not used', { status: 404 }),
          },
        })).default;
      });

      it('sets Content-Disposition: attachment for SVG', async () => {
        const req = new Request('https://main--site--org.ue.da.live/folder/icon.svg');
        const daCtx = getDaCtx(req);
        const env = { daadmin: { fetch: () => {} } };

        const res = await getHandler({ req, env, daCtx });

        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('Content-Disposition'), 'attachment');
      });

      it('does not set Content-Disposition for non-SVG assets', async () => {
        const req = new Request('https://main--site--org.ue.da.live/image.png');
        const daCtx = getDaCtx(req);
        const env = { daadmin: { fetch: () => {} } };

        const res = await getHandler({ req, env, daCtx });

        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('Content-Disposition'), null);
      });
    });

    describe('when both daSourceGet and AEM proxy fail', () => {
      let getHandler;

      beforeEach(async () => {
        getHandler = (await esmock('../../src/handlers/get.js', {
          '../../src/routes/da-admin.js': {
            daSourceGet: async () => Promise.reject(new Error('fail')),
          },
          '../../src/routes/aem-proxy.js': {
            handleAEMProxyRequest: async () => Promise.reject(new Error('fail')),
          },
        })).default;
      });

      it('returns 404', async () => {
        const req = new Request('https://main--site--org.ue.da.live/image.png');
        const daCtx = getDaCtx(req);
        const env = {};

        const res = await getHandler({ req, env, daCtx });

        assert.strictEqual(res.status, 404);
      });
    });

    describe('when daSourceGet fails and AEM proxy succeeds', () => {
      let getHandler;

      beforeEach(async () => {
        getHandler = (await esmock('../../src/handlers/get.js', {
          '../../src/routes/da-admin.js': {
            daSourceGet: async () => new Response('', { status: 404 }),
          },
          '../../src/routes/aem-proxy.js': {
            handleAEMProxyRequest: async () => new Response('from-aem', { status: 200 }),
          },
        })).default;
      });

      it('returns AEM proxy response', async () => {
        const req = new Request('https://main--site--org.ue.da.live/asset.png');
        const daCtx = getDaCtx(req);
        const env = {};

        const res = await getHandler({ req, env, daCtx });

        assert.strictEqual(res.status, 200);
        assert.strictEqual(await res.text(), 'from-aem');
      });
    });
  });

  describe('preview / quick-edit', () => {
    let getHandler;

    beforeEach(async () => {
      // HTML always composes via daSourceGet now; the preview / quick-edit / UE
      // distinction is applied as a layer inside daSourceGet, not routed here.
      getHandler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': {
          daSourceGet: async () => new Response('composed-content', { status: 200 }),
        },
        '../../src/routes/aem-proxy.js': {
          handleAEMProxyRequest: async () => new Response('from-aem', { status: 200 }),
        },
      })).default;
    });

    it('composes via daSourceGet for preview host', async () => {
      const req = new Request('https://main--site--org.preview.da.live/folder/content');
      const daCtx = getDaCtx(req);
      const env = {};

      const res = await getHandler({ req, env, daCtx });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'composed-content');
    });

    it('composes via daSourceGet when quick-edit is requested', async () => {
      const req = new Request('https://main--site--org.ue.da.live/folder/content?quick-edit');
      const daCtx = getDaCtx(req);
      const env = {};

      const res = await getHandler({ req, env, daCtx });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'composed-content');
    });
  });

  describe('default content', () => {
    let getHandler;

    beforeEach(async () => {
      getHandler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': {
          daSourceGet: async () => new Response('page-content', { status: 200 }),
        },
        '../../src/routes/aem-proxy.js': { handleAEMProxyRequest: async () => new Response() },
      })).default;
    });

    it('returns daSourceGet for content path', async () => {
      const daCtx = getDaCtx(reqs.content);
      const env = {};

      const res = await getHandler({ req: reqs.content, env, daCtx });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'page-content');
    });
  });
});

describe('GET handler resource reads', () => {
  let getHandler;

  beforeEach(async () => {
    getHandler = (await esmock('../../src/handlers/get.js', {
      '../../src/routes/da-admin.js': { daSourceGet: async () => new Response() },
      '../../src/routes/aem-proxy.js': {
        handleAEMProxyRequest: async () => {
          throw new UpstreamError(PREVIEW_HOST, new TypeError('fetch failed'));
        },
      },
    })).default;
  });

  it('refuses a stylesheet the preview host could not answer with a bodyless 503', async () => {
    const req = new Request('https://main--site--org.ue.da.live/styles/styles.css');
    const daCtx = getDaCtx(req);

    const res = await getHandler({ req, env: {}, daCtx });

    assert.strictEqual(res.status, 503);
    assert.strictEqual(res.headers.get('Retry-After'), '5');
    assert.match(res.headers.get('x-error'), /preview host failed/);
    // an HTML shell would only corrupt a stylesheet the browser is parsing as CSS
    assert.strictEqual(await res.text(), '');
  });
});

describe('GET handler and the creator forward', () => {
  const SETTING = {
    CREATOR_LLM: 'http://localhost:4330',
    CREATOR_LLM_SECRET: 'made-up-forward-secret-000000000',
    CREATOR_SITES: '*',
  };
  let getHandler;
  let seen;

  beforeEach(async () => {
    seen = {
      store: 0, proxy: 0, cookie: 0, fetched: [],
    };
    globalThis.fetch = async (input, init) => {
      seen.fetched.push(new Request(input, init).url);
      return new Response('/* overlay */', { headers: { 'content-type': 'text/javascript' } });
    };
    getHandler = (await esmock('../../src/handlers/get.js', {
      '../../src/routes/da-admin.js': {
        daSourceGet: async () => {
          seen.store += 1;
          return new Response('from the store');
        },
      },
      '../../src/routes/aem-proxy.js': {
        handleAEMProxyRequest: async () => {
          seen.proxy += 1;
          return new Response('from the preview host');
        },
      },
      '../../src/routes/cookie.js': {
        getCookie: async () => {
          seen.cookie += 1;
          return new Response('cookie set');
        },
      },
    })).default;
  });

  afterEach(() => {
    delete globalThis.fetch;
  });

  const get = (url, env = SETTING) => {
    const req = new Request(url, { headers: { Authorization: 'Bearer t' } });
    return getHandler({ req, env, daCtx: getDaCtx(req) });
  };

  const untouched = () => {
    assert.strictEqual(seen.store, 0, 'the store is not asked');
    assert.strictEqual(seen.proxy, 0, 'the preview host is not asked');
    assert.strictEqual(seen.cookie, 0, 'the cookie route is not asked');
  };

  // what the handler did with these before the creator, read off the code before it
  const BEFORE = [
    ['/.creator/llm/overlay.js', 'from the preview host', { store: 0, proxy: 1 }],
    ['/.creator/other.js', 'from the preview host', { store: 0, proxy: 1 }],
    ['/.creator/llm/api/page', 'from the store', { store: 1, proxy: 0 }],
    ['/.creator/llm/image.png', 'from the store', { store: 1, proxy: 1 }],
    ['/.creator/llm/sheet.json', 'from the store', { store: 1, proxy: 1 }],
    ['/.creator/gimme_cookie', 'from the store', { store: 1, proxy: 0 }],
    ['/.%43reator/llm/x', 'from the store', { store: 1, proxy: 0 }],
    ['/%2f.creator/llm/x', 'from the store', { store: 1, proxy: 0 }],
    ['/%2F%2F.Creator/notes', 'from the store', { store: 1, proxy: 0 }],
    ['/.creator%2Fllm/x', 'from the store', { store: 1, proxy: 0 }],
    ['/x/.creator/y', 'from the store', { store: 1, proxy: 0 }],
    ['/.creatorx/y', 'from the store', { store: 1, proxy: 0 }],
    ['/.%2563reator/x', 'from the store', { store: 1, proxy: 0 }],
  ];

  [
    ['a hosted address', 'https://main--site--org.ue.da.live'],
    ['localhost', 'https://localhost:4712/org/site'],
  ].forEach(([where, base]) => {
    describe(`on ${where}`, () => {
      it('forwards GET /.creator/llm/overlay.js to the service and not to the preview host', async () => {
        const res = await get(`${base}/.creator/llm/overlay.js`);

        assert.strictEqual(res.status, 200);
        assert.strictEqual(await res.text(), '/* overlay */');
        assert.deepStrictEqual(seen.fetched, ['http://localhost:4330/overlay.js']);
        untouched();
      });

      it('answers GET /.creator/other.js with 404 and asks nothing', async () => {
        const res = await get(`${base}/.creator/other.js`);

        assert.strictEqual(res.status, 404);
        assert.deepStrictEqual(seen.fetched, []);
        untouched();
      });

      // the store decodes a path, lower-cases it and drops empty segments, so these would reach a
      // document under /.creator/
      [
        '/.CREATOR/llm/x',
        '/.Creator/notes',
        '/.CREATOR/llm/overlay.js',
        '//.creator/notes',
        '//.CREATOR/llm/x',
        '//.creator/llm/overlay.js',
        '/.%43reator/llm/x',
        '/%2f.creator/llm/x',
        '/%2F%2F.Creator/notes',
        '/.creator%2Fllm/x',
      ].forEach((path) => {
        it(`answers GET ${path} with the creator's 404 and asks nothing`, async () => {
          const res = await get(`${base}${path}`);

          assert.strictEqual(res.status, 404);
          assert.strictEqual(res.headers.get('content-type'), 'application/json');
          assert.ok((await res.json()).error);
          assert.deepStrictEqual(seen.fetched, []);
          untouched();
        });
      });

      ['/x/.creator/y', '/.creatorx/y', '/.%2563reator/x'].forEach((path) => {
        it(`leaves GET ${path} to the store with the setting`, async () => {
          const res = await get(`${base}${path}`);

          assert.strictEqual(res.status, 200);
          assert.strictEqual(await res.text(), 'from the store');
          assert.deepStrictEqual(seen.fetched, []);
          assert.deepStrictEqual(seen, {
            store: 1, proxy: 0, cookie: 0, fetched: [],
          });
        });
      });

      [
        ['without the setting', {}],
        ['when this site is not named', { ...SETTING, CREATOR_SITES: 'other/site' }],
      ].forEach(([when, env]) => {
        BEFORE.forEach(([path, body, asked]) => {
          const title = when === 'when this site is not named'
            && path === '/.creator/llm/overlay.js'
            ? `routes GET ${path} to the preview host like any other address ${when}`
            : `answers GET ${path} as before ${when}, and does not ask the service`;
          it(title, async () => {
            const res = await get(`${base}${path}`, env);

            assert.strictEqual(res.status, 200);
            assert.strictEqual(await res.text(), body);
            assert.deepStrictEqual(seen.fetched, []);
            const { store, proxy, cookie } = seen;
            assert.deepStrictEqual({ store, proxy, cookie }, { ...asked, cookie: 0 });
          });
        });
      });
    });
  });
});
