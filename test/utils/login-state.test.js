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
  signState, verifyState, safePath, isLoginSiteHost, pkceVerifier, pkceChallenge, siteAudience,
} = await import('../../src/utils/login-state.js');

const SECRET = 'test-secret';
const payload = () => ({
  h: 'main--site--org.preview.da.live', p: '/x', n: 'hash', e: Date.now() + 60_000,
});

describe('login state', () => {
  it('verifies a state it signed', async () => {
    const p = payload();
    assert.deepStrictEqual(await verifyState(SECRET, await signState(SECRET, p)), p);
  });

  it('refuses a state signed with another secret', async () => {
    assert.strictEqual(await verifyState(SECRET, await signState('other', payload())), null);
  });

  it('refuses a state whose payload was changed', async () => {
    const [, sig] = (await signState(SECRET, payload())).split('.');
    const forged = Buffer.from(JSON.stringify({ ...payload(), h: 'evil.example' })).toString('base64url');
    assert.strictEqual(await verifyState(SECRET, `${forged}.${sig}`), null);
  });

  it('refuses an expired state', async () => {
    const state = await signState(SECRET, { ...payload(), e: Date.now() - 1 });
    assert.strictEqual(await verifyState(SECRET, state), null);
  });

  it('refuses garbage', async () => {
    assert.strictEqual(await verifyState(SECRET, 'a.b.c'), null);
    assert.strictEqual(await verifyState(SECRET, '!!.??'), null);
    assert.strictEqual(await verifyState(SECRET, null), null);
  });

  it('fails loudly without a secret', async () => {
    await assert.rejects(() => signState(undefined, payload()), /LOGIN_STATE_SIGN_SECRET/);
  });
});

describe('pkce', () => {
  it('derives an RFC 7636 verifier that depends on the nonce', async () => {
    const a = await pkceVerifier(SECRET, 'n1');
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.notStrictEqual(a, await pkceVerifier(SECRET, 'n2'));
  });

  it('computes the S256 challenge', async () => {
    // RFC 7636 appendix B
    assert.strictEqual(
      await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});

describe('safePath', () => {
  it('keeps a same-origin path with its query', () => {
    assert.strictEqual(safePath('/a/b?c=d'), '/a/b?c=d');
  });

  it('falls back to / for anything that could leave the site or loop', () => {
    ['https://evil.example', '//evil.example', '/\\evil.example', 'x', '/a\nb', '/.login', '/.login/ack',
      '/.logout', '/.logout?path=/x', '/.logout/', null]
      .forEach((p) => assert.strictEqual(safePath(p), '/', p));
  });
});

describe('isLoginSiteHost', () => {
  const suffix = '.preview.da.live';

  it('accepts ref--site--org hosts under the suffix', () => {
    assert.ok(isLoginSiteHost('main--my-site--my-org.preview.da.live', suffix));
  });

  it('refuses other hosts', () => {
    [
      'evil.example',
      'login.preview.da.live',
      'a--b.preview.da.live',
      'a--b--c--d.preview.da.live',
      'a--b---c.preview.da.live',
      'a--b--c.evil.example/.preview.da.live',
      'x.a--b--c.preview.da.live',
      'main--site--org.ue.da.live',
    ].forEach((h) => assert.strictEqual(isLoginSiteHost(h, suffix), false, h));
  });

  it('keeps stage and prod hosts apart', () => {
    const stage = '.stage-preview.da.live';
    assert.ok(isLoginSiteHost('main--site--org.stage-preview.da.live', stage));
    assert.strictEqual(isLoginSiteHost('main--site--org.stage-preview.da.live', suffix), false);
    assert.strictEqual(isLoginSiteHost('main--site--org.preview.da.live', stage), false);
    assert.strictEqual(isLoginSiteHost('login.stage-preview.da.live', stage), false);
  });
});

describe('siteAudience', () => {
  const suffix = '.preview.da.live';

  it('is org/site whatever the ref', () => {
    assert.strictEqual(siteAudience('main--my-site--my-org.preview.da.live', suffix), 'my-org/my-site');
    assert.strictEqual(siteAudience('feat-1--my-site--my-org.preview.da.live', suffix), 'my-org/my-site');
  });

  it('is null for hosts that are not login sites', () => {
    assert.strictEqual(siteAudience('login.preview.da.live', suffix), null);
    assert.strictEqual(siteAudience('main--site--org.evil.com', suffix), null);
  });
});
