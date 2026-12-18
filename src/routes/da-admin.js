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
import { fromHtml } from 'hast-util-from-html';
import { select } from 'hast-util-select';
import { toHtml } from 'hast-util-to-html';
import { minifyWhitespace } from 'hast-util-minify-whitespace';
import putHelper from '../helpers/source.js';
import { removeUEAttributes, unwrapParagraphs } from '../ue/attributes.js';
import { applyUEInstrumentation } from '../ue/ue.js';
import { composeHtml, serializeHtml } from '../render/compose.js';
import applyCsp from '../render/csp.js';
import { getAemCtx, getAEMHtml } from '../utils/aemCtx.js';
import {
  applyQuickEditToDocument, buildQuickEditNotFoundResponse,
} from '../utils/quick-edit.js';
import {
  applyCreatorToDocument,
  getCreatorApiBase,
  getCreatorPageUrl,
  getCreatorSite,
  isCreatorEnabled,
} from '../utils/creator.js';
import {
  daResp, empty503, get401, get404, get415, get503, head401, head404, post404, post405, post503,
} from '../responses/index.js';
import {
  DEFAULT_HTML_TEMPLATE,
  SITE_LOOKUP_FAILED_HTML_MESSAGE,
  PREVIEW_FAILED_HTML_MESSAGE,
  EDITOR_CONFIG_FAILED_HTML_MESSAGE,
  SITE_NOT_FOUND_HTML_MESSAGE,
  SITE_NOT_FOUND_MESSAGE,
  SOURCE_BUS_READ_ONLY_MESSAGE,
  SOURCE_UNDETERMINED_MESSAGE,
  SOURCE_FAILED_HTML_MESSAGE,
  SOURCE_FAILED_MESSAGE,
  unauthorizedHtml,
} from '../utils/constants.js';
import { loginPrompt } from './login.js';
import { getEditorConfig } from '../storage/config.js';
import getSiteConfig from '../storage/site.js';
import getStore from '../storage/store.js';
import { restoreAbsoluteImages } from '../render/rewrite-images.js';
import {
  CONTENT_STORE,
  PREVIEW_HOST,
  EDITOR_CONFIG,
  SITE_LOOKUP,
  UpstreamError,
  withUpstream,
} from '../utils/upstream.js';

const HTML_POST_TYPE = 'text/html';

/** Names the upstream that failed, since the default body names the store. */
const UPSTREAM_FAILURE_HTML = {
  [PREVIEW_HOST]: PREVIEW_FAILED_HTML_MESSAGE,
  [EDITOR_CONFIG]: EDITOR_CONFIG_FAILED_HTML_MESSAGE,
  [SITE_LOOKUP]: SITE_LOOKUP_FAILED_HTML_MESSAGE,
};
// a write reaches no store until the lookup answers, so a failed lookup says the destination is
// undetermined, not that the store failed
const UPSTREAM_FAILURE_TEXT = {
  [SITE_LOOKUP]: SOURCE_UNDETERMINED_MESSAGE,
};

/**
 * An UpstreamError is retryable, so it is answered 503. Anything else reaches the worker boundary
 * in src/index.js, which logs it and answers 500.
 */
function refuseUpstreamFailure(e, method, sourcePath) {
  if (!(e instanceof UpstreamError)) throw e;
  console.warn(`503 ${method} ${sourcePath}, ${e.message}`);
  if (method === 'HEAD') return empty503(e.message);
  if (method === 'POST') {
    return post503(UPSTREAM_FAILURE_TEXT[e.upstream] ?? SOURCE_FAILED_MESSAGE, e.message);
  }
  return get503(UPSTREAM_FAILURE_HTML[e.upstream] ?? SOURCE_FAILED_HTML_MESSAGE, e.message);
}

export function isHtmlPostType(type) {
  if (!type) return true;
  return type.split(';')[0].trim().toLowerCase() === HTML_POST_TYPE;
}

async function getFileBody(data) {
  const text = await data.text();
  return { body: text, type: data.type };
}

function getTextBody(data) {
  // TODO: This will only handle text data, need to handle other types
  return { body: data, type: 'text/html' };
}

