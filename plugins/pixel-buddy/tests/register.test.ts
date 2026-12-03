import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { Compaction, Limit } from '../types'
import { eventScenes, nativeScenes } from '../hooks/native'
import { compact, flatten, topLevel } from '../hooks/animate'
import { compactionFired, pick } from '../hooks/rotation'
import { SVG_SOURCE_MAX, animatedSceneSvg, animationStep } from '../hooks/scene'
import { publisher } from './fixtures/publisher'

const NOW = Date.parse('2026-10-07T12:00:00.000Z')
const PROPS = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 12,
  bodyColumns: 160,
  scroll: { offset: 0, bodyRows: 11 },
  view: {},
}
const NONE: Compaction = { compactAtPercent: 60, count: 0, lastSaved: 0, lastSavedMeasured: false, totalSaved: 0, lastAt: null }
const ONE: Compaction = { ...NONE, count: 1, lastSaved: 172_000, totalSaved: 172_000, lastAt: NOW }
// The context bar's tick: a 2 px line at 60% of the bar's 1000-unit drawing.
const TICK = '<line x1="600" y1="0" x2="600" y2="7" stroke="#e8e6df" stroke-width="2" vector-effect="non-scaling-stroke"/>'

// The mocked clock of the band last mounted.
let clock: ReturnType<typeof mock.clock>

const WEEK = { kind: 'seven_day', percentUsed: 19, resetsAt: '2026-10-13T12:00:00.000Z' }
const READ_LIMITS = [{ kind: 'five_hour', percentUsed: 41, resetsAt: '2026-10-07T15:12:00.000Z' }, WEEK]

// A session whose context stands at `percent` (none before a reading), with the usage
// windows the engine reports at its start (both read, unless given), and the band
// mounted on `surface`. `seated` is what monster-compact has published; undefined is
// that plugin publishing nothing.
async function band<S extends 'terminal' | 'desktop'>($: Engine, on: On, surface: S, seated?: Compaction, percent?: number, version = '2.1.295', rateLimits: Limit[] = READ_LIMITS) {
  clock = mock.clock(on, { now: NOW })
  mock.env(on, seated ? { COMPACTION: JSON.stringify(seated) } : {})
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('session.version', () => ({ value: { version, base: version } }))
  on('session.usage', () => ({
    value: {
      startedAt: NOW,
      context: { window: 200_000, ...(percent === undefined ? {} : { tokens: percent * 2000, percent }) },
      rateLimits,
    },
  }))
  await $.session.start({ surface, isInteractive: true, cwd: '/work' })
  return $.ui.mount({ plugin: 'pixel-buddy', surface, component: 'AbovePrompt', props: PROPS })
}

// A desktop band's stat blocks (their keys, in order), its bars (every Svg that says
// it is one), its mascot, and its texts in reading order.
async function columns($: Engine, on: On, seated?: Compaction, percent?: number) {
  const ui = await band($, on, 'desktop', seated, percent)
  const svgs = (await ui.findAll({ type: 'Svg' })).map(s => s.props as { source: string; alt: string; width: number; height: number })
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  const tree = (await ui.drawn()) as unknown as { children: { children: { props: { key: string } }[] }[] }
  // The bled mascot and the blank holding its room lead; the stat blocks follow.
  const keys = tree.children[2]?.children.map(c => c.props.key)
  return { keys, bars: svgs.filter(s => / bar, /.test(s.alt)), mascot: svgs.filter(s => s.alt.startsWith('Claude is')), texts }
}

const LIMITS = ['41%', '5h', 'resets 3h 12m', '19%', '7d', 'resets 6d 0h']
const CONTEXT = ['80k', '/ 200k context', '40% used']
// The context block's caption with monster-compact's value: 80k of a 200k window
// against a 60% threshold leaves 120k - 80k.
const WITH_COMPACT = (saved: string) => ['80k', '/ 200k context', `40% used · 40k to compact · ${saved}`]

