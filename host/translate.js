/**
 * 翻译引擎：走宿主已配置模型，零配置。
 *
 * 现在只服务划词翻译 / 解释（`translateSelection`）：推理档位按
 * off → low → 模型默认 逐级回退，单次请求有总时长上限。
 *
 * 整篇文档翻译（`translateDocument`）及它的按页切分、公式占位符、并发工作池
 * 已随前端入口一并删除；磁盘上已有的 `dataDir/translate/` 缓存不再读写。
 */

const SYSTEM_PROMPT = [
  '你是学术论文翻译引擎。把用户给出的英文（或其它语言）论文原文翻译成流畅、准确的简体中文。',
  '规则：',
  '1. 只输出译文，不要任何前言、解释、标题或 Markdown 代码块包裹。',
  '2. 保留原文的段落与换行结构。',
  '3. 形如 ⟦M0⟧ ⟦M12⟧ 的占位符代表公式或数学符号，必须原样保留在原位置，不要翻译、不要展开、不要改动括号里的编号。',
  '4. 专业术语优先使用学界通用译法；首次出现可在括号内保留英文原词。',
  '5. 参考文献条目、作者名、期刊名、DOI、URL 保持原文不译。',
  '6. 原文若是图表标题、脚注，同样翻译。',
].join('\n')

/**
 * 翻译/解读的推理档位尝试序列，按「最省时 → 最宽容」排列。
 *
 *   off  —— 翻译是转写任务，不思考最省时间，首选
 *   low  —— off 并非所有模型都公布（不认时可能被拒，也可能静默回空串），退一档
 *   null —— 两档都不认，就不传这个参数，交给模型默认
 *
 * 为什么是序列而不是单个值：档位只是省时间的优化，不该成为整条链路的前提。
 * 模型/provider 仍跟随当前会话的默认选择（用户要求「其他的和当前模型一致」）。
 *
 * 现在这只是一个**默认值**：用户可以在插件设置里用 `translateEfforts` 覆盖它
 * （某些 provider 只认 high/medium，硬编码的序列会在前两档白跑两次超时）。
 */
export const DEFAULT_TRANSLATE_EFFORTS = ['off', 'low', null]

/**
 * 归一化调用方传进来的档位序列。
 *
 * `null` 是合法档位（= 不传该参数，用模型默认），所以不能用 truthy 过滤。
 * 传了空/非法就退回默认序列 —— 空序列会让回退链一次都不跑，直接报「失败」。
 */
export function normalizeEfforts(value) {
  if (!Array.isArray(value) || value.length === 0) return [...DEFAULT_TRANSLATE_EFFORTS]
  const out = []
  for (const item of value) {
    if (item === null) { if (!out.includes(null)) out.push(null); continue }
    if (typeof item !== 'string') continue
    const effort = item.trim()
    if (!effort) continue
    if (!out.includes(effort)) out.push(effort)
  }
  return out.length > 0 ? out : [...DEFAULT_TRANSLATE_EFFORTS]
}

export function pickSelection(ctx, override) {
  /**
   * 会话当前模型 —— 用户没在插件里指定 provider/model 时应当用这个。
   *
   * 为什么不能用 `agentDefaultModel.currentSelection()`：读宿主实现
   * （`@deepseek-ai/dsh-agent-default-model` 的 `currentSelection()`）可以看到
   * 它只读 `provider` / `model` 两个**配置项**，也就是部署级的全局默认值，
   * 与「打开某个会话时在顶部选的模型」完全是两回事。于是插件留空时，
   * 用户换到别的会话、换掉顶部模型，划词翻译依旧跑在那条写死的默认路由上。
   *
   * 真正的「本会话模型」在 Agent 上：`agent.model.current()`，它先读会话的
   * modelSelection 投影（`pending ?? lastUsed`，即「下次要用」或「上次实际用过」），
   * 两者都没有时才回落到部署默认。这正是用户要的语义，所以优先用它。
   *
   * 拿不到 agent 就返回 null，交给上层退回全局默认 —— 这条链路只发生在
   * 宿主没注册 `agents` 服务、或本次请求没有可识别的会话时，不是常态。
   */
  const sessionSelection = () => {
    try {
      const agents = ctx.agents
      const sessionId = ctx.sessionId
      if (!agents || !sessionId) return null
      const lookup = typeof agents.get === 'function' ? (id) => agents.get(id) : null
      if (!lookup) return null
      /**
       * 键形态必须对齐宿主。
       *
       * `AgentRegistry.enter()` 校验 `agent.id === agent.session.id`，`get(id)` 直接
       * `store.get(id)`。宿主里的 session id 是**带 `session-` 前缀的完整串**
       * （日志实测 `rawSessionId: "session-e2a24142-…"`）。
       *
       * 而 index.js 的 `normalizeSessionId()` 会剥掉 `session-` 前缀（那是给
       * searched 桶当 key 用的规则）。如果只拿剥过的值来查，`store.get()` 必然
       * miss —— 表现为「explain 还是用了部署默认模型」，且没有任何报错。
       *
       * 所以这里两种形态都试：原样优先，其次补前缀。命中哪个用哪个。
       */
      const candidates = [sessionId]
      if (!/^session-/.test(sessionId)) candidates.push(`session-${sessionId}`)
      for (const id of candidates) {
        let agent = null
        try { agent = lookup(id) } catch { agent = null }
        const sel = agent?.model?.current?.()
        if (sel && sel.provider && sel.model) {
          return { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort }
        }
      }
    } catch { /* 服务形态不同或解析失败：当作没有，退回部署默认 */ }
    return null
  }

  const fallback = () => {
    const fromSession = sessionSelection()
    if (fromSession) return fromSession
    try {
      const sel = ctx.agentDefaultModel?.currentSelection?.()
      /**
       * 连 reasoningEffort 一起带出来。
       *
       * `currentSelection()` 返回的是完整的 ModelSelection（provider/model +
       * optional reasoning），这里原来只取 provider/model 就把推理等级丢了 ——
       * 表现为「插件里的翻译/解读跑的是模型默认档（high），而不是用户当前选的档」。
       * 用户明确要求「其他设置和当前模型一致」，所以必须透传。
       */
      if (sel && sel.provider && sel.model) {
        return {
          provider: sel.provider,
          model: sel.model,
          reasoningEffort: sel.reasoningEffort,
        }
      }
    } catch { /* 服务不在，交给下面报错 */ }
    return {}
  }
  if (override && override.provider && override.model) {
    return { provider: override.provider, model: override.model, reasoningEffort: override.reasoningEffort }
  }
  return fallback()
}

