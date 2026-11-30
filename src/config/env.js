import 'dotenv/config';
import path from 'path';
import fs from 'fs';

const rootDir = process.cwd();

function resolvePath(p, fallback) {
  const target = p || fallback;
  return path.isAbsolute(target) ? target : path.resolve(rootDir, target);
}

export const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  appName: process.env.APP_NAME || 'WA Gateway',
  appUrl: (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, ''),
  sessionSecret: process.env.SESSION_SECRET || 'change-me-secret',
  dbPath: resolvePath(process.env.DB_PATH, './data/app.sqlite'),
  sessionsDir: resolvePath(process.env.SESSIONS_DIR, './data/sessions'),
  uploadsDir: resolvePath(process.env.UPLOADS_DIR, './data/uploads'),
  adminEmail: process.env.ADMIN_EMAIL || 'admin@admin.com',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
};

// Ensure data directories exist
for (const dir of [path.dirname(config.dbPath), config.sessionsDir, config.uploadsDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
