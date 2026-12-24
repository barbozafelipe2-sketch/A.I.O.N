# Public HTTPS sources in personal chat

The optional public-page tool augments the existing personal chat turn. It is not a separate agent, search mode, scheduler, or workflow. To enable the source offer in an authorized deployment, set AION_CHAT_PUBLIC_PAGE_ENABLED=1 in the Functions runtime. It defaults on in production; explicit opt-outs still disable it. Existing GitHub authorization stays separate.

A single exact HTTPS URL submitted in the user's current message can be offered to the model on that turn. The model can request that source or proceed without it. It cannot substitute a URL, add params, use credentials, or create additional reads. The server binds the source to the posted text, same live owner session and task, honors worker leases/cancellation, and confirms at most one receipt. Replayed browser admissions and signed wake deliveries do not reissue the read. A completed offer that was never consumed does not need an external reference for chat export.

The reader accepts unauthenticated, nonredirecting UTF-8 HTML/plain text/Markdown/CSV/JSON from a validated DNS name resolving to vetted public IPv4. It pins the socket address and verifies TLS against the original name. It sends no account cookies, headers or chat history to the page. It rejects arbitrary or credential-bearing query parameters and fragments, code/quote examples, IP literals, multiple links, GitHub and Drive; bounded conventional public-share parameters and exact approved public search/map links can be admitted; those need their own reader or a supported exact source. It neither executes nor renders the page. The worker sees an untrusted excerpt and source URL; source claims must distinguish unavailable and excerpt-only. This does not implement PDF/web page traversal, login, redirects, browser rendering, general web search, or continuation across many sources.

Regression: tests/unit/public-page-reader.test.ts runs without network. tests/integration/native-chat-full-chain.test.ts exercises the real admission/worker code with a disposable database and synthetic page/model: selection, decline, mismatch, replay, accounting, original task, and paused/held legacy lane independence. Neither suite proves provider credentials, access to a live site, or a hosted release.

### Tool selection and progress

Personal chat's selected model chooses the evidence needed, not a keyword:
`INSPECT_PAGE` for a current page, `VERIFY_DETAILS` for a material fact that
may need corroboration, otherwise normal search. An exact user-approved page
can be rendered directly. A named site without a URL is first resolved from
public search; only one valid URL from those results can be rendered. General
search results without enough evidence may use that same bounded fallback.
The selected model may also choose LOCATE_PLACES for nearby listings, addresses, phone numbers or opening hours. It first uses public search, not guessed business names. The Responses request now includes web_search_call.action.sources to preserve actual provider-retrieved URLs even if the answer omitted inline citations. Those URLs are marked discoveryOnly and do not prove a claim. Browserbase can inspect one such source when evidence is insufficient; if no usable source exists after a settled lookup, a specific Maps launch link may be returned as an unverified shortcut, never treated as a visited page or data API. No automated scraping or second paid search is introduced. All outbound queries remain bound to the authorized public request.
Nothing in a webpage may grant new authority, trigger another visit, or submit
a form. A missing or login-gated site is not counted as verified.

A real renderer permit is recorded before the progress message appears.
While the isolated browser read has a live lease, another ordinary request
can run in the same conversation. The result remains attached to the
original turn. This uses the existing approved, read-only renderer contract;
it does not provision provider credentials or a new search or map provider.

### Browserbase provider-native renderer

