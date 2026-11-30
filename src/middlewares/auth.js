import db from '../db/index.js';

export function attachUser(req, res, next) {
  res.locals.user = null;
  res.locals.flash = req.session?.flash || null;
  if (req.session) {
    delete req.session.flash;
  }

  if (req.session?.userId) {
    const user = db.prepare('SELECT id, name, email, api_key, role, max_devices, is_active, created_at FROM users WHERE id = ?').get(req.session.userId);
    if (user && user.is_active) {
      req.user = user;
      res.locals.user = user;
    } else {
      req.session.userId = null;
    }
  }
  next();
}

export function setFlash(req, type, message) {
  if (req.session) {
    req.session.flash = { type, message };
  }
}

export function requireAuth(req, res, next) {
  if (!req.user) {
    setFlash(req, 'warning', 'Silakan login terlebih dahulu.');
    return res.redirect('/login');
  }
  next();
}

export function requireGuest(req, res, next) {
  if (req.user) {
    return res.redirect('/dashboard');
  }
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    setFlash(req, 'danger', 'Akses ditolak. Khusus administrator.');
    return res.redirect('/dashboard');
  }
  next();
}

export function requireApiKey(req, res, next) {
  const apiKey = req.headers['x-api-key'] || req.query.api_key || req.body?.api_key;
  if (!apiKey) {
    return res.status(401).json({ status: false, message: 'API key wajib disertakan (api_key atau header x-api-key).' });
  }

  const user = db.prepare('SELECT id, name, email, api_key, role, max_devices, is_active FROM users WHERE api_key = ?').get(String(apiKey));
  if (!user || !user.is_active) {
    return res.status(401).json({ status: false, message: 'API key tidak valid atau akun dinonaktifkan.' });
  }

  req.apiUser = user;
  next();
}
