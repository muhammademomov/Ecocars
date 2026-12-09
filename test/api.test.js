import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDb, lineCost } from '../db.js';
import { createApp } from '../server.js';

async function start() {
  const server = createServer(createApp(openDb(':memory:')));
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, method = 'GET', body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, data: res.status === 204 ? null : await res.json() };
  };
  return { call, close: () => server.close() };
}

test('lineCost конвертирует единицы', () => {
  assert.equal(lineCost(5, 'g', 'kg', 100), 0.5);
  assert.equal(lineCost(2, 'kg', 'kg', 100), 200);
  assert.equal(lineCost(500, 'ml', 'l', 10), 5);
  assert.equal(lineCost(1, 'g', 'l', 10), null);
});

test('сырьё: добавление, дубликат, валидация, удаление', async () => {
  const { call, close } = await start();
  try {
    const ok = await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 10, price: 100 });
    assert.equal(ok.status, 201);
    assert.equal((await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 1, price: 1 })).status, 409);
    assert.equal((await call('/api/materials', 'POST', { name: '', unit: 'kg', initial_quantity: 1, price: 1 })).status, 400);
    assert.equal((await call('/api/materials', 'POST', { name: 'X', unit: 'kg', initial_quantity: -1, price: 1 })).status, 400);
    assert.equal((await call('/api/materials', 'POST', { name: 'X', unit: 'bad', initial_quantity: 1, price: 1 })).status, 400);
    assert.equal((await call(`/api/materials/${ok.data.id}`, 'DELETE')).status, 204);
  } finally { close(); }
});

test('продукт: состав, себестоимость, защита сырья от удаления', async () => {
  const { call, close } = await start();
  try {
    const powder = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 10, price: 100 })).data;
    const vit = (await call('/api/materials', 'POST', { name: 'Витамин', unit: 'g', initial_quantity: 500, price: 2 })).data;

    const created = await call('/api/products', 'POST', {
      name: 'Таблетки', description: 'тест',
      ingredients: [{ material_id: powder.id, amount: 5, unit: 'g' }, { material_id: vit.id, amount: 3, unit: 'g' }],
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.ingredients.length, 2);
    assert.equal(created.data.total_cost, 5 * 0.1 + 3 * 2); // 0.5 + 6

    assert.equal((await call(`/api/materials/${powder.id}`, 'DELETE')).status, 409);
    assert.equal((await call('/api/products', 'POST', { name: 'Плохой', ingredients: [{ material_id: powder.id, amount: 1, unit: 'ml' }] })).status, 400);
    assert.equal((await call('/api/products', 'POST', { name: 'Дубль', ingredients: [{ material_id: vit.id, amount: 1, unit: 'g' }, { material_id: vit.id, amount: 1, unit: 'g' }] })).status, 400);
    assert.equal((await call('/api/products')).data.length, 1); // неудачные создания откатились

    const upd = await call(`/api/products/${created.data.id}`, 'PUT', { name: 'Таблетки', ingredients: [{ material_id: vit.id, amount: 1, unit: 'kg' }] });
    assert.equal(upd.data.total_cost, 2000);

    assert.equal((await call(`/api/products/${created.data.id}`, 'DELETE')).status, 204);
    assert.equal((await call(`/api/materials/${powder.id}`, 'DELETE')).status, 204);
  } finally { close(); }
});

test('вход по паролю, если задан AUTH_PASS', async () => {
  process.env.AUTH_USER = 'boss';
  process.env.AUTH_PASS = 'secret';
  const { call, close } = await start();
  try {
    const server = (await call('/api/units'));
    assert.equal(server.status, 401);
  } finally { delete process.env.AUTH_PASS; delete process.env.AUTH_USER; close(); }
});

test('производство: списание сырья, нехватка, отмена возвращает сырьё', async () => {
  const { call, close } = await start();
  try {
    const powder = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 1, price: 100 })).data;
    const vit = (await call('/api/materials', 'POST', { name: 'Витамин', unit: 'g', initial_quantity: 100, price: 2 })).data;
    const prod = (await call('/api/products', 'POST', {
      name: 'Таблетки',
      ingredients: [{ material_id: powder.id, amount: 5, unit: 'g' }, { material_id: vit.id, amount: 3, unit: 'g' }],
    })).data;
    const stock = async () => Object.fromEntries((await call('/api/materials')).data.map((m) => [m.name, m.quantity]));

    // 10 единиц по рецепту: 50 г порошка (0.05 кг) и 30 г витамина
    const run = await call('/api/production', 'POST', { product_id: prod.id, quantity: 10, produced_at: '2026-10-10' });
    assert.equal(run.status, 201);
    assert.equal(run.data.items.length, 2);
    assert.equal(run.data.items.find((i) => i.material_name === 'Порошок').amount, 50);
    assert.equal(run.data.total_cost, 50 * 0.1 + 30 * 2); // 5 + 60
    assert.equal(run.data.unit_cost, 6.5);
    assert.deepEqual(await stock(), { Порошок: 0.95, Витамин: 70 });

    // Расход можно изменить вручную
    const manual = await call('/api/production', 'POST', { product_id: prod.id, quantity: 1, items: [{ material_id: vit.id, amount: 10, unit: 'g' }] });
    assert.equal(manual.status, 201);
    assert.equal((await stock()).Витамин, 60);

    // Не хватает сырья: ничего не списывается и запись не создаётся
    const tooMuch = await call('/api/production', 'POST', { product_id: prod.id, quantity: 100 }); // нужно 300 г витамина
    assert.equal(tooMuch.status, 400);
    assert.match(tooMuch.data.error, /Не хватает сырья «Витамин»/);
    assert.deepEqual(await stock(), { Порошок: 0.95, Витамин: 60 });
    assert.equal((await call('/api/production')).data.length, 2);

    // Неверные данные
    assert.equal((await call('/api/production', 'POST', { product_id: 999, quantity: 1 })).status, 400);
    assert.equal((await call('/api/production', 'POST', { product_id: prod.id, quantity: 0 })).status, 400);
    assert.equal((await call('/api/production', 'POST', { product_id: prod.id, quantity: 1, produced_at: 'вчера' })).status, 400);

    // История сохраняется, даже если сырьё и продукт удалены позже
    assert.equal((await call(`/api/production/${manual.data.id}`, 'DELETE')).status, 204);
    assert.equal((await stock()).Витамин, 70); // вернулось
    assert.equal((await call(`/api/production/${run.data.id}`, 'DELETE')).status, 204);
    assert.deepEqual(await stock(), { Порошок: 1, Витамин: 100 });
  } finally { close(); }
});

test('производство: удаление продукта и сырья не стирает историю', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Тальк', unit: 'kg', initial_quantity: 5, price: 10 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Пудра', ingredients: [{ material_id: m.id, amount: 1, unit: 'kg' }] })).data;
    const run = (await call('/api/production', 'POST', { product_id: p.id, quantity: 2 })).data;
    assert.equal((await call(`/api/products/${p.id}`, 'DELETE')).status, 204);
    assert.equal((await call(`/api/materials/${m.id}`, 'DELETE')).status, 204);
    const kept = (await call(`/api/production/${run.id}`)).data;
    assert.equal(kept.product_name, 'Пудра');
    assert.equal(kept.items[0].material_name, 'Тальк');
    assert.equal(kept.total_cost, 20);
    assert.equal((await call(`/api/production/${run.id}`, 'DELETE')).status, 204); // без сырья отмена тоже работает
  } finally { close(); }
});

test('сырьё: первоначально, использовано, остаток', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 10, price: 100 })).data;
    assert.equal(m.initial_quantity, 10);
    assert.equal(m.quantity, 10);
    assert.equal(m.used_quantity, 0);
    const p = (await call('/api/products', 'POST', { name: 'Т', ingredients: [{ material_id: m.id, amount: 1, unit: 'kg' }] })).data;
    await call('/api/production', 'POST', { product_id: p.id, quantity: 4 }); // ушло 4 кг

    let cur = (await call('/api/materials')).data[0];
    assert.deepEqual([cur.initial_quantity, cur.used_quantity, cur.quantity], [10, 4, 6]);

    // привезли ещё: первоначальное 10 -> 15, остаток 6 -> 11, израсходовано не меняется
    const up = await call(`/api/materials/${m.id}`, 'PUT', { name: 'Порошок', unit: 'kg', initial_quantity: 15, price: 100 });
    assert.deepEqual([up.data.initial_quantity, up.data.used_quantity, up.data.quantity], [15, 4, 11]);

    // нельзя поставить меньше, чем уже израсходовано
    const bad = await call(`/api/materials/${m.id}`, 'PUT', { name: 'Порошок', unit: 'kg', initial_quantity: 3, price: 100 });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /меньше уже израсходованного/);
    assert.equal((await call('/api/materials')).data[0].quantity, 11);

    // отмена выпуска уменьшает «использовано»
    const run = (await call('/api/production')).data[0];
    await call(`/api/production/${run.id}`, 'DELETE');
    cur = (await call('/api/materials')).data[0];
    assert.deepEqual([cur.initial_quantity, cur.used_quantity, cur.quantity], [15, 0, 15]);
  } finally { close(); }
});

