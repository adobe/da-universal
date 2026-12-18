/*
 * Copyright 2025 Adobe. All rights reserved.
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
import { describe, it, before } from 'mocha';
import esmock from 'esmock';
import { select, selectAll } from 'hast-util-select';
import { fromHtml } from 'hast-util-from-html';
import { toHtml } from 'hast-util-to-html';
import applyCsp from '../../src/render/csp.js';

describe('render compose', () => {
  let composeHtml;
  let serializeHtml;

  const daCtx = { org: 'org', site: 'site', path: '/folder/content' };
  const aemCtx = {};
  const headHtml = '<meta name="from-aem" content="head.html" />';

  before(async () => {
    // stub out the network-backed bulk metadata fetch; keep everything else real
    const mod = await esmock('../../src/render/compose.js', {
      '../../src/render/metadata.js': {
        fetchBulkMetadata: async () => ({ getModifiers: () => ({}) }),
        extractLocalMetadata: () => ({ title: 'My Page', description: 'desc' }),
      },
    });
    composeHtml = mod.composeHtml;
    serializeHtml = mod.serializeHtml;
  });

  it('composes the page (body, AEM head, metadata, relative images, icons)', async () => {
    const body = '<div><p>Hello :smile:</p>'
      + '<img src="https://content.da.live/org/site/media_1.png">'
      + '</div>';

    const tree = await composeHtml(daCtx, aemCtx, body, headHtml);
    const html = serializeHtml(tree);

    // body content preserved
    assert.ok(html.includes('Hello'));
    // AEM head injected
    assert.ok(html.includes('from-aem'));
    // local metadata injected into head
    assert.ok(html.includes('<title>My Page</title>'));
    assert.ok(html.includes('name="description"'));
    // content.da.live image rewritten to a relative path (host kept for restore)
    assert.ok(html.includes('src="/media_1.png"'));
    assert.ok(!html.includes('https://content.da.live'));
    assert.ok(html.includes('data-da-img-host="content.da.live"'));
    // icon syntax rewritten
    assert.ok(html.includes('icon-smile'));
  });

  it('excludes body-level system da-metadata blocks from the rendered HTML', async () => {
    const sys = (rows) => `<div class="da-metadata">${rows}</div>`;
    const row = (k, v) => `<div><div>${k}</div><div>${v}</div></div>`;
    const body = '<header></header><main><div><p>Main content</p>'
      + `<div class="metadata">${row('title', 'Authored')}</div>`
      + '<div class="da-metadata"><p>nested authored</p></div></div></main>'
      + `<footer><p>Footer</p></footer>${
        sys(row('syncstate', 'synced') + row('rolloutbase', '/base'))
      }${sys(row('rolloutbase', '/other'))}`;
    const legacy = `<header></header><main><div><p>Legacy</p></div></main>${
      sys(row('syncstate', 'stale'))}<footer></footer>`;

    const html = serializeHtml(await composeHtml(daCtx, aemCtx, body, headHtml));
    assert.ok(html.includes('Main content'));
    assert.ok(html.includes('Footer'));
    assert.ok(html.includes('class="metadata"'));
    assert.ok(html.includes('nested authored'));
    assert.ok(!html.includes('syncstate'));
    assert.ok(!html.includes('rolloutbase'));

    const legacyTree = await composeHtml(daCtx, aemCtx, legacy, headHtml);
    const legacyHtml = serializeHtml(legacyTree);
    assert.ok(legacyHtml.includes('Legacy'));
    assert.ok(!legacyHtml.includes('syncstate'));
    assert.ok(select('footer', legacyTree));
  });

  it('keeps non-div body-level elements that carry the da-metadata class', async () => {
    const body = '<header class="da-metadata"><p>Header content</p></header><main></main>';
    const html = serializeHtml(await composeHtml(daCtx, aemCtx, body, headHtml));
    assert.ok(html.includes('Header content'));
  });

  it('adds the empty header and footer the html pipeline renders when the body lacks them', async () => {
    const bodyElements = (tree) => select('body', tree).children
      .filter((node) => node.type === 'element').map((node) => node.tagName);
    // migrated source stored as a full document, and an HLX6 save without header/footer
    const migrated = await Promise.all([
      '<html><head></head><body><main><div><p>Migrated</p></div></main></body></html>',
      '<body>\n<main>\n  <div><p>Migrated</p></div>\n</main>\n</body>',
    ].map((body) => composeHtml(daCtx, aemCtx, body, headHtml)));
    for (const tree of migrated) {
      assert.deepStrictEqual(bodyElements(tree), ['header', 'main', 'footer']);
      assert.strictEqual(select('header', tree).children.length, 0);
      assert.strictEqual(select('footer', tree).children.length, 0);
      assert.ok(serializeHtml(tree).includes('Migrated'));
    }

    const partial = await composeHtml(daCtx, aemCtx, '<header><p>Nav</p></header><main></main>', headHtml);
    assert.deepStrictEqual(bodyElements(partial), ['header', 'main', 'footer']);
    assert.strictEqual(toHtml(select('header', partial)), '<header><p>Nav</p></header>');

    const complete = await composeHtml(daCtx, aemCtx, '<header></header><main></main><footer><p>F</p></footer>', headHtml);
    assert.deepStrictEqual(bodyElements(complete), ['header', 'main', 'footer']);
    assert.strictEqual(toHtml(select('footer', complete)), '<footer><p>F</p></footer>');

    // a body without <main> is left as stored
    const fragment = await composeHtml(daCtx, aemCtx, '<div><p>content</p></div>', headHtml);
    assert.deepStrictEqual(bodyElements(fragment), ['div']);
  });

  it('does not add any UE instrumentation', async () => {
    const tree = await composeHtml(daCtx, aemCtx, '<div><p>content</p></div>', headHtml);
    const html = serializeHtml(tree);

    assert.ok(!html.includes('data-aue-'));
    assert.ok(!html.includes('urn:adobe:aue'));
    assert.ok(!html.includes('universal-editor-service'));
  });

  it('renders AEM-compatible fragment targets for library variant headings', async () => {
    const body = '<main><div><h1>Default Hero</h1>'
      + '<div class="hero"><div><div>Default</div></div></div></div>'
      + '<div><h2>Legacy <em>Hero</em></h2>'
      + '<div class="hero legacy"><div><div>Legacy</div></div></div>'
      + '<h3>Cards &amp; Tabs</h3><h4>2 Columns</h4>'
      + '<h5>\u00dcber</h5><h6>  More examples!  </h6></div></main>';
    const tree = await composeHtml(daCtx, aemCtx, body, headHtml);
    const rendered = fromHtml(serializeHtml(tree));

    assert.deepStrictEqual(
      selectAll('h1, h2, h3, h4, h5, h6', rendered).map((node) => node.properties.id),
      ['default-hero', 'legacy-hero', 'cards--tabs', 'columns', '\u00fcber', 'more-examples'],
    );
    assert.ok(select('#legacy-hero + div.hero.legacy', rendered));
  });

  it('deduplicates heading IDs across sections and handles suffixed heading collisions', async () => {
    const body = '<main><div><h2>Default</h2><h3>Default-1</h3></div>'
      + '<div><h2>Default</h2><h2>Default</h2><h3>Default-1</h3></div></main>';
    const tree = await composeHtml(daCtx, aemCtx, body, headHtml);

    assert.deepStrictEqual(
      selectAll('h2, h3', tree).map((node) => node.properties.id),
      ['default', 'default-1', 'default-2', 'default-3', 'default-1-1'],
    );
  });

  it('preserves authored IDs and empty headings without consuming generated heading counts', async () => {
    const body = '<main><div><h2 id="authored">Default</h2>'
      + '<h2> \n </h2><h2 id="">Default</h2></div></main>';
    const tree = await composeHtml(daCtx, aemCtx, body, headHtml);

    assert.deepStrictEqual(
      selectAll('h2', tree).map((node) => node.properties.id),
      ['authored', undefined, 'default'],
    );
  });

  it('starts heading ID counts fresh for each composed document', async () => {
    const body = '<main><div><h2>Default</h2><h2>Default</h2></div></main>';
    await composeHtml(daCtx, aemCtx, body, headHtml);
    const tree = await composeHtml(daCtx, aemCtx, body, headHtml);

    assert.deepStrictEqual(
      selectAll('h2', tree).map((node) => node.properties.id),
      ['default', 'default-1'],
    );
  });

  it('composes head.html as selectable CSP elements without noncing author body scripts', async () => {
    const cspHead = '<meta http-equiv="Content-Security-Policy"'
      + ' content="script-src \'nonce-aem\' \'strict-dynamic\'">'
      + '<script nonce="aem" src="/scripts/scripts.js"></script>';
    const body = '<main><script nonce="aem">console.log(\'author content\')</script></main>';

    const tree = await composeHtml(daCtx, aemCtx, body, cspHead);
    const nonce = applyCsp(tree);

    assert.ok(select('head meta[http-equiv]', tree).properties.content.includes(`'nonce-${nonce}'`));
    assert.strictEqual(select('head script', tree).properties.nonce, nonce);
    assert.strictEqual(select('body script', tree).properties.nonce, 'aem');
  });

  it('lets non-empty page metadata win over bulk metadata, like the html pipeline', async () => {
    const { Modifiers } = await import('../../src/render/metadata.js');
    const bulk = Modifiers.fromModifierSheet([{
      URL: '**/**', nav: '/fragments/nav', footer: '/fragments/footer', template: 'blog',
    }]);
    const { composeHtml: compose } = await esmock('../../src/render/compose.js', {
      '../../src/render/metadata.js': {
        fetchBulkMetadata: async () => bulk,
      },
    });
    const body = '<main><div><div class="metadata">'
      + '<div><div>Nav</div><div>/drafts/nav</div></div>'
      + '<div><div>Footer</div><div>/drafts/footer</div></div>'
      + '<div><div>Template</div><div></div></div>'
      + '</div></div></main>';

    const tree = await compose(daCtx, aemCtx, body, headHtml);
    const meta = (name) => selectAll(`head meta[name="${name}"]`, tree)
      .map((node) => node.properties.content);

    assert.deepStrictEqual(meta('nav'), ['/drafts/nav']);
    assert.deepStrictEqual(meta('footer'), ['/drafts/footer']);
    assert.deepStrictEqual(meta('template'), ['blog']);
  });
});
