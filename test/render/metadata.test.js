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

import assert from 'assert';
import { describe, it } from 'mocha';
import { fromHtml } from 'hast-util-from-html';
import { extractLocalMetadata } from '../../src/render/metadata.js';

describe('render metadata', () => {
  describe('extractLocalMetadata', () => {
    it('leaves out rows with an empty value', () => {
      const tree = fromHtml('<div class="metadata">'
        + '<div><div>Nav</div><div>/drafts/nav</div></div>'
        + '<div><div>Template</div><div></div></div>'
        + '</div>', { fragment: true });

      assert.deepStrictEqual({ ...extractLocalMetadata(tree) }, { nav: '/drafts/nav' });
    });
  });
});