test('миграция: у старой базы первоначальное количество = остаток + ушедшее в выпуски', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'merosi-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE materials (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, unit TEXT NOT NULL,
      quantity REAL NOT NULL DEFAULT 0, price REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE product_materials (id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER NOT NULL, material_id INTEGER NOT NULL, amount REAL NOT NULL, unit TEXT NOT NULL);
    CREATE TABLE production_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER, product_name TEXT NOT NULL, quantity REAL NOT NULL, produced_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE production_run_items (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL, material_id INTEGER, material_name TEXT NOT NULL, amount REAL NOT NULL, unit TEXT NOT NULL, material_unit TEXT NOT NULL, price REAL NOT NULL, cost REAL NOT NULL);
    INSERT INTO materials (name, unit, quantity, price) VALUES ('Порошок', 'kg', 8, 100), ('Вода', 'l', 50, 1);
    INSERT INTO production_runs (product_name, quantity, produced_at) VALUES ('Т', 2, '2026-10-10');
    INSERT INTO production_run_items (run_id, material_id, material_name, amount, unit, material_unit, price, cost) VALUES (1, 1, 'Порошок', 500, 'g', 'kg', 100, 50);
  `);
  old.close();
  const db = openDb(file);
  const rows = Object.fromEntries(db.prepare('SELECT name, initial_quantity, quantity FROM materials').all().map((r) => [r.name, [r.initial_quantity, r.quantity]]));
  assert.deepEqual(rows, { Порошок: [8.5, 8], Вода: [50, 50] });
  openDb(file); // повторное открытие ничего не ломает и не пересчитывает
  assert.equal(db.prepare('SELECT initial_quantity FROM materials WHERE name = ?').get('Порошок').initial_quantity, 8.5);
});

test('продажи: создание, срок оплаты, статус, проверка данных', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 10, price: 100 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Таблетки', ingredients: [{ material_id: m.id, amount: 1, unit: 'g' }] })).data;
    const sale = { product_id: p.id, customer: 'Аптека №1', quantity: 20, price: 7.5, manager: 'Алишер', status: 'new', sold_at: '2026-10-10', grace_days: 30 };

    const created = await call('/api/orders', 'POST', sale);
    assert.equal(created.status, 201);
    assert.equal(created.data.id, 1);
    assert.equal(created.data.product_name, 'Таблетки');
    assert.equal(created.data.total, 150);
    assert.equal(created.data.due_date, '2026-11-09'); // 10 октября + 30 дней
    assert.equal((await call('/api/orders', 'POST', { ...sale, grace_days: 0 })).data.due_date, '2026-10-10');
    assert.equal((await call('/api/orders', 'POST', { ...sale, sold_at: '2026-12-15', grace_days: 20 })).data.due_date, '2027-01-04'); // через конец года

    // смена статуса
    const paid = await call('/api/orders/1', 'PUT', { ...sale, status: 'delivered', force: true });
    assert.equal(paid.data.status, 'delivered');
    assert.equal(paid.data.payment_status, 'unpaid'); // доставка не означает оплату
    assert.equal((await call('/api/orders')).data.length, 3);
    assert.equal((await call('/api/orders')).data[0].id, 3); // новые сверху

    // смена только статуса (работает и если продукт позже удалён)
    const st = await call('/api/orders/1/status', 'PUT', { status: 'delivered', force: true });
    assert.equal(st.data.status, 'delivered');
    assert.equal((await call('/api/orders/1/status', 'PUT', { status: 'x' })).status, 400);
    assert.equal((await call('/api/orders/999/status', 'PUT', { status: 'delivered' })).status, 404);

    // неверные данные
    for (const bad of [
      { product_id: 999 }, { customer: '' }, { manager: ' ' }, { quantity: 0 }, { price: -1 },
      { status: 'unknown' }, { grace_days: -5 }, { grace_days: 1.5 }, { sold_at: 'вчера' },
    ]) {
      assert.equal((await call('/api/orders', 'POST', { ...sale, ...bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await call('/api/orders/999', 'PUT', sale)).status, 404);
    assert.equal((await call('/api/orders')).data.length, 3);

    // статусы
    assert.deepEqual((await call('/api/orders/statuses')).data.map((s) => s.key), ['new', 'warehouse', 'delivered', 'cancelled']);

    // продажа переживает удаление продукта
    await call(`/api/products/${p.id}`, 'DELETE');
    assert.equal((await call('/api/orders/1')).data.product_name, 'Таблетки');
    assert.equal((await call('/api/orders/1', 'DELETE')).status, 204);
    assert.equal((await call('/api/orders/1')).status, 404);
  } finally { close(); }
});

test('заказчики: справочник, автосоздание из продажи, переименование, защита от удаления', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 10, price: 100 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Т', ingredients: [{ material_id: m.id, amount: 1, unit: 'g' }] })).data;
    const order = (customer) => ({ product_id: p.id, customer, quantity: 1, price: 5, manager: 'А', sold_at: '2026-10-10', grace_days: 0 });

    // новый заказчик появляется из продажи; повтор в другом регистре не создаёт дубль
    const o1 = (await call('/api/orders', 'POST', order('Аптека Нур'))).data;
    const o2 = (await call('/api/orders', 'POST', order('  аптека нур '))).data;
    assert.equal(o1.customer_id, o2.customer_id);
    assert.equal(o2.customer, 'Аптека Нур');
    let list = (await call('/api/customers')).data;
    assert.equal(list.length, 1);

    // ручное добавление с контактами
    const c = await call('/api/customers', 'POST', { name: 'Больница Шифо', contact_person: 'Дилшод', phone: '+992 900 00 00 00', address: 'Душанбе' });
    assert.equal(c.status, 201);
    assert.equal(c.data.phone, '+992 900 00 00 00');
    assert.equal((await call('/api/customers', 'POST', { name: 'больница шифо' })).status, 409);
    assert.equal((await call('/api/customers', 'POST', { name: ' ' })).status, 400);
    const o3 = (await call('/api/orders', 'POST', order('Больница Шифо'))).data;
    assert.equal(o3.customer_id, c.data.id); // продажа привязалась к существующему

    // переименование меняет название и в продажах
    const renamed = await call(`/api/customers/${o1.customer_id}`, 'PUT', { name: 'Аптека «Нур»', phone: '123' });
    assert.equal(renamed.data.name, 'Аптека «Нур»');
    assert.equal((await call(`/api/orders/${o1.id}`)).data.customer, 'Аптека «Нур»');
    assert.equal((await call(`/api/customers/${o1.customer_id}`, 'PUT', { name: 'Больница Шифо' })).status, 409);
    assert.equal((await call('/api/customers/999', 'PUT', { name: 'X' })).status, 404);

    // с продажами удалить нельзя, без заявок можно
    const blocked = await call(`/api/customers/${c.data.id}`, 'DELETE');
    assert.equal(blocked.status, 409);
    assert.match(blocked.data.error, /есть продажи \(1\)/);
    const empty = (await call('/api/customers', 'POST', { name: 'Пустой' })).data;
    assert.equal((await call(`/api/customers/${empty.id}`, 'DELETE')).status, 204);
    list = (await call('/api/customers')).data;
    assert.equal(list.length, 2);
  } finally { close(); }
});

test('миграция: таблица «продажи» становится «orders», заказчики создаются из названий', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'merosi-')), 'legacy.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE sales (id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER, product_name TEXT NOT NULL, customer TEXT NOT NULL,
      quantity REAL NOT NULL, price REAL NOT NULL, manager TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', sold_at TEXT NOT NULL,
      grace_days INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO sales (product_name, customer, quantity, price, manager, sold_at) VALUES
      ('Т', 'Аптека №1', 1, 5, 'А', '2026-10-10'), ('Т', 'аптека №1', 2, 5, 'А', '2026-10-11'), ('Т', 'Шифо', 3, 5, 'Б', '2026-10-12');
  `);
  old.close();
  const db = openDb(file);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'sales'").get().n, 0);
  const orders = db.prepare('SELECT id, customer_id FROM orders ORDER BY id').all();
  assert.equal(orders.length, 3);
  assert.equal(orders[0].customer_id, orders[1].customer_id); // одинаковые названия слились
  assert.notEqual(orders[0].customer_id, orders[2].customer_id);
  assert.deepEqual(db.prepare('SELECT name FROM customers ORDER BY id').all().map((r) => r.name), ['Аптека №1', 'Шифо']);
  openDb(file); // повторное открытие безопасно
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM customers').get().n, 2);
});

