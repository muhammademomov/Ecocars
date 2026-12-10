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

let units = [];
const factor = (k) => ({ g: 1, kg: 1000, ml: 1, l: 1000, pcs: 1 })[k] ?? 1;
const unitLabel = (k) => units.find((u) => u.key === k)?.label ?? k;
const unitsOfFamily = (matUnit) => {
  const fam = units.find((u) => u.key === matUnit)?.family;
  return units.filter((u) => u.family === fam);
};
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
  if (!res.ok) { const err = new Error(data.error || 'Ошибка запроса'); err.code = data.code; throw err; }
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
function openForm(title, build, onSubmit, submitLabel = 'Сохранить', onCancel = null) {
  const err = h('div', { class: 'error' });
  const form = h('form', { method: 'dialog' });
  const collect = build(form);
  form.append(err, h('div', { class: 'dialog-actions' },
    h('button', { type: 'button', onclick: () => { dialog.close(); onCancel?.(); } }, 'Отмена'),
    h('button', { type: 'submit', class: 'primary' }, submitLabel)));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    try {
      await onSubmit(collect());
      dialog.close();
    } catch (ex) { err.textContent = ex.message; }
  });
  dialog.classList.remove('repair-dlg');
  dialog.replaceChildren(h('h2', {}, title), form);
  if (!dialog.open) dialog.showModal();
}

const field = (label, input) => h('div', { class: 'field' }, h('label', {}, label), input);

function confirmDialog(message, onYes, label = 'Удалить') {
  dialog.replaceChildren(
    h('h2', {}, 'Подтверждение'), h('p', {}, message),
    h('div', { class: 'dialog-actions' },
      h('button', { onclick: () => dialog.close() }, 'Отмена'),
      h('button', {
        class: 'primary danger', onclick: async () => {
          try { await onYes(); dialog.close(); } catch (e) { dialog.close(); toast(e.message); }
        },
      }, label)));
  dialog.showModal();
}

// Строка состава: сырьё, количество, единица (единицы подбираются под выбранное сырьё).
function ingredientRow(materials, ing, { onChange } = {}) {
  const mat = h('select', { required: true }, materials.map((m) => h('option', { value: m.id, selected: ing?.material_id === m.id }, m.name)));
  const amount = h('input', { type: 'number', min: 0, step: 'any', required: true, placeholder: 'Количество', value: ing?.amount ?? '' });
  const unit = h('select', {});
  const fillUnits = (keep) => {
    const m = materials.find((x) => x.id === Number(mat.value));
    unit.replaceChildren(...unitsOfFamily(m.unit).map((u) => h('option', { value: u.key, selected: u.key === (keep ?? m.unit) }, u.label)));
  };
  fillUnits(ing?.unit);
  mat.addEventListener('change', () => { fillUnits(); onChange?.(); });
  amount.addEventListener('input', () => onChange?.());
  unit.addEventListener('change', () => onChange?.());
  const row = h('div', { class: 'ing' }, mat, amount, unit,
    h('button', { type: 'button', class: 'link danger', title: 'Убрать', onclick: () => { row.remove(); onChange?.(); } }, '✕'));
  return row;
}

const readRows = (list) => [...list.children].map((r) => {
  const [mat, amount, unit] = r.querySelectorAll('select, input');
  return { material_id: Number(mat.value), amount: amount.value, unit: unit.value };
});

/* ---------- Сырьё ---------- */
async function renderMaterials() {
  const items = await api('/materials');
  const edit = (m) => openForm(m ? 'Изменить сырьё' : 'Новое сырьё', (form) => {
    const name = h('input', { required: true, value: m?.name ?? '', placeholder: 'Например: Порошок' });
    const unit = h('select', {}, units.map((u) => h('option', { value: u.key, selected: m?.unit === u.key }, u.label)));
    const qty = h('input', { type: 'number', min: 0, step: 'any', required: true, value: m?.initial_quantity ?? 0 });
    const price = h('input', { type: 'number', min: 0, step: 'any', required: true, value: m?.price ?? 0 });
    const priceLabel = h('label', {}, `Цена за 1 ${unitLabel(m?.unit ?? units[0].key)}, ${CURRENCY}`);
    unit.addEventListener('change', () => { priceLabel.textContent = `Цена за 1 ${unitLabel(unit.value)}, ${CURRENCY}`; });
    const sum = h('div', { class: 'hint' });
    const showSum = () => {
      const q = Number(qty.value) || 0;
      const p = Number(price.value) || 0;
      sum.textContent = `Итого сумма: ${money(q * p)}`
        + (m ? ` · использовано в производстве ${fmt(m.used_quantity, 3)} ${unitLabel(m.unit)}, остаток ${fmt(Math.max(0, q - m.used_quantity), 3)} ${unitLabel(m.unit)}` : '');
    };
    [qty, price].forEach((i) => i.addEventListener('input', showSum));
    showSum();
    form.append(
      field('Название', name),
      h('div', { class: 'row two' }, field('Единица измерения', unit), field('Количество', qty)),
      h('div', { class: 'field' }, priceLabel, price),
      sum);
    return () => ({ name: name.value, unit: unit.value, initial_quantity: qty.value, price: price.value });
  }, async (data) => {
    await api(m ? `/materials/${m.id}` : '/materials', m ? 'PUT' : 'POST', data);
    toast('Сохранено');
    route();
  });

  const sumOf = (qtyOf) => items.reduce((sum, m) => sum + qtyOf(m) * m.price, 0);

  view.replaceChildren(
    h('h1', {}, 'Сырьё'),
    h('p', { class: 'sub-title' }, `Что хранится на складе и идёт в производство. Цены и суммы указаны в ${CURRENCY}`),
    h('div', { class: 'toolbar' }, h('div', { class: 'spacer' }),
      h('button', { class: 'primary', onclick: () => edit(null) }, '+ Добавить сырьё')),
    h('div', { class: 'card' }, items.length
      ? h('table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'Название'), h('th', {}, 'Единица измерения'), h('th', { class: 'num' }, 'Количество'),
          h('th', { class: 'num' }, 'Цена за ед.'), h('th', { class: 'num' }, 'Итого сумма'),
          h('th', { class: 'num rest' }, 'Остаток'), h('th', { class: 'num rest' }, 'Остаток по сумме'), h('th', {}))),
        h('tbody', {}, items.map((m) => h('tr', {},
          h('td', {}, m.name),
          h('td', {}, unitLabel(m.unit)),
          h('td', { class: 'num' }, fmt(m.initial_quantity, 3)),
          h('td', { class: 'num' }, fmt(m.price)),
          h('td', { class: 'num' }, fmt(m.initial_quantity * m.price)),
          h('td', { class: 'num rest strong', title: `Использовано в производстве: ${fmt(m.used_quantity, 3)} ${unitLabel(m.unit)}` }, `${fmt(m.quantity, 3)} ${unitLabel(m.unit)}`),
          h('td', { class: 'num rest strong' }, fmt(m.quantity * m.price)),
          h('td', { class: 'actions' },
            h('button', { class: 'link', onclick: () => edit(m) }, 'Изменить'),
            h('button', { class: 'link danger', onclick: () => confirmDialog(`Удалить «${m.name}»?`, async () => { await api(`/materials/${m.id}`, 'DELETE'); toast('Удалено'); route(); }) }, 'Удалить'))))),
        h('tfoot', {}, h('tr', {},
          h('td', { colspan: 4 }, 'Итого'),
          h('td', { class: 'num' }, fmt(sumOf((m) => m.initial_quantity))),
          h('td', {}),
          h('td', { class: 'num' }, fmt(sumOf((m) => m.quantity))),
          h('td', {}))))
      : h('div', { class: 'empty' }, 'Сырья пока нет. Нажмите «Добавить сырьё».')));
}

/* ---------- Продукты ---------- */
async function renderProducts() {
  const [products, materials] = await Promise.all([api('/products'), api('/materials')]);

  const showProduct = (p) => {
    dialog.replaceChildren(
      h('h2', {}, p.name),
      ...(p.description ? [h('p', { class: 'sub-title' }, p.description)] : []),
      h('div', { class: 'card' },
        p.ingredients.length ? h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Сырьё'), h('th', { class: 'num' }, 'Количество'), h('th', { class: 'num' }, 'Цена за ед.'), h('th', { class: 'num' }, 'Стоимость'))),
          h('tbody', {}, p.ingredients.map((i) => h('tr', {},
            h('td', {}, i.material_name),
            h('td', { class: 'num' }, `${fmt(i.amount, 3)} ${unitLabel(i.unit)}`),
            h('td', { class: 'num' }, `${money(i.material_price)} / ${unitLabel(i.material_unit)}`),
            h('td', { class: 'num' }, money(i.cost))))))
          : h('div', { class: 'empty' }, 'Состав не указан'),
        h('div', { class: 'total' }, h('span', {}, 'Себестоимость'), h('span', {}, money(p.total_cost)))),
      h('div', { class: 'dialog-actions' },
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { class: 'primary', onclick: () => { dialog.close(); editProduct(p); } }, 'Изменить')));
    dialog.showModal();
  };

  const editProduct = (p) => {
    if (!materials.length) { toast('Сначала добавьте сырьё в разделе «Сырьё»'); return; }
    openForm(p ? 'Изменить продукт' : 'Новый продукт', (form) => {
      const name = h('input', { required: true, value: p?.name ?? '', placeholder: 'Например: Витамин C' });
      const desc = h('textarea', { rows: 2 }, p?.description ?? '');
      const list = h('div', {});
      const addRow = (ing) => list.append(ingredientRow(materials, ing));
      (p?.ingredients.length ? p.ingredients : [null]).forEach(addRow);
      form.append(field('Название продукта', name), field('Описание', desc),
        h('label', {}, 'Состав на 1 единицу продукта: какое сырьё и сколько используется'), list,
        h('button', { type: 'button', onclick: () => addRow(null) }, '+ Добавить сырьё в состав'));
      return () => ({ name: name.value, description: desc.value, ingredients: readRows(list) });
    }, async (data) => {
      await api(p ? `/products/${p.id}` : '/products', p ? 'PUT' : 'POST', data);
      toast('Сохранено');
      route();
    });
  };

  view.replaceChildren(
    h('h1', {}, 'Продукты'),
    h('p', { class: 'sub-title' }, 'Что производит завод и из какого сырья'),
    h('div', { class: 'toolbar' }, h('div', { class: 'spacer' }),
      h('button', { class: 'primary', onclick: () => editProduct(null) }, '+ Добавить продукт')),
    h('div', { class: 'card' }, products.length
      ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Продукт'), h('th', {}, 'Состав'), h('th', { class: 'num' }, 'Себестоимость'), h('th', {}))),
        h('tbody', {}, products.map((p) => h('tr', { class: 'clickable', onclick: () => showProduct(p) },
          h('td', {}, p.name),
          h('td', {}, h('span', { class: 'badge' }, `${p.ingredients.length} вид. сырья`)),
          h('td', { class: 'num' }, money(p.total_cost)),
          h('td', { class: 'actions', onclick: (e) => e.stopPropagation() },
            h('button', { class: 'link', onclick: () => editProduct(p) }, 'Изменить'),
            h('button', { class: 'link danger', onclick: () => confirmDialog(`Удалить продукт «${p.name}»?`, async () => { await api(`/products/${p.id}`, 'DELETE'); toast('Удалено'); route(); }) }, 'Удалить'))))))
      : h('div', { class: 'empty' }, 'Продуктов пока нет. Нажмите «Добавить продукт».')));
}

/* ---------- Производство ---------- */
const fmtDate = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('ru-RU');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const round = (n) => +Number(n).toFixed(6);

