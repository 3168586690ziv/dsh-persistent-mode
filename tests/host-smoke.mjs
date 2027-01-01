import assert from 'node:assert/strict'
import { apply } from '../index.js'

async function createHarness(config) {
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
    m4: { provider: 'p', id: 'm4', name: 'M4', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'ultra' }], defaultEffort: 'medium' } },
    m5: { provider: 'p', id: 'm5', name: 'M5', reasoning: { efforts: [{ id: 'low' }, { id: 'turbo' }, { id: 'off' }], defaultEffort: 'low' } },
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
    agents: { get: id => agents.get(id), list: () => Array.from(agents.values()) },
    systemPrompt: {
      section(section) { sections.set(section.name, section); return () => sections.delete(section.name) },
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
      getRegistration(name) { return tools.get(name) },
    },
  }
  await apply(ctx, config)
  return {
    ctx, orig, llm, agentDefaultModel, listeners, cleanups, emitted, sections, tools, agents, savedDefaults,
    fire(event, ...args) {
      const list = listeners.get(event) ?? []
      for (const fn of list) fn(...args)
    },
    async fireAsync(event, ...args) {
      const list = listeners.get(event) ?? []
      for (const fn of list) {
        const result = fn(...args)
        if (result !== null && result !== undefined && typeof result.then === "function") await result
      }
    },
    dispose() { for (const fn of cleanups.toReversed()) fn() },
  }
}

function selection(provider, model, effort) {
  return effort === undefined ? { provider, model } : { provider, model, reasoningEffort: effort }
}
function makeSession(id, events) {
  return {
    id,
    seq: events.length > 0 ? events[events.length - 1].seq + 1 : 0,
    readEvents(fromSeq = 0) { return Promise.resolve(events.filter(e => e.seq >= fromSeq)) },
  }
}
function makeAgent(id, session) {
  const steered = []
  let mode = "persistent"
  const agent = { id, session, steered, model: { current: () => selection("p", "m1", mode) }, steer: msg => steered.push(msg) }
  return { agent, steered, setMode: next => { mode = next } }
}

// --- 1. catalog injection + validation + preparation mapping (adapter order, custom efforts) ---
const h = await createHarness({ auditRounds: 1, stallLimit: 3 })
assert.equal(h.sections.has('persistent-mode:policy'), true)
assert.equal(h.tools.has('persistent_finish'), true)
assert.ok(h.emitted.some(e => e[0] === 'llm/adapters-updated'))
const info1 = await h.llm.resolveModelInfo('p', 'm1')
assert.equal(info1.reasoning.efforts.at(-1).id, 'persistent')
assert.equal(info1.reasoning.efforts.at(-1).name, '持久')
const info3 = await h.llm.resolveModelInfo('p', 'm3')
assert.deepEqual(info3.reasoning.efforts.map(e => e.id), ['persistent'])
assert.equal((await h.llm.resolveCallConfig(selection('p', 'm1', 'persistent'))).reasoningEffort, 'persistent')
assert.equal((await h.llm.prepareCall(selection('p', 'm1', 'persistent'))).config.reasoningEffort, 'max')
assert.equal((await h.llm.prepareCall(selection('p', 'm2', 'persistent'))).config.reasoningEffort, 'high')
assert.equal((await h.llm.prepareCall(selection('p', 'm4', 'persistent'))).config.reasoningEffort, 'ultra') // adapter order, not rank table
assert.equal((await h.llm.prepareCall(selection('p', 'm5', 'persistent'))).config.reasoningEffort, 'turbo') // unknown custom id kept
assert.equal('reasoningEffort' in (await h.llm.prepareCall(selection('p', 'm3', 'persistent'))).config, false)
assert.equal((await h.llm.prepareCall(selection('p', 'm1', 'high'))).config.reasoningEffort, 'high')
await assert.rejects(() => h.llm.prepareCall(selection('p', 'm1', 'persistent-but-not-real')), /UNSUPPORTED/)
const hEP = await createHarness({ effortPriority: ["ultra", "high", "low"] })
assert.equal((await hEP.llm.prepareCall(selection('p', 'm1', 'persistent'))).config.reasoningEffort, 'high') // explicit priority wins over adapter order
assert.equal((await hEP.llm.prepareCall(selection('p', 'm4', 'persistent'))).config.reasoningEffort, 'ultra')