test('HR: сотрудник, выплаты, отпуск, основные средства', async () => {
  const { call, close } = await start();
  try {
    const emp = { full_name: 'Алишер Каримов', position: 'Оператор', hire_date: '2020-01-01', salary: 2600, work_days_month: 26, vacation_days_year: 24 };
    const c = await call('/api/employees', 'POST', emp);
    assert.equal(c.status, 201);
    assert.equal(c.data.daily_rate, 100);
    assert.equal(c.data.status, 'active');
    assert.ok(c.data.work_days > 2000);
    const id = c.data.id;

    for (const bad of [{ full_name: '' }, { hire_date: 'вчера' }, { salary: -1 }, { work_days_month: 0 }, { photo: 'http://x/a.png' }, { dismissed_at: '2019-01-01' }]) {
      assert.equal((await call('/api/employees', 'POST', { ...emp, ...bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await call('/api/employees', 'POST', { ...emp, photo: 'data:image/jpeg;base64,AAAA' })).status, 201);

    const pay = await call(`/api/employees/${id}/payments`, 'POST', { kind: 'salary', period_from: '2026-09-01', period_to: '2026-09-30', days: 20, amount: 2000, paid_at: '2026-10-01' });
    assert.equal(pay.data.paid_total, 2000);
    assert.equal((await call(`/api/employees/${id}/payments`, 'POST', { kind: 'x', period_from: '2026-09-01', period_to: '2026-09-30', amount: 1 })).status, 400);
    assert.equal((await call(`/api/employees/${id}/payments`, 'POST', { period_from: '2026-09-30', period_to: '2026-09-01', amount: 1 })).status, 400);

    const vac = await call(`/api/employees/${id}/vacations`, 'POST', { kind: 'annual', start_date: '2021-07-01', end_date: '2021-07-14' });
    assert.equal(vac.data.vacations[0].days, 14);
    assert.equal(vac.data.vacation_used, 14);
    await call(`/api/employees/${id}/vacations`, 'POST', { kind: 'sick', start_date: '2021-08-01', end_date: '2021-08-05' });
    assert.equal((await call(`/api/employees/${id}`)).data.vacation_used, 14); // больничный не списывается с отпуска

    const as = await call(`/api/employees/${id}/assets`, 'POST', { name: 'Ноутбук', value: 5000, issued_at: '2026-01-10' });
    assert.equal(as.data.assets_on_hand, 1);
    assert.equal(as.data.assets_value, 5000);
    const back = await call(`/api/employee-assets/${as.data.assets[0].id}/return`, 'PUT', { returned_at: '2026-06-01' });
    assert.equal(back.data.assets_on_hand, 0);

    const upd = await call(`/api/employees/${id}`, 'PUT', { ...emp, dismissed_at: '2021-01-01' });
    assert.equal(upd.data.status, 'dismissed');
    assert.equal(upd.data.work_days, 367);
    assert.equal((await call('/api/employees/999')).status, 404);
    assert.equal((await call(`/api/employees/${id}`, 'DELETE')).status, 204);
    assert.equal((await call('/api/employees')).data.length, 1);
  } finally { close(); }
});

test('демо-данные: загрузка в пустую базу и удаление только демо', async () => {
  const { call, close } = await start();
  try {
    assert.deepEqual((await call('/api/demo')).data, { empty: true, loaded: false });
    await call('/api/materials', 'POST', { name: 'Моё сырьё', unit: 'kg', initial_quantity: 1, price: 1 });
    assert.equal((await call('/api/demo', 'POST')).status, 201);
    assert.equal((await call('/api/demo', 'POST')).status, 409);
    assert.deepEqual((await call('/api/demo')).data, { empty: false, loaded: true });
    assert.ok((await call('/api/materials')).data.length >= 6);
    assert.ok((await call('/api/employees')).data.length >= 5);
    const orders = (await call('/api/orders')).data;
    assert.ok(orders.length >= 10);
    // свои записи не удаляются вместе с демо
    assert.equal((await call('/api/demo', 'DELETE')).status, 200);
    assert.deepEqual((await call('/api/materials')).data.map((m) => m.name), ['Моё сырьё']);
    assert.equal((await call('/api/employees')).data.length, 0);
    assert.equal((await call('/api/orders')).data.length, 0);
  } finally { close(); }
});

test('касса: приход, расход, номера ордеров, валидация', async () => {
  const { call, close } = await start();
  try {
    await call('/api/customers', 'POST', { name: 'Аптека №1' });
    const inc = await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-10-01', category: 'Оплата от заказчика', counterparty: 'аптека №1', responsible: 'Алишер', method: 'cash', amount: 500, description: 'за партию' });
    assert.equal(inc.status, 201);
    assert.equal(inc.data.number, 'ПКО-0001');
    assert.ok(inc.data.customer_id);
    const exp = await call('/api/cash', 'POST', { kind: 'expense', entry_date: '2026-10-02', category: 'Аренда', responsible: 'Умед', method: 'alif', amount: 200, force: true });
    assert.equal(exp.data.number, 'РКО-0001');
    assert.equal(exp.data.customer_id, null);
    assert.equal((await call('/api/cash', 'POST', { kind: 'income', responsible: 'А', method: 'dci', amount: 1 })).data.number, 'ПКО-0002');

    for (const bad of [{ kind: 'x' }, { method: 'bitcoin' }, { amount: 0 }, { amount: -5 }, { responsible: '' }, { entry_date: 'вчера' }]) {
      assert.equal((await call('/api/cash', 'POST', { kind: 'expense', entry_date: '2026-10-02', responsible: 'А', method: 'cash', amount: 10, ...bad })).status, 400, JSON.stringify(bad));
    }
    const upd = await call(`/api/cash/${exp.data.id}`, 'PUT', { entry_date: '2026-10-03', responsible: 'Умед', method: 'dci', amount: 250, kind: 'income', force: true });
    assert.equal(upd.data.kind, 'expense'); // тип ордера не меняется
    assert.equal(upd.data.number, 'РКО-0001');
    assert.equal(upd.data.amount, 250);
    assert.equal((await call('/api/cash/999', 'PUT', { responsible: 'А', method: 'cash', amount: 1 })).status, 404);
    const dates = (await call('/api/cash')).data.map((e) => e.entry_date);
    assert.deepEqual(dates, [...dates].sort().reverse()); // свежие даты сверху
    assert.equal((await call('/api/cash/meta')).data.methods.length, 6);
    // новая статья появляется в списке после первого использования
    const before = (await call('/api/cash/meta')).data.categories;
    assert.ok(!before.expense.includes('Спецодежда'));
    await call('/api/cash', 'POST', { kind: 'expense', entry_date: '2026-10-05', category: '  Спецодежда ', responsible: 'А', method: 'cash', amount: 100 });
    await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-10-05', category: 'Грант', responsible: 'А', method: 'cash', amount: 100 });
    const after = (await call('/api/cash/meta')).data.categories;
    assert.ok(after.expense.includes('Спецодежда') && !after.income.includes('Спецодежда'));
    assert.ok(after.income.includes('Грант'));
    assert.equal(after.expense.filter((c) => c === 'Аренда').length, 1);
    assert.equal((await call('/api/cash', 'POST', { kind: 'expense', category: 'x'.repeat(61), responsible: 'А', method: 'cash', amount: 1 })).status, 400);
    assert.equal((await call(`/api/cash/${inc.data.id}`, 'DELETE')).status, 204);
    assert.equal((await call('/api/cash')).data.length, 4);
  } finally { close(); }
});

test('отчёты: ОПиУ, ДДС и баланс связаны между собой', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 10, price: 100 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Таблетки', ingredients: [{ material_id: m.id, amount: 1, unit: 'kg' }] })).data; // 100 за единицу
    await call('/api/production', 'POST', { product_id: p.id, quantity: 4, produced_at: '2026-09-20', items: [{ material_id: m.id, amount: 4, unit: 'kg' }] }); // запас: 6 кг, готовых 4 шт
    await call('/api/orders', 'POST', { product_id: p.id, customer: 'Аптека', quantity: 3, price: 150, manager: 'А', status: 'delivered', sold_at: '2026-10-02', grace_days: 0 }); // выручка 450, себестоимость 300
    await call('/api/orders', 'POST', { product_id: p.id, customer: 'Аптека', quantity: 5, price: 1000, manager: 'А', status: 'warehouse', sold_at: '2026-10-02', grace_days: 0 }); // ещё не доставлена: не выручка и не долг
    const cash = (kind, body) => call('/api/cash', 'POST', { kind, responsible: 'А', method: 'cash', ...body });
    await cash('income', { entry_date: '2026-10-03', category: 'Оплата от заказчика', counterparty: 'Аптека', amount: 200 });
    await cash('income', { entry_date: '2026-10-04', category: 'Грант', amount: 50 });
    await cash('expense', { entry_date: '2026-10-05', category: 'Аренда', amount: 80 });
    await cash('expense', { entry_date: '2026-10-06', category: 'Закупка сырья', amount: 120 });
    await cash('income', { entry_date: '2026-09-01', category: 'Предоплата', amount: 1000, method: 'alif' }); // до периода

    const r = (await call('/api/reports?from=2026-10-01&to=2026-10-31')).data;
    // ОПиУ
    assert.equal(r.pnl.revenue, 450);
    assert.equal(r.pnl.cogs, 300);
    assert.equal(r.pnl.gross, 150);
    assert.equal(r.pnl.opex_total, 80); // закупка сырья в расходы не идёт
    assert.equal(r.pnl.operating, 70);
    assert.equal(r.pnl.other_total, 50);
    assert.equal(r.pnl.net, 120);
    // ДДС
    assert.equal(r.cashflow.opening, 1000);
    assert.equal(r.cashflow.in_total, 250);
    assert.equal(r.cashflow.out_total, 200);
    assert.equal(r.cashflow.closing, 1050);
    // прибыль 120 − рост дебиторки (450 − 200) − рост запасов (120 − 300) = 50 = чистый денежный поток
    assert.equal(r.cashflow.reconciliation.operating_cash, 50);
    assert.equal(r.cashflow.reconciliation.diff, 0);
    // Баланс: деньги те же, что в ДДС; прибыль попадает в капитал; актив = пассив + капитал
    assert.equal(r.balance.cash, 1050);
    assert.equal(r.links.cash_matches, true);
    assert.equal(r.balance.receivable, 250); // заявка 450, оплачено 200 (автоматически привязано к заявке)
    assert.equal(r.balance.advances, 1000); // предоплата без заказчика: аванс
    assert.equal(r.balance.raw_stock, 600);
    assert.equal(r.balance.finished_stock, 100); // 4 произведено − 3 продано
    assert.equal(r.balance.retained_earnings, 120);
    assert.equal(r.balance.assets_total, r.balance.liabilities_total + r.balance.retained_earnings + r.balance.capital);
    assert.ok(Math.abs(r.balance.assets_total - (r.balance.liabilities_total + r.balance.equity_total)) < 0.005); // итог пассива и капитала = итогу актива
    assert.equal((await call('/api/reports?from=2026-11-01&to=2026-10-01')).status, 400);
    assert.equal((await call('/api/reports?from=вчера')).status, 400);
    assert.equal((await call('/api/reports')).status, 200);
  } finally { close(); }
});

test('основные средства: амортизация = цена × % ÷ 12, связь с ОПиУ, ДДС и балансом', async () => {
  const { call, close } = await start();
  try {
    const mk = (b) => call('/api/fixed-assets', 'POST', { name: 'Упаковочная линия', category: 'Оборудование', purchase_date: '2026-08-15', cost: 12000, depreciation_rate: 10, ...b });
    const a = await mk({});
    assert.equal(a.status, 201);
    assert.equal(a.data.monthly_depreciation, 100); // 12000 × 10% ÷ 12
    assert.deepEqual(a.data.schedule.map((y) => y.year).slice(0, 2), [2026, 2027]);
    assert.equal(a.data.schedule[0].amount, 400); // сентябрь–декабрь 2026 (со следующего месяца после покупки)
    assert.equal(a.data.schedule.at(-1).residual, 0); // 120 месяцев, спишется полностью
    for (const bad of [{ name: '' }, { cost: 0 }, { depreciation_rate: 101 }, { depreciation_rate: -1 }, { purchase_date: 'вчера' }, { disposed_at: '2026-01-01' }]) {
      assert.equal((await mk(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await mk({ name: 'Земля', depreciation_rate: 0, cost: 5000 })).data.monthly_depreciation, 0);

    // ОПиУ: амортизация попадает в расходы только за месяцы, в которых она начислена
    const sep = (await call('/api/reports?from=2026-09-01&to=2026-09-30')).data;
    assert.equal(sep.pnl.opex.find((l) => l.name === 'Амортизация основных средств').amount, 100);
    assert.equal(sep.pnl.net, -100);
    const aug = (await call('/api/reports?from=2026-08-01&to=2026-08-31')).data;
    assert.equal(aug.pnl.opex.length, 0); // в месяц покупки амортизации ещё нет
    // периоды не пересекаются: сумма по частям = сумма за весь период
    const parts = ['2026-09-01&to=2026-09-15', '2026-09-16&to=2026-10-31'];
    const sum = [];
    for (const q of parts) sum.push((await call(`/api/reports?from=${q}`)).data.pnl.opex.reduce((t, l) => t + l.amount, 0));
    assert.equal(sum[0] + sum[1], (await call('/api/reports?from=2026-09-01&to=2026-10-31')).data.pnl.opex.reduce((t, l) => t + l.amount, 0));

    // покупка ОС через кассу: не расход, а инвестиция; сверка ДДС сходится
    await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-08-01', category: 'Прочий приход', responsible: 'А', method: 'cash', amount: 20000 });
    await call('/api/cash', 'POST', { kind: 'expense', entry_date: '2026-08-15', category: 'Покупка основных средств', responsible: 'А', method: 'cash', amount: 12000 });
    const r = (await call('/api/reports?from=2026-08-01&to=2026-10-31')).data;
    assert.equal(r.pnl.opex.some((l) => l.name === 'Покупка основных средств'), false);
    assert.ok(r.cashflow.outflows.some((l) => l.name === 'Покупка основных средств' && l.amount === 12000));
    assert.equal(r.cashflow.reconciliation.asset_purchases, 12000);
    assert.equal(r.cashflow.reconciliation.diff, 0);

    // баланс: остаточная стоимость = стоимость − накопленная амортизация
    const list = (await call('/api/fixed-assets')).data;
    const line = list.find((x) => x.name === 'Упаковочная линия');
    assert.ok(line.accumulated >= 100 && line.residual === line.cost - line.accumulated);
    const b = r.balance;
    assert.equal(b.fixed_assets, b.fixed_assets_cost - b.fixed_assets_dep);
    assert.equal(b.assets_total, b.liabilities_total + b.retained_earnings + b.capital);

    // списание: убыток = остаточная стоимость на дату, дальше амортизации нет
    const d = await call(`/api/fixed-assets/${a.data.id}/dispose`, 'PUT', { disposed_at: '2026-10-20' });
    assert.equal(d.data.disposed_at, '2026-10-20');
    const oct = (await call('/api/reports?from=2026-10-01&to=2026-10-31')).data;
    assert.equal(oct.pnl.opex.find((l) => l.name === 'Списание основных средств').amount, 11800); // 12000 − 200 (сентябрь, октябрь)
    const later = (await call('/api/reports?from=2026-11-01&to=2026-12-31')).data;
    assert.ok(!later.pnl.opex.some((l) => l.name === 'Амортизация основных средств'));
    assert.equal((await call(`/api/fixed-assets/${a.data.id}/dispose`, 'PUT', { disposed_at: '2026-01-01' })).status, 400);
    assert.equal((await call('/api/fixed-assets/999')).status, 404);

    // новая категория появляется в списке сама
    await mk({ name: 'Вилочный погрузчик', category: 'Складская техника' });
    assert.ok((await call('/api/fixed-assets/meta')).data.categories.includes('Складская техника'));
    assert.equal((await call(`/api/fixed-assets/${a.data.id}`, 'DELETE')).status, 204);
  } finally { close(); }
});

test('оплаты: приход распределяется по заявкам, статус оплаты и долг считаются по кассе', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 100, price: 1 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Таблетки', ingredients: [{ material_id: m.id, amount: 1, unit: 'g' }] })).data;
    const order = (body) => call('/api/orders', 'POST', { product_id: p.id, customer: 'Аптека №1', quantity: 10, price: 10, manager: 'Алишер', status: 'new', grace_days: 30, ...body });
    const o1 = (await order({ sold_at: '2026-09-01' })).data; // 100
    const o2 = (await order({ sold_at: '2026-09-10' })).data; // 100
    const o3 = (await order({ sold_at: '2026-09-20', customer: 'Шифо' })).data; // чужая заявка
    assert.equal(o1.balance, 100);
    assert.equal(o1.payment_status, 'unpaid');

    const pay = (body) => call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-10-01', responsible: 'Алишер', method: 'cash', counterparty: 'Аптека №1', ...body });

    // 150 без указания заявок: сначала погашается старая, остаток уходит на вторую
    const a = await pay({ amount: 150 });
    assert.equal(a.status, 201);
    assert.equal(a.data.category, 'Оплата от заказчика');
    assert.deepEqual(a.data.allocations, [{ order_id: o1.id, amount: 100 }, { order_id: o2.id, amount: 50 }]);
    let list = (await call('/api/orders')).data;
    assert.equal(list.find((o) => o.id === o1.id).payment_status, 'paid');
    assert.equal(list.find((o) => o.id === o2.id).payment_status, 'partial');
    assert.equal(list.find((o) => o.id === o2.id).balance, 50);
    assert.equal(list.find((o) => o.id === o3.id).balance, 100); // чужая заявка не затронута

    // оплата с ручным распределением; больше остатка нельзя
    assert.equal((await pay({ amount: 100, allocations: [{ order_id: o2.id, amount: 60 }] })).status, 400);
    assert.equal((await pay({ amount: 10, allocations: [{ order_id: o2.id, amount: 50 }] })).status, 400); // по заявкам больше, чем сумма
    assert.equal((await pay({ amount: 50, allocations: [{ order_id: o3.id, amount: 50 }] })).status, 400); // заявка другого заказчика
    const b = await pay({ amount: 80, allocations: [{ order_id: o2.id, amount: 50 }] }); // 50 на заявку, 30 аванс
    assert.equal(b.status, 201);
    list = (await call('/api/orders')).data;
    assert.equal(list.find((o) => o.id === o2.id).payment_status, 'paid');

    // заявка с оплатой не удаляется; детали заявки показывают оплаты
    assert.equal((await call(`/api/orders/${o1.id}`, 'DELETE')).status, 409);
    const detail = (await call(`/api/orders/${o2.id}`)).data;
    assert.deepEqual(detail.payments.map((x) => x.amount), [50, 50]);
    assert.ok(detail.payments[0].number.startsWith('ПКО-'));

    // изменение ордера пересчитывает оплаты; удаление возвращает долг
    const edit = await call(`/api/cash/${a.data.id}`, 'PUT', { ...a.data, amount: 100, entry_date: '2026-10-01', allocations: undefined });
    assert.deepEqual(edit.data.allocations, [{ order_id: o1.id, amount: 100 }]);
    assert.equal((await call(`/api/orders/${o2.id}`)).data.paid, 50);
    await call(`/api/cash/${a.data.id}`, 'DELETE');
    assert.equal((await call(`/api/orders/${o1.id}`)).data.balance, 100);

    // отменённая заявка: долга нет
    await call(`/api/orders/${o3.id}/status`, 'PUT', { status: 'cancelled' });
    assert.equal((await call(`/api/orders/${o3.id}`)).data.balance, 0);

    // куратор заказчика сохраняется
    const c = (await call('/api/customers')).data.find((x) => x.name === 'Шифо');
    const upd = await call(`/api/customers/${c.id}`, 'PUT', { ...c, manager: 'Нигора' });
    assert.equal(upd.data.manager, 'Нигора');
  } finally { close(); }
});

test('миграция: старые статусы заявок преобразуются, оплаченные помечаются', () => {
  const file = `/tmp/merosi-mig-${Date.now()}.db`;
  const db = openDb(file);
  db.prepare("INSERT INTO products (name) VALUES ('Т')").run();
  const ins = db.prepare("INSERT INTO orders (product_id, product_name, customer, quantity, price, manager, status, sold_at) VALUES (1, 'Т', 'К', 1, 100, 'А', ?, '2026-10-01')");
  for (const st of ['paid', 'shipped', 'in_progress', 'new']) ins.run(st);
  db.close();
  const again = openDb(file); // повторное открытие применяет миграцию
  const rows = again.prepare('SELECT status, legacy_paid, delivered_at FROM orders ORDER BY id').all();
  assert.deepEqual(rows.map((r) => r.status), ['delivered', 'delivered', 'warehouse', 'new']);
  assert.deepEqual(rows.map((r) => r.delivered_at ?? null), ['2026-10-01', '2026-10-01', null, null]);
  assert.deepEqual(rows.map((r) => r.legacy_paid), [1, 0, 0, 0]);
  again.close();
});

test('цифры: доставка определяет выручку и долг, защита оплаченных заявок, округление', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 100, price: 1 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Таблетки', ingredients: [{ material_id: m.id, amount: 1, unit: 'g' }] })).data;
    const mk = (b) => call('/api/orders', 'POST', { product_id: p.id, customer: 'Аптека', quantity: 10, price: 10, manager: 'А', status: 'new', sold_at: '2026-09-01', grace_days: 30, force: true, ...b });

    // до доставки нет долга, срок оплаты предварительный; с доставки он отсчитывается от даты доставки
    const o = (await mk({})).data;
    assert.equal(o.delivered_at, null);
    assert.equal(o.balance, 100);
    assert.equal(o.debt, 0);
    assert.equal(o.due_date, '2026-10-01'); // от даты заявки, пока не доставлена
    const d = (await call(`/api/orders/${o.id}/status`, 'PUT', { status: 'delivered', force: true })).data;
    assert.match(d.delivered_at, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(d.debt, 100);
    assert.equal((await call(`/api/orders/${o.id}/status`, 'PUT', { status: 'warehouse', force: true })).data.delivered_at, null); // вернули на склад
    // внесение задним числом: дата доставки по умолчанию = дата заявки; раньше заявки нельзя
    const back = (await mk({ status: 'delivered', sold_at: '2026-08-01' })).data;
    assert.equal(back.delivered_at, '2026-08-01');
    assert.equal(back.due_date, '2026-08-31');
    assert.equal((await mk({ status: 'delivered', delivered_at: '2026-07-01' })).status, 400);
    const later = (await mk({ status: 'delivered', sold_at: '2026-08-01', delivered_at: '2026-08-10' })).data;
    assert.equal(later.due_date, '2026-09-09'); // льгота идёт с доставки

    // выручка только по доставленным, в период доставки
    const aug = (await call('/api/reports?from=2026-08-01&to=2026-08-31')).data;
    assert.equal(aug.pnl.revenue, 200); // две доставленные в августе заявки по 100
    assert.equal((await call('/api/reports?from=2026-09-01&to=2026-09-30')).data.pnl.revenue, 0); // заявка № 1 не доставлена

    // оплата до доставки: это аванс, не выручка и не уменьшение долга
    await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-09-05', responsible: 'А', method: 'cash', counterparty: 'Аптека', amount: 30 });
    const bal = (await call('/api/reports?from=2026-08-01&to=2026-10-31')).data.balance;
    assert.equal(bal.receivable, 200 - (await call(`/api/orders/${back.id}`)).data.paid - (await call(`/api/orders/${later.id}`)).data.paid);
    assert.equal(bal.assets_total, bal.liabilities_total + bal.retained_earnings + bal.capital);

    // нельзя перекинуть оплату на другого заказчика и нельзя уменьшить заявку ниже оплаченного
    const paid = (await mk({ status: 'delivered', sold_at: '2026-08-05', customer: 'Шифо' })).data; // 100
    await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-09-06', responsible: 'А', method: 'cash', counterparty: 'Шифо', amount: 100 });
    const body = { product_id: p.id, customer: 'Шифо', quantity: 10, price: 10, manager: 'А', status: 'delivered', sold_at: '2026-08-05', grace_days: 30, force: true };
    assert.equal((await call(`/api/orders/${paid.id}`, 'PUT', { ...body, customer: 'Другой' })).status, 409);
    assert.equal((await call(`/api/orders/${paid.id}`, 'PUT', { ...body, quantity: 5 })).status, 409);
    assert.equal((await call(`/api/orders/${paid.id}`, 'PUT', { ...body, quantity: 20 })).status, 200); // увеличить можно
    assert.equal((await call(`/api/orders/${paid.id}`)).data.balance, 100);

    // округление денег
    assert.equal((await mk({ quantity: 0.1, price: 3 })).data.total, 0.3);
  } finally { close(); }
});

