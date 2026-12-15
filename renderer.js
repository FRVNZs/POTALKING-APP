// ========== 1. БИБЛИОТЕКИ ==========
const { ipcRenderer } = require('electron');
const io = require('socket.io-client');
const SimplePeer = require('simple-peer');

// ========== 2. СОСТОЯНИЕ ==========
const SERVER_URL = 'https://potalking-app-production.up.railway.app';

let settings = ipcRenderer.sendSync('settings-get');
let socket = null;
let localStream = null;
let peers = {};
let currentRoom = null;
let currentGroup = null;
let roomGroups = [];
let roomUsers = [];
let history = {}; // group -> [messages]
let dmPeer = null;
let dmNick = '';
let dmHistory = {}; // peerId -> [messages]
let isMuted = true;
let enteredChat = false;
let pendingBind = null;
let peerState = {}; // userId -> iceConnectionState
let relayActive = false;
let relayCtx = null;
let relayProc = null;
let relayGain = null;
let relayPlayCtx = null;
let relayNext = {};
let knownUserIds = new Set();
let vadCtx = null;
let vadAnalyser = null;
let vadBuf = null;
let vadRunning = false;

// микрофон-тест
let monitorAudio = null;
let audioCtx = null;
let analyser = null;
let meterRAF = null;

// ========== 3. DOM ==========
const $ = (id) => document.getElementById(id);
const loginScreen = $('login-screen');
const chatScreen = $('chat-screen');
const nickInput = $('nick-input');
const nickAvatar = $('nick-avatar');
const roomIdInput = $('room-id');
const savedRoomsEl = $('saved-rooms');
const roomTitle = $('room-title');
const saveRoomBtn = $('save-room-btn');
const groupChips = $('group-chips');
const newGroupWrap = $('new-group-wrap');
const newGroupInput = $('new-group-input');
const usersList = $('users-list');
const usersCount = $('users-count');
const chatHeadTitle = $('chat-head-title');
const dmBack = $('dm-back');
const chatLog = $('chat-log');
const chatInput = $('chat-input');
const chatFile = $('chat-file');
const micStatusText = $('mic-status-text');
const muteBtn = $('mute-btn');
const muteIcon = $('mute-icon');
const modeChip = $('mode-chip');
const hotkeyHint = $('hotkey-hint');
const settingsModal = $('settings-modal');
const hotkeyInput = $('hotkey-input');
const themeSelect = $('theme-select');
const modeSelect = $('mode-select');
const relaySelect = $('relay-select');
const micSelect = $('mic-select');
const micTestBtn = $('mic-test-btn');
const micMeterFill = $('mic-meter-fill');
const dialogModal = $('dialog-modal');
const dialogTitle = $('dialog-title');
const dialogText = $('dialog-text');
const dialogInput = $('dialog-input');
const dialogOk = $('dialog-ok');
const dialogCancel = $('dialog-cancel');
const toastEl = $('toast');
const lightbox = $('lightbox');
const lightboxImg = $('lightbox-img');

// ========== 4. ТЕМА / НАСТРОЙКИ ==========
function applyTheme() {
  const t = settings.theme;
  document.documentElement.dataset.theme = (t === 'dark' || t === 'hitech' || t === 'stone') ? t : 'light';
}

function persist(patch) {
  settings = ipcRenderer.sendSync('settings-set', patch);
}

function hotkeyLabel() {
  return (settings.hotkey && settings.hotkey.label) || 'B';
}

function refreshHotkeyUI() {
  const label = hotkeyLabel();
  if (hotkeyHint) {
    hotkeyHint.innerHTML = settings.mode === 'ptt'
      ? `Зажми <kbd id="hotkey-display">${label}</kbd>, чтобы говорить (рация)`
      : `Нажми <kbd id="hotkey-display">${label}</kbd>, чтобы включить/выключить микрофон`;
  }
  updateMicStatus();
}

// ========== 5. ДИАЛОГИ / ТОСТЫ (вместо нативных alert/confirm) ==========
let dialogResolve = null;

function showDialog(opts) {
  return new Promise((resolve) => {
    dialogResolve = resolve;
    dialogTitle.textContent = opts.title || '';
    dialogText.textContent = opts.text || '';
    dialogText.classList.toggle('hidden', !opts.text);
    if (opts.input) {
      dialogInput.classList.remove('hidden');
      dialogInput.value = opts.value || '';
      dialogInput.placeholder = opts.placeholder || '';
    } else {
      dialogInput.classList.add('hidden');
    }
    dialogOk.textContent = opts.okLabel || 'Ок';
    dialogCancel.textContent = opts.cancelLabel || 'Отмена';
    dialogModal.classList.remove('hidden');
    if (opts.input) setTimeout(() => dialogInput.focus(), 50);
  });
}

function closeDialog(value) {
  dialogModal.classList.add('hidden');
  const r = dialogResolve;
  dialogResolve = null;
  if (r) r(value);
}

dialogOk.addEventListener('click', () => {
  closeDialog(dialogInput.classList.contains('hidden') ? true : dialogInput.value.trim());
});
dialogCancel.addEventListener('click', () => closeDialog(null));
dialogInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') closeDialog(dialogInput.value.trim());
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !dialogModal.classList.contains('hidden')) closeDialog(null);
});

let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
}

