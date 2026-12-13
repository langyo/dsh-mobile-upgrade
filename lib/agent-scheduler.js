/**
 * Subagent model scheduler: an ordered priority ladder with per-route
 * concurrency caps.
 *
 * WHY THIS EXISTS. The Host picks a child route from, in order: the tool
 * call's own provider/model, the Session's `allowedModels` allowlist, the
 * provider's `agentRouteDefaults`, the tool config's `agentOptions`, and
 * finally the parent's route. `allowedModels` is a MEMBERSHIP check, not an
 * ordering, and nothing in the Host counts how many children already run on a
 * route — so "prefer the cheap model, spill to the others when it is busy"
 * cannot be expressed with the shipped knobs.
 *
 * THE SEAM. The Host's tool pipeline AWAITS the `tools/pre-execute` waterfall
 * before dispatching any call (dsh-tools/lib/pipeline.js), and the `subagent`
 * tool already carries `provider`/`model` per call, authorized against the
 * Session's `subagent/model-selection-policy` route list. That waterfall is
 * where this module's answer is stamped onto the call, which makes the decision
 * per-dispatch without patching the Host.
 *
 * NOT THE SEAM: `provider.agentRouteDefaults`. dsh-tool-subagent reads that
 * face once inside its own `mount()` and freezes the value into the tool
 * closure, so a getter there answers the first delegation only.
 *
 * HOLDING IS BATCH-BLOCKING, BY DESIGN. The Host's pool awaits `prepare` in
 * fill order, so a held delegation also holds the calls queued behind it in the
 * same step. That is what makes a cap trustworthy: `subagent` is declared
 * concurrency-safe, so without the hold every parallel call would pass the cap
 * check before any child starts. The default ladder ends with an uncapped rung,
 * so holding only happens when the operator caps EVERY rung.
 *
 * CANCELLATION. A held call is parked inside the Host's own tool pipeline, so
 * it must answer its call signal: an aborted call leaves the queue and is
 * answered with no route, and the Host reports it as cancelled.
 *
 * THE RULE (operator's). Spill DOWN the ladder when a rung is full; the last
 * rung is unlimited unless explicitly capped, which is what makes the ladder
 * terminate. When every capped rung is full the delegation is HELD: the child
 * is not started, the hold is reported on the state face so the parent can see
 * what is waiting, and it is released in priority order when capacity frees.
 *
 * @module dsh-mobile-upgrade/agent-scheduler
 */

/** An empty, shared ladder: callers never mutate what they get back. */
const EMPTY_LADDER = Object.freeze([])

/**
 * The rungs one delegation may use: ladder order, limited to the routes the
 * Session's `subagent/model-selection-policy` authorizes.
 *
 * The ladder is a PREFERENCE; the policy is AUTHORIZATION. A rung the policy
 * does not list would be rejected by the Host at preflight, so picking one
 * would turn "no capacity on the cheap model" into "the delegation failed".
 *
 * @param rungs - configured ladder, highest priority first.
 * @param allowed - exact routes the Session authorizes, or undefined when it
 *   recorded none (which limits explicit selection to the parent route).
 * @param request - the tool call's own arguments.
 * @returns the eligible rungs, in ladder order; empty means "do not stamp".
 */
export function eligibleRungs(rungs, allowed, request) {
  if (!Array.isArray(rungs) || rungs.length === 0) return []
  if (!Array.isArray(allowed) || allowed.length === 0) return []
  // An explicit request is the caller's own choice. Whether it is authorized is
  // the Host's check; overriding it here would be this plugin deciding for the
  // model instead of scheduling for it.
  if (request?.provider !== undefined || request?.model !== undefined) return []
  return rungs.filter((rung) => allowed.some((route) => route.provider === rung.provider && route.model === rung.model))
}

/**
 * Build one scheduler over a config reader.
 *
 * @param readConfig - returns the plugin config; `schedulerLadder` is the
 *   ordered list of `{provider, model, limit?}` rungs.
 * @param now - injectable clock (tests drive it; production uses Date.now).
 */
