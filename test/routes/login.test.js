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
  startLogin, relayAck, siteAck, logout, loginPrompt,
} = await import('../../src/routes/login.js');
const { signState, hashNonce, pkceChallenge } = await import('../../src/utils/login-state.js');
const { getDaCtx } = await import('../../src/utils/daCtx.js');

const SITE = 'main--site--org.preview.da.live';
const env = {
  IMS_HOST: 'https://ims.example',
  IMS_CLIENT_ID: 'darkalley',
  IMS_SCOPE: 'AdobeID,openid',
  LOGIN_HOST: 'login.preview.da.live',
  LOGIN_SITE_SUFFIX: '.preview.da.live',
  LOGIN_STATE_SIGN_SECRET: 'secret',
  AEM_API: 'https://api.aem.live',
};

const nonceSetCookie = (res) => res.headers.getSetCookie().find((c) => c.startsWith('login_nonce_'));
const nonceFrom = (res) => nonceSetCookie(res).split(';')[0].split('=')[1];
// the Cookie header a browser sends back for the nonce cookie of a login
const nonceCookieOf = async (nonce) => `login_nonce_${(await hashNonce(nonce)).slice(0, 16)}=${nonce}`;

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

async function start(path = '/docs/page?x=1') {
  const res = await startLogin({
    req: new Request(`https://${SITE}/.login?path=${encodeURIComponent(path)}`), env,
  });
  const authorize = new URL(res.headers.get('Location'));
  return {
    res, authorize, nonce: nonceFrom(res), state: authorize.searchParams.get('state'),
  };
}

async function ack({
  state, code = 'thecode', nonce, host = SITE, error, cookies,
}) {
  const url = new URL(`https://${host}/.login/ack`);
  if (code) url.searchParams.set('code', code);
  if (error) url.searchParams.set('error', error);
  url.searchParams.set('state', state);
  const cookie = cookies ?? (nonce ? `other=1; ${await nonceCookieOf(nonce)}` : undefined);
  const req = new Request(url, { headers: cookie ? { Cookie: cookie } : {} });
  return siteAck({ req, env, daCtx: getDaCtx(req) });
}

