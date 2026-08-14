// ============================================================
// dsh-suggest 最小可运行原型 —— Host 半部分
// 功能:回答结束后,取最近一条用户消息,让会话模型(无思考)
// 生成 1 个后续问题,通过 harness RPC 返回给浏览器端。
// 运行方式:同正式版 —— cordis_define(code.host=本文件,
// code.client=client.js)后 cordis_run。
// ============================================================
const NL = String.fromCharCode(10)

return {
  apply(ctx) {
    const llm = ctx.get('llm')
    if (llm === undefined) return

    harness.handle('suggest', async (args) => {
      try {
        const input = args !== null && typeof args === 'object' ? args : {}
        const sessionId = input.sessionId
        const seq = input.seq
        if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'invalid request' }

        const sessions = ctx.get('sessions')
        const session = sessions === undefined ? undefined : sessions.get(sessionId)
        if (session === undefined) return { ok: false, error: 'session not live' }

        // 取锚点(收尾 seq)之前的最后一条用户消息
        let userText = ''
        for (const event of session.events) {
          if (typeof seq === 'number' && event.seq > seq) break
          if (event.type !== 'user/message') continue
          const data = event.data
          if (data === null || data === undefined || data.source === null || data.source === undefined || data.source.kind !== 'user') continue
          const content = data.content
          if (!Array.isArray(content)) continue
          const text = content.filter((block) => block !== null && block !== undefined && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
          if (text.trim() !== '') userText = text
        }
        if (userText === '') return { ok: false, error: 'no user text' }

        // 复用会话的模型路由;reasoningEffort 'off' 关闭思考
        const header = session.requestHeader()
        if (header === null || header === undefined || header.config === null || header.config === undefined) {
          return { ok: false, error: 'no model route' }
        }
        const prompt = '用户刚刚说:「' + userText.slice(0, 500) + '」' + NL + NL + '生成 1 个用户接下来最可能主动问的后续问题,只输出这个问题本身,不要任何解释。'

        let text = ''
        for await (const chunk of llm.stream({
          provider: header.config.provider,
          model: header.config.model,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          reasoningEffort: 'off',
          sessionId,
        })) {
          if (chunk !== null && chunk !== undefined && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        }
        const item = text.trim()
        return item === '' ? { ok: false, error: 'empty output' } : { ok: true, items: [item.slice(0, 100)] }
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error) }
      }
    })
  },
}
