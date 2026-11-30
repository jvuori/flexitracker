import { describe, expect, it } from "vitest";
import type { Period, PeriodType, Span } from "../src/worktime/interval";
import { duration } from "../src/worktime/interval";
import { DAEMON_PROTOCOL, DEFAULT_SETTINGS } from "../src/worktime/settings";
import type { Settings } from "../src/worktime/settings";
import { computeDay, computeWeek, pairSpans, roundToStep } from "../src/worktime/worktime";
import type { Correction, RawEvent } from "../src/worktime/worktime";

const H = 3600_000;
const MIN = 60_000;
const day = Date.UTC(2024, 5, 3); // Monday
const at = (h: number, m = 0) => day + h * H + m * MIN;
const S: Settings = { ...DEFAULT_SETTINGS, timezone: "UTC" };

const active = (h1: number, m1: number, h2: number, m2: number) => ({
  start: at(h1, m1),
  end: at(h2, m2),
});
function provMs(spans: Span[], p: Span["provenance"]): number {
  return spans.filter((s) => s.provenance === p).reduce((n, s) => n + (s.end - s.start), 0);
}

describe("pairSpans", () => {
  const ev = (machine_id: string, h: number, kind: RawEvent["kind"], m = 0): RawEvent => ({
    machine_id,
    ts: at(h, m),
    kind,
  });
  // 3 × heartbeatSec, the same grace the production callers derive.
  const GRACE = 3 * DAEMON_PROTOCOL.heartbeatSec * 1000;

  it("pairs active→idle transitions", () => {
    const { active: spans } = pairSpans(
      [ev("m1", 8, "active"), ev("m1", 10, "idle"), ev("m1", 11, "active"), ev("m1", 12, "idle")],
      at(23),
      GRACE,
    );
    expect(spans).toEqual([active(8, 0, 10, 0), active(11, 0, 12, 0)]);
  });
  it("unions across machines", () => {
    const { active: spans } = pairSpans(
      [ev("m1", 8, "active"), ev("m1", 12, "idle"), ev("m2", 11, "active"), ev("m2", 13, "idle")],
      at(23),
      GRACE,
    );
    expect(spans).toEqual([active(8, 0, 13, 0)]);
  });

  // The bug this bound exists for: an orphan span used to run to checkTime,
  // filling every day between the machine going quiet and someone looking.
  it("bounds an orphan open span at the last heartbeat plus grace", () => {
    const { active: spans } = pairSpans(
      [ev("m1", 8, "active"), ev("m1", 9, "heartbeat")],
      at(20),
      GRACE,
    );
    expect(spans).toEqual([{ start: at(8), end: at(9) + GRACE }]);
  });

  it("does not truncate a machine that is still heartbeating", () => {
    // Last heartbeat one minute ago: the bound lands in the future, so the
    // span runs to checkTime and a session in progress is untouched.
    const { active: spans, provisional } = pairSpans(
      [ev("m1", 8, "active"), ev("m1", 11, "heartbeat", 59)],
      at(12),
      GRACE,
    );
    expect(spans).toEqual([{ start: at(8), end: at(12) }]);
    expect(provisional[0]!.growing).toBe(true);
  });

  it("rides out a single missed heartbeat", () => {
    // Heartbeats at 09:00 and 09:10 with the 09:05 one lost; still working.
    const { active: spans } = pairSpans(
      [ev("m1", 8, "active"), ev("m1", 9, "heartbeat"), ev("m1", 9, "heartbeat", 10)],
      at(9, 12),
      GRACE,
    );
    expect(spans).toEqual([{ start: at(8), end: at(9, 12) }]);
  });

  it("lets an explicit idle beat the inferred bound", () => {
    // The machine's own account supersedes the backend's inference, even when
    // it reports working later than the bound would have allowed.
    const { active: spans, provisional } = pairSpans(
      [ev("m1", 8, "active"), ev("m1", 9, "heartbeat"), ev("m1", 16, "idle")],
      at(20),
      GRACE,
    );
    expect(spans).toEqual([active(8, 0, 16, 0)]);
    expect(provisional).toEqual([]);
  });

  // Idle is confirmed ~10 min after the last input and back-dated to it, so the
  // heartbeats sent while waiting carry LATER timestamps than the idle. They
  // must not reopen the span: the next `active` would be a no-op and the span
  // would run until the following idle — typically the next morning.
  it("does not let a heartbeat after a back-dated idle reopen the span", () => {
    // Real production shape, 19→20 Nov 2026 (shifted onto the test day).
    const { active: spans, provisional } = pairSpans(
      [
        ev("m1", 20, "active", 54),
        ev("m1", 23, "idle", 22),
        ev("m1", 23, "heartbeat", 24),
        ev("m1", 23, "heartbeat", 29),
        ev("m1", 30, "active", 30), // 06:30 next morning
        ev("m1", 30, "idle", 31),
      ],
      at(40),
      GRACE,
    );
    expect(spans).toEqual([active(20, 54, 23, 22), active(30, 30, 30, 31)]);
    expect(provisional).toEqual([]);
  });

  it("is not active after an idle merely because a stale heartbeat trails it", () => {
    const { active: spans, provisional } = pairSpans(
      [ev("m1", 8, "active"), ev("m1", 9, "idle"), ev("m1", 9, "heartbeat", 8)],
      at(9, 10),
      GRACE,
    );
    expect(spans).toEqual([active(8, 0, 9, 0)]);
    expect(provisional).toEqual([]);
  });

  it("extends a previously bounded span when late heartbeats arrive", () => {
    const events = [ev("m1", 8, "active"), ev("m1", 9, "heartbeat")];
    const before = pairSpans(events, at(20), GRACE).active;
    // The outbox drains: heartbeats through 15:00 arrive with true timestamps.
    const after = pairSpans([...events, ev("m1", 15, "heartbeat")], at(20), GRACE).active;
    expect(before).toEqual([{ start: at(8), end: at(9) + GRACE }]);
    expect(after).toEqual([{ start: at(8), end: at(15) + GRACE }]);
  });

  it("bounds a quiet machine without inflating a second, active one", () => {
    const { active: spans } = pairSpans(
      [
        ev("m1", 8, "active"), // laptop suspends after one heartbeat
        ev("m1", 8, "heartbeat", 30),
        ev("m2", 13, "active"), // desktop genuinely working
        ev("m2", 14, "idle"),
      ],
      at(20),
      GRACE,
    );
    expect(spans).toEqual([
      { start: at(8), end: at(8, 30) + GRACE },
      active(13, 0, 14, 0),
    ]);
  });

  it("marks a bounded period provisional and an observed one not", () => {
    const bounded = pairSpans([ev("m1", 8, "active"), ev("m1", 9, "heartbeat")], at(20), GRACE);
    expect(bounded.provisional).toEqual([
      { start: at(8), end: at(9) + GRACE, lastAlive: at(9), growing: false },
    ]);
    const closed = pairSpans([ev("m1", 8, "active"), ev("m1", 9, "idle")], at(20), GRACE);
    expect(closed.provisional).toEqual([]);
  });

  describe("byMachine (per-machine raw breakdown)", () => {
    it("keeps each machine's own intervals independent and sums to the merged result", () => {
      const { active: merged, byMachine } = pairSpans(
        [ev("m1", 8, "active"), ev("m1", 10, "idle"), ev("m2", 13, "active"), ev("m2", 14, "idle")],
        at(20),
        GRACE,
      );
      expect(merged).toEqual([active(8, 0, 10, 0), active(13, 0, 14, 0)]);
      expect(byMachine.get("m1")!.active).toEqual([active(8, 0, 10, 0)]);
      expect(byMachine.get("m2")!.active).toEqual([active(13, 0, 14, 0)]);
    });

    it("does not merge overlapping activity across machines in the per-machine view", () => {
      // m1 and m2 overlap 09:00-10:00; the merged result unions them into one
      // span, but each machine's own entry keeps its own, unmerged interval.
      const { active: merged, byMachine } = pairSpans(
        [ev("m1", 8, "active"), ev("m1", 10, "idle"), ev("m2", 9, "active"), ev("m2", 12, "idle")],
        at(20),
        GRACE,
      );
      expect(merged).toEqual([active(8, 0, 12, 0)]);
      expect(byMachine.get("m1")!.active).toEqual([active(8, 0, 10, 0)]);
      expect(byMachine.get("m2")!.active).toEqual([active(9, 0, 12, 0)]);
    });

    it("tracks growing/provisional independently per machine", () => {
      const { byMachine } = pairSpans(
        [
          ev("m1", 8, "active"), // m1 suspends after one heartbeat — bounded, not growing
          ev("m1", 8, "heartbeat", 30),
          ev("m2", 11, "active"), // m2 still heartbeating — growing
          ev("m2", 11, "heartbeat", 59),
        ],
        at(12),
        GRACE,
      );
      expect(byMachine.get("m1")!.provisional[0]!.growing).toBe(false);
      expect(byMachine.get("m2")!.provisional[0]!.growing).toBe(true);
    });

    it("a machine with no events has no entry", () => {
      const { byMachine } = pairSpans([ev("m1", 8, "active"), ev("m1", 9, "idle")], at(20), GRACE);
      expect(byMachine.has("m2")).toBe(false);
      expect(byMachine.size).toBe(1);
    });
  });
});

