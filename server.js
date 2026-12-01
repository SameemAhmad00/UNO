'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const COLORS = ['red', 'yellow', 'green', 'blue'];
const AVATARS = ['😎', '🤠', '🧑‍🚀', '🧙'];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

/* =========================================================
   1. MINIMAL ZERO-DEPENDENCY RFC 6455 WEBSOCKET SERVER
========================================================= */
const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

class WsClient {
  constructor(socket) {
    this.id = crypto.randomBytes(8).toString('hex');
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.roomCode = null;
    this.playerToken = null;
    this.fragments = [];
    this.fragmentOpcode = null;
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    this.socket.write(encodeWsFrame(0x1, payload));
  }

  sendPong(payload) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeWsFrame(0xA, payload));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
      this.socket.end();
    } catch (_) {
      // Ignore socket close errors
    }
  }
}

function attachWsClient(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key + WS_MAGIC)
    .digest('base64');

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ].join('\r\n')
  );

  const client = new WsClient(socket);
  if (head && head.length > 0) {
    client.buffer = Buffer.concat([client.buffer, head]);
    parseClientFrames(client);
  }

  socket.on('data', (chunk) => {
    if (client.closed) return;
    client.buffer = Buffer.concat([client.buffer, chunk]);
    parseClientFrames(client);
  });

  socket.on('close', () => handleClientDisconnect(client));
  socket.on('error', () => handleClientDisconnect(client));
}

function parseClientFrames(client) {
  while (client.buffer.length >= 2) {
    const firstByte = client.buffer[0];
    const secondByte = client.buffer[1];
    const fin = (firstByte & 0x80) !== 0;
    const opcode = firstByte & 0x0f;
    const masked = (secondByte & 0x80) !== 0;
    let payloadLen = secondByte & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (client.buffer.length < offset + 2) return;
      payloadLen = client.buffer.readUInt16BE(offset);
      offset += 2;
    } else if (payloadLen === 127) {
      if (client.buffer.length < offset + 8) return;
      const bigLen = client.buffer.readBigUInt64BE(offset);
      if (bigLen > 1048576n) {
        client.close();
        return;
      }
      payloadLen = Number(bigLen);
      offset += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (client.buffer.length < offset + maskLen + payloadLen) return;

    let maskKey = null;
    if (masked) {
      maskKey = client.buffer.subarray(offset, offset + 4);
      offset += 4;
    }

    const payload = Buffer.from(client.buffer.subarray(offset, offset + payloadLen));
    client.buffer = client.buffer.subarray(offset + payloadLen);

    if (masked && maskKey) {
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= maskKey[i % 4];
      }
    }

    if (opcode === 0x8) {
      client.close();
      handleClientDisconnect(client);
      return;
    }
    if (opcode === 0x9) {
      client.sendPong(payload);
      continue;
    }
    if (opcode === 0xA) {
      continue;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        handleWsTextMessage(client, payload.toString('utf8'));
      } else {
        client.fragmentOpcode = opcode;
        client.fragments = [payload];
      }
    } else if (opcode === 0x0 && client.fragmentOpcode !== null) {
      client.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(client.fragments);
        client.fragments = [];
        client.fragmentOpcode = null;
        handleWsTextMessage(client, full.toString('utf8'));
      }
    }
  }
}

/* =========================================================
   2. AUTHORITATIVE UNO ROOM & GAME ENGINE
========================================================= */
const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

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
  return Math.floor(Math.random() * 25) - 12;
}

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

function getNextIndex(room, fromIndex, steps = 1) {
  const n = room.players.length;
  return (((fromIndex + steps * room.direction) % n) + n) % n;
}

function drawSingleCardFromDeck(room) {
  if (room.deck.length === 0) {
    if (room.discardPile.length <= 1) return null;
    const topCard = room.discardPile.pop();
    const recycled = room.discardPile.splice(0, room.discardPile.length);
    recycled.forEach((c) => {
      c.rotation = 0;
    });
    room.discardPile = [topCard];
    room.deck = shuffleDeck(recycled);
    room.statusMessage = 'Reshuffled discard pile into draw deck.';
  }
  return room.deck.pop() || null;
}

