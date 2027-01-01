/**
 * Persistent mode client UI: composer status line, model-menu entry, and a
 * detail pane with an enable/disable switch. Plain browser module factory;
 * no Harness Client package imports.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-persistent-mode',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'persistent-mode'
    const PERSISTENT = 'persistent'

    const zh = {
      title: '持久模式',
      menuLabel: '持久模式',
      stateOn: '已开启',
      stateOff: '未开启',
      paneIntro: '「持久」是给所有模型增加的持续工作档位：模型想收工时会被拉回来继续对照目标与验收标准工作；有实际产出（写改文件、执行命令等）的任务在申报完成后还要强制经过挑刺自检，确认真正做好才放行。纯读取检查不算进展，连续多次无实质产出会自动暂停续跑。不设 token 预算上限，底层自动使用该模型可用的最高原生推理强度。',
      paneHint: '开启方式：点下方开关，或在「推理强度」里选择「持久」；切回其他档位即可关闭。持久模式只作用于当前会话，不会改动新会话的默认档位。',
      toggleLabel: '为当前会话开启或关闭持久模式',
      failed: '切换持久模式失败',
      dockActive: '∞ 持久模式已开启',
      dockHint: '自动续跑 · 强制自检 · 无进展自动暂停',
    }

    const en = {
      title: 'Persistent mode',
      menuLabel: 'Persistent mode',
      stateOn: 'On',
      stateOff: 'Off',
      paneIntro: '持久 adds a continuous-work tier to every model: when the model tries to stop early it is brought back to keep working against your goal and acceptance criteria. Tasks that produced real output (file writes/edits, commands) must pass an adversarial audit round after declaring completion before the turn is allowed to end. No token budget cap is imposed, and the model\'s highest native reasoning effort is used under the hood.',
      paneHint: 'Turn it on with the switch below, or pick 持久 under reasoning effort; picking any other effort turns it off. Persistent mode applies to this session only and does not change the default for new sessions.',
      toggleLabel: 'Enable or disable persistent mode for this session',
      failed: 'Could not switch persistent mode',
      dockActive: '∞ Persistent mode on',
      dockHint: 'Auto-continue · mandatory audit · auto-pause on no progress',
    }

    const CSS_TEXT = [
      '.dsh-pm-dock { display: flex; align-items: center; flex-wrap: wrap; column-gap: 6px; row-gap: 2px; box-sizing: border-box; width: 100%; padding: 2px 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }',
      '.dsh-pm-dot { flex: none; width: 6px; height: 6px; border-radius: 999px; background: var(--dsw-alias-brand-primary); }',
      '.dsh-pm-dock-text { flex: none; font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '.dsh-pm-dock-hint { min-width: 0; color: var(--dsw-alias-label-secondary); opacity: 0.8; }',
      '.dsh-pm-menu-row { display: flex; align-items: center; gap: 6px; box-sizing: border-box; width: 100%; height: 34px; padding: 0 8px; border: 0; border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; font-weight: 400; line-height: 20px; text-align: start; cursor: pointer; }',
      '.dsh-pm-menu-row:disabled { opacity: 0.5; cursor: default; }',
      '.dsh-pm-menu-row:focus-visible { outline: none; background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsh-pm-menu-label { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '.dsh-pm-menu-state { flex: none; color: var(--dsw-alias-label-secondary); }',
      '.dsh-pm-chevron { flex: none; width: 12px; height: 12px; color: var(--dsw-alias-label-secondary); }',
      '@media (hover: hover) { .dsh-pm-menu-row:not(:disabled):hover { background: var(--dsw-alias-interactive-bg-hover); } }',
      '.dsh-pm-pane { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
      '.dsh-pm-pane-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 34px; padding: 0 8px; border-radius: var(--dsw-radius-md); color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; }',
      '.dsh-pm-pane-label { min-width: 0; overflow-wrap: anywhere; }',
      '.dsh-pm-pane-desc { margin: 0; padding: 4px 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }',
      '.dsh-pm-pane-error { margin: 0; padding: 4px 8px; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }',
      '.dsh-pm-switch { position: relative; flex: none; width: 34px; height: 20px; padding: 0; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l2); cursor: pointer; transition: background 0.15s ease; }',
      '.dsh-pm-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary); }',
      '.dsh-pm-switch:disabled { opacity: 0.5; cursor: default; }',
      '.dsh-pm-switch:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }',
      '.dsh-pm-switch-thumb { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 999px; background: var(--dsw-alias-bg-base); transition: transform 0.15s ease; }',
      '.dsh-pm-switch[aria-checked="true"] .dsh-pm-switch-thumb { transform: translateX(14px); }',
    ].join('\n')

    function isPersistentSelection(projection) {
      return projection !== null && projection !== undefined && projection.next !== null && projection.next !== undefined && projection.next.reasoningEffort === PERSISTENT
    }

    function translate(props, key) {
      if (typeof props.t === 'function') return props.t(key)
      return en[key] !== undefined ? en[key] : key
    }

    function PersistentDock(props) {
      const active = props.useProjection('modelSelection', isPersistentSelection)
      if (active !== true) return null
      const t = (key) => translate(props, key)
      return h(React.Fragment, null,
        h('style', { key: 'dsh-pm-style' }, CSS_TEXT),
        h('div', { className: 'dsh-pm-dock', role: 'status' },
          h('span', { className: 'dsh-pm-dot', 'aria-hidden': true }),
          h('span', { className: 'dsh-pm-dock-text' }, t('dockActive')),
          h('span', { className: 'dsh-pm-dock-hint' }, t('dockHint'))
        )
      )
    }

    function PersistentMenuRow(props) {
      const active = props.useProjection('modelSelection', isPersistentSelection)
      const t = (key) => translate(props, key)
      return h(React.Fragment, null,
        h('style', { key: 'dsh-pm-style' }, CSS_TEXT),
        h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'dsh-pm-menu-row',
          'data-model-menu-pane': 'persistent-mode',
          disabled: props.locked === true,
          onClick: () => props.openPane({ key: 'persistent-mode', title: t('title') }),
        },
          h('span', { className: 'dsh-pm-menu-label' }, t('menuLabel')),
          h('span', { className: 'dsh-pm-menu-state' }, t(active === true ? 'stateOn' : 'stateOff')),
          h('svg', { className: 'dsh-pm-chevron', viewBox: '0 0 12 12', width: 12, height: 12, 'aria-hidden': true },
            h('path', { d: 'M4.2 2.4 7.8 6 4.2 9.6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' })
          )
        )
      )
    }

    function PersistentPane(props) {
      const active = props.useProjection('modelSelection', isPersistentSelection) === true
      const t = (key) => translate(props, key)
      const [pending, setPending] = React.useState(false)
      const [localError, setLocalError] = React.useState(null)
      const toggle = () => {
        if (pending || props.locked === true) return
        setPending(true)
        setLocalError(null)
        Promise.resolve()
          .then(() => props.setPersistent(!active))
          .catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            setLocalError(message)
            props.reportFailure(t('failed') + ': ' + message)
          })
          .finally(() => { setPending(false) })
      }
      return h(React.Fragment, null,
        h('style', { key: 'dsh-pm-style' }, CSS_TEXT),
        h('div', { className: 'dsh-pm-pane' },
          h('div', { className: 'dsh-pm-pane-row' },
            h('span', { className: 'dsh-pm-pane-label' }, t('menuLabel')),
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': active ? 'true' : 'false',
              'aria-label': t('toggleLabel'),
              className: 'dsh-pm-switch',
              disabled: props.locked === true || pending,
              autoFocus: true,
              onClick: toggle,
            }, h('span', { className: 'dsh-pm-switch-thumb' }))
          ),
          h('p', { className: 'dsh-pm-pane-desc' }, t('paneIntro')),
          h('p', { className: 'dsh-pm-pane-desc' }, t('paneHint')),
          localError !== null ? h('p', { className: 'dsh-pm-pane-error', role: 'alert' }, localError) : null
        )
      )
    }

    function normalEffortFor(model) {
      const reasoning = model !== undefined && model !== null ? model.reasoning : undefined
      const efforts = reasoning !== undefined && Array.isArray(reasoning.efforts) ? reasoning.efforts : []
      const def = reasoning !== undefined ? reasoning.defaultEffort : undefined
      if (typeof def === 'string' && def !== PERSISTENT && efforts.some(e => e.id === def)) return def
      for (let i = efforts.length - 1; i >= 0; i--) {
        const effort = efforts[i]
        if (effort === null || typeof effort !== 'object' || typeof effort.id !== 'string') continue
        if (effort.id === PERSISTENT || effort.id === 'default' || effort.id === 'off' || effort.id === 'none') continue
        return effort.id
      }
      return undefined
    }

    const PREVIOUS_KEY_PREFIX = 'dsh-persistent-mode:previous-effort:'
    function readStoredPrevious(sessionId) {
      try {
        if (typeof localStorage === 'undefined') return null
        const raw = localStorage.getItem(PREVIOUS_KEY_PREFIX + String(sessionId))
        return raw === null ? null : JSON.parse(raw)
      } catch {
        return null
      }
    }
    function writeStoredPrevious(sessionId, value) {
      try {
        if (typeof localStorage === 'undefined') return
        localStorage.setItem(PREVIOUS_KEY_PREFIX + String(sessionId), JSON.stringify(value))
      } catch {}
    }
    function clearStoredPrevious(sessionId) {
      try {
        if (typeof localStorage === 'undefined') return
        localStorage.removeItem(PREVIOUS_KEY_PREFIX + String(sessionId))
      } catch {}
    }

    function makeSetPersistent(scope, sessionId) {
      return async function setPersistent(enabled) {
        const directory = scope.modelDirectories.directoryFor(sessionId)
        if (enabled) await directory.load().catch(() => undefined)
        const snapshot = directory.store.getSnapshot()
        const current = snapshot.current
        if (current === null || current === undefined) throw new Error("This session has no model selection yet.")
        let selection
        if (enabled) {
          if (current.reasoningEffort !== PERSISTENT) {
            writeStoredPrevious(sessionId, { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort })
          }
          selection = { provider: current.provider, model: current.model, reasoningEffort: PERSISTENT }
        } else {
          let model
          for (const group of snapshot.groups !== undefined ? snapshot.groups : []) {
            if (group.id !== current.provider) continue
            model = (group.models !== undefined ? group.models : []).find(m => m.id === current.model)
          }
          const previous = readStoredPrevious(sessionId)
          let effort
          const canRestore = previous !== null && previous !== undefined && previous.provider === current.provider && previous.model === current.model
          if (canRestore) {
            if (previous.reasoningEffort === undefined || previous.reasoningEffort === null) {
              effort = undefined
            } else if (previous.reasoningEffort !== PERSISTENT) {
              const efforts = model !== undefined && model !== null && model.reasoning !== undefined && Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : []
              effort = efforts.some(e => e.id === previous.reasoningEffort) ? previous.reasoningEffort : normalEffortFor(model)
            } else {
              effort = normalEffortFor(model)
            }
          } else {
            effort = normalEffortFor(model)
          }
          selection = { provider: current.provider, model: current.model }
          if (effort !== undefined) selection.reasoningEffort = effort
        }
        const result = await directory.select(selection)
        if (result === undefined) throw new Error("Model selection is unavailable for this session.")
        if (!result.ok) throw new Error(result.error !== undefined && result.error !== null && typeof result.error.message === 'string' ? result.error.message : 'Selection failed.')
        if (!enabled) clearStoredPrevious(sessionId)
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: zh, en: en }), 'persistent-mode: dictionaries')
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'persistent-mode', order: 2, locale: NS,
        }, PersistentDock))
        ctx.inject(['modelDirectories'], (scope) => {
          scope.slots.inject('conversation.input.model.options', () => scope.slots.register({
            name: 'conversation.input.model.options', id: 'persistent-mode', order: 5, locale: NS,
          }, PersistentMenuRow))
          scope.slots.inject('conversation.input.model.pane', () => scope.slots.register({
            name: 'conversation.input.model.pane', key: 'persistent-mode', locale: NS,
            inject: (sessionId) => ({ setPersistent: makeSetPersistent(scope, sessionId) }),
          }, PersistentPane))
        })
      },
    }
  },
})