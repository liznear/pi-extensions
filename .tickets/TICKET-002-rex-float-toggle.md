# 用可点击的 widget 在 pi 里切换 Rex 浮动层（原型）

status: done
depends_on: []

## Completion Criteria

- [x] 在 Rex 中运行 pi 时，`/rex-demo` 在当前 tab 创建 3 个隐藏的浮动层，并在编辑器上方渲染一排 chip。
- [x] 点击 chip 调用 Rex API 显示对应浮动层，再点一次最小化；键盘路径 `/rex-toggle <name>` 等价。
- [x] 用注入的鼠标事件做端到端验证：点击后 `session.view` 中 layer state 在 normal 与 minimized 之间切换。
- [x] `bun run verify` 通过。

## Notes

`rex-float/index.ts`：`ctx.ui.setWidget` 放一个自定义 Component，`handleMouse` 收到 `press` 时认领事件、`click` 时调用
`rex api call session.set_layer_state`（normal / minimized）。浮动层建在 pi 所在的 tab 里，不动原有布局。

端到端（一次性 Rex session 中真实启动 pi，用 `rex block.event` 注入鼠标 press/release）：9 个断言全部通过，
包括快速连点同一个 chip 两次（显示 → 隐藏）。`bun run verify` 通过，365 个测试。

实现中确认的约束：

- 点击只在 pi 的全屏 TUI 模式（默认 `tuiMode`）下有效。
- 组件必须在 `press` 时就认领事件，否则 500ms 内的第二次点击会被 pi-tui 当成双击选词吞掉。
- chip 只用 ASCII：`●` 这类宽度不确定的字符会让屏幕列和 pi 的列对不上，点击会错位。
- repo 里的 pi 类型包是 0.84.4，运行时是 1.10.0，鼠标事件类型用结构化本地类型兼容两者；已另用 1.10.0 的类型校验通过。

未做：浮动层状态只在内存里（`/reload` 后 chip 消失，Rex 里的层还在）；所有浮动层共用同一位置，同时显示会重叠；
没有真实 subagent 的启动与结果回收；chip 不显示运行中 / 等待输入 / 完成等状态。

后续：这个原型已经并入 `rex-team/`（见 TICKET-003），`rex-float/index.ts` 不再存在。
