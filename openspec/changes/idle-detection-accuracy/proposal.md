## Why

Replaying eleven days of one Windows work laptop's recorded polls (19–30 Nov 2026) against the predecessor tracker showed the daemon reporting 1875 active minutes where the predecessor reported 2066. Thinking and reading pauses of 10–15 minutes closed spans (about 167 of the 193 missed minutes), and genuine returns were confirmed late because the confirmation window is shorter than the poll interval. The same logs showed two latent over-counts: suspend detection never fires on Windows, and a return still unconfirmed at shutdown is confirmed from before the downtime.

## What Changes

- The inactivity threshold becomes **15 minutes** (was 10), in the backend constant and the daemon defaults. The downtime-absorption boundary moves with it.
- A return is confirmed by input at two moments at least `min_activity` apart, with pauses shorter than `max(min_activity, 30 s)` tolerated. A single touch never confirms.
- Downtime while running is measured as wall-clock time since the last poll and since the last recorded input, not as wall-minus-monotonic divergence.
- Downtime of at least `min_inactivity` drops an unconfirmed return, in every state.
- A reconciled close anchors to the last input; a heartbeat is only a fallback.
- Network requests time out, since a hung request stalls polling.

## Capabilities

### New Capabilities
<!-- none -->

### Modified Capabilities
- `activity-daemon`: threshold, return confirmation and downtime detection as above.

## Impact

- **Daemon**: `state_machine.py`, `config.py`, `sender.py`; new vectors 26–31. Earlier vectors are pinned to the 600 s they were written for, expectations unchanged.
- **Backend**: `DAEMON_PROTOCOL.minInactivitySec`. Daemons pick it up at their next start, including already-released ones. Fewer transitions, so write volume falls.
- **Data**: no migration; recorded events keep the thresholds in force when they were captured.
- **Depends on** the backend rule that a heartbeat never opens a span: with a 15-minute wait up to three heartbeats trail each back-dated idle.
