import { describe, expect, it } from "vitest";

import {
  canUndoInApp,
  classifyCompletion,
  countCompletionSources,
  decideLiveChange,
  normaliseVia,
} from "./completionSource";

describe("classifyCompletion", () => {
  it("reads the connector's mark as automatic", () => {
    expect(classifyCompletion("claude")).toBe("auto");
  });

  it("reads a live call mark as live", () => {
    expect(classifyCompletion("live")).toBe("live");
  });

  it("counts everything else as manual, never automatic", () => {
    for (const value of [null, undefined, "", "CLAUDE", "auto", "Live", "anything"]) {
      expect(classifyCompletion(value), String(value)).toBe("manual");
    }
  });
});

describe("normaliseVia", () => {
  it("passes through known values and drops the rest", () => {
    expect(normaliseVia("claude")).toBe("claude");
    expect(normaliseVia("live")).toBe("live");
    expect(normaliseVia("nonsense")).toBeNull();
    expect(normaliseVia(null)).toBeNull();
    expect(normaliseVia(7)).toBeNull();
  });
});

describe("countCompletionSources", () => {
  it("counts completed check-ins by how they were marked", () => {
    const counts = countCompletionSources([
      { completed: true, completedVia: "claude" },
      { completed: true, completedVia: "claude" },
      { completed: true, completedVia: "live" },
      { completed: true, completedVia: null },
      { completed: true, completedVia: undefined },
      { completed: true, completedVia: "mystery" },
    ]);
    expect(counts).toEqual({ auto: 2, live: 1, manual: 3 });
  });

  it("ignores check-ins that are not completed, whatever their label", () => {
    const counts = countCompletionSources([
      { completed: false, completedVia: "claude" },
      { completed: false, completedVia: "live" },
      { completed: false, completedVia: null },
    ]);
    expect(counts).toEqual({ auto: 0, live: 0, manual: 0 });
  });

  it("always adds up to the number of completed check-ins", () => {
    const rows = [
      { completed: true, completedVia: "claude" },
      { completed: true, completedVia: "live" },
      { completed: true, completedVia: null },
      { completed: false, completedVia: null },
    ];
    const counts = countCompletionSources(rows);
    expect(counts.auto + counts.live + counts.manual).toBe(rows.filter(r => r.completed).length);
  });
});

describe("decideLiveChange", () => {
  it("lets a manual mark become a live call", () => {
    expect(decideLiveChange({ completed: true, completedVia: null }, true)).toEqual({ allowed: true, completedVia: "live" });
  });

  it("lets a live call go back to manual", () => {
    expect(decideLiveChange({ completed: true, completedVia: "live" }, false)).toEqual({ allowed: true, completedVia: null });
  });

  it("never relabels an automatic mark, in either direction", () => {
    expect(decideLiveChange({ completed: true, completedVia: "claude" }, true)).toEqual({ allowed: false, reason: "automatic" });
    expect(decideLiveChange({ completed: true, completedVia: "claude" }, false)).toEqual({ allowed: false, reason: "automatic" });
  });

  it("can never produce an automatic mark", () => {
    for (const via of [null, "live", "claude", "other"]) {
      for (const live of [true, false]) {
        const result = decideLiveChange({ completed: true, completedVia: via }, live);
        if (result.allowed) expect(result.completedVia).not.toBe("claude");
      }
    }
  });

  it("refuses a check-in that is not completed", () => {
    expect(decideLiveChange({ completed: false, completedVia: null }, true)).toEqual({ allowed: false, reason: "not_completed" });
  });
});

describe("canUndoInApp", () => {
  it("lets anyone undo a manual or live mark", () => {
    expect(canUndoInApp(null, false)).toBe(true);
    expect(canUndoInApp("live", false)).toBe(true);
  });

  it("locks an automatic mark for coaches but not for an admin", () => {
    expect(canUndoInApp("claude", false)).toBe(false);
    expect(canUndoInApp("claude", true)).toBe(true);
  });
});
