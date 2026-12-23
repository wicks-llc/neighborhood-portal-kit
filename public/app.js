const ASSET_V = new URL(import.meta.url).searchParams.get("v") || "20261220";
const [
  { INTRO_CUE, SENTENCE_CUES, LETTER_EN_PARAS },
  { LANG_META, UI_STRINGS, LETTER_TRANSLATIONS, QA_TRANSLATIONS, SPOTS_TRANSLATIONS }
] = await Promise.all([
  import("/shared/letter-sync.js?v=" + encodeURIComponent(ASSET_V)),
  import("/shared/i18n.js?v=" + encodeURIComponent(ASSET_V))
]);

(function () {
  const CFG = window.SITE_CONFIG || {};
  const MAPLIBRE_V = "6.22.0";
  const EMPTY_LOCAL_STYLE = { version: 8, sources: {}, layers: [] };
  const STORAGE_PREFIX = CFG.storagePrefix || "hoa";
  const DEFAULT_DURATION_SEC = Number(CFG.podcast && CFG.podcast.durationSeconds) || 72;
  const DEFAULT_DURATION_STR = (CFG.podcast && CFG.podcast.duration) || "01:12";
  const SPOT_ORDER = CFG.spotOrder || Object.keys(CFG.spots || {});
  const DEFAULT_SPOT_ID = SPOT_ORDER[0] || "alleys";
  let GEO = window.SITE_GEO || null;
  let maplibregl = null;
  let mapLoadPromise = null;
  let mapInitPromise = null;
  let mapInitializedOnce = false;
  let currentLang = "en";
  let liveTelemetry = null;
  let currentSpot = DEFAULT_SPOT_ID;
  let mapInstance = null;
  let mapMode = "public";
  let activeHomeId = null;
  let dirFilter = "all";
  let publicMarkers = [];
  let directoryMarkers = [];
  let currentBasemap = "streets";
  let currentStyleKey = "";

  function loadStylesheetOnce(href) {
    if (document.querySelector('link[data-maplibre-css="1"]')) return Promise.resolve();
    return new Promise((resolve) => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      link.dataset.maplibreCss = "1";
      link.onload = () => resolve();
      link.onerror = () => resolve();
      document.head.appendChild(link);
      setTimeout(resolve, 2500);
    });
  }

  function loadScriptOnce(src) {
    if (window.SITE_GEO) return Promise.resolve(window.SITE_GEO);
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-site-geo="1"]');
      if (existing) {
        existing.addEventListener("load", () => resolve(window.SITE_GEO), { once: true });
        existing.addEventListener("error", () => reject(new Error("Could not load neighborhood geometry")), { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.dataset.siteGeo = "1";
      script.onload = () => resolve(window.SITE_GEO);
      script.onerror = () => reject(new Error("Could not load neighborhood geometry"));
      document.head.appendChild(script);
    });
  }

  function ensureMapDependencies() {
    if (maplibregl && GEO) return Promise.resolve();
    if (mapLoadPromise) return mapLoadPromise;
    mapLoadPromise = Promise.all([
      loadStylesheetOnce("/shared/maplibre-gl.css?v=" + MAPLIBRE_V),
      loadScriptOnce("/shared/site-geo.js?v=" + ASSET_V),
      import("/shared/maplibre-gl.mjs?v=" + MAPLIBRE_V)
    ]).then(([, geoData, ml]) => {
      GEO = geoData || window.SITE_GEO;
      maplibregl = ml;
      maplibregl.setWorkerUrl("/shared/maplibre-gl-worker.mjs?v=" + MAPLIBRE_V);
    }).catch((err) => {
      mapLoadPromise = null;
      throw err;
    });
    return mapLoadPromise;
  }

  let authState = { authenticated: false, resident: null, household: null, prefs: null };
  let notifConfig = { vapidPublicKey: null, pushSupported: false };
  let directoryHomes = [];
  let selectedPreset = "balanced";

  // -------------------------------------------------------------------------
  // HELPERS
  // -------------------------------------------------------------------------
  async function api(path, opts) {
    const res = await fetch(path, Object.assign({ credentials: "same-origin" }, opts || {}));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Request failed (" + res.status + ")");
    return data;
  }

  const announcer = document.getElementById("sr-announcer");
  function announce(msg) {
    if (!announcer || !msg) return;
    announcer.textContent = "";
    setTimeout(() => { announcer.textContent = msg; }, 25);
  }
  function tr(key) {
    const dict = UI_STRINGS[currentLang] || UI_STRINGS.en;
    return dict[key] !== undefined ? dict[key] : (UI_STRINGS.en[key] || "");
  }

  function showStatus(el, text, kind) {
    if (!el) return;
    el.textContent = text;
    el.className = "status-msg" + (kind === "ok" ? " is-ok" : kind === "err" ? " is-err" : "");
    el.hidden = false;
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  // -------------------------------------------------------------------------
  // THEME SWITCHER (AUTO DEFAULT, LIGHT, DARK)
  // -------------------------------------------------------------------------
  const themeMQ = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
  const themeCycle = document.getElementById("theme-cycle-btn");
  function syncThemeCycleLabel() {
    if (!themeCycle) return;
    const cur = document.documentElement.getAttribute("data-theme-pref") || "auto";
    const label = (document.querySelector('[data-theme-name="' + cur + '"]') || {}).textContent || cur;
    const out = themeCycle.querySelector("[data-theme-current]");
    if (out) out.textContent = label;
  }
  function applyTheme(pref, persist) {
    const valid = pref === "light" || pref === "dark" ? pref : "auto";
    const resolved = valid === "auto" ? (themeMQ && themeMQ.matches ? "dark" : "light") : valid;
    document.documentElement.setAttribute("data-theme-pref", valid);
    document.documentElement.setAttribute("data-theme", resolved);
    if (colorSchemeMeta) colorSchemeMeta.setAttribute("content", valid === "auto" ? "light dark" : resolved);
    document.querySelectorAll("[data-theme-set]").forEach((b) => {
      b.setAttribute("aria-pressed", b.dataset.themeSet === valid ? "true" : "false");
    });
    syncThemeCycleLabel();
    if (persist) {
      try { localStorage.setItem(STORAGE_PREFIX + "_theme", valid); } catch (_) {}
    }
    syncMapBasemap();
  }
  if (themeCycle) {
    const order = ["auto", "light", "dark"];
    themeCycle.addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme-pref") || "auto";
      applyTheme(order[(order.indexOf(cur) + 1) % order.length], true);
    });
    syncThemeCycleLabel();
  }
  document.querySelectorAll("[data-theme-set]").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeSet, true));
  });
  if (themeMQ && themeMQ.addEventListener) {
    themeMQ.addEventListener("change", () => {
      if (document.documentElement.getAttribute("data-theme-pref") === "auto") applyTheme("auto", false);
    });
  }
  applyTheme(document.documentElement.getAttribute("data-theme-pref") || "auto", false);

  const printBtn = document.getElementById("print-sheet-btn");
  if (printBtn) printBtn.addEventListener("click", () => window.print());

  // Copy text to clipboard with execCommand fallback
  function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackCopyText(text));
    }
    return Promise.resolve(fallbackCopyText(text));
  }
  function fallbackCopyText(text) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return Boolean(ok);
    } catch (_) {
      return false;
    }
  }

  // Copy podcast RSS feed URL
  const rssUrl = location.origin + "/podcast.xml";
  const podcastCopyTimers = new WeakMap();
  document.querySelectorAll("[data-copy-rss]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const label = btn.querySelector("span") || btn;
      const inAlerts = Boolean(btn.closest(".alerts-layout"));
      const noteEl = document.getElementById(inAlerts ? "alerts-podcast-note" : "podcast-copy-note");
      copyTextToClipboard(rssUrl).then((ok) => {
        if (!ok) {
          prompt("Copy podcast feed link:", rssUrl);
          return;
        }
        label.textContent = tr("rssCopied");
        announce(tr("rssCopiedHint"));
        if (noteEl) {
          noteEl.textContent = tr("rssCopiedHint");
          noteEl.hidden = false;
        }
        clearTimeout(podcastCopyTimers.get(btn));
        podcastCopyTimers.set(btn, setTimeout(() => {
          label.textContent = inAlerts ? tr("copyRssFeed") : tr("copyRss");
        }, 2400));
      });
    });
  });

  // -------------------------------------------------------------------------
  // TABS & KEYBOARD ROVING NAVIGATION (WAI-ARIA APG)
  // -------------------------------------------------------------------------
  const tabs = Array.from(document.querySelectorAll("[data-tab]"));
  const panels = Array.from(document.querySelectorAll("[data-panel]"));
  let currentTab = "season";
  function showTab(id, pushHash, focusTab) {
    if (id === "admin" && (!authState.authenticated || (authState.resident.role !== "admin" && authState.resident.role !== "board"))) {
      id = "season";
    }
    currentTab = id;
    tabs.forEach((t) => {
      const active = t.dataset.tab === id;
      t.setAttribute("aria-selected", active ? "true" : "false");
      t.setAttribute("tabindex", active ? "0" : "-1");
      if (active && focusTab) t.focus();
    });
    panels.forEach((p) => { p.hidden = p.dataset.panel !== id; });
    if (pushHash && history.replaceState) history.replaceState(null, "", "#" + id);
    if (id === "map") {
      initMapIfNeeded();
      setTimeout(() => { if (mapInstance) mapInstance.resize(); }, 60);
    }
    if (id === "admin") loadAdminOverview();
    if (typeof updatePlayerFloat === "function") updatePlayerFloat();
  }
  tabs.forEach((t) => {
    t.addEventListener("click", () => showTab(t.dataset.tab, true, false));
    t.addEventListener("keydown", (e) => {
      const visible = tabs.filter((x) => !x.hidden);
      const idx = visible.indexOf(t);
      if (idx === -1) return;
      let next = null;
      if (e.key === "ArrowRight") next = visible[(idx + 1) % visible.length];
      else if (e.key === "ArrowLeft") next = visible[(idx - 1 + visible.length) % visible.length];
      else if (e.key === "Home") next = visible[0];
      else if (e.key === "End") next = visible[visible.length - 1];
      if (next) {
        e.preventDefault();
        showTab(next.dataset.tab, true, true);
      }
    });
  });

  // Event delegation so translated buttons in Q&A cards work seamlessly
  document.addEventListener("click", (e) => {
    const navEl = e.target.closest("[data-nav]");
    if (navEl) {
      e.preventDefault();
      showTab(navEl.dataset.nav, true, false);
      window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
      return;
    }
    const dirBtn = e.target.closest("#open-dir-from-faq, [data-open-dir]");
    if (dirBtn) {
      showTab("map", true, false);
      setMapMode("directory");
      window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
      return;
    }
    const copyBtn = e.target.closest("[data-copy-text]");
    if (copyBtn) {
      const txt = copyBtn.getAttribute("data-copy-text") || "";
      if (!txt) return;
      const done = () => {
        copyBtn.textContent = tr("copiedMailAddr") || "Address copied";
        announce(tr("copiedMailAddr") || "Address copied");
        setTimeout(() => { copyBtn.textContent = tr("copyMailAddr") || "Copy mailing address"; }, 2200);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(done).catch(() => { prompt("Copy mailing address:", txt); });
      } else {
        prompt("Copy mailing address:", txt);
      }
      return;
    }
    const saveContactsBtn = e.target.closest("[data-save-contacts]");
    if (saveContactsBtn) {
      const count = saveContactsBtn.getAttribute("data-contacts-count") || "";
      const fileName = saveContactsBtn.getAttribute("data-contacts-file") || "contacts.vcf";
      const msg = (tr("contactsSavedNote") || "Downloaded {file}. Open it to add all {count} contacts at once.")
        .replace("{file}", fileName)
        .replace("{count}", count);
      announce(msg);
      const noteEl = document.getElementById("contacts-status-note");
      if (noteEl) {
        noteEl.textContent = msg;
        noteEl.className = "status-msg is-ok";
        noteEl.hidden = false;
      }
      return;
    }
    const icsBtn = e.target.closest("[data-ics]");
    if (icsBtn) {
      const ev = EV[icsBtn.dataset.ics];
      if (!ev) return;
      const tzid = CFG.timezone || "America/New_York";
      const fileName = icsBtn.dataset.ics + ".ics";
      const ics = ["BEGIN:VCALENDAR","VERSION:2.0","BEGIN:VEVENT","DTSTART;TZID="+tzid+":"+ev.s,"DTEND;TZID="+tzid+":"+ev.e,"SUMMARY:"+ev.t,"LOCATION:"+ev.l,"DESCRIPTION:"+ev.d,"END:VEVENT","END:VCALENDAR"].join("\r\n");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar;charset=utf-8" }));
      a.download = fileName;
      a.click();
      icsBtn.textContent = tr("addedToCal");
      announce(tr("addedToCal"));
      setTimeout(() => { icsBtn.textContent = tr("addToCal"); }, 1800);
      const noteEl = document.getElementById("cal-status-note");
      if (noteEl) {
        const gcalUrl =
          "https://calendar.google.com/calendar/render?action=TEMPLATE" +
          "&text=" + encodeURIComponent(ev.t || "") +
          "&dates=" + encodeURIComponent((ev.s || "") + "/" + (ev.e || "")) +
          "&ctz=" + encodeURIComponent(tzid) +
          "&details=" + encodeURIComponent(ev.d || "") +
          "&location=" + encodeURIComponent(ev.l || "");
        const baseMsg = (tr("calSavedNote") || "Saved {file}. Open it to add to your calendar, or use ").replace("{file}", fileName);
        noteEl.textContent = "";
        noteEl.className = "status-msg is-ok";
        noteEl.appendChild(document.createTextNode(baseMsg));
        const gLink = document.createElement("a");
        gLink.href = gcalUrl;
        gLink.rel = "noopener";
        if (!isCoarsePointer()) gLink.target = "_blank";
        gLink.textContent = tr("googleCalLink") || "Google Calendar ↗";
        noteEl.appendChild(gLink);
        noteEl.hidden = false;
      }
    }
  });

  // On touch phones/tablets, open external web links (not PDFs) in the same tab so the
  // browser Back button and edge-swipe always return directly to this neighborhood site.
  function isCoarsePointer() {
    return Boolean(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  }
  function normalizeExternalLinksForTouch(root) {
    if (!isCoarsePointer()) return;
    (root || document).querySelectorAll('a[target="_blank"]').forEach((a) => {
      const href = a.getAttribute("href") || "";
      if (/\.pdf(?:$|\?)/i.test(href)) return;
      a.removeAttribute("target");
    });
  }
  normalizeExternalLinksForTouch(document);

  // -------------------------------------------------------------------------
  // AUDIO PLAYER + SINGLE FLOATING BAR + SYNCED READ-ALONG + RELIABLE FOLLOW
  // -------------------------------------------------------------------------
  const audio = document.getElementById("letter-audio");
  const playerEl = document.getElementById("audio-player");
  const listenSlotEl = document.getElementById("listen-slot");
  const audioDockEl = document.getElementById("audio-dock-wrap");
  const playBtn = document.getElementById("play-toggle");
  const playIco = document.getElementById("play-ico");
  const playLbl = document.getElementById("play-label");
  const clk = document.getElementById("audio-clock");
  const bar = document.getElementById("audio-bar");
  const fill = document.getElementById("audio-fill");
  const speedBtn = document.getElementById("speed-btn");
  const SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75];
  let speedIdx = 0;
  function getPlaybackSpeed() { return SPEEDS[speedIdx] || 1; }
  const introCueEl = document.getElementById("audio-intro-cue");
  const letterBodyEl = document.getElementById("letter-body");
  const followBtn = document.getElementById("follow-toggle");
  const dismissPlayerBtn = document.getElementById("player-dismiss-btn");
  const siteHeaderEl = document.getElementById("site-header");
  const mainNavWrapEl = document.querySelector(".main-nav-wrap");

  const prefersReducedMotion = () => Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const fmt = (s) => (isFinite(s) ? Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0") : DEFAULT_DURATION_STR);

  let followEnabled = false;
  let floatArmed = false;
  let playerFloatMode = "inline"; // "inline" | "fixed" | "sticky"
  let floatRafId = null;
  let followGraceUntil = 0;
  let lastWordScrollAt = 0;
  let touchStartY = null;
  let touchInPlayer = false;
  let pointerOnScrollbar = false;
  let activeSentId = null;
  let rafId = null;
  let raWordNodes = [];
  let raSentNodes = [];

  function syncFollowButton() {
    if (!followBtn) return;
    followBtn.setAttribute("aria-pressed", followEnabled ? "true" : "false");
    followBtn.textContent = followEnabled ? tr("followOn") : tr("followOff");
  }

  function getStickyHeaderBottom() {
    if (!siteHeaderEl) return 0;
    const pos = getComputedStyle(siteHeaderEl).position;
    if (pos !== "sticky" && pos !== "fixed") return 0;
    return Math.max(0, Math.round(siteHeaderEl.getBoundingClientRect().bottom));
  }

  function getDockTop() {
    return getStickyHeaderBottom() + 8;
  }

  function getBottomChromeHeight() {
    if (!mainNavWrapEl) return 0;
    const pos = getComputedStyle(mainNavWrapEl).position;
    if (pos !== "fixed" && pos !== "sticky") return 0;
    return Math.max(0, Math.round(mainNavWrapEl.getBoundingClientRect().height));
  }

  function reparentPlayer(targetParent) {
    if (!playerEl || !targetParent || playerEl.parentNode === targetParent) return;
    const activeEl = document.activeElement;
    const hadFocus = Boolean(activeEl && playerEl.contains(activeEl));
    targetParent.appendChild(playerEl);
    if (hadFocus && typeof activeEl.focus === "function") {
      try { activeEl.focus({ preventScroll: true }); } catch (_) {}
    }
  }

  function updatePlayerFloat() {
    floatRafId = null;
    if (!playerEl || !listenSlotEl || !audioDockEl) return;
    const isPlaying = Boolean(audio && !audio.paused && !audio.ended);
    const dockTop = getDockTop();
    let nextMode = "inline";

    if (floatArmed) {
      if (currentTab !== "season") {
        nextMode = "sticky";
      } else {
        const slotRect = listenSlotEl.getBoundingClientRect();
        if (slotRect.width > 0 && slotRect.top <= dockTop) {
          nextMode = "fixed";
        }
      }
    }

    if (nextMode === "inline") {
      reparentPlayer(listenSlotEl);
      listenSlotEl.style.minHeight = "";
      audioDockEl.hidden = true;
      audioDockEl.classList.remove("is-fixed", "is-sticky-band");
      audioDockEl.style.top = "";
      audioDockEl.style.left = "";
      audioDockEl.style.width = "";
      playerEl.classList.remove("is-floating");
      if (!isPlaying) floatArmed = false;
    } else if (nextMode === "fixed") {
      const prevH = Math.ceil(playerEl.getBoundingClientRect().height);
      if (prevH > 0) listenSlotEl.style.minHeight = prevH + "px";
      const slotRect = listenSlotEl.getBoundingClientRect();
      const maxW = Math.max(240, window.innerWidth - 20);
      const w = Math.min(Math.round(slotRect.width), maxW);
      const left = Math.max(10, Math.min(Math.round(slotRect.left), window.innerWidth - w - 10));
      reparentPlayer(audioDockEl);
      audioDockEl.hidden = false;
      audioDockEl.classList.add("is-fixed");
      audioDockEl.classList.remove("is-sticky-band");
      audioDockEl.style.top = dockTop + "px";
      audioDockEl.style.left = left + "px";
      audioDockEl.style.width = w + "px";
      playerEl.classList.add("is-floating");
      const floatedH = Math.ceil(playerEl.getBoundingClientRect().height);
      if (floatedH > 0) listenSlotEl.style.minHeight = floatedH + "px";
    } else {
      reparentPlayer(audioDockEl);
      listenSlotEl.style.minHeight = "";
      audioDockEl.hidden = false;
      audioDockEl.classList.add("is-sticky-band");
      audioDockEl.classList.remove("is-fixed");
      audioDockEl.style.top = dockTop + "px";
      audioDockEl.style.left = "";
      audioDockEl.style.width = "";
      playerEl.classList.add("is-floating");
    }

    playerFloatMode = nextMode;
    const isActivePlayer = isPlaying || playerFloatMode !== "inline";
    playerEl.classList.toggle("is-active", isActivePlayer);
    if (followBtn) {
      followBtn.hidden = !isActivePlayer;
    }
    if (dismissPlayerBtn) {
      dismissPlayerBtn.hidden = !(playerFloatMode !== "inline" && !isPlaying);
    }
  }

  function scheduleFloatSync() {
    if (floatRafId !== null) return;
    floatRafId = requestAnimationFrame(updatePlayerFloat);
  }

  function syncAudioNoteCopy() {
    const audioNoteEl = document.getElementById("audio-meta-note");
    if (!audioNoteEl) return;
    const isPlaying = Boolean(audio && !audio.paused && !audio.ended);
    if (currentLang === "en") {
      audioNoteEl.textContent = isPlaying ? tr("audioNotePlaying") : tr("audioNoteEn");
    } else {
      audioNoteEl.textContent = tr("audioNoteTranslated");
    }
  }

  syncFollowButton();

  function buildSyncedLetter(lang) {
    if (!letterBodyEl) return;
    raWordNodes = [];
    raSentNodes = [];
    activeSentId = null;
    letterBodyEl.innerHTML = "";

    if (lang === "en" || !LETTER_TRANSLATIONS[lang]) {
      LETTER_EN_PARAS.forEach((para) => {
        const p = document.createElement("p");
        if (para.sig) p.className = "letter-sig";
        para.sents.forEach((sent, sIdx) => {
          if (sIdx > 0) p.appendChild(document.createTextNode(" "));
          const sSpan = document.createElement("span");
          sSpan.dataset.sid = sent.id;
          if (sent.s !== null && sent.s !== undefined) {
            sSpan.className = "ra-sent";
            sSpan.dataset.s = String(sent.s);
            sSpan.dataset.e = String(sent.e);
            raSentNodes.push({ id: sent.id, s: sent.s, e: sent.e, el: sSpan });
          }
          if (sent.html) {
            sSpan.innerHTML = sent.html;
          } else {
            // Group consecutive words sharing the same link href or bold styling into a single
            // semantic <a> or <strong> element so multi-word links keep one continuous underline,
            // one tap target, and one visited/focus state while preserving word-level highlighting.
            const words = sent.w || [];
            let i = 0;
            while (i < words.length) {
              if (i > 0) sSpan.appendChild(document.createTextNode(" "));
              const w = words[i];
              const f = w.f || {};

              if (f.href) {
                const href = f.href;
                const ext = Boolean(f.ext);
                const a = document.createElement("a");
                a.href = href;
                if (ext) { a.target = "_blank"; a.rel = "noopener"; }
                let trailingPunct = "";
                let j = i;
                while (j < words.length) {
                  const cw = words[j];
                  const cf = cw.f || {};
                  if (cf.href !== href || Boolean(cf.ext) !== ext) break;
                  if (j > i) a.appendChild(document.createTextNode(" "));
                  const wSpan = document.createElement("span");
                  if (cw.s !== undefined) {
                    wSpan.className = "ra-word";
                    wSpan.dataset.s = String(cw.s);
                    wSpan.dataset.e = String(cw.e);
                    raWordNodes.push({ s: cw.s, e: cw.e, el: wSpan, sid: sent.id });
                  }
                  wSpan.textContent = cw.t;
                  a.appendChild(wSpan);
                  j++;
                  if (cf.punctAfter) {
                    trailingPunct = cf.punctAfter;
                    break;
                  }
                }
                sSpan.appendChild(a);
                if (trailingPunct) sSpan.appendChild(document.createTextNode(trailingPunct));
                i = j;
              } else if (f.b) {
                const strong = document.createElement("strong");
                let trailingPunct = "";
                let j = i;
                while (j < words.length) {
                  const cw = words[j];
                  const cf = cw.f || {};
                  if (cf.href || !cf.b) break;
                  if (j > i) strong.appendChild(document.createTextNode(" "));
                  const wSpan = document.createElement("span");
                  if (cw.s !== undefined) {
                    wSpan.className = "ra-word";
                    wSpan.dataset.s = String(cw.s);
                    wSpan.dataset.e = String(cw.e);
                    raWordNodes.push({ s: cw.s, e: cw.e, el: wSpan, sid: sent.id });
                  }
                  wSpan.textContent = cw.t;
                  strong.appendChild(wSpan);
                  j++;
                  if (cf.punctAfter) {
                    trailingPunct = cf.punctAfter;
                    break;
                  }
                }
                sSpan.appendChild(strong);
                if (trailingPunct) sSpan.appendChild(document.createTextNode(trailingPunct));
                i = j;
              } else {
                const wSpan = document.createElement("span");
                if (w.s !== undefined) {
                  wSpan.className = "ra-word";
                  wSpan.dataset.s = String(w.s);
                  wSpan.dataset.e = String(w.e);
                  raWordNodes.push({ s: w.s, e: w.e, el: wSpan, sid: sent.id });
                }
                wSpan.textContent = w.t;
                sSpan.appendChild(wSpan);
                if (f.punctAfter) sSpan.appendChild(document.createTextNode(f.punctAfter));
                i++;
              }
            }
          }
          p.appendChild(sSpan);
        });
        letterBodyEl.appendChild(p);
      });
    } else {
      const paras = LETTER_TRANSLATIONS[lang];
      paras.forEach((para) => {
        const p = document.createElement("p");
        if (para.sig) p.className = "letter-sig";
        para.segs.forEach((seg, sIdx) => {
          if (sIdx > 0) p.appendChild(document.createTextNode(" "));
          const sSpan = document.createElement("span");
          sSpan.dataset.sid = seg.id;
          sSpan.innerHTML = seg.html;
          const cue = SENTENCE_CUES[seg.id];
          if (cue) {
            sSpan.className = "ra-sent";
            sSpan.dataset.s = String(cue[0]);
            sSpan.dataset.e = String(cue[1]);
            raSentNodes.push({ id: seg.id, s: cue[0], e: cue[1], el: sSpan });
          }
          p.appendChild(sSpan);
        });
        letterBodyEl.appendChild(p);
      });
    }
    syncReadAlong(audio ? (audio.currentTime || 0) : 0, false);
    normalizeExternalLinksForTouch(letterBodyEl);
  }

  function seekToTimestamp(sec) {
    if (!isFinite(sec) || !audio) return;
    if (followEnabled) followGraceUntil = performance.now() + 600;
    const target = Math.max(0, sec + 0.01);
    const startPlay = () => {
      audio.currentTime = target;
      audio.playbackRate = getPlaybackSpeed();
      if (audio.paused) {
        audio.play().catch(() => {});
      }
      renderClock();
      syncReadAlong(target, false);
      if (followEnabled) {
        const el = findScrollTargetForTime(target);
        if (el) scrollIntoReadingBand(el, true);
      }
    };
    if (audio.readyState >= 1) startPlay();
    else {
      audio.addEventListener("loadedmetadata", startPlay, { once: true });
      audio.load();
    }
  }

  if (letterBodyEl) {
    // Only allow tap-to-jump while audio is already playing so resting a thumb or scrolling
    // on mobile/tablet never ambushes a reader with sudden audio playback.
    letterBodyEl.addEventListener("click", (e) => {
      if (!audio || audio.paused) return;
      if (e.target.closest("a")) return;
      const wordEl = e.target.closest(".ra-word");
      const sentEl = e.target.closest(".ra-sent");
      const targetEl = wordEl || sentEl;
      if (!targetEl || targetEl.dataset.s === undefined) return;
      seekToTimestamp(parseFloat(targetEl.dataset.s));
    });
    letterBodyEl.addEventListener("keydown", (e) => {
      if (!audio || audio.paused) return;
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target.closest("a")) return;
      const sentEl = e.target.closest(".ra-sent");
      if (!sentEl || sentEl.dataset.s === undefined) return;
      e.preventDefault();
      seekToTimestamp(parseFloat(sentEl.dataset.s));
    });
  }

  function isInIntroCue(t) {
    return Boolean(INTRO_CUE && INTRO_CUE.end > INTRO_CUE.start && t >= INTRO_CUE.start && t <= INTRO_CUE.end);
  }

  function findMatchedSentence(t) {
    if (!raSentNodes.length) return null;
    let direct = null;
    for (let i = 0; i < raSentNodes.length; i++) {
      const s = raSentNodes[i];
      if (t >= s.s - 0.08 && t <= s.e + 0.12) {
        direct = s;
      }
    }
    if (direct) return direct;
    if (isInIntroCue(t)) return null;
    // Bridge natural pauses between sentences/paragraphs (<= 2s) so highlight and follow stay steady.
    for (let i = 0; i < raSentNodes.length - 1; i++) {
      const prev = raSentNodes[i];
      const next = raSentNodes[i + 1];
      const gap = next.s - prev.e;
      if (t > prev.e && t < next.s && gap > 0 && gap <= 2.0) {
        return prev;
      }
    }
    return null;
  }

  function findScrollTargetForTime(t) {
    const matched = findMatchedSentence(t);
    if (matched) return matched.el;
    if (!raSentNodes.length) return letterBodyEl;
    if (isInIntroCue(t) || t < raSentNodes[0].s) {
      if (introCueEl && !introCueEl.hidden) return introCueEl;
      return raSentNodes[0].el;
    }
    for (let i = 0; i < raSentNodes.length; i++) {
      if (t < raSentNodes[i].s) return raSentNodes[i].el;
    }
    return raSentNodes[raSentNodes.length - 1].el;
  }

  function getTopObstructionHeight() {
    const headerBottom = getStickyHeaderBottom();
    if (!playerEl) return headerBottom;
    if (playerFloatMode !== "inline") {
      const pRect = playerEl.getBoundingClientRect();
      if (pRect.height > 0 && pRect.bottom > headerBottom) {
        return Math.ceil(pRect.bottom);
      }
    } else if (floatArmed) {
      const pH = Math.ceil(playerEl.getBoundingClientRect().height);
      if (pH > 0) return getDockTop() + pH;
    }
    return headerBottom;
  }

  function scrollIntoReadingBand(el, force) {
    if (!el || !followEnabled) return;
    const seasonPanel = document.getElementById("panel-season");
    if (seasonPanel && seasonPanel.hidden) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const topChrome = getTopObstructionHeight();
    const bottomChrome = getBottomChromeHeight();
    const viewH = window.innerHeight;
    const safeTop = topChrome + 20;
    const safeBottom = Math.max(safeTop + 72, viewH - bottomChrome - 24);
    const bandH = safeBottom - safeTop;
    const bandTop = safeTop + Math.min(36, bandH * 0.1);
    const bandBottom = safeTop + bandH * 0.74;

    if (!force && rect.top >= bandTop && rect.bottom <= bandBottom) return;
    const desiredTop = safeTop + Math.min(72, bandH * 0.22);
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - viewH);
    const targetY = Math.max(0, Math.min(maxScroll, window.scrollY + rect.top - desiredTop));
    if (Math.abs(targetY - window.scrollY) < 4) return;
    window.scrollTo({ top: targetY, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }

  // Surrender follow cleanly on deliberate user scroll gestures without false detaches from
  // smooth scrolling, layout shifts, or residual trackpad momentum.
  function disableFollowFromUserScroll() {
    if (!followEnabled) return;
    if (performance.now() < followGraceUntil) return;
    followEnabled = false;
    syncFollowButton();
  }

  window.addEventListener("wheel", (e) => {
    if (!followEnabled) return;
    if (Math.abs(e.deltaY) < 8) return;
    disableFollowFromUserScroll();
  }, { passive: true });

  window.addEventListener("touchstart", (e) => {
    if (e.touches && e.touches.length === 1) {
      touchStartY = e.touches[0].clientY;
      touchInPlayer = Boolean(playerEl && e.target && playerEl.contains(e.target));
    } else {
      touchStartY = null;
      touchInPlayer = false;
    }
  }, { passive: true });

  window.addEventListener("touchmove", (e) => {
    if (!followEnabled || touchStartY === null || touchInPlayer || !e.touches || !e.touches.length) return;
    if (Math.abs(e.touches[0].clientY - touchStartY) >= 18) {
      disableFollowFromUserScroll();
      touchStartY = null;
    }
  }, { passive: true });

  window.addEventListener("touchend", () => { touchStartY = null; touchInPlayer = false; }, { passive: true });
  window.addEventListener("touchcancel", () => { touchStartY = null; touchInPlayer = false; }, { passive: true });

  window.addEventListener("pointerdown", (e) => {
    pointerOnScrollbar = Boolean(e.pointerType === "mouse" && e.clientX >= document.documentElement.clientWidth - 20);
  }, { passive: true });
  window.addEventListener("pointerup", () => { pointerOnScrollbar = false; }, { passive: true });
  window.addEventListener("pointercancel", () => { pointerOnScrollbar = false; }, { passive: true });

  window.addEventListener("keydown", (e) => {
    if (!followEnabled) return;
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown" && e.key !== "PageUp" && e.key !== "PageDown" && e.key !== "Home" && e.key !== "End" && e.key !== " ") return;
    const t = e.target;
    if (t && typeof t.closest === "function" && t.closest('button, a, input, textarea, select, [role="slider"], [role="tab"], [role="menuitemradio"]')) {
      return;
    }
    disableFollowFromUserScroll();
  });

  window.addEventListener("scroll", () => {
    scheduleFloatSync();
    if (pointerOnScrollbar && followEnabled) {
      disableFollowFromUserScroll();
    }
  }, { passive: true });
  window.addEventListener("resize", scheduleFloatSync, { passive: true });

  if (followBtn) {
    followBtn.addEventListener("click", () => {
      followEnabled = !followEnabled;
      syncFollowButton();
      if (followEnabled) {
        followGraceUntil = performance.now() + 600;
        if (currentTab !== "season") {
          showTab("season", true, false);
        }
        const curT = audio ? (audio.currentTime || 0) : 0;
        if (audio && (!audio.paused || (curT > 0 && !audio.ended))) {
          const targetEl = findScrollTargetForTime(curT);
          if (targetEl) {
            requestAnimationFrame(() => scrollIntoReadingBand(targetEl, true));
          }
        }
      }
    });
  }

  if (dismissPlayerBtn) {
    dismissPlayerBtn.addEventListener("click", () => {
      floatArmed = false;
      updatePlayerFloat();
    });
  }

  function syncReadAlong(t, allowScroll) {
    const isActivelyPlaying = Boolean(audio && !audio.paused && !audio.ended);
    if (letterBodyEl) letterBodyEl.classList.toggle("is-playing", isActivelyPlaying);

    // Intro cue banner during intro while actively playing
    if (introCueEl) {
      if (isActivelyPlaying && isInIntroCue(t)) {
        introCueEl.textContent = INTRO_CUE.text[currentLang] || INTRO_CUE.text.en;
        introCueEl.hidden = false;
      } else {
        introCueEl.hidden = true;
      }
    }

    // Find active sentence only while actively playing (pausing clears frozen highlights)
    const matchedSent = isActivelyPlaying ? findMatchedSentence(t) : null;

    const prevSentId = activeSentId;
    activeSentId = matchedSent ? matchedSent.id : null;
    raSentNodes.forEach((s) => {
      s.el.classList.toggle("is-active", s.id === activeSentId);
      if (isActivelyPlaying) s.el.tabIndex = 0;
      else s.el.removeAttribute("tabindex");
    });

    // Word-level highlighting in English (only while actively playing)
    let activeWordEl = null;
    if (currentLang === "en" && isActivelyPlaying) {
      for (let i = 0; i < raWordNodes.length; i++) {
        const w = raWordNodes[i];
        const isNow = t >= w.s - 0.04 && t <= w.e + 0.06;
        const isPast = t > w.e + 0.06;
        w.el.classList.toggle("is-now", isNow);
        w.el.classList.toggle("is-past", isPast && w.sid === activeSentId);
        if (isNow) activeWordEl = w.el;
      }
    } else if (raWordNodes.length) {
      raWordNodes.forEach((w) => {
        w.el.classList.remove("is-now", "is-past");
      });
    }

    // Auto-scroll when Follow text is explicitly turned on
    if (allowScroll && isActivelyPlaying && followEnabled) {
      if (matchedSent && activeSentId !== prevSentId) {
        scrollIntoReadingBand(matchedSent.el, false);
        lastWordScrollAt = performance.now();
      } else if (activeWordEl && performance.now() - lastWordScrollAt >= 450) {
        scrollIntoReadingBand(activeWordEl, false);
        lastWordScrollAt = performance.now();
      }
    }
  }

  function startRafSync() {
    if (rafId !== null) return;
    const tick = () => {
      if (audio.paused) { rafId = null; return; }
      const t = audio.currentTime || 0;
      if (isFinite(audio.duration) && audio.duration > 0) {
        fill.style.width = ((t / audio.duration) * 100).toFixed(2) + "%";
      }
      renderClock();
      syncReadAlong(t, true);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function renderClock() {
    if (!audio || !clk) return;
    const rawDur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : DEFAULT_DURATION_SEC;
    const rawCur = audio.currentTime || 0;
    const dur = fmt(rawDur);
    const cur = fmt(rawCur);
    const clockStr = cur + " / " + dur;
    clk.textContent = clockStr;
    if (bar) {
      bar.setAttribute("aria-valuemax", String(Math.round(rawDur)));
      bar.setAttribute("aria-valuenow", String(Math.round(rawCur)));
      bar.setAttribute("aria-valuetext", cur + " of " + dur);
    }
  }
  if (audio && playBtn && bar) {
    audio.addEventListener("loadedmetadata", renderClock);
    audio.addEventListener("play", () => {
      floatArmed = true;
      playIco.setAttribute("href", "#ico-pause");
      playLbl.textContent = tr("pause");
      playBtn.classList.add("is-playing");
      syncAudioNoteCopy();
      updatePlayerFloat();
      startRafSync();
      if (followEnabled) {
        followGraceUntil = performance.now() + 600;
        const targetEl = findScrollTargetForTime(audio.currentTime || 0);
        if (targetEl) scrollIntoReadingBand(targetEl, false);
      }
    });
    audio.addEventListener("pause", () => {
      playIco.setAttribute("href", "#ico-play");
      if (!audio.ended) playLbl.textContent = tr("listen");
      playBtn.classList.remove("is-playing");
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      syncAudioNoteCopy();
      updatePlayerFloat();
      syncReadAlong(audio.currentTime || 0, false);
    });
    audio.addEventListener("timeupdate", () => {
      if (isFinite(audio.duration) && audio.duration > 0) {
        fill.style.width = ((audio.currentTime / audio.duration) * 100).toFixed(2) + "%";
      }
      renderClock();
      syncReadAlong(audio.currentTime || 0, !audio.paused);
    });
    audio.addEventListener("seeked", () => {
      renderClock();
      syncReadAlong(audio.currentTime || 0, false);
      if (followEnabled && !audio.paused) {
        const targetEl = findScrollTargetForTime(audio.currentTime || 0);
        if (targetEl) scrollIntoReadingBand(targetEl, true);
      }
    });
    audio.addEventListener("ended", () => {
      playIco.setAttribute("href", "#ico-play");
      playLbl.textContent = tr("replay");
      playBtn.classList.remove("is-playing");
      fill.style.width = "100%";
      syncAudioNoteCopy();
      updatePlayerFloat();
      syncReadAlong(audio.duration || DEFAULT_DURATION_SEC, false);
    });
    playBtn.addEventListener("click", () => {
      if (audio.paused) {
        audio.playbackRate = getPlaybackSpeed();
        if (audio.ended) audio.currentTime = 0;
        audio.play().catch(() => {});
      } else {
        audio.pause();
      }
    });
    if (speedBtn) {
      speedBtn.addEventListener("click", () => {
        speedIdx = (speedIdx + 1) % SPEEDS.length;
        const rate = getPlaybackSpeed();
        audio.playbackRate = rate;
        speedBtn.textContent = rate + "x";
        speedBtn.setAttribute("aria-label", "Playback speed: " + rate + "x. Tap to change.");
        announce("Playback speed " + rate + "x");
      });
    }
    bar.addEventListener("click", (e) => {
      const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : DEFAULT_DURATION_SEC;
      const rect = bar.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      seekToTimestamp(pct * dur);
    });
    bar.addEventListener("keydown", (e) => {
      const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : DEFAULT_DURATION_SEC;
      let next = null;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") next = Math.min(dur, (audio.currentTime || 0) + 5);
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = Math.max(0, (audio.currentTime || 0) - 5);
      else if (e.key === "PageUp") next = Math.min(dur, (audio.currentTime || 0) + 15);
      else if (e.key === "PageDown") next = Math.max(0, (audio.currentTime || 0) - 15);
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = dur;
      if (next !== null) {
        e.preventDefault();
        if (followEnabled) followGraceUntil = performance.now() + 600;
        audio.currentTime = next;
        renderClock();
        syncReadAlong(next, false);
        if (followEnabled && !audio.paused) {
          const targetEl = findScrollTargetForTime(next);
          if (targetEl) scrollIntoReadingBand(targetEl, true);
        }
      }
    });
  }

  // -------------------------------------------------------------------------
  // CALENDAR ICS DATA (HANDLED VIA DOCUMENT EVENT DELEGATION ABOVE)
  // -------------------------------------------------------------------------
  const EV = CFG.calendarEvents || {};

  // -------------------------------------------------------------------------
  // ANSWERS SEARCH & ACCESSIBILITY
  // -------------------------------------------------------------------------
  const qInput = document.getElementById("q-search");
  const qItems = document.querySelectorAll(".qa-item");
  const noMatch = document.getElementById("no-match");
  qInput.addEventListener("input", () => {
    const q = qInput.value.trim().toLowerCase();
    let shown = 0;
    qItems.forEach((el) => {
      const match = !q || el.textContent.toLowerCase().includes(q);
      el.hidden = !match;
      if (match && q) el.open = true;
      if (match) shown++;
    });
    noMatch.hidden = shown > 0;
  });
  const expandBtn = document.getElementById("expand-toggle");
  let allExpanded = false;
  expandBtn.addEventListener("click", () => {
    allExpanded = !allExpanded;
    qItems.forEach((el) => { if (!el.hidden) el.open = allExpanded; });
    expandBtn.textContent = allExpanded ? tr("collapseAll") : tr("expandAll");
  });
  const szBtn = document.getElementById("size-toggle");
  const headerSizeBtn = document.getElementById("header-size-btn");
  function syncTextSizeUi() {
    const big = document.documentElement.getAttribute("data-size") === "large";
    if (szBtn) {
      szBtn.setAttribute("aria-pressed", big ? "true" : "false");
      szBtn.textContent = big ? tr("normalText") : tr("largerText");
    }
    if (headerSizeBtn) {
      headerSizeBtn.setAttribute("aria-pressed", big ? "true" : "false");
      const glyph = document.getElementById("header-size-glyph");
      const sr = document.getElementById("header-size-sr");
      if (glyph) glyph.textContent = big ? "A−" : "A+";
      if (sr) sr.textContent = big ? (tr("normalText") || "Normal text") : (tr("largerText") || "Larger text");
    }
  }
  function toggleTextSize() {
    const big = document.documentElement.getAttribute("data-size") !== "large";
    document.documentElement.setAttribute("data-size", big ? "large" : "normal");
    try { localStorage.setItem(STORAGE_PREFIX + "_size", big ? "large" : "normal"); } catch (_) {}
    syncTextSizeUi();
    scheduleFloatSync();
    announce(big ? (tr("largerText") || "Larger text") : (tr("normalText") || "Normal text"));
  }
  if (szBtn) szBtn.addEventListener("click", toggleTextSize);
  if (headerSizeBtn) headerSizeBtn.addEventListener("click", toggleTextSize);
  syncTextSizeUi();

  // -------------------------------------------------------------------------
  // LIVE PUBLISHED UPDATES FEED
  // -------------------------------------------------------------------------
  async function loadLiveUpdates(forceRefresh) {
    try {
      const data = await api("/api/updates", forceRefresh ? { cache: "reload" } : undefined);
      const stack = document.getElementById("live-updates-stack");
      const baselineSlug = (CFG.podcast && CFG.podcast.baselineSlug) || "winter-2026-update";
      const extra = (data.updates || []).filter((u) => u.slug !== baselineSlug);
      if (extra.length === 0) {
        stack.hidden = true;
        return;
      }
      stack.innerHTML = extra
        .map((u) => {
          const isUrgent = u.category === "urgent";
          const catLabel = isUrgent ? "Urgent alert" : u.category === "seasonal" ? "Seasonal update" : "Community";
          const who = u.isOfficial ? "Official " + (CFG.shortName || "HOA") + " Board notice" : "Neighbor update by " + u.authorLabel;
          const dateStr = (u.publishedAt || "").slice(0, 10);
          return (
            '<article class="live-update-banner' + (isUrgent ? " live-update-banner--urgent" : "") + '">' +
            '<div class="live-update-meta"><span class="badge-cat' + (isUrgent ? " badge-cat--urgent" : "") + '">' + catLabel + "</span>" +
            "<span>" + escapeHtml(dateStr) + " &middot; " + escapeHtml(who) + (u.aiAssisted ? " &middot; AI-assisted" : "") + "</span></div>" +
            "<h3>" + escapeHtml(u.title) + "</h3>" +
            u.paragraphs.map((p) => "<p>" + escapeHtml(p) + "</p>").join("") +
            "</article>"
          );
        })
        .join("");
      stack.hidden = false;
    } catch (_) {}
  }

  // -------------------------------------------------------------------------
  // PUBLIC MAP SPOTS + REAL AUTHENTICATED DIRECTORY
  // -------------------------------------------------------------------------
  const SPOTS = CFG.spots || {};

  function renderLiveByKind(kind, t) {
    if (kind === "alley_snow") return { title: "Lane snow & freeze check", body: t.watch.detail };
    if (kind === "roads_dusk") return { title: "Roads & dusk right now", body: t.tempF + "°F (" + t.sky.toLowerCase() + "), overnight low " + t.lowF + "°F. Next 48h snowfall: " + t.snow48.toFixed(1) + '". Streetlamps kick on around ' + t.sunset + "." };
    if (kind === "soil_planting") return { title: "Soil & planting check", body: t.soil.detail };
    if (kind === "pond_rain") return { title: "48-hour rainfall check", body: "Forecast rain next 48 hours: " + t.rain48.toFixed(2) + '". ' + (t.rain48 >= 0.4 ? "Rain will help refill ponds, so skip lawn fertilizer ahead of it." : "Dry stretch ahead over the next 48 hours.") };
    if (kind === "parks_soil_air") return { title: "Garden soil & air", body: t.soil.detail + " " + t.aqiText + "." };
    if (kind === "outdoor_hours") return { title: "Outdoor conditions right now", body: t.tempF + "°F (feels " + t.feelsF + "°F), " + t.aqiText + ". Open today from " + t.sunrise + " to " + t.sunset + "." };
    if (kind === "trail_wind") return { title: "Biking & walking brief", body: t.tempF + "°F (feels " + t.feelsF + "°F). Wind: " + (t.trailWind || "") + ". Bike lights needed by " + t.bikeLights + " (sunset " + t.sunset + ")." };
    return { title: "Weather right now", body: t.watch.short + ". " + t.tempF + "°F now, overnight low " + t.lowF + "°F. Sunset at " + t.sunset + "." };
  }

  function renderLiveForSpot(id) {
    const s = SPOTS[id] || SPOTS[DEFAULT_SPOT_ID];
    const titleEl = document.getElementById("p-live-title");
    const bodyEl = document.getElementById("p-live-body");
    if (!s || !liveTelemetry || !liveTelemetry.ok) {
      titleEl.textContent = "Local conditions";
      bodyEl.textContent = "Live conditions appear here when online.";
      return;
    }
    const info = renderLiveByKind(s.liveKind, liveTelemetry);
    titleEl.textContent = info.title;
    bodyEl.textContent = info.body;
  }

  const toLngLat = (pt) => [pt[1], pt[0]];
  const fcLines = (arr) => ({
    type: "FeatureCollection",
    features: (arr || []).map((coords) => ({
      type: "Feature",
      geometry: { type: "LineString", coordinates: coords.map(toLngLat) },
      properties: {}
    }))
  });
  const fcPolys = (arr) => ({
    type: "FeatureCollection",
    features: (arr || []).map((coords, idx) => ({
      type: "Feature",
      geometry: { type: "Polygon", coordinates: [coords.map(toLngLat)] },
      properties: { idx }
    }))
  });

  const SATELLITE_STYLE = {
    version: 8,
    sources: {
      "esri-imagery": {
        type: "raster",
        tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"],
        tileSize: 256,
        maxzoom: 19,
        attribution: "Imagery &copy; Esri"
      },
      "esri-labels": {
        type: "raster",
        tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}"],
        tileSize: 256,
        maxzoom: 19
      }
    },
    layers: [
      { id: "esri-imagery-layer", type: "raster", source: "esri-imagery" },
      { id: "esri-labels-layer", type: "raster", source: "esri-labels", paint: { "raster-opacity": 0.78 } }
    ]
  };

  function getDesiredStyle() {
    if (currentBasemap === "satellite") return { key: "satellite", style: SATELLITE_STYLE };
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    return isDark
      ? { key: "dark", style: "https://tiles.openfreemap.org/styles/fiord" }
      : { key: "light", style: "https://tiles.openfreemap.org/styles/liberty" };
  }

  function syncMapBasemap() {
    if (!mapInstance) return;
    const next = getDesiredStyle();
    if (next.key === currentStyleKey) return;
    currentStyleKey = next.key;
    mapInstance.setStyle(next.style);
  }

  function collapseMapAttribution() {
    const attrib = document.querySelector("#neighborhood-map .maplibregl-ctrl-attrib");
    if (!attrib) return;
    attrib.classList.remove("maplibregl-compact-show");
    if ("open" in attrib) attrib.open = false;
  }

  function ensureGeoOverlays() {
    if (!mapInstance || !mapInstance.getStyle()) return;
    try {

    const addOrKeep = (id, data) => {
      if (!mapInstance.getSource(id)) {
        mapInstance.addSource(id, { type: "geojson", data });
      }
    };

    addOrKeep("hoa-alleys", fcLines(GEO.alleys));
    addOrKeep("hoa-greenway", fcLines(GEO.greenway));
    addOrKeep("hoa-spur", fcLines(GEO.trailSpur));
    addOrKeep("hoa-streets", fcLines((GEO.streets || []).map((s) => s.coords)));
    addOrKeep("hoa-median", fcLines(GEO.median));
    addOrKeep("hoa-ponds", fcPolys(GEO.ponds));
    addOrKeep("hoa-parks", fcPolys(GEO.woods));
    addOrKeep("hoa-pavilion", fcPolys(GEO.recreation));
    addOrKeep("hoa-trailhead", fcPolys(GEO.trailhead));

    const addLayerSafe = (spec) => {
      if (!mapInstance.getLayer(spec.id)) mapInstance.addLayer(spec);
    };

    // Ambient public layers (subtle terracotta alleys + emerald greenway trail)
    addLayerSafe({
      id: "hoa-l-alleys-base", type: "line", source: "hoa-alleys",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#D97745", "line-width": 2.2, "line-dasharray": [2.2, 2.2], "line-opacity": 0.65 }
    });
    addLayerSafe({
      id: "hoa-l-greenway-base", type: "line", source: "hoa-greenway",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#10B981", "line-width": 3.5, "line-opacity": 0.82 }
    });
    addLayerSafe({
      id: "hoa-l-spur-base", type: "line", source: "hoa-spur",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#10B981", "line-width": 2.2, "line-dasharray": [2, 2], "line-opacity": 0.8 }
    });

    // Context-aware spotlight layers (hidden until that spot is selected)
    addLayerSafe({
      id: "hoa-hi-alleys", type: "line", source: "hoa-alleys",
      layout: { "line-cap": "round", visibility: "none" },
      paint: { "line-color": "#E06A3B", "line-width": 3.2, "line-dasharray": [2.5, 2], "line-opacity": 0.96 }
    });
    addLayerSafe({
      id: "hoa-hi-streets", type: "line", source: "hoa-streets",
      layout: { "line-cap": "round", visibility: "none" },
      paint: { "line-color": "#38BDF8", "line-width": 3.5, "line-opacity": 0.78 }
    });
    addLayerSafe({
      id: "hoa-hi-median", type: "line", source: "hoa-median",
      layout: { "line-cap": "round", visibility: "none" },
      paint: { "line-color": "#22C55E", "line-width": 5, "line-opacity": 0.88 }
    });
    addLayerSafe({
      id: "hoa-hi-pond-fill", type: "fill", source: "hoa-ponds",
      layout: { visibility: "none" },
      paint: { "fill-color": "#38BDF8", "fill-opacity": 0.25 }
    });
    addLayerSafe({
      id: "hoa-hi-pond-line", type: "line", source: "hoa-ponds",
      layout: { visibility: "none" },
      paint: { "line-color": "#38BDF8", "line-width": 1.6, "line-opacity": 0.85 }
    });
    addLayerSafe({
      id: "hoa-hi-parks-fill", type: "fill", source: "hoa-parks",
      layout: { visibility: "none" },
      paint: { "fill-color": "#34D399", "fill-opacity": 0.25 }
    });
    addLayerSafe({
      id: "hoa-hi-parks-line", type: "line", source: "hoa-parks",
      layout: { visibility: "none" },
      paint: { "line-color": "#34D399", "line-width": 1.6, "line-opacity": 0.85 }
    });
    addLayerSafe({
      id: "hoa-hi-pavilion-fill", type: "fill", source: "hoa-pavilion",
      layout: { visibility: "none" },
      paint: { "fill-color": "#22C55E", "fill-opacity": 0.28 }
    });
    addLayerSafe({
      id: "hoa-hi-greenway", type: "line", source: "hoa-greenway",
      layout: { "line-cap": "round", visibility: "none" },
      paint: { "line-color": "#10B981", "line-width": 5.5, "line-opacity": 0.95 }
    });
    addLayerSafe({
      id: "hoa-hi-trailhead", type: "fill", source: "hoa-trailhead",
      layout: { visibility: "none" },
      paint: { "fill-color": "#10B981", "fill-opacity": 0.22 }
    });

    updateSpotHighlight(currentSpot);
    collapseMapAttribution();
    } catch (_) {}
  }

  function updateSpotHighlight(id) {
    if (!mapInstance || !mapInstance.getLayer("hoa-l-alleys-base")) return;
    const isPub = mapMode === "public";
    const setVis = (layerId, visible) => {
      if (mapInstance.getLayer(layerId)) {
        mapInstance.setLayoutProperty(layerId, "visibility", visible ? "visible" : "none");
      }
    };
    setVis("hoa-l-alleys-base", isPub);
    setVis("hoa-l-greenway-base", isPub);
    setVis("hoa-l-spur-base", isPub);

    setVis("hoa-hi-alleys", isPub && id === "alleys");
    setVis("hoa-hi-streets", isPub && id === "streets");
    setVis("hoa-hi-median", isPub && (id === "entrance" || id === "median"));
    // A site can list one spot per pond or park. Each spot with geoIndex lights only its own
    // polygon in geo.ponds / geo.woods; a spot without it lights the whole group.
    const spot = SPOTS[id] || {};
    const isPondSpot = id === "pond" || spot.liveKind === "pond_rain";
    const isParkSpot = id === "parks" || spot.liveKind === "parks_soil_air";
    const polyFilter = Number.isInteger(spot.geoIndex) ? ["==", ["get", "idx"], spot.geoIndex] : null;
    ["hoa-hi-pond-fill", "hoa-hi-pond-line"].forEach((layer) => {
      setVis(layer, isPub && isPondSpot);
      if (mapInstance && mapInstance.getLayer(layer)) mapInstance.setFilter(layer, isPondSpot ? polyFilter : null);
    });
    ["hoa-hi-parks-fill", "hoa-hi-parks-line"].forEach((layer) => {
      setVis(layer, isPub && isParkSpot);
      if (mapInstance && mapInstance.getLayer(layer)) mapInstance.setFilter(layer, isParkSpot ? polyFilter : null);
    });
    setVis("hoa-hi-pavilion-fill", isPub && id === "pavilion");
    const isTrailSpot = id === "greenway" || Boolean(SPOTS[id] && SPOTS[id].liveKind === "trail_wind");
    setVis("hoa-hi-greenway", isPub && isTrailSpot);
    setVis("hoa-hi-trailhead", isPub && isTrailSpot);
  }

  function selectSpot(id, fly) {
    currentSpot = id;
    const base = SPOTS[id] || SPOTS[DEFAULT_SPOT_ID];
    if (!base) return;
    const loc = (SPOTS_TRANSLATIONS[currentLang] && SPOTS_TRANSLATIONS[currentLang][id]) || {};
    const s = Object.assign({}, base, loc);
    const iconName = (s.ico || "ico-map").replace(/^ico-/, "");
    document.getElementById("p-icon").src = "/assets/icons/" + iconName + ".webp?v=" + ASSET_V;
    document.getElementById("p-tag").textContent = s.tag;
    document.getElementById("p-name").textContent = s.name;
    const photoBase = s.photo.replace(/\.jpg$/i, "");
    const avifEl = document.getElementById("p-photo-avif");
    const webpEl = document.getElementById("p-photo-webp");
    if (avifEl) avifEl.srcset = photoBase + "-640.avif?v=" + ASSET_V;
    if (webpEl) webpEl.srcset = photoBase + "-640.webp?v=" + ASSET_V;
    document.getElementById("p-photo").src = s.photo;
    document.getElementById("p-photo").alt = s.photoCap || s.name;
    document.getElementById("p-photo-cap").textContent = s.photoCap || "";
    document.getElementById("p-photo-year").textContent = s.photoYear || "";
    document.getElementById("p-owner").textContent = s.owner;
    const c = document.getElementById("p-contact");
    c.textContent = s.contactText;
    c.href = s.contactHref;
    document.getElementById("p-detail").innerHTML = s.detailHtml;
    document.getElementById("p-season").textContent = s.season;
    const spotDirCta = document.getElementById("spot-dir-cta");
    if (spotDirCta) spotDirCta.hidden = !(authState.authenticated && id === "home");
    renderLiveForSpot(id);
    updateSpotHighlight(id);
    document.querySelectorAll("[data-pick]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.pick === id ? "true" : "false"));
    document.querySelectorAll("[data-pin]").forEach((el) => el.classList.toggle("is-active", el.dataset.pin === id));
    if (fly && mapInstance && s.coords) {
      mapInstance.flyTo({ center: toLngLat(s.coords), zoom: s.zoom || 16.5, duration: 500 });
    }
  }

  function clearMarkers(arr) {
    while (arr.length) {
      const m = arr.pop();
      if (m && m.remove) m.remove();
    }
  }

  function renderPublicPins() {
    clearMarkers(publicMarkers);
    if (!mapInstance || mapMode !== "public") return;
    Object.keys(SPOTS).forEach((id) => {
      const s = SPOTS[id];
      if (!s.num) return;
      const el = document.createElement("div");
      el.className = "pin-badge" + (id === currentSpot ? " is-active" : "");
      el.dataset.pin = id;
      el.style.background = s.color;
      el.textContent = s.num;
      el.title = s.num + ". " + s.name;
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        selectSpot(id, true);
      });
      const marker = new maplibregl.Marker({ element: el, anchor: "center" })
        .setLngLat(toLngLat(s.coords))
        .addTo(mapInstance);
      publicMarkers.push(marker);
    });
  }

  function renderDirectoryPins() {
    clearMarkers(directoryMarkers);
    if (!mapInstance || mapMode !== "directory") return;
    const zoom = mapInstance.getZoom();
    const showInitials = zoom >= ((CFG.location && CFG.location.pinLabelZoom) || 16.75);
    directoryHomes.forEach((h) => {
      if (!h.coords) return;
      const isSelected = h.id === activeHomeId;
      const usePill = showInitials || isSelected;
      const el = document.createElement("div");
      el.className = (usePill ? "home-pin" : "home-dot") + (h.isMine ? " is-mine" : "") + (isSelected ? " is-active" : "");
      el.dataset.homepin = h.id;
      el.title = h.displayName + " · " + h.addressLine;
      if (usePill) el.textContent = h.initials;
      el.style.zIndex = isSelected ? "900" : (h.isMine ? "500" : "10");
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        selectHome(h.id, true);
      });
      const marker = new maplibregl.Marker({ element: el, anchor: "center" })
        .setLngLat(toLngLat(h.coords))
        .addTo(mapInstance);
      directoryMarkers.push(marker);
    });
  }

  function renderDirectoryList() {
    const q = (document.getElementById("dir-search").value || "").trim().toLowerCase();
    const listEl = document.getElementById("dir-list");
    listEl.innerHTML = "";
    const matches = directoryHomes.filter((h) => {
      const roleVal = (h.committeeRole || "").toLowerCase();
      const roleOk = dirFilter === "all" || roleVal === dirFilter.toLowerCase() || roleVal.startsWith(dirFilter.toLowerCase() + " ");
      const hay = (h.displayName + " " + h.addressLine + " " + h.committeeRole + " " + h.bioNote).toLowerCase();
      return roleOk && (!q || hay.includes(q));
    });
    if (matches.length === 0) {
      listEl.innerHTML = '<div style="font-size:0.86rem;color:var(--muted);padding:8px 2px;">No matching homes in the directory yet.</div>';
      return;
    }
    matches.forEach((h) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dir-row";
      btn.setAttribute("aria-current", h.id === activeHomeId ? "true" : "false");
      btn.innerHTML =
        '<div><div class="dir-row-name">' + escapeHtml(h.displayName) + (h.isMine ? " (You)" : "") + '</div><div class="dir-row-addr">' + escapeHtml(h.addressLine) + "</div></div>" +
        (h.committeeRole ? '<span class="dir-role-pill">' + escapeHtml(h.committeeRole) + "</span>" : "");
      btn.addEventListener("click", () => selectHome(h.id, true));
      listEl.appendChild(btn);
    });
  }

  function selectHome(id, fly) {
    activeHomeId = id;
    const h = directoryHomes.find((x) => x.id === id);
    const card = document.getElementById("dir-detail");
    if (!h) {
      card.hidden = true;
    } else {
      document.getElementById("dd-name").textContent = h.displayName + (h.committeeRole ? " · " + h.committeeRole : "");
      document.getElementById("dd-addr").textContent = h.addressLine === "Address kept private" ? (CFG.name || "Neighborhood") + " · Address kept private" : h.addressLine + (CFG.cityState ? ", " + CFG.cityState : "");
      document.getElementById("dd-phone").textContent = h.phones.length ? "Phone: " + h.phones.join(", ") : "Phone: Private";
      document.getElementById("dd-email").textContent = h.emails.length ? "Email: " + h.emails.join(", ") : "Email: Private";
      document.getElementById("dd-note").textContent = h.bioNote || "No neighbor note added yet.";
      card.hidden = false;
      if (fly && mapInstance && h.coords) mapInstance.flyTo({ center: toLngLat(h.coords), zoom: 17.5, duration: 450 });
    }
    renderDirectoryPins();
    renderDirectoryList();
  }

  async function loadDirectory() {
    const lock = document.getElementById("dir-lock");
    const authed = document.getElementById("dir-authed");
    const editBtn = document.getElementById("edit-my-home-btn");
    const subCount = document.getElementById("dir-subcount");
    if (!authState.authenticated) {
      directoryHomes = [];
      lock.hidden = false;
      authed.hidden = true;
      editBtn.hidden = true;
      subCount.hidden = true;
      renderDirectoryPins();
      return;
    }
    lock.hidden = true;
    authed.hidden = false;
    editBtn.hidden = false;
    try {
      const data = await api("/api/directory");
      directoryHomes = data.households || [];
      const mappedCount = directoryHomes.filter((h) => Boolean(h.coords)).length;
      document.getElementById("dir-all-chip").textContent = "All (" + directoryHomes.length + ")";
      subCount.textContent = directoryHomes.length + " opted-in neighbors · " + mappedCount + " pinned on the map";
      subCount.hidden = false;
      syncDirectoryBadge(directoryHomes.length);
      renderDirectoryPins();
      renderDirectoryList();
    } catch (err) {
      document.getElementById("dir-list").innerHTML = '<div class="status-msg is-err">' + escapeHtml(err.message) + "</div>";
    }
  }

  function setMapMode(mode) {
    mapMode = mode === "directory" ? "directory" : "public";
    const isDir = mapMode === "directory";
    document.getElementById("mode-public").setAttribute("aria-pressed", isDir ? "false" : "true");
    document.getElementById("mode-directory").setAttribute("aria-pressed", isDir ? "true" : "false");
    document.getElementById("dir-banner").hidden = true;
    const mapHintEl = document.getElementById("map-spots-hint");
    if (mapHintEl) mapHintEl.hidden = isDir;
    document.getElementById("public-pills").hidden = isDir;
    document.getElementById("public-detail").hidden = isDir;
    document.getElementById("dir-panel").hidden = !isDir;
    if (mapInstance) {
      updateSpotHighlight(currentSpot);
      renderPublicPins();
      renderDirectoryPins();
      setTimeout(() => mapInstance.resize(), 40);
    }
    if (isDir) loadDirectory();
  }

  function showMapStatusBanner(msg, showRetry) {
    const banner = document.getElementById("map-status-banner");
    if (!banner) return;
    banner.innerHTML = "";
    const txt = document.createElement("span");
    txt.textContent = msg;
    banner.appendChild(txt);
    if (showRetry) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dir-back-btn";
      btn.textContent = "Retry map";
      btn.addEventListener("click", () => {
        banner.hidden = true;
        if (mapInstance) {
          const desired = getDesiredStyle();
          currentStyleKey = desired.key;
          mapInstance.setStyle(desired.style);
        } else {
          initMapIfNeeded();
        }
      });
      banner.appendChild(btn);
    }
    banner.hidden = false;
  }

  function hideMapStatusBanner() {
    const banner = document.getElementById("map-status-banner");
    if (banner) banner.hidden = true;
  }

  function initMapIfNeeded() {
    if (mapInstance) return Promise.resolve();
    if (mapInitPromise) return mapInitPromise;

    mapInitializedOnce = true;
    selectSpot(currentSpot, false);

    const mapEl = document.getElementById("neighborhood-map");
    if (mapEl && !mapEl.firstChild) {
      const note = document.createElement("div");
      note.className = "map-loading-note";
      note.setAttribute("role", "status");
      note.textContent = "Loading neighborhood map...";
      mapEl.appendChild(note);
    }

    mapInitPromise = ensureMapDependencies()
      .then(() => {
        if (mapInstance) return;
        if (mapEl) mapEl.innerHTML = "";
        const initStyle = getDesiredStyle();
        currentStyleKey = initStyle.key;
        const mapCenter = (GEO && GEO.center) || (CFG.location && CFG.location.center) || [39.7445, -83.8058];
        const defaultZoom = (CFG.location && CFG.location.defaultZoom) || 15.8;

        mapInstance = new maplibregl.Map({
          container: "neighborhood-map",
          style: initStyle.style,
          center: toLngLat(mapCenter),
          zoom: defaultZoom,
          minZoom: (CFG.location && CFG.location.minZoom) || 13.5,
          maxZoom: (CFG.location && CFG.location.maxZoom) || 20,
          dragRotate: false,
          pitchWithRotate: false,
          touchPitch: false,
          // Cooperative gestures: one finger or a plain wheel scrolls the page past the map;
          // two fingers (or Ctrl/Cmd + scroll) move and zoom it, so the map never traps scrolling.
          cooperativeGestures: true,
          locale: {
            "CooperativeGesturesHandler.WindowsHelpText": tr("mapHelpCtrlScroll") || "Use Ctrl + scroll to zoom the map",
            "CooperativeGesturesHandler.MacHelpText": tr("mapHelpCmdScroll") || "Use \u2318 + scroll to zoom the map",
            "CooperativeGesturesHandler.MobileHelpText": tr("mapHelpTwoFingers") || "Use two fingers to move the map"
          },
          attributionControl: { compact: true }
        });

        mapInstance.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-left");
        mapInstance.touchZoomRotate.disableRotation();

        let styleLoaded = false;
        let fallbackApplied = false;
        const applyLocalFallbackStyle = () => {
          if (fallbackApplied || !mapInstance) return;
          fallbackApplied = true;
          showMapStatusBanner(
            "Map background tiles are slow or unavailable. Neighborhood streets, lanes, ponds, and directory pins remain active.",
            true
          );
          try {
            currentStyleKey = "fallback-local";
            mapInstance.setStyle(EMPTY_LOCAL_STYLE);
          } catch (_) {}
        };

        const styleTimeout = setTimeout(() => {
          if (!styleLoaded) applyLocalFallbackStyle();
        }, 6000);

        const mapLoadingOverlay = document.getElementById("map-loading-overlay");
        const hideMapLoadingOverlay = () => {
          if (mapLoadingOverlay) mapLoadingOverlay.hidden = true;
        };
        setTimeout(hideMapLoadingOverlay, 3500);
        mapInstance.on("style.load", () => {
          styleLoaded = true;
          clearTimeout(styleTimeout);
          if (currentStyleKey !== "fallback-local") hideMapStatusBanner();
          ensureGeoOverlays();
        });
        mapInstance.on("load", () => {
          styleLoaded = true;
          clearTimeout(styleTimeout);
          hideMapLoadingOverlay();
          ensureGeoOverlays();
          collapseMapAttribution();
        });
        mapInstance.on("idle", hideMapLoadingOverlay);
        mapInstance.on("error", (ev) => {
          if (!styleLoaded || (ev && ev.error && /style|sprite|glyph|tile/i.test(String(ev.error.message || "")))) {
            if (!styleLoaded) applyLocalFallbackStyle();
            else showMapStatusBanner("Some map tiles could not load. Local neighborhood overlays and directory pins remain active.", true);
          }
        });
        setTimeout(collapseMapAttribution, 120);
        mapInstance.on("zoomend", () => {
          if (mapMode === "directory") renderDirectoryPins();
        });

        // Native iPad Pro / MacBook trackpad pinch-zoom + two-finger pan (never zooms the whole site!)
        const mapContainer = mapInstance.getContainer();
        let inSafariGesture = false;
        let gestureStartZoom = 15.8;
        let gestureAnchorLngLat = null;
        let wheelZoomTimer = null;
        let pointerOverMap = false;
        let lastPointerX = null;
        let lastPointerY = null;

        mapContainer.addEventListener("pointerenter", () => { pointerOverMap = true; });
        mapContainer.addEventListener("pointerleave", () => { pointerOverMap = false; });
        mapContainer.addEventListener("pointermove", (e) => {
          pointerOverMap = true;
          lastPointerX = e.clientX;
          lastPointerY = e.clientY;
        }, { passive: true });

        function isEventOverMap(e) {
          if (e.target && mapContainer.contains(e.target)) return true;
          if (typeof e.clientX === "number" && typeof e.clientY === "number") {
            const r = mapContainer.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
              return true;
            }
          }
          return pointerOverMap;
        }

        function clampZoom(z) {
          return Math.max(mapInstance.getMinZoom(), Math.min(mapInstance.getMaxZoom(), z));
        }

        function clientPointToLngLat(clientX, clientY) {
          const rect = mapContainer.getBoundingClientRect();
          const x = typeof clientX === "number" ? clientX : (lastPointerX !== null ? lastPointerX : rect.left + rect.width / 2);
          const y = typeof clientY === "number" ? clientY : (lastPointerY !== null ? lastPointerY : rect.top + rect.height / 2);
          return mapInstance.unproject([x - rect.left, y - rect.top]);
        }

        window.addEventListener("gesturestart", (e) => {
          if (!isEventOverMap(e)) return;
          e.preventDefault();
          e.stopPropagation();
          inSafariGesture = true;
          gestureStartZoom = mapInstance.getZoom();
          gestureAnchorLngLat = clientPointToLngLat(e.clientX, e.clientY);
        }, { passive: false, capture: true });

        window.addEventListener("gesturechange", (e) => {
          if (!inSafariGesture && !isEventOverMap(e)) return;
          e.preventDefault();
          e.stopPropagation();
          if (!inSafariGesture) {
            inSafariGesture = true;
            gestureStartZoom = mapInstance.getZoom();
            gestureAnchorLngLat = clientPointToLngLat(e.clientX, e.clientY);
          }
          if (!e.scale || e.scale <= 0) return;
          const nextZoom = clampZoom(gestureStartZoom + Math.log2(e.scale));
          mapInstance.zoomTo(nextZoom, { around: gestureAnchorLngLat || mapInstance.getCenter(), duration: 0 });
        }, { passive: false, capture: true });

        window.addEventListener("gestureend", (e) => {
          if (!inSafariGesture && !isEventOverMap(e)) return;
          e.preventDefault();
          e.stopPropagation();
          inSafariGesture = false;
          gestureAnchorLngLat = null;
          if (mapMode === "directory") renderDirectoryPins();
        }, { passive: false, capture: true });

        // A plain wheel or two-finger trackpad swipe scrolls the page; MapLibre's cooperative
        // gestures show the "use Cmd/Ctrl + scroll" hint. Only Ctrl/Cmd + wheel (which is also
        // what a trackpad pinch sends) zooms the map, so the map never traps page scrolling.
        mapContainer.addEventListener("wheel", (e) => {
          if (!(e.ctrlKey || e.metaKey)) return;
          e.preventDefault();
          e.stopPropagation();
          if (inSafariGesture) return;
          const delta = -e.deltaY * 0.012;
          if (!delta) return;
          const anchor = clientPointToLngLat(e.clientX, e.clientY);
          mapInstance.zoomTo(clampZoom(mapInstance.getZoom() + delta), { around: anchor, duration: 0 });
          clearTimeout(wheelZoomTimer);
          wheelZoomTimer = setTimeout(() => {
            if (mapMode === "directory") renderDirectoryPins();
          }, 120);
        }, { passive: false, capture: true });

        renderPublicPins();
        renderDirectoryPins();

        const btnStreets = document.getElementById("btn-streets");
        const btnSat = document.getElementById("btn-satellite");
        btnStreets.addEventListener("click", () => {
          currentBasemap = "streets";
          syncMapBasemap();
          if (mapEl) mapEl.setAttribute("data-basemap", "streets");
          btnStreets.setAttribute("aria-pressed", "true"); btnSat.setAttribute("aria-pressed", "false");
        });
        btnSat.addEventListener("click", () => {
          currentBasemap = "satellite";
          syncMapBasemap();
          if (mapEl) mapEl.setAttribute("data-basemap", "satellite");
          btnSat.setAttribute("aria-pressed", "true"); btnStreets.setAttribute("aria-pressed", "false");
        });
        document.getElementById("btn-reset").addEventListener("click", () => mapInstance.flyTo({ center: toLngLat(mapCenter), zoom: defaultZoom, duration: 450 }));
        setTimeout(() => { if (mapInstance) mapInstance.resize(); }, 60);
      })
      .catch(() => {
        mapInitPromise = null;
        if (mapEl) {
          mapEl.innerHTML = '<div class="map-loading-note">Unable to load the interactive map right now. You can still browse the neighbor directory and spot details beside this panel.</div>';
        }
        showMapStatusBanner("Map library failed to load. Check your connection and try again.", true);
      });

    return mapInitPromise;
  }

  document.querySelectorAll("[data-pick]").forEach((btn) => btn.addEventListener("click", () => selectSpot(btn.dataset.pick, true)));
  document.getElementById("mode-public").addEventListener("click", () => setMapMode("public"));
  document.getElementById("mode-directory").addEventListener("click", () => setMapMode("directory"));
  document.getElementById("dir-search").addEventListener("input", renderDirectoryList);
  document.getElementById("dd-clear").addEventListener("click", () => selectHome(null, false));
  document.querySelectorAll("[data-dfilter]").forEach((chip) => {
    chip.addEventListener("click", () => {
      dirFilter = chip.dataset.dfilter;
      document.querySelectorAll("[data-dfilter]").forEach((c) => c.setAttribute("aria-pressed", c === chip ? "true" : "false"));
      renderDirectoryList();
    });
  });
  selectSpot(DEFAULT_SPOT_ID, false);

  // -------------------------------------------------------------------------
  // AUTH MODAL & ACCESSIBLE FOCUS MANAGEMENT (TRAP, ESCAPE, INERT, RESTORE)
  // -------------------------------------------------------------------------
  const authModal = document.getElementById("auth-modal");
  const viewLogin = document.getElementById("auth-view-login");
  const viewReq = document.getElementById("auth-view-request");
  const viewProfile = document.getElementById("auth-view-profile");
  const bgLandmarks = [
    document.getElementById("site-header"),
    document.querySelector(".pulse-bar"),
    document.getElementById("attrib-bar"),
    document.getElementById("main-content"),
    document.getElementById("site-footer")
  ].filter(Boolean);
  let lastFocusedBeforeModal = null;

  function getModalFocusables() {
    return Array.from(authModal.querySelectorAll('a[href], summary, button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter((el) => el.offsetParent !== null);
  }

  function renderHouseholdMembers() {
    const listEl = document.getElementById("hh-members-list");
    const countEl = document.getElementById("hh-member-count");
    const inviteForm = document.getElementById("hh-invite-form");
    const blockedNote = document.getElementById("hh-invite-blocked-note");
    if (!listEl || !countEl) return;

    const h = authState.household || {};
    const members = Array.isArray(h.members) ? h.members : [];
    countEl.textContent = String(members.length || 1);

    if (members.length === 0) {
      listEl.innerHTML = "";
    } else {
      listEl.innerHTML = members
        .map((m) => {
          const shareParts = [];
          if (m.showEmail) shareParts.push("email shared");
          if (m.showPhone) shareParts.push("phone shared");
          const shareLabel = shareParts.length ? shareParts.join(" · ") : "contact private";
          return (
            '<li class="hh-member-row">' +
            '<div class="hh-member-meta">' +
            '<span class="hh-member-name">' + escapeHtml(m.fullName) + (m.isYou ? " (You)" : "") + "</span>" +
            '<span class="hh-member-email">' + escapeHtml(m.email) + "</span>" +
            "</div>" +
            '<span class="hh-member-badge">' + escapeHtml(shareLabel) + "</span>" +
            "</li>"
          );
        })
        .join("");
    }

    if (inviteForm && blockedNote) {
      if (h.privacyLocked) {
        inviteForm.hidden = true;
        blockedNote.textContent = "Adding household members is paused while directory visibility is locked by a site admin.";
        blockedNote.hidden = false;
      } else if (members.length >= 6) {
        inviteForm.hidden = true;
        blockedNote.textContent = "This household already has the maximum of 6 active adult accounts. Contact a site admin if you need a change.";
        blockedNote.hidden = false;
      } else {
        inviteForm.hidden = false;
        blockedNote.hidden = true;
      }
    }
  }

  function openAuthModal(mode) {
    if (authModal.hidden) lastFocusedBeforeModal = document.activeElement;
    viewLogin.hidden = true;
    viewReq.hidden = true;
    viewProfile.hidden = true;
    document.getElementById("login-status").hidden = true;
    document.getElementById("req-status").hidden = true;
    document.getElementById("prof-status").hidden = true;
    const inviteStatusEl = document.getElementById("hh-invite-status");
    if (inviteStatusEl) inviteStatusEl.hidden = true;

    if (authState.authenticated && mode !== "login") {
      document.getElementById("auth-modal-title").textContent = "My home & privacy";
      const h = authState.household || {};
      const sesCount = authState.resident.activeSessionCount || 1;
      document.getElementById("prof-account-summary").textContent =
        "Signed in · " + authState.resident.email + (h.addressLine ? " (" + h.addressLine + ")" : "") +
        " · " + sesCount + (sesCount === 1 ? " active session" : " active sessions");
      document.getElementById("prof-display-name").value = h.displayName || authState.resident.fullName;
      document.getElementById("prof-committee").value = h.committeeRole || "";
      document.getElementById("prof-phone").value = authState.resident.phone || "";
      document.getElementById("prof-bio").value = h.bioNote || "";
      document.getElementById("prof-show-dir").checked = Boolean(h.showInDirectory);
      document.getElementById("prof-show-map").checked = Boolean(h.showOnMap);
      document.getElementById("prof-show-email").checked = Boolean(
        authState.resident.showEmail !== undefined ? authState.resident.showEmail : h.showEmail
      );
      document.getElementById("prof-show-phone").checked = Boolean(
        authState.resident.showPhone !== undefined ? authState.resident.showPhone : h.showPhone
      );
      document.getElementById("prof-privacy-lock-note").hidden = !h.privacyLocked;
      document.getElementById("prof-consent-note").textContent = h.privacyConsentedAt
        ? "Privacy consent recorded (" + h.privacyConsentedAt.slice(0, 10) + "). Only signed-in neighbors ever see directory entries. Email and phone switches apply only to your own account. Changes here only update this site, not your official HOA billing account."
        : "Saving records your household's directory privacy consent. Only signed-in neighbors ever see directory entries. Email and phone switches apply only to your own account. Changes here only update this site, not your official HOA billing account.";
      const drawer = document.getElementById("hh-invite-drawer");
      if (drawer) drawer.open = false;
      renderHouseholdMembers();
      viewProfile.hidden = false;
    } else if (mode === "request") {
      document.getElementById("auth-modal-title").textContent = "Request resident access";
      viewReq.hidden = false;
    } else {
      document.getElementById("auth-modal-title").textContent = tr("modalSignInTitle");
      document.getElementById("login-request-form").hidden = false;
      document.getElementById("login-verify-form").hidden = true;
      document.getElementById("login-req-footer").hidden = false;
      viewLogin.hidden = false;
    }
    authModal.hidden = false;
    syncModalInert();
    const firstInput = authModal.querySelector("input:not([disabled]):not([hidden])");
    const targetFocus = (firstInput && firstInput.offsetParent !== null) ? firstInput : getModalFocusables()[0];
    if (targetFocus) setTimeout(() => targetFocus.focus(), 20);
  }

  function closeAuthModal() {
    authModal.hidden = true;
    syncModalInert();
    if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === "function") {
      lastFocusedBeforeModal.focus();
      lastFocusedBeforeModal = null;
    }
  }
  document.addEventListener("keydown", (e) => {
    if (authModal.hidden) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeAuthModal();
      return;
    }
    if (e.key === "Tab") {
      const focusables = getModalFocusables();
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  document.getElementById("auth-btn").addEventListener("click", () => openAuthModal());
  document.getElementById("dir-signin-btn").addEventListener("click", () => openAuthModal("login"));
  document.getElementById("alerts-signin-btn").addEventListener("click", () => openAuthModal("login"));
  document.getElementById("edit-my-home-btn").addEventListener("click", () => openAuthModal("profile"));
  document.getElementById("auth-modal-close").addEventListener("click", closeAuthModal);
  authModal.addEventListener("click", (e) => { if (e.target === authModal) closeAuthModal(); });
  // Keep focused modal inputs above iPad/iPhone software keyboards
  authModal.addEventListener("focusin", (e) => {
    const field = e.target && e.target.closest("input, textarea, select");
    if (!field) return;
    setTimeout(() => {
      try { field.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (_) {}
    }, 220);
  });
  function formatUsPhoneInput(el) {
    if (!el) return;
    const raw = (el.value || "").trim();
    const digits = raw.replace(/\D/g, "");
    if (digits.length === 10) {
      el.value = digits.slice(0, 3) + "-" + digits.slice(3, 6) + "-" + digits.slice(6);
    } else if (digits.length === 11 && digits[0] === "1") {
      el.value = digits.slice(1, 4) + "-" + digits.slice(4, 7) + "-" + digits.slice(7);
    }
  }
  ["prof-phone", "req-phone"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("blur", () => formatUsPhoneInput(el));
  });
  document.getElementById("show-req-access-btn").addEventListener("click", () => openAuthModal("request"));
  document.getElementById("back-to-login-btn").addEventListener("click", () => openAuthModal("login"));

  let resendCooldownTimer = null;
  function startResendCooldown() {
    const btn = document.getElementById("login-resend-btn");
    if (!btn) return;
    if (resendCooldownTimer) clearInterval(resendCooldownTimer);
    let left = 30;
    btn.disabled = true;
    btn.textContent = (tr("resendCode") || "Resend code") + " (" + left + "s)";
    resendCooldownTimer = setInterval(() => {
      left--;
      if (left <= 0) {
        clearInterval(resendCooldownTimer);
        resendCooldownTimer = null;
        btn.disabled = false;
        btn.textContent = tr("resendCode") || "Resend code";
      } else {
        btn.textContent = (tr("resendCode") || "Resend code") + " (" + left + "s)";
      }
    }, 1000);
  }

  document.getElementById("login-change-email-btn").addEventListener("click", () => {
    if (resendCooldownTimer) { clearInterval(resendCooldownTimer); resendCooldownTimer = null; }
    document.getElementById("login-request-form").hidden = false;
    document.getElementById("login-verify-form").hidden = true;
    document.getElementById("login-req-footer").hidden = false;
    document.getElementById("login-status").hidden = true;
    document.getElementById("login-email").focus();
  });

  document.getElementById("login-request-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = document.getElementById("login-email").value.trim();
    const statusEl = document.getElementById("login-status");
    const sendBtn = document.getElementById("login-send-btn");
    sendBtn.disabled = true;
    sendBtn.textContent = "Sending...";
    try {
      await api("/api/auth/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email })
      });
      document.getElementById("login-request-form").hidden = true;
      document.getElementById("login-req-footer").hidden = true;
      document.getElementById("login-verify-form").hidden = false;
      document.getElementById("login-sent-to").textContent =
        "Check your email (usually arrives in 15-20 seconds). Tap the sign-in button in that email or enter the 6-digit code sent to " + email + " — no password needed.";
      document.getElementById("login-code").value = "";
      statusEl.hidden = true;
      startResendCooldown();
      document.getElementById("login-code").focus();
    } catch (err) {
      showStatus(statusEl, err.message, "err");
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = tr("modalContinue") || "Continue";
    }
  });

  const resendBtn = document.getElementById("login-resend-btn");
  if (resendBtn) {
    resendBtn.addEventListener("click", async () => {
      const email = document.getElementById("login-email").value.trim();
      const statusEl = document.getElementById("login-status");
      if (!email) return;
      resendBtn.disabled = true;
      resendBtn.textContent = "Sending...";
      try {
        await api("/api/auth/request", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email })
        });
        showStatus(statusEl, "New code sent to " + email + ". Check your inbox (and spam folder).", "ok");
        startResendCooldown();
        document.getElementById("login-code").focus();
      } catch (err) {
        resendBtn.disabled = false;
        resendBtn.textContent = tr("resendCode") || "Resend code";
        showStatus(statusEl, err.message, "err");
      }
    });
  }

  let verifyInFlight = false;
  async function submitVerifyCode() {
    if (verifyInFlight) return;
    const email = document.getElementById("login-email").value.trim();
    const code = document.getElementById("login-code").value.replace(/\D/g, "").trim();
    const statusEl = document.getElementById("login-status");
    const submitBtn = document.getElementById("login-verify-submit-btn");
    if (code.length < 6) return;
    verifyInFlight = true;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Signing in..."; }
    try {
      await api("/api/auth/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, code })
      });
      await refreshSession();
      closeAuthModal();
    } catch (err) {
      showStatus(statusEl, err.message, "err");
    } finally {
      verifyInFlight = false;
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = tr("signIn") || "Sign in"; }
    }
  }
  document.getElementById("login-verify-form").addEventListener("submit", (e) => {
    e.preventDefault();
    submitVerifyCode();
  });
  const loginCodeInput = document.getElementById("login-code");
  if (loginCodeInput) {
    loginCodeInput.addEventListener("input", () => {
      const digits = loginCodeInput.value.replace(/\D/g, "").slice(0, 6);
      if (loginCodeInput.value !== digits) loginCodeInput.value = digits;
      if (digits.length === 6) submitVerifyCode();
    });
  }

  document.getElementById("auth-view-request").addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("req-status");
    try {
      const res = await api("/api/auth/request-access", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fullName: document.getElementById("req-name").value,
          email: document.getElementById("req-email").value,
          addressLine: document.getElementById("req-addr").value,
          phone: document.getElementById("req-phone").value,
          optInDirectory: document.getElementById("req-opt-in").checked
        })
      });
      showStatus(statusEl, res.message, "ok");
    } catch (err) {
      showStatus(statusEl, err.message, "err");
    }
  });

  document.getElementById("profile-save-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("prof-status");
    try {
      await api("/api/directory/me", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          displayName: document.getElementById("prof-display-name").value,
          committeeRole: document.getElementById("prof-committee").value,
          phone: document.getElementById("prof-phone").value,
          bioNote: document.getElementById("prof-bio").value,
          showInDirectory: document.getElementById("prof-show-dir").checked,
          showOnMap: document.getElementById("prof-show-map").checked,
          showEmail: document.getElementById("prof-show-email").checked,
          showPhone: document.getElementById("prof-show-phone").checked
        })
      });
      await refreshSession();
      renderHouseholdMembers();
      if (mapMode === "directory") await loadDirectory();
      showStatus(statusEl, "Privacy & directory profile saved.", "ok");
    } catch (err) {
      showStatus(statusEl, err.message, "err");
    }
  });

  const hhInviteForm = document.getElementById("hh-invite-form");
  if (hhInviteForm) {
    hhInviteForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const nameInput = document.getElementById("hh-invite-name");
      const emailInput = document.getElementById("hh-invite-email");
      const statusEl = document.getElementById("hh-invite-status");
      const btn = document.getElementById("hh-invite-btn");
      btn.disabled = true;
      btn.textContent = "Adding...";
      try {
        const res = await api("/api/household/invite", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fullName: nameInput.value.trim(),
            email: emailInput.value.trim()
          })
        });
        nameInput.value = "";
        emailInput.value = "";
        await refreshSession();
        renderHouseholdMembers();
        showStatus(statusEl, res.message || "Household member added.", "ok");
      } catch (err) {
        showStatus(statusEl, err.message, "err");
      } finally {
        btn.disabled = false;
        btn.textContent = "Add adult to my household";
      }
    });
  }

  document.getElementById("logout-btn").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    await refreshSession();
    closeAuthModal();
  });

  document.getElementById("logout-all-btn").addEventListener("click", async () => {
    await api("/api/auth/logout-all", { method: "POST" }).catch(() => {});
    await refreshSession();
    closeAuthModal();
  });

  // -------------------------------------------------------------------------
  // ALERTS & WEB PUSH
  // -------------------------------------------------------------------------
  function selectPresetUi(preset) {
    selectedPreset = preset || "balanced";
    document.querySelectorAll("[data-preset]").forEach((card) => {
      card.setAttribute("aria-pressed", card.dataset.preset === selectedPreset ? "true" : "false");
    });
  }
  document.querySelectorAll("[data-preset]").forEach((card) => {
    card.addEventListener("click", () => selectPresetUi(card.dataset.preset));
  });

  // -------------------------------------------------------------------------
  // HOME SCREEN INSTALL (1-TAP ANDROID / CHROME + VISUAL iOS & ANDROID GUIDE)
  // -------------------------------------------------------------------------
  const installModal = document.getElementById("install-modal");
  const installModalClose = document.getElementById("install-modal-close");
  const installTabIos = document.getElementById("install-tab-ios");
  const installTabAndroid = document.getElementById("install-tab-android");
  const installTabDesktop = document.getElementById("install-tab-desktop");
  const installViewIos = document.getElementById("install-view-ios");
  const installViewAndroid = document.getElementById("install-view-android");
  const installViewDesktop = document.getElementById("install-view-desktop");
  const installContextEl = document.getElementById("install-modal-context");
  const installIosWarn = document.getElementById("install-ios-safari-warn");
  const installNativeBox = document.getElementById("install-android-native-box");
  const installDesktopNativeBox = document.getElementById("install-desktop-native-box");
  const installModalStatus = document.getElementById("install-modal-status");
  let deferredInstallPrompt = null;
  let lastFocusedBeforeInstall = null;

  function isIpadBrowser() {
    const ua = navigator.userAgent || "";
    return /iPad/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  }

  function isAppleMobileBrowser() {
    const ua = navigator.userAgent || "";
    return /iPhone|iPod/i.test(ua) || isIpadBrowser();
  }

  function isIosNonSafari() {
    if (!isAppleMobileBrowser()) return false;
    const ua = navigator.userAgent || "";
    return /CriOS|FxiOS|EdgiOS|OPiOS|FBAN|FBAV|Instagram|Line\/|GSA\//i.test(ua) || !/Safari/i.test(ua);
  }

  function isAndroidBrowser() {
    return /Android/i.test(navigator.userAgent || "");
  }

  function isStandaloneApp() {
    return Boolean(
      (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
      window.navigator.standalone === true
    );
  }

  function setInstallPlatform(os) {
    const mode = os === "android" ? "android" : os === "desktop" ? "desktop" : "ios";
    if (installTabIos) installTabIos.setAttribute("aria-pressed", mode === "ios" ? "true" : "false");
    if (installTabAndroid) installTabAndroid.setAttribute("aria-pressed", mode === "android" ? "true" : "false");
    if (installTabDesktop) installTabDesktop.setAttribute("aria-pressed", mode === "desktop" ? "true" : "false");
    if (installViewIos) installViewIos.hidden = mode !== "ios";
    if (installViewAndroid) installViewAndroid.hidden = mode !== "android";
    if (installViewDesktop) installViewDesktop.hidden = mode !== "desktop";
    if (installIosWarn) installIosWarn.hidden = mode !== "ios" || !isIosNonSafari();
    if (installNativeBox) installNativeBox.hidden = mode !== "android" || !deferredInstallPrompt;
    if (installDesktopNativeBox) installDesktopNativeBox.hidden = mode !== "desktop" || !deferredInstallPrompt;
  }

  function syncInstallUi() {
    const installed = isStandaloneApp();
    const badge = document.getElementById("install-installed-badge");
    const actions = document.getElementById("install-card-actions");
    const btn = document.getElementById("install-app-btn");
    if (badge) badge.hidden = !installed;
    if (actions) actions.hidden = installed;
    if (btn && !installed) {
      if (deferredInstallPrompt) {
        btn.textContent = "Install app (1 click)";
      } else if (isIpadBrowser()) {
        btn.textContent = "Add to iPad";
      } else if (isAppleMobileBrowser()) {
        btn.textContent = "Add to iPhone";
      } else if (isAndroidBrowser()) {
        btn.textContent = "Add to Android";
      } else {
        btn.textContent = tr("installAppBtn") || "Add to Home Screen";
      }
    }
    if (installNativeBox) installNativeBox.hidden = !deferredInstallPrompt || (installViewAndroid && installViewAndroid.hidden);
    if (installDesktopNativeBox) installDesktopNativeBox.hidden = !deferredInstallPrompt || (installViewDesktop && installViewDesktop.hidden);
  }

  async function triggerNativeInstall() {
    if (!deferredInstallPrompt) return false;
    const promptEv = deferredInstallPrompt;
    deferredInstallPrompt = null;
    const siteShort = CFG.shortName || "this site";
    try {
      await promptEv.prompt();
      const choice = await promptEv.userChoice;
      syncInstallUi();
      if (choice && choice.outcome === "accepted") {
        if (installModal && !installModal.hidden) {
          showStatus(installModalStatus, "Installing " + siteShort + " on your Home Screen now.", "ok");
        }
        return true;
      }
      return false;
    } catch (_) {
      syncInstallUi();
      return false;
    }
  }

  function openInstallModal(opts) {
    if (!installModal) return;
    const o = opts || {};
    if (installModal.hidden) lastFocusedBeforeInstall = document.activeElement;
    if (installModalStatus) installModalStatus.hidden = true;
    if (installContextEl) {
      if (o.context) {
        installContextEl.textContent = o.context;
        installContextEl.hidden = false;
      } else {
        installContextEl.hidden = true;
      }
    }
    const preferredOs = o.os || (isAppleMobileBrowser() ? "ios" : isAndroidBrowser() ? "android" : "desktop");
    setInstallPlatform(preferredOs);
    installModal.hidden = false;
    syncModalInert();
    const firstBtn = installModal.querySelector("button:not([hidden]):not([disabled])");
    if (firstBtn) setTimeout(() => firstBtn.focus(), 20);
  }

  function closeInstallModal() {
    if (!installModal || installModal.hidden) return;
    installModal.hidden = true;
    syncModalInert();
    if (lastFocusedBeforeInstall && typeof lastFocusedBeforeInstall.focus === "function") {
      lastFocusedBeforeInstall.focus();
    }
  }

  if (installModalClose) installModalClose.addEventListener("click", closeInstallModal);
  if (installModal) {
    installModal.addEventListener("click", (e) => {
      if (e.target === installModal) closeInstallModal();
    });
    installModal.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); closeInstallModal(); return; }
      if (e.key === "Tab") {
        const focusables = Array.from(installModal.querySelectorAll('button:not([hidden]):not([disabled]), a[href]'))
          .filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
  }
  document.querySelectorAll("[data-install-os]").forEach((btn) => {
    btn.addEventListener("click", () => setInstallPlatform(btn.dataset.installOs));
  });
  const installNativeTrigger = document.getElementById("install-native-trigger-btn");
  if (installNativeTrigger) {
    installNativeTrigger.addEventListener("click", () => { triggerNativeInstall(); });
  }
  const installDesktopTrigger = document.getElementById("install-desktop-trigger-btn");
  if (installDesktopTrigger) {
    installDesktopTrigger.addEventListener("click", () => { triggerNativeInstall(); });
  }
  const installCopyBtn = document.getElementById("install-copy-url-btn");
  if (installCopyBtn) {
    installCopyBtn.addEventListener("click", () => {
      const targetUrl = location.origin + "/#alerts";
      const done = () => showStatus(installModalStatus, "Link copied. Open Safari, paste it into the address bar, then follow the 3 steps below.", "ok");
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(targetUrl).then(done).catch(() => { prompt("Copy link for Safari:", targetUrl); });
      } else {
        prompt("Copy link for Safari:", targetUrl);
      }
    });
  }

  // -------------------------------------------------------------------------
  // PODCAST SUBSCRIBE MODAL (Mac desktop & cross-platform RSS handoff)
  // -------------------------------------------------------------------------
  const podcastModal = document.getElementById("podcast-modal");
  const podcastModalClose = document.getElementById("podcast-modal-close");
  const podcastModalTitle = document.getElementById("podcast-modal-title");
  const podcastModalStatus = document.getElementById("podcast-modal-status");
  const podcastUrlInput = document.getElementById("podcast-url-input");
  const podcastModalCopy = document.getElementById("podcast-modal-copy");
  const podcastModalLaunch = document.getElementById("podcast-modal-launch");
  const podcastStepsMac = document.getElementById("podcast-steps-mac");
  const podcastStepsOther = document.getElementById("podcast-steps-other");
  let lastFocusedBeforePodcast = null;

  function isMacDesktopBrowser() {
    if (isAppleMobileBrowser()) return false;
    const ua = navigator.userAgent || "";
    const plat = navigator.platform || "";
    return /Mac/i.test(plat) || /Macintosh/i.test(ua);
  }

  function syncModalInert() {
    const lb = document.getElementById("photo-lightbox");
    const anyOpen =
      (authModal && !authModal.hidden) ||
      (installModal && !installModal.hidden) ||
      (podcastModal && !podcastModal.hidden) ||
      (lb && !lb.hidden);
    bgLandmarks.forEach((el) => { el.inert = anyOpen; });
  }

  function openPodcastModal() {
    if (!podcastModal) return;
    if (podcastModal.hidden) lastFocusedBeforePodcast = document.activeElement;
    const mac = isMacDesktopBrowser();
    if (podcastUrlInput) podcastUrlInput.value = rssUrl;
    if (podcastModalTitle) {
      podcastModalTitle.textContent = mac ? tr("podcastModalTitle") : tr("podcastModalTitleOther");
    }
    if (podcastStepsMac) podcastStepsMac.hidden = !mac;
    if (podcastStepsOther) podcastStepsOther.hidden = mac;
    if (podcastModalLaunch) {
      podcastModalLaunch.setAttribute("href", "podcast://" + location.host + "/podcast.xml");
    }
    podcastModal.hidden = false;
    syncModalInert();
    copyTextToClipboard(rssUrl).then((ok) => {
      if (podcastModalStatus) {
        podcastModalStatus.textContent = ok ? tr("podcastCopiedStatus") : tr("podcastManualCopyStatus");
        podcastModalStatus.className = "status-msg podcast-modal-status " + (ok ? "is-ok" : "");
        podcastModalStatus.hidden = false;
      }
      if (ok) announce(tr("podcastCopiedStatus"));
    });
    const firstFocus = (mac && podcastModalLaunch) ? podcastModalLaunch : (podcastModalCopy || podcastModalClose);
    if (firstFocus) setTimeout(() => firstFocus.focus(), 20);
  }

  function closePodcastModal() {
    if (!podcastModal || podcastModal.hidden) return;
    podcastModal.hidden = true;
    syncModalInert();
    if (lastFocusedBeforePodcast && typeof lastFocusedBeforePodcast.focus === "function") {
      lastFocusedBeforePodcast.focus();
      lastFocusedBeforePodcast = null;
    }
  }

  if (podcastModalClose) podcastModalClose.addEventListener("click", closePodcastModal);
  if (podcastModal) {
    podcastModal.addEventListener("click", (e) => {
      if (e.target === podcastModal) closePodcastModal();
    });
    podcastModal.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); closePodcastModal(); return; }
      if (e.key === "Tab") {
        const focusables = Array.from(podcastModal.querySelectorAll('button:not([hidden]):not([disabled]), a[href], input:not([disabled])'))
          .filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
  }
  if (podcastUrlInput) {
    podcastUrlInput.addEventListener("click", () => { podcastUrlInput.select(); });
    podcastUrlInput.addEventListener("focus", () => { podcastUrlInput.select(); });
  }
  if (podcastModalCopy) {
    podcastModalCopy.addEventListener("click", () => {
      copyTextToClipboard(rssUrl).then((ok) => {
        if (!ok && podcastUrlInput) { podcastUrlInput.focus(); podcastUrlInput.select(); return; }
        if (podcastModalStatus) {
          podcastModalStatus.textContent = tr("podcastCopiedStatus");
          podcastModalStatus.className = "status-msg is-ok podcast-modal-status";
          podcastModalStatus.hidden = false;
        }
        podcastModalCopy.textContent = tr("rssCopied");
        announce(tr("podcastCopiedStatus"));
        setTimeout(() => { podcastModalCopy.textContent = tr("copyLink"); }, 2200);
      });
    });
  }
  if (podcastModalLaunch) {
    podcastModalLaunch.addEventListener("click", () => {
      copyTextToClipboard(rssUrl);
    });
  }
  document.querySelectorAll("[data-apple-podcast-rss]").forEach((link) => {
    link.addEventListener("click", (e) => {
      if (isAppleMobileBrowser()) {
        // iOS/iPadOS natively handles podcast:// direct RSS subscriptions; copy as a backup too.
        copyTextToClipboard(rssUrl);
        return;
      }
      e.preventDefault();
      openPodcastModal();
    });
  });
  document.addEventListener("click", (e) => {
    const trigger = e.target.closest("[data-open-install]");
    if (!trigger) return;
    e.preventDefault();
    const forceGuide = trigger.getAttribute("data-open-install") === "guide";
    if (!forceGuide && deferredInstallPrompt) {
      triggerNativeInstall();
      return;
    }
    openInstallModal({});
  });

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    syncInstallUi();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    syncInstallUi();
  });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
  }
  syncInstallUi();

  // Alerts count as "on" when email is enabled or this resident has at least one push device.
  function syncAlertsIndicator() {
    const p = authState && authState.authenticated ? authState.prefs : null;
    const on = Boolean(p && (p.emailEnabled || (p.pushEnabled && p.pushDeviceCount > 0)));
    const badge = document.getElementById("alerts-on-badge");
    if (badge) badge.hidden = !on;
    document.querySelectorAll(".alerts-teaser").forEach((el) => { el.hidden = on; });
  }

  function syncAlertsUi() {
    syncAlertsIndicator();
    const outBanner = document.getElementById("alerts-signed-out-banner");
    const inBadge = document.getElementById("alerts-signed-in-badge");
    const inText = document.getElementById("alerts-signed-in-text");
    const pushBtn = document.getElementById("push-enable-btn");
    const testBtn = document.getElementById("push-test-btn");
    const disableBtn = document.getElementById("push-disable-btn");
    const pushText = document.getElementById("push-status-text");
    const siteShort = CFG.shortName || "this site";

    const prefEmail = document.getElementById("pref-email");
    const prefEmailLabel = document.getElementById("pref-email-label");
    const savePrefsBtn = document.getElementById("save-prefs-btn");
    const channelList = document.querySelector("#panel-alerts .channel-list");

    if (!authState.authenticated || !authState.prefs) {
      outBanner.hidden = false;
      inBadge.hidden = true;
      pushBtn.disabled = false;
      testBtn.hidden = true;
      disableBtn.hidden = true;
      if (prefEmail) { prefEmail.checked = false; prefEmail.disabled = true; }
      if (prefEmailLabel) prefEmailLabel.textContent = tr("emailDefaultOnSignedOut") || "Email updates (on once signed in)";
      if (savePrefsBtn) savePrefsBtn.textContent = tr("alertsSignInToSave") || "Sign in to save preferences";
      if (channelList) channelList.classList.add("is-preview");
      return;
    }

    outBanner.hidden = true;
    inBadge.hidden = false;
    if (channelList) channelList.classList.remove("is-preview");
    if (prefEmail) prefEmail.disabled = false;
    if (prefEmailLabel) prefEmailLabel.textContent = tr("emailActiveLabel") || "Email active";
    if (savePrefsBtn) savePrefsBtn.textContent = tr("savePrefsBtn") || "Save alert preferences";
    inText.textContent = "Signed in as " + authState.resident.email;
    const p = authState.prefs;
    selectPresetUi(p.preset);
    document.getElementById("pref-email").checked = Boolean(p.emailEnabled);
    const digestRow = document.getElementById("pref-digest-row");
    const digestCheck = document.getElementById("pref-digest");
    if (digestRow) digestRow.hidden = !CFG.digestEnabled;
    if (digestCheck) digestCheck.checked = Boolean(p.weeklyDigest);

    const browserSupportsPush =
      typeof Notification !== "undefined" &&
      "serviceWorker" in navigator &&
      "PushManager" in window;

    pushBtn.disabled = false;
    if (!browserSupportsPush) {
      pushText.textContent = isAppleMobileBrowser()
        ? "On iPhone or iPad, add " + siteShort + " to your Home Screen first (Share -> Add to Home Screen), then open it from there to enable alerts."
        : "This browser doesn't support Web Push alerts. Try Safari, Chrome, Edge, or Firefox.";
      pushBtn.textContent = tr("enableDeviceBtn") || "Enable on this device";
      testBtn.hidden = p.pushDeviceCount <= 0;
      disableBtn.hidden = p.pushDeviceCount <= 0;
    } else if (p.pushDeviceCount > 0) {
      pushText.textContent = "Active on " + p.pushDeviceCount + (p.pushDeviceCount === 1 ? " device" : " devices") + ". Click 'Send test alert' to verify delivery.";
      pushBtn.textContent = "Add this device";
      testBtn.hidden = false;
      disableBtn.hidden = false;
    } else {
      pushText.textContent = tr("channelPushDesc") || "Instant low-noise browser alerts on Mac, Windows, Android, and iPhone (add to Home Screen on iPhone Safari first).";
      pushBtn.textContent = tr("enableDeviceBtn") || "Enable on this device";
      testBtn.hidden = true;
      disableBtn.hidden = true;
    }
  }

  document.getElementById("save-prefs-btn").addEventListener("click", async () => {
    if (!authState.authenticated) { openAuthModal("login"); return; }
    const statusEl = document.getElementById("prefs-status");
    try {
      const payload = {
        preset: selectedPreset,
        emailEnabled: document.getElementById("pref-email").checked
      };
      const digestCheck = document.getElementById("pref-digest");
      if (CFG.digestEnabled && digestCheck) payload.weeklyDigest = digestCheck.checked;
      await api("/api/notifications/prefs", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      await refreshSession();
      showStatus(statusEl, "Alert preferences saved.", "ok");
    } catch (err) {
      showStatus(statusEl, err.message, "err");
    }
  });

  document.getElementById("push-enable-btn").addEventListener("click", async () => {
    if (!authState.authenticated) { openAuthModal("login"); return; }
    const pushBtn = document.getElementById("push-enable-btn");
    const feedbackEl = document.getElementById("push-feedback") || document.getElementById("prefs-status");
    const siteShort = CFG.shortName || "this site";

    if (typeof Notification === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window)) {
      if (isAppleMobileBrowser()) {
        openInstallModal({
          os: "ios",
          context: "One quick step first: iPhone and iPad need " + siteShort + " on your Home Screen before phone notifications can turn on."
        });
        showStatus(feedbackEl, "Add " + siteShort + " to your Home Screen first (see the 3-step guide), then open it from your Home Screen to turn on alerts.", "ok");
        return;
      }
      showStatus(feedbackEl, "This browser doesn't support Web Push notifications. Try Chrome, Safari, Edge, or Firefox.", "err");
      return;
    }

    if (Notification.permission === "denied") {
      showStatus(feedbackEl, "Notifications are currently blocked for this site in your browser settings. Allow notifications for this site and tap Enable again.", "err");
      return;
    }

    const origLabel = pushBtn.textContent;
    pushBtn.disabled = true;
    pushBtn.textContent = "Enabling...";
    try {
      const perm = Notification.permission === "granted"
        ? "granted"
        : await Notification.requestPermission();
      if (perm !== "granted") {
        showStatus(feedbackEl, "Notifications weren't allowed. You can turn them on anytime in your browser site settings.", "err");
        return;
      }

      if (!notifConfig.vapidPublicKey) {
        const freshCfg = await api("/api/notifications/config").catch(() => null);
        if (freshCfg) notifConfig = freshCfg;
      }
      if (!notifConfig.pushSupported || !notifConfig.vapidPublicKey) {
        showStatus(feedbackEl, "Push notifications aren't configured on the server yet.", "err");
        return;
      }

      await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      const readyReg = await navigator.serviceWorker.ready;
      const appServerKey = urlBase64ToUint8Array(notifConfig.vapidPublicKey);
      let sub = await readyReg.pushManager.getSubscription();
      if (!sub) {
        sub = await readyReg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey
        });
      }
      await api("/api/notifications/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sub.toJSON())
      });
      await refreshSession();
      showStatus(feedbackEl, "Notifications enabled on this device. Tap 'Send test alert' to verify delivery.", "ok");
    } catch (err) {
      showStatus(feedbackEl, (err && err.message) || "Could not enable notifications on this device.", "err");
    } finally {
      pushBtn.disabled = false;
      if (pushBtn.textContent === "Enabling...") pushBtn.textContent = origLabel;
      syncAlertsUi();
    }
  });

  document.getElementById("push-test-btn").addEventListener("click", async () => {
    const feedbackEl = document.getElementById("push-feedback") || document.getElementById("prefs-status");
    try {
      const res = await api("/api/notifications/test-push", { method: "POST" });
      showStatus(feedbackEl, "Sent test notification to " + res.delivered + " of " + res.totalDevices + " device(s).", "ok");
    } catch (err) {
      showStatus(feedbackEl, err.message, "err");
    }
  });

  document.getElementById("push-disable-btn").addEventListener("click", async () => {
    const feedbackEl = document.getElementById("push-feedback") || document.getElementById("prefs-status");
    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      let endpoint = null;
      if (reg) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          endpoint = sub.endpoint;
          await sub.unsubscribe().catch(() => {});
        }
      }
      await api("/api/notifications/push/subscribe", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint })
      });
      await refreshSession();
      showStatus(feedbackEl, "Desktop and mobile notifications turned off for this device.", "ok");
    } catch (err) {
      showStatus(feedbackEl, err.message, "err");
    }
  });

  // -------------------------------------------------------------------------
  // ADMIN PANEL
  // -------------------------------------------------------------------------
  let lastCsvPreview = null;
  let rosterItems = [];
  let rosterRequestSeq = 0;
  let rosterSearchTimer = 0;
  let activeActionCtx = null;

  function renderAuditLogs(logs) {
    const auditBody = document.getElementById("adm-audit-body");
    if (!auditBody) return;
    if (!logs || logs.length === 0) {
      auditBody.innerHTML = '<tr><td colspan="5" style="color:var(--muted);">No governance actions logged yet.</td></tr>';
      return;
    }
    auditBody.innerHTML = logs
      .map(
        (l) =>
          "<tr><td>" +
          escapeHtml((l.created_at || "").slice(0, 16).replace("T", " ")) +
          "</td><td>" +
          escapeHtml(l.actor_email || "-") +
          ' <span class="adm-role-badge">' +
          escapeHtml(l.actor_role || "") +
          "</span></td><td><code>" +
          escapeHtml(l.action || "") +
          "</code></td><td>" +
          escapeHtml(l.target_label || l.target_id || "-") +
          "</td><td>" +
          escapeHtml(l.reason || "-") +
          "</td></tr>"
      )
      .join("");
  }

  async function loadAdminAuditLogs() {
    if (!authState.authenticated || (authState.resident.role !== "admin" && authState.resident.role !== "board")) return;
    const action = document.getElementById("adm-audit-filter").value;
    const qs = action ? "?action=" + encodeURIComponent(action) + "&limit=50" : "?limit=50";
    try {
      const data = await api("/api/admin/audit-logs" + qs);
      renderAuditLogs(data.logs || []);
    } catch (err) {
      const body = document.getElementById("adm-audit-body");
      if (body) body.innerHTML = '<tr><td colspan="5" style="color:var(--err-ink);">Could not load audit log: ' + escapeHtml((err && err.message) || "request failed") + "</td></tr>";
    }
  }

  function closeGovernanceAction() {
    activeActionCtx = null;
    document.getElementById("adm-action-panel").hidden = true;
    document.getElementById("adm-action-status").hidden = true;
  }

  function openGovernanceAction(mode, residentId) {
    const target = rosterItems.find((r) => r.id === residentId);
    if (!target) return;
    activeActionCtx = { mode, target };
    const panel = document.getElementById("adm-action-panel");
    const titleEl = document.getElementById("adm-action-title");
    const summaryEl = document.getElementById("adm-action-summary");
    const roleWrap = document.getElementById("adm-action-role-wrap");
    const privWrap = document.getElementById("adm-action-privacy-wrap");
    const reasonEl = document.getElementById("adm-action-reason");
    const submitBtn = document.getElementById("adm-action-submit");
    document.getElementById("adm-action-status").hidden = true;
    reasonEl.value = "";
    reasonEl.minLength = mode === "privacy" ? 8 : 4;
    roleWrap.hidden = true;
    privWrap.hidden = true;
    submitBtn.className = "btn-portal";

    if (mode === "role") {
      titleEl.textContent = "Change role for " + target.fullName;
      summaryEl.textContent =
        target.email + " currently has the " + target.role + " role. Demoting an admin or board member revokes their active sessions.";
      document.getElementById("adm-action-role").value = target.role;
      roleWrap.hidden = false;
      submitBtn.textContent = "Apply role change";
    } else if (mode === "revoke") {
      titleEl.textContent = "Revoke sessions for " + target.fullName;
      summaryEl.textContent =
        "Immediately signs out " + target.activeSessions + " active session(s) and invalidates pending sign-in codes for " + target.email + ".";
      submitBtn.textContent = "Revoke all sessions";
    } else if (mode === "offboard") {
      titleEl.textContent = "Offboard " + target.fullName;
      summaryEl.textContent =
        "Archives " + target.email + ", revokes all sessions and push devices, turns off alert emails, and archives " +
        target.household.addressLine + " if no active residents remain. Historical update attribution stays intact.";
      submitBtn.textContent = "Offboard resident";
    } else if (mode === "restore") {
      titleEl.textContent = "Restore " + target.fullName;
      summaryEl.textContent =
        "Reactivates " + target.email + " with the resident role. Household visibility stays off until they sign in and opt in.";
      submitBtn.textContent = "Restore resident";
    } else if (mode === "privacy") {
      titleEl.textContent = "Privacy override for " + target.household.addressLine;
      summaryEl.textContent = "Household: " + target.household.displayName + ". Uncheck switches to suppress visibility, or lock visibility.";
      const hh = target.household;
      const setOpt = (id, cur) => {
        const el = document.getElementById(id);
        el.checked = Boolean(cur);
        el.disabled = !cur;
      };
      setOpt("adm-priv-dir", hh.showInDirectory);
      setOpt("adm-priv-map", hh.showOnMap);
      setOpt("adm-priv-email", hh.showEmail);
      setOpt("adm-priv-phone", hh.showPhone);
      document.getElementById("adm-priv-lock").checked = Boolean(hh.privacyLocked);
      document.getElementById("adm-priv-clear-bio").checked = false;
      document.getElementById("adm-priv-clear-committee").checked = false;
      privWrap.hidden = false;
      submitBtn.textContent = "Apply privacy override";
    }

    panel.hidden = false;
    setTimeout(() => {
      (mode === "role" ? document.getElementById("adm-action-role") : reasonEl).focus();
    }, 20);
  }

  async function loadAdminRoster() {
    if (!authState.authenticated || (authState.resident.role !== "admin" && authState.resident.role !== "board")) return;
    const status = document.getElementById("adm-roster-status").value;
    const q = document.getElementById("adm-roster-search").value.trim();
    const qs = "?status=" + encodeURIComponent(status) + (q ? "&q=" + encodeURIComponent(q) : "");
    const requestSeq = ++rosterRequestSeq;
    const noteEl = document.getElementById("adm-roster-note");
    const isFullAdmin = authState.resident.role === "admin";
    noteEl.textContent = isFullAdmin
      ? "Site admins can promote/demote roles (last active admin cannot be removed), revoke sessions, offboard moved-out homes, or suppress directory visibility."
      : "Signed in as Board member (read-only governance view). Role changes, session revocation, offboarding, and privacy overrides require Site Admin.";

    try {
      const data = await api("/api/admin/residents" + qs);
      if (requestSeq !== rosterRequestSeq) return; // a newer search superseded this response
      rosterItems = data.residents || [];
      const body = document.getElementById("adm-roster-body");
      if (rosterItems.length === 0) {
        body.innerHTML = '<tr><td colspan="5" style="color:var(--muted);">No matching residents found.</td></tr>';
        return;
      }
      body.innerHTML = rosterItems
        .map((r) => {
          const hh = r.household;
          const vis = [
            hh.showInDirectory ? "Dir" : "",
            hh.showOnMap ? "Map" : "",
            hh.showEmail ? "Email" : "",
            hh.showPhone ? "Phone" : "",
            hh.privacyLocked ? "Locked" : "",
          ]
            .filter(Boolean)
            .join(", ") || "Hidden";
          const roleClass =
            r.status === "archived"
              ? "adm-role-badge adm-role-badge--archived"
              : r.role === "admin"
                ? "adm-role-badge adm-role-badge--admin"
                : r.role === "board"
                  ? "adm-role-badge adm-role-badge--board"
                  : "adm-role-badge";
          const roleLabel = r.status === "archived" ? "archived" : r.role;
          let actionsHtml = '<span style="color:var(--muted);">Read-only</span>';
          if (isFullAdmin) {
            if (r.status === "active") {
              actionsHtml =
                '<div class="adm-actions-cell">' +
                '<button class="adm-mini-btn" type="button" data-gov="role" data-rid="' + escapeHtml(r.id) + '">Role</button>' +
                '<button class="adm-mini-btn" type="button" data-gov="revoke" data-rid="' + escapeHtml(r.id) + '">Revoke</button>' +
                '<button class="adm-mini-btn" type="button" data-gov="privacy" data-rid="' + escapeHtml(r.id) + '">Privacy</button>' +
                '<button class="adm-mini-btn adm-mini-btn--danger" type="button" data-gov="offboard" data-rid="' + escapeHtml(r.id) + '">Offboard</button>' +
                "</div>";
            } else {
              actionsHtml =
                '<div class="adm-actions-cell">' +
                '<button class="adm-mini-btn" type="button" data-gov="restore" data-rid="' + escapeHtml(r.id) + '">Restore</button>' +
                "</div>";
            }
          }
          return (
            "<tr><td><strong>" +
            escapeHtml(r.fullName) +
            '</strong><div style="color:var(--muted);">' +
            escapeHtml(r.email) +
            "</div></td><td><div>" +
            escapeHtml(hh.addressLine) +
            '</div><div style="color:var(--muted);">' +
            escapeHtml(vis) +
            '</div></td><td><span class="' +
            roleClass +
            '">' +
            escapeHtml(roleLabel) +
            "</span></td><td>" +
            escapeHtml(String(r.activeSessions || 0)) +
            "</td><td>" +
            actionsHtml +
            "</td></tr>"
          );
        })
        .join("");
    } catch (err) {
      if (requestSeq !== rosterRequestSeq) return;
      const body = document.getElementById("adm-roster-body");
      if (body) body.innerHTML = '<tr><td colspan="5" style="color:var(--err-ink);">Could not load resident roster: ' + escapeHtml((err && err.message) || "request failed") + "</td></tr>";
    }
  }

  async function updateRecipientPreview() {
    const box = document.getElementById("pub-preview-box");
    try {
      const cat = document.getElementById("pub-category").value;
      const p = await api("/api/admin/updates/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category: cat })
      });
      box.textContent =
        "Matched active neighbors: " + p.matchedResidents + " · Emails: " + p.emailCount + " · Push devices: " + p.pushCount;
    } catch (_) {}
  }

  async function loadAdminOverview() {
    if (!authState.authenticated || (authState.resident.role !== "admin" && authState.resident.role !== "board")) return;
    try {
      const data = await api("/api/admin/overview");
      document.getElementById("adm-stat-hh").textContent = data.stats.households;
      document.getElementById("adm-stat-res").textContent = data.stats.residents;
      document.getElementById("adm-stat-push").textContent = data.stats.push_devices;
      document.getElementById("adm-stat-req").textContent = data.stats.pending_requests;

      const banner = document.getElementById("adm-stewardship-banner");
      const activeAdmins = Number(data.stats.active_admins || 0);
      const activeBoard = Number(data.stats.active_board || 0);
      const archivedRes = Number(data.stats.archived_residents || 0);
      const roleTitle = data.currentRole === "admin" ? "Site admin" : "Board member";
      const warnSuffix =
        activeAdmins < 2
          ? " Warning: only 1 active admin exists. Promote a second board member before handing off."
          : "";
      if (banner) {
        banner.textContent =
          "Signed in as " + roleTitle + " · " + activeAdmins + " active admin(s), " +
          activeBoard + " board member(s), " + archivedRes + " archived resident(s)." + warnSuffix;
        banner.className = "status-msg adm-stewardship-bar" + (activeAdmins < 2 ? " is-warn" : "");
        banner.hidden = false;
      }

      const reqList = document.getElementById("adm-requests-list");
      if (!data.pendingRequests || data.pendingRequests.length === 0) {
        reqList.innerHTML = '<p style="font-size:0.9rem;color:var(--muted);">No pending requests right now.</p>';
      } else {
        reqList.innerHTML = "";
        data.pendingRequests.forEach((r) => {
          const row = document.createElement("div");
          row.className = "req-row";
          row.innerHTML =
            '<div><strong>' + escapeHtml(r.full_name) + '</strong><div style="font-size:0.84rem;color:var(--muted);">' +
            escapeHtml(r.address_line) + " &middot; " + escapeHtml(r.email) +
            (r.opt_in_directory ? " &middot; Directory opt-in" : " &middot; Hidden by default") +
            "</div></div>" +
            '<div style="display:flex;gap:8px;"><button class="btn-portal btn-portal--pine" type="button" data-approve="' + escapeHtml(r.id) + '">Approve</button>' +
            '<button class="btn-ghost" type="button" data-deny="' + escapeHtml(r.id) + '">Deny</button></div>';
          reqList.appendChild(row);
        });
        reqList.querySelectorAll("[data-approve]").forEach((b) => {
          b.addEventListener("click", async () => {
            await api("/api/admin/access-requests/" + b.dataset.approve + "/decision", {
              method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "approve" })
            });
            loadAdminOverview();
          });
        });
        reqList.querySelectorAll("[data-deny]").forEach((b) => {
          b.addEventListener("click", async () => {
            await api("/api/admin/access-requests/" + b.dataset.deny + "/decision", {
              method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "deny" })
            });
            loadAdminOverview();
          });
        });
      }

      const logBody = document.getElementById("adm-logs-body");
      if (data.recentLogs && data.recentLogs.length > 0) {
        logBody.innerHTML = data.recentLogs
          .map((l) => "<tr><td>" + escapeHtml((l.created_at || "").slice(5, 16)) + "</td><td>" + escapeHtml(l.channel) + "</td><td>" + escapeHtml(l.status) + "</td><td>" + escapeHtml(l.email || "-") + "</td></tr>")
          .join("");
      }
      renderAuditLogs(data.recentAuditLogs || []);
    } catch (_) {}
    loadAdminRoster();
    updateRecipientPreview();
  }

  document.getElementById("adm-roster-body").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-gov]");
    if (!btn) return;
    openGovernanceAction(btn.dataset.gov, btn.dataset.rid);
  });
  document.getElementById("adm-action-cancel").addEventListener("click", closeGovernanceAction);
  document.getElementById("adm-action-close-btn").addEventListener("click", closeGovernanceAction);
  document.getElementById("adm-roster-status").addEventListener("change", loadAdminRoster);
  document.getElementById("adm-roster-search").addEventListener("input", () => {
    clearTimeout(rosterSearchTimer);
    rosterSearchTimer = setTimeout(loadAdminRoster, 250);
  });
  document.getElementById("adm-roster-refresh").addEventListener("click", loadAdminRoster);
  document.getElementById("adm-audit-filter").addEventListener("change", loadAdminAuditLogs);
  document.getElementById("adm-audit-refresh").addEventListener("click", loadAdminAuditLogs);

  document.getElementById("adm-action-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!activeActionCtx) return;
    const { mode, target } = activeActionCtx;
    const reason = document.getElementById("adm-action-reason").value.trim();
    const statusEl = document.getElementById("adm-action-status");
    try {
      let res;
      if (mode === "role") {
        res = await api("/api/admin/residents/" + encodeURIComponent(target.id) + "/role", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role: document.getElementById("adm-action-role").value, reason })
        });
      } else if (mode === "revoke") {
        res = await api("/api/admin/residents/" + encodeURIComponent(target.id) + "/revoke-sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason })
        });
      } else if (mode === "offboard") {
        res = await api("/api/admin/residents/" + encodeURIComponent(target.id) + "/offboard", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason })
        });
      } else if (mode === "restore") {
        res = await api("/api/admin/residents/" + encodeURIComponent(target.id) + "/restore", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason })
        });
      } else if (mode === "privacy") {
        const payload = { reason };
        if (target.household.showInDirectory && !document.getElementById("adm-priv-dir").checked) payload.showInDirectory = false;
        if (target.household.showOnMap && !document.getElementById("adm-priv-map").checked) payload.showOnMap = false;
        if (target.household.showEmail && !document.getElementById("adm-priv-email").checked) payload.showEmail = false;
        if (target.household.showPhone && !document.getElementById("adm-priv-phone").checked) payload.showPhone = false;
        payload.privacyLocked = document.getElementById("adm-priv-lock").checked;
        payload.clearBioNote = document.getElementById("adm-priv-clear-bio").checked;
        payload.clearCommitteeRole = document.getElementById("adm-priv-clear-committee").checked;
        res = await api("/api/admin/households/" + encodeURIComponent(target.householdId) + "/privacy", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
      }

      closeGovernanceAction();
      if (res && (res.selfDemoted || res.selfRevoked)) {
        await refreshSession();
        showTab("season", true);
        return;
      }
      await loadAdminOverview();
      if (mapMode === "directory") loadDirectory();
    } catch (err) {
      showStatus(statusEl, err.message, "err");
    }
  });

  document.getElementById("pub-category").addEventListener("change", updateRecipientPreview);
  document.getElementById("admin-publish-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("pub-status");
    try {
      await api("/api/admin/updates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: document.getElementById("pub-title").value,
          category: document.getElementById("pub-category").value,
          authorLabel: document.getElementById("pub-author").value,
          isOfficial: document.getElementById("pub-official").checked,
          aiAssisted: document.getElementById("pub-ai").checked,
          sendNotifications: document.getElementById("pub-notify").checked,
          bodyText: document.getElementById("pub-body").value
        })
      });
      document.getElementById("pub-title").value = "";
      document.getElementById("pub-body").value = "";
      showStatus(statusEl, "Published! Updates and notifications are dispatching.", "ok");
      loadLiveUpdates(true);
      loadAdminOverview();
    } catch (err) {
      showStatus(statusEl, err.message, "err");
    }
  });

  function resetCsvPreview() {
    lastCsvPreview = null;
    document.getElementById("adm-import-btn").disabled = true;
    document.getElementById("adm-import-preview").hidden = true;
    document.getElementById("adm-import-preview").innerHTML = "";
  }

  document.getElementById("adm-csv-file").addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      document.getElementById("adm-csv-text").value = String(reader.result || "");
      resetCsvPreview();
    };
    reader.readAsText(file);
  });
  document.getElementById("adm-csv-text").addEventListener("input", resetCsvPreview);
  document.getElementById("adm-import-hidden").addEventListener("change", resetCsvPreview);

  document.getElementById("adm-import-preview-btn").addEventListener("click", async () => {
    const csv = document.getElementById("adm-csv-text").value.trim();
    const statusEl = document.getElementById("adm-import-status");
    const previewBox = document.getElementById("adm-import-preview");
    const applyBtn = document.getElementById("adm-import-btn");
    const initialVisibility = document.getElementById("adm-import-hidden").checked ? "hidden" : "directory";
    if (!csv) { showStatus(statusEl, "Choose or paste a CSV file first.", "err"); return; }
    statusEl.hidden = true;
    try {
      const res = await api("/api/admin/directory/import/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csv, initialVisibility })
      });
      lastCsvPreview = res;
      const s = res.summary;
      let html =
        "<div><strong>Dry-run diff preview:</strong> " +
        escapeHtml(String(s.totalParsedRows)) + " rows parsed · " +
        "+" + escapeHtml(String(s.newHouseholds)) + " new households · " +
        escapeHtml(String(s.reactivatedHouseholds)) + " reactivated addresses · " +
        "+" + escapeHtml(String(s.newResidents)) + " new residents · " +
        escapeHtml(String(s.updatedResidents)) + " phone updates · " +
        escapeHtml(String(s.unchangedResidents)) + " unchanged · " +
        escapeHtml(String(s.skippedRows)) + " skipped</div>";

      if (res.warnings && res.warnings.length > 0) {
        html +=
          "<div><strong>Warnings (" + escapeHtml(String(s.warningCount)) + "):</strong><ul class=\"adm-diff-list\">" +
          res.warnings.slice(0, 12).map((w) => "<li>Row " + escapeHtml(String(w.rowNumber)) + ": " + escapeHtml(w.detail) + "</li>").join("") +
          "</ul></div>";
      }

      if (res.missingFromCsv && res.missingFromCsv.length > 0) {
        const canArchive = authState.resident && authState.resident.role === "admin";
        html +=
          "<div><strong>Active residents absent from this CSV (" + escapeHtml(String(res.missingFromCsv.length)) + "):</strong>" +
          (canArchive
            ? ' <span style="color:var(--muted);">Check only confirmed moved-out homes if this is a full roster export.</span>'
            : ' <span style="color:var(--muted);">Site Admin role required to archive moved-out homes.</span>') +
          '<ul class="adm-diff-list">' +
          res.missingFromCsv
            .slice(0, 40)
            .map(
              (m) =>
                "<li>" +
                (canArchive
                  ? '<label class="toggle-label"><input type="checkbox" data-archive-missing value="' + escapeHtml(m.id) + '"><span>'
                  : "<span>") +
                escapeHtml(m.fullName) + " (" + escapeHtml(m.email) + " · " + escapeHtml(m.addressLine) + ")" +
                (canArchive ? "</span></label>" : "</span>") +
                "</li>"
            )
            .join("") +
          "</ul>" +
          (canArchive
            ? '<div class="field-group" style="margin-top:6px;"><label for="adm-import-archive-reason">Offboarding reason (required if any checked)</label><input class="field-input" id="adm-import-archive-reason" placeholder="Moved out per winter roster export"></div>'
            : "") +
          "</div>";
      }

      previewBox.innerHTML = html;
      previewBox.hidden = false;
      applyBtn.disabled = false;
    } catch (err) {
      resetCsvPreview();
      showStatus(statusEl, err.message, "err");
    }
  });

  document.getElementById("adm-import-btn").addEventListener("click", async () => {
    const csv = document.getElementById("adm-csv-text").value.trim();
    const statusEl = document.getElementById("adm-import-status");
    if (!csv || !lastCsvPreview) { showStatus(statusEl, "Run Preview diff before applying import.", "err"); return; }
    const initialVisibility = document.getElementById("adm-import-hidden").checked ? "hidden" : "directory";
    const archiveResidentIds = Array.from(document.querySelectorAll("[data-archive-missing]:checked")).map((el) => el.value);
    const reasonInput = document.getElementById("adm-import-archive-reason");
    const archiveReason = reasonInput ? reasonInput.value.trim() : "";

    try {
      const res = await api("/api/admin/directory/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          csv,
          dryRun: false,
          initialVisibility,
          archiveResidentIds,
          archiveReason
        })
      });
      resetCsvPreview();
      showStatus(
        statusEl,
        "Applied: +" + res.householdsUpserted + " households, " + res.householdsReactivated +
        " reactivated addresses, +" + res.residentsUpserted + " residents, " +
        res.archivedMissingCount + " offboarded (" + res.processed + " rows processed).",
        "ok"
      );
      loadAdminOverview();
      if (mapMode === "directory") loadDirectory();
    } catch (err) {
      showStatus(statusEl, err.message, "err");
    }
  });

  function syncDirectoryBadge(count) {
    const badge = document.getElementById("mode-dir-badge");
    const spotDirCta = document.getElementById("spot-dir-cta");
    if (spotDirCta) spotDirCta.hidden = !(authState.authenticated && currentSpot === "home");
    if (!badge) return;
    if (!authState.authenticated) {
      badge.hidden = true;
      badge.textContent = "";
      return;
    }
    badge.textContent = typeof count === "number" && count > 0 ? String(count) : "Open";
    badge.hidden = false;
  }

  // Accessible photo lightbox (tap any neighborhood/spot photo to inspect closely)
  const photoLightbox = document.getElementById("photo-lightbox");
  const lightboxImg = document.getElementById("lightbox-img");
  const lightboxCap = document.getElementById("lightbox-caption");
  const lightboxClose = document.getElementById("lightbox-close");
  let lastFocusedBeforeLightbox = null;

  function openPhotoLightbox(trigger) {
    if (!photoLightbox || !lightboxImg) return;
    const img = trigger.querySelector("img");
    if (!img || !img.src) return;
    lastFocusedBeforeLightbox = document.activeElement;
    lightboxImg.src = img.currentSrc || img.src;
    lightboxImg.alt = img.alt || "";
    const fig = trigger.closest("figure");
    const capText = fig ? (fig.querySelector("figcaption")?.textContent || "").replace(/\s+/g, " ").trim() : img.alt;
    if (lightboxCap) lightboxCap.textContent = capText || img.alt || "";
    photoLightbox.hidden = false;
    syncModalInert();
    if (lightboxClose) setTimeout(() => lightboxClose.focus(), 20);
  }

  function closePhotoLightbox() {
    if (!photoLightbox || photoLightbox.hidden) return;
    photoLightbox.hidden = true;
    syncModalInert();
    if (lastFocusedBeforeLightbox && typeof lastFocusedBeforeLightbox.focus === "function") {
      lastFocusedBeforeLightbox.focus();
      lastFocusedBeforeLightbox = null;
    }
  }

  if (lightboxClose) lightboxClose.addEventListener("click", closePhotoLightbox);
  if (photoLightbox) {
    photoLightbox.addEventListener("click", (e) => {
      if (e.target === photoLightbox) closePhotoLightbox();
    });
    photoLightbox.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); closePhotoLightbox(); }
      else if (e.key === "Tab" && lightboxClose) { e.preventDefault(); lightboxClose.focus(); }
    });
  }
  document.addEventListener("click", (e) => {
    const zoomBtn = e.target.closest("[data-zoom-photo]");
    if (zoomBtn) {
      e.preventDefault();
      openPhotoLightbox(zoomBtn);
    }
  });

  // -------------------------------------------------------------------------
  // SESSION BOOTSTRAP & HASH ROUTING
  // -------------------------------------------------------------------------
  async function refreshSession() {
    try {
      authState = await api("/api/auth/me");
    } catch (_) {
      authState = { authenticated: false };
    }
    const authBtn = document.getElementById("auth-btn");
    const authDot = document.getElementById("auth-dot");
    const authIco = document.getElementById("auth-ico");
    const authLabel = document.getElementById("auth-btn-label");
    const adminTab = document.getElementById("admin-tab-btn");
    if (authState.authenticated && authState.resident) {
      const first = (authState.resident.fullName || "Home").split(" ")[0];
      authLabel.textContent = first;
      authBtn.classList.add("btn-auth-signed");
      authBtn.setAttribute("title", "Signed in as " + authState.resident.email);
      authDot.removeAttribute("hidden");
      authIco.setAttribute("hidden", "");
      const isAdmin = authState.resident.role === "admin" || authState.resident.role === "board";
      adminTab.hidden = !isAdmin;
      document.getElementById("pub-author").value = authState.resident.fullName;
      if (!isAdmin && !document.getElementById("panel-admin").hidden) showTab("season", true);
    } else {
      authLabel.textContent = tr("signIn") || "Sign in";
      authBtn.classList.remove("btn-auth-signed");
      authBtn.removeAttribute("title");
      authDot.setAttribute("hidden", "");
      authIco.removeAttribute("hidden");
      adminTab.hidden = true;
      rosterItems = [];
      closeGovernanceAction();
      if (!document.getElementById("panel-admin").hidden) showTab("season", true);
    }
    syncAlertsUi();
    syncDirectoryBadge(directoryHomes.length);
    if (mapMode === "directory") loadDirectory();
  }

  function applyHash() {
    const h = (location.hash || "").replace("#", "");
    if (h === "directory") { showTab("map", false); setMapMode("directory"); }
    else if (h === "map") { showTab("map", false); setMapMode("public"); }
    else if (h === "answers") { showTab("answers", false); }
    else if (h === "alerts") { showTab("alerts", false); }
    else if (h === "admin") { showTab("admin", false); }
    else if (h === "season") { showTab("season", false); }
  }
  window.addEventListener("hashchange", applyHash);

  // Live neighborhood weather & trail telemetry
  // Header weather: light snow or rain drifts across the header only while it's actually falling.
  // Decorative; reduced motion turns it off.
  function applyHeaderWeather(t) {
    const fx = document.getElementById("header-fx");
    if (!fx) return;
    fx.textContent = "";
    const sky = (t && t.sky) || "";
    const kind = /snow/i.test(sky) ? "flake" : (/rain|drizzle|shower/i.test(sky) ? "drop" : "");
    if (!kind) return;
    const heavy = /heavy/i.test(sky);
    const count = kind === "flake" ? (heavy ? 34 : 20) : (heavy ? 40 : 24);
    for (let i = 0; i < count; i++) {
      const el = document.createElement("span");
      el.className = "fx-" + kind;
      el.style.left = (Math.random() * 100).toFixed(2) + "%";
      if (kind === "flake") {
        el.style.setProperty("--fx-size", (2 + Math.random() * 3).toFixed(1) + "px");
        el.style.setProperty("--fx-dur", (5 + Math.random() * 5).toFixed(2) + "s");
        el.style.setProperty("--fx-drift", (Math.random() * 30 - 10).toFixed(0) + "px");
      } else {
        el.style.setProperty("--fx-dur", (0.9 + Math.random() * 0.7).toFixed(2) + "s");
        el.style.setProperty("--fx-drift", "-6px");
      }
      el.style.setProperty("--fx-delay", (-Math.random() * 10).toFixed(2) + "s");
      fx.appendChild(el);
    }
  }

  window.SITE_TELEMETRY.load().then((t) => {
    liveTelemetry = t;
    applyHeaderWeather(t);
    if (!t || !t.ok) {
      document.getElementById("pulse-wx").textContent = "Live weather offline";
      return;
    }
    const rawWind = t.trailWind || "";
    const shortWind = rawWind.replace(", headwind back", "").replace(", tailwind back", "");
    const windParts = shortWind.split(" (");
    const soilParts = t.soil.short.split(" (");
    const trailPrefix = ((CFG.telemetry && CFG.telemetry.trailLabel) || "Trail") + ": ";
    const setSplitMono = (el, prefix, main, detail) => {
      el.textContent = prefix + main;
      if (detail) {
        const sp = document.createElement("span");
        sp.className = "hide-sm";
        sp.textContent = " (" + detail;
        el.appendChild(sp);
      }
    };
    document.getElementById("pulse-dot").className = "pulse-dot " + (t.watch.level || "calm");
    // Calm "No ..." notes are useful on a wide screen but just noise on a phone.
    const wxEl = document.getElementById("pulse-wx");
    const wxItem = wxEl ? wxEl.closest(".pulse-item") : null;
    wxEl.textContent = t.tempF + "°F, " + String(t.sky || "").toLowerCase();
    let hasVisibleMobileWatch = false;
    String(t.watch.short || "").split(" · ").filter(Boolean).forEach((part) => {
      const sp = document.createElement("span");
      if (/^No\b/.test(part)) sp.className = "hide-sm";
      else hasVisibleMobileWatch = true;
      sp.textContent = " · " + part;
      wxEl.appendChild(sp);
    });
    if (wxItem) wxItem.classList.toggle("has-watch", hasVisibleMobileWatch);
    setSplitMono(document.getElementById("pulse-wind"), trailPrefix, windParts[0], windParts[1]);
    document.getElementById("pulse-lights").textContent = "Bike lights: " + t.bikeLights;
    setSplitMono(document.getElementById("pulse-soil"), "Soil: ", soilParts[0], soilParts[1]);
    renderLiveForSpot(currentSpot);
  });

  // -------------------------------------------------------------------------
  // MULTILINGUAL ENGINE (EN / ES / ZH / HI)
  // -------------------------------------------------------------------------
  const langBtn = document.getElementById("lang-btn");
  const langBtnCode = document.getElementById("lang-btn-code");
  const langMenu = document.getElementById("lang-menu");
  const langOpts = Array.from(document.querySelectorAll("[data-lang]"));
  const qaOriginalEn = Array.from(document.querySelectorAll("#qa-list .qa-item")).map((item) => {
    const titleSpan = item.querySelector("summary .qa-summary-left > span:last-child");
    const bodyEl = item.querySelector(".qa-body");
    return { q: titleSpan ? titleSpan.textContent : "", body: bodyEl ? bodyEl.innerHTML : "" };
  });

  function closeLangMenu(restoreFocus) {
    if (!langMenu || langMenu.hidden) return;
    langMenu.hidden = true;
    if (langBtn) {
      langBtn.setAttribute("aria-expanded", "false");
      if (restoreFocus) langBtn.focus();
    }
  }

  function applyLang(code, persist) {
    const valid = LANG_META[code] ? code : "en";
    currentLang = valid;
    const meta = LANG_META[valid];
    document.documentElement.setAttribute("lang", meta.htmlLang);
    document.title = tr("pageTitle");
    if (langBtnCode) langBtnCode.textContent = meta.short;
    if (langBtn) langBtn.setAttribute("aria-label", meta.short + ", Language: " + meta.native);
    const langBtnSr = document.getElementById("lang-btn-sr");
    if (langBtnSr) langBtnSr.textContent = " (Language: " + meta.native + ")";
    langOpts.forEach((opt) => {
      opt.setAttribute("aria-checked", opt.dataset.lang === valid ? "true" : "false");
    });

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      if (el.id === "auth-btn-label" && authState.authenticated) return;
      const val = tr(el.dataset.i18n);
      if (val) el.textContent = val;
    });
    document.querySelectorAll("[data-i18n-html]").forEach((el) => {
      const val = tr(el.dataset.i18nHtml);
      if (val) el.innerHTML = val;
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const val = tr(el.dataset.i18nPlaceholder);
      if (val) el.setAttribute("placeholder", val);
    });

    // Dynamic stateful controls
    if (playLbl && audio) {
      playLbl.textContent = audio.paused ? (audio.ended ? tr("replay") : tr("listen")) : tr("pause");
    }
    syncFollowButton();
    syncAudioNoteCopy();
    syncAlertsUi();
    if (expandBtn) expandBtn.textContent = allExpanded ? tr("collapseAll") : tr("expandAll");
    syncTextSizeUi();
    syncThemeCycleLabel();

    // Rebuild synced read-along letter in selected language
    buildSyncedLetter(valid);
    normalizeExternalLinksForTouch(document);

    // Update Q&A cards losslessly (falling back to English if custom FAQ item has no translation)
    const qaCards = document.querySelectorAll("#qa-list .qa-item");
    const qaLoc = valid === "en" ? qaOriginalEn : (QA_TRANSLATIONS[valid] || qaOriginalEn);
    qaCards.forEach((item, idx) => {
      const src = qaLoc[idx] || qaOriginalEn[idx];
      if (!src) return;
      const titleSpan = item.querySelector("summary .qa-summary-left > span:last-child");
      const bodyEl = item.querySelector(".qa-body");
      if (titleSpan) titleSpan.textContent = src.q;
      if (bodyEl) bodyEl.innerHTML = src.body;
    });

    // Update active Map spot detail card only if Map has already been initialized/viewed
    if (mapInitializedOnce) selectSpot(currentSpot, false);

    if (persist) {
      try { localStorage.setItem(STORAGE_PREFIX + "_lang", valid); } catch (_) {}
      announce(meta.announce);
    }
  }

  if (langBtn && langMenu) {
    langBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = langMenu.hidden;
      langMenu.hidden = !willOpen;
      langBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
      if (willOpen) {
        langMenu.classList.remove("is-align-right");
        const rect = langMenu.getBoundingClientRect();
        if (rect.right > window.innerWidth - 12 && rect.left > 140) {
          langMenu.classList.add("is-align-right");
        }
        const cur = langMenu.querySelector('[aria-checked="true"]') || langOpts[0];
        if (cur) cur.focus();
      }
    });
    langOpts.forEach((opt) => {
      opt.addEventListener("click", () => {
        applyLang(opt.dataset.lang, true);
        closeLangMenu(true);
      });
    });
    document.addEventListener("click", (e) => {
      if (!langMenu.hidden && !e.target.closest(".lang-menu-wrap")) closeLangMenu(false);
    });
    document.addEventListener("keydown", (e) => {
      if (!langMenu.hidden && e.key === "Escape") {
        e.preventDefault();
        closeLangMenu(true);
      }
    });
  }
  let savedLang = "en";
  try { savedLang = localStorage.getItem(STORAGE_PREFIX + "_lang") || "en"; } catch (_) {}
  applyLang(savedLang, false);

  // -------------------------------------------------------------------------
  // WEBMCP (W3C READ-ONLY PUBLIC TOOLS FOR IN-BROWSER AI AGENTS)
  // Strictly public read-only helpers only: never exposes resident directory,
  // authentication, privacy controls, or admin mutations to browser agents.
  // -------------------------------------------------------------------------
  if (typeof document !== "undefined" && document.modelContext && typeof document.modelContext.registerTool === "function") {
    try {
      document.modelContext.registerTool({
        name: "search_neighborhood_faq",
        description: "Search public neighborhood Q&A answers (dues, snow plowing, trash, ARC, ponds, trails) and highlight matching items on the page.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keyword or question to filter answers (omit to list all public FAQs)." }
          }
        },
        execute: async (args) => {
          const q = (args && typeof args.query === "string" ? args.query : "").trim();
          showTab("answers", false, false);
          const input = document.getElementById("q-search");
          if (input) {
            input.value = q;
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
          const matches = Array.from(document.querySelectorAll("#qa-list .qa-item"))
            .filter((el) => !el.hidden)
            .map((el) => ({
              question: (el.querySelector("summary") ? el.querySelector("summary").textContent : "").trim(),
              answer: (el.querySelector(".qa-body") ? el.querySelector(".qa-body").textContent : "").trim()
            }));
          return JSON.stringify({ query: q || null, matchCount: matches.length, items: matches });
        }
      });

      document.modelContext.registerTool({
        name: "get_live_conditions",
        description: "Get live hyperlocal weather, trail wind direction, sunset/bike-lights time, soil temperature, air quality, and active NWS alerts.",
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          const data = await fetch("/api/telemetry").then((r) => r.json()).catch(() => ({ ok: false }));
          return JSON.stringify(data);
        }
      });

      document.modelContext.registerTool({
        name: "select_map_spot",
        description: "Focus a public neighborhood map spot (e.g. alleys, ponds, parks) and return who maintains it plus seasonal notes. Never accesses resident home pins.",
        inputSchema: {
          type: "object",
          properties: {
            spot_id: { type: "string", description: "Public map spot ID or keyword (omit to list available public spot IDs)." }
          }
        },
        execute: async (args) => {
          const raw = (args && typeof args.spot_id === "string" ? args.spot_id : "").trim().toLowerCase();
          const pills = Array.from(document.querySelectorAll("#public-pills [data-pick]"));
          const ids = pills.map((p) => p.dataset.pick);
          if (!raw) return JSON.stringify({ availableSpotIds: ids });
          const match = ids.find((id) => id.toLowerCase() === raw || id.toLowerCase().includes(raw));
          if (!match) return JSON.stringify({ found: false, availableSpotIds: ids });
          showTab("map", false, false);
          setMapMode("public");
          selectSpot(match, true);
          return JSON.stringify({
            found: true,
            spotId: match,
            name: (document.getElementById("p-name")?.textContent || "").trim(),
            tag: (document.getElementById("p-tag")?.textContent || "").trim(),
            owner: (document.getElementById("p-owner")?.textContent || "").trim(),
            contact: (document.getElementById("p-contact")?.textContent || "").trim(),
            detail: (document.getElementById("p-detail")?.textContent || "").trim(),
            season: (document.getElementById("p-season")?.textContent || "").trim()
          });
        }
      });

      document.modelContext.registerTool({
        name: "get_upcoming_dates_and_contacts",
        description: "Get upcoming public neighborhood dates and verified who-to-call phone numbers.",
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          const dates = Array.from(document.querySelectorAll(".date-table tbody tr")).map((tr) => ({
            when: (tr.querySelector("th")?.textContent || "").trim(),
            detail: (tr.querySelector("td")?.textContent || "").replace(/\s+/g, " ").trim()
          }));
          const contacts = Array.from(document.querySelectorAll(".phone-list .phone-row")).map((row) => ({
            label: (row.querySelector(".phone-org")?.textContent || "").replace(/\s+/g, " ").trim(),
            value: (row.querySelector("a")?.textContent || "").trim()
          }));
          return JSON.stringify({ dates, contacts });
        }
      });
    } catch (_) {}
  }

  // Boot
  Promise.all([
    api("/api/notifications/config").then((cfg) => { notifConfig = cfg; syncAlertsUi(); }).catch(() => {}),
    refreshSession(),
    loadLiveUpdates()
  ]).then(() => {
    syncAlertsUi();
    applyHash();
  });
})();
