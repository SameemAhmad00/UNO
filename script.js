'use strict';

/* =========================================================
   1. CENTRALIZED GAME STATE SCHEMA
========================================================= */
const gameState = {
  mode: 'ai', // 'ai' | 'pass_and_play'
  difficulty: 'medium', // 'easy' | 'medium' | 'hard'
  playerCount: 4, // 2, 3, or 4
  houseRules: {
    stacking: true, // Allow +2 on +2 and +4 on +4
    drawUntilPlayable: false // False = draw 1 card & offer play/pass; True = keep drawing until playable
  },
  deck: [],
  discardPile: [],
  players: [
    // { id: 0, name: 'You', isBot: false, hand: [], saidUno: false, score: 0 }
  ],
  currentTurnIndex: 0,
  direction: 1, // 1 = Clockwise, -1 = Counter-Clockwise
  activeColor: null, // 'red' | 'yellow' | 'green' | 'blue'
  pendingDrawCount: 0, // Tracks stacked +2/+4 penalties
  status: 'menu', // 'menu' | 'playing' | 'awaiting_color' | 'pass_device' | 'round_over'
  turnTimer: 20,
  timerInterval: null
};

/* =========================================================
   2. RUNTIME HELPERS, CONSTANTS & STORAGE
========================================================= */
const COLORS = ['red', 'yellow', 'green', 'blue'];
const STATS_STORAGE_KEY = 'uno_tabletop_stats_v1';
const MUTE_STORAGE_KEY = 'uno_tabletop_muted_v1';

const BOT_PROFILES = [
  { name: 'Nova', avatar: '🦊' },
  { name: 'Blaze', avatar: '🦁' },
  { name: 'Echo', avatar: '🦉' }
];
const HUMAN_AVATARS = ['😎', '🤠', '🧑‍🚀', '🧙'];

const runtime = {
  aiTimeouts: new Set(),
  unoCatchTimeout: null,
  unoGraceTimeout: null,
  unoGracePlayerId: null,
  toastTimeouts: new Map(),
  seatToasts: new Map(),
  drawnPrompt: null, // { playerIndex, card }
  pendingWild: null, // { type: 'play' | 'initial', card, playerIndex }
  lastPlayedColorByPlayer: {},
  statusMessage: 'Match starting...',
  statusIsPenalty: false,
  stats: loadStats(),
  online: {
    ws: null,
    wsUrl: '',
    roomCode: null,
    hostId: null,
    myPlayerId: null,
    myPlayerIndex: 0,
    maxPlayers: 4,
    deckCount: 108,
    lastSummaryStamp: null
  }
};

function loadStats() {
  try {
    const raw = localStorage.getItem(STATS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        gamesPlayed: Number(parsed.gamesPlayed) || 0,
        wins: Number(parsed.wins) || 0,
        totalScore: Number(parsed.totalScore) || 0
      };
    }
  } catch (_) {
    // Ignore storage errors in restricted environments
  }
  return { gamesPlayed: 0, wins: 0, totalScore: 0 };
}

function saveStats() {
  try {
    localStorage.setItem(STATS_STORAGE_KEY, JSON.stringify(runtime.stats));
  } catch (_) {
    // Ignore storage errors
  }
}

/* =========================================================
   3. PROCEDURAL WEB AUDIO API SOUND ENGINE
========================================================= */
class SoundEngine {
  constructor() {
    this.ctx = null;
    this.muted = false;
    try {
      this.muted = localStorage.getItem(MUTE_STORAGE_KEY) === 'true';
    } catch (_) {
      this.muted = false;
    }
  }

  _ensureContext() {
    if (this.muted) return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  toggleMute() {
    this.muted = !this.muted;
    try {
      localStorage.setItem(MUTE_STORAGE_KEY, String(this.muted));
    } catch (_) {
      // Ignore storage errors
    }
    return this.muted;
  }

  playCardSlide() {
    const ctx = this._ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const duration = 0.11;
    const sampleCount = Math.floor(ctx.sampleRate * duration);
    const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / sampleCount);
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1600, now);
    filter.frequency.exponentialRampToValueAtTime(480, now + duration);
    filter.Q.value = 1.4;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.22, now);
    gain.gain.exponentialRampToValueAtTime(0.01, now + duration);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    noise.start(now);
    noise.stop(now + duration);
  }

  playInvalid() {
    const ctx = this._ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    [0, 0.11].forEach((offset) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(150, now + offset);
      osc.frequency.exponentialRampToValueAtTime(95, now + offset + 0.08);

      gain.gain.setValueAtTime(0.22, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.005, now + offset + 0.085);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.09);
    });
  }

  playPenalty() {
    const ctx = this._ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(400, now);
    osc.frequency.exponentialRampToValueAtTime(120, now + 0.34);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1200, now);

    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.008, now + 0.35);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.36);
  }

  playUnoShout() {
    const ctx = this._ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99]; // C5 - E5 - G5
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.06);

      gain.gain.setValueAtTime(0.001, now + idx * 0.06);
      gain.gain.linearRampToValueAtTime(0.2, now + idx * 0.06 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.008, now + idx * 0.06 + 0.28);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.06);
      osc.stop(now + idx * 0.06 + 0.3);
    });
  }

  playWin() {
    const ctx = this._ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const fanfare = [523.25, 659.25, 783.99, 1046.5, 1318.51];
    fanfare.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = now + idx * 0.09;
      const dur = idx === fanfare.length - 1 ? 0.45 : 0.22;

      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.linearRampToValueAtTime(0.22, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.006, start + dur);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + dur + 0.02);
    });
  }
}

const soundEngine = new SoundEngine();

/* =========================================================
   4. DOM ELEMENT REFERENCES
========================================================= */
const dom = {
  menuScreen: document.getElementById('menu-screen'),
  gameScreen: document.getElementById('game-screen'),
  playerCountLabel: document.getElementById('player-count-label'),
  difficultyGroup: document.getElementById('difficulty-group'),
  onlineSetupGroup: document.getElementById('online-setup-group'),
  onlinePlayerName: document.getElementById('online-player-name'),
  wsServerUrl: document.getElementById('ws-server-url'),
  createRoomBtn: document.getElementById('create-room-btn'),
  joinRoomCode: document.getElementById('join-room-code'),
  joinRoomBtn: document.getElementById('join-room-btn'),
  onlineStatusMsg: document.getElementById('online-status-msg'),
  ruleStacking: document.getElementById('rule-stacking'),
  ruleDrawUntil: document.getElementById('rule-draw-until'),
  startGameBtn: document.getElementById('start-game-btn'),
  menuRulesBtn: document.getElementById('menu-rules-btn'),
  statGames: document.getElementById('stat-games'),
  statWins: document.getElementById('stat-wins'),
  statScore: document.getElementById('stat-score'),
  resetStatsBtn: document.getElementById('reset-stats-btn'),

  hudModeBadge: document.getElementById('hud-mode-badge'),
  hudRulesBadge: document.getElementById('hud-rules-badge'),
  activeColorPill: document.getElementById('active-color-pill'),
  activeColorLabel: document.getElementById('active-color-label'),
  turnTimerPill: document.getElementById('turn-timer-pill'),
  turnTimerValue: document.getElementById('turn-timer-value'),
  soundToggleBtn: document.getElementById('sound-toggle-btn'),
  tableRulesBtn: document.getElementById('table-rules-btn'),
  exitGameBtn: document.getElementById('exit-game-btn'),

  seatTop: document.getElementById('seat-top'),
  seatLeft: document.getElementById('seat-left'),
  seatRight: document.getElementById('seat-right'),
  directionRing: document.getElementById('direction-ring'),
  drawPileBtn: document.getElementById('draw-pile-btn'),
  deckCountBadge: document.getElementById('deck-count-badge'),
  discardPile: document.getElementById('discard-pile'),
  tableStatusBanner: document.getElementById('table-status-banner'),
  drawnCardPrompt: document.getElementById('drawn-card-prompt'),
  drawnCardPreview: document.getElementById('drawn-card-preview'),
  playDrawnBtn: document.getElementById('play-drawn-btn'),
  keepPassBtn: document.getElementById('keep-pass-btn'),

  activeHumanMeta: document.getElementById('active-human-meta'),
  humanAvatar: document.getElementById('human-avatar'),
  humanName: document.getElementById('human-name'),
  humanCardCount: document.getElementById('human-card-count'),
  humanUnoBadge: document.getElementById('human-uno-badge'),
  catchHumanBtn: document.getElementById('catch-human-btn'),
  humanToast: document.getElementById('human-toast'),
  playerHand: document.getElementById('player-hand'),
  unoShoutBtn: document.getElementById('uno-shout-btn'),

  colorPickerModal: document.getElementById('color-picker-modal'),
  passDeviceOverlay: document.getElementById('pass-device-overlay'),
  passTargetName: document.getElementById('pass-target-name'),
  revealHandBtn: document.getElementById('reveal-hand-btn'),
  roundOverModal: document.getElementById('round-over-modal'),
  roundWinnerTitle: document.getElementById('round-winner-title'),
  roundPointsEarned: document.getElementById('round-points-earned'),
  roundScoreTbody: document.getElementById('round-score-tbody'),
  nextRoundBtn: document.getElementById('next-round-btn'),
  overMenuBtn: document.getElementById('over-menu-btn'),
  roundWaitingMsg: document.getElementById('round-waiting-msg'),
  rulesModal: document.getElementById('rules-modal'),
  closeRulesBtn: document.getElementById('close-rules-btn'),
  onlineLobbyModal: document.getElementById('online-lobby-modal'),
  lobbyRoomCode: document.getElementById('lobby-room-code'),
  copyRoomCodeBtn: document.getElementById('copy-room-code-btn'),
  lobbyRulesSummary: document.getElementById('lobby-rules-summary'),
  lobbyPlayersList: document.getElementById('lobby-players-list'),
  lobbyWaitingMsg: document.getElementById('lobby-waiting-msg'),
  lobbyStartBtn: document.getElementById('lobby-start-btn'),
  lobbyLeaveBtn: document.getElementById('lobby-leave-btn')
};

