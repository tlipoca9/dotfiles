# Examples

Each pair is a passage the user rejected, the user's verdict, and the version that fixes it. Follow the habit an example teaches; the wording belongs to its own context. Part 1 holds the highest-priority structural, baseline, and context-leak red lines; Part 2 covers artifact shapes and copy details.

## Part 1: Structure, baselines, and context-leak red lines

### Prototype residue and prompt echo left in production docs

An architecture RFC kept PoC identifiers (`hs-forwarder`, `net_intercept:v2` with no shipped `v1`, hardcoded magic constants, real test-node IDs) and copied a colloquial conversation phrase ("按 K8s 官方规范设计 CRD") into a self-contradictory title ("Kubernetes 官方标准 CRD"). Verdicts: "文档中不应该有原型命名，要按生产级别编写," "看不懂为什么这个原语这么命名," and "这个‘官方标准’何意味？这个属于什么问题？"

Audit every newly introduced component, primitive, API path, constant, and example across docs, diagrams, charts, and navigation as one set. Align names to production domain vocabulary, start new interfaces at `v1`, and strip prompt-echo qualifiers.

### Causal layers and subsystem gains mixed together

An L4 networking RFC listed "百倍规模下全集群路由表过载" (a scale constraint justifying location-encoded IPv6) and "独立上线窗口" (a phasing decision) inside "现网结构性瓶颈," credited Sidecar-removal CPU savings to a combined "dual-track" headline, and added meta-sections emphasizing "零依赖" after decoupling two projects. Verdicts: "这个是我们选择 ipv6 的原因吧？怎么放一起了？" and "什么逼双主线说明…你这不就是为实质性不存在的东西加说明或者反向防御."

Separate current production pain, design-choice constraints, and rollout phasing into distinct sections. Describe independent projects directly and state dependencies only where they actually meet; credit every benefit only to the subsystem that creates it.

### Prototype draft relabeled as "before" baseline

A benchmark chart compared a tuned build against an early unoptimized draft (and a QoS-throttled run against an unthrottled run, labeled `4.16×`). When asked whether the grey bar was the current production version, the draft proposed renaming the legend to "新方案初版（默认配置）." Verdicts: "谁关心你的初版呢？" and "你是不是应该先实测，然后再按这个口径修改呢?"

Never salvage a strawman comparison by changing the legend. Measure the unmodified production baseline on identical hardware with ablation separating limit relaxations from architectural gains—or drop the comparison bar and report absolute measured limits.

### Multi-path branches jammed into paragraphs and code archaeology inline

An RFC packed Path A and Path B comparisons into a single prose paragraph and dropped source line numbers (`muxer.rs:404-425`) and session rebuttals ("为何不再需要改 X", "严禁复用全局调试配置") directly into architecture prose. Verdicts: "这种路径 A 和路径 B 能更明显一点吗？挤在同一段有点难以阅读吧？" and "这个你读得懂？我怎么看不懂？"

Explain the model first (who connects to whom, how isolation and authority work) in positive steady-state prose, break parallel paths into indented sub-bullets or tables, and move file/line citations to an end-of-doc References section. When fixing one spot, sweep every sibling document and diagram for the same pattern.

### Rebutting an idea that only existed in the session

From an architecture doc:

> 数据面本身没有 /api 特殊规则，也不需要 /api -> /dsh-api -> /api 路径改写。

Verdict: "没有上下文的内容." The sentence argues with a design considered during the session. The doc describes the routing that exists; this sentence goes.

Copy for a demo page mentioned 生产环境 because the conversation had; the verdict was "你的文案不用涉及我们的对话上下文." Write about what the page shows.

### Measurement scope written as a list of non-conclusions

From a page-load latency report. The user flagged every sentence:

> 这是少量现场样本，不是 P95 或性能 SLO。
> 这些数字不能直接当作页面 JS 或渲染耗时。
> 现有证据没有证明存在数秒的"结果已到前端但页面迟迟不更新"；也没有进行主线程性能剖析，不能据此宣称前端渲染完全没有问题。
> 未修改这些配置，未删除 Harness 或已有 Session。本轮补充观测创建了 6 个空 Session，没有发送 prompt，因此不包含模型推理、首 token 或完整回答耗时。
> 因此不能把浏览器 TTFB 全部归给 Bosun handler。后端日志与浏览器来自不同时钟，以下只做关联和阶段定位，不将跨端时间差当精密测量。
> Customs 关联属于多条件交叉匹配，不能描述为贯通同一 RequestId 的完整分布式 trace。

Verdict: "没有人会拿这个来攻击你." Each sentence tells the reader what not to conclude or what the author did not touch. Define what the numbers are, once, and stop:

> 样本：6 次空 Session 初始化，未发送 prompt。
> 耗时从打开页面算到会话可输入，包含调度和状态读取。
> 后端阶段取自 Bosun 日志，按时间与浏览器请求关联。

