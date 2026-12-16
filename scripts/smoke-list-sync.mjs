#!/usr/bin/env node
/**
 * Deterministic behavioral smoke for the list-sync watchdog (client section 7a).
 *
 * The host is modeled faithfully against the installed dsh client sources:
 * `refreshList` POSTs `/api/session/list` through `window.fetch`, reads the
 * body with `response.json()`, and on ANY transport failure — a proxy 504,
 * an aborted fetch, a stalled body — the gateway's `carrierFailure` folds it
 * into an `{ ok: false, error: gateway/internal }` RESULT (the manager takes
 * its result branch: `listState = 'error'`, slot cleared in `finally`, phase
 * stays "pending"; only assembly faults take the rethrow branch). The manager
 * single-flights, so a retry while a pull is unsettled returns the same
 * promise and creates no new fetch.
 *
 * Time is a manual clock: `Date.now()` is faked, every timer is recorded and
 * pumped by `advance(ms)`, so minutes of backoff, the 120s request cap and the
 * 8-minute reload window run in well under a second, with no flaky timings.
 *
 * Dependency-free (node builtins only), like the rest of `npm run check`.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(root, 'client', 'client.js'), 'utf8')

let failures = 0
function A(name, cond, extra) {
  if (!cond) { failures++; console.error('FAIL: ' + name + (extra ? ' (' + extra + ')' : '')) }
  else console.log('ok: ' + name)
}

// ---- manual clock -----------------------------------------------------------

let NOW = 0
const realDateNow = Date.now
Date.now = () => NOW
const timers = new Map()
let timerSeq = 0
globalThis.setInterval = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms, at: NOW + ms, interval: true }); return id }
globalThis.setTimeout = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms, at: NOW + ms, interval: false }); return id }
globalThis.clearTimeout = (id) => { timers.delete(id) }
function advance(ms) {
  const end = NOW + ms
  for (;;) {
    let at = Infinity
    let id = null
    for (const [key, t] of timers) {
      if (t.at <= end && t.at < at) { at = t.at; id = key }
    }
    if (id === null) break
    NOW = Math.max(NOW, timers.get(id).at)
    const t = timers.get(id)
    if (t.interval) t.at = NOW + t.ms
    else timers.delete(id)
    try { t.fn() } catch { /* features swallow their own */ }
  }
  NOW = end
}

// ---- browser stubs ----------------------------------------------------------

const listeners = new Map()
function addEL(target, type, fn) {
  if (!listeners.has(target)) listeners.set(target, new Map())
  const m = listeners.get(target)
  if (!m.has(type)) m.set(type, [])
  m.get(type).push(fn)
}
function fire(target, type, ev) {
  const m = listeners.get(target)
  if (m && m.has(type)) for (const fn of m.get(type).slice()) fn(ev || {})
}
class FakeAbortController {
  constructor() {
    this.signal = {
      aborted: false, reason: undefined, ls: [],
      addEventListener(t, fn) { this.ls.push(fn) },
      removeEventListener(t, fn) { const i = this.ls.indexOf(fn); if (i >= 0) this.ls.splice(i, 1) },
    }
  }
  abort(reason) {
    if (this.signal.aborted) return
    this.signal.aborted = true
    this.signal.reason = reason
    for (const fn of this.signal.ls.slice()) fn()
  }
}
const created = []
function makeEl() {
  const t = { style: {}, dataset: {}, children: [], textContent: '', value: '', attrs: {} }
  return new Proxy(t, {
    get(o, p) {
      if (p === 'firstChild') return o.children[0] || null
      if (p === 'removeChild') return (c) => { const i = o.children.indexOf(c); if (i >= 0) o.children.splice(i, 1); return c }
      if (p === 'setAttribute') return (k, v) => { o.attrs[k] = String(v) }
      if (p === 'getAttribute') return (k) => (k in o.attrs ? o.attrs[k] : null)
      if (p === 'removeAttribute') return (k) => { delete o.attrs[k] }
      if (p in o) return o[p]
      return (...a) => { if (p === 'appendChild') { o.children.push(a[0]) } return undefined }
    },
    set(o, p, v) { o[p] = v; return true },
  })
}
const windowStub = {
  localStorage: { getItem: () => null },
  addEventListener: (t, f) => addEL(windowStub, t, f),
  removeEventListener: () => {},
  __ModuleLoader__: {
    load(mod) {
      windowStub.__mfxModule = mod.factory((n) => {
        if (n === 'react') return { createElement: () => null }
        throw new Error('unexpected require ' + n)
      })
    },
  },
}
windowStub.fetch = null
globalThis.window = windowStub
globalThis.document = new Proxy({
  addEventListener: (t, f) => addEL(document, t, f),
  removeEventListener: () => {},
  hidden: false, activeElement: null,
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
  documentElement: makeEl(), body: makeEl(), head: { appendChild() {} },
  createElement: () => { const el = makeEl(); created.push(el); return el }, createTextNode: (v) => ({ nodeValue: v }),
}, { get(t, p) { if (p in t) return t[p]; return undefined } })
globalThis.location = { reload: () => { windowStub.__reloads = (windowStub.__reloads || 0) + 1 } }
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
globalThis.sessionStorage = {
  store: {},
  getItem(k) { return this.store[k] ?? null },
  setItem(k, v) { this.store[k] = String(v) },
}
globalThis.AbortController = FakeAbortController

const logs = []
console.info = (...a) => logs.push(['info', a.join(' ')])
console.warn = (...a) => logs.push(['warn', a.join(' ')])

// ---- host faces (faithful model) --------------------------------------------

