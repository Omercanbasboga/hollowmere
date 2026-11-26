// Where level settings come from. By default a JSON file shipped next to the
// game, shaped exactly like the live-ops API response. Point the game at a
// running hollowmere-liveops instead with ?liveops=https://your-host, and if
// neither answers it falls back to DEFAULT_CONFIG.
const LIVEOPS_URL = new URLSearchParams(location.search).get("liveops");
const configUrl = (levelId) =>
  LIVEOPS_URL ? `${LIVEOPS_URL.replace(/\/$/, "")}/api/configs/${levelId}` : `config/level-${levelId}.json`;
const LEVEL_ID = "1";

const DEFAULT_CONFIG = {
  boardSize: 7,
  moveLimit: 20,
  wardTarget: 8,
  difficultyMultiplier: 1.0,
};

const CREATURES = [
  { id: "moth", name: "Grave Moth", color: "#b47cff", icon: "icon-moth",
    flavor: "The small stuff. Comes up in swarms." },
  { id: "bone", name: "Bonewretch", color: "#e7e2d6", icon: "icon-bone",
    flavor: "Whatever used to hold a sword down here, still trying to." },
  { id: "serpent", name: "Fen Serpent", color: "#5fbf7a", icon: "icon-serpent",
    flavor: "The water table isn't supposed to have things living in it." },
  { id: "ashling", name: "Ashling", color: "#ff8a4c", icon: "icon-ashling",
    flavor: "A wisp of whatever burned this place the first time." },
  { id: "drowspawn", name: "Drowspawn", color: "#4b3f6b", icon: "icon-drowspawn",
    flavor: "The one nobody wants to see reach the surface." },
];

const state = {
  boardSize: 7,
  moveLimit: 20,
  wardTarget: 8,
  difficultyMultiplier: 1.0,
  movesLeft: 0,
  board: [],
  sealed: new Set(),
  sealAnimated: new Set(),
  wardProgress: {},
  selected: null,
  gameOver: false,
  lastConfig: null,
  animating: false,
  clearingCells: new Set(),
  newCells: new Set(),
  shakeCells: new Set(),
  score: 0,
  floor: 1,
  muted: false,
};

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Sound -----------------------------------------------------------
// Small Web Audio synth, no audio files. Every sound is a couple of
// oscillator envelopes so there's nothing to load and nothing to break
// if a browser blocks autoplay before the first click.

let audioCtx = null;

