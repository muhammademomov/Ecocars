import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers.js';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dushanbe' }).format(new Date());
const shift = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

// Команда: директор (boss), администратор, бухгалтер, два мастера. Логины создаются в карточке сотрудника.
async function team(call, as) {
  const emp = async (full_name, position) => (await call('/api/employees', 'POST', { full_name, position, hire_date: '2026-01-10', salary: 2600 })).data.id;
  const ids = { admin: await emp('Мадина', 'Администратор'), acc: await emp('Нигина', 'Бухгалтер'), m1: await emp('Бахтиёр', 'Мастер'), m2: await emp('Умед', 'Мастер') };
  for (const [key, login, role] of [['admin', 'admin', 'admin'], ['acc', 'buh', 'accountant'], ['m1', 'master', 'master'], ['m2', 'master2', 'master']]) {
    const r = await call(`/api/employees/${ids[key]}/login`, 'PUT', { login, role, password: '1234' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  const accounts = (await call('/api/accounts')).data;
  return {
    admin: await as('admin', '1234'), buh: await as('buh', '1234'), master: await as('master', '1234'), master2: await as('master2', '1234'),
    m1: ids.m1, m2: ids.m2, ids, cash: accounts.find((a) => a.kind === 'cash'),
  };
}
let seq = 0;
const newRepair = (who, extra = {}) => {
  seq += 1;
  const n = String(seq).padStart(2, '0');
  return who('/api/repairs', 'POST', {
    client: { last_name: 'Рахимов', first_name: `Фарход${n}`, birth_date: '1990-05-14', phone: `+992 90 555 12 ${n}`, passport: `A12345${n}`, passport_issued: 'ОВД Сино, 2015' },
    car: { brand: 'Zeekr', model: '001', year: 2024, vin: `LB37622Z4PX0123${n}`, plate: `04${n} AB 01` },
    complaint: 'Стук спереди справа', mileage: 18400, ...extra,
  });
};
const act = (who, id, action, body = {}) => who(`/api/repairs/${id}/action`, 'POST', { action, ...body });
const fund = (call, cash, amount) => call('/api/cash', 'POST', { kind: 'income', entry_date: today(), category: 'Вклад учредителя / уставный капитал', account_id: cash.id, responsible: 'Директор', amount });
const reports = async (call) => (await call(`/api/reports?from=2000-01-01&to=${today()}`)).data;

// Довести заявку до нужного этапа. Этапы: статусы плюс «wait» (договорились, ждём предоплату — статус «Запрос»),
// «extra» (запчасти покупает сервис, доплата к оплате — статус «Ремонт»), «paid» (Готово и всё оплачено — статус «Готово»).
const STAGE_STATUS = { wait: 'review', extra: 'repair', paid: 'done' };
async function driveTo(t, id, target) {
  const { admin, master, m1, cash } = t;
  const path = ['new', 'check', 'review', 'wait', 'repair', 'parts', 'extra', 'done', 'paid', 'issued'];
  const pay = async (amount) => {
    const r = (await admin(`/api/repairs/${id}`)).data;
    const res = await admin(`/api/repairs/${id}/pay`, 'POST', { account_id: cash.id, amount: amount ?? r.due });
    assert.equal(res.status, 201, JSON.stringify(res.data));
  };
  const cur = (await admin(`/api/repairs/${id}`)).data;
  const from = cur.status === 'review' && cur.wait_prepay ? 'wait' : cur.status;
  for (const step of path.slice(path.indexOf(from) + 1, path.indexOf(target) + 1)) {
    let r;
    if (step === 'check') r = await act(admin, id, 'send_check', { master_id: m1 });
    if (step === 'review') r = await act(master, id, 'submit_diagnosis', { diagnosis: 'Люфт стойки', items: [{ kind: 'work', name: 'Замена стойки', price: 250 }, { kind: 'part', name: 'Стойка', quantity: 2, price: 200, cost: 120 }] });
    if (step === 'wait') {
      assert.equal((await admin(`/api/repairs/${id}/contract`, 'POST', { signature: PNG })).status, 201);
      r = await act(admin, id, 'agree', { prepay: 300 });
    }
    if (step === 'repair') { await pay(); r = await admin(`/api/repairs/${id}`); }
    if (step === 'parts') r = await act(master, id, 'request_parts', { items: [{ kind: 'part', name: 'Пыльник', quantity: 1, price: 100 }] });
    if (step === 'extra') r = await act(admin, id, 'agree_parts', { amount: 100 });
    if (step === 'done') {
      if (path.indexOf(target) >= path.indexOf('done') && (await admin(`/api/repairs/${id}`)).data.due > 0) await pay();
      r = await act(master, id, 'finish');
    }
    if (step === 'paid') { await pay(); r = await admin(`/api/repairs/${id}`); }
    if (step === 'issued') r = await act(admin, id, 'issue');
    assert.ok(r.status < 300, `${step}: ${JSON.stringify(r.data)}`);
    assert.equal(r.data.status, STAGE_STATUS[step] ?? step, `ожидали ${step}`);
  }
}

test('вход и роли: каждый видит только свои разделы', async () => {
  const { call, as, anon, close } = await start();
  try {
    assert.equal((await anon('/api/auth/login', 'POST', { login: 'boss', password: 'wrong' })).status, 401);
    const t = await team(call, as);
    // мастер: только свои машины
    assert.equal((await t.master('/api/clients')).status, 403);
    assert.equal((await t.master('/api/cash')).status, 403);
    // администратор: заявки, клиенты, касса; без отчётов и зарплаты
    assert.equal((await t.admin('/api/clients')).status, 200);
    assert.equal((await t.admin('/api/cash')).status, 200);
    assert.equal((await t.admin('/api/reports')).status, 403);
    assert.equal((await t.admin('/api/employees')).status, 403);
    // бухгалтер: касса, счета, отчёты, зарплата; заявки только смотрит
    assert.equal((await t.buh('/api/reports')).status, 200);
    assert.equal((await t.buh('/api/employees')).status, 200);
    assert.equal((await t.buh('/api/repairs')).status, 200);
    assert.equal((await newRepair(t.buh)).status, 403);
    assert.equal((await t.buh('/api/users')).status, 403);
    // логин мастера нельзя создать без карточки сотрудника
    assert.equal((await call('/api/users', 'POST', { login: 'mx', full_name: 'X', role: 'master', password: '1234' })).status, 400);
  } finally { close(); }
});

test('полный путь заявки: Новый → … → Выдано, суммы и отчёты сходятся', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const created = await newRepair(t.admin);
    assert.equal(created.status, 201);
    const id = created.data.id;
    assert.equal(created.data.status, 'new');
    assert.equal(created.data.master_id, null);
    // в Диагностику без мастера нельзя
    assert.equal((await act(t.admin, id, 'send_check', {})).status, 400);
    await driveTo(t, id, 'check');
    // мастер видит машину без данных клиента; чужой мастер не видит
    const mine = (await t.master('/api/repairs')).data;
    assert.equal(mine.length, 1);
    assert.equal(JSON.stringify(mine[0]).includes('Рахимов'), false);
    assert.equal((await t.master2(`/api/repairs/${id}`)).status, 403);
    // количество в накладной ≥ 1
    assert.equal((await act(t.master, id, 'submit_diagnosis', { diagnosis: 'x', items: [{ kind: 'part', name: 'a', quantity: 0, price: 10 }] })).status, 400);
    await driveTo(t, id, 'review'); // мастер: Диагностика → Запрос
    // предоплата больше суммы — нельзя
    assert.equal((await act(t.admin, id, 'set_prepay', { prepay: 5000 })).status, 400);
    await driveTo(t, id, 'paid');
    const r = (await t.admin(`/api/repairs/${id}`)).data;
    assert.equal(r.total, 750);
    assert.equal(r.paid, 750);
    assert.equal(r.status, 'done');
    // описание ПКО содержит машину и госномер
    const cash = (await t.admin('/api/cash')).data.filter((e) => e.repair_id === id);
    assert.equal(cash.length, 3);
    assert.ok(cash.every((e) => /Zeekr 001.*AB 01/.test(e.description)), cash.map((e) => e.description).join(' | '));
    // выручка — по кассе: все 750 уже в ОПиУ до выдачи; себестоимость запчастей — при выдаче
    let rep = await reports(call);
    assert.equal(rep.pnl.revenue, 750);
    assert.equal(rep.pnl.cogs, 0);
    // выдача: статус Выдано
    const issued = await act(t.admin, id, 'issue');
    assert.equal(issued.data.status, 'issued');
    // отчёты: себестоимость = закупка проданных запчастей, валовая прибыль не 100%
    rep = await reports(call);
    assert.equal(rep.pnl.revenue, 750);
    assert.equal(rep.pnl.cogs, 240);
    assert.ok(rep.pnl.gross < rep.pnl.revenue);
    assert.equal(rep.cashflow.reconciliation.diff, 0);
  } finally { close(); }
});

test('нельзя принять оплату и начать ремонт без подписанного договора', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const id = (await newRepair(t.admin)).data.id;
    await driveTo(t, id, 'review');
    // без предоплаты сразу в ремонт — нужен договор
    const noPrepay = await act(t.admin, id, 'agree', { prepay: 0 });
    assert.equal(noPrepay.status, 409);
    assert.match(noPrepay.data.error, /Сначала подпишите договор/);
    // и с предоплатой без договора не договориться, касса деньги не примет
    assert.equal((await act(t.admin, id, 'agree', { prepay: 200 })).status, 409);
    const pay = await t.admin(`/api/repairs/${id}/pay`, 'POST', { account_id: t.cash.id, amount: 200 });
    assert.equal(pay.status, 409);
    assert.match(pay.data.error, /Сначала подпишите договор/);
    // подпись обязательна
    assert.equal((await t.admin(`/api/repairs/${id}/contract`, 'POST', { signature: 'nope' })).status, 400);
    assert.equal((await t.admin(`/api/repairs/${id}/contract`, 'POST', { signature: PNG })).status, 201);
    // договорились, ждём предоплату: заявка остаётся в «Запросе» и попадает в «К оплате»
    const agreed = await act(t.admin, id, 'agree', { prepay: 200 });
    assert.equal(agreed.data.status, 'review');
    assert.equal(agreed.data.wait_prepay, 1);
    assert.ok((await t.admin('/api/repairs?pay=1')).data.some((x) => x.id === id && x.due === 200 && x.category === 'Предоплата за ремонт'));
    // ПКО «Предоплата» по заявке — заявка сама уходит в ремонт
    const paid = await t.admin(`/api/repairs/${id}/pay`, 'POST', { account_id: t.cash.id, amount: 200, category: 'Предоплата за ремонт' });
    assert.equal(paid.status, 201);
    assert.equal(paid.data.status, 'repair');
    // оплата сверх остатка — нельзя
    assert.equal((await t.admin(`/api/repairs/${id}/pay`, 'POST', { account_id: t.cash.id, amount: 10000 })).status, 400);
  } finally { close(); }
});

