import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers.js';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dushanbe' }).format(new Date());
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function team(call, as) {
  // мастера — сотрудники с должностью «Мастер»; их логины связаны с карточкой сотрудника
  const emp = async (full_name) => (await call('/api/employees', 'POST', { full_name, position: 'Мастер', hire_date: '2026-01-10', salary: 3000 })).data.id;
  const e1 = await emp('Бахтиёр');
  const e2 = await emp('Умед');
  for (const [login, full_name, role, employee_id] of [['admin', 'Мадина', 'admin'], ['master', 'Бахтиёр', 'master', e1], ['kassa', 'Нигина', 'cashier'], ['master2', 'Умед', 'master', e2]]) {
    assert.equal((await call('/api/users', 'POST', { login, full_name, role, password: '1234', employee_id })).status, 201);
  }
  const meta = (await call('/api/service/meta')).data;
  return { admin: await as('admin', '1234'), master: await as('master', '1234'), kassa: await as('kassa', '1234'), master2: await as('master2', '1234'),
    masterId: meta.masters.find((m) => m.full_name === 'Бахтиёр').id };
}
const newRepair = (admin, masterId, extra = {}) => admin('/api/repairs', 'POST', {
  client: { last_name: 'Рахимов', first_name: 'Фарход', birth_date: '1990-05-14', phone: '+992 90 555 12 34', passport: 'A1234567' },
  car: { brand: 'Zeekr', model: '001', year: 2024, vin: 'LB37622Z4PX012345', plate: '0457 AB 01' },
  complaint: 'Стук спереди справа', mileage: 18400, master_id: masterId, ...extra,
});

test('вход: первый директор, неверный пароль, выход', async () => {
  const { call, anon, as, close } = await start();
  try {
    assert.equal((await anon('/api/auth/setup', 'POST', { full_name: 'X', login: 'xxx', password: '1234' })).status, 409);
    assert.equal((await anon('/api/auth/login', 'POST', { login: 'boss', password: 'wrong' })).status, 401);
    const me = await as('boss', 'secret');
    assert.equal((await me('/api/auth/state')).data.user.role, 'director');
    assert.equal((await me('/api/auth/logout', 'POST', {})).status, 204);
    assert.equal((await me('/api/repairs')).status, 401);
    assert.equal((await call('/api/users')).data.length, 1);
  } finally { close(); }
});