function getAudioCtx() {
  if (state.muted) return null;
  if (!audioCtx) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    audioCtx = new Ctor();
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

function tone(freq, { duration = 0.12, type = "sine", gain = 0.08, delay = 0 } = {}) {
  const ctx = getAudioCtx();
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  const start = ctx.currentTime + delay;
  amp.gain.setValueAtTime(0, start);
  amp.gain.linearRampToValueAtTime(gain, start + 0.015);
  amp.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(amp);
  amp.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

const sfx = {
  select: () => tone(520, { duration: 0.08, type: "triangle", gain: 0.05 }),
  invalid: () => {
    tone(160, { duration: 0.16, type: "square", gain: 0.05 });
    tone(120, { duration: 0.18, type: "square", gain: 0.04, delay: 0.03 });
  },
  match: (comboStep) => {
    const base = 440 + Math.min(comboStep, 6) * 60;
    tone(base, { duration: 0.16, type: "triangle", gain: 0.07 });
    tone(base * 1.5, { duration: 0.14, type: "sine", gain: 0.05, delay: 0.02 });
  },
  seal: () => {
    [440, 554, 659, 880].forEach((f, i) =>
      tone(f, { duration: 0.35, type: "sine", gain: 0.06, delay: i * 0.06 })
    );
  },
  win: () => {
    [523, 659, 784, 1046].forEach((f, i) =>
      tone(f, { duration: 0.3, type: "triangle", gain: 0.07, delay: i * 0.12 })
    );
  },
  lose: () => {
    [392, 349, 293, 246].forEach((f, i) =>
      tone(f, { duration: 0.35, type: "sawtooth", gain: 0.05, delay: i * 0.14 })
    );
  },
  reshuffle: () => tone(300, { duration: 0.2, type: "sine", gain: 0.05 }),
};

function loadMuted() {
  try {
    return localStorage.getItem("hollowmere-muted") === "1";
  } catch (e) {
    return false;
  }
}

function saveMuted(muted) {
  try {
    localStorage.setItem("hollowmere-muted", muted ? "1" : "0");
  } catch (e) {}
}

async function loadConfig(levelId) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(configUrl(levelId), {
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) throw new Error("bad status " + res.status);
    const data = await res.json();
    return {
      boardSize: data.boardSize,
      moveLimit: data.moveLimit,
      wardTarget: data.wardTarget,
      difficultyMultiplier: data.difficultyMultiplier,
    };
  } catch (err) {
    console.warn("level config unreachable, using defaults:", err.message);
    return DEFAULT_CONFIG;
  }
}

// Scales a fresh config for the floor after the one that was just won.
// Board stays a fixed size (the CSS grid is tuned for it), everything
// else tightens up so floor 5 actually feels different from floor 1.
function nextFloorConfig(baseConfig, floor) {
  return {
    boardSize: baseConfig.boardSize,
    moveLimit: Math.max(12, baseConfig.moveLimit - (floor - 1) * 2),
    wardTarget: baseConfig.wardTarget + Math.floor((floor - 1) * 1.5),
    difficultyMultiplier: baseConfig.difficultyMultiplier + (floor - 1) * 0.35,
  };
}

function randomUnsealedType() {
  const available = CREATURES.filter((c) => !state.sealed.has(c.id));
  if (available.length === 0) return null;
  // Drowspawn gets weighted up by the difficulty knob, everything else
  // is even. Makes the "harder" levels actually feel different instead
  // of just being a number nobody sees.
  const weights = available.map((c) =>
    c.id === "drowspawn" ? state.difficultyMultiplier : 1
  );
  const total = weights.reduce((a, b) => a + b, 0);
  let roll = Math.random() * total;
  for (let i = 0; i < available.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return available[i].id;
  }
  return available[available.length - 1].id;
}

function findMatches(board) {
  const n = state.boardSize;
  const matched = new Set();

  for (let r = 0; r < n; r++) {
    let count = 1;
    for (let c = 1; c <= n; c++) {
      const cur = c < n ? board[r][c] : undefined;
      const prev = board[r][c - 1];
      if (cur !== null && cur === prev) {
        count++;
      } else {
        if (count >= 3) {
          for (let k = c - count; k < c; k++) matched.add(r + "," + k);
        }
        count = 1;
      }
    }
  }

  for (let c = 0; c < n; c++) {
    let count = 1;
    for (let r = 1; r <= n; r++) {
      const cur = r < n ? board[r][c] : undefined;
      const prev = board[r - 1][c];
      if (cur !== null && cur === prev) {
        count++;
      } else {
        if (count >= 3) {
          for (let k = r - count; k < r; k++) matched.add(k + "," + c);
        }
        count = 1;
      }
    }
  }

  return matched;
}

// Brute-force check used only for softlock detection: is there any
// adjacent swap left on the board that would produce a match? Board is
// at most 9x9 in practice, so this is cheap enough to run after every
// settle without a smarter approach.
function hasAnyMove() {
  const n = state.boardSize;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (c + 1 < n) {
        swapCells(r, c, r, c + 1);
        const found = findMatches(state.board).size > 0;
        swapCells(r, c, r, c + 1);
        if (found) return true;
      }
      if (r + 1 < n) {
        swapCells(r, c, r + 1, c);
        const found = findMatches(state.board).size > 0;
        swapCells(r, c, r + 1, c);
        if (found) return true;
      }
    }
  }
  return false;
}

