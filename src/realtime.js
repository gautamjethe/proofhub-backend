/**
 * Socket.io hub. Rooms: user:<id>, company:<id>, project:<id>, channel:<id>.
 * Routes call the helpers below; they are no-ops until the server attaches io.
 */
let io = null;
const online = new Map(); // userId -> { count, companyId, role }

function attach(server, { socketUser, canJoinProject, canJoinChannel, onSeen }) {
  const { Server } = require('socket.io');
  const config = require('./config');
  io = new Server(server, { cors: { origin: config.clientOrigin, credentials: true } });

  io.use(async (socket, next) => {
    try {
      socket.user = await socketUser(socket);
      next();
    } catch (err) {
      next(new Error(err.message || 'unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    const u = socket.user;
    socket.join(`user:${u.id}`);
    if (u.company_id) socket.join(`company:${u.company_id}`);
    if (u.role === 'owner') socket.join('owners');

    const entry = online.get(u.id) || { count: 0, companyId: u.company_id || null, role: u.role };
    entry.count += 1;
    online.set(u.id, entry);
    if (entry.count === 1) broadcastPresence(u, true);
    // Full snapshot on every (re)connect, so clients never rely on stale page-load data.
    socket.emit('presence:init', visibleOnline(u));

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
      const entry = online.get(u.id);
      if (!entry || entry.count <= 1) {
        online.delete(u.id);
        broadcastPresence(u, false);
        onSeen?.(u.id);
      } else entry.count -= 1;
    });
  });
  return io;
}

/** Who this user may see as online: owners see everyone; others see their company plus platform owners. */
function visibleOnline(u) {
  const ids = [];
  for (const [id, e] of online) {
    if (u.role === 'owner' || e.role === 'owner' || (u.company_id && e.companyId === u.company_id)) ids.push(id);
  }
  return ids;
}

function broadcastPresence(u, isOnline) {
  if (!io) return;
  const payload = { userId: u.id, online: isOnline };
  if (u.company_id) io.to(`company:${u.company_id}`).to('owners').emit('presence', payload);
  else io.emit('presence', payload); // owners are visible to everyone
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
