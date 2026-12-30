(() => {
  "use strict";

  const PALETTE = [
    "#ff6b6b", "#38bdf8", "#34d399", "#fbbf24",
    "#a78bfa", "#f472b6", "#a3e635", "#22d3ee",
  ];

  const isTouch = window.matchMedia("(pointer: coarse)").matches || "ontouchstart" in window;

  // DOM refs
  const canvas = document.getElementById("arena");
  const ctx = canvas.getContext("2d");

  const joinOverlay = document.getElementById("join-overlay");
  const podiumOverlay = document.getElementById("podium-overlay");
  const hud = document.getElementById("hud");
  const connBadge = document.getElementById("conn-badge");
  const errorBox = document.getElementById("error-box");

  const nameInput = document.getElementById("name-input");
  const colorPicker = document.getElementById("color-picker");
  const playPublicBtn = document.getElementById("play-public-btn");
  const createRoomBtn = document.getElementById("create-room-btn");
  const roomInput = document.getElementById("room-input");
  const joinCodeBtn = document.getElementById("join-code-btn");
  const inviteMode = document.getElementById("invite-mode");
  const inviteCodeSpan = document.getElementById("invite-code-span");
  const joinInviteBtn = document.getElementById("join-invite-btn");

  const timerPill = document.getElementById("timer-pill");
  const timerText = document.getElementById("timer-text");
  const copyRoomBtn = document.getElementById("copy-room-btn");
  const roomCodeLabel = document.getElementById("room-code-label");
  const copyRoomHint = document.getElementById("copy-room-hint");
  const roundLabel = document.getElementById("round-label");
  const lbRows = document.getElementById("lb-rows");
  const feverBanner = document.getElementById("fever-banner");
  const toastFeed = document.getElementById("toast-feed");
  const botsBtn = document.getElementById("bots-btn");
  const soundBtn = document.getElementById("sound-btn");
  const leaveBtn = document.getElementById("leave-btn");

  const winnerTitle = document.getElementById("winner-title");
  const podiumList = document.getElementById("podium-list");
  const nextRoundText = document.getElementById("next-round-text");
  const rematchBtn = document.getElementById("rematch-btn");

  const touchControls = document.getElementById("touch-controls");
  const joystickZone = document.getElementById("joystick-zone");
  const joystickKnob = document.getElementById("joystick-knob");
  const touchDashBtn = document.getElementById("touch-dash-btn");

  // Preferences
  let selectedColor = localStorage.getItem("sb_color") || PALETTE[Math.floor(Math.random() * PALETTE.length)];
  if (!PALETTE.includes(selectedColor)) selectedColor = PALETTE[0];
  nameInput.value = localStorage.getItem("sb_name") || "";
  let soundOn = localStorage.getItem("sb_sound") !== "0";

  // Build color swatches
  PALETTE.forEach((hex) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "swatch" + (hex === selectedColor ? " active" : "");
    btn.style.background = hex;
    btn.title = hex;
    btn.addEventListener("click", () => {
      selectedColor = hex;
      localStorage.setItem("sb_color", hex);
      colorPicker.querySelectorAll(".swatch").forEach((s) => s.classList.remove("active"));
      btn.classList.add("active");
    });
    colorPicker.appendChild(btn);
  });

  // Check invite URL ?room=XXXX
  const urlParams = new URLSearchParams(window.location.search);
  const inviteRoom = (urlParams.get("room") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  if (inviteRoom) {
    inviteCodeSpan.textContent = inviteRoom;
    roomInput.value = inviteRoom;
    inviteMode.classList.remove("hidden");
  }

  // Audio (procedural Web Audio SFX)
  let audioCtx = null;
  function unlockAudio() {
    if (!audioCtx && (window.AudioContext || window.webkitAudioContext)) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
  }
  function updateSoundBtn() {
    soundBtn.textContent = soundOn ? "SFX On" : "SFX Off";
    soundBtn.classList.toggle("active", soundOn);
  }
  updateSoundBtn();

  function tone(freq, dur, type = "sine", vol = 0.08, slideTo = null, delay = 0) {
    if (!soundOn || !audioCtx || audioCtx.state !== "running") return;
    const now = audioCtx.currentTime + delay;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (slideTo !== null) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, slideTo), now + dur);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(vol, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }

  const sfx = {
    pick() { tone(660, 0.09, "triangle", 0.075, 990); },
    mega() {
      tone(523, 0.14, "triangle", 0.09, 659);
      tone(659, 0.16, "triangle", 0.09, 784, 0.06);
      tone(1046, 0.24, "sine", 0.08, null, 0.12);
    },
    dash() { tone(320, 0.13, "sawtooth", 0.045, 110); },
    bonk() {
      tone(210, 0.12, "square", 0.07, 72);
      tone(440, 0.09, "triangle", 0.06, 180, 0.02);
    },
    shield() { tone(580, 0.16, "sine", 0.08, 1200); },
    powerup() {
      tone(440, 0.1, "triangle", 0.075, 660);
      tone(660, 0.16, "triangle", 0.075, 880, 0.07);
    },
    tick() { tone(880, 0.045, "sine", 0.04); },
    win() {
      [523, 659, 784, 1046].forEach((f, i) => tone(f, 0.22, "triangle", 0.08, null, i * 0.09));
    },
  };

  // Game state
  let ws = null;
  let pendingJoin = null;
  let inGame = false;
  let myId = null;
  let roomCode = "";
  let isPublicRoom = false;
  let arenaRadius = 520;
  let playerRadius = 22;
  let dashCooldownMax = 1.35;
  let botsCount = 0;
  let roundPhase = "playing";
  let lastCountdownBeep = 99;
  let reconnectTimer = null;
  let activeJoinPayload = null;

  const playersMap = new Map(); // id -> smoothed player object
  let stars = [];
  let powerups = [];
  const particles = [];
  const popups = [];
  const trails = [];
  const confetti = [];
  let shakeMag = 0;
  let camX = 0;
  let camY = 0;
  let feverMode = false;
  let toasts = [];
  let lastLbUpdate = 0;

  // Background starfield
  const bgStars = Array.from({ length: 85 }, () => ({
    x: Math.random(),
    y: Math.random(),
    r: 0.7 + Math.random() * 1.7,
    phase: Math.random() * Math.PI * 2,
    spd: 0.7 + Math.random() * 1.6,
  }));

  // Demo orbs for the lively join screen background
  const demoOrbs = Array.from({ length: 5 }, (_, i) => ({
    ang: (i / 5) * Math.PI * 2,
    rad: 140 + (i % 3) * 85,
    spd: (i % 2 === 0 ? 1 : -1) * (0.45 + i * 0.08),
    color: PALETTE[i % PALETTE.length],
  }));

  // Canvas resize
  let viewW = 1280;
  let viewH = 720;
  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    viewW = window.innerWidth;
    viewH = window.innerHeight;
    canvas.width = Math.round(viewW * dpr);
    canvas.height = Math.round(viewH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener("resize", resizeCanvas);
  resizeCanvas();

  // Helpers
  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.classList.remove("hidden");
  }
  function hideError() {
    errorBox.classList.add("hidden");
  }
  function setConnBadge(msg) {
    if (!msg) {
      connBadge.classList.add("hidden");
    } else {
      connBadge.textContent = msg;
      connBadge.classList.remove("hidden");
    }
  }
  function pushToast(text) {
    toasts.push({ text, born: performance.now() });
    if (toasts.length > 4) toasts = toasts.slice(-4);
    renderToasts();
  }
  function renderToasts() {
    toastFeed.innerHTML = "";
    const now = performance.now();
    toasts = toasts.filter((t) => now - t.born < 3200);
    for (const t of toasts) {
      const el = document.createElement("div");
      el.className = "toast-item";
      el.textContent = t.text;
      toastFeed.appendChild(el);
    }
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.ceil(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, "0")}`;
  }

  function addBurst(x, y, color, count = 12, spdMin = 60, spdMax = 210, size = 4) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = spdMin + Math.random() * (spdMax - spdMin);
      particles.push({
        x, y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        life: 0.35 + Math.random() * 0.28,
        maxLife: 0.63,
        color,
        r: size * (0.65 + Math.random() * 0.6),
      });
    }
  }

  function addPopup(x, y, text, color = "#fde68a", size = 16) {
    popups.push({ x, y, text, color, size, life: 0.78, maxLife: 0.78 });
  }

  function spawnConfetti() {
    confetti.length = 0;
    for (let i = 0; i < 90; i++) {
      confetti.push({
        x: Math.random() * viewW,
        y: -20 - Math.random() * 160,
        vx: (Math.random() - 0.5) * 140,
        vy: 110 + Math.random() * 170,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 8,
        color: PALETTE[i % PALETTE.length],
        w: 6 + Math.random() * 6,
        h: 4 + Math.random() * 4,
      });
    }
  }

  // Networking
  function wsUrl() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/ws`;
  }

  function connectAndSend(payload) {
    pendingJoin = payload;
    hideError();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return;
    }
    if (ws && ws.readyState === WebSocket.CONNECTING) {
      return;
    }

    setConnBadge("Connecting to server…");
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      setConnBadge("");
      showError("Could not connect to game server.");
      return;
    }

    ws.addEventListener("open", () => {
      setConnBadge("");
      if (pendingJoin) {
        ws.send(JSON.stringify(pendingJoin));
      }
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleServerMessage(msg);
    });

    ws.addEventListener("close", () => {
      ws = null;
      if (inGame && activeJoinPayload) {
        pushToast("Connection lost — reconnecting…");
        reconnectTimer = setTimeout(() => {
          if (inGame && activeJoinPayload) {
            connectAndSend(activeJoinPayload);
          }
        }, 1400);
      } else {
        setConnBadge("");
      }
    });

    ws.addEventListener("error", () => {
      if (!inGame) {
        setConnBadge("");
        showError("Server waking up or unreachable — try again in a few seconds.");
      }
    });
  }

  function handleServerMessage(msg) {
    if (msg.t === "err") {
      setConnBadge("");
      showError(msg.msg || "Could not join room.");
      pendingJoin = null;
      return;
    }

    if (msg.t === "joined") {
      myId = msg.id;
      roomCode = msg.room;
      isPublicRoom = !!msg.pub;
      arenaRadius = msg.arena || 520;
      playerRadius = msg.pr || 22;
      dashCooldownMax = msg.dashCd || 1.35;
      inGame = true;
      playersMap.clear();
      pendingJoin = null;

      roomCodeLabel.textContent = isPublicRoom ? `PUBLIC · ${roomCode}` : `ROOM · ${roomCode}`;
      joinOverlay.classList.add("hidden");
      podiumOverlay.classList.add("hidden");
      hud.classList.remove("hidden");
      if (isTouch) touchControls.classList.remove("hidden");

      const nextUrl = new URL(window.location.href);
      if (!isPublicRoom) {
        nextUrl.searchParams.set("room", roomCode);
      } else {
        nextUrl.searchParams.delete("room");
      }
      history.replaceState(null, "", nextUrl.toString());
      return;
    }

    if (msg.t === "left") {
      returnToMenu();
      return;
    }

    if (msg.t !== "state" || !inGame) return;

    roundPhase = msg.ph;
    feverMode = !!msg.fv;
    botsCount = msg.bots || 0;
    botsBtn.textContent = `Bots: ${botsCount}`;
    botsBtn.classList.toggle("active", botsCount > 0);
    roundLabel.textContent = `R${msg.rd || 1}`;
    timerText.textContent = formatTime(msg.tl || 0);
    timerPill.classList.toggle("fever", feverMode);
    feverBanner.classList.toggle("hidden", !feverMode);

    if (roundPhase === "playing") {
      podiumOverlay.classList.add("hidden");
      lastPodKey = "";
      const secCeil = Math.ceil(msg.tl || 0);
      if (secCeil <= 5 && secCeil >= 1 && secCeil !== lastCountdownBeep) {
        lastCountdownBeep = secCeil;
        sfx.tick();
      } else if (secCeil > 5) {
        lastCountdownBeep = 99;
      }
    } else if (roundPhase === "ended") {
      podiumOverlay.classList.remove("hidden");
      nextRoundText.textContent = `Next round in ${Math.max(0, Math.ceil(msg.tl || 0))}s…`;
      renderPodium(msg.pod || []);
    }

    // Update players with interpolation targets
    const seen = new Set();
    for (const raw of msg.p || []) {
      seen.add(raw.id);
      const existing = playersMap.get(raw.id);
      if (existing) {
        existing.tx = raw.x;
        existing.ty = raw.y;
        existing.n = raw.n;
        existing.c = raw.c;
        existing.b = raw.b;
        existing.fx = raw.fx;
        existing.fy = raw.fy;
        existing.s = raw.s;
        existing.k = raw.k;
        existing.d = raw.d;
        existing.cd = raw.cd;
        existing.st = raw.st;
        existing.iv = raw.iv;
        existing.sh = raw.sh;
        existing.mg = raw.mg;
      } else {
        playersMap.set(raw.id, {
          ...raw,
          tx: raw.x,
          ty: raw.y,
        });
      }
    }
    for (const id of playersMap.keys()) {
      if (!seen.has(id)) playersMap.delete(id);
    }

    stars = msg.st || [];
    powerups = msg.pu || [];

    // Process events
    for (const ev of msg.ev || []) {
      if (ev.k === "pick") {
        addBurst(ev.x, ev.y, ev.mega ? "#fde047" : "#fef08a", ev.mega ? 18 : 7, 45, 190, ev.mega ? 5 : 3.2);
        if (ev.id === myId || ev.mega) {
          addPopup(ev.x, ev.y - 10, ev.mega ? "+5" : "+1", ev.mega ? "#fde047" : "#f8fafc", ev.mega ? 21 : 14);
        }
        if (ev.id === myId) {
          ev.mega ? sfx.mega() : sfx.pick();
        }
      } else if (ev.k === "dash") {
        if (ev.id === myId) sfx.dash();
        addBurst(ev.x, ev.y, ev.c || "#ffffff", 6, 30, 120, 3);
      } else if (ev.k === "bonk") {
        addBurst(ev.x, ev.y, "#fb7185", 18, 90, 290, 4.5);
        addPopup(ev.x, ev.y - 18, "BONK!", "#fb7185", 20);
        if (ev.by_id === myId || ev.v_id === myId) {
          shakeMag = Math.max(shakeMag, ev.v_id === myId ? 11 : 7);
          sfx.bonk();
        }
        pushToast(`${ev.by} bonked ${ev.victim}!`);
      } else if (ev.k === "shield_break") {
        addBurst(ev.x, ev.y, "#38bdf8", 18, 80, 240, 4);
        addPopup(ev.x, ev.y - 16, "BLOCKED!", "#7dd3fc", 17);
        sfx.shield();
      } else if (ev.k === "clash") {
        addBurst(ev.x, ev.y, "#fef08a", 20, 110, 280, 4.5);
        addPopup(ev.x, ev.y - 16, "CLASH!", "#fde68a", 18);
        shakeMag = Math.max(shakeMag, 6);
        sfx.bonk();
      } else if (ev.k === "powerup") {
        const col = ev.kind === "shield" ? "#38bdf8" : "#c084fc";
        addBurst(ev.x, ev.y, col, 16, 60, 210, 4);
        if (ev.id === myId) {
          addPopup(ev.x, ev.y - 16, ev.kind === "shield" ? "SHIELD!" : "MAGNET!", col, 18);
          sfx.powerup();
        }
      } else if (ev.k === "join") {
        pushToast(`${ev.name} joined`);
      } else if (ev.k === "leave") {
        pushToast(`${ev.name} left`);
      } else if (ev.k === "round_end") {
        pushToast(`${ev.winner} won with ${ev.score}!`);
        spawnConfetti();
        sfx.win();
      } else if (ev.k === "round_start") {
        pushToast(`Round ${ev.round} started!`);
      }
    }

    const nowMs = performance.now();
    if (nowMs - lastLbUpdate > 140) {
      lastLbUpdate = nowMs;
      renderLeaderboard();
    }
  }

  function renderLeaderboard() {
    const sorted = Array.from(playersMap.values()).sort((a, b) => (b.s - a.s) || (b.k - a.k) || a.n.localeCompare(b.n));
    lbRows.innerHTML = "";
    sorted.slice(0, 6).forEach((p, idx) => {
      const row = document.createElement("div");
      row.className = "lb-row" + (p.id === myId ? " me" : "");

      const dot = document.createElement("span");
      dot.className = "lb-dot";
      dot.style.background = p.c;

      const name = document.createElement("span");
      name.className = "lb-name";
      name.textContent = (idx === 0 && p.s > 0 ? "👑 " : "") + p.n;

      const score = document.createElement("span");
      score.className = "lb-score";
      score.textContent = String(p.s);

      row.appendChild(dot);
      row.appendChild(name);
      if (p.b) {
        const tag = document.createElement("span");
        tag.className = "lb-bot";
        tag.textContent = "BOT";
        row.appendChild(tag);
      }
      row.appendChild(score);
      lbRows.appendChild(row);
    });
  }

  let lastPodKey = "";
  function renderPodium(pod) {
    const key = pod.map((e) => `${e.id}:${e.score}`).join("|");
    if (key === lastPodKey && podiumList.children.length > 0) return;
    lastPodKey = key;

    const medals = ["🥇", "🥈", "🥉"];
    winnerTitle.textContent = pod.length ? `${pod[0].name} Wins!` : "Round Over!";
    podiumList.innerHTML = "";
    pod.forEach((entry, idx) => {
      const row = document.createElement("div");
      row.className = "podium-row" + (idx === 0 ? " rank-1" : "");

      const med = document.createElement("div");
      med.className = "podium-medal";
      med.textContent = medals[idx] || `#${idx + 1}`;

      const dot = document.createElement("span");
      dot.className = "lb-dot";
      dot.style.background = entry.color;

      const nm = document.createElement("div");
      nm.className = "podium-name";
      nm.textContent = entry.name + (entry.bot ? " (BOT)" : "");

      const stats = document.createElement("div");
      stats.className = "podium-stats";
      const sc = document.createElement("div");
      sc.className = "podium-score";
      sc.textContent = `${entry.score} ★`;
      const bk = document.createElement("div");
      bk.className = "podium-bonks";
      bk.textContent = `${entry.bonks} bonk${entry.bonks === 1 ? "" : "s"}`;
      stats.appendChild(sc);
      stats.appendChild(bk);

      row.appendChild(med);
      row.appendChild(dot);
      row.appendChild(nm);
      row.appendChild(stats);
      podiumList.appendChild(row);
    });
  }

  function returnToMenu() {
    inGame = false;
    activeJoinPayload = null;
    pendingJoin = null;
    myId = null;
    playersMap.clear();
    hud.classList.add("hidden");
    podiumOverlay.classList.add("hidden");
    touchControls.classList.add("hidden");
    joinOverlay.classList.remove("hidden");
    lastPodKey = "";
  }

  // UI Actions
  function getJoinBase(mode, room = "") {
    const cleanName = nameInput.value.trim().slice(0, 16) || `Star${Math.floor(10 + Math.random() * 89)}`;
    localStorage.setItem("sb_name", cleanName);
    localStorage.setItem("sb_color", selectedColor);
    const payload = { t: "join", mode, name: cleanName, color: selectedColor };
    if (room) payload.room = room;
    activeJoinPayload = payload;
    return payload;
  }

  playPublicBtn.addEventListener("click", () => {
    unlockAudio();
    connectAndSend(getJoinBase("public"));
  });

  createRoomBtn.addEventListener("click", () => {
    unlockAudio();
    connectAndSend(getJoinBase("create"));
  });

  joinCodeBtn.addEventListener("click", () => {
    unlockAudio();
    const code = roomInput.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!code) {
      showError("Enter a room code first.");
      return;
    }
    connectAndSend(getJoinBase("code", code));
  });

  joinInviteBtn.addEventListener("click", () => {
    unlockAudio();
    if (inviteRoom) {
      connectAndSend(getJoinBase("code", inviteRoom));
    }
  });

  roomInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") joinCodeBtn.click();
  });
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      if (inviteRoom) joinInviteBtn.click();
      else playPublicBtn.click();
    }
  });

  copyRoomBtn.addEventListener("click", () => {
    const url = new URL(window.location.href);
    if (!isPublicRoom && roomCode) {
      url.searchParams.set("room", roomCode);
    } else {
      url.searchParams.delete("room");
    }
    const shareText = url.toString();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(shareText).then(() => {
        copyRoomHint.textContent = "Copied!";
        pushToast("Invite link copied — send it to friends!");
        setTimeout(() => { copyRoomHint.textContent = "Copy Link"; }, 1800);
      }).catch(() => {
        pushToast(`Room code: ${roomCode}`);
      });
    } else {
      pushToast(`Room code: ${roomCode}`);
    }
  });

  botsBtn.addEventListener("click", () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: "bots", on: botsCount === 0 }));
    }
  });

  soundBtn.addEventListener("click", () => {
    unlockAudio();
    soundOn = !soundOn;
    localStorage.setItem("sb_sound", soundOn ? "1" : "0");
    updateSoundBtn();
  });

  leaveBtn.addEventListener("click", () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: "leave" }));
    } else {
      returnToMenu();
    }
  });

  rematchBtn.addEventListener("click", () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: "rematch" }));
    }
  });

  // Input handling
  const keys = new Set();
  let dashQueued = false;
  let joyX = 0;
  let joyY = 0;
  let joyPointerId = null;

  window.addEventListener("keydown", (e) => {
    if (!inGame) return;
    if (document.activeElement && document.activeElement.tagName === "INPUT") return;
    unlockAudio();
    const k = e.key.toLowerCase();
    if (["arrowup", "arrowdown", "arrowleft", "arrowright", " "].includes(k)) {
      e.preventDefault();
    }
    if (k === " " || k === "shift" || k === "e") {
      if (!e.repeat) dashQueued = true;
    }
    keys.add(k);
  });

  window.addEventListener("keyup", (e) => {
    keys.delete(e.key.toLowerCase());
  });

  window.addEventListener("blur", () => keys.clear());

  canvas.addEventListener("mousedown", (e) => {
    if (inGame && e.button === 0 && roundPhase === "playing") {
      unlockAudio();
      dashQueued = true;
    }
  });

  // Mobile joystick
  function updateJoyFromTouch(clientX, clientY) {
    const rect = joystickZone.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = 40;
    let dx = clientX - cx;
    let dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > maxR) {
      dx = (dx / dist) * maxR;
      dy = (dy / dist) * maxR;
    }
    joyX = dx / maxR;
    joyY = dy / maxR;
    joystickKnob.style.transform = `translate(${dx}px, ${dy}px)`;
  }

  joystickZone.addEventListener("pointerdown", (e) => {
    unlockAudio();
    joyPointerId = e.pointerId;
    joystickZone.setPointerCapture(e.pointerId);
    updateJoyFromTouch(e.clientX, e.clientY);
  });
  joystickZone.addEventListener("pointermove", (e) => {
    if (e.pointerId !== joyPointerId) return;
    updateJoyFromTouch(e.clientX, e.clientY);
  });
  function endJoy(e) {
    if (e.pointerId !== joyPointerId) return;
    joyPointerId = null;
    joyX = 0;
    joyY = 0;
    joystickKnob.style.transform = "translate(0px, 0px)";
  }
  joystickZone.addEventListener("pointerup", endJoy);
  joystickZone.addEventListener("pointercancel", endJoy);

  touchDashBtn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    unlockAudio();
    dashQueued = true;
  });

  let lastSentX = 0;
  let lastSentY = 0;
  let lastInputSent = 0;
  function sendInput(nowMs) {
    if (!inGame || !ws || ws.readyState !== WebSocket.OPEN) return;
    let ix = joyX;
    let iy = joyY;
    if (keys.has("w") || keys.has("arrowup")) iy -= 1;
    if (keys.has("s") || keys.has("arrowdown")) iy += 1;
    if (keys.has("a") || keys.has("arrowleft")) ix -= 1;
    if (keys.has("d") || keys.has("arrowright")) ix += 1;
    const len = Math.hypot(ix, iy);
    if (len > 1) {
      ix /= len;
      iy /= len;
    }

    const changed = Math.abs(ix - lastSentX) > 0.04 || Math.abs(iy - lastSentY) > 0.04;
    if (dashQueued || changed || nowMs - lastInputSent > 110) {
      lastSentX = ix;
      lastSentY = iy;
      lastInputSent = nowMs;
      ws.send(JSON.stringify({
        t: "in",
        x: Math.round(ix * 100) / 100,
        y: Math.round(iy * 100) / 100,
        d: dashQueued ? 1 : 0,
      }));
      dashQueued = false;
    }
  }

  // Drawing helpers
  function drawStarShape(x, y, outerR, innerR, points, rot) {
    ctx.beginPath();
    for (let i = 0; i < points * 2; i++) {
      const r = i % 2 === 0 ? outerR : innerR;
      const a = rot + (i * Math.PI) / points;
      const px = x + Math.cos(a) * r;
      const py = y + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }

  function drawArena(timeSec, dt) {
    // Background gradient
    const bg = ctx.createRadialGradient(viewW * 0.5, viewH * 0.5, 40, viewW * 0.5, viewH * 0.5, Math.max(viewW, viewH) * 0.72);
    bg.addColorStop(0, "#111a34");
    bg.addColorStop(1, "#060912");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, viewW, viewH);

    // Distant twinkling starfield
    for (const s of bgStars) {
      const tw = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(timeSec * s.spd + s.phase));
      ctx.fillStyle = `rgba(226, 232, 240, ${(tw * 0.55).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(s.x * viewW, s.y * viewH, s.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Dynamic zoom so arena always feels balanced on desktop & mobile
    const minDim = Math.min(viewW, viewH);
    const scale = inGame
      ? Math.max(0.56, Math.min(1.02, minDim / 780))
      : Math.max(0.5, Math.min(0.88, minDim / 1120));

    // Smooth camera follows local player slightly
    let targetCamX = 0;
    let targetCamY = 0;
    if (inGame && myId && playersMap.has(myId)) {
      const me = playersMap.get(myId);
      const follow = minDim < 720 ? 0.45 : 0.24;
      targetCamX = me.x * follow;
      targetCamY = me.y * follow;
    }
    const camBlend = 1 - Math.exp(-5.5 * dt);
    camX += (targetCamX - camX) * camBlend;
    camY += (targetCamY - camY) * camBlend;

    const sx = shakeMag > 0.2 ? (Math.random() - 0.5) * shakeMag * 2 : 0;
    const sy = shakeMag > 0.2 ? (Math.random() - 0.5) * shakeMag * 2 : 0;
    shakeMag *= Math.pow(0.00018, dt);

    ctx.save();
    ctx.translate(viewW * 0.5 + sx, viewH * 0.5 + sy);
    ctx.scale(scale, scale);
    ctx.translate(-camX, -camY);

    // Arena outer glow
    const rimPulse = feverMode ? (0.55 + 0.45 * Math.sin(timeSec * 8)) : 0;
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, arenaRadius + 10, 0, Math.PI * 2);
    ctx.fillStyle = feverMode
      ? `rgba(251, 113, 133, ${(0.08 + rimPulse * 0.09).toFixed(3)})`
      : "rgba(56, 189, 248, 0.06)";
    ctx.fill();
    ctx.restore();

    // Arena floor
    const floorGrad = ctx.createRadialGradient(0, -60, 40, 0, 0, arenaRadius);
    floorGrad.addColorStop(0, "#172244");
    floorGrad.addColorStop(0.75, "#111936");
    floorGrad.addColorStop(1, "#0d142a");
    ctx.beginPath();
    ctx.arc(0, 0, arenaRadius, 0, Math.PI * 2);
    ctx.fillStyle = floorGrad;
    ctx.fill();

    // Subtle concentric rings + cross lines
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, arenaRadius, 0, Math.PI * 2);
    ctx.clip();

    ctx.strokeStyle = "rgba(148, 163, 184, 0.075)";
    ctx.lineWidth = 2;
    [130, 260, 390].forEach((r) => {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
    });
    ctx.beginPath();
    ctx.moveTo(-arenaRadius, 0);
    ctx.lineTo(arenaRadius, 0);
    ctx.moveTo(0, -arenaRadius);
    ctx.lineTo(0, arenaRadius);
    ctx.stroke();
    ctx.restore();

    // Crisp rim border
    ctx.beginPath();
    ctx.arc(0, 0, arenaRadius, 0, Math.PI * 2);
    ctx.lineWidth = feverMode ? 6 : 4;
    ctx.strokeStyle = feverMode
      ? `rgba(251, 113, 133, ${(0.65 + rimPulse * 0.35).toFixed(2)})`
      : "rgba(56, 189, 248, 0.36)";
    ctx.stroke();

    if (!inGame) {
      // Animated ambient demo orbs on title screen
      for (const d of demoOrbs) {
        d.ang += d.spd * dt;
        const x = Math.cos(d.ang) * d.rad;
        const y = Math.sin(d.ang) * d.rad;
        drawPlayerOrb({
          x, y, c: d.color, n: "", s: 0,
          fx: -Math.sin(d.ang) * Math.sign(d.spd),
          fy: Math.cos(d.ang) * Math.sign(d.spd),
          d: 0, cd: 0, st: 0, iv: 0, sh: 0, mg: 0,
        }, false, false, timeSec);
      }
      ctx.restore();
      return;
    }

    // Power-ups
    for (const pu of powerups) {
      const [px, py, kind] = pu;
      const bob = Math.sin(timeSec * 4.5 + px) * 3;
      const isShield = kind === "shield";
      const col = isShield ? "#38bdf8" : "#c084fc";

      ctx.save();
      ctx.translate(px, py + bob);
      const glow = ctx.createRadialGradient(0, 0, 2, 0, 0, 26);
      glow.addColorStop(0, col + "66");
      glow.addColorStop(1, col + "00");
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(0, 0, 26, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#0f172a";
      ctx.strokeStyle = col;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 0, 15, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = col;
      ctx.font = "bold 15px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(isShield ? "🛡" : "🧲", 0, 1);
      ctx.restore();
    }

    // Stars
    for (const st of stars) {
      const [sxPos, syPos, kind, id] = st;
      const mega = kind === 1;
      const drop = kind === 2;
      const bob = Math.sin(timeSec * 3.8 + id) * (mega ? 3.5 : 2.2);
      const rot = timeSec * (mega ? 1.8 : 1.1) + id;
      const outer = mega ? 16 : (drop ? 10.5 : 11);
      const inner = outer * 0.48;
      const col = mega ? "#fde047" : (drop ? "#fb923c" : "#fef08a");

      ctx.save();
      ctx.translate(sxPos, syPos + bob);
      const glowR = mega ? 30 : 18;
      const g = ctx.createRadialGradient(0, 0, 1, 0, 0, glowR);
      g.addColorStop(0, mega ? "rgba(253, 224, 71, 0.55)" : (drop ? "rgba(251, 146, 60, 0.4)" : "rgba(254, 240, 138, 0.32)"));
      g.addColorStop(1, "rgba(253, 224, 71, 0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, glowR, 0, Math.PI * 2);
      ctx.fill();

      drawStarShape(0, 0, outer, inner, 5, rot);
      ctx.fillStyle = col;
      ctx.fill();
      if (mega) {
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#fffbeb";
        ctx.stroke();
      }
      ctx.restore();
    }

    // Dash trails
    for (let i = trails.length - 1; i >= 0; i--) {
      const tr = trails[i];
      tr.life -= dt;
      if (tr.life <= 0) {
        trails.splice(i, 1);
        continue;
      }
      const alpha = (tr.life / tr.maxLife) * 0.38;
      ctx.fillStyle = tr.c;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(tr.x, tr.y, playerRadius * (0.5 + 0.45 * (tr.life / tr.maxLife)), 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    // Find current leader
    let leaderId = null;
    let bestScore = 0;
    for (const p of playersMap.values()) {
      if (p.s > bestScore) {
        bestScore = p.s;
        leaderId = p.id;
      }
    }

    // Players (draw me last so I'm always crisp on top)
    const plist = Array.from(playersMap.values());
    plist.sort((a, b) => (a.id === myId ? 1 : b.id === myId ? -1 : 0));
    for (const p of plist) {
      const rate = p.id === myId ? 24 : 16;
      const lerp = 1 - Math.exp(-rate * dt);
      p.x += (p.tx - p.x) * lerp;
      p.y += (p.ty - p.y) * lerp;
      if (p.d && Math.random() < Math.min(1, dt * 45)) {
        trails.push({ x: p.x, y: p.y, c: p.c, life: 0.22, maxLife: 0.22 });
      }
      drawPlayerOrb(p, p.id === myId, p.id === leaderId && bestScore > 0, timeSec);
    }

    // Particles
    for (let i = particles.length - 1; i >= 0; i--) {
      const pt = particles[i];
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      const drag = Math.pow(0.012, dt);
      pt.vx *= drag;
      pt.vy *= drag;
      pt.life -= dt;
      if (pt.life <= 0) {
        particles.splice(i, 1);
        continue;
      }
      ctx.globalAlpha = Math.max(0, pt.life / pt.maxLife);
      ctx.fillStyle = pt.color;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Popups
    for (let i = popups.length - 1; i >= 0; i--) {
      const pp = popups[i];
      pp.y -= 38 * dt;
      pp.life -= dt;
      if (pp.life <= 0) {
        popups.splice(i, 1);
        continue;
      }
      const alpha = Math.min(1, (pp.life / pp.maxLife) * 1.6);
      ctx.globalAlpha = alpha;
      ctx.font = `900 ${pp.size}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineWidth = 4;
      ctx.strokeStyle = "rgba(7, 11, 22, 0.85)";
      ctx.strokeText(pp.text, pp.x, pp.y);
      ctx.fillStyle = pp.color;
      ctx.fillText(pp.text, pp.x, pp.y);
    }
    ctx.globalAlpha = 1;

    ctx.restore();

    // Screen-space confetti at round end
    if (roundPhase === "ended" && confetti.length > 0) {
      for (const cf of confetti) {
        cf.x += cf.vx * dt;
        cf.y += cf.vy * dt;
        cf.rot += cf.vrot * dt;
        if (cf.y > viewH + 20) cf.y = -20;
        ctx.save();
        ctx.translate(cf.x, cf.y);
        ctx.rotate(cf.rot);
        ctx.fillStyle = cf.color;
        ctx.fillRect(-cf.w / 2, -cf.h / 2, cf.w, cf.h);
        ctx.restore();
      }
    }
  }

  function drawPlayerOrb(p, isMe, isLeader, timeSec) {
    const r = playerRadius;
    const blink = p.iv && !p.d && Math.floor(timeSec * 14) % 2 === 0;

    ctx.save();
    ctx.translate(p.x, p.y);

    // Magnet aura
    if (p.mg > 0) {
      const pulse = (timeSec * 2) % 1;
      ctx.strokeStyle = `rgba(192, 132, 252, ${(0.45 * (1 - pulse)).toFixed(2)})`;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(0, 0, r + 14 + pulse * 48, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Dash cooldown ring (for local player)
    if (isMe && p.cd > 0) {
      const prog = 1 - Math.min(1, p.cd / dashCooldownMax);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(0, 0, r + 9, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = "#fde047";
      ctx.lineWidth = 3.5;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(0, 0, r + 9, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * prog);
      ctx.stroke();
    }

    // Shadow
    ctx.fillStyle = "rgba(0, 0, 0, 0.34)";
    ctx.beginPath();
    ctx.ellipse(0, r * 0.72, r * 0.85, r * 0.42, 0, 0, Math.PI * 2);
    ctx.fill();

    // Soft glow
    if (p.d || isMe) {
      ctx.fillStyle = p.d ? p.c + "66" : "rgba(255, 255, 255, 0.12)";
      ctx.beginPath();
      ctx.arc(0, 0, r + (p.d ? 10 : 5), 0, Math.PI * 2);
      ctx.fill();
    }

    // Orb body
    ctx.globalAlpha = blink ? 0.55 : 1;
    ctx.fillStyle = p.c;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();

    // Outline
    ctx.lineWidth = isMe ? 3 : 2;
    ctx.strokeStyle = isMe ? "#ffffff" : "rgba(15, 23, 42, 0.65)";
    ctx.stroke();

    // Top glossy highlight
    ctx.fillStyle = "rgba(255, 255, 255, 0.28)";
    ctx.beginPath();
    ctx.ellipse(-r * 0.26, -r * 0.34, r * 0.38, r * 0.2, -0.4, 0, Math.PI * 2);
    ctx.fill();

    // Expressive eyes looking in facing direction
    const fx = p.fx || 1;
    const fy = p.fy || 0;
    const perpX = -fy;
    const perpY = fx;
    const ex1 = fx * 5 + perpX * 6;
    const ey1 = fy * 5 + perpY * 6 - 1;
    const ex2 = fx * 5 - perpX * 6;
    const ey2 = fy * 5 - perpY * 6 - 1;

    if (p.st) {
      // Stunned X eyes
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = 2.4;
      [[ex1, ey1], [ex2, ey2]].forEach(([ex, ey]) => {
        ctx.beginPath();
        ctx.moveTo(ex - 3, ey - 3);
        ctx.lineTo(ex + 3, ey + 3);
        ctx.moveTo(ex + 3, ey - 3);
        ctx.lineTo(ex - 3, ey + 3);
        ctx.stroke();
      });
    } else {
      ctx.fillStyle = "#0f172a";
      const er = p.d ? 3.8 : 3.2;
      ctx.beginPath();
      ctx.arc(ex1, ey1, er, 0, Math.PI * 2);
      ctx.arc(ex2, ey2, er, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(ex1 + fx * 1.1 - 0.8, ey1 + fy * 1.1 - 1, 1.2, 0, Math.PI * 2);
      ctx.arc(ex2 + fx * 1.1 - 0.8, ey2 + fy * 1.1 - 1, 1.2, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.globalAlpha = 1;

    // Shield bubble
    if (p.sh > 0) {
      ctx.strokeStyle = "#7dd3fc";
      ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 0, r + 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Leader crown
    if (isLeader) {
      ctx.font = "16px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText("👑", 0, -r - 7);
    }

    // Nameplate
    if (p.n) {
      ctx.font = "700 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = "rgba(7, 11, 22, 0.88)";
      ctx.strokeText(p.n, 0, r + 7);
      ctx.fillStyle = isMe ? "#fef08a" : "#e2e8f0";
      ctx.fillText(p.n, 0, r + 7);
    }

    ctx.restore();
  }

  // Main render loop
  let lastToastTrim = 0;
  let lastFrameMs = performance.now();
  function frame(nowMs) {
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    sendInput(nowMs);
    drawArena(nowMs / 1000, dt);
    if (nowMs - lastToastTrim > 400 && toasts.length > 0) {
      lastToastTrim = nowMs;
      renderToasts();
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
