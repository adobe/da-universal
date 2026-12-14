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
import {
  authTokenCookie, buildCookie, exchangeSiteToken, siteTokenCookie,
} from './cookie.js';
import {
  STATE_TTL_SECONDS, hashNonce, isLoginSiteHost, pkceChallenge, pkceVerifier,
  safePath, signState, siteAudience, verifyState,
} from '../utils/login-state.js';
import {
  AUTH_COOKIE, LEGACY_AUTH_COOKIE, LEGACY_SITE_COOKIE, SITE_COOKIE,
} from '../utils/constants.js';

export const LOGIN_PATH = '/.login';
export const LOGIN_ACK_PATH = '/.login/ack';
export const LOGOUT_PATH = '/.logout';

const LOGIN_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

// one cookie per attempt, named after the nonce hash the state carries, so a login started in
// another tab does not replace it. It lives on the login host only: `__Host-` forbids a Domain,
// so no preview site can set or replace it
const nonceCookieName = (nonceHash) => `__Host-login_nonce_${String(nonceHash).slice(0, 16)}`;

const nonceCookie = (name, value, maxAge) => buildCookie(name, value, {
  sameSite: 'Lax', path: '/', maxAge,
});

function redirect(location, cookies = [], status = 302) {
  const headers = new Headers({ ...LOGIN_HEADERS, Location: location });
  cookies.forEach((c) => headers.append('Set-Cookie', c));
  return new Response(null, { status, headers });
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// enables Continue once the page has been visible and focused for a moment
const CONSENT_DELAY_MS = 500;
const consentScript = (nonce) => `<script nonce="${nonce}">(() => {`
  + 'const b = document.getElementById("continue"); let t;'
  + 'const off = () => { clearTimeout(t); b.disabled = true; };'
  + 'const arm = () => { off(); if (document.visibilityState === "visible" && document.hasFocus()) '
  + `t = setTimeout(() => { b.disabled = false; }, ${CONSENT_DELAY_MS}); };`
  + 'b.hidden = false; addEventListener("focus", arm); addEventListener("blur", off);'
  + 'document.addEventListener("visibilitychange", arm); arm();'
  + '})();</script>';

/**
 * A failure page. `retryHost` makes the retry link absolute, for pages the login host renders.
 */
function failure(status, message, { retryHost, retryPath, nonceName } = {}) {
  const origin = retryHost ? `https://${retryHost}` : '';
  const retry = retryPath
    ? `<p><a href="${escapeHtml(`${origin}${LOGIN_PATH}?path=${encodeURIComponent(retryPath)}`)}">Try signing in again</a></p>`
    : '';
  const body = `<html><body><h1>${status}: Sign in failed</h1><p>${escapeHtml(message)}</p>${retry}</body></html>`;
  const headers = new Headers({ ...LOGIN_HEADERS, 'Content-Type': 'text/html' });
  // a failed attempt cannot be resumed, so its nonce is of no further use
  if (nonceName) headers.append('Set-Cookie', nonceCookie(nonceName, '', 0));
  return new Response(body, { status, headers });
}

// a page of our own with a same-origin link, so the click that signs out comes from this site;
// it cannot be framed, so another site cannot steer that click
function confirmLogout(path) {
  const href = escapeHtml(`${LOGOUT_PATH}?path=${encodeURIComponent(path)}`);
  const body = `<html><body><h1>Sign out</h1><p><a href="${href}">Sign out of this site</a></p></body></html>`;
  return new Response(body, {
    status: 200,
    headers: {
      ...LOGIN_HEADERS,
      'Content-Type': 'text/html',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
    },
  });
}

function readCookie(req, name) {
  const cookies = req.headers.get('Cookie') || '';
  const match = cookies.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return match ? match[1] : undefined;
}

/**
 * Whether login is configured for this environment.
 */
export function isLoginEnabled(env) {
  return Boolean(env.LOGIN_HOST && env.LOGIN_SITE_SUFFIX && env.IMS_HOST && env.IMS_CLIENT_ID);
}

/**
 * The body of a 401 page that offers to sign in and come back to `url`, or '' on hosts where
 * `/.login` does not work, such as the editor's.
 */
export function loginPrompt(url, env) {
  if (!isLoginEnabled(env) || !isLoginSiteHost(url.hostname, env.LOGIN_SITE_SUFFIX)) return '';
  const href = escapeHtml(`${LOGIN_PATH}?path=${encodeURIComponent(safePath(`${url.pathname}${url.search}`))}`);
  return `<h1>401: Not signed in</h1><p>You need to sign in to view this page.</p><p><a href="${href}">Sign in</a></p>`;
}

/**
 * GET site/.login?path=/x — sends the browser to the login host, where the login runs.
 */
export function startLogin({ req, env }) {
  const url = new URL(req.url);
  if (!isLoginSiteHost(url.hostname, env.LOGIN_SITE_SUFFIX)) {
    return new Response(null, { status: 404 });
  }

  const to = new URL(`https://${env.LOGIN_HOST}${LOGIN_PATH}`);
  to.search = new URLSearchParams({
    h: url.hostname,
    path: safePath(url.searchParams.get('path')),
  }).toString();
  return redirect(to.toString());
}

/**
 * GET login-host/.login?h=site&path=/x — asks the user to confirm which site they sign in to, so
 * another site cannot sign them in to it unseen.
 */
export function confirmLogin({ req, env }) {
  const { searchParams } = new URL(req.url);
  const host = searchParams.get('h');
  if (!isLoginSiteHost(host, env.LOGIN_SITE_SUFFIX)) {
    return failure(400, 'This sign in link is not valid.');
  }
  const path = safePath(searchParams.get('path'));

  const site = escapeHtml(host);
  const nonce = crypto.randomUUID();
  // without JS the script cannot enable the hidden button, so <noscript> offers a plain one
  const body = `<html><head><title>Sign in</title></head><body><h1>Sign in to ${site}?</h1>`
    + `<p>You are signing in to <b>${site}</b> with your Adobe account. Pages on that site can then read and change its content as you.</p>`
    + `<form method="POST" action="${LOGIN_PATH}"><input type="hidden" name="h" value="${site}">`
    + `<input type="hidden" name="path" value="${escapeHtml(path)}">`
    + '<button id="continue" type="submit" disabled hidden>Continue</button>'
    + '<noscript><button type="submit">Continue</button></noscript></form>'
    + `<p><a href="https://${site}/">Cancel</a></p>${consentScript(nonce)}</body></html>`;
  return new Response(body, {
    status: 200,
    // no-referrer would make the browser send Origin: null on the Continue post. No form-action:
    // browsers apply it to the redirect to IMS
    headers: {
      ...LOGIN_HEADERS,
      'Content-Type': 'text/html',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
    },
  });
}

async function formOf(req) {
  try {
    return await req.formData();
  } catch {
    return new FormData();
  }
}

const formString = (form, name) => {
  const value = form.get(name);
  return typeof value === 'string' ? value : null;
};

/**
 * POST login-host/.login — the confirm click. Binds the login to this browser with a nonce
 * cookie on the login host and starts the IMS authorization code flow.
 */
export async function beginLogin({ req, env }) {
  const fetchSite = (req.headers.get('Sec-Fetch-Site') || '').toLowerCase();
  if (fetchSite !== 'same-origin' || req.headers.get('Origin') !== `https://${env.LOGIN_HOST}`) {
    return failure(403, 'Sign in has to be confirmed on the sign in page.');
  }

  const form = await formOf(req);
  const host = formString(form, 'h');
  if (!isLoginSiteHost(host, env.LOGIN_SITE_SUFFIX)) {
    return failure(400, 'This sign in link is not valid.');
  }

  const nonce = crypto.randomUUID();
  const nonceHash = await hashNonce(nonce);
  const state = await signState(env.LOGIN_STATE_SIGN_SECRET, {
    h: host,
    p: safePath(formString(form, 'path')),
    n: nonceHash,
    e: Date.now() + STATE_TTL_SECONDS * 1000,
  });
  const verifier = await pkceVerifier(env.LOGIN_STATE_SIGN_SECRET, nonce);

  const authorize = new URL('/ims/authorize/v2', env.IMS_HOST);
  authorize.search = new URLSearchParams({
    client_id: env.IMS_CLIENT_ID,
    redirect_uri: `https://${env.LOGIN_HOST}${LOGIN_ACK_PATH}`,
    scope: env.IMS_SCOPE || 'AdobeID,openid',
    response_type: 'code',
    state,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: 'S256',
    // IMS binds this to the code, so the token's aud names the site it was minted for
    resource: siteAudience(host, env.LOGIN_SITE_SUFFIX),
  }).toString();

  const cookie = nonceCookie(nonceCookieName(nonceHash), nonce, STATE_TTL_SECONDS);
  return redirect(authorize.toString(), [cookie], 303);
}

async function exchangeCode(env, code, verifier) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: env.IMS_CLIENT_ID,
    code,
    code_verifier: verifier,
    redirect_uri: `https://${env.LOGIN_HOST}${LOGIN_ACK_PATH}`,
  });
  if (env.IMS_CLIENT_SECRET) body.set('client_secret', env.IMS_CLIENT_SECRET);

  try {
    const resp = await fetch(new URL('/ims/token/v3', env.IMS_HOST), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!resp.ok) {
      console.warn(`the IMS code exchange answered ${resp.status}`);
      return null;
    }
    const tokens = await resp.json();
    return tokens?.access_token ? tokens : null;
  } catch (e) {
    console.error(`the IMS code exchange failed: ${e.name}: ${e.message}`);
    return null;
  }
}

