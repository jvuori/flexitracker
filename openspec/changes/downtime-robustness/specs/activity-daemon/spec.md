## MODIFIED Requirements

### Requirement: Debounced hysteresis state machine with back-dating
The daemon SHALL emit only state-transition events (active/idle), confirming a transition to idle only after inactivity persists for at least `min_inactivity`, and optionally confirming a transition to active only after activity persists for at least `min_activity`. Emitted events SHALL be back-dated to the true transition time, not the time the threshold tripped.

A confirmed idle SHALL be back-dated to the moment inactivity **began**, derived from the idle duration the operating system reports rather than from the last poll at which input appeared fresh, so the timestamp is exact rather than quantised to the poll interval. It SHALL NOT be back-dated earlier than the last observed activity, so an implausible reading from the operating system cannot move the transition backwards.

Where the transition is caused by the session locking rather than by inactivity elapsing, the daemon SHALL back-date to the last observed input instead, because reported idle time at that moment reflects the lock rather than the user's last activity.

"Activity persists for at least `min_activity`" SHALL mean that the user was present throughout that window, not that every sampling instant observed recent input. Real work contains short pauses — reading, thinking, talking — and a pending return SHALL survive them. It SHALL be abandoned only when the user has been idle for at least `min_activity` itself, since sustained activity cannot span a hole that long. The confirmed event SHALL be back-dated to when activity resumed rather than to the poll that noticed it.

#### Scenario: A short pause does not restart the return-to-work clock
- **WHEN** the user returns and works, pauses briefly to read for less than `min_activity`, and continues
- **THEN** the active transition is confirmed once `min_activity` has elapsed since activity resumed, rather than the clock restarting at each pause

#### Scenario: A single stray input does not confirm a return
- **WHEN** input is observed once and the user is then idle for at least `min_activity`
- **THEN** no active transition is emitted and the pending return is abandoned

#### Scenario: Short break absorbed
- **WHEN** the user is inactive for less than `min_inactivity` and then resumes
- **THEN** no idle event is emitted and the active span remains continuous

#### Scenario: Confirmed idle is back-dated
- **WHEN** inactivity reaches `min_inactivity` at time T after the last input at time T0
- **THEN** an idle event is emitted with timestamp T0, not T

#### Scenario: Back-dating is exact, not poll-quantised
- **WHEN** inactivity began part-way between two polls and the transition later confirms
- **THEN** the idle event is timestamped at the moment inactivity began, not at the poll that last saw fresh input

#### Scenario: Lock back-dates to the last real input
- **WHEN** the session is locked while reported idle time is near zero
- **THEN** the idle event is back-dated to the last observed input, not to the moment of locking

### Requirement: Reboot and crash recovery via persisted state
On startup the daemon SHALL read persisted last-active-time and last-reported-state and reconcile any downtime gap: gaps shorter than `min_inactivity` are absorbed into the ongoing span; longer gaps emit a back-dated idle at the last heartbeat followed by an active at resume.

Reconciliation SHALL back-date the close to the most recent local evidence of activity available, not to the coarsest. Because last-active-time is recorded on every poll while heartbeats are minutes apart, anchoring to the later of the two bounds the residual over-count by the poll interval rather than by the heartbeat interval. This evidence is written locally on every poll and is therefore unaffected by network conditions, which is what makes daemon-side reconciliation more reliable than any inference the backend can make about a quiet machine.

The daemon SHALL apply the same reconciliation **while running**, not only at startup, because suspend and hibernate freeze the process rather than restarting it. It SHALL detect an interval during which it was not executing from wall-clock time elapsed between observations (see `idle-detection-accuracy`: the monotonic clock keeps running across suspend on Windows), and SHALL treat an interval of at least `min_inactivity` as downtime, reconciling it identically to a restart. Startup and in-process reconciliation SHALL share one implementation so their behaviour cannot diverge.

#### Scenario: Brief reboot absorbed
- **WHEN** the machine was off for less than `min_inactivity`
- **THEN** the daemon continues the previous span without emitting a transition

#### Scenario: Close is back-dated to the latest local evidence
- **WHEN** downtime is reconciled and the last recorded input is more recent than the last heartbeat
- **THEN** the idle event is back-dated to the last recorded input, not to the older heartbeat

#### Scenario: Reconciliation is unaffected by connectivity
- **WHEN** the machine has been unable to reach the backend for an extended period and then goes down
- **THEN** reconciliation still back-dates correctly from locally persisted state, and the buffered events convey it once connectivity returns

#### Scenario: Long downtime reconciled
- **WHEN** the machine was off for longer than `min_inactivity`
- **THEN** the daemon emits idle at the last heartbeat time and active at the resume time

#### Scenario: Sleep and resume without a restart
- **WHEN** the machine sleeps for longer than `min_inactivity` and resumes without the daemon process restarting
- **THEN** the daemon closes the span back-dated to the last heartbeat, and does not count the suspended interval as working time

#### Scenario: Resume with immediate user input
- **WHEN** the user provides input immediately on wake, so the reported idle time is small
- **THEN** the suspended interval is still recognised as downtime and excluded, rather than being absorbed into the ongoing active span

#### Scenario: Brief suspend absorbed
- **WHEN** the machine is suspended for less than `min_inactivity`
- **THEN** the interval is absorbed into the ongoing span, consistently with a brief reboot

### Requirement: Offline outbox with idempotent flush
The daemon SHALL buffer events to a durable local outbox and, on reconnect, flush the entire queue to the backend. Each batch SHALL carry a monotonic `batch_seq` so the backend can deduplicate re-sent batches.

Outbox and state writes SHALL be atomic, so that a crash or power loss during a write cannot leave a partially written file that prevents the daemon from starting or discards buffered events. The queue SHALL be bounded so that an extended offline period cannot grow it without limit, discarding only events already too old for the backend to accept. The queue SHALL be flushed in bounded chunks, each with its own `batch_seq`, and a chunk SHALL be cleared only when that chunk is acknowledged, so a queue larger than one request can still drain.

#### Scenario: Events buffered while offline
- **WHEN** the backend is unreachable and the user keeps working
- **THEN** events accumulate in the local outbox and are not lost

#### Scenario: Queue flushed on reconnect
- **WHEN** connectivity is restored
- **THEN** the daemon sends all buffered batches and clears them only after acknowledgement

#### Scenario: Crash during a write leaves a usable outbox
- **WHEN** the process is killed or the machine loses power while the outbox is being written
- **THEN** the daemon starts normally afterwards and the previously acknowledged contents are intact

#### Scenario: Long offline period drains in chunks
- **WHEN** the queue has grown larger than a single request may carry
- **THEN** it is sent as multiple acknowledged chunks rather than failing as one oversized request

## ADDED Requirements

### Requirement: Clock changes are distinguished from downtime
The daemon SHALL NOT treat a routine wall-clock adjustment as downtime. Steps smaller than `min_inactivity` SHALL be absorbed. A forward step of `min_inactivity` or more cannot be told apart from a suspend and is treated as one.

A backwards wall-clock movement SHALL never close a span or produce working time. No emitted event SHALL carry a timestamp earlier than the last event the daemon emitted, because events are ordered by timestamp when paired into spans and an out-of-order transition would pair the wrong edges.

#### Scenario: Clock corrected backwards
- **WHEN** the system clock is stepped backwards while the daemon is running
- **THEN** no span is closed, no negative-length span is produced, and no emitted event precedes the previously emitted event

#### Scenario: Small clock correction absorbed
- **WHEN** time synchronisation steps the clock by less than `min_inactivity`
- **THEN** the adjustment is absorbed and no downtime is reconciled
