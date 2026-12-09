window.__ModuleLoader__.load({ id: "dsh-mobile-upgrade", factory: (require) => {
	var React = require("react");
	var inject = ["slots", "sessions", "remote", "remote.settings", "remote.session"];
	/* faces beyond this list are read through the optional ctx.get() lookup —
	   never declared in `inject` and never touched as bare properties: a
	   declared-but-missing service keeps the whole plugin from activating
	   (cordis fiber gate), and direct property access on an undeclared name
	   throws. The collector degrades per-face instead (no jobs service -> no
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
	var BUILD = "0.10.0";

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
// 12. narrow header collector: below 1024px the header's chips (lineage,
//      jobs, preset) are wider than the phone and hover-only. They fold
//      into one pill (title + one compact agent/job summary chip whose
//      single flex:none width can never paint past the pill's border,
//      the failure mode the old badge pair hit on phones; below ~160px of
//      pill content width the chip's labels collapse to bare counts
//      via a container query); tapping it opens a full-width sheet with the
//      lineage, the live subagent tree (rows from the session list;
//      branches fetch their catalog on demand, guarded), and this
//      session's background jobs.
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
//   mfx-header   (default on) — the narrow-header collector pill + sheet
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
					var nav = target.closest('nav[class*="_crumbs"]');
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

		// ---------- 13. narrow header: one collector pill, one full-width sheet ----------
		// Below 1024px the session header's own controls cannot fit a phone:
		// the breadcrumb lineage (one chip per ancestor), the jobs count, the
		// preset label — a row far wider than the viewport, and the chips it
		// is made of open on hover, which a phone cannot do at all. On narrow
		// screens this feature folds the whole row into ONE pill:
		//   [≡ current title …] (dot) 64 agents · 3 jobs
		// Tapping it opens a full-width sheet (portal, 10px margins) with
		//   * the lineage — every ancestor up to the root, each row tappable,
		//     each with its descendant count;
		//   * the subagent tree rooted at the family root — rows render from
		//     the LIVE session list (titles and running dots arrive with the
		//     baseline, no request), branches expand on demand and only then
		//     fetch that branch's catalog (through the guarded refresh);
		//   * this session's background jobs, mirroring the host's list.
		// Popups opened from here span the phone width — the same treatment
		// the model menu already gets. On wide screens nothing changes.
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
			   The helpers below bridge the pill onto those faces. All host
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
			// than 0.1.7 — the collector then simply carries no job rows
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
				"@media (max-width: 1023px) {",
				// The host's own header chips fold away; the collector pill
				// (data-mfx-collector on its root) takes the whole row. The
				// slot outlet renders one display:contents anchor
				// div[data-slot=...] around the entry list, so the sibling
				// chips are the anchor's children, not the container's.
				"  nav[class*=\"_crumbs\"] { display: none !important; }",
				"  [class*=\"_headerActions\"] { flex: 1 1 auto !important; min-width: 0 !important; }",
				"  [data-slot=\"conversation.session.header.actions\"] > *:not([data-mfx-collector])",
				"  { display: none !important; }",
				"  [class*=\"_headerUtilities\"] { display: none !important; }",
				// view tabs, if a session grows more than one, scroll instead
				// of overflowing the row
				"  [class*=\"_tabs\"] { overflow-x: auto !important; scrollbar-width: none !important; }",
				"  [class*=\"_tabs\"]::-webkit-scrollbar { display: none !important; }",
				// count-chip label collapse: the collector pill is the query
				// container (container-type:inline-size on the button), so a
				// pill whose content box is narrower than ~160px (~183px
				// border-box with the pill's own padding and border) — phones,
				// or a device that keeps more header utilities — drops the
				// 代理/任务 labels and keeps the bare counts instead of
				// clipping them. A host without container-query support
				// simply ignores the rule and keeps the labels (the button's
				// own overflow:hidden then clips the chip at the pill edge).
				"  @container (max-width: 160px) {",
				"    [data-mfx-collector] [data-mfx-counts] .mfx-count-label { display: none; }",
				"}",
				"}"
			].join("\n");
			document.head.appendChild(hstyle);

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

			// One compact summary chip for the collector pill ("14 代理 ·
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
			function mfxCountsChip(rootStats, liveJobs, jobsTotal) {
				var segs = [];
				if (rootStats.count > 0) {
					segs.push({
						n: rootStats.count, live: rootStats.running > 0,
						label: mfxT("代理", "代理", " agents")
					});
				}
				if (jobsTotal > 0) {
					segs.push({
						n: liveJobs > 0 ? liveJobs : jobsTotal, live: liveJobs > 0,
						label: mfxT("任务", "任務", " jobs")
					});
				}
				if (segs.length === 0) return null;
				var kids = [];
				for (var i = 0; i < segs.length; i++) {
					if (i > 0) kids.push(React.createElement("span", {
						key: "sep" + i, style: { flex: "none", opacity: ".45" }
					}, "·"));
					kids.push(React.createElement("span", {
						key: "seg" + i,
						style: { display: "inline-flex", alignItems: "center", gap: "3px", minWidth: "0" }
					},
						segs[i].live ? React.createElement("span", {
							"aria-hidden": "true",
							style: {
								flex: "none", width: "6px", height: "6px", borderRadius: "50%",
								background: MFX_RUNNING, boxShadow: "0 0 0 2px " + MFX_RUNNING + "40"
							}
						}) : null,
						React.createElement("span", { style: { flex: "none" } }, String(segs[i].n)),
						React.createElement("span", { className: "mfx-count-label", style: { flex: "none" } }, segs[i].label)));
				}
				return React.createElement("span", {
					"data-mfx-counts": "1",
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

			function CollectorPill(props) {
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
				var expandedRef = React.useRef(null);
				if (expandedRef.current === null) expandedRef.current = {};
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
							subagent: row.origin === "subagent",
							running: !!row.running
						});
						if (row.origin !== "subagent" || !row.parentId) break;
						cursor = row.parentId;
					}
					return chain;
				}, [byId, sessionId]);
				var rootId = lineage.length > 0 ? lineage[0].id : sessionId;
				var currentTitle = (byId[sessionId] && byId[sessionId].displayTitle) || sessionId;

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

				// a session switch closes the sheet and folds every branch
				React.useEffect(function () {
					setOpen(false);
					expandedRef.current = {};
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
						// their live-membership subscription
						for (var pid in expandedRef.current) {
							if (typeof sessions.setSubagentCatalogOpen === "function") sessions.setSubagentCatalogOpen(pid, true);
						}
					} catch (e) {}
					return function () {
						if (typeof sessions.setSubagentCatalogOpen !== "function") return undefined;
						var pid;
						for (pid in expandedRef.current) {
							try { sessions.setSubagentCatalogOpen(pid, false); } catch (e) {}
						}
						try { sessions.setSubagentCatalogOpen(rootId, false); } catch (e) {}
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
						if (typeof sessions.setSubagentCatalogOpen === "function") sessions.setSubagentCatalogOpen(pid, true);
						var force = mfxForceCatalogRefresh;
						if (force !== null) void force(pid);
						else if (typeof sessions.refreshProjections === "function") void sessions.refreshProjections(pid);
					} catch (e) {}
				}

				function toggleBranch(pid) {
					if (expandedRef.current[pid]) {
						delete expandedRef.current[pid];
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

				function branchRows(pid, level, out) {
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
						out.push(React.createElement("div", {
							key: "ld" + pid,
							style: { padding: "8px 12px 8px " + (10 + level * 14) + "px", opacity: ".6", fontSize: "12px" }
						}, mfxT("正在加载代理目录…", "正在載入代理目錄…", "Loading the agent catalog…")));
						return;
					}
					if (models.length === 0 && cat !== undefined && cat.state === "error") {
						out.push(React.createElement("div", {
							key: "er" + pid,
							style: { display: "flex", alignItems: "center", gap: "8px", padding: "6px 12px" }
						},
							React.createElement("span", { style: { fontSize: "12px", color: MFX_ERROR, flex: "1 1 auto" } },
								mfxT("目录加载失败", "目錄載入失敗", "The catalog failed to load")),
							React.createElement("button", {
								type: "button", onClick: function () { forceCatalog(pid); bump(); },
								style: { flex: "none", padding: "4px 10px", borderRadius: "8px", border: "1px solid rgba(128,128,140,.4)", background: "transparent", color: "inherit", fontSize: "12px", cursor: "pointer" }
							}, mfxT("重试", "重試", "Retry"))));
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
						out.push(React.createElement("div", {
							key: "c" + model.id,
							style: { display: "flex", alignItems: "center", paddingLeft: (6 + level * 14) + "px" }
						},
							React.createElement("button", {
								type: "button",
								style: mfxRowButtonStyle,
								onClick: (function (rowModel) {
									return function () { navigateTo(rowModel.id, rowModel.entry, pid); };
								})(model)
							},
								mfxDot(model.running ? MFX_RUNNING : MFX_IDLE, model.running),
								React.createElement("span", { style: mfxRowTextStyle }, model.title),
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
						if (isExpanded && expandable) branchRows(model.id, level + 1, out);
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
					// lineage
					if (lineage.length > 1) {
						body.push(sectionLabel(mfxT("会话层级", "會話層級", "Session lineage")));
						for (var li = 0; li < lineage.length; li++) {
							(function (node, index) {
								var isCurrent = index === lineage.length - 1;
								var st = tree.stats[node.id] || { count: 0, running: 0 };
								body.push(React.createElement("button", {
									key: "ln" + node.id,
									type: "button",
									style: mfxRowButtonStyle,
									onClick: function () { if (!isCurrent) navigateTo(node.id, undefined, undefined); }
								},
									mfxDot(node.running ? MFX_RUNNING : (isCurrent ? MFX_IDLE : MFX_IDLE), node.running),
									React.createElement("span", {
										style: Object.assign({}, mfxRowTextStyle, { fontWeight: isCurrent ? 600 : 400 })
									}, node.title),
									node.subagent ? mfxBadge("sub", null) : null,
									st.count > 0 ? mfxBadge(String(st.count), null) : null));
							})(lineage[li], li);
						}
					}
					// subagent tree rooted at the family root
					body.push(sectionLabel(mfxT("子代理（", "子代理（", "Subagents (") + rootStats.count + mfxT("）", "）", ")")));
					var treeOut = [];
					branchRows(rootId, 0, treeOut);
					if (treeOut.length === 0) {
						treeOut.push(React.createElement("div", {
							key: "none",
							style: { padding: "8px 12px", opacity: ".6", fontSize: "12px" }
						}, mfxT("没有子代理", "沒有子代理", "No subagents")));
					}
					body.push.apply(body, treeOut);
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
							"aria-label": mfxT("查看会话层级、子代理与后台任务", "檢視會話層級、子代理與背景任務", "View the session lineage, subagents and background jobs"),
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

			ctx.slots.inject("conversation.session.header.actions", function () {
				return ctx.slots.register({
					name: "conversation.session.header.actions",
					id: "mfx-header-collector",
					// the pill replaces the whole header row on phones; on
					// desktops it renders null and the host chips stay
					order: -20,
					label: function () { return mfxT("顶部收纳", "頂部收納", "Header collector"); }
				}, CollectorPill);
			});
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
		// ---------- 16. conversation mode — the fallback lane editor ----------
		// The host half (lib/conversation-mode.js) applies one plan-exhaustion
		// policy to every conversation and reads its fallback lane from the
		// `conversationModeLane` field: `provider/model[/effort]` per line,
		// highest priority first. The ORDER is the whole content of that field,
		// which is exactly what a text box in the native Settings form cannot
		// express — so the General tab row opens a lane editor: rows are
		// draggable (HTML5 drag for a mouse, pointer events for touch, which
		// gets no native drag) and every row also carries ↑ / ↓ buttons,
		// because a drag is not an accessible reordering gesture: a keyboard,
		// screen-reader or motor-impaired user needs a control that moves one
		// entry by one position.
		//
		// The panel is plain DOM for the reason the connection card is: it must
		// keep working while the host's own React tree is frozen, and it
		// outlives the settings row's unmount when the tab is switched.
		//
		// Writes go through the settings namespace the host half reads
		// (`ctx.remote.settings.update`) carrying the revision describe() last
		// returned, so a concurrent edit is refused by the host instead of
		// clobbered. Only when that face is missing or refuses — an older host,
		// or a profile whose settings document is read-only — does the lane
		// fall back to `window.localStorage["mfx-conversation-lane"]`, which
		// this editor reads back but the host half cannot see.
		if (flag("conversationmode", true)) {
			var cmT = function (zh, hant, en) {
				return mfxTr(zh, hant, en);
			};
			// Only written when the settings write face is unavailable; see the
			// comment above and cmPersistLocal below.
			var CM_LOCAL_KEY = "mfx-conversation-lane";
			// True once a write was REFUSED: the mirror then holds entries the
			// host does not know about, and it — not the namespace — is this
			// device's truth until a write is accepted again.
			var cmLocalOnly = false;
			// While the panel is open, how often the read-only engine state is
			// re-read. Never below 1s: this is a status block, not a dashboard.
			var CM_STATE_MS = 5000;
			// One lane entry: `provider/model`, or `provider/model/effort`. No
			// whitespace and no empty part, which is also how the host half
			// splits it, so an entry the editor accepts is one the engine keeps.
			var CM_ENTRY_RE = /^[^\s\/]+\/[^\s\/]+(?:\/[^\s\/]+)?$/;
			var cmLane = [];
			var cmOpen = false;
			var cmDisposed = false;
			var cmTimer = null;
			var cmDragFrom = -1;
			var cmDropAt = -1;
			var cmPointerBound = false;

			// ----- storage: the field the host half parses -----
			// Two entries are the same lane member when provider and model match:
			// the effort modifies that member, it does not make a second one (the
			// host half dedupes on the same pair).
			function cmEntryKey(entry) {
				var parts = String(entry).split("/");
				return (parts[0] || "") + "/" + (parts[1] || "");
			}
			// The Host's own config-form controller (`ctx.configForms`). It owns
			// the namespace snapshot (value, revision, writable) and the write
			// path, so this plugin does not have to re-derive either — a raw
			// `settings.update` had to carry a revision by hand and could not
			// tell a refused write from a stale one.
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
			// Value of one field: the form snapshot first, then the namespace
			// mirror the older path used.
			function cmField(key, fallback) {
				var snap = cmSnapshot();
				var value = snap && snap.value ? snap.value[key] : undefined;
				if (value === undefined && namespaceFlags) value = namespaceFlags[key];
				return value === undefined ? fallback : value;
			}
			// One write path for every field on this page.
			function cmWrite(key, value) {
				var form = cmForm();
				if (form !== null && typeof form.set === "function") {
					var pending;
					try { pending = form.set(key, value); } catch (e) { pending = null; }
					if (pending && typeof pending.then === "function") return pending;
					return Promise.resolve(true);
				}
				return cmWriteLegacy(key, value);
			}
			function cmReadLane() {
				var raw = null;
				try {
					if (namespaceFlags && typeof namespaceFlags.conversationModeLane === "string") {
						raw = namespaceFlags.conversationModeLane;
					}
				} catch (e) { raw = null; }
				// Prefer the mirror while a refused write is outstanding: the
				// namespace value is the OLD lane, and reading it would drop the
				// entries the user just added (silently, every 4 s poll).
				if (cmLocalOnly || raw === null) {
					try {
						var local = window.localStorage.getItem(CM_LOCAL_KEY);
						if (local !== null) raw = local;
					} catch (e) {}
				}
				var out = [];
				var seen = {};
				var pieces = (raw === null ? "" : String(raw)).split("\n");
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
			function cmPersistLocal(text) {
				cmLocalOnly = true;
				try { window.localStorage.setItem(CM_LOCAL_KEY, text); } catch (e) {}
				cmNotice(cmT(
					"已保存在本设备：宿主设置写入不可用，服务端读不到这条降级路线。",
					"已儲存在本裝置：宿主設定寫入不可用，服務端讀不到這條降級路線。",
					"Saved on this device only — the host settings write is unavailable, so the host half cannot read this lane."));
			}
			// No config-form face (an older Host): keep the edit on this device
			// and say so, rather than pretending it reached the server.
			function cmWriteLegacy(key, value) {
				if (key === "conversationModeLane" && typeof value === "string") {
					cmPersistLocal(value);
					return Promise.resolve(false);
				}
				cmNotice(cmT(
					"宿主设置写入不可用，此项未保存。",
					"宿主設定寫入不可用，此項未儲存。",
					"Host settings are unavailable, so this change was not saved."));
				return Promise.resolve(false);
			}

			// One entry point for every field on this page.
			//
			// The write goes through `remote.settings.update` — the path this
			// plugin already used for the lane and which the running Host
			// accepted. `configForms` stays a READ source only: its `set()`
			// resolves without persisting on this deployment, so driving the
			// UI from it left the switch snapping back.
			function cmCommitField(key, value) {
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
					return Promise.resolve(cmNoteRefused(key, value));
				}
				return pending.then(function (res) {
					if (res && res.ok) {
						cmNotice("");
						// Accepted: the namespace is the truth again.
						cmLocalOnly = false;
						try { window.localStorage.removeItem(CM_LOCAL_KEY); } catch (e) {}
						try { loadNamespaceFlags(); } catch (e) {}
						return true;
					}
					return cmNoteRefused(key, value);
				}, function () { return cmNoteRefused(key, value); });
			}
			function cmNoteRefused(key, value) {
				if (key === "conversationModeLane" && typeof value === "string") {
					cmPersistLocal(value);
				} else {
					// A switch or mode the Host would not store must not look
					// accepted: revert the control and say why.
					cmNotice(cmT(
						"宿主拒绝写入，改动未保存。",
						"宿主拒絕寫入，改動未儲存。",
						"The Host refused the write, so nothing was saved."));
					try { cmApplyPolicyState(); } catch (e) {}
				}
				return false;
			}

			// ----- the list -----
			function cmSwap(from, to) {
				if (from < 0 || to < 0 || from === to) return false;
				if (from >= cmLane.length || to >= cmLane.length) return false;
				var moved = cmLane.splice(from, 1)[0];
				cmLane.splice(to, 0, moved);
				return true;
			}
			function cmCommit() {
				cmRenderRows();
				cmCommitField("conversationModeLane", cmLane.join("\n"));
			}
			function cmNotice(text) {
				cmNote.textContent = text || "";
				cmNote.setAttribute("data-on", text ? "1" : "0");
			}
			function cmIndexAt(x, y) {
				var el = typeof document.elementFromPoint === "function"
					? document.elementFromPoint(x, y) : null;
				if (!el || typeof el.closest !== "function") return -1;
				var rowEl = el.closest("[data-mfx-cm-index]");
				if (!rowEl || typeof cmList.contains !== "function" || !cmList.contains(rowEl)) return -1;
				var at = parseInt(rowEl.getAttribute("data-mfx-cm-index"), 10);
				return isNaN(at) ? -1 : at;
			}
			// The drag visual: the entry being moved is dimmed, the row it would
			// land on is outlined. Painted on the existing nodes, never a
			// re-render — an HTML5 drag dies with its source element, so the
			// rows must survive from dragstart to dragend.
			function cmPaintDrag(target) {
				// Element children only (the list holds nothing else), so the
				// index here is the lane index the buttons and the drop target
				// already agree on.
				var rows = cmList.children;
				if (!rows) return;
				for (var i = 0; i < rows.length; i++) {
					var el = rows[i];
					if (!el || typeof el.removeAttribute !== "function") continue;
					el.removeAttribute("data-cm-drop");
					if (i === cmDragFrom) el.setAttribute("data-cm-drag", "1");
					else el.removeAttribute("data-cm-drag");
					if (target !== null && i === target && i !== cmDragFrom) {
						el.setAttribute("data-cm-drop", "1");
					}
				}
			}
			function cmUnbindPointer() {
				if (!cmPointerBound) return;
				cmPointerBound = false;
				document.removeEventListener("pointermove", cmOnPointerMove, { passive: true });
				document.removeEventListener("pointerup", cmOnPointerUp, true);
				document.removeEventListener("pointercancel", cmOnPointerUp, true);
			}
			function cmEndDrag() {
				cmDragFrom = -1;
				cmDropAt = -1;
				cmUnbindPointer();
				cmPaintDrag(null);
			}
			function cmFinishDrag() {
				if (cmDragFrom < 0) return;
				cmEndDrag();
				// The pointer path reorders live, so the order on screen is
				// already the new order: persist it rather than silently
				// reverting a move the user just watched happen.
				cmCommit();
			}
			// Touch has no HTML5 drag. The pointer listeners live on the
			// document, not on the handle, so the gesture survives the row
			// being replaced by the live re-render; they are added on
			// pointerdown and always removed by cmEndDrag, so a closed panel
			// leaves nothing on the page.
			function cmOnPointerMove(e) {
				if (cmDragFrom < 0) return;
				var at = cmIndexAt(e.clientX, e.clientY);
				if (at < 0 || at === cmDragFrom) return;
				if (!cmSwap(cmDragFrom, at)) return;
				cmDragFrom = at;
				cmDropAt = at;
				cmRenderRows();
			}
			function cmOnPointerUp() {
				cmFinishDrag();
			}
			function cmRow(index) {
				var entry = cmLane[index];
				var row = document.createElement("div");
				row.className = "mfx-cm-row";
				row.setAttribute("data-mfx-cm-index", String(index));
				row.setAttribute("draggable", "true");
				var handle = document.createElement("span");
				handle.className = "mfx-cm-handle";
				handle.setAttribute("aria-hidden", "true");
				handle.setAttribute("title", cmT("拖动调整顺序", "拖動調整順序", "Drag to reorder"));
				handle.textContent = "⠿";
				var rank = document.createElement("span");
				rank.className = "mfx-cm-rank";
				rank.textContent = String(index + 1);
				var route = document.createElement("span");
				route.className = "mfx-cm-route";
				route.textContent = entry;
				route.setAttribute("title", entry);
				var actions = document.createElement("span");
				actions.className = "mfx-cm-actions";
				var up = document.createElement("button");
				up.type = "button";
				up.className = "mfx-cm-btn";
				up.textContent = "↑";
				up.setAttribute("aria-label", cmT("上移 ", "上移 ", "Move up ") + entry);
				if (index === 0) up.disabled = true;
				var down = document.createElement("button");
				down.type = "button";
				down.className = "mfx-cm-btn";
				down.textContent = "↓";
				down.setAttribute("aria-label", cmT("下移 ", "下移 ", "Move down ") + entry);
				if (index === cmLane.length - 1) down.disabled = true;
				var del = document.createElement("button");
				del.type = "button";
				del.className = "mfx-cm-btn";
				del.textContent = "✕";
				del.setAttribute("aria-label", cmT("删除 ", "刪除 ", "Remove ") + entry);
				up.addEventListener("click", function () {
					if (cmSwap(index, index - 1)) cmCommit();
				});
				down.addEventListener("click", function () {
					if (cmSwap(index, index + 1)) cmCommit();
				});
				del.addEventListener("click", function () {
					cmLane.splice(index, 1);
					cmCommit();
				});
				row.addEventListener("dragstart", function (e) {
					cmDragFrom = index;
					cmDropAt = index;
					try {
						if (e.dataTransfer) {
							e.dataTransfer.effectAllowed = "move";
							e.dataTransfer.setData("text/plain", String(index));
						}
					} catch (err) {}
					cmPaintDrag(null);
				});
				row.addEventListener("dragend", function () {
					// A cancelled drag (Esc, or dropped outside the list) lands
					// here with the order untouched.
					cmEndDrag();
					cmRenderRows();
				});
				handle.addEventListener("pointerdown", function (e) {
					// A mouse press also starts the browser's own HTML5 drag
					// above; running both would move the entry twice per
					// gesture. Touch and pen have no native drag, so only those
					// pointer types take this path.
					if (e.pointerType === "mouse") return;
					if (cmDragFrom >= 0) return;
					cmDragFrom = index;
					cmDropAt = index;
					if (!cmPointerBound) {
						cmPointerBound = true;
						// passive: the gesture must not block scrolling of the
						// list itself; touch-action:none on the handle is what
						// stops the page panning under a drag.
						document.addEventListener("pointermove", cmOnPointerMove, { passive: true });
						document.addEventListener("pointerup", cmOnPointerUp, true);
						document.addEventListener("pointercancel", cmOnPointerUp, true);
					}
					cmPaintDrag(null);
				});
				actions.appendChild(up);
				actions.appendChild(down);
				actions.appendChild(del);
				row.appendChild(handle);
				row.appendChild(rank);
				row.appendChild(route);
				row.appendChild(actions);
				return row;
			}
			function cmRenderRows() {
				while (cmList.firstChild) cmList.removeChild(cmList.firstChild);
				cmEmpty.style.display = cmLane.length === 0 ? "block" : "none";
				for (var i = 0; i < cmLane.length; i++) cmList.appendChild(cmRow(i));
			}
			// ---- model catalog -> the picker ----------------------------------
			//
			// Routes come from the Host's own catalog, the same one the model
			// selector reads (`remote.session.modelCatalog`). Groups expose
			// `{id,name,models:[{id,name}]}`, so the picker can show readable
			// names while the payload stays `provider/model`.
			var cmCatalog = null;
			var cmCatalogBusy = false;
			function cmFillPick() {
				if (cmCatalog === null) return;
				var items = [];
				for (var g = 0; g < cmCatalog.length; g++) {
					var group = cmCatalog[g];
					if (group.models.length === 0) continue;
					for (var m = 0; m < group.models.length; m++) {
						var model = group.models[m];
						items.push({
							value: group.id + "/" + model.id,
							label: model.name || model.id,
							group: group.name || group.id,
						});
					}
				}
				cmPick.setItems(items);
				cmPick.root.setAttribute("data-ready", items.length > 0 ? "1" : "0");
			}
			function cmLoadCatalog() {
				if (cmCatalogBusy || cmCatalog !== null) return;
				cmCatalogBusy = true;
				// The host half owns the LLM runtime, so it answers this; the
				// client's `remote.session` face is one more dependency that can
				// be absent or still connecting when the page opens.
				fetch(ROUTE_PREFIX + "/conversation-mode/models", { credentials: "same-origin" })
					.then(function (res) { return res.ok ? res.json() : null; })
					.then(function (body) {
						cmCatalogBusy = false;
						if (!body || body.ok !== true) return;
						var groups = body.groups;
						if (!groups || typeof groups.length !== "number") return;
						var out = [];
						for (var i = 0; i < groups.length; i++) {
							var g = groups[i];
							if (!g || typeof g.id !== "string") continue;
							var models = [];
							var list = g.models || [];
							for (var j = 0; j < list.length; j++) {
								var m = list[j];
								if (m && typeof m.id === "string") {
									models.push({ id: m.id, name: typeof m.name === "string" ? m.name : m.id });
								}
							}
							out.push({ id: g.id, name: typeof g.name === "string" ? g.name : g.id, models: models });
						}
						cmCatalog = out;
						cmFillPick();
					})
					.catch(function () { cmCatalogBusy = false; });
			}

			function cmAddEntry() {
				var entry = String(cmInput.value === undefined ? "" : cmInput.value).trim();
				if (entry.length === 0) return;
				if (!CM_ENTRY_RE.test(entry)) {
					cmNotice(cmT(
						"格式应为 provider/model 或 provider/model/effort",
						"格式應為 provider/model 或 provider/model/effort",
						"Use provider/model or provider/model/effort"));
					return;
				}
				var key = cmEntryKey(entry);
				for (var i = 0; i < cmLane.length; i++) {
					if (cmEntryKey(cmLane[i]) === key) {
						cmNotice(cmT(
							"这条路线已经在列表里了",
							"這條路線已經在清單裡了",
							"That route is already in the list"));
						return;
					}
				}
				cmLane.push(entry);
				cmInput.value = "";
				cmNotice("");
				cmCommit();
			}

			// ----- the read-only engine state -----
			// The host half serves its own inspect() face at this route. A host
			// without it answers 404, and that hides the block instead of
			// printing zeros: a "0 waiting" that really means "not reported"
			// would be a lie about a policy that moves conversations around.
			function cmSetStateVisible(on) {
				cmState.setAttribute("data-on", on ? "1" : "0");
			}
			function cmStateLine(text) {
				var line = document.createElement("div");
				line.className = "mfx-cm-stateline";
				line.textContent = text;
				line.setAttribute("title", text);
				cmState.appendChild(line);
			}
			function cmRenderState(state) {
				var children = cmState.childNodes;
				while (children && children.length > 0) cmState.removeChild(children[0]);
				var enabled = !state || state.enabled !== false;
				var mode = state && state.mode === "pause"
					? cmT("暂停到计划恢复", "暫停到方案恢復", "Pause until the plan resets")
					: cmT("沿降级路线逐级下移", "沿降級路線逐級下移", "Step down the fallback lane");
				var waiting = state && state.waiting && state.waiting.length ? state.waiting.length : 0;
				var demoted = state && state.demoted ? state.demoted : [];
				var routes = [];
				for (var i = 0; i < demoted.length && i < 4; i++) {
					var original = demoted[i] ? demoted[i].original : null;
					routes.push(original && original.provider && original.model
						? original.provider + "/" + original.model
						: "?");
				}
				cmStateLine(cmT("策略", "策略", "Policy") + " · "
					+ (enabled ? mode : cmT("已关闭", "已關閉", "Off")));
				cmStateLine(cmT("等待中的会话", "等待中的會話", "Conversations waiting") + " · " + waiting);
				cmStateLine(cmT("已降级（原路线）", "已降級（原路線）", "Demoted (original route)") + " · "
					+ (demoted.length === 0
						? cmT("无", "無", "none")
						: routes.join(", ")
							+ (demoted.length > routes.length ? " +" + (demoted.length - routes.length) : "")));
				cmSetStateVisible(true);
			}
			function cmRefreshState() {
				if (!cmOpen) return;
				var request = null;
				try {
					request = fetch(ROUTE_PREFIX + "/conversation-mode/state", { cache: "no-store" });
				} catch (e) { request = null; }
				if (!request || typeof request.then !== "function") {
					cmSetStateVisible(false);
					return;
				}
				request.then(function (res) {
					if (!res || !res.ok) {
						cmSetStateVisible(false);
						return;
					}
					var body = null;
					try { body = res.json(); } catch (e) { body = null; }
					if (!body || typeof body.then !== "function") {
						cmSetStateVisible(false);
						return;
					}
					return body.then(function (state) {
						try { if (cmOpen) cmRenderState(state); } catch (e) {}
					}, function () {
						cmSetStateVisible(false);
					});
				}, function () {
					cmSetStateVisible(false);
				}).then(null, function () {
					// Nothing here may surface as an unhandled rejection: this
					// runs on a 5s tick for as long as the panel is open.
					cmSetStateVisible(false);
				});
			}

			// ----- the panel -----
			var cmStyle = document.createElement("style");
			cmStyle.id = "mfx-cm-style";
			cmStyle.textContent = [
				// Surfaces, borders and labels ride the host's theme tokens (the
				// same pair the connection card uses), so the panel reads as a
				// native menu surface on a light theme instead of a fixed dark
				// box; the literals are the pre-theme-host fallback.
				// In-flow, NOT fixed: the card is the body of a settings SECTION,
				// so it must sit inside the host's own scroll container. A fixed
				// layer escapes that container and gets clipped on a phone — the
				// field report this page exists to fix.
				// Matches the Host's own settings sections rather than looking
				// like a panel dropped into a page: no card frame, rows separated
				// by hairlines, 14px titles and 12px secondary copy (the same
				// scale DeveloperToolsRow.module.css uses).
				"#mfx-cm-card { position: static; width: 100%; box-sizing: border-box;",
				"  display: flex; flex-direction: column; padding: 0; border: none;",
				"  background: transparent; color: var(--dsw-alias-label-primary);",
				"  font-family: inherit; font-size: 14px; line-height: 20px; }",
				"#mfx-cm-card .mfx-cm-head { flex: none; display: flex; align-items: center; gap: 8px; }",
				"#mfx-cm-card .mfx-cm-title { display: none; }",
				"#mfx-cm-card .mfx-cm-hint { flex: none; margin: 0 0 4px; font-size: 12px; line-height: 18px;",
				"  color: var(--dsw-alias-label-secondary); }",
				"#mfx-cm-list { flex: 1 1 auto; min-height: 0; margin: 0; padding: 0; overflow-y: auto;",
				"  overscroll-behavior: contain; }",
				"#mfx-cm-list .mfx-cm-row { display: flex; align-items: center; gap: 12px;",
				"  padding: 14px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }",
				"#mfx-cm-list .mfx-cm-row[data-cm-drop=\"1\"] { box-shadow: inset 0 2px 0 0 var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4f7cd6); }",
				"#mfx-cm-list .mfx-cm-row[data-cm-drag=\"1\"] { opacity: .45; }",
				"#mfx-cm-card .mfx-cm-handle { flex: none; width: 12px; text-align: center; cursor: grab;",
				"  color: var(--dsw-alias-label-tertiary); touch-action: none;",
				"  -webkit-user-select: none; user-select: none; }",
				"#mfx-cm-card .mfx-cm-handle:active { cursor: grabbing; }",
				"#mfx-cm-card .mfx-cm-rank { display: none; }",
				"#mfx-cm-card .mfx-cm-route { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden;",
				"  text-overflow: ellipsis; font-size: 16px; line-height: 24px; }",
				"#mfx-cm-card .mfx-cm-actions { flex: none; display: inline-flex; gap: 4px; }",
				"#mfx-cm-card .mfx-cm-btn { flex: none; min-width: 32px; height: 32px; padding: 0 10px;",
				"  border-radius: 999px; border: none;",
				"  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12));",
				"  color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 14px;",
				"  line-height: 1; cursor: pointer; transition: filter .12s ease; }",
				"#mfx-cm-card .mfx-cm-btn:hover { filter: brightness(.96); }",
				"#mfx-cm-card .mfx-cm-btn[disabled] { opacity: .35; cursor: default; }",
				"#mfx-cm-card .mfx-cm-btn.mfx-cm-primary { padding: 0 18px; height: 40px;",
				"  font-weight: 500; border-radius: 999px;",
				"  background: var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4f7cd6);",
				"  color: var(--dsw-alias-label-on-color, #fff); }",
				"#mfx-cm-card .mfx-cm-btn.mfx-cm-primary:hover { filter: brightness(1.06); }",
				"#mfx-cm-card .mfx-cm-empty { padding: 14px 0; font-size: 12px; line-height: 18px;",
				"  color: var(--dsw-alias-label-secondary);",
				"  border-bottom: 0.5px solid var(--dsw-alias-border-l2); }",
								// Policy rows above the lane: the same title/description/control
				// shape the Host's General section uses, so the switch and the
				// mode read as settings rather than as part of the list.
								// Self-drawn picker: the field is the same 40px rounded control
				// the Host uses, and the popup is a plain surface with hairline
				// separators instead of the un-themeable OS list.
				"#mfx-cm-card .mfx-cm-picker { position: relative; display: inline-flex; min-width: 0; }",
				"#mfx-cm-card .mfx-cm-field { display: flex; align-items: center; gap: 8px;",
				"  box-sizing: border-box; height: 40px; padding: 0 12px 0 14px; width: 100%;",
				"  border-radius: 10px; border: 0.5px solid var(--dsw-alias-border-l2);",
				"  background: var(--dsw-alias-bg-layer-2, transparent);",
				"  color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 14px;",
				"  cursor: pointer; text-align: left; }",
				"#mfx-cm-card .mfx-cm-field[data-empty=\"1\"] { color: var(--dsw-alias-label-secondary); }",
				"#mfx-cm-card .mfx-cm-fieldtext { flex: 1; min-width: 0; white-space: nowrap;",
				"  overflow: hidden; text-overflow: ellipsis; }",
				"#mfx-cm-card .mfx-cm-caret { flex: none; opacity: .55; font-size: 11px; line-height: 1; }",
				"#mfx-cm-card .mfx-cm-listbox { position: absolute; left: 0; right: 0; top: calc(100% + 6px);",
				"  z-index: 40; max-height: 264px; overflow-y: auto; overscroll-behavior: contain;",
				"  padding: 6px; border-radius: 12px;",
				"  border: 0.5px solid var(--dsw-alias-border-l2);",
				"  background: var(--dsw-alias-bg-layer-2, rgba(30,30,34,.98));",
				"  box-shadow: var(--dsw-elevation-prominent, 0 10px 30px rgba(0,0,0,.28)); }",
				"#mfx-cm-card .mfx-cm-group { padding: 8px 8px 4px; font-size: 11px; line-height: 16px;",
				"  letter-spacing: .02em; color: var(--dsw-alias-label-tertiary); }",
				"#mfx-cm-card .mfx-cm-option { display: block; width: 100%; box-sizing: border-box;",
				"  padding: 8px; border: none; border-radius: 8px; background: transparent;",
				"  color: inherit; font-family: inherit; font-size: 14px; line-height: 20px;",
				"  text-align: left; cursor: pointer; white-space: nowrap; overflow: hidden;",
				"  text-overflow: ellipsis; }",
				"#mfx-cm-card .mfx-cm-option:hover { background: var(--dsw-alias-interactive-bg-hover); }",
				"#mfx-cm-card #mfx-cm-pick { flex: 0 1 auto; max-width: 44%; min-width: 0; }",
				// Hidden until the catalog actually offers routes: an empty field
				// reads as broken, and the media query below would otherwise give
				// it a whole row on a phone.
				"#mfx-cm-card #mfx-cm-pick:not([data-ready=\"1\"]) { display: none; }",
"#mfx-cm-policy { flex: none; }",
				"#mfx-cm-policy .mfx-cm-prow { display: flex; align-items: center; gap: 16px;",
				"  padding: 16px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }",
				"#mfx-cm-policy .mfx-cm-pmain { flex: 1; min-width: 0; }",
				"#mfx-cm-policy .mfx-cm-ptitle { font-size: 16px; line-height: 24px; }",
				"#mfx-cm-policy .mfx-cm-pdesc { margin-top: 2px; font-size: 12px; line-height: 18px;",
				"  color: var(--dsw-alias-label-secondary); }",
				"#mfx-cm-policy .mfx-cm-pctl { flex: none; display: flex; align-items: center; gap: 8px; }",
				// The Host's own switch: a pill track with a travelling knob.
				"#mfx-cm-enabled { appearance: none; -webkit-appearance: none; flex: none;",
				"  width: 44px; height: 26px; border-radius: 999px; border: none; margin: 0;",
				"  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.28));",
				"  position: relative; cursor: pointer; transition: background .16s ease; }",
				"#mfx-cm-enabled::after { content: ''; position: absolute; top: 3px; left: 3px;",
				"  width: 20px; height: 20px; border-radius: 50%; background: #fff;",
				"  box-shadow: 0 1px 3px rgba(0,0,0,.25); transition: transform .16s ease; }",
				"#mfx-cm-enabled:checked { background: var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4f7cd6); }",
				"#mfx-cm-enabled:checked::after { transform: translateX(18px); }",
				"#mfx-cm-enabled:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4f7cd6); outline-offset: 2px; }",
				// Any select in the card takes the Host's pill shape with our own
				// chevron: the native arrow cannot be themed and reads as default.
				"#mfx-cm-card select { appearance: none; -webkit-appearance: none;",
				"  background-image: linear-gradient(45deg, transparent 50%, currentColor 50%),",
				"    linear-gradient(135deg, currentColor 50%, transparent 50%);",
				"  background-position: calc(100% - 17px) calc(50% - 2px), calc(100% - 12px) calc(50% - 2px);",
				"  background-size: 5px 5px, 5px 5px; background-repeat: no-repeat;",
				"  padding-right: 32px; cursor: pointer; }",
				"#mfx-cm-policy .mfx-cm-pctl select { min-width: 200px; max-width: 56vw; }",
				"#mfx-cm-policy[data-off=\"1\"] { opacity: .55; }",
				// Narrow viewports stack the control under its label, the way the
				// Host's own settings rows do on a phone: a 200px pill beside a
				// three-line description clips its own option text.
				"@media (max-width: 560px) {",
				"  #mfx-cm-policy .mfx-cm-prow-wide { flex-direction: column; align-items: stretch; gap: 10px; }",
				"  #mfx-cm-policy .mfx-cm-prow-wide .mfx-cm-pctl { justify-content: flex-start; }",
				"  #mfx-cm-policy .mfx-cm-pctl select { width: 100%; max-width: none; }",
				"  #mfx-cm-addrow { flex-wrap: wrap; }",
				"  #mfx-cm-pick { max-width: none; width: 100%; }",
				"  #mfx-cm-input { flex: 1 1 100%; }",
				"}",
				"#mfx-cm-card[data-lane-idle=\"1\"] #mfx-cm-list,",
				"#mfx-cm-card[data-lane-idle=\"1\"] #mfx-cm-addwrap { opacity: .45; }",
"#mfx-cm-addwrap { flex: none; padding: 16px 0 0; }",
				"#mfx-cm-wakewrap { flex: none; display: flex; align-items: center; gap: 12px;",
				"  flex-wrap: wrap; padding: 16px 0 0; }",
				"#mfx-cm-wakewrap #mfx-cm-wake { height: 36px; padding: 0 16px; font-size: 14px; }",
				"#mfx-cm-wakewrap #mfx-cm-wake[data-busy=\"1\"] { opacity: .6; }",
				"#mfx-cm-wakeout { flex: 1 1 auto; min-width: 0; font-size: 12px; line-height: 18px;",
				"  color: var(--dsw-alias-label-secondary); }",
				"#mfx-cm-addwrap .mfx-cm-addlabel { font-size: 12px; line-height: 18px; margin: 0 0 6px;",
				"  color: var(--dsw-alias-label-secondary); }",
				"#mfx-cm-addrow { display: flex; align-items: center; gap: 8px; }",
				"#mfx-cm-pick, #mfx-cm-input, #mfx-cm-card select { box-sizing: border-box; height: 40px; padding: 0 14px;",
				"  border-radius: 10px; font-family: inherit; font-size: 14px; line-height: 20px;",
				"  border: 0.5px solid var(--dsw-alias-border-l2);",
				"  background: var(--dsw-alias-bg-layer-2, transparent);",
				"  color: var(--dsw-alias-label-primary); }",
				"#mfx-cm-pick { flex: 0 1 auto; max-width: 44%; min-width: 0; display: none; }",
				"#mfx-cm-mode { min-width: 200px; }",
				"#mfx-cm-pick[data-ready=\"1\"] { display: block; }",
				"#mfx-cm-input { flex: 1 1 auto; min-width: 0; }",
				"#mfx-cm-pick:focus-visible, #mfx-cm-input:focus-visible {",
				"  outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4f7cd6);",
				"  outline-offset: 1px; }",
				"#mfx-cm-note, #mfx-cm-state { flex: none; font-size: 12px; line-height: 18px;",
				"  color: var(--dsw-alias-label-secondary); }",
				"#mfx-cm-note { display: none; padding: 8px 0 0; }",
				"#mfx-cm-note[data-on=\"1\"] { display: block; }",
				"#mfx-cm-state { display: none; padding: 12px 0 0;",
				"  border-top: 0.5px solid var(--dsw-alias-border-l2); margin-top: 14px; }",
				"#mfx-cm-state[data-on=\"1\"] { display: block; }",
				"#mfx-cm-state .mfx-cm-stateline { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }"
			].join("\n");
			document.head.appendChild(cmStyle);

			var cmCard = document.createElement("div");
			cmCard.id = "mfx-cm-card";
			// Rendered INSIDE the host's settings section, not as a fixed
			// overlay: the host owns the modal, the scroll container and the
			// back affordance, so nothing can clip or cover it on a phone.
			var cmHead = document.createElement("div");
			cmHead.className = "mfx-cm-head";
			var cmTitleEl = document.createElement("span");
			cmTitleEl.id = "mfx-cm-title";
			cmTitleEl.className = "mfx-cm-title";
			cmTitleEl.textContent = cmT("降级路线", "降級路線", "Fallback lane");
			cmHead.appendChild(cmTitleEl);
			var cmHint = document.createElement("div");
			cmHint.id = "mfx-cm-hint";
			cmHint.className = "mfx-cm-hint";
			cmHint.textContent = cmT(
				"自上而下即优先级：越靠上越先使用。拖动 ⠿ 或使用 ↑ ↓ 调整顺序。",
				"由上而下即優先級：越靠上越先使用。拖動 ⠿ 或使用 ↑ ↓ 調整順序。",
				"Top to bottom is priority — the highest entry is used first. Drag ⠿ or use ↑ ↓ to reorder.");
			var cmList = document.createElement("div");
			cmList.id = "mfx-cm-list";
			var cmEmpty = document.createElement("div");
			cmEmpty.id = "mfx-cm-empty";
			cmEmpty.className = "mfx-cm-empty";
			cmEmpty.textContent = cmT(
				"还没有配置降级路线：计划用尽时不会有可切换的模型。",
				"還沒有配置降級路線：方案用盡時不會有可切換的模型。",
				"No lane configured yet — nothing to step down to when a plan runs out.");
			// ---- policy rows -------------------------------------------------
			//
			// The switch and the mode belong on this page: leaving them in the
			// plugin config form means a reader who finds the lane list has no
			// way to see that the whole policy can be turned off or made to
			// pause instead of falling back.
			// ---- a self-drawn picker -----------------------------------------
			//
			// A native <select> opens an OS list that cannot be themed, which is
			// what made this page look foreign next to the Host's own controls.
			// This is the same shape the Host uses: a field-styled button, and a
			// popup anchored under it with role=listbox semantics.
			function cmPicker(spec) {
				var root = document.createElement("div");
				root.className = "mfx-cm-picker";
				var field = document.createElement("button");
				field.type = "button";
				field.className = "mfx-cm-field";
				field.setAttribute("aria-haspopup", "listbox");
				field.setAttribute("aria-expanded", "false");
				if (spec.label) field.setAttribute("aria-label", spec.label);
				var text = document.createElement("span");
				text.className = "mfx-cm-fieldtext";
				var caret = document.createElement("span");
				caret.className = "mfx-cm-caret";
				caret.setAttribute("aria-hidden", "true");
				caret.textContent = "\u25BE";
				field.appendChild(text);
				field.appendChild(caret);
				var list = document.createElement("div");
				list.className = "mfx-cm-listbox";
				list.setAttribute("role", "listbox");
				list.hidden = true;
				root.appendChild(field);
				root.appendChild(list);

				var items = [];
				var value = null;
				var open = false;

				function paint() {
					var shown = null;
					for (var i = 0; i < items.length; i++) {
						if (items[i].value === value) shown = items[i];
					}
					text.textContent = shown === null ? (spec.placeholder || "") : shown.label;
					field.setAttribute("data-empty", shown === null ? "1" : "0");
				}
				function close() {
					if (!open) return;
					open = false;
					list.hidden = true;
					field.setAttribute("aria-expanded", "false");
					document.removeEventListener("pointerdown", onOut, true);
					document.removeEventListener("keydown", onKey, true);
				}
				function onOut(e) {
					if (root.contains(e.target)) return;
					close();
				}
				function onKey(e) {
					if (e.key === "Escape") { close(); field.focus(); }
				}
				function choose(v) {
					value = v;
					paint();
					close();
					if (spec.onPick) spec.onPick(v);
				}
				function openList() {
					if (open || items.length === 0) return;
					open = true;
					list.hidden = false;
					field.setAttribute("aria-expanded", "true");
					document.addEventListener("pointerdown", onOut, true);
					document.addEventListener("keydown", onKey, true);
				}
				field.addEventListener("click", function (e) {
					e.preventDefault();
					if (open) close();
					else openList();
				});

				return {
					root: root,
					setItems: function (next) {
						items = next.slice();
						while (list.firstChild) list.removeChild(list.firstChild);
						var group = null;
						for (var i = 0; i < items.length; i++) {
							var item = items[i];
							if (item.group !== undefined && item.group !== group) {
								group = item.group;
								var head = document.createElement("div");
								head.className = "mfx-cm-group";
								head.textContent = String(group);
								list.appendChild(head);
							}
							var row = document.createElement("button");
							row.type = "button";
							row.className = "mfx-cm-option";
							row.setAttribute("role", "option");
							row.setAttribute("data-value", item.value);
							row.textContent = item.label;
							row.addEventListener("click", (function (v) {
								return function () { choose(v); };
							})(item.value));
							list.appendChild(row);
						}
						if (items.length === 0) close();
						paint();
					},
					setValue: function (v) { value = v; paint(); },
					value: function () { return value; },
					close: close,
					destroy: function () { close(); }
				};
			}

			var cmPolicy = document.createElement("div");
			cmPolicy.id = "mfx-cm-policy";

			function cmPolicyRow(title, desc, control, kind) {
				var row = document.createElement("div");
				row.className = "mfx-cm-prow" + (kind === "wide" ? " mfx-cm-prow-wide" : "");
				var main = document.createElement("div");
				main.className = "mfx-cm-pmain";
				var t = document.createElement("div");
				t.className = "mfx-cm-ptitle";
				t.textContent = title;
				var d = document.createElement("div");
				d.className = "mfx-cm-pdesc";
				d.textContent = desc;
				main.appendChild(t);
				main.appendChild(d);
				var ctl = document.createElement("div");
				ctl.className = "mfx-cm-pctl";
				ctl.appendChild(control);
				row.appendChild(main);
				row.appendChild(ctl);
				return row;
			}

			var cmEnabled = document.createElement("input");
			cmEnabled.id = "mfx-cm-enabled";
			cmEnabled.type = "checkbox";
			cmEnabled.setAttribute("role", "switch");
			cmEnabled.setAttribute("aria-label", cmT("套餐耗尽时接管对话", "方案耗盡時接管對話", "Take over when a plan runs out"));

			var cmMode = cmPicker({
				label: cmT("处理方式", "處理方式", "What happens"),
				placeholder: cmT("选择…", "選擇…", "Choose…"),
				onPick: function (v) {
					cmCommitField("conversationModeStrategy", v);
					cmApplyPolicyState();
				},
			});
			cmMode.setItems([
				{ value: "fallback", label: cmT("降级到备份模型", "降級到備份模型", "Fall back to backup") },
				{ value: "pause", label: cmT("暂停，等待套餐恢复", "暫停，等待方案恢復", "Pause until the plan returns") },
			]);

			cmPolicy.appendChild(cmPolicyRow(
				cmT("套餐耗尽时接管对话", "方案耗盡時接管對話", "Take over when a plan runs out"),
				cmT("关闭后此页的所有规则都不生效。", "關閉後此頁的所有規則都不生效。", "Turned off, nothing on this page applies."),
				cmEnabled));
			cmPolicy.appendChild(cmPolicyRow(
				cmT("处理方式", "處理方式", "What happens"),
				cmT("降级沿下面路线下滑；暂停则等待套餐恢复。", "降級沿下面路線下滑；暫停則等待方案恢復。", "Fall back down the lane, or wait for the plan."),
				cmMode.root, "wide"));

			cmEnabled.addEventListener("change", function () {
				cmCommitField("conversationModeEnabled", cmEnabled.checked === true);
				cmApplyPolicyState();
			});

			// Reflect the stored policy, and dim the lane when it cannot apply.
			function cmApplyPolicyState() {
				var on = cmField("conversationModeEnabled", true) === true;
				var mode = cmField("conversationModeStrategy", "fallback");
				cmEnabled.checked = on;
				cmMode.setValue(mode === "pause" ? "pause" : "fallback");
				cmPolicy.setAttribute("data-off", on ? "0" : "1");
				// A pause-mode policy never reads the lane, so the list is shown
				// dimmed rather than hidden: its order still matters the moment
				// the mode is switched back.
				cmCard.setAttribute("data-lane-idle", on ? "0" : "1");
			}

			var cmAddWrap = document.createElement("div");
			cmAddWrap.id = "mfx-cm-addwrap";
			var cmAddLabel = document.createElement("div");
			cmAddLabel.className = "mfx-cm-addlabel";
			cmAddLabel.textContent = cmT("添加降级路线", "新增降級路線", "Add a fallback route");
			var cmAddRow = document.createElement("div");
			cmAddRow.id = "mfx-cm-addrow";
			// The route is picked from the Host's own model catalog rather than
			// typed: a hand-typed `provider/model` is unverifiable, and one
			// typo silently becomes a lane entry that can never be selected.
			// The free-text input stays as a fallback for a route the catalog
			// does not advertise (a provider that is temporarily unreachable).
			var cmPick = cmPicker({
				label: cmT("选择模型", "選擇模型", "Choose a model"),
				placeholder: cmT("从列表选择模型…", "從清單選擇模型…", "Pick a model…"),
				onPick: function (v) {
					if (v === "") return;
					cmInput.value = v;
					cmNotice("");
					cmInput.focus();
				},
			});
			cmPick.root.id = "mfx-cm-pick";
			var cmInput = document.createElement("input");
			cmInput.id = "mfx-cm-input";
			cmInput.type = "text";
			cmInput.setAttribute("autocomplete", "off");
			cmInput.setAttribute("spellcheck", "false");
			cmInput.setAttribute("placeholder", "provider/model");
			var cmAdd = document.createElement("button");
			cmAdd.type = "button";
			cmAdd.id = "mfx-cm-add";
			cmAdd.className = "mfx-cm-btn mfx-cm-primary";
			cmAdd.textContent = cmT("添加", "新增", "Add");
			cmAddWrap.appendChild(cmAddLabel);
			cmAddRow.appendChild(cmPick.root);
			cmAddRow.appendChild(cmInput);
			cmAddRow.appendChild(cmAdd);
			cmAddWrap.appendChild(cmAddRow);
			var cmNote = document.createElement("div");
			cmNote.id = "mfx-cm-notice";
			cmNote.setAttribute("data-on", "0");
			var cmState = document.createElement("div");
			cmState.id = "mfx-cm-state";
			cmState.setAttribute("data-on", "0");
			cmCard.appendChild(cmPolicy);
			cmCard.appendChild(cmHead);
			cmCard.appendChild(cmHint);
			cmCard.appendChild(cmList);
			cmCard.appendChild(cmEmpty);
			cmCard.appendChild(cmAddWrap);
			cmCard.appendChild(cmNote);
			// A stuck conversation whose failure predates this page load is not
			// something the event-driven path can see, so offer the rule on
			// demand: whichever mode is configured, applied to every session
			// whose last turn ended in an error.
			var cmWakeWrap = document.createElement("div");
			cmWakeWrap.id = "mfx-cm-wakewrap";
			var cmWake = document.createElement("button");
			cmWake.type = "button";
			cmWake.id = "mfx-cm-wake";
			cmWake.className = "mfx-cm-btn mfx-cm-primary";
			cmWake.textContent = cmT("唤醒异常会话", "喚醒異常會話", "Wake stuck sessions");
			var cmWakeOut = document.createElement("div");
			cmWakeOut.id = "mfx-cm-wakeout";
			cmWakeWrap.appendChild(cmWake);
			cmWakeWrap.appendChild(cmWakeOut);
			cmWake.addEventListener("click", function () {
				if (cmWake.getAttribute("data-busy") === "1") return;
				cmWake.setAttribute("data-busy", "1");
				cmWakeOut.textContent = cmT("正在处理…", "正在處理…", "Working…");
				fetch(ROUTE_PREFIX + "/conversation-mode/wake-all", {
					method: "POST",
					credentials: "same-origin",
				}).then(function (res) { return res.ok ? res.json() : null; }).then(function (body) {
					cmWake.setAttribute("data-busy", "0");
					if (!body || body.ok !== true) {
						cmWakeOut.textContent = cmT("处理失败。", "處理失敗。", "That did not work.");
						return;
					}
					var r = body.summary || {};
					if (r.enabled === false) {
						cmWakeOut.textContent = cmT("策略已关闭，未处理。", "策略已關閉，未處理。", "The policy is off, so nothing was done.");
						return;
					}
					cmWakeOut.textContent = cmT("已检查 ", "已檢查 ", "Checked ") + (r.considered || 0)
						+ cmT(" 个未完成会话（当前进程内 ", " 個未完成會話（當前進程內 ", " unfinished sessions (of ")
						+ (r.live || 0) + cmT(" 个在线）：已投递 ", " 個在線）：已投遞 ", " live): sent ")
						+ (r.submitted || 0) + cmT("，降级 ", "，降級 ", ", fell back ")
						+ (r.demoted || 0) + cmT("，等待 ", "，等待 ", ", waited ")
						+ (r.parked || 0);
					try { cmSyncLane(); cmRefreshState(); } catch (e) {}
				}).catch(function () {
					cmWake.setAttribute("data-busy", "0");
					cmWakeOut.textContent = cmT("处理失败。", "處理失敗。", "That did not work.");
				});
			});
			cmCard.appendChild(cmWakeWrap);
			cmCard.appendChild(cmState);

			cmAdd.addEventListener("click", cmAddEntry);
			cmInput.addEventListener("keydown", function (e) {
				if (e.key === "Enter") {
					e.preventDefault();
					cmAddEntry();
				}
			});
			cmList.addEventListener("dragover", function (e) {
				if (cmDragFrom < 0) return;
				e.preventDefault();
				try { if (e.dataTransfer) e.dataTransfer.dropEffect = "move"; } catch (err) {}
				var at = cmIndexAt(e.clientX, e.clientY);
				if (at < 0) at = cmLane.length - 1;
				cmDropAt = at;
				cmPaintDrag(at);
			});
			cmList.addEventListener("drop", function (e) {
				if (cmDragFrom < 0) return;
				e.preventDefault();
				var from = cmDragFrom;
				var at = cmDropAt;
				cmEndDrag();
				if (cmSwap(from, at)) cmCommit();
				else cmRenderRows();
			});
			// Re-read the lane and repaint. Called on open AND whenever the
			// namespace flags land, because describe() is asynchronous: reading
			// once on open raced it, rendered the empty state over a configured
			// lane, and never repainted (a phone opened the panel and saw "no
			// lane configured" above two real rows).
			// Repaints ONLY when the lane actually differs (or on the first
			// paint). The namespace poll fires every 4 s, and an unconditional
			// rebuild replaces every row node: focus drops off the buttons the
			// user is on, and an in-flight HTML5 drag dies with its source.
			var cmPainted = false;
			function cmSyncLane() {
				var next = cmReadLane();
				var changed = next.length !== cmLane.length;
				if (!changed) {
					for (var i = 0; i < next.length; i++) {
						if (next[i] !== cmLane[i]) { changed = true; break; }
					}
				}
				cmLane = next;
				if (changed || !cmPainted) {
					cmPainted = true;
					cmRenderRows();
				}
				return changed;
			}
			// The section is mounted by the host when its nav entry is selected,
			// so "open" now means "attached": `cmAttach` takes ownership of the
			// live state, `cmDetach` releases it. The fixed-layer open/close
			// pair is kept as thin aliases for the teardown path and any older
			// caller.
			// The repaint hook, kept so detach can drop it again.
			var cmRepaint = null;
			function cmAttach(host) {
				if (cmDisposed) return;
				if (cmOpen) return;
				cmOpen = true;
				cmNotice("");
				cmSyncLane();
				try { cmApplyPolicyState(); } catch (e) {}
				// The flags may not have arrived yet; repaint when they do.
				try { loadNamespaceFlags(); } catch (e) {}
				// Routes for the picker, from the Host's own catalog.
				try { cmLoadCatalog(); } catch (e) {}
				cmSetStateVisible(false);
				cmRefreshState();
				if (cmTimer === null) cmTimer = setInterval(cmRefreshState, CM_STATE_MS);
				// A describe() reply that arrives while the section is shown
				// must repaint it; otherwise the empty state sticks.
				if (cmRepaint === null) {
					cmRepaint = function () {
						if (!cmOpen || cmDisposed) return;
						if (cmSyncLane()) cmNotice("");
						try { cmApplyPolicyState(); } catch (e) {}
					};
						sectionListeners.push(cmRepaint);
				}
			}
			function cmDetach() {
				if (!cmOpen) return;
				cmOpen = false;
				cmEndDrag();
				if (cmRepaint !== null) {
					var at = sectionListeners.indexOf(cmRepaint);
					if (at >= 0) sectionListeners.splice(at, 1);
					cmRepaint = null;
				}
				if (cmTimer !== null) {
					clearInterval(cmTimer);
					cmTimer = null;
				}
			}
			function cmOpenPanel() { cmAttach(null); }
			function cmClosePanel() { cmDetach(); }
			// Full teardown: unhook every listener, stop the state tick, and take
			// the panel out of the page — including out of the overlay list the
			// 800ms re-home watchdog walks, which would otherwise re-attach a
			// detached card.
			function cmDispose() {
				cmClosePanel();
				cmUnbindPointer();
				if (cmTimer !== null) {
					clearInterval(cmTimer);
					cmTimer = null;
				}
				if (cmCard.parentNode) cmCard.parentNode.removeChild(cmCard);
				if (cmStyle.parentNode) cmStyle.parentNode.removeChild(cmStyle);
				cmDisposed = true;
			}
			// The face a manual check (or a future smoke test) needs: the panel
			// is otherwise only reachable through the settings row.
			try {
				// The editor is a settings section now: the host mounts it and
				// there is no "open a floating panel" action to expose, so the
				// old open() would report a state the user cannot see. `attached`
				// says whether a section is currently mounted instead.
				window.__mfxConversationMode = {
					probe: function () {
						var f = cmForm();
						var snap = cmSnapshot();
						return {
							form: f === null ? "null" : "ok",
							methods: f ? ["getSnapshot", "set"].filter(function (k) { return typeof f[k] === "function"; }) : [],
							snapKeys: snap ? Object.keys(snap) : null,
							status: snap ? snap.status : null,
							writable: snap ? snap.writable : null,
							revision: snap ? snap.revision : null,
							valueKeys: snap && snap.value ? Object.keys(snap.value).slice(0, 10) : null,
						};
					},
					open: function () { return cmOpen; },
					close: cmClosePanel,
					dispose: cmDispose,
					lane: function () { return cmLane.slice(); }
				};
			} catch (e) {}

			// Section body. The editor's DOM is built once at apply() time and
			// MOVED here on mount, so all of its drag/pointer/keyboard wiring
			// keeps working while the host provides the page frame.
			function FallbackLaneSection() {
				var hostRef = React.useRef(null);
				React.useEffect(function () {
					var node = hostRef.current;
					if (!node) return undefined;
					try {
						node.appendChild(cmCard);
					} catch (e) {}
					cmAttach(node);
					return function () {
						cmDetach();
						try {
							if (cmCard.parentNode === node) node.removeChild(cmCard);
						} catch (e) {}
					};
				}, []);
				return React.createElement("div", {
					ref: hostRef,
					className: "mfx-cm-section",
					style: { display: "flex", flexDirection: "column", minHeight: "0", flex: "1 1 auto" }
				});
			}

			// The editor is a settings SECTION, not a row that opens a self-drawn
			// overlay. The host owns the modal, the scroll container and the back
			// affordance, so it cannot be clipped or covered by the host's own
			// modal stack — the failure a fixed z-index:94 layer has on a phone.
			ctx.slots.inject("settings.section", function () {
				return ctx.slots.register({
					name: "settings.section",
					id: SECTION_ID,
					order: 92,
					label: cmT("降级路线", "降級路線", "Fallback lane")
				}, FallbackLaneSection);
			});
		}
	}
	return { name: PLUGIN_ID, inject: inject, apply: apply };
}});
