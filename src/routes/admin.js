import express from 'express';
import db, { getSetting, setSetting } from '../db/index.js';
import { requireAuth, requireAdmin, setFlash } from '../middlewares/auth.js';

const router = express.Router();

router.use('/admin', requireAuth, requireAdmin);

router.get('/admin/users', (req, res) => {
  const users = db.prepare(`
    SELECT u.*,
      (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) AS device_count,
      (SELECT COUNT(*) FROM message_logs m WHERE m.user_id = u.id) AS message_count
    FROM users u
    ORDER BY u.id DESC
  `).all();

  res.render('admin/users', {
    title: 'Manajemen User',
    activeMenu: 'admin-users',
    users,
  });
});

router.post('/admin/users/:id/update', (req, res) => {
  const id = Number(req.params.id);
  const maxDevices = Math.max(0, Number(req.body.max_devices || 1));
  const isActive = req.body.is_active === '1' ? 1 : 0;

  if (id === req.user.id && isActive === 0) {
    setFlash(req, 'danger', 'Anda tidak dapat menonaktifkan akun Anda sendiri.');
    return res.redirect('/admin/users');
  }

  db.prepare('UPDATE users SET max_devices = ?, is_active = ? WHERE id = ?').run(maxDevices, isActive, id);
  setFlash(req, 'success', 'Data user berhasil diperbarui.');
  return res.redirect('/admin/users');
});

router.post('/admin/users/:id/delete', (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) {
    setFlash(req, 'danger', 'Anda tidak dapat menghapus akun Anda sendiri.');
    return res.redirect('/admin/users');
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  setFlash(req, 'success', 'User berhasil dihapus.');
  return res.redirect('/admin/users');
});

router.get('/admin/settings', (req, res) => {
  res.render('admin/settings', {
    title: 'Pengaturan Sistem',
    activeMenu: 'admin-settings',
    settings: {
      app_name: getSetting('app_name', 'WA Gateway'),
      registration_enabled: getSetting('registration_enabled', '1'),
      default_max_devices: getSetting('default_max_devices', '2'),
    },
  });
});

router.post('/admin/settings', (req, res) => {
  const appName = String(req.body.app_name || 'WA Gateway').trim();
  const registrationEnabled = req.body.registration_enabled === '1' ? '1' : '0';
  const defaultMaxDevices = Math.max(1, Number(req.body.default_max_devices || 2));

  setSetting('app_name', appName);
  setSetting('registration_enabled', registrationEnabled);
  setSetting('default_max_devices', defaultMaxDevices);

  setFlash(req, 'success', 'Pengaturan sistem berhasil disimpan.');
  return res.redirect('/admin/settings');
});

export default router;