describe("computeDay bridging", () => {
  it("bridges a short in-hours gap and tags provenance", () => {
    const d = computeDay([active(8, 0, 10, 0), active(10, 20, 12, 0)], [], day, S, 0);
    expect(d.grossMs).toBe(4 * H);
    expect(provMs(d.spans, "auto_bridged")).toBe(20 * MIN);
    expect(provMs(d.spans, "sensor")).toBe(4 * H - 20 * MIN);
    expect(d.reviewableGaps).toHaveLength(0);
  });

  it("excludes a long in-hours gap as a reviewable candidate", () => {
    const d = computeDay([active(8, 0, 10, 0), active(13, 0, 16, 0)], [], day, S, 0);
    expect(d.grossMs).toBe(5 * H); // gap NOT counted
    expect(d.reviewableGaps).toEqual([active(10, 0, 13, 0)]);
  });

  it("does not bridge out-of-hours gaps but counts each burst", () => {
    const d = computeDay([active(19, 0, 19, 30), active(20, 15, 20, 45)], [], day, S, 0);
    expect(d.grossMs).toBe(1 * H);
    expect(d.reviewableGaps).toHaveLength(0);
  });

  it("drops sub-minimum active spans", () => {
    const tiny = { start: at(8), end: at(8, 0) + 30_000 }; // 30s
    const d = computeDay([tiny, active(9, 0, 10, 0)], [], day, S, 0);
    expect(d.grossMs).toBe(1 * H);
  });
});