const sanitizeToken = (token) => String(token).replace(/[^a-zA-Z0-9\-_.=]/g, '');

/**
 * The page that hands the token to the site: a form that posts itself to the site's
 * /.login/ack. The token is never in a URL, so it cannot leak through a site's own scripts,
 * history or logs. strict-origin keeps the Origin header on the post, which the site checks;
 * with no-referrer the browser would send `Origin: null`.
 */
function handoffPage(host, path, token, cookies) {
  const nonce = crypto.randomUUID();
  const body = '<html><head><title>Signing in</title></head><body>'
    + `<form method="POST" action="${escapeHtml(`https://${host}${LOGIN_ACK_PATH}`)}">`
    + `<input type="hidden" name="token" value="${escapeHtml(token)}">`
    + `<input type="hidden" name="path" value="${escapeHtml(path)}">`
    + `<noscript><p>Signing in to ${escapeHtml(host)}.</p><button type="submit">Continue</button></noscript>`
    + `</form><script nonce="${nonce}">document.forms[0].submit();</script></body></html>`;
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'strict-origin',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; form-action https://${host}; frame-ancestors 'none'`,
    'Content-Type': 'text/html',
  });
  cookies.forEach((c) => headers.append('Set-Cookie', c));
  return new Response(body, { status: 200, headers });
}

