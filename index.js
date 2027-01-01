/**
 * Persistent mode host plugin for DeepSeek Harness.
 *
 * Adds a synthetic "持久" (persistent) reasoning effort to every model catalog,
 * maps that selection to the model's highest real effort at call preparation,
 * and makes persistent selections act like long-running agents: when a model
 * tries to close a turn before declaring a verified completion, the plugin
 * steers it back into the same turn to audit and keep improving the result.
 *
 * Progress guard: only PRODUCTIVE work (file mutations, command execution,
 * new deliverables) resets the stall counter; read-only checks, searches and
 * status queries never count as progress. After `stallLimit` consecutive stops
 * without productive progress, auto-continuation pauses to avoid burning quota.
 */
import { randomUUID } from 'node:crypto'

export const name = 'persistent-mode'
export const inject = ['llm', 'systemPrompt', 'tools', 'agents']

const PERSISTENT_EFFORT_ID = 'persistent'
const TOOL_NAME = 'persistent_finish'
const POLICY_SECTION_ORDER = 550
const DEFAULT_AUDIT_ROUNDS = 1
const DEFAULT_STALL_LIMIT = 3

const PERSISTENT_EFFORT = Object.freeze({
  id: PERSISTENT_EFFORT_ID,
  name: '持久',
  description: '持久模式：自动续跑、强制自检直到目标真正完成；不设 token 预算上限，底层自动使用该模型可用的最高原生推理强度。',
})

/** Tools that only inspect, search, plan, or query state. They never count as productive progress. */
const NON_PRODUCTIVE_TOOLS = new Set([
  'read', 'read_image', 'glob', 'grep', 'ls', 'list', 'list_dir', 'list_files',
  'run_code', 'persistent_finish', 'skill', 'session_query', 'search_sessions',
  'web_search', 'web_fetch', 'get_goal', 'create_goal', 'update_goal',
  'list_subagent_models', 'list_agents', 'job_list', 'job_output', 'wait_agent',
  'ask_user_question', 'todo', 'todo_list', 'todo_write', 'todo_update',
  'timeline_read', 'timeline_pull', 'timeline_tasks', 'timeline_reply', 'timeline_tree',
  'present', 'worktree', 'list_worktrees', 'send_message',
])

function isPersistentSelection(selection) {
  return selection !== null && typeof selection === 'object' && selection.reasoningEffort === PERSISTENT_EFFORT_ID
}

/** Whether a tool name represents productive work rather than routine checking. */
function isProductiveTool(name) {
  return typeof name === 'string' && name.length > 0 && !NON_PRODUCTIVE_TOOLS.has(name)
}

/** Pick the model's strongest real effort advertised by its adapter. */
function pickRealEffort(info) {
  const efforts = info?.reasoning?.efforts
  if (!Array.isArray(efforts)) return undefined
  const candidates = efforts.filter(e => e !== null && typeof e === 'object' && e.id !== PERSISTENT_EFFORT_ID && e.id !== 'off' && e.id !== 'none')
  if (candidates.length === 0) return undefined
  const rank = { max: 6, xhigh: 5, high: 4, ultra: 3, medium: 2, minimal: 1, low: 1 }
  let best
  let bestRank = -Infinity
  for (const effort of candidates) {
    const r = rank[effort.id]
    if (r === undefined) continue
    if (r > bestRank) {
      bestRank = r
      best = effort.id
    }
  }
  if (best !== undefined) return best
  return candidates[candidates.length - 1].id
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

function createState() {
  return {
    turn: undefined,
    productiveWorkCount: 0,
    assistantMessages: 0,
    claim: null,
    auditRoundsUsed: 0,
    auditAwaitingMessage: false,
    auditStartedAtMessages: 0,
    accepted: false,
    stalledOut: false,
    continuations: 0,
    workAtLastStop: 0,
    stallCount: 0,
    lastPhase: 'idle',
    calls: {},
  }
}

function resetTurn(state, turn) {
  state.turn = turn
  state.productiveWorkCount = 0
  state.assistantMessages = 0
  state.claim = null
  state.auditRoundsUsed = 0
  state.auditAwaitingMessage = false
  state.auditStartedAtMessages = 0
  state.accepted = false
  state.stalledOut = false
  state.continuations = 0
  state.workAtLastStop = 0
  state.stallCount = 0
  state.lastPhase = 'idle'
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
    state.claim = null
  }
  state.productiveWorkCount += 1
}

