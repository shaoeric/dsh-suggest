const NL = String.fromCharCode(10)

const SYSTEM_PROMPT = [
  '你是对话助手,负责为用户生成后续提问建议。',
  '以用户自身的话与意图为主线;助手回复用于理解上下文,不要围绕助手正文中的技术讲解生成追问。',
  '若助手最后一条回复以明确的提议、询问或下一步邀请结尾(例如「需要的话我可以…」「要不要…」「你希望…」),则必须有一条推荐站在用户立场直接接受或推进该提议。',
  '要求:',
  '- 站在用户立场:生成用户接下来最可能主动提出的问题或行动;',
  '- 紧扣用户最近的提问与目标,具体、可执行,不要泛泛而谈;',
  '- 不要重复或近似已推荐过的问题;',
  '- 不要推荐关于 AI 助手内部机制、本插件实现或对话系统本身的问题,除非用户正在主动询问这些;',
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

function finishFailureCode(finish) {
  if (finish === null || finish === undefined || finish.failure === null || finish.failure === undefined) return null
  return typeof finish.failure.code === 'string' ? finish.failure.code : null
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

    // 可配置项(内存态):通过 harness.handle('config') 读取/更新
    const CONFIG = {
      count: 3,
      maxUserChars: 800,
      maxAssistantChars: 200,
      avoidPrevious: true,
    }
    const historyBySession = new Map() // sessionId -> 最近推荐过的条目(跨轮去重记忆)

    harness.handle('config', (args) => {
      try {
        const input = args !== null && typeof args === 'object' ? args : {}
        if (input !== null && typeof input === 'object' && typeof input.set === 'object' && input.set !== null) {
          const patch = input.set
          if (typeof patch.count === 'number' && Number.isInteger(patch.count) && patch.count >= 1 && patch.count <= 6) CONFIG.count = patch.count
          if (typeof patch.maxUserChars === 'number' && Number.isInteger(patch.maxUserChars) && patch.maxUserChars >= 100) CONFIG.maxUserChars = patch.maxUserChars
          if (typeof patch.maxAssistantChars === 'number' && Number.isInteger(patch.maxAssistantChars) && patch.maxAssistantChars >= 20) CONFIG.maxAssistantChars = patch.maxAssistantChars
          if (typeof patch.avoidPrevious === 'boolean') CONFIG.avoidPrevious = patch.avoidPrevious
          cache.clear()
        }
        return { ok: true, config: { count: CONFIG.count, maxUserChars: CONFIG.maxUserChars, maxAssistantChars: CONFIG.maxAssistantChars, avoidPrevious: CONFIG.avoidPrevious } }
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    })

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

    // 在同 provider 的模型目录里找 id 含 flash 的模型;找不到返回 null
    async function resolveFlashModel(route) {
      try {
        const models = await llm.listModels(route.provider)
        if (!Array.isArray(models)) return null
        for (const model of models) {
          if (model !== null && model !== undefined && typeof model.id === 'string' && model.id.toLowerCase().indexOf('flash') !== -1) {
            return { provider: route.provider, model: model.id }
          }
        }
      } catch (error) {
        // 目录不可用则回退
      }
      return null
    }

    // 单个候选路由的一次生成:优先 reasoningEffort off(关闭思考);
    // 适配器不接受 off 时退回默认行为。
    async function attemptWith(candidate, userText, sessionId) {
      let outcome = null
      try {
        outcome = await runStream(candidate, userText, sessionId, 'off')
      } catch (error) {
        if (errorMessage(error).indexOf('UNSUPPORTED_REASONING_EFFORT') !== -1) {
          outcome = await runStream(candidate, userText, sessionId, undefined)
        } else {
          throw error
        }
      }
      if (outcome !== null && finishFailureCode(outcome.finish) === 'UNSUPPORTED_REASONING_EFFORT') {
        outcome = await runStream(candidate, userText, sessionId, undefined)
      }
      return outcome
    }

    async function generate(sessionId, seq) {
      const anchor = typeof seq === 'number' && Number.isFinite(seq) ? seq : Number.POSITIVE_INFINITY
      const collected = await collectConversation(sessionId, anchor)
      if (collected.ok !== true) return { ok: false, error: collected.error }
      if (collected.lines.length === 0) return { ok: false, error: 'no conversation text' }
      const route = collected.route
      if (route === null || typeof route.provider !== 'string' || typeof route.model !== 'string') {
        return { ok: false, error: 'no model route available' }
      }

      // 以用户消息为锚点:取最近 3 条用户消息的窗口;
      // 用户消息完整保留;最新一条助手回复保留结尾(提议/邀请通常在结尾),
      // 其余助手回复只留头部背景提示——避免长篇技术讲解主导上下文
      const userIndexes = []
      for (let i = 0; i < collected.lines.length; i++) {
        if (collected.lines[i].role === 'user') userIndexes.push(i)
      }
      const start = userIndexes.length >= 3 ? userIndexes[userIndexes.length - 3] : 0
      const windowLines = collected.lines.slice(start)
      const transcript = windowLines.map((line, index) => {
        if (line.role === 'user') return '用户：' + line.text.slice(0, CONFIG.maxUserChars)
        if (index === windowLines.length - 1 && line.text.length > CONFIG.maxAssistantChars) {
          // 最新一条助手回复:提议/询问/下一步邀请通常出现在结尾,保留尾部而非头部
          return '(背景)助手最新回复(结尾):' + line.text.slice(-CONFIG.maxAssistantChars)
        }
        const brief = line.text.length > CONFIG.maxAssistantChars ? line.text.slice(0, CONFIG.maxAssistantChars) + '…' : line.text
        return '(背景)助手回复:' + brief
      }).join(NL + NL)

      // 跨轮去重记忆:本会话之前推荐过的内容一并交给模型,要求避免重复
      const previous = historyBySession.get(sessionId) ?? []
      let avoidBlock = ''
      if (previous.length > 0) {
        avoidBlock = NL + NL + '之前已经推荐过(本次请避免重复或近似):' + NL + previous.map((item, index) => String(index + 1) + '. ' + item).join(NL)
      }
      const userText = '以下是对话的最近片段(按时间顺序,最后一条是助手的最新回复):' + NL + NL + transcript + avoidBlock + NL + NL + '请站在用户的角度,基于以上内容生成 ' + CONFIG.count + ' 个推荐的后续问题或行动。'

      // 候选路由:优先 flash 模型,回退会话原模型
      const candidates = []
      const flashRoute = await resolveFlashModel(route)
      if (flashRoute !== null && flashRoute.model !== route.model) candidates.push(flashRoute)
      candidates.push(route)

      let outcome = null
      const failures = []
      for (const candidate of candidates) {
        try {
          outcome = await attemptWith(candidate, userText, sessionId)
          const finish = outcome.finish
          if (parseItems(outcome.text).length > 0) break
          if (finish !== null && finish !== undefined && finish.kind === 'stop') break
          failures.push(finishDetail(finish))
        } catch (error) {
          failures.push(errorMessage(error))
        }
      }
      if (outcome === null) {
        return { ok: false, error: 'all candidate routes failed' + (failures.length > 0 ? ' (' + failures.join('; ') + ')' : '') }
      }

      const items = parseItems(outcome.text)
      if (items.length > 0) {
        // 记录到本会话的推荐历史,供下一轮去重
        if (CONFIG.avoidPrevious) {
          const history = historyBySession.get(sessionId) ?? []
          for (const item of items) history.push(item)
          while (history.length > 12) history.shift()
          historyBySession.set(sessionId, history)
        }
        return { ok: true, items: items.slice(0, CONFIG.count) }
      }
      const finish = outcome.finish
      if (finish === null || finish === undefined || finish.kind !== 'stop') {
        return { ok: false, error: 'generation did not finish cleanly (' + finishDetail(finish) + ')' + (failures.length > 0 ? '; also tried: ' + failures.join('; ') : '') }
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
