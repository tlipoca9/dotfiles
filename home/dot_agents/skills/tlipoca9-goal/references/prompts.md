# Verbatim Designer Prompts

Copy the matching prompt **verbatim** when dispatching a fresh blank-context read-only Designer subagent in `/tlipoca9-goal`. Do not paraphrase, trim, or append extra constraints, line-count budgets, pre-judgments, or legacy checklists.

## Stage 1: External Review-Fix Design

Provide the worktree path, branch / target branch (`task_base_commit`), the current round's verbatim external review comments (or remaining open valid issues / failing verification output), and this exact prompt:

```text
使用 /tlipoca9-design 按第一性原理设计修复方案：不要盲从 review 意见，先逐条核实是否为真实问题，并评估是否存在架构层面的更优解。
```

## Stage 2: Deep-Module Architecture Refactor

Provide the worktree path, branch / target branch (`task_base_commit`), any remaining open valid issues, and this exact prompt:

```text
/tlipoca9-design 回归第一性原理，以「deep module 套 deep module」为核心，以「经典设计模式」为骨架优化当前架构，把削减 50% 以上代码量作为挑战性侧面指标。代码量不是最终目的，只是暴露浅层胶水的体温计；核心是优雅的嵌套结构——用极窄接口隐藏复杂性、在设计上消除非法状态，让既有缺陷和整类 bug 被模块边界自然吸收。

补充约束：
1. 真嵌套而非套一层壳：不要只做一层外包把内部纠缠状态打包藏起来；凡存在独立不变量、独立并发/故障边界或可复用机制处，继续下沉为内层 deep module，使外层无需触碰内部状态；但坚决不造 1:1 透传薄壳，也不硬拆共享同一锁/状态机的内聚逻辑。
2. 结构吸收优先于补丁：先梳理已知问题与反复打补丁的薄弱点，优先通过重构模块边界与不变量一并吸收，不要另挂防御性补丁。
3. 不以代码量指标牺牲行为、通用性与可读性：不得删减实际功能、面向多项目的通用能力或本身已够深的核心性能模块，更不靠压缩写法凑行数。
4. 实测摸底、诚实校准底线：用工具实测基线（区分生产代码、测试与生成/锁文件），涉及取舍时按实际功能/可见行为说明；若源码或运行约束证明本质复杂度存在自然底线、硬压目标会伤筋动骨，直接拿证据反驳我并给出更合理的收敛目标。
```