test('отказ возможен на каждом этапе до Выдано; причина обязательна; возврат или удержание', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    await fund(call, t.cash, 10000);
    for (const stage of ['new', 'check', 'review', 'wait', 'repair', 'parts', 'extra', 'done', 'paid']) {
      const id = (await newRepair(t.admin)).data.id;
      await driveTo(t, id, stage);
      assert.equal((await act(t.admin, id, 'refuse', {})).status, 400, `${stage}: без причины`);
      const r = (await t.admin(`/api/repairs/${id}`)).data;
      const refund = r.paid > 0 ? +(r.paid / 2).toFixed(2) : 0;
      const res = await act(t.admin, id, 'refuse', { reason: `Дорого (${stage})`, refund, account_id: t.cash.id });
      assert.equal(res.status, 200, `${stage}: ${JSON.stringify(res.data)}`);
      assert.equal(res.data.status, 'refused');
      assert.equal(res.data.kept_amount, +(r.paid - refund).toFixed(2));
      if (refund) {
        const rko = (await t.admin('/api/cash')).data.find((e) => e.repair_id === id && e.kind === 'expense');
        assert.equal(rko.category, 'Возврат клиенту');
        assert.equal(rko.amount, refund);
      }
    }
    // после Выдано отказ невозможен
    const id = (await newRepair(t.admin)).data.id;
    await driveTo(t, id, 'issued');
    assert.equal((await act(t.admin, id, 'refuse', { reason: 'x' })).status, 409);
    // отчёты сходятся, возвраты не расход ОПиУ
    const rep = await reports(call);
    assert.equal(rep.cashflow.reconciliation.diff, 0);
    assert.equal(rep.pnl.opex.some((x) => /Возврат/.test(x.name)), false);
  } finally { close(); }
});