describe('login', () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  describe('startLogin', () => {
    it('sends the browser to IMS with a fixed redirect URI and PKCE', async () => {
      const { res, authorize } = await start();

      assert.strictEqual(res.status, 302);
      assert.strictEqual(authorize.origin + authorize.pathname, 'https://ims.example/ims/authorize/v2');
      const q = authorize.searchParams;
      assert.strictEqual(q.get('client_id'), 'darkalley');
      assert.strictEqual(q.get('redirect_uri'), 'https://login.preview.da.live/.login/ack');
      assert.strictEqual(q.get('response_type'), 'code');
      assert.strictEqual(q.get('scope'), 'AdobeID,openid');
      assert.strictEqual(q.get('code_challenge_method'), 'S256');
      assert.ok(q.get('code_challenge'));
      assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
    });

    it('sets a short-lived Lax nonce cookie scoped to /.login', async () => {
      const { res, nonce } = await start();

      const cookie = nonceSetCookie(res);
      assert.match(nonce, /^[0-9a-f-]{36}$/);
      assert.ok(cookie.startsWith(await nonceCookieOf(nonce)));
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /SameSite=Lax/);
      assert.match(cookie, /Path=\/\.login;/);
      assert.match(cookie, /Max-Age=600/);
      assert.doesNotMatch(cookie, /Partitioned/);
    });

    it('does not put the nonce itself in the state', async () => {
      const { nonce, state } = await start();

      const payload = JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString());
      assert.strictEqual(payload.h, SITE);
      assert.strictEqual(payload.p, '/docs/page?x=1');
      assert.strictEqual(payload.n, await hashNonce(nonce));
      assert.ok(!state.includes(nonce));
    });

    it('drops a return path that leaves the site', async () => {
      const { state } = await start('//evil.example');

      const payload = JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString());
      assert.strictEqual(payload.p, '/');
    });

    it('does not return to /.logout after signing in', async () => {
      const { state } = await start('/.logout');

      const payload = JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString());
      assert.strictEqual(payload.p, '/');
    });

    it('is not offered on hosts outside the login suffix', async () => {
      const res = await startLogin({ req: new Request('https://main--site--org.ue.da.live/.login'), env });
      assert.strictEqual(res.status, 404);
    });
  });

  describe('relayAck', () => {
    it('hands the unexchanged code and state to the site that started the login', async () => {
      stubFetch([]);
      const { state } = await start();

      const res = await relayAck({
        req: new Request(`https://login.preview.da.live/.login/ack?code=thecode&state=${encodeURIComponent(state)}`),
        env,
      });

      assert.strictEqual(res.status, 302);
      const to = new URL(res.headers.get('Location'));
      assert.strictEqual(to.origin + to.pathname, `https://${SITE}/.login/ack`);
      assert.strictEqual(to.searchParams.get('code'), 'thecode');
      assert.strictEqual(to.searchParams.get('state'), state);
      assert.strictEqual(calls.length, 0);
    });

    it('passes an IMS error through to the site', async () => {
      const { state } = await start();

      const res = await relayAck({
        req: new Request(`https://login.preview.da.live/.login/ack?error=access_denied&state=${encodeURIComponent(state)}`),
        env,
      });

      assert.strictEqual(new URL(res.headers.get('Location')).searchParams.get('error'), 'access_denied');
    });

    it('refuses a forged state', async () => {
      const state = await signState('not-the-secret', {
        h: SITE, p: '/', n: 'x', e: Date.now() + 60_000,
      });

      const res = await relayAck({
        req: new Request(`https://login.preview.da.live/.login/ack?code=c&state=${encodeURIComponent(state)}`),
        env,
      });

      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.headers.get('Location'), null);
    });

    it('refuses to redirect to a host that is not a site, even with a valid signature', async () => {
      const state = await signState(env.LOGIN_STATE_SIGN_SECRET, {
        h: 'evil.example', p: '/', n: 'x', e: Date.now() + 60_000,
      });

      const res = await relayAck({
        req: new Request(`https://login.preview.da.live/.login/ack?code=c&state=${encodeURIComponent(state)}`),
        env,
      });

      assert.strictEqual(res.status, 400);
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
        assert.strictEqual(res.headers.getSetCookie().length, 4, site);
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

      const started = await startLogin({ req: new Request(`https://${STAGE_SITE}/.login?path=/p`), env: stageEnv });
      const authorize = new URL(started.headers.get('Location'));
      assert.strictEqual(authorize.origin, 'https://ims-na1-stg1.adobelogin.com');
      assert.strictEqual(authorize.searchParams.get('redirect_uri'), 'https://login.stage-preview.da.live/.login/ack');
      const state = authorize.searchParams.get('state');

      const relayed = await relayAck({
        req: new Request(`https://login.stage-preview.da.live/.login/ack?code=c&state=${encodeURIComponent(state)}`),
        env: stageEnv,
      });
      const back = new URL(relayed.headers.get('Location'));
      assert.strictEqual(back.hostname, STAGE_SITE);

      const Cookie = await nonceCookieOf(nonceFrom(started));
      const req = new Request(back, { headers: { Cookie } });
      const done = await siteAck({ req, env: stageEnv, daCtx: getDaCtx(req) });
      assert.strictEqual(done.headers.get('Location'), `https://${STAGE_SITE}/p`);
      assert.ok(done.headers.getSetCookie()[0].startsWith('auth_token=a.b.c;'));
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
    const imsTokens = () => json({ access_token: 'a.b.c', expires_in: 3599, token_type: 'bearer' });

    it('redeems the code with the PKCE verifier and sets first-party cookies', async () => {
      stubFetch([
        ['https://ims.example/ims/token/v3', imsTokens],
        ['https://api.aem.live/auth/adobe/exchange', () => json({ siteToken: 'st', siteTokenExpiry: Date.now() + 3600_000 })],
      ]);
      const { nonce, state, authorize } = await start();

      const res = await ack({
        state,
        cookies: `auth_token=old.auth; site_token=old.site; ${await nonceCookieOf(nonce)}`,
      });

      assert.strictEqual(res.status, 302);
      assert.strictEqual(res.headers.get('Location'), `https://${SITE}/docs/page?x=1`);

      const body = new URLSearchParams(calls[0].init.body.toString());
      assert.strictEqual(body.get('grant_type'), 'authorization_code');
      assert.strictEqual(body.get('code'), 'thecode');
      assert.strictEqual(body.get('client_id'), 'darkalley');
      assert.strictEqual(body.get('client_secret'), null);
      assert.strictEqual(
        await pkceChallenge(body.get('code_verifier')),
        authorize.searchParams.get('code_challenge'),
      );

      assert.deepStrictEqual(JSON.parse(calls[1].init.body), { org: 'org', site: 'site', accessToken: 'a.b.c' });

      const [auth, clearNonce, site] = res.headers.getSetCookie();
      assert.strictEqual(auth, 'auth_token=a.b.c; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=84600');
      assert.ok(clearNonce.startsWith(`${(await nonceCookieOf(nonce)).split('=')[0]}=; `));
      assert.match(clearNonce, /Max-Age=0/);
      assert.match(site, /^site_token=st; Secure; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
      assert.doesNotMatch(site, /Max-Age=0(?:;|$)/);
      assert.strictEqual(res.headers.getSetCookie().filter((c) => c.startsWith('site_token=')).length, 1);
    });

    it('sends the client secret when one is configured', async () => {
      stubFetch([
        ['https://ims.example/', imsTokens],
        ['https://api.aem.live/', () => json({})],
      ]);
      const { nonce, state } = await start();

      await siteAck({
        req: new Request(`https://${SITE}/.login/ack?code=c&state=${encodeURIComponent(state)}`, { headers: { Cookie: await nonceCookieOf(nonce) } }),
        env: { ...env, IMS_CLIENT_SECRET: 'shh' },
        daCtx: { org: 'org', site: 'site' },
      });

      assert.strictEqual(new URLSearchParams(calls[0].init.body.toString()).get('client_secret'), 'shh');
    });

    it('refuses without the nonce cookie and never calls IMS', async () => {
      stubFetch([]);
      const { state } = await start();

      const res = await ack({ state });

      assert.strictEqual(res.status, 403);
      assert.strictEqual(calls.length, 0);
    });

    it('refuses a nonce from another login', async () => {
      stubFetch([]);
      const { state } = await start();
      const { nonce: other } = await start();

      const res = await ack({ state, nonce: other });

      assert.strictEqual(res.status, 403);
      assert.strictEqual(calls.length, 0);
    });

    it('lets two tabs sign in at the same time', async () => {
      stubFetch([
        ['https://ims.example/', imsTokens],
        ['https://api.aem.live/', () => json({})],
      ]);
      const first = await start('/first');
      const second = await start('/second');
      const cookies = `${await nonceCookieOf(first.nonce)}; ${await nonceCookieOf(second.nonce)}`;

      const secondDone = await ack({ state: second.state, cookies });
      const firstDone = await ack({ state: first.state, cookies });

      assert.strictEqual(secondDone.headers.get('Location'), `https://${SITE}/second`);
      assert.strictEqual(firstDone.headers.get('Location'), `https://${SITE}/first`);
    });

    it('refuses a nonce cookie named for another login', async () => {
      stubFetch([]);
      const { state, nonce } = await start();
      const { nonce: other } = await start();
      const otherName = (await nonceCookieOf(other)).split('=')[0];

      const res = await ack({ state, cookies: `${otherName}=${nonce}` });

      assert.strictEqual(res.status, 403);
      assert.strictEqual(calls.length, 0);
    });

    it('refuses a state started on another site', async () => {
      stubFetch([]);
      const { state, nonce } = await start();

      const res = await ack({ state, nonce, host: 'main--other--org.preview.da.live' });

      assert.strictEqual(res.status, 400);
      assert.strictEqual(calls.length, 0);
    });

    it('reports an IMS error with a link to retry', async () => {
      stubFetch([]);
      const { state, nonce } = await start();

      const res = await ack({
        state, nonce, code: null, error: 'access_denied',
      });

      assert.strictEqual(res.status, 403);
      assert.match(await res.text(), /href="\/\.login\?path=%2Fdocs%2Fpage%3Fx%3D1"/);
      const nonceName = (await nonceCookieOf(nonce)).split('=')[0];
      assert.ok(res.headers.getSetCookie().some((c) => c.startsWith(`${nonceName}=; `) && c.includes('Max-Age=0')));
      assert.strictEqual(calls.length, 0);
    });

    it('answers 502 and sets no auth cookie when IMS refuses the code', async () => {
      stubFetch([['https://ims.example/', () => json({ error: 'invalid_grant' }, 400)]]);
      const { state, nonce } = await start();
      const saved = console.warn;
      console.warn = () => {};

      let res;
      try {
        res = await ack({
          state,
          cookies: `auth_token=old.auth; site_token=old.site; ${await nonceCookieOf(nonce)}`,
        });
      } finally {
        console.warn = saved;
      }

      assert.strictEqual(res.status, 502);
      assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith('auth_token=')));
      assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith('site_token=')));
      assert.strictEqual(res.headers.getSetCookie().length, 1);
      assert.ok(nonceSetCookie(res).startsWith(`${(await nonceCookieOf(nonce)).split('=')[0]}=; `));
      assert.match(nonceSetCookie(res), /Max-Age=0/);
    });

    [
      ['needs no site token', () => json({})],
      ['refuses the exchange', () => json({}, 403)],
      ['cannot be reached', () => { throw new TypeError('fetch failed'); }],
    ].forEach(([scenario, exchange]) => {
      it(`clears stale site cookies and keeps the new auth cookie when the site ${scenario}`, async () => {
        stubFetch([
          ['https://ims.example/', imsTokens],
          ['https://api.aem.live/', exchange],
        ]);
        const { state, nonce } = await start();
        const savedWarn = console.warn;
        const savedError = console.error;
        console.warn = () => {};
        console.error = () => {};

        let res;
        try {
          res = await ack({
            state,
            cookies: `auth_token=old.auth; site_token=old.site; ${await nonceCookieOf(nonce)}`,
          });
        } finally {
          console.warn = savedWarn;
          console.error = savedError;
        }

        assert.strictEqual(res.status, 302);
        assert.strictEqual(res.headers.get('Location'), `https://${SITE}/docs/page?x=1`);
        const set = res.headers.getSetCookie();
        assert.strictEqual(set[0], 'auth_token=a.b.c; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=84600');
        assert.ok(nonceSetCookie(res).startsWith(`${(await nonceCookieOf(nonce)).split('=')[0]}=; `));
        assert.match(nonceSetCookie(res), /Max-Age=0/);
        assert.deepStrictEqual(set.filter((c) => c.startsWith('site_token=')), [
          'site_token=; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
          'site_token=; Secure; Path=/; HttpOnly; SameSite=None; Partitioned; Max-Age=0',
        ]);
        assert.strictEqual(set.length, 4);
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
