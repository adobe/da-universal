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
import { getDaCtx } from '../../src/utils/daCtx.js';
import { handleCreatorRequest, isCreatorRequest } from '../../src/routes/creator.js';

const SERVICE = 'http://localhost:4330';
const PAGE = 'https://main--site--org.preview.da.live';
const AUTH = { authorization: 'Bearer t' };
const SECRET = 'made-up-forward-secret-000000000';
// secrets that are not strings, as a JSON value of a setting can be
const NOT_A_STRING = [123, JSON.parse('1234567890123456789012345678901234567890'), true, {}, ['a']];
const SERVICES_NOT_STRINGS = [
  ['https://service.example'],
  ['http://localhost:4330'],
  123,
  true,
  {},
];
const LIMIT = 4 * 1024 * 1024;
const ON = {
  CREATOR_LLM: SERVICE,
  CREATOR_LLM_SECRET: SECRET,
  CREATOR_SITES: '*',
};

const ok = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });

/**
 * Sends `path` through the forward with `globalThis.fetch` standing in for the service. Every
 * request that reaches the service is recorded with its init. A `reader` stands in for the
 * reader of the request's body.
 */
const forward = async (path, {
  method = 'GET',
  headers = AUTH,
  body,
  reader,
  env = ON,
  service = ok,
  origin = PAGE,
  daCtx: patch = {},
  headersTimeoutMs,
  bodyTimeoutMs,
} = {}) => {
  const fetched = [];
  globalThis.fetch = async (input, init = {}) => {
    const request = new Request(input, init);
    fetched.push({ request, init });
    return service(request, init);
  };
  const req = new Request(`${origin}${path}`, {
    method, headers, body, ...(body === undefined ? {} : { duplex: 'half' }),
  });
  if (reader) Object.defineProperty(req, 'body', { value: { getReader: () => reader } });
  const daCtx = { ...getDaCtx(req), ...patch };
  const res = await handleCreatorRequest({
    req,
    env,
    daCtx,
    ...(headersTimeoutMs === undefined ? {} : { headersTimeoutMs }),
    ...(bodyTimeoutMs === undefined ? {} : { bodyTimeoutMs }),
  });
  return { res, fetched };
};

const MB = 1024 * 1024;

/**
 * A body that hands out one chunk of `chunk` bytes each time it is read, and only then, and
 * records how often it was read and whether the reading was stopped. With `chunks` it ends after
 * that many; without, it hands out chunks up to twice the limit and errors on the next read.
 * `stalls` hands out nothing at all.
 */
