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

## Creator

The creator is a design tool. Its overlay runs in the page, and it talks to its own service.
Requests with `?creator` (with or without a value) load the overlay instead of an editing
layer. No other layer is applied: not quick-edit, and not the Universal Editor's. The one
exception is a site that does not exist: `?creator&quick-edit` there gets the quick-edit shell,
as before.

The `CREATOR_LLM` setting is the address of the creator's service, for example
`http://localhost:4330`. It may have a path. `CREATOR_LLM_SECRET` is the secret the worker sends
to that service. It has 32 to 256 characters, all from `A-Z`, `a-z`, `0-9`, `.`, `_`, `~`, `+`,
`/`, `=`, and `-`. `CREATOR_SITES` is a comma-separated list of enabled sites. An entry is
`{org}/{site}`, `{org}/*` for every site in an org, or `*` for every site; surrounding blanks do
not count, and matching is lower-case. For `npm run dev`, `CREATOR_SITES` is `*` in
`wrangler.toml`; keep `CREATOR_LLM_SECRET` in `.dev.vars.dev`, which is covered by the ignored
`.dev.vars*` pattern. Wrangler warns when the secret is missing, and the creator stays off. For a
stage deployment, set it with `npx wrangler secret put CREATOR_LLM_SECRET --env stage`; for the
default environment, omit `--env stage`.

The mode is on for a request only when the service and secret are usable, both the request's org
and site are non-empty strings, and `CREATOR_SITES` names that page site. It is off when
`CREATOR_LLM` is missing or is not usable: when it is not an `https:` address, except that
`http:` is accepted for `localhost`, `127.0.0.1` and `[::1]`, or when it has a query, a fragment,
a user name or a password, which the forward's address would drop. It is also off when
`CREATOR_LLM_SECRET` is missing, shorter than 32 characters, longer than 256 characters, or has
another character; and for every site when `CREATOR_SITES` is missing, empty or has no usable
entry. An entry of another form is ignored. A service setting that is present but not usable, or
a missing or unusable secret for a usable service, is logged with `console.error`. Only when the
service and secret are usable are the sites setting's entries read; a line then says that an
unusable string entry is ignored, or that a non-string setting is not used and the creator is on
for no site. A line is written once for each request that reaches the handlers; not for
`/favicon.ico`, `/robots.txt` and `/.rum/…`, which the worker answers before. No line repeats a
setting's value. While the mode is off for a site, no request is answered differently than without
the creator: `?creator` changes nothing, and an address under `/.creator/` is read as any other.

The layer adds two classic scripts to the head, immediately before its first script that has a
`src` or whose `type`, without surrounding blanks and without regard to case, is `module`, or at
the head's end when it has neither. Inline classic scripts before that place stay there. An import
map before the first module also stays before the creator's scripts. This ordering is harmless
either way for the creator's scripts: import maps affect module specifiers, while both creator
scripts are classic. The first sets
`window.__SL_PAGE_URL` to the address of the document that was read, on the `aem.page` host of the
site the overlay works on: the page's own site, or its `{site}-creator` site when that second site
is used. The path is lower-case, and an `index` is its folder; on localhost, the org and site keep
the case that was typed. It also adds `?creator` to links (`a` and `area`) to other pages of the
same origin, so the mode stays on. The creator service keeps what belongs to a page under this
address and reads that site's code there. The address in the browser is on the preview's own host
and differs from this address, so the overlay cannot derive it and the worker provides it. The
second script loads the overlay from `/.creator/llm/overlay.js` with `defer`, so it runs after
parsing and before deferred and module scripts that follow it and are not `async`. On localhost,
these addresses start with `/{org}/{site}`. Its `data-auth` is `forwarded`.

A site can provide a second site named `{site}-creator` for creator changes.
On `main`, when the page's site does not use the source bus, the overlay uses the second site if it
exists, does not use the source bus and reads the same DA folder as the page's site; both sites name
the owner and repository of their code, and those pairs differ; and the second site has a
`head.html` that is not empty. Otherwise the page's own site is used. If the lookup of the second
site fails, the failure is logged as a warning and the page's own site is used. The overlay receives
the second site's `aem.page` address for the current page.
The rendered page, its head and code, and the creator service forward still belong to the original
site. `CREATOR_SITES` is checked against that original page site, not the second site.

