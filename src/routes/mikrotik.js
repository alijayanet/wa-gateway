import crypto from 'crypto';
import express from 'express';
import db from '../db/index.js';
import { requireAuth, setFlash } from '../middlewares/auth.js';
import {
  createHotspotUser,
  createPppoeSecret,
  deleteHotspotUser,
  deletePppoeSecret,
  encryptPassword,
  generateHotspotVouchers,
  getRouterOverview,
  isolirPppoeSecret,
  kickHotspotActive,
  kickPppoeActive,
  listHotspotData,
  listPppoeData,
  notifyRouterEvent,
  restorePppoeSecret,
  setHotspotUserDisabled,
  setPppoeSecretDisabled,
} from '../services/mikrotik.js';

const router = express.Router();

// Public Webhook for MikroTik /tool fetch (on-up / on-down)
router.all('/api/mikrotik/webhook', async (req, res) => {
  const token = String(req.query.token || req.body?.token || '').trim();
  const rawEvent = String(req.query.event || req.body?.event || '').trim().toLowerCase();
  const username = String(req.query.user || req.body?.user || '').trim();
  const ip = String(req.query.ip || req.body?.ip || '').trim();
  const mac = String(req.query.mac || req.body?.mac || '').trim();

  if (!token) {
    return res.status(401).json({ status: false, message: 'Token wajib diisi.' });
  }

  const routerRow = db.prepare('SELECT * FROM mikrotik_routers WHERE webhook_token = ?').get(token);
  if (!routerRow) {
    return res.status(404).json({ status: false, message: 'Router token tidak ditemukan.' });
  }

  const eventType = rawEvent === 'down' || rawEvent === 'logout' ? 'pppoe_logout' : 'pppoe_login';
  const details = [ip ? `IP: ${ip}` : '', mac ? `MAC: ${mac}` : '', '(Webhook Real-Time)'].filter(Boolean).join(' | ');

  await notifyRouterEvent(routerRow, eventType, username || '-', details);
  return res.json({ status: true, message: 'Event diproses.' });
});

router.use('/mikrotik', requireAuth);

function getOwnedRouter(id, userId) {
  return db.prepare('SELECT * FROM mikrotik_routers WHERE id = ? AND user_id = ?').get(Number(id), userId);
}

router.get('/mikrotik', (req, res) => {
  const routers = db.prepare(`
    SELECT r.*, d.name AS device_name, d.phone AS device_phone
    FROM mikrotik_routers r
    LEFT JOIN devices d ON d.id = r.device_id
    WHERE r.user_id = ?
    ORDER BY r.id DESC
  `).all(req.user.id);

  const devices = db.prepare('SELECT id, name, phone, status FROM devices WHERE user_id = ?').all(req.user.id);
  const events = db.prepare(`
    SELECT e.*, r.name AS router_name
    FROM mikrotik_events e
    JOIN mikrotik_routers r ON r.id = e.router_id
    WHERE r.user_id = ?
    ORDER BY e.id DESC
    LIMIT 50
  `).all(req.user.id);

  const baseUrl = `${req.protocol}://${req.get('host')}`;

  res.render('mikrotik/index', {
    title: 'MikroTik Monitor & Management',
    activeMenu: 'mikrotik',
    routers,
    devices,
    events,
    baseUrl,
  });
});

