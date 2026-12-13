# Phase 04: local UTC schedule projection

The first deterministic slice of Blueprint §20.9.4 evaluates `ONCE` and
UTC-anchored `INTERVAL` in memory. It has no scheduler, queue, persistence,
authorization, runtime endpoint or provider. It accepts a strict projection
rather than a complete user-facing routine. Start is inclusive; end and the
explicit search cursor are exclusive. An interval is measured from its original
anchor, not the time a worker finished. The canonical UTC instant is the
schedule identity, independent of routine revision. Nothing is dispatched.

This slice does not accept non-UTC timezone configuration, wall-clock
daily/weekly/monthly rules, daylight-saving policy or conditions. Later local
work must supply those policies, persist occurrence identity, and show recovery
without duplicate effects; hosted authorization, scheduling, billing and gate
04 remain unverified.
