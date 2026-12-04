/* Glonari Homes — Gia chat (FAQs page).
   Connection logic is carried over from gia-test.html: Supabase anonymous guest sign-in behind Cloudflare Turnstile,
   then POST to the Edge Function gia-chat-public with {message, history}. Conversation memory lives in this
   page's memory only (no storage of any kind). Supabase / Turnstile load on first use. */
(() => {
  "use strict";
  const SUPABASE_URL = "https://ujpzpyshvxutvhyyfcbe.supabase.co";
  const SUPABASE_KEY = "sb_publishable_R8k4ek1DUyDmt2s4OmdvYA_cFvSyP8s"; // publishable key, same as gia-test.html
  const TURNSTILE_SITE = "0x4AAAAAAGcAi0dpl0L5tc98";
  const MAX_HISTORY_MESSAGES = 10, MAX_HISTORY_LENGTH = 12000, MAX_BODY_BYTES = 32768;
  const MSG_DOWN = "I'm temporarily unavailable. Please try again in a moment.";
  const MSG_LIMIT = "We've had a lot of questions in a short time. Please wait a little while, then ask me again.";
  const MSG_SECURITY = "I couldn't complete the security check. Please try again in a moment.";
  const LIMIT_CODES = ["user_minute_limit", "user_daily_limit", "global_minute_limit", "global_daily_limit", "gemini_limit"];
  const LOAD_TIMEOUT = 20000, CHECK_TIMEOUT = 45000, INTERACTIVE_TIMEOUT = 120000, SIGNIN_TIMEOUT = 20000;
  const REQUEST_TIMEOUT = 75000; // longer than the server's own 60 s Gemini timeout
  const MAX_CHECK_ERRORS = 3;
  console.info("[Gia] build fix-1");

  const $ = (s, r = document) => r.querySelector(s);
  const panel = $("[data-gia-panel]");
  if (!panel) return;
  const heroForm = $("[data-gia-form]"), heroInput = $("[data-gia-input]"), heroBtn = $("[data-gia-submit]");
  const fab = $("[data-gia-open]"), scroller = $("[data-gia-scroll]"), log = $("[data-gia-log]");
  const thinking = $("[data-gia-thinking]"), check = $("[data-gia-check]"), captchaBox = $("[data-gia-captcha]");
  const welcome = $("[data-gia-welcome]");
  const composer = $("[data-gia-composer]"), input = $("[data-gia-composer-input]"), sendBtn = $("[data-gia-send]");
  heroInput.value = ""; input.value = "";
  window.addEventListener("pageshow", () => { heroInput.value = ""; input.value = ""; });

  /* ---------- temporary memory (same format as gia-test.html) ---------- */
  let history = [];
  function requestBody(message) {
    const recent = history.slice();
    while (recent.length && new TextEncoder().encode(JSON.stringify({ message, history: recent })).length > MAX_BODY_BYTES) recent.splice(0, 2);
    return JSON.stringify({ message, history: recent });
  }
  function remember(message, reply) {
    history.push({ role: "user", text: message }, { role: "assistant", text: reply });
    while (history.length > MAX_HISTORY_MESSAGES || history.reduce((n, m) => n + m.text.length, 0) > MAX_HISTORY_LENGTH) history.splice(0, 2);
  }

  /* ---------- safe Markdown -> DOM (never innerHTML) ---------- */
  function inline(parent, text) {
    const re = /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\))/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.append(text.slice(last, m.index));
      const t = m[0];
      if (t.startsWith("**")) { const e = document.createElement("strong"); e.textContent = t.slice(2, -2); parent.append(e); }
      else if (t.startsWith("`")) { const e = document.createElement("code"); e.textContent = t.slice(1, -1); parent.append(e); }
      else if (t.startsWith("[")) {
        const mm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t);
        if (mm && /^(https?:\/\/|mailto:)/i.test(mm[2])) {
          const a = document.createElement("a"); a.textContent = mm[1]; a.href = mm[2]; a.target = "_blank"; a.rel = "noopener noreferrer"; parent.append(a);
        } else parent.append(t);
      } else { const e = document.createElement("em"); e.textContent = t.slice(1, -1); parent.append(e); }
      last = m.index + t.length;
    }
    if (last < text.length) parent.append(text.slice(last));
  }
  function renderMarkdown(container, src) {
    const lines = String(src).replace(/\r\n?/g, "\n").split("\n");
    let para = [], list = null;
    const flushPara = () => { if (para.length) { const p = document.createElement("p"); inline(p, para.join(" ")); container.append(p); para = []; } };
    const flushList = () => { list = null; };
    for (const raw of lines) {
      const line = raw.trim();
      let m;
      if (!line) { flushPara(); flushList(); continue; }
      if ((m = /^(?:[-*•]\s+)(.+)$/.exec(line)) || (m = /^\d+[.)]\s+(.+)$/.exec(line))) {
        flushPara();
        const ordered = /^\d/.test(line);
        if (!list || list.ordered !== ordered) { list = { ordered, el: document.createElement(ordered ? "ol" : "ul") }; container.append(list.el); }
        const li = document.createElement("li"); inline(li, m[1]); list.el.append(li);
      } else if ((m = /^#{1,6}\s+(.+)$/.exec(line))) {
        flushPara(); flushList();
        const p = document.createElement("p"), s = document.createElement("strong"); inline(s, m[1]); p.append(s); container.append(p);
      } else { flushList(); para.push(line); }
    }
    flushPara();
  }

  /* ---------- panel ---------- */
  let opener = null;
  const wide = window.matchMedia("(min-width: 769px)");
  function addMsg(kind, text) {
    const d = document.createElement("div");
    d.className = "gia-msg gia-msg--" + kind;
    if (kind === "gia") renderMarkdown(d, text); else d.textContent = text;
    welcome.hidden = true;
    log.append(d);
    scroller.scrollTop = scroller.scrollHeight;
    return d;
  }
  /* resolves once the panel has finished sliding in (Turnstile must be rendered into a settled, visible panel) */
  let panelSettled = Promise.resolve();
  function settlePanel() {
    const dur = parseFloat(getComputedStyle(panel).transitionDuration) || 0;
    if (!dur) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); panel.removeEventListener("transitionend", onEnd); resolve(); };
      const onEnd = (e) => { if (e.target === panel && e.propertyName === "transform") done(); };
      const t = setTimeout(done, dur * 1000 + 150);
      panel.addEventListener("transitionend", onEnd);
    });
  }
  function openPanel(from) {
    opener = from || document.activeElement;
    const wasOpen = panel.classList.contains("is-open");
    panel.inert = false; panel.classList.add("is-open");
    if (!wasOpen) panelSettled = settlePanel();
    fab.setAttribute("aria-expanded", "true");
    setFab();
    if (wide.matches) setTimeout(() => input.focus({ preventScroll: true }), 120);
  }
  function closePanel() {
    panel.classList.remove("is-open"); panel.inert = true;
    fab.setAttribute("aria-expanded", "false");
    setFab();
    if (opener && document.contains(opener) && !opener.hidden) opener.focus({ preventScroll: true });
    else if (heroInput) heroInput.focus({ preventScroll: true });
  }
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-gia-open]")) openPanel(fab);
    else if (e.target.closest("[data-gia-close]")) closePanel();
    else if (e.target.closest("[data-gia-new]")) newConversation();
    else if (e.target.closest("[data-gia-suggest]")) ask(e.target.closest("[data-gia-suggest]").textContent);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && panel.classList.contains("is-open")) closePanel(); });

  /* floating button: only after the first screen has scrolled away, and not while the panel is open */
  let pastHero = false;
  function setFab() {
    const show = pastHero && !panel.classList.contains("is-open");
    if (show) { fab.hidden = false; requestAnimationFrame(() => fab.classList.add("is-shown")); }
    else { fab.classList.remove("is-shown"); if (!pastHero || panel.classList.contains("is-open")) setTimeout(() => { if (!fab.classList.contains("is-shown")) fab.hidden = true; }, 400); }
  }
  const heroEl = $("#intro");
  if (heroEl && "IntersectionObserver" in window) {
    new IntersectionObserver(([en]) => { pastHero = !en.isIntersecting && en.boundingClientRect.top < 0; setFab(); }).observe(heroEl);
  }

  /* ---------- guest session (Supabase + Turnstile), reused until the server rejects it ---------- */
  let client = null, ready = false, sessionPromise = null, widget = null, tokenWaiter = null, challengeOpen = false;
  function failure(kind, cause) { const e = new Error(kind); e.kind = kind; e.cause = cause; return e; }
  function withTimeout(promise, ms, kind) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(failure(kind, "timeout")), ms);
      promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  }
  function loadScript(src) {
    const s = document.createElement("script"); s.src = src; s.async = true;
    const loaded = new Promise((res, rej) => { s.onload = res; s.onerror = () => rej(failure("load", src)); });
    document.head.append(s);
    return withTimeout(loaded, LOAD_TIMEOUT, "load").catch((e) => { s.remove(); throw e; });
  }
  async function loadLibs() {
    const jobs = [];
    if (!window.supabase) jobs.push(loadScript("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js"));
    if (!window.turnstile) jobs.push(loadScript("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"));
    await Promise.all(jobs);
    if (!window.supabase || !window.turnstile) throw failure("load", "library missing");
  }
  function showCheck(open) { challengeOpen = open; check.hidden = !open; }
  function waitForToken() {
    return new Promise((resolve, reject) => {
      let timer = 0, errors = 0, lastCode = "";
      const started = Date.now();
      const settle = () => { clearTimeout(timer); tokenWaiter = null; showCheck(false); };
      const arm = (ms) => { clearTimeout(timer); timer = setTimeout(() => tokenWaiter && tokenWaiter.fail("no answer in time"), ms); };
      tokenWaiter = {
        ok(t) { settle(); resolve(t); },
        fail(why) { settle(); console.warn("[Gia] security check failed:", why, lastCode, (Date.now() - started) + " ms"); reject(failure("captcha", why)); },
        // Turnstile retries by itself after an error, so one error is not yet a failure
        error(code) { lastCode = "code " + code; console.warn("[Gia] security check error, waiting for retry:", code); if (++errors >= MAX_CHECK_ERRORS) this.fail("repeated errors"); },
        interactive() { showCheck(true); arm(INTERACTIVE_TIMEOUT); scroller.scrollTop = scroller.scrollHeight; }
      };
      arm(CHECK_TIMEOUT);
      if (widget === null) {
        widget = window.turnstile.render(captchaBox, {
          sitekey: TURNSTILE_SITE, language: "en", appearance: "interaction-only",
          callback(t) { if (tokenWaiter) tokenWaiter.ok(t); },
          "before-interactive-callback"() { if (tokenWaiter) tokenWaiter.interactive(); },
          "error-callback"(code) { if (tokenWaiter) tokenWaiter.error(code); return true; },
          "expired-callback"() { if (tokenWaiter) tokenWaiter.fail("token expired"); },
          "timeout-callback"() { if (tokenWaiter) tokenWaiter.fail("challenge timed out"); },
          "unsupported-callback"() { if (tokenWaiter) tokenWaiter.fail("unsupported browser"); }
        });
      } else window.turnstile.reset(widget);
    });
  }
  async function startSession() {
    await loadLibs();
    if (!client) client = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: true, detectSessionInUrl: false } });
    const captchaToken = await waitForToken();
    const { data, error } = await withTimeout(client.auth.signInAnonymously({ options: { captchaToken } }), SIGNIN_TIMEOUT, "signin");
    if (error) {
      console.warn("[Gia] guest sign-in rejected:", error.status, error.code, error.message);
      throw failure(error.status === 429 ? "limit" : /captcha/i.test(error.message || "") ? "captcha" : "signin", error);
    }
    if (!data.session || data.user?.is_anonymous !== true) throw failure("signin", "anonymous session not confirmed");
    ready = true;
  }
  function ensureSession() {
    if (ready) return Promise.resolve();
    if (!sessionPromise) sessionPromise = startSession().finally(() => { sessionPromise = null; });
    return sessionPromise;
  }

  /* one request with the current guest session; null means the session is no longer valid */
  async function send(message) {
    const { data, error } = await withTimeout(client.auth.getSession(), SIGNIN_TIMEOUT, "signin");
    if (error || !data.session) return null;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT);
    try {
      const res = await fetch(SUPABASE_URL + "/functions/v1/gia-chat-public", {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: SUPABASE_KEY, Authorization: "Bearer " + data.session.access_token },
        body: requestBody(message),
        signal: abort.signal
      });
      let body = {};
      try { body = await res.json(); } catch (_) {}
      return res.status === 401 ? null : { res, body };
    } finally { clearTimeout(timer); }
  }

  /* ---------- sending ---------- */
  let busy = false, epoch = 0;
  function setBusy(b) {
    busy = b;
    thinking.hidden = !b;
    welcome.querySelectorAll("button").forEach((x) => { x.disabled = b; });
    sendBtn.disabled = b; heroBtn.disabled = b; heroInput.readOnly = b;
    if (b) scroller.scrollTop = scroller.scrollHeight;
  }
  function autosize() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 160) + "px"; input.style.overflowY = input.scrollHeight > 160 ? "auto" : "hidden"; }

  async function ask(message) {
    message = message.trim();
    if (!message || busy) return;
    const mine = ++epoch;
    setBusy(true);
    log.querySelectorAll(".gia-msg--note").forEach((n) => n.remove()); // drop the previous error on a new attempt
    addMsg("user", message);
    const bubble = log.lastElementChild;
    if (!panel.classList.contains("is-open")) openPanel(heroInput);
    let stage = "panel";
    const fallback = (text, why) => { // failed: take the question back out and keep it in both inputs so it can be sent again
      console.warn("[Gia] send failed at stage '" + stage + "':", why);
      if (mine !== epoch) return;
      bubble.remove();
      if (!input.value.trim()) { input.value = message; autosize(); }
      if (!heroInput.value.trim()) heroInput.value = message;
      addMsg("note", text);
    };
    try {
      await panelSettled;
      if (mine !== epoch) return;
      let result = null;
      // second pass only if the session was rejected: the server refuses it before counting the request or calling Gemini
      for (let attempt = 0; attempt < 2 && !result; attempt++) {
        stage = "session (libraries, Turnstile, guest sign-in)";
        await ensureSession();
        if (mine !== epoch) return;
        stage = "request";
        result = await send(message);
        if (mine !== epoch) return; // conversation was reset while waiting
        if (!result) ready = false;
      }
      if (!result) throw failure("signin", "guest session rejected twice");
      const { res, body } = result;
      if (res.ok && typeof body.reply === "string" && body.reply.trim()) {
        remember(message, body.reply);
        addMsg("gia", body.reply);
        if (input.value.trim() === message) { input.value = ""; autosize(); }
        if (heroInput.value.trim() === message) heroInput.value = "";
      } else {
        const code = String(body.code || "");
        const text = LIMIT_CODES.includes(code) && typeof body.error === "string" ? body.error : res.status === 429 ? MSG_LIMIT : MSG_DOWN;
        fallback(text, "HTTP " + res.status + " " + (body.code || body.error || ""));
      }
    } catch (e) {
      const kind = e && e.kind;
      fallback(kind === "captcha" ? MSG_SECURITY : kind === "limit" ? MSG_LIMIT : MSG_DOWN, (e && e.cause) || e);
    } finally {
      if (mine === epoch) setBusy(false);
    }
  }

  function newConversation() {
    epoch++; history = []; log.replaceChildren(); welcome.hidden = false; scroller.scrollTop = 0;
    showCheck(challengeOpen); setBusy(false); // a pending interactive check stays visible
    input.value = ""; autosize();
    if (wide.matches) input.focus({ preventScroll: true });
  }

  heroForm.addEventListener("submit", (e) => { e.preventDefault(); const v = heroInput.value; if (v.trim()) { heroInput.value = v; ask(v); } });
  composer.addEventListener("submit", (e) => { e.preventDefault(); ask(input.value); });
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); composer.requestSubmit(); } });
})();
