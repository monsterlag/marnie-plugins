import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionPromptCache } from 'claude-code'

import type { AgentRun, CacheState, Compaction, Ctx, Limit, Mood } from '../types'
import { compactionFired, doneSeconds, pick } from './rotation'
import type { Shown } from './rotation'
import { SCENE_BODY_HEIGHT, SCENE_BODY_WIDTH, SCENE_HEIGHT, SCENE_WIDTH, animatedSceneSvg, sceneSvg } from './scene'

const mood = atom({ plugin: 'pixel-buddy', key: 'mood' } as const, 'idle' as Mood)
const moodAt = atom({ plugin: 'pixel-buddy', key: 'moodAt' } as const, 0)
// When the scene on show last changed: the band picks its scene at this time. The scene
// animates itself, so this is written only when another scene is due (see refreshScene).
const frame = atom({ plugin: 'pixel-buddy', key: 'frame' } as const, 0)
const cache = atom({ plugin: 'pixel-buddy', key: 'cache' } as const, null as CacheState | null)
// Advances only when the SessionMode cache label actually changes (1m cadence above
// ADAPTIVE_FAST_MS, 1s cadence in the final 2 minutes, 0 timers once cold).
const cacheTick = atom({ plugin: 'pixel-buddy', key: 'cacheTick' } as const, 0)
const minute = atom({ plugin: 'pixel-buddy', key: 'minute' } as const, 0)
const ctx = atom({ plugin: 'pixel-buddy', key: 'ctx' } as const, null as Ctx | null)
const limits = atom({ plugin: 'pixel-buddy', key: 'limits' } as const, [] as Limit[])
// When the list in `limits` was measured (in this session or another); 0 before any.
const limitsAt = atom({ plugin: 'pixel-buddy', key: 'limitsAt' } as const, 0)
// True once a reply came with no rate limits and none is known: the session is off a
// subscription (an API key, a cloud provider), so the band has no limit columns.
const noLimits = atom({ plugin: 'pixel-buddy', key: 'noLimits' } as const, false)
// The compaction value as last looked at, when each compaction since this mood began was
// noticed, and the sub-agents spawned and not yet forgotten: the cues for event scenes.
const compSeen = atom({ plugin: 'pixel-buddy', key: 'compSeen' } as const, null as { count: number; lastAt: number | null } | null)
const compCleared = atom({ plugin: 'pixel-buddy', key: 'compCleared' } as const, false)
const compactions = atom({ plugin: 'pixel-buddy', key: 'compactions' } as const, [] as number[])
const agents = atom({ plugin: 'pixel-buddy', key: 'agents' } as const, [] as AgentRun[])
// monster-compact's value, read only: undefined while that plugin is not installed.
const compaction = { plugin: 'monster-compact', key: 'compaction' } as const

// The "task complete" party plays once, then Claude relaxes for a while before idling.
const RELAX_MS = 4 * 60_000
// The scene is looked at again at its next loop boundary (when the next scene may be due),
// and at least this often, so a missed change shows within this long.
const SCENE_CHECK_MAX_MS = 5_000
// Cache countdown switches from whole-minute ticks to 1-second M:SS ticks at this threshold.
const ADAPTIVE_FAST_MS = 2 * 60_000
// From this engine release a Text may set `size`, `weight` and `tabular` (figures of one
// width, so the values do not shift as they change); earlier engines refuse a tree that
// sets one, and the band falls back to plain bold values.
const TYPOGRAPHY_FROM: [number, number, number] = [2, 1, 299]
// A sub-agent the engine gave no id (so its end is never reported) counts as running
// for this long after its spawn; one with an id that never reports an end, for
// SUBAGENT_STALE_S. Cap stored runs per turn so long swarm turns stay bounded.
const SUBAGENT_LINGER_S = 45
const SUBAGENT_STALE_S = 30 * 60
const SUBAGENT_MAX_STORED = 64
// A compaction noticed up to this long before a mood began still plays, at its start.
const COMPACTION_CARRY_S = 20

// Layout, tuned by eye in the desktop app. Box gaps are in character
// cells; the bar's height is in CSS pixels (its width is its block's).
// BLEED: the mascot picture leaves the flow and is pinned by its top-left corner above
// and left of the band's content, so the band's own edge clips it; a blank the size of the
// picture's scene part holds its room in the row. Offsets are whole character cells
// from the root row's edges, negative outward. Off, the narrow layout is always used.
const BLEED: boolean = true
// The bleed layout is used from this many band cells (bodyColumns), by the number of
// stat blocks: below it a block is too narrow for its value and unit, and the narrow
// layout (or BLEED off) shows them in full under the picture.
const WIDE_MIN_COLUMNS = (blockCount: number) => (blockCount >= 3 ? 78 : 60)
const BLEED_TOP = -1
const BLEED_LEFT = -2
// The blank that holds the bled picture's room, in CSS pixels.
const BLEED_SPACER_WIDTH = SCENE_BODY_WIDTH
const BLEED_SPACER_HEIGHT = SCENE_BODY_HEIGHT
// Between the mascot and the stats beside it (or, narrow, the row under it).
const MASCOT_GAP = 2
// Between stat blocks, and (narrow) between the picture and the stats under it.
const STAT_GAP = 4
const STAT_ROW_GAP = 1
// Between a value and its unit label.
const UNIT_GAP = 1
const BAR_HEIGHT = 7
const BAR_THICKNESS = 3
const TICK_WIDTH = 2
const BAR_TRACK = '#3a3a38'
const BAR_TICK = '#e8e6df'