async function renderProduction() {
  const [runs, products, materials] = await Promise.all([api('/production'), api('/products'), api('/materials')]);

  const showRun = (r) => {
    dialog.replaceChildren(
      h('h2', {}, `${r.product_name} × ${fmt(r.quantity, 3)}`),
      h('p', { class: 'sub-title' }, `Выпущено ${fmtDate(r.produced_at)}${r.note ? ` · ${r.note}` : ''}`),
      h('label', {}, 'Что использовано'),
      h('div', { class: 'card' },
        h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Сырьё'), h('th', { class: 'num' }, 'Использовано'), h('th', { class: 'num' }, 'Цена за ед.'), h('th', { class: 'num' }, 'Стоимость'))),
          h('tbody', {}, r.items.map((i) => h('tr', {},
            h('td', {}, i.material_name),
            h('td', { class: 'num' }, `${fmt(i.amount, 3)} ${unitLabel(i.unit)}`),
            h('td', { class: 'num' }, `${money(i.price)} / ${unitLabel(i.material_unit)}`),
            h('td', { class: 'num' }, money(i.cost)))))),
        h('div', { class: 'total' }, h('span', {}, 'Себестоимость партии'), h('span', {}, money(r.total_cost))),
        h('div', { class: 'total' }, h('span', {}, 'Себестоимость 1 единицы'), h('span', {}, money(r.unit_cost)))),
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'danger', onclick: () => confirmDialog('Отменить этот выпуск? Использованное сырьё вернётся на склад.', async () => { await api(`/production/${r.id}`, 'DELETE'); toast('Выпуск отменён, сырьё возвращено'); route(); }, 'Отменить выпуск') }, 'Отменить выпуск'),
        h('div', { class: 'spacer', style: 'flex:1' }),
        h('button', { class: 'primary', onclick: () => dialog.close() }, 'Закрыть')));
    dialog.showModal();
  };

  const addRun = () => {
    if (!products.length) { toast('Сначала добавьте продукт в разделе «Продукты»'); return; }
    openForm('Новое производство', (form) => {
      const prod = h('select', { required: true }, products.map((p) => h('option', { value: p.id }, p.name)));
      const qty = h('input', { type: 'number', min: 0, step: 'any', required: true, value: 1 });
      const date = h('input', { type: 'date', required: true, value: today() });
      const note = h('input', { placeholder: 'Необязательно: партия, смена, заметка' });
      const list = h('div', {});
      const warn = h('div', { class: 'error' });
      let edited = false;

      const checkStock = () => {
        const need = new Map();
        for (const r of readRows(list)) {
          const m = materials.find((x) => x.id === r.material_id);
          const a = Number(r.amount);
          if (!m || !(a > 0)) continue;
          need.set(m.id, (need.get(m.id) ?? 0) + (a * factor(r.unit)) / factor(m.unit));
        }
        const lacks = [...need].map(([id, n]) => ({ m: materials.find((x) => x.id === id), n })).filter(({ m, n }) => n > m.quantity + 1e-9);
        warn.textContent = lacks.map(({ m, n }) => `Не хватает «${m.name}»: нужно ${fmt(n, 3)} ${unitLabel(m.unit)}, на складе ${fmt(m.quantity, 3)} ${unitLabel(m.unit)}`).join('\n');
      };
      const rowOpts = { onChange: () => { edited = true; checkStock(); } };
      const addRow = (ing) => list.append(ingredientRow(materials, ing, rowOpts));
      const fillFromRecipe = () => {
        const p = products.find((x) => x.id === Number(prod.value));
        const q = Number(qty.value) > 0 ? Number(qty.value) : 1;
        list.replaceChildren();
        for (const i of p.ingredients) addRow({ material_id: i.material_id, unit: i.unit, amount: round(i.amount * q) });
        edited = false;
        checkStock();
      };
      prod.addEventListener('change', fillFromRecipe);
      qty.addEventListener('input', () => { if (!edited) fillFromRecipe(); });
      fillFromRecipe();

      warn.style.whiteSpace = 'pre-line';
      form.append(
        field('Какой продукт произведён', prod),
        h('div', { class: 'row two' }, field('Сколько единиц произведено', qty), field('Дата', date)),
        h('label', {}, 'Что использовано (подставляется по составу продукта, можно изменить)'), list,
        h('button', { type: 'button', onclick: () => { addRow(null); edited = true; checkStock(); } }, '+ Добавить сырьё'),
        warn,
        h('div', { class: 'field', style: 'margin-top:14px' }, h('label', {}, 'Примечание'), note));
      return () => ({ product_id: Number(prod.value), quantity: qty.value, produced_at: date.value, note: note.value, items: readRows(list) });
    }, async (data) => {
      await api('/production', 'POST', data);
      toast('Выпуск записан, сырьё списано со склада');
      route();
    }, 'Записать выпуск');
  };

  view.replaceChildren(
    h('h1', {}, 'Производство'),
    h('p', { class: 'sub-title' }, 'Выпуск продукции: что произведено и сколько сырья ушло'),
    h('div', { class: 'toolbar' }, h('div', { class: 'spacer' }),
      h('button', { class: 'primary', onclick: addRun }, '+ Добавить производство')),
    h('div', { class: 'card' }, runs.length
      ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Дата'), h('th', {}, 'Продукт'), h('th', { class: 'num' }, 'Количество'), h('th', {}, 'Использовано'), h('th', { class: 'num' }, 'Себестоимость'), h('th', { class: 'num' }, 'За 1 ед.'))),
        h('tbody', {}, runs.map((r) => h('tr', { class: 'clickable', onclick: () => showRun(r) },
          h('td', {}, fmtDate(r.produced_at)),
          h('td', {}, r.product_name),
          h('td', { class: 'num' }, fmt(r.quantity, 3)),
          h('td', {}, h('span', { class: 'badge' }, `${r.items.length} вид. сырья`)),
          h('td', { class: 'num' }, money(r.total_cost)),
          h('td', { class: 'num' }, money(r.unit_cost))))))
      : h('div', { class: 'empty' }, 'Выпусков пока нет. Нажмите «Добавить производство».')));
}

/* ---------- Продажи ---------- */
const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(n || 0));
  return d.toISOString().slice(0, 10);
};
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
// Долг и просрочка считаются по остатку оплаты заявки (balance), а не по статусу доставки.
// Просрочка: только по доставленным заявкам с льготой, у которых остался долг после срока оплаты.
const overdueDays = (r) => (r.grace_days && r.debt > 0.005 ? Math.max(0, daysBetween(r.due_date, today())) : 0);
const PAYMENT_LABELS = { unpaid: 'Не оплачено', partial: 'Частично', paid: 'Оплачено' };
const payBadge = (r) => (r.payment_status ? h('span', { class: `badge p-${r.payment_status}` }, PAYMENT_LABELS[r.payment_status]) : h('span', { class: 'muted' }, '—'));
const payCell = (r) => (r.status === 'cancelled' ? h('span', { class: 'muted' }, '—') : h('div', {}, payBadge(r),
  r.payment_status === 'partial' ? h('div', { class: 'muted' }, `оплачено ${fmt(r.paid)}, осталось ${fmt(r.balance)}`) : null,
  r.payment_status === 'unpaid' ? h('div', { class: 'muted' }, r.status === 'delivered' ? `долг ${fmt(r.debt)}` : `к оплате ${fmt(r.balance)}`) : null));

let orderStatuses = [];
const statusLabel = (k) => orderStatuses.find((x) => x.key === k)?.label ?? k;
const statusBadge = (k) => h('span', { class: `badge s-${k}` }, statusLabel(k));

// Фильтры хранятся между перерисовками
const orderFilter = { q: '', status: '', payment: '', manager: '', product: '', overdue: false };

const dueCell = (r) => {
  if (!r.grace_days) return h('span', { class: 'muted' }, 'Без отсрочки');
  const late = overdueDays(r);
  return h('div', {},
    h('div', {}, `${r.grace_days} дн. · до ${fmtDate(r.due_date)}`),
    late ? h('div', { class: 'late' }, `Просрочено на ${late} дн.`) : null);
};

