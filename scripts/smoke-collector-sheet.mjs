#!/usr/bin/env node
/**
 * Deterministic render smoke for the narrow-header collector sheet.
 *
 * The plugin's client half is one browser bundle: it registers itself with the
 * Host's module loader and builds its sheet out of plain React elements. This
 * smoke runs the REAL bundle against two minimal fakes and renders that sheet,
 * so every assertion below is about elements the plugin actually produces:
 *
 *   - `react`: createElement / Fragment / useState / useMemo / useRef, with a
 *     re-render loop. Effects are RECORDED during render and only replayed
 *     where a test asks for them explicitly (runEffects) — the drawing
 *     assertions never depend on effects, and one replay proves the
 *     breadcrumb opens on its current end. Elements carry nominal
 *     scrollLeft/scrollWidth fields so DOM writes are observable, and a fake
 *     commit attaches props.ref objects to their elements after render.
 *
 *     Declared limits of this harness (behaviour they hide is covered by
 *     review-round probes, not by shipped assertions): a committed effect
 *     cannot be distinguished from a passive one (layout-vs-passive
 *     timing), and the scroll effect's re-pin depends on dep identity that
 *     replays do not surface. The force-path seat drain IS exercised
 *     end-to-end in section 9c (non-ancestor branch, error catalog, drain
 *     on switch).
 *   - the DOM: every node is a plain record with the members apply() writes.
 *     Nothing is laid out or painted, so geometry is asserted on the style
 *     objects the sheet emits — those are exactly what decides the drawing in
 *     a browser.
 *
 * What it pins:
 *   1. the subagent section is a DRAWN tree: a row's rail carries one cell per
 *      ancestor plus its own elbow; the elbow's vertical runs the full row when
 *      the row has a following sibling (neighbouring rows then form one
 *      continuous trunk) and stops at the row's centre on the last sibling
 *      (the trunk closes there); the stub reaches the status dot;
 *   2. a nested level inherits its ancestors' guide state — a branch whose
 *      parent has a following sibling draws the connecting vertical, one whose
 *      parent is the last sibling does not (that trunk already closed);
 *   3. the lineage is ONE breadcrumb: every ancestor is a crumb carrying its
 *      descendant count, the current session is the non-tappable current
 *      crumb, and tapping an ancestor opens that session.
 *
 * Dependency-free (node builtins only), like the rest of `npm run check`.
 */

import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0
function A(name, cond, extra) {
  if (!cond) { failures++; console.error('FAIL: ' + name + (extra !== undefined ? ' (' + extra + ')' : '')) }
  else console.log('ok: ' + name)
}

// ---- fake DOM ---------------------------------------------------------------

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag || '').toUpperCase()
    this.nodeType = 1
    this.children = []
    this.parentNode = null
    this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return '' } }
    this.dataset = {}
    this.attributes = Object.create(null)
    this.listeners = Object.create(null)
    this.textContent = ''
    this.className = ''
    this.title = ''
    this.type = ''
    this.disabled = false
    this.scrollTop = 0
    this.scrollLeft = 0
    this.scrollWidth = 0
    this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false } }
  }

  appendChild(child) {
    if (child) { child.parentNode = this; this.children.push(child) }
    return child
  }

  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child)
    const at = this.children.indexOf(ref)
    child.parentNode = this
    if (at < 0) this.children.push(child)
    else this.children.splice(at, 0, child)
    return child
  }

  removeChild(child) {
    const at = this.children.indexOf(child)
    if (at >= 0) this.children.splice(at, 1)
    return child
  }

  remove() { if (this.parentNode) this.parentNode.removeChild(this) }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return name in this.attributes ? this.attributes[name] : null }
  removeAttribute(name) { delete this.attributes[name] }
  addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn) }
  removeEventListener(type, fn) {
    const list = this.listeners[type]
    if (!list) return
    const at = list.indexOf(fn)
    if (at >= 0) list.splice(at, 1)
  }
  dispatch(type, event) { for (const fn of (this.listeners[type] || []).slice()) fn(event) }
  querySelector() { return null }
  querySelectorAll() { return [] }
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } }
  focus() {}
  contains() { return false }
}

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    clear: () => map.clear(),
  }
}

function fakeResponse() {
  const body = {}
  return Promise.resolve({
    ok: false, status: 0, headers: { get() { return null } },
    json: () => Promise.resolve(body), text: () => Promise.resolve(''),
  })
}

const fakeDocument = {
  hidden: false,
  activeElement: null,
  documentElement: new FakeNode('html'),
  head: new FakeNode('head'),
  body: new FakeNode('body'),
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
  addEventListener() {},
  removeEventListener() {},
  querySelector() { return null },
  querySelectorAll() { return [] },
  getElementById() { return null },
}

const fakeWindow = {
  localStorage: memoryStorage(),
  sessionStorage: memoryStorage(),
  innerWidth: 390,
  innerHeight: 844,
  document: fakeDocument,
  location: { href: 'http://127.0.0.1/', reload() {}, assign() {} },
  matchMedia: (query) => ({
    media: query,
    matches: /max-width:\s*1023px/.test(query),
    addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {},
  }),
  addEventListener() {},
  removeEventListener() {},
  confirm: () => false,
  fetch: () => fakeResponse(),
  setTimeout, clearTimeout, setInterval, clearInterval,
  requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
}

globalThis.window = fakeWindow
globalThis.document = fakeDocument
try { Object.defineProperty(globalThis, 'navigator', { value: { language: 'en', userAgent: 'node-smoke' }, configurable: true }) } catch (e) {}
globalThis.location = fakeWindow.location
globalThis.matchMedia = fakeWindow.matchMedia
globalThis.getComputedStyle = fakeWindow.getComputedStyle
globalThis.requestAnimationFrame = fakeWindow.requestAnimationFrame
globalThis.cancelAnimationFrame = fakeWindow.cancelAnimationFrame
globalThis.fetch = fakeWindow.fetch
globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return [] } }

let moduleRecord = null
fakeWindow.__ModuleLoader__ = { load(record) { moduleRecord = record } }

// ---- fake react -------------------------------------------------------------