test('запчасть: клиент привезёт сам — без доплаты, «получена» → Ремонт', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const id = (await newRepair(t.admin)).data.id;
    await driveTo(t, id, 'parts');
    const r1 = await act(t.admin, id, 'parts_client');
    assert.equal(r1.data.status, 'parts');
    assert.equal(r1.data.parts_mode, 'client');
    const back = await act(t.master, id, 'parts_received');
    assert.equal(back.data.status, 'repair');
    assert.equal((await t.admin(`/api/repairs/${id}`)).data.total, 650); // запчасть клиента бесплатно
  } finally { close(); }
});

test('директор ставит любой статус вручную: причина обязательна, в истории', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const id = (await newRepair(t.admin)).data.id;
    assert.equal((await act(call, id, 'set_status', { status: 'review' })).status, 400); // нет причины
    assert.equal((await act(call, id, 'set_status', { status: 'check', reason: 'тест' })).status, 400); // Диагностика без мастера
    assert.equal((await act(t.admin, id, 'set_status', { status: 'review', reason: 'тест' })).status, 403);
    const ok = await act(call, id, 'set_status', { status: 'check', master_id: t.m1, reason: 'Ошибся кнопкой' });
    assert.equal(ok.status, 200);
    assert.ok(ok.data.log.some((l) => /Ошибся кнопкой/.test(l.note)));
  } finally { close(); }
});

