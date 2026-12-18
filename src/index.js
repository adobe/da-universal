/*
 * Copyright 2024 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import { getDaCtx } from './utils/daCtx.js';
import { isTrustedOrigin } from './utils/constants.js';
import { readCreatorSetting } from './utils/creator.js';
import { handleCreatorRequest, isCreatorRequest } from './routes/creator.js';
import { isLoginSiteHost } from './utils/login-state.js';

import getHandler from './handlers/get.js';
import { get404, getRobots } from './responses/index.js';
import headHandler from './handlers/head.js';
import postHandlers from './handlers/post.js';
import unknownHandler from './handlers/unknown.js';
import optionsHandler from './handlers/options.js';

function withCorsHeaders(response, req) {
  const origin = req.headers.get('Origin');
  const headers = new Headers(response.headers);
  if (isTrustedOrigin(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
  } else {
    headers.set('Access-Control-Allow-Origin', '*');
    headers.delete('Access-Control-Allow-Credentials');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-site-token');
  headers.append('Vary', 'Origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function serviceWorkerRemover() {
  const script = "self.addEventListener('install', () => self.skipWaiting());\n"
    + "self.addEventListener('activate', (e) => e.waitUntil(self.registration.unregister()));\n";
  return new Response(script, {
    status: 200,
    headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    // preview sites don't use service workers
    if (req.headers.get('Service-Worker') === 'script'
      && isLoginSiteHost(url.hostname, env.LOGIN_SITE_SUFFIX)) {
      return serviceWorkerRemover();
    }

    if (url.pathname === '/favicon.ico') return get404();
    if (url.pathname === '/robots.txt') return getRobots();
    if (url.pathname.startsWith('/.rum/')) return new Response(null, { status: 200 });

    const daCtx = getDaCtx(req);

    // when CREATOR_LLM is set and it or the secret is not usable (a missing secret too), or the
    // sites setting is not a string or has an unusable entry, one line names the setting and the
    // reason, not its value, for each request that reaches this point
    const { sites, setting, unusable } = readCreatorSetting(env);
    if (unusable) {
      let effect = 'it is not used by the creator';
      if (setting === 'CREATOR_SITES') {
        effect = sites
          ? 'the unusable entry is ignored by the creator'
          : 'the setting is not used by the creator, which is on for no site';
      }
      console.error(`${setting} ${unusable}, so ${effect}`);
    }

    let resp;
    try {
      switch (req.method) {
        case 'OPTIONS':
          // the creator's addresses refuse every method but GET and POST, a preflight too
          resp = isCreatorRequest({ env, daCtx })
            ? await handleCreatorRequest({ req, env, daCtx })
            : await optionsHandler({ req });
          break;
        case 'HEAD':
          resp = await headHandler({ req, env, daCtx });
          break;
        case 'GET':
          resp = await getHandler({ req, env, daCtx });
          break;
        case 'POST':
          resp = await postHandlers({ req, env, daCtx });
          break;
        default:
          resp = isCreatorRequest({ env, daCtx })
            ? await handleCreatorRequest({ req, env, daCtx })
            : unknownHandler();
      }
    } catch (e) {
      console.error(`500 ${req.method} ${url.pathname}: ${e.name}: ${e.message}`, e);
      resp = new Response(null, { status: 500 });
    }
    return withCorsHeaders(resp, req);
  },
};
