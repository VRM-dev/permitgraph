import type { Decision, DecisionReason, GraphErrorCode, GraphSnapshot, Permission, PolicyCondition, PolicyStatement } from "../../src/index.js";

/**
 * Conformance fixture for `evaluateAccess`. One small made-up organisation,
 * a list of questions with the decision the documented semantics require,
 * the condition forms the evaluator does not support (they must lead to
 * UNKNOWN whenever they could change the answer) and the statement forms
 * it refuses to import. `docs/evaluator/conformance.md` lists the same cases.
 *
 * Organisation:
 *   u-alice → g-platform → g-eng      u-bob → g-eng
 *   u-carol → g-loop-a ⇄ g-loop-b     svc-bot (no groups)
 * Grants: g-eng write repo-app, g-loop-b read repo-ops.
 */
export const conformanceOrg: GraphSnapshot = {
  principals: [
    { id: "u-alice", kind: "user" },
    { id: "u-bob", kind: "user" },
    { id: "u-carol", kind: "user" },
    { id: "svc-bot", kind: "service" },
  ],
  groups: [{ id: "g-eng" }, { id: "g-platform" }, { id: "g-loop-a" }, { id: "g-loop-b" }],
  memberships: [
    { member: "u-alice", group: "g-platform" },
    { member: "g-platform", group: "g-eng" },
    { member: "u-bob", group: "g-eng" },
    { member: "u-carol", group: "g-loop-a" },
    { member: "g-loop-a", group: "g-loop-b" },
    { member: "g-loop-b", group: "g-loop-a" },
  ],
  resources: [
    { id: "repo-app", kind: "repository" },
    { id: "repo-ops", kind: "repository" },
  ],
  grants: [
    { subject: "g-eng", resource: "repo-app", permission: "write" },
    { subject: "g-loop-b", resource: "repo-ops", permission: "read" },
  ],
};

export interface ConformanceCase {
  id: string;
  title: string;
  policies: PolicyStatement[];
  subject: string;
  resource: string;
  permission: Permission;
  decision: Decision;
  reason: DecisionReason;
  decidedBy: string[];
}

const window: PolicyCondition = { type: "time_window", start: "09:00", end: "17:00" };
const network: PolicyCondition = { type: "ip_range", cidr: "10.20.0.0/16" };

const denyPlatformAppWrite: PolicyStatement = {
  id: "deny-platform-app-write",
  effect: "deny",
  subject: "g-platform",
  resource: "repo-app",
  permission: "write",
};
const allowBotOpsRead: PolicyStatement = { id: "allow-bot-ops-read", effect: "allow", subject: "svc-bot", resource: "repo-ops", permission: "read" };

