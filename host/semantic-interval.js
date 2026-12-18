/**
 * Auto-update interval grammar shared by config normalization, the API
 * validator and the background updater.
 *
 * Accepted values:
 *   - `inf` (case-insensitive, optional whitespace): run once after startup,
 *     then never schedule another automatic check.
 *   - one or more `<number><unit>` groups, optionally separated by spaces and
 *     combinable, with units s / m / h / d (e.g. `30m`, `1h`, `1h30m`, `2d`).
 *     The value must be a whole number of seconds and at least one second.
 *
 * Finite values are stored in canonical form (`60m` → `1h`, `90m` → `1h30m`).
 */
export const DEFAULT_AUTO_UPDATE_INTERVAL = '1h'
export const DEFAULT_AUTO_UPDATE_INTERVAL_MS = 60 * 60 * 1000
export const MIN_AUTO_UPDATE_INTERVAL_MS = 1000
export const MAX_AUTO_UPDATE_INTERVAL_LENGTH = 64

const UNIT_MS = Object.freeze({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 })
const FORMAT_UNITS = Object.freeze([['d', UNIT_MS.d], ['h', UNIT_MS.h], ['m', UNIT_MS.m], ['s', UNIT_MS.s]])

/** Format a whole-second duration as a compact canonical string (e.g. 90m → 1h30m). */
export function formatAutoUpdateInterval(ms) {
  const total = Number(ms)
  if (!Number.isFinite(total) || total <= 0) return ''
  let remaining = Math.trunc(total)
  let out = ''
  for (const [unit, unitMs] of FORMAT_UNITS) {
    const count = Math.floor(remaining / unitMs)
    if (count > 0) {
      out += `${count}${unit}`
      remaining -= count * unitMs
    }
  }
  return out
}

/**
 * Parse and canonicalize an interval setting.
 * @returns {{ok: true, once: boolean, intervalMs: number, value: string} | {ok: false, error: string}}
 */
export function parseAutoUpdateInterval(value) {
  if (typeof value !== 'string') {
    return { ok: false, error: '必须是字符串，例如 1h、30m、2d 或 inf' }
  }
  if (value.length > MAX_AUTO_UPDATE_INTERVAL_LENGTH) {
    return { ok: false, error: `长度不能超过 ${MAX_AUTO_UPDATE_INTERVAL_LENGTH} 个字符` }
  }
  const raw = value.trim().toLowerCase()
  if (raw === 'inf') return { ok: true, once: true, intervalMs: 0, value: 'inf' }
  if (!raw) return { ok: false, error: '不能为空；请填写如 1h、30m、2d 或 inf' }

  const compact = raw.replace(/\s+/g, '')
  const tokens = compact.match(/\d+(?:\.\d+)?[smhd]/g)
  if (!tokens || tokens.join('') !== compact) {
    return { ok: false, error: '格式应为数字加单位（s/m/h/d），例如 1h、30m、1h30m、2d，或 inf' }
  }

  let totalMs = 0
  for (const token of tokens) {
    const match = /^(\d+(?:\.\d+)?)([smhd])$/.exec(token)
    if (!match) return { ok: false, error: '包含无效的时间片段' }
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: '时间必须大于 0' }
    totalMs += amount * UNIT_MS[match[2]]
    if (!Number.isFinite(totalMs) || totalMs > Number.MAX_SAFE_INTEGER) {
      return { ok: false, error: '时间过长' }
    }
  }
  const rounded = Math.round(totalMs)
  if (rounded < MIN_AUTO_UPDATE_INTERVAL_MS) {
    return { ok: false, error: `间隔不能小于 ${MIN_AUTO_UPDATE_INTERVAL_MS / 1000}s` }
  }
  if (Math.abs(rounded - totalMs) > 1e-6 || rounded % 1000 !== 0) {
    return { ok: false, error: '间隔必须是整秒数（可写 1.5h、0.5m 等换算后为整秒的时长）' }
  }
  const canonical = formatAutoUpdateInterval(rounded)
  if (!canonical) return { ok: false, error: '时间必须大于 0' }
  return { ok: true, once: false, intervalMs: rounded, value: canonical }
}

/** Return the canonical interval, falling back to 1h for legacy/malformed config values. */
export function normalizeAutoUpdateInterval(value, fallback = DEFAULT_AUTO_UPDATE_INTERVAL) {
  const parsed = parseAutoUpdateInterval(value)
  if (parsed.ok) return parsed.value
  const fallbackParsed = parseAutoUpdateInterval(fallback)
  return fallbackParsed.ok ? fallbackParsed.value : DEFAULT_AUTO_UPDATE_INTERVAL
}