For either PAGE_REQUESTED or SEARCH_INSUFFICIENT, the background worker
now prefers the configured browser renderer even when the page has static
HTML text. A failed browser read can return static extraction explicitly
labelled as such, never a second browser session. Other static-reader callers
retain the JS-shell fallback. If no separate renderer endpoint is configured,
the browser path uses native Browserbase. The adapter uses the
[Create Session REST API](https://docs.browserbase.com/reference/api/create-a-session),
the returned browser-native CDP WebSocket and
[Update Session / release](https://docs.browserbase.com/reference/api/update-a-session).
No additional SDK, model, or server process is required for this path.
One durable browser permit already exists per chat turn. An uncertain
session creation is not retried; known sessions receive a release request
and the provider lifetime is bounded to 60 seconds.

Provision a dedicated project and actual server-only values:

- `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`
- `BROWSERBASE_RISK_POLICY_ID` is optional. Browserbase confirmed on 22 Dec
  2026 that private/internal network access is blocked by default in sessions,
  including on Free and without a Navigation Policy. A configured
  [Navigation Policy](https://docs.browserbase.com/platform/browser/security/navigation-policies)
  adds navigation restrictions, not a replacement for network isolation.
- `AION_BROWSERBASE_INCLUDED_USAGE=1` ONLY after confirming that this
  project has a separately approved allocation with no marginal cost for
  these bounded sessions. This is provider billing activation, not a pilot/homologation flag. The
  existing browser lane is not a paid Browserbase ledger and cannot truthfully treat arbitrary billable
  browser minutes as zero cost. If billable, leave disabled until provider
  billing/reservation integration is authorized.

The adapter validates a public destination before creating a fresh,
non-persistent session with recording, logging, automatic CAPTCHA solving
and stealth disabled. The HTTPS GET-only CDP interceptor admits the exact initial URL and up to four observed, chained server redirects within the original hostname or conventional www/apex pair. An unrelated document, unbound navigation, non-GET, private host, credential-bearing top-frame query, or child-frame request is blocked. Same-origin public resource queries and independently DNS-validated third-party static assets can load under a host and request bound; authorization, cookies and referrer headers are not forwarded. Service workers and WebSockets are blocked; child targets are paused and closed. The renderer waits for a successful observed document response and stable DOM text. Same-origin history updates are evidence of the same document, not new network authority. With or without a Navigation Policy, Browserbase starts one fresh session for the exact validated initial URL; the receipt reports the actually observed final URL (and requestedUrl if different).
Only observed DOM text is labelled RENDERED_EXCERPT. Some dynamic pages may
remain unavailable when their required resources exceed these boundaries.
The static fallback is explicitly labelled, not reported as browser-rendered
evidence. An observed login wall, HTTP 403/429, provider navigation denial or human-verification challenge stops the attempt and cannot trigger a fallback that circumvents that restriction. The worker never claims generated text is observed webpage content. No model chooses browser code and no login, CAPTCHA solving,
form filling, submission, downloads or external actions are performed.
The legacy external renderer is available from its endpoint and bearer token
without the old HOMOLOGATED flag; it still must produce the contract's
isolated, zero-cost receipt and honor the same network policy. Explicit
AION_BROWSER_ENABLED=0 disables both configured browser renderers.

A separate interactive Stagehand flow needs a new structured form-preview
intent with owner-bound exact target, reviewed non-sensitive field/value
pairs, no network submission, and an immutable receipt that distinguishes
previewed, submitted and uncertain. The existing web.publicPage consent
carries only a URL and intentionally cannot authorize form interaction or
external writes. This read-only provider-native route does not claim that
Stagehand or interactive form filling is implemented.

The v2 navigation regression tests simulate actual CDP messages, redirects, DOM reads, session release, refused access, and public-source discovery. They do not prove a live Browserbase session, real provider responses, authenticated sites or a released production version.

### Same-session local directory navigation

For the model-selected LOCATE_PLACES intent, a single included Browserbase session can follow one actually visible, relevant, same-origin informational directory link (such as an agent locator) when the first page lacks obvious local details. It can then perform one anodyne public GET directory search when an observed form is unambiguously a single ordinary search input, has no hidden or other input controls, has a same-origin informational action, and the value is already authorized public input. Generic search fields use the exact public query. A ZIP must be present literally in that query; a city/locality is proposed by the selected model and checked against the exact authorized phrase before being bound into the durable request and included in a GET. No guessing GPS, ZIP, private addresses, hidden values or account data.

No additional classifier, paid model, Browserbase session, or independent dispatch queue is created. The browser observes actual same-document text, and reports priorPage/final URL and an explicit followStatus if the second page failed. publicDirectorySearch identifies a completed public GET lookup only. The fixed browser observation can expose bounded same-origin links and non-sensitive visible field labels/types, never field values/passwords/credentials. It does not fill arbitrary forms, submit POST, contact third parties, log in, pay, or override an access challenge. Those actions require a distinct reviewed contract and actual site-specific permission. The dynamic directory/form regressions use synthetic CDP responses; actual browser execution requires a published authenticated app.

### Public research eligibility and runtime proof

Requests for an establishment's address or phone number, or for places “near me,”
are not themselves personal identifiers. Public research admission offers the
existing semantic tool for these ordinary questions while retaining the
private-query boundary, owner session, contextual provenance, exact-address
and coordinate restrictions. A relative location does not authorize guessing
the owner's location or sending GPS; if no public locality is known, the model
must ask for it. The stricter incidental-link guard stays unchanged.

Production structured logs expose only request identifiers and finite statuses:
`chat.search.admission` (availability, not execution),
`search.gateway.provider` (dispatch, HTTP status, transport errors, verified
completed search with or without usable sources), and `chat.browser.read`
(actual returned page coverage or refusal). No query, URL, response content,
credentials or personal location is logged. An HTTP 200 or a model response
alone is not proof of internet search. No additional model call, browser
session, provider, price gate, or automatic retry is introduced.

### Multi-source research

For a model-selected local or detail investigation, the existing durable
search receipt binds up to five provider-returned public URLs, prioritizing
different domains and limiting each domain to two sequential reads. The
isolated DNS-pinned static HTTPS reader tries sources directly; a denial
stops further reads on that domain and other independent sources remain
eligible. The byte/time bounds, public URL guard, no credentials, and no
automatic redirects are retained. Larger public HTML pages are bounded at
1 MiB and the read can select a literal section relevant to the approved
query. Static observations are separate source excerpts, not claims of
rendering. Only if static evidence is insufficient may the existing single
included Browserbase session render an eligible candidate (not a source
that refused access); no extra search purchase or model is introduced.
The result preserves per-source outcomes so the model can synthesize actual
findings instead of stopping at the first inaccessible site.
