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

import { daResp } from '../responses/index.js';
import {
  CREATOR_API_PATH, isCreatorEnabled, readCreatorSetting,
} from '../utils/creator.js';

const CREATOR_PREFIX = '/.creator/';
const FORWARD_PREFIX = `${CREATOR_API_PATH}/`;
// the tool's largest ordinary request is a page picture of a few hundred kilobytes
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// for the body of a request to arrive, and for the service's answer's headers
const TIME_LIMIT_MS = 30_000;
const ALLOW = 'GET, POST';
const REQUEST_HEADERS = ['accept', 'content-type', 'x-sl-confirmed'];
// the only header of the service's answer that is passed back
const RESPONSE_HEADER = 'content-type';
// on every answer of the forward. They do nothing to a script, a JSON answer or an event stream
// the page asked for; they keep an answer from being kept by a shared cache under its address
// alone, from being sniffed into another type, from running as a page of the preview's origin,
// and from being read by a page of another origin in a browser that sends no fetch metadata
const ANSWER_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': 'sandbox',
  'cross-origin-resource-policy': 'same-origin',
};
// what a browser loads as a document, which would show the answer with the preview's rights
const DOCUMENT_DESTINATIONS = ['document', 'iframe', 'frame', 'embed', 'object'];

/**
 * Whether the creator answers this request. Only when the settings enable the request's site;
 * then every path under /.creator/ is its own as the store reads it, with its escapes decoded,
 * lower-cased and without empty segments, since `/.CREATOR/x`, `//.creator/x` or `/.%63reator/x`
 * would reach the same document. A path that does not decode is not its own. Otherwise no request
 * is the creator's.
 * @param {object} args
 * @param {object} args.env
 * @param {object} args.daCtx daCtx.sourcePath is the store's path of the request
 * @returns {boolean}
 */
export function isCreatorRequest({ env, daCtx }) {
  let path;
  try {
    const decoded = decodeURIComponent(daCtx.sourcePath).toLowerCase();
    const segments = decoded.split('/').filter(Boolean);
    path = `/${segments.join('/')}`;
  } catch (e) {
    if (!(e instanceof URIError)) throw e;
    return false;
  }
  return path.startsWith(CREATOR_PREFIX) && isCreatorEnabled(env, daCtx);
}

/** The caller is a script that parses JSON, so every refusal is JSON. A HEAD gets no body. */
function refuse(req, status, error, headers = {}) {
  const all = { ...ANSWER_HEADERS, ...headers };
  if (req.method === 'HEAD') return new Response(null, { status, headers: all });
  return daResp({
    body: JSON.stringify({ error }), status, contentType: 'application/json', headers: all,
  });
}

/**
 * Anything in a page of the same origin may reach the service with the author's token. Refuse a
 * page of another origin, a link opened by the author, and anything the browser would show as a
 * document. A client that is no browser sends none of these headers.
 */
function notFromThePage(req) {
  const { headers } = req;
  if (headers.get('sec-fetch-mode')?.toLowerCase() === 'navigate') return true;
  if (DOCUMENT_DESTINATIONS.includes(headers.get('sec-fetch-dest')?.toLowerCase())) return true;
  const site = headers.get('sec-fetch-site');
  if (site !== null) return site !== 'same-origin';
  const origin = headers.get('origin');
  return origin !== null && origin !== new URL(req.url).origin;
}

/**
 * Whether the token is the `auth_token` cookie, which daCtx reads when there is no authorization
 * header. The browser adds a cookie to a link or an image of another site too, and a browser that
 * sends no fetch metadata sends no origin with those either, so only `sec-fetch-site` can say that
 * the page itself asks. A page of another origin cannot set the authorization header without a
 * preflight, and a preflight here is refused.
 */
function tokenFromCookie(req) {
  return !req.headers.get('authorization');
}

function authTokenCookies(req) {
  return (req.headers.get('cookie') || '').split(';').reduce((values, part) => {
    const cookie = part.trim();
    const equals = cookie.indexOf('=');
    const name = equals === -1 ? cookie : cookie.slice(0, equals);
    if (name === 'auth_token') values.push(equals === -1 ? '' : cookie.slice(equals + 1));
    return values;
  }, []);
}