let listPhase = 'pending'
let listIds = []
let mgrState = 'idle'
let mgrError = null
let refreshCalls = 0
let inflightRefresh = null
let listFetchShouldSucceed = false
let bodyStallMode = false
let settleAfterMs = null
const rawSettled = []
const listSubs = []
const connSubs = []
let connStateSnap = 'disconnected'

const rawFetch = (input, init) => {
  const url = typeof input === 'string' ? input : input.url
  if (url.indexOf('api/session/list') === -1) return Promise.resolve({ ok: true, json: async () => ({}) })
  if (listFetchShouldSucceed && bodyStallMode) {
    rawSettled.push('headers-ok')
    return Promise.resolve({
      ok: true,
      json: () => new Promise((res2, rej2) => {
        init.signal.addEventListener('abort', () => rej2(new Error('aborted: body stall')))
      }),
    })
  }
  if (listFetchShouldSucceed) { rawSettled.push('ok'); return Promise.resolve({ ok: true, json: async () => ({}) }) }
  return new Promise((res, rej) => {
    init.signal.addEventListener('abort', () => {
      rawSettled.push('aborted')
      rej(new Error('aborted: ' + ((init.signal.reason && init.signal.reason.message) || '')))
    })
    if (settleAfterMs !== null) {
      setTimeout(() => {
        if (!init.signal.aborted) { rawSettled.push('504'); res({ ok: false, status: 504, json: async () => ({}) }) }
      }, settleAfterMs)
    }
  })
}
windowStub.fetch = rawFetch

function notify() { for (const fn of listSubs) try { fn() } catch { /* stub */ } }

// The folded transport failure: the gateway's carrierFailure turns ANY
// transport-level rejection (proxy cut, abort, stalled body) into an
// { ok: false, error: gateway/internal } result; the manager's result
// branch records listState='error' and its finally clears the slot.
function foldFailure() {
  inflightRefresh = null
  mgrState = 'error'
  mgrError = { code: 'gateway/internal' }
}

const sessionsFace = {
  list: {
    getSnapshot: () => ({ ids: listIds, byId: {}, phase: listPhase, projectionsBySession: {} }),
    subscribe: (fn) => { listSubs.push(fn); return () => {} },
  },
  manager: { getListSnapshot: () => ({ items: [], state: mgrState, phase: listPhase, error: mgrError }) },
  refresh: () => {
    // faithful manager single-flight: a call while one is running returns the
    // SAME pending promise — no new fetch, no new attempt
    if (inflightRefresh) return inflightRefresh
    refreshCalls++
    mgrState = 'loading'
    inflightRefresh = windowStub.fetch('api/session/list', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }).then(
      (fres) => {
        // the host now reads the body (rpc: await response.json()) — this is
        // where a stalled 4 MB response hangs with no deadline of its own
        return fres.json().then(
          () => {
            if (fres && fres.ok && listFetchShouldSucceed) {
              inflightRefresh = null
              listPhase = 'ready'; listIds = ['a', 'b']; mgrState = 'idle'; mgrError = null; notify()
              return undefined
            }
            foldFailure()
            return undefined
          },
          () => { foldFailure(); return undefined },
        )
      },
      () => { foldFailure(); return undefined },
    )
    return inflightRefresh
  },
}
const connectionFace = {
  state: {
    getSnapshot: () => connStateSnap,
    subscribe: (fn) => { connSubs.push(fn); return () => {} },
  },
}
const ctx = {
  sessions: sessionsFace,
  // `register` records what the plugin puts into the Host's slots. The
  // narrow-header collector is retired: the Host header carries its own
  // title row, lineage capsule and session panel, and re-registering the
  // pill would put a second (empty) entry into that row.
  slots: {
    // `register` is recorded TOGETHER with the slot it was offered to: the
    // retirement is about a slot (nothing of this plugin in the session
    // header), not about one id — a pill re-registered under a new id must
    // be caught just the same.
    //
    // Two things the real outlet does that a naive fake does not:
    //   * the Host's authoritative slot name is `register`'s own `name`
    //     (dsh-client-ui-slots reads `records.get(options.name)`), so an
    //     entry can name a header slot without any `inject` wrapper;
    //   * the entry factory may be a generator (the Host and its own plugins
    //     write `function* () { yield ctx.slots.register(...) }`), in which
    //     case calling it without iterating runs nothing at all.
    inject: (name, factory) => {
      // the outlet is synchronous: a `register` inside the factory happens
      // before the call returns, so the slot name is known at that moment
      currentSlot = name
      try {
        const result = factory()
        if (result !== null && typeof result === 'object' && typeof result[Symbol.iterator] === 'function') {
          for (const _ of result) { /* a generator factory: drain it so its registers run */ }
        }
      } catch (e) { /* a face this smoke does not fake */ } finally { currentSlot = null }
    },
    register: (options) => {
      registeredSlots.push({ slot: currentSlot, name: options.name, id: options.id })
      return {}
    },
    // the host also runs factory slots inside the header (`contextMenu.button`);
    // an entry put back through that door must be seen, not crash the fake
    registerFactory: (options) => {
      registeredSlots.push({ slot: currentSlot, name: options.name, id: options.id || '(factory)' })
      return {}
    },
  },
  remote: { settings: { describe: async () => [] } },
  get: (name) => (name === 'connection' ? connectionFace : undefined),
}
const registeredSlots = []
let currentSlot = null

// ---- boot -------------------------------------------------------------------

eval(src)
const mod = windowStub.__mfxModule
if (mod.name !== 'dsh-mobile-upgrade') throw new Error('bad module name: ' + mod.name)
await mod.apply(ctx, {})
// The host declares a whole family of slots inside the same `header`: the
// single `conversation.session.header` itself, `.lineage`, `.actions`,
// `.utilities`, `.corner`, `.views.actions`, plus `conversation.header.leading`
// (dsh-client-ui-conversation apply.ts). Enumerating three of them would make
// the assertion's own name a lie, so match the family instead.
const isHeaderSlot = (name) => typeof name === 'string'
  && (name === 'conversation.session.header' || name.startsWith('conversation.session.header.')
    || name === 'conversation.header' || name.startsWith('conversation.header.'))
