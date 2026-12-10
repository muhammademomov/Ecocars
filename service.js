import { REPAIR_STATUSES, STATUS_OWNER, PAY_STATUSES, ROLES, SECTIONS, ROLE_SECTIONS } from './db.js';
import { hashPassword, checkPassword, createSession, sessionCookie, publicUser, loginAllowed, loginFailed, loginOk, sectionsOf, can } from './auth.js';

// Какой раздел нужен для запроса (см. SECTIONS в db.js). 'any' — любому, кто вошёл.
const ALL = 'any';
const OFFICE = ['repairs'];
const MONEY = ['topay'];
const ACCESS = ['access'];
const FINAL = ['closed', 'issued', 'refused'];

export const DEFAULT_SETTINGS = {
  company_name: 'EcoCars',
  company_details: 'г. Душанбе\nИНН: \nТел.: ',
  prepay_percent: 50,
  warranty: '30 дней на работы, на запчасти по гарантии производителя',
  sms_mode: 'off',
  sms_url: '',
  sms_method: 'GET',
  sms_body: '',
  sms_templates: {
    accepted: '{компания}: ваш {авто} принят в сервис, заявка №{номер}. Мы позвоним после осмотра.',
    price: '{компания}: осмотр {авто} готов. Стоимость ремонта {сумма} сомони, предоплата {предоплата} сомони.',
    parts: '{компания}: для ремонта {авто} нужна запчасть. Доплата {доплата} сомони. Пожалуйста, перезвоните нам.',
    ready: '{компания}: ваш {авто} готов! К оплате {остаток} сомони. Ждём вас.',
  },
  contract_template: `ДОГОВОР № {номер} на ремонт и обслуживание автомобиля

г. Душанбе                                                       {дата}

{компания}, далее «Исполнитель», и {клиент}, дата рождения {дата_рождения}, паспорт {паспорт}, телефон {телефон}, далее «Заказчик», заключили договор:

1. Заказчик передаёт, а Исполнитель принимает для ремонта автомобиль {авто}, VIN {vin}, госномер {госномер}, техпаспорт {техпаспорт}, пробег {пробег} км.
2. Исполнитель выполняет работы и устанавливает запчасти по списку:
{работы}
Итого: {сумма} сомони. Предоплата: {предоплата} сомони.
3. Если в ходе ремонта понадобятся дополнительные запчасти или работы, Исполнитель согласует их стоимость с Заказчиком до выполнения. Без согласия Заказчика дополнительные работы не выполняются.
4. Остаток оплачивается при получении автомобиля.
5. Гарантия: {гарантия}.
6. Заказчик подтверждает, что ознакомился с условиями и согласен с ними.

Исполнитель: {компания}, {администратор}
Заказчик: {клиент}`,
};

