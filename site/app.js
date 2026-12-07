// Zaal site: theme picker and the two-seat chat demo. The page reads fully without this file.
(() => {
  const root = document.documentElement;
  const marks = { light: "mark-primary", dark: "mark-dark", violet: "mark-violet" };
  const prefix = document.querySelector("[data-mark]")?.getAttribute("src").replace(/mark-[a-z]+\.svg$/, "") ?? "";
  const store = {
    get() { try { return localStorage.getItem("zaal-theme"); } catch { return null; } },
    set(v) { try { v === "system" ? localStorage.removeItem("zaal-theme") : localStorage.setItem("zaal-theme", v); } catch {} },
  };
  const dark = matchMedia("(prefers-color-scheme: dark)");
  function apply(choice) {
    if (choice === "system") root.removeAttribute("data-theme"); else root.setAttribute("data-theme", choice);
    const shown = choice === "system" ? (dark.matches ? "dark" : "light") : choice;
    document.querySelectorAll("[data-mark]").forEach((img) => { img.src = `${prefix}${marks[shown]}.svg`; });
    document.querySelectorAll("[data-theme-choice]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeChoice === choice)));
  }
  let choice = store.get() || "system";
  apply(choice);
  dark.addEventListener("change", () => apply(choice));
  const picker = document.querySelector("[data-themes]");
  if (picker) {
    picker.classList.add("ready");
    picker.addEventListener("click", (e) => {
      const b = e.target.closest("[data-theme-choice]");
      if (!b) return;
      choice = b.dataset.themeChoice;
      store.set(choice);
      apply(choice);
    });
  }

  // Demo: one broadcast clock, two seats at different delays. A message carries the frame
  // on the sender's screen and shows in each seat once that seat's picture reaches it.
  const demo = document.querySelector("[data-demo]");
  if (!demo) return;
  const seats = [...demo.querySelectorAll(".seat")].map((el) => ({
    delay: Number(el.querySelector("[data-delay]").dataset.delay),
    tc: el.querySelector("[data-tc]"),
    chat: el.querySelector("[data-chat]"),
    shown: new Set(),
  }));
  const start = 12 * 60 + 1; // broadcast clock starts at 12:01
  const script = [{ at: start + 2.0, u: "mira", t: "what a shot" }, { at: start + 4.5, u: "jules", t: "again, slower" },
    { at: start + 8.0, u: "oksana", t: "the chat moved with the picture" }];
  let messages = [];
  let t0 = performance.now();
  const status = document.querySelector("[data-demo-status]");
  const send = document.querySelector("[data-send]");
  const fmt = (s) => { const m = Math.floor(s / 60); return `${String(m).padStart(2, "0")}:${(s - m * 60).toFixed(1).padStart(4, "0")}`; };
  function reset() {
    t0 = performance.now();
    messages = script.map((m, i) => ({ ...m, id: i }));
    seats.forEach((s) => { s.chat.textContent = ""; s.shown.clear(); });
  }
  function line(m) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="at">${fmt(m.at)}</span><span class="u"></span>`;
    li.querySelector(".u").textContent = m.u;
    li.append(m.t);
    return li;
  }
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  function tick(now) {
    const live = start + 2.8 + (now - t0) / 1000;
    if (live > start + 20) reset();
    for (const s of seats) {
      const pic = live - s.delay;
      s.tc.textContent = `00:${fmt(pic)}`;
      for (const m of messages) {
        if (!s.shown.has(m.id) && pic >= m.at) { s.shown.add(m.id); s.chat.append(line(m)); }
      }
    }
    const waiting = messages.find((m) => m.mine && !seats[1].shown.has(m.id));
    if (waiting) status.textContent = `Seat B holds "${waiting.t}" until its picture reaches ${fmt(waiting.at)}.`;
    else if (messages.some((m) => m.mine)) status.textContent = "Both seats show your message beside the same frame.";
    requestAnimationFrame(tick);
  }
  reset();
  status.textContent = still.matches ? "The demo runs without motion; times update as plain text." : "Each seat shows a message when its own picture reaches the frame it was sent against.";
  send.hidden = false;
  send.addEventListener("click", () => {
    const live = start + 2.8 + (performance.now() - t0) / 1000;
    messages.push({ id: messages.length + 100, at: live - seats[0].delay, u: "you", t: "now!", mine: true });
  });
  requestAnimationFrame(tick);
})();