### A setting that matters, written as a caveat

> 数据测于 `0–1` 配置，改成 `1–1` 后还没复测。

Verdict: defensive. When the configuration matters to the numbers, it is part of the sample definition:

> 配置：最小实例 0、最大实例 1。

### Observations presented as capability or root-cause conclusions

A measurement report divided 7-day completed tasks by total time and labeled it "预热吞吐" ("吞吐是这么算的？"); a DB load estimate answered with SQL latency budgets while calling other regions "暂有余量" ("负载呢"); a troubleshooting reply treated a log warning or an external report's "拒收" claim as confirmed root cause before checking the actual code branch or raw HTTP response.

State the observed metric or raw response with its sample definition and conditions first (completion rate over idle-inclusive wall time, SQL duration vs. CPU/IO utilization, external report claim vs. raw `HTTP 200 / returnCode=1101`). Keep conclusions within what those observations establish, and name the missing measurement or check directly.

### Micro-polishing loops blind to macro and adversarial defects

A 6-doc RFC suite passed 9 rounds of prose-only cold reads and `lint.py` (fixing casing like `ZeroProxy` → `zeroproxy`, unit conversions, and typos), yet still shipped with diagram-less dense mechanism sections, 200+ bloated table cells, missing site navigation entries, and cross-team alignment loopholes (unbounded `syscalls` passthrough, a 3× oversized quota example that exposed an unannounced roadmap, missing hot-path contracts, and an unexplained P95 latency spike). Verdicts: "为什么我还能找到这么多问题呢？在 writing skill 完美审过之后？" and "而且后期感觉都在抓一些细节，大的地方就看不见了."

Always run **Stage A (adversarial stakeholder red-team + section-by-section diagram/table density + rendered desktop/mobile visual QA)** before **Stage B (structural lint + at most 1–2 micro prose passes)**. Never run 5+ repetitive prose-polishing loops.

### Opening conclusion destroyed by nested parentheses and backtick zebra-striping

To satisfy "expand every acronym on first use," an RFC jammed full Chinese/English expansions in nested parentheses plus backticked ordinary component names and numbers into a single 6-line opening conclusion paragraph. Verdict: "这段话什么问题？我读不下去."

Keep opening conclusions to 2–4 short scannable bullets using plain short names; move acronym expansions into a collapsible glossary or first detailed body section, eliminate nested parentheses in prose, and reserve backticks for literal paths, fields, APIs, config keys, and code.

### Dense mechanism sections with no diagrams and bloated table cells

An architecture RFC left multiple consecutive sections (connection isolation, host guardrails, rolling upgrade sequence, self-heal state reconciliation) as pure prose walls and packed 150–250-character multi-clause paragraphs into narrow table cells. Verdicts: "为什么 2.2 节没图？" and "还有，这种你不觉得难受吗？"

Audit diagram coverage section-by-section before finishing: any section carrying multi-hop topology, async sequences, state machines, or >=3-way trade-offs needs a single-concept diagram. Keep table cells brief and scannable; move multi-step explanations into indented sub-bullets or dedicated subsections.

### Diagrams and pages passing automated finalize while failing visual QA

Architecture diagrams and charts passed `archify finalize` (0 overlaps/crossovers) while rendering floating concept boxes instead of physical host/VM boundaries, misused `database` icons generating bogus purple storage legends, 20–35% right-side dead voids, missing zero-baseline axes, disconnected frame borders, and clipped mobile 390px topbars. Verdicts: "图太抽象," "统计图看不懂," "框边和文字很割裂," and "为什么 31 号图有这么多问题？"

Automated `finalize` and `lint.py` exit codes are prerequisites, never visual sign-off. Inspect actual rendered desktop (`~1280px`) and mobile (`~390px`) captures (via a Visual QA pass) for diagram domain semantics, chart axes/legends, table width, contrast, and responsive layout before delivering.

### Terms and change scope stated without purpose or trigger condition

A config change asked whether to replace a `PID` without explaining where it is used; a wrap-up listed `testenv` changes without saying what `testenv` is; a change-impact note summarized extra RPCs as "有限速的冷创建、重建" and missed template-hit creates. Verdicts: "先说明用途，然后我来判断", "啥意思，详细解释下 testenv", and "有限速的冷创建、重建：这个是指啥？"

On first mention of a domain term, tool, or config field, state its business purpose and the concrete trigger condition that defines what is affected, then use the short name.

## Part 2: Document shapes and copy craft

### Report the user must act on

A startup-latency report listed every step in one table and a long narrative. Verdicts: "格式专业一点啊，我看不懂哪里耗时有异常了，要按大类、小类分细致" and then "写得太详细了，你要分成 2 个文档，一个文档写明白给我看（纯表格描述清楚），一个文档保存详细分析数据."

The summary document is tables grouped by owner, then step, with the anomaly called out in its own column:

