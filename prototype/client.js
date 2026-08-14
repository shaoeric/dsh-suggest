// ============================================================
// dsh-suggest 最小可运行原型 —— Client 半部分
// 功能:在每轮回答下方的 turnTail 链插槽注册一个条目,
// 组件挂载后通过 host.call 拉取 1 条推荐,渲染为一个按钮;
// 点击按钮 = setDraft + submit 直接发给 Agent。
// ============================================================
return {
  apply(ctx) {
    const slots = ctx.get('slots')
    if (slots === undefined) return

    slots.inject('conversation.chat.turnTail', () => slots.register({
      name: 'conversation.chat.turnTail',
      priority: -1,
      select(owner) {
        // 认领每个已完成的轮次;返回值会成为组件的 matched prop
        if (owner === null || owner === undefined || owner.turn === null || owner.turn === undefined) return null
        return { turn: owner.turn.turn, seq: owner.seq }
      },
    }, MiniView))
  },
}

function MiniView(props) {
  const matched = props.matched
  const sessionId = props.sessionId
  const inputActions = props.inputActions

  const [item, setItem] = React.useState(null)

  const turnNumber = matched !== null && matched !== undefined ? matched.turn : undefined
  const anchorSeq = matched !== null && matched !== undefined ? matched.seq : undefined

  React.useEffect(() => {
    if (typeof sessionId !== 'string' || typeof turnNumber !== 'number') return
    let cancelled = false
    host.call('suggest', { sessionId, turn: turnNumber, seq: anchorSeq })
      .then((result) => {
        if (cancelled) return
        if (result !== null && result !== undefined && result.ok === true && Array.isArray(result.items) && result.items.length > 0) {
          setItem(String(result.items[0]))
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [sessionId, turnNumber, anchorSeq])

  if (item === null) return null

  return React.createElement(
    'div',
    { style: { padding: '4px 0' } },
    React.createElement(
      'button',
      {
        type: 'button',
        onClick: () => {
          if (inputActions === null || inputActions === undefined) return
          inputActions.setDraft(item)
          inputActions.submit()
        },
        style: {
          border: '1px solid var(--dsw-alias-border-l1)',
          borderRadius: 8,
          background: 'var(--dsw-alias-bg-layer-1)',
          color: 'var(--dsw-alias-label-primary)',
          padding: '4px 10px',
          cursor: 'pointer',
          fontFamily: 'inherit',
          fontSize: 13,
        },
      },
      '💡 ' + item,
    ),
  )
}