// ========== 6. МИКРОФОН ==========
async function initMic(deviceId) {
  const constraints = {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    },
    video: false
  };
  if (deviceId) constraints.audio.deviceId = { ideal: deviceId };
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const old = localStream;
  localStream = stream;
  if (old) {
    const oldTrack = old.getAudioTracks()[0];
    const newTrack = stream.getAudioTracks()[0];
    Object.values(peers).forEach((peer) => {
      try { peer.replaceTrack(oldTrack, newTrack, stream); } catch (e) { /* peer уже закрыт */ }
    });
    old.getTracks().forEach((t) => t.stop());
  } else {
    // микрофон дозрел уже после входа в комнату — добавляем трек живым пирам
    const newTrack = stream.getAudioTracks()[0];
    Object.values(peers).forEach((peer) => {
      try { peer.addTrack(newTrack, stream); } catch (e) { /* peer уже закрыт */ }
    });
  }
  applyMicState();
  if (monitorAudio) monitorAudio.srcObject = stream;
  if (relayActive) { stopRelayCapture(); startRelayCapture(); }
  setupVad();
}

// подсветка зелёной зоны, когда голос реально передаётся
function setupVad() {
  if (!localStream) return;
  if (vadCtx) vadCtx.close().catch(() => {});
  vadCtx = new AudioContext();
  const src = vadCtx.createMediaStreamSource(localStream);
  vadAnalyser = vadCtx.createAnalyser();
  vadAnalyser.fftSize = 512;
  src.connect(vadAnalyser);
  vadBuf = new Uint8Array(vadAnalyser.fftSize);
  if (vadRunning) return;
  vadRunning = true;
  const loop = () => {
    if (!vadAnalyser) return;
    vadAnalyser.getByteTimeDomainData(vadBuf);
    let peak = 0;
    for (let i = 0; i < vadBuf.length; i++) peak = Math.max(peak, Math.abs(vadBuf[i] - 128));
    if (micStatusText) micStatusText.classList.toggle('speaking', !isMuted && peak > 8);
    requestAnimationFrame(loop);
  };
  loop();
}

function applyMicState() {
  if (localStream) {
    localStream.getAudioTracks().forEach((track) => { track.enabled = !isMuted; });
  }
  updateMicStatus();
}

function setMuted(m) {
  isMuted = m;
  applyMicState();
}

function toggleMute() {
  setMuted(!isMuted);
}

function micClick() {
  if (settings.mode === 'ptt') return; // в рации работает зажатие
  toggleMute();
}

function updateMicStatus() {
  if (micStatusText) {
    micStatusText.textContent = isMuted ? 'Микрофон выключен' : 'Микрофон включен!';
    micStatusText.classList.toggle('on', !isMuted);
    micStatusText.classList.toggle('off', isMuted);
  }
  if (muteIcon) muteIcon.src = isMuted ? 'assets/micOFF.png' : 'assets/micON.png';
  if (muteBtn) {
    muteBtn.title = isMuted ? 'Включить микрофон' : 'Выключить микрофон';
    muteBtn.classList.toggle('live', !isMuted);
  }
  if (modeChip) modeChip.textContent = settings.mode === 'ptt' ? 'Режим: рация' : 'Режим: постоянный';
}

function toggleMode() {
  persist({ mode: settings.mode === 'ptt' ? 'toggle' : 'ptt' });
  if (settings.mode === 'ptt') setMuted(true);
  if (modeSelect) modeSelect.value = settings.mode;
  refreshHotkeyUI();
}

// ========== 7. ПРОВЕРКА МИКРОФОНА ==========
function stopMicTest() {
  if (meterRAF) cancelAnimationFrame(meterRAF);
  meterRAF = null;
  if (monitorAudio) {
    monitorAudio.pause();
    monitorAudio.srcObject = null;
    monitorAudio = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
    analyser = null;
  }
  if (micMeterFill) micMeterFill.style.width = '0%';
  if (micTestBtn) micTestBtn.textContent = 'Проверить микрофон';
}

function toggleMicTest() {
  if (monitorAudio) { stopMicTest(); return; }
  if (!localStream) { toast('Микрофон недоступен'); return; }
  monitorAudio = new Audio();
  monitorAudio.srcObject = localStream;
  monitorAudio.play().catch((e) => console.log('monitor play:', e));
  audioCtx = new AudioContext();
  const src = audioCtx.createMediaStreamSource(localStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  src.connect(analyser);
  const buf = new Uint8Array(analyser.fftSize);
  const tick = () => {
    if (!analyser) return;
    analyser.getByteTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i] - 128));
    if (micMeterFill) micMeterFill.style.width = Math.min(100, (peak / 128) * 100 * 1.6) + '%';
    meterRAF = requestAnimationFrame(tick);
  };
  tick();
  if (micTestBtn) micTestBtn.textContent = 'Остановить проверку';
}

async function refreshMicDevices() {
  if (!micSelect) return;
  const devices = await navigator.mediaDevices.enumerateDevices();
  const inputs = devices.filter((d) => d.kind === 'audioinput');
  micSelect.innerHTML = '';
  inputs.forEach((d, i) => {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `Микрофон ${i + 1}`;
    micSelect.appendChild(opt);
  });
  if (settings.micDeviceId) micSelect.value = settings.micDeviceId;
}

async function changeMicDevice() {
  const deviceId = micSelect.value;
  persist({ micDeviceId: deviceId });
  try {
    await initMic(deviceId);
  } catch (e) {
    toast('Не удалось переключить микрофон: ' + e.message);
  }
}