/** Fold one durable session event into per-turn state (used to rebuild after reload/resume). */
function foldDurable(state, event) {
  if (event === null || typeof event !== 'object') return
  const data = event.data
  switch (event.type) {
    case 'turn/start':
      resetTurn(state, data?.turn)
      state.calls = {}
      return
    case 'assistant/message':
      state.assistantMessages += 1
      return
    case 'tool/call': {
      if (data !== null && typeof data === 'object' && typeof data.callId === 'string' && typeof data.name === 'string') {
        if (state.calls === undefined) state.calls = {}
        state.calls[data.callId] = data.name
      }
      return
    }
    case 'tool/ptc-dispatch': {
      if (data === null || typeof data !== 'object') return
      if (data.name === TOOL_NAME) {
        if (data.isError !== true) {
          const phase = finishPhaseOfContent(data.content)
          if (phase !== undefined) applyFinishPhase(state, phase)
        }
      } else if (data.isError !== true && isProductiveTool(data.name)) {
        noteProductive(state)
      }
      return
    }
    case 'tool/result': {
      const message = data?.message
      if (message === null || typeof message !== 'object') return
      const callId = message.toolCallId
      const name = state.calls !== undefined && callId !== undefined ? state.calls[callId] : undefined
      if (name === undefined) return
      if (name === TOOL_NAME) {
        if (message.isError !== true) {
          const phase = finishPhaseOfContent(message.content)
          if (phase !== undefined) applyFinishPhase(state, phase)
        }
      } else if (message.isError !== true && isProductiveTool(name)) {
        noteProductive(state)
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
  // then keeps the whole turn process expanded forever. A notice context
  // still reaches the model but lets completed turns fold normally.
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
}

export async function apply(ctx, config = {}) {
  const auditRounds = Number.isSafeInteger(config.auditRounds) && config.auditRounds >= 0 ? config.auditRounds : DEFAULT_AUDIT_ROUNDS
  const stallLimit = Number.isSafeInteger(config.stallLimit) && config.stallLimit >= 0 ? config.stallLimit : DEFAULT_STALL_LIMIT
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

  // The session log is the source of truth. Rebuild per-turn state from
  // durable events so a plugin reload/HMR, resume or fork never loses an
  // already-accepted completion, an in-progress audit round, or productive
  // progress accumulated earlier in the current turn.
  const rebuildAgent = async (agent) => {
    const tracker = { buffer: [] }
    rebuilding.set(agent, tracker)
    try {
      const fresh = createState()
      let lastSeq = -1
      for (let attempt = 0; attempt < 50; attempt++) {
        const events = await agent.session.readEvents(lastSeq + 1)
        if (Array.isArray(events) && events.length > 0) {
          for (const event of events) {
            foldDurable(fresh, event)
            if (typeof event.seq === 'number' && event.seq > lastSeq) lastSeq = event.seq
          }
          continue
        }
        break
      }
      for (const event of tracker.buffer) {
        if (typeof event.seq !== 'number' || event.seq > lastSeq) foldDurable(fresh, event)
      }
      states.set(agent, fresh)
    } catch (error) {
      ctx.logger.warn('persistent-mode: could not rebuild state for agent "%s": %s', String(agent.id), error instanceof Error ? error.message : String(error))
      states.set(agent, createState())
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
    '4. 少问多做：能自己查证或合理决定的事不要停下来问用户；确实需要用户拍板或遇到无法绕过的阻塞时，才用 persistent_finish 申报 blocked 或 need_user_input。',
    '5. 进度可接力：若工作跨越多轮或上下文可能被压缩，把当前进度、剩余清单、关键决定与验证证据写入项目文件或 todo，确保压缩后仍能准确接手。',
    '6. 尊重权限边界：持久模式不会扩大文件、命令或审批权限；需要审批的动作照常走流程。',
    '7. 拒绝空转：持久不等于无限打磨或反复查岗。达到用户要求并验证通过就收尾；不要在没有新改动的情况下重复同样的读取、搜索或状态检查；同一项检查做一次就够。只有产生实际改动、执行命令或交付新成果才算工作推进。',
    '',
    '完成协议（必须遵守）：',
    '1. 任务真正全部完成并经过验证后，调用 persistent_finish 工具申报：status="completed"，summary 用一句话说明最终交付了什么，verification 写清自检依据（实际运行的测试/构建/检查命令及结果、查看过的文件/界面/数据）。',
    '2. 如果本轮有实际产出（写入/修改文件、执行命令、交付新成果等；只读检查不算），第一次申报 completed 后系统会要求你做一轮独立的挑刺自检：重新对照用户目标逐条核对，主动寻找反例、遗漏和风险，必要时修复并重测；自检结束后再次调用 persistent_finish 确认收尾，才会被接受。',
    '3. 只是简单问答、本轮没有实际产出时，调用一次 persistent_finish 即可收尾。',
    '4. 如果还没完成或验证不通过，不要用 completed 收尾：继续工作；确实受阻时才申报 blocked 或 need_user_input。',
    '5. 如果你用普通文本直接结束回合而没有通过 persistent_finish 申报，系统会自动把你拉回来继续检查与工作；连续无实质进展会被自动叫停。',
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
    '② 若目标其实已经达成，立即调用 persistent_finish(status="completed", summary="...", verification="...") 申报收尾；确实受阻则申报 blocked，或申报 need_user_input 并说明需要用户决定什么。',
    '',
    '再次强调：不要在未做任何新改动的情况下重复同类检查。连续无进展会自动暂停持久续跑。',
  ].join('\n')

  const CLOSING_PROMPT = [
    '[持久模式 · 收尾确认]',
    '',
    '你之前已申报完成并进入自检轮。现在请给出自检结论：',
    '- 若发现任何未完成项、失败或未验证之处：继续修复并验证，之后再次调用 persistent_finish。',
    '- 若确认所有目标都已达成并经过实际验证：调用 persistent_finish(status="completed", summary="...", verification="...") 正式收尾。',
    '- 若确实受阻或必须由用户决定：调用 persistent_finish 申报 blocked 或 need_user_input。',
    '',
    '在完成上述申报之前，回合不会被放行。',
  ].join('\n')

  const AUDIT_GUIDANCE = '自检轮已开始：请对刚才的完成声明做独立挑刺审查。重新对照用户原始目标逐条核对，实际复跑测试/构建或检查产物，主动找反例、遗漏、边界情况与风险；发现问题就修复并重测。自检完成后再次调用 persistent_finish(status="completed", ...) 确认收尾；如果发现问题尚未解决则继续工作，暂不要再次申报 completed。'
  const ACCEPTED_GUIDANCE = '完成声明已通过持久模式校验。现在用简洁的中文向用户汇报：做了什么、验证证据是什么、剩余限制或后续（如有），然后正常结束回合。'
  const BLOCKED_GUIDANCE = '已记录阻塞状态，可以结束回合并向用户说明具体卡点、已尝试的路径和需要的帮助。'
  const NEED_INPUT_GUIDANCE = '已记录待用户输入状态，可以结束回合并把需要用户决定的问题说清楚。'

  // Bridge the synthetic persistent effort onto the LLM registry without
  // touching adapters: catalog metadata gains the tier, validation accepts it,
  // and call preparation always receives a real effort the model supports.
  ctx.effect(() => {
    const llm = ctx.llm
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
      const resolved = await originalResolveCallConfig.call(llm, withRealEffort(selection, pickRealEffort(info)), signal)
      return { ...resolved, reasoningEffort: PERSISTENT_EFFORT_ID }
    }
    const prepareCall = async function (selection, signal, configure) {
      if (!isPersistentSelection(selection)) return originalPrepareCall.call(llm, selection, signal, configure)
      const info = await originalResolveModelInfo.call(llm, selection.provider, selection.model, signal)
      return originalPrepareCall.call(llm, withRealEffort(selection, pickRealEffort(info)), signal, configure)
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

  // Persistent is a per-session tier; never let it become the default for new
  // sessions (the session-controller saves every selected effort as default).
  const defaultModel = ctx.get('agentDefaultModel')
  if (defaultModel !== undefined && typeof defaultModel.saveSelection === 'function') {
    ctx.effect(() => {
      const originalSave = defaultModel.saveSelection
      const saveSelection = async function (selection) {
        // Persistent is a per-session override: do not overwrite the stored
        // default at all (keeps its previous model and reasoning effort intact).
        if (isPersistentSelection(selection)) return undefined
        return originalSave.call(defaultModel, selection)
      }
      defaultModel.saveSelection = saveSelection
      return () => {
        if (defaultModel.saveSelection === saveSelection) defaultModel.saveSelection = originalSave
      }
    }, 'persistent-mode: default model guard')
  }

  // Inject the persistent-mode operating contract only while the step's model
  // selection is the persistent effort. The provider reruns on every assembly,
  // so switching effort off retires the section automatically.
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
    } else if (event.type === 'assistant/message') {
      state.assistantMessages += 1
    }
  })

  // Track productive work from SUCCESSFUL tool results only. Both native
  // direct calls and nested PTC program calls finish through the tool
  // pipeline and emit tools/result with exec.agent, exec.name and an
  // explicit isError flag. Failed calls, read-only checks and planning/
  // state tools never count, so looped failures or inspection cannot
  // defeat the stall guard.
  const markIfProductive = (agent, name) => {
    if (agent !== undefined && isProductiveTool(name)) noteProductive(stateFor(agent))
  }

  ctx.on('tools/result', (exec, result) => {
    if (result?.isError === true) return
    const agent = exec?.agent
    if (agent === undefined || rebuilding.has(agent)) return
    markIfProductive(agent, exec?.name)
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
    const progressed = state.productiveWorkCount > state.workAtLastStop
    state.workAtLastStop = state.productiveWorkCount
    if (progressed) state.stallCount = 0
    else state.stallCount += 1
    if (stallLimit > 0 && state.stallCount >= stallLimit) {
      state.stalledOut = true
      ctx.logger.warn('persistent-mode: paused auto-continuation for agent "%s" after %d consecutive stops without productive progress (turn %d)', String(agent.id), state.stallCount, turn)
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
    description: 'Declare the outcome of a Persistent-mode (持久) task. Call this only when the current reasoning effort is 持久. status="completed" means every user requirement is actually fulfilled and verified; if productive work was done this turn (file writes/edits, commands, new deliverables), the harness requires an independent audit round before accepting completion. status="blocked" or "need_user_input" ends the turn and hands control back to the user. summary: concise statement of what was achieved. verification: concrete evidence (tests/builds run with results, files/UI/data actually inspected).',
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
          description: 'Concrete verification evidence: commands run and results, files/UI/data inspected, measurements.',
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
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined) {
        return { ok: false, phase: 'error', next: 'persistent_finish requires an active agent session.' }
      }
      const status = args?.status
      const summary = typeof args?.summary === 'string' ? args.summary.trim() : ''
      const verification = typeof args?.verification === 'string' ? args.verification.trim() : ''
      if ((status !== 'completed' && status !== 'blocked' && status !== 'need_user_input') || summary.length === 0 || verification.length === 0) {
        throw new Error('persistent_finish requires status (completed | blocked | need_user_input), a non-empty summary and a non-empty verification.')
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
      const state = stateFor(agent)
      state.claim = { status, summary, verification }
      if (status === 'blocked') {
        state.accepted = true
        state.lastPhase = 'blocked'
        return { ok: true, phase: 'accepted', next: BLOCKED_GUIDANCE }
      }
      if (status === 'need_user_input') {
        state.accepted = true
        state.lastPhase = 'need-user-input'
        return { ok: true, phase: 'accepted', next: NEED_INPUT_GUIDANCE }
      }
      if (auditRounds > 0 && state.productiveWorkCount > 0) {
        if (state.auditAwaitingMessage && state.assistantMessages <= state.auditStartedAtMessages) {
          return { ok: true, phase: 'audit_required', next: AUDIT_GUIDANCE }
        }
        if (state.auditRoundsUsed < auditRounds) {
          state.auditRoundsUsed += 1
          state.auditStartedAtMessages = state.assistantMessages
          state.auditAwaitingMessage = true
          state.lastPhase = 'audit-required'
          return { ok: true, phase: 'audit_required', next: AUDIT_GUIDANCE }
        }
      }
      state.auditAwaitingMessage = false
      state.accepted = true
      state.lastPhase = 'accepted'
      return { ok: true, phase: 'accepted', next: ACCEPTED_GUIDANCE }
    },
  }), 'persistent-mode: persistent_finish tool')

  // Rebuild per-turn state for agents already live when this plugin loads
  // (for example after a hot reload). New/resumed agents rebuild on agent/created.
  for (const agent of ctx.agents.list()) {
    if (typeof agent?.session?.readEvents === 'function') await scheduleRebuild(agent)
  }
}
