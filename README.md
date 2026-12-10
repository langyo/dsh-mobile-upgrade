# dsh-mobile-upgrade

English | [简体中文](docs/zh-Hans/README.md) | [繁體中文](docs/zh-Hant/README.md) | [日本語](docs/ja/README.md) | [한국어](docs/ko/README.md) | [Español](docs/es/README.md) | [Français](docs/fr/README.md) | [Deutsch](docs/de/README.md) | [Русский](docs/ru/README.md)

Mobile quality-of-life fixes for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) web profile, shipped as a single plugin. Almost everything renders through the host's own slots and state signals — no layout takeover, no DOM polling of chat content. A few overlays are fixed-position plain DOM on purpose — the bottom-left connection chip/card, the self-update banner, the shared toast: they must stay alive exactly while the host's own React tree is frozen. The connection chip/card and the shared toast draw their colors from the host's theme tokens, so they follow the active theme instead of a fixed dark surface.

## What you get

- **Restart row** — a "Restart service" entry in Settings → General. Confirms first, restarts the `dsh` process, and reloads the page automatically once the service answers again.
- **Scrollable question card** — below 1024px a pending question can no longer bury its own choices: the question is capped into its own scroll region, so a long question scrolls in place while the option list below keeps whatever room is left and the options, the submit row and the minimize/close buttons stay on screen and reachable. A short question is untouched, and the card still hugs its content.
- **Storm-safe reactivity** — the question card's document-wide observer and the settings poller react to a burst of streaming messages at a capped rate and back off while the host is unreachable: many sessions streaming at once no longer freeze input or stutter the page while the host's own narrow-screen layout handles the sidebar.
- **Subagent-catalog guard** — the host serves the subagent catalog by enumerating the whole session corpus per request (~1s on a long history), and its client asks on every selection, chip hover, and membership event. The plugin wraps that refresh: a parent with no children in the live session list is never asked, a parent is re-asked at most once per 2.5s, and refresh starts are spaced apart — a subagent fan-out no longer starves the host with full-corpus scans.
- **Click-to-open lineage chips** — on desktop the subagent chips ("N subagents" and the subagent title switcher) open on hover only in the current host; a click does nothing. The plugin translates a click on a chip into the hover event pair the host already understands, so clicking toggles the tree open/closed (ancestor crumbs keep their navigate-on-click).
- **Narrow-header collector** — below 1024px the session header's chips (lineage, jobs, preset) are wider than the phone and hover-only. They fold into one pill (`≡ title · 2/14 agents · 1/4 jobs`); tapping it opens a full-width sheet with the session lineage as one breadcrumb (each ancestor a tappable crumb with its descendant count), the subagent tree rooted at the family root, drawn with guide lines (the path to the current session opens by itself; the current row is marked) — rows render from the live session list, branches fetch their catalog on demand through the guarded refresh — and this session's background jobs. On desktop nothing changes. On very narrow pills the chip's labels collapse to bare counts.
- **Session-list render throttle** — the host pushes a whole-value projection frame for every projection change of every attached session, and a running subagent's timing view changes on every committed event, so a busy background fleet streams 50-150 frames/s into the page. Each frame used to re-render the whole session list (one rebuild walks every summary plus an O(n²) cache sweep — measured as most of the main-thread time, freezing the page until reload). The plugin coalesces those re-renders onto an adaptive trailing interval while the values keep flowing into the per-session stores unchanged, so background streaming no longer freezes the page — on any session, new or old.
- **Self-healing session list** — the sidebar's history list is loaded by exactly one host call per connection generation, and when that call fails (a lossy tunnel, a reverse-proxy 504) or hangs (the host sends it with no deadline, and a wedged attempt holds the list's single-flight slot until the next transport bounce — and a broken tunnel is precisely what stops bouncing) the sidebar stays empty with nothing on the page ever retrying. The plugin watches the list store's pending phase, re-drives the refresh on a stepped backoff (reset by a transport recovery, the browser's online event, or the page becoming visible), gives the list request a fetch-layer deadline that doubles per consecutive timeout so a legitimately slow host is never cut short twice at the same point, and surfaces the failure in the connection chip and card as one row with a retry-now button. Only an attempt the page never saw (unabortable) can lead to an idle page reloading itself once per cooldown, under the self-update feature's idle rules.
- **Plan-exhaustion policy** — one global switch decides what every conversation (main sessions and subagents alike) does when a coding plan runs dry. **Fallback** steps down a reorderable lane of candidate models, one after another, and **pause** holds the conversation until the watched plan resets. Plan state comes from cost-meter's coding-plan windows; the meter's other quota surfaces (balance, go-quota, custom balances, gateway quotas) are not read. Two behaviours apply to both modes: a conversation demoted onto a metered model is put **back on the model you originally chose** within one sweep of its plan returning — recorded on the session, so it survives a restart — and returns are **paced**: the restore sweep releases up to `wakeBatch` conversations per pass instead of a burst the provider would rate-limit. The **Fallback lane** page (Settings → Fallback lane) makes that machinery visible and drivable: the policy switch, the mode and the reorderable lane sit above a **live-state** block that lists every conversation still sitting on a metered model — title, original route → current route, how long it has been demoted — counts the ones parked in the wake queue separately, and offers **Switch back one batch**, which restores up to `wakeBatch` conversations at once instead of waiting for the next sweep. That button and **Resume stuck conversations** (which pins a wedged turn and re-applies the policy) are two separate actions on purpose. A **Host restart** drops the wake queue and the event subscription, so interrupted conversations used to stay dead; the engine now walks the persisted corpus newest-first after a restart (a bounded batch per tick), adopts orphaned demotion episodes, materializes interrupted conversations through the session controller's resume face, and hands them to the ordinary policy — paced by `wakeBatch`, skipped for aborted turns, subagent-owned sessions and archived ones (the host refuses an archived session's turns, so they are counted but never queued), with the walk's progress — counted in conversations — shown on the page. The page is drawn with the host's own UI kit (`@deepseek-ai/dsh-client-ui-primitives`): switches, segmented controls, menus, buttons, inputs and icons are reused verbatim, so it matches the type scale, radii and theme of the rest of Settings; a host that does not serve the kit degrades to equivalent native controls, and nothing else in the plugin is affected. A plain rate limit gets its own escalating delay — doubling per consecutive failure, capped at a minute, cleared by a healthy turn — so a sustained storm slows down instead of hammering at a fixed rate. Subagents are governed by the same policy for their own failures. Their **routing** is left alone: the host's delegation allowlist is a membership check consulted only when a route is named explicitly, so no ordering of it can make dispatch follow the lane.
- **Connection card** — the host's bottom-left connection control reacts to a click with nothing observable: the retry it requests dives back into the same wedged transport, the recovery pill is an unclickable div on a timer, and the narrow rail/drawer sidebar never renders it at all. This plugin anchors the status with a plain-DOM chip at the bottom-left corner (alive even while the host's React tree is frozen) and pops a semi-persistent card above it: the card stays while the pointer is inside it, auto-dismisses otherwise, and carries the two actions that actually work — an immediate reconnect through the connection service and a full manual page refresh. Stuck or failed `/api/` requests surface in the same place, collapsed to one row per path — occurrences are never counted: the chip's badge carries no number and becomes a blinking light while the liveness probe is testing; inside the card the probe is also the alarm gate — a failure escalates only after a probe confirms the host has really stopped answering (a busy streaming page stays quiet), and a quick drop-and-recover blip never opens the card: it appears only once an outage has persisted a few seconds. Nothing warns beside the composer's controls any more.
- **Self-update** — the client bundle is served immutable per revision, so a phone tab can keep running an older build for days. The page compares the revision it booted with against the one the server publishes now and reloads itself once the page has been idle (never while a draft is being typed), or offers a tappable banner.
- **Per-feature toggles** — the plugin installs a `dsh-mobile-upgrade` section in Settings → Plugins with a switch per feature.