describe("computeDay corrections", () => {
  it("add_work includes an excluded gap (manual_added) and clears the review flag", () => {
    const add: Correction = { kind: "add_work", start: at(10), end: at(13) };
    const d = computeDay([active(8, 0, 10, 0), active(13, 0, 16, 0)], [add], day, S, 0);
    expect(d.grossMs).toBe(8 * H);
    expect(provMs(d.spans, "manual_added")).toBe(3 * H);
    expect(d.reviewableGaps).toHaveLength(0);
    expect(d.lunchMs).toBe(30 * MIN); // 8h > 6h
    expect(d.workedMs).toBe(7.5 * H);
    expect(d.balanceMs).toBe(0); // 7.5h worked vs 7.5h norm
  });

  it("remove_work overrides an auto-bridged period", () => {
    const rm: Correction = { kind: "remove_work", start: at(10), end: at(10, 20) };
    const d = computeDay([active(8, 0, 10, 0), active(10, 20, 12, 0)], [rm], day, S, 0);
    expect(d.grossMs).toBe(4 * H - 20 * MIN);
    expect(provMs(d.spans, "auto_bridged")).toBe(0);
  });

  it("remove_work overrides sensor activity", () => {
    const rm: Correction = { kind: "remove_work", start: at(9), end: at(9, 30) };
    const d = computeDay([active(8, 0, 12, 0)], [rm], day, S, 0);
    expect(d.grossMs).toBe(4 * H - 30 * MIN);
  });

  it("add_work re-includes a removed period as a distinct manual span (add overrides remove, no merge)", () => {
    // Sensor covers 9–17; the user marks 15–16 private, then changes their mind
    // and adds it back. The explicit add wins over the removal, and the re-added
    // hour stays a distinct manual span — the two sensor periods never merge.
    const rm: Correction = { kind: "remove_work", start: at(15), end: at(16) };
    const add: Correction = { kind: "add_work", start: at(15), end: at(16) };
    const d = computeDay([active(9, 0, 17, 0)], [rm, add], day, S, 0);
    expect(d.grossMs).toBe(8 * H); // full 9–17 counts again
    expect(provMs(d.spans, "manual_added")).toBe(1 * H); // the re-added hour is manual (purple)
    expect(provMs(d.spans, "sensor")).toBe(7 * H); // surrounding measured time, unchanged
    expect(d.spans.filter((s) => s.provenance === "sensor")).toHaveLength(2); // still two separate spans
  });

  it("add_work overrides only the removed region it overlaps", () => {
    // remove 14–16, add back 15–16 → 14–15 stays excluded, 15–16 returns (manual).
    const rm: Correction = { kind: "remove_work", start: at(14), end: at(16) };
    const add: Correction = { kind: "add_work", start: at(15), end: at(16) };
    const d = computeDay([active(9, 0, 17, 0)], [rm, add], day, S, 0);
    expect(d.grossMs).toBe(7 * H); // 8h − 1h (14–15 still removed)
    expect(provMs(d.spans, "manual_added")).toBe(1 * H); // 15–16 re-added as manual
  });

  it("surfaces removed activity as removedSpans, cleared once re-added", () => {
    const rm: Correction = { kind: "remove_work", start: at(14), end: at(15) };
    const d = computeDay([active(8, 0, 16, 0)], [rm], day, S, 0);
    expect(d.removedSpans).toEqual([{ start: at(14), end: at(15) }]); // excluded, shown amber
    const d2 = computeDay(
      [active(8, 0, 16, 0)],
      [rm, { kind: "add_work", start: at(14), end: at(15) }],
      day,
      S,
      0,
    );
    expect(d2.removedSpans).toEqual([]); // re-added → no longer excluded
  });
});

