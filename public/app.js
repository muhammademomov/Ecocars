import { initService } from './service.js';

const CURRENCY = 'сомони';
const $ = (sel) => document.querySelector(sel);
const view = $('#view');
const dialog = $('#dialog');
// replaceChildren пропускает пустые элементы (null/false), иначе в окне и на странице печатается слово «null»
for (const el of [dialog, view]) {
  const original = el.replaceChildren.bind(el);
  el.replaceChildren = (...nodes) => original(...nodes.flat().filter((n) => n != null && n !== false));
}

const fmt = (n, d = 2) => Number(n).toLocaleString('ru-RU', { maximumFractionDigits: d });
const money = (n) => `${fmt(n)} ${CURRENCY}`;

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) el.append(c);
  return el;
}

async function api(path, method = 'GET', body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json();
  if (res.status === 401 && data.code === 'auth' && !path.startsWith('/auth/')) { location.reload(); }
  if (!res.ok) { const err = new Error(data.error || 'Ошибка запроса'); err.code = data.code; err.extra = data.extra; throw err; }
  return data;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2500);
}

// Форма в модальном окне. build(form) возвращает функцию, собирающую данные.
// Кнопка сохранения показывает загрузку и не нажимается повторно, пока сервер не ответил.
function busy(btn, on) {
  btn.disabled = on;
  btn.classList.toggle('busy', on);
  btn.setAttribute('aria-busy', on ? 'true' : 'false');
}
function openForm(title, build, onSubmit, submitLabel = 'Сохранить', onCancel = null) {
  const err = h('div', { class: 'error' });
  const form = h('form', { method: 'dialog' });
  // пустые части формы (null/false) не выводим текстом
  const append = form.append.bind(form);
  form.append = (...parts) => append(...parts.filter((x) => x != null && x !== false));
  const collect = build(form);
  const submit = h('button', { type: 'submit', class: 'primary' }, submitLabel);
  form.append(err, h('div', { class: 'dialog-actions' },
    h('button', { type: 'button' }, 'Отмена'), submit));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    err.textContent = '';
    busy(submit, true);
    try {
      await onSubmit(collect());
      if (dialog.contains(form)) dialog.close();
    } catch (ex) { err.textContent = ex.message; }
    finally { busy(submit, false); }
  });
  // Защита от потери введённого: если что-то изменили, закрыть без сохранения можно только после подтверждения.
  let dirty = false;
  form.addEventListener('input', () => { dirty = true; }, { capture: true });
  form.addEventListener('change', () => { dirty = true; }, { capture: true });
  const cancelBtn = form.querySelector('.dialog-actions button[type=button]');
  const leave = () => !dirty || window.confirm('Закрыть без сохранения? Введённые данные пропадут.');
  cancelBtn.onclick = (e) => { e.stopImmediatePropagation(); if (!leave()) return; dialog.close(); onCancel?.(); };
  guardDialog = (e) => { if (dialog.contains(form) && !leave()) e.preventDefault(); };
  dialog.classList.remove('repair-dlg');
  dialog.replaceChildren(h('div', { class: 'dlg-head' }, h('h2', {}, title)), form);
  if (!dialog.open) dialog.showModal();
}
// Esc / жест «назад» на телефоне закрывает окно: проверяем, не потеряются ли данные формы.
let guardDialog = null;
dialog.addEventListener('cancel', (e) => { guardDialog?.(e); });

const field = (label, input) => h('div', { class: 'field' }, h('label', {}, label), input);

function confirmDialog(message, onYes, label = 'Удалить', { danger = true } = {}) {
  const yes = h('button', {
    class: danger ? 'primary danger' : 'primary', onclick: async () => {
      if (yes.disabled) return;
      busy(yes, true);
      try { await onYes(); if (dialog.contains(yes)) dialog.close(); } catch (e) { dialog.close(); toast(e.message); } finally { busy(yes, false); }
    },
  }, label);
  dialog.classList.remove('repair-dlg');
  dialog.replaceChildren(
    h('div', { class: 'dlg-head' }, h('h2', {}, 'Подтверждение')), h('p', {}, message),
    h('div', { class: 'dialog-actions' }, h('button', { onclick: () => dialog.close() }, 'Отмена'), yes));
  if (!dialog.open) dialog.showModal();
}

/* ---------- Даты ---------- */
const fmtDate = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('ru-RU');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(n || 0));
  return d.toISOString().slice(0, 10);
};
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/* ---------- HR: сотрудники ---------- */
let hrKinds = { payments: [], vacations: [] };
const ROLE_LIST = [['admin', 'Администратор'], ['master', 'Мастер'], ['accountant', 'Бухгалтер'], ['director', 'Директор']];
const kindLabel = (list, k) => list.find((x) => x.key === k)?.label ?? k;
const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
const avatar = (e, size = 56) => e.photo
  ? h('img', { class: 'avatar', src: e.photo, alt: e.full_name, style: `width:${size}px;height:${size}px` })
  : h('div', { class: 'avatar ph', style: `width:${size}px;height:${size}px;font-size:${Math.round(size / 2.6)}px` }, initials(e.full_name));
const fmtTenure = (days) => {
  const y = Math.floor(days / 365); const m = Math.floor((days % 365) / 30);
  return [y ? `${y} г.` : '', m ? `${m} мес.` : '', !y && !m ? `${days} дн.` : ''].filter(Boolean).join(' ');
};
const monthRange = () => {
  const n = new Date();
  const first = new Date(Date.UTC(n.getFullYear(), n.getMonth(), 1));
  const last = new Date(Date.UTC(n.getFullYear(), n.getMonth() + 1, 0));
  return [first.toISOString().slice(0, 10), last.toISOString().slice(0, 10)];
};

// Фото сжимается в браузере до 320 px, чтобы не раздувать базу.
const readPhoto = (file) => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const k = Math.min(1, 320 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
    resolve(c.toDataURL('image/jpeg', 0.85));
  };
  img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Не удалось прочитать фото')); };
  img.src = url;
});

const editEmployee = (e, after) => openForm(e ? 'Изменить сотрудника' : 'Новый сотрудник', (form) => {
  let photo = e?.photo ?? '';
  const preview = h('div', {});
  const drawPhoto = () => preview.replaceChildren(avatar({ full_name: name.value || '?', photo }, 72));
  const name = h('input', { required: true, value: e?.full_name ?? '', placeholder: 'Фамилия Имя Отчество' });
  const file = h('input', { type: 'file', accept: 'image/*' });
  file.addEventListener('change', async () => {
    if (!file.files[0]) return;
    try { photo = await readPhoto(file.files[0]); drawPhoto(); } catch (ex) { toast(ex.message); }
  });
  const dropPhoto = h('button', { type: 'button', class: 'link danger', onclick: () => { photo = ''; file.value = ''; drawPhoto(); } }, 'Убрать фото');
  name.addEventListener('input', () => { if (!photo) drawPhoto(); });
  drawPhoto();
  const f = {
    position: h('input', { value: e?.position ?? '', placeholder: 'Например: мастер-электрик' }),
    phone: h('input', { type: 'tel', value: e?.phone ?? '', placeholder: '+992 ...' }),
    hire_date: h('input', { type: 'date', required: true, value: e?.hire_date ?? today() }),
    dismissed_at: h('input', { type: 'date', value: e?.dismissed_at ?? '' }),
    salary: h('input', { type: 'number', min: 0, step: 'any', required: true, value: e?.salary ?? 0 }),
    work_days_month: h('input', { type: 'number', min: 1, max: 31, step: 1, required: true, value: e?.work_days_month ?? 26 }),
    vacation_days_year: h('input', { type: 'number', min: 0, max: 365, step: 1, required: true, value: e?.vacation_days_year ?? 24 }),
    note: h('textarea', { rows: 2 }, e?.note ?? ''),
  };
  const rate = h('div', { class: 'hint' });
  const showRate = () => { rate.textContent = `Оплата за 1 рабочий день: ${money((Number(f.salary.value) || 0) / (Number(f.work_days_month.value) || 1))}`; };
  f.salary.addEventListener('input', showRate); f.work_days_month.addEventListener('input', showRate); showRate();
  form.append(
    h('div', { class: 'photo-row' }, preview, h('div', {}, h('label', {}, 'Фото (необязательно)'), file, dropPhoto)),
    field('ФИО', name),
    h('div', { class: 'row two' }, field('Должность', f.position), field('Телефон', f.phone)),
    h('div', { class: 'row two' }, field('Принят на работу', f.hire_date), field('Уволен (если уволен)', f.dismissed_at)),
    h('div', { class: 'row two' }, field(`Зарплата в месяц, ${CURRENCY}`, f.salary), field('Рабочих дней в месяце', f.work_days_month)),
    rate,
    field('Дней отпуска в год', f.vacation_days_year), field('Примечание', f.note));
  return () => ({ full_name: name.value, photo, ...Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value])) });
}, async (data) => {
  const saved = await api(e ? `/employees/${e.id}` : '/employees', e ? 'PUT' : 'POST', data);
  toast('Сохранено');
  after(saved);
}, 'Сохранить', () => e && after(null));

