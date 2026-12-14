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
import { getAemCtx } from '../utils/aemCtx.js';
import { PREVIEW_HOST, withUpstream } from '../utils/upstream.js';
import { applyQuickEditCompatToScript } from '../utils/quick-edit.js';
import { isLoginSiteHost } from '../utils/login-state.js';

export async function handleAEMProxyRequest({ req, env, daCtx }) {
  const requestUrl = new URL(req.url);
  const isCompatScript = req.method === 'GET' && daCtx.aemPathname.endsWith('/scripts.js');
  const aemCtx = getAemCtx(env, daCtx);
  const { search } = requestUrl;
  const aemUrl = new URL(`${daCtx.aemPathname}${search}`, aemCtx.previewUrl);
  // eslint-disable-next-line no-param-reassign
  req = new Request(aemUrl, req);
  req.headers.set('Origin', new URL(aemCtx.previewUrl).origin);
  // the browser's cookies carry the author's IMS token; aem only needs the site token
  req.headers.delete('Cookie');

  // Add site token if available
  if (daCtx.siteToken) {
    req.headers.set('Authorization', daCtx.siteToken);
  }

  // Read an uncompressed body; re-emitting a decoded body with the origin's encoding garbles it.
  if (isCompatScript) req.headers.delete('Accept-Encoding');

  const response = await withUpstream(PREVIEW_HOST, () => fetch(req, { cf: { cacheTtl: 0 } }));
  if (response.status >= 500) console.warn(`<- ${aemUrl.toString()}. ${response.status} ${response.statusText}`);

  if (req.method === 'HEAD') {
    return new Response(null, response);
  }

  const contentType = (response.headers.get('Content-Type') || '').toLowerCase();
  const isScript = /javascript|ecmascript/.test(contentType);
  const resp = isCompatScript && response.ok && isScript
    ? await applyQuickEditCompatToScript(response)
    : new Response(response.body, response);

  // see the service worker handling in index.js
  if (isScript && isLoginSiteHost(requestUrl.hostname, env.LOGIN_SITE_SUFFIX)) {
    const varied = new Response(resp.body, resp);
    varied.headers.append('Vary', 'Service-Worker');
    return varied;
  }
  return resp;
}
