import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';

export const UNITS = {
  g: { label: 'г', family: 'mass', factor: 1 },
  kg: { label: 'кг', family: 'mass', factor: 1000 },
  ml: { label: 'мл', family: 'volume', factor: 1 },
  l: { label: 'л', family: 'volume', factor: 1000 },
  pcs: { label: 'шт', family: 'count', factor: 1 },
};

// Статус заявки показывает, где она сейчас (доставка). Оплата считается отдельно по кассе.
export const ORDER_STATUSES = {
  new: 'Новая',
  warehouse: 'На складе',
  delivered: 'Доставлена',
  cancelled: 'Отменена',
};

export const CASH_METHODS = {
  cash: 'Наличные', amonatbonk: 'Амонатбонк', dci: 'ДСИ', alif: 'Алиф', eskhata: 'Эсхата', other: 'Другое',
};
// Особые статьи кассы: они не доход и не расход в ОПиУ.
export const CAT = {
  founderIn: 'Вклад учредителя / уставный капитал', // в капитал
  dividends: 'Выплата учредителю (дивиденды)', // из прибыли прошлых периодов
  refund: 'Возврат клиенту', // возврат оплаты по заявке
  parts: 'Закупка запчастей', // на склад запчастей, в расходы — через себестоимость проданного
  asset: 'Покупка основных средств', // в основные средства, в расходы — через амортизацию
  salary: 'Зарплата', advance: 'Аванс',
};
export const CASH_CATEGORIES = {
  income: ['Предоплата за ремонт', 'Доплата за запчасти', 'Оплата за ремонт', CAT.founderIn, 'Прочий приход'],
  expense: [CAT.parts, CAT.salary, CAT.advance, 'Аренда', 'Коммунальные услуги', 'Транспорт', 'Ремонт и обслуживание', 'Налоги и сборы', CAT.asset, CAT.refund, CAT.dividends, 'Прочий расход'],
};

// ---------- Автосервис ----------
// Путь заявки: Новый → Диагностика (мастер) → Запрос (админ звонит клиенту, ставит предоплату) → Ремонт (мастер)
// → [Ждём запчасти (админ) → Ремонт] → Готово (админ: остаток и выдача) → Выдано.
// Оплата — не статус: предоплата, доплата и остаток видны в карточке, в истории клиента и в кассе.
// Отказаться клиент может в любом статусе до «Выдано». Все названия статусов — только здесь.
export const REPAIR_STATUSES = {
  new: 'Новый', check: 'Диагностика', review: 'Запрос', repair: 'Ремонт',
  parts: 'Ждём запчасти', done: 'Готово', issued: 'Выдано', refused: 'Отказался',
};
// Названия статусов из прошлых версий — только для истории заявки.
export const OLD_STATUSES = { prepay: 'Предоплата', extra_pay: 'Доплата', final_pay: 'Оплата остатка', closed: 'Завершено' };
// Кто сейчас должен действовать по заявке в этом статусе (ему и приходит уведомление).
export const STATUS_OWNER = {
  new: 'admin', check: 'master', review: 'admin', repair: 'master', parts: 'admin', done: 'admin', issued: null, refused: null,
};
// Заявка ждёт администратора (позвонить, принять оплату, выдать машину). Одна функция для бейджа, вкладки и дашборда.
export const needsOffice = (status) => STATUS_OWNER[status] === 'admin';
// В этих статусах у заявки обязательно есть мастер.
export const MASTER_REQUIRED = ['check', 'repair', 'parts', 'done'];
// До «Выдано» клиент может отказаться.
export const REFUSABLE = ['new', 'check', 'review', 'repair', 'parts', 'done'];
export const FINAL_STATUSES = ['issued', 'refused'];
// Виды оплаты по заявке и статья прихода в кассе для каждого.
export const PAY_STATUSES = { prepay: 'Предоплата за ремонт', extra_pay: 'Доплата за запчасти', final_pay: 'Оплата за ремонт' };
export const ROLES = { director: 'Директор', admin: 'Администратор', master: 'Мастер', accountant: 'Бухгалтер' };
// Разделы CRM. Что видит сотрудник, задаёт его роль.
export const SECTIONS = {
  dashboard: 'Дашборд',
  repairs: 'Заявки: создать, вести, звонить клиенту, договор',
  repairs_view: 'Заявки: только просмотр',
  clients: 'Клиенты',
  sms: 'SMS клиентам',
  master: 'Работа мастера: свои машины, без данных клиента',
  topay: 'Приём оплаты по заявкам',
  cash: 'Касса: ПКО и РКО',
  accounts: 'Банки, счета и перемещения',
  reports: 'Бухгалтерия: ОПиУ, ДДС, баланс, основные средства, закрытие периода',
  staff: 'Сотрудники, зарплата, отпуска, работа мастеров',
  access: 'Логины, настройки, ручная смена статуса',
};
export const ROLE_SECTIONS = {
  director: Object.keys(SECTIONS),
  admin: ['repairs', 'clients', 'sms', 'topay', 'cash'],
  accountant: ['repairs_view', 'cash', 'accounts', 'reports', 'staff'],
  master: ['master'],
};