// ========== 8. АВАТАР STEAM ==========
function renderNickAvatar() {
  if (!nickAvatar) return;
  if (settings.avatarUrl) {
    nickAvatar.src = settings.avatarUrl;
    nickAvatar.classList.remove('hidden');
  } else {
    nickAvatar.classList.add('hidden');
  }
}

async function pickAvatar() {
  const url = await showDialog({
    title: 'Аватар из Steam',
    text: 'Вставь ссылку на свой публичный профиль Steam.',
    input: true,
    placeholder: 'https://steamcommunity.com/id/…',
    okLabel: 'Подтянуть'
  });
  if (!url) return;
  const res = ipcRenderer.sendSync('steam-avatar', url);
  if (res && res.url) {
    persist({ avatarUrl: res.url });
    renderNickAvatar();
    toast('Аватар обновлён');
  } else {
    toast((res && res.error) || 'Не удалось получить аватар');
  }
}

// ========== 9. ЭКРАНЫ И АНИМАЦИИ ==========
function switchScreen(fromEl, toEl) {
  fromEl.classList.add('screen-leave');
  toEl.classList.remove('hidden');
  toEl.classList.add('screen-enter');
  requestAnimationFrame(() => requestAnimationFrame(() => {
    toEl.classList.remove('screen-enter');
  }));
  setTimeout(() => {
    fromEl.classList.add('hidden');
    fromEl.classList.remove('screen-leave');
  }, 400);
}

// ========== 10. СОХРАНЁННЫЕ КОМНАТЫ ==========
function renderSavedRooms() {
  if (!savedRoomsEl) return;
  const ids = Object.keys(settings.savedRooms || {});
  savedRoomsEl.innerHTML = '';
  if (!ids.length) {
    savedRoomsEl.classList.add('hidden');
    return;
  }
  savedRoomsEl.classList.remove('hidden');
  const title = document.createElement('div');
  title.className = 'saved-rooms-title';
  title.textContent = 'Сохранённые комнаты';
  savedRoomsEl.appendChild(title);
  ids.forEach((id) => {
    const room = settings.savedRooms[id];
    const card = document.createElement('button');
    card.className = 'saved-room';
    card.onclick = () => joinSavedRoom(id);
    const name = document.createElement('strong');
    name.textContent = id;
    const meta = document.createElement('span');
    meta.textContent = (room.groups || []).join(' · ') || 'Общая';
    card.appendChild(name);
    card.appendChild(meta);
    savedRoomsEl.appendChild(card);
  });
}

function joinSavedRoom(id) {
  if (roomIdInput) roomIdInput.value = id;
  joinRoom(id);
}

function toggleSaveRoom() {
  if (!currentRoom) return;
  const saved = Object.assign({}, settings.savedRooms || {});
  if (saved[currentRoom]) {
    delete saved[currentRoom];
  } else {
    saved[currentRoom] = {
      groups: roomGroups.slice(),
      history: history,
      lastGroup: currentGroup
    };
  }
  persist({ savedRooms: saved });
  updateSaveBtn();
  renderSavedRooms();
}

function updateSaveBtn() {
  if (!saveRoomBtn) return;
  saveRoomBtn.classList.toggle('hidden', !currentRoom);
  const isSaved = !!(settings.savedRooms || {})[currentRoom];
  saveRoomBtn.textContent = isSaved ? '★' : '☆';
  saveRoomBtn.title = isSaved ? 'Комната сохранена (убрать из сохранённых)' : 'Сохранить комнату';
  saveRoomBtn.classList.toggle('saved', isSaved);
}

function persistHistory() {
  if (!currentRoom || !(settings.savedRooms || {})[currentRoom]) return;
  // картинки храним только в последних 10 сообщениях группы, чтобы settings.json не раздувался
  const slim = {};
  Object.keys(history).forEach((g) => {
    const msgs = history[g];
    slim[g] = msgs.map((m, i) => (i >= msgs.length - 10 ? m : Object.assign({}, m, { image: null })));
  });
  const saved = Object.assign({}, settings.savedRooms);
  saved[currentRoom] = Object.assign({}, saved[currentRoom], {
    history: slim,
    groups: roomGroups.slice(),
    lastGroup: currentGroup
  });
  persist({ savedRooms: saved });
}

// ========== 11. КОМНАТА / ГРУППЫ / ЧАТ / ЛС ==========
function createRoom() {
  const roomId = 'room-' + Math.random().toString(36).substring(2, 8);
  if (roomIdInput) roomIdInput.value = roomId;
  joinRoom(roomId);
}