async function getPageTemplate(env, daCtx, aemCtx) {
  // answers null for a site with no config, so any other failure throws
  const config = await withUpstream(EDITOR_CONFIG, () => getEditorConfig(env, daCtx));

  // Search whether a template is configured for this path
  const matchingTemplates = config
    ?.filter((conf) => conf.key === 'editor.ue.template')
    .map((conf) => {
      const [prefix, template] = conf.value.split('=');
      return { prefix, template };
    })
    .filter(({ prefix, template }) => prefix && template && daCtx.path.startsWith(prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length);

  if (!matchingTemplates || matchingTemplates.length <= 0) {
    return DEFAULT_HTML_TEMPLATE;
  }

  const templatePath = matchingTemplates[0].template;
  const templateHtml = await withUpstream(PREVIEW_HOST, () => getAEMHtml(aemCtx, templatePath));
  if (templateHtml) {
    return templateHtml;
  }

  return DEFAULT_HTML_TEMPLATE;
}

/**
 * Reads the document from the store that holds the site.
 *
 * Sets `noSuchSite` when there is no such site, `response` otherwise.
 *
 * @returns {Promise<{
 *   response?: Response,
 *   noSuchSite?: boolean,
 *   head?: string,
 *   contentSource?: {org: string, site: string},
 *   site?: {
 *     code: {owner: string|undefined, repo: string|undefined},
 *     onSourceBus: boolean,
 *     org: string,
 *     site: string,
 *   },
 * }>}
 * @throws {UpstreamError} when the lookup or the store fails
 */
async function readSource(env, daCtx, init) {
  const site = await withUpstream(SITE_LOOKUP, () => getSiteConfig(env, daCtx));

  if (!site.exists) {
    console.log(`404 ${init.method} ${daCtx.sourcePath}, there is no site ${daCtx.org}/${daCtx.site}`);
    return { noSuchSite: true };
  }

  const store = getStore(env, daCtx, site.onSourceBus, site.org, site.site);
  return {
    response: await withUpstream(CONTENT_STORE, () => store.fetch(store.url, init)),
    head: site.head,
    contentSource: { org: site.org, site: site.site },
    site,
  };
}

async function sourceGet({ req, env, daCtx }) {
  const { ext, authToken } = daCtx;

  // check if Authorization header is present
  if (!authToken) {
    return get401(unauthorizedHtml(loginPrompt(new URL(req.url), env)));
  }

  // determine the request type before `req` is reassigned to the admin request.
  // the creator mode, when its settings enable this site, replaces every other layer; quick-edit
  // comes next; UE is gated on its hosted suffixes or configured local host; preview hosts render
  // the composed page as-is.
  const url = new URL(req.url);
  const isCreator = url.searchParams.has('creator') && isCreatorEnabled(env, daCtx);
  const quickEditRef = url.searchParams.get('quick-edit');
  const isQuickEdit = quickEditRef !== null;
  const isUE = url.hostname.endsWith('.ue.da.live')
    || url.hostname.endsWith('.stage-ue.da.live')
    || url.host === env.UE_HOST;

  const headers = new Headers();
  headers.set('Authorization', authToken);

  if (ext !== 'html') {
    // for non-HTML files, simply proxy the request without processing. A refusal is passed on as
    // itself: nothing renders an image, so the da:401 shell would only corrupt it.
    const { response, noSuchSite } = await readSource(env, daCtx, { method: 'GET', headers });
    if (noSuchSite) return get404();
    if (response.status >= 500) console.warn(`<- ${daCtx.sourcePath}. ${response.status} ${response.statusText}`);
    return response;
  }

  const aemCtx = getAemCtx(env, daCtx);
  const {
    response: sourceResp,
    noSuchSite,
    head: headHtml,
    contentSource,
    site,
  } = await readSource(env, daCtx, { method: 'GET', headers });

  if (noSuchSite) {
    // quick-edit still needs a working shell (with the import map) so the editor
    // can load into this page, even when the site does not exist.
    if (isQuickEdit) {
      return buildQuickEditNotFoundResponse(quickEditRef);
    }
    return get404(SITE_NOT_FOUND_HTML_MESSAGE);
  }

  if (sourceResp.status >= 500) console.warn(`<- ${daCtx.sourcePath}. ${sourceResp.status} ${sourceResp.statusText}`);

  // the store is the only thing to see the token, and the authorbus extension recovers off the
  // da:401 meta rather than the status, so a refusal from the store gets that shell
  if (sourceResp.status === 401 || sourceResp.status === 403) {
    // a 403 is a signed-in reader without access, whom signing in again would not help
    const prompt = sourceResp.status === 401 ? loginPrompt(url, env) : '';
    return daResp({ body: unauthorizedHtml(prompt), status: sourceResp.status, contentType: 'text/html' });
  }

  // only a 404 means "this document is not here". Composing the starter template over anything
  // else hands the author a blank page to save over a document that exists.
  if (sourceResp.status !== 200 && sourceResp.status !== 404) {
    return sourceResp;
  }

  // use the stored content when available, otherwise fall back to a template. the body arrives
  // after the status, so a read that stops here is still the store's
  const bodyHtml = sourceResp.status === 200
    ? await withUpstream(CONTENT_STORE, () => sourceResp.text())
    : await getPageTemplate(env, daCtx, aemCtx);

  // builds the page without head.html, which a ref that was never built does not have. the read
  // composing makes of the preview host names that upstream itself, and the rest of composing
  // walks the stored document, where a throw is the worker's own
  const documentTree = await composeHtml(
    daCtx,
    aemCtx,
    bodyHtml,
    headHtml ?? '',
    contentSource,
  );
  const nonce = applyCsp(documentTree);

  // layer the request-specific instrumentation on top of the composed page
  if (isCreator) {
    const creatorSite = await getCreatorSite(env, daCtx, site);
    const creatorAemCtx = getAemCtx(env, { ...daCtx, ...creatorSite });
    applyCreatorToDocument(documentTree, {
      pageUrl: getCreatorPageUrl(daCtx, creatorAemCtx),
      apiBase: getCreatorApiBase(url, daCtx),
    }, nonce);
  } else if (isQuickEdit) {
    // the composed head owns its policy because applyCsp rewrote it
    applyQuickEditToDocument(documentTree, nonce, quickEditRef);
  } else if (isUE) {
    await applyUEInstrumentation(documentTree, daCtx, aemCtx, nonce);
  }

  const body = serializeHtml(documentTree);

  return daResp({
    status: 200,
    body,
    contentLength: body.length,
    contentType: 'text/html; charset=utf-8',
  });
}

/** Wraps sourceGet, turning a failed upstream read into a 503 in HTML the editor renders. */
export async function daSourceGet({ req, env, daCtx }) {
  try {
    return await sourceGet({ req, env, daCtx });
  } catch (e) {
    return refuseUpstreamFailure(e, 'GET', daCtx.sourcePath);
  }
}

async function sourceHead({ env, daCtx }) {
  const { authToken } = daCtx;

  if (!authToken) {
    return head401();
  }

  const headers = new Headers();
  headers.set('Authorization', authToken);

  const { response, noSuchSite } = await readSource(env, daCtx, { method: 'HEAD', headers });
  if (noSuchSite) return head404();
  if (response.status >= 500) console.warn(`<- HEAD ${daCtx.sourcePath}. ${response.status} ${response.statusText}`);
  return new Response(null, { status: response.status, headers: response.headers });
}

/** Wraps sourceHead, turning a failed upstream read into a bodyless 503. */
export async function daSourceHead({ env, daCtx }) {
  try {
    return await sourceHead({ env, daCtx });
  } catch (e) {
    return refuseUpstreamFailure(e, 'HEAD', daCtx.sourcePath);
  }
}

async function sourcePost({ req, env, daCtx }) {
  const { sourcePath, ext, authToken } = daCtx;

  // the body is rewritten as HTML below, so anything but an HTML document would be
  // written back mangled onto the key GET reads
  if (ext !== 'html') {
    console.log(`415 POST ${sourcePath}, not an HTML document`);
    return get415();
  }

  const obj = await putHelper(req, env, daCtx);
  if (obj && obj.data) {
    const isFile = obj.data instanceof File;
    if (isFile && !isHtmlPostType(obj.data.type)) {
      return get415();
    }

    // resolved before the document is read and rewritten, since a write with nowhere to go is
    // refused whatever the document turns out to be
    const site = await withUpstream(
      SITE_LOOKUP,
      () => getSiteConfig(env, daCtx),
    );

    if (!site.exists) {
      console.log(`404 POST ${sourcePath}, there is no site ${daCtx.org}/${daCtx.site}`);
      return post404(SITE_NOT_FOUND_MESSAGE);
    }

    if (site.onSourceBus) {
      console.log(`405 POST ${sourcePath}, writes to the source bus are refused through the preview proxy. write directly to the source bus instead.`);
      return post405(SOURCE_BUS_READ_ONLY_MESSAGE);
    }

    const { body: bodyHtml } = isFile
      ? await getFileBody(obj.data)
      : getTextBody(obj.data);
    const documentTree = fromHtml(bodyHtml);
    let bodyNode = select('body', documentTree);

    // a frameset document parses without a body, and the rewrite below has nothing to run on
    if (!bodyNode) {
      console.log(`415 POST ${sourcePath}, the document has no body`);
      return get415();
    }

    // unwrap rich text elements
    // clean up UE data attributes
    bodyNode = unwrapParagraphs(bodyNode);
    bodyNode = removeUEAttributes(bodyNode);

    // restore absolute image URLs for content.da.live
    restoreAbsoluteImages(bodyNode, site);

    minifyWhitespace(bodyNode);

    const bodyContent = toHtml(bodyNode);

    // da-admin takes the document as a `data` form part
    const store = getStore(env, daCtx, site.onSourceBus, site.org, site.site);
    const body = new FormData();
    body.set('data', new Blob([bodyContent], { type: 'text/html' }));
    const response = await withUpstream(CONTENT_STORE, () => store.fetch(new Request(store.url, {
      method: 'POST',
      body,
      headers: { Authorization: authToken },
    })));
    if (response.status >= 500) console.warn(`<- ${store.url.toString()}. ${response.status} ${response.statusText}`);
    return response;
  }

  return get415();
}

/**
 * Wraps sourcePost, turning a failed upstream read into the plain text the editor shows the
 * author.
 */
export async function daSourcePost({ req, env, daCtx }) {
  try {
    return await sourcePost({ req, env, daCtx });
  } catch (e) {
    return refuseUpstreamFailure(e, 'POST', daCtx.sourcePath);
  }
}