export function createScheduler(readConfig, now = () => Date.now()) {
  /** @type {Map<string, number>} live children per route key. */
  const live = new Map()
  /** @type {{description: string, since: number, resolve: (route: object) => void}[]} */
  /** How long a call may wait before it fails open instead of stalling its batch. */
  const HOLD_CEILING_MS = 120_000
  const held = []

  const routeKey = (route) => `${route.provider}/${route.model}`

  /** The configured ladder, normalized: a non-positive or absent limit means unlimited. */
  function ladder() {
    let entries
    try { entries = readConfig()?.schedulerLadder } catch (error) { return EMPTY_LADDER }
    if (!Array.isArray(entries)) return EMPTY_LADDER
    const rungs = []
    for (const entry of entries) {
      // A hand-edited config is data, not code: one bad row must not throw out
      // of the pre-execute hook and fail every delegation.
      if (!entry || typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
      if (entry.provider === '' || entry.model === '') continue
      rungs.push({
        provider: entry.provider,
        model: entry.model,
        limit: typeof entry.limit === 'number' && entry.limit > 0 ? Math.floor(entry.limit) : undefined,
      })
    }
    return rungs
  }

  const countOn = (key) => live.get(key) ?? 0

  /**
   * First rung with room, in ladder order.
   * @returns the rung, or undefined when every rung is capped and full.
   */
  function pick(rungs = ladder()) {
    for (const rung of rungs) {
      if (rung.limit === undefined) return rung
      if (countOn(routeKey(rung)) < rung.limit) return rung
    }
    return undefined
  }

  /**
   * How many children a CLOSED ladder would still admit right now. A closed
   * ladder is one whose last rung carries an explicit limit; an open one can
   * always admit (its last rung is unlimited).
   */
  function admitsMore(rungs = ladder()) {
    if (rungs.length === 0) return true
    if (rungs[rungs.length - 1].limit === undefined) return true
    return pick(rungs) !== undefined
  }

  function take(route) {
    const key = routeKey(route)
    live.set(key, countOn(key) + 1)
  }

  /**
   * Release one slot. Idempotent per key against a lost count: a key at zero
   * stays absent rather than going negative (a double release must not hand out
   * a phantom slot).
   */
  function release(route) {
    const key = routeKey(route)
    const next = countOn(key) - 1
    if (next <= 0) live.delete(key)
    else live.set(key, next)
    drain()
  }

  /**
   * Hand waiting delegations the next rung with room, in arrival order.
   * Each waiter keeps the rung list it was admitted under, so an operator
   * narrowing the ladder never hands a held call a route it was excluded from.
   */
  function drain() {
    // The waiters are re-read against the ladder as it is now: an operator who
    // raised a cap expects a parked call to move. Each waiter's own admission
    // still decides which routes it may take, so a narrowed ladder hands out
    // nothing it no longer allows.
    const now = ladder()
    const currentFor = (entry) => entry.rungs
      .map((admitted) => now.find((rung) => rung.provider === admitted.provider && rung.model === admitted.model))
      .filter((rung) => rung !== undefined)
    for (let index = 0; index < held.length; index++) {
      const entry = held[index]
      const reachable = currentFor(entry)
      if (reachable.length === 0) {
        // Every rung this call was admitted under is gone from the ladder: no
        // future slot can ever satisfy it, so hand it back to the Host instead
        // of stranding the turn.
        settle(entry, undefined)
        index -= 1
        continue
      }
      const rung = pick(reachable)
      if (rung === undefined) continue
      const route = { provider: rung.provider, model: rung.model }
      take(route)
      settle(entry, route)
      index -= 1
    }
  }

  /**
   * Reserve the next available slot, waiting if the ladder is closed and full.
   * @returns the granted route.
   */
  function acquire(description, rungs = ladder(), signal) {
    const rung = pick(rungs)
    if (rung !== undefined) {
      const route = { provider: rung.provider, model: rung.model }
      take(route)
      return Promise.resolve(route)
    }
    if (rungs.length === 0) {
      // No ladder configured: the scheduler is not in the path, but a caller
      // that reached here still needs an answer rather than a hang.
      return Promise.resolve(undefined)
    }
    return new Promise((resolve) => {
      const entry = { description: String(description ?? '').slice(0, 120), since: now(), rungs, resolve, signal: undefined, onAbort: undefined, timer: undefined }
      held.push(entry)
      // The Host awaits the whole tool group, so a sibling that fails cannot give
      // its slot back while this call is parked: an unbounded hold is a deadlock
      // nobody but Stop can break. After the ceiling the call fails OPEN — the
      // Host's own route — instead of stalling the turn forever.
      const timer = setTimeout(() => {
        try {
          if (held.indexOf(entry) < 0) return
          // Released past the cap, not "no route": the caller must be able to say so.
          settle(entry, { provider: undefined, model: undefined, failOpen: true })
        } catch (error) { void error }
      }, HOLD_CEILING_MS)
      if (timer !== null && timer !== undefined && typeof timer.unref === 'function') timer.unref()
      entry.timer = timer
      // A held call must still answer the operator's Stop. The Host awaits this
      // answer inside its tool pipeline, so a hold that ignored its signal
      // would park the whole turn until the process restarted.
      if (signal !== undefined && signal !== null) {
        if (signal.aborted === true) { settle(entry, undefined); return }
        entry.signal = signal
        entry.onAbort = () => { settle(entry, undefined) }
        try { signal.addEventListener('abort', entry.onAbort, { once: true }) }
        catch (error) { entry.onAbort = undefined }
      }
    })
  }

  /**
   * Take a held entry out of the queue and answer it, exactly once. A grant
   * and a cancellation can race; whichever gets there first wins.
   */
  function settle(entry, route) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    const at = held.indexOf(entry)
    if (at === -1) return
    held.splice(at, 1)
    if (entry.onAbort !== undefined) {
      try { entry.signal.removeEventListener('abort', entry.onAbort) } catch (error) {}
      entry.onAbort = undefined
    }
    entry.resolve(route)
  }

  /**
   * Answers the rung the ladder would grant now, or the last one when every
   * capped rung is full. It never blocks: only acquire() holds, and only
   * acquire() is used on the dispatch path.
   */
  function preview(rungs = ladder()) {
    const rung = pick(rungs)
    if (rung !== undefined) return { provider: rung.provider, model: rung.model }
    if (rungs.length === 0) return undefined
    const last = rungs[rungs.length - 1]
    return { provider: last.provider, model: last.model }
  }

  /** Everything the operator and the parent agent can observe. */
  function inspect() {
    return {
      enabled: readConfig()?.schedulerEnabled !== false,
      ladder: ladder().map((rung) => ({
        provider: rung.provider,
        model: rung.model,
        limit: rung.limit ?? null,
        live: countOn(routeKey(rung)),
      })),
      held: held.map((entry) => ({ description: entry.description, since: entry.since, waitedMs: now() - entry.since })),
      admitsMore: admitsMore(),
    }
  }

  function dispose() {
    // Held callers are released with no route so a retiring installation never
    // strands a delegation on a promise nobody will settle.
    for (const entry of [...held]) settle(entry, undefined)
    live.clear()
  }

  /**
   * Re-evaluate the waiters against the ladder as it is NOW: an operator who
   * raised a cap expects a parked call to move. A waiter is still only ever
   * granted a rung it was admitted under, so a ladder narrowed meanwhile never
   * hands out what it no longer allows.
   */
  function reDrain() {
    drain()
  }

  return { ladder, pick, take, release, acquire, preview, inspect, dispose, routeKey, admitsMore, reDrain, HOLD_CEILING_MS }
}