function periodsOf(d: { periods: Period[] }, type: PeriodType) {
  return d.periods.filter((p) => p.type === type);
}
const COUNTED = new Set<PeriodType>(["sensor", "auto_bridged", "manual_added"]);

describe("computeDay partition", () => {
  it("tiles the whole day with no gaps or overlaps, counted sum == gross", () => {
    const d = computeDay([active(8, 0, 10, 0), active(10, 20, 12, 0)], [], day, S, 0);
    const ps = [...d.periods].sort((a, b) => a.start - b.start);
    expect(ps[0]!.start).toBe(day);
    for (let i = 1; i < ps.length; i++) expect(ps[i]!.start).toBe(ps[i - 1]!.end);
    expect(ps[ps.length - 1]!.end).toBe(day + 24 * H);
    const counted = ps.filter((p) => COUNTED.has(p.type)).reduce((n, p) => n + duration(p), 0);
    expect(counted).toBe(d.grossMs);
  });

  it("emits out-of-hours idle as explicit gap periods, not holes", () => {
    const d = computeDay([active(9, 0, 12, 0)], [], day, S, 0);
    const gaps = periodsOf(d, "gap");
    // Before 9 and after 12 are plain gaps.
    expect(gaps.some((g) => g.start === day && g.end === at(9))).toBe(true);
    expect(gaps.some((g) => g.start === at(12) && g.end === day + 24 * H)).toBe(true);
  });

  it("remove splits a straddling span and leaves uncounted sub-ranges as plain gaps", () => {
    // sensor 9–10 and 13–14; a 3h reviewable gap 10–13 between them.
    // remove_work 8–15 excludes only the counted 9–10 and 13–14; the empty
    // 8–9 and 14–15 sub-ranges stay plain gaps, and 10–13 stays reviewable.
    const rm: Correction = { kind: "remove_work", start: at(8), end: at(15) };
    const d = computeDay([active(9, 0, 10, 0), active(13, 0, 14, 0)], [rm], day, S, 0);
    expect(d.grossMs).toBe(0);
    expect(periodsOf(d, "removed").map((p) => [p.start, p.end])).toEqual([
      [at(9), at(10)],
      [at(13), at(14)],
    ]);
    expect(periodsOf(d, "review").map((p) => [p.start, p.end])).toEqual([[at(10), at(13)]]);
    // The empty sub-ranges of the remove (08–09, 14–15) are plain gaps, not
    // marked removed (they merge into the surrounding idle).
    const at830 = at(8, 30);
    const at1430 = at(14, 30);
    expect(d.periods.find((p) => p.start <= at830 && p.end > at830)!.type).toBe("gap");
    expect(d.periods.find((p) => p.start <= at1430 && p.end > at1430)!.type).toBe("gap");
  });

  it("add wrapping real activity yields manual periods that keep the sensor un-merged", () => {
    const add: Correction = { kind: "add_work", start: at(8), end: at(14), id: 42 };
    const d = computeDay([active(9, 0, 12, 0)], [add], day, S, 0);
    const manual = periodsOf(d, "manual_added");
    expect(manual.map((p) => [p.start, p.end])).toEqual([
      [at(8), at(9)],
      [at(12), at(14)],
    ]);
    // Each manual period is attributed to the add correction id.
    for (const p of manual) expect(p.correctionIds).toEqual([42]);
    // The real activity keeps its own provenance, un-merged.
    expect(periodsOf(d, "sensor").map((p) => [p.start, p.end])).toEqual([[at(9), at(12)]]);
  });

  it("removed periods carry the removing correction id", () => {
    const rm: Correction = { kind: "remove_work", start: at(9), end: at(10), id: 7 };
    const d = computeDay([active(8, 0, 12, 0)], [rm], day, S, 0);
    expect(periodsOf(d, "removed").map((p) => p.correctionIds)).toEqual([[7]]);
  });
});