function joinRoom(roomId) {
  const nick = (nickInput ? nickInput.value : '').trim();
  if (!nick) { toast('Укажи ник — друзья должны понимать, кто говорит'); nickInput.focus(); return; }
  if (!roomId) roomId = roomIdInput ? roomIdInput.value.trim() : '';
  if (!roomId) { toast('Введите название комнаты!'); return; }

  persist({ nick });
  currentRoom = roomId;
  enteredChat = false;
  dmPeer = null;
  knownUserIds = new Set();
  const saved = (settings.savedRooms || {})[roomId];
  history = saved && saved.history ? JSON.parse(JSON.stringify(saved.history)) : {};
  currentGroup = (saved && saved.lastGroup) || 'Общая';

  if (socket) socket.disconnect();
  socket = io(SERVER_URL, { reconnectionAttempts: 10, timeout: 20000 });

  socket.on('connect', () => {
    socket.emit('join-room', { roomId, nick, group: currentGroup, avatar: settings.avatarUrl || null });
    if (saved && saved.groups && saved.groups.length) {
      socket.emit('sync-groups', { groups: saved.groups });
    }
  });

  socket.on('room-state', (state) => {
    const prevGroup = currentGroup;
    const ids = new Set(state.users.map((u) => u.id));
    if (enteredChat) {
      state.users.forEach((u) => {
        if (u.id !== socket.id && !knownUserIds.has(u.id)) soundJoin();
      });
    }
    knownUserIds = ids;
    roomUsers = state.users;
    roomGroups = state.groups;
    if (!roomGroups.includes(currentGroup)) currentGroup = roomGroups[0];
    renderGroups();
    renderUsers();
    reconcilePeers();
    if (enteredChat && prevGroup !== currentGroup) renderChat();
    if (!enteredChat) {
      enteredChat = true;
      if (roomTitle) roomTitle.textContent = currentRoom;
      updateSaveBtn();
      renderChatHead();
      renderChat();
      switchScreen(loginScreen, chatScreen);
      if (settings.relay === 'always') enableRelay('Звук идёт через сервер');
    }
  });

  socket.on('room-renamed', (data) => {
    const saved = Object.assign({}, settings.savedRooms || {});
    if (saved[data.oldId]) {
      saved[data.newId] = saved[data.oldId];
      delete saved[data.oldId];
      persist({ savedRooms: saved });
    }
    currentRoom = data.newId;
    if (roomTitle) roomTitle.textContent = data.newId;
    if (socket) {
      socket.emit('join-room', {
        roomId: data.newId,
        nick: (nickInput ? nickInput.value : '').trim() || settings.nick,
        group: currentGroup,
        avatar: settings.avatarUrl || null
      });
    }
    toast('Комната переименована: ' + data.newId);
  });

  socket.on('group-renamed', (data) => {
    if (history[data.oldName]) {
      history[data.newName] = history[data.oldName];
      delete history[data.oldName];
    }
    if (currentGroup === data.oldName) currentGroup = data.newName;
    persistHistory();
    renderChatHead();
    renderChat();
    toast('Группа переименована: ' + data.newName);
  });

  socket.on('chat', (msg) => {
    if (!history[msg.group]) history[msg.group] = [];
    history[msg.group].push(msg);
    if (history[msg.group].length > 200) history[msg.group].shift();
    persistHistory();
    if (!dmPeer && msg.group === currentGroup) appendChatMessage(msg, true);
  });

  socket.on('dm', (msg) => {
    if (!dmHistory[msg.peer]) dmHistory[msg.peer] = [];
    dmHistory[msg.peer].push(msg);
    if (dmHistory[msg.peer].length > 200) dmHistory[msg.peer].shift();
    if (dmPeer === msg.peer) {
      appendChatMessage(msg, true);
    } else if (msg.dir === 'in') {
      toast('ЛС от ' + msg.nick + ': ' + msg.text.slice(0, 40));
    }
  });

  socket.on('voice', (data) => {
    if (!relayActive || !data || !data.chunk) return;
    if (data.group !== currentGroup) return;
    playRelayChunk(data.from, data.chunk);
  });

  socket.on('offer', (data) => {
    const peer = peers[data.from] || addPeer(data.from, false);
    peer.signal(data.offer);
  });

  socket.on('answer', (data) => {
    if (peers[data.from]) peers[data.from].signal(data.answer);
  });

  socket.on('ice-candidate', (data) => {
    if (peers[data.from]) peers[data.from].signal({ candidate: data.candidate });
  });

  socket.on('disconnect', () => {
    if (currentRoom) leaveRoom();
  });
}

function leaveRoom() {
  disableRelay();
  Object.values(peers).forEach((peer) => peer.destroy());
  peers = {};
  peerState = {};
  if (socket) { socket.disconnect(); socket = null; }
  currentRoom = null;
  currentGroup = null;
  dmPeer = null;
  enteredChat = false;
  setMuted(true);
  updateSaveBtn();
  renderSavedRooms();
  switchScreen(chatScreen, loginScreen);
}

async function renameRoom() {
  if (!currentRoom || !socket) return;
  const name = await showDialog({
    title: 'Переименовать комнату',
    text: 'Новое название увидят все участники.',
    input: true,
    value: currentRoom,
    okLabel: 'Переименовать'
  });
  if (!name || name === currentRoom) return;
  socket.emit('rename-room', { name });
}

function renderGroups() {
  if (!groupChips) return;
  groupChips.innerHTML = '';
  roomGroups.forEach((g) => {
    const row = document.createElement('div');
    row.className = 'group-row';
    const chip = document.createElement('button');
    chip.className = 'group-chip lg' + (g === currentGroup ? ' active' : '');
    chip.textContent = g;
    chip.title = 'Двойной клик — переименовать';
    chip.onclick = () => switchGroup(g);
    chip.ondblclick = () => renameGroup(g);
    row.appendChild(chip);
    const edit = document.createElement('button');
    edit.className = 'group-edit';
    edit.textContent = '✎';
    edit.title = 'Переименовать группу';
    edit.onclick = () => renameGroup(g);
    row.appendChild(edit);
    if (roomGroups.length > 1) {
      const del = document.createElement('button');
      del.className = 'group-del';
      del.textContent = '✕';
      del.title = 'Удалить группу';
      del.onclick = () => deleteGroup(g);
      row.appendChild(del);
    }
    groupChips.appendChild(row);
  });
}