function reshuffleBoard() {
  const n = state.boardSize;
  const pool = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (state.board[r][c] !== null) pool.push(state.board[r][c]);
    }
  }
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  let idx = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (state.board[r][c] !== null) state.board[r][c] = pool[idx++];
    }
  }
  let safety = 0;
  let stuck = findMatches(state.board);
  while (stuck.size > 0 && safety < 20) {
    clearCells(stuck);
    applyGravityAndRefill();
    stuck = findMatches(state.board);
    safety++;
  }
}

function tallyWard(matchSet) {
  for (const key of matchSet) {
    const [r, c] = key.split(",").map(Number);
    const id = state.board[r][c];
    if (id) state.wardProgress[id] = (state.wardProgress[id] || 0) + 1;
  }
}

function clearCells(matchSet) {
  for (const key of matchSet) {
    const [r, c] = key.split(",").map(Number);
    state.board[r][c] = null;
  }
}

function applyGravityAndRefill() {
  const n = state.boardSize;
  const newCells = new Set();
  for (let c = 0; c < n; c++) {
    const survivors = [];
    for (let r = 0; r < n; r++) {
      if (state.board[r][c] !== null) survivors.push(state.board[r][c]);
    }
    const missing = n - survivors.length;
    const newColumn = [];
    for (let i = 0; i < missing; i++) newColumn.push(randomUnsealedType());
    for (const v of survivors) newColumn.push(v);
    for (let r = 0; r < n; r++) {
      state.board[r][c] = newColumn[r];
      if (r < missing) newCells.add(r + "," + c);
    }
  }
  state.newCells = newCells;
}

function showComboPopup(comboStep, gained) {
  const wrap = document.getElementById("board-wrap");
  if (!wrap) return;
  const el = document.createElement("div");
  el.className = "combo-popup";
  el.textContent = comboStep > 0 ? `Chain x${comboStep + 1}  +${gained}` : `+${gained}`;
  wrap.appendChild(el);
  el.addEventListener("animationend", () => el.remove());
  setTimeout(() => el.remove(), 900);
}

async function resolveMatchesLoop(matches) {
  let current = matches;
  let comboStep = 0;
  while (current.size > 0) {
    tallyWard(current);
    const gained = current.size * 10 * (1 + comboStep * 0.5);
    const gainedRounded = Math.round(gained);
    state.score += gainedRounded;
    sfx.match(comboStep);
    showComboPopup(comboStep, gainedRounded);

    state.clearingCells = current;
    render();
    await wait(200);

    state.clearingCells = new Set();
    clearCells(current);
    applyGravityAndRefill();
    render();

    checkSeals();
    render();

    current = findMatches(state.board);
    comboStep++;
  }
}

function checkSeals() {
  for (const creature of CREATURES) {
    if (state.sealed.has(creature.id)) continue;
    if ((state.wardProgress[creature.id] || 0) < state.wardTarget) continue;

    state.sealed.add(creature.id);
    sfx.seal();
    let purgedAny = false;
    for (let r = 0; r < state.boardSize; r++) {
      for (let c = 0; c < state.boardSize; c++) {
        if (state.board[r][c] === creature.id) {
          state.board[r][c] = null;
          purgedAny = true;
        }
      }
    }
    if (purgedAny) applyGravityAndRefill();
  }
}

function checkWinLose() {
  const allSealed = CREATURES.every((c) => state.sealed.has(c.id));
  if (allSealed) {
    state.gameOver = true;
    sfx.win();
    showOverlay(
      "Hollowmere holds.",
      `Floor ${state.floor} cleared. Score: ${state.score}.`,
      "win"
    );
    return true;
  } else if (state.movesLeft <= 0) {
    state.gameOver = true;
    sfx.lose();
    showOverlay(
      "Hollowmere falls.",
      `You ran out of moves on floor ${state.floor}. Score: ${state.score}.`,
      "lose"
    );
    return true;
  }
  return false;
}

async function maybeReshuffle() {
  if (state.gameOver) return;
  if (hasAnyMove()) return;
  sfx.reshuffle();
  const toast = document.getElementById("toast");
  toast.textContent = "No moves left on the board. The wards reshuffle it.";
  toast.classList.add("visible");
  await wait(500);
  reshuffleBoard();
  render();
  await wait(900);
  toast.classList.remove("visible");
}