async function renderSales() {
  const [orders, products, customerList, stockList] = await Promise.all([api('/orders'), api('/products'), api('/customers'), api('/stock')]);
  const managers = [...new Set(orders.map((r) => r.manager))].sort((a, b) => a.localeCompare(b, 'ru'));
  const customers = customerList.map((c) => c.name).sort((a, b) => a.localeCompare(b, 'ru'));
  const productNames = [...new Set(orders.map((r) => r.product_name))].sort((a, b) => a.localeCompare(b, 'ru'));

  const showSale = async (r0) => {
    const r = { ...r0, ...(await api(`/orders/${r0.id}`)) };
    const row = (label, value) => [h('div', { class: 'k' }, label), h('div', { class: 'v' }, value)];
    const statusSel = h('select', {}, orderStatuses.map((st) => h('option', { value: st.key, selected: st.key === r.status }, st.label)));
    const setStatus = async (force = false) => {
      try { await api(`/orders/${r.id}/status`, 'PUT', { status: statusSel.value, force }); toast('Статус обновлён'); dialog.close(); route(); } catch (e) {
        if (e.code === 'stock') {
          const want = statusSel.value;
          statusSel.value = r.status;
          confirmDialog(`${e.message}. Всё равно передать?`, async () => { statusSel.value = want; await setStatus(true); }, 'Всё равно');
        } else toast(e.message);
      }
    };
    statusSel.addEventListener('change', () => {
      // уходит со склада: предупреждаем, если товара по учёту не хватает
      const leaving = statusSel.value === 'delivered' && r.status !== 'delivered';
      const st = stockList.find((x) => x.id === r.product_id);
      void leaving; void st; // нехватку товара проверяет сервер и просит подтверждение
      setStatus();
    });
    dialog.replaceChildren(
      h('h2', {}, `Продажа № ${r.id}`),
      h('div', { class: 'card-grid' },
        ...row('Товар', r.product_name), ...row('Заказчик', r.customer),
        ...row('Количество', fmt(r.quantity, 3)), ...row('Цена за ед.', money(r.price)),
        ...row('Сумма', h('b', {}, money(r.total))),
        ...row('Менеджер (ответственный)', r.manager), ...row('Дата заявки', fmtDate(r.sold_at)), ...(r.delivered_at ? row('Доставлена', fmtDate(r.delivered_at)) : []),
        ...row('Статус заявки', statusSel),
        ...row('Оплата', r.status === 'cancelled' ? '—' : h('div', {}, payBadge(r), h('span', { style: 'margin-left:8px' }, `оплачено ${money(r.paid)}`, r.balance > 0.005 ? h('b', { style: 'margin-left:8px' }, `осталось ${money(r.balance)}`) : null))),
        ...row('Срок льготы', r.grace_days ? `${r.grace_days} дн.` : 'Без отсрочки'),
        ...row(r.delivered_at ? 'Оплатить до' : 'Оплатить до (предварительно)', h('div', {}, fmtDate(r.due_date), overdueDays(r) ? h('span', { class: 'late', style: 'margin-left:8px' }, `просрочено на ${overdueDays(r)} дн.`) : null)),
        ...(r.note ? row('Примечание', r.note) : [])),
      r.legacy_paid ? h('div', { class: 'hint', style: 'margin-top:10px' }, 'Эта заявка была отмечена оплаченной до появления привязки к кассе.') : null,
      r.payments.length ? h('div', {},
        h('label', { style: 'margin-top:14px' }, 'Оплаты по заявке (из кассы)'),
        h('div', { class: 'card' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Ордер'), h('th', {}, 'Способ'), h('th', {}, 'Принял'), h('th', { class: 'num' }, 'Сумма'))),
          h('tbody', {}, r.payments.map((x) => h('tr', {}, h('td', {}, h('div', {}, x.number), h('div', { class: 'muted' }, fmtDate(x.entry_date))), h('td', {}, methodLabel(x.method)), h('td', {}, x.responsible), h('td', { class: 'num pos' }, fmt(x.amount)))))))) : null,
      r.status !== 'cancelled' && r.balance > 0.005 ? h('div', { class: 'hint', style: 'margin-top:10px' }, 'Деньги от заказчика вносит бухгалтер в «Бухгалтерия → Касса → + Приход»: выберите заказчика и сумму, заявка закроется сама.') : null,
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'danger', onclick: () => confirmDialog(`Удалить продажу № ${r.id}?`, async () => { await api(`/orders/${r.id}`, 'DELETE'); toast('Удалено'); route(); }) }, 'Удалить'),
        h('div', { style: 'flex:1' }),
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { class: 'primary', onclick: () => { dialog.close(); editSale(r); } }, 'Изменить')));
    dialog.showModal();
  };

  const editSale = (r) => {
    if (!products.length) { toast('Сначала добавьте продукт в разделе «Продукты»'); return; }
    openForm(r ? `Изменить продажу № ${r.id}` : 'Новая продажа', (form) => {
      const prod = h('select', { required: true }, r && !r.product_id ? h('option', { value: '' }, `«${r.product_name}» удалён, выберите товар`) : null, products.map((p) => h('option', { value: p.id, selected: p.id === r?.product_id }, p.name)));
      const customer = h('input', { required: true, value: r?.customer ?? '', list: 'dl-customers', placeholder: 'Название организации или имя' });
      const qty = h('input', { type: 'number', min: 0, step: 'any', required: true, value: r?.quantity ?? '' });
      const price = h('input', { type: 'number', min: 0, step: 'any', required: true, value: r?.price ?? '' });
      const manager = h('input', { required: true, value: r?.manager ?? (() => { try { return localStorage.getItem('merosi.manager') ?? ''; } catch { return ''; } })(), list: 'dl-managers', placeholder: 'Кто оформил и отвечает' });
      const date = h('input', { type: 'date', required: true, value: r?.sold_at ?? today() });
      const grace = h('input', { type: 'number', min: 0, max: 3650, step: 1, required: true, value: r?.grace_days ?? 0 });
      const status = h('select', {}, orderStatuses.map((st) => h('option', { value: st.key, selected: st.key === (r?.status ?? 'new') }, st.label)));
      const delivered = h('input', { type: 'date', value: r?.delivered_at ?? '' });
      const deliveredField = field('Дата доставки (с неё идёт срок льготы)', delivered);
      const toggleDelivered = () => { deliveredField.style.display = status.value === 'delivered' ? '' : 'none'; if (status.value === 'delivered' && !delivered.value) delivered.value = r?.delivered_at ?? today(); };
      status.addEventListener('change', toggleDelivered);
      const note = h('input', { value: r?.note ?? '', placeholder: 'Необязательно' });
      const hint = h('div', { class: 'hint' });
      const cost = h('div', { class: 'hint' });
      const stockHint = h('div', { class: 'hint' });
      const force = h('input', { type: 'checkbox' });
      const forceRow = h('label', { class: 'check', style: 'display:flex;gap:8px;align-items:center;color:var(--text);margin:6px 0' }, force, 'Отгрузить, даже если товара на складе не хватает (он был до начала учёта)');
      const refresh = () => {
        const total = (Number(qty.value) || 0) * (Number(price.value) || 0);
        const g = Number(grace.value) || 0;
        hint.textContent = `Сумма: ${money(total)}` + (date.value ? ` · оплатить до ${fmtDate(addDays(date.value, g))}` : '');
        const p = products.find((x) => x.id === Number(prod.value));
        cost.textContent = p?.ingredients.length ? `Себестоимость по составу: ${money(p.total_cost)} (при выпуске 1 единицы)` : '';
        // наличие на складе: свою же заявку в резерве не считаем второй раз
        const st = stockList.find((x) => x.id === Number(prod.value));
        if (st) {
          const own = r && r.product_id === st.id && ['new', 'warehouse'].includes(r.status) ? r.quantity : 0;
          const avail = st.available + own;
          const need = Number(qty.value) || 0;
          stockHint.textContent = `На складе: в наличии ${fmt(st.on_hand, 3)}, доступно для заявки ${fmt(avail, 3)}` + (need > avail + 1e-9 ? ` · не хватает ${fmt(need - avail, 3)}` : '');
          stockHint.className = need > avail + 1e-9 ? 'error' : 'hint';
        } else stockHint.textContent = '';
      };
      [prod, qty, price, date, grace].forEach((i) => i.addEventListener('input', refresh));
      // за заказчиком закреплён куратор: подставляем его, если менеджер ещё не указан
      customer.addEventListener('change', () => {
        const c = customerList.find((x) => x.name.toLowerCase() === customer.value.trim().toLowerCase());
        if (c?.manager) manager.value = c.manager;
      });
      refresh();
      form.append(
        h('datalist', { id: 'dl-customers' }, customers.map((c) => h('option', { value: c }))),
        h('datalist', { id: 'dl-managers' }, managers.map((m) => h('option', { value: m }))),
        h('div', { class: 'row two' }, field('Товар', prod), field('Заказчик (из списка или новый)', customer)),
        h('div', { class: 'row two' }, field('Количество', qty), field(`Цена за единицу, ${CURRENCY}`, price)),
        h('div', { class: 'row two' }, field('Менеджер (ответственный)', manager), field('Статус', status)),
        h('div', { class: 'row two' }, field('Дата заявки', date), field('Срок льготы, дней', grace)),
        deliveredField,
        hint, cost, stockHint, forceRow, field('Примечание', note));
      const toggleForce = () => { forceRow.style.display = status.value === 'delivered' ? '' : 'none'; };
      status.addEventListener('change', toggleForce); toggleForce();
      toggleDelivered();
      return () => ({ force: force.checked,
        product_id: Number(prod.value), customer: customer.value, quantity: qty.value, price: price.value,
        manager: manager.value, status: status.value, sold_at: date.value, delivered_at: status.value === 'delivered' ? delivered.value : '', grace_days: grace.value, note: note.value,
      });
    }, async (data) => {
      await api(r ? `/orders/${r.id}` : '/orders', r ? 'PUT' : 'POST', data);
      try { localStorage.setItem('merosi.manager', data.manager.trim()); } catch { /* без сохранения */ }
      toast('Сохранено');
      route();
    });
  };

  const matches = (r) => {
    const q = orderFilter.q.trim().toLowerCase();
    if (q && !(String(r.id) === q || [r.product_name, r.customer, r.manager].some((v) => v.toLowerCase().includes(q)))) return false;
    if (orderFilter.status && r.status !== orderFilter.status) return false;
    if (orderFilter.payment && r.payment_status !== orderFilter.payment) return false;
    if (orderFilter.manager && r.manager !== orderFilter.manager) return false;
    if (orderFilter.product && r.product_name !== orderFilter.product) return false;
    if (orderFilter.overdue && !(r.grace_days && overdueDays(r) > 0)) return false;
    return true;
  };

  const tableBox = h('div', { class: 'card' });
  const summary = h('div', { class: 'summary' });
  const drawTable = () => {
    const rows = orders.filter(matches);
    const live = rows.filter((r) => r.status !== 'cancelled');
    summary.textContent = `Найдено: ${rows.length} из ${orders.length} · сумма без отменённых: ${money(live.reduce((sum, r) => sum + r.total, 0))} · долг по доставленным: ${money(live.reduce((sum, r) => sum + r.debt, 0))}`;
    tableBox.replaceChildren(rows.length
      ? h('table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'ID'), h('th', {}, 'Товар'), h('th', {}, 'Заказчик'), h('th', { class: 'num' }, 'Количество'),
          h('th', { class: 'num' }, 'Цена'), h('th', { class: 'num' }, 'Сумма'), h('th', {}, 'Менеджер'),
          h('th', {}, 'Заявка'), h('th', {}, 'Оплата'), h('th', {}, 'Срок льготы'))),
        h('tbody', {}, rows.map((r) => h('tr', { class: 'clickable', onclick: () => showSale(r) },
          h('td', {}, h('div', {}, `№ ${r.id}`), h('div', { class: 'muted' }, fmtDate(r.sold_at))),
          h('td', {}, r.product_name),
          h('td', {}, r.customer),
          h('td', { class: 'num' }, fmt(r.quantity, 3)),
          h('td', { class: 'num' }, fmt(r.price)),
          h('td', { class: 'num strong' }, fmt(r.total)),
          h('td', {}, r.manager),
          h('td', {}, statusBadge(r.status)),
          h('td', {}, payCell(r)),
          h('td', {}, dueCell(r))))))
      : h('div', { class: 'empty' }, orders.length ? 'По вашему запросу ничего не найдено.' : 'Продаж пока нет. Нажмите «Добавить продажу».'));
  };

  const search = h('input', { type: 'search', placeholder: 'Поиск: ID, товар, заказчик, менеджер', value: orderFilter.q });
  search.addEventListener('input', () => { orderFilter.q = search.value; drawTable(); });
  const select = (key, all, options) => {
    const el = h('select', {}, h('option', { value: '' }, all), options.map(([v, label]) => h('option', { value: v, selected: orderFilter[key] === v }, label)));
    el.addEventListener('change', () => { orderFilter[key] = el.value; drawTable(); });
    return el;
  };
  const overdue = h('input', { type: 'checkbox', checked: orderFilter.overdue });
  overdue.addEventListener('change', () => { orderFilter.overdue = overdue.checked; drawTable(); });
  const reset = h('button', { onclick: () => { Object.assign(orderFilter, { q: '', status: '', payment: '', manager: '', product: '', overdue: false }); route(); } }, 'Сбросить');

  view.replaceChildren(
    h('h1', {}, 'Заявки'),
    h('p', { class: 'sub-title' }, `Заявка идёт от менеджера на склад и далее доставляется заказчику. Оплата приходит через кассу и видна в каждой заявке. Суммы в ${CURRENCY}`),
    h('div', { class: 'toolbar' },
      h('div', { class: 'spacer' }),
      h('button', { class: 'primary', onclick: () => editSale(null) }, '+ Добавить продажу')),
    h('div', { class: 'filters' },
      search,
      select('status', 'Все статусы заявки', orderStatuses.map((st) => [st.key, st.label])),
      select('payment', 'Любая оплата', Object.entries(PAYMENT_LABELS)),
      select('manager', 'Все менеджеры', managers.map((m) => [m, m])),
      select('product', 'Все товары', productNames.map((n) => [n, n])),
      h('label', { class: 'check' }, overdue, 'Только просроченные'),
      reset),
    summary, tableBox);
  drawTable();
}

