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

import assert from 'assert';
import vm from 'vm';
import { fromHtml } from 'hast-util-from-html';
import { toHtml } from 'hast-util-to-html';
import { select, selectAll } from 'hast-util-select';
import { getDaCtx } from '../../src/utils/daCtx.js';
import { getAemCtx } from '../../src/utils/aemCtx.js';
import * as creator from '../../src/utils/creator.js';

const PAGE = 'https://main--mysite--myorg.aem.page/products/';
const API = 'https://main--mysite--myorg.ue.da.live/.creator/llm';
const SECRET = 'made-up-forward-secret-000000000';
const LONGEST_SECRET = SECRET.padEnd(256, '0');
const TOO_LONG_SECRET = SECRET.padEnd(257, '0');
// the name the overlay reads the page's address from
const PAGE_URL_GLOBAL = '__SL_PAGE_URL';

const layered = (target = { pageUrl: PAGE, apiBase: API }, nonce = undefined) => {
  const tree = fromHtml('<html><head></head><body><main><p>content</main><script src="/site.js"></script></body></html>');
  creator.applyCreatorToDocument(tree, target, nonce);
  // parsed again, so what is asserted is what a browser would read
  return fromHtml(toHtml(tree, { allowDangerousHtml: true }));
};

const bodyElements = (tree) => select('body', tree).children.filter((n) => n.type === 'element');

const scriptText = (node) => node.children.map((c) => c.value).join('');