function swapCells(r1, c1, r2, c2) {
  const tmp = state.board[r1][c1];
  state.board[r1][c1] = state.board[r2][c2];
  state.board[r2][c2] = tmp;
}

async function trySwap(r1, c1, r2, c2) {
  swapCells(r1, c1, r2, c2);
  const matches = findMatches(state.board);
  if (matches.size === 0) {
    swapCells(r1, c1, r2, c2);
    sfx.invalid();
    state.shakeCells = new Set([r1 + "," + c1, r2 + "," + c2]);
    render();
    await wait(220);
    state.shakeCells = new Set();
    render();
    return;
  }

  state.animating = true;
  state.movesLeft -= 1;
  render();

  await resolveMatchesLoop(matches);
  const ended = checkWinLose();

  state.animating = false;
  render();

  if (!ended) await maybeReshuffle();
}

function onTileClick(r, c) {
  if (state.gameOver || state.animating) return;

  if (!state.selected) {
    state.selected = { r, c };
    sfx.select();
    render();
    return;
  }

  const { r: r1, c: c1 } = state.selected;
  state.selected = null;

  if (r1 === r && c1 === c) {
    render();
    return;
  }

  const adjacent = Math.abs(r1 - r) + Math.abs(c1 - c) === 1;
  if (!adjacent) {
    state.selected = { r, c };
    sfx.select();
    render();
    return;
  }

  trySwap(r1, c1, r, c);
}

function render() {
  document.getElementById("moves-count").textContent = state.movesLeft;
  document.getElementById("score-count").textContent = state.score;
  document.getElementById("floor-count").textContent = state.floor;
  renderWards();
  renderBoard();
  state.newCells = new Set();
}

function renderWards() {
  const wardsEl = document.getElementById("wards");
  wardsEl.innerHTML = "";
  for (const creature of CREATURES) {
    const sealed = state.sealed.has(creature.id);
    const progress = Math.min(
      state.wardProgress[creature.id] || 0,
      state.wardTarget
    );
    const pct = sealed ? 100 : Math.round((progress / state.wardTarget) * 100);

    const div = document.createElement("div");
    div.className = "ward" + (sealed ? " sealed" : "");
    if (!sealed && pct >= 80) div.classList.add("ward-near");
    if (sealed && !state.sealAnimated.has(creature.id)) {
      div.classList.add("seal-flash");
      state.sealAnimated.add(creature.id);
    }
    div.title = creature.name + (sealed ? " (sealed)" : "");
    div.innerHTML = `
      <svg style="color:${creature.color}"><use href="#${creature.icon}"></use></svg>
      <div class="ward-info">
        <span class="ward-name">${creature.name}</span>
        <div class="ward-bar-track">
          <div class="ward-bar-fill" style="width:${pct}%;background:${creature.color}"></div>
        </div>
      </div>
    `;
    wardsEl.appendChild(div);
  }
}

function renderBoard() {
  const boardEl = document.getElementById("board");
  boardEl.style.gridTemplateColumns = `repeat(${state.boardSize}, 44px)`;
  boardEl.classList.toggle("busy", state.animating);
  boardEl.innerHTML = "";

  for (let r = 0; r < state.boardSize; r++) {
    for (let c = 0; c < state.boardSize; c++) {
      const key = r + "," + c;
      const typeId = state.board[r][c];
      const creature = CREATURES.find((x) => x.id === typeId);

      const tile = document.createElement("div");
      tile.className = "tile";
      if (state.selected && state.selected.r === r && state.selected.c === c) {
        tile.classList.add("selected");
      }
      if (state.clearingCells.has(key)) {
        tile.classList.add("clearing");
      } else if (state.shakeCells.has(key)) {
        tile.classList.add("shake");
      } else if (state.newCells.has(key)) {
        tile.classList.add("tile-pop");
      }
      if (creature) {
        tile.style.background = creature.color;
        tile.innerHTML = `<svg><use href="#${creature.icon}"></use></svg>`;
      }
      tile.addEventListener("click", () => onTileClick(r, c));
      boardEl.appendChild(tile);
    }
  }
}

