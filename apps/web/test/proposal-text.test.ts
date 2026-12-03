import { describe, expect, it } from "vitest";
import {
  MAX_CHANGES,
  MAX_TEXT,
  formatChange,
  parseProposal,
  parseProposalState,
  proposalHref,
  proposalPath,
} from "../src/lib/proposal-text";

describe("parseProposal", () => {
  it("reads every kind of change in order and skips comments and blank lines", () => {
    const text = [
      "# offboarding",
      "remove membership p-contractor g-contractors",
      "",
      "ADD Grant g-platform repo-infra write",
      "remove grant g-contractors repo-web write",
      "add membership p-casey g-engineering",
      "remove policy pol-legacy",
      "add deny pol-freeze g-contractors repo-infra write",
      "  add allow pol-oncall g-oncall repo-infra admin if business_hours  ",
    ].join("\n");
    const parsed = parseProposal(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.lines).toEqual([2, 4, 5, 6, 7, 8, 9]);
    expect(parsed.changes).toEqual([
      { op: "remove_membership", member: "p-contractor", group: "g-contractors" },
      { op: "add_grant", subject: "g-platform", resource: "repo-infra", permission: "write" },
      { op: "remove_grant", subject: "g-contractors", resource: "repo-web", permission: "write" },
      { op: "add_membership", member: "p-casey", group: "g-engineering" },
      { op: "remove_policy", id: "pol-legacy" },
      { op: "add_policy", policy: { id: "pol-freeze", effect: "deny", subject: "g-contractors", resource: "repo-infra", permission: "write" } },
      {
        op: "add_policy",
        policy: {
          id: "pol-oncall",
          effect: "allow",
          subject: "g-oncall",
          resource: "repo-infra",
          permission: "admin",
          condition: { type: "business_hours" },
        },
      },
    ]);
  });

  it("keeps id case and accepts Windows line endings", () => {
    const parsed = parseProposal("remove membership P-Casey G-Eng\r\nremove policy Pol-1\r\n");
    expect(parsed.changes).toEqual([
      { op: "remove_membership", member: "P-Casey", group: "G-Eng" },
      { op: "remove_policy", id: "Pol-1" },
    ]);
  });

  it("reports each bad line with its number instead of skipping it", () => {
    const parsed = parseProposal(
      [
        "drop membership a b",
        "add membership a",
        "add grant a b owner",
        "add policy pol-1",
        "remove deny pol-1",
        "add deny pol-1 a b write when x",
        "add group a",
        "remove membership p-ok g-ok",
      ].join("\n"),
    );
    expect(parsed.errors.map((e) => e.line)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(parsed.errors[0]?.message).toContain('"add" or "remove"');
    expect(parsed.errors[2]?.message).toContain('"owner"');
    expect(parsed.changes).toHaveLength(1);
  });

  it("refuses ids the API would reject and more changes than the API accepts", () => {
    expect(parseProposal(`remove policy ${"x".repeat(201)}`).errors).toHaveLength(1);
    const many = Array.from({ length: MAX_CHANGES + 1 }, (_, i) => `remove policy pol-${i}`).join("\n");
    const parsed = parseProposal(many);
    expect(parsed.errors).toEqual([{ line: MAX_CHANGES + 1, message: expect.stringContaining(`${MAX_CHANGES}`) }]);
  });

  it("formats changes as lines that parse back to the same change", () => {
    const text = [
      "remove membership p-contractor g-contractors",
      "add grant g-platform repo-infra write",
      "remove policy pol-legacy",
      "add deny pol-freeze g-contractors repo-infra write",
      "add allow pol-oncall g-oncall repo-infra admin if business_hours",
    ].join("\n");
    const { changes } = parseProposal(text);
    expect(changes.map(formatChange).join("\n")).toBe(text);
    expect(parseProposal(changes.map(formatChange).join("\n")).changes).toEqual(changes);
  });
});

describe("proposal URL state", () => {
  const base = proposalPath("w 1", "s/1");

  it("encodes the snapshot path", () => {
    expect(base).toBe("/workspaces/w%201/snapshots/s%2F1/proposals");
  });

  it("round-trips the text and the change filter", () => {
    const state = { text: "remove membership a b\nadd grant c d read", change: "LOST" as const };
    const href = proposalHref(base, state);
    const params = Object.fromEntries(new URL(href, "http://x").searchParams);
    expect(parseProposalState(params)).toEqual(state);
    expect(proposalHref(base, {})).toBe(base);
  });

  it("drops blank or oversized text and unknown filters", () => {
    expect(parseProposalState({ changes: "   ", change: "MAYBE" })).toEqual({});
    expect(parseProposalState({ changes: "x".repeat(MAX_TEXT + 1) })).toEqual({});
    expect(parseProposalState({ changes: ["remove policy a", "remove policy b"], change: ["GAINED"] })).toEqual({
      text: "remove policy a",
      change: "GAINED",
    });
  });
});