describe('creator layer', () => {
  describe('the setting', () => {
    [
      'http://localhost:4330',
      'http://127.0.0.1:4330',
      'http://[::1]:4330',
      'https://creator.example/api/',
    ].forEach((value) => {
      it(`reads ${value} as the service`, () => {
        const service = creator.getCreatorService({
          CREATOR_LLM: value,
          CREATOR_LLM_SECRET: SECRET,
        });
        assert.strictEqual(service.href, new URL(value).href);
      });
    });

    it('does not use an http service away from this computer, and says why', () => {
      const setting = creator.readCreatorSetting({
        CREATOR_LLM: 'http://creator.example/api/',
        CREATOR_LLM_SECRET: SECRET,
      });

      assert.strictEqual(setting.service, undefined);
      assert.strictEqual(setting.setting, 'CREATOR_LLM');
      assert.match(setting.unusable, /https:/);
      assert.doesNotMatch(setting.unusable, /creator\.example/);
    });

    // eslint-disable-next-line no-script-url
    [undefined, '', 'localhost:4330', 'ftp://creator.example', 'javascript:alert(1)', 'not a url'].forEach((value) => {
      it(`reads ${JSON.stringify(value)} as no service`, () => {
        assert.strictEqual(creator.getCreatorService({
          CREATOR_LLM: value,
          CREATOR_LLM_SECRET: SECRET,
        }), undefined);
      });
    });

    // building the forward's address would drop these without a word
    [
      ['a query', 'http://localhost:4330/?key=1'],
      ['an empty query', 'http://localhost:4330/v1?'],
      ['a fragment', 'https://creator.example/v1#part'],
      ['an empty fragment', 'https://creator.example/#'],
      ['a user name', 'http://zork@localhost:4330'],
      ['a user name and a password', 'http://zork:qux9@localhost:4330/v1'],
      ['a password only', 'http://:qux9@localhost:4330'],
    ].forEach(([what, value]) => {
      it(`reads a setting with ${what} as no service, and says why`, () => {
        const env = { CREATOR_LLM: value, CREATOR_LLM_SECRET: SECRET };
        assert.strictEqual(creator.getCreatorService(env), undefined);
        const { service, unusable } = creator.readCreatorSetting(env);
        assert.strictEqual(service, undefined);
        assert.ok(typeof unusable === 'string' && unusable.length > 0);
        assert.ok(!/zork|qux9|key/.test(unusable), 'the setting itself is not repeated');
      });
    });

    [
      ['not an address', 'localhost:4330'],
      ['not an http address', 'ftp://creator.example'],
    ].forEach(([what, value]) => {
      it(`says why a setting that is ${what} is not used`, () => {
        const { service, unusable } = creator.readCreatorSetting({
          CREATOR_LLM: value,
          CREATOR_LLM_SECRET: SECRET,
        });
        assert.strictEqual(service, undefined);
        assert.ok(typeof unusable === 'string' && unusable.length > 0);
      });
    });

    [undefined, ''].forEach((value) => {
      it(`reads ${JSON.stringify(value)} as not set, which is nothing to say`, () => {
        assert.deepStrictEqual(creator.readCreatorSetting({ CREATOR_LLM: value }), {});
      });
    });

    // a ? after the # is part of the fragment
    [
      ['https://creator.example/#a?b', /fragment/],
      ['https://creator.example/?a#b', /query/],
    ].forEach(([value, reason]) => {
      it(`says what ${value} has that is not used`, () => {
        assert.match(creator.readCreatorSetting({
          CREATOR_LLM: value,
          CREATOR_LLM_SECRET: SECRET,
        }).unusable, reason);
      });
    });

    it('reads usable service and secret settings with nothing to say', () => {
      const { service, secret, unusable } = creator.readCreatorSetting({
        CREATOR_LLM: 'http://localhost:4330/v1/',
        CREATOR_LLM_SECRET: SECRET,
      });
      assert.strictEqual(service.href, 'http://localhost:4330/v1/');
      assert.strictEqual(secret, SECRET);
      assert.strictEqual(unusable, undefined);
    });

    [
      ['missing', undefined, /missing/],
      ['empty', '', /missing/],
      ['31 characters', 'made-up-forward-secret-00000000', /shorter than 32 characters/],
      ['a comma', 'made-up-forward-secret-00000000,', /character it cannot have/],
      ['a space', 'made-up-forward-secret-00000000 ', /character it cannot have/],
      ['a character outside ASCII', 'made-up-forward-secret-00000000é', /character it cannot have/],
      ['a line break at the end', `${SECRET}\n`, /character it cannot have/],
      ['257 characters', TOO_LONG_SECRET, /longer than 256 characters/],
    ].forEach(([what, value, reason]) => {
      it(`does not use a service with a secret that is ${what}, and says why without repeating it`, () => {
        const setting = creator.readCreatorSetting({
          CREATOR_LLM: 'http://localhost:4330',
          CREATOR_LLM_SECRET: value,
        });

        assert.strictEqual(setting.service, undefined);
        assert.strictEqual(setting.secret, undefined);
        assert.strictEqual(setting.setting, 'CREATOR_LLM_SECRET');
        assert.match(setting.unusable, reason);
        if (value) assert.ok(!setting.unusable.includes(value));
      });
    });

    it('uses a secret of exactly 32 allowed characters', () => {
      const setting = creator.readCreatorSetting({
        CREATOR_LLM: 'http://localhost:4330',
        CREATOR_LLM_SECRET: SECRET,
      });

      assert.strictEqual(SECRET.length, 32);
      assert.strictEqual(setting.service.href, 'http://localhost:4330/');
      assert.strictEqual(setting.secret, SECRET);
    });

    it('uses a secret of exactly 256 allowed characters', () => {
      const setting = creator.readCreatorSetting({
        CREATOR_LLM: 'http://localhost:4330',
        CREATOR_LLM_SECRET: LONGEST_SECRET,
      });

      assert.strictEqual(LONGEST_SECRET.length, 256);
      assert.strictEqual(setting.service.href, 'http://localhost:4330/');
      assert.strictEqual(setting.secret, LONGEST_SECRET);
    });

    it('uses every punctuation character in the secret grammar', () => {
      const secret = 'made-up.forward_secret~with+slash/equals=-000000';
      const setting = creator.readCreatorSetting({
        CREATOR_LLM: 'http://localhost:4330',
        CREATOR_LLM_SECRET: secret,
      });

      ['.', '_', '~', '+', '/', '=', '-'].forEach((character) => {
        assert.ok(secret.includes(character));
      });
      assert.strictEqual(setting.service.href, 'http://localhost:4330/');
      assert.strictEqual(setting.secret, secret);
    });
  });

  describe('the two scripts', () => {
    it('appends an inline script and the overlay at the end of the body, in this order', () => {
      const elements = bodyElements(layered());
      assert.deepStrictEqual(
        elements.map((n) => [n.tagName, n.properties.src ?? null]),
        [['main', null], ['script', '/site.js'], ['script', null], ['script', `${API}/overlay.js`]],
      );
    });

    // two forward addresses, so an address fixed in the code cannot pass
    [API, 'https://localhost:4712/myorg/mysite/.creator/llm'].forEach((apiBase) => {
      it(`loads the overlay from ${apiBase} as a classic script that can read document.currentScript`, () => {
        const overlay = bodyElements(layered({ pageUrl: PAGE, apiBase })).at(-1);
        assert.deepStrictEqual(overlay.properties, {
          src: `${apiBase}/overlay.js`,
          dataApi: apiBase,
          dataMode: 'viewer',
          dataAuth: 'forwarded',
        });
      });
    });

    it('makes the inline script a classic script', () => {
      const inline = bodyElements(layered()).at(-2);
      assert.strictEqual(inline.tagName, 'script');
      assert.deepStrictEqual(inline.properties, {});
      assert.ok(scriptText(inline).length > 0);
    });

    it('puts the nonce on both scripts when there is one', () => {
      const [inline, overlay] = bodyElements(layered(undefined, 'n0nce')).slice(-2);
      assert.strictEqual(inline.properties.nonce, 'n0nce');
      assert.strictEqual(overlay.properties.nonce, 'n0nce');
    });

    it('puts no nonce on either script when there is none', () => {
      const tree = layered();
      assert.strictEqual(selectAll('script[nonce]', tree).length, 0);
    });
  });

  describe('keeping the mode while the author moves', () => {
    const HERE = 'https://main--mysite--myorg.ue.da.live/products/?creator';

    // runs the inline script against a document, a location and a link that only do what the
    // script needs of them
    const standIn = (pageHref = HERE) => {
      const listeners = [];
      const context = {
        URL,
        location: new URL(pageHref),
        document: {
          baseURI: pageHref,
          addEventListener: (type, listener, options) => {
            listeners.push({ type, listener, options });
          },
        },
      };
      context.window = context;
      const inline = bodyElements(layered()).at(-2);
      vm.runInNewContext(scriptText(inline), context);
      // the clicked element is a link of `tagName`; closest() finds it only if the selector
      // names that element with an href
      const click = (href, tagName = 'a') => {
        const attributes = { href };
        const link = {
          tagName: tagName.toUpperCase(),
          getAttribute: (name) => attributes[name] ?? null,
          setAttribute: (name, value) => { attributes[name] = String(value); },
        };
        const target = {
          closest: (selector) => (selector.split(',').some((s) => s.trim() === `${tagName}[href]`) ? link : null),
        };
        listeners.forEach(({ listener }) => listener({ target }));
        return attributes.href;
      };
      return { listeners, click };
    };

    it('listens for clicks once, on the document, in the capture phase', () => {
      const { listeners } = standIn();
      assert.strictEqual(listeners.length, 1);
      assert.strictEqual(listeners[0].type, 'click');
      assert.ok(listeners[0].options === true || listeners[0].options?.capture === true);
    });

    [
      ['/products/shoe', 'https://main--mysite--myorg.ue.da.live/products/shoe?creator'],
      ['shoe?color=red#reviews', 'https://main--mysite--myorg.ue.da.live/products/shoe?color=red&creator#reviews'],
      ['https://main--mysite--myorg.ue.da.live/about', 'https://main--mysite--myorg.ue.da.live/about?creator'],
    ].forEach(([href, expected]) => {
      it(`adds the parameter to a link to another page of the same origin: ${href}`, () => {
        assert.strictEqual(standIn().click(href), expected);
      });
    });

    it('adds the parameter to an area of an image map too', () => {
      assert.strictEqual(standIn().click('/about', 'area'), 'https://main--mysite--myorg.ue.da.live/about?creator');
    });

    it('leaves an element that is no link, though it has an href', () => {
      assert.strictEqual(standIn().click('/about', 'link'), '/about');
    });

    [
      'https://example.com/products/',
      'http://main--mysite--myorg.ue.da.live/products/shoe',
      '#reviews',
      '/products/?creator#reviews',
      '/about?creator',
      '/about?x=1&creator=1',
      'mailto:author@example.com',
      // eslint-disable-next-line no-script-url
      'javascript:void(0)',
    ].forEach((href) => {
      it(`leaves ${href} as it is`, () => {
        assert.strictEqual(standIn().click(href), href);
      });
    });

    it('ignores a click outside a link', () => {
      const { listeners } = standIn();
      assert.doesNotThrow(() => listeners[0].listener({ target: { closest: () => null } }));
      assert.doesNotThrow(() => listeners[0].listener({ target: {} }));
    });
  });

  describe('the address of the forward', () => {
    it('is on the origin of the request on a hosted address', () => {
      const req = new Request('https://main--mysite--myorg.ue.da.live/products/?creator');
      assert.strictEqual(
        creator.getCreatorApiBase(new URL(req.url), getDaCtx(req)),
        'https://main--mysite--myorg.ue.da.live/.creator/llm',
      );
    });

    it('carries the org and the site on localhost', () => {
      const req = new Request('https://localhost:4712/myorg/mysite/products/?creator');
      assert.strictEqual(
        creator.getCreatorApiBase(new URL(req.url), getDaCtx(req)),
        'https://localhost:4712/myorg/mysite/.creator/llm',
      );
    });
  });

  describe('the site the overlay works on', () => {
    const env = {
      AEM_API: 'https://api.aem.live',
      HLX_CONFIG_SERVICE: 'https://config.example',
      HLX_CONFIG_SERVICE_TOKEN: 'token',
    };
    const daCtx = { org: 'org', site: 'site', ref: 'main' };
    const pageSite = {
      exists: true,
      onSourceBus: false,
      org: 'content-org',
      site: 'content-site',
      code: { owner: 'page-owner', repo: 'page-repo' },
    };
    const ownSite = { org: 'org', site: 'site', ref: 'main' };
    const creatorSite = { org: 'org', site: 'site-creator', ref: 'main' };
    const config = (contentSource) => new Response(JSON.stringify({
      contentSource,
      owner: 'creator-owner',
      repo: 'creator-repo',
      head: { html: '<head></head>' },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    afterEach(() => {
      delete globalThis.fetch;
    });

    it('uses the second site when both sites read the same DA folder', async () => {
      globalThis.fetch = async (url) => {
        assert.strictEqual(
          String(url),
          'https://config.example/main--site-creator--org/config.json?scope=pipeline',
        );
        return config({
          type: 'markup',
          url: 'https://content.da.live/content-org/content-site',
        });
      };

      const actual = await creator.getCreatorSite?.(env, daCtx, pageSite);

      assert.deepStrictEqual(actual, creatorSite);
    });

    [
      ['does not exist', () => new Response('', { status: 404 }), pageSite],
      ['reads another DA folder', () => config({
        type: 'markup',
        url: 'https://content.da.live/another-org/another-site',
      }), pageSite],
      ['is on the source bus', () => config({ type: 'sourcebus' }), pageSite],
      ['shares a DA folder with a page on the source bus', () => config({
        type: 'markup',
        url: 'https://content.da.live/content-org/content-site',
      }), { ...pageSite, onSourceBus: true }],
    ].forEach(([condition, answer, page]) => {
      it(`uses the page's own site when the second site ${condition}`, async () => {
        globalThis.fetch = async () => answer();

        const actual = await creator.getCreatorSite?.(env, daCtx, page);

        assert.deepStrictEqual(actual, ownSite);
      });
    });

    it('uses the page site without a lookup when the ref is not main', async () => {
      let lookups = 0;
      globalThis.fetch = async () => {
        lookups += 1;
        return new Response('', { status: 404 });
      };

      const actual = await creator.getCreatorSite?.(env, { ...daCtx, ref: 'feature' }, pageSite);

      assert.deepStrictEqual(actual, { ...ownSite, ref: 'feature' });
      assert.strictEqual(lookups, 0);
    });

    [
      ['401', async () => new Response('', { status: 401 })],
      ['500', async () => new Response('', { status: 500 })],
      ['a timeout', async () => { throw new DOMException('timed out', 'TimeoutError'); }],
    ].forEach(([condition, answer]) => {
      it(`uses the page site and warns once when the second lookup answers ${condition}`, async () => {
        const warnings = [];
        const { warn } = console;
        console.warn = (message) => warnings.push(message);
        globalThis.fetch = answer;

        let actual;
        try {
          actual = await creator.getCreatorSite?.(env, daCtx, pageSite);
        } finally {
          console.warn = warn;
        }

        assert.deepStrictEqual(actual, ownSite);
        assert.strictEqual(warnings.length, 1);
      });
    });
  });

  describe('the address of the page', () => {
    const pageUrl = (url) => {
      const daCtx = getDaCtx(new Request(url));
      return creator.getCreatorPageUrl(daCtx, getAemCtx({}, daCtx));
    };

    [
      ['https://main--mysite--myorg.ue.da.live/?creator', 'https://main--mysite--myorg.aem.page/'],
      ['https://main--mysite--myorg.ue.da.live/products/?creator', 'https://main--mysite--myorg.aem.page/products/'],
      ['https://main--mysite--myorg.ue.da.live/products/shoe?creator&x=1#top', 'https://main--mysite--myorg.aem.page/products/shoe'],
      ['https://main--mysite--myorg.ue.da.live/products/index?creator', 'https://main--mysite--myorg.aem.page/products/'],
      ['https://localhost:4712/myorg/mysite/products/shoe?creator', 'https://main--mysite--myorg.aem.page/products/shoe'],
      // the document that is read, which the store finds lower-cased
      ['https://main--mysite--myorg.ue.da.live/Products/Shoe?creator', 'https://main--mysite--myorg.aem.page/products/shoe'],
      ['https://main--mysite--myorg.ue.da.live/products/INDEX?creator', 'https://main--mysite--myorg.aem.page/products/'],
      ['https://main--mysite--myorg.ue.da.live/Products/?creator', 'https://main--mysite--myorg.aem.page/products/'],
      ['https://localhost:4712/myorg/mysite/Products/Shoe?creator', 'https://main--mysite--myorg.aem.page/products/shoe'],
      ['https://main--mysite--myorg.ue.da.live/products/myindex?creator', 'https://main--mysite--myorg.aem.page/products/myindex'],
    ].forEach(([url, expected]) => {
      it(`names ${url} as ${expected}`, () => {
        assert.strictEqual(pageUrl(url), expected);
      });
    });

    it('is what the inline script hands the overlay', () => {
      const inline = bodyElements(layered()).at(-2);
      const context = { document: { addEventListener() {} } };
      context.window = context;
      vm.runInNewContext(scriptText(inline), context);
      assert.strictEqual(context.window[PAGE_URL_GLOBAL], PAGE);
    });

    [
      'https://main--mysite--myorg.aem.page/a</script><script>window.marker=1</script>',
      'https://main--mysite--myorg.aem.page/a<!--<script>',
      'https://main--mysite--myorg.aem.page/a"; window.marker=1; "',
      "https://main--mysite--myorg.aem.page/a'\\",
      'https://main--mysite--myorg.aem.page/a\u2028b\u2029c</SCRIPT >',
    ].forEach((address) => {
      it(`keeps ${JSON.stringify(address)} inside the string`, () => {
        const tree = layered({ pageUrl: address, apiBase: API });
        const scripts = selectAll('body script', tree);
        assert.strictEqual(scripts.length, 3, 'the site script and the two creator scripts');
        assert.strictEqual(scripts[2].properties.src, `${API}/overlay.js`);
        const text = scriptText(scripts[1]);
        assert.ok(!/[\u2028\u2029]/.test(text), 'no raw line separator');
        const context = { document: { addEventListener() {} } };
        context.window = context;
        vm.runInNewContext(text, context);
        assert.strictEqual(context.window[PAGE_URL_GLOBAL], address);
        assert.strictEqual(context.window.marker, undefined);
      });
    });
  });
});