describe("computeDay office envelope", () => {
  // Default office window is 08:00–16:00.
  it("uses natural boundaries of presence overlapping the window", () => {
    const d = computeDay(
      [
        active(6, 0, 6, 40), // pre-work: ends before 08:00 → does not belong
        active(7, 50, 8, 5), // overlaps 08:00 → belongs, natural start 07:50
        active(10, 0, 11, 0),
        active(15, 55, 16, 30), // overlaps 16:00 → belongs, natural end 16:30
        active(20, 0, 21, 0), // evening → does not belong
      ],
      [],
      day,
      S,
      0,
    );
    expect(d.officeEnvelope).toEqual({ start: at(7, 50), end: at(16, 30) });
  });

  it("is null when no presence overlaps the office window", () => {
    const d = computeDay([active(20, 0, 21, 0)], [], day, S, 0);
    expect(d.officeEnvelope).toBeNull();
  });
});

describe("lunch and norms", () => {
  it("applies lunch only when the day exceeds the threshold", () => {
    const short = computeDay([active(9, 0, 14, 0)], [], day, S, 0); // 5h ≤ 6h
    expect(short.lunchMs).toBe(0);
    const long = computeDay([active(8, 0, 16, 0)], [], day, S, 0); // 8h > 6h
    expect(long.lunchMs).toBe(30 * MIN);
    expect(long.workedMs).toBe(7.5 * H);
  });
  it("no norm on a non-working weekday (Sunday)", () => {
    const d = computeDay([active(10, 0, 12, 0)], [], day, S, 6);
    expect(d.normMs).toBe(0);
    expect(d.balanceMs).toBe(2 * H);
  });
});

describe("roundToStep", () => {
  it("rounds to the nearest half hour", () => {
    expect(roundToStep(7 * H + 37 * MIN, 30)).toBe(7.5 * H);
    expect(roundToStep(7 * H + 50 * MIN, 30)).toBe(8 * H);
  });
});

describe("computeWeek", () => {
  it("assembles Mon–Sun and sums the weekly total and balance", () => {
    const events: RawEvent[] = [
      { machine_id: "m", ts: at(8), kind: "active" },
      { machine_id: "m", ts: at(16), kind: "idle" },
    ];
    const w = computeWeek(day, events, [], S, at(23));
    expect(w.days).toHaveLength(7);
    expect(w.days[0]!.workedMs).toBe(7.5 * H); // Monday 8h - lunch
    expect(w.weeklyWorkedMs).toBe(7.5 * H); // only Monday has data
    expect(w.weeklyBalanceMs).toBe(7.5 * H - S.weeklyNormMin * MIN);
  });

  // The failure this change exists to stop. A machine that goes down without
  // emitting idle used to fill every day from then until the week was viewed:
  // Friday to midnight, all of Saturday, and Sunday up to now.
  it("does not bleed a machine's downtime into the following days", () => {
    const GRACE = 3 * DAEMON_PROTOCOL.heartbeatSec * 1000;
    const D = 24 * H;
    const fri = day + 4 * D;
    const events: RawEvent[] = [
      { machine_id: "m", ts: fri + 9 * H, kind: "active" },
      { machine_id: "m", ts: fri + 16 * H, kind: "heartbeat" },
      // then nothing — abrupt shutdown, no idle ever emitted
    ];
    // Viewed Sunday evening, two days later.
    const w = computeWeek(day, events, [], S, day + 6 * D + 18 * H);

    expect(w.days[4]!.grossMs).toBe(7 * H + GRACE); // Friday: 09:00 → 16:00 + grace
    expect(w.days[5]!.grossMs).toBe(0); // Saturday untouched
    expect(w.days[6]!.grossMs).toBe(0); // Sunday untouched
  });
});

