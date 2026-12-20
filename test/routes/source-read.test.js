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
import { fromHtml } from 'hast-util-from-html';
import { select, selectAll } from 'hast-util-select';
import { toString } from 'hast-util-to-string';
import { getDaCtx } from '../../src/utils/daCtx.js';
// a namespace import, so a body pinned to a constant this branch does not export yet fails
// its own assertion rather than taking the file down at load
import * as messages from '../../src/utils/constants.js';

const authedReq = (url) => new Request(url, { headers: { Authorization: 'Bearer t' } });

// what the one read of the pipeline scope answers
const SOURCE_BUS = {
  exists: true, onSourceBus: true, org: 'org', site: 'site',
};
const LEGACY_STORE = {
  exists: true, onSourceBus: false, org: 'org', site: 'site',
};
const NO_SITE = { exists: false, onSourceBus: false };

/**
 * Builds the route module with the network replaced. `bus` answers the source bus, `legacy`
 * answers da-admin, and every request to each is recorded so a test can assert where a read
 * went and what it carried.
 */
const build = async (overrides = {}) => {
  const {
    bus = () => new Response('<body>from the source bus</body>', { status: 200, headers: { etag: '"busetag"' } }),
    legacy = () => new Response('<body>from da-admin</body>', { status: 200 }),
  } = overrides;
  // `in overrides` rather than a destructured default on these, so an explicit undefined reads
  // as a ref with no head.html, a template the preview host does not have, or a failed lookup
  const headHtml = 'headHtml' in overrides ? overrides.headHtml : '<meta name="from-config" content="aem" />';
  const templateHtml = 'templateHtml' in overrides
    ? overrides.templateHtml
    : '<body>from the template</body>';
  const site = 'site' in overrides ? overrides.site : LEGACY_STORE;
  const {
    lookupError, templateError, configError, composeError, serializeError, config = null,
  } = overrides;
  const seen = {
    bus: [], legacy: [], head: [], aem: [], ue: 0, lookups: 0,
  };
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    seen.bus.push({ url: request.url, method: request.method, headers: request.headers });
    return bus(request);
  };
  const env = {
    DA_ADMIN: 'https://admin.da.live',
    AEM_API: 'https://api.aem.live',
    daadmin: {
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        seen.legacy.push({ url: request.url, method: request.method, headers: request.headers });
        return legacy(request);
      },
    },
  };
  const mod = await esmock('../../src/routes/da-admin.js', {
    '../../src/storage/site.js': {
      default: async () => {
        seen.lookups += 1;
        // the lookup reports a failure by throwing
        if (lookupError) throw lookupError;
        if (site === undefined) throw new TypeError('fetch failed');
        return {
          exists: site.exists,
          head: headHtml,
          onSourceBus: site.onSourceBus,
          org: site.org,
          site: site.site,
        };
      },
    },
    '../../src/utils/aemCtx.js': {
      getAemCtx: () => ({ previewUrl: 'https://main--site--org.aem.page' }),
      // the preview host serves templates. composeHtml reads metadata.json off the same host,
      // and it is stubbed below, so the suite never sees that one
      getAEMHtml: async (aemCtx, path) => {
        seen.aem.push(path);
        if (path === '/head.html') return '<meta name="from-preview" content="aem" />';
        if (templateError) throw templateError;
        return templateHtml;
      },
    },
    '../../src/render/compose.js': {
      // returns a hast root, so quick-edit can walk what was built
      composeHtml: async (daCtx, aemCtx, bodyHtml, head) => {
        seen.head.push(head);
        if (composeError) throw composeError;
        return { type: 'root', children: [], bodyHtml };
      },
      serializeHtml: (tree) => {
        if (serializeError) throw serializeError;
        return `<html>${tree.bodyHtml}</html>`;
      },
    },
    '../../src/ue/ue.js': {
      applyUEInstrumentation: async () => { seen.ue += 1; },
    },
    '../../src/storage/config.js': {
      // da-admin answers a site with no config with a 404, which getEditorConfig reports as null
      getEditorConfig: async () => {
        if (configError) throw configError;
        return config;
      },
    },
  });
  return { ...mod, env, seen };
};

/**
 * Builds the route with compose.js and metadata.js left real, so the /metadata.json read
 * composeHtml makes is the one under test. The site is legacy, so its document comes over the
 * service binding and `globalThis.fetch` sees nothing but the preview host.
 */
const buildComposing = async (overrides = {}) => {
  const {
    metadata = () => new Response('{"data":[]}', { status: 200 }),
    legacy = () => new Response('<main>from da-admin</main>', { status: 200 }),
    site = LEGACY_STORE,
  } = overrides;
  const seen = { metadata: [], legacy: [] };
  globalThis.fetch = async (input, init) => {
    seen.metadata.push({ url: String(input), init: init ?? {} });
    return metadata();
  };
  const env = {
    DA_ADMIN: 'https://admin.da.live',
    AEM_API: 'https://api.aem.live',
    daadmin: {
      fetch: async (input) => {
        seen.legacy.push(input instanceof Request ? input.url : input.toString());
        return legacy();
      },
    },
  };
  const mod = await esmock('../../src/routes/da-admin.js', {
    '../../src/storage/site.js': {
      default: async () => ({ head: '', ...site }),
    },
  });
  return { ...mod, env, seen };
};

/**
 * Builds the route with the site lookup, compose.js and metadata.js left real, so the folder the
 * read goes to is the one the lookup answers for the config service's `contentSource`.
 * `globalThis.fetch` answers the config service with that source and the preview host with an
 * empty metadata sheet; `document` comes over the service binding.
 */
const buildLookingUp = async (contentSource, document = '<main>from da-admin</main>') => {
  const seen = { fetched: [], legacy: [], warnings: [] };
  globalThis.fetch = async (input) => {
    const url = String(input.url ?? input);
    seen.fetched.push(url);
    if (url.startsWith('https://config.example/')) {
      return new Response(JSON.stringify({ contentSource, head: { html: '' } }), { status: 200 });
    }
    return new Response('{"data":[]}', { status: 200 });
  };
  const env = {
    DA_ADMIN: 'https://admin.da.live',
    AEM_API: 'https://api.aem.live',
    HLX_CONFIG_SERVICE: 'https://config.example',
    HLX_CONFIG_SERVICE_TOKEN: 'token',
    daadmin: {
      fetch: async (input) => {
        seen.legacy.push(input instanceof Request ? input.url : input.toString());
        return new Response(document, { status: 200 });
      },
    },
  };
  const mod = await esmock('../../src/routes/da-admin.js', {});
  const read = async (url) => {
    const req = authedReq(url);
    const { warn } = console;
    console.warn = (m) => seen.warnings.push(m);
    try {
      return await mod.daSourceGet({ req, env, daCtx: getDaCtx(req) });
    } finally {
      console.warn = warn;
    }
  };
  return { read, seen };
};

