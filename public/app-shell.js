/*
 * Tylix Flux: the app shell. Loaded from app/head.html before any page
 * script runs.
 *
 * Moving between pages is Tylix's own client navigation (the router
 * engine, `navigation` in tylix.config.ts): a link fetches the next page
 * and swaps it in, and the layout both pages share stays mounted, so the
 * sidebar, top bar, command palette and console dock of the app layout
 * (app/pages/_app/_layout.tyx) mount once per visit. Each page cleans up
 * after itself in its onDestroy.
 *
 * What is left here:
 *
 *  1. Theme and sidebar width before first paint, so nothing jumps.
 *
 *  2. A few things around navigation: the loading bar (data-navigating),
 *     the "flux:navigated" event the shell components listen for, the
 *     current tab of a section strip brought into view on phones.
 *
 *  3. Polling in a background tab: an interval shorter than a minute runs
 *     at most once a minute while the tab is hidden, and once straight away
 *     when it is shown again.
 *
 *  4. Sessions that keep themselves alive. Access tokens live 15 minutes;
 *     any /api call that answers 401 refreshes once (shared by every request
 *     in flight) and is retried. Reads that fail on a network blip or a
 *     502/503/504 are retried with backoff.
 *
 *  5. Toasts, offline and session notices, and keyboard shortcuts.
 *
 * Shell components reach all of it through window.__flux.
 */
