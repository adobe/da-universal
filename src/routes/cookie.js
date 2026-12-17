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
import { AUTH_COOKIE, SITE_COOKIE, isTrustedOrigin } from '../utils/constants.js';

/**
 * Builds a Set-Cookie value. Defaults match the partitioned cookies `gimme_cookie` sets for
 * editors embedding the site.
 */
export function buildCookie(name, value, {
  maxAge, sameSite = 'None', partitioned = sameSite === 'None', path = '/',
} = {}) {
  let cookie = `${name}=${value}; Secure; Path=${path}; HttpOnly; SameSite=${sameSite}`;
  if (partitioned) cookie += '; Partitioned';
  if (maxAge !== undefined) cookie += `; Max-Age=${maxAge}`;
  return cookie;
}

const AUTH_MAX_AGE = 84600;

export function authTokenCookie(authToken, options = {}) {
  return buildCookie(AUTH_COOKIE, authToken, { ...options, maxAge: AUTH_MAX_AGE });
}

// siteTokenExpiry is in milliseconds
export function siteTokenCookie({ siteToken, siteTokenExpiry }, options = {}) {
  const maxAge = Math.floor((siteTokenExpiry - Date.now()) / 1000);
  return buildCookie(SITE_COOKIE, siteToken, { ...options, maxAge });
}

export async function exchangeSiteToken(env, org, site, accessToken) {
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
      respHeaders.append('Set-Cookie', authTokenCookie(cookieValue));

      // Try to exchange for site token
      if (org && site && !daCtx.siteToken) {
        const siteTokenData = await exchangeSiteToken(env, org, site, cookieValue);
        if (siteTokenData) respHeaders.append('Set-Cookie', siteTokenCookie(siteTokenData));
      }

      return new Response('cookie set', { headers: respHeaders });
    }
  }
  return get401();
}
