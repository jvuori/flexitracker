## MODIFIED Requirements

### Requirement: Debounced hysteresis state machine with back-dating
The daemon SHALL emit only state-transition events (active/idle), confirming a transition to idle only after inactivity persists for at least `min_inactivity` (default 15 minutes), and confirming a transition to active only after activity is sustained for at least `min_activity`. Emitted events SHALL be back-dated to the true transition time, not the time the threshold tripped.

A confirmed idle SHALL be back-dated to the moment inactivity began, derived from the idle duration the operating system reports. Where the transition is caused by the session locking, it SHALL be back-dated to the last observed input instead.

Activity is sustained when input is observed at two moments at least `min_activity` apart with no pause of `max(min_activity, 30 s)` or longer between observations, so that the poll interval cannot defeat a genuine return. A single input SHALL NOT confirm a return however long it has been pending.

#### Scenario: Short break absorbed
- **WHEN** the user is inactive for less than `min_inactivity` and then resumes
- **THEN** no idle event is emitted and the active span remains continuous

#### Scenario: Confirmed idle is back-dated
- **WHEN** inactivity reaches `min_inactivity` at time T after the last input at time T0
- **THEN** an idle event is emitted with timestamp T0, not T

#### Scenario: Return with a confirmation shorter than the poll interval
- **WHEN** `min_activity` is shorter than the poll interval and the user's inputs are several seconds old at each poll
- **THEN** the return is confirmed, back-dated to the first input

#### Scenario: Single touch
- **WHEN** one input is observed and no other follows
- **THEN** no active event is emitted

### Requirement: Reboot and crash recovery via persisted state
The daemon SHALL reconcile any interval it did not observe, on startup and while running, through one shared implementation. Intervals shorter than `min_inactivity` are absorbed; longer ones close an open span back-dated to the last recorded input (or the last heartbeat when no input was recorded) and drop any unconfirmed return.

While running, the interval SHALL be measured in wall-clock time since the previous poll and since the last recorded input. It SHALL NOT depend on the monotonic clock stopping during suspend, which is not the case on every platform. Backwards wall-clock movement SHALL be ignored.

#### Scenario: Brief reboot absorbed
- **WHEN** the machine was off for less than `min_inactivity`
- **THEN** the daemon continues the previous span without emitting a transition

#### Scenario: Long downtime reconciled
- **WHEN** the machine was off or asleep for longer than `min_inactivity`
- **THEN** the daemon emits idle at the last recorded input and active only once the return is confirmed

#### Scenario: Resume on a platform whose monotonic clock runs during suspend
- **WHEN** the machine sleeps for longer than `min_inactivity` and the user provides input immediately on wake
- **THEN** the suspended interval is excluded

#### Scenario: Unconfirmed return at shutdown
- **WHEN** one input is observed on Friday, the machine shuts down, and work resumes on Monday
- **THEN** the active event is dated on Monday

## ADDED Requirements

### Requirement: Network requests cannot stall tracking
Every request the daemon makes SHALL have a timeout, and a timed-out or interrupted request SHALL leave its events queued for retry.

#### Scenario: Unresponsive network
- **WHEN** the backend accepts a connection but never responds
- **THEN** the request is abandoned, polling continues and the batch is retried