While the mode is on, every address under `/.creator/` belongs to the creator as the store
reads it: first decoded, then lower-cased, then without empty segments. This includes
`/.CREATOR/…`, `//.creator/…`, `/.%63reator/…`, `/.%43reator/…` and
`/%2f.creator/…`, since they reach the same documents. An address whose escapes do not decode
is not the creator's. What is decoded is the store's path of the request (`daCtx.sourcePath`:
lower-cased, without empty segments, with `index` for a folder and `.html` for a name without
a dot). So `/.creator/` (store path `/.creator/index.html`) is the creator's, and
`/.creator%2f` (it decodes to `/.creator`) is left to the store. The worker forwards only
`/.creator/llm/{rest}?{query}` to `{CREATOR_LLM}/{rest}?{query}`, after removing every `sls`
parameter and leaving every other query parameter in its order. It sends the method, the body of
a `POST`, `accept`, `content-type`, and the token from the request's `authorization` header, or
from its last `__Host-auth_token` cookie when there is no such header, as `authorization`. It sends
`CREATOR_LLM_SECRET` as `x-sl-forwarded`. When the page sends `x-sl-confirmed`, it passes that
header on unchanged. It sends no cookie and no other header; in particular, it does not pass on
the page's `x-sl-forwarded` or `x-sl-session`. It does not follow redirects, and asks the runtime
not to cache at all (`cf: { cacheTtlByStatus: { '100-599': -1 } }`; `cacheTtl`, even 0, would make
it cache whatever the answer's headers say). It passes back the status, the service's
`content-type` and the body as a stream; no other header of the service. Every answer of the
forward carries `cache-control: no-store`, `x-content-type-options: nosniff`,
`content-security-policy: sandbox` and `cross-origin-resource-policy: same-origin`.

It refuses, with a JSON `{ "error": "…" }`:

- any other address under `/.creator/`, in any case (404),
- methods other than `GET` and `POST` (405),
- a request that does not come from a page of the same origin (403): with `sec-fetch-site`,
  anything but `same-origin` (`none`, a link opened by the author, too); a navigation
  (`sec-fetch-mode: navigate`) or a `sec-fetch-dest` of `document`, `iframe`, `frame`, `embed` or
  `object`, whatever `sec-fetch-site` says; without `sec-fetch-site`, a foreign `origin`; and,
  when the token comes from a cookie (`__Host-auth_token`, or the unprefixed `auth_token`; there
  is no `authorization` header), any
  request without `sec-fetch-site`, since a browser that sends no fetch metadata sends no
  `origin` with a link or an image either. A token in the `authorization` header needs neither
  header: a page of another origin cannot set it without a preflight, and the preflight is
  refused,
- a `POST` whose token comes from the `__Host-auth_token` cookie when `sec-fetch-mode` is missing
  or is neither `cors` nor `same-origin` (403); it is refused before its body is read.
  The rule goes by `sec-fetch-mode` alone. A link's `ping` is `no-cors` and is refused. So is
  `navigator.sendBeacon` with a body of a type a form can send (a string, a `Blob` of
  `text/plain`). A script sends with `fetch` instead (`keepalive: true` when the page goes away;
  a browser allows 64 KiB for such bodies).
- a request without a token (401),
- a request without an `authorization` header whose token is not the last `__Host-auth_token`
  cookie, as when it comes from the unprefixed `auth_token` (401, asking the author to sign in
  again); with several `__Host-auth_token` cookies the last one counts, as everywhere in the
  worker, cookie names are case-sensitive, and the body of a refused `POST` is not read,
- an address that holds an escaped dot, slash, backslash, percent sign or semicolon (`%2e`,
  `%2f`, `%5c`, `%25`, `%3b`), a semicolon, an empty segment (a trailing slash is let through),
  a `.` or `..` segment, or an escape that is not valid, or that would leave the service's path
  once built (400),
- a `POST` body over 4 MB, or longer than its `content-length` (413); a `content-length` over
  4 MB is refused before the body is read, but no memory is reserved on its word: the body is
  read in chunks as they come and joined once at the end, so it takes about twice its size,
- a `POST` body that does not arrive within 30 seconds (408), or that breaks off before it ends
  (400),
- a service that cannot be reached, sends no headers within 30 seconds, or redirects (502).

A request whose name does not contain both a non-empty org and a non-empty site is not the
creator's. The normal handlers answer it exactly as they do without the creator.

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

A site's documents are read from and saved to the DA folder named by its content source only when
that source has the form `https://content.da.live/{org}/{site}`, with an optional trailing slash and
only lower-case letters, digits and hyphens in the org and site. Any other source leaves the site's
own `{org}/{site}` folder. This lets two sites share one content folder while keeping separate code.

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

## Customer documentation
https://docs.da.live/developers/reference/universal-editor
