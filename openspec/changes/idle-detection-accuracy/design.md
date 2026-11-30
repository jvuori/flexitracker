## Decisions

**D1 — 15 minutes.** Matches the predecessor, whose numbers the user trusts. The logs cannot prove presence during a 12-minute pause; this is a deliberate benefit of the doubt.

**D2 — Keep return confirmation, make it poll-tolerant.** Confirming on the first input would match the predecessor more closely, but `minActivitySec` is a user preference and a stray touch would split gaps used for bridging. Replay (missed minutes versus the predecessor): 16.6 with a 30 s return gap, about 4 with 120 s. 30 s keeps the existing meaning of "sustained" at the default `min_activity`.

**D3 — Wall clock, not divergence.** Windows' monotonic clock advances across suspend: over a 62-hour weekend it was ahead of wall time, and the largest positive divergence in the logs was 3 ms. The cost is that a forward clock step of 15 minutes or more is read as downtime (it already was) and so is a daemon stalled that long, hence the request timeout. Backwards steps stay ignored.

**D4 — Anchor to the last input.** Heartbeats continue through up to `min_inactivity` without input, so anchoring to the later of the two over-counted by up to that much.

## Result

Replay with these rules: 2067 minutes versus the predecessor's 2066.
