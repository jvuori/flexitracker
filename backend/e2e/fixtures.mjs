// Wipe → load → validate the scenario fixtures. Runs identically against local
// wrangler dev and QA (only the way it obtains the first key differs). Every run
// re-materializes the data, so QA can be freely explored between runs.
//
//   Local:  BASE=http://localhost:8787 node e2e/fixtures.mjs
//   QA:     BASE=https://…qa….workers.dev node e2e/fixtures.mjs   (self-provisioning)
//
// PROD PROTECTION (belt and suspenders):
//   1. The /test/* endpoints only exist where QA_TEST_MODE=1 — never in PROD.
//   2. This loader hard-refuses any BASE that looks like prod (below).

import { MACHINES, WEEKS } from "./fixtures.data.mjs";

const BASE = process.env.BASE ?? "http://localhost:8787";
const H = 3600_000;
const MIN = 60_000;

// --- PROD guard: refuse to ever run against production. -------------------
if (/prod/i.test(BASE) || process.env.PROD === "1") {
  console.error(`REFUSING to load test data against a production target: ${BASE}`);
  process.exit(2);
}

let failures = 0;
const check = (name, cond, detail = "") => {
  if (!cond) failures++;
  if (!cond) console.log(`  ✗ ${name}  <-- ${detail}`);
};

