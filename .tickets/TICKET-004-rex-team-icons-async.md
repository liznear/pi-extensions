# rex-team 第二轮：状态图标、默认异步、每队一个浮动层

status: done
depends_on: ["TICKET-003"]

## Completion Criteria

- [x] 列表用图标表示状态（○ starting、● running、⚠ needs input、✔ done、✖ failed、✕ closed），`needs input` / `failed` 仍带说明文字。
- [x] `rex_team` 默认不阻塞：启动后立即返回；该批 agent 全部完成后，结果作为后续消息送回会话并触发新一轮。`wait: true` 仍可同步等待。新增 `rex_team_status` 随时查询。
- [x] 同一次 `rex_team` 启动的 agent 在同一个浮动层里上下排列，隐藏时 Rex 只显示一个最小化指示条；点击任意一行显示或隐藏整队。
- [x] 端到端验证通过：异步返回、后续消息送达、单层多 pane、点击切换、关闭清理。
- [x] `bun run verify` 通过，并用 pi 1.10.0 的类型校验通过。

## Notes

- 图标按用户反馈定为一套符号：`○` 启动中、`●` 运行中、`⌛` 等待输入、`✔` 完成、`❌` 失败、`■` 已关闭。用户的字体（Ioskeley Mono）把它们都画成 2 格宽，所以图标后固定两个空格即可对齐；正文字体里的 `!` `?` `-` 只有 1 格宽、显得偏细，所以不用。用户不要 emoji。
- 第二个及之后的 agent 用 `session.new_split` 接在前一个 pane 下面，ratio 取 `k/(k+1)` 保持等高；首个 agent 用 `session.new_layer`，创建后立刻最小化。
- 结果回送用 `pi.sendMessage({ customType: "rex-team", … }, { triggerTurn: true, deliverAs: "followUp" })`；repo 里的旧类型把它定义为返回 void，所以用 `Promise.resolve` 包了一层再 `.catch`。
- 关闭改为按 agent 调 `block.close`，层里的 pane 关完后层自行消失。
- 端到端（真实流程，0 失败）：主 agent 在子 agent 启动 9 秒后就结束了自己的回合，比子 agent 全部完成早 14 秒；两者完成的同一时刻主 agent 被后续消息唤醒并汇报结果。
- 截图里的悬浮条是 Rex 对「已最小化浮动层」的原生指示器，扩展去不掉；现在每队最多一个。要完全没有只能用 detach（pane 不属于任何窗口），代价是关闭 tab 后 agent 仍在后台运行，本轮没有采用。

未做：agent 状态只在内存里（`/reload` 后列表消失，Rex 里的 pane 还在）；多个队伍共用同一位置，同时显示会重叠；`needs input` 只反映 pi 自己上报的阻塞，不包含子 agent 在等某个工具。