test('склад готовой продукции: наличие, резерв, отгрузка, корректировка, журнал', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 100, price: 10 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Таблетки', ingredients: [{ material_id: m.id, amount: 1, unit: 'g' }] })).data; // себестоимость 0.01
    const stock = async () => (await call('/api/stock')).data.find((x) => x.id === p.id);
    assert.equal((await stock()).on_hand, 0);

    await call('/api/production', 'POST', { product_id: p.id, quantity: 1000, produced_at: '2026-10-01', items: [{ material_id: m.id, amount: 1000, unit: 'g' }] });
    let st = await stock();
    assert.equal(st.produced, 1000);
    assert.equal(st.on_hand, 1000);
    assert.equal(st.available, 1000);

    // заявка резервирует товар, но он ещё на складе
    const o = (await call('/api/orders', 'POST', { product_id: p.id, customer: 'Аптека', quantity: 300, price: 5, manager: 'А', status: 'warehouse', sold_at: '2026-10-02', grace_days: 0 })).data;
    st = await stock();
    assert.deepEqual([st.on_hand, st.reserved, st.available], [1000, 300, 700]);

    // доставили: со склада ушло (в наличии меньше), резерва нет
    const c = (await call(`/api/orders/${o.id}/status`, 'PUT', { status: 'delivered' })).data;
    assert.ok(c.shipped_at);
    st = await stock();
    assert.deepEqual([st.on_hand, st.reserved, st.shipped], [700, 0, 300]);
    // вернули на склад: товар снова в наличии, shipped_at очищается
    assert.equal((await call(`/api/orders/${o.id}/status`, 'PUT', { status: 'warehouse' })).data.shipped_at, null);
    assert.equal((await stock()).on_hand, 1000);
    await call(`/api/orders/${o.id}/status`, 'PUT', { status: 'delivered' });
    assert.equal((await stock()).on_hand, 700);
    // отмена возвращает остаток
    await call(`/api/orders/${o.id}/status`, 'PUT', { status: 'cancelled' });
    assert.equal((await stock()).on_hand, 1000);
    await call(`/api/orders/${o.id}/status`, 'PUT', { status: 'delivered' });

    // корректировка по факту пересчёта: фактически 650 при учётных 700
    const adj = await call('/api/stock/adjustments', 'POST', { product_id: p.id, actual_quantity: 650, reason: 'Инвентаризация: брак', entry_date: '2026-10-05', responsible: 'Умед' });
    assert.equal(adj.status, 201);
    assert.equal(adj.data.quantity, -50);
    assert.equal((await stock()).on_hand, 650);
    assert.equal((await call('/api/stock/adjustments', 'POST', { product_id: p.id, actual_quantity: 650, reason: 'x' })).status, 400); // менять нечего
    assert.equal((await call('/api/stock/adjustments', 'POST', { product_id: p.id, quantity: 20, reason: '' })).status, 400); // причина обязательна
    assert.equal((await call('/api/stock/adjustments', 'POST', { product_id: p.id, quantity: 20, reason: 'Нашли на полке' })).status, 201);
    assert.equal((await stock()).on_hand, 670);

    // журнал: выпуск +1000, отгрузка −300, корректировки; нарастающий остаток сходится
    const j = (await call(`/api/stock/${p.id}`)).data;
    assert.deepEqual(j.moves.map((x) => x.kind).sort(), ['adjustment', 'adjustment', 'production', 'shipment']);
    assert.equal(j.moves.at(-1).balance, 670);

    // в балансе готовая продукция считается по себестоимости доставленного: (1000 − 50 + 20 − 300) × 0.01
    const bal = (await call('/api/reports?from=2026-10-01&to=2026-10-31')).data.balance;
    assert.ok(Math.abs(bal.finished_stock - 6.7) < 1e-6);
    assert.equal((await call('/api/stock/999')).status, 404);
  } finally { close(); }
});