/**
 * GET login-host/.login/ack?code&state — the single redirect URI registered with IMS. Checks
 * the login was started in this browser, redeems the code here, so it never reaches a site,
 * and hands the token to the site that started the login.
 */
export async function relayAck({ req, env }) {
  const { searchParams } = new URL(req.url);
  const payload = await verifyState(env.LOGIN_STATE_SIGN_SECRET, searchParams.get('state'));
  if (!payload || !isLoginSiteHost(payload.h, env.LOGIN_SITE_SUFFIX)) {
    return failure(400, 'The sign in request was not valid or has expired.');
  }
  const retry = { retryHost: payload.h, retryPath: safePath(payload.p) };

  // a login started by anyone else, even one who holds its state, has no nonce in this browser
  const nonceName = nonceCookieName(payload.n);
  const nonce = readCookie(req, nonceName);
  if (!nonce || await hashNonce(nonce) !== payload.n) {
    return failure(403, 'This sign in was not started in this browser.', { ...retry, nonceName });
  }

  if (searchParams.get('error')) {
    return failure(403, 'Adobe sign in did not complete.', { ...retry, nonceName });
  }
  const code = searchParams.get('code');
  if (!code) return failure(400, 'The sign in response carried no code.', { ...retry, nonceName });

  const verifier = await pkceVerifier(env.LOGIN_STATE_SIGN_SECRET, nonce);
  const tokens = await exchangeCode(env, code, verifier);
  const token = tokens && sanitizeToken(tokens.access_token);
  if (!token) {
    return failure(502, 'The sign in could not be completed with Adobe.', { ...retry, nonceName });
  }

  return handoffPage(payload.h, retry.retryPath, token, [nonceCookie(nonceName, '', 0)]);
}