| 归属 | 步骤 | 中位数 | 异常 |
| --- | --- | ---: | --- |
| Harness 容器侧 | Node 启动到监听 | 544 ms | |
| Harness 容器侧 | 运行时加载 | 1232 ms | 导入 Pi SDK 阻塞事件循环 |
| Cube 侧 | 加载完成后探测命中 | 435 ms | |

The second document keeps per-run data and method, linked from the summary.

### Research report

A study of an upstream project ended in a list of borrowable items; the user accepted most and struck one with "这个不需要." Numbered, independent recommendations let the reader decide item by item.

A study of credential injection drifted to the agent's own redesign. Verdict: "这个跟凭证注入没太大关系了." Another rested on a stale local checkout: "你更新下本地的." Answer the question asked, from current primary sources.

### Runbook ordered by component instead of execution order

A rollout checklist grouped all database changes together, mixing pre-deploy migrations with post-deploy column drops, and wrapped simple checks in complex shell functions and `jq`. Verdicts: "db 变更发布前和发布后的写到一起了，我希望按执行顺序编排" and "好复杂，能不能简单易懂的 curl."

Order runbooks by execution phase (pre-deploy, deploy, post-deploy, verify), placing each SQL or command at the exact step where the operator runs it, with direct runnable commands and pass/stop criteria inline. For narrative test summaries, connect rule, test, observation, and conclusion in prose with links to raw evidence instead of forcing the reader to piece together a matrix of evidence IDs ("你这么写不像人读的").

### Customer report turned into an assistance request

Asked to write a report for a customer after investigating a failure, the draft asked the customer to cross-check two requests on their side. Verdict: "？客户给你核对？我只是让你给个报告给客户."

A status report states observed facts, verified conclusions, and next checks owned by our side. Only ask the recipient to take action or supply data when the user asked for an assistance request.

### Ticket for another team

The request was a 技术需求 for a colleague with no background: "平铺直叙，不要写得对方已经了解上下文一样，也不要防御性措辞." A later version was plain text run together, and the verdict was "用 markdown 呀，现在感觉文字都挤在一起了." A ticket that works:

```markdown
## 背景
<当前行为与它带来的问题，用事实陈述，读者无需了解前情>

## 目标
<要支持的能力，一两句>

## 范围
- <要做的项>

## 验收
- <可检查的结果>
```

### Status summary written as a diary

A weekly progress summary went day by day with exact dates. Verdict: "有点流水账，不要太明确日期." Organize by capability: what progressed, where it stands, what remains, with the period stated once at the top.

### Code review findings

Three reviews ended in the same requests: "格式按照 [标题] - 代码路径：相对仓库根目录的路径 - 现象： - 推荐修复方向：", "改成 markdown 格式，且代码路径改成相对路径", and, after a plain-text list, "？给我 markdown 就行." Follow-ups asked "都是本次变更引入的吗" and "其它没有存量风险了吗", which the 来源 line answers up front.

### API field description

> 用于持久化会话的 Session Space ID。
> 入参限制：启用时需填写，长度为 1–128 字符。
> 空字符串表示移除 Session Space 配置。仅需提供 SessionSpaceId，后台自动获取和维护临时凭据。

Verdict: "太长了," at most ten characters or so:

> 用于持久化会话的 Session Space ID

### Product copy

A customer-facing CAPI description:

> AK；启用时由服务校验必填、非空白且不含 NUL。

Verdict: "你别在 capi 的 description 里面写什么服务端校验吧？……这个是给客户看的啊." A rewrite that listed the filling rules instead was still too long. The description names the field; required-ness and value limits belong in the constraint attributes:

> 腾讯云访问密钥 ID

Quick start help text that explained the mechanism:

> 仅挂载已勾选的能力，最多 32 个 Skill 和 16 个 MCP Server。Skill 在实例启动时从 Git 的固定 commit 获取；MCP Server 的凭据直接送入实例，不在查询结果中返回。

Verdict: "这种说明性文档，涉及具体实现的，都去掉." The same page had a step subtitle 都可以跳过，之后通过修改配置补充 and a 下一步 card, both judged unnecessary, and "quick start 要有专业性." Keep the limit the user must respect and drop the rest.

Harness cards introduced each project by its features. Verdict: "每个 harness 的简短介绍应当从他们本身的 github 仓库中来，而不是特性." The card now carries the project's own definition, translated:

> 可在任意环境运行、从多种入口访问的 Agent Harness：支持无限长的对话，能从内外部的严重故障中恢复，并允许多人共同引导同一组 Agent。

An article title, 如何设计一套 Agent 底座，让 DeepSeek Harness 跑得更经济、更省心？, drew two objections: it did not lead with DeepSeek Harness, and it "天然把 dsh 放到生产可用的服务角色了" while the project was a developer preview. Narration for a deployment demo was judged "语气太居高临下了" and reminded that "这就是一段演示视频，不是生产可用的." Name the subject first and describe what the demo shows.
