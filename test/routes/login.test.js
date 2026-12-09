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

const { startLogin, relayAck, siteAck } = await import('../../src/routes/login.js');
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

const nonceFrom = (res) => res.headers.getSetCookie()
  .find((c) => c.startsWith('login_nonce='))
  .split(';')[0].split('=')[1];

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

function ack({
  state, code = 'thecode', nonce, host = SITE, error,
}) {
  const url = new URL(`https://${host}/.login/ack`);
  if (code) url.searchParams.set('code', code);
  if (error) url.searchParams.set('error', error);
  url.searchParams.set('state', state);
  const req = new Request(url, { headers: nonce ? { Cookie: `other=1; login_nonce=${nonce}` } : {} });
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

      const cookie = res.headers.getSetCookie()[0];
      assert.match(nonce, /^[0-9a-f-]{36}$/);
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
        ['https://ims-na1-stg1.adobelogin.com/ims/token/v3', () => json({ access_token: 'a.b.c', expires_in: '3600000' })],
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

      const req = new Request(back, { headers: { Cookie: `login_nonce=${nonceFrom(started)}` } });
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
    const imsTokens = () => json({ access_token: 'a.b.c', expires_in: '3600000', token_type: 'bearer' });

    it('redeems the code with the PKCE verifier and sets first-party cookies', async () => {
      stubFetch([
        ['https://ims.example/ims/token/v3', imsTokens],
        ['https://api.aem.live/auth/adobe/exchange', () => json({ siteToken: 'st', siteTokenExpiry: Date.now() + 3600_000 })],
      ]);
      const { nonce, state, authorize } = await start();

      const res = await ack({ state, nonce });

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
      assert.strictEqual(auth, 'auth_token=a.b.c; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600');
      assert.match(clearNonce, /^login_nonce=; .*Max-Age=0/);
      assert.match(site, /^site_token=st; Secure; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
    });

    it('sends the client secret when one is configured', async () => {
      stubFetch([
        ['https://ims.example/', imsTokens],
        ['https://api.aem.live/', () => json({})],
      ]);
      const { nonce, state } = await start();

      await siteAck({
        req: new Request(`https://${SITE}/.login/ack?code=c&state=${encodeURIComponent(state)}`, { headers: { Cookie: `login_nonce=${nonce}` } }),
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
      assert.strictEqual(calls.length, 0);
    });

    it('answers 502 and sets no auth cookie when IMS refuses the code', async () => {
      stubFetch([['https://ims.example/', () => json({ error: 'invalid_grant' }, 400)]]);
      const { state, nonce } = await start();
      const saved = console.warn;
      console.warn = () => {};

      let res;
      try {
        res = await ack({ state, nonce });
      } finally {
        console.warn = saved;
      }

      assert.strictEqual(res.status, 502);
      assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith('auth_token=')));
    });

    it('keeps the auth cookie when the site needs no site token', async () => {
      stubFetch([
        ['https://ims.example/', imsTokens],
        ['https://api.aem.live/', () => json({})],
      ]);
      const { state, nonce } = await start();

      const res = await ack({ state, nonce });

      const set = res.headers.getSetCookie();
      assert.strictEqual(set.length, 2);
      assert.ok(set[0].startsWith('auth_token='));
    });

    it('takes the cookie lifetime from the token claims when expires_in is missing', async () => {
      const claims = Buffer.from(JSON.stringify({ created_at: String(Date.now()), expires_in: '7200000' })).toString('base64url');
      stubFetch([
        ['https://ims.example/', () => json({ access_token: `h.${claims}.s` })],
        ['https://api.aem.live/', () => json({})],
      ]);
      const { state, nonce } = await start();

      const res = await ack({ state, nonce });

      const maxAge = Number(res.headers.getSetCookie()[0].match(/Max-Age=(\d+)/)[1]);
      assert.ok(maxAge > 7190 && maxAge <= 7200, String(maxAge));
    });
  });
});