/* ---------- Заказчики ---------- */
async function renderCustomers() {
  const [customers, orders, cash] = await Promise.all([api('/customers'), api('/orders'), api('/cash')]);
  const sum = (list, f = (o) => o.total) => list.reduce((t, o) => t + f(o), 0);
  const statsOf = (c) => {
    const all = orders.filter((o) => o.customer_id === c.id);
    const live = all.filter((o) => o.status !== 'cancelled');
    const shipped = live.filter((o) => o.status === 'delivered');
    const payments = cash.filter((e) => e.kind === 'income' && e.customer_id === c.id && ['Оплата от заказчика', 'Предоплата'].includes(e.category));
    const allocatedShipped = sum(payments, (e) => sum(e.allocations.filter((a) => shipped.some((o) => o.id === a.order_id)), (a) => a.amount));
    return {
      all, payments,
      count: all.length,
      total: sum(shipped),
      paid: sum(shipped, (o) => o.paid),
      inWork: sum(live.filter((o) => o.status !== 'delivered')),
      inWorkCount: live.filter((o) => o.status !== 'delivered').length,
      debt: sum(shipped, (o) => o.debt),
      overdue: sum(shipped.filter((o) => overdueDays(o) > 0), (o) => o.debt),
      advance: Math.max(0, sum(payments, (e) => e.amount) - allocatedShipped),
    };
  };

  const edit = (c) => openForm(c ? 'Изменить заказчика' : 'Новый заказчик', (form) => {
    const people = [...new Set([...orders.map((o) => o.manager), ...customers.map((x) => x.manager)])].filter(Boolean).sort((a, b) => a.localeCompare(b, 'ru'));
    const f = {
      name: h('input', { required: true, value: c?.name ?? '', placeholder: 'Название организации или имя' }),
      contact_person: h('input', { value: c?.contact_person ?? '', placeholder: 'Необязательно' }),
      phone: h('input', { type: 'tel', value: c?.phone ?? '', placeholder: '+992 ...' }),
      address: h('input', { value: c?.address ?? '', placeholder: 'Город, улица' }),
      manager: h('input', { value: c?.manager ?? '', list: 'dl-cust-managers', placeholder: 'Менеджер, который ведёт этого заказчика' }),
      note: h('textarea', { rows: 2 }, c?.note ?? ''),
    };
    form.append(
      field('Название', f.name),
      h('div', { class: 'row two' }, field('Контактное лицо', f.contact_person), field('Телефон', f.phone)),
      field('Адрес', f.address),
      field('Ответственный менеджер (куратор)', f.manager),
      h('datalist', { id: 'dl-cust-managers' }, people.map((m) => h('option', { value: m }))),
      field('Примечание', f.note));
    return () => Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
  }, async (data) => {
    await api(c ? `/customers/${c.id}` : '/customers', c ? 'PUT' : 'POST', data);
    toast('Сохранено');
    route();
  });

  // Акт сверки: что отгрузили, что оплатили и какой остаток долга на каждую дату.
  const reconcile = (c) => {
    const st = statsOf(c);
    const from = h('input', { type: 'date', value: '' });
    const to = h('input', { type: 'date', value: today() });
    const box = h('div', { id: 'print-area' });
    const draw = () => {
      const events = [];
      for (const o of st.all.filter((x) => x.status === 'delivered')) {
        events.push({ date: o.delivered_at ?? o.sold_at, id: o.id, text: `Заявка № ${o.id}: ${o.product_name} × ${fmt(o.quantity, 3)}`, debit: o.total, credit: 0 });
        if (o.legacy_paid) events.push({ date: o.delivered_at ?? o.sold_at, id: o.id + 0.5, text: `Оплата заявки № ${o.id} (до ввода кассы)`, debit: 0, credit: o.total });
      }
      for (const e of st.payments) events.push({ date: e.entry_date, id: 1e6 + e.id, text: `${e.number}: ${e.category}${e.allocations.length ? ` (заявки ${e.allocations.map((a) => `№ ${a.order_id}`).join(', ')})` : ' (аванс)'}`, debit: 0, credit: e.amount });
      events.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
      const lo = from.value || '0000-01-01'; const hi = to.value || '9999-12-31';
      const opening = events.filter((e) => e.date < lo).reduce((t, e) => t + e.debit - e.credit, 0);
      let run = opening;
      const rows = events.filter((e) => e.date >= lo && e.date <= hi).map((e) => { run += e.debit - e.credit; return { ...e, run }; });
      box.replaceChildren(
        h('h3', { class: 'print-title' }, `Акт сверки взаиморасчётов`),
        h('div', { class: 'muted' }, `Заказчик: ${c.name} · период: ${from.value ? fmtDate(from.value) : 'с начала'} – ${to.value ? fmtDate(to.value) : 'по сегодня'} · суммы в ${CURRENCY}`),
        h('div', { class: 'card', style: 'margin-top:10px' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Дата'), h('th', {}, 'Операция'), h('th', { class: 'num' }, 'Отгружено'), h('th', { class: 'num' }, 'Оплачено'), h('th', { class: 'num' }, 'Долг'))),
          h('tbody', {},
            h('tr', {}, h('td', {}, ''), h('td', { class: 'strong' }, 'Остаток на начало'), h('td', {}, ''), h('td', {}, ''), h('td', { class: 'num strong' }, fmt(opening))),
            rows.map((e) => h('tr', {}, h('td', {}, fmtDate(e.date)), h('td', { class: 'wrap' }, e.text), h('td', { class: 'num' }, e.debit ? fmt(e.debit) : ''), h('td', { class: 'num pos' }, e.credit ? fmt(e.credit) : ''), h('td', { class: 'num' }, fmt(e.run)))),
            h('tr', { class: 'total-row' }, h('td', {}, ''), h('td', { class: 'strong' }, 'Итого за период'), h('td', { class: 'num strong' }, fmt(rows.reduce((t, e) => t + e.debit, 0))), h('td', { class: 'num strong' }, fmt(rows.reduce((t, e) => t + e.credit, 0))), h('td', { class: 'num strong' }, fmt(run)))))),
        h('div', { class: 'strong', style: 'margin-top:10px' }, run > 0.005 ? `Задолженность заказчика на конец периода: ${money(run)}` : run < -0.005 ? `Аванс заказчика на конец периода: ${money(-run)}` : 'Взаиморасчёты закрыты, долга нет'),
        h('div', { class: 'sign-row' }, h('span', {}, 'От поставщика: ____________'), h('span', {}, 'От заказчика: ____________')));
    };
    from.addEventListener('input', draw); to.addEventListener('input', draw);
    draw();
    dialog.replaceChildren(
      h('h2', { class: 'no-print' }, 'Акт сверки'),
      h('div', { class: 'row two no-print' }, field('С даты', from), field('По дату', to)),
      box,
      h('div', { class: 'dialog-actions no-print' },
        h('button', { onclick: () => { dialog.close(); showCustomer(c); } }, 'Назад'),
        h('div', { style: 'flex:1' }),
        h('button', { class: 'primary', onclick: () => window.print() }, 'Печать')));
    dialog.classList.add('wide');
    if (!dialog.open) dialog.showModal();
  };

  const showCustomer = (c) => {
    const st = statsOf(c);
    const row = (label, value) => [h('div', { class: 'k' }, label), h('div', { class: 'v' }, value || '—')];
    dialog.replaceChildren(
      h('h2', {}, c.name),
      h('div', { class: 'card-grid' },
        ...row('Контактное лицо', c.contact_person), ...row('Телефон', c.phone), ...row('Адрес', c.address),
        ...row('Куратор (менеджер)', c.manager),
        ...(c.note ? row('Примечание', c.note) : []),
        ...row('Заявок', String(st.count)), ...row('Отгружено (доставлено) на сумму', money(st.total)), ...row('Оплачено', money(st.paid)),
        ...(st.inWorkCount ? row('Ещё не доставлено', `${st.inWorkCount} заявок на ${money(st.inWork)}`) : []),
        ...row('Долг (не оплачено)', h('b', {}, money(st.debt))),
        ...(st.overdue ? row('Из них просрочено', h('span', { class: 'late' }, money(st.overdue))) : []),
        ...(st.advance > 0.005 ? row('Аванс (оплачено вперёд)', h('span', { class: 'pos' }, money(st.advance))) : [])),
      h('label', { style: 'margin-top:16px' }, 'Заявки заказчика'),
      st.all.length
        ? h('div', { class: 'card' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'ID'), h('th', {}, 'Товар'), h('th', { class: 'num' }, 'Сумма'), h('th', {}, 'Заявка'), h('th', {}, 'Оплата'), h('th', {}, 'Срок льготы'))),
          h('tbody', {}, st.all.map((o) => h('tr', {},
            h('td', {}, h('div', {}, `№ ${o.id}`), h('div', { class: 'muted' }, fmtDate(o.sold_at))),
            h('td', {}, `${o.product_name} × ${fmt(o.quantity, 3)}`),
            h('td', { class: 'num' }, fmt(o.total)),
            h('td', {}, statusBadge(o.status)),
            h('td', {}, payCell(o)),
            h('td', {}, dueCell(o)))))))
        : h('div', { class: 'hint' }, 'Продаж пока нет'),
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'danger', onclick: () => confirmDialog(`Удалить заказчика «${c.name}»?`, async () => { await api(`/customers/${c.id}`, 'DELETE'); toast('Удалено'); route(); }) }, 'Удалить'),
        h('div', { style: 'flex:1' }),
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { onclick: () => reconcile(c) }, 'Акт сверки'),
        h('button', { class: 'primary', onclick: () => { dialog.close(); edit(c); } }, 'Изменить')));
    dialog.showModal();
  };

  const search = h('input', { type: 'search', placeholder: 'Поиск: название, контактное лицо, телефон, куратор' });
  const tableBox = h('div', { class: 'card' });
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const rows = customers.filter((c) => !q || [c.name, c.contact_person, c.phone, c.address, c.manager].some((v) => v.toLowerCase().includes(q)));
    tableBox.replaceChildren(rows.length
      ? h('table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'Название'), h('th', {}, 'Куратор'), h('th', {}, 'Контактное лицо'), h('th', {}, 'Телефон'),
          h('th', { class: 'num' }, 'Заявок'), h('th', { class: 'num' }, 'Отгружено'), h('th', { class: 'num' }, 'Оплачено'), h('th', { class: 'num' }, 'Долг'))),
        h('tbody', {}, rows.map((c) => {
          const st = statsOf(c);
          return h('tr', { class: 'clickable', onclick: () => showCustomer(c) },
            h('td', {}, c.name), h('td', {}, c.manager || '—'), h('td', {}, c.contact_person || '—'), h('td', {}, c.phone || '—'),
            h('td', { class: 'num' }, String(st.count)),
            h('td', { class: 'num' }, fmt(st.total)),
            h('td', { class: 'num pos' }, fmt(st.paid)),
            h('td', { class: 'num' }, h('div', { style: st.debt ? 'font-weight:700' : '' }, fmt(st.debt)),
              st.overdue ? h('div', { class: 'late' }, `просрочено ${fmt(st.overdue)}`) : null));
        })))
      : h('div', { class: 'empty' }, customers.length ? 'По вашему запросу ничего не найдено.' : 'Заказчиков пока нет. Нажмите «Добавить заказчика» или добавьте продажу: новый заказчик появится сам.'));
  };
  search.addEventListener('input', draw);

  view.replaceChildren(
    h('h1', {}, 'Заказчики'),
    h('p', { class: 'sub-title' }, `Кому мы продаём: контакты, куратор, отгружено, оплачено и долг. Суммы в ${CURRENCY}`),
    h('div', { class: 'toolbar' }, search, h('div', { class: 'spacer' }),
      h('button', { class: 'primary', onclick: () => edit(null) }, '+ Добавить заказчика')),
    tableBox);
  draw();
}

/* ---------- Просрочки ---------- */
const overdueFilter = { q: '', manager: '', from: '', to: '' };

async function renderOverdue() {
  const orders = (await api('/orders')).filter((r) => r.grace_days && overdueDays(r) > 0);
  const managers = [...new Set(orders.map((r) => r.manager))].sort((a, b) => a.localeCompare(b, 'ru'));

  const matches = (r) => {
    const q = overdueFilter.q.trim().toLowerCase();
    if (q && !r.customer.toLowerCase().includes(q)) return false;
    if (overdueFilter.manager && r.manager !== overdueFilter.manager) return false;
    const d = overdueDays(r);
    if (overdueFilter.from !== '' && d < Number(overdueFilter.from)) return false;
    if (overdueFilter.to !== '' && d > Number(overdueFilter.to)) return false;
    return true;
  };

  const showCustomer = (g) => {
    dialog.replaceChildren(
      h('h2', {}, g.customer),
      h('div', { class: 'card' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'ID'), h('th', {}, 'Товар'), h('th', { class: 'num' }, 'Долг'), h('th', {}, 'Менеджер'), h('th', {}, 'Оплата'), h('th', {}, 'Срок льготы'))),
        h('tbody', {}, g.orders.map((o) => h('tr', {},
          h('td', {}, h('div', {}, `№ ${o.id}`), h('div', { class: 'muted' }, fmtDate(o.sold_at))),
          h('td', {}, `${o.product_name} × ${fmt(o.quantity, 3)}`),
          h('td', { class: 'num' }, h('div', {}, fmt(o.debt)), o.debt < o.total - 0.005 ? h('div', { class: 'muted' }, `из ${fmt(o.total)}`) : null),
          h('td', {}, o.manager),
          h('td', {}, payCell(o)),
          h('td', {}, dueCell(o))))))),
      h('div', { class: 'dialog-actions' }, h('div', { style: 'flex:1' }), h('button', { onclick: () => dialog.close() }, 'Закрыть')));
    dialog.showModal();
  };

  const tableBox = h('div', { class: 'card' });
  const summary = h('div', { class: 'summary' });
  const draw = () => {
    const byCustomer = new Map();
    for (const r of orders.filter(matches)) {
      const key = r.customer_id ?? r.customer;
      if (!byCustomer.has(key)) byCustomer.set(key, { customer: r.customer, orders: [] });
      byCustomer.get(key).orders.push(r);
    }
    const groups = [...byCustomer.values()].map((g) => ({
      ...g,
      total: g.orders.reduce((t, o) => t + o.debt, 0),
      maxDays: Math.max(...g.orders.map(overdueDays)),
      managers: [...new Set(g.orders.map((o) => o.manager))].join(', '),
    })).sort((a, b) => b.maxDays - a.maxDays);
    summary.textContent = `Заказчиков с просрочкой: ${groups.length} · заявок: ${groups.reduce((t, g) => t + g.orders.length, 0)} · сумма: ${money(groups.reduce((t, g) => t + g.total, 0))}`;
    tableBox.replaceChildren(groups.length
      ? h('table', {},
        h('thead', {}, h('tr', {},
          h('th', {}, 'Заказчик'), h('th', {}, 'Менеджер'), h('th', { class: 'num' }, 'Заявок'),
          h('th', { class: 'num' }, 'Сумма долга'), h('th', { class: 'num' }, 'Макс. просрочка'))),
        h('tbody', {}, groups.map((g) => h('tr', { class: 'clickable', onclick: () => showCustomer(g) },
          h('td', {}, g.customer), h('td', {}, g.managers),
          h('td', { class: 'num' }, String(g.orders.length)),
          h('td', { class: 'num strong' }, fmt(g.total)),
          h('td', { class: 'num' }, h('span', { class: 'late' }, `${g.maxDays} дн.`))))))
      : h('div', { class: 'empty' }, orders.length ? 'По вашему запросу ничего не найдено.' : 'Просроченных заявок нет.'));
  };

  const search = h('input', { type: 'search', placeholder: 'Поиск по заказчику', value: overdueFilter.q });
  search.addEventListener('input', () => { overdueFilter.q = search.value; draw(); });
  const manager = h('select', {}, h('option', { value: '' }, 'Все менеджеры'),
    managers.map((m) => h('option', { value: m, selected: overdueFilter.manager === m }, m)));
  manager.addEventListener('change', () => { overdueFilter.manager = manager.value; draw(); });
  const days = (key, placeholder) => {
    const el = h('input', { type: 'number', min: 0, step: 1, placeholder, value: overdueFilter[key], style: 'width:130px' });
    el.addEventListener('input', () => { overdueFilter[key] = el.value; draw(); });
    return el;
  };
  const reset = h('button', { onclick: () => { Object.assign(overdueFilter, { q: '', manager: '', from: '', to: '' }); route(); } }, 'Сбросить');

  view.replaceChildren(
    h('h1', {}, 'Просрочки'),
    h('p', { class: 'sub-title' }, `Заказчики, которые не оплатили в срок льготы. Суммы в ${CURRENCY}`),
    h('div', { class: 'filters flexed' }, search, manager, days('from', 'Просрочка от, дн.'), days('to', 'до, дн.'), reset),
    summary, tableBox);
  draw();
}

