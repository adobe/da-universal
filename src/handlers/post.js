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
import { daResp, get404 } from '../responses/index.js';
import { handleCreatorRequest, isCreatorRequest } from '../routes/creator.js';
import { daSourcePost } from '../routes/da-admin.js';
import {
  LOGIN_ACK_PATH, LOGIN_PATH, beginLogin, isLoginEnabled, siteAck,
} from '../routes/login.js';
import { isTrustedOrigin } from '../utils/constants.js';

/**
 * Only trusted origins are allowed to make POST requests.
 */
function isAllowedWriteOrigin(req, daCtx) {
  const origin = req.headers.get('Origin');
  if (origin) return origin === new URL(req.url).origin || isTrustedOrigin(origin);
  return Boolean(req.headers.get('Authorization')) || !daCtx.authToken;
}

export default async function postHandler({ req, env, daCtx }) {
  // the login host has no ref--site--org, so it is answered before the site check
  if (isLoginEnabled(env)) {
    if (new URL(req.url).hostname === env.LOGIN_HOST) {
      return daCtx.path === LOGIN_PATH ? beginLogin({ req, env }) : get404();
    }
    // the token from the login host, never a write to the content store
    if (daCtx.path === LOGIN_ACK_PATH) return siteAck({ req, env, daCtx });
  }

  // when its settings enable this named site, the creator's addresses are its own
  if (isCreatorRequest({ env, daCtx })) return handleCreatorRequest({ req, env, daCtx });

  if (!daCtx.site) return get404();

  if (!isAllowedWriteOrigin(req, daCtx)) {
    console.log(`403 POST ${daCtx.path}, refused origin ${req.headers.get('Origin') ?? '(none)'}`);
    return daResp({ body: '403 Forbidden', status: 403, contentType: 'text/plain' });
  }

  // for now forward all POST requests to the da-admin
  return daSourcePost({ req, env, daCtx });
}
