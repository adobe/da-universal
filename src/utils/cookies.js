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

/**
 * The value of the last cookie with this name. A site can hold both the partitioned cookie
 * gimme_cookie sets and the one /.login sets; the browser sends the newer one last.
 * Names compare exactly, after skipping only spaces and tabs: a cookie named
 * "\u00a0__Host-auth_token" is not `__Host-auth_token`, and the browser does not treat it as one.
 */
export function getLastCookie(req, name) {
  let value;
  (req.headers.get('Cookie') || '').split(';').forEach((pair) => {
    let start = 0;
    while (pair[start] === ' ' || pair[start] === '\t') start += 1;
    const eq = pair.indexOf('=', start);
    if (eq !== -1 && pair.slice(start, eq) === name && eq + 1 < pair.length) {
      value = pair.slice(eq + 1);
    }
  });
  return value;
}
