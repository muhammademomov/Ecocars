import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoState, loadDemo, clearDemo, wipeAll } from './demo.js';
import { serviceRoutes } from './service.js';
import { currentUser, can } from './auth.js';
import { openDb, PAYMENT_KINDS, VACATION_KINDS, CASH_METHODS, CASH_CATEGORIES, ASSET_CATEGORIES, CAT } from './db.js';

const PUBLIC = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

class Reply {
  constructor(status, body, headers = {}) { this.status = status; this.body = body; this.headers = headers; }
}

class HttpError extends Error {
  constructor(status, message, code, extra) { super(message); this.status = status; this.code = code; this.extra = extra; }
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

const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const lastDayOf = (y, m) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); // m — номер месяца 1–12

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
const ru = (d) => (d ? d.split('-').reverse().join('.') : '');

export function createApp(db) {
  const tx = (fn) => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  // ---------- Закрытие периода ----------
  // Бухгалтер закрывает месяц: ордера и выплаты с датой по этот день меняет только директор.
  const closedUntil = () => db.prepare("SELECT value FROM app_meta WHERE key = 'closed_until'").get()?.value ?? null;
  const assertOpen = (me, ...dates) => {
    const until = closedUntil();
    if (!until || me?.role === 'director') return;
    const hit = dates.filter(Boolean).find((d) => d <= until);
    if (hit) throw new HttpError(403, `Период по ${ru(until)} закрыт: ордера и выплаты за ${ru(hit)} может изменить только директор`, 'closed');
  };

  // ---------- Сотрудники и зарплата ----------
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

  // Сколько рабочих дней может быть в периоде: по каждому месяцу пропорционально «рабочих дней в месяце».
  const workDaysLimit = (e, from, to) => {
    let total = 0; let d = from;
    while (d <= to) {
      const end = [lastDayOf(+d.slice(0, 4), +d.slice(5, 7)), to].sort()[0];
      const dim = Number(lastDayOf(+d.slice(0, 4), +d.slice(5, 7)).slice(8));
      total += Math.ceil(e.work_days_month * (daysBetween(d, end) + 1) / dim - 1e-9);
      d = addDays(end, 1);
    }
    return total;
  };
  // Сколько уже выплачено по записи: по расходному ордеру кассы, а у старых записей без ордера — по отметке.
  const paidOfPayment = (p, day = '9999-12-31') => {
    if (p.cash_id) {
      const c = db.prepare('SELECT entry_date, amount_tjs FROM cash_entries WHERE id = ?').get(p.cash_id);
      return c && c.entry_date <= day ? c.amount_tjs : 0;
    }
    return p.pay_date && p.pay_date <= day ? p.paid_amount ?? 0 : 0;
  };
  const advancesFor = (s) => db.prepare("SELECT * FROM employee_payments WHERE employee_id = ? AND kind = 'advance' AND period_from BETWEEN ? AND ?")
    .all(s.employee_id, s.period_from, s.period_to).reduce((t, p) => t + paidOfPayment(p), 0);
  // зарплата к выплате = начислено − авансы за этот период − уже выплачено
  const salaryDue = (s) => Math.max(0, cents(s.amount - advancesFor(s) - paidOfPayment(s)));

  const employeeView = (e, { full = false } = {}) => {
    const today = todayStr();
    const end = e.dismissed_at ?? today;
    const workDays = Math.max(0, daysBetween(e.hire_date, end) + 1);
    const payments = db.prepare('SELECT p.*, c.number AS cash_number FROM employee_payments p LEFT JOIN cash_entries c ON c.id = p.cash_id WHERE p.employee_id = ? ORDER BY p.paid_at DESC, p.id DESC').all(e.id)
      .map((p) => {
        const paid = paidOfPayment(p);
        if (p.kind !== 'salary') return { ...p, paid, advances: 0, due: 0 };
        const advances = advancesFor(p);
        return { ...p, paid, advances, due: Math.max(0, cents(p.amount - advances - paid)) };
      });
    const vacations = db.prepare('SELECT * FROM employee_vacations WHERE employee_id = ? ORDER BY start_date DESC, id DESC').all(e.id)
      .map((v) => ({ ...v, days: daysBetween(v.start_date, v.end_date) + 1 }));
    const assets = db.prepare('SELECT * FROM employee_assets WHERE employee_id = ? ORDER BY id DESC').all(e.id);
    const accrued = +(workDays / 365 * e.vacation_days_year).toFixed(1);
    // использовано — дни ежегодного отпуска, которые уже прошли (по сегодня); оставшаяся часть идущего или будущего отпуска — запланированные
    const annual = vacations.filter((v) => v.kind === 'annual');
    const used = annual.filter((v) => v.start_date <= today).reduce((t, v) => t + daysBetween(v.start_date, v.end_date < today ? v.end_date : today) + 1, 0);
    const planned = annual.reduce((t, v) => t + v.days, 0) - used;
    const accruedPay = payments.filter((p) => p.kind !== 'advance').reduce((t, p) => t + p.amount, 0);
    const paidPay = payments.reduce((t, p) => t + p.paid, 0);
    const user = db.prepare('SELECT id, login, role, active FROM users WHERE employee_id = ? ORDER BY active DESC, id LIMIT 1').get(e.id);
    const out = {
      ...e,
      status: e.dismissed_at ? 'dismissed' : 'active',
      work_days: workDays,
      daily_rate: e.salary / e.work_days_month,
      paid_total: cents(paidPay),
      accrued_total: cents(accruedPay),
      salary_debt: cents(accruedPay - paidPay), // начислено, но не выплачено (минус — выдан аванс вперёд)
      vacation_accrued: accrued,
      vacation_used: used,
      vacation_planned: planned,
      vacation_balance: +(accrued - used).toFixed(1),
      vacation_available: +(accrued - used - planned).toFixed(1),
      paid_month: payments.filter((p) => (p.pay_date ?? '').slice(0, 7) === today.slice(0, 7)).reduce((t, p) => t + p.paid, 0),
      on_vacation: vacations.some((v) => v.start_date <= today && v.end_date >= today),
      assets_on_hand: assets.filter((a) => !a.returned_at).length,
      assets_value: assets.filter((a) => !a.returned_at).reduce((t, a) => t + a.value, 0),
      login: user ? { ...user, active: !!user.active } : null,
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

  // ---------- Касса ----------
  const cashView = (e) => {
    const a = db.prepare('SELECT name, currency FROM accounts WHERE id = ?').get(e.account_id);
    return { ...e, annulled: !!e.annulled, account_name: a?.name ?? e.method, currency: a?.currency ?? 'TJS' };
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
    if (String(body.category ?? '').trim().length > 60) throw new HttpError(400, 'Название статьи слишком длинное (до 60 символов)');
    const amount = num(body.amount, 'Сумма', { positive: true });
    return {
      entry_date: date(body.entry_date ?? todayStr(), 'Дата'),
      category: String(body.category ?? '').trim().replace(/\s+/g, ' '),
      description: String(body.description ?? '').trim(),
      counterparty: String(body.counterparty ?? '').trim(),
      responsible: str(body.responsible, kind === 'income' ? 'Кто принял' : 'Ответственный'),
      method: account.key ?? `acc${account.id}`,
      account_id: account.id,
      rate,
      amount,
      amount_tjs: cents(amount * rate),
    };
  };
  // Номера ПКО и РКО идут по порядку ввода: следующий номер — после самого большого, без повторов.
  const nextCashNumber = (kind) => {
    const prefix = kind === 'income' ? 'ПКО' : 'РКО';
    const max = db.prepare('SELECT number FROM cash_entries WHERE kind = ?').all(kind)
      .reduce((m, r) => Math.max(m, Number(r.number.split('-')[1]) || 0), 0);
    return `${prefix}-${String(max + 1).padStart(4, '0')}`;
  };
  // Ордер задним числом: номер больше, а дата раньше последнего ордера. Так можно, но только явно.
  const checkBackdate = (kind, day, body) => {
    if (body.backdate_ok === true) return;
    const last = db.prepare('SELECT number, entry_date FROM cash_entries WHERE kind = ? AND annulled = 0 ORDER BY entry_date DESC, id DESC LIMIT 1').get(kind);
    if (last && day < last.entry_date) {
      throw new HttpError(409, `Ордер задним числом: ${nextCashNumber(kind)} будет датирован ${ru(day)}, а ${last.number} уже стоит ${ru(last.entry_date)}. Номера идут по порядку ввода. Если так и нужно, отметьте «Провести задним числом»`, 'backdate');
    }
  };
  const insertCash = (kind, f) => Number(db.prepare(`INSERT INTO cash_entries (kind, number, entry_date, category, description, counterparty, responsible, method, account_id, rate, amount, amount_tjs)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(kind, nextCashNumber(kind), f.entry_date, f.category, f.description, f.counterparty, f.responsible, f.method, f.account_id, f.rate, f.amount, f.amount_tjs).lastInsertRowid);
  // Ордер не удаляется из середины нумерации: последний удаляется, остальные аннулируются (номер остаётся, сумма 0).
  const removeCash = (id) => {
    const e = db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(id);
    if (!e) return null;
    const lastNo = nextCashNumber(e.kind).split('-')[1] - 1;
    if (Number(e.number.split('-')[1]) === lastNo) { db.prepare('DELETE FROM cash_entries WHERE id = ?').run(id); return 'deleted'; }
    db.prepare("UPDATE cash_entries SET amount = 0, amount_tjs = 0, annulled = 1, description = ? WHERE id = ?")
      .run(`Аннулирован (было ${e.amount} ${e.category ? `· ${e.category}` : ''})${e.description ? ` · ${e.description}` : ''}`, id);
    return 'annulled';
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
        throw new HttpError(409, `На счёте «${a.name}» не хватает денег: на ${day === todayStr() ? 'сегодня' : ru(day)} получится ${+after.toFixed(2)} ${a.currency}. Проверьте остаток и начальный остаток счёта`, 'balance');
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

  // ---------- Отчёты: ОПиУ, ДДС, Баланс ----------
  // Выручка сервиса признаётся, когда заявка завершена (работы и запчасти по накладной), а при отказе — сумма,
  // оставленная за диагностику. Себестоимость — закупочная цена проданных запчастей. Закупка запчастей идёт на склад,
  // покупка ОС — в основные средства, зарплата — по начислению, вклад и выплаты учредителю — в капитал.
  const salaryCashIds = () => new Set(db.prepare('SELECT cash_id FROM employee_payments WHERE cash_id IS NOT NULL').all().map((r) => r.cash_id));
  const kindOf = (e, sal) => {
    if (e.kind === 'income') return e.repair_id ? 'repair' : e.category === CAT.founderIn ? 'founder' : 'other';
    if (e.category === CAT.refund) return e.repair_id ? 'refund_repair' : 'refund';
    if (e.category === CAT.dividends) return 'dividends';
    if (e.category === CAT.parts) return 'parts';
    if (e.category === CAT.asset) return 'asset';
    if (sal.has(e.id)) return 'salary';
    return 'opex';
  };
  const group = (list, key, val) => {
    const m = new Map();
    for (const x of list) m.set(key(x), (m.get(key(x)) ?? 0) + val(x));
    return [...m].map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount);
  };
  const lineSums = (ids) => {
    if (!ids.length) return { works: 0, parts: 0, cogs: 0, no_cost: 0 };
    const rows = db.prepare(`SELECT kind, quantity, price, cost FROM repair_items WHERE stage <> 'parts_pending' AND repair_id IN (${ids.join(',')})`).all();
    const s = (k, f) => rows.filter((l) => l.kind === k).reduce((t, l) => t + cents(f(l)), 0);
    return { works: s('work', (l) => l.quantity * l.price), parts: s('part', (l) => l.quantity * l.price), cogs: s('part', (l) => l.quantity * l.cost),
      no_cost: rows.filter((l) => l.kind === 'part' && l.price > 0 && !(l.cost > 0)).length };
  };

  const f0 = (entries, k) => entries.filter((e) => e.k === k);
  const periodFlows = (from, to) => {
    const sal = salaryCashIds();
    const entries = db.prepare('SELECT * FROM cash_entries WHERE entry_date BETWEEN ? AND ?').all(from, to).map((e) => ({ ...e, k: kindOf(e, sal) }));
    const sumK = (k) => entries.filter((e) => e.k === k).reduce((t, e) => t + e.amount_tjs, 0);
    const assets = db.prepare('SELECT * FROM fixed_assets').all();
    // Выручка — по деньгам в кассе: оплата клиента по заявке считается в день ПКО, возврат клиенту уменьшает выручку в день РКО.
    // Себестоимость запчастей списывается, когда машину выдали (closed_at у «Готово»/«Выдано»).
    const closed = db.prepare("SELECT id FROM repairs WHERE status <> 'refused' AND closed_at BETWEEN ? AND ?").all(from, to).map((r) => r.id);
    const lines = lineSums(closed);
    const kept = 0;
    const refunds = sumK('refund') + sumK('refund_repair');
    const revenueLines = [
      ...group(f0(entries, 'repair'), (e) => `Ремонт: ${(e.category || 'оплата клиента').toLowerCase()}`, (e) => e.amount_tjs),
      ...(refunds ? [{ name: 'Возвраты клиентам', amount: -refunds }] : []),
    ];
    const revenue = sumK('repair') - refunds;
    const cogs = lines.cogs;
    // зарплата по начислению: начисленная зарплата и премии с датой начисления в периоде
    const payroll = db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM employee_payments WHERE kind IN ('salary', 'bonus') AND paid_at BETWEEN ? AND ?").get(from, to).s;
    const cashOpex = group(entries.filter((e) => e.k === 'opex'), (e) => e.category || 'Без статьи', (e) => e.amount_tjs);
    const depreciation = assets.reduce((t, a) => t + periodDep(a, from, to), 0);
    const writeOff = assets.reduce((t, a) => t + disposalLoss(a, from, to), 0);
    const opex = [
      ...(payroll ? [{ name: 'Зарплата (начислено)', amount: payroll, payroll: true }] : []),
      ...cashOpex,
      ...(depreciation ? [{ name: 'Амортизация основных средств', amount: depreciation, noncash: true }] : []),
      ...(writeOff ? [{ name: 'Списание основных средств', amount: writeOff, noncash: true }] : [])];
    const otherIncome = group(entries.filter((e) => e.k === 'other'), (e) => e.category || 'Прочий приход', (e) => e.amount_tjs);
    const opexTotal = opex.reduce((t, l) => t + l.amount, 0);
    const otherTotal = otherIncome.reduce((t, l) => t + l.amount, 0);
    const gross = revenue - cogs;
    const operating = gross - opexTotal;
    return {
      entries, closed, kept, revenue, revenueLines, cogs, noCost: lines.no_cost, gross, opex, opexTotal, operating, otherIncome, otherTotal, net: operating + otherTotal,
      payroll, depreciation, writeOff,
      repairPayments: sumK('repair'), founderIn: sumK('founder'), dividends: sumK('dividends'), partsBought: sumK('parts'), assetPurchases: sumK('asset'),
    };
  };

  // Положение на конец дня: долги клиентов, авансы клиентов, склад запчастей, долг по зарплате, вклады и выплаты учредителю.
  const positions = (day) => {
    // выручка считается по кассе, поэтому долгов клиентов и авансов клиентов в балансе нет (долги видны в заявках)
    const receivable = 0; const advances = 0;
    const done = db.prepare("SELECT id FROM repairs WHERE status <> 'refused' AND closed_at IS NOT NULL AND closed_at <= ?").all(day).map((r) => r.id);
    const sum = (sql, ...a) => db.prepare(sql).get(...a).s;
    const partsBought = sum('SELECT COALESCE(SUM(amount_tjs), 0) AS s FROM cash_entries WHERE kind = \'expense\' AND category = ? AND entry_date <= ?', CAT.parts, day);
    const inventory = cents(partsBought - lineSums(done).cogs);
    const accrued = sum("SELECT COALESCE(SUM(amount), 0) AS s FROM employee_payments WHERE kind IN ('salary', 'bonus') AND paid_at <= ?", day);
    const paidStaff = db.prepare('SELECT * FROM employee_payments').all().reduce((t, p) => t + paidOfPayment(p, day), 0);
    const founder = sum("SELECT COALESCE(SUM(amount_tjs), 0) AS s FROM cash_entries WHERE kind = 'income' AND category = ? AND repair_id IS NULL AND entry_date <= ?", CAT.founderIn, day);
    const dividends = sum("SELECT COALESCE(SUM(amount_tjs), 0) AS s FROM cash_entries WHERE kind = 'expense' AND category = ? AND entry_date <= ?", CAT.dividends, day);
    return { receivable: cents(receivable), advances: cents(advances), inventory, payable: cents(accrued - paidStaff), founder, dividends };
  };

  const buildReports = (from, to) => {
    const today = todayStr();
    const f = periodFlows(from, to);

    // ОПиУ
    const pnl = {
      revenue: f.revenue, cogs: f.cogs, gross: f.gross, gross_margin: f.revenue ? f.gross / f.revenue : 0,
      opex: f.opex, opex_total: f.opexTotal, operating: f.operating,
      other_income: f.otherIncome, other_total: f.otherTotal, net: f.net, net_margin: f.revenue ? f.net / f.revenue : 0,
      repairs: f.closed.length, revenue_lines: f.revenueLines, parts_without_cost: f.noCost,
    };

    // ДДС: по каждому счёту остаток на начало (в сомони по курсам операций), приход, расход, перемещения, остаток на конец
    const allAccounts = db.prepare('SELECT * FROM accounts ORDER BY id').all();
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
    const label = (e) => ({ repair: 'Оплаты клиентов за ремонт', founder: CAT.founderIn }[e.k] ?? (e.category || (e.kind === 'income' ? 'Прочий приход' : 'Без статьи')));
    const inflows = group(f.entries.filter((e) => e.kind === 'income'), label, (e) => e.amount_tjs).filter((l) => Math.abs(l.amount) > 0.005);
    const outflows = group(f.entries.filter((e) => e.kind === 'expense'), label, (e) => e.amount_tjs).filter((l) => Math.abs(l.amount) > 0.005);
    const inTotal = inflows.reduce((t, l) => t + l.amount, 0);
    const outTotal = outflows.reduce((t, l) => t + l.amount, 0);
    // Сверка прибыли с деньгами (косвенный метод). Знак каждой строки — как она влияет на деньги.
    const p0 = positions(dayBefore); const p1 = positions(to);
    const noncash = f.depreciation + f.writeOff;
    const d = (k) => cents(p1[k] - p0[k]);
    const operatingCash = f.net + noncash - d('receivable') + d('advances') - d('inventory') + d('payable');
    const investing = -f.assetPurchases;
    const financing = f.founderIn - f.dividends;
    const cashflow = {
      opening, inflows, in_total: inTotal, outflows, out_total: outTotal, net_flow: inTotal - outTotal, closing: opening + inTotal - outTotal,
      by_account: byAccount, fx_revaluation: to >= today ? fx : null, closing_current: to >= today ? opening + inTotal - outTotal + fx : null,
      reconciliation: {
        net_profit: f.net, noncash, delta_receivable: d('receivable'), delta_advances: d('advances'), delta_inventory: d('inventory'), delta_payable: d('payable'),
        operating_cash: operatingCash, asset_purchases: f.assetPurchases, founder_in: f.founderIn, dividends: f.dividends,
        diff: +(operatingCash + investing + financing - (inTotal - outTotal)).toFixed(2),
      },
    };

    // Баланс на сегодня
    const pos = positions(today);
    const retained = periodFlows('0000-01-01', today).net;
    const cashByAccount = states.filter(({ st }) => Math.abs(st.balance) > 0.005)
      .map(({ a, st }) => ({ id: a.id, label: a.name, currency: a.currency, balance: st.balance, rate: st.rate, amount: st.value }));
    const live = db.prepare('SELECT * FROM fixed_assets').all().filter((a) => a.purchase_date <= today && !(a.disposed_at && a.disposed_at <= today));
    const fixedCost = live.reduce((t, a) => t + a.cost, 0);
    const fixedDep = live.reduce((t, a) => t + accumulatedAt(a, today), 0);
    const fixedAssets = fixedCost - fixedDep;
    const staffAdvances = pos.payable < 0 ? -pos.payable : 0; // выдали сотрудникам больше, чем начислили
    const payable = pos.payable > 0 ? pos.payable : 0;
    const assetsTotal = cash + pos.receivable + pos.inventory + staffAdvances + fixedAssets;
    const liabilities = pos.advances + payable;
    // начальные остатки: деньги на счетах до начала учёта (то, чего нет в операциях CRM)
    const openingEquity = assetsTotal - liabilities - pos.founder - retained + pos.dividends - fx;
    const balance = {
      as_of: today,
      cash, cash_by_account: cashByAccount, fx_total: fx, receivable: pos.receivable, parts_stock: pos.inventory, staff_advances: staffAdvances,
      fixed_assets: fixedAssets, fixed_assets_cost: fixedCost, fixed_assets_dep: fixedDep, assets_total: assetsTotal,
      advances: pos.advances, salary_payable: payable, liabilities_total: liabilities,
      capital: pos.founder, retained_earnings: retained, dividends: pos.dividends, opening_equity: Math.abs(openingEquity) < 0.005 ? 0 : openingEquity,
      equity_total: assetsTotal - liabilities,
    };
    return {
      period: { from, to, today, closed_until: closedUntil() },
      pnl, cashflow, balance,
      links: {
        cash_closing: cashflow.closing, cash_on_balance: cash,
        cash_matches: to >= today ? Math.abs(cashflow.closing + fx - cash) < 0.005 : null,
        period_profit: f.net, retained_earnings: retained,
      },
    };
  };

  // Права: у каждого маршрута список разделов (см. SECTIONS в db.js); 'any' — любому, кто вошёл.
  const R = (method, re, sections, handler) => [method, re, handler, sections];
  const CASH = ['cash'];
  const CASH_READ = ['cash', 'topay', 'accounts'];
  const ACC = ['accounts'];
  const REP = ['reports'];
  const HR = ['staff'];

  const routes = [
    R('GET', /^\/api\/demo$/, ['access'], () => demoState(db)),
    R('POST', /^\/api\/demo$/, ['access'], () => tx(() => {
      if (demoState(db).loaded) throw new HttpError(409, 'Демо-данные уже добавлены');
      return new Reply(201, loadDemo(db));
    })),
    R('DELETE', /^\/api\/demo$/, ['access'], () => tx(() => ({ removed: clearDemo(db) }))),
    // Полная копия базы (все таблицы, кроме сессий и паролей) — для директора.
    R('GET', /^\/api\/backup$/, ['access'], (_, __, ___, me) => {
      if (me.role !== 'director') throw new HttpError(403, 'Копию базы может скачать только директор');
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('sessions', 'sqlite_sequence')").all().map((t) => t.name);
      const data = { taken_at: new Date().toISOString(), tables: {} };
      for (const t of tables) data.tables[t] = db.prepare(`SELECT * FROM ${t}`).all().map((r) => { const { password_hash, salt, ...rest } = r; return t === 'users' ? rest : r; });
      return new Reply(200, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="ecocars-backup-${todayStr()}.json"` });
    }),
    // Полная очистка базы: только директор и только со словом-подтверждением.
    R('POST', /^\/api\/wipe$/, ['access'], (_, body, __, me) => {
      if (me.role !== 'director') throw new HttpError(403, 'Очистить всё может только директор');
      if (String(body?.confirm ?? '').trim().toUpperCase() !== 'ОЧИСТИТЬ') throw new HttpError(400, 'Для подтверждения введите слово ОЧИСТИТЬ');
      return { removed: wipeAll(db, me.id) };
    }),

    // Отчёты. Период по умолчанию: с начала текущего месяца по сегодня.
    R('GET', /^\/api\/reports$/, REP, (_, __, q) => {
      const to = date(q.get('to') || todayStr(), 'По дату');
      const from = date(q.get('from') || `${to.slice(0, 7)}-01`, 'С даты');
      if (from > to) throw new HttpError(400, 'Дата начала позже даты окончания');
      return buildReports(from, to);
    }),
    // Закрытие периода
    R('GET', /^\/api\/periods$/, 'any', () => ({ closed_until: closedUntil() })),
    R('POST', /^\/api\/periods\/close$/, REP, (_, body) => {
      const m = String(body.month ?? '');
      if (!/^\d{4}-\d{2}$/.test(m)) throw new HttpError(400, 'Выберите месяц');
      const end = lastDayOf(+m.slice(0, 4), +m.slice(5, 7));
      if (end > lastDayOf(+todayStr().slice(0, 4), +todayStr().slice(5, 7))) throw new HttpError(400, 'Будущий месяц закрыть нельзя');
      const next = [closedUntil() ?? '', end].sort().pop();
      db.prepare("INSERT INTO app_meta (key, value) VALUES ('closed_until', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(next);
      return { closed_until: next };
    }),
    R('POST', /^\/api\/periods\/reopen$/, ['access'], (_, body) => {
      const m = String(body.month ?? '');
      if (!/^\d{4}-\d{2}$/.test(m)) throw new HttpError(400, 'Выберите месяц');
      const before = addDays(`${m}-01`, -1);
      const cur = closedUntil();
      if (cur && before < cur) db.prepare("UPDATE app_meta SET value = ? WHERE key = 'closed_until'").run(before);
      return { closed_until: closedUntil() };
    }),

    // Банки и счета
    R('GET', /^\/api\/accounts$/, CASH_READ, () => db.prepare('SELECT * FROM accounts ORDER BY active DESC, id').all().map(accountView)),
    R('GET', /^\/api\/accounts\/(\d+)$/, CASH_READ, ([id]) => { const a = getAccount(id); return { ...accountView(a), moves: accountMoves(a) }; }),
    R('POST', /^\/api\/accounts$/, ACC, (_, body) => tx(() => {
      const f = accountFields(body);
      setRate(f.currency, f.rate);
      const r = db.prepare('INSERT INTO accounts (name, bank, kind, currency, opening_balance, opening_rate, active) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(f.name, f.bank, f.kind, f.currency, f.opening, f.openingRate, f.active);
      return new Reply(201, accountView(getAccount(r.lastInsertRowid)));
    })),
    R('PUT', /^\/api\/accounts\/(\d+)$/, ACC, ([id], body) => tx(() => {
      const a = getAccount(id);
      const f = accountFields(body, a);
      if (accountView(a).has_ops && f.currency !== a.currency) throw new HttpError(409, 'Нельзя сменить валюту счёта, по которому уже есть операции');
      setRate(f.currency, f.rate);
      db.prepare('UPDATE accounts SET name = ?, bank = ?, kind = ?, currency = ?, opening_balance = ?, opening_rate = ?, active = ? WHERE id = ?')
        .run(f.name, f.bank, f.kind, f.currency, f.opening, f.openingRate, f.active, id);
      return accountView(getAccount(id));
    })),
    R('DELETE', /^\/api\/accounts\/(\d+)$/, ACC, ([id]) => {
      const a = getAccount(id);
      if (accountView(a).has_ops) throw new HttpError(409, 'Нельзя удалить: по счёту есть операции. Можно закрыть счёт (он останется в истории, но пропадёт из списков)');
      db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
      return new Reply(204, null);
    }),
    // Курсы валют: сколько сомони за 1 единицу валюты
    R('GET', /^\/api\/rates$/, CASH_READ, () => db.prepare('SELECT currency, rate, updated_at FROM exchange_rates ORDER BY currency').all()),
    R('PUT', /^\/api\/rates\/([A-Za-z]{3})$/, ACC, ([cur], body) => {
      const c = cur.toUpperCase();
      if (c === 'TJS') throw new HttpError(400, 'Сомони — основная валюта, её курс всегда 1');
      setRate(c, num(body.rate, 'Курс', { positive: true }));
      return db.prepare('SELECT currency, rate, updated_at FROM exchange_rates WHERE currency = ?').get(c);
    }),
    // Перемещения между счетами
    R('GET', /^\/api\/transfers$/, CASH_READ, () => db.prepare('SELECT * FROM transfers ORDER BY entry_date DESC, id DESC').all().map(transferView)),
    R('POST', /^\/api\/transfers$/, ACC, (_, body, __, me) => tx(() => {
      const t = transferFields(body);
      assertOpen(me, t.date);
      if (!t.from.active || !t.to.active) throw new HttpError(400, 'Один из счетов закрыт');
      ensureFunds(t.from, t.amountFrom, t.date, null, body);
      const r = db.prepare('INSERT INTO transfers (number, entry_date, from_account_id, to_account_id, amount_from, amount_to, rate, tjs_value, responsible, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(nextTransferNumber(), t.date, t.from.id, t.to.id, t.amountFrom, t.amountTo, t.rate, t.tjs, t.responsible, t.note);
      return new Reply(201, transferView(db.prepare('SELECT * FROM transfers WHERE id = ?').get(r.lastInsertRowid)));
    })),
    R('PUT', /^\/api\/transfers\/(\d+)$/, ACC, ([id], body, __, me) => tx(() => {
      const old = db.prepare('SELECT * FROM transfers WHERE id = ?').get(id);
      if (!old) throw new HttpError(404, 'Перемещение не найдено');
      const t = transferFields(body);
      assertOpen(me, t.date, old.entry_date);
      ensureFunds(t.from, t.amountFrom, t.date, { transferId: Number(id) }, body);
      db.prepare('UPDATE transfers SET entry_date = ?, from_account_id = ?, to_account_id = ?, amount_from = ?, amount_to = ?, rate = ?, tjs_value = ?, responsible = ?, note = ? WHERE id = ?')
        .run(t.date, t.from.id, t.to.id, t.amountFrom, t.amountTo, t.rate, t.tjs, t.responsible, t.note, id);
      return transferView(db.prepare('SELECT * FROM transfers WHERE id = ?').get(id));
    })),
    R('DELETE', /^\/api\/transfers\/(\d+)$/, ACC, ([id], _, __, me) => {
      const old = db.prepare('SELECT entry_date FROM transfers WHERE id = ?').get(id);
      if (old) assertOpen(me, old.entry_date);
      db.prepare('DELETE FROM transfers WHERE id = ?').run(id);
      return new Reply(204, null);
    }),

    // Основные средства
    R('GET', /^\/api\/fixed-assets\/meta$/, REP, () => {
      const used = db.prepare("SELECT DISTINCT category FROM fixed_assets WHERE category <> '' ORDER BY category COLLATE NOCASE").all().map((r) => r.category);
      const known = new Set(ASSET_CATEGORIES.map((c) => c.toLowerCase()));
      return { categories: [...ASSET_CATEGORIES, ...used.filter((c) => !known.has(c.toLowerCase()))] };
    }),
    R('GET', /^\/api\/fixed-assets$/, REP, () => db.prepare('SELECT * FROM fixed_assets ORDER BY disposed_at IS NOT NULL, purchase_date DESC, id DESC').all().map((a) => assetView(a))),
    R('GET', /^\/api\/fixed-assets\/(\d+)$/, REP, ([id]) => assetView(getAsset(id), { full: true })),
    R('POST', /^\/api\/fixed-assets$/, REP, (_, body) => {
      const f = assetFields(body);
      const r = db.prepare(`INSERT INTO fixed_assets (name, category, inventory_no, purchase_date, cost, depreciation_rate, responsible, note, disposed_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(f.name, f.category, f.inventory_no, f.purchase_date, f.cost, f.depreciation_rate, f.responsible, f.note, f.disposed_at);
      return new Reply(201, assetView(getAsset(r.lastInsertRowid), { full: true }));
    }),
    R('PUT', /^\/api\/fixed-assets\/(\d+)$/, REP, ([id], body) => {
      getAsset(id);
      const f = assetFields(body);
      db.prepare(`UPDATE fixed_assets SET name = ?, category = ?, inventory_no = ?, purchase_date = ?, cost = ?, depreciation_rate = ?, responsible = ?, note = ?, disposed_at = ? WHERE id = ?`)
        .run(f.name, f.category, f.inventory_no, f.purchase_date, f.cost, f.depreciation_rate, f.responsible, f.note, f.disposed_at, id);
      return assetView(getAsset(id), { full: true });
    }),
    R('PUT', /^\/api\/fixed-assets\/(\d+)\/dispose$/, REP, ([id], body) => {
      const a = getAsset(id);
      const at = body.disposed_at === null ? null : date(body.disposed_at ?? todayStr(), 'Дата списания');
      if (at && at < a.purchase_date) throw new HttpError(400, 'Дата списания раньше даты покупки');
      db.prepare('UPDATE fixed_assets SET disposed_at = ? WHERE id = ?').run(at, id);
      return assetView(getAsset(id), { full: true });
    }),
    R('DELETE', /^\/api\/fixed-assets\/(\d+)$/, REP, ([id]) => {
      db.prepare('DELETE FROM fixed_assets WHERE id = ?').run(id);
      return new Reply(204, null);
    }),

    // Касса: статьи — стандартные + все, которые когда-либо вводились в ордерах (новая статья появляется в списке сама).
    R('GET', /^\/api\/cash\/meta$/, CASH_READ, () => {
      const categories = {};
      for (const kind of ['income', 'expense']) {
        const used = db.prepare("SELECT DISTINCT category FROM cash_entries WHERE kind = ? AND category <> '' ORDER BY category COLLATE NOCASE").all(kind).map((r) => r.category);
        const known = new Set(CASH_CATEGORIES[kind].map((c) => c.toLowerCase()));
        categories[kind] = [...CASH_CATEGORIES[kind], ...used.filter((c) => !known.has(c.toLowerCase()))];
      }
      return { methods: Object.entries(CASH_METHODS).map(([key, label]) => ({ key, label })), categories, special: CAT, closed_until: closedUntil() };
    }),
    R('GET', /^\/api\/cash$/, CASH, () => db.prepare('SELECT * FROM cash_entries ORDER BY entry_date DESC, id DESC').all().map(cashView)),
    R('POST', /^\/api\/cash$/, CASH, (_, body, __, me) => tx(() => {
      const kind = body.kind === 'expense' ? 'expense' : body.kind === 'income' ? 'income' : null;
      if (!kind) throw new HttpError(400, 'Укажите приход или расход');
      const f = cashFields(body, kind);
      assertOpen(me, f.entry_date);
      if (kind === 'expense') ensureFunds(db.prepare('SELECT * FROM accounts WHERE id = ?').get(f.account_id), f.amount, f.entry_date, null, body);
      checkBackdate(kind, f.entry_date, body);
      const newId = insertCash(kind, f);
      return new Reply(201, cashView(db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(newId)));
    })),
    R('PUT', /^\/api\/cash\/(\d+)$/, CASH, ([id], body, __, me) => tx(() => {
      const e = db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(id);
      if (!e) throw new HttpError(404, 'Ордер не найден');
      if (e.annulled) throw new HttpError(409, `Ордер ${e.number} аннулирован, изменить его нельзя`);
      if (e.repair_id) throw new HttpError(409, `Это оплата по заявке №${e.repair_id}: её нельзя изменить. Если ошиблись, директор может удалить ордер, и оплату примут заново`);
      if (db.prepare('SELECT 1 FROM employee_payments WHERE cash_id = ?').get(id)) throw new HttpError(409, 'Это выплата сотруднику: измените или удалите её в карточке сотрудника');
      const f = cashFields(body, e.kind, e);
      assertOpen(me, e.entry_date, f.entry_date);
      if (e.kind === 'expense') ensureFunds(db.prepare('SELECT * FROM accounts WHERE id = ?').get(f.account_id), f.amount, f.entry_date, { entryId: e.id }, body);
      db.prepare(`UPDATE cash_entries SET entry_date = ?, category = ?, description = ?, counterparty = ?, responsible = ?, method = ?, account_id = ?, rate = ?, amount = ?, amount_tjs = ? WHERE id = ?`)
        .run(f.entry_date, f.category, f.description, f.counterparty, f.responsible, f.method, f.account_id, f.rate, f.amount, f.amount_tjs, id);
      return cashView(db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(id));
    })),
    R('DELETE', /^\/api\/cash\/(\d+)$/, CASH, ([id], _, __, me) => tx(() => {
      const e = db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(id);
      if (!e) return new Reply(204, null);
      if (e.repair_id && me.role !== 'director') throw new HttpError(403, 'Оплату по заявке может удалить только директор');
      if (db.prepare('SELECT 1 FROM employee_payments WHERE cash_id = ?').get(id)) throw new HttpError(409, 'Это выплата сотруднику: удалите её в карточке сотрудника');
      assertOpen(me, e.entry_date);
      return { result: removeCash(Number(id)) };
    })),

    // Сотрудники
    R('GET', /^\/api\/hr\/kinds$/, HR, () => ({
      payments: Object.entries(PAYMENT_KINDS).map(([key, label]) => ({ key, label })),
      vacations: Object.entries(VACATION_KINDS).map(([key, label]) => ({ key, label })),
    })),
    R('GET', /^\/api\/employees$/, HR, () => db.prepare('SELECT * FROM employees ORDER BY dismissed_at IS NOT NULL, full_name COLLATE NOCASE').all().map((e) => employeeView(e))),
    R('GET', /^\/api\/employees\/(\d+)$/, HR, ([id]) => employeeView(getEmployee(id), { full: true })),
    R('POST', /^\/api\/employees$/, HR, (_, body) => {
      const f = employeeFields(body);
      const r = db.prepare(`INSERT INTO employees (full_name, position, phone, hire_date, dismissed_at, salary, work_days_month, vacation_days_year, photo, note)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(f.full_name, f.position, f.phone, f.hire_date, f.dismissed_at, f.salary, f.work_days_month, f.vacation_days_year, f.photo, f.note);
      return new Reply(201, employeeView(getEmployee(r.lastInsertRowid), { full: true }));
    }),
    R('PUT', /^\/api\/employees\/(\d+)$/, HR, ([id], body) => {
      getEmployee(id);
      const f = employeeFields(body);
      db.prepare(`UPDATE employees SET full_name = ?, position = ?, phone = ?, hire_date = ?, dismissed_at = ?, salary = ?, work_days_month = ?,
                  vacation_days_year = ?, photo = ?, note = ? WHERE id = ?`)
        .run(f.full_name, f.position, f.phone, f.hire_date, f.dismissed_at, f.salary, f.work_days_month, f.vacation_days_year, f.photo, f.note, id);
      db.prepare('UPDATE users SET full_name = ? WHERE employee_id = ?').run(f.full_name, id); // имя в CRM то же, что в карточке
      if (f.dismissed_at && f.dismissed_at <= todayStr()) db.prepare('UPDATE users SET active = 0 WHERE employee_id = ?').run(id); // уволенный не входит в CRM
      return employeeView(getEmployee(id), { full: true });
    }),
    R('DELETE', /^\/api\/employees\/(\d+)$/, HR, ([id], _, __, me) => tx(() => {
      if (db.prepare('SELECT 1 FROM repairs WHERE master_id = ?').get(id)) throw new HttpError(409, 'У сотрудника есть заявки: его нельзя удалить. Укажите дату увольнения');
      for (const p of db.prepare('SELECT * FROM employee_payments WHERE employee_id = ?').all(id)) {
        if (p.cash_id) { assertOpen(me, db.prepare('SELECT entry_date FROM cash_entries WHERE id = ?').get(p.cash_id)?.entry_date); removeCash(p.cash_id); }
      }
      db.prepare('UPDATE users SET active = 0, employee_id = NULL WHERE employee_id = ?').run(id);
      db.prepare('DELETE FROM employees WHERE id = ?').run(id);
      return new Reply(204, null);
    })),

    // Зарплата: «Зарплата» — начисление за период (выплачивается сразу или позже), «Аванс» — выдача вперёд за период,
    // «Премия» — начисление и выплата сразу. К выплате по зарплате = начислено − авансы за этот период.
    R('POST', /^\/api\/employees\/(\d+)\/payments$/, HR, ([id], body, __, me) => tx(() => {
      const emp = getEmployee(id);
      const kind = String(body.kind ?? 'salary');
      if (!PAYMENT_KINDS[kind]) throw new HttpError(400, 'Неизвестный вид выплаты');
      const [from, to] = periodFields(body.period_from, body.period_to, 'Период');
      const amount = num(body.amount, 'Сумма', { positive: true });
      const paidAt = date(body.paid_at ?? todayStr(), kind === 'salary' ? 'Дата начисления' : 'Дата выплаты');
      const note = String(body.note ?? '').trim();
      let days = 0;
      if (kind === 'salary') {
        days = intIn(body.days ?? 0, 'Отработано дней', 0, 366);
        const limit = workDaysLimit(emp, from, to);
        if (days > limit) throw new HttpError(400, `Отработано дней не может быть больше рабочих дней в периоде: ${limit}`);
        const dup = db.prepare("SELECT period_from, period_to FROM employee_payments WHERE employee_id = ? AND kind = 'salary' AND period_from <= ? AND period_to >= ?").get(id, to, from);
        if (dup) throw new HttpError(409, `Зарплата за ${ru(dup.period_from)} – ${ru(dup.period_to)} уже начислена. Дважды за один период нельзя: аванс оформите видом «Аванс»`, 'duplicate');
        const calc = cents(emp.salary / emp.work_days_month * days);
        if (Math.abs(calc - amount) > 0.01 && !note) throw new HttpError(400, `По дням выходит ${calc} сомони. Если сумма другая, напишите в примечании почему`, 'note');
      }
      if (kind !== 'salary' && !body.account_id) throw new HttpError(400, 'Выберите счёт, с которого выдаёте деньги');
      const recId = Number(db.prepare('INSERT INTO employee_payments (employee_id, kind, period_from, period_to, days, amount, paid_at, note, paid_amount, pay_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)')
        .run(id, kind, from, to, days, amount, paidAt, note).lastInsertRowid);
      if (body.account_id) payStaff(recId, { ...body, paid_at: paidAt }, me);
      return new Reply(201, employeeView(getEmployee(id), { full: true }));
    })),
    // выплатить начисленную зарплату (к выплате = начислено − авансы)
    R('POST', /^\/api\/employee-payments\/(\d+)\/pay$/, HR, ([id], body, __, me) => tx(() => {
      const p = db.prepare('SELECT * FROM employee_payments WHERE id = ?').get(id);
      if (!p) throw new HttpError(404, 'Запись не найдена');
      payStaff(p.id, body, me);
      return employeeView(getEmployee(p.employee_id), { full: true });
    })),
    R('DELETE', /^\/api\/employee-payments\/(\d+)$/, HR, ([id], _, __, me) => tx(() => {
      const pay = db.prepare('SELECT * FROM employee_payments WHERE id = ?').get(id);
      if (!pay) return new Reply(204, null);
      assertOpen(me, pay.paid_at, pay.pay_date);
      if (pay.cash_id) removeCash(pay.cash_id); // вместе с выплатой убирается её расход в кассе
      db.prepare('DELETE FROM employee_payments WHERE id = ?').run(id);
      return new Reply(204, null);
    })),
    R('POST', /^\/api\/employees\/(\d+)\/vacations$/, HR, ([id], body, __, me) => {
      const emp = getEmployee(id);
      const kind = String(body.kind ?? 'annual');
      if (!VACATION_KINDS[kind]) throw new HttpError(400, 'Неизвестный вид отпуска');
      const [from, to] = periodFields(body.start_date, body.end_date, 'Отпуск');
      let note = String(body.note ?? '').trim();
      if (kind === 'annual') {
        const days = daysBetween(from, to) + 1;
        const left = employeeView(emp).vacation_available;
        if (days > left + 1e-9) {
          if (me.role !== 'director') throw new HttpError(403, `Отпуск ${days} дн. больше остатка (${left} дн.): оформить может только директор`, 'vacation_over');
          if (body.confirm_over !== true) throw new HttpError(409, `Отпуск ${days} дн. больше остатка (${left} дн.). Подтвердите, что разрешаете отпуск сверх остатка`, 'vacation_over');
          note = [note, `Сверх остатка (${left} дн.), разрешил ${me.full_name}`].filter(Boolean).join(' · ');
        }
      }
      db.prepare('INSERT INTO employee_vacations (employee_id, kind, start_date, end_date, note) VALUES (?, ?, ?, ?, ?)').run(id, kind, from, to, note);
      return new Reply(201, employeeView(getEmployee(id), { full: true }));
    }),
    R('DELETE', /^\/api\/employee-vacations\/(\d+)$/, HR, ([id]) => {
      db.prepare('DELETE FROM employee_vacations WHERE id = ?').run(id);
      return new Reply(204, null);
    }),
    R('POST', /^\/api\/employees\/(\d+)\/assets$/, HR, ([id], body) => {
      getEmployee(id);
      db.prepare('INSERT INTO employee_assets (employee_id, name, inventory_no, value, issued_at, note) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, str(body.name, 'Название'), String(body.inventory_no ?? '').trim(), num(body.value ?? 0, 'Стоимость'), date(body.issued_at ?? todayStr(), 'Дата выдачи'), String(body.note ?? '').trim());
      return new Reply(201, employeeView(getEmployee(id), { full: true }));
    }),
    R('PUT', /^\/api\/employee-assets\/(\d+)\/return$/, HR, ([id], body) => {
      const a = db.prepare('SELECT * FROM employee_assets WHERE id = ?').get(id);
      if (!a) throw new HttpError(404, 'Запись не найдена');
      const ret = body.returned_at === null ? null : date(body.returned_at ?? todayStr(), 'Дата возврата');
      if (ret && ret < a.issued_at) throw new HttpError(400, 'Дата возврата раньше даты выдачи');
      db.prepare('UPDATE employee_assets SET returned_at = ? WHERE id = ?').run(ret, id);
      return employeeView(getEmployee(a.employee_id), { full: true });
    }),
    R('DELETE', /^\/api\/employee-assets\/(\d+)$/, HR, ([id]) => {
      db.prepare('DELETE FROM employee_assets WHERE id = ?').run(id);
      return new Reply(204, null);
    }),
  ];

  // Выплата по записи о зарплате: расходный ордер в кассе на сумму к выплате.
  function payStaff(recId, body, me) {
    const p = db.prepare('SELECT * FROM employee_payments WHERE id = ?').get(recId);
    const emp = getEmployee(p.employee_id);
    if (p.cash_id) throw new HttpError(409, 'Эта запись уже выплачена');
    const amount = p.kind === 'salary' ? salaryDue(p) : p.amount;
    const payDate = date(body.paid_at ?? todayStr(), 'Дата выплаты');
    if (amount <= 0.005) { db.prepare('UPDATE employee_payments SET pay_date = ? WHERE id = ?').run(payDate, recId); return; } // всё уже выдано авансом
    const f = cashFields({ account_id: body.account_id, rate: body.rate, amount, entry_date: payDate, category: p.kind === 'advance' ? CAT.advance : CAT.salary,
      counterparty: emp.full_name, responsible: body.responsible || me.full_name, description: `${PAYMENT_KINDS[p.kind]}: ${emp.full_name}, период ${ru(p.period_from)} – ${ru(p.period_to)}` }, 'expense');
    assertOpen(me, f.entry_date);
    ensureFunds(db.prepare('SELECT * FROM accounts WHERE id = ?').get(f.account_id), f.amount, f.entry_date, null, body);
    checkBackdate('expense', f.entry_date, body);
    const cashId = insertCash('expense', f);
    db.prepare('UPDATE employee_payments SET cash_id = ?, paid_amount = ?, pay_date = ? WHERE id = ?').run(cashId, f.amount_tjs, f.entry_date, recId);
  }

  routes.push(...serviceRoutes({ db, tx, HttpError, Reply, str, num, date, todayStr, cents, insertCash, cashFields, ensureFunds, assertOpen, employeeView }));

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
        for (const [method, re, handler, sections] of routes) {
          const m = re.exec(pathname);
          if (method !== req.method || !m) continue;
          // Вход обязателен для всего, кроме страницы входа; каждому открыты только разделы его роли.
          if (sections !== 'public') {
            if (!me) throw new HttpError(401, 'Требуется вход', 'auth');
            if (sections !== 'any' && !sections.some((k) => can(me, k))) throw new HttpError(403, 'Нет доступа к этому разделу');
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
      if (e instanceof HttpError) return send(e.status, { error: e.message, code: e.code, ...(e.extra ? { extra: e.extra } : {}) });
      console.error(e);
      send(500, { error: 'Внутренняя ошибка сервера' });
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  createServer(createApp(openDb())).listen(port, '0.0.0.0', () => console.log(`EcoCars CRM: http://localhost:${port}`));
}
