/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import { daResp, get401 } from '../responses/index.js';
import { isTrustedOrigin } from '../utils/constants.js';

const COOKIE_ATTRIBUTES = 'Secure; Path=/; HttpOnly; SameSite=None; Partitioned';

async function exchangeSiteToken(env, org, site, accessToken) {
  try {
    const response = await fetch(new URL('/auth/adobe/exchange', env.AEM_API), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        org,
        site,
        accessToken,
      }),
    });

    if (!response.ok) {
      // a public site answers 200 with nothing, so a refusal is the one case with no other signal
      console.warn(`the site token exchange for ${org}/${site} answered ${response.status}`);
      return null;
    }

    const data = await response.json();

    // If site doesn't require auth, data will be empty object
    if (!data.siteToken) {
      return null;
    }

    return {
      siteToken: data.siteToken,
      siteTokenExpiry: data.siteTokenExpiry,
    };
  } catch (error) {
    console.error('Error exchanging site token:', error);
    return null;
  }
}

export async function getCookie({ req, env, daCtx }) {
  const { headers } = req;

  if (!isTrustedOrigin(headers.get('Origin'))) return daResp({ body: '403 Forbidden', status: 403, contentType: 'text/plain' });

  const authToken = headers.get('Authorization');
  if (authToken) {
    // Sanitize to JWT-safe chars (base64url + dot separator) to prevent cookie injection
    const cookieValue = authToken.split(' ')[1]?.replace(/[^a-zA-Z0-9\-_.=]/g, '') || null;

    if (cookieValue) {
      const { org, site } = daCtx;

      const respHeaders = new Headers();
      respHeaders.append('Content-Type', 'text/plain');
      respHeaders.append('Set-Cookie', `__Host-auth_token=${cookieValue}; ${COOKIE_ATTRIBUTES}; Max-Age=84600`);
      // These expirations clear only this host's own old cookies.
      respHeaders.append('Set-Cookie', `auth_token=; Max-Age=0; ${COOKIE_ATTRIBUTES}`);
      respHeaders.append('Set-Cookie', `site_token=; Max-Age=0; ${COOKIE_ATTRIBUTES}`);

      // Try to exchange for site token
      if (org && site && !daCtx.siteToken) {
        const siteTokenData = await exchangeSiteToken(env, org, site, cookieValue);
        if (siteTokenData) {
          // Calculate Max-Age based on token expiry time (siteTokenExpiry is in milliseconds)
          const now = Date.now();
          const maxAge = Math.floor((siteTokenData.siteTokenExpiry - now) / 1000);
          respHeaders.append('Set-Cookie', `__Host-site_token=${siteTokenData.siteToken}; ${COOKIE_ATTRIBUTES}; Max-Age=${maxAge}`);
        }
      }

      return new Response('cookie set', { headers: respHeaders });
    }
  }
  return get401();
}