test('счета и валюты: перемещение по курсу, остатки в валюте, курсовая разница, связь с отчётами', async () => {
  const { call, close } = await start();
  try {
    const accounts = (await call('/api/accounts')).data;
    assert.equal(accounts.length, 6); // наличные и банки из прежнего списка способов оплаты
    assert.ok(accounts.every((a) => a.currency === 'TJS'));
    const list = async () => (await call('/api/accounts')).data;
    const cashAcc = accounts.find((a) => a.name === 'Наличные');

    // новый счёт в долларах: курс обязателен
    assert.equal((await call('/api/accounts', 'POST', { name: 'Алиф USD', bank: 'Алиф', currency: 'USD' })).status, 400);
    const usd = (await call('/api/accounts', 'POST', { name: 'Алиф USD', bank: 'Алиф', currency: 'usd', rate: 9.22 })).data;
    assert.equal(usd.currency, 'USD');
    assert.equal((await call('/api/accounts', 'POST', { name: 'алиф usd', currency: 'USD' })).status, 409); // название занято
    assert.equal((await call('/api/rates')).data[0].rate, 9.22);

    // в кассе 150 000 сомони; перемещаем 100 000 на долларовый счёт по курсу 9,22
    await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-10-01', category: 'Прочий приход', responsible: 'А', account_id: cashAcc.id, amount: 150000 });
    const t = await call('/api/transfers', 'POST', { entry_date: '2026-10-02', from_account_id: cashAcc.id, to_account_id: usd.id, amount_from: 100000, rate: 9.22, responsible: 'Бухгалтер' });
    assert.equal(t.status, 201);
    assert.equal(t.data.number, 'ПРМ-0001');
    assert.equal(t.data.amount_to, 10845.99); // 100 000 ÷ 9,22
    assert.equal(t.data.tjs_value, 100000);
    let a = await list();
    assert.equal(a.find((x) => x.id === cashAcc.id).balance, 50000);
    assert.equal(a.find((x) => x.id === usd.id).balance, 10845.99);
    assert.ok(Math.abs(a.find((x) => x.id === usd.id).value - 100000) < 0.05); // по текущему курсу ≈ 100 000 сомони

    // перемещение не доход и не расход: прибыль и ДДС (поступления/выплаты) не меняются
    let r = (await call('/api/reports?from=2026-10-01&to=2026-10-31')).data;
    assert.equal(r.cashflow.in_total, 150000);
    assert.equal(r.cashflow.out_total, 0);
    assert.equal(r.pnl.net, 150000);
    const row = (name) => r.cashflow.by_account.find((x) => x.label === name);
    assert.equal(row('Наличные').transfers, -100000);
    assert.equal(row('Алиф USD').transfers, 100000);
    assert.equal(row('Алиф USD').balance, 10845.99);
    assert.ok(Math.abs(r.cashflow.by_account.reduce((x, m) => x + m.closing, 0) - r.cashflow.closing) < 0.005); // счета сходятся с итогом

    // курс вырос: те же доллары стоят больше. Разница видна отдельно, баланс сходится, прибыль не меняется
    await call('/api/rates/USD', 'PUT', { rate: 9.5 });
    r = (await call('/api/reports?from=2026-10-01&to=2026-10-31')).data;
    assert.ok(Math.abs(r.balance.fx_total - (10845.99 * 9.5 - 100000)) < 0.05);
    assert.ok(Math.abs(r.balance.cash - (50000 + 10845.99 * 9.5)) < 0.05);
    assert.equal(r.pnl.net, 150000); // курс прибыль ОПиУ не трогает
    assert.equal(r.links.cash_matches, true); // деньги в ДДС (с переоценкой) = деньги в балансе
    assert.ok(Math.abs(r.balance.assets_total - (r.balance.liabilities_total + r.balance.retained_earnings + r.balance.fx_total + r.balance.capital)) < 0.005);

    // приход в долларах: сумма в валюте счёта, курс операции, сумма в сомони для отчётов
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 10, price: 1 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Т', ingredients: [{ material_id: m.id, amount: 1, unit: 'g' }] })).data;
    const o = (await call('/api/orders', 'POST', { product_id: p.id, customer: 'Клиент', quantity: 1000, price: 10, manager: 'А', status: 'delivered', sold_at: '2026-10-03', grace_days: 30, force: true })).data; // 10 000 сомони
    const inc = await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-10-04', responsible: 'А', account_id: usd.id, amount: 500, rate: 9.2, counterparty: 'Клиент' });
    assert.equal(inc.status, 201);
    assert.equal(inc.data.amount, 500);
    assert.equal(inc.data.amount_tjs, 4600);
    assert.equal(inc.data.currency, 'USD');
    assert.deepEqual(inc.data.allocations, [{ order_id: o.id, amount: 4600 }]); // заявка в сомони гасится суммой в сомони
    assert.equal((await call(`/api/orders/${o.id}`)).data.balance, 5400);
    assert.equal((await call('/api/cash', 'POST', { kind: 'income', responsible: 'А', account_id: usd.id, amount: 1, rate: 0 })).status, 400);
    assert.equal((await list()).find((x) => x.id === usd.id).balance, 10845.99 + 500);

    // продажа валюты: 1000 USD → сомони по 9,30; рубли/другие валюты работают так же, между двумя иностранными нужна сумма зачисления
    const sell = await call('/api/transfers', 'POST', { entry_date: '2026-10-05', from_account_id: usd.id, to_account_id: cashAcc.id, amount_from: 1000, rate: 9.3 });
    assert.equal(sell.data.amount_to, 9300);
    const eur = (await call('/api/accounts', 'POST', { name: 'Евро', currency: 'EUR', rate: 10.5 })).data;
    assert.equal((await call('/api/transfers', 'POST', { from_account_id: usd.id, to_account_id: eur.id, amount_from: 100 })).status, 400);
    assert.equal((await call('/api/transfers', 'POST', { from_account_id: usd.id, to_account_id: eur.id, amount_from: 100, amount_to: 88 })).status, 201);

    // защита: один и тот же счёт, неверные суммы, нет курса
    assert.equal((await call('/api/transfers', 'POST', { from_account_id: cashAcc.id, to_account_id: cashAcc.id, amount_from: 1 })).status, 400);
    assert.equal((await call('/api/transfers', 'POST', { from_account_id: cashAcc.id, to_account_id: usd.id, amount_from: 0, rate: 9 })).status, 400);
    assert.equal((await call('/api/transfers', 'POST', { from_account_id: cashAcc.id, to_account_id: usd.id, amount_from: 100 })).status, 400);

    // выписка по счёту с нарастающим остатком; нельзя удалить счёт с операциями или сменить его валюту
    const st = (await call(`/api/accounts/${usd.id}`)).data;
    assert.equal(st.moves.at(-1).balance, st.balance);
    assert.equal((await call(`/api/accounts/${usd.id}`, 'DELETE')).status, 409);
    assert.equal((await call(`/api/accounts/${usd.id}`, 'PUT', { name: 'Алиф USD', currency: 'EUR', rate: 10 })).status, 409);
    const empty = (await call('/api/accounts', 'POST', { name: 'Пустой' })).data;
    assert.equal((await call(`/api/accounts/${empty.id}`, 'DELETE')).status, 204);

    // правка и удаление перемещения пересчитывают остатки
    await call(`/api/transfers/${t.data.id}`, 'PUT', { entry_date: '2026-10-02', from_account_id: cashAcc.id, to_account_id: usd.id, amount_from: 92200, rate: 9.22 });
    assert.equal((await list()).find((x) => x.id === usd.id).balance, 10000 + 500 - 1000 - 100);
    assert.equal((await call(`/api/transfers/${t.data.id}`, 'DELETE')).status, 204);
  } finally { close(); }
});