export function serviceRoutes(c) {
  const { db, tx, HttpError, Reply, str, num, date, todayStr, cents, insertCash, cashFields } = c;
  const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
  const text = (v, max = 2000) => String(v ?? '').trim().slice(0, max);

  // ---------- Настройки ----------
  const settings = () => {
    const row = db.prepare("SELECT value FROM app_meta WHERE key = 'settings'").get();
    const saved = row ? JSON.parse(row.value) : {};
    return { ...DEFAULT_SETTINGS, ...saved, sms_templates: { ...DEFAULT_SETTINGS.sms_templates, ...(saved.sms_templates ?? {}) } };
  };

  // ---------- Пользователи ----------
  const userFields = (body, existing) => {
    const role = String(body.role ?? existing?.role ?? '');
    if (!ROLES[role]) throw new HttpError(400, 'Выберите роль');
    const login = str(body.login ?? existing?.login, 'Логин').toLowerCase();
    if (!/^[a-z0-9_.-]{3,30}$/.test(login)) throw new HttpError(400, 'Логин: 3–30 латинских букв или цифр');
    const password = String(body.password ?? '');
    if ((!existing || password) && password.length < 4) throw new HttpError(400, 'Пароль: не короче 4 символов');
    let sections = existing?.sections ?? null;
    if (body.sections !== undefined) {
      if (!Array.isArray(body.sections)) throw new HttpError(400, 'Разделы указаны неверно');
      sections = JSON.stringify([...new Set(body.sections.filter((k) => SECTIONS[k]))]);
    }
    if (role === 'director') sections = null; // главному админу открыто всё
    else if (sections && !JSON.parse(sections).length) throw new HttpError(400, 'Отметьте хотя бы один раздел');
    // логин мастера связан с сотрудником: так CRM знает, какие машины его
    let employee_id = existing?.employee_id ?? null;
    if (body.employee_id !== undefined) {
      employee_id = body.employee_id ? Number(body.employee_id) : null;
      if (employee_id && !db.prepare('SELECT 1 FROM employees WHERE id = ?').get(employee_id)) throw new HttpError(400, 'Сотрудник не найден');
    }
    return { login, full_name: str(body.full_name ?? existing?.full_name, 'Имя'), role, phone: text(body.phone ?? existing?.phone, 30), password, sections, employee_id };
  };
  const loginReply = (req, user) => new Reply(200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(req, createSession(db, user.id)) });

  // ---------- Клиенты и машины ----------
  const fullName = (cl) => [cl.last_name, cl.first_name, cl.middle_name].filter(Boolean).join(' ');
  const carTitle = (car) => [car.brand, car.model, car.year].filter(Boolean).join(' ');
  const clientFields = (b) => ({
    last_name: str(b.last_name, 'Фамилия'), first_name: str(b.first_name, 'Имя'), middle_name: text(b.middle_name, 60),
    birth_date: date(b.birth_date, 'Дата рождения', { optional: true }),
    phone: str(b.phone, 'Телефон').slice(0, 30), passport: text(b.passport, 40), passport_issued: text(b.passport_issued, 200),
    address: text(b.address, 200), note: text(b.note, 1000),
  });
  const carFields = (b) => {
    const vin = text(b.vin, 17).toUpperCase().replace(/\s/g, '');
    if (vin && !/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) throw new HttpError(400, 'VIN-код: 17 латинских букв и цифр (без I, O, Q)');
    const year = b.year === '' || b.year == null ? null : Number(b.year);
    if (year !== null && !(Number.isInteger(year) && year >= 1980 && year <= 2100)) throw new HttpError(400, 'Год выпуска указан неверно');
    return { brand: str(b.brand, 'Марка'), model: text(b.model, 60), year, vin, plate: text(b.plate, 20).toUpperCase(), tech_passport: text(b.tech_passport, 40), color: text(b.color, 30) };
  };
  const insertClient = (f) => Number(db.prepare(`INSERT INTO clients (last_name, first_name, middle_name, birth_date, phone, passport, passport_issued, address, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(f.last_name, f.first_name, f.middle_name, f.birth_date, f.phone, f.passport, f.passport_issued, f.address, f.note).lastInsertRowid);
  const insertCar = (clientId, f) => {
    if (f.vin) {
      const dup = db.prepare('SELECT id, client_id FROM cars WHERE vin = ?').get(f.vin);
      if (dup) throw new HttpError(409, dup.client_id === clientId ? 'Эта машина уже есть у клиента' : 'Машина с таким VIN уже записана на другого клиента');
    }
    return Number(db.prepare('INSERT INTO cars (client_id, brand, model, year, vin, plate, tech_passport, color) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(clientId, f.brand, f.model, f.year, f.vin, f.plate, f.tech_passport, f.color).lastInsertRowid);
  };
  const getClient = (id) => db.prepare('SELECT * FROM clients WHERE id = ?').get(id) ?? (() => { throw new HttpError(404, 'Клиент не найден'); })();
  const clientView = (cl) => ({ ...cl, full_name: fullName(cl), cars: db.prepare('SELECT * FROM cars WHERE client_id = ? ORDER BY id').all(cl.id).map((x) => ({ ...x, title: carTitle(x) })) });

  // ---------- Заявки ----------
  const getRepair = (id) => db.prepare('SELECT * FROM repairs WHERE id = ?').get(id) ?? (() => { throw new HttpError(404, 'Заявка не найдена'); })();
  const items = (id) => db.prepare('SELECT * FROM repair_items WHERE repair_id = ? ORDER BY id').all(id).map((i) => ({ ...i, sum: cents(i.quantity * i.price) }));
  const paidOf = (id) => db.prepare("SELECT COALESCE(SUM(amount_tjs), 0) AS s FROM cash_entries WHERE repair_id = ? AND kind = 'income'").get(id).s;
  const money = (r) => {
    const list = items(r.id);
    const total = cents(list.filter((i) => i.stage !== 'parts_pending').reduce((t, i) => t + i.sum, 0));
    const pending = cents(list.filter((i) => i.stage === 'parts_pending').reduce((t, i) => t + i.sum, 0));
    const paid = cents(paidOf(r.id));
    const due = PAY_STATUSES[r.status] ? Math.max(0, cents(r.pay_target - paid)) : 0;
    return { items: list, total, pending_total: pending, paid, due, balance: cents(total - paid) };
  };
  // Мастера — сотрудники из «Сотрудники и зарплата», у которых в должности есть слово «мастер».
  const masters = () => db.prepare('SELECT id, full_name, position FROM employees WHERE dismissed_at IS NULL ORDER BY full_name').all()
    .filter((e) => /мастер/i.test(e.position)).map((e) => ({ id: e.id, full_name: e.full_name, position: e.position }));
  const isMaster = (id) => masters().some((m) => m.id === Number(id));
  const masterName = (id) => (id ? db.prepare('SELECT full_name FROM employees WHERE id = ?').get(id)?.full_name ?? '' : '');
  const fullView = (r) => {
    const cl = db.prepare('SELECT * FROM clients WHERE id = ?').get(r.client_id);
    const car = db.prepare('SELECT * FROM cars WHERE id = ?').get(r.car_id);
    return {
      ...r, ...money(r), status_label: REPAIR_STATUSES[r.status], owner: STATUS_OWNER[r.status], master_name: masterName(r.master_id),
      client: { ...cl, full_name: fullName(cl) }, car: { ...car, title: carTitle(car) },
      log: db.prepare('SELECT * FROM repair_log WHERE repair_id = ? ORDER BY id').all(r.id),
      payments: db.prepare("SELECT id, number, entry_date, amount, amount_tjs, category, responsible FROM cash_entries WHERE repair_id = ? AND kind = 'income' ORDER BY id").all(r.id),
      sms: db.prepare('SELECT * FROM sms_log WHERE repair_id = ? ORDER BY id DESC').all(r.id),
      contract: db.prepare('SELECT number, signed_at, signed_by_user FROM contracts WHERE repair_id = ?').get(r.id) ?? null,
    };
  };
  // Мастер не видит клиента: ни имени, ни телефона, ни паспорта, ни денег клиента. Только машину и работу.
  const masterView = (r) => {
    const car = db.prepare('SELECT brand, model, year, vin, plate, color FROM cars WHERE id = ?').get(r.car_id);
    return {
      id: r.id, status: r.status, status_label: REPAIR_STATUSES[r.status], status_at: r.status_at, complaint: r.complaint, mileage: r.mileage,
      diagnosis: r.diagnosis, master_note: r.master_note, car: { ...car, title: carTitle(car) }, items: items(r.id),
    };
  };
  // Кассир видит, кто и сколько должен заплатить, без паспортных данных.
  const cashierView = (r) => {
    const cl = db.prepare('SELECT last_name, first_name, middle_name, phone FROM clients WHERE id = ?').get(r.client_id);
    const car = db.prepare('SELECT brand, model, year, plate FROM cars WHERE id = ?').get(r.car_id);
    const m = money(r);
    return { id: r.id, status: r.status, status_label: REPAIR_STATUSES[r.status], status_at: r.status_at, client_name: fullName(cl), phone: cl.phone,
      car: { ...car, title: carTitle(car) }, total: m.total, paid: m.paid, due: m.due, items: m.items, category: PAY_STATUSES[r.status] ?? '' };
  };
  const listView = (r) => {
    const cl = db.prepare('SELECT last_name, first_name, middle_name, phone FROM clients WHERE id = ?').get(r.client_id);
    const car = db.prepare('SELECT brand, model, year, plate, vin FROM cars WHERE id = ?').get(r.car_id);
    const m = money(r);
    return { id: r.id, status: r.status, status_label: REPAIR_STATUSES[r.status], owner: STATUS_OWNER[r.status], status_at: r.status_at, created_at: r.created_at,
      closed_at: r.closed_at, client_id: r.client_id, client_name: fullName(cl), phone: cl.phone, car: { ...car, title: carTitle(car) }, master_id: r.master_id,
      master_name: masterName(r.master_id), complaint: r.complaint, total: m.total, paid: m.paid, due: m.due, balance: m.balance, pending_total: m.pending_total };
  };

  const setStatus = (r, to, me, note = '', extra = {}) => {
    const sets = { status: to, status_at: now(), ...extra };
    if (['closed', 'refused'].includes(to)) sets.closed_at = todayStr();
    const cols = Object.keys(sets);
    db.prepare(`UPDATE repairs SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((k) => sets[k]), r.id);
    db.prepare('INSERT INTO repair_log (repair_id, from_status, to_status, user_id, user_name, note, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, r.status, to, me?.id ?? null, me?.full_name ?? 'Система', note, now());
    return getRepair(r.id);
  };
  const need = (r, statuses, what) => {
    if (!statuses.includes(r.status)) throw new HttpError(409, `${what}: заявка сейчас в статусе «${REPAIR_STATUSES[r.status]}»`);
  };
  // Что сотрудник видит в заявке: всё (ведёт заявки), только оплату (касса) или только машину (мастер).
  const level = (me) => (can(me, 'repairs') || can(me, 'clients') ? 'full' : can(me, 'topay') ? 'pay' : can(me, 'master') ? 'master' : null);
  const ownRepair = (r, me) => {
    if (level(me) === 'master' && r.master_id !== me.employee_id) throw new HttpError(403, 'Это не ваша машина');
  };
  const readItems = (list, { kinds = ['work', 'part'], required = true } = {}) => {
    if (!Array.isArray(list)) throw new HttpError(400, 'Список работ указан неверно');
    const out = list.filter((i) => String(i?.name ?? '').trim()).map((i) => {
      const kind = kinds.includes(i.kind) ? i.kind : kinds[0];
      return { kind, name: text(i.name, 200), quantity: num(i.quantity ?? 1, 'Количество', { positive: true }), price: num(i.price, `Цена «${text(i.name, 40)}»`) };
    });
    if (required && !out.length) throw new HttpError(400, 'Добавьте хотя бы одну строку: работу или запчасть');
    if (out.length > 100) throw new HttpError(400, 'Слишком много строк');
    return out;
  };
  const addItems = (repairId, list, stage) => {
    const ins = db.prepare('INSERT INTO repair_items (repair_id, kind, name, quantity, price, stage, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const i of list) ins.run(repairId, i.kind, i.name, i.quantity, i.price, stage, now());
  };
  const viewFor = (r, me) => {
    const l = level(me);
    if (!l) throw new HttpError(403, 'Нет доступа к заявкам');
    return l === 'master' ? masterView(r) : l === 'pay' ? cashierView(r) : fullView(r);
  };

  // Переходы: действие → кто может, из каких статусов, что делает.
  const actions = {
    send_check: { roles: OFFICE, from: ['new'], run: (r, b, me) => {
      const masterId = Number(b.master_id ?? r.master_id);
      if (!isMaster(masterId)) throw new HttpError(400, 'Выберите мастера');
      return setStatus(r, 'check', me, text(b.note), { master_id: masterId });
    } },
    submit_diagnosis: { roles: ['master', 'repairs'], from: ['check'], run: (r, b, me) => {
      const diagnosis = str(b.diagnosis, 'Что нашли при осмотре');
      const list = readItems(b.items);
      db.prepare("DELETE FROM repair_items WHERE repair_id = ? AND stage = 'check'").run(r.id);
      addItems(r.id, list, 'check');
      return setStatus(r, 'review', me, '', { diagnosis: text(diagnosis) });
    } },
    agree: { roles: OFFICE, from: ['review'], run: (r, b, me) => {
      const { total, paid } = money(r);
      const prepay = cents(num(b.prepay ?? 0, 'Предоплата'));
      if (prepay > total + 0.005) throw new HttpError(400, 'Предоплата больше суммы ремонта');
      if (prepay <= paid + 0.005) return setStatus(r, 'repair', me, prepay ? `Предоплата ${prepay}` : 'Без предоплаты', { pay_target: prepay });
      return setStatus(r, 'prepay', me, `Предоплата ${prepay}`, { pay_target: prepay });
    } },
    refuse: { roles: OFFICE, from: ['new', 'check', 'review', 'parts'], run: (r, b, me) => {
      const reason = str(b.reason, 'Причина отказа');
      db.prepare("DELETE FROM repair_items WHERE repair_id = ? AND stage = 'parts_pending'").run(r.id);
      return setStatus(r, 'refused', me, reason, { refusal_reason: text(reason, 500) });
    } },
    request_parts: { roles: ['master', 'repairs'], from: ['repair'], run: (r, b, me) => {
      const list = readItems(b.items, { kinds: ['part', 'work'] });
      addItems(r.id, list, 'parts_pending');
      return setStatus(r, 'parts', me, text(b.note), { master_note: text(b.note) });
    } },
    agree_parts: { roles: OFFICE, from: ['parts'], run: (r, b, me) => {
      const { pending_total: pending, paid, total } = money(r);
      db.prepare("UPDATE repair_items SET stage = 'parts' WHERE repair_id = ? AND stage = 'parts_pending'").run(r.id);
      const amount = cents(num(b.amount ?? pending, 'Доплата'));
      if (amount > total + pending - paid + 0.005) throw new HttpError(400, 'Доплата больше остатка по заявке');
      if (amount <= 0.005) return setStatus(r, 'repair', me, 'Запчасти согласованы, без доплаты');
      return setStatus(r, 'extra_pay', me, `Доплата ${amount}`, { pay_target: cents(paid + amount) });
    } },
    decline_parts: { roles: OFFICE, from: ['parts'], run: (r, b, me) => {
      db.prepare("DELETE FROM repair_items WHERE repair_id = ? AND stage = 'parts_pending'").run(r.id);
      return setStatus(r, 'repair', me, text(b.note) || 'Клиент отказался от запчасти, ремонт продолжается без неё');
    } },
    finish: { roles: ['master', 'repairs'], from: ['repair'], run: (r, b, me) => setStatus(r, 'done', me, text(b.note), b.note ? { master_note: text(b.note) } : {}) },
    to_payment: { roles: OFFICE, from: ['done'], run: (r, b, me) => {
      const { total, paid } = money(r);
      if (paid >= total - 0.005) return setStatus(r, 'closed', me, 'Всё оплачено заранее', { pay_target: total });
      return setStatus(r, 'final_pay', me, '', { pay_target: total });
    } },
    issue: { roles: OFFICE, from: ['closed', 'refused'], run: (r, b, me) => {
      if (r.status === 'refused') { // машину отдают и после отказа: статус остаётся «Отказался», в истории отмечается выдача
        db.prepare('INSERT INTO repair_log (repair_id, from_status, to_status, user_id, user_name, note, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(r.id, r.status, r.status, me.id, me.full_name, 'Машина выдана клиенту', now());
        return getRepair(r.id);
      }
      return setStatus(r, 'issued', me, text(b.note));
    } },
  };

  // ---------- SMS ----------
  const fill = (tpl, data) => String(tpl).replace(/\{([а-яё_a-z]+)\}/gi, (m, k) => (data[k.toLowerCase()] ?? m));
  const repairData = (r) => {
    const v = fullView(r);
    const s = settings();
    const n = (x) => Number(x).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
    return {
      компания: s.company_name, номер: String(r.id), авто: [v.car.brand, v.car.model].filter(Boolean).join(' '), госномер: v.car.plate || '—',
      сумма: n(v.total), предоплата: n(r.status === 'prepay' ? r.pay_target : v.paid), доплата: n(v.pending_total || v.due), остаток: n(Math.max(0, v.balance)), клиент: v.client.full_name,
    };
  };
  const normPhone = (p) => {
    const d = String(p).replace(/\D/g, '');
    if (d.length === 9) return `992${d}`;
    return d;
  };
  async function sendSms(phone, body) {
    const s = settings();
    if (s.sms_mode !== 'http' || !s.sms_url) return { status: 'not_configured', error: 'SMS-шлюз не настроен (Настройки → SMS)' };
    const enc = (x) => encodeURIComponent(x);
    const url = fill(s.sms_url, { phone: enc(phone), text: enc(body) });
    try {
      const init = s.sms_method === 'POST'
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: fill(s.sms_body || '{"phone":"{phone}","text":"{text}"}', { phone, text: JSON.stringify(body).slice(1, -1) }) }
        : { method: 'GET' };
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
      if (!res.ok) return { status: 'failed', error: `Шлюз ответил ${res.status}` };
      return { status: 'sent', error: '' };
    } catch (e) { return { status: 'failed', error: String(e.message).slice(0, 200) }; }
  }

  // ---------- Договор ----------
  const contractText = (r, me) => {
    const v = fullView(r);
    const s = settings();
    const n = (x) => Number(x).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
    const list = v.items.filter((i) => i.stage !== 'parts_pending')
      .map((i, k) => `   ${k + 1}. ${i.name} (${i.kind === 'part' ? 'запчасть' : 'работа'}): ${n(i.quantity)} × ${n(i.price)} = ${n(i.sum)} сомони`).join('\n') || '   по результатам осмотра';
    const fmtD = (d) => (d ? d.split('-').reverse().join('.') : '—');
    return fill(s.contract_template, {
      номер: `${r.id}`, дата: fmtD(todayStr()), компания: s.company_name, клиент: v.client.full_name, дата_рождения: fmtD(v.client.birth_date),
      паспорт: [v.client.passport, v.client.passport_issued].filter(Boolean).join(', ') || '—', телефон: v.client.phone || '—',
      авто: v.car.title, vin: v.car.vin || '—', госномер: v.car.plate || '—', техпаспорт: v.car.tech_passport || '—', пробег: r.mileage ?? '—',
      работы: list, сумма: n(v.total), предоплата: n(r.pay_target || 0), гарантия: s.warranty, администратор: me.full_name, реквизиты: s.company_details,
    });
  };

  // ---------- Уведомления: что ждёт действия от меня ----------
  const byStatus = (owner) => {
    const statuses = Object.keys(STATUS_OWNER).filter((k) => STATUS_OWNER[k] === owner);
    return db.prepare(`SELECT * FROM repairs WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY status_at`).all(...statuses);
  };
  // Задачи по разделам: заявки ждут администратора, касса ждёт оплату, мастер ждёт свои машины.
  const tasksFor = (me) => {
    const by = {};
    if (can(me, 'repairs')) by.repairs = byStatus('admin');
    if (can(me, 'topay')) by.topay = byStatus('cashier');
    if (can(me, 'master') && me.role !== 'director') by.master = db.prepare("SELECT * FROM repairs WHERE master_id = ? AND status IN ('check', 'repair') ORDER BY status_at").all(me.employee_id ?? -1);
    const seen = new Map();
    for (const rows of Object.values(by)) for (const r of rows) seen.set(r.id, r);
    return { count: seen.size, by: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length])), items: [...seen.values()].map((r) => {
      const car = db.prepare('SELECT brand, model, plate FROM cars WHERE id = ?').get(r.car_id);
      return { id: r.id, status: r.status, status_label: REPAIR_STATUSES[r.status], status_at: r.status_at, car: [car.brand, car.model, car.plate].filter(Boolean).join(' ') };
    }) };
  };

  const R = (method, re, roles, handler) => [method, re, handler, roles];
  return [
    // --- вход ---
    R('GET', /^\/api\/auth\/state$/, 'public', (_, __, ___, me) => ({
      setup_needed: !db.prepare('SELECT 1 FROM users LIMIT 1').get(), user: publicUser(me), company: settings().company_name })),
    R('POST', /^\/api\/auth\/setup$/, 'public', (_, body, __, ___, req) => tx(() => {
      if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) throw new HttpError(409, 'Первый пользователь уже создан');
      const f = userFields({ ...body, role: 'director' });
      const id = Number(db.prepare('INSERT INTO users (login, full_name, role, phone, password_hash) VALUES (?, ?, ?, ?, ?)').run(f.login, f.full_name, f.role, f.phone, hashPassword(f.password)).lastInsertRowid);
      return loginReply(req, db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    })),
    R('POST', /^\/api\/auth\/login$/, 'public', (_, body, __, ___, req) => {
      const login = String(body.login ?? '').trim();
      if (!loginAllowed(login)) throw new HttpError(429, 'Слишком много попыток. Подождите 10 минут');
      const u = db.prepare('SELECT * FROM users WHERE login = ? AND active = 1').get(login);
      if (!u || !checkPassword(body.password ?? '', u.password_hash)) { loginFailed(login); throw new HttpError(401, 'Неверный логин или пароль'); }
      loginOk(login);
      return loginReply(req, u);
    }),
    R('POST', /^\/api\/auth\/logout$/, ALL, (_, __, ___, me, req) => {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(me.token);
      return new Reply(204, null, { 'Set-Cookie': sessionCookie(req, '', 0) });
    }),
    R('PUT', /^\/api\/auth\/password$/, ALL, (_, body, __, me) => {
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(me.id);
      if (!checkPassword(body.old_password ?? '', u.password_hash)) throw new HttpError(400, 'Старый пароль неверный');
      if (String(body.password ?? '').length < 4) throw new HttpError(400, 'Новый пароль: не короче 4 символов');
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(body.password)), me.id);
      return { ok: true };
    }),

    // --- пользователи ---
    R('GET', /^\/api\/users$/, ACCESS, () => db.prepare('SELECT id, login, full_name, role, sections, employee_id, phone, active, created_at FROM users ORDER BY active DESC, role, full_name').all()
      .map((u) => ({ ...u, sections: sectionsOf(u), role_label: ROLES[u.role] }))),
    R('POST', /^\/api\/users$/, ACCESS, (_, body) => {
      const f = userFields(body);
      if (db.prepare('SELECT 1 FROM users WHERE login = ?').get(f.login)) throw new HttpError(409, 'Такой логин уже занят');
      const id = Number(db.prepare('INSERT INTO users (login, full_name, role, phone, password_hash, sections, employee_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(f.login, f.full_name, f.role, f.phone, hashPassword(f.password), f.sections, f.employee_id).lastInsertRowid);
      return new Reply(201, { id });
    }),
    R('PUT', /^\/api\/users\/(\d+)$/, ACCESS, ([id], body, __, me) => {
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      if (!u) throw new HttpError(404, 'Пользователь не найден');
      const f = userFields(body, u);
      const active = body.active === false || body.active === 0 ? 0 : 1;
      if (u.id === me.id && (f.role !== u.role || !active)) throw new HttpError(400, 'Нельзя менять свою должность или отключать самого себя');
      if (f.role === 'director' && u.role !== 'director' && me.role !== 'director') throw new HttpError(403, 'Главного админа назначает только главный админ');
      if (u.role === 'director' && me.role !== 'director') throw new HttpError(403, 'Главного админа меняет только главный админ');
      if (db.prepare('SELECT 1 FROM users WHERE login = ? AND id <> ?').get(f.login, u.id)) throw new HttpError(409, 'Такой логин уже занят');
      db.prepare('UPDATE users SET login = ?, full_name = ?, role = ?, phone = ?, active = ?, sections = ?, employee_id = ? WHERE id = ?').run(f.login, f.full_name, f.role, f.phone, active, f.sections, f.employee_id, u.id);
      if (f.password) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(f.password), u.id);
      if (!active || f.password) db.prepare('DELETE FROM sessions WHERE user_id = ? AND user_id <> ?').run(u.id, me.id);
      return { ok: true };
    }),

    // --- настройки ---
    R('GET', /^\/api\/settings$/, ACCESS, () => settings()),
    R('PUT', /^\/api\/settings$/, ACCESS, (_, body) => {
      const cur = settings();
      const next = { ...cur };
      for (const k of ['company_name', 'company_details', 'warranty', 'sms_url', 'sms_body', 'contract_template']) if (body[k] !== undefined) next[k] = text(body[k], 20000);
      if (body.sms_mode !== undefined) next.sms_mode = body.sms_mode === 'http' ? 'http' : 'off';
      if (body.sms_method !== undefined) next.sms_method = body.sms_method === 'POST' ? 'POST' : 'GET';
      if (body.prepay_percent !== undefined) next.prepay_percent = Math.min(100, num(body.prepay_percent, 'Процент предоплаты'));
      if (body.sms_templates) for (const k of Object.keys(DEFAULT_SETTINGS.sms_templates)) if (body.sms_templates[k] !== undefined) next.sms_templates[k] = text(body.sms_templates[k], 500);
      if (next.sms_url && !/^https?:\/\//.test(next.sms_url)) throw new HttpError(400, 'Адрес SMS-шлюза должен начинаться с http:// или https://');
      if (!next.company_name) throw new HttpError(400, 'Заполните название компании');
      db.prepare("INSERT INTO app_meta (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
      return next;
    }),

    // --- справочники сервиса ---
    R('GET', /^\/api\/service\/meta$/, ALL, () => ({
      statuses: Object.entries(REPAIR_STATUSES).map(([key, label]) => ({ key, label, owner: STATUS_OWNER[key] })),
      roles: Object.entries(ROLES).map(([key, label]) => ({ key, label })),
      masters: masters(), sections: Object.entries(SECTIONS).map(([key, label]) => ({ key, label })), role_sections: ROLE_SECTIONS,
      prepay_percent: settings().prepay_percent, sms_templates: settings().sms_templates, company_name: settings().company_name, company_details: settings().company_details,
    })),
    R('GET', /^\/api\/me\/tasks$/, ALL, (_, __, ___, me) => tasksFor(me)),

    // --- клиенты ---
    R('GET', /^\/api\/clients$/, ['clients', 'repairs'], (_, __, q) => {
      const term = String(q.get('q') ?? '').trim().toLowerCase();
      const digits = term.replace(/\D/g, '');
      return db.prepare('SELECT * FROM clients ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE').all().map(clientView)
        .filter((cl) => !term || cl.full_name.toLowerCase().includes(term) || (digits.length >= 3 && cl.phone.replace(/\D/g, '').includes(digits))
          || cl.passport.toLowerCase().includes(term) || cl.cars.some((x) => x.vin.toLowerCase().includes(term) || x.plate.toLowerCase().replace(/\s/g, '').includes(term.replace(/\s/g, ''))))
        .map((cl) => ({ ...cl, repairs: db.prepare('SELECT COUNT(*) AS n FROM repairs WHERE client_id = ?').get(cl.id).n,
          paid: cents(db.prepare("SELECT COALESCE(SUM(e.amount_tjs), 0) AS s FROM cash_entries e JOIN repairs r ON r.id = e.repair_id WHERE r.client_id = ? AND e.kind = 'income'").get(cl.id).s) }));
    }),
    R('GET', /^\/api\/clients\/(\d+)$/, ['clients', 'repairs'], ([id]) => {
      const cl = clientView(getClient(id));
      return { ...cl, repairs: db.prepare('SELECT * FROM repairs WHERE client_id = ? ORDER BY id DESC').all(id).map(listView),
        sms: db.prepare('SELECT * FROM sms_log WHERE client_id = ? ORDER BY id DESC').all(id) };
    }),
    R('POST', /^\/api\/clients$/, ['clients', 'repairs'], (_, body) => tx(() => {
      const f = clientFields(body);
      const id = insertClient(f);
      if (body.car) insertCar(id, carFields(body.car));
      return new Reply(201, clientView(getClient(id)));
    })),
    R('PUT', /^\/api\/clients\/(\d+)$/, ['clients', 'repairs'], ([id], body) => {
      getClient(id);
      const f = clientFields(body);
      db.prepare('UPDATE clients SET last_name = ?, first_name = ?, middle_name = ?, birth_date = ?, phone = ?, passport = ?, passport_issued = ?, address = ?, note = ? WHERE id = ?')
        .run(f.last_name, f.first_name, f.middle_name, f.birth_date, f.phone, f.passport, f.passport_issued, f.address, f.note, id);
      return clientView(getClient(id));
    }),
    R('DELETE', /^\/api\/clients\/(\d+)$/, ['clients', 'repairs'], ([id]) => tx(() => {
      if (db.prepare('SELECT 1 FROM repairs WHERE client_id = ?').get(id)) throw new HttpError(409, 'У клиента есть заявки, удалить нельзя');
      db.prepare('DELETE FROM cars WHERE client_id = ?').run(id);
      db.prepare('DELETE FROM clients WHERE id = ?').run(id);
      return new Reply(204, null);
    })),
    R('POST', /^\/api\/clients\/(\d+)\/cars$/, ['clients', 'repairs'], ([id], body) => { getClient(id); return new Reply(201, { id: insertCar(Number(id), carFields(body)) }); }),
    R('PUT', /^\/api\/cars\/(\d+)$/, ['clients', 'repairs'], ([id], body) => {
      const car = db.prepare('SELECT * FROM cars WHERE id = ?').get(id);
      if (!car) throw new HttpError(404, 'Машина не найдена');
      const f = carFields(body);
      if (f.vin && db.prepare('SELECT 1 FROM cars WHERE vin = ? AND id <> ?').get(f.vin, id)) throw new HttpError(409, 'Машина с таким VIN уже есть');
      db.prepare('UPDATE cars SET brand = ?, model = ?, year = ?, vin = ?, plate = ?, tech_passport = ?, color = ? WHERE id = ?').run(f.brand, f.model, f.year, f.vin, f.plate, f.tech_passport, f.color, id);
      return { ok: true };
    }),
    R('DELETE', /^\/api\/cars\/(\d+)$/, ['clients', 'repairs'], ([id]) => {
      if (db.prepare('SELECT 1 FROM repairs WHERE car_id = ?').get(id)) throw new HttpError(409, 'По машине есть заявки, удалить нельзя');
      db.prepare('DELETE FROM cars WHERE id = ?').run(id);
      return new Reply(204, null);
    }),

    // --- заявки ---
    R('GET', /^\/api\/repairs$/, ALL, (_, __, q, me) => {
      const payList = () => db.prepare("SELECT * FROM repairs WHERE status IN ('prepay', 'extra_pay', 'final_pay') ORDER BY status_at").all().map(cashierView);
      if (q.get('pay') && (can(me, 'topay') || can(me, 'repairs'))) return payList();
      if (q.get('mine') && can(me, 'master')) return db.prepare("SELECT * FROM repairs WHERE master_id = ? AND status NOT IN ('issued', 'refused') ORDER BY status_at DESC").all(me.employee_id ?? -1).map(masterView);
      const seesAll = ['repairs', 'clients', 'dashboard', 'staff'].some((k) => can(me, k));
      if (!seesAll) {
        if (can(me, 'topay')) return payList();
        if (can(me, 'master')) return db.prepare("SELECT * FROM repairs WHERE master_id = ? AND status NOT IN ('issued', 'refused') ORDER BY status_at DESC").all(me.employee_id ?? -1).map(masterView);
        throw new HttpError(403, 'Нет доступа к заявкам');
      }
      const status = q.get('status');
      return (status ? db.prepare('SELECT * FROM repairs WHERE status = ? ORDER BY id DESC').all(status) : db.prepare('SELECT * FROM repairs ORDER BY id DESC').all()).map(listView);
    }),
    R('GET', /^\/api\/repairs\/(\d+)$/, ALL, ([id], __, ___, me) => {
      const r = getRepair(id);
      ownRepair(r, me);
      if (level(me) === 'pay' && !PAY_STATUSES[r.status]) throw new HttpError(403, 'Заявка не ждёт оплаты');
      return viewFor(r, me);
    }),
    R('POST', /^\/api\/repairs$/, OFFICE, (_, body, __, me) => tx(() => {
      let clientId = Number(body.client_id) || null;
      if (clientId) getClient(clientId);
      else clientId = insertClient(clientFields(body.client ?? {}));
      let carId = Number(body.car_id) || null;
      if (carId) {
        const car = db.prepare('SELECT * FROM cars WHERE id = ?').get(carId);
        if (!car || car.client_id !== clientId) throw new HttpError(400, 'Машина не принадлежит клиенту');
      } else carId = insertCar(clientId, carFields(body.car ?? {}));
      const open = db.prepare("SELECT id FROM repairs WHERE car_id = ? AND status NOT IN ('issued', 'refused', 'closed')").get(carId);
      if (open) throw new HttpError(409, `По этой машине уже есть открытая заявка №${open.id}`);
      const mileage = body.mileage === '' || body.mileage == null ? null : Math.round(num(body.mileage, 'Пробег'));
      const id = Number(db.prepare('INSERT INTO repairs (client_id, car_id, complaint, mileage, status_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(clientId, carId, str(body.complaint, 'Жалоба клиента').slice(0, 2000), mileage, now(), me.id, now()).lastInsertRowid);
      db.prepare('INSERT INTO repair_log (repair_id, from_status, to_status, user_id, user_name, at) VALUES (?, NULL, ?, ?, ?, ?)').run(id, 'new', me.id, me.full_name, now());
      let r = getRepair(id);
      if (body.master_id) r = actions.send_check.run(r, { master_id: body.master_id }, me);
      return new Reply(201, fullView(r));
    })),
    R('PUT', /^\/api\/repairs\/(\d+)$/, OFFICE, ([id], body) => {
      const r = getRepair(id);
      if (FINAL.includes(r.status)) throw new HttpError(409, 'Заявка закрыта, изменить нельзя');
      const mileage = body.mileage === '' || body.mileage == null ? null : Math.round(num(body.mileage, 'Пробег'));
      let masterId = r.master_id;
      if (body.master_id !== undefined && Number(body.master_id) !== r.master_id) {
        if (!isMaster(body.master_id)) throw new HttpError(400, 'Выберите мастера');
        masterId = Number(body.master_id);
      }
      db.prepare('UPDATE repairs SET complaint = ?, mileage = ?, master_id = ? WHERE id = ?').run(str(body.complaint, 'Жалоба клиента').slice(0, 2000), mileage, masterId, id);
      return fullView(getRepair(id));
    }),
    // администратор правит накладную (цены, строки) до оплаты остатка
    R('PUT', /^\/api\/repairs\/(\d+)\/items$/, OFFICE, ([id], body) => tx(() => {
      const r = getRepair(id);
      need(r, ['check', 'review', 'repair', 'parts', 'done', 'prepay', 'extra_pay'], 'Изменить накладную нельзя');
      const list = Array.isArray(body.items) ? body.items : null;
      if (!list) throw new HttpError(400, 'Список работ указан неверно');
      const keep = new Set();
      for (const it of list) {
        const name = text(it.name, 200);
        if (!name) continue;
        const f = { kind: it.kind === 'part' ? 'part' : 'work', name, quantity: num(it.quantity ?? 1, 'Количество', { positive: true }), price: num(it.price, `Цена «${name.slice(0, 40)}»`) };
        const old = it.id ? db.prepare('SELECT * FROM repair_items WHERE id = ? AND repair_id = ?').get(Number(it.id), r.id) : null;
        if (old) { db.prepare('UPDATE repair_items SET kind = ?, name = ?, quantity = ?, price = ? WHERE id = ?').run(f.kind, f.name, f.quantity, f.price, old.id); keep.add(old.id); }
        else keep.add(Number(db.prepare('INSERT INTO repair_items (repair_id, kind, name, quantity, price, stage, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(r.id, f.kind, f.name, f.quantity, f.price, r.status === 'parts' ? 'parts_pending' : 'admin', now()).lastInsertRowid));
      }
      for (const it of db.prepare('SELECT id FROM repair_items WHERE repair_id = ?').all(r.id)) if (!keep.has(it.id)) db.prepare('DELETE FROM repair_items WHERE id = ?').run(it.id);
      const m = money(r);
      if (m.paid > m.total + m.pending_total + 0.005) throw new HttpError(400, 'Сумма по накладной меньше уже оплаченного');
      return fullView(getRepair(id));
    })),
    R('POST', /^\/api\/repairs\/(\d+)\/action$/, ALL, ([id], body, __, me) => tx(() => {
      const r = getRepair(id);
      const a = actions[body.action];
      if (!a) throw new HttpError(400, 'Неизвестное действие');
      if (!a.roles.some((k) => can(me, k))) throw new HttpError(403, 'Это действие вам недоступно');
      if (!can(me, 'repairs') && (!me.employee_id || r.master_id !== me.employee_id)) throw new HttpError(403, 'Это не ваша машина');
      need(r, a.from, 'Действие недоступно');
      return viewFor(a.run(r, body, me), me);
    })),
    // оплата в кассе: приходный ордер привязывается к заявке; когда нужная сумма собрана, заявка идёт дальше сама
    R('POST', /^\/api\/repairs\/(\d+)\/pay$/, MONEY, ([id], body, __, me) => tx(() => {
      const r = getRepair(id);
      need(r, Object.keys(PAY_STATUSES), 'Оплата не ожидается');
      const v = fullView(r);
      const f = cashFields({ ...body, category: PAY_STATUSES[r.status], counterparty: v.client.full_name, responsible: me.full_name,
        description: `Заявка №${r.id}: ${v.car.title}${v.car.plate ? `, ${v.car.plate}` : ''}` }, 'income');
      if (f.amount_tjs > cents(v.total - v.paid) + 0.005) throw new HttpError(400, `Сумма больше остатка по заявке (${cents(v.total - v.paid)} сомони)`);
      const cashId = insertCash('income', f);
      db.prepare('UPDATE cash_entries SET repair_id = ? WHERE id = ?').run(r.id, cashId);
      const paid = cents(paidOf(r.id));
      let next = getRepair(r.id);
      if (paid >= r.pay_target - 0.005) next = setStatus(r, r.status === 'final_pay' ? 'closed' : 'repair', me, `Оплачено ${f.amount_tjs}`);
      const receipt = db.prepare('SELECT number, entry_date, amount, amount_tjs, category FROM cash_entries WHERE id = ?').get(cashId);
      return new Reply(201, { receipt: { ...receipt, client: v.client.full_name, car: v.car.title, plate: v.car.plate, repair_id: r.id, total: v.total, paid, left: cents(v.total - paid), cashier: me.full_name, company: settings().company_name, company_details: settings().company_details },
        status: next.status, status_label: REPAIR_STATUSES[next.status] });
    })),

    // --- договор ---
    R('GET', /^\/api\/repairs\/(\d+)\/contract$/, OFFICE, ([id], __, ___, me) => {
      const r = getRepair(id);
      const signed = db.prepare('SELECT * FROM contracts WHERE repair_id = ?').get(id);
      return { draft: contractText(r, me), signed: signed ?? null, company_details: settings().company_details, company_name: settings().company_name };
    }),
    R('POST', /^\/api\/repairs\/(\d+)\/contract$/, OFFICE, ([id], body, __, me) => {
      const r = getRepair(id);
      const sig = String(body.signature ?? '');
      if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(sig) || sig.length > 400000) throw new HttpError(400, 'Подпись не получена: попросите клиента расписаться ещё раз');
      const body2 = contractText(r, me);
      db.prepare(`INSERT INTO contracts (repair_id, number, body, signature, signed_at, signed_by_user) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(repair_id) DO UPDATE SET body = excluded.body, signature = excluded.signature, signed_at = excluded.signed_at, signed_by_user = excluded.signed_by_user`)
        .run(r.id, String(r.id), body2, sig, now(), me.full_name);
      db.prepare('INSERT INTO repair_log (repair_id, from_status, to_status, user_id, user_name, note, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(r.id, r.status, r.status, me.id, me.full_name, 'Клиент подписал договор', now());
      return new Reply(201, db.prepare('SELECT * FROM contracts WHERE repair_id = ?').get(r.id));
    }),

    // --- SMS ---
    R('GET', /^\/api\/sms$/, ['sms', 'repairs'], () => db.prepare('SELECT * FROM sms_log ORDER BY id DESC LIMIT 500').all()),
    R('GET', /^\/api\/repairs\/(\d+)\/sms-text$/, ['sms', 'repairs'], ([id], __, q) => {
      const tpl = settings().sms_templates[q.get('template')] ?? '';
      return { text: fill(tpl, repairData(getRepair(id))) };
    }),
    R('POST', /^\/api\/sms$/, ['sms', 'repairs'], async (_, body, __, me) => {
      let phone = String(body.phone ?? '').trim();
      let clientId = Number(body.client_id) || null;
      const repairId = Number(body.repair_id) || null;
      if (repairId) { const r = getRepair(repairId); clientId = r.client_id; }
      if (clientId) phone = getClient(clientId).phone;
      const msg = str(body.text, 'Текст SMS').slice(0, 480);
      const to = normPhone(phone);
      if (to.length < 9) throw new HttpError(400, 'У клиента не указан телефон');
      const out = await sendSms(to, msg);
      db.prepare('INSERT INTO sms_log (repair_id, client_id, phone, text, status, error, user_name, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(repairId, clientId, to, msg, out.status, out.error, me.full_name, now());
      return new Reply(201, out);
    }),
  ];
}
