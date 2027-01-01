/**
 * Persistent mode host plugin for DeepSeek Harness.
 *
 * Adds a synthetic "持久" (persistent) reasoning effort to every model catalog,
 * maps it to the model's highest real effort advertised by its adapter, and
 * keeps the agent working within the same turn until it declares a verified
 * outcome through `persistent_finish`.
 *
 * Progress classification is metadata-first: explicit side-effect metadata on
 * a ToolDefinition wins; per-plugin config overrides win over metadata; a
 * small built-in list covers DSH actuators whose definitions currently carry
 * no metadata; everything else (including unknown/read-only MCP tools) is
 * treated as non-productive. Failed calls never count as progress.
 */
import { randomUUID } from 'node:crypto'

export const name = 'persistent-mode'
export const inject = ['llm', 'systemPrompt', 'tools', 'agents']

const PERSISTENT_EFFORT_ID = 'persistent'
const TOOL_NAME = 'persistent_finish'
const POLICY_SECTION_ORDER = 550
const DEFAULT_AUDIT_ROUNDS = 1
const DEFAULT_STALL_LIMIT = 3
const DEFAULT_MAX_CONTINUATIONS = 60
const DEFAULT_MAX_MINUTES = 120

const PERSISTENT_EFFORT = Object.freeze({
  id: PERSISTENT_EFFORT_ID,
  name: '持久',
  description: '持久模式：自动续跑、强制自检直到目标真正完成；不设 token 预算上限，底层自动使用该模型可用的最高原生推理强度。',
})

/**
 * DSH built-in actuators that currently ship without read-only/side-effect
 * metadata on their ToolDefinition. Everything not listed here and without
 * explicit metadata (or config override) is treated as non-productive, so new
 * read-only MCP tools cannot silently reset the stall guard.
 */
const BUILTIN_PRODUCTIVE_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'pwsh', 'bash', 'shell', 'terminal',
  'subagent', 'subagent_fork', 'cua', 'computer_use',
  'schedule_create', 'schedule_edit', 'schedule_delete',
])

function isPersistentSelection(selection) {
  return selection !== null && typeof selection === 'object' && selection.reasoningEffort === PERSISTENT_EFFORT_ID
}

/**
 * Pick the model's strongest real effort from the order its adapter advertises
 * (ascending by convention). Unknown custom effort ids are kept rather than
 * skipped by a hard-coded rank table.
 */
function pickRealEffort(info, effortPriority = []) {
  const efforts = info?.reasoning?.efforts
  if (!Array.isArray(efforts)) return undefined
  const candidates = efforts.filter(e => e !== null && typeof e === 'object'
    && typeof e.id === 'string' && e.id.length > 0
    && e.id !== PERSISTENT_EFFORT_ID && e.id !== 'off' && e.id !== 'none' && e.id !== 'default')
  if (candidates.length === 0) return undefined
  // Explicit deployment priority (strongest first) overrides adapter order.
  for (const wanted of effortPriority) {
    if (candidates.some(candidate => candidate.id === wanted)) return wanted
  }
  return candidates[candidates.length - 1].id
}

/**
 * Read optional side-effect metadata from a ToolDefinition. Supports explicit
 * plugin/runtime flags and MCP-style annotations. Returns undefined when the
 * definition carries no usable signal.
 */
function metadataProductivity(definition) {
  if (definition === null || typeof definition !== 'object') return undefined
  if (definition.mutates === true || definition.sideEffects === true || definition.destructive === true) return true
  if (definition.readOnly === true || definition.readOnlyHint === true || definition.mutates === false || definition.sideEffects === false) return false
  const annotations = definition.annotations
  if (annotations !== null && typeof annotations === 'object') {
    if (annotations.readOnlyHint === true) return false
    if (annotations.readOnlyHint === false || annotations.destructiveHint === true) return true
  }
  return undefined
}

function withPersistentEffort(info) {
  if (info === null || typeof info !== 'object') return info
  const reasoning = info.reasoning
  if (reasoning === undefined) {
    return { ...info, reasoning: { efforts: [{ ...PERSISTENT_EFFORT }] } }
  }
  if (!Array.isArray(reasoning.efforts)) return info
  if (reasoning.efforts.some(e => e !== null && typeof e === 'object' && e.id === PERSISTENT_EFFORT_ID)) return info
  return { ...info, reasoning: { ...reasoning, efforts: [...reasoning.efforts, { ...PERSISTENT_EFFORT }] } }
}

function withRealEffort(config, effort) {
  const next = { ...config }
  if (effort === undefined) delete next.reasoningEffort
  else next.reasoningEffort = effort
  return next
}

/** Extract the most meaningful target string from tool arguments for evidence matching. */
function actionTarget(args) {
  if (typeof args === 'string') return args.trim().slice(0, 200)
  if (args === null || typeof args !== 'object') return ''
  for (const key of ['file_path', 'path', 'target', 'file', 'command', 'cmd', 'description', 'query', 'url', 'prompt', 'message', 'name']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim().slice(0, 200)
  }
  try {
    const text = JSON.stringify(args)
    return typeof text === 'string' ? text.slice(0, 200) : ''
  } catch {
    return ''
  }
}

