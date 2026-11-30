import express from 'express';
import rateLimit from 'express-rate-limit';
import db from '../db/index.js';
import { requireApiKey, requireAuth } from '../middlewares/auth.js';
import {
  checkWhatsAppNumber,
  fetchWhatsAppGroups,
  normalizePhone,
  sendWhatsAppMessage,
} from '../services/whatsapp.js';

const router = express.Router();

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { status: false, message: 'Rate limit terlampaui. Maksimal 120 request/menit.' },
});

function getParam(req, key, fallback = '') {
  return req.body?.[key] ?? req.query?.[key] ?? fallback;
}

function getOwnedConnectedDevice(userId, senderRaw) {
  const sender = normalizePhone(senderRaw);
  if (!sender) return { error: 'Parameter sender wajib diisi.' };
  const device = db.prepare('SELECT * FROM devices WHERE phone = ? AND user_id = ?').get(sender, userId);
  if (!device) return { error: 'Device tidak ditemukan atau bukan milik Anda.' };
  if (device.status !== 'Connected') return { error: `Device ${sender} sedang tidak terhubung (${device.status}).` };
  return { device };
}

router.use('/api', apiLimiter, requireApiKey);

router.get('/api/devices', (req, res) => {
  const devices = db.prepare('SELECT id, name, phone, status, webhook_url, last_connected_at FROM devices WHERE user_id = ?')
    .all(req.apiUser.id);
  return res.json({ status: true, data: devices });
});

router.all('/api/send-message', async (req, res) => {
  const sender = getParam(req, 'sender');
  const number = getParam(req, 'number');
  const message = getParam(req, 'message');

  if (!number || !message) {
    return res.status(400).json({ status: false, message: 'Parameter number dan message wajib diisi.' });
  }

  const { device, error } = getOwnedConnectedDevice(req.apiUser.id, sender);
  if (error) return res.status(400).json({ status: false, message: error });

  try {
    const result = await sendWhatsAppMessage(device, number, { type: 'text', message });
    return res.json({ status: true, message: 'Pesan berhasil dikirim.', data: { id: result?.key?.id } });
  } catch (err) {
    return res.status(500).json({ status: false, message: err.message });
  }
});

router.all('/api/send-media', async (req, res) => {
  const sender = getParam(req, 'sender');
  const number = getParam(req, 'number');
  const media = getParam(req, 'url') || getParam(req, 'media');
  const caption = getParam(req, 'caption');

  if (!number || !media) {
    return res.status(400).json({ status: false, message: 'Parameter number dan url/media wajib diisi.' });
  }

  const { device, error } = getOwnedConnectedDevice(req.apiUser.id, sender);
  if (error) return res.status(400).json({ status: false, message: error });

  try {
    const result = await sendWhatsAppMessage(device, number, { type: 'media', media, caption });
    return res.json({ status: true, message: 'Media berhasil dikirim.', data: { id: result?.key?.id } });
  } catch (err) {
    return res.status(500).json({ status: false, message: err.message });
  }
});

router.all('/api/send-location', async (req, res) => {
  const sender = getParam(req, 'sender');
  const number = getParam(req, 'number');
  const latitude = getParam(req, 'latitude');
  const longitude = getParam(req, 'longitude');
  const name = getParam(req, 'name');
  const address = getParam(req, 'address');

  if (!number || !latitude || !longitude) {
    return res.status(400).json({ status: false, message: 'Parameter number, latitude, dan longitude wajib diisi.' });
  }

  const { device, error } = getOwnedConnectedDevice(req.apiUser.id, sender);
  if (error) return res.status(400).json({ status: false, message: error });

  try {
    const result = await sendWhatsAppMessage(device, number, {
      type: 'location',
      latitude,
      longitude,
      name,
      address,
    });
    return res.json({ status: true, message: 'Lokasi berhasil dikirim.', data: { id: result?.key?.id } });
  } catch (err) {
    return res.status(500).json({ status: false, message: err.message });
  }
});

router.all('/api/send-vcard', async (req, res) => {
  const sender = getParam(req, 'sender');
  const number = getParam(req, 'number');
  const fullName = getParam(req, 'fullName');
  const phoneNumber = getParam(req, 'phoneNumber');
  const org = getParam(req, 'org');

  if (!number || !fullName || !phoneNumber) {
    return res.status(400).json({ status: false, message: 'Parameter number, fullName, dan phoneNumber wajib diisi.' });
  }

  const { device, error } = getOwnedConnectedDevice(req.apiUser.id, sender);
  if (error) return res.status(400).json({ status: false, message: error });

  try {
    const result = await sendWhatsAppMessage(device, number, {
      type: 'vcard',
      fullName,
      phoneNumber,
      org,
    });
    return res.json({ status: true, message: 'vCard berhasil dikirim.', data: { id: result?.key?.id } });
  } catch (err) {
    return res.status(500).json({ status: false, message: err.message });
  }
});

router.all('/api/send-poll', async (req, res) => {
  const sender = getParam(req, 'sender');
  const number = getParam(req, 'number');
  const name = getParam(req, 'name');
  const values = getParam(req, 'values');
  const selectableCount = getParam(req, 'selectableCount', 1);

  if (!number || !name || !values) {
    return res.status(400).json({ status: false, message: 'Parameter number, name, dan values wajib diisi.' });
  }

  const { device, error } = getOwnedConnectedDevice(req.apiUser.id, sender);
  if (error) return res.status(400).json({ status: false, message: error });

  try {
    const result = await sendWhatsAppMessage(device, number, {
      type: 'poll',
      name,
      values,
      selectableCount,
    });
    return res.json({ status: true, message: 'Poll berhasil dikirim.', data: { id: result?.key?.id } });
  } catch (err) {
    return res.status(500).json({ status: false, message: err.message });
  }
});

router.all('/api/check-number', async (req, res) => {
  const sender = getParam(req, 'sender');
  const number = getParam(req, 'number');
  if (!number) {
    return res.status(400).json({ status: false, message: 'Parameter number wajib diisi.' });
  }

  const { device, error } = getOwnedConnectedDevice(req.apiUser.id, sender);
  if (error) return res.status(400).json({ status: false, message: error });

  try {
    const data = await checkWhatsAppNumber(device.phone, number);
    return res.json({ status: true, data });
  } catch (err) {
    return res.status(500).json({ status: false, message: err.message });
  }
});

router.get('/api/groups', async (req, res) => {
  const sender = getParam(req, 'sender');
  const { device, error } = getOwnedConnectedDevice(req.apiUser.id, sender);
  if (error) return res.status(400).json({ status: false, message: error });

  try {
    const groups = await fetchWhatsAppGroups(device.phone);
    return res.json({ status: true, data: groups });
  } catch (err) {
    return res.status(500).json({ status: false, message: err.message });
  }
});

// Web UI: API Docs
router.get('/api-docs', requireAuth, (req, res) => {
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  res.render('api-docs', {
    title: 'REST API Dokumentasi',
    activeMenu: 'api-docs',
    baseUrl,
  });
});

export default router;