/* ---------- HR: сотрудники ---------- */
let hrKinds = { payments: [], vacations: [] };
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
    position: h('input', { value: e?.position ?? '', placeholder: 'Например: оператор линии' }),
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

    const addPayment = async () => {
      const accts = (await api('/accounts')).filter((a) => a.active && a.currency === 'TJS');
      let revealForce = () => {};
      return openForm('Новая выплата', (form) => {
      const [from, to] = monthRange();
      const kind = h('select', {}, hrKinds.payments.map((k) => h('option', { value: k.key }, k.label)));
      const pf = h('input', { type: 'date', required: true, value: from });
      const pt = h('input', { type: 'date', required: true, value: to });
      const days = h('input', { type: 'number', min: 0, max: 366, step: 1, required: true, value: e.work_days_month });
      const amount = h('input', { type: 'number', min: 0, step: 'any', required: true, value: Math.round(e.daily_rate * e.work_days_month * 100) / 100 });
      const paidAt = h('input', { type: 'date', required: true, value: today() });
      const note = h('input', { placeholder: 'Необязательно' });
      const hint = h('div', { class: 'hint' });
      const toCash = h('input', { type: 'checkbox', checked: accts.length > 0 });
      const acct = h('select', {}, accts.map((a) => h('option', { value: a.id, selected: a.key === 'cash' }, a.name)));
      const force = h('input', { type: 'checkbox' });
      const forceRow = h('label', { class: 'check', style: 'display:none;gap:8px;align-items:center;color:var(--text);margin:6px 0' }, force, 'Всё равно провести, даже если на счёте не хватает денег');
      toCash.addEventListener('change', () => { acct.disabled = !toCash.checked; });
      let manual = false;
      const calc = () => {
        hint.textContent = `Оплата за день: ${money(e.daily_rate)} · ${days.value || 0} дн. = ${money(e.daily_rate * (Number(days.value) || 0))}`;
        if (!manual && kind.value === 'salary') amount.value = Math.round(e.daily_rate * (Number(days.value) || 0) * 100) / 100;
      };
      days.addEventListener('input', calc); kind.addEventListener('change', () => { manual = kind.value !== 'salary'; calc(); });
      amount.addEventListener('input', () => { manual = true; });
      calc();
      form.append(field('Вид выплаты', kind),
        h('div', { class: 'row two' }, field('Период с', pf), field('по', pt)),
        h('div', { class: 'row two' }, field('Отработано дней', days), field(`Сумма, ${CURRENCY}`, amount)),
        hint, h('div', { class: 'row two' }, field('Дата выплаты', paidAt), field('Примечание', note)),
        h('label', { class: 'check', style: 'display:flex;gap:8px;align-items:center;color:var(--text);margin-top:6px' }, toCash, 'Записать расход в кассе (попадёт в ОПиУ и ДДС)'),
        field('Со счёта', acct), forceRow);
      revealForce = () => { forceRow.style.display = ''; };
      return () => ({ force: force.checked, kind: kind.value, period_from: pf.value, period_to: pt.value, days: days.value, amount: amount.value, paid_at: paidAt.value, note: note.value, account_id: toCash.checked ? Number(acct.value) : '' });
    }, async (d) => { try { await api(`/employees/${id}/payments`, 'POST', d); } catch (err) { if (err.code === 'balance') revealForce(); throw err; } toast(d.account_id ? 'Выплата записана и проведена в кассе' : 'Выплата записана'); reopen(); route(); }, 'Записать', reopen);
    };

    const addVacation = () => openForm('Новый отпуск', (form) => {
      const kind = h('select', {}, hrKinds.vacations.map((k) => h('option', { value: k.key }, k.label)));
      const a = h('input', { type: 'date', required: true, value: today() });
      const b = h('input', { type: 'date', required: true, value: today() });
      const note = h('input', { placeholder: 'Необязательно' });
      const hint = h('div', { class: 'hint' });
      const calc = () => { const n = daysBetween(a.value, b.value) + 1; hint.textContent = n > 0 ? `Дней: ${n} · остаток отпуска сейчас ${fmt(e.vacation_balance, 1)} дн.` : 'Дата окончания раньше начала'; };
      a.addEventListener('input', calc); b.addEventListener('input', calc); calc();
      form.append(field('Вид', kind), h('div', { class: 'row two' }, field('С', a), field('По (включительно)', b)), hint, field('Примечание', note));
      return () => ({ kind: kind.value, start_date: a.value, end_date: b.value, note: note.value });
    }, async (d) => { await api(`/employees/${id}/vacations`, 'POST', d); toast('Отпуск записан'); reopen(); route(); }, 'Записать', reopen);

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
        ...row('Выплачено всего', money(e.paid_total)),
        ...row('Отпуск', `начислено ${fmt(e.vacation_accrued, 1)}, использовано ${e.vacation_used}, остаток ${fmt(e.vacation_balance, 1)} дн.${e.vacation_planned ? ` Запланировано ещё ${e.vacation_planned} дн.` : ''}`),
        ...row('Основные средства', `${e.assets_on_hand} шт. на сумму ${money(e.assets_value)}`),
        ...(e.note ? row('Примечание', e.note) : [])),

      section('Зарплата и выплаты', '+ Выплата', addPayment),
      table(['Дата', 'Вид', 'Период', 'Дней*', 'Сумма*', ''], e.payments.map((p) => h('tr', {},
        h('td', {}, h('div', {}, fmtDate(p.paid_at)), p.cash_number ? h('div', { class: 'muted' }, `касса ${p.cash_number}`) : h('div', { class: 'muted' }, 'не в кассе')), h('td', {}, kindLabel(hrKinds.payments, p.kind)),
        h('td', {}, `${fmtDate(p.period_from)} – ${fmtDate(p.period_to)}`), h('td', { class: 'num' }, String(p.days)),
        h('td', { class: 'num strong' }, fmt(p.amount)), h('td', {}, del(`/employee-payments/${p.id}`, 'Удалить эту выплату?')))), 'Выплат пока нет'),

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

