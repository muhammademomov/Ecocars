// Бухгалтерский фаззинг: случайные операции и проверка инвариантов после каждой.
// Главный инвариант: ни одна обычная операция (продажа, оплата, расход, перемещение, амортизация, переоценка курса,
// корректировка склада) не должна менять «Капитал и начальные вложения»: он нужен только для остатков на начало учёта.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDb } from '../db.js';
import { createApp } from '../server.js';

function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }
const todayStr = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dushanbe' }).format(new Date());
const shift = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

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

const SEEDS = process.env.FUZZ_SEEDS ? Array.from({ length: Number(process.env.FUZZ_SEEDS) }, (_, i) => 5000 + i) : [1, 2, 3, 5, 7, 11, 13, 21, 42, 99, 123, 2024, 31, 64, 77, 1001];
for (const seed of SEEDS) {
  test(`фаззинг (seed ${seed}): капитал не меняется от обычных операций, отчёты сходятся`, async () => {
    const { call, close } = await start();
    const rnd = rng(seed);
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const between = (a, b) => a + Math.floor(rnd() * (b - a + 1));
    const today = todayStr();
    const day = () => shift(today, -between(0, 120));
    const log = [];
    try {
      // исходные данные: сырьё много, три продукта, счета в сомони и долларах
      const mat = (await call('/api/materials', 'POST', { name: 'Сырьё', unit: 'kg', initial_quantity: 100000, price: 10 })).data;
      const recipe = (g) => [{ material_id: mat.id, amount: g, unit: 'g' }];
      const products = [];
      for (const [name, g] of [['А', 5], ['Б', 8], ['В', 3]]) products.push((await call('/api/products', 'POST', { name, ingredients: recipe(g) })).data);
      const accounts = (await call('/api/accounts')).data;
      const cash = accounts.find((a) => a.name === 'Наличные');
      const bank = accounts.find((a) => a.name === 'Алиф');
      const usd = (await call('/api/accounts', 'POST', { name: 'USD', currency: 'USD', rate: 9.2 })).data;
      // на счетах есть деньги (начальные остатки входят в капитал на начало учёта)
      for (const [a, amt] of [[cash, 500000], [bank, 500000]]) await call(`/api/accounts/${a.id}`, 'PUT', { name: a.name, bank: a.bank, kind: a.kind, currency: 'TJS', opening_balance: amt });
      await call(`/api/accounts/${usd.id}`, 'PUT', { name: 'USD', currency: 'USD', rate: 9.2, opening_balance: 50000, opening_rate: 9.2 });
      const customers = ['К1', 'К2', 'К3', 'К4'];

      // крупный выпуск на старте: продажи не должны превышать выпуск
      for (const p of products) await call('/api/production', 'POST', { product_id: p.id, quantity: 100000, produced_at: shift(today, -125), items: [{ material_id: mat.id, amount: 100000 * (p.ingredients[0].amount), unit: 'g' }] });

      const reports = async () => (await call(`/api/reports?from=2000-01-01&to=${today}`)).data;
      const capital0 = (await reports()).balance.capital;
      const orders = [];
      const cashIds = [];
      const assets = [];

      const ops = [
        // новая заявка
        async () => {
          const status = pick(['new', 'warehouse', 'delivered', 'delivered', 'delivered']);
          const r = await call('/api/orders', 'POST', { product_id: pick(products).id, customer: pick(customers), quantity: between(1, 500), price: between(1, 40) / 2, manager: 'М', status, sold_at: day(), grace_days: pick([0, 14, 30]) });
          if (r.status === 201) orders.push(r.data.id);
        },
        // смена статуса
        async () => { if (orders.length) await call(`/api/orders/${pick(orders)}/status`, 'PUT', { status: pick(['new', 'warehouse', 'delivered', 'delivered', 'cancelled']) }); },
        // оплата в сомони
        async () => {
          const r = await call('/api/cash', 'POST', { kind: 'income', entry_date: day(), responsible: 'Б', account_id: pick([cash, bank]).id, counterparty: pick(customers), amount: between(50, 3000) });
          if (r.status === 201) cashIds.push(r.data.id);
        },
        // оплата в долларах по курсу операции
        async () => {
          const r = await call('/api/cash', 'POST', { kind: 'income', entry_date: day(), responsible: 'Б', account_id: usd.id, rate: 9 + rnd(), counterparty: pick(customers), amount: between(10, 400) });
          if (r.status === 201) cashIds.push(r.data.id);
        },
        // обычный расход (не закупка сырья)
        async () => { const r = await call('/api/cash', 'POST', { kind: 'expense', entry_date: day(), responsible: 'Б', account_id: cash.id, category: pick(['Аренда', 'Зарплата', 'Транспорт', 'Налоги и сборы']), amount: between(10, 800) }); if (r.status === 201) cashIds.push(r.data.id); },
        // приход не от заказчика
        async () => { await call('/api/cash', 'POST', { kind: 'income', entry_date: day(), responsible: 'Б', account_id: bank.id, category: 'Прочий приход', amount: between(100, 2000) }); },
        // перемещения, в том числе с курсом
        async () => { await call('/api/transfers', 'POST', { entry_date: day(), from_account_id: cash.id, to_account_id: usd.id, amount_from: between(100, 3000), rate: 9 + rnd() }); },
        async () => { await call('/api/transfers', 'POST', { entry_date: day(), from_account_id: usd.id, to_account_id: bank.id, amount_from: between(5, 100), rate: 9 + rnd() }); },
        async () => { await call('/api/transfers', 'POST', { entry_date: day(), from_account_id: bank.id, to_account_id: cash.id, amount_from: between(10, 500) }); },
        // курс изменился
        async () => { await call('/api/rates/USD', 'PUT', { rate: 8.8 + rnd() * 1.5 }); },
        // выпуск
        async () => { const p = pick(products); const q = between(10, 500); await call('/api/production', 'POST', { product_id: p.id, quantity: q, produced_at: day(), items: [{ material_id: mat.id, amount: q * p.ingredients[0].amount, unit: 'g' }] }); },
        // рецепт изменился: себестоимость новых выпусков другая
        async () => { const p = pick(products); await call(`/api/products/${p.id}`, 'PUT', { name: p.name, ingredients: recipe(between(2, 12)) }); p.ingredients = recipe(0); const fresh = (await call(`/api/products/${p.id}`)).data; p.ingredients = fresh.ingredients; },
        // корректировка склада: недостача и излишек
        async () => { await call('/api/stock/adjustments', 'POST', { product_id: pick(products).id, quantity: between(-200, 100) || 1, reason: 'пересчёт', entry_date: day() }); },
        // основное средство, оплаченное через кассу
        async () => {
          const cost = between(500, 6000); const dt = day();
          const paid = await call('/api/cash', 'POST', { kind: 'expense', entry_date: dt, responsible: 'Б', account_id: cash.id, category: 'Покупка основных средств', amount: cost });
          if (paid.status !== 201) return;
          const r = await call('/api/fixed-assets', 'POST', { name: 'ОС', purchase_date: dt, cost, depreciation_rate: pick([0, 10, 20, 33.3]) });
          if (r.status === 201) assets.push(r.data.id);
        },
        async () => { if (assets.length) await call(`/api/fixed-assets/${pick(assets)}/dispose`, 'PUT', { disposed_at: day() }); },
        // цена сырья изменилась: остаток переоценивается, капитал не должен плыть
        async () => { const m = (await call('/api/materials')).data.find((x) => x.id === mat.id); await call(`/api/materials/${mat.id}`, 'PUT', { ...m, price: between(5, 20) }); },
        // удаление или правка ордера
        async () => { if (cashIds.length) { const id = cashIds.splice(Math.floor(rnd() * cashIds.length), 1)[0]; await call(`/api/cash/${id}`, 'DELETE'); } },
        // правка ордера кассы: сумма, дата, счёт
        async () => {
          if (!cashIds.length) return;
          const e = (await call('/api/cash')).data.find((x) => x.id === pick(cashIds));
          if (!e) return;
          const body = { ...e, amount: between(20, 2500), entry_date: day(), account_id: e.currency === 'USD' ? usd.id : pick([cash, bank]).id, rate: e.currency === 'USD' ? 9 + rnd() : 1, allocations: undefined };
          await call(`/api/cash/${e.id}`, 'PUT', body);
        },
        // правка и удаление перемещений, возврат основного средства в эксплуатацию
        async () => { const t = (await call('/api/transfers')).data; if (t.length) { const x = pick(t); if (rnd() < 0.5) await call(`/api/transfers/${x.id}`, 'DELETE'); else await call(`/api/transfers/${x.id}`, 'PUT', { ...x, amount_from: between(50, 1500), entry_date: day(), rate: x.from_currency === x.to_currency ? undefined : 9 + rnd(), amount_to: '' }); } },
        async () => { if (assets.length) await call(`/api/fixed-assets/${pick(assets)}/dispose`, 'PUT', { disposed_at: null }); },
        // удаление заявки (если по ней нет оплат), отмена выпуска, удаление продукта с продажами
        async () => { if (orders.length) { const id = pick(orders); const r = await call(`/api/orders/${id}`, 'DELETE'); if (r.status === 204) orders.splice(orders.indexOf(id), 1); } },
        async () => { const list = (await call('/api/production')).data; if (list.length > 3) await call(`/api/production/${pick(list.slice(3)).id}`, 'DELETE'); },
        async () => { if (products.length > 1 && rnd() < 0.3) { const p = products.pop(); await call(`/api/products/${p.id}`, 'DELETE'); } },
        async () => { if (orders.length) { const id = pick(orders); const o = (await call(`/api/orders/${id}`)).data; await call(`/api/orders/${id}`, 'PUT', { ...o, quantity: o.quantity + between(0, 20), delivered_at: o.delivered_at ?? '' }); } },
      ];

      let prev = await reports();
      for (let i = 0; i < 90; i++) {
        const op = pick(ops);
        await op();
        log.push(ops.indexOf(op));
        const r = await reports();
        const b = r.balance;
        const d = (a, b) => +(b - a).toFixed(4);
        const pb = prev.balance;
        const ctx = `шаг ${i + 1}, последняя операция ${log.at(-1)}, изменения: чистая прибыль ${d(prev.pnl.net, r.pnl.net)}, деньги ${d(pb.cash, b.cash)}, долг ${d(pb.receivable, b.receivable)}, аванс ${d(pb.advances, b.advances)}, сырьё ${d(pb.raw_stock, b.raw_stock)}, готовая ${d(pb.finished_stock, b.finished_stock)}, ОС ${d(pb.fixed_assets, b.fixed_assets)}, курсовая ${d(pb.fx_total, b.fx_total)}, переоценка ${d(pb.raw_revaluation, b.raw_revaluation)}, склад ${JSON.stringify((await call('/api/stock')).data.map((x) => [x.name, x.on_hand, +x.value.toFixed(3)]))}`;
        prev = r;
        // 1. капитал не меняется
        assert.ok(Math.abs(b.capital - capital0) < 0.02, `капитал изменился ${capital0} → ${b.capital}; ${ctx}`);
        // 2. баланс сходится
        assert.ok(Math.abs(b.assets_total - (b.liabilities_total + b.retained_earnings + b.fx_total + b.raw_revaluation + b.capital)) < 0.01, `баланс не сходится; ${ctx}`);
        // 3. деньги в ДДС и в балансе
        assert.equal(r.links.cash_matches, true, `ДДС и баланс по деньгам расходятся; ${ctx}`);
        // 4. сверка прибыли и денежного потока
        assert.ok(Math.abs(r.cashflow.reconciliation.diff) < 0.01, `сверка ДДС: ${r.cashflow.reconciliation.diff}; ${ctx}`);
        // 5. счета сходятся с итогом ДДС
        assert.ok(Math.abs(r.cashflow.by_account.reduce((t, m) => t + m.closing, 0) - r.cashflow.closing) < 0.01, `счета и итог ДДС; ${ctx}`);
        // 6. долг и аванс не отрицательные
        assert.ok(b.receivable > -0.005 && b.advances > -0.005, `отрицательный долг или аванс; ${ctx}`);
        // 7. ОПиУ: строки расходов дают итог
        assert.ok(Math.abs(r.pnl.opex.reduce((t, l) => t + l.amount, 0) - r.pnl.opex_total) < 0.01, `расходы ОПиУ; ${ctx}`);
      }

      // разбиение периода: прибыль и выручка соседних периодов складываются, остаток на конец равен остатку на начало следующего
      const whole = (await call(`/api/reports?from=2000-01-01&to=${today}`)).data;
      for (const cut of [shift(today, -90), shift(today, -45), shift(today, -10)]) {
        const a = (await call(`/api/reports?from=2000-01-01&to=${cut}`)).data;
        const b = (await call(`/api/reports?from=${shift(cut, 1)}&to=${today}`)).data;
        assert.ok(Math.abs(a.pnl.net + b.pnl.net - whole.pnl.net) < 0.02, `прибыль периодов не складывается (${cut}): ${a.pnl.net} + ${b.pnl.net} ≠ ${whole.pnl.net}`);
        assert.ok(Math.abs(a.pnl.revenue + b.pnl.revenue - whole.pnl.revenue) < 0.02, `выручка периодов не складывается (${cut})`);
        assert.ok(Math.abs(a.cashflow.closing - b.cashflow.opening) < 0.02, `остаток ДДС на конец и на начало не совпадают (${cut}): ${a.cashflow.closing} ≠ ${b.cashflow.opening}`);
        assert.ok(Math.abs(a.cashflow.net_flow + b.cashflow.net_flow - whole.cashflow.net_flow) < 0.02, `денежный поток периодов не складывается (${cut})`);
      }

      // итоговые проверки по данным
      const list = (await call('/api/orders')).data;
      for (const o of list) {
        assert.ok(o.paid <= o.total + 0.005, `заявка ${o.id}: оплачено больше суммы`);
        assert.ok(o.balance >= -0.005, `заявка ${o.id}: отрицательный остаток`);
      }
      const entries = (await call('/api/cash')).data;
      for (const e of entries) {
        const used = e.allocations.reduce((t, a) => t + a.amount, 0);
        assert.ok(used <= e.amount_tjs + 0.005, `ордер ${e.number}: распределено больше суммы`);
      }
    } finally { close(); }
  });
}