const Fragment = Symbol('Fragment')
let runtime = { cursor: 0, dirty: false, states: [], memos: [], refs: [], effects: [], lastEffects: null }

function sameDeps(previous, next) {
  if (!previous || !next || previous.length !== next.length) return false
  for (let i = 0; i < previous.length; i++) if (!Object.is(previous[i], next[i])) return false
  return true
}

function createElement(type, props, ...children) {
  const next = Object.assign({}, props || {})
  if (children.length === 1) next.children = children[0]
  else if (children.length > 1) next.children = children
  // nominal scroll/box fields: effect bodies and openSheet() that read or
  // write them stay observable without a layout engine
  return { type, props: next, key: next.key !== undefined ? next.key : null,
    scrollLeft: 0, scrollWidth: 4200,
    getBoundingClientRect: () => ({ top: 52, bottom: 82, left: 10, right: 380, width: 370, height: 30 }) }
}

const fakeReact = {
  Fragment,
  createElement,
  forwardRef: (render) => render,
  useState(initial) {
    const index = runtime.cursor++
    if (!(index in runtime.states)) {
      runtime.states[index] = typeof initial === 'function' ? initial() : initial
    }
    const setValue = (value) => {
      const next = typeof value === 'function' ? value(runtime.states[index]) : value
      if (next === runtime.states[index]) return
      runtime.states[index] = next
      runtime.dirty = true
    }
    return [runtime.states[index], setValue]
  },
  useMemo(factory, deps) {
    const index = runtime.cursor++
    const previous = runtime.memos[index]
    if (!previous || !sameDeps(previous.deps, deps)) {
      runtime.memos[index] = { deps: deps || [], value: factory() }
    }
    return runtime.memos[index].value
  },
  useRef(initial) {
    const index = runtime.cursor++
    if (!(index in runtime.refs)) runtime.refs[index] = { current: initial }
    return runtime.refs[index]
  },
  useEffect(fn, deps) { runtime.effects.push({ fn, deps }); runtime.cursor++ },
  useLayoutEffect(fn, deps) { runtime.effects.push({ fn, deps }); runtime.cursor++ },
}

/** Attach props.ref objects to their elements — the commit step, faked. */
function attachRefs(node) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const item of node) attachRefs(item); return }
  if (node.props && node.props.ref && typeof node.props.ref === 'object' && 'current' in node.props.ref) {
    node.props.ref.current = node
  }
  if (node.props) attachRefs(node.props.children)
}

/** Render a function component, re-rendering while its setters ask for it. */
function renderComponent(Component, props) {
  let tree = null
  for (let round = 0; round < 12; round++) {
    runtime.cursor = 0
    runtime.dirty = false
    runtime.effects = []
    tree = Component(props)
    if (!runtime.dirty) break
  }
  attachRefs(tree)
  return tree
}

/**
 * Replay the last render's recorded effects, in order, with React's dep
 * semantics approximated by hook ORDER: an effect whose deps changed since
 * the previous replay has its stored cleanup run first, then the effect
 * itself (its return value becomes the new cleanup). This is what makes the
 * seat lifecycle (open/close of catalog subscriptions) observable.
 */
function runEffects() {
  const previous = runtime.lastEffects || []
  runtime.effects.forEach((effect, index) => {
    const prior = previous[index]
    const changed = !prior || !sameDeps(prior.deps, effect.deps)
    if (changed && prior && prior.cleanup) prior.cleanup()
    if (changed) {
      // React re-runs an effect only when its deps actually changed
      effect.cleanup = effect.fn()
    } else {
      effect.cleanup = prior ? prior.cleanup : undefined
    }
  })
  runtime.lastEffects = runtime.effects
}

/** Every element in a rendered tree, depth first (children may be arrays). */
function flatten(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) { for (const item of node) flatten(item, out); return out }
  if (typeof node !== 'object') return out
  out.push(node)
  if (node.props) flatten(node.props.children, out)
  return out
}

function childrenOf(element) {
  if (!element || !element.props) return []
  const children = element.props.children
  if (children === undefined || children === null) return []
  return Array.isArray(children) ? children : [children]
}

function first(predicate, elements) { for (const el of elements) if (predicate(el)) return el; return null }
function all(predicate, elements) { return elements.filter(predicate) }

// ---- fixtures ---------------------------------------------------------------

// root -> (alpha, beta, gamma); beta -> (beta one, beta two); gamma -> (gamma one).
// The current session is "beta one", so the lineage is root > beta > beta one.
const byId = {
  root: { id: 'root', displayTitle: 'Project review', origin: 'main', running: false },
  's-a': { id: 's-a', displayTitle: 'alpha', origin: 'subagent', parentId: 'root', running: false },
  's-b': { id: 's-b', displayTitle: 'beta', origin: 'subagent', parentId: 'root', running: true },
  's-b1': { id: 's-b1', displayTitle: 'beta one', origin: 'subagent', parentId: 's-b', running: false },
  's-b2': { id: 's-b2', displayTitle: 'beta two', origin: 'subagent', parentId: 's-b', running: false },
  's-c': { id: 's-c', displayTitle: 'gamma', origin: 'subagent', parentId: 'root', running: false },
  's-c1': { id: 's-c1', displayTitle: 'gamma one', origin: 'subagent', parentId: 's-c', running: false },
}

const store = { byId, projectionsBySession: {} }
const opened = []
const seatCalls = []
const workspace = { openSession: (id) => { opened.push(id) } }
// jobs feed lives on its own family-less session ('jobby') so no other
// scenario's chip picks it up
const jobsState = {
  listeners: [],
  rowsMap: {},
  getSnapshot: () => ({ rows: jobsState.rowsMap }),
  subscribe(fn) { jobsState.listeners.push(fn); return () => { const at = jobsState.listeners.indexOf(fn); if (at >= 0) jobsState.listeners.splice(at, 1) } },
  emit() { for (const fn of jobsState.listeners.slice()) fn() },
}
const sessions = {
  subagentAddress: () => null,
  setSubagentCatalogOpen(pid, value) { seatCalls.push([pid, value]) },
  refreshProjections: () => Promise.resolve(),
}

