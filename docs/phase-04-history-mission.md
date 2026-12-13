# F04 local mission · routine history audit

POST /api/v1/missions with an authenticated owner session and X-CSRF-Token.
This example uses the first zero-cost objective. Use fresh UUIDs and a routine
belonging to the signed-in owner outside projects.

    {
      "clientRequestId": "92ed5482-e6aa-47d1-bb47-29f523a12061",
      "objective": "Audit routine history by status",
      "authorizedScope": {"read": true, "routineId": "c7a6b388-36d6-4572-8b23-2c760ac2ee09"},
      "requestedBudgetMicrousd": 0
    }

Replay returns the same taskId. GET /api/v1/missions/:id/history-status returns
the current plan, steps and verified result. Totals include all persisted
occurrences of that routine at verification time. Counts are decimal strings.

The first plan computes total and grouped counts separately. Verification depends
on both and compares against a fresh database snapshot. A mismatch creates a
linked plan using one snapshot and a second verification. Further drift blocks
the mission. Each local step and checkpoint shares one database transaction.
Evidence and criterion receipts live in audit_events. No chat delivery is implied.

The scheduled sweep requires AION_ROUTINE_SWEEP_ENABLED=1 and
AION_HISTORY_MISSIONS_ENABLED=1 plus active owner and dispatch controls.
Keep off until private hosted validation. Each tick allows up to five local
steps. No external effects, paid inference, arbitrary objective handling,
dedicated criterion receipt table or general-purpose mission UI are included.

## Mission controls and second grouping

The authenticated Missões panel uses GET /api/v1/missions for the 30 most recently
updated audits and GET /api/v1/routines for existing routine choices. The second
allowed objective is "Audit routine history by occurrence type". Its required
criteria are TOTAL and BY_TYPE. Missing historical kinds use LEGACY. Both audits
are read-only and use the same checkpoint and verification protocol.

POST /api/v1/missions/:id/control takes action (pause, resume or cancel) and
expectedVersion. Requests require a session and CSRF. A stale version returns
409. Controls serialize with the local worker at SQL step boundaries. Resume
queues the existing plan without replaying completed steps. Cancellation retains
evidence and cancels pending steps. Terminal results cannot be reopened.

The optional missionHandler planner accepts a pre-authorized BrainAdapter only
for zero-cost estimates. It receives fixed goals and criteria without account data.
Only the order of two independent reads may vary. The verifier always runs last.
The deployed handler uses the deterministic order. No live model is configured here.