/**
 * 流式取文本，带总时长上限。
 *
 * 为什么不靠调用方传 signal：划词翻译没有取消入口，一旦上游不回，
 * `for await` 会一直挂着 —— 前端浮窗就是无限转圈。用户报「没有返回任何内容」
 * 时，转圈和空白在界面上几乎分不出来，所以宿主先给一个明确错误。
 * 60 秒比前端的 90 秒早，保证先由这里失败并带上原因。
 */
const SELECTION_TIMEOUT_MS = 60_000

async function streamText(ctx, params, timeoutMs = SELECTION_TIMEOUT_MS, diag) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => { try { ctrl.abort() } catch { /* ignore */ } }, timeoutMs)
  let out = ''
  /**
   * 非文本块的取样。
   *
   * 原来这里只认 `text-delta`，其余块一律丢弃 —— 于是上游回「路由不存在」
   * 「模型不存在」「额度用尽」这类**以块形式给出的失败**时，整个函数安静地
   * 返回空字符串，界面上就是转完圈什么都没有、连报错都没有。实测日志里
   * `selection:empty` 三次齐发（off/low/default 各一次）就是这么来的。
   *
   * 现在把见过的非文本块类型记下来，并在结果为空时把第一条错误块的内容
   * 提升成真正的异常，让上层能显示原因，而不是给用户一片空白。
   */
  const seen = new Set()
  let errorBlock = null
  try {
    const stream = ctx.llm.stream({ ...params, signal: ctrl.signal })
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') { out += chunk.text; continue }
      if (typeof chunk.type === 'string') seen.add(chunk.type)
      if (!errorBlock && (chunk.type === 'error' || chunk.type === 'stream-error' || chunk.error)) {
        errorBlock = chunk
      }
    }
  } finally {
    clearTimeout(timer)
  }
  if (!out && errorBlock) {
    const detail = errorBlock.error?.message ?? errorBlock.error ?? errorBlock.message ?? errorBlock.text
    diag?.({ event: 'selection:upstream-error', provider: params.provider, model: params.model, detail: String(detail ?? '').slice(0, 300), chunkTypes: [...seen].join(',') })
    throw new Error(String(detail ?? '模型没有返回内容'))
  }
  if (!out && seen.size > 0) {
    diag?.({ event: 'selection:no-text', provider: params.provider, model: params.model, chunkTypes: [...seen].join(',') })
  }
  return out.trim()
}

/** 划词翻译 / 解释。返回纯文本。 */
export async function translateSelection(ctx, text, options = {}) {
  const selection = pickSelection(ctx, options.override)
  if (!selection.provider || !selection.model) {
    throw new Error('没有可用的模型：宿主未配置默认模型，且插件设置里未指定划词模型。')
  }
  const mode = options.mode ?? 'translate'
  const system = mode === 'explain'
    ? [
      '你是学术论文阅读助手。用户选中了论文里的一段文字，请用简体中文解释它：这段话在说什么、其中关键概念和符号是什么含义、它在论文论证里起什么作用。',
      '规则：只说必要的话，200 字以内；数学符号原样保留，不要臆造原文没有的内容；不要复述整个段落再解释。',
    ].join('\n')
    : SYSTEM_PROMPT
  const prompt = mode === 'explain' ? text : text

  const base = {
    provider: selection.provider,
    model: selection.model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  }
  const diag = options.onDiag
  /**
   * 指定了模型（provider + model 都由插件配置）时，思考程度也属于这次显式选择：
   * 只请求选中的档位；留空表示交给模型默认（请求里不传 reasoningEffort）。
   * 不静默降级到 off/low，否则界面上的「思考程度」就只是摆设。
   *
   * 跟随会话时仍沿用原来的 off → low → 模型默认回退序列，保证旧配置行为不变。
   * `translateEfforts` 只控制这条跟随会话的回退链。
   */
  const explicitModel = Boolean(options.override?.provider && options.override?.model)
  const chosenEffort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort.trim() : ''
  const efforts = explicitModel ? [chosenEffort || null] : normalizeEfforts(options.efforts)
  let lastError = null
  for (const effort of efforts) {
    const label = effort ?? 'default'
    try {
      diag?.({ event: 'selection:attempt', effort: label, model: selection.model })
      const out = await streamText(ctx, effort ? { ...base, reasoningEffort: effort } : base)
      if (out) {
        diag?.({ event: 'selection:ok', effort: label, chars: out.length })
        return out
      }
      diag?.({ event: 'selection:empty', effort: label })
    } catch (error) {
      lastError = error
      diag?.({
        event: 'selection:attempt-error',
        effort: label,
        message: String(error?.message ?? error).slice(0, 200),
      })
    }
  }
  if (lastError) throw lastError
  return ''
}
