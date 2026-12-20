# Manual chat models

The chooser is opt-in (`AION_MANUAL_CHAT_MODELS_ENABLED=1`), server-configured, and does not change the separate GitHub worker. It shows a provider and tier, with no default selection. Unconfigured routes cannot be selected. Chat, stored-text requests, edits and regenerations use the explicitly selected mode. New requests with no valid choice are refused when enabled. A replay keeps its existing identity, including any prior legacy-format receipt. A chat-origin Mission inherits the source's choice for cognitive children; it does not reuse that choice for separately configured, non-conversation services.

| Tier | Google | Anthropic | OpenAI |
| --- | --- | --- | --- |
| Low | Flash (`chat`) | Haiku (`haiku55`) | Luna (`luna6`) |
| Med | Helium (`helium`) | Sonnet (`sonnet55`) | Terra (`terra61`) |
| High | Neon (`neon`) | Opus (`opus55`) | Sol (`sol62`) |
| Max | Carbon (`code`) | Fable (`fable52`) | Astra (`codex`) |

Slots map to exact [Netlify AI Gateway model IDs](https://docs.netlify.com/build/ai-gateway/overview/#model-availability). The tiers are within each provider, not price or quality equivalence. The legacy `work` slot remains readable for existing pinned work; it is not a new picker option. Choose a provider and then a tier for new requests. No cross-model fallback.

Each mode needs its own `AION_CHAT_<MODE>_{PRICE_VERSION|INPUT_PRICE_MICROS|OUTPUT_PRICE_MICROS|MAX_INPUT_TOKENS|MAX_OUTPUT_TOKENS|OUTPUT_BUDGET}` settings. Prices are in USD micros per million tokens; verify the applicable price and limits before making a route available. Google uses its native Gemini Gateway route; Anthropic uses the native Messages route (`ANTHROPIC_BASE_URL` on the same origin as `NETLIFY_AI_GATEWAY_URL`, with the injected Gateway key); OpenAI uses the existing Gateway route. A model's menu entry is not a claim of live inference, pricing, or tool permission. GitHub grants are independent from the selected model.

The server pins mode, model, and a route version at acceptance, checks it again while claiming the task, and reserves against that task's price. An unavailable or changed route blocks pending work rather than redispatching it on another model. A replay never changes price, model, or receipt. Disable for rollback of new admissions only if reverting the complete release; keep subsequent rollouts compatible with already accepted pins and continue normal receipt reconciliation. No production flags, budgets, or deployment are changed by this commit.

Unit/contract fixtures do not establish live route, price, account, or inference availability. Existing approved text extraction remains text. Native media and provider-managed tools are separate, bounded, privacy-checked features. Registered application tools still go through the existing allowlist and receipts. A new model is not a new worker, queue, or authority.
