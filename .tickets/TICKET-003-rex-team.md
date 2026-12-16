# rex-team：用 skill + tool 组建 Rex 子 agent 团队（竖向状态列表，可选 worktree）

status: done
depends_on: ["TICKET-002"]

## Completion Criteria

- [x] `/rex-team <goal>` 可用：它是 prompt template，指引模型加载 `rex-team` skill，skill 再指引模型调用 `rex_team` 工具。
- [x] `rex_team` 工具在当前 tab 的浮动层里为每个 agent 启动一个交互式 pi，`worktree` 参数决定是否为每个 agent 创建独立 git worktree，默认创建。
- [x] widget 以竖向列表展示每个 agent 及其状态（starting / running / needs input / done / failed / closed），状态来自 Rex 收到的 pi 状态上报，点击一行显示或隐藏对应浮动层。
- [x] 工具默认等待全部 agent 完成并返回各自的最终回答；`rex_team_close` 关闭浮动层并移除 worktree（保留分支）。
- [x] 端到端验证通过：真实启动子 agent，状态依次变化，结果正确，worktree 已创建并在关闭时移除。
- [x] `bun run verify` 通过，并用 pi 1.10.0 的类型校验通过。

## Notes

文件：`rex-team/index.ts`（工具、轮询、worktree、widget、命令）、`rex-team/team.ts`（纯函数）、`rex-team/index.test.ts`、
`rex-team/skills/rex-team/SKILL.md`、`rex-team/prompts/rex-team.md`。package.json 的 `pi` 清单里注册了扩展、skills、prompts。

设计决定：

- `/rex-team` 是 prompt template，skill 放在 package 的 `skills` 下；`pi -ne -e <repo>` 会一并发现两者（端到端里补全列表可见，主 agent 读的就是 repo 里的 SKILL.md）。
- 子 agent 是交互式 pi，带初始消息启动，跑完后保持打开，用户可以点开浮动层介入。状态 `needs input` 对应 pi 上报的 `blocked`。
- `worktree` 默认 true：从 HEAD 建分支 `rex-team/<name>`，目录 `~/.rex-team/worktrees/<repo>/<name>`，worktree 里的 pi 带 `--approve`。
- 子 agent 的会话写到临时目录（`--session-dir` + `--session-id`），不进入用户的 `/resume` 列表；最终回答取会话文件最后一条 assistant 消息。
- skill 要求主 agent 汇报后保留 pane，用户要求时才 `rex_team_close`（第一版写成跑完就关，端到端发现用户来不及看）。

验证：`bun run verify` 通过（376 个测试）；端到端用真实的 `/rex-team` 流程跑出 0 个失败检查，包括点击行显示/隐藏、
`/rex-close all` 移除 worktree 并保留分支。

过程中修掉的真问题：模板占位符应为 `$@`（`${@}` 不会被替换，目标文字会丢）；见上文的自动关闭。

未做：工具等待期间主 agent 处于阻塞，没有异步模式；agent 状态只在内存里（`/reload` 后列表消失，Rex 里的 pane 还在）；
所有 pane 共用同一位置，同时显示两个会重叠；chip 不显示进度，只有状态。