## Screenshots

The narrow-screen settings tabs and the narrow-header collector (annotated):

| | |
|---|---|
| ![Settings tabs](res/shot-settings-tabs.png) | ![Header collector](res/shot-header-collector.png) |

## Install

```sh
dsh plugin --profile web add dsh-mobile-upgrade
```

Restart `dsh web`, then open the web profile on your phone: the restart row sits in Settings → General and the feature toggles in Settings → Plugins → dsh-mobile-upgrade. Attachments come from the host's own composer attachment system.

Requires `dsh` 0.2.0-rc.2 or newer; developed and verified against `dsh` 0.2.2 (the host's built-in attachment system replaced this plugin's upload feature). The host now ships the narrow-screen pieces itself — a drawer whose open buttons sit in the window chrome's top corners, settings tabs, a bounded model menu and a per-model input-type editor — so the plugin no longer touches the sidebar at all: its own drawer takeover and floating button were retired rather than kept fighting the native implementation, and what remains is the enhancements below.

## Configuration

The plugin's settings card lists one switch per feature (see [Feature toggles](#feature-toggles)); `restartEnabled` also gates the restart route:

| Key | Default | Meaning |
|---|---|---|
| `restartEnabled` | `true` | Offer the restart row and its route |

## Feature toggles

Every feature above can be switched in Settings → Plugins → dsh-mobile-upgrade (effective on the next page load), or overridden per device with a `localStorage` key — `mfx-restart`, `mfx-net`, `mfx-questions`, `mfx-selfupdate`, `mfx-agents`, `mfx-header`, `mfx-listthrottle`, `mfx-conn`, `mfx-listsync`, `mfx-conversationmode` — where the value `"0"` turns a feature off. The retired drawer's `mfx-drawer` key and its per-device drag position (`mfx-chip-side` / `mfx-chip-top`) are simply no longer read; clearing them is optional.

