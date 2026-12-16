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

const {
  startLogin, confirmLogin, beginLogin, relayAck, siteAck, logout, loginPrompt,
} = await import('../../src/routes/login.js');
const { signState, hashNonce, pkceChallenge } = await import('../../src/utils/login-state.js');
const { getDaCtx } = await import('../../src/utils/daCtx.js');

const SITE = 'main--site--org.preview.da.live';
const LOGIN = 'login.preview.da.live';
const env = {
  IMS_HOST: 'https://ims.example',
  IMS_CLIENT_ID: 'darkalley',
  IMS_CLIENT_SECRET: 'shh',
  IMS_SCOPE: 'AdobeID,openid',
  LOGIN_HOST: LOGIN,
  LOGIN_SITE_SUFFIX: '.preview.da.live',
  LOGIN_STATE_SIGN_SECRET: 'secret',
  AEM_API: 'https://api.aem.live',
};

const NONCE_PREFIX = '__Host-login_nonce_';
const nonceSetCookie = (res) => res.headers.getSetCookie().find((c) => c.startsWith(NONCE_PREFIX));
const nonceFrom = (res) => nonceSetCookie(res).split(';')[0].split('=')[1];
// the Cookie header a browser sends back for the nonce cookie of a login
const nonceCookieOf = async (nonce) => `${NONCE_PREFIX}${(await hashNonce(nonce)).slice(0, 16)}=${nonce}`;
const statePayload = (state) => JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString());