async function deleteGroup(name) {
  if (!socket || roomGroups.length <= 1) return;
  const fallback = roomGroups.find((g) => g !== name);
  const ok = await showDialog({
    title: 'Удалить группу?',
    text: `«${name}» исчезнет, её участники перейдут в «${fallback}».`,
    okLabel: 'Удалить'
  });
  if (!ok) return;
  socket.emit('delete-group', { name });
}

async function renameGroup(oldName) {
  if (!socket) return;
  const newName = await showDialog({
    title: 'Переименовать группу',
    text: `Новое название для «${oldName}». История чата сохранится.`,
    input: true,
    value: oldName,
    okLabel: 'Переименовать'
  });
  if (!newName || newName === oldName) return;
  if (roomGroups.includes(newName)) { toast('Группа «' + newName + '» уже есть'); return; }
  socket.emit('rename-group', { oldName, newName });
}

function showNewGroupInput() {
  if (!newGroupWrap) return;
  newGroupWrap.classList.toggle('hidden');
  if (!newGroupWrap.classList.contains('hidden')) newGroupInput.focus();
}

function createGroup() {
  const name = (newGroupInput ? newGroupInput.value : '').trim();
  if (!name || !socket) return;
  socket.emit('create-group', { name });
  socket.emit('switch-group', { group: name });
  currentGroup = name;
  newGroupInput.value = '';
  newGroupWrap.classList.add('hidden');
  renderChatHead();
  renderChat();
}

function switchGroup(g) {
  if (g === currentGroup && !dmPeer) return;
  dmPeer = null;
  currentGroup = g;
  if (socket) socket.emit('switch-group', { group: g });
  renderGroups();
  renderChatHead();
  renderChat();
  reconcilePeers();
  persistHistory();
}

function renderUsers() {
  if (!usersList) return;
  usersList.innerHTML = '';
  roomUsers.forEach((u) => {
    const row = document.createElement('div');
    row.className = 'user-row' + (u.id === socket.id ? ' self' : '');
    if (u.avatar) {
      const ava = document.createElement('img');
      ava.className = 'user-ava';
      ava.src = u.avatar;
      row.appendChild(ava);
    } else {
      const dot = document.createElement('span');
      dot.className = 'user-dot' + (u.group === currentGroup ? ' here' : '') +
        (peerState[u.id] ? ' conn-' + peerState[u.id] : '');
      row.appendChild(dot);
    }
    const name = document.createElement('span');
    name.className = 'user-nick';
    name.textContent = u.nick + (u.id === socket.id ? ' (ты)' : '');
    const grp = document.createElement('span');
    grp.className = 'user-group';
    grp.textContent = u.group;
    row.appendChild(name);
    row.appendChild(grp);
    if (u.id !== socket.id) {
      row.title = peerState[u.id] ? ('Соединение: ' + peerState[u.id] + ' (клик — ЛС)') : 'Личное сообщение';
      row.onclick = () => openDm(u.id, u.nick);
    }
    usersList.appendChild(row);
  });
  if (usersCount) usersCount.textContent = `${roomUsers.length} в комнате`;
}

function openDm(id, nick) {
  dmPeer = id;
  dmNick = nick;
  renderChatHead();
  renderChat();
  if (chatInput) chatInput.focus();
}

function closeDm() {
  dmPeer = null;
  renderChatHead();
  renderChat();
}

function renderChatHead() {
  if (chatHeadTitle) {
    chatHeadTitle.textContent = dmPeer ? `ЛС: ${dmNick}` : '';
    chatHeadTitle.classList.toggle('hidden', !dmPeer);
  }
  if (dmBack) dmBack.classList.toggle('hidden', !dmPeer);
}

function renderChat() {
  if (!chatLog) return;
  chatLog.innerHTML = '';
  const msgs = dmPeer ? (dmHistory[dmPeer] || []) : (history[currentGroup] || []);
  msgs.forEach((m) => appendChatMessage(m));
}

