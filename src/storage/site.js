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

import { CREATOR_SITE_SUFFIX } from '../utils/constants.js';

const TIMEOUT_MS = 5 * 1000;
const NO_SITE = { exists: false, head: undefined, onSourceBus: false };
const DA_CONTENT_URL = /^(https:\/\/[^/]+)(\/.*)$/;
const DA_CONTENT_ORIGIN = 'https://content.da.live';
const DA_CONTENT_PATH = /^\/([a-z0-9-]+)\/([a-z0-9-]+)\/?$/;

/**
 * The path of a content source url in DA, or undefined when it is not one. An environment with a DA
 * of its own names that content origin in `DA_CONTENT`; the production origin always counts, since
 * a site has one config for every environment.
 */
function daContentPath(env, contentUrl) {
  if (typeof contentUrl !== 'string') return undefined;
  const [, origin, path] = DA_CONTENT_URL.exec(contentUrl.replace(/^https:\/\/[^/]+/i, (o) => o.toLowerCase())) ?? [];
  return origin && [DA_CONTENT_ORIGIN, env.DA_CONTENT].includes(origin) ? path : undefined;
}

/**
 * Asks the config service whether a site exists, what its head.html is and which store holds it.
 *
 * A site behind Helix authentication refuses `{ref}--{site}--{org}.aem.page/head.html` without a
 * site token, and the config service does not. `contentSource` names the store: `type: sourcebus`,
 * or, in a config saved before that type existed, a `type: markup` url on the source bus.
 *
 * Throws on any refusal but a 404, which is the only status that means there is no such site. A ref
 * that was never built exists and has no head.html, which is a 200 with an empty head.
 *
 * @param {Object} env worker env. `HLX_CONFIG_SERVICE` is where the lookup goes,
 * `HLX_CONFIG_SERVICE_TOKEN` authorizes it, `AEM_API` is the source bus and `DA_CONTENT`, when set,
 * is this environment's own DA content origin
 * @param {Object} daCtx
 * @returns {Promise<{
 *   exists: boolean,
 *   code?: {owner: string|undefined, repo: string|undefined},
 *   head: string|undefined,
 *   onSourceBus: boolean,
 *   org?: string,
 *   site?: string,
 * }>}
 */
export default async function getSiteConfig(env, daCtx) {
  const { org, site, ref } = daCtx;
  if (!org || !site) return NO_SITE;

  const url = new URL(`/${ref}--${site}--${org}/config.json?scope=pipeline`, env.HLX_CONFIG_SERVICE);
  // an unset token goes out as the string "undefined", so the lookup still runs and still fails,
  // and only the log says the worker is the one at fault
  if (!env.HLX_CONFIG_SERVICE_TOKEN) {
    console.error('no HLX_CONFIG_SERVICE_TOKEN, this worker is misconfigured and every site lookup will be refused');
  }
  const response = await fetch(url, {
    headers: {
      'x-access-token': env.HLX_CONFIG_SERVICE_TOKEN,
      'x-backend-type': 'aws',
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (response.status === 404) return NO_SITE;
  if (response.status === 401 || response.status === 403) {
    const token = env.HLX_CONFIG_SERVICE_TOKEN ? 'present' : 'missing';
    throw new Error(`the config service answered ${response.status}, HLX_CONFIG_SERVICE_TOKEN ${token}`);
  }
  if (!response.ok) throw new Error(`the config service answered ${response.status}`);

  const {
    owner, repo, head, contentSource,
  } = await response.json();
  const onSourceBus = contentSource?.type === 'sourcebus'
    || Boolean(contentSource?.url?.startsWith(`${env.AEM_API}/`));
  const daPath = daContentPath(env, contentSource?.url);
  const daContent = !onSourceBus && daPath ? DA_CONTENT_PATH.exec(daPath) : null;
  // a site named `{name}-creator` reads the folder `{org}/{name}` of its own org when its content
  // source names it; in every other case a site reads its own folder. Org and names are compared
  // without regard to case
  const ownOrg = org.toLowerCase();
  const ownSite = site.toLowerCase();
  const pageName = ownSite.endsWith(CREATOR_SITE_SUFFIX)
    ? ownSite.slice(0, -CREATOR_SITE_SUFFIX.length)
    : undefined;
  const inOwnOrg = daContent?.[1] === ownOrg;
  const readsPageSite = inOwnOrg && daContent[2] === pageName;
  const namesOwnFolder = inOwnOrg && daContent[2] === ownSite;
  if (daContent && !readsPageSite && !namesOwnFolder) {
    console.warn(`${url} has a content source that names another site's folder, reading the site's own folder ${org}/${site}`);
  }
  // a config that names no store is read as legacy
  if (!onSourceBus && !contentSource?.url) {
    console.warn(`${url} named no content source, reading ${org}/${site} as legacy`);
  }

  return {
    exists: true,
    code: {
      owner: typeof owner === 'string' && owner.length ? owner : undefined,
      repo: typeof repo === 'string' && repo.length ? repo : undefined,
    },
    head: head?.html,
    onSourceBus,
    org: readsPageSite ? daContent[1] : org,
    site: readsPageSite ? daContent[2] : site,
  };
}
