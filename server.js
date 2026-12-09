import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoState, loadDemo, clearDemo } from './demo.js';
import { serviceRoutes } from './service.js';
import { currentUser, legacySections, can } from './auth.js';
import { openDb, UNITS, lineCost, convert, unitCostAt, ORDER_STATUSES, PAYMENT_KINDS, VACATION_KINDS, CASH_METHODS, CASH_CATEGORIES, ASSET_CATEGORIES } from './db.js';

const PUBLIC = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

class Reply {
  constructor(status, body, headers = {}) { this.status = status; this.body = body; this.headers = headers; }
}

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

const num = (v, field, { min = 0, positive = false } = {}) => {
  const n = Number(v);
  if (v === '' || v === null || v === undefined || !Number.isFinite(n) || n < min || (positive && n <= 0)) {
    throw new HttpError(400, `Поле «${field}» заполнено неверно`);
  }
  return n;
};
const str = (v, field) => {
  const s = String(v ?? '').trim();
  if (!s) throw new HttpError(400, `Заполните поле «${field}»`);
  return s;
};
const unit = (v) => {
  if (!UNITS[v]) throw new HttpError(400, 'Неизвестная единица измерения');
  return v;
};

// Заявка со склада ушла, когда доставлена; пока она новая или на складе, товар в резерве.
const SHIPPED = ['delivered'];
const RESERVED = ['new', 'warehouse'];

const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// «Сегодня» считается по часовому поясу бизнеса (по умолчанию Душанбе, UTC+5), а не по UTC:
// иначе с полуночи до 5 утра отчёты и сроки оплаты сдвигаются на вчера.
const BUSINESS_TZ = process.env.BUSINESS_TZ || 'Asia/Dushanbe';
const todayStr = () => new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ }).format(new Date());
const cents = (x) => Math.round(x * 100) / 100; // деньги без хвостов вроде 0.30000000000000004
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const date = (v, field, { optional = false } = {}) => {
  const s = String(v ?? '').trim();
  if (!s && optional) return null;
  if (!isDate(s)) throw new HttpError(400, `Поле «${field}»: дата указана неверно`);
  return s;
};
const intIn = (v, field, min, max) => {
  const n = Number(v);
  if (v === '' || v == null || !Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `Поле «${field}» должно быть целым числом от ${min} до ${max}`);
  return n;
};

const withUsed = (m) => (m ? { ...m, used_quantity: Math.max(0, +(m.initial_quantity - m.quantity).toFixed(9)) } : m);