function appendChatMessage(msg, live) {
  if (!chatLog) return;
  if (live && !(msg.id === socket.id || msg.dir === 'out')) soundRecv();
  const row = document.createElement('div');
  row.className = 'chat-msg' + (msg.id === socket.id || msg.dir === 'out' ? ' mine' : '');
  if (msg.avatar) {
    const ava = document.createElement('img');
    ava.className = 'chat-ava';
    ava.src = msg.avatar;
    row.appendChild(ava);
  }
  const nick = document.createElement('strong');
  nick.textContent = msg.nick;
  const time = document.createElement('span');
  time.className = 'chat-time';
  time.textContent = new Date(msg.ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  row.appendChild(nick);
  row.appendChild(time);
  if (msg.text) {
    const text = document.createElement('div');
    text.className = 'chat-text';
    text.textContent = msg.text;
    row.appendChild(text);
  }
  if (msg.image) {
    const img = document.createElement('img');
    img.className = 'chat-img';
    img.src = msg.image;
    img.onclick = () => {
      lightboxImg.src = msg.image;
      lightbox.classList.remove('hidden');
    };
    row.appendChild(img);
  }
  chatLog.appendChild(row);
  chatLog.scrollTop = chatLog.scrollHeight;
}

lightbox.addEventListener('click', () => lightbox.classList.add('hidden'));

function sendChat() {
  if (!chatInput || !socket) return;
  const text = chatInput.value.trim();
  if (!text) return;
  if (dmPeer) socket.emit('dm', { to: dmPeer, text });
  else socket.emit('chat', { text, group: currentGroup });
  chatInput.value = '';
  soundSend();
}

function attachClick() {
  if (dmPeer) { toast('Картинки пока только в группу'); return; }
  if (chatFile) chatFile.click();
}

chatFile.addEventListener('change', () => {
  const file = chatFile.files && chatFile.files[0];
  chatFile.value = '';
  if (!file || !socket) return;
  if (file.size > 300 * 1024) { toast('Картинка больше 300 КБ — сожми её'); return; }
  const reader = new FileReader();
  reader.onload = () => {
    const text = chatInput.value.trim();
    socket.emit('chat', { text, image: reader.result, group: currentGroup });
    chatInput.value = '';
  };
  reader.readAsDataURL(file);
});

// ========== 12. WEBRTC ==========
function reconcilePeers() {
  if (!socket) return;
  const desired = roomUsers.filter((u) => u.id !== socket.id && u.group === currentGroup);
  const desiredIds = desired.map((u) => u.id);
  Object.keys(peers).forEach((id) => {
    if (!desiredIds.includes(id)) {
      peers[id].destroy();
      delete peers[id];
    }
  });
  desired.forEach((u) => {
    if (!peers[u.id]) addPeer(u.id, socket.id < u.id);
  });
}

function addPeer(userId, initiator) {
  if (peers[userId]) peers[userId].destroy();

  const peer = new SimplePeer({
    initiator,
    stream: localStream,
    config: {
      iceServers: (settings.turn && settings.turn.urls)
        ? [{ urls: 'stun:stun.l.google.com:19302' }, settings.turn]
        : [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' }
        ]
    }
  });

  peer._pc.oniceconnectionstatechange = () => {
    const st = peer._pc.iceConnectionState;
    console.log('🧊 ICE', userId, st);
    peerState[userId] = st;
    renderUsers();
    if ((st === 'failed' || st === 'disconnected') && settings.relay !== 'off') {
      enableRelay('P2P не пробился (NAT) — звук пошёл через сервер');
    }
  };

  peer.on('connect', () => {
    console.log('🤝 peer connected:', userId);
    peerState[userId] = 'connected';
    renderUsers();
  });

  peer.on('signal', (data) => {
    if (!socket) return;
    if (data.type === 'offer') socket.emit('offer', { target: userId, offer: data });
    else if (data.type === 'answer') socket.emit('answer', { target: userId, answer: data });
    else if (data.candidate) socket.emit('ice-candidate', { target: userId, candidate: data.candidate });
  });

  peer.on('stream', (stream) => {
    const audio = new Audio();
    audio.srcObject = stream;
    audio.autoplay = true;
    if (relayActive) audio.volume = 0;
    audio.play().catch(() => {
      const retry = () => audio.play().catch(() => {});
      document.addEventListener('pointerdown', retry, { once: true });
    });
    peer._audio = audio;
  });

  peer.on('close', () => {
    if (peer._audio) { peer._audio.pause(); peer._audio.srcObject = null; }
    if (peers[userId] === peer) delete peers[userId];
    delete peerState[userId];
    renderUsers();
  });

  peer.on('error', (err) => console.error('❌ peer error:', err.message));

  peers[userId] = peer;
  return peer;
}

// ========== 12.5 РЕЛЕЙ ГОЛОСА ЧЕРЕЗ СЕРВЕР (fallback при неудачном ICE) ==========
function startRelayCapture() {
  if (relayProc || !localStream || !socket) return;
  relayCtx = new AudioContext();
  const src = relayCtx.createMediaStreamSource(localStream);
  relayProc = relayCtx.createScriptProcessor(4096, 1, 1);
  relayGain = relayCtx.createGain();
  relayGain.gain.value = 0;
  const step = Math.max(1, Math.round(relayCtx.sampleRate / 16000));
  relayProc.onaudioprocess = (e) => {
    if (isMuted || !socket || !currentRoom) return;
    const inp = e.inputBuffer.getChannelData(0);
    const n = Math.floor(inp.length / step);
    const pcm = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const v = Math.max(-1, Math.min(1, inp[i * step]));
      pcm[i] = v < 0 ? v * 0x8000 : v * 0x7FFF;
    }
    socket.emit('voice', { group: currentGroup, chunk: pcm.buffer });
  };
  src.connect(relayProc);
  relayProc.connect(relayGain);
  relayGain.connect(relayCtx.destination);
}

function stopRelayCapture() {
  if (relayProc) {
    relayProc.onaudioprocess = null;
    try { relayProc.disconnect(); } catch (e) {}
    relayProc = null;
  }
  if (relayGain) { try { relayGain.disconnect(); } catch (e) {} relayGain = null; }
  if (relayCtx) { relayCtx.close().catch(() => {}); relayCtx = null; }
}

function enableRelay(msg) {
  if (relayActive) return;
  relayActive = true;
  Object.values(peers).forEach((p) => { if (p._audio) p._audio.volume = 0; });
  startRelayCapture();
  if (msg) toast(msg);
}

function disableRelay() {
  relayActive = false;
  stopRelayCapture();
  Object.values(peers).forEach((p) => { if (p._audio) p._audio.volume = 1; });
  relayNext = {};
  if (relayPlayCtx) { relayPlayCtx.close().catch(() => {}); relayPlayCtx = null; }
}

