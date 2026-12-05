import { describe, expect, it } from "vitest";
import { out } from "../src/io/fake.js";
import { err, ok } from "../src/result.js";
import { badSignals, readThrottle, sampleMachine, throttleFile, throttleStep, tickThrottle, THROTTLE, type MachineSample } from "../src/throttle.js";
import { P, world } from "./helpers.js";

const MIN = 60_000;
const calm: MachineSample = { load5: 1.2, ncpu: 8, cpuBusy: null, cpuSpeed: null, tempC: null, memFreePct: 60 };

describe("throttle signals (#179)", () => {
  it("load per core, heat and free memory over their thresholds", () => {
    expect(badSignals(calm)).toEqual([]);
    expect(badSignals({ ...calm, load5: 16 })).toEqual(["load=16/8cpu"]);
    expect(badSignals({ ...calm, cpuSpeed: 70, memFreePct: 9 })).toEqual(["heat=cpu-limit-70%", "mem=9%free"]);
    expect(badSignals({ ...calm, tempC: 90 })).toEqual(["heat=90C"]);
    expect(badSignals({ ...calm, load5: null, cpuBusy: 97 })).toEqual(["cpu=97%"]);
  });
});

describe("throttle hysteresis", () => {
  it("on at the first bad sample; off only after 15 min of healthy samples in a row", () => {
    let s = throttleStep(null, ok(["load=16/8cpu"]), 0);
    expect(s).toMatchObject({ reason: "load=16/8cpu", since: 0 });
    s = throttleStep(s, ok([]), 1 * MIN);
    s = throttleStep(s, ok([]), 10 * MIN);
    expect(s.reason).toBe("load=16/8cpu");
    // a bad sample restarts the healthy run
    s = throttleStep(s, ok(["mem=5%free"]), 11 * MIN);
    s = throttleStep(s, ok([]), 12 * MIN);
    s = throttleStep(s, ok([]), 12 * MIN + THROTTLE.clearMs - 1);
    expect(s.reason).toBe("mem=5%free");
    s = throttleStep(s, ok([]), 12 * MIN + THROTTLE.clearMs);
    expect(s).toMatchObject({ reason: null, since: null, healthySince: null });
  });

  it("a change of reason keeps the episode's start (the old file mtime moved on every change)", () => {
    let s = throttleStep(null, ok(["load=16/8cpu"]), 0);
    s = throttleStep(s, ok(["mem=5%free"]), 20 * MIN);
    expect(s).toMatchObject({ reason: "mem=5%free", since: 0 });
  });

  it("a failed sample keeps the last known state and records why", () => {
    const on = throttleStep(null, ok(["load=16/8cpu"]), 0);
    expect(throttleStep(on, err("sysctl exited 1"), MIN)).toMatchObject({ reason: "load=16/8cpu", error: "sysctl exited 1", sampledAt: MIN });
  });
});