// Either spelling can name a header slot: the outlet it was injected into, or
// the `name` handed to `register` (the one the Host actually resolves).
const inHeaderSlots = registeredSlots.filter((entry) => isHeaderSlot(entry.slot) || isHeaderSlot(entry.name))
A('nothing of this plugin is registered in the session header slots (the collector is retired, whatever id it goes by)',
  inHeaderSlots.length === 0,
  'registered in header slots: ' + JSON.stringify(inHeaderSlots) + ' / all: ' + JSON.stringify(registeredSlots.map((entry) => (entry.slot || entry.name) + '#' + entry.id)))
const dbg = () => windowStub.__mfxListSyncDebug()
// The 7b connection card renders on a 500ms tick against the same fake clock
// and writes the stuck-list story into this row's data-on attribute.
const connRow = () => created.find((e) => e.className === 'mfx-conn-sync')
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

// 1. pending with the transport down: the episode starts, first attempt immediate
await flush(); advance(1100); await flush()
A('T1 first attempt fires while pending (transport down)', refreshCalls === 1, 'calls=' + refreshCalls)
A('T1 fetch layer saw the request', windowStub.__mfxListSyncState.everSeen === true)
A('T1 fetch marked inflight', windowStub.__mfxListSyncState.inflight === 1)
A('T1 manager stuck at loading/pending (faithful model)', mgrState === 'loading' && listPhase === 'pending')
A('T1b sync row dark inside the warn grace (7b reads snapshot live)',
  connRow().getAttribute('data-on') === '0', 'data-on=' + connRow().getAttribute('data-on'))

// 2. hang past the 120s cap: abort, inflight clears, cap doubles to 240s
advance(120000); await flush()
A('T2 cap abort fired', rawSettled.includes('aborted'), rawSettled.join(','))
A('T2 inflight cleared after abort', windowStub.__mfxListSyncState.inflight === 0)
A('T2 next cap doubled to 240000', windowStub.__mfxListSyncState.nextCapMs === 240000, 'cap=' + windowStub.__mfxListSyncState.nextCapMs)
A('T2 failure folded to gateway/internal; phase still pending', mgrState === 'error' && mgrError.code === 'gateway/internal' && listPhase === 'pending')
A('T2b sync row lit while stuck past the grace',
  connRow().getAttribute('data-on') === '1', 'data-on=' + connRow().getAttribute('data-on'))

// 3. backoff then a second attempt, this time with the doubled cap
const c3 = refreshCalls
advance(6500); await flush()
A('T3 second attempt after backoff', refreshCalls === c3 + 1, 'calls=' + refreshCalls)

// 4. success on a later attempt (the flag takes effect on the next pull)
listFetchShouldSucceed = true
advance(240000); await flush() // the hanging attempt hits its doubled cap and aborts
A('T4 hanging attempt aborted at its doubled cap', rawSettled.filter((x) => x === 'aborted').length === 2, rawSettled.join(','))
A('T4 cap grew to 480000', windowStub.__mfxListSyncState.nextCapMs === 480000, 'cap=' + windowStub.__mfxListSyncState.nextCapMs)
advance(20000); await flush() // backoff elapses, next attempt runs the successful fetch
await flush()
A('T4 ready after a later successful pull', listPhase === 'ready' && mgrState === 'idle', 'phase=' + listPhase)
advance(1100); await flush() // the watchdog observes the ready phase on its next tick
A('T4 attempts reset', dbg().attempts === 0 && dbg().phase === 'ready', 'dbg=' + JSON.stringify(dbg()))
A('T4 cap reset to base after OK', windowStub.__mfxListSyncState.nextCapMs === 0)
A('T4 attempts actually happened', refreshCalls > c3, 'calls=' + refreshCalls)

// 5. quiet while ready
const c5 = refreshCalls
advance(60000); await flush()
A('T5 no attempts while ready', refreshCalls === c5)
A('T5b sync row dark again once the list is ready',
  connRow().getAttribute('data-on') === '0', 'data-on=' + connRow().getAttribute('data-on'))

// 6. connected edge + a fresh pending store (a generation bounce): immediate attempt.
//    The adaptive cap is seeded nonzero (as after any recent timeout) so stage 7
//    can tell "the proxy cut left the cap untouched" from "it was wrongly reset".
listPhase = 'pending'; listIds = []; listFetchShouldSucceed = false; settleAfterMs = 60000
windowStub.__mfxListSyncState.nextCapMs = 240000
notify()
connStateSnap = 'connecting'
for (const fn of connSubs) try { fn() } catch { /* stub */ }
connStateSnap = 'connected'
for (const fn of connSubs) try { fn() } catch { /* stub */ }
await flush(); advance(1100); await flush()
const c6 = refreshCalls
A('T6 connected edge re-drives the pull', c6 === c5 + 1, 'calls=' + c6)
const preForce = dbg().nextAttemptIn
connStateSnap = 'connecting'
for (const fn of connSubs) try { fn() } catch { /* stub */ }
A('T6b non-connected edge does not force the schedule',
  preForce > 0 && dbg().nextAttemptIn === preForce,
  'pre=' + preForce + ' post=' + dbg().nextAttemptIn)

// 7. a proxy 504 at 60s settles; the adaptive cap is untouched by a proxy cut
advance(60000); await flush()
A('T7 504 settled at 60s', rawSettled.includes('504'))
A('T7 cap untouched by a proxy cut (stays seeded 240000)', windowStub.__mfxListSyncState.nextCapMs === 240000, 'cap=' + windowStub.__mfxListSyncState.nextCapMs)

