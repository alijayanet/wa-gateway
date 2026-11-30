import session from 'express-session';
import db from './index.js';

export class SqliteSessionStore extends session.Store {
  constructor(options = {}) {
    super();
    this.ttlMs = (options.ttlSeconds || 7 * 24 * 60 * 60) * 1000;
    this.cleanupInterval = setInterval(() => this.cleanup(), 60 * 60 * 1000);
    this.cleanupInterval.unref();
  }

  get(sid, callback) {
    try {
      const now = Date.now();
      const row = db.prepare('SELECT sess, expired FROM sessions_store WHERE sid = ?').get(sid);
      if (!row) return callback(null, null);
      if (row.expired < now) {
        db.prepare('DELETE FROM sessions_store WHERE sid = ?').run(sid);
        return callback(null, null);
      }
      return callback(null, JSON.parse(row.sess));
    } catch (err) {
      return callback(err);
    }
  }

  set(sid, sess, callback) {
    try {
      const maxAge = sess?.cookie?.maxAge;
      const expired = Date.now() + (typeof maxAge === 'number' ? maxAge : this.ttlMs);
      db.prepare(`
        INSERT INTO sessions_store (sid, sess, expired)
        VALUES (?, ?, ?)
        ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expired = excluded.expired
      `).run(sid, JSON.stringify(sess), expired);
      callback?.(null);
    } catch (err) {
      callback?.(err);
    }
  }

  destroy(sid, callback) {
    try {
      db.prepare('DELETE FROM sessions_store WHERE sid = ?').run(sid);
      callback?.(null);
    } catch (err) {
      callback?.(err);
    }
  }

  touch(sid, sess, callback) {
    this.set(sid, sess, callback);
  }

  cleanup() {
    try {
      db.prepare('DELETE FROM sessions_store WHERE expired < ?').run(Date.now());
    } catch {
      // ignore cleanup error
    }
  }
}
