import { REPAIR_STATUSES, OLD_STATUSES, STATUS_OWNER, PAY_STATUSES, ROLES, SECTIONS, ROLE_SECTIONS, CAT, needsOffice, MASTER_REQUIRED, REFUSABLE, FINAL_STATUSES } from './db.js';
import { hashPassword, checkPassword, createSession, sessionCookie, publicUser, loginAllowed, loginFailed, loginOk, sectionsOf, can } from './auth.js';

// Какой раздел нужен для запроса (см. SECTIONS в db.js). 'any' — любому, кто вошёл.
const ALL = 'any';
const OFFICE = ['repairs'];
const MONEY = ['topay'];
const ACCESS = ['access'];
const FINAL = FINAL_STATUSES;
const VIEW = ['repairs', 'repairs_view'];

export const DEFAULT_SETTINGS = {
  company_name: 'EcoCars',
  company_details: 'г. Душанбе',
  company_inn: '',
  company_phone: '',
  prepay_percent: 20,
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

Исполнитель: {компания}, ИНН {инн}, тел. {тел_компании}, {администратор}
Заказчик: {клиент}`,
};

// Телефон клиента: только Таджикистан, +992 и 9 цифр. Хранится как «+992 XX XXX XX XX».
export function formatPhone(v) {
  let d = String(v ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('992')) d = d.slice(3);
  if (d.length !== 9) return null;
  return `+992 ${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5, 7)} ${d.slice(7)}`;
}

export function serviceRoutes(c) {
  const { db, tx, HttpError, Reply, str, num, date, todayStr, cents, insertCash, cashFields, ensureFunds } = c;
  const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
  const text = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
  const money2 = (x) => Number(x).toLocaleString('ru-RU', { maximumFractionDigits: 2 });

  // ---------- Настройки ----------
  const settings = () => {
    const row = db.prepare("SELECT value FROM app_meta WHERE key = 'settings'").get();
    const saved = row ? JSON.parse(row.value) : {};
    return { ...DEFAULT_SETTINGS, ...saved, sms_templates: { ...DEFAULT_SETTINGS.sms_templates, ...(saved.sms_templates ?? {}) } };
  };
  // Каких реквизитов не хватает для договора и документов
  const missingRequisites = (s = settings()) => [
    ...(!/^\d{9,12}$/.test(s.company_inn ?? '') ? ['ИНН'] : []),
    ...(!formatPhone(s.company_phone) ? ['телефон'] : []),
  ];

  // ---------- Пользователи ----------
  const userFields = (body, existing) => {
    const role = String(body.role ?? existing?.role ?? '');
    if (!ROLES[role]) throw new HttpError(400, 'Выберите роль');
    const login = str(body.login ?? existing?.login, 'Логин').toLowerCase();
    if (!/^[a-z0-9_.-]{3,30}$/.test(login)) throw new HttpError(400, 'Логин: 3–30 латинских букв или цифр');
    const password = String(body.password ?? '');
    if ((!existing || password) && password.length < 4) throw new HttpError(400, 'Пароль: не короче 4 символов');
    let employee_id = existing?.employee_id ?? null;
    if (body.employee_id !== undefined) {
      employee_id = body.employee_id ? Number(body.employee_id) : null;
      if (employee_id && !db.prepare('SELECT 1 FROM employees WHERE id = ?').get(employee_id)) throw new HttpError(400, 'Сотрудник не найден');
    }
    if (role === 'master' && !employee_id) throw new HttpError(400, 'Логин мастера создаётся в карточке сотрудника');
    return { login, full_name: str(body.full_name ?? existing?.full_name, 'Имя'), role, phone: text(body.phone ?? existing?.phone, 30), password, employee_id };
  };
  const loginReply = (req, user) => new Reply(200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(req, createSession(db, user.id)) });

  // ---------- Клиенты и машины ----------
  const fullName = (cl) => [cl.last_name, cl.first_name, cl.middle_name].filter(Boolean).join(' ');
  const carTitle = (car) => [car.brand, car.model, car.year].filter(Boolean).join(' ');
  const clientFields = (b) => {
    const phone = formatPhone(str(b.phone, 'Телефон'));
    if (!phone) throw new HttpError(400, 'Телефон: +992 и 9 цифр, например +992 93 123 45 67');
    return {
      last_name: str(b.last_name, 'Фамилия'), first_name: str(b.first_name, 'Имя'), middle_name: text(b.middle_name, 60),
      birth_date: date(b.birth_date, 'Дата рождения', { optional: true }),
      phone, passport: text(b.passport, 40), passport_issued: text(b.passport_issued, 200),
      address: text(b.address, 200), note: text(b.note, 1000),
    };
  };
  const carFields = (b) => {
    const vin = text(b.vin, 20).toUpperCase().replace(/\s/g, '');
    if (vin && !/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) throw new HttpError(400, 'VIN-код: 17 латинских букв и цифр (без I, O, Q)');
    const year = b.year === '' || b.year == null ? null : Number(b.year);
    if (year !== null && !(Number.isInteger(year) && year >= 1980 && year <= 2100)) throw new HttpError(400, 'Год выпуска указан неверно');
    return { brand: str(b.brand, 'Марка'), model: text(b.model, 60), year, vin, plate: text(b.plate, 20).toUpperCase(), tech_passport: text(b.tech_passport, 40), color: text(b.color, 30) };
  };
  const plateKey = (p) => String(p ?? '').toUpperCase().replace(/[\s-]/g, '');
  // Похожие клиенты: тот же телефон, VIN или госномер. Молча дубль не создаём — предлагаем выбрать найденного.
  const findDuplicates = (phone, car, exceptId = null) => {
    const found = new Map();
    const add = (id, why) => { if (id === exceptId) return; const x = found.get(id) ?? { id, why: [] }; if (!x.why.includes(why)) x.why.push(why); found.set(id, x); };
    if (phone) for (const r of db.prepare('SELECT id FROM clients WHERE phone = ?').all(phone)) add(r.id, 'телефон');
    if (car?.vin) for (const r of db.prepare('SELECT client_id FROM cars WHERE vin = ?').all(car.vin)) add(r.client_id, 'VIN');
    if (car?.plate) for (const r of db.prepare('SELECT client_id, plate FROM cars').all()) if (plateKey(r.plate) && plateKey(r.plate) === plateKey(car.plate)) add(r.client_id, 'госномер');
    return [...found.values()].map((x) => { const cl = clientView(getClient(x.id)); return { id: cl.id, full_name: cl.full_name, phone: cl.phone, why: x.why, cars: cl.cars.map((k) => ({ id: k.id, title: k.title, plate: k.plate, vin: k.vin })) }; });
  };
  const rejectDuplicates = (matches) => {
    if (!matches.length) return;
    throw new HttpError(409, `Такой клиент уже есть: ${matches.map((m) => `${m.full_name} (совпадает ${m.why.join(', ')})`).join('; ')}. Выберите его или подтвердите, что это другой человек`, 'duplicate', { matches });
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
  // оплачено по заявке: приходы минус возвраты клиенту
  const paidOf = (id) => db.prepare("SELECT COALESCE(SUM(CASE WHEN kind = 'income' THEN amount_tjs WHEN category = ? THEN -amount_tjs ELSE 0 END), 0) AS s FROM cash_entries WHERE repair_id = ?").get(CAT.refund, id).s;
  const money = (r) => {
    const list = items(r.id);
    const total = cents(list.filter((i) => i.stage !== 'parts_pending').reduce((t, i) => t + i.sum, 0));
    const pending = cents(list.filter((i) => i.stage === 'parts_pending').reduce((t, i) => t + i.sum, 0));
    const paid = cents(paidOf(r.id));
    // предоплата: сумма, вписанная вручную, или процент от суммы накладной (по умолчанию — из настроек)
    const pct = r.prepay_amount != null ? null : (r.prepay_pct ?? settings().prepay_percent ?? 0);
    const prepay = r.prepay_amount != null ? cents(r.prepay_amount) : cents(total * pct / 100);
    // к оплате сейчас: предоплата (договорились, ждём кассу), доплата за запчасти (в ремонте) или остаток (готово и после)
    const kind = payKind(r);
    const target = kind === 'prepay' ? (r.wait_prepay ? prepay : 0) : kind === 'extra_pay' ? (r.pay_target || 0) : kind === 'final_pay' ? total : 0;
    const due = Math.max(0, cents(target - paid));
    return { items: list, total, pending_total: pending, paid, due, balance: cents(total - paid), prepay, prepay_pct: pct, prepay_manual: r.prepay_amount != null, pay_kind: due > 0.005 ? kind : '' };
  };
  // какая оплата по заявке сейчас: до ремонта — предоплата, в ремонте — доплата за запчасти, после — оплата остатка
  const payKind = (r) => (['new', 'check', 'review'].includes(r.status) ? 'prepay' : ['repair', 'parts'].includes(r.status) ? 'extra_pay' : ['done', 'issued'].includes(r.status) ? 'final_pay' : '');
  // Мастера — сотрудники с логином «Мастер» или со словом «мастер» в должности.
  const masters = () => db.prepare('SELECT id, full_name, position FROM employees WHERE dismissed_at IS NULL OR dismissed_at > ? ORDER BY full_name').all(todayStr())
    .filter((e) => /мастер/i.test(e.position) || db.prepare("SELECT 1 FROM users WHERE employee_id = ? AND role = 'master' AND active = 1").get(e.id))
    .map((e) => ({ id: e.id, full_name: e.full_name, position: e.position }));
  const isMaster = (id) => masters().some((m) => m.id === Number(id));
  const masterName = (id) => (id ? db.prepare('SELECT full_name FROM employees WHERE id = ?').get(id)?.full_name ?? '' : '');
  const hoursIn = (r) => (Date.now() - Date.parse(`${r.status_at.replace(' ', 'T')}Z`)) / 3600000;
  const flags = (r) => ({ needs_action: needsOffice(r.status), late: !FINAL.includes(r.status) && hoursIn(r) > 3 });
  const comments = (id) => db.prepare('SELECT id, user_name, text, at FROM repair_comments WHERE repair_id = ? ORDER BY id').all(id);
  const contractOf = (id) => db.prepare('SELECT number, signed_at, signed_by_user FROM contracts WHERE repair_id = ?').get(id) ?? null;
  const fullView = (r) => {
    const cl = db.prepare('SELECT * FROM clients WHERE id = ?').get(r.client_id);
    const car = db.prepare('SELECT * FROM cars WHERE id = ?').get(r.car_id);
    return {
      ...r, ...money(r), ...flags(r), status_label: REPAIR_STATUSES[r.status], owner: STATUS_OWNER[r.status], master_name: masterName(r.master_id),
      client: { ...cl, full_name: fullName(cl) }, car: { ...car, title: carTitle(car) },
      log: db.prepare('SELECT * FROM repair_log WHERE repair_id = ? ORDER BY id').all(r.id),
      payments: db.prepare("SELECT id, kind, number, entry_date, amount, amount_tjs, category, responsible FROM cash_entries WHERE repair_id = ? ORDER BY id").all(r.id),
      sms: db.prepare('SELECT * FROM sms_log WHERE repair_id = ? ORDER BY id DESC').all(r.id),
      contract: contractOf(r.id), comments: comments(r.id), refusable: REFUSABLE.includes(r.status),
    };
  };
  // Мастер не видит клиента: ни имени, ни телефона, ни паспорта, ни денег клиента. Только машину, работу и комментарии.
  const masterView = (r) => {
    const car = db.prepare('SELECT brand, model, year, vin, plate, color FROM cars WHERE id = ?').get(r.car_id);
    return {
      id: r.id, status: r.status, status_label: REPAIR_STATUSES[r.status], status_at: r.status_at, complaint: r.complaint, mileage: r.mileage, parts_mode: r.parts_mode,
      diagnosis: r.diagnosis, master_note: r.master_note, master_id: r.master_id, master_name: masterName(r.master_id), car: { ...car, title: carTitle(car) },
      items: items(r.id).map(({ cost, ...i }) => i), comments: comments(r.id), ...flags(r),
    };
  };
  // Касса видит, кто и сколько должен заплатить, без паспортных данных.
  const cashierView = (r) => {
    const cl = db.prepare('SELECT last_name, first_name, middle_name, phone FROM clients WHERE id = ?').get(r.client_id);
    const car = db.prepare('SELECT brand, model, year, plate FROM cars WHERE id = ?').get(r.car_id);
    const m = money(r);
    return { id: r.id, status: r.status, status_label: REPAIR_STATUSES[r.status], status_at: r.status_at, client_name: fullName(cl), phone: cl.phone,
      car: { ...car, title: carTitle(car) }, total: m.total, paid: m.paid, due: m.due, prepay: m.prepay, items: m.items, category: PAY_STATUSES[m.pay_kind] ?? '', contract: contractOf(r.id) };
  };
  const listView = (r) => {
    const cl = db.prepare('SELECT last_name, first_name, middle_name, phone, passport FROM clients WHERE id = ?').get(r.client_id);
    const car = db.prepare('SELECT brand, model, year, plate, vin FROM cars WHERE id = ?').get(r.car_id);
    const m = money(r);
    return { id: r.id, status: r.status, status_label: REPAIR_STATUSES[r.status], owner: STATUS_OWNER[r.status], status_at: r.status_at, created_at: r.created_at,
      closed_at: r.closed_at, client_id: r.client_id, car_id: r.car_id, client_name: fullName(cl), phone: cl.phone, car: { ...car, title: carTitle(car) }, master_id: r.master_id,
      master_name: masterName(r.master_id), complaint: r.complaint, total: m.total, paid: m.paid, due: m.due, balance: m.balance, pending_total: m.pending_total,
      prepay: m.prepay, wait_prepay: r.wait_prepay, pay_kind: m.pay_kind, ...flags(r) };
  };

  const log = (r, to, me, note) => db.prepare('INSERT INTO repair_log (repair_id, from_status, to_status, user_id, user_name, note, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(r.id, r.status, to, me?.id ?? null, me?.full_name ?? 'Система', note, now());
  const setStatus = (r, to, me, note = '', extra = {}) => {
    const master = extra.master_id !== undefined ? extra.master_id : r.master_id;
    if (MASTER_REQUIRED.includes(to) && !master) throw new HttpError(400, `В статусе «${REPAIR_STATUSES[to]}» у заявки должен быть мастер: выберите мастера`, 'master');
    const sets = { status: to, status_at: now(), ...extra };
    if (to !== 'review') sets.wait_prepay = 0;
    // closed_at — день, когда запчасти списаны в себестоимость (выдача) или клиент отказался
    if (to === 'refused') sets.closed_at = todayStr();
    else if (to === 'issued') sets.closed_at = r.closed_at ?? todayStr();
    else if (to !== 'done') sets.closed_at = null;
    const cols = Object.keys(sets);
    db.prepare(`UPDATE repairs SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((k) => sets[k]), r.id);
    log(r, to, me, note);
    return getRepair(r.id);
  };
  const need = (r, statuses, what) => {
    if (!statuses.includes(r.status)) throw new HttpError(409, `${what}: заявка сейчас в статусе «${REPAIR_STATUSES[r.status]}»`);
  };
  const needContract = (r) => {
    if (!contractOf(r.id)) throw new HttpError(409, 'Сначала подпишите договор с клиентом', 'contract');
  };
  // Что сотрудник видит в заявке: всё (ведёт заявки или смотрит как бухгалтер), только оплату или только машину (мастер).
  const level = (me) => (can(me, 'repairs') || can(me, 'clients') || can(me, 'repairs_view') ? 'full' : can(me, 'topay') ? 'pay' : can(me, 'master') ? 'master' : null);
  const ownRepair = (r, me) => {
    if (level(me) === 'master' && r.master_id !== me.employee_id) throw new HttpError(403, 'Это не ваша машина');
  };
  const readItems = (list, { kinds = ['work', 'part'], required = true } = {}) => {
    if (!Array.isArray(list)) throw new HttpError(400, 'Список работ указан неверно');
    const out = list.filter((i) => String(i?.name ?? '').trim()).map((i) => {
      const kind = kinds.includes(i.kind) ? i.kind : kinds[0];
      return { kind, name: text(i.name, 200), quantity: qty(i.quantity, i.name), price: num(i.price, `Цена «${text(i.name, 40)}»`), cost: kind === 'part' ? num(i.cost ?? 0, `Закупка «${text(i.name, 40)}»`) : 0 };
    });
    if (required && !out.length) throw new HttpError(400, 'Добавьте хотя бы одну строку: работу или запчасть');
    if (out.length > 100) throw new HttpError(400, 'Слишком много строк');
    return out;
  };
  const qty = (v, name) => {
    if (v === '' || v == null) return 1; // количество не указано — одна штука
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1) throw new HttpError(400, `Количество «${text(name, 40)}» не меньше 1`);
    return n;
  };
  const addItems = (repairId, list, stage, batch = null) => {
    const ins = db.prepare('INSERT INTO repair_items (repair_id, kind, name, quantity, price, cost, stage, batch, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const i of list) ins.run(repairId, i.kind, i.name, i.quantity, i.price, i.cost ?? 0, stage, batch, now());
  };
  const viewFor = (r, me) => {
    const l = level(me);
    if (!l) throw new HttpError(403, 'Нет доступа к заявкам');
    return l === 'master' ? masterView(r) : l === 'pay' ? cashierView(r) : fullView(r);
  };
  const pickMaster = (b, r) => {
    const id = b.master_id !== undefined && b.master_id !== '' && b.master_id !== null ? Number(b.master_id) : r.master_id;
    if (!id || !isMaster(id)) throw new HttpError(400, 'Выберите мастера', 'master');
    return id;
  };

  // Переходы: действие → кто может, из каких статусов, что делает.
  const actions = {
    send_check: { roles: OFFICE, from: ['new'], run: (r, b, me) => setStatus(r, 'check', me, text(b.note), { master_id: pickMaster(b, { master_id: null }) }) },
    submit_diagnosis: { roles: ['master', 'repairs'], from: ['check'], run: (r, b, me) => {
      const diagnosis = str(b.diagnosis, 'Что нашли при осмотре');
      const list = readItems(b.items);
      db.prepare("DELETE FROM repair_items WHERE repair_id = ? AND stage = 'check'").run(r.id);
      addItems(r.id, list, 'check');
      return setStatus(r, 'review', me, '', { diagnosis: text(diagnosis) });
    } },
    // клиент согласился: администратор назначает ответственного мастера (по умолчанию — мастер диагностики).
    // «Ждать предоплату» — заявка остаётся в «Запросе» и появляется в «К оплате»; касса примет предоплату — заявка уйдёт в ремонт сама.
    // «В ремонт сразу» — без предоплаты, причина обязательна (если предоплата не внесена).
    agree: { roles: OFFICE, from: ['review'], run: (r, b, me) => {
      needContract(r);
      if (b.prepay_pct !== undefined || b.prepay !== undefined) applyPrepay(r, b);
      r = getRepair(r.id);
      const { paid, prepay } = money(r);
      const master = pickMaster(b, r);
      const who = master !== r.master_id ? `, ответственный мастер ${masterName(master)}` : '';
      if (prepay <= paid + 0.005) return setStatus(r, 'repair', me, `Договорились. ${prepay ? `Предоплата ${prepay} внесена` : 'Без предоплаты'}${who}`, { master_id: master, pay_target: paid });
      if (b.mode === 'repair') {
        const reason = str(b.reason, 'Почему в ремонт без предоплаты');
        return setStatus(r, 'repair', me, `Договорились. В ремонт без предоплаты ${cents(prepay - paid)} сомони. Причина: ${reason}${who}`, { master_id: master, pay_target: paid });
      }
      db.prepare('UPDATE repairs SET wait_prepay = 1, master_id = ?, status_at = ? WHERE id = ?').run(master, now(), r.id);
      log(r, 'review', me, `Договорились. Ждём предоплату ${cents(prepay - paid)} сомони${who}`);
      return getRepair(r.id);
    } },
    // предоплата: процент от суммы накладной или сумма вручную; пусто — без предоплаты
    set_prepay: { roles: ['repairs', 'topay', 'cash'], from: ['new', 'check', 'review'], run: (r, b, me) => {
      applyPrepay(r, b);
      const m = money(getRepair(r.id));
      log(r, r.status, me, `Предоплата: ${m.prepay_manual ? `${m.prepay} сомони` : `${m.prepay_pct}% = ${m.prepay} сомони`}`);
      return getRepair(r.id);
    } },
    // отказ клиента: причина обязательна; оплаченное можно вернуть (РКО «Возврат клиенту») или оставить за диагностику
    refuse: { roles: OFFICE, from: REFUSABLE, run: (r, b, me) => {
      const reason = str(b.reason, 'Причина отказа');
      const { paid } = money(r);
      const refund = paid > 0.005 ? cents(num(b.refund ?? 0, 'Сумма возврата')) : 0;
      if (refund > paid + 0.005) throw new HttpError(400, `Вернуть можно не больше оплаченного: ${paid} сомони`);
      let note = reason;
      if (refund > 0) {
        const v = fullView(r);
        const f = cashFields({ ...b, amount: refund, entry_date: todayStr(), category: CAT.refund, counterparty: v.client.full_name, responsible: me.full_name,
          description: `Заявка №${r.id}: ${v.car.title}${v.car.plate ? `, ${v.car.plate}` : ''}. Возврат при отказе` }, 'expense');
        ensureFunds(db.prepare('SELECT * FROM accounts WHERE id = ?').get(f.account_id), f.amount, f.entry_date, null, b);
        const cashId = insertCash('expense', f);
        db.prepare('UPDATE cash_entries SET repair_id = ? WHERE id = ?').run(r.id, cashId);
        note += `. Возврат ${refund} сомони`;
      }
      const kept = cents(paid - refund);
      if (kept > 0) note += `. Оставлено за диагностику ${kept} сомони`;
      db.prepare("DELETE FROM repair_items WHERE repair_id = ? AND stage = 'parts_pending'").run(r.id);
      return setStatus(r, 'refused', me, note, { refusal_reason: text(reason, 500), kept_amount: kept });
    } },
    request_parts: { roles: ['master', 'repairs'], from: ['repair'], run: (r, b, me) => {
      const list = readItems(b.items, { kinds: ['part', 'work'] });
      addItems(r.id, list, 'parts_pending');
      return setStatus(r, 'parts', me, text(b.note), { master_note: text(b.note), parts_mode: '' });
    } },
    // запчасть покупает сервис: отдельная накладная на запчасти (партия) и сумма доплаты
    agree_parts: { roles: OFFICE, from: ['parts'], run: (r, b, me) => {
      if (r.parts_mode === 'client') throw new HttpError(409, 'Клиент везёт запчасть сам: отметьте «Запчасть получена»');
      const { pending_total: pending, paid, total } = money(r);
      const batch = (db.prepare('SELECT MAX(batch) AS b FROM repair_items WHERE repair_id = ?').get(r.id).b ?? 0) + 1;
      if (Array.isArray(b.costs)) for (const x of b.costs) db.prepare("UPDATE repair_items SET cost = ? WHERE id = ? AND repair_id = ? AND stage = 'parts_pending'").run(num(x.cost ?? 0, 'Закупка'), Number(x.id), r.id);
      db.prepare("UPDATE repair_items SET stage = 'parts', batch = ? WHERE repair_id = ? AND stage = 'parts_pending'").run(batch, r.id);
      const amount = cents(num(b.amount ?? pending, 'Доплата'));
      if (amount > total + pending - paid + 0.005) throw new HttpError(400, 'Доплата больше остатка по заявке');
      if (amount <= 0.005) return setStatus(r, 'repair', me, `Запчасти покупает сервис (накладная на запчасти №${r.id}-${batch}), без доплаты`, { parts_mode: 'service' });
      return setStatus(r, 'repair', me, `Запчасти покупает сервис (накладная на запчасти №${r.id}-${batch}). Доплата ${amount} — к оплате в кассе`, { pay_target: cents(paid + amount), parts_mode: 'service' });
    } },
    // клиент привезёт запчасть сам: доплаты нет, ждём запчасть
    parts_client: { roles: OFFICE, from: ['parts'], run: (r, b, me) => {
      for (const i of db.prepare("SELECT * FROM repair_items WHERE repair_id = ? AND stage = 'parts_pending'").all(r.id)) {
        if (i.kind === 'part') db.prepare("UPDATE repair_items SET stage = 'parts', price = 0, cost = 0, name = ? WHERE id = ?").run(/запчасть клиента/.test(i.name) ? i.name : `${i.name} (запчасть клиента)`, i.id);
        else db.prepare("UPDATE repair_items SET stage = 'parts' WHERE id = ?").run(i.id);
      }
      db.prepare('UPDATE repairs SET parts_mode = ? WHERE id = ?').run('client', r.id);
      log(r, r.status, me, text(b.note) || 'Клиент привезёт запчасть сам, доплаты нет');
      return getRepair(r.id);
    } },
    parts_received: { roles: ['master', 'repairs'], from: ['parts'], run: (r, b, me) => {
      if (r.parts_mode !== 'client') throw new HttpError(409, 'Сначала решите, кто покупает запчасть');
      return setStatus(r, 'repair', me, text(b.note) || 'Запчасть получена от клиента');
    } },
    decline_parts: { roles: OFFICE, from: ['parts'], run: (r, b, me) => {
      db.prepare("DELETE FROM repair_items WHERE repair_id = ? AND stage = 'parts_pending'").run(r.id);
      return setStatus(r, 'repair', me, text(b.note) || 'Клиент отказался от запчасти, ремонт продолжается без неё', { parts_mode: '' });
    } },
    finish: { roles: ['master', 'repairs'], from: ['repair'], run: (r, b, me) => setStatus(r, 'done', me, text(b.note), b.note ? { master_note: text(b.note) } : {}) },
    // выдача: всё оплачено — выдаёт администратор; с долгом — только руководитель и с причиной
    issue: { roles: OFFICE, from: ['done', 'refused'], run: (r, b, me) => {
      if (r.status === 'refused') { // машину отдают и после отказа: статус остаётся «Отказался», в истории отмечается выдача
        log(r, r.status, me, 'Машина выдана клиенту');
        return getRepair(r.id);
      }
      const { balance } = money(r);
      if (balance > 0.005) {
        if (me.role !== 'director') throw new HttpError(409, `Клиент не доплатил ${balance} сомони. Выдать машину с долгом может только руководитель`, 'debt');
        const reason = str(b.reason, 'Почему выдаём с долгом');
        return setStatus(r, 'issued', me, `Выдано с долгом ${balance} сомони. Причина: ${reason}`);
      }
      return setStatus(r, 'issued', me, text(b.note));
    } },
    // директор вручную ставит любой статус; причина обязательна и пишется в историю
    set_status: { roles: ['access'], from: Object.keys(REPAIR_STATUSES), run: (r, b, me) => {
      const to = String(b.status ?? '');
      if (!REPAIR_STATUSES[to]) throw new HttpError(400, 'Выберите статус');
      if (to === r.status) throw new HttpError(400, 'Заявка уже в этом статусе');
      const reason = str(b.reason, 'Причина смены статуса');
      const extra = {};
      if (b.master_id) extra.master_id = pickMaster(b, r);
      const { paid } = money(r);
      if (to === 'refused') { extra.kept_amount = paid; extra.refusal_reason = text(reason, 500); } else extra.kept_amount = 0;
      if (b.pay_target !== undefined && b.pay_target !== '' && ['repair', 'parts'].includes(to)) extra.pay_target = cents(num(b.pay_target, 'Доплата к оплате'));
      return setStatus(r, to, me, `Вручную: «${REPAIR_STATUSES[r.status]}» → «${REPAIR_STATUSES[to]}». Причина: ${reason}`, extra);
    } },
  };

  const applyPrepay = (r, b) => {
    const blank = (v) => v === undefined || v === null || v === '';
    if (!blank(b.prepay) && b.prepay_pct === undefined) { // сумма вручную
      const { total } = money(r);
      const amount = cents(num(b.prepay, 'Предоплата'));
      if (amount > total + 0.005) throw new HttpError(400, `Предоплата больше суммы по накладной (${total} сомони)`);
      db.prepare('UPDATE repairs SET prepay_amount = ?, prepay_pct = NULL WHERE id = ?').run(amount, r.id);
    } else {
      const pct = blank(b.prepay_pct) ? 0 : num(b.prepay_pct, 'Процент предоплаты');
      if (pct > 100) throw new HttpError(400, 'Процент предоплаты не больше 100');
      db.prepare('UPDATE repairs SET prepay_pct = ?, prepay_amount = NULL WHERE id = ?').run(pct, r.id);
    }
  };

  // ---------- SMS ----------
  const fill = (tpl, data) => String(tpl).replace(/\{([а-яё_a-z]+)\}/gi, (m, k) => (data[k.toLowerCase()] ?? m));
  const repairData = (r) => {
    const v = fullView(r);
    const s = settings();
    return {
      компания: s.company_name, номер: String(r.id), авто: [v.car.brand, v.car.model].filter(Boolean).join(' '), госномер: v.car.plate || '—',
      сумма: money2(v.total), предоплата: money2(v.prepay), доплата: money2(v.pending_total || v.due), остаток: money2(Math.max(0, v.balance)), клиент: v.client.full_name,
    };
  };
  const smsPhone = (p) => {
    const f = formatPhone(p);
    return f ? f.replace(/\D/g, '') : String(p).replace(/\D/g, '');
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
    const list = v.items.filter((i) => i.stage !== 'parts_pending')
      .map((i, k) => `   ${k + 1}. ${i.name} (${i.kind === 'part' ? 'запчасть' : 'работа'}): ${money2(i.quantity)} × ${money2(i.price)} = ${money2(i.sum)} сомони`).join('\n') || '   по результатам осмотра';
    const fmtD = (d) => (d ? d.split('-').reverse().join('.') : '—');
    return fill(s.contract_template, {
      номер: `${r.id}`, дата: fmtD(todayStr()), компания: s.company_name, клиент: v.client.full_name, дата_рождения: fmtD(v.client.birth_date),
      паспорт: [v.client.passport, v.client.passport_issued].filter(Boolean).join(', ') || '—', телефон: v.client.phone || '—',
      авто: v.car.title, vin: v.car.vin || '—', госномер: v.car.plate || '—', техпаспорт: v.car.tech_passport || '—', пробег: r.mileage ?? '—',
      работы: list, сумма: money2(v.total), предоплата: money2(v.prepay), гарантия: s.warranty, администратор: me.full_name, реквизиты: s.company_details,
      инн: s.company_inn || '—', тел_компании: s.company_phone || '—',
    });
  };

  // ---------- Уведомления: что ждёт действия от меня ----------
  // Одна функция needsOffice для бейджа «Заявки», вкладки «Нужно действие» и дашборда.
  const officeQueue = () => db.prepare('SELECT * FROM repairs ORDER BY status_at').all().filter((r) => needsOffice(r.status));
  const tasksFor = (me) => {
    const by = {};
    if (can(me, 'repairs')) by.repairs = officeQueue();
    if (can(me, 'master') && me.role !== 'director') by.master = db.prepare("SELECT * FROM repairs WHERE master_id = ? AND status IN ('check', 'repair') ORDER BY status_at").all(me.employee_id ?? -1);
    const seen = new Map();
    for (const rows of Object.values(by)) for (const r of rows) seen.set(r.id, r);
    return { count: seen.size, by: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length])), items: [...seen.values()].map((r) => {
      const car = db.prepare('SELECT brand, model, plate FROM cars WHERE id = ?').get(r.car_id);
      return { id: r.id, status: r.status, status_label: REPAIR_STATUSES[r.status], status_at: r.status_at, car: [car.brand, car.model, car.plate].filter(Boolean).join(' ') };
    }) };
  };
  const mineList = (me) => (me.role === 'director'
    ? db.prepare("SELECT * FROM repairs WHERE master_id IS NOT NULL AND status NOT IN ('issued', 'refused') ORDER BY status_at DESC").all()
    : db.prepare("SELECT * FROM repairs WHERE master_id = ? AND status NOT IN ('issued', 'refused') ORDER BY status_at DESC").all(me.employee_id ?? -1)).map(masterView);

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
      const login = String(body.login ?? '').trim().toLowerCase();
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
    R('GET', /^\/api\/users$/, ACCESS, () => db.prepare('SELECT id, login, full_name, role, employee_id, phone, active, created_at FROM users ORDER BY active DESC, role, full_name').all()
      .map((u) => ({ ...u, sections: sectionsOf(u), role_label: ROLES[u.role] }))),
    R('POST', /^\/api\/users$/, ACCESS, (_, body) => {
      const f = userFields(body);
      if (db.prepare('SELECT 1 FROM users WHERE login = ?').get(f.login)) throw new HttpError(409, 'Такой логин уже занят');
      const id = Number(db.prepare('INSERT INTO users (login, full_name, role, phone, password_hash, employee_id) VALUES (?, ?, ?, ?, ?, ?)').run(f.login, f.full_name, f.role, f.phone, hashPassword(f.password), f.employee_id).lastInsertRowid);
      return new Reply(201, { id });
    }),
    R('PUT', /^\/api\/users\/(\d+)$/, ACCESS, ([id], body, __, me) => {
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      if (!u) throw new HttpError(404, 'Пользователь не найден');
      const f = userFields(body, u);
      const active = body.active === false || body.active === 0 ? 0 : 1;
      if (u.id === me.id && (f.role !== u.role || !active)) throw new HttpError(400, 'Нельзя менять свою роль или отключать самого себя');
      if (db.prepare('SELECT 1 FROM users WHERE login = ? AND id <> ?').get(f.login, u.id)) throw new HttpError(409, 'Такой логин уже занят');
      db.prepare('UPDATE users SET login = ?, full_name = ?, role = ?, phone = ?, active = ?, employee_id = ? WHERE id = ?').run(f.login, f.full_name, f.role, f.phone, active, f.employee_id, u.id);
      if (f.password) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(f.password), u.id);
      if (!active || f.password || f.role !== u.role) db.prepare('DELETE FROM sessions WHERE user_id = ? AND user_id <> ?').run(u.id, me.id);
      return { ok: true };
    }),
    // Логин сотрудника: создаётся и меняется в карточке сотрудника (логин, роль, пароль или сброс пароля, вкл./выкл.)
    R('PUT', /^\/api\/employees\/(\d+)\/login$/, ACCESS, ([id], body, __, me) => tx(() => {
      const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(id);
      if (!emp) throw new HttpError(404, 'Сотрудник не найден');
      const u = db.prepare('SELECT * FROM users WHERE employee_id = ? ORDER BY active DESC, id LIMIT 1').get(emp.id);
      const f = userFields({ ...body, full_name: emp.full_name, employee_id: emp.id }, u);
      if (db.prepare('SELECT 1 FROM users WHERE login = ? AND id <> ?').get(f.login, u?.id ?? -1)) throw new HttpError(409, 'Такой логин уже занят');
      const active = body.active === false ? 0 : 1;
      if (emp.dismissed_at && emp.dismissed_at <= todayStr() && active) throw new HttpError(400, 'Сотрудник уволен: вход в CRM ему закрыт');
      if (!u) {
        db.prepare('INSERT INTO users (login, full_name, role, phone, password_hash, employee_id, active) VALUES (?, ?, ?, ?, ?, ?, ?)').run(f.login, emp.full_name, f.role, emp.phone, hashPassword(f.password), emp.id, active);
      } else {
        if (u.id === me.id && (f.role !== u.role || !active)) throw new HttpError(400, 'Нельзя менять свою роль или отключать самого себя');
        db.prepare('UPDATE users SET login = ?, full_name = ?, role = ?, active = ? WHERE id = ?').run(f.login, emp.full_name, f.role, active, u.id);
        if (f.password) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(f.password), u.id);
        if (!active || f.password || f.role !== u.role) db.prepare('DELETE FROM sessions WHERE user_id = ? AND user_id <> ?').run(u.id, me.id);
      }
      return db.prepare('SELECT id, login, role, active FROM users WHERE employee_id = ? ORDER BY active DESC, id LIMIT 1').get(emp.id);
    })),

    // --- настройки ---
    R('GET', /^\/api\/settings$/, ACCESS, () => ({ ...settings(), missing: missingRequisites() })),
    R('PUT', /^\/api\/settings$/, ACCESS, (_, body) => {
      const cur = settings();
      const next = { ...cur };
      for (const k of ['company_name', 'company_details', 'warranty', 'sms_url', 'sms_body', 'contract_template']) if (body[k] !== undefined) next[k] = text(body[k], 20000);
      if (body.company_inn !== undefined) {
        next.company_inn = text(body.company_inn, 20).replace(/\s/g, '');
        if (!/^\d{9,12}$/.test(next.company_inn)) throw new HttpError(400, 'ИНН: от 9 до 12 цифр');
      }
      if (body.company_phone !== undefined) {
        next.company_phone = formatPhone(body.company_phone);
        if (!next.company_phone) throw new HttpError(400, 'Телефон компании: +992 и 9 цифр');
      }
      if (body.sms_mode !== undefined) next.sms_mode = body.sms_mode === 'http' ? 'http' : 'off';
      if (body.sms_method !== undefined) next.sms_method = body.sms_method === 'POST' ? 'POST' : 'GET';
      if (body.prepay_percent !== undefined) next.prepay_percent = Math.min(100, num(body.prepay_percent, 'Процент предоплаты'));
      if (body.sms_templates) for (const k of Object.keys(DEFAULT_SETTINGS.sms_templates)) if (body.sms_templates[k] !== undefined) next.sms_templates[k] = text(body.sms_templates[k], 500);
      if (next.sms_url && !/^https?:\/\//.test(next.sms_url)) throw new HttpError(400, 'Адрес SMS-шлюза должен начинаться с http:// или https://');
      if (!next.company_name) throw new HttpError(400, 'Заполните название компании');
      db.prepare("INSERT INTO app_meta (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
      return { ...next, missing: missingRequisites(next) };
    }),

    // --- справочники сервиса ---
    R('GET', /^\/api\/service\/meta$/, ALL, () => {
      const s = settings();
      return {
        old_statuses: OLD_STATUSES,
        statuses: Object.entries(REPAIR_STATUSES).map(([key, label]) => ({ key, label, owner: STATUS_OWNER[key], needs_office: needsOffice(key), master_required: MASTER_REQUIRED.includes(key), refusable: REFUSABLE.includes(key) })),
        roles: Object.entries(ROLES).map(([key, label]) => ({ key, label })),
        masters: masters(), sections: Object.entries(SECTIONS).map(([key, label]) => ({ key, label })), role_sections: ROLE_SECTIONS,
        prepay_percent: s.prepay_percent, sms_templates: s.sms_templates, company_name: s.company_name, company_details: s.company_details,
        company_inn: s.company_inn, company_phone: s.company_phone, missing_requisites: missingRequisites(s),
      };
    }),
    R('GET', /^\/api\/me\/tasks$/, ALL, (_, __, ___, me) => tasksFor(me)),

    // --- клиенты ---
    R('GET', /^\/api\/clients$/, ['clients', 'repairs'], (_, __, q) => {
      const term = String(q.get('q') ?? '').trim().toLowerCase();
      const digits = term.replace(/\D/g, '');
      return db.prepare('SELECT * FROM clients ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE').all().map(clientView)
        .filter((cl) => !term || cl.full_name.toLowerCase().includes(term) || (digits.length >= 3 && cl.phone.replace(/\D/g, '').includes(digits))
          || cl.passport.toLowerCase().includes(term) || cl.cars.some((x) => x.vin.toLowerCase().includes(term) || plateKey(x.plate).toLowerCase().includes(plateKey(term).toLowerCase())))
        .map((cl) => ({ ...cl, repairs: db.prepare('SELECT COUNT(*) AS n FROM repairs WHERE client_id = ?').get(cl.id).n,
          paid: cents(db.prepare("SELECT COALESCE(SUM(CASE WHEN e.kind = 'income' THEN e.amount_tjs ELSE -e.amount_tjs END), 0) AS s FROM cash_entries e JOIN repairs r ON r.id = e.repair_id WHERE r.client_id = ? AND (e.kind = 'income' OR e.category = ?)").get(cl.id, CAT.refund).s) }));
    }),
    // проверка на дубль до сохранения: форма показывает найденных клиентов
    R('POST', /^\/api\/clients\/check$/, ['clients', 'repairs'], (_, body) => ({ matches: findDuplicates(formatPhone(body.phone), body.car ? { vin: text(body.car.vin, 20).toUpperCase(), plate: text(body.car.plate, 20) } : null, Number(body.except_id) || null) })),
    R('GET', /^\/api\/clients\/(\d+)$/, ['clients', 'repairs'], ([id]) => {
      const cl = clientView(getClient(id));
      // история оплат клиента: предоплаты, доплаты, оплаты остатка и возвраты по всем его заявкам
      const payments = db.prepare(`SELECT e.id, e.repair_id, e.kind, e.number, e.entry_date, e.amount_tjs, e.category FROM cash_entries e JOIN repairs r ON r.id = e.repair_id
        WHERE r.client_id = ? AND e.annulled = 0 ORDER BY e.entry_date DESC, e.id DESC`).all(id);
      return { ...cl, payments, repairs: db.prepare('SELECT * FROM repairs WHERE client_id = ? ORDER BY id DESC').all(id).map(listView),
        sms: db.prepare('SELECT * FROM sms_log WHERE client_id = ? ORDER BY id DESC').all(id),
        contracts: db.prepare('SELECT c.repair_id, c.number, c.signed_at FROM contracts c JOIN repairs r ON r.id = c.repair_id WHERE r.client_id = ? ORDER BY c.signed_at DESC').all(id),
        contacts: db.prepare('SELECT * FROM client_contacts WHERE client_id = ? ORDER BY id').all(id) };
    }),
    // дополнительные контакты клиента (родственник, друг, коллега)
    R('POST', /^\/api\/clients\/(\d+)\/contacts$/, ['clients', 'repairs'], ([id], body) => {
      getClient(id);
      const phone = formatPhone(body.phone);
      if (!/^\+992 \d{2} \d{3} \d{2} \d{2}$/.test(phone)) throw new HttpError(400, 'Телефон: +992 и 9 цифр');
      const r = db.prepare('INSERT INTO client_contacts (client_id, phone, relation, note) VALUES (?, ?, ?, ?)').run(id, phone, text(body.relation, 60), text(body.note, 200));
      return new Reply(201, { id: Number(r.lastInsertRowid) });
    }),
    R('DELETE', /^\/api\/client-contacts\/(\d+)$/, ['clients', 'repairs'], ([id]) => {
      db.prepare('DELETE FROM client_contacts WHERE id = ?').run(id);
      return new Reply(204, null);
    }),
    R('POST', /^\/api\/clients$/, ['clients', 'repairs'], (_, body) => tx(() => {
      const f = clientFields(body);
      const car = body.car ? carFields(body.car) : null;
      if (body.force_new !== true) rejectDuplicates(findDuplicates(f.phone, car));
      const id = insertClient(f);
      if (car) insertCar(id, car);
      return new Reply(201, clientView(getClient(id)));
    })),
    R('PUT', /^\/api\/clients\/(\d+)$/, ['clients', 'repairs'], ([id], body) => {
      getClient(id);
      const f = clientFields(body);
      if (body.force_new !== true) rejectDuplicates(findDuplicates(f.phone, null, Number(id)));
      db.prepare('UPDATE clients SET last_name = ?, first_name = ?, middle_name = ?, birth_date = ?, phone = ?, passport = ?, passport_issued = ?, address = ?, note = ? WHERE id = ?')
        .run(f.last_name, f.first_name, f.middle_name, f.birth_date, f.phone, f.passport, f.passport_issued, f.address, f.note, id);
      return clientView(getClient(id));
    }),
    R('DELETE', /^\/api\/clients\/(\d+)$/, ['clients', 'repairs'], ([id]) => tx(() => {
      if (db.prepare('SELECT 1 FROM repairs WHERE client_id = ?').get(id)) throw new HttpError(409, 'У клиента есть заявки, удалить нельзя');
      db.prepare('DELETE FROM cars WHERE client_id = ?').run(id);
      db.prepare('DELETE FROM client_contacts WHERE client_id = ?').run(id);
      db.prepare('DELETE FROM clients WHERE id = ?').run(id);
      return new Reply(204, null);
    })),
    R('POST', /^\/api\/clients\/(\d+)\/cars$/, ['clients', 'repairs'], ([id], body) => {
      getClient(id);
      const f = carFields(body);
      if (body.force_new !== true) rejectDuplicates(findDuplicates(null, f, Number(id)));
      return new Reply(201, { id: insertCar(Number(id), f) });
    }),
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
      const payList = () => db.prepare("SELECT * FROM repairs WHERE status <> 'refused' ORDER BY status_at").all().filter((r) => money(r).due > 0.005).map(cashierView);
      if (q.get('pay') && (can(me, 'topay') || can(me, 'repairs'))) return payList();
      if (q.get('mine') && can(me, 'master')) return mineList(me);
      if (level(me) !== 'full') {
        if (can(me, 'topay')) return payList();
        if (can(me, 'master')) return mineList(me);
        throw new HttpError(403, 'Нет доступа к заявкам');
      }
      const status = q.get('status');
      return (status ? db.prepare('SELECT * FROM repairs WHERE status = ? ORDER BY id DESC').all(status) : db.prepare('SELECT * FROM repairs ORDER BY id DESC').all()).map(listView);
    }),
    R('GET', /^\/api\/repairs\/(\d+)$/, ALL, ([id], __, ___, me) => {
      const r = getRepair(id);
      ownRepair(r, me);
      if (level(me) === 'pay' && !(money(r).due > 0.005)) throw new HttpError(403, 'Заявка не ждёт оплаты');
      return viewFor(r, me);
    }),
    // Новая заявка создаётся в статусе «Новый», без мастера. Паспорт клиента обязателен.
    R('POST', /^\/api\/repairs$/, OFFICE, (_, body, __, me) => tx(() => {
      let clientId = Number(body.client_id) || null;
      let carIn = null;
      if (!Number(body.car_id)) carIn = carFields(body.car ?? {});
      if (clientId) getClient(clientId);
      else {
        const f = clientFields(body.client ?? {});
        if (body.force_new !== true) rejectDuplicates(findDuplicates(f.phone, carIn));
        clientId = insertClient(f);
      }
      // паспорт можно дописать существующему клиенту прямо в форме заявки
      const pass = body.passport ?? body.client ?? {};
      if (text(pass.passport)) db.prepare('UPDATE clients SET passport = ? WHERE id = ?').run(text(pass.passport, 40), clientId);
      if (text(pass.passport_issued)) db.prepare('UPDATE clients SET passport_issued = ? WHERE id = ?').run(text(pass.passport_issued, 200), clientId);
      const cl = getClient(clientId);
      if (!cl.passport.trim()) throw new HttpError(400, 'Заполните паспорт клиента: серия и номер', 'passport');
      if (!cl.passport_issued.trim()) throw new HttpError(400, 'Заполните паспорт клиента: кем и когда выдан', 'passport');
      let carId = Number(body.car_id) || null;
      if (carId) {
        const car = db.prepare('SELECT * FROM cars WHERE id = ?').get(carId);
        if (!car || car.client_id !== clientId) throw new HttpError(400, 'Машина не принадлежит клиенту');
      } else {
        if (Number(body.client_id) && body.force_new !== true) rejectDuplicates(findDuplicates(null, carIn, clientId));
        carId = insertCar(clientId, carIn);
      }
      const open = db.prepare("SELECT id FROM repairs WHERE car_id = ? AND status NOT IN ('issued', 'refused')").get(carId);
      if (open) throw new HttpError(409, `По этой машине уже есть открытая заявка №${open.id}`);
      const mileage = body.mileage === '' || body.mileage == null ? null : Math.round(num(body.mileage, 'Пробег'));
      const id = Number(db.prepare('INSERT INTO repairs (client_id, car_id, complaint, mileage, status_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(clientId, carId, str(body.complaint, 'Жалоба клиента').slice(0, 2000), mileage, now(), me.id, now()).lastInsertRowid);
      db.prepare('INSERT INTO repair_log (repair_id, from_status, to_status, user_id, user_name, at) VALUES (?, NULL, ?, ?, ?, ?)').run(id, 'new', me.id, me.full_name, now());
      return new Reply(201, fullView(getRepair(id)));
    })),
    R('PUT', /^\/api\/repairs\/(\d+)$/, OFFICE, ([id], body) => {
      const r = getRepair(id);
      if (FINAL.includes(r.status)) throw new HttpError(409, 'Заявка закрыта, изменить нельзя');
      const mileage = body.mileage === '' || body.mileage == null ? null : Math.round(num(body.mileage, 'Пробег'));
      let masterId = r.master_id;
      if (body.master_id !== undefined && Number(body.master_id || 0) !== (r.master_id ?? 0)) {
        if (!body.master_id && MASTER_REQUIRED.includes(r.status)) throw new HttpError(400, `В статусе «${REPAIR_STATUSES[r.status]}» мастер обязателен`);
        if (body.master_id && !isMaster(body.master_id)) throw new HttpError(400, 'Выберите мастера');
        masterId = body.master_id ? Number(body.master_id) : null;
      }
      db.prepare('UPDATE repairs SET complaint = ?, mileage = ?, master_id = ? WHERE id = ?').run(str(body.complaint, 'Жалоба клиента').slice(0, 2000), mileage, masterId, id);
      return fullView(getRepair(id));
    }),
    // администратор правит накладную (цены, строки, закупочную цену запчастей) до оплаты остатка
    R('PUT', /^\/api\/repairs\/(\d+)\/items$/, OFFICE, ([id], body) => tx(() => {
      const r = getRepair(id);
      need(r, ['check', 'review', 'repair', 'parts', 'done'], 'Изменить накладную нельзя');
      const list = Array.isArray(body.items) ? body.items : null;
      if (!list) throw new HttpError(400, 'Список работ указан неверно');
      const keep = new Set();
      for (const it of list) {
        const name = text(it.name, 200);
        if (!name) continue;
        const kind = it.kind === 'part' ? 'part' : 'work';
        const f = { kind, name, quantity: qty(it.quantity, name), price: num(it.price, `Цена «${name.slice(0, 40)}»`), cost: kind === 'part' ? num(it.cost ?? 0, `Закупка «${name.slice(0, 40)}»`) : 0 };
        const old = it.id ? db.prepare('SELECT * FROM repair_items WHERE id = ? AND repair_id = ?').get(Number(it.id), r.id) : null;
        if (old) { db.prepare('UPDATE repair_items SET kind = ?, name = ?, quantity = ?, price = ?, cost = ? WHERE id = ?').run(f.kind, f.name, f.quantity, f.price, f.cost, old.id); keep.add(old.id); }
        else keep.add(Number(db.prepare('INSERT INTO repair_items (repair_id, kind, name, quantity, price, cost, stage, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(r.id, f.kind, f.name, f.quantity, f.price, f.cost, r.status === 'parts' ? 'parts_pending' : 'admin', now()).lastInsertRowid));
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
    // комментарии по заявке: кто, когда, что; видны администратору и мастеру
    R('POST', /^\/api\/repairs\/(\d+)\/comments$/, ALL, ([id], body, __, me) => {
      const r = getRepair(id);
      if (!can(me, 'repairs') && !(can(me, 'master') && r.master_id === me.employee_id)) throw new HttpError(403, 'Комментировать эту заявку нельзя');
      db.prepare('INSERT INTO repair_comments (repair_id, user_id, user_name, text, at) VALUES (?, ?, ?, ?, ?)').run(r.id, me.id, me.full_name, str(body.text, 'Комментарий').slice(0, 2000), now());
      return new Reply(201, comments(r.id));
    }),
    // оплата в кассе: приходный ордер привязывается к заявке; когда нужная сумма собрана, заявка идёт дальше сама
    // Принять оплату можно из «К оплате», из карточки заявки и из ПКО в кассе (статья «Предоплата / Доплата / Оплата за ремонт» + номер заявки).
    R('POST', /^\/api\/repairs\/(\d+)\/pay$/, ['topay', 'cash'], ([id], body, __, me) => tx(() => {
      const r = getRepair(id);
      if (r.status === 'refused') throw new HttpError(409, 'Клиент отказался от ремонта: оплата не принимается');
      needContract(r);
      const v = fullView(r);
      if (v.balance <= 0.005) throw new HttpError(409, 'По заявке всё оплачено');
      const kinds = Object.values(PAY_STATUSES);
      const category = kinds.includes(body.category) ? body.category : (PAY_STATUSES[payKind(r)] ?? PAY_STATUSES.final_pay);
      const note = text(body.note, 200);
      const f = cashFields({ ...body, entry_date: todayStr(), category, counterparty: v.client.full_name, responsible: me.full_name,
        description: `Заявка №${r.id}: ${v.car.title}${v.car.plate ? `, ${v.car.plate}` : ''}${note ? `. ${note}` : ''}` }, 'income');
      if (f.amount_tjs > cents(v.total - v.paid) + 0.005) throw new HttpError(400, `Сумма больше остатка по заявке (${cents(v.total - v.paid)} сомони)`);
      const cashId = insertCash('income', f);
      db.prepare('UPDATE cash_entries SET repair_id = ? WHERE id = ?').run(r.id, cashId);
      const paid = cents(paidOf(r.id));
      let next = getRepair(r.id);
      if (r.status === 'review' && r.wait_prepay && paid >= v.prepay - 0.005) next = setStatus(r, 'repair', me, `Предоплата внесена: ${f.amount_tjs} сомони`);
      else log(r, r.status, me, `${category}: ${f.amount_tjs} сомони`);
      const receipt = db.prepare('SELECT number, entry_date, amount, amount_tjs, category FROM cash_entries WHERE id = ?').get(cashId);
      const s = settings();
      return new Reply(201, { receipt: { ...receipt, client: v.client.full_name, car: v.car.title, plate: v.car.plate, repair_id: r.id, total: v.total, paid, left: cents(v.total - paid), cashier: me.full_name, company: s.company_name, company_details: s.company_details },
        status: next.status, status_label: REPAIR_STATUSES[next.status] });
    })),

    // --- договор ---
    R('GET', /^\/api\/repairs\/(\d+)\/contract$/, VIEW, ([id], __, ___, me) => {
      const r = getRepair(id);
      const signed = db.prepare('SELECT * FROM contracts WHERE repair_id = ?').get(id);
      const s = settings();
      return { draft: contractText(r, me), signed: signed ?? null, company_details: s.company_details, company_name: s.company_name, company_inn: s.company_inn, company_phone: s.company_phone, missing: missingRequisites(s) };
    }),
    R('POST', /^\/api\/repairs\/(\d+)\/contract$/, OFFICE, ([id], body, __, me) => {
      const r = getRepair(id);
      if (FINAL.includes(r.status)) throw new HttpError(409, 'Заявка закрыта: договор уже не меняется');
      const sig = String(body.signature ?? '');
      if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(sig) || sig.length > 400000) throw new HttpError(400, 'Подпись не получена: попросите клиента расписаться ещё раз');
      const body2 = contractText(r, me);
      db.prepare(`INSERT INTO contracts (repair_id, number, body, signature, signed_at, signed_by_user) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(repair_id) DO UPDATE SET body = excluded.body, signature = excluded.signature, signed_at = excluded.signed_at, signed_by_user = excluded.signed_by_user`)
        .run(r.id, String(r.id), body2, sig, now(), me.full_name);
      log(r, r.status, me, 'Клиент подписал договор');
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
      const to = smsPhone(phone);
      if (to.length < 9) throw new HttpError(400, 'У клиента не указан телефон');
      const out = await sendSms(to, msg);
      db.prepare('INSERT INTO sms_log (repair_id, client_id, phone, text, status, error, user_name, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(repairId, clientId, to, msg, out.status, out.error, me.full_name, now());
      return new Reply(201, out);
    }),
  ];
}
