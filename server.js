const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const rooms = new Map();
const users = new Map();

io.on('connection', (socket) => {
  console.log(`Connected: ${socket.id}`);

  socket.on('set-username', (username) => {
    users.set(socket.id, { username, socketId: socket.id });
    socket.emit('username-set', { socketId: socket.id, username });
  });

  // CREATE ROOM (host only)
  socket.on('create-room', ({ roomId, username, callType, password }) => {
    if (rooms.has(roomId)) {
      socket.emit('room-error', { message: 'Room ID already exists. Choose another.' });
      return;
    }
    const room = {
      id: roomId,
      password: password || '',
      hostSocketId: socket.id,
      hostUsername: username,
      users: [],
      waitingList: [],
      messages: [],
      callType: callType || 'video',
      locked: false,
      createdAt: new Date()
    };
    rooms.set(roomId, room);
    socket.join(roomId);
    room.users.push({ socketId: socket.id, username, isHost: true });
    console.log(`Room created: ${roomId} by ${username}`);
    socket.emit('room-joined', {
      roomId, users: [], messages: [], callType: room.callType,
      isHost: true, hostSocketId: socket.id
    });
  });

  // JOIN ROOM (guest)
  socket.on('join-room', ({ roomId, username, password }) => {
    if (!rooms.has(roomId)) {
      socket.emit('room-error', { message: 'Room not found. Check the Room ID.' });
      return;
    }
    const room = rooms.get(roomId);

    if (room.password && room.password !== password) {
      socket.emit('room-error', { message: 'Wrong password! Access denied. 🔐' });
      return;
    }
    if (room.locked) {
      socket.emit('room-error', { message: 'Room is locked. Host has disabled new joins. 🔒' });
      return;
    }

    room.waitingList.push({ socketId: socket.id, username });
    users.set(socket.id, { username, socketId: socket.id, pendingRoom: roomId });
    console.log(`${username} waiting for approval in room ${roomId}`);

    io.to(room.hostSocketId).emit('waiting-user', { socketId: socket.id, username });
    socket.emit('waiting-for-approval', { roomId, username });
  });

  // HOST APPROVES guest
  socket.on('approve-user', ({ roomId, guestSocketId }) => {
    const room = rooms.get(roomId);
    if (!room || room.hostSocketId !== socket.id) return;

    const waitingUser = room.waitingList.find(u => u.socketId === guestSocketId);
    if (!waitingUser) return;

    room.waitingList = room.waitingList.filter(u => u.socketId !== guestSocketId);
    room.users.push({ socketId: guestSocketId, username: waitingUser.username, isHost: false });

    const guestSocket = io.sockets.sockets.get(guestSocketId);
    if (guestSocket) {
      guestSocket.join(roomId);
      const otherUsers = room.users.filter(u => u.socketId !== guestSocketId);
      guestSocket.emit('room-joined', {
        roomId, users: otherUsers, messages: room.messages,
        callType: room.callType, isHost: false, hostSocketId: room.hostSocketId
      });
      socket.to(roomId).emit('user-joined', {
        socketId: guestSocketId, username: waitingUser.username, isHost: false
      });
      console.log(`${waitingUser.username} approved into room ${roomId}`);
    }
  });

  // HOST REJECTS guest
  socket.on('reject-user', ({ roomId, guestSocketId }) => {
    const room = rooms.get(roomId);
    if (!room || room.hostSocketId !== socket.id) return;
    room.waitingList = room.waitingList.filter(u => u.socketId !== guestSocketId);
    const guestSocket = io.sockets.sockets.get(guestSocketId);
    if (guestSocket) {
      guestSocket.emit('room-error', { message: 'Host rejected your request to join. ❌' });
    }
  });

  // TOGGLE LOCK (host only)
  socket.on('toggle-lock', ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room || room.hostSocketId !== socket.id) return;
    room.locked = !room.locked;
    io.to(roomId).emit('room-lock-changed', { locked: room.locked });
  });

  // WebRTC Signaling
  socket.on('offer', ({ offer, to, from, username }) => {
    io.to(to).emit('offer', { offer, from, username });
  });
  socket.on('answer', ({ answer, to, from }) => {
    io.to(to).emit('answer', { answer, from });
  });
  socket.on('ice-candidate', ({ candidate, to, from }) => {
    io.to(to).emit('ice-candidate', { candidate, from });
  });

  // CHAT
  socket.on('send-message', ({ roomId, message, username, timestamp }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const msgData = {
      id: Date.now(), username, message,
      timestamp: timestamp || new Date().toISOString(), socketId: socket.id
    };
    room.messages.push(msgData);
    if (room.messages.length > 100) room.messages = room.messages.slice(-100);
    io.to(roomId).emit('new-message', msgData);
  });

  // RECORDING — HOST ONLY (server verified)
  socket.on('recording-started', ({ roomId, username }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    if (room.hostSocketId !== socket.id) {
      socket.emit('recording-denied', { message: 'Sirf host hi recording kar sakta hai! 🚫' });
      return;
    }
    io.to(roomId).emit('user-recording', { socketId: socket.id, username, recording: true });
  });

  socket.on('recording-stopped', ({ roomId, username }) => {
    const room = rooms.get(roomId);
    if (!room || room.hostSocketId !== socket.id) return;
    io.to(roomId).emit('user-recording', { socketId: socket.id, username, recording: false });
  });

  // MEDIA CONTROLS
  socket.on('toggle-audio', ({ roomId, muted, username }) => {
    socket.to(roomId).emit('user-audio-toggle', { socketId: socket.id, muted, username });
  });
  socket.on('toggle-video', ({ roomId, hidden, username }) => {
    socket.to(roomId).emit('user-video-toggle', { socketId: socket.id, hidden, username });
  });
  socket.on('screen-share-started', ({ roomId, username }) => {
    socket.to(roomId).emit('user-screen-share', { socketId: socket.id, username, sharing: true });
  });
  socket.on('screen-share-stopped', ({ roomId, username }) => {
    socket.to(roomId).emit('user-screen-share', { socketId: socket.id, username, sharing: false });
  });

  // LEAVE
  socket.on('leave-room', ({ roomId, username }) => {
    handleLeaveRoom(socket, roomId, username);
  });

  socket.on('disconnect', () => {
    rooms.forEach((room, roomId) => {
      const userInRoom = room.users.find(u => u.socketId === socket.id);
      if (userInRoom) handleLeaveRoom(socket, roomId, userInRoom.username);
      room.waitingList = room.waitingList.filter(u => u.socketId !== socket.id);
    });
    users.delete(socket.id);
  });

  function handleLeaveRoom(socket, roomId, username) {
    socket.leave(roomId);
    if (!rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const wasHost = room.hostSocketId === socket.id;
    room.users = room.users.filter(u => u.socketId !== socket.id);
    socket.to(roomId).emit('user-left', { socketId: socket.id, username, wasHost });

    if (wasHost) {
      io.to(roomId).emit('host-left', { message: 'Host ne call chhor di. Call band ho gayi.' });
      room.users.forEach(u => {
        const s = io.sockets.sockets.get(u.socketId);
        if (s) s.leave(roomId);
      });
      rooms.delete(roomId);
      console.log(`Room ${roomId} closed — host left`);
    } else if (room.users.length === 0) {
      rooms.delete(roomId);
    }
  }
});

app.get('/api/room/:id/exists', (req, res) => {
  const room = rooms.get(req.params.id);
  res.json({
    exists: !!room,
    hasPassword: room ? room.password !== '' : false,
    locked: room ? room.locked : false,
    userCount: room ? room.users.length : 0
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`
  ╔════════════════════════════════════════╗
  ║   NexCall SECURE Server Running        ║
  ║   Port: ${PORT}                           ║
  ║   URL: http://localhost:${PORT}            ║
  ╚════════════════════════════════════════╝
  `);
});