function dealCardsToPlayer(room, player, count) {
  const drawn = [];
  for (let i = 0; i < count; i++) {
    const card = drawSingleCardFromDeck(room);
    if (!card) break;
    player.hand.push(card);
    drawn.push(card);
  }
  if (player.hand.length !== 1) {
    player.saidUno = false;
  }
  return drawn;
}

function clearRoomTimers(room) {
  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
  if (room.botTimeout) {
    clearTimeout(room.botTimeout);
    room.botTimeout = null;
  }
  if (room.unoGraceTimeout) {
    clearTimeout(room.unoGraceTimeout);
    room.unoGraceTimeout = null;
  }
  room.unoGracePlayerId = null;
}

function broadcastRoomState(room, eventSound = null, seatToast = null) {
  room.players.forEach((recipient, recipientIdx) => {
    if (!recipient.client || recipient.client.closed) return;

    const sanitizedPlayers = room.players.map((p) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      isHost: p.id === room.hostId,
      connected: p.connected,
      cardCount: p.hand.length,
      hand: p.id === recipient.id ? p.hand : undefined,
      saidUno: p.saidUno,
      score: p.score
    }));

    recipient.client.sendJson({
      type: 'room_state',
      eventSound,
      seatToast,
      room: {
        code: room.code,
        hostId: room.hostId,
        maxPlayers: room.maxPlayers,
        houseRules: room.houseRules,
        status: room.status,
        myPlayerId: recipient.id,
        myPlayerIndex: recipientIdx,
        players: sanitizedPlayers,
        deckCount: room.deck.length,
        discardTop: room.discardPile.slice(-5),
        currentTurnIndex: room.currentTurnIndex,
        direction: room.direction,
        activeColor: room.activeColor,
        pendingDrawCount: room.pendingDrawCount,
        turnTimer: room.turnTimer,
        unoGracePlayerId: room.unoGracePlayerId,
        statusMessage: room.statusMessage,
        statusIsPenalty: room.statusIsPenalty,
        drawnPromptCard:
          room.drawnPrompt && room.drawnPrompt.playerId === recipient.id
            ? room.drawnPrompt.card
            : null,
        roundSummary: room.roundSummary || null
      }
    });
  });
}

function startRoomTurnTimer(room) {
  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
  room.turnTimer = 20;

  const current = room.players[room.currentTurnIndex];
  if (!current || room.status !== 'playing') return;

  if (!current.connected) {
    // Auto-play disconnected player's turn after short delay so game continues
    if (room.botTimeout) clearTimeout(room.botTimeout);
    room.botTimeout = setTimeout(() => {
      room.botTimeout = null;
      autoPlayDisconnectedPlayer(room);
    }, 1100);
    return;
  }

  room.timerInterval = setInterval(() => {
    if (room.status !== 'playing') {
      clearInterval(room.timerInterval);
      room.timerInterval = null;
      return;
    }
    room.turnTimer -= 1;
    broadcastRoomState(room);
    if (room.turnTimer <= 0) {
      clearInterval(room.timerInterval);
      room.timerInterval = null;
      handleRoomTurnTimeout(room);
    }
  }, 1000);
}

function autoPlayDisconnectedPlayer(room) {
  if (room.status !== 'playing') return;
  const playerIdx = room.currentTurnIndex;
  const player = room.players[playerIdx];
  if (!player) return;

  const topCard = room.discardPile[room.discardPile.length - 1];
  const valid = player.hand.filter((c) =>
    isValidMove(c, topCard, room.activeColor, room.pendingDrawCount)
  );
  if (valid.length > 0) {
    const pick = valid[0];
    if (pick.color === 'wild') {
      playCardInRoom(room, playerIdx, pick.id, COLORS[0]);
    } else {
      playCardInRoom(room, playerIdx, pick.id);
    }
    return;
  }

  if (room.pendingDrawCount > 0) {
    absorbRoomPendingDraw(room, playerIdx);
  } else {
    dealCardsToPlayer(room, player, 1);
    room.statusMessage = `${player.name} (offline) drew 1 card.`;
    room.statusIsPenalty = false;
    advanceRoomTurn(room, 1, 'slide', { playerId: player.id, text: 'AUTO +1' });
  }
}

