// ============================================================
// dsh-suggest — 正式 Harness 插件(host 半)
// 通过 Typert Remote 暴露 suggest/recommendations 给浏览器端:
// 回答结束后,基于最近 3 条用户消息用 flash 模型(关闭思考)
// 生成 3 个可点击、可编辑的后续推荐问题。
//
// 由动态插件 host.js 改造而来:
//   - harness.handle('recommendations', ...) → TypertRemoteService 方法
//   - ctx.get('llm'/'sessions'/...) 在正式 Cordis 中语义一致,原样保留
// ============================================================
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

export const name = 'dsh-suggest'
export const inject = ['typert']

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

// ---- 手写最小 strict codec(避免运行时依赖 zod) ----
const sessionIdSchema = {
  parse(value) {
    if (typeof value !== 'string' || value.length === 0) throw new Error('invalid sessionId')
    return value
  },
}
const turnSchema = {
  parse(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('invalid turn')
    return value
  },
}
const seqSchema = {
  parse(value) {
    if (value === undefined) return undefined
    if (typeof value !== 'number') throw new Error('invalid seq')
    return value
  },
}
const resultSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object') throw new Error('invalid result')
    return value
  },
}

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

const TYPERT_MANIFEST = {
  package: 'dsh-suggest',
  face: 'host',
  schemas: [],
  model: {
    services: [{
      key: 'suggest',
      exportName: 'SuggestRuntime',
      description: 'Follow-up question suggestions for the conversation turn tail.',
      tags: [],
      members: [{
        kind: 'method',
        name: 'recommendations',
        signature: 'recommendations(sessionId: string, turn: number, seq: number | undefined, signal: AbortSignal): Promise<{ ok: boolean, items?: string[], error?: string }>',
      }],
      types: [],
    }],
    events: [],
    objects: [],
  },
  invocations: INVOCATIONS,
}

class SuggestRuntime extends TypertRemoteService {
  constructor(ctx) {
    super(ctx, 'suggest')
    this.cache = new Map()
    this.pending = new Map()
    this.historyBySession = new Map()
    this.suggestSeq = 0
    this.CACHE_LIMIT = 64
    this.CONFIG = { count: 3, maxUserChars: 800, maxAssistantChars: 200, avoidPrevious: true }
  }

