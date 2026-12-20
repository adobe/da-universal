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

export const TRUSTED_ORIGINS = [
  'https://da.live',
  'https://author.aem.live',
  'https://aem.adobe.com',
  'https://main-ew.d2ue5tepvls5lx.amplifyapp.com',
  'https://experience.adobe.com',
  'https://experience-stage.adobe.com',
  'https://localhost.corp.adobe.com:8080',
];

export const TRUSTED_ORIGINS_PATTERNS = [
  /^https?:\/\/localhost(:\d+)?$/,
  /^https:\/\/[a-zA-Z0-9]+--da-live--adobe\.aem\.(live|page)$/,
  /^https:\/\/[a-z0-9-]+\.d2izcoqra2ta4u\.amplifyapp\.com$/,
];

/**
 * Checks if an origin is trusted by matching against TRUSTED_ORIGINS array
 * and TRUSTED_ORIGINS_PATTERNS regex patterns
 * @param {string} origin - The origin URL to check
 * @returns {boolean} - True if the origin is trusted
 */
export function isTrustedOrigin(origin) {
  if (!origin) return false;

  // Check if origin is in the trusted origins array
  if (TRUSTED_ORIGINS.includes(origin)) return true;

  // Check if origin matches any of the trusted patterns
  return TRUSTED_ORIGINS_PATTERNS.some((pattern) => pattern.test(origin));
}

// the editor recovers off the da:401 meta, so the body is free for a message to the reader
export const unauthorizedHtml = (body = '') => `
<html>
<head>
  <meta name="urn:adobe:aue:system:ab" content="da:401">
  <meta name="urn:adobe:aue:config:extensions" content="https://experience.adobe.com/solutions/CQ-universal-editor-extensions/static-assets/resources/authorbus-handler.html"/>
  <script src="https://universal-editor-service.adobe.io/cors.js" async></script>
</head>
<body>${body}</body>
</html>`;

export const UNAUTHORIZED_HTML_MESSAGE = unauthorizedHtml();

export const DEFAULT_HTML_TEMPLATE = '<body><header></header><main><div></div></main><footer></footer></body>';

export const SITE_NOT_FOUND_HTML_MESSAGE = '<html><body><h1>404: Site not found</h1><p>There is no site at this address.</p></body></html>';

export const SITE_NOT_FOUND_MESSAGE = 'There is no site at this address, so nothing was written.';

export const PREVIEW_FAILED_HTML_MESSAGE = '<html><body><h1>503: Preview host failed</h1><p>The site\'s preview host could not be read. Please retry, or contact your project admin if it persists.</p></body></html>';

export const EDITOR_CONFIG_FAILED_HTML_MESSAGE = '<html><body><h1>503: Editor config failed</h1><p>The editor configuration for this site could not be read. Please retry, or contact your project admin if it persists.</p></body></html>';

export const SITE_LOOKUP_FAILED_HTML_MESSAGE = '<html><body><h1>503: Site lookup failed</h1><p>Whether this site exists could not be determined. Please retry, or contact your project admin if it persists.</p></body></html>';

export const SOURCE_FAILED_HTML_MESSAGE = '<html><body><h1>503: Content store failed</h1><p>The store that holds this document could not be read. Please retry, or contact your project admin if it persists.</p></body></html>';

export const SOURCE_FAILED_MESSAGE = 'The store that holds this document did not answer, so nothing was written. Please retry, or contact your project admin if it persists.';

export const SOURCE_UNDETERMINED_MESSAGE = 'Which store holds this document could not be determined, so nothing was written. Please retry, or contact your project admin if it persists.';

export const SOURCE_BUS_READ_ONLY_MESSAGE = 'This site is on the source bus, which this proxy only reads. Nothing was written, and retrying will not help.';

export const DEFAULT_UNAUTHORIZED_HTML_MESSAGE = '<html><body><h1>401: Unauthorized</h1></body></html>';

// `__Host-` cookies are bound to the exact host that sets them
export const AUTH_COOKIE = '__Host-auth_token';
export const SITE_COOKIE = '__Host-site_token';

// TODO: remove once the unprefixed cookies have expired (auth_token lasts 84600s)
export const LEGACY_AUTH_COOKIE = 'auth_token';
export const LEGACY_SITE_COOKIE = 'site_token';

/** The end of the name of a site's second site for creator changes, `{site}-creator`. */
export const CREATOR_SITE_SUFFIX = '-creator';
