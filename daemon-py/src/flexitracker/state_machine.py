"""Debounced hysteresis state machine.

Any change here MUST land as a change to the behavioural vectors in
`tests/vectors/`, which are the daemon's oracle for this logic. The behaviour:
- idle is confirmed only after `min_inactivity` and emitted **back-dated** to the
  last real input,
- return-to-active is confirmed only after `min_activity` of sustained input,
- periodic heartbeats bound crash/sleep damage,
- downtime (reboot/suspend/clock-step) is reconciled via the wall-clock
  gap and startup recover().

Pure with respect to its return value: `step` takes an observation and
returns events computed from no other input. All arithmetic is integer
milliseconds. It does emit DEBUG-level log records of every decision (fresh
input, idle/heartbeat/reconcile branches taken, anchors chosen) — that is
observability only, never consulted by the tests or by any other code, so it
does not compromise the vectors in `tests/vectors/` as the oracle for this
logic.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Optional

from .core import EventKind, event
from .logging_setup import LOGGER_NAME

logger = logging.getLogger(LOGGER_NAME)

# Input newer than this counts as "fresh" on a tick. Deliberately NOT poll_ms:
# freshness is "how recent must input be to mean the user is here", independent
# of how often we poll. See the Rust comment for the bug this prevents.
FRESH_INPUT_MS = 20_000

# While confirming a return to work, the longest pause between inputs that does
# not restart the clock. A floor under min_activity: at a 15 s poll, requiring
# every sample to fall within e.g. 5 s of an input drops genuine returns.
RETURN_GAP_MS = 30_000

ACTIVE = "Active"
IDLE = "Idle"


@dataclass
class Thresholds:
    poll_ms: int = 15_000
    min_inactivity_ms: int = 15 * 60_000
    min_activity_ms: int = 30_000
    heartbeat_ms: int = 5 * 60_000


@dataclass
class Persisted:
    """The persisted part — survives restarts so reboots reconcile (see recover).

    Written on every poll; accurate to the poll interval and independent of the
    network.
    """

    reported_state: str = IDLE
    last_active_time: Optional[int] = None
    last_heartbeat: Optional[int] = None
    pending_active_since: Optional[int] = None
    # Timestamp of the most recently emitted event; a backwards clock must never
    # emit below it (spans are paired in ts order).
    last_emitted_ts: Optional[int] = None
    # Wall clock at the previous tick, compared with the current one
    # to detect a suspend. Only meaningful within a single process run.
    last_seen_wall: Optional[int] = None


@dataclass
class Tick:
    """One observation from the OS."""

    now: int
    idle_ms: int
    locked: bool = False
    # Monotonic ms since the previous tick; None on the first tick.
    mono_elapsed_ms: Optional[int] = None


class StateMachine:
    def __init__(self, thresholds: Thresholds, persisted: Persisted) -> None:
        self.t = thresholds
        self.p = persisted

    def emit(self, ts: int, kind: str) -> dict:
        """Emit a span-boundary event (active/idle), holding the monotonic
        watermark so no path can emit one out of order relative to the last.
        Heartbeats go through `emit_heartbeat` instead, deliberately NOT
        through here: the backend pairs spans from active/idle ts alone
        (`pairSpans` in worktime.ts) and never requires an idle ts to be at or
        after some prior heartbeat's ts — a heartbeat is a wall-clock liveness
        ping, not a span boundary. Letting a heartbeat raise this watermark
        used to force a legitimately earlier, correctly back-dated idle close
        forward to the last heartbeat's ts — which happened on essentially
        every idle transition at default settings, since heartbeat_ms (5 min)
        is shorter than min_inactivity_ms, so a heartbeat has always
        fired since the real last input by the time idle_long confirms.
        Observed in production: an active span's real last input was 14:01:33,
        confirmed idle at 14:11:42, and got reported as ending 14:07:11 (the
        last heartbeat) instead — see CLAUDE.md."""
        prev = self.p.last_emitted_ts
        if prev is not None and ts < prev:
            ts = prev
        self.p.last_emitted_ts = ts
        return event(ts, kind)

    def emit_heartbeat(self, ts: int) -> dict:
        """A wall-clock liveness ping, not a span boundary — see `emit`. `ts`
        is always `tick.now` (never back-dated), so it never needs the
        backwards-clock clamp for itself, and must not raise the watermark
        that clamps a later active/idle back-date."""
        return event(ts, EventKind.HEARTBEAT)

    def input_fresh(self, tick: Tick) -> bool:
        return (not tick.locked) and tick.idle_ms < FRESH_INPUT_MS

    def last_evidence(self) -> Optional[int]:
        """The most recent local evidence the user was here. `last_active_time`
        is written on every poll that saw input; a heartbeat only proves the
        daemon was running (they continue through up to min_inactivity of no
        input), so it is a fallback for when no input time was recorded."""
        if self.p.last_active_time is not None:
            return self.p.last_active_time
        return self.p.last_heartbeat

    def reconcile_gap(self, gap_ms: int, last_input: Optional[int] = None) -> list:
        """Reconcile an unobserved interval (reboot/crash/suspend). Gaps below
        min_inactivity are absorbed; longer ones close the span back-dated to the
        last local evidence, and drop any unconfirmed return: presence on one side
        of an unobserved gap says nothing about the gap. `last_input` is the OS's
        own last-input time, used when it is earlier than that evidence. Shared by
        recover() and in-loop detection so they cannot drift apart."""
        if gap_ms < self.t.min_inactivity_ms:
            return []
        self.p.pending_active_since = None
        if self.p.reported_state != ACTIVE:
            logger.debug("reconcile_gap: gap_ms=%d while idle -> pending return dropped", gap_ms)
            return []
        anchor = self.last_evidence()
        if anchor is None:
            logger.debug("reconcile_gap: gap_ms=%d but no last evidence recorded -> nothing to anchor to", gap_ms)
            return []
        if last_input is not None:
            anchor = min(anchor, last_input)
        logger.debug(
            "reconcile_gap: gap_ms=%d >= min_inactivity_ms=%d -> closing span at anchor=%d "
            "(last_heartbeat=%s last_active_time=%s)",
            gap_ms, self.t.min_inactivity_ms, anchor, self.p.last_heartbeat, self.p.last_active_time,
        )
        self.p.reported_state = IDLE
        return [self.emit(anchor, EventKind.IDLE)]

    def recover(self, now: int) -> list:
        """On startup, reconcile downtime the daemon could not observe. The gap
        is measured from the last local evidence to now."""
        a = self.last_evidence()
        if a is None:
            logger.debug("recover: now=%d no last evidence recorded -> nothing to reconcile", now)
            return []
        gap = now - a
        logger.debug("recover: now=%d last_evidence=%d gap_ms=%d", now, a, gap)
        return self.reconcile_gap(gap)

    def due_heartbeat(self, now: int) -> bool:
        hb = self.p.last_heartbeat
        if hb is None:
            return True
        return now - hb >= self.t.heartbeat_ms

    def step(self, tick: Tick) -> list:
        out: list = []
        logger.debug(
            "tick: now=%d idle_ms=%d locked=%s mono_elapsed_ms=%s state=%s",
            tick.now, tick.idle_ms, tick.locked, tick.mono_elapsed_ms, self.p.reported_state,
        )

        # Downtime the daemon slept through, measured in wall-clock time since the
        # previous poll and since the last recorded input (which also catches an
        # idle period whose end fell between two polls). Deliberately not wall-minus-monotonic: Windows'
        # monotonic clock keeps running across a suspend, so that never fired
        # there. Runs BEFORE state handling (fresh input on wake must not absorb
        # the suspend). A backwards gap is a clock correction, ignored. The first
        # tick of a process (mono None) was already reconciled by recover().
        if tick.mono_elapsed_ms is not None and self.p.last_seen_wall is not None:
            wall_gap = tick.now - self.p.last_seen_wall
            gap = wall_gap
            if wall_gap >= 0 and self.p.last_active_time is not None:
                gap = max(gap, tick.now - self.p.last_active_time)
            if gap >= self.t.min_inactivity_ms:
                logger.debug(
                    "unobserved gap: gap=%d wall_gap=%d mono_elapsed_ms=%d -> reconciling",
                    gap, wall_gap, tick.mono_elapsed_ms,
                )
                out.extend(self.reconcile_gap(gap, tick.now - tick.idle_ms))
        self.p.last_seen_wall = tick.now

        fresh = self.input_fresh(tick)
        logger.debug(
            "input_fresh=%s (locked=%s idle_ms=%d fresh_threshold_ms=%d)",
            fresh, tick.locked, tick.idle_ms, FRESH_INPUT_MS,
        )
        if fresh:
            self.p.last_active_time = tick.now

        if self.p.reported_state == ACTIVE:
            idle_long = tick.locked or tick.idle_ms >= self.t.min_inactivity_ms
            logger.debug(
                "active-branch: idle_long=%s (locked=%s idle_ms=%d min_inactivity_ms=%d)",
                idle_long, tick.locked, tick.idle_ms, self.t.min_inactivity_ms,
            )
            if idle_long:
                # Back-date idle to when input actually stopped. On the LOCK path
                # keep the last-input anchor (reported idle at lock reflects the
                # lock, not the user's last activity); otherwise now - idle_ms is
                # the exact stop moment.
                if tick.locked:
                    ts = self.p.last_active_time if self.p.last_active_time is not None else tick.now
                    path = "locked"
                else:
                    ts = tick.now - tick.idle_ms
                    path = "idle_ms"
                logger.debug("-> closing active span: kind=idle ts=%d (path=%s)", ts, path)
                out.append(self.emit(ts, EventKind.IDLE))
                self.p.reported_state = IDLE
                self.p.pending_active_since = None
            elif self.due_heartbeat(tick.now):
                logger.debug(
                    "-> heartbeat due (last_heartbeat=%s heartbeat_ms=%d)",
                    self.p.last_heartbeat, self.t.heartbeat_ms,
                )
                out.append(self.emit_heartbeat(tick.now))
                self.p.last_heartbeat = tick.now
        else:  # IDLE
            # "Activity persisted for min_activity" must tolerate short pauses and
            # the poll interval. Sustained means input at both ends of the period,
            # so a single touch can never confirm by merely growing old.
            return_gap_ms = max(self.t.min_activity_ms, RETURN_GAP_MS)
            if tick.locked or tick.idle_ms >= return_gap_ms:
                if self.p.pending_active_since is not None:
                    logger.debug(
                        "idle-branch: pending activation dropped (locked=%s idle_ms=%d return_gap_ms=%d)",
                        tick.locked, tick.idle_ms, return_gap_ms,
                    )
                self.p.pending_active_since = None
            else:
                last_input = tick.now - tick.idle_ms
                # Start only on genuinely fresh input; once started, short pauses
                # no longer reset it. Anchor to the real resume moment.
                if fresh and self.p.pending_active_since is None:
                    self.p.pending_active_since = last_input
                    logger.debug("idle-branch: pending activation started, anchor=%d", self.p.pending_active_since)
                if self.p.pending_active_since is not None:
                    sustained_ms = last_input - self.p.pending_active_since
                    logger.debug(
                        "idle-branch: pending activation sustained_ms=%d min_activity_ms=%d",
                        sustained_ms, self.t.min_activity_ms,
                    )
                    if sustained_ms >= self.t.min_activity_ms:
                        logger.debug(
                            "-> confirming active: kind=active ts=%d", self.p.pending_active_since
                        )
                        out.append(self.emit(self.p.pending_active_since, EventKind.ACTIVE))
                        self.p.reported_state = ACTIVE
                        self.p.pending_active_since = None
                        self.p.last_heartbeat = tick.now
        return out