test('дубликат клиента по телефону, VIN или госномеру; паспорт обязателен', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const first = await t.admin('/api/repairs', 'POST', { client: { last_name: 'Иванов', first_name: 'Иван', phone: '+992 93 111 22 33', passport: 'B7654321', passport_issued: 'ОВД' },
      car: { brand: 'BYD', model: 'Han', year: 2023, vin: 'LGXCE4CB1P0123456', plate: '1111 AA 01' }, complaint: 'Не заряжается' });
    assert.equal(first.status, 201);
    // без паспорта нельзя
    const noPass = await t.admin('/api/repairs', 'POST', { client: { last_name: 'Петров', first_name: 'Пётр', phone: '+992 93 999 88 77' }, car: { brand: 'BYD', model: 'Han' }, complaint: 'x' });
    assert.equal(noPass.status, 400);
    // тот же телефон в другом формате
    const dupPhone = await t.admin('/api/repairs', 'POST', { client: { last_name: 'Иванов', first_name: 'И', phone: '931112233', passport: 'X', passport_issued: 'Y' }, car: { brand: 'BYD', model: 'Tang' }, complaint: 'x' });
    assert.equal(dupPhone.status, 409);
    assert.equal(dupPhone.data.code, 'duplicate');
    assert.equal(dupPhone.data.extra.matches.length, 1);
    // тот же VIN
    const dupVin = await t.admin('/api/clients', 'POST', { last_name: 'Сидоров', first_name: 'С', phone: '+992 93 000 00 01' });
    assert.equal(dupVin.status, 201);
    const car = await t.admin(`/api/clients/${dupVin.data.id}/cars`, 'POST', { brand: 'BYD', model: 'Han', vin: 'LGXCE4CB1P0123456' });
    assert.equal(car.status, 409);
    // неверный телефон
    assert.equal((await t.admin('/api/clients', 'POST', { last_name: 'А', first_name: 'Б', phone: '12345' })).status, 400);
    // поиск дубликатов
    const chk = await t.admin('/api/clients/check', 'POST', { phone: '+992931112233' });
    assert.equal(chk.data.matches.length, 1);
  } finally { close(); }
});

