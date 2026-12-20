---
name: context-tencentcloud-cam
description: Implement CAM and Tag integration for a Tencent Cloud YunAPI resource.
---

# Tencent Cloud YunAPI CAM and Tag Integration

Build a repository-independent CAM and Tag integration from explicit contracts. Inspect the target repository's language, request model, and conventions before proposing code.

## Scope

Cover resource modeling, platform registration specifications, implementation, local tests, contract-test design, and failure diagnosis. Environment verification, live deployment checks, and test-environment cleanup stay outside this skill (Tag cleanup when a business resource is deleted is functional lifecycle correctness and stays in scope).

Treat custom Tags as the core feature and creator system Tag `qcs:tag:createdBy` as an independent, opt-in extension with separate configuration, errors, and tests.

## Bundled references

- [platform-contract.md](references/platform-contract.md): normative language-independent contract (read before design or code).
- [ap-chongqing.md](references/ap-chongqing.md): Chongqing defaults (read when producing Chongqing configuration; allow explicit overrides).
- [go-pseudocode.md](references/go-pseudocode.md): Go implementation patterns (read for Go targets; adapt to repository conventions).
- [testing.md](references/testing.md): unit, component-contract, and acceptance matrix (read before writing or reviewing tests; mark unsupported Tag axes as N/A).

## Workflow

1. **Freeze the resource specification.** Inspect API definitions, handlers, models, configuration, and tests to produce one `ResourceIntegrationSpec` matching [platform-contract.md#resource-specification](references/platform-contract.md#resource-specification). Done when every Action and Tag axis is explicitly classified as supported or N/A from evidence.
2. **Freeze authorization ownership.** Assign each Action to exactly one pattern in [platform-contract.md#action-authorization-ownership](references/platform-contract.md#action-authorization-ownership) (gateway, service-internal, or gateway + internal resource filtering). Done when every Action has one explicit owner.
3. **Freeze platform registration inputs.** Derive the registration specification from the resource and Action tables per [platform-contract.md#platform-registration-specification](references/platform-contract.md#platform-registration-specification), and deliver it as an artifact without claiming external application.
4. **Implement narrow adapters.** Keep request/CAM context preparation, single-resource authorization (`SigAndAuth`), List filtering (`CheckResource`), live Tag reads, custom Tag writes (`qcloud.tag.modifyResourceTags`), optional creator-Tag operations, and optional authorization caching in separate adapters. Keep service/resource names in configuration or spec, and keep credentials, full CAM context, QToken, and Tag keys/values out of logs and metrics.
5. **Implement CAM and Tag semantics.** Follow [platform-contract.md](references/platform-contract.md) for live Tag reads, disjoint `replaceTags`/`deleteTags`, creator-Tag isolation, fail-closed Tag-dependent auth, List filtering before `TotalCount`/pagination, standard YunAPI error mapping, and fail-open optional cache fallback.
6. **Lock behavior with tests.** Add deterministic unit and component-contract tests from [testing.md](references/testing.md) and generate the black-box acceptance matrix as a specification (local deterministic checks only). Done when every applicable matrix cell is covered and unsupported cells are marked N/A.
7. **Contract self-review.** Verify single authorization ownership per Action, distinct internal vs. customer-visible QCS forms, filter-before-pagination, fail-closed Tag auth, custom vs. creator Tag isolation, disjoint replace/delete sets, registration-table parity, Chongqing default alignment, and explicit reporting of unresolved assumptions.

## Related sub-skills

- Tag platform internal onboarding, governance, or billing procedures: read [`../tag/INSTRUCTIONS.md`](../tag/INSTRUCTIONS.md).
- YunAPI onboarding, 3.0 spec review, release, or signature routing: read [`../yunapi/INSTRUCTIONS.md`](../yunapi/INSTRUCTIONS.md).