describe('register', () => {
  test('desktop: the mascot and three blocks while nothing is published', { plugins: [publisher] }, async ($, on) => {
    const { keys, bars, mascot, texts } = await columns($, on, undefined, 40)
    expect(keys).toEqual(['five_hour', 'seven_day', 'context'])
    expect(texts).toEqual([...LIMITS, ...CONTEXT])
    expect(bars.map(b => b.alt)).toEqual(['5h bar, 41%', '7d bar, 19%', 'context bar, 40%'])
    // No threshold is known, so the context bar carries no tick.
    expect(bars.some(b => b.source.includes('#e8e6df'))).toBe(false)
    // The bars stretch to their block: drawn 1000 units wide, scaled without proportion.
    expect(bars[0]?.source).toContain('preserveAspectRatio="none"')
    expect(bars[0]?.source).toContain('<line x1="0" y1="3.5" x2="410" y2="3.5" stroke="#4cc35a"')
    expect(bars.map(b => b.width)).toEqual([undefined, undefined, undefined])
    expect(mascot.map(m => [m.width, m.height])).toEqual([[216, 104]])
  })

  test('desktop: the context caption and tick carry the compaction state when present', { plugins: [publisher] }, async ($, on) => {
    const { keys, bars, mascot, texts } = await columns($, on, { ...ONE, count: 3 }, 40)
    expect(keys).toEqual(['five_hour', 'seven_day', 'context'])
    expect(texts).toEqual([...LIMITS, ...WITH_COMPACT('saved ~172k (3×)')])
    // The tick is on the context bar alone.
    expect(bars.map(b => [b.alt, b.source.includes(TICK)])).toEqual([
      ['5h bar, 41%', false],
      ['7d bar, 19%', false],
      ['context bar, 40%', true],
    ])
    expect(mascot).toHaveLength(1)
  })

  test('desktop: a measured saving stands without the mark', { plugins: [publisher] }, async ($, on) => {
    const measured = { ...ONE, lastSaved: 85_343, totalSaved: 85_343, lastSavedMeasured: true, lastBefore: 164_377, lastAfter: 79_034 }
    const { texts } = await columns($, on, measured, 40)
    expect(texts.slice(-3)).toEqual(WITH_COMPACT('saved 85k'))
  })

  test('desktop: a value without a usable threshold draws the plain context block', { plugins: [publisher] }, async ($, on) => {
    const { compactAtPercent: _none, ...partial } = ONE
    const { keys, bars, texts } = await columns($, on, partial as Compaction, 40)
    expect(keys).toEqual(['five_hour', 'seven_day', 'context'])
    expect(texts).toEqual([...LIMITS, ...CONTEXT])
    expect(bars.some(b => b.source.includes('#e8e6df'))).toBe(false)
  })

  test('terminal: one line with the same figures', { plugins: [publisher] }, async ($, on) => {
    const ui = await band($, on, 'terminal', ONE, 40)
    expect((await ui.findAll({ type: 'Text' })).map(t => [t.text, t.props])).toEqual([
      ['5h 41% 3h 12m · 7d 19% 6d 0h · ctx 80k/200k 40% · 40k left · saved ~172k', { dimColor: true }],
    ])
  })

  test('desktop: a session with no reply yet shows the limits kept in the store; a window past its reset shows reset', { plugins: [publisher] }, async ($, on) => {
    // Measured in another session a minute ago; the engine here knows none yet.
    const kept = [{ ...READ_LIMITS[0], resetsAt: '2026-10-07T12:02:00.000Z' }, READ_LIMITS[1]]
    mock.store(on, { limits: { limits: kept, at: NOW - 60_000 } })
    const ui = await band($, on, 'desktop', undefined, 40, '2.1.295', [])
    const limitTexts = async () => (await ui.findAll({ type: 'Text' })).map(t => t.text).slice(0, 6)
    const limitBars = async () => (await ui.findAll({ type: 'Svg' })).map(s => (s.props as { alt: string }).alt).filter(a => /^(5h|7d) bar, /.test(a))
    expect(await limitTexts()).toEqual(['41%', '5h', 'resets 2m', '19%', '7d', 'resets 6d 0h'])
    // Past the 5h reset, at the band's next minute: that window starts again from empty.
    await clock.advance(3 * 60_000)
    expect(await limitTexts()).toEqual(['0%', '5h', 'reset', '19%', '7d', 'resets 5d 23h'])
    expect(await limitBars()).toEqual(['5h bar, 0%', '7d bar, 19%'])
  })

  test('desktop: a plan without a 5h limit (Ultra) shows the 7d block alone', { plugins: [publisher] }, async ($, on) => {
    const ui = await band($, on, 'desktop', ONE, 40, '2.1.295', [WEEK])
    const tree = (await ui.drawn()) as unknown as { children: { children: { props: { key: string } }[] }[] }
    expect(tree.children[2]?.children.map(c => c.props.key)).toEqual(['seven_day', 'context'])
    const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    expect(texts).toEqual(['19%', '7d', 'resets 6d 0h', ...WITH_COMPACT('saved ~172k')])
  })

  test('terminal: a plan without a 5h limit leaves it off the line', { plugins: [publisher] }, async ($, on) => {
    const ui = await band($, on, 'terminal', ONE, 40, '2.1.295', [WEEK])
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toEqual(['7d 19% 6d 0h · ctx 80k/200k 40% · 40k left · saved ~172k'])
  })

  test('desktop: before any list is known both windows wait', { plugins: [publisher] }, async ($, on) => {
    const ui = await band($, on, 'desktop', undefined, 40, '2.1.295', [])
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).slice(0, 6)).toEqual(['–', '5h', 'waiting', '–', '7d', 'waiting'])
  })

  test('desktop: a 7d-only list kept in the store drops the 5h column in a session with no reply yet', { plugins: [publisher] }, async ($, on) => {
    mock.store(on, { limits: { limits: [WEEK], at: NOW - 60_000 } })
    const ui = await band($, on, 'desktop', undefined, 40, '2.1.295', [])
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).slice(0, 3)).toEqual(['19%', '7d', 'resets 6d 0h'])
  })

  test('desktop: a reply with no rate limits (off a subscription) leaves the limit columns out', { plugins: [publisher] }, async ($, on) => {
    const ui = await band($, on, 'desktop', undefined, 40, '2.1.295', [])
    await $.session.measure({ context: { window: 200_000, tokens: 80_000, percent: 40 }, rateLimits: [], changed: ['context'] })
    const tree = (await ui.drawn()) as unknown as { children: { children: { props: { key: string } }[] }[] }
    expect(tree.children[2]?.children.map(c => c.props.key)).toEqual(['context'])
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toEqual(CONTEXT)
  })

  test('desktop: a status-change measure lacking the 5h window keeps it; a reply lacking it drops it', { plugins: [publisher] }, async ($, on) => {
    const ui = await band($, on, 'desktop', undefined, 40)
    const keys = async () => ((await ui.drawn()) as unknown as { children: { children: { props: { key: string } }[] }[] }).children[2]?.children.map(c => c.props.key)
    const context = { window: 200_000, tokens: 80_000, percent: 40 }
    await $.session.measure({ context, rateLimits: [WEEK], changed: ['rateLimits'] })
    expect(await keys()).toEqual(['five_hour', 'seven_day', 'context'])
    await $.session.measure({ context, rateLimits: [WEEK], changed: ['context', 'rateLimits'] })
    expect(await keys()).toEqual(['seven_day', 'context'])
  })

  test('desktop: a list of no known window draws a narrow band with the context block alone', { plugins: [publisher] }, async ($, on) => {
    await band($, on, 'desktop', ONE, 40, '2.1.295', [{ kind: 'spend_limit', percentUsed: 30 }])
    const ui = await $.ui.mount({ plugin: 'pixel-buddy', surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS, bodyColumns: 50 } })
    const tree = (await ui.drawn()) as unknown as { children: { children: { props: { key: string } }[] }[] }
    expect(tree.children[1]?.children.map(c => c.props.key)).toEqual(['context'])
  })

  test('desktop: two blocks from 60 cells put the mascot beside the stats; below, above them', { plugins: [publisher] }, async ($, on) => {
    await band($, on, 'desktop', ONE, 40, '2.1.295', [WEEK])
    const shape = async (bodyColumns: number) => {
      const ui = await $.ui.mount({ plugin: 'pixel-buddy', surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS, bodyColumns } })
      const svgs = (await ui.findAll({ type: 'Svg' })).map(s => s.props as { alt: string; width: number })
      const tree = (await ui.drawn()) as unknown as { children: { children: { props: { key: string } }[] }[] }
      return { mascotWidth: svgs.find(s => s.alt.startsWith('Claude is'))?.width, keys: tree.children.at(-1)?.children.map(c => c.props.key) }
    }
    expect(await shape(60)).toEqual({ mascotWidth: 216, keys: ['seven_day', 'context'] })
    expect(await shape(59)).toEqual({ mascotWidth: 192, keys: ['seven_day', 'context'] })
  })

  test('desktop: three blocks (a 5h limit too) need 78 cells beside the mascot', { plugins: [publisher] }, async ($, on) => {
    await band($, on, 'desktop', ONE, 40)
    const mascotWidth = async (bodyColumns: number) => {
      const ui = await $.ui.mount({ plugin: 'pixel-buddy', surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS, bodyColumns } })
      return (await ui.findAll({ type: 'Svg' })).map(s => s.props as { alt: string; width: number }).find(s => s.alt.startsWith('Claude is'))?.width
    }
    expect(await mascotWidth(78)).toBe(216)
    expect(await mascotWidth(77)).toBe(192)
  })

  test('desktop: the engine\'s own list at session start outranks an older stored one', { plugins: [publisher] }, async ($, on) => {
    mock.store(on, { limits: { limits: [WEEK], at: NOW - 60_000 } })
    const ui = await band($, on, 'desktop', undefined, 40)
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).slice(0, 6)).toEqual(LIMITS)
  })

  test('rotation: a compaction cuts in at the next loop boundary for two loops, then the rotation resumes', () => {
    expect(compactionFired({ count: 1, lastAt: 10 }, { count: 2, lastAt: 20 })).toBe(true)
    expect(compactionFired({ count: 1, lastAt: 10 }, { count: 1, lastAt: 10 })).toBe(false)
    const SEED = 7
    const playing = pick('working', 4, SEED)
    const boundary = playing.scene.loop
    const span = 2 * (eventScenes.compaction?.scene.loop ?? 0)
    const cues = { compactions: [4] }
    // Noticed 4 s in: the scene on show finishes its loop first.
    expect(pick('working', boundary - 0.1, SEED, cues).name).toBe(playing.name)
    expect(pick('working', boundary + 0.1, SEED, cues).name).toBe('compaction')
    expect(pick('working', boundary + span - 0.1, SEED, cues).name).toBe('compaction')
    // Then the rotation is where it would have been at that boundary.
    const resumed = pick('working', boundary + span + 0.1, SEED, cues)
    const undisturbed = pick('working', boundary + 0.1, SEED)
    expect([resumed.name, resumed.local]).toEqual([undisturbed.name, undisturbed.local])
  })

  test('desktop: the mascot is one picture that plays itself, sent again only when the scene changes', { plugins: [publisher] }, async ($, on) => {
    const ui = await band($, on, 'desktop', undefined, 40)
    const mascot = async () =>
      (await ui.findAll({ type: 'Svg' })).map(s => s.props as { source: string; alt: string; isInteractive?: boolean }).find(s => s.alt.startsWith('Claude is'))
    const first = await mascot()
    expect(first?.isInteractive).toBe(true)
    expect(first?.source).toContain('<animate ')
    expect(first?.source.length).toBeLessThanOrEqual(SVG_SOURCE_MAX)
    // Within the scene nothing changes: the same markup a few seconds on.
    await clock.advance(3_000)
    expect((await mascot())?.source).toBe(first?.source)
    // Over two minutes of idling the picture changes once a scene, never once a tick:
    // the scenes play at least 6 s, so at most one change in six seconds.
    const sources: string[] = []
    for (let s = 0; s < 120; s++) {
      await clock.advance(1_000)
      const now = (await mascot())?.source ?? ''
      if (now !== sources.at(-1)) sources.push(now)
    }
    expect(sources.length).toBeGreaterThanOrEqual(3)
    expect(sources.length).toBeLessThanOrEqual(120 / 6 + 2)
    expect((await mascot())?.source).not.toBe(first?.source)
  })

  test('desktop: a new turn shows a working scene at once', { plugins: [publisher] }, async ($, on) => {
    on('turn.start', (_$, e) => ({ turnId: e.turnId }))
    await band($, on, 'desktop', undefined, 40)
    await $.turn.start({ text: 'hi', turnId: 't1' })
    const ui = await $.ui.mount({ plugin: 'pixel-buddy', surface: 'desktop', component: 'AbovePrompt', props: { ...PROPS, isWorking: true } })
    const alt = (await ui.findAll({ type: 'Svg' })).map(s => s.props as { alt: string }).find(s => s.alt.startsWith('Claude is'))?.alt
    expect(alt).toBe('Claude is working')
  })

  test('desktop: a sub-agent starting its own turn leaves the main mood alone', { plugins: [publisher] }, async ($, on) => {
    on('turn.start', (_$, e) => ({ turnId: e.turnId }))
    const ui = await band($, on, 'desktop', undefined, 40)
    const mascot = async () => (await ui.findAll({ type: 'Svg' })).map(s => s.props as { source: string; alt: string }).find(s => s.alt.startsWith('Claude is'))
    const before = await mascot()
    await $.turn.start({ text: 'research', turnId: 't2', agentId: 'agent-1' })
    // The idle entry, its seed and so its scene are untouched.
    expect((await mascot())?.source).toBe(before?.source)
    expect((await mascot())?.alt).toBe('Claude is idle')
  })

  test('desktop: values are large, semibold and tabular only on an engine that takes the props', { plugins: [publisher] }, async ($, on) => {
    // The kit validates with the engine running the test: one older than TYPOGRAPHY_FROM
    // refuses the prop (which is why the band asks), so there the check cannot run.
    const ui = await band($, on, 'desktop', undefined, 40, '2.1.299').catch((error: Error) => {
      if (/Text prop "tabular" is not allowed/.test(error.message)) return undefined
      throw error
    })
    if (!ui) return
    const value = (await ui.findAll({ type: 'Text' })).find(t => t.text === '41%')
    expect(value?.props).toMatchObject({ size: 'title', weight: 'semibold', tabular: true })
  })

  test('desktop: plain bold values on an older engine', { plugins: [publisher] }, async ($, on) => {
    const ui = await band($, on, 'desktop', undefined, 40, '2.1.295')
    const value = (await ui.findAll({ type: 'Text' })).find(t => t.text === '41%')
    expect(value?.props).toMatchObject({ bold: true })
    for (const prop of ['tabular', 'size']) expect(value?.props).not.toHaveProperty(prop)
  })

  test('animation: every scene fits as one picture of allowed elements', () => {
    for (const variant of ['bleed', 'inline'] as const) {
      for (const { name, scene } of [...Object.values(eventScenes), ...Object.values(nativeScenes).flat()]) {
        const svg = animatedSceneSvg(scene, variant)
        expect([name, variant, svg !== null]).toEqual([name, variant, true])
        expect([name, variant, animationStep(scene, variant)]).toEqual([name, variant, 0.1])
        expect((svg as string).length).toBeLessThanOrEqual(SVG_SOURCE_MAX)
        // The desktop's scrub drops these, and every event-handler attribute.
        expect(/<(script|foreignObject|image|a|iframe)[\s>]/i.test(svg as string)).toBe(false)
        expect(/\son[a-z]+=/i.test(svg as string)).toBe(false)
        // Built once: the same string every time.
        expect(animatedSceneSvg(scene, variant)).toBe(svg)
      }
    }
  })

  test('animation: elements split, the crab flattens, same-color pixels merge only where order allows', () => {
    expect(topLevel('<rect x="0" y="0" width="1" height="1" fill="#fff"/><g opacity="0.5"><rect x="1" y="1" width="1" height="1" fill="#000"/></g>')).toEqual([
      '<rect x="0" y="0" width="1" height="1" fill="#fff"/>',
      '<g opacity="0.5"><rect x="1" y="1" width="1" height="1" fill="#000"/></g>',
    ])
    expect(flatten('<g transform="translate(2 3)"><rect x="1" y="0" width="2" height="1" fill="#d97757"/></g>')).toEqual([
      '<rect x="3" y="3" width="2" height="1" fill="#d97757"/>',
    ])
    const red = (x: number) => `<rect x="${x}" y="0" width="1" height="1" fill="#f00"/>`
    const blue = (x: number) => `<rect x="${x}" y="0" width="1" height="1" fill="#00f"/>`
    // Apart: the two reds join one path past the blue.
    expect(compact([red(0), blue(1), red(2)])).toBe('<path d="M0 0h1v1h-1zM2 0h1v1h-1z" fill="#f00"/><path d="M1 0h1v1h-1z" fill="#00f"/>')
    // Over the blue: the second red must stay on top, so it gets its own path.
    expect(compact([red(0), blue(1), red(1)])).toBe('<path d="M0 0h1v1h-1z" fill="#f00"/><path d="M1 0h1v1h-1z" fill="#00f"/><path d="M1 0h1v1h-1z" fill="#f00"/>')
    // Translucent pixels on top of each other stack, so they stay separate.
    const glass = '<rect x="0" y="0" width="1" height="1" fill="#fff" fill-opacity="0.5"/>'
    expect(compact([glass, glass])).toBe('<path d="M0 0h1v1h-1z" fill="#fff" fill-opacity="0.5"/><path d="M0 0h1v1h-1z" fill="#fff" fill-opacity="0.5"/>')
  })

  test('desktop & terminal: cumulative totalSaved is shown across multiple compactions', { plugins: [publisher] }, async ($, on) => {
    const cumulative: Compaction = {
      compactAtPercent: 60,
      count: 3,
      lastSaved: 85_000,
      lastSavedMeasured: true,
      lastBefore: 165_000,
      lastAfter: 80_000,
      totalSaved: 420_000,
      lastAt: NOW,
    }
    const { texts } = await columns($, on, cumulative, 40)
    expect(texts.slice(-3)).toEqual(WITH_COMPACT('saved 420k (3×)'))
  })

  test('desktop & terminal: context past the compaction threshold shows overrun', { plugins: [publisher] }, async ($, on) => {
    const { texts } = await columns($, on, ONE, 70)
    expect(texts.slice(-3)).toEqual(['140k', '/ 200k context', '70% used · +20k over compact · saved ~172k'])
    const term = await $.ui.mount({ plugin: 'pixel-buddy', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
    expect((await term.findAll({ type: 'Text' })).map(t => t.text)).toEqual([
      '5h 41% 3h 12m · 7d 19% 6d 0h · ctx 140k/200k 70% · +20k over · saved ~172k',
    ])
  })

  test('desktop: isCollapsed skips SVGs and returns a minimal placeholder row', { plugins: [publisher] }, async ($, on) => {
    await band($, on, 'desktop', ONE, 40)
    const collapsed = await $.ui.mount({
      plugin: 'pixel-buddy',
      surface: 'desktop',
      component: 'AbovePrompt',
      props: { ...PROPS, isCollapsed: true },
    })
    expect(await collapsed.findAll({ type: 'Svg' })).toHaveLength(0)
    expect((await collapsed.findAll({ type: 'Text' })).map(t => t.text)).toEqual(['pixel-buddy'])
  })

  test('desktop: a non-reply context measure without tokens does not falsely hide limits', { plugins: [publisher] }, async ($, on) => {
    const ui = await band($, on, 'desktop', undefined, undefined, '2.1.335', [])
    await $.session.measure({ context: { window: 200_000 }, rateLimits: [], changed: ['context'] })
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).slice(0, 6)).toEqual(['–', '5h', 'waiting', '–', '7d', 'waiting'])
  })

  test('SessionMode: uses real promptCache with adaptive 2m cadence and preserves next(e)', { plugins: [publisher] }, async ($, on) => {
    await band($, on, 'desktop', undefined, 40, '2.1.335')
    const ui = await $.ui.mount({
      plugin: 'pixel-buddy',
      surface: 'desktop',
      component: 'SessionMode',
      props: { modes: ['focus'] },
    })
    expect(await ui.keepsBeneath()).toBe(true)
    const texts = async () => (await ui.findAll({ type: 'Text' })).map(t => t.text)
    expect(await texts()).toContain('cache –')

    // 5m TTL warm cache: starts at 5m (whole-minute display above 2m).
    await $.session.measure({
      context: { window: 200_000, tokens: 80_000, percent: 40 },
      rateLimits: READ_LIMITS,
      promptCache: { isWarm: true, expiresAt: NOW + 5 * 60_000, ttl: '5m' },
      changed: ['context', 'promptCache'],
    })
    expect(await texts()).toContain('cache 5m')

    // Advancing 30s inside >2m window keeps whole-minute display (no 1s churn).
    await clock.advance(30_000)
    expect(await texts()).toContain('cache 5m')

    // Advancing to 2m remaining switches to M:SS 1-second cadence.
    await clock.advance(2 * 60_000 + 30_100)
    expect(await texts()).toContain('cache 2:00')

    await clock.advance(1_100)
    expect(await texts()).toContain('cache 1:59')

    // Past expiry transitions to cold.
    await clock.advance(2 * 60_000)
    expect(await texts()).toContain('cache cold')

    // Explicit cold promptCache shows cold immediately.
    await $.session.measure({
      context: { window: 200_000, tokens: 80_000, percent: 40 },
      rateLimits: READ_LIMITS,
      promptCache: { isWarm: false, ttl: '1h' },
      changed: ['promptCache'],
    })
    expect(await texts()).toContain('cache cold')
  })

  test('compaction cut-in fires immediately via state.set without polling', {
    plugins: [
      {
        name: 'monster-compact',
        register(on) {
          on('session.start', async ($, e, next) => {
            await $.state.set({ plugin: 'monster-compact', key: 'compaction' }, {
              compactAtPercent: 60,
              count: 0,
              lastSaved: 0,
              lastSavedMeasured: false,
              totalSaved: 0,
              lastAt: null,
            })
            return next(e)
          })
          on('turn.complete', async ($, e, next) => {
            await $.state.set({ plugin: 'monster-compact', key: 'compaction' }, {
              compactAtPercent: 60,
              count: 1,
              lastSaved: 172_000,
              lastSavedMeasured: false,
              totalSaved: 172_000,
              lastAt: await $.clock.now(),
            })
            return next(e)
          })
        },
      },
    ],
  }, async ($, on) => {
    on('turn.complete', (_$, e) => ({ text: e.answer }))
    const ui = await band($, on, 'desktop', undefined, 40, '2.1.335')
    const mascotSrc = async () =>
      (await ui.findAll({ type: 'Svg' }))
        .map(s => s.props as { source: string; alt: string })
        .find(s => s.alt.startsWith('Claude is'))?.source
    const before = await mascotSrc()
    const compSvg = animatedSceneSvg(eventScenes.compaction!.scene, 'bleed')

    // Trigger a live compaction publish from monster-compact on turn.complete.
    await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'ok', durationMs: 100, isAborted: false })
    // Advance past done's single loop (6s) so relax begins and compaction cuts in immediately.
    await clock.advance(6_500)
    expect(await mascotSrc()).not.toBe(before)
    expect(await mascotSrc()).toBe(compSvg)
  })

  test('session.end(clear) resets context and cache; skipped session.load preserves state', { plugins: [publisher] }, async ($, on) => {
    on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
    on('session.load', () => ({ skip: 'blocked' }))
    const ui = await band($, on, 'desktop', ONE, 40, '2.1.335')
    const mode = await $.ui.mount({ plugin: 'pixel-buddy', surface: 'desktop', component: 'SessionMode', props: { modes: [] } })
    await $.session.measure({
      context: { window: 200_000, tokens: 80_000, percent: 40 },
      rateLimits: READ_LIMITS,
      promptCache: { isWarm: true, expiresAt: NOW + 10 * 60_000, ttl: '1h' },
      changed: ['context', 'promptCache'],
    })
    expect((await mode.findAll({ type: 'Text' })).map(t => t.text)).toContain('cache 10m')

    // A skipped session.load must leave live state untouched.
    await $.session.load({ id: 's2' })
    expect((await mode.findAll({ type: 'Text' })).map(t => t.text)).toContain('cache 10m')

    // session.end(clear) clears context, cache, and stale saved count cleanly.
    await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
    expect((await mode.findAll({ type: 'Text' })).map(t => t.text)).toContain('cache –')
    const afterClear = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    expect(afterClear.some(t => t.startsWith('waiting'))).toBe(true)
    expect(afterClear.some(t => t.includes('saved'))).toBe(false)
  })

  test('session.end(unload) cancels all timers cleanly', { plugins: [publisher] }, async ($, on) => {
    on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
    let storeGets = 0
    on('store.get', () => {
      storeGets++
      return { value: undefined }
    })
    await band($, on, 'desktop', undefined, 40, '2.1.335')
    await $.session.end({ reason: 'unload', sessionId: 's1', resume: { id: 's1' } })
    const afterUnload = storeGets
    await clock.advance(3 * 60_000)
    expect(storeGets).toBe(afterUnload)
  })

  test('double session.start cancels previous timers instead of leaking duplicates', { plugins: [publisher] }, async ($, on) => {
    let storeGets = 0
    on('store.get', () => {
      storeGets++
      return { value: undefined }
    })
    await band($, on, 'desktop', undefined, 40, '2.1.335')
    await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
    const baseline = storeGets
    // One 60s tick should trigger exactly 1 adoptLimits() store.get, not 2.
    await clock.advance(60_000)
    expect(storeGets - baseline).toBe(1)
  })

  test('headless session starts no UI timers while still keeping rate limits in store', { plugins: [publisher] }, async ($, on) => {
    clock = mock.clock(on, { now: NOW })
    let storedLimits: unknown
    on('store.get', () => ({ value: undefined }))
    on('store.set', (_$, e) => {
      if (e.key === 'limits') storedLimits = e.value
      return { value: undefined }
    })
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('session.measure', (_$, e) => ({ changed: e.changed }))
    on('session.version', () => ({ value: { version: '2.1.335', base: '2.1.335' } }))
    on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: [] } }))
    await $.session.start({ surface: null, isInteractive: false, cwd: '/work' })
    await $.session.measure({
      context: { window: 200_000, tokens: 10_000, percent: 5 },
      rateLimits: [WEEK],
      changed: ['context', 'rateLimits'],
    })
    expect((storedLimits as { limits: Limit[] } | undefined)?.limits).toEqual([WEEK])
  })

  test('desktop SDK startup: starts with surface=null, arms timers on session.attach, disarms on session.detach', { plugins: [publisher] }, async ($, on) => {
    clock = mock.clock(on, { now: NOW })
    let surfaces: string[] = []
    let storeGets = 0
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('session.measure', (_$, e) => ({ changed: e.changed }))
    on('session.version', () => ({ value: { version: '2.1.334', base: '2.1.334' } }))
    on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000, tokens: 80_000, percent: 40 }, rateLimits: [WEEK] } }))
    on('session.surfaces', () => ({ value: surfaces as unknown as readonly ('desktop')[] }))
    on('session.attach', (_$, e) => {
      surfaces = [e.surface]
      return { clientId: e.clientId }
    })
    on('session.detach', (_$, e) => {
      surfaces = []
      return { clientId: e.clientId }
    })
    on('store.get', () => {
      storeGets++
      return { value: undefined }
    })

    // Exact Claude Desktop startup: SDK mode with no surface yet.
    await $.session.start({ surface: null, isInteractive: false, cwd: '/work' })
    const beforeAttach = storeGets
    await clock.advance(60_000)
    expect(storeGets).toBe(beforeAttach)

    // Desktop attaches its surface afterwards: minute, scene, and cache timers must arm!
    await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
    const afterAttach = storeGets
    expect(afterAttach).toBe(beforeAttach + 1)
    const ui = await $.ui.mount({ plugin: 'pixel-buddy', surface: 'desktop', component: 'AbovePrompt', props: PROPS })
    const mode = await $.ui.mount({ plugin: 'pixel-buddy', surface: 'desktop', component: 'SessionMode', props: { modes: [] } })
    const firstMascot = (await ui.findAll({ type: 'Svg' }))
      .map(s => s.props as { source: string; alt: string })
      .find(s => s.alt.startsWith('Claude is'))?.source

    await $.session.measure({
      context: { window: 200_000, tokens: 80_000, percent: 40 },
      rateLimits: [WEEK],
      promptCache: { isWarm: true, expiresAt: NOW + 60_000 + 3 * 60_000, ttl: '5m' },
      changed: ['context', 'promptCache'],
    })
    expect((await mode.findAll({ type: 'Text' })).map(t => t.text)).toContain('cache 3m')

    // Advancing 60s fires minute timer (store.get), rotates scene, and drops cache to 2:00!
    await clock.advance(60_100)
    expect(storeGets).toBe(afterAttach + 1)
    expect((await mode.findAll({ type: 'Text' })).map(t => t.text)).toContain('cache 2:00')
    const laterMascot = (await ui.findAll({ type: 'Svg' }))
      .map(s => s.props as { source: string; alt: string })
      .find(s => s.alt.startsWith('Claude is'))?.source
    expect(laterMascot).not.toBe(firstMascot)

    // Detaching last surface disarms timers cleanly.
    await $.session.detach({ surface: 'desktop', clientId: 'desktop:default', reason: 'detach' })
    const afterDetach = storeGets
    await clock.advance(2 * 60_000)
    expect(storeGets).toBe(afterDetach)
  })

  test('session.end(resume) clears stale saved count until restore or next write', { plugins: [publisher] }, async ($, on) => {
    on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
    const ui = await band($, on, 'desktop', ONE, 40, '2.1.335')
    expect((await ui.findAll({ type: 'Text' })).some(t => t.text.includes('saved'))).toBe(true)
    await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
    expect((await ui.findAll({ type: 'Text' })).some(t => t.text.includes('saved'))).toBe(false)
  })
})