function handleRoomTurnTimeout(room) {
  if (room.status !== 'playing') return;
  const playerIdx = room.currentTurnIndex;
  const player = room.players[playerIdx];
  if (!player) return;

  if (room.drawnPrompt) {
    room.drawnPrompt = null;
    room.statusMessage = `${player.name} kept the drawn card (time out).`;
    room.statusIsPenalty = false;
    advanceRoomTurn(room, 1, null, { playerId: player.id, text: 'KEPT' });
    return;
  }

  if (room.pendingDrawCount > 0) {
    absorbRoomPendingDraw(room, playerIdx);
    return;
  }

  dealCardsToPlayer(room, player, 1);
  room.statusMessage = `${player.name} ran out of time and drew 1 card.`;
  room.statusIsPenalty = false;
  advanceRoomTurn(room, 1, 'slide', { playerId: player.id, text: 'TIME OUT +1' });
}

function startRoomRound(room, preserveScores = false) {
  clearRoomTimers(room);
  room.deck = buildDeck();
  room.discardPile = [];
  room.direction = 1;
  room.pendingDrawCount = 0;
  room.currentTurnIndex = 0;
  room.turnTimer = 20;
  room.drawnPrompt = null;
  room.pendingWild = null;
  room.roundSummary = null;
  room.status = 'playing';

  room.players.forEach((p) => {
    p.hand = [];
    p.saidUno = false;
    if (!preserveScores) p.score = 0;
  });

  for (let r = 0; r < 7; r++) {
    for (const p of room.players) {
      dealCardsToPlayer(room, p, 1);
    }
  }

  let firstCard = room.deck.pop();
  while (firstCard && firstCard.value === 'wild4') {
    room.deck.unshift(firstCard);
    room.deck = shuffleDeck(room.deck);
    firstCard = room.deck.pop();
  }
  firstCard.rotation = randomDiscardRotation();
  room.discardPile.push(firstCard);
  room.activeColor = firstCard.color === 'wild' ? 'red' : firstCard.color;

  const p0 = room.players[0];
  let seatToast = null;

  if (firstCard.value === 'wild') {
    room.status = 'awaiting_color';
    room.pendingWild = { type: 'initial', card: firstCard, playerIndex: 0 };
    room.statusMessage = `${p0.name} chooses the starting color!`;
    room.statusIsPenalty = false;
    broadcastRoomState(room, 'slide');
    return;
  }

  if (firstCard.value === 'skip') {
    seatToast = { playerId: p0.id, text: 'SKIPPED!' };
    room.statusMessage = `Starting Skip! ${p0.name} is skipped.`;
    room.currentTurnIndex = getNextIndex(room, 0, 1);
  } else if (firstCard.value === 'reverse') {
    room.direction *= -1;
    seatToast = { playerId: p0.id, text: 'REVERSED!' };
    room.statusMessage = 'Starting Reverse! Play goes counter-clockwise.';
    room.currentTurnIndex = getNextIndex(room, 0, 1);
  } else if (firstCard.value === 'draw2') {
    dealCardsToPlayer(room, p0, 2);
    seatToast = { playerId: p0.id, text: '+2!' };
    room.statusMessage = `Starting +2! ${p0.name} draws 2 and loses turn.`;
    room.currentTurnIndex = getNextIndex(room, 0, 1);
  } else {
    room.statusMessage = `${p0.name}'s turn!`;
  }
  room.statusIsPenalty = false;

  startRoomTurnTimer(room);
  broadcastRoomState(room, firstCard.value === 'draw2' ? 'penalty' : 'slide', seatToast);
}

