---
name: zhiyan-opx
description: Operate, integrate, and troubleshoot Tencent Cloud internal Zhiyan 运维X (plugin_opx) scripts, artifacts, execution media, HTML logs, and 云盾变更计划 approvals. Use when registering or updating 运维X scripts, passing task parameters, configuring FileOutputs or PACK_STRATEGY, enabling artifacts past the AI test-report gate, submitting or linking 云盾变更计划 / 现网紧急变更 approvals, batching prod runs, or debugging execution media and HTML iframe rendering.
---

# Zhiyan 运维X (`plugin_opx`)

Platform reference and operational workflow for Tencent Cloud internal Zhiyan 运维X (`https://zhiyan.woa.com/plugin_opx/<namespace>/scripts/`) and its 云盾变更计划 approval integration (`https://yundun.woa.com`).

These contracts were verified against live 运维X OpenAPI, runner execution, and frontend bundles on 2026-11-29 (public OpenAPI iWiki `4019891314` omits several live fields documented here). When a repository also ships its own `ops-toolbox-opx` or project skill, follow project-specific defaults (namespace, repo ID, exec media UIDs, CLI wrapper) alongside these platform rules.

## Reference router

Read only the reference needed for the current step:

- **Script registration, `EnvVars`, `FileOutputs`, `PACK_STRATEGY`, `CommitId` wait, force-enable, batch execution:** [openapi-and-artifacts.md](references/openapi-and-artifacts.md)
- **云盾变更计划 creation, `现网紧急变更`, cross-region/cross-script plan linking, approval wait behavior:** [yundun-approval.md](references/yundun-approval.md)
- **Public container vs. custom host exec media, IDC proxy 403, venv bootstrap, `iframe` sandbox & `srcDoc` reload:** [runtime-and-html-sandbox.md](references/runtime-and-html-sandbox.md)

## End-to-end shipping workflow

1. **Register or update the script.** Keep `code_repo_spec` identity fields (`Source`, `Repo`, `RepoId`, `Branch`) stable; changing any of them requires deleting and recreating the script (which issues a new `ScriptUid`). Use `PACK_STRATEGY_SPECIFIED_DIRS` with all runtime dependencies plus the script directory.
2. **Wait for the exact commit artifact.** Right after `git push`, TGIT webhook packaging lags by tens of seconds. Always match `CodeSpec.CommitId` against the target commit before assuming a ready artifact is the new build. Done when the artifact for the target `CommitId` reaches `ARTIFACT_STATE_PENDING_ENABLE` or `ARTIFACT_STATE_AVAILABLE`.
3. **Bind `FileOutputs` if collecting artifacts.** Call `PUT .../artifacts/{artifact_uid}/file-outputs` on the initial artifact (later branch-push builds inherit the previous artifact's `FileOutputs`, but verify on first registration or recreate).
4. **Run at least one successful test execution.** Enabling a new artifact requires a `TASK_STATE_SUCCESS` run in `ENV_TYPE_TEST` against an execution medium with network reachability to target dependencies.
5. **Enable the artifact and verify via OpenAPI.** Try `POST .../artifacts/{artifact_uid}/enable` first. When blocked by the AI test-report gate (OpenAPI cannot bypass it), open the script page in an authenticated browser, attach the test report or click `强制启用` (`已通过其他方式验证`), then re-verify `State == ARTIFACT_STATE_AVAILABLE` via `list_artifacts` / `get_artifact`. Done when OpenAPI confirms `ARTIFACT_STATE_AVAILABLE` on the target `CommitId`.
6. **Execute production changes through human-confirmed 云盾变更计划.** Output verified, runnable production write commands for human execution rather than running production writes autonomously. Link one approved cross-region 云盾变更计划 across canary, full rollout, follow-up restarts, and rollback.

## Hard platform guardrails

- **Pass dynamic parameters via `Runner.EnvVars`, not `Runner.InputVars`.** 运维X silently strips `Runner.InputVars` not statically pre-declared on the artifact, while preserving `Runner.EnvVars` (`Mode: "VAR_MODE_ENV"`) verbatim into container `os.environ`.
- **Always set top-level `ApprovalType: "APPROVAL_TYPE_YUNDUN"` for 云盾变更计划.** Omitting it defaults to `APPROVAL_TYPE_ZHIYAN` (`coding_co` template 6) and fails with `创建审批单缺少模板字段`.
- **Do not block waiting on approval-gated tasks.** After submission, 运维X requires manual confirmation on the web UI; return immediately with clickable task and Yundun URLs.
- **Treat 运维X HTML output as zero-JS, top-reloading `iframe` HTML.** The viewer renders `<iframe sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcdoc="...">` (no `allow-scripts`, height capped at `1200px`, full reload to `scrollTop = 0` on every new stdout line) and merges `stderr` into `stdout`.
- **Verify undocumented behavior against the live frontend bundle.** When OpenAPI returns an unexplained validation error or omits a UI feature, inspect loaded JS chunks via an authenticated browser (`paseo-browser-bridge`) rather than guessing payloads.
