# 持久模式（Persistent mode）

给 DSH 里的**每一个模型**增加一档「持久」推理档位。它不是一句提示词，而是 Agent 循环层的真实机制：模型想收工但没通过完成校验时，插件会在同一回合把它拉回来继续干活，并配有证据校验、复核轮次、无进展保护与硬刹车。

> Persistent mode for DeepSeek Harness (DSH): adds a `持久` reasoning tier to every model. It enforces same-turn continuation, evidence-bound completion claims with confirmation rounds, metadata-first progress classification, and hard continuation/time brakes.

## 特性

- **同轮自动续跑**：模型想结束回合时，如果没有通过完成声明，插件会在同一个回合里用 `agent.steer()` 把任务拉回来继续对照目标工作。续跑/警告/收尾提醒以 `source.kind="persistent-mode"` 的上下文通知（notice）注入，不会被 DSH Chat 当作“中途用户输入”，回合结束后仍能正常折叠过程。
- **证据绑定完成协议**：模型通过 `persistent_finish` 申报 `completed` / `blocked` / `need_user_input`。只要本轮有成功的实质工具动作，`completed` 必须附带 `evidence` 数组，逐条引用本轮真实成功执行过的动作（`tool` 真实工具名、`target` 能对上实际参数、`result` 实测结果）且至少一条能对上插件记录的行动；对不上会返回 `evidence-required` 并列出可引用的实测动作。编造没做过的动作过不了这一关。
- **确认/自检轮**：有实质产出、或有实质工具调用失败过的 `completed` 都需要先过一轮自检复核；`blocked` 与 `need_user_input` 也**不再直接放行**，同样要先经过一轮复核（核实阻塞是否真实 / 是否确实必须由用户决定）后二次申报才接受。同一助手消息内连续申报不能绕过。通过校验后又出现新的实质产出，旧验收自动失效并重新要求自检。
- **元数据优先的进展判定**：只把**成功且被判定为实质工具**的调用算进展。判定顺序：配置 `readOnlyTools`（非产出）/ `productiveTools`（产出）→ `ToolDefinition` 上的副作用元数据（`mutates` / `sideEffects` / `destructive` / `readOnly` / `readOnlyHint` / `annotations.readOnlyHint` / `annotations.destructiveHint`）→ 内置已知执行类工具（`write`、`edit`、`apply_patch`、`pwsh`、`bash`、`subagent`、`cua` 等）→ **其余未知工具默认非产出**（包括新增的只读 MCP 工具）。失败调用永不算进展。
- **无进展保护**：连续 `stallLimit`（默认 3）次停止且期间没有任何实质产出时，先发「无进展警告」要求动手或申报完成，再不行就暂停自动续跑。
- **硬刹车**：每回合自动续跑次数上限 `maxContinuations`（默认 60，`0` 关闭），以及墙钟时间上限 `maxMinutes`（默认 **120 分钟**，`0` 关闭）。时间上限不仅在回合结束时检查，也在每条助手消息与每个工具结果后被检查：工具结果到达时若已超时，会先注入一条「时间上限已到，收尾汇报」提醒（`persistent-mode` notice），让模型停止工具调用、用文字向用户总结已完成与剩余事项；只有模型无视提醒继续发起工具调用/工具结果时才调用 `agent.cancel({kind:"hook"})` 强制中止，且取消幂等只触发一次。到期时若正好是普通文字回答则让它自然结束。续跑次数与回合开始时间在热重载/恢复时从日志重建（`turn/start` 的 `time` 与 `source.kind="persistent-mode"` 的 notice 消息），不会因重载清零。
- **不设 token 预算**：不会按 token 数截断；只使用当前模型和套餐自身的额度，另由上面的配置提供轮次/时间保护。
- **不污染默认档位**：选择「持久」只写入当前会话；不会改动新会话默认模型或默认档位。在面板里关闭持久模式时，会恢复开启前记住的推理档位（按会话存于浏览器 localStorage），记不起来时才回退到该模型默认档位（不再硬编码偏好 `high`）。
- **状态可恢复**：完成/自检/进展/已观测动作以会话日志为事实来源，重载或恢复时重放当前回合 durable 事件重建状态。重建失败时保守降级：本回合不再自动续跑，且下一次 `completed` 强制要求至少一轮自检。