## Limitations

- The client binds host UI elements through published `data-*` contracts — the question card's `data-question-key` and the header collector's `data-slot` seat — and, where the host publishes no attribute, through the local part of a CSS-module class name (`_crumbs`, `_tabs`, `_headingBlock`). The sidebar-facing hooks the retired drawer used (`data-sidebar-*`, `data-rightbar-col`, `data-shortcut-modal`, `_sidebarCol`) are gone with it. All of these survive a rebuild: the hash in front of a local name is the only thing a rebuild changes. A host build that renames the remaining contracts degrades the affected feature until this plugin catches up; everything else keeps working.
- The header collector and the lineage click shim ride the host's own data (the live session list and its subagent catalogs); they add no requests beyond the guarded branch fetches, and a tap on a row whose mode is still loading completes on its own once that catalog lands.
- Input-modality switches can only patch provider routes you have customised yourself; catalog-only routes are read-only by design, because fabricating a catalog section collapses the model directory.

## Security notes

The plugin's HTTP routes (restart, settings editing) run on the same web server as the host's own, so they are fenced through the connection service's `requestRejection`: the same Host/authority check and browser-session check the host's gateway applies (403 for an untrusted authority, 401 without a valid browser session). A route that restarts the process or rewrites the profile's provider directory is therefore not reachable from the network unauthenticated. On a host that does not expose that face, the routes fall back to the deployment's own gate and the host half logs a warning — put the deployment behind whatever gate protects the rest of the UI (reverse-proxy auth, loopback binding) before exposing it beyond localhost.

## Community Links

- [Linux.Do](https://linux.do) — A community for sharing and discussing technology.

## License

Distributed under the [Synthetic Source License (SySL), Version 1.0](LICENSE).

> NOTICE: This software includes code generated by artificial intelligence. See the LICENSE file for the Synthetic Source License terms, including model disclosure requirements.