// 7b. body-stall: headers arrive OK but the body read hangs — the deadline
//     must cover the body phase too: abort at the cap, fold, slot released,
//     cap doubles. The cap is reset to base first so this stage exercises
//     the 120s tier deterministically.
listFetchShouldSucceed = true; bodyStallMode = true; settleAfterMs = null
listPhase = 'pending'; listIds = []
windowStub.__mfxListSyncState.nextCapMs = 0
notify()
await flush(); advance(1100); await flush()
A('T7b stalled attempt holds the slot past its headers', mgrState === 'loading' && listPhase === 'pending', 'mgr=' + mgrState)
advance(122000); await flush() // body deadline fires, aborts the stalled read
A('T7b body deadline cut the stall and folded it', mgrState === 'error' && listPhase === 'pending', 'mgr=' + mgrState)
A('T7b body timeout doubled the next cap', windowStub.__mfxListSyncState.nextCapMs === 240000, 'cap=' + windowStub.__mfxListSyncState.nextCapMs)
A('T7b slot released after the body abort', inflightRefresh === null)
bodyStallMode = false
advance(20000); await flush() // a fresh attempt starts; it fails as a plain 504
listFetchShouldSucceed = false; settleAfterMs = 60000

// 8. no auto-reload while requests are seen, however long the stuck window
advance(900000); await flush()
A('T8 no auto-reload while fetch requests are visible', !windowStub.__reloads)

// 8b. the backoff must STEP UP: by the fifth attempt of the episode the gap
//     to the next attempt is the 120s tier (jitter 0.75-1.25), not the base 5s.
//     Attempts fail fast here (instant 504) so the loop never leaves one
//     hanging on the wire when the stage ends.
// Start from a known episode: force the store back to pending so the counter
// cannot have been reset by a ready phase between stages, then let it climb.
listPhase = 'pending'; listIds = []
listFetchShouldSucceed = false
settleAfterMs = 0
notify()
await flush()
advance(1100); await flush()
const a0 = dbg().attempts
let guard = 0
while (dbg().attempts < a0 + 5 && guard < 4000) { advance(1000); await flush(); guard++ }
A('T8b fifth attempt schedules the top backoff tier',
  dbg().attempts >= a0 + 5 && dbg().nextAttemptIn >= 60000,
  'attempts=' + dbg().attempts + ' nextIn=' + dbg().nextAttemptIn + ' guard=' + guard)
settleAfterMs = 60000
await flush()

// 9. the unwedgeable case: a pull that predates the fetch patch holds the
//    manager's single-flight forever (never went through window.fetch ->
//    never seen -> nothing to abort); pending long, idle, no stamp -> reload
listFetchShouldSucceed = false; settleAfterMs = null
listPhase = 'pending'; listIds = []
inflightRefresh = new Promise(() => {}) // never settles, no fetch, invisible to the patch
mgrState = 'loading'
windowStub.__mfxListSyncState.everSeen = false // nothing on this page's wire is abortable any more
notify()
windowStub.__reloads = 0
advance(1100); await flush()
advance(480000); await flush()
A('T9 idle page auto-reloaded once for the unwedgeable hang', windowStub.__reloads === 1, 'reloads=' + windowStub.__reloads + ' dbg=' + JSON.stringify(dbg()))

// 10. the stamp left by the reload blocks the next one for the cooldown window
advance(120000); await flush()
A('T10 cooldown prevents a second reload', windowStub.__reloads === 1, 'reloads=' + windowStub.__reloads)

// 11. recent user input blocks the idle reload; aged input lets it resume
sessionStorage.store['mfx-listsync-reload'] = String(NOW - 1900000) // stamp stale: cooldown elapsed
fire(document, 'pointerdown', {})
advance(10000); await flush() // input is 10s old: inside the idle window
A('T11 recent input blocks the auto-reload', windowStub.__reloads === 1, 'reloads=' + windowStub.__reloads)
advance(60000); await flush() // input ages past the idle window -> reload fires again
A('T11 reload resumes once input aged out', windowStub.__reloads === 2, 'reloads=' + windowStub.__reloads)

// 12. online + visibility triggers force the schedule to an immediate attempt
sessionStorage.store['mfx-listsync-reload'] = String(NOW)
inflightRefresh = null; mgrState = 'idle' // the reload rebuilt the page state
listFetchShouldSucceed = false; settleAfterMs = null
const c12 = refreshCalls
fire(windowStub, 'online', {})
await flush(); advance(1100); await flush()
A('T12 online event forces an immediate attempt', refreshCalls === c12 + 1, 'calls=' + refreshCalls)
document.hidden = false
fire(document, 'visibilitychange', {})
await flush()
A('T12 visibility event forces the schedule to zero', dbg().nextAttemptIn === 0, 'nextIn=' + dbg().nextAttemptIn)
advance(6500); await flush()

// 13. debug face exposes the fetch-layer state
const d13 = dbg()
A('T13 debug face exposes fetch state', d13.fetch && typeof d13.fetch.everSeen === 'boolean')

Date.now = realDateNow
// A drain (`splice(0)`) throws the subscriber list away, so a later describe
// reply reaches nobody — the one-shot bug this page exists to prevent.
function sectionListenersDrained(client) {
  return /sectionListeners\.splice\(0\)/.test(client)
}