describe("the remainder past the bound is an ordinary gap", () => {
  const GRACE = 3 * DAEMON_PROTOCOL.heartbeatSec * 1000;

  it("leaves an out-of-hours tail uncounted", () => {
    // Bound lands at 16:15, past the 16:00 office-hours end, so the rest of the
    // evening is a plain gap that bridging does not touch.
    const events: RawEvent[] = [
      { machine_id: "m", ts: at(9), kind: "active" },
      { machine_id: "m", ts: at(16), kind: "heartbeat" },
    ];
    const w = computeWeek(day, events, [], S, at(23));
    expect(w.days[0]!.grossMs).toBe(7 * H + GRACE);
  });

  it("bridges an in-hours sub-threshold tail like any other sensor gap", () => {
    // Two machines on purpose. A single machine's later `active` would just
    // continue its still-open span and never orphan it, so the bound would not
    // apply at all and this would pass without testing anything.
    //
    // m1 drops after its 10:00 heartbeat (bound 10:15); m2 picks up at 10:30.
    // The 15-minute hole is in-hours and under the private-leave threshold, so
    // existing rules bridge it — a truncated remainder needs no special case.
    const events: RawEvent[] = [
      { machine_id: "m1", ts: at(8), kind: "active" },
      { machine_id: "m1", ts: at(10), kind: "heartbeat" },
      { machine_id: "m2", ts: at(10, 30), kind: "active" },
      { machine_id: "m2", ts: at(12), kind: "idle" },
    ];
    const w = computeWeek(day, events, [], S, at(23));
    const bridged = w.days[0]!.periods.filter((p) => p.type === "auto_bridged");
    expect(bridged).toHaveLength(1);
    expect(bridged[0]!.start).toBe(at(10) + GRACE);
    expect(bridged[0]!.end).toBe(at(10, 30));
    expect(w.days[0]!.grossMs).toBe(4 * H); // 08:00–12:00, hole bridged
  });
});

describe("non-working days credit only", () => {
  const DAY = 24 * H;

  it("a non-working day with work credits exactly the worked time", () => {
    // Saturday (weekday 5) is not in the default Mon–Fri working set.
    const d = computeDay([active(9, 0, 12, 0)], [], day, S, 5);
    expect(d.isWorkingDay).toBe(false);
    expect(d.normMs).toBe(0);
    expect(d.workedMs).toBe(3 * H);
    expect(d.balanceMs).toBe(d.workedMs);
    expect(d.balanceMs).toBeGreaterThanOrEqual(0);
  });

  it("weekend work adds to the weekly balance", () => {
    const satStart = day + 5 * DAY; // Saturday of this week
    const events: RawEvent[] = [
      { machine_id: "m", ts: satStart + 9 * H, kind: "active" },
      { machine_id: "m", ts: satStart + 12 * H, kind: "idle" },
    ];
    const checkTime = day + 7 * DAY;
    const worked = computeWeek(day, events, [], S, checkTime);
    const empty = computeWeek(day, [], [], S, checkTime);
    expect(worked.days[5]!.isWorkingDay).toBe(false);
    expect(worked.days[5]!.balanceMs).toBe(3 * H);
    expect(worked.weeklyBalanceMs - empty.weeklyBalanceMs).toBe(3 * H);
  });

  it("flipping a weekday out of the working set zeroes its norm", () => {
    const noMonday: Settings = { ...S, workingWeekdays: [1, 2, 3, 4] };
    const off = computeDay([], [], day, noMonday, 0); // Monday, now non-working, no work
    expect(off.isWorkingDay).toBe(false);
    expect(off.normMs).toBe(0);
    expect(off.balanceMs).toBe(0);
    // Still a working day under the default set: a no-work day owes the norm.
    const on = computeDay([], [], day, S, 0);
    expect(on.normMs).toBe(S.dailyNormMin * MIN);
    expect(on.balanceMs).toBe(-S.dailyNormMin * MIN);
  });
});

