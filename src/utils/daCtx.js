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
import {
  AUTH_COOKIE, LEGACY_AUTH_COOKIE, LEGACY_SITE_COOKIE, SITE_COOKIE,
} from './constants.js';

function getRefSiteOrgPath(hostname, pathname) {
  if (hostname === 'localhost') {
    const [org, site, ...parts] = pathname.substring(1).split('/');
    return {
      ref: 'main',
      site,
      org,
      path: `/${parts.join('/')}`,
      orgSiteInPath: true,
    };
  }
  const parts = hostname.split('.');
  if (parts.length > 2) {
    const subdomainParts = parts[0].split('--');
    if (subdomainParts.length === 3) {
      return {
        ref: subdomainParts[0],
        site: subdomainParts[1],
        org: subdomainParts[2],
        path: pathname,
        orgSiteInPath: false,
      };
    }
  }

  return {
    ref: undefined, site: undefined, org: undefined, path: pathname, orgSiteInPath: false,
  };
}

/**
 * The value of the last cookie with this name. A site can hold both the partitioned cookie
 * gimme_cookie sets and the one /.login sets; the browser sends the newer one last.
 * `__Host-auth_token` never matches `auth_token`: the name must start the cookie.
 */
function getLastCookie(req, name) {
  const cookies = req.headers.get('Cookie') || '';
  const matches = [...cookies.matchAll(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`, 'g'))];
  return matches.at(-1)?.[1];
}

function getAuthToken(req) {
  if (req.headers.get('Authorization')) {
    return req.headers.get('Authorization');
  }

  // TODO: drop the legacy fallback once the unprefixed cookies have expired
  const authToken = getLastCookie(req, AUTH_COOKIE) ?? getLastCookie(req, LEGACY_AUTH_COOKIE);
  return authToken ? `Bearer ${authToken}` : undefined;
}

function getSiteToken(req) {
  const siteTokenHeader = req.headers.get('x-site-token');
  if (siteTokenHeader) {
    return siteTokenHeader;
  }

  // TODO: drop the legacy fallback once the unprefixed cookies have expired
  const siteToken = getLastCookie(req, SITE_COOKIE) ?? getLastCookie(req, LEGACY_SITE_COOKIE);
  return siteToken ? `token ${siteToken}` : undefined;
}

/**
 * Gets Dark Alley Context
 * @param {Request} req The incoming request.
 * @returns {Object} The Dark Alley Context, where `path` is the request pathname
 * (minus the `/org/site` prefix on localhost), `aemPathname` is the path requested
 * from `*.aem.page`, and `sourcePath` is the path requested from the store.
 */
export function getDaCtx(req) {
  const { pathname, hostname, searchParams } = new URL(req.url);

  // TODO this requires some improvements to be more robust
  const {
    org, site, path, ref, orgSiteInPath,
  } = getRefSiteOrgPath(hostname, pathname);

  // Santitize the string
  const lower = path.slice(1).toLowerCase();
  const sanitized = (lower === '' || lower.endsWith('/')) ? `${lower}index` : lower;

  // Get base details
  const [...parts] = sanitized.split('/');

  // Set base details
  const daCtx = {
    path, org, site, ref, isLocal: hostname.endsWith('localhost'), orgSiteInPath,
  };

  // Sanitize the remaining path parts
  const pathParts = parts.filter((part) => part !== '');

  // Get the final source name and its extension
  const filename = pathParts.pop() || '';
  const dotted = filename.includes('.');
  daCtx.ext = dotted ? filename.split('.').pop() : 'html';

  // Set paths for API consumption
  daCtx.aemPathname = path.endsWith('/index') ? path.substring(0, path.length - 5) : path;
  daCtx.sourcePath = `/${[...pathParts, dotted ? filename : `${filename}.html`].join('/')}`;

  const ueService = searchParams.get('ue-service');
  if (ueService !== null) daCtx.ueService = ueService;

  daCtx.authToken = getAuthToken(req);
  daCtx.siteToken = getSiteToken(req);
  return daCtx;
}
