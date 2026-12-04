import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// the hub's own display code: the core's pace must give it states and why tokens it shows as such (#333)
import { paceChip, paceWhy } from "../../hub/src/shared/pace.js";
import type { Usage as HubUsage } from "../../hub/src/shared/types.js";
import { loadHive } from "../src/config/load.js";
import {
  limitProblems,
  modeLabel,
  pace,
  paceLimits,
  promptUsage,
  rateText,
  readyCount,
  reserveNeeded,
  shouldStart,
  takesHandback,
  type Pace,
  type PaceInput,
  type Peer,
  type UsageRead,
} from "../src/pace.js";
import { err, ok } from "../src/result.js";
import type { TrackerSnapshot } from "../src/tracker.js";
import { HIVE, P, hiveFiles, world } from "./helpers.js";

interface VSnap {
  ageMin: number;
  u5: number | null;
  r5InMin: number | null;
  u7: number | null;
  r7InH: number | null;
}
interface Vector {
  name: string;
  snapshot: VSnap | null | "unreadable";
  limits?: Record<string, number>;
  maxWorkers?: number;
  paused?: boolean;
  ready: number | null;
  throttle?: string | null | { error: string };
  needed?: boolean | null;
  expect: { state: string; why: string | null; maxWorkers: number; floor: number; stop: string | null; target?: number | null; takeNew?: boolean; stopUntilInMin?: number; hubChip: string };
}
const file = JSON.parse(readFileSync(new URL("./pace-vectors.json", import.meta.url), "utf8")) as { now: string; vectors: Vector[] };
const NOW = Date.parse(file.now);
const MIN = 60_000;

function usageOf(s: VSnap | null | "unreadable", now = NOW): UsageRead {
  if (s === null) return { ok: false, why: "missing", error: "no usage snapshot yet" };
  if (s === "unreadable") return { ok: false, why: "unreadable", error: "not valid JSON" };
  return {
    ok: true,
    error: null,
    snapshot: {
      at: now - s.ageMin * MIN,
      fiveHour: { usedPct: s.u5, resetsAt: s.r5InMin === null ? null : now + s.r5InMin * MIN },
      weekly: { usedPct: s.u7, resetsAt: s.r7InH === null ? null : now + s.r7InH * 60 * MIN },
    },
  };
}

function inputOf(v: Vector): PaceInput {
  const t = v.throttle;
  return {
    now: NOW,
    usage: usageOf(v.snapshot),
    limits: paceLimits({ succession: null, paused: v.paused ?? false, maxWorkers: v.maxWorkers ?? null, limits: v.limits ?? {} }),
    ready: v.ready,
    throttle: t === undefined || t === null ? ok(null) : typeof t === "string" ? ok(t) : err(t.error),
    needed: v.needed,
  };
}

/** the hub's view of an account whose machine reported this pace with the snapshot's time */
function hubUsage(v: Vector, p: Pace): HubUsage {
  const s = v.snapshot;
  const at = s && s !== "unreadable" ? Math.floor((NOW - s.ageMin * MIN) / 1000) : null;
  return { fiveHour: null, fiveHourReset: null, weekly: null, weeklyReset: null, agents: null, at, mode: null, pace: p.state, paceWhy: p.why, lastWindow: null, ticketMaker: null } as HubUsage;
}

