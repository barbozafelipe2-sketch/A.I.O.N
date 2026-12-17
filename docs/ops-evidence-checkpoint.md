# A.I.O.N. — Platform evidence checkpoint

Scope: three small status/reporting fixes from the Dec 16 operational review.
The original technical audit and Blueprint criteria are unchanged.

| Audit cross-reference | Code and test evidence | Still open |
|---|---|---|
| AION-032/058: maintenance admission | A skipped lane emits its admission event even if an earlier lane failed; the sweep still fails overall and the skip/rotation rules are unchanged. The fake-clock test exercises both outcomes in one sweep. | Hosted recovery latency under load; this is logging, not a priority or scheduler rewrite. |
| AION-059/060: inventory vs. recoverable data | Failed manual captures return 503. `NOT_DUE` remains 200. Failure after a possible write directs the operator to the catalog rather than asserting nothing was saved. HTTP tests exercise failure, success and no-op. | Actual isolated restoration of database records, object bytes and journal; the inventory is not a backup. |
| AION-057: deployed revision | Builds write `dist/release.json` using Git HEAD and reject a declared build revision mismatch. The manifest is included in the normal build before release sealing. Browser and CDN rules do not cache it. | Check the published URL against the approved candidate. This identifies the frontend build; it is not a readiness or worker proof. |

These changes do not enable retention purge, alert delivery or any new paid work.
The chat worker and access controls are unchanged.
