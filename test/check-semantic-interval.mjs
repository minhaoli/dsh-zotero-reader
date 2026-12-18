/**
 * Offline checks for the auto-update interval grammar. No timers, files or
 * network are needed here; scheduler behaviour lives in check-semantic-auto.
 */
import {
  DEFAULT_AUTO_UPDATE_INTERVAL, parseAutoUpdateInterval, normalizeAutoUpdateInterval, formatAutoUpdateInterval,
} from '../host/semantic-interval.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}
const parsed = (value) => parseAutoUpdateInterval(value)
const valid = (value, canonical, ms) => {
  const p = parsed(value)
  return p.ok && p.once === false && p.value === canonical && p.intervalMs === ms
}
const invalid = (value) => { const p = parsed(value); return p.ok === false && typeof p.error === 'string' && p.error.length > 0 }

check('default interval is 1h', DEFAULT_AUTO_UPDATE_INTERVAL === '1h' && valid('1h', '1h', 3_600_000))
check('minutes, hours and days are accepted', valid('30m', '30m', 1_800_000) && valid('2h', '2h', 7_200_000) && valid('1d', '1d', 86_400_000))
check('composite and decimal durations canonicalize', valid('90m', '1h30m', 5_400_000) && valid('1h 30m', '1h30m', 5_400_000) && valid('1.5h', '1h30m', 5_400_000) && valid('24h', '1d', 86_400_000) && valid('0.5m', '30s', 30_000))
check('units are case-insensitive and surrounding whitespace is ignored', valid('  2H  ', '2h', 7_200_000) && valid('10M', '10m', 600_000))
check('one second is accepted', valid('1s', '1s', 1_000))
check('inf is one-shot and canonicalized', (() => { const p = parsed('  INF  '); return p.ok && p.once === true && p.value === 'inf' && p.intervalMs === 0 })())
check('empty, blank and non-string values are rejected', invalid('') && invalid('   ') && invalid(null) && invalid(undefined) && invalid(42))
check('zero, negative, fractional-second and unknown units are rejected', invalid('0s') && invalid('-5m') && invalid('1.5s') && invalid('0.001m') && invalid('1w') && invalid('1x') && invalid('5') && invalid('1h junk') && invalid('h1'))
check('zero-valued components and excessive input are rejected', invalid('0h30m') && invalid('1h'.repeat(40)) && parsed('0h').ok === false)
check('formatAutoUpdateInterval emits compact canonical strings', formatAutoUpdateInterval(86_400_000) === '1d' && formatAutoUpdateInterval(5_400_000) === '1h30m' && formatAutoUpdateInterval(61_000) === '1m1s')
check('normalize falls back to 1h for invalid legacy values', normalizeAutoUpdateInterval(undefined) === '1h' && normalizeAutoUpdateInterval('bad') === '1h' && normalizeAutoUpdateInterval(' 45m ') === '45m' && normalizeAutoUpdateInterval('inf') === 'inf')

const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
if (failed > 0) process.exitCode = 1
