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
import { buildCookie, exchangeSiteToken, siteTokenCookie } from './cookie.js';
import {
  STATE_TTL_SECONDS, b64urlDecode, hashNonce, isLoginSiteHost, pkceChallenge, pkceVerifier,
  safePath, signState, verifyState,
} from '../utils/login-state.js';

export const LOGIN_PATH = '/.login';
export const LOGIN_ACK_PATH = '/.login/ack';
const NONCE_COOKIE = 'login_nonce';
const FALLBACK_MAX_AGE = 84600;

const LOGIN_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

const nonceCookie = (value, maxAge) => buildCookie(NONCE_COOKIE, value, {
  sameSite: 'Lax', path: LOGIN_PATH, maxAge,
});

function redirect(location, cookies = []) {
  const headers = new Headers({ ...LOGIN_HEADERS, Location: location });
  cookies.forEach((c) => headers.append('Set-Cookie', c));
  return new Response(null, { status: 302, headers });
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function failure(status, message, retryPath) {
  const retry = retryPath
    ? `<p><a href="${escapeHtml(`${LOGIN_PATH}?path=${encodeURIComponent(retryPath)}`)}">Try signing in again</a></p>`
    : '';
  const body = `<html><body><h1>${status}: Sign in failed</h1><p>${escapeHtml(message)}</p>${retry}</body></html>`;
  const headers = new Headers({ ...LOGIN_HEADERS, 'Content-Type': 'text/html' });
  // a failed attempt cannot be resumed, so its nonce is of no further use
  if (retryPath) headers.append('Set-Cookie', nonceCookie('', 0));
  return new Response(body, { status, headers });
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
 * GET site/.login?path=/x — starts the IMS authorization code flow.
 */
export async function startLogin({ req, env }) {
  const url = new URL(req.url);
  if (!isLoginSiteHost(url.hostname, env.LOGIN_SITE_SUFFIX)) {
    return new Response(null, { status: 404 });
  }

  const nonce = crypto.randomUUID();
  const state = await signState(env.LOGIN_STATE_SIGN_SECRET, {
    h: url.hostname,
    p: safePath(url.searchParams.get('path')),
    n: await hashNonce(nonce),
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
  }).toString();

  return redirect(authorize.toString(), [nonceCookie(nonce, STATE_TTL_SECONDS)]);
}

/**
 * GET login-host/.login/ack?code&state — the single redirect URI registered with IMS. Hands the
 * code, unexchanged, to the site that started the login, which alone holds the nonce.
 */
export async function relayAck({ req, env }) {
  const { searchParams } = new URL(req.url);
  const state = searchParams.get('state');
  const payload = await verifyState(env.LOGIN_STATE_SIGN_SECRET, state);
  if (!payload || !isLoginSiteHost(payload.h, env.LOGIN_SITE_SUFFIX)) {
    return failure(400, 'The sign in request was not valid or has expired.');
  }

  const target = new URL(`https://${payload.h}${LOGIN_ACK_PATH}`);
  ['code', 'error', 'state'].forEach((name) => {
    const value = searchParams.get(name);
    if (value !== null) target.searchParams.set(name, value);
  });
  return redirect(target.toString());
}

function authMaxAge(tokens) {
  const expiresIn = Number(tokens.expires_in);
  // IMS answers expires_in in milliseconds
  if (Number.isFinite(expiresIn) && expiresIn > 0) return Math.floor(expiresIn / 1000);
  try {
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(tokens.access_token.split('.')[1])));
    const left = Math.floor(
      (Number(claims.created_at) + Number(claims.expires_in) - Date.now()) / 1000,
    );
    if (Number.isFinite(left) && left > 0) return left;
  } catch {
    // no readable claims, use the fallback
  }
  return FALLBACK_MAX_AGE;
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

/**
 * GET site/.login/ack?code&state — verifies the login was started by this browser on this site,
 * redeems the code and sets the first-party auth cookies.
 */
export async function siteAck({ req, env, daCtx }) {
  const url = new URL(req.url);
  const { searchParams } = url;
  const payload = await verifyState(env.LOGIN_STATE_SIGN_SECRET, searchParams.get('state'));
  if (!payload || payload.h !== url.hostname) {
    return failure(400, 'The sign in request was not valid or has expired.', '/');
  }
  const path = safePath(payload.p);

  const nonce = readCookie(req, NONCE_COOKIE);
  if (!nonce || await hashNonce(nonce) !== payload.n) {
    return failure(403, 'This sign in was not started in this browser.', path);
  }

  if (searchParams.get('error')) {
    return failure(403, 'Adobe sign in did not complete.', path);
  }
  const code = searchParams.get('code');
  if (!code) return failure(400, 'The sign in response carried no code.', path);

  const verifier = await pkceVerifier(env.LOGIN_STATE_SIGN_SECRET, nonce);
  const tokens = await exchangeCode(env, code, verifier);
  if (!tokens) return failure(502, 'The sign in could not be completed with Adobe.', path);

  const accessToken = String(tokens.access_token).replace(/[^a-zA-Z0-9\-_.=]/g, '');
  const cookies = [
    buildCookie('auth_token', accessToken, { sameSite: 'Lax', maxAge: authMaxAge(tokens) }),
    nonceCookie('', 0),
  ];

  const { org, site } = daCtx;
  const siteTokenData = await exchangeSiteToken(env, org, site, accessToken);
  if (siteTokenData) cookies.push(siteTokenCookie(siteTokenData, { sameSite: 'Lax' }));

  return redirect(`${url.origin}${path}`, cookies);
}
