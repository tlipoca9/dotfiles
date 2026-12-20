---
name: context-tencentcloud
description: "Router over Tencent Cloud internal platform skills: Barad (云监控), YunAPI CAM & Tag integration, Coding-CI (QCI / .coding-ci.yml), Rainbow (七彩石), Tag (资源标签), and YunAPI / CAPI 3.0."
---

# Tencent Cloud platform skills

Each sub-skill lives at `references/<name>/INSTRUCTIONS.md` with its own bundled references beside it. Read the matching `INSTRUCTIONS.md` in full and follow it; links inside resolve from that file's folder.

| Sub-skill | Reach for it when |
| :--- | :--- |
| [`barad`](references/barad/INSTRUCTIONS.md) | 腾讯内部 Barad（巴拉多）云监控：指标上报与聚合、`GetMonitorData`、告警策略、Dashboard / 实例监控页、公有云/TCS/TCE 监控接入与排障 |
| [`cam`](references/cam/INSTRUCTIONS.md) | 为腾讯云 YunAPI 资源实现 CAM 与 Tag 集成：资源建模、鉴权归属、QCS 六段式、请求/资源标签、List 过滤、创建者标签 `qcs:tag:createdBy`、登记规格与测试 |
| [`coding-ci`](references/coding-ci/INSTRUCTIONS.md) | 腾讯内部智研 Coding-CI (QCI) 流水线与 `.coding-ci.yml`：CIfile YAML、触发器、构建机、环境变量、产物、缓存与构建排障（不含外部 CODING / 蓝盾） |
| [`rainbow`](references/rainbow/INSTRUCTIONS.md) | 腾讯内部七彩石（Rainbow）配置中心：选型、项目/环境/分组建模、SDK/Agent/trpc/OpenAPI/GitOps 接入、发布灰度、运维容灾与排障 |
| [`tag`](references/tag/INSTRUCTIONS.md) | 腾讯云资源标签（Tag）平台：接入、Tag API/SDK/订阅、标签分账、系统/创建者标签治理、下线迁移与排障（不含 Git/HTML tag） |
| [`yunapi`](references/yunapi/INSTRUCTIONS.md) | 腾讯云 YunAPI / CAPI：产品/版本/Action 管理、YunAPI 3.0 规范评审、测试发布、文档国际化、签名路由、限流运维与带 `RequestId` 的网关不透明错误 |

## 共同边界（所有子 skill 适用）

- 联系人、入口、白名单、配额、版本、接口字段、审批流程、支持范围和当前状态属于易变事实；按子 skill 给出的来源回源核验。
- 区分公开产品契约、内部现行流程、本地稳定摘要和历史资料；来源冲突时列出冲突与更新时间，不静默合并。
- 默认只执行搜索、读取、比较、设计和解释；修改平台配置、提交工单、发布、回滚或操作生产数据需用户明确授权。
- 严格隐藏 SecretKey、Token、Cookie、服务账号凭证、完整签名请求等敏感信息。
