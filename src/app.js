const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const config = require('./config');
const { authenticate, requireRole } = require('./middleware/auth');
const { HttpError } = require('./utils/errors');

const app = express();
app.set('trust proxy', config.trustProxy);
app.use(helmet());
app.use(cors({ origin: config.clientOrigin, credentials: true }));
// Inbound email webhook: authenticated by a shared secret, parses its own (larger) bodies.
app.use('/api/inbound', require('./routes/inbound').webhook);
app.use(express.json({ limit: '3mb' }));
app.use(cookieParser());
if (!config.isProd) app.use(morgan('dev'));

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.use('/api/auth', require('./routes/auth'));
// Public request forms (no sign-in; rate-limited per IP).
app.use('/api/public', require('./routes/forms').publicRouter);

// Everything below requires a session.
const api = express.Router();
api.use(authenticate);
api.use('/companies', requireRole('owner'), require('./routes/companies'));
api.use('/users', require('./routes/users'));
api.use('/projects', require('./routes/projects'));
api.use('/', require('./routes/tasks'));
api.use('/', require('./routes/planning'));
api.use('/', require('./routes/imports'));
api.use('/', require('./routes/time'));
api.use('/', require('./routes/reports'));
api.use('/', require('./routes/me'));
api.use('/', require('./routes/chat'));
api.use('/', require('./routes/modules'));
api.use('/', require('./routes/files'));
api.use('/', require('./routes/exports'));
api.use('/', require('./routes/approvals'));
api.use('/', require('./routes/forms'));
api.use('/', require('./routes/proofs'));
api.use('/', require('./routes/inbound'));
api.use('/', require('./routes/admin'));
api.use('/', require('./routes/trash'));
api.use('/', require('./routes/templates'));
app.use('/api', api);

app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Route not found')));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, details: err.details });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File is too large' });
  if (typeof err.code === 'string' && err.code.startsWith('LIMIT_')) return res.status(400).json({ error: 'Too many or too large parts in upload' });
  if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That record already exists' });
  if (err.code === 'ECONNREFUSED' || err.code === 'ER_ACCESS_DENIED_ERROR' || err.code === 'ER_BAD_DB_ERROR') {
    console.error('Database unavailable:', err.code);
    return res.status(503).json({ error: 'Database unavailable' });
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

module.exports = app;
