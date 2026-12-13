/**
 * dsh-mobile-upgrade — host half.
 *
 * Routes (all under /plugins/dsh-mobile-upgrade):
 *   POST /restart                  flushes { ok } then exits; systemd
 *       Restart=always brings the service back within seconds.
 *   GET  /ping                     liveness probe used by the restart row and the client connection card's alarm gate.
 *
 * Routes run on the host's own web server, so they are fenced through the
 * connection service's `requestRejection` — the same authority check and
 * browser-session check the host's gateway applies (403 for an untrusted
 * authority, 401 without a valid browser session). When that face is not
 * available the routes fall back to the deployment's own gate (reverse-proxy
 * basic auth, loopback binding, ...) and a warning is logged.
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
// Await the host's ESM dependency graph during concurrent plugin loading.
// Requiring its CJS entry can race with cosmokit's in-flight ESM import.
import z from '@deepseek-ai/schemastery'
import { installConversationMode } from './conversation-mode.js'
import { createScheduler, eligibleRungs } from './agent-scheduler.js'

export const name = 'dsh-mobile-upgrade'

/** HTTP prefix every route of this plugin is served under. */
const ROUTE_PREFIX = `/plugins/${name}`

/**
 * Names this plugin answered to before it was renamed. Kept only for the two
 * compatibility paths below; nothing writes them.
 *
 * The settings namespace is read once so existing toggles are not reset (see
 * legacyToggleValues). The route prefix is still served because a browser tab that
 * loaded the client bundle from before the rename keeps calling it: 404ing
 * there would break that tab's restart row, which is also the only thing that
 * would ever reload it onto the new bundle. Both can go once no resident client
 * can predate the rename.
 */
const LEGACY_SETTINGS_NS = 'mobile-ui-fix'
const LEGACY_ROUTE_PREFIX = '/plugins/mobile-ui-fix'

/**
 * The route below whichever prefix this plugin is served under, or null when
 * the request is not ours at all.
 * @param pathname - request path.
 * @returns '' for the prefix itself, or the '/…' remainder.
 */
function subRoute(pathname) {
  for (const prefix of [ROUTE_PREFIX, LEGACY_ROUTE_PREFIX]) {
    if (pathname === prefix) return ''
    if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length)
  }
  return null
}

// yaml is this plugin's own dependency, loaded lazily when needed.
// Resolve it from wherever the module actually lives:
// next to this package when installed normally, or in the running dsh install
// when the plugin is symlinked from outside (process.argv[1] is dsh's bin).
function hostRequire(id) {
  const parents = [import.meta.url, process.argv[1], process.execPath]
  for (const parent of parents) {
    if (!parent) continue
    try {
      return createRequire(parent)(id)
    } catch {}
  }
  throw new Error(`cannot resolve ${id} from the dsh install`)
}

/** The host's DSH_HOME, with the empty and ~ spellings dsh expands. */
function dshHomePath() {
  const raw = process.env.DSH_HOME
  if (raw === undefined || raw === '') return path.join(os.homedir(), '.dsh')
  if (raw === '~') return os.homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2))
  return raw
}
const SETTINGS_PATH = path.join(dshHomePath(), 'settings.yaml')

/** One-shot marker: an explicit unset must not be re-added by a later boot. */
const MIGRATION_MARKER = path.join(path.dirname(SETTINGS_PATH), '.dsh-mobile-upgrade-toggles-migrated')

let yamlLib = null
function loadYaml() {
  if (!yamlLib) yamlLib = hostRequire('yaml')
  return yamlLib
}

/** One switch per feature: `[description, default]`. */
const TOGGLES = {
  restartEnabled: ['Offer the restart row in the General settings tab', true],
  netEnabled: ['Track stuck or failed API requests and surface them in the bottom-left connection card', true],
  questionsEnabled: ['Scrollable question region on narrow screens', true],
  selfUpdateEnabled: ['Reload the page when the plugin is upgraded', true],
  agentsEnabled: ['Guard subagent catalog refreshes and let the header chips open on click', true],
  headerEnabled: ['Collector pill and full-width sheet for the session header on narrow screens', true],
  listThrottleEnabled: ['Throttle session list re-renders while background sessions stream', true],
  connectionCardEnabled: ['Connection status card with manual refresh and request warnings at the bottom-left corner', true],
  listSyncEnabled: ['Watchdog that retries a failed or hung session-list load and surfaces it in the connection card', true],
}

/** Composition base for the form, and the shape used to filter legacy values. */
const BASE_TOGGLES = Object.fromEntries(Object.entries(TOGGLES).map(([key, [, fallback]]) => [key, fallback]))

/**
 * A Config field whose meta carries the volatile flag. dsh 0.2's settings form
 * renders only those fields, and the loader updates their refs in place
 * instead of re-applying the plugin. schemastery spells that `volatile()`;
 * the helper keeps older copies (where the method is absent) constructible.
 */
function toggleField(description, fallback) {
  const field = z.boolean().default(fallback).description(description)
  if (typeof field.volatile === 'function') return field.volatile()
  return typeof field.extra === 'function' ? field.extra('volatile', true) : field
}

