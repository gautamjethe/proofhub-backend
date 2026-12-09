const http = require('http');
const config = require('./config');
const app = require('./app');
const realtime = require('./realtime');
const { loadSessionUser, COOKIE } = require('./middleware/auth');
const { getVisibleProject } = require('./middleware/access');
const { memberChannel } = require('./routes/chat');
const { query, pool } = require('./db/pool');
const { startReminderScheduler } = require('./utils/reminders');

/** Prefer the socket token from the handshake; fall back to the session cookie when the API shares the page's domain. */
async function socketUser(socket) {
  if (socket.handshake.auth?.token) return loadSessionUser(socket.handshake.auth.token, { purpose: 'socket' });
  const raw = socket.handshake.headers.cookie || '';
  const match = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
  return loadSessionUser(match ? decodeURIComponent(match.slice(COOKIE.length + 1)) : null);
}

const server = http.createServer(app);
realtime.attach(server, {
  socketUser,
  canJoinProject: async (user, projectId) => !!(await getVisibleProject(user, projectId)),
  canJoinChannel: async (user, channelId) => !!(await memberChannel(user, channelId)),
  onSeen: (userId) => query('UPDATE users SET last_seen_at = NOW() WHERE id = ?', [userId]).catch(() => {}),
});
const PORT = Number(process.env.PORT || config.port);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`API listening on port ${PORT}`);
  startReminderScheduler();

  pool.getConnection()
    .then(connection => {
      console.log("MYSQL CONNECTED SUCCESSFULLY");
      connection.release();
    })
    .catch(error => {
      console.error("MYSQL CONNECTION FAILED:", error.message);
    });
});