test('склад: нельзя отгрузить больше, чем есть; корректировка и отмена выпуска не уводят остаток в минус', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 100, price: 10 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Таблетки', ingredients: [{ material_id: m.id, amount: 1, unit: 'g' }] })).data;
    const run = (await call('/api/production', 'POST', { product_id: p.id, quantity: 100, produced_at: '2026-09-01', items: [{ material_id: m.id, amount: 100, unit: 'g' }] })).data;
    const order = (b) => call('/api/orders', 'POST', { product_id: p.id, customer: 'Аптека', quantity: 60, price: 5, manager: 'А', sold_at: '2026-09-10', grace_days: 0, ...b });
    // отгрузка 60 при 100 в наличии проходит, вторая на 60 нет (осталось 40)
    const a = await order({ status: 'delivered' });
    assert.equal(a.status, 201);
    const b = await order({ status: 'delivered' });
    assert.equal(b.status, 409);
    assert.equal(b.data.code, 'stock');
    // заявку можно создать новой, а передать курьеру нельзя без подтверждения
    const c = (await order({ status: 'new' })).data;
    const blocked = await call(`/api/orders/${c.id}/status`, 'PUT', { status: 'delivered' });
    assert.equal(blocked.status, 409);
    assert.equal((await call(`/api/orders/${c.id}`)).data.status, 'new'); // статус не изменился
    assert.equal((await call(`/api/orders/${c.id}/status`, 'PUT', { status: 'delivered', force: true })).status, 200); // явное подтверждение
    // увеличить количество в уже отгруженной заявке тоже нельзя сверх остатка (сейчас в наличии −20)
    const o = (await call(`/api/orders/${a.data.id}`)).data;
    assert.equal((await call(`/api/orders/${a.data.id}`, 'PUT', { ...o, quantity: 70 })).status, 409);

    // корректировка не может увести остаток в минус
    await call(`/api/orders/${c.id}/status`, 'PUT', { status: 'cancelled' }); // вернули 60 на склад: в наличии 40
    assert.equal((await call('/api/stock/adjustments', 'POST', { product_id: p.id, quantity: -50, reason: 'бой' })).status, 400);
    assert.equal((await call('/api/stock/adjustments', 'POST', { product_id: p.id, quantity: -40, reason: 'бой' })).status, 201);

    // нельзя отменить выпуск, из которого уже отгружали
    assert.equal((await call(`/api/production/${run.id}`, 'DELETE')).status, 409);
    // у корректировки себестоимость сохранена и не меняется от новых выпусков
    const adj = (await call(`/api/stock/${p.id}`)).data.moves.find((x) => x.kind === 'adjustment');
    const before = (await call('/api/reports?from=2000-01-01')).data.pnl.opex.find((l) => l.name === 'Недостача и брак готовой продукции').amount;
    await call(`/api/products/${p.id}`, 'PUT', { name: 'Таблетки', ingredients: [{ material_id: m.id, amount: 10, unit: 'g' }] });
    await call('/api/production', 'POST', { product_id: p.id, quantity: 100, produced_at: '2026-08-01', items: [{ material_id: m.id, amount: 1000, unit: 'g' }] });
    const after = (await call('/api/reports?from=2000-01-01')).data.pnl.opex.find((l) => l.name === 'Недостача и брак готовой продукции').amount;
    assert.equal(after, before);
    assert.equal(adj.quantity, -40);
  } finally { close(); }
});

