import assert from 'node:assert/strict'
import { apply } from '../index.js'

function createHarness(config) {
  const listeners = new Map()
  const cleanups = []
  const emitted = []
  const sections = new Map()
  const tools = new Map()
  const agents = new Map()
  const savedDefaults = []
  const baseInfos = {
    m1: { provider: 'p', id: 'm1', name: 'M1', reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'xhigh', name: 'XHigh' }, { id: 'max', name: 'Max' }], defaultEffort: 'high' } },
    m2: { provider: 'p', id: 'm2', name: 'M2', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } },
    m3: { provider: 'p', id: 'm3', name: 'M3' },
  }
  const orig = {
    async resolveModelInfo(provider, model) {
      const info = structuredClone(baseInfos[model])
      if (info === undefined) throw new Error("unknown model " + model)
      return info
    },
    async resolveCallConfig(cfg) {
      const info = baseInfos[cfg.model]
      if (cfg.reasoningEffort !== undefined && (!info.reasoning || !info.reasoning.efforts.some(e => e.id === cfg.reasoningEffort))) {
        const err = new Error('UNSUPPORTED_REASONING_EFFORT ' + cfg.reasoningEffort); err.code = 'UNSUPPORTED_REASONING_EFFORT'; throw err
      }
      return { ...cfg }
    },
    async prepareCall(cfg) {
      await orig.resolveCallConfig(cfg)
      return { config: { ...cfg }, marker: "prepared:" + cfg.model }
    },
  }
  const llm = { ...orig }
  const agentDefaultModel = { async saveSelection(next) { savedDefaults.push(next) } }
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) { const disposer = fn(); if (typeof disposer === "function") cleanups.push(disposer) },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    emit(event, ...args) { emitted.push([event, ...args]) },
    get(name) { return name === "agentDefaultModel" ? agentDefaultModel : undefined },
    llm,
    agents: { get: id => agents.get(id) },
    systemPrompt: {
      section(section) { sections.set(section.name, section); return () => sections.delete(section.name) },
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
    },
  }
  apply(ctx, config)
  return {
    ctx, orig, llm, agentDefaultModel, listeners, cleanups, emitted, sections, tools, agents, savedDefaults,
    fire(event, ...args) {
      const list = listeners.get(event) ?? []
      for (const fn of list) fn(...args)
    },
    dispose() { for (const fn of cleanups.toReversed()) fn() },
  }
}

function selection(provider, model, effort) {
  return effort === undefined ? { provider, model } : { provider, model, reasoningEffort: effort }
}

// --- 1. catalog injection + validation + preparation mapping ---
const h = createHarness({ auditRounds: 1, stallLimit: 3 })
assert.equal(h.sections.has('persistent-mode:policy'), true)
assert.equal(h.tools.has('persistent_finish'), true)
assert.ok(h.emitted.some(e => e[0] === 'llm/adapters-updated'))

const info1 = await h.llm.resolveModelInfo('p', 'm1')
assert.equal(info1.reasoning.efforts.at(-1).id, 'persistent')
assert.equal(info1.reasoning.efforts.at(-1).name, '持久')
assert.equal(info1.reasoning.defaultEffort, 'high')
const info3 = await h.llm.resolveModelInfo('p', 'm3')
assert.deepEqual(info3.reasoning.efforts.map(e => e.id), ['persistent'])

const resolved1 = await h.llm.resolveCallConfig(selection('p', 'm1', 'persistent'))
assert.equal(resolved1.reasoningEffort, 'persistent')
const prepared1 = await h.llm.prepareCall(selection('p', 'm1', 'persistent'))
assert.equal(prepared1.config.reasoningEffort, 'max')
const prepared2 = await h.llm.prepareCall(selection('p', 'm2', 'persistent'))
assert.equal(prepared2.config.reasoningEffort, 'high')
const prepared3 = await h.llm.prepareCall(selection('p', 'm3', 'persistent'))
assert.equal('reasoningEffort' in prepared3.config, false)
const passthrough = await h.llm.prepareCall(selection('p', 'm1', 'high'))
assert.equal(passthrough.config.reasoningEffort, 'high')
await assert.rejects(() => h.llm.prepareCall(selection('p', 'm1', 'persistent-but-not-real')), /UNSUPPORTED/)

// --- 2. default model guard: persistent selection never overwrites the stored default ---
await h.agentDefaultModel.saveSelection(selection('p', 'm1', 'persistent'))
assert.equal(h.savedDefaults.length, 0)
await h.agentDefaultModel.saveSelection(selection('p', 'm1', 'high'))
assert.equal(h.savedDefaults.length, 1)
assert.deepEqual(h.savedDefaults.at(-1), { provider: 'p', model: 'm1', reasoningEffort: 'high' })

// --- 3. policy section is dynamic and includes anti-idle guidance ---
const section = h.sections.get('persistent-mode:policy')
const policyOn = section.text({ modelSelection: selection('p', 'm1', 'persistent') })
assert.equal(policyOn.startsWith('## 持久模式'), true)
assert.equal(policyOn.includes('拒绝空转'), true)
assert.equal(section.text({ modelSelection: selection('p', 'm1', 'high') }), '')
assert.equal(section.text({}), '')