// --- 2. default model guard: persistent selection never overwrites the stored default ---
await h.agentDefaultModel.saveSelection(selection('p', 'm1', 'persistent'))
assert.equal(h.savedDefaults.length, 0)
await h.agentDefaultModel.saveSelection(selection('p', 'm1', 'high'))
assert.equal(h.savedDefaults.length, 1)

// --- 3. policy section is dynamic and documents evidence + anti-idle ---
const section = h.sections.get('persistent-mode:policy')
const policyOn = section.text({ modelSelection: selection('p', 'm1', 'persistent') })
assert.equal(policyOn.startsWith('## 持久模式'), true)
assert.equal(policyOn.includes('拒绝空转'), true)
assert.equal(policyOn.includes('evidence'), true)
assert.equal(section.text({ modelSelection: selection('p', 'm1', 'high') }), '')
assert.equal(section.text({}), '')

// --- 4. simulate one main agent ---
const session = { id: 'a1' }
const main = makeAgent("a1", session)
let mode = "persistent"
main.agent.model = { current: () => selection("p", "m1", mode) }
const steered = main.steered
const agent = main.agent
h.agents.set("a1", agent)
const startTurn = (turn) => h.fire("session/event", session, { type: "turn/start", data: { turn } })
const stopTurn = (turn, aborted = false) => h.fireAsync("agent/turn-stopping", { agent, turn, signal: { aborted } })
const toolResult = (name, isError = false, args = {}) => h.fire("tools/result", { name, agent, arguments: args }, { isError })
const productive = (name = "write", args = { file_path: "src/app.js" }) => toolResult(name, false, args)
const check = (name = "read", args = { file_path: "src/app.js" }) => toolResult(name, false, args)
const assistant = () => h.fire("session/event", session, { type: "assistant/message" })
const tool = h.tools.get('persistent_finish')

// --- 5. baseline steer uses notice source; other modes never steer ---
startTurn(1)
await stopTurn(1)
assert.equal(steered.length, 1)
assert.match(steered[0].content[0].text, /无进展警告/)
assert.equal(steered[0].source.kind, 'persistent-mode')
assert.equal(steered[0].source.form, 'notice')
assert.equal(typeof steered[0].source.summary, 'string')
mode = "high"
await stopTurn(1)
assert.equal(steered.length, 1)
mode = "persistent"

// --- 6. pure Q&A accepted in one call without evidence or audit ---
startTurn(2)
const qa = await tool.execute({ status: 'completed', summary: 'answered', verification: 'read the question carefully' }, { agent })
assert.equal(qa.phase, 'accepted')
assistant()
await stopTurn(2)
assert.equal(steered.length, 1)

// --- 7. productive work requires matched evidence and an audit round ---
startTurn(3)
productive("write", { file_path: "src/app.js" })
check("read")
assistant()
const noEvidence = await tool.execute({ status: 'completed', summary: 'built it', verification: 'tests pass and reviewed' }, { agent })
assert.equal(noEvidence.phase, 'evidence-required') // productive actions exist -> must cite them
assert.match(noEvidence.next, /write/)
const wrongEvidence = await tool.execute({ status: 'completed', summary: 'built it', verification: 'tests pass and reviewed', evidence: [{ tool: 'read', target: 'src/app.js', result: 'ok' }] }, { agent })
assert.equal(wrongEvidence.phase, 'evidence-required') // invented/incorrect tool citation rejected
const first = await tool.execute({ status: 'completed', summary: 'built it', verification: 'tests pass and reviewed', evidence: [{ tool: 'write', target: 'src/app.js', result: 'tests pass' }] }, { agent })
assert.equal(first.phase, 'audit_required')
const dup = await tool.execute({ status: 'completed', summary: 'built it', verification: 'tests pass and reviewed', evidence: [{ tool: 'write', target: 'src/app.js', result: 'tests pass' }] }, { agent })
assert.equal(dup.phase, 'audit_required') // same assistant message cannot bypass audit
await stopTurn(3)
assert.equal(steered.length, 2)
assert.match(steered.at(-1).content[0].text, /收尾确认/)
assistant()
const second = await tool.execute({ status: 'completed', summary: 'built it', verification: 'tests pass and reviewed again', evidence: [{ tool: 'write', target: 'src/app.js', result: 'tests pass' }] }, { agent })
assert.equal(second.phase, 'accepted')
await stopTurn(3)
assert.equal(steered.length, 2)