test('полный путь заявки: осмотр, предоплата, запчасти с доплатой, оплата остатка, выдача', async () => {
  const { call, as, close } = await start();
  try {
    const { admin, master, kassa, master2, masterId } = await team(call, as);
    const created = await newRepair(admin, masterId);
    assert.equal(created.status, 201);
    const id = created.data.id;
    assert.equal(created.data.status, 'check');

    // мастер видит машину, но не видит клиента
    const mine = (await master('/api/repairs')).data;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].car.vin, 'LB37622Z4PX012345');
    assert.equal(JSON.stringify(mine[0]).includes('Рахимов'), false);
    assert.equal(JSON.stringify(mine[0]).includes('555'), false);
    assert.equal((await master('/api/clients')).status, 403);
    assert.equal((await master2(`/api/repairs/${id}`)).status, 403); // чужая машина
    assert.equal((await master2(`/api/repairs/${id}/action`, 'POST', { action: 'submit_diagnosis', diagnosis: 'x', items: [{ name: 'a', price: 1 }] })).status, 403);
    assert.equal((await master('/api/me/tasks')).data.count, 1);

    // осмотр без строк не принимается
    assert.equal((await master(`/api/repairs/${id}/action`, 'POST', { action: 'submit_diagnosis', diagnosis: 'Стойка стабилизатора', items: [] })).status, 400);
    const diag = await master(`/api/repairs/${id}/action`, 'POST', { action: 'submit_diagnosis', diagnosis: 'Люфт стойки стабилизатора',
      items: [{ kind: 'work', name: 'Замена стойки', price: 250 }, { kind: 'part', name: 'Стойка стабилизатора', quantity: 1, price: 420 }] });
    assert.equal(diag.status, 200);
    assert.equal(diag.data.status, 'review');
    assert.equal((await admin('/api/me/tasks')).data.items.some((t) => t.id === id), true);

    // админ: клиент согласен, предоплата 300; договор подписан
    assert.equal((await admin(`/api/repairs/${id}/action`, 'POST', { action: 'agree', prepay: 1000 })).status, 400); // больше суммы
    const agreed = await admin(`/api/repairs/${id}/action`, 'POST', { action: 'agree', prepay: 300 });
    assert.equal(agreed.data.status, 'prepay');
    const draft = (await admin(`/api/repairs/${id}/contract`)).data.draft;
    assert.match(draft, /Рахимов Фарход/);
    assert.match(draft, /LB37622Z4PX012345/);
    assert.match(draft, /Предоплата: 300/);
    assert.equal((await admin(`/api/repairs/${id}/contract`, 'POST', { signature: 'nope' })).status, 400);
    assert.equal((await admin(`/api/repairs/${id}/contract`, 'POST', { signature: PNG })).status, 201);

    // касса: видит заявку к оплате, принимает предоплату; заявка уходит в ремонт
    const accounts = (await kassa('/api/accounts')).data;
    const cashAcc = accounts.find((a) => a.kind === 'cash');
    const queue = (await kassa('/api/repairs')).data;
    assert.equal(queue.length, 1);
    assert.equal(queue[0].due, 300);
    assert.equal(JSON.stringify(queue[0]).includes('A1234567'), false); // паспорт кассиру не нужен
    assert.equal((await admin(`/api/repairs/${id}/pay`, 'POST', { account_id: cashAcc.id, amount: 300 })).status, 403);
    const paid1 = await kassa(`/api/repairs/${id}/pay`, 'POST', { account_id: cashAcc.id, amount: 300 });
    assert.equal(paid1.status, 201);
    assert.equal(paid1.data.status, 'repair');
    assert.match(paid1.data.receipt.number, /^ПКО-/);

    // мастер: нужна запчасть → админ согласует доплату → касса
    const parts = await master(`/api/repairs/${id}/action`, 'POST', { action: 'request_parts', note: 'Сгнила втулка', items: [{ name: 'Втулка стабилизатора', price: 80, quantity: 2 }] });
    assert.equal(parts.data.status, 'parts');
    let full = (await admin(`/api/repairs/${id}`)).data;
    assert.equal(full.total, 670);
    assert.equal(full.pending_total, 160);
    const ap = await admin(`/api/repairs/${id}/action`, 'POST', { action: 'agree_parts' });
    assert.equal(ap.data.status, 'extra_pay');
    assert.equal(ap.data.due, 160);
    assert.equal((await kassa(`/api/repairs/${id}/pay`, 'POST', { account_id: cashAcc.id, amount: 100 })).data.status, 'extra_pay'); // частично
    assert.equal((await kassa(`/api/repairs/${id}/pay`, 'POST', { account_id: cashAcc.id, amount: 60 })).data.status, 'repair');

    // ремонт готов → оплата остатка → завершено → выдача
    assert.equal((await master(`/api/repairs/${id}/action`, 'POST', { action: 'finish' })).data.status, 'done');
    assert.equal((await master(`/api/repairs/${id}/action`, 'POST', { action: 'to_payment' })).status, 403);
    const fp = await admin(`/api/repairs/${id}/action`, 'POST', { action: 'to_payment' });
    assert.equal(fp.data.status, 'final_pay');
    assert.equal(fp.data.due, 830 - 460);
    assert.equal((await kassa(`/api/repairs/${id}/pay`, 'POST', { account_id: cashAcc.id, amount: 1000 })).status, 400); // больше остатка
    const last = await kassa(`/api/repairs/${id}/pay`, 'POST', { account_id: cashAcc.id, amount: 370 });
    assert.equal(last.data.status, 'closed');
    assert.equal(last.data.receipt.left, 0);
    assert.equal((await admin(`/api/repairs/${id}/action`, 'POST', { action: 'issue' })).data.status, 'issued');
    full = (await admin(`/api/repairs/${id}`)).data;
    assert.equal(full.paid, 830);
    assert.equal(full.payments.length, 4);
    assert.equal(full.contract.number, String(id));
    assert.deepEqual(full.log.map((l) => l.to_status).filter((s, i, a) => s !== a[i - 1]),
      ['new', 'check', 'review', 'prepay', 'repair', 'parts', 'extra_pay', 'repair', 'done', 'final_pay', 'closed', 'issued']);

    // оплату по заявке нельзя исправить в кассе; кассир не может удалить
    const entry = (await kassa('/api/cash')).data.find((e) => e.repair_id === id);
    assert.equal((await kassa(`/api/cash/${entry.id}`, 'PUT', { ...entry, amount: 1 })).status, 409);
    assert.equal((await kassa(`/api/cash/${entry.id}`, 'DELETE')).status, 403);

    // отчёты: выручка признана при завершении, деньги в кассе, долга и аванса нет
    const rep = (await call(`/api/reports?from=${today().slice(0, 8)}01&to=${today()}`)).data;
    assert.equal(rep.pnl.revenue, 830);
    assert.deepEqual(rep.pnl.revenue_by_product.map((l) => l.name).sort(), ['Ремонт: запчасти', 'Ремонт: работы']);
    assert.equal(rep.cashflow.inflows.find((l) => l.name === 'Оплаты клиентов за ремонт').amount, 830);
    assert.equal(rep.balance.receivable, 0);
    assert.equal(rep.balance.advances, 0);
    assert.equal(rep.cashflow.reconciliation.diff, 0);
  } finally { close(); }
});