function advanceRoomTurn(room, steps, eventSound = null, seatToast = null) {
  if (room.status === 'round_over' || room.status === 'lobby') return;
  room.drawnPrompt = null;
  room.currentTurnIndex = getNextIndex(room, room.currentTurnIndex, steps);
  const nextP = room.players[room.currentTurnIndex];

  if (room.pendingDrawCount > 0) {
    room.statusMessage = `${nextP.name} faces +${room.pendingDrawCount}! Stack or Draw.`;
    room.statusIsPenalty = true;
  } else if (!room.statusMessage) {
    room.statusMessage = `${nextP.name}'s turn`;
    room.statusIsPenalty = false;
  }

  startRoomTurnTimer(room);
  broadcastRoomState(room, eventSound, seatToast);
}

function playCardInRoom(room, playerIndex, cardId, forcedWildColor = null) {
  if (room.status !== 'playing' || playerIndex !== room.currentTurnIndex) return;
  const player = room.players[playerIndex];
  const cardIdx = player.hand.findIndex((c) => c.id === cardId);
  if (cardIdx === -1) return;

  const card = player.hand[cardIdx];
  const topCard = room.discardPile[room.discardPile.length - 1];
  if (!isValidMove(card, topCard, room.activeColor, room.pendingDrawCount)) {
    if (player.client) {
      player.client.sendJson({ type: 'invalid_move' });
    }
    return;
  }

  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
  room.drawnPrompt = null;
  player.hand.splice(cardIdx, 1);
  card.rotation = randomDiscardRotation();
  room.discardPile.push(card);

  if (card.color !== 'wild') {
    room.activeColor = card.color;
  }
  if (player.hand.length !== 1) {
    player.saidUno = false;
  }

  if (player.hand.length === 0) {
    endRoomRound(room, player);
    return;
  }

  const isWildPending =
    (card.value === 'wild' || card.value === 'wild4') && !forcedWildColor;
  if (player.hand.length === 1 && !isWildPending) {
    startRoomUnoGrace(room, player);
  }

  if (card.value === 'skip') {
    const skipped = room.players[getNextIndex(room, playerIndex, 1)];
    room.statusMessage = `${player.name} skipped ${skipped.name}!`;
    room.statusIsPenalty = false;
    advanceRoomTurn(room, 2, 'slide', { playerId: skipped.id, text: 'SKIPPED!' });
    return;
  }

  if (card.value === 'reverse') {
    room.direction *= -1;
    if (room.players.length === 2) {
      const other = room.players[getNextIndex(room, playerIndex, 1)];
      room.statusMessage = `${player.name} reversed — plays again!`;
      room.statusIsPenalty = false;
      advanceRoomTurn(room, 2, 'slide', { playerId: other.id, text: 'SKIPPED!' });
    } else {
      room.statusMessage = `${player.name} reversed play direction!`;
      room.statusIsPenalty = false;
      advanceRoomTurn(room, 1, 'slide', { playerId: player.id, text: 'REVERSED!' });
    }
    return;
  }

  if (card.value === 'draw2') {
    applyRoomDrawPenalty(room, player, playerIndex, 'draw2', 2);
    return;
  }

  if (card.value === 'wild' || card.value === 'wild4') {
    if (forcedWildColor && COLORS.includes(forcedWildColor)) {
      room.activeColor = forcedWildColor;
      if (card.value === 'wild4') {
        applyRoomDrawPenalty(room, player, playerIndex, 'wild4', 4);
      } else {
        room.statusMessage = `${player.name} chose ${forcedWildColor.toUpperCase()}.`;
        room.statusIsPenalty = false;
        advanceRoomTurn(room, 1, 'slide', {
          playerId: player.id,
          text: forcedWildColor.toUpperCase()
        });
      }
      return;
    }

    room.status = 'awaiting_color';
    room.pendingWild = { type: 'play', card, playerIndex };
    room.statusMessage = `${player.name} is choosing a color...`;
    room.statusIsPenalty = false;
    broadcastRoomState(room, 'slide');
    return;
  }

  const nextP = room.players[getNextIndex(room, playerIndex, 1)];
  room.statusMessage = `${nextP.name}'s turn`;
  room.statusIsPenalty = false;
  advanceRoomTurn(room, 1, 'slide');
}