export const ASSET_CATEGORIES = ['Оборудование', 'Транспорт', 'Компьютеры и техника', 'Мебель и инвентарь', 'Здания и помещения', 'Прочее'];

export const PAYMENT_KINDS = { salary: 'Зарплата', advance: 'Аванс', bonus: 'Премия' };
export const VACATION_KINDS = { annual: 'Ежегодный отпуск', unpaid: 'Без сохранения', sick: 'Больничный' };

// Сколько стоит `amount` в единице `unit`, если цена задана за 1 `matUnit`.
export function lineCost(amount, unit, matUnit, price) {
  const a = UNITS[unit];
  const m = UNITS[matUnit];
  if (!a || !m || a.family !== m.family) return null;
  return (amount * a.factor / m.factor) * price;
}

// Перевод количества из одной единицы в другую (только внутри одного семейства).
export function convert(amount, from, to) {
  const a = UNITS[from];
  const b = UNITS[to];
  if (!a || !b || a.family !== b.family) return null;
  return amount * a.factor / b.factor;
}

// Себестоимость единицы продукта на дату: средняя по выпускам до этой даты (если их не было, по всем выпускам;
// если выпусков нет совсем, по составу продукта). Фиксируется в заявке при доставке, чтобы прошлые отчёты не менялись.
export function unitCostAt(db, productId, day) {
  if (!productId) return 0;
  const sums = (cond, args) => db.prepare(`SELECT COALESCE(SUM(r.quantity), 0) AS qty,
    COALESCE(SUM((SELECT COALESCE(SUM(i.cost), 0) FROM production_run_items i WHERE i.run_id = r.id)), 0) AS cost
    FROM production_runs r WHERE r.product_id = ? ${cond}`).get(productId, ...args);
  let a = sums('AND r.produced_at <= ?', [day]);
  if (!(a.qty > 0)) a = sums('', []);
  if (a.qty > 0) return a.cost / a.qty;
  return db.prepare('SELECT pm.amount, pm.unit, m.unit AS mu, m.price FROM product_materials pm JOIN materials m ON m.id = pm.material_id WHERE pm.product_id = ?')
    .all(productId).reduce((t, r) => t + (lineCost(r.amount, r.unit, r.mu, r.price) ?? 0), 0);
}

