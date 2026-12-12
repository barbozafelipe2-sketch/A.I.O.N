# Platform candidates, not activation

The existing locked Netlify Blobs SDK is reused. Scoped immutable objects use
conditional creation and strong readback with SHA-256. A separate store
implements the journal interface with conditional creation, hash verification
and conflict detection. Real independence from PostgreSQL snapshots, list
consistency and recovery require a hosted test before paid effects.

Netlify's published AI Gateway model table lists gpt-6.1-terra. The REST
candidate uses the documented OpenAI chat-completions transport; model-specific
JSON support, pricing, context limits and actual key availability are still
unverified in this project. An injected one-use permit and homologated price
configuration are required before any network call. No provider is registered
in the live worker, and no real request was made. All new tests use fixtures.
No alternative model is selected.

References:
https://docs.netlify.com/build/ai-gateway/overview/
https://docs.netlify.com/build/data-and-storage/netlify-blobs/
https://docs.netlify.com/build/async-workloads/sending-events/
