import { PAY_STATUSES, CAT } from './db.js';

// Демо-данные EcoCars: сотрудники, клиенты, машины и заявки во всех статусах, оплаты в кассе и расходы.
// Добавляются к существующим записям; id запоминаются, чтобы «Удалить демо-данные» убрало именно их.
const TABLES = ['sms_log', 'contracts', 'repair_comments', 'repair_log', 'repair_items', 'employee_payments', 'cash_entries', 'repairs', 'cars', 'clients', 'employees'];
// подпись-заглушка демо-договоров (прозрачная картинка 1×1)
const SIGN = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const meta = (db) => db.prepare("SELECT value FROM app_meta WHERE key = 'demo_ids'").get();
const hasData = (db) => ['clients', 'repairs', 'cash_entries'].some((t) => db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
export const demoState = (db) => ({ empty: !hasData(db), loaded: !!meta(db), logins: '' });

const stamp = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toISOString().slice(0, 19).replace('T', ' ');
const day = (hoursAgo) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.BUSINESS_TZ || 'Asia/Dushanbe' }).format(new Date(Date.now() - hoursAgo * 3600000));

export function loadDemo(db) {
  const ids = Object.fromEntries(TABLES.map((t) => [t, []]));
  const ins = (table, row) => {
    const cols = Object.keys(row);
    const id = Number(db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid);
    ids[table].push(id);
    return id;
  };
  // Вход в CRM один — главный админ; мастера — сотрудники с должностью «Мастер».
  const boss = db.prepare("SELECT id, full_name FROM users WHERE role = 'director' ORDER BY id LIMIT 1").get() ?? { id: null, full_name: 'Администратор' };
  const admin = boss.id;
  const emp = (full_name, position, salary) => ins('employees', { full_name, position, phone: '', hire_date: day(24 * 200), salary });
  const m1 = emp('Бахтиёр Каримов (демо)', 'Мастер-электрик', 1800);
  const m2 = emp('Умед Назаров (демо)', 'Мастер', 1500);
  const names = { [admin]: boss.full_name };

  const cashAcc = db.prepare("SELECT * FROM accounts WHERE kind = 'cash' AND currency = 'TJS' ORDER BY id LIMIT 1").get();
  const bankAcc = db.prepare("SELECT * FROM accounts WHERE kind = 'bank' AND currency = 'TJS' ORDER BY id LIMIT 1").get() ?? cashAcc;
  const nextNo = (kind) => {
    const max = db.prepare('SELECT number FROM cash_entries WHERE kind = ?').all(kind).reduce((m, r) => Math.max(m, Number(r.number.split('-')[1]) || 0), 0);
    return `${kind === 'income' ? 'ПКО' : 'РКО'}-${String(max + 1).padStart(4, '0')}`;
  };
  const cash = (kind, acc, amount, hoursAgo, category, counterparty, responsible, extra = {}) => ins('cash_entries', {
    kind, number: nextNo(kind), entry_date: day(hoursAgo), category, description: extra.description ?? '', counterparty, responsible,
    method: acc.key ?? `acc${acc.id}`, account_id: acc.id, rate: 1, amount, amount_tjs: amount, ...(extra.repair_id ? { repair_id: extra.repair_id } : {}),
  });

  // Начальный остаток кассы и расходы месяца
  cash('income', cashAcc, 5000, 24 * 25, CAT.founderIn, 'Учредитель', 'Директор', { description: 'Взнос в кассу на старт' });
  cash('expense', bankAcc.id === cashAcc.id ? cashAcc : cashAcc, 2500, 24 * 20, 'Аренда', 'ИП Саидов', 'Директор', { description: 'Аренда бокса за месяц' });
  cash('expense', cashAcc, 2400, 24 * 6, CAT.parts, 'Автозапчасти Душанбе', boss.full_name, { description: 'Колодки, стойки, втулки' });
  cash('expense', cashAcc, 600, 24 * 3, 'Коммунальные услуги', 'Барки Точик', boss.full_name);

  const people = [
    ['Рахимов', 'Фарход', 'Саидович', '1990-05-14', '+992 90 555 12 34', 'A 1234567'], ['Каримова', 'Нилуфар', '', '1995-11-02', '+992 93 555 11 11', 'A 7654321'],
    ['Назаров', 'Шерзод', 'Алиевич', '1987-03-21', '+992 98 555 22 22', 'A 2233445'], ['Юсупова', 'Мадина', '', '1999-08-08', '+992 91 555 33 33', 'A 9988776'],
    ['Хасанов', 'Далер', '', '1984-01-30', '+992 92 555 44 44', 'A 5566778'], ['Мирзоев', 'Рустам', 'Каримович', '1979-12-12', '+992 90 555 55 55', 'A 1122334'],
    ['Шарипова', 'Зарина', '', '1993-06-17', '+992 93 555 66 66', 'A 4455667'], ['Олимов', 'Бехруз', '', '2000-02-25', '+992 98 555 77 77', 'A 7788990'],
    ['Сафаров', 'Акмал', '', '1991-09-09', '+992 91 555 88 88', 'A 3344556'], ['Исмоилов', 'Фирдавс', '', '1988-04-04', '+992 92 555 99 99', 'A 6677889'],
    ['Давлатов', 'Сухроб', '', '1996-10-10', '+992 90 555 10 10', 'A 8899001'], ['Ахмедова', 'Гулнора', '', '1985-07-07', '+992 93 555 20 20', 'A 9900112'],
  ];
  const carsData = [
    ['Zeekr', '001', 2024, 'LB37622Z4PX012345', '0457 AB 01'], ['BYD', 'Song Plus', 2023, 'LGXC74C42P0123456', '0912 BC 01'], ['Li Auto', 'L7', 2023, 'LW433B124P1004321', '1180 AC 01'],
    ['Tesla', 'Model Y', 2022, '7SAYGDEE5NF312345', '0193 AA 01'], ['BYD', 'Han', 2022, 'LGXCE4CB1N0012345', '5560 BB 01'], ['Changan', 'Deepal SL03', 2023, 'LS4ASE2E5PA123456', '6024 AA 01'],
    ['Voyah', 'Free', 2023, 'LDP95H961PE123456', '3302 BA 01'], ['Li Auto', 'L9', 2024, 'LW433B126R1001234', '7781 AB 01'], ['Zeekr', '007', 2024, 'L6T79C2E8RN123456', '2210 AC 01'],
    ['BYD', 'Seal', 2023, 'LGXCH4CD3P0123456', '4410 BC 01'], ['Tesla', 'Model 3', 2021, '5YJ3E1EA7MF912345', '8820 AA 01'], ['Leapmotor', 'C11', 2023, 'LFZ93AL51PD123456', '1515 AB 01'],
  ];
  const clients = people.map(([last_name, first_name, middle_name, birth_date, phone, passport], i) => {
    const id = ins('clients', { last_name, first_name, middle_name, birth_date, phone, passport, passport_issued: 'ОВД г. Душанбе' });
    const [brand, model, year, vin, plate] = carsData[i];
    const free = !db.prepare('SELECT 1 FROM cars WHERE vin = ?').get(vin);
    return { id, name: `${last_name} ${first_name}`, car: ins('cars', { client_id: id, brand, model, year, vin: free ? vin : '', plate, tech_passport: `TJ ${100000 + i * 731}` }) };
  });

  // [клиент, мастер, итоговый статус, часов назад создано, жалоба, диагноз, строки, предоплата, запчасти (строки), оплачено полностью?]
  const W = (name, price) => ({ kind: 'work', name, price });
  const P = (name, price, quantity = 1) => ({ kind: 'part', name, price, quantity });
  const plan = [
    [0, m1, 'issued', 24 * 18, 'Стук спереди справа', 'Люфт стойки стабилизатора', [W('Замена стойки стабилизатора', 250), P('Стойка стабилизатора', 420)], 300],
    [1, m2, 'issued', 24 * 14, 'Не заряжается от Type 2', 'Неисправен бортовой зарядник', [W('Ремонт OBC', 1200), W('Диагностика высоковольтной системы', 300)], 750],
    [2, m1, 'issued', 24 * 9, 'Скрип при торможении', 'Износ передних колодок', [W('Замена колодок', 200), P('Колодки передние', 650)], 400],
    [3, m2, 'issued', 24 * 5, 'Плановое ТО', 'ТО-2', [W('ТО: проверка систем', 400), P('Салонный фильтр', 180), P('Тормозная жидкость', 120)], 0],
    [4, m1, 'paid', 30, 'Ошибка батареи на панели', 'Разбаланс ячеек', [W('Балансировка батареи', 900), W('Обновление ПО BMS', 300)], 600],
    [5, m2, 'done', 6, 'Не работает кондиционер', 'Утечка фреона', [W('Поиск утечки и заправка', 450), P('Уплотнительное кольцо', 60, 2)], 300],
    [6, m1, 'done_unpaid', 4, 'Гул при движении', 'Износ подшипника ступицы', [W('Замена подшипника ступицы', 350), P('Подшипник ступицы', 520)], 400],
    [7, m2, 'extra', 26, 'Не открывается багажник', 'Привод багажника', [W('Ремонт привода багажника', 300)], 150, [P('Мотор привода багажника', 1100)]],
    [8, m1, 'parts', 20, 'Течь охлаждающей жидкости', 'Течь патрубка контура батареи', [W('Замена патрубка', 250)], 125, [P('Патрубок охлаждения батареи', 380)]],
    [9, m2, 'repair', 22, 'Не работает камера заднего вида', 'Обрыв шлейфа камеры', [W('Ремонт проводки камеры', 280)], 0],
    [10, m1, 'wait', 2, 'Вибрация руля', 'Дисбаланс, износ рулевого наконечника', [W('Балансировка колёс', 160), W('Замена наконечника', 200), P('Рулевой наконечник', 340)], 350],
    [11, m2, 'review', 1.5, 'Долго заряжается', 'Неисправен модуль DC-DC', [W('Замена модуля DC-DC', 600), P('Модуль DC-DC', 4200)]],
  ];
  const extraClients = [
    { brand: 'BYD', model: 'Atto 3', plate: '6161 AB 01', complaint: 'Горит ошибка ABS', status: 'check', master: m1, h: 3 },
    { brand: 'Tesla', model: 'Model S', plate: '7070 BC 01', complaint: 'Не работает подогрев сидений', status: 'check', master: m2, h: 0.7 },
    { brand: 'Zeekr', model: 'X', plate: '9090 AA 01', complaint: 'Не включается мультимедиа', status: 'new', master: null, h: 0.3 },
    { brand: 'Changan', model: 'UNI-K iDD', plate: '3131 AC 01', complaint: 'Шум в подвеске', status: 'refused', master: m1, h: 24 * 2, reason: 'Дорого, сделает в другом месте' },
  ];
  // by: id входа (админ) или 'm' + id мастера-сотрудника
  const empName = { [`m${m1}`]: 'Бахтиёр Каримов (демо)', [`m${m2}`]: 'Умед Назаров (демо)' };
  const log = (repair, from, to, by, hoursAgo, note = '') => ins('repair_log', { repair_id: repair, from_status: from, to_status: to,
    user_id: empName[by] ? null : by, user_name: empName[by] ?? names[by] ?? boss.full_name, note, at: stamp(hoursAgo) });
  // закупочная цена запчасти в демо — 60% от цены продажи
  const lines = (repair, list, stage, hoursAgo, batch = null) => list.forEach((i) => ins('repair_items', { repair_id: repair, kind: i.kind, name: i.name, quantity: i.quantity ?? 1, price: i.price,
    cost: i.kind === 'part' ? Math.round(i.price * 0.6) : 0, stage, batch, created_at: stamp(hoursAgo) }));
  const carText = (carId) => { const c = db.prepare('SELECT brand, model, year, plate FROM cars WHERE id = ?').get(carId); return `${[c.brand, c.model, c.year].filter(Boolean).join(' ')}${c.plate ? `, ${c.plate}` : ''}`; };
  const sign = (repair, hoursAgo) => { ins('contracts', { repair_id: repair, number: String(repair), body: 'Договор подписан (демо-данные)', signature: SIGN, signed_at: stamp(hoursAgo), signed_by_user: boss.full_name }); log(repair, 'review', 'review', admin, hoursAgo, 'Клиент подписал договор'); };
  const sum = (list) => list.reduce((t, i) => t + i.price * (i.quantity ?? 1), 0);

  for (const [ci, master, status, hAgo, complaint, diagnosis, items, prepay = 0, parts = []] of plan) {
    const cl = clients[ci];
    const total = sum(items) + (status === 'extra' ? sum(parts) : 0);
    // demo-ключи: wait — договорились, ждём предоплату; extra — доплата за запчасти; done_unpaid — готово, остаток не оплачен;
    // paid — готово и всё оплачено; issued — выдано
    const real = { wait: 'review', extra: 'repair', done_unpaid: 'done', paid: 'done' }[status] ?? status;
    const t = (k) => hAgo - k * Math.max(0.15, hAgo / 12);
    const r = ins('repairs', { client_id: cl.id, car_id: cl.car, master_id: master, status: real, complaint, mileage: 10000 + ci * 3170, diagnosis: status === 'check' ? '' : diagnosis,
      master_note: parts.length ? 'Нужна запчасть, без неё не закончить' : '', pay_target: 0, status_at: stamp(0), created_by: admin, created_at: stamp(hAgo) });
    lines(r, items, 'check', t(2));
    log(r, null, 'new', admin, t(0)); log(r, 'new', 'check', admin, t(1)); log(r, 'check', 'review', 'm' + master, t(2));
    if (status === 'review') { db.prepare('UPDATE repairs SET status_at = ? WHERE id = ?').run(stamp(t(2)), r); continue; }
    if (status === 'wait') { sign(r, t(3)); log(r, 'review', 'review', admin, t(3), `Договорились. Ждём предоплату ${prepay} сомони`); db.prepare('UPDATE repairs SET prepay_amount = ?, wait_prepay = 1, status_at = ? WHERE id = ?').run(prepay, stamp(t(3)), r); continue; }
    sign(r, t(3));
    if (prepay) { cash('income', cashAcc, prepay, t(4), PAY_STATUSES.prepay, cl.name, boss.full_name, { repair_id: r, description: `Заявка №${r}: ${carText(cl.car)}` }); log(r, 'review', 'repair', admin, t(4), `Договорились. Предоплата внесена: ${prepay} сомони`); db.prepare('UPDATE repairs SET prepay_amount = ? WHERE id = ?').run(prepay, r); }
    else log(r, 'review', 'repair', admin, t(3), 'Договорились. Без предоплаты');
    let paid = prepay;
    if (parts.length) {
      lines(r, parts, status === 'parts' ? 'parts_pending' : 'parts', t(5), status === 'parts' ? null : 1);
      log(r, 'repair', 'parts', 'm' + master, t(5), 'Нужна запчасть');
      if (status === 'parts') { db.prepare('UPDATE repairs SET status_at = ? WHERE id = ?').run(stamp(t(5)), r); continue; }
      log(r, 'parts', 'repair', admin, t(6), `Запчасти покупает сервис (накладная на запчасти №${r}-1). Доплата ${sum(parts)} — к оплате в кассе`);
      db.prepare("UPDATE repairs SET pay_target = ?, status_at = ?, parts_mode = 'service' WHERE id = ?").run(paid + sum(parts), stamp(t(6)), r);
      continue; // extra: ремонт идёт, доплата к оплате
    }
    if (status === 'repair') { db.prepare('UPDATE repairs SET status_at = ? WHERE id = ?').run(stamp(t(4)), r); continue; }
    log(r, 'repair', 'done', 'm' + master, t(7));
    if (['done', 'done_unpaid'].includes(status)) { db.prepare('UPDATE repairs SET status_at = ? WHERE id = ?').run(stamp(t(7)), r); continue; }
    cash('income', ci % 2 ? bankAcc : cashAcc, total - paid, t(9), PAY_STATUSES.final_pay, cl.name, boss.full_name, { repair_id: r, description: `Заявка №${r}: ${carText(cl.car)}` });
    log(r, 'done', 'done', admin, t(9), `${PAY_STATUSES.final_pay}: ${total - paid} сомони`);
    paid = total;
    db.prepare('UPDATE repairs SET status_at = ? WHERE id = ?').run(stamp(t(9)), r);
    if (status === 'issued') { log(r, 'done', 'issued', admin, t(10)); db.prepare('UPDATE repairs SET closed_at = ?, status_at = ? WHERE id = ?').run(day(t(10)), stamp(t(10)), r); }
  }
  extraClients.forEach((x, k) => {
    const cl = { id: ins('clients', { last_name: ['Тошев', 'Бобоева', 'Холов', 'Рустамов'][k], first_name: ['Илхом', 'Сабина', 'Парвиз', 'Азиз'][k], phone: `+992 98 555 3${k} ${k}${k}`, passport: `A 50${k}${k}${k}${k}${k}`, passport_issued: 'ОВД г. Душанбе' }) };
    const car = ins('cars', { client_id: cl.id, brand: x.brand, model: x.model, plate: x.plate });
    const r = ins('repairs', { client_id: cl.id, car_id: car, master_id: x.master, status: x.status, complaint: x.complaint, refusal_reason: x.reason ?? '', status_at: stamp(x.h), created_by: admin, created_at: stamp(x.h + 0.2),
      closed_at: x.status === 'refused' ? day(x.h) : null });
    log(r, null, 'new', admin, x.h + 0.2);
    if (x.master) log(r, 'new', 'check', admin, x.h);
    if (x.status === 'refused') { db.prepare("UPDATE repairs SET diagnosis = 'Износ сайлентблоков задних рычагов' WHERE id = ?").run(r); lines(r, [W('Замена сайлентблоков', 600), P('Сайлентблоки, комплект', 900)], 'check', x.h); log(r, 'review', 'refused', admin, x.h, x.reason); }
  });

  // зарплата мастеров за прошлый месяц: начислена и выплачена из кассы
  const t0 = new Date(`${day(0)}T00:00:00Z`);
  const pFrom = new Date(Date.UTC(t0.getUTCFullYear(), t0.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  const pTo = new Date(Date.UTC(t0.getUTCFullYear(), t0.getUTCMonth(), 0)).toISOString().slice(0, 10);
  for (const [id, name, salary] of [[m1, empName[`m${m1}`], 1800], [m2, empName[`m${m2}`], 1500]]) {
    const cashId = cash('expense', cashAcc, salary, 24 * 8, CAT.salary, name, boss.full_name, { description: `Зарплата: ${name}, период ${pFrom.split('-').reverse().join('.')} – ${pTo.split('-').reverse().join('.')}` });
    ins('employee_payments', { employee_id: id, kind: 'salary', period_from: pFrom, period_to: pTo, days: 26, amount: salary, paid_at: pTo, note: '', cash_id: cashId, paid_amount: salary, pay_date: day(24 * 8) });
  }
  db.prepare("INSERT INTO app_meta (key, value) VALUES ('demo_ids', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(ids));
  return { added: Object.values(ids).reduce((t, l) => t + l.length, 0) };
}

export function clearDemo(db) {
  const m = meta(db);
  if (!m) return 0;
  const ids = JSON.parse(m.value);
  let n = 0;
  for (const t of TABLES) {
    for (const id of ids[t] ?? []) {
      try { n += Number(db.prepare(`DELETE FROM ${t} WHERE id = ?`).run(id).changes); } catch { /* на запись уже ссылаются ваши данные: оставляем */ }
    }
  }
  db.prepare("DELETE FROM app_meta WHERE key = 'demo_ids'").run();
  return n;
}

// «Очистить всё»: удаляет все рабочие данные (клиенты, заявки, касса, сотрудники, ОС…)
// и всех пользователей, кроме того, кто нажал. Настройки, счета и курсы остаются.
const WIPE = ['client_contacts', 'repair_comments', 'contracts', 'sms_log', 'repair_log', 'repair_items', 'repairs', 'cars', 'clients',
  'cash_allocations', 'employee_payments', 'employee_vacations', 'employee_assets', 'cash_entries', 'transfers', 'employees',
  'fixed_assets', 'stock_adjustments', 'material_revaluations', 'production_run_items', 'production_runs',
  'orders', 'customers', 'product_materials', 'products', 'materials'];

export function wipeAll(db, keepUserId) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
  const removed = {};
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    try {
      for (const t of WIPE.filter((x) => tables.has(x))) removed[t] = Number(db.prepare(`DELETE FROM ${t}`).run().changes);
      removed.users = Number(db.prepare('DELETE FROM users WHERE id <> ?').run(keepUserId).changes);
      db.prepare('DELETE FROM sessions WHERE user_id <> ?').run(keepUserId);
      db.prepare('UPDATE users SET employee_id = NULL WHERE id = ?').run(keepUserId);
      db.prepare("DELETE FROM app_meta WHERE key IN ('demo_ids', 'closed_until')").run();
      if (tables.has('sqlite_sequence')) db.prepare(`DELETE FROM sqlite_sequence WHERE name IN (${[...WIPE, 'users'].map(() => '?').join(', ')})`).run(...WIPE, 'users');
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  } finally { db.exec('PRAGMA foreign_keys = ON'); }
  return Object.fromEntries(Object.entries(removed).filter(([, n]) => n > 0));
}
