const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;
const WORD_DECKS = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'words.json'), 'utf8')
);

app.use(express.static(path.join(__dirname, 'public')));

// Salas activas en memoria
const rooms = new Map();

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 2 * 60 * 60 * 1000; // 2 horas de inactividad

function generateRoomCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return Math.random().toString(36).slice(2, 6).toUpperCase();
}

function normalizeWord(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Quita artículos iniciales simples para mejorar coincidencias obvias
  text = text.replace(/^(el|la|los|las|un|una|unos|unas)\s+/i, '').trim();
  return text;
}

function getDeckWords(category) {
  let list = [];
  if (category === 'all' || !WORD_DECKS[category]) {
    list = [
      ...WORD_DECKS.clasico,
      ...WORD_DECKS.argentina,
      ...WORD_DECKS.cultura
    ];
  } else {
    list = [...WORD_DECKS[category]];
  }
  // Deduplicar por si alguna palabra se repite
  return [...new Set(list)];
}

function pickPromptWord(room) {
  const deck = getDeckWords(room.settings.category);
  const available = deck.filter((w) => !room.usedPrompts.has(w));
  const pool = available.length > 0 ? available : deck;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  room.usedPrompts.add(chosen);
  return chosen;
}

function buildInitialGroups(room) {
  const groupMap = new Map();

  for (const player of room.players.values()) {
    const submitted = room.submissions.get(player.id) || [];
    const seenByPlayer = new Set();

    for (const rawWord of submitted) {
      const cleanedDisplay = String(rawWord || '').trim().slice(0, 40);
      const norm = normalizeWord(cleanedDisplay);
      if (!norm || seenByPlayer.has(norm)) continue;
      seenByPlayer.add(norm);

      if (!groupMap.has(norm)) {
        groupMap.set(norm, {
          id: `grp_${groupMap.size + 1}_${norm}`,
          displayWord: cleanedDisplay,
          normalizedKeys: [norm],
          entries: []
        });
      }
      groupMap.get(norm).entries.push({
        playerId: player.id,
        playerName: player.name,
        originalWord: cleanedDisplay
      });
    }
  }

  return sortGroups(Array.from(groupMap.values()));
}

function sortGroups(groups) {
  return groups.sort((a, b) => {
    const countA = getUniquePlayerCount(a);
    const countB = getUniquePlayerCount(b);
    if (countB !== countA) return countB - countA;
    return a.displayWord.localeCompare(b.displayWord, 'es');
  });
}

function getUniquePlayerCount(group) {
  return new Set(group.entries.map((e) => e.playerId)).size;
}

function computeRoundPoints(room) {
  const roundPoints = {};
  for (const player of room.players.values()) {
    roundPoints[player.id] = 0;
  }

  for (const group of room.reviewGroups) {
    const uniquePlayerIds = [...new Set(group.entries.map((e) => e.playerId))];
    if (uniquePlayerIds.length >= 2) {
      const pts = uniquePlayerIds.length;
      for (const pid of uniquePlayerIds) {
        if (roundPoints[pid] !== undefined) {
          roundPoints[pid] += pts;
        }
      }
    }
  }
  return roundPoints;
}

function serializeRoom(room, forPlayerId = null) {
  const players = Array.from(room.players.values())
    .map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      connected: p.connected,
      isHost: p.id === room.hostId,
      submitted: room.submittedIds.has(p.id)
    }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'es'));

  const previewRoundPoints =
    room.phase === 'REVIEW' ? computeRoundPoints(room) : room.lastRoundPoints;

  const base = {
    code: room.code,
    phase: room.phase,
    hostId: room.hostId,
    settings: room.settings,
    currentRound: room.currentRound,
    promptWord: room.promptWord,
    roundEndsAt: room.roundEndsAt,
    serverNow: Date.now(),
    players,
    submittedCount: room.submittedIds.size,
    connectedCount: players.filter((p) => p.connected).length,
    reviewGroups:
      room.phase === 'REVIEW' || room.phase === 'ROUND_RESULTS'
        ? room.reviewGroups.map((g) => ({
            id: g.id,
            displayWord: g.displayWord,
            uniqueCount: getUniquePlayerCount(g),
            pointsEach: getUniquePlayerCount(g) >= 2 ? getUniquePlayerCount(g) : 0,
            entries: g.entries
          }))
        : [],
    canUndoMerge: room.mergeHistory.length > 0,
    roundPoints: previewRoundPoints || {}
  };

  if (forPlayerId) {
    base.myWords = room.submissions.get(forPlayerId) || [];
    base.mySubmitted = room.submittedIds.has(forPlayerId);
  }

  return base;
}