test('зарплата: дважды за период нельзя, аванс вычитается, дни ≤ рабочих, начисление в балансе', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    await fund(call, t.cash, 10000);
    const e = t.ids.m1;
    const base = { period_from: '2026-11-01', period_to: '2026-11-30', paid_at: '2026-11-30' };
    // аванс
    assert.equal((await t.buh(`/api/employees/${e}/payments`, 'POST', { kind: 'advance', ...base, paid_at: today(), amount: 1000, account_id: t.cash.id })).status, 201);
    // дней больше рабочих
    assert.equal((await t.buh(`/api/employees/${e}/payments`, 'POST', { kind: 'salary', ...base, days: 31, amount: 3100 })).status, 400);
    // сумма вручную без примечания
    const manual = await t.buh(`/api/employees/${e}/payments`, 'POST', { kind: 'salary', ...base, days: 26, amount: 3000 });
    assert.equal(manual.status, 400);
    assert.equal(manual.data.code, 'note');
    // начисление по дням
    const acc = await t.buh(`/api/employees/${e}/payments`, 'POST', { kind: 'salary', ...base, days: 26, amount: 2600 });
    assert.equal(acc.status, 201);
    // повтор за пересекающийся период
    const dup = await t.buh(`/api/employees/${e}/payments`, 'POST', { kind: 'salary', period_from: '2026-11-15', period_to: '2026-12-10', paid_at: '2026-12-10', days: 5, amount: 500 });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.code, 'duplicate');
    // долг по зарплате = 2600 − 1000 аванс
    let rep = await reports(call);
    assert.equal(rep.balance.salary_payable, 1600);
    assert.ok(rep.pnl.opex.some((x) => x.payroll && x.amount === 2600) || rep.pnl.payroll >= 2600);
    // выплата остатка
    const emp = (await t.buh(`/api/employees/${e}`)).data;
    const sal = emp.payments.find((p) => p.kind === 'salary');
    assert.equal((await t.buh(`/api/employee-payments/${sal.id}/pay`, 'POST', { account_id: t.cash.id, paid_at: today() })).status, 200);
    rep = await reports(call);
    assert.equal(rep.balance.salary_payable, 0);
    assert.equal(rep.cashflow.reconciliation.diff, 0);
  } finally { close(); }
});

test('отпуск сверх остатка: бухгалтер не может, директор — только с подтверждением', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const e = t.ids.m2;
    const body = { kind: 'annual', start_date: '2026-12-01', end_date: '2026-12-28' };
    const r1 = await t.buh(`/api/employees/${e}/vacations`, 'POST', body);
    assert.equal(r1.status, 403);
    assert.equal(r1.data.code, 'vacation_over');
    assert.equal((await call(`/api/employees/${e}/vacations`, 'POST', body)).status, 409);
    const ok = await call(`/api/employees/${e}/vacations`, 'POST', { ...body, confirm_over: true });
    assert.equal(ok.status, 201);
    assert.ok(ok.data.vacations.some((v) => /Сверх остатка/.test(v.note)));
    // в пределах остатка — можно
    assert.equal((await t.buh(`/api/employees/${t.ids.m1}/vacations`, 'POST', { kind: 'annual', start_date: '2026-12-01', end_date: '2026-12-02' })).status, 201);
  } finally { close(); }
});

test('касса: вклад учредителя в капитал, нумерация без дыр, расход с пустого счёта, задним числом, закрытие периода', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    assert.equal((await fund(t.admin, t.cash, 5000)).data.number, 'ПКО-0001');
    // расход больше остатка — только с «всё равно провести»
    const big = { kind: 'expense', entry_date: today(), category: 'Аренда', account_id: t.cash.id, responsible: 'М', amount: 6000 };
    const r1 = await t.admin('/api/cash', 'POST', big);
    assert.equal(r1.status, 409);
    assert.equal(r1.data.code, 'balance');
    // задним числом — предупреждение
    const old = { kind: 'income', entry_date: shift(today(), -40), category: 'Прочий доход', account_id: t.cash.id, responsible: 'М', amount: 10 };
    const r2 = await t.admin('/api/cash', 'POST', old);
    assert.equal(r2.status, 409);
    assert.equal(r2.data.code, 'backdate');
    const r3 = await t.admin('/api/cash', 'POST', { ...old, backdate_ok: true });
    assert.equal(r3.data.number, 'ПКО-0002');
    // удаление не последнего ордера — аннулирование, номер не переиспользуется
    const p1 = (await t.admin('/api/cash')).data.find((e) => e.number === 'ПКО-0001');
    await t.admin(`/api/cash/${p1.id}`, 'DELETE');
    const r4 = await fund(t.admin, t.cash, 100);
    assert.equal(r4.data.number, 'ПКО-0003');
    // дивиденды и возврат — не расходы ОПиУ; капитал = вклады
    await t.admin('/api/cash', 'POST', { kind: 'expense', entry_date: today(), category: 'Выплата учредителю (дивиденды)', account_id: t.cash.id, responsible: 'Д', amount: 50 });
    const rep = await reports(call);
    assert.equal(rep.balance.capital, 100);
    assert.equal(rep.balance.dividends, 50);
    assert.equal(rep.pnl.opex.length, 0);
    // закрытие периода: правка закрытого месяца только у директора
    const month = shift(today(), -40).slice(0, 7);
    assert.equal((await t.buh('/api/periods/close', 'POST', { month })).status, 200);
    assert.equal((await t.admin('/api/cash', 'POST', { ...old, backdate_ok: true })).status, 403);
    assert.equal((await call('/api/cash', 'POST', { ...old, backdate_ok: true })).status, 201);
  } finally { close(); }
});

