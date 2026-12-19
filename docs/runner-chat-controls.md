# Runner controls in A.I.O.N.

- **Settings → Netlify Runner:** saved per owner, off when no preference exists.
  Saving does not reserve credits or create a job.
- **Chat → Worker:** Min selects Sonnet, Max selects Opus. This is a manual,
  independent choice from Chat / Work / Code / Codex. An unavailable Opus is
  shown disabled, never silently switched to Sonnet.
- The chat can export the existing assisted operator plan with the selected
  model. The server binds the plan to the configured isolated target and
  requires recent authentication. Exporting the plan is not a request to run
  it, to commit, or to deploy. The existing provider/budget/approval gates
  still apply to paid dispatch.
- Turning it off prevents new Runner work from being admitted; an already
  admitted operation can still be cancelled or reconciled in Missions. Chat,
  background routines, and the separate GitHub commit path do not depend on
  this preference.

The additive migration is mirrored for the Netlify database. Verify the
migration and both job-admission gates before publishing this release.
