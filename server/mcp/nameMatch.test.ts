import { describe, expect, it } from "vitest";

import { displayNameFor, matchClientName, type MatchResult, type RosterEntry } from "./nameMatch";

const roster: RosterEntry[] = [
  { rosterName: "Naomi Lions (26 Wk)", days: ["monday"] },
  { rosterName: "Anastasia Jossef (26 Wk) (14 Dec)", days: ["monday"] },
  { rosterName: "Ami Rensen (26 Wk) 25 Jan", days: ["tuesday"] },
  { rosterName: "Kristen Piredda (16 Mar)", days: ["wednesday"] },
  { rosterName: "Sally Obermeder (26 Wk UPFRONT - 11 JAN)", days: ["thursday"] },
  { rosterName: "Isabella Montesano (26 Wk) paused 4/1", days: ["friday"] },
  { rosterName: "Mia Gannoulis (26 Wk) DONT SHARE PHOTOS", days: ["monday", "thursday"] },
  { rosterName: "Sarah Jones (26 Wk)", days: ["tuesday"] },
  { rosterName: "Sarah Smith", days: ["friday"] },
  { rosterName: "Tom Baker", days: ["wednesday"] },
];

/** Roster names offered back when nothing was matched. */
function candidateNames(result: MatchResult): string[] {
  return result.kind === "match" ? [] : result.candidates.map(c => c.rosterName);
}

describe("matchClientName", () => {
  it("matches the exact roster name", () => {
    const result = matchClientName("Naomi Lions (26 Wk)", roster);
    expect(result).toMatchObject({ kind: "match", rosterName: "Naomi Lions (26 Wk)", days: ["monday"] });
  });

  it("matches a plain name exactly", () => {
    const result = matchClientName("Tom Baker", roster);
    expect(result).toMatchObject({ kind: "match", rosterName: "Tom Baker", displayName: "Tom Baker" });
  });

  it("matches ignoring case and extra spaces", () => {
    expect(matchClientName("  naomi   LIONS ", roster)).toMatchObject({ kind: "match", rosterName: "Naomi Lions (26 Wk)" });
    expect(matchClientName("tom baker", roster)).toMatchObject({ kind: "match", rosterName: "Tom Baker" });
  });

  it("matches a clean name to a roster name carrying markers", () => {
    const cases: [string, string][] = [
      ["Naomi Lions", "Naomi Lions (26 Wk)"],
      ["Anastasia Jossef", "Anastasia Jossef (26 Wk) (14 Dec)"],
      ["Ami Rensen", "Ami Rensen (26 Wk) 25 Jan"],
      ["Kristen Piredda", "Kristen Piredda (16 Mar)"],
      ["Sally Obermeder", "Sally Obermeder (26 Wk UPFRONT - 11 JAN)"],
      ["Isabella Montesano", "Isabella Montesano (26 Wk) paused 4/1"],
      ["Mia Gannoulis", "Mia Gannoulis (26 Wk) DONT SHARE PHOTOS"],
    ];
    for (const [query, rosterName] of cases) {
      expect(matchClientName(query, roster), query).toMatchObject({ kind: "match", rosterName });
    }
  });

  it("returns the cleaned name for display", () => {
    expect(displayNameFor("Sally Obermeder (26 Wk UPFRONT - 11 JAN)")).toBe("Sally Obermeder");
    expect(matchClientName("mia gannoulis", roster)).toMatchObject({ displayName: "Mia Gannoulis" });
  });

  it("is ambiguous when two clients share a first name, and offers both", () => {
    const result = matchClientName("Sarah", roster);
    expect(result.kind).toBe("ambiguous");
    expect(candidateNames(result)).toEqual(["Sarah Jones (26 Wk)", "Sarah Smith"]);
  });

  it("is ambiguous when two roster entries clean to the same full name", () => {
    const twins: RosterEntry[] = [
      { rosterName: "Kristen Piredda (16 Mar)", days: ["monday"] },
      { rosterName: "Kristen Piredda (26 Wk)", days: ["thursday"] },
    ];
    const result = matchClientName("Kristen Piredda", twins);
    expect(result.kind).toBe("ambiguous");
    expect(candidateNames(result)).toHaveLength(2);
    // The exact roster name still picks one of them.
    expect(matchClientName("Kristen Piredda (26 Wk)", twins)).toMatchObject({ kind: "match", days: ["thursday"] });
  });

  it("never matches on a first name alone, even when only one client has it", () => {
    const result = matchClientName("Naomi", roster);
    expect(result.kind).toBe("not_found");
    expect(candidateNames(result)).toEqual(["Naomi Lions (26 Wk)"]);
  });

  it("returns not_found with no candidates when nothing is close", () => {
    expect(matchClientName("Zed Nobody", roster)).toEqual({ kind: "not_found", candidates: [] });
    expect(matchClientName("   ", roster)).toEqual({ kind: "not_found", candidates: [] });
    expect(matchClientName("Tom Baker", [])).toEqual({ kind: "not_found", candidates: [] });
  });

  it("suggests clients sharing a word when the full name is wrong", () => {
    const result = matchClientName("Naomi Lyons", roster);
    expect(result.kind).toBe("not_found");
    expect(candidateNames(result)).toEqual(["Naomi Lions (26 Wk)"]);
  });
});