router.post('/mikrotik/routers', (req, res) => {
  const name = String(req.body.name || '').trim();
  const host = String(req.body.host || '').trim();
  const port = Number(req.body.port || 8728);
  const useTls = req.body.use_tls ? 1 : 0;
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const deviceId = req.body.device_id ? Number(req.body.device_id) : null;
  const notifyTarget = String(req.body.notify_target || '').trim();
  const isolirProfile = String(req.body.isolir_profile || 'ISOLIR').trim() || 'ISOLIR';

  if (!name || !host || !username) {
    setFlash(req, 'danger', 'Nama router, Host/IP, dan Username wajib diisi.');
    return res.redirect('/mikrotik');
  }

  const token = crypto.randomBytes(16).toString('hex');
  db.prepare(`
    INSERT INTO mikrotik_routers (user_id, name, host, port, use_tls, username, password_enc, device_id, notify_target, isolir_profile, webhook_token)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(req.user.id, name, host, port, useTls, username, encryptPassword(password), deviceId, notifyTarget, isolirProfile, token);

  setFlash(req, 'success', `Router "${name}" berhasil ditambahkan.`);
  return res.redirect('/mikrotik');
});

router.post('/mikrotik/routers/:id/update', (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) {
    setFlash(req, 'danger', 'Router tidak ditemukan.');
    return res.redirect('/mikrotik');
  }

  const name = String(req.body.name || routerRow.name).trim();
  const host = String(req.body.host || routerRow.host).trim();
  const port = Number(req.body.port || routerRow.port);
  const useTls = req.body.use_tls ? 1 : 0;
  const username = String(req.body.username || routerRow.username).trim();
  const passwordEnc = req.body.password ? encryptPassword(req.body.password) : routerRow.password_enc;
  const deviceId = req.body.device_id ? Number(req.body.device_id) : null;
  const notifyTarget = String(req.body.notify_target || '').trim();
  const notifyLogin = req.body.notify_pppoe_login ? 1 : 0;
  const notifyLogout = req.body.notify_pppoe_logout ? 1 : 0;
  const pollEnabled = req.body.poll_enabled ? 1 : 0;
  const isolirProfile = String(req.body.isolir_profile || routerRow.isolir_profile || 'ISOLIR').trim() || 'ISOLIR';

  db.prepare(`
    UPDATE mikrotik_routers
    SET name = ?, host = ?, port = ?, use_tls = ?, username = ?, password_enc = ?,
        device_id = ?, notify_target = ?, notify_pppoe_login = ?, notify_pppoe_logout = ?, poll_enabled = ?, isolir_profile = ?
    WHERE id = ? AND user_id = ?
  `).run(name, host, port, useTls, username, passwordEnc, deviceId, notifyTarget, notifyLogin, notifyLogout, pollEnabled, isolirProfile, routerRow.id, req.user.id);

  setFlash(req, 'success', `Pengaturan router "${name}" berhasil disimpan.`);
  return res.redirect('/mikrotik');
});

router.post('/mikrotik/routers/:id/test', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');

  try {
    const info = await getRouterOverview(routerRow);
    setFlash(req, 'success', `Terhubung ke ${info.identity} (RouterOS v${info.version} | CPU: ${info.cpuLoad}% | Uptime: ${info.uptime}).`);
  } catch (err) {
    db.prepare("UPDATE mikrotik_routers SET last_status = 'offline', last_checked_at = datetime('now') WHERE id = ?").run(routerRow.id);
    setFlash(req, 'danger', `Gagal terhubung ke ${routerRow.host}: ${err.message}`);
  }
  return res.redirect('/mikrotik');
});

router.post('/mikrotik/routers/:id/delete', (req, res) => {
  db.prepare('DELETE FROM mikrotik_routers WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user.id);
  setFlash(req, 'success', 'Router berhasil dihapus.');
  return res.redirect('/mikrotik');
});

router.get('/mikrotik/routers/:id', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) {
    setFlash(req, 'danger', 'Router tidak ditemukan.');
    return res.redirect('/mikrotik');
  }

  const tab = req.query.tab || 'overview';
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  let overview = null;
  let hotspot = { users: [], active: [], profiles: [] };
  let pppoe = { secrets: [], active: [], profiles: [] };
  let isolirMap = {};
  let connectError = null;

  try {
    overview = await getRouterOverview(routerRow);
    if (tab === 'hotspot') {
      hotspot = await listHotspotData(routerRow);
    } else if (tab === 'pppoe') {
      pppoe = await listPppoeData(routerRow);
      const isolirs = db.prepare('SELECT secret_name, original_profile FROM mikrotik_pppoe_isolirs WHERE router_id = ?').all(routerRow.id);
      isolirMap = Object.fromEntries(isolirs.map((i) => [i.secret_name, i.original_profile]));
    }
  } catch (err) {
    connectError = err.message;
  }

  res.render('mikrotik/manage', {
    title: `MikroTik: ${routerRow.name}`,
    activeMenu: 'mikrotik',
    routerRow,
    tab,
    baseUrl,
    overview,
    hotspot,
    pppoe,
    isolirMap,
    connectError,
  });
});

// ================= HOTSPOT ROUTES =================
router.post('/mikrotik/routers/:id/hotspot/add', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    await createHotspotUser(routerRow, {
      name: String(req.body.name || '').trim(),
      password: String(req.body.password || ''),
      profile: String(req.body.profile || ''),
      limitUptime: String(req.body.limit_uptime || '').trim(),
      comment: String(req.body.comment || '').trim(),
    });
    setFlash(req, 'success', `User Hotspot "${req.body.name}" berhasil dibuat.`);
  } catch (err) {
    setFlash(req, 'danger', `Gagal membuat user Hotspot: ${err.message}`);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=hotspot`);
});