export function openDb(file = process.env.DB_FILE || 'data/ecocars.db') {
  if (file !== ':memory:') mkdirSync(file.replace(/[^/]*$/, '') || '.', { recursive: true });
  const db = new DatabaseSync(file);
  renameLegacySales(db);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS materials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      unit TEXT NOT NULL,
      initial_quantity REAL NOT NULL DEFAULT 0,
      quantity REAL NOT NULL DEFAULT 0,
      price REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS product_materials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE RESTRICT,
      amount REAL NOT NULL,
      unit TEXT NOT NULL,
      UNIQUE (product_id, material_id)
    );
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      contact_person TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      product_name TEXT NOT NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE RESTRICT,
      customer TEXT NOT NULL,
      quantity REAL NOT NULL,
      price REAL NOT NULL,
      manager TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      sold_at TEXT NOT NULL,
      grace_days INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cash_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
      number TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      counterparty TEXT NOT NULL DEFAULT '',
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      responsible TEXT NOT NULL DEFAULT '',
      method TEXT NOT NULL,
      amount REAL NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS fixed_assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      inventory_no TEXT NOT NULL DEFAULT '',
      purchase_date TEXT NOT NULL,
      cost REAL NOT NULL,
      depreciation_rate REAL NOT NULL DEFAULT 0,
      responsible TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      disposed_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT UNIQUE,
      name TEXT NOT NULL,
      bank TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'bank',
      currency TEXT NOT NULL DEFAULT 'TJS',
      opening_balance REAL NOT NULL DEFAULT 0,
      opening_rate REAL NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS exchange_rates (
      currency TEXT PRIMARY KEY,
      rate REAL NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      from_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      to_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      amount_from REAL NOT NULL,
      amount_to REAL NOT NULL,
      rate REAL NOT NULL DEFAULT 1,
      tjs_value REAL NOT NULL,
      responsible TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS material_revaluations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      material_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
      entry_date TEXT NOT NULL,
      amount REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stock_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      product_name TEXT NOT NULL DEFAULT '',
      entry_date TEXT NOT NULL,
      quantity REAL NOT NULL,
      unit_cost REAL,
      reason TEXT NOT NULL,
      responsible TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS cash_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cash_id INTEGER NOT NULL REFERENCES cash_entries(id) ON DELETE CASCADE,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      amount REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      position TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      hire_date TEXT NOT NULL,
      dismissed_at TEXT,
      salary REAL NOT NULL DEFAULT 0,
      work_days_month INTEGER NOT NULL DEFAULT 26,
      vacation_days_year INTEGER NOT NULL DEFAULT 24,
      photo TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS employee_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'salary',
      period_from TEXT NOT NULL,
      period_to TEXT NOT NULL,
      days INTEGER NOT NULL DEFAULT 0,
      amount REAL NOT NULL,
      paid_at TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS employee_vacations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'annual',
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS employee_assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      inventory_no TEXT NOT NULL DEFAULT '',
      value REAL NOT NULL DEFAULT 0,
      issued_at TEXT NOT NULL,
      returned_at TEXT,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS production_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      product_name TEXT NOT NULL,
      quantity REAL NOT NULL,
      produced_at TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS production_run_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES production_runs(id) ON DELETE CASCADE,
      material_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
      material_name TEXT NOT NULL,
      amount REAL NOT NULL,
      unit TEXT NOT NULL,
      material_unit TEXT NOT NULL,
      price REAL NOT NULL,
      cost REAL NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      login TEXT NOT NULL UNIQUE COLLATE NOCASE,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      last_name TEXT NOT NULL,
      first_name TEXT NOT NULL,
      middle_name TEXT NOT NULL DEFAULT '',
      birth_date TEXT,
      phone TEXT NOT NULL DEFAULT '',
      passport TEXT NOT NULL DEFAULT '',
      passport_issued TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS cars (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
      brand TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      year INTEGER,
      vin TEXT NOT NULL DEFAULT '',
      plate TEXT NOT NULL DEFAULT '',
      tech_passport TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS repairs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
      car_id INTEGER NOT NULL REFERENCES cars(id) ON DELETE RESTRICT,
      master_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'new',
      complaint TEXT NOT NULL DEFAULT '',
      mileage INTEGER,
      diagnosis TEXT NOT NULL DEFAULT '',
      master_note TEXT NOT NULL DEFAULT '',
      refusal_reason TEXT NOT NULL DEFAULT '',
      pay_target REAL NOT NULL DEFAULT 0,
      status_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      closed_at TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS repair_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repair_id INTEGER NOT NULL REFERENCES repairs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('work', 'part')),
      name TEXT NOT NULL,
      quantity REAL NOT NULL DEFAULT 1,
      price REAL NOT NULL DEFAULT 0,
      stage TEXT NOT NULL DEFAULT 'check',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS repair_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repair_id INTEGER NOT NULL REFERENCES repairs(id) ON DELETE CASCADE,
      from_status TEXT,
      to_status TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      user_name TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sms_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repair_id INTEGER REFERENCES repairs(id) ON DELETE SET NULL,
      client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      phone TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      user_name TEXT NOT NULL DEFAULT '',
      at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repair_id INTEGER NOT NULL UNIQUE REFERENCES repairs(id) ON DELETE CASCADE,
      number TEXT NOT NULL,
      body TEXT NOT NULL,
      signature TEXT NOT NULL,
      signed_at TEXT NOT NULL,
      signed_by_user TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS repairs_status ON repairs(status);
    CREATE INDEX IF NOT EXISTS repairs_master ON repairs(master_id);
  `);
  migrate(db);
  if (!hasColumn(db, 'users', 'sections')) db.exec('ALTER TABLE users ADD COLUMN sections TEXT');
  if (!hasColumn(db, 'users', 'employee_id')) db.exec('ALTER TABLE users ADD COLUMN employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL');
  if (!hasColumn(db, 'cash_entries', 'repair_id')) db.exec('ALTER TABLE cash_entries ADD COLUMN repair_id INTEGER REFERENCES repairs(id) ON DELETE SET NULL');
  migrateService(db);
  return db;
}

// EcoCars, вторая версия: роли, отказ с возвратом, запчасти клиента, себестоимость запчастей, комментарии,
// начисление зарплаты, аннулирование ордеров. Каждый шаг можно запускать повторно.
function migrateService(db) {
  const add = (t, col, def) => { if (!hasColumn(db, t, col)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${col} ${def}`); };
  add('repairs', 'kept_amount', 'REAL NOT NULL DEFAULT 0');
  add('repairs', 'parts_mode', "TEXT NOT NULL DEFAULT ''");
  add('repair_items', 'cost', 'REAL NOT NULL DEFAULT 0');
  add('repair_items', 'batch', 'INTEGER');
  add('cash_entries', 'annulled', 'INTEGER NOT NULL DEFAULT 0');
  add('employee_payments', 'paid_amount', 'REAL');
  add('employee_payments', 'pay_date', 'TEXT');
  add('repairs', 'prepay_pct', 'REAL'); // процент предоплаты от суммы накладной; пусто — сумма вписана вручную
  add('repairs', 'prepay_amount', 'REAL'); // предоплата, вписанная вручную суммой; пусто — считается по проценту
  add('repairs', 'wait_prepay', 'INTEGER NOT NULL DEFAULT 0'); // договорились, ждём предоплату в кассе
  db.exec(`
    -- дополнительные телефоны клиента: родственники, друзья, кому звонить, если клиент не отвечает
    CREATE TABLE IF NOT EXISTS client_contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      phone TEXT NOT NULL,
      relation TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS repair_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repair_id INTEGER NOT NULL REFERENCES repairs(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      user_name TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    -- роли: кассира больше нет, его работу (приём оплаты, ПКО и РКО) делает администратор
    UPDATE users SET role = 'admin' WHERE role = 'cashier';
    -- старые выплаты сотрудникам считались выплаченными в день записи
    UPDATE employee_payments SET paid_amount = amount WHERE paid_amount IS NULL;
    UPDATE employee_payments SET pay_date = paid_at WHERE pay_date IS NULL AND paid_amount > 0;
    -- взнос учредителя на старт — это капитал, а не прочий доход
    UPDATE cash_entries SET category = '${CAT.founderIn}' WHERE kind = 'income' AND repair_id IS NULL AND category <> '${CAT.founderIn}'
      AND (description = 'Взнос в кассу на старт' OR (number = 'ПКО-0001' AND description LIKE '%Взнос в кассу%'));
  `);
  // телефоны клиентов в одном виде «+992 XX XXX XX XX», чтобы находились дубликаты
  for (const c of db.prepare('SELECT id, phone FROM clients').all()) {
    let d = String(c.phone ?? '').replace(/\D/g, '');
    if (d.length === 12 && d.startsWith('992')) d = d.slice(3);
    if (d.length !== 9) continue;
    const f = `+992 ${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5, 7)} ${d.slice(7)}`;
    if (f !== c.phone) db.prepare('UPDATE clients SET phone = ? WHERE id = ?').run(f, c.id);
  }
  // в описании оплаты по заявке всегда есть машина и госномер
  for (const e of db.prepare("SELECT e.id, e.repair_id, c.brand, c.model, c.year, c.plate FROM cash_entries e JOIN repairs r ON r.id = e.repair_id JOIN cars c ON c.id = r.car_id WHERE e.description NOT LIKE '%:%'").all()) {
    const car = [e.brand, e.model, e.year].filter(Boolean).join(' ');
    db.prepare('UPDATE cash_entries SET description = ? WHERE id = ?').run(`Заявка №${e.repair_id}: ${car}${e.plate ? `, ${e.plate}` : ''}`, e.id);
  }
  // в «Диагностике» без мастера заявка стоять не может: возвращаем её в «Новый», администратор отправит заново
  const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
  for (const r of db.prepare("SELECT id FROM repairs WHERE status = 'check' AND master_id IS NULL").all()) {
    db.prepare("UPDATE repairs SET status = 'new', status_at = ? WHERE id = ?").run(stamp, r.id);
    db.prepare("INSERT INTO repair_log (repair_id, from_status, to_status, user_name, note, at) VALUES (?, 'check', 'new', 'Система', 'Мастер не назначен: заявка возвращена в «Новый»', ?)").run(r.id, stamp);
  }
  // оплата больше не статус: «Предоплата» → «Запрос» (ждёт предоплату), «Доплата» → «Ремонт» (доплата к оплате),
  // «Оплата остатка» и «Завершено» → «Готово». Дата выручки и себестоимости (closed_at) у «Завершено» сохраняется.
  const moves = [['prepay', 'review', 'Ждёт предоплату'], ['extra_pay', 'repair', 'Доплата за запчасти — к оплате'], ['final_pay', 'done', 'Остаток — к оплате'], ['closed', 'done', 'Оплачено']];
  for (const [from, to, note] of moves) {
    for (const r of db.prepare('SELECT id FROM repairs WHERE status = ?').all(from)) {
      db.prepare(`UPDATE repairs SET status = ?, wait_prepay = ?, prepay_amount = CASE WHEN ? THEN pay_target ELSE prepay_amount END WHERE id = ?`).run(to, from === 'prepay' ? 1 : 0, from === 'prepay' ? 1 : 0, r.id);
      db.prepare('INSERT INTO repair_log (repair_id, from_status, to_status, user_name, note, at) VALUES (?, ?, ?, \'Система\', ?, ?)').run(r.id, from, to, `Статусы упрощены. ${note}`, stamp);
    }
  }
}