test('баланс: активы = пассивы после смешанных операций (заявки, отказы, зарплата, запчасти, дивиденды)', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    await fund(call, t.cash, 20000);
    for (const stage of ['issued', 'paid', 'done', 'extra', 'wait', 'review']) await driveTo(t, (await newRepair(t.admin)).data.id, stage);
    const ref = (await newRepair(t.admin)).data.id;
    await driveTo(t, ref, 'repair');
    await act(t.admin, ref, 'refuse', { reason: 'Передумал', refund: 100, account_id: t.cash.id });
    await call('/api/cash', 'POST', { kind: 'expense', entry_date: today(), category: 'Закупка запчастей', account_id: t.cash.id, responsible: 'Д', amount: 900 });
    await call('/api/cash', 'POST', { kind: 'expense', entry_date: today(), category: 'Аренда', account_id: t.cash.id, responsible: 'Д', amount: 1500 });
    await call('/api/cash', 'POST', { kind: 'expense', entry_date: today(), category: 'Выплата учредителю (дивиденды)', account_id: t.cash.id, responsible: 'Д', amount: 300 });
    await t.buh(`/api/employees/${t.ids.m1}/payments`, 'POST', { kind: 'salary', period_from: '2026-11-01', period_to: '2026-11-30', paid_at: '2026-11-30', days: 26, amount: 2600 });
    const b = (await reports(call)).balance;
    assert.equal(b.opening_equity, 0, 'нет необъяснённого «начального капитала»');
    const passive = b.liabilities_total + b.capital + b.retained_earnings - b.dividends + b.fx_total;
    assert.ok(Math.abs(b.assets_total - passive) < 0.01, `активы ${b.assets_total} ≠ пассивы ${passive}`);
    assert.equal(b.capital, 20000);
    assert.equal(b.advances, 0, 'выручка по кассе: авансов клиентов в балансе нет');
    assert.ok(b.parts_stock < 900, 'проданные запчасти списаны со склада');
    assert.equal(b.salary_payable, 2600);
    const rep = await reports(call);
    assert.equal(rep.cashflow.reconciliation.diff, 0);
    assert.equal(rep.links.cash_matches, true);
  } finally { close(); }
});

test('дашборд: «Нужно действие», бейдж и «ждут администратора» из одной функции; «застряли» по всем активным', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const a = (await newRepair(t.admin)).data.id; // Новый — ждёт админа
    const b = (await newRepair(t.admin)).data.id;
    await driveTo(t, b, 'check'); // Диагностика — ждёт мастера
    const list = (await t.admin('/api/repairs')).data;
    const tasks = (await t.admin('/api/me/tasks')).data;
    const flagged = list.filter((r) => r.needs_action).map((r) => r.id);
    assert.deepEqual(flagged, [a]);
    assert.equal(tasks.count, flagged.length);
    const meta = (await t.admin('/api/service/meta')).data;
    assert.ok(meta.statuses.every((s) => typeof s.needs_office === 'boolean'));
  } finally { close(); }
});

