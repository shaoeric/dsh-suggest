const NL = String.fromCharCode(10)

const SYSTEM_PROMPT = [
  '你是对话助手,负责为一段用户与 AI 助手的对话生成后续提问建议。',
  '请基于对话的最新进展,生成 3 个用户接下来最可能提出的问题或要求。',
  '要求:',
  '- 与对话内容紧密相关,具体、可执行,避免空泛;',
  '- 使用与对话相同的语言;',
  '- 每个问题不超过 40 个字;',
  '- 不要调用任何工具,不要输出任何解释;',
  '- 只输出一个 JSON 字符串数组,包含 3 个字符串元素,不要输出任何其他内容。',
].join(NL)

function errorMessage(error) {
  return error !== null && error !== undefined && typeof error.message === 'string' ? error.message : String(error)
}

function flattenText(message) {
  if (message === null || message === undefined || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block === null || block === undefined) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'tool-call') parts.push('[调用工具 ' + (typeof block.name === 'string' ? block.name : 'tool') + ']')
    else if (block.type === 'tool-result') parts.push('[工具结果]')
  }
  return parts.join(NL).trim()
}

function stripFence(text) {
  let s = text
  if (s.startsWith('```')) {
    const at = s.indexOf(NL)
    if (at !== -1) s = s.slice(at + 1)
  }
  if (s.trimEnd().endsWith('```')) {
    s = s.trimEnd()
    s = s.slice(0, s.lastIndexOf('```'))
  }
  return s.trim()
}

function stripMarker(line) {
  let s = line.trim()
  let i = 0
  while (i < s.length && s[i] >= '0' && s[i] <= '9') i++
  if (i > 0 && i < s.length && (s[i] === '.' || s[i] === '、' || s[i] === ')')) s = s.slice(i + 1).trim()
  else if (s[0] === '-' || s[0] === '*' || s[0] === '•') s = s.slice(1).trim()
  return s
}

function parseItems(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed === '') return []
  const candidate = stripFence(trimmed)
  try {
    const parsed = JSON.parse(candidate)
    if (Array.isArray(parsed)) {
      const items = parsed.map((item) => (item === null || item === undefined ? '' : String(item)).trim()).filter((item) => item !== '')
      if (items.length > 0) return items.slice(0, 3)
    }
  } catch (error) {
    // 落回按行解析
  }
  const first = String.fromCharCode(34, 39, 91, 93, 123, 125)
  return trimmed.split(NL).map(stripMarker).filter((line) => line !== '' && first.indexOf(line[0]) === -1).slice(0, 3)
}

function finishDetail(finish) {
  if (finish === null || finish === undefined) return 'no finish chunk'
  let detail = String(finish.kind)
  const failure = finish.failure
  if (failure !== null && failure !== undefined) {
    detail += ' | ' + (typeof failure.message === 'string' ? failure.message : '') + ' [' + (typeof failure.code === 'string' ? failure.code : 'unknown-code') + ']'
  }
  return detail
}