/* =========================================================
   5. DECK BUILDER, SHUFFLER & VALIDATION RULES
========================================================= */
function buildDeck() {
  const deck = [];
  let uid = 1;

  for (const color of COLORS) {
    deck.push({ id: `c-${uid++}`, color, value: '0', rotation: 0 });
    for (let num = 1; num <= 9; num++) {
      deck.push({ id: `c-${uid++}`, color, value: String(num), rotation: 0 });
      deck.push({ id: `c-${uid++}`, color, value: String(num), rotation: 0 });
    }
    for (const action of ['skip', 'reverse', 'draw2']) {
      deck.push({ id: `c-${uid++}`, color, value: action, rotation: 0 });
      deck.push({ id: `c-${uid++}`, color, value: action, rotation: 0 });
    }
  }

  for (let i = 0; i < 4; i++) {
    deck.push({ id: `c-${uid++}`, color: 'wild', value: 'wild', rotation: 0 });
    deck.push({ id: `c-${uid++}`, color: 'wild', value: 'wild4', rotation: 0 });
  }

  return shuffleDeck(deck);
}

function shuffleDeck(cards) {
  const arr = cards.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function randomDiscardRotation() {
  return Math.floor(Math.random() * 25) - 12; // -12deg to +12deg
}

function drawSingleCardFromDeck() {
  if (gameState.deck.length === 0) {
    if (gameState.discardPile.length <= 1) {
      return null;
    }
    const topCard = gameState.discardPile.pop();
    const recycled = gameState.discardPile.splice(0, gameState.discardPile.length);
    recycled.forEach((c) => {
      c.rotation = 0;
    });
    gameState.discardPile = [topCard];
    gameState.deck = shuffleDeck(recycled);
    setStatusBanner('Reshuffled discard pile into draw deck.');
  }
  return gameState.deck.pop() || null;
}

function dealCardsToPlayer(player, count) {
  const drawn = [];
  for (let i = 0; i < count; i++) {
    const card = drawSingleCardFromDeck();
    if (!card) break;
    player.hand.push(card);
    drawn.push(card);
  }
  if (player.hand.length !== 1) {
    player.saidUno = false;
  }
  return drawn;
}

/**
 * Exact validation rule from PRD
 */
function isValidMove(card, topCard, activeColor, pendingDrawCount) {
  if (!card || !topCard) return false;
  if (pendingDrawCount > 0) {
    if (topCard.value === 'draw2') return card.value === 'draw2';
    if (topCard.value === 'wild4') return card.value === 'wild4';
    return false;
  }
  if (card.color === 'wild') return true;
  if (card.color === activeColor) return true;
  if (card.value === topCard.value) return true;
  return false;
}

function getCardPoints(card) {
  if (card.value === 'wild' || card.value === 'wild4') return 50;
  if (card.value === 'skip' || card.value === 'reverse' || card.value === 'draw2') return 20;
  return parseInt(card.value, 10) || 0;
}

/* =========================================================
   6. TIMER & LIFECYCLE CLEANUP (ZERO LEAKS)
========================================================= */
function clearTurnTimer() {
  if (gameState.timerInterval !== null) {
    clearInterval(gameState.timerInterval);
    gameState.timerInterval = null;
  }
}

function scheduleSafeTimeout(fn, delay) {
  const id = setTimeout(() => {
    runtime.aiTimeouts.delete(id);
    fn();
  }, delay);
  runtime.aiTimeouts.add(id);
  return id;
}

function clearAllAsyncWork() {
  clearTurnTimer();
  runtime.aiTimeouts.forEach((id) => clearTimeout(id));
  runtime.aiTimeouts.clear();

  if (runtime.unoCatchTimeout) {
    clearTimeout(runtime.unoCatchTimeout);
    runtime.unoCatchTimeout = null;
  }
  if (runtime.unoGraceTimeout) {
    clearTimeout(runtime.unoGraceTimeout);
    runtime.unoGraceTimeout = null;
  }
  runtime.unoGracePlayerId = null;

  runtime.toastTimeouts.forEach((id) => clearTimeout(id));
  runtime.toastTimeouts.clear();
  runtime.seatToasts.clear();
  runtime.drawnPrompt = null;
  runtime.pendingWild = null;
}

function startTurnTimer() {
  clearTurnTimer();
  gameState.turnTimer = 20;
  renderTopHud();

  const currentPlayer = gameState.players[gameState.currentTurnIndex];
  if (!currentPlayer || currentPlayer.isBot || gameState.status !== 'playing') {
    return;
  }

  gameState.timerInterval = setInterval(() => {
    if (gameState.status !== 'playing') {
      clearTurnTimer();
      return;
    }
    gameState.turnTimer -= 1;
    renderTopHud();

    if (gameState.turnTimer <= 0) {
      clearTurnTimer();
      handleTurnTimeout();
    }
  }, 1000);
}

function handleTurnTimeout() {
  if (gameState.status !== 'playing') return;
  const player = gameState.players[gameState.currentTurnIndex];
  if (!player || player.isBot) return;

  if (runtime.drawnPrompt) {
    keepAndPassDrawnCard();
    return;
  }

  if (gameState.pendingDrawCount > 0) {
    absorbPendingDraw(gameState.currentTurnIndex);
    return;
  }

  const drawn = dealCardsToPlayer(player, 1);
  soundEngine.playCardSlide();
  showSeatToast(player.id, 'TIME OUT +1');
  setStatusBanner(`${player.name} ran out of time and drew 1 card.`);
  if (drawn.length > 0 && player.hand.length !== 1) {
    player.saidUno = false;
  }
  advanceTurn(1);
}

/* =========================================================
   7. MATCH & ROUND INITIALIZATION
========================================================= */
function createPlayers(preserveScores = false) {
  const prevScores = preserveScores
    ? gameState.players.map((p) => p.score)
    : [];

  const players = [];
  for (let i = 0; i < gameState.playerCount; i++) {
    const score = prevScores[i] || 0;
    if (gameState.mode === 'ai') {
      if (i === 0) {
        players.push({
          id: 0,
          name: 'You',
          avatar: '😎',
          isBot: false,
          hand: [],
          saidUno: false,
          score
        });
      } else {
        const bot = BOT_PROFILES[(i - 1) % BOT_PROFILES.length];
        players.push({
          id: i,
          name: bot.name,
          avatar: bot.avatar,
          isBot: true,
          hand: [],
          saidUno: false,
          score
        });
      }
    } else {
      players.push({
        id: i,
        name: `Player ${i + 1}`,
        avatar: HUMAN_AVATARS[i % HUMAN_AVATARS.length],
        isBot: false,
        hand: [],
        saidUno: false,
        score
      });
    }
  }
  return players;
}

function startNewMatch(preserveScores = false) {
  clearAllAsyncWork();
  runtime.lastPlayedColorByPlayer = {};

  gameState.players = createPlayers(preserveScores);
  gameState.deck = buildDeck();
  gameState.discardPile = [];
  gameState.direction = 1;
  gameState.pendingDrawCount = 0;
  gameState.currentTurnIndex = 0;
  gameState.turnTimer = 20;
  gameState.status = 'playing';

  // Deal 7 cards each
  for (let round = 0; round < 7; round++) {
    for (const player of gameState.players) {
      dealCardsToPlayer(player, 1);
    }
  }

  // Flip initial discard card; reshuffle if wild4
  let firstCard = gameState.deck.pop();
  while (firstCard && firstCard.value === 'wild4') {
    gameState.deck.unshift(firstCard);
    gameState.deck = shuffleDeck(gameState.deck);
    firstCard = gameState.deck.pop();
  }
  firstCard.rotation = randomDiscardRotation();
  gameState.discardPile.push(firstCard);
  gameState.activeColor = firstCard.color === 'wild' ? 'red' : firstCard.color;

  dom.menuScreen.hidden = true;
  dom.menuScreen.classList.remove('active');
  dom.gameScreen.hidden = false;
  dom.gameScreen.classList.add('active');
  dom.roundOverModal.hidden = true;
  dom.colorPickerModal.hidden = true;
  dom.passDeviceOverlay.hidden = true;

  applyInitialDiscardEffect(firstCard);
}

function applyInitialDiscardEffect(firstCard) {
  const p0 = gameState.players[0];

  if (firstCard.value === 'wild') {
    setStatusBanner(`${p0.name} chooses the starting color!`);
    if (gameState.mode === 'pass_and_play') {
      runtime.pendingWild = { type: 'initial', card: firstCard, playerIndex: 0 };
      gameState.currentTurnIndex = 0;
      showPassDeviceOverlay();
      return;
    }
    gameState.currentTurnIndex = 0;
    gameState.status = 'awaiting_color';
    runtime.pendingWild = { type: 'initial', card: firstCard, playerIndex: 0 };
    renderAll();
    dom.colorPickerModal.hidden = false;
    return;
  }

  if (firstCard.value === 'skip') {
    showSeatToast(p0.id, 'SKIPPED!');
    setStatusBanner(`Starting card Skip! ${p0.name} is skipped.`);
    gameState.currentTurnIndex = getNextIndex(0, 1);
  } else if (firstCard.value === 'reverse') {
    gameState.direction *= -1;
    showSeatToast(p0.id, 'REVERSED!');
    setStatusBanner('Starting card Reverse! Play goes counter-clockwise.');
    gameState.currentTurnIndex = getNextIndex(0, 1);
  } else if (firstCard.value === 'draw2') {
    dealCardsToPlayer(p0, 2);
    soundEngine.playPenalty();
    showSeatToast(p0.id, '+2!');
    setStatusBanner(`Starting card +2! ${p0.name} draws 2 and loses turn.`);
    gameState.currentTurnIndex = getNextIndex(0, 1);
  } else {
    setStatusBanner(`${p0.name}'s turn!`);
    gameState.currentTurnIndex = 0;
  }

  beginTurnForCurrentPlayer();
}

/* =========================================================
   8. TURN FLOW & CARD EXECUTION
========================================================= */
function getNextIndex(fromIndex, steps = 1) {
  const n = gameState.players.length;
  return (((fromIndex + steps * gameState.direction) % n) + n) % n;
}

function setStatusBanner(message, isPenalty = false) {
  runtime.statusMessage = message;
  runtime.statusIsPenalty = isPenalty;
}

function showSeatToast(playerId, text) {
  if (runtime.toastTimeouts.has(playerId)) {
    clearTimeout(runtime.toastTimeouts.get(playerId));
  }
  runtime.seatToasts.set(playerId, text);
  const tid = setTimeout(() => {
    runtime.seatToasts.delete(playerId);
    runtime.toastTimeouts.delete(playerId);
    if (gameState.status !== 'menu') {
      renderSeatsAndHand();
    }
  }, 1600);
  runtime.toastTimeouts.set(playerId, tid);
}

function beginTurnForCurrentPlayer() {
  if (gameState.status === 'round_over' || gameState.status === 'menu') return;

  runtime.drawnPrompt = null;
  const player = gameState.players[gameState.currentTurnIndex];

  if (gameState.pendingDrawCount > 0) {
    setStatusBanner(
      `${player.name} faces +${gameState.pendingDrawCount}! Stack or Draw.`,
      true
    );
  } else {
    setStatusBanner(`${player.name}'s turn`);
  }

  if (gameState.mode === 'pass_and_play') {
    showPassDeviceOverlay();
    return;
  }

  gameState.status = 'playing';
  renderAll();

  if (player.isBot) {
    clearTurnTimer();
    const delay = 900 + Math.floor(Math.random() * 501); // 900ms - 1400ms
    scheduleSafeTimeout(() => executeBotTurn(player), delay);
  } else {
    startTurnTimer();
  }
}

function showPassDeviceOverlay() {
  clearTurnTimer();
  gameState.status = 'pass_device';
  const player = gameState.players[gameState.currentTurnIndex];
  dom.passTargetName.textContent = player.name;
  renderAll();
  dom.passDeviceOverlay.hidden = false;
}

function revealPassDeviceHand() {
  dom.passDeviceOverlay.hidden = true;
  if (runtime.pendingWild && runtime.pendingWild.type === 'initial') {
    gameState.status = 'awaiting_color';
    renderAll();
    dom.colorPickerModal.hidden = false;
    return;
  }
  gameState.status = 'playing';
  renderAll();
  startTurnTimer();
}

function advanceTurn(steps = 1) {
  if (gameState.status === 'round_over' || gameState.status === 'menu') return;
  gameState.currentTurnIndex = getNextIndex(gameState.currentTurnIndex, steps);
  beginTurnForCurrentPlayer();
}

function playCardFromHand(playerIndex, cardId) {
  if (gameState.status !== 'playing') return;
  if (playerIndex !== gameState.currentTurnIndex) return;

  if (gameState.mode === 'online') {
    if (playerIndex !== runtime.online.myPlayerIndex) return;
    sendOnlineMessage({ type: 'play_card', cardId });
    return;
  }

  const player = gameState.players[playerIndex];
  const cardIdx = player.hand.findIndex((c) => c.id === cardId);
  if (cardIdx === -1) return;

  const card = player.hand[cardIdx];
  const topCard = gameState.discardPile[gameState.discardPile.length - 1];

  if (!isValidMove(card, topCard, gameState.activeColor, gameState.pendingDrawCount)) {
    if (!player.isBot) {
      soundEngine.playInvalid();
      setStatusBanner('Card does not match active color, value, or stack!', true);
      renderTopHud();
      renderCenterArena();
    }
    return;
  }

  clearTurnTimer();
  runtime.drawnPrompt = null;

  // Remove card from hand & push onto discard pile
  player.hand.splice(cardIdx, 1);
  card.rotation = randomDiscardRotation();
  gameState.discardPile.push(card);
  soundEngine.playCardSlide();

  if (card.color !== 'wild') {
    gameState.activeColor = card.color;
    runtime.lastPlayedColorByPlayer[player.id] = card.color;
  }

  // Reset UNO status if hand count != 1
  if (player.hand.length !== 1) {
    player.saidUno = false;
  }

  // Check immediate win before applying card actions
  if (player.hand.length === 0) {
    endRound(player);
    return;
  }

  // Handle UNO state when player drops to 1 card (defer for human wild until color picked)
  const isHumanWild = !player.isBot && (card.value === 'wild' || card.value === 'wild4');
  if (player.hand.length === 1 && !isHumanWild) {
    handleDroppedToOneCard(player);
  }

  resolvePlayedCardEffect(player, playerIndex, card);
}

function resolvePlayedCardEffect(player, playerIndex, card) {
  if (card.value === 'skip') {
    const skipped = gameState.players[getNextIndex(playerIndex, 1)];
    showSeatToast(skipped.id, 'SKIPPED!');
    setStatusBanner(`${player.name} skipped ${skipped.name}!`);
    advanceTurn(2);
    return;
  }

  if (card.value === 'reverse') {
    gameState.direction *= -1;
    if (gameState.playerCount === 2) {
      const other = gameState.players[getNextIndex(playerIndex, 1)];
      showSeatToast(other.id, 'SKIPPED!');
      setStatusBanner(`${player.name} reversed — plays again!`);
      advanceTurn(2);
    } else {
      showSeatToast(player.id, 'REVERSED!');
      setStatusBanner(`${player.name} reversed play direction!`);
      advanceTurn(1);
    }
    return;
  }

  if (card.value === 'draw2') {
    applyDrawPenaltyEffect(player, playerIndex, 'draw2', 2);
    return;
  }

  if (card.value === 'wild' || card.value === 'wild4') {
    if (!player.isBot) {
      gameState.status = 'awaiting_color';
      runtime.pendingWild = { type: 'play', card, playerIndex };
      renderAll();
      dom.colorPickerModal.hidden = false;
      return;
    }

    const chosenColor = chooseBotWildColor(player, playerIndex);
    gameState.activeColor = chosenColor;
    showSeatToast(player.id, chosenColor.toUpperCase());

    if (card.value === 'wild4') {
      applyDrawPenaltyEffect(player, playerIndex, 'wild4', 4);
    } else {
      setStatusBanner(`${player.name} changed color to ${chosenColor.toUpperCase()}.`);
      advanceTurn(1);
    }
    return;
  }

  // Standard number card
  advanceTurn(1);
}

function applyDrawPenaltyEffect(sourcePlayer, sourceIndex, cardValue, amount) {
  const newPenalty = gameState.pendingDrawCount + amount;
  const nextIdx = getNextIndex(sourceIndex, 1);
  const nextPlayer = gameState.players[nextIdx];

  const canStack =
    gameState.houseRules.stacking &&
    nextPlayer.hand.some((c) => c.value === cardValue);

  if (canStack) {
    gameState.pendingDrawCount = newPenalty;
    showSeatToast(sourcePlayer.id, `+${amount} STACK!`);
    setStatusBanner(
      `${sourcePlayer.name} stacked! ${nextPlayer.name} must stack or draw +${newPenalty}.`,
      true
    );
    advanceTurn(1);
    return;
  }

  // Next player cannot stack (or stacking disabled): absorb penalty and lose turn
  dealCardsToPlayer(nextPlayer, newPenalty);
  gameState.pendingDrawCount = 0;
  soundEngine.playPenalty();
  showSeatToast(nextPlayer.id, `+${newPenalty}!`);
  setStatusBanner(
    `${nextPlayer.name} drew +${newPenalty} cards and lost their turn!`,
    true
  );
  advanceTurn(2);
}

function handleHumanColorSelection(color) {
  if (!COLORS.includes(color)) return;
  if (gameState.mode === 'online') {
    if (gameState.status !== 'awaiting_color') return;
    dom.colorPickerModal.hidden = true;
    sendOnlineMessage({ type: 'pick_color', color });
    return;
  }
  if (gameState.status !== 'awaiting_color' || !runtime.pendingWild) return;

  dom.colorPickerModal.hidden = true;
  gameState.activeColor = color;
  soundEngine.playCardSlide();

  const { type, card, playerIndex } = runtime.pendingWild;
  runtime.pendingWild = null;
  const player = gameState.players[playerIndex];

  if (type === 'initial') {
    gameState.status = 'playing';
    setStatusBanner(`${player.name} chose ${color.toUpperCase()}. Your turn!`);
    renderAll();
    startTurnTimer();
    return;
  }

  gameState.status = 'playing';
  showSeatToast(player.id, color.toUpperCase());

  if (player.hand.length === 1) {
    handleDroppedToOneCard(player);
  }

  if (card.value === 'wild4') {
    applyDrawPenaltyEffect(player, playerIndex, 'wild4', 4);
  } else {
    setStatusBanner(`${player.name} set color to ${color.toUpperCase()}.`);
    advanceTurn(1);
  }
}

/* =========================================================
   9. DRAW PILE ACTIONS (HUMAN & BOT)
========================================================= */
function absorbPendingDraw(playerIndex) {
  const player = gameState.players[playerIndex];
  const penalty = gameState.pendingDrawCount;
  dealCardsToPlayer(player, penalty);
  gameState.pendingDrawCount = 0;
  soundEngine.playPenalty();
  showSeatToast(player.id, `+${penalty}!`);
  setStatusBanner(`${player.name} absorbed +${penalty} penalty cards.`, true);
  advanceTurn(1);
}

function handleHumanDrawClick() {
  if (gameState.status !== 'playing') return;
  if (runtime.drawnPrompt) return;

  if (gameState.mode === 'online') {
    if (gameState.currentTurnIndex !== runtime.online.myPlayerIndex) return;
    sendOnlineMessage({ type: 'draw_card' });
    return;
  }

  const player = gameState.players[gameState.currentTurnIndex];
  if (!player || player.isBot) return;

  clearTurnTimer();

  if (gameState.pendingDrawCount > 0) {
    absorbPendingDraw(gameState.currentTurnIndex);
    return;
  }

  const topCard = gameState.discardPile[gameState.discardPile.length - 1];

  if (gameState.houseRules.drawUntilPlayable) {
    let drawnCount = 0;
    let playableCard = null;

    while (drawnCount < 108) {
      const card = drawSingleCardFromDeck();
      if (!card) break;
      player.hand.push(card);
      drawnCount += 1;
      if (isValidMove(card, topCard, gameState.activeColor, 0)) {
        playableCard = card;
        break;
      }
    }

    if (player.hand.length !== 1) {
      player.saidUno = false;
    }

    if (drawnCount === 0) {
      soundEngine.playInvalid();
      setStatusBanner('No cards left in deck — turn passed.');
      advanceTurn(1);
      return;
    }

    soundEngine.playCardSlide();
    if (playableCard) {
      showSeatToast(player.id, `DREW ${drawnCount}`);
      runtime.drawnPrompt = { playerIndex: gameState.currentTurnIndex, card: playableCard };
      setStatusBanner(`Drew ${drawnCount} card${drawnCount > 1 ? 's' : ''} — playable card found!`);
      renderAll();
      startTurnTimer();
    } else {
      showSeatToast(player.id, `DREW ${drawnCount}`);
      setStatusBanner('Deck exhausted with no playable card — passing turn.');
      advanceTurn(1);
    }
    return;
  }

  // Standard Draw 1 & offer play/pass if playable
  const card = drawSingleCardFromDeck();
  if (!card) {
    soundEngine.playInvalid();
    setStatusBanner('No cards left to draw — turn passed.');
    advanceTurn(1);
    return;
  }

  player.hand.push(card);
  if (player.hand.length !== 1) {
    player.saidUno = false;
  }
  soundEngine.playCardSlide();

  if (isValidMove(card, topCard, gameState.activeColor, 0)) {
    runtime.drawnPrompt = { playerIndex: gameState.currentTurnIndex, card };
    setStatusBanner('You drew a playable card!');
    renderAll();
    startTurnTimer();
  } else {
    showSeatToast(player.id, 'PASS');
    setStatusBanner(`${player.name} drew 1 card and passed.`);
    advanceTurn(1);
  }
}

function playDrawnPromptCard() {
  if (!runtime.drawnPrompt || gameState.status !== 'playing') return;
  if (gameState.mode === 'online') {
    runtime.drawnPrompt = null;
    sendOnlineMessage({ type: 'play_drawn_card' });
    return;
  }
  const { playerIndex, card } = runtime.drawnPrompt;
  runtime.drawnPrompt = null;
  playCardFromHand(playerIndex, card.id);
}

function keepAndPassDrawnCard() {
  if (!runtime.drawnPrompt || gameState.status !== 'playing') return;
  if (gameState.mode === 'online') {
    runtime.drawnPrompt = null;
    sendOnlineMessage({ type: 'keep_drawn_card' });
    return;
  }
  const { playerIndex } = runtime.drawnPrompt;
  const player = gameState.players[playerIndex];
  runtime.drawnPrompt = null;
  clearTurnTimer();
  showSeatToast(player.id, 'KEPT');
  setStatusBanner(`${player.name} kept the drawn card and passed.`);
  advanceTurn(1);
}

/* =========================================================
   10. UNO CALL & CATCH PENALTY SYSTEM
========================================================= */
function handleDroppedToOneCard(player) {
  if (player.isBot) {
    let remembers = true;
    if (gameState.difficulty === 'easy') remembers = Math.random() >= 0.5;
    else if (gameState.difficulty === 'medium') remembers = Math.random() >= 0.2;
    else remembers = true; // Hard never forgets

    if (remembers) {
      player.saidUno = true;
      soundEngine.playUnoShout();
      showSeatToast(player.id, 'UNO!');
    } else {
      player.saidUno = false;
    }
    return;
  }

  // Human dropped to 1 card: if not armed preemptively, open 3-second grace window
  if (player.saidUno) {
    soundEngine.playUnoShout();
    showSeatToast(player.id, 'UNO!');
    return;
  }

  runtime.unoGracePlayerId = player.id;
  if (runtime.unoGraceTimeout) clearTimeout(runtime.unoGraceTimeout);
  runtime.unoGraceTimeout = setTimeout(() => {
    runtime.unoGracePlayerId = null;
    runtime.unoGraceTimeout = null;
    if (gameState.status !== 'menu' && gameState.status !== 'round_over') {
      renderAll();
    }
  }, 3000);

  // Hard bots automatically catch human players after 2.5 seconds
  if (gameState.mode === 'ai' && gameState.difficulty === 'hard') {
    if (runtime.unoCatchTimeout) clearTimeout(runtime.unoCatchTimeout);
    runtime.unoCatchTimeout = setTimeout(() => {
      runtime.unoCatchTimeout = null;
      if (
        gameState.status !== 'menu' &&
        gameState.status !== 'round_over' &&
        player.hand.length === 1 &&
        !player.saidUno
      ) {
        catchPlayerWithoutUno(player.id, 'Hard AI caught you!');
      }
    }, 2500);
  }
}

function handleUnoShoutClick() {
  if (gameState.status !== 'playing') return;
  if (gameState.mode === 'online') {
    sendOnlineMessage({ type: 'call_uno' });
    return;
  }
  const viewerIdx = getViewerPlayerIndex();
  const player = gameState.players[viewerIdx];
  if (!player || player.isBot) return;

  const canArmAtTwo =
    viewerIdx === gameState.currentTurnIndex && player.hand.length === 2;
  const canCallAtOne = player.hand.length === 1 && !player.saidUno;

  if (!canArmAtTwo && !canCallAtOne) return;

  player.saidUno = true;
  if (runtime.unoGracePlayerId === player.id) {
    runtime.unoGracePlayerId = null;
  }
  if (runtime.unoGraceTimeout) {
    clearTimeout(runtime.unoGraceTimeout);
    runtime.unoGraceTimeout = null;
  }
  if (runtime.unoCatchTimeout) {
    clearTimeout(runtime.unoCatchTimeout);
    runtime.unoCatchTimeout = null;
  }

  soundEngine.playUnoShout();
  showSeatToast(player.id, 'UNO!');
  setStatusBanner(`${player.name} shouted UNO!`);
  renderAll();
}

function catchPlayerWithoutUno(targetPlayerId, customMsg) {
  if (gameState.status === 'round_over' || gameState.status === 'menu') return;
  if (gameState.mode === 'online') {
    sendOnlineMessage({ type: 'catch_uno', targetPlayerId });
    return;
  }
  const target = gameState.players.find((p) => p.id === targetPlayerId);
  if (!target || target.hand.length !== 1 || target.saidUno) return;

  dealCardsToPlayer(target, 2);
  target.saidUno = false;
  if (runtime.unoGracePlayerId === target.id) {
    runtime.unoGracePlayerId = null;
  }
  soundEngine.playPenalty();
  showSeatToast(target.id, 'CAUGHT! +2');
  setStatusBanner(
    customMsg || `${target.name} forgot to shout UNO! +2 penalty cards.`,
    true
  );
  renderAll();
}

/* =========================================================
   11. AI BOT DECISION ENGINE
========================================================= */
function executeBotTurn(bot) {
  if (gameState.status !== 'playing') return;
  const current = gameState.players[gameState.currentTurnIndex];
  if (!current || current.id !== bot.id) return;

  const topCard = gameState.discardPile[gameState.discardPile.length - 1];
  const validMoves = bot.hand.filter((card) =>
    isValidMove(card, topCard, gameState.activeColor, gameState.pendingDrawCount)
  );

  // Must absorb stacked penalty if no stackable card
  if (gameState.pendingDrawCount > 0 && validMoves.length === 0) {
    absorbPendingDraw(gameState.currentTurnIndex);
    return;
  }

  // No valid move in standard turn -> draw card(s)
  if (validMoves.length === 0) {
    if (gameState.houseRules.drawUntilPlayable) {
      let drawn = 0;
      let playable = null;
      while (drawn < 108) {
        const card = drawSingleCardFromDeck();
        if (!card) break;
        bot.hand.push(card);
        drawn += 1;
        if (isValidMove(card, topCard, gameState.activeColor, 0)) {
          playable = card;
          break;
        }
      }
      if (bot.hand.length !== 1) bot.saidUno = false;
      if (playable) {
        soundEngine.playCardSlide();
        showSeatToast(bot.id, `DREW ${drawn}`);
        renderAll();
        scheduleSafeTimeout(() => {
          if (gameState.status === 'playing') {
            playCardFromHand(gameState.currentTurnIndex, playable.id);
          }
        }, 550);
        return;
      }
      setStatusBanner(`${bot.name} drew ${drawn} and passed.`);
      advanceTurn(1);
      return;
    }

    const drawnCard = drawSingleCardFromDeck();
    if (!drawnCard) {
      setStatusBanner(`${bot.name} passed (deck empty).`);
      advanceTurn(1);
      return;
    }
    bot.hand.push(drawnCard);
    if (bot.hand.length !== 1) bot.saidUno = false;
    soundEngine.playCardSlide();

    if (isValidMove(drawnCard, topCard, gameState.activeColor, 0)) {
      renderAll();
      scheduleSafeTimeout(() => {
        if (gameState.status === 'playing') {
          playCardFromHand(gameState.currentTurnIndex, drawnCard.id);
        }
      }, 550);
    } else {
      showSeatToast(bot.id, 'DREW 1');
      setStatusBanner(`${bot.name} drew 1 card and passed.`);
      advanceTurn(1);
    }
    return;
  }

  const chosenCard = chooseBotCard(bot, gameState.currentTurnIndex, validMoves);
  playCardFromHand(gameState.currentTurnIndex, chosenCard.id);
}

function chooseBotCard(bot, botIndex, validMoves) {
  if (gameState.difficulty === 'easy') {
    return validMoves[Math.floor(Math.random() * validMoves.length)];
  }

  const standardMoves = validMoves.filter((c) => c.color !== 'wild');

  if (gameState.difficulty === 'medium') {
    if (standardMoves.length > 0) {
      // Prioritize matching color/number cards first, save wilds
      const sorted = standardMoves.slice().sort((a, b) => getCardPoints(b) - getCardPoints(a));
      return sorted[0];
    }
    const wildOnly = validMoves.find((c) => c.value === 'wild');
    return wildOnly || validMoves[0];
  }

  // HARD AI
  const nextIdx = getNextIndex(botIndex, 1);
  const nextPlayer = gameState.players[nextIdx];

  if (nextPlayer && nextPlayer.hand.length <= 2) {
    const attackOrder = ['wild4', 'draw2', 'skip', 'reverse'];
    for (const val of attackOrder) {
      const blocker = validMoves.find((c) => c.value === val);
      if (blocker) return blocker;
    }
  }

  if (standardMoves.length > 0) {
    // Prefer color-matched or high-point standard cards first
    const colorCount = countColorsInHand(bot.hand);
    const sorted = standardMoves.slice().sort((a, b) => {
      const scoreA = getCardPoints(a) + (colorCount[a.color] || 0) * 2;
      const scoreB = getCardPoints(b) + (colorCount[b.color] || 0) * 2;
      return scoreB - scoreA;
    });
    return sorted[0];
  }

  const wildOnly = validMoves.find((c) => c.value === 'wild');
  return wildOnly || validMoves[0];
}

function countColorsInHand(hand) {
  const counts = { red: 0, yellow: 0, green: 0, blue: 0 };
  for (const card of hand) {
    if (card.color !== 'wild') {
      counts[card.color] += 1;
    }
  }
  return counts;
}

function chooseBotWildColor(bot, botIndex) {
  if (gameState.difficulty === 'easy') {
    return COLORS[Math.floor(Math.random() * COLORS.length)];
  }

  const counts = countColorsInHand(bot.hand);

  if (gameState.difficulty === 'medium') {
    return COLORS.slice().sort((a, b) => counts[b] - counts[a])[0];
  }

  // Hard AI: highest-count color while avoiding the color opponent previously played
  const nextIdx = getNextIndex(botIndex, 1);
  const prevIdx = getNextIndex(botIndex, -1);
  const nextOpponent = gameState.players[nextIdx];
  const prevOpponent = gameState.players[prevIdx];
  const avoidColor =
    (nextOpponent && runtime.lastPlayedColorByPlayer[nextOpponent.id]) ||
    (prevOpponent && runtime.lastPlayedColorByPlayer[prevOpponent.id]) ||
    null;

  const candidates = COLORS.filter((c) => c !== avoidColor);
  const preferredPool = candidates.length > 0 ? candidates : COLORS;
  return preferredPool.slice().sort((a, b) => counts[b] - counts[a])[0];
}

/* =========================================================
   12. ROUND END & SCORING
========================================================= */
function endRound(winner) {
  clearAllAsyncWork();
  gameState.status = 'round_over';
  dom.colorPickerModal.hidden = true;
  dom.passDeviceOverlay.hidden = true;
  dom.drawnCardPrompt.hidden = true;

  let pointsEarned = 0;
  const rows = gameState.players.map((p) => {
    const handPts = p.hand.reduce((sum, c) => sum + getCardPoints(c), 0);
    if (p.id !== winner.id) {
      pointsEarned += handPts;
    }
    return { player: p, handPts };
  });

  winner.score += pointsEarned;

  // Persist stats for human / local games
  runtime.stats.gamesPlayed += 1;
  if (gameState.mode === 'ai') {
    if (winner.id === 0) {
      runtime.stats.wins += 1;
      runtime.stats.totalScore += pointsEarned;
    }
  } else {
    runtime.stats.wins += 1;
    runtime.stats.totalScore += pointsEarned;
  }
  saveStats();
  renderMenuStats();

  soundEngine.playWin();
  renderAll();

  dom.roundWinnerTitle.textContent = `${winner.name} Wins the Round!`;
  dom.roundPointsEarned.textContent = `+${pointsEarned} points earned`;
  dom.roundScoreTbody.innerHTML = rows
    .map(({ player, handPts }) => {
      const isWinner = player.id === winner.id;
      return `
        <tr class="${isWinner ? 'winner-row' : ''}">
          <td>${player.avatar} ${escapeHtml(player.name)}</td>
          <td>${player.hand.length}</td>
          <td>${isWinner ? `+${pointsEarned}` : handPts}</td>
          <td>${player.score}</td>
        </tr>
      `;
    })
    .join('');

  dom.roundWaitingMsg.hidden = true;
  dom.nextRoundBtn.hidden = false;
  dom.roundOverModal.hidden = false;
}

function closeOnlineSocket() {
  if (runtime.online.ws) {
    try {
      runtime.online.ws.onclose = null;
      runtime.online.ws.onerror = null;
      runtime.online.ws.onmessage = null;
      runtime.online.ws.close();
    } catch (_) {
      // Ignore socket close error
    }
    runtime.online.ws = null;
  }
  runtime.online.roomCode = null;
  runtime.online.hostId = null;
  runtime.online.myPlayerId = null;
  runtime.online.myPlayerIndex = 0;
  runtime.online.lastSummaryStamp = null;
}

function exitToMenu() {
  if (gameState.mode === 'online' && runtime.online.ws) {
    sendOnlineMessage({ type: 'leave_room' });
    closeOnlineSocket();
  }
  clearAllAsyncWork();
  gameState.status = 'menu';
  dom.colorPickerModal.hidden = true;
  dom.passDeviceOverlay.hidden = true;
  dom.roundOverModal.hidden = true;
  dom.onlineLobbyModal.hidden = true;
  dom.rulesModal.hidden = true;
  dom.gameScreen.hidden = true;
  dom.gameScreen.classList.remove('active');
  dom.menuScreen.hidden = false;
  dom.menuScreen.classList.add('active');
  renderMenuStats();
}

/* =========================================================
   13. DOM RENDERER
========================================================= */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getCardSymbolSvg(value) {
  if (value === 'skip') {
    return `<svg class="card-symbol-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5"></circle>
      <line x1="6" y1="18" x2="18" y2="6"></line>
    </svg>`;
  }
  if (value === 'reverse') {
    return `<svg class="card-symbol-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="17 2 21 6 17 10"></polyline>
      <path d="M3 11V9a3 3 0 0 1 3-3h15"></path>
      <polyline points="7 22 3 18 7 14"></polyline>
      <path d="M21 13v2a3 3 0 0 1-3 3H3"></path>
    </svg>`;
  }
  return null;
}

function getCornerLabel(value) {
  switch (value) {
    case 'skip': return '⊘';
    case 'reverse': return '⇄';
    case 'draw2': return '+2';
    case 'wild': return 'W';
    case 'wild4': return '+4';
    default: return value;
  }
}

function createCardElement(card, { interactive = false, playable = false } = {}) {
  const el = document.createElement(interactive ? 'button' : 'div');
  if (interactive) {
    el.type = 'button';
    el.setAttribute('role', 'listitem');
    el.setAttribute('aria-label', `${card.color} ${card.value}`);
  }

  const colorClass = `card-${card.color}`;
  el.className = `card ${colorClass}`;
  if (interactive) {
    el.classList.add(playable ? 'playable' : 'unplayable');
  }

  const corner = getCornerLabel(card.value);
  const svg = getCardSymbolSvg(card.value);
  let centerContent = '';

  if (svg) {
    centerContent = svg;
  } else if (card.value === 'draw2') {
    centerContent = `<span class="card-center-text-sm">+2</span>`;
  } else if (card.value === 'wild4') {
    centerContent = `<span class="card-center-text-sm">+4</span>`;
  } else if (card.value === 'wild') {
    centerContent = `<span class="card-center-text-sm">WILD</span>`;
  } else {
    centerContent = escapeHtml(card.value);
  }

  el.innerHTML = `
    <span class="card-corner card-corner-tl">${escapeHtml(corner)}</span>
    <div class="card-oval">
      <div class="card-center">${centerContent}</div>
    </div>
    <span class="card-corner card-corner-br">${escapeHtml(corner)}</span>
  `;

  return el;
}

function getViewerPlayerIndex() {
  if (gameState.mode === 'pass_and_play') {
    return gameState.currentTurnIndex;
  }
  if (gameState.mode === 'online') {
    return runtime.online.myPlayerIndex;
  }
  return 0;
}

function renderMenuStats() {
  dom.statGames.textContent = runtime.stats.gamesPlayed;
  dom.statWins.textContent = runtime.stats.wins;
  dom.statScore.textContent = runtime.stats.totalScore;
}

function renderTopHud() {
  let modeText = 'Pass & Play';
  if (gameState.mode === 'ai') {
    modeText = `Vs AI (${capitalize(gameState.difficulty)})`;
  } else if (gameState.mode === 'online') {
    modeText = `Online (${runtime.online.roomCode || '---'})`;
  }
  dom.hudModeBadge.textContent = modeText;

  const rulesParts = [];
  rulesParts.push(gameState.houseRules.stacking ? 'Stack ON' : 'Stack OFF');
  if (gameState.houseRules.drawUntilPlayable) rulesParts.push('Draw-Until');
  dom.hudRulesBadge.textContent = rulesParts.join(' • ');

  const color = gameState.activeColor || 'red';
  dom.activeColorPill.className = `color-pill color-${color}`;
  dom.activeColorLabel.textContent = color.toUpperCase();

  const currentPlayer = gameState.players[gameState.currentTurnIndex];
  const showTimer = currentPlayer && !currentPlayer.isBot && gameState.status === 'playing';
  dom.turnTimerPill.hidden = !showTimer;
  dom.turnTimerValue.textContent = `${gameState.turnTimer}s`;
  dom.turnTimerPill.classList.toggle('timer-urgent', gameState.turnTimer <= 5);

  dom.soundToggleBtn.textContent = soundEngine.muted ? '🔇' : '🔊';
}

function renderCenterArena() {
  // Direction ring
  dom.directionRing.classList.toggle('dir-cw', gameState.direction === 1);
  dom.directionRing.classList.toggle('dir-ccw', gameState.direction === -1);

  // Deck counter
  dom.deckCountBadge.textContent = String(
    gameState.mode === 'online' ? runtime.online.deckCount : gameState.deck.length
  );

  // Discard pile (render top 5 cards with stable rotation)
  dom.discardPile.innerHTML = '';
  const topSlice = gameState.discardPile.slice(-5);
  topSlice.forEach((card, idx) => {
    const el = createCardElement(card);
    el.style.transform = `rotate(${card.rotation || 0}deg)`;
    if (idx === topSlice.length - 1) {
      el.classList.add('card-deal-anim');
    }
    dom.discardPile.appendChild(el);
  });

  // Status banner
  dom.tableStatusBanner.textContent = runtime.statusMessage;
  dom.tableStatusBanner.classList.toggle('penalty-alert', runtime.statusIsPenalty);

  // Draw pile pulse if active human has no valid moves
  const viewerIdx = getViewerPlayerIndex();
  const viewer = gameState.players[viewerIdx];
  const topCard = gameState.discardPile[gameState.discardPile.length - 1];
  const isHumanTurn =
    gameState.status === 'playing' &&
    viewerIdx === gameState.currentTurnIndex &&
    viewer &&
    !viewer.isBot &&
    !runtime.drawnPrompt;

  let hasAnyValid = false;
  if (isHumanTurn && topCard) {
    hasAnyValid = viewer.hand.some((c) =>
      isValidMove(c, topCard, gameState.activeColor, gameState.pendingDrawCount)
    );
  }
  dom.drawPileBtn.classList.toggle('must-draw', isHumanTurn && !hasAnyValid);
  dom.drawPileBtn.disabled = !isHumanTurn;

  // Drawn card prompt
  if (runtime.drawnPrompt && gameState.status === 'playing') {
    dom.drawnCardPrompt.hidden = false;
    dom.drawnCardPreview.innerHTML = '';
    dom.drawnCardPreview.appendChild(createCardElement(runtime.drawnPrompt.card));
  } else {
    dom.drawnCardPrompt.hidden = true;
    dom.drawnCardPreview.innerHTML = '';
  }
}

function getOpponentSlotMapping(viewerIdx) {
  const count = gameState.players.length;
  const order = [];
  for (let offset = 1; offset < count; offset++) {
    order.push(gameState.players[(viewerIdx + offset) % count]);
  }
  if (count === 2) {
    return { top: order[0], left: null, right: null };
  }
  if (count === 3) {
    return { left: order[0], top: order[1], right: null };
  }
  return { left: order[0], top: order[1], right: order[2] };
}

function renderOpponentSeat(container, player) {
  container.innerHTML = '';
  if (!player) return;

  const isActive =
    gameState.players[gameState.currentTurnIndex]?.id === player.id &&
    gameState.status !== 'round_over';

  const card = document.createElement('div');
  card.className = `opponent-card${isActive ? ' active-turn' : ''}`;

  const cardCount =
    typeof player.cardCount === 'number' ? player.cardCount : player.hand.length;
  const visibleMiniCount = Math.min(cardCount, 7);
  let miniFanHtml = '';
  for (let i = 0; i < visibleMiniCount; i++) {
    miniFanHtml += '<span class="mini-card-back"></span>';
  }

  const showUnoBadge = cardCount === 1 && player.saidUno;
  const showCatchBtn =
    cardCount === 1 &&
    !player.saidUno &&
    runtime.unoGracePlayerId !== player.id &&
    gameState.status !== 'round_over';

  const toastText = runtime.seatToasts.get(player.id);
  const isOffline = gameState.mode === 'online' && player.connected === false;

  card.innerHTML = `
    ${toastText ? `<div class="seat-toast">${escapeHtml(toastText)}</div>` : ''}
    <div class="opp-header">
      <span class="opp-avatar">${player.avatar}</span>
      <div class="opp-meta">
        <span class="opp-name">${escapeHtml(player.name)}</span>
        <span class="opp-count">${cardCount} card${cardCount === 1 ? '' : 's'}${isOffline ? ' • <span class="opp-offline-tag">Offline</span>' : ''}</span>
      </div>
    </div>
    <div class="mini-fan" aria-hidden="true">${miniFanHtml}</div>
    ${showUnoBadge ? '<span class="uno-declared-badge">UNO!</span>' : ''}
    ${showCatchBtn ? `<button type="button" class="catch-btn" data-catch-id="${player.id}">CATCH!</button>` : ''}
  `;

  const catchBtn = card.querySelector('.catch-btn');
  if (catchBtn) {
    catchBtn.addEventListener('click', () => {
      catchPlayerWithoutUno(player.id);
    });
  }

  container.appendChild(card);
}

function renderSeatsAndHand() {
  const viewerIdx = getViewerPlayerIndex();
  const viewer = gameState.players[viewerIdx];
  const slots = getOpponentSlotMapping(viewerIdx);

  renderOpponentSeat(dom.seatLeft, slots.left);
  renderOpponentSeat(dom.seatTop, slots.top);
  renderOpponentSeat(dom.seatRight, slots.right);

  if (!viewer) return;

  const isViewerTurn =
    gameState.status === 'playing' &&
    viewerIdx === gameState.currentTurnIndex &&
    !viewer.isBot &&
    !runtime.drawnPrompt;

  dom.activeHumanMeta.classList.toggle('active-turn', isViewerTurn);
  dom.humanAvatar.textContent = viewer.avatar;
  dom.humanName.textContent = viewer.name;
  dom.humanCardCount.textContent = `${viewer.hand.length} card${viewer.hand.length === 1 ? '' : 's'}`;
  dom.humanUnoBadge.hidden = !(viewer.hand.length === 1 && viewer.saidUno);

  // In Pass & Play, allow catching the bottom player if their grace expired
  const showCatchHuman =
    gameState.mode === 'pass_and_play' &&
    viewer.hand.length === 1 &&
    !viewer.saidUno &&
    runtime.unoGracePlayerId !== viewer.id &&
    gameState.status === 'playing';
  dom.catchHumanBtn.hidden = !showCatchHuman;
  dom.catchHumanBtn.onclick = () => catchPlayerWithoutUno(viewer.id);

  const humanToast = runtime.seatToasts.get(viewer.id);
  if (humanToast) {
    dom.humanToast.textContent = humanToast;
    dom.humanToast.hidden = false;
  } else {
    dom.humanToast.hidden = true;
  }

  // Render hand (hide cards while Pass Device shield is up)
  dom.playerHand.innerHTML = '';
  if (gameState.status === 'pass_device') {
    dom.unoShoutBtn.disabled = true;
    dom.unoShoutBtn.classList.remove('uno-ready');
    return;
  }

  const topCard = gameState.discardPile[gameState.discardPile.length - 1];
  viewer.hand.forEach((card) => {
    const playable =
      isViewerTurn &&
      isValidMove(card, topCard, gameState.activeColor, gameState.pendingDrawCount);
    const cardEl = createCardElement(card, { interactive: true, playable });

    cardEl.addEventListener('click', () => {
      if (!isViewerTurn) return;
      playCardFromHand(viewerIdx, card.id);
    });

    dom.playerHand.appendChild(cardEl);
  });

  // Floating UNO! button state
  const canCallUno =
    gameState.status === 'playing' &&
    ((isViewerTurn && viewer.hand.length === 2 && !viewer.saidUno) ||
      (viewer.hand.length === 1 && !viewer.saidUno));
  dom.unoShoutBtn.disabled = !canCallUno;
  dom.unoShoutBtn.classList.toggle('uno-ready', canCallUno);
}

function renderAll() {
  renderTopHud();
  renderCenterArena();
  renderSeatsAndHand();
}

function capitalize(str) {
  return str.charAt(0).toUpperCase() + str.slice(1);
}

/* =========================================================
   14. ONLINE MULTIPLAYER WEBSOCKET CLIENT
========================================================= */
function getDefaultWsUrl() {
  if (window.location && window.location.protocol === 'https:') {
    return `wss://${window.location.host}`;
  }
  if (window.location && window.location.protocol === 'http:' && window.location.host) {
    return `ws://${window.location.host}`;
  }
  return 'ws://localhost:3000';
}

function setOnlineStatus(message, isError = false) {
  dom.onlineStatusMsg.textContent = message;
  dom.onlineStatusMsg.classList.toggle('error', isError);
}

function sendOnlineMessage(payload) {
  const ws = runtime.online.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

function connectAndSendOnline(initialPayload) {
  const targetUrl = (dom.wsServerUrl.value || '').trim() || getDefaultWsUrl();

  if (
    runtime.online.ws &&
    runtime.online.ws.readyState === WebSocket.OPEN &&
    runtime.online.wsUrl === targetUrl
  ) {
    sendOnlineMessage(initialPayload);
    return;
  }

  closeOnlineSocket();
  setOnlineStatus('Connecting to multiplayer server...');

  let ws;
  try {
    ws = new WebSocket(targetUrl);
  } catch (_) {
    setOnlineStatus('Invalid WebSocket server URL.', true);
    return;
  }

  runtime.online.ws = ws;
  runtime.online.wsUrl = targetUrl;

  ws.onopen = () => {
    setOnlineStatus('Connected!');
    ws.send(JSON.stringify(initialPayload));
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }

    if (msg.type === 'error') {
      setOnlineStatus(msg.message || 'Server error.', true);
      if (gameState.status !== 'menu') {
        setStatusBanner(msg.message || 'Action rejected.', true);
        renderCenterArena();
      }
      return;
    }

    if (msg.type === 'invalid_move') {
      soundEngine.playInvalid();
      setStatusBanner('Card does not match active color, value, or stack!', true);
      renderCenterArena();
      return;
    }

    if (msg.type === 'room_state' && msg.room) {
      applyOnlineRoomState(msg.room, msg.eventSound, msg.seatToast);
    }
  };

  ws.onerror = () => {
    setOnlineStatus(
      `Could not reach ${targetUrl}. Start "node server.js" first.`,
      true
    );
  };

  ws.onclose = () => {
    if (gameState.mode === 'online' && gameState.status !== 'menu') {
      setStatusBanner('Disconnected from multiplayer server.', true);
      if (gameState.status !== 'round_over') {
        renderCenterArena();
      }
    }
  };
}

function applyOnlineRoomState(room, eventSound, seatToast) {
  gameState.mode = 'online';
  gameState.houseRules = {
    stacking: Boolean(room.houseRules?.stacking),
    drawUntilPlayable: Boolean(room.houseRules?.drawUntilPlayable)
  };
  gameState.playerCount = room.players.length;
  gameState.players = room.players.map((p) => ({
    id: p.id,
    name: p.name,
    avatar: p.avatar,
    isHost: p.isHost,
    connected: p.connected,
    isBot: false,
    cardCount: p.cardCount,
    hand: Array.isArray(p.hand) ? p.hand : [],
    saidUno: Boolean(p.saidUno),
    score: p.score || 0
  }));
  gameState.discardPile = Array.isArray(room.discardTop) ? room.discardTop : [];
  gameState.currentTurnIndex = room.currentTurnIndex || 0;
  gameState.direction = room.direction || 1;
  gameState.activeColor = room.activeColor || 'red';
  gameState.pendingDrawCount = room.pendingDrawCount || 0;
  gameState.turnTimer = typeof room.turnTimer === 'number' ? room.turnTimer : 20;
  gameState.status = room.status === 'lobby' ? 'menu' : room.status;

  runtime.online.roomCode = room.code;
  runtime.online.hostId = room.hostId;
  runtime.online.myPlayerId = room.myPlayerId;
  runtime.online.myPlayerIndex = room.myPlayerIndex || 0;
  runtime.online.maxPlayers = room.maxPlayers || 4;
  runtime.online.deckCount = typeof room.deckCount === 'number' ? room.deckCount : 0;
  runtime.unoGracePlayerId =
    room.unoGracePlayerId === undefined ? null : room.unoGracePlayerId;

  setStatusBanner(room.statusMessage || '', Boolean(room.statusIsPenalty));

  if (room.drawnPromptCard) {
    runtime.drawnPrompt = {
      playerIndex: runtime.online.myPlayerIndex,
      card: room.drawnPromptCard
    };
  } else {
    runtime.drawnPrompt = null;
  }

  if (seatToast && seatToast.text) {
    showSeatToast(seatToast.playerId, seatToast.text);
  }

  if (eventSound === 'slide') soundEngine.playCardSlide();
  else if (eventSound === 'penalty') soundEngine.playPenalty();
  else if (eventSound === 'uno') soundEngine.playUnoShout();
  else if (eventSound === 'win') soundEngine.playWin();

  if (room.status === 'lobby') {
    setOnlineStatus('');
    renderOnlineLobby(room);
    return;
  }

  dom.onlineLobbyModal.hidden = true;
  dom.menuScreen.hidden = true;
  dom.menuScreen.classList.remove('active');
  dom.gameScreen.hidden = false;
  dom.gameScreen.classList.add('active');
  dom.passDeviceOverlay.hidden = true;

  const isMyWildPick =
    room.status === 'awaiting_color' &&
    room.currentTurnIndex === runtime.online.myPlayerIndex;
  dom.colorPickerModal.hidden = !isMyWildPick;

  renderAll();

  if (room.status === 'round_over' && room.roundSummary) {
    renderOnlineRoundOver(room.roundSummary);
  } else {
    dom.roundOverModal.hidden = true;
    runtime.online.lastSummaryStamp = null;
  }
}

function renderOnlineLobby(room) {
  dom.lobbyRoomCode.textContent = room.code;
  const rulesText = [
    `Max ${room.maxPlayers} Players`,
    room.houseRules?.stacking ? 'Stacking ON' : 'Stacking OFF',
    room.houseRules?.drawUntilPlayable ? 'Draw Until Playable' : 'Draw 1'
  ];
  dom.lobbyRulesSummary.textContent = rulesText.join(' • ');

  const rows = [];
  for (let i = 0; i < room.maxPlayers; i++) {
    const p = room.players[i];
    if (p) {
      const tags = [];
      if (p.id === room.hostId) tags.push('<span class="lobby-tag">HOST</span>');
      if (p.id === room.myPlayerId) tags.push('<span class="lobby-tag tag-you">YOU</span>');
      rows.push(`
        <div class="lobby-player-row">
          <span>${p.avatar} ${escapeHtml(p.name)}</span>
          <span>${tags.join(' ')}</span>
        </div>
      `);
    } else {
      rows.push(`
        <div class="lobby-player-row is-empty">
          <span>Waiting for player...</span>
          <span>Slot ${i + 1}</span>
        </div>
      `);
    }
  }
  dom.lobbyPlayersList.innerHTML = rows.join('');

  const isHost = room.myPlayerId === room.hostId;
  dom.lobbyStartBtn.hidden = !isHost;
  dom.lobbyStartBtn.disabled = room.players.length < 2;
  dom.lobbyWaitingMsg.hidden = isHost;
  dom.onlineLobbyModal.hidden = false;
}

function renderOnlineRoundOver(summary) {
  const stamp = `${summary.winnerId}-${summary.pointsEarned}-${summary.rows.map((r) => r.score).join(',')}`;
  if (runtime.online.lastSummaryStamp !== stamp) {
    runtime.online.lastSummaryStamp = stamp;
    runtime.stats.gamesPlayed += 1;
    if (summary.winnerId === runtime.online.myPlayerId) {
      runtime.stats.wins += 1;
      runtime.stats.totalScore += summary.pointsEarned;
    }
    saveStats();
    renderMenuStats();
  }

  dom.roundWinnerTitle.textContent = `${summary.winnerName} Wins the Round!`;
  dom.roundPointsEarned.textContent = `+${summary.pointsEarned} points earned`;
  dom.roundScoreTbody.innerHTML = summary.rows
    .map((row) => {
      const isWinner = row.id === summary.winnerId;
      return `
        <tr class="${isWinner ? 'winner-row' : ''}">
          <td>${row.avatar} ${escapeHtml(row.name)}</td>
          <td>${row.cardsLeft}</td>
          <td>${isWinner ? `+${summary.pointsEarned}` : row.handPts}</td>
          <td>${row.score}</td>
        </tr>
      `;
    })
    .join('');

  const isHost = runtime.online.myPlayerId === runtime.online.hostId;
  dom.nextRoundBtn.hidden = !isHost;
  dom.roundWaitingMsg.hidden = isHost;
  dom.roundOverModal.hidden = false;
}

/* =========================================================
   15. EVENT LISTENERS & MENU BINDINGS
========================================================= */
function setupEventListeners() {
  dom.wsServerUrl.value = getDefaultWsUrl();

  // Mode selector
  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-mode]').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      gameState.mode = btn.dataset.mode;

      const isAi = gameState.mode === 'ai';
      const isOnline = gameState.mode === 'online';
      dom.difficultyGroup.hidden = !isAi;
      dom.onlineSetupGroup.hidden = !isOnline;
      dom.startGameBtn.hidden = isOnline;
      dom.playerCountLabel.textContent = isOnline ? 'Max Room Players' : 'Players';
      if (!isOnline) setOnlineStatus('');
    });
  });

  // Player count selector
  document.querySelectorAll('[data-players]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-players]').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      gameState.playerCount = Number(btn.dataset.players);
    });
  });

  // Difficulty selector
  document.querySelectorAll('[data-difficulty]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-difficulty]').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      gameState.difficulty = btn.dataset.difficulty;
    });
  });

  // House rules toggles
  dom.ruleStacking.addEventListener('change', () => {
    gameState.houseRules.stacking = dom.ruleStacking.checked;
  });
  dom.ruleDrawUntil.addEventListener('change', () => {
    gameState.houseRules.drawUntilPlayable = dom.ruleDrawUntil.checked;
  });

  // Start & Reset stats
  dom.startGameBtn.addEventListener('click', () => {
    gameState.houseRules.stacking = dom.ruleStacking.checked;
    gameState.houseRules.drawUntilPlayable = dom.ruleDrawUntil.checked;
    startNewMatch(false);
  });

  // Online room creation & joining
  dom.createRoomBtn.addEventListener('click', () => {
    gameState.houseRules.stacking = dom.ruleStacking.checked;
    gameState.houseRules.drawUntilPlayable = dom.ruleDrawUntil.checked;
    const name = (dom.onlinePlayerName.value || '').trim() || 'Player';
    connectAndSendOnline({
      type: 'create_room',
      name,
      maxPlayers: gameState.playerCount,
      houseRules: gameState.houseRules
    });
  });

  dom.joinRoomBtn.addEventListener('click', () => {
    const code = (dom.joinRoomCode.value || '').trim().toUpperCase();
    if (code.length < 4) {
      setOnlineStatus('Enter a valid 6-character room code.', true);
      return;
    }
    const name = (dom.onlinePlayerName.value || '').trim() || 'Player';
    connectAndSendOnline({
      type: 'join_room',
      name,
      roomCode: code
    });
  });

  dom.copyRoomCodeBtn.addEventListener('click', () => {
    const code = dom.lobbyRoomCode.textContent;
    if (navigator.clipboard && code) {
      navigator.clipboard.writeText(code).then(() => {
        dom.copyRoomCodeBtn.textContent = 'Copied!';
        setTimeout(() => {
          dom.copyRoomCodeBtn.textContent = 'Copy';
        }, 1500);
      }).catch(() => {});
    }
  });

  dom.lobbyStartBtn.addEventListener('click', () => {
    sendOnlineMessage({ type: 'start_match' });
  });

  dom.lobbyLeaveBtn.addEventListener('click', () => {
    exitToMenu();
  });

  dom.resetStatsBtn.addEventListener('click', () => {
    runtime.stats = { gamesPlayed: 0, wins: 0, totalScore: 0 };
    saveStats();
    renderMenuStats();
  });

  // Top HUD controls
  dom.soundToggleBtn.addEventListener('click', () => {
    soundEngine.toggleMute();
    renderTopHud();
  });

  dom.exitGameBtn.addEventListener('click', exitToMenu);

  // Rules modal
  dom.menuRulesBtn.addEventListener('click', () => {
    dom.rulesModal.hidden = false;
  });
  dom.tableRulesBtn.addEventListener('click', () => {
    dom.rulesModal.hidden = false;
  });
  dom.closeRulesBtn.addEventListener('click', () => {
    dom.rulesModal.hidden = true;
  });
  dom.rulesModal.addEventListener('click', (e) => {
    if (e.target === dom.rulesModal) {
      dom.rulesModal.hidden = true;
    }
  });

  // Table actions
  dom.drawPileBtn.addEventListener('click', handleHumanDrawClick);
  dom.playDrawnBtn.addEventListener('click', playDrawnPromptCard);
  dom.keepPassBtn.addEventListener('click', keepAndPassDrawnCard);
  dom.unoShoutBtn.addEventListener('click', handleUnoShoutClick);

  // Color Picker Quadrants
  document.querySelectorAll('[data-pick-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      handleHumanColorSelection(btn.dataset.pickColor);
    });
  });

  // Pass & Play Reveal
  dom.revealHandBtn.addEventListener('click', revealPassDeviceHand);

  // Round Over Modal actions
  dom.nextRoundBtn.addEventListener('click', () => {
    if (gameState.mode === 'online') {
      sendOnlineMessage({ type: 'next_round' });
    } else {
      startNewMatch(true);
    }
  });
  dom.overMenuBtn.addEventListener('click', exitToMenu);
}

/* =========================================================
   16. BOOTSTRAP
========================================================= */
setupEventListeners();
renderMenuStats();