function showOverlay(title, text, variant) {
  const card = document.getElementById("overlay-card");
  card.classList.remove("overlay-card--win", "overlay-card--lose");
  card.classList.add(variant === "win" ? "overlay-card--win" : "overlay-card--lose");
  document.getElementById("overlay-title").textContent = title;
  document.getElementById("overlay-text").textContent = text;
  const btn = document.getElementById("overlay-button");
  btn.textContent = variant === "win" ? "Descend to the next floor" : "Try again";
  btn.dataset.variant = variant;
  document.getElementById("overlay").hidden = false;
}

function renderCodex() {
  const codexEl = document.getElementById("codex");
  codexEl.innerHTML = "";
  for (const creature of CREATURES) {
    const div = document.createElement("div");
    div.className = "codex-entry";
    div.innerHTML = `
      <svg style="color:${creature.color}"><use href="#${creature.icon}"></use></svg>
      <div>
        <span class="codex-name">${creature.name}</span>
        <span class="codex-flavor">${creature.flavor}</span>
      </div>
    `;
    codexEl.appendChild(div);
  }
}

function hideOverlay() {
  document.getElementById("overlay").hidden = true;
}

function initGame(config, options = {}) {
  state.lastConfig = config;
  state.boardSize = config.boardSize;
  state.moveLimit = config.moveLimit;
  state.wardTarget = config.wardTarget;
  state.difficultyMultiplier = config.difficultyMultiplier;
  state.movesLeft = config.moveLimit;
  state.sealed = new Set();
  state.sealAnimated = new Set();
  state.wardProgress = {};
  state.selected = null;
  state.gameOver = false;
  state.animating = false;
  state.clearingCells = new Set();
  state.shakeCells = new Set();

  if (options.resetRun) {
    state.score = 0;
    state.floor = 1;
  }

  state.board = [];
  for (let r = 0; r < state.boardSize; r++) {
    const row = [];
    for (let c = 0; c < state.boardSize; c++) row.push(randomUnsealedType());
    state.board.push(row);
  }

  // A fresh board can accidentally start with a match already sitting on
  // it. Clear those quietly, they shouldn't count toward the player.
  let starting = findMatches(state.board);
  let safety = 0;
  while (starting.size > 0 && safety < 20) {
    clearCells(starting);
    applyGravityAndRefill();
    starting = findMatches(state.board);
    safety++;
  }

  state.newCells = new Set();
  for (let r = 0; r < state.boardSize; r++) {
    for (let c = 0; c < state.boardSize; c++) state.newCells.add(r + "," + c);
  }

  hideOverlay();
  render();
  maybeReshuffle();
}

function updateMuteButton() {
  const btn = document.getElementById("mute-button");
  if (!btn) return;
  btn.textContent = state.muted ? "Sound off" : "Sound on";
  btn.classList.toggle("muted", state.muted);
}

const retryBtn = document.getElementById("overlay-button");
retryBtn.addEventListener("click", () => {
  const variant = retryBtn.dataset.variant;
  if (variant === "win") {
    state.floor += 1;
    const base = state.lastConfig || DEFAULT_CONFIG;
    initGame(nextFloorConfig(base, state.floor));
  } else {
    initGame(state.lastConfig || DEFAULT_CONFIG, { resetRun: true });
  }
});

const beginBtn = document.getElementById("begin-button");
beginBtn.addEventListener("click", () => {
  document.getElementById("intro-overlay").hidden = true;
  getAudioCtx();
});

const muteBtn = document.getElementById("mute-button");
if (muteBtn) {
  muteBtn.addEventListener("click", () => {
    state.muted = !state.muted;
    saveMuted(state.muted);
    updateMuteButton();
  });
}

state.muted = loadMuted();
updateMuteButton();
renderCodex();

(async function boot() {
  const config = await loadConfig(LEVEL_ID);
  initGame(config, { resetRun: true });
})();