function broadcastRoom(room) {
  room.lastActivity = Date.now();
  for (const player of room.players.values()) {
    if (player.socketId && player.connected) {
      io.to(player.socketId).emit('room_state', serializeRoom(room, player.id));
    }
  }
}

function clearRoomTimer(room) {
  if (room.timerHandle) {
    clearTimeout(room.timerHandle);
    room.timerHandle = null;
  }
}

function startRound(room) {
  clearRoomTimer(room);
  room.currentRound += 1;
  room.phase = 'WRITING';
  room.promptWord = pickPromptWord(room);
  room.submissions = new Map();
  room.submittedIds = new Set();
  room.reviewGroups = [];
  room.mergeHistory = [];
  room.lastRoundPoints = {};
  room.roundEndsAt = Date.now() + room.settings.roundSeconds * 1000;

  room.timerHandle = setTimeout(() => {
    if (room.phase === 'WRITING') {
      moveToReview(room);
    }
  }, room.settings.roundSeconds * 1000 + 800);

  broadcastRoom(room);
}

function moveToReview(room) {
  clearRoomTimer(room);
  room.phase = 'REVIEW';
  room.roundEndsAt = null;
  room.reviewGroups = buildInitialGroups(room);
  room.mergeHistory = [];
  broadcastRoom(room);
}

function reassignHostIfNeeded(room) {
  const currentHost = room.players.get(room.hostId);
  if (currentHost && currentHost.connected) return;
  const nextConnected = Array.from(room.players.values()).find((p) => p.connected);
  if (nextConnected) {
    room.hostId = nextConnected.id;
  }
}