// --- 8. failed productive calls and read-only checks never count as progress or evidence ---
startTurn(4)
toolResult("write", true, { file_path: "src/app.js" })
toolResult("pwsh", true, { command: "npm test" })
check("read")
await stopTurn(4)
assert.equal(steered.length, 3)
assert.match(steered.at(-1).content[0].text, /无进展警告/)
assistant()
const failedOnly1 = await tool.execute({ status: 'completed', summary: 'nothing changed', verification: 'only failed attempts observed' }, { agent })
assert.equal(failedOnly1.phase, 'audit_required') // failed productive attempts still require verification
assistant()
const failedOnly2 = await tool.execute({ status: 'completed', summary: 'nothing changed', verification: 'audit confirmed nothing changed actually' }, { agent })
assert.equal(failedOnly2.phase, 'accepted')
await stopTurn(4)
assert.equal(steered.length, 3)

// --- 9. blocked / need_user_input now require a confirmation round ---
startTurn(5)
productive("pwsh", { command: "npm test" })
const blocked1 = await tool.execute({ status: 'blocked', summary: 'blocked by missing dependency', verification: 'tried npm test and dependency missing' }, { agent })
assert.equal(blocked1.phase, 'audit_required') // cannot just claim blocked
assistant()
const blocked2 = await tool.execute({ status: 'blocked', summary: 'blocked by missing dependency', verification: 'verified no alternative path available' }, { agent })
assert.equal(blocked2.phase, 'accepted')
await stopTurn(5)
assert.equal(steered.length, 3)
startTurn(6)
const need1 = await tool.execute({ status: 'need_user_input', summary: 'need api key', verification: 'checked env and config for keys' }, { agent })
assert.equal(need1.phase, 'audit_required')
assistant()
const need2 = await tool.execute({ status: 'need_user_input', summary: 'need api key', verification: 'confirmed only user can provide key' }, { agent })
assert.equal(need2.phase, 'accepted')
await stopTurn(6)
assert.equal(steered.length, 3)

// --- 10. inactive tool call returns inactive ---
mode = "medium"
const inactive = await tool.execute({ status: 'completed', summary: 'x', verification: 'not in persistent mode at all' }, { agent })
assert.equal(inactive.phase, 'inactive')
mode = "persistent"

// --- 11. unknown / read-only MCP tools are NOT progress by default; paused after stallLimit=3 ---
steered.length = 0
startTurn(7)
check("read")
check("grep")
toolResult("read_image", false, { file_path: "a.png" })
toolResult("mcp__docs__read_page", false, { url: "https://example.test/doc" }) // unknown MCP read-only tool
await stopTurn(7)
assert.equal(steered.length, 1)
assert.match(steered[0].content[0].text, /无进展警告/) // unknown MCP tool did not reset guard
check("read")
await stopTurn(7)
assert.equal(steered.length, 2)
check("glob")
await stopTurn(7)
assert.equal(steered.length, 2) // stall 3 -> paused

// --- 12. productive success resets the stall counter ---
steered.length = 0
startTurn(8)
await stopTurn(8)
await stopTurn(8)
productive("edit", { file_path: "src/app.js" })
await stopTurn(8)
assert.equal(steered.length, 3)
assert.match(steered.at(-1).content[0].text, /自动续跑/)
await stopTurn(8)
await stopTurn(8)
assert.equal(steered.length, 5)
await stopTurn(8)
assert.equal(steered.length, 5)