describe("pace vectors (shared with the hub's pace.ts)", () => {
  for (const v of file.vectors)
    it(v.name, () => {
      const p = pace(inputOf(v));
      const e = v.expect;
      expect({ state: p.state, why: p.why, maxWorkers: p.maxWorkers, floor: p.floor, stop: p.stop }).toEqual({ state: e.state, why: e.why, maxWorkers: e.maxWorkers, floor: e.floor, stop: e.stop });
      if (e.target !== undefined) expect(p.target).toBe(e.target);
      if (e.takeNew !== undefined) expect(p.takeNew).toBe(e.takeNew);
      if (e.stopUntilInMin !== undefined) expect(p.stopUntil).toBe(NOW + e.stopUntilInMin * MIN);
      // the hub shows it as the vector says, and spells out every why token the core sends
      expect(paceChip(hubUsage(v, p), null, Math.floor(NOW / 1000))?.label).toBe(e.hubChip);
      if (p.why) expect(paceWhy(p.why)).not.toBe("usage data unavailable");
    });

  it("cover every state and every why token the hub knows", () => {
    const ps = file.vectors.map((v) => pace(inputOf(v)));
    expect(new Set(ps.map((p) => p.state))).toEqual(new Set(["AHEAD", "ON_PACE", "BEHIND", "BURN", "UNKNOWN"]));
    expect(new Set(ps.map((p) => p.why?.replace(/\d+/, "N")).filter(Boolean))).toEqual(new Set(["missing", "unreadable", "no-data", "stale-Nm", "stale-Nh"]));
  });
});

const fresh = (u5: number, u7: number): UsageRead => usageOf({ ageMin: 2, u5, r5InMin: 150, u7, r7InH: 96 });
const base = (over: Partial<PaceInput> = {}): PaceInput => ({ now: NOW, usage: fresh(30, 30), limits: paceLimits(undefined), ready: 2, throttle: ok(null), ...over });

describe("pace", () => {
  it("a member without accounts/<login>.json gets the defaults", () => {
    expect(paceLimits(undefined)).toEqual({ fiveHourStop: 90, weeklyStop: 100, resetSpendHours: 24, paceMargin: 10, reserve: false, maxWorkers: 3, paused: false });
  });

  it("explains every number behind the state, and the last failed refresh", () => {
    const u = fresh(30, 30);
    if (u.ok) u.error = "usage endpoint answered HTTP 429";
    expect(pace(base({ usage: u })).explain).toMatch(/^BEHIND used5=30% target=50% margin=10 used7=30% .*max=3\/3 floor=1 ready=2 .*HTTP 429/);
    expect(pace(base({ usage: usageOf(null) })).explain).toMatch(/^UNKNOWN\(missing\) used5=\?/);
  });

  it("need (hive-pace.sh): BEHIND and BURN start up to the max, other states only to the floor", () => {
    const behind = pace(base());
    expect([0, 1, 2, 3].map((n) => shouldStart(behind, n))).toEqual([true, true, true, false]);
    const onPace = pace(base({ usage: fresh(50, 30) }));
    expect([0, 1].map((n) => shouldStart(onPace, n))).toEqual([true, false]);
    const idle = pace(base({ ready: 0 }));
    expect(shouldStart(idle, 0)).toBe(false);
    const stopped = pace(base({ usage: fresh(95, 30) }));
    expect(shouldStart(stopped, 0)).toBe(false);
  });

  it("the AT state line (hive-at-mode.sh, #58): MT when paused, else AT·<pace>", () => {
    expect(modeLabel(pace(base()))).toBe("AT·behind");
    expect(modeLabel(pace(base({ usage: usageOf(null) })))).toBe("AT·unknown");
    expect(modeLabel(pace(base({ limits: { ...paceLimits(undefined), paused: true } })))).toBe("MT");
  });

  it("the session prompt's usage words: headroom in steps of 10 so the prompt rarely changes, and the stop", () => {
    expect(promptUsage(pace(base({ usage: fresh(30, 37) })), fresh(30, 37))).toBe("weekly headroom ~60%, no stop");
    expect(promptUsage(pace(base({ usage: fresh(30, 34) })), fresh(30, 34))).toBe("weekly headroom ~60%, no stop");
    expect(promptUsage(pace(base({ usage: fresh(95, 30) })), fresh(95, 30))).toBe("weekly headroom ~70%, at its 5-hour stop");
    const full = usageOf({ ageMin: 2, u5: 10, r5InMin: 150, u7: 100, r7InH: 50 });
    expect(promptUsage(pace(base({ usage: full })), full)).toBe("weekly headroom ~0%, at its weekly stop");
    expect(promptUsage(pace(base({ usage: usageOf(null) })), usageOf(null))).toBe("usage unknown (missing), no stop");
  });
});