// quantity — остаток на складе, initial_quantity — первоначальное количество (израсходовано = initial − quantity).
function migrate(db) {
  migrateInitialQuantity(db);
  migrateOrderCustomers(db);
  migrateOrderPayments(db);
  migrateAccounts(db);
  migrateAdjustments(db);
  migrateRepairMasters(db);
  if (!hasColumn(db, 'employee_payments', 'cash_id')) db.exec('ALTER TABLE employee_payments ADD COLUMN cash_id INTEGER REFERENCES cash_entries(id) ON DELETE SET NULL');
}

// Мастер заявки — сотрудник из «Сотрудники и зарплата» (должность «Мастер»), а не логин в CRM.
// В старых базах master_id ссылался на пользователей: такую ссылку снимаем, мастера назначают заново.
function migrateRepairMasters(db) {
  const fk = db.prepare('PRAGMA foreign_key_list(repairs)').all().find((f) => f.from === 'master_id');
  if (!fk || fk.table === 'employees') return;
  const cols = db.prepare('PRAGMA table_info(repairs)').all().map((c) => c.name).filter((c) => c !== 'master_id');
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`
    CREATE TABLE repairs_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
      car_id INTEGER NOT NULL REFERENCES cars(id) ON DELETE RESTRICT,
      master_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'new',
      complaint TEXT NOT NULL DEFAULT '',
      mileage INTEGER,
      diagnosis TEXT NOT NULL DEFAULT '',
      master_note TEXT NOT NULL DEFAULT '',
      refusal_reason TEXT NOT NULL DEFAULT '',
      pay_target REAL NOT NULL DEFAULT 0,
      status_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      closed_at TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO repairs_new (${cols.join(', ')}) SELECT ${cols.join(', ')} FROM repairs;
    DROP TABLE repairs;
    ALTER TABLE repairs_new RENAME TO repairs;
  `);
  db.exec('PRAGMA foreign_keys = ON');
}

