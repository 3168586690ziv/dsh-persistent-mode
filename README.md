# 持久模式（Persistent mode）

给 DSH 里的**每一个模型**增加一档「持久」推理档位。它不是一句提示词，而是 Agent 循环层的真实机制：模型想收工但没通过完成校验时，插件会把它拉回同一回合继续干活。

> Persistent mode for DeepSeek Harness (DSH): adds a `持久` (persistent) reasoning tier to every model. It enforces same-turn continuation, a completion protocol with mandatory audit after real work, and an anti-idle guard where only productive actions (file writes/edits, commands, new deliverables) count as progress — read-only checks never do. See the sections below for usage and limits.

## 特性

- **同轮自动续跑**：模型想结束回合时，如果没有通过完成声明，插件会在同一个回合里用 `agent.steer()` 把任务拉回来继续对照目标工作。
- **真实完成协议**：模型必须通过 `persistent_finish` 工具申报结果（`completed` / `blocked` / `need_user_input`）并写明验证依据。
- **强制自检**：本轮有实际产出（写/改文件、执行命令、交付新成果等）的任务，第一次申报完成后还会被要求做一轮独立挑刺自检；自检结束再次确认才会放行。纯问答、纯读取不强制多跑自检，省一轮开销。
- **无进展保护（防查岗空转）**：只有**成功的实质产出**才算进展——写/改文件、执行命令、新交付等；纯读取、搜索、状态查询、待办/时间线更新、回复消息等检查或汇报动作不算，失败的写入/命令也不算。连续 3 次停止且期间没有实质产出时，先发一次「无进展警告」要求它要么动手、要么申报完成/阻塞；再不行就自动暂停续跑，不空转烧资源。
- **不设 token / 轮次预算**：不会按轮数或 token 数截断；只使用当前模型和套餐自身的额度。
- **不污染默认档位**：选择「持久」只写入当前会话的选择记录；不会改动新会话的默认模型或默认推理强度。
- **不破坏回合折叠**：自动续跑/自检提醒以 `source.kind="persistent-mode"` 的上下文通知（notice）注入，不会在会话里伪装成“中途用户输入”，因此回合完成后 DSH 仍能按你的聊天设置正常折叠工作过程（配合「收起后显示的回复：仅最终回答」即可只留最终回答）。
- **状态可恢复**：完成/自检/进展状态以会话日志为事实来源，在插件热重载、Host 恢复或会话恢复时从 durable 事件重建当轮状态，不会因重载丢掉已通过的完成声明或正在进行的自检轮。通过校验后又做了新的实质改动，会自动视为尚未验收，需要重新申报并再过一轮自检。

## 开启方式

在聊天输入框的模型菜单里：

1. 打开**推理强度**，选择**持久**（列在原有档位最后，对全部模型生效）。
2. 或在模型菜单根层点**持久模式**，在详情面板里打开开关。

关闭：选回任意其他推理强度档位，或在「持久模式」面板里关闭开关。切回其他档位时，如果当前模型有默认档位就恢复该档位，否则回到模型提供方的默认行为。

注意：在模型菜单里**切换模型**时，界面提交的新选择不带推理档位，持久模式会随之关闭，需要重新选一次「持久」。多模型对比时请留意。

## 「持久」档位底层做了什么

- 模型目录里为每个模型追加 `persistent`（显示名「持久」）推理档位；
- 提交请求前，插件把它映射为该模型**原生支持的最高推理强度**（例如 `max` / `xhigh` / `high` / `medium` …），绝不会把 `persistent` 这个不存在的档位名发给模型接口；没有推理档位的模型则按提供方默认行为请求，持久逻辑仍然生效；
- 开启期间每一步都会注入持久模式工作准则与完成协议（系统提示词段落，随档位关闭自动撤下），包含「拒绝空转、达成验收就收尾」的要求；
- 回合即将结束时监听 `agent/turn-stopping`，未通过完成校验就注入续跑指令，在同一回合内继续下一步；用户点停止（取消回合）不会触发续跑；
- 按**成功的**工具结果判断实质产出（`tools/result`，`isError` 为真不计）；写改文件、执行命令、创建交付等工具成功后才算进展；只读检查/搜索/计划/汇报类工具永远不计；
- 每轮开始（`turn/start`）重置本轮状态；插件加载或新建/恢复代理时，从 `session.readEvents()` 重放当前轮的 durable 事件（`turn/start`、`assistant/message`、`tool/call`、`tool/ptc-dispatch`、`tool/result`）恢复 `accepted` / 自检轮 / 已成功产出等状态。
- 接受完成声明之后如果又出现成功的实质产出，该声明自动失效并重置自检次数，必须重新申报并重新自检。

## 配置

在插件行的 `config` 里可调（默认值即当前安装值）：

