import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import expressLayouts from 'express-ejs-layouts';
import session from 'express-session';
import { Server as SocketIOServer } from 'socket.io';

import { config } from './src/config/env.js';
import db, { initDatabase, getSetting } from './src/db/index.js';
import { SqliteSessionStore } from './src/db/sessionStore.js';
import { attachUser } from './src/middlewares/auth.js';
import { connectDevice, restoreConnectedDevices, setIO } from './src/services/whatsapp.js';
import { startBlastWorker } from './src/services/blastWorker.js';
import { startMikrotikMonitor } from './src/services/mikrotik.js';

import authRoutes from './src/routes/auth.js';
import deviceRoutes from './src/routes/devices.js';
import featureRoutes from './src/routes/features.js';
import apiRoutes from './src/routes/api.js';
import adminRoutes from './src/routes/admin.js';
import mikrotikRoutes from './src/routes/mikrotik.js';
import aiRoutes from './src/routes/ai.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 1. Init SQLite schema & default admin
initDatabase();

const app = express();
const server = http.createServer(app);
const io = new SocketIOServer(server, {
  pingInterval: 25000,
  pingTimeout: 10000,
});

setIO(io);

// Trust reverse proxy (Nginx / Caddy) on Linux
app.set('trust proxy', 1);

// View engine (AdminLTE + EJS)
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'src', 'views'));
app.use(expressLayouts);
app.set('layout', 'layouts/main');

// Body parsers & static
app.use(express.urlencoded({ extended: true, limit: '25mb' }));
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Session middleware (stored in SQLite)
const sessionMiddleware = session({
  store: new SqliteSessionStore({ ttlSeconds: 7 * 24 * 60 * 60 }),
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  },
});
app.use(sessionMiddleware);

// Global view locals
app.use((req, res, next) => {
  res.locals.appName = getSetting('app_name', config.appName);
  res.locals.activeMenu = '';
  next();
});
app.use(attachUser);

// Routes
app.use(mikrotikRoutes);
app.use(apiRoutes);
app.use(authRoutes);
app.use(deviceRoutes);
app.use(featureRoutes);
app.use(aiRoutes);
app.use(adminRoutes);

// 404 handler
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ status: false, message: 'Endpoint tidak ditemukan.' });
  }
  return res.status(404).send('404 - Halaman tidak ditemukan');
});

// Socket.IO auth & room join
io.engine.use(sessionMiddleware);
io.on('connection', (socket) => {
  const userId = socket.request?.session?.userId;
  if (!userId) {
    socket.disconnect(true);
    return;
  }

  socket.on('device:join', ({ phone, mode }) => {
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    const device = db.prepare('SELECT * FROM devices WHERE phone = ? AND user_id = ?').get(cleanPhone, userId);
    if (!device) {
      socket.emit('wa:error', { phone: cleanPhone, message: 'Device tidak ditemukan.' });
      return;
    }

    socket.join(`device:${cleanPhone}`);
    if (device.status === 'Connected') {
      socket.emit('wa:status', { phone: cleanPhone, status: 'Connected' });
    } else {
      connectDevice(cleanPhone, { usePairingCode: mode === 'pairing' });
    }
  });
});

// Start server & background workers
server.listen(config.port, () => {
  console.log(`[${config.appName}] Server running on http://localhost:${config.port}`);
  restoreConnectedDevices();
  startBlastWorker();
  startMikrotikMonitor();
});