// Корректировки склада остаются в учёте и после удаления продукта (раньше удалялись вместе с ним) и хранят себестоимость на дату.
function migrateAdjustments(db) {
  const cols = db.prepare('PRAGMA table_info(stock_adjustments)').all();
  if (cols.some((c) => c.name === 'product_id' && c.notnull)) {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(`
      CREATE TABLE stock_adjustments_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        product_name TEXT NOT NULL DEFAULT '',
        entry_date TEXT NOT NULL,
        quantity REAL NOT NULL,
        unit_cost REAL,
        reason TEXT NOT NULL,
        responsible TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO stock_adjustments_new (id, product_id, entry_date, quantity, reason, responsible, created_at)
        SELECT id, product_id, entry_date, quantity, reason, responsible, created_at FROM stock_adjustments;
      DROP TABLE stock_adjustments;
      ALTER TABLE stock_adjustments_new RENAME TO stock_adjustments;
    `);
    db.exec('PRAGMA foreign_keys = ON');
  }
  for (const a of db.prepare('SELECT id, product_id, entry_date FROM stock_adjustments WHERE unit_cost IS NULL').all()) {
    db.prepare('UPDATE stock_adjustments SET unit_cost = ?, product_name = COALESCE((SELECT name FROM products WHERE id = ?), product_name) WHERE id = ?')
      .run(unitCostAt(db, a.product_id, a.entry_date), a.product_id, a.id);
  }
}