describe("limits come from the config repo, validated (H03), never from local files", () => {
  it("an unknown key or an out-of-range value is a problem, not a default", () => {
    expect(limitProblems({ fiveHourStop: 80, weeklyStop: 95, resetSpendHours: 12, paceMargin: 15, reserve: 1 }, 2)).toEqual([]);
    expect(limitProblems({ weekly: 80 }, null)[0]).toMatch(/limits\.weekly is not a known limit/);
    expect(limitProblems({ paceMargin: 30 }, null)[0]).toMatch(/paceMargin must be a whole number from 5 to 20/);
    expect(limitProblems({ reserve: 0.5 }, null)).toHaveLength(1);
    expect(limitProblems({}, 0)[0]).toMatch(/maxWorkers must be a whole number from 1 to 6/);
    expect(limitProblems({}, 7)).toHaveLength(1);
  });

  it("a config repo with a bad limit in accounts/<login>.json does not load (H03 FAILs)", () => {
    const acct = (j: object) => world(hiveFiles({ [`${P.config(HIVE)}/accounts/alice.json`]: JSON.stringify(j) }));
    const r = loadHive(acct({ limits: { fiveHourStp: 80 } }), P, HIVE);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("accounts/alice.json: limits.fiveHourStp is not a known limit");
    const good = loadHive(acct({ limits: { fiveHourStop: 80 }, maxWorkers: 2 }), P, HIVE);
    expect(good.ok && good.value.accounts.alice).toMatchObject({ limits: { fiveHourStop: 80 }, maxWorkers: 2 });
  });
});

describe("ready count (#216: from the tracker snapshot, never a 0 on no data)", () => {
  const proj = (repo: string, paused = false) => ({ repo, paused, ticketMaker: "auto" as const, mergeMethod: "merge" as const, rules: {} });
  const snap = (issues: { labels: string[]; assignees: string[] }[]) =>
    ok({ repo: "x", defaultBranch: "main", mainState: null, mainSha: "", prs: [], issues: issues.map((i, n) => ({ number: n, title: "", createdAt: "", updatedAt: "", ...i })) });
  const t: TrackerSnapshot = {
    hive: "acme/hive",
    fetchedAt: NOW,
    projects: {
      "acme/a": snap([{ labels: ["ready-for-agent"], assignees: [] }, { labels: ["ready-for-agent"], assignees: ["Alice"] }, { labels: ["ready-for-agent"], assignees: ["bob"] }, { labels: ["bug"], assignees: [] }]),
      "acme/b": snap([{ labels: ["ready-for-agent"], assignees: [] }]),
      "acme/broken": err("rate limit"),
    },
  };
  it("counts ready-for-agent issues assigned to the account or to nobody, in unpaused projects", () => {
    expect(readyCount(t, [proj("acme/a"), proj("acme/b")], "alice")).toBe(3);
    expect(readyCount(t, [proj("acme/a"), proj("acme/b", true)], "alice")).toBe(2);
  });
  it("is unknown when any project could not be read, is missing, or there is no snapshot", () => {
    expect(readyCount(t, [proj("acme/a"), proj("acme/broken")], "alice")).toBeNull();
    expect(readyCount(t, [proj("acme/a"), proj("acme/new")], "alice")).toBeNull();
    expect(readyCount(null, [proj("acme/a")], "alice")).toBeNull();
  });
});