  async recommendations(sessionId, turn, seq, signal) {
    try {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof turn !== 'number') {
        return { ok: false, error: 'invalid request' }
      }
      const key = sessionId + '|' + turn + '|' + seq
      const hit = this.cache.get(key)
      if (hit !== undefined) return hit
      let inflight = this.pending.get(key)
      if (inflight === undefined) {
        inflight = this.generate(sessionId, seq).then((result) => {
          this.pending.delete(key)
          this.cache.set(key, result)
          while (this.cache.size > this.CACHE_LIMIT) {
            const oldest = this.cache.keys().next()
            if (oldest.done) break
            this.cache.delete(oldest.value)
          }
          return result
        })
        this.pending.set(key, inflight)
      }
      return inflight
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  // 在同 provider 的模型目录里找 id 含 flash 的模型;找不到返回 null
  async resolveFlashModel(route) {
    const llm = this.ctx.get('llm')
    if (llm === undefined) return null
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

  async attemptWith(candidate, userText, sessionId) {
    let outcome = null
    try {
      outcome = await this.runStream(candidate, userText, sessionId, 'off')
    } catch (error) {
      if (errorMessage(error).indexOf('UNSUPPORTED_REASONING_EFFORT') !== -1) {
        outcome = await this.runStream(candidate, userText, sessionId, undefined)
      } else {
        throw error
      }
    }
    if (outcome !== null && finishFailureCode(outcome.finish) === 'UNSUPPORTED_REASONING_EFFORT') {
      outcome = await this.runStream(candidate, userText, sessionId, undefined)
    }
    return outcome
  }

  async generate(sessionId, seq) {
    const anchor = typeof seq === 'number' && Number.isFinite(seq) ? seq : Number.POSITIVE_INFINITY
    const collected = await this.collectConversation(sessionId, anchor)
    if (collected.ok !== true) return { ok: false, error: collected.error }
    if (collected.lines.length === 0) return { ok: false, error: 'no conversation text' }
    const route = collected.route
    if (route === null || typeof route.provider !== 'string' || typeof route.model !== 'string') {
      return { ok: false, error: 'no model route available' }
    }

    const userIndexes = []
    for (let i = 0; i < collected.lines.length; i++) {
      if (collected.lines[i].role === 'user') userIndexes.push(i)
    }
    const start = userIndexes.length >= 3 ? userIndexes[userIndexes.length - 3] : 0
    const windowLines = collected.lines.slice(start)
    const transcript = windowLines.map((line, index) => {
      if (line.role === 'user') return '用户：' + line.text.slice(0, this.CONFIG.maxUserChars)
      if (index === windowLines.length - 1 && line.text.length > this.CONFIG.maxAssistantChars) {
        // 最新一条助手回复:提议/询问/下一步邀请通常出现在结尾,保留尾部而非头部
        return '(背景)助手最新回复(结尾):' + line.text.slice(-this.CONFIG.maxAssistantChars)
      }
      const brief = line.text.length > this.CONFIG.maxAssistantChars ? line.text.slice(0, this.CONFIG.maxAssistantChars) + '…' : line.text
      return '(背景)助手回复:' + brief
    }).join(NL + NL)

    const previous = this.historyBySession.get(sessionId) ?? []
    let avoidBlock = ''
    if (previous.length > 0) {
      avoidBlock = NL + NL + '之前已经推荐过(本次请避免重复或近似):' + NL + previous.map((item, index) => String(index + 1) + '. ' + item).join(NL)
    }
    const userText = '以下是对话的最近片段(按时间顺序,最后一条是助手的最新回复):' + NL + NL + transcript + avoidBlock + NL + NL + '请站在用户的角度,基于以上内容生成 ' + this.CONFIG.count + ' 个推荐的后续问题或行动。'

    const candidates = []
    const flashRoute = await this.resolveFlashModel(route)
    if (flashRoute !== null && flashRoute.model !== route.model) candidates.push(flashRoute)
    candidates.push(route)

    let outcome = null
    const failures = []
    for (const candidate of candidates) {
      try {
        outcome = await this.attemptWith(candidate, userText, sessionId)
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
      if (this.CONFIG.avoidPrevious) {
        const history = this.historyBySession.get(sessionId) ?? []
        for (const item of items) history.push(item)
        while (history.length > 12) history.shift()
        this.historyBySession.set(sessionId, history)
      }
      return { ok: true, items: items.slice(0, this.CONFIG.count) }
    }
    const finish = outcome.finish
    if (finish === null || finish === undefined || finish.kind !== 'stop') {
      return { ok: false, error: 'generation did not finish cleanly (' + finishDetail(finish) + ')' + (failures.length > 0 ? '; also tried: ' + failures.join('; ') : '') }
    }
    return { ok: false, error: 'could not parse suggestions' }
  }

  async runStream(route, userText, sessionId, effort) {
    const llm = this.ctx.get('llm')
    if (llm === undefined) throw new Error('llm service unavailable')
    let raw = ''
    let finish = null
    const blocks = new Map()
    const options = {
      provider: route.provider,
      model: route.model,
      system: SYSTEM_PROMPT,
      messages: [{
        id: 'dsh-sugg-' + (this.suggestSeq++),
        role: 'user',
        content: [{ type: 'text', text: userText }],
        source: { kind: 'plugin', plugin: 'dsh-suggest' },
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

  async collectConversation(sessionId, anchor) {
    const sessions = this.ctx.get('sessions')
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
      const sessionQuery = this.ctx.get('sessionQuery')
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
      const agentDefaultModel = this.ctx.get('agentDefaultModel')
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
}

export function apply(ctx) {
  new SuggestRuntime(ctx)
  ctx.effect(() => {
    const dispose = ctx.typert.register(TYPERT_MANIFEST)
    return () => { void dispose() }
  }, 'dsh-suggest: typert manifest')
}