test('себестоимость продаж фиксируется при доставке: история не меняется и не пропадает', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 1000, price: 10 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Т', ingredients: [{ material_id: m.id, amount: 10, unit: 'g' }] })).data; // 0,1 за единицу
    await call('/api/production', 'POST', { product_id: p.id, quantity: 1000, produced_at: '2026-08-01', items: [{ material_id: m.id, amount: 10000, unit: 'g' }] }); // 100 сомони, 0,1 за ед.
    const o = (await call('/api/orders', 'POST', { product_id: p.id, customer: 'А', quantity: 100, price: 1, manager: 'М', status: 'delivered', sold_at: '2026-08-10', grace_days: 0 })).data;
    assert.equal(o.unit_cost, 0.1);
    const cogs = async () => (await call('/api/reports?from=2026-08-01&to=2026-08-31')).data.pnl.cogs;
    assert.equal(await cogs(), 10);
    // позже выпуск по другой цене: средняя себестоимость меняется, но проданное в августе остаётся по 0,1
    await call('/api/products/' + p.id, 'PUT', { name: 'Т', ingredients: [{ material_id: m.id, amount: 100, unit: 'g' }] });
    await call('/api/production', 'POST', { product_id: p.id, quantity: 1000, produced_at: '2026-09-01', items: [{ material_id: m.id, amount: 100000, unit: 'g' }] });
    assert.equal(await cogs(), 10);
    // продукт удалён, а себестоимость проданного осталась
    await call('/api/products/' + p.id, 'DELETE');
    assert.equal(await cogs(), 10);
    assert.equal((await call(`/api/orders/${o.id}`)).data.unit_cost, 0.1);
  } finally { close(); }
});

test('HR: отпуск считается только по прошедшим дням, стаж и оплата за день', async () => {
  const { call, close } = await start();
  try {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dushanbe' }).format(new Date());
    const shift = (n) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const e = (await call('/api/employees', 'POST', { full_name: 'Тест', hire_date: shift(-364), salary: 2600, work_days_month: 26, vacation_days_year: 24 })).data;
    assert.equal(e.work_days, 365); // со дня приёма включительно
    assert.equal(e.vacation_accrued, 24); // за полный год 24 дня
    assert.equal(e.daily_rate, 100);
    // отпуск 10 дней: 3 дня уже прошли (включая сегодня), 7 впереди
    const v = (await call(`/api/employees/${e.id}/vacations`, 'POST', { kind: 'annual', start_date: shift(-2), end_date: shift(7) })).data;
    assert.equal(v.vacation_used, 3);
    assert.equal(v.vacation_planned, 7);
    assert.equal(v.vacation_balance, 21);
    assert.equal(v.on_vacation, true);
    // больничный остаток не уменьшает, будущий отпуск пока не использован
    await call(`/api/employees/${e.id}/vacations`, 'POST', { kind: 'sick', start_date: shift(-30), end_date: shift(-26) });
    await call(`/api/employees/${e.id}/vacations`, 'POST', { kind: 'annual', start_date: shift(30), end_date: shift(39) });
    const after = (await call(`/api/employees/${e.id}`)).data;
    assert.equal(after.vacation_used, 3);
    assert.equal(after.vacation_planned, 17);
    // уволен: стаж и начисление считаются по дату увольнения
    const gone = (await call(`/api/employees/${e.id}`, 'PUT', { full_name: 'Тест', hire_date: shift(-364), dismissed_at: shift(-182), salary: 2600, work_days_month: 26, vacation_days_year: 24 })).data;
    assert.equal(gone.work_days, 183);
    assert.equal(gone.status, 'dismissed');
  } finally { close(); }
});

