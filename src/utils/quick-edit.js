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
import { toHtml } from 'hast-util-to-html';
import { select, selectAll } from 'hast-util-select';

import { h } from 'hastscript';

import { daResp } from '../responses/index.js';
import { DEFAULT_HTML_TEMPLATE } from './constants.js';

const QUICK_EDIT_IMPORT_MAP = {
  imports: {
    'da-lit': 'https://da.live/deps/lit/dist/index.js',
    'da-y-wrapper': 'https://da.live/deps/da-y-wrapper/dist/index.js',
  },
};

const QUICK_EDIT_INIT_PATH = '/nx/public/plugins/quick-edit/quick-edit-init.js';

/**
 * The initializer for a `quick-edit` query value: `local` and da-nx branch names load
 * from that da-nx, anything else (`on`, a JSON payload) from da.live.
 * @param {string | null | undefined} ref
 * @returns {string}
 */
function getQuickEditInit(ref) {
  const branch = ref?.toLowerCase();
  if (branch === 'local') return `http://localhost:6456${QUICK_EDIT_INIT_PATH}`;
  if (branch && branch !== 'on' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(branch)) {
    return `https://${branch}--da-nx--adobe.aem.live${QUICK_EDIT_INIT_PATH}`;
  }
  return `https://da.live${QUICK_EDIT_INIT_PATH}`;
}

// Appended to a site's scripts.js that does not export the functions the initializer
// needs. It runs in the script's own scope, so private functions are reachable there.
const QUICK_EDIT_COMPAT_BOOTSTRAP = `;globalThis.daQuickEditCompat = {
  decorateMain: typeof decorateMain === 'function' ? decorateMain : undefined,
  loadBlocks: typeof loadBlocks === 'function' ? loadBlocks : undefined,
  loadPage: typeof loadPage === 'function' ? loadPage : undefined,
};
`;

/** @param {object} map */
function quickEditSatisfied(map) {
  const imports = map?.imports;
  if (!imports) return false;
  return Object.entries(QUICK_EDIT_IMPORT_MAP.imports)
    .every(([key, url]) => imports[key] === url);
}

/**
 * Merge import maps; quick-edit `imports` win on conflict. Other top-level keys
 * (e.g. `scopes`) are preserved from the existing map.
 * @param {object} existing
 * @param {object} overlay
 */
function mergeImportMaps(existing, overlay) {
  return {
    ...existing,
    imports: { ...(existing.imports || {}), ...(overlay.imports || {}) },
  };
}

// ─── hast tree helpers ────────────────────────────────────────────────────────

/**
 * Inject or update the quick-edit import map in the tree.
 * Returns true when the tree was modified, false when already satisfied.
 * @param {import('hast').Root} tree
 * @param {string | undefined} nonce
 * @returns {boolean}
 */
function injectImportMap(tree, nonce) {
  const existing = select('script[type="importmap"]', tree);
  if (existing) {
    const text = (existing.children ?? []).find((c) => c.type === 'text')?.value ?? '';
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {};
    }
    if (quickEditSatisfied(parsed)) return false;
    const merged = mergeImportMaps(parsed, QUICK_EDIT_IMPORT_MAP);
    existing.children = [{ type: 'text', value: JSON.stringify(merged) }];
    return true;
  }
  const node = h('script', {
    type: 'importmap',
    ...(nonce === undefined ? {} : { nonce }),
  }, JSON.stringify(QUICK_EDIT_IMPORT_MAP));
  select('head', tree).children.unshift(node);
  return true;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Extract the CSP nonce value from a Content-Security-Policy header.
 * Matches the `'nonce-VALUE'` token in the script-src directive only.
 * @param {string | null} cspHeader
 * @returns {string | undefined}
 */
export function extractCspNonce(cspHeader) {
  if (!cspHeader) return undefined;
  const directive = cspHeader.match(/(?:^|;)\s*script-src\s+([^;]*)/i);
  if (!directive) return undefined;
  const nonce = directive[1].match(/'nonce-([^']+)'/);
  return nonce ? nonce[1] : undefined;
}