function applyRoomDrawPenalty(room, sourcePlayer, sourceIndex, cardValue, amount) {
  const newPenalty = room.pendingDrawCount + amount;
  const nextIdx = getNextIndex(room, sourceIndex, 1);
  const nextPlayer = room.players[nextIdx];

  const canStack =
    room.houseRules.stacking &&
    nextPlayer.hand.some((c) => c.value === cardValue);

  if (canStack) {
    room.pendingDrawCount = newPenalty;
    room.statusMessage = `${sourcePlayer.name} stacked! ${nextPlayer.name} must stack or draw +${newPenalty}.`;
    room.statusIsPenalty = true;
    advanceRoomTurn(room, 1, 'slide', {
      playerId: sourcePlayer.id,
      text: `+${amount} STACK!`
    });
    return;
  }

  dealCardsToPlayer(room, nextPlayer, newPenalty);
  room.pendingDrawCount = 0;
  room.statusMessage = `${nextPlayer.name} drew +${newPenalty} cards and lost their turn!`;
  room.statusIsPenalty = true;
  advanceRoomTurn(room, 2, 'penalty', {
    playerId: nextPlayer.id,
    text: `+${newPenalty}!`
  });
}

function absorbRoomPendingDraw(room, playerIndex) {
  const player = room.players[playerIndex];
  const penalty = room.pendingDrawCount;
  dealCardsToPlayer(room, player, penalty);
  room.pendingDrawCount = 0;
  room.statusMessage = `${player.name} absorbed +${penalty} penalty cards.`;
  room.statusIsPenalty = true;
  advanceRoomTurn(room, 1, 'penalty', { playerId: player.id, text: `+${penalty}!` });
}

function startRoomUnoGrace(room, player) {
  if (player.saidUno) return;
  room.unoGracePlayerId = player.id;
  if (room.unoGraceTimeout) clearTimeout(room.unoGraceTimeout);
  room.unoGraceTimeout = setTimeout(() => {
    room.unoGracePlayerId = null;
    room.unoGraceTimeout = null;
    if (room.status !== 'round_over' && room.status !== 'lobby') {
      broadcastRoomState(room);
    }
  }, 3000);
}

function endRoomRound(room, winner) {
  clearRoomTimers(room);
  room.status = 'round_over';

  let pointsEarned = 0;
  const rows = room.players.map((p) => {
    const handPts = p.hand.reduce((sum, c) => sum + getCardPoints(c), 0);
    if (p.id !== winner.id) {
      pointsEarned += handPts;
    }
    return {
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      cardsLeft: p.hand.length,
      handPts,
      score: p.id === winner.id ? p.score + pointsEarned : p.score
    };
  });

  winner.score += pointsEarned;
  rows.forEach((r) => {
    const p = room.players.find((pl) => pl.id === r.id);
    if (p) r.score = p.score;
  });

  room.roundSummary = {
    winnerId: winner.id,
    winnerName: winner.name,
    pointsEarned,
    rows
  };
  room.statusMessage = `${winner.name} wins the round (+${pointsEarned} pts)!`;
  room.statusIsPenalty = false;
  broadcastRoomState(room, 'win');
}