/* ---------- Дашборд ---------- */
async function renderDashboard() {
  const [materials, runs, orders, customers, employees, cash, stock, accounts] = await Promise.all(
    ['/materials', '/production', '/orders', '/customers', '/employees', '/cash', '/stock', '/accounts'].map((p) => api(p)));
  const now = today();
  const monthKey = now.slice(0, 7);
  const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);

  // Склад
  const stockValue = sum(materials, (m) => m.quantity * m.price);
  const low = materials.filter((m) => m.initial_quantity > 0 && m.quantity <= m.initial_quantity * 0.2)
    .sort((a, b) => a.quantity / a.initial_quantity - b.quantity / b.initial_quantity);
  // Производство
  const runs30 = runs.filter((r) => daysBetween(r.produced_at, now) <= 30);
  // Продажи
  const live = orders.filter((o) => o.status === 'delivered');
  const monthSales = live.filter((o) => (o.delivered_at ?? o.sold_at).slice(0, 7) === monthKey);
  const inWork = orders.filter((o) => o.status !== 'cancelled' && o.status !== 'delivered');
  const debtOrders = orders.filter((o) => o.debt > 0.005);
  const overdueOrders = orders.filter((o) => overdueDays(o) > 0);
  const byCustomer = new Map();
  for (const o of overdueOrders) {
    const g = byCustomer.get(o.customer) ?? { name: o.customer, total: 0, max: 0, manager: o.manager };
    g.total += o.debt; g.max = Math.max(g.max, overdueDays(o));
    byCustomer.set(o.customer, g);
  }
  const overdueTop = [...byCustomer.values()].sort((a, b) => b.max - a.max);
  const topCustomers = customers.map((c) => ({ name: c.name, total: sum(live.filter((o) => o.customer_id === c.id), (o) => o.total) }))
    .filter((c) => c.total > 0).sort((a, b) => b.total - a.total);
  // Касса
  const cashToday = cash.filter((e) => e.entry_date <= now); // будущие ордера в остаток ещё не входят
  const cashMonth = cashToday.filter((e) => e.entry_date.slice(0, 7) === monthKey);
  // HR
  const staff = employees.filter((e) => e.status === 'active');

  const tile = (label, value, sub, href, tone) => h('a', { class: `tile${tone ? ` ${tone}` : ''}`, href },
    h('div', { class: 'tile-label' }, label), h('div', { class: 'tile-value' }, value), sub ? h('div', { class: 'tile-sub' }, sub) : null);
  const list = (items, empty) => items.length ? h('ul', { class: 'dash-list' }, items) : h('div', { class: 'hint' }, empty);
  const li = (left, right, cls) => h('li', {}, h('span', {}, left), h('span', { class: cls ?? 'strong' }, right));
  const block = (title, href, ...body) => h('div', { class: 'card dash-block' },
    h('div', { class: 'dash-title' }, h('h3', {}, title), h('a', { href }, 'Открыть →')), ...body);

  const maxStatus = Math.max(1, ...orderStatuses.map((st) => orders.filter((o) => o.status === st.key).length));
  const statusBars = orderStatuses.map((st) => {
    const n = orders.filter((o) => o.status === st.key).length;
    return h('div', { class: 'bar-row' }, h('span', { class: 'bar-label' }, st.label),
      h('div', { class: 'bar' }, h('div', { class: `bar-fill s-${st.key}`, style: `width:${(n / maxStatus) * 100}%` })), h('span', { class: 'bar-n' }, String(n)));
  });

  view.replaceChildren(
    h('h1', {}, 'Дашборд'),
    h('p', { class: 'sub-title' }, `Коротко по всем разделам на ${fmtDate(now)}. Суммы в ${CURRENCY}`),
    h('div', { class: 'tiles' },
      tile('Отгружено за месяц', money(sum(monthSales, (o) => o.total)), `${monthSales.length} заявок · в работе ещё ${inWork.length} на ${money(sum(inWork, (o) => o.total))}`, '#/sales'),
      tile('Долг заказчиков', money(sum(debtOrders, (o) => o.debt)), `${debtOrders.length} заявок`, '#/sales'),
      tile('Просрочено', money(sum(overdueOrders, (o) => o.debt)), `${byCustomer.size} заказчиков`, '#/overdue', overdueOrders.length ? 'bad' : ''),
      tile('Склад: сырьё', money(stockValue), `${materials.length} позиций${low.length ? ` · кончается: ${low.length}` : ''}`, '#/materials', low.length ? 'warn' : ''),
      tile('Выпуск за 30 дней', `${fmt(sum(runs30, (r) => r.quantity), 0)} ед.`, `${runs30.length} выпусков · ${money(sum(runs30, (r) => r.total_cost))}`, '#/production'),
      tile('Деньги на счетах', money(accounts.filter((a) => a.active).reduce((t, a) => t + a.value, 0)), `приход ${money(sum(cashMonth.filter((e) => e.kind === 'income'), (e) => e.amount_tjs))} · расход ${money(sum(cashMonth.filter((e) => e.kind === 'expense'), (e) => e.amount_tjs))} за месяц`, '#/accounts', accounts.some((a) => a.balance < -0.005) ? 'bad' : ''),
      tile('Сотрудники', String(staff.length), `фонд зарплаты ${money(sum(staff, (e) => e.salary))}`, '#/employees')),

    h('div', { class: 'dash-grid' },
      block('Заявки по статусам', '#/sales', h('div', { class: 'bars' }, statusBars),
        h('div', { class: 'dash-sep' }, 'Последние заявки'),
        list(orders.slice(0, 5).map((o) => li(`№ ${o.id} · ${o.customer} · ${o.product_name}`, fmt(o.total))), 'Заявок пока нет')),
      block('Просрочки', '#/overdue',
        list(overdueTop.slice(0, 6).map((g) => li(`${g.name} (${g.manager})`, `${fmt(g.total)} · ${g.max} дн.`, 'late')), 'Просроченных заявок нет 👍')),
      block('Склад: что заканчивается', '#/materials',
        list(low.slice(0, 6).map((m) => li(m.name, `${fmt(m.quantity, 1)} ${unitLabel(m.unit)} из ${fmt(m.initial_quantity, 0)}`, 'late')), 'Всё в достатке')),
      block('Готовая продукция на складе', '#/stock',
        list([...stock].sort((a, b) => a.available - b.available).slice(0, 6).map((r) => li(r.name, `${fmt(r.on_hand, 0)} шт.${r.reserved ? ` · резерв ${fmt(r.reserved, 0)}` : ''}`, r.available <= 0 ? 'late' : 'strong')), 'Продуктов пока нет'),
        h('div', { class: 'hint', style: 'margin-top:8px' }, `Стоимость остатка: ${money(sum(stock, (r) => r.value))}`)),
      block('Производство', '#/production',
        list(runs.slice(0, 5).map((r) => li(`${fmtDate(r.produced_at)} · ${r.product_name}`, `${fmt(r.quantity, 0)} ед.`)), 'Выпусков пока нет')),
      block('Топ заказчиков', '#/customers',
        list(topCustomers.slice(0, 5).map((c) => li(c.name, fmt(c.total))), 'Продаж пока нет'),
        h('div', { class: 'hint', style: 'margin-top:8px' }, `Всего заказчиков: ${customers.length}`)),
      block('Касса: последние ордера', '#/cash',
        list(cash.slice(0, 6).map((e) => li(`${e.number} · ${e.category || e.counterparty || '—'}`, `${e.kind === 'income' ? '+' : '−'}${fmt(e.amount)}${e.currency !== 'TJS' ? ` ${e.currency}` : ''}`, e.kind === 'income' ? 'pos' : 'late')), 'Ордеров пока нет'),
        h('div', { class: 'method-bal', style: 'margin-top:10px' }, ...accounts.filter((a) => Math.abs(a.balance) > 0.005).map((a) =>
          h('div', { class: 'method-chip' }, h('span', {}, a.name), h('b', { class: a.balance < 0 ? 'late' : '' }, moneyIn(a.balance, a.currency)))))),
      block('HR отдел', '#/employees',
        list([
          li('Работают', String(staff.length)),
          li('Сейчас в отпуске', String(staff.filter((e) => e.on_vacation).length)),
          li('Выплачено в этом месяце', money(sum(employees, (e) => e.paid_month))),
          li('Основные средства на руках', `${sum(employees, (e) => e.assets_on_hand)} шт. · ${money(sum(employees, (e) => e.assets_value))}`),
        ], ''))));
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
  const optional = ['/customers', '/orders', '/employees']; // у кассира нет доступа к продажам и сотрудникам: там будут пустые списки
  const [entries, customers, orders, employees, meta, accounts, transfers, rates] = await Promise.all(['/cash', '/customers', '/orders', '/employees', '/cash/meta', '/accounts', '/transfers', '/rates'].map((p) => (optional.includes(p) ? (me?.role === 'director' ? api(p).catch(() => []) : []) : api(p))));
  cashMeta = meta;
  const people = [...new Set([...orders.map((o) => o.manager), ...entries.map((e) => e.responsible), ...employees.filter((e) => e.status === 'active').map((e) => e.full_name)])]
    .filter(Boolean).sort((a, b) => a.localeCompare(b, 'ru'));
  const managerOf = (name) => orders.find((o) => o.customer.toLowerCase() === name.trim().toLowerCase())?.manager; // orders идут от новых к старым

  const edit = (kind, e) => {
    const income = kind === 'income';
    let revealForce = () => {};
    return openForm(`${e ? 'Изменить' : 'Новый'} ${income ? 'приходный' : 'расходный'} ордер${e ? ` ${e.number}` : ''}`, (form) => {
      const date = h('input', { type: 'date', required: true, value: e?.entry_date ?? today() });
      const amount = h('input', { type: 'number', min: 0, step: 'any', required: true, value: e?.amount ?? '' });
      const NEW = '__new__';
      const known = cashMeta.categories[kind];
      const category = h('select', {}, h('option', { value: '' }, '— не выбрано —'),
        known.map((c) => h('option', { value: c, selected: e?.category === c }, c)),
        e?.category && !known.includes(e.category) ? h('option', { value: e.category, selected: true }, e.category) : null,
        h('option', { value: NEW }, '➕ Новая статья…'));
      const newCategory = h('input', { maxlength: 60, placeholder: `Название новой статьи ${income ? 'прихода' : 'расхода'}`, style: 'margin-top:6px;display:none' });
      category.addEventListener('change', () => {
        const isNew = category.value === NEW;
        newCategory.style.display = isNew ? '' : 'none';
        newCategory.required = isNew;
        if (isNew) newCategory.focus();
      });
      const counterparty = h('input', { value: e?.counterparty ?? '', list: 'dl-cash-customers', placeholder: income ? 'Выберите заказчика из списка' : 'Кому заплатили (необязательно)' });
      const responsible = h('input', { required: true, value: e?.responsible ?? '', list: 'dl-cash-people', placeholder: income ? 'Менеджер, который ведёт заказчика' : 'Кто отвечает за расход' });
      const usable = accounts.filter((a) => a.active || a.id === e?.account_id);
      // способ (наличные, банк) и валюта выбираются отдельно; счёт нужной валюты заводится сам
      const baseOf = (a) => a.name.replace(/\s+[A-Z]{3}$/, '');
      const bases = [];
      for (const a of usable) if (!bases.some((b) => baseOf(b) === baseOf(a))) bases.push(a);
      const current = e ? accounts.find((a) => a.id === e.account_id) : null;
      const currencySel = h('select', {}, ['TJS', 'USD', 'EUR', 'RUB', 'CNY', ...accounts.map((a) => a.currency)].filter((c, i, l) => l.indexOf(c) === i)
        .map((c) => h('option', { value: c, selected: c === (current?.currency ?? 'TJS') }, c === 'TJS' ? 'Сомони (TJS)' : c === 'USD' ? 'Доллар (USD)' : c === 'EUR' ? 'Евро (EUR)' : c === 'RUB' ? 'Рубль (RUB)' : c === 'CNY' ? 'Юань (CNY)' : c)));
      const method = h('select', {}, bases.map((a) => h('option', { value: a.id, selected: current ? baseOf(a) === baseOf(current) : a === bases[0] }, baseOf(a))));
      const rateFor = (c) => c === 'TJS' ? 1 : (rates.find((r) => r.currency === c)?.rate ?? accounts.find((a) => a.currency === c)?.rate ?? '');
      const account = () => {
        const base = accounts.find((a) => a.id === Number(method.value));
        const c = currencySel.value;
        if (!base) return null;
        return accounts.find((a) => baseOf(a) === baseOf(base) && a.currency === c) ?? { id: base.id, currency: c, rate: rateFor(c) };
      };
      const rate = h('input', { type: 'number', min: 0, step: 'any', value: e?.rate && e.rate !== 1 ? e.rate : rateFor(currencySel.value) });
      const rateField = field('Курс', rate);
      const amountLabel = h('label', {}, '');
      // сумма в сомони: для долларового счёта это сумма × курс; по ней оплата гасит заявки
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
      const force = h('input', { type: 'checkbox' });
      const forceRow = h('label', { class: 'check', style: 'display:none;gap:8px;align-items:center;color:var(--text);margin:6px 0' }, force, 'Всё равно провести, даже если на счёте не хватает денег');

      // Оплата от заказчика: видно его неоплаченные заявки, сумма распределяется от старых к новым (можно поправить)
      const PAY = ['Оплата от заказчика', 'Предоплата'];
      const allocBox = h('div', { class: 'alloc' });
      let manual = !!e?.allocations?.length;
      let touchedResp = !!e;
      const customerOf = () => customers.find((c) => c.name.toLowerCase() === counterparty.value.trim().toLowerCase());
      const isPay = () => income && customerOf() && (category.value === '' || PAY.includes(category.value));
      const orderRows = () => {
        const c = customerOf();
        if (!c) return [];
        return orders.filter((o) => o.customer_id === c.id && o.status !== 'cancelled' && !o.legacy_paid)
          .map((o) => ({ o, free: o.balance + (e?.allocations?.find((a) => a.order_id === o.id)?.amount ?? 0) }))
          .filter((x) => x.free > 0.005)
          .sort((a, b) => a.o.due_date.localeCompare(b.o.due_date) || a.o.id - b.o.id);
      };
      const inputs = new Map();
      const total = () => [...inputs.values()].reduce((t, i) => t + (Number(i.value) || 0), 0);
      const sumLine = h('div', { class: 'hint' });
      const showSum = () => {
        const pay = tjs(); const used = total();
        sumLine.textContent = `Распределено по заявкам: ${money(used)} из ${money(pay)}` + (pay - used > 0.005 ? ` · останется авансом ${money(pay - used)}` : '');
        sumLine.className = used > pay + 0.005 ? 'error' : 'hint';
      };
      const autofill = () => {
        let left = tjs();
        for (const { o, free } of orderRows()) {
          const part = Math.min(left, free);
          inputs.get(o.id).value = part > 0.005 ? +part.toFixed(2) : '';
          left -= part;
        }
        showSum();
      };
      const drawAlloc = () => {
        inputs.clear();
        if (!isPay()) { allocBox.replaceChildren(); return; }
        const rows = orderRows();
        if (!rows.length) { allocBox.replaceChildren(h('div', { class: 'hint' }, 'У заказчика нет неоплаченных заявок: вся сумма будет записана авансом.')); return; }
        const body = rows.map(({ o, free }) => {
          const inp = h('input', { type: 'number', min: 0, step: 'any', max: free, placeholder: '0', value: e?.allocations?.find((a) => a.order_id === o.id)?.amount ?? '' });
          inp.addEventListener('input', () => { manual = true; showSum(); });
          inputs.set(o.id, inp);
          return h('div', { class: 'alloc-row' },
            h('div', {}, h('b', {}, `Заявка № ${o.id}`), ` · ${o.product_name}`, h('div', { class: 'muted' }, `от ${fmtDate(o.sold_at)} · оплатить до ${fmtDate(o.due_date)} · осталось ${fmt(free)}`)),
            inp);
        });
        allocBox.replaceChildren(h('label', {}, 'Какие заявки оплачивает заказчик'), ...body, sumLine,
          h('button', { type: 'button', class: 'link', onclick: () => { manual = false; autofill(); } }, 'Распределить автоматически (сначала старые)'));
        if (!manual) autofill(); else showSum();
      };
      const onAccount = () => {
        const a = account();
        if (a && a.currency !== 'TJS') rate.value = a.rate ?? rateFor(a.currency); // курс по умолчанию текущий
        syncAccount();
        if (income) { if (!manual) autofill(); else showSum(); }
      };
      method.addEventListener('change', onAccount);
      currencySel.addEventListener('change', onAccount);
      rate.addEventListener('input', () => { syncAccount(); if (income) { if (!manual) autofill(); else showSum(); } });
      if (income) {
        responsible.addEventListener('input', () => { touchedResp = true; });
        const onCustomer = () => {
          const c = customerOf();
          if (c && category.value === '') category.value = PAY[0];
          const m = c?.manager || managerOf(counterparty.value);
          if (c && m && !touchedResp) responsible.value = m;
          drawAlloc();
        };
        counterparty.addEventListener('input', onCustomer);
        counterparty.addEventListener('change', onCustomer);
        category.addEventListener('change', drawAlloc);
        amount.addEventListener('input', () => { syncAccount(); if (!manual) autofill(); else showSum(); });
      } else amount.addEventListener('input', syncAccount);
      form.append(
        h('div', { class: 'row two' }, field('Дата', date), h('div', { class: 'field' }, amountLabel, amount)),
        h('div', { class: 'row two' }, h('div', { class: 'field' }, h('label', {}, income ? 'Способ (куда пришли деньги)' : 'Способ (откуда деньги)'), method), field('Валюта', currencySel)),
        rateField,
        convHint,
        field(income ? 'От кого (заказчик)' : 'Получатель', counterparty),
        allocBox,
        h('div', { class: 'field' }, h('label', {}, 'Статья'), category, newCategory),
        field(income ? 'Агент (куратор заказчика)' : 'Ответственный', responsible),
        field('Описание', description),
        forceRow,
        h('datalist', { id: 'dl-cash-customers' }, (income ? customers.map((c) => c.name) : []).map((n) => h('option', { value: n }))),
        h('datalist', { id: 'dl-cash-people' }, people.map((n) => h('option', { value: n }))));
      revealForce = () => { forceRow.style.display = ''; };
      syncAccount();
      if (income) drawAlloc();
      return () => ({ kind, entry_date: date.value, amount: amount.value, category: category.value === NEW ? newCategory.value : category.value, account_id: account()?.id ?? Number(method.value), currency: currencySel.value, rate: currencySel.value === 'TJS' ? 1 : rate.value,
        counterparty: counterparty.value, responsible: responsible.value, description: description.value, force: force.checked,
        ...(income ? { allocations: isPay() ? [...inputs].filter(([, i]) => Number(i.value) > 0).map(([id, i]) => ({ order_id: id, amount: Number(i.value) })) : [] } : {}) });
    }, async (data) => {
      try { await api(e ? `/cash/${e.id}` : '/cash', e ? 'PUT' : 'POST', data); } catch (err) { if (err.code === 'balance') revealForce(); throw err; }
      toast('Сохранено');
      route();
    });
  };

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
        ...(income && e.customer_id ? row('Оплачены заявки', e.allocations.length ? e.allocations.map((a) => `№ ${a.order_id}: ${fmt(a.amount)}`).join(', ') + (e.amount_tjs - e.allocations.reduce((t, a) => t + a.amount, 0) > 0.005 ? ` · аванс ${fmt(e.amount_tjs - e.allocations.reduce((t, a) => t + a.amount, 0))}` : '') : 'не привязан к заявкам (аванс)') : []),
        ...row('Описание', e.description)),
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'danger', onclick: () => confirmDialog(`Удалить ордер ${e.number}?`, async () => { await api(`/cash/${e.id}`, 'DELETE'); toast('Удалено'); route(); }) }, 'Удалить'),
        h('div', { style: 'flex:1' }),
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { class: 'primary', onclick: () => { dialog.close(); edit(e.kind, e); } }, 'Изменить')));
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
              h('div', { class: 'muted' }, [e.counterparty, e.allocations.length ? `заявки ${e.allocations.map((a) => `№ ${a.order_id}`).join(', ')}` : '', e.description].filter(Boolean).join(' · '))),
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
      h('button', { onclick: () => transferForm(accounts, null, () => route()) }, '⇄ Перемещение')),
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
    ? h('div', { class: 'hint' }, `Баланс на сегодня, ${fmtDate(r.balance.as_of)}. Состояние склада показывается на текущий момент.`)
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
        line('Выручка от продаж', p.revenue, { bold: true, href: '#/sales', share: '100%', note: `${p.orders} доставленных заявок за период` }),
        ...p.revenue_by_product.map((x) => line(x.name, x.amount, { indent: 1, share: sharer(x.amount) })),
        head('Себестоимость'),
        line('Себестоимость проданного', p.cogs, { neg: true, href: '#/production', share: sharer(p.cogs), note: 'количество × себестоимость единицы из производства' }),
        line('Валовая прибыль', p.gross, { bold: true, share: pct(p.gross_margin) }),
        head('Операционные расходы (касса и амортизация)'),
        ...(p.opex.length ? p.opex.map((x) => line(x.name, x.amount, { indent: 1, neg: true, share: sharer(x.amount), href: x.noncash ? '#/assets' : undefined, note: x.noncash ? 'неденежный расход, из реестра основных средств' : undefined })) : [line('Расходов нет', 0, { indent: 1 })]),
        line('Всего операционных расходов', p.opex_total, { bold: true, neg: true, href: '#/cash', share: sharer(p.opex_total) }),
        line('Операционная прибыль', p.operating, { bold: true, share: sharer(p.operating) }),
        head('Прочие доходы'),
        ...(p.other_income.length ? p.other_income.map((x) => line(x.name, x.amount, { indent: 1 })) : [line('Прочих доходов нет', 0, { indent: 1 })]),
        line('Чистая прибыль', p.net, { bold: true, share: pct(p.net_margin) })),
      h('div', { class: 'link-box' },
        h('b', {}, 'Как это связано с другими отчётами'),
        h('ul', {},
          h('li', {}, 'Чистая прибыль за всё время входит в баланс как «Нераспределённая прибыль»: ', link('#/balance', 'открыть баланс'), '.'),
          h('li', {}, 'Деньги, которые принесла прибыль, видны в ДДС: ', link('#/cashflow', 'сверка прибыли и денежного потока'), '.'),
          h('li', {}, 'Закупка сырья здесь не расход: она попадает в запасы на балансе и уходит в расходы через себестоимость проданного.'))),
    ];
  } else if (kind === 'cashflow') {
    const c = r.cashflow; const rec = c.reconciliation;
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
        line('Минус: рост дебиторки (продали, но ещё не получили деньги)', rec.delta_receivable, { neg: true, indent: 1 }),
        line('Минус: рост запасов (закупили сырья больше, чем списали в себестоимость)', rec.delta_inventory, { neg: true, indent: 1 }),
        line('Денежный поток от основной деятельности', rec.operating_cash, { bold: true }),
        ...(rec.asset_purchases ? [line('Покупка основных средств (инвестиции)', rec.asset_purchases, { neg: true, indent: 1, href: '#/assets' }), line('Чистый денежный поток', rec.operating_cash - rec.asset_purchases, { bold: true })] : []),
        h('tr', {}, h('td', { colspan: 3, class: rec.diff ? 'late' : 'pos' }, rec.diff ? `Расхождение с таблицей выше: ${fmt(rec.diff)}` : '✓ Совпадает с чистым денежным потоком выше'))))),
      h('div', { class: 'link-box' }, r.links.cash_matches === null
        ? h('span', {}, 'Остаток на конец периода сверяется с балансом, когда период заканчивается сегодня.')
        : h('span', { class: r.links.cash_matches ? 'pos' : 'late' }, r.links.cash_matches ? '✓ Остаток на конец равен строке «Денежные средства» в ' : '⚠ Остаток на конец не равен балансу: '), r.links.cash_matches === null ? null : link('#/balance', 'балансе')),
    ];
  } else {
    const b = r.balance;
    const two = (label, rows, total, totalLabel) => h('div', { class: 'card' }, h('table', { class: 'report' }, h('tbody', {}, head(label), ...rows, line(totalLabel, total, { bold: true }))));
    body = [
      h('div', { class: 'bal-grid' },
        two('Актив', [
          line('Денежные средства', b.cash, { href: '#/accounts', note: b.cash_by_account.map((m) => `${m.label}: ${fmt(m.balance)} ${cur(m.currency)}`).join(' · ') }),
          line('Дебиторская задолженность (заказчики должны)', b.receivable, { href: '#/overdue', note: 'продажи минус оплаты в кассе' }),
          line('Сырьё на складе', b.raw_stock, { href: '#/materials' }),
          line('Готовая продукция (выпущено, но не продано)', b.finished_stock, { href: '#/production' }),
          line('Основные средства (остаточная стоимость)', b.fixed_assets, { href: '#/assets', note: `стоимость ${fmt(b.fixed_assets_cost)} − накопленная амортизация ${fmt(b.fixed_assets_dep)}` }),
        ], b.assets_total, 'Итого актив'),
        two('Пассив и капитал', [
          line('Авансы от заказчиков', b.advances, { note: 'оплат внесено больше, чем продаж' }),
          ...(Math.abs(b.fx_total) > 0.005 ? [line('Курсовые разницы (накопленные)', b.fx_total, { href: '#/accounts', note: 'переоценка валютных остатков по текущему курсу' })] : []),
          ...(Math.abs(b.raw_revaluation) > 0.005 ? [line('Переоценка сырья', b.raw_revaluation, { href: '#/materials', note: 'изменение цен на остатки сырья; в прибыль не входит' })] : []),
          line('Нераспределённая прибыль', b.retained_earnings, { href: '#/pnl', note: 'чистая прибыль за всё время из ОПиУ' }),
          line('Капитал и начальные вложения', b.capital, { note: 'остатки на начало учёта: что было до ввода данных в систему' }),
        ], b.liabilities_total + b.equity_total, 'Итого пассив и капитал')),
      h('div', { class: 'link-box' }, h('b', {}, 'Как это связано с другими отчётами'),
        h('ul', {},
          h('li', {}, 'Денежные средства равны остатку денег на конец периода в ', link('#/cashflow', 'ДДС'), ', когда период заканчивается сегодня.'),
          h('li', {}, 'Нераспределённая прибыль накапливается из ', link('#/pnl', 'ОПиУ'), ': сейчас в ней ', h('b', {}, money(b.retained_earnings)), '.'),
          h('li', {}, 'Амортизация из ', link('#/assets', 'реестра основных средств'), ' уменьшает остаточную стоимость здесь и попадает в расходы ОПиУ.'),
          h('li', {}, 'Актив всегда равен пассиву и капиталу: то, чего нет в операциях (первоначальные остатки), показано отдельной строкой капитала.'))),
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
    const name = h('input', { required: true, value: a?.name ?? '', placeholder: 'Например: упаковочная линия' });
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

/* ---------- Склад готовой продукции ---------- */
const stockFilter = { q: '', only: '' };

async function renderStock() {
  const rows0 = await api('/stock');
  const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);
  const level = (r) => (r.on_hand < -1e-9 ? 'neg' : r.available <= 0 ? 'out' : '');

  const adjust = (r, after) => openForm(`Пересчёт остатка: ${r.name}`, (form) => {
    const actual = h('input', { type: 'number', step: 'any', required: true, placeholder: `По учёту сейчас: ${fmt(r.on_hand, 3)}` });
    const reason = h('input', { required: true, placeholder: 'Например: инвентаризация, брак, нашли на полке' });
    const date = h('input', { type: 'date', required: true, value: today() });
    const who = h('input', { placeholder: 'Кто пересчитал' });
    const diff = h('div', { class: 'hint' });
    actual.addEventListener('input', () => {
      const d = (Number(actual.value) || 0) - r.on_hand;
      diff.textContent = actual.value === '' ? '' : Math.abs(d) < 1e-9 ? 'Совпадает с учётом' : `Разница: ${d > 0 ? '+' : '−'}${fmt(Math.abs(d), 3)}. ${d > 0 ? 'Излишек' : 'Недостача'} запишется в журнал.`;
    });
    form.append(
      h('div', { class: 'hint' }, `В наличии по учёту: ${fmt(r.on_hand, 3)} (выпущено ${fmt(r.produced, 3)}, отгружено ${fmt(r.shipped, 3)}, корректировки ${fmt(r.adjusted, 3)})`),
      field('Фактический остаток (посчитали на складе)', actual), diff,
      field('Причина', reason), h('div', { class: 'row two' }, field('Дата', date), field('Кто пересчитал', who)));
    return () => ({ product_id: r.id, actual_quantity: actual.value, reason: reason.value, entry_date: date.value, responsible: who.value });
  }, async (data) => { await api('/stock/adjustments', 'POST', data); toast('Остаток скорректирован'); after(); }, 'Записать');

  const show = async (row) => {
    const r = await api(`/stock/${row.id}`);
    const kv = (label, value) => [h('div', { class: 'k' }, label), h('div', { class: 'v' }, value)];
    const kinds = { production: 'Выпуск', adjustment: 'Корректировка', shipment: 'Отгрузка' };
    dialog.replaceChildren(
      h('h2', {}, r.name),
      h('div', { class: 'card-grid' },
        ...kv('В наличии на складе', h('b', { class: level(r) === 'neg' ? 'late' : '' }, `${fmt(r.on_hand, 3)} ед.`)),
        ...kv('Зарезервировано под заявки', `${fmt(r.reserved, 3)} ед.`),
        ...kv('Доступно для новых заявок', h('b', { class: r.available <= 0 ? 'late' : 'pos' }, `${fmt(r.available, 3)} ед.`)),
        ...kv('Себестоимость единицы', money(r.unit_cost)), ...kv('Стоимость остатка', money(r.value))),
      r.on_hand < -1e-9 ? h('div', { class: 'error' }, 'Отгружено больше, чем выпущено. Проверьте выпуски или сделайте пересчёт остатка.') : null,
      r.reserved_orders.length ? h('div', {}, h('label', { style: 'margin-top:14px' }, 'Ждут отгрузки (резерв)'),
        h('div', { class: 'card' }, h('table', {}, h('tbody', {}, r.reserved_orders.map((o) => h('tr', {}, h('td', {}, `№ ${o.id}`), h('td', {}, o.customer), h('td', {}, statusBadge(o.status)), h('td', { class: 'num' }, fmt(o.quantity, 3)))))))) : null,
      h('label', { style: 'margin-top:14px' }, 'Журнал движения'),
      r.moves.length ? h('div', { class: 'card', style: 'max-height:300px;overflow:auto' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Дата'), h('th', {}, 'Что'), h('th', { class: 'num' }, '+/−'), h('th', { class: 'num' }, 'Остаток'), h('th', {}, ''))),
        h('tbody', {}, [...r.moves].reverse().map((m) => h('tr', {},
          h('td', {}, fmtDate(m.date)), h('td', { class: 'wrap' }, h('div', {}, kinds[m.kind]), h('div', { class: 'muted' }, m.text)),
          h('td', { class: `num ${m.quantity < 0 ? 'late' : 'pos'}` }, `${m.quantity > 0 ? '+' : '−'}${fmt(Math.abs(m.quantity), 3)}`),
          h('td', { class: 'num strong' }, fmt(m.balance, 3)),
          h('td', {}, m.kind === 'adjustment' ? h('button', { class: 'link danger', title: 'Удалить корректировку', onclick: () => confirmDialog('Удалить эту корректировку?', async () => { await api(`/stock/adjustments/${m.id}`, 'DELETE'); route(); }) }, '✕') : null)))))) : h('div', { class: 'hint' }, 'Движений пока нет'),
      h('div', { class: 'dialog-actions' },
        h('div', { style: 'flex:1' }),
        h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { class: 'primary', onclick: () => { dialog.close(); adjust(r, () => { route(); setTimeout(() => show(r), 0); }); } }, 'Пересчитать остаток')));
    dialog.classList.add('wide');
    if (!dialog.open) dialog.showModal();
  };

  const tiles = h('div', { class: 'tiles' });
  const tableBox = h('div', { class: 'card' });
  const draw = () => {
    const q = stockFilter.q.trim().toLowerCase();
    const rows = rows0.filter((r) => (!q || r.name.toLowerCase().includes(q))
      && (!stockFilter.only || (stockFilter.only === 'low' ? level(r) !== '' : r.reserved > 0)));
    tiles.replaceChildren(
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'В наличии, всего'), h('div', { class: 'tile-value' }, `${fmt(sum(rows0, (r) => Math.max(0, r.on_hand)), 0)} ед.`), h('div', { class: 'tile-sub' }, `${rows0.length} продуктов`)),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Зарезервировано'), h('div', { class: 'tile-value' }, `${fmt(sum(rows0, (r) => r.reserved), 0)} ед.`), h('div', { class: 'tile-sub' }, 'под заявки на складе')),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Стоимость остатка'), h('div', { class: 'tile-value' }, money(sum(rows0, (r) => r.value))), h('div', { class: 'tile-sub' }, 'по себестоимости; идёт в баланс')),
      h('div', { class: `tile${rows0.some((r) => level(r)) ? ' warn' : ''}` }, h('div', { class: 'tile-label' }, 'Заканчивается или нет'), h('div', { class: 'tile-value' }, String(rows0.filter((r) => level(r)).length)), h('div', { class: 'tile-sub' }, 'доступно ≤ 0')));
    tableBox.replaceChildren(rows.length
      ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Продукт'), h('th', { class: 'num' }, 'Выпущено'), h('th', { class: 'num' }, 'Отгружено'), h('th', { class: 'num' }, 'Корректировки'),
          h('th', { class: 'num' }, 'В наличии'), h('th', { class: 'num' }, 'Резерв'), h('th', { class: 'num' }, 'Доступно'), h('th', { class: 'num' }, 'Стоимость'))),
        h('tbody', {}, rows.map((r) => h('tr', { class: 'clickable', onclick: () => show(r) },
          h('td', { class: 'wrap' }, h('div', {}, r.name)),
          h('td', { class: 'num' }, fmt(r.produced, 3)), h('td', { class: 'num' }, fmt(r.shipped, 3)), h('td', { class: 'num' }, r.adjusted ? `${r.adjusted > 0 ? '+' : ''}${fmt(r.adjusted, 3)}` : '—'),
          h('td', { class: `num strong ${level(r) === 'neg' ? 'late' : ''}` }, fmt(r.on_hand, 3)),
          h('td', { class: 'num' }, r.reserved ? fmt(r.reserved, 3) : '—'),
          h('td', { class: `num strong ${r.available <= 0 ? 'late' : 'pos'}` }, fmt(r.available, 3)),
          h('td', { class: 'num' }, fmt(r.value))))))
      : h('div', { class: 'empty' }, rows0.length ? 'По вашему запросу ничего не найдено.' : 'Продуктов пока нет. Добавьте продукт в разделе «Продукты» и запишите выпуск.'));
  };
  const search = h('input', { type: 'search', placeholder: 'Поиск по продукту', value: stockFilter.q });
  search.addEventListener('input', () => { stockFilter.q = search.value; draw(); });
  const only = h('select', {}, [['', 'Все продукты'], ['low', 'Заканчиваются или нет в наличии'], ['reserved', 'Есть резерв под заявки']].map(([v, l]) => h('option', { value: v, selected: stockFilter.only === v }, l)));
  only.addEventListener('change', () => { stockFilter.only = only.value; draw(); });
  view.replaceChildren(
    h('h1', {}, 'Готовая продукция'),
    h('p', { class: 'sub-title' }, 'Сколько продукции на складе. Прибавляется выпуском, уходит со склада, когда заявка доставлена. Пока заявка новая или на складе, товар в резерве.'),
    tiles, h('div', { class: 'filters flexed' }, search, only), tableBox,
    h('div', { class: 'link-box' }, h('b', {}, 'Как это работает'),
      h('ul', {},
        h('li', {}, 'В наличии = выпущено + корректировки − отгружено (доставлено).'),
        h('li', {}, 'Доступно = в наличии − резерв (заявки «Новая», «На складе», «Готова к отправке»).'),
        h('li', {}, 'Если пересчитали товар и нашли разницу, откройте продукт и нажмите «Пересчитать остаток»: разница попадёт в журнал, остаток исправится.'))));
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
  dashboard: renderDashboard,
  materials: renderMaterials,
  products: renderProducts,
  production: renderProduction,
  stock: renderStock,
  sales: renderSales,
  customers: renderCustomers,
  overdue: renderOverdue,
  employees: renderEmployees,
  cash: renderCash,
  accounts: renderAccounts,
  assets: renderAssets,
  pnl: () => renderReport('pnl'),
  cashflow: () => renderReport('cashflow'),
  balance: () => renderReport('balance'),
};