test('отказ, отказ от запчасти, предоплата как аванс в балансе, права ролей', async () => {
  const { call, as, close } = await start();
  try {
    const { admin, master, kassa, masterId } = await team(call, as);
    const id = (await newRepair(admin, masterId)).data.id;
    // повторная заявка на ту же машину, пока открыта первая
    const client = (await admin('/api/clients?q=0457')).data[0];
    assert.equal(client.cars.length, 1);
    assert.equal((await admin('/api/repairs', 'POST', { client_id: client.id, car_id: client.cars[0].id, complaint: 'x' })).status, 409);
    // отказ без причины нельзя
    await master(`/api/repairs/${id}/action`, 'POST', { action: 'submit_diagnosis', diagnosis: 'Батарея', items: [{ name: 'Диагностика батареи', price: 500 }] });
    assert.equal((await admin(`/api/repairs/${id}/action`, 'POST', { action: 'refuse' })).status, 400);
    const ref = await admin(`/api/repairs/${id}/action`, 'POST', { action: 'refuse', reason: 'Дорого' });
    assert.equal(ref.data.status, 'refused');
    assert.equal(ref.data.refusal_reason, 'Дорого');
    assert.equal((await master('/api/repairs')).data.length, 0);

    // вторая заявка на ту же машину возможна после отказа; без предоплаты сразу ремонт
    const id2 = (await admin('/api/repairs', 'POST', { client_id: client.id, car_id: client.cars[0].id, complaint: 'Не заряжается', master_id: masterId })).data.id;
    await master(`/api/repairs/${id2}/action`, 'POST', { action: 'submit_diagnosis', diagnosis: 'OBC', items: [{ name: 'Ремонт OBC', price: 1000 }] });
    assert.equal((await admin(`/api/repairs/${id2}/action`, 'POST', { action: 'agree', prepay: 0 })).data.status, 'repair');
    await master(`/api/repairs/${id2}/action`, 'POST', { action: 'request_parts', items: [{ name: 'Плата OBC', price: 2000 }] });
    const dec = await admin(`/api/repairs/${id2}/action`, 'POST', { action: 'decline_parts' });
    assert.equal(dec.data.status, 'repair');
    assert.equal(dec.data.items.length, 1);
    assert.equal(dec.data.total, 1000);

    // третья машина: предоплата принята, ремонт идёт → в балансе это аванс клиента
    const id3 = (await admin('/api/repairs', 'POST', { client: { last_name: 'Каримова', first_name: 'Нилуфар', phone: '935551111' },
      car: { brand: 'BYD', model: 'Song Plus', plate: '0912 BC 01' }, complaint: 'Скрип', master_id: masterId })).data.id;
    await master(`/api/repairs/${id3}/action`, 'POST', { action: 'submit_diagnosis', diagnosis: 'Тормоза', items: [{ name: 'Колодки', kind: 'part', price: 600 }] });
    await admin(`/api/repairs/${id3}/action`, 'POST', { action: 'agree', prepay: 400 });
    const acc = (await kassa('/api/accounts')).data.find((a) => a.kind === 'cash');
    await kassa(`/api/repairs/${id3}/pay`, 'POST', { account_id: acc.id, amount: 400 });
    const bal = (await call(`/api/reports?from=${today()}&to=${today()}`)).data.balance;
    assert.equal(bal.advances, 400);
    assert.equal(bal.receivable, 0);

    // права
    assert.equal((await kassa('/api/clients')).status, 403);
    assert.equal((await admin('/api/cash')).status, 403);
    assert.equal((await admin('/api/users')).status, 403);
    assert.equal((await kassa('/api/reports')).status, 403);
    assert.equal((await master(`/api/repairs/${id2}/action`, 'POST', { action: 'refuse', reason: 'x' })).status, 403);
    assert.equal((await kassa(`/api/repairs/${id2}`)).status, 403);
  } finally { close(); }
});

