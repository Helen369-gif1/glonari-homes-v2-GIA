/* Glonari Homes — Gia chat (FAQs page).
   Connection logic is carried over from gia-test.html: Supabase anonymous guest sign-in behind Cloudflare Turnstile,
   then POST to the Edge Function gia-chat-public with {message, history}. Conversation memory lives in this
   page's memory only (no storage of any kind). Supabase / Turnstile load on first use. */
(() => {
  "use strict";
  /* DIAGNOSTIC BUILD diag-1: logging only, behaviour unchanged. Never logs messages or tokens. */
  const diag = (...a) => console.warn("[Gia diag]", new Date().toISOString().slice(11, 23), ...a);
  diag("build diag-1 loaded");
  const SUPABASE_URL = "https://ujpzpyshvxutvhyyfcbe.supabase.co";
  const SUPABASE_KEY = "sb_publishable_R8k4ek1DUyDmt2s4OmdvYA_cFvSyP8s"; // publishable key, same as gia-test.html
  const TURNSTILE_SITE = "0x4AAAAAAGcAi0dpl0L5tc98";
  const MAX_HISTORY_MESSAGES = 10, MAX_HISTORY_LENGTH = 12000, MAX_BODY_BYTES = 32768;
  const MSG_DOWN = "I'm temporarily unavailable. Please try again in a moment.";
  const MSG_LIMIT = "We've had a lot of questions in a short time. Please wait a little while, then ask me again.";
  const MSG_SECURITY = "I couldn't complete the security check. Please try again in a moment.";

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

  /* ---------- guest session (Supabase + Turnstile), created once ---------- */
  let client = null, ready = false, sessionPromise = null, widget = null, tokenWaiter = null;
  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement("script"); s.src = src; s.async = true;
      s.onload = res; s.onerror = () => rej(new Error("load"));
      document.head.append(s);
    });
  }
  async function loadLibs() {
    const jobs = [];
    if (!window.supabase) jobs.push(loadScript("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js"));
    if (!window.turnstile) jobs.push(loadScript("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"));
    await Promise.all(jobs);
    if (!window.supabase || !window.turnstile) throw new Error("load");
  }
  function waitForToken() {
    return new Promise((resolve, reject) => {
      tokenWaiter = { resolve, reject };
      diag(widget ? "turnstile reset" : "turnstile render", { checkDisplay: getComputedStyle(check).display, boxWidth: captchaBox.offsetWidth, panelOpen: panel.classList.contains("is-open") });
      if (!widget) {
        widget = window.turnstile.render(captchaBox, {
          sitekey: TURNSTILE_SITE, language: "en", appearance: "interaction-only",
          callback(t) { diag("turnstile token received", { waiting: !!tokenWaiter }); check.hidden = true; if (tokenWaiter) { tokenWaiter.resolve(t); tokenWaiter = null; } },
          "after-interactive-callback"() { diag("turnstile after-interactive"); },
          "unsupported-callback"() { diag("turnstile unsupported browser"); },
          "before-interactive-callback"() { diag("turnstile before-interactive"); check.hidden = false; scroller.scrollTop = scroller.scrollHeight; },
          "error-callback"(code) { diag("turnstile ERROR code", code); fail(); }, "expired-callback"() { diag("turnstile token expired"); fail(); }, "timeout-callback"() { diag("turnstile challenge timeout"); fail(); }
        });
      } else window.turnstile.reset(widget);
      function fail() { check.hidden = true; if (tokenWaiter) { tokenWaiter.reject(new Error("captcha")); tokenWaiter = null; } }
    });
  }
  async function startSession() {
    diag("loading libraries");
    await loadLibs();
    diag("libraries ready");
    if (!client) client = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: true, detectSessionInUrl: false } });
    const captchaToken = await waitForToken();
    const { data, error } = await client.auth.signInAnonymously({ options: { captchaToken } });
    diag("guest sign-in result", error ? { status: error.status, code: error.code, message: error.message } : "ok");
    if (error) throw error;
    if (!data.session || data.user?.is_anonymous !== true) throw new Error("Anonymous session not confirmed");
    ready = true;
  }
  function ensureSession() {
    if (ready) return Promise.resolve();
    if (!sessionPromise) sessionPromise = startSession().finally(() => { sessionPromise = null; });
    return sessionPromise;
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
      stage = "session (libraries, Turnstile, guest sign-in)";
      try { await ensureSession(); }
      catch (e) { if (mine === epoch) { setBusy(false); fallback(e && e.message === "load" ? MSG_DOWN : MSG_SECURITY, e); } return; }
      if (mine !== epoch) return;
      stage = "getSession";
      const { data, error } = await client.auth.getSession();
      if (error || !data.session) throw new Error("Guest session unavailable");
      stage = "request";
      const res = await fetch(SUPABASE_URL + "/functions/v1/gia-chat-public", {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: SUPABASE_KEY, Authorization: "Bearer " + data.session.access_token },
        body: requestBody(message)
      });
      diag("function HTTP status", res.status);
      let body = {};
      try { body = await res.json(); } catch (_) {}
      if (mine !== epoch) return; // conversation was reset while waiting
      if (res.ok && typeof body.reply === "string" && body.reply.trim()) {
        remember(message, body.reply);
        addMsg("gia", body.reply);
        if (input.value.trim() === message) { input.value = ""; autosize(); }
        if (heroInput.value.trim() === message) heroInput.value = "";
      } else {
        const code = String(body.code || "").toLowerCase();
        fallback(res.status === 429 || /rate|limit|quota/.test(code) ? MSG_LIMIT : MSG_DOWN, "HTTP " + res.status + " " + (body.code || body.error || ""));
      }
    } catch (e) {
      fallback(MSG_DOWN, e);
    } finally {
      if (mine === epoch) setBusy(false);
    }
  }

  function newConversation() {
    epoch++; history = []; log.replaceChildren(); welcome.hidden = false; scroller.scrollTop = 0;
    check.hidden = true; setBusy(false);
    input.value = ""; autosize();
    if (wide.matches) input.focus({ preventScroll: true });
  }

  heroForm.addEventListener("submit", (e) => { e.preventDefault(); const v = heroInput.value; if (v.trim()) { heroInput.value = v; ask(v); } });
  composer.addEventListener("submit", (e) => { e.preventDefault(); ask(input.value); });
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); composer.requestSubmit(); } });
})();