// --- 13. metadata-first classification and config overrides ---
const hM = await createHarness({ auditRounds: 1, stallLimit: 3, productiveTools: ["mcp__custom__mutate"], readOnlyTools: ["weird_mutator"] })
hM.tools.set("mcp__drive__write", { annotations: { readOnlyHint: false } })
hM.tools.set("mcp__docs__read", { annotations: { readOnlyHint: true } })
hM.tools.set("weird_mutator", { mutates: true })
const sessionM = { id: "m1" }
const mainM = makeAgent("m1", sessionM)
hM.agents.set("m1", mainM.agent)
const startM = (turn) => hM.fire("session/event", sessionM, { type: "turn/start", data: { turn } })
const stopM = (turn) => hM.fireAsync("agent/turn-stopping", { agent: mainM.agent, turn, signal: { aborted: false } })
const fireM = (name, isError = false, args = {}) => hM.fire("tools/result", { name, agent: mainM.agent, arguments: args }, { isError })
startM(1)
fireM("mcp__drive__write", false, { path: "remote/file.txt" }) // metadata says mutating
await stopM(1)
assert.equal(mainM.steered.length, 1)
assert.match(mainM.steered[0].content[0].text, /自动续跑/) // counted as productive
fireM("mcp__docs__read", false, { url: "x" }) // metadata readOnlyHint true
fireM("weird_mutator", false, { path: "x" }) // config readOnlyTools overrides metadata
fireM("mcp__mystery__op", false, { path: "x" }) // unknown -> non-productive
await stopM(1)
assert.equal(mainM.steered.length, 2)
assert.match(mainM.steered[1].content[0].text, /无进展警告/) // none of those three counted
fireM("mcp__custom__mutate", false, { path: "custom" }) // config productiveTools override
await stopM(1)
assert.equal(mainM.steered.length, 3)
assert.match(mainM.steered[2].content[0].text, /自动续跑/)
const metaClaim = await hM.tools.get("persistent_finish").execute({ status: "completed", summary: "did remote work", verification: "wrote remote file successfully", evidence: [{ tool: "mcp__drive__write", target: "remote/file.txt", result: "written" }] }, { agent: mainM.agent })
assert.equal(metaClaim.phase, "audit_required")