export function createApp(db) {
  const getProduct = (id) => {
    const p = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!p) return null;
    const rows = db.prepare(`
      SELECT pm.id, pm.material_id, pm.amount, pm.unit,
             m.name AS material_name, m.unit AS material_unit, m.price AS material_price
      FROM product_materials pm JOIN materials m ON m.id = pm.material_id
      WHERE pm.product_id = ? ORDER BY pm.id`).all(id);
    const ingredients = rows.map((r) => ({ ...r, cost: lineCost(r.amount, r.unit, r.material_unit, r.material_price) ?? 0 }));
    return { ...p, ingredients, total_cost: ingredients.reduce((s, i) => s + i.cost, 0) };
  };

  const getRun = (id) => {
    const r = db.prepare('SELECT * FROM production_runs WHERE id = ?').get(id);
    if (!r) return null;
    const items = db.prepare('SELECT * FROM production_run_items WHERE run_id = ? ORDER BY id').all(id);
    const total = items.reduce((sum, i) => sum + i.cost, 0);
    return { ...r, items, total_cost: total, unit_cost: total / r.quantity };
  };

  const customerFields = (body) => ({
    name: str(body.name, 'Название'),
    contact_person: String(body.contact_person ?? '').trim(),
    phone: String(body.phone ?? '').trim(),
    address: String(body.address ?? '').trim(),
    manager: String(body.manager ?? '').trim(),
    note: String(body.note ?? '').trim(),
  });
  const assertCustomerNameFree = (name, exceptId) => {
    const dup = db.prepare('SELECT id, name FROM customers').all().find((c) => c.id !== exceptId && c.name.toLowerCase() === name.toLowerCase());
    if (dup) throw new HttpError(409, 'Заказчик с таким названием уже существует');
  };

  // Заказчик ищется по названию без учёта регистра; новый добавляется в справочник автоматически.
  const findOrCreateCustomer = (name) => {
    const found = db.prepare('SELECT id, name FROM customers').all().find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (found) return found;
    return { id: Number(db.prepare('INSERT INTO customers (name) VALUES (?)').run(name).lastInsertRowid), name };
  };

  // Заявка с суммой, сроком оплаты и оплатами из кассы. Остаток долга считается только по неотменённым заявкам.
  const orderView = (r) => {
    const total = cents(r.quantity * r.price);
    const allocated = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM cash_allocations WHERE order_id = ?').get(r.id).s;
    const paid = r.legacy_paid ? total : Math.min(total, allocated);
    const cancelled = r.status === 'cancelled';
    const balance = cancelled ? 0 : Math.max(0, cents(total - paid));
    return {
      ...r, total, paid, legacy_paid: !!r.legacy_paid, balance,
      // срок оплаты отсчитывается с доставки (до доставки он предварительный: от даты заявки)
      due_date: addDays(r.delivered_at ?? r.sold_at, r.grace_days),
      // долг заказчика возникает только когда товар доставлен
      debt: r.status === 'delivered' ? balance : 0,
      payment_status: cancelled ? '' : total - paid < 0.005 ? 'paid' : paid > 0.005 ? 'partial' : 'unpaid',
    };
  };

  const orderFields = (body) => {
    const product = db.prepare('SELECT id, name FROM products WHERE id = ?').get(Number(body.product_id));
    if (!product) throw new HttpError(400, 'Выберите товар');
    const status = String(body.status ?? 'new');
    if (!ORDER_STATUSES[status]) throw new HttpError(400, 'Неизвестный статус');
    const soldAt = body.sold_at ? String(body.sold_at) : todayStr();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(soldAt) || Number.isNaN(Date.parse(soldAt))) throw new HttpError(400, 'Дата указана неверно');
    const grace = body.grace_days === '' || body.grace_days == null ? 0 : Number(body.grace_days);
    if (!Number.isInteger(grace) || grace < 0 || grace > 3650) throw new HttpError(400, 'Срок льготы должен быть целым числом дней от 0 до 3650');
    const deliveredAt = date(body.delivered_at, 'Дата доставки', { optional: true });
    if (deliveredAt && deliveredAt < soldAt) throw new HttpError(400, 'Дата доставки раньше даты заявки');
    const customer = findOrCreateCustomer(str(body.customer, 'Заказчик'));
    return {
      product,
      customer,
      delivered_at: deliveredAt,
      quantity: num(body.quantity, 'Количество', { positive: true }),
      price: num(body.price, 'Цена'),
      manager: str(body.manager, 'Менеджер'),
      status,
      sold_at: soldAt,
      grace_days: grace,
      note: String(body.note ?? '').trim(),
    };
  };

  const employeeFields = (body) => {
    const photo = String(body.photo ?? '');
    if (photo && (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo) || photo.length > 400000)) {
      throw new HttpError(400, 'Фото не подходит: нужен файл JPEG, PNG или WebP небольшого размера');
    }
    const hire = date(body.hire_date, 'Принят на работу');
    const dismissed = date(body.dismissed_at, 'Уволен', { optional: true });
    if (dismissed && dismissed < hire) throw new HttpError(400, 'Дата увольнения раньше даты приёма');
    return {
      full_name: str(body.full_name, 'ФИО'),
      position: String(body.position ?? '').trim(),
      phone: String(body.phone ?? '').trim(),
      hire_date: hire,
      dismissed_at: dismissed,
      salary: num(body.salary ?? 0, 'Зарплата'),
      work_days_month: intIn(body.work_days_month ?? 26, 'Рабочих дней в месяце', 1, 31),
      vacation_days_year: intIn(body.vacation_days_year ?? 24, 'Дней отпуска в год', 0, 365),
      photo,
      note: String(body.note ?? '').trim(),
    };
  };

  // Итоги по сотруднику: стаж, выплаты, остаток отпуска, имущество на руках.
  const employeeView = (e, { full = false } = {}) => {
    const end = e.dismissed_at ?? todayStr();
    const workDays = Math.max(0, daysBetween(e.hire_date, end) + 1);
    const payments = db.prepare('SELECT p.*, c.number AS cash_number FROM employee_payments p LEFT JOIN cash_entries c ON c.id = p.cash_id WHERE p.employee_id = ? ORDER BY p.paid_at DESC, p.id DESC').all(e.id);
    const vacations = db.prepare('SELECT * FROM employee_vacations WHERE employee_id = ? ORDER BY start_date DESC, id DESC').all(e.id)
      .map((v) => ({ ...v, days: daysBetween(v.start_date, v.end_date) + 1 }));
    const assets = db.prepare('SELECT * FROM employee_assets WHERE employee_id = ? ORDER BY id DESC').all(e.id);
    const accrued = +(workDays / 365 * e.vacation_days_year).toFixed(1);
    // использовано — дни ежегодного отпуска, которые уже прошли (по сегодня); оставшаяся часть идущего или будущего отпуска — запланированные
    const annual = vacations.filter((v) => v.kind === 'annual');
    const used = annual.filter((v) => v.start_date <= todayStr()).reduce((t, v) => t + daysBetween(v.start_date, v.end_date < todayStr() ? v.end_date : todayStr()) + 1, 0);
    const planned = annual.reduce((t, v) => t + v.days, 0) - used;
    const out = {
      ...e,
      status: e.dismissed_at ? 'dismissed' : 'active',
      work_days: workDays,
      daily_rate: e.salary / e.work_days_month,
      paid_total: payments.reduce((t, p) => t + p.amount, 0),
      vacation_accrued: accrued,
      vacation_used: used,
      vacation_planned: planned,
      vacation_balance: +(accrued - used).toFixed(1),
      paid_month: payments.filter((p) => p.paid_at.slice(0, 7) === todayStr().slice(0, 7)).reduce((t, p) => t + p.amount, 0),
      on_vacation: vacations.some((v) => v.start_date <= todayStr() && v.end_date >= todayStr()),
      assets_on_hand: assets.filter((a) => !a.returned_at).length,
      assets_value: assets.filter((a) => !a.returned_at).reduce((t, a) => t + a.value, 0),
    };
    return full ? { ...out, payments, vacations, assets } : out;
  };
  const getEmployee = (id) => {
    const e = db.prepare('SELECT * FROM employees WHERE id = ?').get(id);
    if (!e) throw new HttpError(404, 'Сотрудник не найден');
    return e;
  };
  const periodFields = (from, to, what) => {
    const a = date(from, `${what}: с`); const b = date(to, `${what}: по`);
    if (b < a) throw new HttpError(400, `${what}: дата окончания раньше начала`);
    return [a, b];
  };

  const CUSTOMER_PAYMENT = ['Оплата от заказчика', 'Предоплата'];
  // Как приход распределяется по заявкам заказчика: вручную (allocations) или автоматически, от старых заявок к новым.
  // Что не распределено, остаётся авансом заказчика.
  const planAllocations = (kind, f, body, exceptCashId = 0) => {
    const wanted = Array.isArray(body.allocations) ? body.allocations : null;
    const isPayment = kind === 'income' && CUSTOMER_PAYMENT.includes(f.category);
    if (!isPayment || !f.customer_id) {
      if (wanted?.length) throw new HttpError(400, 'Распределять по заявкам можно только оплату от заказчика из списка заказчиков');
      return [];
    }
    const open = db.prepare("SELECT * FROM orders WHERE customer_id = ? AND status <> 'cancelled' AND legacy_paid = 0 ORDER BY sold_at, id").all(f.customer_id)
      .map((o) => {
        const other = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM cash_allocations WHERE order_id = ? AND cash_id <> ?').get(o.id, exceptCashId).s;
        return { id: o.id, due: addDays(o.delivered_at ?? o.sold_at, o.grace_days), balance: cents(o.quantity * o.price - other) };
      })
      .filter((o) => o.balance > 0.005)
      .sort((a, b) => a.due.localeCompare(b.due) || a.id - b.id);
    if (wanted) {
      const seen = new Set();
      let sum = 0;
      const out = wanted.filter((a) => Number(a.amount) > 0).map((a) => {
        const o = open.find((x) => x.id === Number(a.order_id));
        if (!o) throw new HttpError(400, `Заявка № ${a.order_id} не найдена у этого заказчика или уже оплачена`);
        if (seen.has(o.id)) throw new HttpError(400, `Заявка № ${o.id} указана дважды`);
        seen.add(o.id);
        const amount = num(a.amount, 'Сумма по заявке', { positive: true });
        if (amount > o.balance + 0.005) throw new HttpError(400, `По заявке № ${o.id} осталось доплатить ${+o.balance.toFixed(2)}, а указано ${amount}`);
        sum += amount;
        return { order_id: o.id, amount };
      });
      if (sum > f.amount_tjs + 0.005) throw new HttpError(400, 'Сумма по заявкам больше суммы оплаты (в сомони)');
      return out;
    }
    let left = f.amount_tjs;
    const out = [];
    for (const o of open) {
      if (left <= 0.005) break;
      const amount = Math.min(left, o.balance);
      out.push({ order_id: o.id, amount });
      left -= amount;
    }
    return out;
  };
  const saveAllocations = (cashId, list) => {
    db.prepare('DELETE FROM cash_allocations WHERE cash_id = ?').run(cashId);
    for (const a of list) db.prepare('INSERT INTO cash_allocations (cash_id, order_id, amount) VALUES (?, ?, ?)').run(cashId, a.order_id, a.amount);
  };
  // Зачёт аванса: оплата от заказчика, не распределённая по заявкам, автоматически гасит его заявки (от старых к новым),
  // когда появляется или меняется заявка. Так клиент, оплативший вперёд, не показывается должником и не попадает в просрочку.
  const applyAdvances = (customerId) => {
    if (!customerId) return;
    const pool = db.prepare(`SELECT c.id, c.amount_tjs - COALESCE((SELECT SUM(amount) FROM cash_allocations WHERE cash_id = c.id), 0) AS free
      FROM cash_entries c WHERE c.customer_id = ? AND c.kind = 'income' AND c.category IN ('Оплата от заказчика', 'Предоплата') ORDER BY c.entry_date, c.id`)
      .all(customerId).filter((x) => x.free > 0.005);
    if (!pool.length) return;
    const open = db.prepare("SELECT * FROM orders WHERE customer_id = ? AND status <> 'cancelled' AND legacy_paid = 0").all(customerId)
      .map((o) => ({ id: o.id, due: addDays(o.delivered_at ?? o.sold_at, o.grace_days),
        balance: cents(o.quantity * o.price - db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM cash_allocations WHERE order_id = ?').get(o.id).s) }))
      .filter((o) => o.balance > 0.005).sort((a, b) => a.due.localeCompare(b.due) || a.id - b.id);
    for (const o of open) {
      let need = o.balance;
      for (const e of pool) {
        if (need <= 0.005) break;
        if (e.free <= 0.005) continue;
        const part = cents(Math.min(need, e.free));
        db.prepare('INSERT INTO cash_allocations (cash_id, order_id, amount) VALUES (?, ?, ?)').run(e.id, o.id, part);
        e.free -= part; need -= part;
      }
    }
  };
  const cashView = (e) => {
    const a = db.prepare('SELECT name, currency FROM accounts WHERE id = ?').get(e.account_id);
    return { ...e, account_name: a?.name ?? e.method, currency: a?.currency ?? 'TJS', allocations: db.prepare('SELECT order_id, amount FROM cash_allocations WHERE cash_id = ? ORDER BY order_id').all(e.id) };
  };

  const cashFields = (body, kind, existing = null) => {
    let account = null;
    if (body.account_id) account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(body.account_id));
    else if (body.method) account = db.prepare('SELECT * FROM accounts WHERE key = ?').get(String(body.method));
    if (!account) throw new HttpError(400, 'Выберите счёт');
    // выбрана другая валюта того же способа (наличные, банк): берём или заводим счёт «Способ ВАЛЮТА»
    const wanted = String(body.currency ?? '').trim().toUpperCase();
    if (wanted && wanted !== account.currency) {
      if (!/^[A-Z]{3}$/.test(wanted)) throw new HttpError(400, 'Валюта указана неверно');
      const base = account.name.replace(/\s+[A-Z]{3}$/, '');
      const name = wanted === 'TJS' ? base : `${base} ${wanted}`;
      let sibling = db.prepare('SELECT * FROM accounts WHERE lower(name) = lower(?)').get(name);
      if (sibling && sibling.currency !== wanted) throw new HttpError(409, `Счёт «${name}» уже есть в другой валюте`);
      if (!sibling) {
        let openRate = 1;
        if (wanted !== 'TJS') {
          openRate = body.rate !== undefined && body.rate !== '' && body.rate !== null ? num(body.rate, 'Курс', { positive: true }) : rateOf(wanted);
          if (!openRate) throw new HttpError(400, `Укажите курс ${wanted}: сколько сомони за 1 ${wanted}`);
          if (rateOf(wanted) === null) setRate(wanted, openRate);
        }
        const id = Number(db.prepare('INSERT INTO accounts (name, bank, kind, currency, opening_balance, opening_rate, active) VALUES (?, ?, ?, ?, 0, ?, 1)')
          .run(name, account.bank, account.kind, wanted, openRate).lastInsertRowid);
        sibling = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
      }
      account = sibling;
    }
    if (!account.active && existing?.account_id !== account.id) throw new HttpError(400, 'Этот счёт закрыт: выберите другой');
    // валюта счёта и курс: для сомони курс 1, для иностранной валюты берётся текущий (или введённый в ордере)
    const rate = account.currency === 'TJS' ? 1
      : body.rate !== undefined && body.rate !== '' && body.rate !== null ? num(body.rate, 'Курс', { positive: true })
        : rateOf(account.currency) ?? (() => { throw new HttpError(400, `Укажите курс ${account.currency}`); })();
    const counterparty = String(body.counterparty ?? '').trim();
    const customer = kind === 'income' && counterparty
      ? db.prepare('SELECT id, name FROM customers').all().find((c) => c.name.toLowerCase() === counterparty.toLowerCase())
      : null;
    if (String(body.category ?? '').trim().length > 60) throw new HttpError(400, 'Название статьи слишком длинное (до 60 символов)');
    const amount = num(body.amount, 'Сумма', { positive: true });
    return {
      entry_date: date(body.entry_date ?? todayStr(), 'Дата'),
      category: String(body.category ?? '').trim().replace(/\s+/g, ' ') || (customer ? CUSTOMER_PAYMENT[0] : ''),
      description: String(body.description ?? '').trim(),
      counterparty,
      customer_id: customer ? customer.id : null,
      responsible: str(body.responsible, kind === 'income' ? 'Агент (куратор)' : 'Ответственный'),
      method: account.key ?? `acc${account.id}`,
      account_id: account.id,
      rate,
      amount,
      amount_tjs: cents(amount * rate),
    };
  };
  const nextCashNumber = (kind) => {
    const prefix = kind === 'income' ? 'ПКО' : 'РКО';
    const max = db.prepare('SELECT number FROM cash_entries WHERE kind = ?').all(kind)
      .reduce((m, r) => Math.max(m, Number(r.number.split('-')[1]) || 0), 0);
    return `${prefix}-${String(max + 1).padStart(4, '0')}`;
  };

  // ---------- Основные средства и амортизация ----------
  // Амортизация в месяц = стоимость × годовой % ÷ 12. Начисляется 1-го числа, начиная с месяца после покупки,
  // пока стоимость не спишется полностью или актив не будет выбыт.
  const monthlyDep = (a) => (a.cost * a.depreciation_rate) / 100 / 12;
  const addMonth = (d) => {
    const [y, m] = d.split('-').map(Number);
    return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  };
  const chargeList = (a, upTo) => {
    const monthly = monthlyDep(a);
    if (!(monthly > 0)) return [];
    let rest = a.cost;
    let d = addMonth(a.purchase_date);
    const out = [];
    while (d <= upTo && out.length < 1200 && rest > 1e-9) {
      if (a.disposed_at && d > a.disposed_at) break;
      const amount = Math.min(monthly, rest);
      out.push({ date: d, amount });
      rest -= amount;
      d = addMonth(d);
    }
    return out;
  };
  const accumulatedAt = (a, day) => chargeList(a, day).reduce((t, c) => t + c.amount, 0);
  const periodDep = (a, from, to) => chargeList(a, to).filter((c) => c.date >= from).reduce((t, c) => t + c.amount, 0);
  const disposalLoss = (a, from, to) => (a.disposed_at && a.disposed_at >= from && a.disposed_at <= to ? a.cost - accumulatedAt(a, a.disposed_at) : 0);

  const assetView = (a, { full = false } = {}) => {
    const today = todayStr();
    const accumulated = accumulatedAt(a, a.disposed_at && a.disposed_at < today ? a.disposed_at : today);
    const out = {
      ...a,
      status: a.disposed_at && a.disposed_at <= today ? 'disposed' : 'active',
      monthly_depreciation: monthlyDep(a),
      accumulated,
      residual: a.disposed_at && a.disposed_at <= today ? 0 : Math.max(0, a.cost - accumulated),
      fully_depreciated: a.cost - accumulated < 0.005 && a.depreciation_rate > 0,
    };
    if (!full) return out;
    const years = new Map();
    let acc = 0;
    for (const c of chargeList(a, '9999-12-31')) {
      acc += c.amount;
      const y = c.date.slice(0, 4);
      years.set(y, { year: Number(y), amount: (years.get(y)?.amount ?? 0) + c.amount, accumulated: acc, residual: a.cost - acc });
    }
    return { ...out, schedule: [...years.values()] };
  };
  const getAsset = (id) => {
    const a = db.prepare('SELECT * FROM fixed_assets WHERE id = ?').get(id);
    if (!a) throw new HttpError(404, 'Основное средство не найдено');
    return a;
  };
  const assetFields = (body) => {
    const rate = num(body.depreciation_rate ?? 0, 'Годовой процент амортизации');
    if (rate > 100) throw new HttpError(400, 'Годовой процент амортизации не может быть больше 100');
    const category = String(body.category ?? '').trim().replace(/\s+/g, ' ');
    if (category.length > 60) throw new HttpError(400, 'Название категории слишком длинное (до 60 символов)');
    const purchase = date(body.purchase_date ?? todayStr(), 'Дата покупки');
    const disposed = date(body.disposed_at, 'Дата списания', { optional: true });
    if (disposed && disposed < purchase) throw new HttpError(400, 'Дата списания раньше даты покупки');
    return {
      name: str(body.name, 'Название'), category, inventory_no: String(body.inventory_no ?? '').trim(),
      purchase_date: purchase, cost: num(body.cost, 'Стоимость', { positive: true }), depreciation_rate: rate,
      responsible: String(body.responsible ?? '').trim(), note: String(body.note ?? '').trim(), disposed_at: disposed,
    };
  };

  // ---------- Счета, валюты, перемещения ----------
  // Базовая валюта учёта: сомони (TJS). У каждого ордера кассы есть валюта счёта, курс и сумма в сомони (для отчётов).
  // Перемещение между счетами не доход и не расход: деньги просто меняют место (с пересчётом по курсу).
  const rateOf = (cur) => (cur === 'TJS' ? 1 : db.prepare('SELECT rate FROM exchange_rates WHERE currency = ?').get(cur)?.rate ?? null);
  const getAccount = (id) => {
    const a = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    if (!a) throw new HttpError(404, 'Счёт не найден');
    return a;
  };
  const flows = (a, lo, hi) => {
    const rows = db.prepare('SELECT kind, COALESCE(SUM(amount), 0) AS amt, COALESCE(SUM(amount_tjs), 0) AS tjs FROM cash_entries WHERE account_id = ? AND entry_date BETWEEN ? AND ? GROUP BY kind').all(a.id, lo, hi);
    const g = (k) => rows.find((x) => x.kind === k) ?? { amt: 0, tjs: 0 };
    const tin = db.prepare('SELECT COALESCE(SUM(amount_to), 0) AS amt, COALESCE(SUM(tjs_value), 0) AS tjs FROM transfers WHERE to_account_id = ? AND entry_date BETWEEN ? AND ?').get(a.id, lo, hi);
    const tout = db.prepare('SELECT COALESCE(SUM(amount_from), 0) AS amt, COALESCE(SUM(tjs_value), 0) AS tjs FROM transfers WHERE from_account_id = ? AND entry_date BETWEEN ? AND ?').get(a.id, lo, hi);
    return { inc: g('income').amt, exp: g('expense').amt, inc_tjs: g('income').tjs, exp_tjs: g('expense').tjs, t_in: tin.amt, t_out: tout.amt, t_in_tjs: tin.tjs, t_out_tjs: tout.tjs };
  };
  // Состояние счёта на конец дня: остаток в валюте счёта, учётная стоимость в сомони (по курсам операций),
  // стоимость по текущему курсу и курсовая разница между ними.
  const accountState = (a, day) => {
    const x = flows(a, '0000-01-01', day);
    const balance = a.opening_balance + x.inc - x.exp + x.t_in - x.t_out;
    const book = a.opening_balance * a.opening_rate + x.inc_tjs - x.exp_tjs + x.t_in_tjs - x.t_out_tjs;
    const rate = rateOf(a.currency) ?? a.opening_rate;
    const diff = balance * rate - book;
    // копеечная разница от округления суммы зачисления курсовой разницей не считаем
    if (Math.abs(diff) < 0.05) return { balance, book, rate, value: book, fx: 0 };
    return { balance, book, rate, value: balance * rate, fx: diff };
  };
  const accountView = (a) => ({ ...a, active: !!a.active, ...accountState(a, todayStr()),
    has_ops: !!(db.prepare('SELECT 1 FROM cash_entries WHERE account_id = ?').get(a.id) || db.prepare('SELECT 1 FROM transfers WHERE from_account_id = ? OR to_account_id = ?').get(a.id, a.id)) });
  // Расход и перемещение не должны уводить счёт в минус ни на дату операции, ни на сегодня. Если так и должно быть
  // (например, не внесён начальный остаток), пользователь подтверждает это явно (force).
  const docEffect = (a, day, ex) => {
    if (ex?.entryId) {
      const e = db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(ex.entryId);
      if (e && e.account_id === a.id && e.entry_date <= day) return e.kind === 'income' ? e.amount : -e.amount;
    }
    if (ex?.transferId) {
      const t = db.prepare('SELECT * FROM transfers WHERE id = ?').get(ex.transferId);
      if (t) return (t.to_account_id === a.id && t.entry_date <= day ? t.amount_to : 0) - (t.from_account_id === a.id && t.entry_date <= day ? t.amount_from : 0);
    }
    return 0;
  };
  const ensureFunds = (a, outflow, entryDate, ex, body) => {
    if (!a || outflow <= 1e-9 || body.force === true) return;
    for (const day of [entryDate, todayStr()]) {
      const after = accountState(a, day).balance - docEffect(a, day, ex) - (entryDate <= day ? outflow : 0);
      if (after < -0.005) {
        throw new HttpError(409, `На счёте «${a.name}» не хватает денег: на ${day === todayStr() ? 'сегодня' : day} получится ${+after.toFixed(2)} ${a.currency}. Проверьте остаток и начальный остаток счёта`, 'balance');
      }
    }
  };
  const accountMoves = (a) => {
    const moves = [
      ...db.prepare('SELECT * FROM cash_entries WHERE account_id = ?').all(a.id).map((e) => ({
        key: `e${e.id}`, date: e.entry_date, kind: e.kind, number: e.number, amount: e.kind === 'income' ? e.amount : -e.amount,
        text: [e.category, e.counterparty, e.description].filter(Boolean).join(' · ') || (e.kind === 'income' ? 'Приход' : 'Расход') })),
      ...db.prepare('SELECT t.*, f.name AS from_name, o.name AS to_name FROM transfers t JOIN accounts f ON f.id = t.from_account_id JOIN accounts o ON o.id = t.to_account_id WHERE from_account_id = ? OR to_account_id = ?').all(a.id, a.id).map((t) => (
        t.from_account_id === a.id
          ? { key: `t${t.id}`, date: t.entry_date, kind: 'transfer_out', number: t.number, amount: -t.amount_from, text: `Перемещение на «${t.to_name}»` }
          : { key: `t${t.id}`, date: t.entry_date, kind: 'transfer_in', number: t.number, amount: t.amount_to, text: `Перемещение с «${t.from_name}»` })),
    ].sort((x, y) => x.date.localeCompare(y.date) || x.key.localeCompare(y.key));
    let run = a.opening_balance;
    return moves.map((m) => ({ ...m, balance: (run += m.amount) }));
  };
  const accountFields = (body, existing = null) => {
    const name = str(body.name, 'Название счёта');
    const dup = db.prepare('SELECT id, name FROM accounts').all().find((x) => x.id !== existing?.id && x.name.toLowerCase() === name.toLowerCase());
    if (dup) throw new HttpError(409, 'Счёт с таким названием уже есть');
    const currency = String(body.currency ?? existing?.currency ?? 'TJS').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new HttpError(400, 'Валюта указывается тремя буквами, например USD');
    const kind = body.kind === 'cash' ? 'cash' : 'bank';
    const opening = body.opening_balance === '' || body.opening_balance == null ? 0 : Number(body.opening_balance);
    if (!Number.isFinite(opening)) throw new HttpError(400, 'Начальный остаток указан неверно');
    // курс валюты: при создании счёта в новой валюте его нужно указать
    let rate = currency === 'TJS' ? 1 : rateOf(currency);
    if (currency !== 'TJS' && body.rate !== undefined && body.rate !== '') rate = num(body.rate, 'Курс', { positive: true });
    if (rate === null) throw new HttpError(400, `Укажите курс ${currency}: сколько сомони за 1 ${currency}`);
    const openingRate = currency === 'TJS' ? 1
      : body.opening_rate !== undefined && body.opening_rate !== '' ? num(body.opening_rate, 'Курс на начало', { positive: true }) : existing?.opening_rate ?? rate;
    return { name, bank: String(body.bank ?? '').trim(), kind, currency, opening, openingRate, rate, active: body.active === false || body.active === 0 ? 0 : 1 };
  };
  const setRate = (currency, rate) => {
    if (currency === 'TJS') return;
    db.prepare('INSERT INTO exchange_rates (currency, rate, updated_at) VALUES (?, ?, ?) ON CONFLICT(currency) DO UPDATE SET rate = excluded.rate, updated_at = excluded.updated_at').run(currency, rate, todayStr());
  };

  // Перемещение: сумма списания и зачисления, курс (сомони за 1 единицу иностранной валюты) и стоимость в сомони.
  const transferFields = (body) => {
    const from = getAccount(Number(body.from_account_id));
    const to = getAccount(Number(body.to_account_id));
    if (from.id === to.id) throw new HttpError(400, 'Выберите разные счета: откуда и куда');
    const amountFrom = num(body.amount_from, 'Сумма списания', { positive: true });
    const has = (v) => v !== undefined && v !== null && v !== '';
    let amountTo; let rate; let tjs;
    if (from.currency === to.currency) {
      amountTo = amountFrom; rate = 1;
      tjs = from.currency === 'TJS' ? amountFrom : amountFrom * (rateOf(from.currency) ?? from.opening_rate);
    } else if (from.currency === 'TJS' || to.currency === 'TJS') {
      // курс = сомони за 1 единицу иностранной валюты; сумму можно задать либо курсом, либо суммой зачисления
      const buying = from.currency === 'TJS'; // сомони → валюта
      if (has(body.rate)) {
        rate = num(body.rate, 'Курс', { positive: true });
        amountTo = has(body.amount_to) ? num(body.amount_to, 'Сумма зачисления', { positive: true }) : cents(buying ? amountFrom / rate : amountFrom * rate);
      } else if (has(body.amount_to)) {
        amountTo = num(body.amount_to, 'Сумма зачисления', { positive: true });
        rate = buying ? amountFrom / amountTo : amountTo / amountFrom;
      } else throw new HttpError(400, 'Укажите курс или сумму зачисления');
      tjs = buying ? amountFrom : amountTo;
    } else {
      // между двумя иностранными валютами: нужна сумма зачисления, стоимость в сомони по текущему курсу
      amountTo = num(body.amount_to, 'Сумма зачисления', { positive: true });
      rate = amountFrom / amountTo;
      const r = rateOf(from.currency);
      if (r === null) throw new HttpError(400, `Не задан курс ${from.currency}`);
      tjs = amountFrom * r;
    }
    return { from, to, amountFrom, amountTo, rate: +rate.toFixed(6), tjs: cents(tjs), date: date(body.entry_date ?? todayStr(), 'Дата'), responsible: String(body.responsible ?? '').trim(), note: String(body.note ?? '').trim() };
  };
  const nextTransferNumber = () => {
    const max = db.prepare('SELECT number FROM transfers').all().reduce((m, r) => Math.max(m, Number(r.number.split('-')[1]) || 0), 0);
    return `ПРМ-${String(max + 1).padStart(4, '0')}`;
  };
  const transferView = (t) => {
    const f = db.prepare('SELECT name, currency FROM accounts WHERE id = ?').get(t.from_account_id);
    const o = db.prepare('SELECT name, currency FROM accounts WHERE id = ?').get(t.to_account_id);
    return { ...t, from_name: f.name, from_currency: f.currency, to_name: o.name, to_currency: o.currency };
  };

  // ---------- Склад готовой продукции ----------
  // Стоимость готовой продукции по движению: затраты на выпуски + корректировки − себестоимость доставленного
  // (пока заявка не доставлена, товар остаётся в стоимости). Одна и та же цифра на складе и в балансе.
  const finishedValues = (today) => {
    const byProduct = new Map();
    const add = (id, v) => byProduct.set(id ?? null, (byProduct.get(id ?? null) ?? 0) + v);
    for (const r of db.prepare('SELECT r.product_id AS id, COALESCE(SUM(i.cost), 0) AS s FROM production_run_items i JOIN production_runs r ON r.id = i.run_id WHERE r.produced_at <= ? GROUP BY r.product_id').all(today)) add(r.id, r.s);
    for (const a of db.prepare('SELECT product_id, entry_date, quantity, unit_cost FROM stock_adjustments WHERE entry_date <= ?').all(today)) add(a.product_id, a.quantity * (a.unit_cost ?? 0));
    for (const o of db.prepare("SELECT product_id, quantity, unit_cost FROM orders WHERE status = 'delivered' AND delivered_at <= ?").all(today)) add(o.product_id, -o.quantity * (o.unit_cost ?? 0));
    return byProduct;
  };

  // В наличии = выпущено + корректировки − ушло со склада (доставлено); резерв = заявки, которые ещё не ушли.
  const stockRows = () => {
    const uc = unitCosts();
    const values = finishedValues(todayStr());
    return db.prepare('SELECT id, name FROM products ORDER BY name COLLATE NOCASE').all().map((p) => {
      const sum = (sql, ...args) => db.prepare(sql).get(...args).s;
      const produced = sum('SELECT COALESCE(SUM(quantity), 0) AS s FROM production_runs WHERE product_id = ?', p.id);
      const adjusted = sum('SELECT COALESCE(SUM(quantity), 0) AS s FROM stock_adjustments WHERE product_id = ?', p.id);
      const shipped = sum(`SELECT COALESCE(SUM(quantity), 0) AS s FROM orders WHERE product_id = ? AND status = 'delivered'`, p.id);
      const reserved = sum(`SELECT COALESCE(SUM(quantity), 0) AS s FROM orders WHERE product_id = ? AND status IN ('new', 'warehouse')`, p.id);
      const onHand = produced + adjusted - shipped;
      const unit = uc.unitCost(p.id);
      return {
        id: p.id, name: p.name, produced, adjusted, shipped, reserved,
        on_hand: onHand, available: onHand - reserved, unit_cost: unit, value: Math.max(0, values.get(p.id) ?? 0),
      };
    });
  };
  // Доставить можно только то, что есть на складе. Если товар был до начала учёта и его не оприходовали,
  // пользователь подтверждает отгрузку явно (force): тогда разница уйдёт в «Капитал и начальные вложения».
  const ensureStock = (productId, need, body) => {
    if (!productId || need <= 1e-9 || body.force === true) return;
    const row = stockRows().find((r) => r.id === productId);
    if (row && row.on_hand < need - 1e-9) {
      throw new HttpError(409, `Не хватает товара на складе: в наличии ${+row.on_hand.toFixed(3)}, нужно ${+need.toFixed(3)}. Запишите выпуск или сделайте пересчёт остатка`, 'stock');
    }
  };
  const stockMoves = (productId) => {
    const moves = [
      ...db.prepare('SELECT id, quantity, produced_at AS date, note FROM production_runs WHERE product_id = ?').all(productId)
        .map((r) => ({ key: `p${r.id}`, date: r.produced_at ?? r.date, kind: 'production', quantity: r.quantity, text: `Выпуск № ${r.id}${r.note ? ` · ${r.note}` : ''}` })),
      ...db.prepare('SELECT * FROM stock_adjustments WHERE product_id = ?').all(productId)
        .map((a) => ({ key: `a${a.id}`, id: a.id, date: a.entry_date, kind: 'adjustment', quantity: a.quantity, text: `${a.reason}${a.responsible ? ` (${a.responsible})` : ''}` })),
      ...db.prepare(`SELECT id, customer, quantity, shipped_at FROM orders WHERE product_id = ? AND status = 'delivered'`).all(productId)
        .map((o) => ({ key: `o${o.id}`, date: o.shipped_at ?? '0000-00-00', kind: 'shipment', quantity: -o.quantity, text: `Отгрузка по заявке № ${o.id} · ${o.customer}` })),
    ].sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
    let run = 0;
    return moves.map((m) => ({ ...m, balance: (run += m.quantity) }));
  };

  // ---------- Отчёты: ОПиУ, ДДС, Баланс ----------
  // Оплаты заказчиков (приход) погашают дебиторку; закупка сырья идёт в запасы, а не в расходы.
  const RAW_PURCHASE = 'Закупка сырья';
  const ASSET_PURCHASE = 'Покупка основных средств';
  const isCustomerPayment = (e) => e.kind === 'income' && !e.repair_id && (CUSTOMER_PAYMENT.includes(e.category) || (!e.category && e.customer_id));
  const group = (list, key, val) => {
    const m = new Map();
    for (const x of list) m.set(key(x), (m.get(key(x)) ?? 0) + val(x));
    return [...m].map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount);
  };

  // Себестоимость единицы: по выпускам продукта, а если выпусков не было, по составу.
  const unitCosts = () => {
    const runs = db.prepare('SELECT r.product_id, r.quantity, COALESCE((SELECT SUM(cost) FROM production_run_items WHERE run_id = r.id), 0) AS cost FROM production_runs r').all();
    const per = new Map();
    for (const r of runs) {
      if (!r.product_id) continue;
      const a = per.get(r.product_id) ?? { qty: 0, cost: 0 };
      a.qty += r.quantity; a.cost += r.cost;
      per.set(r.product_id, a);
    }
    const unitCost = (productId) => {
      const a = per.get(productId);
      if (a && a.qty > 0) return a.cost / a.qty;
      return productId ? getProduct(productId)?.total_cost ?? 0 : 0;
    };
    return { unitCost, produced: (id) => per.get(id)?.qty ?? 0 };
  };

  const periodFlows = (from, to, uc) => {
    // Выручка и себестоимость признаются при доставке, а не при оформлении заявки
    const orders = db.prepare("SELECT * FROM orders WHERE status = 'delivered' AND delivered_at BETWEEN ? AND ?").all(from, to);
    const entries = db.prepare('SELECT * FROM cash_entries WHERE entry_date BETWEEN ? AND ?').all(from, to);
    const assets = db.prepare('SELECT * FROM fixed_assets').all();
    // Сервис: выручка признаётся, когда заявка завершена (работы и запчасти по накладной). Оплаты по заявкам идут отдельно.
    const repairs = db.prepare("SELECT id FROM repairs WHERE status IN ('closed', 'issued') AND closed_at BETWEEN ? AND ?").all(from, to);
    const repairLines = repairs.length ? db.prepare(`SELECT kind, quantity, price FROM repair_items WHERE stage <> 'parts_pending' AND repair_id IN (${repairs.map((r) => r.id).join(',')})`).all() : [];
    const serviceWorks = repairLines.filter((l) => l.kind === 'work').reduce((t, l) => t + cents(l.quantity * l.price), 0);
    const serviceParts = repairLines.filter((l) => l.kind === 'part').reduce((t, l) => t + cents(l.quantity * l.price), 0);
    const repairPayments = entries.filter((e) => e.kind === 'income' && e.repair_id).reduce((t, e) => t + e.amount_tjs, 0);
    const revenue = orders.reduce((t, o) => t + cents(o.quantity * o.price), 0) + serviceWorks + serviceParts;
    const cogs = orders.reduce((t, o) => t + o.quantity * (o.unit_cost ?? uc.unitCost(o.product_id)), 0);
    const customerPayments = entries.filter(isCustomerPayment).reduce((t, e) => t + e.amount_tjs, 0);
    const otherIncome = group(entries.filter((e) => e.kind === 'income' && !isCustomerPayment(e) && !e.repair_id), (e) => e.category || 'Прочий приход', (e) => e.amount_tjs);
    const expenses = entries.filter((e) => e.kind === 'expense');
    const purchases = expenses.filter((e) => e.category === RAW_PURCHASE).reduce((t, e) => t + e.amount_tjs, 0);
    const assetPurchases = expenses.filter((e) => e.category === ASSET_PURCHASE).reduce((t, e) => t + e.amount_tjs, 0);
    const cashOpex = group(expenses.filter((e) => e.category !== RAW_PURCHASE && e.category !== ASSET_PURCHASE), (e) => e.category || 'Без статьи', (e) => e.amount_tjs);
    // неденежные расходы: амортизация и списание выбывших ОС
    const depreciation = assets.reduce((t, a) => t + periodDep(a, from, to), 0);
    const writeOff = assets.reduce((t, a) => t + disposalLoss(a, from, to), 0);
    // корректировки склада готовой продукции по себестоимости: недостача и брак уменьшают прибыль, излишек увеличивает
    const invAdj = db.prepare('SELECT quantity, unit_cost FROM stock_adjustments WHERE entry_date BETWEEN ? AND ?').all(from, to)
      .reduce((t, a) => t + a.quantity * (a.unit_cost ?? 0), 0);
    const opex = [...cashOpex, ...(depreciation ? [{ name: 'Амортизация основных средств', amount: depreciation, noncash: true }] : []), ...(writeOff ? [{ name: 'Списание основных средств', amount: writeOff, noncash: true }] : []),
      ...(invAdj < -0.005 ? [{ name: 'Недостача и брак готовой продукции', amount: -invAdj, noncash: true }] : [])];
    if (invAdj > 0.005) otherIncome.push({ name: 'Излишки готовой продукции', amount: invAdj, noncash: true });
    const opexTotal = opex.reduce((t, l) => t + l.amount, 0);
    const otherTotal = otherIncome.reduce((t, l) => t + l.amount, 0);
    const gross = revenue - cogs;
    const operating = gross - opexTotal;
    return { repairs, serviceWorks, serviceParts, repairPayments, orders, entries, revenue, cogs, gross, opex, opexTotal, operating, otherIncome, otherTotal, net: operating + otherTotal, customerPayments, purchases, assetPurchases, depreciation, writeOff, invAdj };
  };

  const buildReports = (from, to) => {
    const today = todayStr();
    const uc = unitCosts();
    const f = periodFlows(from, to, uc);

    // ОПиУ
    const pnl = {
      revenue: f.revenue, cogs: f.cogs, gross: f.gross, gross_margin: f.revenue ? f.gross / f.revenue : 0,
      opex: f.opex, opex_total: f.opexTotal, operating: f.operating,
      other_income: f.otherIncome, other_total: f.otherTotal, net: f.net, net_margin: f.revenue ? f.net / f.revenue : 0,
      orders: f.orders.length + f.repairs.length,
      revenue_by_product: [
        ...(f.serviceWorks ? [{ name: 'Ремонт: работы', amount: f.serviceWorks }] : []),
        ...(f.serviceParts ? [{ name: 'Ремонт: запчасти', amount: f.serviceParts }] : []),
        ...group(f.orders, (o) => o.product_name, (o) => o.quantity * o.price)],
    };

    // ДДС
    // по каждому счёту: остаток на начало (в сомони по курсам операций), приход, расход, перемещения, остаток на конец
    const allAccounts = db.prepare('SELECT * FROM accounts ORDER BY id').all();
    // деньги на счетах по текущему курсу; курсовая разница = текущая стоимость минус учётная (по курсам операций)
    const states = allAccounts.map((a) => ({ a, st: accountState(a, today) }));
    const cash = states.reduce((t, { st }) => t + st.value, 0);
    const fx = states.reduce((t, { st }) => t + st.fx, 0);
    const dayBefore = addDays(from, -1);
    const byAccount = allAccounts.map((a) => {
      const pre = flows(a, '0000-01-01', dayBefore);
      const cur = flows(a, from, to);
      const opening = a.opening_balance * a.opening_rate + pre.inc_tjs - pre.exp_tjs + pre.t_in_tjs - pre.t_out_tjs;
      const transfers = cur.t_in_tjs - cur.t_out_tjs;
      const balanceEnd = a.opening_balance + pre.inc - pre.exp + pre.t_in - pre.t_out + cur.inc - cur.exp + cur.t_in - cur.t_out;
      return { id: a.id, label: a.name, currency: a.currency, opening, income: cur.inc_tjs, expense: cur.exp_tjs, transfers, closing: opening + cur.inc_tjs - cur.exp_tjs + transfers, balance: balanceEnd };
    }).filter((m) => Math.abs(m.opening) > 0.005 || m.income || m.expense || Math.abs(m.transfers) > 0.005 || Math.abs(m.balance) > 0.005);
    const opening = byAccount.reduce((t, m) => t + m.opening, 0);
    const inflows = [
      ...(f.repairPayments ? [{ name: 'Оплаты клиентов за ремонт', amount: f.repairPayments }] : []),
      ...(f.customerPayments ? [{ name: 'Оплаты от заказчиков', amount: f.customerPayments }] : []),
      ...f.otherIncome.filter((l) => !l.noncash),
    ];
    const outflows = [
      ...(f.purchases ? [{ name: RAW_PURCHASE, amount: f.purchases }] : []),
      ...(f.assetPurchases ? [{ name: ASSET_PURCHASE, amount: f.assetPurchases }] : []),
      ...f.opex.filter((l) => !l.noncash),
    ];
    const inTotal = inflows.reduce((t, l) => t + l.amount, 0);
    const outTotal = outflows.reduce((t, l) => t + l.amount, 0);
    // Сверка прибыли с денежным потоком (косвенный метод): прибыль − рост дебиторки − рост запасов.
    const deltaReceivable = f.revenue - f.customerPayments - f.repairPayments;
    const deltaInventory = f.purchases - f.cogs;
    const noncash = f.depreciation + f.writeOff - f.invAdj; // неденежные: амортизация, списания, недостача (излишек вычитается)
    const operatingCash = f.net + noncash - deltaReceivable - deltaInventory;
    const cashflow = {
      opening, inflows, in_total: inTotal, outflows, out_total: outTotal, net_flow: inTotal - outTotal, closing: opening + inTotal - outTotal,
      by_account: byAccount, fx_revaluation: to >= today ? fx : null, closing_current: to >= today ? opening + inTotal - outTotal + fx : null,
      reconciliation: { net_profit: f.net, noncash, delta_receivable: deltaReceivable, delta_inventory: deltaInventory, operating_cash: operatingCash, asset_purchases: f.assetPurchases, diff: +(operatingCash - f.assetPurchases - (inTotal - outTotal)).toFixed(6) },
    };

    // Баланс на сегодня: деньги, дебиторка, запасы и основные средства; капитал замыкает остатки на начало учёта.
    const all = periodFlows('0000-01-01', today, uc);
    const cashByAccount = states.filter(({ st }) => Math.abs(st.balance) > 0.005)
      .map(({ a, st }) => ({ id: a.id, label: a.name, currency: a.currency, balance: st.balance, rate: st.rate, amount: st.value }));
    // Дебиторка = остатки долга по заявкам; аванс = оплаты заказчиков, не распределённые по действующим заявкам.
    const delivered = db.prepare("SELECT * FROM orders WHERE status = 'delivered' AND delivered_at <= ?").all(today).map(orderView);
    const receivableOrders = delivered.reduce((t, o) => t + o.debt, 0);
    const allocatedDelivered = db.prepare("SELECT COALESCE(SUM(a.amount), 0) AS s FROM cash_allocations a JOIN orders o ON o.id = a.order_id WHERE o.status = 'delivered' AND o.delivered_at <= ?").get(today).s;
    // деньги, полученные вперёд (за ещё не доставленное или сверх заявок), пока не выручка: это аванс заказчика
    const advancesOrders = Math.max(0, all.customerPayments - allocatedDelivered);
    const rawStock = db.prepare('SELECT quantity, price FROM materials').all().reduce((t, m) => t + m.quantity * m.price, 0);
    const rawReval = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM material_revaluations WHERE entry_date <= ?').get(today).s;
    const sold = new Map();
    for (const o of all.orders) sold.set(o.product_id, (sold.get(o.product_id) ?? 0) + o.quantity);
    // Готовая продукция по движению: по каждому продукту отдельно (минус одного продукта не гасит остаток другого).
    const finished = [...finishedValues(today).values()].reduce((t, v) => t + Math.max(0, v), 0);
    const live = db.prepare('SELECT * FROM fixed_assets').all().filter((a) => a.purchase_date <= today && !(a.disposed_at && a.disposed_at <= today));
    const fixedCost = live.reduce((t, a) => t + a.cost, 0);
    const fixedDep = live.reduce((t, a) => t + accumulatedAt(a, today), 0);
    const fixedAssets = fixedCost - fixedDep;
    // Сервис: долг клиента по завершённой заявке — дебиторка; оплата вперёд (заявка ещё не завершена) — аванс.
    let repairReceivable = 0; let repairAdvances = 0;
    for (const r of db.prepare('SELECT id, status, closed_at FROM repairs').all()) {
      const paidR = db.prepare("SELECT COALESCE(SUM(amount_tjs), 0) AS s FROM cash_entries WHERE repair_id = ? AND kind = 'income' AND entry_date <= ?").get(r.id, today).s;
      const done = ['closed', 'issued'].includes(r.status) && r.closed_at <= today;
      const earned = done ? db.prepare("SELECT COALESCE(SUM(quantity * price), 0) AS s FROM repair_items WHERE repair_id = ? AND stage <> 'parts_pending'").get(r.id).s : 0;
      const diff = cents(paidR - earned);
      if (diff > 0) repairAdvances += diff; else repairReceivable -= diff;
    }
    const receivable = receivableOrders + repairReceivable;
    const advances = advancesOrders + repairAdvances;
    const assetsTotal = cash + receivable + rawStock + finished + fixedAssets;
    const retained = all.net;
    const balance = {
      as_of: today,
      cash, cash_by_account: cashByAccount, fx_total: fx, raw_revaluation: rawReval, receivable, raw_stock: rawStock, finished_stock: finished, fixed_assets: fixedAssets, fixed_assets_cost: fixedCost, fixed_assets_dep: fixedDep, assets_total: assetsTotal,
      advances, liabilities_total: advances,
      retained_earnings: retained, capital: assetsTotal - advances - retained - fx - rawReval,
      equity_total: assetsTotal - advances,
    };
    return {
      period: { from, to, today },
      pnl, cashflow, balance,
      links: {
        cash_closing: cashflow.closing, cash_on_balance: cash,
        cash_matches: to >= today ? Math.abs(cashflow.closing + fx - cash) < 0.005 : null,
        period_profit: f.net, retained_earnings: retained,
      },
    };
  };

  const insertCash = (kind, f) => Number(db.prepare(`INSERT INTO cash_entries (kind, number, entry_date, category, description, counterparty, customer_id, responsible, method, account_id, rate, amount, amount_tjs)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(kind, nextCashNumber(kind), f.entry_date, f.category, f.description, f.counterparty, f.customer_id, f.responsible, f.method, f.account_id, f.rate, f.amount, f.amount_tjs).lastInsertRowid);

  const saveIngredients = (productId, list) => {
    if (!Array.isArray(list)) throw new HttpError(400, 'Состав продукта указан неверно');
    const seen = new Set();
    const ins = db.prepare('INSERT INTO product_materials (product_id, material_id, amount, unit) VALUES (?, ?, ?, ?)');
    for (const it of list) {
      const materialId = Number(it.material_id);
      const m = db.prepare('SELECT * FROM materials WHERE id = ?').get(materialId);
      if (!m) throw new HttpError(400, 'Выбранное сырьё не найдено');
      if (seen.has(materialId)) throw new HttpError(400, `Сырьё «${m.name}» добавлено дважды`);
      seen.add(materialId);
      const u = unit(it.unit);
      if (UNITS[u].family !== UNITS[m.unit].family) {
        throw new HttpError(400, `Для «${m.name}» нельзя использовать единицу «${UNITS[u].label}»`);
      }
      ins.run(productId, materialId, num(it.amount, 'Количество', { positive: true }), u);
    }
  };

  const tx = (fn) => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const unique = (e, what) => {
    if (/UNIQUE/.test(String(e.message))) throw new HttpError(409, `${what} с таким названием уже существует`);
    throw e;
  };

  const routes = [
    ['GET', /^\/api\/units$/, () => Object.entries(UNITS).map(([key, u]) => ({ key, label: u.label, family: u.family }))],

    ['GET', /^\/api\/materials$/, () => db.prepare('SELECT * FROM materials ORDER BY name COLLATE NOCASE').all().map(withUsed)],
    ['POST', /^\/api\/materials$/, (_, body) => {
      try {
        const initial = num(body.initial_quantity, 'Первоначальное количество');
        const r = db.prepare('INSERT INTO materials (name, unit, initial_quantity, quantity, price) VALUES (?, ?, ?, ?, ?)')
          .run(str(body.name, 'Название'), unit(body.unit), initial, initial, num(body.price, 'Цена'));
        return new Reply(201, withUsed(db.prepare('SELECT * FROM materials WHERE id = ?').get(r.lastInsertRowid)));
      } catch (e) { unique(e, 'Сырьё'); }
    }],
    ['PUT', /^\/api\/materials\/(\d+)$/, ([id], body) => {
      const m = db.prepare('SELECT * FROM materials WHERE id = ?').get(id);
      if (!m) throw new HttpError(404, 'Сырьё не найдено');
      // Изменение первоначального количества сдвигает остаток на ту же величину: израсходованное не меняется.
      const initial = num(body.initial_quantity, 'Первоначальное количество');
      const used = m.initial_quantity - m.quantity;
      const remaining = initial - used;
      if (remaining < -1e-9) {
        throw new HttpError(400, `Первоначальное количество не может быть меньше уже израсходованного (${+used.toFixed(3)} ${UNITS[m.unit].label})`);
      }
      const price = num(body.price, 'Цена');
      try {
        db.prepare('UPDATE materials SET name = ?, unit = ?, initial_quantity = ?, quantity = ?, price = ? WHERE id = ?')
          .run(str(body.name, 'Название'), unit(body.unit), initial, Math.max(0, remaining), price, id);
      } catch (e) { unique(e, 'Сырьё'); }
      // Изменилась цена: остаток сырья переоценивается. Разница не прибыль и не расход, её видно в балансе
      // отдельной строкой «Переоценка сырья», чтобы остатки на начало учёта не «плыли».
      if (Math.abs(price - m.price) > 1e-12 && m.quantity > 0) {
        db.prepare('INSERT INTO material_revaluations (material_id, entry_date, amount) VALUES (?, ?, ?)').run(m.id, todayStr(), (price - m.price) * m.quantity);
      }
      return withUsed(db.prepare('SELECT * FROM materials WHERE id = ?').get(id));
    }],
    ['DELETE', /^\/api\/materials\/(\d+)$/, ([id]) => {
      const used = db.prepare(`SELECT p.name FROM product_materials pm JOIN products p ON p.id = pm.product_id WHERE pm.material_id = ?`).all(id);
      if (used.length) throw new HttpError(409, `Нельзя удалить: сырьё используется в продуктах (${used.map((u) => u.name).join(', ')})`);
      db.prepare('DELETE FROM materials WHERE id = ?').run(id);
      return new Reply(204, null);
    }],

    ['GET', /^\/api\/products$/, () => db.prepare('SELECT id FROM products ORDER BY name COLLATE NOCASE').all().map((r) => getProduct(r.id))],
    ['GET', /^\/api\/products\/(\d+)$/, ([id]) => getProduct(id) ?? (() => { throw new HttpError(404, 'Продукт не найден'); })()],
    ['POST', /^\/api\/products$/, (_, body) => tx(() => {
      try {
        const r = db.prepare('INSERT INTO products (name, description) VALUES (?, ?)').run(str(body.name, 'Название'), String(body.description ?? '').trim());
        saveIngredients(r.lastInsertRowid, body.ingredients ?? []);
        return new Reply(201, getProduct(r.lastInsertRowid));
      } catch (e) { unique(e, 'Продукт'); }
    })],
    ['PUT', /^\/api\/products\/(\d+)$/, ([id], body) => tx(() => {
      if (!db.prepare('SELECT 1 FROM products WHERE id = ?').get(id)) throw new HttpError(404, 'Продукт не найден');
      try {
        db.prepare('UPDATE products SET name = ?, description = ? WHERE id = ?').run(str(body.name, 'Название'), String(body.description ?? '').trim(), id);
        db.prepare('DELETE FROM product_materials WHERE product_id = ?').run(id);
        saveIngredients(Number(id), body.ingredients ?? []);
      } catch (e) { unique(e, 'Продукт'); }
      return getProduct(id);
    })],
    ['DELETE', /^\/api\/products\/(\d+)$/, ([id]) => {
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
      return new Reply(204, null);
    }],

    ['GET', /^\/api\/production$/, () => db.prepare('SELECT id FROM production_runs ORDER BY produced_at DESC, id DESC').all().map((r) => getRun(r.id))],
    ['GET', /^\/api\/production\/(\d+)$/, ([id]) => getRun(id) ?? (() => { throw new HttpError(404, 'Запись не найдена'); })()],
    ['POST', /^\/api\/production$/, (_, body) => tx(() => {
      const product = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(body.product_id));
      if (!product) throw new HttpError(400, 'Выберите продукт');
      const quantity = num(body.quantity, 'Количество', { positive: true });
      const producedAt = body.produced_at ? String(body.produced_at) : todayStr();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(producedAt) || Number.isNaN(Date.parse(producedAt))) {
        throw new HttpError(400, 'Дата указана неверно');
      }
      // Если расход не передан, берём состав продукта на 1 единицу и умножаем на количество.
      const list = Array.isArray(body.items)
        ? body.items
        : db.prepare('SELECT material_id, amount, unit FROM product_materials WHERE product_id = ?').all(product.id)
          .map((i) => ({ ...i, amount: i.amount * quantity }));
      if (!list.length) throw new HttpError(400, 'Укажите, какое сырьё использовано');

      const run = db.prepare('INSERT INTO production_runs (product_id, product_name, quantity, produced_at, note) VALUES (?, ?, ?, ?, ?)')
        .run(product.id, product.name, quantity, producedAt, String(body.note ?? '').trim());
      const seen = new Set();
      for (const it of list) {
        const m = db.prepare('SELECT * FROM materials WHERE id = ?').get(Number(it.material_id));
        if (!m) throw new HttpError(400, 'Выбранное сырьё не найдено');
        if (seen.has(m.id)) throw new HttpError(400, `Сырьё «${m.name}» добавлено дважды`);
        seen.add(m.id);
        const u = unit(it.unit);
        const used = convert(num(it.amount, 'Количество', { positive: true }), u, m.unit);
        if (used === null) throw new HttpError(400, `Для «${m.name}» нельзя использовать единицу «${UNITS[u].label}»`);
        if (used > m.quantity + 1e-9) {
          throw new HttpError(400, `Не хватает сырья «${m.name}»: нужно ${+used.toFixed(3)} ${UNITS[m.unit].label}, на складе ${+m.quantity.toFixed(3)} ${UNITS[m.unit].label}`);
        }
        db.prepare('UPDATE materials SET quantity = MAX(0, quantity - ?) WHERE id = ?').run(used, m.id);
        db.prepare(`INSERT INTO production_run_items (run_id, material_id, material_name, amount, unit, material_unit, price, cost)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(run.lastInsertRowid, m.id, m.name, Number(it.amount), u, m.unit, m.price, lineCost(Number(it.amount), u, m.unit, m.price));
      }
      return new Reply(201, getRun(run.lastInsertRowid));
    })],
    ['DELETE', /^\/api\/production\/(\d+)$/, ([id]) => tx(() => {
      // Отмена выпуска возвращает сырьё на склад. Если после него уже отгружали этот продукт, отменять нельзя:
      // себестоимость проданного рассчитана с учётом этого выпуска, а остаток изменится задним числом.
      const run = db.prepare('SELECT product_id, product_name, produced_at, quantity FROM production_runs WHERE id = ?').get(id);
      // продукт удалён из справочника: выпуск можно отменить, только если по нему не было продаж и корректировок склада
      if (run && !run.product_id && (db.prepare("SELECT 1 FROM orders WHERE product_id IS NULL AND product_name = ? AND status = 'delivered'").get(run.product_name)
        || db.prepare('SELECT 1 FROM stock_adjustments WHERE product_id IS NULL AND product_name = ?').get(run.product_name))) {
        throw new HttpError(409, 'Нельзя отменить выпуск: продукт удалён из справочника, а продажи или корректировки по нему остались в учёте');
      }
      if (run?.product_id && db.prepare("SELECT 1 FROM orders WHERE product_id = ? AND status = 'delivered' AND COALESCE(shipped_at, sold_at) >= ?").get(run.product_id, run.produced_at)) {
        throw new HttpError(409, 'Нельзя отменить выпуск: после него уже отгружали этот продукт. Сделайте пересчёт остатка на складе готовой продукции');
      }
      // после отмены остаток и стоимость продукта на складе не должны уйти в минус: товар из выпуска уже мог быть продан или списан
      if (run?.product_id) {
        const stock = stockRows().find((r) => r.id === run.product_id);
        const runCost = db.prepare('SELECT COALESCE(SUM(cost), 0) AS s FROM production_run_items WHERE run_id = ?').get(id).s;
        if (stock && (stock.on_hand - run.quantity < -1e-9 || (finishedValues(todayStr()).get(run.product_id) ?? 0) - runCost < -0.005)) {
          throw new HttpError(409, 'Нельзя отменить выпуск: товар из него уже отгружен или списан. Сделайте пересчёт остатка на складе готовой продукции');
        }
      }
      for (const it of db.prepare('SELECT * FROM production_run_items WHERE run_id = ?').all(id)) {
        const m = it.material_id && db.prepare('SELECT * FROM materials WHERE id = ?').get(it.material_id);
        const back = m ? convert(it.amount, it.unit, m.unit) : null;
        if (back !== null) {
          db.prepare('UPDATE materials SET quantity = quantity + ? WHERE id = ?').run(back, m.id);
          // сырьё вернулось по сегодняшней цене, а затраты выпуска были по цене на тот день: разница в «Переоценку сырья»
          const diff = back * m.price - it.cost;
          if (Math.abs(diff) > 1e-9) db.prepare('INSERT INTO material_revaluations (material_id, entry_date, amount) VALUES (?, ?, ?)').run(m.id, todayStr(), diff);
        }
      }
      db.prepare('DELETE FROM production_runs WHERE id = ?').run(id);
      return new Reply(204, null);
    })],

    ['GET', /^\/api\/orders\/statuses$/, () => Object.entries(ORDER_STATUSES).map(([key, label]) => ({ key, label }))],
    ['GET', /^\/api\/orders$/, () => db.prepare('SELECT * FROM orders ORDER BY id DESC').all().map(orderView)],
    ['GET', /^\/api\/orders\/(\d+)$/, ([id]) => {
      const r = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
      if (!r) throw new HttpError(404, 'Продажа не найдена');
      return {
        ...orderView(r),
        payments: db.prepare(`SELECT a.amount, c.id AS cash_id, c.number, c.entry_date, COALESCE(ac.name, c.method) AS method, c.responsible FROM cash_allocations a JOIN cash_entries c ON c.id = a.cash_id LEFT JOIN accounts ac ON ac.id = c.account_id WHERE a.order_id = ? ORDER BY c.entry_date, c.id`).all(r.id),
      };
    }],
    ['POST', /^\/api\/orders$/, (_, body) => tx(() => {
      const f = orderFields(body);
      if (SHIPPED.includes(f.status)) ensureStock(f.product.id, f.quantity, body);
      // дата доставки есть только у доставленной заявки; при внесении задним числом это дата заявки
      const deliveredAt = f.status === 'delivered' ? f.delivered_at ?? f.sold_at : null;
      const shippedAt = SHIPPED.includes(f.status) ? deliveredAt ?? f.sold_at : null; // со склада ушла, когда доставлена
      const unitCost = f.status === 'delivered' ? unitCostAt(db, f.product.id, deliveredAt) : null; // себестоимость фиксируется при доставке
      const r = db.prepare(`INSERT INTO orders (product_id, product_name, customer_id, customer, quantity, price, manager, status, sold_at, delivered_at, shipped_at, unit_cost, grace_days, note)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(f.product.id, f.product.name, f.customer.id, f.customer.name, f.quantity, f.price, f.manager, f.status, f.sold_at, deliveredAt, shippedAt, unitCost, f.grace_days, f.note);
      applyAdvances(f.customer.id);
      return new Reply(201, orderView(db.prepare('SELECT * FROM orders WHERE id = ?').get(r.lastInsertRowid)));
    })],
    ['PUT', /^\/api\/orders\/(\d+)$/, ([id], body) => tx(() => {
      const old = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
      if (!old) throw new HttpError(404, 'Продажа не найдена');
      const f = orderFields(body);
      // по заявке уже есть оплаты: нельзя перекинуть их другому заказчику или оставить без покрытия
      const allocated = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM cash_allocations WHERE order_id = ?').get(id).s;
      if (allocated > 0) {
        if (f.customer.id !== old.customer_id) throw new HttpError(409, 'Нельзя сменить заказчика: по заявке есть оплаты. Сначала измените ордер оплаты в кассе');
        if (cents(f.quantity * f.price) < allocated - 0.005) throw new HttpError(409, `Сумма заявки не может быть меньше уже оплаченной (${allocated}). Сначала измените ордер оплаты в кассе`);
      }
      if (SHIPPED.includes(f.status)) ensureStock(f.product.id, f.quantity - (SHIPPED.includes(old.status) && old.product_id === f.product.id ? old.quantity : 0), body);
      const deliveredAt = f.status === 'delivered' ? f.delivered_at ?? old.delivered_at ?? todayStr() : null;
      const shippedAt = SHIPPED.includes(f.status) ? old.shipped_at ?? deliveredAt ?? todayStr() : null;
      // себестоимость остаётся прежней, пока заявка доставлена и продукт тот же; пересчитывается при новой доставке или смене продукта
      const keepCost = f.status === 'delivered' && old.status === 'delivered' && old.unit_cost !== null && old.product_id === f.product.id;
      const unitCost = f.status !== 'delivered' ? null : keepCost ? old.unit_cost : unitCostAt(db, f.product.id, deliveredAt);
      db.prepare(`UPDATE orders SET product_id = ?, product_name = ?, customer_id = ?, customer = ?, quantity = ?, price = ?, manager = ?, status = ?,
                  sold_at = ?, delivered_at = ?, shipped_at = ?, unit_cost = ?, grace_days = ?, note = ? WHERE id = ?`)
        .run(f.product.id, f.product.name, f.customer.id, f.customer.name, f.quantity, f.price, f.manager, f.status, f.sold_at, deliveredAt, shippedAt, unitCost, f.grace_days, f.note, id);
      if (f.status === 'cancelled') db.prepare('DELETE FROM cash_allocations WHERE order_id = ?').run(id); // оплата отменённой заявки становится авансом
      applyAdvances(f.customer.id);
      return orderView(db.prepare('SELECT * FROM orders WHERE id = ?').get(id));
    })],
    ['PUT', /^\/api\/orders\/(\d+)\/status$/, ([id], body) => tx(() => {
      if (!ORDER_STATUSES[body.status]) throw new HttpError(400, 'Неизвестный статус');
      const old = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
      if (!old) throw new HttpError(404, 'Продажа не найдена');
      if (SHIPPED.includes(body.status) && !SHIPPED.includes(old.status)) ensureStock(old.product_id, old.quantity, body);
      const deliveredAt = body.status === 'delivered' ? old.delivered_at ?? todayStr() : null;
      const shippedAt = SHIPPED.includes(body.status) ? old.shipped_at ?? deliveredAt ?? todayStr() : null;
      const unitCost = body.status !== 'delivered' ? null : old.status === 'delivered' && old.unit_cost !== null ? old.unit_cost : unitCostAt(db, old.product_id, deliveredAt);
      db.prepare('UPDATE orders SET status = ?, delivered_at = ?, shipped_at = ?, unit_cost = ? WHERE id = ?').run(body.status, deliveredAt, shippedAt, unitCost, id);
      if (body.status === 'cancelled') db.prepare('DELETE FROM cash_allocations WHERE order_id = ?').run(id); // оплата отменённой заявки становится авансом
      applyAdvances(old.customer_id);
      return orderView(db.prepare('SELECT * FROM orders WHERE id = ?').get(id));
    })],
    ['DELETE', /^\/api\/orders\/(\d+)$/, ([id]) => {
      if (db.prepare('SELECT 1 FROM cash_allocations WHERE order_id = ?').get(id)) throw new HttpError(409, 'Нельзя удалить: по заявке есть оплаты в кассе. Отмените заявку или измените ордер оплаты');
      db.prepare('DELETE FROM orders WHERE id = ?').run(id);
      return new Reply(204, null);
    }],

    ['GET', /^\/api\/customers$/, () => db.prepare('SELECT * FROM customers ORDER BY name COLLATE NOCASE').all()],
    ['POST', /^\/api\/customers$/, (_, body) => tx(() => {
      const f = customerFields(body);
      assertCustomerNameFree(f.name, null);
      const r = db.prepare('INSERT INTO customers (name, contact_person, phone, address, manager, note) VALUES (?, ?, ?, ?, ?, ?)')
        .run(f.name, f.contact_person, f.phone, f.address, f.manager, f.note);
      return new Reply(201, db.prepare('SELECT * FROM customers WHERE id = ?').get(r.lastInsertRowid));
    })],
    ['PUT', /^\/api\/customers\/(\d+)$/, ([id], body) => tx(() => {
      if (!db.prepare('SELECT 1 FROM customers WHERE id = ?').get(id)) throw new HttpError(404, 'Заказчик не найден');
      const f = customerFields(body);
      assertCustomerNameFree(f.name, Number(id));
      db.prepare('UPDATE customers SET name = ?, contact_person = ?, phone = ?, address = ?, manager = ?, note = ? WHERE id = ?')
        .run(f.name, f.contact_person, f.phone, f.address, f.manager, f.note, id);
      db.prepare('UPDATE orders SET customer = ? WHERE customer_id = ?').run(f.name, id); // название меняется и в продажах
      return db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    })],
    ['DELETE', /^\/api\/customers\/(\d+)$/, ([id]) => {
      const n = db.prepare('SELECT COUNT(*) AS n FROM orders WHERE customer_id = ?').get(id).n;
      if (n) throw new HttpError(409, `Нельзя удалить: у заказчика есть продажи (${n})`);
      db.prepare('DELETE FROM customers WHERE id = ?').run(id);
      return new Reply(204, null);
    }],

    ['GET', /^\/api\/demo$/, () => demoState(db)],
    ['POST', /^\/api\/demo$/, () => tx(() => {
      if (demoState(db).loaded) throw new HttpError(409, 'Демо-данные уже добавлены');
      return new Reply(201, loadDemo(db));
    })],
    ['DELETE', /^\/api\/demo$/, () => tx(() => ({ removed: clearDemo(db) }))],

    // Статьи: стандартные + все, которые когда-либо вводились в ордерах (новая статья появляется в списке сама).
    // Период по умолчанию: с начала текущего месяца по сегодня.
    ['GET', /^\/api\/reports$/, (_, __, q) => {
      const to = date(q.get('to') || todayStr(), 'По дату');
      const from = date(q.get('from') || `${to.slice(0, 7)}-01`, 'С даты');
      if (from > to) throw new HttpError(400, 'Дата начала позже даты окончания');
      return buildReports(from, to);
    }],
    // Банки и счета
    ['GET', /^\/api\/accounts$/, () => db.prepare('SELECT * FROM accounts ORDER BY active DESC, id').all().map(accountView)],
    ['GET', /^\/api\/accounts\/(\d+)$/, ([id]) => { const a = getAccount(id); return { ...accountView(a), moves: accountMoves(a) }; }],
    ['POST', /^\/api\/accounts$/, (_, body) => tx(() => {
      const f = accountFields(body);
      setRate(f.currency, f.rate);
      const r = db.prepare('INSERT INTO accounts (name, bank, kind, currency, opening_balance, opening_rate, active) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(f.name, f.bank, f.kind, f.currency, f.opening, f.openingRate, f.active);
      return new Reply(201, accountView(getAccount(r.lastInsertRowid)));
    })],
    ['PUT', /^\/api\/accounts\/(\d+)$/, ([id], body) => tx(() => {
      const a = getAccount(id);
      const f = accountFields(body, a);
      const used = accountView(a).has_ops;
      if (used && f.currency !== a.currency) throw new HttpError(409, 'Нельзя сменить валюту счёта, по которому уже есть операции');
      if (used && f.opening !== a.opening_balance) { /* начальный остаток можно править: он входит в баланс */ }
      setRate(f.currency, f.rate);
      db.prepare('UPDATE accounts SET name = ?, bank = ?, kind = ?, currency = ?, opening_balance = ?, opening_rate = ?, active = ? WHERE id = ?')
        .run(f.name, f.bank, f.kind, f.currency, f.opening, f.openingRate, f.active, id);
      return accountView(getAccount(id));
    })],
    ['DELETE', /^\/api\/accounts\/(\d+)$/, ([id]) => {
      const a = getAccount(id);
      if (accountView(a).has_ops) throw new HttpError(409, 'Нельзя удалить: по счёту есть операции. Можно закрыть счёт (он останется в истории, но пропадёт из списков)');
      db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
      return new Reply(204, null);
    }],
    // Курсы валют: сколько сомони за 1 единицу валюты
    ['GET', /^\/api\/rates$/, () => db.prepare('SELECT currency, rate, updated_at FROM exchange_rates ORDER BY currency').all()],
    ['PUT', /^\/api\/rates\/([A-Za-z]{3})$/, ([cur], body) => {
      const c = cur.toUpperCase();
      if (c === 'TJS') throw new HttpError(400, 'Сомони — основная валюта, её курс всегда 1');
      setRate(c, num(body.rate, 'Курс', { positive: true }));
      return db.prepare('SELECT currency, rate, updated_at FROM exchange_rates WHERE currency = ?').get(c);
    }],
    // Перемещения между счетами
    ['GET', /^\/api\/transfers$/, () => db.prepare('SELECT * FROM transfers ORDER BY entry_date DESC, id DESC').all().map(transferView)],
    ['POST', /^\/api\/transfers$/, (_, body) => tx(() => {
      const t = transferFields(body);
      if (!t.from.active || !t.to.active) throw new HttpError(400, 'Один из счетов закрыт');
      ensureFunds(t.from, t.amountFrom, t.date, null, body);
      const r = db.prepare('INSERT INTO transfers (number, entry_date, from_account_id, to_account_id, amount_from, amount_to, rate, tjs_value, responsible, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(nextTransferNumber(), t.date, t.from.id, t.to.id, t.amountFrom, t.amountTo, t.rate, t.tjs, t.responsible, t.note);
      return new Reply(201, transferView(db.prepare('SELECT * FROM transfers WHERE id = ?').get(r.lastInsertRowid)));
    })],
    ['PUT', /^\/api\/transfers\/(\d+)$/, ([id], body) => tx(() => {
      if (!db.prepare('SELECT 1 FROM transfers WHERE id = ?').get(id)) throw new HttpError(404, 'Перемещение не найдено');
      const t = transferFields(body);
      ensureFunds(t.from, t.amountFrom, t.date, { transferId: Number(id) }, body);
      db.prepare('UPDATE transfers SET entry_date = ?, from_account_id = ?, to_account_id = ?, amount_from = ?, amount_to = ?, rate = ?, tjs_value = ?, responsible = ?, note = ? WHERE id = ?')
        .run(t.date, t.from.id, t.to.id, t.amountFrom, t.amountTo, t.rate, t.tjs, t.responsible, t.note, id);
      return transferView(db.prepare('SELECT * FROM transfers WHERE id = ?').get(id));
    })],
    ['DELETE', /^\/api\/transfers\/(\d+)$/, ([id]) => {
      db.prepare('DELETE FROM transfers WHERE id = ?').run(id);
      return new Reply(204, null);
    }],

    ['GET', /^\/api\/stock$/, () => stockRows()],
    ['GET', /^\/api\/stock\/(\d+)$/, ([id]) => {
      const row = stockRows().find((r) => r.id === Number(id));
      if (!row) throw new HttpError(404, 'Продукт не найден');
      const waiting = db.prepare(`SELECT id, customer, quantity, status, sold_at FROM orders WHERE product_id = ? AND status IN ('new', 'warehouse') ORDER BY sold_at, id`).all(id);
      return { ...row, moves: stockMoves(Number(id)), reserved_orders: waiting };
    }],
    // Корректировка остатка: либо изменение (quantity), либо фактически пересчитанный остаток (actual_quantity)
    ['POST', /^\/api\/stock\/adjustments$/, (_, body) => tx(() => {
      const row = stockRows().find((r) => r.id === Number(body.product_id));
      if (!row) throw new HttpError(400, 'Выберите продукт');
      const quantity = body.actual_quantity !== undefined && body.actual_quantity !== ''
        ? +(num(body.actual_quantity, 'Фактический остаток') - row.on_hand).toFixed(6)
        : num(body.quantity, 'Количество', { min: -1e12 });
      if (Math.abs(quantity) < 1e-9) throw new HttpError(400, 'Остаток уже такой: корректировать нечего');
      const when = date(body.entry_date ?? todayStr(), 'Дата');
      const unitCost = unitCostAt(db, row.id, when);
      // недостача не может быть больше, чем есть на складе (ни по количеству, ни по стоимости)
      if (quantity < 0 && (row.on_hand + quantity < -1e-9 || (finishedValues(todayStr()).get(row.id) ?? 0) + quantity * unitCost < -0.005)) {
        throw new HttpError(400, `Нельзя списать ${+(-quantity).toFixed(3)}: на складе в наличии только ${+row.on_hand.toFixed(3)}`);
      }
      const r = db.prepare('INSERT INTO stock_adjustments (product_id, product_name, entry_date, quantity, unit_cost, reason, responsible) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(row.id, row.name, when, quantity, unitCost, str(body.reason, 'Причина'), String(body.responsible ?? '').trim());
      return new Reply(201, { id: Number(r.lastInsertRowid), quantity });
    })],
    ['DELETE', /^\/api\/stock\/adjustments\/(\d+)$/, ([id]) => {
      db.prepare('DELETE FROM stock_adjustments WHERE id = ?').run(id);
      return new Reply(204, null);
    }],
    ['GET', /^\/api\/fixed-assets\/meta$/, () => {
      const used = db.prepare("SELECT DISTINCT category FROM fixed_assets WHERE category <> '' ORDER BY category COLLATE NOCASE").all().map((r) => r.category);
      const known = new Set(ASSET_CATEGORIES.map((c) => c.toLowerCase()));
      return { categories: [...ASSET_CATEGORIES, ...used.filter((c) => !known.has(c.toLowerCase()))] };
    }],
    ['GET', /^\/api\/fixed-assets$/, () => db.prepare('SELECT * FROM fixed_assets ORDER BY disposed_at IS NOT NULL, purchase_date DESC, id DESC').all().map((a) => assetView(a))],
    ['GET', /^\/api\/fixed-assets\/(\d+)$/, ([id]) => assetView(getAsset(id), { full: true })],
    ['POST', /^\/api\/fixed-assets$/, (_, body) => {
      const f = assetFields(body);
      const r = db.prepare(`INSERT INTO fixed_assets (name, category, inventory_no, purchase_date, cost, depreciation_rate, responsible, note, disposed_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(f.name, f.category, f.inventory_no, f.purchase_date, f.cost, f.depreciation_rate, f.responsible, f.note, f.disposed_at);
      return new Reply(201, assetView(getAsset(r.lastInsertRowid), { full: true }));
    }],
    ['PUT', /^\/api\/fixed-assets\/(\d+)$/, ([id], body) => {
      getAsset(id);
      const f = assetFields(body);
      db.prepare(`UPDATE fixed_assets SET name = ?, category = ?, inventory_no = ?, purchase_date = ?, cost = ?, depreciation_rate = ?, responsible = ?, note = ?, disposed_at = ? WHERE id = ?`)
        .run(f.name, f.category, f.inventory_no, f.purchase_date, f.cost, f.depreciation_rate, f.responsible, f.note, f.disposed_at, id);
      return assetView(getAsset(id), { full: true });
    }],
    ['PUT', /^\/api\/fixed-assets\/(\d+)\/dispose$/, ([id], body) => {
      const a = getAsset(id);
      const at = body.disposed_at === null ? null : date(body.disposed_at ?? todayStr(), 'Дата списания');
      if (at && at < a.purchase_date) throw new HttpError(400, 'Дата списания раньше даты покупки');
      db.prepare('UPDATE fixed_assets SET disposed_at = ? WHERE id = ?').run(at, id);
      return assetView(getAsset(id), { full: true });
    }],
    ['DELETE', /^\/api\/fixed-assets\/(\d+)$/, ([id]) => {
      db.prepare('DELETE FROM fixed_assets WHERE id = ?').run(id);
      return new Reply(204, null);
    }],

    ['GET', /^\/api\/cash\/meta$/, () => {
      const categories = {};
      for (const kind of ['income', 'expense']) {
        const used = db.prepare("SELECT DISTINCT category FROM cash_entries WHERE kind = ? AND category <> '' ORDER BY category COLLATE NOCASE").all(kind).map((r) => r.category);
        const known = new Set(CASH_CATEGORIES[kind].map((c) => c.toLowerCase()));
        categories[kind] = [...CASH_CATEGORIES[kind], ...used.filter((c) => !known.has(c.toLowerCase()))];
      }
      return { methods: Object.entries(CASH_METHODS).map(([key, label]) => ({ key, label })), categories };
    }],
    ['GET', /^\/api\/cash$/, () => db.prepare('SELECT * FROM cash_entries ORDER BY entry_date DESC, id DESC').all().map(cashView)],
    ['POST', /^\/api\/cash$/, (_, body) => tx(() => {
      const kind = body.kind === 'expense' ? 'expense' : body.kind === 'income' ? 'income' : null;
      if (!kind) throw new HttpError(400, 'Укажите приход или расход');
      const f = cashFields(body, kind);
      if (kind === 'expense') ensureFunds(db.prepare('SELECT * FROM accounts WHERE id = ?').get(f.account_id), f.amount, f.entry_date, null, body);
      const newId = insertCash(kind, f);
      saveAllocations(newId, planAllocations(kind, f, body));
      return new Reply(201, cashView(db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(newId)));
    })],
    ['PUT', /^\/api\/cash\/(\d+)$/, ([id], body) => tx(() => {
      const e = db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(id);
      if (!e) throw new HttpError(404, 'Ордер не найден');
      if (e.repair_id) throw new HttpError(409, `Это оплата по заявке №${e.repair_id}: её нельзя изменить. Если ошиблись, директор может удалить ордер, и кассир примет оплату заново`);
      const f = cashFields(body, e.kind, e);
      if (e.kind === 'expense') ensureFunds(db.prepare('SELECT * FROM accounts WHERE id = ?').get(f.account_id), f.amount, f.entry_date, { entryId: e.id }, body);
      const plan = planAllocations(e.kind, f, body, Number(id));
      db.prepare(`UPDATE cash_entries SET entry_date = ?, category = ?, description = ?, counterparty = ?, customer_id = ?, responsible = ?, method = ?, account_id = ?, rate = ?, amount = ?, amount_tjs = ? WHERE id = ?`)
        .run(f.entry_date, f.category, f.description, f.counterparty, f.customer_id, f.responsible, f.method, f.account_id, f.rate, f.amount, f.amount_tjs, id);
      saveAllocations(Number(id), plan);
      return cashView(db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(id));
    })],
    ['DELETE', /^\/api\/cash\/(\d+)$/, ([id], _, __, me) => {
      const e = db.prepare('SELECT repair_id FROM cash_entries WHERE id = ?').get(id);
      if (e?.repair_id && me.role !== 'director') throw new HttpError(403, 'Оплату по заявке может удалить только директор');
      db.prepare('DELETE FROM cash_entries WHERE id = ?').run(id);
      return new Reply(204, null);
    }],

    ['GET', /^\/api\/hr\/kinds$/, () => ({
      payments: Object.entries(PAYMENT_KINDS).map(([key, label]) => ({ key, label })),
      vacations: Object.entries(VACATION_KINDS).map(([key, label]) => ({ key, label })),
    })],
    ['GET', /^\/api\/employees$/, () => db.prepare('SELECT * FROM employees ORDER BY dismissed_at IS NOT NULL, full_name COLLATE NOCASE').all().map((e) => employeeView(e))],
    ['GET', /^\/api\/employees\/(\d+)$/, ([id]) => employeeView(getEmployee(id), { full: true })],
    ['POST', /^\/api\/employees$/, (_, body) => {
      const f = employeeFields(body);
      const r = db.prepare(`INSERT INTO employees (full_name, position, phone, hire_date, dismissed_at, salary, work_days_month, vacation_days_year, photo, note)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(f.full_name, f.position, f.phone, f.hire_date, f.dismissed_at, f.salary, f.work_days_month, f.vacation_days_year, f.photo, f.note);
      return new Reply(201, employeeView(getEmployee(r.lastInsertRowid), { full: true }));
    }],
    ['PUT', /^\/api\/employees\/(\d+)$/, ([id], body) => {
      getEmployee(id);
      const f = employeeFields(body);
      db.prepare(`UPDATE employees SET full_name = ?, position = ?, phone = ?, hire_date = ?, dismissed_at = ?, salary = ?, work_days_month = ?,
                  vacation_days_year = ?, photo = ?, note = ? WHERE id = ?`)
        .run(f.full_name, f.position, f.phone, f.hire_date, f.dismissed_at, f.salary, f.work_days_month, f.vacation_days_year, f.photo, f.note, id);
      return employeeView(getEmployee(id), { full: true });
    }],
    ['DELETE', /^\/api\/employees\/(\d+)$/, ([id]) => {
      db.prepare('DELETE FROM employees WHERE id = ?').run(id);
      return new Reply(204, null);
    }],

    ['POST', /^\/api\/employees\/(\d+)\/payments$/, ([id], body) => tx(() => {
      const emp = getEmployee(id);
      const kind = String(body.kind ?? 'salary');
      if (!PAYMENT_KINDS[kind]) throw new HttpError(400, 'Неизвестный вид выплаты');
      const [from, to] = periodFields(body.period_from, body.period_to, 'Период');
      const days = intIn(body.days ?? 0, 'Дней', 0, 366);
      const amount = num(body.amount, 'Сумма', { positive: true });
      const paidAt = date(body.paid_at ?? todayStr(), 'Дата выплаты');
      // Если указан счёт, выплата сразу проводится расходным ордером в кассе: так зарплата попадает в расходы ОПиУ и в ДДС
      let cashId = null;
      if (body.account_id) {
        const f = cashFields({ account_id: body.account_id, rate: body.rate, amount, entry_date: paidAt, category: kind === 'advance' ? 'Аванс' : 'Зарплата',
          counterparty: emp.full_name, responsible: body.responsible || 'Бухгалтер', description: `${PAYMENT_KINDS[kind]}: ${emp.full_name}, период ${from} – ${to}` }, 'expense');
        ensureFunds(db.prepare('SELECT * FROM accounts WHERE id = ?').get(f.account_id), f.amount, f.entry_date, null, body);
        cashId = insertCash('expense', f);
      }
      db.prepare('INSERT INTO employee_payments (employee_id, kind, period_from, period_to, days, amount, paid_at, note, cash_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, kind, from, to, days, amount, paidAt, String(body.note ?? '').trim(), cashId);
      return new Reply(201, employeeView(getEmployee(id), { full: true }));
    })],
    ['DELETE', /^\/api\/employee-payments\/(\d+)$/, ([id]) => tx(() => {
      const pay = db.prepare('SELECT cash_id FROM employee_payments WHERE id = ?').get(id);
      if (pay?.cash_id) db.prepare('DELETE FROM cash_entries WHERE id = ?').run(pay.cash_id); // вместе с выплатой удаляется её расход в кассе
      db.prepare('DELETE FROM employee_payments WHERE id = ?').run(id);
      return new Reply(204, null);
    })],
    ['POST', /^\/api\/employees\/(\d+)\/vacations$/, ([id], body) => {
      getEmployee(id);
      const kind = String(body.kind ?? 'annual');
      if (!VACATION_KINDS[kind]) throw new HttpError(400, 'Неизвестный вид отпуска');
      const [from, to] = periodFields(body.start_date, body.end_date, 'Отпуск');
      db.prepare('INSERT INTO employee_vacations (employee_id, kind, start_date, end_date, note) VALUES (?, ?, ?, ?, ?)')
        .run(id, kind, from, to, String(body.note ?? '').trim());
      return new Reply(201, employeeView(getEmployee(id), { full: true }));
    }],
    ['DELETE', /^\/api\/employee-vacations\/(\d+)$/, ([id]) => {
      db.prepare('DELETE FROM employee_vacations WHERE id = ?').run(id);
      return new Reply(204, null);
    }],
    ['POST', /^\/api\/employees\/(\d+)\/assets$/, ([id], body) => {
      getEmployee(id);
      db.prepare('INSERT INTO employee_assets (employee_id, name, inventory_no, value, issued_at, note) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, str(body.name, 'Название'), String(body.inventory_no ?? '').trim(), num(body.value ?? 0, 'Стоимость'), date(body.issued_at ?? todayStr(), 'Дата выдачи'), String(body.note ?? '').trim());
      return new Reply(201, employeeView(getEmployee(id), { full: true }));
    }],
    ['PUT', /^\/api\/employee-assets\/(\d+)\/return$/, ([id], body) => {
      const a = db.prepare('SELECT * FROM employee_assets WHERE id = ?').get(id);
      if (!a) throw new HttpError(404, 'Запись не найдена');
      const ret = body.returned_at === null ? null : date(body.returned_at ?? todayStr(), 'Дата возврата');
      if (ret && ret < a.issued_at) throw new HttpError(400, 'Дата возврата раньше даты выдачи');
      db.prepare('UPDATE employee_assets SET returned_at = ? WHERE id = ?').run(ret, id);
      return employeeView(getEmployee(a.employee_id), { full: true });
    }],
    ['DELETE', /^\/api\/employee-assets\/(\d+)$/, ([id]) => {
      db.prepare('DELETE FROM employee_assets WHERE id = ?').run(id);
      return new Reply(204, null);
    }],
  ];
  routes.push(...serviceRoutes({ db, tx, HttpError, Reply, str, num, date, todayStr, cents, insertCash, cashFields }));

  return async (req, res) => {
    const send = (status, data, headers = {}) => {
      headers = { 'Cache-Control': 'no-store', ...headers };
      if (data === null) { res.writeHead(status, headers); return res.end(); }
      const isJson = typeof data !== 'string' && !Buffer.isBuffer(data);
      res.writeHead(status, { 'Content-Type': isJson ? 'application/json; charset=utf-8' : headers['Content-Type'], ...headers });
      res.end(isJson ? JSON.stringify(data) : data);
    };
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://x');
      if (pathname.startsWith('/api/')) {
        const me = currentUser(db, req);
        for (const [method, re, handler, roleList] of routes) {
          const m = re.exec(pathname);
          if (method !== req.method || !m) continue;
          // Вход обязателен для всего, кроме страницы входа; каждому открыты только отмеченные разделы.
          if (roleList !== 'public') {
            if (!me) throw new HttpError(401, 'Требуется вход', 'auth');
            const keys = roleList ?? legacySections(pathname);
            if (keys !== 'any' && !keys.some((k) => can(me, k))) throw new HttpError(403, 'Нет доступа к этому разделу');
          }
          // Запросы с телом принимаются только как JSON: обычная HTML-форма с чужого сайта сюда ничего не отправит.
          if (Number(req.headers['content-length'] ?? 0) > 0 && !String(req.headers['content-type'] ?? '').includes('application/json')) throw new HttpError(415, 'Нужен JSON');
          let body = {};
          if (req.method === 'POST' || req.method === 'PUT') {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { throw new HttpError(400, 'Некорректный JSON'); }
          }
          const out = await handler(m.slice(1), body, searchParams, me, req);
          return out instanceof Reply ? send(out.status, out.body, out.headers) : send(200, out);
        }
        throw new HttpError(404, 'Не найдено');
      }
      const rel = normalize(pathname === '/' ? '/index.html' : pathname);
      if (rel.includes('..')) throw new HttpError(404, 'Не найдено');
      try {
        const file = await readFile(join(PUBLIC, rel));
        send(200, file, { 'Content-Type': MIME[extname(rel)] ?? 'application/octet-stream' });
      } catch { throw new HttpError(404, 'Не найдено'); }
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message, code: e.code });
      console.error(e);
      send(500, { error: 'Внутренняя ошибка сервера' });
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  createServer(createApp(openDb())).listen(port, '0.0.0.0', () => console.log(`EcoCars CRM: http://localhost:${port}`));
}
