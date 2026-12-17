#!/usr/bin/env node
/**
 * 划词翻译的降级链与超时。
 *
 * 锁的是「浮窗打开了但里面什么都没有」这个症状。它的成因不止一种，
 * 但这几种都不该让用户看到空白：
 *
 *   1. 推理档位是硬编码的优化。模型不公布某个取值时，请求可能被拒，
 *      也可能静默回空串 —— 后者在界面上就是一片空白。
 *   2. 上游不回包时，`for await` 会一直挂着，浮窗无限转圈。
 *
 * 所以档位按 off → low → 模型默认 逐级回退，并且有总时长上限。
 * 这里用假 ctx 直接跑 translateSelection，断言的是行为，不是源码长相。
 *
 * 跑法：node test/check-selection-fallback.mjs
 */
import { translateSelection } from '../host/translate.js'

let failed = 0
function check(label, ok, detail) {
  if (ok) console.log(`OK   ${label}`)
  else { console.log(`FAIL ${label}${detail ? `\n     ${detail}` : ''}`); failed += 1 }
}

const selection = { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) }

/**
 * 记录每次调用的参数，按次数决定这一次返回什么。
 * behave(n, params) 返回 'ok' | 'empty' | 'throw'。
 */
function makeCtx(behave) {
  const calls = []
  return {
    calls,
    ctx: {
      agentDefaultModel: selection,
      llm: {
        stream(params) {
          calls.push(params)
          return (async function* () {
            const plan = behave(calls.length, params)
            if (plan === 'throw') throw new Error('unsupported reasoning effort')
            if (plan === 'empty') return
            yield { type: 'reasoning-delta', text: '思考内容不应计入译文' }
            yield { type: 'text-delta', text: '这是' }
            yield { type: 'text-delta', text: '译文。' }
          })()
        },
      },
    },
  }
}

/* ---------- 1. off 回空 → 退到 low 成功 ---------- */
{
  const { ctx, calls } = makeCtx((n) => (n === 1 ? 'empty' : 'ok'))
  const diag = []
  const out = await translateSelection(ctx, 'Some English text.', { onDiag: (e) => diag.push(e) })

  check('off 空结果后退到低一档', calls.length === 2, `实际调用 ${calls.length} 次`)
  check('首选档是 off', calls[0]?.reasoningEffort === 'off',
    `实际 ${JSON.stringify(calls[0]?.reasoningEffort)}`)
  check('第二档是 low', calls[1]?.reasoningEffort === 'low',
    `实际 ${JSON.stringify(calls[1]?.reasoningEffort)}`)
  check('返回的是 low 档拿到的文本', out === '这是译文。', `实际拿到 ${JSON.stringify(out)}`)
  check('只取 text-delta，不混入 reasoning', !out.includes('思考内容'))
  check('诊断里能读出「哪一档空、哪一档成功」',
    diag.some((d) => d.event === 'selection:empty' && d.effort === 'off') &&
    diag.some((d) => d.event === 'selection:ok' && d.effort === 'low'))
}

/* ---------- 2. off / low 都被拒 → 退到模型默认档 ---------- */
{
  const { ctx, calls } = makeCtx((n) => (n <= 2 ? 'throw' : 'ok'))
  const diag = []
  const out = await translateSelection(ctx, 'Some English text.', { onDiag: (e) => diag.push(e) })

  check('两档被拒后仍会试第三档', calls.length === 3, `实际调用 ${calls.length} 次`)
  check('第三档不再指定档位（交给模型默认）',
    calls[2] && !('reasoningEffort' in calls[2]))
  check('三档链路仍能拿到译文', out === '这是译文。')
  check('每次被拒都留下诊断',
    diag.filter((d) => d.event === 'selection:attempt-error').length === 2)
}

/* ---------- 3. 三档都回空 → 不抛错，返回空串（前端据此提示） ---------- */
{
  const { ctx, calls } = makeCtx(() => 'empty')
  const diag = []
  const out = await translateSelection(ctx, 'text', { onDiag: (e) => diag.push(e) })

  check('三档都空时返回空串而不是抛错', out === '')
  check('三档都空时确实走完三级', calls.length === 3, `实际调用 ${calls.length} 次`)
  check('三条空结果都有诊断',
    diag.filter((d) => d.event === 'selection:empty').length === 3)
}

/* ---------- 4. 三档都失败 → 抛出最后一次错误 ---------- */
{
  const { ctx, calls } = makeCtx(() => 'throw')
  let message = ''
  try { await translateSelection(ctx, 'text', {}) } catch (e) { message = String(e?.message ?? e) }
  check('三档都失败时抛出错误（前端会显示原因）',
    message.includes('unsupported reasoning effort'))
  check('失败路径也试满了三档', calls.length === 3)
}

