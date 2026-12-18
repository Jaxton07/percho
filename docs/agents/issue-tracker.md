# 本地议题约定

技能说“发布到议题跟踪器”时，写到已忽略的 `.scratch/<feature-slug>/`，不用 GitHub Issues。规格放 `spec.md`；实施议题每票一个 `issues/NN-<slug>.md`，从 `01` 编号。状态写在票头的 `Status:` 行；讨论追加在 `## Comments`。

## 普通议题的状态

| Status | 何时用 |
|---|---|
| `needs-triage` | 待评估 |
| `needs-info` | 缺少报告者提供的信息 |
| `ready-for-agent` | 已明确，可交给 agent 独立实施 |
| `ready-for-human` | 需要人工实施 |
| `wontfix` | 不处理 |

## 仅 Wayfinder 使用

`map.md` 放已定决策和待解问题。子票仍在 `issues/`，但使用另一套状态：`Type:` 为 `research` / `prototype` / `grilling` / `task`；`Blocked by:` 列前置票号。前置票全部 `resolved` 后，优先选编号最小的未认领票；动手前置 `Status: claimed`。解决后填 `## Answer`，置 `resolved`，把结论和票据链接写回 `map.md`。
