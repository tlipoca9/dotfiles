# 云盾变更计划 (`APPROVAL_TYPE_YUNDUN`) in 运维X

Verified against `POST /api/opc/task/v1/namespaces/{ns}/tasks` and `https://yundun.woa.com/sdk/change-plan-form.global.js` (`collectFormData`).

## Mandatory top-level `ApprovalType`

Always set top-level `"ApprovalType": "APPROVAL_TYPE_YUNDUN"` on `POST .../tasks` whenever submitting or linking a 云盾变更计划:

- Omitting `ApprovalType` defaults to `"APPROVAL_TYPE_ZHIYAN"` (Zhiyan Change Helper / `coding_co`, template 6 `struct_data.csig.co_params`), causing Yundun payloads to fail with `创建审批单缺少模板字段`.
- Do not specify self-chosen approvers (`lightweight` strategy); Yundun resolves mandatory approvers server-side from `(industry_code, app_id, approve_flow_type)`.

## `approve_flow_type` enum and `现网紧急变更` schema

| `approve_flow_type` | Flow name | Required / Special fields in `ApprovalData` |
| ---: | --- | --- |
| `1` | `仅产研自测审批` | Standard `industry_code`, `industry_name`, `app_id`, `app_name`, `change_impact` |
| `2` | `日常审批` | Standard fields |
| `3` | `紧急审批` | Standard fields |
| `4` | `现网紧急变更` | **Must pass `inform_users: ["rtx1", ...]`**; **must blank/zero** `industry_code: ""`, `industry_name: ""`, `app_id: 0`, `app_name: ""`, `change_impact: ""` |

Common fields for `approval_strategy: "create"`:
- `approve_flow_type`, `executors: [...]`, `title` (<= 100 chars), `change_content`, `tapd_link`, `change_time_start` / `change_time_end` (`%Y-%m-%d %H:%M:%S`), and `nodes` containing the script node config.

## Linking and reusing one plan across regions and scripts

A single approved 云盾变更计划 is not tied to one region or one script. Create one wide-window (e.g. 24 h) plan covering the incident scope, then link every subsequent canary, batch backfill, restart, and rollback task to it:

```json
{
  "ApprovalType": "APPROVAL_TYPE_YUNDUN",
  "ApprovalData": {
    "approval_strategy": "link",
    "associated_order_id": "50112900001",
    "associated_change_plan_id": 708
  }
}
```

- Pass **both** `associated_order_id` (`plan_no`, string) and `associated_change_plan_id` (numeric plan ID) when linking a Yundun change plan.
- Reusing one approved plan works across different `ScriptUid`s (for example linking both a DB backfill script and a sandbox restart script to the same plan).

## Wait behavior and read-only production preview

- **Default to `--no-wait` on approval-gated tasks.** Even when linked to an already-approved plan, 运维X may require manual confirmation on the task web page. Return immediately with clickable Yundun (`https://yundun.woa.com/change-plans/{plan_no}`) and 运维X task URLs.
- **Fast read-only preview against production data**: To run read-only dry-runs against `prod` regions without creating Yundun plans, run under `ENV_TYPE_TEST` on an IDC-reachable project test medium while hard-locking the script into read-only dry-run mode (rejecting `--dry-run 0` before any API call).