describe("personal-ledger computeDay", () => {
  it("does not bridge a short in-hours gap (no office-hours concept)", () => {
    const d = computeDay(
      [active(8, 0, 10, 0), active(10, 20, 12, 0)],
      [],
      day,
      S,
      0,
      [],
      "personal",
    );
    // Work mode would bridge the 20-minute gap; personal mode leaves it a gap.
    expect(d.grossMs).toBe(4 * H - 20 * MIN);
    expect(provMs(d.spans, "auto_bridged")).toBe(0);
    expect(d.reviewableGaps).toHaveLength(0);
  });

  it("does not exclude a long in-hours gap as reviewable either — it is just a gap", () => {
    const d = computeDay(
      [active(8, 0, 10, 0), active(13, 0, 16, 0)],
      [],
      day,
      S,
      0,
      [],
      "personal",
    );
    expect(d.grossMs).toBe(5 * H);
    expect(d.reviewableGaps).toHaveLength(0);
    expect(d.periods.filter((p) => p.type === "review")).toHaveLength(0);
  });

  it("applies no lunch deduction regardless of day length", () => {
    const d = computeDay([active(8, 0, 18, 0)], [], day, S, 0, [], "personal"); // 10h
    expect(d.lunchMs).toBe(0);
    expect(d.workedMs).toBe(d.grossMs);
  });

  it("has no norm or balance beyond raw worked time, on a working or non-working day alike", () => {
    const monday = computeDay([active(9, 0, 12, 0)], [], day, S, 0, [], "personal"); // Monday, working weekday
    const saturday = computeDay([active(9, 0, 12, 0)], [], day, S, 5, [], "personal"); // Saturday
    expect(monday.normMs).toBe(0);
    expect(saturday.normMs).toBe(0);
    expect(monday.balanceMs).toBe(3 * H);
    expect(saturday.balanceMs).toBe(3 * H);
  });

  it("exposes no office envelope and no holiday flag", () => {
    const hol: Correction = { kind: "holiday", start: day, end: day + 24 * H };
    const d = computeDay([active(7, 0, 17, 0)], [hol], day, S, 0, [], "personal");
    expect(d.officeEnvelope).toBeNull();
    expect(d.isHoliday).toBe(false); // holiday corrections are a work-ledger concept
  });

  it("add_work and remove_work still work as plain include/exclude", () => {
    const add: Correction = { kind: "add_work", start: at(20), end: at(21) };
    const withAdd = computeDay([], [add], day, S, 0, [], "personal");
    expect(withAdd.grossMs).toBe(1 * H);
    expect(provMs(withAdd.spans, "manual_added")).toBe(1 * H);

    const rm: Correction = { kind: "remove_work", start: at(9), end: at(10) };
    const withRemove = computeDay([active(9, 0, 12, 0)], [rm], day, S, 0, [], "personal");
    expect(withRemove.grossMs).toBe(2 * H);
  });
});

describe("personal-ledger computeWeek", () => {
  it("sums plain activity across the week with no weekly norm", () => {
    const events: RawEvent[] = [
      { machine_id: "personal-laptop", ts: at(20), kind: "active" },
      { machine_id: "personal-laptop", ts: at(22), kind: "idle" },
    ];
    const w = computeWeek(day, events, [], S, at(23), "personal");
    expect(w.days[0]!.workedMs).toBe(2 * H);
    expect(w.weeklyNormMs).toBe(0);
    expect(w.weeklyWorkedMs).toBe(2 * H);
    expect(w.weeklyBalanceMs).toBe(2 * H);
  });
});