function playRelayChunk(from, chunk) {
  if (!relayPlayCtx) relayPlayCtx = new AudioContext();
  if (relayPlayCtx.state === 'suspended') relayPlayCtx.resume();
  const pcm = new Int16Array(chunk);
  if (!pcm.length) return;
  const buf = relayPlayCtx.createBuffer(1, pcm.length, 16000);
  const d = buf.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) d[i] = pcm[i] / 32768;
  const src = relayPlayCtx.createBufferSource();
  src.buffer = buf;
  src.connect(relayPlayCtx.destination);
  const now = relayPlayCtx.currentTime;
  let t = relayNext[from] || 0;
  if (t < now + 0.05) t = now + 0.12;
  src.start(t);
  relayNext[from] = t + buf.duration;
}

function changeRelay() {
  persist({ relay: relaySelect.value });
  if (!currentRoom) return;
  if (relaySelect.value === 'always') enableRelay('Звук идёт через сервер');
  else disableRelay();
}

// ========== 13. ХОТКЕЙ / БИНД ==========
ipcRenderer.on('hotkey-down', () => {
  if (settings.mode === 'ptt') setMuted(false);
  else toggleMute();
});

ipcRenderer.on('hotkey-up', () => {
  if (settings.mode === 'ptt') setMuted(true);
});

ipcRenderer.on('bind-captured', (event, bind) => {
  pendingBind = bind;
  if (hotkeyInput) {
    hotkeyInput.value = bind.label;
    hotkeyInput.classList.remove('capturing');
  }
});

ipcRenderer.on('hook-unavailable', () => {
  console.warn('⚠️ LL-хук недоступен, работает fallback globalShortcut');
});

function captureKey() {
  pendingBind = null;
  ipcRenderer.send('bind-start');
  if (hotkeyInput) {
    hotkeyInput.value = '...';
    hotkeyInput.classList.add('capturing');
  }
}

// ========== 14. НАСТРОЙКИ (МОДАЛКА) ==========
function toggleSettings() {
  const hidden = settingsModal.classList.toggle('hidden');
  if (!hidden) {
    pendingBind = null;
    if (hotkeyInput) {
      hotkeyInput.value = hotkeyLabel();
      hotkeyInput.classList.remove('capturing');
    }
    if (themeSelect) themeSelect.value = settings.theme;
    if (modeSelect) modeSelect.value = settings.mode;
    if (relaySelect) relaySelect.value = settings.relay || 'auto';
    refreshMicDevices();
  } else {
    ipcRenderer.send('bind-cancel');
    stopMicTest();
  }
}

function changeTheme() {
  persist({ theme: themeSelect.value });
  applyTheme();
}

function changeModeSelect() {
  persist({ mode: modeSelect.value });
  if (settings.mode === 'ptt') setMuted(true);
  refreshHotkeyUI();
}

function saveSettings() {
  const patch = {
    theme: themeSelect ? themeSelect.value : settings.theme,
    mode: modeSelect ? modeSelect.value : settings.mode,
    micDeviceId: micSelect ? micSelect.value : settings.micDeviceId
  };
  if (pendingBind) patch.hotkey = pendingBind;
  persist(patch);
  if (settings.mode === 'ptt') setMuted(true);
  applyTheme();
  refreshHotkeyUI();
  toggleSettings();
}

// ========== 15. ФОКУС ВВОДА ==========
document.addEventListener('focusin', (e) => {
  if (e.target.matches('input, textarea, select')) ipcRenderer.send('input-focus', true);
});
document.addEventListener('focusout', (e) => {
  if (e.target.matches('input, textarea, select')) ipcRenderer.send('input-focus', false);
});

// ========== 16. ИНДИКАТОРЫ СКРОЛЛА (overlay, без сдвига контента) ==========
function setupScrollIndicators() {
  document.querySelectorAll('.scrollable').forEach((el) => {
    const ind = document.createElement('div');
    ind.className = 'scroll-ind';
    document.body.appendChild(ind);
    let timer = null;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const thumbH = Math.max(24, (el.clientHeight / el.scrollHeight) * el.clientHeight);
      const top = rect.top + (el.scrollTop / el.scrollHeight) * el.clientHeight;
      ind.style.left = (rect.right - 7) + 'px';
      ind.style.top = top + 'px';
      ind.style.height = thumbH + 'px';
      ind.classList.add('show');
      clearTimeout(timer);
      timer = setTimeout(() => ind.classList.remove('show'), 900);
    };
    el.addEventListener('scroll', update);
  });
}