```yaml
auditRounds: 1   # 有实质产出的任务在申报完成后需要几轮自检；0 关闭强制自检
stallLimit: 3    # 连续多少次停止都没有实质产出后暂停自动续跑；0 表示不设无进展保护
```

## 限制与说明

- 仍受模型提供方的速率限制、套餐额度与账户余额约束；「不设预算」指插件不设上限，不代表免费。
- 自检轮和续跑由同一个模型完成，不是独立的第二模型评审；它依靠强制重新核对、重跑测试与挑刺提示来提高完成质量。
- 若模型完全不调用 `persistent_finish`、只重复读取/检查/搜索或只回复文字，连续 3 次停止无实质产出后会自动暂停续跑（不会无限查岗）；用户再发一条消息或切一次档位即可重置。若它持续做实质改动却永不收尾，插件不会强行打断（持久模式有意不设轮次/token 上限），需要的话可手动点停止或调小 `stallLimit` 之外的保护。
- 只读检查、搜索、状态查询、待办/时间线更新、发消息汇报不算实质产出；写改文件、执行命令（pwsh/bash）、创建新交付等才算。若任务本身就是纯查询问答，模型只需正常回答并调用 `persistent_finish` 即可收尾。
- 插件只修改当前进程内的 `llm` 服务方法（模型目录 / 校验 / 请求准备）和默认档位保存方法，并在卸载/停用时原样恢复；不修改任何模型权重、不替换适配器、不向外发请求。
- 依赖 DSH 0.4.x 内部接口（`agent/turn-stopping`、`llm.prepareCall` 等）；升级 DSH 大版本后需重新验证。适配版本：DSH 0.4.1-alpha.2（`engines.dsh: ^0.4.1-alpha.2`）。

## 开发与测试

测试仅依赖 Node.js 内置模块，不需要启动 DSH 或联网：

```bash
node tests/host-smoke.mjs
node tests/client-smoke.mjs
# 或者
npm test
```

## 已验证（2027-01-02，DSH 0.4.1-alpha.2，desktop）

- Host 全量逻辑测试与 Client 冒烟测试全部通过（`tests/host-smoke.mjs`、`tests/client-smoke.mjs`）。
- 安装返回 applied，插件行 `include:persistent-mode` 为 active；三个客户端插槽（composer.dock、model.options、model.pane）均已激活。
- `list_subagent_models` 实测返回 minimax-cn/DeepSeek-Flash 的档位含 `persistent — 持久`，证明目录注入生效。
- 用 `reasoning_effort: persistent` 派出的真实子代理会话日志确认：`model/selection` 记录 persistent；实际请求头映射为 `reasoningEffort: "high"`（该模型可用最高档）；系统提示成功写入持久准则；同一回合内第 4 步首次调用 `persistent_finish` 触发自检轮，第 5 步重新复检文件，第 6 步再次调用 `persistent_finish` 后才被接受，回合正常结束。
- v2 再测：纯读取的持久子代理一次 `persistent_finish` 即通过、未触发自检；非持久会话调用 `persistent_finish` 返回 `phase: inactive`，不会产生副作用。
- v3 再测：持久子代理用 `write` 创建文件成功后首次 `persistent_finish` 返回 `phase: audit_required`，自检轮复读并核对字节/哈希后第二次申报才返回 `accepted`，证明 `tools/result` 成功计数在 PTC 模式下真实生效。

## 更新记录

- 2027-01-02 v2：修复「纯检查被当成有进展」的漏洞——按实质产出判定进展，连续 `stallLimit`（默认 3）次无实质产出暂停；自检触发条件改为「本轮有实质产出」；新增「拒绝空转」准则；「持久」选择不再覆盖默认档位；补充 `send_message` 为非实质产出；`engines.dsh` 收紧到 `^0.4.1-alpha.2`。
- 2027-01-02 v3：实质产出改为只认**成功**的 `tools/result`（失败的写入/命令不再重置无进展计数，也不能绕过自检）；`tools/result` 监听改为两参 `(exec, result)` 严格判定 `result.isError`；测试桩与用例同步更新；状态条文案改为「无进展自动暂停」。
- 2027-01-02 v1.2.0（v4）：新增从会话日志重建当轮状态（热重载/恢复不再丢 accepted 与自检状态，修复重载后误发无进展警告、可能跳过自检的问题）；新增「accepted 后又有新产出 → 自动失效并重新要求自检」；Host 测试新增 4 组状态恢复回归用例。
- 2027-01-02 v1.3.0（v5）：自动续跑/自检提醒改为 `source: { kind: "persistent-mode", form: "notice", summary }`，不再被 DSH Chat 当作中途用户输入（`hasInterleavedInput`），修复使用持久模式时整个回合过程强制展开、结束后不折叠的问题；新提醒在界面中显示为上下文通知而非用户气泡。