/**
 * Refuses what a service that decodes the path once more could read as another host or a step
 * up: an escaped dot, slash, backslash, percent sign or semicolon, a semicolon (a path parameter,
 * which some servers drop, so `..;` reads as `..`), an empty segment, a `.` or `..` segment, or an
 * escape that is not valid. A literal backslash never gets here: the URL parser has turned it into
 * a slash before this code runs.
 */
function leavesService(rest) {
  if (/%(2e|2f|5c|25|3b)|;|^\/|\/\//i.test(rest)) return true;
  return rest.split('/').some((segment) => {
    try {
      decodeURIComponent(segment);
    } catch (e) {
      if (!(e instanceof URIError)) throw e;
      return true;
    }
    return segment === '.' || segment === '..';
  });
}

/**
 * Builds the service's address from the setting, then checks that it is still on the
 * setting's origin and inside its path.
 * @returns {URL | undefined}
 */
function serviceAddress(service, rest, search) {
  const basePath = service.pathname.endsWith('/') ? service.pathname : `${service.pathname}/`;
  const target = new URL(`${service.origin}${basePath}${rest}${search}`);
  if (target.origin !== service.origin || !target.pathname.startsWith(basePath)) return undefined;
  return target;
}

function withoutSls(search) {
  if (!search) return '';
  const kept = search.slice(1).split('&').filter((part) => {
    const name = new URLSearchParams(part).keys().next().value;
    return name !== 'sls';
  });
  return kept.length ? `?${kept.join('&')}` : '';
}

/**
 * Reads the body within the time limit, in chunks as they come, up to the limit, and joins them
 * once at the end, so the peak is about twice the body. A content-length over the limit is
 * refused before a byte is read, but no memory is reserved on its word: requests that say 4 MB
 * and then send nothing would hold it for the whole time limit. Stops reading as soon as the body
 * is longer than it said or than the limit, or when the time is up. The reader is released on
 * every path, and cancelled on those that stop early.
 * @returns {Promise<{ body?: Uint8Array, status?: number }>} the body, or the status refusing it
 */
async function readBody(req, ms) {
  const declared = req.headers.get('content-length');
  const length = declared !== null && /^\d+$/.test(declared) ? Number(declared) : undefined;
  if (length > MAX_BODY_BYTES) return { status: 413 };
  if (!req.body) return { body: new Uint8Array(0) };

  const limit = length ?? MAX_BODY_BYTES;
  const chunks = [];
  let size = 0;
  const reader = req.body.getReader();
  // when the time is up, cancelling ends the read that is waiting. A race against a timer is not
  // used: each race would leave a reaction on the timer that keeps its chunk alive until the end.
  // Cancelling is not awaited, here or below, since a body that does not arrive may not end its
  // reading either
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    reader.cancel().catch(() => {});
  }, ms);
  try {
    for (;;) {
      let read;
      try {
        // eslint-disable-next-line no-await-in-loop
        read = await reader.read();
      } catch (e) {
        // in Workers a cancelled read rejects; in Node it resolves as done, below. Any other
        // error is a body that broke off, a client that went away
        return { status: late ? 408 : 400 };
      }
      if (late) return { status: 408 };
      if (read.done) break;
      if (size + read.value.byteLength > limit) {
        reader.cancel().catch(() => {});
        return { status: 413 };
      }
      chunks.push(read.value);
      size += read.value.byteLength;
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  chunks.forEach((chunk) => {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  });
  return { body };
}

/**
 * Fetches with a limit on the time to the answer's headers only. The timer is cleared once they
 * are there, so nothing but the service or the page ends a body that streams for longer.
 */
async function fetchWithin(ms, url, init) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer headers within ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([fetch(url, { ...init, signal: controller.signal }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Passes a request under /.creator/llm/ on to the creator's service with the author's token.
 * @param {object} args
 * @param {Request} args.req
 * @param {object} args.env
 * @param {object} args.daCtx
 * @param {number} [args.headersTimeoutMs] how long the service has to send its answer's headers
 * @param {number} [args.bodyTimeoutMs] how long the page has to send the body of a POST
 * @returns {Promise<Response>}
 */
export async function handleCreatorRequest({
  req, env, daCtx, headersTimeoutMs = TIME_LIMIT_MS, bodyTimeoutMs = TIME_LIMIT_MS,
}) {
  const { service, secret } = readCreatorSetting(env);
  // a name without a site has no page that could ask
  if (!service || !secret || !isCreatorEnabled(env, daCtx)
    || !daCtx.site || !daCtx.path.startsWith(FORWARD_PREFIX)) {
    return refuse(req, 404, 'There is nothing at this address.');
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return refuse(req, 405, 'Only GET and POST are allowed here.', { Allow: ALLOW });
  }
  if (notFromThePage(req)) return refuse(req, 403, 'Only the page itself can use the creator.');
  if (!daCtx.authToken) return refuse(req, 401, 'Sign in to use the creator.');
  const fromCookie = tokenFromCookie(req);
  // any other sec-fetch-site was refused above
  if (fromCookie && req.headers.get('sec-fetch-site') === null) {
    return refuse(req, 403, 'This browser does not say where its requests come from, so the creator cannot tell that the page itself asks.');
  }
  if (fromCookie) {
    const cookies = authTokenCookies(req);
    if (cookies.length !== 1 || daCtx.authToken !== `Bearer ${cookies[0]}`) {
      return refuse(req, 400, 'The cookie does not name exactly one auth_token.');
    }
    if (req.method === 'POST' && !['cors', 'same-origin'].includes(req.headers.get('sec-fetch-mode'))) {
      return refuse(req, 403, 'A POST using the auth_token cookie must come from fetch or XMLHttpRequest.');
    }
  }

  const rest = daCtx.path.slice(FORWARD_PREFIX.length);
  const search = withoutSls(new URL(req.url).search);
  const target = !leavesService(rest) && serviceAddress(service, rest, search);
  if (!target) return refuse(req, 400, 'This address is not allowed.');

  const headers = new Headers({
    authorization: daCtx.authToken,
    'x-sl-forwarded': secret,
  });
  REQUEST_HEADERS.forEach((name) => {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  });

  let body;
  if (req.method === 'POST') {
    const read = await readBody(req, bodyTimeoutMs);
    if (read.status === 413) return refuse(req, 413, 'The request is larger than 4 MB, or than it says.');
    if (read.status === 408) return refuse(req, 408, 'The request body did not arrive in time.');
    if (read.status === 400) return refuse(req, 400, 'The request body broke off before it ended.');
    body = read.body;
  }

  let response;
  try {
    // cacheTtl, even 0, would make the runtime cache the answer whatever its headers say; a
    // negative time for every status keeps it from caching at all. `cache: 'no-store'` needs a
    // newer compatibility date than this worker's
    response = await fetchWithin(headersTimeoutMs, target, {
      method: req.method,
      headers,
      body,
      redirect: 'manual',
      cf: { cacheTtlByStatus: { '100-599': -1 } },
    });
  } catch (e) {
    console.warn(`502 ${req.method} ${FORWARD_PREFIX}${rest}, ${e?.name}: ${e?.message}`);
    return refuse(req, 502, 'The creator service did not answer.');
  }

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    console.warn(`502 ${req.method} ${FORWARD_PREFIX}${rest}, the service answered ${response.status}`);
    await response.body?.cancel();
    return refuse(req, 502, 'The creator service answered with a redirect.');
  }

  const passed = new Headers(ANSWER_HEADERS);
  const type = response.headers.get(RESPONSE_HEADER);
  if (type !== null) passed.set(RESPONSE_HEADER, type);
  // the body is passed on as a stream, so each event of a long answer reaches the page when sent
  return new Response(response.body, { status: response.status, headers: passed });
}