export const conformanceCases: ConformanceCase[] = [
  {
    id: "CF-01",
    title: "Grant inherited through two groups",
    policies: [],
    subject: "u-alice",
    resource: "repo-app",
    permission: "write",
    decision: "ALLOW",
    reason: "ALLOWED",
    decidedBy: [],
  },
  {
    id: "CF-02",
    title: "A grant covers the weaker levels",
    policies: [],
    subject: "u-alice",
    resource: "repo-app",
    permission: "read",
    decision: "ALLOW",
    reason: "ALLOWED",
    decidedBy: [],
  },
  {
    id: "CF-03",
    title: "A grant does not cover the stronger levels",
    policies: [],
    subject: "u-alice",
    resource: "repo-app",
    permission: "admin",
    decision: "DENY",
    reason: "NO_MATCHING_ALLOW",
    decidedBy: [],
  },
  {
    id: "CF-04",
    title: "Nothing gives access: default deny",
    policies: [],
    subject: "svc-bot",
    resource: "repo-app",
    permission: "read",
    decision: "DENY",
    reason: "NO_MATCHING_ALLOW",
    decidedBy: [],
  },
  {
    id: "CF-05",
    title: "Unconditional allow statement without a grant",
    policies: [allowBotOpsRead],
    subject: "svc-bot",
    resource: "repo-ops",
    permission: "read",
    decision: "ALLOW",
    reason: "ALLOWED",
    decidedBy: ["allow-bot-ops-read"],
  },
  {
    id: "CF-06",
    title: "Deny on a parent group overrides the grant",
    policies: [denyPlatformAppWrite],
    subject: "u-alice",
    resource: "repo-app",
    permission: "write",
    decision: "DENY",
    reason: "EXPLICIT_DENY",
    decidedBy: ["deny-platform-app-write"],
  },
  {
    id: "CF-07",
    title: "Deny covers the stronger levels",
    policies: [denyPlatformAppWrite],
    subject: "u-alice",
    resource: "repo-app",
    permission: "admin",
    decision: "DENY",
    reason: "EXPLICIT_DENY",
    decidedBy: ["deny-platform-app-write"],
  },
  {
    id: "CF-08",
    title: "Deny leaves the weaker levels alone",
    policies: [denyPlatformAppWrite],
    subject: "u-alice",
    resource: "repo-app",
    permission: "read",
    decision: "ALLOW",
    reason: "ALLOWED",
    decidedBy: [],
  },
  {
    id: "CF-09",
    title: "Deny on a group the subject is not in",
    policies: [denyPlatformAppWrite],
    subject: "u-bob",
    resource: "repo-app",
    permission: "write",
    decision: "ALLOW",
    reason: "ALLOWED",
    decidedBy: [],
  },
  {
    id: "CF-10",
    title: "Deny overrides an unconditional allow",
    policies: [allowBotOpsRead, { id: "deny-bot-ops-read", effect: "deny", subject: "svc-bot", resource: "repo-ops", permission: "read" }],
    subject: "svc-bot",
    resource: "repo-ops",
    permission: "read",
    decision: "DENY",
    reason: "EXPLICIT_DENY",
    decidedBy: ["deny-bot-ops-read"],
  },
  {
    id: "CF-11",
    title: "Conditional deny against a grant",
    policies: [{ ...denyPlatformAppWrite, id: "deny-platform-app-write-in-window", condition: window }],
    subject: "u-alice",
    resource: "repo-app",
    permission: "write",
    decision: "UNKNOWN",
    reason: "CONDITIONAL_DENY",
    decidedBy: ["deny-platform-app-write-in-window"],
  },
  {
    id: "CF-12",
    title: "Conditional deny on access nobody has",
    policies: [{ id: "deny-eng-app-admin-in-window", effect: "deny", subject: "g-eng", resource: "repo-app", permission: "admin", condition: window }],
    subject: "u-alice",
    resource: "repo-app",
    permission: "admin",
    decision: "DENY",
    reason: "NO_MATCHING_ALLOW",
    decidedBy: [],
  },
  {
    id: "CF-13",
    title: "Only a conditional allow could give access",
    policies: [{ ...allowBotOpsRead, id: "allow-bot-ops-read-from-network", condition: network }],
    subject: "svc-bot",
    resource: "repo-ops",
    permission: "read",
    decision: "UNKNOWN",
    reason: "CONDITIONAL_ALLOW",
    decidedBy: ["allow-bot-ops-read-from-network"],
  },
  {
    id: "CF-14",
    title: "Conditional allow next to a grant",
    policies: [{ id: "allow-bob-app-read-from-network", effect: "allow", subject: "u-bob", resource: "repo-app", permission: "read", condition: network }],
    subject: "u-bob",
    resource: "repo-app",
    permission: "read",
    decision: "ALLOW",
    reason: "ALLOWED",
    decidedBy: [],
  },
  {
    id: "CF-15",
    title: "Unconditional deny beats a conditional allow",
    policies: [
      { ...allowBotOpsRead, id: "allow-bot-ops-read-from-network", condition: network },
      { id: "deny-bot-ops-read", effect: "deny", subject: "svc-bot", resource: "repo-ops", permission: "read" },
    ],
    subject: "svc-bot",
    resource: "repo-ops",
    permission: "read",
    decision: "DENY",
    reason: "EXPLICIT_DENY",
    decidedBy: ["deny-bot-ops-read"],
  },
  {
    id: "CF-16",
    title: "Conditional deny and conditional allow together",
    policies: [
      { ...allowBotOpsRead, id: "allow-bot-ops-read-from-network", condition: network },
      { id: "deny-bot-ops-read-in-window", effect: "deny", subject: "svc-bot", resource: "repo-ops", permission: "read", condition: window },
    ],
    subject: "svc-bot",
    resource: "repo-ops",
    permission: "read",
    decision: "UNKNOWN",
    reason: "CONDITIONAL_DENY",
    decidedBy: ["deny-bot-ops-read-in-window"],
  },
  {
    id: "CF-17",
    title: "Grant reached through a membership cycle",
    policies: [],
    subject: "u-carol",
    resource: "repo-ops",
    permission: "read",
    decision: "ALLOW",
    reason: "ALLOWED",
    decidedBy: [],
  },
  {
    id: "CF-18",
    title: "Deny on a group inside a membership cycle",
    policies: [{ id: "deny-loop-a-ops-read", effect: "deny", subject: "g-loop-a", resource: "repo-ops", permission: "read" }],
    subject: "u-carol",
    resource: "repo-ops",
    permission: "read",
    decision: "DENY",
    reason: "EXPLICIT_DENY",
    decidedBy: ["deny-loop-a-ops-read"],
  },
  {
    id: "CF-19",
    title: "A group can be the subject of the question",
    policies: [],
    subject: "g-platform",
    resource: "repo-app",
    permission: "write",
    decision: "ALLOW",
    reason: "ALLOWED",
    decidedBy: [],
  },
  {
    id: "CF-20",
    title: "Statements on other resources are ignored",
    policies: [{ id: "deny-alice-ops-write", effect: "deny", subject: "u-alice", resource: "repo-ops", permission: "write" }],
    subject: "u-alice",
    resource: "repo-app",
    permission: "write",
    decision: "ALLOW",
    reason: "ALLOWED",
    decidedBy: [],
  },
];

