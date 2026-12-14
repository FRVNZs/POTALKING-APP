const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'POTALKING signaling', rooms: rooms.size });
});

const server = http.createServer(app);

const io = socketIO(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

// HF Spaces (docker sdk) ждёт приложение на 7860; локально — 3000
const PORT = process.env.PORT || (process.env.SPACE_ID ? 7860 : 3000);

// roomId -> { users: Map(socketId -> {nick, group}), groups: [name] }
const rooms = new Map();

const DEFAULT_GROUP = 'Общая';

function getRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = { users: new Map(), groups: [DEFAULT_GROUP] };
    rooms.set(roomId, room);
  }
  return room;
}

function broadcastState(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  io.to(roomId).emit('room-state', {
    users: Array.from(room.users.entries()).map(([id, u]) => ({ id, nick: u.nick, group: u.group, avatar: u.avatar || null })),
    groups: room.groups
  });
}

function cleanRoom(roomId) {
  const room = rooms.get(roomId);
  if (room && room.users.size === 0) rooms.delete(roomId);
}

io.on('connection', (socket) => {
  console.log('👤 User connected:', socket.id);
  let joinedRoom = null;

  socket.on('join-room', (data) => {
    const roomId = String((data && data.roomId) || '').trim().slice(0, 40);
    if (!roomId) return;
    const nick = String((data && data.nick) || '').trim().slice(0, 24) || 'Гость';
    const avatar = typeof (data && data.avatar) === 'string' && data.avatar.length <= 300 ? data.avatar : null;
    const room = getRoom(roomId);
    let group = String((data && data.group) || '').trim().slice(0, 24);
    if (!group || !room.groups.includes(group)) group = room.groups[0];

    room.users.set(socket.id, { nick, group, avatar });
    socket.join(roomId);
    joinedRoom = roomId;
    console.log(`User ${socket.id} (${nick}) joined ${roomId} [${group}]`);
    broadcastState(roomId);
  });

  socket.on('create-group', (data) => {
    if (!joinedRoom) return;
    const name = String((data && data.name) || '').trim().slice(0, 24);
    if (!name) return;
    const room = getRoom(joinedRoom);
    if (!room.groups.includes(name)) room.groups.push(name);
    broadcastState(joinedRoom);
  });

  socket.on('sync-groups', (data) => {
    if (!joinedRoom) return;
    const groups = Array.isArray(data && data.groups) ? data.groups : [];
    const room = getRoom(joinedRoom);
    groups.forEach((g) => {
      const name = String(g || '').trim().slice(0, 24);
      if (name && !room.groups.includes(name)) room.groups.push(name);
    });
    broadcastState(joinedRoom);
  });

  socket.on('delete-group', (data) => {
    if (!joinedRoom) return;
    const room = rooms.get(joinedRoom);
    const name = String((data && data.name) || '').trim().slice(0, 24);
    if (!room || room.groups.length <= 1 || !room.groups.includes(name)) return;
    room.groups = room.groups.filter((g) => g !== name);
    const fallback = room.groups[0];
    room.users.forEach((u) => {
      if (u.group === name) u.group = fallback;
    });
    broadcastState(joinedRoom);
  });

  socket.on('rename-group', (data) => {
    if (!joinedRoom) return;
    const room = rooms.get(joinedRoom);
    const oldName = String((data && data.oldName) || '').trim().slice(0, 24);
    const newName = String((data && data.newName) || '').trim().slice(0, 24);
    if (!room || !oldName || !newName || oldName === newName) return;
    if (!room.groups.includes(oldName) || room.groups.includes(newName)) return;
    room.groups = room.groups.map((g) => (g === oldName ? newName : g));
    room.users.forEach((u) => {
      if (u.group === oldName) u.group = newName;
    });
    io.to(joinedRoom).emit('group-renamed', { oldName, newName });
    broadcastState(joinedRoom);
  });

  socket.on('switch-group', (data) => {
    if (!joinedRoom) return;
    const room = rooms.get(joinedRoom);
    const user = room && room.users.get(socket.id);
    const group = String((data && data.group) || '').trim().slice(0, 24);
    if (!user || !room.groups.includes(group)) return;
    user.group = group;
    broadcastState(joinedRoom);
  });

  socket.on('chat', (data) => {
    if (!joinedRoom) return;
    const room = rooms.get(joinedRoom);
    const user = room && room.users.get(socket.id);
    if (!user) return;
    const text = String((data && data.text) || '').slice(0, 500);
    const image = typeof (data && data.image) === 'string' &&
      data.image.length <= 400000 && data.image.startsWith('data:image/') ? data.image : null;
    if (!text.trim() && !image) return;
    const group = room.groups.includes(data.group) ? data.group : user.group;
    io.to(joinedRoom).emit('chat', {
      id: socket.id,
      nick: user.nick,
      avatar: user.avatar || null,
      group,
      text,
      image,
      ts: Date.now()
    });
  });

  socket.on('dm', (data) => {
    if (!joinedRoom) return;
    const room = rooms.get(joinedRoom);
    const user = room && room.users.get(socket.id);
    const to = String((data && data.to) || '');
    const target = room && room.users.get(to);
    const text = String((data && data.text) || '').slice(0, 500);
    if (!user || !target || !text.trim()) return;
    const ts = Date.now();
    io.to(to).emit('dm', { peer: socket.id, nick: user.nick, avatar: user.avatar || null, text, ts, dir: 'in' });
    socket.emit('dm', { peer: to, nick: target.nick, avatar: target.avatar || null, text, ts, dir: 'out' });
  });

  socket.on('rename-room', (data) => {
    if (!joinedRoom) return;
    const name = String((data && data.name) || '').trim().slice(0, 40);
    if (!name || name === joinedRoom || rooms.has(name)) return;
    const room = rooms.get(joinedRoom);
    const old = joinedRoom;
    rooms.delete(old);
    rooms.set(name, room);
    room.users.forEach((u, id) => {
      const s = io.sockets.sockets.get(id);
      if (s) { s.leave(old); s.join(name); }
    });
    io.to(name).emit('room-renamed', { oldId: old, newId: name });
    broadcastState(name);
  });

  // релей голоса через сервер (fallback, когда P2P/ICE не пробивает NAT)
  socket.on('voice', (data) => {
    if (!joinedRoom) return;
    const room = rooms.get(joinedRoom);
    const user = room && room.users.get(socket.id);
    if (!user || !data || !data.chunk) return;
    room.users.forEach((u, id) => {
      if (id !== socket.id && u.group === user.group) {
        io.to(id).emit('voice', { from: socket.id, group: user.group, chunk: data.chunk });
      }
    });
  });

  socket.on('offer', (data) => {
    socket.to(data.target).emit('offer', { from: socket.id, offer: data.offer });
  });

  socket.on('answer', (data) => {
    socket.to(data.target).emit('answer', { from: socket.id, answer: data.answer });
  });

  socket.on('ice-candidate', (data) => {
    socket.to(data.target).emit('ice-candidate', { from: socket.id, candidate: data.candidate });
  });

  socket.on('disconnect', () => {
    console.log('👤 User disconnected:', socket.id);
    if (joinedRoom) {
      const room = rooms.get(joinedRoom);
      if (room) {
        room.users.delete(socket.id);
        broadcastState(joinedRoom);
        cleanRoom(joinedRoom);
      }
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Server running on port ${PORT}`);
});