// --- 14. hard brakes: maxContinuations and maxMinutes ---
const hB = await createHarness({ auditRounds: 1, stallLimit: 0, maxContinuations: 2 })
const sessionB = { id: "b1" }
const mainB = makeAgent("b1", sessionB)
hB.agents.set("b1", mainB.agent)
hB.fire("session/event", sessionB, { type: "turn/start", data: { turn: 1 } })
await hB.fireAsync("agent/turn-stopping", { agent: mainB.agent, turn: 1, signal: { aborted: false } })
await hB.fireAsync("agent/turn-stopping", { agent: mainB.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainB.steered.length, 2)
await hB.fireAsync("agent/turn-stopping", { agent: mainB.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainB.steered.length, 2) // maxContinuations=2 reached -> auto-continue paused
const hT = await createHarness({ auditRounds: 1, stallLimit: 0, maxMinutes: 0.0001 }) // ~6ms
const sessionT = { id: "t1" }
const mainT = makeAgent("t1", sessionT)
hT.agents.set("t1", mainT.agent)
hT.fire("session/event", sessionT, { type: "turn/start", data: { turn: 1 } })
await new Promise(resolve => setTimeout(resolve, 25))
await hT.fireAsync("agent/turn-stopping", { agent: mainT.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainT.steered.length, 0) // time brake fired

// --- 15. rebuild from durable events after reload/resume ---
const finishText = (phase) => JSON.stringify({ ok: true, phase, next: "guidance" })
const hR = await createHarness({ auditRounds: 1, stallLimit: 3 })
const acceptedEvents = [
  { seq: 1, type: "turn/start", data: { turn: 1 } },
  { seq: 2, type: "assistant/message", data: {} },
  { seq: 3, type: "tool/call", data: { callId: "c1", name: "run_code", arguments: "{}" } },
  { seq: 4, type: "tool/ptc-dispatch", data: { name: "write", isError: false, arguments: { file_path: "x.txt" }, content: [{ type: "text", text: "ok" }] } },
  { seq: 5, type: "tool/result", data: { turn: 1, step: 1, message: { toolCallId: "c1", isError: false, content: [{ type: "text", text: "ok" }] } } },
  { seq: 6, type: "assistant/message", data: {} },
  { seq: 7, type: "tool/ptc-dispatch", data: { name: "persistent_finish", isError: false, content: [{ type: "text", text: finishText("audit_required") }] } },
  { seq: 8, type: "assistant/message", data: {} },
  { seq: 9, type: "tool/ptc-dispatch", data: { name: "persistent_finish", isError: false, content: [{ type: "text", text: finishText("accepted") }] } },
]
const sessionR = makeSession("r1", acceptedEvents)
const mainR = makeAgent("r1", sessionR)
hR.agents.set("r1", mainR.agent)
await hR.fireAsync("agent/created", { agent: mainR.agent })
await hR.fireAsync("agent/turn-stopping", { agent: mainR.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainR.steered.length, 0) // accepted recovered -> no warning
const reloadFinish = await hR.tools.get("persistent_finish").execute({ status: "completed", summary: "again", verification: "log reviewed again", evidence: [{ tool: "write", target: "x.txt", result: "ok" }] }, { agent: mainR.agent })
assert.equal(reloadFinish.phase, "accepted")

const hA = await createHarness({ auditRounds: 1, stallLimit: 3 })
const auditEvents = [
  { seq: 1, type: "turn/start", data: { turn: 1 } },
  { seq: 2, type: "assistant/message", data: {} },
  { seq: 3, type: "tool/ptc-dispatch", data: { name: "write", isError: false, arguments: { file_path: "x.txt" }, content: [{ type: "text", text: "ok" }] } },
  { seq: 4, type: "assistant/message", data: {} },
  { seq: 5, type: "tool/ptc-dispatch", data: { name: "persistent_finish", isError: false, content: [{ type: "text", text: finishText("audit_required") }] } },
]
const sessionA = makeSession("a9", auditEvents)
const mainA = makeAgent("a9", sessionA)
hA.agents.set("a9", mainA.agent)
await hA.fireAsync("agent/created", { agent: mainA.agent })
const ev = [{ tool: "write", target: "x.txt", result: "ok" }]
const stillAudit = await hA.tools.get("persistent_finish").execute({ status: "completed", summary: "built", verification: "tests pass again", evidence: ev }, { agent: mainA.agent })
assert.equal(stillAudit.phase, "audit_required")
hA.fire("session/event", sessionA, { type: "assistant/message" })
const afterAudit = await hA.tools.get("persistent_finish").execute({ status: "completed", summary: "built", verification: "tests + review done", evidence: ev }, { agent: mainA.agent })
assert.equal(afterAudit.phase, "accepted")

const hP = await createHarness({ auditRounds: 1, stallLimit: 3 })
const progressEvents = [
  { seq: 1, type: "turn/start", data: { turn: 1 } },
  { seq: 2, type: "assistant/message", data: {} },
  { seq: 3, type: "tool/call", data: { callId: "c1", name: "write", arguments: JSON.stringify({ file_path: "native.txt" }) } },
  { seq: 4, type: "tool/result", data: { turn: 1, step: 1, message: { toolCallId: "c1", isError: false, content: [{ type: "text", text: "written" }] } } },
  { seq: 5, type: "tool/ptc-dispatch", data: { name: "pwsh", isError: true, arguments: { command: "false" }, content: [{ type: "text", text: "failed" }] } },
  { seq: 6, type: "tool/ptc-dispatch", data: { name: "mcp__docs__read", isError: false, arguments: { url: "x" }, content: [{ type: "text", text: "read" }] } },
]
const sessionP = makeSession("p9", progressEvents)
const mainP = makeAgent("p9", sessionP)
hP.agents.set("p9", mainP.agent)
await hP.fireAsync("agent/created", { agent: mainP.agent })
await hP.fireAsync("agent/turn-stopping", { agent: mainP.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainP.steered.length, 1)
assert.match(mainP.steered[0].content[0].text, /自动续跑/)
const recoveredAudit = await hP.tools.get("persistent_finish").execute({ status: "completed", summary: "built", verification: "tests passed natively", evidence: [{ tool: "write", target: "native.txt", result: "written" }] }, { agent: mainP.agent })
assert.equal(recoveredAudit.phase, "audit_required")

const hW = await createHarness({ auditRounds: 1, stallLimit: 3 })
const afterAcceptEvents = [
  { seq: 1, type: "turn/start", data: { turn: 1 } },
  { seq: 2, type: "assistant/message", data: {} },
  { seq: 3, type: "tool/ptc-dispatch", data: { name: "write", isError: false, arguments: { file_path: "x.txt" }, content: [{ type: "text", text: "ok" }] } },
  { seq: 4, type: "assistant/message", data: {} },
  { seq: 5, type: "tool/ptc-dispatch", data: { name: "persistent_finish", isError: false, content: [{ type: "text", text: finishText("audit_required") }] } },
  { seq: 6, type: "assistant/message", data: {} },
  { seq: 7, type: "tool/ptc-dispatch", data: { name: "persistent_finish", isError: false, content: [{ type: "text", text: finishText("accepted") }] } },
  { seq: 8, type: "assistant/message", data: {} },
  { seq: 9, type: "tool/ptc-dispatch", data: { name: "edit", isError: false, arguments: { file_path: "x.txt" }, content: [{ type: "text", text: "edited" }] } },
]
const sessionW = makeSession("w9", afterAcceptEvents)
const mainW = makeAgent("w9", sessionW)
hW.agents.set("w9", mainW.agent)
await hW.fireAsync("agent/created", { agent: mainW.agent })
await hW.fireAsync("agent/turn-stopping", { agent: mainW.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainW.steered.length, 1)
assert.match(mainW.steered[0].content[0].text, /自动续跑/)
const reaudit = await hW.tools.get("persistent_finish").execute({ status: "completed", summary: "edited more", verification: "tests rerun after edit", evidence: [{ tool: "edit", target: "x.txt", result: "edited" }] }, { agent: mainW.agent })
assert.equal(reaudit.phase, "audit_required")

// --- 15e. replay parses JSON-string arguments so evidence targets are not empty ---
const hS = await createHarness({ auditRounds: 1, stallLimit: 3 })
const stringArgEvents = [
  { seq: 1, type: "turn/start", time: Date.now(), data: { turn: 1 } },
  { seq: 2, type: "assistant/message", time: Date.now(), data: {} },
  { seq: 3, type: "tool/ptc-dispatch", time: Date.now(), data: { name: "write", isError: false, arguments: JSON.stringify({ file_path: "str-args.txt" }), content: [{ type: "text", text: "ok" }] } },
]
const sessionS = makeSession("s9", stringArgEvents)
const mainS = makeAgent("s9", sessionS)
hS.agents.set("s9", mainS.agent)
await hS.fireAsync("agent/created", { agent: mainS.agent })
await hS.fireAsync("agent/turn-stopping", { agent: mainS.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainS.steered.length, 1)
assert.match(mainS.steered[0].content[0].text, /自动续跑/)
const wrongTarget = await hS.tools.get("persistent_finish").execute({ status: "completed", summary: "wrote", verification: "wrote str-args file", evidence: [{ tool: "write", target: "different-name.txt", result: "ok" }] }, { agent: mainS.agent })
assert.equal(wrongTarget.phase, "evidence-required") // target parsed from JSON string args; wrong target rejected
const rightTarget = await hS.tools.get("persistent_finish").execute({ status: "completed", summary: "wrote", verification: "wrote str-args file", evidence: [{ tool: "write", target: "str-args.txt", result: "ok" }] }, { agent: mainS.agent })
assert.equal(rightTarget.phase, "audit_required")

// --- 15f. continuations and turn start time are rebuilt from durable log ---
const notice = (seq) => ({ seq, type: "user/message", time: Date.now(), data: { id: "n" + seq, source: { kind: "persistent-mode", form: "notice", summary: "持久模式：自动续跑" }, content: [{ type: "text", text: "go on" }] } })
const hC = await createHarness({ auditRounds: 1, stallLimit: 0, maxContinuations: 2, maxMinutes: 0 })
const eventsC = [{ seq: 1, type: "turn/start", time: Date.now(), data: { turn: 1 } }, notice(2), notice(3)]
const sessionC = makeSession("c1", eventsC)
const mainC = makeAgent("c1", sessionC)
hC.agents.set("c1", mainC.agent)
await hC.fireAsync("agent/created", { agent: mainC.agent })
await hC.fireAsync("agent/turn-stopping", { agent: mainC.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainC.steered.length, 0) // two prior auto-continues recovered -> cap reached
const hC2 = await createHarness({ auditRounds: 1, stallLimit: 0, maxContinuations: 2, maxMinutes: 0 })
const sessionC2 = makeSession("c2", [{ seq: 1, type: "turn/start", time: Date.now(), data: { turn: 1 } }, notice(2)])
const mainC2 = makeAgent("c2", sessionC2)
hC2.agents.set("c2", mainC2.agent)
await hC2.fireAsync("agent/created", { agent: mainC2.agent })
await hC2.fireAsync("agent/turn-stopping", { agent: mainC2.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainC2.steered.length, 1) // one prior auto-continue -> still under cap, can steer once more
const hTime = await createHarness({ auditRounds: 1, stallLimit: 0, maxContinuations: 0, maxMinutes: 1 })
const sessionTime = makeSession("t2", [{ seq: 1, type: "turn/start", time: Date.now() - 120000, data: { turn: 1 } }])
const mainTime = makeAgent("t2", sessionTime)
hTime.agents.set("t2", mainTime.agent)
await hTime.fireAsync("agent/created", { agent: mainTime.agent })
await hTime.fireAsync("agent/turn-stopping", { agent: mainTime.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainTime.steered.length, 0) // turn started 2 minutes ago -> maxMinutes=1 brake applies after reload

// --- 15g. failed productive attempts still require an audit round for completed claims ---
const hFail = await createHarness({ auditRounds: 1, stallLimit: 3 })
const sessionFail = { id: "ff1" }
const mainFail = makeAgent("ff1", sessionFail)
hFail.agents.set("ff1", mainFail.agent)
hFail.fire("session/event", sessionFail, { type: "turn/start", data: { turn: 1 } })
hFail.fire("tools/result", { name: "write", agent: mainFail.agent, arguments: { file_path: "x.txt" } }, { isError: true })
hFail.fire("session/event", sessionFail, { type: "assistant/message" })
const failClaim1 = await hFail.tools.get("persistent_finish").execute({ status: "completed", summary: "wrote", verification: "write retried and succeeded" }, { agent: mainFail.agent })
assert.equal(failClaim1.phase, "audit_required") // a failed productive attempt forces verification, no silent acceptance
hFail.fire("session/event", sessionFail, { type: "assistant/message" })
const failClaim2 = await hFail.tools.get("persistent_finish").execute({ status: "completed", summary: "wrote", verification: "confirmed nothing was actually changed" }, { agent: mainFail.agent })
assert.equal(failClaim2.phase, "accepted")

// --- 15h. wall-clock brake acts mid-turn: graceful wrap-up, hard cancel only if model keeps calling tools ---
const hMid = await createHarness({ auditRounds: 1, stallLimit: 0, maxMinutes: 0.0001, maxContinuations: 0 }) // ~6ms
const sessionMid = { id: "mid1" }
const mainMid = makeAgent("mid1", sessionMid)
const cancels = []
mainMid.agent.cancel = cause => { cancels.push(cause) }
hMid.agents.set("mid1", mainMid.agent)
hMid.fire("session/event", sessionMid, { type: "turn/start", data: { turn: 1 } })
await new Promise(resolve => setTimeout(resolve, 25))
hMid.fire("session/event", sessionMid, { type: "assistant/message", data: { message: { content: [{ type: "tool-call" }] } } })
assert.equal(cancels.length, 1)
assert.equal(cancels[0].kind, "hook")
assert.match(cancels[0].reason, /maxMinutes/)
hMid.fire("session/event", sessionMid, { type: "assistant/message", data: { message: { content: [{ type: "tool-call" }] } } })
assert.equal(cancels.length, 1) // cancel only once

// At expiry on a tool result: ask for a wrap-up summary first (no immediate cancel)
const hMid2 = await createHarness({ auditRounds: 1, stallLimit: 0, maxMinutes: 0.0001, maxContinuations: 0 })
const sessionMid2 = { id: "mid2" }
const mainMid2 = makeAgent("mid2", sessionMid2)
const cancels2 = []
mainMid2.agent.cancel = cause => { cancels2.push(cause) }
hMid2.agents.set("mid2", mainMid2.agent)
hMid2.fire("session/event", sessionMid2, { type: "turn/start", data: { turn: 1 } })
await new Promise(resolve => setTimeout(resolve, 25))
hMid2.fire("tools/result", { name: "write", agent: mainMid2.agent, arguments: { file_path: "y.txt" } }, { isError: false })
assert.equal(cancels2.length, 0) // not cancelled immediately; wrap-up requested instead
assert.equal(mainMid2.steered.length, 1)
assert.match(mainMid2.steered[0].content[0].text, /时间上限已到/)
assert.equal(mainMid2.steered[0].source.kind, "persistent-mode")
hMid2.fire("session/event", sessionMid2, { type: "assistant/message", data: { message: { content: [{ type: "text", text: "summary for user" }] } } })
assert.equal(cancels2.length, 0) // model honored wrap-up with a text answer; no hard cancel
await hMid2.fireAsync("agent/turn-stopping", { agent: mainMid2.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainMid2.steered.length, 1) // no extra auto-continue after wrap-up

// If the model ignores the wrap-up and emits tool calls anyway -> hard cancel
const hMid3 = await createHarness({ auditRounds: 1, stallLimit: 0, maxMinutes: 0.0001, maxContinuations: 0 })
const sessionMid3 = { id: "mid3" }
const mainMid3 = makeAgent("mid3", sessionMid3)
const cancels3 = []
mainMid3.agent.cancel = cause => { cancels3.push(cause) }
hMid3.agents.set("mid3", mainMid3.agent)
hMid3.fire("session/event", sessionMid3, { type: "turn/start", data: { turn: 1 } })
await new Promise(resolve => setTimeout(resolve, 25))
hMid3.fire("tools/result", { name: "write", agent: mainMid3.agent, arguments: { file_path: "z.txt" } }, { isError: false })
assert.equal(cancels3.length, 0)
assert.equal(mainMid3.steered.length, 1)
hMid3.fire("session/event", sessionMid3, { type: "assistant/message", data: { message: { content: [{ type: "tool-call" }] } } })
assert.equal(cancels3.length, 1) // ignored wrap-up -> hook cancel
assert.equal(cancels3[0].kind, "hook")
assert.match(cancels3[0].reason, /maxMinutes/)

// Expiry on a plain text answer: let it conclude the turn without cancelling or steering
const hMid4 = await createHarness({ auditRounds: 1, stallLimit: 0, maxMinutes: 0.0001, maxContinuations: 0 })
const sessionMid4 = { id: "mid4" }
const mainMid4 = makeAgent("mid4", sessionMid4)
const cancels4 = []
mainMid4.agent.cancel = cause => { cancels4.push(cause) }
hMid4.agents.set("mid4", mainMid4.agent)
hMid4.fire("session/event", sessionMid4, { type: "turn/start", data: { turn: 1 } })
await new Promise(resolve => setTimeout(resolve, 25))
hMid4.fire("session/event", sessionMid4, { type: "assistant/message", data: { message: { content: [{ type: "text", text: "final answer" }] } } })
assert.equal(cancels4.length, 0)
assert.equal(mainMid4.steered.length, 0)
await hMid4.fireAsync("agent/turn-stopping", { agent: mainMid4.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainMid4.steered.length, 0)

// --- 16. rebuild failure fails safe: no auto-continue, completed still audited ---
const hF = await createHarness({ auditRounds: 1, stallLimit: 3 })
const sessionF = { id: 'f1', seq: 5, readEvents: () => Promise.reject(new Error('storage unavailable')) }
const mainF = makeAgent("f1", sessionF)
hF.agents.set("f1", mainF.agent)
await hF.fireAsync("agent/created", { agent: mainF.agent })
await hF.fireAsync("agent/turn-stopping", { agent: mainF.agent, turn: 1, signal: { aborted: false } })
assert.equal(mainF.steered.length, 0) // no spurious warning when state unknown
const failClaim = await hF.tools.get("persistent_finish").execute({ status: "completed", summary: "done", verification: "tests passed after recovery" }, { agent: mainF.agent })
assert.equal(failClaim.phase, "audit_required") // unknown progress -> conservative audit

// --- 17. aborted signal does not steer ---
steered.length = 0
startTurn(9)
await stopTurn(9, true)
assert.equal(steered.length, 0)

// --- 18. dispose restores wrapped methods and registrations ---
h.dispose()
assert.equal(h.llm.resolveModelInfo, h.orig.resolveModelInfo)
assert.equal(h.llm.resolveCallConfig, h.orig.resolveCallConfig)
assert.equal(h.llm.prepareCall, h.orig.prepareCall)
assert.equal(h.sections.size, 0)
assert.equal(h.tools.size, 0)

console.log('ALL HOST SMOKE TESTS PASSED (v2.2: failed-attempt audit, mid-turn time brake, plus v2.0/v2.1 behaviors)')