describe("role-filtered input (simulating the tenant-do.ts caller)", () => {
  // worktime.ts itself has no notion of machine role — the caller filters
  // RawEvent[] by role before calling computeWeek, once per ledger. These
  // tests exercise that contract at the pairSpans/computeWeek boundary.
  it("work and personal ledgers compute independently from disjoint machine sets", () => {
    const allEvents: RawEvent[] = [
      { machine_id: "work-laptop", ts: at(9), kind: "active" },
      { machine_id: "work-laptop", ts: at(12), kind: "idle" },
      { machine_id: "music-pc", ts: at(20), kind: "active" },
      { machine_id: "music-pc", ts: at(22), kind: "idle" },
    ];
    const workEvents = allEvents.filter((e) => e.machine_id === "work-laptop");
    const personalEvents = allEvents.filter((e) => e.machine_id === "music-pc");

    const workWeek = computeWeek(day, workEvents, [], S, at(23), "work");
    const personalWeek = computeWeek(day, personalEvents, [], S, at(23), "personal");

    expect(workWeek.days[0]!.grossMs).toBe(3 * H); // 09:00-12:00 only
    expect(personalWeek.days[0]!.workedMs).toBe(2 * H); // 20:00-22:00 only, no lunch/norm
    expect(workWeek.weeklyNormMs).toBeGreaterThan(0);
    expect(personalWeek.weeklyNormMs).toBe(0);
  });

  it("simultaneous work and personal machine activity is not unioned across ledgers", () => {
    const allEvents: RawEvent[] = [
      { machine_id: "work-laptop", ts: at(9), kind: "active" },
      { machine_id: "work-laptop", ts: at(11), kind: "idle" },
      { machine_id: "personal-laptop", ts: at(9, 30), kind: "active" }, // overlaps
      { machine_id: "personal-laptop", ts: at(10, 30), kind: "idle" },
    ];
    const workWeek = computeWeek(
      day,
      allEvents.filter((e) => e.machine_id === "work-laptop"),
      [],
      S,
      at(23),
      "work",
    );
    const personalWeek = computeWeek(
      day,
      allEvents.filter((e) => e.machine_id === "personal-laptop"),
      [],
      S,
      at(23),
      "personal",
    );
    // Each ledger sees only its own machine's activity — no merging, no
    // suppression from the other machine's overlapping window.
    expect(workWeek.days[0]!.grossMs).toBe(2 * H); // 09:00-11:00
    expect(personalWeek.days[0]!.workedMs).toBe(1 * H); // 09:30-10:30
  });
});

describe("holiday days", () => {
  const DAY = 24 * H;
  const hol = (dayStart: number, id = 1): Correction => ({
    kind: "holiday",
    start: dayStart,
    end: dayStart + DAY,
    id,
  });

  it("zeroes the norm of a working day and credits any work", () => {
    // Monday (weekday 0) is a working day; marking it a holiday zeroes its norm.
    const off = computeDay([], [hol(day)], day, S, 0);
    expect(off.isHoliday).toBe(true);
    expect(off.isWorkingDay).toBe(true);
    expect(off.normMs).toBe(0);
    expect(off.balanceMs).toBe(0);
    // Work on a holiday still credits (worked − zero norm).
    const worked = computeDay([active(9, 0, 11, 0)], [hol(day)], day, S, 0);
    expect(worked.normMs).toBe(0);
    expect(worked.workedMs).toBe(2 * H);
    expect(worked.balanceMs).toBe(2 * H);
  });

  it("a holiday's worked time adds to the weekly balance", () => {
    const events: RawEvent[] = [
      { machine_id: "m", ts: day + 9 * H, kind: "active" },
      { machine_id: "m", ts: day + 11 * H, kind: "idle" },
    ];
    const checkTime = day + 7 * DAY;
    const worked = computeWeek(day, events, [hol(day)], S, checkTime);
    const idle = computeWeek(day, [], [hol(day)], S, checkTime);
    expect(worked.days[0]!.balanceMs).toBe(2 * H);
    expect(worked.weeklyBalanceMs - idle.weeklyBalanceMs).toBe(2 * H);
  });

  it("one holiday on a working day reduces the weekly norm by one daily norm", () => {
    const w = computeWeek(day, [], [hol(day)], S, day + 7 * DAY);
    expect(w.weeklyNormMs).toBe(S.weeklyNormMin * MIN - S.dailyNormMin * MIN);
  });

  it("a full week of holidays nets to zero", () => {
    // Holidays on all five working weekdays (Mon–Fri).
    const holidays = [0, 1, 2, 3, 4].map((i) => hol(day + i * DAY, i + 1));
    const w = computeWeek(day, [], holidays, S, day + 7 * DAY);
    expect(w.days.slice(0, 5).every((d) => d.isHoliday && d.balanceMs === 0)).toBe(true);
    expect(w.weeklyNormMs).toBe(0);
    expect(w.weeklyBalanceMs).toBe(0);
  });

  it("a holiday on a non-working day leaves the weekly norm unchanged", () => {
    const satStart = day + 5 * DAY; // Saturday is non-working by default
    const w = computeWeek(day, [], [hol(satStart)], S, day + 7 * DAY);
    expect(w.days[5]!.isHoliday).toBe(true);
    expect(w.days[5]!.isWorkingDay).toBe(false);
    expect(w.weeklyNormMs).toBe(S.weeklyNormMin * MIN);
  });
});