/**
 * Inject the quick-edit import map, and the initializer just before the first
 * external head script, unless the document already loads quick-edit-init.js.
 * @param {import('hast').Root} tree The document tree (mutated in place)
 * @param {string | undefined} [nonce] CSP nonce for injected scripts
 * @param {string | null} [ref] The `quick-edit` query value
 */
export function applyQuickEditToDocument(tree, nonce, ref) {
  const alreadyInitialized = selectAll('script[src]', tree).some((node) => {
    try {
      const { pathname } = new URL(node.properties.src, 'https://da.local');
      return /\/quick-edit-init\.js$/.test(pathname);
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      console.warn('[quick-edit] Ignoring a script with an invalid src URL.');
      return false;
    }
  });
  if (alreadyInitialized) return;

  injectImportMap(tree, nonce);
  const head = select('head', tree);
  const isScript = (node) => node.tagName === 'script';
  const firstExternal = head.children.findIndex((node) => isScript(node) && node.properties.src);
  // Older browsers ignore an import map that follows a module script that has started loading.
  const afterImportMaps = head.children
    .findLastIndex((node) => isScript(node) && node.properties.type === 'importmap') + 1;
  const position = firstExternal === -1
    ? head.children.length
    : Math.max(firstExternal, afterImportMaps);
  head.children.splice(position, 0, h('script', {
    type: 'module',
    src: getQuickEditInit(ref),
    ...(nonce === undefined ? {} : { nonce }),
  }));
}

/**
 * Apply quick-edit document transforms: inject the import map and initializer.
 * @param {string} html
 * @param {string | undefined} [nonce] CSP nonce for injected scripts
 * @returns {{ html: string }}
 */
export function prepareQuickEditDocument(html, nonce) {
  const tree = fromHtml(html);
  applyQuickEditToDocument(tree, nonce);
  return { html: toHtml(tree, { allowDangerousHtml: true }) };
}

/**
 * Detect named exports the initializer can use without the compatibility fallback.
 * @param {string} code The scripts.js source
 * @returns {boolean}
 */
function exportsQuickEditFunctions(code) {
  if (/\bexport\s+(?:(?:async\s+)?function\s+|(?:const|let)\s+)(?:decorateMain|reloadEditable)(?![\w$])/.test(code)) return true;

  return [...code.matchAll(/\bexport\s*\{([^}]*)\}/g)].some(([, list]) => list
    .split(',')
    .some((entry) => /^(?:decorateMain|reloadEditable)$/.test(entry.trim().split(/\s+as\s+/).at(-1))));
}

/**
 * Append the compatibility bootstrap to a scripts.js source, unless it already
 * exports decorateMain/reloadEditable or references quick-edit-init.js.
 * @param {string} code The scripts.js source
 * @returns {string}
 */
export function transformScriptForQuickEditCompat(code) {
  if (code.includes('quick-edit-init.js') || exportsQuickEditFunctions(code)) return code;
  return `${code}\n${QUICK_EDIT_COMPAT_BOOTSTRAP}`;
}

/**
 * Apply the compatibility bootstrap to a proxied scripts.js response.
 * @param {Response} response The upstream scripts.js response
 * @returns {Promise<Response>}
 */
export async function applyQuickEditCompatToScript(response) {
  const code = await response.clone().text();
  const transformed = transformScriptForQuickEditCompat(code);
  if (transformed === code) return response;

  const headers = new Headers(response.headers);
  // The body length changed and it is no longer encoded as the origin declared.
  headers.delete('Content-Length');
  headers.delete('Content-Encoding');
  return new Response(transformed, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Build the quick-edit 404 response for when there is no such site: a minimal page shell with
 * the import map and initializer injected, so the editor can still load into it.
 * @param {string | null} [ref] The `quick-edit` query value
 * @returns {Response}
 */
export function buildQuickEditNotFoundResponse(ref) {
  console.log('[quick-edit] doc compose: no such site, serving a minimal scaffold');
  const tree = fromHtml(`<html><head></head>${DEFAULT_HTML_TEMPLATE}</html>`);
  applyQuickEditToDocument(tree, undefined, ref);
  const body = toHtml(tree, { allowDangerousHtml: true });
  return daResp({
    status: 404,
    body,
    contentLength: body.length,
    contentType: 'text/html; charset=utf-8',
  });
}