function parseArguments(raw) {
  if (typeof raw !== 'string') return raw
  try { return JSON.parse(raw) } catch { return raw }
}

function finishPhaseOfContent(content) {
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const parsed = JSON.parse(block.text)
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.phase === 'string') return parsed.phase
    } catch {}
  }
  return undefined
}

/** Prefer structured presentation meta; fall back to parsing rendered JSON text. */
function finishPhaseOf(data, content) {
  const meta = data?.meta
  if (meta !== null && typeof meta === 'object' && typeof meta.phase === 'string') return meta.phase
  return finishPhaseOfContent(content)
}

function normalizeTarget(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\\/g, '/').replace(/\s+/g, ' ')
}

function targetBaseName(value) {
  const normalized = normalizeTarget(value)
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

/** Loose match between a claimed evidence target and an actually observed action target. */
function evidenceTargetMatches(claimed, observed) {
  const e = normalizeTarget(claimed)
  const o = normalizeTarget(observed)
  if (e.length === 0) return false
  if (o.length === 0) return true
  if (e.includes(o) || o.includes(e)) return true
  const eb = targetBaseName(e)
  const ob = targetBaseName(o)
  return eb.length > 0 && eb === ob
}

/** Count evidence entries that cite a successful productive action actually observed this turn. */
function evidenceMatches(evidence, observedActions) {
  const items = Array.isArray(evidence) ? evidence : []
  let valid = 0
  let matched = 0
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.tool !== 'string' || item.tool.trim().length === 0) continue
    if (typeof item.target !== 'string') continue
    if (typeof item.result !== 'string' || item.result.trim().length === 0) continue
    valid += 1
    const tool = item.tool.trim().toLowerCase()
    for (const action of observedActions) {
      if (action.tool.toLowerCase() === tool && evidenceTargetMatches(item.target, action.target)) {
        matched += 1
        break
      }
    }
  }
  return { valid, matched }
}

function describeObservedActions(actions) {
  const recent = actions.slice(-8)
  return recent.map((action, index) => (index + 1) + '. ' + action.tool + ' — ' + (action.target.length > 0 ? action.target : '(no explicit target)')).join('\n')
}

function createState() {
  return {
    turn: undefined,
    productiveWorkCount: 0,
    failedProductiveCount: 0,
    observedActions: [],
    turnStartedAt: Date.now(),
    assistantMessages: 0,
    claim: null,
    auditRoundsUsed: 0,
    auditAwaitingMessage: false,
    auditStartedAtMessages: 0,
    auditClaimStatus: null,
    accepted: false,
    stalledOut: false,
    continuations: 0,
    workAtLastStop: 0,
    stallCount: 0,
    lastPhase: 'idle',
    brakePending: false,
    brakeCancelled: false,
    calls: {},
    rebuildFailed: false,
  }
}

function resetTurn(state, turn) {
  state.turn = turn
  state.productiveWorkCount = 0
  state.failedProductiveCount = 0
  state.observedActions = []
  state.turnStartedAt = Date.now()
  state.assistantMessages = 0
  state.claim = null
  state.auditRoundsUsed = 0
  state.auditAwaitingMessage = false
  state.auditStartedAtMessages = 0
  state.auditClaimStatus = null
  state.accepted = false
  state.stalledOut = false
  state.continuations = 0
  state.workAtLastStop = 0
  state.stallCount = 0
  state.lastPhase = 'idle'
  state.brakePending = false
  state.brakeCancelled = false
  state.calls = {}
}

function applyFinishPhase(state, phase) {
  if (phase === 'accepted') {
    state.accepted = true
    state.auditAwaitingMessage = false
    state.lastPhase = 'accepted'
    return
  }
  if (phase === 'audit_required') {
    if (state.auditAwaitingMessage && state.assistantMessages <= state.auditStartedAtMessages) return
    state.auditRoundsUsed += 1
    state.auditStartedAtMessages = state.assistantMessages
    state.auditAwaitingMessage = true
    state.lastPhase = 'audit-required'
  }
}

/** Count one productive result; new work after an acceptance invalidates that acceptance. */
function noteProductive(state) {
  if (state.accepted) {
    state.accepted = false
    state.auditAwaitingMessage = false
    state.auditRoundsUsed = 0
    state.auditStartedAtMessages = 0
    state.auditClaimStatus = null
    state.claim = null
  }
  state.productiveWorkCount += 1
}

/** Record one tool outcome: only successful productive actions count as progress/evidence. */
function recordToolResult(state, name, args, isError, productive) {
  if (name === TOOL_NAME) return
  if (isError) {
    if (productive) state.failedProductiveCount += 1
    return
  }
  if (!productive) return
  noteProductive(state)
  state.observedActions.push({ tool: name, target: actionTarget(args) })
  if (state.observedActions.length > 50) state.observedActions.splice(0, state.observedActions.length - 50)
}

/**
 * Fold one durable session event into per-turn state (rebuild after reload/resume).
 * Uses the same recordToolResult/applyFinishPhase helpers as the live path.
 */
