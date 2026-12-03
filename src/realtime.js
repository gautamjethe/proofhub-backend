/**
 * Socket.io hub. Rooms: user:<id>, company:<id>, project:<id>, channel:<id>.
 * Routes call the helpers below; they are no-ops until the server attaches io.
 */
let io = null;
const online = new Map(); // userId -> socket count

function attach(server, { loadSessionUser, readTokenFromHandshake, canJoinProject, canJoinChannel, onSeen }) {
  const { Server } = require('socket.io');
  const config = require('./config');
  io = new Server(server, { cors: { origin: config.clientOrigin, credentials: true } });

  io.use(async (socket, next) => {
    try {
      socket.user = await loadSessionUser(readTokenFromHandshake(socket));
      next();
    } catch (err) {
      next(new Error(err.message || 'unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    const u = socket.user;
    socket.join(`user:${u.id}`);
    if (u.company_id) socket.join(`company:${u.company_id}`);

    const count = (online.get(u.id) || 0) + 1;
    online.set(u.id, count);
    if (count === 1) broadcastPresence(u, true);

    socket.on('project:join', async (projectId, ack) => {
      const ok = await canJoinProject(u, projectId).catch(() => false);
      if (ok) socket.join(`project:${projectId}`);
      ack?.({ ok });
    });
    socket.on('project:leave', (projectId) => socket.leave(`project:${projectId}`));

    socket.on('channel:join', async (channelId, ack) => {
      const ok = await canJoinChannel(u, channelId).catch(() => false);
      if (ok) socket.join(`channel:${channelId}`);
      ack?.({ ok });
    });
    socket.on('channel:typing', (channelId) => {
      if (socket.rooms.has(`channel:${channelId}`)) {
        socket.to(`channel:${channelId}`).emit('channel:typing', { channelId, userId: u.id, name: u.full_name });
      }
    });

    socket.on('disconnect', () => {
      const left = (online.get(u.id) || 1) - 1;
      if (left <= 0) {
        online.delete(u.id);
        broadcastPresence(u, false);
        onSeen?.(u.id);
      } else online.set(u.id, left);
    });
  });
  return io;
}

function broadcastPresence(u, isOnline) {
  if (!io) return;
  const payload = { userId: u.id, online: isOnline };
  if (u.company_id) io.to(`company:${u.company_id}`).emit('presence', payload);
  else io.emit('presence', payload);
}

const emit = (room, event, data) => io?.to(room).emit(event, data);

module.exports = {
  attach,
  isOnline: (userId) => online.has(userId),
  onlineIds: () => [...online.keys()],
  toUser: (id, e, d) => emit(`user:${id}`, e, d),
  toCompany: (id, e, d) => emit(`company:${id}`, e, d),
  toProject: (id, e, d) => emit(`project:${id}`, e, d),
  toChannel: (id, e, d) => emit(`channel:${id}`, e, d),
};
