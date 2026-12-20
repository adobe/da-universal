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

import { select } from 'hast-util-select';
import { h } from 'hastscript';
import getSiteConfig from '../storage/site.js';
import { CREATOR_SITE_SUFFIX } from './constants.js';

/** The path, after `/{org}/{site}` on localhost, under which the creator's service is reached. */
export const CREATOR_API_PATH = '/.creator/llm';

const SITE_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function readCreatorSites(value) {
  if (value === undefined || value === '') return { sites: [] };
  if (typeof value !== 'string') {
    return {
      setting: 'CREATOR_SITES',
      unusable: 'is not a string',
    };
  }

  let hasUnusable = false;
  const sites = value.split(',').reduce((usable, raw) => {
    const entry = raw.trim().toLowerCase();
    if (!entry) return usable;
    if (entry === '*') {
      usable.push(entry);
      return usable;
    }
    const parts = entry.split('/');
    if (parts.length === 2
      && SITE_NAME.test(parts[0])
      && (parts[1] === '*' || SITE_NAME.test(parts[1]))) {
      usable.push(entry);
    } else {
      hasUnusable = true;
    }
    return usable;
  }, []);

  return {
    sites,
    ...(hasUnusable ? {
      setting: 'CREATOR_SITES',
      unusable: 'has an entry that is not *, org/* or org/site',
    } : {}),
  };
}

/**
 * Reads the creator's service, forwarding secret and enabled sites. The service is not used when
 * its setting is not a string, when its address is not https:, except for http: on this computer,
 * or when it has a query or a fragment, even an empty one, a user name or a password.
 * The secret is not used when it is missing, not a string, shorter than 32 characters, longer than
 * 256, or has a character outside its grammar. A site entry is not used unless it is *, org/* or
 * org/site.
 * @param {object} env
 * @returns {{
 *   service?: URL,
 *   secret?: string,
 *   sites?: string[],
 *   setting?: string,
 *   unusable?: string,
 * }} the usable values; and the name of a setting with an unusable value and why, without
 * repeating its value; neither when the service is not set
 */
