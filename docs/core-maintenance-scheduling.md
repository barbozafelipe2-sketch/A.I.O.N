# Core maintenance lanes

The existing scheduled sweep rotates the first slot across enabled production
maintenance lanes within each 15-minute window. A lane that reports a failure
does not prevent later lanes from being attempted. Partial sweeps expose only
fixed lane names and retain a failing summary. The private pilot continues on
its isolated path and does not use this dispatcher.

Lane workers keep their original flags, bounded batches, task locks and effects
policy. This is fairness of scheduled maintenance order, not a strict global
priority queue: foreground chat and workload delivery can run independently,
and an invocation timeout can stop later lanes before their turn.