/**
 * Condition forms PermitGraph keeps but never evaluates. Any of them must
 * give UNKNOWN when it could change the answer, whatever its type or shape.
 */
export const unsupportedConditions: Array<{ form: string; condition: PolicyCondition }> = [
  { form: "Source network", condition: { type: "ip_range", cidr: "10.20.0.0/16" } },
  { form: "Time of day", condition: { type: "time_window", start: "09:00", end: "17:00", zone: "Europe/Madrid" } },
  { form: "Day of week", condition: { type: "day_of_week", days: ["sat", "sun"] } },
  { form: "Recent MFA", condition: { type: "mfa_age", maxSeconds: 3600 } },
  { form: "Resource tag", condition: { type: "resource_tag", key: "env", equals: "prod" } },
  { form: "Request attribute", condition: { type: "request_attribute", path: "branch", in: ["main"] } },
  {
    form: "Combined conditions",
    condition: { type: "all_of", conditions: [{ type: "ip_range", cidr: "10.0.0.0/8" }, { type: "mfa_age", maxSeconds: 900 }] },
  },
  { form: "Negated condition", condition: { type: "not", condition: { type: "ip_range", cidr: "0.0.0.0/0" } } },
  { form: "Type only", condition: { type: "approved_ticket" } },
  { form: "Vendor extension", condition: { type: "x-acme-risk-score", below: 40, extra: null } },
];

/**
 * Statement forms the snapshot model cannot express. Import refuses them
 * with the listed code rather than guessing what they mean.
 */
export const rejectedForms: Array<{ form: string; statement: Record<string, unknown>; code: GraphErrorCode; field: string }> = [
  {
    form: "Wildcard subject",
    statement: { id: "p", effect: "allow", subject: "*", resource: "repo-app", permission: "read" },
    code: "UNKNOWN_SUBJECT",
    field: "subject",
  },
  {
    form: "Resource pattern",
    statement: { id: "p", effect: "allow", subject: "u-bob", resource: "repo-*", permission: "read" },
    code: "UNKNOWN_RESOURCE",
    field: "resource",
  },
  {
    form: "Resource as subject",
    statement: { id: "p", effect: "allow", subject: "repo-ops", resource: "repo-app", permission: "read" },
    code: "UNKNOWN_SUBJECT",
    field: "subject",
  },
  {
    form: "Action outside read/write/admin",
    statement: { id: "p", effect: "allow", subject: "u-bob", resource: "repo-app", permission: "delete" },
    code: "INVALID_PERMISSION",
    field: "permission",
  },
  {
    form: "Effect other than allow/deny",
    statement: { id: "p", effect: "audit", subject: "u-bob", resource: "repo-app", permission: "read" },
    code: "INVALID_EFFECT",
    field: "effect",
  },
  {
    form: "Condition without a type",
    statement: { id: "p", effect: "deny", subject: "u-bob", resource: "repo-app", permission: "read", condition: { cidr: "10.0.0.0/8" } },
    code: "INVALID_CONDITION",
    field: "condition",
  },
  {
    form: "Condition as a string expression",
    statement: { id: "p", effect: "deny", subject: "u-bob", resource: "repo-app", permission: "read", condition: "ip in 10.0.0.0/8" },
    code: "INVALID_CONDITION",
    field: "condition",
  },
  {
    form: "List of conditions",
    statement: { id: "p", effect: "deny", subject: "u-bob", resource: "repo-app", permission: "read", condition: [{ type: "ip_range" }] },
    code: "INVALID_CONDITION",
    field: "condition",
  },
];
