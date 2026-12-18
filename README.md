# Document Authoring Universal Editor Integration

Document Authoring is a research project and which works nicely with Universal Editor.
Implemented as a worker that prepares the stored CMS page for UE, injects the corresponding scripts and provides a reverse proxy for Edge Delivery Services assets.

## Quick edit

Requests with `?quick-edit` load
`https://da.live/nx/public/plugins/quick-edit/quick-edit-init.js` as a module in the
HTML head, just before the first external script, or at the end of the head when
there is none. It goes after the site's import map when that map comes later, as
older browsers ignore an import map once a module script has started loading. The
quick-edit import map is added at the start of the head or merged into the site's
own. Nothing else in the head moves. Injected scripts receive the
page's CSP nonce when present. If the document already contains a script whose
`src` ends in `quick-edit-init.js` (optionally followed by a query or fragment),
the quick-edit injection leaves the document unchanged.

Site JavaScript is otherwise proxied unchanged. The initializer owns bootstrapping and
handles coexistence with legacy quick-edit calls in site scripts. It imports the page's
`scripts.js` and `aem.js` from the same-origin URLs in the head's script tags, so entry
scripts in subfolders and local development, where those paths start with `/{org}/{site}`,
work without changes here.

For `GET` requests whose path ends in `/scripts.js`, the proxy requests an
uncompressed response. If it is successful JavaScript and the script does not
export `decorateMain` or `reloadEditable`, the proxy appends a synchronous snippet
that exposes the script's own `decorateMain`, `loadBlocks` and `loadPage` (when
defined) as `globalThis.daQuickEditCompat`. This lets the initializer support, for
example, `lib-franklin.js` projects with private functions without a cookie or page
reload. Named function and variable exports, export lists and aliased exports are
recognized. Scripts that already reference `quick-edit-init.js` are also left
unchanged. Only modified responses have `Content-Length` and `Content-Encoding`
removed; `HEAD` requests are unchanged.

## Login

Sites on `${ref}--${site}--${org}.preview.da.live` can sign the author in with IMS at the top level,
without the editor iframe that `/gimme_cookie` needs.

The whole IMS exchange happens on the login host, `login.preview.da.live`, so an authorization code never
reaches a preview site. Any preview host can run its own JS, and an attacker could own one.

1. `GET /.login?path=/page` on the site redirects to `https://login.preview.da.live/.login?h=<site host>&path=/page`.
   It sets no cookie.
2. The login host shows a page that names the site and asks the author to continue. The page can't be
   framed (`frame-ancestors 'none'`, `X-Frame-Options: DENY`). Continue submits a form, `POST /.login`, to
   the login host. That POST is accepted only with `Sec-Fetch-Site: same-origin` and
   `Origin: https://login.preview.da.live`, so no other site can skip the page. The page sends
   `Referrer-Policy: same-origin`; with `no-referrer` the browser would send `Origin: null` on that POST.
   Continue is enabled once the page has been visible and focused for 500 ms. Without JS, a plain Continue
   button is shown.
3. The login host sets a `__Host-login_nonce_<hash>` cookie (`HttpOnly; Secure; SameSite=Lax; Path=/`,
   10 minutes) and redirects to IMS. Each attempt has its own cookie, named after the start of the nonce
   hash, so logins started in two tabs don't interfere. Because of the `__Host-` prefix, no preview site can
   set or replace it. The request uses the authorization code flow with PKCE (S256), with a verifier derived
   from the nonce. The `state` is `base64url(json).base64url(HMAC-SHA-256)`, signed with
   `LOGIN_STATE_SIGN_SECRET`. It holds the site host, the return path, a SHA-256 hash of the nonce, and an
   expiry.
4. IMS calls back to `https://login.preview.da.live/.login/ack`. The login host verifies the state signature
   and that the host is a `ref--site--org` preview host. It then checks that the nonce cookie of this
   browser matches the hash in the state, so a login started in one browser can't be finished in another.
   Only then does it redeem the code at `/ims/token/v3` and expire the nonce cookie.
   It answers with a page that posts the token to `https://<site>/.login/ack` in a form that submits itself.
   The token is never put in a URL. The page sends `Referrer-Policy: strict-origin`, because with
   `no-referrer` the browser would send `Origin: null` on the post.
5. The site's `POST /.login/ack` accepts the token only when `Origin` is `https://login.preview.da.live`,
   which no page can forge. Like `/gimme_cookie`, it then exchanges the IMS token for a site token. It sets
   `__Host-auth_token` and `__Host-site_token` as `HttpOnly; Secure; SameSite=Lax` (not partitioned) and
   redirects to the return path with a 303.
   `__Host-auth_token` lasts 84600 seconds, like the one `/gimme_cookie` sets; `__Host-site_token` lasts until the
   site token expires. A `GET /.login/ack` on the site takes nothing and redirects to `/`.

Preview sites don't use service workers. On a preview host, a request with `Service-Worker: script` gets a
script that unregisters itself, and JavaScript proxied from aem.page carries `Vary: Service-Worker`.

