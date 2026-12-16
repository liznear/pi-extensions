# rex-team 第三轮：agent 之间通过 pi-intercom 互通

status: done
depends_on: ["TICKET-004"]

## Completion Criteria

- [x] 每个 agent 启动时，任务说明里附带全队的 intercom 地址表（自己的地址、主 agent 的地址、队友的地址）。
- [x] `rex_team` 的返回和 `rex_team_status` 里列出每个 agent 的 intercom 会话 ID，主 agent 可以据此给 agent 追加指示或提问。
- [x] SKILL.md 说明三种用法：`send` 追加指示、`ask` 提问（会阻塞）、agent 之间互通。
- [x] 端到端验证通过：两个 worktree 里的 agent 通过 intercom 互相问答拿到结果；主 agent 通过 intercom 向 agent 提问并拿到回答。
- [x] `bun run verify` 通过，并用 pi 1.10.0 的类型校验通过。

## Notes

- 地址表由 `team.ts` 的 `teamNote` 生成，附在每个 agent 任务说明的末尾；启动前先生成全队地址，所以每个人都能拿到完整名单。
- 主 agent 的地址用 `ctx.sessionManager.getSessionId()` 取：pi 进程自身的环境里没有 `PI_SESSION_ID`，它只注入给 bash 工具的子进程。
- 主 agent 按 repo 约定是 `pi -ne -e <repo>` 启动的，`-ne` 会关掉用户配置的包，所以主 agent 默认没有 intercom，需要显式加 `-e <pi-intercom 包目录>`。子 agent 用默认配置启动，自带 intercom。
- 端到端（真实流程，0 失败）：hello-a 只能通过 intercom 向 hello-b 问到暗号才能完成任务，结果正确；两个会话文件里都有地址表和主 agent 的地址；主 agent 用 intercom 向 hello-a 提问并拿到回答。
- demo tab 用 `pi -ne -e <repo> -e <pi-intercom>` 启动，并且是正常会话（不是 `--no-session`），这样 agent 才能反向找到主 agent。

未做：agent 给主 agent 发 intercom 消息会触发主 agent 的新一轮，地址表里已提示 agent 只在需要时联系主 agent，最终回答由工具自动收集；没有限制 agent 之间互发的频率。
