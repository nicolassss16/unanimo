const socket = io();

const STORAGE_PLAYER_ID = 'unanimo_player_id';
const STORAGE_PLAYER_NAME = 'unanimo_player_name';
const STORAGE_ROOM_CODE = 'unanimo_room_code';

function getOrCreatePlayerId() {
  let id = localStorage.getItem(STORAGE_PLAYER_ID);
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : `p_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
    localStorage.setItem(STORAGE_PLAYER_ID, id);
  }
  return id;
}

const myPlayerId = getOrCreatePlayerId();
let roomState = null;
let selectedGroupId = null;
let timerInterval = null;
let serverOffsetMs = 0;
let lastRenderedWritingKey = null;
let draftDebounce = null;

// Referencias DOM
const views = {
  HOME: document.getElementById('viewHome'),
  LOBBY: document.getElementById('viewLobby'),
  WRITING: document.getElementById('viewWriting'),
  REVIEW: document.getElementById('viewReview'),
  RESULTS: document.getElementById('viewResults')
};

const toastEl = document.getElementById('toast');
const roomHeaderPill = document.getElementById('roomHeaderPill');
const headerRoomCode = document.getElementById('headerRoomCode');
const inputPlayerName = document.getElementById('inputPlayerName');
const inputRoomCode = document.getElementById('inputRoomCode');

const lobbyRoomCode = document.getElementById('lobbyRoomCode');
const lobbyPlayerCount = document.getElementById('lobbyPlayerCount');
const lobbyPlayerList = document.getElementById('lobbyPlayerList');
const settingCategory = document.getElementById('settingCategory');
const settingRounds = document.getElementById('settingRounds');
const settingSeconds = document.getElementById('settingSeconds');
const settingWords = document.getElementById('settingWords');
const lobbySettingsHint = document.getElementById('lobbySettingsHint');
const btnStartGame = document.getElementById('btnStartGame');
const waitingHostMsg = document.getElementById('waitingHostMsg');

const writingRoundBadge = document.getElementById('writingRoundBadge');
const writingSubmittedBadge = document.getElementById('writingSubmittedBadge');
const writingPromptWord = document.getElementById('writingPromptWord');
const timerBarFill = document.getElementById('timerBarFill');
const timerText = document.getElementById('timerText');
const wordsInputsContainer = document.getElementById('wordsInputsContainer');
const btnSubmitWords = document.getElementById('btnSubmitWords');
const btnForceEnd = document.getElementById('btnForceEnd');
const submittedNotice = document.getElementById('submittedNotice');

const reviewRoundMeta = document.getElementById('reviewRoundMeta');
const reviewPromptWord = document.getElementById('reviewPromptWord');
const hostMergeControls = document.getElementById('hostMergeControls');
const btnUndoMerge = document.getElementById('btnUndoMerge');
const btnConfirmScores = document.getElementById('btnConfirmScores');
const reviewInstructions = document.getElementById('reviewInstructions');
const reviewGroupsContainer = document.getElementById('reviewGroupsContainer');

const resultsEyebrow = document.getElementById('resultsEyebrow');
const resultsTitle = document.getElementById('resultsTitle');
const podiumContainer = document.getElementById('podiumContainer');
const scoreboardList = document.getElementById('scoreboardList');
const btnNextRound = document.getElementById('btnNextRound');
const btnPlayAgain = document.getElementById('btnPlayAgain');
const resultsWaitMsg = document.getElementById('resultsWaitMsg');

let toastTimer = null;
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2800);
}

function showView(name) {
  Object.entries(views).forEach(([key, el]) => {
    el.classList.toggle('hidden', key !== name);
  });
  roomHeaderPill.classList.toggle('hidden', name === 'HOME');
}

function isHost() {
  return Boolean(roomState && roomState.hostId === myPlayerId);
}

function collectInputWords() {
  return Array.from(wordsInputsContainer.querySelectorAll('input')).map((inp) => inp.value.trim());
}

function scheduleDraftSave() {
  clearTimeout(draftDebounce);
  draftDebounce = setTimeout(() => {
    if (roomState && roomState.phase === 'WRITING' && !roomState.mySubmitted) {
      socket.emit('save_draft', { words: collectInputWords() });
    }
  }, 350);
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function startTimerLoop() {
  stopTimer();
  if (!roomState || !roomState.roundEndsAt) return;

  const totalMs = roomState.settings.roundSeconds * 1000;
  const tick = () => {
    const nowServer = Date.now() + serverOffsetMs;
    const remainingMs = Math.max(0, roomState.roundEndsAt - nowServer);
    const secs = Math.ceil(remainingMs / 1000);
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(secs % 60).padStart(2, '0');
    timerText.textContent = `${mm}:${ss}`;

    const pct = Math.max(0, Math.min(100, (remainingMs / totalMs) * 100));
    timerBarFill.style.width = `${pct}%`;
    timerBarFill.classList.toggle('danger', secs <= 15);

    if (remainingMs <= 0) {
      stopTimer();
      if (roomState.phase === 'WRITING' && !roomState.mySubmitted) {
        socket.emit('submit_words', { words: collectInputWords() });
      }
    }
  };

  tick();
  timerInterval = setInterval(tick, 250);
}

function renderLobby() {
  showView('LOBBY');
  stopTimer();
  headerRoomCode.textContent = roomState.code;
  lobbyRoomCode.textContent = roomState.code;
  lobbyPlayerCount.textContent = String(roomState.players.length);

  lobbyPlayerList.innerHTML = '';
  roomState.players.forEach((p) => {
    const li = document.createElement('li');
    li.className = 'player-item';
    li.innerHTML = `
      <span>${escapeHtml(p.name)}${p.id === myPlayerId ? ' (vos)' : ''}</span>
      <span class="player-badges">
        ${p.isHost ? '<span class="badge badge-host">Anfitrión</span>' : ''}
        ${!p.connected ? '<span class="badge badge-offline">Desconectado</span>' : ''}
      </span>
    `;
    lobbyPlayerList.appendChild(li);
  });

  settingCategory.value = roomState.settings.category;
  settingRounds.value = String(roomState.settings.totalRounds);
  settingSeconds.value = String(roomState.settings.roundSeconds);
  settingWords.value = String(roomState.settings.wordsPerRound);

  const host = isHost();
  [settingCategory, settingRounds, settingSeconds, settingWords].forEach((el) => {
    el.disabled = !host;
  });

  lobbySettingsHint.textContent = host
    ? 'Sos el anfitrión: podés ajustar la partida y arrancarla cuando estén todos.'
    : 'Solo el anfitrión puede cambiar la configuración.';

  btnStartGame.classList.toggle('hidden', !host);
  waitingHostMsg.classList.toggle('hidden', host);
}

function renderWriting() {
  showView('WRITING');
  headerRoomCode.textContent = roomState.code;
  writingRoundBadge.textContent = `Ronda ${roomState.currentRound} / ${roomState.settings.totalRounds}`;
  writingSubmittedBadge.textContent = `${roomState.submittedCount} / ${roomState.connectedCount} listos`;
  writingPromptWord.textContent = roomState.promptWord || '';

  const writingKey = `${roomState.code}_${roomState.currentRound}_${roomState.settings.wordsPerRound}`;
  if (lastRenderedWritingKey !== writingKey) {
    lastRenderedWritingKey = writingKey;
    wordsInputsContainer.innerHTML = '';
    const count = roomState.settings.wordsPerRound;
    const saved = roomState.myWords || [];

    for (let i = 0; i < count; i++) {
      const wrap = document.createElement('div');
      wrap.className = 'word-input-wrap';

      const num = document.createElement('span');
      num.className = 'word-num';
      num.textContent = `${i + 1}.`;

      const inp = document.createElement('input');
      inp.type = 'text';
      inp.maxLength = 40;
      inp.placeholder = `Palabra ${i + 1}`;
      inp.value = saved[i] || '';
      inp.addEventListener('input', scheduleDraftSave);
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const allInputs = wordsInputsContainer.querySelectorAll('input');
          if (i + 1 < allInputs.length) {
            allInputs[i + 1].focus();
          }
        }
      });

      wrap.appendChild(num);
      wrap.appendChild(inp);
      wordsInputsContainer.appendChild(wrap);
    }

    const firstInput = wordsInputsContainer.querySelector('input');
    if (firstInput && !roomState.mySubmitted) firstInput.focus();
  }

  const submitted = Boolean(roomState.mySubmitted);
  wordsInputsContainer.querySelectorAll('input').forEach((inp) => {
    inp.disabled = submitted;
  });
  btnSubmitWords.classList.toggle('hidden', submitted);
  submittedNotice.classList.toggle('hidden', !submitted);
  btnForceEnd.classList.toggle('hidden', !isHost());

  startTimerLoop();
}

function renderReview() {
  showView('REVIEW');
  stopTimer();
  headerRoomCode.textContent = roomState.code;
  reviewRoundMeta.textContent = `Ronda ${roomState.currentRound} / ${roomState.settings.totalRounds} — Revisión`;
  reviewPromptWord.textContent = roomState.promptWord || '';

  const host = isHost();
  hostMergeControls.classList.toggle('hidden', !host);
  btnUndoMerge.disabled = !roomState.canUndoMerge;

  if (host) {
    reviewInstructions.textContent = selectedGroupId
      ? 'Ahora tocá otra tarjeta para fusionarlas (o tocá la misma para cancelar).'
      : 'Tocá dos tarjetas para unir sinónimos, plurales o errores de tipeo antes de confirmar los puntajes.';
  } else {
    reviewInstructions.textContent =
      'El anfitrión está revisando si corresponde unir palabras parecidas antes de cerrar la ronda.';
  }

  if (selectedGroupId && !roomState.reviewGroups.some((g) => g.id === selectedGroupId)) {
    selectedGroupId = null;
  }

  reviewGroupsContainer.innerHTML = '';
  if (roomState.reviewGroups.length === 0) {
    reviewGroupsContainer.innerHTML = '<p class="muted">Nadie envió palabras en esta ronda.</p>';
    return;
  }

  roomState.reviewGroups.forEach((group) => {
    const card = document.createElement('div');
    card.className = 'group-card';
    if (group.pointsEach > 0) card.classList.add('scoring');
    if (host) card.classList.add('clickable');
    if (selectedGroupId === group.id) card.classList.add('selected');

    const entriesHtml = group.entries
      .map((e) => `<span class="entry-tag">${escapeHtml(e.playerName)}: ${escapeHtml(e.originalWord)}</span>`)
      .join('');

    card.innerHTML = `
      <div class="group-top">
        <span class="group-word">${escapeHtml(group.displayWord)}</span>
        <span class="points-chip ${group.pointsEach > 0 ? 'positive' : 'zero'}">
          ${group.pointsEach > 0 ? `+${group.pointsEach} pts` : '0 pts'}
        </span>
      </div>
      <div class="group-entries">${entriesHtml}</div>
    `;

    if (host) {
      card.addEventListener('click', () => {
        if (!selectedGroupId) {
          selectedGroupId = group.id;
          renderReview();
        } else if (selectedGroupId === group.id) {
          selectedGroupId = null;
          renderReview();
        } else {
          const src = selectedGroupId;
          selectedGroupId = null;
          socket.emit('merge_groups', { sourceGroupId: src, targetGroupId: group.id });
        }
      });
    }

    reviewGroupsContainer.appendChild(card);
  });
}

function renderResults() {
  showView('RESULTS');
  stopTimer();
  headerRoomCode.textContent = roomState.code;

  const isFinal = roomState.phase === 'FINISHED';
  resultsEyebrow.textContent = isFinal
    ? 'Partida terminada'
    : `Fin de la ronda ${roomState.currentRound} de ${roomState.settings.totalRounds}`;
  resultsTitle.textContent = isFinal ? 'Podio final' : 'Tabla de posiciones';

  podiumContainer.classList.toggle('hidden', !isFinal);
  if (isFinal) {
    const top3 = roomState.players.slice(0, 3);
    const medals = ['🥇', '🥈', '🥉'];
    const order = top3.length >= 2 ? [top3[1], top3[0], top3[2]].filter(Boolean) : top3;
    podiumContainer.innerHTML = order
      .map((p) => {
        const rankIdx = top3.findIndex((x) => x.id === p.id);
        return `
          <div class="podium-slot ${rankIdx === 0 ? 'first' : ''}">
            <div class="podium-rank">${medals[rankIdx] || ''}</div>
            <div class="podium-name">${escapeHtml(p.name)}</div>
            <div class="podium-score">${p.score} pts</div>
          </div>
        `;
      })
      .join('');
  }

  scoreboardList.innerHTML = roomState.players
    .map((p, idx) => {
      const delta = roomState.roundPoints?.[p.id] || 0;
      return `
        <div class="score-row">
          <div class="score-row-left">
            <span class="score-rank">${idx + 1}</span>
            <span>${escapeHtml(p.name)}${p.id === myPlayerId ? ' (vos)' : ''}</span>
          </div>
          <div>
            ${delta > 0 ? `<span class="score-delta">+${delta}</span>` : ''}
            <span class="score-total">${p.score} pts</span>
          </div>
        </div>
      `;
    })
    .join('');

  const host = isHost();
  btnNextRound.classList.toggle('hidden', !host || isFinal);
  btnPlayAgain.classList.toggle('hidden', !host || !isFinal);
  resultsWaitMsg.classList.toggle('hidden', host);
}

function renderState() {
  if (!roomState) {
    showView('HOME');
    return;
  }

  if (roomState.phase === 'LOBBY') {
    selectedGroupId = null;
    lastRenderedWritingKey = null;
    renderLobby();
  } else if (roomState.phase === 'WRITING') {
    selectedGroupId = null;
    renderWriting();
  } else if (roomState.phase === 'REVIEW') {
    renderReview();
  } else if (roomState.phase === 'ROUND_RESULTS' || roomState.phase === 'FINISHED') {
    selectedGroupId = null;
    renderResults();
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Eventos de UI
document.getElementById('btnCreateRoom').addEventListener('click', () => {
  const playerName = inputPlayerName.value.trim();
  if (!playerName) return showToast('Escribí tu apodo primero.');
  localStorage.setItem(STORAGE_PLAYER_NAME, playerName);

  socket.emit('create_room', { playerName, playerId: myPlayerId }, (res) => {
    if (!res?.ok) return showToast(res?.error || 'No se pudo crear la sala.');
    localStorage.setItem(STORAGE_ROOM_CODE, res.code);
    updateUrlRoomCode(res.code);
  });
});

document.getElementById('btnJoinRoom').addEventListener('click', () => {
  const playerName = inputPlayerName.value.trim();
  const roomCode = inputRoomCode.value.trim().toUpperCase();
  if (!playerName) return showToast('Escribí tu apodo primero.');
  if (roomCode.length < 4) return showToast('Ingresá un código de 4 caracteres.');
  localStorage.setItem(STORAGE_PLAYER_NAME, playerName);

  socket.emit('join_room', { roomCode, playerName, playerId: myPlayerId }, (res) => {
    if (!res?.ok) return showToast(res?.error || 'No se pudo entrar a la sala.');
    localStorage.setItem(STORAGE_ROOM_CODE, res.code);
    updateUrlRoomCode(res.code);
  });
});

document.getElementById('btnCopyLink').addEventListener('click', async () => {
  if (!roomState) return;
  const shareUrl = `${window.location.origin}/?sala=${roomState.code}`;
  try {
    await navigator.clipboard.writeText(shareUrl);
    showToast('¡Link copiado! Compartilo con tus amigos.');
  } catch {
    showToast(`Código de sala: ${roomState.code}`);
  }
});

[settingCategory, settingRounds, settingSeconds, settingWords].forEach((el) => {
  el.addEventListener('change', () => {
    if (!isHost()) return;
    socket.emit('update_settings', {
      category: settingCategory.value,
      totalRounds: Number(settingRounds.value),
      roundSeconds: Number(settingSeconds.value),
      wordsPerRound: Number(settingWords.value)
    });
  });
});

btnStartGame.addEventListener('click', () => {
  socket.emit('start_game', {}, (res) => {
    if (!res?.ok && res?.error) showToast(res.error);
  });
});

btnSubmitWords.addEventListener('click', () => {
  socket.emit('submit_words', { words: collectInputWords() }, (res) => {
    if (res?.ok) showToast('Palabras enviadas.');
  });
});

btnForceEnd.addEventListener('click', () => {
  socket.emit('force_end_writing');
});

btnUndoMerge.addEventListener('click', () => {
  selectedGroupId = null;
  socket.emit('undo_merge');
});

btnConfirmScores.addEventListener('click', () => {
  socket.emit('confirm_scores');
});

btnNextRound.addEventListener('click', () => {
  socket.emit('next_round');
});

btnPlayAgain.addEventListener('click', () => {
  socket.emit('play_again');
});

document.getElementById('btnLeaveRoom').addEventListener('click', () => {
  socket.emit('leave_room');
  localStorage.removeItem(STORAGE_ROOM_CODE);
  roomState = null;
  selectedGroupId = null;
  lastRenderedWritingKey = null;
  stopTimer();
  updateUrlRoomCode('');
  showView('HOME');
});

function updateUrlRoomCode(code) {
  const url = new URL(window.location.href);
  if (code) {
    url.searchParams.set('sala', code);
  } else {
    url.searchParams.delete('sala');
  }
  window.history.replaceState({}, '', url.toString());
}

// Eventos Socket.IO
socket.on('room_state', (state) => {
  serverOffsetMs = state.serverNow - Date.now();
  roomState = state;
  renderState();
});

socket.on('connect', () => {
  const savedCode = localStorage.getItem(STORAGE_ROOM_CODE);
  const savedName = localStorage.getItem(STORAGE_PLAYER_NAME);
  if (savedCode && savedName) {
    socket.emit(
      'join_room',
      { roomCode: savedCode, playerName: savedName, playerId: myPlayerId },
      (res) => {
        if (!res?.ok) {
          localStorage.removeItem(STORAGE_ROOM_CODE);
        }
      }
    );
  }
});

// Inicialización al cargar
(function init() {
  const savedName = localStorage.getItem(STORAGE_PLAYER_NAME);
  if (savedName) inputPlayerName.value = savedName;

  const params = new URLSearchParams(window.location.search);
  const urlRoom = params.get('sala');
  if (urlRoom) {
    inputRoomCode.value = urlRoom.toUpperCase().slice(0, 4);
  }
})();
