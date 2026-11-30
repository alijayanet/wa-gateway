import express from 'express';
import db from '../db/index.js';
import { requireAuth, setFlash } from '../middlewares/auth.js';
import { connectDevice, disconnectDevice, normalizePhone, sendWhatsAppMessage } from '../services/whatsapp.js';

const router = express.Router();
router.use(['/dashboard', '/devices', '/test-message'], requireAuth);

router.get('/dashboard', (req, res) => {
  const stats = {
    devicesTotal: db.prepare('SELECT COUNT(*) AS c FROM devices WHERE user_id = ?').get(req.user.id).c,
    devicesConnected: db.prepare("SELECT COUNT(*) AS c FROM devices WHERE user_id = ? AND status = 'Connected'").get(req.user.id).c,
    contactsTotal: db.prepare('SELECT COUNT(*) AS c FROM contacts WHERE user_id = ?').get(req.user.id).c,
    messagesSent: db.prepare("SELECT COUNT(*) AS c FROM message_logs WHERE user_id = ? AND direction = 'outbound' AND status = 'sent'").get(req.user.id).c,
  };
  const recentLogs = db.prepare(`
    SELECT m.*, d.phone AS device_phone
    FROM message_logs m
    LEFT JOIN devices d ON d.id = m.device_id
    WHERE m.user_id = ?
    ORDER BY m.id DESC
    LIMIT 10
  `).all(req.user.id);

  res.render('dashboard', {
    title: 'Dashboard',
    activeMenu: 'dashboard',
    stats,
    recentLogs,
  });
});

router.get('/devices', (req, res) => {
  const devices = db.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY id DESC').all(req.user.id);
  res.render('devices', {
    title: 'Devices',
    activeMenu: 'devices',
    devices,
  });
});

router.post('/devices', (req, res) => {
  const name = String(req.body.name || '').trim();
  const phone = normalizePhone(req.body.phone);
  const webhookUrl = String(req.body.webhook_url || '').trim();

  if (!name || !phone || phone.length < 8) {
    setFlash(req, 'danger', 'Nama device dan nomor WhatsApp valid wajib diisi.');
    return res.redirect('/devices');
  }

  const currentCount = db.prepare('SELECT COUNT(*) AS c FROM devices WHERE user_id = ?').get(req.user.id).c;
  if (currentCount >= req.user.max_devices) {
    setFlash(req, 'danger', `Batas maksimal device Anda (${req.user.max_devices}) sudah tercapai.`);
    return res.redirect('/devices');
  }

  const exists = db.prepare('SELECT id FROM devices WHERE phone = ?').get(phone);
  if (exists) {
    setFlash(req, 'danger', 'Nomor WhatsApp tersebut sudah terdaftar di sistem.');
    return res.redirect('/devices');
  }

  db.prepare(`
    INSERT INTO devices (user_id, name, phone, webhook_url)
    VALUES (?, ?, ?, ?)
  `).run(req.user.id, name, phone, webhookUrl);

  setFlash(req, 'success', 'Device berhasil ditambahkan. Silakan scan QR atau gunakan Pairing Code.');
  return res.redirect('/devices');
});

router.post('/devices/:id/settings', (req, res) => {
  const id = Number(req.params.id);
  const device = db.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?').get(id, req.user.id);
  if (!device) {
    setFlash(req, 'danger', 'Device tidak ditemukan.');
    return res.redirect('/devices');
  }

  const webhookUrl = String(req.body.webhook_url || '').trim();
  const delaySeconds = Math.max(0, Number(req.body.delay_seconds || 2));
  const autoRead = req.body.auto_read ? 1 : 0;
  const autoRejectCall = req.body.auto_reject_call ? 1 : 0;
  const typingIndicator = req.body.typing_indicator ? 1 : 0;

  db.prepare(`
    UPDATE devices
    SET webhook_url = ?, delay_seconds = ?, auto_read = ?, auto_reject_call = ?, typing_indicator = ?
    WHERE id = ? AND user_id = ?
  `).run(webhookUrl, delaySeconds, autoRead, autoRejectCall, typingIndicator, id, req.user.id);

  setFlash(req, 'success', `Pengaturan device ${device.phone} diperbarui.`);
  return res.redirect('/devices');
});

router.post('/devices/:id/logout', async (req, res) => {
  const id = Number(req.params.id);
  const device = db.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?').get(id, req.user.id);
  if (device) {
    await disconnectDevice(device.phone, true);
    setFlash(req, 'success', `Device ${device.phone} berhasil logout.`);
  }
  return res.redirect('/devices');
});

router.post('/devices/:id/delete', async (req, res) => {
  const id = Number(req.params.id);
  const device = db.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?').get(id, req.user.id);
  if (device) {
    await disconnectDevice(device.phone, true);
    db.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?').run(id, req.user.id);
    setFlash(req, 'success', `Device ${device.phone} berhasil dihapus.`);
  }
  return res.redirect('/devices');
});

router.get('/devices/:phone/scan', (req, res) => {
  const phone = normalizePhone(req.params.phone);
  const device = db.prepare('SELECT * FROM devices WHERE phone = ? AND user_id = ?').get(phone, req.user.id);
  if (!device) {
    setFlash(req, 'danger', 'Device tidak ditemukan.');
    return res.redirect('/devices');
  }
  const mode = req.query.mode === 'pairing' ? 'pairing' : 'qr';
  res.render('scan', {
    title: `Hubungkan ${device.phone}`,
    activeMenu: 'devices',
    device,
    mode,
  });
});

router.get('/test-message', (req, res) => {
  const devices = db.prepare("SELECT * FROM devices WHERE user_id = ? AND status = 'Connected' ORDER BY id DESC").all(req.user.id);
  res.render('test-message', {
    title: 'Test Kirim Pesan',
    activeMenu: 'test-message',
    devices,
  });
});

router.post('/test-message', async (req, res) => {
  const deviceId = Number(req.body.device_id);
  const to = String(req.body.to || '').trim();
  const type = String(req.body.type || 'text');
  const device = db.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?').get(deviceId, req.user.id);

  if (!device) {
    setFlash(req, 'danger', 'Device tidak valid.');
    return res.redirect('/test-message');
  }

  try {
    await sendWhatsAppMessage(device, to, {
      type,
      message: req.body.message,
      media: req.body.media,
      caption: req.body.caption,
      latitude: req.body.latitude,
      longitude: req.body.longitude,
      name: req.body.name,
      address: req.body.address,
      fullName: req.body.fullName,
      phoneNumber: req.body.phoneNumber,
      values: req.body.values,
    });
    setFlash(req, 'success', `Pesan berhasil dikirim ke ${to}.`);
  } catch (err) {
    setFlash(req, 'danger', `Gagal mengirim pesan: ${err.message}`);
  }
  return res.redirect('/test-message');
});

export { connectDevice };
export default router;
