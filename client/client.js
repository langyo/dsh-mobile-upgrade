window.__ModuleLoader__.load({ id: "dsh-mobile-upgrade", factory: (require) => {
	var React = require("react");
	// The host's own UI kit, declared in package.json's `dsh.client.external`.
	// Reusing it is what keeps this plugin's settings page looking like a
	// settings page instead of a lookalike: Switch, Menu, Button, Input, Tag,
	// SegmentedControl and the icon set are the SAME components the Host's own
	// pages render, with the same measurements and the same theme tokens.
	//
	// Resolved defensively: a host that does not serve the module gets a
	// degraded page (plain controls) rather than a plugin that fails to load —
	// every other feature here is independent of this one.
	var primitives = null;
	try {
		primitives = require("@deepseek-ai/dsh-client-ui-primitives");
	} catch (e) {
		primitives = null;
		// A silent swallow here cost a live debugging session: the require is
		// seed-first in the Host's module table, so a throw means the table
		// itself changed shape — always say what it was.
		try { console.info("[dsh-mobile-upgrade] host UI kit require failed: " + String((e && e.message) || e)); } catch (_) {}
	}
	var inject = ["slots", "sessions", "remote", "remote.settings", "remote.session"];
	/* faces beyond this list are read through the optional ctx.get() lookup —
	   never declared in `inject` and never touched as bare properties: a
	   declared-but-missing service keeps the whole plugin from activating
	   (cordis fiber gate), and direct property access on an undeclared name
	   throws. The optional faces degrade per-face instead (no jobs service -> no
	   job rows; no uiWorkspace -> legacy open paths). */

	// Identity shared with the host half: the settings section key and the
	// route prefix both derive from the package name, so the two halves can
	// only ever name this plugin in one way.
	// Session-scoped memory of which build the update banner already named, so
	// a re-apply cannot re-nag about the same version.
	var BANNER_SEEN_KEY = "mfx-update-banner-seen";
	var PLUGIN_ID = "dsh-mobile-upgrade";
	var ROUTE_PREFIX = "/plugins/" + PLUGIN_ID;
	// Settings-section key for the fallback-lane page. Derived from the plugin
	// id so the nav entry, its icon and any `only` filtering agree.
	var SECTION_ID = PLUGIN_ID + "-fallback-lane";

	// The build this bundle is. Kept in step with package.json by
	// scripts/check-manifest.js, and surfaced in the settings row plus the
	// self-update banner below so a device can always say what it runs.
	var BUILD = "0.13.15";

	// Most of what this plugin renders lives inside native host slots; the
	// documented exceptions are the connection chip and card, the self-update
	// banner, and the shared toast — fixed-position
	// plain-DOM overlays that must stay alive while the host's own React
	// tree is frozen or wedged.
	//
	//   1. settings extras: the ⟳ restart row in the General tab.
	//   3. network watch: a wrapper around window.fetch tracks /api/ requests
//      that hang or fail; the warnings surface in the bottom-left
//      connection chip and card as one collapsed row per path — never a
//      per-occurrence count — with a blinking light while a liveness probe
//      is testing the host. A failure no longer cries wolf on its own:
//      during a transport outage the transport states own the message (and
//      a recovery wipes the stale warnings — recorded failures and any
//      request still hanging from the outage), and while the transport is up
//      a failure only turns red after a probe confirms the host really
//      stopped answering — the false positives a busy streaming page used
//      to produce (requests slow merely because the server is pushing
//      thinking tokens) stay dimmed context rows. Nothing renders beside
//      the composer any more — the old chip sat in the middle of the
//      input row exactly where the eye writes.
//   7. narrow question card: the pending-question takeover's question is
//      capped into its own scroll region, so a long question can no longer
//      push the choices — and, on small viewports, the submit row and the
//      minimize/close buttons — outside the card's clipped height.
//   8. self-update: a phone tab can sit on a cached page for days, and the
//      bundle is served immutable per revision, so the page compares the
//      revision it booted with against the one the server advertises now and
//      reloads itself (idle, or through a banner it can tap).
//   9. storm throttle: many sessions streaming at once (or the replay
//      burst right after a reconnect) mutates the document per token, so
//      the question card's document-wide observer runs at a capped
//      leading+trailing rate and the settings poller backs off while the
//      host is unreachable — no per-mutation layout work and no frozen
//      input while the host's own narrow-screen layout does its thing.
// 10. agents guard: the host serves the subagent catalog by enumerating the
//      ENTIRE session corpus per request (~1s at a 2400-session history),
//      and its client fires one on every selection, hover-open, and
//      membership event while a catalog menu is open. The guard wraps the
//      refresh choke point: childless parents (per the live list) are never
//      asked, a parent is re-asked at most once per 2.5s, and refresh
//      starts are spaced 350ms apart.
// 11. desktop lineage click: the host's subagent chips open on hover only —
//      the count trigger carries no onClick, so a click does nothing. A
//      capture click shim translates a tap on a chip into the
//      mouseover/mouseout pair the host's own hover machinery already
//      understands, making click a proper toggle (ancestor crumbs keep
//      their navigate click).
// 12. narrow header styles: the plugin no longer draws or hides anything in
//      the session header. On 0.3.0 the Host header already carries the title
//      row (with the lineage chip), the session panel (subagents, background
//      jobs, environment) and the cost/usage cards other plugins mount. This
//      block keeps ONLY the narrow-screen rules that make that header usable
//      on a phone: the title row scrolls sideways instead of clipping, the
//      two chip rows keep their own width, and the view tabs scroll. The old
//      collector pill + full-width sheet are retired (CollectorPill returns
//      null and is no longer registered); the dead code below is kept for now.
// 13. list render throttle: the host's control stream pushes a whole-value
//      projection frame for EVERY projection change of EVERY attached
//      session — a running subagent's timing view changes on each
//      committed event, so a busy background fleet emits 50-150 frames/s.
//      Each frame used to mark the session LIST notifier dirty, and one
//      list rebuild walks every summary (2400+) plus an O(n^2) entry-cache
//      sweep — measured as ~90% of main-thread time while background
//      sessions streamed, freezing the page hard. The throttle keeps
//      values flowing into the per-session stores unchanged (seq-ordered,
//      nothing lost) and only schedules the list rebuild on a trailing
//      interval that adapts to the measured rebuild cost, so the page
//      stays interactive no matter how hard the background streams.
// 14. connection card: the host's bottom-left connection control reacts to
//      a click with nothing observable — the retry it requests dives back
//      into the same wedged transport, the recovery pill is an
//      unclickable div on a 2s timer, and the narrow rail/drawer sidebar
//      never renders the control at all. A plain-DOM chip anchors the
//      status at the bottom-left corner (surviving a frozen host React
//      tree, the same reason the network watch is plain DOM) and pops a
//      semi-persistent card: the card stays while the pointer is inside
//      it, auto-dismisses otherwise, and carries the two actions that do
//      work — an immediate reconnect through the connection service, and
//      a full manual page refresh, the one recovery a wedged page always
//      honors. The stuck/failed request watch (3) reports through this
//      same chip and card — a count-free badge on the chip, one collapsed
//      row per path plus the liveness probe inside the card — so network
//      warnings surface bottom-left and nowhere near the composer. A
//      quick drop-recover blip never pops the card: it opens only once an
//      outage has persisted a few seconds (or a probe has confirmed the
//      host is truly not answering), so a streaming page reconnecting
//      under load shows nothing but a brief "reconnected" chip. The chip
//      and card draw their surfaces, labels, borders and shadows from the
//      host's theme tokens (the same pair its menu surfaces use) — they
//      follow the active theme instead of the old fixed near-black fill,
//      and the shared probe toast rides the host's toast tokens; all of
//      it degrades to the previous literals on a host without the tokens.
// 15. list sync: the sidebar's history list is loaded by exactly one host
//      call per connection generation, and when that one call fails or
//      hangs the sidebar stays empty with nothing left to retry it — the
//      host folds the failure into a phase that never leaves "pending",
//      and its only re-pull is the next transport bounce. This feature is the missing recovery loop: the list
//      store's pending phase is watched, refreshList is re-driven on a
//      stepped backoff (reset by a transport recovery, the browser's
//      online event, or the page becoming visible), and the list POST —
//      which the host sends with no deadline at all — gets a fetch-layer
//      cap that doubles per consecutive timeout so a legitimately slow
//      host is never cut short twice at the same point. The failure
//      surfaces in the connection chip and card as one row with a
//      retry-now button; as an unwedgeable last resort (an attempt this
//      page never saw, so its fetch cannot be aborted), an idle page
//      reloads itself once per cooldown under the self-update feature's
//      idle rules.
// 16. conversation mode: the host half applies one plan-exhaustion policy to
//      every conversation, and its fallback lane is ordered data the user
//      owns. The General tab row opens a plain-DOM lane editor (drag or the
//      arrow buttons — the arrows exist so a keyboard or screen-reader user
//      can reorder without a pointer) that writes the lane back through the
//      settings namespace the host half reads, and shows the engine's own
//      read-only state (mode, waiting count, demoted routes) from its route.
//
// Optional features are toggled with localStorage keys (value "0" = off):
//   mfx-restart  (default on) — the ⟳ restart button
//   mfx-net      (default on) — stuck/failed request tracking, surfaced in the connection card
//   mfx-questions (default on) — the capped, scrollable question region
//   mfx-selfupdate (default on) — reload the page when the plugin is upgraded
//   mfx-agents   (default on) — the catalog-refresh guard + click-to-open chips
//   mfx-header   (default on) — the narrow-screen header styles (the collector pill is retired)
//   mfx-listthrottle (default on) — the session-list render throttle
//   mfx-conn     (default on) — the connection card with manual refresh
//   mfx-listsync (default on) — the session-list watchdog with auto-resync
//   mfx-conversationmode (default on) — the fallback-lane editor row
// Without a localStorage override, this plugin's own settings section decides
// the per-feature toggles (they take effect on next load).
var namespaceFlags = null;
var namespaceRevision;
var sectionListeners = [];
var loadNamespaceFlags = function () {};
var NAMESPACE_FLAG_KEYS = {
	restart: "restartEnabled",
	net: "netEnabled",
	questions: "questionsEnabled",
	selfupdate: "selfUpdateEnabled",
	agents: "agentsEnabled",
	header: "headerEnabled",
	listthrottle: "listThrottleEnabled",
	conn: "connectionCardEnabled",
	listsync: "listSyncEnabled",
	conversationmode: "conversationModeEnabled"
};
function flag(name, dflt) {
	try {
		var v = window.localStorage.getItem("mfx-" + name);
		if (v !== null) return v !== "0";
	} catch (e) {}
	var key = NAMESPACE_FLAG_KEYS[name];
	if (key && namespaceFlags && namespaceFlags[key] !== undefined) {
		return namespaceFlags[key] !== false;
	}
	return dflt;
}
// UI locale for every user-facing string in this bundle: "hans", "hant"
// or "en". The old per-section checks keyed on indexOf("zh") === 0,
// which served the Simplified strings to Traditional Chinese users
// (zh-Hant-TW, zh-TW, zh-HK, zh-MO). Subtag rule: a "hant" script tag or
// a TW/HK/MO region means Traditional; any other zh-* is Simplified
// (bare "zh" defaults to Simplified, the language's default script).
// Deliberately uncached: navigator.language is read per call, which
// keeps multi-boot test harnesses honest at a string-compare's cost.
function mfxUiLocale() {
	var lang = "";
	try { lang = String(navigator.language || "").toLowerCase(); } catch (e) {}
	if (lang.indexOf("zh") !== 0) return "en";
	if (lang.indexOf("hant") !== -1 || /^zh-(?:hant-)?(?:tw|hk|mo)(?:-|$)/.test(lang)) return "hant";
	return "hans";
}
// Every section keeps its short local helper name (T/netT/connT/mfxT)
// but hands its arguments to this shared resolver, so the call sites
// read Simplified, Traditional, English left to right.
function mfxTr(hans, hant, en) {
	var l = mfxUiLocale();
	return l === "hant" ? hant : l === "hans" ? hans : en;
}
	async function apply(ctx, config) {
		// One line a user (or their agent) can grep the console for to answer
		// "is the plugin even running on this page?" — the report that opens
		// this section was a page where it was not, and nothing else on the
		// page said so.
		try { console.info("[dsh-mobile-upgrade] " + BUILD + " active"); } catch (e) {}
		// The settings mirror is polled so the namespace switches stay in
		// sync with per-device localStorage overrides. During a connection
		// disturbance this is exactly the traffic that must not pile up:
		// one describe in flight at most, and an escalating backoff while
		// the host rejects, instead of a fresh attempt every 4s into a
		// reconnecting transport.
		var nsBusy = false;
		var nsFails = 0;
		loadNamespaceFlags = function () {
			if (nsBusy) return;
			nsBusy = true;
			var describe;
			try {
				if (!ctx.remote || !ctx.remote.settings || !ctx.remote.settings.describe) {
					nsBusy = false;
					return;
				}
				describe = Promise.resolve(ctx.remote.settings.describe());
			} catch (e) {
				nsBusy = false;
				return;
			}
			return describe.then(function (res) {
				nsBusy = false;
				nsFails = 0;
				var view = res && res.value !== undefined ? res.value : res;
				var namespaces = view && view.namespaces ? view.namespaces : [];
				for (var i = 0; i < namespaces.length; i++) {
					var entry = namespaces[i];
					if ((entry.ns || entry.name || entry.id) !== PLUGIN_ID) continue;
					if (entry.revision !== undefined) namespaceRevision = entry.revision;
					var value = entry.value !== undefined ? entry.value : entry;
					if (value && typeof value === "object") {
						namespaceFlags = value;
						// Persistent subscribers: these are repaint hooks that
						// must survive every refresh, not one-shot callbacks.
						sectionListeners.forEach(function (fn) {
							try { fn(); } catch (e) {}
						});
					}
					break;
				}
			}).catch(function () {
				nsBusy = false;
				nsFails++;
			});
		};
		var nsPoll = function () {
			loadNamespaceFlags();
			setTimeout(nsPoll, nsFails === 0 ? 4000 : Math.min(4000 * Math.pow(2, nsFails), 60000));
		};
		// Feature flags are read synchronously at mount; take the first mirror
		// (bounded) so a page loaded after a toggle change applies the stored
		// values. The poll below keeps later changes in sync.
		await Promise.race([
			loadNamespaceFlags() || Promise.resolve(),
			new Promise(function (resolve) { setTimeout(resolve, 2000); }),
		]);
		nsPoll();
		// Leading+trailing throttle for the document-wide observers below:
		// the first call in a quiet period runs at once so taps stay
		// snappy, and a burst — a streaming token flood, a reconnect resync —
		// collapses into a single trailing run instead of one full pass per
		// DOM mutation.
		function mfxThrottle(fn, ms) {
			var last = -Infinity;
			var timer = null;
			return function () {
				var now = Date.now();
				if (now - last >= ms) {
					last = now;
					fn();
					return;
				}
				if (timer) return;
				timer = setTimeout(function () {
					timer = null;
					last = Date.now();
					fn();
				}, ms - (now - last));
			};
		}
		// ---------- shared overlay home: plain-DOM overlays mount inside the app root ----------
		// The plugin's fixed-position plain-DOM overlays (the
		// toast, the self-update banner, the connection chip and card) used to
		// append to <body>. A skin breaks that arrangement without touching any
		// of this plugin's code: a video-background skin has to lift the app
		// container above its media layer (whale-fantasy ships
		// `body > #root { position: relative; z-index: 2 }` — its own docs call
		// this the skin's most load-bearing rule), and that turns #root into a
		// stacking context. A body-level overlay then sits outside that whole
		// context, so its z-index is compared against #root as a unit rather
		// than against the app's chrome: a body-level scrim once stacked above
		// the host's own opened sidebar and swallowed every tap in it (the
		// 2026-10-06 report; skin off, everything worked — the scrim is gone
		// with the retired drawer takeover, but the lesson generalizes to
		// every overlay this plugin still mounts).
		// Mounting each overlay in the same container the app lives in keeps
		// the designed order — chips and toast (90s) under the app's higher
		// layers, banner 200 above them — for any z-index a skin hands
		// #root. #root is the React mount container, not a React-managed
		// element: React appends its own children and leaves foreign trailing
		// nodes alone. position:fixed still spans the viewport because skins
		// only add z-index/position to #root, never transform/filter — the
		// containing-block trap the host's own fixed layers already document.
		// A navigation can still rebuild #root wholesale, so a
		// slow watchdog re-homes anything that rode the replaced tree.
		var overlayEls = [];
		function overlayHome() {
			return document.getElementById("root") || document.body;
		}
		function overlayMount(el) {
			overlayEls.push(el);
			overlayHome().appendChild(el);
		}
		setInterval(function () {
			var home = overlayHome();
			for (var i = 0; i < overlayEls.length; i++) {
				var el = overlayEls[i];
				if (el.parentElement !== home) home.appendChild(el);
			}
		}, 800);

		// ---------- shared toast (used by the network watch's probe below) ----------
		var toastEl = null;
		function toast(text) {
			if (!toastEl) {
				toastEl = document.createElement("div");
				// Colors ride the host's own toast tokens (the same pair its
				// toast renderer uses), so the probe toasts look native in
				// both themes; the literals are the pre-theme-host fallback.
				toastEl.style.cssText = "position:fixed;left:50%;bottom:88px;transform:translateX(-50%);" +
					"z-index:90;font-size:12px;color:var(--dsw-alias-toast-label,#eee);background:var(--dsw-alias-toast-bg,rgba(20,20,24,.88));" +
					"padding:5px 12px;border-radius:8px;max-width:76vw;white-space:nowrap;" +
					"overflow:hidden;text-overflow:ellipsis;pointer-events:none";
				overlayMount(toastEl);
			}
			toastEl.textContent = text;
			toastEl.style.display = "block";
			clearTimeout(toastEl._t);
			toastEl._t = setTimeout(function () { toastEl.style.display = "none"; }, 2200);
		}

		// ---------- 3. ⟳ restart — a settings.general.item row in the General tab ----------
		// The documented additive seat for General-section rows: the row draws
		// its own internals and writes through the plugin's restart route.
		if (flag("restart", true)) {
			function restartLabel() {
				try {
					var base = mfxTr("重启服务", "重新啟動服務", "Restart service");
					return base + " · v" + BUILD;
				} catch (e) { return "Restart service"; }
			}
			function restartConfirm() {
				try {
					return mfxTr(
						"重启 dsh 服务？页面将在服务恢复后自动刷新。",
						"重新啟動 dsh 服務？頁面將在服務恢復後自動重新整理。",
						"Restart the dsh service? The page reloads once it is back.");
				} catch (e) { return "Restart the dsh service?"; }
			}
			var RESTART_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"></path><path d="M21 3v5h-5"></path></svg>';
			function RestartIcon() {
				return React.createElement(
					"svg",
					{ width: "16", height: "16", viewBox: "0 0 24 24", fill: "none",
					  stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round",
					  strokeLinejoin: "round", "aria-hidden": "true" },
					React.createElement("path", { d: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" }),
					React.createElement("path", { d: "M21 3v5h-5" })
				);
			}
			function RestartGeneralItem() {
				return React.createElement(
					"button",
					{
						type: "button",
						title: restartLabel(),
						"aria-label": restartLabel(),
						style: {
							display: "flex", alignItems: "center", gap: "8px", width: "100%",
							margin: "2px 0", padding: "9px 12px", borderRadius: "8px",
							border: "1px solid rgba(128,128,128,.35)", background: "transparent",
							color: "inherit", cursor: "pointer", fontSize: "13px"
						},
						onClick: function () {
							if (!window.confirm(restartConfirm())) return;
							fetch(ROUTE_PREFIX + "/restart", { method: "POST" }).catch(function () {});
							var started = Date.now();
							var timer = setInterval(function () {
								fetch(ROUTE_PREFIX + "/ping", { cache: "no-store" })
									.then(function (r) {
										if (r.ok && Date.now() - started > 3000) {
											clearInterval(timer);
											location.reload();
										}
									})
									.catch(function () {});
							}, 1500);
						}
					},
					React.createElement(RestartIcon),
					restartLabel()
				);
			}
			ctx.slots.inject("settings.general.item", function () {
				return ctx.slots.register({
					name: "settings.general.item",
					id: "mfx-restart",
					order: 90
				}, RestartGeneralItem);
			});
		}
		// ---------- 9. self-update: a phone tab must not run yesterday's bundle ----------
		// The client bundle is served immutable per revision, so a page loaded
		// before an upgrade keeps running the old code until the page itself is
		// reloaded — on a phone, where a tab can sit in the background for days,
		// that is how a fix appears "not to work" while nobody is running it.
		// The boot manifest already records the revision this page booted with,
		// so the page can compare it against the revision the server publishes
		// now (fetched with no-store, or the cached HTML would answer) and get
		// itself onto the new build: silently once the page has been idle and
		// is not holding a half-typed draft, otherwise through a banner that
		// reloads on a tap.
		if (flag("selfupdate", true)) {
			var bootRev = null;
			try {
				var bootEntries = (window.__DSH_BOOT__ && window.__DSH_BOOT__.entries) || [];
				for (var be = 0; be < bootEntries.length; be++) {
					if (bootEntries[be] && bootEntries[be].id === PLUGIN_ID) bootRev = bootEntries[be].rev || null;
				}
			} catch (e) {}
			if (bootRev) {
				var lastTouch = Date.now();
				var noteTouch = function () { lastTouch = Date.now(); };
				document.addEventListener("pointerdown", noteTouch, true);
				document.addEventListener("keydown", noteTouch, true);
				var banner = null;
				var bannerShown = false;
				var reloading = false;
				// One banner for the whole page, whatever ran before. A re-apply
				// (config change, module reload) used to build a second banner
				// with the same id and leave the first in place, so a page that
				// was edited a few times accumulated a stack of them.
				var clearBanners = function () {
					var stale = document.querySelectorAll("#mfx-update-banner");
					for (var i = 0; i < stale.length; i++) {
						if (stale[i].parentNode) stale[i].parentNode.removeChild(stale[i]);
					}
					for (var j = overlayEls.length - 1; j >= 0; j--) {
						if (overlayEls[j] && overlayEls[j].id === "mfx-update-banner") overlayEls.splice(j, 1);
					}
				};
				clearBanners();
				var offerReload = function () {
					if (bannerShown) return;
					bannerShown = true;
					// Already told about this exact build: do not nag again.
					try {
						if (window.sessionStorage.getItem(BANNER_SEEN_KEY) === BUILD) return;
						window.sessionStorage.setItem(BANNER_SEEN_KEY, BUILD);
					} catch (e) {}
					clearBanners();
					var box = document.createElement("div");
					box.id = "mfx-update-banner";
					box.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);bottom:96px;" +
						"z-index:200;display:flex;align-items:center;gap:10px;max-width:88vw;" +
						"padding:8px 10px 8px 14px;border-radius:12px;" +
						"font-size:13px;line-height:18px;color:#fff;background:#3355dd;" +
						"box-shadow:0 6px 20px rgba(0,0,0,.35)";
					var go = document.createElement("button");
					go.type = "button";
					go.textContent = mfxTr("插件已更新到 v", "外掛已更新到 v", "Plugin updated to v") + BUILD
						+ mfxTr(" · 点此刷新", " · 點此重新整理", " · click to reload");
					go.style.cssText = "border:none;background:transparent;color:inherit;font:inherit;" +
						"cursor:pointer;padding:2px 0";
					go.addEventListener("click", function () { reloading = true; location.reload(); });
					var no = document.createElement("button");
					no.type = "button";
					no.setAttribute("aria-label", mfxTr("关闭提示", "關閉提示", "Dismiss"));
					no.textContent = "✕";
					no.style.cssText = "flex:none;border:none;background:transparent;color:inherit;" +
						"font-size:14px;line-height:1;cursor:pointer;opacity:.8;padding:4px";
					no.addEventListener("click", function () {
						bannerShown = true;
						if (box.parentNode) box.parentNode.removeChild(box);
					});
					box.appendChild(go);
					box.appendChild(no);
					banner = box;
					overlayMount(box);
				};
				var checkBuild = function () {
					if (reloading) return;
					var timer = setTimeout(function () { reloading = true; }, 8000);
					fetch("/", { cache: "no-store", credentials: "same-origin" }).then(function (r) {
						clearTimeout(timer);
						return r.ok ? r.text() : "";
					}).then(function (html) {
						if (!html || reloading) return;
						var m = new RegExp('"id"\\s*:\\s*"' + PLUGIN_ID + '"[^}]*?"rev"\\s*:\\s*"([^"]+)"').exec(html);
						if (!m || m[1] === bootRev) return;
						// a newer build is published: take it now if the page is
						// quiet, otherwise offer it — a reload must never eat a
						// draft someone is typing
						var idle = Date.now() - lastTouch > 45000;
						var el = document.activeElement;
						var typing = !!el && (/^(INPUT|TEXTAREA)$/.test(el.tagName)
							|| el.isContentEditable === true);
						if (idle && !typing && !document.hidden) {
							reloading = true;
							location.reload();
							return;
						}
						offerReload();
					}).catch(function () { clearTimeout(timer); });
				};
				setTimeout(checkBuild, 15000);
				setInterval(checkBuild, 120000);
				document.addEventListener("visibilitychange", function () {
					if (!document.hidden) setTimeout(checkBuild, 1500);
				});
			}
		}

		// Shared stuck/failed request state: section 7 fills it, the
		// connection card (7b) renders it. It lives in apply's scope so the
		// card can read it across the two independent feature gates — with
		// the watch off, the card simply never shows a network section.
		var netWatch = null;

		// ---------- 7. network watch: track stuck / failed /api/ requests ----------
		// The host talks to /api/... through window.fetch and some routes
		// (e.g. /api/session/list) hang or fail without UI feedback worth
		// reading. A thin wrapper around window.fetch tracks in-flight /api/
		// requests and remembers the ones that cross the stuck threshold or
		// fail outright. This feature no longer owns pixels next to the
		// composer: its old chip sat in the middle of the input row, lit up
		// precisely while the page was struggling, and a hover tooltip was
		// the only way to read what failed. The warnings now surface in the
		// bottom-left connection chip and card (7b), which already owns the
		// recovery actions; the probe keeps its old job of separating
		// "the service is alive, this route is slow" from "the host is not
		// answering at all".
		//
		// Storage is one entry per path, not one per occurrence: a poller
		// retrying into a disturbance used to stack a dozen identical rows
		// inside the 20s keep window, and the badge counted them. Now a
		// repeat failure only refreshes the row its path already owns — the
		// list answers "what", never "how many times" — and the only
		// count-like thing left anywhere is time (how long one request has
		// hung). Whether a failure means anything is decided in 7b: while a
		// probe is running, snapshot().probing is true so the card can blink
		// a test light instead of printing numbers.
		if (flag("net", true)) {
			var NET_STUCK_MS = 10000;
			var NET_KEEP_MS = 20000;
			var netT = function (zh, hant, en) {
				return mfxTr(zh, hant, en);
			};
			var netInflight = [];
			var netRecent = [];
			var netProbing = null; // { at, manual } while a liveness probe is in flight

			function netTrack(url) {
				var path = String(url).split("?")[0];
				var cut = path.indexOf("/api/");
				if (cut === -1) return null;
				var entry = { path: path.slice(cut), start: Date.now() };
				netInflight.push(entry);
				return entry;
			}
			function netSettle(entry, ok) {
				var i = netInflight.indexOf(entry);
				if (i === -1) return;
				netInflight.splice(i, 1);
				var ms = Date.now() - entry.start;
				if (!ok || ms > NET_STUCK_MS) {
					// One row per path: drop the path's previous entry (any
					// kind) before recording this one, so a retrying poller
					// refreshes a single row instead of stacking copies.
					var kept = [];
					for (var k = 0; k < netRecent.length; k++) {
						if (netRecent[k].path !== entry.path) kept.push(netRecent[k]);
					}
					netRecent = kept;
					netRecent.push({
						path: entry.path, ms: ms, ok: ok, at: Date.now(),
						confirmed: ok ? "alive" : "pending"
					});
					// a storm can still touch many distinct paths inside the
					// keep window — cap the list so the snapshot and row
					// build stay bounded
					if (netRecent.length > 50) netRecent = netRecent.slice(-50);
				}
			}
			if (!window.__mfxFetchPatched) {
				window.__mfxFetchPatched = true;
				var mfxOrigFetch = window.fetch.bind(window);
				window.fetch = function (input, init) {
					var url = typeof input === "string" ? input : (input && input.url) || "";
					var entry = netTrack(url);
					if (!entry) return mfxOrigFetch(input, init);
					return mfxOrigFetch(input, init).then(
						function (res) { netSettle(entry, !!(res && res.ok)); return res; },
						function (err) { netSettle(entry, false); throw err; }
					);
				};
			}
			function netToast(text) {
				toast(text);
			}
			// The liveness probe, shared by the card's button (manual — with
			// toasts) and the connection card's confirmation logic (silent).
			// Single-flight: a call while one is running resolves "busy"
			// without firing a second request (the manual tap still gets its
			// acknowledgement toast — a dead tap on the one control a wedged
			// user presses is worse than a repeated toast).
			function runNetProbe(manual) {
				if (netProbing) {
					if (manual) netToast("⏳ " + netT("正在探测服务…", "正在探測服務…", "Probing the service…"));
					return Promise.resolve("busy");
				}
				var t0 = Date.now();
				var ctl = new AbortController();
				var timer = setTimeout(function () { ctl.abort(); }, 5000);
				netProbing = { at: t0, manual: !!manual };
				if (manual) netToast("⏳ " + netT("正在探测服务…", "正在探測服務…", "Probing the service…"));
				var p;
				try {
					p = fetch(ROUTE_PREFIX + "/ping", { cache: "no-store", signal: ctl.signal });
				} catch (e) {
					// a fetch shim that throws synchronously never answers —
					// clear the latch (a stuck probing flag would wedge the
					// whole confirmation machine) and report it as unanswered
					clearTimeout(timer);
					netProbing = null;
					if (manual) netToast("✗ " + netT("服务无响应（5s 超时）——宿主可能卡死，可在 设置 → 通用 里重启服务", "服務無回應（5s 逾時）——宿主可能卡死，可在 設定 → 一般 裡重新啟動服務", "No answer within 5s — the host may be deadlocked; restart it from Settings → General"));
					return Promise.resolve("dead");
				}
				return p.then(
					function () {
						clearTimeout(timer);
						netProbing = null;
						if (manual) netToast("✓ " + netT("服务存活（ping " + (Date.now() - t0) + "ms）——卡住的是 API 路由本身", "服務存活（ping " + (Date.now() - t0) + "ms）——卡住的是 API 路由本身", "Service alive (ping " + (Date.now() - t0) + "ms) — the API route itself is stuck"));
						return "alive";
					},
					function () {
						clearTimeout(timer);
						netProbing = null;
						if (manual) netToast("✗ " + netT("服务无响应（5s 超时）——宿主可能卡死，可在 设置 → 通用 里重启服务", "服務無回應（5s 逾時）——宿主可能卡死，可在 設定 → 一般 裡重新啟動服務", "No answer within 5s — the host may be deadlocked; restart it from Settings → General"));
						return "dead";
					}
				);
			}
			// No pixel of this feature lives in the composer any more — the
			// connection card below reads the watch through this snapshot:
			// stuck (in flight past the threshold) and failed rows are the
			// warning surface; slow rows (settled ok but past the threshold —
			// like alive-confirmed failures, context only) never light
			// anything. Pruning by time happens here, so a failure ages out
			// even when nothing else settles afterwards.
			netWatch = {
				t: netT,
				probe: runNetProbe,
				// Probe said the host is alive: every pending failure was a
				// route hiccup (a busy streaming page, a slow route) — demote
				// the lot to dimmed context rows instead of an alarm.
				demoteAll: function () {
					for (var i = 0; i < netRecent.length; i++) {
						if (netRecent[i].confirmed === "pending") netRecent[i].confirmed = "alive";
					}
				},
				// The transport recovered: a clean slate, so a reconnect is
				// never followed by a stale warning badge or a stuck row from
				// a request that hung across the outage (the reported
				// "已重连 ⚠1" leftover was exactly this). In-flight tracking
				// is dropped too — their settles splice against an empty
				// list and are ignored.
				clearRecent: function () { netRecent = []; netInflight = []; },
				snapshot: function () {
					var now = Date.now();
					var cut = now - NET_KEEP_MS;
					if (netRecent.length > 0) {
						netRecent = netRecent.filter(function (r) { return r.at >= cut; });
					}
					var stuck = [];
					var seen = {};
					var i;
					for (i = 0; i < netInflight.length; i++) {
						var r = netInflight[i];
						if (now - r.start >= NET_STUCK_MS && !seen[r.path]) {
							seen[r.path] = true;
							stuck.push({ path: r.path, s: Math.round((now - r.start) / 1000) });
						}
					}
					var failed = [];
					var slow = [];
					var pending = stuck.length > 0;
					for (i = 0; i < netRecent.length; i++) {
						var e = netRecent[i];
						if (e.ok) {
							slow.push({ path: e.path, s: Math.round(e.ms / 1000) });
						} else {
							failed.push({ path: e.path, s: Math.round(e.ms / 1000), confirmed: e.confirmed });
							if (e.confirmed === "pending") pending = true;
						}
					}
					return {
						// t rides along because the conn card reads the snapshot
						// alone: netWatch.t is not reachable from there.
						t: netT,
						stuck: stuck,
						failed: failed,
						slow: slow,
						// warn, not a count: the chip says requests are
						// failing, never "N requests failed".
						warn: stuck.length + failed.length > 0,
						// pending: a confirmation probe could still change the
						// picture (unconfirmed failures, or anything hung).
						pending: pending,
						probing: !!netProbing
					};
				}
			};
			window.__mfxNetDebug = function () {
				return {
					patched: !!window.__mfxFetchPatched,
					inflight: netInflight.map(function (r) { return { p: r.path, ms: Date.now() - r.start }; }),
					recent: netRecent.length,
					probing: !!netProbing,
					surfaced: "conn-card"
				};
			};
		}

		// ---------- 7a. list sync: the session-list watchdog ----------
		// The sidebar's history list is loaded by exactly one host call per
		// connection generation (session-manager refreshList → a POST to
		// /api/session/list). When that one call fails — a lossy tunnel cuts
		// it, a reverse proxy answers 504, the response never arrives — the
		// manager folds the failure and stays there: the list store's phase
		// never leaves "pending", the sidebar renders empty, and nothing on
		// the page ever retries until the transport happens to bounce. The
		// same call can also HANG: the host sends it with no abort signal
		// and no deadline, so a wedged attempt holds the manager's
		// single-flight slot until the next transport bounce (the host's
		// handleConnected clears it there) — and a broken tunnel is
		// precisely what stops bouncing. On a large corpus these shapes
		// are routine, and the user-facing story is "the sidebar is empty
		// and stays empty".
		//
		// This feature is the missing recovery loop, plus the visibility
		// the failure never had:
		//
		//   - Detection: the session-list store's arrival phase ("pending" =
		//     never successfully loaded) is watched for the life of the
		//     page; pending past a short grace is a stuck list.
		//   - Sync: refreshList is re-driven on a stepped backoff (5s → 2min
		//     with jitter), reset by a transport recovery edge, the browser's
		//     online event, or the page becoming visible. The host's
		//     single-flight makes double-driving harmless; the pending phase
		//     makes it necessary.
		//   - The hang: a fetch layer gives the list POST the deadline the
		//     host never gave it, over BOTH the header and the body phase
		//     (the host's response.json() runs with none of its own, so a
		//     stalled 4 MB body would hold the slot long past "finished
		//     headers"). The cap starts at two minutes and doubles per
		//     consecutive timeout — a busy host legitimately
		//     needs longer, and cutting a six-minute build-up at the same
		//     two-minute point would loop forever — resetting on any OK
		//     answer. Aborting settles the manager's attempt, so the next
		//     retry can actually start instead of re-joining the hung one.
		//   - Visibility: the failure surfaces in the connection chip and
		//     card (7b) as one row with a retry-now button — the same place
		//     every other transport symptom lives. With the card feature
		//     off, the loop still runs; it just has no pixels.
		//   - Last resort: if the list has stayed pending for a long window
		//     WITHOUT this page ever seeing the request — an attempt that
		//     started before this patch installed, whose fetch cannot be
		//     aborted — an idle page reloads itself once per cooldown,
		//     under exactly the self-update feature's idle rules. A page
		//     whose requests ARE visible never auto-reloads: its hung
		//     attempt can be cut and re-driven, so a reload would only
		//     throw away an open conversation.
		var listWatch = null;
		if (flag("listsync", true)) {
			var LS_T = function (zh, hant, en) { return mfxTr(zh, hant, en); };
			var LS_WARN_MS = 15000;           // quiet grace before anything speaks
			var LS_ABORT_BASE_MS = 120000;    // first deadline for one list POST
			var LS_ABORT_MAX_MS = 960000;     // deadline growth ceiling
			var LS_BACKOFFS = [5000, 15000, 30000, 60000, 120000];
			var LS_STUCK_NOFETCH_MS = 480000; // pending this long with no seen request
			var LS_RELOAD_COOLDOWN_MS = 1800000;
			var LS_RELOAD_KEY = "mfx-listsync-reload";
			var LS_IDLE_MS = 45000;

			// State shared with the fetch layer below. It lives on window so
			// a plugin re-apply (a rebundled client reloading into the same
			// page, where the install guard below keeps the ONE existing
			// patch) keeps talking to the state object that patch writes,
			// not to a fresh one nothing updates.
			var lsShared = window.__mfxListSyncState;
			if (!lsShared) {
				lsShared = window.__mfxListSyncState = {
					everSeen: false, // a wrapped list request ran on this page
					inflight: 0,     // concurrent wrapped list requests on the wire
					nextCapMs: 0     // deadline for the next attempt (0 = base)
				};
			}
			if (!window.__mfxListAbortPatched) {
				window.__mfxListAbortPatched = true;
				var lsOrigFetch = window.fetch.bind(window);
				// Route shape: the page posts the DOCUMENT-RELATIVE route —
				// the connection layer builds "/api/session/list" and then
				// slices the leading slash off (rpc: `${channel}/${endpoint}`.slice(1)),
				// so the wire string is "api/session/list". Match that shape
				// with a boundary check (also tolerating a leading slash and
				// rejecting siblings like api/session/listfoo).
				var LS_ROUTE = "api/session/list";
				window.fetch = function (input, init) {
					var url = typeof input === "string" ? input : (input && input.url) || "";
					var method = String((init && init.method) || (input && input.method) || "GET");
					var path = String(url).split("?")[0];
					var at = path.indexOf(LS_ROUTE);
					var after = at === -1 ? "" : path.charAt(at + LS_ROUTE.length);
					if (at === -1 || method.toUpperCase() !== "POST"
						|| !(after === "" || after === "/" || after === "?")) {
						return lsOrigFetch(input, init);
					}
					var outer = init && init.signal ? init.signal : null;
					var inner = new AbortController();
					var onOuter = function () { inner.abort(outer.reason); };
					if (outer) {
						if (outer.aborted) inner.abort(outer.reason);
						else outer.addEventListener("abort", onOuter);
					}
					var lsInit = {};
					for (var k in (init || {})) lsInit[k] = init[k];
					lsInit.signal = inner.signal;
					var cap = lsShared.nextCapMs > 0
						? Math.min(LS_ABORT_MAX_MS, lsShared.nextCapMs) : LS_ABORT_BASE_MS;
					lsShared.everSeen = true;
					lsShared.inflight += 1;
					// Header-phase deadline: no headers within the cap is a
					// timeout, and the next attempt's cap doubles for it.
					var timer = setTimeout(function () {
						inner.abort(new Error("mfx-list-sync: list request cap " + Math.round(cap / 1000) + "s"));
						lsShared.nextCapMs = Math.min(LS_ABORT_MAX_MS, cap * 2);
					}, cap);
					// Body-phase deadline: on a 4 MB response over a lossy
					// tunnel, headers can arrive and the BODY still stall —
					// and the host's `await response.json()` runs with no
					// deadline and no signal, so that shape would hold the
					// manager's slot forever while looking finished to the
					// wire. Armed when headers arrive, retired when the read
					// SETTLES (clearing at call-start would make the window
					// zero-width, since the host starts the read at once and
					// the stall happens inside it); aborting the controller
					// rejects the stalled read, which folds exactly like any
					// other transport failure and releases the slot.
					var bodyTimer = null;
					var finish = function () {
						clearTimeout(timer);
						lsShared.inflight = Math.max(0, lsShared.inflight - 1);
						if (outer) outer.removeEventListener("abort", onOuter);
					};
					return lsOrigFetch(input, lsInit).then(
						function (res) {
							finish();
							if (!res || !res.ok) return res;
							lsShared.nextCapMs = 0;
							bodyTimer = setTimeout(function () {
								inner.abort(new Error("mfx-list-sync: list response body stalled past " + Math.round(cap / 1000) + "s"));
								lsShared.nextCapMs = Math.min(LS_ABORT_MAX_MS, cap * 2);
							}, cap);
							// Read-through view of the response: every member
							// passes to the real one; json/text return a
							// guarded read whose settle retires the deadline.
							return new Proxy(res, {
								get: function (target, prop) {
									if (prop === "json" || prop === "text") {
										var orig = target[prop];
										return function () {
											var read = Promise.resolve(orig.apply(target, arguments));
											var done = function () {
												if (bodyTimer) { clearTimeout(bodyTimer); bodyTimer = null; }
											};
											read.then(done, done);
											return read;
										};
									}
									var v = target[prop];
									return typeof v === "function" ? v.bind(target) : v;
								},
							});
						},
						function (err) { finish(); throw err; }
					);
				};
			}

			var lsSvc = ctx.sessions || null;
			var lsPhase = null;        // last seen list-store phase
			var lsPendingSince = 0;    // when the current pending episode began
			var lsAttempts = 0;        // recovery attempts this episode
			var lsNextAttemptAt = 0;
			var lsLastError = "";      // manager's folded failure code, if any
			var lsLastInput = Date.now(); // last pointer/key activity (idle rules; boot counts as touch)

			function lsManagerSnap() {
				try {
					var m = lsSvc && lsSvc.manager;
					if (m && typeof m.getListSnapshot === "function") return m.getListSnapshot() || null;
				} catch (e) {}
				return null;
			}
			// The re-drive entry point, resolved once from the faces this host
			// actually exposes: the public contract method is `refresh()`
			// (ISessions; the service hands it to the manager's refreshList),
			// and older/other builds may only carry the manager's method.
			// Neither face means this host cannot be re-driven at all — said
			// once in the console, never pretended with counting attempts.
			var lsDrive = null;
			var lsDriveWarned = false;
			(function () {
				try {
					if (lsSvc && typeof lsSvc.refresh === "function") {
						lsDrive = function () { return lsSvc.refresh(); };
						return;
					}
					var m = lsSvc && lsSvc.manager;
					if (m && typeof m.refreshList === "function") {
						lsDrive = function () { return m.refreshList(); };
					}
				} catch (e) {}
			})();
			function lsNoteInput() { lsLastInput = Date.now(); }
			// Any user input counts as activity for the idle rules — wheel,
			// scroll and pointermove too: a desktop user reading and scrolling
			// with no click or key for a minute is not idle, and an autonomous
			// reload must never land mid-scroll.
			document.addEventListener("pointerdown", lsNoteInput, true);
			document.addEventListener("keydown", lsNoteInput, true);
			document.addEventListener("wheel", lsNoteInput, { capture: true, passive: true });
			document.addEventListener("scroll", lsNoteInput, { capture: true, passive: true });
			document.addEventListener("pointermove", lsNoteInput, { capture: true, passive: true });
			function lsReadReloadStamp() {
				try { return parseInt(sessionStorage.getItem(LS_RELOAD_KEY) || "0", 10) || 0; } catch (e) { return 0; }
			}
			function lsIdle() {
				if (document.hidden) return false;
				if (Date.now() - lsLastInput < LS_IDLE_MS) return false;
				var el = document.activeElement;
				if (el && (/^(INPUT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable === true)) return false;
				return true;
			}

			function lsTickOnce() {
				var snap = null;
				try {
					snap = lsSvc && lsSvc.list && lsSvc.list.getSnapshot ? lsSvc.list.getSnapshot() : null;
				} catch (e) {}
				var phase = snap ? snap.phase : null;
				var now = Date.now();
				if (phase === "ready") {
					if (lsPhase === "pending") {
						try {
							console.info("[dsh-mobile-upgrade] list sync: session list ready after "
								+ Math.round((now - lsPendingSince) / 1000) + "s, "
								+ (snap.ids ? snap.ids.length : "?") + " rows");
						} catch (e) {}
					}
					lsPhase = "ready";
					lsAttempts = 0;
					lsNextAttemptAt = 0;
					lsLastError = "";
					return;
				}
				if (phase !== "pending") return; // no store yet: the host is still booting
				if (lsPhase !== "pending") {
					lsPhase = "pending";
					lsPendingSince = now;
					lsAttempts = 0;
					lsLastError = "";
					lsNextAttemptAt = now; // first attempt immediately
				}
				var mgr = lsManagerSnap();
				lsLastError = mgr && mgr.error && mgr.error.code ? String(mgr.error.code) : "";
				// "An attempt is running" means a wrapped list fetch is
				// actually on the wire — deliberately NOT the manager's
				// listState: that is host-internal shape (loading in flight,
				// error after a folded failure, and left at loading only by
				// assembly-fault rethrows), and it has changed across host
				// versions. The wire is the one signal that travels. A
				// manager stuck at loading with nothing on the wire is a
				// dead attempt, and it must retry.
				if (lsDrive === null) {
					if (!lsDriveWarned) {
						lsDriveWarned = true;
						try { console.warn("[dsh-mobile-upgrade] list sync: no refresh face on ctx.sessions (expected refresh()) — the watchdog cannot re-drive the list"); } catch (e) {}
					}
				} else if (lsShared.inflight === 0 && now >= lsNextAttemptAt) {
					lsAttempts += 1;
					var gap = LS_BACKOFFS[Math.min(lsAttempts - 1, LS_BACKOFFS.length - 1)];
					lsNextAttemptAt = now + Math.round(gap * (0.75 + Math.random() * 0.5));
					var p;
					try { p = lsDrive(); } catch (e) { p = null; }
					// The manager folds transport failures into results; a
					// throw here is atypical (assembly fault, or an older
					// host's rethrow shape) — the backoff loop is the
					// response, never an unhandled rejection.
					Promise.resolve(p).catch(function (err) {
						try {
							console.info("[dsh-mobile-upgrade] list sync: attempt " + lsAttempts
								+ " failed: " + ((err && err.message) || err));
						} catch (e) {}
					});
				}
				// Last-resort reload, only for a request this page never saw
				// (nothing of it is abortable — the manager's slot is held by
				// an attempt installed before this patch), only while idle,
				// once per cooldown. No stamp at all means never reloaded:
				// a page that opens straight into an unwedgeable hang waits
				// for the stuck window, not for a full cooldown epoch.
				var lastReload = lsReadReloadStamp();
				if (!lsShared.everSeen && now - lsPendingSince >= LS_STUCK_NOFETCH_MS
					&& lsIdle()
					&& (lastReload === 0 || now - lastReload >= LS_RELOAD_COOLDOWN_MS)) {
					try { sessionStorage.setItem(LS_RELOAD_KEY, String(now)); } catch (e) {}
					try { console.warn("[dsh-mobile-upgrade] list sync: unwedgeable hung list request, reloading the idle page"); } catch (e) {}
					location.reload();
				}
			}
			setInterval(function () {
				try { lsTickOnce(); } catch (e) {}
			}, 1000);
			// Recovery triggers: a fresh generation re-drives the host's own
			// pull, so ours should not lag behind it; the browser coming
			// online or the page becoming visible are the moments a tunnel
			// path typically returns.
			function lsForceRetry() { lsNextAttemptAt = 0; }
			(function () {
				var conn = null;
				try { if (typeof ctx.get === "function") conn = ctx.get("connection"); } catch (e) {}
				if (!conn && ctx.connection) conn = ctx.connection;
				if (conn && conn.state && typeof conn.state.subscribe === "function") {
					conn.state.subscribe(function () {
						try {
							if (conn.state.getSnapshot() === "connected") lsForceRetry();
						} catch (e) {}
					});
				}
			})();
			window.addEventListener("online", lsForceRetry);
			document.addEventListener("visibilitychange", function () {
				if (!document.hidden) lsForceRetry();
			});

			listWatch = {
				t: LS_T,
				// Read by the connection card's render tick (7b): the whole
				// stuck-list story in one object, or { active: false } while
				// the list has loaded (or the grace has not elapsed). t rides
				// along because the card reads the snapshot alone (the same
				// pattern the net watch uses) — a snapshot without it would
				// throw inside the card's render.
				snapshot: function () {
					if (lsPhase !== "pending") return { active: false, t: LS_T };
					var ms = Date.now() - lsPendingSince;
					if (ms < LS_WARN_MS) return { active: false, t: LS_T };
					var mgr = lsManagerSnap();
					return {
						t: LS_T,
						active: true,
						waitedSec: Math.round(ms / 1000),
						attempts: lsAttempts,
						inflightNow: lsShared.inflight > 0,
						error: mgr && mgr.error && mgr.error.code ? String(mgr.error.code) : "",
						reloadHint: !lsShared.everSeen && ms >= LS_STUCK_NOFETCH_MS
					};
				},
				// The card's retry-now button: the next tick (or this one)
				// starts a fresh attempt; the host's single-flight merges it
				// with anything already running.
				retryNow: function () {
					lsForceRetry();
					try { lsTickOnce(); } catch (e) {}
				}
			};
			window.__mfxListSyncDebug = function () {
				return {
					phase: lsPhase,
					pendingMs: lsPhase === "pending" ? Date.now() - lsPendingSince : 0,
					attempts: lsAttempts,
					nextAttemptIn: Math.max(0, lsNextAttemptAt - Date.now()),
					lastError: lsLastError,
					fetch: {
						everSeen: lsShared.everSeen,
						inflightCount: lsShared.inflight,
						nextCapMs: lsShared.nextCapMs
					}
				};
			};
		}

		// ---------- 7b. connection card: hover-kept status popup with manual refresh ----------
		// The host's own control is CSS-module-classed and React-rendered,
		// both of which fail exactly when this matters: a wedged host stops
		// re-rendering, and a rebundled host rehashes the classes. So this
		// feature is plain DOM on a fixed anchor (the network watch's own
		// reasoning) driven directly by the connection service's state
		// signal, which lives in the page and keeps firing through a host
		// freeze. The chip is the persistent status; the card above it is
		// the semi-persistent tooltip the host never had — pinned while the
		// pointer is inside it, auto-dismissed otherwise — and its buttons
		// are the actions the user can trust: reconnect now (through the
		// same connection service the host's control uses) and a full
		// manual refresh, which recovers even a page whose transport state
		// is beyond repair.
		//
		// The card also absorbs the network watch (7): a count-free badge on
		// the chip, one collapsed row per path (a retrying poller refreshes
		// its row instead of stacking copies) and the liveness probe inside
		// the card. The probe is also the alarm gate: a failure on a page
		// whose transport is up only escalates after a ping confirms the
		// host really stopped answering — while a probe is running, a
		// blinking light is the whole story (no numbers, no alarm). The card
		// stays closed when only the badge lights — the chip alone is the
		// "something is off" signal, and popping a panel per failed poller
		// would be exactly the composer interruption this merge removes. The
		// transport side got the same restraint: a drop-recover blip opens
		// nothing — the card appears only once an outage has persisted long
		// enough to matter (CONN_OUTAGE_CARD_MS), or a probe has confirmed
		// the wedged-host case this card was built for.
		if (flag("conn", true)) {
			var connT = function (zh, hant, en) {
				return mfxTr(zh, hant, en);
			};
			var CONN_RECOVERED_MS = 4000;
			var CONN_CARD_AUTO_MS = 12000;
			var CONN_RECOVER_AUTO_MS = 4000;
			var CONN_LEAVE_GRACE_MS = 1500;
			// A transport outage only earns the card takeover after persisting
			// this long: a streaming page under load blips drop→recover in a
			// couple of seconds and that blip used to pop the card over a
			// conversation that was never actually interrupted.
			var CONN_OUTAGE_CARD_MS = 3000;
			// Debounce between automatic confirmation probes, and the alarm
			// re-check interval once alarmed.
			var CONN_PROBE_GAP_MS = 15000;
			var CONN_STUCK_PROBE_GAP_MS = 30000;
			var CONN_ALARM_PROBE_GAP_MS = 8000;
			var CONN_PROBE_RESULT_HOLD_MS = 4000;
			var connStyle = document.createElement("style");
			connStyle.id = "mfx-conn-style";
			connStyle.textContent = [
				// The host indicator this feature replaces: its root element
				// carries both an _indicator_ fragment and _warning_/_success_
				// (CSS-module local names), so the pair match survives a class
				// rehash and simply stops matching (both controls show, a
				// benign degradation) if the host renames the locals.
				"[class*=\"_indicator_\"][class*=\"_warning_\"],",
				"[class*=\"_indicator_\"][class*=\"_success_\"] { display: none !important; }",
				// Surfaces, labels and shadows ride the host's theme tokens —
				// the same pair its menu surfaces use (--dsw-specific-menu +
				// the menu backdrop filter), so the chip reads as a native
				// light-surface control on light themes instead of a fixed
				// black pill. The literals are the pre-theme-host fallback:
				// without the tokens this degrades to the old dark look.
				"#mfx-conn-chip { position: fixed; left: 12px; bottom: 12px; z-index: 92; display: none;",
				"  align-items: center; gap: 7px; height: 30px; padding: 0 12px 0 10px; border-radius: 15px;",
				"  border: 1px solid var(--dsw-alias-border-l3, rgba(128,128,128,.4));",
				"  background: var(--dsw-specific-menu, rgba(24,24,28,.94));",
				"  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(14px));",
				"  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(14px));",
				"  color: var(--dsw-alias-label-primary, #eee);",
				"  font-family: inherit; font-size: 12px; font-weight: 500; line-height: 18px; cursor: pointer;",
				"  box-shadow: var(--dsw-elevation-panel, 0 4px 14px rgba(0,0,0,.3)); }",
				"#mfx-conn-chip[data-on=\"1\"] { display: inline-flex; }",
				"#mfx-conn-chip[data-state=\"disconnected\"] { border-color: rgba(214,88,80,.6); }",
				"#mfx-conn-chip[data-state=\"connecting\"] { border-color: rgba(214,138,48,.6); }",
				"#mfx-conn-chip[data-state=\"recovered\"] { border-color: rgba(84,178,106,.6); }",
				// net lighting: red only for a probe-confirmed dead host,
				// neutral grey for unconfirmed warnings (same specificity,
				// later rules — a warning must stay visible once the
				// transport itself is back, but it must not look like an
				// outage while a probe is still deciding)
				"#mfx-conn-chip[data-net=\"soft\"] { border-color: rgba(150,150,160,.6); }",
				"#mfx-conn-chip[data-net=\"err\"] { border-color: rgba(214,88,80,.7); }",
				"#mfx-conn-chip .mfx-conn-dot { width: 8px; height: 8px; border-radius: 50%; background: #54b26a; flex: none; }",
				"#mfx-conn-chip[data-state=\"disconnected\"] .mfx-conn-dot { background: #d65850; }",
				"#mfx-conn-chip[data-state=\"connecting\"] .mfx-conn-dot { background: #d68a30;",
				"  animation: mfx-conn-pulse 1.2s ease-in-out infinite; }",
				"#mfx-conn-chip[data-net=\"soft\"] .mfx-conn-dot { background: #b9bdc4; }",
				"#mfx-conn-chip[data-net=\"err\"] .mfx-conn-dot { background: #d65850; }",
				"#mfx-conn-chip .mfx-conn-badge { flex: none; display: none; padding: 1px 6px; border-radius: 8px;",
				"  font-size: 11px; font-weight: 600; line-height: 14px;",
				"  background: rgba(214,88,80,.16); border: 1px solid rgba(214,88,80,.5); }",
				// The blinking test light: while a liveness probe runs, the
				// badge is a pulsing dot — never a number.
				"#mfx-conn-chip .mfx-conn-badge[data-blink=\"1\"] { color: #d68a30;",
				"  background: transparent; border-color: transparent;",
				"  animation: mfx-conn-pulse 1s ease-in-out infinite; }",
				"@keyframes mfx-conn-pulse { 0%, 100% { opacity: .25; } 50% { opacity: 1; } }",
				"#mfx-conn-card { position: fixed; left: 12px; bottom: 48px; z-index: 93;",
				"  width: min(320px, calc(100vw - 24px)); box-sizing: border-box; padding: 14px; border-radius: 14px;",
				"  border: 1px solid var(--dsw-alias-border-l3, rgba(128,128,128,.4));",
				"  background: var(--dsw-specific-menu, rgba(24,24,28,.96));",
				"  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(14px));",
				"  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(14px));",
				"  color: var(--dsw-alias-label-primary, #eee);",
				"  font-family: inherit; font-size: 13px; line-height: 20px;",
				"  box-shadow: var(--dsw-elevation-panel, 0 8px 28px rgba(0,0,0,.4));",
				"  display: none; }",
				"#mfx-conn-card[data-open=\"1\"] { display: block; }",
				"#mfx-conn-card .mfx-conn-head { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; }",
				"#mfx-conn-card .mfx-conn-title { flex: 1; min-width: 0; font-weight: 600; font-size: 13px; }",
				"#mfx-conn-card .mfx-conn-x { flex: none; width: 24px; height: 24px; display: inline-flex;",
				"  align-items: center; justify-content: center; border: none; border-radius: 6px; background: transparent;",
				"  color: inherit; font-size: 14px; line-height: 1; cursor: pointer; }",
				"#mfx-conn-card .mfx-conn-x:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.1)); }",
				"#mfx-conn-card .mfx-conn-body { margin: 0 0 12px; color: var(--dsw-alias-label-secondary, rgba(238,238,238,.72)); }",
				"#mfx-conn-card .mfx-conn-actions { display: flex; gap: 8px; }",
				"#mfx-conn-card .mfx-conn-btn { flex: 1; height: 32px; border-radius: 8px;",
				"  border: 1px solid var(--dsw-alias-border-l3, rgba(128,128,128,.4)); background: transparent;",
				"  color: var(--dsw-alias-label-primary, #eee);",
				"  font-family: inherit; font-size: 12px; font-weight: 500; cursor: pointer; }",
				"#mfx-conn-card .mfx-conn-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.08)); }",
				"#mfx-conn-card .mfx-conn-btn.mfx-conn-primary { background: var(--dsw-alias-button-info-fill, #4f7cd6); border-color: var(--dsw-alias-button-info-fill, #4f7cd6); color: var(--dsw-alias-label-on-color, #fff); }",
				"#mfx-conn-card .mfx-conn-btn.mfx-conn-primary:hover { background: var(--dsw-alias-button-info-hover, #5d89de); }",
				"#mfx-conn-card .mfx-conn-net { display: none; margin: 12px 0; padding-top: 10px;",
				"  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); }",
				"#mfx-conn-card .mfx-conn-net[data-on=\"1\"] { display: block; }",
				"#mfx-conn-card .mfx-conn-nethead { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; }",
				"#mfx-conn-card .mfx-conn-nettitle { flex: 1; min-width: 0; font-weight: 600; font-size: 12px; }",
				"#mfx-conn-card .mfx-conn-netprobe { flex: none; height: 22px; padding: 0 10px; border-radius: 6px;",
				"  border: 1px solid var(--dsw-alias-border-l3, rgba(128,128,128,.4)); background: transparent;",
				"  color: var(--dsw-alias-label-primary, #eee);",
				"  font-family: inherit; font-size: 11px; cursor: pointer;",
				"  display: inline-flex; align-items: center; gap: 5px; }",
				"#mfx-conn-card .mfx-conn-netprobe:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.08)); }",
				// The probe button's own light: grey idle, blinking amber while
				// the probe runs, green/red for a few seconds on the result —
				// the "testing" signal the badge shows on the chip.
				"#mfx-conn-card .mfx-probe-light { width: 7px; height: 7px; border-radius: 50%;",
				"  background: rgba(150,150,160,.45); flex: none; }",
				"#mfx-conn-card .mfx-probe-light[data-state=\"probing\"] { background: #d68a30;",
				"  animation: mfx-conn-pulse .9s ease-in-out infinite; }",
				"#mfx-conn-card .mfx-probe-light[data-state=\"ok\"] { background: #54b26a; }",
				"#mfx-conn-card .mfx-probe-light[data-state=\"dead\"] { background: #d65850; }",
				// The session-list sync row (7a): one line between the body
				// and the network section, hidden entirely while the list
				// store reports a successful load (or while 7a is off).
				"#mfx-conn-card .mfx-conn-sync { display: none; margin: 0 0 12px; }",
				"#mfx-conn-card .mfx-conn-sync[data-on=\"1\"] { display: block; }",
				"#mfx-conn-card .mfx-conn-syncrow { display: flex; align-items: center; gap: 8px;",
				"  font-size: 12px; line-height: 18px; min-width: 0;",
				"  color: var(--dsw-alias-label-secondary, rgba(238,238,238,.72)); }",
				"#mfx-conn-card .mfx-conn-synctext { flex: 1; min-width: 0;",
				"  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
				"#mfx-conn-card .mfx-conn-syncbtn { flex: none; height: 26px; padding: 0 10px;",
				"  border-radius: 8px; border: 1px solid var(--dsw-alias-border-l3, rgba(128,128,128,.4));",
				"  background: transparent; color: var(--dsw-alias-label-primary, #eee);",
				"  font-family: inherit; font-size: 12px; line-height: 16px; cursor: pointer; }",
				"#mfx-conn-card .mfx-conn-syncbtn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.08)); }",
				"#mfx-conn-card .mfx-conn-netlist { max-height: 132px; overflow-y: auto;",
				"  overscroll-behavior: contain; font-size: 11px; line-height: 17px;",
				"  color: var(--dsw-alias-label-secondary, rgba(238,238,238,.72)); }",
				"#mfx-conn-card .mfx-conn-netrow { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
				// Confirmed-alive failures and slow rows are context, not news:
				// dimmed, still one row per path.
				"#mfx-conn-card .mfx-conn-netrow[data-dim=\"1\"] { opacity: .45; }",
				"#mfx-conn-card .mfx-conn-netrow .mfx-row-mark[data-blink=\"1\"] {",
				"  animation: mfx-conn-pulse 1s ease-in-out infinite; }",
				"@media (max-width: 1023px) {",
				"  #mfx-conn-chip { left: 10px; bottom: calc(env(safe-area-inset-bottom, 0px) + 84px); }",
				"  #mfx-conn-card { left: 10px; bottom: calc(env(safe-area-inset-bottom, 0px) + 118px); }",
				"}"
			].join("\n");
			document.head.appendChild(connStyle);

			var connChip = document.createElement("button");
			connChip.type = "button";
			connChip.id = "mfx-conn-chip";
			connChip.setAttribute("aria-label", connT("连接与网络状态", "連線與網路狀態", "Connection and network status"));
			connChip.setAttribute("aria-haspopup", "dialog");
			connChip.setAttribute("aria-expanded", "false");
			var connChipDot = document.createElement("span");
			connChipDot.className = "mfx-conn-dot";
			var connChipLabel = document.createElement("span");
			connChip.appendChild(connChipDot);
			connChip.appendChild(connChipLabel);
			var connChipBadge = document.createElement("span");
			connChipBadge.className = "mfx-conn-badge";
			connChip.appendChild(connChipBadge);

			var connCard = document.createElement("div");
			connCard.id = "mfx-conn-card";
			connCard.setAttribute("role", "status");
			var connHead = document.createElement("div");
			connHead.className = "mfx-conn-head";
			var connTitle = document.createElement("span");
			connTitle.className = "mfx-conn-title";
			var connX = document.createElement("button");
			connX.type = "button";
			connX.className = "mfx-conn-x";
			connX.setAttribute("aria-label", connT("关闭", "關閉", "Close"));
			connX.textContent = "✕";
			connHead.appendChild(connTitle);
			connHead.appendChild(connX);
			var connBody = document.createElement("div");
			connBody.className = "mfx-conn-body";
			// The session-list sync row (7a): the stuck-list story with its
			// own retry-now button. Hidden entirely while the list store
			// reports a successful load (or while the list-sync feature is
			// off — then listWatch is null and the row never turns on).
			var connSync = document.createElement("div");
			connSync.className = "mfx-conn-sync";
			connSync.setAttribute("data-on", "0");
			var connSyncRow = document.createElement("div");
			connSyncRow.className = "mfx-conn-syncrow";
			var connSyncText = document.createElement("span");
			connSyncText.className = "mfx-conn-synctext";
			var connSyncBtn = document.createElement("button");
			connSyncBtn.type = "button";
			connSyncBtn.className = "mfx-conn-syncbtn";
			connSyncRow.appendChild(connSyncText);
			connSyncRow.appendChild(connSyncBtn);
			connSync.appendChild(connSyncRow);
			connSyncBtn.addEventListener("click", function (e) {
				e.stopPropagation();
				try { if (listWatch && listWatch.retryNow) listWatch.retryNow(); } catch (err) {}
			});
			// The network section: the stuck/failed request list the old
			// composer chip used to carry as a hover tooltip, plus the
			// liveness probe. Hidden entirely while the watch reports
			// nothing (or while the watch feature is off).
			var connNet = document.createElement("div");
			connNet.className = "mfx-conn-net";
			connNet.setAttribute("data-on", "0");
			var connNetHead = document.createElement("div");
			connNetHead.className = "mfx-conn-nethead";
			var connNetTitle = document.createElement("span");
			connNetTitle.className = "mfx-conn-nettitle";
			var connNetProbe = document.createElement("button");
			connNetProbe.type = "button";
			connNetProbe.className = "mfx-conn-netprobe";
			// The probe button carries its own light (blink while probing,
			// green/red for a moment on the result) and a separate text node,
			// so a re-render can update the label without wiping the light.
			var connProbeLight = document.createElement("span");
			connProbeLight.className = "mfx-probe-light";
			connProbeLight.setAttribute("data-state", "idle");
			var connProbeText = document.createTextNode("");
			connNetProbe.appendChild(connProbeLight);
			connNetProbe.appendChild(connProbeText);
			var connNetList = document.createElement("div");
			connNetList.className = "mfx-conn-netlist";
			connNetHead.appendChild(connNetTitle);
			connNetHead.appendChild(connNetProbe);
			connNet.appendChild(connNetHead);
			connNet.appendChild(connNetList);
			connNetProbe.addEventListener("click", function (e) {
				e.stopPropagation();
				try {
					if (netWatch && netWatch.probe) {
						netWatch.probe(true).then(function (r) { connOnProbeResult(r, true); });
					}
				} catch (err) {}
			});
			var connActions = document.createElement("div");
			connActions.className = "mfx-conn-actions";
			var connReconnectBtn = document.createElement("button");
			connReconnectBtn.type = "button";
			connReconnectBtn.className = "mfx-conn-btn";
			var connRefreshBtn = document.createElement("button");
			connRefreshBtn.type = "button";
			connRefreshBtn.className = "mfx-conn-btn mfx-conn-primary";
			connActions.appendChild(connReconnectBtn);
			connActions.appendChild(connRefreshBtn);
			connCard.appendChild(connHead);
			connCard.appendChild(connBody);
			connCard.appendChild(connSync);
			connCard.appendChild(connNet);
			connCard.appendChild(connActions);
			overlayMount(connChip);
			overlayMount(connCard);

			var connSvc = null;
			var connState = "connected";
			var connRecoveredUntil = 0;
			var connCardOpen = false;
			var connCardOpenedAt = 0;
			var connPointerIn = false;
			var connPointerLeftAt = 0;
			var connHoverOpenedAt = 0;
			var connNetSig = "";
			// Probe-confirmed alarm state: a failure never alarms on its own
			// (a busy streaming page produces failures while the host is
			// perfectly alive) — the automatic probe must come back dead
			// twice before the red state, the manual probe once (the user
			// asked the question, one answer is enough).
			var connOutageAt = 0;
			var connAlarm = false;
			var connAutoProbeAt = 0;
			var connStrikes = 0;
			var connConfirmAt = 0;
			var connLastProbeResult = null;

			function connEffState() {
				if (connState === "connected") return Date.now() < connRecoveredUntil ? "recovered" : "connected";
				return connState;
			}
			function connRender() {
				var eff = connEffState();
				// The watch is read live on every render (the 500ms tick):
				// stuck and failed requests light the chip without any wiring
				// from the fetch wrapper, and age out as they expire.
				var net = null;
				try { net = netWatch ? netWatch.snapshot() : null; } catch (e) { net = null; }
				// The session-list watchdog (7a) is read the same way: live
				// on every render tick, no wiring from the recovery loop.
				var ls = null;
				try { ls = listWatch ? listWatch.snapshot() : null; } catch (e) { ls = null; }
				var listBad = !!(ls && ls.active);
				// Net warnings only speak while the transport itself is up —
				// during an outage the transport states own the chip and the
				// card, and the failure rows are its symptoms, not news. A
				// latched alarm keeps speaking even after its evidence rows
				// age out (it clears only by a successful probe or recovery).
				// A stuck session list speaks in the same window — it is the
				// one failure the user can actually name — but stays a soft
				// tone: the transport is up and retries are running.
				var netWarn = eff === "connected" && (connAlarm || !!(net && net.warn));
				var netAlarm = !!(netWarn && connAlarm);
				var netProbing = !!(net && net.probing);
				connChip.setAttribute("data-state", eff);
				connChip.setAttribute("data-on", (eff !== "connected" || netWarn || listBad) ? "1" : "0");
				connChip.setAttribute("data-net",
					netAlarm ? "err" : ((netWarn || listBad) ? "soft" : "0"));
				connChip.setAttribute("aria-expanded", connCardOpen ? "true" : "false");
				if (eff === "connected" && netWarn) {
					// Transport healthy, requests not: name the state, never
					// count the occurrences.
					connChipLabel.textContent = netAlarm
						? net.t("服务无响应", "服務無回應", "Service not responding")
						: net && net.stuck.length > 0
						? net.t("有请求卡住", "有請求卡住", "Requests stuck")
						: net.t("有请求失败", "有請求失敗", "Requests failing");
				} else if (eff === "connected" && listBad) {
					connChipLabel.textContent = ls.t("会话列表未加载", "會話清單未載入", "Session list not loaded");
				} else {
					connChipLabel.textContent = eff === "disconnected"
						? connT("连接已断开", "連線已斷開", "Disconnected")
						: eff === "connecting" ? connT("自动重连中", "自動重連中", "Reconnecting")
						: connT("已重连", "已重連", "Reconnected");
				}
				if (netProbing && netWarn) {
					// While a liveness probe is running the badge IS the
					// blinking test light — a pulse, not a number. This wins
					// over the static alarm badge too: during an alarm
					// re-check the blink is the live "testing" signal (the
					// red border and label keep carrying the alarm).
					connChipBadge.style.display = "inline";
					connChipBadge.setAttribute("data-blink", "1");
					connChipBadge.textContent = "●";
					connChipBadge.title = net.t("正在探测服务…", "正在探測服務…", "Probing the service…");
				} else if (netAlarm) {
					// Probe-confirmed dead host: the one state that earns the
					// static warning badge — still no number on it.
					connChipBadge.style.display = "inline";
					connChipBadge.removeAttribute("data-blink");
					connChipBadge.textContent = "⚠";
					connChipBadge.title = net.t("服务对探测请求无响应", "服務對探測請求無回應", "Service not answering probes");
				} else {
					connChipBadge.style.display = "none";
					connChipBadge.removeAttribute("data-blink");
					connChipBadge.textContent = "";
					connChipBadge.title = "";
				}
				if (netAlarm) {
					connTitle.textContent = net.t("服务无响应", "服務無回應", "Service not responding");
					connBody.textContent = net.t("连接看似正常，但服务对探测请求没有回应，页面可能已经僵死。手动刷新是始终可靠的恢复方式。",
						"連線看似正常，但服務對探測請求沒有回應，頁面可能已經僵死。手動重新整理是始終可靠的恢復方式。",
						"The connection looks up, but the service is not answering probes — the page may be wedged. A manual refresh always recovers.");
				} else {
					connTitle.textContent = eff === "disconnected"
						? connT("连接已断开", "連線已斷開", "Disconnected")
						: eff === "connecting" ? connT("正在自动重连", "正在自動重連", "Reconnecting") + "…"
						: connT("已重新连接", "已重新連線", "Reconnected");
					connBody.textContent = eff === "disconnected"
						? connT("与服务器的连接已断开，网络恢复后会自动重试；长时间未恢复时，手动刷新可以完整重建页面。",
							"與伺服器的連線已斷開，網路恢復後會自動重試；長時間未恢復時，手動重新整理可以完整重建頁面。",
							"The connection to the server is down; retries resume automatically once the network returns. If it stays down, a manual refresh rebuilds the page fully.")
						: eff === "connecting"
						? connT("连接中断，正在自动重试。若反复重连无效，手动刷新是始终可靠的恢复方式。",
							"連線中斷，正在自動重試。若反覆重連無效，手動重新整理是始終可靠的恢復方式。",
							"The connection dropped and automatic retries are running. If reconnecting keeps changing nothing, a manual refresh always recovers.")
						: connT("连接已恢复，会话数据正在自动同步。", "連線已恢復，會話資料正在自動同步。", "The connection is back; session data is resyncing automatically.");
				}
				connReconnectBtn.style.display = eff === "recovered" ? "none" : "";
				connReconnectBtn.textContent = "⟳ " + connT("立即重连", "立即重連", "Reconnect now");
				connRefreshBtn.textContent = "↻ " + connT("手动刷新", "手動重新整理", "Manual refresh");
				// The probe light: blinking while a probe runs, green/red for
				// a moment on the result, grey idle — render-driven, no
				// timers of its own.
				var lightState = "idle";
				if (netProbing) lightState = "probing";
				else if (connLastProbeResult
					&& Date.now() - connLastProbeResult.at < CONN_PROBE_RESULT_HOLD_MS) {
					lightState = connLastProbeResult.state;
				}
				if (connProbeLight.getAttribute("data-state") !== lightState) {
					connProbeLight.setAttribute("data-state", lightState);
				}
				// The line set and its signature are built on every render
				// tick (bounded: at most the in-flight requests plus one entry
				// per distinct failed/slow path), but the row DOM is rebuilt
				// only when the signature actually changed: a streaming page
				// settles many requests per second, and rebuilding identical
				// rows would churn layout for nothing. Rows are built with
				// text nodes — the paths come from live fetch URLs.
				var lines = [];
				if (net) {
					var si;
					for (si = 0; si < net.stuck.length; si++) {
						lines.push({ m: "⏳", p: net.stuck[si].path, s: net.stuck[si].s + "s", blink: true, dim: false });
					}
					var fi;
					for (fi = 0; fi < net.failed.length; fi++) {
						lines.push({ m: "✗", p: net.failed[fi].path,
							s: net.t("失败", "失敗", "failed"),
							blink: false, dim: net.failed[fi].confirmed === "alive" });
					}
					var li;
					for (li = 0; li < net.slow.length; li++) {
						lines.push({ m: "◔", p: net.slow[li].path, s: net.slow[li].s + "s", blink: false, dim: true });
					}
				}
				if (lines.length === 0 && !netAlarm) {
					connNet.setAttribute("data-on", "0");
					// Wipe on the transition to hidden, so a section that
					// re-opens later (new failure, alarm) never resurrects
					// rows whose records are already gone.
					if (connNetSig !== "") {
						connNetSig = "";
						while (connNetList.firstChild) connNetList.removeChild(connNetList.firstChild);
					}
				} else {
					// An alarm keeps the section on even after its evidence
					// rows age out — it stays until a probe answers. Stale
					// rows cannot survive here: when the signature changes
					// (including to empty) the rebuild below wipes the list,
					// and when the section was already hidden the wipe
					// happened on that hidden transition.
					connNet.setAttribute("data-on", "1");
					var sig = lines.map(function (l) {
						return l.m + "|" + l.p + "|" + l.s + "|" + (l.blink ? "b" : "") + (l.dim ? "d" : "");
					}).join("\n");
					if (sig !== connNetSig) {
						connNetSig = sig;
						connNetTitle.textContent = net.t("网络请求", "網路請求", "Network requests");
						connProbeText.nodeValue = net.t("探测服务", "探測服務", "Probe");
						while (connNetList.firstChild) connNetList.removeChild(connNetList.firstChild);
						for (var ri = 0; ri < lines.length; ri++) {
							var row = document.createElement("div");
							row.className = "mfx-conn-netrow";
							if (lines[ri].dim) row.setAttribute("data-dim", "1");
							var mark = document.createElement("span");
							mark.className = "mfx-row-mark";
							mark.textContent = lines[ri].m;
							if (lines[ri].blink) mark.setAttribute("data-blink", "1");
							row.appendChild(mark);
							row.appendChild(document.createTextNode(" " + lines[ri].p + " · " + lines[ri].s));
							row.title = lines[ri].p;
							connNetList.appendChild(row);
						}
					}
				}
				// The sync row: rebuilt every tick while it is visible (it is
				// one text node — cheap), hidden the moment the list store
				// reports a successful load. The retry count is the one
				// number this card shows anywhere: it is the recovery loop's
				// own progress, not an occurrence count of failures.
				if (ls) {
					connSync.setAttribute("data-on", listBad ? "1" : "0");
					if (listBad) {
						var txt = ls.t("会话列表未加载", "會話清單未載入", "Session list not loaded");
						if (ls.attempts > 0) {
							txt += " · " + ls.t("已重试 ", "已重試 ", "retried ") + ls.attempts
								+ ls.t(" 次", " 次", "×");
						}
						if (ls.error) txt += " · " + ls.error;
						txt += ls.inflightNow
							? " · " + ls.t("正在加载…", "正在載入…", "loading…")
							: " · " + ls.waitedSec + "s";
						if (ls.reloadHint) {
							txt += " · " + ls.t("长时间无进展——建议手动刷新页面",
								"長時間無進展——建議手動重新整理頁面",
								"no progress for a long while — a manual refresh is advised");
						}
						connSyncText.textContent = txt;
						connSyncBtn.textContent = "⟳ " + ls.t("重试", "重試", "Retry");
					}
				}
				connCard.setAttribute("data-open", connCardOpen ? "1" : "0");
			}
			function connOpenCard() {
				if (!connCardOpen) {
					connCardOpen = true;
					connCardOpenedAt = Date.now();
					// A stale pointer-leave stamp from a previous open would
					// close this one through the grace path before its own
					// lifetime has meaning (a touch tap right after a hover
					// dismissal is the reported sequence).
					connPointerLeftAt = 0;
				}
				connRender();
			}
			function connCloseCard() {
				connCardOpen = false;
				connRender();
			}
			connChip.addEventListener("click", function (e) {
				e.stopPropagation();
				// A mouse hover opens the card through pointerenter below; a
				// click landing within the hover-open race window must not
				// toggle it straight back closed. Only hover-originated opens
				// carry the stamp, so repeated taps keep toggling normally.
				if (connCardOpen && connHoverOpenedAt > 0 && Date.now() - connHoverOpenedAt < 350) return;
				if (connCardOpen) connCloseCard();
				else connOpenCard();
			});
			function connPin(inside, mouse) {
				connPointerIn = inside;
				if (!inside && mouse) {
					connPointerLeftAt = Date.now();
					// Re-baseline the auto-dismiss clock on leave: a card
					// pinned past its auto window must fall to the leave
					// grace, not snap shut by an already-expired auto timer.
					if (connCardOpen) connCardOpenedAt = Date.now();
				}
			}
			connChip.addEventListener("pointerenter", function (e) {
				// Only a real mouse hover previews the card; a touch tap's
				// synthetic enter would otherwise open the card ahead of the
				// click that is supposed to toggle it (open-then-close in one
				// tap, stranding touch users with no way back in).
				if (e.pointerType !== "mouse") return;
				connPin(true, true);
				if (!connCardOpen) {
					connHoverOpenedAt = Date.now();
					connOpenCard();
				}
			});
			connChip.addEventListener("pointerleave", function (e) { connPin(false, e.pointerType === "mouse"); });
			connCard.addEventListener("pointerenter", function (e) {
				connPin(true, e.pointerType === "mouse");
				// Pinning re-arms the auto-dismiss clock: without this, a card
				// hovered past its auto window would snap shut on leave
				// instead of honouring the leave grace.
				if (connCardOpen) connCardOpenedAt = Date.now();
			});
			connCard.addEventListener("pointerleave", function (e) { connPin(false, e.pointerType === "mouse"); });
			connX.addEventListener("click", function (e) {
				e.stopPropagation();
				connCloseCard();
			});
			document.addEventListener("pointerdown", function (e) {
				if (!connCardOpen) return;
				var t = e.target;
				if (t && t.closest && (t.closest("#mfx-conn-card") || t.closest("#mfx-conn-chip"))) return;
				connCloseCard();
			}, true);
			connReconnectBtn.addEventListener("click", function () {
				try { if (connSvc && typeof connSvc.reconnect === "function") connSvc.reconnect(); } catch (e) {}
			});
			connRefreshBtn.addEventListener("click", function () { location.reload(); });
			// One steady tick owns the timed behaviours (outage persistence,
			// probe confirmation, recovery expiry, auto-dismiss) so they run
			// even while the host tree is frozen.
			setInterval(function () {
				try {
					var now = Date.now();
					var eff = connEffState();
					// A real outage earns the card takeover only after it has
					// persisted past CONN_OUTAGE_CARD_MS (see connOnState):
					// short drop-recover blips never take the card over a
					// conversation that was never actually interrupted. The
					// stamp is consumed by the auto-open, so a dismissal
					// sticks — the chip alone keeps carrying the state for
					// the rest of the episode.
					if (connOutageAt > 0 && eff !== "recovered" && !connCardOpen
						&& now - connOutageAt >= CONN_OUTAGE_CARD_MS) {
						connOpenCard();
						connOutageAt = 0;
					}
					connProbeConfirmTick(now);
					if (connCardOpen && !connPointerIn) {
						var auto = eff === "recovered" ? CONN_RECOVER_AUTO_MS : CONN_CARD_AUTO_MS;
						if (now - connCardOpenedAt > auto) connCloseCard();
						else if (connPointerLeftAt > 0
							&& now - connPointerLeftAt > CONN_LEAVE_GRACE_MS
							&& now - connCardOpenedAt > CONN_LEAVE_GRACE_MS) connCloseCard();
					}
					connRender();
				} catch (e) {}
			}, 500);
			// Probe-confirmed alarms. A failure (or a request hanging past
			// the stuck threshold) never escalates on its own — a busy
			// streaming page produces both while the host is perfectly
			// alive, and those were the false positives this logic exists
			// for. The watch asks the plugin's own ping route instead; only
			// a probe that gets no answer (twice, for the silent automatic
			// runs) turns the state red. Runs are debounced; every result
			// feeds the blinking test light.
			function connProbeConfirmTick(now) {
				if (!netWatch || connState !== "connected") return;
				var snap = null;
				try { snap = netWatch.snapshot(); } catch (e) { return; }
				if (snap.probing) return;
				// An active strike sequence (the scheduled second strike)
				// takes precedence: the pair must land ~1.5s apart to mean
				// "two consecutive dead answers", whether or not the failure
				// rows are still in their keep window. Without this
				// precedence the pending branch's 15s gap swallows the
				// second strike and the documented fast escalation never
				// happens on a busy page.
				if (!connAlarm && connConfirmAt > 0) {
					if (now >= connConfirmAt) {
						connAutoProbeAt = now;
						netWatch.probe(false).then(function (r) { connOnProbeResult(r, false); });
					}
					return;
				}
				if (connAlarm) {
					if (now - connAutoProbeAt >= CONN_ALARM_PROBE_GAP_MS) {
						connAutoProbeAt = now;
						netWatch.probe(false).then(function (r) { connOnProbeResult(r, false); });
					}
					return;
				}
				var gap = snap.stuck.length > 0 ? CONN_STUCK_PROBE_GAP_MS : CONN_PROBE_GAP_MS;
				if (snap.pending && now - connAutoProbeAt >= gap) {
					connAutoProbeAt = now;
					netWatch.probe(false).then(function (r) { connOnProbeResult(r, false); });
				}
			}
			function connOnProbeResult(result, manual) {
				if (result !== "alive" && result !== "dead") return;
				connLastProbeResult = { state: result === "alive" ? "ok" : "dead", at: Date.now() };
				if (result === "alive") {
					// Host answered: nothing here was an outage — drop any
					// pending escalations and demote the failures to dimmed
					// context rows.
					connStrikes = 0;
					connConfirmAt = 0;
					connAlarm = false;
					try { if (netWatch) netWatch.demoteAll(); } catch (e) {}
					connRender();
					return;
				}
				// dead. During an outage a dead probe is expected (the
				// transport states are already telling that story) — record
				// the light, set nothing.
				connRender();
				if (connState !== "connected") return;
				if (manual) { connSetAlarm(); return; }
				if (connAlarm) return;
				if (connStrikes === 0) {
					connStrikes = 1;
					connConfirmAt = Date.now() + 1500;
				} else {
					connSetAlarm();
				}
			}
			function connSetAlarm() {
				connStrikes = 0;
				connConfirmAt = 0;
				if (connAlarm) return;
				connAlarm = true;
				// The wedged-host case this card exists for: the transport
				// still claims "connected" but nothing answers the probe —
				// surface the card once.
				connOpenCard();
			}
			function connOnState(next) {
				if (next !== "connected" && next !== "connecting" && next !== "disconnected") return;
				var was = connState;
				connState = next;
				if (next === "connected") {
					if (was !== "connected") {
						connRecoveredUntil = Date.now() + CONN_RECOVERED_MS;
						// A card still open from the outage switches to the
						// recovered copy; re-arm its clock so the recovery
						// message holds for its own full window instead of
						// expiring with the outage's elapsed auto timer.
						if (connCardOpen) connCardOpenedAt = Date.now();
						// Recovery owns the message from here: drop every net
						// record the outage produced (failures during a known
						// outage are its symptoms, not separate news) plus any
						// probe escalations the old page state still held — a
						// reconnect is never followed by a stale ⚠ badge.
						try { if (netWatch) netWatch.clearRecent(); } catch (e) {}
						connAlarm = false;
						connStrikes = 0;
						connConfirmAt = 0;
						connOutageAt = 0;
					}
				} else if (was === "connected") {
					// An outage begins. Do NOT pop the card here: the tick
					// opens it only if the outage persists past
					// CONN_OUTAGE_CARD_MS, so a streaming page's quick
					// drop-recover blip shows nothing but the chip.
					connOutageAt = Date.now();
				}
				connRender();
			}
			function connBind() {
				try {
					var svc = null;
					if (typeof ctx.get === "function") svc = ctx.get("connection");
					if (!svc && ctx.connection) svc = ctx.connection;
					if (!svc || !svc.state || typeof svc.state.subscribe !== "function") return false;
					connSvc = svc;
					svc.state.subscribe(function () {
						try { connOnState(svc.state.getSnapshot()); } catch (e) {}
					});
					connOnState(svc.state.getSnapshot());
					// A page loaded while the transport is already down never
					// sees a connected→X edge: stamp the outage here so the
					// persistence window (and the card it earns) applies from
					// boot too.
					if (connState !== "connected") connOutageAt = Date.now();
					return true;
				} catch (e) {
					return false;
				}
			}
			var connTries = 0;
			(function connAwait() {
				if (connBind()) return;
				if (++connTries >= 120) return;
				setTimeout(connAwait, 500);
			})();
			connRender();
			window.__mfxConnDebug = function () {
				var net = null;
				try { net = netWatch ? netWatch.snapshot() : null; } catch (e) {}
				return {
					service: !!connSvc,
					state: connState,
					eff: connEffState(),
					card: connCardOpen ? "open" : "closed",
					pointer: connPointerIn ? "in" : "out",
					net: net ? { warn: net.warn, pending: net.pending, probing: net.probing } : null,
					alarm: connAlarm,
					chip: connChip.isConnected ? "attached" : "detached"
				};
			};
		}

		// ---------- 8. narrow question card: the question scrolls in place ----------
		// The pending-question takeover — the card the agent's ask tool raises
		// over the composer — keeps the question in its header (eyebrow +
		// title) and the choices in a scrollable body below it. Only the body
		// scrolls and the host caps the card at min(60vh, 520px) with overflow
		// hidden, so the header is the one region with no ceiling: a question
		// long enough to reach that cap eats the card. Measured in the live UI
		// at 412x915 with a ~380-character question, a 441px header inside the
		// 520px card leaves the option region 11px tall holding 324px of rows —
		// every choice sits outside its own scrollport and cannot be tapped,
		// which is the phone report "the question pushes the answers below".
		// On shorter viewports the fixed parts go too: at 360x640 and 915x412
		// the option region is 0px and the footer lands below the card and off
		// the viewport.
		//
		// Below 1024px — the boundary of the host's own narrow-screen layout,
		// so a rotated phone is covered too — the question becomes its own capped
		// scroll region and hands the rest of the card to the option list,
		// which already scrolls. Both regions are then reachable: swipe the
		// question to read it, swipe the options to pick one, with the header
		// buttons, the pager and the submit row pinned outside both. The cap is
		// viewport-relative to stay inside the host's own min(60vh, 520px)
		// budget: 24vh of question leaves the remaining 36vh to the option list
		// and the ~68px of footer and padding, which keeps the fixed parts
		// inside the card on any viewport above ~190px tall. overscroll-behavior
		// keeps a drag inside the region from running the conversation
		// underneath it.
		//
		// A question inside the cap is untouched — no scrollbar, card still
		// hugging its content. The option region is deliberately left alone
		// beyond what the cap frees for it: a min-height floor there was tried
		// and dropped, because it also inflates the card when the question is
		// short (a 5-row question with no options grew by 50px of blank body),
		// and the cap alone already guarantees the region its share.
		//
		// The region is picked out by the card's own hooks rather than by
		// hashed class names, so a host rebuild that rehashes its CSS modules
		// cannot silently drop this: data-question-key on the takeover frame
		// scopes it, the question block inside is matched by class-name suffix
		// (hash-proof) with a structural fallback
		// (> section > header > div:first-child) for a host that renames the
		// local class. Losing both hooks degrades to the host's behaviour, not
		// to a broken card.
		if (flag("questions", true)) {
			var qstyle = document.createElement("style");
			qstyle.id = "mfx-questions-style";
			qstyle.textContent = [
				"@media (max-width: 1023px) {",
				"  [data-question-key] [class*=\"_headingBlock\"],",
				"  [data-question-key] > section > header > div:first-child {",
				"    max-height: min(24vh, 200px);",
				"    overflow-y: auto;",
				"    overscroll-behavior: contain;",
				/* auto on one axis would make the other a scroll container too and
				   hand a long unbroken token (a path, a hash) its own horizontal
				   scrollbar inside the region; break it instead of clipping it,
				   the way the card clips it today. */
				"    overflow-x: hidden;",
				"    overflow-wrap: anywhere;",
				"  }",
				"}"
			].join("\n");
			document.head.appendChild(qstyle);

			// A batch of questions is one card: the pager swaps the question
			// text into the very same nodes, so the browser keeps the region's
			// scroll offset and paging from one long question to the next lands
			// mid-question — a defect the cap itself introduces, since the
			// region only became scrollable here. Reset the offset when the
			// question text actually changes (and only then: re-renders during
			// streaming must not yank a region the user is reading). The
			// observer runs through the shared leading+trailing throttle, so
			// a token flood costs at most five runs a second of two lookups
			// and a string compare.
			var qText = null;
			var syncQuestionScroll = function () {
				try {
					var card = document.querySelector("[data-question-key]");
					if (!card) { qText = null; return; }
					var heading = card.querySelector("[class*=\"_headingBlock\"]");
					if (!heading) return;
					var text = (heading.querySelector("h2") || heading).textContent;
					if (text === qText) return;
					qText = text;
					heading.scrollTop = 0;
				} catch (e) {}
			};
			var syncQuestionScrollThrottled = mfxThrottle(syncQuestionScroll, 200);
			try {
				new MutationObserver(syncQuestionScrollThrottled).observe(document.documentElement,
					{ subtree: true, childList: true, characterData: true });
			} catch (e) {}
			syncQuestionScroll();
		}

		// ---------- 11. agents guard: catalog refreshes stop hammering the host ----------
		// The subagent catalog (the "N subagents" chips and their trees) is
		// served by a host route that enumerates the ENTIRE session corpus on
		// every call: with a 2400-session history one request costs a full
		// second of host time. The host client fires one on every session
		// selection, every hover-open of a chip, and — while a catalog menu is
		// open — after every membership event (50ms debounce). A workflow
		// fanning out subagents turns that into a request storm that starves
		// the very host that has to answer it, which is exactly when the
		// chips feel dead and the connection card lights up.
		//
		// The guard wraps the session controller's refreshProjections (the
		// single choke point every caller — select, catalog-open, stale
		// re-arm, reconnect — goes through) and adds three client-side brakes
		// while keeping the host's own per-parent single-flight semantics:
		//   * a parent with no subagent children in the live session list
		//     (and no prior catalog entries) can have no catalog children —
		//     the corpus scan is skipped outright. The list baseline arrives
		//     before this fires at startup, so cold starts are unaffected;
		//   * a parent whose last refresh settled less than
		//     AGENTS_COOLDOWN_MS ago is not refreshed again;
		//   * refresh starts are spaced at least AGENTS_GAP_MS apart, so a
		//     burst of selections/hovers collapses into a spaced trickle
		//     instead of a parallel pile of full-corpus scans.
		var mfxForceCatalogRefresh = null;
		if (flag("agents", true)) {
			var AGENTS_COOLDOWN_MS = 2500;
			var AGENTS_GAP_MS = 350;
			var agentsStats = { skippedChildless: 0, skippedCooldown: 0, started: 0 };
			var agentsLastOk = {};
			var agentsLastStart = 0;
			var agentsKidCache = { src: null, index: null };

			function agentsChildrenIndex() {
				try {
					var list = ctx.sessions && ctx.sessions.list;
					if (!list || !list.getSnapshot) return null;
					var snap = list.getSnapshot();
					if (agentsKidCache.src === snap) return { snap: snap, index: agentsKidCache.index };
					var index = {};
					var byId = snap.byId || {};
					for (var key in byId) {
						var row = byId[key];
						if (row && row.origin === "subagent" && row.parentId) {
							(index[row.parentId] || (index[row.parentId] = [])).push(key);
						}
					}
					agentsKidCache.src = snap;
					agentsKidCache.index = index;
					return { snap: snap, index: index };
				} catch (e) { return null; }
			}

			function installAgentsGuard() {
				var svc = ctx.sessions;
				if (!svc) return;
				var manager = svc.manager && typeof svc.manager.refreshProjections === "function"
					? svc.manager : null;
				var target = manager !== null ? manager
					: (typeof svc.refreshProjections === "function" ? svc : null);
				if (target === null) return;
				if (target.__mfxAgentsGuarded) {
					// a plugin reload re-runs apply(): keep the forced-refresh
					// escape hatch pointing at the one original method
					mfxForceCatalogRefresh = function (parentSessionId) {
						return Promise.resolve(target.__mfxOrigRefresh.call(target, parentSessionId));
					};
					return;
				}
				target.__mfxAgentsGuarded = true;
				var origRefresh = target.refreshProjections;
				target.__mfxOrigRefresh = origRefresh;
				// A forced refresh bypasses the brakes (sheet retry button,
				// pending navigation): the user asked for THIS fetch.
				mfxForceCatalogRefresh = function (parentSessionId) {
					return Promise.resolve(origRefresh.call(target, parentSessionId));
				};
				target.refreshProjections = function (parentSessionId) {
					try {
						var view = agentsChildrenIndex();
						var snap = view !== null ? view.snap : null;
						var kids = view !== null ? view.index : null;
						/* the projections store is loaded on demand: a parent with
						   no loaded projection at all is NOT evidence of
						   childlessness — the fetch has to run once so the
						   ready-empty state (the actual skip evidence) can
						   exist. Only a READY, EMPTY catalog combined with no
						   byId children rows proves childlessness. */
						var projection = snap !== null && snap.projectionsBySession
							? snap.projectionsBySession[parentSessionId] : undefined;
						var catalogEntries = projection !== undefined && projection.values
							? projection.values.subagentCatalog : undefined;
						var byIdLoaded = snap !== null && snap.byId
							&& Object.keys(snap.byId).length > 0;
						var childless = byIdLoaded
							&& (!kids || !kids[parentSessionId])
							&& projection !== undefined
							&& (projection.state === "ready" || projection.state === undefined)
							&& (catalogEntries || []).length === 0;
						if (childless) {
							agentsStats.skippedChildless++;
							return Promise.resolve();
						}
						// An error catalog is not evidence of childlessness —
						// the host's own Retry must stay able to refetch.
						// A catalog sitting in the error state is likewise
						// exempt from the cooldown below: a retry tap inside
						// 2.5s of the failed attempt must actually run.
						// openCatalogs is a pre-0.2 seat (gone from the 0.2
						// manager — membership is push-fed there), so the
						// exemption rides the projection state instead.
						var openNow = false;
						var projectionErrored = projection !== undefined
							&& projection.state === "error";
						try {
							openNow = target.openCatalogs instanceof Set
								&& target.openCatalogs.has(parentSessionId);
						} catch (e) {}
						if (!openNow && !projectionErrored
							&& Date.now() - (agentsLastOk[parentSessionId] || 0) < AGENTS_COOLDOWN_MS) {
							agentsStats.skippedCooldown++;
							return Promise.resolve();
						}
					} catch (e) {}
					var wait = Math.max(0, agentsLastStart + AGENTS_GAP_MS - Date.now());
					agentsLastStart = Date.now() + wait;
					agentsStats.started++;
					var run = function () {
						return Promise.resolve(origRefresh.call(target, parentSessionId)).then(
							function (result) {
								agentsLastOk[parentSessionId] = Date.now();
								return result;
							},
							function (error) {
								delete agentsLastOk[parentSessionId];
								throw error;
							}
						);
					};
					return wait > 0
						? new Promise(function (resolve) {
							setTimeout(function () { resolve(run()); }, wait);
						})
						: run();
				};
			}
			installAgentsGuard();
			window.__mfxAgentsDebug = function () {
				return JSON.parse(JSON.stringify(agentsStats));
			};
		}

		// ---------- 12. desktop lineage chips open on click ----------
		// The host's subagent chips (the "N subagents" count and the subagent
		// title switcher) only open on HOVER: the count trigger carries no
		// onClick at all, so a click does nothing and moving the mouse away
		// closes the menu 120ms later — "hover opens it, clicking never does".
		// The chips keep their hover behavior; this shim translates a real
		// CLICK on a chip into the hover event pair the host already
		// understands (React delegates mouseenter/leave from native
		// mouseover/mouseout), so click becomes a toggle:
		//   closed + click  -> mouseover  -> opens (through the host's 150ms
		//                                   hover timer, with its refresh)
		//   open   + click  -> mouseout   -> closes (the host's 120ms close)
		// Ancestor-crumb switchers are left alone: their click navigates to
		// the parent session, which is correct.
		if (flag("agents", true)) {
			function lineageChipRoot(btn, prefix) {
				var node = btn.parentElement;
				var guard = 0;
				while (node && guard++ < 4) {
					if (String(node.className || "").indexOf(prefix + "_root") !== -1) return node;
					node = node.parentElement;
				}
				return null;
			}
			document.addEventListener("click", function (ev) {
				try {
					var target = ev.target;
					if (!target || !target.closest) return;
					var nav = target.closest('header[data-window-drag] nav[class*="_crumbs"][aria-label]');
					if (!nav) return;
					var btn = target.closest("button");
					if (!btn || !nav.contains(btn)) return;
					var classes = String(btn.className || "").split(/\s+/);
					var prefix = null;
					for (var i = 0; i < classes.length; i++) {
						if (/_ancestorSwitcherTrigger$/.test(classes[i])) return; // host: click navigates
					}
					for (var j = 0; j < classes.length; j++) {
						var m = /^([A-Za-z0-9_-]+)_(?:switcherTrigger|trigger)$/.exec(classes[j]);
						if (m !== null) { prefix = m[1]; break; }
					}
					if (prefix === null) return;
					var root = lineageChipRoot(btn, prefix);
					if (root === null) return;
					var isOpen = btn.getAttribute("aria-expanded") === "true";
					root.dispatchEvent(new MouseEvent(isOpen ? "mouseout" : "mouseover", {
						bubbles: true,
						cancelable: true,
						view: window,
						relatedTarget: isOpen ? document.body : null
					}));
				} catch (e) {}
			}, true);
		}

		// ---------- 13. narrow header: carry the Host header, do not redraw it ----------
		// Below 1024px the Host header keeps its own title row, lineage chip and
		// session panel; the stylesheet above only lets the title row scroll instead
		// of clipping. The retired collector pill (see CollectorPill, kept as dead code)
		// and its sheet are no longer registered with the Host.
		if (flag("header", true)) {
			var createPortalFn = null;
			try { createPortalFn = require("react-dom").createPortal; } catch (e) {}

			function mfxT(zh, hant, en) {
				return mfxTr(zh, hant, en);
			}

			/* Host 0.2 rewired the data under this feature:
			   * subagent catalogs moved from a list-snapshot `subagentsByParent`
			     map to per-session PROJECTIONS (`projectionsBySession`, values
			     include `subagentCatalog` rows { id, mode, label }) that a
			     session loads on demand via `refreshProjections`;
			   * background jobs moved out of the list snapshot entirely —
			     `ctx.jobs.state` is its own observable ({ rows, observed }) fed
			     while `ctx.jobs.watchRows(sessionId)` holds the feed open;
			   * `openSubagent`/`open` left the sessions face — navigation goes
			     through `ctx.uiWorkspace.openSession(idOrAddress)`.
			   The helpers below were the pill's bridge onto those faces; the pill is
			   retired, and the helpers stay only because its (dead) body still calls
			   them. All host
			   reads are feature-detected: an older host keeps its paths, a
			   newer one must never throw inside a slot render (a throw hands
			   the entry to the host's error boundary, which is exactly how
			   this feature died as a blank header row). */

			// One React hook over a plain observable source
			// ({ getSnapshot, subscribe }), identity-compared.
			function mfxObservableHook(source) {
				return function (selector) {
					var statePair = React.useState(function () { return selector(source.getSnapshot()); });
					var value = statePair[0];
					var setValue = statePair[1];
					React.useEffect(function () {
						var update = function () {
							var next;
							try { next = selector(source.getSnapshot()); } catch (e) { return; }
							setValue(function (prev) { return prev === next ? prev : next; });
						};
						update();
						return source.subscribe(update);
					}, []);
					return value;
				};
			}

			var mfxJobsHook = null;
			// optional lookup: the jobs service does not exist on hosts older
			// than 0.1.7 — the retired collector then simply carries no job rows
			function mfxJobsFace() {
				try {
					if (typeof ctx.get === "function") return ctx.get("jobs") || null;
				} catch (e) {}
				return null;
			}
			function mfxEnsureJobsHook() {
				if (mfxJobsHook !== null) return mfxJobsHook;
				var face = mfxJobsFace();
				var source = face && face.state && typeof face.state.getSnapshot === "function"
					&& typeof face.state.subscribe === "function" ? face.state : null;
				if (source === null) {
					source = { getSnapshot: function () { return {}; }, subscribe: function () { return function () {}; } };
				}
				mfxJobsHook = mfxObservableHook(source);
				return mfxJobsHook;
			}

			// The host's own derivation for catalog dropdowns (ui-subagent):
			// idle + no data = loading; entries gain a live running flag from
			// the session list rows.
			function mfxDerivedCatalogs(projections, byId) {
				var out = {};
				var key;
				for (key in (projections || {})) {
					var snapshot = projections[key];
					if (!snapshot) continue;
					var raw = snapshot.values ? snapshot.values.subagentCatalog : undefined;
					var entries = [];
					var i;
					for (i = 0; raw && i < raw.length; i++) {
						var entry = raw[i];
						var summary = byId ? byId[entry.id] : undefined;
						entries.push({
							id: entry.id,
							mode: entry.mode,
							label: entry.label,
							running: !!(summary && summary.running)
						});
					}
					out[key] = {
						state: snapshot.state === "idle" ? (raw === undefined ? "loading" : "ready") : snapshot.state,
						error: snapshot.error,
						entries: entries
					};
				}
				return out;
			}

			var hstyle = document.createElement("style");
			hstyle.id = "mfx-header-style";
			hstyle.textContent = [
				// The crumbs row is a deep lineage: root › … › current. The Host squeezes
				// every crumb down to the width of its text and, once there are a few
				// dozen ancestors, the row overflows and clips the tail — the session you
				// are standing on. Keeping that one at its natural width is the fix: with
				// it held, the row still fits until roughly a hundred ancestors (about a
				// hundred at 1180px; less when a wide chip shares the header), so the
				// ancestors stay in the row and the Host keeps compressing them. Only past
				// that does the row overflow, and the scroll below is the fallback for that
				// case: the row opens on the current session, never on the root. Below
				// 1024px this row scrolls (media block below) — the Host lineage chip still
				// lives in it, so the row is never hidden.
				//
				// SCOPED to the header's own breadcrumb. A bare nav[class*="_crumbs"]
				// also matches the slash menu's folder breadcrumb (dsh-client-ui-input-
				// trigger renders nav._crumbs, aria-label 目录导航), whose row wraps by
				// design: unscoped, that row starts scrolling and its crumbs stop
				// shrinking. The ancestor is the host's own header attribute.
				"header[data-window-drag] nav[class*=\"_crumbs\"][aria-label] { overflow-x: auto !important; overscroll-behavior-x: contain !important; scrollbar-width: none !important; min-width: 0 !important; }",
				"header[data-window-drag] nav[class*=\"_crumbs\"][aria-label]::-webkit-scrollbar { display: none !important; }",
				// One selector covers the wrapper span and the crumb inside it, so
				// nothing in the row can shrink away. The host already declares
				// min-width: 0 on the row and nowrap on the crumb; repeating them guards
				// against the host dropping either, it is not a behaviour change.
				"header[data-window-drag] nav[class*=\"_crumbs\"][aria-label] [class*=\"_crumb\"] { white-space: nowrap !important; }",
				// Only the LAST segment stops shrinking. Making every crumb keep its
				// natural width overflows a row the Host fits by compressing ancestors,
				// and with the scrollbar hidden a mouse user could no longer reach
				// them: a fix for one end that breaks the other. The last child is the
				// session you are on, whatever the Host renders there: a segment span
				// (holding a crumbCurrent, or the lineage chip the subagent plugin
				// mounts for a child, which carries no _crumb* class of its own), or
				// on an empty lineage the bare crumbCurrent with no segment at all.
				// Matching the position instead of a class covers all three.
				"header[data-window-drag] nav[class*=\"_crumbs\"][aria-label] > :last-child { flex: 0 0 auto !important; min-width: 0 !important; }",
				"@media (max-width: 1023px) {",
			// Carry, not redraw (0.3.0). The Host header already owns everything a
			// phone needs: the lineage capsule sits inside the title crumbs
			// (nav[class*=\"_crumbs\"]), the session panel with subagents + background
			// jobs sits in _headerUtilities (so do the cards Claude Style mounts),
			// and the cost-meter card sits in _headerActions. The old rules hid all
			// three and replaced
			// them with a plugin-drawn pill; none of them is hidden or restyled now.
			// What a phone still needs is the one thing the desktop row already has
			// above (rule set 1): a title row that scrolls sideways instead of being
			// clipped, and chips that keep their natural width so nothing collapses.
			"  header[data-window-drag] nav[class*=\"_crumbs\"][aria-label] { overflow-x: auto !important; scrollbar-width: none !important; overscroll-behavior-x: contain !important; min-width: 0 !important; }",
			"  header[data-window-drag] nav[class*=\"_crumbs\"][aria-label]::-webkit-scrollbar { display: none !important; }",
			"  [class*=\"_titleCluster\"] { flex: 1 1 auto !important; min-width: 0 !important; }",
			// Scoped to the session header on purpose: the sidebar's workspace
			// section header carries a class with the same _headerActions suffix,
			// and this rule is not for it.
			"  header[data-window-drag] [class*=\"_headerActions\"], header[data-window-drag] [class*=\"_headerUtilities\"] { flex: 0 0 auto !important; }",
			"  [class*=\"_tabs\"] { overflow-x: auto !important; scrollbar-width: none !important; }",
			"  [class*=\"_tabs\"]::-webkit-scrollbar { display: none !important; }",
				// DEAD RULE, kept because the pinned stylesheet still spells it: the
				// collector pill that these count labels belonged to is retired and no
				// longer renders anywhere, so nothing matches `data-mfx-collector`.
				"  @container (max-width: 160px) {",
				"    [data-mfx-collector] [data-mfx-counts] .mfx-count-label { display: none; }",
				"}",
				"}"
			].join("\n");
			document.head.appendChild(hstyle);

			// The scroll pin's selector. The stylesheet above spells the same scope
			// out in its own rule text; a test pins the two together.
			var MFX_CRUMBS_SELECTOR = 'header[data-window-drag] nav[class*="_crumbs"][aria-label]';
			var headerCrumbs = null;
			var headerCrumbObserver = null;
			var headerCrumbResize = null;
			var headerCrumbWarned = false;
			var headerCrumbMissSince = null;
			var headerCrumbScope = null;
			// How far from the end still counts as following. Sub-pixel rounding is all
			// it has to absorb: a compressed ancestor is 20–35px wide, and a wider slack
			// would call a reader who stepped back one ancestor a follower.
			var MFX_CRUMBS_FOLLOW_SLACK = 4;
			var headerCrumbPinned = false;
			var headerCrumbWidth = 0;
			// Follow the end of the row, but never fight a reader. The ancestry is
			// [root, …, current] and the scrollbar is hidden, so a reader who scrolled
			// back to an ancestor has no cue that anything moved; a title update must
			// not drag them forward. Three modes:
			//   'force'  — a fresh row or a session switch: open on the current crumb;
			//   'mutate' — the row's contents changed: follow only while already at the
			//              end, or when the row grew while we were following it;
			//   'resize' — the container changed width: keep following, but only if we
			//              were following before the reader touched it.
			function pinHeaderCrumbs(mode) {
				var el = headerCrumbs;
				if (el === null || el.isConnected !== true) { headerCrumbs = null; return; }
				// A hidden row reports 0 for every metric, so "distance to the end"
				// is 0 and would read as "the reader is following". That silently
				// forgets where the reader was when the screen crosses the
				// narrow-screen breakpoint and the row comes back. Keep the state
				// untouched while the row is not laid out.
				if (el.clientWidth === 0) {
					headerCrumbWidth = el.scrollWidth;
					// A row that mounts while hidden must still open on its current crumb
					// once it is laid out: arm the follow without touching the offset.
					if (mode === 'force') headerCrumbPinned = true;
					return;
				}
				var width = el.scrollWidth;
				var grew = width > headerCrumbWidth;
				headerCrumbWidth = width;
				var atEnd = el.scrollWidth - el.clientWidth - el.scrollLeft <= MFX_CRUMBS_FOLLOW_SLACK;
				var follow = mode === 'force' || atEnd || (headerCrumbPinned === true && (grew || mode === 'resize'));
				if (!follow) { headerCrumbPinned = false; return; }
				try { el.scrollLeft = el.scrollWidth; } catch (e) { return; }
				headerCrumbPinned = true;
			}
			// The reader's own scrolling is what decides "still following". Without
			// this, the flag only refreshes when the pin itself runs, so one wheel
			// gesture back to an ancestor leaves it set — and the next sidebar toggle
			// (a resize) or the next crumb that grows drags the reader forward again.
			function noteReaderScroll() {
				var el = headerCrumbs;
				if (el === null || el.isConnected !== true) return;
				// Symmetric with the pin: a hidden row reports zeroes, which read
				// as "at the end". Browsers do not fire scroll while hidden today;
				// one that does must not flip the reader back to following.
				if (el.clientWidth === 0) return;
				headerCrumbPinned = el.scrollWidth - el.clientWidth - el.scrollLeft <= MFX_CRUMBS_FOLLOW_SLACK;
			}
			// Say once that the Host's row is gone: only after the retry budget is
			// spent, and only when a session header is actually on screen. A row that
			// has not mounted yet, or one that unmounted with its session, is not a
			// renamed class and must not raise a rename alarm.
			/**
			 * The session chrome on screen (its actions slot), or null when no
			 * conversation is open. Its identity tells one conversation from the next. The Host renders its
			 * draggable header on a blank page and on other pages (plugin manager,
			 * settings) too, so the header alone proves nothing: the session chrome's
			 * actions slot is mounted exactly when a conversation is.
			 */
			function sessionOnScreen() {
				var header = null;
				try { header = document.querySelector("header[data-window-drag]"); } catch (e) {}
				if (header === null) return false;
				// The Host flags the blank page itself; there the row is absent by design.
				if (String(header.className || "").indexOf("_headerBlank") !== -1) return false;
				var chrome = null;
				try { chrome = document.querySelector('header[data-window-drag] [data-slot="conversation.session.header.actions"]'); } catch (e) {}
				return chrome;
			}
			function warnMissingCrumbs() {
				if (headerCrumbWarned) return;
				if (!sessionOnScreen()) return;
				headerCrumbWarned = true;
				try { console.info("[mfx] header crumbs row not found (" + MFX_CRUMBS_SELECTOR + "); the scroll fix is inactive"); } catch (e) {}
			}
			// Named so the fallback listener can be taken off again: an anonymous
			// one piles up one per session switch on a browser without
			// ResizeObserver.
			function noteContainerChange() {
				pinHeaderCrumbs('resize');
			}
			function adoptHeaderCrumbs() {
				var nav = null;
				try { nav = document.querySelector(MFX_CRUMBS_SELECTOR); } catch (e) {}
				if (nav === headerCrumbs) return;
				headerCrumbs = nav;
				if (headerCrumbObserver !== null) { try { headerCrumbObserver.disconnect(); } catch (e) {} headerCrumbObserver = null; }
				if (headerCrumbResize !== null) { try { headerCrumbResize.disconnect(); } catch (e) {} headerCrumbResize = null; }
				try { window.removeEventListener("resize", noteContainerChange); } catch (e) {}
				headerCrumbPinned = false;
				headerCrumbWidth = 0;
				if (nav === null) return;
					try {
					headerCrumbObserver = new MutationObserver(function () { pinHeaderCrumbs('mutate'); });
					headerCrumbObserver.observe(nav, { childList: true, subtree: true, characterData: true });
					nav.addEventListener("scroll", noteReaderScroll, { passive: true });
				} catch (e) {}
				try {
					if (typeof ResizeObserver !== 'function') {
						// Old browser: the same trigger through the window, so a container
						// change still re-pins instead of silently keeping a stale offset.
						try { window.addEventListener("resize", noteContainerChange, { passive: true }); } catch (e) {}
					} else {
						// Collapsing the sidebar, dragging the window or opening the right
						// rail changes this column without touching the row's DOM: without
						// this the row keeps a stale offset and the current crumb is hidden
						// with no scrollbar to hint at it.
						headerCrumbResize = new ResizeObserver(function () { pinHeaderCrumbs('resize'); });
						headerCrumbResize.observe(nav);
					}
				} catch (e) {}
				// A row that is back re-arms the rename diagnostic: one false alarm must
				// not silence the next real one.
				headerCrumbWarned = false;
				pinHeaderCrumbs('force');
			}
			var headerCrumbPending = false;
			function scheduleCrumbAdopt() {
				if (headerCrumbPending) return;
				headerCrumbPending = true;
				var run = function () {
					headerCrumbPending = false;
					adoptHeaderCrumbs();
					if (headerCrumbs !== null) { headerCrumbMissSince = null; headerCrumbScope = null; return; }
					// The wait belongs to the conversation on screen. No conversation (the
					// hero page: the row is absent by design) or a different one (the next
					// session, whose chrome is a new element) starts its own wait — even when
					// no lookup happened to run in between, so a session opened a moment after
					// another is never reported as a renamed class.
					var scope = sessionOnScreen();
					if (scope === null) { headerCrumbMissSince = null; headerCrumbScope = null; return; }
					if (scope !== headerCrumbScope) { headerCrumbScope = scope; headerCrumbMissSince = Date.now(); }
					else if (headerCrumbMissSince === null) headerCrumbMissSince = Date.now();
					// One rAF can lose the race with the Host mounting the header (this
					// plugin applies before the conversation page does). The wait is WALL
					// CLOCK, not a frame count: the body observer calls this once per
					// mutation batch, so a streaming turn would spend a "wait a second"
					// budget in ~130ms and then report a normal session switch as a
					// renamed class.
					if (Date.now() - headerCrumbMissSince >= 1000) { warnMissingCrumbs(); return; }
					try { window.setTimeout(scheduleCrumbAdopt, 120); } catch (e) {}
				};
				try { requestAnimationFrame(run); } catch (e) { run(); }
			}
			try {
				// This body observer only re-finds the row after the Host remounts it;
				// once the row is tracked, its own observers drive the pin.
				new MutationObserver(function () {
					if (headerCrumbs !== null && headerCrumbs.isConnected) return;
					scheduleCrumbAdopt();
				}).observe(document.body, { childList: true, subtree: true });
			} catch (e) {}
			scheduleCrumbAdopt();

			var narrowHeaderMQ = null;
			try { narrowHeaderMQ = window.matchMedia("(max-width: 1023px)"); } catch (e) {}
			function useMfxNarrow() {
				var st = React.useState(function () { return !!(narrowHeaderMQ && narrowHeaderMQ.matches); });
				React.useEffect(function () {
					if (!narrowHeaderMQ || !narrowHeaderMQ.addEventListener) return undefined;
					var fn = function () { st[1](narrowHeaderMQ.matches); };
					narrowHeaderMQ.addEventListener("change", fn);
					return function () {
						try { narrowHeaderMQ.removeEventListener("change", fn); } catch (e) {}
					};
				}, []);
				return st[0];
			}

			var MFX_SHEET_Z = 145;
			var MFX_RUNNING = "#34a853";
			var MFX_IDLE = "#8a8f98";
			var MFX_WARN = "#d68020";
			var MFX_ERROR = "#c64040";

			function mfxDot(color, pulse) {
				return React.createElement("span", {
					style: {
						flex: "none", width: "8px", height: "8px", borderRadius: "50%",
						background: color, boxShadow: pulse ? "0 0 0 3px " + color + "40" : "none"
					}
				});
			}

			function mfxBadge(text, color) {
				return React.createElement("span", {
					style: {
						flex: "none", padding: "1px 7px", borderRadius: "8px",
						fontSize: "11px", lineHeight: "16px", whiteSpace: "nowrap",
						border: "1px solid " + (color || "rgba(128,128,140,.4)"),
						color: "inherit", background: "rgba(128,128,140,.12)"
					}
				}, text);
			}

			// (retired) one compact summary chip for the collector pill ("14 代理 ·
			// 4 任务", a live dot per segment). It replaces the old pair of
			// bordered badges: both were flex:none, so on a phone the header
			// row regularly gave the pill less than their combined
			// min-content — the badges painted past the pill's border while
			// the title collapsed to nothing (the squeezed-header report).
			// One chip halves the unusable width; the title keeps priority
			// (it shrinks to zero first); and the pill carries
			// container-type:inline-size, so below ~160px of pill content width the
			// segment labels drop and the chip degrades to bare counts
			// (dots + numbers) instead of clipping — the standard responsive
			// collapse, never a clipped badge.
			// Each segment reads ACTIVE/TOTAL ("2/6 agents"): the total alone
			// could not say whether anything is actually working, which is
			// the one question a glance at the header has to answer. The
			// active number is green while it is non-zero (grey at zero —
			// an idle family must not shout), the total stays plain, and the
			// blinking dot keeps meaning "this segment has life in it".
			function mfxChipSegs(rootStats, liveJobs, jobsTotal) {
				var segs = [];
				if (rootStats.count > 0) {
					segs.push({
						active: rootStats.running, total: rootStats.count,
						live: rootStats.running > 0,
						label: mfxT("代理", "代理", " agents")
					});
				}
				if (jobsTotal > 0) {
					segs.push({
						active: liveJobs, total: jobsTotal, live: liveJobs > 0,
						label: mfxT("任务", "任務", " jobs")
					});
				}
				return segs;
			}

			function mfxCountsChip(rootStats, liveJobs, jobsTotal) {
				var segs = mfxChipSegs(rootStats, liveJobs, jobsTotal);
				if (segs.length === 0) return null;
				var kids = [];
				for (var i = 0; i < segs.length; i++) {
					if (i > 0) kids.push(React.createElement("span", {
						key: "sep" + i, style: { flex: "none", opacity: ".45" }
					}, "·"));
					kids.push(React.createElement("span", {
						key: "seg" + i,
						"data-mfx-count-seg": segs[i].active + "/" + segs[i].total,
						style: { display: "inline-flex", alignItems: "center", gap: "3px", minWidth: "0" }
					},
						segs[i].live ? React.createElement("span", {
							"aria-hidden": "true",
							style: {
								flex: "none", width: "6px", height: "6px", borderRadius: "50%",
								background: MFX_RUNNING, boxShadow: "0 0 0 2px " + MFX_RUNNING + "40"
							}
						}) : null,
						React.createElement("span", { style: { flex: "none" } },
							React.createElement("span", {
								"data-mfx-count-active": segs[i].active,
								style: {
									color: segs[i].active > 0 ? MFX_RUNNING : "inherit",
									opacity: segs[i].active > 0 ? "1" : ".6"
								}
							}, String(segs[i].active)),
							React.createElement("span", {
								"aria-hidden": "true",
								style: { opacity: ".45", padding: "0 1px" }
							}, "/"),
							React.createElement("span", {
								"data-mfx-count-total": segs[i].total
							}, String(segs[i].total))),
						React.createElement("span", { className: "mfx-count-label", style: { flex: "none" } }, segs[i].label)));
				}
				// the visible "/" is aria-hidden, so give assistive tech the
				// pair as a name: "2 of 6 agents, 1 of 4 jobs"
				var chipNames = [];
				for (var ci = 0; ci < segs.length; ci++) {
					chipNames.push(segs[ci].active + mfxT(" / ", " / ", " / ") + segs[ci].total + segs[ci].label);
				}
				return React.createElement("span", {
					"data-mfx-counts": "1",
					title: mfxT("活跃/总数", "活躍/總數", "active / total"),
					"aria-label": chipNames.join(", "),
					style: {
						flex: "none", display: "inline-flex", alignItems: "center",
						gap: "4px", padding: "2px 6px", borderRadius: "8px", overflow: "hidden",
						background: "rgba(128,128,140,.14)", fontSize: "11px",
						lineHeight: "16px", whiteSpace: "nowrap",
						fontVariantNumeric: "tabular-nums"
					}
				}, kids);
			}

			function mfxChevron(open) {
				return React.createElement("svg", {
					width: "14", height: "14", viewBox: "0 0 24 24", fill: "none",
					stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round",
					strokeLinejoin: "round", "aria-hidden": "true",
					style: { transform: open ? "rotate(90deg)" : "none", transition: "transform 120ms ease", flex: "none" }
				}, React.createElement("path", { d: "m9 18 6-6-6-6" }));
			}

			function mfxBurger() {
				return React.createElement("svg", {
					width: "16", height: "16", viewBox: "0 0 24 24", fill: "none",
					stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round",
					strokeLinejoin: "round", "aria-hidden": "true", style: { flex: "none" }
				},
					React.createElement("path", { d: "M4 6h16" }),
					React.createElement("path", { d: "M4 12h10" }),
					React.createElement("path", { d: "M4 18h16" }));
			}

			function mfxCloseIcon() {
				return React.createElement("svg", {
					width: "16", height: "16", viewBox: "0 0 24 24", fill: "none",
					stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round",
					strokeLinejoin: "round", "aria-hidden": "true", style: { flex: "none" }
				}, React.createElement("path", { d: "M18 6 6 18" }), React.createElement("path", { d: "m6 6 12 12" }));
			}

			function mfxDuration(ms) {
				var total = Math.max(0, Math.floor(ms / 1000));
				var h = Math.floor(total / 3600);
				var m = Math.floor(total / 60) % 60;
				var s = total % 60;
				var two = function (n) { return (n < 10 ? "0" : "") + n; };
				return h > 0 ? h + ":" + two(m) + ":" + two(s) : m + ":" + two(s);
			}

			function mfxJobColor(status) {
				if (status === "running") return MFX_RUNNING;
				if (status === "stopping" || status === "killed") return MFX_WARN;
				if (status === "failed") return MFX_ERROR;
				return MFX_IDLE;
			}

			var mfxRowTextStyle = {
				flex: "1 1 auto", minWidth: "0", overflow: "hidden",
				whiteSpace: "nowrap", textOverflow: "ellipsis", textAlign: "left",
				fontSize: "13px", lineHeight: "18px", color: "inherit"
			};
			var mfxRowButtonStyle = {
				flex: "1 1 auto", minWidth: "0", display: "flex", alignItems: "center",
				gap: "8px", minHeight: "38px", padding: "6px 10px", border: "none",
				borderRadius: "9px", background: "transparent", color: "inherit",
				cursor: "pointer"
			};
			var mfxChevButtonStyle = {
				flex: "none", width: "32px", height: "32px", display: "grid",
				placeItems: "center", border: "none", borderRadius: "8px",
				background: "transparent", color: "inherit", cursor: "pointer"
			};

			// The subagent section is a TREE, so it is drawn as one: every
			// row carries its ancestors' guide lines plus its own connector,
			// and the connector is an elbow that lands on the row's status
			// dot. A row with a following sibling draws its vertical all the
			// way down, so two neighbouring rows form one continuous trunk;
			// the last sibling draws the half-height elbow that closes it.
			// Depth is therefore readable without counting indentation, and
			// a branch that expands keeps the family shape visible.
			var MFX_TREE_CELL = 14;
			// Deliberately NOT --dsw-alias-border-l2: on a real host that
			// token is a ~10% hairline (measured ~1.25:1 against light
			// surfaces), several times fainter than what this trunk needs
			// to read as drawn geometry. A fixed mid-grey at 35% lands
			// ~1.45:1 light / ~1.6:1 dark — visible in both, and
			// deliberately decoration rather than information.
			var MFX_TREE_LINE = "rgba(128,128,140,.35)";

			// `first` / `last` shape the elbow's vertical: a FULL row-height
			// vertical is only honest when a sibling above AND a sibling
			// below keep the trunk running through this row. The first child
			// has nothing above it at its own column — its vertical starts
			// at the centre (where its stub meets the parent's guide), and
			// a first-and-only child draws the stub alone.
			function mfxTreeRail(level, trail, last, first) {
				var cells = [];
				var c;
				for (c = 0; c < level; c++) {
					cells.push(React.createElement("span", {
						key: "a" + c,
						"data-mfx-tree-guide": c,
						"aria-hidden": "true",
						style: {
							flex: "none", width: MFX_TREE_CELL + "px",
							alignSelf: "stretch", position: "relative"
						}
					}, trail[c] ? React.createElement("span", {
						style: {
							position: "absolute", left: "6px", top: "0", bottom: "0",
							width: "1px", background: MFX_TREE_LINE
						}
					}) : null));
				}
				// elbow vertical: middle rows span the full height, a last
				// sibling stops at the centre (the trunk closes there), a
				// first-but-not-last child runs from the centre down, and a
				// first-and-only child draws no vertical at all.
				var seg = first
					? (last ? null : { top: "50%", height: "50%", kind: "tail" })
					: (last ? { top: "0", height: "50%", kind: "half" } : { top: "0", height: "100%", kind: "line" });
				var elbowKids = [];
				if (seg !== null) {
					elbowKids.push(React.createElement("span", {
						"data-mfx-tree-seg": seg.kind,
						style: {
							position: "absolute", left: "6px", top: seg.top,
							height: seg.height, width: "1px",
							background: MFX_TREE_LINE
						}
					}));
				}
				// the stub stops at the dot: rail width (level + 1) cells,
				// minus the 6px inset, plus the button's 10px padding —
				// both numbers are owned elsewhere (the cell inset below
				// and mfxRowButtonStyle's padding); change them together
				elbowKids.push(React.createElement("span", {
					"data-mfx-tree-stub": "",
					style: {
						position: "absolute", left: "6px", top: "50%",
						width: (MFX_TREE_CELL - 6 + 10) + "px", height: "1px",
						background: MFX_TREE_LINE
					}
				}));
				cells.push(React.createElement("span", {
					key: "own",
					"data-mfx-tree-elbow": "",
					"aria-hidden": "true",
					style: {
						flex: "none", width: MFX_TREE_CELL + "px",
						alignSelf: "stretch", position: "relative"
					}
				}, elbowKids));
				return React.createElement("span", {
					"data-mfx-tree-rail": level,
					"aria-hidden": "true",
					style: { flex: "none", display: "flex", alignSelf: "stretch" }
				}, cells);
			}

			function CollectorPill(props) {
				// Retired on 0.3.0: the Host header now carries its own title row,
				// lineage capsule, session panel and the cards other plugins mount,
				// and the narrow-screen stylesheet below no longer hides any of them.
				// Nothing is drawn here any more.
				return null
				var sessionId = props.sessionId;
				var useSessions = props.useSessions;
				var narrow = useMfxNarrow();
				var byId = useSessions(function (s) { return s.byId; });
				var projections = useSessions(function (s) { return s.projectionsBySession; });
				var catalogs = React.useMemo(function () { return mfxDerivedCatalogs(projections, byId); }, [projections, byId]);
				var jobsHook = mfxEnsureJobsHook();
				// no try/catch here on purpose: mfxEnsureJobsHook guarantees a
				// source whose getSnapshot cannot throw and the selector reads
				// a plain object — a catch around a hook CALL would let a
				// half-initialized render complete and corrupt the hook order
				var jobs = jobsHook(function (s) { return (s.rows || {})[sessionId]; }) || [];
				// hold the host's per-session job feed open while the pill is
				// mounted — the rows above only populate for a watched session.
				// Gated on narrow: desktop keeps the exact 0.8.3 footprint.
				React.useEffect(function () {
					if (!narrow) return undefined;
					var face = mfxJobsFace();
					if (!face || typeof face.watchRows !== "function") return undefined;
					try { return face.watchRows(sessionId); } catch (e) { return undefined; }
				}, [sessionId, narrow]);
				var openState = React.useState(false);
				var open = openState[0], setOpen = openState[1];
				var topState = React.useState(52);
				var top = topState[0], setTop = topState[1];
				var nowState = React.useState(0);
				var now = nowState[0], setNow = nowState[1];
				var pillRef = React.useRef(null);
				var crumbRef = React.useRef(null);
				var expandedRef = React.useRef(null);
				// every catalog seat this session currently holds (legacy
				// hosts): the sheet-open effect seeds it AND toggleBranch
				// adds to it, because a branch tapped open after the sheet
				// is up takes its seat outside the effect. The cleanup
				// drains the whole set — a snapshot taken at open time
				// alone would strand tap-expanded branches.
				var seatsRef = React.useRef(null);
				if (seatsRef.current === null) seatsRef.current = {};
				var pendingNavRef = React.useRef(null);
				var bumpState = React.useState(0);
				var bump = function () { bumpState[1](bumpState[0] + 1); };

				// lineage chain: root ... current (same walk the host header does)
				var lineage = React.useMemo(function () {
					var chain = [];
					var seen = {};
					var cursor = sessionId;
					var guard = 0;
					while (cursor !== undefined && cursor !== null && guard++ < 64 && !seen[cursor]) {
						seen[cursor] = 1;
						var row = byId[cursor];
						if (row === undefined) break;
						chain.unshift({
							id: cursor,
							title: row.displayTitle || cursor,
							running: !!row.running
						});
						if (row.origin !== "subagent" || !row.parentId) break;
						cursor = row.parentId;
					}
					return chain;
				}, [byId, sessionId]);
				var rootId = lineage.length > 0 ? lineage[0].id : sessionId;
				var currentTitle = (byId[sessionId] && byId[sessionId].displayTitle) || sessionId;

				// A tree that lists the family but not your place in it only
				// answers half the question. The first render whose chain
				// carries ancestors (length > 1: the session itself plus a
				// parent) seeds the branch set with every ANCESTOR branch
				// between the family root and this session (its parent's
				// branch included, its own children not), so the row you
				// are standing on is on screen without hunting for it. The
				// branch sets live in a per-session map: leaving a session
				// and coming back restores exactly the set you left, a
				// manual collapse sticks for the life of the mount, and a
				// transient list gap (empty lineage — the state list-sync
				// recovery routinely produces) or a partial chain (the
				// session known, its parent not yet) keeps the entry
				// unresolved, so the reveal still applies when the chain
				// lands. Every session gets its own entry on first sight,
				// so a branch tap during a gap mutates an entry that
				// persists instead of a throwaway shared object.
				var branchBySessionRef = React.useRef(null);
				if (branchBySessionRef.current === null) branchBySessionRef.current = {};
				if (branchBySessionRef.current[sessionId] === undefined) {
					branchBySessionRef.current[sessionId] = { set: {}, resolved: false };
				}
				var branchEntry = branchBySessionRef.current[sessionId];
				// Known narrow edge, accepted: while the chain is partial —
				// the session's own row present but its parent's (or higher)
				// still missing — the drawn tree simply roots at the highest
				// known ancestor (or renders the loading placeholder for a
				// bare orphan), and the ancestors' reveal waits. The latch
				// therefore requires a chain that is both multi-row AND
				// genuinely rooted: lineage[0] must be the main session (or
				// an orphan row, whose parent the list does not know) — a
				// subagent-rooted chain like [mid, leaf] with the top still
				// unknown stays unresolved, so the reveal still applies when
				// the true root lands.
				var chainRootRow = lineage.length > 0 ? byId[lineage[0].id] : undefined;
				var chainComplete = lineage.length > 1
					&& (!chainRootRow || chainRootRow.origin !== "subagent" || !chainRootRow.parentId);
				if (chainComplete && !branchEntry.resolved) {
					var seeded = branchEntry.set;
					for (var reveal = 1; reveal < lineage.length - 1; reveal++) {
						seeded[lineage[reveal].id] = 1;
					}
					branchEntry.resolved = true;
				}
				expandedRef.current = branchEntry.set;

				// live children index + per-node subtree stats, all from the
				// session list: titles, running dots and counts need no request
				var tree = React.useMemo(function () {
					var kids = {};
					for (var key in byId) {
						var row = byId[key];
						if (row && row.origin === "subagent" && row.parentId) {
							(kids[row.parentId] || (kids[row.parentId] = [])).push(row);
						}
					}
					var stats = {};
					var visit = function (id, depth) {
						if (depth > 32) return { count: 0, running: 0 };
						var list = kids[id] || [];
						var total = 0;
						var running = 0;
						for (var i = 0; i < list.length; i++) {
							total++;
							if (list[i].running) running++;
							var sub = stats[list[i].id];
							if (sub === undefined) {
								sub = visit(list[i].id, depth + 1);
								stats[list[i].id] = sub;
							}
							total += sub.count;
							running += sub.running;
						}
						return { count: total, running: running };
					};
					for (var pid in kids) {
						if (stats[pid] === undefined) stats[pid] = visit(pid, 0);
					}
					return { kids: kids, stats: stats };
				}, [byId]);
				var rootStats = tree.stats[rootId] || { count: 0, running: 0 };

				var liveJobs = 0;
				var ji;
				for (ji = 0; ji < jobs.length; ji++) {
					if (jobs[ji].status === "running" || jobs[ji].status === "stopping") liveJobs++;
				}

				// a session switch closes the sheet; the branch sets live in
				// the per-session map and need no reset here
				React.useEffect(function () {
					setOpen(false);
				}, [sessionId]);

				// the clock ticks only while the sheet shows something alive
				React.useEffect(function () {
					if (!open) return undefined;
					if (liveJobs === 0 && rootStats.running === 0) return undefined;
					setNow(Date.now());
					var timer = setInterval(function () { setNow(Date.now()); }, 1000);
					return function () { clearInterval(timer); };
				}, [open, liveJobs, rootStats.running]);

				// Escape closes the sheet
				React.useEffect(function () {
					if (!open) return undefined;
					var onKey = function (event) {
						if (event.key === "Escape") setOpen(false);
					};
					document.addEventListener("keydown", onKey);
					return function () { document.removeEventListener("keydown", onKey); };
				}, [open]);

				// The breadcrumb opens on the CURRENT crumb — the end of the
				// chain is what the reader is looking for; the root end is
				// always reachable by scrolling back. Layout effect: the jump
				// happens before the first paint instead of a frame later.
				// Deps are primitives (session, resolved root, chain length):
				// keying on the lineage ARRAY would re-pin on every session-
				// list tick whose byId is re-objected, yanking the user back
				// to the end after they scrolled to the root.
				React.useLayoutEffect(function () {
					if (!open) return undefined;
					var el = crumbRef.current;
					if (!el) return undefined;
					try { el.scrollLeft = el.scrollWidth; } catch (e) {}
					return undefined;
				}, [open, sessionId, rootId, lineage.length]);

				// sheet open: fetch the root catalog if absent — through the
				// forced path, so a childless root still resolves to its empty
				// ready catalog instead of a perpetual loading row. Live
				// membership needs no subscription seat on host 0.2+: catalog
				// events arrive as projection frames for every attached
				// session; the legacy open-catalog seat is kept for older
				// hosts that still push per-observer.
				React.useEffect(function () {
					if (!open) return undefined;
					var sessions = ctx.sessions;
					if (!sessions) return undefined;
					// The effect records the seats this open takes in
					// seatsRef; toggleBranch (and forceCatalog) add the ones
					// taken later, outside any effect. The cleanup drains
					// the WHOLE set — on legacy hosts that set is the only
					// bookkeeping of what must be closed.
					seatsRef.current[rootId] = 1;
					var pid;
					for (pid in expandedRef.current) {
						seatsRef.current[pid] = 1;
					}
					try {
						var catalog = catalogs[rootId];
						if (catalog === undefined || catalog.state === "error" || catalog.state === "loading") {
							var force = mfxForceCatalogRefresh;
							if (force !== null) void force(rootId);
							else if (typeof sessions.refreshProjections === "function") void sessions.refreshProjections(rootId);
						}
						// setSubagentCatalogOpen is a pre-0.2 seat (the 0.2
						// manager pushes catalog membership via projection
						// frames — no per-observer registration to open/close)
						if (typeof sessions.setSubagentCatalogOpen === "function") sessions.setSubagentCatalogOpen(rootId, true);
						// branches kept expanded from a previous open resume
						// their live-membership subscription. The auto-reveal
						// pre-populates this set, so the FIRST open takes one
						// seat per ancestor — only on legacy hosts though:
						// host 0.2 has no setSubagentCatalogOpen at all and
						// pushes membership via projection frames.
						for (pid in expandedRef.current) {
							if (typeof sessions.setSubagentCatalogOpen === "function") sessions.setSubagentCatalogOpen(pid, true);
						}
					} catch (e) {}
					return function () {
						// clear the bookkeeping even when this host has no
						// seat API — stale ids must not accumulate forever
						var seated = seatsRef.current;
						seatsRef.current = {};
						if (typeof sessions.setSubagentCatalogOpen !== "function") return undefined;
						for (var sid in seated) {
							try { sessions.setSubagentCatalogOpen(sid, false); } catch (e) {}
						}
					};
				}, [open, rootId]);

				// a tap on a row whose mode is not known yet (catalog still
				// loading) parks itself here; when the forced refresh lands,
				// the navigation completes on its own
				React.useEffect(function () {
					var pending = pendingNavRef.current;
					if (pending === null) return;
					if (Date.now() - pending.at > 6000) {
						pendingNavRef.current = null;
						return;
					}
					var summary = byId[pending.id];
					if (summary === undefined || summary.origin !== "subagent") {
						pendingNavRef.current = null;
						return;
					}
					var cat = catalogs[summary.parentId];
					if (cat === undefined || cat.entries === undefined) return;
					for (var i = 0; i < cat.entries.length; i++) {
						var entry = cat.entries[i];
						if (entry.id === pending.id) {
							pendingNavRef.current = null;
							navigateTo(pending.id, entry, summary.parentId);
							return;
						}
					}
				}, [catalogs, byId]);

				function closeSheet() { setOpen(false); }

				// Bypass the agents guard: these fetches answer a user gesture
				// (an error retry, a row tapped while its mode was still
				// unknown), so they must actually run.
				function forceCatalog(pid) {
					var sessions = ctx.sessions;
					if (sessions === undefined || pid === undefined) return;
					try {
						if (typeof sessions.setSubagentCatalogOpen === "function") {
							sessions.setSubagentCatalogOpen(pid, true);
							// this seat is taken outside the open effect — it
							// must land in the same drain set or it leaks for
							// the life of the session
							seatsRef.current[pid] = 1;
						}
						var force = mfxForceCatalogRefresh;
						if (force !== null) void force(pid);
						else if (typeof sessions.refreshProjections === "function") void sessions.refreshProjections(pid);
					} catch (e) {}
				}

				function toggleBranch(pid) {
					if (expandedRef.current[pid]) {
						delete expandedRef.current[pid];
						delete seatsRef.current[pid];
						try {
							if (typeof ctx.sessions.setSubagentCatalogOpen === "function") ctx.sessions.setSubagentCatalogOpen(pid, false);
						} catch (e) {}
					} else {
						expandedRef.current[pid] = 1;
						// expanding fetches only what is missing; a ready
						// catalog just resumes its live subscription
						var catalog = catalogs[pid];
						if (catalog === undefined || catalog.state === "error") forceCatalog(pid);
						else {
							seatsRef.current[pid] = 1;
							try {
								if (typeof ctx.sessions.setSubagentCatalogOpen === "function") ctx.sessions.setSubagentCatalogOpen(pid, true);
							} catch (e) {}
						}
					}
					bump();
				}

				function navigateTo(id, entry, parentId) {
					var sessions = ctx.sessions;
					if (sessions === undefined) return;
					var summary = byId[id];
					var isSubagent = summary !== undefined && summary.origin === "subagent";
					var address = null;
					try { address = sessions.subagentAddress(id) || null; } catch (e) {}
					if (address === null && entry !== null && entry !== undefined
						&& parentId !== undefined) {
						address = { parentSessionId: parentId, childSessionId: id, mode: entry.mode };
					}
					if (address === null && isSubagent) {
						// an address the controller cannot resolve means the
						// parent's catalog is not loaded yet — park the tap and
						// fetch, so the child does not land on a broken route
						var pid = summary.parentId;
						var cat = catalogs[pid];
						var found = false;
						if (cat !== undefined && cat.entries !== undefined) {
							for (var i = 0; i < cat.entries.length; i++) {
								if (cat.entries[i].id === id) { found = true; break; }
							}
						}
						if (!found) {
							pendingNavRef.current = { id: id, at: Date.now() };
							forceCatalog(pid);
							return;
						}
					}
					// host 0.2 routes everything through the workspace face:
					// openSession accepts a bare session id or an addressed
					// child; the legacy sessions.open/openSubagent paths stay
					// as feature-detected fallbacks for older hosts
					try {
						var workspace = null;
						if (typeof ctx.get === "function") workspace = ctx.get("uiWorkspace") || null;
						if (workspace && typeof workspace.openSession === "function") {
							workspace.openSession(address !== null ? address : id);
						} else if (address !== null && typeof sessions.openSubagent === "function") {
							sessions.openSubagent(address);
						} else if (typeof sessions.open === "function") {
							sessions.open(id);
						}
					} catch (e1) {
						try { if (typeof sessions.open === "function") sessions.open(id); } catch (e2) {}
					}
					closeSheet();
				}

				function openSheet() {
					var rect = pillRef.current !== null ? pillRef.current.getBoundingClientRect() : null;
					var t = rect !== null ? rect.bottom + 6 : 52;
					var capped = Math.max(8, Math.min(t, window.innerHeight - 140));
					setTop(capped);
					setOpen(true);
				}

				function sectionLabel(text) {
					return React.createElement("div", {
						key: "sec" + text,
						style: {
							padding: "10px 12px 4px", fontSize: "11px", letterSpacing: ".06em",
							textTransform: "uppercase", opacity: ".55", fontWeight: 600, whiteSpace: "nowrap",
							overflow: "hidden", textOverflow: "ellipsis"
						}
					}, text);
				}

				// `trail` is the guide state inherited from the ancestors:
				// trail[c] is true when the ancestor at column c has a
				// following sibling, i.e. when its vertical runs on through
				// this row. Only a row that DESCENDS appends its own
				// "has a follower" bit (`!last` below) — a leaf row's bit
				// would claim a trunk that nothing continues, which is why
				// the recursion site, not the row, owns the append.
				function branchRows(pid, level, out, trail) {
					trail = trail || [];
					var cat = catalogs[pid];
					var kids = tree.kids[pid] || [];
					var seen = {};
					var models = [];
					var i;
					for (i = 0; i < kids.length; i++) {
						seen[kids[i].id] = 1;
						models.push({
							id: kids[i].id,
							title: kids[i].displayTitle || kids[i].id,
							running: !!kids[i].running,
							entry: catalogEntry(cat, kids[i].id)
						});
					}
					if (cat !== undefined && cat.entries !== undefined) {
						for (i = 0; i < cat.entries.length; i++) {
							var entry = cat.entries[i];
							if (seen[entry.id]) continue;
							models.push({
								id: entry.id,
								title: entry.label || entry.id,
								running: entry.running === true,
								entry: entry
							});
						}
					}
					var loading = cat === undefined || cat.state === "loading";
					if (models.length === 0 && loading) {
						// the placeholder is drawn as a row with the same rail
						// indent; as a first-and-only row it draws the stub
						// alone — deliberately no vertical, matching real rows
						out.push(React.createElement("div", {
							key: "ld" + pid,
							"data-mfx-tree-row": "",
							"data-mfx-tree-depth": level,
							style: { display: "flex", alignItems: "center" }
						},
							// a placeholder is a first-and-only row: nothing
							// above it at its own column, so stub alone
							mfxTreeRail(level, trail, true, true),
							React.createElement("div", {
								style: { padding: "8px 12px 8px 10px", opacity: ".6", fontSize: "12px", flex: "1 1 auto" }
							}, mfxT("正在加载代理目录…", "正在載入代理目錄…", "Loading the agent catalog…"))));
						return;
					}
					if (models.length === 0 && cat !== undefined && cat.state === "error") {
						out.push(React.createElement("div", {
							key: "er" + pid,
							"data-mfx-tree-row": "",
							"data-mfx-tree-depth": level,
							style: { display: "flex", alignItems: "center" }
						},
							mfxTreeRail(level, trail, true, true),
							React.createElement("div", {
								style: { display: "flex", alignItems: "center", gap: "8px", padding: "6px 12px 6px 10px", flex: "1 1 auto" }
							},
								React.createElement("span", { style: { fontSize: "12px", color: MFX_ERROR, flex: "1 1 auto" } },
									mfxT("目录加载失败", "目錄載入失敗", "The catalog failed to load")),
								React.createElement("button", {
									type: "button", onClick: function () { forceCatalog(pid); bump(); },
									style: { flex: "none", padding: "4px 10px", borderRadius: "8px", border: "1px solid rgba(128,128,140,.4)", background: "transparent", color: "inherit", fontSize: "12px", cursor: "pointer" }
								}, mfxT("重试", "重試", "Retry")))));
						return;
					}
					for (i = 0; i < models.length; i++) {
						var model = models[i];
						var entry2 = model.entry;
						/* catalog rows carry no hasChildren hint on host 0.2:
						   a branch is expandable unless its own catalog is a
						   known-empty leaf (the host's dropdown uses the same
						   rule); list-only rows fall back to the live tree */
						var expandable;
						if (entry2 !== undefined && entry2 !== null) {
							var own = catalogs[entry2.id];
							expandable = !(own !== undefined && own.state === "ready" && own.entries.length === 0);
						} else {
							expandable = !!(tree.kids[model.id] && tree.kids[model.id].length);
						}
						var st = tree.stats[model.id] || { count: 0, running: 0 };
						var isExpanded = !!expandedRef.current[model.id];
						// `last` is computed over `models` — live rows and
						// catalog-only rows merged. The depth-0 rows are the
						// root's children and the root draws no row of its
						// own, so "is this row its parent's successor" never
						// bites here; a change that draws the root as a row
						// must revisit this.
						var last = i === models.length - 1;
						var first = i === 0;
						var isCurrentRow = model.id === sessionId;
						out.push(React.createElement("div", {
							key: "c" + model.id,
							"data-mfx-tree-row": "",
							"data-mfx-tree-depth": level,
							"data-mfx-tree-current": isCurrentRow ? "1" : "0",
							style: { display: "flex", alignItems: "center" }
						},
							mfxTreeRail(level, trail, last, first),
							React.createElement("button", {
								type: "button",
								style: mfxRowButtonStyle,
								// the row div is only a layout wrapper: the
								// state a screen reader can perceive lives on
								// the control it can actually focus
								"aria-current": isCurrentRow ? "true" : undefined,
								onClick: (function (rowModel) {
									return function () { navigateTo(rowModel.id, rowModel.entry, pid); };
								})(model)
							},
								mfxDot(model.running ? MFX_RUNNING : MFX_IDLE, model.running),
								React.createElement("span", {
									style: isCurrentRow
										? Object.assign({}, mfxRowTextStyle, { fontWeight: 600 })
										: mfxRowTextStyle
								}, model.title),
								st.count > 0 ? mfxBadge(String(st.count) + (st.running > 0 ? " · " + st.running + "↑" : "")) : null
							),
							expandable
								? React.createElement("button", {
									type: "button",
									style: mfxChevButtonStyle,
									"aria-expanded": isExpanded,
									"aria-label": mfxT("展开子代理", "展開子代理", "Expand subagents"),
									onClick: (function (rowId) {
										return function () { toggleBranch(rowId); };
									})(model.id)
								}, mfxChevron(isExpanded))
								: React.createElement("span", { style: { flex: "none", width: "32px" } })));
						if (isExpanded && expandable) {
							branchRows(model.id, level + 1, out, trail.concat([!last]));
						}
					}
				}

				function catalogEntry(cat, childId) {
					if (cat === undefined || cat.entries === undefined) return undefined;
					for (var i = 0; i < cat.entries.length; i++) {
						if (cat.entries[i].id === childId) return cat.entries[i];
					}
					return undefined;
				}

				if (!narrow || useSessions === undefined) return null;

				var sheet = null;
				if (open && createPortalFn !== null) {
					var body = [];
					// lineage as ONE breadcrumb row: root › … › current.
					// The old shape gave every ancestor its own full-width
					// row, so a family three levels deep pushed the subagent
					// tree below the fold of a phone sheet. A breadcrumb
					// carries the same path in one line, keeps every ancestor
					// tappable, and scrolls sideways when the chain is long.
					if (lineage.length > 1) {
						var crumbKids = [];
						for (var li = 0; li < lineage.length; li++) {
							if (li > 0) crumbKids.push(React.createElement("span", {
								key: "crs" + li,
								"aria-hidden": "true",
								style: { flex: "none", opacity: ".45", fontSize: "12px", lineHeight: "18px" }
							}, "\u203A"));
							(function (node, index) {
								var isCurrent = index === lineage.length - 1;
								var st = tree.stats[node.id] || { count: 0, running: 0 };
								var crumb = [];
								// every crumb keeps its status dot — idle grey
								// included — the same affordance the retired
								// per-ancestor rows carried
								crumb.push(mfxDot(node.running ? MFX_RUNNING : MFX_IDLE, node.running));
								crumb.push(React.createElement("span", {
									style: {
										flex: "0 1 auto", minWidth: "0", overflow: "hidden",
										whiteSpace: "nowrap", textOverflow: "ellipsis"
									}
								}, node.title));
								// the ancestor's descendant count, kept from the
								// old rows: it is the one number a branch tells
								// you before you open it. The current session
								// needs none — its row below is bold, and the
								// section label counts the whole family.
								if (!isCurrent && st.count > 0) crumb.push(React.createElement("span", {
									"data-mfx-crumb-count": st.count,
									style: {
										flex: "none", padding: "0 4px", borderRadius: "5px",
										fontSize: "10px", lineHeight: "14px",
										background: "rgba(128,128,140,.16)", opacity: ".85",
										fontVariantNumeric: "tabular-nums"
									}
								}, String(st.count)));
								// the current crumb is a SPAN, not a button that
								// does nothing: it cannot be navigated to, and
								// a focusable control with no action reads as
								// broken to a keyboard or screen-reader user.
								//
								// The 44px floor means this row only ever
								// SCROLLS at ≥7 crumbs (≈57px each against a
								// 344px content box); below that the titles
								// shrink and ellipsize instead — the crumb's
								// tooltip and the tap-through are the recovery.
								var crumbProps = {
									key: "cr" + node.id,
									title: node.title,
									"data-mfx-crumb": isCurrent ? "current" : "ancestor",
									"aria-current": isCurrent ? "page" : undefined,
									style: {
										flex: "0 1 auto", minWidth: "44px", maxWidth: "50%",
										display: "inline-flex", alignItems: "center",
										gap: "5px", padding: "2px 5px",
										borderRadius: "7px", border: "none", background: "transparent",
										color: "inherit", opacity: isCurrent ? "1" : ".72",
										fontWeight: isCurrent ? 600 : 400,
										fontSize: "12px", lineHeight: "18px",
										cursor: isCurrent ? "default" : "pointer"
									}
								};
								if (isCurrent) {
									crumbKids.push(React.createElement("span", crumbProps, crumb));
								} else {
									crumbProps.type = "button";
									crumbProps.onClick = function () { navigateTo(node.id, undefined, undefined); };
									crumbKids.push(React.createElement("button", crumbProps, crumb));
								}
							})(lineage[li], li);
						}
						body.push(React.createElement("nav", {
							key: "crumbs",
							ref: crumbRef,
							"aria-label": mfxT("会话层级", "會話層級", "Session lineage"),
							style: {
								display: "flex", alignItems: "center", gap: "4px",
								padding: "8px 12px 4px", overflowX: "auto", overflowY: "hidden",
								overscrollBehaviorX: "contain", whiteSpace: "nowrap",
								scrollbarWidth: "none", WebkitOverflowScrolling: "touch"
							}
						}, crumbKids));
					}
					// subagent tree rooted at the family root
					body.push(sectionLabel(mfxT("子代理（", "子代理（", "Subagents (") + rootStats.count + mfxT("）", "）", ")")));
					var treeOut = [];
					branchRows(rootId, 0, treeOut, []);
					if (treeOut.length === 0) {
						treeOut.push(React.createElement("div", {
							key: "none",
							style: { padding: "8px 12px", opacity: ".6", fontSize: "12px" }
						}, mfxT("没有子代理", "沒有子代理", "No subagents")));
					}
					body.push(React.createElement("div", {
						key: "tree",
						style: { paddingLeft: "6px" }
					}, treeOut));
					// jobs
					if (jobs.length > 0) {
						body.push(sectionLabel(mfxT("后台任务（", "背景任務（", "Background jobs (") + jobs.length + mfxT("）", "）", ")")));
						for (var jbi = 0; jbi < jobs.length; jbi++) {
							(function (job) {
								var live = job.status === "running" || job.status === "stopping";
								var elapsed = live
									? (now > 0 ? now : Date.now()) - job.startedAt
									: (job.finishedAt ?? job.startedAt) - job.startedAt;
								body.push(React.createElement("div", {
									key: "job" + job.id,
									style: { display: "flex", alignItems: "center", gap: "8px", padding: "7px 12px", fontSize: "12px" }
								},
									mfxDot(mfxJobColor(job.status), live),
									React.createElement("span", {
										style: {
											flex: "none", padding: "0 6px", borderRadius: "5px",
											background: "rgba(128,128,140,.16)", fontSize: "11px", lineHeight: "17px"
										}
									}, job.kind || "?"),
									React.createElement("span", { style: mfxRowTextStyle, title: job.label }, job.label || job.id),
									React.createElement("span", {
										style: { flex: "none", opacity: ".6", maxWidth: "38%", overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" },
										title: job.detail || job.status
									}, job.detail || job.status),
									React.createElement("span", { style: { flex: "none", opacity: ".6", fontVariantNumeric: "tabular-nums" } },
										mfxDuration(elapsed))));
							})(jobs[jbi]);
						}
					}
					sheet = createPortalFn(React.createElement(React.Fragment, null,
						React.createElement("div", {
							key: "mfx-sheet-backdrop",
							onClick: closeSheet,
							style: { position: "fixed", inset: "0", zIndex: MFX_SHEET_Z - 1, background: "rgba(0,0,0,.25)" }
						}),
						React.createElement("div", {
							key: "mfx-sheet",
							role: "dialog",
							"aria-modal": "true",
							"aria-label": mfxT("会话、子代理与后台任务", "會話、子代理與背景任務", "Sessions, subagents and background jobs"),
							style: {
								position: "fixed", left: "10px", right: "10px", top: top + "px",
								maxHeight: "calc(100vh - " + (top + 12) + "px)", zIndex: MFX_SHEET_Z,
								overflowY: "auto", overscrollBehavior: "contain",
								borderRadius: "14px", border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,140,.35))",
								background: "var(--dsw-specific-menu, #23252b)",
								color: "var(--dsw-alias-label-primary, #e6e6e9)",
								boxShadow: "0 12px 40px rgba(0,0,0,.4)"
							}
						},
							React.createElement("div", {
								style: {
									display: "flex", alignItems: "center", gap: "8px",
									padding: "10px 10px 6px 14px", position: "sticky", top: "0",
									background: "inherit", borderBottom: "1px solid rgba(128,128,140,.2)"
								}
							},
								React.createElement("span", {
									style: { flex: "1 1 auto", minWidth: "0", fontWeight: 600, fontSize: "13px", overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }
								}, currentTitle),
								rootStats.running > 0 ? mfxDot(MFX_RUNNING, true) : null,
								React.createElement("button", {
									type: "button", onClick: closeSheet,
									"aria-label": mfxT("关闭", "關閉", "Close"),
									style: { flex: "none", width: "30px", height: "30px", display: "grid", placeItems: "center", border: "none", borderRadius: "8px", background: "transparent", color: "inherit", cursor: "pointer" }
								}, mfxCloseIcon())),
							body)), document.body);
				}

				return React.createElement(React.Fragment, null,
					React.createElement("div", {
						"data-mfx-collector": "1",
						style: { flex: "1 1 auto", minWidth: 0, display: "flex" }
					},
						React.createElement("button", {
							ref: pillRef,
							type: "button",
							onClick: openSheet,
							"aria-expanded": open,
							"aria-label": (function () {
							// the chip's visible pair is invisible to AT (the
							// pill's own label overrides its subtree), so fold
							// it into the pill's name
							var base = mfxT("查看会话层级、子代理与后台任务", "檢視會話層級、子代理與背景任務", "View the session lineage, subagents and background jobs");
							var segs = mfxChipSegs(rootStats, liveJobs, jobs.length);
							if (segs.length === 0) return base;
							var names = [];
							for (var si = 0; si < segs.length; si++) {
								names.push(segs[si].active + mfxT(" / ", " / ", " / ") + segs[si].total + segs[si].label);
							}
							return base + mfxT(" — ", " — ", " — ") + names.join(mfxT("，", "，", ", "));
						})(),
							style: {
								flex: "1 1 auto", minWidth: 0, display: "flex", alignItems: "center",
								gap: "8px", height: "30px", padding: "0 10px", borderRadius: "9px",
								border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,140,.35))",
								background: "transparent", color: "inherit", cursor: "pointer", fontSize: "12px",
								// the row can hand the pill less than its
								// min-content (chip + burger); clip instead of
								// painting past the rounded border. inline-size
								// containment makes the pill the query container
								// for the label collapse below.
								overflow: "hidden",
								containerType: "inline-size"
							}
						},
							mfxBurger(),
							React.createElement("span", {
								style: {
									flex: "1 1 auto", minWidth: 0, overflow: "hidden",
									whiteSpace: "nowrap", textOverflow: "ellipsis",
									textAlign: "left", fontWeight: 500, fontSize: "13px"
								}
							}, currentTitle),
							mfxCountsChip(rootStats, liveJobs, jobs.length))),
					sheet);
			}

			// The narrow-header collector is retired (0.3.0): the Host header carries its own
			// title row, lineage capsule and session panel, and the stylesheet no longer hides
			// any of them, so nothing is registered in this slot any more.
		}

		// ---------- 14. list render throttle ----------
		// The host's session control stream pushes one whole-value frame per
		// projection change of EVERY attached session to EVERY client. One
		// projection (subagentTiming) re-objects on every committed event
		// while a subagent turn is active, so a fleet of running agents
		// emits a continuous 50-150 frames/s — and each frame marks the
		// session LIST notifier dirty, whose rebuild walks every summary
		// (2400+ here) plus an O(n^2) entry-cache sweep. Measured on this
		// deployment: ~90% of main-thread time in buildListSnapshot while
		// background sessions streamed; a phone needed a page reload.
		//
		// The wrap changes only WHEN the list re-renders, never WHAT it
		// renders: projection frames keep landing in the per-session stores
		// immediately (seq-ordered, whole-value, nothing lost), queue and
		// per-session notifiers stay untouched (steering rows and the open
		// conversation still update instantly), and the list notifier's
		// dirty mark is coalesced onto a trailing timer. The interval
		// adapts to the measured cost of the rebuild itself (5x, clamped
		// to [150ms, 1s]) so a big session history can never outrun the
		// device: the rebuild stays at most ~20% duty cycle.
		var listThrottleStats = { coalesced: 0, flushes: 0, intervalMs: 200, rebuildEmaMs: 0 };
		if (flag("listthrottle", true)) {
			try {
				var svcLT = ctx.sessions;
				var managerLT = svcLT && svcLT.manager ? svcLT.manager
					: (svcLT && typeof svcLT.refreshList === "function" ? svcLT : null);
				var notifierLT = managerLT && managerLT.notifier
					&& typeof managerLT.notifier.markDirty === "function"
					? managerLT.notifier : null;
				if (notifierLT !== null && !notifierLT.__mfxListThrottle) {
					notifierLT.__mfxListThrottle = true;
					var origMarkDirty = notifierLT.markDirty.bind(notifierLT);
					var LT_MIN_MS = 150, LT_MAX_MS = 1000;
					var ltInterval = 200;
					var ltPending = false, ltTimer = null;
					var ltFlush = function () {
						ltTimer = null;
						if (!ltPending) return;
						ltPending = false;
						listThrottleStats.flushes++;
						origMarkDirty();
					};
					// The dirty bit goes down IMMEDIATELY, the notify is what
					// coalesces. The manager's list snapshot is a cache whose
					// only refresh path is notifier.rebuild, and list
					// mutations (recordMutation) write this.summaries
					// directly: a fork's synchronous-addressability contract
					// reads getListSnapshot() a microtask after the mutation,
					// gated by ensureFresh()'s dirty check. Deferring the bit
					// would serve that read a stale cache and break fork and
					// create; deferring only origMarkDirty (the subscriber
					// notify + flush) keeps the 150fps render storm coalesced
					// while on-demand reads keep rebuilding synchronously —
					// and a read-rebuilt cache (ensureFresh clears the bit)
					// still notifies on the trailing timer, which re-marks
					// dirty before its microtask flush.
					notifierLT.markDirty = function () {
						notifierLT.dirty = true;
						if (ltPending) { listThrottleStats.coalesced++; return; }
						ltPending = true;
						if (ltTimer !== null) return;
						ltTimer = setTimeout(ltFlush, ltInterval);
					};
					// Adapt the interval to the real rebuild cost: the
					// manager's notifier rebuilds the list snapshot, so
					// timing that callback measures exactly the work each
					// flush buys. An EMA keeps one outlier rebuild from
					// spiking the interval; reads of a clean cache cost ~0
					// and pull it back down.
					if (typeof notifierLT.rebuild === "function" && !notifierLT.__mfxListTimed) {
						notifierLT.__mfxListTimed = true;
						var origRebuild = notifierLT.rebuild;
						notifierLT.rebuild = function () {
							var t0 = Date.now();
							var out = origRebuild.apply(this, arguments);
							var cost = Date.now() - t0;
							listThrottleStats.rebuildEmaMs = listThrottleStats.rebuildEmaMs === 0
								? cost
								: listThrottleStats.rebuildEmaMs * 0.7 + cost * 0.3;
							var next = Math.min(LT_MAX_MS, Math.max(LT_MIN_MS, Math.ceil(listThrottleStats.rebuildEmaMs * 5)));
							if (next !== ltInterval) {
								ltInterval = next;
								listThrottleStats.intervalMs = next;
							}
							return out;
						};
					}
					window.__mfxListThrottleDebug = function () {
						return JSON.parse(JSON.stringify(listThrottleStats));
					};
				}
			} catch (e) {}
		}
		// ---------- 16. conversation mode — the fallback-lane page ----------
		// The host half (lib/conversation-mode.js) applies one plan-exhaustion
		// policy to every conversation. This page owns three blocks that belong
		// together:
		//
		//   1. the policy (on/off, fall back or pause),
		//   2. the fallback lane, whose ORDER is the whole content of the
		//      setting and so needs drag AND ↑/↓ (a drag is not an accessible
		//      reordering gesture), and
		//   3. the live state of the restore side — which conversations are
		//      sitting on a metered model, which are parked, and a button that
		//      returns ONE batch now instead of waiting for the next sweep.
		//
		// Everything is rendered from the HOST'S OWN UI kit
		// (`@deepseek-ai/dsh-client-ui-primitives`, declared in package.json's
		// `dsh.client.external`). That is the point of this rewrite: hand-drawn
		// controls never matched the settings page they sit in — wrong type
		// scale, a picker with two nested borders, a popup that looked nothing
		// like the Host's menus. Switch, SegmentedControl, Button, Input, Menu,
		// Tag and the icon set are the very components the Host's own pages
		// render, with the same measurements and the same theme tokens.
		//
		// Degrading, not failing: a Host that does not serve the kit yields
		// `primitives === null`, and every control falls back to a plain
		// element with the same props contract. The engine — and the twelve
		// other features in this bundle — keep working either way.
		if (flag("conversationmode", true)) {
			var cmT = function (zh, hant, en) {
				return mfxTr(zh, hant, en);
			};
			/**
			 * Recency in the sidebar's own words ("3小时", "10分钟", not a full
			 * timestamp): the wake list is meant to read like the list on the
			 * left, and a wall-clock date does not.
			 */
			var cmAgo = function (at) {
				var then = Number(at);
				if (!isFinite(then) || then <= 0) return "";
				var diff = Date.now() - then;
				if (diff < 60 * 1000) return cmT("刚刚", "剛剛", "now");
				var minutes = Math.floor(diff / 60000);
				if (minutes < 60) return cmT(minutes + "分钟", minutes + "分鐘", minutes + "min");
				var hours = Math.floor(minutes / 60);
				if (hours < 24) return cmT(hours + "小时", hours + "小時", hours + "h");
				var days = Math.floor(hours / 24);
				if (days < 30) return cmT(days + "天", days + "天", days + "d");
				var months = Math.floor(days / 30);
				if (months < 12) return cmT(months + "个月", months + "個月", months + "mo");
				return cmT(Math.floor(months / 12) + "年", Math.floor(months / 12) + "年", Math.floor(months / 12) + "y");
			};
			/** Device mirror, written only when the Host refuses a lane write. */
			var CM_LOCAL_KEY = "mfx-conversation-lane";
			/** Device mirror for the schedule list, for the same reason. */
			var CM_PROFILES_KEY = "mfx-conversation-profiles";
			/**
			 * A schedule write that the Host has not echoed back yet.
			 *
			 * The page polls the namespace every few seconds. Without this slot a poll
			 * that lands between the write and the Host applying it reads the OLD list
			 * and paints it back, so a schedule the user just added disappears and
			 * reappears ("flickering"). While a write is outstanding the local value
			 * wins; it is dropped as soon as the Host echoes the same bytes, or after
			 * a grace period so a silently dropped write cannot pin the page forever.
			 */
			var cmProfilesPending = null;
			/** The Host refused a schedule write: the device mirror is the truth. */
			var cmProfilesLocalOnly = false;
			// WHEN the Host last refused the schedule write. The device mirror is a
			// fallback for THAT refusal, not a second source of truth: after
			// CM_MIRROR_TTL_MS the mirror steps aside and the Host's value is read
			// again, so a Host that comes back is not shadowed forever.
			var cmProfilesLocalOnlyAt = 0;
			var CM_MIRROR_TTL_MS = 10 * 60 * 1000;
			/** While the page is mounted, how often the engine state is re-read. */
			var CM_STATE_MS = 5000;
			/**
			 * Cadence for a hidden tab: the page is not on screen, so a 5 s
			 * heartbeat buys nothing and the Host is exactly what this poll costs.
			 * A visible tab returns to CM_STATE_MS immediately on focus.
			 */
			var CM_STATE_HIDDEN_MS = 30000;
			/** One lane entry: `provider/model`, or `provider/model/effort`. */
			var CM_ENTRY_RE = /^[^\s\/]+\/[^\s\/]+(?:\/[^\s\/]+)?$/;
			/** A refused lane write is outstanding: the mirror beats the poll. */
			var cmLocalOnly = false;

			// ---- the Host UI kit, or a same-contract stand-in ----------------
			//
			// One object, resolved once. `degraded` records which one we got:
			// the real Host components when the module table serves them, or a
			// plain-element stand-in with the same props contract when it does
			// not. Callers never branch on it — every control works either way.
			//
			// NEVER null: a kit missing any of the three structural components
			// (Switch / Button / SegmentedControl) yields the degraded kit —
			// same-contract plain elements themed through the Host's tokens —
			// because `degraded` is a fact to carry, not a reason to crash. A
			// null here would take the whole settings section down with a
			// TypeError from the first `kit.Switch` read, which is the opposite
			// of the degradation this page promises.
			var cmKit = (function () {
				var h = React.createElement;
				var kit = primitives === null || primitives === undefined ? {} : primitives;
				// A Host component is a function (plain) OR a forwarded/memo
				// component — an OBJECT carrying `render` and/or a React $$typeof
				// brand. Button ships as React.forwardRef, so a typeof==="function"
				// check is true for Switch but false for Button, and the page
				// degraded itself on the real host while every seed check passed.
				// Measured in the live console before this fix:
				//   resolved=object Switch=function Button=object complete=false
				var isComponent = function (value) {
					if (typeof value === "function") return true;
					// forwardRef/memo are objects with a render FUNCTION; a bare
					// $$typeof brand without one (a lazy payload) is not renderable
					// here and must take the degraded path.
					return value !== null && value !== undefined && typeof value === "object"
						&& typeof value.render === "function";
				};
				var has = function (name) { return isComponent(kit[name]); };
				var complete = has("Switch") && has("Button") && has("SegmentedControl");
				// The kit resolves from the shell's static module table, not from
				// node_modules — a node-side `require.resolve` MISSING here proves
				// nothing about the browser. But resolution is a runtime fact the
				// source-level gates cannot pin, so the degradation says its name:
				// this line in the console is the observable half of that contract,
				// carrying the per-component shape so the next shape surprise reads
				// itself instead of hiding behind "UNAVAILABLE".
				try {
					console.info("[dsh-mobile-upgrade] host UI kit " + (complete ? "resolved" : "UNAVAILABLE — plain fallback controls")
						+ " (Switch=" + typeof kit.Switch + " Button=" + typeof kit.Button
						+ " SegmentedControl=" + typeof kit.SegmentedControl + ")");
				} catch (e) {}
				var iconNames = [
					"IconDragHandleOutlineRegular", "IconChevronUpOutlineRegular",
					"IconChevronDownOutlineRegular", "IconCloseOutlineRegular",
					"IconRefreshOutlineRegular", "IconClockOutlineRegular",
					"IconPlanOutlineRegular",
				];
				if (!complete) {
					// Degraded kit: plain elements with the same props contract
					// (checked/onChange, disabled/onClick/children, value/options/
					// onChange/label). Icons are null so the page's existing
					// `=== null` fallbacks (text glyphs) kick in.
					var icons0 = {};
					iconNames.forEach(function (name) { icons0[name] = null; });
					return {
						degraded: true,
						Switch: function (p) {
							return h("input", {
								type: "checkbox", checked: p.checked === true,
								disabled: p.disabled === true, "aria-label": p.label,
								onChange: function () { p.onChange(p.checked !== true); },
							});
						},
						Button: function (p) {
							return h("button", {
								type: "button", disabled: p.disabled === true,
								onClick: p.onClick, className: p.className, id: p.id,
							}, p.children);
						},
						SegmentedControl: function (p) {
							return h("select", {
								id: p.id, value: p.value, "aria-label": p.label,
								disabled: p.disabled === true,
								onChange: function (e) { p.onChange(e.target.value); },
							}, p.options.map(function (o) {
								return h("option", { key: o.value, value: o.value }, o.label);
							}));
						},
						Input: null,
						Menu: null,
						Tag: null,
						icons: icons0,
						tag: function (tone, text) {
							return h("span", { "data-mfx-tag": tone, style: { fontSize: "11px", opacity: 0.8 } }, text);
						},
					};
				}
				var icons = {};
				iconNames.forEach(function (name) { icons[name] = has(name) ? kit[name] : null; });
				return {
					degraded: false,
					Switch: kit.Switch,
					Button: kit.Button,
					SegmentedControl: kit.SegmentedControl,
					Input: has("Input") ? kit.Input : null,
					Menu: has("Menu") ? kit.Menu : null,
					Tag: has("Tag") ? kit.Tag : null,
					icons: icons,
					/** A Tag that degrades to a bare span, so callers never branch. */
					tag: function (tone, text) {
						return has("Tag")
							? h(kit.Tag, { tone: tone }, text)
							: h("span", { "data-mfx-tag": tone, style: { fontSize: "11px", opacity: 0.8 } }, text);
					},
				};
			})();

			// ---- storage ---------------------------------------------------
			/** Two entries are the same route when provider and model match. */
			function cmEntryKey(entry) {
				var parts = String(entry).split("/");
				return (parts[0] || "") + "/" + (parts[1] || "");
			}
			/** The lane in the shape the host half parses. */
			function cmParseLane(raw) {
				var out = [];
				var seen = {};
				var pieces = (raw === null || raw === undefined ? "" : String(raw)).split(/[\n,]+/);
				for (var i = 0; i < pieces.length; i++) {
					var entry = pieces[i].trim();
					if (entry.length === 0) continue;
					if (!CM_ENTRY_RE.test(entry)) continue;
					var key = cmEntryKey(entry);
					if (seen[key] === true) continue;
					seen[key] = true;
					out.push(entry);
				}
				return out;
			}
			/** The config-form face, when this Host serves one (read-only here). */
			function cmForm() {
				try {
					var forms = typeof ctx.get === "function" ? ctx.get("configForms") : null;
					if (!forms || typeof forms.get !== "function") return null;
					return forms.get(PLUGIN_ID) || null;
				} catch (e) { return null; }
			}
			function cmSnapshot() {
				var form = cmForm();
				if (form === null || typeof form.getSnapshot !== "function") return null;
				try { return form.getSnapshot() || null; } catch (e) { return null; }
			}
			/** One field's value: the form snapshot, then the namespace mirror. */
			function cmField(key, fallback) {
				var snap = cmSnapshot();
				var value = snap && snap.value ? snap.value[key] : undefined;
				if (value === undefined && namespaceFlags) value = namespaceFlags[key];
				return value === undefined ? fallback : value;
			}
			/**
			 * The extra schedules as the page edits them.
			 *
			 * One JSON setting (`conversationModeProfiles`) rather than a schema field
			 * per profile: the list is user-owned data whose length changes, and a
			 * fixed set of fields could not grow. A malformed value reads as "no
			 * extra profiles" instead of blanking the page.
			 */
			/** Parse one JSON schedule list (Host value or device mirror). */
			function cmParseProfilesRaw(raw) {
				if (typeof raw !== "string" || raw.trim().length === 0) return [];
				try {
					var list = JSON.parse(raw);
					if (!Array.isArray(list)) return [];
					return list.filter(function (item) { return item !== null && typeof item === "object"; }).map(function (item) {
						return {
							name: typeof item.name === "string" ? item.name : "",
							windows: Array.isArray(item.windows) ? item.windows.filter(function (w) { return typeof w === "string"; }) : [],
							lane: cmParseLane(typeof item.lane === "string" ? item.lane : ""),
						};
					});
				} catch (e) { return []; }
			}

			/**
			 * Put one schedule into the list: a NEW one goes LAST because the engine
			 * resolves matches from the back (later wins); an edit keeps its place.
			 * Pure, so the smoke can prove the ordering without a DOM.
			 */
			function cmAppendSchedule(list, entry, index) {
				var next = list.slice();
				if (index < 0) next.push(entry);
				else next[index] = entry;
				return next;
			}
			(globalThis.__mfxCmAppendSchedule = cmAppendSchedule);

			/** The schedules the page edits: an in-flight write wins, then a refused
			 *  one on this device, then the Host value. */
			function cmReadProfiles() {
				if (cmProfilesPending !== null && Date.now() - cmProfilesPending.at < 15000) {
					return cmProfilesPending.parsed;
				}
				if (cmProfilesPending !== null) cmProfilesPending = null;
				if (cmProfilesLocalOnly && Date.now() - cmProfilesLocalOnlyAt < CM_MIRROR_TTL_MS) {
					var mirrored = null;
					try { mirrored = window.localStorage.getItem(CM_PROFILES_KEY); } catch (e) { mirrored = null; }
					if (typeof mirrored === "string" && mirrored.length > 0) return cmParseProfilesRaw(mirrored);
				}
				return cmParseProfilesRaw(cmField("conversationModeProfiles", ""));
			}

			/** The lane list the editor is currently pointed at. */
			function cmActiveLane(form) {
				if (form.active < 0) return form.lane;
				var profile = form.profiles[form.active];
				return profile === undefined ? [] : profile.lane;
			}

			/** The lane the host half should be using right now. */
			function cmReadLane() {
				var raw = null;
				try {
					if (namespaceFlags && typeof namespaceFlags.conversationModeLane === "string") {
						raw = namespaceFlags.conversationModeLane;
					}
				} catch (e) { raw = null; }
				// Prefer the mirror while a refused write is outstanding: the
				// namespace value is the OLD lane, and reading it would drop the
				// entries the user just added — silently, every 4 s poll.
				if (cmLocalOnly || raw === null) {
					try {
						var local = window.localStorage.getItem(CM_LOCAL_KEY);
						if (local !== null && local !== undefined) raw = local;
					} catch (e) {}
				}
				return cmParseLane(raw);
			}
			/**
			 * Write one settings field through the Host.
			 *
			 * `remote.settings.update` is the path this plugin already ships and
			 * the running Host accepts; `configForms` stays a READ source (its
			 * `set()` resolves without persisting on this deployment, which made
			 * the switch snap back).
			 * @returns a promise settling to whether the Host accepted it.
			 */
			function cmWrite(key, value) {
				var pending = null;
				try {
					if (ctx.remote && ctx.remote.settings
						&& typeof ctx.remote.settings.update === "function") {
						var patch = {};
						patch[key] = value;
						pending = ctx.remote.settings.update(PLUGIN_ID, patch, namespaceRevision);
					}
				} catch (e) { pending = null; }
				if (!pending || typeof pending.then !== "function") {
					return Promise.resolve({ ok: false, offline: true, value: value });
				}
				return Promise.resolve(pending).then(function (res) {
					if (res && res.ok) {
						// Accepted: the namespace is the truth again.
						cmLocalOnly = false;
						try { window.localStorage.removeItem(CM_LOCAL_KEY); } catch (e) {}
						try { loadNamespaceFlags(); } catch (e) {}
						return { ok: true, offline: false };
					}
					return { ok: false, offline: false, value: value };
				}, function () {
					return { ok: false, offline: false, value: value };
				});
			}

			// ---- the page ---------------------------------------------------
			function FallbackLanePage() {
				var h = React.createElement;
				var kit = cmKit;

				var statePair = React.useState(function () {
					return {
						lane: cmReadLane(),
						enabled: cmField("conversationModeEnabled", true) !== false,
						mode: cmField("conversationModeStrategy", "fallback") === "pause" ? "pause" : "fallback",
						// Extra schedules layered over the all-day lane, plus which one
						// the editor is currently pointed at (-1 = the default lane).
						profiles: cmReadProfiles(),
						active: -1,
					};
				});
				var form = statePair[0];
				var setForm = statePair[1];
				// How many conversations THIS click may move. Kept separate from the
				// policy's wakeBatch on purpose: the batch size is the engine's
				// automatic cadence, while this is a one-off the user is asking for
				// right now ("switch back 5 of them"), and conflating the two would
				// silently change the automatic cadence as a side effect.
				var runCountPair = React.useState(function () { return 1; });
				var runCount = runCountPair[0];
				var setRunCount = runCountPair[1];
				// The schedule editor draft: null while the second-level window is
				// closed. Kept outside the form so an abandoned edit cannot touch what
				// the page (or the engine) currently sees.
				var draftPair = React.useState(function () { return null; });
				var draft = draftPair[0];
				var setDraft = draftPair[1];
				var noticePair = React.useState(function () { return { text: "", warn: false }; });
				var notice = noticePair[0];
				var setNotice = noticePair[1];

				// The namespace mirror lands a few seconds after mount (the first
				// describe() is async). Re-read on every arrival so a page opened
				// before the data cannot stay stuck on the empty lane — the field
				// report this page exists to fix.
				React.useEffect(function () {
					var sync = function () {
						var lane = cmReadLane();
						var enabled = cmField("conversationModeEnabled", true) !== false;
						var mode = cmField("conversationModeStrategy", "fallback") === "pause" ? "pause" : "fallback";
						var hostProfiles = cmField("conversationModeProfiles", "");
						if (cmProfilesPending !== null && typeof hostProfiles === "string"
							&& hostProfiles === cmProfilesPending.value) {
							cmProfilesPending = null;
						}
						var profiles = cmReadProfiles();
						setForm(function (prev) {
							// The peak fields ride along in the same comparison: a page
							// that repainted only on lane/enabled/mode would sit on a stale
							// schedule after another tab edited it.
							// The peak fields ride along: a page that repainted only on
							// lane/enabled/mode would sit on a stale schedule after
							// another tab edited it.
							var sameLane = lane.length === prev.lane.length
								&& lane.every(function (entry, i) { return entry === prev.lane[i]; })
								&& JSON.stringify(profiles) === JSON.stringify(prev.profiles);
							if (sameLane && enabled === prev.enabled && mode === prev.mode) return prev;
							return { lane: lane, enabled: enabled, mode: mode, profiles: profiles,
							active: Math.min(prev.active, profiles.length - 1) };
						});
					};
					sectionListeners.push(sync);
					sync();
					return function () {
						var at = sectionListeners.indexOf(sync);
						if (at >= 0) sectionListeners.splice(at, 1);
					};
				}, []);

				// ---- engine state (the restore half) -----------------------
				var enginePair = React.useState(function () { return null; });
				var engine = enginePair[0];
				var setEngine = enginePair[1];
				var busyPair = React.useState(function () { return false; });
				var busy = busyPair[0];
				var setBusy = busyPair[1];
				React.useEffect(function () {
					var live = true;
					var read = function () {
						if (!live) return;
						var request;
						try {
							request = fetch(ROUTE_PREFIX + "/conversation-mode/state", {
								cache: "no-store", credentials: "same-origin",
							});
						} catch (e) { return; }
						if (!request || typeof request.then !== "function") return;
						void request.then(function (res) {
							return res && res.ok ? res.json() : null;
						}).then(function (body) {
							if (live && body) setEngine(body);
						}, function () { /* a 5 s tick must not surface rejections */ });
					};
					read();
					var timer = null;
					var schedule = function () {
						var delay = document.hidden ? CM_STATE_HIDDEN_MS : CM_STATE_MS;
						timer = setTimeout(function () {
							// A hidden tab does not talk to the Host at all; it resumes the
							// moment the page is visible again (see the listener below).
							if (!document.hidden) read();
							schedule();
						}, delay);
						timer.unref?.();
					};
					schedule();
					var onVisible = function () {
						if (document.hidden) return;
						if (timer !== null) clearTimeout(timer);
						read();
						schedule();
					};
					document.addEventListener("visibilitychange", onVisible);
					return function () {
						live = false;
						document.removeEventListener("visibilitychange", onVisible);
						if (timer !== null) clearTimeout(timer);
					};
				}, []);

				// ---- the model catalog (for the picker) --------------------
				var catalogPair = React.useState(function () { return null; });
				var catalog = catalogPair[0];
				var setCatalog = catalogPair[1];
				React.useEffect(function () {
					var live = true;
					var request;
					try {
						request = fetch(ROUTE_PREFIX + "/conversation-mode/models", { credentials: "same-origin" });
					} catch (e) { return; }
					if (!request || typeof request.then !== "function") return;
					void request.then(function (res) {
						return res && res.ok ? res.json() : null;
					}).then(function (body) {
						if (!live || !body || body.ok !== true) return;
						var groups = [];
						var list = Array.isArray(body.groups) ? body.groups : [];
						for (var i = 0; i < list.length; i++) {
							var group = list[i];
							if (!group || typeof group.id !== "string") continue;
							var models = [];
							var entries = Array.isArray(group.models) ? group.models : [];
							for (var j = 0; j < entries.length; j++) {
								var model = entries[j];
								if (!model || typeof model.id !== "string") continue;
								models.push({
									id: model.id,
									name: typeof model.name === "string" ? model.name : model.id,
								});
							}
							if (models.length === 0) continue;
							groups.push({
								id: group.id,
								name: typeof group.name === "string" ? group.name : group.id,
								models: models,
							});
						}
						setCatalog(groups);
					}, function () {});
					return function () { live = false; };
				}, []);

				/** Persist the lane and reflect what the Host said. */
				/** Write the JSON schedule list, keeping the lane on screen when refused. */
				function commitProfiles(next) {
					// The ONE place schedules reach the Host, so the one place to refuse a
					// schedule with no route: the engine drops it silently and the chip would
					// stay on screen for a policy that never applies. The dialog checks this
					// too; the lane list's delete key reaches this without going through it.
					var hollow = next.filter(function (profile) { return profile.lane.length === 0; });
					if (hollow.length > 0) {
						setNotice({ text: cmT(
							"「" + hollow[0].name + "」还剩 0 条路线：至少留一条，或删掉这个方案。",
							"「" + hollow[0].name + "」還剩 0 條路線：至少留一條，或刪掉這個方案。",
							"" + hollow[0].name + " has no route left: keep one, or delete the schedule."), warn: true });
						return;
					}
					setForm(function (prev) {
						return { lane: prev.lane, enabled: prev.enabled, mode: prev.mode, profiles: next, active: prev.active };
					});
					setNotice({ text: "", warn: false });
					var encoded = JSON.stringify(next.map(function (profile) {
						return {
							name: profile.name,
							windows: profile.windows,
							lane: profile.lane.join("\n"),
						};
					}));
					cmProfilesPending = { value: encoded, parsed: next, at: Date.now() };
					try { window.localStorage.setItem(CM_PROFILES_KEY, encoded); } catch (e) {}
					void cmWrite("conversationModeProfiles", encoded).then(function (result) {
						if (result.ok) { cmProfilesLocalOnly = false; return; }
						cmProfilesLocalOnly = true;
						cmProfilesLocalOnlyAt = Date.now();
						setNotice({
							text: cmT("宿主拒绝写入分时方案，改动只保存在本设备。",
								"宿主拒絕寫入分時方案，改動只儲存在本裝置。",
								"The Host refused the schedule write, so it is saved on this device only."),
							warn: true,
						});
					});
				}
				function commitLane(next) {
					if (form.active >= 0) {
						// Editing an extra schedule: the lane lands in its own entry, and the
						// all-day lane is left alone.
						var profiles = form.profiles.map(function (profile, index) {
							return index === form.active
								? { name: profile.name, windows: profile.windows, lane: next }
								: profile;
						});
						commitProfiles(profiles);
						return;
					}
					setForm(function (prev) {
						return { lane: next, enabled: prev.enabled, mode: prev.mode, profiles: prev.profiles, active: prev.active };
					});
					setNotice({ text: "", warn: false });
					void cmWrite("conversationModeLane", next.join("\n")).then(function (result) {
						if (result.ok) return;
						if (result.offline) {
							// No settings face at all: keep the edit on this device
							// and say so, rather than pretending it reached the Host.
							cmLocalOnly = true;
							try { window.localStorage.setItem(CM_LOCAL_KEY, next.join("\n")); } catch (e) {}
							setNotice({
								text: cmT(
									"已保存在本设备：宿主设置写入不可用，服务端读不到这条降级路线。",
									"已儲存在本裝置：宿主設定寫入不可用，服務端讀不到這條降級路線。",
									"Saved on this device only — the Host settings write is unavailable, so the engine cannot see this lane."),
								warn: true,
							});
							return;
						}
						// Refused: the lane stays on screen (dropping it would undo
						// what the user just did) and the mirror keeps it here.
						cmLocalOnly = true;
						try { window.localStorage.setItem(CM_LOCAL_KEY, next.join("\n")); } catch (e) {}
						setNotice({
							text: cmT("宿主拒绝写入，改动只保存在本设备。", "宿主拒絕寫入，改動只儲存在本裝置。",
								"The Host refused the write, so this lane is saved on this device only."),
							warn: true,
						});
					});
				}
				/** Persist one policy field, reverting the control when refused. */
				function commitField(key, value) {
					setNotice({ text: "", warn: false });
					var previous = key === "conversationModeEnabled" ? form.enabled : form.mode;
					setForm(function (prev) {
						if (key === "conversationModeEnabled") {
							// Spread the whole form: it carries profiles/active too, and dropping
							// them here made the schedule chips crash on the very next render.
							return Object.assign({}, prev, { enabled: value });
						}
						return Object.assign({}, prev, { mode: value });
					});
					void cmWrite(key, value).then(function (result) {
						if (result.ok) return;
						// A switch the Host would not store must not LOOK accepted.
						setForm(function (prev) {
							if (key === "conversationModeEnabled") {
								return Object.assign({}, prev, { enabled: previous });
							}
							return Object.assign({}, prev, { mode: previous });
						});
						setNotice({
							text: cmT("宿主拒绝写入，改动未保存。", "宿主拒絕寫入，改動未儲存。",
								"The Host refused the write, so nothing was saved."),
							warn: true,
						});
					});
				}

				// The busy state renders on the NEXT React tick; two clicks inside
				// the same frame (double-tap, keyboard repeat) would both pass a
				// state-only guard, so the latch is synchronous and lives beside
				// the fetch it guards.
				var runLatch = false;
				/** Run one engine action and report what it actually did. */
				/**
				 * Payload for the NEXT runAction call. A module-scope carrier rather
				 * than a third argument so the restore button keeps the exact call
				 * shape the smoke pins (`runAction(path, describe)`); the value is
				 * consumed and cleared inside runAction, so a later call cannot
				 * inherit a stale count.
				 */
				var pendingRunPayload = null;
				function runAction(path, describe) {
					if (busy || runLatch) return;
					runLatch = true;
					setBusy(true);
					setNotice({ text: "", warn: false });
					var request;
					try {
						var init = { method: "POST", credentials: "same-origin", cache: "no-store" };
						var payload = pendingRunPayload;
						pendingRunPayload = null;
						if (payload !== null && payload !== undefined) {
							init.headers = { "content-type": "application/json" };
							init.body = JSON.stringify(payload);
						}
						request = fetch(ROUTE_PREFIX + path, init);
					} catch (e) { request = null; }
					if (!request || typeof request.then !== "function") {
						runLatch = false;
						setBusy(false);
						setNotice({ text: cmT("请求没能发出。", "請求沒能發出。", "The request could not be sent."), warn: true });
						return;
					}
					void request.then(function (res) {
						return res && res.ok ? res.json() : null;
					}).then(function (body) {
						runLatch = false;
						setBusy(false);
						if (!body) {
							setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
							return;
						}
						setNotice({ text: describe(body), warn: body.ok !== true });
						// Refresh the snapshot at once, so the table reflects the batch
						// without waiting for the 5 s tick.
						var refresh;
						try {
							refresh = fetch(ROUTE_PREFIX + "/conversation-mode/state", {
								cache: "no-store", credentials: "same-origin",
							});
						} catch (e) { refresh = null; }
						if (refresh && typeof refresh.then === "function") {
							void refresh.then(function (res) { return res && res.ok ? res.json() : null; })
								.then(function (next) { if (next) setEngine(next); }, function () {});
						}
					}, function () {
						runLatch = false;
						setBusy(false);
						setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
					});
				}

				// ---- batch revive (confirm + exclude) -----------------------
				//
				// State: the candidate list (fetched on demand), the confirmation
				// panel's selection set, and the batch result. The confirmation
				// LIST is the second step: the user reviews and UNCHECKS the
				// sessions to leave alone before anything is sent.
				var reviveListPair = React.useState(null);
				var reviveList = reviveListPair[0];
				var setReviveList = reviveListPair[1];
				var reviveSelPair = React.useState({});
				var reviveSel = reviveSelPair[0];
				var setReviveSel = reviveSelPair[1];
				var reviveResultPair = React.useState(null);
				var reviveResult = reviveResultPair[0];
				var setReviveResult = reviveResultPair[1];

				// Escape closes the revive dialog. A keydown handler on the overlay
				// div never fires (focus stays on the trigger button outside it),
				// so this follows the sibling sheet's document-level pattern.
				React.useEffect(function () {
					if (reviveList === null) return undefined;
					var onKey = function (e) {
						if (e.key !== "Escape") return
						setReviveList(null)
						setReviveSel({})
						setReviveResult(null)
					}
					document.addEventListener("keydown", onKey)
					return function () { document.removeEventListener("keydown", onKey) }
				}, [reviveList]);

				function fetchReviveList() {
					if (busy || runLatch) return;
					runLatch = true;
					setBusy(true);
					setNotice({ text: "", warn: false });
					var request;
					try {
						request = fetch(ROUTE_PREFIX + "/conversation-mode/sessions", {
							credentials: "same-origin", cache: "no-store",
						});
					} catch (e) { request = null; }
					if (!request || typeof request.then !== "function") {
						runLatch = false;
						setBusy(false);
						setNotice({ text: cmT("请求没能发出。", "請求沒能發出。", "The request could not be sent."), warn: true });
						return;
					}
					void request.then(function (res) { return res && res.ok ? res.json() : null; })
						.then(function (body) {
							runLatch = false;
							setBusy(false);
							setReviveResult(null);
							if (!body || body.ok !== true) {
								// A failed re-fetch closes the stale panel too: a
								// submit from a snapshot the UI just declared
								// unreadable would fire ids the operator cannot
								// verify.
								setReviveList(null);
								setReviveSel({});
								setNotice({ text: cmT("会话列表没能读取。", "會話列表沒能讀取。", "The session list could not be read."), warn: true });
								return;
							}
							// Preselect EVERY conversation: this button means
							// "wake them all", and the list exists to UNCHECK
							// the ones to leave alone. Archived rows are
							// preselected too — reviving one is what lifts
							// the Host's archive gate, and a conversation
							// that stays archived can never run again.
							var pre = {};
							for (var i = 0; i < body.sessions.length; i += 1) {
								if (body.sessions[i].state === "running") continue;
								pre[body.sessions[i].id] = true;
							}
							setReviveSel(pre);
							setReviveList(body.sessions);
						}, function () {
							runLatch = false;
							setBusy(false);
							setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
						});
				}

				function sendReviveBatch() {
					if (busy || runLatch) return;
					runLatch = true;
					setBusy(true);
					var ids = [];
					for (var i = 0; i < (reviveList || []).length; i += 1) {
						if (reviveSel[reviveList[i].id] === true) ids.push(reviveList[i].id);
					}
					if (ids.length === 0) {
						runLatch = false;
						setBusy(false);
						setNotice({ text: cmT("没有勾选任何会话。", "沒有勾選任何會話。", "Nothing is selected."), warn: true });
						return;
					}
					setBusy(true);
					setNotice({ text: "", warn: false });
					var request;
					try {
						request = fetch(ROUTE_PREFIX + "/conversation-mode/revive", {
							method: "POST", credentials: "same-origin", cache: "no-store",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ ids: ids, unarchive: true }),
						});
					} catch (e) { request = null; }
					if (!request || typeof request.then !== "function") {
						setBusy(false);
						setNotice({ text: cmT("请求没能发出。", "請求沒能發出。", "The request could not be sent."), warn: true });
						return;
					}
					void request.then(function (res) { return res && res.ok ? res.json() : null; })
						.then(function (body) {
							runLatch = false;
							setBusy(false);
							setReviveList(null);
							setReviveSel({});
							if (!body || body.ok !== true) {
								setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
								return;
							}
							// "accepted" is not "working": a turn the Host
							// refuses (archived, no route, plan drained) is
							// consumed in the same millisecond, so only
							// `started` counts as revived.
							var done = 0, failed = 0, lifted = 0;
							for (var i = 0; i < body.results.length; i += 1) {
								var row = body.results[i] || {};
								if (row.started === true) done += 1; else failed += 1;
								// "取消归档 N 个" counts unarchives the wake
								// ACCEPTED — a refused one lands in 未生效.
								if (row.archived === true && row.ok === true) lifted += 1;
							}
							setReviveResult({ done: done, failed: failed, lifted: lifted });
							setNotice({ text: "", warn: false });
						}, function () {
							runLatch = false;
							setBusy(false);
							setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
						});
				}

				// ---- row scaffolding ---------------------------------------
				//
				// The Host's own settings row: title + description left, control
				// hard right, 16px above and below, closed by a hairline. Copied as
				// MEASUREMENTS, not as a component — the Host keeps this shape in
				// each feature package's own module.css, so there is no shared
				// component to import.
				var rowStyle = {
					display: "flex", alignItems: "center", justifyContent: "space-between",
					gap: "24px", padding: "16px 0",
					borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
				};
				var titleStyle = { fontSize: "14px", lineHeight: "20px", color: "var(--dsw-alias-label-primary)" };
				var descStyle = {
					marginTop: "4px", fontSize: "12px", lineHeight: "18px",
					color: "var(--dsw-alias-label-secondary)",
				};
				function row(name, title, description, control) {
					return h("div", { style: rowStyle, "data-mfx-cm-row": name },
						h("div", { style: { flex: "1 1 auto", minWidth: "0" } },
							h("div", { style: titleStyle }, title),
							description === null ? null : h("div", { style: descStyle }, description)),
						h("div", { style: { flex: "none", display: "flex", alignItems: "center", gap: "8px" } }, control));
				}
				function text(style, value) {
					return h("div", { style: Object.assign({}, descStyle, style || {}) }, value);
				}

				// ---- lane rows ---------------------------------------------
				var dragPair = React.useState(function () { return null; });
				var drag = dragPair[0];
				var setDrag = dragPair[1];
				function move(from, to) {
					if (from === to || from < 0 || to < 0) return;
					if (from >= cmActiveLane(form).length || to >= cmActiveLane(form).length) return;
					var next = cmActiveLane(form).slice();
					var moved = next.splice(from, 1)[0];
					next.splice(to, 0, moved);
					commitLane(next);
				}
				function removeAt(at) {
					var next = cmActiveLane(form).slice();
					next.splice(at, 1);
					commitLane(next);
				}
				/**
				 * The lane's drag handle: a 2x3 dot matrix, drawn rather than typed.
				 *
				 * The lane list is plugin-owned UI, so there is no Host icon for it, and a
				 * braille character (⠿) — the shape the old hint text still names —
				 * renders differently across font stacks (one block on some, six dots on
				 * others). Twelve pixels of CSS grid keeps the glyph identical everywhere.
				 */
				function MfxDotHandle(props) {
					var size = props !== null && typeof props === 'object' && typeof props.size === 'number' ? props.size : 12;
					// 2 columns x 3 rows of round dots: the grid is sized from `size` so the
					// handle keeps its weight next to 14px row text.
					var dot = Math.max(1, Math.round(size / 6));
					var gap = Math.max(1, Math.round(size / 6));
					var dots = [];
					for (var i = 0; i < 6; i += 1) {
						dots.push(h("span", {
							key: i,
							style: {
								width: dot + "px", height: dot + "px",
								borderRadius: "50%", background: "currentColor",
							},
						}));
					}
					return h("span", {
						"aria-hidden": "true",
						style: {
							display: "grid",
							gridTemplateColumns: "repeat(2, " + dot + "px)",
							gridTemplateRows: "repeat(3, " + dot + "px)",
							gap: gap + "px",
							alignItems: "center", justifyItems: "center",
						},
					}, dots);
				}

				function LaneRow(props) {
					var index = props.index;
					var entry = props.entry;
					var canUp = index > 0;
					var canDown = index < props.laneLength - 1;
					var UpIcon = kit.icons.IconChevronUpOutlineRegular;
					var DownIcon = kit.icons.IconChevronDownOutlineRegular;
					var CloseIcon = kit.icons.IconCloseOutlineRegular;
					var isDragging = drag !== null && drag.index === index;
					var isTarget = drag !== null && drag.over === index && drag.index !== index;
					return h("div", {
						"data-mfx-cm-index": String(index),
						draggable: true,
						onDragStart: function (e) {
							try {
								if (e.dataTransfer) {
									e.dataTransfer.effectAllowed = "move";
									e.dataTransfer.setData("text/plain", String(index));
								}
							} catch (err) {}
							setDrag({ index: index, over: index });
						},
						onDragOver: function (e) {
							if (drag === null) return;
							e.preventDefault();
							try { if (e.dataTransfer) e.dataTransfer.dropEffect = "move"; } catch (err) {}
							if (drag.over !== index) setDrag({ index: drag.index, over: index });
						},
						onDrop: function (e) {
							e.preventDefault();
							if (drag === null) return;
							var from = drag.index;
							setDrag(null);
							move(from, index);
						},
						onDragEnd: function () { setDrag(null); },
						style: {
							display: "flex", alignItems: "center", gap: "12px",
							padding: "14px 0",
							borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
							opacity: isDragging ? "0.45" : "1",
							boxShadow: isTarget ? "inset 0 2px 0 0 var(--dsw-alias-state-business-primary)" : "none",
						},
					},
						h("span", {
							"aria-hidden": "true",
							title: cmT("拖动调整顺序", "拖動調整順序", "Drag to reorder"),
							style: {
								flex: "none", width: "12px", textAlign: "center",
								color: "var(--dsw-alias-label-tertiary)", cursor: "grab",
								userSelect: "none", touchAction: "none",
								display: "inline-flex", alignItems: "center", justifyContent: "center",
							},
						}, h(MfxDotHandle, { size: 12 })),
						h("span", {
							title: entry,
							style: {
								flex: "1 1 auto", minWidth: "0", fontSize: "14px", lineHeight: "20px",
								whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
							},
						}, entry),
						h("span", { style: { flex: "none", display: "inline-flex", gap: "4px" } },
							h(kit.Button, {
								variant: "ghost", size: "sm", disabled: !canUp,
								"aria-label": cmT("上移 ", "上移 ", "Move up ") + entry,
								onClick: function () { move(index, index - 1); },
							}, UpIcon === null ? "\u2191" : h(UpIcon)),
							h(kit.Button, {
								variant: "ghost", size: "sm", disabled: !canDown,
								"aria-label": cmT("下移 ", "下移 ", "Move down ") + entry,
								onClick: function () { move(index, index + 1); },
							}, DownIcon === null ? "\u2193" : h(DownIcon)),
							h(kit.Button, {
								variant: "ghost", size: "sm",
								"aria-label": cmT("删除 ", "刪除 ", "Remove ") + entry,
								onClick: function () { removeAt(index); },
							}, CloseIcon === null ? "\u2715" : h(CloseIcon))));
				}

				// ---- add a route -------------------------------------------
				// Routes come from the Host's own model catalog: a hand-typed
				// `provider/model` is unverifiable, and one typo becomes a lane
				// entry that can never be selected. Free text stays for a provider
				// the catalog does not advertise right now.
				var textPair = React.useState("");
				var input = textPair[0];
				var setInput = textPair[1];
				var pickPair = React.useState(false);
				var pickOpen = pickPair[0];
				var setPickOpen = pickPair[1];
				var localPair = React.useState("");
				var localNote = localPair[0];
				var setLocalNote = localPair[1];

				function add(entry) {
					var value = String(entry === undefined ? "" : entry).trim();
					if (value.length === 0) return;
					if (!CM_ENTRY_RE.test(value)) {
						setLocalNote(cmT("格式应为 provider/model 或 provider/model/effort",
							"格式應為 provider/model 或 provider/model/effort",
							"Use provider/model or provider/model/effort"));
						return;
					}
					var key = cmEntryKey(value);
					for (var i = 0; i < cmActiveLane(form).length; i++) {
						if (cmEntryKey(cmActiveLane(form)[i]) === key) {
							setLocalNote(cmT("这条路线已经在列表里了", "這條路線已經在清單裡了", "That route is already in the list"));
							return;
						}
					}
					setLocalNote("");
					setInput("");
					commitLane(cmActiveLane(form).concat([value]));
				}

				// The Host's Menu takes data rows; headings are MenuLabel entries.
				var pickItems = React.useMemo(function () {
					var items = [];
					if (!catalog) return items;
					for (var i = 0; i < catalog.length; i++) {
						var group = catalog[i];
						items.push({ type: "label", id: "g:" + group.id, text: group.name });
						for (var j = 0; j < group.models.length; j++) {
							items.push({
								id: group.id + "/" + group.models[j].id,
								label: group.models[j].name + "  " + group.id + "/" + group.models[j].id,
							});
						}
					}
					return items;
				}, [catalog]);

				// ---- the restore state -------------------------------------
				var restore = engine && engine.restore ? engine.restore : null;
				var rows = restore && Array.isArray(restore.rows) ? restore.rows : [];
				var pending = restore && typeof restore.pending === "number" ? restore.pending : 0;
				var parked = restore && typeof restore.parked === "number" ? restore.parked : 0;
				var waiting = engine && Array.isArray(engine.waiting) ? engine.waiting : [];
				// Restart-recovery progress: the walk reads the persisted corpus a
				// batch at a tick, so a sweep in flight is a state worth showing
				// rather than a silent gap between restart and revival.
				var recovery = engine && engine.recovery ? engine.recovery : null;

				function routeLabel(route) {
					if (!route || typeof route.provider !== "string" || typeof route.model !== "string") return "?";
					return route.provider + "/" + route.model;
				}
				function shortId(id) {
					var value = String(id || "");
					return value.length > 22 ? value.slice(0, 22) + "\u2026" : value;
				}
				function sinceLabel(at) {
					if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
					var minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
					if (minutes < 1) return cmT("刚刚", "剛剛", "just now");
					if (minutes < 60) return minutes + cmT(" 分钟前", " 分鐘前", " min ago");
					var hours = Math.round(minutes / 60);
					if (hours < 24) return hours + cmT(" 小时前", " 小時前", " h ago");
					return Math.round(hours / 24) + cmT(" 天前", " 天前", " d ago");
				}
				function describeRestore(body) {
					if (body.ok !== true) {
						return cmT("策略已关闭，没有切换。", "策略已關閉，沒有切換。", "The policy is off; nothing was switched.");
					}
					var moved = typeof body.restored === "number" ? body.restored : 0;
					var left = typeof body.pending === "number" ? body.pending : 0;
					var extra = "";
					if (typeof body.movedByUser === "number" && body.movedByUser > 0) {
						extra = cmT("（另有 " + body.movedByUser + " 个已被你手动改过，未动）",
							"（另有 " + body.movedByUser + " 個已被你手動改過，未動）",
							" (" + body.movedByUser + " left alone — you had moved them)");
					}
					var failedCount = typeof body.failed === "number" ? body.failed : 0;
					var failedNote = failedCount > 0
						? cmT("（另有 " + failedCount + " 个切换失败，保持原状等待下批）",
							"（另有 " + failedCount + " 個切換失敗，保持原狀等待下批）",
							" (" + failedCount + " failed to switch and stay as they are for the next batch)")
						: "";
					return moved + cmT(" 个已切回原模型，还有 ", " 個已切回原模型，還有 ", " switched back; ")
						+ left + cmT(" 个待切回。", " 個待切回。", " still pending.") + failedNote + extra;
				}
				function describeWake(body) {
					var s = body && body.summary ? body.summary : null;
					if (!s) return cmT("引擎没有给出结果。", "引擎沒有給出結果。", "The engine returned no summary.");
					// `submitted` means the nudge was ACCEPTED — the archived
					// holdback is named separately so "submitted" cannot quietly
					// include turns the Host was about to refuse.
					return cmT("检查 ", "檢查 ", "checked ") + (s.considered || 0)
						+ cmT(" 个异常对话：续跑 ", " 個異常對話：續跑 ", " stuck: resumed ")
						+ (s.submitted || 0)
						+ cmT("，降级 ", "，降級 ", ", demoted ") + (s.demoted || 0)
						+ cmT("，挂起 ", "，掛起 ", ", parked ") + (s.parked || 0)
						+ (s.archivedHold ? cmT("，已归档跳过 " + s.archivedHold + " 个", "，已歸檔跳過 " + s.archivedHold + " 個", ", archived skip " + s.archivedHold) : "")
						+ "。";
				}

				var activeLane = cmActiveLane(form);
				var laneRows = activeLane.map(function (entry, index) {
					return h(LaneRow, { key: cmEntryKey(entry) + "@" + index, entry: entry, index: index, laneLength: activeLane.length });
				});

				var policyBlock = h("div", null,
					row("enabled",
						cmT("套餐耗尽时接管对话", "方案耗盡時接管對話", "Take over when a plan runs out"),
						cmT("关闭后此页的所有规则都不生效。", "關閉後此頁的所有規則都不生效。",
							"Turned off, nothing on this page applies."),
						h(kit.Switch, {
							checked: form.enabled,
							label: cmT("套餐耗尽时接管对话", "方案耗盡時接管對話", "Take over when a plan runs out"),
							onChange: function (next) { commitField("conversationModeEnabled", next); },
						})),
					row("mode",
						cmT("处理方式", "處理方式", "What happens"),
						cmT("降级沿下面路线下滑；暂停则等待套餐恢复。", "降級沿下面路線下滑；暫停則等待方案恢復。",
							"Fall back down the lane, or wait for the plan."),
						h(kit.SegmentedControl, {
							id: "mfx-cm-mode",
							value: form.mode,
							label: cmT("处理方式", "處理方式", "What happens"),
							disabled: !form.enabled,
							onChange: function (next) { commitField("conversationModeStrategy", next); },
							options: [
								{ value: "fallback", label: cmT("降级到备份模型", "降級到備份模型", "Fall back") },
								{ value: "pause", label: cmT("暂停等待", "暫停等待", "Pause") },
							],
						})));

				// Peak hours: while the clock is inside one of these windows the
				// engine steps down the PEAK lane instead of the ordinary one. The
				// field is a plain textarea on purpose — a list of windows is data
				// the user owns, and a date-picker widget would hide the format.
				// ---- schedules: the all-day lane plus named profiles over it ----
				//
				// A schedule is a name + time windows + the lane to use inside them.
				// ORDER IS PRIORITY, last wins: adding one profile is enough to carve
				// peak hours out of the default lane, which is why there is no
				// drag-to-rank table here.
				var headingStyle = {
					fontSize: "15px", fontWeight: "600",
					color: "var(--dsw-alias-text-l1, #1f2329)", paddingBottom: "4px",
				};
				var fieldStyle = {
					width: "100%", boxSizing: "border-box", font: "inherit", padding: "8px 10px",
					border: "1px solid var(--dsw-alias-border-l2, #d0d3d9)", borderRadius: "8px",
					background: "transparent", color: "var(--dsw-alias-text-l1, #1f2329)",
				};
				/** 'HH:MM-HH:MM' -> two clock values the native time inputs accept. */
				function splitWindow(text) {
					var parts = String(text).split("-");
					var clock = function (value) {
						var trimmed = String(value === undefined ? "" : value).trim();
						return /^[0-9]{1,2}:[0-9]{2}$/.test(trimmed) ? (trimmed.length === 4 ? "0" + trimmed : trimmed) : "00:00";
					};
					return { from: clock(parts[0]), to: clock(parts[1]) };
				}
				/** Switch the editor to a schedule WITHOUT opening its form. */
				function selectProfile(index) {
					setForm(function (prev) { return Object.assign({}, prev, { active: index }); });
				}
				/** Open the schedule's own form (name, windows); `index < 0` = new. */
				function openDraft(index) {
					var source = index < 0 ? null : form.profiles[index];
					setDraft({
						index: index,
						name: source === null ? "" : source.name,
						windows: source !== null && source.windows.length > 0
							? source.windows.map(splitWindow)
							: [{ from: "09:00", to: "18:00" }],
					});
				}
				function saveDraft() {
					var windows = draft.windows
						.filter(function (window) { return window.from !== window.to; })
						.map(function (window) { return window.from + "-" + window.to; });
					// A schedule with no usable window would be saved and then silently
					// dropped by the engine (it can never match), which reads as "I added it
					// and it vanished". Refuse instead, with the reason.
					if (windows.length === 0) {
						setNotice({ text: cmT(
							"至少需要一个有效时段：开始和结束不能相同。",
							"至少需要一個有效時段：開始和結束不能相同。",
							"A schedule needs at least one usable window — start and end must differ."), warn: true });
						return;
					}
					var name = draft.name.trim().length > 0
						? draft.name.trim()
						: cmT("分时方案", "分時方案", "Schedule");
					// A new schedule starts on the all-day lane: the common edit is then
					// "remove one route from it", not "retype the whole list".
					var lane = draft.index < 0
						? form.lane
						: (form.profiles[draft.index] === undefined ? form.lane : form.profiles[draft.index].lane);
					// A schedule with no route can never be used: the engine drops it, so
					// the chip would stay on screen while the policy silently ignored it.
					if (lane.length === 0) {
						setNotice({ text: cmT(
							"这个方案还需要至少一条路线，否则它永远不会生效。",
							"這個方案還需要至少一條路線，否則它永遠不會生效。",
							"This schedule needs at least one route, or it can never apply."), warn: true });
						return;
					}
					var next = cmAppendSchedule(form.profiles, { name: name, windows: windows, lane: lane }, draft.index);
					commitProfiles(next);
					setForm(function (prev) {
						return Object.assign({}, prev, { active: draft.index < 0 ? next.length - 1 : draft.index });
					});
					setDraft(null);
				}
				function deleteDraft() {
					var next = form.profiles.filter(function (_, index) { return index !== draft.index; });
					commitProfiles(next);
					setForm(function (prev) { return Object.assign({}, prev, { active: -1 }); });
					setDraft(null);
				}
				var scheduleChips = [h(kit.Button, {
					key: "all-day",
					variant: form.active < 0 ? "primary" : "outline",
					size: "sm",
					onClick: function () { setForm(function (prev) { return Object.assign({}, prev, { active: -1 }); }); },
				}, cmT("全时段兜底", "全時段兜底", "All-day"))];
				form.profiles.forEach(function (profile, index) {
					scheduleChips.push(h(kit.Button, {
						key: "profile-" + index,
						variant: form.active === index ? "primary" : "outline",
						size: "sm",
						onClick: function () { selectProfile(index); },
					}, profile.name + (profile.windows.length > 0 ? "  " + profile.windows.join(" ") : "")));
				});
				scheduleChips.push(h(kit.Button, {
					key: "add",
					variant: "outline",
					size: "sm",
					onClick: function () { openDraft(-1); },
				}, cmT("＋ 新建方案", "＋ 新建方案", "+ New schedule")));
				var scheduleBlock = h("div", { id: "mfx-cm-schedules", style: { marginTop: "22px" } },
					h("div", { style: headingStyle }, cmT("分时方案", "分時方案", "Schedules")),
					descStyle && h("div", { style: descStyle },
						cmT("越靠后优先级越高：后添加的方案会盖住前面方案的时段。默认的「全时段兜底」始终在最后接住，不用额外配置。",
							"越靠後優先級越高：後添加的方案會蓋住前面方案的時段。預設的「全時段兜底」始終在最後接住，不用額外設定。",
							"Later entries win: a newly added schedule overrides the windows above it. The all-day schedule is always the final fallback.")),
					h("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "10px", alignItems: "center" } },
						scheduleChips,
						form.active < 0 || form.profiles[form.active] === undefined
							? null
							: h(kit.Button, {
								id: "mfx-cm-profile-edit",
								variant: "outline", size: "sm",
								onClick: function () { openDraft(form.active); },
							}, cmT("编辑这个方案", "編輯這個方案", "Edit this schedule"))),
					form.active < 0 || form.profiles[form.active] === undefined
						? null
						: descStyle && h("div", { style: Object.assign({}, descStyle, { marginTop: "10px" }) },
							cmT("下面的路线列表只改「" + form.profiles[form.active].name + "」这个方案；点上面的「全时段兜底」切回去。",
								"下面的路線清單只改「" + form.profiles[form.active].name + "」這個方案；點上面的「全時段兜底」切回去。",
								"The route list below edits only \"" + form.profiles[form.active].name + "\"; pick All-day to go back.")));

				/**
				 * The schedule editor, mounted as a second-level window.
				 *
				 * A schedule is a small form of its own; inlining it would push the route
				 * list off-screen. Written as its own function so the element tree stays
				 * readable: an earlier inline version ended up with the panel closing
				 * early and its buttons painting outside the dialog.
				 */
				function renderDraft() {
					if (draft === null || createPortalFn === null) return null;
					var windowRows = draft.windows.map(function (window, index) {
						var setSide = function (side, value) {
							setDraft(function (prev) {
								var windows = prev.windows.map(function (item, at) {
									return at === index ? Object.assign({}, item, { [side]: value }) : item;
								});
								return Object.assign({}, prev, { windows: windows });
							});
						};
						return h("div", {
							key: "window-" + index,
							style: { display: "flex", alignItems: "center", gap: "8px", paddingTop: "6px", flexWrap: "wrap" },
						},
							h("input", {
								type: "time",
								value: window.from,
								"aria-label": cmT("开始", "開始", "From"),
								style: Object.assign({}, fieldStyle, { width: "128px" }),
								onChange: function (event) { setSide("from", event.target.value); },
							}),
							h("span", { style: { opacity: "0.6" } }, "\u2013"),
							h("input", {
								type: "time",
								value: window.to,
								"aria-label": cmT("结束", "結束", "To"),
								style: Object.assign({}, fieldStyle, { width: "128px" }),
								onChange: function (event) { setSide("to", event.target.value); },
							}),
							draft.windows.length > 1
								? h(kit.Button, {
									variant: "ghost", size: "sm",
									onClick: function () {
										setDraft(function (prev) {
											return Object.assign({}, prev, {
												windows: prev.windows.filter(function (_, at) { return at !== index; }),
											});
										});
									},
								}, cmT("删除", "刪除", "Remove"))
								: null);
					});
					var panel = h("div", {
						style: {
							width: "min(520px, 100%)", maxHeight: "82vh", overflow: "auto",
							background: "var(--dsw-alias-bg-l1, #fff)", borderRadius: "12px",
							padding: "18px", boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
						},
					},
						h("div", { style: headingStyle },
							draft.index < 0
								? cmT("新建分时方案", "新建分時方案", "New schedule")
								: cmT("编辑分时方案", "編輯分時方案", "Edit schedule")),
						descStyle && h("div", { style: descStyle },
							cmT("时段用时钟选择；同一方案内可以有多段，跨午夜直接写 22:00 - 06:00。",
								"時段用時鐘選擇；同一方案內可以有多段，跨午夜直接寫 22:00 - 06:00。",
								"Pick the windows with the clock fields; a schedule may hold several, and a window may wrap past midnight.")),
						h("div", { style: { paddingTop: "14px" } },
							h("div", { style: Object.assign({}, descStyle, { paddingBottom: "4px" }) },
								cmT("名称", "名稱", "Name")),
							h("input", {
								id: "mfx-cm-profile-name",
								type: "text",
								value: draft.name,
								placeholder: cmT("峰时", "峰時", "Peak"),
								style: fieldStyle,
								onChange: function (event) {
									var value = event.target.value;
									setDraft(function (prev) { return Object.assign({}, prev, { name: value }); });
								},
							})),
						h("div", { style: { paddingTop: "14px" } },
							h("div", { style: Object.assign({}, descStyle, { paddingBottom: "4px" }) },
								cmT("生效时段", "生效時段", "Windows")),
							windowRows,
							h("div", { style: { paddingTop: "10px" } },
								h(kit.Button, {
									variant: "outline", size: "sm",
									onClick: function () {
										setDraft(function (prev) {
											return Object.assign({}, prev, {
												windows: prev.windows.concat([{ from: "09:00", to: "18:00" }]),
											});
										});
									},
								}, cmT("＋ 添加时段", "＋ 新增時段", "+ Add window")))),
						h("div", {
							style: {
								display: "flex", justifyContent: "flex-end", gap: "8px",
								paddingTop: "18px", flexWrap: "wrap",
							},
						},
							draft.index < 0
								? null
								: h(kit.Button, {
									id: "mfx-cm-profile-delete",
									variant: "ghost", size: "md",
									onClick: deleteDraft,
								}, cmT("删除这个方案", "刪除這個方案", "Delete this schedule")),
							h(kit.Button, {
								id: "mfx-cm-profile-cancel",
								variant: "outline", size: "md",
								onClick: function () { setDraft(null); },
							}, cmT("取消", "取消", "Cancel")),
							h(kit.Button, {
								id: "mfx-cm-profile-save",
								variant: "primary", size: "md",
								onClick: saveDraft,
							}, cmT("保存", "儲存", "Save"))));
					return createPortalFn(
						h("div", {
							role: "dialog",
							"aria-modal": "true",
							"aria-label": cmT("分时方案", "分時方案", "Schedule"),
							style: {
								position: "fixed", inset: "0", zIndex: 2147483000,
								background: "rgba(15, 18, 24, 0.42)",
								display: "flex", alignItems: "center", justifyContent: "center",
								padding: "16px",
							},
						}, panel),
						document.body);
				}
				var draftBlock = renderDraft();
				
				var laneBlock = h("div", null,
					text({ marginTop: "16px" },
						cmT("自上而下即优先级：越靠上越先使用。拖动左侧点阵手柄，或使用 \u2191 \u2193 调整顺序。",
							"由上而下即優先級：越靠上越先使用。拖動左側點陣手柄，或使用 \u2191 \u2193 調整順序。",
							"Top to bottom is priority \u2014 the highest entry is used first. Drag the dot handle or use \u2191 \u2193 to reorder.")),
					h("div", {
						id: "mfx-cm-list",
						style: { opacity: form.enabled ? "1" : "0.45" },
					},
						activeLane.length === 0
							? h("div", {
								style: Object.assign({}, descStyle, {
									padding: "14px 0",
									borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
								}),
							}, cmT("还没有配置降级路线：计划用尽时不会有可切换的模型。",
								"還沒有配置降級路線：方案用盡時不會有可切換的模型。",
								"No lane configured yet \u2014 nothing to step down to when a plan runs out."))
							: laneRows),
					h("div", {
						id: "mfx-cm-addwrap",
						style: { paddingTop: "16px", opacity: form.enabled ? "1" : "0.45" },
					},
						text({ marginTop: "0", marginBottom: "6px" },
							cmT("添加降级路线", "新增降級路線", "Add a fallback route")),
						h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
							kit.Menu !== null && pickItems.length > 0
								? h(kit.Menu, {
									open: pickOpen,
									items: pickItems,
									portal: true,
									minWidthFromAnchor: true,
									onSelect: function (id) { setPickOpen(false); add(String(id)); },
									onClose: function () { setPickOpen(false); },
									anchor: h(kit.Button, {
										variant: "outline",
										size: "sm",
										onClick: function () { setPickOpen(function (open) { return !open; }); },
									}, cmT("从列表选择模型\u2026", "從清單選擇模型\u2026", "Pick a model\u2026")),
								})
								: null,
							kit.Input === null
								? h("input", {
									value: input,
									placeholder: "provider/model",
									"aria-label": cmT("手动输入路线", "手動輸入路線", "Type a route"),
									onChange: function (e) { setInput(e.target.value); },
								})
								: h(kit.Input, {
									value: input,
									placeholder: "provider/model",
									"aria-label": cmT("手动输入路线", "手動輸入路線", "Type a route"),
									style: { width: "200px", maxWidth: "100%" },
									onChange: function (e) { setInput(e.target.value); },
									onKeyDown: function (e) {
										if (e.key === "Enter") { e.preventDefault(); add(input); }
									},
								}),
							h(kit.Button, {
								variant: "primary", size: "sm",
								onClick: function () { add(input); },
							}, cmT("添加", "新增", "Add"))),
						localNote.length > 0
							? h("div", { role: "status", style: Object.assign({}, descStyle, { marginTop: "6px" }) }, localNote)
							: null));

				var stateBlock = h("div", { id: "mfx-cm-state", style: { paddingTop: "16px" } },
					h("div", { style: Object.assign({}, titleStyle, { fontWeight: "500" }) },
						cmT("当前状态", "目前狀態", "Live state")),
					text({ marginTop: "4px" },
						engine === null
							? cmT("正在读取引擎状态\u2026", "正在讀取引擎狀態\u2026", "Reading the engine state\u2026")
							: (engine.enabled === false
								? cmT("策略已关闭。", "策略已關閉。", "The policy is off.")
								: cmT("已降级待切回 ", "已降級待切回 ", "Demoted, pending restore: ") + pending
									+ cmT("，等待套餐恢复 ", "，等待方案恢復 ", ", waiting on the plan: ") + parked)),
					recovery !== null && !recovery.done
						? text({ marginTop: "4px" },
							cmT("重启恢复：已扫描 " + recovery.scanned + " 个会话，待恢复 " + recovery.pending
								+ " 个，已唤醒 " + recovery.materialized + "。",
								"重啟恢復：已掃描 " + recovery.scanned + " 個會話，待恢復 " + recovery.pending
								+ " 個，已喚醒 " + recovery.materialized + "。",
								"Restart recovery: scanned " + recovery.scanned + ", " + recovery.pending
								+ " pending, woke " + recovery.materialized + ".")
							// Skipped-or-retried log reads are operator-visible: a
							// silently unrevived conversation is how this whole
							// class of bug hid for days.
							+ ((recovery.readFailures || 0) > 0
								? cmT("；读取失败 " + recovery.readFailures + " 次",
									"；讀取失敗 " + recovery.readFailures + " 次",
									"; " + recovery.readFailures + " failed read attempts")
								: "")
							+ ((recovery.note || "") !== ""
								? "；" + recovery.note
								: ""))
						: null,
					recovery !== null && recovery.done === true && (recovery.readFailures || 0) > 0
						? text({ marginTop: "4px" },
							cmT("重启恢复完成；读取失败 " + recovery.readFailures + " 次，重试后仍失败的对话本进程内不再自动恢复（可在此面板手动唤醒）。",
								"重啟恢復完成；讀取失敗 " + recovery.readFailures + " 次，重試後仍失敗的對話本進程內不再自動恢復（可在此面板手動喚醒）。",
								"Restart recovery finished; " + recovery.readFailures + " failed read attempts — conversations still failing after their retry are not auto-revived this process (revive them manually here)."))
						: null,
					rows.length === 0
						? null
						: h("div", { id: "mfx-cm-rows", style: { marginTop: "8px" } },
							rows.map(function (item) {
								var since = sinceLabel(item.since);
								return h("div", {
									key: item.sessionId,
									style: {
										display: "flex", alignItems: "center", gap: "10px",
										padding: "10px 0",
										borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
									},
								},
									h("div", { style: { flex: "1 1 auto", minWidth: "0" } },
										h("div", {
											title: item.sessionId,
											style: {
												fontSize: "13px", lineHeight: "18px",
												overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
											},
										}, typeof item.title === "string" && item.title.length > 0
											? item.title
											: shortId(item.sessionId)),
										text({ marginTop: "0" },
											routeLabel(item.original)
												+ (item.demotedTo ? " \u2192 " + routeLabel(item.demotedTo) : "")
												+ (since ? " \u00b7 " + since : ""))),
									kit.tag(item.waiting ? "warning" : "info",
										item.waiting
											? cmT("等待套餐", "等待方案", "waiting on plan")
											: cmT("待切回", "待切回", "pending")));
							})),
					// A parked conversation is the wake loop's; showing it in the
					// pending count would promise a switch the batch will not make.
					waiting.length > 0
						? text({ marginTop: "8px" },
							cmT("另有 " + waiting.length + " 个对话在等待队列里（按唤醒节奏逐个放行）。",
								"另有 " + waiting.length + " 個對話在等待隊列裡（按喚醒節奏逐個放行）。",
								"Plus " + waiting.length + " in the wake queue, released one batch at a time."))
						: null,
					h("div", {
						style: {
							display: "flex", alignItems: "center", gap: "12px",
							flexWrap: "wrap", paddingTop: "16px",
						},
					},
						h(kit.Button, {
							id: "mfx-cm-restore",
							variant: "primary", size: "md",
							disabled: busy || !form.enabled || pending === 0,
							icon: kit.icons.IconRefreshOutlineRegular === null
								? undefined
								: h(kit.icons.IconRefreshOutlineRegular),
							onClick: function () { pendingRunPayload = { batchSize: runCount }; runAction("/conversation-mode/restore-batch", describeRestore); },
						}, cmT("手动切回", "手動切回", "Switch back")),
						h("input", {
							id: "mfx-cm-restore-count",
							type: "number",
							min: 1,
							max: Math.max(1, Math.min(20, pending)),
							value: String(runCount),
							disabled: busy || !form.enabled || pending === 0,
							"aria-label": cmT("本次切回数量", "本次切回數量", "How many to switch back"),
							style: {
								width: "72px", font: "inherit", padding: "6px 8px",
								border: "1px solid var(--dsw-alias-border-l2, #d0d3d9)",
								borderRadius: "8px", background: "transparent",
								color: "var(--dsw-alias-text-l1, #1f2329)",
								opacity: form.enabled ? "1" : "0.45",
							},
							onChange: function (event) {
								var next = Number.parseInt(event.target.value, 10);
								if (!Number.isFinite(next)) return;
								setRunCount(Math.max(1, Math.min(20, Math.min(Math.max(1, pending), next))));
							},
						}),
						h(kit.Button, {
							id: "mfx-cm-restore-all",
							variant: "outline", size: "md",
							disabled: busy || !form.enabled || pending === 0,
							onClick: function () { pendingRunPayload = { all: true }; runAction("/conversation-mode/restore-batch", describeRestore); },
						}, cmT("全部切回", "全部切回", "Switch all back")),
						h(kit.Button, {
							id: "mfx-cm-wake",
							variant: "outline", size: "md",
							disabled: busy || !form.enabled,
							onClick: function () { runAction("/conversation-mode/wake-all", describeWake); },
						}, cmT("唤醒异常对话", "喚醒異常對話", "Resume stuck conversations")),
						h(kit.Button, {
							id: "mfx-cm-revive-all",
							variant: "outline", size: "md",
							disabled: busy || !form.enabled,
							onClick: function () { fetchReviveList(); },
						}, cmT("列出会话并唤醒…", "列出會話並喚醒…", "List sessions and revive…")),
						text({ marginTop: "0", display: notice.text.length > 0 || pending === 0 ? "none" : undefined },
							restore === null || pending === 0
								? ""
								: cmT("每批至多 " + (restore.batchSize || 1) + " 个（自动巡检另算）",
									"每批至多 " + (restore.batchSize || 1) + " 個（自動巡檢另算）",
									"At most " + (restore.batchSize || 1) + " per batch; the automatic sweep is separate"))),
					// The action's own verdict renders where the action lives: a
					// warning that appears under the add-route box instead of next
					// to the buttons that raised it reads as someone else's error.
					notice.text.length > 0
						? h("div", {
							role: notice.warn ? "alert" : "status",
							style: Object.assign({}, descStyle, {
								marginTop: "6px",
								color: notice.warn ? "var(--dsw-alias-state-error-primary)" : undefined,
							}),
						}, notice.text)
						: null,
					// The batch-revive confirmation list: unchecked = leave alone.
					reviveList !== null
						? h("div", {
							role: "dialog", "aria-modal": "true",
								"aria-label": cmT("批量唤醒会话", "批量喚醒會話", "Batch revive sessions"),
							style: {
								position: "fixed", inset: 0, zIndex: 60,
								background: "rgba(0,0,0,0.4)",
								display: "flex", alignItems: "center", justifyContent: "center",
							},
							onClick: function () { setReviveList(null); setReviveSel({}); setReviveResult(null); },
						},
							h("div", {
								style: {
									background: "var(--dsw-alias-bg-primary, #fff)",
									borderRadius: "12px",
									boxShadow: "0 8px 40px rgba(0,0,0,0.18)",
									width: "min(560px, 92vw)", maxHeight: "80vh",
									display: "flex", flexDirection: "column",
									padding: "20px",
								},
								onClick: function (e) { e.stopPropagation(); },
							},
							h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" } },
								h("div", { style: { fontWeight: 600, fontSize: "15px" } },
									cmT("唤醒会话（同左侧列表：同序、同色；未勾选 = 保持不动）",
										"喚醒會話（同左側列表：同序、同色；未勾選 = 保持不動）",
										"Revive sessions (same order and colours as the sidebar; unchecked = leave alone)")),
								h(kit.Button, {
									variant: "ghost", size: "sm",
									onClick: function () { setReviveList(null); setReviveSel({}); setReviveResult(null); },
								}, "×")),
							h("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)", marginBottom: "10px" } },
								cmT("灰点 = 空闲（未在跑）；绿点 = 运行中；红点 = 异常中断。已归档的会话宿主拒绝运行，勾选唤醒时会先取消归档。",
									"灰點 = 空閒（未在跑）；綠點 = 運行中；紅點 = 異常中斷。已歸檔的會話宿主拒絕運行，勾選喚醒時會先取消歸檔。",
									"Grey = idle, green = running, red = interrupted. The host refuses archived sessions, so waking one unarchives it first.")),
							h("div", { style: { maxHeight: "380px", overflowY: "auto", minHeight: "120px", flex: "1 1 auto" } },
								reviveList.map(function (session) {
									// Same dot colours as the main sidebar (the host's own
									// status palette), so a row reads like its sidebar
									// twin: grey idle, green running, yellow waiting,
									// red interrupted.
									var archived = session.archived === true;
									var dotColor = archived && session.state !== "running" ? MFX_IDLE
										: session.state === "running" ? MFX_RUNNING
										: session.state === "waiting" ? MFX_WARN
										: session.state === "error" ? MFX_ERROR
										: MFX_IDLE;
									var stateLabel = archived && session.state !== "running"
										? cmT("已归档", "已歸檔", "archived")
										: ({
											running: cmT("进行中", "進行中", "running"),
											waiting: cmT("等待回话", "等待回話", "waiting"),
											error: cmT("异常中断", "異常中斷", "interrupted"),
											done: cmT("已完成", "已完成", "completed"),
											idle: cmT("空闲", "空閒", "idle"),
											unknown: cmT("状态未知", "狀態未知", "unknown"),
										}[session.state] || session.state || "");
									return h("label", {
										key: session.id,
										title: session.id,
										style: {
											display: "flex", alignItems: "center", gap: "10px",
											padding: "7px 6px", borderRadius: "8px", cursor: "pointer",
											borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
										},
									},
										h("input", {
											type: "checkbox",
											checked: reviveSel[session.id] === true,
											onChange: function () {
												setReviveSel(function (prev) {
													var next = Object.assign({}, prev);
													if (next[session.id] === true) delete next[session.id];
													else next[session.id] = true;
													return next;
												});
											},
										}),
										h("span", {
											"data-state": session.state,
											"aria-hidden": "true",
											style: {
												width: "10px", height: "10px", flexShrink: 0,
												borderRadius: "50%",
												background: dotColor,
												color: dotColor,
											},
										}),
										// The TITLE is what the operator recognises; the id
										// stays in the tooltip instead of the row.
										h("span", {
											style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
											title: session.title,
										}, session.title),
										h("span", {
											style: { flexShrink: 0, fontSize: "12px", color: "var(--dsw-alias-label-secondary)" },
										}, stateLabel + " · " + cmAgo(session.createdAt)));
								})),
							h("div", { style: { display: "flex", gap: "12px", marginTop: "14px" } },
								h(kit.Button, {
									variant: "primary", size: "md",
									disabled: busy,
									onClick: function () { sendReviveBatch(); },
								}, cmT("唤醒勾选的会话", "喚醒勾選的會話", "Revive the checked sessions")),
								h(kit.Button, {
									variant: "ghost", size: "md",
									disabled: busy,
									onClick: function () { setReviveList(null); setReviveSel({}); setReviveResult(null); },
								}, cmT("取消", "取消", "Cancel")))))
							: null,
					reviveResult !== null
						? h("div", {
							role: "status",
							style: Object.assign({}, descStyle, { marginTop: "6px" }),
						}, cmT(
							"唤醒完成：已开始工作 " + reviveResult.done + " 个"
							+ (reviveResult.lifted > 0 ? "（其中取消归档 " + reviveResult.lifted + " 个）" : "")
							+ (reviveResult.failed > 0 ? "；未生效 " + reviveResult.failed + " 个" : "") + "。",
							"喚醒完成：已開始工作 " + reviveResult.done + " 個"
							+ (reviveResult.lifted > 0 ? "（其中取消歸檔 " + reviveResult.lifted + " 個）" : "")
							+ (reviveResult.failed > 0 ? "；未生效 " + reviveResult.failed + " 個" : "") + "。",
							"Revive finished: " + reviveResult.done + " started working"
							+ (reviveResult.lifted > 0 ? " (" + reviveResult.lifted + " unarchived)" : "")
							+ (reviveResult.failed > 0 ? "; " + reviveResult.failed + " did not start" : "") + "."))
						: null);

				// A Fragment so the portal-mounted schedule editor can ride along:
				// it renders into document.body, not inside this card.
				return h(React.Fragment, null, h("div", {
					id: "mfx-cm-card",
					style: {
						display: "flex", flexDirection: "column",
						width: "100%", color: "var(--dsw-alias-label-primary)",
					},
				}, policyBlock, scheduleBlock, laneBlock, stateBlock), draftBlock);
			}

			// The editor is a settings SECTION, not a row that opens a self-drawn
			// overlay: the Host owns the modal, its scroll container and the back
			// affordance, so nothing can clip or cover it on a phone.
			ctx.slots.inject("settings.section", function () {
				return ctx.slots.register({
					name: "settings.section",
					id: SECTION_ID,
					order: 92,
					label: cmT("降级路线", "降級路線", "Fallback lane")
				}, FallbackLanePage);
			});
		}
	}
	return { name: PLUGIN_ID, inject: inject, apply: apply };
}});