const GREEN = '#4cc35a'
const AMBER = '#e5a33a'
const RED = '#e5534b'
const levelColor = (p: number) => (p >= 90 ? RED : p >= 70 ? AMBER : GREEN)

function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  if (d) return `${d}d ${h}h`
  if (h) return `${h}h ${m % 60}m`
  return `${m}m`
}

function clockText(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function formatCacheLeft(ms: number): string {
  if (ms > ADAPTIVE_FAST_MS) return `${Math.ceil(ms / 60_000)}m`
  return clockText(ms)
}

// A block's bar, drawn to stretch across whatever width its block has: the drawing is
// scaled without keeping its proportions, and its lines keep their pixel widths. Memoized
// by arguments so repeated redraws reuse the exact same string.
const stretchBarCache = new Map<string, string>()
function stretchBarSvg(percent: number, color: string, tick?: number): string {
  const p = Math.min(100, Math.max(0, percent))
  const key = `${p}|${color}|${tick ?? ''}`
  const hit = stretchBarCache.get(key)
  if (hit !== undefined) return hit
  const W = 1000
  const y = BAR_HEIGHT / 2
  const line = (x1: number, x2: number, stroke: string) =>
    `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${stroke}" stroke-width="${BAR_THICKNESS}" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 0 ${W + 4} ${BAR_HEIGHT}" width="${W}" height="${BAR_HEIGHT}" preserveAspectRatio="none">` +
    line(0, W, BAR_TRACK) +
    (p > 0 ? line(0, (W * p) / 100, color) : '') +
    (tick === undefined
      ? ''
      : `<line x1="${(W * tick) / 100}" y1="0" x2="${(W * tick) / 100}" y2="${BAR_HEIGHT}" stroke="${BAR_TICK}" stroke-width="${TICK_WIDTH}" vector-effect="non-scaling-stroke"/>`) +
    `</svg>`
  if (stretchBarCache.size >= 256) stretchBarCache.clear()
  stretchBarCache.set(key, svg)
  return svg
}
// A real drawing, fully transparent: the desktop gives an empty document no room.
const MASCOT_SPACER =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BLEED_SPACER_WIDTH} ${BLEED_SPACER_HEIGHT}" width="${BLEED_SPACER_WIDTH}" height="${BLEED_SPACER_HEIGHT}">` +
  `<rect x="0" y="0" width="${BLEED_SPACER_WIDTH}" height="${BLEED_SPACER_HEIGHT}" fill="#000000" fill-opacity="0"/></svg>`

// A pixel hourglass: sand on top drains as the cache TTL runs out. Only 5 distinct states.
const hourglassCache = new Map<string, string>()
function hourglassSvg(frac: number): string {
  const sand = frac > 0 ? (frac > 0.2 ? GREEN : AMBER) : '#555'
  const top = frac > 0 ? Math.min(2, Math.ceil(2 * frac)) : 0
  const mid = frac > 0 && frac < 1 ? 1 : 0
  const key = `${sand}|${top}|${mid}`
  const hit = hourglassCache.get(key)
  if (hit !== undefined) return hit
  const frame = '#9a9a9a'
  let px = ''
  const r = (x: number, y: number, w: number, h: number, c: string) => {
    px += `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${c}"/>`
  }
  r(0, 0, 7, 1, frame)
  r(0, 8, 7, 1, frame)
  r(1, 1, 1, 2, frame); r(5, 1, 1, 2, frame); r(2, 3, 1, 1, frame); r(4, 3, 1, 1, frame)
  r(3, 4, 1, 1, frame)
  r(2, 5, 1, 1, frame); r(4, 5, 1, 1, frame); r(1, 6, 1, 2, frame); r(5, 6, 1, 2, frame)
  if (top > 0) r(2, 3 - top, 3, top, sand)
  r(2, 7, 3, 1, sand)
  if (mid) r(2, 6, 3, 1, sand)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 7 9" width="14" height="18" shape-rendering="crispEdges">${px}</svg>`
  hourglassCache.set(key, svg)
  return svg
}