/* ---------- Скачать таблицы страницы в Excel (CSV) ---------- */
const EXPORT_NAMES = { materials: 'syrye', products: 'produkty', production: 'proizvodstvo', stock: 'gotovaya_produktsiya', sales: 'zayavki', customers: 'zakazchiki',
  overdue: 'prosrochki', cash: 'kassa', accounts: 'banki_i_scheta', assets: 'osnovnye_sredstva', pnl: 'opiu', cashflow: 'dds', balance: 'balans', employees: 'sotrudniki' };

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

const svc = initService({ h, api, toast, openForm, field, confirmDialog, money, fmt, fmtDate, today, view, dialog });
Object.assign(pages, svc.pages);
let me = null;
// Какой раздел нужен для каждой страницы. Главный админ видит всё, остальным — что он отметил (сервер проверяет сам).
const PAGE_SEC = { dashboard: 'dashboard', repairs: 'repairs', clients: 'clients', sms: 'sms', master: 'master', topay: 'topay', cash: 'cash', accounts: 'cash',
  pnl: 'reports', cashflow: 'reports', balance: 'reports', assets: 'reports', employees: 'staff', masters: 'staff', users: 'access', settings: 'access' };
const has = (k) => me.sections.includes(k);
const allowed = (name) => (name === 'master' ? has('master') && me.role !== 'director' : has(PAGE_SEC[name]));
const HOME = () => ['dashboard', 'repairs', 'topay', 'master', 'clients', 'sms', 'cash', 'pnl', 'employees', 'users'].find((p) => allowed(p)) ?? 'repairs';