/**
 * POST site/.login/ack — the token the login host posts to the site. Only a post the login
 * host's page sent is taken, which a browser marks with that Origin and no page can forge.
 * Sets the first-party auth cookies and returns to the site.
 */
export async function siteAck({ req, env, daCtx }) {
  const url = new URL(req.url);
  if (!isLoginSiteHost(url.hostname, env.LOGIN_SITE_SUFFIX)
    || req.headers.get('Origin') !== `https://${env.LOGIN_HOST}`) {
    return failure(403, 'This sign in did not come from Adobe sign in.', { retryPath: '/' });
  }

  const form = await formOf(req);
  const accessToken = sanitizeToken(formString(form, 'token') ?? '');
  if (!accessToken) return failure(400, 'The sign in response carried no token.', { retryPath: '/' });
  const path = safePath(formString(form, 'path'));

  const cookies = [authTokenCookie(accessToken, { sameSite: 'Lax' })];

  const { org, site } = daCtx;
  const siteTokenData = await exchangeSiteToken(env, org, site, accessToken);
  if (siteTokenData) {
    cookies.push(siteTokenCookie(siteTokenData, { sameSite: 'Lax' }));
  } else {
    // TODO: clear only SITE_COOKIE once the unprefixed cookies have expired
    cookies.push(...[SITE_COOKIE, LEGACY_SITE_COOKIE].flatMap((name) => [
      buildCookie(name, '', { sameSite: 'Lax', maxAge: 0 }),
      buildCookie(name, '', { maxAge: 0 }),
    ]));
  }

  return redirect(`${url.origin}${path}`, cookies, 303);
}

/**
 * GET site/.login/ack — never takes a code or token; anything arriving this way goes home.
 */
export function siteAckGet({ req }) {
  return redirect(`${new URL(req.url).origin}/`, [], 303);
}

/**
 * GET site/.logout?path=/x — expires the auth cookies and returns to the site. A request sent
 * from another site gets a confirmation page instead.
 */
export function logout({ req, env }) {
  const url = new URL(req.url);
  if (!isLoginSiteHost(url.hostname, env.LOGIN_SITE_SUFFIX)) {
    return new Response(null, { status: 404 });
  }
  const path = safePath(url.searchParams.get('path'));

  // same-site is refused too: every preview site is same-site with the others under da.live
  const fetchSite = req.headers.get('Sec-Fetch-Site');
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite.toLowerCase())) {
    return confirmLogout(path);
  }

  // both the /.login cookies and the partitioned ones gimme_cookie sets, which this host also sees
  // TODO: drop the legacy names once the unprefixed cookies have expired
  const names = [AUTH_COOKIE, SITE_COOKIE, LEGACY_AUTH_COOKIE, LEGACY_SITE_COOKIE];
  const cookies = names.flatMap((name) => [
    buildCookie(name, '', { sameSite: 'Lax', maxAge: 0 }),
    buildCookie(name, '', { maxAge: 0 }),
  ]);
  return redirect(`${url.origin}${path}`, cookies);
}