// Способ оплаты кассы превращается в счёт: наличные и банки становятся счетами в сомони, ордера привязываются к ним.
// Ордер хранит валюту счёта, курс и сумму в сомони (для отчётов).
function migrateAccounts(db) {
  if (!db.prepare('SELECT 1 FROM accounts LIMIT 1').get()) {
    const ins = db.prepare('INSERT INTO accounts (key, name, bank, kind, currency) VALUES (?, ?, ?, ?, ?)');
    for (const [key, label] of Object.entries(CASH_METHODS)) {
      const bank = ['amonatbonk', 'dci', 'alif', 'eskhata'].includes(key);
      ins.run(key, label, bank ? label : '', bank ? 'bank' : 'cash', 'TJS');
    }
  }
  if (!hasColumn(db, 'cash_entries', 'account_id')) db.exec('ALTER TABLE cash_entries ADD COLUMN account_id INTEGER REFERENCES accounts(id) ON DELETE RESTRICT');
  if (!hasColumn(db, 'cash_entries', 'rate')) db.exec('ALTER TABLE cash_entries ADD COLUMN rate REAL NOT NULL DEFAULT 1');
  if (!hasColumn(db, 'cash_entries', 'amount_tjs')) db.exec('ALTER TABLE cash_entries ADD COLUMN amount_tjs REAL');
  db.exec(`
    UPDATE cash_entries SET account_id = (SELECT id FROM accounts WHERE key = cash_entries.method) WHERE account_id IS NULL;
    UPDATE cash_entries SET account_id = (SELECT id FROM accounts WHERE key = 'other') WHERE account_id IS NULL;
    UPDATE cash_entries SET amount_tjs = amount * rate WHERE amount_tjs IS NULL;
  `);
}

const hasColumn = (db, table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);