async function route() {
  const raw = location.hash.replace('#/', '') || HOME();
  const name = pages[raw] && allowed(raw) ? raw : HOME();
  const page = pages[name];
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === name));
  document.querySelector(`nav a.active`)?.closest('.sect')?.classList.add('open'); // раздел с открытой страницей раскрыт
  try { await page(); addExportButton(name); } catch (e) { view.replaceChildren(h('div', { class: 'card' }, h('div', { class: 'empty' }, e.message))); }
}

document.querySelectorAll('nav .group').forEach((g) => g.addEventListener('click', () => g.parentElement.classList.toggle('open')));
dialog.addEventListener('close', () => { if (!dialog.open) dialog.classList.remove('wide', 'master-dlg', 'repair-dlg'); });

async function boot(user) {
  me = user;
  svc.setUser(user);
  document.body.classList.remove('login-mode');
  // Только мастер (без других разделов) работает в простом режиме: крупные кнопки, без меню.
  document.body.dataset.role = me.sections.length === 1 && has('master') ? 'master' : 'office';
  document.querySelectorAll('nav a[data-route]').forEach((a) => { a.hidden = !allowed(a.dataset.route); });
  document.querySelectorAll('nav .sect').forEach((s) => { s.hidden = ![...s.querySelectorAll('a[data-route]')].some((a) => !a.hidden); });
  document.body.classList.remove('booting');
  $('#me').replaceChildren(h('div', { class: 'me-name' }, me.full_name, h('small', {}, me.role_label)),
    h('button', { class: 'link', onclick: () => svc.changePassword() }, 'Сменить пароль'),
    h('button', { class: 'link', onclick: async () => { await api('/auth/logout', 'POST', {}); location.hash = ''; location.reload(); } }, 'Выйти'));
  const meta = await svc.loadMeta();
  $('#brand-name').textContent = meta.company_name;
  if (has('cash') || has('topay')) cashMeta = await api('/cash/meta');
  if (has('staff')) hrKinds = await api('/hr/kinds');
  if (me.role === 'director') { units = await api('/units'); orderStatuses = await api('/orders/statuses'); drawDemo(); }
  window.addEventListener('hashchange', () => { document.querySelectorAll('dialog[open]').forEach((d) => d.close()); route(); });
  await route();
  // Уведомления: раз в 20 секунд проверяем, не появилось ли новых задач; экран мастера и кассы обновляется сам.
  const refresh = () => { const cur = location.hash.replace('#/', '') || HOME(); if (['master', 'topay', 'repairs'].includes(cur) && !dialog.open) route(); };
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