const ctxBarCache = new Map<string, string>()
function ctxBarSvg(percent: number): string {
  const lit = Math.min(10, Math.max(0, Math.round(percent / 10)))
  const color = levelColor(percent)
  const key = `${lit}|${color}`
  const hit = ctxBarCache.get(key)
  if (hit !== undefined) return hit
  let px = ''
  for (let i = 0; i < 10; i++) {
    px += `<rect x="${i * 4}" y="0" width="3" height="8" fill="${i < lit ? color : '#3a3a3a'}"/>`
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 39 8" width="39" height="8" shape-rendering="crispEdges">${px}</svg>`
  ctxBarCache.set(key, svg)
  return svg
}

// A new entry into a mood: its clock starts, and the cues of the last one are dropped
// (a sub-agent still running stays, and a compaction only just noticed).
async function setMood($: EngineInterface, m: Mood) {
  const t = await $.clock.now()
  await update($, compactions, list => list.filter(at => t - at < COMPACTION_CARRY_S * 1000))
  await update($, agents, list => list.filter(a => a.until === null && t - a.from < SUBAGENT_STALE_S * 1000))
  await update($, moodAt, () => t)
  await update($, mood, () => m)
}

// Records a published monster-compact value; when a live compaction (not a transcript
// restore on resume/rewind) increases count or lastAt, notes its time and wakes the scene.
async function recordCompaction($: EngineInterface, k: Compaction | undefined, isRestore: boolean) {
  await update($, compCleared, () => false)
  const seen = await read($, compSeen)
  const current = k ? { count: k.count, lastAt: k.lastAt } : null
  if (!isRestore && current && seen && compactionFired(seen, current)) {
    const t = await $.clock.now()
    await update($, compactions, list => [...list, t])
    if (hasUi) await refreshScene($)
  }
  if (current?.count !== seen?.count || current?.lastAt !== seen?.lastAt || !current !== !seen) {
    await update($, compSeen, () => current)
  }
}

// The rate limits are the account's, and the engine learns them only from a reply's
// headers, so a session with no reply of its own yet (new, resumed, reloaded) knows
// none. The last list measured in any session is kept in the plugin's store under this
// key, as { limits, at }, for every session to show. The store is a convenience: a
// failed read or write is ignored.
const LIMITS_KEY = 'limits'
// The rate-limit windows the band has a column for, in order: kind and label.
const LIMIT_WINDOWS: [string, string][] = [
  ['five_hour', '5h'],
  ['seven_day', '7d'],
]

// A reply's list: this session's own, and the store's.
async function keepLimits($: EngineInterface, list: Limit[]) {
  const t = await $.clock.now()
  await update($, noLimits, () => false)
  await update($, limits, () => list)
  await update($, limitsAt, () => t)
  try {
    await $.store.set(LIMITS_KEY, { limits: list, at: t })
  } catch {
    // Shown here; the other sessions wait for their own reply.
  }
}

// Takes the stored list when it was measured after the one this session holds. An
// empty or unreadable entry changes nothing, so a known list is never cleared.
async function adoptLimits($: EngineInterface) {
  try {
    const kept = (await $.store.get(LIMITS_KEY)) as { limits?: unknown; at?: unknown } | undefined
    if (!kept || !Array.isArray(kept.limits) || !kept.limits.length || typeof kept.at !== 'number') return
    const at = kept.at
    if (at <= (await read($, limitsAt))) return
    await update($, limits, () => kept.limits as Limit[])
    await update($, limitsAt, () => at)
  } catch {
    // The session keeps what it has.
  }
}

// Builds CacheState from the engine's real SessionPromptCache when present, or falls back
// to timestamp + configured cacheTtl on older engines without promptCache.
function cacheFromPromptCache(pc: SessionPromptCache | undefined, fallbackTtlMs: number, fallbackAt: number | null): CacheState | null {
  if (pc) {
    const ttlMs = pc.ttl === '5m' ? 5 * 60_000 : 60 * 60_000
    return { isWarm: pc.isWarm, expiresAt: pc.expiresAt ?? null, ttlMs }
  }
  if (fallbackAt !== null) return { isWarm: true, expiresAt: fallbackAt + fallbackTtlMs, ttlMs: fallbackTtlMs }
  return null
}

// Which mood's scene shows `elapsed` seconds into a mood, and how far into that mood:
// done hands off to relax after its one loop, relax to idle. `seed` is the entry's.
function sceneFor(m: Mood, elapsed: number, seed: number): { mood: Mood; t: number } {
  const relaxS = RELAX_MS / 1000
  if (m === 'done') {
    const doneS = doneSeconds(seed)
    return elapsed < doneS ? { mood: 'done', t: elapsed } : sceneFor('relax', elapsed - doneS, seed)
  }
  if (m === 'relax' && elapsed >= relaxS) return { mood: 'idle', t: elapsed - relaxS }
  return { mood: m, t: elapsed }
}

// The scene on show at `t` (epoch ms) for the stored mood and cues, as the band picks it,
// how far into its loop it is, and how long until the next moment another may be due (its
// next loop boundary, or relax handing over to idle).
async function sceneAt($: EngineInterface, t: number, m: Mood, since: number): Promise<{ mood: Mood; shown: Shown; nextMs: number }> {
  const elapsed = Math.max(0, (t - since) / 1000)
  const { mood: shownMood, t: sceneT } = sceneFor(m, elapsed, since)
  // The cues, as seconds into the mood on show.
  const moodAtMs = since + (elapsed - sceneT) * 1000
  const into = (ms: number) => (ms - moodAtMs) / 1000
  const shown = pick(shownMood, sceneT, since, {
    compactions: (await read($, compactions)).map(into).map(at => (at < 0 && at > -COMPACTION_CARRY_S ? 0 : at)),
    agents: (await read($, agents)).map(a => ({ from: Math.max(0, into(a.from)), until: into(a.until ?? a.from + SUBAGENT_STALE_S * 1000) })),
  })
  const toBoundary = (shown.scene.loop - shown.local) * 1000
  const toIdle = shownMood === 'relax' ? (RELAX_MS / 1000 - sceneT) * 1000 : Infinity
  return { mood: shownMood, shown, nextMs: Math.min(toBoundary, toIdle) }
}

// This session's bookkeeping (the module runs once per session; a reload starts it over,
// and session.start can fire more than once): cancel any prior timers before arming new
// ones so double session.start never leaks intervals.
let shownKey: string | undefined
let wake: { cancel: () => void } | undefined
let minuteTimer: { cancel: () => void } | undefined
let cacheTimer: { cancel: () => void } | undefined
let cacheGen = 0
let looking: Promise<void> = Promise.resolve()
let typography = false
let hasUi = false

function cancelTimers() {
  cacheGen++
  wake?.cancel()
  wake = undefined
  minuteTimer?.cancel()
  minuteTimer = undefined
  cacheTimer?.cancel()
  cacheTimer = undefined
}

// Idempotently arms the UI timers (minute refresh, scene rotation, cache countdown).
// Called from session.start when already interactive/attached, and from session.attach
// for SDK-launched surfaces like Claude Desktop where ui_attach arrives after start.
async function armUi($: EngineInterface) {
  if (hasUi) return
  hasUi = true
  try {
    const t = await $.clock.now()
    await update($, minute, () => t)
    await update($, cacheTick, () => t)
    await adoptLimits($)
  } catch {
    // Best-effort refresh on attach; periodic ticks will retry.
  }
  minuteTimer?.cancel()
  minuteTimer = $.clock.every(60_000, async () => {
    try {
      const t = await $.clock.now()
      await update($, minute, () => t)
      await adoptLimits($)
    } catch {
      // Ignore transient host errors; next minute retries.
    }
  })
  await refreshScene($)
  await scheduleCacheTick($)
}

// Schedules the next SessionMode cache redraw right at the moment the displayed label
// changes: whole-minute boundaries while > 2m remain, 1-second boundaries in the final
// 2m, and 0 timers once cold or absent. Guarded by cacheGen against concurrent re-entry.
async function scheduleCacheTick($: EngineInterface) {
  const gen = ++cacheGen
  cacheTimer?.cancel()
  cacheTimer = undefined
  if (!hasUi) return
  const c = await read($, cache)
  if (gen !== cacheGen || !hasUi || !c || !c.isWarm || c.expiresAt === null) return
  const t = await $.clock.now()
  if (gen !== cacheGen || !hasUi) return
  const left = c.expiresAt - t
  if (left <= 0) {
    await update($, cacheTick, () => t)
    return
  }
  const delay =
    left > ADAPTIVE_FAST_MS
      ? left - (Math.ceil(left / 60_000) - 1) * 60_000 + 25
      : left - (Math.ceil(left / 1000) - 1) * 1000 + 25
  cacheTimer = $.clock.after(Math.max(50, delay), async () => {
    if (gen !== cacheGen || !hasUi) return
    try {
      const nowMs = await $.clock.now()
      if (gen !== cacheGen || !hasUi) return
      await update($, cacheTick, () => nowMs)
      await scheduleCacheTick($)
    } catch {
      // Next session.measure will re-arm if a tick fails.
    }
  })
}

// Looks at which scene is due and writes `frame` only when it is another one: the band
// redraws once a scene, never a frame. Then waits for the scene's next loop boundary (or
// SCENE_CHECK_MAX_MS at most) to look again. Mood and cue changes call it at once. Runs
// one look at a time; a failed look tries again after SCENE_CHECK_MAX_MS.
function refreshScene($: EngineInterface): Promise<void> {
  if (!hasUi) return Promise.resolve()
  looking = looking.then(() => lookAtScene($)).catch(() => undefined)
  return looking
}

async function lookAtScene($: EngineInterface) {
  if (!hasUi) return
  let nextMs = SCENE_CHECK_MAX_MS
  try {
    const t = await $.clock.now()
    const at = await sceneAt($, t, await read($, mood), await read($, moodAt))
    const key = `${at.mood}/${at.shown.name}`
    if (key !== shownKey) {
      shownKey = key
      await update($, frame, () => t)
    }
    nextMs = Math.min(SCENE_CHECK_MAX_MS, Math.max(50, at.nextMs + 20))
  } finally {
    wake?.cancel()
    if (hasUi) wake = $.clock.after(nextMs, () => void refreshScene($))
  }
}

// Whether the engine's version is at least `min`.
const atLeast = (version: string, min: [number, number, number]) => {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!parts) return false
  const v: [number, number, number] = [Number(parts[1]), Number(parts[2]), Number(parts[3])]
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return (v[i] as number) > (min[i] as number)
  return true
}

