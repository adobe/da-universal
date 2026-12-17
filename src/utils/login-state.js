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

export const STATE_TTL_SECONDS = 600;
// not imported from routes/login.js, which imports this module
const LOGOUT_PREFIX = '/.logout';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function b64urlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const bin = Array.from(arr, (b) => String.fromCharCode(b)).join('');
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  if (!/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('not base64url');
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function hmacKey(secret, usage) {
  if (!secret) throw new Error('LOGIN_STATE_SIGN_SECRET is not set');
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

async function hmac(secret, data) {
  const key = await hmacKey(secret, 'sign');
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(data)));
}

async function sha256(data) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(data)));
}

// the state only carries a hash, so a leaked state does not reveal the nonce in the cookie
export async function hashNonce(nonce) {
  return b64urlEncode(await sha256(nonce));
}

// derived from the nonce cookie, so only the browser that started the login can redeem the code
export async function pkceVerifier(secret, nonce) {
  return b64urlEncode(await hmac(secret, `pkce:${nonce}`));
}

export async function pkceChallenge(verifier) {
  return b64urlEncode(await sha256(verifier));
}

export async function signState(secret, payload) {
  const body = b64urlEncode(encoder.encode(JSON.stringify(payload)));
  return `${body}.${b64urlEncode(await hmac(secret, body))}`;
}

/**
 * Verifies the signature and expiry of a state.
 * @returns {Promise<object|null>} the payload, or null when it is not valid
 */
export async function verifyState(secret, state, now = Date.now()) {
  if (typeof state !== 'string') return null;
  const [body, sig, ...rest] = state.split('.');
  if (!body || !sig || rest.length) return null;
  try {
    const key = await hmacKey(secret, 'verify');
    const ok = await crypto.subtle.verify('HMAC', key, b64urlDecode(sig), encoder.encode(body));
    if (!ok) return null;
    const payload = JSON.parse(decoder.decode(b64urlDecode(body)));
    if (!payload || typeof payload.e !== 'number' || payload.e < now) return null;
    return payload;
  } catch (e) {
    if (e.message === 'LOGIN_STATE_SIGN_SECRET is not set') throw e;
    return null;
  }
}

/**
 * A same-origin path to return to after the login, or `/` when it is anything else, or a
 * login/logout route.
 */
export function safePath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return '/';
  if (path.startsWith('//') || path.startsWith('/\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return '/';
  if (path.startsWith('/.login') || path.startsWith(LOGOUT_PREFIX)) return '/';
  return path;
}

/**
 * Whether a host is a `${ref}--${site}--${org}` host under the login site suffix.
 */
export function isLoginSiteHost(host, suffix) {
  if (!host || !suffix || !host.endsWith(suffix)) return false;
  const parts = host.slice(0, -suffix.length).split('--');
  return parts.length === 3 && parts.every((p) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(p));
}

/**
 * The `org/site` audience (RFC 8707 resource) a login on this host asks IMS for, or null when
 * the host is not a login site host. The ref and suffix are left out, so one token serves every
 * branch of a site and services can check it without knowing the preview domain.
 */
export function siteAudience(host, suffix) {
  if (!isLoginSiteHost(host, suffix)) return null;
  const [, site, org] = host.slice(0, -suffix.length).split('--');
  return `${org}/${site}`;
}