// The native Settings → Plugins form on dsh >= 0.2. `Config` is what cordis
// and dsh read; the `schema` alias remains for older consumers.
/** Conversation-mode fields: one global policy, edited as plain values. */
const MODE_FIELDS = {
  /** Master switch for the exhaustion policy. */
  schedulerEnabled: z.boolean().default(true)
    .description('Order subagent dispatch by the model ladder instead of the parent rest route'),
  // A STRING, not an array of objects: this deployment's `settings.update`
  // accepts scalars only (the lane editor hit the same wall), so the ladder
  // travels as text and is parsed host-side. One rung per line,
  // `provider/model` or `provider/model*limit`; a rung with no limit is
  // unlimited, and the LAST rung is unlimited unless explicitly capped.
  // The defaults are routes this deployment's Session policy already
  // authorizes, so an untouched install schedules on day one. A ladder that
  // names nothing authorized is inert, not fatal: the scheduler skips rungs
  // outside the Session policy and falls through to the Host's own routing.
  // This field has always been a string — nothing shipped an array, so no
  // stored config needs a migration.
  schedulerLadder: z.string().default('celestia/glm-5.3-flash*6\ncelestia/deepseek-v4.1-flash-1017*8\ncelestia/sensenova-6.8-flash')
    .description('Subagent model ladder, one rung per line: provider/model or provider/model*limit. First rung with room wins; the last is unlimited unless capped.'),
  conversationModeEnabled: z.boolean().default(true).description('Apply the plan-exhaustion policy to every conversation (main sessions and subagents)'),
  /** `fallback` steps down a lane; `pause` holds until the plan resets. */
  conversationModeStrategy: z.union([z.const('fallback'), z.const('pause')]).default('fallback')
    .description('What to do when a plan runs out: step down the model lane, or pause until it resets'),
  /** Candidate routes, highest priority first, one `provider/model[/effort]` per line. */
  conversationModeLane: z.string().default('zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017')
    .description('Fallback lane (highest priority first, one provider/model[/effort] per line)'),
  /** Watched plan buckets, one `provider:window` per line. */
  conversationModeBuckets: z.string().default('zai:fiveHour')
    .description('Plans to watch for a reset (one provider:window per line)'),
  /** Parked conversations released per interval — the gradual wake. */
  conversationModeWakeBatch: z.natural().default(1)
    .description('Conversations released per wake interval (gradual wake)'),
  /** Wake interval in milliseconds. */
  conversationModeWakeIntervalMs: z.natural().default(4000)
    .description('Milliseconds between gradual-wake batches'),
  /** Text sent when a parked or demoted conversation carries on. */
  conversationModeResumeText: z.string().default('')
    .description('Text sent when a conversation resumes (blank = built-in wording)'),
  /** Boot-revival window in minutes: conversations whose last activity
   * happened within this window before a Host restart are revived once. */
  conversationModeReviveWindowMin: z.natural().max(10080).default(720)
    .description('Minutes before a restart: conversations active in this window are revived on boot (0 disables; at most 7 days)'),
}

export const Config = z.object({
  ...Object.fromEntries(Object.entries(TOGGLES).map(([key, [description, fallback]]) => [
    key,
    toggleField(description, fallback),
  ])),
  ...Object.fromEntries(Object.entries(MODE_FIELDS).map(([key, field]) => [
    key,
    typeof field.volatile === 'function' ? field.volatile() : field,
  ])),
}).description('Mobile UI customization')
export const schema = Config

/**
 * Toggle values left in a pre-0.2 plugin's settings.yaml (which dsh 0.2
 * imports once and renames to settings.yaml.imported). A partial current-name
 * section must not drop the pre-rename keys, so the two sections are merged
 * per key with the current name winning.
 * @returns the recognised toggle values, or an empty object.
 */
function legacyToggleValues() {
  for (const file of [`${SETTINGS_PATH}.imported`, SETTINGS_PATH]) {
    let document
    try {
      document = loadYaml().parseDocument(fs.readFileSync(file, 'utf8')).toJS()
    } catch {
      continue
    }
    const current = document?.[name]
    const legacy = document?.[LEGACY_SETTINGS_NS]
    const values = {}
    for (const [key, fallback] of Object.entries(BASE_TOGGLES)) {
      const picked = (current !== null && typeof current === 'object' ? current[key] : undefined)
        ?? (legacy !== null && typeof legacy === 'object' ? legacy[key] : undefined)
      if (typeof picked === typeof fallback) values[key] = picked
    }
    if (Object.keys(values).length > 0) return values
  }
  return {}
}

