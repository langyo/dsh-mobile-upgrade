# dsh-mobile-upgrade

English | [简体中文](docs/zh-Hans/README.md) | [繁體中文](docs/zh-Hant/README.md) | [日本語](docs/ja/README.md) | [한국어](docs/ko/README.md) | [Español](docs/es/README.md) | [Français](docs/fr/README.md) | [Deutsch](docs/de/README.md) | [Русский](docs/ru/README.md)

Mobile quality-of-life fixes for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) web profile, shipped as a single plugin. Almost everything renders through the host's own slots and state signals — no layout takeover, no DOM polling of chat content. A few overlays are fixed-position plain DOM on purpose — the bottom-left connection chip/card, the self-update banner, the shared toast: they must stay alive exactly while the host's own React tree is frozen. The connection chip/card and the shared toast draw their colors from the host's theme tokens, so they follow the active theme instead of a fixed dark surface.

## What you get

- **Restart row** — a "Restart service" entry in Settings → General. Confirms first, restarts the `dsh` process, and reloads the page automatically once the service answers again.
- **Scrollable question card** — below 1024px a pending question can no longer bury its own choices: the question is capped into its own scroll region, so a long question scrolls in place while the option list below keeps whatever room is left and the options, the submit row and the minimize/close buttons stay on screen and reachable. A short question is untouched, and the card still hugs its content.
- **Storm-safe reactivity** — the question card's document-wide observer and the settings poller react to a burst of streaming messages at a capped rate and back off while the host is unreachable: many sessions streaming at once no longer freeze input or stutter the page while the host's own narrow-screen layout handles the sidebar.
- **Subagent-catalog guard** — the host serves the subagent catalog by enumerating the whole session corpus per request (~1s on a long history), and its client asks on every selection, chip hover, and membership event. The plugin wraps that refresh: a parent with no children in the live session list is never asked, a parent is re-asked at most once per 2.5s, and refresh starts are spaced apart — a subagent fan-out no longer starves the host with full-corpus scans.
- **Click-to-open lineage chips** — on desktop the subagent chips ("N subagents" and the subagent title switcher) open on hover only in the current host; a click does nothing. The plugin translates a click on a chip into the hover event pair the host already understands, so clicking toggles the tree open/closed (ancestor crumbs keep their navigate-on-click).
- **Readable current session in the lineage row** — on desktop the host compresses every crumb below the width of its text, and once there are a few dozen ancestors the row starts overflowing and it clips the tail — the session you are on, so on a deep lineage the session you are standing on turns into an ellipsis. The plugin keeps the last segment (the session you are on) at its natural width and lets the host keep compressing the ancestors, so they stay in the row. Only when the row truly cannot fit — roughly a hundred ancestors or more, depending on width and titles — does it scroll: it opens on the current session, and a reader who scrolled back toward an ancestor is never dragged forward. Scoped like this, the rule no longer hides the `@` menu's folder breadcrumb, which shares the row's class name.
- **Narrow-screen header (carried, not redrawn)** — the Host session header already carries everything a phone needs: the title row with its lineage chip, the session panel (`☰`: subagents, background jobs, environment) and the cost / usage cards other plugins mount. This plugin used to hide all of them and draw its own pill; it now only makes sure the title row scrolls sideways instead of clipping and that the chips keep their width, and renames no class, repaints no chip and mounts nothing into a slot of the session header (it does set flex on the rows that hold the chips).
- **Session-list render throttle** — the host pushes a whole-value projection frame for every projection change of every attached session, and a running subagent's timing view changes on every committed event, so a busy background fleet streams 50-150 frames/s into the page. Each frame used to re-render the whole session list (one rebuild walks every summary plus an O(n²) cache sweep — measured as most of the main-thread time, freezing the page until reload). The plugin coalesces those re-renders onto an adaptive trailing interval while the values keep flowing into the per-session stores unchanged, so background streaming no longer freezes the page — on any session, new or old.
- **Self-healing session list** — the sidebar's history list is loaded by exactly one host call per connection generation, and when that call fails (a lossy tunnel, a reverse-proxy 504) or hangs (the host sends it with no deadline, and a wedged attempt holds the list's single-flight slot until the next transport bounce — and a broken tunnel is precisely what stops bouncing) the sidebar stays empty with nothing on the page ever retrying. The plugin watches the list store's pending phase, re-drives the refresh on a stepped backoff (reset by a transport recovery, the browser's online event, or the page becoming visible), gives the list request a fetch-layer deadline that doubles per consecutive timeout so a legitimately slow host is never cut short twice at the same point, and surfaces the failure in the connection chip and card as one row with a retry-now button. Only an attempt the page never saw (unabortable) can lead to an idle page reloading itself once per cooldown, under the self-update feature's idle rules.
- **Connection card** — the host's bottom-left connection control reacts to a click with nothing observable: the retry it requests dives back into the same wedged transport, the recovery pill is an unclickable div on a timer, and the narrow rail/drawer sidebar never renders it at all. This plugin anchors the status with a plain-DOM chip at the bottom-left corner (alive even while the host's React tree is frozen) and pops a semi-persistent card above it: the card stays while the pointer is inside it, auto-dismisses otherwise, and carries the two actions that actually work — an immediate reconnect through the connection service and a full manual page refresh. Stuck or failed `/api/` requests surface in the same place, collapsed to one row per path — occurrences are never counted: the chip's badge carries no number and becomes a blinking light while the liveness probe is testing; inside the card the probe is also the alarm gate — a failure escalates only after a probe confirms the host has really stopped answering (a busy streaming page stays quiet), and a quick drop-and-recover blip never opens the card: it appears only once an outage has persisted a few seconds. Nothing warns beside the composer's controls any more.
- **Self-update** — the client bundle is served immutable per revision, so a phone tab can keep running an older build for days. The page compares the revision it booted with against the one the server publishes now and reloads itself once the page has been idle (never while a draft is being typed), or offers a tappable banner.
- **Per-feature toggles** — the plugin installs a `dsh-mobile-upgrade` section in Settings → Plugins with a switch per feature.

