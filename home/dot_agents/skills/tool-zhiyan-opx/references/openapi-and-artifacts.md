# 运维X OpenAPI, Artifacts, and Batch Execution

Verified against `http://openapi.zhiyan.woa.com` (header `Token: <zhiyan_token>`) and the 运维X frontend bundle (`frontend-operationc`). Never print or log the token.

## Endpoints and response quirks

| Operation | Method & Path | Verified behavior |
| --- | --- | --- |
| List scripts | `GET /api/opc/code/v1/namespaces/{ns}/scripts` | `Data` is returned directly as a JSON list (not `{Items: [...]}`). Paginate via `PageInfo.Offset` & `PageInfo.Limit`. |
| Get script | `GET /api/opc/code/v1/namespaces/{ns}/scripts/{uid}` | Can return `HTTP 404` on some routes even when the script exists; fall back to `list_scripts` lookup. |
| Create / Update script | `POST` / `PUT /api/opc/code/v1/namespaces/{ns}/scripts[/{uid}]` | `PUT` rejects changes to `CodeRepoSpec` identity fields (`Source`, `Repo`, `RepoId`, `Branch`) with `HTTP 400`. Delete and recreate to switch repo/branch. |
| List / Get artifacts | `GET /api/opc/code/v1/namespaces/{ns}/scripts/{uid}/artifacts[/{auid}]` | Target commit lives at `CodeSpec.CommitId` (40-char SHA, empty string before git checkout finishes). |
| Bind output artifacts (`FileOutputs`) | `PUT /api/opc/code/v1/namespaces/{ns}/scripts/{uid}/artifacts/{auid}/file-outputs` | Undocumented in iWiki `4019891314`; see schema below. |
| Enable artifact | `POST /api/opc/code/v1/namespaces/{ns}/scripts/{uid}/artifacts/{auid}/enable` | Requires prior `ENV_TYPE_TEST` success; OpenAPI cannot bypass the AI test-report check. |
| Create / Get / List tasks | `POST` / `GET /api/opc/task/v1/namespaces/{ns}/tasks[/{tuid}]` | `get_task` returns `HTTP 403` on tasks owned by other users without shared permission. |
| Confirm / Terminate task | `POST /api/opc/task/v1/namespaces/{ns}/tasks/{tuid}/confirm` (or `/terminate`) | New tasks pause in `TASK_STATE_PAUSED` (preview stage) until confirmed. |
| Runner instances & logs | `GET .../tasks/{tuid}/runner-instances` then `POST .../tasks/{tuid}/instances/list-logs` (`{"ObjectIds": [...]}`) | Fetch `ObjectId` list first, then query logs by `ObjectIds`. |

## Parameter passthrough: `Runner.EnvVars` vs. `Runner.InputVars`

- `POST .../tasks` accepts `Runner.InputVars` without error, but if the artifact's statically parsed `CodeSpec.InputVars` did not pre-declare a variable, the server silently clears `Runner.InputVars` to `[]`.
- `Runner.EnvVars` (`Mode: "VAR_MODE_ENV"`) requires no artifact pre-declaration and is injected verbatim into container `os.environ`:

```json
{
  "Schema": {
    "Name": "AGS_OPS_REGION",
    "DescName": "AGS_OPS_REGION",
    "Type": "VAR_TYPE_STRING",
    "Mode": "VAR_MODE_ENV",
    "Kind": "VAR_KIND_CUSTOM",
    "Required": false,
    "Encrypted": false
  },
  "Value": "sh"
}
```

Set `"Encrypted": true` for secret or sensitive payload flags (for example compressed backup JSON blobs). Scripts reading env vars must still enforce type and `choices` validation on the env-var path, not only CLI flags.

## Output artifacts (`FileOutputs`) COS collection

Request body for `PUT /api/opc/code/v1/namespaces/{ns}/scripts/{uid}/artifacts/{auid}/file-outputs`:

