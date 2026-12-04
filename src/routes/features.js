import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import db from '../db/index.js';
import { config } from '../config/env.js';
import { requireAuth, setFlash } from '../middlewares/auth.js';
import { fetchWhatsAppGroups, normalizePhone } from '../services/whatsapp.js';

const router = express.Router();
router.use(['/autoreplies', '/phonebook', '/campaigns', '/logs'], requireAuth);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, config.uploadsDir),
  filename: (req, file, cb) => {
    const safeName = `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    cb(null, safeName);
  },
});
const upload = multer({ storage, limits: { fileSize: 15 * 1024 * 1024 } });

// ================= AUTO REPLY =================
router.get('/autoreplies', (req, res) => {
  const devices = db.prepare('SELECT id, name, phone FROM devices WHERE user_id = ?').all(req.user.id);
  const autoreplies = db.prepare(`
    SELECT a.*, d.name AS device_name, d.phone AS device_phone
    FROM autoreplies a
    JOIN devices d ON d.id = a.device_id
    WHERE a.user_id = ?
    ORDER BY a.id DESC
  `).all(req.user.id);

  res.render('autoreplies', {
    title: 'Auto Reply',
    activeMenu: 'autoreplies',
    devices,
    autoreplies,
  });
});

router.post('/autoreplies', upload.single('media'), (req, res) => {
  const deviceId = Number(req.body.device_id);
  const keyword = String(req.body.keyword || '').trim();
  const matchType = req.body.match_type === 'equal' ? 'equal' : 'contain';
  const replyType = req.body.reply_type === 'media' ? 'media' : 'text';
  const replyText = String(req.body.reply_text || '').trim();
  const mediaPath = req.file ? req.file.path : '';

  const device = db.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').get(deviceId, req.user.id);
  if (!device || !keyword) {
    setFlash(req, 'danger', 'Device dan keyword wajib diisi.');
    return res.redirect('/autoreplies');
  }

  db.prepare(`
    INSERT INTO autoreplies (user_id, device_id, keyword, match_type, reply_type, reply_text, media_path)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(req.user.id, deviceId, keyword, matchType, replyType, replyText, mediaPath);

  setFlash(req, 'success', 'Aturan Auto Reply berhasil ditambahkan.');
  return res.redirect('/autoreplies');
});

router.post('/autoreplies/:id/toggle', (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT is_active FROM autoreplies WHERE id = ? AND user_id = ?').get(id, req.user.id);
  if (row) {
    db.prepare('UPDATE autoreplies SET is_active = ? WHERE id = ? AND user_id = ?').run(row.is_active ? 0 : 1, id, req.user.id);
  }
  return res.redirect('/autoreplies');
});

router.post('/autoreplies/:id/delete', (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT media_path FROM autoreplies WHERE id = ? AND user_id = ?').get(id, req.user.id);
  if (row) {
    if (row.media_path && fs.existsSync(row.media_path)) {
      fs.unlinkSync(row.media_path);
    }
    db.prepare('DELETE FROM autoreplies WHERE id = ? AND user_id = ?').run(id, req.user.id);
    setFlash(req, 'success', 'Auto Reply dihapus.');
  }
  return res.redirect('/autoreplies');
});

// ================= PHONEBOOK =================
router.get('/phonebook', (req, res) => {
  const selectedTagId = req.query.tag_id ? Number(req.query.tag_id) : null;
  const tags = db.prepare(`
    SELECT t.*, (SELECT COUNT(*) FROM contacts c WHERE c.tag_id = t.id) AS contact_count
    FROM tags t
    WHERE t.user_id = ?
    ORDER BY t.name ASC
  `).all(req.user.id);

  const contacts = selectedTagId
    ? db.prepare('SELECT c.*, t.name AS tag_name FROM contacts c LEFT JOIN tags t ON t.id = c.tag_id WHERE c.user_id = ? AND c.tag_id = ? ORDER BY c.id DESC').all(req.user.id, selectedTagId)
    : db.prepare('SELECT c.*, t.name AS tag_name FROM contacts c LEFT JOIN tags t ON t.id = c.tag_id WHERE c.user_id = ? ORDER BY c.id DESC LIMIT 200').all(req.user.id);

  const connectedDevices = db.prepare("SELECT id, name, phone FROM devices WHERE user_id = ? AND status = 'Connected'").all(req.user.id);

  res.render('phonebook', {
    title: 'Phonebook & Kontak',
    activeMenu: 'phonebook',
    tags,
    contacts,
    selectedTagId,
    connectedDevices,
  });
});

router.post('/phonebook/tags', (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) {
    setFlash(req, 'danger', 'Nama tag/grup wajib diisi.');
    return res.redirect('/phonebook');
  }
  try {
    db.prepare('INSERT INTO tags (user_id, name) VALUES (?, ?)').run(req.user.id, name);
    setFlash(req, 'success', `Tag "${name}" berhasil dibuat.`);
  } catch {
    setFlash(req, 'warning', 'Tag dengan nama tersebut sudah ada.');
  }
  return res.redirect('/phonebook');
});