function showEmployee(id) {
  const reopen = () => setTimeout(() => showEmployee(id), 0);
  api(`/employees/${id}`).then((e) => {
    const row = (label, value) => [h('div', { class: 'k' }, label), h('div', { class: 'v' }, value || '—')];
    const refresh = () => { reopen(); route(); };
    const section = (title, addLabel, onAdd) => h('div', { class: 'sec-head' }, h('label', {}, title), h('button', { type: 'button', onclick: onAdd }, addLabel));
    const del = (path, text) => h('button', { class: 'link danger', title: 'Удалить', onclick: () => confirmDialog(text, async () => { await api(path, 'DELETE'); refresh(); }) }, '✕');
    const table = (head, rows, empty) => rows.length
      ? h('div', { class: 'card' }, h('table', {}, h('thead', {}, h('tr', {}, head.map((t) => h('th', { class: t.endsWith('*') ? 'num' : '' }, t.replace('*', ''))))), h('tbody', {}, rows)))
      : h('div', { class: 'hint' }, empty);

    const accountsTJS = async () => (await api('/accounts')).filter((a) => a.active && a.currency === 'TJS');
    // Зарплата — начисление за период (сумма считается из дней; другая сумма — только с примечанием).
    // Аванс и премия выдаются сразу из кассы. К выплате по зарплате = начислено − авансы за период.
    const addPayment = async () => {
      const accts = await accountsTJS();
      let reveal = () => {};
      return openForm('Начисление и выплата', (form) => {
        const [from, to] = monthRange();
        const kind = h('select', {}, hrKinds.payments.map((k) => h('option', { value: k.key }, k.label)));
        const pf = h('input', { type: 'date', required: true, value: from });
        const pt = h('input', { type: 'date', required: true, value: to });
        const days = h('input', { type: 'number', min: 0, max: 31, step: 1, value: e.work_days_month });
        const amount = h('input', { type: 'number', min: 0, step: 'any', required: true, value: Math.round(e.daily_rate * e.work_days_month * 100) / 100 });
        const paidAt = h('input', { type: 'date', required: true, value: today() });
        const note = h('input', { placeholder: 'Необязательно' });
        const hint = h('div', { class: 'hint' });
        const payNow = h('input', { type: 'checkbox' });
        const payRow = h('label', { class: 'check' }, payNow, ' Сразу выплатить из кассы');
        const acct = h('select', {}, accts.map((a) => h('option', { value: a.id, selected: a.key === 'cash' }, a.name)));
        const acctField = field('Со счёта', acct);
        const force = h('input', { type: 'checkbox' });
        const forceRow = h('label', { class: 'check warn-row', hidden: true }, force, ' Всё равно провести, даже если на счёте не хватает денег');
        const daysField = field('Отработано дней', days);
        const dateLabel = h('label', {}, '');
        const calc = () => {
          const salary = kind.value === 'salary';
          daysField.hidden = !salary;
          payRow.hidden = !salary;
          acctField.hidden = salary && !payNow.checked;
          dateLabel.textContent = salary ? 'Дата начисления' : 'Дата выдачи';
          const byDays = Math.round(e.daily_rate * (Number(days.value) || 0) * 100) / 100;
          if (salary) {
            const manual = Math.abs((Number(amount.value) || 0) - byDays) > 0.01;
            note.required = manual;
            note.placeholder = manual ? 'Обязательно: почему сумма не по дням' : 'Необязательно';
            hint.textContent = `Оплата за день: ${money(e.daily_rate)} · ${days.value || 0} дн. = ${money(byDays)}${manual ? ' · сумма изменена вручную' : ''}`;
          } else { note.required = false; hint.textContent = kind.value === 'advance' ? 'Аванс вычтется из зарплаты за этот период.' : 'Премия начисляется и выдаётся сразу.'; }
        };
        days.addEventListener('input', () => { amount.value = Math.round(e.daily_rate * (Number(days.value) || 0) * 100) / 100; calc(); });
        amount.addEventListener('input', calc); kind.addEventListener('change', calc); payNow.addEventListener('change', calc);
        calc();
        form.append(field('Вид', kind),
          h('div', { class: 'row two' }, field('Период с', pf), field('по', pt)),
          h('div', { class: 'row two' }, daysField, field(`Сумма, ${CURRENCY}`, amount)),
          hint, h('div', { class: 'row two' }, h('div', { class: 'field' }, dateLabel, paidAt), field('Примечание', note)),
          payRow, acctField, forceRow);
        reveal = (code) => { if (code === 'balance') forceRow.hidden = false; };
        return () => ({ force: force.checked, kind: kind.value, period_from: pf.value, period_to: pt.value, days: days.value || 0, amount: amount.value, paid_at: paidAt.value, note: note.value,
          account_id: kind.value !== 'salary' || payNow.checked ? Number(acct.value) : '' });
      }, async (d) => {
        try { await api(`/employees/${id}/payments`, 'POST', d); } catch (err) { reveal(err.code); throw err; }
        toast(d.account_id ? 'Записано и проведено в кассе' : 'Зарплата начислена: выплатите её кнопкой «Выплатить»'); reopen(); route();
      }, 'Записать', reopen);
    };
    const payOut = async (p) => {
      const accts = await accountsTJS();
      let reveal = () => {};
      openForm(`Выплатить зарплату: ${e.full_name}`, (form) => {
        const acct = h('select', {}, accts.map((a) => h('option', { value: a.id, selected: a.key === 'cash' }, a.name)));
        const date = h('input', { type: 'date', required: true, value: today() });
        const force = h('input', { type: 'checkbox' });
        const forceRow = h('label', { class: 'check warn-row', hidden: true }, force, ' Всё равно провести, даже если на счёте не хватает денег');
        form.append(h('p', {}, `Период ${fmtDate(p.period_from)} – ${fmtDate(p.period_to)}: начислено ${money(p.amount)}, авансы ${money(p.advances)}.`),
          h('div', { class: 'pay-sum' }, h('div', { class: 'muted' }, 'К выплате'), h('div', { class: 'big' }, money(p.due))),
          h('div', { class: 'row two' }, field('Со счёта', acct), field('Дата выплаты', date)), forceRow);
        reveal = (code) => { if (code === 'balance') forceRow.hidden = false; };
        return () => ({ account_id: Number(acct.value), paid_at: date.value, force: force.checked });
      }, async (d) => { try { await api(`/employee-payments/${p.id}/pay`, 'POST', d); } catch (err) { reveal(err.code); throw err; } toast('Зарплата выплачена'); reopen(); route(); }, 'Выплатить', reopen);
    };

    const addVacation = () => {
      let reveal = () => {};
      openForm('Новый отпуск', (form) => {
        const kind = h('select', {}, hrKinds.vacations.map((k) => h('option', { value: k.key }, k.label)));
        const a = h('input', { type: 'date', required: true, value: today() });
        const b = h('input', { type: 'date', required: true, value: today() });
        const note = h('input', { placeholder: 'Необязательно' });
        const hint = h('div', { class: 'hint' });
        const over = h('input', { type: 'checkbox' });
        const overRow = h('label', { class: 'check warn-row', hidden: true }, over, ' Разрешаю отпуск сверх остатка (подтверждение директора)');
        const calc = () => {
          const n = daysBetween(a.value, b.value) + 1;
          const more = kind.value === 'annual' && n > e.vacation_available;
          hint.textContent = n > 0 ? `Дней: ${n} · доступно ${fmt(e.vacation_available, 1)} дн.${more ? ' — больше остатка, нужно разрешение директора' : ''}` : 'Дата окончания раньше начала';
          hint.className = more ? 'error' : 'hint';
        };
        a.addEventListener('input', calc); b.addEventListener('input', calc); kind.addEventListener('change', calc); calc();
        form.append(field('Вид', kind), h('div', { class: 'row two' }, field('С', a), field('По (включительно)', b)), hint, field('Примечание', note), overRow);
        reveal = (code) => { if (code === 'vacation_over' && me.role === 'director') overRow.hidden = false; };
        return () => ({ kind: kind.value, start_date: a.value, end_date: b.value, note: note.value, confirm_over: over.checked });
      }, async (d) => { try { await api(`/employees/${id}/vacations`, 'POST', d); } catch (err) { reveal(err.code); throw err; } toast('Отпуск записан'); reopen(); route(); }, 'Записать', reopen);
    };

    // Вход в CRM: логин, роль и пароль задаются здесь, в карточке сотрудника (только директор).
    const editLogin = () => openForm(e.login ? 'Вход в CRM' : 'Дать вход в CRM', (form) => {
      const login = h('input', { required: true, value: e.login?.login ?? '', autocomplete: 'off', placeholder: 'латиницей, например bahtiyor' });
      const role = h('select', {}, ROLE_LIST.map(([k, l]) => h('option', { value: k, selected: (e.login?.role ?? (/мастер/i.test(e.position) ? 'master' : 'admin')) === k }, l)));
      const pass = h('input', { type: 'text', autocomplete: 'new-password', required: !e.login, placeholder: e.login ? 'Пусто — не менять. Новый пароль — сброс' : 'Не короче 4 символов' });
      const active = h('input', { type: 'checkbox', checked: e.login ? e.login.active : true });
      const roleHint = h('div', { class: 'hint' });
      const ROLE_HINT = { director: 'Видит всё, меняет любой статус вручную, раздаёт доступы.', admin: 'Заявки, клиенты, касса (к оплате, ПКО и РКО), документы, SMS. Без бухгалтерии и зарплат.',
        master: 'Только свои машины: осмотр, накладная, «Ждём запчасти», «Сделано». Данных клиента не видит.', accountant: 'Касса, счета, ОПиУ, ДДС, баланс, ОС, зарплата. Заявки только смотрит.' };
      const showHint = () => { roleHint.textContent = ROLE_HINT[role.value]; };
      role.addEventListener('change', showHint); showHint();
      form.append(h('div', { class: 'row two' }, field('Логин', login), field('Роль', role)), roleHint, field(e.login ? 'Новый пароль (сброс)' : 'Пароль', pass),
        h('label', { class: 'check' }, active, ' Может входить в CRM'));
      return () => ({ login: login.value, role: role.value, password: pass.value, active: active.checked });
    }, async (d) => { await api(`/employees/${id}/login`, 'PUT', d); toast('Вход сохранён'); reopen(); }, 'Сохранить', reopen);

    const addAsset = () => openForm('Выдать основное средство', (form) => {
      const name = h('input', { required: true, placeholder: 'Например: ноутбук, телефон, инструмент' });
      const inv = h('input', { placeholder: 'Необязательно' });
      const value = h('input', { type: 'number', min: 0, step: 'any', value: 0 });
      const issued = h('input', { type: 'date', required: true, value: today() });
      const note = h('input', { placeholder: 'Необязательно' });
      form.append(field('Название', name), h('div', { class: 'row two' }, field('Инвентарный номер', inv), field(`Стоимость, ${CURRENCY}`, value)),
        h('div', { class: 'row two' }, field('Дата выдачи', issued), field('Примечание', note)));
      return () => ({ name: name.value, inventory_no: inv.value, value: value.value, issued_at: issued.value, note: note.value });
    }, async (d) => { await api(`/employees/${id}/assets`, 'POST', d); toast('Записано'); reopen(); route(); }, 'Выдать', reopen);

    dialog.replaceChildren(
      h('div', { class: 'emp-head' }, avatar(e, 84), h('div', {},
        h('h2', { style: 'margin:0' }, e.full_name),
        h('div', { class: 'muted' }, e.position || 'Должность не указана'),
        e.status === 'dismissed' ? h('span', { class: 'badge s-cancelled' }, `Уволен ${fmtDate(e.dismissed_at)}`) : h('span', { class: 'badge s-paid' }, 'Работает'))),
      h('div', { class: 'card-grid', style: 'margin-top:14px' },
        ...row('Телефон', e.phone), ...row('Принят', fmtDate(e.hire_date)),
        ...row(e.status === 'dismissed' ? 'Проработал' : 'Работает', `${e.work_days} дн. (${fmtTenure(e.work_days)})`),
        ...row('Зарплата в месяц', h('b', {}, money(e.salary))),
        ...row('Оплата за 1 день', `${money(e.daily_rate)} (÷ ${e.work_days_month} раб. дн.)`),
        ...row('Начислено / выплачено', `${money(e.accrued_total)} / ${money(e.paid_total)}`),
        ...row(e.salary_debt < 0 ? 'Выдано авансом' : 'Долг по зарплате', h('b', { class: e.salary_debt > 0.005 ? 'late' : '' }, money(Math.abs(e.salary_debt)))),
        ...(me.sections.includes('access') ? row('Вход в CRM', h('span', {}, e.login ? `${e.login.login} · ${ROLE_LIST.find(([k]) => k === e.login.role)?.[1] ?? e.login.role}${e.login.active ? '' : ' · отключён'} ` : 'нет входа ',
          h('button', { type: 'button', class: 'link', onclick: editLogin }, e.login ? 'Изменить / сбросить пароль' : 'Дать вход'))) : []),
        ...row('Отпуск', `начислено ${fmt(e.vacation_accrued, 1)}, использовано ${e.vacation_used}, остаток ${fmt(e.vacation_balance, 1)} дн.${e.vacation_planned ? ` Запланировано ещё ${e.vacation_planned} дн.` : ''} Доступно: ${fmt(e.vacation_available, 1)} дн.`),
        ...row('Основные средства', `${e.assets_on_hand} шт. на сумму ${money(e.assets_value)}`),
        ...(e.note ? row('Примечание', e.note) : [])),

      section('Зарплата, авансы, премии', '+ Начислить / выдать', addPayment),
      table(['Дата', 'Вид', 'Период', 'Дней*', 'Сумма*', 'Выплачено', ''], e.payments.map((p) => h('tr', {},
        h('td', {}, fmtDate(p.paid_at)), h('td', {}, kindLabel(hrKinds.payments, p.kind), p.note ? h('div', { class: 'muted' }, p.note) : null),
        h('td', {}, `${fmtDate(p.period_from)} – ${fmtDate(p.period_to)}`), h('td', { class: 'num' }, p.kind === 'salary' ? String(p.days) : '—'),
        h('td', { class: 'num strong' }, fmt(p.amount), p.kind === 'salary' && p.advances ? h('div', { class: 'muted' }, `авансы −${fmt(p.advances)}`) : null),
        h('td', {}, p.cash_number ? h('div', {}, `${fmt(p.paid)} · ${p.cash_number}`) : p.pay_date ? h('div', {}, `${fmt(p.paid)} · ${fmtDate(p.pay_date)}`) : null,
          p.kind === 'salary' && !p.cash_id && p.due > 0.005 ? h('button', { type: 'button', class: 'primary small', onclick: () => payOut(p) }, `Выплатить ${fmt(p.due)}`) : null),
        h('td', {}, del(`/employee-payments/${p.id}`, 'Удалить эту запись? Её расход в кассе тоже будет удалён или аннулирован.')))), 'Начислений пока нет'),

      section('Отпуска', '+ Отпуск', addVacation),
      table(['Вид', 'Период', 'Дней*', ''], e.vacations.map((v) => h('tr', {},
        h('td', {}, kindLabel(hrKinds.vacations, v.kind)), h('td', {}, `${fmtDate(v.start_date)} – ${fmtDate(v.end_date)}`),
        h('td', { class: 'num' }, String(v.days)), h('td', {}, del(`/employee-vacations/${v.id}`, 'Удалить эту запись об отпуске?')))), 'Отпусков пока нет'),

      section('Основные средства', '+ Выдать', addAsset),
      table(['Название', 'Выдано', 'Стоимость*', 'Статус', ''], e.assets.map((a) => h('tr', {},
        h('td', {}, h('div', {}, a.name), a.inventory_no ? h('div', { class: 'muted' }, `№ ${a.inventory_no}`) : null),
        h('td', {}, fmtDate(a.issued_at)), h('td', { class: 'num' }, fmt(a.value)),
        h('td', {}, a.returned_at
          ? h('span', { class: 'muted' }, `Возвращено ${fmtDate(a.returned_at)}`)
          : h('button', { class: 'link', onclick: async () => { await api(`/employee-assets/${a.id}/return`, 'PUT', {}); refresh(); } }, 'Вернуть')),
        h('td', {}, del(`/employee-assets/${a.id}`, `Удалить запись «${a.name}»?`)))), 'Ничего не выдано'),

      h('div', { class: 'dialog-actions' },
        h('button', { class: 'danger', onclick: () => confirmDialog(`Удалить сотрудника «${e.full_name}» со всей историей?`, async () => { await api(`/employees/${id}`, 'DELETE'); toast('Удалено'); route(); }) }, 'Удалить'),
        h('div', { style: 'flex:1' }),
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { class: 'primary', onclick: () => editEmployee(e, () => { reopen(); route(); }) }, 'Изменить')));
    dialog.classList.add('wide');
    if (!dialog.open) dialog.showModal();
  }).catch((ex) => toast(ex.message));
}

async function renderEmployees() {
  const employees = await api('/employees');
  const filter = { q: '', status: 'active' };
  const grid = h('div', { class: 'emp-grid' });
  const summary = h('div', { class: 'summary' });
  const draw = () => {
    const q = filter.q.trim().toLowerCase();
    const rows = employees.filter((e) => (!filter.status || e.status === filter.status)
      && (!q || [e.full_name, e.position, e.phone].some((v) => v.toLowerCase().includes(q))));
    const active = rows.filter((e) => e.status === 'active');
    summary.textContent = `Сотрудников: ${rows.length} · фонд зарплаты в месяц: ${money(active.reduce((t, e) => t + e.salary, 0))}`;
    grid.replaceChildren(...(rows.length ? rows.map((e) => h('div', { class: `emp-card${e.status === 'dismissed' ? ' off' : ''}`, onclick: () => showEmployee(e.id) },
      avatar(e, 64),
      h('div', { class: 'emp-info' },
        h('div', { class: 'strong' }, e.full_name),
        h('div', { class: 'muted' }, e.position || '—'),
        h('div', {}, money(e.salary), ' / мес.'),
        h('div', { class: 'muted' }, `Стаж: ${fmtTenure(e.work_days)} · отпуск: ${fmt(e.vacation_balance, 1)} дн.`),
        e.status === 'dismissed' ? h('span', { class: 'badge s-cancelled' }, 'Уволен') : null))) : [h('div', { class: 'empty' }, employees.length ? 'По вашему запросу ничего не найдено.' : 'Сотрудников пока нет. Нажмите «Добавить сотрудника».')]));
  };
  const search = h('input', { type: 'search', placeholder: 'Поиск: ФИО, должность, телефон' });
  search.addEventListener('input', () => { filter.q = search.value; draw(); });
  const status = h('select', {}, [['active', 'Работают'], ['dismissed', 'Уволенные'], ['', 'Все']].map(([v, l]) => h('option', { value: v }, l)));
  status.addEventListener('change', () => { filter.status = status.value; draw(); });
  view.replaceChildren(
    h('h1', {}, 'Сотрудники'),
    h('p', { class: 'sub-title' }, `Карточки сотрудников: зарплата, стаж, отпуск и основные средства. Суммы в ${CURRENCY}`),
    h('div', { class: 'toolbar' }, h('div', { class: 'spacer' }),
      h('button', { class: 'primary', onclick: () => editEmployee(null, (saved) => { route(); if (saved) setTimeout(() => showEmployee(saved.id), 0); }) }, '+ Добавить сотрудника')),
    h('div', { class: 'filters' }, search, status),
    summary, grid);
  draw();
}

/* ---------- Бухгалтерия: касса ---------- */
let cashMeta = { methods: [], categories: { income: [], expense: [] } };
const methodLabel = (k) => cashMeta.methods.find((m) => m.key === k)?.label ?? k;
const cashFilter = { q: '', kind: '', method: '', currency: '', responsible: '', category: '', from: '', to: '' };
const signed = (e) => (e.kind === 'income' ? e.amount_tjs : -e.amount_tjs); // в сомони: отчёты считаются в базовой валюте
const cur = (c) => (c === 'TJS' || !c ? CURRENCY : c);
const moneyIn = (n, c) => `${fmt(n)} ${cur(c)}`;
const cashSum = (list) => list.reduce((t, e) => t + signed(e), 0);

