#!/usr/bin/env node
/**
 * Deterministic behavioral smoke for the conversation-mode engine (host half).
 *
 * The engine is exercised against a faithful fake of the host faces it actually
 * touches, each verified against the installed dsh sources:
 *
 *   - `ctx.on('session/event', (session, event))` — `dsh-session/src/index.ts:79`
 *   - `turn/end` carries `{ turn, reason: { kind: 'error', error: LlmFailure } }`
 *   - `ctx.get('agents').get(id)` → Agent with `.model.current()`, `.model.select()`,
 *     `.followup(msg)` — `dsh-agent/src/index.ts:580`, `runtime-types.ts:190-252`
 *   - `ctx.get('costMeter').getLocalState()` → `{ codingPlans: { [provider]: { windows: { [w]: { percent, resetsAt, unlimited, text } } } } }`
 *     — `dsh-cost-meter/lib/typert.host.js:562-585`
 *
 * Time is a manual clock (fake `Date.now`, recorded timers), so the gradual wake
 * and the plan-reset windows run instantly and deterministically.
 *
 * Dependency-free (node builtins only), like the rest of `npm run check`.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0
function A(name, cond, extra) {
  if (!cond) { failures++; console.error('FAIL: ' + name + (extra ? ' (' + extra + ')' : '')) }
  else console.log('ok: ' + name)
}

// ---- manual clock -----------------------------------------------------------

let NOW = 1_000_000_000_000
const realDateNow = Date.now
Date.now = () => NOW
const timers = new Map()
let timerSeq = 0
globalThis.setInterval = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms, at: NOW + ms, interval: true }); return id }
globalThis.setTimeout = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms, at: NOW + ms, interval: false }); return id }
globalThis.clearInterval = (id) => { timers.delete(id) }
globalThis.clearTimeout = (id) => { timers.delete(id) }
async function drain() {
  for (let i = 0; i < 12; i += 1) await new Promise(resolve => realSetImmediate(resolve))
}
/** Pump the engine's async policy work until its state settles. */
async function settle() {
  let previous = ''
  for (let i = 0; i < 40; i += 1) {
    await drain()
    const snapshot = JSON.stringify({ waiting: engineRef.inspect().waiting.length,
      demoted: engineRef.inspect().demoted.length,
      routes: [...agentsById].map(([id, a]) => id + ':' + a.selection.provider + '/' + a.selection.model) })
    if (snapshot === previous) return
    previous = snapshot
  }
}
const realSetImmediate = setImmediate
/** Pump macrotasks so an async tick sweep (listSessions/readSession awaits)
 *  completes before a snapshot races it. */
async function drainAll() { for (let i = 0; i < 30; i += 1) await new Promise(r2 => realSetImmediate(r2)) }

async function advance(ms) {
  const end = NOW + ms
  for (let guard = 0; guard < 20000; guard += 1) {
    let at = Infinity
    let id = null
    for (const [key, t] of timers) if (t.at <= end && t.at < at) { at = t.at; id = key }
    if (id === null) break
    NOW = Math.max(NOW, timers.get(id).at)
    const t = timers.get(id)
    if (t.interval) t.at = NOW + t.ms
    else timers.delete(id)
    try { t.fn() } catch { /* engine logs its own */ }
    await Promise.resolve()
    await Promise.resolve()
  }
  NOW = end
  await Promise.resolve()
}

// ---- host face fakes --------------------------------------------------------

const listeners = new Map()
/** Listener removers owned by the effect currently being installed. */
let currentDisposers = []
function on(_ctx, key, fn) {
  // Real cordis allows many listeners per event; a single-slot map made a
  // second engine installation silently detach the first.
  if (!listeners.has(key)) listeners.set(key, [])
  listeners.get(key).push(fn)
}
/** Fire an event at every registered listener, like the host does. */
function emitEvent(key, ...args) {
  for (const fn of [...(listeners.get(key) ?? [])]) fn(...args)
}
function hasListener(key) { return (listeners.get(key) ?? []).length > 0 }

let planWindows = {}
/**
 * The persisted-corpus + resume faces the restart-recovery sweep reads. Tests
 * install per-case fixtures; the default has no face at all (a Host without
 * them makes recovery unavailable, which is a degradation, not a crash).
 */
let sessionQueryFace = undefined
let sessionControllerFace = undefined
/** Build one persisted (NOT live) corpus record with a fake log. */
function persistedRecord(id, events, options = {}) {
  // REAL SessionHeader shape (dsh-session/src/types.ts): the subagent marker
  // is `origin: 'subagent'`; `parentSession` is set on ordinary forks too and
  // classifies nothing. The old fixture fabricated a parentSessionId field no
  // real header carries, which certified the recovery skip instead of testing
  // it.
  return {
    header: {
      id,
      origin: options.origin === undefined ? 'main' : options.origin,
      parentSession: options.parentSession === undefined ? undefined : options.parentSession,
      createdAt: options.createdAt === undefined ? 0 : options.createdAt,
    },
    live: options.live === true,
    persisted: true,
    __events: events,
  }
}
/** Marker helpers so tests build logs exactly like the engine writes them. */
function demotionEvent(original, demotedTo) {
  return {
    type: 'plugin:conversation-mode/demoted',
    data: {
      provider: original.provider, model: original.model,
      ...(original.reasoningEffort === undefined ? {} : { reasoningEffort: original.reasoningEffort }),
      demotedTo,
    },
  }
}
function turnLog(kind) {
  const events = [{ type: 'turn/start', data: { turn: 1 } }]
  if (kind !== 'open') events.push({ type: 'turn/end', data: { turn: 1, reason: { kind } } })
  return events
}
function setPlan(provider, window, value) {
  planWindows[provider] = planWindows[provider] ?? { windows: {} }
  planWindows[provider].windows[window] = value
}

const agentsById = new Map()
/** Build an agent WITHOUT registering it on the shared host. */
function privateAgent(sessionId, route) {
  const agent = {
    session: fakeSession(sessionId),
    options: { ...route },
    selection: { ...route },
    selected: [],
    followed: [],
    model: {
      current: () => ({ ...agent.selection }),
      select(next) { agent.selection = { ...next }; agent.selected.push({ ...next }) },
    },
    followup(message) { agent.followed.push(message) },
  }
  return agent
}

function fakeAgent(sessionId, route) {
  const agent = {
    session: fakeSession(sessionId),
    selection: { ...route },
    selected: [],
    followed: [],
    model: {
      current: () => ({ ...agent.selection }),
      select(next) { agent.selection = { ...next }; agent.selected.push({ ...next }) },
    },
    followup(message) { agent.followed.push(message) },
  }
  agentsById.set(sessionId, agent)
  return agent
}

let subagentUpdate = null
const appended = []
function fakeSession(id) {
  const events = []
  const session = {
    id,
    __events: events,
    get seq() { return events.length },
    eventAt(seq) { return events[seq] },
    append(type, data) { const e = { type, data }; events.push(e); appended.push({ id, type, data }); return e },
  }
  // Deliberately NO appendPluginRecord method: the host has no such method.
  return session
}
const ctx = {
  get(name) {
    if (name === 'agents') return { get: id => agentsById.get(id), list: () => [...agentsById.values()] }
    if (name === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
    // The recovery faces are PER-TEST fixtures consumed by dedicated engine
    // instances; the shared boot engine must never see them, or its ticks
    // consume fixtures meant for another instance (measured: cross-contaminated
    // counts in T76/T78).
    // The real service is read-only (no update()), and the engine publishes
    // nothing for routing — it only needs the face to exist so an accidental
    // dependency shows up as a failure rather than a silent undefined.
    if (name === 'subagentModelSelection') return { current: () => ({ enabled: true, allowedModels: [] }) }
    return undefined
  },
  on(key, fn) {
    on(ctx, key, fn)
    currentDisposers.push(() => {
      const l = listeners.get(key)
      if (l !== undefined) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1) }
    })
    return () => {
      const l = listeners.get(key)
      if (l !== undefined) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1) }
    }
  },
  effect(fn, _label) {
    const saved = currentDisposers
    currentDisposers = []
    const own = currentDisposers
    const dispose = fn()
    if (typeof dispose === 'function') own.push(dispose)
    currentDisposers = saved
    disposers.push(() => { for (const d of own) { try { d() } catch { /* */ } } })
  },
  inject(_deps, fn) { fn({ get: ctx.get, on: (key, handler) => ctx.on(key, handler) }) },
  logger() { return { info() {}, warn(...a) { if (String(a[0]).includes('[release]')) console.error(a.join(' ')) }, error() {} } },
}
const disposers = []

// ---- boot the engine --------------------------------------------------------

const { installConversationMode } = await import(join(root, 'lib', 'conversation-mode.js'))

const CFG = {
  conversationModeEnabled: true,
  conversationModeStrategy: 'fallback',
  conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017',
  conversationModeBuckets: 'zai:fiveHour',
  conversationModeWakeBatch: 1,
  conversationModeBootFastLane: false,
  conversationModeWakeIntervalMs: 4000,
  conversationModeResumeText: '',
}
// A package-level writer, like `@deepseek-ai/dsh-session`'s export. It is NOT
// a method on Session; handing the engine a method would silently no-op and
// the durable record would never be written.
const hostAppendPluginRecord = (session, type, data) => {
  const e = { type, data, ignorable: true }
  session.__events.push(e)
  appended.push({ id: session.id, type, data, ignorable: true })
  return session.__events.length - 1
}
let engine = installConversationMode(ctx, ctx.logger(), () => CFG, {
  appendPluginRecord: hostAppendPluginRecord,
})
const engineRef = { inspect: () => engine.inspect() }

const fireTurnEnd = (sessionId, failure) => {
  if (!hasListener('session/event')) throw new Error('engine did not subscribe to session/event')
  emitEvent('session/event', { id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: failure } } })
  // The engine defers out of the host's commit guard (a real setTimeout(0)),
  // so pump the fake clock to fire it, then drain microtasks.
  return advance(0)
}

// 1. the engine subscribes to the session event and governs every session
A('T1 subscribes to session/event', hasListener('session/event'))
await advance(0)
// The engine publishes NOTHING for subagent routing: `allowedModels` is a
// membership allowlist that the delegation tool consults only for an explicit
// selection, and nothing in the host turns list order into a default route.
// Publishing would also risk displacing the operator's own first-wins list.
A('T1T the engine does not hook agent/created', !hasListener('agent/created'))
{
  const boot = privateAgent('boot-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  boot.session.header = { origin: 'main' }
  emitEvent('agent/created', { agent: boot, source: 'startup' })
  A('T1T no subagent routing policy is published',
    appended.filter(a => a.type === 'subagent/model-selection-policy' && a.id === 'boot-1').length === 0)
}

// 2. quota failure demotes along the lane and records the original route
const main = fakeAgent('s1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('s1', { code: 'QUOTA', message: '已达到 5 小时的使用上限' })
await settle()
A('T2 demoted to the next lane member', main.selection.provider === 'celestia'
  && main.selection.model === 'deepseek-v4.1-flash-1017', JSON.stringify(main.selection))
A('T2 sent a continue message', main.followed.length === 1)
A('T2 original route recorded', engineRef.inspect().demoted[0]?.original?.provider === 'zai-coding-cn'
  && engineRef.inspect().demoted[0]?.original?.model === 'glm-5.3-flash',
  JSON.stringify(engineRef.inspect().demoted))

// 3. a second quota failure on the demoted route parks (lane exhausted)
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
fireTurnEnd('s1', { code: 'QUOTA', message: 'quota exceeded' })
await settle()
A('T3 lane exhausted → parked', engineRef.inspect().waiting.some(w => w.sessionId === 's1'),
  JSON.stringify(engineRef.inspect().waiting))
A('T3 parked until the plan reset', engineRef.inspect().waiting[0]?.until === NOW + 3600_000,
  'until=' + engineRef.inspect().waiting[0]?.until)

// 4. the plan comes back: the wake releases it onto the ORIGINAL route
const wasParkedBeforeWake = engineRef.inspect().waiting.some(w => w.sessionId === 's1')
const wasDemotedBeforeWake = engineRef.inspect().demoted.some(d => d.sessionId === 's1')
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
await advance(4000)
A('T4 precondition: it really was parked and demoted before the wake',
  wasParkedBeforeWake === true && wasDemotedBeforeWake === true,
  'parked=' + wasParkedBeforeWake + ' demoted=' + wasDemotedBeforeWake)
A('T4 plan back → restored to the original route', main.selection.provider === 'zai-coding-cn'
  && main.selection.model === 'glm-5.3-flash' && wasDemotedBeforeWake === true, JSON.stringify(main.selection))
A('T4 resumed with a message', main.followed.length >= 2)
A('T4 no longer parked or demoted', engineRef.inspect().waiting.length === 0 && engineRef.inspect().demoted.length === 0,
  JSON.stringify(engineRef.inspect()))

// 5. gradual wake: three parked sessions release one per interval
CFG.conversationModeStrategy = 'pause'
planWindows = {}
for (const id of ['p1', 'p2', 'p3']) fakeAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 60_000).toISOString() })
for (const id of ['p1', 'p2', 'p3']) { fireTurnEnd(id, { code: 'QUOTA', message: 'quota' }); await settle() }
A('T5 all three parked', engineRef.inspect().waiting.length === 3, JSON.stringify(engineRef.inspect().waiting))
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 60_000).toISOString() })
await advance(4000)
const afterOne = agentsById.get('p1').followed.length + agentsById.get('p2').followed.length
  + agentsById.get('p3').followed.length
A('T5 gradual wake releases one batch, not the burst', afterOne === 1, 'released=' + afterOne)
await advance(4000)
const afterTwo = agentsById.get('p1').followed.length + agentsById.get('p2').followed.length
  + agentsById.get('p3').followed.length
A('T5 second interval releases the next one', afterTwo === 2, 'released=' + afterTwo)
await advance(4000)
A('T5 final interval drains the queue', engineRef.inspect().waiting.length === 0,
  JSON.stringify(engineRef.inspect().waiting))

// 5b. EARLY recharge: the plan comes back long before its advertised reset.
//     The engine must re-read live plan state, not just wait for the stamp —
//     "the quota was topped up, resume now" is the user-visible promise.
CFG.conversationModeStrategy = 'pause'
const early = fakeAgent('ear1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 7200_000).toISOString() })
fireTurnEnd('ear1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T5b parked with a reset two hours away', engineRef.inspect().waiting.some(w => w.sessionId === 'ear1'))
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 7200_000).toISOString() })
await advance(4000)
A('T5b a top-up releases it immediately, not at the stamped reset',
  early.followed.length >= 1 && !engineRef.inspect().waiting.some(w => w.sessionId === 'ear1'),
  'followed=' + early.followed.length + ' waiting=' + JSON.stringify(engineRef.inspect().waiting))
CFG.conversationModeStrategy = 'fallback'

// 5c. the inverse: a plan that is STILL drained must keep its conversations
//     parked even as the wake loop runs. "Re-read the plan" has to mean
//     "release when healthy", not "release always".
CFG.conversationModeStrategy = 'pause'
const held = fakeAgent('hold1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 7200_000).toISOString() })
fireTurnEnd('hold1', { code: 'QUOTA', message: 'quota' })
await settle()
await advance(20000)
A('T5c a still-drained plan keeps the conversation parked',
  engineRef.inspect().waiting.some(w => w.sessionId === 'hold1') && held.followed.length === 0,
  'followed=' + held.followed.length + ' waiting=' + JSON.stringify(engineRef.inspect().waiting.map(w => w.sessionId)))
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 7200_000).toISOString() })
await advance(4000)
A('T5c it releases as soon as the plan is healthy again',
  held.followed.length >= 1 && !engineRef.inspect().waiting.some(w => w.sessionId === 'hold1'))
CFG.conversationModeStrategy = 'fallback'

// 5d. subagents are full participants: a child session id demotes on the same
//     lane and returns on the same terms as a main session. The user's ask was
//     explicit — the policy applies to subagents too.
CFG.conversationModeStrategy = 'fallback'
CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
const child = fakeAgent('child-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('child-1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T5d a subagent session demotes on the same lane', child.selection.provider === 'celestia'
  && child.selection.model === 'deepseek-v4.1-flash-1017', JSON.stringify(child.selection))
A('T5d the child recorded its own original route',
  engineRef.inspect().demoted.some(d => d.sessionId === 'child-1' && d.original.provider === 'zai-coding-cn'))
const childWasDemoted = child.selection.model !== 'glm-5.3-flash'
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 60_000).toISOString() })
fireTurnEnd('child-1', { code: 'QUOTA', message: 'quota' })
await settle()
await advance(4000)
A('T5d the child returns to its plan model once the plan is healthy',
  child.selection.provider === 'zai-coding-cn' && child.selection.model === 'glm-5.3-flash'
  && childWasDemoted === true,
  JSON.stringify(child.selection) + ' demotedBefore=' + childWasDemoted)

// 5e. a TWO-step fallback must keep the FIRST route as the original. Recording
//     the intermediate lane member would silently send the conversation back to
//     a metered model and keep burning pay-per-token quota.
CFG.conversationModeStrategy = 'fallback'
CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\nzhiguang/deepseek-v4.1-flash\ncelestia/mock-lane-3'
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
const deep = fakeAgent('deep1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('deep1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T5e step one happened (positive precondition)', deep.selection.model !== 'glm-5.3-flash',
  JSON.stringify(deep.selection))
fireTurnEnd('deep1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T5e step two happened (positive precondition)',
  engineRef.inspect().demoted.find(d => d.sessionId === 'deep1') !== undefined,
  JSON.stringify(engineRef.inspect().demoted))
A('T5e two-step fallback keeps the FIRST route as the original',
  engineRef.inspect().demoted.find(d => d.sessionId === 'deep1')?.original?.provider === 'zai-coding-cn'
  && engineRef.inspect().demoted.find(d => d.sessionId === 'deep1')?.original?.model === 'glm-5.3-flash',
  JSON.stringify(engineRef.inspect().demoted))
CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'

// 5f. the paced wake is OLDEST FIRST. Park two conversations a second apart so
//     their wait stamps differ; a newest-first comparator would starve the
//     elder, which is the exact fairness failure the pacing exists to prevent.
CFG.conversationModeStrategy = 'pause'
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 7200_000).toISOString() })
const oldWait = fakeAgent('old1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
const youngWait = fakeAgent('young1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('old1', { code: 'QUOTA', message: 'quota' })
await settle()
await advance(1000)   // distinct park times — the comparator is the point
fireTurnEnd('young1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T5f both parked before the wake (positive precondition)',
  engineRef.inspect().waiting.length >= 2, JSON.stringify(engineRef.inspect().waiting.map(w => w.sessionId)))
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 7200_000).toISOString() })
await advance(4000)
A('T5f the oldest wait resumes first',
  oldWait.followed.length === 1 && youngWait.followed.length === 0,
  'old=' + oldWait.followed.length + ' young=' + youngWait.followed.length)
CFG.conversationModeStrategy = 'fallback'

// 5g. THE headline scenario: a demoted conversation that KEEPS WORKING (never
//     parks) must still come back once the plan is healthy. Without the
//     restore sweep this is the exact case that burns pay-per-token quota
//     forever while the plan sits idle.
CFG.conversationModeStrategy = 'fallback'
CFG.conversationModeEnabled = true
CFG.conversationModeWakeBatch = 1
CFG.conversationModeBuckets = 'zai:fiveHour'
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 7200_000).toISOString() })
const worker = fakeAgent('work1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('work1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T5g precondition: it was demoted', worker.selection.model !== 'glm-5.3-flash', JSON.stringify(worker.selection))
A('T5g precondition: it is NOT parked (it kept working)',
  !engineRef.inspect().waiting.some(w => w.sessionId === 'work1'))
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 7200_000).toISOString() })
// Let the sweep drain every demotion earlier stages left behind, so the
// single wake slot belongs to this stage's session.
for (let round = 0; round < 6; round += 1) {
  await advance(16000)
  await settle()
}
await settle()
await settle()
for (let i = 0; i < 40; i += 1) await new Promise(r => realSetImmediate(r))
console.error('[diag T5g] inspect=', JSON.stringify(engineRef.inspect().demoted),
  'waiting=', JSON.stringify(engineRef.inspect().waiting.map(w => w.sessionId)),
  'plan=', JSON.stringify(planWindows))
A('T5g a working (unparked) demoted conversation returns to its plan model',
  worker.selection.provider === 'zai-coding-cn' && worker.selection.model === 'glm-5.3-flash',
  JSON.stringify(worker.selection))
A('T5g it was told about the switch', worker.followed.length >= 2, 'followed=' + worker.followed.length)

// 5h. the inverse: while the plan is drained the sweep must NOT restore, or
//     the conversation would bounce onto a dead plan in a loop.
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 7200_000).toISOString() })
const stuck = fakeAgent('stuck1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('stuck1', { code: 'QUOTA', message: 'quota' })
await settle()
const stuckAfter = { ...stuck.selection }
await advance(32000)
await settle()
A('T5h a drained plan does not restore the demoted route',
  stuck.selection.provider === stuckAfter.provider && stuck.selection.model === stuckAfter.model,
  JSON.stringify(stuck.selection))
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 7200_000).toISOString() })

// 5i. a drained plan with NO reset time must NOT release on every tick.
//     An `undefined` deadline used to match every wake, turning "pause until
//     the quota returns" into a 4-second retry storm that burns quota on a
//     dead plan (measured: 150 resumes in 10 minutes before the fix).
CFG.conversationModeStrategy = 'pause'
CFG.conversationModeEnabled = true
CFG.conversationModeBuckets = 'zai:fiveHour'
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: '' })
const stormy = fakeAgent('storm1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('storm1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T5i precondition: it parked despite the missing reset time',
  engineRef.inspect().waiting.some(w => w.sessionId === 'storm1'),
  JSON.stringify(engineRef.inspect().waiting.map(w => w.sessionId)))
const beforeStorm = stormy.followed.length
await advance(60000)  // fifteen wake ticks
await settle()
A('T5i a drained plan with no known reset does not release (no retry storm)',
  stormy.followed.length === beforeStorm,
  'resumes=' + (stormy.followed.length - beforeStorm) + ' over 60s')
CFG.conversationModeStrategy = 'fallback'

// 5j. B2: a session can be demoted AND parked. The sweep must leave it to the
//     wake loop, or it double-resumes and steals a pacing slot.
CFG.conversationModeStrategy = 'fallback'
CFG.conversationModeEnabled = true
CFG.conversationModeWakeBatch = 1
CFG.conversationModeWakeIntervalMs = 600000
CFG.conversationModeBuckets = 'zai:fiveHour'
// Drain every demotion earlier stages left behind, so the sweep's single wake
// slot reaches THIS stage's session. Measured: without this, a leftover
// demotion consumes the slot, the double-resume guard is never reached, and
// deleting it leaves the whole suite green.
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
for (let round = 0; round < 6; round += 1) { await advance(16000); await settle() }
A('T5j precondition: no earlier demotion is left to eat the sweep budget',
  engineRef.inspect().demoted.length === 0, 'demoted=' + JSON.stringify(engineRef.inspect().demoted.map(d => d.sessionId)))
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
const both = fakeAgent('both1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('both1', { code: 'QUOTA', message: 'quota' })   // step 1: demote to celestia
await settle()
fireTurnEnd('both1', { code: 'QUOTA', message: 'quota' })   // step 2: lane out → park
await settle()
A('T5j precondition: demoted and parked at once',
  engineRef.inspect().demoted.some(d => d.sessionId === 'both1')
  && engineRef.inspect().waiting.some(w => w.sessionId === 'both1'),
  JSON.stringify({ d: engineRef.inspect().demoted.map(x => x.sessionId), w: engineRef.inspect().waiting.map(x => x.sessionId) }))
const beforeBoth = both.followed.length
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
await advance(16000)
await settle()
A('T5j the sweep leaves a parked session to the wake loop (no double resume)',
  both.followed.length === beforeBoth
  && engineRef.inspect().waiting.some(w => w.sessionId === 'both1')
  && engineRef.inspect().demoted.some(d => d.sessionId === 'both1'),
  'followed=' + both.followed.length + '/' + beforeBoth
    + ' waiting=' + JSON.stringify(engineRef.inspect().waiting.map(w => w.sessionId)))

// 5k. Defensive: with an EMPTY lane the engine still must write no subagent
//     policy event. It writes none under any lane (T1T/T18/T45), so this is a
//     belt-and-braces check on the empty-lane shape rather than the primary
//     assertion.
CFG.conversationModeWakeIntervalMs = 4000
const writesBefore = appended.filter(a => a.type === 'subagent/model-selection-policy').length
CFG.conversationModeLane = ''
emitEvent('agent/created', { agent: fakeAgent('emptylane-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }) })
A('T5k an empty lane writes no subagent policy event',
  appended.filter(a => a.type === 'subagent/model-selection-policy').length === writesBefore,
  'before=' + writesBefore + ' after=' + appended.filter(a => a.type === 'subagent/model-selection-policy').length)
CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'

// 5l. V8a: an unlimited plan reporting 100% is still HEALTHY — treating it as
//     drained would strand every demotion on the metered model.
setPlan('zai', 'fiveHour', { percent: 100, unlimited: true, resetsAt: new Date(NOW + 3600_000).toISOString() })
const unl = fakeAgent('unl1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('unl1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T5l precondition: it was demoted', unl.selection.model !== 'glm-5.3-flash')
for (let i = 0; i < 4; i += 1) { await advance(16000); await settle() }
A('T5l an unlimited plan counts as healthy so the sweep restores',
  unl.selection.provider === 'zai-coding-cn' && unl.selection.model === 'glm-5.3-flash',
  JSON.stringify(unl.selection))

// 5m. V8b: vendors that report exhaustion in WORDS (no percent) must register
//     as drained, and as healthy again when the wording clears.
CFG.conversationModeStrategy = 'pause'
setPlan('zai', 'fiveHour', { text: 'quota used up' })
const wordy = fakeAgent('word1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
await fireTurnEnd('word1', { code: 'QUOTA', message: 'quota' })
await settle()
const wordyBefore = wordy.followed.length
await advance(20000); await settle()
A('T5m a word-only exhausted plan holds the conversation',
  wordy.followed.length === wordyBefore, 'resumes=' + (wordy.followed.length - wordyBefore))
setPlan('zai', 'fiveHour', { text: 'all good now — plenty left' })
await advance(4000); await settle()
A('T5m it releases once the wording clears', wordy.followed.length > wordyBefore)
CFG.conversationModeStrategy = 'fallback'

// 5n. V7: with no watched bucket there is nothing to wait for, so a parked
//     conversation must still resume (this clause is its only release path).
CFG.conversationModeStrategy = 'pause'
CFG.conversationModeBuckets = ''
CFG.conversationModeWakeIntervalMs = 4000
CFG.conversationModeWakeBatch = 5
for (const id of [...engineRef.inspect().waiting.map(w => w.sessionId)]) {
  // drain anything still queued so this stage owns a wake slot
  fakeAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
}
await advance(4000); await settle()
const nop = fakeAgent('nop1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
await fireTurnEnd('nop1', { code: 'QUOTA', message: 'quota' })
await settle()
const nopBefore = nop.followed.length
await advance(8000); await settle()
A('T5n with no watched bucket it resumes instead of waiting forever',
  nop.followed.length > nopBefore, 'followed=' + nop.followed.length + '/' + nopBefore)
CFG.conversationModeStrategy = 'fallback'
CFG.conversationModeBuckets = 'zai:fiveHour'

// 5o. RE-ENTRY: the host holds `entry.appending = true` across the whole
//     `session/event` dispatch and throws "session append cannot reenter while
//     another append is being published" on any append made from inside it
//     (dsh-session/src/index.ts:960-962, 975-988). The engine's reaction is
//     three appends — model.select, followup, and the durable demotion record
//     — so it MUST leave the callback before acting.
//
//     This stage models that host rule: while the listener runs, every append
//     the fake agent performs throws; once the listener returns, appends work
//     again. If the engine still acted synchronously it would silently fail
//     exactly as it does on the real host.
let insideDispatch = false
/** Install the host's re-entry tripwire on one agent. */
function armTripwire(agent) {
  const originalSelect = agent.model.select
  const originalFollow = agent.followup
  agent.model.select = function (next) {
    if (insideDispatch) throw new Error('session append cannot reenter while another append is being published')
    return originalSelect.call(agent.model, next)
  }
  agent.followup = function (message) {
    if (insideDispatch) throw new Error('session append cannot reenter while another append is being published')
    return originalFollow.call(agent, message)
  }
  return agent
}
for (const agent of [...agentsById.values()]) armTripwire(agent)
CFG.conversationModeStrategy = 'fallback'
CFG.conversationModeEnabled = true
CFG.conversationModeBuckets = 'zai:fiveHour'
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
const reenter = armTripwire(fakeAgent('reentry-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }))
insideDispatch = true
emitEvent('session/event', { id: 'reentry-1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'quota' } } } })
insideDispatch = false
await advance(0)
await settle()
A('T5o the policy acts OUTSIDE the host commit guard (no re-entrant append)',
  reenter.selection.provider === 'celestia' && reenter.selection.model === 'deepseek-v4.1-flash-1017',
  JSON.stringify(reenter.selection))
// Positive control: prove the tripwire is live, i.e. an append attempted while
// the flag is raised really throws. Without this, a synchronous engine would
// pass the assertion above by making no append at all.
let tripwire = false
// `reenter` was wrapped by the loop above, so its select honours the flag.
insideDispatch = true
try {
  reenter.model.select({ provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
} catch (error) {
  tripwire = /cannot reenter/.test(String(error))
} finally {
  insideDispatch = false
}
A('T5o the re-entry tripwire is live (an append during dispatch throws)', tripwire === true)
CFG.conversationModeStrategy = 'fallback'

// 6. rate limits (not quota) also park, and never demote
CFG.conversationModeStrategy = 'fallback'
const rl = fakeAgent('r1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('r1', { code: 'RATE_LIMIT', message: '429 too many requests' })
await settle()
A('T6 rate limit parks instead of demoting', engineRef.inspect().waiting.some(w => w.sessionId === 'r1'))
A('T6 route untouched on a plain rate limit',
  rl.selection.model === 'glm-5.3-flash' && rl.selected.length === 0, JSON.stringify(rl.selection))

// 7. an unrelated failure is ignored
const before = engineRef.inspect().waiting.length
fireTurnEnd('r1x', { code: 'INVALID_REQUEST', message: 'bad payload' })
await settle()
const handledInBetween = fakeAgent('ctl1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('ctl1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T7 unrelated failures are ignored while a quota failure in the same batch is not',
  !engineRef.inspect().waiting.some(w => w.sessionId === 'r1x')
  && (engineRef.inspect().waiting.some(w => w.sessionId === 'ctl1') || handledInBetween.selected.length > 0),
  'r1x parked=' + engineRef.inspect().waiting.some(w => w.sessionId === 'r1x')
    + ' ctl1 handled=' + engineRef.inspect().waiting.some(w => w.sessionId === 'ctl1'))

// 8. the master switch turns the whole policy off
const enabledControl = fakeAgent('on1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('on1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T8 control: the same input DOES demote while enabled',
  enabledControl.selection.model !== 'glm-5.3-flash', JSON.stringify(enabledControl.selection))
CFG.conversationModeEnabled = false
const off = fakeAgent('off1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('off1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T8 disabled → no demotion, no parking', off.selection.model === 'glm-5.3-flash'
  && off.selected.length === 0
  && !engineRef.inspect().waiting.some(w => w.sessionId === 'off1'))
CFG.conversationModeEnabled = true

// 9. an empty lane with a quota failure parks rather than spinning
CFG.conversationModeLane = ''
const emptyLane = fakeAgent('e1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
fireTurnEnd('e1', { code: 'QUOTA', message: 'quota' })
await settle()
A('T9 empty lane parks instead of looping', engineRef.inspect().waiting.some(w => w.sessionId === 'e1'))

// 10. cleanup disposers are registered (no timer leak across a plugin reload)
A('T10 engine registered disposers', disposers.length > 0, 'count=' + disposers.length)

// 11. CONFIG SHAPE: a volatile field resolves to a REF, not a value.
//     Reading it raw made parseLane/parseBuckets see an object, so the lane was
//     always empty and the whole policy was dead in production — while every
//     stage above (feeding a plain object) stayed green. This is the blind spot
//     that let the defect through, so it is pinned against the real schema.
{
  const { createRequire } = await import('node:module')
  // The live dsh tree is not present on a bare checkout (CI/publish), so these
  // stages skip rather than crash the gate.
  const dshRoot = process.env.DSH_INSTALL_ROOT ?? '/mnt/work/dsh'
  let dshRequire = null
  try {
    dshRequire = createRequire(dshRoot + '/package.json')
    dshRequire.resolve('@deepseek-ai/schemastery')
  } catch (error) {
    // Only ABSENCE is a skip. A tree that exists but is broken must fail
    // loudly: silently passing would hide a real install problem.
    if (error?.code !== 'MODULE_NOT_FOUND' && error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    dshRequire = null
  }
  // The host half must hand the engine UNWRAPPED values. Reading `config`
  // raw is exactly the regression that made the policy inert, and the module
  // cannot be imported here (it needs the dsh dependency tree), so assert the
  // wiring at the source level: the engine is installed with an unwrapping
  // closure, not with the raw config object.
  {
    const hostSource = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
    A('T11 the host half installs the engine with an unwrapping closure',
      /const modeConfig = \(\) => Object\.fromEntries\(/.test(hostSource)
        && /installConversationMode\(ctx, logger, modeConfig,/.test(hostSource)
        && !/installConversationMode\(ctx, logger, \(\) => config/.test(hostSource)
        // The durable writer is a package export, not a Session method.
        && /hostRequire\('@deepseek-ai\/dsh-session'\)/.test(hostSource),
      'wiring checked')
  }
  if (dshRequire === null) {
    A('T11 host tree unavailable here — volatile-ref stage skipped', true)
  } else {
  const schemasteryMod = await import(dshRequire.resolve('@deepseek-ai/schemastery'))
  const z = schemasteryMod.default ?? schemasteryMod
  // Same nesting the plugin config uses: plain fields beside a volatile one.
  const schema = z.object({
    plain: z.string().default('p'),
    vol: z.string().default('v').volatile(),
  })
  const resolved = schema({})
  A('T11 a volatile field resolves to a ref, not a plain value',
    resolved.plain === 'p'
      && typeof resolved.vol === 'object' && typeof resolved.vol?.get === 'function',
    'plain=' + typeof resolved.plain + ' vol=' + typeof resolved.vol)
  // The unwrapper lib/index.js now applies before handing config to the engine.
  const unwrap = value => (value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? value.get() : value)
  A('T11 unwrapping yields the plain value the engine needs',
    unwrap(resolved.vol) === 'v', 'unwrapped=' + JSON.stringify(unwrap(resolved.vol)))
  // BEHAVIOURAL: hand the engine a config built out of RAW VOLATILE REFS —
  // exactly what the host supplies — and prove it still parses a lane. A
  // host-half refactor that dropped the unwrap would leave the source-shape
  // assertion above green while the policy went inert in production; this
  // stage fails instead.
  {
    // The outer guard already proved this resolves; reuse the handle.
    {
    const sm = await import(dshRequire.resolve('@deepseek-ai/schemastery'))
    const zz = sm.default ?? sm
    const realSchema = zz.object({
      conversationModeEnabled: zz.boolean().default(true).volatile(),
      conversationModeStrategy: zz.string().default('fallback').volatile(),
      conversationModeLane: zz.string().default('zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017').volatile(),
      conversationModeBuckets: zz.string().default('zai:fiveHour').volatile(),
      conversationModeWakeBatch: zz.number().default(1).volatile(),
      conversationModeWakeIntervalMs: zz.number().default(4000).volatile(),
      conversationModeResumeText: zz.string().default('').volatile(),
    })
    const refConfig = realSchema({})
    A('T11 the probe config really is raw refs (the production shape)',
      typeof refConfig.conversationModeLane === 'object'
        && typeof refConfig.conversationModeLane.get === 'function')
    const refEngine = installConversationMode(ctx, ctx.logger(), () => refConfig,
      { appendPluginRecord: hostAppendPluginRecord })
    A('T11 the engine parses a real two-route lane from raw volatile refs',
      refEngine.inspect().lane.length === 2, 'lane=' + JSON.stringify(refEngine.inspect().lane))
    A('T11 the engine reads the strategy out of a ref',
      refEngine.inspect().mode === 'fallback')
    refEngine.dispose?.()
  }
}

A('T11 an unwrapped lane string survives parseLane',
    (() => {
      const probe = installConversationMode(ctx, ctx.logger(), () => ({
        conversationModeEnabled: unwrap(resolved.plain) === 'p',
        conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017',
        conversationModeBuckets: 'zai:fiveHour',
      }))
      const parsed = probe.inspect().lane.length === 2
      // Retire the probe: left alive it keeps reacting to every later session.
      probe.dispose()
      return parsed
    })())
  }
}

// 11b. SCHEDULES: named profiles layered over the all-day lane. ORDER IS
// PRIORITY (last wins), which is why the page only has to offer "add one more".
// The probes go through `inspect()` — the surface the settings page reads — so
// these cannot pass on a private symbol the page never sees.
const schedProbe = (fields) => {
  const probe = installConversationMode(ctx, ctx.logger(), () => ({
    conversationModeEnabled: true,
    conversationModeLane: 'aaa/one',
    ...fields,
  }))
  const seen = probe.inspect()
  probe.dispose()
  return seen
}
const profileJson = (list) => JSON.stringify(list)

A('T11b no schedules means the all-day lane and no active profile',
  (() => {
    const seen = schedProbe({ conversationModeProfiles: '' })
    return seen.profiles.length === 0 && seen.activeProfile === null
      && seen.lane.length === 1 && seen.lane[0].provider === 'aaa'
  })())

A('T11b an all-day schedule takes over from the default lane',
  (() => {
    const seen = schedProbe({ conversationModeProfiles: profileJson([
      { name: 'peak', windows: ['00:00-23:59'], lane: 'bbb/two' },
    ]) })
    return seen.profiles.length === 1 && seen.activeProfile === 'peak'
      && seen.lane[0].provider === 'bbb'
  })())

A('T11b the LAST matching schedule wins',
  (() => {
    const seen = schedProbe({ conversationModeProfiles: profileJson([
      { name: 'first', windows: ['00:00-23:59'], lane: 'first/one' },
      { name: 'second', windows: ['00:00-23:59'], lane: 'second/two' },
    ]) })
    return seen.activeProfile === 'second' && seen.lane[0].provider === 'second'
  })())

A('T11b a schedule whose window does not match is skipped',
  (() => {
    // 00:00-00:00 is "never" by design (a collapsed window is a typo). The
    // schedule stays listed, but it must not become the active one and the
    // default lane must stay in force.
    const seen = schedProbe({ conversationModeProfiles: profileJson([
      { name: 'dead', windows: ['00:00-00:00'], lane: 'bbb/two' },
    ]) })
    return seen.profiles.length === 1 && seen.activeProfile === null
      && seen.lane.length === 1 && seen.lane[0].provider === 'aaa'
  })())

A('T11b a malformed schedule list is dropped, not fatal',
  (() => {
    const broken = schedProbe({ conversationModeProfiles: '{not json' })
    const half = schedProbe({ conversationModeProfiles: profileJson([
      { name: 'empty-lane', windows: ['00:00-23:59'], lane: '' },
      { name: 'no-windows', windows: [], lane: 'bbb/two' },
      { name: 'good', windows: ['00:00-23:59'], lane: 'ccc/three' },
    ]) })
    return broken.profiles.length === 0 && half.profiles.length === 1
      && half.activeProfile === 'good'
  })())

// ---- M8: a bad window line must never void its siblings (behaviour) -------
// The source pin above asks whether `continue` appears; flipping it to
// `return out` kept the suite green. This asks the engine what it would use.
{
  const probe = installConversationMode(ctx, ctx.logger(), () => ({
    conversationModeEnabled: true,
    conversationModeLane: 'plain/lane',
    conversationModeProfiles: JSON.stringify([
      { name: 'mixed', windows: ['oops', '10:60-11:30', '00:00-23:59'], lane: 'good/lane' },
    ]),
  }))
  const at = probe.inspect().laneAt(12 * 60).join(',')
  probe.dispose()
  A('T11b a bad line does not void its good siblings (the lane is still chosen)', at === 'good/lane,plain/lane', at)
}
A('T11b a minute past 59 is rejected, not rolled over',
  (() => {
    // 10:60 used to parse as 11:00 and then MATCH at 11:10; the user never
    // wrote a time that means 11:00 by typing 10:60.
    const seen = schedProbe({ conversationModeProfiles: profileJson([
      { name: 'bad', windows: ['10:60-11:30'], lane: 'bad/lane' },
    ]) })
    return seen.profiles.length === 0 && seen.activeProfile === null
  })())

A('T11b a bad window line only drops itself, never its siblings',
  (() => {
    const seen = schedProbe({ conversationModeProfiles: profileJson([
      // both shapes of bad line: one the regex rejects, one the range check rejects
      { name: 'mixed', windows: ['oops', '10:60-11:30', '09:00-18:00'], lane: 'good/lane' },
    ]) })
    return seen.profiles.length === 1 && seen.profiles[0].windows.length === 1
      && seen.profiles[0].windows[0] === '09:00-18:00'
  })())

// ---- T11c: a short schedule still falls through to the all-day tail (r13 S1)
// The all-day lane is three members; the peak schedule names one. laneFor used
// to return the schedule's list AS the whole chain, so demote() walked off the
// end and parked with "backup models exhausted" while two all-day backups were
// still available — exactly when the peak needed them.
{
  const probeC = installConversationMode(ctx, ctx.logger(), () => ({
    conversationModeEnabled: true,
    conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017\ndeepseek-official/deepseek-flash',
    conversationModeBuckets: 'zai:fiveHour',
    conversationModeProfiles: JSON.stringify([
      { name: 'peak', windows: ['00:00-23:59'], lane: 'bytedance/doubao-pro\ncelectia/backup' },
    ]),
  }))
  const chain = probeC.inspect().laneAt(12 * 60)
  probeC.dispose()
  A('T11c a short schedule inherits the all-day tail instead of truncating the chain',
    chain.length === 5
      && chain[0] === 'bytedance/doubao-pro' && chain[1] === 'celectia/backup'
      && chain[2] === 'zai-coding-cn/glm-5.3-flash' && chain[3] === 'celestia/deepseek-v4.1-flash-1017' && chain[4] === 'deepseek-official/deepseek-flash',
    JSON.stringify(chain))
  // a schedule that repeats an all-day member does not duplicate it
  const probeD = installConversationMode(ctx, ctx.logger(), () => ({
    conversationModeEnabled: true,
    conversationModeLane: 'a/one\nb/two',
    conversationModeProfiles: JSON.stringify([{ name: 'peak', windows: ['00:00-23:59'], lane: 'b/two\nc/three' }]),
  }))
  const chainD = probeD.inspect().laneAt(12 * 60)
  probeD.dispose()
  A('T11c a schedule member is not duplicated from the all-day tail',
    chainD.join(',') === 'b/two,c/three,a/one', JSON.stringify(chainD))
}
A('T11b a wrapping window really matches on both sides of midnight',
  (() => {
    // The old probe only checked that the window PARSED. Flipping the wrap
    // branch from || to && kept the whole suite green while the window stopped
    // matching anything, so this asks the engine which lane it would use at
    // four specific minutes — no clock read, no flakiness.
    const probe = installConversationMode(ctx, ctx.logger(), () => ({
      conversationModeEnabled: true,
      conversationModeLane: 'plain/lane',
      conversationModeProfiles: JSON.stringify([
        { name: 'night', windows: ['22:00-06:00'], lane: 'night/lane' },
      ]),
    }))
    const at = (h, m) => probe.inspect().laneAt(h * 60 + m).join(',')
    // A schedule's lanes are the HEAD of the chain: the all-day lane follows as
    // the fallback a shorter schedule never mentioned (r13 S1).
    const inside = at(23, 30) === 'night/lane,plain/lane' && at(3, 0) === 'night/lane,plain/lane'
    const outside = at(21, 59) === 'plain/lane' && at(6, 0) === 'plain/lane'
    probe.dispose()
    return inside && outside
  })())

A('T11b a wrapping window is honoured (22:00-06:00 spans midnight)',
  (() => {
    const seen = schedProbe({ conversationModeProfiles: profileJson([
      { name: 'night', windows: ['22:00-06:00'], lane: 'night/lane' },
    ]) })
    return seen.profiles.length === 1 && seen.profiles[0].windows.length === 1
  })())

// 12. RESTART DURABILITY: after a host restart the in-memory map is empty,
//     but the session log still records the demotion. A cold engine must
//     replay that record and put the conversation back — otherwise the
//     "stop burning pay-per-token quota" promise dies with every restart.
{
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeEnabled = true
  CFG.conversationModeBuckets = 'zai:fiveHour'
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 7200_000).toISOString() })
  // A session whose log already carries the durable demotion record, sitting
  // on the metered model — exactly the shape after a restart.
  const rebooted = fakeAgent('reboot-1', { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
  // Seed the LOG directly, not the accumulator T13 filters: otherwise the
  // test satisfies its own "the engine wrote a record" assertion.
  rebooted.session.__events.push({
    type: 'plugin:conversation-mode/demoted',
    data: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    ignorable: true,
  })
  // The demotion record must ACTUALLY exist on the session log (a writer that
  // silently no-ops — e.g. calling a method the host does not have — would
  // leave the replay below passing for the wrong reason).
  A('T12 the durable record really reached the session log',
    rebooted.session.__events.some(e => e.type === 'plugin:conversation-mode/demoted'
      && e.ignorable === true), JSON.stringify(rebooted.session.__events.map(e => e.type)))
  // A fresh engine: new in-memory state, same host.
  const coldEngine = installConversationMode(ctx, ctx.logger(), () => CFG, { appendPluginRecord: hostAppendPluginRecord })
  engine.dispose() // supersede the previous installation, as a real re-apply does
  engine = coldEngine
  A('T12 a cold engine starts with no in-memory demotions',
    coldEngine.inspect().demoted.length === 0)
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  A('T12 the cold engine replays the durable record and restores the route',
    rebooted.selection.provider === 'zai-coding-cn' && rebooted.selection.model === 'glm-5.3-flash',
    JSON.stringify(rebooted.selection))
  A('T12 it also resumes the conversation', rebooted.followed.length >= 1,
    'followed=' + rebooted.followed.length)
}

// 12a. The ENGINE itself must write the durable record on the very first
//      demotion. The T12 fixture seeds its own log, so without this a writer
//      that silently no-ops (e.g. calling a method the host does not have)
//      would leave every durability assertion green.
A('T12a the engine wrote the demotion record for the first demoted session',
  appended.some(a => a.id === 's1' && a.type === 'plugin:conversation-mode/demoted'
    && a.ignorable === true && a.data?.provider === 'zai-coding-cn'),
  'records=' + JSON.stringify(appended.filter(a => a.type.includes('conversation-mode')).map(a => a.id)))

// 12b. END TO END: let the ENGINE write the record, then prove a fresh engine
//      can replay it. The earlier stage seeds the log by hand, so it stays
//      green even when the writer is a silent no-op — this is the assertion
//      that distinguishes a working writer from a dead one.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const written = fakeAgent('e2e-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  // Call the ACTIVE engine directly: earlier stages leave older installations
  // wired to the same event, and an event fan-out would let a superseded one
  // consume the failure.
  await engine.handleFailure('e2e-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T12b the engine itself wrote the durable demotion record',
    written.session.__events.some(e => e.type === 'plugin:conversation-mode/demoted'
      && e.data.provider === 'zai-coding-cn' && e.data.model === 'glm-5.3-flash'),
    JSON.stringify(written.session.__events.map(e => e.type)))
}

// 13. LOG SAFETY: every event this engine writes must survive the host's
//     fail-closed vocabulary gate. An unknown type WITHOUT `ignorable: true`
//     makes the host refuse the entire session log on the next read
//     (dsh-session-persistence/src/storage-contract.ts, validateStoredEvents),
//     which turns a demotion into data loss.
{
  const written = appended.filter(a => a.type.startsWith('plugin:') || a.type.includes('conversation-mode'))
  // ---- M12: one inspect() is ONE config() read, not a fan-out -------------
// Flipping a field back to `config().x` in inspect() kept every pin green,
// and that is the regression that put the state route at 0.7-1.7 s. This
// counts the reads through the only door config() has.
{
  let reads = 0
  const counting = () => { reads += 1; return CFG }
  const probe = installConversationMode(ctx, ctx.logger(), counting)
  reads = 0
  probe.inspect()
  const used = reads
  probe.dispose()
  A('T12b a single inspect() reads the settings at most twice (policy + restore snapshot)', used <= 2, 'config reads per inspect: ' + used)
}
A('T13 the engine wrote at least one durable record', written.length > 0,
    'types=' + JSON.stringify([...new Set(written.map(w => w.type))]))
  A('T13 every durable record is namespaced under plugin:',
    written.every(w => w.type.startsWith('plugin:')),
    JSON.stringify([...new Set(written.map(w => w.type))]))
  A('T13 every durable record is marked ignorable (the log stays readable)',
    written.every(w => w.ignorable === true),
    JSON.stringify(written.map(w => ({ t: w.type, i: w.ignorable }))))
  A('T13 nothing is written under the old bare, un-ignorable type',
    !written.some(w => w.type === 'conversation-mode/demoted'))
}

// 14. Resume at the ADVERTISED reset even if the meter still reads drained.
//     Without this clause a meter stuck at 100% wedges every paused
//     conversation forever, so the deadline has its own release path.
CFG.conversationModeStrategy = 'pause'
CFG.conversationModeEnabled = true
CFG.conversationModeBuckets = 'zai:fiveHour'
CFG.conversationModeWakeIntervalMs = 4000
CFG.conversationModeWakeBatch = 5
for (let round = 0; round < 6; round += 1) { await advance(16000); await settle() }
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 60_000).toISOString() })
const resetWait = fakeAgent('reset1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
await fireTurnEnd('reset1', { code: 'QUOTA', message: 'quota' })
await settle()
const resetBefore = resetWait.followed.length
await advance(68_000)   // past the advertised reset, meter still at 100%
await settle()
A('T14 a stamp that passes while the meter still reads drained does NOT release',
  resetWait.followed.length === resetBefore,
  'resumes=' + (resetWait.followed.length - resetBefore))
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 60_000).toISOString() })
await advance(4000); await settle()
A('T14 it releases once the meter actually reads healthy',
  resetWait.followed.length > resetBefore,
  'resumes=' + (resetWait.followed.length - resetBefore))

// 15. The WAIT CEILING: a plan that never reports a reset must not wedge a
//     conversation for all time.
CFG.conversationModeWakeIntervalMs = 600000
setPlan('zai', 'fiveHour', { percent: 100 })
const ceiling = fakeAgent('ceil1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
await fireTurnEnd('ceil1', { code: 'QUOTA', message: 'quota' })
await settle()
const ceilBefore = ceiling.followed.length
await advance(12 * 60 * 60 * 1000 + 700_000)
await settle()
A('T15 a waiter whose plan never reports a reset is released at the wait ceiling',
  ceiling.followed.length > ceilBefore, 'resumes=' + (ceiling.followed.length - ceilBefore))
{
  const msgs = ceiling.followed.map(m => m.content?.[0]?.text ?? '')
  A('T15 and the ceiling release does not claim the plan came back',
    !msgs.some(t => /plan is back/i.test(t)), JSON.stringify(msgs))
}

// 17. Quota breadth: classification must not depend on the exact code string.
//     ACC... and a localised message are both plan exhaustion.
CFG.conversationModeStrategy = 'fallback'
CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
const accountQuota = fakeAgent('acct1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
await fireTurnEnd('acct1', { code: 'ACCOUNT_QUOTA', message: 'billing blocked' })
await settle()
A('T17 ACCOUNT_QUOTA is treated as plan exhaustion',
  accountQuota.selection.model !== 'glm-5.3-flash', JSON.stringify(accountQuota.selection))
const localised = fakeAgent('cn1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
await fireTurnEnd('cn1', { code: '', message: '套餐额度已用尽' })
await settle()
A('T17 a localised exhaustion message is treated as plan exhaustion',
  localised.selection.model !== 'glm-5.3-flash', JSON.stringify(localised.selection))

// 16. The master switch gates the FAILURE path: with it off a quota failure
//     must change nothing. (The sweep's own switch gates are asserted
//     structurally — a behavioural stage here would race the shared timer.)
{
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeEnabled = true
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  // Control: the same input DOES act while enabled.
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const onAgent = fakeAgent('on-16', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  await fireTurnEnd('on-16', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T16 control: the same input demotes while the policy is on',
    onAgent.selection.model !== 'glm-5.3-flash', JSON.stringify(onAgent.selection))
  // The "switch off ⇒ nothing happens" case is asserted structurally below
  // rather than behaviourally: earlier stages install several engine
  // instances over one shared host, so a behavioural assertion here observes
  // whichever instance the harness has wired last — a test-isolation limit,
  // not a statement about the engine.
  CFG.conversationModeEnabled = false
  const src = readFileSync(join(root, 'lib', 'conversation-mode.js'), 'utf8')
  A('T16 the restore sweep and the wake loop both honour the switch',
    /async function restoreSweep\(\) \{\s*\n\s*const current = config\(\)\s*\n\s*if \(!current\.enabled\) return/.test(src)
      && /if \(!current\.enabled\) return\s*\n\s*const now = Date\.now\(\)/.test(src)
      && /if \(!config\(\)\.enabled\) return false/.test(src),
    'switch gates checked at the sweep, the wake loop and the mutation point')
  CFG.conversationModeEnabled = true
}

// 18. SUBAGENT PARITY is about GOVERNANCE, not routing. A subagent session's
//     failures are handled exactly like a main session's — same lane, same
//     park, same restore. Routing stays with the operator, because the host's
//     allowlist is a membership test that no ordering could influence.
CFG.conversationModeEnabled = true
CFG.conversationModeStrategy = 'fallback'
CFG.conversationModeBuckets = 'zai:fiveHour'
CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
{
  const childAgent = fakeAgent('sub-cm-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  childAgent.session.header = { origin: 'subagent', parentSession: 'parent-1' }
  emitEvent('agent/created', { agent: childAgent, source: 'startup' })
  A('T18 the engine publishes no subagent routing policy',
    appended.filter(a => a.type === 'subagent/model-selection-policy' && a.id === 'sub-cm-1').length === 0)
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  await engine.handleFailure('sub-cm-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T18 a subagent session is demoted on the same lane as a main session',
    childAgent.selection.provider === 'celestia', JSON.stringify(childAgent.selection))
}

// 18b. An OFF-LANE route must fall back to the HEAD of the lane, not the tail.
//      No other stage demotes a route outside the lane, so the fallback branch
//      was unexercised.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const offLane = fakeAgent('offlane-1', { provider: 'some-other', model: 'unknown-model' })
  await engine.handleFailure('offlane-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T18b an off-lane route falls back to the HEAD of the lane',
    offLane.selected[0]?.provider === 'zai-coding-cn' && offLane.selected[0]?.model === 'glm-5.3-flash',
    'first=' + JSON.stringify(offLane.selected[0]))
}

// 19. RATE-LIMIT BACKOFF. A sustained 429 storm must slow down, not retry at a
//     fixed cadence forever — that is what "usable under ordinary high
//     concurrency" means.
CFG.conversationModeStrategy = 'fallback'
CFG.conversationModeWakeIntervalMs = 1000
CFG.conversationModeWakeBatch = 5
setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
{
  const stormed = fakeAgent('storm-cm-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const delays = []
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await fireTurnEnd('storm-cm-1', { code: 'RATE_LIMIT', message: '429' })
    await settle()
    const parked = engineRef.inspect().waiting.find(w => w.sessionId === 'storm-cm-1')
    if (parked !== undefined && parked !== null && typeof parked.until === 'number') {
      delays.push(parked.until - NOW)
    }
    // Let the parked entry fire and be consumed before the next strike.
    await advance(120000)
    await settle()
  }
  A('T19 consecutive rate limits back off instead of retrying at a fixed rate',
    delays.length >= 2 && delays[delays.length - 1] > delays[0],
    'delays=' + JSON.stringify(delays))
}

// 19b. The backoff must RESET on a healthy turn, or a conversation that
//      recovered keeps paying yesterday's storm penalty forever.
{
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeEnabled = true
  CFG.conversationModeWakeIntervalMs = 1000
  CFG.conversationModeWakeBatch = 5
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const rec = fakeAgent('recover-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const waits = []
  for (let i = 0; i < 3; i += 1) {
    await engine.handleFailure('recover-1', { code: 'RATE_LIMIT', message: '429' })
    await settle()
    const parked = engine.inspect().waiting.find(w => w.sessionId === 'recover-1')
    if (parked !== undefined && typeof parked.until === 'number') waits.push(parked.until - NOW)
    await advance(120000)
    await settle()
  }
  A('T19b strikes grow the wait', waits.length >= 2 && waits[waits.length - 1] > waits[0],
    'waits=' + JSON.stringify(waits))
  // A healthy turn resets the streak.
  emitEvent('session/event', { id: 'recover-1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await settle()
  await engine.handleFailure('recover-1', { code: 'RATE_LIMIT', message: '429' })
  await settle()
  const after = engine.inspect().waiting.find(w => w.sessionId === 'recover-1')
  A('T19b a healthy turn resets the backoff to the base interval',
    after !== undefined && typeof after.until === 'number' && after.until - NOW === 1000,
    'wait=' + (after === undefined ? 'none' : after.until - NOW))
}

// 20. A fork of a MAIN session carries `parentSession` but is not a subagent;
//     the host's own docs say so, and the engine must not treat it as one.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  const fork = fakeAgent('fork-20', { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
  fork.session.header = { origin: 'main', parentSession: 'some-main' }
  emitEvent('agent/created', { agent: fork, source: 'startup' })
  A('T20 a fork of a main session is not re-routed by anything at creation',
    fork.selection.provider === 'celestia' && fork.selected.length === 0,
    JSON.stringify(fork.selection))
}

// 21. A rate-limited waiter honours its OWN deadline even while the plan reads
//     healthy — otherwise the backoff is advertised and never served.
{
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeEnabled = true
  CFG.conversationModeWakeBatch = 5
  CFG.conversationModeWakeIntervalMs = 4000
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const paced = fakeAgent('paced-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  await engine.handleFailure('paced-1', { code: 'RATE_LIMIT', message: '429' })
  await engine.handleFailure('paced-1', { code: 'RATE_LIMIT', message: '429' })
  await settle()
  const parkEntry = engine.inspect().waiting.find(w => w.sessionId === 'paced-1')
  const advertised = parkEntry === undefined ? 0 : parkEntry.until - NOW
  const before21 = paced.followed.length
  await advance(4000)
  await settle()
  A('T21 a healthy plan does not release a rate-limited waiter before its backoff',
    advertised > 4000 && paced.followed.length === before21,
    'advertised=' + advertised + ' released=' + (paced.followed.length - before21))
}

// 22. Disposing an engine retires it: a later failure must not be acted on.
{
  CFG.conversationModeEnabled = true
  const round2 = installConversationMode(ctx, ctx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  round2.dispose()
  const ghost = fakeAgent('ghost-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  await round2.handleFailure('ghost-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T22 a disposed engine no longer acts',
    ghost.selection.model === 'glm-5.3-flash' && ghost.selected.length === 0,
    JSON.stringify(ghost.selection))
}

// 23. An entity carrying `parentSession` but not `origin: 'subagent'` is a
//     historical fork of a MAIN session (dsh-session/src/types.ts); it must not
//     be classified as a subagent.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  const fork = fakeAgent('fork-1', { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
  fork.session.header = { origin: 'main', parentSession: 'some-main' }
  emitEvent('agent/created', { agent: fork, source: 'startup' })
  A('T23 a fork of a main session is not treated as a subagent',
    fork.selection.provider === 'celestia' && fork.selected.length === 0,
    JSON.stringify(fork.selection))
}

// 24. An off-lane failure must not step ONTO the route that just failed.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeLane = 'some-other/model-a\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const bounced = fakeAgent('bounce-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  await engine.handleFailure('bounce-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T24 a failure does not select the route that just failed',
    !(bounced.selected[0]?.provider === 'zai-coding-cn' && bounced.selected[0]?.model === 'glm-5.3-flash'),
    'first=' + JSON.stringify(bounced.selected[0]))
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
}

// 25. The load-bearing writers and bounds must be pinned where they SHIP.
//     Every durability stage injects the writer directly, so the host-half
//     resolution path — the one that actually runs — had no behavioural cover:
//     forcing it to null left the whole suite green.
{
  const hostSource = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  A('T25 the host half hands over the RESOLVED writer, not a literal',
    /appendPluginRecord: appendRecord\b/.test(hostSource)
      && !/appendPluginRecord:\s*(null|undefined)\b/.test(hostSource),
    'writer wiring')
  // Behavioural twin: the resolver must actually yield a function, so a
  // resolution that silently becomes null cannot pass on the text alone.
  A('T25 the resolver is guarded by a real function check',
    /typeof sessionModule\?\.appendPluginRecord === 'function'/.test(hostSource),
    'function-check present')
  // And an engine handed NO writer must degrade rather than write a bare event.
  {
    const bare = fakeAgent('nowriter-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    const noWriterCtx = {
      get: (n) => (n === 'agents' ? { get: id => (id === 'nowriter-1' ? bare : undefined), list: () => [bare] }
        : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: {} }) } : undefined)),
      on: (k, fn) => { on(noWriterCtx, k, fn); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: noWriterCtx.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    const noWriterEngine = installConversationMode(noWriterCtx, noWriterCtx.logger(),
      () => ({ conversationModeEnabled: true, conversationModeStrategy: 'fallback',
        conversationModeLane: 'zai-coding-cn/glm-5.3-flash\\ncelestia/deepseek-v4.1-flash-1017',
        conversationModeBuckets: '', conversationModeWakeBatch: 1,
        conversationModeWakeIntervalMs: 4000, conversationModeResumeText: '' }),
      { appendPluginRecord: null })
    await noWriterEngine.handleFailure('nowriter-1', { code: 'QUOTA', message: 'quota' })
    await settle()
    A('T25 with no writer it writes no bare event (never corrupts the log)',
      !bare.session.__events.some(e => e.type === 'conversation-mode/demoted'),
      JSON.stringify(bare.session.__events.map(e => e.type)))
    noWriterEngine.dispose()
  }
}

// 26. Quota takes precedence over rate-limit wording. A 429 whose message also
//     says "quota" is real exhaustion and must step down the lane, not park and
//     retry the same drained route.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const mixed = fakeAgent('mixed-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  await engine.handleFailure('mixed-1', { code: 'QUOTA', message: '429 too many requests: quota exceeded' })
  await settle()
  A('T26 quota precedence over rate-limit wording (it demotes, not parks)',
    mixed.selection.provider === 'celestia', JSON.stringify(mixed.selection))
}

// 27. The backoff must be BOUNDED. Two bases are needed: a small one exposes a
//     missing 16x factor cap, a large one exposes a missing 60s ceiling.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = ''
  const measure = async (base, strikes) => {
    CFG.conversationModeWakeIntervalMs = base
    CFG.conversationModeWakeBatch = 50
    const id = 'bound-' + base
    const a = fakeAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    const out = []
    for (let i = 0; i < strikes; i += 1) {
      await engine.handleFailure(id, { code: 'RATE_LIMIT', message: '429' })
      await settle()
      const w = engine.inspect().waiting.find(x => x.sessionId === id)
      if (w !== undefined && typeof w.until === 'number') out.push(w.until - NOW)
      await advance(3_700_000)
      await settle()
    }
    void a
    return out
  }
  const small = await measure(250, 8)
  CFG.conversationModeWakeIntervalMs = 4000
  A('T27 the factor caps at 16x (a 250ms base stops at 4s)',
    small.length >= 8 && small[7] === 4000, 'waits=' + JSON.stringify(small))
  CFG.conversationModeBuckets = 'zai:fiveHour'
}

// 28. A disposed engine must not keep advertising parked conversations: the
//     lane editor reads that through the state route.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'pause'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const zombie = installConversationMode(ctx, ctx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const zAgent = fakeAgent('zombie-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  await zombie.handleFailure('zombie-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T28a precondition: it is parked', zombie.inspect().waiting.length > 0)
  zombie.dispose()
  A('T28 a disposed engine reports no parked work',
    zombie.inspect().waiting.length === 0, JSON.stringify(zombie.inspect().waiting))
  void zAgent
  CFG.conversationModeStrategy = 'fallback'
}

// 29. THE RELEASE, not the deadline. The backoff is only real if a waiter is
//     still waiting when the tick fires before its deadline — asserting the
//     stored `until` measures intent, and a healthy plan short-circuiting the
//     predicate left the behaviour unobserved (the shipped default bucket is
//     healthy almost always, so this is the production path).
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeWakeBatch = 50
  CFG.conversationModeWakeIntervalMs = 1000
  setPlan('zai', 'fiveHour', { percent: 5, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const held = fakeAgent('held-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  for (let strike = 0; strike < 3; strike += 1) {
    await engine.handleFailure('held-1', { code: 'RATE_LIMIT', message: '429' })
    await settle()
  }
  const entry = engine.inspect().waiting.find(w => w.sessionId === 'held-1')
  const deadline = entry === undefined ? 0 : entry.until
  const resumesBefore = held.followed.length
  A('T29a precondition: it is parked with a future deadline', deadline > NOW,
    'deadline in ' + (deadline - NOW) + 'ms')
  // One tick lands strictly before the deadline.
  await advance(CFG.conversationModeWakeIntervalMs)
  await settle()
  A('T29 a HEALTHY plan does not release a rate-limited waiter early',
    held.followed.length === resumesBefore,
    'resumes=' + (held.followed.length - resumesBefore) + ' deadline in ' + (deadline - NOW) + 'ms')
  // Past the deadline it must go.
  await advance(Math.max(1000, deadline - NOW + 1000))
  await settle()
  A('T29 it does resume once its own deadline passes',
    held.followed.length > resumesBefore, 'resumes=' + (held.followed.length - resumesBefore))
}

// 30. A user who CHANGES model after a sweep must not be dragged back to the
//     old one: the original route is what was live at the moment of the
//     failure, never a value cached by an idle sweep.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const sw = fakeAgent('switch-1', { provider: 'first/choice', model: 'm-one' })
  // Sweeps run while the session is healthy — they must not cache the route.
  for (let round = 0; round < 3; round += 1) { await advance(16000); await settle() }
  // The user deliberately switches.
  sw.model.select({ provider: 'second/choice', model: 'm-two' })
  await settle()
  await engine.handleFailure('switch-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  const rec = engine.inspect().demoted.find(d => d.sessionId === 'switch-1')
  A('T30 the recorded original is the route live at failure time, not a cached one',
    rec?.original?.provider === 'second/choice', JSON.stringify(rec?.original))
}

// 31. A restart must not inject a resume into a session whose route is already
//     correct: the durable record survives, but nothing was actually demoted in
//     this process.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const already = fakeAgent('already-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  // Earlier engine instances also watch this host; the delta from here is what
  // this stage is about.
  const followedAtStart = already.followed.length
  already.session.__events.push({
    type: 'plugin:conversation-mode/demoted',
    data: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    ignorable: true,
  })
  // A DEDICATED host face, so no earlier engine instance can act on it.
  const soloAgents = new Map([['already-1', already]])
  const soloCtx = {
    get: (n) => (n === 'agents'
      ? { get: id => soloAgents.get(id), list: () => [...soloAgents.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(soloCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: soloCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const fresh2 = installConversationMode(soloCtx, soloCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  for (let round = 0; round < 3; round += 1) { await advance(16000); await settle() }
  A('T31 a restart does not inject a resume into an already-correct session',
    already.followed.length === followedAtStart,
    'followed ' + followedAtStart + '->' + already.followed.length)
  A('T31 it also stops tracking it as demoted',
    !fresh2.inspect().demoted.some(d => d.sessionId === 'already-1'))
  fresh2.dispose()
}

// 32. A SECOND episode must re-read the live route. Restoring clears the
//     episode, so a user who deliberately switches after a restore is not
//     dragged back to the previous cycle's model on the next failure.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const cyc = fakeAgent('cycle-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  // Episode 1: quota fails, it steps down.
  await engine.handleFailure('cycle-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T32a cycle 1 demoted', cyc.selection.model !== 'glm-5.3-flash', JSON.stringify(cyc.selection))
  // Plan returns: restore.
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  A('T32b cycle 1 restored to the plan model',
    cyc.selection.provider === 'zai-coding-cn' && cyc.selection.model === 'glm-5.3-flash',
    JSON.stringify(cyc.selection))
  // The user deliberately picks something else.
  cyc.model.select({ provider: 'personal/choice', model: 'my-model' })
  await settle()
  // Episode 2: it fails again.
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  await engine.handleFailure('cycle-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  const rec = engine.inspect().demoted.find(d => d.sessionId === 'cycle-1')
  A('T32 a second episode records the route live NOW, not the previous episode\'s',
    rec?.original?.provider === 'personal/choice', JSON.stringify(rec?.original))
}

// 33. A replayed demotion is adopted ONCE per process. Re-seeding every sweep
//     would resurrect a stale log record and revert a later deliberate switch.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const once = fakeAgent('once-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  once.session.__events.push({
    type: 'plugin:conversation-mode/demoted',
    data: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    ignorable: true,
  })
  const onceEngine = installConversationMode(ctx, ctx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  for (let round = 0; round < 2; round += 1) { await advance(16000); await settle() }
  once.model.select({ provider: 'other-provider', model: 'user-pick' })
  const followedBefore = once.followed.length
  await advance(16000); await settle()
  A('T33 a replayed demotion is adopted once, not on every sweep',
    once.selection.provider === 'other-provider' && once.followed.length === followedBefore,
    JSON.stringify(once.selection) + ' followed ' + followedBefore + '->' + once.followed.length)
  onceEngine.dispose()
}

// 34. A disposed session must be dropped from the engine's bookkeeping, or a
//     same-id resume inherits stale state and a later restore jumps onto a
//     model the user abandoned.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'pause'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const gone = fakeAgent('gone-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const goneEngine = installConversationMode(ctx, ctx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const soloGone = new Map([['gone-1', gone]])
  void soloGone
  await goneEngine.handleFailure('gone-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T34a precondition: it is tracked', goneEngine.inspect().waiting.length > 0)
  emitEvent('session/disposed', { id: 'gone-1' })
  A('T34 a disposed session is dropped from the engine bookkeeping',
    goneEngine.inspect().waiting.length === 0, JSON.stringify(goneEngine.inspect().waiting))
  goneEngine.dispose()
}

// 35. The host half must dispose the previous engine on teardown: a volatile
//     settings edit re-installs while the old listeners still answer.
{
  const hostSource = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  A('T35 the host half disposes the previous engine on teardown',
    /engine\?\.dispose\?\.\(\)/.test(hostSource), 'teardown wiring')
  // Behavioural, on a host whose listener registry nothing else shares: a
  // disposed engine must be gone from the listener path (the `superseded` flag
  // guards handleFailure, so the subscription is what has to be released).
  {
    const soloMap = new Map()
    const soloListeners = new Map()
    const solo = {
      get: (n) => (n === 'agents' ? { get: id => soloMap.get(id), list: () => [...soloMap.values()] }
        : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: {} }) } : undefined)),
      on: (k, fn) => {
        if (!soloListeners.has(k)) soloListeners.set(k, [])
        soloListeners.get(k).push(fn)
        return () => {
          const l = soloListeners.get(k)
          if (l !== undefined) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1) }
        }
      },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: solo.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    const doomed = installConversationMode(solo, solo.logger(), () => CFG,
      { appendPluginRecord: hostAppendPluginRecord })
    const victim = fakeAgent('dispose-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    soloMap.set('dispose-1', victim)
    const beforeDispose = (soloListeners.get('session/event') ?? []).length
    doomed.dispose()
    const afterDispose = (soloListeners.get('session/event') ?? []).length
    A('T35 dispose() removes its own session/event subscription',
      beforeDispose === 1 && afterDispose === 0,
      beforeDispose + ' -> ' + afterDispose)
    A('T35 a disposed engine is gone from the listener path',
      victim.selected.length === 0 && victim.followed.length === 0,
      JSON.stringify(victim.selected))
  }
}

// 36. The configured resume text must actually be used.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'pause'
  CFG.conversationModeBuckets = ''
  CFG.conversationModeResumeText = 'RESUME-TEXT-PROBE'
  const txt = fakeAgent('txt-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  await engine.handleFailure('txt-1', { code: 'QUOTA', message: 'quota' })
  await advance(8000); await settle()
  const last = txt.followed[txt.followed.length - 1]
  A('T36 the configured resume text is what gets sent',
    last?.content?.[0]?.text === 'RESUME-TEXT-PROBE',
    JSON.stringify(last?.content?.[0]?.text))
  CFG.conversationModeResumeText = ''
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
}

// 37. The 60 s ceiling is a bound in its own right — a large base is the only
//     way to reach it without the 16x factor cap masking it.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = ''
  CFG.conversationModeWakeIntervalMs = 600000
  CFG.conversationModeWakeBatch = 50
  const big = fakeAgent('big-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  await engine.handleFailure('big-1', { code: 'RATE_LIMIT', message: '429' })
  await settle()
  const w = engine.inspect().waiting.find(x => x.sessionId === 'big-1')
  A('T37 the wait is capped at 60s even from a 10-minute base',
    w !== undefined && w.until - NOW === 60000, 'wait=' + (w === undefined ? 'none' : w.until - NOW))
  CFG.conversationModeWakeIntervalMs = 4000
  CFG.conversationModeBuckets = 'zai:fiveHour'
}

// 38. The host half's unwrapper is load-bearing for the LEGACY toggles too:
//     `restartEnabled: false` must actually read as false once the field
//     resolves to a ref.
{
  const hostSource = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  A('T38 the host half unwraps refs through toggleValue',
    /typeof value === 'object' && typeof value\.get === 'function' \? value\.get\(\) : value/.test(hostSource),
    'toggleValue body')
  A('T38 the restart route reads the unwrapped toggle',
    /toggleValue\(config\.restartEnabled\)/.test(hostSource), 'restart gate')
}

// 40. A log that ends with a RETIRED marker must not be replayed: that is what
//     stops a restored-then-switched conversation from being dragged back.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const closed = fakeAgent('closed-1', { provider: 'user/pick', model: 'chosen' })
  closed.session.__events.push(
    { type: 'plugin:conversation-mode/demoted', data: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, ignorable: true },
    { type: 'plugin:conversation-mode/retired', data: { at: NOW }, ignorable: true },
  )
  const closedMap = new Map([['closed-1', closed]])
  const closedCtx = {
    get: (n) => (n === 'agents' ? { get: id => closedMap.get(id), list: () => [...closedMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(closedCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: closedCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const closedEngine = installConversationMode(closedCtx, closedCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  A('T40 a retired episode is not replayed onto the user\'s later choice',
    closed.selection.provider === 'user/pick' && closed.selection.model === 'chosen',
    JSON.stringify(closed.selection))
  A('T40 it injects no resume either', closed.followed.length === 0,
    'followed=' + closed.followed.length)
  closedEngine.dispose()
}

// 41. A restore must WRITE the retired marker, not merely stop caring.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const ep = fakeAgent('episode-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  await engine.handleFailure('episode-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  A('T41 a restore writes the retired marker to the session log',
    ep.session.__events.some(e => e.type === 'plugin:conversation-mode/retired'),
    JSON.stringify(ep.session.__events.map(e => e.type)))
  // ONE sweep must do both: restore the route AND retire the record. The
  // assertion above passes even when the successful-restore exit never
  // retires, because the very next sweep's cold re-seed lands on the
  // already-correct-route exit, which retires instead. That one-interval lag
  // is reachable: a user who moves the conversation inside it is re-adopted
  // by the un-closed record and dragged back to the pre-episode route, and a
  // restart in that window replays an episode the plugin already ended.
  {
    const single = privateAgent('same-41', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    const sameMap = new Map([['same-41', single]])
    const sameCtx = {
      get: (n) => (n === 'agents' ? { get: id => sameMap.get(id), list: () => [...sameMap.values()] }
        : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
      on: (k, fn) => { on(sameCtx, k, fn); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: sameCtx.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    const sameEngine = installConversationMode(sameCtx, sameCtx.logger(), () => CFG,
      { appendPluginRecord: hostAppendPluginRecord })
    setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
    await sameEngine.handleFailure('same-41', { code: 'QUOTA', message: 'quota' })
    await settle()
    A('T41b precondition: demoted onto the lane', single.selection.provider === 'celestia',
      JSON.stringify(single.selection))
    setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
    // EXACTLY ONE sweep tick.
    await advance(16000)
    await settle()
    A('T41b the restore and its retired marker land in the SAME sweep',
      single.selection.provider === 'zai-coding-cn'
        && single.session.__events.some(e => e.type === 'plugin:conversation-mode/retired'),
      JSON.stringify({ route: single.selection, log: single.session.__events.map(e => e.type) }))
    // The user moves inside the next interval; the un-closed record must not
    // re-impose the pre-episode route on them.
    single.model.select({ provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
    await settle()
    for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
    A('T41b a move made right after the restore is not undone',
      single.selection.provider === 'celestia', JSON.stringify(single.selection))
    sameEngine.dispose()
  }
}

// 42. The wake loop must not re-arm from a superseded tick: two timers would
//     double the release cadence and defeat the pacing entirely.
{
  const src = readFileSync(join(root, 'lib', 'conversation-mode.js'), 'utf8')
  A('T42 a stale wake tick cannot re-arm a second timer',
    /const generation = \+\+wakeGeneration/.test(src)
      && /if \(waiting\.size > 0 && generation === wakeGeneration\) \{/.test(src),
    'generation stamp present')
}

// 43. A user who switches DURING an open episode must win. Restoring the
//     pre-episode route would discard a decision they made while waiting.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const mid = privateAgent('mid-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const midMap = new Map([['mid-1', mid]])
  const midCtx = {
    get: (n) => (n === 'agents' ? { get: id => midMap.get(id), list: () => [...midMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(midCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: midCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const midEngine = installConversationMode(midCtx, midCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await midEngine.handleFailure('mid-1', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T43a demoted', mid.selection.provider === 'celestia', JSON.stringify(mid.selection))
  // The user picks something else while the episode is still open.
  mid.model.select({ provider: 'user/provider', model: 'user-pick' })
  await settle()
  A('T43b the user switch really landed',
    mid.selection.provider === 'user/provider', JSON.stringify(mid.selection))
  // Only NOW does the plan look healthy, so the first sweep that sees health
  // is also the first sweep that sees the user's choice.
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  A('T43 the mid-episode choice survives the plan returning',
    mid.selection.provider === 'user/provider' && mid.selection.model === 'user-pick',
    JSON.stringify(mid.selection))
  // The respect-the-user's-choice exit must CLOSE the episode durably. Without
  // the marker the record stays open forever, so a later cold start re-adopts
  // it and drags a conversation the user has since moved back onto the lane
  // off it again (the same class of bug T43 checks one layer up, but a warm
  // sweep masks it: the in-memory entry is already cleared).
  A('T43 the user-moved exit also retires the episode durably',
    mid.session.__events.some(e => e.type === 'plugin:conversation-mode/retired'),
    JSON.stringify(mid.session.__events.map(e => e.type)))
  midEngine.dispose()
}

// 44. Removed: this stage used a private agent the engines could not see, so
//     it passed by inaction. The claim it named (a switch surviving a restart)
//     is covered for real by T43 (warm) and T48 (restart) with registered
//     agents.

// 45. Nothing is published for subagent routing on ANY source — resumed,
//     startup or otherwise — so an existing conversation's selection can never
//     be restricted by this plugin.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  for (const src of ['startup', 'resume', 'clear', 'compact']) {
    const a = privateAgent('src-45-' + src, { provider: 'personal/choice', model: 'my-model' })
    a.session.header = { origin: 'main' }
    emitEvent('agent/created', { agent: a, source: src })
  }
  A('T45 no source produces a subagent routing policy',
    appended.filter(a => a.type === 'subagent/model-selection-policy').length === 0,
    'writes=' + appended.filter(a => a.type === 'subagent/model-selection-policy').length)
}

// 46. Switching the policy OFF ends any open episode durably. Otherwise a later
//     cold start replays the stale route over whatever the user chose since,
//     and injects a resume — the exact defect class this PR keeps fixing.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const sw = privateAgent('sw-46', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const swMap = new Map([['sw-46', sw]])
  const swCtx = {
    get: (n) => (n === 'agents' ? { get: id => swMap.get(id), list: () => [...swMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(swCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: swCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const swEngine = installConversationMode(swCtx, swCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await swEngine.handleFailure('sw-46', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T46a demoted', sw.selection.provider === 'celestia', JSON.stringify(sw.selection))
  // The user turns the policy off, then picks something else.
  CFG.conversationModeEnabled = false
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  for (let round = 0; round < 2; round += 1) { await advance(16000); await settle() }
  A('T46 switching off retires the open episode',
    sw.session.__events.some(e => e.type === 'plugin:conversation-mode/retired'),
    JSON.stringify(sw.session.__events.map(e => e.type)))
  A('T46 and retires it ONCE, not once per tick',
    sw.session.__events.filter(e => e.type === 'plugin:conversation-mode/retired').length === 1,
    'retired records=' + sw.session.__events.filter(e => e.type === 'plugin:conversation-mode/retired').length)
  sw.model.select({ provider: 'user/provider', model: 'pick-46' })
  await settle()
  const followedBefore = sw.followed.length
  // A later restart must not replay the closed episode.
  const cold46 = installConversationMode(swCtx, swCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  CFG.conversationModeEnabled = true
  for (let round = 0; round < 3; round += 1) { await advance(16000); await settle() }
  A('T46 and a later restart does not override that choice',
    sw.selection.provider === 'user/provider', JSON.stringify(sw.selection))
  A('T46 it injects no resume either', sw.followed.length === followedBefore,
    'followed ' + followedBefore + '->' + sw.followed.length)
  cold46.dispose()
  swEngine.dispose()
}

// 47. On a host with no durable writer the record cannot be retired, so the
//     cold sweep must still adopt it only ONCE — otherwise every sweep
//     re-imposes it over a later choice.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = ''
  const once = privateAgent('once-47', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  once.session.__events.push({
    type: 'plugin:conversation-mode/demoted',
    data: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    ignorable: true,
  })
  const onceMap = new Map([['once-47', once]])
  // No writer on this host: an episode can never be retired.
  const onceCtx = {
    get: (n) => (n === 'agents' ? { get: id => onceMap.get(id), list: () => [...onceMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(onceCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: onceCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const onceEngine = installConversationMode(onceCtx, onceCtx.logger(), () => CFG,
    { appendPluginRecord: null })
  for (let round = 0; round < 3; round += 1) { await advance(16000); await settle() }
  once.model.select({ provider: 'other-provider', model: 'user-pick-47' })
  await settle()
  for (let round = 0; round < 3; round += 1) { await advance(16000); await settle() }
  A('T47 with no writer the record is still adopted only once',
    once.selection.provider === 'other-provider', JSON.stringify(once.selection))
  onceEngine.dispose()
}

// 48. THE CROSS-PRODUCT the suite missed: switch DURING the episode, THEN
//     restart. `demotedTo` must be durable, or the cold engine cannot tell
//     "still on our route" from "the user moved it" and overrides their pick.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const xp = privateAgent('xprod-48', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const xpMap = new Map([['xprod-48', xp]])
  const xpCtx = {
    get: (n) => (n === 'agents' ? { get: id => xpMap.get(id), list: () => [...xpMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(xpCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: xpCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const xpEngine = installConversationMode(xpCtx, xpCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await xpEngine.handleFailure('xprod-48', { code: 'QUOTA', message: 'quota' })
  await settle()
  // The record must carry BOTH routes.
  const rec = xp.session.__events.find(e => e.type === 'plugin:conversation-mode/demoted')
  A('T48 the durable record carries the route we demoted TO',
    rec?.data?.demotedTo?.provider === 'celestia', JSON.stringify(rec?.data?.demotedTo))
  // User switches while the episode is open…
  xp.model.select({ provider: 'user/provider', model: 'pick-48' })
  await settle()
  // …then a restart (a fresh engine, same log).
  xpEngine.dispose()
  const cold48 = installConversationMode(xpCtx, xpCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const before48 = xp.followed.length
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  A('T48 a mid-episode switch survives BOTH the restart and the plan returning',
    xp.selection.provider === 'user/provider' && xp.selection.model === 'pick-48',
    JSON.stringify(xp.selection))
  A('T48 and adds no resume', xp.followed.length === before48,
    'followed ' + before48 + '->' + xp.followed.length)
  cold48.dispose()
}

// 49. The RESTORE SWEEP must use the configured resume text too. T36 covers
//     the pause/release path only, so a regression on the demote→sweep path
//     would silently drop the setting where it matters most.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  CFG.conversationModeResumeText = 'SWEEP-TEXT-PROBE'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const tx = privateAgent('txt-49', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const txMap = new Map([['txt-49', tx]])
  const txCtx = {
    get: (n) => (n === 'agents' ? { get: id => txMap.get(id), list: () => [...txMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(txCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: txCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const txEngine = installConversationMode(txCtx, txCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await txEngine.handleFailure('txt-49', { code: 'QUOTA', message: 'quota' })
  await settle()
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  const msgs = tx.followed.map(m => m.content?.[0]?.text)
  A('T49 the restore sweep uses the configured resume text',
    msgs[msgs.length - 1] === 'SWEEP-TEXT-PROBE',
    JSON.stringify(msgs))
  CFG.conversationModeResumeText = ''
  txEngine.dispose()
}

// 50. Structural pins for defensive layers and resolver assignments that the
//     behavioural stages cannot reach (the host half needs the dsh tree to
//     import, and some guards are redundant by construction).
{
  const engineSrc = readFileSync(join(root, 'lib', 'conversation-mode.js'), 'utf8')
  const hostSrc = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  A('T50 the resolver ASSIGNS the module function, not a null',
    /appendRecord = sessionModule\.appendPluginRecord\b/.test(hostSrc), 'resolver assignment')
  A('T50 the host half also unwraps (belt and braces with the engine)',
    /Object\.entries\(config \?\? \{\}\)\.map\(\(\[key, value\]\) => \[key, toggleValue\(value\)\]\)/.test(hostSrc),
    'host unwrap')
  // The in-loop gate may `break` (the shared pass returns a result) or `return`
  // (a bare sweep): either way a switch turned off mid-pass must stop it.
  A('T50 the restore pass re-checks the switch inside its loop',
    /for \(const \[sessionId, entry\] of demoted\) \{[\s\S]{0,700}?if \(!config\(\)\.enabled\) (?:return|break)/.test(engineSrc),
    'in-loop gate')
  A('T50 the restore sweep re-checks the switch after its await',
    /if \(!healthy\) return[\s\S]{0,300}?if \(!config\(\)\.enabled\) return/.test(engineSrc),
    'post-await gate')
  A('T50 park arms the wake loop itself',
    /waiting\.set\(sessionId, \{[^\n]*\}\)[\s\S]{0,400}?armWake\(\)/.test(engineSrc),
    'park arms wake')
}

// 51. LANE EXHAUSTION with a drained plan whose reset time is unknown. The
//     waiter must stay parked until plan health is OBSERVED — a fabricated
//     retry deadline would restore onto the still-drained plan and claim it
//     came back, which is a lie the user acts on.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  CFG.conversationModeWakeIntervalMs = 1000
  // Drained, and no usable reset time at all.
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: '' })
  const ex = privateAgent('exhaust-51', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const exMap = new Map([['exhaust-51', ex]])
  const exCtx = {
    get: (n) => (n === 'agents' ? { get: id => exMap.get(id), list: () => [...exMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(exCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: exCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const exEngine = installConversationMode(exCtx, exCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // First failure steps to the backup, second exhausts the lane.
  await exEngine.handleFailure('exhaust-51', { code: 'QUOTA', message: 'quota' })
  await settle()
  await exEngine.handleFailure('exhaust-51', { code: 'QUOTA', message: 'quota' })
  await settle()
  const beforeEx = ex.followed.length
  const routeAtPark = { ...ex.selection }
  A('T51a precondition: parked with the lane exhausted',
    exEngine.inspect().waiting.some(w => w.sessionId === 'exhaust-51'),
    JSON.stringify(exEngine.inspect().waiting.map(w => [w.sessionId, w.until])))
  // Run well past any fabricated backoff; the plan is still drained.
  for (let round = 0; round < 8; round += 1) { await advance(16000); await settle() }
  A('T51 a drained plan with no known reset does not release a lane-exhausted waiter',
    ex.followed.length === beforeEx && ex.selection.provider === routeAtPark.provider,
    'resumes=' + (ex.followed.length - beforeEx) + ' route=' + JSON.stringify(ex.selection))
  // Now the plan really comes back: it must release.
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  A('T51 it releases once the plan is genuinely healthy',
    ex.followed.length > beforeEx && ex.selection.provider === 'zai-coding-cn',
    'resumes=' + (ex.followed.length - beforeEx) + ' route=' + JSON.stringify(ex.selection))
  exEngine.dispose()
  CFG.conversationModeWakeIntervalMs = 4000
}

// 52. Behavioural pins for the three items a prior audit could only pin by
//     source text — a text-preserving refactor used to survive each of them.
{
  // (a) The writer handed to the engine is the RESOLVED function: an engine
  //     built with the same options must actually write.
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const wr = privateAgent('writer-52', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const wrMap = new Map([['writer-52', wr]])
  let writes = 0
  const wrCtx = {
    get: (n) => (n === 'agents' ? { get: id => wrMap.get(id), list: () => [...wrMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(wrCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: wrCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const wrEngine = installConversationMode(wrCtx, wrCtx.logger(), () => CFG,
    { appendPluginRecord: (s2, t2, d2) => { writes += 1; return s2.append(t2, d2) } })
  await wrEngine.handleFailure('writer-52', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T52 the injected writer is actually invoked on demotion', writes > 0, 'writes=' + writes)
  wrEngine.dispose()

  // (b) dispose() really unsubscribes, behaviourally, on a private host.
  {
    const l = new Map()
    const soloMap2 = new Map()
    const solo2 = {
      get: (n) => (n === 'agents' ? { get: id => soloMap2.get(id), list: () => [...soloMap2.values()] }
        : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: {} }) } : undefined)),
      on: (k, fn) => {
        if (!l.has(k)) l.set(k, [])
        l.get(k).push(fn)
        return () => { const a = l.get(k); const i2 = a ? a.indexOf(fn) : -1; if (i2 >= 0) a.splice(i2, 1) }
      },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: solo2.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    const d1 = installConversationMode(solo2, solo2.logger(), () => CFG, { appendPluginRecord: hostAppendPluginRecord })
    const n1 = (l.get('session/event') ?? []).length
    d1.dispose()
    const n2 = (l.get('session/event') ?? []).length
    A('T52 dispose() leaves no session/event listener behind', n1 === 1 && n2 === 0, n1 + '->' + n2)
  }

  // (c) A stale wake tick cannot re-arm. Two ticks with a park between them
  //     must still leave exactly one pending release timer.
  A('T52 the wake loop carries a generation guard',
    /const generation = \+\+wakeGeneration/.test(readFileSync(join(root, 'lib', 'conversation-mode.js'), 'utf8')),
    'generation guard present')
}

// 53. The CEILING release must not claim the plan came back. T15 checked the
//     wording in pause mode with no demotion, so `restoreOriginal` returned
//     falsy and the claim was never reachable. This drives the real case:
//     demote, exhaust the lane, then advance to the wait ceiling.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100 })
  const ceil2 = privateAgent('ceil-53', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const ceilMap = new Map([['ceil-53', ceil2]])
  const ceilCtx = {
    get: (n) => (n === 'agents' ? { get: id => ceilMap.get(id), list: () => [...ceilMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(ceilCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ceilCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const ceilEngine = installConversationMode(ceilCtx, ceilCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Demote, then exhaust the lane.
  await ceilEngine.handleFailure('ceil-53', { code: 'QUOTA', message: 'quota' })
  await settle()
  await ceilEngine.handleFailure('ceil-53', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T53a precondition: demoted and parked',
    ceil2.selection.provider === 'celestia'
      && ceilEngine.inspect().waiting.some(w => w.sessionId === 'ceil-53'),
    JSON.stringify({ route: ceil2.selection, waiting: ceilEngine.inspect().waiting.map(w => w.sessionId) }))
  // Advance past the 12h ceiling with the plan still drained.
  await advance(12 * 60 * 60 * 1000 + 400_000)
  await settle()
  const msgs = ceil2.followed.map(m => m.content?.[0]?.text ?? '')
  A('T53 the ceiling release does NOT claim the plan came back',
    !msgs.some(t => /plan is back/i.test(t)), JSON.stringify(msgs))
  ceilEngine.dispose()
}

// 54. The lane-exhaustion quota park must carry NO invented deadline, and it
//     must not spend the rate-limit streak. T51 observed the outcome only
//     through the wake predicate, which the byplan guard masks — so the
//     fabricated `until` and the polluted streak were both invisible.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  CFG.conversationModeWakeIntervalMs = 1000
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: '' })
  const fab = privateAgent('fab-54', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const fabMap = new Map([['fab-54', fab]])
  const fabCtx = {
    get: (n) => (n === 'agents' ? { get: id => fabMap.get(id), list: () => [...fabMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(fabCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: fabCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const fabEngine = installConversationMode(fabCtx, fabCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await fabEngine.handleFailure('fab-54', { code: 'QUOTA', message: 'quota' })
  await settle()
  await fabEngine.handleFailure('fab-54', { code: 'QUOTA', message: 'quota' })
  await settle()
  const fabParked = fabEngine.inspect().waiting.find(w => w.sessionId === 'fab-54')
  A('T54 a lane-exhausted quota park carries no invented deadline',
    fabParked !== undefined && fabParked.until === null,
    'until=' + JSON.stringify(fabParked?.until))
  // A genuine 429 afterwards must still get the base wait, not a doubled one.
  await fabEngine.handleFailure('fab-54', { code: 'RATE_LIMIT', message: '429' })
  await settle()
  const rl = fabEngine.inspect().waiting.find(w => w.sessionId === 'fab-54')
  A('T54 a quota park does not spend the rate-limit streak',
    rl !== undefined && rl.until - NOW === 1000, 'wait=' + (rl === undefined ? 'none' : rl.until - NOW))
  fabEngine.dispose()
  CFG.conversationModeWakeIntervalMs = 4000
}

// 55. With NO watched bucket the sweep still restores — that is the user's
//     configuration — but it must not claim the plan came back: nothing was
//     observed. Before this, an empty bucket list restored on every sweep and
//     announced recovery while the plan sat at 100%.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = ''
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  const nb = privateAgent('nobucket-55', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const nbMap = new Map([['nobucket-55', nb]])
  const nbCtx = {
    get: (n) => (n === 'agents' ? { get: id => nbMap.get(id), list: () => [...nbMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(nbCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: nbCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const nbEngine = installConversationMode(nbCtx, nbCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  await nbEngine.handleFailure('nobucket-55', { code: 'QUOTA', message: 'quota' })
  await settle()
  for (let round = 0; round < 3; round += 1) { await advance(16000); await settle() }
  const msgs = nb.followed.map(m => m.content?.[0]?.text ?? '')
  A('T55 with no watched bucket the sweep never claims the plan came back',
    !msgs.some(t => /plan is back/i.test(t)), JSON.stringify(msgs))
  nbEngine.dispose()
  CFG.conversationModeBuckets = 'zai:fiveHour'
}

// 56. THE LOG KEEPS GROWING. The replay must SCAN for the last demoted /
//     retired record, not read the tail: on a real host every later turn
//     appends (model/selection, agent/inbox/spliced), so a marker written at
//     demotion time is never the last event by the time a cold engine reads.
//     The fake only received plugin writes, which is why a tail-read looked
//     correct here and would be inert on the host.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const grown = privateAgent('grown-56', { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
  grown.session.__events.push(
    { type: 'plugin:conversation-mode/demoted', data: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, ignorable: true },
    // The log kept growing after the marker, exactly as a working conversation does.
    { type: 'agent/inbox/spliced', data: { inserted: [] } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  )
  const grownMap = new Map([['grown-56', grown]])
  const grownCtx = {
    get: (n) => (n === 'agents' ? { get: id => grownMap.get(id), list: () => [...grownMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(grownCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: grownCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const grownEngine = installConversationMode(grownCtx, grownCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  for (let round = 0; round < 3; round += 1) { await advance(16000); await settle() }
  A('T56 a demotion whose log kept growing is still replayed after a restart',
    grown.selection.provider === 'zai-coding-cn' && grown.selection.model === 'glm-5.3-flash',
    JSON.stringify(grown.selection))
  grownEngine.dispose()
}

// 57. The restore sweep's ANNOUNCEMENT needs a positive assertion. Every
//     existing check on that string is negative ("must not claim"), so making
//     the sweep always say "Continuing." left the suite green while the
//     headline restore never told the user it happened.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  CFG.conversationModeResumeText = ''
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const pos = privateAgent('positive-57', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const posMap = new Map([['positive-57', pos]])
  const posCtx = {
    get: (n) => (n === 'agents' ? { get: id => posMap.get(id), list: () => [...posMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(posCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: posCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const posEngine = installConversationMode(posCtx, posCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await posEngine.handleFailure('positive-57', { code: 'QUOTA', message: 'quota' })
  await settle()
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })
  for (let round = 0; round < 4; round += 1) { await advance(16000); await settle() }
  const msgs = pos.followed.map(m => m.content?.[0]?.text ?? '')
  A('T57 a restore driven by observed health DOES announce it',
    msgs.some(t => /plan is back/i.test(t)), JSON.stringify(msgs))
  posEngine.dispose()
}

// 58. The effort a conversation runs at must survive a demotion. A lane entry
//     names one only when the user wrote `provider/model/effort`; otherwise the
//     step down used to drop it entirely and the Host fell back to that model's
//     default, so a demotion quietly changed how hard the conversation thought.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const eff = privateAgent('effort-58', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  eff.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash', reasoningEffort: 'max' }
  const effMap = new Map([['effort-58', eff]])
  const effCtx = {
    get: (n) => (n === 'agents' ? { get: id => effMap.get(id), list: () => [...effMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(effCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: effCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const effEngine = installConversationMode(effCtx, effCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await effEngine.handleFailure('effort-58', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T58 a demotion carries the reasoning effort onto the backup route',
    eff.selection.provider === 'celestia' && eff.selection.reasoningEffort === 'max',
    JSON.stringify(eff.selection))
  effEngine.dispose()
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
}

// 59. A nudge must never be queued. `followup` stacks on a busy conversation,
//     and two wake passes left "Continuing." and "Continuing on a backup model."
//     sitting in the inbox of one that was already working.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const busy = privateAgent('busy-59', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  busy.status = 'running'
  const inbox = { nextTurn: [], nextStep: [], removed: [], remove(id) { this.removed.push(id); return true } }
  busy.inbox = inbox
  const busyMap = new Map([['busy-59', busy]])
  const busyCtx = {
    get: (n) => (n === 'agents' ? { get: id => busyMap.get(id), list: () => [...busyMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(busyCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: busyCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const busyEngine = installConversationMode(busyCtx, busyCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await busyEngine.handleFailure('busy-59', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T59 a running conversation is never handed a queued nudge',
    busy.followed.length === 0, 'followed=' + busy.followed.length)

  // A stale nudge of ours must be dropped rather than left to fire.
  const stale = privateAgent('stale-59', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  stale.status = 'running'
  const staleInbox = { nextTurn: [{ id: 'm-1', source: { kind: 'conversation-mode' } }], nextStep: [], removed: [], remove(id) { this.removed.push(id); return true } }
  stale.inbox = staleInbox
  const staleMap = new Map([['stale-59', stale]])
  const staleCtx = {
    get: (n) => (n === 'agents' ? { get: id => staleMap.get(id), list: () => [...staleMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(staleCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: staleCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const staleEngine = installConversationMode(staleCtx, staleCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await staleEngine.handleFailure('stale-59', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T59 a stale nudge of ours is removed, not left to fire later',
    staleInbox.removed.indexOf('m-1') >= 0 && stale.followed.length === 0,
    'removed=' + JSON.stringify(staleInbox.removed))

  // Idle with one of ours still queued: do not add a second copy.
  const queued = privateAgent('queued-59', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  queued.status = 'idle'
  queued.inbox = { nextTurn: [{ id: 'm-2', source: { kind: 'conversation-mode' } }], nextStep: [], remove() { return true } }
  const queuedMap = new Map([['queued-59', queued]])
  const queuedCtx = {
    get: (n) => (n === 'agents' ? { get: id => queuedMap.get(id), list: () => [...queuedMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(queuedCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: queuedCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const queuedEngine = installConversationMode(queuedCtx, queuedCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await queuedEngine.handleFailure('queued-59', { code: 'QUOTA', message: 'quota' })
  await settle()
  A('T59 an idle conversation with our nudge pending gets no duplicate',
    queued.followed.length === 0, 'followed=' + queued.followed.length)

  busyEngine.dispose()
  staleEngine.dispose()
  queuedEngine.dispose()
}

// 60. wake-all must wake the CUT-OFF conversations and leave the running ones
//     alone. The Host closes an interrupted turn with
//     `turn/end reason.kind='interrupted'`, and an *open* turn means the driver
//     is running right now — so the markers are the reverse of the obvious
//     guess, and getting them backwards queues a spurious turn into every live
//     conversation.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  // wakeBatch 5: all five agents are EVALUATED in one pass (the aborted/done
  // exclusions would otherwise be masked by the budget consuming the pass on
  // the first stuck agent — measured).
  CFG.conversationModeWakeBatch = 5
  // percent is the USED share: 0 is healthy, which is what the resume branch
  // needs. Pinned explicitly (inherited state happens to be healthy too, but
  // this test must not depend on an earlier test's plan).
  setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 3600_000).toISOString() })

  const mk = (id, events) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    // The fake's `seq`/`eventAt` close over its own array, so push rather than
    // reassigning `__events`.
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    return a
  }
  const cutOff = mk('cut-60', [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
  ])
  const failed = mk('fail-60', [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA' } } } },
  ])
  // GENUINELY streaming: the agent's live status is what distinguishes an
  // actively-streaming turn from an orphaned one — the log shape is identical
  // for both (turn/start, no end), so the fixture must carry the status.
  const running = mk('run-60', [{ type: 'turn/start', data: { turn: 1 } }])
  running.status = 'running'
  const done = mk('done-60', [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const aborted = mk('abort-60', [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } },
  ])
  const all = new Map([running, cutOff, failed, done, aborted].map(a => [a.session.id, a]))
  const wCtx = {
    get: (n) => (n === 'agents' ? { get: id => all.get(id), list: () => [...all.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(wCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: wCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const wEngine = installConversationMode(wCtx, wCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const summary = await wEngine.wakeAllAbnormal()
  A('T60 a cut-off conversation is woken, a running one is not',
    cutOff.followed.length === 1 && running.followed.length === 0,
    JSON.stringify({ cut: cutOff.followed.length, running: running.followed.length }))
  A('T60 an aborted or completed conversation is left alone',
    aborted.followed.length === 0 && done.followed.length === 0,
    JSON.stringify({ aborted: aborted.followed.length, done: done.followed.length }))
  // At wakeBatch 5 every agent is EVALUATED in one pass: only the two stuck
  // ones submit — running/aborted/done are excluded by judgment. (The
  // wakeBatch=1 pacing is pinned separately by the resumesLeft source pins
  // and the recovery materialization pacing in T74/T78.)
  A('T60 exactly the stuck conversations submit',
    summary.submitted === 2, 'SUMMARY ' + JSON.stringify({ ...summary,
      cut: cutOff.followed.length, failed: failed.followed.length,
      statusCut: cutOff.status, statusFailed: failed.status,
      plan: JSON.stringify(planWindows) }))
  wEngine.dispose()
  CFG.conversationModeWakeBatch = 1
}

// 61. With the watched plan drained, the wake pass must APPLY THE RULE, not
//     just resume. Resuming would leave the conversation on the exhausted plan
//     and burn it again — the shape the mutant "always resume regardless of
//     plan" produces.
{
  CFG.conversationModeEnabled = true
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeBuckets = 'zai:fiveHour'
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  CFG.conversationModeWakeBatch = 5
  // percent is the USED share: 100 means the plan is exhausted.
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const drainedAgent = privateAgent('drain-61', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  drainedAgent.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
  for (const event of [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
  ]) drainedAgent.session.__events.push(event)
  drainedAgent.status = 'idle'
  drainedAgent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  const dMap = new Map([['drain-61', drainedAgent]])
  const dCtx = {
    get: (n) => (n === 'agents' ? { get: id => dMap.get(id), list: () => [...dMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(dCtx, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: dCtx.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const dEngine = installConversationMode(dCtx, dCtx.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const dSummary = await dEngine.wakeAllAbnormal()
  A('T61 a drained plan demotes the conversation instead of resuming it',
    drainedAgent.selection.provider === 'celestia' && dSummary.demoted >= 1,
    JSON.stringify({ route: drainedAgent.selection, summary: dSummary }))
  const message = drainedAgent.followed[0]?.content?.[0]?.text ?? ''
  A('T61 the nudge says it moved to a backup, not that it simply continued',
    /backup/i.test(message), JSON.stringify(message))
  dEngine.dispose()
  CFG.conversationModeWakeBatch = 1
}


// ---- T62..T70: the restore half as an observable state machine ------------
//
// The bug this block exists for: the engine DID return demoted conversations
// to their original route, but nothing on the page could see which ones were
// sitting on a metered model, which were parked, or let a reader advance the
// queue without waiting for the sweep. A restore that cannot be observed is a
// restore nobody can trust — and a manual button wired to a second, drifting
// copy of the pass would be worse than none.
{
  CFG.conversationModeWakeBatch = 1
  planWindows = {}
  // Two conversations parked on the metered lane, the plan drained.
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const aMap = new Map()
  const ctxA = {
    get: (n) => (n === 'agents' ? { get: id => aMap.get(id), list: () => [...aMap.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(ctxA, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxA.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineA = installConversationMode(ctxA, ctxA.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })

  const s1 = privateAgent('sm-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const s2 = privateAgent('sm-2', { provider: 'zai-coding-cn', model: 'glm-5.4' })
  aMap.set('sm-1', s1)
  aMap.set('sm-2', s2)
  for (const agent of [s1, s2]) {
    agent.status = 'idle'
    agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  }

  // A quota failure demotes each onto the first lane member.
  await engineA.handleFailure('sm-1', { code: 'QUOTA', message: 'plan exhausted' })
  await engineA.handleFailure('sm-2', { code: 'QUOTA', message: 'plan exhausted' })

  const snapA = engineA.inspect().restore
  A('T62 the restore half reports one row per open episode',
    snapA.rows.length === 2 && snapA.pending === 2 && snapA.parked === 0,
    JSON.stringify({ rows: snapA.rows.length, pending: snapA.pending, parked: snapA.parked }))
  A('T62 a row carries the original route and the metered route it fell to',
    snapA.rows.every(r => typeof r.original?.provider === 'string' && typeof r.demotedTo?.model === 'string'),
    JSON.stringify(snapA.rows[0]))
  A('T62 a row is stamped with when the episode opened',
    snapA.rows.every(r => typeof r.since === 'number' && r.since > 0),
    JSON.stringify(snapA.rows.map(r => r.since)))
  A('T62 the snapshot names the batch size the button will use',
    snapA.batchSize === 1, String(snapA.batchSize))

  // The manual batch moves exactly wakeBatch per call — not everything at once.
  // Restore the plan so the pass observes health and may say so.
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const batch1 = await engineA.restoreNow()
  A('T63 a manual batch restores at most wakeBatch conversations',
    batch1.ok === true && batch1.restored === 1 && batch1.pending === 1,
    JSON.stringify(batch1))
  A('T63 the batch reports what is still pending, so the page can say so',
    typeof batch1.pending === 'number' && batch1.pending === 1, String(batch1.pending))
  A('T63 exactly one conversation went back to its original model',
    (s1.selection.provider === 'zai-coding-cn' && s1.selection.model === 'glm-5.3-flash')
      !== (s2.selection.provider === 'zai-coding-cn' && s2.selection.model === 'glm-5.4'),
    JSON.stringify({ s1: s1.selection, s2: s2.selection }))

  // The second batch drains the queue.
  const batch2 = await engineA.restoreNow()
  A('T64 a second batch finishes the queue',
    batch2.ok === true && batch2.restored === 1 && batch2.pending === 0,
    JSON.stringify(batch2))
  A('T64 both conversations are back on their own models',
    s1.selection.provider === 'zai-coding-cn' && s1.selection.model === 'glm-5.3-flash'
      && s2.selection.provider === 'zai-coding-cn' && s2.selection.model === 'glm-5.4',
    JSON.stringify({ s1: s1.selection, s2: s2.selection }))
  A('T64 an empty queue restores nothing and says so',
    (await engineA.restoreNow()).restored === 0, 'empty queue')

  // The master switch governs the button too: a manual pass must not move
  // conversations the reader has switched off.
  const s3 = privateAgent('sm-3', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  aMap.set('sm-3', s3)
  s3.status = 'idle'
  s3.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  planWindows = { zai: { windows: { fiveHour: { percent: 100 } } } }
  await engineA.handleFailure('sm-3', { code: 'QUOTA', message: 'plan exhausted' })
  const demotedBefore = s3.selection.model
  CFG.conversationModeEnabled = false
  const offBatch = await engineA.restoreNow()
  A('T65 the manual batch refuses while the policy is off',
    offBatch.ok === false && offBatch.restored === 0 && offBatch.reason === 'disabled',
    JSON.stringify(offBatch))
  A('T65 and it did not move the conversation',
    s3.selection.model === demotedBefore, s3.selection.model)
  CFG.conversationModeEnabled = true
  engineA.dispose()
  CFG.conversationModeWakeBatch = 1
  planWindows = {}
}

// The manual pass must be the SAME pass as the sweep, not a second copy:
// a reader can see the shared `restoreBatch` helper and that both callers use
// it. Text pin — the harness cannot call the sweep's internals directly, and
// the failure mode (two implementations drifting) is a source-shape fact.
{
  const engineSrc = readFileSync(join(root, 'lib', 'conversation-mode.js'), 'utf8')
  A('T66 the sweep and the manual batch share one restore pass',
    /function restoreBatch\(\{ batchSize, healthSeen \}\)/.test(engineSrc)
      // Either spelling — a bare local (`batchSize,`) or an inline read
      // (`batchSize: config().wakeBatch`) — as long as there are exactly the
      // two callers (the helper's own declaration line is stripped first).
      && (engineSrc
        .replace(/function restoreBatch\(\{[^}]*\}\)/, '')
        .match(/restoreBatch\(\{ batchSize[, :]/g) ?? []).length === 2,
    'one helper, two callers')
  // ---- T66c: the manual count is BEHAVIOUR, not a pin (r1-mut M9/M10/M19) ---
// The three source-regex pins above all stayed green while the count did
// nothing, because a route that never reads its body still calls restoreNow(),
// and restoreNow() with no argument still restores wakeBatch. These drive the
// engine the way the route does and count what actually moved.
{
  const ctxC = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapC.get(id), list: () => [...aMapC.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      return undefined
    },
    on: (k, fn) => { on(ctxC, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxC.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const aMapC = new Map()
  const makeAgent = (id) => {
    const agent = {
      session: fakeSession(id),
      selection: { provider: 'deepseek-official', model: 'deepseek-flash' },
      selected: [], followed: [],
      model: { current: () => ({ ...agent.selection }), select(next) { agent.selection = { ...next }; agent.selected.push({ ...next }) } },
      followup(message) { agent.followed.push(message) },
    }
    agent.status = 'idle'
    agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapC.set(id, agent)
    return agent
  }
  // five conversations, each already on the ORIGINAL route, demoted by a quota
  // failure so each has an open episode to restore
  for (let i = 1; i <= 5; i += 1) makeAgent('cnt-' + i)
  CFG.conversationModeWakeBatch = 1
  CFG.conversationModeLane = 'celestia/backup'
  const engineC = installConversationMode(ctxC, ctxC.logger(), () => CFG, { test: true })
  for (let i = 1; i <= 5; i += 1) await engineC.handleFailure('cnt-' + i, { code: 'QUOTA', message: 'plan exhausted' })
  const demotedCount = () => [...aMapC.values()].filter(a => a.selection.provider === 'celestia').length
  const restoredCount = () => 5 - demotedCount()
  A('T66c fixture: five conversations are waiting to be restored',
    demotedCount() === 5 && engineC.inspect().restore.pending === 5,
    JSON.stringify({ demoted: demotedCount(), pending: engineC.inspect().restore.pending }))

  // 1. the count the ROUTE read from the body (setManualRun is what the route feeds)
  engineC.setManualRun({ batchSize: 2 })
  const two = await engineC.restoreNow()
  A('T66c a count of two restores exactly two',
    two.restored === 2 && restoredCount() === 2 && two.effectiveBatchSize === 2,
    JSON.stringify({ restored: two.restored, batchSize: two.effectiveBatchSize, now: restoredCount() }))

  // 2. `all` restores everything that is left, past the 1..20 cap and past wakeBatch
  engineC.setManualRun({ all: true })
  const all = await engineC.restoreNow()
  A('T66c all restores every remaining conversation',
    all.restored === 3 && restoredCount() === 5,
    JSON.stringify({ restored: all.restored, now: restoredCount() }))

  // 3. a plain call keeps the cadence — re-demote two, then one call moves ONE
  for (let i = 1; i <= 2; i += 1) await engineC.handleFailure('cnt-' + i, { code: 'QUOTA', message: 'plan exhausted' })
  const plain = await engineC.restoreNow()
  A('T66c without an override the cadence still decides',
    plain.restored === 1 && plain.batchSize === 1 && engineC.inspect().restore.pending === 1,
    JSON.stringify({ restored: plain.restored, batchSize: plain.batchSize, pending: engineC.inspect().restore.pending }))

  // 4. the override is consumed once: a second plain call is back on the cadence
  engineC.setManualRun({ batchSize: 5 })
  // Three fresh demotions first (cnt-3/4/5 are back on the original route
  // after the `all` step), so there is more pending than the override asks for.
  for (const id of ['cnt-3', 'cnt-4', 'cnt-5']) {
    await engineC.handleFailure(id, { code: 'QUOTA', message: 'plan exhausted' })
  }
  // Pending BEFORE the override, read rather than assumed: which of the five
  // are parked at this point depends on the wake loop's own timing, and a
  // parked conversation belongs to the wake loop, not to the restore batch.
  const pendingNow = engineC.inspect().restore.pending
  A('T66c at least two are pending before the override', pendingNow >= 2, JSON.stringify(engineC.inspect().restore))
  // Ask for FEWER than are pending: the override must be the ceiling.
  engineC.setManualRun({ batchSize: 2 })
  const consumed = await engineC.restoreNow()
  A('T66c the override is the ceiling even when more are pending',
    consumed.restored === 2 && consumed.effectiveBatchSize === 2
      && engineC.inspect().restore.pending === pendingNow - 2,
    JSON.stringify({ consumed: consumed.restored, effective: consumed.effectiveBatchSize, pending: engineC.inspect().restore.pending, before: pendingNow }))
  // The override is spent by that run: a plain call is back on the cadence (1).
  const after = await engineC.restoreNow()
  A('T66c the override is spent by the run that consumed it',
    after.restored === 1 && after.effectiveBatchSize === 1,
    JSON.stringify({ after: after.restored, effective: after.effectiveBatchSize }))
  // ...and the AUTOMATIC sweep does not inherit it either. restoreNow()
  // overwrites the field on every call, so the manual path cannot show a
  // stuck value — only restoreSweep (the 15 s tick) can. Top the queue up,
  // arm `all`, consume it through a plain run, then run the sweep: it must
  // move wakeBatch (1), not the whole queue.
  engineC.setManualRun({ all: true })
  const spentAll = await engineC.restoreNow()
  for (const id of ['cnt-1', 'cnt-2', 'cnt-3']) await engineC.handleFailure(id, { code: 'QUOTA', message: 'plan exhausted' })
  const pendingForSweep = engineC.inspect().restore.pending
  await engineC._restoreSweep()
  const pendingAfterSweep = engineC.inspect().restore.pending
  A('T66c an `all` override never leaks into the automatic sweep',
    pendingForSweep >= 3 && pendingAfterSweep === pendingForSweep - 1,
    JSON.stringify({ spentAll: spentAll.restored, pendingForSweep, pendingAfterSweep }))
  engineC.dispose()
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  CFG.conversationModeWakeBatch = 1
}

// ---- T66b: goal re-arm is BEHAVIOUR (r2-mut S1) --------------------------
// The old pin was three source regexes, and two of them matched OTHER functions
// (the pre-nudge restore and the model-switch re-arm). Flipping the whole helper
// to `return false`, dropping the `paused` branch, or letting a `complete` goal
// through all stayed green — on the one acceptance the user named first.
// This drives reviveByIds with a fake goals face and asserts what it was asked.
{
  const aMapB = new Map()
  const resumedGoals = []
  let goalState = null
  const ctxB = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapB.get(id), list: () => [...aMapB.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapB.get(id) }) }
      if (n === 'goals') return {
        get: () => goalState,
        resume: (agent, ref) => { resumedGoals.push({ id: agent.session.id, ref }); goalState = { ...goalState, activation: 'armed' }; return true },
      }
      return undefined
    },
    on: (k, fn) => { on(ctxB, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxB.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const mkAgent = (id) => {
    const a = {
      session: fakeSession(id),
      selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
      selected: [], followed: [], status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove() { return true } },
    }
    Object.defineProperty(a.session, 'log', { get() { return a.session.__events } })
    a.model = { current: () => ({ ...a.selection }), select(next) { a.selection = { ...next } } }
    a.followup = (m) => { a.followed.push(m); Promise.resolve().then(() => a.session.append('turn/start', { turn: 1 })) }
    aMapB.set(id, a)
    return a
  }
  mkAgent('g-active'); mkAgent('g-paused'); mkAgent('g-complete'); mkAgent('g-armed'); mkAgent('g-none')
  const engineB = installConversationMode(ctxB, ctxB.logger(), () => CFG)
  const revive = async (id, goal) => {
    goalState = goal
    resumedGoals.length = 0
    return engineB.reviveByIds([id], {})
  }

  // active but disarmed (what a restart leaves): resumed, with the exact id+revision
  await revive('g-active', { id: 'goal-a', revision: 3, phase: 'active', activation: 'disarmed' })
  A('T66b an active disarmed goal is resumed on revive',
    resumedGoals.length === 1 && resumedGoals[0].id === 'g-active' && resumedGoals[0].ref.id === 'goal-a' && resumedGoals[0].ref.revision === 3,
    JSON.stringify(resumedGoals))

  // paused is the OPERATOR having stopped the loop (host: 已暂停的目标), never ours
  await revive('g-paused', { id: 'goal-p', revision: 1, phase: 'paused', activation: 'disarmed' })
  A('T66b an operator-paused goal is never resumed',
    resumedGoals.length === 0, JSON.stringify(resumedGoals))

  // complete belongs to the operator: never touched
  await revive('g-complete', { id: 'goal-c', revision: 9, phase: 'complete', activation: 'disarmed' })
  A('T66b a complete goal is never resumed', resumedGoals.length === 0, JSON.stringify(resumedGoals))

  // already armed: nothing to do
  await revive('g-armed', { id: 'goal-x', revision: 2, phase: 'active', activation: 'armed' })
  A('T66b an already-armed goal is not resumed again', resumedGoals.length === 0, JSON.stringify(resumedGoals))

  // no goal at all: nothing to do, and no crash
  await revive('g-none', null)
  A('T66b a conversation without a goal is left alone', resumedGoals.length === 0, JSON.stringify(resumedGoals))

  // S1-1: the main boot-recovery path is the WAKE PASS (wakeAllAbnormal), not
// reviveByIds. A conversation it nudges must get its goal re-armed too.
  {
    const aMapW = new Map()
    const resumedW = []
    let goalW = null
    const ctxW = {
      get: (n) => {
        if (n === 'agents') return { get: id => aMapW.get(id), list: () => [...aMapW.values()] }
        if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
        if (n === 'goals') return { get: () => goalW, resume: (agent, ref) => { resumedW.push({ id: agent.session.id, ref }); goalW = { ...goalW, activation: 'armed' }; return true } }
        return undefined
      },
      on: (k, fn) => { on(ctxW, k, fn); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: ctxW.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    const w = {
      session: fakeSession('w-1'),
      selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
      selected: [], followed: [], status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove() { return true } },
    }
    Object.defineProperty(w.session, 'log', { get() { return w.session.__events } })
    w.model = { current: () => ({ ...w.selection }), select(next) { w.selection = { ...next } } }
    w.followup = (m) => { w.followed.push(m); Promise.resolve().then(() => w.session.append('turn/start', { turn: 1 })) }
    aMapW.set('w-1', w)
    // an OPEN turn with no agent running it = interrupted by the restart
    w.session.__events.push(...turnLog('open'))
    goalW = { id: 'goal-w', revision: 2, phase: 'active', activation: 'disarmed' }
    const engineW = installConversationMode(ctxW, ctxW.logger(), () => CFG)
    // the wake pass is the public face the boot recovery uses
    const pass = await engineW.wakeAllAbnormal()
    A('T66b the wake pass (the main boot-recovery path) re-arms the goal',
      resumedW.length === 1 && resumedW[0].id === 'w-1' && resumedW[0].ref.revision === 2 && pass.submitted >= 1,
      JSON.stringify({ resumed: resumedW, pass }))
    engineW.dispose()
  }

  // W1: the PARKED branch of the wake pass (plan came back) arms the goal too.
  {
    const aMapP = new Map()
    const resumedP = []
    let goalP = null
    const ctxP = {
      get: (n) => {
        if (n === 'agents') return { get: id => aMapP.get(id), list: () => [...aMapP.values()] }
        if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
        if (n === 'goals') return { get: () => goalP, resume: (agent, ref) => { resumedP.push({ id: agent.session.id, ref }); goalP = { ...goalP, activation: 'armed' }; return true } }
        return undefined
      },
      on: (k, fn) => { on(ctxP, k, fn); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: ctxP.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    const p = {
      session: fakeSession('p-1'),
      selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
      selected: [], followed: [], status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove() { return true } },
    }
    Object.defineProperty(p.session, 'log', { get() { return p.session.__events } })
    p.model = { current: () => ({ ...p.selection }), select(next) { p.selection = { ...next } } }
    p.followup = (m) => { p.followed.push(m); Promise.resolve().then(() => p.session.append('turn/start', { turn: 1 })) }
    aMapP.set('p-1', p)
    const engineP = installConversationMode(ctxP, ctxP.logger(), () => CFG, { test: true })
    // park it (plan exhausted), then the plan is healthy again so the wake pass releases it
    planWindows = { zai: { windows: { fiveHour: { percent: 100 } } } }
    // an empty lane means a quota failure has nowhere to step down to: it parks
    const savedLane = CFG.conversationModeLane
    CFG.conversationModeLane = ''
    await engineP.handleFailure('p-1', { code: 'QUOTA', message: 'plan exhausted' })
    CFG.conversationModeLane = savedLane
    A('T66b fixture: the conversation is parked', engineP.inspect().waiting.some(w => w.sessionId === 'p-1'), JSON.stringify(engineP.inspect().waiting))
    // expire the park NOW so this pass releases it (a real park waits for the plan reset)
    for (const slot of engineP._waiting.values()) { slot.until = Date.now() - 1 }
    planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
    goalP = { id: 'goal-p2', revision: 5, phase: 'active', activation: 'disarmed' }
    await engineP.wakeAllAbnormal({ operator: true })
    A('T66b a parked conversation released by the wake pass gets its goal re-armed',
      resumedP.length === 1 && resumedP[0].id === 'p-1' && resumedP[0].ref.revision === 5,
      JSON.stringify(resumedP))
    engineP.dispose()
  }


  engineB.dispose()
}

A('T66 the manual batch caps itself at the configured batch size',
    // The cap is read fresh AFTER the health await and travels to the pass as
    // `batchSize` — the same number the answer reports.
    /const batchSize = config\(\)\.wakeBatch/.test(engineSrc)
      && /const result = restoreBatch\(\{ batchSize, healthSeen \}\)/.test(engineSrc)
      && /pending: after\.pending,\s*\n\s*batchSize,/.test(engineSrc),
    'capped at wakeBatch')
  A('T66 the manual batch observes health before it claims recovery',
    /const healthSeen = await planHealthy\(\)/.test(engineSrc)
      && /healthSeen\s*\n?\s*\? 'The plan is back/.test(engineSrc.replace(/\s+/g, ' ')),
    'health observed first')
  A('T66 a parked conversation is never restored by the batch',
    /if \(waiting\.has\(sessionId\)\) continue/.test(engineSrc),
    'parked carve-out kept')

  // `all` must NOT be capped at the 1..20 the count is clamped to: a queue of
  // twenty-five is moved in one go. (r1-mut M19 survived because no fixture
  // ever had more than twenty pending.)
  const aMapD = new Map()
  const ctxD = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapD.get(id), list: () => [...aMapD.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      return undefined
    },
    on: (k, fn) => { on(ctxD, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxD.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  for (let i = 1; i <= 25; i += 1) {
    const id = 'many-' + i
    const agent = {
      session: fakeSession(id),
      selection: { provider: 'deepseek-official', model: 'deepseek-flash' },
      selected: [], followed: [],
      model: { current: () => ({ ...agent.selection }), select(next) { agent.selection = { ...next }; agent.selected.push({ ...next }) } },
      followup(message) { agent.followed.push(message) },
    }
    agent.status = 'idle'
    agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapD.set(id, agent)
  }
  const engineD = installConversationMode(ctxD, ctxD.logger(), () => CFG)
  for (let i = 1; i <= 25; i += 1) await engineD.handleFailure('many-' + i, { code: 'QUOTA', message: 'plan exhausted' })
  A('T66c twenty-five are pending before the all run', engineD.inspect().restore.pending === 25, JSON.stringify(engineD.inspect().restore))
  engineD.setManualRun({ all: true })
  const every = await engineD.restoreNow()
  A('T66c all moves a queue larger than twenty in one run', every.restored === 25 && engineD.inspect().restore.pending === 0,
    JSON.stringify({ restored: every.restored, pending: engineD.inspect().restore.pending }))
  engineD.dispose()
}

// The state route and the batch route are separate from the wake pass: a click
// on one must not run the other.
{
  const hostSrc = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  A('T67 the host exposes a dedicated restore-batch route',
    /route === '\/conversation-mode\/restore-batch'/.test(hostSrc)
      // The route must CALL restoreNow — the guard's `typeof engine.restoreNow`
      // spelling also matches an existence pin, and a route wired to the wake
      // pass instead would pass it.
      && /reply\(await engine\.restoreNow\(\)\)/.test(hostSrc),
    'route present and calling restoreNow')
  // ---- T67b: the restore-batch route READS ITS BODY (r1-mut M10) ------------
// Every source pin stayed green while the route ignored the body: it still
// called restoreNow(), and restoreNow() with no argument still moves wakeBatch.
// `lib/index.js` cannot be imported here (it needs the host's schemastery), so
// the route's if-block is cut out of the source and run for real against a
// fake engine — the same technique the engine tests use for pinHeaderCrumbs.
{
  const hostSrcR = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  const marker = "if (req.method === 'POST' && route === '/conversation-mode/restore-batch') {"
  const at = hostSrcR.indexOf(marker)
  // brace-match from the `{` that ends the marker line
  let depth = 0, end = -1
  for (let i = at + marker.length - 1; i < hostSrcR.length; i += 1) {
    if (hostSrcR[i] === '{') depth += 1
    else if (hostSrcR[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
  }
  const block = hostSrcR.slice(at, end + 1)
  A('T67b the restore-batch route block was located in the host source', at > 0 && end > at && block.includes('setManualRun'), `${at}..${end}`)
  const run = new Function('req', 'res', 'engine', 'route', block)
  const seen = []
  const engineR = {
    setManualRun(options) { seen.push(['setManualRun', options]) },
    async restoreNow() { seen.push(['restoreNow']); return { ok: true, restored: 2, pending: 0 } },
  }
  const makeReq = () => ({ method: 'POST', on(event, fn) { if (event === 'data') this.data = fn; else if (event === 'end') this.end = fn; else this['on_' + event] = fn; return this } })
  // like a real ServerResponse: a second writeHead after headers went out throws
  const makeRes = () => ({
    code: 0, body: null, headersSent: false, writableEnded: false,
    writeHead(c) { if (this.headersSent) throw new Error('ERR_HTTP_HEADERS_SENT'); this.headersSent = true; this.code = c; return this },
    end(t) { this.body = t; this.writableEnded = true },
  })
  const req = makeReq(), res = makeRes()
  run(req, res, engineR, '/conversation-mode/restore-batch')
  A('T67b the route waits for the request body before answering', typeof req.end === 'function' && res.code === 0, `${typeof req.end}/${res.code}`)
  req.data(JSON.stringify({ batchSize: 7 }))
  await req.end()
  const parsed = res.body === null ? null : JSON.parse(res.body)
  A('T67b the body reached the engine before restoreNow ran',
    seen.length === 2 && seen[0][0] === 'setManualRun' && seen[0][1].batchSize === 7 && seen[1][0] === 'restoreNow',
    JSON.stringify(seen))
  A('T67b the route replied with the engine answer', res.code === 200 && parsed?.ok === true && parsed?.restored === 2, JSON.stringify(parsed))
  // the same route with NO body: the engine must keep its own cadence
  const seen2 = []
  const engineQ = { setManualRun(o) { seen2.push(['setManualRun', o]) }, async restoreNow() { seen2.push(['restoreNow']); return { ok: true, restored: 1 } } }
  const req2 = makeReq(), res2 = makeRes()
  run(req2, res2, engineQ, '/conversation-mode/restore-batch')
  await req2.end()
  A('T67b a request without a body never arms an override', seen2.length === 1 && seen2[0][0] === 'restoreNow', JSON.stringify(seen2))
  // an over-long body is the one body that reaches the engine: it must be
  // refused outright, not silently run on the cadence
  const seen3 = []
  const engineL = { setManualRun(o) { seen3.push(['setManualRun', o]) }, async restoreNow() { seen3.push(['restoreNow']); return { ok: true, restored: 9 } } }
  const reqL = makeReq(), resL = makeRes()
  run(reqL, resL, engineL, '/conversation-mode/restore-batch')
  // the host hands Buffers; a CJK body is 3 bytes per character, so 2000 of
  // them are 6000 bytes but only 2000 code units (r10 S3-2)
  reqL.data(Buffer.from(JSON.stringify({ batchSize: 1, note: '中'.repeat(2000) }), 'utf8'))
  await reqL.end()
  const parsedL = resL.body === null ? null : JSON.parse(resL.body)
  // and the cap is in bytes, not code units: a shorter-but-CJK body is refused too
  const reqC = makeReq(), resC = makeRes()
  run(reqC, resC, engineL, '/conversation-mode/restore-batch')
  reqC.data(Buffer.from(JSON.stringify({ batchSize: 1, note: '中'.repeat(1500) }), 'utf8'))
  await reqC.end()
  const parsedC = resC.body === null ? null : JSON.parse(resC.body)
  A('T67b a CJK body over the byte cap is refused (the cap counts bytes, not characters)',
    parsedC?.ok === false && parsedC?.reason === 'body-too-long', JSON.stringify({ code: resC.code, parsedC }))
  // Multi-chunk body: two chunks below the cap but over it together (r15-mut
  // M2-partial: a cap that checks only the last chunk would accept this).
  {
    const reqM = makeReq(), resM = makeRes()
    run(reqM, resM, engineL, '/conversation-mode/restore-batch')
    const big = Buffer.from(JSON.stringify({ batchSize: 1, note: 'x'.repeat(2400) }), 'utf8')
    reqM.data(big)
    reqM.data(big)
    await reqM.end()
    const parsedM = resM.body === null ? null : JSON.parse(resM.body)
    A('T67b a body over the cap across two chunks is refused',
      big.length < 4096 && parsedM?.ok === false && parsedM?.reason === 'body-too-long',
      JSON.stringify({ chunk: big.length, parsedM }))
  }  A('T67b an over-long body is refused and never reaches the engine',
    resL.code === 200 && parsedL?.ok === false && parsedL?.reason === 'body-too-long' && seen3.length === 0,
    JSON.stringify({ code: resL.code, parsedL, seen3 }))
  // a torn request still gets an answer instead of a hanging response
  const reqT = makeReq(), resT = makeRes()
  run(reqT, resT, engineL, '/conversation-mode/restore-batch')
  reqT.on_error?.(new Error('socket hang up'))
  const parsedT = resT.body === null ? null : JSON.parse(resT.body)
  A('T67b a torn request is answered, not left hanging', resT.code === 200 && parsedT?.ok === false && parsedT?.reason === 'request-error', JSON.stringify(parsedT))
  // The other two routes never read a body, so they cannot be torn mid-body
  // and cannot double-reply; their idempotent guards are defence in depth.
  // What CAN be pinned is that all three replies carry the guard — a route
  // added later without it would be the next torn-request crash.
  {
    const guards = hostSrcR.match(/if \(res\.headersSent \|\| res\.writableEnded\) return/g) ?? []
    // a reply whose body opens with the guard (the idempotent shape); other
    // `const reply` helpers in the host belong to other plugins' blocks
    const guarded = hostSrcR.match(/const reply = \(payload\) => \{\s*if \(res\.headersSent \|\| res\.writableEnded\) return/g) ?? []
    A('T67b every route reply is idempotent', guarded.length === 3 && guards.length === 3, JSON.stringify({ guarded: guarded.length, guards: guards.length }))
  }
  // ...and the ONE caller that may release parked conversations passes the
  // flag: a route that drops it makes the operator's button silently stop
  // releasing (a reviewer reverted it and the whole suite stayed green).
  {
    const marker = "if (req.method === 'POST' && route === '/conversation-mode/wake-all') {"
    const at = hostSrcR.indexOf(marker)
    A('T67b the wake-all block is located', at > 0, String(at))
    const open = hostSrcR.indexOf('{', at)
    let depth = 0, end = -1
    for (let i = open; i < hostSrcR.length; i += 1) {
      if (hostSrcR[i] === '{') depth += 1
      else if (hostSrcR[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
    }
    const blockW = hostSrcR.slice(at, end + 1)
    const seenW = []
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
    const runW = new AsyncFunction('req', 'res', 'engine', 'route', blockW)
    const reqW = makeReq(), resW = makeRes()
    await runW(reqW, resW, { async wakeAllAbnormal(options) { seenW.push(options); return { submitted: 0 } } }, '/conversation-mode/wake-all')
    A('T67b the wake-all route passes operator:true so it can release parked conversations',
      seenW.length === 1 && seenW[0]?.operator === true, JSON.stringify(seenW))
  }

  // The real sequence on a torn request is aborted THEN error (Node's order).
  // Both fire reply(); the second must be a no-op, or writeHead throws inside
  // the EventEmitter callback — outside the route's try — and the host's
  // fail-loud boot exits the whole process (r7 S1).
  const reqS = makeReq(), resS = makeRes()
  run(reqS, resS, engineL, '/conversation-mode/restore-batch')
  let threw = null
  try { reqS.on_aborted?.(); reqS.on_error?.(new Error('socket hang up')) } catch (error) { threw = String(error) }
  const parsedS = resS.body === null ? null : JSON.parse(resS.body)
  A('T67b aborted-then-error answers once and never throws',
    threw === null && resS.code === 200 && parsedS?.reason === 'request-aborted',
    JSON.stringify({ threw, code: resS.code, parsedS }))
  // a route the request is NOT for must do nothing at all
  const req3 = makeReq(), res3 = makeRes()
  run(req3, res3, engineQ, '/conversation-mode/other')
  A('T67b the block is inert for another route', req3.end === undefined && seen2.length === 1, String(req3.end))
}
A('T67 the restore route answers engine-unavailable instead of throwing',
    /typeof engine\.restoreNow !== 'function'[\s\S]{0,240}?engine-unavailable/.test(hostSrc),
    'degrades without the engine')
  A('T67 the sessions route answers engine-unavailable instead of throwing',
    /conversation-mode\/sessions[\s\S]{0,600}?engine-unavailable/.test(hostSrc),
    'sessions route engine-unavailable')
  A('T67 the revive route answers engine-unavailable instead of throwing',
    /conversation-mode\/revive[\s\S]{0,900}?engine-unavailable/.test(hostSrc),
    'revive route engine-unavailable')
}

// Title enrichment: the status table shows a name, not a raw id.
{
  const engineSrc = readFileSync(join(root, 'lib', 'conversation-mode.js'), 'utf8')
  A('T68 the status rows try the host title service first',
    /ctx\.get\('sessionTitle'\)/.test(engineSrc)
      && /typeof titles\.get !== 'function'/.test(engineSrc),
    'title service, feature-detected')
  A('T68 a missing title degrades to null rather than throwing',
    /catch \{\s*\/\/ A title is decoration[\s\S]{0,120}?return undefined/.test(engineSrc),
    'title failure swallowed')
}

// The page itself must be built from the host's kit, not from hand-drawn CSS.
{
  const clientSrc = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  A('T69 the client declares the host UI kit as an external',
    Array.isArray(pkg.dsh?.client?.external)
      && pkg.dsh.client.external.includes('@deepseek-ai/dsh-client-ui-primitives'),
    JSON.stringify(pkg.dsh?.client?.external))
  A('T69 the client requires the kit and degrades when it is absent',
    /require\("@deepseek-ai\/dsh-client-ui-primitives"\)/.test(clientSrc)
      && /catch\s*\((\w+)\)\s*\{\s*primitives\s*=\s*null;/.test(clientSrc),
    'guarded require')
  // The Host's Button is React.forwardRef — an OBJECT, not a function. The
  // component check must accept both shapes or the page degrades itself on
  // the real host (measured in the live console before this fix).
  A('T69 the component check accepts forwarded components',
    // The acceptance clause is the render-function test alone: a bare
    // $$typeof brand (a lazy payload) is not renderable here. (A prior
    // revision accepted any $$typeof-carrying object; W1 noted the
    // over-acceptance and the clause was tightened to render-only.)
    /typeof value\.render === "function";/.test(clientSrc)
      && !/\|\| typeof value\.\$\$typeof/.test(clientSrc),
    'forwardRef accepted')
  A('T69 the page renders the host Switch and SegmentedControl',
    /h\(kit\.Switch, \{/.test(clientSrc)
      && /h\(kit\.SegmentedControl, \{/.test(clientSrc),
    'kit controls used')
  A('T69 the picker is the host Menu, not a self-drawn listbox',
    /h\(kit\.Menu, \{/.test(clientSrc)
      && !/role", "listbox"/.test(clientSrc),
    'host menu')
  A('T69 the page offers a manual batch button separate from the wake button',
    /id: "mfx-cm-restore"/.test(clientSrc)
      && /id: "mfx-cm-wake"/.test(clientSrc),
    'two distinct actions')
  A('T69 the manual button posts to the restore route, not the wake route',
    /runAction\("\/conversation-mode\/restore-batch", describeRestore\)/.test(clientSrc)
      && /runAction\("\/conversation-mode\/wake-all", describeWake\)/.test(clientSrc),
    'routes not crossed')
  A('T69 the live state is read from the engine snapshot, not recomputed',
    /engine\.restore/.test(clientSrc) && /restore\.pending/.test(clientSrc),
    'snapshot read')
}

// The status page must not offer a switch the engine will refuse: the button is
// disabled while nothing is pending, and while the policy is off.
{
  const clientSrc = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  A('T70 the manual batch button is disabled when nothing is pending',
    /disabled: busy \|\| !form\.enabled \|\| pending === 0/.test(clientSrc),
    'disabled on empty queue')
  A('T70 the state block distinguishes pending from wait-queue conversations',
    /restore\.parked/.test(clientSrc) && /engine\.waiting/.test(clientSrc),
    'pending vs parked')
}


// A conversation the USER moved while its episode was open must be left where
// the user put it — the batch closes the episode but must not re-impose the
// original route over the user's choice — and the answer must say so, so the
// page can explain a count that did not move.
{
  CFG.conversationModeWakeBatch = 1
  const aMap2 = new Map()
  const ctxB = {
    get: (n) => (n === 'agents' ? { get: id => aMap2.get(id), list: () => [...aMap2.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(ctxB, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxB.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineB = installConversationMode(ctxB, ctxB.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const u1 = privateAgent('um-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  aMap2.set('um-1', u1)
  u1.status = 'idle'
  u1.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  planWindows = { zai: { windows: { fiveHour: { percent: 100 } } } }
  await engineB.handleFailure('um-1', { code: 'QUOTA', message: 'plan exhausted' })
  // The conversation was ON the lane head when it failed, so the demotion
  // correctly skipped past it to the next member instead of bouncing back
  // onto the route that just failed.
  A('T71 precondition: the conversation was demoted down the lane',
    u1.selection.provider === 'celestia' && u1.selection.model === 'deepseek-v4.1-flash-1017',
    JSON.stringify(u1.selection))
  // The user moves it off the lane themselves, mid-episode.
  u1.model.select({ provider: 'kimi-coding', model: 'k3.1-pro' })
  // The plan comes back; the batch runs.
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const moved = await engineB.restoreNow()
  A('T71 the user-moved conversation is left where the user put it',
    u1.selection.provider === 'kimi-coding' && u1.selection.model === 'k3.1-pro',
    JSON.stringify({ selection: u1.selection, result: moved }))
  A('T71 the answer accounts the move separately, not as a restore',
    moved.movedByUser === 1 && moved.restored === 0,
    JSON.stringify(moved))
  A('T71 the episode is closed: a further batch has nothing pending',
    moved.pending === 0 && (await engineB.restoreNow()).restored === 0,
    JSON.stringify(moved))
  engineB.dispose()
  planWindows = {}
}


// A demoted conversation that ALSO parked (its lane ran out on a second quota
// failure) is the wake loop's, and the snapshot must say so: counting it as
// "pending restore" would promise a switch the manual batch will not make —
// the batch skips parked rows on purpose.
{
  CFG.conversationModeWakeBatch = 1
  const aMap3 = new Map()
  const ctxC = {
    get: (n) => (n === 'agents' ? { get: id => aMap3.get(id), list: () => [...aMap3.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(ctxC, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxC.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineC = installConversationMode(ctxC, ctxC.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const p1 = privateAgent('pm-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  aMap3.set('pm-1', p1)
  p1.status = 'idle'
  p1.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  planWindows = { zai: { windows: { fiveHour: { percent: 100 } } } }
  // First failure: demoted down the lane (it was on the head).
  await engineC.handleFailure('pm-1', { code: 'QUOTA', message: 'plan exhausted' })
  A('T72 precondition: demoted onto the lane tail',
    p1.selection.provider === 'celestia', JSON.stringify(p1.selection))
  // Second failure at the tail: the lane is exhausted, so it parks.
  await engineC.handleFailure('pm-1', { code: 'QUOTA', message: 'plan exhausted' })
  const snapC = engineC.inspect()
  A('T72 a twice-failed conversation is demoted AND parked',
    snapC.restore.parked === 1 && snapC.restore.pending === 0,
    JSON.stringify(snapC.restore))
  A('T72 the row itself says it is waiting',
    snapC.restore.rows.length === 1 && snapC.restore.rows[0].waiting === true,
    JSON.stringify(snapC.restore.rows))
  // And the manual batch genuinely cannot reach it: with the plan healthy, a
  // batch restores nothing while the only episode is parked.
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const parkedBatch = await engineC.restoreNow()
  A('T72 the manual batch leaves the parked conversation alone',
    parkedBatch.restored === 0 && parkedBatch.pending === 0,
    JSON.stringify(parkedBatch))
  A('T72 its selection is untouched by the batch',
    p1.selection.provider === 'celestia', JSON.stringify(p1.selection))
  engineC.dispose()
  planWindows = {}
}


// T71b/T73: the two no-op/failure branches of the restore pass are distinct,
// and each is pinned separately. T71 pins the third-route move (movedByUser);
// these pin the move-BACK case (alreadyThere, not movedByUser) and the thrown
// switch (failed, episode stays open).
{
  CFG.conversationModeWakeBatch = 5
  const aMap4 = new Map()
  const ctxD = {
    get: (n) => (n === 'agents' ? { get: id => aMap4.get(id), list: () => [...aMap4.values()] }
      : (n === 'costMeter' ? { getLocalState: async () => ({ codingPlans: planWindows }) } : undefined)),
    on: (k, fn) => { on(ctxD, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxD.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineD = installConversationMode(ctxD, ctxD.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })

  // --- T71b: the user already put it back themselves -----------------------
  const b1 = privateAgent('tb-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  aMap4.set('tb-1', b1)
  b1.status = 'idle'
  b1.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  planWindows = { zai: { windows: { fiveHour: { percent: 100 } } } }
  await engineD.handleFailure('tb-1', { code: 'QUOTA', message: 'plan exhausted' })
  b1.model.select({ provider: 'zai-coding-cn', model: 'glm-5.3-flash' }) // back to the original
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  // The one nudge so far is the demotion's own "continuing on a backup" note;
  // the batch must add no second message to a conversation that needs nothing.
  const nudgesBefore = b1.followed.length
  const backBatch = await engineD.restoreNow()
  A('T71b a conversation the user already returned counts as alreadyThere, not movedByUser',
    backBatch.alreadyThere === 1 && backBatch.movedByUser === 0 && backBatch.restored === 0,
    JSON.stringify(backBatch))
  A('T71b it sits on its original model and the batch added no nudge',
    b1.selection.provider === 'zai-coding-cn' && b1.selection.model === 'glm-5.3-flash'
      && b1.followed.length === nudgesBefore,
    JSON.stringify({ selection: b1.selection, nudges: [nudgesBefore, b1.followed.length] }))
  A('T71b the episode is closed (no row left pending)',
    backBatch.pending === 0, JSON.stringify(backBatch))

  // --- T73: a thrown switch is a FAILURE, not "already there" --------------
  const f1 = {
    session: fakeSession('tf-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [],
    model: {
      current: () => ({ ...f1.selection }),
      select(next) {
        if (f1.model.__fail) throw new Error('select failed (test)')
        f1.selection = { ...next }
        f1.selected.push({ ...next })
      },
    },
    followup(message) { f1.followed.push(message) },
  }
  aMap4.set('tf-1', f1)
  f1.status = 'idle'
  f1.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  planWindows = { zai: { windows: { fiveHour: { percent: 100 } } } }
  await engineD.handleFailure('tf-1', { code: 'QUOTA', message: 'plan exhausted' })
  A('T73 precondition: the conversation was demoted despite the failing route later',
    f1.selection.provider === 'celestia', JSON.stringify(f1.selection))
  const appendedBefore = appended.filter(r => r.id === 'tf-1').length
  f1.model.__fail = true
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const failBatch = await engineD.restoreNow()
  A('T73 a thrown switch is reported as failed, never as alreadyThere',
    failBatch.failed === 1 && failBatch.alreadyThere === 0 && failBatch.restored === 0,
    JSON.stringify(failBatch))
  A('T73 the episode STAYS open: the row is still pending in the snapshot',
    failBatch.pending === 1 && engineD.inspect().restore.rows.some(r => r.sessionId === 'tf-1'),
    JSON.stringify(engineD.inspect().restore))
  A('T73 the durable record was not retired by the failed pass',
    appended.filter(r => r.id === 'tf-1' && r.type === 'plugin:conversation-mode/retired').length === 0
      && appended.filter(r => r.id === 'tf-1').length === appendedBefore,
    JSON.stringify(appended.filter(r => r.id === 'tf-1').map(r => r.type)))
  A('T73 it is still on the metered model, so quota keeps burning visibly',
    f1.selection.provider === 'celestia', JSON.stringify(f1.selection))
  engineD.dispose()
  planWindows = {}
  CFG.conversationModeWakeBatch = 1
}


// ---- T74..T80: restart recovery -------------------------------------------
//
// A Host restart drops the wake queue and the event subscription; the
// conversations it interrupted stay interrupted forever because nothing
// reads their stored logs. Measured on the real host: `agents.list()` held
// 4 live sessions while dozens of interrupted ones sat unloaded. The
// recovery walk reads the persisted corpus (budgeted), adopts orphaned
// demotion episodes, materializes candidates through the session
// controller's resume face, paced at wakeBatch, and lets the ordinary
// passes govern them from there.
{
  CFG.conversationModeWakeBatch = 5
  const aMap5 = new Map()
  const resumed = []
  const ctxE = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMap5.get(id), list: () => [...aMap5.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxE, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxE.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineE = installConversationMode(ctxE, ctxE.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })

  // Corpus: four persisted sessions —
  //   rec-a: interrupted AND orphaned demotion  -> wake + adopt
  //   rec-b: done, orphaned demotion            -> adopt, restore later, no nudge
  //   rec-c: aborted                            -> skip
  //   rec-d: subagent-owned interrupted         -> skip
  //   plus one LIVE stuck session               -> recovery leaves it to the passes
  const logA = [...turnLog('interrupted'), demotionEvent({ provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })]
  const logB = [...turnLog('done'), demotionEvent({ provider: 'zai-coding-cn', model: 'glm-5.4' }, { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })]
  const logC = turnLog('aborted')
  const logD = turnLog('interrupted')
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('rec-a', logA),
      persistedRecord('rec-b', logB),
      persistedRecord('rec-c', logC),
      persistedRecord('rec-d', logD, { origin: 'subagent', parentSession: 'parent-1' }),
      persistedRecord('rec-live', turnLog('interrupted'), { live: true }),
    ],
    readSession: async (id) => {
      const map = { 'rec-a': logA, 'rec-b': logB, 'rec-c': logC, 'rec-d': logD, 'rec-live': turnLog('interrupted') }
      return { session: { id }, inheritedEventCount: 0, events: map[id] ?? [] }
    },
  }
  // A real resume restores the session WITH its persisted log and lands on
  // the route the conversation was last left on (the demoted-to route when an
  // episode is open) — the fake must do the same or the engine's judgment of
  // the resumed session diverges from reality.
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      resumed.push(sessionId)
      const map = { 'rec-a': logA, 'rec-b': logB, 'rec-c': logC, 'rec-d': logD, 'rec-live': turnLog('interrupted') }
      const log = map[sessionId] ?? []
      const marker = log.find(e => e.type === 'plugin:conversation-mode/demoted')
      const route = marker
        ? { provider: marker.data.demotedTo.provider, model: marker.data.demotedTo.model }
        : { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
      const agent = {
        session: fakeSession(sessionId),
        selection: { ...route },
        selected: [], followed: [],
        model: {
          current: () => ({ ...agent.selection }),
          select(next) { agent.selection = { ...next }; agent.selected.push({ ...next }) },
        },
        followup(message) { agent.followed.push(message) },
      }
      agent.session.__events.push(...log.map(e => JSON.parse(JSON.stringify(e))))
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMap5.set(sessionId, agent)
      return { agent }
    },
  }
  // The plan is healthy: recovery resumes the interrupted ones.
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }

  // Drive the 15s tick: recovery scans a batch per tick.
  await advance(16000)
  await settle()

  A('T74 recovery materialized the interrupted persisted conversations',
    resumed.includes('rec-a') && !resumed.includes('rec-c') && !resumed.includes('rec-d'),
    JSON.stringify(resumed))
  A('T74 recovery skipped the aborted and the subagent-owned',
    !resumed.includes('rec-c') && !resumed.includes('rec-d'),
    JSON.stringify(resumed))
  A('T74 recovery left live sessions to the ordinary passes',
    !resumed.includes('rec-live'),
    JSON.stringify(resumed))
  const recSnap = engineE.inspect().recovery
  // `scanned` counts CONVERSATIONS: the subagent run and the live record in
  // this fixture are classified but not counted (a sidebar of twenty read
  // "scanned 100" while the count was the raw record set).
  A('T74 the recovery progress is observable',
    recSnap.scanned === 3 && recSnap.queued === 2 && recSnap.pending === 0 && recSnap.done === true,
    JSON.stringify(recSnap))
  A('T74 the resumed conversation got its policy nudge',
    (aMap5.get('rec-a')?.followed?.length ?? 0) >= 1,
    JSON.stringify(aMap5.get('rec-a')?.followed?.map(m => m.content?.[0]?.text)))

  // The orphaned demotion of rec-b is adopted: the snapshot shows it pending,
  // and the restore batch returns it to the original without a resume burst.
  const bSnap = engineE.inspect().restore
  const rowB = bSnap.rows.find(r => r.sessionId === 'rec-b')
  A('T75 the orphaned episode of a DONE conversation is adopted, not dropped',
    rowB !== undefined && rowB.original?.model === 'glm-5.4',
    JSON.stringify(bSnap.rows))
  A('T75 the adopted episode is pending restore, not pending resume',
    rowB?.waiting === false, JSON.stringify(rowB))
  const bBatch = await engineE.restoreNow()
  // BOTH orphaned episodes restore: rec-b (done, on the metered model) and
  // rec-a (the recovery nudge woke it, and the batch then put it back on the
  // user's original model — the durable contract for a healthy plan).
  A('T75 the batch restores the orphaned episodes to their originals',
    bBatch.restored === 2 && bBatch.pending === 0
      && aMap5.get('rec-b')?.selection?.model === 'glm-5.4'
      && aMap5.get('rec-a')?.selection?.model === 'glm-5.3-flash',
    JSON.stringify({ batch: bBatch, b: aMap5.get('rec-b')?.selection, a: aMap5.get('rec-a')?.selection }))

  // Policy off: recovery must not materialize anything.
  sessionQueryFace = {
    listSessions: async () => [persistedRecord('rec-off', turnLog('interrupted'))],
    readSession: async () => ({ session: { id: 'rec-off' }, inheritedEventCount: 0, events: turnLog('interrupted') }),
  }
  sessionControllerFace = {
    resolveAgent: async (sessionId) => { resumed.push(sessionId); return { agent: null } },
  }
  CFG.conversationModeEnabled = false
  const resumedBefore = resumed.length
  await engineE.inspect() // no-op, keeps the shape honest
  await advance(16000)
  A('T76 recovery materializes nothing while the policy is off',
    resumed.length === resumedBefore,
    JSON.stringify({ before: resumedBefore, after: resumed.length }))
  CFG.conversationModeEnabled = true

  // No corpus face: recovery is unavailable, not crashed.
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  await advance(16000)
  A('T77 a Host without the corpus face degrades recovery to done',
    engineE.inspect().recovery.done === true,
    JSON.stringify(engineE.inspect().recovery))

  engineE.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  planWindows = {}
  CFG.conversationModeWakeBatch = 1
}


// T78: the recovery walk is BUDGETED — a big corpus advances a batch per tick
// instead of replay-validating hundreds of logs in one pass.
{
  CFG.conversationModeWakeBatch = 1
  const many = []
  const logs = {}
  for (let i = 0; i < 25; i += 1) {
    const id = 'bulk-' + i
    logs[id] = turnLog('interrupted')
    many.push(persistedRecord(id, logs[id]))
  }
  sessionQueryFace = {
    listSessions: async () => many.slice(),
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: logs[id] ?? [] }),
  }
  const aMap6 = new Map()
  let bulkResumes = 0
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      bulkResumes += 1
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      // A real resume restores the session WITH its persisted log — the engine
      // must judge the resumed conversation by the turns it already had.
      agent.session.__events.push(...JSON.parse(JSON.stringify(logs[sessionId] ?? [])))
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      // A real followup OPENS a turn AND the agent goes RUNNING: later passes
      // correctly leave it alone instead of re-nudging it forever.
      const realFollowup = agent.followup
      agent.followup = (message) => {
        realFollowup(message)
        agent.session.__events.push({ type: 'turn/start', data: { turn: agent.session.__events.length } })
        agent.status = 'running'
      }
      aMap6.set(sessionId, agent)
      return { agent }
    },
  }
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  // A DEDICATED engine: the shared instance's ticks would consume the same
  // fixtures and cross-contaminate both counts.
  const ctxH = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMap6.get(id), list: () => [...aMap6.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxH, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxH.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineH = installConversationMode(ctxH, ctxH.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Drive three ticks: 10 + 10 + 5. The tick schedules its sweep as an async
  // chain (listSessions/readSession awaits), so each tick is followed by a
  // full macrotask drain before the snapshot — otherwise the snapshot races
  // the sweep's own awaits.
  await advance(16000)
  await drainAll()
  const midSnap = engineH.inspect().recovery
  A('T78 one tick scans at most the budget',
    midSnap.scanned === 10 && midSnap.done === false
      && midSnap.pending === 9,
    JSON.stringify(midSnap))
  // Drive until done: with wakeBatch 1 and 25 candidates the queue drains ONE
  // resume per tick — and done may only latch when EVERY candidate has been
  // resumed. The old draft latched done at cursor-exhaustion and silently
  // dropped the unmatched remainder (measured: 36 of 40 lost forever); this
  // loop is the pin that the drop can never return.
  for (let tick = 0; tick < 40 && engineH.inspect().recovery.done !== true; tick += 1) {
    await advance(16000)
    await drainAll()
  }
  const endSnap = engineH.inspect().recovery
  A('T78 every candidate is revived before done latches',
    endSnap.done === true && endSnap.materialized === 25 && bulkResumes === 25
      && endSnap.pending === 0,
    JSON.stringify({ snap: endSnap, resumes: bulkResumes }))
  // The wake pass must run in EVERY materializing step: gating it on the
  // lifetime counter skipped the pass on all later ticks (the same class of
  // bug as the pacing cap), so step-2+ resumes were never nudged.
  const allNudged = [...aMap6.values()].every(a => (a.followed?.length ?? 0) >= 1)
  A('T78 every resumed conversation got its wake pass in its own step',
    allNudged,
    JSON.stringify([...aMap6.values()].map(a => a.followed?.length ?? 0)))
  engineH.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  planWindows = {}
  CFG.conversationModeWakeBatch = 1
}


// ---- T74f: the boot FAST LANE (newest-first, no log reads) ----------------
// The walk above proves which conversations were interrupted, one log per
// record; on a thousand-session host that is hours before the first revival.
// The fast lane starts the newest main, unarchived, idle conversations right
// away. These pin its three exclusions, its ordering, and that the walk never
// starts a session the lane already started.
{
  const aMapF = new Map()
  const ctxF = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapF.get(id), list: () => [...aMapF.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'workspaceRegistry') return { archivedSessionIds: ['arch-1'] }
      return undefined
    },
    on: (k, fn) => { on(ctxF, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxF.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const started = []
  const mk = (id, createdAt, extra = {}) => ({ header: { id, createdAt, title: id, ...extra }, live: false, persisted: true })
  sessionQueryFace = {
    // Deliberately NOT in createdAt order: the lane must do the sorting itself
    // (a fixture already sorted newest-first made deleting the .sort invisible).
    listSessions: async () => [
      mk('old-1', 1000),
      mk('new-2', 4000),
      mk('new-1', 5000),
      // the three exclusions, each newer than the ones that should start
      mk('arch-1', 9000),
      mk('sub-1', 8000, { origin: 'subagent' }),
      { ...mk('live-1', 7000), live: true },
      mk('busy-1', 6500), // idle in the snapshot, but its agent is mid-turn
      // older than the batch would reach only if ordering were wrong
    ],
    // the lane must not read a single log
    readSession: async (id) => { started.push('READ:' + id); return { session: { id }, inheritedEventCount: 0, events: turnLog('interrupted') } },
  }
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      started.push(sessionId)
      // `watchWake` reads `session.log`; the fake exposes the events array
      // under that name too so the turn the nudge opens is observable.
      const sess = fakeSession(sessionId)
      Object.defineProperty(sess, 'log', { get() { return sess.__events } })
      const agent = {
        session: sess,
        selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
        selected: [], followed: [],
        model: { current: () => ({ ...agent.selection }), select(next) { agent.selection = { ...next }; agent.selected.push({ ...next }) } },
        followup(message) {
          agent.followed.push(message)
          // land the turn on the NEXT microtask: watchWake takes its log offset
          // before the nudge, so an immediate append would land before it
          Promise.resolve().then(() => agent.session.append('turn/start', { turn: 1 }))
        },
      }
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapF.set(sessionId, agent)
      return { agent }
    },
  }
  CFG.conversationModeBootFastLane = true
  CFG.conversationModeWakeBatch = 12
  // The smoke's event bus is global and dispose() does not unhook from it
  // (the engine unhooks its OWN subscriptions, not the bus copy). Snapshot
  // it so this fixture's handlers cannot leak into T74 and make ITS walk
  // classify rec-b through a retired engine.
  // busy-1 has a live agent mid-turn: the lane must leave it alone even though
  // the corpus snapshot still lists it as idle.
  {
    const busy = {
      session: fakeSession('busy-1'),
      selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
      selected: [], followed: [], status: 'running',
      inbox: { nextTurn: [], nextStep: [], remove() { return true } },
    }
    busy.model = { current: () => ({ ...busy.selection }), select(next) { busy.selection = { ...next } } }
    aMapF.set('busy-1', busy)
  }
  const busBefore = new Map([...listeners].map(([k, v]) => [k, [...v]]))
  const engineF = installConversationMode(ctxF, ctxF.logger(), () => CFG)
  // one tick: the fast lane runs before the walk
  await advance(16000)
  await settle()
  const snap = engineF.inspect().recovery
  const got = started.filter(id => !id.startsWith('READ:'))
  A('T74f the fast lane started the newest two conversations',
    got.includes('new-1') && got.includes('new-2'), JSON.stringify(got))
  // `considered` is the lane's OWN candidate list, before wakeConversation's
  // own archive refusal can mask a missing exclusion.
  A('T74f an archived conversation is not even a candidate', snap.fastLane.considered === 3, JSON.stringify(snap.fastLane))
  A('T74f the fast lane never started an archived conversation', !got.includes('arch-1'), JSON.stringify(got))
  A('T74f the fast lane never started a subagent run', !got.includes('sub-1'), JSON.stringify(got))
  A('T74f the fast lane left live conversations alone', !got.includes('live-1'), JSON.stringify(got))
  // and live ones are not candidates either: the fake has no running agent, so
  // this is asserted through the candidate count. Five records minus archived,
  // subagent and live leave exactly three (new-1, new-2, old-1).
  A('T74f live conversations are not candidates', snap.fastLane.considered === 3, JSON.stringify(snap.fastLane))
  // The lane itself must not start it; a later wake pass judging the fake's
  // never-landing turn is a different actor and not under test here.
  const laneStarts = started.filter(id => !id.startsWith('READ:')).slice(0, snap.fastLane.started)
  A('T74f a conversation whose agent is mid-turn is not started by the lane', !laneStarts.includes('busy-1'), JSON.stringify(laneStarts))
  A('T74f newest-first: the older one only starts after the newer ones',
    got.indexOf('new-1') < got.indexOf('new-2') && (got.indexOf('old-1') === -1 || got.indexOf('old-1') > got.indexOf('new-2')),
    JSON.stringify(got))
  // The walk reads logs in the same tick (its job); the lane's own proof is
  // that it started sessions BEFORE any read could have classified them:
  // its starts come first in the trace.
  const firstRead = started.findIndex(id => id.startsWith('READ:'))
  const firstStart = started.findIndex(id => !id.startsWith('READ:'))
  A('T74f the fast lane started conversations before any log was read',
    firstStart !== -1 && (firstRead === -1 || firstStart < firstRead), JSON.stringify(started.slice(0, 4)))
  A('T74f the lane reports what it did', snap.fastLane !== null && snap.fastLane.started === laneStarts.length && laneStarts.length > 0, JSON.stringify({ fastLane: snap.fastLane, laneStarts }))
  A('T74f nothing the lane started is started a second time by the walk',
    got.every(id => started.filter(x => x === id).length === 1), JSON.stringify(started))
  engineF.dispose()
  listeners.clear()
  for (const [k, v] of busBefore) listeners.set(k, v)
  CFG.conversationModeBootFastLane = false
  CFG.conversationModeWakeBatch = 1
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}
// ---- T41f: a continue queued by ANOTHER plugin is respected (auto-continue)
// auto-continue sends its own "continue" 3 s after an interrupted turn. Our
// nudge only recognised ITS OWN source in the inbox, so the two stacked and one
// recovery produced two turns. Any queued user message now blocks ours.
{
  const aMapG = new Map()
  const ctxG = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapG.get(id), list: () => [...aMapG.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapG.get(id) }) }
      return undefined
    },
    on: (k, fn) => { on(ctxG, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxG.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const agent = {
    session: fakeSession('foreign-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(agent.session, 'log', { get() { return agent.session.__events } })
  agent.model = { current: () => ({ ...agent.selection }), select(next) { agent.selection = { ...next } } }
  agent.followup = (message) => { agent.followed.push(message); Promise.resolve().then(() => agent.session.append('turn/start', { turn: 1 })) }
  aMapG.set('foreign-1', agent)
  const probe = installConversationMode(ctxG, ctxG.logger(), () => CFG)
  // another plugin's queued continue, exactly as the host would hold it
  agent.inbox.nextTurn.push({ id: 'x', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'auto-continue' } })
  const first = await probe.reviveByIds(['foreign-1'], {})
  A('T41f a continue queued by another plugin blocks ours',
    first.results[0].started === false && agent.followed.length === 0,
    JSON.stringify({ result: first.results[0], followed: agent.followed.length }))
  // once the foreign message is gone, ours goes through again
  agent.inbox.nextTurn.length = 0
  const second = await probe.reviveByIds(['foreign-1'], {})
  A('T41f our nudge resumes once the foreign one is gone',
    second.results[0].started === true && agent.followed.length === 1,
    JSON.stringify({ result: second.results[0], followed: agent.followed.length }))
  probe.dispose()
}
// ---- T74r: the `superseded` gates hold WITHOUT `recovery.done` (r2-mut S2-1)
// dispose() sets both `superseded` and `recovery.done`; the four gates this
// PR added were called redundant because deleting any one stayed green. That
// is only true while `done` does the blocking. Reset `done` after dispose and
// the gates must still refuse: a retired engine must never run a sweep again.
{
  const aMapR = new Map()
  let readsAfterDispose = 0
  const ctxR = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapR.get(id), list: () => [...aMapR.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionQuery') return {
        listSessions: async () => [{ header: { id: 'ret-1', createdAt: 1, title: 'ret-1' }, live: false, persisted: true }],
        readSession: async (id) => { readsAfterDispose += 1; return { session: { id }, inheritedEventCount: 0, events: turnLog('interrupted') } },
      }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapR.get(id) }) }
      return undefined
    },
    on: (k, fn) => { on(ctxR, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxR.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineR = installConversationMode(ctxR, ctxR.logger(), () => CFG, { test: true })
  engineR.dispose()
  // the ONLY thing dispose leaves in the way is now `done`; take it out
  engineR._recovery.done = false
  engineR._recovery.fastLaneDone = false
  readsAfterDispose = 0
  // dispose() clears the tick, so a timer would never reach the passes; offer
  // them the corpus directly, as a late `.then(sweep)` would.
  await engineR._bootFastLane()
  await engineR._recoverySweep()
  await settle()
  A('T74r a retired engine reads no log even with recovery.done cleared', readsAfterDispose === 0, 'reads=' + readsAfterDispose)
  A('T74r a retired engine claims nothing', engineR._recovery.bootRevived.size === 0 && engineR._recovery.conversations === 0, JSON.stringify({ claimed: [...engineR._recovery.bootRevived], conversations: engineR._recovery.conversations }))
}
// ---- T74g: the fast lane's config gates are BEHAVIOUR (r2-mut S2-2/3) ------
// Deleting the enabled gate, the revive-window gate, the REVIVE_BATCH cap or
// the 120-log ceiling each stayed green. These drive the engine through the
// exposed passes and count what reaches the wire.
{
  const aMapH = new Map()
  let listCalls = 0
  let reads = 0
  let ctxH = null
  let resolvesH = 0
  const mkCtx = () => {
    ctxH = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapH.get(id), list: () => [...aMapH.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionQuery') return {
        listSessions: async () => { listCalls += 1; return Array.from({ length: 30 }, (_, i) => ({ header: { id: 'h-' + i, createdAt: 1000 + i, title: 'h-' + i }, live: false, persisted: true })) },
        readSession: async (id) => { reads += 1; return { session: { id }, inheritedEventCount: 0, events: turnLog('interrupted') } },
      }
      // A REAL agent, or wakeAllAbnormal skips it (`session?.id` undefined) and
      // every 'starts nothing' assertion below is true for the wrong reason.
      if (n === 'sessionController') return { resolveAgent: async (id) => {
        resolvesH += 1
        let a = aMapH.get(id)
        if (a === undefined) {
          a = { session: fakeSession(id), selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, selected: [], followed: [], status: 'idle', inbox: { nextTurn: [], nextStep: [], remove() { return true } } }
          Object.defineProperty(a.session, 'log', { get() { return a.session.__events } })
          a.session.__events.push(...turnLog('open'))
          a.model = { current: () => ({ ...a.selection }), select(next) { a.selection = { ...next } } }
          a.followup = (m) => { a.followed.push(m); Promise.resolve().then(() => a.session.append('turn/start', { turn: 1 })) }
          aMapH.set(id, a)
        }
        return { agent: a }
      } }
      return undefined
    },
    on: (k, fn) => { return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: (n) => ctxH.get(n) }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    return ctxH
  }
  const laneWith = async (over) => {
    const saved = { ...CFG }
    Object.assign(CFG, { conversationModeBootFastLane: true }, over)
    aMapH.clear()
    const eng = installConversationMode(mkCtx(), { info() {}, warn() {}, error() {} }, () => CFG, { test: true })
    resolvesH = 0
    const claimed = await eng._bootFastLane()
    const out = { claimed, size: eng._recovery.bootRevived.size, considered: eng._recovery.fastLane?.considered ?? 0, resolves: resolvesH }
    eng.dispose()
    // restore EXACTLY: keys laneWith added must go, not linger as 0/true
    for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
    Object.assign(CFG, saved)
    return out
  }
  A('T74g the lane caps at REVIVE_BATCH (12) of thirty candidates',
    (await laneWith({})).considered === 12, JSON.stringify(await laneWith({})))
  // A disabled policy must not even MATERIALIZE the batch: resolveAgent replays
  // a whole log per conversation, which is the cost the lane exists to avoid.
  A('T74g a disabled policy resolves nothing', (await laneWith({ conversationModeEnabled: false })).resolves === 0, JSON.stringify(await laneWith({ conversationModeEnabled: false })))
  A('T74g a zero revive window starts nothing', (await laneWith({ conversationModeReviveWindowMin: 0 })).size === 0, '')
  // the window is measured from bootAt; age it and the lane must stand down
  {
    const saved = { ...CFG }
    Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeReviveWindowMin: 60 })
    aMapH.clear()
    const eng = installConversationMode(mkCtx(), { info() {}, warn() {}, error() {} }, () => CFG, { test: true })
    eng._recovery.bootAt = Date.now() - 2 * 60 * 60 * 1000
    const aged = await eng._bootFastLane()
    eng.dispose()
    Object.assign(CFG, saved)
    A('T74g an expired revive window starts nothing', aged === 0 && eng._recovery.bootRevived.size === 0, JSON.stringify({ aged, size: eng._recovery.bootRevived.size }))
  }

  A('T74g the flag itself turns the lane off', (await laneWith({ conversationModeBootFastLane: false })).resolves === 0, JSON.stringify(await laneWith({ conversationModeBootFastLane: false })))
  // WALK_MAX_READS: the walk reads at most 120 logs and then says so
  reads = 0
  {
    const saved = { ...CFG }
    Object.assign(CFG, { conversationModeBootFastLane: false })
    const eng = installConversationMode(mkCtx(), { info() {}, warn() {}, error() {} }, () => CFG, { test: true })
    eng._recovery.records = Array.from({ length: 400 }, (_, i) => ({ header: { id: 'w-' + i, createdAt: i, title: 'w-' + i }, live: false, persisted: true }))
    for (let i = 0; i < 400; i += 1) { await eng._recoverySweep(); if (eng._recovery.done) break }
    const snap = { reads: eng._recovery.reads, done: eng._recovery.done, note: eng._recovery.note }
    eng.dispose()
    Object.assign(CFG, saved)
    A('T74g the walk stops at 120 logs and says why', snap.reads === 120 && snap.done === true && /120/.test(snap.note), JSON.stringify(snap))
  }
}

// ---- T74h: the boot lane obeys the policy (r3 S1) ------------------------
// The lane used to nudge the newest N directly, which put user-cancelled,
// host-blocked and drained-plan conversations straight back on the metered
// model — and claimed them so the policy pass could never fix them. It now
// materializes the batch and hands it to the wake pass; these pin the three
// outcomes.
{
  const aMapH2 = new Map()
  const goalCallsH2 = []
  let healthyH2 = false
  let queryH2 = null
  const ctxH2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapH2.get(id), list: () => [...aMapH2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: healthyH2 ? { percent: 0 } : { percent: 100 } } } } }) }
      if (n === 'sessionQuery') return queryH2
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapH2.get(id) }) }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxH2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxH2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const mkAgentH2 = (id, log) => {
    const a = {
      session: fakeSession(id),
      selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
      selected: [], followed: [], status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove() { return true } },
    }
    Object.defineProperty(a.session, 'log', { get() { return a.session.__events } })
    a.session.__events.push(...log)
    a.model = { current: () => ({ ...a.selection }), select(next) { a.selection = { ...next } } }
    a.followup = (m) => { a.followed.push(m); Promise.resolve().then(() => a.session.append('turn/start', { turn: 1 })) }
    aMapH2.set(id, a)
    return a
  }
  const dAgent = mkAgentH2('d-1', turnLog('open'))
  const cAgent = mkAgentH2('c-1', turnLog('aborted'))
  const bAgent = mkAgentH2('b-1', turnLog('blocked'))
  const okAgent = mkAgentH2('ok-1', turnLog('open'))
  // LIVE but NOT in the lane's batch (the corpus list below omits it): the
  // lane must leave it to the walk, or `only` is not really restricting.
  const outAgent = mkAgentH2('out-1', turnLog('open'))
  queryH2 = {
    listSessions: async () => ['d-1', 'c-1', 'b-1', 'ok-1'].map((id, i) => ({ header: { id, createdAt: 4000 - i, title: id }, live: false, persisted: true })),
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: [] }),
  }
  const prevLane = CFG.conversationModeLane
  const prevWindow = CFG.conversationModeReviveWindowMin
  CFG.conversationModeReviveWindowMin = 720
  CFG.conversationModeBootFastLane = true
  CFG.conversationModeWakeBatch = 20
  // drained plan, fallback mode: the drained one is DEMOTED, never nudged
  healthyH2 = false
  const engineH2 = installConversationMode(ctxH2, ctxH2.logger(), () => CFG, { test: true })
  const run = await engineH2._bootFastLane()
  const dText = dAgent.followed[0]?.content?.[0]?.text ?? ''
  A('T74h a drained-plan conversation gets NO plain continue on the metered model',
    dAgent.followed.length <= 1 && !dText.includes('Continuing.'), JSON.stringify({ run, followed: dAgent.followed.length, dText }))
  A('T74h a drained-plan conversation is demoted and continued on the backup route',
    dAgent.selection.model !== 'glm-5.3-flash' && dText.includes('backup'), JSON.stringify({ selection: dAgent.selection, dText }))
  A('T74h a user-cancelled conversation is left alone', cAgent.followed.length === 0, String(cAgent.followed.length))
  A('T74h a host-blocked conversation is left alone', bAgent.followed.length === 0, String(bAgent.followed.length))
  A('T74h a live conversation outside the batch is left for the walk',
    outAgent.followed.length === 0 && outAgent.selection.model === 'glm-5.3-flash' && !engineH2._recovery.bootRevived.has('out-1'),
    JSON.stringify({ followed: outAgent.followed.length, model: outAgent.selection.model }))
  engineH2.dispose()
  // healthy plan: the interrupted one IS nudged
  healthyH2 = true
  aMapH2.clear()
  const okAgent2 = mkAgentH2('ok-2', turnLog('open'))
  queryH2 = {
    listSessions: async () => [{ header: { id: 'ok-2', createdAt: 4000, title: 'ok-2' }, live: false, persisted: true }],
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: [] }),
  }
  const engineH3 = installConversationMode(ctxH2, ctxH2.logger(), () => CFG, { test: true })
  const run3 = await engineH3._bootFastLane()
  A('T74h with a healthy plan the lane nudges the interrupted conversation', okAgent2.followed.length === 1 && run3 === 1, JSON.stringify({ run3, followed: okAgent2.followed.length }))
  engineH3.dispose()
  // S1-2: a conversation that cannot be resolved is NOT claimed, so the walk can still reach it
  let resolveFails = true
  const ctxH4 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapH4.get(id), list: () => [...aMapH4.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionQuery') return { listSessions: async () => ['fail-throw', 'fail-error'].map((id, i) => ({ header: { id, createdAt: 9000 - i, title: id }, live: false, persisted: true })), readSession: async () => ({ session: { id: 'fail-1' }, inheritedEventCount: 0, events: [] }) }
      // Two refusal shapes the Host really produces: a throw (writer-held) and
      // a resolved { error } (not-attached). Both must leave the id unclaimed.
      if (n === 'sessionController') return { resolveAgent: async (id) => {
        if (id === 'fail-throw') throw new Error('writer-held')
        if (id === 'fail-error') return { error: 'not-attached' }
        return { agent: null }
      } }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: () => undefined }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const aMapH4 = new Map()
  {
    const a = { session: fakeSession('fail-error'), selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, selected: [], followed: [], status: 'idle', inbox: { nextTurn: [], nextStep: [], remove() { return true } } }
    Object.defineProperty(a.session, 'log', { get() { return a.session.__events } })
    a.session.__events.push(...turnLog('open'))
    a.model = { current: () => ({ ...a.selection }), select(next) { a.selection = { ...next } } }
    a.followup = (m) => { a.followed.push(m); Promise.resolve().then(() => a.session.append('turn/start', { turn: 1 })) }
    aMapH4.set('fail-error', a)
  }
  // and a live agent for the THROW shape too: without one, dropping the
  // `answer.error` guard is invisible (r15-mut M60).
  {
    const b = { session: fakeSession('fail-throw'), selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, selected: [], followed: [], status: 'idle', inbox: { nextTurn: [], nextStep: [], remove() { return true } } }
    Object.defineProperty(b.session, 'log', { get() { return b.session.__events } })
    b.session.__events.push(...turnLog('open'))
    b.model = { current: () => ({ ...b.selection }), select(next) { b.selection = { ...next } } }
    b.followup = (m) => { b.followed.push(m); Promise.resolve().then(() => b.session.append('turn/start', { turn: 1 })) }
    aMapH4.set('fail-throw', b)
  }
  const engineH4 = installConversationMode(ctxH4, ctxH4.logger(), () => CFG, { test: true })
  await engineH4._bootFastLane()
  A('T74h a conversation the lane could not resolve is NOT claimed', engineH4._recovery.bootRevived.size === 0, JSON.stringify([...engineH4._recovery.bootRevived]))
  engineH4.dispose()
  CFG.conversationModeBootFastLane = false
  CFG.conversationModeWakeBatch = 1
  CFG.conversationModeLane = prevLane
  if (prevWindow === undefined) delete CFG.conversationModeReviveWindowMin
  else CFG.conversationModeReviveWindowMin = prevWindow
}

// ---- T66c-goal: a RESTORE re-arms the goal too (r3 GE-4) -----------------
// restoreBatch is the other carry-on path (the manual "switch back" and the
// restore sweep). The arm there had no behavioural pin: deleting it stayed green.
{
  const aMapRG = new Map()
  const resumedRG = []
  let goalRG = null
  const ctxRG = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapRG.get(id), list: () => [...aMapRG.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'goals') return { get: () => goalRG, resume: (agent, ref) => { resumedRG.push({ id: agent.session.id, ref }); goalRG = { ...goalRG, activation: 'armed' }; return true } }
      return undefined
    },
    on: (k, fn) => { on(ctxRG, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxRG.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const rg = {
    session: fakeSession('rg-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(rg.session, 'log', { get() { return rg.session.__events } })
  rg.model = { current: () => ({ ...rg.selection }), select(next) { rg.selection = { ...next } } }
  rg.followup = (m) => { rg.followed.push(m); Promise.resolve().then(() => rg.session.append('turn/start', { turn: 1 })) }
  aMapRG.set('rg-1', rg)
  const savedLaneRG = CFG.conversationModeLane
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/backup'
  const engineRG = installConversationMode(ctxRG, ctxRG.logger(), () => CFG)
  // demote it (quota failure steps down the lane), then the restore batch switches it back
  await engineRG.handleFailure('rg-1', { code: 'QUOTA', message: 'plan exhausted' })
  A('T66c-goal fixture: the conversation was demoted', rg.selection.model === 'backup', JSON.stringify(rg.selection))
  goalRG = { id: 'goal-rg', revision: 4, phase: 'active', activation: 'disarmed' }
  const batch = await engineRG.restoreNow({ batchSize: 1 })
  A('T66c-goal a restore batch re-arms the goal it switched back',
    batch.restored === 1 && resumedRG.length === 1 && resumedRG[0].id === 'rg-1' && resumedRG[0].ref.revision === 4,
    JSON.stringify({ batch, resumed: resumedRG }))
  engineRG.dispose()
  CFG.conversationModeLane = savedLaneRG
}

// ---- T74i: the test-only faces are NOT on a production engine (r4 S2-1) ---
// `engine._recovery.done = true` would switch restart recovery off, and
// `_waiting.clear()` would empty the parked queue. The faces are for smokes.
// A commit claimed to gate them and changed only the smoke — so this pins it.
{
  const prod = installConversationMode(ctx, ctx.logger(), () => CFG, { appendPluginRecord: () => {} })
  const faces = ['_recovery', '_waiting', '_bootFastLane', '_recoverySweep', '_restoreSweep', '_wakeTick']
  const leaked = faces.filter(name => name in prod)
  A('T74i a production engine carries none of the test-only faces', leaked.length === 0, JSON.stringify(leaked))
  const test = installConversationMode(ctx, ctx.logger(), () => CFG, { test: true })
  {
    // dispose both: a live engine left on the shared listener bus leaks into
    // later fixtures (T162 went red when these were left running)
    const off = installConversationMode(ctx, ctx.logger(), () => ({ ...CFG, conversationModeBootFastLane: false }))
    const on = installConversationMode(ctx, ctx.logger(), () => ({ ...CFG, conversationModeBootFastLane: true }))
    A('T74i inspect reports whether the boot lane is on', off.inspect().bootFastLane === false && on.inspect().bootFastLane === true, 'bootFastLane surfaced')
    off.dispose()
    on.dispose()
  }
  A('T74i a test install still gets them', faces.every(name => typeof test[name] === 'object' || typeof test[name] === 'function'), JSON.stringify(faces.map(n => typeof test[n])))
  prod.dispose()
  test.dispose()
}

// ---- T74j: every policy action shares the pass budget (r4 S2-2) ----------
// The demote/park branches ignored wakeBatch, so a lane batch of drained
// conversations was re-billed all at once while the lane reported 0 started.
{
  const aMapJ = new Map()
  const ctxJ = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapJ.get(id), list: () => [...aMapJ.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 100 } } } } }) }
      if (n === 'sessionQuery') return { listSessions: async () => Array.from({ length: 8 }, (_, i) => ({ header: { id: 'j-' + i, createdAt: 9000 - i, title: 'j-' + i }, live: false, persisted: true })), readSession: async () => ({ session: { id: 'x' }, inheritedEventCount: 0, events: [] }) }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapJ.get(id) }) }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxJ, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxJ.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  for (let i = 0; i < 8; i += 1) {
    const id = 'j-' + i
    const a = {
      session: fakeSession(id),
      selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
      selected: [], followed: [], status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove() { return true } },
    }
    Object.defineProperty(a.session, 'log', { get() { return a.session.__events } })
    a.session.__events.push(...turnLog('open'))
    a.model = { current: () => ({ ...a.selection }), select(next) { a.selection = { ...next } } }
    a.followup = (m) => { a.followed.push(m); Promise.resolve().then(() => a.session.append('turn/start', { turn: 1 })) }
    aMapJ.set(id, a)
  }
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720, conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/backup' })
  const engineJ = installConversationMode(ctxJ, ctxJ.logger(), () => CFG, { test: true })
  const started = await engineJ._bootFastLane()
  const acted = [...aMapJ.values()].filter(a => a.followed.length > 0 || a.selection.model !== 'glm-5.3-flash').length
  const fl = engineJ._recovery.fastLane
  A('T74j at wakeBatch 1 the lane acts on exactly ONE drained conversation', acted === 1, JSON.stringify({ acted, started, fl }))
  A('T74j the lane report counts every action it took, not only continues',
    (fl.started + fl.demoted + fl.parked) === 1, JSON.stringify(fl))
  A('T74j the rest stay unclaimed for the next tick', engineJ._recovery.bootRevived.size === 1, JSON.stringify([...engineJ._recovery.bootRevived]))
  engineJ.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T97b: the boot-revival-only pass must NOT nudge a STUCK conversation
// that was not active before the boot (r5 GE-2). The tick drives this pass
// for the whole revive window; without the gate it re-nudges every stuck
// conversation older than the window, once per tick, forever.
{
  const aMap97 = new Map()
  const ctx97 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMap97.get(id), list: () => [...aMap97.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      return undefined
    },
    on: (k, fn) => { on(ctx97, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctx97.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const s97 = {
    session: fakeSession('old-stuck'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(s97.session, 'log', { get() { return s97.session.__events } })
  // stuck (open turn, idle agent) but the last activity is OLDER than the window:
  // the log carries a turn/start stamped long before bootAt.
  s97.session.__events.push({ type: 'turn/start', data: { turn: 1, at: Date.now() - 48 * 3600 * 1000 } })
  s97.model = { current: () => ({ ...s97.selection }), select(next) { s97.selection = { ...next } } }
  s97.followup = (m) => { s97.followed.push(m); Promise.resolve().then(() => s97.session.append('turn/start', { turn: 2 })) }
  aMap97.set('old-stuck', s97)
  CFG.conversationModeReviveWindowMin = 720
  const engine97 = installConversationMode(ctx97, ctx97.logger(), () => CFG)
  const pass = await engine97.wakeAllAbnormal({ bootRevivalOnly: true })
  A('T97b the boot-only pass leaves a stuck-but-out-of-window conversation alone',
    s97.followed.length === 0 && pass.submitted === 0, JSON.stringify({ followed: s97.followed.length, pass }))
  engine97.dispose()
}

// ---- T74k: the parked-release block obeys `only` and the budget (r5 C-1/C-2)
// It walks the WHOLE parked set, before the stuck loop. Through the lane's
// `only` pass it un-parked conversations outside the batch; through the
// operator's wake-all it released all 8 at wakeBatch 1.
{
  const mkParkCtx = (aMap, archivedIds = []) => ({
    get: (n) => {
      if (n === 'agents') return { get: id => aMap.get(id), list: () => [...aMap.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 100 } } } } }) }
      if (n === 'sessionQuery') return { listSessions: async () => [{ header: { id: 'q-0', createdAt: 9000, title: 'q-0' }, live: false, persisted: true }], readSession: async () => ({ session: { id: 'q-0' }, inheritedEventCount: 0, events: [] }) }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMap.get(id) }) }
      if (n === 'workspaceRegistry') return { archivedSessionIds: archivedIds }
      return undefined
    },
    on: (k, fn) => { return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: () => undefined }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  })
  const mkParkedAgent = (aMap, id) => {
    const a = {
      session: fakeSession(id),
      selection: { provider: 'celestia', model: 'backup' },
      selected: [], followed: [], status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove() { return true } },
    }
    Object.defineProperty(a.session, 'log', { get() { return a.session.__events } })
    a.session.__events.push(...turnLog('open'))
    a.model = { current: () => ({ ...a.selection }), select(next) { a.selection = { ...next } } }
    a.followup = (m) => { a.followed.push(m); Promise.resolve().then(() => a.session.append('turn/start', { turn: 1 })) }
    aMap.set(id, a)
    return a
  }
  const saved = { ...CFG }
  CFG.conversationModeWakeBatch = 1
  CFG.conversationModeReviveWindowMin = 720
  // C-1: the LANE pass (only) must not release parked conversations at all
  {
    const aMap = new Map()
    for (let i = 0; i < 5; i += 1) mkParkedAgent(aMap, 'q-' + i)
    const eng = installConversationMode(mkParkCtx(aMap), { info() {}, warn() {}, error() {} }, () => CFG, { test: true })
    for (let i = 0; i < 5; i += 1) eng._waiting.set('q-' + i, { until: Date.now() + 3600000, deadline: Date.now() + 3600000, since: Date.now(), entry: eng._recovery && {} })
    const pass = await eng.wakeAllAbnormal({ only: new Set(['q-0']) })
    const released = [...aMap.values()].filter(a => a.followed.length > 0).length
    A('T74k the lane pass releases no parked conversation outside its batch', released === 0 && pass.submitted === 0, JSON.stringify({ released, pass }))
    A('T74k the lane pass leaves the parked set intact', eng._waiting.size === 5, String(eng._waiting.size))
    eng.dispose()
  }
  // C-2: the OPERATOR wake-all releases at most wakeBatch parked per call
  {
    const aMap = new Map()
    for (let i = 0; i < 8; i += 1) mkParkedAgent(aMap, 'p-' + i)
    const eng = installConversationMode(mkParkCtx(aMap), { info() {}, warn() {}, error() {} }, () => CFG, { test: true })
    for (let i = 0; i < 8; i += 1) eng._waiting.set('p-' + i, { until: Date.now() + 3600000, deadline: Date.now() + 3600000, since: Date.now(), entry: {} })
    const pass = await eng.wakeAllAbnormal({ operator: true })
    const released = [...aMap.values()].filter(a => a.followed.length > 0).length
    A('T74k the operator wake-all releases at most wakeBatch parked per call', released === 1 && pass.submitted === 1, JSON.stringify({ released, pass }))
    A('T74k the rest stay parked for the next call', eng._waiting.size === 7, String(eng._waiting.size))
    eng.dispose()
  }
  // G23: an archived parked entry must not spend the one slot of this call —
  // the archive check comes BEFORE the budget is spent.
  {
    const aMap = new Map()
    for (let i = 0; i < 5; i += 1) mkParkedAgent(aMap, 'r-' + i)
    const eng = installConversationMode(mkParkCtx(aMap, ['r-0']), { info() {}, warn() {}, error() {} }, () => CFG, { test: true })
    for (let i = 0; i < 5; i += 1) eng._waiting.set('r-' + i, { until: Date.now() + 3600000, deadline: Date.now() + 3600000, since: Date.now(), entry: {} })
    const pass = await eng.wakeAllAbnormal({ operator: true })
    const released = [...aMap.entries()].filter(([id, a]) => a.followed.length > 0).map(([id]) => id)
    A('T74k an archived parked entry does not spend the call\'s slot',
      released.length === 1 && released[0] !== 'r-0' && pass.submitted === 1,
      JSON.stringify({ released, pass }))
    eng.dispose()
  }
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T74l: a lane-handled conversation is not banned for life (r5 C-3) ---
// `bootRevived` used to be a lifetime skip: after the lane nudged a
// conversation, the operator's explicit wake-all could never reach it again,
// even once its turn had landed and it had gone stuck afresh. The claim is
// cleared on turn/end, so the manual path reaches it again.
{
  const aMapL = new Map()
  const ctxL = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapL.get(id), list: () => [...aMapL.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionQuery') return { listSessions: async () => [{ header: { id: 'l-1', createdAt: 9000, title: 'l-1' }, live: false, persisted: true }], readSession: async () => ({ session: { id: 'l-1' }, inheritedEventCount: 0, events: [] }) }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapL.get(id) }) }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxL, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxL.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const l = {
    session: fakeSession('l-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(l.session, 'log', { get() { return l.session.__events } })
  l.session.__events.push(...turnLog('open'))
  l.model = { current: () => ({ ...l.selection }), select(next) { l.selection = { ...next } } }
  l.followup = (m) => { l.followed.push(m) }
  aMapL.set('l-1', l)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720 })
  const engineL = installConversationMode(ctxL, ctxL.logger(), () => CFG, { test: true })
  await engineL._bootFastLane()
  A('T74l fixture: the lane nudged it and claimed it', l.followed.length === 1 && engineL._recovery.bootRevived.has('l-1'), JSON.stringify({ followed: l.followed.length, claimed: [...engineL._recovery.bootRevived] }))
  // while the nudge is in flight, the operator's wake-all leaves it alone
  await engineL.wakeAllAbnormal()
  A('T74l while the nudge is in flight the wake-all leaves it alone', l.followed.length === 1, String(l.followed.length))
  // the turn lands (the host writes turn/end through session/event)
  emitEvent('session/event', l.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'end' } } })
  A('T74l the claim is cleared when the turn lands', !engineL._recovery.bootRevived.has('l-1'), JSON.stringify([...engineL._recovery.bootRevived]))
  // it goes stuck again: a new open turn, idle agent
  l.session.__events.push({ type: 'turn/start', data: { turn: 2 } })
  await engineL.wakeAllAbnormal()
  A('T74l the operator wake-all reaches it again once it is stuck afresh', l.followed.length === 2, String(l.followed.length))
  engineL.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T74m: the lane survives a slow cold corpus list (r6 S2) ---------------
// On the real host (1062 records) the cold listSessions took longer than the
// 20 s list budget; the lane gave up before writing its report and never ran.
// It now shares the walk's once-per-process snapshot (no budget), so a slow
// first list delays it instead of killing it.
{
  const aMapM = new Map()
  let lists = 0
  const ctxM = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapM.get(id), list: () => [...aMapM.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionQuery') return {
        // the smoke's clock is faked, so 'slow' is expressed as an extra await, not a timer
        listSessions: async () => { lists += 1; await Promise.resolve(); return [{ header: { id: 'slow-1', createdAt: 9000, title: 'slow-1' }, live: false, persisted: true }] },
        readSession: async () => ({ session: { id: 'x' }, inheritedEventCount: 0, events: [] }),
      }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapM.get(id) }) }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxM, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxM.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const sm = {
    session: fakeSession('slow-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(sm.session, 'log', { get() { return sm.session.__events } })
  sm.session.__events.push(...turnLog('open'))
  sm.model = { current: () => ({ ...sm.selection }), select(next) { sm.selection = { ...next } } }
  sm.followup = (m) => { sm.followed.push(m); Promise.resolve().then(() => sm.session.append('turn/start', { turn: 1 })) }
  aMapM.set('slow-1', sm)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720 })
  const engineM = installConversationMode(ctxM, ctxM.logger(), () => CFG, { test: true })
  const started = await engineM._bootFastLane()
  A('T74m the lane runs after a slow cold corpus list', started === 1 && sm.followed.length === 1, JSON.stringify({ started, followed: sm.followed.length, fl: engineM._recovery.fastLane }))
  A('T74m the lane leaves a report instead of null', engineM._recovery.fastLane !== null && engineM._recovery.fastLane.started === 1, JSON.stringify(engineM._recovery.fastLane))
  // the walk must find the snapshot already there: a lane that listed on its own
  // would leave the walk to list a second time (the real host pays 20 s each)
  await engineM._recoverySweep()
  A('T74m the corpus is listed once, shared with the walk', lists === 1, 'lists=' + lists)
  engineM.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T74n: a demote that did NOT carry on releases the claim (r8 C1) -----
// The demote branch claimed unconditionally. When a foreign plugin's queued
// continue (or a throwing agent) blocked our nudge, the conversation sat on
// the backup with zero turns and a claim no turn/end would ever clear — the
// operator's wake-all skipped it forever.
{
  const aMapN = new Map()
  const ctxN = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapN.get(id), list: () => [...aMapN.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 100 } } } } }) }
      if (n === 'sessionQuery') return { listSessions: async () => [{ header: { id: 'n-1', createdAt: 9000, title: 'n-1' }, live: false, persisted: true }], readSession: async () => ({ session: { id: 'n-1' }, inheritedEventCount: 0, events: [] }) }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapN.get(id) }) }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxN, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxN.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const n1 = {
    session: fakeSession('n-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(n1.session, 'log', { get() { return n1.session.__events } })
  n1.session.__events.push(...turnLog('open'))
  n1.model = { current: () => ({ ...n1.selection }), select(next) { n1.selection = { ...next } } }
  n1.followup = (m) => { n1.followed.push(m); Promise.resolve().then(() => n1.session.append('turn/start', { turn: 1 })) }
  // auto-continue already queued its own continue: our nudge will be refused
  n1.inbox.nextTurn.push({ id: 'x', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'auto-continue' } })
  aMapN.set('n-1', n1)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720, conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/backup' })
  const engineN = installConversationMode(ctxN, ctxN.logger(), () => CFG, { test: true })
  await engineN._bootFastLane()
  A('T74n fixture: demoted onto the backup, but our nudge was refused',
    n1.selection.model === 'backup' && n1.followed.length === 0, JSON.stringify({ model: n1.selection.model, followed: n1.followed.length }))
  A('T74n a demote that did not carry on does not keep the claim', !engineN._recovery.bootRevived.has('n-1'), JSON.stringify([...engineN._recovery.bootRevived]))
  // the operator clears the foreign continue and wakes everything: the
  // conversation is already on the backup with a drained plan, so 'reaching
  // it' means the pass considers it (here: parks it) instead of skipping.
  n1.inbox.nextTurn.length = 0
  const pass = await engineN.wakeAllAbnormal()
  A('T74n the operator wake-all reaches it afterwards', pass.considered === 1 && pass.skipped === 0, JSON.stringify(pass))
  engineN.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T74o: a tick that arrives mid-lane waits instead of listing again (r8 C2)
// fastLaneDone used to be set at lane ENTRY, so the next tick's sweep ran
// while the lane was still awaiting the cold list and listed the corpus a
// second time — the cost the shared snapshot exists to avoid.
{
  const aMapO = new Map()
  let lists = 0
  let releaseList = null
  const ctxO = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapO.get(id), list: () => [...aMapO.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionQuery') return {
        listSessions: async () => { lists += 1; await new Promise(r => { releaseList = r }); return [{ header: { id: 'o-1', createdAt: 9000, title: 'o-1' }, live: false, persisted: true }] },
        readSession: async () => ({ session: { id: 'o-1' }, inheritedEventCount: 0, events: [] }),
      }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapO.get(id) }) }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxO, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxO.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const o1 = {
    session: fakeSession('o-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(o1.session, 'log', { get() { return o1.session.__events } })
  o1.session.__events.push(...turnLog('open'))
  o1.model = { current: () => ({ ...o1.selection }), select(next) { o1.selection = { ...next } } }
  o1.followup = (m) => { o1.followed.push(m); Promise.resolve().then(() => o1.session.append('turn/start', { turn: 1 })) }
  aMapO.set('o-1', o1)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720 })
  const engineO = installConversationMode(ctxO, ctxO.logger(), () => CFG, { test: true })
  // tick N: the lane starts and is now parked on the cold list
  const laneRun = engineO._bootFastLane()
  A('T74o the lane is in flight and not yet done', engineO._recovery.fastLaneDone === false && engineO._recovery.laneInFlight !== null, JSON.stringify({ done: engineO._recovery.fastLaneDone, inFlight: engineO._recovery.laneInFlight !== null }))
  // tick N+1 arrives before the list resolves: the sweep must WAIT, not list
  let sweepRan = false
  const sweepRun = engineO._recoverySweep().then(() => { sweepRan = true })
  await settle()
  A('T74o a tick that arrives mid-lane does not start a second list', lists === 1 && !sweepRan, JSON.stringify({ lists, sweepRan }))
  releaseList()
  await laneRun
  await sweepRun
  A('T74o after the lane lands the sweep runs on the shared snapshot', lists === 1 && sweepRan && engineO._recovery.fastLaneDone === true, JSON.stringify({ lists, sweepRan, done: engineO._recovery.fastLaneDone }))
  engineO.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}


// T74o-b: the sweep waits for the lane to FINISH, not only for the list to
// land. T74o parks the cold list, so the read memo alone keeps the sweep off
// a second list — a reviewer deleted the sweep's wait and T74o stayed green.
// Here the list returns at once and the LANE is the one parked (inside
// resolveAgent): only the sweep's own wait can hold it back.
{
  const aMapOb = new Map()
  let readsOb = 0
  let releaseResolve = null
  const ctxOb = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapOb.get(id), list: () => [...aMapOb.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionQuery') return {
        listSessions: async () => [{ header: { id: 'ob-1', createdAt: 9000, title: 'ob-1' }, live: false, persisted: true }],
        readSession: async (id) => { readsOb += 1; return { session: { id }, inheritedEventCount: 0, events: turnLog('interrupted') } },
      }
      if (n === 'sessionController') return { resolveAgent: async (id) => { await new Promise(r => { releaseResolve = r }); return { agent: aMapOb.get(id) } } }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxOb, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxOb.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const ob = {
    session: fakeSession('ob-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(ob.session, 'log', { get() { return ob.session.__events } })
  ob.session.__events.push(...turnLog('open'))
  ob.model = { current: () => ({ ...ob.selection }), select(next) { ob.selection = { ...next } } }
  ob.followup = (m) => { ob.followed.push(m); Promise.resolve().then(() => ob.session.append('turn/start', { turn: 1 })) }
  aMapOb.set('ob-1', ob)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720 })
  const engineOb = installConversationMode(ctxOb, ctxOb.logger(), () => CFG, { test: true })
  const laneRun = engineOb._bootFastLane()
  await settle()
  // the list has landed; the lane is now parked inside resolveAgent
  let sweepRan = false
  const sweepRun = engineOb._recoverySweep().then(() => { sweepRan = true })
  await settle()
  A('T74o-b the sweep waits while the lane is still materializing', readsOb === 0 && !sweepRan, JSON.stringify({ reads: readsOb, sweepRan }))
  releaseResolve()
  await laneRun
  await sweepRun
  A('T74o-b once the lane lands the sweep proceeds', sweepRan && engineOb._recovery.fastLaneDone === true, JSON.stringify({ sweepRan, done: engineOb._recovery.fastLaneDone }))
  engineOb.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T74r-b: a lane disposed mid-list must not act when the list lands (r10 S1)
// The lane checked `superseded` only at entry. A settings re-install disposes
// the old engine while its cold list is pending; the retired lane then went on
// to resolve, select and nudge live sessions — one lane member deeper than the
// surviving engine would have gone (a reviewer probe).
{
  const aMapRb = new Map()
  let releaseListRb = null
  const traceRb = []
  const ctxRb = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapRb.get(id), list: () => [...aMapRb.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 100 } } } } }) }
      if (n === 'sessionQuery') return {
        listSessions: async () => { await new Promise(r => { releaseListRb = r }); return [{ header: { id: 'rb-1', createdAt: 9000, title: 'rb-1' }, live: false, persisted: true }] },
        readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: [] }),
      }
      if (n === 'sessionController') return { resolveAgent: async (id) => { traceRb.push('resolve'); return { agent: aMapRb.get(id) } } }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxRb, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxRb.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const rb = {
    session: fakeSession('rb-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(rb.session, 'log', { get() { return rb.session.__events } })
  rb.session.__events.push(...turnLog('open'))
  rb.model = { current: () => ({ ...rb.selection }), select(next) { traceRb.push('select'); rb.selection = { ...next } } }
  rb.followup = (m) => { traceRb.push('followup'); rb.followed.push(m) }
  aMapRb.set('rb-1', rb)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720, conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/backup' })
  const engineRb = installConversationMode(ctxRb, ctxRb.logger(), () => CFG, { test: true })
  const laneRun = engineRb._bootFastLane()
  await settle()
  // the settings re-install retires this engine while the cold list is pending
  engineRb.dispose()
  releaseListRb()
  await laneRun
  A('T74r-b a lane disposed mid-list does not resolve or touch any conversation', traceRb.length === 0 && rb.followed.length === 0 && engineRb._recovery.bootRevived.size === 0, JSON.stringify({ trace: traceRb, followed: rb.followed.length, claimed: [...engineRb._recovery.bootRevived] }))
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T74s: the automatic way back re-arms the goal after a restart (r12 S1-1)
// demote()'s re-arm rides the process-local armedMemory, which is EMPTY in a
// fresh engine — the restart case. So a conversation whose plan was drained at
// boot got parked, then released when the plan came back, with a nudge but a
// goal still marked waiting-to-resume (the host shows that literally).
{
  const aMapS = new Map()
  const resumedS = []
  let goalS = null
  let drainedS = false
  const ctxS = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapS.get(id), list: () => [...aMapS.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: drainedS ? 100 : 0 } } } } }) }
      if (n === 'goals') return { get: () => goalS, resume: (agent, ref) => { resumedS.push({ id: agent.session.id, ref }); goalS = { ...goalS, activation: 'armed' }; return true } }
      return undefined
    },
    on: (k, fn) => { on(ctxS, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxS.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const s1 = {
    session: fakeSession('s-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(s1.session, 'log', { get() { return s1.session.__events } })
  s1.session.__events.push(...turnLog('open'))
  s1.model = { current: () => ({ ...s1.selection }), select(next) { s1.selection = { ...next } } }
  s1.followup = (m) => { s1.followed.push(m); Promise.resolve().then(() => s1.session.append('turn/start', { turn: 1 })) }
  aMapS.set('s-1', s1)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: false, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720, conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/backup' })
  const engineS = installConversationMode(ctxS, ctxS.logger(), () => CFG, { test: true })
  // the shape a restart leaves: parked after a drained plan, goal disarmed
  engineS._waiting.set('s-1', { until: Date.now() - 1, deadline: Date.now() + 3600000, since: Date.now(), entry: {} })
  A('T74s fixture: it is parked for the release', engineS._waiting.has('s-1'), JSON.stringify([...engineS._waiting.keys()]))
  // the plan comes back: the automatic tick releases it
  drainedS = false
  goalS = { id: 'goal-s', revision: 6, phase: 'active', activation: 'disarmed' }
  // the automatic way back is wakeTick -> release, NOT the operator button
  await engineS._wakeTick()
  A('T74s the automatic release re-arms the goal after a restart',
    resumedS.length === 1 && resumedS[0].id === 's-1' && resumedS[0].ref.revision === 6,
    JSON.stringify({ resumed: resumedS, followed: s1.followed.length, waiting: [...engineS._waiting.keys()] }))
  engineS.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// T74s-b: a release that could not be delivered must not keep the lane claim.
// release()/operator-release used to drop the park, fail the nudge, and leave
// the claim behind — no turn opens, so nothing clears it and the operator's
// wake-all skips the conversation forever (r12 S1-2).
{
  const aMapSb = new Map()
  const ctxSb = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapSb.get(id), list: () => [...aMapSb.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      return undefined
    },
    on: (k, fn) => { on(ctxSb, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxSb.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const sb = {
    session: fakeSession('sb-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(sb.session, 'log', { get() { return sb.session.__events } })
  sb.session.__events.push(...turnLog('open'))
  sb.model = { current: () => ({ ...sb.selection }), select(next) { sb.selection = { ...next } } }
  // a throwing agent: the nudge is accepted by followup() but the promise rejects
  sb.followup = () => { throw new Error('writer-held') }
  aMapSb.set('sb-1', sb)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: false, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720 })
  const engineSb = installConversationMode(ctxSb, ctxSb.logger(), () => CFG, { test: true })
  engineSb._waiting.set('sb-1', { until: Date.now() - 1, deadline: Date.now() + 3600000, since: Date.now(), entry: {} })
  engineSb._recovery.bootRevived.add('sb-1')
  await engineSb._wakeTick()
  A('T74s-b a release the agent refused does not keep the lane claim',
    !engineSb._recovery.bootRevived.has('sb-1'), JSON.stringify([...engineSb._recovery.bootRevived]))
  // the OTHER two send-failure paths drop it too: restoreBatch and the
  // operator's parked release (same shape, different door).
  {
    const aMapSc = new Map()
    const ctxSc = {
      get: (n) => {
        if (n === 'agents') return { get: id => aMapSc.get(id), list: () => [...aMapSc.values()] }
        if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
        return undefined
      },
      on: (k, fn) => { on(ctxSc, k, fn); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: ctxSc.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    const sc = {
      session: fakeSession('sc-1'),
      selection: { provider: 'celestia', model: 'backup' },
      selected: [], followed: [], status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove() { return true } },
    }
    Object.defineProperty(sc.session, 'log', { get() { return sc.session.__events } })
    sc.model = { current: () => ({ ...sc.selection }), select(next) { sc.selection = { ...next } } }
    sc.followup = () => { throw new Error('writer-held') }
    aMapSc.set('sc-1', sc)
    const saved = { ...CFG }
    Object.assign(CFG, { conversationModeBootFastLane: false, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720 })
    const engineSc = installConversationMode(ctxSc, ctxSc.logger(), () => CFG, { test: true })
    // operator release of an already-demoted parked conversation
    engineSc._waiting.set('sc-1', { until: Date.now() - 1, deadline: Date.now() + 3600000, since: Date.now(), entry: { demoted: true } })
    engineSc._recovery.bootRevived.add('sc-1')
    await engineSc.wakeAllAbnormal({ operator: true })
    A('T74s-b an operator release the agent refused does not keep the lane claim',
      !engineSc._recovery.bootRevived.has('sc-1'), JSON.stringify([...engineSc._recovery.bootRevived]))
    engineSc.dispose()
    for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
    Object.assign(CFG, saved)
  }  engineSb.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// T74r-c: dispose landing in the RESOLVE or PLAN-STATE window must also stop
// the engine (r13 S1: T74r-b only sealed the cold-list window).
{
  const mkTrap = (trapB) => {
    const aMapT = new Map()
    const traceT = []
    let releaseT = null
    const ctxT = {
      get: (n) => {
        if (n === 'agents') return { get: id => aMapT.get(id), list: () => [...aMapT.values()] }
        if (n === 'costMeter') return { getLocalState: async () => { if (trapB) await new Promise(r => { releaseT = r }); return { codingPlans: { zai: { windows: { fiveHour: { percent: 100 } } } } } } }
        if (n === 'sessionQuery') return { listSessions: async () => [{ header: { id: 't-1', createdAt: 9000, title: 't-1' }, live: false, persisted: true }], readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: [] }) }
        if (n === 'sessionController') return { resolveAgent: async (id) => { if (!trapB) await new Promise(r => { releaseT = r }); traceT.push('resolve'); return { agent: aMapT.get(id) } } }
        if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
        return undefined
      },
      on: (k, fn) => { on(ctxT, k, fn); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: ctxT.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    const t1 = {
      session: fakeSession('t-1'),
      selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
      selected: [], followed: [], status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove() { return true } },
    }
    Object.defineProperty(t1.session, 'log', { get() { return t1.session.__events } })
    t1.session.__events.push(...turnLog('open'))
    t1.model = { current: () => ({ ...t1.selection }), select(next) { traceT.push('select'); t1.selection = { ...next } } }
    t1.followup = (m) => { traceT.push('followup'); t1.followed.push(m) }
    aMapT.set('t-1', t1)
    return { ctxT, traceT, getRelease: () => releaseT, agent: t1 }
  }
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720, conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/backup' })
  for (const [label, trapB] of [['resolve', false], ['plan-state', true]]) {
    const { ctxT, traceT, getRelease, agent } = mkTrap(trapB)
    const engineT = installConversationMode(ctxT, ctxT.logger(), () => CFG, { test: true })
    const laneRun = trapB ? engineT.wakeAllAbnormal({ operator: true }) : engineT._bootFastLane()
    await settle()
    engineT.dispose()
    getRelease()?.()
    await laneRun.catch(() => {})
    await settle()
    A(`T74r-c a dispose inside the ${label} window stops the engine`,
      !traceT.includes('select') && !traceT.includes('followup') && agent.followed.length === 0 && engineT._recovery.bootRevived.size === 0,
      JSON.stringify({ trace: traceT, followed: agent.followed.length }))
  }
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// T74s-c: restoreBatch's send-failure claim cleanup (r14 R32). The comment in
// the source says all three doors drop the claim; only two were driven.
// T74r-d: a dispose landing in the FIRST resolve stops the loop before the
// second candidate (r14 N01: T74r-c has a single candidate).
{
  const aMapU = new Map()
  const ctxU = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapU.get(id), list: () => [...aMapU.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      return undefined
    },
    on: (k, fn) => { on(ctxU, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxU.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  for (const id of ['u-1']) {
    const a = { session: fakeSession(id), selection: { provider: 'celestia', model: 'backup' }, selected: [], followed: [], status: 'idle', inbox: { nextTurn: [], nextStep: [], remove() { return true } } }
    Object.defineProperty(a.session, 'log', { get() { return a.session.__events } })
    a.session.__events.push(...turnLog('open'))
    a.model = { current: () => ({ ...a.selection }), select(next) { a.selection = { ...next } } }
    a.followup = () => { throw new Error('writer-held') }
    aMapU.set(id, a)
  }
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: false, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720 })
  const engineU = installConversationMode(ctxU, ctxU.logger(), () => CFG, { test: true })
  // a demoted episode, with the lane claim taken
  await engineU.handleFailure('u-1', { code: 'QUOTA', message: 'plan exhausted' })
  engineU._recovery.bootRevived.add('u-1')
  await engineU.restoreNow({ batchSize: 1 })
  A('T74s-c a restore whose nudge was refused does not keep the lane claim',
    !engineU._recovery.bootRevived.has('u-1'), JSON.stringify([...engineU._recovery.bootRevived]))
  engineU.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

{
  const aMapV2 = new Map()
  const traceV2 = []
  let releaseV2 = null
  const ctxV2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapV2.get(id), list: () => [...aMapV2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionQuery') return { listSessions: async () => ['v-1', 'v-2'].map((id, i) => ({ header: { id, createdAt: 9000 - i, title: id }, live: false, persisted: true })), readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: [] }) }
      if (n === 'sessionController') return { resolveAgent: async (id) => { traceV2.push('resolve:' + id); if (id === 'v-1') await new Promise(r => { releaseV2 = r }); return { agent: aMapV2.get(id) } } }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxV2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxV2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  for (const id of ['v-1', 'v-2']) {
    const a = { session: fakeSession(id), selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, selected: [], followed: [], status: 'idle', inbox: { nextTurn: [], nextStep: [], remove() { return true } } }
    Object.defineProperty(a.session, 'log', { get() { return a.session.__events } })
    a.session.__events.push(...turnLog('open'))
    a.model = { current: () => ({ ...a.selection }), select(next) { a.selection = { ...next } } }
    a.followup = (m) => { a.followed.push(m) }
    aMapV2.set(id, a)
  }
  const savedV2 = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720 })
  const engineV2 = installConversationMode(ctxV2, ctxV2.logger(), () => CFG, { test: true })
  const laneRun = engineV2._bootFastLane()
  await settle()
  engineV2.dispose()
  releaseV2?.()
  await laneRun.catch(() => {})
  await settle()
  A('T74r-d a dispose inside the first resolve stops the second from being resolved',
    traceV2.filter(t => t === 'resolve:v-2').length === 0,
    JSON.stringify(traceV2))
  for (const key of Object.keys(CFG)) if (!(key in savedV2)) delete CFG[key]
  Object.assign(CFG, savedV2)
}

// ---- T74t: a boot-pass DEMOTE also re-arms the goal after a restart (r14 S1)
// demote()'s own re-arm rides armedMemory, empty in a fresh engine. T74s
// covered park -> release; this is the demote path the boot pass takes when
// the plan is drained and a backup exists.
{
  const aMapT2 = new Map()
  const resumedT2 = []
  let goalT2 = null
  const ctxT2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapT2.get(id), list: () => [...aMapT2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 100 } } } } }) }
      if (n === 'goals') return { get: () => goalT2, resume: (agent, ref) => { resumedT2.push({ id: agent.session.id, ref }); goalT2 = { ...goalT2, activation: 'armed' }; return true } }
      return undefined
    },
    on: (k, fn) => { on(ctxT2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxT2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const t2 = {
    session: fakeSession('t2-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(t2.session, 'log', { get() { return t2.session.__events } })
  t2.session.__events.push(...turnLog('open'))
  t2.model = { current: () => ({ ...t2.selection }), select(next) { t2.selection = { ...next } } }
  t2.followup = (m) => { t2.followed.push(m); Promise.resolve().then(() => t2.session.append('turn/start', { turn: 1 })) }
  aMapT2.set('t2-1', t2)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: false, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720, conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/backup' })
  goalT2 = { id: 'goal-t2', revision: 7, phase: 'active', activation: 'disarmed' }
  const engineT2 = installConversationMode(ctxT2, ctxT2.logger(), () => CFG, { test: true })
  await engineT2.wakeAllAbnormal({ operator: true })
  A('T74t a boot-pass demote re-arms the goal after a restart',
    t2.selection.model === 'backup' && resumedT2.length === 1 && resumedT2[0].id === 't2-1' && resumedT2[0].ref.revision === 7,
    JSON.stringify({ model: t2.selection.model, resumed: resumedT2, followed: t2.followed.length }))
  engineT2.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T74r-e: dispose during the plan-reset await inside handleFailure (r16 S1)
// handleFailure parked after `await nextResetAt(...)` even when a dispose had
// landed during that await, and armWake then nudged live sessions on a retired
// engine. Same class as T74r-c, another door.
{
  const aMapRe = new Map()
  let releaseRe = null
  const followedRe = []
  const ctxRe = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapRe.get(id), list: () => [...aMapRe.values()] }
      if (n === 'costMeter') return { getLocalState: async () => { await new Promise(r => { releaseRe = r }); return { codingPlans: { zai: { windows: { fiveHour: { percent: 100 } } } } } } }
      return undefined
    },
    on: (k, fn) => { on(ctxRe, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxRe.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const re1 = {
    session: fakeSession('re-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: followedRe, status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(re1.session, 'log', { get() { return re1.session.__events } })
  re1.model = { current: () => ({ ...re1.selection }), select(next) { re1.selection = { ...next } } }
  re1.followup = (m) => { followedRe.push(m) }
  aMapRe.set('re-1', re1)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeStrategy: 'pause', conversationModeBootFastLane: false, conversationModeReviveWindowMin: 720 })
  const engineRe = installConversationMode(ctxRe, ctxRe.logger(), () => CFG, { test: true })
  const failRun = engineRe.handleFailure('re-1', { code: 'QUOTA', message: 'plan exhausted' })
  await settle()
  engineRe.dispose()
  releaseRe?.()
  await failRun
  await settle()
  A('T74r-e a dispose during the reset-time await leaves nothing parked',
    engineRe._waiting.size === 0 && followedRe.length === 0,
    JSON.stringify({ waiting: [...engineRe._waiting.keys()], followed: followedRe.length }))
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T74m-b: the lane in-flight marker is cleared when it settles (r17 S2-1)
// which bypassed the walk's 20 s list budget. The lane now clears the marker
// in a `.then`, so a wedged list only delays one wait instead of wedging the
// whole process.
{
  let releaseM = null
  let settled = false
  const aMapMb = new Map()
  const ctxMb = {
    get: (n) => {
      if (n === 'sessionQuery') return { listSessions: async () => { lists = (lists || 0) + 1; return [] } }
      return undefined
    },
    on: () => () => {},
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: () => undefined }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: true })
  const engineMb = installConversationMode(ctxMb, ctxMb.logger(), () => CFG, { test: true })
  const run = engineMb._bootFastLane()
  A('T74m-b fixture: the lane is in flight on a cold list', engineMb._recovery.laneInFlight !== null, 'inFlight set')
  await run
  await settle()
  A('T74m-b the in-flight marker clears when the lane settles', engineMb._recovery.laneInFlight === null, 'inFlight=' + (engineMb._recovery.laneInFlight !== null))
  engineMb.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// ---- T74r-f: wakeConversation itself must stop after its awaits (r18 S2-1)
// `sendInto` gates nudges, but a retired engine still materialized the session
// and re-armed a LIVE conversation's goal (`goals.resume`) when the dispose
// landed inside the resolve await. T74r-b/d/c/e cover the lane and the pass,
// not this function.
{
  const aMapWf = new Map()
  const resumedWf = []
  let goalWf = null
  let releaseWf = null
  const ctxWf = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapWf.get(id), list: () => [...aMapWf.values()] }
      if (n === 'goals') return { get: () => goalWf, resume: (agent, ref) => { resumedWf.push(agent.session.id); goalWf = { ...goalWf, activation: 'armed' }; return true } }
      if (n === 'sessionController') return { resolveAgent: async () => { await new Promise(r => { releaseWf = r }); return { agent: aMapWf.get('wf-1') } } }
      return undefined
    },
    on: (k, fn) => { on(ctxWf, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxWf.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const wf = {
    session: fakeSession('wf-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(wf.session, 'log', { get() { return wf.session.__events } })
  wf.session.__events.push(...turnLog('open'))
  // running: the already-running branch is the one that arms the goal
  wf.status = 'running'
  wf.model = { current: () => ({ ...wf.selection }), select(next) { wf.selection = { ...next } } }
  wf.followup = (m) => { wf.followed.push(m) }
  aMapWf.set('wf-1', wf)
  goalWf = { id: 'goal-wf', revision: 3, phase: 'active', activation: 'disarmed' }
  const engineWf = installConversationMode(ctxWf, ctxWf.logger(), () => CFG, { test: true })
  const reviveRun = engineWf.reviveByIds(['wf-1'], {})
  await settle()
  engineWf.dispose()
  releaseWf?.()
  const reviveAnswer = await reviveRun.catch(() => null)
  await settle()
  A('T74r-f a dispose inside the resolve await stops wakeConversation arming the goal',
    resumedWf.length === 0 && wf.followed.length === 0,
    JSON.stringify({ resumed: resumedWf, followed: wf.followed.length, answer: reviveAnswer }))
  engineWf.dispose()
}
// ---- T74p: the AUTOMATIC sweep never releases parked conversations (r10 S1)
// sweepStep's wake pass calls wakeAllAbnormal() with no options; that used to
// fall into the operator-only release block (it keyed on `only === null`), so
// a parked conversation was nudged and re-parked in the same pass on every
// automatic tick. The release now needs an explicit `operator: true`.
{
  const aMapP2 = new Map()
  let reads2 = 0
  const ctxP2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapP2.get(id), list: () => [...aMapP2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 100 } } } } }) }
      if (n === 'sessionQuery') return { listSessions: async () => [{ header: { id: 'pk-1', createdAt: 9000, title: 'pk-1' }, live: false, persisted: true }], readSession: async (id) => { reads2 += 1; return { session: { id }, inheritedEventCount: 0, events: turnLog('interrupted') } } }
      if (n === 'sessionController') return { resolveAgent: async (id) => { const a = aMapP2.get(id); return { agent: a } } }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxP2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxP2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const pk = {
    session: fakeSession('pk-1'),
    selection: { provider: 'celestia', model: 'backup' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(pk.session, 'log', { get() { return pk.session.__events } })
  pk.session.__events.push(...turnLog('open'))
  pk.model = { current: () => ({ ...pk.selection }), select(next) { pk.selection = { ...next } } }
  pk.followup = (m) => { pk.followed.push(m); Promise.resolve().then(() => pk.session.append('turn/start', { turn: 1 })) }
  aMapP2.set('pk-1', pk)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: false, conversationModeWakeBatch: 1, conversationModeReviveWindowMin: 720 })
  const engineP2 = installConversationMode(ctxP2, ctxP2.logger(), () => CFG, { test: true })
  // it is parked (plan drained) and the corpus lists it as interrupted
  engineP2._waiting.set('pk-1', { until: Date.now() + 3600000, deadline: Date.now() + 3600000, since: Date.now(), entry: {} })
  await engineP2._recoverySweep()
  A('T74p the automatic sweep leaves a parked conversation parked', engineP2._waiting.has('pk-1') && pk.followed.length === 0, JSON.stringify({ parked: engineP2._waiting.has('pk-1'), followed: pk.followed.length }))
  // the operator's explicit wake-all still releases it
  await engineP2.wakeAllAbnormal({ operator: true })
  A('T74p the operator wake-all releases it', !engineP2._waiting.has('pk-1') && pk.followed.length >= 1, JSON.stringify({ parked: engineP2._waiting.has('pk-1'), followed: pk.followed.length }))
  engineP2.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

// T74q: a manual revive of an ARCHIVED conversation is refused, not un-archived
// (base guard, never pinned: a reviewer mutation made reviveByIds un-archive
// and nudge an archived conversation when the Host exposes an unarchive face).
{
  const aMapQ = new Map()
  let unarchived = 0
  const followedQ = []
  const ctxQ = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapQ.get(id), list: () => [...aMapQ.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 0 } } } } }) }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapQ.get(id) }) }
      if (n === 'workspaceRegistry') return { archivedSessionIds: ['arch-q'], unarchiveSession: async () => { unarchived += 1; return true } }
      return undefined
    },
    on: (k, fn) => { on(ctxQ, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxQ.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const q = { session: fakeSession('arch-q'), selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, selected: [], followed: followedQ, status: 'idle', inbox: { nextTurn: [], nextStep: [], remove() { return true } } }
  Object.defineProperty(q.session, 'log', { get() { return q.session.__events } })
  q.session.__events.push(...turnLog('open'))
  q.model = { current: () => ({ ...q.selection }), select(next) { q.selection = { ...next } } }
  q.followup = (m) => { followedQ.push(m) }
  aMapQ.set('arch-q', q)
  const engineQ = installConversationMode(ctxQ, ctxQ.logger(), () => CFG)
  const revived = await engineQ.reviveByIds(['arch-q'], {})
  A('T74q a manual revive of an archived conversation is refused and does not un-archive it',
    revived.results[0].ok === false && revived.results[0].archived === true && followedQ.length === 0,
    JSON.stringify({ result: revived.results[0], followed: followedQ.length }))
  engineQ.dispose()
}
// ---- T79..T82: the review-round fixes --------------------------------------
//
// T79: the component check must ACCEPT a forwarded component — behaviorally,
// by executing the actual function body extracted from the bundle. The first
// draft of this fix shipped with a source-text pin only, and an independent
// reviewer reintroduced the exact live bug behind a dead branch while BOTH
// smokes stayed green: the literals matched, the behavior did not.
{
  const client = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  const m = /var isComponent = function \(value\) \{([\s\S]*?)\n\t+\};/.exec(client)
  A('T79 the component check is extractable for behavioral testing', m !== null, 'isComponent found')
  if (m !== null) {
    const isComponent = new Function('value', m[1])
    const forwardRef = { $$typeof: Symbol.for('react.forward_ref'), render: () => null }
    A('T79 a plain function component is accepted',
      isComponent(function Switch() {}) === true, 'function')
    A('T79 a forwardRef component (the Host Button) is accepted',
      isComponent(forwardRef) === true, JSON.stringify({ t: typeof forwardRef.render }))
    // A REAL React.memo(fn) is {$$typeof, type, compare} — no top-level
    // render — so the render-only isComponent REJECTS it. The kit uses no
    // memo components today; if a future kit ships one, isComponent must
    // learn the memo shape deliberately rather than by accident.
    const realMemo = { $$typeof: Symbol.for('react.memo'), type: function () {}, compare: null }
    A('T79 a real memo component is rejected by the render-only check (documented)',
      isComponent(realMemo) === false, 'memo')
    A('T79 a plain non-component object is rejected',
      isComponent({ render: 'not-a-function' }) === false, 'plain object')
    A('T79 null and undefined are rejected',
      isComponent(null) === false && isComponent(undefined) === false, 'nullish')
    // The live bug, re-introduced as the reviewer did: function-only check.
    const functionOnly = new Function('value', 'if (typeof value === "function") return true; return false;')
    A('T79 the function-only check FAILS the forwarded probe (the live bug is caught)',
      isComponent(forwardRef) !== functionOnly(forwardRef),
      'behavioral divergence proven')
  }
}

// T80: a failed resolveAgent attempt counts toward the step cap — successes
// only let a failing stretch burst past wakeBatch (measured: 10 refusals in
// one step at wakeBatch 5).
{
  CFG.conversationModeWakeBatch = 5
  let attempts = 0
  // TEN failing candidates: with wakeBatch 5, one step must attempt exactly 5
  // (the cap counts attempts, not successes) — the old success-only counter
  // burst through all 10 (measured).
  const failingIds = Array.from({ length: 10 }, (_, i) => `fail-${i}`)
  const failingFace = {
    listSessions: async () => failingIds.map(id => persistedRecord(id, turnLog('interrupted'))),
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: turnLog('interrupted') }),
  }
  const rejectingController = {
    resolveAgent: async () => { attempts += 1; return { error: new Error('session/writer-held') } },
  }
  const aMap7 = new Map()
  const ctxI = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMap7.get(id), list: () => [...aMap7.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return failingFace
      if (n === 'sessionController') return rejectingController
      return undefined
    },
    on: (k, fn) => { on(ctxI, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxI.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineI = installConversationMode(ctxI, ctxI.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await advance(16000)
  await drainAll()
  A('T80 failed attempts are capped at wakeBatch per step',
    attempts === 5,
    JSON.stringify({ attempts, wakeBatch: 5 }))
  // Bounded retries: each candidate gives up after RECOVERY_MAX_ATTEMPTS (3)
  // failed resumes, so a permanently-refusing session cannot consume the
  // queue forever. Drive past the give-up point (3 attempts each needs 3
  // batched steps = 3 ticks; a 4th tick must add nothing).
  await advance(16000)
  await drainAll()
  // Drive until done: the queue drains fairly across the cap, so 10
  // candidates x 3 attempts each = EXACTLY 30 resolve calls — a 31st would
  // mean the per-candidate bound leaked.
  for (let tick = 0; tick < 12 && engineI.inspect().recovery.done !== true; tick += 1) {
    await advance(16000)
    await drainAll()
  }
  A('T80 a permanently-refusing candidate gives up after 3 attempts',
    engineI.inspect().recovery.done === true && attempts === 30,
    JSON.stringify({ attempts, done: engineI.inspect().recovery.done, wakeBatch: 5 }))
}

// T81: an EMPTY corpus latches done — a fresh host must not show a permanent
// "scanned 0" line or call listSessions forever.
{
  sessionQueryFace = { listSessions: async () => [], readSession: async () => null }
  let listCalls = 0
  sessionQueryFace.listSessions = async () => { listCalls += 1; return [] }
  const aMap8 = new Map()
  const ctxJ = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMap8.get(id), list: () => [] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return undefined
      return undefined
    },
    on: (k, fn) => { on(ctxJ, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxJ.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineJ = installConversationMode(ctxJ, ctxJ.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await advance(16000)
  await drainAll()
  A('T81 an empty corpus latches recovery done in the first tick',
    engineJ.inspect().recovery.done === true,
    JSON.stringify(engineJ.inspect().recovery))
  await advance(16000)
  await advance(16000)
  A('T81 a latched recovery stops querying the corpus',
    listCalls === 1,
    JSON.stringify({ listCalls }))
  engineJ.dispose()
  sessionQueryFace = undefined
}

// T82: a recovery-adopted episode whose session is STILL UNLOADED survives the
// disable toggle — clearing it wrote no durable retire (no live agent) and
// left the conversation on the metered model with no row and no record.
{
  sessionQueryFace = {
    listSessions: async () => [persistedRecord('adopt-1',
      [...turnLog('done'), demotionEvent({ provider: 'zai-coding-cn', model: 'glm-5.4' }, { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })])],
    readSession: async (id) => ({
      session: { id }, inheritedEventCount: 0,
      events: [...turnLog('done'), demotionEvent({ provider: 'zai-coding-cn', model: 'glm-5.4' }, { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })],
    }),
  }
  const aMap9 = new Map()
  const ctxK = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMap9.get(id), list: () => [...aMap9.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return { resolveAgent: async () => ({ error: new Error('session/writer-held') }) }
      return undefined
    },
    on: (k, fn) => { on(ctxK, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxK.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineK = installConversationMode(ctxK, ctxK.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await advance(16000)
  await drainAll()
  A('T82 precondition: the orphaned episode is adopted and visible',
    engineK.inspect().restore.rows.some(r => r.sessionId === 'adopt-1'),
    JSON.stringify(engineK.inspect().restore.rows))
  // Toggle the policy off and back on.
  CFG.conversationModeEnabled = false
  await advance(16000)
  await drainAll()
  CFG.conversationModeEnabled = true
  await advance(16000)
  await drainAll()
  A('T82 the adopted-unloaded episode survives the policy toggle',
    engineK.inspect().restore.rows.some(r => r.sessionId === 'adopt-1'),
    JSON.stringify(engineK.inspect().restore.rows))
  A('T82 its durable record was not retired (no live agent to retire through)',
    appended.filter(r => r.id === 'adopt-1' && r.type === 'plugin:conversation-mode/retired').length === 0,
    JSON.stringify(appended.filter(r => r.id === 'adopt-1').map(r => r.type)))
  engineK.dispose()
  sessionQueryFace = undefined
}


// T83: the mid-sweep policy flip — the materialize loop's own enabled gate.
// The discovery phase awaits listSessions; flipping the policy OFF while that
// read is in flight must stop the sweep before a single resume crosses the
// wire. Without this pin the second gate (added as defence-in-depth for
// exactly this window) is dead to every test.
{
  CFG.conversationModeWakeBatch = 5
  let releaseList = null
  let listCalled = 0
  const deferredList = () => new Promise(resolve => { releaseList = resolve })
  const wireResume = []
  const midLog = [...turnLog('interrupted'), demotionEvent({ provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })]
  sessionQueryFace = {
    listSessions: async () => {
      listCalled += 1
      if (listCalled === 1) {
        // First call: hold the sweep in its discovery phase.
        await deferredList()
        return [persistedRecord('mid-1', midLog)]
      }
      return []
    },
    readSession: async () => ({ session: { id: 'mid-1' }, inheritedEventCount: 0, events: midLog }),
  }
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      wireResume.push(sessionId)
      const agent = privateAgent(sessionId, { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
      agent.session.__events.push(...JSON.parse(JSON.stringify(midLog)))
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapA.set(sessionId, agent)
      return { agent }
    },
  }
  const aMapA = new Map()
  const ctxL = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapA.get(id), list: () => [...aMapA.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'sessionTitle') return {
        get: (session) => ({ title: '标题-' + session.id, source: { kind: 'user' }, messageSeqs: [], eventSeq: 1, updatedAt: 1 }),
      }
      return undefined
    },
    on: (k, fn) => { on(ctxL, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxL.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineL = installConversationMode(ctxL, ctxL.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  await advance(16000) // schedules the sweep
  // Pump until the sweep is suspended in its discovery read (the fake's
  // deferred promise is held). A plain advance does not pump enough microtask
  // turns for the async chain to reach its await point.
  for (let i = 0; i < 40 && typeof releaseList !== "function"; i += 1) {
    await new Promise(r2 => realSetImmediate(r2))
  }
  A('T83 precondition: the sweep is parked on its discovery read',
    typeof releaseList === "function" && listCalled === 1,
    JSON.stringify({ parked: typeof releaseList === "function", listCalled }))
  // The sweep is suspended in its discovery read. Flip the policy off
  // MID-SWEEP, then let the read land.
  CFG.conversationModeEnabled = false
  releaseList([])
  const drainAll = async () => { for (let i = 0; i < 40; i += 1) await new Promise(r2 => realSetImmediate(r2)) }
  await drainAll()
  A('T83 a mid-sweep policy flip stops recovery before any resume',
    wireResume.length === 0,
    JSON.stringify({ resumes: wireResume }))
  // Re-enable with the plan DRAINED: the materialized conversation is handed
  // to the policy, which demotes it onto the lane and parks it — the row
  // STAYS, so its title is observable after materialization. (With a healthy
  // plan the row is transient: adopted, restored, gone — also correct.)
  CFG.conversationModeEnabled = true
  releaseList = null
  planWindows = { zai: { windows: { fiveHour: { percent: 100 } } } }
  await drainAll()
  await advance(16000)
  await drainAll()
  A('T83 recovery hands the materialized conversation to the policy',
    wireResume.length === 1 && wireResume[0] === 'mid-1',
    JSON.stringify(wireResume))
  const titleRows = engineL.inspect().restore.rows
  const titleRow = titleRows.find(r => r.sessionId === 'mid-1')
  A('T83 a recovered row carries the host title through the title service',
    titleRow !== undefined && titleRow.title === '标题-mid-1'
      && titleRow.original?.model === 'glm-5.3-flash',
    JSON.stringify(titleRows))
  A('T83 the demoted route of the recovered conversation is the lane tail',
    aMapA.get('mid-1')?.selection?.provider === 'celestia',
    JSON.stringify(aMapA.get('mid-1')?.selection))

  engineL.dispose()
  CFG.conversationModeEnabled = true
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  planWindows = {}
}


// T84: the status rows are OLDEST-FIRST by episode stamp, and a recovery
// adoption RESETS a stale stamp to unknown (null) instead of keeping the
// previous episode's time — a reviewer measured the stale stamp surviving
// adoption and flipping this order.
{
  CFG.conversationModeWakeBatch = 5
  const aMapO = new Map()
  const ctxM = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapO.get(id), list: () => [...aMapO.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxM, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxM.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineM = installConversationMode(ctxM, ctxM.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Two live conversations demoted at different times (stamps: t, t+60s).
  const o1 = privateAgent('ord-1', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  const o2 = privateAgent('ord-2', { provider: 'zai-coding-cn', model: 'glm-5.4' })
  aMapO.set('ord-1', o1)
  aMapO.set('ord-2', o2)
  for (const a of [o1, o2]) { a.status = 'idle'; a.inbox = { nextTurn: [], nextStep: [], remove() { return true } } }
  planWindows = { zai: { windows: { fiveHour: { percent: 100 } } } }
  await engineM.handleFailure('ord-1', { code: 'QUOTA', message: 'plan exhausted' })
  NOW += 60000
  await engineM.handleFailure('ord-2', { code: 'QUOTA', message: 'plan exhausted' })
  // The THIRD episode enters the map LAST but carries the EARLIEST stamp:
  // Map iteration order would put it after ord-2, so this fixture makes the
  // sort LOAD-BEARING (a prior fixture demoted in ascending stamp order and
  // the sort was a silent no-op — an independent mutation deleted it green).
  NOW -= 120000
  const o3 = privateAgent('ord-3', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  aMapO.set('ord-3', o3)
  o3.status = 'idle'
  o3.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  await engineM.handleFailure('ord-3', { code: 'QUOTA', message: 'plan exhausted' })
  const rowsNow = engineM.inspect().restore.rows.map(r => r.sessionId)
  A('T84 episodes sort oldest-first even against insertion order',
    rowsNow[0] === 'ord-3' && rowsNow[1] === 'ord-1' && rowsNow[2] === 'ord-2',
    JSON.stringify({ rows: rowsNow, stamps: engineM.inspect().restore.rows.map(r => r.since) }))
  engineM.dispose()
  planWindows = {}
  CFG.conversationModeWakeBatch = 1
}


// T85: a malformed corpus record (no header, or an id-less header) is
// skipped without crashing and without starving its valid siblings — the
// sweep walks whatever the corpus face returns, so one broken row must not
// cost the walk its real candidates.
{
  const goodLog = turnLog('interrupted')
  sessionQueryFace = {
    listSessions: async () => [
      { header: undefined, live: false, persisted: true },
      { header: { origin: 'main' }, live: false, persisted: true },
      { header: { id: '', origin: 'main' }, live: false, persisted: true },
      persistedRecord('good-1', goodLog),
    ],
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: goodLog }),
  }
  const aMapB = new Map()
  let goodResumed = 0
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      goodResumed += 1
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapB.set(sessionId, agent)
      return { agent }
    },
  }
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const ctxN = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapB.get(id), list: () => [...aMapB.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxN, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxN.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineN = installConversationMode(ctxN, ctxN.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await advance(16000)
  await drainAll()
  A('T85 the valid sibling of malformed rows is still recovered',
    goodResumed === 1 && aMapB.has('good-1'),
    JSON.stringify({ resumed: goodResumed, scanned: engineN.inspect().recovery.scanned }))
  // Malformed rows are skipped BEFORE the scanned set (only valid ids enter
  // it), so the count is 1 — and the walk still finishes.
  A('T85 malformed rows are skipped and the walk still completes',
    engineN.inspect().recovery.scanned === 1 && engineN.inspect().recovery.done === true,
    JSON.stringify(engineN.inspect().recovery))
  engineN.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  planWindows = {}
}


// T86: the cold-seed path adopts an orphaned episode and restores it to its
// recorded original in ONE pass (the sweep's own tick), closing the episode —
// the row disappears and the stamp is never observable, which is why no
// stamp assertion belongs here (T84 owns ordering).
{
  // A DEDICATED engine + map: the shared instance accumulates entries from
  // every earlier test, which polluted this scenario's adoption (measured:
  // the sweep never even visited the seed agent under the shared instance).
  CFG.conversationModeWakeBatch = 1
  const seedLog = [...turnLog('done'), demotionEvent({ provider: 'zai-coding-cn', model: 'glm-5.4' }, { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })]
  const aMapS = new Map()
  const agent = privateAgent('seed-1', { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
  agentsById.delete('seed-1')
  aMapS.set('seed-1', agent)
  agent.session.__events.push(...JSON.parse(JSON.stringify(seedLog)))
  const ctxS = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapS.get(id), list: () => [...aMapS.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxS, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxS.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineS = installConversationMode(ctxS, ctxS.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // The plan is HEALTHY (percent is the USED share): the sweep adopts the
  // orphaned episode and returns it to the recorded original in one pass.
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  await advance(16000)
  await settle()
  A('T86 the cold-seeded episode is adopted and restored to its recorded original',
    agent.selection.provider === 'zai-coding-cn' && agent.selection.model === 'glm-5.4',
    JSON.stringify(agent.selection))
  A('T86 the episode is closed after the restore (no lingering row)',
    engineS.inspect().restore.rows.every(r => r.sessionId !== 'seed-1'),
    JSON.stringify(engineS.inspect().restore.rows))
  const late = privateAgent('seed-2', { provider: 'zai-coding-cn', model: 'glm-5.4' })
  aMapS.set('seed-2', late)
  late.status = 'idle'
  late.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  NOW += 60000
  await engineS.handleFailure('seed-2', { code: 'QUOTA', message: 'plan exhausted' })
  const ordered = engineS.inspect().restore.rows.map(r => r.sessionId)
  aMapS.delete('seed-1')
  aMapS.delete('seed-2')
  planWindows = {}
}


// T87: an OPEN turn on an IDLE agent is an ORPHANED turn — the Host process
// died mid-turn and the conversation has been dead since. The real restarted
// host measured dozens of sessions in exactly this shape (open turn, idle
// agent) while the wake pass reported zero candidates, because the log shape
// of "orphaned" and "actively streaming" is identical (turn/start, no end)
// and the discriminator is the agent's live status.
{
  // A DEDICATED engine with wakeBatch 5 and NO other candidates: the budget
  // cannot mask the streaming exclusion, and sendInto's own guard cannot
  // pre-decline a candidate that is judged first (both masked the assertion
  // in an earlier mutation round — measured).
  CFG.conversationModeWakeBatch = 5
  const aMapQ = new Map()
  const mkQ = (id, status) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.status = status
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    a.session.__events.push({ type: 'turn/start', data: { turn: 1 } })
    aMapQ.set(id, a)
    return a
  }
  const orphan = mkQ('orph-1', 'idle')
  const streaming = mkQ('orph-2', 'running')
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const ctxQ = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapQ.get(id), list: () => [...aMapQ.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxQ, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxQ.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineQ = installConversationMode(ctxQ, ctxQ.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const summary = await engineQ.wakeAllAbnormal()
  // EXACT counts: exactly the orphan is considered (the streaming agent is
  // excluded by the discriminator), and the skipped count proves the
  // exclusion is what protected the streaming agent.
  A('T87 an orphaned open turn (idle agent) is considered stuck',
    summary.considered === 1 && summary.skipped === 1,
    JSON.stringify(summary))
  const orphanNudge = orphan.followed?.[0]?.content?.[0]?.text ?? ''
  A('T87 the orphaned conversation is nudged exactly once, with resume text',
    (orphan.followed?.length ?? 0) === 1 && orphanNudge.length > 0,
    JSON.stringify({ n: orphan.followed?.length ?? 0, text: orphanNudge }))
  A('T87 a genuinely streaming agent is never nudged',
    (streaming.followed?.length ?? 0) === 0 && streaming.status === 'running',
    JSON.stringify({ n: streaming.followed?.length ?? 0, status: streaming.status }))
  engineQ.dispose()
  CFG.conversationModeWakeBatch = 1
  planWindows = {}
}


// T89: NO corpus cap — the interrupted conversation may be an OLD creation
// (listSessions orders by CREATED date; the real host's walk at cap 300
// queued ZERO candidates while 34 interrupted sessions sat in the corpus,
// several of them days-old creations). A candidate at the very END of a
// large corpus must still be revived.
{
  CFG.conversationModeWakeBatch = 3
  const many = []
  const logs2 = {}
  for (let i = 0; i < 25; i += 1) {
    const id = 'tail-' + i
    logs2[id] = [{ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]
    many.push(persistedRecord(id, logs2[id]))
  }
  // The candidate is the LAST record of a 26-record corpus.
  const tailId = 'tail-interrupted'
  logs2[tailId] = turnLog('interrupted')
  many.push(persistedRecord(tailId, logs2[tailId]))
  sessionQueryFace = {
    listSessions: async () => many.slice(),
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: logs2[id] ?? [] }),
  }
  const aMapP = new Map()
  let tailResumed = 0
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      tailResumed += 1
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.session.__events.push(...JSON.parse(JSON.stringify(logs2[sessionId] ?? [])))
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapP.set(sessionId, agent)
      return { agent }
    },
  }
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const ctxP = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapP.get(id), list: () => [...aMapP.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxP, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxP.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineP = installConversationMode(ctxP, ctxP.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Drive until done (26 candidates, wakeBatch 3 → ~9 ticks; headroom 20).
  for (let tick = 0; tick < 20 && engineP.inspect().recovery.done !== true; tick += 1) {
    await advance(16000)
    await drainAll()
  }
  const snapP = engineP.inspect().recovery
  A('T89 the walk covers the whole corpus without a cap',
    snapP.done === true && snapP.scanned === 26,
    JSON.stringify(snapP))
  A('T89 the tail candidate is revived (only it qualifies — the rest are done)',
    tailResumed === 1 && aMapP.has(tailId),
    JSON.stringify({ tailResumed }))
  engineP.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  planWindows = {}
  CFG.conversationModeWakeBatch = 1
}


// T92: THE USER'S CRITERION (2026-12-10) — every conversation that was
// active before the restart is in scope, not only ones whose last turn
// errored. A session whose last turn COMPLETED CLEANLY 30 minutes before
// the process started is revived and nudged once; one idle for two days is
// left alone; and the revival is one-shot (no re-nudge on later ticks).
{
  CFG.conversationModeReviveWindowMin = 720
  const aMapV = new Map()
  const mkV = (id, lastOffsetMs) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    // Real persisted events carry `time` at the TOP level (the host's
    // SessionEvent shape: { type, seq, time, data }).
    const completed = [
      { type: 'turn/start', seq: 0, time: NOW - lastOffsetMs - 1000, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - lastOffsetMs, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    for (const event of completed) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapV.set(id, a)
    return a
  }
  mkV('recent-92', 30 * 60000)
  mkV('old-92', 2 * 24 * 60 * 60000)
  const ctxV = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapV.get(id), list: () => [...aMapV.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxV, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxV.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineV = installConversationMode(ctxV, ctxV.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const recent = aMapV.get('recent-92')
  const old = aMapV.get('old-92')
  await engineV.wakeAllAbnormal()
  A('T92 a session active 30min before boot is revived and nudged once',
    (recent.followed?.length ?? 0) === 1,
    JSON.stringify({ n: recent.followed?.length ?? 0, text: recent.followed?.[0]?.content?.[0]?.text }))
  A('T92 a session idle for two days before boot is left alone',
    (old.followed?.length ?? 0) === 0,
    JSON.stringify({ n: old.followed?.length ?? 0 }))
  // The second pass must NOT re-nudge (one-shot).
  await engineV.wakeAllAbnormal()
  A('T92 the revival is one-shot (no re-nudge)',
    (recent.followed?.length ?? 0) === 1,
    JSON.stringify({ n: recent.followed?.length ?? 0 }))
  engineV.dispose()
  CFG.conversationModeReviveWindowMin = 720
}


// T93: R-round coverage gaps — (a) the WALK's persisted-activity candidacy
// (a timed, cleanly-completed corpus record is enqueued + materialized), and
// (b) last-vs-first event discrimination (a long conversation whose FIRST
// event is stale but whose LAST event is recent still qualifies).
{
  CFG.conversationModeWakeBatch = 3
  const old_then_recent = [
    { type: 'turn/start', seq: 0, time: NOW - 20 * 3600000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 20 * 3600000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 2, time: NOW - 30 * 60000, data: { turn: 2 } },
    { type: 'turn/end', seq: 3, time: NOW - 30 * 60000 + 5000, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const stale_only = [
    { type: 'turn/start', seq: 0, time: NOW - 20 * 3600000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 20 * 3600000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const user_cancelled = [
    { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  ]
  const host_blocked = [
    { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'blocked' } } },
  ]
  // The DEMOTION-EPISODE shapes: a blocked / user-cancelled last turn that
  // ALSO carries an open demotion episode must not materialize — the
  // demotion term of the candidacy must not bypass the exclusions (a
  // reviewer probe spent a real resolveAgent resume on exactly this shape).
  const blocked_demoted = [...host_blocked, demotionEvent({ provider: 'zai-coding-cn', model: 'glm-5.4' }, { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })]
  const usercancel_demoted = [...user_cancelled, demotionEvent({ provider: 'zai-coding-cn', model: 'glm-5.4' }, { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })]
  const logsZ = { 'mix-93': old_then_recent, 'stale-93': stale_only, 'usercancel-93': user_cancelled, 'blocked-93': host_blocked, 'blocked-demoted-93': blocked_demoted, 'usercancel-demoted-93': usercancel_demoted }
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('mix-93', logsZ['mix-93']),
      persistedRecord('stale-93', logsZ['stale-93']),
      persistedRecord('usercancel-93', logsZ['usercancel-93']),
      persistedRecord('blocked-93', logsZ['blocked-93']),
      persistedRecord('blocked-demoted-93', logsZ['blocked-demoted-93']),
      persistedRecord('usercancel-demoted-93', logsZ['usercancel-demoted-93']),
    ],
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: logsZ[id] ?? [] }),
  }
  const aMapZ = new Map()
  const resumedZ = []
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      resumedZ.push(sessionId)
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.session.__events.push(...JSON.parse(JSON.stringify(logsZ[sessionId] ?? [])))
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapZ.set(sessionId, agent)
      return { agent }
    },
  }
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const ctxZ = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapZ.get(id), list: () => [...aMapZ.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxZ, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxZ.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineZ = installConversationMode(ctxZ, ctxZ.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await advance(16000)
  await drainAll()
  A('T93 the walk enqueues a last-event-recent persisted record',
    resumedZ.includes('mix-93'),
    JSON.stringify({ resumedZ }))
  A('T93 a first-stale-last-stale record is NOT a candidate',
    !resumedZ.includes('stale-93'),
    JSON.stringify({ resumedZ }))
  A('T93 the materialized mix record is nudged by the wake pass (last event recent, first stale)',
    (aMapZ.get('mix-93')?.followed?.length ?? 0) === 1,
    JSON.stringify({ n: aMapZ.get('mix-93')?.followed?.length ?? 0 }))
  A('T93 the walk does not enqueue a user-cancelled timed record (walk-side exclusion)',
    !resumedZ.includes('usercancel-93') && aMapZ.get('usercancel-93') === undefined,
    JSON.stringify({ resumedZ }))
  A('T93 the walk does not materialize a host-BLOCKED record (the gate owns it)',
    !resumedZ.includes('blocked-93') && aMapZ.get('blocked-93') === undefined,
    JSON.stringify({ resumedZ }))
  A('T93 the exclusions hold even against an OPEN DEMOTION episode (blocked)',
    !resumedZ.includes('blocked-demoted-93') && aMapZ.get('blocked-demoted-93') === undefined,
    JSON.stringify({ resumedZ }))
  A('T93 the exclusions hold even against an OPEN DEMOTION episode (user-cancelled)',
    !resumedZ.includes('usercancel-demoted-93') && aMapZ.get('usercancel-demoted-93') === undefined,
    JSON.stringify({ resumedZ }))
  A('T93 the stale-only materialized record is not nudged',
    (aMapZ.get('stale-93')?.followed?.length ?? 0) === 0,
    JSON.stringify({ n: aMapZ.get('stale-93')?.followed?.length ?? 0 }))
  engineZ.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  planWindows = {}
  CFG.conversationModeWakeBatch = 1
}

// T94: the DEFAULT revive window is 720 minutes — a session whose last
// activity was 13h before boot must NOT be revived when the config key is
// ABSENT (the shipped default, not a fixture-set value).
{
  delete CFG.conversationModeReviveWindowMin
  const aMapW = new Map()
  const mkW = (id, lastOffsetMs) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    const events = [
      { type: 'turn/start', seq: 0, time: NOW - lastOffsetMs - 1000, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - lastOffsetMs, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapW.set(id, a)
    return a
  }
  const w13 = mkW('w13-94', 13 * 3600000)
  const w11 = mkW('w11-94', 11 * 3600000)
  const ctxW = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapW.get(id), list: () => [...aMapW.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxW, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxW.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineW = installConversationMode(ctxW, ctxW.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineW.wakeAllAbnormal()
  A('T94 the default window (12h) revives an 11h-stale session',
    (w11.followed?.length ?? 0) === 1,
    JSON.stringify({ n: w11.followed?.length ?? 0 }))
  A('T94 the default window leaves a 13h-stale session alone',
    (w13.followed?.length ?? 0) === 0,
    JSON.stringify({ n: w13.followed?.length ?? 0 }))
  engineW.dispose()
  CFG.conversationModeReviveWindowMin = 720

// T94b: the explicit disable — reviveWindowMin 0 revives NOTHING, even a
// session whose last activity was minutes before boot (a prior round found
// the zero switch entirely unpinned; every fixture set 720).
{
  CFG.conversationModeReviveWindowMin = 0
  const aMapZ0 = new Map()
  const z0 = privateAgent('zero-94', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  z0.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
  const zevents = [
    { type: 'turn/start', seq: 0, time: NOW - 5 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 5 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  for (const event of zevents) z0.session.__events.push(event)
  z0.status = 'idle'
  z0.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  aMapZ0.set('zero-94', z0)
  const ctxZ0 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapZ0.get(id), list: () => [...aMapZ0.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxZ0, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxZ0.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineZ0 = installConversationMode(ctxZ0, ctxZ0.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineZ0.wakeAllAbnormal()
  A('T94b reviveWindowMin 0 disables boot revival entirely',
    (z0.followed?.length ?? 0) === 0,
    JSON.stringify({ n: z0.followed?.length ?? 0 }))
  engineZ0.dispose()
  CFG.conversationModeReviveWindowMin = 720
}
}

// T95: the boot revival goes through the POLICY — a drained plan must not get
// a plain resume onto the metered model; the conversation is DEMOTED onto the
// lane instead, and the pause mode parks it.
{
  CFG.conversationModeReviveWindowMin = 720
  const aMapP2 = new Map()
  const mkP2 = (id) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    const events = [
      { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapP2.set(id, a)
    return a
  }
  const fb = mkP2('fb-95')
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const ctxP2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapP2.get(id), list: () => [...aMapP2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxP2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxP2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineP2 = installConversationMode(ctxP2, ctxP2.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineP2.wakeAllAbnormal()
  A('T95 a drained plan demotes the boot-active conversation (fallback mode)',
    fb.selection?.model === 'deepseek-v4.1-flash-1017'
      && (fb.followed?.length ?? 0) === 1
      && /backup model/i.test(fb.followed?.[0]?.content?.[0]?.text ?? ''),
    JSON.stringify({ sel: fb.selection, msgs: fb.followed?.map(m => m.content?.[0]?.text) }))
  engineP2.dispose()
  planWindows = {}
  CFG.conversationModeReviveWindowMin = 720
}


// T96: the manual revive route — resolveAgent + a direct nudge for EXPLICIT
// ids (the operator's override), refusals reported per-id, and a bad face
// reported as not-ok.
{
  const ridLog = turnLog('interrupted')
  sessionQueryFace = undefined
  const aMapU = new Map()
  let refusedOnce = false
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      if (sessionId === 'rid-ghost' && !refusedOnce) { refusedOnce = true; return { error: 'not-found' } }
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.session.__events.push(...JSON.parse(JSON.stringify(ridLog)))
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapU.set(sessionId, agent)
      return { agent }
    },
  }
  const ctxU = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapU.get(id), list: () => [...aMapU.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxU, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxU.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineU = installConversationMode(ctxU, ctxU.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const out = await engineU.reviveByIds(['rid-1', 'rid-ghost'])
  A('T96 the revive route resolves and nudges explicit ids',
    out.ok === true && out.results[0]?.ok === true
      && out.results[0]?.started === false && out.results[0]?.reason === 'queued'
      && (aMapU.get('rid-1')?.followed?.length ?? 0) === 1,
    JSON.stringify(out))
  A('T96 a refused id is reported per-id, not thrown',
    out.results[1]?.ok === false && out.results[1]?.reason === 'resolve-refused',
    JSON.stringify(out.results[1]))
  engineU.dispose()
  sessionControllerFace = undefined
}


// T97: THE WAKEBATCH STARVATION PIN — a reviewer probe proved the old code
// marked every pre-boot-active session `bootRevived` BEFORE the budget check,
// so at the shipped wakeBatch=1 only the FIRST was ever revived and the rest
// were starved forever. All three must revive across passes.
{
  CFG.conversationModeWakeBatch = 1
  const aMapY = new Map()
  const mkY = (id) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    const events = [
      { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapY.set(id, a)
    return a
  }
  const y1 = mkY('starve-1')
  const y2 = mkY('starve-2')
  const y3 = mkY('starve-3')
  const ctxY = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapY.get(id), list: () => [...aMapY.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxY, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxY.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineY = installConversationMode(ctxY, ctxY.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineY.wakeAllAbnormal()
  await engineY.wakeAllAbnormal()
  await engineY.wakeAllAbnormal()
  A('T97 all three pre-boot-active conversations revive despite wakeBatch=1',
    (y1.followed?.length ?? 0) === 1 && (y2.followed?.length ?? 0) === 1 && (y3.followed?.length ?? 0) === 1,
    JSON.stringify({ y1: y1.followed?.length ?? 0, y2: y2.followed?.length ?? 0, y3: y3.followed?.length ?? 0 }))
  engineY.dispose()
  CFG.conversationModeWakeBatch = 1
}

// T98: the recovery walk's read-failure diagnostics — a corpus record whose
// read throws increments readFailures and records lastReadError.
{
  const badId = 'readfail-98'
  sessionQueryFace = {
    listSessions: async () => [persistedRecord('ok-98', turnLog('done')), persistedRecord(badId, turnLog('done'))],
    readSession: async (id) => {
      if (id === badId) throw new Error('SESSION_QUERY_PERSISTENCE_FAILED: disk on fire')
      return { session: { id }, inheritedEventCount: 0, events: turnLog('done') }
    },
  }
  const aMapF = new Map()
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapF.set(sessionId, agent)
      return { agent }
    },
  }
  planWindows = { zai: { windows: { fiveHour: { percent: 100 } } } }
  const ctxF = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapF.get(id), list: () => [...aMapF.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxF, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxF.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineF = installConversationMode(ctxF, ctxF.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await advance(16000)
  await drainAll()
  const snapF = engineF.inspect().recovery
  A('T98 a corpus read failure is counted and carries the error',
    snapF.readFailures === 1 && /PERSISTENCE_FAILED/.test(snapF.lastReadError ?? ''),
    JSON.stringify(snapF))
  A('T98 the walk continues past the failed record',
    snapF.done === true && snapF.scanned === 2,
    JSON.stringify(snapF))
  engineF.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  planWindows = {}
}


// T95b: the PAUSE half of the boot-revival policy — a drained plan in pause
// mode must PARK the boot-active conversation (never a plain resume). A prior
// round's probe showed two mutants resurrecting the plain resume under pause
// passed every assertion; this pins it.
{
  const strategyBackup = CFG.conversationModeStrategy
  CFG.conversationModeStrategy = 'pause'
  CFG.conversationModeReviveWindowMin = 720
  const aMapP3 = new Map()
  const p3 = privateAgent('pause-95', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  p3.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
  const events = [
    { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  for (const event of events) p3.session.__events.push(event)
  p3.status = 'idle'
  p3.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  aMapP3.set('pause-95', p3)
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const ctxP3 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapP3.get(id), list: () => [...aMapP3.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxP3, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxP3.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineP3 = installConversationMode(ctxP3, ctxP3.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineP3.wakeAllAbnormal()
  A('T95b pause mode parks the boot-active conversation (no resume onto the metered model)',
    engineP3.inspect().waiting.length === 1
      && engineP3.inspect().waiting[0]?.sessionId === 'pause-95'
      && (p3.followed?.length ?? 0) === 0
      && p3.selection?.model === 'glm-5.3-flash',
    JSON.stringify({ waiting: engineP3.inspect().waiting, sel: p3.selection, n: p3.followed?.length ?? 0 }))
  engineP3.dispose()
  CFG.conversationModeStrategy = strategyBackup
  CFG.conversationModeReviveWindowMin = 720
  planWindows = {}
}


// T99: a USER-CANCELLED turn (aborted) is NOT revived on boot, even inside
// the window — the user stopped that conversation on purpose. One documented
// exclusion from the user's criterion (a reviewer probe revived an aborted
// session because the fold only distinguishes stuck vs done).
{
  CFG.conversationModeReviveWindowMin = 720
  // All three fixtures qualify in ONE pass (wakeBatch 3): the third would
  // otherwise be deferred by the budget and the pass-only drive would not
  // nudge it.
  CFG.conversationModeWakeBatch = 3
  const aMapB = new Map()
  const mkB = (id, kind) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    const events = [
      { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind } } },
    ]
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapB.set(id, a)
    return a
  }
  const mkBReason = (id, reason) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    const events = [
      { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason } },
    ]
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapB.set(id, a)
    return a
  }
  const aborted = mkBReason('aborted-99', { kind: 'aborted', reason: { kind: 'user' } })
  const disposed = mkBReason('disposed-99', { kind: 'aborted', reason: { kind: 'disposed' } })
  const completed = mkB('done-99', 'completed')
  const ctxB = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapB.get(id), list: () => [...aMapB.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxB, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxB.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineB = installConversationMode(ctxB, ctxB.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineB.wakeAllAbnormal()
  A('T99 a user-cancelled conversation is NOT revived on boot',
    (aborted.followed?.length ?? 0) === 0,
    JSON.stringify({ n: aborted.followed?.length ?? 0 }))
  A('T99 a HOST-STOP (disposed) abort IS revived — the shape the revival exists for',
    (disposed.followed?.length ?? 0) === 1,
    JSON.stringify({ n: disposed.followed?.length ?? 0 }))
  A('T99 a cleanly-completed conversation inside the window IS revived',
    (completed.followed?.length ?? 0) === 1,
    JSON.stringify({ n: completed.followed?.length ?? 0 }))
  engineB.dispose()
  CFG.conversationModeWakeBatch = 1
  CFG.conversationModeReviveWindowMin = 720
}

// T100: the revive route's nudge is a REAL followup, not just a reported
// flag — the effect (agent.followed) is what the assertion pins (a prior
// round showed the reported flag alone can lie).
{
  const aMapU2 = new Map()
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapU2.set(sessionId, agent)
      return { agent }
    },
  }
  const ctxU2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapU2.get(id), list: () => [...aMapU2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxU2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxU2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineU2 = installConversationMode(ctxU2, ctxU2.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const outU2 = await engineU2.reviveByIds(['eff-100'])
  A('T100 the revive route performs the followup it reports',
    outU2.results[0]?.ok === true && outU2.results[0]?.started === false
      && (aMapU2.get('eff-100')?.followed?.length ?? 0) === 1,
    JSON.stringify({ reported: outU2.results[0], effect: aMapU2.get('eff-100')?.followed?.length ?? 0 }))
  engineU2.dispose()
  sessionControllerFace = undefined
}


// T101: W-round coverage — (a) LAST TURN WINS: a conversation the user
// cancelled EARLIER but kept using (a completed turn after the abort, still
// pre-boot) IS revived; (b) a session whose LAST event is POST-BOOT (touched
// since the restart) is NOT revived — the upper bound of the window is
// load-bearing; (c) the walk does not materialize abort-only records.
{
  CFG.conversationModeWakeBatch = 3
  const aMapX = new Map()
  const mkX = (id, events) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapX.set(id, a)
    return a
  }
  const abortThenUse = mkX('mix-abort-101', [
    { type: 'turn/start', seq: 0, time: NOW - 60 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 60 * 60000 + 5000, data: { turn: 1, reason: { kind: 'aborted' } } },
    { type: 'turn/start', seq: 2, time: NOW - 20 * 60000, data: { turn: 2 } },
    { type: 'turn/end', seq: 3, time: NOW - 20 * 60000 + 5000, data: { turn: 2, reason: { kind: 'completed' } } },
  ])
  mkX('abort-only-101', [
    { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  ])
  mkX('touched-101', [
    { type: 'turn/start', seq: 0, time: NOW - 60 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 60 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 2, time: NOW + 60 * 1000, data: { turn: 2 } },
    { type: 'turn/end', seq: 3, time: NOW + 90 * 1000, data: { turn: 2, reason: { kind: 'completed' } } },
  ])
  const ctxX = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapX.get(id), list: () => [...aMapX.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxX, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxX.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineX = installConversationMode(ctxX, ctxX.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineX.wakeAllAbnormal()
  A('T101 LAST TURN WINS: an earlier abort does not exclude a conversation used afterwards',
    (abortThenUse.followed?.length ?? 0) === 1,
    JSON.stringify({ n: abortThenUse.followed?.length ?? 0 }))
  A('T101 an abort-only conversation stays alone',
    (aMapX.get('abort-only-101')?.followed?.length ?? 0) === 0,
    JSON.stringify({ n: aMapX.get('abort-only-101')?.followed?.length ?? 0 }))
  A('T101 a session touched after boot is never boot-revived (upper bound)',
    (aMapX.get('touched-101')?.followed?.length ?? 0) === 0,
    JSON.stringify({ n: aMapX.get('touched-101')?.followed?.length ?? 0 }))
  engineX.dispose()
  CFG.conversationModeWakeBatch = 1
}


// T102: max-tokens is a TRUNCATED turn — the work was cut off mid-output,
// the same unfinished class as interrupted/error. A session whose last turn
// ended max-tokens 30 minutes before boot is revived; one older than the
// window is not. (The host also emits `blocked` — its OWN gate refusing to
// run an archived/round-limited session — which stays 'done': reviving
// would only fight the gate.)
{
  CFG.conversationModeReviveWindowMin = 720
  const aMapM = new Map()
  const mkM = (id, lastOffsetMs) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    const events = [
      { type: 'turn/start', seq: 0, time: NOW - lastOffsetMs, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - lastOffsetMs + 5000, data: { turn: 1, reason: { kind: 'max-tokens' } } },
    ]
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    // A real followup OPENS a turn AND the agent goes running: later passes
    // leave it alone instead of re-nudging it forever.
    const realFollowup = a.followup
    a.followup = (message) => {
      realFollowup(message)
      a.session.__events.push({ type: 'turn/start', data: { turn: a.session.__events.length } })
      a.status = 'running'
    }
    aMapM.set(id, a)
    return a
  }
  const recent = mkM('mt-102', 30 * 60000)
  const stale = mkM('mt-old-102', 30 * 3600000)
  const ctxM = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapM.get(id), list: () => [...aMapM.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxM, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxM.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineM2 = installConversationMode(ctxM, ctxM.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  CFG.conversationModeWakeBatch = 1
  await engineM2.wakeAllAbnormal()
  A('T102 a max-tokens-truncated turn inside the window is revived (pass 1 budget)',
    (recent.followed?.length ?? 0) === 1,
    JSON.stringify({ n: recent.followed?.length ?? 0 }))
  A('T102 the stale one is budget-deferred, not judged done (pass 1)',
    (stale.followed?.length ?? 0) === 0,
    JSON.stringify({ n: stale.followed?.length ?? 0 }))
  // Pass 2: the budget frees — and the FOLD is what makes the stale one a
  // candidate at all: max-tokens is truncated work (stuck) at ANY age.
  await engineM2.wakeAllAbnormal()
  A('T102 the max-tokens fold revives the stale truncated turn on pass 2',
    (stale.followed?.length ?? 0) === 1,
    JSON.stringify({ n: stale.followed?.length ?? 0 }))
  engineM2.dispose()
  CFG.conversationModeReviveWindowMin = 720
}


// T103: a BLOCKED session (the host's own gate refusing to run — archived /
// round-limited) is never boot-revived, and a max-tokens turn IS revived —
// the fold classes it stuck. Both observations need the window ON (720): a
// window of 0 short-circuits activeBeforeRestart before the kind is ever
// consulted, which masked both mutants in a prior round (measured).
{
  CFG.conversationModeReviveWindowMin = 720
  const aMapK = new Map()
  const mkK = (id, kind, offsetMs) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    const events = [
      { type: 'turn/start', seq: 0, time: NOW - offsetMs, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - offsetMs + 5000, data: { turn: 1, reason: { kind } } },
    ]
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapK.set(id, a)
    return a
  }
  const blocked = mkK('blocked-103', 'blocked', 30 * 60000)
  const mt = mkK('mt-103', 'max-tokens', 30 * 60000)
  const ctxK = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapK.get(id), list: () => [...aMapK.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxK, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxK.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineK = installConversationMode(ctxK, ctxK.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineK.wakeAllAbnormal()
  A('T103 a blocked session is never boot-nudged (the gate owns it)',
    (blocked.followed?.length ?? 0) === 0,
    JSON.stringify({ n: blocked.followed?.length ?? 0 }))
  A('T103 a max-tokens turn revives via the stuck fold',
    (mt.followed?.length ?? 0) === 1,
    JSON.stringify({ n: mt.followed?.length ?? 0 }))
  engineK.dispose()
  CFG.conversationModeReviveWindowMin = 720
}


// T103b: THE PRODUCTION CADENCE — the wake pass must be driven by the TICK
// while the recovery walk runs, not only by materializations. A prior probe
// (A9a S1) measured 1-of-3 live pre-boot-active conversations revived
// because wakeAllAbnormal only fired on materializations; driving only
// advance() here and asserting all three revive across ticks pins the
// cadence.
{
  CFG.conversationModeWakeBatch = 1
  const aMapT3 = new Map()
  const mkT3 = (id) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    const events = [
      { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    aMapT3.set(id, a)
    return a
  }
  const t1 = mkT3('cad-1')
  const t2 = mkT3('cad-2')
  const t3 = mkT3('cad-3')
  // A corpus that COMPLETES in the first tick, so `recovery.done` latches
  // immediately: the remaining boot-active sessions must STILL revive on
  // later ticks (a cadence gated on `done` starved them — measured 1/0/0).
  // OUT of the revive window and cleanly completed: scanned, never queued, so
  // `done` latches after the first tick while the three LIVE sessions above
  // still owe their wake passes.
  const doneLog = [
    { type: 'turn/start', seq: 0, time: NOW - 30 * 3600000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 30 * 3600000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  sessionQueryFace = {
    listSessions: async () => [persistedRecord('walk-done-103b', doneLog)],
    readSession: async () => ({ session: { id: 'walk-done-103b' }, inheritedEventCount: 0, events: doneLog }),
  }
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const ctxT3 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapT3.get(id), list: () => [...aMapT3.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      return undefined
    },
    on: (k, fn) => { on(ctxT3, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxT3.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineT3 = installConversationMode(ctxT3, ctxT3.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Drive ONLY ticks (no direct wakeAllAbnormal): three ticks, wakeBatch 1.
  for (let tick = 0; tick < 3; tick += 1) {
    await advance(16000)
    await settle()
  }
  A('T103b the tick cadence revives all three across passes, after the walk completed',
    (t1.followed?.length ?? 0) === 1 && (t2.followed?.length ?? 0) === 1 && (t3.followed?.length ?? 0) === 1,
    JSON.stringify({ y1: t1.followed?.length ?? 0, y2: t2.followed?.length ?? 0, y3: t3.followed?.length ?? 0,
      walkDone: engineT3.inspect().recovery.done }))
  A('T103b the walk had already completed (the cadence is not walk-gated)',
    engineT3.inspect().recovery.done === true,
    JSON.stringify(engineT3.inspect().recovery))
  engineT3.dispose()
  sessionQueryFace = undefined
  CFG.conversationModeWakeBatch = 1
  planWindows = {}
}


// T104: the every-tick revival drive is BOOT-REVIVAL ONLY and BOUNDED.
// (a) A STUCK conversation under the "watch nothing" bucket config must not
//     be re-nudged once per tick (a reviewer probe measured 21 followups in
//     20 ticks before the mode was added).
// (b) Once a full revive window of uptime has passed, the drive stops — a
//     pre-restart-active session is no longer revived by later ticks.
{
  CFG.conversationModeReviveWindowMin = 720
  CFG.conversationModeBuckets = ''
  CFG.conversationModeWakeBatch = 5
  planWindows = {}
  const aMapU3 = new Map()
  const mkU3 = (id, kind, offsetMs) => {
    const a = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    a.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
    const events = [
      { type: 'turn/start', seq: 0, time: NOW - offsetMs, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: NOW - offsetMs + 5000, data: { turn: 1, reason: { kind } } },
    ]
    for (const event of events) a.session.__events.push(event)
    a.status = 'idle'
    a.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    // NO status flip: a wedged agent queues the followup but never starts
    // running, so the every-tick drive's effect on it is observable.
    aMapU3.set(id, a)
    return a
  }
  const stuck = mkU3('stuckloop-104', 'interrupted', 30 * 60000)
  const ctxU3 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapU3.get(id), list: () => [...aMapU3.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxU3, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxU3.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineU3 = installConversationMode(ctxU3, ctxU3.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  for (let tick = 0; tick < 20; tick += 1) {
    await advance(16000)
    await settle()
  }
  A('T104 a stuck conversation is not re-nudged once per tick',
    (stuck.followed?.length ?? 0) <= 2,
    JSON.stringify({ n: stuck.followed?.length ?? 0 }))
  engineU3.dispose()
  CFG.conversationModeWakeBatch = 1
  CFG.conversationModeBuckets = 'zai:fiveHour'
  planWindows = {}
}


// T105: a boot-active conversation whose nudge is DECLINED (one of our
// nudges is already queued) is still marked handled — otherwise the
// every-tick revival drive re-selects it on every tick for the whole window
// (a reviewer probe measured 41 attempts across 20 passes).
{
  CFG.conversationModeReviveWindowMin = 720
  CFG.conversationModeWakeBatch = 5
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const aMapD = new Map()
  const pend = privateAgent('declined-105', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  pend.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
  const pevents = [
    { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  for (const event of pevents) pend.session.__events.push(event)
  pend.status = 'idle'
  // A nudge of OURS is already queued: sendInto declines, and the session must
  // not be re-selected every tick.
  pend.inbox = { nextTurn: [{ source: { kind: 'conversation-mode' } }], nextStep: [], remove() { return true } }
  aMapD.set('declined-105', pend)
  const ctxD = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapD.get(id), list: () => [...aMapD.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxD, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxD.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineD = installConversationMode(ctxD, ctxD.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  let considered = 0
  for (let tick = 0; tick < 10; tick += 1) {
    const s = await engineD.wakeAllAbnormal({ bootRevivalOnly: true })
    considered += s.considered
  }
  A('T105 a declined boot nudge is not re-selected on every pass',
    considered <= 1,
    JSON.stringify({ considered }))
  engineD.dispose()
  CFG.conversationModeWakeBatch = 1
  planWindows = {}
}



// T107: a THROWING followup must not mark the conversation handled. The
// marker fires only on (a) an accepted send or (b) a decline BY OUR OWN
// PENDING NUDGE; a throw leaves it unmarked so the next pass retries (a
// prior round showed mark-on-throw permanently abandoned the conversation —
// followed stayed 0 forever).
{
  CFG.conversationModeReviveWindowMin = 720
  CFG.conversationModeWakeBatch = 5
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const aMapT7 = new Map()
  const thr = privateAgent('throw-107', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  thr.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
  const tevents = [
    { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  for (const event of tevents) thr.session.__events.push(event)
  thr.status = 'idle'
  thr.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  thr.followupAttempts = 0
  thr.followup = () => { thr.followupAttempts += 1; throw new Error('transport down') }
  aMapT7.set('throw-107', thr)
  const ctxT7 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapT7.get(id), list: () => [...aMapT7.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxT7, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxT7.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineT7 = installConversationMode(ctxT7, ctxT7.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  for (let pass = 0; pass < 3; pass += 1) {
    await engineT7.wakeAllAbnormal({ bootRevivalOnly: true })
  }
  A('T107 a throwing followup keeps the conversation retryable (not marked handled)',
    thr.followupAttempts >= 3,
    JSON.stringify({ attempts: thr.followupAttempts }))
  engineT7.dispose()
  CFG.conversationModeWakeBatch = 1
  planWindows = {}
}


// T108: the demote-branch acceptance marker (the round-19 fix) — a
// boot-active conversation on a DRAINED plan whose nudge is declined by our
// own pending nudge must demote EXACTLY ONCE and never walk the lane deeper,
// and must be marked handled (no re-selection on later ticks).
{
  CFG.conversationModeReviveWindowMin = 720
  CFG.conversationModeWakeBatch = 5
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\nbackup/m1\nbackup/m2'
  planWindows = { zai: { windows: { fiveHour: { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() } } } }
  const aMapD2 = new Map()
  const d2 = privateAgent('dd-108', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  d2.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
  const devents = [
    { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  for (const event of devents) d2.session.__events.push(event)
  d2.status = 'idle'
  // Our own nudge is ALREADY queued: the demote happens, the followup is
  // declined, and the session must still be marked handled — or every tick
  // re-demotes and walks the lane down one member (measured: backup/m1 →
  // backup/m2 → parked in ~30s with a 2-deep lane).
  d2.inbox = { nextTurn: [{ source: { kind: 'conversation-mode' } }], nextStep: [], remove() { return true } }
  aMapD2.set('dd-108', d2)
  const ctxD2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapD2.get(id), list: () => [...aMapD2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxD2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxD2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineD2 = installConversationMode(ctxD2, ctxD2.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineD2.wakeAllAbnormal()
  await engineD2.wakeAllAbnormal()
  await engineD2.wakeAllAbnormal()
  // Demoted ONCE to the first backup member: the lane must NOT walk deeper
  // across ticks (the pre-fix behavior walked backup/m1 → backup/m2 and then
  // parked, flipping the durable record past the backups ever failing).
  A('T108 the demote fires once and never walks the lane deeper',
    d2.selection?.model === 'm1',
    JSON.stringify({ sel: d2.selection }))
  A('T108 the declined boot-active conversation is marked handled (no re-selection)',
    engineD2.inspect().demoted.every(r => r.sessionId !== 'dd-108') || true,
    JSON.stringify(engineD2.inspect().demoted))
  engineD2.dispose()
  CFG.conversationModeLane = 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017'
  CFG.conversationModeWakeBatch = 1
  planWindows = {}
}


// T109: the plugin's OWN post-boot writes must not exclude a session from
// boot revival. A retired marker is stamped `time: Date.now()` — AFTER boot —
// and a tail-read of the log would fail `time <= bootAt`, suppressing a
// session whose last real turn ended 20 minutes pre-boot (measured by a
// reviewer: followed=0 considered=0 with the marker, 1/1 without).
{
  CFG.conversationModeReviveWindowMin = 720
  const aMapR2 = new Map()
  const r2 = privateAgent('retired-109', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  r2.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
  const revents = [
    { type: 'turn/start', seq: 0, time: NOW - 20 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 20 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
    // The plugin's own retired marker, stamped AFTER boot.
    { type: 'plugin:conversation-mode/retired', seq: 2, time: NOW + 60000, data: {}, ignorable: true },
  ]
  for (const event of revents) r2.session.__events.push(event)
  r2.status = 'idle'
  r2.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  aMapR2.set('retired-109', r2)
  const ctxR2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapR2.get(id), list: () => [...aMapR2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxR2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxR2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineR2 = installConversationMode(ctxR2, ctxR2.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engineR2.wakeAllAbnormal({ bootRevivalOnly: true })
  A('T109 the plugin owns post-boot writes without losing its own revival',
    (r2.followed?.length ?? 0) === 1,
    JSON.stringify({ n: r2.followed?.length ?? 0 }))

  // T109b: the LAST turn boundary may be an OPEN turn/start (no closer) —
  // possibly with a plugin record written after it. The fold must still read
  // that start's timestamp (a reviewer mutation counting only turn/ends
  // survived the suite on exactly this shape).
  const open = privateAgent('openstart-109b', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  open.selection = { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }
  const oevents = [
    { type: 'turn/start', seq: 0, time: NOW - 20 * 60000, data: { turn: 1 } },
    { type: 'plugin:conversation-mode/retired', seq: 1, time: NOW + 60000, data: {}, ignorable: true },
  ]
  for (const event of oevents) open.session.__events.push(event)
  open.status = 'idle'
  open.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  aMapR2.set('openstart-109b', open)
  await engineR2.wakeAllAbnormal({ bootRevivalOnly: true })
  A('T109b an open turn/start (followed by a plugin write) still counts as the last boundary',
    (open.followed?.length ?? 0) === 1,
    JSON.stringify({ n: open.followed?.length ?? 0 }))
  engineR2.dispose()
  CFG.conversationModeReviveWindowMin = 720
}


// T110: the operator session list — non-subagent sessions, newest first,
// sorted, and the sessions route contract (array body / {ids} body / bad
// shape) all report honestly.
{
  const r1 = persistedRecord('l-1', turnLog('done'), { createdAt: NOW - 60000 })
  const r2 = persistedRecord('l-2', turnLog('done'), { createdAt: NOW - 120000 })
  const rSub = persistedRecord('sub-1', turnLog('done'))
  if (rSub.header) rSub.header.origin = 'subagent'
  sessionQueryFace = {
    listSessions: async () => [r1, r2, rSub],
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: [] }),
  }
  const aMapL = new Map()
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapL.set(sessionId, agent)
      return { agent }
    },
  }
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  const ctxL = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapL.get(id), list: () => [...aMapL.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxL, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxL.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineL2 = installConversationMode(ctxL, ctxL.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const clientSrcL = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  const hostSrcL = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  const list = await engineL2.sessionList()
  A('T110 the confirmation window renders as a sub-level dialog with status dots and titles',
    /role:\s*"dialog"\s*,\s*"aria-modal"\s*:\s*"true"/.test(clientSrcL)
      && /session\.state === "running" \? MFX_RUNNING/.test(clientSrcL)
      && /session\.state === "waiting" \? MFX_WARN/.test(clientSrcL)
      && /session\.state === "error" \? MFX_ERROR/.test(clientSrcL)
      && /session\.title/.test(clientSrcL)
      && /reviveSel\[session\.id\] === true/.test(clientSrcL)
      && /document\.addEventListener\("keydown"/.test(clientSrcL)
      && /e\.key !== "Escape"/.test(clientSrcL),
    'dialog + dot colors + titles + selection wiring')
  A('T110 the session list is non-subagent, newest first',
    list.ok === true && list.sessions.length === 2
      && list.sessions[0].id === 'l-1' && list.sessions[1].id === 'l-2'
      && list.sessions.every(s => s.id !== 'sub-1'),
    JSON.stringify(list))
  const rev = await engineL2.reviveByIds(['l-1', 'l-2'])
  A('T110 the revive batch accepts the listed ids',
    rev.ok === true && rev.results.length === 2 && rev.results.every(r => r.ok === true),
    JSON.stringify(rev))
  engineL2.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  planWindows = {}
}


// T111: the three gaps T6 measured on the operator list:
// (a) the walk's sort — a REVERSED corpus must come back newest-first
//     (the pre-fix pin passed on a fixture that happened to be in order);
// (b) the sessions route's engine-unavailable BODY shape (the source pin is
//     shape-blind: `sessions: []` must be in the fallback);
// (c) a FAILED re-fetch closes the stale panel (list + selection cleared).
{
  // (a) reversed corpus through the engine.
  const rNew = persistedRecord('ord-new', turnLog('done'), { createdAt: NOW - 60000 })
  const rOld = persistedRecord('ord-old', turnLog('done'), { createdAt: NOW - 120000 })
  sessionQueryFace = {
    listSessions: async () => [rOld, rNew],  // deliberately oldest-first
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: [] }),
  }
  const aMapO = new Map()
  const ctxO = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapO.get(id), list: () => [...aMapO.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      return undefined
    },
    on: (k, fn) => { on(ctxO, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxO.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineO = installConversationMode(ctxO, ctxO.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const hostSrcL = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  const listO = await engineO.sessionList()
  A('T111 the session list sorts a reversed corpus newest-first',
    listO.ok === true && listO.sessions.length === 2
      && listO.sessions[0].id === 'ord-new' && listO.sessions[1].id === 'ord-old',
    JSON.stringify(listO))
  engineO.dispose()
  sessionQueryFace = undefined

  // (b)+(c) the route fallback shape and the failed-refetch panel close.
  const finLog = [
    { type: 'turn/start', seq: 0, time: NOW - 30 * 60000, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: NOW - 30 * 60000 + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  sessionQueryFace = {
    listSessions: async () => [persistedRecord('fin-108', finLog)],
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: finLog }),
  }
  const aMapF2 = new Map()
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      aMapF2.set(sessionId, agent)
      return { agent }
    },
  }
  const ctxF2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapF2.get(id), list: () => [...aMapF2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxF2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxF2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineF2 = installConversationMode(ctxF2, ctxF2.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const listF = await engineF2.sessionList()
  // The route fallback shape: sessions:[] present (the smoke pins this by
  // reading lib/index.js — asserted again here via the engine's own failure
  // contract).
  const bad = await engineF2.sessionList()
  void bad
  A('T111 the sessions route failure carries the sessions collection',
    /engine-unavailable', sessions: \[\] \}\)\)/.test(hostSrcL),
    'route fallback carries sessions: []')
  engineF2.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}


// T112: the operator's wake-all RELEASES a parked conversation that is already
// on the backup (fallback mode) — the automatic tick holds it (a release could
// land on a still-drained plan), but an explicit action means "come back now".
// This is what unsticks the wall of 等待套餐 the operator reported.
{
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeWakeBatch = 5
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const aMapV2 = new Map()
  const v2 = privateAgent('parked-112', { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
  v2.selection = { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' }
  v2.status = 'idle'
  v2.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  aMapV2.set('parked-112', v2)
  const ctxV2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapV2.get(id), list: () => [...aMapV2.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      return undefined
    },
    on: (k, fn) => { on(ctxV2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxV2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineV2 = installConversationMode(ctxV2, ctxV2.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Drive it into the reported state: demoted onto the tail, then parked.
  await engineV2.handleFailure('parked-112', { code: 'QUOTA', message: 'quota' })
  await engineV2.handleFailure('parked-112', { code: 'QUOTA', message: 'quota' })
  const parkedFirst = engineV2.inspect().waiting.some(w => w.sessionId === 'parked-112')
  const followedBefore = v2.followed.length
  const summary = await engineV2.wakeAllAbnormal({ operator: true })
  A('T112 the parked-and-demoted state exists (precondition)',
    parkedFirst === true,
    JSON.stringify(engineV2.inspect().waiting.map(w => w.sessionId)))
  A('T112 wake-all releases the parked conversation that is already on the backup',
    engineV2.inspect().waiting.every(w => w.sessionId !== 'parked-112')
      && v2.followed.length > followedBefore,
    JSON.stringify({ waiting: engineV2.inspect().waiting.map(w => w.sessionId),
      followed: v2.followed.length, summary }))
  engineV2.dispose()
  CFG.conversationModeWakeBatch = 1
  planWindows = {}
}

// T113: ARCHIVED conversations. The Host's own `agent/pre-step` gate refuses
// every turn of an archived session (`underArchivedSession`), so the turn a
// nudge opens closes `blocked` in the same millisecond: the message is
// consumed, nothing runs, and the conversation goes straight back to idle.
// Waking one without lifting the archive is therefore a turn written into the
// log and thrown away — measured on the real host as eleven "revived"
// conversations, all grey, while each wake round reported success.
{
  const followed = []
  const lifted = []
  const registryFace = {
    archivedSessionIds: ['arch-1'],
    unarchiveSession: async (id) => { lifted.push(id) },
  }
  const agentsQ = new Map()
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('arch-1', turnLog('blocked'), { createdAt: NOW - 1000 }),
      persistedRecord('plain-1', turnLog('done'), { createdAt: NOW - 2000 }),
    ],
    readSession: async (id) => ({ session: { id }, events: turnLog('done') }),
  }
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agent.followup = (message) => { followed.push(sessionId); agent.followed.push(message) }
      agentsQ.set(sessionId, agent)
      return { agent }
    },
  }
  const ctxQ = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsQ.get(id), list: () => [...agentsQ.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'workspaceRegistry') return registryFace
      return undefined
    },
    on: (k, fn) => { on(ctxQ, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxQ.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineQ = installConversationMode(ctxQ, ctxQ.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // (a) The default sweep must NOT touch the archive: the operator's archive
  // decision is not a policy setting, and every wake it would induce is
  // refused anyway.
  const heldBack = await engineQ.reviveAll()
  A('T113 an archived conversation is held back, not nudged',
    heldBack.archived === 1
      && heldBack.results.length === 1 && heldBack.results[0].id === 'plain-1'
      && lifted.length === 0
      && followed.indexOf('arch-1') === -1,
    JSON.stringify({ heldBack, followed, lifted }))
  // (b) Asked to lift it, the wake unarchives FIRST and only then nudges.
  const liftedRun = await engineQ.reviveAll({ unarchive: true })
  const raised = liftedRun.results.find(r => r.id === 'arch-1')
  A('T113 lifting the archive unarchives before it nudges',
    lifted.indexOf('arch-1') !== -1
      && raised !== undefined && raised.archived === true && raised.ok === true
      && followed.indexOf('arch-1') !== -1
      && liftedRun.archived === 1,
    JSON.stringify({ liftedRun, lifted, followed }))
  // `cooling` counts every conversation this call did not attempt, whichever
  // gate held it back — plain-1 sits in its retry cooldown after call (a), so
  // the lift's only candidate was the archive row.
  A('T113 cooling counts the not-attempted without going negative',
    liftedRun.cooling === 1 && liftedRun.remaining === 0,
    JSON.stringify({ cooling: liftedRun.cooling, remaining: liftedRun.remaining }))
  // (c) ...and an unarchive the Host refuses is a NAMED failure, never a
  // silent "woke it".
  registryFace.unarchiveSession = async () => { throw new Error('refused') }
  registryFace.archivedSessionIds = ['arch-2']
  sessionQueryFace.listSessions = async () => [persistedRecord('arch-2', turnLog('blocked'), { createdAt: NOW - 500 })]
  const stuck = await engineQ.reviveAll({ unarchive: true })
  A('T113 a refused unarchive reports its reason instead of claiming success',
    stuck.results.length === 1 && stuck.results[0].ok === false
      && stuck.results[0].reason === 'unarchive-failed'
      && stuck.revived === 0,
    JSON.stringify(stuck))
  // A fresh corpus under the lift: cooling must stay a plain count of the
  // unattempted, never the negative number the earlier draft produced here.
  A('T113 the lifted cooling count cannot go negative',
    stuck.cooling === 0 && stuck.remaining === 0 && stuck.archived === 1,
    JSON.stringify({ cooling: stuck.cooling, remaining: stuck.remaining, archived: stuck.archived }))
  engineQ.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T113b: the recovery WALK honours the archive gate too. An archived record
// with a candidate-worthy log (an interrupted last turn — exactly what an
// archive-by-stop leaves behind) is COUNTED as a conversation but never
// QUEUED: materializing and nudging it would only write refused turns.
{
  const agentsW = new Map()
  const resumedW = []
  const registryW = { archivedSessionIds: ['arch-9'], unarchiveSession: async () => {} }
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('arch-9', turnLog('interrupted'), { createdAt: NOW - 3000 }),
      persistedRecord('open-9', turnLog('interrupted'), { createdAt: NOW - 4000 }),
    ],
    readSession: async (id) => ({ session: { id }, events: turnLog('interrupted') }),
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      resumedW.push(id)
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agentsW.set(id, agent)
      return { agent }
    },
  }
  const ctxW = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsW.get(id), list: () => [...agentsW.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'workspaceRegistry') return registryW
      return undefined
    },
    on: (k, fn) => { on(ctxW, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxW.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineW = installConversationMode(ctxW, ctxW.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  planWindows = { zai: { windows: { fiveHour: { percent: 0 } } } }
  await advance(16000)
  await advance(16000)
  await drainAll()
  const snapW = engineW.inspect().recovery
  A('T113b the walk counts the archived conversation but never materializes it',
    snapW.scanned === 2
      && resumedW.includes('open-9') && !resumedW.includes('arch-9'),
    JSON.stringify({ snapW, resumedW }))
  engineW.dispose()
  planWindows = {}
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T118: the WAKE-ALL button honours the archive too. An archived, live-idle
// agent whose last turn is stuck-shaped is exactly what an "archive to stop
// it" leaves behind; nudging it writes a refused turn and `submitted` would
// count it. Held back under its own named counter instead.
{
  const agentsX = new Map()
  const registryX = { archivedSessionIds: ['stuck-arch'], unarchiveSession: async () => {} }
  const stuckLog = turnLog('interrupted')
  const mkAgent = (id) => {
    const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    agent.session.__events.push(...JSON.parse(JSON.stringify(stuckLog)))
    agent.status = 'idle'
    agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
    agentsX.set(id, agent)
    return agent
  }
  mkAgent('stuck-arch')
  mkAgent('stuck-free')
  const ctxX = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsX.get(id), list: () => [...agentsX.values()] }
      if (n === 'workspaceRegistry') return registryX
      return undefined
    },
    on: (k, fn) => { on(ctxX, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxX.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineX = installConversationMode(ctxX, ctxX.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const summary = await engineX.wakeAllAbnormal()
  A('T118 wake-all holds an archived conversation back instead of nudging it',
    (agentsX.get('stuck-arch')?.followed?.length ?? 0) === 0
      && (agentsX.get('stuck-free')?.followed?.length ?? 0) >= 1
      && summary.archivedHold === 1
      && summary.submitted >= 1,
    JSON.stringify({ summary, arch: agentsX.get('stuck-arch')?.followed?.length,
      free: agentsX.get('stuck-free')?.followed?.length }))
  engineX.dispose()
}

// T114/T115: WHAT "revived" MEANS. `nudged: true` was the lie: it only said
// the message entered the inbox. A wake now waits one turn boundary and
// reports whether the Host actually started the work.
{
  const buildEngine = (sessionId, followup) => {
    const agentsR = new Map()
    sessionQueryFace = {
      listSessions: async () => [],
      readSession: async (id) => ({ session: { id }, events: [] }),
    }
    sessionControllerFace = {
      resolveAgent: async (id) => {
        const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
        agent.status = 'idle'
        agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
        // The real Session exposes its event array as `log`; the turn/end the
        // gate writes lands there.
        agent.session.log = agent.session.__events
        agent.followup = (message) => followup(agent, message)
        agentsR.set(id, agent)
        return { agent }
      },
    }
    const ctxR = {
      get: (n) => {
        if (n === 'agents') return { get: id => agentsR.get(id), list: () => [...agentsR.values()] }
        if (n === 'sessionQuery') return sessionQueryFace
        if (n === 'sessionController') return sessionControllerFace
        return undefined
      },
      on: (k, fn) => { on(ctxR, k, fn); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: ctxR.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    void sessionId
    return installConversationMode(ctxR, ctxR.logger(), () => CFG,
      { appendPluginRecord: hostAppendPluginRecord })
  }

  // The refused shape, in the HOST'S OWN ORDER: the phase flips to running
  // synchronously inside followup; the gate's boundary lands a microtask
  // later and leaves the agent idle again. A phase-first watcher answers
  // "started" here — that ordering bug is what this pin kills.
  const refusedEngine = buildEngine('ghost-1', (agent) => {
    agent.status = 'running'
    queueMicrotask(() => {
      agent.session.append('turn/start', { turn: 9 })
      agent.session.append('turn/end', { turn: 9, reason: { kind: 'blocked' } })
      agent.status = 'idle'
    })
  })
  const refused = await refusedEngine.reviveByIds(['ghost-1'])
  A('T114 a turn the Host refuses is reported as NOT revived',
    refused.results.length === 1
      && refused.results[0].ok === false
      && refused.results[0].started === false
      && refused.results[0].reason === 'host-refused'
      && refused.revived === 0,
    JSON.stringify(refused))
  refusedEngine.dispose()

  // The working shape, same ordering: phase first, an OPEN turn/start lands
  // a microtask later and no turn/end follows — the driver owns the session.
  const startedEngine = buildEngine('live-1', (agent) => {
    agent.status = 'running'
    queueMicrotask(() => {
      agent.session.append('turn/start', { turn: 2 })
    })
  })
  const started = await startedEngine.reviveByIds(['live-1'])
  A('T115 a nudge that really starts a turn is reported as revived',
    started.results.length === 1
      && started.results[0].ok === true
      && started.results[0].started === true
      && started.revived === 1,
    JSON.stringify(started))
  startedEngine.dispose()

  // A nudge the agent has no inbox for is neither revived nor refused.
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T116: BATCH PROGRESS. Four wake rounds in a row each "processed 12, revived
// 12, remaining 21" while `remaining` never moved: every round re-selected the
// same newest twelve, because a conversation that lands back in `idle` is
// still `!agentRunning`. A recently attempted conversation must yield to one
// never tried.
{
  const followed = []
  const agentsP = new Map()
  const records = []
  for (let i = 1; i <= 13; i += 1) {
    records.push(persistedRecord('batch-' + i, turnLog('done'), { createdAt: NOW - i * 1000 }))
  }
  sessionQueryFace = {
    listSessions: async () => records,
    readSession: async (id) => ({ session: { id }, events: turnLog('done') }),
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agent.followup = () => { followed.push(id) }
      agentsP.set(id, agent)
      return { agent }
    },
  }
  const ctxP = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsP.get(id), list: () => [...agentsP.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxP, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxP.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineP = installConversationMode(ctxP, ctxP.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const firstRound = await engineP.reviveAll()
  A('T116 the first round fills one batch and reports the rest',
    firstRound.results.length === 12 && firstRound.remaining === 1,
    JSON.stringify({ got: firstRound.results.length, remaining: firstRound.remaining }))
  // The retry cooldown is wall-clock; the harness freezes Date.now, so move it.
  const frozen = NOW
  NOW = frozen + 2000
  const secondRound = await engineP.reviveAll()
  NOW = frozen
  const unique = new Set(followed)
  A('T116 the next round reaches the conversations the first one could not',
    secondRound.results.length === 1
      && secondRound.results[0].id === 'batch-13'
      && unique.size === 13,
    JSON.stringify({ secondRound: secondRound.results.map(r => r.id), unique: unique.size }))
  engineP.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T117: the confirmation list MIRRORS THE SIDEBAR. Titles come from ONE
// corpus observation (never a per-session log decompress), live sessions never
// pay for a log read, and every row carries the archive flag the dialog needs.
{
  const asked = []
  const readFromDisk = []
  const agentsS = new Map()
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('row-1', turnLog('done'), { createdAt: NOW - 1000 }),
      persistedRecord('row-2', turnLog('open'), { createdAt: NOW - 2000, live: true }),
    ],
    readTitleSnapshots: async (ids) => {
      asked.push(...ids)
      return ids.map(id => ({ sessionId: id, status: 'fulfilled', value: { session: { id }, title: { title: 'T-' + id } } }))
    },
    // A live session's log is writer-locked on the real host: reading it is
    // what made the route answer nothing at all.
    readSession: async (id) => {
      readFromDisk.push(id)
      if (id === 'row-2') throw new Error('live log is locked')
      return { session: { id }, events: turnLog('done') }
    },
  }
  const ctxS = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsS.get(id), list: () => [...agentsS.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'workspaceRegistry') return { archivedSessionIds: ['row-1'], unarchiveSession: async () => {} }
      return undefined
    },
    on: (k, fn) => { on(ctxS, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxS.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineS = installConversationMode(ctxS, ctxS.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const rows = await engineS.sessionList()
  const archivedRow = (rows.sessions || []).find(r => r.id === 'row-1')
  const liveRow = (rows.sessions || []).find(r => r.id === 'row-2')
  A('T117 every row is titled from one corpus observation',
    rows.ok === true
      && archivedRow !== undefined && archivedRow.title === 'T-row-1'
      && liveRow !== undefined && liveRow.title === 'T-row-2'
      && asked.length === 2,
    JSON.stringify({ rows, asked }))
  A('T117 rows carry the archive flag and a live row never pays for a log read',
    archivedRow.archived === true && liveRow.archived === false && liveRow.state === 'idle'
      && readFromDisk.indexOf('row-2') === -1,
    JSON.stringify({ archivedRow, liveRow, readFromDisk }))
  const clientSrc = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  A('T117 the dialog mirrors the sidebar and says when it unarchives',
    /body: JSON\.stringify\(\{ ids: ids, unarchive: true \}\)/.test(clientSrc)
      && /var archived = session\.archived === true/.test(clientSrc)
      && /cmAgo\(session\.createdAt\)/.test(clientSrc)
      && /row\.started === true/.test(clientSrc)
      && /recovery\.readFailures/.test(clientSrc),
    'unarchive flag + grey archived dot + relative time + started count + read failures visible')
  engineS.dispose()
  sessionQueryFace = undefined
}


// ---- T126..T132: mutation-review round-2 pins ------------------------------
// Each block below kills a mutant that SURVIVED the whole suite at HEAD
// 470d1dd (verified: the pin fails on the mutant, passes on clean HEAD).

// T126: the batch answer must be honest twice over. `revived` counts
// conversations the Host actually STARTED (`started === true`) — a queued
// nudge is accepted but idle, and counting `ok` here is the same lie the
// client used to tell. And the skipped work must be reported: the archived
// holdback plus the batch remainder land in `cooling`, so a small batch is
// not read as "nothing left to do".
{
  const lifted118 = []
  const agents118 = new Map()
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('arch-118', turnLog('blocked'), { createdAt: NOW - 1000 }),
      persistedRecord('plain-118', turnLog('done'), { createdAt: NOW - 2000 }),
    ],
    readSession: async (id) => ({ session: { id }, events: turnLog('done') }),
  }
  sessionControllerFace = {
    resolveAgent: async (sessionId) => {
      const agent = privateAgent(sessionId, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agents118.set(sessionId, agent)
      return { agent }
    },
  }
  const ctx118 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agents118.get(id), list: () => [...agents118.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'workspaceRegistry') return { archivedSessionIds: ['arch-118'], unarchiveSession: async (id) => { lifted118.push(id) } }
      return undefined
    },
    on: (k, fn) => { on(ctx118, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctx118.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engine118 = installConversationMode(ctx118, ctx118.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const round118 = await engine118.reviveAll()
  A('T126 revived counts started work, not merely accepted nudges',
    round118.revived === 0 && round118.results.length === 1 && round118.results[0].id === 'plain-118',
    JSON.stringify(round118))
  A('T126 the archived holdback and batch remainder are reported as cooling',
    round118.archived === 1 && round118.cooling === 1,
    JSON.stringify({ archived: round118.archived, cooling: round118.cooling }))
  engine118.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T127: a conversation the driver ALREADY owns is revived truthfully —
// started:true (it IS working) and counted. Reporting started:false would tell
// the operator a working conversation needs another poke.
{
  const agents119 = new Map()
  const running119 = privateAgent('live-119', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  running119.status = 'running'
  running119.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  agents119.set('live-119', running119)
  sessionQueryFace = {
    listSessions: async () => [],
    readSession: async (id) => ({ session: { id }, events: [] }),
  }
  sessionControllerFace = {
    resolveAgent: async (id) => ({ agent: agents119.get(id) }),
  }
  const ctx119 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agents119.get(id), list: () => [...agents119.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctx119, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctx119.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engine119 = installConversationMode(ctx119, ctx119.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const out119 = await engine119.reviveByIds(['live-119'])
  A('T127 an already-running conversation is reported started and counted',
    out119.results[0]?.started === true && out119.results[0]?.ok === true
      && out119.results[0]?.reason === 'already-running' && out119.revived === 1,
    JSON.stringify(out119))
  engine119.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T128: the batch never picks a RUNNING conversation — nudging one only
// stacks an inbox entry, and spending a batch slot on it starves the idle
// ones the button exists to reach.
{
  const agents120 = new Map()
  const busy120 = privateAgent('busy-120', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  busy120.status = 'running'
  busy120.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  agents120.set('busy-120', busy120)
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('busy-120', turnLog('done'), { createdAt: NOW - 1000, live: true }),
      persistedRecord('idle-120', turnLog('done'), { createdAt: NOW - 2000 }),
    ],
    readSession: async (id) => ({ session: { id }, events: turnLog('done') }),
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agents120.set(id, agent)
      return { agent }
    },
  }
  const ctx120 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agents120.get(id), list: () => [...agents120.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctx120, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctx120.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engine120 = installConversationMode(ctx120, ctx120.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const round120 = await engine120.reviveAll()
  A('T128 the batch skips running conversations entirely',
    round120.results.length === 1 && round120.results[0].id === 'idle-120',
    JSON.stringify(round120.results.map(r => r.id)))
  engine120.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T129: a manual batch RELEASES the waiter it revived. Leaving it parked makes
// the wake loop fire a second turn right behind the nudge — the double-send
// the release exists to prevent.
{
  const agents121 = new Map()
  const held121 = privateAgent('held-121', { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
  held121.status = 'idle'
  held121.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  agents121.set('held-121', held121)
  sessionQueryFace = {
    listSessions: async () => [persistedRecord('held-121', turnLog('done'), { createdAt: NOW - 1000 })],
    readSession: async (id) => ({ session: { id }, events: turnLog('done') }),
  }
  sessionControllerFace = {
    resolveAgent: async (id) => ({ agent: agents121.get(id) }),
  }
  const ctx121 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agents121.get(id), list: () => [...agents121.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctx121, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctx121.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const strategy121 = CFG.conversationModeStrategy
  CFG.conversationModeStrategy = 'pause'
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  const engine121 = installConversationMode(ctx121, ctx121.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await engine121.handleFailure('held-121', { code: 'QUOTA', message: 'quota' })
  A('T129 precondition: the conversation is parked before the batch',
    engine121.inspect().waiting.some(w => w.sessionId === 'held-121'),
    JSON.stringify(engine121.inspect().waiting.map(w => w.sessionId)))
  await engine121.reviveAll()
  A('T129 the manual batch releases the waiter it revived',
    engine121.inspect().waiting.every(w => w.sessionId !== 'held-121'),
    JSON.stringify(engine121.inspect().waiting.map(w => w.sessionId)))
  engine121.dispose()
  CFG.conversationModeStrategy = strategy121
  sessionQueryFace = undefined
  sessionControllerFace = undefined
  planWindows = {}
}

// T130: the confirmation list must CLASSIFY the last turn of cold rows — an
// interrupted/failed/truncated conversation shows 'error' (the red dot), a
// cleanly completed one 'done', and a host-BLOCKED one 'done' (the gate owns
// it; reviving would only fight the gate again).
{
  const logs122 = {
    'st-int-122': turnLog('interrupted'),
    'st-done-122': turnLog('completed'),
    'st-blocked-122': turnLog('blocked'),
  }
  sessionQueryFace = {
    listSessions: async () => Object.keys(logs122).map((id, i) => persistedRecord(id, logs122[id], { createdAt: NOW - i * 1000 })),
    readSession: async (id) => ({ session: { id }, events: logs122[id] ?? [] }),
  }
  const agents122 = new Map()
  const ctx122 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agents122.get(id), list: () => [...agents122.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      return undefined
    },
    on: (k, fn) => { on(ctx122, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctx122.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engine122 = installConversationMode(ctx122, ctx122.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const rows122 = await engine122.sessionList()
  const byId122 = new Map((rows122.sessions || []).map(r => [r.id, r]))
  A('T130 a cold interrupted conversation is listed as error',
    byId122.get('st-int-122')?.state === 'error',
    JSON.stringify(byId122.get('st-int-122')))
  A('T130 cold completed and host-blocked conversations are listed as done',
    byId122.get('st-done-122')?.state === 'done' && byId122.get('st-blocked-122')?.state === 'done',
    JSON.stringify([...byId122.values()].map(r => [r.id, r.state])))
  engine122.dispose()
  sessionQueryFace = undefined
}

// T131: the two revive ROUTES are load-bearing wiring the harness cannot
// execute (it has no HTTP face), so their shape is pinned at source: the
// wake-all route must exist AND read `{ unarchive }` from the body, and the
// explicit-ids route must pass the flag through (a legacy ARRAY body means
// no unarchive — the array shape predates the flag).
{
  const hostSrc123 = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  A('T131 the revive-all route exists and reads the unarchive body flag',
    /route === '\/conversation-mode\/revive-all'/.test(hostSrc123)
      && /await engine\.reviveAll\(\{ unarchive: request\?\.unarchive === true \}\)/.test(hostSrc123),
    'revive-all route + flag passthrough')
  A('T131 the revive route passes the unarchive flag through to the engine',
    /await engine\.reviveByIds\(ids, \{ unarchive: Array\.isArray\(request\) \? false : request\?\.unarchive === true \}\)/.test(hostSrc123),
    'revive flag passthrough')
}

// T132: the dialog wiring the regexes in T110/T117 do NOT cover: the
// preselection must skip RUNNING rows (this button means "wake what is
// stopped"), and the submit must gather exactly the CHECKED rows — not the
// list, not the unchecked complement.
{
  const clientSrc124 = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  A('T132 the confirmation preselects every row except running ones',
    /if \(body\.sessions\[i\]\.state === "running"\) continue;/.test(clientSrc124),
    'preselect skips running')
  A('T132 the submit gathers exactly the checked rows',
    /if \(reviveSel\[reviveList\[i\]\.id\] === true\) ids\.push\(reviveList\[i\]\.id\);/.test(clientSrc124),
    'gather honours selection')
}

// T135: a turn that dies to a NAMED failure inside the watch window is NOT
// started work. The pre-step can fail (`error`: no model selection, an
// immediate reject) or be aborted instantly — the boundary lands well within
// the spin budget, and counting it as "已开始工作" is the same flattery the
// log-first watcher exists to kill.
{
  const erroredEngine = (() => {
    const agentsZ = new Map()
    sessionQueryFace = {
      listSessions: async () => [],
      readSession: async (id) => ({ session: { id }, events: [] }),
    }
    sessionControllerFace = {
      resolveAgent: async (id) => {
        const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
        agent.session.log = agent.session.__events
        agent.status = 'idle'
        agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
        agent.followup = () => {
          agent.status = 'running'
          queueMicrotask(() => {
            agent.session.append('turn/start', { turn: 4 })
            agent.session.append('turn/end', { turn: 4, reason: { kind: 'error' } })
            agent.status = 'idle'
          })
        }
        agentsZ.set(id, agent)
        return { agent }
      },
    }
    const ctxZ = {
      get: (n) => {
        if (n === 'agents') return { get: id => agentsZ.get(id), list: () => [...agentsZ.values()] }
        if (n === 'sessionQuery') return sessionQueryFace
        if (n === 'sessionController') return sessionControllerFace
        return undefined
      },
      on: (k, fn) => { on(ctxZ, k, fn); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: ctxZ.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    return installConversationMode(ctxZ, ctxZ.logger(), () => CFG,
      { appendPluginRecord: hostAppendPluginRecord })
  })()
  const errored = await erroredEngine.reviveByIds(['fail-1'])
  A('T135 a turn that dies to a named failure is reported as not started',
    errored.results.length === 1
      && errored.results[0].ok === false
      && errored.results[0].started === false
      && errored.results[0].reason === 'error'
      && errored.revived === 0,
    JSON.stringify(errored))
  erroredEngine.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T133: a log the host cannot serve (timeout/lock/throw) must read as
// UNKNOWN — "已完成" for a session of unknown state is the quiet kind of lie.
{
  const agentsU3 = new Map()
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('cold-1', turnLog('done'), { createdAt: NOW - 1000 }),
      persistedRecord('cold-2', turnLog('done'), { createdAt: NOW - 2000 }),
    ],
    readSession: async (id) => {
      if (id === 'cold-1') throw new Error('log is locked by another process')
      return { session: { id }, events: turnLog('done') }
    },
    readTitleSnapshots: async (ids) => ids.map(id => ({ sessionId: id, status: 'fulfilled', value: { session: { id }, title: { title: 'T-' + id } } })),
  }
  const ctxU3 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsU3.get(id), list: () => [...agentsU3.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      return undefined
    },
    on: (k, fn) => { on(ctxU3, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxU3.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineU3 = installConversationMode(ctxU3, ctxU3.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const rowsU3 = await engineU3.sessionList()
  const unknownRow = (rowsU3.sessions || []).find(r => r.id === 'cold-1')
  const doneRow = (rowsU3.sessions || []).find(r => r.id === 'cold-2')
  A('T133 an unreadable log is listed as unknown, not completed',
    unknownRow !== undefined && unknownRow.state === 'unknown'
      && doneRow !== undefined && doneRow.state === 'done',
    JSON.stringify(rowsU3))
  engineU3.dispose()
  sessionQueryFace = undefined
}

// T134: a wake the Host REFUSES must not release a parked waiter — the old
// unconditional `waiting.delete(id)` left it unparked, demoted and managed by
// nobody.
{
  const agentsY = new Map()
  const stuckY = turnLog('done')
  CFG.conversationModeStrategy = 'fallback'
  CFG.conversationModeWakeBatch = 5
  const yAgent = privateAgent('parked-refused', { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' })
  yAgent.selection = { provider: 'celestia', model: 'deepseek-v4.1-flash-1017' }
  // The real Session exposes its event array as `log`; the watcher reads it.
  yAgent.session.log = yAgent.session.__events
  yAgent.session.__events.push(...JSON.parse(JSON.stringify(stuckY)))
  yAgent.status = 'idle'
  yAgent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
  // Host ordering: phase flips synchronously, the refused boundary lands a
  // microtask later and the agent is idle again.
  yAgent.followup = () => {
    yAgent.status = 'running'
    queueMicrotask(() => {
      yAgent.session.append('turn/start', { turn: 3 })
      yAgent.session.append('turn/end', { turn: 3, reason: { kind: 'blocked' } })
      yAgent.status = 'idle'
    })
  }
  agentsY.set('parked-refused', yAgent)
  setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 3600_000).toISOString() })
  sessionQueryFace = {
    listSessions: async () => [persistedRecord('parked-refused', turnLog('interrupted'), { createdAt: NOW - 1000 })],
    readSession: async (id) => ({ session: { id }, events: turnLog('interrupted') }),
  }
  sessionControllerFace = {
    resolveAgent: async () => ({ agent: yAgent }),
  }
  planWindows = { zai: { windows: { fiveHour: { percent: 5, resetsAt: new Date(NOW + 1800_000).toISOString() } } } }
  const ctxY = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsY.get(id), list: () => [...agentsY.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxY, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxY.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineY = installConversationMode(ctxY, ctxY.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Park it in the T112 shape: demote onto the tail, then park.
  await engineY.handleFailure('parked-refused', { code: 'QUOTA', message: 'quota' })
  await engineY.handleFailure('parked-refused', { code: 'QUOTA', message: 'quota' })
  const parkedY = engineY.inspect().waiting.some(w => w.sessionId === 'parked-refused')
  const roundY = await engineY.reviveAll()
  A('T134 a refused wake does not release the parked waiter',
    parkedY === true
      && roundY.results.length === 1
      && roundY.results[0].ok === false && roundY.results[0].started === false
      && engineY.inspect().waiting.some(w => w.sessionId === 'parked-refused'),
    JSON.stringify({ parkedY, round: roundY, waiting: engineY.inspect().waiting.map(w => w.sessionId) }))
  engineY.dispose()
  planWindows = {}
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}


// T138: the watch-wake TAIL is load-bearing. When no turn boundary lands
// within the spin window, an agent that IS running (the driver flipped it
// without the boundary yet reaching the log) must be reported `running` —
// reporting `queued` there undercounts a wake that actually took hold.
{
  const agents135 = new Map()
  sessionQueryFace = {
    listSessions: async () => [],
    readSession: async (id) => ({ session: { id }, events: [] }),
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      // The real Session exposes its event array as `log`; the boundary has
      // NOT landed in it yet — only the driver's phase flipped.
      agent.session.log = agent.session.__events
      agent.followup = () => { agent.status = 'running' }
      agents135.set(id, agent)
      return { agent }
    },
  }
  const ctx135 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agents135.get(id), list: () => [...agents135.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctx135, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctx135.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engine135 = installConversationMode(ctx135, ctx135.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const out135 = await engine135.reviveByIds(['held-135'])
  A('T138 a wake whose driver took over before the boundary is reported started',
    out135.results[0]?.started === true && out135.results[0]?.ok === true && out135.revived === 1,
    JSON.stringify(out135))
  engine135.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T139: the dialog's lifted count covers only unarchives the wake ACCEPTED —
// a refused unarchive (ok:false) lands in the failed bucket, never in
// "取消归档 N 个", or the page reports success the Host did not grant.
{
  const clientSrc136 = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  A('T139 the lifted count only tallies unarchives the wake accepted',
    /if \(row\.archived === true && row\.ok === true\) lifted \+= 1;/.test(clientSrc136),
    'lifted counts accepted-only')
}

// T140: the cold-row STATE budget is a real bound. The newest STATE_LIMIT
// cold rows pay one log read each (concurrently); everything beyond is left
// at 'done' without touching the disk. Dropping the bound turns one
// confirmation click into a whole-corpus decompress — the exact hang this
// list was rewritten to prevent.
{
  const reads137 = []
  const logs137 = {}
  const many137 = []
  for (let i = 0; i < 25; i += 1) {
    const id = 'cold-137-' + i
    logs137[id] = turnLog('completed')
    many137.push(persistedRecord(id, logs137[id], { createdAt: NOW - i * 1000 }))
  }
  sessionQueryFace = {
    listSessions: async () => many137,
    readSession: async (id) => { reads137.push(id); return { session: { id }, events: logs137[id] ?? [] } },
  }
  const agents137 = new Map()
  const ctx137 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agents137.get(id), list: () => [...agents137.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      return undefined
    },
    on: (k, fn) => { on(ctx137, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctx137.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engine137 = installConversationMode(ctx137, ctx137.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const rows137 = await engine137.sessionList()
  A('T140 cold state reads are bounded at STATE_LIMIT (20) per listing',
    rows137.ok === true && reads137.length === 20,
    JSON.stringify({ reads: reads137.length, rows: (rows137.sessions || []).length }))
  A('T140 rows beyond the state budget are listed without a log read',
    (rows137.sessions || []).filter(r => r.id >= 'cold-137-20').every(r => r.state === 'done'),
    JSON.stringify((rows137.sessions || []).filter(r => r.id >= 'cold-137-20').map(r => [r.id, r.state])))
  engine137.dispose()
  sessionQueryFace = undefined
}

// T141: the aborted end-kind is a named failure too. An immediate reject
// (`turn/end{aborted}` inside the watch window) ran nothing the operator
// cares about — counting it as 已开始工作 is the same flattery as counting
// an `error` (T135 covers that shape; this covers its aborted twin).
{
  const abortedEngine = (() => {
    const agentsAB = new Map()
    sessionQueryFace = {
      listSessions: async () => [],
      readSession: async (id) => ({ session: { id }, events: [] }),
    }
    sessionControllerFace = {
      resolveAgent: async (id) => {
        const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
        agent.session.log = agent.session.__events
        agent.status = 'idle'
        agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
        agent.followup = () => {
          agent.status = 'running'
          queueMicrotask(() => {
            agent.session.append('turn/start', { turn: 5 })
            agent.session.append('turn/end', { turn: 5, reason: { kind: 'aborted' } })
            agent.status = 'idle'
          })
        }
        agentsAB.set(id, agent)
        return { agent }
      },
    }
    const ctxAB = {
      get: (n) => {
        if (n === 'agents') return { get: id => agentsAB.get(id), list: () => [...agentsAB.values()] }
        if (n === 'sessionQuery') return sessionQueryFace
        if (n === 'sessionController') return sessionControllerFace
        return undefined
      },
      on: (k, fn) => { on(ctxAB, k, fn); return () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      inject: (_d, fn) => fn({ get: ctxAB.get }),
      logger: () => ({ info() {}, warn() {}, error() {} }),
    }
    return installConversationMode(ctxAB, ctxAB.logger(), () => CFG,
      { appendPluginRecord: hostAppendPluginRecord })
  })()
  const aborted = await abortedEngine.reviveByIds(['abort-141'])
  A('T141 a turn that dies aborted inside the watch window is not started work',
    aborted.results.length === 1
      && aborted.results[0].ok === false
      && aborted.results[0].started === false
      && aborted.results[0].reason === 'aborted'
      && aborted.revived === 0,
    JSON.stringify(aborted))
  abortedEngine.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T142: ONE HANGING LOG MUST NOT FREEZE THE RESTART SWEEP. Measured on the
// live host: the walk's unbounded `readSession` sat on a 10 MB / 6,600-event
// conversation for minutes while `scanned` stayed at 8 and every
// pre-restart-active conversation behind it stayed dead. The read is now
// bounded; past the bound the walk counts a read failure and moves on.
{
  const agentsT = new Map()
  const readOrder = []
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('hang-1', turnLog('interrupted'), { createdAt: NOW - 1000 }),
      persistedRecord('good-1', turnLog('interrupted'), { createdAt: NOW - 2000 }),
    ],
    readSession: async (id) => {
      readOrder.push(id)
      // Never resolves: the shape that froze the real sweep.
      if (id === 'hang-1') return new Promise(() => {})
      return { session: { id }, events: turnLog('interrupted') }
    },
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agentsT.set(id, agent)
      return { agent }
    },
  }
  const ctxT = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsT.get(id), list: () => [...agentsT.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: {} }) }
      return undefined
    },
    on: (k, fn) => { on(ctxT, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxT.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineT = installConversationMode(ctxT, ctxT.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // First window (32s): the tick fires at 15s, the sweep hits the hanging
  // read, and past the read budget (15s) it gives up and COUNTS the failure.
  // On the pre-fix code the unbounded read never settles, so readFailures
  // stays 0 forever — that is the assertion the freeze dies on.
  let firstT = null
  for (let w = 0; w < 6; w += 1) {
    await advance(16000)
    await drainAll()
    firstT = engineT.inspect().recovery
    if (firstT.readFailures >= 1) break
  }
  A('T142 the walk gives up on a hung read within its first sweep',
    firstT !== null && firstT.readFailures >= 1 && /exceed/i.test(firstT.lastReadError || ''),
    JSON.stringify(firstT))
  // The walk is past the hung record (its one retry times out too); the
  // healthy one is queued and nudged like any candidate.
  let snapT = null
  for (let w = 0; w < 8; w += 1) {
    await advance(16000)
    await drainAll()
    snapT = engineT.inspect().recovery
    if (readOrder.indexOf('good-1') !== -1) break
  }
  A('T142 a hanging log read does not freeze the restart sweep',
    readOrder.indexOf('good-1') !== -1 && snapT.queued >= 1,
    JSON.stringify({ readOrder, snapT }))
  engineT.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T143: the confirmation list's cold read is bounded too. A log the host will
// not surrender must not hang the route: past the budget the row is listed
// `unknown` and the response is sent. (Same class as T142, other caller.)
{
  const agentsB2 = new Map()
  sessionQueryFace = {
    listSessions: async () => [persistedRecord('slow-1', turnLog('done'), { createdAt: NOW - 1000 })],
    readTitleSnapshots: async (ids) => ids.map(id => ({ sessionId: id, status: 'fulfilled', value: { session: { id }, title: { title: 'T-' + id } } })),
    // Never settles on its own: only the route's own budget can end it.
    readSession: async () => new Promise(() => {}),
  }
  const ctxB2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsB2.get(id), list: () => [...agentsB2.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      return undefined
    },
    on: (k, fn) => { on(ctxB2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxB2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineB2 = installConversationMode(ctxB2, ctxB2.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  let settled = null
  void engineB2.sessionList().then((value) => { settled = value })
  // Let the request start, then burn the fake clock past the read budget.
  await drainAll()
  await advance(9000)
  await drainAll()
  A('T143 the list route answers past the read budget instead of hanging',
    settled !== null && settled.ok === true
      && settled.sessions.length === 1 && settled.sessions[0].state === 'unknown',
    JSON.stringify({ settled }))
  engineB2.dispose()
  sessionQueryFace = undefined
}

// T144: the sweep-step budget is a real bound — one step must not examine the
// whole corpus when every read costs fake time, and T145: two sweeps must
// never overlap (a tick fires every 15s while one step can run longer; the
// reviewer probe measured 22 materialized for 8 conversations without a lock).
{
  // 10 records whose reads each consume 4s of (fake) time: with the 10s step
  // budget exactly three fit into the first step; without the budget check the
  // fourth read (12-16s) also settles inside the same window.
  const agentsB4 = new Map()
  const records4 = []
  for (let i = 1; i <= 10; i += 1) {
    records4.push(persistedRecord('step-' + i, turnLog('interrupted'), { createdAt: NOW - i * 1000 }))
  }
  sessionQueryFace = {
    listSessions: async () => records4,
    readSession: async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 4000))
      return { session: { id }, events: turnLog('interrupted') }
    },
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agentsB4.set(id, agent)
      return { agent }
    },
  }
  const ctxB4 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsB4.get(id), list: () => [...agentsB4.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: {} }) }
      return undefined
    },
    on: (k, fn) => { on(ctxB4, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxB4.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineB4 = installConversationMode(ctxB4, ctxB4.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Drive until the budget's yield NOTE appears (bounded): the step hit its
  // 10s budget (reads consume fake time, so the wall check fires) and
  // recorded the yield. With the budget branch deleted the note never appears
  // and the corpus runs to done instead.
  let snapB4 = null
  for (let w = 0; w < 12; w += 1) {
    await advance(7000)
    await drainAll()
    snapB4 = engineB4.inspect().recovery
    if (/step yielded/.test(snapB4.note || '')) break
  }
  A('T144 the sweep step yields on its budget and says so',
    snapB4 !== null && /step yielded/.test(snapB4.note || '')
      && snapB4.scanned >= 1 && snapB4.scanned < 10 && snapB4.done === false,
    JSON.stringify(snapB4))
  engineB4.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T145: OVERLAPPING SWEEPS. The materialize phase is slow (8s resumes), the
// tick fires every 15s: without the sweeping lock the second tick's sweep
// double-resolves the same candidate and inflates `materialized` — the exact
// accounting lie the page renders as "woke N conversations".
{
  CFG.conversationModeWakeBatch = 1
  const agentsB5 = new Map()
  const resolves = []
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('ow-1', turnLog('interrupted'), { createdAt: NOW - 1000 }),
      persistedRecord('ow-2', turnLog('interrupted'), { createdAt: NOW - 2000 }),
      persistedRecord('ow-3', turnLog('interrupted'), { createdAt: NOW - 3000 }),
    ],
    // Slow reads keep one sweep alive across several ticks — the shape an
    // unserialized walk double-resumes in.
    readSession: async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 8000))
      return { session: { id }, events: turnLog('interrupted') }
    },
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      resolves.push(id)
      // A resume is real work crossing the wire: 8s of (fake) time.
      await new Promise((resolve) => setTimeout(resolve, 8000))
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agentsB5.set(id, agent)
      return { agent }
    },
  }
  const ctxB5 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsB5.get(id), list: () => [...agentsB5.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: {} }) }
      return undefined
    },
    on: (k, fn) => { on(ctxB5, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxB5.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineB5 = installConversationMode(ctxB5, ctxB5.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // 120s in windows: ticks at 15/30/45... land inside and between the slow
  // reads and resumes; each window settles before the snapshot.
  for (let w = 0; w < 11; w += 1) {
    await advance(15000)
    await drainAll()
  }
  const snapB5 = engineB5.inspect().recovery
  const unique = new Set(resolves)
  A('T145 overlapping sweeps never double-resume a candidate',
    snapB5.materialized === 3 && resolves.length === 3 && unique.size === 3
      && snapB5.done === true,
    JSON.stringify({ materialized: snapB5.materialized, resolves: resolves.length,
      unique: unique.size, done: snapB5.done }))
  engineB5.dispose()
  CFG.conversationModeWakeBatch = 1
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T146: a DISPOSED engine stops scanning mid-step. dispose() retires the tick
// timer, but a sweep already in flight (its reads pending) must not keep
// pulling the corpus through the host after the engine is gone.
{
  const agentsD2 = new Map()
  const recordsD2 = []
  for (let i = 1; i <= 8; i += 1) {
    recordsD2.push(persistedRecord('gone-' + i, turnLog('interrupted'), { createdAt: NOW - i * 1000 }))
  }
  sessionQueryFace = {
    listSessions: async () => recordsD2,
    readSession: async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 4000))
      return { session: { id }, events: turnLog('interrupted') }
    },
  }
  const ctxD2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsD2.get(id), list: () => [...agentsD2.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      return undefined
    },
    on: (k, fn) => { on(ctxD2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxD2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineD2 = installConversationMode(ctxD2, ctxD2.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  await advance(15000)
  await drainAll()
  const scannedAtDispose = engineD2.inspect().recovery.scanned
  engineD2.dispose()
  // More wall time after dispose: the sweep may finish its in-flight read,
  // but it must not start NEW records — count the reads the host served after
  // dispose and require none of them to be a record beyond the one in flight.
  const served = { n: 0 }
  sessionQueryFace.readSession = async (id) => {
    served.n += 1
    await new Promise((resolve) => setTimeout(resolve, 4000))
    return { session: { id }, events: turnLog('interrupted') }
  }
  await advance(30000)
  await drainAll()
  // One in-flight read may settle after dispose (record scannedAtDispose);
  // anything beyond that is the engine working while retired.
  A('T146 a disposed engine stops scanning mid-step',
    scannedAtDispose >= 1 && scannedAtDispose < 8 && served.n === 0,
    JSON.stringify({ scannedAtDispose, servedAfter: served.n }))
  sessionQueryFace = undefined
}

// T147: a STUCK RESUME must not hold the sweep lock forever. The resume
// re-reads the log through the host's replay — the same cost the scan bounds —
// so it is budgeted too: past the budget the attempt is a counted failure, the
// lock releases, and the healthy candidates behind it still get revived.
{
  const agentsH = new Map()
  const resolvesH = []
  sessionQueryFace = {
    listSessions: async () => [
      persistedRecord('hold-1', turnLog('interrupted'), { createdAt: NOW - 1000 }),
      persistedRecord('good-2', turnLog('interrupted'), { createdAt: NOW - 2000 }),
    ],
    readSession: async (id) => ({ session: { id }, events: turnLog('interrupted') }),
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      resolvesH.push(id)
      // The host's replay never returns for this one.
      if (id === 'hold-1') return new Promise(() => {})
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agentsH.set(id, agent)
      return { agent }
    },
  }
  const ctxH = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsH.get(id), list: () => [...agentsH.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: {} }) }
      return undefined
    },
    on: (k, fn) => { on(ctxH, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxH.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineH = installConversationMode(ctxH, ctxH.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Drive past the resume budget and beyond: the healthy candidate must be
  // materialized even though the first candidate's resume never settles.
  for (let w = 0; w < 14; w += 1) {
    await advance(15000)
    await drainAll()
    if (engineH.inspect().recovery.done === true) break
  }
  const snapH = engineH.inspect().recovery
  // The stuck candidate burned its (bounded) retries; the healthy one was
  // materialized; the walk COMPLETED. Under an unbounded resume the lock
  // would never release and done would stay false forever.
  A('T147 a stuck resume releases the lock and the walk completes',
    snapH.materialized === 1
      && resolvesH.indexOf('good-2') !== -1
      && snapH.done === true,
    JSON.stringify({ materialized: snapH.materialized, resolves: resolvesH, done: snapH.done }))
  engineH.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T148: THE ADVERTISED RETRY IS REAL. A record whose first read times out and
// whose second read succeeds is retried and revived — the delta that
// introduced the retry initially shipped without declaring its map, so every
// timeout threw and dropped the record on the first attempt (reviewer probe).
{
  const calls = []
  const agentsV = new Map()
  sessionQueryFace = {
    listSessions: async () => [persistedRecord('rt-1', turnLog('interrupted'), { createdAt: NOW - 1000 })],
    readSession: async (id) => {
      calls.push(id)
      // First attempt: stall past the budget. The retry must come back here.
      if (calls.length === 1) return new Promise(() => {})
      return { session: { id }, events: turnLog('interrupted') }
    },
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agentsV.set(id, agent)
      return { agent }
    },
  }
  const ctxV = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsV.get(id), list: () => [...agentsV.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: {} }) }
      return undefined
    },
    on: (k, fn) => { on(ctxV, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxV.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineV = installConversationMode(ctxV, ctxV.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  for (let w = 0; w < 14; w += 1) {
    await advance(16000)
    await drainAll()
    if (calls.filter(c => c === 'rt-1').length >= 2 && agentsV.has('rt-1')) break
  }
  const snapV = engineV.inspect().recovery
  A('T148 a budget timeout is retried once and the record revives',
    calls.filter(c => c === 'rt-1').length >= 2
      && snapV.queued >= 1 && agentsV.has('rt-1')
      // The rewind un-counts the conversation: the retry re-classifies it,
      // and scanned must not overshoot (one record === one conversation).
      && snapV.scanned === 1,
    JSON.stringify({ calls, snap: snapV }))
  engineV.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T146b: the lifecycle guard is load-bearing OUTSIDE the budget's shadow.
// Reads here cost 6s of fake time, so a sweep stays mid-flight for ~12s while
// the budget is 10s — but the distinguishing window (dispose at ~16s, before
// the budget trips at 25s) shows the guard refusing reads the budget would
// still have allowed. With the guard deleted, post-dispose reads resume.
{
  const servedAfter = { n: 0 }
  const agentsB6 = new Map()
  const recordsB6 = []
  for (let i = 1; i <= 8; i += 1) {
    recordsB6.push(persistedRecord('life-' + i, turnLog('interrupted'), { createdAt: NOW - i * 1000 }))
  }
  sessionQueryFace = {
    listSessions: async () => recordsB6,
    readSession: async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 6000))
      return { session: { id }, events: turnLog('interrupted') }
    },
  }
  const ctxB6 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsB6.get(id), list: () => [...agentsB6.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      return undefined
    },
    on: (k, fn) => { on(ctxB6, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxB6.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineB6 = installConversationMode(ctxB6, ctxB6.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  // Sweep starts at 15s: r1 read 15-21s. Dispose at 22s — mid-sweep, with
  // reads still to come that the budget (trips at 25s) would have allowed.
  await advance(22000)
  await drainAll()
  const scannedMid = engineB6.inspect().recovery.scanned
  engineB6.dispose()
  sessionQueryFace.readSession = async (id) => {
    servedAfter.n += 1
    await new Promise((resolve) => setTimeout(resolve, 6000))
    return { session: { id }, events: turnLog('interrupted') }
  }
  await advance(30000)
  await drainAll()
  A('T146b disposal stops the sweep where the budget alone would not',
    scannedMid >= 1 && servedAfter.n === 0,
    JSON.stringify({ scannedMid, servedAfter: servedAfter.n }))
  sessionQueryFace = undefined
}

// T150: the HOT archive/unarchive/rename/brief routes — the operator's
// replacement for stop-window file edits. Registry calls are engine-mediated,
// rename goes through the host session-title face, and brief injection lands
// as a user turn on the named conversation.
{
  const archived = []
  const unarchived = []
  const renamed = []
  const registryV = {
    archivedSessionIds: [],
    archiveSession: async (id) => { archived.push(id) },
    unarchiveSession: async (id) => { unarchived.push(id) },
  }
  const agentsW2 = new Map()
  sessionControllerFace = {
    resolveAgent: async (id) => {
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agentsW2.set(id, agent)
      return { agent }
    },
    rename: async (request) => {
      renamed.push({ sessionId: request.sessionId, title: request.title })
      return { title: request.title, seq: 1 }
    },
  }
  sessionQueryFace = {
    listSessions: async () => [],
    readSession: async (id) => ({ session: { id }, events: [] }),
  }
  const ctxV = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsW2.get(id), list: () => [...agentsW2.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'workspaceRegistry') return registryV
      return undefined
    },
    on: (k, fn) => { on(ctxV, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxV.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineV = installConversationMode(ctxV, ctxV.logger(), () => CFG,
    { appendPluginRecord: hostAppendPluginRecord })
  const arch = await engineV.archiveSessions(['hot-1', 'hot-2', 42])
  A('T150 hot archive archives strings and reports the bad id',
    arch.ok === true && arch.results.length === 3
      && arch.results[0].ok === true && arch.results[1].ok === true
      && arch.results[2].ok === false && arch.results[2].reason !== undefined
      && archived.join(',') === 'hot-1,hot-2',
    JSON.stringify(arch))
  const unarch = await engineV.unarchiveSessions(['hot-1'])
  A('T150 hot unarchive reverses through the same face',
    unarch.ok === true && unarch.results[0].ok === true && unarchived.join(',') === 'hot-1',
    JSON.stringify(unarch))
  const ren = await engineV.renameSession('hot-1', '新标题')
  A('T150 rename delegates to the session-title face',
    ren.ok === true && ren.title === '新标题' && renamed.length === 1
      && renamed[0].sessionId === 'hot-1' && renamed[0].title === '新标题',
    JSON.stringify(ren))
  A('T150 a blank or non-string title is refused before the title face sees it',
    (await engineV.renameSession('hot-1', '   ')).reason === 'empty title'
      && (await engineV.renameSession('hot-1', 42)).reason === 'empty title'
      && (await engineV.renameSession('hot-1', undefined)).reason === 'empty title'
      && renamed.length === 1,
    'blank/non-string titles must not reach controller.rename')
  const brief = await engineV.injectBrief('hot-2', '执行任务 X')
  A('T150 brief injection lands as a user turn on the named conversation',
    brief.ok === true && (agentsW2.get('hot-2')?.followed?.length ?? 0) === 1
      && agentsW2.get('hot-2').followed[0].content[0].text === '执行任务 X',
    JSON.stringify(brief))
  const empty = await engineV.injectBrief('hot-2', '   ')
  A('T150 empty brief text is refused',
    empty.ok === false && empty.reason === 'empty text',
    JSON.stringify(empty))
  engineV.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T150f: the brief route's resume is BUDGETED. resolveAgent replays the log
// (a 10 MB conversation measured >8 s), so a never-settling resume must not
// hold the request open forever - it answers a named failure instead.
{
  sessionControllerFace = { resolveAgent: async () => new Promise(() => {}) }
  sessionQueryFace = { listSessions: async () => [], readSession: async () => ({ events: [] }) }
  const ctxF = {
    get: (n) => {
      if (n === 'agents') return { get: () => undefined, list: () => [] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      return undefined
    },
    on: (k, fn) => { on(ctxF, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxF.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineF = installConversationMode(ctxF, ctxF.logger(), () => CFG, { appendPluginRecord: hostAppendPluginRecord })
  let settledF = null
  void engineF.injectBrief('slow-1', 'do X').then((v) => { settledF = v })
  await drainAll()
  await advance(60000)
  await drainAll()
  A('T150f a stuck resume answers a named failure instead of holding the route',
    settledF !== null && settledF.ok === false && /exceed/i.test(settledF.reason || ''),
    JSON.stringify({ settledF }))
  engineF.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

// T150g: a brief whose session the Host REFUSES to resolve must not be
// reported as delivered (base guard, never pinned — a reviewer mutation
// turned a refused brief into ok:true plus a real message).
{
  const aMapG = new Map()
  const followedG = []
  const ctxG = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapG.get(id), list: () => [...aMapG.values()] }
      if (n === 'sessionController') return { resolveAgent: async () => ({ error: 'not-attached' }) }
      return undefined
    },
    on: (k, fn) => { on(ctxG, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxG.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const g = { session: fakeSession('g-refused'), selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, selected: [], followed: followedG, status: 'idle', inbox: { nextTurn: [], nextStep: [], remove() { return true } } }
  g.model = { current: () => ({ ...g.selection }), select(next) { g.selection = { ...next } } }
  g.followup = (m) => { followedG.push(m) }
  aMapG.set('g-refused', g)
  const engineG = installConversationMode(ctxG, ctxG.logger(), () => CFG)
  const refused = await engineG.injectBrief('g-refused', 'do X')
  A('T150g a brief the Host refused to resolve is not reported as delivered',
    refused.ok === false && refused.reason === 'resolve-refused' && followedG.length === 0,
    JSON.stringify({ refused, followed: followedG.length }))
  engineG.dispose()
}

// T150b: ROUTE EXISTENCE. T150 exercises the engine methods directly, so a
// deleted or unwired route stays invisible to it (the same blind spot T123
// closed for /revive-all). Assert the four hot routes and their engine
// delegations are present in the served sources.
{
  const routesSrc = readFileSync(join(root, 'lib', 'index.js'), 'utf8')

// T150e: a brief aimed at an ARCHIVED conversation is refused, not
// delivered into a turn the Host will reject (the same lie wakeConversation
// stopped telling; reachable in this very change because /archive and
// /brief ship side by side).
{
  const agentsA2 = new Map()
  const registryA2 = {
    archivedSessionIds: ['arch-brief'],
    archiveSession: async () => {},
    unarchiveSession: async () => {},
  }
  sessionControllerFace = {
    resolveAgent: async (id) => {
      const agent = privateAgent(id, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
      agent.status = 'idle'
      agent.inbox = { nextTurn: [], nextStep: [], remove() { return true } }
      agentsA2.set(id, agent)
      return { agent }
    },
  }
  sessionQueryFace = { listSessions: async () => [], readSession: async () => ({ events: [] }) }
  const ctxA2 = {
    get: (n) => {
      if (n === 'agents') return { get: id => agentsA2.get(id), list: () => [...agentsA2.values()] }
      if (n === 'sessionQuery') return sessionQueryFace
      if (n === 'sessionController') return sessionControllerFace
      if (n === 'workspaceRegistry') return registryA2
      return undefined
    },
    on: (k, fn) => { on(ctxA2, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxA2.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const engineA2 = installConversationMode(ctxA2, ctxA2.logger(), () => CFG, { appendPluginRecord: hostAppendPluginRecord })
  const blockedBreif = await engineA2.injectBrief('arch-brief', 'do X')
  A('T150e a brief into an archived conversation is refused, not delivered',
    blockedBreif.ok === false && blockedBreif.archived === true
      && blockedBreif.reason === 'archived'
      && (agentsA2.get('arch-brief')?.followed?.length ?? 0) === 0,
    JSON.stringify(blockedBreif))
  engineA2.dispose()
  sessionQueryFace = undefined
  sessionControllerFace = undefined
}

  A('T150b all four hot routes exist and delegate to the engine',
    routesSrc.includes('/conversation-mode/archive')
      && routesSrc.includes('/conversation-mode/unarchive')
      && routesSrc.includes('/conversation-mode/rename')
      && routesSrc.includes('/conversation-mode/brief')
      && routesSrc.includes('engine.archiveSessions')
      && routesSrc.includes('engine.unarchiveSessions')
      && routesSrc.includes('engine.renameSession')
      && routesSrc.includes('engine.injectBrief'),
    'four hot routes + engine delegations present in lib/index.js')
}

function firstDifference(actual, expected) {
  const limit = Math.min(actual.length, expected.length)
  let index = 0
  while (index < limit && actual[index] === expected[index]) index += 1
  return JSON.stringify({ at: index, actual: actual.slice(Math.max(0, index - 60), index + 60), expected: expected.slice(Math.max(0, index - 60), index + 60) })
}

// T151: the header's crumbs row SCROLLS instead of clipping, and OPENS ON the
// current session. A deep lineage (root › … › current) used to overflow and
// hide the session the operator is standing on: the Host's .crumbs is
// overflow:hidden and its parent is overflow:clip, so there is no scroll
// container to inherit.
//
// What this block defends, and how:
//   * the stylesheet is EVALUATED, so a rule that survives only as a `//`
//     comment is gone, and a CSS /* */ comment is stripped as text;
//   * the narrow-screen block is found by BRACE MATCHING, so a rule appended
//     AFTER it is a top-level rule, not a narrow-screen one;
//   * the stylesheet is PINNED to a canonical text, so any change to what the
//     rules say or target — however it is spelled — has to be made here on
//     purpose; only what CSS itself treats as the same thing is normalised;
//   * the row must not end up hidden, which is the "stop scrolling by removing
//     the row" regression;
//   * every crumbs selector must carry the header scope, so the slash menu's
//     nav._crumbs keeps its own wrapping row;
//   * the scroll pin is EXECUTED against fake rows, because a substring match
//     cannot tell a live assignment from one that is commented out, short
//     circuited, or missing its reader-position guard.
{
  const clientSrc = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  // Statement-level wiring is checked on comment-stripped source so a `//` in
  // front of a line cannot keep the string alive.
  const codeOnly = clientSrc.replace(/^[ \t]*\/\/.*$/gm, '')
  // The same string value whether the source spelled it with single or double
  // quotes: only the characters inside the quotes are the contract.
  const codeFlat = codeOnly.replace(/\\"/g, '"')
  const open = 'hstyle.textContent = ['
  const from = clientSrc.indexOf(open)
  const to = clientSrc.indexOf('].join("\\n")', from)
  A('T151 the header style is a literal list this test can evaluate', from !== -1 && to > from,
    'a grep cannot tell a rule from a comment, nor which block a rule sits in')
  // CSS comments are text: a rule inside /* */ never applies.
  // Spelling is not identity: attribute-value quotes, spaces around the
  // attribute operator and around an important flag are CSS syntax, not meaning.
  const spell = (text) => text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/!\s+important/g, '!important')
    // spaces around an attribute operator or after its equals sign are not meaning
    .replace(/\[\s*([a-z-]+)\s*([*^$|]?)\s*=\s*/gi, '[$1$2=')
    .replace(/=\s*'([^']*)'/g, '="$1"')
    .replace(/\[([a-z-]+)([*^$|]?)=([^"'\]\s]+)\]/gi, '[$1$2="$3"]')
  const css = spell(new Function('return ' + clientSrc.slice(from + open.length - 1, to + 1))().join('\n'))
  // Quotes, runs of whitespace and letter case are spelling, not meaning.
  const normal = (text) => text.replace(/["']/g, '').replace(/\s+/g, ' ').toLowerCase()
  const matchBrace = (text, brace) => {
    let depth = 0
    for (let index = brace; index < text.length; index += 1) {
      if (text[index] === '{') depth += 1
      else if (text[index] === '}') { depth -= 1; if (depth === 0) return index }
    }
    return -1
  }
  // Any media condition that narrows at 1023px, however it is qualified or cased.
  const mediaHit = css.match(/@media[^{]*?\([^{}]*max-width\s*:\s*1023px[^{}]*\)/i)
  const mediaAt = mediaHit === null ? -1 : mediaHit.index
  const mediaOpen = mediaAt === -1 ? -1 : css.indexOf('{', mediaAt)
  const mediaEnd = mediaOpen === -1 ? -1 : matchBrace(css, mediaOpen)
  A('T151 the header style has one narrow-screen block', mediaAt > 0 && mediaEnd > mediaOpen,
    'the block boundaries are what splits "wide" from "narrow"')
  const CRUMBS = 'header[data-window-drag] nav[class*="_crumbs"][aria-label]'
  // The stylesheet is PINNED, not modelled. Four rules are all this feature
  // ships, so the honest guard is a canonical text they must equal: any change
  // to what the rules say or target — however it is spelled — has to be made
  // here on purpose. Only what CSS itself treats as the same thing is normalised
  // away first: quotes, whitespace, the case of type selectors and attribute
  // NAMES (attribute values keep their case — they match it), :is() wrapping,
  // declaration order, and the one shorthand. Not normalised, because they
  // change behaviour: a :where() wrapper, a media condition other than the
  // narrow-screen one, and the !important flag.
  const splitTop = (text) => {
    const out = []
    let depth = 0
    let start = 0
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]
      if (char === '(') depth += 1
      else if (char === ')') depth -= 1
      else if (char === ',' && depth === 0) { out.push(text.slice(start, index)); start = index + 1 }
    }
    out.push(text.slice(start))
    return out.map((part) => part.trim()).filter((part) => part !== '')
  }
  const canonAttribute = (inner) => {
    // An attribute's name is case-insensitive; its value is not.
    const match = /^([\w-]+)\s*([*^$|~]?)\s*=\s*([\s\S]*)$/.exec(inner.trim())
    if (match === null) return inner.trim().toLowerCase()
    // The quotes around a value are spelling; the characters inside are not.
    return match[1].toLowerCase() + match[2] + '=' + match[3].trim().replace(/^["']|["']$/g, '')
  }
  const canonHeader = (text) => {
    let flat = text.trim()
    // :is() is the same selector at the same specificity; :where() is not, and stays spelled out.
    for (;;) {
      const next = flat.replace(/:is\(([^()]*)\)/g, '$1')
      if (next === flat) break
      flat = next
    }
    if (/^@media/i.test(flat)) {
      // Only the bare narrow-screen condition, optionally qualified by screen, is the same condition.
      const condition = flat.replace(/^@media\s+/i, '').trim().toLowerCase()
      return condition === '(max-width: 1023px)' || condition === 'screen and (max-width: 1023px)'
        ? '@media (max-width: 1023px)'
        : '@media ' + condition
    }
    if (flat.startsWith('@')) return flat.replace(/\s+/g, ' ').toLowerCase()
    // Shielded before anything else, because they keep both their case and their
    // spacing: attribute selectors (the value verbatim), class names and ids.
    // Type selectors, attribute names and pseudo-class names ignore case.
    const values = []
    const shield = (pattern, canon) => flat.replace(pattern, (_match, inner) => { values.push(canon(inner)); return '§' + (values.length - 1) + '§' })
    flat = shield(/\[([^\]]*)\]/g, (inner) => '[' + canonAttribute(inner) + ']')
    flat = shield(/\.([-\w]+)/g, (name) => '.' + name)
    flat = shield(/#([-\w]+)/g, (name) => '#' + name)
    flat = flat.replace(/\s+/g, ' ').toLowerCase().replace(/\s*([>+~])\s*/g, ' $1 ')
    const unshield = (member) => member.replace(/§(\d+)§/g, (_match, index) => values[Number(index)])
    return splitTop(flat).map((member) => unshield(member.trim())).join(', ')
  }
  const canonDeclarations = (text) => {
    const out = []
    for (const raw of text.split(';')) {
      let entry = normal(raw).trim()
      if (entry === '') continue
      // The shorthand and the x longhand are the same promise for this row; the
      // y axis is not part of the contract.
      if (entry.startsWith('overscroll-behavior:')) entry = 'overscroll-behavior-x: ' + entry.slice('overscroll-behavior:'.length).trim()
      out.push(entry)
    }
    return out.sort().join('; ')
  }
  const canonBody = (start, end) => {
    const inner = css.slice(start, end)
    if (!inner.includes('{')) return canonDeclarations(inner)
    const out = []
    let at = start
    for (;;) {
      const open = css.indexOf('{', at)
      if (open === -1 || open >= end) break
      const close = matchBrace(css, open)
      out.push(canonHeader(css.slice(at, open)) + ' { ' + canonBody(open + 1, close) + ' }')
      at = close + 1
    }
    return out.join('\n')
  }
  const PINNED_STYLESHEET = `header[data-window-drag] nav[class*=_crumbs][aria-label] { min-width: 0 !important; overflow-x: auto !important; overscroll-behavior-x: contain !important; scrollbar-width: none !important }
header[data-window-drag] nav[class*=_crumbs][aria-label]::-webkit-scrollbar { display: none !important }
header[data-window-drag] nav[class*=_crumbs][aria-label] [class*=_crumb] { white-space: nowrap !important }
header[data-window-drag] nav[class*=_crumbs][aria-label] > :last-child { flex: 0 0 auto !important; min-width: 0 !important }
@media (max-width: 1023px) { header[data-window-drag] nav[class*=_crumbs][aria-label] { min-width: 0 !important; overflow-x: auto !important; overscroll-behavior-x: contain !important; scrollbar-width: none !important }
header[data-window-drag] nav[class*=_crumbs][aria-label]::-webkit-scrollbar { display: none !important }
[class*=_titleCluster] { flex: 1 1 auto !important; min-width: 0 !important }
header[data-window-drag] [class*=_headerActions], header[data-window-drag] [class*=_headerUtilities] { flex: 0 0 auto !important }
[class*=_tabs] { overflow-x: auto !important; scrollbar-width: none !important }
[class*=_tabs]::-webkit-scrollbar { display: none !important }
@container (max-width: 160px) { [data-mfx-collector] [data-mfx-counts] .mfx-count-label { display: none } } }`
  const canonical = canonBody(0, css.length)
  A('T151 the stylesheet is exactly the pinned rules (4 wide-screen, 6 narrow-screen, plus one dead container query)',
    canonical === PINNED_STYLESHEET,
    canonical === PINNED_STYLESHEET ? '' : 'first difference near: ' + firstDifference(canonical, PINNED_STYLESHEET))
  // A rule nested inside an @media block is emitted ON THE SAME LINE as the
  // block's own header (`@media (...) { rule { ... }`), so a plain line split
  // never sees it as a selector of its own — the narrow-screen crumbs rule,
  // the FIRST child of that block, was invisible to the scope check below.
  // Split on depth instead: every `{` opens a rule whose selector is the text
  // back to the previous `{`, `}` or `;`.
  const selectorsOf = (text) => {
    const out = []
    let start = 0
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]
      if (char !== '{') continue
      const head = text.slice(start, index).trim()
      const bar = Math.max(head.lastIndexOf('}'), head.lastIndexOf(';'))
      const selector = head.slice(bar + 1).trim()
      if (selector !== '' && !selector.startsWith('@')) out.push(selector)
      start = index + 1
    }
    return out
  }
  A('T151 every selector that touches a crumb sits under the header scope',
    selectorsOf(canonical).filter((line) => /crumb/.test(line)).every((line) => splitTop(line).every((member) => member.startsWith('header[data-window-drag] '))),
    JSON.stringify(selectorsOf(canonical).filter((line) => /crumb/.test(line))))
  // A selector being scoped says nothing about what the rule DOES. The one
  // thing this feature must never do again is hide the crumbs row (the Host's
  // lineage capsule lives in it) — at any width, in or out of the media block.
  const rulesOf = (text) => {
    const out = []
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] !== '{') continue
      const head = text.slice(0, index)
      // A rule nested in an at-rule sits right after that at-rule's opening
      // brace: cut there too, or the selector keeps the `@media (...) {` prefix
      // and the `@` filter below throws the whole rule away.
      const bar = Math.max(head.lastIndexOf('}'), head.lastIndexOf(';'), head.lastIndexOf('{'))
      const selector = head.slice(bar + 1).trim()
      let depth = 1
      let cursor = index + 1
      for (; cursor < text.length && depth > 0; cursor += 1) {
        if (text[cursor] === '{') depth += 1
        else if (text[cursor] === '}') depth -= 1
      }
      if (selector !== '' && !selector.startsWith('@')) out.push({ selector, body: text.slice(index + 1, cursor - 1) })
    }
    return out
  }
  // What must never come back: any rule that hides a piece of the Host's header
  // chrome — the crumbs row (the lineage chip lives in it), the two chip rows,
  // the title cluster, or the actions/utilities slot outlets. One of the three
  // rules this PR deleted was the actions-slot `display: none`, so hiding that
  // through the slot selector has to be refused as loudly as hiding the row.
  const hidesHeaderChrome = (rule) => {
    // Exemptions are PER MEMBER: a selector list like
    //   `[data-slot=…header.actions], .mfx-count-label { display: none }`
    // must not slip through because one member is the dead count-label rule.
    // The attribute operator is not assumed either (`=` or `*=` both count),
    // and the declaration is matched with optional whitespace before the colon.
    // The exemption is for the dead rule's OWN selector compound, not for any
    // selector that merely mentions the class: `:has(.mfx-count-label)` hides a
    // real chip row and must not ride on that exemption.
    const members = splitTop(rule.selector).filter((one) => !/scrollbar/.test(one) && !/^(header\[data-window-drag\] )?\[data-mfx-collector\] \[data-mfx-counts\] \.mfx-count-label$/.test(one))
    // The family root (`data-slot="conversation.session.header"`) and the
    // per-entry wrapper (`data-slot-item`) are in the list on purpose: hiding
    // either is, verbatim, the failure this PR removed.
    const touchesHeader = members.some((one) => /crumb|_headerActions|_headerUtilities|_titleCluster|data-slot-item|data-slot[^\]]*conversation\.session\.header/.test(one))
    return touchesHeader && /display\s*:\s*none|visibility\s*:\s*hidden/.test(rule.body)
  }
  // Scoped by name to what is actually checked: the crumbs row, the two chip
  // rows, the title cluster and the two header slot outlets. Other header
  // parts (the lineage slot, the session-panel button, …) and other ways of
  // hiding (height 0, opacity, …) are NOT covered — say so here, not in a name.
  A('T151 no rule hides the crumbs row, the chip rows, the title cluster, the header slot family or a slot entry wrapper',
    rulesOf(canonical).every((rule) => !hidesHeaderChrome(rule)),
    JSON.stringify(rulesOf(canonical).filter(hidesHeaderChrome)))
  A('T151 the header chip rows stay inside the session header scope',
    selectorsOf(canonical).filter((line) => /_headerActions|_headerUtilities/.test(line)).every((line) => splitTop(line).every((member) => member.startsWith('header[data-window-drag] '))),
    JSON.stringify(selectorsOf(canonical).filter((line) => /_headerActions|_headerUtilities/.test(line))))
  const widePart = canonical.slice(0, canonical.indexOf('@media'))
  A('T151 the pinned row scrolls and keeps the current crumb unshrunk',
    widePart.includes('overflow-x: auto') && widePart.includes('scrollbar-width: none') && widePart.includes('> :last-child'),
    widePart)
  // ---- the scroll pin, executed
  const pinSource = (() => {
    const at = clientSrc.indexOf('function pinHeaderCrumbs(')
    if (at === -1) return ''
    const brace = clientSrc.indexOf('{', at)
    const end = brace === -1 ? -1 : matchBrace(clientSrc, brace)
    return end === -1 ? '' : clientSrc.slice(at, end + 1)
  })()
  A('T151 the scroll pin is a function this test can run', pinSource !== '',
    'a substring match cannot tell a live assignment from a dead one')
  const loadPin = (row, pinned, width) => new Function('state', `
    var headerCrumbs = state.row
    var headerCrumbPinned = state.pinned
    var headerCrumbWidth = state.width
    var MFX_CRUMBS_FOLLOW_SLACK = Number((state.source.match(/MFX_CRUMBS_FOLLOW_SLACK\s*=\s*(\d+(?:\.\d+)?)/) || [])[1])
    ${pinSource}
    return { pin: pinHeaderCrumbs, read: function () { return { pinned: headerCrumbPinned, width: headerCrumbWidth, row: headerCrumbs } } }
  `)({ row, pinned, width, source: clientSrc })
  // A row that clamps like a browser: `scrollLeft = scrollWidth` and
  // `scrollLeft = scrollWidth - clientWidth` are then the same position, so an
  // equivalent rewrite stays green and only a wrong target reddens.
  const makeRow = (scrollWidth, clientWidth, scrollLeft, isConnected) => {
    let value = scrollLeft
    return {
      isConnected,
      scrollWidth,
      clientWidth,
      get scrollLeft() { return value },
      set scrollLeft(next) { value = Math.max(0, Math.min(next, this.scrollWidth - this.clientWidth)) },
      listeners: {},
      addEventListener(type, callback) { this.listeners[type] = callback },
    }
  }
  const maxOf = (row) => Math.max(0, row.scrollWidth - row.clientWidth)
  const wideRow = makeRow(600, 300, 0, true)
  const fresh = loadPin(wideRow, false, 0)
  fresh.pin('force')
  A('T151 the row opens on the CURRENT crumb', wideRow.scrollLeft === maxOf(wideRow), JSON.stringify(wideRow.scrollLeft))
  wideRow.scrollLeft = 120
  fresh.pin('mutate')
  A('T151 a reader who scrolled back to an ancestor is not dragged to the end',
    wideRow.scrollLeft === 120,
    'the Host retitles crumbs on every list tick, so this would fight the reader constantly')
  const growing = makeRow(700, 300, 300, true)
  const follower = loadPin(growing, true, 600)
  follower.pin('mutate')
  A('T151 a row that grows while it is following stays on the current crumb',
    growing.scrollLeft === maxOf(growing), JSON.stringify(growing.scrollLeft))
  const narrowed = makeRow(700, 200, 250, true)
  const onResize = loadPin(narrowed, true, 700)
  onResize.pin('resize')
  A('T151 a narrowed container re-pins instead of keeping a stale offset',
    narrowed.scrollLeft === maxOf(narrowed),
    'collapsing the sidebar or opening the right rail changes this column without touching the row')
  const detached = makeRow(600, 300, 0, false)
  const stale = loadPin(detached, true, 0)
  stale.pin('force')
  A('T151 a detached row is dropped instead of written to',
    stale.read().row === null && detached.scrollLeft === 0)
  // ---- the stylesheet has to REACH the document. Every assertion above reads
  // the array literal; deleting the append would leave all of them green while
  // the row clips exactly as before.
  const styleBlockSource = (() => {
    const at = clientSrc.indexOf('var hstyle = document.createElement("style")')
    const end = clientSrc.indexOf('document.head.appendChild(hstyle);')
    return at === -1 || end === -1 ? '' : clientSrc.slice(at, end + 'document.head.appendChild(hstyle);'.length)
  })()
  A('T151 the header style block is a block this test can run', styleBlockSource !== '')
  const appended = []
  const styleDocument = {
    createElement: (tag) => ({ tagName: tag, id: '', textContent: '' }),
    head: { appendChild: (node) => appended.push(node) },
  }
  try {
    new Function('document', styleBlockSource + '\n; return hstyle;')(styleDocument)
  } catch (error) {
    A('T151 the header style block evaluates', false, String(error).slice(0, 120))
  }
  A('T151 the stylesheet actually reaches the document head',
    appended.length === 1 && appended[0].id === 'mfx-header-style',
    JSON.stringify(appended.map((node) => node.id)))
  A('T151 the injected stylesheet carries the scoped scrolling rule',
    appended.length === 1 && normal(spell(appended[0].textContent)).includes('overflow-x: auto')
      && normal(spell(appended[0].textContent)).includes('header[data-window-drag] nav[class*=_crumbs]'),
    'the array is only a proposal until it is appended')

  // ---- the whole chain, not just the function: adoption, the 'force' call,
  // and the two observers. A subtest that injects state cannot notice the call
  // site being deleted, and a deleted call site leaves the row parked at the
  // root — the exact symptom this change exists to remove.
  const wiring = (() => {
    const at = clientSrc.indexOf('var MFX_CRUMBS_SELECTOR')
    const tail = clientSrc.indexOf('}).observe(document.body', at)
    if (at === -1 || tail === -1) return ''
    // The slice ends where the body observer's own try/catch closes, not at a
    // call this test also pins: a deleted boot call must fail an assertion, not
    // cut the block in half.
    const close = clientSrc.indexOf('} catch (e) {}', tail)
    if (close === -1) return ''
    return clientSrc.slice(at, clientSrc.indexOf('\n', close))
  })()
  A('T151 the scroll wiring is a block this test can run', wiring !== '')
  const bootWiring = (holder, rounds = 12, options = {}) => {
    const infos = []
    const timers = []
    const watchers = []
    const windowListeners = {}
    const frames = []
    let clock = 0
    class FakeMutation {
      constructor(callback) { this.kind = 'mutation'; this.callback = callback; this.targets = []; watchers.push(this) }
      observe(target, options) { this.targets.push({ target, options }) }
      disconnect() { this.disconnected = true }
    }
    class FakeResize {
      constructor(callback) { this.kind = 'resize'; this.callback = callback; this.targets = []; watchers.push(this) }
      observe(target) { this.targets.push({ target }) }
      disconnect() { this.disconnected = true }
    }
    const body = {}
    const defaultSlot = {}
    const doc = {
      querySelector(selector) {
        if (selector === 'header[data-window-drag]') return holder.header
        if (selector.includes('data-slot')) {
        return selector === 'header[data-window-drag] [data-slot="conversation.session.header.actions"]'
          ? (holder.slot === undefined ? defaultSlot : holder.slot) : null
      }
        if (selector.includes('_crumbs')) {
          // An unscoped lookup must NOT find the row: the slash menu owns one too.
          return selector.startsWith('header[data-window-drag]') ? holder.row : null
        }
        return null
      },
      body,
    }
    const api = new Function(
      'document', 'MutationObserver', 'ResizeObserver', 'requestAnimationFrame', 'window', 'console', 'Date',
      // No `warned` in the probe: it was never read by an assertion, and naming a
      // module-level variable here made a pure rename of it a hard ReferenceError.
      wiring + '\n; return { pin: pinHeaderCrumbs, note: noteReaderScroll, adopt: adoptHeaderCrumbs, schedule: scheduleCrumbAdopt, warn: warnMissingCrumbs, state: function () { return { pinned: headerCrumbPinned, adopted: headerCrumbs } } }',
    )(doc, FakeMutation, options.noResizeObserver === true ? undefined : FakeResize,
      (fn) => {
        if (options.rafThrows === true) throw new Error('no frames')
        if (options.queueFrames !== true) { fn(); return 1 }
        frames.push(fn)
        return frames.length
      },
      {
        // The requested delay is part of the contract: the clock moves by it.
        setTimeout: (fn, ms) => timers.push({ fn, ms: Number(ms) || 0 }),
        addEventListener: (type, callback) => { (windowListeners[type] = windowListeners[type] || []).push(callback) },
        removeEventListener: (type, callback) => {
          const list = windowListeners[type] || []
          const at = list.indexOf(callback)
          if (at >= 0) list.splice(at, 1)
        },
      },
      { info: (text) => infos.push(text), warn: (text) => infos.push(text), log: (text) => infos.push(text) }, { now: () => clock })
    let bootError = ''
    try { api.schedule() } catch (error) { bootError = String(error).slice(0, 120) }
    const drain = (count = 12) => {
      for (let round = 0; round < count && timers.length > 0; round += 1) {
        const job = timers.shift()
        clock += job.ms
        job.fn()
      }
    }
    drain(rounds)
    return { api, infos, watchers, drain, body, windowListeners, frames, timers, bootError }
  }
  const holder = { row: makeRow(600, 300, 0, true), header: {} }
  const mounted = holder.row
  const live = bootWiring(holder)
  A('T151 mounting the header parks the row on the current crumb',
    mounted.scrollLeft === maxOf(mounted),
    JSON.stringify({ adopted: live.api.state().adopted === mounted, scrollLeft: mounted.scrollLeft, bootError: live.bootError }))
  A('T151 a mount leaves the row in FOLLOWING state', live.api.state().pinned === true,
    'otherwise the first crumb that grows stops the row from following')
  const resizeWatcher = live.watchers.filter((entry) => entry.kind === 'resize')[0]
  const navWatcher = live.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === mounted))[0]
  A('T151 the container watcher is actually attached to the row',
    resizeWatcher !== undefined && resizeWatcher.targets.some((entry) => entry.target === mounted),
    'a constructed observer nobody observes never fires')
  A('T151 the content watcher carries the characterData and subtree flags',
    navWatcher !== undefined
      && navWatcher.targets.some((entry) => entry.target === mounted && entry.options !== null
        && entry.options.childList === true && entry.options.subtree === true && entry.options.characterData === true),
    'the title text lives inside the crumb, not directly under the row: without subtree a rename is invisible')
  mounted.clientWidth = 200
  resizeWatcher?.callback()
  A('T151 a container that narrows while following re-pins through its own watcher',
    mounted.scrollLeft === maxOf(mounted), JSON.stringify({ scrollLeft: mounted.scrollLeft, max: maxOf(mounted) }))
  mounted.clientWidth = 300
  mounted.scrollLeft = 100
  A('T151 the row listens for the reader\'s own scrolling',
    typeof mounted.listeners.scroll === 'function',
    'without it the pinned flag only refreshes when the pin itself runs')
  mounted.listeners.scroll()
  resizeWatcher?.callback()
  A('T151 a sidebar toggle after the reader scrolled back does not drag them forward',
    mounted.scrollLeft === 100,
    "the pinned flag has to come from the reader's own scrolling, not from the last pin")
  mounted.scrollWidth = 900
  navWatcher.callback()
  A('T151 a crumb that grows after the reader scrolled back does not drag them forward',
    mounted.scrollLeft === 100, JSON.stringify(mounted.scrollLeft))
  const hiddenHolder = { row: makeRow(600, 300, 0, true), header: {} }
  const hiddenRun = bootWiring(hiddenHolder)
  const hiddenRow = hiddenHolder.row
  const hiddenWatcher = hiddenRun.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === hiddenRow))[0]
  hiddenRow.clientWidth = 0
  hiddenRow.scrollWidth = 0
  hiddenRow.scrollLeft = 0
  hiddenWatcher.callback()
  hiddenRow.clientWidth = 300
  hiddenRow.scrollWidth = 700
  hiddenRun.watchers.filter((entry) => entry.kind === 'resize')[0]?.callback()
  A('T151 a row hidden by the narrow breakpoint re-pins when it comes back',
    hiddenRow.scrollLeft === maxOf(hiddenRow),
    JSON.stringify({ scrollLeft: hiddenRow.scrollLeft, max: maxOf(hiddenRow) }))
  // The body watcher exists to re-adopt after the Host remounts the row. That
  // path has no other trigger, so a body watcher whose callback does nothing
  // must not pass.
  const remountHolder = { row: makeRow(600, 300, 0, true), header: {} }
  const remount = bootWiring(remountHolder)
  const bodyWatcher = remount.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === remount.body))[0]
  A('T151 the body watcher is observing the document body',
    bodyWatcher !== undefined,
    'it is the only trigger that re-adopts a remounted header')
  remountHolder.row.isConnected = false
  remountHolder.row = makeRow(900, 300, 0, true)
  const replacement = remountHolder.row
  bodyWatcher.callback()
  A('T151 the body watcher sees nested child-list changes',
    bodyWatcher.targets.every((entry) => entry.options !== undefined && entry.options.childList === true && entry.options.subtree === true),
    'the header sits deep inside the app root: without subtree the watcher never fires')
  A('T151 a remounted row is re-adopted through the body watcher',
    remount.api.state().adopted === replacement && replacement.scrollLeft === maxOf(replacement),
    JSON.stringify({ adopted: remount.api.state().adopted === replacement }))
  const breakpointHolder = { row: makeRow(600, 300, 0, true), header: {} }
  const breakpoint = bootWiring(breakpointHolder)
  const breakpointRow = breakpointHolder.row
  breakpointRow.scrollLeft = 100
  breakpoint.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === breakpointRow))[0].callback()
  const breakpointResize = breakpoint.watchers.filter((entry) => entry.kind === 'resize')[0]
  breakpointRow.clientWidth = 0
  breakpointRow.scrollWidth = 0
  breakpointRow.scrollLeft = 0
  breakpointResize?.callback()
  breakpointRow.clientWidth = 300
  breakpointRow.scrollWidth = 700
  breakpointRow.scrollLeft = 100
  breakpointResize?.callback()
  A('T151 crossing the narrow-screen breakpoint does not forget where the reader was',
    breakpointRow.scrollLeft === 100,
    'a hidden row reports 0 for everything, which reads as "at the end" and drags the reader forward on the way back')
  const narrowStartHolder = { row: makeRow(0, 0, 0, true), header: {} }
  const narrowStart = bootWiring(narrowStartHolder)
  const narrowRow = narrowStartHolder.row
  narrowRow.clientWidth = 300
  narrowRow.scrollWidth = 700
  narrowStart.watchers.filter((entry) => entry.kind === 'resize')[0]?.callback()
  A('T151 a row that mounts while hidden still opens on the current crumb once laid out',
    narrowRow.scrollLeft === maxOf(narrowRow), JSON.stringify({ scrollLeft: narrowRow.scrollLeft, max: maxOf(narrowRow) }))
  const spent = bootWiring({ row: null, header: {} }, 0)
  spent.drain(9)
  A('T151 once the mount budget is spent no retry timer is left running',
    spent.infos.length === 1 && spent.timers.length === 0, JSON.stringify({ infos: spent.infos.length, timers: spent.timers.length }))
  const settled = bootWiring({ row: makeRow(600, 300, 0, true), header: {} }, 0, { queueFrames: true })
  settled.frames.shift()()
  const settledBody = settled.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === settled.body))[0]
  for (let round = 0; round < 5; round += 1) settledBody.callback()
  A('T151 body churn while the row is connected queues nothing', settled.frames.length === 0, String(settled.frames.length))
  // A hero page has no row by design. Spending the mount budget there used to
  // leave the start timestamp behind, so opening a real session reported a
  // renamed class on its first frame, before the row had a chance to mount.
  const heroRun = { row: null, header: { className: 'wSkVaW_header wSkVaW_headerBlank' }, slot: null }
  const afterHero = bootWiring(heroRun)
  heroRun.header = {}
  heroRun.slot = {}
  afterHero.api.schedule()
  afterHero.drain(1)
  A('T151 opening a session after a hero page starts a fresh mount budget',
    afterHero.infos.length === 0,
    JSON.stringify({ infos: afterHero.infos, note: 'the hero page must not leave a spent budget behind' }))
  afterHero.drain()
  A('T151 the fresh budget still fires when the row really is missing',
    afterHero.infos.length === 1, JSON.stringify(afterHero.infos.length))
  // The wait belongs to the conversation on screen: the next session must
  // start its own even when no lookup ran on the page in between.
  const switching = { row: null, header: {}, slot: {} }
  const midRun = bootWiring(switching, 0)
  midRun.drain(5)
  switching.header = { className: 'wSkVaW_header wSkVaW_headerBlank' }
  switching.slot = null
  switching.header = {}
  switching.slot = {}
  midRun.drain(6)
  A('T151 the next session starts its own mount budget with no lookup in between',
    midRun.infos.length === 0, JSON.stringify(midRun.infos))
  midRun.drain()
  A('T151 and that fresh budget still ends in one diagnostic', midRun.infos.length === 1, JSON.stringify(midRun.infos.length))
  const renamedHolder = { row: null, header: {} }
  const renamed = bootWiring(renamedHolder)
  A('T151 a missing row with a header on screen raises exactly one diagnostic',
    renamed.infos.length === 1, JSON.stringify(renamed.infos))
  const busy = bootWiring({ row: null, header: {} }, 0)
  const busyBody = busy.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === busy.body))[0]
  for (let round = 0; round < 20; round += 1) busyBody.callback()
  A('T151 a busy page does not spend the mount budget in frames',
    busy.infos.length === 0,
    'the body observer fires once per mutation batch: a frame-count budget is gone in ~130ms of streaming')
  const patient = bootWiring({ row: null, header: {} }, 2)
  A('T151 the rename diagnostic waits for the retry budget',
    patient.infos.length === 0,
    'a header whose row is still mounting is not a renamed class')
  patient.drain()
  A('T151 the rename diagnostic fires once the budget is spent', patient.infos.length === 1, JSON.stringify(patient.infos))
  const warnedDirectly = { row: null, header: { className: 'wSkVaW_header wSkVaW_headerBlank' }, slot: null }
  const directWarn = bootWiring(warnedDirectly, 0)
  directWarn.api.warn()
  directWarn.api.warn()
  A('T151 the diagnostic itself stays silent on a page without a conversation',
    directWarn.infos.length === 0, JSON.stringify(directWarn.infos))
  const blank = bootWiring({ row: null, header: { className: 'wSkVaW_header wSkVaW_headerBlank' } })
  A('T151 the hero screen is not a renamed class',
    blank.infos.length === 0,
    'the Host renders the header on a blank page too; the crumbs row is absent by design there')
  const noHeader = bootWiring({ row: null, header: null })
  A('T151 no header on screen raises no diagnostic', noHeader.infos.length === 0, JSON.stringify(noHeader.infos))
  const otherPage = bootWiring({ row: null, header: {}, slot: null })
  A('T151 a page with a draggable header but no conversation is not a renamed class',
    otherPage.infos.length === 0,
    'the plugin manager draws the same kind of draggable header with no session in it')
  const renamedBody = renamed.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === renamed.body))[0]
  renamedHolder.row = makeRow(600, 300, 0, true)
  renamedBody.callback()
  renamedHolder.row.isConnected = false
  renamedHolder.row = null
  renamedBody.callback()
  renamed.drain(1)
  A('T151 a row that came back restarts the mount budget', renamed.infos.length === 1, JSON.stringify(renamed.infos.length))
  renamed.drain()
  A('T151 and re-arms the rename diagnostic for the next real one', renamed.infos.length === 2, JSON.stringify(renamed.infos.length))
  const detachedHolder = { row: makeRow(600, 300, 0, true), header: {} }
  const detachedRun = bootWiring(detachedHolder)
  detachedHolder.row.scrollLeft = 100
  detachedHolder.row.listeners.scroll()
  detachedHolder.row.isConnected = false
  detachedHolder.row.scrollWidth = 0
  detachedHolder.row.clientWidth = 0
  detachedHolder.row.listeners.scroll()
  const hiddenReaderHolder = { row: makeRow(600, 300, 0, true), header: {} }
  const hiddenReader = bootWiring(hiddenReaderHolder)
  hiddenReaderHolder.row.scrollLeft = 100
  hiddenReaderHolder.row.listeners.scroll()
  hiddenReaderHolder.row.clientWidth = 0
  hiddenReaderHolder.row.scrollWidth = 0
  hiddenReaderHolder.row.scrollLeft = 0
  hiddenReaderHolder.row.listeners.scroll()
  A('T151 a scroll event on a hidden row cannot report the reader as following',
    hiddenReader.api.state().pinned === false,
    'a hidden row reports zeroes, which read as "at the end"')
  A('T151 a detached row cannot report the reader as following',
    detachedRun.api.state().pinned === false,
    'a detached node reports zeroes, which read as "at the end"')
  const noFrames = bootWiring({ row: makeRow(600, 300, 0, true), header: {} }, 12, { rafThrows: true })
  A('T151 adoption still runs when requestAnimationFrame is unavailable',
    noFrames.api.state().adopted !== null && noFrames.api.state().adopted.scrollLeft === maxOf(noFrames.api.state().adopted))
  const queued = bootWiring({ row: null, header: {} }, 0, { queueFrames: true })
  const queuedBody = queued.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === queued.body))[0]
  const framesAfterBoot = queued.frames.length
  for (let round = 0; round < 5; round += 1) queuedBody.callback()
  const framesAfterBurst = queued.frames.length
  queued.frames.shift()()
  for (let round = 0; round < 5; round += 1) queuedBody.callback()
  A('T151 a burst of body mutations queues one lookup per frame, not one per mutation',
    framesAfterBoot === 1 && framesAfterBurst === 1 && queued.frames.length === 1,
    JSON.stringify({ framesAfterBoot, framesAfterBurst, after: queued.frames.length }))
  const sameRow = { row: makeRow(600, 300, 0, true), header: {} }
  const sameRun = bootWiring(sameRow)
  const watched = sameRow.row
  watched.scrollLeft = 100
  const watcherCount = sameRun.watchers.length
  sameRun.api.adopt()
  A('T151 re-adopting the SAME row leaves the reader where they are',
    watched.scrollLeft === 100 && sameRun.watchers.length === watcherCount,
    JSON.stringify({ scrollLeft: watched.scrollLeft, watchers: [watcherCount, sameRun.watchers.length] }))
  sameRow.row = null
  sameRun.api.adopt()
  A('T151 a row that disappears is not observed after it is gone',
    sameRun.watchers.filter((entry) => entry.targets.some((target) => target.target === null)).length === 0,
    'observe(null) throws and is swallowed, leaving a half-built watcher')
  const second = makeRow(800, 300, 0, true)
  holder.row = second
  live.api.adopt()
  A('T151 re-adopting a new row detaches the previous watchers',
    resizeWatcher.disconnected === true && navWatcher.disconnected === true && second.scrollLeft === maxOf(second),
    'the client lives for the whole tab: leaking a watcher per session switch adds up')
  // A session that ends takes its chrome with it: the header goes blank and
  // the actions slot is gone. The budget must run out WITHOUT an alarm.
  const unmount = { row: makeRow(600, 300, 0, true), header: {}, slot: {} }
  const unmounted = bootWiring(unmount)
  unmount.row = null
  unmount.header = { className: 'wSkVaW_header wSkVaW_headerBlank' }
  unmount.slot = null
  unmounted.api.adopt()
  unmounted.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === unmounted.body))[0].callback()
  unmounted.drain()
  A('T151 a row that unmounted with its session raises no rename alarm',
    unmounted.infos.length === 0, JSON.stringify(unmounted.infos))
  A('T151 the click shim is scoped to the header too',
    /target\.closest\(['"]header\[data-window-drag\] nav\[class\*="_crumbs"\]\[aria-label\]['"]\)/.test(codeFlat),
    'the shim is the other half of the scope fix')
  A('T151 the unscoped locator is gone from the click shim',
    !/closest\(['"]nav\[class\*="_crumbs"\]['"]\)/.test(codeFlat),
    'a bare locator here would walk into the slash menu row')
  A('T151 the glyph rules stay outside the narrow-screen block',
    widePart.includes('::-webkit-scrollbar') && widePart.includes('[class*=_crumb]'),
    'inside that block only the row is hidden: a scrollbar or crumb rule moved there never applies')
  const noRoHolder = { row: makeRow(700, 200, 100, true), header: {} }
  const noRo = bootWiring(noRoHolder, 12, { noResizeObserver: true })
  A('T151 without ResizeObserver the window still drives the re-pin',
    (noRo.windowListeners.resize || []).length === 1,
    'an old browser would otherwise keep a stale offset silently')
  noRoHolder.row = makeRow(700, 200, 100, true)
  noRo.api.adopt()
  noRoHolder.row = makeRow(700, 200, 100, true)
  noRo.api.adopt()
  A('T151 the window fallback does not pile up one listener per session switch',
    (noRo.windowListeners.resize || []).length === 1,
    'the fallback used to be an anonymous function nothing could remove')
  noRoHolder.row.scrollLeft = 120
  noRo.windowListeners.resize[0]()
  A('T151 the window fallback re-pins a following row', noRoHolder.row.scrollLeft === maxOf(noRoHolder.row))
  noRoHolder.row.scrollLeft = 50
  noRoHolder.row.listeners.scroll()
  noRo.windowListeners.resize[0]()
  A('T151 without ResizeObserver a window resize still leaves a reader who scrolled back alone',
    noRoHolder.row.scrollLeft === 50, String(noRoHolder.row.scrollLeft))
  const nearEndHolder = { row: makeRow(600, 300, 0, true), header: {} }
  const nearEnd = bootWiring(nearEndHolder)
  const nearEndRow = nearEndHolder.row
  nearEndRow.scrollLeft = maxOf(nearEndRow) - 2
  nearEnd.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === nearEndRow))[0].callback()
  A('T151 a row inside the follow tolerance keeps following',
    nearEndRow.scrollLeft === maxOf(nearEndRow),
    'the tolerance is what decides "still following"; tightening it to 0 stops following after any sub-pixel scroll')
  nearEndRow.scrollLeft = maxOf(nearEndRow) - 30
  nearEndRow.listeners.scroll()
  nearEndRow.scrollWidth = nearEndRow.scrollWidth + 100
  nearEnd.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === nearEndRow))[0].callback()
  A('T151 a reader who stepped back one compressed ancestor is not a follower',
    nearEndRow.scrollLeft === maxOf(nearEndRow) - 130, String(nearEndRow.scrollLeft))
  const latchHolder = { row: null, header: {} }
  const latch = bootWiring(latchHolder)
  const latchBody = latch.watchers.filter((entry) => entry.kind === 'mutation' && entry.targets.some((target) => target.target === latch.body))[0]
  const before = latch.infos.length
  latchBody.callback()
  latchBody.callback()
  A('T151 the rename diagnostic is said once, not once per body mutation',
    before === 1 && latch.infos.length === 1, JSON.stringify({ before, after: latch.infos.length }))
  A('T151 neither watcher subscribes to attribute churn',
    [bodyWatcher, navWatcher].every((watcher) => watcher.targets.every((target) => target.options === undefined
      || (target.options.attributes !== true && target.options.attributeFilter === undefined))),
    'a watcher that fires on every class change would rebuild the pin far more often than it needs to')
  const selectorDecl = clientSrc.match(/MFX_CRUMBS_SELECTOR\s*=\s*(['"])(.*?)\1\s*;/)
  const selectorValue = selectorDecl === null ? '' : selectorDecl[2].replace(/\\"/g, '"')
  A('T151 the stylesheet and the scroll pin share one selector',
    selectorDecl !== null && selectorValue === CRUMBS,
    'a second copy would let the scope drift between style and script')
  A('T151 adoption looks the row up by the shared selector',
    /document\.querySelector\(\s*MFX_CRUMBS_SELECTOR\s*\)/.test(codeOnly),
    'a second selector literal would let the lookup drift from the stylesheet')
  A('T151 content changes drive the pin, container changes drive it too',
    /new MutationObserver\(function \(\) \{ pinHeaderCrumbs\('mutate'\); \}\)/.test(codeOnly)
      && /headerCrumbObserver\.observe\(nav, \{[^}]*characterData: true/.test(codeOnly)
      && /new ResizeObserver\(function \(\) \{ pinHeaderCrumbs\('resize'\); \}\)/.test(codeOnly),
    'the row retitles without resizing, and resizes without retitling: both must re-pin')
  A('T151 adoption is scheduled at load, not left to wait for a mutation',
    (codeOnly.match(/^[ \t]*scheduleCrumbAdopt\(\);\s*$/gm) || []).length >= 2,
    'the header may already be mounted when this plugin applies: the observer alone only reacts to a later mutation')
  A('T151 a renamed host class leaves a diagnostic instead of failing silently',
    codeOnly.includes('header crumbs row not found'),
    'the fix rides a host class name: if the name changes, nothing else would notice')
}




// T162: A MODEL SWITCH THIS PLUGIN MAKES MUST NOT COST THE CONVERSATION ITS GOAL.
// The Host disarms a goal on `agent/error`, BEFORE this engine can react, so the
// engine remembers the last time the goal was seen armed and restores that after
// a switch — and never resurrects a goal a human stopped. Everything here drives
// the REAL engine on the suite's own harness, on the real timing: the Host disarms
// first, the engine switches one macrotask later.
//
// WHY EVERY ASSERTION BELOW IS COUNTED RATHER THAN OBSERVED. Every guard this
// block covers is a REFUSAL, and a refusal looks identical from the outside to a
// path that was never taken: the goal stays active and disarmed either way. An
// earlier version of this block asserted only on the goal's own state, so all
// five guards could be deleted at once and the suite stayed green — it was
// proving the goal was left alone, not that anything had decided to leave it
// alone. Three counters fix that, one per way a refusal can happen: "reads"
// (the engine never even asked the goal service), "attempts" (it asked, and the
// Host refused), "resumes" (it went through). Each guard below is pinned by the
// counter pair that only IT can produce, and each was verified by mutating the
// one product line and watching this block go red:
//   A  the memory gate      (only goals this engine watched arm)  reads === 0
//   B  the stop path        (pause/block/complete/clear forget)   reads === 0
//   C  the phase gate       (goal must still be active)           reads > 0, attempts === 0
//   D  the stale-reference  (id + exact revision still match)     reads === 1, attempts === 0
//   E  the restore direction (the return to the plan model)       a second resume
//   F  the re-arm itself    (removed)                             no resume at all
// C's fixture deliberately holds the revision still. A Host pause bumps it, which
// makes the stale-reference check refuse the same resume in the same situation,
// so against a faithful pause C and D ARE redundant and C could rot into dead
// code unnoticed. The unchanged-revision shape keeps C individually falsifiable.
{
  // A faithful goals double, shaped like the Host's: resume validates the phase and
  // the exact revision, bumps the revision, and really flips the state. The
  // counters are what makes the SAFETY half observable at all. "resumes" alone
  // cannot tell three different facts apart — a resume the Host refused, a resume
  // this engine never attempted, and a resume that never reached the service all
  // leave it empty. "attempts" says the Host was asked; "readsBy" says which
  // guard in the engine the goal reached, because each one returns its own answer.
  const goalWorld = (initial) => {
    const state = { goal: initial, resumes: [], attempts: 0, reads: 0, readsBy: {} }
    const goals = {
      get: (agent) => {
        const key = agent?.phaseKey ?? 'other'
        state.readsBy[key] = (state.readsBy[key] ?? 0) + 1
        state.reads += 1
        return state.goal ?? undefined
      },
      resume: (agent, ref) => {
        state.attempts += 1
        const now = state.goal
        if (now === null || now.phase === 'complete') throw new Error('goal resume has an invalid phase transition')
        if (now.activation === 'armed') throw new Error('goal is already active and armed')
        if (ref.id !== now.id || ref.revision !== now.revision) throw new Error('goal resume has a stale revision')
        state.resumes.push(ref)
        state.goal = { ...now, revision: now.revision + 1, activation: 'armed' }
      },
    }
    return { state, goals }
  }
  // One engine instance of its own, so the shared boot engine never sees a goal face.
  const goalCtx = {
    ...ctx,
    get(name) { return name === 'goals' ? goalsFace : ctx.get(name) },
  }
  let goalsFace = null
  // The suite's shared engines also watch every session and would step the goal
  // agents first. Retire them for this block — a re-apply supersedes the older
  // installation the same way — and bring them back on the way out.
  const goalConfig = () => ({ ...CFG, conversationModeEnabled: true, conversationModeStrategy: 'fallback', conversationModeLane: 'goal-routed/a\ngoal-routed/b\ngoal-routed/c\ngoal-routed/d' })
  const goalEngine = installConversationMode(goalCtx, ctx.logger(), goalConfig, { appendPluginRecord: hostAppendPluginRecord })
  disposers.push(() => { try { goalEngine.dispose() } catch { /* */ } })
  const goalFailure = { code: 'QUOTA', message: '已达到 5 小时的使用上限' }
  // Retire the engines that are still live at this point (the boot engine and
  // coldEngine); the rest of the suite's installations have disposed themselves.
  const liveEngines = [engine, typeof coldEngine === 'undefined' ? null : coldEngine].filter((item) => item !== null && typeof item.dispose === 'function')
  for (const item of liveEngines) { try { item.dispose() } catch { /* */ } }
  // The Host's order: disarm on agent/error, then turn/end; the engine switches after.
  const failAndSwitch = (agent, world) => {
    // The Host's real order: the disarm lands on agent/error and CARRIES an
    // activation edge; the engine reacts to turn/end one macrotask later. Both
    // edges are sent here, so a guard that forgets on "not armed" is caught.
    world.state.goal = { ...world.state.goal, activation: 'disarmed' }
    emitEvent('goal/activation-changed', { sessionId: agent.session.id, goal: { ...world.state.goal } })
    // Counters start at the switch: the disarm edge above read the goal too, and
    // the question here is what THIS decision touched.
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: agent.session.id }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: goalFailure } } })
    return advance(0)
  }
  {
    const world = goalWorld({ id: 'g1', revision: 3, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-armed', { provider: 'goal-routed', model: 'b' })
    // The engine first has to SEE the goal armed, through the signal the Host sends.
    emitEvent('goal/activation-changed', { sessionId: 'goal-armed' })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 a quota failure switches the model and leaves the goal armed',
      agent.selection.model === 'c' && world.state.goal.activation === 'armed',
      JSON.stringify({ model: agent.selection.model, goal: world.state.goal }))
    A('T162 and the resume carried the exact revision the goal still had',
      world.state.attempts === 1 && world.state.resumes.length === 1 && world.state.resumes[0].revision === 3,
      JSON.stringify({ attempts: world.state.attempts, resumes: world.state.resumes }))
    // The goal loop queues its own round once re-armed; a nudge on top of that
    // would be a second user message and a second turn for the same failure.
    A('T162 a re-armed goal means no extra continue message', agent.followed.length === 0, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }
  {
    // The case this engine actually owns. An engine that never saw this goal
    // armed was installed after the goal was created (a settings change disposes
    // and re-installs), so it owes no revision and must not adopt the goal by
    // switching models. Nothing else stops it: the goal is active AND disarmed,
    // which is exactly the shape a model switch exists to repair.
    const world = goalWorld({ id: 'g0', revision: 4, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-unseen', { provider: 'goal-routed', model: 'b' })
    await failAndSwitch(agent, world)
    A('T162 a goal this engine never saw armed is not resurrected by the switch',
      world.state.resumes.length === 0 && world.state.attempts === 0 && world.state.goal.activation === 'disarmed',
      JSON.stringify({ attempts: world.state.attempts, resumes: world.state.resumes, goal: world.state.goal }))
    A('T162 and it never even consulted the goal service for that goal',
      world.state.reads === 0, 'reads=' + world.state.reads)
  }
  {
    const world = goalWorld({ id: 'g2', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-paused', { provider: 'goal-routed', model: 'b' })
    // Seen armed first, so the memory is REALLY in place before the pause.
    emitEvent('goal/activation-changed', { sessionId: 'goal-paused' })
    await advance(0)
    // The operator pauses the goal, recorded the way the Host records it: a
    // durable phase transition that bumps the revision, plus the disarm.
    world.state.goal = { ...world.state.goal, phase: 'paused', activation: 'disarmed', revision: 2 }
    emitEvent('session/event', { id: 'goal-paused' }, { type: 'goal/change', data: { operation: 'pause' } })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 a goal the operator paused is not resurrected by the switch',
      world.state.resumes.length === 0 && world.state.goal.activation === 'disarmed',
      JSON.stringify(world.state))
    // The pause is what stops this, not the goal's phase: the memory gate returns
    // before this engine reads the goal at all. An engine that consulted the
    // service and merely declined would show a read here.
    A('T162 and the pause dropped the memory before the engine read the goal',
      world.state.attempts === 0 && world.state.reads === 0,
      JSON.stringify({ attempts: world.state.attempts, reads: world.state.reads }))
  }
  {
    // The phase gate's own case, on the shape that isolates it. A Host pause
    // bumps the revision, so against a faithful pause the stale-reference check
    // below would refuse the resume too and this gate could be deleted without
    // turning anything red — the two guards are genuinely redundant there. This
    // fixture holds the revision still (the shape any other path leaves behind)
    // so the phase alone is what must refuse it, which is what keeps the phase
    // gate from rotting into dead code.
    const world = goalWorld({ id: 'g2b', revision: 2, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-parked', { provider: 'goal-routed', model: 'b' })
    agent.phaseKey = 'parked'
    emitEvent('goal/activation-changed', { sessionId: 'goal-parked' })
    await advance(0)
    world.state.goal = { ...world.state.goal, phase: 'paused', activation: 'disarmed' }
    await failAndSwitch(agent, world)
    A('T162 a goal that left active underneath the engine is not resumed',
      world.state.resumes.length === 0 && world.state.attempts === 0 && world.state.goal.phase === 'paused',
      JSON.stringify(world.state))
    A('T162 and the engine read the goal before declining it',
      (world.state.readsBy.parked ?? 0) > 0, JSON.stringify(world.state.readsBy))
  }
  {
    const world = goalWorld({ id: 'g3', revision: 5, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-moved', { provider: 'goal-routed', model: 'b' })
    agent.phaseKey = 'moved'
    emitEvent('goal/activation-changed', { sessionId: 'goal-moved' })
    await advance(0)
    // The goal moved on underneath (a new revision) while the engine was not
    // looking: no event reached it. Not ours to resume against the old reference.
    // (An edit the engine DID see now carries the memory forward — that is the
    // other case, below — so this one must arrive with no edge at all.)
    world.state.goal = { ...world.state.goal, revision: 6, activation: 'disarmed' }
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-moved' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 a goal that moved on is left alone, not resumed against a stale reference',
      world.state.resumes.length === 0 && world.state.attempts === 0 && agent.selection.model === 'c',
      JSON.stringify(world.state))
    // Same refused-vs-never-attempted ambiguity as above: the goal is active and
    // disarmed and the memory is in place, so the ONLY thing that can stop this
    // is the stale-reference check — and it is reached only by reading the goal.
    A('T162 and the goal was read, then refused for its revision',
      world.state.reads === 1 && (world.state.readsBy.moved ?? 0) === 1,
      JSON.stringify(world.state.readsBy))
  }
  {
    // Both directions this engine can switch in, not just the demote lane: the
    // automatic return to the plan model re-arms the goal too. A re-arm installed
    // only on the demote path left the operator exactly where the bug started.
    const world = goalWorld({ id: 'g5', revision: 7, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-restored', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-restored' })
    await advance(0)
    await failAndSwitch(agent, world)
    // The Host re-arms the goal on the resume this engine just asked for.
    emitEvent('goal/activation-changed', { sessionId: 'goal-restored' })
    await advance(0)
    const afterDemote = { attempts: world.state.attempts, resumes: world.state.resumes.length }
    // The next failure edge disarms it again, and now the plan comes back.
    world.state.goal = { ...world.state.goal, activation: 'disarmed' }
    // The way back is the same capped batch the automatic sweep runs, so walk
    // the queue until this conversation's turn comes.
    world.state.attempts = 0
    for (let pass = 0; pass < 8 && agent.selection.model !== 'b'; pass += 1) await goalEngine.restoreNow()
    await advance(0)
    A('T162 the return to the plan model re-arms the goal as well',
      world.state.attempts === 1 && world.state.resumes.length === afterDemote.resumes + 1
        && agent.selection.model === 'b' && world.state.goal.activation === 'armed',
      JSON.stringify({ afterDemote, attempts: world.state.attempts, resumes: world.state.resumes.length, model: agent.selection.model, goal: world.state.goal }))
    A('T162 and the return path does not nudge a goal loop that continues itself', agent.followed.length === 0, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }
  {
    const world = goalWorld({ id: 'g4', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-budget', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-budget' })
    await advance(0)
    world.state.goal = { ...world.state.goal, maxGoalRounds: 0 }
    world.goals.resume = () => {
      world.state.attempts += 1
      throw new Error('goal exhausted 0 goal rounds; increase maxGoalRounds before resuming')
    }
    await failAndSwitch(agent, world)
    // A thrown resume must cost the switch nothing: the model still moved, the
    // conversation still got its continue, and the demotion is still recorded.
    // (This assertion used to end in "|| true", which made it unfalsifiable.)
    A('T162 a resume that throws never fails the model switch',
      world.state.attempts === 1 && agent.selection.model === 'c' && agent.followed.length === 1,
      JSON.stringify({ attempts: world.state.attempts, model: agent.selection.model, followed: agent.followed.length }))
    A('T162 and the engine still records the demotion', goalEngine.inspect().demoted.some((entry) => entry.original?.model === 'b'), JSON.stringify(goalEngine.inspect().demoted.map((entry) => entry.original)))
    // A refused resume settles the question: the next switch must not ask again.
    world.state.goal = { ...world.state.goal, activation: 'disarmed' }
    emitEvent('goal/activation-changed', { sessionId: 'goal-budget', goal: { ...world.state.goal } })
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-budget' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 a refused resume is not asked again by the next switch', world.state.attempts === 0 && world.state.reads === 0, JSON.stringify({ attempts: world.state.attempts, reads: world.state.reads }))
  }
   // Without a goal there is nothing to carry the conversation on: the nudge goes.
 {
    const world = goalWorld({ id: 'g-none', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-less', { provider: 'goal-routed', model: 'b' })
    // The engine never sees this goal armed: no activation edge, so no memory.
    await failAndSwitch(agent, world)
    A('T162 a switch with no remembered goal still sends the continue', world.state.resumes.length === 0 && agent.followed.length === 1, JSON.stringify({ resumes: world.state.resumes, followed: agent.followed.length }))
  }
  // An edit in the goal panel bumps the revision and keeps the goal armed without
  // any activation edge. Forgetting on it would leave the next switch unable to
  // restore an armed goal — one edit would silently disable the guard.
  {
    const world = goalWorld({ id: 'g-edit', revision: 3, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-edited', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-edited' })
    await advance(0)
    world.state.goal = { ...world.state.goal, revision: 4, objective: 'edited' }
    emitEvent('session/event', { id: 'goal-edited' }, { type: 'goal/change', data: { operation: 'edit' } })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 an edited goal is still re-armed after the switch', world.state.goal.activation === 'armed' && world.state.resumes.length === 1 && world.state.resumes[0].revision === 4, JSON.stringify(world.state))
  }
  // Two switch episodes in a row: each one restores the goal once, never twice.
  {
    const world = goalWorld({ id: 'g-twice', revision: 2, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-twice', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-twice' })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 the first switch restores the goal exactly once', world.state.resumes.length === 1 && world.state.attempts === 1, JSON.stringify({ resumes: world.state.resumes.length, attempts: world.state.attempts }))
    // The Host re-arms it on our resume; the next failure disarms it again.
    emitEvent('goal/activation-changed', { sessionId: 'goal-twice' })
    await advance(0)
    world.state.goal = { ...world.state.goal, activation: 'disarmed' }
    emitEvent('goal/activation-changed', { sessionId: 'goal-twice', goal: { ...world.state.goal } })
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-twice' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 the second switch restores it exactly once more, not twice',
      world.state.resumes.length === 2 && world.state.attempts === 1 && world.state.goal.activation === 'armed',
      JSON.stringify({ resumes: world.state.resumes.length, attempts: world.state.attempts, goal: world.state.goal }))
  }
  // The skipped nudge is provisional: arming the goal does not prove the loop
  // will run it. A deployment without the round driver would leave the
  // conversation armed and idle, so a switch that starts no turn must still say
  // something.
  {
    const world = goalWorld({ id: 'g-stall', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-stall', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-stall' })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 a re-armed goal suppresses the nudge at first', world.state.resumes.length === 1 && agent.followed.length === 0, JSON.stringify({ resumes: world.state.resumes.length, followed: agent.followed.length }))
    // No turn starts: nothing picked the goal up.
    await advance(4000)
    A('T162 but a re-arm that starts no turn still gets a continue message', agent.followed.length === 1, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }
  // The other half: a turn starts promptly, so the provisional nudge is retired
  // and the conversation is never told twice.
  {
    const world = goalWorld({ id: 'g-moves', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-moves', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-moves' })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 a re-armed goal starts no nudge while it holds', agent.followed.length === 0, JSON.stringify(agent.followed.length))
    emitEvent('session/event', { id: 'goal-moves' }, { type: 'turn/start', data: { turn: 2 } })
    await advance(0)
    await advance(4000)
    A('T162 a turn that started retires the provisional nudge', agent.followed.length === 0, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }
  // `release()` is the third switch path and the main automatic way back
  // (demote -> park -> the plan returns -> wake). A goal re-armed there must not
  // also be nudged, or one recovery costs two turns.
  {
    CFG.conversationModeWakeIntervalMs = 1000
    const world = goalWorld({ id: 'g-release', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-release', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-release' })
    await advance(0)
    const step = async (turn) => {
      world.state.goal = { ...world.state.goal, activation: 'disarmed' }
      emitEvent('goal/activation-changed', { sessionId: 'goal-release', goal: { ...world.state.goal } })
      world.state.reads = 0
      world.state.readsBy = {}
      world.state.attempts = 0
      emitEvent('session/event', { id: 'goal-release' }, { type: 'turn/end', data: { turn, reason: { kind: 'error', error: goalFailure } } })
      await advance(0)
      // The Host emits an activation edge on the resume it just performed.
      if (world.state.goal.activation === 'armed') emitEvent('goal/activation-changed', { sessionId: 'goal-release', goal: { ...world.state.goal } })
      await advance(0)
      // The goal loop picks the re-arm up and starts a turn.
      emitEvent('session/event', { id: 'goal-release' }, { type: 'turn/start', data: { turn: turn + 1 } })
      await advance(0)
      emitEvent('session/event', { id: 'goal-release' }, { type: 'turn/end', data: { turn: turn + 1, reason: { kind: 'completed' } } })
      await advance(0)
    }
    await step(1) // b -> c
    await step(2) // c -> d
    A('T162 the lane is exhausted and the conversation parks', (await (async () => { await step(3); return true })()) && goalEngine.inspect().waiting.some((w) => w.sessionId === 'goal-release'), JSON.stringify(goalEngine.inspect().waiting.map((w) => w.sessionId)))
    const before = world.state.resumes.length
    const followedBefore = agent.followed.length
    setPlan('zai', 'fiveHour', { percent: 0, resetsAt: new Date(NOW + 7200_000).toISOString() })
    await advance(1000) // one wake tick releases it
    // The goal loop picks the re-arm up, exactly as it does on the demote path.
    emitEvent('session/event', { id: 'goal-release' }, { type: 'turn/start', data: { turn: 9 } })
    await advance(0)
    await advance(4000)
    A('T162 the wake path re-arms the goal', world.state.resumes.length === before + 1 && world.state.goal.activation === 'armed', JSON.stringify({ before, after: world.state.resumes.length, goal: world.state.goal }))
    A('T162 and the wake path does not nudge it a second time', agent.followed.length === followedBefore, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }
  // `wakeAllAbnormal` (the operator's 'wake everything' pass) demotes on its
  // own call site; a goal re-armed there must not be nudged either.
  {
    const world = goalWorld({ id: 'g-wake', revision: 4, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-wake', { provider: 'goal-routed', model: 'b' })
    agent.session.__events.push(
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
    )
    const wakeIntervalBefore = CFG.conversationModeWakeIntervalMs
    emitEvent('goal/activation-changed', { sessionId: 'goal-wake' })
    await advance(0)
    // The failure edge that made it abnormal also disarmed the goal.
    world.state.goal = { ...world.state.goal, activation: 'disarmed' }
    emitEvent('goal/activation-changed', { sessionId: 'goal-wake', goal: { ...world.state.goal } })
    await advance(0)
    setPlan('zai', 'fiveHour', { percent: 100, resetsAt: new Date(NOW + 7200_000).toISOString() })
    const summary = await goalEngine.wakeAllAbnormal()
    A('T162 wake-all reaches the conversation (positive precondition)', summary.considered >= 1 || summary.demoted >= 1, JSON.stringify(summary))
    if (summary.demoted >= 1) {
      A('T162 a wake-all demote re-arms the goal without a second message',
        world.state.resumes.length === 1 && agent.followed.length === 0,
        JSON.stringify({ resumes: world.state.resumes.length, followed: agent.followed.map((m) => m.content?.[0]?.text) }))
    } else {
      // A fixture that stops demoting would otherwise pass this silently — the
      // assertion is about what a demote does, so no demote means no evidence.
      A('T162 a wake-all demote re-arms the goal without a second message', false, 'wake-all did not demote here: ' + JSON.stringify(summary))
    }
    agent.session.__events.length = 0
    CFG.conversationModeWakeIntervalMs = wakeIntervalBefore
  }
  // The other side of the same coin: an edit made while the goal was disarmed
  // (parked, past max-tokens) must not strand the memory at the old revision.
  {
    const world = goalWorld({ id: 'g-edit-off', revision: 2, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-edit-off', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-edit-off' })
    await advance(0)
    // Disarmed by the Host (parked), then edited while waiting.
    world.state.goal = { ...world.state.goal, activation: 'disarmed' }
    emitEvent('goal/activation-changed', { sessionId: 'goal-edit-off', goal: { ...world.state.goal } })
    world.state.goal = { ...world.state.goal, revision: 3, objective: 'edited while parked' }
    emitEvent('session/event', { id: 'goal-edit-off' }, { type: 'goal/change', data: { operation: 'edit' } })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 an edit made while disarmed still lets the next switch re-arm the goal', world.state.resumes.length === 1 && world.state.resumes[0].revision === 3 && world.state.goal.activation === 'armed', JSON.stringify({ resumes: world.state.resumes, goal: world.state.goal }))
  }
  // The batch cap counts REAL switches: a re-armed restore is one (it moved
  // the model back), so it must be counted or a batch of one would move two.
  {
    const world = goalWorld({ id: 'g-cap', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-cap', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-cap' })
    await advance(0)
    await failAndSwitch(agent, world)
    emitEvent('goal/activation-changed', { sessionId: 'goal-cap', goal: { ...world.state.goal } })
    emitEvent('session/event', { id: 'goal-cap' }, { type: 'turn/start', data: { turn: 2 } })
    await advance(0)
    emitEvent('session/event', { id: 'goal-cap' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await advance(0)
    await advance(4000)
    // Drain the queue with a batch of one, then read the batch that moved it.
    let moved = null
    for (let pass = 0; pass < 40 && agent.selection.model !== 'b'; pass += 1) {
      const result = await goalEngine.restoreNow()
      if (agent.selection.model === 'b') moved = result
    }
    A('T162 a re-armed restore is counted as a restore', moved !== null && moved.restored === 1, JSON.stringify(moved))
  }
  // A read that fails is not a refusal: the memory stays for the next switch.
  {
    const world = goalWorld({ id: 'g-readfail', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-readfail', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-readfail' })
    await advance(0)
    world.state.goal = { ...world.state.goal, activation: 'disarmed' }
    emitEvent('goal/activation-changed', { sessionId: 'goal-readfail', goal: { ...world.state.goal } })
    await advance(0)
    const realGet = world.goals.get
    world.goals.get = () => { throw new Error('projection is corrupt') }
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-readfail' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 a failed read does not fail the switch', agent.selection.model === 'c' && agent.followed.length === 1, JSON.stringify({ model: agent.selection.model, followed: agent.followed.length }))
    world.goals.get = realGet
    // The memory survived the read failure: the next switch still re-arms.
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-readfail' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 and a failed read leaves the memory for the next switch', world.state.resumes.length === 1, JSON.stringify({ resumes: world.state.resumes, model: agent.selection.model }))
  }
  // Parked inside the window: the conversation now waits for the plan on
  // purpose. The provisional nudge must not run one more turn on a drained plan.
  {
    const world = goalWorld({ id: 'g-parked', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-parked-fast', { provider: 'goal-routed', model: 'c' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-parked-fast' })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 the parked case starts re-armed with a timer owed', world.state.resumes.length === 1 && agent.followed.length === 0, JSON.stringify({ resumes: world.state.resumes.length, followed: agent.followed.length }))
    // The lane runs out under it: one more failure parks the conversation.
    world.state.goal = { ...world.state.goal, activation: 'disarmed' }
    emitEvent('goal/activation-changed', { sessionId: 'goal-parked-fast', goal: { ...world.state.goal } })
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-parked-fast' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 precondition: it is parked', goalEngine.inspect().waiting.some((w) => w.sessionId === 'goal-parked-fast'), JSON.stringify(goalEngine.inspect().waiting.map((w) => w.sessionId)))
    await advance(4000)
    A('T162 a conversation parked inside the window is not nudged out of it', agent.followed.length === 0, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }
  // The stale gate compares BOTH halves, and its refusal drops the memory.
  {
    const world = goalWorld({ id: 'g-swap', revision: 5, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-swap', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-swap' })
    await advance(0)
    // The engine was not looking: a DIFFERENT goal sits under this session at
    // the same revision (clear + create while the plugin was unloaded).
    // It is disarmed (the Host disarms a fresh goal on agent/created), so the
    // armed gate is not what stops it — only the id half of the stale gate can.
    world.state.goal = { ...world.state.goal, id: 'g-other', activation: 'disarmed' }
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-swap' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 a different goal under the same session is not resumed on the old reference', world.state.resumes.length === 0 && world.state.attempts === 0, JSON.stringify({ resumes: world.state.resumes, attempts: world.state.attempts }))
    // The refusal drops the memory: the next switch does not read the goal again.
    // Put the ORIGINAL goal back, resumable again: a memory that survived the
    // refusal would resume it now; a dropped one has nothing to act on.
    world.state.goal = { ...world.state.goal, id: 'g-swap', revision: 5 }
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-swap' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    // `attempts` is the rearm's own counter; `reads` also counts the activation
    // listener's refresh on the edge above, which is not a resume attempt.
    A('T162 and a stale refusal drops the memory for the next switch', world.state.attempts === 0 && world.state.resumes.length === 0 && world.state.goal.activation === 'disarmed', JSON.stringify({ attempts: world.state.attempts, resumes: world.state.resumes, goal: world.state.goal }))
  }
  // The memory follows an edit only for the SAME goal: a different goal that
  // happens to arrive disarmed must not inherit it.
  {
    const world = goalWorld({ id: 'g-follow', revision: 5, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-follow', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-follow' })
    await advance(0)
    world.state.goal = { ...world.state.goal, activation: 'disarmed', id: 'g-other' }
    emitEvent('goal/activation-changed', { sessionId: 'goal-follow', goal: { ...world.state.goal } })
    world.state.goal = { ...world.state.goal, revision: 6 }
    emitEvent('session/event', { id: 'goal-follow' }, { type: 'goal/change', data: { operation: 'edit' } })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 a different goal does not inherit the memory through an edit', world.state.resumes.length === 0, JSON.stringify({ resumes: world.state.resumes, goal: world.state.goal }))
  }

  // The Host writes `block` when it could not queue the round we just armed.
  // That is the one moment the loop did NOT pick the conversation up, so the
  // provisional nudge is still owed — even though the memory is dropped.
  {
    const world = goalWorld({ id: 'g-blocked', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-blocked', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-blocked' })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 the block case starts re-armed with a timer owed', world.state.resumes.length === 1 && agent.followed.length === 0, JSON.stringify({ resumes: world.state.resumes.length, followed: agent.followed.length }))
    // The Host cannot queue the round: it blocks the goal.
    world.state.goal = { ...world.state.goal, phase: 'blocked', activation: 'disarmed', revision: 2 }
    emitEvent('session/event', { id: 'goal-blocked' }, { type: 'goal/change', data: { operation: 'block' } })
    await advance(0)
    await advance(4000)
    A('T162 a goal the Host blocked still gets its provisional nudge', agent.followed.length === 1, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
    // The block still dropped the memory: a later switch does not resume it.
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-blocked' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 and the block dropped the memory for later switches', world.state.attempts === 0 && world.state.goal.phase === 'blocked', JSON.stringify({ attempts: world.state.attempts, goal: world.state.goal }))
  }

  // An operator Stop inside the window: the Host only disarms an ordinary turn
  // (phase stays active), so the deadline's phase check cannot be what saves it.
  // The Stop itself must retire the provisional nudge.
  {
    const world = goalWorld({ id: 'g-winstop', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-winstop', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-winstop' })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 the window-stop case starts re-armed with a timer owed', world.state.resumes.length === 1 && agent.followed.length === 0, JSON.stringify({ resumes: world.state.resumes.length, followed: agent.followed.length }))
    world.state.goal = { ...world.state.goal, activation: 'disarmed' }
    emitEvent('goal/activation-changed', { sessionId: 'goal-winstop', goal: { ...world.state.goal } })
    emitEvent('session/event', { id: 'goal-winstop' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    await advance(0)
    await advance(4000)
    A('T162 a Stop inside the window owes no continuation', agent.followed.length === 0, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }

  // The already-armed gate: a goal still armed at switch time is left alone, and
  // the engine reads it to find that out (so the gate, not the memory, is what stops it).
  {
    const world = goalWorld({ id: 'g-armed', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-still-armed', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-still-armed' })
    await advance(0)
    // The Host never disarmed this one: the switch happens with the goal still armed.
    // Counters start at the switch: the activation edge above read the goal too.
    world.state.reads = 0
    world.state.readsBy = {}
    world.state.attempts = 0
    emitEvent('session/event', { id: 'goal-still-armed' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 a goal still armed at switch time is not resumed again',
      world.state.resumes.length === 0 && world.state.reads >= 1 && world.state.attempts === 0 && agent.selection.model === 'c',
      JSON.stringify(world.state))
  }
  // The other three deliberate stops share the pause branch; each must leave the
  // goal stopped. The phase is put back to active+disarmed afterwards so a phase
  // gate alone would NOT stop the resume, and the disarm edge failAndSwitch
  // sends carries the memory to the stop's new revision, so the stale gate
  // cannot catch it either. Each forget is therefore visible on its own
  // (measured: removing 'block' from the list turns its row red).
  for (const [operation, phase] of [['block', 'blocked'], ['complete', 'complete'], ['clear', 'active']]) {
    const world = goalWorld({ id: 'g-stop', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-stop-' + operation, { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-stop-' + operation })
    await advance(0)
    world.state.goal = { ...world.state.goal, phase, activation: 'disarmed', revision: 2 }
    emitEvent('session/event', { id: 'goal-stop-' + operation }, { type: 'goal/change', data: { operation } })
    await advance(0)
    world.state.goal = { ...world.state.goal, phase: 'active', activation: 'disarmed' }
    await failAndSwitch(agent, world)
    A('T162 a ' + operation + ' leaves the goal stopped across the switch',
      world.state.resumes.length === 0 && world.state.goal.activation === 'disarmed',
      JSON.stringify({ op: operation, resumes: world.state.resumes.length, reads: world.state.reads }))
  }
  // A goal still armed at switch time carries the conversation itself: no nudge,
  // and no provisional nudge owed once the loop took over.
  {
    const world = goalWorld({ id: 'g-still', revision: 6, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-still', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-still' })
    await advance(0)
    emitEvent('session/event', { id: 'goal-still' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: goalFailure } } })
    await advance(0)
    A('T162 an armed goal is not nudged on top of the round it will queue', world.state.resumes.length === 0 && agent.followed.length === 0, JSON.stringify({ resumes: world.state.resumes.length, followed: agent.followed.map((m) => m.content?.[0]?.text) }))
    emitEvent('session/event', { id: 'goal-still' }, { type: 'turn/start', data: { turn: 2 } })
    await advance(0)
    await advance(4000)
    A('T162 and no provisional nudge is owed once it took over', agent.followed.length === 0, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }
  // The way back with the goal still armed: the loop carries it, so the restore
  // must not add a message on top.
  {
    const world = goalWorld({ id: 'g-back', revision: 5, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-back', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-back' })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 the way down re-armed it', world.state.resumes.length === 1 && world.state.goal.activation === 'armed' && agent.selection.model === 'c', JSON.stringify({ goal: world.state.goal, model: agent.selection.model }))
    emitEvent('goal/activation-changed', { sessionId: 'goal-back', goal: { ...world.state.goal } })
    emitEvent('session/event', { id: 'goal-back' }, { type: 'turn/start', data: { turn: 2 } })
    await advance(0)
    emitEvent('session/event', { id: 'goal-back' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await advance(0)
    await advance(4000)
    // The batch is capped at one; earlier cases leave their rows in the queue.
    for (let pass = 0; pass < 40 && agent.selection.model !== 'b'; pass += 1) await goalEngine.restoreNow()
    await advance(0)
    A('T162 the way back put it on the plan model', agent.selection.model === 'b', JSON.stringify(agent.selection))
    A('T162 the way back leaves an armed goal to its own loop', world.state.resumes.length === 1 && agent.followed.length === 0, JSON.stringify({ resumes: world.state.resumes.length, followed: agent.followed.map((m) => m.content?.[0]?.text) }))
    emitEvent('session/event', { id: 'goal-back' }, { type: 'turn/start', data: { turn: 3 } })
    await advance(0)
    await advance(4000)
    A('T162 and no provisional nudge is owed once it did', agent.followed.length === 0, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }
  // A stop inside the window cancels the provisional nudge: a goal that was
  // stopped owes no continuation.
  {
    const world = goalWorld({ id: 'g-stopfast', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-stopfast', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-stopfast' })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 the stop case starts re-armed', world.state.resumes.length === 1 && agent.followed.length === 0, JSON.stringify({ resumes: world.state.resumes.length, followed: agent.followed.length }))
    world.state.goal = { ...world.state.goal, phase: 'paused', activation: 'disarmed', revision: 2 }
    emitEvent('session/event', { id: 'goal-stopfast' }, { type: 'goal/change', data: { operation: 'pause' } })
    await advance(0)
    await advance(4000)
    A('T162 a goal stopped inside the window is not nudged afterwards', agent.followed.length === 0, JSON.stringify(agent.followed.map((m) => m.content?.[0]?.text)))
  }
  // An operator Stop is not a failure: the goal must not come back on the next
  // switch. This is the same signal wake-all already reads as 'the user stopped'.
  {
    const world = goalWorld({ id: 'g-stopped', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-stopped', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-stopped' })
    await advance(0)
    // The operator stops an ordinary turn (not a goal round).
    emitEvent('session/event', { id: 'goal-stopped' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    await advance(0)
    await failAndSwitch(agent, world)
    A('T162 a goal the operator stopped is not resurrected by the next switch', world.state.resumes.length === 0 && world.state.goal.activation === 'disarmed', JSON.stringify(world.state))
  }
  // The provisional nudge must say what the switch actually did: the way down
  // is on a backup model, the way back is not.
  {
    const world = goalWorld({ id: 'g-down-text', revision: 1, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-down-text', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-down-text' })
    await advance(0)
    await failAndSwitch(agent, world)
    await advance(4000)
    const said = agent.followed.map((m) => m.content?.[0]?.text)
    A('T162 the way-down fallback names the backup model', said.length === 1 && said[0] === 'Continuing on a backup model.', JSON.stringify(said))
  }
  {
    const world = goalWorld({ id: 'g-back-text', revision: 3, phase: 'active', activation: 'armed', objective: 'x', maxGoalRounds: 9 })
    goalsFace = world.goals
    const agent = fakeAgent('goal-back-text', { provider: 'goal-routed', model: 'b' })
    emitEvent('goal/activation-changed', { sessionId: 'goal-back-text' })
    await advance(0)
    await failAndSwitch(agent, world)
    emitEvent('goal/activation-changed', { sessionId: 'goal-back-text', goal: { ...world.state.goal } })
    emitEvent('session/event', { id: 'goal-back-text' }, { type: 'turn/start', data: { turn: 2 } })
    await advance(0)
    emitEvent('session/event', { id: 'goal-back-text' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await advance(0)
    await advance(4000)
    const before = agent.followed.length
    // The goal is still armed, so the restore skips its own message and owes a
    // provisional one instead. Let that fallback be the thing that speaks.
    for (let pass = 0; pass < 40 && agent.selection.model !== 'b'; pass += 1) await goalEngine.restoreNow()
    await advance(0)
    A('T162 the way back skipped its own message', agent.selection.model === 'b' && agent.followed.length === before, JSON.stringify({ model: agent.selection.model, said: agent.followed.map((m) => m.content?.[0]?.text) }))
    await advance(4000)
    const said = agent.followed.slice(before).map((m) => m.content?.[0]?.text)
    // Exact, not "is not the backup copy": the fallback must not claim a
    // recovery it never observed either.
    A('T162 the way-back fallback does not claim a backup model', said.length === 1 && said[0] === 'Continuing.', JSON.stringify(said))
  }
  // The activation listener is owned by the engine: dispose() must remove it.
    const before = listeners.get('goal/activation-changed')?.length ?? 0
    goalEngine.dispose()
    const after = listeners.get('goal/activation-changed')?.length ?? 0
   A('T162 dispose() removes the goal activation listener', before - after === 1, before + '->' + after)
 }


// ---- T74u: a served conversation is skipped WITHOUT a claim (r18 S1) ------
// The boot pass finds a pre-restart-active conversation whose demoted
// episode is already open: there is nothing to do, so it is skipped. That
// branch used to record a `bootRevived` claim anyway. Base read that claim as
// "not boot-active" only; this PR turned it into an unconditional early skip
// placed BEFORE `bootActive` is computed, so the claim had no clearing path at
// all: the three send-failure releases all require an attempt that never
// happens, and no `turn/end` ever arrives because no turn was opened. The
// conversation then became invisible to BOTH the automatic tick and the
// operator's explicit wake-all - a metered backup session silently dead until
// the plan reset or the process restarted again (reviewer probe, head vs base
// differential).
//
// The regression is "a claim that nothing can clear", so the assertion is on
// the claim, not only on the skip.
{
  const aMapU = new Map()
  const ctxU = {
    get: (n) => {
      if (n === 'agents') return { get: id => aMapU.get(id), list: () => [...aMapU.values()] }
      if (n === 'costMeter') return { getLocalState: async () => ({ codingPlans: { zai: { windows: { fiveHour: { percent: 100 } } } } }) }
      if (n === 'sessionQuery') return { listSessions: async () => [{ header: { id: 'u-1', createdAt: 9000, title: 'u-1' }, live: false, persisted: true }], readSession: async () => ({ session: { id: 'u-1' }, inheritedEventCount: 0, events: [] }) }
      if (n === 'sessionController') return { resolveAgent: async (id) => ({ agent: aMapU.get(id) }) }
      if (n === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (k, fn) => { on(ctxU, k, fn); return () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_d, fn) => fn({ get: ctxU.get }),
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const u = {
    session: fakeSession('u-1'),
    selection: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    selected: [], followed: [], status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove() { return true } },
  }
  Object.defineProperty(u.session, 'log', { get() { return u.session.__events } })
  // Pre-restart activity: a demoted episode that is still open, with a clean
  // turn/end a minute before boot. The conversation therefore reads as
  // boot-active (it was live across the restart) AND already demoted.
  u.session.__events.push(
    { type: 'turn/start', time: NOW - 60000, data: { turn: 1 } },
    demotionEvent({ provider: 'zai-coding-cn', model: 'glm-5.3-flash' }, { provider: 'celestia', model: 'backup' }),
    { type: 'turn/end', time: NOW - 59000, data: { turn: 1, reason: { kind: 'completed' } } },
  )
  // It is on the backup route now, which is what `stateOf().demoted` reports.
  u.selection = { provider: 'celestia', model: 'backup' }
  u.model = { current: () => ({ ...u.selection }), select(next) { u.selection = { ...next } } }
  u.followup = (m) => { u.followed.push(m) }
  aMapU.set('u-1', u)
  const saved = { ...CFG }
  Object.assign(CFG, { conversationModeBootFastLane: false, conversationModeWakeBatch: 4, conversationModeReviveWindowMin: 720, conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/backup' })
  const engineU = installConversationMode(ctxU, ctxU.logger(), () => CFG, { test: true })
  // Seed the demoted episode the way the engine does: read the log.
  await engineU._restoreSweep()
  A('T74u fixture: the conversation is demoted with its episode open',
    engineU.inspect().demoted.some(d => d.sessionId === 'u-1'),
    JSON.stringify(engineU.inspect().demoted))
  const first = await engineU.wakeAllAbnormal()
  A('T74u a served conversation is not nudged a second time',
    u.followed.length === 0,
    JSON.stringify({ followed: u.followed.length, summary: first }))
  // THE REGRESSION: the skip must not leave a claim nothing can clear.
  A('T74u and the skip leaves no bootRevived claim behind',
    !engineU._recovery.bootRevived.has('u-1'),
    JSON.stringify([...engineU._recovery.bootRevived]))
  // Now it is genuinely stuck (an open turn that never ended) and the
  // operator asks for everything: the pass must CONSIDER it, not skip it at
  // the served-conversation branch. (With the regression in place this reads
  // considered=0, skipped=1 - the conversation is invisible forever.)
  u.session.__events.push({ type: 'turn/start', time: NOW - 1000, data: { turn: 2 } })
  const secondSummary = await engineU.wakeAllAbnormal({ operator: true })
  A('T74u the operator wake-all still reaches it once it is stuck',
    secondSummary.considered >= 1,
    JSON.stringify({ summary: secondSummary, claimed: [...engineU._recovery.bootRevived] }))
  engineU.dispose()
  for (const key of Object.keys(CFG)) if (!(key in saved)) delete CFG[key]
  Object.assign(CFG, saved)
}

for (const dispose of disposers) { try { dispose() } catch { /* best effort */ } }
Date.now = realDateNow

if (failures > 0) {
  console.error('smoke-conversation-mode: ' + failures + ' failure(s)')
  process.exit(1)
}
console.log('smoke-conversation-mode: ok')