test('SMS: без шлюза записывается в журнал как не отправленное; шаблоны подставляют данные', async () => {
  const { call, as, close } = await start();
  try {
    const { admin, masterId } = await team(call, as);
    const id = (await newRepair(admin, masterId)).data.id;
    const t = (await admin(`/api/repairs/${id}/sms-text?template=accepted`)).data.text;
    assert.match(t, /Zeekr 001/);
    assert.match(t, new RegExp(`№${id}`));
    const r = await admin('/api/sms', 'POST', { repair_id: id, text: t });
    assert.equal(r.data.status, 'not_configured');
    const log = (await admin('/api/sms')).data;
    assert.equal(log[0].phone, '992905551234');
    assert.equal((await call('/api/settings', 'PUT', { sms_mode: 'http', sms_url: 'ftp://x' })).status, 400);
    assert.equal((await call('/api/settings', 'PUT', { company_name: 'EcoCars Душанбе', prepay_percent: 30 })).data.prepay_percent, 30);
    assert.equal((await admin('/api/settings')).status, 403);
  } finally { close(); }
});

test('клиенты: VIN проверяется, поиск по телефону, удаление с заявками запрещено', async () => {
  const { call, as, close } = await start();
  try {
    const { admin, masterId } = await team(call, as);
    assert.equal((await admin('/api/clients', 'POST', { last_name: 'А', first_name: 'Б', phone: '1', car: { brand: 'Tesla', vin: 'SHORT' } })).status, 400);
    const id = (await newRepair(admin, masterId)).data.client.id;
    assert.equal((await admin('/api/clients?q=555 12')).data.length, 1);
    assert.equal((await admin('/api/clients?q=zeekr-нет')).data.length, 0);
    assert.equal((await admin(`/api/clients/${id}`, 'DELETE')).status, 409);
    assert.equal((await admin('/api/clients', 'POST', { last_name: 'В', first_name: 'Г', phone: '2', car: { brand: 'Zeekr', vin: 'LB37622Z4PX012345' } })).status, 409);
  } finally { close(); }
});

test('доступ по галочкам: главный админ отмечает разделы каждому сотруднику', async () => {
  const { call, as, close } = await start();
  try {
    const { admin, master, kassa, masterId } = await team(call, as);
    // по умолчанию мастер не видит кассу, администратор не видит бухгалтерию
    assert.equal((await master('/api/cash')).status, 403);
    assert.equal((await admin('/api/reports?from=2026-01-01&to=2026-12-31')).status, 403);
    const users = (await call('/api/users')).data;
    const id = (login) => users.find((u) => u.login === login).id;
    assert.deepEqual(users.find((u) => u.login === 'kassa').sections, ['topay', 'cash']);
    // администратору открыли кассу и бухгалтерию
    assert.equal((await call(`/api/users/${id('admin')}`, 'PUT', { sections: ['repairs', 'clients', 'sms', 'cash', 'reports'] })).status, 200);
    const admin2 = await as('admin', '1234');
    assert.equal((await admin2('/api/cash')).status, 200);
    assert.equal((await admin2('/api/auth/state')).data.user.sections.includes('reports'), true);
    // кассиру закрыли кассу: остался только приём оплаты, банки ему не видны
    await call(`/api/users/${id('kassa')}`, 'PUT', { sections: ['topay'] });
    // мастеру дали ещё и кассу, но данные клиента в заявке он всё равно не видит
    await call(`/api/users/${id('master')}`, 'PUT', { sections: ['master', 'cash'] });
    const master2 = await as('master', '1234');
    assert.equal((await master2('/api/cash')).status, 200);
    const r = (await newRepair(admin2, masterId)).data;
    const seen = (await master2(`/api/repairs/${r.id}`)).data;
    assert.equal(seen.client, undefined);
    assert.equal((await master2('/api/clients')).status, 403);
    // пустой список разделов не сохраняется, сотрудник не может открыть себе доступы
    assert.equal((await call(`/api/users/${id('kassa')}`, 'PUT', { sections: [] })).status, 400);
    assert.equal((await admin2(`/api/users/${id('admin')}`, 'PUT', { sections: ['access'] })).status, 403);
    // мастера по-прежнему в списке мастеров
    assert.ok((await call('/api/service/meta')).data.masters.some((m) => m.id === masterId));
    void kassa;
  } finally { close(); }
});