router.post('/mikrotik/routers/:id/hotspot/voucher', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    const codes = await generateHotspotVouchers(routerRow, {
      count: req.body.count,
      prefix: String(req.body.prefix || '').trim(),
      length: req.body.length,
      profile: String(req.body.profile || ''),
      limitUptime: String(req.body.limit_uptime || '').trim(),
    });
    setFlash(req, 'success', `${codes.length} voucher Hotspot berhasil digenerate (${codes.slice(0, 5).join(', ')}...).`);
  } catch (err) {
    setFlash(req, 'danger', `Gagal generate voucher: ${err.message}`);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=hotspot`);
});

router.post('/mikrotik/routers/:id/hotspot/toggle', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    await setHotspotUserDisabled(routerRow, req.body.item_id, req.body.disabled === '1');
    setFlash(req, 'success', 'Status user Hotspot diperbarui.');
  } catch (err) {
    setFlash(req, 'danger', err.message);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=hotspot`);
});

router.post('/mikrotik/routers/:id/hotspot/delete', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    await deleteHotspotUser(routerRow, req.body.item_id);
    setFlash(req, 'success', 'User Hotspot dihapus.');
  } catch (err) {
    setFlash(req, 'danger', err.message);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=hotspot`);
});

router.post('/mikrotik/routers/:id/hotspot/kick', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    await kickHotspotActive(routerRow, req.body.item_id);
    setFlash(req, 'success', 'Sesi Hotspot aktif diputus.');
  } catch (err) {
    setFlash(req, 'danger', err.message);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=hotspot`);
});

// ================= PPPOE ROUTES =================
router.post('/mikrotik/routers/:id/pppoe/add', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    await createPppoeSecret(routerRow, {
      name: String(req.body.name || '').trim(),
      password: String(req.body.password || ''),
      service: String(req.body.service || 'pppoe'),
      profile: String(req.body.profile || ''),
      comment: String(req.body.comment || '').trim(),
    });
    setFlash(req, 'success', `PPPoE Secret "${req.body.name}" berhasil dibuat.`);
  } catch (err) {
    setFlash(req, 'danger', `Gagal membuat PPPoE Secret: ${err.message}`);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=pppoe`);
});

router.post('/mikrotik/routers/:id/pppoe/toggle', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    await setPppoeSecretDisabled(routerRow, req.body.item_id, req.body.disabled === '1');
    setFlash(req, 'success', 'Status PPPoE Secret diperbarui.');
  } catch (err) {
    setFlash(req, 'danger', err.message);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=pppoe`);
});

router.post('/mikrotik/routers/:id/pppoe/isolir', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    const targetProfile = await isolirPppoeSecret(
      routerRow,
      req.body.item_id,
      String(req.body.secret_name || ''),
      String(req.body.current_profile || 'default')
    );
    setFlash(req, 'success', `Pelanggan "${req.body.secret_name}" di-isolir (Profile: ${targetProfile}) & sesi aktif di-kick.`);
  } catch (err) {
    setFlash(req, 'danger', `Gagal isolir: ${err.message}`);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=pppoe`);
});

router.post('/mikrotik/routers/:id/pppoe/restore', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    const restored = await restorePppoeSecret(
      routerRow,
      req.body.item_id,
      String(req.body.secret_name || ''),
      String(req.body.fallback_profile || 'default')
    );
    setFlash(req, 'success', `Isolir "${req.body.secret_name}" dibuka (dikembalikan ke Profile: ${restored}) & sesi aktif di-kick.`);
  } catch (err) {
    setFlash(req, 'danger', `Gagal buka isolir: ${err.message}`);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=pppoe`);
});

router.post('/mikrotik/routers/:id/pppoe/delete', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    await deletePppoeSecret(routerRow, req.body.item_id);
    setFlash(req, 'success', 'PPPoE Secret dihapus.');
  } catch (err) {
    setFlash(req, 'danger', err.message);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=pppoe`);
});

router.post('/mikrotik/routers/:id/pppoe/kick', async (req, res) => {
  const routerRow = getOwnedRouter(req.params.id, req.user.id);
  if (!routerRow) return res.redirect('/mikrotik');
  try {
    await kickPppoeActive(routerRow, req.body.item_id);
    setFlash(req, 'success', 'Sesi PPPoE aktif diputus.');
  } catch (err) {
    setFlash(req, 'danger', err.message);
  }
  return res.redirect(`/mikrotik/routers/${routerRow.id}?tab=pppoe`);
});

export default router;