describe('when the lookup cannot say which store holds the site', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  const dead = () => new TypeError('fetch failed');

  // picking a store without an answer is a coin flip, and reading the wrong one hands the author
  // the wrong document at 200
  it('refuses an html read with 503 and touches neither store', async () => {
    const { daSourceGet, env, seen } = await build({ lookupError: dead() });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.strictEqual(seen.bus.length + seen.legacy.length, 0);
  });

  it('asks the caller to retry', async () => {
    const { daSourceGet, env } = await build({ lookupError: dead() });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.ok(Number(res.headers.get('Retry-After')) > 0);
  });

  // the preview iframe renders this body, and no store was asked: the one read that names the
  // store is what failed
  it('says the site could not be looked up, not that a store did not answer', async () => {
    const { daSourceGet, env } = await build({ lookupError: dead() });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    const body = await res.text();
    assert.notStrictEqual(body, messages.SOURCE_FAILED_HTML_MESSAGE);
    assert.strictEqual(body, messages.SITE_LOOKUP_FAILED_HTML_MESSAGE);
  });

  it('refuses a non-html read too', async () => {
    const { daSourceGet, env, seen } = await build({ lookupError: dead() });
    const req = authedReq('https://main--site--org.ue.da.live/folder/photo.png');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.strictEqual(seen.bus.length + seen.legacy.length, 0);
  });

  it('refuses a HEAD with 503 and no body', async () => {
    const { daSourceHead, env, seen } = await build({ lookupError: dead() });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceHead({ env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.strictEqual(await res.text(), '');
    assert.strictEqual(seen.bus.length + seen.legacy.length, 0);
  });

  // every 503 shares a status and an unparsed body, so x-error is what names the upstream
  it('names the lookup in x-error', async () => {
    const { daSourceGet, env } = await build({ lookupError: dead() });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.match(res.headers.get('x-error'), /site lookup failed/);
  });

  it('names the lookup on a HEAD too', async () => {
    const { daSourceHead, env } = await build({ lookupError: dead() });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceHead({ env, daCtx: getDaCtx(req) });

    assert.match(res.headers.get('x-error'), /site lookup failed/);
  });

  // the header is the only thing on the wire that separates a timeout from a dropped connection
  it('names the cause, not a category', async () => {
    const { daSourceGet, env } = await build({
      lookupError: new DOMException('timed out', 'TimeoutError'),
    });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.headers.get('x-error'), 'site lookup failed: TimeoutError: timed out');
  });

  // rendering a thrown non-Error as "undefined: undefined" would leave the 503 saying nothing
  it('survives a thrown non-Error', async () => {
    const { daSourceGet, env } = await build({ lookupError: 'boom' });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.strictEqual(res.headers.get('x-error'), 'site lookup failed: Error: boom');
  });

  it('tells a probe failure apart from a store failure', async () => {
    const { daSourceGet, env } = await build({
      site: SOURCE_BUS,
      bus: () => { throw new TypeError('fetch failed'); },
    });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.headers.get('x-error'), 'content store failed: TypeError: fetch failed');
  });
});

// the config service answers whether the site exists and what its head.html is, so an outage
// leaves both unknown
describe('when the config service cannot say whether the site exists', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it('refuses an html read with 503 and touches neither store', async () => {
    const { daSourceGet, env, seen } = await build({ site: undefined });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.strictEqual(seen.bus.length + seen.legacy.length, 0);
  });

  it('asks the caller to retry', async () => {
    const { daSourceGet, env } = await build({ site: undefined });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.ok(Number(res.headers.get('Retry-After')) > 0);
  });

  // a 404 would say the site is gone, which is #258 again, this time on the lookup
  it('does not answer 404', async () => {
    const { daSourceGet, env } = await build({ site: undefined });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.notStrictEqual(res.status, 404);
  });

  // says what happened, since the preview iframe renders the refusal
  it('says the site could not be looked up, not that a store did not answer', async () => {
    const { daSourceGet, env } = await build({ site: undefined });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    const body = await res.text();
    assert.notStrictEqual(body, messages.SOURCE_FAILED_HTML_MESSAGE);
    assert.strictEqual(body, messages.SITE_LOOKUP_FAILED_HTML_MESSAGE);
  });

  it('refuses a HEAD with 503 and no body', async () => {
    const { daSourceHead, env, seen } = await build({ site: undefined });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceHead({ env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.strictEqual(await res.text(), '');
    assert.strictEqual(seen.bus.length + seen.legacy.length, 0);
  });

  it('names the failed lookup in x-error', async () => {
    const { daSourceGet, env } = await build({ site: undefined });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.match(res.headers.get('x-error'), /site lookup failed/);
  });

  it('names the lookup cause, not a category', async () => {
    const { daSourceGet, env } = await build({
      site: undefined,
      lookupError: new DOMException('timed out', 'TimeoutError'),
    });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.headers.get('x-error'), 'site lookup failed: TimeoutError: timed out');
  });

  it('survives a thrown non-Error', async () => {
    const { daSourceGet, env } = await build({ site: undefined, lookupError: 'boom' });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.strictEqual(res.headers.get('x-error'), 'site lookup failed: Error: boom');
  });
});

