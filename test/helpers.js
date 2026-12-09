import { createServer } from 'node:http';
import { openDb } from '../db.js';
import { createApp } from '../server.js';

// Сервер в памяти. Первый пользователь (директор) создаётся сразу; call ходит от его имени.
// as(login, password) возвращает такой же call от имени другого пользователя.
export async function start() {
  const server = createServer(createApp(openDb(':memory:')));
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const client = (cookie = '') => {
    const call = async (path, method = 'GET', body) => {
      const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, data: res.status === 204 ? null : await res.json() };
    };
    return call;
  };
  const call = client();
  await call('/api/auth/setup', 'POST', { full_name: 'Директор', login: 'boss', password: 'secret' });
  const as = async (login, password) => {
    const c = client();
    const r = await c('/api/auth/login', 'POST', { login, password });
    if (r.status !== 200) throw new Error(`login ${login}: ${r.status}`);
    return c;
  };
  return { call, as, anon: client(), base, close: () => server.close() };
}