async function renderCash() {
  const [entries, meta, accounts, transfers, rates, employees] = await Promise.all(['/cash', '/cash/meta', '/accounts', '/transfers', '/rates', '/employees']
    .map((p) => (p === '/employees' && !me.sections.includes('staff') ? Promise.resolve([]) : api(p))));
  cashMeta = meta;
  const people = [...new Set([...entries.map((e) => e.responsible), ...employees.filter((e) => e.status === 'active').map((e) => e.full_name), me.full_name])]
    .filter(Boolean).sort((a, b) => a.localeCompare(b, 'ru'));

  const edit = (kind, e) => {
    const income = kind === 'income';
    let reveal = () => {};
    return openForm(`${e ? 'Изменить' : 'Новый'} ${income ? 'приходный' : 'расходный'} ордер${e ? ` ${e.number}` : ''}`, (form) => {
      const date = h('input', { type: 'date', required: true, value: e?.entry_date ?? today() });
      const amount = h('input', { type: 'number', min: 0, step: 'any', required: true, value: e?.amount ?? '' });
      const NEW = '__new__';
      const known = cashMeta.categories[kind];
      const category = h('select', { required: true }, h('option', { value: '' }, '— выберите статью —'),
        known.map((c) => h('option', { value: c, selected: e?.category === c }, c)),
        e?.category && !known.includes(e.category) ? h('option', { value: e.category, selected: true }, e.category) : null,
        h('option', { value: NEW }, '➕ Новая статья…'));
      const newCategory = h('input', { maxlength: 60, placeholder: `Название новой статьи ${income ? 'прихода' : 'расхода'}`, style: 'margin-top:6px;display:none' });
      const catHint = h('div', { class: 'hint' });
      const S = cashMeta.special ?? {};
      const CAT_HINT = { [S.founderIn]: 'Идёт в капитал (баланс), а не в доход ОПиУ.', [S.dividends]: 'Выплата из прибыли: уменьшает капитал, в расходы ОПиУ не входит.',
        [S.refund]: 'Возврат денег клиенту. Возврат по заявке оформляется в самой заявке при отказе.', [S.parts]: 'Запчасти идут на склад, в расходы — через себестоимость проданного.',
        [S.asset]: 'Покупка оборудования: в основные средства, в расходы — через амортизацию.', [S.salary]: 'Зарплату лучше выдавать из карточки сотрудника: так она гасит долг по зарплате.' };
      category.addEventListener('change', () => {
        const isNew = category.value === NEW;
        newCategory.style.display = isNew ? '' : 'none';
        newCategory.required = isNew;
        catHint.textContent = CAT_HINT[category.value] ?? '';
        if (isNew) newCategory.focus();
      });
      catHint.textContent = CAT_HINT[e?.category] ?? '';
      // Оплата клиента по заявке: статья «Предоплата / Доплата / Оплата за ремонт» + номер заявки. Деньги попадут в заявку и в историю клиента.
      const PAY_CATS = ['Предоплата за ремонт', 'Доплата за запчасти', 'Оплата за ремонт'];
      const repairSel = h('select', {}, h('option', { value: '' }, '— выберите заявку —'));
      const repairField = h('div', { class: 'field', hidden: true }, h('label', {}, 'Заявка'), repairSel,
        h('div', { class: 'hint' }, 'Оплата запишется в заявку и в историю клиента. Предоплата сама отправит машину мастеру в ремонт.'));
      let repairsLoaded = false;
      const syncRepair = async () => {
        const on = income && !e && PAY_CATS.includes(category.value);
        repairField.hidden = !on; repairSel.required = on;
        if (!on || repairsLoaded) return;
        repairsLoaded = true;
        const list = await api('/repairs').catch(() => api('/repairs?pay=1')).catch(() => []);
        repairSel.append(...list.filter((r) => r.status !== 'refused' && (r.balance ?? r.due) > 0.005)
          .map((r) => h('option', { value: r.id, 'data-client': r.client_name, 'data-due': r.due || r.balance },
            `№${r.id} · ${r.client_name} · ${r.car.title}${r.car.plate ? ` ${r.car.plate}` : ''} · ${r.due ? `к оплате ${money(r.due)}` : `остаток ${money(r.balance)}`}`)));
      };
      category.addEventListener('change', syncRepair);
      repairSel.addEventListener('change', () => {
        const o = repairSel.selectedOptions[0];
        if (o?.value) { counterparty.value = o.dataset.client ?? ''; if (!amount.value) amount.value = o.dataset.due ?? ''; }
      });
      const counterparty = h('input', { value: e?.counterparty ?? '', placeholder: income ? 'От кого деньги' : 'Кому заплатили (необязательно)' });
      const responsible = h('input', { required: true, value: e?.responsible ?? me.full_name, list: 'dl-cash-people', placeholder: income ? 'Кто принял' : 'Кто отвечает за расход' });
      const usable = accounts.filter((a) => a.active || a.id === e?.account_id);
      const baseOf = (a) => a.name.replace(/\s+[A-Z]{3}$/, '');
      const bases = [];
      for (const a of usable) if (!bases.some((b) => baseOf(b) === baseOf(a))) bases.push(a);
      const current = e ? accounts.find((a) => a.id === e.account_id) : null;
      const currencySel = h('select', {}, ['TJS', 'USD', 'EUR', 'RUB', 'CNY', ...accounts.map((a) => a.currency)].filter((c, i, l) => l.indexOf(c) === i)
        .map((c) => h('option', { value: c, selected: c === (current?.currency ?? 'TJS') }, c === 'TJS' ? 'Сомони (TJS)' : c === 'USD' ? 'Доллар (USD)' : c === 'EUR' ? 'Евро (EUR)' : c === 'RUB' ? 'Рубль (RUB)' : c === 'CNY' ? 'Юань (CNY)' : c)));
      const method = h('select', {}, bases.map((a) => h('option', { value: a.id, selected: current ? baseOf(a) === baseOf(current) : a === bases[0] }, baseOf(a))));
      const rateFor = (c) => (c === 'TJS' ? 1 : (rates.find((r) => r.currency === c)?.rate ?? accounts.find((a) => a.currency === c)?.rate ?? ''));
      const account = () => {
        const base = accounts.find((a) => a.id === Number(method.value));
        const c = currencySel.value;
        if (!base) return null;
        return accounts.find((a) => baseOf(a) === baseOf(base) && a.currency === c) ?? { id: base.id, currency: c, rate: rateFor(c) };
      };
      const rate = h('input', { type: 'number', min: 0, step: 'any', value: e?.rate && e.rate !== 1 ? e.rate : rateFor(currencySel.value) });
      const rateField = field('Курс', rate);
      const amountLabel = h('label', {}, '');
      const tjs = () => (Number(amount.value) || 0) * (account()?.currency === 'TJS' ? 1 : Number(rate.value) || 0);
      const convHint = h('div', { class: 'hint' });
      const syncAccount = () => {
        const a = account();
        const foreign = a && a.currency !== 'TJS';
        rateField.style.display = foreign ? '' : 'none';
        rateField.querySelector('label').textContent = foreign ? `Курс: сомони за 1 ${a.currency}` : 'Курс';
        amountLabel.textContent = `Сумма, ${cur(a?.currency)}`;
        convHint.textContent = foreign ? `≈ ${money(tjs())} по курсу ${fmt(Number(rate.value) || 0, 4)}` : '';
      };
      const description = h('textarea', { rows: 2, placeholder: income ? 'Необязательно: за что, комментарий' : 'Для чего этот расход' }, e?.description ?? '');
      // «всё равно провести» (нет денег на счёте) и «задним числом» появляются, только когда сервер об этом предупредил
      const force = h('input', { type: 'checkbox' });
      const forceRow = h('label', { class: 'check warn-row', hidden: true }, force, ' Всё равно провести, даже если на счёте не хватает денег');
      const back = h('input', { type: 'checkbox' });
      const backRow = h('label', { class: 'check warn-row', hidden: true }, back, ' Провести задним числом (номер будет по порядку ввода)');
      method.addEventListener('change', () => { const a = account(); if (a && a.currency !== 'TJS') rate.value = a.rate ?? rateFor(a.currency); syncAccount(); });
      currencySel.addEventListener('change', () => { const a = account(); if (a && a.currency !== 'TJS') rate.value = a.rate ?? rateFor(a.currency); syncAccount(); });
      rate.addEventListener('input', syncAccount);
      amount.addEventListener('input', syncAccount);
      form.append(
        h('div', { class: 'row two' }, field('Дата', date), h('div', { class: 'field' }, amountLabel, amount)),
        h('div', { class: 'row two' }, h('div', { class: 'field' }, h('label', {}, income ? 'Куда пришли деньги' : 'Откуда деньги'), method), field('Валюта', currencySel)),
        rateField, convHint,
        h('div', { class: 'field' }, h('label', {}, 'Статья'), category, newCategory, catHint),
        repairField,
        field(income ? 'От кого' : 'Получатель', counterparty),
        field(income ? 'Кто принял' : 'Ответственный', responsible),
        field('Описание', description),
        forceRow, backRow,
        h('datalist', { id: 'dl-cash-people' }, people.map((n) => h('option', { value: n }))));
      reveal = (code) => { if (code === 'balance') forceRow.hidden = false; if (code === 'backdate') backRow.hidden = false; };
      syncAccount();
      return () => ({ repair_id: repairField.hidden ? null : Number(repairSel.value) || null, kind, entry_date: date.value, amount: amount.value, category: category.value === NEW ? newCategory.value : category.value, account_id: account()?.id ?? Number(method.value),
        currency: currencySel.value, rate: currencySel.value === 'TJS' ? 1 : rate.value, counterparty: counterparty.value, responsible: responsible.value, description: description.value,
        force: force.checked, backdate_ok: back.checked });
    }, async (data) => {
      if (data.repair_id) {
        if (data.currency !== 'TJS') throw new Error('Оплату по заявке принимайте в сомони');
        if (data.entry_date !== today()) throw new Error('Оплата по заявке проводится сегодняшним числом');
        const out = await api(`/repairs/${data.repair_id}/pay`, 'POST', { account_id: data.account_id, amount: data.amount, category: data.category, note: data.description });
        toast(`${out.receipt.number}: оплата по заявке №${data.repair_id}. Заявка: ${out.status_label}`);
        route();
        return;
      }
      try { await api(e ? `/cash/${e.id}` : '/cash', e ? 'PUT' : 'POST', data); } catch (err) { reveal(err.code); throw err; }
      toast('Сохранено');
      route();
    });
  };

  // Закрытие периода: бухгалтер закрывает месяц, дальше ордера за него меняет только директор.
  const closePeriod = () => openForm('Закрыть период', (form) => {
    const d = new Date(); d.setDate(0);
    const month = h('input', { type: 'month', required: true, value: d.toISOString().slice(0, 7) });
    form.append(h('p', {}, meta.closed_until ? `Сейчас закрыто по ${fmtDate(meta.closed_until)}.` : 'Закрытых периодов пока нет.'),
      field('Закрыть месяц (включительно)', month),
      h('div', { class: 'hint' }, 'После закрытия ордера, перемещения и выплаты за этот месяц и раньше сможет изменить только директор.'));
    return () => ({ month: month.value });
  }, async (d) => { await api('/periods/close', 'POST', d); toast('Период закрыт'); route(); }, 'Закрыть период');
  const reopenPeriod = () => openForm('Открыть период', (form) => {
    const month = h('input', { type: 'month', required: true, value: (meta.closed_until ?? today()).slice(0, 7) });
    form.append(field('Открыть начиная с месяца', month), h('div', { class: 'hint' }, 'Этот месяц и все после него снова можно будет менять.'));
    return () => ({ month: month.value });
  }, async (d) => { await api('/periods/reopen', 'POST', d); toast('Период открыт'); route(); }, 'Открыть');

  const show = (e) => {
    const income = e.kind === 'income';
    const row = (label, value) => [h('div', { class: 'k' }, label), h('div', { class: 'v' }, value || '—')];
    dialog.replaceChildren(
      h('h2', {}, `${income ? 'Приходный' : 'Расходный'} кассовый ордер ${e.number}`),
      h('div', { class: 'card-grid' },
        ...row('Дата', fmtDate(e.entry_date)), ...row('Сумма', h('b', { class: income ? 'pos' : 'late' }, `${income ? '+' : '−'}${moneyIn(e.amount, e.currency)}`)),
        ...(e.currency !== 'TJS' ? row('В сомони', `${money(e.amount_tjs)} по курсу ${fmt(e.rate, 4)}`) : []),
        ...row('Статья', e.category), ...row(income ? 'От кого' : 'Получатель', e.counterparty),
        ...row(income ? 'Агент (куратор)' : 'Ответственный', e.responsible), ...row('Счёт', e.account_name),
        ...(e.repair_id ? row('Заявка', h('a', { href: '#/repairs', class: 'xlink', onclick: (ev) => { ev.preventDefault(); dialog.close(); svc.openRepair(e.repair_id); } }, `№${e.repair_id}`)) : []),
        ...(e.annulled ? row('Статус', h('b', { class: 'late' }, 'Аннулирован')) : []),
        ...row('Описание', e.description)),
      h('div', { class: 'dialog-actions' },
        e.annulled ? null : h('button', { class: 'danger', onclick: () => confirmDialog(`Удалить ордер ${e.number}? Если это не последний номер, ордер будет аннулирован: номер останется, сумма станет 0.`, async () => { const out = await api(`/cash/${e.id}`, 'DELETE'); toast(out?.result === 'annulled' ? 'Ордер аннулирован' : 'Удалено'); route(); }) }, 'Удалить'),
        h('div', { style: 'flex:1' }),
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        e.annulled || e.repair_id ? null : h('button', { class: 'primary', onclick: () => { dialog.close(); edit(e.kind, e); } }, 'Изменить')));
    dialog.showModal();
  };

  // фильтр по счетам: банк (все его валюты вместе) и, если нужно, валюта
  const bankOf = (a) => a.name.replace(/\s+[A-Z]{3}$/, '');
  const accountMatches = (id) => {
    if (!cashFilter.method && !cashFilter.currency) return true;
    const a = accounts.find((x) => x.id === id);
    return !!a && (!cashFilter.method || bankOf(a) === cashFilter.method) && (!cashFilter.currency || a.currency === cashFilter.currency);
  };
  const matches = (e) => {
    const q = cashFilter.q.trim().toLowerCase();
    if (q && ![e.number, e.description, e.counterparty, e.category, e.responsible].some((v) => v.toLowerCase().includes(q))) return false;
    if (cashFilter.kind && e.kind !== cashFilter.kind) return false; // «Только перемещения» скрывает обычные ордера
    if (!accountMatches(e.account_id)) return false;
    if (cashFilter.responsible && e.responsible !== cashFilter.responsible) return false;
    if (cashFilter.category && e.category !== cashFilter.category) return false;
    if (cashFilter.from && e.entry_date < cashFilter.from) return false;
    if (cashFilter.to && e.entry_date > cashFilter.to) return false;
    return true;
  };

  const tiles = h('div', { class: 'tiles' });
  const methodsBox = h('div', { class: 'method-bal' });
  const tableBox = h('div', { class: 'card' });
  const summary = h('div', { class: 'summary' });

  // Перемещение между счетами: не доход и не расход
  const showTransfer = (t) => {
    const row = (label, value) => [h('div', { class: 'k' }, label), h('div', { class: 'v' }, value || '—')];
    dialog.replaceChildren(
      h('h2', {}, `Перемещение ${t.number}`),
      h('div', { class: 'card-grid' },
        ...row('Дата', fmtDate(t.entry_date)), ...row('Откуда', t.from_name), ...row('Куда', t.to_name),
        ...row('Списано', moneyIn(t.amount_from, t.from_currency)), ...row('Зачислено', h('b', {}, moneyIn(t.amount_to, t.to_currency))),
        ...(t.from_currency !== t.to_currency ? row('Курс', `${fmt(t.rate, 4)} сомони за 1 ${t.from_currency === 'TJS' ? t.to_currency : t.from_currency}`) : []),
        ...row('Ответственный', t.responsible), ...row('Примечание', t.note)),
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'danger', onclick: () => confirmDialog(`Удалить перемещение ${t.number}? Остатки на счетах вернутся.`, async () => { await api(`/transfers/${t.id}`, 'DELETE'); toast('Удалено'); route(); }) }, 'Удалить'),
        h('div', { style: 'flex:1' }),
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { class: 'primary', onclick: () => { dialog.close(); transferForm(accounts, t, () => route()); } }, 'Изменить')));
    dialog.showModal();
  };
  const transferMatches = (t) => {
    const q = cashFilter.q.trim().toLowerCase();
    if (q && ![t.number, t.note, t.from_name, t.to_name, t.responsible].some((v) => (v ?? '').toLowerCase().includes(q))) return false;
    if (cashFilter.kind && cashFilter.kind !== 'transfer') return false;
    if (cashFilter.category) return false;
    if (!accountMatches(t.from_account_id) && !accountMatches(t.to_account_id)) return false;
    if (cashFilter.responsible && t.responsible !== cashFilter.responsible) return false;
    if (cashFilter.from && t.entry_date < cashFilter.from) return false;
    if (cashFilter.to && t.entry_date > cashFilter.to) return false;
    return true;
  };

  const draw = () => {
    const upToDate = entries.filter((e) => e.entry_date <= today()); // будущие ордера в остаток ещё не входят
    const income = upToDate.filter((e) => e.kind === 'income');
    const expense = upToDate.filter((e) => e.kind === 'expense');
    const allMoney = accounts.reduce((t, a) => t + a.value, 0);
    tiles.replaceChildren(
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Приход (дебет)'), h('div', { class: 'tile-value' }, money(income.reduce((t, e) => t + e.amount_tjs, 0))), h('div', { class: 'tile-sub' }, `${income.length} ордеров, в сомони`)),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Расход (кредит)'), h('div', { class: 'tile-value neg' }, money(expense.reduce((t, e) => t + e.amount_tjs, 0))), h('div', { class: 'tile-sub' }, `${expense.length} ордеров, в сомони`)),
      h('div', { class: `tile${allMoney < 0 ? ' bad' : ''}` }, h('div', { class: 'tile-label' }, 'Деньги на всех счетах'), h('div', { class: 'tile-value' }, money(allMoney)), h('div', { class: 'tile-sub' }, 'в сомони по текущему курсу')));
    methodsBox.replaceChildren(...accounts.filter((a) => Math.abs(a.balance) > 0.005).map((a) =>
      h('a', { class: 'method-chip', href: '#/accounts' }, h('span', {}, a.name), h('b', { class: a.balance < 0 ? 'late' : '' }, moneyIn(a.balance, a.currency)))));
    const rows = entries.filter(matches);
    const trows = transfers.filter(transferMatches);
    const merged = [...rows.map((e) => ({ d: e.entry_date, id: e.id, e })), ...trows.map((t) => ({ d: t.entry_date, id: t.id + 1e6, t }))]
      .sort((x, y) => y.d.localeCompare(x.d) || y.id - x.id);
    summary.textContent = `Найдено: ${rows.length + trows.length} из ${entries.length + transfers.length} · приход ${money(rows.filter((e) => e.kind === 'income').reduce((t, e) => t + e.amount_tjs, 0))} · расход ${money(rows.filter((e) => e.kind === 'expense').reduce((t, e) => t + e.amount_tjs, 0))} · итог ${money(cashSum(rows))}` + (trows.length ? ` · перемещений: ${trows.length} (в итог не входят)` : '');
    tableBox.replaceChildren(merged.length
      ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Ордер'), h('th', {}, 'Тип'), h('th', {}, 'Описание'), h('th', {}, 'Ответственный'), h('th', {}, 'Счёт'), h('th', { class: 'num' }, 'Сумма'))),
        h('tbody', {}, merged.map(({ e, t }) => (e
          ? h('tr', { class: 'clickable', onclick: () => show(e) },
            h('td', {}, h('div', {}, e.number), h('div', { class: 'muted' }, fmtDate(e.entry_date))),
            h('td', {}, h('span', { class: `badge ${e.kind === 'income' ? 's-paid' : 's-cancelled'}` }, e.kind === 'income' ? 'Приход' : 'Расход')),
            h('td', { class: 'wrap' }, h('div', {}, e.category || (e.kind === 'income' ? 'Приход' : 'Расход')),
              h('div', { class: 'muted' }, [e.annulled ? 'АННУЛИРОВАН' : '', e.counterparty, e.description].filter(Boolean).join(' · '))),
            h('td', {}, e.responsible), h('td', {}, e.account_name),
            h('td', { class: `num strong ${e.kind === 'income' ? 'pos' : 'late'}` }, h('div', {}, `${e.kind === 'income' ? '+' : '−'}${fmt(e.amount)} ${e.currency !== 'TJS' ? e.currency : ''}`),
              e.currency !== 'TJS' ? h('div', { class: 'muted' }, `≈ ${fmt(e.amount_tjs)} ${CURRENCY}`) : null))
          : h('tr', { class: 'clickable', onclick: () => showTransfer(t) },
            h('td', {}, h('div', {}, t.number), h('div', { class: 'muted' }, fmtDate(t.entry_date))),
            h('td', {}, h('span', { class: 'badge p-partial' }, 'Перемещение')),
            h('td', { class: 'wrap' }, h('div', {}, `${t.from_name} → ${t.to_name}`),
              h('div', { class: 'muted' }, [t.from_currency !== t.to_currency ? `курс ${fmt(t.rate, 4)}` : '', t.note].filter(Boolean).join(' · '))),
            h('td', {}, t.responsible || '—'), h('td', {}, `${t.from_name} → ${t.to_name}`),
            h('td', { class: 'num strong' }, h('div', {}, `${fmt(t.amount_from)} ${cur(t.from_currency)}`),
              t.from_currency !== t.to_currency ? h('div', { class: 'muted' }, `→ ${fmt(t.amount_to)} ${cur(t.to_currency)}`) : null))))))
      : h('div', { class: 'empty' }, entries.length + transfers.length ? 'По вашему запросу ничего не найдено.' : 'Ордеров пока нет. Нажмите «+ Приход» или «+ Расход».'));
  };

  const search = h('input', { type: 'search', placeholder: 'Поиск: номер, описание, статья', value: cashFilter.q });
  search.addEventListener('input', () => { cashFilter.q = search.value; draw(); });
  const sel = (key, all, options) => {
    const el = h('select', {}, h('option', { value: '' }, all), options.map(([v, l]) => h('option', { value: v, selected: cashFilter[key] === v }, l)));
    el.addEventListener('change', () => { cashFilter[key] = el.value; draw(); });
    return el;
  };
  const dateIn = (key, title) => {
    const el = h('input', { type: 'date', title, value: cashFilter[key] });
    el.addEventListener('input', () => { cashFilter[key] = el.value; draw(); });
    return el;
  };
  const reset = h('button', { onclick: () => { Object.assign(cashFilter, { q: '', kind: '', method: '', currency: '', responsible: '', category: '', from: '', to: '' }); route(); } }, 'Сбросить');

  view.replaceChildren(
    h('h1', {}, 'Касса'),
    h('p', { class: 'sub-title' }, `Приходные (ПКО) и расходные (РКО) ордера и перемещения между счетами (ПРМ). Итоги в ${CURRENCY}; валютные суммы пересчитаны по курсу ордера`),
    h('div', { class: 'toolbar' }, h('div', { class: 'spacer' }),
      h('button', { class: 'primary', onclick: () => edit('income') }, '+ Приход'),
      h('button', { class: 'primary danger-solid', onclick: () => edit('expense') }, '+ Расход'),
      me.sections.includes('accounts') ? h('button', { onclick: () => transferForm(accounts, null, () => route()) }, '⇄ Перемещение') : null,
      me.sections.includes('reports') ? h('button', { onclick: closePeriod }, '🔒 Закрыть период') : null,
      me.role === 'director' && meta.closed_until ? h('button', { onclick: reopenPeriod }, 'Открыть период') : null),
    meta.closed_until ? h('div', { class: 'hint' }, `Период по ${fmtDate(meta.closed_until)} закрыт: ордера за эти даты меняет только директор.`) : null,
    tiles, methodsBox,
    h('div', { class: 'filters flexed' }, search,
      sel('kind', 'Всё', [['income', 'Только приход'], ['expense', 'Только расход'], ['transfer', 'Только перемещения']]),
      sel('method', 'Все счета', [...new Set(accounts.map(bankOf))].map((n) => [n, n])),
      sel('currency', 'Все валюты', [...new Set(['TJS', 'USD', 'EUR', 'RUB', 'CNY', ...accounts.map((a) => a.currency)])].filter((c) => accounts.some((a) => a.currency === c)).map((c) => [c, c === 'TJS' ? 'Сомони (TJS)' : c])),
      sel('category', 'Все статьи', [...new Set(entries.map((e) => e.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru')).map((n) => [n, n])),
      sel('responsible', 'Все ответственные', people.map((n) => [n, n])),
      dateIn('from', 'С даты'), dateIn('to', 'По дату'), reset),
    summary, tableBox);
  draw();
}

/* ---------- Бухгалтерия: ОПиУ, ДДС, Баланс ---------- */
const reportPeriod = (() => {
  const t = today();
  return { from: `${t.slice(0, 7)}-01`, to: t };
})();
const lastDay = (y, m) => new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
const PERIODS = [
  ['month', 'Этот месяц'], ['prev', 'Прошлый месяц'], ['quarter', 'Квартал'], ['year', 'Год'], ['all', 'Всё время'], ['custom', 'Свой период'],
];
const periodRange = (key) => {
  const n = new Date(); const y = n.getFullYear(); const m = n.getMonth(); const pad = (v) => String(v + 1).padStart(2, '0');
  if (key === 'month') return [`${y}-${pad(m)}-01`, today()];
  if (key === 'prev') { const d = new Date(y, m - 1, 1); return [`${d.getFullYear()}-${pad(d.getMonth())}-01`, lastDay(d.getFullYear(), d.getMonth())]; }
  if (key === 'quarter') { const q = Math.floor(m / 3) * 3; return [`${y}-${pad(q)}-01`, today()]; }
  if (key === 'year') return [`${y}-01-01`, today()];
  if (key === 'all') return ['2000-01-01', today()];
  return null;
};
let reportPreset = 'month';

const REPORTS = [['pnl', 'ОПиУ', 'Прибыли и убытки'], ['cashflow', 'ДДС', 'Движение денег'], ['balance', 'Баланс', 'Что есть у компании']];

async function renderReport(kind) {
  const r = await api(`/reports?from=${reportPeriod.from}&to=${reportPeriod.to}`);
  const pct = (v) => `${fmt(v * 100, 1)}%`;
  const link = (href, text) => h('a', { href, class: 'xlink' }, text);

  const tabs = h('div', { class: 'report-tabs' }, REPORTS.map(([k, short, long]) =>
    h('a', { href: `#/${k}`, class: k === kind ? 'active' : '' }, h('b', {}, short), h('span', {}, long))));

  const preset = h('select', {}, PERIODS.map(([k, l]) => h('option', { value: k, selected: reportPreset === k }, l)));
  const from = h('input', { type: 'date', value: reportPeriod.from });
  const to = h('input', { type: 'date', value: reportPeriod.to });
  const apply = () => { reportPeriod.from = from.value; reportPeriod.to = to.value; route(); };
  preset.addEventListener('change', () => {
    reportPreset = preset.value;
    const rg = periodRange(reportPreset);
    if (rg) { [reportPeriod.from, reportPeriod.to] = rg; route(); }
  });
  from.addEventListener('change', () => { reportPreset = 'custom'; apply(); });
  to.addEventListener('change', () => { reportPreset = 'custom'; apply(); });
  const periodBar = kind === 'balance'
    ? h('div', { class: 'hint' }, `Баланс на сегодня, ${fmtDate(r.balance.as_of)}.`)
    : h('div', { class: 'filters flexed' }, preset, h('span', { class: 'muted' }, 'с'), from, h('span', { class: 'muted' }, 'по'), to);

  // строка отчёта: подпись, сумма, необязательная доля
  const line = (label, amount, { bold, indent, neg, share, href, note } = {}) => h('tr', { class: bold ? 'total-row' : '' },
    h('td', { style: indent ? `padding-left:${12 + indent * 18}px` : '' }, href ? link(href, label) : label, note ? h('div', { class: 'muted' }, note) : null),
    h('td', { class: `num ${(neg ? -amount : amount) < -0.005 ? 'late' : ''}` }, `${(neg ? -amount : amount) < -0.005 ? '−' : ''}${fmt(Math.abs(amount))}`),
    share !== undefined ? h('td', { class: 'num muted' }, share) : h('td', {}));
  const head = (label) => h('tr', { class: 'sec-row' }, h('td', { colspan: 3 }, label));
  const report = (...rows) => h('div', { class: 'card' }, h('table', { class: 'report' }, h('tbody', {}, rows)));
  const sharer = (v) => (r.pnl.revenue ? pct(v / r.pnl.revenue) : '');

  let body;
  if (kind === 'pnl') {
    const p = r.pnl;
    body = [
      report(
        head('Доходы'),
        line('Выручка', p.revenue, { bold: true, href: '#/repairs', share: '100%', note: `${p.repairs} завершённых заявок за период: работы и запчасти по накладной` }),
        ...p.revenue_lines.map((x) => line(x.name, x.amount, { indent: 1, share: sharer(x.amount) })),
        head('Себестоимость'),
        line('Себестоимость проданных запчастей', p.cogs, { neg: true, share: sharer(p.cogs), note: 'закупочная цена запчастей из накладных завершённых заявок' + (p.parts_without_cost ? ` · у ${p.parts_without_cost} строк закупка не указана` : '') }),
        line('Валовая прибыль', p.gross, { bold: true, share: pct(p.gross_margin) }),
        head('Операционные расходы'),
        ...(p.opex.length ? p.opex.map((x) => line(x.name, x.amount, { indent: 1, neg: true, share: sharer(x.amount), href: x.noncash ? '#/assets' : x.payroll ? '#/employees' : '#/cash',
          note: x.noncash ? 'неденежный расход, из реестра основных средств' : x.payroll ? 'начисленная зарплата и премии за период (даже если ещё не выплачены)' : undefined })) : [line('Расходов нет', 0, { indent: 1 })]),
        line('Всего операционных расходов', p.opex_total, { bold: true, neg: true, share: sharer(p.opex_total) }),
        line('Операционная прибыль', p.operating, { bold: true, share: sharer(p.operating) }),
        head('Прочие доходы'),
        ...(p.other_income.length ? p.other_income.map((x) => line(x.name, x.amount, { indent: 1 })) : [line('Прочих доходов нет', 0, { indent: 1 })]),
        line('Чистая прибыль', p.net, { bold: true, share: pct(p.net_margin) })),
      h('div', { class: 'link-box' },
        h('b', {}, 'Что не входит в ОПиУ'),
        h('ul', {},
          h('li', {}, 'Предоплаты клиентов — это авансы, а не выручка: выручка признаётся, когда заявка завершена.'),
          h('li', {}, 'Закупка запчастей идёт на склад (баланс) и попадает в расходы через себестоимость, когда запчасть продана по накладной.'),
          h('li', {}, 'Вклад учредителя и выплаты учредителю (дивиденды) — это капитал, а не доход и расход.'),
          h('li', {}, 'Покупка оборудования — основные средства; в расходы попадает амортизация.'),
          h('li', {}, 'Чистая прибыль за всё время входит в баланс как «Нераспределённая прибыль»: ', link('#/balance', 'открыть баланс'), '.'))),
    ];
  } else if (kind === 'cashflow') {
    const c = r.cashflow; const rec = c.reconciliation;
    // строка сверки: знак — как это влияет на деньги
    const recLine = (plus, minus, v, opts = {}) => line(v >= 0 ? plus : minus, Math.abs(v), { indent: 1, neg: v < 0, ...opts });
    body = [
      report(
        line('Остаток денег на начало периода', c.opening, { bold: true }),
        head('Поступления'),
        ...(c.inflows.length ? c.inflows.map((x) => line(x.name, x.amount, { indent: 1 })) : [line('Поступлений нет', 0, { indent: 1 })]),
        line('Итого поступило', c.in_total, { bold: true, href: '#/cash' }),
        head('Выплаты'),
        ...(c.outflows.length ? c.outflows.map((x) => line(x.name, x.amount, { indent: 1, neg: true })) : [line('Выплат нет', 0, { indent: 1 })]),
        line('Итого выплачено', c.out_total, { bold: true, neg: true }),
        line('Чистый денежный поток', c.net_flow, { bold: true }),
        line('Остаток денег на конец периода', c.closing, { bold: true, href: '#/balance' }),
        ...(c.fx_revaluation !== null && Math.abs(c.fx_revaluation) > 0.005 ? [
          line('Курсовая переоценка валютных остатков', c.fx_revaluation, { indent: 1, href: '#/accounts', note: 'остатки по сегодняшнему курсу минус по курсам операций; в прибыль не входит' }),
          line('Деньги на счетах по текущему курсу (как в балансе)', c.closing_current, { bold: true })] : [])),
      c.by_account.length ? h('div', { class: 'card', style: 'margin-top:14px' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Где деньги (счёт)'), h('th', { class: 'num' }, 'На начало'), h('th', { class: 'num' }, 'Приход'), h('th', { class: 'num' }, 'Расход'), h('th', { class: 'num' }, 'Перемещения'), h('th', { class: 'num' }, 'На конец'), h('th', { class: 'num' }, 'Остаток в валюте'))),
        h('tbody', {}, c.by_account.map((m) => h('tr', {}, h('td', {}, h('a', { href: '#/accounts', class: 'xlink' }, m.label)), h('td', { class: 'num' }, fmt(m.opening)), h('td', { class: 'num pos' }, fmt(m.income)), h('td', { class: 'num late' }, fmt(m.expense)), h('td', { class: 'num' }, Math.abs(m.transfers) > 0.005 ? `${m.transfers > 0 ? '+' : '−'}${fmt(Math.abs(m.transfers))}` : '—'), h('td', { class: 'num strong' }, fmt(m.closing)), h('td', { class: 'num muted' }, `${fmt(m.balance)} ${m.currency}`)))))) : null,
      h('div', { class: 'card', style: 'margin-top:14px' }, h('table', { class: 'report' }, h('tbody', {},
        head('Сверка: от прибыли к деньгам'),
        line('Чистая прибыль (из ОПиУ)', rec.net_profit, { href: '#/pnl' }),
        ...(rec.noncash ? [line('Плюс: амортизация и списание ОС (деньги не уходили)', rec.noncash, { indent: 1, href: '#/assets' })] : []),
        ...(rec.delta_advances ? [recLine('Плюс: рост авансов от клиентов (деньги получены, ремонт ещё не завершён)', 'Минус: авансы клиентов зачтены в выручку завершённых заявок', rec.delta_advances)] : []),
        ...(rec.delta_receivable ? [recLine('Плюс: клиенты погасили долги прошлых периодов', 'Минус: рост долгов клиентов (заявка завершена, но не оплачена)', -rec.delta_receivable)] : []),
        ...(rec.delta_inventory ? [recLine('Плюс: продано запчастей со склада больше, чем закуплено', 'Минус: закупили запчастей больше, чем продали (выросли запасы)', -rec.delta_inventory)] : []),
        ...(rec.delta_payable ? [recLine('Плюс: зарплата начислена, но ещё не выплачена', 'Минус: выплачена зарплата, начисленная раньше', rec.delta_payable, { href: '#/employees' })] : []),
        line('Денежный поток от основной деятельности', rec.operating_cash, { bold: true }),
        ...(rec.asset_purchases ? [line('Минус: покупка основных средств (инвестиции)', rec.asset_purchases, { neg: true, indent: 1, href: '#/assets' })] : []),
        ...(rec.founder_in ? [line('Плюс: вклад учредителя (капитал)', rec.founder_in, { indent: 1 })] : []),
        ...(rec.dividends ? [line('Минус: выплаты учредителю (дивиденды)', rec.dividends, { neg: true, indent: 1 })] : []),
        line('Чистый денежный поток', rec.operating_cash - rec.asset_purchases + rec.founder_in - rec.dividends, { bold: true }),
        h('tr', {}, h('td', { colspan: 3, class: rec.diff ? 'late' : 'pos' }, rec.diff ? `Расхождение с таблицей выше: ${fmt(rec.diff)}` : '✓ Совпадает с чистым денежным потоком выше'))))),
      h('div', { class: 'link-box' }, r.links.cash_matches === null
        ? h('span', {}, 'Остаток на конец периода сверяется с балансом, когда период заканчивается сегодня.')
        : h('span', { class: r.links.cash_matches ? 'pos' : 'late' }, r.links.cash_matches ? '✓ Остаток на конец равен строке «Денежные средства» в ' : '⚠ Остаток на конец не равен балансу: '), r.links.cash_matches === null ? null : link('#/balance', 'балансе')),
    ];
  } else {
    const b = r.balance;
    const two = (label, rows, total, totalLabel) => h('div', { class: 'card' }, h('table', { class: 'report' }, h('tbody', {}, ...rows, line(totalLabel, total, { bold: true }))));
    const balanced = Math.abs(b.assets_total - (b.liabilities_total + b.equity_total)) < 0.01;
    body = [
      h('div', { class: 'bal-grid' },
        two('Актив', [
          head('Актив'),
          line('Денежные средства', b.cash, { href: '#/accounts', note: b.cash_by_account.map((m) => `${m.label}: ${fmt(m.balance)} ${cur(m.currency)}`).join(' · ') }),
          line('Долги клиентов', b.receivable, { href: '#/repairs', note: 'заявки завершены, но оплачены не полностью' }),
          line('Запчасти на складе', b.parts_stock, { note: 'закуплено запчастей минус себестоимость проданных' }),
          ...(b.staff_advances ? [line('Авансы сотрудникам', b.staff_advances, { href: '#/employees', note: 'выдано больше, чем начислено' })] : []),
          line('Основные средства (остаточная стоимость)', b.fixed_assets, { href: '#/assets', note: `стоимость ${fmt(b.fixed_assets_cost)} − накопленная амортизация ${fmt(b.fixed_assets_dep)}` }),
        ], b.assets_total, 'Итого актив'),
        two('Пассив', [
          head('Обязательства'),
          line('Авансы от клиентов', b.advances, { href: '#/repairs', note: 'оплачено по заявкам, которые ещё не завершены' }),
          line('Задолженность по зарплате', b.salary_payable, { href: '#/employees', note: 'начислено, но ещё не выплачено' }),
          head('Капитал'),
          line('Уставный капитал (вклады учредителя)', b.capital, { href: '#/cash' }),
          line('Нераспределённая прибыль', b.retained_earnings, { href: '#/pnl', note: 'чистая прибыль за всё время из ОПиУ' }),
          ...(b.dividends ? [line('Выплаты учредителю (дивиденды)', b.dividends, { neg: true })] : []),
          ...(Math.abs(b.fx_total) > 0.005 ? [line('Курсовые разницы (накопленные)', b.fx_total, { href: '#/accounts', note: 'переоценка валютных остатков по текущему курсу' })] : []),
          ...(b.opening_equity ? [line('Начальные остатки', b.opening_equity, { href: '#/accounts', note: 'остатки на счетах до начала учёта в CRM' })] : []),
        ], b.liabilities_total + b.equity_total, 'Итого пассив')),
      h('div', { class: 'link-box' }, h('b', { class: balanced ? 'pos' : 'late' }, balanced ? '✓ Актив равен пассиву' : '⚠ Актив не равен пассиву'),
        h('ul', {},
          h('li', {}, 'Денежные средства равны остатку денег на конец периода в ', link('#/cashflow', 'ДДС'), ', когда период заканчивается сегодня.'),
          h('li', {}, 'Нераспределённая прибыль накапливается из ', link('#/pnl', 'ОПиУ'), ': сейчас в ней ', h('b', {}, money(b.retained_earnings)), '.'),
          h('li', {}, 'Вклад учредителя — это капитал, а не прибыль. Выплаты учредителю уменьшают капитал.'))),
    ];
  }

  const name = REPORTS.find(([k]) => k === kind);
  view.replaceChildren(
    h('h1', {}, { pnl: 'ОПиУ: отчёт о прибылях и убытках', cashflow: 'ДДС: движение денежных средств', balance: 'Баланс' }[kind]),
    h('p', { class: 'sub-title' }, `${name[2]}. Суммы в ${CURRENCY}. Все три отчёта считаются из одних и тех же данных: заявок и кассы.`),
    tabs, periodBar, ...body);
}

/* ---------- Бухгалтерия: основные средства ---------- */
const assetFilter = { q: '', category: '', status: 'active' };

async function renderAssets() {
  const [assets, meta, employees] = await Promise.all(['/fixed-assets', '/fixed-assets/meta', '/employees'].map((p) => api(p)));
  const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);

  const edit = (a) => openForm(a ? `Изменить: ${a.name}` : 'Новое основное средство', (form) => {
    const NEW = '__new__';
    const name = h('input', { required: true, value: a?.name ?? '', placeholder: 'Например: подъёмник, диагностический сканер' });
    const category = h('select', {}, h('option', { value: '' }, '— не выбрано —'),
      meta.categories.map((c) => h('option', { value: c, selected: a?.category === c }, c)),
      h('option', { value: NEW }, '➕ Новая категория…'));
    const newCat = h('input', { maxlength: 60, placeholder: 'Название новой категории', style: 'margin-top:6px;display:none' });
    category.addEventListener('change', () => { const n = category.value === NEW; newCat.style.display = n ? '' : 'none'; newCat.required = n; if (n) newCat.focus(); });
    const inv = h('input', { value: a?.inventory_no ?? '', placeholder: 'Необязательно' });
    const date = h('input', { type: 'date', required: true, value: a?.purchase_date ?? today() });
    const cost = h('input', { type: 'number', min: 0, step: 'any', required: true, value: a?.cost ?? '' });
    const rate = h('input', { type: 'number', min: 0, max: 100, step: 'any', required: true, value: a?.depreciation_rate ?? 10, placeholder: 'Например: 10' });
    const people = [...new Set([...employees.filter((e) => e.status === 'active').map((e) => e.full_name), ...assets.map((x) => x.responsible)])].filter(Boolean);
    const resp = h('input', { value: a?.responsible ?? '', list: 'dl-asset-people', placeholder: 'Кто отвечает за средство' });
    const note = h('textarea', { rows: 2 }, a?.note ?? '');
    const formula = h('div', { class: 'formula' });
    const calc = () => {
      const c = Number(cost.value) || 0; const r = Number(rate.value) || 0;
      formula.replaceChildren(h('div', {}, 'Амортизация в месяц = стоимость × % ÷ 12'),
        h('div', {}, `${fmt(c)} × ${fmt(r)}% ÷ 12 = `, h('b', {}, money((c * r) / 100 / 12))),
        r > 0 ? h('div', { class: 'muted' }, `Полностью спишется примерно за ${fmtTenure(Math.round((100 / r) * 365))}`) : h('div', { class: 'muted' }, 'Процент 0: амортизация не начисляется (например, земля)'));
    };
    cost.addEventListener('input', calc); rate.addEventListener('input', calc); calc();
    form.append(field('Название', name),
      h('div', { class: 'row two' }, field('Категория', h('div', {}, category, newCat)), field('Инвентарный номер', inv)),
      h('div', { class: 'row two' }, field('Дата покупки', date), field(`Стоимость, ${CURRENCY}`, cost)),
      field('Годовой процент амортизации, %', rate), formula,
      field('Ответственный', resp), field('Примечание', note),
      h('datalist', { id: 'dl-asset-people' }, people.map((n) => h('option', { value: n }))));
    return () => ({ name: name.value, category: category.value === NEW ? newCat.value : category.value, inventory_no: inv.value,
      purchase_date: date.value, cost: cost.value, depreciation_rate: rate.value, responsible: resp.value, note: note.value, disposed_at: a?.disposed_at ?? '' });
  }, async (data) => {
    await api(a ? `/fixed-assets/${a.id}` : '/fixed-assets', a ? 'PUT' : 'POST', data);
    toast('Сохранено');
    route();
  });

  const show = async (row) => {
    const a = await api(`/fixed-assets/${row.id}`);
    const kv = (label, value) => [h('div', { class: 'k' }, label), h('div', { class: 'v' }, value || '—')];
    dialog.replaceChildren(
      h('h2', {}, a.name),
      h('div', { class: 'card-grid' },
        ...kv('Категория', a.category), ...kv('Инвентарный номер', a.inventory_no), ...kv('Дата покупки', fmtDate(a.purchase_date)),
        ...kv('Первоначальная стоимость', money(a.cost)), ...kv('Годовой процент', `${fmt(a.depreciation_rate)}%`),
        ...kv('Амортизация в месяц', h('span', {}, `${fmt(a.cost)} × ${fmt(a.depreciation_rate)}% ÷ 12 = `, h('b', {}, money(a.monthly_depreciation)))),
        ...kv('Накоплено амортизации', money(a.accumulated)), ...kv('Остаточная стоимость', h('b', {}, money(a.residual))),
        ...kv('Ответственный', a.responsible),
        ...kv('Состояние', a.status === 'disposed' ? `Списано ${fmtDate(a.disposed_at)}` : a.fully_depreciated ? 'Полностью самортизировано' : 'В эксплуатации'),
        ...(a.note ? kv('Примечание', a.note) : [])),
      a.schedule.length ? h('div', {},
        h('label', { style: 'margin-top:16px' }, 'График амортизации по годам'),
        h('div', { class: 'card' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Год'), h('th', { class: 'num' }, 'Начислено'), h('th', { class: 'num' }, 'Накоплено'), h('th', { class: 'num' }, 'Остаток'))),
          h('tbody', {}, a.schedule.slice(0, 12).map((y) => h('tr', {}, h('td', {}, String(y.year)), h('td', { class: 'num' }, fmt(y.amount)), h('td', { class: 'num' }, fmt(y.accumulated)), h('td', { class: 'num strong' }, fmt(y.residual)))))))) : null,
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'danger', onclick: () => confirmDialog(`Удалить «${a.name}»?`, async () => { await api(`/fixed-assets/${a.id}`, 'DELETE'); toast('Удалено'); route(); }) }, 'Удалить'),
        a.disposed_at
          ? h('button', { onclick: async () => { await api(`/fixed-assets/${a.id}/dispose`, 'PUT', { disposed_at: null }); dialog.close(); toast('Возвращено в эксплуатацию'); route(); } }, 'Вернуть в эксплуатацию')
          : h('button', { onclick: () => { dialog.close(); dispose(a); } }, 'Списать'),
        h('div', { style: 'flex:1' }),
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { class: 'primary', onclick: () => { dialog.close(); edit(a); } }, 'Изменить')));
    dialog.showModal();
  };

  const dispose = (a) => openForm(`Списать: ${a.name}`, (form) => {
    const d = h('input', { type: 'date', required: true, value: today() });
    form.append(field('Дата списания', d), h('div', { class: 'hint' }, 'Остаточная стоимость на эту дату уйдёт в расходы (ОПиУ), амортизация перестанет начисляться.'));
    return () => ({ disposed_at: d.value });
  }, async (data) => { await api(`/fixed-assets/${a.id}/dispose`, 'PUT', data); toast('Списано'); route(); }, 'Списать');

  const tiles = h('div', { class: 'tiles' });
  const tableBox = h('div', { class: 'card' });
  const draw = () => {
    const q = assetFilter.q.trim().toLowerCase();
    const rows = assets.filter((a) => (!assetFilter.status || a.status === assetFilter.status)
      && (!assetFilter.category || a.category === assetFilter.category)
      && (!q || [a.name, a.inventory_no, a.responsible, a.category].some((v) => v.toLowerCase().includes(q))));
    const live = rows.filter((a) => a.status === 'active');
    tiles.replaceChildren(
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Первоначальная стоимость'), h('div', { class: 'tile-value' }, money(sum(live, (a) => a.cost))), h('div', { class: 'tile-sub' }, `${live.length} шт. в эксплуатации`)),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Накопленная амортизация'), h('div', { class: 'tile-value neg' }, money(sum(live, (a) => a.accumulated)))),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Остаточная стоимость'), h('div', { class: 'tile-value' }, money(sum(live, (a) => a.residual))), h('div', { class: 'tile-sub' }, 'идёт в баланс')),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Амортизация в месяц'), h('div', { class: 'tile-value' }, money(sum(live.filter((a) => !a.fully_depreciated), (a) => a.monthly_depreciation))), h('div', { class: 'tile-sub' }, 'идёт в ОПиУ')));
    tableBox.replaceChildren(rows.length
      ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Основное средство'), h('th', {}, 'Куплено'), h('th', { class: 'num' }, 'Стоимость'), h('th', { class: 'num' }, '% в год'),
          h('th', { class: 'num' }, 'В месяц'), h('th', { class: 'num' }, 'Накоплено'), h('th', { class: 'num' }, 'Остаток'))),
        h('tbody', {}, rows.map((a) => h('tr', { class: 'clickable', onclick: () => show(a) },
          h('td', { class: 'wrap' }, h('div', {}, a.name, a.status === 'disposed' ? h('span', { class: 'badge s-cancelled', style: 'margin-left:8px' }, 'Списано') : a.fully_depreciated ? h('span', { class: 'badge', style: 'margin-left:8px' }, 'Самортизировано') : null),
            h('div', { class: 'muted' }, [a.category, a.inventory_no && `№ ${a.inventory_no}`, a.responsible].filter(Boolean).join(' · '))),
          h('td', {}, fmtDate(a.purchase_date)), h('td', { class: 'num' }, fmt(a.cost)), h('td', { class: 'num' }, fmt(a.depreciation_rate)),
          h('td', { class: 'num' }, fmt(a.monthly_depreciation)), h('td', { class: 'num' }, fmt(a.accumulated)), h('td', { class: 'num strong' }, fmt(a.residual))))))
      : h('div', { class: 'empty' }, assets.length ? 'По вашему запросу ничего не найдено.' : 'Основных средств пока нет. Нажмите «+ Добавить».'));
  };

  const search = h('input', { type: 'search', placeholder: 'Поиск: название, номер, ответственный', value: assetFilter.q });
  search.addEventListener('input', () => { assetFilter.q = search.value; draw(); });
  const sel = (key, all, options) => {
    const el = h('select', {}, h('option', { value: '' }, all), options.map(([v, l]) => h('option', { value: v, selected: assetFilter[key] === v }, l)));
    el.addEventListener('change', () => { assetFilter[key] = el.value; draw(); });
    return el;
  };
  view.replaceChildren(
    h('h1', {}, 'Основные средства'),
    h('p', { class: 'sub-title' }, `Оборудование и другое имущество. Амортизация в месяц = стоимость × годовой % ÷ 12. Суммы в ${CURRENCY}`),
    h('div', { class: 'toolbar' }, h('div', { class: 'spacer' }), h('button', { class: 'primary', onclick: () => edit(null) }, '+ Добавить')),
    tiles,
    h('div', { class: 'filters flexed' }, search, sel('category', 'Все категории', meta.categories.map((c) => [c, c])),
      sel('status', 'Все', [['active', 'В эксплуатации'], ['disposed', 'Списанные']])),
    tableBox,
    h('div', { class: 'link-box' }, h('b', {}, 'Связь с отчётами'),
      h('ul', {},
        h('li', {}, 'Амортизация за месяц попадает в расходы ', h('a', { href: '#/pnl', class: 'xlink' }, 'ОПиУ'), '. Она начисляется с 1-го числа месяца, следующего за покупкой.'),
        h('li', {}, 'Остаточная стоимость показана в ', h('a', { href: '#/balance', class: 'xlink' }, 'балансе'), ' в активе: первоначальная стоимость минус накопленная амортизация.'),
        h('li', {}, 'Покупку оплачивайте в ', h('a', { href: '#/cash', class: 'xlink' }, 'кассе'), ' со статьёй «Покупка основных средств»: она попадёт в ДДС как инвестиция и не уменьшит прибыль сразу.'))));
  draw();
}