test('зачёт аванса: оплата вперёд сама гасит новые заявки заказчика', async () => {
  const { call, close } = await start();
  try {
    const m = (await call('/api/materials', 'POST', { name: 'Порошок', unit: 'kg', initial_quantity: 100, price: 1 })).data;
    const p = (await call('/api/products', 'POST', { name: 'Т', ingredients: [{ material_id: m.id, amount: 1, unit: 'g' }] })).data;
    await call('/api/customers', 'POST', { name: 'Клиент' });
    // клиент оплатил вперёд 5 000, заявок пока нет
    const pay = (await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-09-01', responsible: 'А', method: 'cash', counterparty: 'Клиент', amount: 5000 })).data;
    assert.deepEqual(pay.allocations, []);
    const order = (b) => call('/api/orders', 'POST', { product_id: p.id, customer: 'Клиент', quantity: 1, price: 3000, manager: 'А', sold_at: '2026-09-05', grace_days: 30, force: true, ...b });
    // заявка на 3 000 сразу покрывается авансом: долга и просрочки нет
    const o1 = (await order({ status: 'delivered' })).data;
    assert.equal(o1.paid, 3000);
    assert.equal(o1.payment_status, 'paid');
    assert.equal(o1.debt, 0);
    // вторая заявка на 3 000: остаток аванса 2 000 покрывает её частично
    const o2 = (await order({ status: 'delivered', sold_at: '2026-09-06' })).data;
    assert.equal(o2.paid, 2000);
    assert.equal(o2.debt, 1000);
    const bal = (await call('/api/reports?from=2000-01-01')).data.balance;
    assert.equal(bal.advances, 0); // аванс использован целиком
    assert.equal(bal.receivable, 1000);
    // отмена заявки освобождает оплату: она снова аванс и закрывает другую заявку
    await call(`/api/orders/${o1.id}/status`, 'PUT', { status: 'cancelled' });
    const after = (await call(`/api/orders/${o2.id}`)).data;
    assert.equal(after.paid, 3000);
    assert.equal(after.debt, 0);
    assert.equal((await call('/api/reports?from=2000-01-01')).data.balance.advances, 2000);
    void pay;
  } finally { close(); }
});

test('HR: выплата зарплаты проводится расходом в кассе и попадает в ОПиУ и ДДС', async () => {
  const { call, close } = await start();
  try {
    const cashAcc = (await call('/api/accounts')).data.find((a) => a.name === 'Наличные');
    await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-10-01', category: 'Прочий приход', responsible: 'А', account_id: cashAcc.id, amount: 10000 });
    const e = (await call('/api/employees', 'POST', { full_name: 'Мадина', hire_date: '2026-01-01', salary: 2600, work_days_month: 26 })).data;
    const pay = { kind: 'salary', period_from: '2026-09-01', period_to: '2026-09-30', days: 26, amount: 2600, paid_at: '2026-10-05' };

    // без счёта: только запись в HR, расхода нет
    const plain = (await call(`/api/employees/${e.id}/payments`, 'POST', pay)).data;
    assert.equal(plain.payments[0].cash_number, null);
    assert.equal((await call('/api/reports?from=2026-10-01&to=2026-10-31')).data.pnl.opex.length, 0);

    // со счётом: расходный ордер «Зарплата», расход в ОПиУ и выплата в ДДС
    const withCash = (await call(`/api/employees/${e.id}/payments`, 'POST', { ...pay, amount: 1000, account_id: cashAcc.id })).data;
    const linked = withCash.payments.find((p) => p.amount === 1000);
    assert.match(linked.cash_number, /^РКО-/);
    const r = (await call('/api/reports?from=2026-10-01&to=2026-10-31')).data;
    assert.equal(r.pnl.opex.find((l) => l.name === 'Зарплата').amount, 1000);
    assert.equal(r.cashflow.out_total, 1000);
    assert.equal(r.cashflow.closing, 9000);
    const entry = (await call('/api/cash')).data.find((x) => x.number === linked.cash_number);
    assert.equal(entry.counterparty, 'Мадина');
    assert.equal(entry.entry_date, '2026-10-05');

    // удаление выплаты убирает и её расход в кассе
    assert.equal((await call(`/api/employee-payments/${linked.id}`, 'DELETE')).status, 204);
    assert.equal((await call('/api/cash')).data.some((x) => x.number === linked.cash_number), false);
    assert.equal((await call('/api/reports?from=2026-10-01&to=2026-10-31')).data.cashflow.closing, 10000);
  } finally { close(); }
});

test('счета: расход и перемещение не уводят остаток в минус без подтверждения', async () => {
  const { call, close } = await start();
  try {
    const [cash, bank] = (await call('/api/accounts')).data;
    await call('/api/cash', 'POST', { kind: 'income', entry_date: '2026-09-01', category: 'Прочий приход', responsible: 'А', account_id: cash.id, amount: 1000 });
    const spend = (b) => call('/api/cash', 'POST', { kind: 'expense', entry_date: '2026-09-10', responsible: 'А', account_id: cash.id, category: 'Аренда', amount: 400, ...b });
    assert.equal((await spend({ amount: 1001 })).status, 409);
    assert.equal((await spend({ amount: 1001 })).data.code, 'balance');
    assert.equal((await spend({})).status, 201); // 600 осталось
    // на дату операции денег ещё не было: расход «задним числом» до прихода
    const early = await spend({ entry_date: '2026-08-01', amount: 100 });
    assert.equal(early.status, 409);
    assert.equal((await spend({ entry_date: '2026-08-01', amount: 100, force: true })).status, 201); // явное подтверждение
    // перемещение больше остатка нельзя; правка расхода учитывает его самого
    const t = { entry_date: '2026-09-11', from_account_id: cash.id, to_account_id: bank.id, amount_from: 600 };
    assert.equal((await call('/api/transfers', 'POST', t)).status, 409);
    assert.equal((await call('/api/transfers', 'POST', { ...t, amount_from: 500 })).status, 201);
    const entries = (await call('/api/cash')).data.filter((e) => e.kind === 'expense' && e.entry_date === '2026-09-10');
    const e = entries[0];
    assert.equal((await call(`/api/cash/${e.id}`, 'PUT', { ...e, amount: 1000, allocations: undefined })).status, 409); // 1000 + 100 + 500 > 1000
    assert.equal((await call(`/api/cash/${e.id}`, 'PUT', { ...e, amount: 399, allocations: undefined })).status, 200);
  } finally { close(); }
});

test('касса: валюта выбирается в ордере, счёт «Наличные USD» заводится сам', async () => {
  const { call, close } = await start();
  try {
    const p = (await call('/api/products', 'POST', { name: 'Товар' })).data;
    await call('/api/customers', 'POST', { name: 'Аптека' });
    await call('/api/orders', 'POST', { product_id: p.id, customer: 'Аптека', quantity: 100, price: 10, manager: 'А', status: 'delivered', force: true, grace_days: 30 });
    const cash = (await call('/api/accounts')).data.find((a) => a.key === 'cash');
    // без курса нельзя
    assert.equal((await call('/api/cash', 'POST', { kind: 'income', category: 'Оплата от заказчика', counterparty: 'Аптека', responsible: 'А', account_id: cash.id, currency: 'USD', amount: 100 })).status, 400);
    const r = await call('/api/cash', 'POST', { kind: 'income', category: 'Оплата от заказчика', counterparty: 'Аптека', responsible: 'А', account_id: cash.id, currency: 'USD', rate: 9.22, amount: 100 });
    assert.equal(r.status, 201);
    assert.equal(r.data.currency, 'USD');
    assert.equal(r.data.account_name, 'Наличные USD');
    assert.equal(r.data.amount_tjs, 922);
    assert.deepEqual(r.data.allocations, [{ order_id: 1, amount: 922 }]);
    // второй раз тот же счёт, дубликат не создаётся
    await call('/api/cash', 'POST', { kind: 'income', category: 'Прочий приход', responsible: 'А', account_id: cash.id, currency: 'USD', rate: 9.3, amount: 10 });
    assert.equal((await call('/api/accounts')).data.filter((a) => a.currency === 'USD').length, 1);
    assert.equal((await call('/api/rates')).data.find((x) => x.currency === 'USD').rate, 9.22);
  } finally { close(); }
});

test('демо: добавляется, даже если свои записи с такими же названиями уже есть, и удаляется, не трогая свои', async () => {
  const { call, close } = await start();
  try {
    await call('/api/materials', 'POST', { name: 'Тальк', unit: 'kg', initial_quantity: 5, price: 1 });
    await call('/api/products', 'POST', { name: 'Витамин C 100 мг, 30 драже' });
    await call('/api/customers', 'POST', { name: 'Аптека «Шифо»' });
    assert.equal((await call('/api/demo', 'POST')).status, 201);
    assert.ok((await call('/api/materials')).data.some((m) => m.name === 'Тальк (демо)'));
    assert.equal((await call('/api/demo', 'DELETE')).status, 200);
    assert.deepEqual((await call('/api/materials')).data.map((m) => m.name), ['Тальк']);
    assert.equal((await call('/api/customers')).data.length, 1);
  } finally { close(); }
});
