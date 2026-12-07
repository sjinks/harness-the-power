# Repository agent guidance

## Scope and authority

- Apply this guidance to work in this repository, subject to higher-priority instructions and the user's task scope.
- Review-only requests do not authorize edits. Planning and audit skills do not authorize implementation, publishing,
  committing, pushing, or merging; perform those actions only when authorized by the task and runtime permissions.
- Preserve unrelated changes. Keep discovered out-of-scope issues separate rather than expanding the task silently.
- Use [CONTRIBUTING.md](CONTRIBUTING.md) for repository validation requirements and environment setup.

## Skill use

- Load the named skills through the runtime's skill mechanism when their triggers below apply. Repository-local skills
  live under `.agents/skills/<name>/SKILL.md`. Reuse loaded instructions unless they change or become unavailable.
- Run only applicable skills, not the entire catalogue. Follow each skill's scope, required inputs, and report contract;
  keep distinct skill operations separate when their roles or output contracts differ.
- If a required skill, input, or capability is unavailable, report the gap. Continue independent work, but do not claim
  the affected audit or verification is complete. Ask for clarification when the gap prevents a safe decision.

## Initial review

- Establish the intended behavior, base and head revisions, and changed files before reviewing. If the target is
  ambiguous, resolve it before claiming coverage.
- Use `single-pass-review-completeness` for the initial code review. Lock the diff, consider every changed file under
  every applicable dimension, and report evidenced findings together with explicit coverage gaps.
- Do not apply that initial-review skill to verification of fixes. A later push is a new review target; record its
  revisions and assess the changed behavior and affected surfaces as described below.
- Coverage is an evidence claim, not a guarantee that defects are absent. Never suppress a genuine later finding
  because a previous pass claimed completeness; disclose the earlier coverage miss or new information.

## From findings to fixes

- Confirm each finding against the relevant code and contract before planning a fix. Retain its identifier or review
  link so fixes and verification remain traceable.
- When a confirmed finding suggests equivalent defects, use `equivalence-class-audit` before implementation. Supply
  the concrete trigger and a locked scope naming the affected operations, files, or subsystem. Start with `quick`
  depth for a narrow finding; widen only for supported risks within the authorized scope.
- When multiple findings may share a cause or depend on one another, use `fix-batching-and-root-cause` to plan the
  batch. Cluster only evidenced shared causes, preserve unknowns, and order changes by dependencies.
- These audits and plans do not implement fixes. After they finish, implement only the changes authorized by the
  task. If implementation is not authorized, return the findings or plan instead.

## Fix verification and re-review

- After drafting a fix batch and before requesting re-review or an authorized push, use `fix-blast-radius` with the
  diff, addressed findings, surrounding code, and previously resolved findings that are available.
- Trace callers, shared state, contracts, behavioral siblings, and overlapping resolved findings. Execute the
  resulting applicable verification checks; the blast-radius report itself is not test evidence or push permission.
- For each functional fix, verify its observable result and cover the distinct regression with an independently
  derived expectation. Use `test-design` for case selection and `test-quality-review` for resulting tests when those
  skills are available. Explain necessary mocks and cover contract-relevant boundary and failure cases.
- Where feasible, demonstrate that a new regression test fails against the pre-fix behavior and passes after the fix,
  using an isolated comparison that preserves unrelated work. Otherwise state the limitation without claiming it ran.
- Re-review the fix diff and affected surfaces, not just the original comment locations. Check that earlier fixes
  remain valid. Classify later findings, when evidence permits, as missed original defects, fix-induced regressions,
  or findings enabled by new information; leave uncertain origins explicit.
- Report each addressed finding's fix location, verification result, and remaining limitations. An unresolved thread,
  a closed thread, a passing narrow test, or a skill verdict alone does not establish merge readiness.

## Risk-specific checks

- Use `filesystem-path-safety` for applicable external-input filesystem operations. Establish the trusted root,
  input surface, operation kind, supported platforms, and concurrency assumptions before judging safety.
- For new or deliberately revised boundary designs, use `interface-contract-design` before implementation. For
  dependency failure behavior in a design, use `failure-mode-design` before implementation, not as a finished-code
  review substitute.
- When behavior depends on a dependency API, verify the installed or locked version's actual contract, including
  error propagation and event ordering. Distinguish an absent value from a failed read, and acknowledged persistence
  from a best-effort write. Mark unavailable implementation evidence rather than substituting default-branch docs.
- For lifecycle changes, check duplicate and late events, terminal-state preservation, new-run boundaries, cancellation,
  and teardown failures. Trace state changes through persistence, renderer refresh, labels, and recovery eligibility.
- For security hardening, also verify supported normal behavior. Fail-closed behavior must be explicit and observable;
  do not silently disable the feature and present that as full functional success.

## Validation and completion

- Discover exact commands in `package.json`, CI, and CONTRIBUTING.md. Run applicable checks for the changed surfaces,
  including formatting and lint where applicable; preserve prerequisites such as building Node output before lint.
- Investigate failed checks before retrying. Report pre-existing failures, unavailable environments, and checks not run;
  do not weaken assertions, bypass required checks, or present partial validation as full validation.
- Reuse successful verification while its relevant inputs remain unchanged. Repeat it when changes invalidate the
  evidence, not merely because another status update or review round occurred.
- Stop when the authorized scope is complete or genuinely blocked. Do not add unrequested review rounds or unrelated
  cleanup. Optimise total effort and defect containment, not the round count at the expense of correctness.