/* ---------- Банки и счета ---------- */
// Форма перемещения денег между счетами. Курс: сколько сомони за 1 единицу иностранной валюты.
function transferForm(accounts, t, after) {
  const usable = accounts.filter((a) => a.active || a.id === t?.from_account_id || a.id === t?.to_account_id);
  const label = (a) => `${a.name}${a.currency !== 'TJS' ? ` (${a.currency})` : ''} — ${moneyIn(a.balance, a.currency)}`;
  let revealForce = () => {};
  return openForm(t ? `Изменить перемещение ${t.number}` : 'Перемещение между счетами', (form) => {
    const find = (sel) => accounts.find((a) => a.id === Number(sel.value));
    const from = h('select', {}, usable.map((a) => h('option', { value: a.id, selected: a.id === (t?.from_account_id ?? usable.find((x) => x.key === 'cash')?.id ?? usable[0]?.id) }, label(a))));
    const to = h('select', {}, usable.map((a, i) => h('option', { value: a.id, selected: a.id === (t?.to_account_id ?? usable[usable.length > 1 ? (usable[0].id === Number(from.value) ? 1 : 0) : 0]?.id) }, label(a))));
    if (!t && usable.length > 1 && to.value === from.value) to.value = usable.find((a) => a.id !== Number(from.value)).id;
    const date = h('input', { type: 'date', required: true, value: t?.entry_date ?? today() });
    const amountFrom = h('input', { type: 'number', min: 0, step: 'any', required: true, value: t?.amount_from ?? '' });
    const rate = h('input', { type: 'number', min: 0, step: 'any', value: t && t.rate !== 1 ? t.rate : '' });
    const amountTo = h('input', { type: 'number', min: 0, step: 'any', value: t?.amount_to ?? '' });
    const who = h('input', { value: t?.responsible ?? '', placeholder: 'Кто сделал перемещение' });
    const note = h('input', { value: t?.note ?? '', placeholder: 'Необязательно' });
    const hint = h('div', { class: 'hint' });
    const force = h('input', { type: 'checkbox' });
    const forceRow = h('label', { class: 'check', style: 'display:none;gap:8px;align-items:center;color:var(--text);margin:6px 0' }, force, 'Всё равно провести, даже если на счёте не хватает денег');
    revealForce = () => { forceRow.style.display = ''; };
    const labelFrom = h('label', {}, '');
    const labelTo = h('label', {}, '');
    const rateField = field('Курс', rate);
    let rateTouched = !!t;
    const mode = () => {
      const a = find(from); const b = find(to);
      if (!a || !b) return 'same';
      if (a.currency === b.currency) return 'same';
      return a.currency === 'TJS' || b.currency === 'TJS' ? 'tjs' : 'cross';
    };
    // пересчёт: по сумме списания и курсу получаем сумму зачисления
    const recalc = (changed) => {
      const a = find(from); const b = find(to); const m = mode();
      labelFrom.textContent = `Сумма списания, ${cur(a?.currency)}`;
      labelTo.textContent = `Сумма зачисления, ${cur(b?.currency)}`;
      rateField.style.display = m === 'tjs' ? '' : 'none';
      if (m === 'same') { amountTo.value = amountFrom.value; amountTo.readOnly = true; hint.textContent = ''; return; }
      amountTo.readOnly = false;
      if (m === 'tjs') {
        const foreign = a.currency === 'TJS' ? b : a;
        rateField.querySelector('label').textContent = `Курс: сомони за 1 ${foreign.currency}`;
        if (!rateTouched && !rate.value) rate.value = foreign.rate;
        const r = Number(rate.value) || 0;
        const buying = a.currency === 'TJS';
        if (changed === 'to') { // ввели сумму зачисления: курс считаем сами
          const x = Number(amountFrom.value) || 0; const y = Number(amountTo.value) || 0;
          if (x && y) rate.value = +(buying ? x / y : y / x).toFixed(6);
        } else if (r && Number(amountFrom.value)) amountTo.value = +(buying ? Number(amountFrom.value) / r : Number(amountFrom.value) * r).toFixed(2);
        hint.textContent = Number(amountFrom.value) && Number(amountTo.value) ? `${moneyIn(Number(amountFrom.value), a.currency)} → ${moneyIn(Number(amountTo.value), b.currency)} по курсу ${fmt(Number(rate.value) || 0, 4)}` : '';
      } else hint.textContent = 'Между двумя иностранными валютами введите обе суммы: курс считается сам.';
    };
    from.addEventListener('change', () => { rate.value = ''; rateTouched = false; recalc(); });
    to.addEventListener('change', () => { rate.value = ''; rateTouched = false; recalc(); });
    amountFrom.addEventListener('input', () => recalc());
    rate.addEventListener('input', () => { rateTouched = true; recalc('rate'); });
    amountTo.addEventListener('input', () => recalc('to'));
    recalc();
    form.append(
      h('div', { class: 'row two' }, field('Откуда (счёт)', from), field('Куда (счёт)', to)),
      h('div', { class: 'row two' }, h('div', { class: 'field' }, labelFrom, amountFrom), rateField),
      h('div', { class: 'row two' }, h('div', { class: 'field' }, labelTo, amountTo), field('Дата', date)),
      hint, h('div', { class: 'row two' }, field('Ответственный', who), field('Примечание', note)), forceRow);
    return () => ({ force: force.checked, from_account_id: Number(from.value), to_account_id: Number(to.value), amount_from: amountFrom.value, amount_to: amountTo.value,
      rate: mode() === 'tjs' ? rate.value : '', entry_date: date.value, responsible: who.value, note: note.value });
  }, async (data) => {
    try { await api(t ? `/transfers/${t.id}` : '/transfers', t ? 'PUT' : 'POST', data); } catch (err) { if (err.code === 'balance') revealForce(); throw err; }
    toast('Перемещение записано');
    after();
  }, 'Записать');
}