// 999,500 and up rounds to a million, so it is written in M (never "1000k"); a whole
// number of millions drops its ".0".
const kTokens = (n: number) =>
  n >= 999_500 ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M` : `${Math.round(n / 1000)}k`

// Signed tokens of context remaining before the compaction trigger (negative when past it).
const deltaToCompact = (c: Ctx | null, at: number) =>
  c?.tokens === undefined ? undefined : (c.window * at) / 100 - c.tokens
const compactDeltaText = (delta: number | undefined, compact: boolean): string => {
  if (delta === undefined) return compact ? '– left' : '– to compact'
  if (delta <= -500) return compact ? `+${kTokens(-delta)} over` : `+${kTokens(-delta)} over compact`
  return compact ? `${kTokens(Math.max(0, delta))} left` : `${kTokens(Math.max(0, delta))} to compact`
}

// Cumulative tokens saved across this session's compactions. Undefined before the first.
const savedText = (k: Compaction) =>
  k.count
    ? `saved ${k.lastSavedMeasured === true ? '' : '~'}${kTokens(k.totalSaved)}${k.count > 1 ? ` (${k.count}×)` : ''}`
    : undefined

// A published value is drawn only when it holds a usable threshold and saving figures:
// anything else is no publisher at all.
const published = (k: Compaction | undefined) =>
  k &&
  typeof k.compactAtPercent === 'number' &&
  Number.isFinite(k.compactAtPercent) &&
  k.compactAtPercent > 0 &&
  k.compactAtPercent <= 100 &&
  typeof k.lastSaved === 'number' &&
  Number.isFinite(k.lastSaved) &&
  k.lastSaved >= 0 &&
  typeof k.totalSaved === 'number' &&
  Number.isFinite(k.totalSaved) &&
  k.totalSaved >= 0
    ? k
    : undefined

type Block = Stat & { grow: number }
type Stat = { key: string; label: string; value: string; unit: string; caption: string; bar?: { percent: number; tick?: number } }

async function syncSession($: EngineInterface, t: number, ttlMs: number) {
  const u = await $.session.usage()
  await update($, ctx, () => u.context)
  await update($, cache, () => cacheFromPromptCache(u.promptCache, ttlMs, null))
  await update($, cacheTick, () => t)
  await update($, compactions, () => [])
  await update($, agents, () => [])
  await update($, mood, () => 'idle')
  await update($, moodAt, () => t)
  shownKey = undefined
  const k = published(await read($, compaction))
  await update($, compSeen, () => (k ? { count: k.count, lastAt: k.lastAt } : null))
  return u
}

export const register: Register = (on, options) => {
  const ttlMs = options.cacheTtl === '5m' ? 5 * 60_000 : 60 * 60_000

  on('session.start', async ($, e, next) => {
    cancelTimers()
    hasUi = false
    const t0 = await $.clock.now()
    await update($, compCleared, () => false)
    const u = await syncSession($, t0, ttlMs)
    // The engine's list is empty before this process's first reply; one it does hold
    // fills an empty band and gives way to anything measured since.
    // Dated now, so an older stored list does not replace it.
    if (u.rateLimits.length && !(await read($, limits)).length) {
      await update($, limits, () => u.rateLimits)
      await update($, limitsAt, () => t0)
    }
    await adoptLimits($)
    await update($, minute, () => t0)
    try {
      typography = atLeast((await $.session.version()).version, TYPOGRAPHY_FROM)
    } catch {
      typography = false
    }

    const attached = e.isInteractive || e.surface !== null || (await $.session.surfaces().catch(() => [])).length > 0
    if (attached) await armUi($)

    return next(e)
  })

  // Desktop launches the engine in SDK mode (surface=null, isInteractive=false) and
  // attaches its surface afterwards via session.attach; arm timers as soon as it attaches.
  on('session.attach', async ($, e, next) => {
    const res = await next(e)
    try {
      await armUi($)
    } catch {
      // Never disrupt surface attach.
    }
    return res
  })

  on('session.detach', async ($, e, next) => {
    const res = await next(e)
    try {
      const remaining = await $.session.surfaces().catch(() => [] as readonly string[])
      if (remaining.length === 0) {
        cancelTimers()
        hasUi = false
      }
    } catch {
      // Best-effort cleanup on surface detach.
    }
    return res
  })

  // A conversation swap (/clear, /resume, /branch, /rewind) keeps this worker process
  // alive without firing session.start: reset per-conversation state cleanly.
  on('session.load', async ($, e, next) => {
    const res = await next(e)
    try {
      if (!('skip' in res && res.skip)) {
        const t = await $.clock.now()
        // A load with no id is a brand-new cleared/branched conversation: hide prior
        // session's saved count until monster-compact publishes for the new session.
        if (e.id === undefined) await update($, compCleared, () => true)
        await syncSession($, t, ttlMs)
        if (hasUi) {
          await refreshScene($)
          await scheduleCacheTick($)
        }
      }
    } catch {
      // Never block a session swap.
    }
    return res
  }).catch((_$, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    try {
      if (e.reason === 'unload') {
        cancelTimers()
        hasUi = false
      } else if (e.reason === 'clear' || e.reason === 'resume') {
        cacheGen++
        cacheTimer?.cancel()
        cacheTimer = undefined
        const t = await $.clock.now()
        await update($, ctx, () => null)
        await update($, cache, () => null)
        await update($, cacheTick, () => t)
        await update($, compactions, () => [])
        await update($, agents, () => [])
        await update($, compSeen, () => null)
        await update($, compCleared, () => true)
        await update($, mood, () => 'idle')
        await update($, moodAt, () => t)
        shownKey = undefined
      }
    } catch {
      // Best-effort cleanup on session end.
    }
    return next(e)
  })

  // Event-driven compaction observer: fires immediately when monster-compact publishes a
  // new value (0 polling). Restores from lasts: 'transcript' arrive with origin 'engine'
  // and update compSeen without falsely playing the compaction cut-in.
  on('state.set', { plugin: 'monster-compact', key: 'compaction' }, async ($, e, next) => {
    const res = await next(e)
    try {
      if ('value' in res && res.value?.isSet) {
        await recordCompaction($, published(e.value), next.origin.plugin === 'engine')
      }
    } catch {
      // Never fail monster-compact's state write.
    }
    return res
  }).catch((_$, e, next) => next(e))

  // Each response refreshes the prompt cache and reports the live usage.
  on('session.measure', async ($, e, next) => {
    await update($, ctx, () => e.context)
    // A reply's headers name every window the account has. A measure without one (a
    // limit status change) carries the windows whose reset has not passed by this
    // clock, so a window it lacks is kept: an idle Pro session past its 5h reset still
    // has a 5h limit. Only a real reply (with tokens or promptCache) can drop a window
    // or mark the session off-plan.
    const isReply =
      e.changed.includes('context') &&
      (e.promptCache !== undefined || e.context.tokens !== undefined)
    if (e.rateLimits.length) {
      const known = await read($, limits)
      const missing = isReply ? [] : known.filter(k => !e.rateLimits.some(l => l.kind === k.kind))
      await keepLimits($, [...e.rateLimits, ...missing])
    } else if (isReply && !(await read($, limits)).length) {
      await update($, noLimits, () => true)
    }

    if (e.promptCache !== undefined || (e.changed.includes('context') && e.context.tokens !== undefined)) {
      const t = await $.clock.now()
      const nextCache = cacheFromPromptCache(e.promptCache, ttlMs, e.changed.includes('context') ? t : null)
      if (nextCache !== null) {
        await update($, cache, () => nextCache)
        await update($, cacheTick, () => t)
        if (hasUi) await scheduleCacheTick($)
      }
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    // A sub-agent's own turn: the main loop's mood is not this one's to set.
    if (e.agentId) return next(e)
    await setMood($, 'working')
    await refreshScene($)
    return next(e)
  })

  // A sub-agent is starting: note it, so the working rotation can favour `subagents`
  // while it runs. The spawn's own answer is passed on untouched, whatever the note does.
  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    try {
      if (!('deny' in started && started.deny)) {
        const t = await $.clock.now()
        const id = 'agentId' in started ? started.agentId : undefined
        const run: AgentRun = id ? { id, from: t, until: null } : { from: t, until: t + SUBAGENT_LINGER_S * 1000 }
        await update($, agents, list => {
          const fresh = list.filter(a => t - a.from < SUBAGENT_STALE_S * 1000)
          const nextList = [...fresh, run]
          return nextList.length > SUBAGENT_MAX_STORED ? nextList.slice(-SUBAGENT_MAX_STORED) : nextList
        })
        await refreshScene($)
      }
    } catch {
      // The band's bookkeeping must never cost a spawn.
    }
    return started
  }).catch((_$, e, next) => next(e))

  // Task complete: the party plays once, then Claude relaxes, then idles. The hand-offs
  // are worked out from the clock on each frame (see sceneFor), so no timer can be lost.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId) {
      // A sub-agent's own turn ended: it is no longer running.
      const t = await $.clock.now()
      await update($, agents, list => list.map(a => (a.id === e.agentId && a.until === null ? { ...a, until: t } : a)))
      await refreshScene($)
      return next(e)
    }
    await setMood($, e.isAborted || e.reason === 'error' ? 'idle' : 'done')
    await refreshScene($)
    return next(e)
  })

  // The band above the prompt: a block of exact figures each for the account's limits
  // (5h and 7d, or 7d alone on a plan without a 5h limit) and the context (with tokens
  // left before the next compaction while monster-compact publishes them), led by the
  // mascot at the left. The terminal gets the same figures on one line.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const ui = $.ui.resolve(e)
    const { Box, Text } = ui
    // When collapsed nothing of the tree is on screen: return a minimal row without
    // reading state or building SVGs so the band's collapse toggle stays intact.
    if (e.props.isCollapsed) {
      return (
        <Box>
          <Text dimColor>pixel-buddy</Text>
        </Box>
      )
    }
    const rl = await read($, limits)
    const isOffPlan = await read($, noLimits)
    const t = await read($, minute)
    const c = await read($, ctx)
    const rawComp = published(await read($, compaction))
    const isCleared = await read($, compCleared)
    const comp = rawComp && isCleared ? { ...rawComp, count: 0, lastSaved: 0, totalSaved: 0, lastAt: null } : rawComp

    const limitStat = (kind: string, label: string): Stat => {
      const lim = rl.find(l => l.kind === kind)
      // A window whose reset has passed starts empty; its percent is from before it.
      const isReset = Boolean(lim?.resetsAt && t && Date.parse(lim.resetsAt) <= t)
      const percent = isReset ? 0 : Math.round(lim?.percentUsed ?? 0)
      return {
        key: kind,
        label,
        value: lim ? `${percent}%` : '–',
        unit: label,
        caption: isReset ? 'reset' : lim?.resetsAt && t ? `resets ${span(Date.parse(lim.resetsAt) - t)}` : 'waiting',
        bar: { percent },
      }
    }
    // Which windows apply depends on the plan (Ultra has no 5h limit), and the engine only
    // reports the ones the account has (each reply names them all); before any list is
    // known, both wait, and off a subscription there are none.
    const windows = isOffPlan && !rl.length ? [] : LIMIT_WINDOWS.filter(([kind]) => !rl.length || rl.some(l => l.kind === kind))
    const delta = comp ? deltaToCompact(c, comp.compactAtPercent) : undefined
    const saved = comp ? savedText(comp) : undefined
    // The context folds in what monster-compact publishes.
    const stats: Stat[] = [
      ...windows.map(([kind, label]) => limitStat(kind, label)),
      {
        key: 'context',
        label: 'context',
        value: c?.tokens === undefined ? '–' : kTokens(c.tokens),
        unit: c ? `/ ${kTokens(c.window)} context` : 'context',
        caption: [
          c?.percent === undefined ? 'waiting' : `${Math.round(c.percent)}% used`,
          ...(comp ? [compactDeltaText(delta, false), ...(saved ? [saved] : [])] : []),
        ].join(' · '),
        bar: { percent: Math.round(c?.percent ?? 0), ...(comp ? { tick: comp.compactAtPercent } : {}) },
      },
    ]

    if (e.surface !== 'desktop' && e.surface !== 'vscode') {
      const context = stats[windows.length] as Stat
      const limitText = (s: Stat) => [s.label, s.value, ...(s.caption.startsWith('resets ') ? [s.caption.slice(7)] : [])].join(' ')
      const line = [
        ...stats.slice(0, windows.length).map(limitText),
        c?.tokens === undefined ? 'ctx –' : `ctx ${context.value}/${kTokens(c.window)}${c.percent === undefined ? '' : ` ${Math.round(c.percent)}%`}`,
        ...(comp ? [compactDeltaText(delta, true), ...(saved ? [saved] : [])] : []),
      ].join(' · ')
      return (
        <Box>
          <Text dimColor>{line}</Text>
        </Box>
      )
    }
    const { Svg } = $.ui.resolve(e as typeof e & { surface: 'desktop' })

    const stored = await read($, mood)
    const m: Mood = e.props.isWorking ? 'working' : stored === 'working' ? 'idle' : stored
    const tFrame = await read($, frame)
    const since = m === stored ? await read($, moodAt) : 0
    const { mood: shownMood, shown } = await sceneAt($, tFrame, m, since)

    // The engine's typography (size, weight, tabular figures) where it takes it (typed
    // loosely: older engines' types do not know the props).
    const type = (props: object) => (typography ? props : {}) as object
    // Context gets twice a limit's share of the width.
    const blocks: Block[] = stats.map(s => ({ ...s, grow: s.key === 'context' ? 2 : 1 }))
    const block = (s: Block) => (
      <Box key={s.key} flexDirection="column" flexGrow={s.grow} flexShrink={1} width={0}>
        <Box flexDirection="row" alignItems="flex-end" gap={UNIT_GAP}>
          <Text {...type({ size: 'title', weight: 'semibold', tabular: true })} bold={!typography} wrap="truncate-end">
            {s.value}
          </Text>
          {s.unit ? <Text dimColor wrap="truncate-end">{s.unit}</Text> : null}
        </Box>
        <Text dimColor {...type({ size: 'footnote' })} wrap="truncate-end">
          {s.caption}
        </Text>
        {s.bar ? (
          <Svg source={stretchBarSvg(s.bar.percent, levelColor(s.bar.percent), s.bar.tick)} alt={`${s.label} bar, ${s.bar.percent}%`} height={BAR_HEIGHT} />
        ) : null}
      </Box>
    )

    // The scene's whole loop as one picture that plays itself: the same markup for as long
    // as the scene is on show, so the app keeps playing it while the stats redraw. A scene
    // too big for that (none today) shows as a still.
    const mascotSvg = (variant: 'bleed' | 'inline') => {
      const animated = animatedSceneSvg(shown.scene, variant)
      return (
        <Svg
          source={animated ?? sceneSvg(shown.scene, shown.local, variant, tFrame / 1000)}
          alt={`Claude is ${shownMood === 'done' ? 'celebrating' : shownMood === 'relax' ? 'relaxing' : shownMood}`}
          width={variant === 'bleed' ? SCENE_WIDTH : SCENE_BODY_WIDTH}
          height={variant === 'bleed' ? SCENE_HEIGHT : SCENE_BODY_HEIGHT}
          isInteractive={animated !== null}
        />
      )
    }
    const statRow = (
      <Box flexDirection="row" alignItems="center" flexWrap="nowrap" flexGrow={1} flexShrink={1} columnGap={STAT_GAP}>
        {blocks.map(block)}
      </Box>
    )

    // Wide: one row that never wraps, so the band keeps the height the bled picture's
    // outline was measured for. The picture is out of the flow, pinned by its top-left
    // corner past the band's edge; the blank holds its room before the stats, which share
    // the rest of the band.
    if (BLEED && e.props.bodyColumns >= WIDE_MIN_COLUMNS(blocks.length)) {
      return (
        <Box position="relative" flexDirection="row" alignItems="center" flexWrap="nowrap" columnGap={MASCOT_GAP} paddingX={1}>
          <Box position="absolute" top={BLEED_TOP} left={BLEED_LEFT} flexDirection="row" alignItems="flex-start">
            {mascotSvg('bleed')}
          </Box>
          <Box flexShrink={0}>
            <Svg source={MASCOT_SPACER} alt="mascot space" width={BLEED_SPACER_WIDTH} height={BLEED_SPACER_HEIGHT} />
          </Box>
          {statRow}
        </Box>
      )
    }
    // Narrow: no bleed. The picture has the first row to itself, in the flow and never
    // squeezed; the stats share the row under it.
    return (
      <Box flexDirection="column" alignItems="stretch" rowGap={STAT_ROW_GAP} paddingX={1}>
        <Box flexShrink={0}>{mascotSvg('inline')}</Box>
        {statRow}
      </Box>
    )
  })

  // Beside the model picker: prompt-cache countdown and context fill, keeping whatever
  // lower mods and the engine itself draw in SessionMode via `await next(e)`.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const below = await next(e)
    const { Box, Text } = $.ui.resolve(e)
    const cacheState = await read($, cache)
    const tNow = await read($, cacheTick)
    const c = await read($, ctx)
    const left = cacheState?.isWarm && cacheState.expiresAt !== null ? cacheState.expiresAt - tNow : 0
    const warm = Boolean(cacheState?.isWarm && left > 0)
    const cacheLabel = cacheState === null ? 'cache –' : warm ? `cache ${formatCacheLeft(left)}` : 'cache cold'
    const cacheColor = !warm ? undefined : left <= 60_000 ? AMBER : GREEN
    const pct = c?.percent
    const ctxLabel =
      pct === undefined ? 'ctx –' : `ctx ${pct}%${c?.tokens ? ` · ${kTokens(c.tokens)}/${kTokens(c.window)}` : ''}`
    const hasModes = e.props.modes.length > 0

    if (e.surface !== 'desktop' && e.surface !== 'vscode') {
      return (
        <Box flexDirection="row" gap={1}>
          <Text dimColor>{[cacheLabel, ctxLabel].join('  ·  ')}</Text>
          {hasModes ? <Text dimColor>·</Text> : null}
          {below}
        </Box>
      )
    }
    const { Svg } = $.ui.resolve(e as typeof e & { surface: 'desktop' })
    const cacheTtlMs = cacheState?.ttlMs || ttlMs

    return (
      <Box flexDirection="row" alignItems="center" gap={1}>
        <Svg source={hourglassSvg(warm ? left / cacheTtlMs : 0)} alt="prompt cache timer" width={14} height={18} />
        <Text color={cacheColor} dimColor={!warm}>{cacheLabel}</Text>
        <Text dimColor>·</Text>
        <Svg source={ctxBarSvg(pct ?? 0)} alt="context used" width={39} height={8} />
        <Text dimColor>{ctxLabel}</Text>
        {hasModes ? <Text dimColor>·</Text> : null}
        {below}
      </Box>
    )
  })
}