## 开启方式

在聊天输入框的模型菜单里：

1. 打开**推理强度**，选择**持久**（对全部模型生效）。
2. 或在模型菜单根层点**持久模式**，在面板里打开开关。

关闭：选回任意其他推理强度档位，或在「持久模式」面板里关闭开关。注意：在模型菜单里**切换模型**时，新选择不带推理档位，持久模式会随之关闭，需要重新选一次「持久」。

## 「持久」档位底层做了什么

- 模型目录里为每个模型追加 `persistent`（显示名「持久」）推理档位；
- 提交请求前，把它映射为真实档位：有 `effortPriority` 配置时按该顺序（从强到弱）取第一个模型支持的档位；否则取**适配器声明顺序中的最后一个真实档位**（DSH 适配器约定由低到高；不再用写死的排名表；未知自定义档位保留；`off`/`none`/`default` 跳过；没有推理档位的模型按提供方默认行为请求）；
- 开启期间每一步注入持久模式准则与完成协议；
- 回合即将结束时监听 `agent/turn-stopping`，未通过校验就注入续跑提醒；用户取消回合时不触发；
- 按 `tools/result` 的成功结果与工具定义元数据判定进展、记录已观测动作；实时路径与日志回放共用同一组 helper，避免两套计数漂移；
- 持久档位在 `/model`、模型菜单和 `list_subagent_models` 中可见；不修改模型权重、不替换适配器。

## 配置

在插件行的 `config` 里可调（默认值即当前安装值）：

```yaml
auditRounds: 1          # 需要复核的申报要做几轮确认；0 关闭复核
stallLimit: 3           # 连续多少次停止没有实质产出后暂停自动续跑；0 关闭
maxContinuations: 60    # 每回合最多自动续跑多少次；0 表示不限
maxMinutes: 120         # 每回合墙钟时间上限（分钟）；0 表示不限
effortPriority: []      # 可选：持久档位对应的真实档位优先级（从强到弱），覆盖适配器顺序
productiveTools: []     # 额外视为实质产出的工具名（例如写入型 MCP 工具）
readOnlyTools: []       # 额外视为非产出的工具名（优先级高于元数据与 productiveTools）
```

## 限制与说明（诚实版）

- **自检/复核仍由同一个模型完成**，不是独立的第二模型或子代理评审。它提高了纪律性、增加了“证据对得上真实动作 + 复跑确认”的门槛，但不能保证结果在客观意义上正确。要更高保证需要外部验证器或独立评审代理（尚未实现）。
- **证据核对的是动作是否真实发生**（工具名与目标对上插件记录的成功调用、result 非空），不校验 result 文本本身的真实性；模型仍可能夸大观测结果。
- **DSH 当前内置工具与 MCP 工具没有只读/副作用元数据**：因此内置执行类工具用一个小名单兜底；**新增的写入型 MCP/第三方工具默认不算产出**，会触发无进展警告且不进入自检触发条件——需要把工具名加入 `productiveTools` 配置才能被当作实质产出（只读工具保持默认即可，不会误算）。若工具定义将来带 `annotations.readOnlyHint` 等元数据，会自动生效。
- **猴补 DSH 内部方法**：插件包装 `llm.resolveModelInfo` / `resolveCallConfig` / `prepareCall` 与 `agentDefaultModel.saveSelection`；若 DSH 大版本改了这些内部接口可能失效（缺方法时会记 warn 跳过而非让调用链崩溃）。还原时只在当前方法仍是本插件包装的情况下恢复；若别的插件后来又在上面包了一层，本插件卸载后会留下一个原样转发的包装层（不破坏调用，但链会变长）。适配版本 DSH 0.4.1-alpha.2。
- **状态依赖 durable 事件字段**：`turn/start`、`assistant/message`、`tool/call`、`tool/ptc-dispatch`、`tool/result`（含 `isError`、`arguments`）。优先读结构化 `meta.phase`，缺失时回退解析输出 JSON 文本；DSH 事件形状变化时重建可能降级到保守模式。
- 持久模式不扩大权限；需要审批的动作照常走审批。仍受模型提供方限速/套餐/余额约束。
- 档位取“适配器列表最后一个”依赖提供方按由弱到强声明；若某适配器顺序不同，用 `effortPriority` 显式指定。
- 通过「推理强度」列表直接选「持久」不会记住开启前档位（仅面板开关会记），关闭时按模型默认档位回退。
- 旧回合中历史遗留的 `source.kind="user"` 续跑消息不会追溯折叠。