async function renderAccounts() {
  const [accounts, rates] = await Promise.all([api('/accounts'), api('/rates')]);
  const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);
  let showClosed = false;

  const editAccount = (a) => openForm(a ? `Изменить счёт: ${a.name}` : 'Новый счёт', (form) => {
    const name = h('input', { required: true, value: a?.name ?? '', placeholder: 'Например: Алиф USD' });
    const bank = h('input', { value: a?.bank ?? '', placeholder: 'Банк (для наличных пусто)' });
    const kind = h('select', {}, [['bank', 'Банковский счёт'], ['cash', 'Наличные']].map(([v, l]) => h('option', { value: v, selected: (a?.kind ?? 'bank') === v }, l)));
    const known = ['TJS', 'USD', 'EUR', 'RUB'];
    const ccy = h('select', { disabled: !!a?.has_ops }, [...known, ...(a && !known.includes(a.currency) ? [a.currency] : []), '__other__'].map((c) =>
      h('option', { value: c, selected: (a?.currency ?? 'TJS') === c }, c === '__other__' ? 'Другая валюта…' : c === 'TJS' ? 'TJS — сомони' : c)));
    const other = h('input', { maxlength: 3, placeholder: 'Код валюты, например KZT', style: 'display:none;margin-top:6px;text-transform:uppercase' });
    const code = () => (ccy.value === '__other__' ? other.value.trim().toUpperCase() : ccy.value);
    const opening = h('input', { type: 'number', step: 'any', value: a?.opening_balance ?? 0 });
    const rate = h('input', { type: 'number', min: 0, step: 'any', value: a && a.currency !== 'TJS' ? a.rate : '' });
    const openRate = h('input', { type: 'number', min: 0, step: 'any', value: a && a.currency !== 'TJS' ? a.opening_rate : '', placeholder: 'Если пусто, равен текущему' });
    const foreignBox = h('div', { class: 'row two' }, field('Курс сегодня (сомони за 1 ед. валюты)', rate), field('Курс на день начального остатка', openRate));
    const sync = () => {
      other.style.display = ccy.value === '__other__' ? '' : 'none';
      foreignBox.style.display = code() === 'TJS' ? 'none' : '';
      if (code() !== 'TJS' && !rate.value) { const r = rates.find((x) => x.currency === code()); if (r) rate.value = r.rate; }
    };
    ccy.addEventListener('change', sync); other.addEventListener('input', sync);
    const active = h('input', { type: 'checkbox', checked: a ? a.active : true });
    form.append(field('Название счёта', name),
      h('div', { class: 'row two' }, field('Банк', bank), field('Вид', kind)),
      h('div', { class: 'row two' }, h('div', { class: 'field' }, h('label', {}, a?.has_ops ? 'Валюта (нельзя менять: есть операции)' : 'Валюта'), ccy, other), field('Начальный остаток', opening)),
      foreignBox,
      h('label', { class: 'check', style: 'display:flex;gap:8px;align-items:center;color:var(--text)' }, active, 'Счёт действует (снимите, чтобы закрыть)'));
    sync();
    return () => ({ name: name.value, bank: bank.value, kind: kind.value, currency: code() || 'TJS', opening_balance: opening.value,
      rate: code() === 'TJS' ? '' : rate.value, opening_rate: code() === 'TJS' ? '' : openRate.value, active: active.checked });
  }, async (data) => { await api(a ? `/accounts/${a.id}` : '/accounts', a ? 'PUT' : 'POST', data); toast('Сохранено'); route(); });

  const showAccount = async (row) => {
    const a = await api(`/accounts/${row.id}`);
    const kv = (label, value) => [h('div', { class: 'k' }, label), h('div', { class: 'v' }, value || '—')];
    const kindLabel = { income: 'Приход', expense: 'Расход', transfer_in: 'Перемещение сюда', transfer_out: 'Перемещение отсюда' };
    dialog.replaceChildren(
      h('h2', {}, a.name),
      h('div', { class: 'card-grid' },
        ...kv('Банк', a.bank), ...kv('Валюта', a.currency === 'TJS' ? 'TJS — сомони' : a.currency),
        ...kv('Остаток', h('b', {}, moneyIn(a.balance, a.currency))),
        ...(a.currency !== 'TJS' ? [...kv('Курс сегодня', `${fmt(a.rate, 4)} сомони за 1 ${a.currency}`), ...kv('В сомони по текущему курсу', money(a.value)),
          ...kv('Учётная стоимость в сомони', `${money(a.book)} (по курсам операций)`),
          ...kv('Курсовая разница', h('b', { class: a.fx < -0.005 ? 'late' : 'pos' }, `${a.fx > 0 ? '+' : a.fx < 0 ? '−' : ''}${money(Math.abs(a.fx))}`))] : []),
        ...kv('Состояние', a.active ? 'Действует' : 'Закрыт')),
      h('label', { style: 'margin-top:14px' }, `Выписка по счёту (${a.currency})`),
      a.moves.length || a.opening_balance ? h('div', { class: 'card', style: 'max-height:320px;overflow:auto' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Дата'), h('th', {}, 'Операция'), h('th', { class: 'num' }, '+/−'), h('th', { class: 'num' }, 'Остаток'))),
        h('tbody', {},
          a.opening_balance ? h('tr', {}, h('td', {}, ''), h('td', { class: 'strong' }, 'Начальный остаток'), h('td', {}, ''), h('td', { class: 'num strong' }, fmt(a.opening_balance))) : null,
          a.moves.map((m) => h('tr', {}, h('td', {}, fmtDate(m.date)), h('td', { class: 'wrap' }, h('div', {}, `${m.number} · ${kindLabel[m.kind]}`), h('div', { class: 'muted' }, m.text)),
            h('td', { class: `num ${m.amount < 0 ? 'late' : 'pos'}` }, `${m.amount > 0 ? '+' : '−'}${fmt(Math.abs(m.amount))}`), h('td', { class: 'num strong' }, fmt(m.balance))))))) : h('div', { class: 'hint' }, 'Операций пока нет'),
      h('div', { class: 'dialog-actions' },
        a.has_ops ? null : h('button', { class: 'danger', onclick: () => confirmDialog(`Удалить счёт «${a.name}»?`, async () => { await api(`/accounts/${a.id}`, 'DELETE'); toast('Удалено'); route(); }) }, 'Удалить'),
        h('div', { style: 'flex:1' }),
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { onclick: async () => { await api(`/accounts/${a.id}`, 'PUT', { ...a, rate: a.currency === 'TJS' ? '' : a.rate, active: !a.active }); dialog.close(); toast(a.active ? 'Счёт закрыт' : 'Счёт открыт'); route(); } }, a.active ? 'Закрыть счёт' : 'Открыть счёт'),
        h('button', { class: 'primary', onclick: () => { dialog.close(); editAccount(a); } }, 'Изменить')));
    dialog.classList.add('wide');
    if (!dialog.open) dialog.showModal();
  };

  const bankOf = (a) => a.name.replace(/\s+[A-Z]{3}$/, '');

  // быстро добавить валюту банку: счёт «Банк ВАЛЮТА» создаётся сам
  const addCurrency = (bank, list) => {
    const have = list.map((a) => a.currency);
    const options = ['TJS', 'USD', 'EUR', 'RUB', 'CNY'].filter((c) => !have.includes(c));
    return openForm(`Добавить валюту: ${bank}`, (form) => {
      const ccy = h('select', {}, [...options, '__other__'].map((c) => h('option', { value: c }, c === '__other__' ? 'Другая валюта…' : c === 'TJS' ? 'TJS — сомони' : c)));
      const other = h('input', { maxlength: 3, placeholder: 'Код валюты, например KZT', style: 'display:none;margin-top:6px;text-transform:uppercase' });
      const code = () => (ccy.value === '__other__' ? other.value.trim().toUpperCase() : ccy.value);
      const rate = h('input', { type: 'number', min: 0, step: 'any' });
      const opening = h('input', { type: 'number', step: 'any', value: 0 });
      const rateField = field('Курс: сомони за 1 ед. валюты', rate);
      const sync = () => {
        other.style.display = ccy.value === '__other__' ? '' : 'none';
        rateField.style.display = code() === 'TJS' ? 'none' : '';
        const r = rates.find((x) => x.currency === code());
        if (r && !rate.value) rate.value = r.rate;
      };
      ccy.addEventListener('change', () => { rate.value = ''; sync(); }); other.addEventListener('input', () => { rate.value = ''; sync(); });
      form.append(h('div', { class: 'field' }, h('label', {}, 'Валюта'), ccy, other), rateField, field('Начальный остаток', opening));
      sync();
      return () => ({ code: code(), rate: rate.value, opening: opening.value });
    }, async (d) => {
      const first = list[0];
      const cur = d.code || 'TJS';
      await api('/accounts', 'POST', { name: cur === 'TJS' ? bank : `${bank} ${cur}`, bank: first.bank, kind: first.kind, currency: cur,
        opening_balance: d.opening, rate: cur === 'TJS' ? '' : d.rate, opening_rate: cur === 'TJS' ? '' : d.rate });
      toast(`Валюта ${cur} добавлена`);
      route();
    }, 'Добавить');
  };

  // карточка банка: остатки по счетам и все операции с фильтром по счёту и датам
  const showBank = async (bank) => {
    const list = accounts.filter((a) => bankOf(a) === bank && (showClosed || a.active));
    const details = await Promise.all(list.map((a) => api(`/accounts/${a.id}`)));
    const kindLabel = { income: 'Приход', expense: 'Расход', transfer_in: 'Перемещение сюда', transfer_out: 'Перемещение отсюда' };
    const f = { account: '', from: '', to: '' };
    const accSel = h('select', {}, h('option', { value: '' }, 'Все счета банка'), details.map((a) => h('option', { value: a.id }, `${a.currency === 'TJS' ? 'Сомони (TJS)' : a.currency}`)));
    const from = h('input', { type: 'date', title: 'С даты' }); const to = h('input', { type: 'date', title: 'По дату' });
    const box = h('div', { class: 'card', style: 'max-height:340px;overflow:auto' });
    const draw = () => {
      const sel = details.filter((a) => !f.account || String(a.id) === f.account);
      const moves = sel.flatMap((a) => a.moves.map((m) => ({ ...m, a }))).filter((m) => (!f.from || m.date >= f.from) && (!f.to || m.date <= f.to))
        .sort((x, y) => y.date.localeCompare(x.date) || y.number.localeCompare(x.number));
      box.replaceChildren(moves.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Дата'), h('th', {}, 'Операция'), h('th', {}, 'Счёт'), h('th', { class: 'num' }, '+/−'), h('th', { class: 'num' }, 'Остаток'))),
        h('tbody', {}, moves.map((m) => h('tr', {}, h('td', {}, fmtDate(m.date)),
          h('td', { class: 'wrap' }, h('div', {}, `${m.number} · ${kindLabel[m.kind]}`), h('div', { class: 'muted' }, m.text)),
          h('td', {}, m.a.currency),
          h('td', { class: `num ${m.amount < 0 ? 'late' : 'pos'}` }, `${m.amount > 0 ? '+' : '−'}${fmt(Math.abs(m.amount))}`),
          h('td', { class: 'num strong' }, fmt(m.balance)))))) : h('div', { class: 'hint', style: 'padding:12px' }, 'Операций нет'));
    };
    // выписка в Excel (CSV): дебет — приход на счёт, кредит — расход; по каждому счёту отдельный блок с остатками на начало и конец
    const download = () => {
      const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const num = (n) => (Math.round(n * 100) / 100).toFixed(2).replace('.', ',');
      const period = f.from || f.to ? `${f.from ? fmtDate(f.from) : 'начала'} — ${f.to ? fmtDate(f.to) : 'сегодня'}` : 'за всё время';
      const lines = [[q(`Выписка: ${bank}`)], [q(`Период: ${period}`)], [q(`Сформирована: ${fmtDate(today())}`)], []];
      for (const a of details.filter((x) => !f.account || String(x.id) === f.account)) {
        const before = a.moves.filter((m) => f.from && m.date < f.from);
        const opening = before.length ? before[before.length - 1].balance : a.opening_balance;
        const rows = a.moves.filter((m) => (!f.from || m.date >= f.from) && (!f.to || m.date <= f.to));
        const debit = rows.filter((m) => m.amount > 0).reduce((t, m) => t + m.amount, 0);
        const credit = rows.filter((m) => m.amount < 0).reduce((t, m) => t - m.amount, 0);
        lines.push([q(`Счёт: ${a.name}`), q(`Валюта: ${a.currency}`)], [q('Остаток на начало'), '', '', '', '', num(opening)],
          ['Дата', 'Документ', 'Описание', 'Дебет (приход)', 'Кредит (расход)', 'Остаток'].map(q));
        for (const m of rows) lines.push([q(fmtDate(m.date)), q(`${m.number} · ${kindLabel[m.kind]}`), q(m.text), m.amount > 0 ? num(m.amount) : '', m.amount < 0 ? num(-m.amount) : '', num(m.balance)]);
        lines.push([q('Итого оборот'), '', '', num(debit), num(credit), ''], [q('Остаток на конец'), '', '', '', '', num(rows.length ? rows[rows.length - 1].balance : opening)], []);
      }
      const csv = '\uFEFF' + lines.map((l) => l.join(';')).join('\r\n');
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const cur = f.account ? details.find((x) => String(x.id) === f.account).currency : 'все';
      const link = document.createElement('a');
      // имя файла латиницей: так оно надёжно сохраняется с расширением в любом браузере
      const map = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ы: 'y', э: 'e', ю: 'yu', я: 'ya' };
      const latin = bank.toLowerCase().replace(/[а-яё]/g, (c) => map[c] ?? '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'bank';
      link.href = url; link.download = `vypiska_${latin}_${cur === 'все' ? 'all' : cur}_${f.from || 'start'}_${f.to || today()}.csv`;
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    accSel.addEventListener('change', () => { f.account = accSel.value; draw(); });
    from.addEventListener('input', () => { f.from = from.value; draw(); }); to.addEventListener('input', () => { f.to = to.value; draw(); });
    dialog.replaceChildren(
      h('h2', {}, bank),
      h('div', { class: 'bank-lines' }, details.map((a) => h('button', { type: 'button', class: 'bank-line', onclick: () => showAccount(a) },
        h('span', {}, a.currency === 'TJS' ? 'Сомони' : a.currency), h('b', { class: a.balance < -0.005 ? 'late' : '' }, moneyIn(a.balance, a.currency)),
        a.currency !== 'TJS' ? h('small', { class: 'muted' }, `≈ ${money(a.value)}`) : null))),
      h('div', { class: 'filters flexed', style: 'margin:12px 0 8px' }, accSel, from, to),
      box,
      h('div', { class: 'dialog-actions' }, h('button', { onclick: () => { dialog.close(); addCurrency(bank, list); } }, '+ Валюта'), h('button', { class: 'primary', onclick: download }, '⬇ Скачать выписку'), h('div', { style: 'flex:1' }), h('button', { onclick: () => dialog.close() }, 'Закрыть')));
    draw();
    dialog.classList.add('wide');
    if (!dialog.open) dialog.showModal();
    document.activeElement?.blur();
  };

  const ratesDialog = () => {
    const rows = rates.map((r) => {
      const inp = h('input', { type: 'number', min: 0, step: 'any', value: r.rate, style: 'width:140px' });
      return h('tr', {}, h('td', {}, h('b', {}, r.currency)), h('td', {}, `сомони за 1 ${r.currency}`), h('td', {}, inp), h('td', { class: 'muted' }, fmtDate(r.updated_at)),
        h('td', {}, h('button', { class: 'link', onclick: async () => { try { await api(`/rates/${r.currency}`, 'PUT', { rate: inp.value }); toast(`Курс ${r.currency} обновлён`); dialog.close(); route(); } catch (e) { toast(e.message); } } }, 'Сохранить')));
    });
    dialog.replaceChildren(
      h('h2', {}, 'Курсы валют'),
      h('p', { class: 'hint' }, 'Курс нужен, чтобы показать иностранные деньги в сомони. Если курс меняется, остатки на валютных счетах переоцениваются: разница видна как «курсовая разница» и не попадает в прибыль.'),
      rows.length ? h('div', { class: 'card' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Валюта'), h('th', {}, ''), h('th', {}, 'Курс'), h('th', {}, 'Обновлён'), h('th', {}, ''))), h('tbody', {}, rows)))
        : h('div', { class: 'hint' }, 'Валютных счетов пока нет. Курс появится, когда вы создадите счёт в долларах или другой валюте.'),
      h('div', { class: 'dialog-actions' }, h('div', { style: 'flex:1' }), h('button', { onclick: () => dialog.close() }, 'Закрыть')));
    dialog.showModal();
  };

  const tiles = h('div', { class: 'tiles' });
  const tableBox = h('div', { class: 'card' });
  const draw = () => {
    const live = accounts.filter((a) => a.active);
    tiles.replaceChildren(
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Всего денег'), h('div', { class: 'tile-value' }, money(sum(live, (a) => a.value))), h('div', { class: 'tile-sub' }, 'в сомони по текущему курсу')),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Наличные'), h('div', { class: 'tile-value' }, money(sum(live.filter((a) => a.kind === 'cash'), (a) => a.value)))),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'В банках'), h('div', { class: 'tile-value' }, money(sum(live.filter((a) => a.kind === 'bank'), (a) => a.value)))),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Курсовая разница'), h('div', { class: `tile-value ${sum(accounts, (a) => a.fx) < -0.005 ? 'neg' : ''}` }, `${sum(accounts, (a) => a.fx) > 0.005 ? '+' : ''}${money(sum(accounts, (a) => a.fx))}`), h('div', { class: 'tile-sub' }, 'по валютным счетам')));
    const rows = accounts.filter((a) => showClosed || a.active);
    const banks = [...new Set(rows.map(bankOf))];
    tableBox.replaceChildren(banks.length
      ? h('div', { class: 'bank-grid' }, banks.map((bank) => {
        const list = rows.filter((a) => bankOf(a) === bank);
        return h('div', { class: 'bank-card', onclick: () => showBank(bank) },
          h('div', { class: 'bank-title' }, bank, h('span', { class: 'muted' }, list[0].kind === 'cash' ? 'Наличные' : 'Банк')),
          h('div', { class: 'bank-lines' }, list.map((a) => h('div', { class: `bank-line${a.active ? '' : ' off-row'}` },
            h('span', {}, a.currency === 'TJS' ? 'Сомони' : a.currency), h('b', { class: a.balance < -0.005 ? 'late' : '' }, moneyIn(a.balance, a.currency)),
            a.currency !== 'TJS' ? h('small', { class: 'muted' }, `≈ ${money(a.value)}`) : null))),
          h('div', { class: 'bank-total' }, h('span', { class: 'muted' }, 'Всего'), h('b', {}, money(sum(list, (a) => a.value)))),
          h('button', { class: 'link', onclick: (ev) => { ev.stopPropagation(); addCurrency(bank, list); } }, '+ Валюта'));
      }))
      : h('div', { class: 'empty' }, 'Счетов пока нет. Нажмите «+ Счёт».'));
  };
  const closedBox = h('input', { type: 'checkbox' });
  closedBox.addEventListener('change', () => { showClosed = closedBox.checked; draw(); });
  view.replaceChildren(
    h('h1', {}, 'Банки и счета'),
    h('p', { class: 'sub-title' }, `Где лежат деньги: карточка банка показывает остатки по каждой валюте. Нажмите на карточку, чтобы увидеть все операции. Итоги в ${CURRENCY}`),
    h('div', { class: 'toolbar' }, h('label', { class: 'check', style: 'display:flex;gap:6px;align-items:center;color:var(--text);margin:0;white-space:nowrap' }, closedBox, 'Показать закрытые'), h('div', { class: 'spacer' }),
      h('button', { onclick: ratesDialog }, 'Курсы валют'),
      h('button', { onclick: () => transferForm(accounts, null, () => route()) }, '⇄ Перемещение'),
      h('button', { class: 'primary', onclick: () => editAccount(null) }, '+ Счёт')),
    tiles, tableBox,
    h('div', { class: 'link-box' }, h('b', {}, 'Как это работает'),
      h('ul', {},
        h('li', {}, 'Ордер в ', h('a', { href: '#/cash', class: 'xlink' }, 'кассе'), ' привязан к счёту. Для валютного счёта сумма вводится в валюте, а в отчёты идёт пересчитанная по курсу ордера.'),
        h('li', {}, 'Перемещение между счетами (например, из кассы на долларовый счёт по курсу 9,22) не доход и не расход: меняется только то, где лежат деньги.'),
        h('li', {}, 'Курсовая разница = стоимость валютных остатков по сегодняшнему курсу минус стоимость по курсам, по которым вы их получили. Она видна в ', h('a', { href: '#/balance', class: 'xlink' }, 'балансе'), ' и не искажает прибыль.'))));
  draw();
}