test('миграция: ПКО-0001 «Взнос в кассу на старт» уходит в капитал; Диагностика без мастера → Новый', async () => {
  const { openDb } = await import('../db.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'eco-'));
  try {
    const file = join(dir, 'old.db');
    let db = openDb(file);
    const acc = db.prepare("SELECT id FROM accounts WHERE kind = 'cash' LIMIT 1").get().id;
    db.prepare("INSERT INTO cash_entries (kind, number, entry_date, category, description, counterparty, responsible, method, account_id, rate, amount, amount_tjs) VALUES ('income', 'ПКО-0001', '2026-11-01', 'Прочий приход', 'Взнос в кассу на старт', '', 'Директор', 'cash', ?, 1, 5000, 5000)").run(acc);
    const cl = Number(db.prepare("INSERT INTO clients (last_name, first_name, phone) VALUES ('А', 'Б', '992900000000')").run().lastInsertRowid);
    const car = Number(db.prepare("INSERT INTO cars (client_id, brand) VALUES (?, 'BYD')").run(cl).lastInsertRowid);
    const rid = Number(db.prepare("INSERT INTO repairs (client_id, car_id, complaint, status, status_at, created_at) VALUES (?, ?, 'x', 'check', '2026-11-01T10:00', '2026-11-01T10:00')").run(cl, car).lastInsertRowid);
    db.close();
    db = openDb(file);
    assert.equal(db.prepare("SELECT category FROM cash_entries WHERE number = 'ПКО-0001'").get().category, 'Вклад учредителя / уставный капитал');
    assert.equal(db.prepare('SELECT status FROM repairs WHERE id = ?').get(rid).status, 'new');
    assert.equal(db.prepare('SELECT phone FROM clients WHERE id = ?').get(cl).phone, '+992 90 000 00 00');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('предоплата: процент от накладной по умолчанию 20%, можно поменять процент или сумму; в ремонт без предоплаты — с причиной', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const id = (await newRepair(t.admin)).data.id;
    await driveTo(t, id, 'review'); // накладная: 250 + 2×200 = 650
    let r = (await t.admin(`/api/repairs/${id}`)).data;
    assert.equal(r.total, 650);
    assert.equal(r.prepay_pct, 20);
    assert.equal(r.prepay, 130);
    r = (await act(t.admin, id, 'set_prepay', { prepay_pct: 10 })).data;
    assert.equal(r.prepay, 65);
    r = (await act(t.admin, id, 'set_prepay', { prepay: 100 })).data;
    assert.equal(r.prepay, 100);
    assert.equal(r.prepay_manual, true);
    assert.equal((await act(t.admin, id, 'set_prepay', { prepay: 1000 })).status, 400);
    r = (await act(t.admin, id, 'set_prepay', { prepay_pct: '' })).data;
    assert.equal(r.prepay, 0);
    await act(t.admin, id, 'set_prepay', { prepay_pct: 20 });
    assert.equal((await t.admin(`/api/repairs/${id}/contract`, 'POST', { signature: PNG })).status, 201);
    // в ремонт сразу без внесённой предоплаты — только с причиной
    assert.equal((await act(t.admin, id, 'agree', { mode: 'repair' })).status, 400);
    const ok = await act(t.admin, id, 'agree', { mode: 'repair', reason: 'Постоянный клиент' });
    assert.equal(ok.data.status, 'repair');
    assert.ok(ok.data.log.some((l) => /Постоянный клиент/.test(l.note)));
    assert.equal(ok.data.due, 0);
  } finally { close(); }
});

test('выдача с долгом: администратор не может, руководитель — только с причиной', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const id = (await newRepair(t.admin)).data.id;
    await driveTo(t, id, 'wait');
    await driveTo(t, id, 'repair'); // внесено 300 из 650
    assert.equal((await act(t.master, id, 'finish')).data.status, 'done');
    const r = (await t.admin(`/api/repairs/${id}`)).data;
    assert.equal(r.due, 350);
    assert.ok((await t.admin('/api/repairs?pay=1')).data.some((x) => x.id === id && x.category === 'Оплата за ремонт'));
    const byAdmin = await act(t.admin, id, 'issue');
    assert.equal(byAdmin.status, 409);
    assert.equal(byAdmin.data.code, 'debt');
    assert.equal((await act(call, id, 'issue', {})).status, 400); // руководитель, но без причины
    const forced = await act(call, id, 'issue', { reason: 'Оплатит завтра' });
    assert.equal(forced.data.status, 'issued');
    assert.ok(forced.data.log.some((l) => /Выдано с долгом 350/.test(l.note)));
    // долг по-прежнему можно оплатить
    assert.equal((await t.admin(`/api/repairs/${id}/pay`, 'POST', { account_id: t.cash.id, amount: 350 })).status, 201);
    const rep = await reports(call);
    assert.equal(rep.pnl.revenue, 650);
    assert.equal(rep.cashflow.reconciliation.diff, 0);
  } finally { close(); }
});