const streamedBody = ({ chunk = MB, chunks, stalls = false } = {}) => {
  const record = { reads: 0, cancelled: false };
  const stream = new ReadableStream({
    pull(controller) {
      record.reads += 1;
      if (stalls) return new Promise(() => {});
      if (chunks !== undefined && record.reads > chunks) {
        controller.close();
      } else if (record.reads * chunk > 2 * LIMIT) {
        controller.error(new Error('read far past the limit'));
      } else {
        controller.enqueue(new Uint8Array(chunk).fill(7));
      }
      return undefined;
    },
    cancel() {
      record.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { stream, record };
};

/**
 * A reader whose read waits until it is cancelled, and then settles as the runtime's does: in
 * Workers the waiting read rejects, in Node it resolves as done. Records whether it was
 * cancelled and whether it was released.
 */
const waitingReader = ({ rejectsOnCancel }) => {
  const record = { cancelled: false, released: false };
  let settle;
  const reader = {
    read: () => new Promise((resolve, reject) => {
      settle = rejectsOnCancel
        ? () => reject(new TypeError('This ReadableStream was canceled.'))
        : () => resolve({ done: true, value: undefined });
    }),
    cancel: async () => {
      record.cancelled = true;
      settle?.();
    },
    releaseLock: () => {
      record.released = true;
    },
  };
  return { reader, record };
};

/**
 * Runs `fn` and records the length of every Uint8Array or ArrayBuffer of 1 MB or more that is
 * made while it runs.
 */
const largeAllocations = async (fn) => {
  const { Uint8Array: RealUint8Array, ArrayBuffer: RealArrayBuffer } = globalThis;
  const lengths = [];
  const recording = (Real) => new Proxy(Real, {
    construct(target, args, newTarget) {
      if (typeof args[0] === 'number' && args[0] >= MB) lengths.push(args[0]);
      return Reflect.construct(target, args, newTarget);
    },
  });
  globalThis.Uint8Array = recording(RealUint8Array);
  globalThis.ArrayBuffer = recording(RealArrayBuffer);
  try {
    return { result: await fn(), lengths };
  } finally {
    globalThis.Uint8Array = RealUint8Array;
    globalThis.ArrayBuffer = RealArrayBuffer;
  }
};

// the headers on every answer of the forward, a refusal too
const ANSWER_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': 'sandbox',
  'cross-origin-resource-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

const assertAnswerHeaders = (res) => {
  Object.entries(ANSWER_HEADERS).forEach(([name, value]) => {
    assert.strictEqual(res.headers.get(name), value, name);
  });
};

const assertRefusal = async (res, status) => {
  assert.strictEqual(res.status, status);
  assert.strictEqual(res.headers.get('content-type'), 'application/json');
  assertAnswerHeaders(res);
  const body = await res.json();
  assert.deepStrictEqual(Object.keys(body), ['error']);
  assert.ok(typeof body.error === 'string' && body.error.length > 0);
  return body;
};

describe('the creator forward', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  describe('which requests are its own', () => {
    const on = ON;
    const owns = (env, path) => isCreatorRequest({ env, daCtx: getDaCtx(new Request(`${PAGE}${path}`)) });
    const creatorPaths = [
      '/.creator/',
      '/.creator/llm/overlay.js',
      '/.creator/other.js',
      '/.creator/llm',
      '/.CREATOR/llm/x',
      '/.Creator/notes',
      '//.creator/notes',
      '//.CREATOR/llm/x',
      '/.%63reator/llm/x',
      '/%2Ecreator/notes',
      '/.%43reator/llm/x',
      '/%2f.creator/llm/x',
      '/%2F%2F.Creator/notes',
      '/.creator%2Fllm/x',
    ];

    // each is under /.creator/ once decoded, lower-cased and without empty segments, as the
    // store reads a path
    creatorPaths.forEach((path) => {
      it(`claims ${path} with the setting`, () => {
        assert.strictEqual(owns(on, path), true);
      });
    });

    // none of these is under /.creator/ once decoded, lower-cased and without empty segments;
    // `/.creator/%zz` does not decode
    ['/', '/.creator', '/creator/llm/x', '/products/.creator/llm/x', '/x/.creator/y', '/.creatorx/y', '/.creatorx/llm', '/.CREATORX/llm', '/.creator.html', '/.%63reatorx/llm', '/.%2563reator/x', '/.creator/%zz'].forEach((path) => {
      it(`leaves ${path} to the other rules`, () => {
        assert.strictEqual(owns(on, path), false);
      });
    });

    [
      {},
      { CREATOR_LLM: '' },
      { CREATOR_LLM: 'ftp://localhost:4330', CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: 'localhost:4330', CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: `${SERVICE}/?key=1`, CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: `${SERVICE}/#part`, CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: 'http://zork@localhost:4330', CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: SERVICE },
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000' },
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000,' },
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: '' },
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: 'other/site' },
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: 'org' },
    ].forEach((env) => {
      it(`claims nothing with ${JSON.stringify(env)}`, () => {
        creatorPaths.forEach((path) => {
          assert.strictEqual(owns(env, path), false, path);
        });
      });
    });

    [
      ['org/site', true],
      ['ORG/SITE', true],
      ['org/*', true],
      ['*', true],
      ['other/site', false],
      ['other/*', false],
      ['org/site-creator', false],
    ].forEach(([sites, expected]) => {
      it(`${expected ? 'claims' : 'leaves'} the creator path with CREATOR_SITES=${sites}`, () => {
        assert.strictEqual(owns({ ...ON, CREATOR_SITES: sites }, '/.creator/llm/overlay.js'), expected);
      });
    });
  });

  // handleCreatorRequest called directly, without isCreatorRequest before it: while the creator
  // is off for the site it answers 404 and asks the service nothing
  describe('called directly while the creator is off for the site', () => {
    [
      {},
      { CREATOR_LLM: '' },
      { CREATOR_LLM: 'ftp://localhost:4330', CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: 'localhost:4330', CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: `${SERVICE}/?key=1`, CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: SERVICE },
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: 'made-up-forward-secret-00000000' },
      ...SERVICES_NOT_STRINGS.map((value) => ({
        CREATOR_LLM: value, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: '*',
      })),
      ...NOT_A_STRING.map((value) => ({
        CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: value, CREATOR_SITES: '*',
      })),
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: SECRET },
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: '' },
      { CREATOR_LLM: SERVICE, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: 'other/site' },
    ].forEach((env) => {
      ['GET', 'POST'].forEach((method) => {
        it(`answers a ${method} with 404 and asks nothing with ${JSON.stringify(env)}`, async () => {
          const { res, fetched } = await forward('/.creator/llm/overlay.js', { env, method });

          await assertRefusal(res, 404);
          assert.strictEqual(fetched.length, 0);
        });
      });
    });

    it('answers a HEAD with 404 and no body', async () => {
      const { res, fetched } = await forward('/.creator/llm/overlay.js', { env: {}, method: 'HEAD' });

      assert.strictEqual(res.status, 404);
      assert.strictEqual(await res.text(), '');
      assert.strictEqual(fetched.length, 0);
    });
  });

  describe('a path under /.creator/ that is not the forward', () => {
    ['/.creator/', '/.creator/other.js', '/.creator/llm', '/.creator/llmx/api', '/.CREATOR/llm/x', '/.Creator/llm/x', '/.creator/LLM/x', '/.Creator/notes', '//.creator/llm/x'].forEach((path) => {
      it(`answers ${path} with 404 and asks nothing`, async () => {
        const { res, fetched } = await forward(path);

        await assertRefusal(res, 404);
        assert.strictEqual(fetched.length, 0);
      });
    });
  });

  describe('a name without a site', () => {
    ['GET', 'POST'].forEach((method) => {
      it(`answers a ${method} with 404 and asks nothing`, async () => {
        const { res, fetched } = await forward('/.creator/llm/api/x', { method, origin: 'https://da.live' });

        await assertRefusal(res, 404);
        assert.strictEqual(fetched.length, 0);
      });
    });
  });

  describe('a method other than GET and POST', () => {
    it('answers a HEAD with 405, the allowed methods and no body', async () => {
      const { res, fetched } = await forward('/.creator/llm/overlay.js', { method: 'HEAD' });

      assert.strictEqual(res.status, 405);
      assert.strictEqual(res.headers.get('allow'), 'GET, POST');
      assertAnswerHeaders(res);
      assert.strictEqual(await res.text(), '');
      assert.strictEqual(fetched.length, 0);
    });

    ['OPTIONS', 'PUT', 'DELETE', 'PATCH'].forEach((method) => {
      it(`answers ${method} with 405 and the allowed methods`, async () => {
        const { res, fetched } = await forward('/.creator/llm/api/x', { method });

        await assertRefusal(res, 405);
        assert.strictEqual(res.headers.get('allow'), 'GET, POST');
        assert.strictEqual(fetched.length, 0);
      });
    });
  });

  describe('a request whose sec-fetch-site is not same-origin, or, without it, whose origin is not its own', () => {
    [
      ['sec-fetch-site: cross-site', { 'sec-fetch-site': 'cross-site', origin: 'https://other.example' }],
      ['sec-fetch-site: same-site', { 'sec-fetch-site': 'same-site', origin: 'https://da.live' }],
      ['sec-fetch-site: cross-site with our own origin', { 'sec-fetch-site': 'cross-site', origin: PAGE }],
      // a link opened by the author, typed in, or followed from a bookmark
      ['sec-fetch-site: none', { 'sec-fetch-site': 'none' }],
      ['a foreign origin and no sec-fetch-site', { origin: 'https://da.live' }],
      ['an opaque origin and no sec-fetch-site', { origin: 'null' }],
    ].forEach(([title, headers]) => {
      ['GET', 'POST'].forEach((method) => {
        it(`refuses a ${method} with ${title} with 403 and asks nothing`, async () => {
          const { res, fetched } = await forward('/.creator/llm/api/x', {
            method, headers: { ...AUTH, cookie: '__Host-auth_token=c', ...headers },
          });

          await assertRefusal(res, 403);
          assert.strictEqual(fetched.length, 0);
        });
      });
    });
  });

  // a navigation and these destinations are refused whatever sec-fetch-site says
  describe('a request for a page, a frame or an embedded document', () => {
    [
      ['sec-fetch-mode: navigate', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate' }],
      ['sec-fetch-mode: navigate and no sec-fetch-site', { 'sec-fetch-mode': 'navigate' }],
      ...['document', 'iframe', 'frame', 'embed', 'object'].map((dest) => [
        `sec-fetch-dest: ${dest}`, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': dest },
      ]),
    ].forEach(([title, headers]) => {
      it(`is refused with 403 when it is same-origin with ${title}, and asks nothing`, async () => {
        const { res, fetched } = await forward('/.creator/llm/api/x', {
          headers: { ...AUTH, cookie: '__Host-auth_token=c', ...headers },
        });

        await assertRefusal(res, 403);
        assert.strictEqual(fetched.length, 0);
      });
    });
  });

  describe('a request without a token', () => {
    it('is refused with 401 and asks nothing', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', { headers: { 'sec-fetch-site': 'same-origin' } });

      const body = await assertRefusal(res, 401);
      assert.strictEqual(body.error, 'Sign in to use the creator.');
      assert.strictEqual(fetched.length, 0);
    });

    // with no token and none of the fetch metadata headers, the answer is the 401 asking to sign in
    it('is refused with 401 when it carries neither header either', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', { headers: {} });

      const body = await assertRefusal(res, 401);
      assert.strictEqual(body.error, 'Sign in to use the creator.');
      assert.strictEqual(fetched.length, 0);
    });
  });

  // a token from a cookie needs sec-fetch-site: same-origin; an origin header alone is not enough
  describe('a request whose token comes from the __Host-auth_token cookie', () => {
    [
      ['neither header', {}],
      ['our own origin and no sec-fetch-site', { origin: PAGE }],
      ['an empty authorization header and no sec-fetch-site', { authorization: '' }],
    ].forEach(([title, headers]) => {
      ['GET', 'POST'].forEach((method) => {
        it(`is refused with 403 as a ${method} with ${title}, and asks nothing`, async () => {
          const { res, fetched } = await forward('/.creator/llm/api/x', {
            method,
            headers: {
              cookie: '__Host-auth_token=c',
              ...(method === 'POST' ? { 'sec-fetch-mode': 'cors' } : {}),
              ...headers,
            },
          });

          const body = await assertRefusal(res, 403);
          assert.match(body.error, /browser does not say where its requests come from/);
          assert.strictEqual(fetched.length, 0);
        });
      });
    });
  });

  describe('a POST whose token comes from the __Host-auth_token cookie', () => {
    [
      ['sec-fetch-mode: no-cors', { 'sec-fetch-mode': 'no-cors' }],
      ['no sec-fetch-mode', {}],
      ['sec-fetch-mode: websocket', { 'sec-fetch-mode': 'websocket' }],
      ['sec-fetch-mode: CORS', { 'sec-fetch-mode': 'CORS' }],
      ['an empty sec-fetch-mode', { 'sec-fetch-mode': '' }],
    ].forEach(([title, mode]) => {
      it(`is refused with 403 with ${title}, before its body is read`, async () => {
        const { stream, record } = streamedBody({ chunk: 1, chunks: 1 });
        const { res, fetched } = await forward('/.creator/llm/api/x', {
          method: 'POST',
          headers: {
            cookie: '__Host-auth_token=c',
            'sec-fetch-site': 'same-origin',
            'content-type': 'text/plain',
            ...mode,
          },
          body: stream,
        });

        const answer = await assertRefusal(res, 403);
        assert.match(answer.error, /__Host-auth_token cookie must come from fetch/);
        assert.strictEqual(record.reads, 0);
        assert.strictEqual(fetched.length, 0);
      });
    });

    it('refuses a text/ping no-cors POST before its body is read', async () => {
      const record = { reads: 0 };
      const body = new ReadableStream({
        pull(controller) {
          record.reads += 1;
          controller.enqueue(new TextEncoder().encode('PING'));
          controller.close();
        },
      }, { highWaterMark: 0 });
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        method: 'POST',
        headers: {
          cookie: '__Host-auth_token=c',
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'no-cors',
          'sec-fetch-dest': 'empty',
          'content-type': 'text/ping',
        },
        body,
      });

      await assertRefusal(res, 403);
      assert.strictEqual(record.reads, 0);
      assert.strictEqual(fetched.length, 0);
    });

    ['cors', 'same-origin'].forEach((mode) => {
      it(`is passed on with sec-fetch-mode: ${mode}`, async () => {
        const { res, fetched } = await forward('/.creator/llm/api/x', {
          method: 'POST',
          headers: {
            cookie: '__Host-auth_token=c',
            'sec-fetch-site': 'same-origin',
            'sec-fetch-mode': mode,
          },
          body: 'hello',
        });

        assert.strictEqual(res.status, 200);
        assert.strictEqual(fetched.length, 1);
        assert.strictEqual(await fetched[0].request.text(), 'hello');
      });
    });

    it('passes on a GET with sec-fetch-mode: no-cors and sec-fetch-dest: image', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        headers: {
          cookie: '__Host-auth_token=c',
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'no-cors',
          'sec-fetch-dest': 'image',
        },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(fetched.length, 1);
    });

    it('passes on a POST without sec-fetch-mode when its token is in authorization', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        method: 'POST', body: 'hello',
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(fetched.length, 1);
      assert.strictEqual(await fetched[0].request.text(), 'hello');
    });
  });

  describe('the __Host-auth_token cookie that supplies the token', () => {
    const fromCookie = (method, cookie, body) => forward('/.creator/llm/api/x', {
      method,
      headers: {
        cookie,
        'sec-fetch-site': 'same-origin',
        ...(method === 'POST' ? { 'sec-fetch-mode': 'cors' } : {}),
      },
      ...(body === undefined ? {} : { body }),
    });

    ['GET', 'POST'].forEach((method) => {
      it(`passes on a ${method} with two __Host-auth_token cookies, with the last one`, async () => {
        const { res, fetched } = await fromCookie(method, '__Host-auth_token=a; __Host-auth_token=b', method === 'POST' ? 'hello' : undefined);

        assert.strictEqual(res.status, 200);
        assert.strictEqual(fetched.length, 1);
        assert.strictEqual(fetched[0].request.headers.get('authorization'), 'Bearer b');
      });

      [
        ['only the unprefixed auth_token', 'auth_token=a'],
        ['an empty __Host-auth_token and the unprefixed auth_token', '__Host-auth_token=; auth_token=a'],
        ['__HOST-AUTH_TOKEN and the unprefixed auth_token', '__HOST-AUTH_TOKEN=a; auth_token=b'],
      ].forEach(([title, cookie]) => {
        it(`refuses a ${method} with ${title} with 401 before asking anything`, async () => {
          const body = method === 'POST' ? streamedBody({ chunk: 1, chunks: 1 }) : undefined;
          const { res, fetched } = await fromCookie(method, cookie, body?.stream);

          const answer = await assertRefusal(res, 401);
          assert.strictEqual(answer.error, 'Sign in again to use the creator.');
          assert.strictEqual(fetched.length, 0);
          if (body) assert.strictEqual(body.record.reads, 0);
        });
      });
    });

    it('refuses with 401 when the token daCtx holds is not the last __Host-auth_token', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        headers: { cookie: '__Host-auth_token=b', 'sec-fetch-site': 'same-origin' },
        daCtx: { authToken: 'Bearer a' },
      });

      const answer = await assertRefusal(res, 401);
      assert.strictEqual(answer.error, 'Sign in again to use the creator.');
      assert.strictEqual(fetched.length, 0);
    });

    [
      ['auth_token=a; __Host-auth_token=b', 'Bearer b'],
      ['__Host-auth_token=b; auth_token=a', 'Bearer b'],
      ['__Host-auth_token=b; x__Host-auth_token=a', 'Bearer b'],
      ['x__Host-auth_token=a; __Host-auth_token=b', 'Bearer b'],
      ['other=1; __Host-auth_token=b', 'Bearer b'],
      ['__HOST-AUTH_TOKEN=a; __Host-auth_token=b', 'Bearer b'],
    ].forEach(([cookie, authorization]) => {
      it(`sends ${authorization} from Cookie: ${cookie}, without sending the cookie`, async () => {
        const { res, fetched } = await fromCookie('GET', cookie);

        assert.strictEqual(res.status, 200);
        assert.strictEqual(fetched.length, 1);
        assert.strictEqual(fetched[0].request.headers.get('authorization'), authorization);
        assert.strictEqual(fetched[0].request.headers.get('cookie'), null);
      });
    });

    // the cookies are not read when the token is in the authorization header
    [
      'auth_token=a',
      '__Host-auth_token=a; __Host-auth_token=b',
      '__Host-auth_token=a; auth_token=b',
    ].forEach((cookie) => {
      it(`sends the authorization header's token with Cookie: ${cookie}`, async () => {
        const { res, fetched } = await forward('/.creator/llm/api/x', { headers: { ...AUTH, cookie } });

        assert.strictEqual(res.status, 200);
        assert.strictEqual(fetched.length, 1);
        assert.strictEqual(fetched[0].request.headers.get('authorization'), AUTH.authorization);
        assert.strictEqual(fetched[0].request.headers.get('cookie'), null);
      });
    });
  });

  describe('a path after /.creator/llm/ that the forward refuses', () => {
    [
      '/.creator/llm//other.host/x',
      '/.creator/llm/%5cother.host/x',
      '/.creator/llm/%5C%5Cother.host/x',
      '/.creator/llm/api//x',
      '/.creator/llm/%2e%2e%2fx',
      '/.creator/llm/..%2Fx',
      '/.creator/llm/api/.%2e%2f.%2e%2fadmin',
      '/.creator/llm/%zz',
      '/.creator/llm/api/x%',
      // percent-encoded slashes, dots and percent signs
      '/.creator/llm/%2F%2Fother.example/x',
      '/.creator/llm/%2Fother.example/x',
      '/.creator/llm/api/%2fx',
      '/.creator/llm/%252e%252e%252f',
      '/.creator/llm/%252E%252E%252Fadmin',
      '/.creator/llm/api/100%25',
      '/.creator/llm/api/x%2e',
      // the forward refuses `;` in a segment, written or percent-encoded
      '/.creator/llm/..;/x',
      '/.creator/llm/a;b',
      '/.creator/llm/..%3b/x',
    ].forEach((path) => {
      it(`refuses ${path} with 400 and asks nothing`, async () => {
        const { res, fetched } = await forward(path);

        await assertRefusal(res, 400);
        assert.strictEqual(fetched.length, 0);
      });
    });

    // the URL parser turns a backslash into a slash before the worker sees the request, so what
    // is refused here is the empty segment of //other.host/x
    it('refuses /.creator/llm/\\other.host/x, which arrives as /.creator/llm//other.host/x, with 400', async () => {
      assert.strictEqual(getDaCtx(new Request(`${PAGE}/.creator/llm/\\other.host/x`)).path, '/.creator/llm//other.host/x');

      const { res, fetched } = await forward('/.creator/llm/\\other.host/x');

      await assertRefusal(res, 400);
      assert.strictEqual(fetched.length, 0);
    });

    // the URL parser resolves the encoded dot segment before the worker sees the request, so it
    // arrives as /.creator/x, which is not the forward
    it('answers /.creator/llm/%2e%2e/x with 404, as the address it resolves to, and asks nothing', async () => {
      const { res, fetched } = await forward('/.creator/llm/%2e%2e/x');

      await assertRefusal(res, 404);
      assert.strictEqual(fetched.length, 0);
    });

    // a path that still holds a dot segment cannot come from a parsed request address, so these
    // drive the check with the path set directly
    [
      '/.creator/llm/%2e%2e/x',
      '/.creator/llm/../x',
      '/.creator/llm/./x',
      '/.creator/llm/.\t./x',
    ].forEach((path) => {
      it(`refuses the path ${JSON.stringify(path)}, set directly, with 400`, async () => {
        const { res, fetched } = await forward('/.creator/llm/x', {
          env: { CREATOR_LLM: `${SERVICE}/v1`, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: '*' },
          daCtx: { path },
        });

        await assertRefusal(res, 400);
        assert.strictEqual(fetched.length, 0);
      });
    });
  });

  describe('the body of a POST', () => {
    const OCTETS = { ...AUTH, 'content-type': 'application/octet-stream' };
    const sentBytes = async (fetched) => new Uint8Array(await fetched[0].request.arrayBuffer());

    it('is refused with 413 when its content-length is over 4 MB, before a byte is read', async () => {
      const { stream, record } = streamedBody({ chunks: 5 });
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        method: 'POST', headers: { ...OCTETS, 'content-length': String(LIMIT + 1) }, body: stream,
      });

      await assertRefusal(res, 413);
      assert.strictEqual(record.reads, 0);
      assert.strictEqual(fetched.length, 0);
    });

    it('is refused with 413 when it is longer than its content-length says', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        method: 'POST', headers: { ...OCTETS, 'content-length': '4' }, body: 'hello',
      });

      await assertRefusal(res, 413);
      assert.strictEqual(fetched.length, 0);
    });

    it('stops reading once it is longer than its content-length says', async () => {
      const { stream, record } = streamedBody();
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        method: 'POST', headers: { ...OCTETS, 'content-length': String(2 * MB) }, body: stream,
      });

      await assertRefusal(res, 413);
      assert.ok(record.reads <= 3, `read ${record.reads} times`);
      assert.strictEqual(record.cancelled, true);
      assert.strictEqual(fetched.length, 0);
    });

    it('is refused with 413 when it has no content-length and is over 4 MB', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        method: 'POST', headers: OCTETS, body: new Uint8Array(LIMIT + 1),
      });

      await assertRefusal(res, 413);
      assert.strictEqual(fetched.length, 0);
    });

    it('stops reading a body without content-length once it is over 4 MB, and cancels it', async () => {
      const { stream, record } = streamedBody();
      const { res, fetched } = await forward('/.creator/llm/api/x', { method: 'POST', headers: OCTETS, body: stream });

      await assertRefusal(res, 413);
      assert.ok(record.reads <= 5, `read ${record.reads} times`);
      assert.strictEqual(record.cancelled, true);
      assert.strictEqual(fetched.length, 0);
    });

    it('is passed on whole when it is exactly 4 MB and says so', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        method: 'POST', headers: { ...OCTETS, 'content-length': String(LIMIT) }, body: new Uint8Array(LIMIT).fill(7),
      });

      assert.strictEqual(res.status, 200);
      const sent = await sentBytes(fetched);
      assert.strictEqual(sent.byteLength, LIMIT);
      assert.strictEqual(sent[0], 7);
      assert.strictEqual(sent[LIMIT - 1], 7);
    });

    it('is passed on whole when it is exactly 4 MB in chunks without content-length', async () => {
      const { stream } = streamedBody({ chunks: 4 });
      const { res, fetched } = await forward('/.creator/llm/api/x', { method: 'POST', headers: OCTETS, body: stream });

      assert.strictEqual(res.status, 200);
      const sent = await sentBytes(fetched);
      assert.strictEqual(sent.byteLength, LIMIT);
      assert.strictEqual(sent[LIMIT - 1], 7);
    });

    it('is passed on as nothing when the POST has none', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', { method: 'POST' });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(fetched.length, 1);
      assert.strictEqual((await sentBytes(fetched)).byteLength, 0);
    });

    [
      ['without content-length', {}],
      ['with a content-length', { 'content-length': '5' }],
    ].forEach(([title, length]) => {
      it(`is refused with 408 when it does not arrive in time, ${title}, and the reading stops`, async () => {
        const { stream, record } = streamedBody({ stalls: true });
        const { res, fetched } = await forward('/.creator/llm/api/x', {
          method: 'POST', headers: { ...OCTETS, ...length }, body: stream, bodyTimeoutMs: 20,
        });

        await assertRefusal(res, 408);
        assert.strictEqual(record.cancelled, true);
        assert.strictEqual(fetched.length, 0);
      });
    });

    // the limit is on the whole body, not on the wait for each chunk
    it('is refused with 408 when it keeps arriving, a little at a time, past the limit', async () => {
      let cancelled = false;
      let sent = 0;
      const drip = new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => {
            setTimeout(resolve, 5);
          });
          sent += 1;
          if (sent > 60) controller.close();
          else controller.enqueue(new Uint8Array([7]));
        },
        cancel() {
          cancelled = true;
        },
      }, { highWaterMark: 0 });

      const { res, fetched } = await forward('/.creator/llm/api/x', {
        method: 'POST', headers: OCTETS, body: drip, bodyTimeoutMs: 40,
      });

      await assertRefusal(res, 408);
      assert.strictEqual(cancelled, true);
      assert.strictEqual(fetched.length, 0);
    });

    // a declared length reserves nothing before bytes arrive
    it('reserves no memory on the word of its content-length', async () => {
      const { stream } = streamedBody({ stalls: true });
      const { result: { res, fetched }, lengths } = await largeAllocations(() => forward('/.creator/llm/api/x', {
        method: 'POST', headers: { ...OCTETS, 'content-length': String(LIMIT) }, body: stream, bodyTimeoutMs: 20,
      }));

      await assertRefusal(res, 408);
      assert.deepStrictEqual(lengths, []);
      assert.strictEqual(fetched.length, 0);
    });

    // when the time is up the reading is cancelled, and the runtimes end the waiting read
    // differently
    [
      ['rejects, as in Workers', true],
      ['resolves as done, as in Node', false],
    ].forEach(([how, rejectsOnCancel]) => {
      it(`is refused with 408 when it does not arrive in time and the waiting read ${how}`, async () => {
        const { reader, record } = waitingReader({ rejectsOnCancel });
        const { res, fetched } = await forward('/.creator/llm/api/x', {
          method: 'POST', headers: OCTETS, reader, bodyTimeoutMs: 20,
        });

        await assertRefusal(res, 408);
        assert.strictEqual(record.cancelled, true);
        assert.strictEqual(fetched.length, 0);
      });
    });

    it('is refused with 400 when it breaks off after its first chunk, and the reading is released', async () => {
      let pulls = 0;
      const stream = new ReadableStream({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) controller.enqueue(new Uint8Array([7]));
          else controller.error(new Error('the client went away'));
        },
      }, { highWaterMark: 0 });

      const { res, fetched } = await forward('/.creator/llm/api/x', { method: 'POST', headers: OCTETS, body: stream });

      await assertRefusal(res, 400);
      assert.strictEqual(pulls, 2);
      assert.strictEqual(stream.locked, false);
      assert.strictEqual(fetched.length, 0);
    });
  });

  describe('a request with sec-fetch-site: same-origin, or without it and with no other origin', () => {
    [
      ['sec-fetch-site: same-origin', { 'sec-fetch-site': 'same-origin', origin: PAGE }],
      ['our own origin and no sec-fetch-site', { origin: PAGE }],
      ['neither header, with the token in authorization', {}],
      // the overlay's script, its fetches and event streams, and its images
      ['sec-fetch-dest: script', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' }],
      ['sec-fetch-dest: empty', {
        'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: PAGE,
      }],
      ['sec-fetch-dest: image', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' }],
    ].forEach(([title, headers]) => {
      it(`is passed on with ${title}`, async () => {
        const { res, fetched } = await forward('/.creator/llm/api/x', { headers: { ...AUTH, ...headers } });

        assert.strictEqual(res.status, 200);
        assert.strictEqual(fetched.length, 1);
      });
    });
  });

  describe('where it goes', () => {
    [
      [SERVICE, '/.creator/llm/overlay.js', 'http://localhost:4330/overlay.js'],
      [`${SERVICE}/`, '/.creator/llm/api/pages?url=https%3A%2F%2Fx%2F&n=1', 'http://localhost:4330/api/pages?url=https%3A%2F%2Fx%2F&n=1'],
      [`${SERVICE}/v1`, '/.creator/llm/api/x?q=1', 'http://localhost:4330/v1/api/x?q=1'],
      [`${SERVICE}/v1/`, '/.creator/llm/api/x?q=1', 'http://localhost:4330/v1/api/x?q=1'],
      [`${SERVICE}/v1`, '/.creator/llm/', 'http://localhost:4330/v1/'],
      ['https://creator.example/base', '/.creator/llm/api/pages/caf%C3%A9%20menu', 'https://creator.example/base/api/pages/caf%C3%A9%20menu'],
      [SERVICE, '/.creator/llm/api/x/', 'http://localhost:4330/api/x/'],
      [SERVICE, '/.creator/llm/api/v1.2/a..b', 'http://localhost:4330/api/v1.2/a..b'],
    ].forEach(([setting, path, expected]) => {
      it(`sends a GET of ${path} to ${expected} with the service at ${setting}`, async () => {
        const { fetched } = await forward(path, {
          env: { CREATOR_LLM: setting, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: '*' },
        });

        assert.strictEqual(fetched.length, 1);
        assert.strictEqual(fetched[0].request.method, 'GET');
        assert.strictEqual(fetched[0].request.url, expected);
      });
    });

    it('sends a POST with its body and its query', async () => {
      const { fetched } = await forward('/.creator/llm/api/chat?session=1', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: '{"say":"make it blue"}',
        env: { CREATOR_LLM: `${SERVICE}/v1`, CREATOR_LLM_SECRET: SECRET, CREATOR_SITES: '*' },
      });

      assert.strictEqual(fetched[0].request.method, 'POST');
      assert.strictEqual(fetched[0].request.url, 'http://localhost:4330/v1/api/chat?session=1');
      assert.strictEqual(await fetched[0].request.text(), '{"say":"make it blue"}');
    });

    it('removes every sls parameter and leaves every other query part in its order', async () => {
      const { fetched } = await forward('/.creator/llm/api/chat?first=1&sls=one&encoded=%2F&sls&last=3');

      assert.strictEqual(
        fetched[0].request.url,
        'http://localhost:4330/api/chat?first=1&encoded=%2F&last=3',
      );
    });

    it('takes the path after /{org}/{site} on localhost', async () => {
      const { fetched } = await forward('/org/site/.creator/llm/api/x?q=1', { origin: 'https://localhost:4712' });

      assert.strictEqual(fetched[0].request.url, 'http://localhost:4330/api/x?q=1');
    });

    it('does not follow a redirect', async () => {
      const { fetched } = await forward('/.creator/llm/api/x');

      assert.strictEqual(fetched[0].init.redirect, 'manual');
    });

    // cf.cacheTtlByStatus gives every status a negative time
    ['GET', 'POST'].forEach((method) => {
      it(`asks the runtime not to cache a ${method}`, async () => {
        const { fetched } = await forward('/.creator/llm/api/x', { method, body: method === 'POST' ? '{}' : undefined });

        assert.deepStrictEqual(fetched[0].init.cf, { cacheTtlByStatus: { '100-599': -1 } });
      });
    });
  });

  describe('what is sent', () => {
    const sentHeaders = (fetched) => Object.fromEntries(fetched[0].request.headers);

    it('sets the token and forwarding secret, passes the allowed page headers, and nothing else', async () => {
      const { fetched } = await forward('/.creator/llm/api/x', {
        method: 'POST',
        body: '{}',
        headers: {
          authorization: 'Bearer from-header',
          accept: 'text/event-stream',
          'content-type': 'application/json',
          cookie: '__Host-auth_token=from-cookie; site_token=s; other=o',
          'x-sl-confirmed': '1',
          'x-sl-forwarded': 'from-the-page',
          'x-sl-session': 'from-the-page',
          origin: PAGE,
          referer: `${PAGE}/products/?creator`,
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'cors',
          'x-site-token': 'token site',
          'x-forwarded-for': '203.0.113.1',
          'cf-connecting-ip': '203.0.113.1',
          'user-agent': 'browser',
          'x-custom': 'custom',
        },
      });

      assert.deepStrictEqual(sentHeaders(fetched), {
        accept: 'text/event-stream',
        authorization: 'Bearer from-header',
        'content-type': 'application/json',
        'x-sl-confirmed': '1',
        'x-sl-forwarded': SECRET,
      });
      assert.strictEqual(
        fetched[0].request.headers.get('x-sl-forwarded'),
        SECRET,
        'the service secret replaces the value from the page',
      );
    });

    it('passes the joined value when the page sends x-sl-confirmed twice', async () => {
      const headers = new Headers(AUTH);
      headers.append('x-sl-confirmed', 'first');
      headers.append('x-sl-confirmed', 'second');

      const { fetched } = await forward('/.creator/llm/api/x', { headers });

      assert.strictEqual(fetched[0].request.headers.get('x-sl-confirmed'), 'first, second');
      assert.notStrictEqual(fetched[0].request.headers.get('x-sl-confirmed'), '1');
    });

    it('sends the token from the __Host-auth_token cookie and the secret, but no cookie or confirmation', async () => {
      const { fetched } = await forward('/.creator/llm/api/x', {
        headers: {
          cookie: 'site_token=s; __Host-auth_token=from-cookie',
          'sec-fetch-site': 'same-origin',
          'x-sl-session': 'from-the-page',
        },
      });

      assert.deepStrictEqual(sentHeaders(fetched), {
        authorization: 'Bearer from-cookie',
        'x-sl-forwarded': SECRET,
      });
    });
  });

  describe('what comes back', () => {
    it('carries the status, the body and content-type, and of its own headers no other', async () => {
      const { res } = await forward('/.creator/llm/api/x', {
        service: () => new Response('{"id":1}', {
          status: 201,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'public, max-age=86400',
            vary: 'accept-encoding',
            'content-encoding': 'br',
            'content-security-policy': "default-src 'none'",
            'x-content-type-options': 'none',
            'cross-origin-resource-policy': 'cross-origin',
            'set-cookie': 'session=s; Path=/',
            'access-control-allow-origin': '*',
            'access-control-allow-credentials': 'true',
            'x-powered-by': 'service',
            'x-service-secret': SECRET,
          },
        }),
      });

      assert.strictEqual(res.status, 201);
      assert.deepStrictEqual(Object.fromEntries(res.headers), {
        'content-type': 'application/json; charset=utf-8',
        ...ANSWER_HEADERS,
      });
      assert.strictEqual(await res.text(), '{"id":1}');
    });

    it('puts the secret in neither a refusal nor its headers', async () => {
      const { res } = await forward('/.creator/llm/api/x', {
        headers: { 'sec-fetch-site': 'same-origin' },
      });

      assert.strictEqual(res.status, 401);
      const body = await res.text();
      assert.ok(!body.includes(SECRET));
      assert.ok(!JSON.stringify(Object.fromEntries(res.headers)).includes(SECRET));
    });

    it('carries cache-control: no-store when the service sends no cache-control', async () => {
      const { res } = await forward('/.creator/llm/overlay.js', {
        service: () => new Response('/* overlay */', { headers: { 'content-type': 'text/javascript' } }),
      });

      assert.deepStrictEqual(Object.fromEntries(res.headers), { 'content-type': 'text/javascript', ...ANSWER_HEADERS });
    });

    it('carries no content-type when the service sends none', async () => {
      const { res } = await forward('/.creator/llm/api/x', { service: () => new Response(null, { status: 204 }) });

      assert.strictEqual(res.status, 204);
      assert.deepStrictEqual(Object.fromEntries(res.headers), ANSWER_HEADERS);
    });

    [400, 401, 404, 429, 500, 503].forEach((status) => {
      it(`passes a ${status} of the service on as it is`, async () => {
        const { res } = await forward('/.creator/llm/api/x', {
          service: () => new Response('{"error":"from the service"}', { status, headers: { 'content-type': 'application/json' } }),
        });

        assert.strictEqual(res.status, status);
        assert.strictEqual(await res.text(), '{"error":"from the service"}');
      });
    });

    [300, 301, 302, 303, 304, 307, 308].forEach((status) => {
      it(`answers a ${status} of the service with 502`, async () => {
        const { res } = await forward('/.creator/llm/api/x', {
          service: () => new Response(null, { status, headers: { location: 'https://other.host/x' } }),
        });

        await assertRefusal(res, 502);
        assert.strictEqual(res.headers.get('location'), null);
      });
    });

    it('answers an opaque redirect with 502', async () => {
      const { res } = await forward('/.creator/llm/api/x', {
        service: () => ({
          type: 'opaqueredirect', status: 0, headers: new Headers(), body: null,
        }),
      });

      await assertRefusal(res, 502);
    });

    it('answers 502 when the service cannot be reached', async () => {
      const warnings = [];
      const { warn } = console;
      console.warn = (message) => warnings.push(message);
      try {
        const { res } = await forward('/.creator/llm/api/x', {
          service: () => { throw new TypeError('fetch failed'); },
        });

        const body = await assertRefusal(res, 502);
        assert.ok(!JSON.stringify(body).includes(SECRET));
        assert.ok(!JSON.stringify(Object.fromEntries(res.headers)).includes(SECRET));
      } finally {
        console.warn = warn;
      }
      assert.strictEqual(warnings.length, 1);
      assert.ok(!warnings[0].includes(SECRET));
    });
  });

  describe('the time the service has to answer', () => {
    it('answers 502 when the headers do not come within the limit, and cancels the request', async () => {
      const { res, fetched } = await forward('/.creator/llm/api/x', {
        headersTimeoutMs: 20,
        service: () => new Promise(() => {}),
      });

      await assertRefusal(res, 502);
      assert.strictEqual(fetched[0].init.signal.aborted, true);
    });

    it('does not cut an answer whose headers came in time and whose body takes longer', async () => {
      const encoder = new TextEncoder();
      const { res, fetched } = await forward('/.creator/llm/api/stream', {
        headersTimeoutMs: 20,
        service: (request, init) => {
          const body = new ReadableStream({
            start(controller) {
              // a real fetch errors the body when its signal aborts
              init.signal?.addEventListener('abort', () => controller.error(init.signal.reason));
              controller.enqueue(encoder.encode('data: one\n\n'));
              setTimeout(() => {
                controller.enqueue(encoder.encode('data: two\n\n'));
                controller.close();
              }, 80);
            },
          });
          return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
        },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'data: one\n\ndata: two\n\n');
      assert.strictEqual(fetched[0].init.signal.aborted, false);
    });
  });

  describe('a streamed answer', () => {
    it('hands the page each chunk when the service sends it', async () => {
      const encoder = new TextEncoder();
      let feed;
      const { res } = await forward('/.creator/llm/api/stream', {
        service: () => new Response(new ReadableStream({
          start(controller) {
            feed = controller;
          },
        }), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } }),
      });

      assert.strictEqual(res.headers.get('content-type'), 'text/event-stream');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      feed.enqueue(encoder.encode('data: first\n\n'));
      const first = await reader.read();
      assert.strictEqual(decoder.decode(first.value), 'data: first\n\n');

      feed.enqueue(encoder.encode('data: second\n\n'));
      feed.close();
      const second = await reader.read();
      assert.strictEqual(decoder.decode(second.value), 'data: second\n\n');
      assert.strictEqual((await reader.read()).done, true);
    });
  });
});