function foldDurable(state, event, isProgress) {
  if (event === null || typeof event !== 'object') return
  const data = event.data
  switch (event.type) {
    case 'turn/start':
      resetTurn(state, data?.turn)
      if (typeof event.time === 'number') state.turnStartedAt = event.time
      return
    case 'user/message': {
      const source = data?.source
      if (source !== null && typeof source === 'object' && source.kind === 'persistent-mode' && source.form === 'notice') {
        state.continuations += 1
      }
      return
    }
    case 'assistant/message':
      state.assistantMessages += 1
      return
    case 'tool/call': {
      if (data !== null && typeof data === 'object' && typeof data.callId === 'string' && typeof data.name === 'string') {
        if (state.calls === undefined) state.calls = {}
        state.calls[data.callId] = { name: data.name, args: parseArguments(data.arguments) }
      }
      return
    }
    case 'tool/ptc-dispatch': {
      if (data === null || typeof data !== 'object') return
      if (data.name === TOOL_NAME) {
        if (data.isError !== true) {
          const phase = finishPhaseOf(data, data.content)
          if (phase !== undefined) applyFinishPhase(state, phase)
        }
      } else {
        const productive = typeof data.name === 'string' && isProgress(data.name)
        recordToolResult(state, data.name, parseArguments(data.arguments), data.isError === true, productive)
      }
      return
    }
    case 'tool/result': {
      const message = data?.message
      if (message === null || typeof message !== 'object') return
      const callId = message.toolCallId
      const call = state.calls !== undefined && callId !== undefined ? state.calls[callId] : undefined
      if (call === undefined) return
      if (call.name === TOOL_NAME) {
        if (message.isError !== true) {
          const phase = finishPhaseOf(message, message.content)
          if (phase !== undefined) applyFinishPhase(state, phase)
        }
      } else {
        const productive = isProgress(call.name)
        recordToolResult(state, call.name, call.args, message.isError === true, productive)
      }
      return
    }
    default:
      return
  }
}

function createAutoMessage(text, summary) {
  // Use a plugin-owned notice source instead of the human "user" source:
  // DSH Chat treats later human inputs in one turn as interleaved input and
  // keeps the whole turn process expanded. A notice still reaches the model
  // but lets completed turns fold normally.
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'persistent-mode', form: 'notice', summary }),
  })
}

const PHASE_SUMMARIES = {
  'auto-continue': '持久模式：自动续跑',
  'no-progress-warning': '持久模式：无进展警告',
  'closing-confirmation': '持久模式：收尾确认',
  'max-minutes': '持久模式：时间上限已到，收尾汇报',
}