async function jf(path, opts = {}, key) {
  const headers = { "content-type": "application/json", ...(opts.headers ?? {}) };
  if (key) headers.authorization = `Bearer ${key}`;
  const r = await fetch(BASE + path, { ...opts, headers });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path} -> ${r.status} ${JSON.stringify(body)}`);
  return body;
}

// Monday 00:00 UTC of the week at `offset` weeks from now.
function monday(offset) {
  const now = new Date();
  const dowMon0 = (now.getUTCDay() + 6) % 7;
  const thisMon =
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - dowMon0 * 86400_000;
  return thisMon + offset * 7 * 86400_000;
}
const tsOf = (offset, wd, [h, m]) => monday(offset) + wd * 86400_000 + (h * 60 + m) * MIN;

// Fully self-provisioning: /test/bootstrap wipes ALL data and returns freshly
// minted machine keys for the fixtures account. No pre-existing key, no manual
// step, identical on local and QA.
async function acquireKeys() {
  const r = await jf("/test/bootstrap", { method: "POST" });
  const keys = r.keys ?? [];
  if (keys.length < MACHINES.length) {
    throw new Error(
      // Never echo the raw response: it carries live machine access keys and CI
      // logs are public on a public repo. Shape only.
      `/test/bootstrap returned ${keys.length} keys, need ${MACHINES.length} ` +
        `(is QA_TEST_MODE=1 and /test bypassed in Access?): ` +
        `${JSON.stringify({ accountId: r.accountId, fields: Object.keys(r ?? {}) })}`,
    );
  }
  return keys;
}

async function main() {
  check("health", (await (await fetch(BASE + "/health")).json()).ok);
  // bootstrap wipes ALL data and returns fresh keys for the fixtures account.
  const keys = await acquireKeys();
  check(`bootstrapped ${MACHINES.length} machine keys`, keys.length === MACHINES.length);

  // Load every week's events + corrections onto the clean slate.
  let seq = 1;
  for (const week of WEEKS) {
    for (const day of week.days) {
      for (const b of day.blocks) {
        // `hb` marks a block whose machine went quiet without ever saying it
        // stopped — shut down abruptly, or suspended and never came back. It
        // emits `active` plus heartbeats up to `e` and NO closing idle, which is
        // what the liveness bound exists to handle. Without this shape every
        // fixture span is explicitly closed and the bound is never exercised.
        const events = b.hb
          ? [
              { ts: tsOf(week.offset, day.wd, b.s), kind: "active" },
              { ts: tsOf(week.offset, b.ed ?? day.wd, b.e), kind: "heartbeat" },
            ]
          : [
              { ts: tsOf(week.offset, day.wd, b.s), kind: "active" },
              // `ed` (end weekday) lets a single work effort run past midnight;
              // the calculation splits it at the day boundary via per-day clamp.
              { ts: tsOf(week.offset, b.ed ?? day.wd, b.e), kind: "idle" },
            ];
        // `hbs`: extra heartbeats as [h, m, wd]. Ones after `e` reproduce a
        // back-dated idle, whose confirmation wait sent heartbeats after it.
        for (const [h, m, wd] of b.hbs ?? []) {
          events.push({ ts: tsOf(week.offset, wd, [h, m]), kind: "heartbeat" });
        }
        await jf(
          "/ingest",
          {
            method: "POST",
            body: JSON.stringify({
              batch_seq: seq++,
              events,
            }),
          },
          keys[b.m],
        );
      }
      for (const c of day.corrections) {
        await jf(
          "/test/correction",
          {
            method: "POST",
            body: JSON.stringify({
              kind: c.kind,
              start: tsOf(week.offset, day.wd, c.s),
              end: tsOf(week.offset, day.wd, c.e),
              ledger: c.ledger,
            }),
          },
          keys[0],
        );
      }
      // "Move to other side": excludes the range from `fromLedger` and
      // includes it in the other ledger, in one atomic call.
      for (const mv of day.moves ?? []) {
        await jf(
          "/test/move",
          {
            method: "POST",
            body: JSON.stringify({
              start: tsOf(week.offset, day.wd, mv.s),
              end: tsOf(week.offset, day.wd, mv.e),
              fromLedger: mv.fromLedger,
            }),
          },
          keys[0],
        );
      }
    }
  }

  // Validate each week against the expected oracle — work ledger always;
  // personal ledger only for days that assert something about it, so most
  // weeks pay no extra request.
  for (const week of WEEKS) {
    console.log(`\n${week.label} (offset ${week.offset}):`);
    const wk = await jf(`/test/week?offset=${week.offset}`, {}, keys[0]);
    const needsPersonal = week.days.some((d) => d.expectPersonal);
    const wkPersonal = needsPersonal
      ? await jf(`/test/week?offset=${week.offset}&ledger=personal`, {}, keys[0])
      : null;
    for (const day of week.days) {
      const d = wk.days[day.wd];
      const worked = Math.round(d.workedMs / MIN);
      const balance = Math.round(d.balanceMs / MIN);
      const ctx = `${day.label} [worked ${worked}m bal ${balance}m rev ${d.reviewableGaps.length}]`;
      check(ctx, worked === day.expect.worked, `worked ${worked} ≠ ${day.expect.worked}`);
      check(ctx, balance === day.expect.balance, `balance ${balance} ≠ ${day.expect.balance}`);
      check(ctx, d.reviewableGaps.length === day.expect.reviewable, `reviewable ${d.reviewableGaps.length} ≠ ${day.expect.reviewable}`);
      if (day.expect.manualAdded) {
        check(ctx, d.spans.some((s) => s.provenance === "manual_added"), "missing manual_added provenance");
      }
      let personalOk = true;
      if (day.expectPersonal) {
        const dp = wkPersonal.days[day.wd];
        const pWorked = Math.round(dp.workedMs / MIN);
        personalOk = pWorked === day.expectPersonal.worked;
        check(`${ctx} (personal)`, personalOk, `personal worked ${pWorked} ≠ ${day.expectPersonal.worked}`);
        // The personal ledger never applies a norm — every day is credit-only.
        check(`${ctx} (personal balance = worked)`, dp.balanceMs === dp.workedMs, "personal balance should equal worked time (no norm)");
      }
      if (worked === day.expect.worked && balance === day.expect.balance && d.reviewableGaps.length === day.expect.reviewable && personalOk) {
        console.log(`  ✓ ${day.label}`);
      }
    }
    const wWorked = Math.round(wk.weeklyWorkedMs / MIN);
    const wBal = Math.round(wk.weeklyBalanceMs / MIN);
    check(`weekly total (${wWorked}m)`, wWorked === week.weeklyWorked, `${wWorked} ≠ ${week.weeklyWorked}`);
    check(`weekly balance (${wBal}m)`, wBal === week.weeklyBalance, `${wBal} ≠ ${week.weeklyBalance}`);
  }

  // getStatus() ledger-scoping: the fixtures account has two work-role
  // machines (Laptop, Desktop) and one personal-role machine (Personal
  // laptop), so both ledgers should report status, and — the whole point of
  // scoping status by ledger — they must not both be reporting on the same
  // machine. Structural rather than timing-based, so it stays valid however
  // the fixture data's exact hours change.
  console.log("\nstatus (ledger-scoped):");
  const status = await jf("/test/status", {}, keys[0]);
  check("work ledger has status (a work-role machine exists)", !!status.work, JSON.stringify(status));
  check("personal ledger has status (a personal-role machine exists)", !!status.personal, JSON.stringify(status));
  if (status.work && status.personal) {
    check(
      "work and personal status report different machines",
      status.work.machineId !== status.personal.machineId,
      JSON.stringify(status),
    );
  }

  console.log(failures === 0 ? "\nALL FIXTURES VALID" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("fixtures error:", e.message);
  process.exit(1);
});
