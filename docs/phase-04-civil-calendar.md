# Phase 04: civil calendar selection

F04 §20.9.4 deterministic day selection takes an exclusive civil date and
selects the next daily date, one of the explicit ISO weekdays (Sunday is 7),
or the requested monthly day under explicit SKIP or LAST_DAY policy.
Weekly looks ahead at most seven days; monthly checks at most three months.
The result is a civil date (2000–2099), not an instant or an occurrence. Tests
compose it with wall-time projection across the New York daylight saving gap.

No scheduled function, durable state, actual execution, catch-up, or
activation is included. The runtime must select and validate its schedule
version, authorization, bounds and missed-occurrence policies separately.