// --- 4. helpers for turn simulation ---
const session = { id: 'a1' }
let mode = 'persistent'
const steered = []
const agent = { id: 'a1', session, model: { current: () => selection('p', 'm1', mode) }, steer: (msg) => steered.push(msg) }
h.agents.set('a1', agent)
const startTurn = (turn) => h.fire("session/event", session, { type: "turn/start", data: { turn } })
const stopTurn = (turn, aborted = false) => h.fire("agent/turn-stopping", { agent, turn, signal: { aborted } })
const toolResult = (name, isError = false) => h.fire("tools/result", { name, agent }, { isError })
const productive = (name = "write") => toolResult(name, false)
const check = (name = "read") => toolResult(name, false)
const assistant = () => h.fire("session/event", session, { type: "assistant/message" })

// --- 5. baseline: persistent mode steers a bare stop with no-progress warning; other modes never steer ---
startTurn(1)
stopTurn(1)
assert.equal(steered.length, 1)
assert.match(steered[0].content[0].text, /无进展警告/)
mode = 'high'
stopTurn(1)
assert.equal(steered.length, 1)
mode = 'persistent'

// --- 6. pure Q&A accepted in one call without audit ---
const tool = h.tools.get('persistent_finish')
startTurn(2)
const qa = await tool.execute({ status: 'completed', summary: 'answered', verification: 'read the question' }, { agent })
assert.equal(qa.phase, 'accepted')
assistant()
stopTurn(2)
assert.equal(steered.length, 1)

// --- 7. successful productive work forces audit round ---
startTurn(3)
productive("write")
check("read")
assistant()
const first = await tool.execute({ status: 'completed', summary: 'built it', verification: 'tests pass' }, { agent })
assert.equal(first.phase, 'audit_required')
const dup = await tool.execute({ status: 'completed', summary: 'built it', verification: 'tests pass' }, { agent })
assert.equal(dup.phase, 'audit_required')
stopTurn(3)
assert.equal(steered.length, 2)
assert.match(steered.at(-1).content[0].text, /收尾确认/)
assistant()
const second = await tool.execute({ status: 'completed', summary: 'built it', verification: 'tests pass + reviewed' }, { agent })
assert.equal(second.phase, 'accepted')
stopTurn(3)
assert.equal(steered.length, 2)

// --- 8. failed productive calls and read-only checks never count as progress ---
startTurn(4)
toolResult("write", true) // failed write does not count
toolResult("pwsh", true) // failed command does not count
check("read")
stopTurn(4)
assert.equal(steered.length, 3)
assert.match(steered.at(-1).content[0].text, /无进展警告/)
assistant()
const noAudit = await tool.execute({ status: 'completed', summary: 'nothing changed', verification: 'only failed attempts' }, { agent })
assert.equal(noAudit.phase, 'accepted') // no successful productive result -> no audit round
stopTurn(4)
assert.equal(steered.length, 3)

// --- 9. blocked / need_user_input accepted immediately ---
startTurn(5)
productive("pwsh")
const blocked = await tool.execute({ status: 'blocked', summary: 'blocked', verification: 'tried x' }, { agent })
assert.equal(blocked.phase, 'accepted')
stopTurn(5)
assert.equal(steered.length, 3)
startTurn(6)
const need = await tool.execute({ status: 'need_user_input', summary: 'need key', verification: 'asked' }, { agent })
assert.equal(need.phase, 'accepted')
stopTurn(6)
assert.equal(steered.length, 3)

// --- 10. inactive tool call returns inactive ---
mode = 'medium'
const inactive = await tool.execute({ status: 'completed', summary: 'x', verification: 'y' }, { agent })
assert.equal(inactive.phase, 'inactive')
mode = 'persistent'

// --- 11. check-only loops never reset guard; paused after stallLimit=3 ---
steered.length = 0
startTurn(7)
check("read")
check("grep")
toolResult("read_image", false)
stopTurn(7) // stall 1 -> steer
assert.match(steered.at(-1).content[0].text, /无进展警告/)
check("read")
stopTurn(7) // stall 2 -> steer
check("glob")
stopTurn(7) // stall 3 -> pause, no steer
assert.equal(steered.length, 2)

// --- 12. productive success resets the stall counter ---
steered.length = 0
startTurn(8)
stopTurn(8) // stall 1 steer
stopTurn(8) // stall 2 steer
productive("edit") // success resets stall to 0
stopTurn(8) // progressed -> auto-continue steer
assert.equal(steered.length, 3)
assert.match(steered.at(-1).content[0].text, /自动续跑/)
stopTurn(8) // stall 1 steer
stopTurn(8) // stall 2 steer
assert.equal(steered.length, 5)
stopTurn(8) // stall 3 pause
assert.equal(steered.length, 5)

// --- 13. aborted signal does not steer ---
startTurn(9)
stopTurn(9, true)
assert.equal(steered.length, 5)

// --- 14. dispose restores wrapped methods and registrations ---
h.dispose()
assert.equal(h.llm.resolveModelInfo, h.orig.resolveModelInfo)
assert.equal(h.llm.resolveCallConfig, h.orig.resolveCallConfig)
assert.equal(h.llm.prepareCall, h.orig.prepareCall)
assert.equal(h.sections.size, 0)
assert.equal(h.tools.size, 0)

console.log('ALL HOST SMOKE TESTS PASSED (v3 successful-productive-progress guard)')
