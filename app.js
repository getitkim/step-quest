/* ==========================================================================
   Step Quest — app.js
   Vanilla JS, no frameworks, no build step.

   Domain model:
   - A workout = CHECKPOINTS (6) segments of 5 minutes each on a StairMaster.
   - The machine's flight counter is CUMULATIVE across pauses.
   - At each checkpoint the user enters the TOTAL cumulative flights shown.
   - The "split" for a checkpoint = total[i] - total[i-1] (or total[0] for i=0).
   ========================================================================== */

(function () {
  "use strict";

  // ------------------------------------------------------------------------
  // Constants
  // ------------------------------------------------------------------------

  // Number of checkpoints in a workout. Change this single constant to
  // reconfigure the whole app (labels, defaults, etc. all derive from it).
  const CHECKPOINTS = 6;

  const SEGMENT_SECONDS = 5 * 60; // 5:00 per segment, timestamp-based
  const DEFAULT_SPLIT_FALLBACK = 27; // used when there is no history at all

  const STORAGE_KEY = "kimhq.stairmaster.v1";
  const DRAFT_KEY = "kimhq.stairmaster.draft.v1";

  // ------------------------------------------------------------------------
  // Tiny DOM helpers
  // ------------------------------------------------------------------------

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $all = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key in attrs) {
        if (key === "class") node.className = attrs[key];
        else if (key === "html") node.innerHTML = attrs[key];
        else if (key.startsWith("on") && typeof attrs[key] === "function") {
          node.addEventListener(key.slice(2), attrs[key]);
        } else {
          node.setAttribute(key, attrs[key]);
        }
      }
    }
    (children || []).forEach((c) => {
      if (c == null) return;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return node;
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function formatClock(totalSeconds) {
    const sign = totalSeconds < 0 ? "-" : "";
    const abs = Math.abs(totalSeconds);
    const m = Math.floor(abs / 60);
    const s = Math.floor(abs % 60);
    return `${sign}${pad2(m)}:${pad2(s)}`;
  }

  function todayISODate() {
    const d = new Date();
    const y = d.getFullYear();
    const m = pad2(d.getMonth() + 1);
    const day = pad2(d.getDate());
    return `${y}-${m}-${day}`;
  }

  function formatNumberWithCommas(n) {
    if (n == null || isNaN(n)) return "";
    return Number(n).toLocaleString("en-US");
  }

  // ------------------------------------------------------------------------
  // Persistent storage: sessions history
  // ------------------------------------------------------------------------

  function loadStore() {
    let raw;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch (e) {
      raw = null;
    }
    if (!raw) {
      return { version: 1, sessions: [] };
    }
    try {
      const parsed = JSON.parse(raw);
      // Merge-don't-clobber: make sure shape is sane even if partially malformed.
      return {
        version: parsed.version || 1,
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      };
    } catch (e) {
      // Corrupt data — don't destroy it, just start a fresh in-memory view.
      console.warn("Step Quest: could not parse stored data, starting fresh view.", e);
      return { version: 1, sessions: [] };
    }
  }

  function saveStore(store) {
    try {
      // Merge-don't-clobber: re-read latest from disk and merge sessions in,
      // in case something else touched storage (defensive, single-tab app).
      const current = loadStore();
      const byDate = new Map();
      current.sessions.forEach((s) => byDate.set(s.date + "|" + s.total, s));
      store.sessions.forEach((s) => byDate.set(s.date + "|" + s.total, s));
      const merged = { version: 1, sessions: Array.from(byDate.values()) };
      // Keep newest-first by date string (ISO sorts lexically).
      merged.sessions.sort((a, b) => (a.date < b.date ? 1 : -1));
      localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
      return merged;
    } catch (e) {
      console.error("Step Quest: failed to save session.", e);
      return store;
    }
  }

  function addSession(session) {
    const store = loadStore();
    store.sessions.unshift(session);
    return saveStore(store);
  }

  function deleteSession(dateAndTotalKey) {
    const store = loadStore();
    store.sessions = store.sessions.filter((s) => s.date + "|" + s.total !== dateAndTotalKey);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    return store;
  }

  // ------------------------------------------------------------------------
  // Draft (in-progress workout) storage — survives navigation/refresh
  // ------------------------------------------------------------------------

  function loadDraft() {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function saveDraft(draft) {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch (e) {
      console.error("Step Quest: failed to save draft.", e);
    }
  }

  function clearDraft() {
    try {
      localStorage.removeItem(DRAFT_KEY);
    } catch (e) {
      /* ignore */
    }
  }

  // ------------------------------------------------------------------------
  // Recent average split (for smart default on the next entry)
  // ------------------------------------------------------------------------

  function recentAverageSplit() {
    const store = loadStore();
    const splits = [];
    // Look at up to the last 5 sessions' splits.
    store.sessions.slice(0, 5).forEach((s) => {
      (s.splits || []).forEach((v) => {
        if (typeof v === "number" && !isNaN(v)) splits.push(v);
      });
    });
    if (splits.length === 0) return DEFAULT_SPLIT_FALLBACK;
    const avg = splits.reduce((a, b) => a + b, 0) / splits.length;
    return Math.round(avg);
  }

  // ------------------------------------------------------------------------
  // App state (workout in progress)
  // ------------------------------------------------------------------------

  /**
   * checkpoints[i] state machine:
   *   status: "locked" | "active-countdown" | "active-entry" | "filled"
   *   total: number|null      cumulative flights entered (once filled)
   *   split: number|null      computed split (once filled)
   *   startedAt: number|null  Date.now() timestamp when countdown began
   */
  let workout = null; // created fresh or restored from draft

  function freshWorkout() {
    const checkpoints = [];
    for (let i = 0; i < CHECKPOINTS; i++) {
      checkpoints.push({
        status: i === 0 ? "active-countdown-ready" : "locked", // "ready" = not started yet, play button showing
        total: null,
        split: null,
        startedAt: null,
      });
    }
    return { checkpoints, createdAt: new Date().toISOString() };
  }

  // Timer bookkeeping outside of persisted state (rAF handle, audio ctx, wake lock)
  let tickHandle = null;
  let wakeLock = null;
  let audioCtx = null;

  // ------------------------------------------------------------------------
  // WebAudio beep (unlocked by the tap gesture that starts the countdown)
  // ------------------------------------------------------------------------

  function ensureAudioContext() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume();
    }
    return audioCtx;
  }

  function playBeep() {
    const ctx = ensureAudioContext();
    if (!ctx) return;
    // Simple triple 8-bit style beep using a square oscillator.
    const now = ctx.currentTime;
    [0, 0.18, 0.36].forEach((offset, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "square";
      osc.frequency.value = idx === 2 ? 1046.5 : 783.99; // G5, G5, C6
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.25, now + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.18);
    });
  }

  function vibrate(pattern) {
    if (navigator.vibrate) {
      try {
        navigator.vibrate(pattern);
      } catch (e) {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------------------------
  // Screen Wake Lock
  // ------------------------------------------------------------------------

  async function requestWakeLock() {
    try {
      if ("wakeLock" in navigator) {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener("release", () => {
          wakeLock = null;
        });
      }
    } catch (e) {
      // Wake lock can fail (e.g. low battery, not visible) — non-fatal.
      console.warn("Step Quest: wake lock request failed.", e);
    }
  }

  function releaseWakeLock() {
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }

  // Re-acquire wake lock if page becomes visible again mid-countdown.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      const anyRunning = workout && workout.checkpoints.some((c) => c.status === "active-countdown");
      if (anyRunning) requestWakeLock();
    }
    // Pause/resume the decorative climb scene animation.
    $all(".climb-scene").forEach((scene) => {
      scene.classList.toggle("paused", document.visibilityState !== "visible");
    });
  });

  // ------------------------------------------------------------------------
  // Router: simple screen show/hide
  // ------------------------------------------------------------------------

  function showScreen(name) {
    $all(".screen").forEach((s) => s.classList.toggle("active", s.dataset.screen === name));
    window.scrollTo(0, 0);
  }

  // ------------------------------------------------------------------------
  // HOME screen rendering
  // ------------------------------------------------------------------------

  function renderHome() {
    const store = loadStore();
    const last = store.sessions[0];
    const best = store.sessions.reduce((max, s) => Math.max(max, s.total || 0), 0);

    $("#stat-last").textContent = last ? formatNumberWithCommas(last.total) : "—";
    $("#stat-best").textContent = store.sessions.length ? formatNumberWithCommas(best) : "—";

    const draft = loadDraft();
    $("#resume-banner").classList.toggle("hidden", !draft);
  }

  // ------------------------------------------------------------------------
  // WORKOUT screen rendering
  // ------------------------------------------------------------------------

  const climbSceneTemplate = () => $("#tpl-climb-scene").content.cloneNode(true);

  function checkpointLabel(index) {
    return `${(index + 1) * 5} MIN`;
  }

  function cumulativeSoFar() {
    let total = 0;
    workout.checkpoints.forEach((c) => {
      if (c.total != null) total = c.total;
    });
    return total;
  }

  function currentRoundNumber() {
    // The round is the first non-filled checkpoint, or CHECKPOINTS if all filled.
    const idx = workout.checkpoints.findIndex((c) => c.status !== "filled");
    return idx === -1 ? CHECKPOINTS : idx + 1;
  }

  function suggestedDefaultFor(index) {
    const prevTotal = index === 0 ? 0 : workout.checkpoints[index - 1].total || 0;
    return prevTotal + recentAverageSplit();
  }

  function renderWorkoutHeader() {
    $("#wh-total-value").textContent = formatNumberWithCommas(cumulativeSoFar());
    const round = currentRoundNumber();
    $("#wh-round-label").textContent =
      round > CHECKPOINTS ? "ALL DONE!" : `ROUND ${round} OF ${CHECKPOINTS}`;
  }

  function renderLogButton() {
    const allFilled = workout.checkpoints.every((c) => c.status === "filled");
    $("#btn-log-workout").disabled = !allFilled;
  }

  function renderCheckpointList() {
    const list = $("#checkpoint-list");
    list.innerHTML = "";
    workout.checkpoints.forEach((cp, index) => {
      list.appendChild(renderCheckpointCard(cp, index));
    });
  }

  function renderCheckpointCard(cp, index) {
    const card = el("div", { class: "panel checkpoint-card", "data-index": index });

    if (cp.status === "locked") {
      card.classList.add("locked");
      card.appendChild(
        el("div", { class: "cp-top" }, [
          el("span", { class: "cp-label" }, [checkpointLabel(index)]),
          el("span", { class: "cp-state-icon" }, ["🔒"]),
        ])
      );
      return card;
    }

    if (cp.status === "filled") {
      card.appendChild(
        el("div", { class: "cp-top" }, [
          el("span", { class: "cp-label" }, [checkpointLabel(index)]),
          el("span", { class: "cp-state-icon" }, ["✅"]),
        ])
      );
      card.appendChild(
        el("div", { class: "cp-filled-value" }, [`${formatNumberWithCommas(cp.total)} total`])
      );
      card.appendChild(
        el("div", { class: "cp-filled-split" }, [`+${cp.split} this round`])
      );
      return card;
    }

    if (cp.status === "active-countdown-ready") {
      card.appendChild(
        el("div", { class: "cp-top" }, [
          el("span", { class: "cp-label" }, [checkpointLabel(index)]),
          el("span", { class: "cp-state-icon" }, ["🎮"]),
        ])
      );
      card.appendChild(
        el("div", { class: "cp-active-row" }, [
          el("div", { class: "cp-countdown" }, [formatClock(SEGMENT_SECONDS)]),
          el(
            "button",
            {
              class: "btn-play",
              type: "button",
              "aria-label": "Start countdown",
              onclick: () => startCheckpointCountdown(index),
            },
            ["▶"]
          ),
        ])
      );
      return card;
    }

    if (cp.status === "active-countdown") {
      card.appendChild(
        el("div", { class: "cp-top" }, [
          el("span", { class: "cp-label" }, [checkpointLabel(index)]),
          el("span", { class: "cp-state-icon" }, ["🏃"]),
        ])
      );
      const countdownEl = el("div", { class: "cp-countdown", id: `countdown-${index}` }, [
        formatClock(SEGMENT_SECONDS),
      ]);
      card.appendChild(
        el("div", { class: "cp-active-row" }, [
          countdownEl,
          el(
            "button",
            {
              class: "btn-blue btn-small",
              type: "button",
              onclick: () => finishCountdown(index),
            },
            ["🏁 I'M DONE"]
          ),
        ])
      );
      // The fun graphic
      const scene = climbSceneTemplate();
      card.appendChild(scene);
      // Altitude bar
      const barWrap = el("div", { class: "altitude-bar-wrap" }, [
        el("div", { class: "altitude-bar-fill", id: `altfill-${index}` }),
        el("div", { class: "altitude-bar-label", id: `altlabel-${index}` }, ["0%"]),
      ]);
      card.appendChild(barWrap);
      return card;
    }

    if (cp.status === "active-entry") {
      card.appendChild(
        el("div", { class: "cp-top" }, [
          el("span", { class: "cp-label" }, [checkpointLabel(index)]),
          el("span", { class: "cp-state-icon" }, ["✏️"]),
        ])
      );
      card.appendChild(renderEntryUI(cp, index));
      return card;
    }

    return card;
  }

  function renderEntryUI(cp, index) {
    const min = index === 0 ? 0 : workout.checkpoints[index - 1].total || 0;
    const initial = cp.pendingValue != null ? cp.pendingValue : suggestedDefaultFor(index);
    cp.pendingValue = Math.max(initial, min);

    const wrap = el("div", {});
    wrap.appendChild(el("p", { class: "entry-hint" }, [`Enter TOTAL flights on the machine (min ${min})`]));

    const display = el("input", {
      class: "entry-display",
      id: `entry-display-${index}`,
      type: "number",
      inputmode: "numeric",
      value: String(cp.pendingValue),
      style: "width:100%;text-align:center;",
    });
    display.addEventListener("input", () => {
      const v = parseInt(display.value, 10);
      cp.pendingValue = isNaN(v) ? min : v;
      renderEntryValidity(index);
    });
    display.addEventListener("blur", () => {
      // Clamp on blur so the field never sits below min.
      if (cp.pendingValue < min) {
        cp.pendingValue = min;
        display.value = String(min);
        renderEntryValidity(index);
      }
    });
    wrap.appendChild(display);

    const deltaButton = (label, delta) =>
      el(
        "button",
        {
          class: "btn-blue",
          type: "button",
          onclick: () => {
            cp.pendingValue = Math.max(min, cp.pendingValue + delta);
            display.value = String(cp.pendingValue);
            renderEntryValidity(index);
          },
        },
        [label]
      );

    wrap.appendChild(
      el("div", { class: "entry-grid" }, [
        deltaButton("-5", -5),
        deltaButton("-1", -1),
        deltaButton("+1", 1),
        deltaButton("+5", 5),
      ])
    );

    wrap.appendChild(
      el(
        "button",
        {
          class: "btn-primary btn-big",
          type: "button",
          id: `confirm-entry-${index}`,
          onclick: () => confirmEntry(index),
        },
        ["✅ CONFIRM TOTAL"]
      )
    );

    return wrap;
  }

  function renderEntryValidity(index) {
    const cp = workout.checkpoints[index];
    const min = index === 0 ? 0 : workout.checkpoints[index - 1].total || 0;
    const btn = $(`#confirm-entry-${index}`);
    if (btn) btn.disabled = cp.pendingValue < min;
  }

  // ------------------------------------------------------------------------
  // Countdown engine (timestamp-based so it survives phone lock)
  // ------------------------------------------------------------------------

  function startCheckpointCountdown(index) {
    const cp = workout.checkpoints[index];
    cp.status = "active-countdown";
    cp.startedAt = Date.now();
    persistDraft();

    // Unlock audio on this tap gesture (required by iOS Safari policy).
    ensureAudioContext();
    requestWakeLock();

    renderWorkoutHeader();
    renderCheckpointList();
    startTickLoop();
  }

  function startTickLoop() {
    if (tickHandle) return; // already running
    const step = () => {
      let anyRunning = false;
      workout.checkpoints.forEach((cp, index) => {
        if (cp.status !== "active-countdown") return;
        anyRunning = true;
        tickCheckpoint(cp, index);
      });
      if (anyRunning) {
        tickHandle = requestAnimationFrame(step);
      } else {
        tickHandle = null;
        releaseWakeLock();
      }
    };
    tickHandle = requestAnimationFrame(step);
  }

  const beepedCheckpoints = new Set();

  function tickCheckpoint(cp, index) {
    const elapsedMs = Date.now() - cp.startedAt;
    const remaining = SEGMENT_SECONDS - Math.floor(elapsedMs / 1000);

    const countdownEl = $(`#countdown-${index}`);
    if (countdownEl) {
      countdownEl.textContent = formatClock(remaining);
      countdownEl.classList.toggle("overtime", remaining <= 0);
    }

    // Fire the alarm exactly once when we cross zero.
    if (remaining <= 0 && !beepedCheckpoints.has(index)) {
      beepedCheckpoints.add(index);
      playBeep();
      vibrate([200, 100, 200, 100, 400]);
    }

    // Altitude bar fills over the 5:00, then stays full during overtime.
    const progressPct = Math.max(0, Math.min(100, (elapsedMs / (SEGMENT_SECONDS * 1000)) * 100));
    const fillEl = $(`#altfill-${index}`);
    const labelEl = $(`#altlabel-${index}`);
    if (fillEl) fillEl.style.width = progressPct + "%";
    if (labelEl) labelEl.textContent = Math.round(progressPct) + "% ALTITUDE";

    // Sync sun animation duration to the real segment length (only set once).
    const scene = countdownEl && countdownEl.closest(".checkpoint-card");
    if (scene) {
      const sunTrack = scene.querySelector(".sun-track");
      if (sunTrack && !sunTrack.dataset.durationSet) {
        sunTrack.style.animationDuration = SEGMENT_SECONDS + "s";
        sunTrack.dataset.durationSet = "1";
      }
    }
  }

  function finishCountdown(index) {
    const cp = workout.checkpoints[index];
    if (cp.status !== "active-countdown") return;
    cp.status = "active-entry";
    cp.pendingValue = null; // recomputed in renderEntryUI
    beepedCheckpoints.delete(index);
    persistDraft();
    renderCheckpointList();
  }

  function confirmEntry(index) {
    const cp = workout.checkpoints[index];
    const min = index === 0 ? 0 : workout.checkpoints[index - 1].total || 0;
    const value = cp.pendingValue;
    if (value == null || isNaN(value) || value < min) return; // guarded, shouldn't happen

    cp.total = value;
    cp.split = value - min;
    cp.status = "filled";
    delete cp.pendingValue;

    // Unlock the next checkpoint.
    if (index + 1 < CHECKPOINTS) {
      workout.checkpoints[index + 1].status = "active-countdown-ready";
    }

    persistDraft();
    renderWorkoutHeader();
    renderCheckpointList();
    renderLogButton();
  }

  // ------------------------------------------------------------------------
  // Draft persistence
  // ------------------------------------------------------------------------

  function persistDraft() {
    saveDraft(workout);
  }

  // ------------------------------------------------------------------------
  // Navigation actions
  // ------------------------------------------------------------------------

  function startNewWorkout() {
    workout = freshWorkout();
    persistDraft();
    beepedCheckpoints.clear();
    renderWorkoutHeader();
    renderCheckpointList();
    renderLogButton();
    showScreen("workout");
  }

  function resumeWorkout() {
    const draft = loadDraft();
    if (!draft) return startNewWorkout();
    workout = draft;
    beepedCheckpoints.clear();
    renderWorkoutHeader();
    renderCheckpointList();
    renderLogButton();
    showScreen("workout");
    startTickLoop();
  }

  function goHomeFromWorkout() {
    // Navigating home mid-workout just leaves the draft in place (per spec);
    // it is NOT discarded unless the workout is logged or explicitly quit.
    releaseWakeLock();
    if (tickHandle) {
      cancelAnimationFrame(tickHandle);
      tickHandle = null;
    }
    renderHome();
    showScreen("home");
  }

  // ------------------------------------------------------------------------
  // Log workout flow
  // ------------------------------------------------------------------------

  function openLogForm() {
    $("#input-steps").value = "";
    $("#input-duration").value = "30:00";
    $("#input-notes").value = "";
    showScreen("logform");
  }

  function buildMarkdownRow(session) {
    const stepsPart = session.steps != null ? `Steps: ${formatNumberWithCommas(session.steps)}` : "Steps: TBD";
    let checkpointsPart = `Checkpoints ${session.checkpoints.join("/")}; via Step Quest`;
    if (session.notes) {
      checkpointsPart += ` — ${session.notes}`;
    }
    return `| ${session.date} | ${session.duration} | ${session.total} | ${stepsPart} | ${checkpointsPart} |`;
  }

  function confirmLog() {
    const stepsRaw = $("#input-steps").value.trim();
    const steps = stepsRaw === "" ? null : Math.max(0, parseInt(stepsRaw, 10) || 0);
    const duration = $("#input-duration").value.trim() || "30:00";
    const notes = $("#input-notes").value.trim();

    const checkpoints = workout.checkpoints.map((c) => c.total);
    const splits = workout.checkpoints.map((c) => c.split);
    const total = checkpoints[checkpoints.length - 1];

    const session = {
      date: todayISODate(),
      checkpoints,
      splits,
      total,
      steps,
      duration,
      notes,
    };

    addSession(session);
    clearDraft();

    showVictory(session);
  }

  // ------------------------------------------------------------------------
  // Victory screen
  // ------------------------------------------------------------------------

  function showVictory(session) {
    $("#victory-total").textContent = formatNumberWithCommas(session.total);
    $("#victory-date").textContent = `${session.date} · ${session.duration}`;

    drawBarChart($("#victory-chart"), session.splits, session.splits.map((_, i) => checkpointLabel(i)));

    const row = buildMarkdownRow(session);
    $("#copy-box").textContent = row;

    copyToClipboard(row);

    showScreen("victory");
  }

  function copyToClipboard(text) {
    const flag = $("#copied-flag");
    const showFlag = (ok) => {
      if (!flag) return;
      flag.textContent = ok ? "✅ ROW COPIED" : "⚠️ COULD NOT COPY — select the box above manually";
      flag.style.color = ok ? "" : "var(--red-deep)";
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => showFlag(true))
        .catch(() => showFlag(false));
    } else {
      showFlag(false);
    }
  }

  // ------------------------------------------------------------------------
  // Simple inline SVG bar chart (used by victory + history screens)
  // ------------------------------------------------------------------------

  function drawBarChart(svgEl, values, labels) {
    if (!svgEl) return;
    svgEl.innerHTML = "";
    const width = 300;
    const height = 140;
    const paddingBottom = 24;
    const paddingTop = 10;
    const n = values.length;
    if (n === 0) return;
    const gap = 8;
    const barWidth = (width - gap * (n + 1)) / n;
    const max = Math.max(...values, 1);

    values.forEach((v, i) => {
      const barHeight = ((height - paddingBottom - paddingTop) * v) / max;
      const x = gap + i * (barWidth + gap);
      const y = height - paddingBottom - barHeight;

      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.setAttribute("x", x);
      rect.setAttribute("y", y);
      rect.setAttribute("width", barWidth);
      rect.setAttribute("height", Math.max(barHeight, 2));
      rect.setAttribute("fill", i % 2 === 0 ? "#4fc3f7" : "#7ed957");
      rect.setAttribute("stroke", "#1a1a2e");
      rect.setAttribute("stroke-width", "2");
      svgEl.appendChild(rect);

      const valueText = document.createElementNS("http://www.w3.org/2000/svg", "text");
      valueText.setAttribute("x", x + barWidth / 2);
      valueText.setAttribute("y", y - 4);
      valueText.setAttribute("text-anchor", "middle");
      valueText.setAttribute("font-size", "11");
      valueText.setAttribute("font-family", "Segoe UI, Arial, sans-serif");
      valueText.setAttribute("font-weight", "800");
      valueText.setAttribute("fill", "#1a1a2e");
      valueText.textContent = v;
      svgEl.appendChild(valueText);

      if (labels && labels[i]) {
        const labelText = document.createElementNS("http://www.w3.org/2000/svg", "text");
        labelText.setAttribute("x", x + barWidth / 2);
        labelText.setAttribute("y", height - 8);
        labelText.setAttribute("text-anchor", "middle");
        labelText.setAttribute("font-size", "8");
        labelText.setAttribute("font-family", "Segoe UI, Arial, sans-serif");
        labelText.setAttribute("fill", "#1a1a2e");
        labelText.textContent = labels[i];
        svgEl.appendChild(labelText);
      }
    });
  }

  // ------------------------------------------------------------------------
  // History screen
  // ------------------------------------------------------------------------

  let armedDeleteKey = null;
  let armedDeleteTimer = null;

  function renderHistory() {
    const store = loadStore();
    const list = $("#history-list");
    list.innerHTML = "";

    const chartPanel = $("#history-chart-panel");
    if (store.sessions.length > 0) {
      chartPanel.classList.remove("hidden");
      const recent = store.sessions.slice(0, 8).slice().reverse(); // oldest->newest for reading left-to-right
      drawBarChart(
        $("#history-chart"),
        recent.map((s) => s.total),
        recent.map((s) => s.date.slice(5)) // MM-DD
      );
    } else {
      chartPanel.classList.add("hidden");
    }

    if (store.sessions.length === 0) {
      list.appendChild(
        el("div", { class: "panel empty-state" }, [
          el("span", { class: "emoji" }, ["🪜"]),
          el("p", {}, ["No workouts logged yet. Go climb something!"]),
        ])
      );
      return;
    }

    store.sessions.forEach((session) => {
      list.appendChild(renderHistoryItem(session));
    });
  }

  function renderHistoryItem(session) {
    const key = session.date + "|" + session.total;
    const card = el("div", { class: "panel history-item" });

    card.appendChild(
      el("div", { class: "history-top" }, [
        el("span", { class: "history-date" }, [session.date]),
        el("span", { class: "history-total" }, [`${formatNumberWithCommas(session.total)} flights`]),
      ])
    );
    card.appendChild(el("div", { class: "history-splits" }, [`Splits: ${session.splits.join(" / ")}`]));

    const metaParts = [`Duration ${session.duration}`];
    metaParts.push(session.steps != null ? `Steps ${formatNumberWithCommas(session.steps)}` : "Steps TBD");
    if (session.notes) metaParts.push(session.notes);
    card.appendChild(el("div", { class: "history-meta" }, [metaParts.join(" · ")]));

    const deleteBtn = el(
      "button",
      {
        class: "btn-small btn-red",
        type: "button",
        onclick: () => handleDeleteTap(key, deleteBtn),
      },
      ["🗑️ DELETE"]
    );

    card.appendChild(el("div", { class: "history-actions" }, [deleteBtn]));
    return card;
  }

  function handleDeleteTap(key, buttonEl) {
    if (armedDeleteKey === key) {
      // Second tap within the window: actually delete.
      clearTimeout(armedDeleteTimer);
      armedDeleteKey = null;
      deleteSession(key);
      renderHistory();
      renderHome();
      return;
    }
    // First tap: arm it.
    armedDeleteKey = key;
    buttonEl.textContent = "⚠️ SURE?";
    armedDeleteTimer = setTimeout(() => {
      armedDeleteKey = null;
      buttonEl.textContent = "🗑️ DELETE";
    }, 2500);
  }

  // ------------------------------------------------------------------------
  // Quit workout (explicit) — used nowhere in UI per spec (home just leaves
  // draft), but kept available if needed from console/testing.
  // ------------------------------------------------------------------------

  function quitWorkout() {
    clearDraft();
    workout = null;
  }
  window.__stepQuestQuit = quitWorkout; // escape hatch, not exposed in UI

  // ------------------------------------------------------------------------
  // Wire up navigation + register service worker
  // ------------------------------------------------------------------------

  function init() {
    renderHome();

    $("#btn-start").addEventListener("click", startNewWorkout);
    $("#btn-resume").addEventListener("click", resumeWorkout);
    $("#btn-history").addEventListener("click", () => {
      renderHistory();
      showScreen("history");
    });

    $("#btn-workout-home").addEventListener("click", goHomeFromWorkout);
    $("#btn-log-workout").addEventListener("click", openLogForm);

    $("#btn-logform-back").addEventListener("click", () => showScreen("workout"));
    $("#btn-confirm-log").addEventListener("click", confirmLog);

    $("#btn-victory-home").addEventListener("click", () => {
      renderHome();
      showScreen("home");
    });
    $("#btn-copy-again").addEventListener("click", () => {
      const text = $("#copy-box").textContent;
      copyToClipboard(text);
    });

    $("#btn-history-back").addEventListener("click", () => {
      renderHome();
      showScreen("home");
    });

    if ("serviceWorker" in navigator) {
      window.addEventListener("load", () => {
        navigator.serviceWorker.register("sw.js").catch((e) => {
          console.warn("Step Quest: service worker registration failed.", e);
        });
      });
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