(function () {
    "use strict";

    var W = window;
    var doc = document.documentElement;
    if (W.__flux) return;

    // ---- 0. native references, before anything is wrapped ----------------
    var ET = EventTarget.prototype;
    var N = {
        setTimeout: W.setTimeout.bind(W),
        clearTimeout: W.clearTimeout.bind(W),
        setInterval: W.setInterval.bind(W),
        clearInterval: W.clearInterval.bind(W),
        addEventListener: ET.addEventListener,
        removeEventListener: ET.removeEventListener,
        WebSocket: W.WebSocket,
        EventSource: W.EventSource,
        fetch: W.fetch ? W.fetch.bind(W) : null,
    };

    // App sections: the pages in app/pages/_app, which use the app layout.
    var APP_PREFIXES = ["/dashboard", "/servers", "/sites", "/settings", "/team", "/providers", "/registrars", "/source-control", "/admin"];

    function isAppPath(pathname) {
        for (var i = 0; i < APP_PREFIXES.length; i++) {
            var p = APP_PREFIXES[i];
            if (pathname === p || pathname.indexOf(p + "/") === 0) return true;
        }
        return false;
    }

    function store(key, value) {
        try {
            if (value === undefined) return localStorage.getItem(key);
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
        } catch (e) {
            return null;
        }
        return null;
    }

    function markShell() {
        doc.setAttribute("data-shell", isAppPath(location.pathname) ? "app" : "public");
    }

    // ---- 1. theme and sidebar before first paint --------------------------
    (function () {
        var stored = store("theme");
        doc.classList.toggle("dark", stored ? stored === "dark" : true);

        var sb = store("flux-sidebar");
        if (sb === null && store("tylix-sidebar") === "1") sb = "collapsed";
        doc.setAttribute("data-sidebar", sb === "collapsed" ? "collapsed" : "expanded");
        markShell();
    })();

    // ---- events -----------------------------------------------------------
    function on(target, type, fn, opts) {
        N.addEventListener.call(target, type, fn, opts);
        return function () {
            N.removeEventListener.call(target, type, fn, opts);
        };
    }
    function emit(name, detail) {
        try {
            W.dispatchEvent(new CustomEvent(name, { detail: detail }));
        } catch (e) {
            /* very old browser */
        }
    }

    // ---- 3. background tabs -------------------------------------------------
    // An interval shorter than HIDDEN_MS (a page polling the API every few
    // seconds) runs at most every HIDDEN_MS while the tab is hidden, then
    // once straight away when it is shown again, so the page you come back
    // to is current. flux.every and the session keep-alive are never slowed.
    var HIDDEN_MS = 60 * 1000;
    var paced = new Map();
    on(document, "visibilitychange", function () {
        if (document.hidden) return;
        paced.forEach(function (t) {
            if (!t.due) return;
            t.due = false;
            t.last = Date.now();
            t.run();
        });
    });
    W.setInterval = function (fn, ms) {
        var args = Array.prototype.slice.call(arguments, 2);
        var t = {
            due: false,
            last: Date.now(),
            run: function () {
                if (typeof fn === "function") fn.apply(W, args);
            },
        };
        var id = N.setInterval(function () {
            if (document.hidden && Number(ms) < HIDDEN_MS && Date.now() - t.last < HIDDEN_MS) {
                t.due = true;
                return;
            }
            t.due = false;
            t.last = Date.now();
            t.run();
        }, ms);
        paced.set(id, t);
        return id;
    };
    W.clearInterval = function (id) {
        paced.delete(id);
        N.clearInterval(id);
    };

    // ---- public helpers for the shell components ---------------------------
    // In-app pages behind this one in this tab, so a page can tell whether
    // Back stays in the app (canGoBack). A full load starts over at 0.
    var depth = 0;

    function navigate(url, opts) {
        var router = W.router;
        if (router && typeof router.navigate === "function") return router.navigate(url, opts || {});
        if (opts && opts.replace) location.replace(url);
        else location.assign(url);
        return Promise.resolve({ status: "reloaded", url: url });
    }

    var flux = (W.__flux = {
        native: N,
        on: on,
        emit: emit,
        isAppPath: isAppPath,
        every: function (ms, fn) {
            var id = N.setInterval(fn, ms);
            return function () {
                N.clearInterval(id);
            };
        },
        later: function (ms, fn) {
            var id = N.setTimeout(fn, ms);
            return function () {
                N.clearTimeout(id);
            };
        },
        canGoBack: function () {
            return depth > 0;
        },
        navigate: function (url) {
            return navigate(url);
        },
        // A full page load: for when the signed-in user changes (Admin →
        // sign in as a user, and back), so the sidebar, top bar and every
        // capability start over as that user.
        hard: function (url) {
            doc.setAttribute("data-navigating", "");
            location.assign(url);
        },
        toast: function () {},
        sidebar: function (state) {
            var next = state || (doc.getAttribute("data-sidebar") === "collapsed" ? "expanded" : "collapsed");
            doc.setAttribute("data-sidebar", next);
            store("flux-sidebar", next);
            emit("flux:sidebar", { state: next });
            return next;
        },
        theme: function (mode) {
            var dark = mode ? mode === "dark" : !doc.classList.contains("dark");
            doc.classList.toggle("dark", dark);
            store("theme", dark ? "dark" : "light");
            emit("flux:theme", { mode: dark ? "dark" : "light" });
            return dark ? "dark" : "light";
        },
    });

    // ---- 2a. first load: splash only on a cold start ----------------------
    try {
        var navEntry = performance.getEntriesByType("navigation")[0];
        var navType = navEntry ? navEntry.type : "navigate";
        var sameOrigin = document.referrer && new URL(document.referrer).origin === location.origin;
        if (sameOrigin && navType !== "reload") doc.setAttribute("data-soft-nav", "");
    } catch (e) {}

    function markReady() {
        doc.setAttribute("data-app-ready", "");
        doc.removeAttribute("data-navigating");
        revealActiveTab();
        N.setTimeout(revealActiveTab, 400);
        // Transitions only after the first paint, so the sidebar width
        // doesn't animate in on load.
        N.setTimeout(function () {
            doc.setAttribute("data-flux-ready", "");
        }, 60);
    }

    // On phones the section sidebar is a sideways strip: bring the current
    // tab into view (horizontally only, the page itself doesn't move).
    function revealActiveTab() {
        if (!W.matchMedia || !matchMedia("(max-width: 1023px)").matches) return;
        var strips = document.querySelectorAll(".app-subnav");
        for (var i = 0; i < strips.length; i++) {
            var strip = strips[i];
            var current = strip.querySelector('[aria-current="page"]');
            if (!current || strip.scrollWidth <= strip.clientWidth) continue;
            var left = current.offsetLeft - (strip.clientWidth - current.offsetWidth) / 2;
            strip.scrollLeft = Math.max(0, left);
        }
    }

    function watchReady() {
        var app = document.getElementById("app");
        if (app && app.firstElementChild) return markReady();
        var mo = new MutationObserver(function () {
            var el = document.getElementById("app");
            if (el && el.firstElementChild) {
                mo.disconnect();
                markReady();
            }
        });
        mo.observe(document.body, { childList: true, subtree: true });
        N.setTimeout(markReady, 15000);
    }
    if (document.readyState === "loading") on(document, "DOMContentLoaded", watchReady);
    else watchReady();

    on(W, "pageshow", function (e) {
        if (e.persisted) markReady();
    });

    // ---- 2b. around client navigation (the Tylix router engine) -------------
    on(W, "tylix:beforenavigate", function (e) {
        if (!e.defaultPrevented) doc.setAttribute("data-navigating", "");
    });
    on(W, "tylix:navigate", function (e) {
        var trigger = e.detail && e.detail.trigger;
        if (trigger === "back-forward") depth = Math.max(0, depth - 1);
        else depth++;
        doc.removeAttribute("data-navigating");
        markShell();
        N.setTimeout(revealActiveTab, 0);
        emit("flux:navigated", { url: location.href, path: location.pathname });
    });
    on(W, "tylix:navigateerror", function () {
        doc.removeAttribute("data-navigating");
    });

    // ---- 5. toasts ---------------------------------------------------------
    var toastHost;
    function toast(opts) {
        if (typeof opts === "string") opts = { title: opts };
        if (!document.body) return function () {};
        if (!toastHost || !toastHost.isConnected) {
            toastHost = document.createElement("div");
            toastHost.setAttribute("aria-live", "polite");
            toastHost.className =
                "fixed z-[80] bottom-4 right-4 left-4 sm:left-auto flex flex-col items-stretch sm:items-end gap-2 pointer-events-none";
            toastHost.style.marginBottom = "env(safe-area-inset-bottom)";
            document.body.appendChild(toastHost);
        }
        if (opts.id) {
            var existing = toastHost.querySelector('[data-toast-id="' + opts.id + '"]');
            if (existing) existing.remove();
        }
        var tone = opts.tone || "neutral";
        var dot = { neutral: "bg-zinc-400", ok: "bg-emerald-500", warn: "bg-amber-400", error: "bg-brand-500" }[tone] || "bg-zinc-400";
        var el = document.createElement("div");
        if (opts.id) el.setAttribute("data-toast-id", opts.id);
        el.setAttribute("role", tone === "error" ? "alert" : "status");
        el.className =
            "pointer-events-auto w-full sm:w-[360px] flex items-start gap-3 rounded-2xl border border-line bg-panel px-4 py-3 shadow-pop animate-flux-sheet";
        var dotEl = document.createElement("span");
        dotEl.className = "mt-1.5 w-2 h-2 shrink-0 rounded-full " + dot;
        var body = document.createElement("div");
        body.className = "min-w-0 flex-1";
        var title = document.createElement("p");
        title.className = "text-sm font-medium text-zinc-900 dark:text-zinc-100";
        title.textContent = opts.title || "";
        body.appendChild(title);
        if (opts.text) {
            var text = document.createElement("p");
            text.className = "text-xs text-zinc-500 mt-0.5";
            text.textContent = opts.text;
            body.appendChild(text);
        }
        el.appendChild(dotEl);
        el.appendChild(body);
        if (opts.action) {
            var btn = document.createElement(opts.action.href ? "a" : "button");
            if (opts.action.href) btn.href = opts.action.href;
            btn.className =
                "shrink-0 self-center rounded-full bg-zinc-900 text-white dark:bg-white dark:text-zinc-900 text-xs font-semibold px-3 py-1.5";
            btn.textContent = opts.action.label;
            if (opts.action.run) on(btn, "click", opts.action.run);
            el.appendChild(btn);
        }
        var close = document.createElement("button");
        close.setAttribute("aria-label", "Dismiss");
        close.className = "shrink-0 -mr-1 w-6 h-6 rounded-full text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100";
        close.innerHTML =
            '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" class="w-4 h-4 mx-auto"><path d="M6 6l8 8M14 6l-8 8" stroke-linecap="round"/></svg>';
        var dismiss = function () {
            el.remove();
        };
        on(close, "click", dismiss);
        el.appendChild(close);
        toastHost.appendChild(el);
        if (opts.timeout !== 0) N.setTimeout(dismiss, opts.timeout || 5000);
        return dismiss;
    }
    flux.toast = toast;

    // A toast handed over by the page before a full navigation (the login
    // page uses it to say a deactivated account was reactivated).
    function showPendingToast() {
        var raw = null;
        try {
            raw = W.sessionStorage.getItem("flux:toast");
            if (raw) W.sessionStorage.removeItem("flux:toast");
        } catch (e) {
            return;
        }
        if (!raw) return;
        try {
            var opts = JSON.parse(raw);
            if (opts && typeof opts.title === "string") {
                toast({ tone: opts.tone, title: opts.title, text: opts.text, timeout: 8000 });
            }
        } catch (e) {}
    }
    if (document.body) showPendingToast();
    else on(document, "DOMContentLoaded", showPendingToast);

    on(W, "offline", function () {
        toast({ id: "net", tone: "warn", title: "You're offline", text: "Changes can't be saved until the connection is back.", timeout: 0 });
    });
    on(W, "online", function () {
        toast({ id: "net", tone: "ok", title: "Back online", timeout: 3000 });
        emit("flux:online", {});
    });

    // ---- keyboard shortcuts -------------------------------------------------
    // g then a letter jumps to a section; [ collapses the sidebar. The
    // command palette (components/CommandPalette.tyx) owns Cmd/Ctrl+K and /.
    var GO = { d: "/dashboard", s: "/servers", w: "/sites", p: "/providers", r: "/registrars", c: "/source-control", t: "/team", ",": "/settings" };
    var pendingG = 0;
    function typing(e) {
        var t = e.target;
        if (!t || !t.tagName) return false;
        var tag = t.tagName;
        return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable;
    }
    on(document, "keydown", function (e) {
        if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || typing(e)) return;
        if (doc.getAttribute("data-shell") !== "app") return;
        var k = e.key;
        if (pendingG && GO[k.toLowerCase()]) {
            e.preventDefault();
            pendingG = 0;
            navigate(GO[k.toLowerCase()]);
            return;
        }
        pendingG = 0;
        if (k === "g") {
            pendingG = 1;
            N.setTimeout(function () {
                pendingG = 0;
            }, 1200);
        } else if (k === "[") {
            e.preventDefault();
            flux.sidebar();
        }
    });

    // ---- 4. sessions and resilient requests ---------------------------------
    if (!N.fetch) return;

    var refreshing = null;
    var signedIn = false;
    var lastRefresh = Date.now();
    var sessionNoticeShown = false;

    // Calls that mean "who are you" and must not loop into a refresh.
    var NO_RETRY = /^\/api\/(auth\/|login$|register$|me$)/;

    function apiPath(input) {
        try {
            var raw = typeof input === "string" ? input : input && input.url ? input.url : String(input);
            var url = new URL(raw, location.href);
            if (url.origin !== location.origin) return null;
            return url.pathname.indexOf("/api/") === 0 ? url.pathname : null;
        } catch (e) {
            return null;
        }
    }

    function methodOf(input, init) {
        var m = (init && init.method) || (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET");
        return String(m || "GET").toUpperCase();
    }

    function refresh() {
        if (!refreshing) {
            refreshing = N.fetch("/api/auth/refresh", {
                method: "POST",
                credentials: "same-origin",
                headers: { Accept: "application/json" },
            })
                .then(function (res) {
                    if (res.ok) lastRefresh = Date.now();
                    return res.ok;
                })
                .catch(function () {
                    return false;
                })
                .then(function (ok) {
                    N.setTimeout(function () {
                        refreshing = null;
                    }, 1000);
                    return ok;
                });
        }
        return refreshing;
    }

    function sessionEnded() {
        if (sessionNoticeShown || !signedIn) return;
        sessionNoticeShown = true;
        var next = encodeURIComponent(location.pathname + location.search);
        toast({
            id: "session",
            tone: "warn",
            title: "Your session ended",
            text: "Sign in again to pick up where you left off.",
            action: { label: "Sign in", href: "/login?next=" + next },
            timeout: 0,
        });
    }

    var RETRY_STATUS = { 502: 1, 503: 1, 504: 1 };
    var RETRY_DELAYS = [400, 1200];

    function wait(ms) {
        return new Promise(function (resolve) {
            N.setTimeout(resolve, ms);
        });
    }

    // GET and HEAD are safe to repeat: retry them through short outages.
    function withRetries(input, init, attempt) {
        return N.fetch(input, init).then(
            function (res) {
                if (RETRY_STATUS[res.status] && attempt < RETRY_DELAYS.length && navigator.onLine !== false) {
                    return wait(RETRY_DELAYS[attempt]).then(function () {
                        return withRetries(input, init, attempt + 1);
                    });
                }
                return res;
            },
            function (err) {
                var aborted = err && err.name === "AbortError";
                if (!aborted && attempt < RETRY_DELAYS.length && navigator.onLine !== false) {
                    return wait(RETRY_DELAYS[attempt]).then(function () {
                        return withRetries(input, init, attempt + 1);
                    });
                }
                throw err;
            }
        );
    }

    W.fetch = function (input, init) {
        var path = apiPath(input);
        if (!path) return N.fetch(input, init);
        var method = methodOf(input, init);
        var idempotent = method === "GET" || method === "HEAD";
        var reusable = !(typeof Request !== "undefined" && input instanceof Request);
        var pending = idempotent && reusable ? withRetries(input, init, 0) : N.fetch(input, init);
        if (NO_RETRY.test(path)) {
            return pending.then(function (res) {
                if (res.ok && path === "/api/me") signedIn = true;
                return res;
            });
        }

        return pending.then(function (res) {
            if (res.status !== 401) {
                if (res.ok) signedIn = true;
                return res;
            }
            if (!reusable) return res;
            return refresh().then(function (ok) {
                if (!ok) {
                    sessionEnded();
                    return res;
                }
                signedIn = true;
                return N.fetch(input, init);
            });
        });
    };

    // Background refresh for pages left open, only while signed in and the
    // tab is visible (a hidden tab refreshes when it comes back).
    var KEEP_ALIVE_MS = 10 * 60 * 1000;
    function keepAlive() {
        if (signedIn && document.visibilityState === "visible" && Date.now() - lastRefresh >= KEEP_ALIVE_MS) {
            refresh();
        }
    }
    N.setInterval(keepAlive, 60 * 1000);
    on(document, "visibilitychange", keepAlive);
})();