// Оплата теперь считается по кассе: старый статус «Оплачен» превращается в «Доставлена» + пометку,
// что заявка уже оплачена (в кассе этих денег нет). У заказчика появляется куратор (менеджер).
function migrateOrderPayments(db) {
  if (!hasColumn(db, 'orders', 'legacy_paid')) db.exec('ALTER TABLE orders ADD COLUMN legacy_paid INTEGER NOT NULL DEFAULT 0');
  if (!hasColumn(db, 'orders', 'delivered_at')) db.exec('ALTER TABLE orders ADD COLUMN delivered_at TEXT');
  if (!hasColumn(db, 'orders', 'unit_cost')) db.exec('ALTER TABLE orders ADD COLUMN unit_cost REAL');
  if (!hasColumn(db, 'orders', 'shipped_at')) db.exec('ALTER TABLE orders ADD COLUMN shipped_at TEXT');
  if (!hasColumn(db, 'customers', 'manager')) db.exec("ALTER TABLE customers ADD COLUMN manager TEXT NOT NULL DEFAULT ''");
  db.exec(`
    UPDATE orders SET legacy_paid = 1, status = 'delivered' WHERE status = 'paid';
    UPDATE orders SET status = 'warehouse' WHERE status IN ('in_progress', 'ready');
    UPDATE orders SET status = 'delivered', delivered_at = COALESCE(delivered_at, shipped_at, sold_at) WHERE status = 'courier';
    UPDATE orders SET status = 'delivered' WHERE status = 'shipped';
    UPDATE orders SET delivered_at = sold_at WHERE status = 'delivered' AND delivered_at IS NULL;
    UPDATE orders SET shipped_at = COALESCE(delivered_at, sold_at) WHERE status = 'delivered' AND shipped_at IS NULL;
  `);
  // у уже доставленных заявок фиксируем себестоимость единицы на дату доставки
  for (const o of db.prepare("SELECT id, product_id, delivered_at, sold_at FROM orders WHERE status = 'delivered' AND unit_cost IS NULL").all()) {
    db.prepare('UPDATE orders SET unit_cost = ? WHERE id = ?').run(unitCostAt(db, o.product_id, o.delivered_at ?? o.sold_at), o.id);
  }
}

// Таблица продаж называлась sales, теперь orders (в интерфейсе это по-прежнему «Продажи»).
function renameLegacySales(db) {
  const has = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  if (has('sales') && !has('orders')) db.exec('ALTER TABLE sales RENAME TO orders');
}

// Продажи ссылаются на справочник заказчиков; для старых записей заказчики создаются из названий.
function migrateOrderCustomers(db) {
  if (db.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'customer_id')) return;
  db.exec('BEGIN');
  try {
    db.exec('ALTER TABLE orders ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE RESTRICT');
    const byName = new Map();
    for (const o of db.prepare('SELECT id, customer FROM orders ORDER BY id').all()) {
      const key = o.customer.trim().toLowerCase();
      if (!byName.has(key)) {
        byName.set(key, db.prepare('INSERT INTO customers (name) VALUES (?)').run(o.customer.trim()).lastInsertRowid);
      }
      db.prepare('UPDATE orders SET customer_id = ? WHERE id = ?').run(byName.get(key), o.id);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

function migrateInitialQuantity(db) {
  if (db.prepare('PRAGMA table_info(materials)').all().some((c) => c.name === 'initial_quantity')) return;
  db.exec('BEGIN');
  try {
    db.exec('ALTER TABLE materials ADD COLUMN initial_quantity REAL NOT NULL DEFAULT 0');
    // Для уже существующего сырья: первоначально = остаток + всё, что ушло в выпуски.
    for (const m of db.prepare('SELECT id, unit, quantity FROM materials').all()) {
      let used = 0;
      for (const it of db.prepare('SELECT amount, unit FROM production_run_items WHERE material_id = ?').all(m.id)) {
        used += convert(it.amount, it.unit, m.unit) ?? 0;
      }
      db.prepare('UPDATE materials SET initial_quantity = ? WHERE id = ?').run(m.quantity + used, m.id);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
