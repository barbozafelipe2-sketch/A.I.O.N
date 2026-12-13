# Phase 04: isolated civil-minute projection

The F04 §20.9.4 wall-clock primitive maps one intended local minute (2000–2099)
to an instant using the runtime IANA data. It requires an explicit
FIRST_VALID_SAME_DAY or SKIP gap policy and explicit EARLIEST fold policy.
An entirely skipped date stays unprojected. The result preserves the original
civil minute, zone, effective offset and adjusted minute. Identity excludes
the routine version and uses the canonical runtime zone and intended civil minute.
The scan is bounded to a 52-hour UTC window; it is not a production batch strategy.

This is not a recurrence engine or an active routine. Weekly/monthly date
selection, calendar policy approval, timezone data consistency across deploys,
durable occurrence uniqueness, permissions, scheduler integration, and hosted
tests are separate gates.