/* ---------- Роутинг ---------- */
const pages = {
  employees: renderEmployees,
  cash: renderCash,
  accounts: renderAccounts,
  assets: renderAssets,
  pnl: () => renderReport('pnl'),
  cashflow: () => renderReport('cashflow'),
  balance: () => renderReport('balance'),
};

/* ---------- Скачать таблицы страницы в Excel (CSV) ---------- */
const EXPORT_NAMES = { repairs: 'zayavki', clients: 'klienty', cash: 'kassa', accounts: 'banki_i_scheta', assets: 'osnovnye_sredstva', pnl: 'opiu', cashflow: 'dds', balance: 'balans', employees: 'sotrudniki' };

// Выгружается ровно то, что на экране: с учётом фильтров, поиска и выбранного периода.
function exportPage(name) {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const cellText = (c) => {
    const copy = c.cloneNode(true);
    copy.querySelectorAll('button, .link').forEach((x) => x.remove()); // кнопки «Изменить», «Удалить» в файл не нужны
    const t = [...copy.childNodes].map((n) => n.textContent.replace(/[\u00a0\u202f]/g, ' ').trim()).filter(Boolean).join(' · ');
    const m = t.replace('−', '-');
    return /^-?(\d{1,3}( \d{3})+|\d+)(,\d+)?$/.test(m) ? m.replace(/ /g, '') : t; // чистые числа остаются числами для Excel (телефоны и «+992…» остаются текстом)
  };
  const title = view.querySelector('h1')?.textContent ?? '';
  const sub = view.querySelector('.sub-title')?.textContent ?? '';
  const lines = [[q(title)], [q(`Сформировано: ${fmtDate(today())}`)]];
  if (sub) lines.push([q(sub)]);
  lines.push([]);
  for (const table of view.querySelectorAll('table')) {
    const rows = [...table.querySelectorAll('tr')].filter((r) => r.offsetParent);
    if (!rows.length) continue;
    const card = table.closest('.card, .report, section, div');
    const heading = [...(card?.parentElement?.children ?? [])].slice(0, [...(card?.parentElement?.children ?? [])].indexOf(card)).reverse().find((e) => /^H[1-3]$/.test(e.tagName) || e.classList.contains('sec-head'));
    if (heading && heading.tagName !== 'H1') lines.push([q(heading.textContent.trim())]);
    for (const r of rows) lines.push([...r.children].map((c) => q(cellText(c))));
    lines.push([]);
  }
  // страницы с карточками вместо таблиц
  const cards = [...view.querySelectorAll('.bank-card')];
  if (cards.length) {
    lines.push(['Банк', 'Вид', 'Валюта', 'Остаток', 'В сомони'].map(q));
    for (const c of cards) {
      const bank = c.querySelector('.bank-title').firstChild.textContent;
      const kind = c.querySelector('.bank-title .muted')?.textContent ?? '';
      for (const l of c.querySelectorAll('.bank-line')) {
        const [cur, bal, tjs] = [...l.children].map((x) => x.textContent.replace(/[\u00a0\u202f]/g, ' ').trim());
        const amount = bal.replace(/\s[A-Z]{3}$|\sсомони$/, '').replace(/ /g, '');
        lines.push([bank, kind, cur, amount, (tjs ?? bal).replace(/^≈\s*/, '').replace(/\sсомони$/, '').replace(/ /g, '')].map(q));
      }
    }
    lines.push([]);
  }
  const people = [...view.querySelectorAll('.emp-card')];
  if (people.length) {
    lines.push(['ФИО', 'Должность', 'Зарплата в месяц', 'Стаж и отпуск', 'Статус'].map(q));
    for (const c of people) {
      const [fio, pos, pay, tenure] = [...c.querySelectorAll('.emp-info > div')].map((x) => x.textContent.replace(/[\u00a0\u202f]/g, ' ').trim());
      lines.push([fio, pos, (pay ?? '').replace(/\s*\/\s*мес\.$/, '').replace(/\sсомони$/, '').replace(/ /g, ''), tenure, c.classList.contains('off') ? 'Уволен' : 'Работает'].map(q));
    }
    lines.push([]);
  }
  if (lines.length <= 4) return toast('На странице нет данных для скачивания');
  const csv = '\uFEFF' + lines.map((l) => l.join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url; link.download = `${EXPORT_NAMES[name] ?? name}_${today()}.csv`;
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function addExportButton(name) {
  view.querySelector('.export-btn')?.remove();
  const h1 = view.querySelector('h1');
  if (!h1 || name === 'dashboard') return;
  h1.classList.add('with-export');
  h1.append(h('button', { class: 'export-btn', type: 'button', title: 'Скачать таблицу в Excel (то, что сейчас на экране)', onclick: () => exportPage(name) }, '⬇ Скачать'));
}
// На телефоне «Скачать» — значок в верхней полосе, а длинные наборы фильтров свёрнуты под кнопкой «Фильтры».
const phone = matchMedia('(max-width: 760px)');
function mobilize(name) {
  view.querySelector('h1')?.classList.add('page-title');
  const slot = $('#topbar-export');
  slot.replaceChildren(view.querySelector('.export-btn') ? h('button', { type: 'button', class: 'link', title: 'Скачать в Excel', 'aria-label': 'Скачать в Excel', onclick: () => exportPage(name) }, '⬇') : '');
  for (const f of view.querySelectorAll('.filters')) {
    if (f.parentElement.matches('details.filters-box') || f.querySelectorAll('select, input').length < 4) continue;
    const box = h('details', { class: 'filters-box', open: !phone.matches }, h('summary', {}, 'Фильтры'));
    f.replaceWith(box); box.append(f);
  }
}

const svc = initService({ h, api, toast, openForm, field, confirmDialog, money, fmt, fmtDate, today, view, dialog, wipeDialog });
Object.assign(pages, svc.pages);
let me = null;
// Какой раздел нужен для каждой страницы. Главный админ видит всё, остальным — что он отметил (сервер проверяет сам).
const PAGE_SEC = { dashboard: 'dashboard', repairs: ['repairs', 'repairs_view'], clients: 'clients', sms: 'sms', master: 'master', topay: 'topay', cash: 'cash', accounts: 'accounts',
  pnl: 'reports', cashflow: 'reports', balance: 'reports', assets: 'reports', employees: 'staff', masters: 'staff', users: 'access', settings: 'access' };
const has = (k) => me.sections.includes(k);
const allowed = (name) => [PAGE_SEC[name]].flat().some(has);
const HOME = () => ['dashboard', 'repairs', 'topay', 'master', 'clients', 'sms', 'cash', 'pnl', 'employees', 'users'].find((p) => allowed(p)) ?? 'repairs';

// Переход между разделами: сразу показываем «Загрузка…» и открываем страницу сверху.
// Тихое обновление (раз в 20 секунд) идёт без заглушки и без прокрутки.
let routeSeq = 0;
let shown = null;
async function route({ quiet = null } = {}) {
  const [raw, arg] = (location.hash.replace('#/', '') || HOME()).split('/'); // «clients/12» — карточка клиента
  const name = pages[raw] && (allowed(raw) || (raw === 'repairs' && arg)) ? raw : HOME(); // заявку по ссылке открывает любой, кому сервер её покажет
  if (quiet === null) quiet = name === shown; // после сохранения на той же странице — без заглушки
  shown = name;
  const page = pages[name];
  const seq = ++routeSeq;
  document.querySelectorAll('a[data-route]').forEach((a) => a.classList.toggle('active', a.dataset.route === name));
  document.querySelector('.sidebar nav a.active')?.closest('.sect')?.classList.add('open'); // раздел с открытой страницей раскрыт
  $('#topbar-title').textContent = document.querySelector(`.sidebar nav a[data-route="${name}"]`)?.title ?? 'EcoCars';
  // если раздела нет внизу, подсвечиваем «Ещё»
  $('#tabbar').querySelector('button.tab')?.classList.toggle('active', !$('#tabbar').querySelector(`a[data-route="${name}"]`));
  const y = window.scrollY;
  if (!quiet) { view.replaceChildren(h('div', { class: 'page-loading' }, h('span', { class: 'spinner' }), 'Загрузка…')); window.scrollTo(0, 0); }
  try {
    await page(name === raw ? arg : undefined);
    if (seq !== routeSeq) return;
    addExportButton(name);
    mobilize(name);
    if (quiet) window.scrollTo(0, y);
  } catch (e) { if (seq === routeSeq) view.replaceChildren(h('div', { class: 'card' }, h('div', { class: 'empty' }, e.message))); }
}

document.querySelectorAll('.sidebar nav .group').forEach((g) => g.addEventListener('click', () => g.parentElement.classList.toggle('open')));

/* ---------- Оболочка: иконки меню, нижняя панель на телефоне, «Ещё», сворачивание меню ---------- */
const svg = (d) => { const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); el.setAttribute('viewBox', '0 0 24 24'); el.setAttribute('class', 'nav-ico'); el.setAttribute('aria-hidden', 'true'); el.innerHTML = d; return el; };
const ICONS = {
  dashboard: '<path d="M4 13h6V4H4zm0 7h6v-5H4zm10 0h6v-9h-6zm0-16v5h6V4z"/>',
  master: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>',
  repairs: '<path d="M5 17h14M6 17l1.5-5h9L18 17M7 17v2M17 17v2"/><circle cx="8" cy="14.5" r=".6"/><circle cx="16" cy="14.5" r=".6"/><path d="M9 7h6M12 4v6"/>',
  clients: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6"/>',
  sms: '<path d="M4 5h16v11H8l-4 4z"/>',
  topay: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M7 15h4"/>',
  cash: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>',
  accounts: '<path d="M3 10l9-6 9 6M5 10v8M10 10v8M14 10v8M19 10v8M3 20h18"/>',
  pnl: '<path d="M4 20V4M4 20h16M8 16l4-5 3 3 5-6"/>',
  cashflow: '<path d="M7 4v16M7 4L4 7M7 4l3 3M17 20V4M17 20l-3-3M17 20l3-3"/>',
  balance: '<path d="M12 4v16M5 8h14M5 8l-2.5 6a3 3 0 0 0 5 0zM19 8l-2.5 6a3 3 0 0 0 5 0zM8 20h8"/>',
  assets: '<path d="M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8"/>',
  employees: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  masters: '<path d="M4 20h16M7 20V10M12 20V5M17 20v-7"/>',
  users: '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
};
const SHORT = { dashboard: 'Сводка', master: 'Машины', repairs: 'Заявки', clients: 'Клиенты', sms: 'SMS', topay: 'К оплате', cash: 'Касса', accounts: 'Счета',
  pnl: 'ОПиУ', cashflow: 'ДДС', balance: 'Баланс', assets: 'ОС', employees: 'Сотрудники', masters: 'Мастера', users: 'Доступ', settings: 'Настройки' };
// какие разделы вынесены вниз на телефоне (первые 4 разрешённые); остальные — в «Ещё»
const TAB_ORDER = ['repairs', 'master', 'topay', 'cash', 'clients', 'dashboard', 'employees', 'pnl', 'accounts', 'balance'];
document.querySelectorAll('.sidebar nav a[data-route]').forEach((a) => {
  const ico = ICONS[a.dataset.route];
  if (ico) a.prepend(svg(ico));
  const txt = [...a.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
  if (txt) { const sp = h('span', { class: 'nav-text' }, txt.textContent.trim()); txt.replaceWith(sp); }
  a.title = a.textContent.trim();
});
const collapseBtn = $('#collapse-btn');
const setCollapsed = (on) => { document.body.classList.toggle('nav-collapsed', on); localStorage.setItem('navCollapsed', on ? '1' : ''); collapseBtn.title = on ? 'Развернуть меню' : 'Свернуть меню'; };
collapseBtn.addEventListener('click', () => setCollapsed(!document.body.classList.contains('nav-collapsed')));
setCollapsed(localStorage.getItem('navCollapsed') === '1');
const sheet = $('#more-sheet');
const closeSheet = () => { sheet.hidden = true; };
$('#more-close').addEventListener('click', closeSheet);
sheet.addEventListener('click', (e) => { if (e.target === sheet || e.target.closest('a')) closeSheet(); });
function buildTabbar() {
  const routes = [...document.querySelectorAll('.sidebar nav a[data-route]')].filter((a) => !a.hidden).map((a) => a.dataset.route);
  const main = TAB_ORDER.filter((r) => routes.includes(r)).slice(0, routes.length > 5 ? 4 : 5);
  const tab = (r) => h('a', { href: `#/${r}`, 'data-route': r, class: 'tab' }, svg(ICONS[r]), h('span', {}, SHORT[r]), h('b', { class: 'nav-badge', 'data-badge': r }));
  const rest = routes.filter((r) => !main.includes(r));
  $('#tabbar').replaceChildren(...main.map(tab), rest.length ? h('button', { type: 'button', class: 'tab', onclick: () => { sheet.hidden = false; } }, svg(ICONS.more), h('span', {}, 'Ещё')) : null);
  document.body.classList.toggle('has-tabbar', routes.length > 1);
  // «Ещё»: все разделы по группам, как в боковом меню (там же выход и смена пароля)
  const groups = [...document.querySelectorAll('.sidebar nav > a[data-route], .sidebar nav .sect')].filter((x) => !x.hidden).map((x) => {
    const links = x.matches('a') ? [x] : [...x.querySelectorAll('a[data-route]')].filter((a) => !a.hidden);
    return h('div', { class: 'sheet-group' }, x.matches('.sect') ? h('div', { class: 'sheet-title' }, x.querySelector('.group').textContent) : null,
      h('div', { class: 'sheet-grid' }, links.map((a) => h('a', { href: `#/${a.dataset.route}`, 'data-route': a.dataset.route, class: 'sheet-link' }, svg(ICONS[a.dataset.route]), h('span', {}, a.title)))));
  });
  $('#more-body').replaceChildren(...groups, h('div', { class: 'sheet-me' }, $('#me').cloneNode(true)));
  $('#more-body').querySelectorAll('.sheet-me button').forEach((b, i) => { b.onclick = () => { closeSheet(); $('#me').querySelectorAll('button')[i].click(); }; });
}

/* ---------- Таблицы на телефоне превращаются в карточки: каждой ячейке — подпись из заголовка ---------- */
function labelTables(root) {
  for (const t of root.querySelectorAll('table:not(.report):not([data-rt])')) {
    t.dataset.rt = '1';
    const heads = [...t.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    if (!heads.length) { t.classList.add('rt-plain'); continue; }
    t.classList.add('rt');
    for (const tr of t.querySelectorAll('tbody tr, tfoot tr')) [...tr.children].forEach((td, i) => { if (heads[i] && !td.dataset.label) td.dataset.label = heads[i]; });
  }
}
for (const root of [view, dialog]) new MutationObserver(() => labelTables(root)).observe(root, { childList: true, subtree: true });
dialog.addEventListener('close', () => { if (!dialog.open) dialog.classList.remove('wide', 'master-dlg', 'repair-dlg'); });

async function boot(user) {
  me = user;
  svc.setUser(user);
  document.body.classList.remove('login-mode');
  // Только мастер (без других разделов) работает в простом режиме: крупные кнопки, без меню.
  document.body.dataset.role = me.role === 'master' ? 'master' : 'office';
  document.querySelectorAll('.sidebar nav a[data-route]').forEach((a) => { a.hidden = !allowed(a.dataset.route); });
  document.querySelectorAll('.sidebar nav .sect').forEach((s) => { s.hidden = ![...s.querySelectorAll('a[data-route]')].some((a) => !a.hidden); });
  document.body.classList.remove('booting');
  $('#me').replaceChildren(h('div', { class: 'me-name' }, me.full_name, h('small', {}, me.role_label)),
    h('button', { class: 'link', onclick: () => svc.changePassword() }, 'Сменить пароль'),
    h('button', { class: 'link', onclick: async () => { await api('/auth/logout', 'POST', {}); location.hash = ''; location.reload(); } }, 'Выйти'));
  $('#topbar-user').replaceChildren(h('button', { type: 'button', class: 'link', onclick: () => { sheet.hidden = false; } }, me.full_name.split(' ')[0]));
  buildTabbar();
  const meta = await svc.loadMeta();
  $('#brand-name').textContent = meta.company_name;
  if (has('cash') || has('topay')) cashMeta = await api('/cash/meta');
  if (has('staff')) hrKinds = await api('/hr/kinds');
  if (me.role === 'director') drawDemo();
  window.addEventListener('hashchange', () => { document.querySelectorAll('dialog[open]').forEach((d) => d.close()); route({ quiet: false }); });
  await route();
  // Уведомления: раз в 20 секунд проверяем, не появилось ли новых задач; экран мастера и кассы обновляется сам.
  const refresh = () => { const [cur, arg] = (location.hash.replace('#/', '') || HOME()).split('/'); if (arg) return; if (['master', 'topay', 'repairs', 'dashboard'].includes(cur) && !dialog.open) route({ quiet: true }); };
  svc.pollTasks();
  setInterval(() => svc.pollTasks(refresh), 20000);
}

const state = await api('/auth/state');
if (state.user) boot(state.user);
else svc.renderLogin(state, (u) => boot(u));

// Демо-данные: кнопка видна, пока база пуста; после загрузки появляется «Удалить демо-данные».
async function drawDemo() {
  const box = $('#demo');
  const st = await api('/demo');
  if (!st.loaded) {
    box.replaceChildren(h('div', { class: 'hint' }, st.empty ? 'Пока всё пусто. Можно посмотреть, как это выглядит с примерами.' : 'Можно добавить примеры (ваши записи не тронем).'),
      h('button', { class: 'primary', onclick: async () => { try { await api('/demo', 'POST'); toast('Демо-данные добавлены'); location.reload(); } catch (e) { toast(e.message); } } }, 'Заполнить демо-данными'));
  } else {
    box.replaceChildren(h('div', { class: 'hint' }, 'Сейчас в CRM демо-данные: можно смело нажимать.'), h('button', { onclick: () => confirmDialog('Удалить демо-данные и демо-сотрудников? Ваши собственные записи останутся.', async () => { await api('/demo', 'DELETE'); toast('Демо-данные удалены'); location.reload(); }) }, 'Удалить демо-данные'));
  }
}

function wipeDialog() {
  const input = h('input', { placeholder: 'ОЧИСТИТЬ', autocomplete: 'off' });
  const yes = h('button', { class: 'primary danger', disabled: true, onclick: async () => {
    busy(yes, true);
    try { await api('/wipe', 'POST', { confirm: input.value }); dialog.close(); toast('База очищена'); location.reload(); }
    catch (e) { toast(e.message); } finally { busy(yes, false); }
  } }, 'Очистить всё');
  input.oninput = () => { yes.disabled = input.value.trim().toUpperCase() !== 'ОЧИСТИТЬ'; };
  dialog.classList.remove('repair-dlg');
  dialog.replaceChildren(
    h('div', { class: 'dlg-head' }, h('h2', {}, 'Очистить всё')),
    h('p', {}, 'Будут удалены навсегда: клиенты, машины, заявки, накладные, договоры, касса, переводы, сотрудники, основные средства и все пользователи, кроме вас. Восстановить нельзя.'),
    h('p', { class: 'hint' }, 'Сначала скачайте копию базы — из неё можно будет посмотреть или восстановить данные.'),
    h('a', { class: 'btn', style: 'text-decoration:none;margin-bottom:10px', href: '/api/backup', download: '' }, 'Скачать копию базы'),
    h('label', {}, 'Введите слово ОЧИСТИТЬ', input),
    h('div', { class: 'dialog-actions' }, h('button', { onclick: () => dialog.close() }, 'Отмена'), yes));
  dialog.showModal();
  input.focus();
}