export function readCreatorSetting(env) {
  const service = env?.CREATOR_LLM;
  if (!service) return {};
  if (typeof service !== 'string') {
    return { setting: 'CREATOR_LLM', unusable: 'is not a string' };
  }
  let url;
  try {
    url = new URL(service);
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    return { setting: 'CREATOR_LLM', unusable: 'is not an address' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { setting: 'CREATOR_LLM', unusable: 'is not an http: or https: address' };
  }
  if (url.protocol === 'http:'
    && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    return { setting: 'CREATOR_LLM', unusable: 'must use https: away from this computer' };
  }
  if (url.username || url.password) {
    return { setting: 'CREATOR_LLM', unusable: 'has a user name or a password' };
  }
  // an empty query or fragment reads as '' from `search` and `hash`, but stays in the address;
  // a ? after the # belongs to the fragment
  if (url.href.split('#')[0].includes('?')) {
    return { setting: 'CREATOR_LLM', unusable: 'has a query' };
  }
  if (url.href.includes('#')) return { setting: 'CREATOR_LLM', unusable: 'has a fragment' };

  const secret = env.CREATOR_LLM_SECRET;
  if (!secret) return { setting: 'CREATOR_LLM_SECRET', unusable: 'is missing' };
  if (typeof secret !== 'string') {
    return { setting: 'CREATOR_LLM_SECRET', unusable: 'is not a string' };
  }
  if (secret.length < 32) {
    return { setting: 'CREATOR_LLM_SECRET', unusable: 'is shorter than 32 characters' };
  }
  if (secret.length > 256) {
    return { setting: 'CREATOR_LLM_SECRET', unusable: 'is longer than 256 characters' };
  }
  if (/[^A-Za-z0-9._~+/=-]/.test(secret)) {
    return { setting: 'CREATOR_LLM_SECRET', unusable: 'has a character it cannot have' };
  }
  return { service: url, secret, ...readCreatorSites(env.CREATOR_SITES) };
}

/**
 * @param {object} env
 * @returns {URL | undefined} the service, or undefined when either setting is not usable
 */
export function getCreatorService(env) {
  return readCreatorSetting(env).service;
}

function siteIsNamed(sites, daCtx) {
  if (!Array.isArray(sites) || typeof daCtx?.org !== 'string' || typeof daCtx?.site !== 'string') {
    return false;
  }
  if (!daCtx.org.length || !daCtx.site.length) return false;
  const org = daCtx.org.toLowerCase();
  const site = daCtx.site.toLowerCase();
  return sites.includes('*') || sites.includes(`${org}/*`) || sites.includes(`${org}/${site}`);
}

/**
 * @param {object} env
 * @param {object} daCtx
 * @returns {boolean} whether all settings are usable and the request's page site is named
 */
export function isCreatorEnabled(env, daCtx) {
  const { service, secret, sites } = readCreatorSetting(env);
  return Boolean(service && secret && siteIsNamed(sites, daCtx));
}

/**
 * The absolute address of the forward for this page.
 * @param {URL} requestUrl
 * @param {object} daCtx
 * @returns {string}
 */
export function getCreatorApiBase(requestUrl, daCtx) {
  const prefix = daCtx.orgSiteInPath ? `/${daCtx.org}/${daCtx.site}` : '';
  return `${requestUrl.origin}${prefix}${CREATOR_API_PATH}`;
}

/**
 * Chooses the site whose code the overlay changes.
 * @param {object} env
 * @param {object} daCtx
 * @param {{
 *   code: {owner: string|undefined, repo: string|undefined},
 *   onSourceBus: boolean,
 *   org: string,
 *   site: string,
 * }} pageSite
 * @returns {Promise<{org: string, site: string, ref: string}>}
 */
export async function getCreatorSite(env, daCtx, pageSite) {
  const ownSite = { org: daCtx.org, site: daCtx.site, ref: daCtx.ref };
  if (daCtx.ref !== 'main' || pageSite.onSourceBus) return ownSite;

  const creatorSite = { org: daCtx.org, site: `${daCtx.site}${CREATOR_SITE_SUFFIX}`, ref: 'main' };
  let config;
  try {
    config = await getSiteConfig(env, creatorSite);
  } catch (e) {
    const cause = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    console.warn(`creator site lookup failed for ${creatorSite.org}/${creatorSite.site}: ${cause}`);
    return ownSite;
  }

  const creatorOwner = config.code?.owner;
  const creatorRepo = config.code?.repo;
  const pageOwner = pageSite.code?.owner;
  const pageRepo = pageSite.code?.repo;
  if (config.exists
    && !config.onSourceBus
    // the two folders are compared without regard to case
    && config.org?.toLowerCase() === pageSite.org?.toLowerCase()
    && config.site?.toLowerCase() === pageSite.site?.toLowerCase()
    && typeof creatorOwner === 'string' && creatorOwner.length
    && typeof creatorRepo === 'string' && creatorRepo.length
    && typeof pageOwner === 'string' && pageOwner.length
    && typeof pageRepo === 'string' && pageRepo.length
    // owner and repository are each compared without regard to case
    && (creatorOwner.toLowerCase() !== pageOwner.toLowerCase()
      || creatorRepo.toLowerCase() !== pageRepo.toLowerCase())
    && typeof config.head === 'string' && config.head.trim().length) {
    return creatorSite;
  }
  return ownSite;
}

/**
 * The page's address on the site's preview host, which is how the overlay names the page. It is
 * the document that was read, so it is lower-case as the store reads it, and an index is its
 * folder.
 * @param {object} daCtx daCtx.sourcePath is that document's path, with `.html`
 * @param {object} aemCtx
 * @returns {string}
 */
export function getCreatorPageUrl(daCtx, aemCtx) {
  const page = daCtx.sourcePath.replace(/\.html$/, '').replace(/\/index$/, '/');
  return `${aemCtx.previewUrl}${page}`;
}

// gives a link to another page of the same origin the `creator` parameter before the browser
// follows it. One listener on the document, in the capture phase, also covers the links that the
// site's scripts add later. A link that only moves to a fragment of this page is left alone.
const KEEP_MODE_ON_LINKS = `document.addEventListener('click', (event) => {
  const link = event.target?.closest?.('a[href], area[href]');
  if (!link) return;
  let url;
  try {
    url = new URL(link.getAttribute('href'), document.baseURI);
  } catch (e) {
    return;
  }
  if (url.origin !== location.origin || url.protocol !== location.protocol) return;
  const page = (href) => href.split('#')[0];
  if (url.href.includes('#') && page(url.href) === page(location.href)) return;
  if (url.searchParams.has('creator')) return;
  url.search = url.search ? url.search + '&creator' : '?creator';
  link.setAttribute('href', url.href);
}, true);`;

// the page's address is written as a JSON string literal in which `<`, `>`, `&`, U+2028 and
// U+2029 are `\u` escapes, so the script element reads it as one string whatever it holds
const SCRIPT_UNSAFE = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

function toScriptString(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => SCRIPT_UNSAFE[c]);
}

function inlineScript(pageUrl) {
  return `window.__SL_PAGE_URL = ${toScriptString(pageUrl)};\n${KEEP_MODE_ON_LINKS}`;
}

/**
 * Inserts the creator's scripts before the first external or module head script, or at the
 * head's end.
 * @param {import('hast').Root} tree The document tree (mutated in place)
 * @param {{ pageUrl: string, apiBase: string }} target
 * @param {string | undefined} [nonce] CSP nonce for injected scripts
 */
export function applyCreatorToDocument(tree, { pageUrl, apiBase }, nonce) {
  const withNonce = nonce === undefined ? {} : { nonce };
  const scripts = [
    h('script', withNonce, inlineScript(pageUrl)),
    h('script', {
      src: `${apiBase}/overlay.js`,
      'data-api': apiBase,
      'data-mode': 'viewer',
      'data-auth': 'forwarded',
      defer: true,
      ...withNonce,
    }),
  ];
  const head = select('head', tree);
  const firstAfterParsing = head.children.findIndex(
    (node) => node.tagName === 'script'
      && (node.properties.src !== undefined
        || (typeof node.properties.type === 'string'
          && node.properties.type.trim().toLowerCase() === 'module')),
  );
  const position = firstAfterParsing === -1 ? head.children.length : firstAfterParsing;
  head.children.splice(position, 0, ...scripts);
}