/** Read a Config field that is a volatile ref on dsh >= 0.2, a plain value before. */
function toggleValue(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

export function apply(ctx, config) {
  const logger = ctx.logger(name)
  /** Live conversation-mode engine; undefined until installed. */
  let engine = null

  // Settings: dsh >= 0.2 renders the plugin's Config schema as the native
  // Settings → Plugins form and the client reads it through the settings
  // mirror. The host imports a pre-0.2 settings.yaml after the loader settles;
  // run our migration at the same point (never during activation, when
  // dsh-settings still filters this fiber out) and only for keys the profile
  // form has not set explicitly.
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.settings
    if (typeof settings?.describe !== 'function' || typeof settings?.update !== 'function') return
    Promise.resolve(ctx.root.loader.await()).then(async () => {
      if (fs.existsSync(MIGRATION_MARKER)) return
      const legacy = legacyToggleValues()
      if (Object.keys(legacy).length === 0) return
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const row = settings.describe({ redactSecrets: true }).find((candidate) => candidate.ns === name)
          if (row === undefined) return
          const user = row.user ?? {}
          const patch = {}
          for (const [key, value] of Object.entries(legacy)) {
            if (user[key] === undefined) patch[key] = value
          }
          if (Object.keys(patch).length === 0) {
            fs.writeFileSync(MIGRATION_MARKER, '1\n', { mode: 0o600 })
            return
          }
          await settings.update(row.ns, patch, row.revision)
          fs.writeFileSync(MIGRATION_MARKER, '1\n', { mode: 0o600 })
          return
        } catch (error) {
          if (attempt === 0 && error?.code === 'SETTINGS_CONFLICT') continue
          throw error
        }
      }
    }).catch((error) => logger.warn(`legacy settings migration failed: ${String(error)}`))
  })

  // ---- projection broadcast throttle --------------------------------------
  //
  // The session control stream broadcasts one whole-value frame for EVERY
  // projection change of EVERY attached session to EVERY connected client.
  // One projection (subagentTiming) re-objects on every committed event
  // while a subagent turn is active, so a fleet of running agents emits a
  // continuous 50-150 frames/s — measured on this deployment — and each
  // frame is a full JSON write over every open websocket plus a list-render
  // kick on every connected page. Whole-value frames plus the client's
  // higher-seq-wins apply rule make intermediate values droppable, so each
  // (session, key) identity's latest emission is held and flushed together
  // on one timer: every client still converges on the current value, at
  // human rather than event rate. Duration tickers (subagentTiming) and the
  // per-turn rail outline (turnOutline — its whole-log payload is the
  // largest frame a long session produces) converge on a 1s cadence; every
  // other key on 250ms.
  //
  // The registry's listener Set is replaced with a facade: registrations
  // and disposals keep addressing the ORIGINAL functions (an `onChanged`
  // disposer removes exactly what it added), while iteration yields
  // throttle wrappers resolved per original — nothing upstream observes
  // the facade, and a plugin reload re-installs nothing (guard flag).
  ctx.inject(['sessionProjections'], (scoped) => {
    try {
      const reg = scoped.sessionProjections ?? scoped.get?.('sessionProjections')
      if (!reg || !reg.listeners || typeof reg.listeners.add !== 'function') {
        logger.warn('projection broadcast throttle: registry not reachable')
        return
      }
      if (reg.__mfxBroadcastThrottle) return
      reg.__mfxBroadcastThrottle = true

      const TICK_MS = 250
      const KEY_MS = { subagentTiming: 1000, turnOutline: 1000 }
      const real = reg.listeners
      const wrappers = new Map()
      // One pending slot per (wrapper, session, key): each registered
      // listener has its own wrapper, so two consumers never starve each
      // other through a shared (session, key) slot.
      let wrapperSeq = 0
      const pending = new Map() // "<wid>\u0000<sid>\u0000<key>" -> { listener, args, due }
      let timer = null

      const flush = () => {
        timer = null
        const now = Date.now()
        let again = false
        for (const [id, entry] of pending) {
          if (now < entry.due) { again = true; continue }
          pending.delete(id)
          // swallowed deliberately below: one listener's failure must not
          // stall the shared flush — but it stays visible in the log.
          try { entry.listener(...entry.args) } catch (error) { logger.warn(`throttled projection listener failed: ${String(error)}`) }
        }
        if (again && pending.size > 0) {
          timer = setTimeout(flush, TICK_MS)
          timer.unref?.()
        }
      }

      const throttled = (listener) => {
        const wid = ++wrapperSeq
        return (session, key, value, seq) => {
          const id = `${wid}\u0000${session.id}\u0000${key}`
          const held = pending.get(id)
          if (held !== undefined) {
            held.args = [session, key, value, seq]
            return
          }
          pending.set(id, {
            listener,
            args: [session, key, value, seq],
            due: Date.now() + (KEY_MS[key] ?? TICK_MS),
          })
          if (timer === null) {
            timer = setTimeout(flush, TICK_MS)
            timer.unref?.()
          }
        }
      }

      const facade = {
        add: (fn) => real.add(fn),
        has: (fn) => real.has(fn),
        delete: (fn) => { wrappers.delete(fn); return real.delete(fn) },
        clear: () => { wrappers.clear(); real.clear() },
        get size() { return real.size },
        [Symbol.iterator]: function* () {
          for (const fn of real) {
            let wrapped = wrappers.get(fn)
            if (wrapped === undefined) {
              wrapped = throttled(fn)
              wrappers.set(fn, wrapped)
            }
            yield wrapped
          }
        },
      }
      reg.listeners = facade
      logger.info('projection broadcast throttle installed')
    } catch (error) {
      logger.warn(`projection broadcast throttle failed: ${String(error)}`)
    }
  })

  // ---- conversation mode ---------------------------------------------------
  //
  // One global policy for "what happens when a plan runs out", applied to every
  // conversation including subagents. See lib/conversation-mode.js for the
  // engine and the reasoning behind each mode.
  // A volatile field resolves to a Volatile ref, not the value
  // (schemastery createVolatile) — reading it as a plain string makes
  // parseLane/parseBuckets see an object and produce an empty lane, which
  // silently disables the whole policy. Unwrap on every read so a live
  // settings change is picked up too. ONE reader, shared by the
  // conversation-mode engine and the subagent scheduler: a per-effect copy
  // drifts, and the copy the scheduler used was never defined at all.
  const readPluginConfig = () => Object.fromEntries(
    Object.entries(config ?? {}).map(([key, value]) => [key, toggleValue(value)]),
  )

  ctx.effect(() => {
    const modeConfig = readPluginConfig
    // `appendPluginRecord` is a package export on the host, NOT a method on
    // `Session` (dsh-session/src/index.ts:498). Resolve it through the host's
    // own module graph and hand it over: calling `session.appendPluginRecord`
    // would be a silent no-op, so the durable demotion record would never be
    // written and a restart would lose the way back to the plan model.
    let appendRecord = null
    try {
      const sessionModule = hostRequire('@deepseek-ai/dsh-session')
      if (typeof sessionModule?.appendPluginRecord === 'function') {
        appendRecord = sessionModule.appendPluginRecord
      }
    } catch (error) {
      logger.warn(`conversation mode: durable records unavailable (${String(error)}); a restart will not restore demoted routes`)
    }
    const mode = installConversationMode(ctx, logger, modeConfig, { appendPluginRecord: appendRecord })
    engine = mode
    return () => {
      // The host commits a volatile-only settings edit in place without
      // re-applying the fiber, but anything that does re-install this plugin
      // (a module reload, a full config change) must retire the old engine
      // explicitly: its subscriptions and timers answer to this closure, not
      // to the fiber teardown.
      try { engine?.dispose?.() } catch (error) { logger.warn(`conversation mode: dispose failed: ${String(error)}`) }
      engine = null
    }
  }, 'conversation-mode.engine')

  /**
   * Parse `schedulerLadder` text into rungs. Malformed lines are skipped with
   * a warning instead of failing the whole ladder — a typo must not silently
   * disable scheduling.
   * @param config - the plugin config.
   * @returns the config with `schedulerLadder` replaced by an array of rungs.
   */
  /** Malformed ladder texts already reported: the same typo must not warn on every delegation. */
  const reportedLadderTexts = new Set()

  function parseLadderConfig(config) {
    const text = typeof config?.schedulerLadder === 'string' ? config.schedulerLadder : ''
    const rungs = []
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (line === '') continue
      const match = /^([^\s\/]+)\/([^\s*]+)(?:\*(\d+))?$/.exec(line)
      if (match === null) {
        if (!reportedLadderTexts.has(text)) {
          reportedLadderTexts.add(text)
          logger.warn(`agent scheduler: ignoring malformed ladder line "${line}" (want provider/model or provider/model*limit)`)
        }
        continue
      }
      const limit = match[3] === undefined ? undefined : Number(match[3])
      rungs.push({ provider: match[1], model: match[2], ...limit !== undefined && limit > 0 ? { limit } : {} })
    }
    return { ...config, schedulerLadder: rungs }
  }

  // ---- subagent model scheduler -------------------------------------------
  //
  // WHAT THE HOST DOES NOT OFFER. dsh-tool-subagent reads
  // `provider.agentRouteDefaults` once inside its own `mount()` and freezes the
  // value into the tool closure, so a getter on that face answers the first
  // delegation only. `allowedModels` is a membership check, not an ordering,
  // and nothing in the Host counts how many children already run on a route.
  //
  // THE SEAM. The Host's tool pipeline AWAITS the `tools/pre-execute`
  // waterfall before dispatching any call (dsh-tools/lib/pipeline.js). A
  // `subagent` call already carries `provider`/`model`, and the Host
  // authorizes them against the Session's `subagent/model-selection-policy`.
  // So the ladder is expressed as: pick a rung, hold the call while every
  // capped rung is full, then stamp the chosen route onto the call's
  // arguments. No Host patch, no monkey-patching another plugin.
  //
  // A held call parks its own batch position: the Host's pool awaits
  // `prepare` in fill order, which is exactly what makes a cap trustworthy
  // (the `subagent` tool is declared concurrency-safe, so without the hold
  // every parallel call would pass the cap check before any child started).
  //
  // FAIL-OPEN. Everything this plugin cannot prove — no ladder, no Session
  // policy, a rung outside that policy, an unwritable argument object — falls
  // through to `next()`, and the Host routes the delegation as it always did.
  let scheduler = null
  let readSchedulerState = null
  /** A reservation this old is flagged; its slot is kept (see sweep). */
  const STALE_AFTER_MS = 30 * 60_000
  const RE_DRAIN_MS = 2_000

  ctx.inject(['subagents'], (scoped) => {
    if (scoped.get('subagents') === undefined) {
      logger.warn('agent scheduler: subagent registry unavailable; dispatch keeps the Host routing')
      return
    }
    scheduler = createScheduler(() => parseLadderConfig(readPluginConfig()))

    /** Reservations this plugin took and has not matched to a running child. */
    const pending = []
    /** Children this plugin routed, keyed by the Host's runId. */
    const counted = new Map()
    /** One policy read per Session: the Host's deprecation warning must not
     * land on every delegation, and the policy is append-once. */
    const policyCache = new WeakMap()
    let sweptAt = 0

    /**
     * The routes the Host will authorize for this Session.
     * @returns the allowlist, or undefined when the Session recorded none —
     *   which restricts explicit selection to the parent route, so stamping
     *   anything here would fail the delegation. Fail open instead.
     */
    const allowedRoutes = (session) => {
      if (session === undefined || session === null) return undefined
      if (policyCache.has(session)) return policyCache.get(session)
      let routes
      try {
        routes = ctx.get('sessionProjections')?.stateOf?.(session, 'subagentModelSelectionPolicy')
      } catch {
        routes = undefined
      }
      const value = Array.isArray(routes)
        ? routes.map((route) => ({ provider: route.provider, model: route.model }))
        : undefined
      policyCache.set(session, value)
      return value
    }

    /**
     * Flag reservations whose child has not announced itself. The slot is NOT
     * handed back: a reservation this old usually belongs to a child that is
     * running (slow start, cold resume, a route the plugin could not read), and
     * releasing it would let the rung take one more child than its cap. The
     * flag is published on the state face so the operator can see that the
     * count is uncertain.
     */
    const sweep = () => {
      const nowMs = Date.now()
      if (nowMs - sweptAt < 60_000) return
      sweptAt = nowMs
      for (const entry of pending) {
        if (entry.stale !== true && nowMs - entry.at >= STALE_AFTER_MS) entry.stale = true
      }
    }

    /** A call that failed before any child started must give its slot back. */
    const releasePending = (exec) => {
      const index = pending.findIndex((entry) => entry.exec === exec)
      if (index < 0) return
      const [entry] = pending.splice(index, 1)
      scheduler?.release(entry.route)
    }

    /**
     * Decide one delegation's route and stamp it on the call. The pipeline
     * waits for this hook, so a closed-and-full ladder parks the call here
     * instead of starting a child that would overshoot its cap.
     */
    const onPreExecute = async (exec, next) => {
      // Housekeeping first, before any early return: a closed ladder must not sit
      // on stale reservations only because the next call was not a delegation.
      sweep()
      // Only the subagent tool is scheduled. subagent_fork continues the
      // parent's conversation on its provider and carries no route fields:
      // re-routing it would throw away the inherited prefix for nothing.
      if (exec?.name !== 'subagent') return next()
      if (readPluginConfig().schedulerEnabled === false) return next()
      // A deployment that did not turn on subagent model selection does not
      // declare these fields on the tool. Stamping them would be stripped or
      // rejected, so the ladder stays out of a face it cannot drive.
      const fields = ctx.get('tools')?.executable?.('subagent', exec.agent, exec.toolSet)?.parameters?.properties
      if (fields === undefined || fields.provider === undefined || fields.model === undefined) return next()
      const rungs = scheduler === null ? [] : scheduler.ladder()
      if (rungs.length === 0) return next()
      const allowed = allowedRoutes(exec.agent?.session)
      if (allowed === undefined) return next()
      const request = exec.arguments
      if (request === undefined || request === null) return next()
      const eligible = eligibleRungs(rungs, allowed, request)
      if (eligible.length === 0) return next()
      // A child that delegates holds a slot its own grandchild would have to
      // wait for: with every rung capped that is a deadlock nobody can break.
      // Nested calls therefore take the first eligible rung without queueing.
      const nested = exec.agent?.session?.header?.origin === 'subagent'
      // The parent is parked inside its own tool call while it holds, so it
      // cannot ask the state tool; this line is what makes the pause visible
      // in the session it belongs to.
      if (!nested && eligible.length > 0 && scheduler.pick(eligible) === undefined) {
        recordPick(exec.agent?.session, undefined, undefined, 'held', {
          waitingOn: eligible.map((rung) => rung.provider + '/' + rung.model),
          description: String(request.description ?? '').slice(0, 80),
        })
      }
      const route = nested
        ? (eligible[0] === undefined ? undefined : { provider: eligible[0].provider, model: eligible[0].model, unqueued: true })
        : await scheduler.acquire(String(request.description ?? '').slice(0, 80), eligible, exec.signal)
      if (route === undefined) return next()
      if (route.failOpen === true) {
        // The hold's ceiling released this call: the Host routes it and the cap no
        // longer applies. Say so, or the state face reports "full" while a child
        // runs past the cap.
        recordPick(exec.agent?.session, undefined, undefined, 'fail-open', { description: String(request.description ?? '').slice(0, 80) })
        return next()
      }
      if (route.unqueued === true) scheduler.take({ provider: route.provider, model: route.model })
      try {
        exec.arguments = { ...request, provider: route.provider, model: route.model }
      } catch (error) {
        // A Host that freezes the execution before policy runs: prefer the old
        // routing over refusing work, and leave a trace instead of failing shut.
        scheduler?.release(route)
        logger.warn(`agent scheduler: could not stamp the chosen route on the call: ${String(error)}`)
        return next()
      }
      // The Host's start event names the parent by id (`parentSessionId`), so the
      // reservation is keyed the same way; a Session object would never compare equal.
      pending.push({ route, exec, at: Date.now(), session: exec.agent?.session, parentId: exec.agent?.session?.header?.id, stale: false })
      return next()
    }

    const onPostExecute = (exec, result, next) => {
      if (exec?.name === 'subagent' && result?.isError === true) releasePending(exec)
      return next()
    }

    /**
     * Best-effort effective route of a live child. The Host documents
     * ctx.agents.get(info.id) as resolvable during the start notification; a
     * non-local run has no answer.
     */
    // The Host's start event names the parent by id, so a record is written to
    // the Session that id belongs to; without a lookup face the line is skipped.
    const sessionById = (id) => {
      if (id === undefined || id === null) return undefined
      return ctx.get('agents')?.get?.(id)?.session
    }
    const routeOfChild = (id) => {      const agent = ctx.get('agents')?.get?.(id)
      const route = agent?.model?.current?.()
      return route === undefined || route === null ? undefined : { provider: route.provider, model: route.model }
    }

    /** Everything the operator and the parent agent can observe. */
    readSchedulerState = () => ({
      ...(scheduler?.inspect?.() ?? { enabled: false, ladder: [], held: [], admitsMore: true }),
      stale: pending.filter((entry) => entry.stale === true).length,
    })

    let appendRecord = null
    try { appendRecord = hostRequire('@deepseek-ai/dsh-session')?.appendPluginRecord ?? null } catch (error) { appendRecord = null }
    /**
     * One durable line per started child: which rung it actually runs on. The
     * Host's own tool/call record is written before this plugin stamps the
     * route, so without this the session log could not tell.
     */
    const recordPick = (session, runId, route, via, extra) => {
      if (appendRecord === null || session === undefined || session === null) return
      if (via !== 'held' && via !== 'fail-open' && (route === undefined || route === null)) return
      // A hold has no run id yet; the Host refuses a record whose payload carries
      // an undefined, so the field is left out rather than set to one.
      // A hold names no rung yet — the call gets whichever opens first — so it
      // carries the rungs it is waiting on, not one misleading route.
      const data = { ...(runId === undefined ? {} : { runId }), ...(route === undefined ? {} : { provider: route.provider, model: route.model }), via, ...(extra ?? {}) }
      try { appendRecord(session, via === 'held' ? 'plugin:agent-scheduler/held' : via === 'fail-open' ? 'plugin:agent-scheduler/fail-open' : 'plugin:agent-scheduler/pick', data) }
      catch (error) { logger.warn('agent scheduler: could not record the pick: ' + String(error)) }
    }

    scoped.on('tools/pre-execute', onPreExecute)
    scoped.on('tools/post-execute', onPostExecute)

    // A downstream pre-execute listener or a guard that THROWS sends the call
    // down `final-result`, which never passes through post-execute, so the
    // reservation would stay taken for the rest of the process. The result
    // observation is the one channel every finished call goes through, so a
    // body that never started gives its slot back there.
    scoped.on('tools/result', (exec, result) => {
      if (exec?.name !== 'subagent' || result?.isError !== true || scheduler === null) return
      // Only a reservation whose body never started is given back here: a
      // reservation still in `pending` is by definition one no child claimed.
      releasePending(exec)
    })

    scoped.on('subagent/start', (info) => {
      if (scheduler === null || info === undefined || info === null) return
      const live = routeOfChild(info.id)
      // A child whose route is readable is counted on THAT route, whoever
      // routed it. Only when the route cannot be read at all is the oldest
      // reservation consumed (the Host starts children in call order): matching
      // a readable child against just any reservation would bill it to a rung
      // it does not run on and leave the real one counted twice.
      if (live === undefined) {
        // A child whose route cannot be read is paired with a reservation of its
        // OWN parent, never with whichever one is oldest: the oldest may belong to
        // another session, and taking it would bill this child to a rung it does
        // not run on and leave the real reservation counted twice.
        const index = info.parentSessionId === undefined ? -1
          : pending.findIndex((entry) => entry.parentId === info.parentSessionId)
        const entry = index < 0 ? undefined : pending.splice(index, 1)[0]
        // Nothing reserved and nothing readable: there is no slot to pair, and the
        // Host's own record of this child is all the trace there is.
        if (entry === undefined) return
        counted.set(info.runId, entry.route)
        recordPick(entry.session, info.runId, entry.route, 'ladder-unverified')
        return
      }
      // Match on the reserving session too: two sessions can delegate on the same
      // rung and start their children in either order, and the record would land
      // in the wrong session's log.
      const index = pending.findIndex((entry) => entry.route.provider === live.provider && entry.route.model === live.model
        && (entry.parentId === undefined || info.parentSessionId === undefined || entry.parentId === info.parentSessionId))
      if (index >= 0) {
        const [entry] = pending.splice(index, 1)
        // The record goes to the reserving Session; the Host's payload only names it by id.
        recordPick(entry.session ?? sessionById(info.parentSessionId), info.runId, live, 'ladder')
      } else {
        // A child this plugin did not route still occupies its rung.
        scheduler.take(live)
        recordPick(sessionById(info.parentSessionId), info.runId, live, 'caller')
      }
      counted.set(info.runId, live)
    })

    scoped.on('subagent/end', (info) => {
      const route = counted.get(info?.runId)
      if (route === undefined) return
      counted.delete(info.runId)
      scheduler?.release(route)
    })

    // An operator raising a cap expects the parked call to move: re-evaluate the
    // waiters against the new ladder, still bounded by the rungs they were admitted under.
    // An operator raising a cap expects the parked call to move. The Host has no
    // config-change event a plugin can hear, so the waiters are re-evaluated on a
    // timer, still bounded by the rungs they were admitted under.
    const reDrain = setInterval(() => {
      try { scheduler?.reDrain?.() } catch (error) { logger.warn(`agent scheduler: re-drain failed: ${String(error)}`) }
    }, RE_DRAIN_MS)
    reDrain.unref?.()

    return () => {
      try { scheduler?.dispose?.() } catch (error) { logger.warn(`agent scheduler: dispose failed: ${String(error)}`) }
      // Nothing may reference a retired scheduler from a still-settling call.
      clearInterval(reDrain)
      scheduler = null
      pending.length = 0
      counted.clear()
      readSchedulerState = null
    }
  }, 'agent-scheduler.engine')

  // The parent agent's own window on the ladder. A route under the plugin
  // prefix sits behind the Host's request fence, so a model could only reach
  // it through a shell: a read-only tool is the path it can actually take.
  ctx.inject(['tools'], (scoped) => {
    const tools = scoped.get('tools')
    if (tools === undefined || tools === null || typeof tools.register !== 'function') {
      logger.warn('agent scheduler: no tool registry face; the hold state stays unreadable to the parent agent')
      return
    }
    // The registration is owned by this injected fiber: an unowned tool outlives
    // the plugin and the next apply() throws "already registered".
    const unregister = tools.register({
      name: 'agent_scheduler_state',
      description: 'Read the subagent model ladder: every rung with its cap (0 means unlimited) and the children running on it, the delegations held until a slot frees and how long each has waited, and whether the ladder admits more. Call this when a subagent delegation seems to be waiting or you need to say which model a child runs on.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          // The Host validates a JSON-schema subset: `required` is an array on an
          // object node and is not allowed anywhere else.
          required: ['enabled', 'admitsMore', 'stale', 'ladder', 'held'],
          properties: {
            enabled: { type: 'boolean' },
            admitsMore: { type: 'boolean' },
            stale: { type: 'number' },
            ladder: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['provider', 'model', 'limit', 'live'],
                properties: {
                  provider: { type: 'string' },
                  model: { type: 'string' },
                  limit: { type: 'number' },
                  live: { type: 'number' },
                },
              },
            },
            held: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['description', 'waitedMs'],
                properties: { description: { type: 'string' }, waitedMs: { type: 'number' } },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: 'Subagent ladder ' + (value.enabled ? 'enabled' : 'disabled') + '; ' + (value.admitsMore ? 'admits more.' : 'full.')
            + value.ladder.map((rung) => ' ' + rung.provider + '/' + rung.model + ' ' + rung.live + ' running'
              + (rung.limit > 0 ? ' of ' + rung.limit : ' (unlimited)') + '.').join('')
            + (value.held.length === 0 ? ' Nothing is held.' : ' Held: ' + value.held.map((entry) => '"' + entry.description + '" for ' + Math.round(entry.waitedMs / 1000) + 's').join('; ') + '.')
            + (value.stale > 0 ? ' ' + value.stale + ' reservation(s) could not be matched to a child; the counts may be off.' : ''),
        }],
      },
      isConcurrencySafe: () => true,
      execute() {
        const state = readSchedulerState?.()
        if (state === undefined || state === null) throw new Error('the subagent scheduler is not running')
        return {
          enabled: state.enabled === true,
          admitsMore: state.admitsMore === true,
          stale: state.stale ?? 0,
          ladder: state.ladder.map((rung) => ({ provider: rung.provider, model: rung.model, limit: rung.limit ?? 0, live: rung.live })),
          held: state.held.map((entry) => ({ description: entry.description, waitedMs: entry.waitedMs })),
        }
      },
    })
    return () => { try { unregister?.() } catch (error) { logger.warn(`agent scheduler: could not unregister the state tool: ${String(error)}`) } }
  }, 'agent-scheduler.tool')

  ctx.inject(['webServer'], (scoped) => {
    const webServer = scoped.get('webServer')
    const handler = async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://x')
        const route = subRoute(url.pathname)

        // Routes registered on the raw web server would otherwise reach the
        // network with no authentication at all — and these restart the process
        // and rewrite the profile's provider directory. Gate every route with
        // the exact fence and browser-auth the host's own gateway applies.
        const connection = ctx.get('connection')
        if (typeof connection?.requestRejection === 'function') {
          const rejection = connection.requestRejection(req)
          if (rejection !== undefined) {
            res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
            res.end(rejection === 403 ? 'forbidden' : 'unauthorized')
            return
          }
        } else {
          logger.warn('connection service unavailable: plugin routes are unauthenticated')
        }

        if (req.method === 'POST' && route === '/restart') {
          if (toggleValue(config.restartEnabled) === false) {
            res.writeHead(404, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'restart disabled by config' }))
            return
          }
          // The response is flushed first, then the process exits —
          // systemd Restart=always brings dsh back within seconds.
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true }))
          setTimeout(() => { process.exit(0) }, 300)
          return
        }

        // Read-only engine state for the client lane editor. Same fence as
        // every other route (requestRejection above), so it cannot leak plan
        // or routing facts to an unauthenticated peer.
        // The lane editor's picker. Served from here rather than through the
        // client's `remote.session` face because the host already owns the LLM
        // runtime, and the client face is one more thing that can be missing
        // or still connecting when the page opens.
        if (req.method === 'GET' && route === '/conversation-mode/models') {
          const reply = (payload) => {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(payload))
          }
          try {
            const llm = ctx.get('llm')
            if (llm === undefined || llm === null
              || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
              reply({ ok: false, reason: 'no-llm-face', groups: [] })
              return
            }
            const list = await llm.listProviders()
            const providers = Array.isArray(list) ? list : (list?.providers ?? [])
            const groups = []
            for (const entry of providers) {
              // `listProviders()` yields LlmProviderInfo: `{ id, name }`.
              const id = typeof entry === 'string' ? entry : entry?.id
              if (typeof id !== 'string' || id.length === 0) continue
              let models = []
              try {
                const raw = await llm.listModels(id)
                const arr = Array.isArray(raw) ? raw : (raw?.models ?? [])
                models = arr.map((model) => {
                  const mid = typeof model === 'string' ? model : model?.id ?? model?.model
                  const name = typeof model === 'string' ? model : model?.name ?? model?.displayName ?? mid
                  return typeof mid === 'string' && mid.length > 0 ? { id: mid, name: String(name) } : null
                }).filter((model) => model !== null)
              } catch (error) {
                logger.warn(`conversation mode: listModels(${id}) failed: ${String(error)}`)
              }
              if (models.length === 0) continue
              groups.push({
                id,
                name: typeof entry === 'object' && typeof entry?.name === 'string' ? entry.name : id,
                models,
              })
            }
            reply({ ok: true, groups })
          } catch (error) {
            reply({ ok: false, reason: String(error), groups: [] })
          }
          return
        }

        // Run the policy over sessions that are already stuck. The rule itself
        // is whatever the settings say, so this never invents a third mode.
        if (req.method === 'POST' && route === '/conversation-mode/wake-all') {
          const reply = (payload) => {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(payload))
          }
          try {
            if (engine === null || typeof engine.wakeAllAbnormal !== 'function') {
              reply({ ok: false, reason: 'engine-unavailable' })
              return
            }
            reply({ ok: true, summary: await engine.wakeAllAbnormal() })
          } catch (error) {
            reply({ ok: false, reason: String(error) })
          }
          return
        }

        // Return ONE batch of demoted conversations to their original model,
        // on demand. Deliberately its own route, and its own button: the wake
        // pass above resumes stuck/waiting turns, this one only un-demotes.
        // A reader who clicks the wrong one would otherwise send a "continue"
        // into conversations that were already working.
        if (req.method === 'POST' && route === '/conversation-mode/restore-batch') {
          const reply = (payload) => {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(payload))
          }
          try {
            if (engine === null || typeof engine.restoreNow !== 'function') {
              reply({ ok: false, reason: 'engine-unavailable', restored: 0 })
              return
            }
            reply(await engine.restoreNow())
          } catch (error) {
            reply({ ok: false, reason: String(error), restored: 0 })
          }
          return
        }

        if (req.method === 'GET' && route === '/conversation-mode/sessions') {
          // Same envelope as every sibling: a throw must answer a body, not
          // an empty response (an unhandled rejection here is what the
          // operator saw as an empty list).
          try {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(engine?.sessionList
              ? await engine.sessionList()
              : { ok: false, reason: 'engine-unavailable', sessions: [] }))
          } catch (error) {
            res.end(JSON.stringify({ ok: false, reason: String(error).slice(0, 120), sessions: [] }))
          }
          return
        }

        // Wake EVERY idle conversation in one bounded batch (the "wake
        // everything" button). The optional body carries `unarchive`: the
        // Host refuses every turn of an archived conversation, so waking one
        // without lifting that gate writes a `blocked` turn and nothing else.
        if (req.method === 'POST' && route === '/conversation-mode/revive-all') {
          let body = ''
          req.on('data', (chunk) => { body += chunk })
          req.on('end', async () => {
            const reply = (payload) => {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify(payload))
            }
            let request = {}
            try { request = JSON.parse(body || '{}') ?? {} } catch { request = {} }
            try {
              reply(engine?.reviveAll
                ? await engine.reviveAll({ unarchive: request?.unarchive === true })
                : { ok: false, reason: 'engine-unavailable', results: [] })
            } catch (error) {
              reply({ ok: false, reason: String(error).slice(0, 120), results: [] })
            }
          })
          return
        }

        if (req.method === 'POST' && route === '/conversation-mode/revive') {
          let body = ''
          req.on('data', (chunk) => { body += chunk })
          req.on('end', async () => {
            const reply = (payload) => {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify(payload))
            }
            try {
              const request = JSON.parse(body || '[]')
              const ids = Array.isArray(request) ? request : request?.ids ?? []
              reply(engine?.reviveByIds
                ? await engine.reviveByIds(ids, { unarchive: Array.isArray(request) ? false : request?.unarchive === true })
                : { ok: false, reason: 'engine-unavailable', results: [] })
            } catch (error) {
              reply({ ok: false, reason: String(error).slice(0, 120), results: [] })
            }
          })
          return
        }

        if (req.method === 'GET' && route === '/conversation-mode/state') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(engine?.inspect?.() ?? { enabled: false, mode: 'fallback', lane: [], waiting: [], demoted: [] }))
          return
        }

        // Hot archive: registry-driven, no stop window. Body {sessionId} or {ids:[...]}.
        if (req.method === 'POST' && route === '/conversation-mode/archive') {
          let body = ''
          req.on('data', (chunk) => { body += chunk })
          req.on('end', async () => {
            const reply = (payload) => {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify(payload))
            }
            try {
              const request = JSON.parse(body || '{}') ?? {}
              const ids = Array.isArray(request) ? request : Array.isArray(request?.ids) ? request.ids : (request?.sessionId ? [request.sessionId] : [])
              if (ids.length === 0) { reply({ ok: false, reason: 'ids or sessionId is required' }); return }
              reply(engine?.archiveSessions
                ? await engine.archiveSessions(ids)
                : { ok: false, reason: 'engine-unavailable', results: [] })
            } catch (error) {
              reply({ ok: false, reason: String(error).slice(0, 120), results: [] })
            }
          })
          return
        }

        // Hot unarchive: the reverse. Body {sessionId} or {ids:[...]}.
        if (req.method === 'POST' && route === '/conversation-mode/unarchive') {
          let body = ''
          req.on('data', (chunk) => { body += chunk })
          req.on('end', async () => {
            const reply = (payload) => {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify(payload))
            }
            try {
              const request = JSON.parse(body || '{}') ?? {}
              const ids = Array.isArray(request) ? request : Array.isArray(request?.ids) ? request.ids : (request?.sessionId ? [request.sessionId] : [])
              if (ids.length === 0) { reply({ ok: false, reason: 'ids or sessionId is required' }); return }
              reply(engine?.unarchiveSessions
                ? await engine.unarchiveSessions(ids)
                : { ok: false, reason: 'engine-unavailable', results: [] })
            } catch (error) {
              reply({ ok: false, reason: String(error).slice(0, 120), results: [] })
            }
          })
          return
        }

        // Hot rename through the host's session-title service. Body {sessionId, title}.
        if (req.method === 'POST' && route === '/conversation-mode/rename') {
          let body = ''
          req.on('data', (chunk) => { body += chunk })
          req.on('end', async () => {
            const reply = (payload) => {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify(payload))
            }
            try {
              const request = JSON.parse(body || '{}') ?? {}
              if (!request?.sessionId || !request?.title) {
                reply({ ok: false, reason: 'sessionId and title are required' })
                return
              }
              reply(engine?.renameSession
                ? await engine.renameSession(request.sessionId, request.title)
                : { ok: false, reason: 'engine-unavailable' })
            } catch (error) {
              reply({ ok: false, reason: String(error).slice(0, 120) })
            }
          })
          return
        }

        // Brief injection into an attached conversation. Body {sessionId, text}.
        if (req.method === 'POST' && route === '/conversation-mode/brief') {
          let body = ''
          req.on('data', (chunk) => { body += chunk })
          req.on('end', async () => {
            const reply = (payload) => {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify(payload))
            }
            try {
              const request = JSON.parse(body || '{}') ?? {}
              if (!request?.sessionId || typeof request?.text !== 'string') {
                reply({ ok: false, reason: 'sessionId and text are required' })
                return
              }
              reply(engine?.injectBrief
                ? await engine.injectBrief(request.sessionId, request.text)
                : { ok: false, reason: 'engine-unavailable' })
            } catch (error) {
              reply({ ok: false, reason: String(error).slice(0, 120) })
            }
          })
          return
        }

        // Scheduler state: the ladder, live counts per rung, and the hold queue.
        // The parent agent reads this to answer "what of mine is waiting".
        if (req.method === 'GET' && route === '/agent-scheduler/state') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(readSchedulerState?.() ?? { enabled: false, ladder: [], held: [], stale: 0, admitsMore: true, reason: 'scheduler-unavailable' }))
          return
        }

        if (req.method === 'GET' && route === '/ping') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: true }))
          return
        }

        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
    }

    // Both prefixes, one handler: see LEGACY_ROUTE_PREFIX. Keep the
    // registrations' disposers: a host-module reload disposes this fiber and
    // re-applies the plugin, and the web server rejects a duplicate prefix
    // route, so the routes must leave the table with the fiber.
    const disposers = []
    try {
      for (const prefix of [ROUTE_PREFIX, LEGACY_ROUTE_PREFIX]) {
        disposers.push(webServer.register({ kind: 'prefix', path: prefix, handler }))
      }
    } finally {
      scoped.effect(() => () => {
        for (const dispose of disposers) {
          try { dispose() } catch {}
        }
      })
    }
    logger.info(`routes ready under ${ROUTE_PREFIX}`)
  })
}