/* =========================================================
   3. WEBSOCKET MESSAGE HANDLERS
========================================================= */
function handleWsTextMessage(client, rawText) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch (_) {
    return;
  }

  if (msg.type === 'create_room') {
    leaveCurrentRoom(client);
    const code = generateRoomCode();
    const maxPlayers = [2, 3, 4].includes(Number(msg.maxPlayers))
      ? Number(msg.maxPlayers)
      : 4;
    const playerName = String(msg.name || 'Host').trim().slice(0, 18) || 'Host';
    const token = crypto.randomBytes(10).toString('hex');

    const hostPlayer = {
      id: 0,
      token,
      name: playerName,
      avatar: AVATARS[0],
      connected: true,
      client,
      hand: [],
      saidUno: false,
      score: 0
    };

    const room = {
      code,
      hostId: 0,
      maxPlayers,
      houseRules: {
        stacking: msg.houseRules?.stacking !== false,
        drawUntilPlayable: Boolean(msg.houseRules?.drawUntilPlayable)
      },
      status: 'lobby',
      players: [hostPlayer],
      deck: [],
      discardPile: [],
      currentTurnIndex: 0,
      direction: 1,
      activeColor: null,
      pendingDrawCount: 0,
      turnTimer: 20,
      timerInterval: null,
      botTimeout: null,
      unoGraceTimeout: null,
      unoGracePlayerId: null,
      drawnPrompt: null,
      pendingWild: null,
      roundSummary: null,
      statusMessage: 'Waiting for players...',
      statusIsPenalty: false
    };

    rooms.set(code, room);
    client.roomCode = code;
    client.playerToken = token;
    broadcastRoomState(room);
    return;
  }

  if (msg.type === 'join_room') {
    const code = String(msg.roomCode || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      client.sendJson({ type: 'error', message: `Room "${code}" not found.` });
      return;
    }
    if (room.status !== 'lobby') {
      client.sendJson({ type: 'error', message: 'Match already in progress.' });
      return;
    }
    if (room.players.length >= room.maxPlayers) {
      client.sendJson({ type: 'error', message: 'Room is already full.' });
      return;
    }

    leaveCurrentRoom(client);
    const playerName =
      String(msg.name || `Player ${room.players.length + 1}`).trim().slice(0, 18) ||
      `Player ${room.players.length + 1}`;
    const nextId =
      room.players.reduce((max, p) => Math.max(max, p.id), -1) + 1;
    const token = crypto.randomBytes(10).toString('hex');

    room.players.push({
      id: nextId,
      token,
      name: playerName,
      avatar: AVATARS[room.players.length % AVATARS.length],
      connected: true,
      client,
      hand: [],
      saidUno: false,
      score: 0
    });

    client.roomCode = code;
    client.playerToken = token;
    broadcastRoomState(room);
    return;
  }

  const room = client.roomCode ? rooms.get(client.roomCode) : null;
  if (!room) return;
  const playerIdx = room.players.findIndex((p) => p.token === client.playerToken);
  if (playerIdx === -1) return;
  const player = room.players[playerIdx];

  if (msg.type === 'leave_room') {
    leaveCurrentRoom(client);
    return;
  }

  if (msg.type === 'update_rules' && room.status === 'lobby' && player.id === room.hostId) {
    room.houseRules = {
      stacking: msg.houseRules?.stacking !== false,
      drawUntilPlayable: Boolean(msg.houseRules?.drawUntilPlayable)
    };
    broadcastRoomState(room);
    return;
  }

  if (msg.type === 'start_match' && room.status === 'lobby' && player.id === room.hostId) {
    if (room.players.length < 2) {
      client.sendJson({ type: 'error', message: 'Need at least 2 players to start.' });
      return;
    }
    startRoomRound(room, false);
    return;
  }

  if (msg.type === 'next_round' && room.status === 'round_over' && player.id === room.hostId) {
    startRoomRound(room, true);
    return;
  }

  if (msg.type === 'play_card') {
    playCardInRoom(room, playerIdx, msg.cardId);
    return;
  }

  if (msg.type === 'pick_color') {
    const color = msg.color;
    if (
      !COLORS.includes(color) ||
      room.status !== 'awaiting_color' ||
      !room.pendingWild ||
      room.pendingWild.playerIndex !== playerIdx
    ) {
      return;
    }

    const { type, card } = room.pendingWild;
    room.pendingWild = null;
    room.activeColor = color;
    room.status = 'playing';

    if (type === 'initial') {
      room.statusMessage = `${player.name} chose ${color.toUpperCase()}.`;
      room.statusIsPenalty = false;
      startRoomTurnTimer(room);
      broadcastRoomState(room, 'slide', {
        playerId: player.id,
        text: color.toUpperCase()
      });
      return;
    }

    if (player.hand.length === 1) {
      startRoomUnoGrace(room, player);
    }

    if (card.value === 'wild4') {
      applyRoomDrawPenalty(room, player, playerIdx, 'wild4', 4);
    } else {
      room.statusMessage = `${player.name} set color to ${color.toUpperCase()}.`;
      room.statusIsPenalty = false;
      advanceRoomTurn(room, 1, 'slide', {
        playerId: player.id,
        text: color.toUpperCase()
      });
    }
    return;
  }

  if (msg.type === 'draw_card') {
    if (room.status !== 'playing' || playerIdx !== room.currentTurnIndex || room.drawnPrompt) {
      return;
    }
    if (room.timerInterval) {
      clearInterval(room.timerInterval);
      room.timerInterval = null;
    }

    if (room.pendingDrawCount > 0) {
      absorbRoomPendingDraw(room, playerIdx);
      return;
    }

    const topCard = room.discardPile[room.discardPile.length - 1];
    if (room.houseRules.drawUntilPlayable) {
      let drawn = 0;
      let playable = null;
      while (drawn < 108) {
        const card = drawSingleCardFromDeck(room);
        if (!card) break;
        player.hand.push(card);
        drawn += 1;
        if (isValidMove(card, topCard, room.activeColor, 0)) {
          playable = card;
          break;
        }
      }
      if (player.hand.length !== 1) player.saidUno = false;

      if (playable) {
        room.drawnPrompt = { playerId: player.id, card: playable };
        room.statusMessage = `${player.name} drew ${drawn} card${drawn > 1 ? 's' : ''} and found a playable card!`;
        room.statusIsPenalty = false;
        startRoomTurnTimer(room);
        broadcastRoomState(room, 'slide', { playerId: player.id, text: `DREW ${drawn}` });
      } else {
        room.statusMessage = `${player.name} drew ${drawn} with no playable card.`;
        room.statusIsPenalty = false;
        advanceRoomTurn(room, 1, 'slide', { playerId: player.id, text: `DREW ${drawn}` });
      }
      return;
    }

    const card = drawSingleCardFromDeck(room);
    if (!card) {
      room.statusMessage = 'Deck empty — turn passed.';
      advanceRoomTurn(room, 1);
      return;
    }
    player.hand.push(card);
    if (player.hand.length !== 1) player.saidUno = false;

    if (isValidMove(card, topCard, room.activeColor, 0)) {
      room.drawnPrompt = { playerId: player.id, card };
      room.statusMessage = `${player.name} drew a playable card!`;
      room.statusIsPenalty = false;
      startRoomTurnTimer(room);
      broadcastRoomState(room, 'slide');
    } else {
      room.statusMessage = `${player.name} drew 1 card and passed.`;
      room.statusIsPenalty = false;
      advanceRoomTurn(room, 1, 'slide', { playerId: player.id, text: 'PASS' });
    }
    return;
  }

  if (msg.type === 'play_drawn_card') {
    if (
      room.status !== 'playing' ||
      playerIdx !== room.currentTurnIndex ||
      !room.drawnPrompt ||
      room.drawnPrompt.playerId !== player.id
    ) {
      return;
    }
    const cardId = room.drawnPrompt.card.id;
    room.drawnPrompt = null;
    playCardInRoom(room, playerIdx, cardId);
    return;
  }

  if (msg.type === 'keep_drawn_card') {
    if (
      room.status !== 'playing' ||
      playerIdx !== room.currentTurnIndex ||
      !room.drawnPrompt ||
      room.drawnPrompt.playerId !== player.id
    ) {
      return;
    }
    room.drawnPrompt = null;
    room.statusMessage = `${player.name} kept the drawn card and passed.`;
    room.statusIsPenalty = false;
    advanceRoomTurn(room, 1, null, { playerId: player.id, text: 'KEPT' });
    return;
  }

  if (msg.type === 'call_uno') {
    if (room.status !== 'playing') return;
    const canArm = playerIdx === room.currentTurnIndex && player.hand.length === 2;
    const canCall = player.hand.length === 1 && !player.saidUno;
    if (!canArm && !canCall) return;

    player.saidUno = true;
    if (room.unoGracePlayerId === player.id) {
      room.unoGracePlayerId = null;
      if (room.unoGraceTimeout) {
        clearTimeout(room.unoGraceTimeout);
        room.unoGraceTimeout = null;
      }
    }
    room.statusMessage = `${player.name} shouted UNO!`;
    room.statusIsPenalty = false;
    broadcastRoomState(room, 'uno', { playerId: player.id, text: 'UNO!' });
    return;
  }

  if (msg.type === 'catch_uno') {
    if (room.status !== 'playing' && room.status !== 'awaiting_color') return;
    const target = room.players.find((p) => p.id === Number(msg.targetPlayerId));
    if (
      !target ||
      target.hand.length !== 1 ||
      target.saidUno ||
      room.unoGracePlayerId === target.id
    ) {
      return;
    }

    dealCardsToPlayer(room, target, 2);
    target.saidUno = false;
    room.statusMessage = `${player.name} caught ${target.name}! +2 penalty cards.`;
    room.statusIsPenalty = true;
    broadcastRoomState(room, 'penalty', { playerId: target.id, text: 'CAUGHT! +2' });
  }
}