// ========== 17. КРОШКИ ПЕЧЕНЬЯ ПО НАЖАТИЮ ==========
const CRUMB_COLORS = ['#E79A2E', '#C98A4B', '#8A5A33', '#F6BE55', '#5B4232'];
function spawnCrumbs(x, y) {
  const palette = settings.theme === 'hitech'
    ? ['#cbff4d', '#63e7e0', '#7aa2ff', '#ffb661', '#ff7ab6']
    : settings.theme === 'stone'
      ? ['#bfe9f2', '#8fc7d8', '#8a6a4c', '#e8e6e1', '#5f9fb4']
      : CRUMB_COLORS;
  for (let i = 0; i < 7; i++) {
    const c = document.createElement('span');
    c.className = 'crumb';
    const size = 3 + Math.random() * 5;
    c.style.width = size + 'px';
    c.style.height = size + 'px';
    c.style.left = x + 'px';
    c.style.top = y + 'px';
    c.style.background = palette[Math.floor(Math.random() * palette.length)];
    document.body.appendChild(c);
    const ang = Math.random() * Math.PI * 2;
    const dist = 24 + Math.random() * 34;
    const dx = Math.cos(ang) * dist;
    const dy = Math.sin(ang) * dist * 0.6 - 14;
    const rot = (Math.random() * 2 - 1) * 260;
    const anim = c.animate([
      { transform: 'translate(-50%, -50%) rotate(0deg)', opacity: 1 },
      { transform: `translate(calc(-50% + ${dx * 0.7}px), calc(-50% + ${dy}px)) rotate(${rot * 0.6}deg)`, opacity: 1, offset: 0.55 },
      { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy + 34}px)) rotate(${rot}deg)`, opacity: 0 }
    ], { duration: 550 + Math.random() * 250, easing: 'cubic-bezier(.2,.7,.3,1)' });
    anim.onfinish = () => c.remove();
  }
}
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) {
    spawnCrumbs(e.clientX, e.clientY);
    soundClick();
  }
});

// ========== 17.5 МЯГКИЕ ЗВУКИ (WebAudio, без ассетов) ==========
let soundCtx = null;

function ensureSound() {
  if (!soundCtx) {
    try { soundCtx = new AudioContext(); } catch (e) { return; }
  }
  if (soundCtx.state === 'suspended') soundCtx.resume();
}

function blip(freq, dur, gain, slideTo) {
  if (!soundCtx || soundCtx.state !== 'running') return;
  const t = soundCtx.currentTime;
  const osc = soundCtx.createOscillator();
  const g = soundCtx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, t);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g);
  g.connect(soundCtx.destination);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

function soundClick() { ensureSound(); blip(1900, 0.045, 0.05, 1200); }
function soundSend() { ensureSound(); blip(620, 0.09, 0.07, 940); }
function soundRecv() { ensureSound(); blip(880, 0.07, 0.045, 760); }
function soundJoin() { ensureSound(); blip(660, 0.14, 0.06, 990); }
function soundHover() { ensureSound(); blip(300, 0.08, 0.018, 240); }

let lastHoverSound = 0;
document.addEventListener('pointerover', (e) => {
  const b = e.target.closest('button');
  if (!b || (e.relatedTarget && b.contains(e.relatedTarget))) return;
  const now = Date.now();
  if (now - lastHoverSound < 90) return;
  lastHoverSound = now;
  soundHover();
});

// ========== 17.6 LIQUID GLASS: классы + блик, следующий за курсором ==========
const LG_SELECTOR = '.side-left, .chat-log, .users-panel, .modal-content, .status, ' +
  '.settings-btn, #close-btn, #save-room-btn, #toast, input, select, #attach-btn';
document.querySelectorAll(LG_SELECTOR).forEach((el) => el.classList.add('lg'));

// один глобальный источник света в точке курсора для всех стеклянных поверхностей:
// позиция приходит из main-процесса (работает даже над drag-зонами окна и вне панелей),
// координаты пересчитываются в пиксели от угла каждого элемента — блик непрерывный
ipcRenderer.on('cursor-pos', (event, p) => {
  document.querySelectorAll('.lg').forEach((el) => {
    const r = el.getBoundingClientRect();
    el.style.setProperty('--gx', (p.x - r.left).toFixed(0) + 'px');
    el.style.setProperty('--gy', (p.y - r.top).toFixed(0) + 'px');
  });
});

// ========== 18. СТАРТ ==========
async function init() {
  applyTheme();
  if (nickInput) nickInput.value = settings.nick || '';
  renderNickAvatar();
  renderSavedRooms();
  refreshHotkeyUI();
  setupScrollIndicators();
  // не блокируем интерфейс ожиданием микрофона
  initMic(settings.micDeviceId).catch((err) => {
    toast('Ошибка доступа к микрофону: ' + err.message);
  });
  refreshMicDevices();
  navigator.mediaDevices.addEventListener('devicechange', refreshMicDevices);

  if (muteBtn) {
    muteBtn.addEventListener('pointerdown', (e) => {
      if (settings.mode !== 'ptt') return;
      e.preventDefault();
      setMuted(false);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => {
      muteBtn.addEventListener(ev, () => {
        if (settings.mode === 'ptt') setMuted(true);
      });
    });
  }
}

init();

// обработчики для onclick в index.html
window.joinRoom = joinRoom;
window.createRoom = createRoom;
window.leaveRoom = leaveRoom;
window.toggleMute = toggleMute;
window.micClick = micClick;
window.toggleSettings = toggleSettings;
window.saveSettings = saveSettings;
window.captureKey = captureKey;
window.sendChat = sendChat;
window.attachClick = attachClick;
window.createGroup = createGroup;
window.showNewGroupInput = showNewGroupInput;
window.switchGroup = switchGroup;
window.toggleSaveRoom = toggleSaveRoom;
window.toggleMode = toggleMode;
window.toggleMicTest = toggleMicTest;
window.changeMicDevice = changeMicDevice;
window.changeTheme = changeTheme;
window.changeModeSelect = changeModeSelect;
window.changeRelay = changeRelay;
window.joinSavedRoom = joinSavedRoom;
window.pickAvatar = pickAvatar;
window.renameRoom = renameRoom;
window.closeDm = closeDm;

console.log('✅ renderer.js загружен');