import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { ROLES, SECTIONS, ROLE_SECTIONS } from './db.js';

// Пароли хранятся как scrypt-хэш с солью: «соль:хэш» в hex.
export function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}`;
}
export function checkPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const a = scryptSync(String(password), Buffer.from(salt, 'hex'), 32);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

const SESSION_DAYS = 30;
export const COOKIE = 'ecocars_sid';

export function createSession(db, userId) {
  const token = randomBytes(32).toString('hex');
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, Date.now() + SESSION_DAYS * 86400000);
  return token;
}

export function sessionCookie(req, token, maxAge = SESSION_DAYS * 86400) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted;
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

const readCookie = (req, name) => {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
};

export function currentUser(db, req) {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const row = db.prepare(`SELECT u.id, u.login, u.full_name, u.role, u.sections, u.employee_id, u.active, s.expires_at, s.token FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(token);
  if (!row || row.expires_at < Date.now() || !row.active) return null;
  return { id: row.id, login: row.login, full_name: row.full_name, role: row.role, sections: sectionsOf(row), employee_id: row.employee_id, token: row.token };
}

// Главный админ видит всё; остальным открыто то, что он отметил (или набор по умолчанию для должности).
export function sectionsOf(u) {
  if (u.role === 'director') return Object.keys(SECTIONS);
  let list = null;
  if (Array.isArray(u.sections)) list = u.sections;
  else try { list = u.sections ? JSON.parse(u.sections) : null; } catch { list = null; }
  return (Array.isArray(list) ? list : ROLE_SECTIONS[u.role] ?? []).filter((k) => SECTIONS[k]);
}
export const can = (me, key) => !!me && (me.role === 'director' || (me.sections ?? sectionsOf(me)).includes(key));
export const publicUser = (u) => u && ({ id: u.id, login: u.login, full_name: u.full_name, role: u.role, role_label: ROLES[u.role], sections: sectionsOf(u) });

// Защита от перебора пароля: после 5 неудачных попыток вход с этим логином закрыт на 10 минут.
const failures = new Map();
export function loginAllowed(login) {
  const f = failures.get(login.toLowerCase());
  return !(f && f.count >= 5 && Date.now() - f.since < 600000);
}
export function loginFailed(login) {
  const key = login.toLowerCase();
  const f = failures.get(key);
  if (!f || Date.now() - f.since > 600000) failures.set(key, { count: 1, since: Date.now() });
  else f.count += 1;
}
export const loginOk = (login) => failures.delete(login.toLowerCase());

// Права на старые разделы (из Мероси Сино) задаются по началу пути: какой раздел нужен.
const LEGACY = [
  [/^\/api\/(cash|accounts|transfers|rates)(\/|$)/, ['cash', 'topay']],
  [/^\/api\/(reports|fixed-assets)/, ['reports']],
  [/^\/api\/(employees|employee-|hr)/, ['staff']],
];
export function legacySections(path) {
  for (const [re, keys] of LEGACY) if (re.test(path)) return keys;
  return ['access'];
}