test('миграция статусов: Предоплата → Запрос (ждёт предоплату), Доплата → Ремонт, Оплата остатка и Завершено → Готово', async () => {
  const { openDb } = await import('../db.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'eco-'));
  try {
    const file = join(dir, 'old.db');
    let db = openDb(file);
    const cl = Number(db.prepare("INSERT INTO clients (last_name, first_name, phone) VALUES ('А', 'Б', '+992 90 000 00 00')").run().lastInsertRowid);
    const ids = {};
    for (const [st, target, closed] of [['prepay', 300, null], ['extra_pay', 500, null], ['final_pay', 900, null], ['closed', 900, '2026-11-20']]) {
      const car = Number(db.prepare("INSERT INTO cars (client_id, brand) VALUES (?, 'BYD')").run(cl).lastInsertRowid);
      ids[st] = Number(db.prepare("INSERT INTO repairs (client_id, car_id, complaint, status, pay_target, closed_at, status_at, created_at) VALUES (?, ?, 'x', ?, ?, ?, '2026-11-01T10:00', '2026-11-01T10:00')").run(cl, car, st, target, closed).lastInsertRowid);
    }
    db.close();
    db = openDb(file);
    const get = (id) => db.prepare('SELECT status, wait_prepay, prepay_amount, closed_at FROM repairs WHERE id = ?').get(id);
    assert.deepEqual({ ...get(ids.prepay) }, { status: 'review', wait_prepay: 1, prepay_amount: 300, closed_at: null });
    assert.equal(get(ids.extra_pay).status, 'repair');
    assert.equal(get(ids.final_pay).status, 'done');
    assert.deepEqual({ ...get(ids.closed) }, { status: 'done', wait_prepay: 0, prepay_amount: null, closed_at: '2026-11-20' });
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('«Очистить всё»: только директор и со словом ОЧИСТИТЬ; остаётся директор, настройки и счета; нумерация с начала', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    await fund(call, t.cash, 1000);
    const id = (await newRepair(t.admin)).data.id;
    await driveTo(t, id, 'repair');
    assert.equal((await call('/api/demo', 'POST')).status, 201);
    assert.equal((await t.admin('/api/wipe', 'POST', { confirm: 'ОЧИСТИТЬ' })).status, 403);
    assert.equal((await call('/api/wipe', 'POST', { confirm: 'да' })).status, 400);
    const backup = await call('/api/backup');
    assert.equal(backup.status, 200);
    assert.ok(backup.data.tables.repairs.length > 0 && !('password_hash' in backup.data.tables.users[0]));
    const r = await call('/api/wipe', 'POST', { confirm: 'очистить' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.removed.repairs > 0 && r.data.removed.users === 4);
    for (const p of ['/api/repairs', '/api/cash', '/api/employees', '/api/transfers']) assert.equal((await call(p)).data.length, 0, p);
    assert.equal((await call('/api/users')).data.length, 1);
    assert.ok((await call('/api/accounts')).data.length > 0);
    assert.deepEqual((await call('/api/demo')).data, { empty: true, loaded: false, logins: '' });
    const rep = await reports(call);
    assert.equal(rep.balance.assets_total, 0);
    assert.equal((await t.admin('/api/repairs')).status, 401);
    const again = await newRepair(call);
    assert.equal(again.data.id, 1);
    assert.equal((await fund(call, t.cash, 50)).data.number, 'ПКО-0001');
  } finally { await close(); }
});

test('страница клиента: доп. контакты, договоры и оплаты в карточке', async () => {
  const { call, as, close } = await start();
  try {
    const t = await team(call, as);
    const id = (await newRepair(t.admin)).data.id;
    await driveTo(t, id, 'repair');
    const clientId = (await call(`/api/repairs/${id}`)).data.client.id;
    assert.equal((await t.admin(`/api/clients/${clientId}/contacts`, 'POST', { phone: '12', relation: 'Брат' })).status, 400);
    const add = await t.admin(`/api/clients/${clientId}/contacts`, 'POST', { phone: '901112233', relation: 'Брат', note: 'если не отвечает' });
    assert.equal(add.status, 201);
    const c = (await t.admin(`/api/clients/${clientId}`)).data;
    assert.deepEqual(c.contacts.map((x) => [x.phone, x.relation]), [['+992 90 111 22 33', 'Брат']]);
    assert.equal(c.contracts.length, 1);
    assert.ok(c.payments.length > 0 && c.repairs[0].car_id);
    assert.equal((await t.master(`/api/clients/${clientId}/contacts`, 'POST', { phone: '901112233' })).status, 403);
    assert.equal((await t.admin(`/api/client-contacts/${add.data.id}`, 'DELETE')).status, 204);
    assert.equal((await t.admin(`/api/clients/${clientId}`)).data.contacts.length, 0);
  } finally { await close(); }
});