let calls;
const stubFetch = (handlers) => {
  calls = [];
  globalThis.fetch = async (input, init) => {
    const url = input.toString();
    calls.push({ url, init });
    const handler = handlers.find(([prefix]) => url.startsWith(prefix));
    return handler[1]();
  };
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

// what a browser sends when the user clicks Continue on the login host's confirm page
const confirmedHeaders = (e = env) => ({ 'Sec-Fetch-Site': 'same-origin', Origin: `https://${e.LOGIN_HOST}` });
const beginReq = (fields, headers = confirmedHeaders(), e = env) => new Request(
  `https://${e.LOGIN_HOST}/.login`,
  { method: 'POST', body: new URLSearchParams(fields), headers },
);

async function start(path = '/docs/page?x=1', { host = SITE, e = env } = {}) {
  const req = beginReq({ h: host, path }, confirmedHeaders(e), e);
  const res = await beginLogin({ req, env: e });
  const authorize = new URL(res.headers.get('Location'));
  return {
    res, authorize, nonce: nonceFrom(res), state: authorize.searchParams.get('state'),
  };
}

// the POST the login host's handoff page makes to the site; null leaves a field or Origin out
async function ack({
  token = 'a.b.c', path = '/docs/page?x=1', origin = `https://${LOGIN}`, host = SITE, cookies, e = env,
} = {}) {
  const headers = {};
  if (origin !== null) headers.Origin = origin;
  if (cookies) headers.Cookie = cookies;
  const fields = {};
  if (token !== null) fields.token = token;
  if (path !== null) fields.path = path;
  const req = new Request(`https://${host}/.login/ack`, {
    method: 'POST', body: new URLSearchParams(fields), headers,
  });
  return siteAck({ req, env: e, daCtx: getDaCtx(req) });
}

describe('login', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  describe('startLogin', () => {
    const begin = (path) => startLogin({
      req: new Request(`https://${SITE}/.login${path === undefined ? '' : `?path=${encodeURIComponent(path)}`}`), env,
    });

    it('sends the browser to the login host with the site and a safe path', async () => {
      const res = await begin('/docs/page?x=1');

      assert.strictEqual(res.status, 302);
      assert.strictEqual(
        res.headers.get('Location'),
        `https://${LOGIN}/.login?h=${SITE}&path=%2Fdocs%2Fpage%3Fx%3D1`,
      );
      assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
    });

    it('sets no cookie on the site', async () => {
      assert.deepStrictEqual((await begin('/docs/page')).headers.getSetCookie(), []);
    });

    it('drops a return path that leaves the site or goes to /.logout', async () => {
      for (const path of ['//evil.example', '/.logout', null]) {
        // eslint-disable-next-line no-await-in-loop
        const to = new URL((await begin(path)).headers.get('Location'));
        assert.strictEqual(to.searchParams.get('path'), '/', path);
      }
    });

    it('is not offered on hosts outside the login suffix', async () => {
      const res = await startLogin({ req: new Request('https://main--site--org.ue.da.live/.login'), env });
      assert.strictEqual(res.status, 404);
    });
  });

  describe('confirmLogin', () => {
    const confirm = (query) => confirmLogin({ req: new Request(`https://${LOGIN}/.login?${query}`), env });

    it('names the site and asks to continue, on a page that cannot be framed', async () => {
      const res = await confirm(`h=${SITE}&path=%2Fdocs%2Fpage`);

      assert.strictEqual(res.status, 200);
      const body = await res.text();
      assert.ok(body.includes(`Sign in to ${SITE}?`), body);
      assert.ok(body.includes('<form method="POST" action="/.login">'), body);
      assert.ok(body.includes(`name="h" value="${SITE}"`), body);
      assert.ok(body.includes('name="path" value="/docs/page"'), body);
      assert.ok(body.includes(`href="https://${SITE}/"`), body);
      assert.strictEqual(res.headers.get('X-Frame-Options'), 'DENY');
      assert.ok(res.headers.get('Content-Security-Policy').includes("frame-ancestors 'none'"));
      assert.ok(res.headers.get('Content-Security-Policy').includes("default-src 'none'"));
      assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
      assert.deepStrictEqual(res.headers.getSetCookie(), []);
    });

    it('keeps Continue disabled until a script enables it after a delay', async () => {
      const res = await confirm(`h=${SITE}`);
      const body = await res.text();
      const csp = res.headers.get('Content-Security-Policy');

      assert.ok(body.includes('<button id="continue" type="submit" disabled hidden>Continue</button>'), body);
      const nonce = csp.match(/script-src 'nonce-([^']+)'/)?.[1];
      assert.ok(nonce, csp);
      assert.ok(body.includes(`<script nonce="${nonce}">`), body);
      assert.ok(body.includes('setTimeout(() => { b.disabled = false; }, 500)'), body);
      assert.ok(body.includes('addEventListener("blur", off)'), body);
      assert.ok(body.includes('"visibilitychange", arm'), body);
      assert.ok(!csp.includes('form-action'), csp);
    });

    // a sandboxed frame without scripts would render <noscript> and skip the delay
    it('offers no Continue that works without the script', async () => {
      const body = await (await confirm(`h=${SITE}`)).text();
      assert.ok(!body.includes('<noscript>'), body);
      assert.strictEqual(body.split('<button').length, 2, body);
    });

    it('uses a new script nonce for every page', async () => {
      const csp1 = (await confirm(`h=${SITE}`)).headers.get('Content-Security-Policy');
      const csp2 = (await confirm(`h=${SITE}`)).headers.get('Content-Security-Policy');
      assert.notStrictEqual(csp1, csp2);
    });

    // with no-referrer a browser sends Origin: null on the Continue post, and beginLogin refuses it
    it('keeps the Origin header on the Continue post, without a referrer for other sites', async () => {
      const res = await confirm(`h=${SITE}`);

      assert.strictEqual(res.headers.get('Referrer-Policy'), 'same-origin');
    });

    it('escapes the return path', async () => {
      const body = await (await confirm(`h=${SITE}&path=${encodeURIComponent('/a"><script>x</script>')}`)).text();
      assert.ok(!body.includes('<script>'), body);
    });

    it('drops a return path that leaves the site', async () => {
      const body = await (await confirm(`h=${SITE}&path=%2F%2Fevil.example`)).text();
      assert.ok(body.includes('name="path" value="/"'), body);
    });

    it('refuses a host that is not a site', async () => {
      for (const h of ['evil.example', LOGIN, 'main--site--org.ue.da.live', '']) {
        // eslint-disable-next-line no-await-in-loop
        const res = await confirm(`h=${encodeURIComponent(h)}`);
        assert.strictEqual(res.status, 400, h);
      }
      assert.strictEqual((await confirm('')).status, 400);
    });
  });

  describe('beginLogin', () => {
    it('sends the browser to IMS with a fixed redirect URI and PKCE', async () => {
      const { res, authorize } = await start();

      assert.strictEqual(res.status, 303);
      assert.strictEqual(authorize.origin + authorize.pathname, 'https://ims.example/ims/authorize/v2');
      const q = authorize.searchParams;
      assert.strictEqual(q.get('client_id'), 'darkalley');
      assert.strictEqual(q.get('redirect_uri'), `https://${LOGIN}/.login/ack`);
      assert.strictEqual(q.get('response_type'), 'code');
      assert.strictEqual(q.get('scope'), 'AdobeID,openid');
      assert.strictEqual(q.get('code_challenge_method'), 'S256');
      assert.ok(q.get('code_challenge'));
      assert.strictEqual(q.get('resource'), 'org/site');
      assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
    });

    it('asks IMS for the same org/site audience on every branch', async () => {
      const { authorize } = await start('/', { host: 'feat--site--org.preview.da.live' });
      assert.deepStrictEqual(authorize.searchParams.getAll('resource'), ['org/site']);
    });

    it('sets a short-lived __Host- nonce cookie that no preview site can replace', async () => {
      const { res, nonce } = await start();

      assert.match(
        nonceSetCookie(res),
        /^__Host-login_nonce_[A-Za-z0-9_-]{16}=[0-9a-f-]{36}; Secure; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/,
      );
      assert.ok(nonceSetCookie(res).startsWith(await nonceCookieOf(nonce)));
      assert.strictEqual(res.headers.getSetCookie().length, 1);
    });

    it('does not put the nonce itself in the state', async () => {
      const { nonce, state } = await start();

      const payload = statePayload(state);
      assert.strictEqual(payload.h, SITE);
      assert.strictEqual(payload.p, '/docs/page?x=1');
      assert.strictEqual(payload.n, await hashNonce(nonce));
      assert.ok(!state.includes(nonce));
    });

    it('drops a return path that leaves the site or goes to /.logout', async () => {
      assert.strictEqual(statePayload((await start('//evil.example')).state).p, '/');
      assert.strictEqual(statePayload((await start('/.logout')).state).p, '/');
    });

    // a form on another site, auto-submitted, would otherwise skip the confirm click
    it('refuses unless the confirm page itself sent the request', async () => {
      for (const fetchSite of [undefined, 'same-site', 'cross-site', 'none']) {
        const headers = { Origin: `https://${LOGIN}` };
        if (fetchSite) headers['Sec-Fetch-Site'] = fetchSite;
        // eslint-disable-next-line no-await-in-loop
        const res = await beginLogin({ req: beginReq({ h: SITE, path: '/' }, headers), env });
        assert.strictEqual(res.status, 403, fetchSite);
        assert.deepStrictEqual(res.headers.getSetCookie(), [], fetchSite);
        assert.strictEqual(res.headers.get('Location'), null, fetchSite);
      }
    });

    it('refuses a foreign Origin', async () => {
      for (const origin of ['https://main--evil--attacker.preview.da.live', 'null', undefined]) {
        const headers = { 'Sec-Fetch-Site': 'same-origin' };
        if (origin) headers.Origin = origin;
        // eslint-disable-next-line no-await-in-loop
        const res = await beginLogin({ req: beginReq({ h: SITE, path: '/' }, headers), env });
        assert.strictEqual(res.status, 403, origin);
        assert.deepStrictEqual(res.headers.getSetCookie(), [], origin);
      }
    });

    it('refuses a host that is not a site', async () => {
      for (const h of ['evil.example', LOGIN, '']) {
        // eslint-disable-next-line no-await-in-loop
        const res = await beginLogin({ req: beginReq({ h, path: '/' }), env });
        assert.strictEqual(res.status, 400, h);
        assert.deepStrictEqual(res.headers.getSetCookie(), [], h);
      }
      const noForm = new Request(`https://${LOGIN}/.login`, { method: 'POST', headers: confirmedHeaders() });
      assert.strictEqual((await beginLogin({ req: noForm, env })).status, 400);
    });
  });

  describe('relayAck', () => {
    const imsTokens = () => json({ access_token: 'a.b.c', expires_in: 3599, token_type: 'bearer' });

    async function relay({
      state, code = 'thecode', error, cookies, e = env,
    }) {
      const url = new URL(`https://${e.LOGIN_HOST}/.login/ack`);
      if (code) url.searchParams.set('code', code);
      if (error) url.searchParams.set('error', error);
      if (state !== undefined) url.searchParams.set('state', state);
      const req = new Request(url, { headers: cookies ? { Cookie: cookies } : {} });
      return relayAck({ req, env: e });
    }

    const handoffForm = (html) => ({
      action: html.match(/<form method="POST" action="([^"]*)"/)?.[1],
      fields: Object.fromEntries([...html.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]])),
    });

    const quietly = async (fn) => {
      const { warn, error } = console;
      console.warn = () => {};
      console.error = () => {};
      try {
        return await fn();
      } finally {
        console.warn = warn;
        console.error = error;
      }
    };

    it('redeems the code on the login host with the verifier from its nonce cookie', async () => {
      stubFetch([['https://ims.example/ims/token/v3', imsTokens]]);
      const { nonce, state, authorize } = await start();

      await relay({ state, cookies: `other=1; ${await nonceCookieOf(nonce)}` });

      assert.strictEqual(calls.length, 1);
      const body = new URLSearchParams(calls[0].init.body.toString());
      assert.strictEqual(body.get('grant_type'), 'authorization_code');
      assert.strictEqual(body.get('code'), 'thecode');
      assert.strictEqual(body.get('client_id'), 'darkalley');
      assert.strictEqual(body.get('redirect_uri'), `https://${LOGIN}/.login/ack`);
      assert.strictEqual(body.get('client_secret'), 'shh');
      assert.strictEqual(
        await pkceChallenge(body.get('code_verifier')),
        authorize.searchParams.get('code_challenge'),
      );
    });

    it('answers with a page that posts the token to the site and carries it in no URL', async () => {
      stubFetch([['https://ims.example/', imsTokens]]);
      const { nonce, state } = await start();

      const res = await relay({ state, cookies: await nonceCookieOf(nonce) });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('Location'), null);
      const html = await res.text();
      const { action, fields } = handoffForm(html);
      assert.strictEqual(action, `https://${SITE}/.login/ack`);
      assert.deepStrictEqual(fields, { token: 'a.b.c', path: '/docs/page?x=1' });
      assert.ok(html.includes('document.forms[0].submit()'));
      assert.ok(!html.includes('<noscript>'), html);
    });

    it('keeps the Origin header on the post and cannot be framed', async () => {
      stubFetch([['https://ims.example/', imsTokens]]);
      const { nonce, state } = await start();

      const res = await relay({ state, cookies: await nonceCookieOf(nonce) });

      assert.strictEqual(res.headers.get('Referrer-Policy'), 'strict-origin');
      assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
      assert.strictEqual(res.headers.get('X-Frame-Options'), 'DENY');
      const csp = res.headers.get('Content-Security-Policy');
      assert.ok(csp.includes("default-src 'none'"), csp);
      assert.ok(csp.includes(`form-action https://${SITE}`), csp);
      assert.ok(csp.includes("frame-ancestors 'none'"), csp);
      const scriptNonce = csp.match(/script-src 'nonce-([^']+)'/)[1];
      assert.ok((await res.text()).includes(`<script nonce="${scriptNonce}">`));
    });

    it('expires the nonce cookie, so the login cannot be finished twice', async () => {
      stubFetch([['https://ims.example/', imsTokens]]);
      const { nonce, state } = await start();

      const res = await relay({ state, cookies: await nonceCookieOf(nonce) });

      const [cleared, ...rest] = res.headers.getSetCookie();
      assert.deepStrictEqual(rest, []);
      assert.ok(cleared.startsWith(`${(await nonceCookieOf(nonce)).split('=')[0]}=; `));
      assert.match(cleared, /Path=\/;.*Max-Age=0$/);
    });

    // an attacker who starts a login keeps its state and pops it in the victim's browser
    it('refuses a login started in another browser and never calls IMS', async () => {
      stubFetch([]);
      const { state, nonce } = await start();
      const { nonce: other } = await start();
      const otherName = (await nonceCookieOf(other)).split('=')[0];

      for (const cookies of [undefined, await nonceCookieOf(other), `${otherName}=${nonce}`]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await relay({ state, cookies });
        assert.strictEqual(res.status, 403, cookies);
        // eslint-disable-next-line no-await-in-loop
        assert.ok(!(await res.text()).includes('thecode'), cookies);
      }
      assert.strictEqual(calls.length, 0);
    });

    // only spaces and tabs may precede a cookie name; the browser keeps "\u00a0name" distinct
    it('does not read a nonce cookie whose name follows a no-break space', async () => {
      stubFetch([]);
      const { state, nonce } = await start();

      const res = await relay({ state, cookies: `other=1;\u00a0${await nonceCookieOf(nonce)}` });

      assert.strictEqual(res.status, 403);
      assert.strictEqual(calls.length, 0);
    });

    it('lets two tabs sign in at the same time', async () => {
      stubFetch([['https://ims.example/', imsTokens]]);
      const first = await start('/first');
      const second = await start('/second');
      const cookies = `${await nonceCookieOf(first.nonce)}; ${await nonceCookieOf(second.nonce)}`;

      const secondDone = handoffForm(await (await relay({ state: second.state, cookies })).text());
      const firstDone = handoffForm(await (await relay({ state: first.state, cookies })).text());

      assert.strictEqual(secondDone.fields.path, '/second');
      assert.strictEqual(firstDone.fields.path, '/first');
    });

    it('refuses a forged or missing state', async () => {
      const state = await signState('not-the-secret', {
        h: SITE, p: '/', n: 'x', e: Date.now() + 60_000,
      });

      assert.strictEqual((await relay({ state })).status, 400);
      assert.strictEqual((await relay({})).status, 400);
    });

    it('refuses a host that is not a site, even with a valid signature', async () => {
      const state = await signState(env.LOGIN_STATE_SIGN_SECRET, {
        h: 'evil.example', p: '/', n: 'x', e: Date.now() + 60_000,
      });

      const res = await relay({ state });

      assert.strictEqual(res.status, 400);
      assert.ok(!(await res.text()).includes('evil.example'));
    });

    it('reports an IMS error with a link to retry on the site', async () => {
      stubFetch([]);
      const { state, nonce } = await start();

      const res = await relay({
        state, code: null, error: 'access_denied', cookies: await nonceCookieOf(nonce),
      });

      assert.strictEqual(res.status, 403);
      assert.ok((await res.text()).includes(`href="https://${SITE}/.login?path=%2Fdocs%2Fpage%3Fx%3D1"`));
      assert.match(nonceSetCookie(res), /Max-Age=0$/);
      assert.strictEqual(calls.length, 0);
    });

    it('answers 400 when the response carries no code', async () => {
      stubFetch([]);
      const { state, nonce } = await start();

      const res = await relay({ state, code: null, cookies: await nonceCookieOf(nonce) });

      assert.strictEqual(res.status, 400);
      assert.strictEqual(calls.length, 0);
    });

    it('answers 502 and hands nothing to the site when IMS refuses the code', async () => {
      stubFetch([['https://ims.example/', () => json({ error: 'invalid_grant' }, 400)]]);
      const { state, nonce } = await start();
      const cookies = await nonceCookieOf(nonce);

      const res = await quietly(() => relay({ state, cookies }));

      assert.strictEqual(res.status, 502);
      assert.strictEqual(handoffForm(await res.text()).action, undefined);
      assert.match(nonceSetCookie(res), /Max-Age=0$/);
    });

    it('escapes the token and path in the page', async () => {
      stubFetch([['https://ims.example/', () => json({ access_token: 'a"><script>x' })]]);
      const { state, nonce } = await start('/a"><b>');

      const html = await (await relay({ state, cookies: await nonceCookieOf(nonce) })).text();

      assert.ok(!html.includes('"><b>'), html);
      assert.ok(!html.includes('"><script>'), html);
      assert.strictEqual(handoffForm(html).fields.token, 'ascriptx');
    });
  });

  describe('logout', () => {
    const signOut = (path, headers = {}) => logout({
      req: new Request(`https://${SITE}/.logout${path === undefined ? '' : `?path=${encodeURIComponent(path)}`}`, { headers }),
      env,
    });

    it('expires the login cookies and the partitioned gimme_cookie ones', async () => {
      const res = await signOut('/docs/page');

      assert.strictEqual(res.status, 302);
      assert.strictEqual(res.headers.get('Location'), `https://${SITE}/docs/page`);
      assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
      assert.deepStrictEqual(res.headers.getSetCookie(), [
        '__Host-auth_token=; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
        '__Host-auth_token=; Secure; Path=/; HttpOnly; SameSite=None; Partitioned; Max-Age=0',
        '__Host-site_token=; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
        '__Host-site_token=; Secure; Path=/; HttpOnly; SameSite=None; Partitioned; Max-Age=0',
        'auth_token=; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
        'auth_token=; Secure; Path=/; HttpOnly; SameSite=None; Partitioned; Max-Age=0',
        'site_token=; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
        'site_token=; Secure; Path=/; HttpOnly; SameSite=None; Partitioned; Max-Age=0',
      ]);
    });

    it('returns to the site root when the path is missing or leaves the site', async () => {
      assert.strictEqual((await signOut()).headers.get('Location'), `https://${SITE}/`);
      assert.strictEqual((await signOut('//evil.example')).headers.get('Location'), `https://${SITE}/`);
    });

    it('signs out when the request comes from the site itself or is typed', async () => {
      for (const site of ['same-origin', 'none', undefined]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await signOut('/docs/page', site ? { 'Sec-Fetch-Site': site } : {});
        assert.strictEqual(res.status, 302, site);
        assert.strictEqual(res.headers.getSetCookie().length, 8, site);
      }
    });

    it('asks for confirmation instead of signing out when another site sends the user', async () => {
      for (const site of ['same-site', 'cross-site']) {
        // eslint-disable-next-line no-await-in-loop
        const res = await signOut('/docs/page', { 'Sec-Fetch-Site': site });
        assert.strictEqual(res.status, 200, site);
        assert.deepStrictEqual(res.headers.getSetCookie(), [], site);
        assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
        assert.strictEqual(res.headers.get('X-Frame-Options'), 'DENY');
        assert.ok(res.headers.get('Content-Security-Policy').includes("frame-ancestors 'none'"));
        // eslint-disable-next-line no-await-in-loop
        assert.ok((await res.text()).includes('href="/.logout?path=%2Fdocs%2Fpage"'), site);
      }
    });

    it('keeps an unsafe return path out of the confirm link', async () => {
      const body = await (await signOut('//evil.example', { 'Sec-Fetch-Site': 'cross-site' })).text();
      assert.ok(body.includes('href="/.logout?path=%2F"'));
      assert.ok(!body.includes('evil.example'));
    });

    it('is not offered on hosts outside the login suffix', async () => {
      const res = await logout({ req: new Request('https://main--site--org.ue.da.live/.logout'), env });
      assert.strictEqual(res.status, 404);
      assert.deepStrictEqual(res.headers.getSetCookie(), []);
    });
  });

  describe('stage', () => {
    const STAGE_SITE = 'main--site--org.stage-preview.da.live';
    const stageEnv = {
      ...env,
      IMS_HOST: 'https://ims-na1-stg1.adobelogin.com',
      LOGIN_HOST: 'login.stage-preview.da.live',
      LOGIN_SITE_SUFFIX: '.stage-preview.da.live',
      LOGIN_STATE_SIGN_SECRET: 'stage-secret',
    };

    it('runs the whole login on stage hosts against stage IMS', async () => {
      stubFetch([
        ['https://ims-na1-stg1.adobelogin.com/ims/token/v3', () => json({ access_token: 'a.b.c', expires_in: 3599 })],
        ['https://api.aem.live/', () => json({})],
      ]);

      const { authorize, state, nonce } = await start('/p', { host: STAGE_SITE, e: stageEnv });
      assert.strictEqual(authorize.origin, 'https://ims-na1-stg1.adobelogin.com');
      assert.strictEqual(authorize.searchParams.get('redirect_uri'), 'https://login.stage-preview.da.live/.login/ack');

      const relayed = await relayAck({
        req: new Request(
          `https://login.stage-preview.da.live/.login/ack?code=c&state=${encodeURIComponent(state)}`,
          { headers: { Cookie: await nonceCookieOf(nonce) } },
        ),
        env: stageEnv,
      });
      const html = await relayed.text();
      const action = html.match(/<form method="POST" action="([^"]*)"/)[1];
      assert.strictEqual(action, `https://${STAGE_SITE}/.login/ack`);
      const fields = Object.fromEntries([...html.matchAll(/name="([^"]+)" value="([^"]*)"/g)]
        .map((m) => [m[1], m[2]]));

      const done = await ack({
        ...fields, host: STAGE_SITE, origin: `https://${stageEnv.LOGIN_HOST}`, e: stageEnv,
      });
      assert.strictEqual(done.status, 303);
      assert.strictEqual(done.headers.get('Location'), `https://${STAGE_SITE}/p`);
      assert.ok(done.headers.getSetCookie()[0].startsWith('__Host-auth_token=a.b.c;'));
    });

    it('refuses a prod state on the stage relay', async () => {
      const { state } = await start();

      const res = await relayAck({
        req: new Request(`https://login.stage-preview.da.live/.login/ack?code=c&state=${encodeURIComponent(state)}`),
        env: stageEnv,
      });

      assert.strictEqual(res.status, 400);
    });
  });

  describe('siteAck', () => {
    const quietly = async (fn) => {
      const { warn, error } = console;
      console.warn = () => {};
      console.error = () => {};
      try {
        return await fn();
      } finally {
        console.warn = warn;
        console.error = error;
      }
    };

    it('sets first-party cookies from a token posted by the login host', async () => {
      stubFetch([
        ['https://api.aem.live/auth/adobe/exchange', () => json({ siteToken: 'st', siteTokenExpiry: Date.now() + 3600_000 })],
      ]);

      const res = await ack({ cookies: 'auth_token=old.auth; site_token=old.site' });

      assert.strictEqual(res.status, 303);
      assert.strictEqual(res.headers.get('Location'), `https://${SITE}/docs/page?x=1`);
      assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
      assert.strictEqual(calls.length, 1);
      assert.deepStrictEqual(JSON.parse(calls[0].init.body), { org: 'org', site: 'site', accessToken: 'a.b.c' });

      const [auth, site, ...rest] = res.headers.getSetCookie();
      assert.strictEqual(auth, '__Host-auth_token=a.b.c; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=84600');
      assert.match(site, /^__Host-site_token=st; Secure; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
      assert.doesNotMatch(site, /Max-Age=0(?:;|$)/);
      assert.deepStrictEqual(rest, []);
    });

    it('refuses a post from any other origin and never calls the AEM API', async () => {
      for (const origin of ['https://main--evil--attacker.preview.da.live', `https://${SITE}`, 'null', null]) {
        stubFetch([]);
        // eslint-disable-next-line no-await-in-loop
        const res = await ack({ origin });
        assert.strictEqual(res.status, 403, `Origin ${origin}`);
        assert.ok(!res.headers.getSetCookie().some((c) => c.includes('auth_token=')));
        assert.strictEqual(calls.length, 0);
      }
    });

    it('refuses a host that is not a site', async () => {
      stubFetch([]);

      const res = await ack({ host: 'main--site--org.ue.da.live' });

      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.headers.getSetCookie().length, 0);
    });

    it('refuses an empty token', async () => {
      stubFetch([]);
      for (const token of [null, '', '<>"']) {
        // eslint-disable-next-line no-await-in-loop
        const res = await ack({ token });
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.headers.getSetCookie().length, 0);
      }
      assert.strictEqual(calls.length, 0);
    });

    it('keeps only token characters in the cookie', async () => {
      stubFetch([['https://api.aem.live/', () => json({})]]);

      const res = await ack({ token: 'a.b.c; Domain=evil' });

      assert.ok(res.headers.getSetCookie()[0].startsWith('__Host-auth_token=a.b.cDomain=evil; Secure;'));
    });

    it('never returns outside the site or to the login routes', async () => {
      stubFetch([['https://api.aem.live/', () => json({})]]);
      for (const path of ['//evil.com', 'https://evil.com/', '/.logout', null]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await ack({ path });
        assert.strictEqual(res.headers.get('Location'), `https://${SITE}/`, `path ${path}`);
      }
    });

    [
      ['needs no site token', () => json({})],
      ['refuses the exchange', () => json({}, 403)],
      ['cannot be reached', () => { throw new TypeError('fetch failed'); }],
    ].forEach(([scenario, exchange]) => {
      it(`clears stale site cookies and keeps the new auth cookie when the site ${scenario}`, async () => {
        stubFetch([['https://api.aem.live/', exchange]]);

        const res = await quietly(() => ack({ cookies: 'auth_token=old.auth; site_token=old.site' }));

        assert.strictEqual(res.status, 303);
        assert.strictEqual(res.headers.get('Location'), `https://${SITE}/docs/page?x=1`);
        assert.deepStrictEqual(res.headers.getSetCookie(), [
          '__Host-auth_token=a.b.c; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=84600',
          '__Host-site_token=; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
          '__Host-site_token=; Secure; Path=/; HttpOnly; SameSite=None; Partitioned; Max-Age=0',
          'site_token=; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
          'site_token=; Secure; Path=/; HttpOnly; SameSite=None; Partitioned; Max-Age=0',
        ]);
      });
    });
  });

  describe('loginPrompt', () => {
    it('links a preview page to sign in and back', () => {
      const html = loginPrompt(new URL(`https://${SITE}/docs/page?x=1`), env);
      assert.ok(html.includes('href="/.login?path=%2Fdocs%2Fpage%3Fx%3D1"'), html);
      assert.ok(html.includes('Sign in'));
    });

    it('offers no sign in where login does not work', () => {
      assert.strictEqual(loginPrompt(new URL('https://main--site--org.ue.da.live/docs/page'), env), '');
      assert.strictEqual(loginPrompt(new URL('https://localhost:4712/org/site/docs/page'), env), '');
      const noLogin = { ...env, LOGIN_HOST: undefined };
      assert.strictEqual(loginPrompt(new URL(`https://${SITE}/docs/page`), noLogin), '');
    });

    it('escapes the return path and never returns to the login routes', () => {
      const html = loginPrompt(new URL(`https://${SITE}/a?q="><script>`), env);
      assert.ok(!html.includes('"><script>'), html);
      assert.ok(loginPrompt(new URL(`https://${SITE}/.logout`), env).includes('href="/.login?path=%2F"'));
    });
  });
});
