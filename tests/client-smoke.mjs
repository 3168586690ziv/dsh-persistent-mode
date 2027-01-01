import assert from 'node:assert/strict'
let registeredModule = null
globalThis.window = { __ModuleLoader__: { load(mod) { registeredModule = mod } } }
await import("../client.js")
assert.equal(registeredModule.id, "@local/dsh-persistent-mode")
const fakeReact = {
  createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
  Fragment: "Fragment",
  useState(initial) { return [typeof initial === "function" ? initial() : initial, () => {}] },
}
const mod = registeredModule.factory((name) => { if (name === "react") return fakeReact; throw new Error("unexpected require " + name) })
assert.deepEqual(mod.inject, ["slots", "locale"])
const effects = []
const registeredSlots = []
const localeDicts = []
const ctx = {
  effect(fn) { effects.push(fn()) },
  locale: { register(ns, dict) { localeDicts.push([ns, dict]); return () => {} } },
  slots: {
    inject(key, cb) { cb() },
    register(opts, component) { registeredSlots.push([opts, component]); return () => {} },
  },
  inject(deps, cb) { cb(ctx) },
}
mod.apply(ctx)
assert.equal(localeDicts.length, 1)
assert.equal(localeDicts[0][0], "persistent-mode")
assert.equal(typeof localeDicts[0][1].zh.title, "string")
const names = registeredSlots.map(([opts]) => opts.name)
assert.deepEqual(names, ["conversation.composer.dock", "conversation.input.model.options", "conversation.input.model.pane"])
const dock = registeredSlots.find(([opts]) => opts.name === "conversation.composer.dock")[1]
const row = registeredSlots.find(([opts]) => opts.name === "conversation.input.model.options")[1]
const pane = registeredSlots.find(([opts]) => opts.name === "conversation.input.model.pane")[1]
const t = (k) => "T:" + k
const proj = (effort) => (key, selector) => selector === undefined ? { next: { reasoningEffort: effort } } : selector({ next: { reasoningEffort: effort } })
// Dock hidden when not persistent / undefined projection; shown when persistent
assert.equal(dock({ useProjection: proj("high"), t }), null)
assert.equal(dock({ useProjection: (key, selector) => selector(undefined), t }), null)
const dockEl = dock({ useProjection: proj("persistent"), t })
assert.equal(dockEl.type, "Fragment")
assert.equal(dockEl.children[1].props.className, "dsh-pm-dock")
// Menu row shows state and opens pane
let opened = null
const rowEl = row({ useProjection: proj("persistent"), locked: false, openPane: (p) => { opened = p }, t })
const button = rowEl.children[1]
assert.equal(button.type, "button")
assert.equal(button.props.role, "menuitem")
button.props.onClick()
assert.deepEqual(opened, { key: "persistent-mode", title: "T:title" })
// Pane renders a switch with correct aria-checked
const paneEl = pane({ useProjection: proj("persistent"), locked: false, setPersistent: async () => {}, reportFailure: () => {}, t })
const paneRoot = paneEl.children[1]
const switchButton = paneRoot.children[0].children[1]
assert.equal(switchButton.props.role, "switch")
assert.equal(switchButton.props["aria-checked"], "true")
const paneOff = pane({ useProjection: proj("high"), locked: false, setPersistent: async () => {}, reportFailure: () => {}, t })
assert.equal(paneOff.children[1].children[0].children[1].props["aria-checked"], "false")
// Pane setPersistent injection wired
const paneReg = registeredSlots.find(([opts]) => opts.name === "conversation.input.model.pane")[0]
const injected = paneReg.inject("s1")
assert.equal(typeof injected.setPersistent, "function")
console.log('ALL CLIENT SMOKE TESTS PASSED')
