export type {
  Grant,
  GraphSnapshot,
  Group,
  MembershipEdge,
  NodeKind,
  Permission,
  PolicyCondition,
  PolicyEffect,
  PolicyStatement,
  Principal,
  PrincipalKind,
  Resource,
} from "./model.js";
export { PERMISSIONS, POLICY_EFFECTS } from "./model.js";
export { buildGraph, GraphError } from "./graph.js";
export type { AccessGraph, GraphErrorCode } from "./graph.js";
export { EXPLAIN_LIMITS, explainAccess } from "./access-paths.js";
export type { AccessExplanation, AccessOutcome, AccessPath, ExplainOptions } from "./access-paths.js";
export { evaluateAccess } from "./decide.js";
export type { AccessDecision, Decision, DecisionReason, EvaluateOptions, MatchedStatement } from "./decide.js";
export { checkDirectMembership } from "./membership.js";
export type { MembershipOutcome, MembershipResult } from "./membership.js";
export { grantEdgeId, memberOfEdgeId, normalizeSnapshot, toSnapshot } from "./normalize.js";
export type { EdgeKind, GrantEdge, GraphEdge, GraphNode, MemberOfEdge, NormalizedGraph } from "./normalize.js";
export { validateSnapshot } from "./validate.js";
export { measureNesting } from "./nesting.js";
export type { NestingReport } from "./nesting.js";
export type { GraphIssue, GraphLimitCode, GraphWarningCode, IssueSeverity, ValidateOptions, ValidationReport } from "./validate.js";
export { applyChanges, CHANGE_OPERATIONS, IMPACT_CHANGES, ProposalError, simulateChange } from "./proposals.js";
export type {
  ChangeOperation,
  DecisionSummary,
  ImpactChange,
  ImpactRecord,
  ImpactReport,
  ProposalErrorCode,
  SimulateOptions,
} from "./proposals.js";
export { DEFAULT_FINDING_OPTIONS, FINDING_ASSUMPTIONS, findBroadGrants, resolveFindingOptions } from "./findings.js";
export type {
  AudienceSample,
  Finding,
  FindingAssumption,
  FindingAssumptionId,
  FindingEvidence,
  FindingOptions,
  FindingReport,
  FindingRule,
  FindingRuleId,
  FindingSeverity,
  ResolvedFindingOptions,
} from "./findings.js";
