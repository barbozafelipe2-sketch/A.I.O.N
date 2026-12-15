# A.I.O.N. release check · 2026-12-15

Base reviewed: `eda294a10176e968538a581bb92a800442ea916b`. This documentation-only commit does not change runtime, flags, scheduled work, or publication policy. The previous commit skipped CI; this branch is intended to obtain independent GitHub checks without triggering Netlify.

- **Local evidence, base only:** 24 targeted contract cases for capsule/restore review and daily briefing, plus seven synthetic release-gate checks. These are neither full CI nor hosted evidence. The new commit must get its own CI results.
- **Chat:** verify admission and one durable response to one synthetic request in the isolated environment; on ambiguity reconcile the original receipt rather than resending. Do not resend the existing production request.
- **Briefing:** verify opt-in persists and produces one scheduled occurrence, then opt-out prevents a new one.
- **Restore:** verify quarantined restore of synthetic conversation, file, and pending task, including content/links, with workers/dispatch disabled and no duplicate effects.
- **Release:** follow `docs/phase-10-integrated-release.md`. Pin the CI-tested commit, record hosted checks and rollback rehearsal, and retain the owner publication gate. Do not treat local results as hosted, or an unpromoted candidate as production.
