import express from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import db, { generateApiKey, getSetting } from '../db/index.js';
import { requireAuth, requireGuest, setFlash } from '../middlewares/auth.js';

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Terlalu banyak percobaan. Silakan coba lagi beberapa menit lagi.',
});

router.get('/', (req, res) => {
  return res.redirect(req.user ? '/dashboard' : '/login');
});

router.get('/login', requireGuest, (req, res) => {
  res.render('auth/login', {
    layout: 'layouts/auth',
    title: 'Login',
    registrationEnabled: getSetting('registration_enabled', '1') === '1',
  });
});

router.post('/login', requireGuest, authLimiter, (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  if (!email || !password) {
    setFlash(req, 'danger', 'Email dan password wajib diisi.');
    return res.redirect('/login');
  }

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    setFlash(req, 'danger', 'Email atau password salah.');
    return res.redirect('/login');
  }

  if (!user.is_active) {
    setFlash(req, 'danger', 'Akun Anda sedang dinonaktifkan oleh administrator.');
    return res.redirect('/login');
  }

  req.session.userId = user.id;
  setFlash(req, 'success', `Selamat datang kembali, ${user.name}!`);
  return req.session.save(() => res.redirect('/dashboard'));
});

router.get('/register', requireGuest, (req, res) => {
  if (getSetting('registration_enabled', '1') !== '1') {
    setFlash(req, 'warning', 'Pendaftaran akun baru saat ini sedang ditutup.');
    return res.redirect('/login');
  }
  res.render('auth/register', {
    layout: 'layouts/auth',
    title: 'Register',
  });
});

router.post('/register', requireGuest, authLimiter, (req, res) => {
  if (getSetting('registration_enabled', '1') !== '1') {
    setFlash(req, 'warning', 'Pendaftaran akun baru saat ini sedang ditutup.');
    return res.redirect('/login');
  }

  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const confirmPassword = String(req.body.password_confirmation || '');

  if (!name || !email || password.length < 6) {
    setFlash(req, 'danger', 'Nama, email valid, dan password minimal 6 karakter wajib diisi.');
    return res.redirect('/register');
  }

  if (password !== confirmPassword) {
    setFlash(req, 'danger', 'Konfirmasi password tidak cocok.');
    return res.redirect('/register');
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    setFlash(req, 'danger', 'Email sudah terdaftar.');
    return res.redirect('/register');
  }

  const hash = bcrypt.hashSync(password, 10);
  const apiKey = generateApiKey();
  const defaultMaxDevices = Number(getSetting('default_max_devices', '2')) || 2;

  const info = db.prepare(`
    INSERT INTO users (name, email, password_hash, api_key, role, max_devices, is_active)
    VALUES (?, ?, ?, ?, 'user', ?, 1)
  `).run(name, email, hash, apiKey, defaultMaxDevices);

  req.session.userId = info.lastInsertRowid;
  setFlash(req, 'success', 'Registrasi berhasil! Akun Anda siap digunakan.');
  return req.session.save(() => res.redirect('/dashboard'));
});

router.post('/logout', requireAuth, (req, res) => {
  req.session.destroy(() => {
    res.redirect('/login');
  });
});

router.get('/profile', requireAuth, (req, res) => {
  res.render('profile', {
    title: 'Profil & API Key',
    activeMenu: 'profile',
  });
});

router.post('/profile/update', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();

  if (!name || !email || !email.includes('@')) {
    setFlash(req, 'danger', 'Nama dan email yang valid wajib diisi.');
    return res.redirect('/profile');
  }

  const used = db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(email, req.user.id);
  if (used) {
    setFlash(req, 'danger', 'Email tersebut sudah digunakan oleh akun lain.');
    return res.redirect('/profile');
  }

  db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(name, email, req.user.id);
  setFlash(req, 'success', 'Profil (Nama & Email) berhasil diperbarui.');
  return res.redirect('/profile');
});

router.post('/profile/password', requireAuth, (req, res) => {
  const currentPassword = String(req.body.current_password || '');
  const newPassword = String(req.body.new_password || '');
  const confirmPassword = String(req.body.new_password_confirmation || '');

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!bcrypt.compareSync(currentPassword, user.password_hash)) {
    setFlash(req, 'danger', 'Password saat ini salah.');
    return res.redirect('/profile');
  }

  if (newPassword.length < 6 || newPassword !== confirmPassword) {
    setFlash(req, 'danger', 'Password baru minimal 6 karakter dan harus sama dengan konfirmasi.');
    return res.redirect('/profile');
  }

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.user.id);
  setFlash(req, 'success', 'Password berhasil diperbarui.');
  return res.redirect('/profile');
});

router.post('/profile/regenerate-key', requireAuth, (req, res) => {
  const newKey = generateApiKey();
  db.prepare('UPDATE users SET api_key = ? WHERE id = ?').run(newKey, req.user.id);
  setFlash(req, 'success', 'API Key baru berhasil dibuat.');
  return res.redirect('/profile');
});

export default router;
