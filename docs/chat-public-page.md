# Public HTTPS sources in personal chat

The optional public-page tool augments the existing personal chat turn. It is not a separate agent, search mode, scheduler, or workflow. To enable the source offer in an authorized deployment, set AION_CHAT_PUBLIC_PAGE_ENABLED=1 in the Functions runtime. It defaults on in production; explicit opt-outs still disable it. Existing GitHub authorization stays separate.

A single exact HTTPS URL submitted in the user's current message can be offered to the model on that turn. The model can request that source or proceed without it. It cannot substitute a URL, add params, use credentials, or create additional reads. The server binds the source to the posted text, same live owner session and task, honors worker leases/cancellation, and confirms at most one receipt. Replayed browser admissions and signed wake deliveries do not reissue the read. A completed offer that was never consumed does not need an external reference for chat export.

The reader accepts unauthenticated, nonredirecting UTF-8 HTML/plain text/Markdown/CSV/JSON from a validated DNS name resolving to vetted public IPv4. It pins the socket address and verifies TLS against the original name. It sends no account cookies, headers or chat history to the page. It skips query/fragment URLs, code/quote examples, IP literals, multiple links, GitHub and Drive; those need their own reader or a supported exact source. It neither executes nor renders the page. The worker sees an untrusted excerpt and source URL; source claims must distinguish unavailable and excerpt-only. This does not implement PDF/web page traversal, login, redirects, browser rendering, general web search, or continuation across many sources.

Regression: tests/unit/public-page-reader.test.ts runs without network. tests/integration/native-chat-full-chain.test.ts exercises the real admission/worker code with a disposable database and synthetic page/model: selection, decline, mismatch, replay, accounting, original task, and paused/held legacy lane independence. Neither suite proves provider credentials, access to a live site, or a hosted release.

### Tool selection and progress

Personal chat's selected model chooses the evidence needed, not a keyword:
`INSPECT_PAGE` for a current page, `VERIFY_DETAILS` for a material fact that
may need corroboration, otherwise normal search. An exact user-approved page
can be rendered directly. A named site without a URL is first resolved from
public search; only one valid URL from those results can be rendered. General
search results without enough evidence may use that same bounded fallback.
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
and stealth disabled. The same-origin HTTPS GET-only CDP interceptor
rejects redirects, unrelated documents and requests beyond its count
bound. With or without a Navigation Policy, Browserbase starts the same
ordinary fresh session and navigates to the exact validated public HTTPS URL.
Only observed DOM text is labelled RENDERED_EXCERPT. Some dynamic pages may
remain unavailable when their required resources exceed these boundaries.
The static fallback is explicitly labelled, not reported as browser-rendered
evidence. The worker never claims generated text is observed webpage content. No model chooses browser code and no login, CAPTCHA solving,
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