describe("readThrottle: what pace sees", () => {
  it("fine, throttled, and unknown when never sampled, stale or failing", async () => {
    const io = world();
    expect(readThrottle(io, P)).toMatchObject({ ok: false, error: expect.stringContaining("never sampled") });
    await tickThrottle(io, P);
    expect(readThrottle(io, P)).toEqual(ok(null));
    io.setNow(io.now() + THROTTLE.staleMs);
    expect(readThrottle(io, P)).toMatchObject({ ok: false, error: expect.stringContaining("last sampled 5 min ago") });
    io.on("sysctl -n vm.loadavg", out("", 1, "sysctl: unknown oid"));
    await tickThrottle(io, P);
    expect(readThrottle(io, P)).toMatchObject({ ok: false, error: expect.stringContaining("sysctl exited 1") });
  });

  it("a throttle that was on stays on while sampling fails", async () => {
    const io = world();
    io.on("sysctl -n vm.loadavg", out("{ 30.0 30.0 30.0 }\n8\n60\n"));
    await tickThrottle(io, P);
    io.on("sysctl -n vm.loadavg", out("", 1));
    await tickThrottle(io, P);
    const r = readThrottle(io, P);
    expect(r.ok && r.value).toMatch(/^load=30\/8cpu \(last known; sampling now fails/);
  });

  it("a corrupt state file is unknown", () => {
    const io = world({ [throttleFile(P)]: "[]" });
    expect(readThrottle(io, P).ok).toBe(false);
  });

  it("a state file that parses but is malformed starts over at the next tick (#352 review)", async () => {
    const io = world({ [throttleFile(P)]: JSON.stringify({ reason: 7, since: "x", healthySince: null, sampledAt: 1, error: null }) });
    await tickThrottle(io, P);
    expect(JSON.parse(io.files.get(throttleFile(P))!)).toEqual({ reason: null, since: null, healthySince: null, sampledAt: io.now(), error: null });
    expect(readThrottle(io, P)).toEqual(ok(null));
  });
});

describe("sampling the machine", () => {
  it("macOS: sysctl and pmset; Apple silicon has no CPU_Speed_Limit", async () => {
    const io = world();
    expect(await sampleMachine(io)).toEqual(ok({ load5: 1.2, ncpu: 8, cpuBusy: null, cpuSpeed: null, tempC: null, memFreePct: 60 }));
    io.on("pmset -g therm", out("CPU_Scheduler_Limit \t= 100\nCPU_Available_CPUs \t= 8\nCPU_Speed_Limit \t= 64\n"));
    const s = await sampleMachine(io);
    expect(s.ok && s.value.cpuSpeed).toBe(64);
  });

  it("macOS: a reading that is not there is an error, never healthy", async () => {
    const io = world();
    io.on("sysctl -n vm.loadavg", out("{ 1.0 1.0 1.0 }\n8\n"));
    expect((await sampleMachine(io)).ok).toBe(false);
    io.on("sysctl -n vm.loadavg", out("{ 1.0 1.0 1.0 }\n8\n60\n")).on("pmset -g therm", { ok: false, error: "ENOENT" });
    expect(await sampleMachine(io)).toEqual(err("ENOENT"));
  });

  it("Linux: /proc and the hottest thermal zone", async () => {
    const io = world({
      "/proc/loadavg": "0.50 4.40 1.00 1/200 99\n",
      "/proc/cpuinfo": "processor\t: 0\nmodel name\t: x\n\nprocessor\t: 1\nmodel name\t: x\n",
      "/proc/meminfo": "MemTotal:       16000000 kB\nMemFree:  1000 kB\nMemAvailable:    1200000 kB\n",
      "/sys/class/thermal/thermal_zone0/temp": "45000\n",
      "/sys/class/thermal/thermal_zone1/temp": "91500\n",
      "/sys/class/thermal/cooling_device0/type": "Processor\n",
    });
    io.platform = "linux";
    const s = await sampleMachine(io);
    expect(s).toEqual(ok({ load5: 4.4, ncpu: 2, cpuBusy: null, cpuSpeed: null, tempC: 91, memFreePct: 7 }));
    expect(s.ok && badSignals(s.value)).toEqual(["load=4.4/2cpu", "heat=91C", "mem=7%free"]);
  });

  it("Linux: no thermal zones (a VM) is no heat reading, but missing /proc is an error", async () => {
    const io = world({ "/proc/loadavg": "0.1 0.2 0.3 1/1 1\n", "/proc/cpuinfo": "processor : 0\n", "/proc/meminfo": "MemTotal: 100 kB\nMemAvailable: 50 kB\n" });
    io.platform = "linux";
    expect(await sampleMachine(io)).toEqual(ok({ load5: 0.2, ncpu: 1, cpuBusy: null, cpuSpeed: null, tempC: null, memFreePct: 50 }));
    io.files.delete("/proc/meminfo");
    expect((await sampleMachine(io)).ok).toBe(false);
  });

  it("Windows: one PowerShell call for memory and CPU busy", async () => {
    const io = world();
    io.platform = "win32";
    io.on("powershell", out('{"free":800000,"total":16000000,"busy":97.4,"ncpu":12}'));
    expect(await sampleMachine(io)).toEqual(ok({ load5: null, ncpu: 12, cpuBusy: 97, cpuSpeed: null, tempC: null, memFreePct: 5 }));
    io.on("powershell", out('{"free":800000,"total":16000000,"busy":null,"ncpu":12}'));
    expect((await sampleMachine(io)).ok).toBe(false);
  });
});
