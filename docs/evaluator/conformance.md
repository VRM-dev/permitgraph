# Evaluator conformance and unsupported forms

This page states what `evaluateAccess` must answer for a fixed set of
questions, which policy forms it keeps without evaluating, and which forms an
import refuses. The tables are checked against the fixture
`packages/evaluator/test/fixtures/conformance-cases.ts` by
`packages/evaluator/test/conformance.test.ts`, so a change to the semantics
has to change this page too.

## The conformance organisation

All names are made up.

```
u-alice → g-platform → g-eng        u-bob → g-eng
u-carol → g-loop-a ⇄ g-loop-b       svc-bot (no groups)

grants: g-eng      write repo-app
        g-loop-b   read  repo-ops
```

Each case adds its own policy statements to this organisation and asks one
question (subject, resource, permission). The fixture holds the statements;
`time_window` and `ip_range` are the condition types used in the cases.

## Conformance cases

| Case | Title | Decision | `reason` |
| --- | --- | --- | --- |
| CF-01 | Grant inherited through two groups | ALLOW | `ALLOWED` |
| CF-02 | A grant covers the weaker levels | ALLOW | `ALLOWED` |
| CF-03 | A grant does not cover the stronger levels | DENY | `NO_MATCHING_ALLOW` |
| CF-04 | Nothing gives access: default deny | DENY | `NO_MATCHING_ALLOW` |
| CF-05 | Unconditional allow statement without a grant | ALLOW | `ALLOWED` |
| CF-06 | Deny on a parent group overrides the grant | DENY | `EXPLICIT_DENY` |
| CF-07 | Deny covers the stronger levels | DENY | `EXPLICIT_DENY` |
| CF-08 | Deny leaves the weaker levels alone | ALLOW | `ALLOWED` |
| CF-09 | Deny on a group the subject is not in | ALLOW | `ALLOWED` |
| CF-10 | Deny overrides an unconditional allow | DENY | `EXPLICIT_DENY` |
| CF-11 | Conditional deny against a grant | UNKNOWN | `CONDITIONAL_DENY` |
| CF-12 | Conditional deny on access nobody has | DENY | `NO_MATCHING_ALLOW` |
| CF-13 | Only a conditional allow could give access | UNKNOWN | `CONDITIONAL_ALLOW` |
| CF-14 | Conditional allow next to a grant | ALLOW | `ALLOWED` |
| CF-15 | Unconditional deny beats a conditional allow | DENY | `EXPLICIT_DENY` |
| CF-16 | Conditional deny and conditional allow together | UNKNOWN | `CONDITIONAL_DENY` |
| CF-17 | Grant reached through a membership cycle | ALLOW | `ALLOWED` |
| CF-18 | Deny on a group inside a membership cycle | DENY | `EXPLICIT_DENY` |
| CF-19 | A group can be the subject of the question | ALLOW | `ALLOWED` |
| CF-20 | Statements on other resources are ignored | ALLOW | `ALLOWED` |

Every case is also checked for these properties:

- **Reason and decision agree.** `EXPLICIT_DENY` and `NO_MATCHING_ALLOW` are
  DENY, `ALLOWED` is ALLOW, `CONDITIONAL_DENY` and `CONDITIONAL_ALLOW` are
  UNKNOWN. UNKNOWN is decided only by conditional statements, and ALLOW or
  DENY never is; an UNKNOWN explanation names the condition type and says it
  was not evaluated.
- **UNKNOWN exactly when a condition could change the answer.** The test
  tries every way the case's conditional statements could turn out (each one
  holds, or does not apply). If all of them give the same decision, the
  evaluator must report that decision; if they differ, it must report
  UNKNOWN.
- **Order does not matter.** Shuffling every list in the snapshot, or
  passing it through `normalizeSnapshot` and back with `toSnapshot`, gives an
  identical result, explanation and evidence included.

## Unsupported conditions

PermitGraph keeps a statement's `condition` exactly as imported but never
evaluates it: the snapshot does not contain the request time, network, MFA
state or resource tags a condition would need. So every condition type is
unsupported in the same way. A conditional statement is UNKNOWN when it could
change the answer (CF-11, CF-13, CF-16) and ignored when it could not (CF-12,
CF-14, CF-15). The forms below are tested both as a conditional allow (CF-13)
and as a conditional deny against a grant (CF-11), and must survive
normalization unchanged.

| Form | Example `type` | Result when it could change the answer |
| --- | --- | --- |
| Source network | `ip_range` | UNKNOWN |
| Time of day | `time_window` | UNKNOWN |
| Day of week | `day_of_week` | UNKNOWN |
| Recent MFA | `mfa_age` | UNKNOWN |
| Resource tag | `resource_tag` | UNKNOWN |
| Request attribute | `request_attribute` | UNKNOWN |
| Combined conditions | `all_of` | UNKNOWN |
| Negated condition | `not` | UNKNOWN |
| Type only | `approved_ticket` | UNKNOWN |
| Vendor extension | `x-acme-risk-score` | UNKNOWN |

Nested conditions (`all_of`, `not`) are not looked into: a combination is as
unknown as its parts. UNKNOWN is never shown as DENY, because a reviewer must
not read missing policy data as a refusal.

## Rejected statement forms

Some forms cannot be written in the snapshot model at all. Rather than guess
their meaning, `validateSnapshot` reports them (with the path
`policies[i].<field>`) and `buildGraph` throws a `GraphError` with the same
code, so the API answers 422 `INVALID_SNAPSHOT` and nothing is stored.

| Form | Field | Code |
| --- | --- | --- |
| Wildcard subject | `subject` | `UNKNOWN_SUBJECT` |
| Resource pattern | `resource` | `UNKNOWN_RESOURCE` |
| Resource as subject | `subject` | `UNKNOWN_SUBJECT` |
| Action outside read/write/admin | `permission` | `INVALID_PERMISSION` |
| Effect other than allow/deny | `effect` | `INVALID_EFFECT` |
| Condition without a type | `condition` | `INVALID_CONDITION` |
| Condition as a string expression | `condition` | `INVALID_CONDITION` |
| List of conditions | `condition` | `INVALID_CONDITION` |

To import such a policy, expand it first: list one statement per subject and
resource, map custom actions onto read/write/admin, and wrap expressions in a
`condition` object with a `type` (it will then be kept and treated as
unsupported, as above).

## Not modelled

These are outside the snapshot model; the evaluator neither accepts nor
infers them:

- Resource hierarchies (organisation → repository → branch). Each resource
  stands alone.
- "Everyone except" statements (`NotPrincipal`-style). Use a deny on the
  excluded group together with an allow on the larger one.
- Time-limited grants or expiring memberships. A snapshot is a point in time.
- Permission boundaries or session policies that cap what a grant gives.