describe('reading from the store that holds the site', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  describe('an html read on a source-bus site', () => {
    it('reads from the source bus', async () => {
      const { daSourceGet, env, seen } = await build({ site: SOURCE_BUS });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.legacy.length, 0);
      assert.strictEqual(seen.bus.length, 1);
      assert.strictEqual(seen.bus[0].url, 'https://api.aem.live/org/sites/site/source/folder/content.html');
    });

    it('composes the source-bus document, not da-admin\'s copy of it', async () => {
      const { daSourceGet, env } = await build({ site: SOURCE_BUS });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(await res.text(), '<html><body>from the source bus</body></html>');
    });

    it('forwards the author token to the source bus', async () => {
      const { daSourceGet, env, seen } = await build({ site: SOURCE_BUS });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.bus[0].headers.get('Authorization'), 'Bearer t');
    });
  });

  describe('an html read on a legacy site', () => {
    it('reads from da-admin over the service binding', async () => {
      const { daSourceGet, env, seen } = await build();
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.bus.length, 0);
      assert.strictEqual(seen.legacy.length, 1);
      assert.strictEqual(seen.legacy[0].url, 'https://admin.da.live/source/org/site/folder/content.html');
    });

    it('reads shared content from its DA folder and code from the host site', async () => {
      const { daSourceGet, env, seen } = await buildComposing({
        site: {
          exists: true,
          onSourceBus: false,
          org: 'acme',
          site: 'first',
          head: '<script src="https://main--first-creator--acme.aem.page/scripts/scripts.js"></script>',
        },
      });
      const req = authedReq('https://main--first-creator--acme.preview.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });
      const html = await res.text();

      assert.deepStrictEqual(seen.legacy, [
        'https://admin.da.live/source/acme/first/folder/content.html',
      ]);
      assert.strictEqual(
        seen.metadata[0].url,
        'https://main--first-creator--acme.aem.page/metadata.json',
      );
      assert.match(html, /https:\/\/main--first-creator--acme\.aem\.page\/scripts\/scripts\.js/);
      assert.ok(!html.includes('main--first--acme.aem.page'));
    });

    it('reads its page site\'s folder on a -creator site whose config names it', async () => {
      const { read, seen } = await buildLookingUp({
        type: 'markup', url: 'https://content.da.live/acme/first/',
      });

      const res = await read('https://main--first-creator--acme.preview.da.live/folder/content');

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(seen.legacy, [
        'https://admin.da.live/source/acme/first/folder/content.html',
      ]);
      assert.deepStrictEqual(seen.warnings, []);
    });

    it('reads its own folder when the config names another site of its org', async () => {
      const { read, seen } = await buildLookingUp(
        { type: 'markup', url: 'https://content.da.live/acme/first/' },
        '<main><img src="https://content.da.live/acme/second/media/x.jpg">'
          + '<img src="https://content.da.live/acme/first/media/y.jpg"></main>',
      );

      const res = await read('https://main--second--acme.preview.da.live/folder/content');
      const images = (await res.text()).match(/<img[^>]+>/g);

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(seen.legacy, [
        'https://admin.da.live/source/acme/second/folder/content.html',
      ]);
      assert.deepStrictEqual(images, [
        '<img src="/media/x.jpg" data-da-img-host="content.da.live">',
        '<img src="https://content.da.live/acme/first/media/y.jpg">',
      ]);
      assert.strictEqual(seen.warnings.length, 1);
    });

    it('reads its own folder when the config names a folder of another org', async () => {
      const { read, seen } = await buildLookingUp({
        type: 'markup', url: 'https://content.da.live/other/first/',
      });

      const res = await read('https://main--first-creator--acme.preview.da.live/folder/content');

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(seen.legacy, [
        'https://admin.da.live/source/acme/first-creator/folder/content.html',
      ]);
      assert.ok(![...seen.legacy, ...seen.fetched].some((url) => url.includes('/source/other/')));
      assert.strictEqual(seen.warnings.length, 1);
    });

    it('makes shared-folder pictures relative on either site host', async () => {
      const { daSourceGet, env } = await buildComposing({
        legacy: () => new Response(
          '<main><img src="https://content.da.live/acme/first/media/x.jpg"></main>',
          { status: 200 },
        ),
        site: {
          exists: true,
          onSourceBus: false,
          org: 'acme',
          site: 'first',
        },
      });
      const firstReq = authedReq('https://main--first--acme.preview.da.live/folder/content');
      const secondReq = authedReq('https://main--first-creator--acme.preview.da.live/folder/content');

      const firstHtml = await (await daSourceGet({
        req: firstReq,
        env,
        daCtx: getDaCtx(firstReq),
      })).text();
      const secondHtml = await (await daSourceGet({
        req: secondReq,
        env,
        daCtx: getDaCtx(secondReq),
      })).text();
      const firstImage = firstHtml.match(/<img[^>]+>/)?.[0];
      const secondImage = secondHtml.match(/<img[^>]+>/)?.[0];

      assert.strictEqual(
        firstImage,
        '<img src="/media/x.jpg" data-da-img-host="content.da.live">',
      );
      assert.strictEqual(secondImage, firstImage);
    });
  });

  describe('the store lookup on a read', () => {
    it('happens once, and only the store it named is asked', async () => {
      const { daSourceGet, env, seen } = await build({ site: SOURCE_BUS });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.lookups, 1);
      assert.strictEqual(seen.legacy.length, 0);
    });
  });

  describe('when the store cannot be reached at all', () => {
    it('answers 503 rather than throwing on an html read', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('fetch failed'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 503);
    });

    it('answers 503 rather than throwing on a non-html read', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('fetch failed'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/photo.png');

      assert.strictEqual((await daSourceGet({ req, env, daCtx: getDaCtx(req) })).status, 503);
    });

    it('answers 503 rather than throwing on a HEAD', async () => {
      const { daSourceHead, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('fetch failed'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      assert.strictEqual((await daSourceHead({ env, daCtx: getDaCtx(req) })).status, 503);
    });

    it('answers 503 rather than throwing when da-admin is unreachable', async () => {
      const { daSourceGet, env } = await build({
        legacy: () => { throw new TypeError('fetch failed'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      assert.strictEqual((await daSourceGet({ req, env, daCtx: getDaCtx(req) })).status, 503);
    });

    it('asks the caller to retry', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('fetch failed'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.ok(Number(res.headers.get('Retry-After')) > 0);
    });

    // the read refusals are rendered, by the preview iframe and by quick-edit, so they carry a
    // body that says what happened rather than an empty page
    it('says what happened, on both GET paths', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('fetch failed'); },
      });
      const html = authedReq('https://main--site--org.ue.da.live/folder/content');
      const asset = authedReq('https://main--site--org.ue.da.live/folder/photo.png');

      const htmlRes = await daSourceGet({ req: html, env, daCtx: getDaCtx(html) });
      const assetRes = await daSourceGet({ req: asset, env, daCtx: getDaCtx(asset) });

      assert.strictEqual(await htmlRes.text(), messages.SOURCE_FAILED_HTML_MESSAGE);
      assert.strictEqual(await assetRes.text(), messages.SOURCE_FAILED_HTML_MESSAGE);
    });

    it('answers 503 with no body on a HEAD', async () => {
      const { daSourceHead, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('fetch failed'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceHead({ env, daCtx: getDaCtx(req) });

      assert.strictEqual(await res.text(), '');
      assert.ok(Number(res.headers.get('Retry-After')) > 0);
    });

    // a rate limit, a DNS failure and a timeout all arrive here as the same 503, and the worker
    // log is not where the caller is looking
    it('names the cause in x-error on an html read', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('Network connection lost'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.headers.get('x-error'), 'content store failed: TypeError: Network connection lost');
    });

    it('names the cause on a non-html read', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('Network connection lost'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/photo.png');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.headers.get('x-error'), 'content store failed: TypeError: Network connection lost');
    });

    it('names the cause on a HEAD', async () => {
      const { daSourceHead, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new DOMException('The operation timed out', 'TimeoutError'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceHead({ env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.headers.get('x-error'), 'content store failed: TimeoutError: The operation timed out');
    });

    it('names the cause when da-admin is unreachable', async () => {
      const { daSourceGet, env } = await build({
        legacy: () => { throw new TypeError('Network connection lost'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.headers.get('x-error'), 'content store failed: TypeError: Network connection lost');
    });

    // a header value cannot span lines, so a message carrying a stack would throw where the 503
    // is built and turn the 503 into a 500
    it('collapses a multi-line cause onto one line', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('lost\n    at fetch'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.headers.get('x-error'), 'content store failed: TypeError: lost at fetch');
    });
  });

  // the store answered, so the read is past the fetch; the body arrives after it, and a body
  // that never finishes arriving is the same failed read
  describe('when the store drops the connection mid-body', () => {
    const truncated = () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('<main>'));
          controller.error(new TypeError('Network connection lost'));
        },
      }),
      { status: 200 },
    );

    it('answers 503 rather than throwing', async () => {
      const { daSourceGet, env } = await build({ legacy: truncated });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 503);
    });

    it('names the store in x-error', async () => {
      const { daSourceGet, env } = await build({ legacy: truncated });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.match(res.headers.get('x-error'), /^content store failed/);
    });
  });

  describe('what a store status means', () => {
    // turning any of these into the blank starter template at HTTP 200 hands the author an
    // empty document to save over a page that exists
    [401, 403, 429, 500, 502].forEach((status) => {
      it(`keeps the store's ${status} as the status`, async () => {
        const { daSourceGet, env } = await build({
          site: SOURCE_BUS,
          bus: () => new Response('upstream said no', { status }),
        });
        const req = authedReq('https://main--site--org.ue.da.live/folder/content');

        const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

        assert.strictEqual(res.status, status);
      });
    });

    // the body is the store's own except on a refusal, where it is replaced below
    [429, 500, 502].forEach((status) => {
      it(`passes the store's body through on a ${status}`, async () => {
        const { daSourceGet, env } = await build({
          site: SOURCE_BUS,
          bus: () => new Response('upstream said no', { status }),
        });
        const req = authedReq('https://main--site--org.ue.da.live/folder/content');

        const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

        assert.strictEqual(await res.text(), 'upstream said no');
      });
    });

    // the lookup does not send the author token, so the store is the only place a 401 can come
    // from. the authorbus extension matches this sentinel and recovers by refetching
    // /gimme_cookie and refreshing
    [401, 403].forEach((status) => {
      it(`serves the da:401 shell when the store answers ${status} on an html read`, async () => {
        const { daSourceGet, env } = await build({
          site: SOURCE_BUS,
          bus: () => new Response('', { status }),
        });
        const req = authedReq('https://main--site--org.ue.da.live/folder/content');

        const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

        assert.strictEqual(res.status, status);
        assert.match(await res.text(), /content="da:401"/);
      });
    });

    it('does not ask the caller to retry a 401, since retrying cannot help', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => new Response('', { status: 401 }),
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.headers.get('Retry-After'), null);
    });

    it('passes a store 401 through bare on a non-html read, which renders nothing', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => new Response('', { status: 401 }),
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/photo.png');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 401);
      assert.strictEqual(await res.text(), '');
    });

    it('answers a store 401 on a HEAD with no body', async () => {
      const { daSourceHead, env } = await build({
        site: SOURCE_BUS,
        bus: () => new Response('', { status: 401 }),
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceHead({ env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 401);
      assert.strictEqual(await res.text(), '');
    });

    // hands the author the starter template over whatever da-admin still has, with no second
    // store to retry against
    it('composes the starter template on a 404 without asking the other store', async () => {
      const { daSourceGet, env, seen } = await build({
        site: SOURCE_BUS,
        bus: () => new Response('', { status: 404 }),
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 200);
      assert.ok(!(await res.text()).includes('from the source bus'));
      assert.strictEqual(seen.legacy.length, 0);
    });
  });

  describe('UE instrumentation', () => {
    it('is applied on a UE host', async () => {
      const { daSourceGet, env, seen } = await build({ site: SOURCE_BUS });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.ue, 1);
    });

    it('is not applied on a preview host', async () => {
      const { daSourceGet, env, seen } = await build({ site: SOURCE_BUS });
      const req = authedReq('https://main--site--org.preview.da.live/folder/content');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.ue, 0);
    });

    // the connection uri names the page and nothing else; the store a read came from is not
    // carried on it, so a save resolves the store for itself
    it('leaves no marker on the connection uri', async () => {
      const seenReq = [];
      globalThis.fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        seenReq.push(request.url);
        if (request.url.startsWith('https://api.aem.live/')) {
          return new Response('<body><main><div><p>x</p></div></main></body>', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      };
      const env = {
        DA_ADMIN: 'https://admin.da.live',
        AEM_API: 'https://api.aem.live',
        UE_HOST: 'ue.da.live',
        daadmin: { fetch: async () => new Response('<body></body>', { status: 200 }) },
      };
      const { daSourceGet } = await esmock('../../src/routes/da-admin.js', {
        '../../src/storage/site.js': {
          default: async () => ({ exists: true, head: '<meta name="from" content="aem" />', onSourceBus: true }),
        },
        '../../src/utils/aemCtx.js': {
          getAemCtx: () => ({ ueHostname: 'ue.da.live', previewUrl: 'https://p.example' }),
        },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const html = await (await daSourceGet({ req, env, daCtx: getDaCtx(req) })).text();

      assert.match(html, /urn:adobe:aue:system:ab" content="da:[^"?]*"/);
      assert.ok(!html.includes('ab-src'), 'no marker on the connection uri');
      assert.ok(!html.includes('content-store'), 'no marker on the connection uri');
    });
  });

  describe('a non-html read', () => {
    it('goes to the source bus fully normalized', async () => {
      const { daSourceGet, env, seen } = await build({ site: SOURCE_BUS });
      const req = authedReq('https://main--site--org.ue.da.live/Media/Holiday.PNG');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.bus[0].url, 'https://api.aem.live/org/sites/site/source/media/holiday.png');
    });

    it('goes to da-admin fully lowercased on a legacy site', async () => {
      const { daSourceGet, env, seen } = await build();
      const req = authedReq('https://main--site--org.ue.da.live/Media/Holiday.PNG');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.legacy[0].url, 'https://admin.da.live/source/org/site/media/holiday.png');
    });
  });

  describe('a HEAD', () => {
    it('goes to the source bus on a source-bus site', async () => {
      const { daSourceHead, env, seen } = await build({ site: SOURCE_BUS });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceHead({ env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.bus.length, 1);
      assert.strictEqual(seen.bus[0].method, 'HEAD');
      assert.strictEqual(seen.bus[0].url, 'https://api.aem.live/org/sites/site/source/folder/content.html');
    });

    it('goes to da-admin on a legacy site', async () => {
      const { daSourceHead, env, seen } = await build();
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceHead({ env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.legacy.length, 1);
      assert.strictEqual(seen.legacy[0].method, 'HEAD');
    });

    it('passes a 404 from the store through, since HEAD composes nothing', async () => {
      const { daSourceHead, env } = await build({
        site: SOURCE_BUS,
        bus: () => new Response('', { status: 404 }),
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceHead({ env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 404);
    });
  });

  describe('a media read, which the handlers race against the AEM proxy', () => {
    // the store answer is preferred at 200 and the published copy otherwise, so an image that is
    // published still resolves during a store outage. But when neither answers, a 404 says "this
    // image does not exist" where the truth is "we could not find out", so the store's own 503
    // wins over a non-200 from the proxy.
    const raced = async (handler, storeStatus, aemStatus) => {
      const mod = await esmock(`../../src/handlers/${handler}.js`, {
        '../../src/routes/da-admin.js': {
          daSourceGet: async () => new Response('', { status: storeStatus }),
          daSourceHead: async () => new Response(null, { status: storeStatus }),
        },
        '../../src/routes/aem-proxy.js': {
          handleAEMProxyRequest: async () => new Response(aemStatus === 200 ? 'the published bytes' : '', { status: aemStatus }),
        },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/photo.png');
      return (await mod.default({ req, env: {}, daCtx: getDaCtx(req) })).status;
    };

    ['get', 'head'].forEach((handler) => {
      it(`prefers the published copy over an unreachable store on a ${handler.toUpperCase()}`, async () => {
        assert.strictEqual(await raced(handler, 503, 200), 200);
      });

      it(`answers 503 rather than 404 when neither answers on a ${handler.toUpperCase()}`, async () => {
        assert.strictEqual(await raced(handler, 503, 404), 503);
      });

      it(`still answers 404 when the image is simply absent on a ${handler.toUpperCase()}`, async () => {
        assert.strictEqual(await raced(handler, 404, 404), 404);
      });

      it(`still prefers the store at 200 on a ${handler.toUpperCase()}`, async () => {
        assert.strictEqual(await raced(handler, 200, 404), 200);
      });

      // the reason an undetermined store answers 503 rather than throwing: allSettled turns a
      // rejection into "no answer" and the proxy's 404 would win, claiming the image is absent
      it(`answers 503 when the store is undetermined on a ${handler.toUpperCase()}`, async () => {
        const mod = await esmock(`../../src/handlers/${handler}.js`, {
          '../../src/routes/da-admin.js': {
            daSourceGet: async () => { throw new TypeError('fetch failed'); },
            daSourceHead: async () => { throw new TypeError('fetch failed'); },
          },
          '../../src/routes/aem-proxy.js': {
            handleAEMProxyRequest: async () => new Response('', { status: 404 }),
          },
        });
        const req = authedReq('https://main--site--org.ue.da.live/folder/photo.png');

        const thrown = (await mod.default({ req, env: {}, daCtx: getDaCtx(req) })).status;

        assert.strictEqual(thrown, 404, 'a rejection is swallowed and the proxy answers');
        assert.strictEqual(await raced(handler, 503, 404), 503, 'a 503 response is not');
      });
    });

    // getHandler races an image read against *.aem.page and takes the proxy answer whenever the
    // store read is not a 200. So an unreachable store degrades an image to the published copy
    // rather than breaking the page, and an image cannot be laundered into a write: a POST to a
    // non-html path is refused with 415 before anything is resolved.
    it('falls through to the AEM proxy for an image when the store did not answer', async () => {
      const seen = [];
      globalThis.fetch = async (input) => {
        seen.push(input.toString());
        return new Response('the published bytes', { status: 200 });
      };
      const getHandler = (await esmock('../../src/handlers/get.js', {
        '../../src/routes/da-admin.js': {
          daSourceGet: async () => new Response('', { status: 503 }),
        },
        '../../src/routes/aem-proxy.js': {
          handleAEMProxyRequest: async () => new Response('the published bytes', { status: 200 }),
        },
      })).default;
      const req = authedReq('https://main--site--org.ue.da.live/folder/photo.png');

      const res = await getHandler({ req, env: {}, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'the published bytes');
    });

    // mp4 is not in the raced extensions, so it has no published copy to fall back to and the
    // refusal reaches the caller as itself
    it('refuses a video read when the store could not be reached', async () => {
      const { daSourceGet, env } = await build({
        site: SOURCE_BUS,
        bus: () => { throw new TypeError('fetch failed'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/clip.mp4');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 503);
    });

    it('reads a video from the source bus on a source-bus site', async () => {
      const { daSourceGet, env, seen } = await build({ site: SOURCE_BUS });
      const req = authedReq('https://main--site--org.ue.da.live/folder/clip.mp4');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.bus[0].url, 'https://api.aem.live/org/sites/site/source/folder/clip.mp4');
    });
  });

  describe('the order of the things that can fail', () => {
    // answers the settled 404 ahead of the retryable 503
    it('reports no such site even when the store did not answer', async () => {
      const { daSourceGet, env } = await build({
        site: NO_SITE,
        bus: () => { throw new TypeError('fetch failed'); },
        legacy: () => { throw new TypeError('fetch failed'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 404);
    });

    it('reports an unreachable store on a site with no head.html', async () => {
      const { daSourceGet, env } = await build({
        headHtml: undefined,
        legacy: () => { throw new TypeError('fetch failed'); },
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 503);
    });
  });

  describe('where the page head comes from', () => {
    [
      ['a UE host', 'https://main--site--org.ue.da.live/folder/content'],
      ['a stage UE host', 'https://main--site--org.stage-ue.da.live/folder/content'],
      ['a preview host', 'https://main--site--org.preview.da.live/folder/content'],
      ['localhost', 'http://localhost:8787/folder/content'],
    ].forEach(([hostType, url]) => {
      it(`is the config service on ${hostType}`, async () => {
        const { daSourceGet, env, seen } = await build();
        const req = authedReq(url);

        await daSourceGet({ req, env, daCtx: getDaCtx(req) });

        assert.strictEqual(seen.head[0], '<meta name="from-config" content="aem" />');
        assert.ok(!seen.aem.includes('/head.html'));
      });
    });

    // the pipeline scope answers existence and the store together
    it('reads the config service once for a page', async () => {
      const { daSourceGet, env, seen } = await build();
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.lookups, 1);
    });

    // nothing composes an image, and neither head is read for a non-html read
    it('is not read for an asset', async () => {
      const { daSourceGet, env, seen } = await build();
      const req = authedReq('https://main--site--org.ue.da.live/folder/photo.png');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.lookups, 1);
      assert.deepStrictEqual(seen.head, []);
      assert.ok(!seen.aem.includes('/head.html'));
    });

    it('is not read on a HEAD', async () => {
      const { daSourceHead, env, seen } = await build();
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceHead({ env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.lookups, 1);
      assert.deepStrictEqual(seen.head, []);
      assert.ok(!seen.aem.includes('/head.html'));
    });
  });

  // #258: head.html does not say whether a site exists, so a missing head.html is not a 404
  describe('when the site serves no head.html', () => {
    it('reads the document anyway', async () => {
      const { daSourceGet, env, seen } = await build({ headHtml: undefined });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(seen.legacy.length, 1);
      assert.strictEqual(await res.text(), '<html><body>from da-admin</body></html>');
    });

    // serves the page without the project's css and js rather than not at all
    it('composes with no project head entries', async () => {
      const { daSourceGet, env, seen } = await build({ headHtml: undefined });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(seen.head.length, 1);
      assert.strictEqual(seen.head[0] ?? '', '');
    });

    it('composes the starter template when the document is missing too', async () => {
      const { daSourceGet, env } = await build({
        headHtml: undefined,
        legacy: () => new Response('', { status: 404 }),
      });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 200);
      assert.match(await res.text(), /<main>/);
    });

    it('instruments UE without a head', async () => {
      const { daSourceGet, env, seen } = await build({ headHtml: undefined });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(seen.ue, 1);
    });

    it('serves quick-edit with the initializer even without head.html', async () => {
      const { daSourceGet, env } = await buildComposing();
      const req = authedReq('https://main--site--org.ue.da.live/folder/content?quick-edit');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 200);
      assert.match(await res.text(), /quick-edit-init\.js/);
    });

    it('is not answered 404 by a missing head.html alone', async () => {
      const { daSourceGet, env } = await build({ headHtml: undefined });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.notStrictEqual(res.status, 404);
    });
  });

  describe('when there is no such site', () => {
    it('refuses an html read with 404 and touches neither store', async () => {
      const { daSourceGet, env, seen } = await build({ site: NO_SITE });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 404);
      assert.match(await res.text(), /Site not found/);
      assert.strictEqual(seen.bus.length + seen.legacy.length, 0);
    });

    // nothing renders an image, so a body would only corrupt it
    it('refuses a non-html read with 404 and no body', async () => {
      const { daSourceGet, env, seen } = await build({ site: NO_SITE });
      const req = authedReq('https://main--site--org.ue.da.live/folder/photo.png');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 404);
      assert.strictEqual(await res.text(), '');
      assert.strictEqual(seen.bus.length + seen.legacy.length, 0);
    });

    it('refuses a HEAD with 404 and no body', async () => {
      const { daSourceHead, env, seen } = await build({ site: NO_SITE });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content');

      const res = await daSourceHead({ env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 404);
      assert.strictEqual(await res.text(), '');
      assert.strictEqual(seen.bus.length + seen.legacy.length, 0);
    });

    // needs a shell with the import map, since the editor loads into this page
    it('gives quick-edit its shell', async () => {
      const { daSourceGet, env } = await build({ site: NO_SITE });
      const req = authedReq('https://main--site--org.ue.da.live/folder/content?quick-edit');

      const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

      assert.strictEqual(res.status, 404);
      assert.match(await res.text(), /importmap/);
    });
  });
});

describe('when the editor config cannot be reached', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  const missing = () => ({
    legacy: () => new Response('', { status: 404 }),
    configError: new TypeError('fetch failed'),
  });

  // the config names the template built over a document that is not there, so a store that did
  // not answer would hand the author the wrong blank page to save over
  it('refuses with 503 rather than composing the starter template', async () => {
    const { daSourceGet, env } = await build(missing());
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
  });

  // the config is read off da-admin while the document can be on the source bus, so naming the
  // store would name a system that answered
  it('says the editor config failed, not the store', async () => {
    const { daSourceGet, env } = await build(missing());
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(await res.text(), '<html><body><h1>503: Editor config failed</h1><p>The editor configuration for this site could not be read. Please retry, or contact your project admin if it persists.</p></body></html>');
  });

  it('names the editor config in x-error', async () => {
    const { daSourceGet, env } = await build(missing());
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.headers.get('x-error'), 'editor config failed: TypeError: fetch failed');
  });

  it('asks the caller to retry', async () => {
    const { daSourceGet, env } = await build(missing());
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.ok(Number(res.headers.get('Retry-After')) > 0);
  });

  // da-admin answers a site with no config with a 404, not a throw, and that is the ordinary case
  it('composes the starter template when there is no config at all', async () => {
    const { daSourceGet, env } = await build({ legacy: () => new Response('', { status: 404 }) });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 200);
    assert.match(await res.text(), /<main>/);
  });
});

// site.js is not stubbed here: a stub hides a config service that answers, but with something
// other than a config
describe('when the config service refuses the lookup', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  const readWithConfigStatus = async (status) => {
    globalThis.fetch = async () => new Response('the config service said no', { status });
    const env = {
      DA_ADMIN: 'https://admin.da.live',
      AEM_API: 'https://api.aem.live',
      HLX_CONFIG_SERVICE: 'https://config.aem.page',
      HLX_CONFIG_SERVICE_TOKEN: 'shared-token',
      daadmin: { fetch: async () => new Response('<body>from da-admin</body>', { status: 200 }) },
    };
    const { daSourceGet } = await esmock('../../src/routes/da-admin.js', {});
    // a preview host rather than a UE host, so nothing is instrumented onto the composed page
    const req = authedReq('https://main--site--org.preview.da.live/folder/content');
    return daSourceGet({ req, env, daCtx: getDaCtx(req) });
  };

  // reading a refusal as a missing site would 404 a page that exists, which is #258 again
  it('refuses a 500 with 503 rather than calling the site missing', async () => {
    const res = await readWithConfigStatus(500);

    assert.strictEqual(res.status, 503);
  });

  it('names the site lookup in x-error', async () => {
    const res = await readWithConfigStatus(500);

    assert.match(res.headers.get('x-error'), /site lookup failed/);
  });

  // the shared secret is the worker's own, so a 401 is a deploy without it rather than an answer
  it('refuses a 401 with 503', async () => {
    const res = await readWithConfigStatus(401);

    assert.strictEqual(res.status, 503);
  });

  // the one status that is an answer: the config service knows of no such site
  it('answers 404 on a 404', async () => {
    const res = await readWithConfigStatus(404);

    assert.strictEqual(res.status, 404);
  });
});

describe('a read that carries no token', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  // the authorbus extension recovers off the da:401 meta rather than off the status
  it('is refused with the da:401 shell, and nothing is looked up', async () => {
    const { daSourceGet, env, seen } = await build();
    const req = new Request('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 401);
    assert.strictEqual(await res.text(), messages.UNAUTHORIZED_HTML_MESSAGE);
    assert.strictEqual(seen.lookups, 0);
  });
});

describe('a path the editor config gives a template', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  // the template is composed over a document that is not there, so the store answers 404
  const missingDoc = (rows) => ({
    legacy: () => new Response('', { status: 404 }),
    config: rows.map((value) => ({ key: 'editor.ue.template', value })),
  });

  it('composes the configured template rather than the starter', async () => {
    const { daSourceGet, env, seen } = await build(missingDoc(['/folder=/scripts/tpl.html']));
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(await res.text(), '<html><body>from the template</body></html>');
    assert.ok(seen.aem.includes('/scripts/tpl.html'));
  });

  // unwrapped, this read escapes as the bodyless 500 that #258 is about
  it('refuses with 503 when the template read cannot be reached', async () => {
    const { daSourceGet, env } = await build({
      ...missingDoc(['/folder=/scripts/tpl.html']),
      templateError: new TypeError('fetch failed'),
    });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.match(res.headers.get('x-error'), /preview host failed/);
    assert.strictEqual(await res.text(), messages.PREVIEW_FAILED_HTML_MESSAGE);
  });

  it('names the template failure cause in x-error', async () => {
    const { daSourceGet, env } = await build({
      ...missingDoc(['/folder=/scripts/tpl.html']),
      templateError: new DOMException('timed out', 'TimeoutError'),
    });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.headers.get('x-error'), 'preview host failed: TimeoutError: timed out');
  });

  it('takes the longest matching prefix', async () => {
    const { daSourceGet, env, seen } = await build(missingDoc([
      '/=/scripts/site.html',
      '/folder=/scripts/folder.html',
    ]));
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.ok(seen.aem.includes('/scripts/folder.html'));
    assert.ok(!seen.aem.includes('/scripts/site.html'));
  });

  it('ignores a template configured for another path', async () => {
    const { daSourceGet, env, seen } = await build(missingDoc(['/other=/scripts/other.html']));
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.match(await res.text(), /<main>/);
    assert.deepStrictEqual(seen.aem, []);
  });

  // the config names a path the preview host answers 404 for, which leaves the starter
  it('falls back to the starter when the preview host has no such template', async () => {
    const { daSourceGet, env } = await build({
      ...missingDoc(['/folder=/scripts/gone.html']),
      templateHtml: undefined,
    });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 200);
    assert.match(await res.text(), /<main>/);
  });
});

// composing the page reads /metadata.json off the preview host, and that read is the last one on
// a GET that answered outside the taxonomy: a bodyless 500 where every other upstream says 503
describe('the read the composed page makes of the preview host', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  // a preview host rather than a UE host, so nothing is instrumented onto the composed page
  const at = 'https://main--site--org.preview.da.live/folder/content';

  it('composes the page when the preview host answers', async () => {
    const { daSourceGet, env, seen } = await buildComposing();
    const req = authedReq(at);

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(seen.metadata[0].url, 'https://main--site--org.aem.page/metadata.json');
  });

  it('refuses with 503 when the preview host cannot be reached', async () => {
    const { daSourceGet, env } = await buildComposing({
      metadata: () => { throw new TypeError('fetch failed'); },
    });
    const req = authedReq(at);

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.match(res.headers.get('x-error'), /^preview host failed/);
    assert.strictEqual(await res.text(), messages.PREVIEW_FAILED_HTML_MESSAGE);
  });

  // a preview host serving the 404 page as HTML answers 200, and the sheet read throws on it
  it('refuses with 503 when metadata.json answers 200 with something other than json', async () => {
    const { daSourceGet, env } = await buildComposing({
      metadata: () => new Response('<html>not a sheet</html>', { status: 200 }),
    });
    const req = authedReq(at);

    const res = await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.strictEqual(res.status, 503);
    assert.match(res.headers.get('x-error'), /^preview host failed/);
    assert.strictEqual(await res.text(), messages.PREVIEW_FAILED_HTML_MESSAGE);
  });

  // a preview host that accepts the connection and never answers would otherwise hold the page
  // open for the whole request budget
  it('gives the read a deadline without replacing the fetch init', async () => {
    const { daSourceGet, env, seen } = await buildComposing();
    const req = authedReq(at);

    await daSourceGet({ req, env, daCtx: getDaCtx(req) });

    assert.ok(seen.metadata[0].init.signal instanceof AbortSignal);
    assert.ok(seen.metadata[0].init.headers instanceof Headers);
  });
});

describe('when the worker itself has a bug', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  // serializing the composed tree reaches nothing, so a throw there is the worker's own. Only a
  // failed upstream read is retryable, and a 503 would keep the throw out of the log the worker
  // boundary writes
  it('lets the throw through rather than rendering it as a 503', async () => {
    const { daSourceGet, env } = await build({ serializeError: new TypeError('tree is not iterable') });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    await assert.rejects(
      () => daSourceGet({ req, env, daCtx: getDaCtx(req) }),
      /tree is not iterable/,
    );
  });

  // composing reads the metadata sheet, but the rest of it walks the stored document, and a throw
  // from that work is the worker's own however malformed the document was
  it('lets a throw from composing through rather than blaming the preview host', async () => {
    const { daSourceGet, env } = await build({ composeError: new TypeError('cannot read properties of undefined') });
    const req = authedReq('https://main--site--org.ue.da.live/folder/content');

    await assert.rejects(
      () => daSourceGet({ req, env, daCtx: getDaCtx(req) }),
      /cannot read properties of undefined/,
    );
  });
});

/**
 * Builds the route with composing, quick-edit and the creator layer left real, and the Universal
 * Editor's instrumentation counted rather than run. The creator settings are set unless the
 * overrides say otherwise.
 */
const buildLayers = async (overrides = {}) => {
  const {
    head = '',
    site = LEGACY_STORE,
    creatorSite = NO_SITE,
    legacy = () => new Response('<main><div><p>from da-admin</p></div></main>', { status: 200 }),
  } = overrides;
  const seen = { ue: 0, fetched: [], lookups: [] };
  globalThis.fetch = async (input) => {
    seen.fetched.push(String(input.url ?? input));
    return new Response('{"data":[]}', { status: 200 });
  };
  const env = {
    DA_ADMIN: 'https://admin.da.live',
    AEM_API: 'https://api.aem.live',
    CREATOR_LLM: 'CREATOR_LLM' in overrides ? overrides.CREATOR_LLM : 'http://localhost:4330',
    CREATOR_LLM_SECRET: 'CREATOR_LLM_SECRET' in overrides
      ? overrides.CREATOR_LLM_SECRET
      : 'made-up-forward-secret-000000000',
    CREATOR_SITES: 'CREATOR_SITES' in overrides ? overrides.CREATOR_SITES : '*',
    daadmin: { fetch: async () => legacy() },
  };
  const lookup = async (lookupEnv, daCtx) => {
    seen.lookups.push({ org: daCtx.org, site: daCtx.site, ref: daCtx.ref });
    if (overrides.lookup) return overrides.lookup(lookupEnv, daCtx);
    const answer = daCtx.site === 'site-creator' ? creatorSite : site;
    if (answer instanceof Error || answer instanceof DOMException) throw answer;
    return {
      exists: answer.exists,
      head: daCtx.site === 'site' ? head : answer.head,
      onSourceBus: answer.onSourceBus,
      org: answer.org,
      site: answer.site,
      code: answer.code,
    };
  };
  const creator = await esmock('../../src/utils/creator.js', {
    '../../src/storage/site.js': { default: lookup },
  });
  const mod = await esmock('../../src/routes/da-admin.js', {
    '../../src/storage/site.js': { default: lookup },
    '../../src/utils/creator.js': creator,
    '../../src/ue/ue.js': {
      applyUEInstrumentation: async () => { seen.ue += 1; },
    },
  });
  const read = async (url, init = { headers: { Authorization: 'Bearer t' } }) => {
    const req = new Request(url, init);
    return mod.daSourceGet({ req, env, daCtx: getDaCtx(req) });
  };
  return { read, seen };
};

const OVERLAY = 'https://main--site--org.preview.da.live/.creator/llm/overlay.js';
const CSP_HEAD = '<meta http-equiv="content-security-policy" content="script-src \'nonce-aem\' \'strict-dynamic\'; base-uri \'self\'">';

const creatorScripts = (html) => {
  const scripts = selectAll('head script', fromHtml(html));
  const at = scripts.findIndex((s) => typeof s.properties.src === 'string' && s.properties.src.endsWith('/.creator/llm/overlay.js'));
  return at === -1 ? [] : scripts.slice(at - 1, at + 1);
};

describe('the creator layer on a read', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  describe('with the setting', () => {
    it('points the overlay at a second site that reads the same DA folder', async () => {
      const sharedContent = {
        exists: true,
        onSourceBus: false,
        org: 'org',
        site: 'site',
      };
      const { read } = await buildLayers({
        site: { ...sharedContent, code: { owner: 'page-owner', repo: 'page-repo' } },
        creatorSite: {
          ...sharedContent,
          code: { owner: 'creator-owner', repo: 'creator-repo' },
          head: '<head></head>',
        },
      });

      const html = await (await read('https://main--site--org.preview.da.live/products/?creator')).text();

      const [inline, overlay] = creatorScripts(html);
      assert.match(
        toString(inline),
        /window\.__SL_PAGE_URL = "https:\/\/main--site-creator--org\.aem\.page\/products\/";/,
      );
      assert.strictEqual(
        overlay.properties.dataApi,
        'https://main--site--org.preview.da.live/.creator/llm',
      );
    });

    it('checks CREATOR_SITES against the page site, not its second site', async () => {
      const sharedContent = {
        exists: true,
        onSourceBus: false,
        org: 'org',
        site: 'site',
      };
      const sites = {
        site: { ...sharedContent, code: { owner: 'page-owner', repo: 'page-repo' } },
        creatorSite: {
          ...sharedContent,
          code: { owner: 'creator-owner', repo: 'creator-repo' },
          head: '<head></head>',
        },
      };
      const { read: readPageSite } = await buildLayers({
        ...sites,
        CREATOR_SITES: 'org/site',
      });
      const { read: readSecondSite } = await buildLayers({
        ...sites,
        CREATOR_SITES: 'org/site-creator',
      });

      const pageSiteHtml = await (
        await readPageSite('https://main--site--org.preview.da.live/products/?creator')
      ).text();
      const secondSiteHtml = await (
        await readSecondSite('https://main--site--org.preview.da.live/products/?creator')
      ).text();

      assert.match(
        toString(creatorScripts(pageSiteHtml)[0]),
        /window\.__SL_PAGE_URL = "https:\/\/main--site-creator--org\.aem\.page\/products\/";/,
      );
      assert.deepStrictEqual(creatorScripts(secondSiteHtml), []);
    });

    it('uses the page site when there is no second site', async () => {
      const { read, seen } = await buildLayers();

      const html = await (await read('https://main--site--org.preview.da.live/products/?creator')).text();

      assert.match(
        toString(creatorScripts(html)[0]),
        /window\.__SL_PAGE_URL = "https:\/\/main--site--org\.aem\.page\/products\/";/,
      );
      assert.strictEqual(seen.lookups.length, 2);
    });

    [
      ['reads another DA folder', {
        exists: true,
        onSourceBus: false,
        org: 'org',
        site: 'site-creator',
        code: { owner: 'creator-owner', repo: 'creator-repo' },
        head: '<head></head>',
      }],
      ['is on the source bus', {
        exists: true,
        onSourceBus: true,
        org: 'org',
        site: 'site',
        code: { owner: 'creator-owner', repo: 'creator-repo' },
        head: '<head></head>',
      }],
    ].forEach(([condition, secondSite]) => {
      it(`uses the page site when the second site ${condition}`, async () => {
        const pageSite = {
          exists: true,
          onSourceBus: false,
          org: 'org',
          site: 'site',
          code: { owner: 'page-owner', repo: 'page-repo' },
          head: '<head></head>',
        };
        const { read, seen } = await buildLayers({ site: pageSite, creatorSite: secondSite });

        const html = await (await read('https://main--site--org.preview.da.live/products/?creator')).text();

        assert.match(
          toString(creatorScripts(html)[0]),
          /window\.__SL_PAGE_URL = "https:\/\/main--site--org\.aem\.page\/products\/";/,
        );
        assert.strictEqual(seen.lookups.length, 2);
      });
    });

    it('looks for x-creator-creator when the page site is x-creator', async () => {
      const { read, seen } = await buildLayers({
        lookup: async (lookupEnv, daCtx) => ({
          ...(daCtx.site === 'x-creator' ? LEGACY_STORE : NO_SITE),
          org: daCtx.site === 'x-creator' ? 'org' : undefined,
          site: daCtx.site === 'x-creator' ? 'x-creator' : undefined,
        }),
      });

      const html = await (await read('https://main--x-creator--org.preview.da.live/products/?creator')).text();

      assert.match(
        toString(creatorScripts(html)[0]),
        /window\.__SL_PAGE_URL = "https:\/\/main--x-creator--org\.aem\.page\/products\/";/,
      );
      assert.deepStrictEqual(
        seen.lookups.map(({ site: lookupSite }) => lookupSite),
        ['x-creator', 'x-creator-creator'],
      );
    });

    it('puts the inline script and deferred overlay in the head before the first external script', async () => {
      const { read } = await buildLayers({
        head: '<meta name="site"><script src="/site.js" defer></script>',
      });

      const res = await read('https://main--site--org.preview.da.live/products/?creator');

      assert.strictEqual(res.status, 200);
      const html = await res.text();
      const tree = fromHtml(html);
      const head = select('head', tree);
      const elements = head.children.filter((node) => node.type === 'element');
      const [inline, overlay] = creatorScripts(html);
      assert.match(toString(inline), /window\.__SL_PAGE_URL = "https:\/\/main--site--org\.aem\.page\/products\/";/);
      assert.deepStrictEqual(overlay.properties, {
        src: OVERLAY,
        dataApi: 'https://main--site--org.preview.da.live/.creator/llm',
        dataMode: 'viewer',
        dataAuth: 'forwarded',
        defer: true,
      });
      assert.deepStrictEqual(
        elements.map((node) => [node.tagName, node.properties.src ?? null]),
        [['meta', null], ['script', null], ['script', OVERLAY], ['script', '/site.js']],
      );
      assert.strictEqual(selectAll('body script', tree).length, 0);
    });

    it('takes the parameter with a value too', async () => {
      const { read } = await buildLayers();

      const res = await read('https://main--site--org.preview.da.live/products/?creator=1');

      assert.strictEqual(creatorScripts(await res.text()).length, 2);
    });

    it('carries the org and the site in the forward on localhost', async () => {
      const { read } = await buildLayers();

      const res = await read('https://localhost:4712/org/site/products/shoe?creator');

      const [inline, overlay] = creatorScripts(await res.text());
      assert.strictEqual(overlay.properties.src, 'https://localhost:4712/org/site/.creator/llm/overlay.js');
      assert.strictEqual(overlay.properties.dataApi, 'https://localhost:4712/org/site/.creator/llm');
      assert.match(toString(inline), /"https:\/\/main--site--org\.aem\.page\/products\/shoe"/);
    });

    it('stamps the nonce of the composed policy on both scripts', async () => {
      const { read } = await buildLayers({ head: CSP_HEAD });

      const html = await (await read('https://main--site--org.preview.da.live/products/?creator')).text();

      const policy = select('meta[http-equiv="content-security-policy"]', fromHtml(html)).properties.content;
      const nonce = policy.match(/'nonce-([^']+)'/)[1];
      const [inline, overlay] = creatorScripts(html);
      assert.strictEqual(inline.properties.nonce, nonce);
      assert.strictEqual(overlay.properties.nonce, nonce);
    });

    it('applies only the creator layer when quick-edit is asked for too', async () => {
      const { read } = await buildLayers();

      const html = await (await read('https://main--site--org.preview.da.live/products/?creator&quick-edit')).text();

      assert.strictEqual(creatorScripts(html).length, 2);
      assert.ok(!html.includes('quick-edit-init.js'));
      assert.ok(!html.includes('importmap'));
    });

    it('applies only the creator layer on a Universal Editor host', async () => {
      const { read, seen } = await buildLayers();

      const html = await (await read('https://main--site--org.ue.da.live/products/?creator')).text();

      assert.strictEqual(seen.ue, 0);
      assert.strictEqual(creatorScripts(html).length, 2);
    });

    it('applies no layer without the parameter', async () => {
      const { read, seen } = await buildLayers();

      const html = await (await read('https://main--site--org.preview.da.live/products/')).text();

      assert.deepStrictEqual(creatorScripts(html), []);
      assert.ok(!html.includes('__SL_PAGE_URL'));
      assert.strictEqual(seen.ue, 0);
      assert.strictEqual(seen.lookups.length, 1);
    });

    it('uses the page site without a second lookup when the ref is not main', async () => {
      const { read, seen } = await buildLayers();

      const html = await (await read('https://feature--site--org.preview.da.live/products/?creator')).text();

      assert.match(
        toString(creatorScripts(html)[0]),
        /window\.__SL_PAGE_URL = "https:\/\/feature--site--org\.aem\.page\/products\/";/,
      );
      assert.strictEqual(seen.lookups.length, 1);
    });

    [
      ['401', new Error('the config service answered 401')],
      ['500', new Error('the config service answered 500')],
      ['times out', new DOMException('timed out', 'TimeoutError')],
    ].forEach(([condition, creatorSite]) => {
      it(`answers the page with its own address when the second lookup ${condition}`, async () => {
        const warnings = [];
        const { warn } = console;
        console.warn = (message) => warnings.push(message);

        let response;
        try {
          const { read } = await buildLayers({ creatorSite });
          response = await read('https://main--site--org.preview.da.live/products/?creator');
        } finally {
          console.warn = warn;
        }

        assert.strictEqual(response.status, 200);
        assert.match(
          toString(creatorScripts(await response.text())[0]),
          /window\.__SL_PAGE_URL = "https:\/\/main--site--org\.aem\.page\/products\/";/,
        );
        assert.strictEqual(warnings.length, 1);
      });
    });

    it('answers a missing site as today', async () => {
      const { read } = await buildLayers({ site: NO_SITE });

      const res = await read('https://main--site--org.preview.da.live/products/?creator');

      assert.strictEqual(res.status, 404);
      assert.strictEqual(await res.text(), messages.SITE_NOT_FOUND_HTML_MESSAGE);
    });

    it('answers a missing site with the quick-edit shell as today when quick-edit is asked for too', async () => {
      const { read } = await buildLayers({ site: NO_SITE });

      const res = await read('https://main--site--org.preview.da.live/products/?creator&quick-edit');

      assert.strictEqual(res.status, 404);
      const html = await res.text();
      assert.match(html, /quick-edit-init\.js/);
      assert.ok(!html.includes('.creator'));
    });

    it('answers a read without a token as today', async () => {
      const { read } = await buildLayers();

      const res = await read('https://main--site--org.preview.da.live/products/?creator', {});

      assert.strictEqual(res.status, 401);
      assert.strictEqual(await res.text(), messages.UNAUTHORIZED_HTML_MESSAGE);
    });

    it('answers a refusal from the store as today', async () => {
      const { read } = await buildLayers({ legacy: () => new Response('', { status: 403 }) });

      const res = await read('https://main--site--org.preview.da.live/products/?creator');

      assert.strictEqual(res.status, 403);
      assert.strictEqual(await res.text(), messages.UNAUTHORIZED_HTML_MESSAGE);
    });
  });

  [
    ['without the service setting', { CREATOR_LLM: undefined }],
    ['with a service setting that is not an http address', { CREATOR_LLM: 'ftp://localhost:4330' }],
    ['with a service setting that has a query', { CREATOR_LLM: 'http://localhost:4330/?key=1' }],
    ['with a service setting that has a user name', { CREATOR_LLM: 'http://zork@localhost:4330' }],
    ['without the secret setting', { CREATOR_LLM_SECRET: undefined }],
    ['with a 31-character secret', { CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000' }],
    ['with a comma in the secret', { CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000,' }],
    ['with a space in the secret', { CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000 ' }],
    ['with a non-ASCII character in the secret', { CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000é' }],
    ['without the sites setting', { CREATOR_SITES: undefined }],
    ['with an empty sites setting', { CREATOR_SITES: '' }],
    ['when the sites setting names another site', { CREATOR_SITES: 'other/site' }],
  ].forEach(([title, settings]) => {
    describe(title, () => {
      it('serves the preview with ?creator exactly as without it', async () => {
        const { read } = await buildLayers(settings);

        const plain = await (await read('https://main--site--org.preview.da.live/products/')).text();
        const creator = await (await read('https://main--site--org.preview.da.live/products/?creator')).text();

        assert.strictEqual(creator, plain);
        assert.ok(!creator.includes('.creator'));
      });

      it('serves quick-edit with ?creator exactly as without it', async () => {
        const { read } = await buildLayers(settings);

        const quickEdit = await (await read('https://main--site--org.preview.da.live/products/?quick-edit')).text();
        const both = await (await read('https://main--site--org.preview.da.live/products/?quick-edit&creator')).text();

        assert.strictEqual(both, quickEdit);
        assert.match(both, /quick-edit-init\.js/);
      });

      it('instruments a Universal Editor host as today', async () => {
        const { read, seen } = await buildLayers(settings);

        const html = await (await read('https://main--site--org.ue.da.live/products/?creator')).text();

        assert.strictEqual(seen.ue, 1);
        assert.ok(!html.includes('.creator'));
      });
    });
  });
});
