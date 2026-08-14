// ============================================================
// dsh-suggest — 正式 Harness 插件(浏览器 client 半)
// 注册 conversation.chat.turnTail 链插槽,挂载 suggest Remote,
// 渲染 3 个可点击/可编辑的推荐后续问题。
//
// 由动态插件 client.js 改造而来:
//   - React 全局 → require('react')
//   - styles.insert(CSS) → document.head.appendChild(style)
//   - host.call('recommendations', ...) → suggest.recommendations(...)
//     (经 Typert Remote,返回值多一层 RemoteResult 包裹,见 unwrap)
// ============================================================
window.__ModuleLoader__.load({
  id: 'dsh-suggest',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')

    const NL = String.fromCharCode(10)
    const BS = String.fromCharCode(92)

    const CSS = [
      '.dshrec-x42-root{display:flex;flex-direction:column;gap:10px;padding:6px 0 2px;min-width:0;}',
      '.dshrec-x42-section{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}',
      '.dshrec-x42-label{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:16px;font-weight:500;color:var(--dsw-alias-label-secondary);user-select:none;white-space:nowrap;}',
      '.dshrec-x42-chip{position:relative;display:inline-flex;align-items:center;max-width:100%;min-width:0;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);transition:border-color .15s ease,background-color .15s ease,transform .12s ease,box-shadow .15s ease;}',
      '.dshrec-x42-chip:hover{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2);transform:translateY(-1px);box-shadow:0 2px 10px rgba(0,0,0,.10);}',
      '.dshrec-x42-chip:focus-within{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dshrec-x42-chip-main{border:0;background:transparent;padding:6px 30px 6px 12px;font-family:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer;min-width:0;}',
      '.dshrec-x42-chip-edit{position:absolute;top:50%;right:6px;transform:translateY(-50%) scale(.7);width:20px;height:20px;padding:0;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border-l1);border-radius:50%;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);cursor:pointer;opacity:0;box-shadow:0 1px 4px rgba(0,0,0,.14);transition:opacity .15s ease,transform .12s ease,color .12s ease,border-color .12s ease;}',
      '.dshrec-x42-chip:hover .dshrec-x42-chip-edit,.dshrec-x42-chip-edit:focus-visible{opacity:1;transform:translateY(-50%) scale(1);}',
      '.dshrec-x42-chip-edit:hover{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);}',
      '.dshrec-x42-chip-edit svg{width:12px;height:12px;display:block;}',
      '.dshrec-x42-skeleton{width:190px;height:33px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);animation:dshrec-x42-pulse 1.2s ease-in-out infinite;}',
      '.dshrec-x42-list{display:flex;flex-direction:column;align-items:stretch;gap:8px;min-width:0;}',
      '.dshrec-x42-list .dshrec-x42-chip{width:100%;max-width:none;}',
      '.dshrec-x42-list .dshrec-x42-chip-main{flex:1;}',
      '.dshrec-x42-list .dshrec-x42-skeleton{width:100%;}',
      '.dshrec-x42-file{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:4px 10px;font-family:inherit;font-size:12px;line-height:16px;color:var(--dsw-alias-label-primary);cursor:pointer;transition:border-color .15s ease,color .15s ease;}',
      '.dshrec-x42-file:hover{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}',
      '.dshrec-x42-retry{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:2px 10px;font-family:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:border-color .15s ease,color .15s ease;}',
      '.dshrec-x42-retry:hover{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}',
      '.dshrec-x42-error-text{font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}',
      '@keyframes dshrec-x42-pulse{0%,100%{opacity:1}50%{opacity:.4}}',
    ].join(NL)

    const STYLE_ID = 'dsh-suggest-style'
    function injectStyles() {
      if (document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    function basename(path) {
      const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf(BS))
      return at === -1 ? path : path.slice(at + 1)
    }

    function producedFiles(turn, seq) {
      if (turn === null || turn === undefined || turn.data === null || turn.data === undefined) return []
      let data = null
      try {
        data = turn.data.get('deliverables')
      } catch (error) {
        return []
      }
      if (data === null || data === undefined || !Array.isArray(data.produced)) return []
      const paths = []
      const seen = new Set()
      for (const item of data.produced) {
        if (item === null || item === undefined || typeof item.path !== 'string') continue
        if (typeof item.seq === 'number' && typeof seq === 'number' && item.seq > seq) continue
        if (seen.has(item.path)) continue
        seen.add(item.path)
        paths.push(item.path)
        if (paths.length >= 8) break
      }
      return paths
    }

    const PENCIL = React.createElement(
      'svg',
      { viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' },
      React.createElement('path', {
        d: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
      }),
    )

    // ---- 与 host 侧一致的 strict codec + invocation 描述符 ----
    const sessionIdSchema = { parse(value) { if (typeof value !== 'string' || value.length === 0) throw new Error('invalid sessionId'); return value } }
    const turnSchema = { parse(value) { if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('invalid turn'); return value } }
    const seqSchema = { parse(value) { if (value === undefined) return undefined; if (typeof value !== 'number') throw new Error('invalid seq'); return value } }
    const resultSchema = { parse(value) { if (value === null || typeof value !== 'object') throw new Error('invalid result'); return value } }

    const INVOCATIONS = [{
      id: 'dsh-suggest#suggest/recommendations',
      service: 'suggest',
      namespace: 'suggest',
      method: 'recommendations',
      invocation: { kind: 'direct' },
      parameters: [
        { name: 'sessionId', wire: 'sessionId', source: 'json', codec: { mode: 'strict', typeSymbol: 'dsh-suggest#SessionId', schema: sessionIdSchema } },
        { name: 'turn', wire: 'turn', source: 'json', codec: { mode: 'strict', typeSymbol: 'dsh-suggest#Turn', schema: turnSchema } },
        { name: 'seq', wire: 'seq', source: 'json', codec: { mode: 'strict', typeSymbol: 'dsh-suggest#Seq', schema: seqSchema } },
      ],
      cancellation: { parameter: 'signal' },
      result: { mode: 'strict', typeSymbol: 'dsh-suggest#RecommendationsResult', schema: resultSchema },
    }]

    const REMOTE = { package: 'dsh-suggest', descriptors: INVOCATIONS }

    let suggest

    // 解开 RemoteResult 包裹:Remote 层失败(ok:false)转成 { ok:false, error:message };
    // Remote 层成功则透传业务结果 { ok:true, items } / { ok:false, error }
    function unwrap(result) {
      if (result && result.ok === true && result.value !== null && typeof result.value === 'object') {
        return result.value
      }
      const message = result && result.error ? (typeof result.error.message === 'string' ? result.error.message : String(result.error)) : 'unknown error'
      return { ok: false, error: message }
    }

    function RecommendationsView(props) {
      const matched = props.matched
      const sessionId = props.sessionId
      const inputActions = props.inputActions
      const openFile = props.openFile
      const useSession = props.useSession

      const [view, setView] = React.useState({ phase: 'loading', items: [], error: null })
      const [attempt, setAttempt] = React.useState(0)

      const turnNumber = matched !== null && matched !== undefined ? matched.turn : undefined
      const anchorSeq = matched !== null && matched !== undefined ? matched.seq : undefined

      // 新一轮开始后,上一轮的推荐项必须隐藏(避免误触直发);
      // 产物行保留,与内置 deliverables 行为一致。
      const latestTurn = typeof useSession === 'function'
        ? useSession((snapshot) => {
            const order = snapshot.chat.timeline.turnOrder
            return Array.isArray(order) && order.length > 0 ? order[order.length - 1] : -1
          })
        : -1
      const isLatest = typeof turnNumber !== 'number' || latestTurn === -1 || latestTurn === turnNumber

      React.useEffect(() => {
        if (!isLatest || typeof sessionId !== 'string' || typeof turnNumber !== 'number') return
        let cancelled = false
        setView({ phase: 'loading', items: [], error: null })
        if (suggest === undefined) {
          if (!cancelled) setView({ phase: 'error', items: [], error: 'remote not ready' })
          return
        }
        suggest.recommendations(sessionId, turnNumber, anchorSeq)
          .then((result) => {
            if (cancelled) return
            const value = unwrap(result)
            if (value.ok === true && Array.isArray(value.items)) {
              const items = value.items
                .map((item) => (item === null || item === undefined ? '' : String(item)).trim())
                .filter((item) => item !== '')
                .slice(0, 3)
              setView(items.length > 0 ? { phase: 'ready', items, error: null } : { phase: 'empty', items: [], error: null })
            } else {
              const message = value !== null && value !== undefined && typeof value.error === 'string' ? value.error : 'unknown error'
              setView({ phase: 'error', items: [], error: message })
            }
          })
          .catch((error) => {
            if (cancelled) return
            const message = error !== null && error !== undefined && typeof error.message === 'string' ? error.message : String(error)
            setView({ phase: 'error', items: [], error: message })
          })
        return () => {
          cancelled = true
        }
      }, [sessionId, turnNumber, anchorSeq, attempt, isLatest])

      const files = producedFiles(props.turn, props.seq)

      const send = (text) => {
        if (inputActions === null || inputActions === undefined) return
        inputActions.setDraft(text)
        inputActions.submit()
      }
      const fillDraft = (text) => {
        if (inputActions === null || inputActions === undefined) return
        inputActions.setDraft(text)
      }

      const children = []

      if (isLatest && (view.phase === 'loading' || view.phase === 'ready' || view.phase === 'error')) {
        let content = []
        let label = '✨ 推荐问题'
        if (view.phase === 'ready') {
          content = view.items.map((text, index) => React.createElement(
            'div',
            { className: 'dshrec-x42-chip', key: 'chip-' + index },
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dshrec-x42-chip-main',
                title: '点击直接发送给 Agent',
                onClick: () => { send(text) },
              },
              text,
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dshrec-x42-chip-edit',
                title: '填入输入框,编辑后再发送',
                'aria-label': '编辑后发送',
                onClick: (event) => {
                  if (event !== null && event !== undefined && typeof event.stopPropagation === 'function') event.stopPropagation()
                  fillDraft(text)
                },
              },
              PENCIL,
            ),
          ))
        } else if (view.phase === 'error') {
          label = '⚠️ 推荐生成失败'
          content = [
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dshrec-x42-retry',
                onClick: () => { setAttempt((current) => current + 1) },
              },
              '重试',
            ),
            React.createElement(
              'span',
              { className: 'dshrec-x42-error-text' },
              view.error === null ? '' : String(view.error),
            ),
          ]
        } else {
          content = [0, 1, 2].map((index) => React.createElement(
            'div',
            { className: 'dshrec-x42-skeleton', key: 'sk-' + index },
          ))
        }
        children.push(React.createElement(
          'div',
          { className: 'dshrec-x42-list' },
          React.createElement('span', { className: 'dshrec-x42-label' }, label),
          ...content,
        ))
      }

      if (files.length > 0) {
        children.push(React.createElement(
          'div',
          { className: 'dshrec-x42-section' },
          React.createElement('span', { className: 'dshrec-x42-label' }, '📎 产物'),
          ...files.map((path, index) => React.createElement(
            'button',
            {
              type: 'button',
              className: 'dshrec-x42-file',
              key: 'file-' + index,
              title: path,
              onClick: () => { if (typeof openFile === 'function') openFile(path) },
            },
            basename(path),
          )),
        ))
      }

      if (children.length === 0) return null
      return React.createElement('div', { className: 'dshrec-x42-root' }, ...children)
    }

    exports.name = 'dsh-suggest'
    exports.inject = ['remote', 'slots']
    exports.apply = function (ctx) {
      injectStyles()

      ctx.effect(async () => {
        const dispose = await ctx.remote.$mount(REMOTE)
        suggest = ctx.get('remote.suggest')
        if (suggest === undefined) {
          void dispose()
          throw new Error('dsh-suggest: the suggest Remote namespace did not mount')
        }
        return () => {
          suggest = undefined
          void dispose()
        }
      }, 'dsh-suggest: remote')

      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        priority: -1,
        select(owner) {
          try {
            if (owner === null || owner === undefined || owner.turn === null || owner.turn === undefined) return null
            const turn = owner.turn
            return { turn: typeof turn.turn === 'number' ? turn.turn : 0, seq: typeof owner.seq === 'number' ? owner.seq : 0 }
          } catch (error) {
            return null
          }
        },
      }, RecommendationsView))
    }

    return module.exports
  },
})