router.post('/phonebook/tags/:id/delete', (req, res) => {
  db.prepare('DELETE FROM tags WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user.id);
  setFlash(req, 'success', 'Tag dan kontaknya berhasil dihapus.');
  return res.redirect('/phonebook');
});

router.post('/phonebook/contacts', (req, res) => {
  const tagId = req.body.tag_id ? Number(req.body.tag_id) : null;
  const name = String(req.body.name || '').trim();
  const phone = req.body.phone?.includes('@g.us') ? String(req.body.phone).trim() : normalizePhone(req.body.phone);

  if (!name || !phone) {
    setFlash(req, 'danger', 'Nama dan nomor wajib diisi.');
    return res.redirect('/phonebook');
  }

  try {
    db.prepare('INSERT INTO contacts (user_id, tag_id, name, phone) VALUES (?, ?, ?, ?)').run(req.user.id, tagId, name, phone);
    setFlash(req, 'success', 'Kontak berhasil ditambahkan.');
  } catch {
    setFlash(req, 'warning', 'Nomor tersebut sudah ada di tag yang dipilih.');
  }
  return res.redirect(tagId ? `/phonebook?tag_id=${tagId}` : '/phonebook');
});

router.post('/phonebook/contacts/import', upload.single('csv_file'), (req, res) => {
  const tagId = req.body.tag_id ? Number(req.body.tag_id) : null;
  if (!req.file) {
    setFlash(req, 'danger', 'File CSV wajib diunggah.');
    return res.redirect('/phonebook');
  }

  const raw = fs.readFileSync(req.file.path, 'utf8');
  fs.unlinkSync(req.file.path);

  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const insertStmt = db.prepare('INSERT OR IGNORE INTO contacts (user_id, tag_id, name, phone) VALUES (?, ?, ?, ?)');
  let imported = 0;

  const insertMany = db.transaction((rows) => {
    for (const line of rows) {
      const [col1, col2] = line.split(/[,;]/).map((s) => s?.replace(/^"|"$/g, '').trim());
      if (!col1 || !col2) continue;
      if (col1.toLowerCase() === 'name' || col1.toLowerCase() === 'nama') continue;
      const phone = col2.includes('@g.us') ? col2 : normalizePhone(col2);
      if (phone.length < 8) continue;
      const info = insertStmt.run(req.user.id, tagId, col1, phone);
      if (info.changes > 0) imported++;
    }
  });
  insertMany(lines);

  setFlash(req, 'success', `${imported} kontak berhasil diimpor dari CSV.`);
  return res.redirect(tagId ? `/phonebook?tag_id=${tagId}` : '/phonebook');
});

router.get('/phonebook/export', (req, res) => {
  const tagId = req.query.tag_id ? Number(req.query.tag_id) : null;
  const rows = tagId
    ? db.prepare('SELECT name, phone FROM contacts WHERE user_id = ? AND tag_id = ?').all(req.user.id, tagId)
    : db.prepare('SELECT name, phone FROM contacts WHERE user_id = ?').all(req.user.id);

  const csv = ['name,phone', ...rows.map((r) => `"${r.name.replace(/"/g, '""')}","${r.phone}"`)].join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="contacts.csv"');
  return res.send(csv);
});

router.post('/phonebook/fetch-groups', async (req, res) => {
  const deviceId = Number(req.body.device_id);
  const device = db.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?').get(deviceId, req.user.id);
  if (!device) {
    setFlash(req, 'danger', 'Device tidak ditemukan.');
    return res.redirect('/phonebook');
  }

  try {
    const groups = await fetchWhatsAppGroups(device.phone);
    const tagName = `Grup WA (${device.phone})`;
    db.prepare('INSERT OR IGNORE INTO tags (user_id, name) VALUES (?, ?)').run(req.user.id, tagName);
    const tag = db.prepare('SELECT id FROM tags WHERE user_id = ? AND name = ?').get(req.user.id, tagName);

    const insertContact = db.prepare('INSERT OR IGNORE INTO contacts (user_id, tag_id, name, phone) VALUES (?, ?, ?, ?)');
    const tx = db.transaction((list) => {
      for (const g of list) {
        insertContact.run(req.user.id, tag.id, g.subject || 'Group', g.id);
      }
    });
    tx(groups);

    setFlash(req, 'success', `${groups.length} grup WhatsApp berhasil diambil ke tag "${tagName}".`);
  } catch (err) {
    setFlash(req, 'danger', `Gagal mengambil grup: ${err.message}`);
  }
  return res.redirect('/phonebook');
});

router.post('/phonebook/contacts/:id/delete', (req, res) => {
  db.prepare('DELETE FROM contacts WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user.id);
  return res.redirect('/phonebook');
});

// ================= CAMPAIGNS / BLAST =================
router.get('/campaigns', (req, res) => {
  const devices = db.prepare('SELECT id, name, phone, status FROM devices WHERE user_id = ?').all(req.user.id);
  const tags = db.prepare(`
    SELECT t.id, t.name, (SELECT COUNT(*) FROM contacts c WHERE c.tag_id = t.id) AS contact_count
    FROM tags t WHERE t.user_id = ?
  `).all(req.user.id);
  const campaigns = db.prepare(`
    SELECT c.*, d.phone AS device_phone, t.name AS tag_name
    FROM campaigns c
    LEFT JOIN devices d ON d.id = c.device_id
    LEFT JOIN tags t ON t.id = c.tag_id
    WHERE c.user_id = ?
    ORDER BY c.id DESC
  `).all(req.user.id);

  res.render('campaigns', {
    title: 'Campaign / Blast',
    activeMenu: 'campaigns',
    devices,
    tags,
    campaigns,
  });
});

function parseWibToUtcSql(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;
  const normalized = raw.length === 16 ? `${raw}:00` : raw;
  const dt = new Date(`${normalized.replace(' ', 'T')}+07:00`);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString().slice(0, 19).replace('T', ' ');
}

router.post('/campaigns', upload.single('media'), (req, res) => {
  const name = String(req.body.name || '').trim();
  const deviceId = Number(req.body.device_id);
  const tagId = Number(req.body.tag_id);
  const messageType = req.body.message_type === 'media' ? 'media' : 'text';
  const messageText = String(req.body.message_text || '').trim();
  const delaySeconds = Math.max(1, Number(req.body.delay_seconds || 5));
  const delayMaxSeconds = Math.max(delaySeconds, Number(req.body.delay_max_seconds || delaySeconds + 10));
  const scheduledAt = parseWibToUtcSql(req.body.scheduled_at);
  const mediaPath = req.file ? req.file.path : '';

  const device = db.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').get(deviceId, req.user.id);
  const contacts = db.prepare('SELECT name, phone FROM contacts WHERE user_id = ? AND tag_id = ?').all(req.user.id, tagId);

  if (!name || !device || contacts.length === 0) {
    setFlash(req, 'danger', 'Nama campaign, device valid, dan tag yang memiliki kontak wajib dipilih.');
    return res.redirect('/campaigns');
  }

  const createTx = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO campaigns (user_id, device_id, tag_id, name, message_type, message_text, media_path, delay_seconds, delay_max_seconds, scheduled_at, total_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?)
    `).run(req.user.id, deviceId, tagId, name, messageType, messageText, mediaPath, delaySeconds, delayMaxSeconds, scheduledAt, contacts.length);

    const campaignId = info.lastInsertRowid;
    const insertMsg = db.prepare('INSERT INTO campaign_messages (campaign_id, recipient_name, recipient_phone) VALUES (?, ?, ?)');
    for (const c of contacts) {
      insertMsg.run(campaignId, c.name, c.phone);
    }
  });
  createTx();

  setFlash(req, 'success', `Campaign "${name}" dijadwalkan untuk ${contacts.length} kontak.`);
  return res.redirect('/campaigns');
});

router.post('/campaigns/:id/pause', (req, res) => {
  db.prepare("UPDATE campaigns SET status = 'paused' WHERE id = ? AND user_id = ? AND status IN ('pending', 'processing')")
    .run(Number(req.params.id), req.user.id);
  return res.redirect('/campaigns');
});

router.post('/campaigns/:id/resume', (req, res) => {
  db.prepare("UPDATE campaigns SET status = 'pending' WHERE id = ? AND user_id = ? AND status = 'paused'")
    .run(Number(req.params.id), req.user.id);
  return res.redirect('/campaigns');
});

router.post('/campaigns/:id/delete', (req, res) => {
  const row = db.prepare('SELECT media_path FROM campaigns WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
  if (row) {
    if (row.media_path && fs.existsSync(row.media_path)) {
      fs.unlinkSync(row.media_path);
    }
    db.prepare('DELETE FROM campaigns WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user.id);
  }
  return res.redirect('/campaigns');
});

// ================= MESSAGE LOGS =================
router.get('/logs', (req, res) => {
  const logs = db.prepare(`
    SELECT m.*, d.phone AS device_phone
    FROM message_logs m
    LEFT JOIN devices d ON d.id = m.device_id
    WHERE m.user_id = ?
    ORDER BY m.id DESC
    LIMIT 200
  `).all(req.user.id);

  res.render('logs', {
    title: 'Riwayat Pesan',
    activeMenu: 'logs',
    logs,
  });
});

router.post('/logs/clear', (req, res) => {
  db.prepare('DELETE FROM message_logs WHERE user_id = ?').run(req.user.id);
  setFlash(req, 'success', 'Riwayat pesan berhasil dibersihkan.');
  return res.redirect('/logs');
});

export default router;