export async function apply(ctx, config = {}) {
  const auditRounds = Number.isSafeInteger(config.auditRounds) && config.auditRounds >= 0 ? config.auditRounds : DEFAULT_AUDIT_ROUNDS
  const stallLimit = Number.isSafeInteger(config.stallLimit) && config.stallLimit >= 0 ? config.stallLimit : DEFAULT_STALL_LIMIT
  const maxContinuations = Number.isSafeInteger(config.maxContinuations) && config.maxContinuations >= 0 ? config.maxContinuations : DEFAULT_MAX_CONTINUATIONS
  const maxMinutes = typeof config.maxMinutes === 'number' && Number.isFinite(config.maxMinutes) && config.maxMinutes >= 0 ? config.maxMinutes : DEFAULT_MAX_MINUTES
  const extraProductive = new Set(Array.isArray(config.productiveTools) ? config.productiveTools.filter(name => typeof name === 'string' && name.length > 0) : [])
  const extraReadOnly = new Set(Array.isArray(config.readOnlyTools) ? config.readOnlyTools.filter(name => typeof name === 'string' && name.length > 0) : [])
  const effortPriority = Array.isArray(config.effortPriority) ? config.effortPriority.filter(id => typeof id === 'string' && id.length > 0) : []
  const states = new Map()
  const rebuilding = new Map()
  const rebuildPromises = new Map()
  const stateFor = (agent) => {
    let state = states.get(agent)
    if (state === undefined) {
      state = createState()
      states.set(agent, state)
    }
    return state
  }

  const toolDefinitionFor = (agent, name) => {
    if (ctx.tools === undefined || typeof ctx.tools.getRegistration !== 'function') return undefined
    try { return ctx.tools.getRegistration(name, agent) } catch { return undefined }
  }

  /** Metadata-first productivity classification; unknown tools default to non-productive. */
  const isProgressTool = (agent, name) => {
    if (typeof name !== 'string' || name.length === 0) return false
    if (name === TOOL_NAME || name === 'run_code') return false
    if (extraReadOnly.has(name)) return false
    if (extraProductive.has(name)) return true
    const metadata = metadataProductivity(toolDefinitionFor(agent, name))
    if (metadata !== undefined) return metadata
    return BUILTIN_PRODUCTIVE_TOOLS.has(name)
  }

  /**
   * Wall-clock hard brake enforced inside the turn: a model looping tool calls
   * without ever stopping would never reach turn-stopping, so the limit is also
   * checked on every assistant message and tool result. Exceeding it cancels
   * the running turn with a hook cause.
   */
  const cancelForTimeLimit = (agent, state) => {
    if (state.brakeCancelled === true) return
    state.brakeCancelled = true
    state.stalledOut = true
    state.lastPhase = 'max-minutes'
    ctx.logger.warn('persistent-mode: cancelling agent "%s": maxMinutes=%s limit exceeded and wrap-up was not honored', String(agent.id), String(maxMinutes))
    try {
      if (typeof agent.cancel === 'function') agent.cancel({ kind: 'hook', reason: 'persistent-mode: maxMinutes limit reached' })
    } catch (error) {
      ctx.logger.warn('persistent-mode: could not cancel agent "%s": %s', String(agent.id), error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Wall-clock hard brake enforced inside the turn. At expiry:
   * - a normal assistant answer (no tool calls) is allowed to conclude the turn;
   * - a tool result triggers ONE wrap-up notice asking the model to stop tools
   *   and summarize progress/remaining work for the user;
   * - if the model then still emits tool calls or more tool results, the turn
   *   is cancelled hard with a hook cause. If expiry coincides with a model
   *   message that carries tool calls, it is cancelled immediately.
   */
  const enforceTimeBrake = (agent, hasToolCalls = false, fromToolResult = false) => {
    if (maxMinutes <= 0) return
    const state = stateFor(agent)
    if (state.accepted === true || state.rebuildFailed === true) return
    let selection
    try { selection = agent.model?.current?.() } catch { selection = undefined }
    if (!isPersistentSelection(selection)) return
    const elapsed = Date.now() - state.turnStartedAt
    const expired = state.brakePending === true || elapsed >= maxMinutes * 60000
    if (!expired) return
    if (state.brakePending === true) {
      if (hasToolCalls === true || fromToolResult === true) cancelForTimeLimit(agent, state)
      return
    }
    if (hasToolCalls === true) {
      cancelForTimeLimit(agent, state)
      return
    }
    if (fromToolResult === true) {
      state.brakePending = true
      state.stalledOut = true
      state.lastPhase = 'max-minutes'
      ctx.logger.warn('persistent-mode: maxMinutes=%s reached mid-turn for agent "%s"; requesting wrap-up summary', String(maxMinutes), String(agent.id))
      try {
        agent.steer(createAutoMessage(BRAKE_WRAPUP_PROMPT, PHASE_SUMMARIES['max-minutes']))
      } catch (error) {
        ctx.logger.warn('persistent-mode: could not steer wrap-up for agent "%s": %s', String(agent.id), error instanceof Error ? error.message : String(error))
        cancelForTimeLimit(agent, state)
      }
      return
    }
    // Expiry observed on a plain text answer: let it conclude the turn, no more steering.
    state.stalledOut = true
    state.lastPhase = 'max-minutes'
    ctx.logger.warn('persistent-mode: maxMinutes=%s reached for agent "%s"; letting the current answer conclude', String(maxMinutes), String(agent.id))
  }

  // Rebuild per-turn state from durable session events after reload/HMR/resume.
  const rebuildAgent = async (agent) => {
    const tracker = { buffer: [] }
    rebuilding.set(agent, tracker)
    try {
      const fresh = createState()
      const isProgress = (name) => isProgressTool(agent, name)
      let lastSeq = -1
      for (let attempt = 0; attempt < 50; attempt++) {
        const events = await agent.session.readEvents(lastSeq + 1)
        if (Array.isArray(events) && events.length > 0) {
          for (const event of events) {
            foldDurable(fresh, event, isProgress)
            if (typeof event.seq === 'number' && event.seq > lastSeq) lastSeq = event.seq
          }
          continue
        }
        break
      }
      for (const event of tracker.buffer) {
        if (typeof event.seq !== 'number' || event.seq > lastSeq) foldDurable(fresh, event, isProgress)
      }
      states.set(agent, fresh)
    } catch (error) {
      ctx.logger.warn('persistent-mode: could not rebuild state for agent "%s": %s', String(agent.id), error instanceof Error ? error.message : String(error))
      // Fail safe: never silently forget an accepted claim or audit round. With
      // rebuildFailed set, auto-continuation stays off for this turn and the
      // next completed claim is forced through at least one audit round.
      const failed = createState()
      failed.rebuildFailed = true
      states.set(agent, failed)
    } finally {
      rebuilding.delete(agent)
    }
  }
  const scheduleRebuild = (agent) => {
    const existing = rebuildPromises.get(agent)
    if (existing !== undefined) return existing
    const promise = rebuildAgent(agent).finally(() => { rebuildPromises.delete(agent) })
    rebuildPromises.set(agent, promise)
    return promise
  }

  const POLICY_TEXT = [
    '## 持久模式（Persistent mode）已开启',
    '',
    '当前会话的推理档位是「持久」。你的目标不是尽快交出一个看起来差不多的答复，而是在无人催促的情况下，真正把用户想要的结果做好、做完。',
    '',
    '工作准则：',
    '1. 先明确目标与验收标准：把用户的要求、约束和“什么算完成”整理成可核验的清单（可用 todo / timeline 工具记录）。',
    '2. 不设 token 预算，不因“差不多了”而停工：主动检查自己的产出，寻找缺口、边界情况、失败路径与质量瑕疵，修好后再复查。',
    '3. 用证据自证：通过实际运行测试、构建、界面操作、复读文件、对比数据、外部检索来验证；不要把“应该”“大概率”当作完成。失败就查根因、修复、重测。',
    '4. 少问多做：能自己查证或合理决定的事不要停下来问用户；确实需要用户拍板或遇到无法绕过的阻塞时，才用 persistent_finish 申报 blocked 或 need_user_input。这两类申报同样会进入一轮复核确认，确认后再次申报才会被接受。',
    '5. 进度可接力：若工作跨越多轮或上下文可能被压缩，把当前进度、剩余清单、关键决定与验证证据写入项目文件或 todo，确保压缩后仍能准确接手。',
    '6. 尊重权限边界：持久模式不会扩大文件、命令或审批权限；需要审批的动作照常走流程。',
    '7. 拒绝空转：持久不等于无限打磨或反复查岗。达到用户要求并验证通过就收尾；不要在没有新改动的情况下重复同样的读取、搜索或状态检查；同一项检查做一次就够。只有产生实际改动、执行命令或交付新成果才算工作推进。',
    '',
    '完成协议（必须遵守）：',
    '1. 任务真正全部完成并经过验证后，调用 persistent_finish 工具申报：status="completed"，summary 用一句话说明最终交付了什么，verification 写清自检依据；只要本轮做过实质工作，还必须附上 evidence 数组：逐条引用本轮实际成功执行过的工具动作（tool 写清真实工具名，PTC 下写内层工具名而不是 run_code；target 写清文件路径/命令/对象；result 写清实测结果）。证据必须对得上本轮真实发生过的成功动作，编造会被退回。',
    '2. 如果本轮有实际产出（写入/修改文件、执行命令、交付新成果等；只读检查不算），第一次申报 completed 后系统会要求你做一轮独立的挑刺自检：重新对照用户目标逐条核对，主动寻找反例、遗漏和风险，必要时修复并重测；自检结束后再次调用 persistent_finish 确认收尾，才会被接受。',
    '3. 只是简单问答、本轮没有实际产出时，调用一次 persistent_finish 即可收尾。',
    '4. 如果还没完成或验证不通过，不要用 completed 收尾：继续工作；确实受阻或必须由用户决定时，先实际尝试/核实，再申报 blocked 或 need_user_input，并经过一轮复核确认。',
    '5. 如果你用普通文本直接结束回合而没有通过 persistent_finish 申报，系统会自动把你拉回来继续检查与工作；连续无实质进展或达到配置的续跑上限会被自动叫停。',
  ].join('\n')

  const CONTINUE_PROMPT = [
    '[持久模式 · 自动续跑]',
    '',
    '你仍处于持久模式，但还没有通过完成校验，不能就此收工。',
    '',
    '请立刻对照用户的原始目标与验收标准做一次差距审计：',
    '1. 逐条核对用户要求：哪些还没做、只做了一半、只是口头声称，或者还没验证？',
    '2. 用实际证据检查当前产物（运行测试/构建、打开程序或页面、复读文件、对比数据），不要凭记忆下结论。',
    '3. 找出最影响完成度的问题，继续动手修复并重新验证。',
    '4. 若工作跨越多轮，把进度、剩余清单和关键结论写入项目文件或 todo，避免上下文压缩后丢失。',
    '',
    '只有确认目标 100% 达成并已验证时，才调用 persistent_finish 声明完成；若确实受阻或必须由用户拍板，调用 persistent_finish 如实申报 blocked 或 need_user_input。现在继续工作，不要只回复“已完成”。',
  ].join('\n')

  const NO_PROGRESS_PROMPT = [
    '[持久模式 · 无进展警告]',
    '',
    '上一轮没有产生任何新的实质产出（只做了读取/搜索/状态检查，或只写了文字），但任务既没有完成申报，也没有阻塞申报。不要重复同样的检查或空转。',
    '',
    '请立刻二选一：',
    '① 动手产生实际改动或新交付，并实际验证；',
    '② 若目标其实已经达成，立即调用 persistent_finish(status="completed", summary="...", verification="...", evidence=[...]) 申报收尾；确实受阻则申报 blocked，或申报 need_user_input 并说明需要用户决定什么。',
    '',
    '再次强调：不要在未做任何新改动的情况下重复同类检查。连续无进展会自动暂停持久续跑。',
  ].join('\n')

  const CLOSING_PROMPT = [
    '[持久模式 · 收尾确认]',
    '',
    '你之前已申报完成并进入自检轮。现在请给出自检结论：',
    '- 若发现任何未完成项、失败或未验证之处：继续修复并验证，之后再次调用 persistent_finish。',
    '- 若确认所有目标都已达成并经过实际验证：带上能对上本轮成功动作的 evidence 数组，调用 persistent_finish(status="completed", summary="...", verification="...", evidence=[...]) 正式收尾。',
    '- 若确实受阻或必须由用户决定：调用 persistent_finish 申报 blocked 或 need_user_input（同样需要复核确认）。',
    '',
    '在完成上述申报之前，回合不会被放行。',
  ].join('\n')

  const BRAKE_WRAPUP_PROMPT = [
    '[持久模式 · 时间上限已到]',
    '',
    '本回合已达到配置的墙钟时间上限。请立刻停止继续调用工具或扩大工作范围。',
    '请用简洁的中文向用户汇报：目前已完成的内容、实际验证过的结果、尚未完成或阻塞的事项，以及若要继续需要做什么；不要调用 persistent_finish(status="completed")，也不要声称全部完成。',
    '现在只输出这段总结并结束回合；如果继续调用工具，系统会强制中止本回合。',
  ].join('\n')

  const AUDIT_GUIDANCE = '自检轮已开始：请对刚才的完成声明做独立挑刺审查。重新对照用户原始目标逐条核对，实际复跑测试/构建或检查产物，主动找反例、遗漏、边界情况与风险；发现问题就修复并重测。自检完成后再次调用 persistent_finish(status="completed", ...)，并附上能对上本轮实际成功动作的 evidence 数组 确认收尾；如果发现问题尚未解决则继续工作，暂不要再次申报 completed。'
  const BLOCKED_AUDIT_GUIDANCE = '阻塞申报复核：请先核实阻塞是否真实——尝试可行的替代路径（换工具/权限检查/换方案/查证配置或依赖），并说明已经尝试过什么。若确实无法继续，再次调用 persistent_finish(status="blocked", ...) 确认；若其实可以继续，请继续工作，不要把能解决的问题当阻塞。'
  const NEED_INPUT_AUDIT_GUIDANCE = '待用户输入申报复核：请确认这是确实必须由用户决定或提供的信息（而不是自己能查证的），列出你已尝试或查证的步骤，并准备好要问用户的具体问题。确认后再次调用 persistent_finish(status="need_user_input", ...) 收尾；若其实可自行决定，请继续工作。'
  const ACCEPTED_GUIDANCE = '完成声明已通过持久模式校验。现在用简洁的中文向用户汇报：做了什么、验证证据是什么、剩余限制或后续（如有），然后正常结束回合。'
  const BLOCKED_GUIDANCE = '已记录阻塞状态，可以结束回合并向用户说明具体卡点、已尝试的路径和需要的帮助。'
  const NEED_INPUT_GUIDANCE = '已记录待用户输入状态，可以结束回合并把需要用户决定的问题说清楚。'

  const auditGuidanceFor = (status) => {
    if (status === 'blocked') return BLOCKED_AUDIT_GUIDANCE
    if (status === 'need_user_input') return NEED_INPUT_AUDIT_GUIDANCE
    return AUDIT_GUIDANCE
  }

  const evidenceRequiredGuidance = (actions) => {
    const list = describeObservedActions(actions)
    return '完成申报缺少可核验的行动证据。本轮实际成功执行过的实质动作如下（最多列最近 8 条）：\n' + list
      + '\n\n请重新调用 persistent_finish(status="completed", summary=..., verification=..., evidence=[{tool, target, result}, ...])：evidence 每条的 tool 必须是上述真实工具名（PTC 下用内层工具名，不要写 run_code），target 必须能对上上面的路径/命令/对象，result 写实测结果。不要编造未发生过的动作。'
  }

  /**
   * Bridge the synthetic persistent effort onto the LLM registry. Adapter
   * metadata is decorated, validation accepts persistent, and call preparation
   * maps persistent to the adapter's highest advertised real effort. Methods
   * are restored only while they are still our wrapper; unknown signatures
   * skip patching with a warning instead of breaking the call chain.
   */
  ctx.effect(() => {
    const llm = ctx.llm
    if (typeof llm?.resolveModelInfo !== 'function' || typeof llm?.resolveCallConfig !== 'function' || typeof llm?.prepareCall !== 'function') {
      ctx.logger.warn('persistent-mode: llm bridge skipped: expected resolveModelInfo/resolveCallConfig/prepareCall methods are unavailable in this DSH version')
      return undefined
    }
    const originalResolveModelInfo = llm.resolveModelInfo
    const originalResolveCallConfig = llm.resolveCallConfig
    const originalPrepareCall = llm.prepareCall
    const resolveModelInfo = async function (provider, model, signal) {
      const info = await originalResolveModelInfo.call(llm, provider, model, signal)
      return withPersistentEffort(info)
    }
    const resolveCallConfig = async function (selection, signal) {
      if (!isPersistentSelection(selection)) return originalResolveCallConfig.call(llm, selection, signal)
      const info = await originalResolveModelInfo.call(llm, selection.provider, selection.model, signal)
      const resolved = await originalResolveCallConfig.call(llm, withRealEffort(selection, pickRealEffort(info, effortPriority)), signal)
      return { ...resolved, reasoningEffort: PERSISTENT_EFFORT_ID }
    }
    const prepareCall = async function (selection, signal, configure) {
      if (!isPersistentSelection(selection)) return originalPrepareCall.call(llm, selection, signal, configure)
      const info = await originalResolveModelInfo.call(llm, selection.provider, selection.model, signal)
      return originalPrepareCall.call(llm, withRealEffort(selection, pickRealEffort(info, effortPriority)), signal, configure)
    }
    llm.resolveModelInfo = resolveModelInfo
    llm.resolveCallConfig = resolveCallConfig
    llm.prepareCall = prepareCall
    try { ctx.emit('llm/adapters-updated') } catch {}
    return () => {
      if (llm.resolveModelInfo === resolveModelInfo) llm.resolveModelInfo = originalResolveModelInfo
      if (llm.resolveCallConfig === resolveCallConfig) llm.resolveCallConfig = originalResolveCallConfig
      if (llm.prepareCall === prepareCall) llm.prepareCall = originalPrepareCall
      try { ctx.emit('llm/adapters-updated') } catch {}
    }
  }, 'persistent-mode: llm bridge')

  // Persistent is per-session only: never let it overwrite the stored default.
  const defaultModel = ctx.get('agentDefaultModel')
  if (defaultModel !== undefined && typeof defaultModel.saveSelection === 'function') {
    ctx.effect(() => {
      const originalSave = defaultModel.saveSelection
      const saveSelection = async function (selection) {
        if (isPersistentSelection(selection)) return undefined
        return originalSave.call(defaultModel, selection)
      }
      defaultModel.saveSelection = saveSelection
      return () => {
        if (defaultModel.saveSelection === saveSelection) defaultModel.saveSelection = originalSave
      }
    }, 'persistent-mode: default model guard')
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'persistent-mode:policy',
    order: POLICY_SECTION_ORDER,
    interpolate: false,
    text: (context) => isPersistentSelection(context?.modelSelection) ? POLICY_TEXT : '',
    retirement: '持久模式已关闭。恢复正常工作节奏，按常规标准完成用户请求。',
  }), 'persistent-mode: policy section')

  ctx.on('agent/disposed', ({ agent }) => {
    states.delete(agent)
    rebuilding.delete(agent)
    rebuildPromises.delete(agent)
  })

  ctx.on('agent/created', ({ agent }) => {
    if (typeof agent?.session?.readEvents === 'function') return scheduleRebuild(agent)
    return undefined
  })

  ctx.on('session/event', (session, event) => {
    const agent = ctx.agents.get(session.id)
    if (agent === undefined || agent.session !== session) return
    const tracker = rebuilding.get(agent)
    if (tracker !== undefined) {
      tracker.buffer.push(event)
      return
    }
    const state = stateFor(agent)
    if (event.type === 'turn/start') {
      resetTurn(state, event.data?.turn)
      if (typeof event.time === 'number') state.turnStartedAt = event.time
    } else if (event.type === 'assistant/message') {
      state.assistantMessages += 1
      const content = event.data?.message?.content
      const hasToolCalls = Array.isArray(content) && content.some(block => block !== null && typeof block === 'object' && block.type === 'tool-call')
      enforceTimeBrake(agent, hasToolCalls, false)
    }
  })

  ctx.on('tools/result', (exec, result) => {
    const agent = exec?.agent
    if (agent === undefined || rebuilding.has(agent)) return
    const name = exec?.name
    if (typeof name !== 'string') return
    const state = stateFor(agent)
    recordToolResult(state, name, exec?.arguments, result?.isError === true, isProgressTool(agent, name))
    enforceTimeBrake(agent, false, true)
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const pending = rebuildPromises.get(agent)
    if (pending !== undefined) {
      try { await pending } catch {}
    }
    if (signal?.aborted) return
    let selection
    try { selection = agent.model?.current?.() } catch { selection = undefined }
    if (!isPersistentSelection(selection)) return
    const state = stateFor(agent)
    if (state.turn !== turn) resetTurn(state, turn)
    if (state.accepted) return
    if (state.rebuildFailed === true) {
      ctx.logger.warn('persistent-mode: auto-continuation skipped for agent "%s" because turn state recovery failed', String(agent.id))
      return
    }
    if (state.stalledOut === true) return
    const progressed = state.productiveWorkCount > state.workAtLastStop
    state.workAtLastStop = state.productiveWorkCount
    if (progressed) state.stallCount = 0
    else state.stallCount += 1
    if (stallLimit > 0 && state.stallCount >= stallLimit) {
      state.stalledOut = true
      ctx.logger.warn('persistent-mode: paused auto-continuation for agent "%s" after %d consecutive stops without productive progress (turn %d)', String(agent.id), state.stallCount, turn)
      return
    }
    if (maxContinuations > 0 && state.continuations >= maxContinuations) {
      state.stalledOut = true
      state.lastPhase = 'max-continuations'
      ctx.logger.warn('persistent-mode: paused auto-continuation for agent "%s": maxContinuations=%d reached (turn %d)', String(agent.id), maxContinuations, turn)
      return
    }
    if (maxMinutes > 0 && Date.now() - state.turnStartedAt >= maxMinutes * 60000) {
      state.stalledOut = true
      state.lastPhase = 'max-minutes'
      ctx.logger.warn('persistent-mode: paused auto-continuation for agent "%s": maxMinutes=%s reached (turn %d)', String(agent.id), String(maxMinutes), turn)
      return
    }
    let text
    let phase
    if (state.auditAwaitingMessage) {
      text = CLOSING_PROMPT
      phase = 'closing-confirmation'
    } else if (!progressed) {
      text = NO_PROGRESS_PROMPT
      phase = 'no-progress-warning'
    } else {
      text = CONTINUE_PROMPT
      phase = 'auto-continue'
    }
    try {
      agent.steer(createAutoMessage(text, PHASE_SUMMARIES[phase] ?? '持久模式'))
      state.continuations += 1
      state.lastPhase = phase
      ctx.logger.info('persistent-mode: auto-continue #%d for agent "%s" (turn %d, phase %s, productive %d, stall %d/%d)', state.continuations, String(agent.id), turn, phase, state.productiveWorkCount, state.stallCount, stallLimit)
    } catch (error) {
      ctx.logger.warn('persistent-mode: could not steer agent "%s": %s', String(agent.id), error instanceof Error ? error.message : String(error))
    }
  })

  ctx.effect(() => ctx.tools.register({
    name: TOOL_NAME,
    host: 'independent',
    description: 'Declare the outcome of a Persistent-mode (持久) task. Call this only when the current reasoning effort is 持久. status="completed" must be backed by evidence citing successful productive tool actions actually performed this turn when any existed: each evidence item needs tool (real nested tool name in PTC mode, not run_code), target (file path/command/object) and result (observed outcome). Claims citing non-existent actions are rejected with evidence-required. If productive work was done, any productive attempt failed, or rebuild of turn state failed, the first completed claim enters an independent audit round; call again with matching evidence after the audit to be accepted. status="blocked" and "need_user_input" also require a confirmation round before they are accepted; verify real blockage / necessity before claiming. summary: concise statement of what was achieved or what blocks the task. verification: concrete verification evidence.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: ['completed', 'blocked', 'need_user_input'],
          description: 'Outcome of the persistent-mode task.',
        },
        summary: {
          type: 'string',
          description: 'Concise statement of what was achieved or what blocks the task.',
        },
        verification: {
          type: 'string',
          description: 'Concrete verification evidence: commands run and results, files/UI/data inspected, measurements (at least 8 characters describing the observed outcome).',
        },
        evidence: {
          type: 'array',
          description: 'Required whenever productive tools ran this turn: one entry per key verified action, citing an action actually performed successfully this turn.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              tool: { type: 'string', description: 'Exact tool name as called (nested tool name in PTC mode, not run_code).' },
              target: { type: 'string', description: 'File path, command, URL, or task target the tool acted on.' },
              result: { type: 'string', description: 'What was observed: test output, exit status, file content summary, etc.' },
            },
            required: ['tool', 'target', 'result'],
          },
        },
      },
      required: ['status', 'summary', 'verification'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          phase: { type: 'string' },
          next: { type: 'string' },
        },
        required: ['ok', 'phase', 'next'],
      },
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
      presentationMeta(_args, value) {
        return { phase: value !== null && typeof value === 'object' && typeof value.phase === 'string' ? value.phase : 'unknown' }
      },
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined) {
        return { ok: false, phase: 'error', next: 'persistent_finish requires an active agent session.' }
      }
      const pendingRebuild = rebuildPromises.get(agent)
      if (pendingRebuild !== undefined) {
        try { await pendingRebuild } catch {}
      }
      let selection
      try { selection = agent.model?.current?.() } catch { selection = undefined }
      if (!isPersistentSelection(selection)) {
        return { ok: false, phase: 'inactive', next: '持久模式未开启，无需调用 persistent_finish；按常规方式结束回合或继续工作即可。' }
      }
      const status = args?.status
      const summary = typeof args?.summary === 'string' ? args.summary.trim() : ''
      const verification = typeof args?.verification === 'string' ? args.verification.trim() : ''
      if ((status !== 'completed' && status !== 'blocked' && status !== 'need_user_input') || summary.length === 0 || verification.length < 8) {
        throw new Error('persistent_finish requires status (completed | blocked | need_user_input), a non-empty summary and a verification of at least 8 characters describing observed results.')
      }
      const state = stateFor(agent)
      state.claim = { status, summary, verification }
      if (status === 'completed' && state.observedActions.length > 0) {
        const check = evidenceMatches(args.evidence, state.observedActions)
        if (check.matched === 0) {
          state.lastPhase = 'evidence-required'
          return { ok: true, phase: 'evidence-required', next: evidenceRequiredGuidance(state.observedActions) }
        }
      }
      const statusNeedsAudit = auditRounds > 0 && (status === 'completed' ? (state.productiveWorkCount > 0 || state.failedProductiveCount > 0 || state.rebuildFailed === true) : true)
      if (statusNeedsAudit) {
        if (state.auditAwaitingMessage && state.assistantMessages <= state.auditStartedAtMessages) {
          return { ok: true, phase: 'audit_required', next: auditGuidanceFor(status) }
        }
        if (state.auditRoundsUsed < auditRounds) {
          state.auditRoundsUsed += 1
          state.auditStartedAtMessages = state.assistantMessages
          state.auditAwaitingMessage = true
          state.auditClaimStatus = status
          state.lastPhase = 'audit-required'
          return { ok: true, phase: 'audit_required', next: auditGuidanceFor(status) }
        }
      }
      state.auditAwaitingMessage = false
      state.accepted = true
      if (status === 'blocked') {
        state.lastPhase = 'blocked'
        return { ok: true, phase: 'accepted', next: BLOCKED_GUIDANCE }
      }
      if (status === 'need_user_input') {
        state.lastPhase = 'need-user-input'
        return { ok: true, phase: 'accepted', next: NEED_INPUT_GUIDANCE }
      }
      state.lastPhase = 'accepted'
      return { ok: true, phase: 'accepted', next: ACCEPTED_GUIDANCE }
    },
  }), 'persistent-mode: persistent_finish tool')

  // Rebuild per-turn state for agents already live when this plugin loads.
  for (const agent of ctx.agents.list()) {
    if (typeof agent?.session?.readEvents === 'function') await scheduleRebuild(agent)
  }
}