```json
{
  "FileOutputs": [
    {
      "LocalPath": "ags_ops_output",
      "Name": "",
      "Type": 2,
      "Sensitivity": 2
    }
  ]
}
```

- `Type`: `1` = `PATH_TYPE_FILE`, `2` = `PATH_TYPE_DIR`.
- `Sensitivity`: `1` = `SENSITIVITY_SENSITIVE`, `2` = `SENSITIVITY_UNSENSITIVE`.
- Path validation rejects empty paths and self/parent paths (`./`, `/`, `..`).
- Directory outputs resolve relative to the runner working directory, are automatically archived as `<dir>.tar.gz` to COS, and appear in the task drawer's `输出产物` tab.
- Subsequent artifacts auto-built by branch push inherit `FileOutputs` from the previous artifact.
- Dual-channel pattern: keep `stdout` redacted and bounded for UI viewing, while writing full unredacted rollback/audit artifacts into the collected output directory.

## Packaging and auto-build strategies (`ArtifactBuildStrategies`)

- `PACK_STRATEGY_SPECIFIED_DIRS` controls **both** what files are archived into the artifact `.zip` (preserving repo-relative paths) **and** which directory diffs trigger automatic rebuilds on `TRIGGER_EVENT_BRANCH_PUSH`. Include every runtime dependency directory (e.g. `["/ags_ops", "/inventory", "/scripts/<comp>/<name>"]`); specifying only the script folder omits shared modules at runtime.
- `PACK_STRATEGY_REPO` (full repository) disables automatic artifact builds on push.
- `PACK_STRATEGY_CURRENT_DIR` falls back to full repository when `DirPath` is empty.

## Artifact `CommitId` race and enablement gates

1. **Webhook lag race**: Immediately after `git push`, `list_artifacts` still returns the previous commit's ready artifact as the newest item. Wait explicitly until an artifact's `CodeSpec.CommitId` matches the pushed commit SHA (prefix or full match) rather than accepting the first ready artifact.
2. **Gate 1 (`needs_test_run`)**: Every new artifact must pass at least one `ENV_TYPE_TEST` run before `enable`.
3. **Gate 2 (AI test-report check)**: Even after a passing test run, `POST .../enable` often fails with `查询测试报告 AI 分析结果失败，请稍后重试；如确需上线请强制启用`. OpenAPI cannot force-enable; complete it on the script page (`.../scripts/{uid}/script`):
   - Select the target version row → click `启用`.
   - In the dialog, switch the test report tab to `文件` (or upload a concise test summary) and submit AI analysis if prompted.
   - Click `强制启用` → select `已通过其他方式验证` → enter a short verification note (include the passing test task UID) → confirm.
   - Verify via OpenAPI `list_artifacts` that the target version now has `State == "ARTIFACT_STATE_AVAILABLE"` and the prior version switched to `ARTIFACT_STATE_DISABLED`.

## High-volume batch execution

- On `opcem-idcprod` (ephemeral K8s Job containers), package download and container bootstrap dominate wall time (~90–110 s per task, >95% of a 2–5 s script).
- Running 20–50 batches serially with `--wait` turns a 3-minute rollout into an hour. When batches touch disjoint primary keys and use short row-level transactions:
  1. Run batch `00` (small canary, ~10–20 targets) first with `--wait` to verify schema/table creation, dry-run diff accuracy, and downstream behavior.
  2. Submit remaining batches asynchronously (`--no-wait`), staggered naturally by the ~3–4 s submission time per task.
  3. Record each submitted `(batch_id, task_uid)` in a local idempotency log (separate from completed logs) so reruns skip already-submitted batches.
  4. Audit all submitted tasks concurrently via `get_task` + `list_runner_instances` + `list_instance_logs`, parsing `_B_status=...|matched=...|affected=..._E_` and `skip_reasons`.
- For large parameter payloads (such as inline recovery JSON), compress as `gz+b64:` and validate runner limits in `ENV_TYPE_TEST` first (verified reliable at ~77 KB / 150 instances per batch).