The plan-exhaustion policy (the fallback lane) is no longer part of this plugin: it moved to its own plugin, [`dsh-understudy`](https://github.com/langyo/dsh-understudy). To keep your policy, install `dsh-understudy` **first** — on the boot that finds no policy setting of its own yet it imports the ones you made here and switches this plugin's old policy off — **then** upgrade this plugin to 0.14.0. In the other order the settings are lost: once this plugin drops the keys from its schema, the host no longer shows them and there is nothing left to import.

## Screenshots

The narrow-screen settings tabs (annotated):

| | |
|---|---|
| ![Settings tabs](res/shot-settings-tabs.png) | |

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

Every feature above can be switched in Settings → Plugins → dsh-mobile-upgrade (effective on the next page load), or overridden per device with a `localStorage` key — `mfx-restart`, `mfx-net`, `mfx-questions`, `mfx-selfupdate`, `mfx-agents`, `mfx-header`, `mfx-listthrottle`, `mfx-conn`, `mfx-listsync` — where the value `"0"` turns a feature off. The retired drawer's `mfx-drawer` key and its per-device drag position (`mfx-chip-side` / `mfx-chip-top`) are simply no longer read; clearing them is optional.

## Limitations

- The client binds host UI elements through published `data-*` contracts — the question card's `data-question-key` — and, where the host publishes no attribute, through the local part of a CSS-module class name (`_crumbs`, `_tabs`, `_headingBlock`). The sidebar-facing hooks the retired drawer used (`data-sidebar-*`, `data-rightbar-col`, `data-shortcut-modal`, `_sidebarCol`) are gone with it. All of these survive a rebuild: the hash in front of a local name is the only thing a rebuild changes. A host build that renames the remaining contracts degrades the affected feature until this plugin catches up; everything else keeps working.
- The lineage click shim rides the host's own data (the live session list and its subagent catalogs); it adds no requests beyond the guarded branch fetches, and a tap on a row whose mode is still loading completes on its own once that catalog lands.
- Input-modality switches can only patch provider routes you have customised yourself; catalog-only routes are read-only by design, because fabricating a catalog section collapses the model directory.

## Security notes

The plugin's HTTP routes (restart, settings editing) run on the same web server as the host's own, so they are fenced through the connection service's `requestRejection`: the same Host/authority check and browser-session check the host's gateway applies (403 for an untrusted authority, 401 without a valid browser session). A route that restarts the process or rewrites the profile's provider directory is therefore not reachable from the network unauthenticated. On a host that does not expose that face, the routes fall back to the deployment's own gate and the host half logs a warning — put the deployment behind whatever gate protects the rest of the UI (reverse-proxy auth, loopback binding) before exposing it beyond localhost.

## Community Links

- [Linux.Do](https://linux.do) — A community for sharing and discussing technology.

## License

Distributed under the [Synthetic Source License (SySL), Version 1.0](LICENSE).

> NOTICE: This software includes code generated by artificial intelligence. See the LICENSE file for the Synthetic Source License terms, including model disclosure requirements.
