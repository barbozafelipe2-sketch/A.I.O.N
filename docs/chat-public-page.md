# Public HTTPS sources in personal chat

The optional public-page tool augments the existing personal chat turn. It is not a separate agent, search mode, scheduler, or workflow. To enable the source offer in an authorized deployment, set AION_CHAT_PUBLIC_PAGE_ENABLED=1 in the Functions runtime. Leave it off until verifying URL intake and resulting citations in that deployment. Existing GitHub authorization stays separate.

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
it does not provision a hosted browser or a new search or map provider.