`GET /.logout?path=/page` on the site expires `__Host-auth_token` and `__Host-site_token`, both the `/.login`
cookies and the partitioned ones `/gimme_cookie` sets, as well as the legacy unprefixed `auth_token` and
`site_token`, and redirects to the return path. It only signs out when the
request comes from the site itself or is typed (`Sec-Fetch-Site` `same-origin` or `none`). A link from any
other site, including other preview sites, shows a page with a sign-out link instead. `/.logout` is never
used as the return path after `/.login`.

On preview sites, a page that answers 401 links to `/.login` and returns to that page after sign-in. Editor
hosts and 403 pages get no link.

A site can hold both the partitioned `/gimme_cookie` cookie and the `/.login` one. The worker reads the
last `__Host-auth_token` and `__Host-site_token` the browser sends, which is the newest.

The `__Host-` prefix binds these cookies to the exact host that sets them. Until the unprefixed
`auth_token` and `site_token` cookies set before this change have expired, the worker falls back to them
when no `__Host-` cookie is sent; a `__Host-` cookie always wins.

Every preview site is the same site to the browser, so `SameSite=Lax` doesn't stop another preview site
from posting with this site's cookies. A content `POST` is therefore accepted only when `Origin` is the
site's own origin (same `ref--site--org`) or a trusted editor origin. Without an `Origin`, it is refused
when it would authenticate with the auth cookie and accepted with an `Authorization` header.
Requests proxied to aem.page carry no cookies, only the site token as `Authorization`.

Configuration: `IMS_HOST`, `IMS_CLIENT_ID`, `IMS_SCOPE`, `LOGIN_HOST` and `LOGIN_SITE_SUFFIX` vars, plus the
`LOGIN_STATE_SIGN_SECRET` and `IMS_CLIENT_SECRET` secrets, set separately for each environment. The client secret
is always sent with the code exchange; `IMS_CLIENT_ID` does not work without it. Without these vars and
secrets the `/.login` routes are off, which is the case in dev.

| Env | Sites | Login host | IMS |
|-----|-------|-------|-----|
| prod | `*.preview.da.live` | `login.preview.da.live` | `ims-na1.adobelogin.com` |
| stage | `*.stage-preview.da.live` | `login.stage-preview.da.live` | `ims-na1-stg1.adobelogin.com` |

The URL `https://<login host>/.login/ack` must be registered as a redirect URI for the client on that IMS.

## Developing locally

### Run

Prerequisites:

This worker performs all content operations via [da-admin](https://github.com/adobe/da-admin). For local development, you will also need to check out and run da-admin locally.

One read of config.aem.page, pipeline scope, answers existence, head.html and `contentSource`. Its type or url names the store.

The config service needs a shared secret, so local development points at `dev/lookup-shim.js` instead. Add the org and site to its `SITES` table. A site missing from the table is answered 404. A source url on api.aem.live reads as source-bus, and the table ships one site of each kind, `org/site` and `org/sourcebus`, so both branches can be driven locally.

To run da-universal locally:

1. Clone this repo to your computer.
1. Run `npm install`
1. Use `npx wrangler login` if not done before. Walk through the steps in browser.
1. Put `HLX_CONFIG_SERVICE_TOKEN="local"` in `.dev.vars.dev`, which is gitignored.
1. In a terminal, run `npm run dev:lookups` to start the stand-in lookups on port 4713.
1. In a second terminal, run `npm run dev` in this repo's folder.
1. The da-ue service API is available via https://localhost:4712

The stand-in does not read the token's value, only that there is one. Without it the lookup goes out as the string `undefined` and comes back 401, the way the real service refuses it, and the worker logs that it is the one at fault.

`npm run dev` sets `UE_HOST` to localhost:4712, so https://localhost:4712 serves the UE-instrumented page rather than the composed page as-is, and points `urn:adobe:aue:config:service` at https://localhost:8000. A Universal Editor service has to be running there for that page to open in the editor.

with the shared secret, use `npm run dev` at the real services instead of the stand-in. Put `HLX_CONFIG_SERVICE_TOKEN="<token>"` in `.dev.vars.dev`, which is gitignored, and run `npm run dev -- --var HLX_CONFIG_SERVICE:https://config.aem.page`.

### Run on stage

You can deploy da-universal on Cloudflare stage via `npm run deploy:stage` to test it in a real worker environment.

## JSON blocks

A block can store a structured document as JSON in one cell (by default `<pre><code>`), for
example an Adaptive Form definition. When a site lists such a block in the optional
`component-json-mappings.json` (served next to `component-definition.json`), every entry of the
JSON's item list becomes its own Universal Editor component:

- in the UE rendition each item is added to the block as a virtual key-value element
  (`urn:ab:section-<s>/block-<b>/item-<i>`), so the DA plugin of the UE service can show and
  patch its properties, and add, move, copy and remove items
- on write the virtual elements are folded back into the JSON; only the JSON is stored

The model fields of the item components are named by the JSON path they edit (for example
`label.value`), and new items start with the `value` of their model fields. Components with a
`filter` in their definition hold child items, and an optional `root` component edits the
properties of the document itself (for example a form's submit settings). The mapping is
optional per block; see `src/ue/json-blocks.js` for the format. Sites without the file are not
affected.

## Customer documentation
https://docs.da.live/developers/reference/universal-editor