const registered = new Map()
const injections = []
const ctx = {
  slots: {
    inject(name, callback) { injections.push({ name, callback }) },
    register(options, component) { registered.set(options.id, component); return options },
  },
  sessions,
  get(name) {
    if (name === 'uiWorkspace') return workspace
    if (name === 'jobs') return { state: jobsState }
    return undefined
  },
}

async function main() {
  await import(pathToFileURL(join(root, 'client', 'client.js')).href)
  A('the bundle registered itself with the Host module loader', moduleRecord !== null && moduleRecord.id === 'dsh-mobile-upgrade')

  const exports = moduleRecord.factory((name) => {
    if (name === 'react') return fakeReact
    if (name === 'react-dom') return { createPortal: (element) => element }
    throw new Error('this smoke does not fake the host module ' + name)
  })
  A('the bundle exports the plugin identity', exports && exports.name === 'dsh-mobile-upgrade')

  await exports.apply(ctx, {})
  for (const { callback } of injections) {
    try { callback() } catch (e) { /* sections whose faces this smoke does not fake are not under test */ }
  }

  const CollectorPill = registered.get('mfx-header-collector')
  A('the narrow-header collector is registered in the header actions slot', typeof CollectorPill === 'function')

  const props = {
    sessionId: 's-b1',
    useSessions: (selector) => selector(store),
  }

  // closed: the pill only
  let tree = renderComponent(CollectorPill, props)
  const pillHost = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  A('the collector renders a pill', pillHost !== null)
  const pill = pillHost ? childrenOf(pillHost)[0] : null
  A('the pill is a button that opens the sheet', !!pill && pill.type === 'button' && typeof pill.props.onClick === 'function')
  A('the sheet is closed until the pill is tapped', first((el) => el.props.role === 'dialog', flatten(tree)) === null)

  // the pill's counts chip reads ACTIVE/TOTAL, active in green when non-zero
  const chip = first((el) => el.props['data-mfx-counts'] !== undefined, flatten(tree))
  A('the pill carries the counts chip', chip !== null)
  const chipSegs = all((el) => el.props['data-mfx-count-seg'] !== undefined, flatten(chip))
  A('the agents segment reads active/total', chipSegs.length === 1 && chipSegs[0].props['data-mfx-count-seg'] === '1/6',
    chipSegs.map((el) => el.props['data-mfx-count-seg']).join(',') || 'none')
  const chipActive = first((el) => el.props['data-mfx-count-active'] !== undefined, flatten(chipSegs[0]))
  const chipTotal = first((el) => el.props['data-mfx-count-total'] !== undefined, flatten(chipSegs[0]))
  A('the active count is green while something runs',
    chipActive !== undefined && chipActive.props.children === '1' && chipActive.props.style.color === '#34a853')
  A('the total count stays plain',
    chipTotal !== undefined && chipTotal.props.children === '6' && chipTotal.props.style === undefined)
  A('the counts chip names the pair for assistive tech',
    typeof chip.props['aria-label'] === 'string' && chip.props['aria-label'].indexOf('1 / 6 agents') !== -1,
    chip.props['aria-label'])
  // the pill's own accessible name overrides its subtree, so the folded
  // pair must appear in it; the jobs segment joins later (section 11),
  // so this pin checks the agents pair with the em-dash separator
  const namedTree = flatten(renderComponent(CollectorPill, props))
  const namedPill = first((el) => el.props['data-mfx-collector'] !== undefined, namedTree)
  const namedButton = namedPill === null ? null : childrenOf(namedPill)[0]
  A('the pill accessible name carries the active/total pair',
    namedButton !== null && typeof namedButton.props['aria-label'] === 'string'
      && namedButton.props['aria-label'].indexOf(' — 1 / 6 agents') !== -1,
    namedButton === null ? 'pill missing' : namedButton.props['aria-label'])

  pill.props.onClick()
  tree = renderComponent(CollectorPill, props)
  const dialog = first((el) => el.props.role === 'dialog', flatten(tree))
  A('tapping the pill opens the sheet dialog', dialog !== null)
  const elements = flatten(tree)

  // ---- 1/2: the tree is drawn, not merely indented --------------------------
  let rows = all((el) => el.props['data-mfx-tree-row'] !== undefined, elements)
  A('opening a session reveals the path down to it', rows.length === 5, 'rows=' + rows.length)
  let depth0 = all((row) => row.props['data-mfx-tree-depth'] === 0, rows)
  A('the root children are the three depth-0 rows', depth0.length === 3, 'rows=' + depth0.length)
  A('rows carry no ad-hoc left padding any more', rows.every((row) => row.props.style.paddingLeft === undefined))

  const railOf = (row) => childrenOf(row)[0]
  const ownCellOf = (row) => {
    const cells = childrenOf(railOf(row))
    return cells[cells.length - 1]
  }
  const segOf = (row) => childrenOf(ownCellOf(row))[0]
  const stubOf = (row) => childrenOf(ownCellOf(row))[1]

  A('a depth-0 rail is the row\'s own cell and nothing else', childrenOf(railOf(depth0[0])).length === 1)
  A('the first sibling starts its trunk at the centre, not in mid-air',
    segOf(depth0[0]).props['data-mfx-tree-seg'] === 'tail'
      && segOf(depth0[0]).props.style.top === '50%'
      && segOf(depth0[0]).props.style.height === '50%',
    'seg=' + segOf(depth0[0]).props['data-mfx-tree-seg'] + ' top=' + segOf(depth0[0]).props.style.top)
  A('the middle sibling keeps the trunk open both ways',
    segOf(depth0[1]).props['data-mfx-tree-seg'] === 'line'
      && segOf(depth0[1]).props.style.top === '0'
      && segOf(depth0[1]).props.style.height === '100%')
  A('the last sibling closes its elbow at the row centre',
    segOf(depth0[2]).props['data-mfx-tree-seg'] === 'half' && segOf(depth0[2]).props.style.height === '50%',
    'seg=' + segOf(depth0[2]).props['data-mfx-tree-seg'] + ' height=' + segOf(depth0[2]).props.style.height)
  A('the elbow stub is drawn from the trunk to the status dot',
    stubOf(depth0[0]).props['data-mfx-tree-stub'] !== undefined
      && stubOf(depth0[0]).props.style.width === '18px'
      && stubOf(depth0[0]).props.style.top === '50%')
  A('the trunk is drawn geometry, not the hairline border token',
    segOf(depth0[0]).props.style.background === 'rgba(128,128,140,.35)')

  const depth1 = all((row) => row.props['data-mfx-tree-depth'] === 1, rows)
  A('the revealed branch renders its two children at depth 1', depth1.length === 2, 'rows=' + depth1.length)
  const d1row = depth1[0]
  A('a depth-1 rail carries the ancestor cell plus its own',
    d1row !== undefined && childrenOf(railOf(d1row)).length === 2)
  const guideCell = d1row === undefined ? null : childrenOf(railOf(d1row))[0]
  const guideLine = guideCell ? guideCell.props.children : null
  A('the ancestor guide runs the full row from the column inset',
    !!guideLine && guideLine.props.style.position === 'absolute'
      && guideLine.props.style.top === '0' && guideLine.props.style.bottom === '0'
      && guideLine.props.style.left === '6px' && guideLine.props.style.width === '1px',
    guideLine === null ? 'no guide' : JSON.stringify(guideLine.props.style))
  A('the first child runs its trunk from the centre down', segOf(depth1[0]).props['data-mfx-tree-seg'] === 'tail')
  A('the last child closes the child trunk', segOf(depth1[1]).props['data-mfx-tree-seg'] === 'half')

  const currentRows = all((row) => row.props['data-mfx-tree-current'] === '1', rows)
  A('the session you are in is marked in the tree', currentRows.length === 1 && currentRows[0] === depth1[0])
  const currentTitle = childrenOf(childrenOf(currentRows[0])[1])[1]
  A('the current row is the bold one', currentTitle.props.style.fontWeight === 600)
  A('the current row\'s control carries the current state',
    childrenOf(currentRows[0])[1].props['aria-current'] === 'true'
      && childrenOf(currentRows[0])[0].props['aria-current'] === undefined)
  A('the row wrapper itself stays attribute-free', currentRows[0].props['aria-current'] === undefined)
  const treeWrap = first((el) => el.key === 'tree', elements)
  A('the tree block keeps the panel inset', treeWrap !== null && treeWrap.props.style.paddingLeft === '6px')

  // a manual collapse sticks until the session changes
  const betaChevron = childrenOf(depth0[1])[2]
  A('the revealed branch reports itself expanded',
    !!betaChevron && betaChevron.type === 'button' && betaChevron.props['aria-expanded'] === true)
  betaChevron.props.onClick()
  let next = flatten(renderComponent(CollectorPill, props))
  let nextRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, next)
  A('collapsing the branch folds its children away', nextRows.length === 3, 'rows=' + nextRows.length)

  // expand "gamma", the last sibling: its children must NOT draw a guide
  const gammaRow = all((row) => row.props['data-mfx-tree-depth'] === 0, nextRows)[2]
  const gammaChevron = childrenOf(gammaRow)[2]
  gammaChevron.props.onClick()
  next = flatten(renderComponent(CollectorPill, props))
  nextRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, next)
  A('expanding the last sibling adds its child', nextRows.length === 4, 'rows=' + nextRows.length)
  const gammaChild = all((row) => row.props['data-mfx-tree-depth'] === 1, nextRows)[0]
  const gammaGuide = gammaChild === undefined ? null : childrenOf(railOf(gammaChild))[0]
  A('a child of the last sibling draws no guide under a closed trunk',
    gammaGuide !== null && gammaGuide.props.children == null,
    gammaGuide === null ? 'child row missing' : 'guide=' + JSON.stringify(gammaGuide.props.children))
  const gammaOwn = ownCellOf(gammaChild)
  A('a first-and-only child draws the stub alone, no hanging vertical',
    gammaOwn !== null
      && gammaOwn.props['data-mfx-tree-elbow'] !== undefined
      && childrenOf(gammaOwn).length === 1
      && childrenOf(gammaOwn)[0].props['data-mfx-tree-stub'] !== undefined,
    'own-kids=' + (gammaOwn === null ? 'none' : childrenOf(gammaOwn).length))

  // ---- 3: the lineage is one breadcrumb -------------------------------------
  const nav = first((el) => el.type === 'nav' && el.props['aria-label'] === 'Session lineage', next)
  A('the lineage is a single breadcrumb row', nav !== null)
  const crumbs = all((el) => el.props['data-mfx-crumb'] !== undefined, flatten(nav))
  A('every ancestor and the current session is a crumb', crumbs.length === 3, 'crumbs=' + crumbs.length)
  A('crumbs are separated by chevrons',
    childrenOf(nav).filter((el) => el.props.children === '\u203A').length === 2)
  const crumbDots = all((el) => el.props.style !== undefined && el.props.style.borderRadius === '50%', flatten(nav))
  A('every crumb keeps its status dot, idle grey included', crumbDots.length === 3,
    'dots=' + crumbDots.length)
  A('a running crumb\'s dot pulses green, an idle one stays grey',
    childrenOf(crumbs[1])[0].props.style.background === '#34a853'
      && childrenOf(crumbs[0])[0].props.style.background === '#8a8f98')
  A('the current session is the current crumb and not tappable',
    crumbs[2].props['data-mfx-crumb'] === 'current'
      && crumbs[2].props['aria-current'] === 'page'
      && crumbs[2].props.style.fontWeight === 600
      && crumbs[2].props.onClick === undefined)
  A('the current crumb is a span, not an inert button', crumbs[2].type === 'span')
  A('ancestor crumbs stay tappable buttons',
    crumbs[0].type === 'button'
      && crumbs[0].props['data-mfx-crumb'] === 'ancestor'
      && typeof crumbs[0].props.onClick === 'function')
  const counts = all((el) => el.props['data-mfx-crumb-count'] !== undefined, flatten(crumbs[0]))
    .concat(all((el) => el.props['data-mfx-crumb-count'] !== undefined, flatten(crumbs[1])))
  A('an ancestor crumb keeps its descendant count',
    counts.length === 2 && counts[0].props['data-mfx-crumb-count'] === 6 && counts[1].props['data-mfx-crumb-count'] === 2,
    counts.map((el) => el.props['data-mfx-crumb-count']).join(',') || 'none')
  A('the current crumb carries no count', all((el) => el.props['data-mfx-crumb-count'] !== undefined, flatten(crumbs[2])).length === 0)

  crumbs[0].props.onClick()
  A('tapping an ancestor crumb opens that session', opened.length === 1 && opened[0] === 'root', opened.join(',') || 'none')

  // ---- 4: the reveal reading on a deeper family -----------------------------
  // lineage root > beta > mid > leaf(current): the ancestors (beta, mid) open,
  // the current session's own children stay folded. Runs before the effect
  // replay: replaying the session-switch effect closes the sheet, which is
  // exactly what it does on a real page after navigateTo.
  const byId2 = {
    root2: { id: 'root2', displayTitle: 'root', origin: 'main', running: false },
    'd-a': { id: 'd-a', displayTitle: 'alpha', origin: 'subagent', parentId: 'root2', running: false },
    'd-b': { id: 'd-b', displayTitle: 'beta', origin: 'subagent', parentId: 'root2', running: true },
    'd-c': { id: 'd-c', displayTitle: 'gamma', origin: 'subagent', parentId: 'root2', running: false },
    'd-b1': { id: 'd-b1', displayTitle: 'mid', origin: 'subagent', parentId: 'd-b', running: false },
    'd-b2': { id: 'd-b2', displayTitle: 'mid sibling', origin: 'subagent', parentId: 'd-b', running: false },
    'd-b1x': { id: 'd-b1x', displayTitle: 'leaf', origin: 'subagent', parentId: 'd-b1', running: true },
    'd-b1x1': { id: 'd-b1x1', displayTitle: 'leaf child', origin: 'subagent', parentId: 'd-b1x', running: false },
  }
  const deepProps = { sessionId: 'd-b1x', useSessions: (selector) => selector({ byId: byId2, projectionsBySession: {} }) }
  // the tap above closed the sheet; open it again for the deep family
  tree = renderComponent(CollectorPill, props)
  const depill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(depill)[0].props.onClick()
  const deepRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, deepProps)))
  A('the deep family reveals down to the current row', deepRows.length === 6, 'rows=' + deepRows.length)
  const deepCurrent = all((row) => row.props['data-mfx-tree-current'] === '1', deepRows)
  A('the deep current row is the depth-2 one',
    deepCurrent.length === 1 && deepCurrent[0].props['data-mfx-tree-depth'] === 2)
  A('the current session\'s own children stay folded',
    all((row) => row.props['data-mfx-tree-depth'] === 3, deepRows).length === 0)
  // level-2 accumulation: the depth-2 rail carries TWO ancestor cells, and
  // with both ancestors having siblings, both guides draw their vertical
  const deepRail = childrenOf(deepCurrent[0])[0]
  const deepCells = childrenOf(deepRail)
  A('a depth-2 rail carries two ancestor cells plus its own', deepCells.length === 3, 'cells=' + deepCells.length)
  A('both ancestor guides draw when both ancestors have siblings',
    deepCells[0].props.children !== null && deepCells[1].props.children !== null,
    'g0=' + (deepCells[0].props.children !== null)
      + ' g1=' + (deepCells[1].props.children !== null))
  const deepBeta = all((row) => row.props['data-mfx-tree-depth'] === 0, deepRows)[1]
  const deepMid = all((row) => row.props['data-mfx-tree-depth'] === 1, deepRows)[0]
  A('both ancestor branches report themselves expanded',
    childrenOf(deepBeta)[2].props['aria-expanded'] === true
      && childrenOf(deepMid)[2].props['aria-expanded'] === true)
  // the current session HAS descendants here — the crumb must still not
  // carry a count badge (that is the ancestors' affordance)
  const deepNav = first((el) => el.type === 'nav' && el.props['aria-label'] === 'Session lineage',
    flatten(renderComponent(CollectorPill, deepProps)))
  const deepCrumbs = deepNav === null ? [] : all((el) => el.props['data-mfx-crumb'] !== undefined, flatten(deepNav))
  A('the deep family renders four crumbs', deepCrumbs.length === 4, 'crumbs=' + deepCrumbs.length)
  A('a current crumb with descendants still carries no count',
    all((el) => el.props['data-mfx-crumb-count'] !== undefined, flatten(deepCrumbs[3])).length === 0)
  A('an ancestor crumb in the deep family keeps its count',
    all((el) => el.props['data-mfx-crumb-count'] !== undefined, flatten(deepCrumbs[1]))
      .map((el) => el.props['data-mfx-crumb-count']).join(',') === '4',
    JSON.stringify(deepCrumbs.map((c) => flatten(c).filter((el) => el.props['data-mfx-crumb-count'] !== undefined).map((el) => el.props['data-mfx-crumb-count']))))

  // ---- 5a: cold load + gap, on a fresh session ------------------------------
  // A session seen for the first time while its list is still empty draws
  // only the loading placeholder (no current row, no reveal); when the list
  // lands the path is seeded and revealed; and a transient list gap (the
  // empty-list state list-sync recovery routinely produces) after a manual
  // collapse keeps the collapse — the per-session branch memory means the
  // gap render neither re-seeds nor wipes.
  const coldProps = { sessionId: 'cs1', useSessions: (selector) => selector({ byId: {}, projectionsBySession: {} }) }
  const coldFirst = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, coldProps)))
  A('a cold load marks no current row and reveals nothing',
    all((row) => row.props['data-mfx-tree-current'] === '1', coldFirst).length === 0
      && all((row) => row.props['data-mfx-tree-depth'] === 1, coldFirst).length === 0,
    'rows=' + coldFirst.length)
  const byIdCold = {
    root: { id: 'root', displayTitle: 'root', origin: 'main', running: false },
    cs: { id: 'cs', displayTitle: 'mid', origin: 'subagent', parentId: 'root', running: false },
    cs1: { id: 'cs1', displayTitle: 'leaf', origin: 'subagent', parentId: 'cs', running: true },
  }
  const coldLandedProps = { sessionId: 'cs1', useSessions: (selector) => selector({ byId: byIdCold, projectionsBySession: {} }) }
  const coldRows = all((el) => el.props['data-mfx-tree-row'] !== undefined,
    flatten(renderComponent(CollectorPill, coldLandedProps)))
  A('the reveal retries when the session list lands cold', coldRows.length === 2, 'rows=' + coldRows.length)
  A('the cold-loaded current row is still marked',
    all((row) => row.props['data-mfx-tree-current'] === '1', coldRows).length === 1)
  // the manual collapse survives a transient gap on the same session
  const coldRootRow = all((row) => row.props['data-mfx-tree-depth'] === 0, coldRows)[0]
  childrenOf(coldRootRow)[2].props.onClick()
  const afterCollapse = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, coldLandedProps)))
  A('collapsing the revealed branch folds its children', afterCollapse.length === 1, 'rows=' + afterCollapse.length)
  renderComponent(CollectorPill, coldProps)
  const refillRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, coldLandedProps)))
  A('a transient list gap does not re-arm the reveal',
    refillRows.length === 1, 'rows=' + refillRows.length)

  // ---- 5b: a partial chain must not burn the latch ---------------------------
  // The list can know the session while its parent's row is still missing:
  // the drawn tree then roots at the highest known ancestor (or, for a bare
  // orphan, renders the loading placeholder instead of the session's own
  // row). Either way the state must stay unresolved, so the reveal applies
  // when the missing ancestors land.
  const byIdPart = {
    leaf: { id: 'leaf', displayTitle: 'leaf', origin: 'subagent', parentId: 'mid', running: false },
  }
  const partProps = { sessionId: 'leaf', useSessions: (selector) => selector({ byId: byIdPart, projectionsBySession: {} }) }
  tree = renderComponent(CollectorPill, props)
  const partpill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(partpill)[0].props.onClick()
  const partRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, partProps)))
  A('a partial chain draws only the lone row unresolved', partRows.length === 1, 'rows=' + partRows.length)

  // and the shape that motivated the latch: a SUBAGENT-rooted multi-row
  // chain (mid known, its true root top still absent) is multi-row but not
  // rooted — it must stay unresolved, then reveal when top lands.
  const byIdSub = {
    leaf: { id: 'leaf', displayTitle: 'leaf', origin: 'subagent', parentId: 'mid', running: false },
    mid: { id: 'mid', displayTitle: 'mid', origin: 'subagent', parentId: 'top', running: false },
  }
  const subProps = { sessionId: 'leaf', useSessions: (selector) => selector({ byId: byIdSub, projectionsBySession: {} }) }
  tree = renderComponent(CollectorPill, props)
  const subpill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(subpill)[0].props.onClick()
  const subPartial = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, subProps)))
  A('a subagent-rooted chain stays unresolved while its root is absent',
    subPartial.length === 1, 'rows=' + subPartial.length)
  const byIdSubFull = {
    top: { id: 'top', displayTitle: 'top', origin: 'main', running: false },
    mid: { id: 'mid', displayTitle: 'mid', origin: 'subagent', parentId: 'top', running: false },
    leaf: { id: 'leaf', displayTitle: 'leaf', origin: 'subagent', parentId: 'mid', running: true },
  }
  const subFullRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, { sessionId: 'leaf', useSessions: (selector) => selector({ byId: byIdSubFull, projectionsBySession: {} }) })))
  A('a subagent-rooted chain reveals when its true root lands',
    subFullRows.length === 2, 'rows=' + subFullRows.length)
  A('the subagent-rooted current row is marked',
    all((row) => row.props['data-mfx-tree-current'] === '1', subFullRows).length === 1)

  // finally the already-rooted completion: top lands and the reveal holds
  const byIdFull = {
    top: { id: 'top', displayTitle: 'top', origin: 'main', running: false },
    mid: { id: 'mid', displayTitle: 'mid', origin: 'subagent', parentId: 'top', running: false },
    leaf: { id: 'leaf', displayTitle: 'leaf', origin: 'subagent', parentId: 'mid', running: false },
  }
  const fullRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, { sessionId: 'leaf', useSessions: (selector) => selector({ byId: byIdFull, projectionsBySession: {} }) })))
  A('the reveal applies when the ancestor lands', fullRows.length === 2, 'rows=' + fullRows.length)
  A('the late-landing current row is marked',
    all((row) => row.props['data-mfx-tree-current'] === '1', fullRows).length === 1)

  // ---- 5: recorded effects --------------------------------------------------
  // The tap above navigated, which closes the sheet — open it again, then
  // replay the recorded effects: the scroll effect must open the breadcrumb
  // on its CURRENT end (the root end is reachable by scrolling back);
  // elements carry nominal scroll fields, so the write is observable.
  tree = renderComponent(CollectorPill, props)
  const repill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(repill)[0].props.onClick()
  const scrollTree = flatten(renderComponent(CollectorPill, props))
  runEffects()
  const scrollNav = first((el) => el.type === 'nav' && el.props['aria-label'] === 'Session lineage', scrollTree)
  A('the breadcrumb opened on its current end',
    !!scrollNav && scrollNav.props.ref && scrollNav.props.ref.current !== null
      && scrollNav.props.ref.current.scrollLeft === scrollNav.props.ref.current.scrollWidth,
    scrollNav ? 'scrollLeft=' + scrollNav.props.ref.current.scrollLeft : 'nav missing')

  // a session-list tick that re-objects byId must NOT re-pin the scroll:
  // the user scrolled back to the root, the list ticked, the crumb stays
  scrollNav.props.ref.current.scrollLeft = 100
  renderComponent(CollectorPill, { sessionId: 's-b1', useSessions: (selector) => selector({ byId: Object.assign({}, byId), projectionsBySession: {} }) })
  renderComponent(CollectorPill, props)
  runEffects()
  A('an unrelated list tick does not re-pin the breadcrumb',
    scrollNav.props.ref.current.scrollLeft === 100,
    'scrollLeft=' + scrollNav.props.ref.current.scrollLeft)

  // ---- 6: a one-child family draws no hanging vertical ----------------------
  const byId3 = {
    root: { id: 'root', displayTitle: 'root', origin: 'main', running: false },
    solo: { id: 'solo', displayTitle: 'solo', origin: 'subagent', parentId: 'root', running: false },
  }
  const soloProps = { sessionId: 'solo', useSessions: (selector) => selector({ byId: byId3, projectionsBySession: {} }) }
  // the replay above closed the sheet (the session-switch effect runs on
  // every replay); open it again for the solo family
  tree = renderComponent(CollectorPill, props)
  const solpill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(solpill)[0].props.onClick()
  const soloRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, soloProps)))
  A('the one-child family draws its single row', soloRows.length === 1, 'rows=' + soloRows.length)
  const soloOwn = childrenOf(railOf(soloRows[0]))
  A('the single child draws the stub alone',
    soloOwn.length === 1
      && childrenOf(soloOwn[0]).length === 1
      && childrenOf(soloOwn[0])[0].props['data-mfx-tree-stub'] !== undefined,
    'own-kids=' + childrenOf(soloOwn[0]).length)

  // ---- 7: seats closed on session switch ------------------------------------
  // The open effect records its seats in the shared set and the cleanup
  // drains the whole set; switching to a family with a different root must
  // close exactly what the previous family held.
  seatCalls.length = 0
  // a real open transition: switch away (drains + closes the sheet), then
  // open the s-b1 family and measure only the fresh open
  renderComponent(CollectorPill, deepProps)
  runEffects()
  seatCalls.length = 0
  tree = renderComponent(CollectorPill, props)
  const seatpill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(seatpill)[0].props.onClick()
  // section 1 left s-b collapsed; re-expand it so the fresh open seats the
  // revealed ancestor too
  const seatRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, props)))
  const seatBeta = all((row) => row.props['data-mfx-tree-depth'] === 0, seatRows)[1]
  if (childrenOf(seatBeta)[2].props['aria-expanded'] !== true) childrenOf(seatBeta)[2].props.onClick()
  renderComponent(CollectorPill, props)
  runEffects()
  const beforeSwitch = seatCalls.slice()
  renderComponent(CollectorPill, deepProps)
  runEffects()
  A('opening a family seats its root and revealed ancestors',
    beforeSwitch.some(([pid, value]) => pid === 's-b' && value === true)
      && beforeSwitch.some(([pid, value]) => pid === 'root' && value === true),
    JSON.stringify(beforeSwitch))
  A('switching families closes the seats the first open took',
    seatCalls.some(([pid, value]) => pid === 'root' && value === false)
      && seatCalls.some(([pid, value]) => pid === 's-b' && value === false),
    JSON.stringify(seatCalls))

  // ---- 8: the loading placeholder is a first-and-only row -------------------
  // Expanding a live branch whose catalog has not landed draws the loading
  // row with the rail — and without the hanging vertical.
  const byId4 = {
    root: { id: 'root', displayTitle: 'root', origin: 'main', running: false },
    'p': { id: 'p', displayTitle: 'parent', origin: 'subagent', parentId: 'root', running: false },
  }
  const loadProps = {
    sessionId: 'root',
    // root's catalog lists `p` (so the row is expandable), while `p`'s own
    // catalog has not landed — the branch then draws the loading placeholder
    useSessions: (selector) => selector({
      byId: byId4,
      projectionsBySession: {
        root: { state: 'idle', values: { subagentCatalog: [{ id: 'p', mode: 'probe', label: 'parent' }] } },
      },
    }),
  }
  // the seat switch closed the sheet; open it again for the loading fixture
  tree = renderComponent(CollectorPill, props)
  const loadpill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(loadpill)[0].props.onClick()
  tree = renderComponent(CollectorPill, loadProps)
  const loadRows0 = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(tree))
  A('the loading fixture draws the live parent first', loadRows0.length === 1, 'rows=' + loadRows0.length)
  childrenOf(loadRows0[0])[2].props.onClick()
  const loadRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, loadProps)))
  A('expanding the branch shows the loading placeholder', loadRows.length === 2, 'rows=' + loadRows.length)
  const loadOwn = childrenOf(railOf(loadRows[1]))
  A('the loading row rails with the stub alone',
    loadRows[1].props['data-mfx-tree-depth'] === 1
      && loadOwn.length === 2
      && childrenOf(loadOwn[1]).length === 1
      && childrenOf(loadOwn[1])[0].props['data-mfx-tree-stub'] !== undefined,
    'cells=' + loadOwn.length + ' own-kids=' + (loadOwn[1] ? childrenOf(loadOwn[1]).length : 'none'))
  // the error placeholder gets the same first-and-only treatment
  const errProps = {
    sessionId: 'root',
    useSessions: (selector) => selector({
      byId: byId4,
      projectionsBySession: {
        root: { state: 'idle', values: { subagentCatalog: [{ id: 'p', mode: 'probe', label: 'parent' }] } },
        p: { state: 'error', values: {}, error: 'boom' },
      },
    }),
  }
  const errRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, errProps)))
  A('expanding the branch shows the error placeholder', errRows.length === 2, 'rows=' + errRows.length)
  const errOwn = childrenOf(railOf(errRows[1]))
  A('the error row rails with the stub alone too',
    errOwn.length === 2
      && childrenOf(errOwn[1]).length === 1
      && childrenOf(errOwn[1])[0].props['data-mfx-tree-stub'] !== undefined,
    'own-kids=' + (errOwn[1] ? childrenOf(errOwn[1]).length : 'none'))

  // ---- 9: a branch tapped open after the sheet is up is drained too --------
  // `p`'s own catalog is READY here, so the toggle takes the legacy seat
  // directly (outside the open effect) — the drain must still close it.
  const tapProjections = {
    root: { state: 'idle', values: { subagentCatalog: [{ id: 'p', mode: 'probe', label: 'parent' }] } },
    p: { state: 'idle', values: { subagentCatalog: [{ id: 'px', mode: 'probe', label: 'px' }] } },
  }
  const tapProps = { sessionId: 'root', useSessions: (selector) => selector({ byId: byId4, projectionsBySession: tapProjections }) }
  seatCalls.length = 0
  tree = renderComponent(CollectorPill, props)
  const tappill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(tappill)[0].props.onClick()
  renderComponent(CollectorPill, tapProps)
  runEffects()
  // the replayed switch effect closed the sheet (real behavior); open again
  tree = renderComponent(CollectorPill, props)
  const trepill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(trepill)[0].props.onClick()
  renderComponent(CollectorPill, tapProps)
  const tapRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, tapProps)))
  childrenOf(tapRows[0])[2].props.onClick()
  const tapped = seatCalls.some(([pid, value]) => pid === 'p' && value === true)
  // the seated-directly tap folded p; open it again so the measured tap
  // below is a collapse (fresh call log, so the drain cannot pre-satisfy)
  childrenOf(tapRows[0])[2].props.onClick()
  seatCalls.length = 0
  renderComponent(CollectorPill, deepProps)
  runEffects()
  A('a branch tapped open after the sheet is up is seated directly', tapped)
  A('and the drain closes it on the switch',
    seatCalls.some(([pid, value]) => pid === 'p' && value === false),
    JSON.stringify(seatCalls))

  // ---- 9b: the collapse of that tap-opened branch closes its seat ----------
  // p is folded again after the drain; open it, reset the log, and measure
  // the collapse's own close — the drain cannot pre-satisfy it here.
  tree = renderComponent(CollectorPill, props)
  const cpill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(cpill)[0].props.onClick()
  const pChevron = childrenOf(all((row) => row.props['data-mfx-tree-depth'] === 0, flatten(renderComponent(CollectorPill, tapProps)))[0])[2]
  if (pChevron.props['aria-expanded'] !== true) pChevron.props.onClick()
  seatCalls.length = 0
  pChevron.props.onClick()
  A('collapsing the branch closes its seat right away',
    seatCalls.some(([pid, value]) => pid === 'p' && value === false),
    JSON.stringify(seatCalls))

  // ---- 9c: a force-path seat is drained with the rest -----------------------
  // `q` is NOT an ancestor of the mounted session and its catalog is in the
  // error state, so tapping it is the ONLY route to its seat — the open
  // effect cannot have seated it. The drain must close it.
  const byId10 = {
    root5: { id: 'root5', displayTitle: 'root', origin: 'main', running: false },
    q: { id: 'q', displayTitle: 'forced', origin: 'subagent', parentId: 'root5', running: false },
  }
  const forceProps = { sessionId: 'root5', useSessions: (selector) => selector({
    byId: byId10,
    projectionsBySession: {
      root5: { state: 'idle', values: { subagentCatalog: [{ id: 'q', mode: 'probe', label: 'forced' }] } },
      q: { state: 'error', values: {}, error: 'boom' },
    },
  }) }
  tree = renderComponent(CollectorPill, forceProps)
  const qpill = first((el) => el.props['data-mfx-collector'] !== undefined, flatten(tree))
  childrenOf(qpill)[0].props.onClick()
  renderComponent(CollectorPill, forceProps)
  const qRows = all((el) => el.props['data-mfx-tree-row'] !== undefined, flatten(renderComponent(CollectorPill, forceProps)))
  childrenOf(qRows[0])[2].props.onClick()
  A('a forced catalog seat is taken for a non-ancestor branch',
    seatCalls.some(([pid, value]) => pid === 'q' && value === true),
    JSON.stringify(seatCalls))
  // switching to the s-b1 family (a different root) replays the drain over
  // every seat the forceProps family held, forced seat included
  renderComponent(CollectorPill, props)
  runEffects()
  A('a forced catalog seat is drained with the rest',
    seatCalls.some(([pid, value]) => pid === 'q' && value === false),
    JSON.stringify(seatCalls))

  // ---- 10: the chip's quiet states ------------------------------------------
  // zero-active: the active number goes grey (inherit + .6) instead of
  // shouting green, and the total carries no style of its own
  const soloChip = first((el) => el.props['data-mfx-counts'] !== undefined, flatten(renderComponent(CollectorPill, soloProps)))
  const soloActive = first((el) => el.props['data-mfx-count-active'] !== undefined, flatten(soloChip))
  A('a zero-active chip goes grey instead of shouting',
    soloActive !== null && soloActive.props.children === '0'
      && soloActive.props.style.color === 'inherit'
      && soloActive.props.style.opacity === '.6',
    soloActive ? JSON.stringify(soloActive.props.style) : 'active missing')
  const soloTotal = first((el) => el.props['data-mfx-count-total'] !== undefined, flatten(soloChip))
  A('the solo total carries no style of its own', soloTotal !== null && soloTotal.props.style === undefined)

  // ---- 11: the jobs segment ---------------------------------------------------
  // The jobs subscription is mount-only and its selector closes over the
  // mounted session — so the honest way to test the jobs segment is to feed
  // rows for the MOUNTED session and emit, exactly as the host does when a
  // background job starts in the session you are looking at.
  jobsState.rowsMap['s-b1'] = [
    { id: 'j1', kind: 'bash', label: 'sleep 90', status: 'running', startedAt: 1_000_000_000_000 - 60_000 },
    { id: 'j2', kind: 'bash', label: 'sleep 30', status: 'running', startedAt: 1_000_000_000_000 - 5_000 },
    { id: 'j3', kind: 'bash', label: 'finished', status: 'completed', startedAt: 1_000_000_000_000 - 90_000, finishedAt: 1_000_000_000_000 - 30_000 },
  ]
  jobsState.emit()
  const jobChip = first((el) => el.props['data-mfx-counts'] !== undefined, flatten(renderComponent(CollectorPill, props)))
  const jobSegs = all((el) => el.props['data-mfx-count-seg'] !== undefined, flatten(jobChip))
  A('the chip grows a jobs segment reading active/total',
    jobSegs.length === 2 && jobSegs[1].props['data-mfx-count-seg'] === '2/3',
    jobSegs.map((el) => el.props['data-mfx-count-seg']).join(',') || 'none')
  const jobActive = first((el) => el.props['data-mfx-count-active'] !== undefined, flatten(jobSegs[1]))
  A('the jobs active count is green while jobs run',
    jobActive !== null && jobActive.props.children === '2' && jobActive.props.style.color === '#34a853')
}
main().then(() => {
  console.log(failures === 0 ? '\ncollector sheet: all assertions passed' : '\ncollector sheet: ' + failures + ' failure(s)')
  process.exit(failures === 0 ? 0 : 1)
}, (error) => {
  console.error('FAIL: the collector sheet smoke crashed')
  console.error(error)
  process.exit(1)
})