## 开发与测试

测试仅依赖 Node.js 内置模块，不需要启动 DSH 或联网：

```bash
node tests/host-smoke.mjs
node tests/client-smoke.mjs
# 或者
npm test
```

仓库包含 GitHub Actions 工作流（`.github/workflows/test.yml`）在推送时运行上述测试。

## 已验证（2027-01-02，DSH 0.4.1-alpha.2，desktop）

- Host 全量逻辑测试与 Client 冒烟测试全部通过（含元数据判定、证据绑定、blocked/need_user_input 复核、硬刹车、档位顺序映射、状态恢复/降级、原档位恢复等用例）。
- 真实持久子代理验证（早前版本）：`write` 成功后首次 `persistent_finish` 进入 `audit_required`、复检后二次申报 `accepted`；自动续跑通知以 `source.kind="persistent-mode", form="notice"` 写入会话日志并真实唤醒下一步；回合可正常折叠。
- v2.0.0 改动后已通过全部单元/冒烟测试并热重载；现场以带 `evidence` 的 `persistent_finish` 走审计流程验证。

## 真实超时取消集成验证（2027-01-02，DSH 0.4.1-alpha.2）

- 临时将配置 `maxMinutes` 调为 0.05（3 秒）后，以 `reasoning_effort: "persistent"` 启动两个真实子代理：一个执行 6 秒 pwsh 命令，一个持续循环执行 2 秒命令。两份会话日志的 `turn/end` 均为 `{"reason":{"kind":"aborted","reason":{"kind":"hook","reason":"persistent-mode: maxMinutes limit reached"}}}`，证明 `agent.cancel({kind:"hook"})` 在真实 DSH 中能中止运行中的持久回合。验证后已把配置恢复为默认 120 并重载。
- 另：在本会话持久模式下临时 3 秒上限也曾真实中断了本会话的助手消息/工具调用（`tool call aborted before dispatch`），同样验证了回合内刹车路径。

## 更新记录

- 2027-01-02 v1.0.0：初始版本：持久档位、同轮续跑、`persistent_finish`、自检轮、默认档位保护。
- 2027-01-02 v1.1.0：无进展计数只认成功的实质 `tools/result`，失败调用不再重置计数或绕过自检。
- 2027-01-02 v1.2.0：从会话日志重建状态；accepted 后新产出自动失效并要求重新自检。
- 2027-01-02 v1.3.0：自动续跑改为 `persistent-mode` notice 上下文，修复回合被钉死展开的问题。
- 2027-01-02 v2.3.0：时间刹车到点后先请求一次收尾汇报（模型可用文字向用户总结再结束），只有继续调工具/无视提醒才 `agent.cancel({kind:"hook"})` 硬中止，取消幂等；修复关闭持久模式时模型无 `defaultEffort` 却选了列表最后一个档位的问题——现在省略档位、回退提供方默认（补客户端测试）；补真实 DSH 超时取消集成验证记录。
- 2027-01-02 v2.2.0：失败过的实质工具尝试也触发 `completed` 自检复核（不再因最终没成功动作而跳过校验）；`maxMinutes` 增加回合内强制刹车（在助手消息与工具结果后检查，超时用 `agent.cancel` 中止运行中的回合）；补对应回归测试与文档。
- 2027-01-02 v2.1.0：修复 `actionTarget` 对字符串参数返回空、`tool/ptc-dispatch` 回放未解析 JSON 字符串 arguments 导致 target 丢失的问题（补回放测试）；`maxMinutes` 默认改为 120 分钟并可从日志恢复 `continuations` 与回合开始时间；新增 `effortPriority` 配置；把 `tests/live-e2e-v2.txt` 纳入仓库。
- 2027-01-02 v2.0.0：元数据优先的进展判定（未知默认非产出 + 可配置覆盖）；`completed` 证据绑定；`blocked` / `need_user_input` 复核轮；每回合续跑次数/时间硬刹车；按适配器顺序选最高档；关闭持久模式恢复开启前原档位；优先读结构化 `meta.phase`；重建失败保守降级；新增 CI 与扩展测试。