describe("reserve policy (hive-reserve.sh, hive.md rule 5)", () => {
  const peer = (login: string, u: UsageRead, limits: Partial<ReturnType<typeof paceLimits>> = {}): Peer => ({ login, usage: u, limits: { ...paceLimits(undefined), ...limits } });
  const reserve = peer("res", fresh(0, 0), { reserve: true });

  it("not needed while every regular account can work", () => {
    expect(reserveNeeded([reserve, peer("a", fresh(50, 40)), peer("b", fresh(20, 10))], NOW)).toBe(false);
  });
  it("needed when a regular account is at its weekly stop, out of 5-hour with over an hour to go, or not reporting", () => {
    expect(reserveNeeded([peer("a", fresh(50, 40)), peer("b", fresh(20, 85), { weeklyStop: 80 })], NOW)).toBe(true);
    expect(reserveNeeded([peer("a", fresh(50, 40)), peer("b", usageOf({ ageMin: 2, u5: 100, r5InMin: 120, u7: 30, r7InH: 96 }))], NOW)).toBe(true);
    expect(reserveNeeded([peer("a", fresh(50, 40)), peer("b", usageOf({ ageMin: 90, u5: 10, r5InMin: 120, u7: 30, r7InH: 96 }))], NOW)).toBe(true);
  });
  it("a 5-hour window that resets within the hour still counts as able", () => {
    expect(reserveNeeded([peer("a", usageOf({ ageMin: 2, u5: 100, r5InMin: 45, u7: 30, r7InH: 96 }))], NOW)).toBe(false);
  });
  it("an unknown weekly use counts as able", () => {
    expect(reserveNeeded([peer("a", usageOf({ ageMin: 2, u5: 10, r5InMin: 120, u7: null, r7InH: null }))], NOW)).toBe(false);
  });
  it("no fresh usage from any regular account: no decision, rather than reading them all as unable", () => {
    expect(reserveNeeded([reserve, peer("a", usageOf(null)), peer("b", usageOf({ ageMin: 120, u5: 1, r5InMin: 1, u7: 1, r7InH: 1 }))], NOW)).toBeNull();
    expect(reserveNeeded([reserve], NOW)).toBeNull();
  });
  it("#226: a hand-back never goes to an account at its weekly stop, or with an unknown weekly use under a weekly stop", () => {
    expect(takesHandback(peer("a", fresh(10, 50)), NOW)).toBe(true);
    expect(takesHandback(peer("a", fresh(10, 85), { weeklyStop: 80 }), NOW)).toBe(false);
    const noWeek = usageOf({ ageMin: 2, u5: 10, r5InMin: 120, u7: null, r7InH: null });
    expect(takesHandback(peer("a", noWeek), NOW)).toBe(true);
    expect(takesHandback(peer("a", noWeek, { weeklyStop: 90 }), NOW)).toBe(false);
  });
});

describe("rate lines for PR bodies (hive-rate.sh)", () => {
  it("the 5-hour use so far and what it means for the week", () => {
    expect(rateText(usageOf({ ageMin: 1, u5: 20, r5InMin: 240, u7: 33, r7InH: 96 }), NOW)).toEqual({
      rate: "20% of the 5-hour window used in 1.00 h, so a pace of ~100% per 5 h (this covers all agents; exact token counts aren't exposed)",
      week: "~33 full 5-hour windows/week at this pace (weekly window 33% used)",
    });
  });
  it("says why when it cannot tell, instead of a silent fallback", () => {
    expect(rateText(usageOf(null), NOW).rate).toBe("usage snapshot unavailable (no snapshot yet)");
    expect(rateText(usageOf("unreadable"), NOW).rate).toMatch(/unavailable \(unreadable: /);
    expect(rateText(usageOf({ ageMin: 1, u5: 0, r5InMin: null, u7: 3, r7InH: 9 }), NOW).rate).toBe("usage snapshot unavailable (no 5-hour window yet)");
    // a window that is over (out of range) is not the current one
    expect(rateText(usageOf({ ageMin: 1, u5: 50, r5InMin: -5, u7: 3, r7InH: 9 }), NOW).week).toBe("unavailable");
  });
});