io.on('connection', (socket) => {
  let boundRoomCode = null;
  let boundPlayerId = null;

  socket.on('create_room', ({ playerName, playerId, settings }, cb = () => {}) => {
    const cleanName = String(playerName || '').trim().slice(0, 20);
    if (!cleanName) {
      return cb({ ok: false, error: 'Ingresá tu nombre para crear la sala.' });
    }

    const code = generateRoomCode();
    const pid = String(playerId || socket.id);
    const room = {
      code,
      phase: 'LOBBY',
      hostId: pid,
      settings: {
        totalRounds: Math.min(10, Math.max(1, Number(settings?.totalRounds) || 3)),
        roundSeconds: Math.min(180, Math.max(30, Number(settings?.roundSeconds) || 90)),
        wordsPerRound: Math.min(10, Math.max(4, Number(settings?.wordsPerRound) || 8)),
        category: settings?.category || 'all'
      },
      currentRound: 0,
      promptWord: null,
      roundEndsAt: null,
      usedPrompts: new Set(),
      players: new Map(),
      submissions: new Map(),
      submittedIds: new Set(),
      reviewGroups: [],
      mergeHistory: [],
      lastRoundPoints: {},
      timerHandle: null,
      lastActivity: Date.now()
    };

    room.players.set(pid, {
      id: pid,
      name: cleanName,
      score: 0,
      connected: true,
      socketId: socket.id
    });

    rooms.set(code, room);
    boundRoomCode = code;
    boundPlayerId = pid;
    socket.join(code);

    cb({ ok: true, code, playerId: pid });
    broadcastRoom(room);
  });

  socket.on('join_room', ({ roomCode, playerName, playerId }, cb = () => {}) => {
    const code = String(roomCode || '').trim().toUpperCase();
    const cleanName = String(playerName || '').trim().slice(0, 20);
    const pid = String(playerId || socket.id);

    const room = rooms.get(code);
    if (!room) {
      return cb({ ok: false, error: 'No encontramos ninguna sala con ese código.' });
    }

    const existing = room.players.get(pid);
    if (existing) {
      existing.connected = true;
      existing.socketId = socket.id;
      if (cleanName) existing.name = cleanName;
      boundRoomCode = code;
      boundPlayerId = pid;
      socket.join(code);
      reassignHostIfNeeded(room);
      cb({ ok: true, code, playerId: pid, reconnected: true });
      broadcastRoom(room);
      return;
    }

    if (!cleanName) {
      return cb({ ok: false, error: 'Ingresá tu nombre para sumarte.' });
    }

    if (room.players.size >= 16) {
      return cb({ ok: false, error: 'La sala alcanzó el límite de 16 jugadores.' });
    }

    room.players.set(pid, {
      id: pid,
      name: cleanName,
      score: 0,
      connected: true,
      socketId: socket.id
    });

    boundRoomCode = code;
    boundPlayerId = pid;
    socket.join(code);
    reassignHostIfNeeded(room);

    cb({ ok: true, code, playerId: pid, reconnected: false });
    broadcastRoom(room);
  });

  socket.on('update_settings', (newSettings = {}) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.hostId !== boundPlayerId || room.phase !== 'LOBBY') return;

    if (newSettings.totalRounds !== undefined) {
      room.settings.totalRounds = Math.min(10, Math.max(1, Number(newSettings.totalRounds) || 3));
    }
    if (newSettings.roundSeconds !== undefined) {
      room.settings.roundSeconds = Math.min(180, Math.max(30, Number(newSettings.roundSeconds) || 90));
    }
    if (newSettings.wordsPerRound !== undefined) {
      room.settings.wordsPerRound = Math.min(10, Math.max(4, Number(newSettings.wordsPerRound) || 8));
    }
    if (newSettings.category !== undefined) {
      room.settings.category = ['all', 'clasico', 'argentina', 'cultura'].includes(newSettings.category)
        ? newSettings.category
        : 'all';
    }
    broadcastRoom(room);
  });

  socket.on('start_game', (_, cb = () => {}) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.hostId !== boundPlayerId) return cb({ ok: false });
    const connectedPlayers = Array.from(room.players.values()).filter((p) => p.connected);
    if (connectedPlayers.length < 2) {
      return cb({ ok: false, error: 'Se necesitan al menos 2 jugadores conectados.' });
    }

    for (const player of room.players.values()) {
      player.score = 0;
    }
    room.currentRound = 0;
    startRound(room);
    cb({ ok: true });
  });

  socket.on('save_draft', ({ words }) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'WRITING' || !boundPlayerId) return;
    if (!Array.isArray(words)) return;
    const sanitized = words
      .slice(0, room.settings.wordsPerRound)
      .map((w) => String(w || '').trim().slice(0, 40));
    room.submissions.set(boundPlayerId, sanitized);
  });

  socket.on('submit_words', ({ words }, cb = () => {}) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'WRITING' || !boundPlayerId) return cb({ ok: false });
    if (!Array.isArray(words)) return cb({ ok: false });

    const sanitized = words
      .slice(0, room.settings.wordsPerRound)
      .map((w) => String(w || '').trim().slice(0, 40));

    room.submissions.set(boundPlayerId, sanitized);
    room.submittedIds.add(boundPlayerId);

    const connectedIds = Array.from(room.players.values())
      .filter((p) => p.connected)
      .map((p) => p.id);

    const allDone = connectedIds.length > 0 && connectedIds.every((id) => room.submittedIds.has(id));
    cb({ ok: true });

    if (allDone) {
      moveToReview(room);
    } else {
      broadcastRoom(room);
    }
  });

  socket.on('force_end_writing', () => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.hostId !== boundPlayerId || room.phase !== 'WRITING') return;
    moveToReview(room);
  });

  socket.on('merge_groups', ({ sourceGroupId, targetGroupId }) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.hostId !== boundPlayerId || room.phase !== 'REVIEW') return;
    if (!sourceGroupId || !targetGroupId || sourceGroupId === targetGroupId) return;

    const sourceIdx = room.reviewGroups.findIndex((g) => g.id === sourceGroupId);
    const targetIdx = room.reviewGroups.findIndex((g) => g.id === targetGroupId);
    if (sourceIdx === -1 || targetIdx === -1) return;

    // Guardar snapshot para deshacer
    room.mergeHistory.push(JSON.parse(JSON.stringify(room.reviewGroups)));

    const source = room.reviewGroups[sourceIdx];
    const target = room.reviewGroups[targetIdx];

    const merged = {
      id: target.id,
      displayWord:
        source.entries.length > target.entries.length
          ? `${source.displayWord} / ${target.displayWord}`
          : `${target.displayWord} / ${source.displayWord}`,
      normalizedKeys: [...new Set([...target.normalizedKeys, ...source.normalizedKeys])],
      entries: [...target.entries, ...source.entries]
    };

    room.reviewGroups = sortGroups(
      room.reviewGroups
        .filter((g) => g.id !== sourceGroupId && g.id !== targetGroupId)
        .concat(merged)
    );

    broadcastRoom(room);
  });

  socket.on('undo_merge', () => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.hostId !== boundPlayerId || room.phase !== 'REVIEW') return;
    if (room.mergeHistory.length === 0) return;

    room.reviewGroups = room.mergeHistory.pop();
    broadcastRoom(room);
  });

  socket.on('confirm_scores', () => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.hostId !== boundPlayerId || room.phase !== 'REVIEW') return;

    const roundPoints = computeRoundPoints(room);
    room.lastRoundPoints = roundPoints;

    for (const [pid, pts] of Object.entries(roundPoints)) {
      const player = room.players.get(pid);
      if (player) {
        player.score += pts;
      }
    }

    room.phase = room.currentRound >= room.settings.totalRounds ? 'FINISHED' : 'ROUND_RESULTS';
    broadcastRoom(room);
  });

  socket.on('next_round', () => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.hostId !== boundPlayerId || room.phase !== 'ROUND_RESULTS') return;
    startRound(room);
  });

  socket.on('play_again', () => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.hostId !== boundPlayerId) return;
    clearRoomTimer(room);
    for (const player of room.players.values()) {
      player.score = 0;
    }
    room.phase = 'LOBBY';
    room.currentRound = 0;
    room.promptWord = null;
    room.roundEndsAt = null;
    room.reviewGroups = [];
    room.mergeHistory = [];
    room.lastRoundPoints = {};
    broadcastRoom(room);
  });

  socket.on('leave_room', () => {
    if (!boundRoomCode || !boundPlayerId) return;
    const room = rooms.get(boundRoomCode);
    if (!room) return;
    room.players.delete(boundPlayerId);
    socket.leave(boundRoomCode);

    if (room.players.size === 0) {
      clearRoomTimer(room);
      rooms.delete(boundRoomCode);
    } else {
      reassignHostIfNeeded(room);
      broadcastRoom(room);
    }
    boundRoomCode = null;
    boundPlayerId = null;
  });

  socket.on('disconnect', () => {
    if (!boundRoomCode || !boundPlayerId) return;
    const room = rooms.get(boundRoomCode);
    if (!room) return;
    const player = room.players.get(boundPlayerId);
    if (player && player.socketId === socket.id) {
      player.connected = false;
      reassignHostIfNeeded(room);
      broadcastRoom(room);
    }
  });
});

// Limpieza periódica de salas inactivas
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    const anyConnected = Array.from(room.players.values()).some((p) => p.connected);
    if ((!anyConnected && now - room.lastActivity > 15 * 60 * 1000) || now - room.lastActivity > ROOM_TTL_MS) {
      clearRoomTimer(room);
      rooms.delete(code);
    }
  }
}, 5 * 60 * 1000);

server.listen(PORT, () => {
  console.log(`Unánimo Online corriendo en http://localhost:${PORT}`);
});