return {
  apply(ctx) {
    const llm = ctx.get('llm')
    if (llm === undefined) return

    const cache = new Map()
    const pending = new Map()
    const CACHE_LIMIT = 64
    let suggestSeq = 0

    harness.handle('recommendations', async (args) => {
      try {
        const input = args !== null && typeof args === 'object' ? args : {}
        const sessionId = input.sessionId
        const turn = input.turn
        const seq = input.seq
        if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof turn !== 'number') {
          return { ok: false, error: 'invalid request' }
        }
        const key = sessionId + '|' + turn + '|' + seq
        const hit = cache.get(key)
        if (hit !== undefined) return hit
        let inflight = pending.get(key)
        if (inflight === undefined) {
          inflight = generate(sessionId, seq).then((result) => {
            pending.delete(key)
            cache.set(key, result)
            while (cache.size > CACHE_LIMIT) {
              const oldest = cache.keys().next()
              if (oldest.done) break
              cache.delete(oldest.value)
            }
            return result
          })
          pending.set(key, inflight)
        }
        return inflight
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    })

    async function generate(sessionId, seq) {
      const anchor = typeof seq === 'number' && Number.isFinite(seq) ? seq : Number.POSITIVE_INFINITY
      const collected = await collectConversation(sessionId, anchor)
      if (collected.ok !== true) return { ok: false, error: collected.error }
      if (collected.lines.length === 0) return { ok: false, error: 'no conversation text' }
      const route = collected.route
      if (route === null || typeof route.provider !== 'string' || typeof route.model !== 'string') {
        return { ok: false, error: 'no model route available' }
      }

      const transcript = collected.lines.slice(-24).map((line) => {
        const speaker = line.role === 'user' ? '用户' : '助手'
        return speaker + '：' + line.text.slice(0, 1500)
      }).join(NL + NL)
      const userText = '以下是最近的对话记录：' + NL + NL + transcript + NL + NL + '请基于以上对话生成 3 个推荐的后续问题或要求。'

      // 优先关闭思考模式(reasoningEffort off → thinking disabled),快速生成 JSON;
      // 适配器若不支持 off(UNSUPPORTED_REASONING_EFFORT),退回默认行为重试一次。
      let outcome = null
      try {
        outcome = await runStream(route, userText, sessionId, 'off')
      } catch (error) {
        if (errorMessage(error).indexOf('UNSUPPORTED_REASONING_EFFORT') !== -1) {
          outcome = await runStream(route, userText, sessionId, undefined)
        } else {
          throw error
        }
      }
      let finish = outcome.finish
      const failureCode = finish !== null && finish !== undefined && finish.failure !== null && finish.failure !== undefined ? finish.failure.code : null
      if (failureCode === 'UNSUPPORTED_REASONING_EFFORT') {
        outcome = await runStream(route, userText, sessionId, undefined)
        finish = outcome.finish
      }

      // 优先解析已有输出:即使非 stop 结束,只要已产出可解析的内容就采用
      const items = parseItems(outcome.text)
      if (items.length > 0) return { ok: true, items: items.slice(0, 3) }
      if (finish === null || finish === undefined || finish.kind !== 'stop') {
        return { ok: false, error: 'generation did not finish cleanly (' + finishDetail(finish) + ')' }
      }
      return { ok: false, error: 'could not parse suggestions' }
    }

    async function runStream(route, userText, sessionId, effort) {
      let raw = ''
      let finish = null
      const blocks = new Map()
      const options = {
        provider: route.provider,
        model: route.model,
        system: SYSTEM_PROMPT,
        messages: [{
          id: 'dsh-sugg-' + (suggestSeq++),
          role: 'user',
          content: [{ type: 'text', text: userText }],
          source: { kind: 'plugin', plugin: 'dsh-dynamic-sugg' },
        }],
        sessionId,
      }
      if (effort !== undefined) options.reasoningEffort = effort
      for await (const chunk of llm.stream(options)) {
        if (chunk === null || chunk === undefined) continue
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
        else if (chunk.type === 'block-end' && chunk.block !== null && chunk.block !== undefined && chunk.block.type === 'text' && typeof chunk.block.text === 'string') blocks.set(chunk.index, chunk.block.text)
        else if (chunk.type === 'finish') finish = chunk
      }
      const text = blocks.size > 0 ? Array.from(blocks.entries()).sort((a, b) => a[0] - b[0]).map((entry) => entry[1]).join('') : raw
      return { text, finish }
    }

    async function collectConversation(sessionId, anchor) {
      const sessions = ctx.get('sessions')
      let events = null
      let route = null
      if (sessions !== undefined) {
        const live = sessions.get(sessionId)
        if (live !== undefined) {
          events = live.events
          const header = live.requestHeader()
          if (header !== null && header !== undefined && header.config !== null && header.config !== undefined) {
            route = { provider: header.config.provider, model: header.config.model }
          }
        }
      }
      if (events === null) {
        const sessionQuery = ctx.get('sessionQuery')
        if (sessionQuery === undefined) return { ok: false, error: 'session not available' }
        const snapshot = await sessionQuery.readSession(sessionId)
        if (snapshot === null || snapshot === undefined || !Array.isArray(snapshot.events)) {
          return { ok: false, error: 'session not found' }
        }
        events = snapshot.events
      }
      if (route === null) {
        for (let i = events.length - 1; i >= 0; i--) {
          const event = events[i]
          if (event.type !== 'request/header') continue
          const header = event.data === null || event.data === undefined ? null : event.data.header
          if (header !== null && header !== undefined && header.config !== null && header.config !== undefined) {
            route = { provider: header.config.provider, model: header.config.model }
            break
          }
        }
      }
      if (route === null) {
        const agentDefaultModel = ctx.get('agentDefaultModel')
        if (agentDefaultModel !== undefined) {
          const selection = agentDefaultModel.currentSelection()
          if (selection !== null && selection !== undefined && typeof selection.provider === 'string' && typeof selection.model === 'string') {
            route = { provider: selection.provider, model: selection.model }
          }
        }
      }
      const lines = []
      for (const event of events) {
        if (event.seq > anchor) break
        let role = null
        let message = null
        if (event.type === 'user/message') {
          const data = event.data
          if (data !== null && data !== undefined && data.source !== null && data.source !== undefined && data.source.kind === 'user') {
            role = 'user'
            message = data
          }
        } else if (event.type === 'assistant/message') {
          const data = event.data
          role = 'assistant'
          message = data === null || data === undefined ? null : data.message
        }
        if (role === null || message === null || message === undefined) continue
        const text = flattenText(message)
        if (text === '') continue
        lines.push({ role, text })
        if (lines.length >= 32) break
      }
      return { ok: true, lines, route }
    }
  },
}