/* ---------- 5. 没有可用模型时给出可操作的话 ---------- */
{
  const ctx = { agentDefaultModel: { currentSelection: () => null }, llm: { stream() {} } }
  let message = ''
  try { await translateSelection(ctx, 'text', {}) } catch (e) { message = String(e?.message ?? e) }
  check('缺模型时报「没有可用的模型」', /没有可用的模型/.test(message), `实际：${message}`)
}

/* ---------- 6. 指定模型时思考程度严格生效，不被回退序列覆盖 ---------- */
{
  const { ctx, calls } = makeCtx((n) => (n === 1 ? 'empty' : 'ok'))
  const out = await translateSelection(ctx, 'Some English text.', {
    override: { provider: 'pinned', model: 'm', reasoningEffort: 'high' }, efforts: ['off', 'low', null], mode: 'explain',
  })
  check('指定模型 high：只请求 high，空结果不降级到 low/默认', calls.length === 1 && calls[0]?.reasoningEffort === 'high' && out === '')
  check('指定模型的 provider/model 真正用于请求', calls[0]?.provider === 'pinned' && calls[0]?.model === 'm')
  check('解释模式仍使用 explain 系统提示', /学术论文阅读助手/.test(calls[0]?.system ?? ''))
}
{
  const { ctx, calls } = makeCtx(() => 'ok')
  await translateSelection(ctx, 'text', { override: { provider: 'pinned', model: 'm', reasoningEffort: 'medium' }, efforts: ['off', 'low', null], mode: 'translate' })
  check('翻译模式请求所选 medium（不是默认的 off）', calls.length === 1 && calls[0]?.reasoningEffort === 'medium' && /论文翻译引擎/.test(calls[0]?.system ?? ''))
}
{
  const { ctx, calls } = makeCtx(() => 'ok')
  await translateSelection(ctx, 'text', { override: { provider: 'pinned', model: 'm', reasoningEffort: '' }, efforts: ['off', 'low', null] })
  check('指定模型但档位留空：只请求一次且不传 reasoningEffort', calls.length === 1 && !('reasoningEffort' in calls[0]))
}
{
  const { ctx, calls } = makeCtx((n) => (n === 1 ? 'throw' : 'ok'))
  let message = ''
  let returned = false
  try {
    await translateSelection(ctx, 'text', { override: { provider: 'pinned', model: 'm', reasoningEffort: 'xhigh' }, efforts: ['off', 'low', null] })
    returned = true
  } catch (e) { message = String(e?.message ?? e) }
  check('指定模型的档位失败不静默换档；错误直接暴露',
    !returned && calls.length === 1 && calls[0]?.reasoningEffort === 'xhigh' && /unsupported reasoning effort/.test(message),
    `calls=${calls.length} effort=${calls[0]?.reasoningEffort} returned=${returned} message=${message}`)
}
{
  const { ctx, calls } = makeCtx(() => 'ok')
  const sessionCtx = { ...ctx, agents: { get: () => ({ model: { current: () => ({ provider: 'sess-p', model: 'sess-m', reasoningEffort: 'high' }) } }) }, sessionId: 'session-abc' }
  await translateSelection(sessionCtx, 'text', { efforts: ['off', 'low', null] })
  // 跟随会话沿用原有的省时回退链（不是本次「指定模型」档位选择的覆盖范围）。
  check('跟随会话模型：provider/model 取会话当前值，档位仍走省时回退链',
    calls[0]?.reasoningEffort === 'off' && calls[0]?.provider === 'sess-p' && calls[0]?.model === 'sess-m')
}
{
  const { ctx, calls } = makeCtx((n) => (n === 1 ? 'empty' : 'ok'))
  await translateSelection(ctx, 'text', { efforts: ['medium', null] })
  check('跟随会话且无会话档位：仍按 translateEfforts 回退', calls[0]?.reasoningEffort === 'medium' && calls[1] && !('reasoningEffort' in calls[1]))
}

/* ---------- 7. 超时上限存在（行为测试要等 60 秒不划算） ---------- */
{
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../host/translate.js', import.meta.url), 'utf8')
  check('划词请求有总时长上限', /SELECTION_TIMEOUT_MS\s*=\s*60_000/.test(src))
  check('超时通过 AbortController 生效', /ctrl\.abort\(\)/.test(src) && /signal: ctrl\.signal/.test(src))
  check('回退序列写在一处（off → low → 默认）',
    /TRANSLATE_EFFORTS\s*=\s*\['off',\s*'low',\s*null\]/.test(src))
}

console.log(failed === 0 ? '\n===== 全部通过 =====' : `\n===== ${failed} 项失败 =====`)
process.exit(failed === 0 ? 0 : 1)
