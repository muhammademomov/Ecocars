import { lineCost, convert } from './db.js';

const TABLES = ['transfers', 'fixed_assets', 'cash_entries', 'employee_payments', 'employee_vacations', 'employee_assets', 'employees', 'orders', 'customers',
  'production_run_items', 'production_runs', 'product_materials', 'products', 'materials', 'accounts'];

const iso = (d) => d.toISOString().slice(0, 10);
const ago = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return iso(d); };

const hasData = (db) => TABLES.filter((t) => t !== 'accounts').some((t) => db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
const meta = (db) => db.prepare("SELECT value FROM app_meta WHERE key = 'demo_ids'").get();

export const demoState = (db) => ({ empty: !hasData(db), loaded: !!meta(db) });

// Демо-данные добавляются к существующим (не затирая их); id созданных записей запоминаются, чтобы удалить именно их.
export function loadDemo(db) {
  const ids = Object.fromEntries(TABLES.map((t) => [t, []]));
  const ins = (table, cols, vals) => {
    const id = Number(db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...vals).lastInsertRowid);
    ids[table].push(id);
    return id;
  };

  // если запись с таким названием уже есть (своя, не демо), демо-запись получает пометку, чтобы не упереться в уникальность
  const free = (table, col, name) => {
    let n = name;
    for (let i = 1; db.prepare(`SELECT 1 FROM ${table} WHERE lower(${col}) = lower(?)`).get(n); i++) n = `${name} (демо${i > 1 ? ` ${i}` : ''})`;
    return n;
  };

  const mat = {};
  for (const [key, name, unit, qty, price] of [
    ['para', 'Парацетамол (субстанция)', 'kg', 120, 85], ['starch', 'Крахмал картофельный', 'kg', 300, 12],
    ['talc', 'Тальк', 'kg', 60, 18], ['stear', 'Стеарат магния', 'kg', 25, 40],
    ['box', 'Коробка картонная', 'pcs', 8000, 0.8], ['label', 'Этикетка', 'pcs', 10000, 0.15],
    ['vitc', 'Аскорбиновая кислота', 'kg', 80, 55], ['sugar', 'Сахарная пудра', 'kg', 150, 9],
  ]) mat[key] = ins('materials', ['name', 'unit', 'initial_quantity', 'quantity', 'price'], [free('materials', 'name', name), unit, qty, qty, price]);

  const prod = {};
  for (const [key, name, desc, recipe] of [
    ['para', 'Парацетамол 500 мг, 10 таблеток', 'Упаковка: 10 таблеток по 500 мг', [['para', 5, 'g'], ['starch', 2, 'g'], ['talc', 0.3, 'g'], ['stear', 0.1, 'g'], ['box', 1, 'pcs'], ['label', 1, 'pcs']]],
    ['vitc', 'Витамин C 100 мг, 30 драже', 'Банка: 30 драже', [['vitc', 3, 'g'], ['sugar', 12, 'g'], ['starch', 2, 'g'], ['box', 1, 'pcs'], ['label', 1, 'pcs']]],
    ['pow', 'Порошок от простуды, саше', 'Коробка: 10 саше', [['para', 4, 'g'], ['vitc', 1, 'g'], ['sugar', 30, 'g'], ['box', 1, 'pcs'], ['label', 1, 'pcs']]],
  ]) {
    const pname = free('products', 'name', name);
    prod[key] = { id: ins('products', ['name', 'description'], [pname, desc]), name: pname, recipe };
    for (const [m, amount, unit] of recipe) ins('product_materials', ['product_id', 'material_id', 'amount', 'unit'], [prod[key].id, mat[m], amount, unit]);
  }

  // Выпуски списывают сырьё со склада так же, как обычное производство.
  for (const [key, qty, days] of [['para', 2500, 100], ['vitc', 1400, 90], ['pow', 1000, 80], ['para', 500, 20], ['vitc', 100, 12], ['pow', 500, 5]]) {
    const p = prod[key];
    const run = ins('production_runs', ['product_id', 'product_name', 'quantity', 'produced_at', 'note'], [p.id, p.name, qty, ago(days), 'Демо-партия']);
    for (const [m, amount, unit] of p.recipe) {
      const row = db.prepare('SELECT * FROM materials WHERE id = ?').get(mat[m]);
      const total = amount * qty;
      db.prepare('UPDATE materials SET quantity = MAX(0, quantity - ?) WHERE id = ?').run(convert(total, unit, row.unit), row.id);
      ins('production_run_items', ['run_id', 'material_id', 'material_name', 'amount', 'unit', 'material_unit', 'price', 'cost'],
        [run, row.id, row.name, total, unit, row.unit, row.price, lineCost(total, unit, row.unit, row.price)]);
    }
  }

  const cust = {};
  for (const [key, name, person, phone, address, manager] of [
    ['a1', 'Аптека «Шифо»', 'Рустам Джураев', '+992 900 11 22 33', 'Душанбе, ул. Рудаки 10', 'Алишер'],
    ['a2', 'Аптека «Саломат»', 'Мадина Каримова', '+992 901 44 55 66', 'Худжанд, ул. Ленина 5', 'Нигора'],
    ['a3', 'Сеть аптек «Дори»', 'Фируза Назарова', '+992 902 77 88 99', 'Душанбе, пр. Сомони 25', 'Фаррух'],
    ['a4', 'Больница №3', 'Сухроб Расулов', '+992 903 12 34 56', 'Бохтар, ул. Мира 2', 'Алишер'],
    ['a5', 'ООО «Фармсервис»', 'Далер Саидов', '+992 904 98 76 54', 'Куляб, ул. Гафурова 14', 'Нигора'],
  ]) { const cname = free('customers', 'name', name); cust[key] = { id: ins('customers', ['name', 'contact_person', 'phone', 'address', 'manager'], [cname, person, phone, address, manager]), name: cname }; }

  const demoOrders = [];
  // [заказчик, продукт, кол-во, цена, менеджер, статус доставки, дней назад, льгота дней]
  for (const [c, p, qty, price, manager, status, back, grace] of [
    ['a1', 'para', 500, 6.5, 'Алишер', 'delivered', 40, 14], ['a1', 'vitc', 300, 11, 'Алишер', 'delivered', 45, 30],
    ['a2', 'para', 400, 6.5, 'Нигора', 'delivered', 50, 30], ['a2', 'pow', 200, 9, 'Нигора', 'warehouse', 3, 14],
    ['a3', 'vitc', 600, 10.5, 'Фаррух', 'delivered', 70, 30], ['a3', 'para', 1000, 6.2, 'Фаррух', 'delivered', 25, 14],
    ['a4', 'pow', 150, 9.5, 'Алишер', 'delivered', 33, 21], ['a4', 'para', 250, 6.5, 'Алишер', 'new', 1, 0],
    ['a5', 'vitc', 400, 11, 'Нигора', 'delivered', 18, 7], ['a5', 'pow', 300, 9, 'Фаррух', 'cancelled', 30, 0],
    ['a3', 'pow', 500, 8.8, 'Фаррух', 'delivered', 60, 30], ['a1', 'pow', 100, 9, 'Алишер', 'warehouse', 2, 0],
    ['a2', 'vitc', 120, 10.5, 'Нигора', 'warehouse', 1, 14],
    ['a5', 'para', 150, 6.5, 'Нигора', 'delivered', 4, 0],
  ]) demoOrders.push({ id: ins('orders', ['product_id', 'product_name', 'customer_id', 'customer', 'quantity', 'price', 'manager', 'status', 'sold_at', 'delivered_at', 'shipped_at', 'grace_days', 'note'],
    [prod[p].id, prod[p].name, cust[c].id, cust[c].name, qty, price, manager, status, ago(back), status === 'delivered' ? ago(Math.max(0, back - 1)) : null,
      status === 'delivered' ? ago(back) : null, grace, 'Демо']), c, total: qty * price, back, grace, status });

  for (const [name, position, phone, hireAgo, salary, wd, dismissedAgo] of [
    ['Алишер Каримов', 'Начальник производства', '+992 900 00 11 11', 1000, 6500, 26, null],
    ['Нигора Рахимова', 'Менеджер по продажам', '+992 901 00 22 22', 900, 4200, 22, null],
    ['Фаррух Саидов', 'Менеджер по продажам', '+992 902 00 33 33', 400, 3800, 22, null],
    ['Мадина Юсупова', 'Оператор линии', '+992 903 00 44 44', 250, 2600, 26, null],
    ['Умед Холов', 'Кладовщик', '+992 904 00 55 55', 700, 2900, 26, null],
    ['Саидджон Назаров', 'Водитель', '+992 905 00 66 66', 500, 2700, 26, 40],
  ]) {
    const id = ins('employees', ['full_name', 'position', 'phone', 'hire_date', 'dismissed_at', 'salary', 'work_days_month', 'vacation_days_year', 'note'],
      [name, position, phone, ago(hireAgo), dismissedAgo ? ago(dismissedAgo) : null, salary, wd, 24, 'Демо']);
    const daily = salary / wd;
    for (const [from, to, days, kind] of [[60, 31, wd, 'salary'], [30, 1, wd - 2, 'salary']]) {
      if (dismissedAgo && to < dismissedAgo) continue;
      ins('employee_payments', ['employee_id', 'kind', 'period_from', 'period_to', 'days', 'amount', 'paid_at', 'note'],
        [id, kind, ago(from), ago(to), days, Math.round(daily * days), ago(to), 'Демо']);
    }
  }
  // Касса: приход от заказчиков (агент = менеджер заказчика) и расходы с разных счетов.
  // Счета: обычные уже есть в системе, добавляем долларовый и его курс (9,22 сомони за 1 доллар)
  const acc = Object.fromEntries(db.prepare('SELECT id, key FROM accounts WHERE key IS NOT NULL').all().map((a) => [a.key, a.id]));
  acc.usd = ins('accounts', ['name', 'bank', 'kind', 'currency'], [free('accounts', 'name', 'Алиф USD (демо)'), 'Алиф', 'bank', 'USD']);
  db.prepare("INSERT INTO exchange_rates (currency, rate, updated_at) VALUES ('USD', 9.22, ?) ON CONFLICT(currency) DO UPDATE SET rate = excluded.rate").run(iso(new Date()));
  let pko = 0; let rko = 0;
  const cashRow = (kind, back, category, description, counterparty, customerKey, responsible, method, amountIn, rate = 1) => {
    const number = kind === 'income' ? `ПКО-${String(++pko).padStart(4, '0')}` : `РКО-${String(++rko).padStart(4, '0')}`;
    const amountTjs = Math.round(amountIn * rate * 100) / 100;
    const amount = amountTjs; // для распределения по заявкам и для сомонёвых счетов
    const cashId = ins('cash_entries', ['kind', 'number', 'entry_date', 'category', 'description', 'counterparty', 'customer_id', 'responsible', 'method', 'account_id', 'rate', 'amount', 'amount_tjs'],
      [kind, number, ago(back), category, description, counterparty, customerKey ? cust[customerKey].id : null, responsible, db.prepare('SELECT key FROM accounts WHERE id = ?').get(acc[method])?.key ?? `acc${acc[method]}`, acc[method], rate, amountIn, amountTjs]);
    if (kind === 'income' && customerKey) { // оплата гасит заявки заказчика от старых к новым
      let left = amount;
      const open = demoOrders.filter((o) => o.c === customerKey && o.status !== 'cancelled').sort((a, b) => b.back - a.back);
      for (const o of open) {
        const taken = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM cash_allocations WHERE order_id = ?').get(o.id).s;
        const part = Math.min(left, o.total - taken);
        if (part > 0.005) { db.prepare('INSERT INTO cash_allocations (cash_id, order_id, amount) VALUES (?, ?, ?)').run(cashId, o.id, part); left -= part; }
        if (left <= 0.005) break;
      }
    }
  };
  cashRow('income', 35, 'Оплата от заказчика', 'Оплата за парацетамол сразу', cust.a1.name, 'a1', 'Алишер', 'cash', 3250);
  cashRow('income', 30, 'Оплата от заказчика', 'Оплата по самой старой заявке', cust.a3.name, 'a3', 'Фаррух', 'amonatbonk', 4400);
  cashRow('income', 22, 'Оплата от заказчика', 'Частичная оплата, остаток через месяц', cust.a2.name, 'a2', 'Нигора', 'alif', 1500);
  cashRow('income', 12, 'Оплата от заказчика', 'Вторая оплата заказчика наличными', cust.a1.name, 'a1', 'Алишер', 'cash', 2000);
  cashRow('income', 10, 'Оплата от заказчика', 'Частичная оплата, остаток в долг', cust.a4.name, 'a4', 'Алишер', 'dci', 800);
  cashRow('income', 3, 'Оплата от заказчика', 'Оплата наличными при отгрузке', cust.a5.name, 'a5', 'Нигора', 'cash', 1200);
  cashRow('income', 6, 'Оплата от заказчика', 'Оплата в долларах (300 USD по курсу 9,20)', cust.a2.name, 'a2', 'Нигора', 'usd', 300, 9.2);
  // Перемещение из кассы на долларовый счёт по курсу 9,22
  ins('transfers', ['number', 'entry_date', 'from_account_id', 'to_account_id', 'amount_from', 'amount_to', 'rate', 'tjs_value', 'responsible', 'note'],
    ['ПРМ-0001', ago(8), acc.cash, acc.usd, 600, 65.08, 9.22, 600, 'Умед Холов', 'Положили часть кассы на долларовый счёт']);
  cashRow('expense', 32, 'Закупка сырья', 'Парацетамол (субстанция), 50 кг', 'Поставщик «Хим-Трейд»', null, 'Алишер', 'amonatbonk', 4250);
  cashRow('expense', 28, 'Аренда', 'Аренда склада за месяц', 'ИП Рахмонов', null, 'Умед', 'cash', 1800);
  cashRow('expense', 15, 'Транспорт', 'Доставка заказа в Худжанд', 'Транспортная компания', null, 'Фаррух', 'alif', 350);
  cashRow('expense', 9, 'Коммунальные услуги', 'Электричество и вода', '', null, 'Умед', 'dci', 640);
  cashRow('expense', 4, 'Зарплата', 'Аванс сотрудникам', '', null, 'Нигора', 'cash', 3000);
  cashRow('expense', 1, 'Ремонт и обслуживание', 'Ремонт упаковочной линии', 'Мастерская «Сармаст»', null, 'Алишер', 'cash', 900);
  // Основные средства: годовой процент амортизации разный по видам
  for (const [name, category, inv, backDays, cost, rate, who] of [
    ['Упаковочная линия', 'Оборудование', 'ОС-001', 240, 12000, 10, 'Алишер Каримов'],
    ['Таблетпресс', 'Оборудование', 'ОС-002', 200, 9000, 12, 'Мадина Юсупова'],
    ['Погрузчик-тележка', 'Складская техника', 'ОС-003', 300, 1500, 20, 'Умед Холов'],
    ['Ноутбук Lenovo', 'Компьютеры и техника', 'ОС-004', 280, 3500, 25, 'Алишер Каримов'],
    ['Автомобиль (грузовой)', 'Транспорт', 'ОС-005', 330, 25000, 15, 'Саидджон Назаров'],
  ]) ins('fixed_assets', ['name', 'category', 'inventory_no', 'purchase_date', 'cost', 'depreciation_rate', 'responsible', 'note'], [name, category, inv, ago(backDays), cost, rate, who, 'Демо']);

  const emp = db.prepare('SELECT id FROM employees ORDER BY id').all().map((r) => r.id);
  const first = ids.employees;
  ins('employee_payments', ['employee_id', 'kind', 'period_from', 'period_to', 'days', 'amount', 'paid_at', 'note'], [first[0], 'bonus', ago(30), ago(1), 0, 1500, ago(5), 'Премия за квартал']);
  ins('employee_vacations', ['employee_id', 'kind', 'start_date', 'end_date', 'note'], [first[0], 'annual', ago(200), ago(187), 'Демо']);
  ins('employee_vacations', ['employee_id', 'kind', 'start_date', 'end_date', 'note'], [first[1], 'annual', ago(100), ago(93), 'Демо']);
  ins('employee_vacations', ['employee_id', 'kind', 'start_date', 'end_date', 'note'], [first[3], 'sick', ago(20), ago(16), 'Демо']);
  ins('employee_assets', ['employee_id', 'name', 'inventory_no', 'value', 'issued_at'], [first[0], 'Ноутбук Lenovo', 'ИН-001', 7500, ago(600)]);
  ins('employee_assets', ['employee_id', 'name', 'inventory_no', 'value', 'issued_at'], [first[1], 'Ноутбук HP', 'ИН-002', 6200, ago(400)]);
  ins('employee_assets', ['employee_id', 'name', 'inventory_no', 'value', 'issued_at'], [first[1], 'Смартфон Samsung', 'ИН-003', 2500, ago(400)]);
  ins('employee_assets', ['employee_id', 'name', 'inventory_no', 'value', 'issued_at'], [first[4], 'Погрузчик-тележка', 'ИН-004', 4000, ago(650)]);
  ins('employee_assets', ['employee_id', 'name', 'inventory_no', 'value', 'issued_at', 'returned_at'], [first[5], 'Планшет', 'ИН-005', 3000, ago(480), ago(40)]);
  void emp;

  db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('demo_ids', ?)").run(JSON.stringify(ids));
  return Object.fromEntries(Object.entries(ids).map(([t, v]) => [t, v.length]));
}

// Удаляет только записи, созданные демо; то, что добавили вы сами, остаётся.
export function clearDemo(db) {
  const row = meta(db);
  if (!row) return 0;
  const ids = JSON.parse(row.value);
  let removed = 0;
  for (const t of TABLES) {
    for (const id of ids[t] ?? []) {
      try { removed += Number(db.prepare(`DELETE FROM ${t} WHERE id = ?`).run(id).changes); } catch { /* запись уже связана с вашими данными */ }
    }
  }
  db.prepare("DELETE FROM app_meta WHERE key = 'demo_ids'").run();
  return removed;
}
