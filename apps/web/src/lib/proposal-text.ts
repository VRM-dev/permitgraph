import { IMPACT_CHANGES, PERMISSIONS, type ChangeOperation, type ImpactChange, type Permission } from "./types";

/**
 * Change proposals are typed as plain text, one change per line, so a
 * proposal fits in a GET form and a preview can be linked:
 *
 *   remove membership <member> <group>
 *   add membership <member> <group>
 *   remove grant <subject> <resource> <permission>
 *   add grant <subject> <resource> <permission>
 *   remove policy <id>
 *   add allow|deny <id> <subject> <resource> <permission> [if <condition type>]
 *
 * Blank lines and lines starting with `#` are ignored.
 */

/** The API accepts at most 50 changes per proposal. */
export const MAX_CHANGES = 50;
/** Longest proposal text read from the URL. */
export const MAX_TEXT = 6000;
const MAX_ID = 200;

export interface LineError {
  /** One-based line number in the text. */
  line: number;
  message: string;
}

export interface ParsedProposal {
  changes: ChangeOperation[];
  /** Line number of each change, so API errors can point at the line. */
  lines: number[];
  errors: LineError[];
}

export const SYNTAX_HELP = [
  "remove membership <member> <group>",
  "add membership <member> <group>",
  "remove grant <subject> <resource> <permission>",
  "add grant <subject> <resource> <permission>",
  "remove policy <id>",
  "add allow|deny <id> <subject> <resource> <permission> [if <condition>]",
] as const;

function isPermission(value: string | undefined): value is Permission {
  return value !== undefined && (PERMISSIONS as readonly string[]).includes(value);
}

function parseLine(words: string[]): ChangeOperation | string {
  const [verb, noun, ...rest] = words.map((w, i) => (i < 2 ? w.toLowerCase() : w));
  if (verb !== "add" && verb !== "remove") return `Start with "add" or "remove", not "${words[0]}"`;
  const tooLong = rest.find((w) => w.length > MAX_ID);
  if (tooLong) return `Ids are at most ${MAX_ID} characters`;

  switch (noun) {
    case "membership": {
      if (rest.length !== 2) return `Expected "${verb} membership <member> <group>"`;
      const [member, group] = rest as [string, string];
      return { op: verb === "add" ? "add_membership" : "remove_membership", member, group };
    }
    case "grant": {
      if (rest.length !== 3) return `Expected "${verb} grant <subject> <resource> <permission>"`;
      const [subject, resource, permission] = rest as [string, string, string];
      if (!isPermission(permission)) return `Permission must be ${PERMISSIONS.join(", ")}, not "${permission}"`;
      return { op: verb === "add" ? "add_grant" : "remove_grant", subject, resource, permission };
    }
    case "policy": {
      if (verb === "add") return 'Add a policy with "add allow …" or "add deny …"';
      if (rest.length !== 1) return 'Expected "remove policy <id>"';
      return { op: "remove_policy", id: rest[0]! };
    }
    case "allow":
    case "deny": {
      if (verb !== "add") return `Remove a policy with "remove policy <id>"`;
      const hasCondition = rest.length === 6 && rest[4]?.toLowerCase() === "if";
      if (rest.length !== 4 && !hasCondition) {
        return `Expected "add ${noun} <id> <subject> <resource> <permission> [if <condition>]"`;
      }
      const [id, subject, resource, permission] = rest as [string, string, string, string];
      if (!isPermission(permission)) return `Permission must be ${PERMISSIONS.join(", ")}, not "${permission}"`;
      return {
        op: "add_policy",
        policy: { id, effect: noun, subject, resource, permission, ...(hasCondition ? { condition: { type: rest[5]! } } : {}) },
      };
    }
    default:
      return `Unknown change "${verb} ${noun ?? ""}". Use membership, grant, policy, allow or deny`;
  }
}

/** Parses proposal text; every line that cannot be read is reported, none is skipped silently. */
export function parseProposal(text: string): ParsedProposal {
  const result: ParsedProposal = { changes: [], lines: [], errors: [] };
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const parsed = parseLine(line.split(/\s+/));
    if (typeof parsed === "string") result.errors.push({ line: i + 1, message: parsed });
    else {
      result.changes.push(parsed);
      result.lines.push(i + 1);
    }
  });
  if (result.changes.length > MAX_CHANGES) {
    result.errors.push({ line: result.lines[MAX_CHANGES]!, message: `A proposal can hold at most ${MAX_CHANGES} changes` });
  }
  return result;
}

/** The line that `parseProposal` reads back as `change`. */
export function formatChange(change: ChangeOperation): string {
  switch (change.op) {
    case "add_membership":
    case "remove_membership":
      return `${change.op === "add_membership" ? "add" : "remove"} membership ${change.member} ${change.group}`;
    case "add_grant":
    case "remove_grant":
      return `${change.op === "add_grant" ? "add" : "remove"} grant ${change.subject} ${change.resource} ${change.permission}`;
    case "remove_policy":
      return `remove policy ${change.id}`;
    case "add_policy": {
      const p = change.policy;
      const condition = p.condition ? ` if ${p.condition.type}` : "";
      return `add ${p.effect} ${p.id} ${p.subject} ${p.resource} ${p.permission}${condition}`;
    }
  }
}

/** What the proposal page shows, kept in the URL so a preview can be linked. */
export interface ProposalState {
  text?: string | undefined;
  /** Show only records with this change. */
  change?: ImpactChange | undefined;
}

type RawParams = Record<string, string | string[] | undefined>;

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export function parseProposalState(params: RawParams): ProposalState {
  const state: ProposalState = {};
  const text = first(params.changes);
  if (text && text.trim() && text.length <= MAX_TEXT) state.text = text;
  const change = first(params.change);
  if (change && (IMPACT_CHANGES as readonly string[]).includes(change)) state.change = change as ImpactChange;
  return state;
}

/** Path of the proposal page for one snapshot. */
export function proposalPath(workspaceId: string, snapshotId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/snapshots/${encodeURIComponent(snapshotId)}/proposals`;
}

export function proposalHref(basePath: string, state: ProposalState): string {
  const params = new URLSearchParams();
  if (state.text) params.set("changes", state.text);
  if (state.change) params.set("change", state.change);
  const query = params.toString();
  return query ? `${basePath}?${query}` : basePath;
}