function leaveCurrentRoom(client) {
  const code = client.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  client.roomCode = null;
  if (!room) return;

  const idx = room.players.findIndex((p) => p.token === client.playerToken);
  client.playerToken = null;
  if (idx === -1) return;

  const leaving = room.players[idx];
  leaving.connected = false;
  leaving.client = null;

  if (room.status === 'lobby') {
    room.players.splice(idx, 1);
    if (room.players.length === 0) {
      clearRoomTimers(room);
      rooms.delete(code);
      return;
    }
    if (leaving.id === room.hostId) {
      room.hostId = room.players[0].id;
    }
    broadcastRoomState(room);
    return;
  }

  // Active match: check if anyone is still connected
  const anyConnected = room.players.some((p) => p.connected);
  if (!anyConnected) {
    clearRoomTimers(room);
    rooms.delete(code);
    return;
  }

  if (leaving.id === room.hostId) {
    const nextOnline = room.players.find((p) => p.connected);
    if (nextOnline) room.hostId = nextOnline.id;
  }
  room.statusMessage = `${leaving.name} disconnected (auto-play active).`;
  room.statusIsPenalty = true;
  broadcastRoomState(room);

  if (room.status === 'playing' && room.currentTurnIndex === idx) {
    startRoomTurnTimer(room);
  }
}

function handleClientDisconnect(client) {
  leaveCurrentRoom(client);
}

/* =========================================================
   4. HTTP STATIC FILE SERVER + UPGRADE HOOK
========================================================= */
const server = http.createServer((req, res) => {
  const reqPath = (req.url || '/').split('?')[0];
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(ROOT_DIR, '.' + safePath);

  if (!resolved.startsWith(ROOT_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream'
    });
    res.end(content);
  });
});

server.on('upgrade', (req, socket, head) => {
  if ((req.headers.upgrade || '').toLowerCase() === 'websocket') {
    attachWsClient(req, socket, head);
  } else {
    socket.destroy();
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`UNO Tabletop server running at http://localhost:${PORT}`);
  });
}

module.exports = { server, rooms };
