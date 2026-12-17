/** Process-local coordination for writers sharing a semantic index directory. */
import { AsyncLocalStorage } from 'node:async_hooks'

const tails = new Map()
const owner = new AsyncLocalStorage()
export const CONTROL = new Map()

export function indexLockDir(indexDir) {
  return `${indexDir}.lock`
}

export async function withIndexLock(indexDir, fn) {
  if (owner.getStore()?.has(indexDir)) return fn()
  const previous = tails.get(indexDir) ?? Promise.resolve()
  let release
  const current = new Promise((resolve) => { release = resolve })
  const tail = previous.catch(() => {}).then(() => current)
  tails.set(indexDir, tail)
  let result
  await previous.catch(() => {})
  try {
    result = await owner.run(new Set([...(owner.getStore() ?? []), indexDir]), fn)
  } finally {
    release()
    if (tails.get(indexDir) === tail) tails.delete(indexDir)
  }
  return result
}

export function controlOf(indexDir) {
  let ctl = CONTROL.get(indexDir)
  if (!ctl) { ctl = { stop: false, pause: false }; CONTROL.set(indexDir, ctl) }
  return ctl
}
