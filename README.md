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
`http://localhost:4330`. It may have a path. `npm run dev` sets it. Without it the mode is off,
and so it is when the setting is not usable: when it is not an `http:` or `https:` address, or
when it has a query, a fragment, a user name or a password, which the forward's address would
drop. A setting that is not usable is logged with `console.error`, once for each request that
reaches the handlers; not for `/favicon.ico`, `/robots.txt` and `/.rum/…`, which the worker
answers before. While
the mode is off, no request is answered differently than without the creator: `?creator`
changes nothing, and an address under `/.creator/` is read as any other.

The layer adds two scripts at the end of the body. The first sets `window.__SL_PAGE_URL` to
the address on the preview host of the document that was read (lower-case in its path, and an
`index` as its folder; on localhost, the org and site keep the case that was typed), and adds
`?creator` to links (`a` and `area`) to other pages of the same origin,
so the mode stays on. The second loads the overlay from `/.creator/llm/overlay.js`. On
localhost, these addresses start with `/{org}/{site}`.

While the mode is on, every address under `/.creator/` belongs to the creator as the store
reads it: first decoded, then lower-cased, then without empty segments. This includes
`/.CREATOR/…`, `//.creator/…`, `/.%63reator/…`, `/.%43reator/…` and
`/%2f.creator/…`, since they reach the same documents. An address whose escapes do not decode
is not the creator's. What is decoded is the store's path of the request (`daCtx.sourcePath`:
lower-cased, without empty segments, with `index` for a folder and `.html` for a name without
a dot). So `/.creator/` (store path `/.creator/index.html`) is the creator's, and
`/.creator%2f` (it decodes to `/.creator`) is left to the store. The worker forwards only
`/.creator/llm/{rest}?{query}`, exactly so, to `{CREATOR_LLM}/{rest}?{query}`. It sends the
method, the body of a `POST`, `accept`, `content-type`, and the author's token as
`authorization`. It sends no cookie and no other header, does not follow redirects, and asks
the runtime not to cache at all (`cf: { cacheTtlByStatus: { '100-599': -1 } }`; `cacheTtl`, even
0, would make it cache whatever the answer's headers say). It passes back the status, the service's
`content-type` and the body as a stream; no other header of the service. Every answer of the
forward carries `cache-control: no-store`, `x-content-type-options: nosniff`,
`content-security-policy: sandbox` and `cross-origin-resource-policy: same-origin`.

It refuses, with a JSON `{ "error": "…" }`:

- any other address under `/.creator/`, in any case, and every one on a name without a site
  (404),
- methods other than `GET` and `POST` (405),
- a request that does not come from a page of the same origin (403): with `sec-fetch-site`,
  anything but `same-origin` (`none`, a link opened by the author, too); a navigation
  (`sec-fetch-mode: navigate`) or a `sec-fetch-dest` of `document`, `iframe`, `frame`, `embed` or
  `object`, whatever `sec-fetch-site` says; without `sec-fetch-site`, a foreign `origin`; and,
  when the token comes from the `auth_token` cookie (there is no `authorization` header), any
  request without `sec-fetch-site`, since a browser that sends no fetch metadata sends no
  `origin` with a link or an image either. A token in the `authorization` header needs neither
  header: a page of another origin cannot set it without a preflight, and the preflight is
  refused,
- a `POST` whose token comes from the `auth_token` cookie when `sec-fetch-mode` is missing or is
  neither `cors` nor `same-origin` (403); it is refused before its body is read.
  The rule goes by `sec-fetch-mode` alone. A link's `ping` is `no-cors` and is refused. So is
  `navigator.sendBeacon` with a body of a type a form can send (a string, a `Blob` of
  `text/plain`). A script sends with `fetch` instead (`keepalive: true` when the page goes away;
  a browser allows 64 KiB for such bodies), or with a beacon whose `Blob` has another type,
  such as `application/json`.
- a request without a token (401),
- a request whose token comes from the cookie unless exactly one cookie is named `auth_token`
  and it names the token being forwarded (400); cookie names are case-sensitive, and the body
  of a refused `POST` is not read,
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

What is open:

- The mode can be started by a link: `?creator` is only a parameter, as `?quick-edit` is. The
  overlay must not act on load.
- A request to the service that is waiting for its answer's headers is not ended when the page
  goes away.
- The forward does not check that the token is valid; the service does.
- A browser that sends no fetch metadata (Safari before 16.4, Firefox before 90) cannot use the
  creator: a token from its cookie is refused without `sec-fetch-site`.
- The forward cannot tell the overlay from anything else in a page of the same origin. Any
  script that runs there, including the site's own code, can use the forward as the overlay
  does. Any element there, such as an image in a document, can make a `GET` through it with the
  reader's token. The service must not change anything on a `GET`.
- When the store's answer was redirected, `window.__SL_PAGE_URL` names the page that was asked
  for, not the one that was composed.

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

## Customer documentation
https://docs.da.live/developers/reference/universal-editor
