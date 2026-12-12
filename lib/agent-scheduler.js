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
 * THE SEAM. `agentRouteDefaults` is read from the provider object on EVERY
 * delegation, so defining it as a getter gives a per-dispatch decision without
 * patching the Host: the getter measures live children per route and answers
 * the first rung with room.
 *
 * THE RULE (operator's). Spill DOWN the ladder when a rung is full; the last
 * rung is unlimited unless explicitly capped, which is what makes the ladder
 * terminate. When every capped rung is full the delegation is HELD: the child
 * is not started, the hold is reported on the state face so the parent can see
 * what is waiting, and it is released in priority order when capacity frees.
 *
 * @module dsh-mobile-upgrade/agent-scheduler
 */

/** Count of children currently running per `provider/model` key. */
const EMPTY_LADDER = Object.freeze([])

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
  const held = []

  const routeKey = (route) => `${route.provider}/${route.model}`

  /** The configured ladder, normalized: a non-positive or absent limit means unlimited. */
  function ladder() {
    const entries = readConfig()?.schedulerLadder
    if (!Array.isArray(entries)) return EMPTY_LADDER
    const rungs = []
    for (const entry of entries) {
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
  function pick() {
    for (const rung of ladder()) {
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
  function admitsMore() {
    const rungs = ladder()
    if (rungs.length === 0) return true
    if (rungs[rungs.length - 1].limit === undefined) return true
    return pick() !== undefined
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

  /** Hand waiting delegations the next rung with room, in arrival order. */
  function drain() {
    while (held.length > 0) {
      const rung = pick()
      if (rung === undefined) return
      const entry = held.shift()
      take(rung)
      entry.resolve({ provider: rung.provider, model: rung.model })
    }
  }

  /**
   * Reserve the next available slot, waiting if the ladder is closed and full.
   * @returns the granted route.
   */
  function acquire(description) {
    const rung = pick()
    if (rung !== undefined) {
      const route = { provider: rung.provider, model: rung.model }
      take(route)
      return Promise.resolve(route)
    }
    if (ladder().length === 0) {
      // No ladder configured: the scheduler is not in the path, but a caller
      // that reached here still needs an answer rather than a hang.
      return Promise.resolve(undefined)
    }
    return new Promise((resolve) => {
      held.push({ description: String(description ?? '').slice(0, 120), since: now(), resolve })
    })
  }

  /**
   * The dynamic `agentRouteDefaults` face, read once per delegation.
   *
   * It must answer SYNCHRONOUSLY, so it reports the rung the ladder would grant
   * now — or, when every capped rung is full, the LAST rung (the Host still
   * needs a route to build the child) while recording that this delegation has
   * no slot. `acquire` is what actually blocks; the getter only informs.
   */
  function preview() {
    const rung = pick()
    if (rung !== undefined) return { provider: rung.provider, model: rung.model }
    const rungs = ladder()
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
    for (const entry of held.splice(0)) entry.resolve(undefined)
    live.clear()
  }

  return { ladder, pick, take, release, acquire, preview, inspect, dispose, routeKey, admitsMore }
}