// The page offers a manual pass over already-stuck conversations, because the
// event-driven path cannot see a failure that happened while it was not
// watching. It must reuse the configured rule rather than add a third mode.
{
  const client = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  const host = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
  const engine = readFileSync(join(root, 'lib', 'conversation-mode.js'), 'utf8')
  A('the page has a wake-stuck-sessions action',
    /id: "mfx-cm-wake"/.test(client)
      && /conversation-mode\/wake-all/.test(client),
    'wake button wired')
  A('the host exposes the wake-all route',
    /route === '\/conversation-mode\/wake-all'/.test(host)
      && /wakeAllAbnormal/.test(host),
    'route present')
  A('wake-all judges a session by HOW its last turn ended',
    /function lastTurnState\(session\)/.test(engine)
      && /if \(open\) return 'running'/.test(engine)
      && /endReason\.kind === 'interrupted' \|\| endReason\.kind === 'error'\) return 'stuck'/.test(engine),
    'interrupted/failed detection')
  A('a running conversation is never treated as stuck',
    // The judgment combines the log fold with the agent's live status: an
    // open turn on an IDLE agent is an ORPHANED turn (the Host died
    // mid-turn) and must wake; a genuinely RUNNING agent must not.
    /const turnState = lastTurnState\(session\)/.test(engine)
      && /const orphanedOpenTurn = turnState === 'running' && !agentRunning\(agent\)/.test(engine)
      && /const isStuck = turnState === 'stuck' \|\| orphanedOpenTurn/.test(engine)
      && /if \(!isStuck\) \{/.test(engine)
      && /recovery\.bootRevived\.has\(id\)/.test(engine)
      && /activeBeforeRestart\(eventsOf\(session\)\)/.test(engine),
    'running excluded, orphaned open turn + boot-active revival included')
  A('the tick revival drive is bounded by the revive window, never the walk',
    /const inRevivalPeriod = current\.reviveWindowMin > 0/.test(engine)
      && /Date\.now\(\) - bootAt <= current\.reviveWindowMin \* 60000/.test(engine)
      && /if \(inRevivalPeriod\) \{/.test(engine)
      && !/if \(!recovery\.done \|\| inRevivalPeriod\)/.test(engine),
    'window-bounded, not walk-gated')
  A('the resume branch honours the configured pace',
    /let resumesLeft = Math\.max\(1, current\.wakeBatch\)/.test(engine)
      && /if \(resumesLeft <= 0\)/.test(engine)
      && /resumesLeft -= 1/.test(engine),
    'wakeBatch pacing')
  A('wake-all applies the configured rule, never a third one',
    /if \(current\.mode === 'pause'\)/.test(engine)
      && /const moved = demote\(id, entry, current\.lane\)/.test(engine)
      && /if \(moved\) \{/.test(engine)
      && /summary\.submitted \+= 1/.test(engine),
    'rule reused')
}

// The update banner must be a singleton. A re-apply used to build another
// banner with the same id and leave the previous one on screen, so a page that
// had been edited a few times accumulated a stack of them.
{
  const client = readFileSync(join(root, 'client', 'client.js'), 'utf8')
  A('the update banner removes any earlier one before showing',
    /var clearBanners = function \(\) \{[\s\S]{0,400}?querySelectorAll\("#mfx-update-banner"\)/.test(client)
      // BOTH clears matter: the startup sweep handles a previous instance, the
      // creation-path clear handles a sibling whose banner is still mounted.
      // `overlayEls` and the re-home watchdog are per-apply, so dropping either
      // lets two applies re-append each other's node and stack banners again.
      && /clearBanners\(\);/.test(client.slice(0, client.indexOf('var offerReload')))
      && /if \(bannerShown\) return;[\s\S]{0,700}?clearBanners\(\);/.test(client),
    'startup AND pre-show clears')
  A('a re-apply clears stale banners at startup',
    /var clearBanners = function \(\) \{/.test(client)
      && /clearBanners\(\);\n\t+var offerReload/.test(client),
    'startup cleanup')
  A('the banner does not nag again for the same build',
    /BANNER_SEEN_KEY/.test(client) && /sessionStorage\.setItem\(BANNER_SEEN_KEY, BUILD\)/.test(client),
    'per-build dedupe')
}

// The settings page is a SECTION of the Host's own settings shell, rendered
// from the Host's own UI kit. The previous hand-drawn panel is gone, and these
// pins describe the new contract:
//
//   * the page registers as a `settings.section` (its own nav entry) — a
//     self-drawn fixed layer would sit under the Host's modal stack and be
//     clipped on a phone, which is the field report that started this;
//   * every control comes from `@deepseek-ai/dsh-client-ui-primitives`, which
//     is what makes it look like the page it lives in;
//   * the kit is resolved through a guard, so a Host without it degrades
//     instead of losing the plugin;
//   * the three blocks (policy, lane, live state) and the two distinct engine
//     actions (batch restore / wake pass) stay wired to different routes.
{
  const client = readFileSync(join(root, 'client', 'client.js'), 'utf8')

  A('the settings page injects the settings.section slot',
    /ctx\.slots\.inject\(\s*"settings\.section"/.test(client),
    'section slot injected')
  A('the settings page registers its React component',
    /name:\s*"settings\.section"[\s\S]{0,240}?\},\s*FallbackLanePage\s*\)/.test(client)
      && !/\},\s*ConversationModeRow\s*\)/.test(client),
    'component wired')
  A('the page is never overlay-mounted',
    !/overlayMount\(\s*cmCard\s*\)/.test(client)
      && !/overlayEls\s*\.\s*push\(\s*cmCard\s*\)/.test(client),
    'no overlay mount')
  A('the page has no self-drawn fixed layer left',
    !/#mfx-cm-card\s*\{[^}]*position:\s*fixed/.test(client)
      && /id: "mfx-cm-card"/.test(client),
    'in-flow card')

  // The kit: declared, required, guarded, and actually used.
  A('the client requires the host UI kit behind a guard',
    (function () {
      const m = /try\s*\{([\s\S]*?)\}\s*catch\s*\((\w+)\)\s*\{\s*primitives\s*=\s*null;?/.exec(client)
      return m !== null && m[1].indexOf('require("@deepseek-ai/dsh-client-ui-primitives")') >= 0
    })(),
    'guarded require')
  // The require failure says what it was: a silent swallow here cost a live
  // debugging session when the kit's runtime shape surprised the gate.
  A('a kit require failure is logged, not swallowed silently',
    /host UI kit require failed: /.test(client),
    'require failure logged')
  A('the kit is resolved into one fallback-aware handle that is NEVER null',
    // The degraded kit is an object, not a null: a null here would crash the
    // whole section at the first `kit.Switch` read on a host without the kit —
    // the opposite of the degradation this page promises (measured, not
    // assumed: R1 reproduced the TypeError against the null-returning build).
    // The check is SPAN-based, not spelling-based: any `return null` anywhere
    // inside cmKit is the defect, whatever its surrounding punctuation.
    (function () {
      const m = /var cmKit = \(function \(\) \{[\s\S]*?\n\t+\}\)\(\);/.exec(client)
      if (m === null) return false
      return !/return\s+null\b/.test(m[0])
        && /degraded: true,/.test(m[0])
        && /degraded: false,/.test(m[0])
    })(),
    'kit handle never null')
  A('the policy renders the host Switch and SegmentedControl',
    /h\(kit\.Switch, \{/.test(client)
      && /h\(kit\.SegmentedControl, \{/.test(client),
    'host controls')
  A('the lane rows render host Buttons',
    /h\(kit\.Button, \{/.test(client) && /variant: "ghost", size: "sm"/.test(client),
    'host buttons')
  A('the route picker is the host Menu, not a hand-drawn listbox',
    /h\(kit\.Menu, \{/.test(client)
      && !/role", "listbox"/.test(client)
      && !/function cmPicker\(spec\)/.test(client),
    'host menu')
  A('the page keeps a plain-text fallback when the kit is absent',
    /kit\.Input === null[\s\S]{0,400}?h\("input"/.test(client)
      && /kit\.Menu !== null && pickItems\.length > 0/.test(client),
    'degrades to plain elements')

  // Storage: the same single write path, the same refused-write mirror.
  A('every field writes through one commit path',
    /function cmWrite\(key, value\)/.test(client)
      && /function commitField\(key, value\)/.test(client)
      && /function commitLane\(next\)/.test(client)
      && /cmWrite\("conversationModeLane"/.test(client),
    'one write path')
  A('a refused lane write is kept on the device and says so',
    /cmLocalOnly = true;/.test(client)
      && /window\.localStorage\.setItem\(CM_LOCAL_KEY/.test(client)
      && /saved on this device only|Saved on this device only/i.test(client),
    'device mirror')
  A('the namespace mirror beats the poll while a refusal is outstanding',
    /if \(cmLocalOnly \|\| raw === null\)/.test(client),
    'mirror wins')
  A('a late namespace reply repaints the page',
    /sectionListeners\.push\(sync\)/.test(client)
      && /sectionListeners\.splice\(at, 1\)/.test(client)
      // Either declaration form: the hook must READ the lane itself, not close
      // over a value captured before the reply.
      && /(?:function sync\(\)|var sync = function \(\)) \{[\s\S]{0,400}?cmReadLane\(\)/.test(client),
    'repaint subscription')
  A('namespace-flag refresh invokes every subscriber',
    /sectionListeners\.forEach\(function \(fn\) \{[\s\S]{0,120}?fn\(\)/.test(client)
      && !sectionListenersDrained(client),
    'persistent subscribers invoked')

  A('commitField keeps the whole form (profiles/active must survive a toggle)',
    // r2 S1: commitField returned only {lane,enabled,mode}; the schedule chips
    // read form.profiles on the next render and the section crashed. The fix is
    // Object.assign({}, prev, ...); this runs the real reducer so a regression
    // back to three fields turns red instead of taking the page down.
    (() => {
      const at = client.indexOf('function commitField(key, value) {')
      if (at < 0) return false
      const open = client.indexOf('{', at)
      let depth = 0, end = -1
      for (let i = open; i < client.length; i += 1) {
        if (client[i] === '{') depth += 1
        else if (client[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
      }
      const body = client.slice(open + 1, end)
      const attempt = (key, value, form, refused) => {
        const state = { out: form, notices: [] }
        const run = new Function('key', 'value', 'form', 'setForm', 'setNotice', 'cmT', 'cmWrite', body)
        run(key, value, form,
          (fn) => { state.out = fn(state.out) },
          (n) => { state.notices.push(n) },
          (a, b, c) => c,
          // a real cmWrite answers asynchronously; the refused branch rolls the
          // form back INSIDE .then, which must run before we look at state.out
          () => ({ then: (fn) => { fn({ ok: !refused }); return { catch() {} } } }))
        return state
      }
      const base = { lane: ['a/b'], enabled: true, mode: 'fallback', profiles: [{ name: 'p', windows: ['00:00-23:59'], lane: ['a/b'] }], active: 0 }
      const afterEnabled = attempt('conversationModeEnabled', false, base, false).out
      const afterMode = attempt('conversationModeStrategy', 'pause', base, false).out
      const kept = (f) => f !== undefined && f.profiles.length === 1 && f.active === 0 && Array.isArray(f.lane)
      const okToggle = afterEnabled.enabled === false && afterEnabled.mode === 'fallback' && kept(afterEnabled)
        && afterMode.mode === 'pause' && afterMode.enabled === true && kept(afterMode)
      // r5 GE-3: when the Host REFUSES the write, the switch must roll back —
      // otherwise the page shows a state that was never saved.
      const refused = attempt('conversationModeEnabled', false, base, true)
      const rolledBack = refused.out.enabled === true && kept(refused.out) && refused.notices.some(n => n.warn === true)
      return okToggle && rolledBack
    })(),
    'commitField preserves profiles/active')

  A('a schedule with no route is refused at the single write point (the delete key path)',
    // The dialog checks this; the lane list's delete key reaches commitProfiles
    // without the dialog. The guard has to live at the write itself. The real
    // function body is cut out of the client and run against recording fakes.
    (() => {
      const at = client.indexOf('function commitProfiles(next) {')
      if (at < 0) return false
      const open = client.indexOf('{', at)
      let depth = 0, end = -1
      for (let i = open; i < client.length; i += 1) {
        if (client[i] === '{') depth += 1
        else if (client[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
      }
      const body = client.slice(open + 1, end)
      const attempt = (list) => {
        const state = { writes: 0, notices: [], form: { lane: [], enabled: true, mode: 'fallback', profiles: [], active: -1 } }
        const run = new Function('next', 'setForm', 'setNotice', 'cmWrite', 'cmT', 'form', body)
        run(list,
          (fn) => { state.form = fn(state.form) },
          (n) => { state.notices.push(n) },
          () => { state.writes += 1; return Promise.resolve({ ok: true }) },
          (a, b, c) => c, state.form)
        return state
      }
      const hollow = attempt([{ name: 'peak', windows: ['09:00-18:00'], lane: [] }])
      const solid = attempt([{ name: 'peak', windows: ['09:00-18:00'], lane: ['a/b'] }])
      return hollow.writes === 0 && hollow.notices.length === 1 && hollow.notices[0].warn === true
        && solid.writes === 1 && solid.form.profiles.length === 1
    })(),
    'hollow refused at commit; solid written')

  // r4 S3-3: the device mirror must not shadow the Host forever. The read is
  // gated by an age, and the refusal stamps that age. (Client state that only
  // a React closure can run, so this is a source pin, as the body declares.)
  A('the device mirror of the schedules expires instead of shadowing the Host forever',
    /cmProfilesLocalOnly && Date\.now\(\) - cmProfilesLocalOnlyAt < CM_MIRROR_TTL_MS/.test(client)
      && /cmProfilesLocalOnly = true;\s*\n\s*cmProfilesLocalOnlyAt = Date\.now\(\);/.test(client)
      && /CM_MIRROR_TTL_MS = 10 \* 60 \* 1000/.test(client),
    'mirror read is age-gated and the refusal stamps it')
  A('a new schedule is appended LAST (the engine resolves later-first)',
    (() => {
      const append = globalThis.__mfxCmAppendSchedule
      if (typeof append !== 'function') return false
      const base = [{ name: 'a', windows: ['00:00-23:59'], lane: ['x/y'] }, { name: 'b', windows: ['00:00-23:59'], lane: ['x/y'] }]
      const next = append(base, { name: 'c', windows: ['00:00-23:59'], lane: ['x/y'] }, -1)
      const edited = append(base, { name: 'b2', windows: [], lane: [] }, 1)
      return next.length === 3 && next[2].name === 'c' && next[1].name === 'b'
        && edited[1].name === 'b2' && edited[0].name === 'a' && edited.length === 2
        && base.length === 2 // the input list is never mutated
    })(),
    'append keeps later-first; edit keeps its place')

  A('a schedule chip switches the editor instead of opening its form',
    // Clicking a chip used to jump straight into the edit dialog, so there was
    // no way to simply point the lane list at another schedule.
    /onClick: function \(\) \{ selectProfile\(index\); \}/.test(client)
      && /function selectProfile\(index\)/.test(client)
      && /id: \"mfx-cm-profile-edit\"/.test(client)
      && /onClick: function \(\) \{ openDraft\(form\.active\); \}/.test(client),
    'chip selects, edit is separate')
  A('an in-flight schedule write is not painted over by the namespace poll',
    // The poll runs every few seconds; without the pending slot it reads the
    // pre-write list and repaints it, which shows up as schedules flickering.
    /var cmProfilesPending = null/.test(client)
      && /if \(cmProfilesPending !== null && Date\.now\(\) - cmProfilesPending\.at < 15000\)/.test(client)
      && /cmProfilesPending = \{ value: encoded, parsed: next, at: Date\.now\(\) \}/.test(client)
      && /hostProfiles === cmProfilesPending\.value/.test(client),
    'pending write wins over the poll')
  A('a schedule that could never match is refused instead of saved',
    /if \(windows\.length === 0\) \{/.test(client)
      && /至少需要一个有效时段/.test(client),
    'refuse a windowless schedule')

  A('the schedule editor keeps its actions inside the dialog panel',
    // The dialog is built panel-first, then handed to the portal. An earlier
    // version lost a paren, the panel closed early and Save/Cancel painted on
    // top of the page behind it. This pins the order that makes that impossible:
    // every control is inside `panel` before the portal is even called.
    (() => {
      const panelAt = client.indexOf('var panel = h(\"div\", {')
      const saveAt = client.indexOf('id: \"mfx-cm-profile-save\"')
      const portalAt = client.indexOf('return createPortalFn(')
      return panelAt > 0 && saveAt > panelAt && portalAt > saveAt
    })(),
    'dialog actions outside the panel')

  A('no state declaration is swallowed by a line comment',
    // A `//` comment and a `var ... = React.useState(` merged onto one line
    // compiles fine and then throws `X is not defined` at render, which is a
    // blank settings page rather than a failed gate. Cheap, exact invariant.
    !/\/\/[^\n]*\bvar [A-Za-z_$][A-Za-z0-9_$]* = React\.useState/.test(client),
    'comment swallowed a declaration')

  A('the lane handle is a drawn 2x3 dot matrix, not a font glyph',
    // The lane list is plugin-owned UI: there is no Host icon for it, and a
    // braille character renders differently per font stack. The handle must
    // stay a real 2-column x 3-row grid of dots.
    /function MfxDotHandle\(/.test(client)
      && /gridTemplateColumns: "repeat\(2, "/.test(client)
      && /gridTemplateRows: "repeat\(3, "/.test(client)
      && /h\(MfxDotHandle, \{ size: 12 \}\)/.test(client)
      // Neither the host drag icon nor the braille glyph may come back as the
      // handle. The icon name still appears in the kit's resolve table, which is
      // why this checks the old CALL SITE rather than the bare identifier.
      && !/Draggable === null/.test(client),
    'drawn 2x3 dot handle')

  A('the sync hook compares instead of repainting unconditionally',
    /var sameLane = lane\.length === prev\.lane\.length/.test(client)
      && /if \(sameLane && enabled === prev\.enabled && mode === prev\.mode\) return prev;/.test(client),
    'conditional repaint')

  // The live-state block: readable, bounded, and honest about what it shows.
  A('the page reads the engine snapshot rather than recomputing it',
    /engine\.restore/.test(client) && /restore\.rows/.test(client),
    'snapshot read')
  A('the status table shows a title, falling back to a short id',
    /typeof item\.title === "string"/.test(client)
      && /function shortId\(id\)/.test(client),
    'title or short id')
  A('a parked conversation is not counted as pending restore',
    /restore\.parked/.test(client) && /restore\.pending/.test(client),
    'pending vs parked')
  A('the manual batch button is disabled on an empty queue or a disabled policy',
    /disabled: busy \|\| !form\.enabled \|\| pending === 0/.test(client),
    'disabled state')
  A('the manual batch posts to its own route, the wake pass to its own',
    /runAction\("\/conversation-mode\/restore-batch", describeRestore\)/.test(client)
      && /runAction\("\/conversation-mode\/wake-all", describeWake\)/.test(client),
    'routes not crossed')
  A('the batch result is reported from the engine answer, not assumed',
    /typeof body\.restored === "number"/.test(client)
      && /typeof body\.pending === "number"/.test(client),
    'reported result')
  // A thrown switch must not read as "the next batch will handle it": the
  // verdict carries the failed count when the engine reports one.
  A('the restore verdict reports failed switches distinctly',
    /typeof body\.failed === "number" \? body\.failed : 0/.test(client)
      && /切换失败|切換失敗|failed to switch/.test(client),
    'failed count shown')
  // The busy state renders on the next tick; a same-frame double click would
  // pass a state-only guard. The latch is synchronous, beside the fetch.
  A('engine actions are guarded by a synchronous latch, not just render state',
    /var runLatch = false;/.test(client)
      && /if \(busy \|\| runLatch\) return;/.test(client)
      && /runLatch = false;/.test(client),
    'latch beside the fetch')
  // The "at most N per batch" hint promises an available action; showing it
  // while nothing is pending (button disabled) reads as a lie.
  A('the capacity hint only shows while a batch can actually run',
    /restore === null \|\| pending === 0\n?\s*\? ""/.test(client),
    'hint gated on pending')
  // Runtime observability: the gates pin source, but kit resolution is a
  // runtime fact — the degradation must say its name in the console.
  A('kit degradation is observable in the console',
    /host UI kit " \+ \(complete \? "resolved" : "UNAVAILABLE/.test(client),
    'degradation logged')
  // The per-component shape suffix is the observable half of the runtime
  // contract: it is what surfaced the forwardRef-vs-function bug this page
  // fixed (measured live: Button=object complete=false). A prefix-only pin
  // let the suffix be deleted with every assertion green (measured by an
  // independent mutation round).
  A('the kit log line carries the per-component shape',
    /" \+ \(complete \? "resolved" : "UNAVAILABLE[^"]*"[\s\S]{0,200}?typeof kit\.Switch \+ " Button=" \+ typeof kit\.Button/.test(client),
    'shape suffix pinned')
  // Restart recovery is a state worth showing, not a silent gap: the page
  // reads the engine's recovery block while the walk is in flight.
  A('the page shows restart-recovery progress while the walk is in flight',
    /engine\.recovery/.test(client)
      && /recovery !== null && !recovery\.done/.test(client)
      && /restart recovery|重啟恢復|重启恢复/i.test(client),
    'recovery progress shown')
  // The progress line's COUNTS must be rendered, not just its prefix: a
  // mutation dropping the numbers kept the prefix literal and every gate
  // green (measured by a final-round reviewer).
  A('the recovery progress line renders its counts',
    // Anchored to the RENDERED interpolation (the string the page shows), not
    // to the identifiers: a prior content-blind pin stayed green when the
    // rendered count was swapped for a different one, because the engine
    // block mentions the same names.
    /待恢复 " \+ recovery\.pending/.test(client)
      && /已唤醒 " \+ recovery\.materialized \+ "/.test(client),
    'counts rendered')
  A('the state poll is torn down with the page, and idles while hidden',
    // The cadence is a self-scheduling timeout rather than a fixed interval,
    // so a hidden tab can stop talking to the Host entirely and a visible one
    // resumes at once. Both halves are pinned: the teardown must clear the
    // timer, and a hidden document must not be polled.
    /var timer = null/.test(client)
      && /clearTimeout\(timer\)/.test(client)
      && /if \(!document\.hidden\) read\(\)/.test(client)
      && /CM_STATE_HIDDEN_MS/.test(client)
      && /addEventListener\("visibilitychange", onVisible\)/.test(client),
    'poll cleanup and idle cadence')
}

if (failures > 0) {
  console.error('smoke-list-sync: ' + failures + ' failure(s)')
  process.exit(1)
}
console.log('smoke-list-sync: ok (' + logs.length + ' plugin log lines)')
