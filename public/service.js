// Раздел автосервиса EcoCars: заявки, клиенты, экран мастера, касса «К оплате», договор с подписью, SMS, пользователи.
export function initService(ui) {
  const { h, api, toast, openForm, field, confirmDialog, money, fmt, fmtDate, today, view, dialog } = ui;
  let meta = { statuses: [], masters: [], prepay_percent: 50, sms_templates: {} };
  let me = null;

  const loadMeta = async () => { meta = await api('/service/meta'); return meta; };
  const setUser = (u) => { me = u; };
  const stamp = (s) => (s ? new Date(`${s.replace(' ', 'T')}Z`) : null);
  const ago = (s) => {
    const min = Math.max(0, Math.round((Date.now() - stamp(s)) / 60000));
    if (min < 60) return `${min} мин`;
    const hrs = Math.floor(min / 60);
    if (hrs < 24) return `${hrs} ч ${min % 60} мин`;
    return `${Math.floor(hrs / 24)} дн ${hrs % 24} ч`;
  };
  const when = (s) => stamp(s)?.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) ?? '';
  const label = (k) => meta.statuses.find((s) => s.key === k)?.label ?? k;
  const badge = (k) => h('span', { class: `badge rs rs-${k}` }, label(k));
  const late = (r) => ['new', 'review', 'parts', 'done', 'prepay', 'extra_pay', 'final_pay'].includes(r.status) && (Date.now() - stamp(r.status_at)) > 3 * 3600000;
  const has = (k) => !!me?.sections?.includes(k);
  const isOffice = () => has('repairs');
  const canPay = () => has('topay');
  const plate = (car) => (car.plate ? h('span', { class: 'plate' }, car.plate) : null);
  const NEXT = {
    new: 'Выберите мастера и отправьте машину на осмотр.',
    check: 'Мастер осматривает машину. Как только он напишет осмотр и цену, заявка вернётся к вам.',
    review: 'Позвоните клиенту, скажите диагноз и цену. Отметьте его ответ.',
    prepay: 'Клиент идёт в кассу вносить предоплату. После оплаты мастер получит машину в ремонт.',
    repair: 'Машина в ремонте у мастера.',
    parts: 'Мастеру нужна запчасть. Позвоните клиенту и скажите, сколько нужно доплатить.',
    extra_pay: 'Клиент вносит доплату за запчасть в кассе. После оплаты ремонт продолжится.',
    done: 'Ремонт готов. Позвоните клиенту (или отправьте SMS) и отправьте на оплату остатка.',
    final_pay: 'Клиент оплачивает остаток в кассе.',
    closed: 'Всё оплачено. Выдайте машину клиенту.',
    issued: 'Машина выдана клиенту. Заявка закрыта.',
    refused: 'Клиент отказался от ремонта.',
  };

  /* ---------- Звук и уведомления ---------- */
  let lastTasks = null;
  const beep = () => {
    try {
      const a = new AudioContext(); const o = a.createOscillator(); const g = a.createGain();
      o.connect(g); g.connect(a.destination); o.frequency.value = 880; g.gain.value = 0.15;
      o.start(); o.stop(a.currentTime + 0.25);
    } catch { /* звук не обязателен */ }
  };
  async function pollTasks(onChange) {
    if (!me) return;
    try {
      const t = await api('/me/tasks');
      document.querySelectorAll('.nav-badge').forEach((b) => {
        const n = t.by?.[b.dataset.badge] ?? 0;
        b.textContent = n || '';
      });
      document.title = `${t.count ? `(${t.count}) ` : ''}EcoCars — CRM`;
      if (lastTasks) {
        const known = new Set(lastTasks.items.map((i) => `${i.id}:${i.status}`));
        const fresh = t.items.filter((i) => !known.has(`${i.id}:${i.status}`));
        if (fresh.length) {
          beep();
          toast(`Новая задача: заявка №${fresh[0].id}, ${fresh[0].car} — ${fresh[0].status_label}`);
          onChange?.();
        }
      }
      lastTasks = t;
    } catch { /* сеть пропала: попробуем позже */ }
  }

  /* ---------- Накладная: строки работ и запчастей ---------- */
  function itemsEditor(list = [], { kinds = ['work', 'part'], big = false } = {}) {
    const rows = h('div', { class: `items-ed${big ? ' big' : ''}` });
    const totalEl = h('div', { class: 'items-total' });
    const recalc = () => {
      const t = [...rows.children].reduce((s, r) => s + (Number(r.querySelector('.q').value) || 0) * (Number(r.querySelector('.p').value) || 0), 0);
      totalEl.textContent = `Итого: ${money(t)}`;
    };
    const add = (it = {}) => {
      const kind = h('select', { class: 'k', 'aria-label': 'Тип' }, kinds.map((k) => h('option', { value: k, selected: (it.kind ?? kinds[0]) === k }, k === 'work' ? 'Работа' : 'Запчасть')));
      const row = h('div', { class: 'item-row', 'data-id': it.id ?? '' },
        kind,
        h('input', { class: 'n', placeholder: 'Что сделать или какая деталь', value: it.name ?? '', 'aria-label': 'Название' }),
        h('input', { class: 'q', type: 'number', min: 0, step: 'any', value: it.quantity ?? 1, 'aria-label': 'Количество', title: 'Количество' }),
        h('input', { class: 'p', type: 'number', min: 0, step: 'any', placeholder: 'Цена', value: it.price ?? '', 'aria-label': 'Цена' }),
        h('button', { type: 'button', class: 'link danger', title: 'Убрать строку', onclick: () => { row.remove(); recalc(); } }, '✕'));
      row.addEventListener('input', recalc);
      rows.append(row);
      recalc();
      return row;
    };
    list.forEach(add);
    if (!list.length) add();
    const addBtns = h('div', { class: 'items-add' }, kinds.map((k) => h('button', { type: 'button', onclick: () => add({ kind: k }).querySelector('.n').focus() }, k === 'work' ? '+ Работа' : '+ Запчасть')));
    const el = h('div', {}, rows, addBtns, totalEl);
    const read = () => [...rows.children].map((r) => ({ id: Number(r.dataset.id) || undefined, kind: r.querySelector('.k').value, name: r.querySelector('.n').value.trim(),
      quantity: Number(r.querySelector('.q').value) || 1, price: r.querySelector('.p').value === '' ? '' : Number(r.querySelector('.p').value) })).filter((i) => i.name);
    return { el, read };
  }
  const itemsTable = (items, { pendingNote = true } = {}) => h('div', { class: 'card' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Работа / запчасть'), h('th', {}, 'Тип'), h('th', { class: 'num' }, 'Кол-во'), h('th', { class: 'num' }, 'Цена'), h('th', { class: 'num' }, 'Сумма'))),
    h('tbody', {}, items.length ? items.map((i) => h('tr', { class: i.stage === 'parts_pending' ? 'pending' : '' },
      h('td', {}, i.name, i.stage === 'parts_pending' && pendingNote ? h('div', { class: 'muted' }, 'ждёт согласия клиента') : null),
      h('td', {}, i.kind === 'part' ? 'Запчасть' : 'Работа'), h('td', { class: 'num' }, fmt(i.quantity)), h('td', { class: 'num' }, money(i.price)), h('td', { class: 'num' }, money(i.sum))))
      : h('tr', {}, h('td', { colspan: 5, class: 'muted' }, 'Мастер ещё не написал накладную')))));

  /* ---------- Печать ---------- */
  function printPage(title, bodyHtml) {
    const w = window.open('', '_blank');
    if (!w) return toast('Разрешите всплывающие окна для печати');
    w.document.write(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
      body{font:14px/1.5 system-ui,sans-serif;color:#111;max-width:760px;margin:24px auto;padding:0 16px}
      pre{white-space:pre-wrap;font:inherit}.head{display:flex;justify-content:space-between;gap:20px;border-bottom:2px solid #111;padding-bottom:10px;margin-bottom:16px}
      .head b{font-size:20px}.sig{margin-top:24px;display:flex;gap:40px;align-items:flex-end}.sig img{height:90px;border-bottom:1px solid #111}
      table{width:100%;border-collapse:collapse;margin:10px 0}td,th{border:1px solid #999;padding:5px 8px;text-align:left}td.n{text-align:right;white-space:nowrap}
      .tot{font-size:18px;font-weight:700;margin-top:8px}@media print{button{display:none}}</style></head><body>${bodyHtml}
      <p><button onclick="print()">Печать</button></p></body></html>`);
    w.document.close();
    setTimeout(() => w.print(), 300);
  }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const nl = (s) => esc(s).replace(/\n/g, '<br>');

  function printReceipt(rc) {
    printPage(`Чек ${rc.number}`, `<div class="head"><div><b>${esc(rc.company)}</b><div>${nl(rc.company_details)}</div></div><div>Чек <b>${esc(rc.number)}</b><br>${esc(fmtDate(rc.entry_date))}</div></div>
      <p>Клиент: <b>${esc(rc.client)}</b><br>Автомобиль: ${esc(rc.car)} ${esc(rc.plate ?? '')}<br>Заявка №${rc.repair_id}<br>За что: ${esc(rc.category)}</p>
      <div class="tot">Оплачено: ${esc(money(rc.amount_tjs))}</div>
      <p>Сумма ремонта: ${esc(money(rc.total))}<br>Всего оплачено: ${esc(money(rc.paid))}<br>Осталось оплатить: ${esc(money(rc.left))}</p>
      <div class="sig"><div>Кассир: ${esc(rc.cashier)} ________</div></div>`);
  }
  function printAct(r, company) {
    const rows = r.items.filter((i) => i.stage !== 'parts_pending').map((i, k) => `<tr><td>${k + 1}</td><td>${esc(i.name)}</td><td>${i.kind === 'part' ? 'Запчасть' : 'Работа'}</td><td class="n">${fmt(i.quantity)}</td><td class="n">${esc(money(i.price))}</td><td class="n">${esc(money(i.sum))}</td></tr>`).join('');
    printPage(`Акт ${r.id}`, `<div class="head"><div><b>${esc(company.company_name)}</b><div>${nl(company.company_details)}</div></div><div>Акт выполненных работ<br>по заявке <b>№${r.id}</b><br>${esc(fmtDate(today()))}</div></div>
      <p>Заказчик: <b>${esc(r.client.full_name)}</b>, тел. ${esc(r.client.phone)}<br>Автомобиль: ${esc(r.car.title)}, VIN ${esc(r.car.vin || '—')}, госномер ${esc(r.car.plate || '—')}, пробег ${esc(r.mileage ?? '—')} км</p>
      <table><tr><th>№</th><th>Наименование</th><th>Тип</th><th>Кол-во</th><th>Цена</th><th>Сумма</th></tr>${rows}</table>
      <div class="tot">Итого: ${esc(money(r.total))}. Оплачено: ${esc(money(r.paid))}</div>
      <p>Работы выполнены полностью, автомобиль получен. Претензий к объёму, качеству и срокам работ не имею.</p>
      <div class="sig"><div>Исполнитель: ________</div><div>Заказчик: ________ ${esc(r.client.full_name)}</div></div>`);
  }

  /* ---------- Договор с подписью на экране ---------- */
  function signaturePad() {
    const canvas = h('canvas', { class: 'sig-pad', width: 700, height: 220, 'aria-label': 'Поле для подписи' });
    const ctx = canvas.getContext('2d');
    let drawing = false; let empty = true;
    const pos = (e) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height]; };
    ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.strokeStyle = '#0b2a6b';
    canvas.addEventListener('pointerdown', (e) => { drawing = true; empty = false; canvas.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(...pos(e)); });
    canvas.addEventListener('pointermove', (e) => { if (drawing) { ctx.lineTo(...pos(e)); ctx.stroke(); } });
    canvas.addEventListener('pointerup', () => { drawing = false; });
    const clear = () => { ctx.clearRect(0, 0, canvas.width, canvas.height); empty = true; };
    return { el: h('div', {}, canvas, h('button', { type: 'button', class: 'link', onclick: clear }, 'Стереть и расписаться заново')), isEmpty: () => empty, data: () => canvas.toDataURL('image/png') };
  }
  async function contractDialog(r, after, back) {
    const c = await api(`/repairs/${r.id}/contract`);
    const doPrint = (signed) => printPage(`Договор ${signed.number}`, `<div class="head"><div><b>${esc(c.company_name)}</b><div>${nl(c.company_details)}</div></div><div>Подписан ${esc(when(signed.signed_at))}</div></div>
      <pre>${esc(signed.body)}</pre><div class="sig"><div>Подпись заказчика:<br><img src="${signed.signature}" alt="подпись"></div><div>Исполнитель: ________ ${esc(signed.signed_by_user)}</div></div>`);
    const showSign = () => {
      const pad = signaturePad();
      const err = h('div', { class: 'error' });
      dialog.classList.add('wide');
      dialog.replaceChildren(h('h2', {}, `Договор по заявке №${r.id}`),
        h('div', { class: 'hint' }, 'Дайте клиенту прочитать договор. Затем он расписывается пальцем или мышкой в рамке ниже.'),
        h('pre', { class: 'contract' }, c.draft),
        h('label', {}, 'Подпись клиента'), pad.el, err,
        h('div', { class: 'dialog-actions' }, h('button', { onclick: () => (back ? back() : dialog.close()) }, back ? 'Назад' : 'Закрыть'),
          h('button', { class: 'primary', onclick: async () => {
            if (pad.isEmpty()) { err.textContent = 'Клиент ещё не расписался'; return; }
            try {
              const signed = await api(`/repairs/${r.id}/contract`, 'POST', { signature: pad.data() });
              toast('Договор подписан');
              if (back) back(); else { dialog.close(); after?.(); doPrint(signed); }
            } catch (e) { err.textContent = e.message; }
          } }, 'Клиент подписал')));
      if (!dialog.open) dialog.showModal();
    };
    if (!c.signed || back) return showSign();
    dialog.classList.add('wide');
    dialog.replaceChildren(h('h2', {}, `Договор №${c.signed.number}`),
      h('div', { class: 'hint' }, `Подписан ${when(c.signed.signed_at)}, оформил ${c.signed.signed_by_user}`),
      h('pre', { class: 'contract' }, c.signed.body), h('img', { class: 'sig-img', src: c.signed.signature, alt: 'Подпись клиента' }),
      h('div', { class: 'dialog-actions' }, h('button', { onclick: () => dialog.close() }, 'Закрыть'),
        h('button', { onclick: showSign, title: 'Если изменились работы или цена' }, 'Подписать заново'),
        h('button', { class: 'primary', onclick: () => doPrint(c.signed) }, 'Печать')));
    dialog.showModal();
  }

  /* ---------- SMS ---------- */
  const SMS_NAMES = { accepted: 'Машина принята', price: 'Цена после осмотра', parts: 'Нужна запчасть', ready: 'Машина готова' };
  async function smsDialog(r, preset) {
    const tpl = h('select', {}, Object.entries(SMS_NAMES).map(([k, v]) => h('option', { value: k, selected: k === preset }, v)), h('option', { value: '' }, 'Свой текст'));
    const textEl = h('textarea', { rows: 4, maxlength: 480 });
    const counter = h('div', { class: 'hint' });
    const upd = () => { counter.textContent = `${textEl.value.length} символов`; };
    const load = async () => { if (tpl.value) textEl.value = (await api(`/repairs/${r.id}/sms-text?template=${tpl.value}`)).text; upd(); };
    tpl.addEventListener('change', load); textEl.addEventListener('input', upd);
    openForm(`SMS клиенту: ${r.client.full_name}`, (form) => {
      form.append(h('div', { class: 'hint' }, `Телефон: ${r.client.phone}`), field('Шаблон', tpl), field('Текст', textEl), counter);
      load();
      return () => ({ repair_id: r.id, text: textEl.value });
    }, async (data) => {
      const out = await api('/sms', 'POST', data);
      toast(out.status === 'sent' ? 'SMS отправлено' : out.status === 'not_configured' ? 'SMS записано в журнал, но не отправлено: шлюз не настроен' : `SMS не отправлено: ${out.error}`);
    }, 'Отправить');
  }

  /* ---------- Новая заявка ---------- */
  async function newRepair(after, preset = {}) {
    const clients = preset.client ? [preset.client] : [];
    let chosen = preset.client ?? null;
    openForm('Новая заявка', (form) => {
      dialog.classList.add('wide');
      const search = h('input', { placeholder: 'Телефон, фамилия, VIN или госномер', type: 'search' });
      const found = h('div', { class: 'found' });
      const clientBox = h('div');
      const carBox = h('div');
      const v = (attrs) => h('input', attrs);
      const cf = { last_name: v({ required: true }), first_name: v({ required: true }), middle_name: v({}), birth_date: v({ type: 'date' }), phone: v({ required: true, type: 'tel', placeholder: '+992 ...' }),
        passport: v({ placeholder: 'Серия и номер' }), passport_issued: v({ placeholder: 'Кем и когда выдан' }) };
      const carF = { brand: v({ required: true, placeholder: 'BYD, Zeekr, Tesla...' }), model: v({}), year: v({ type: 'number', min: 1980, max: 2100 }),
        vin: v({ maxlength: 17, placeholder: '17 знаков', style: 'text-transform:uppercase' }), plate: v({ placeholder: '0000 AA 01', style: 'text-transform:uppercase' }), tech_passport: v({ placeholder: 'Номер техпаспорта' }) };
      const carSel = h('select');
      const drawClient = () => {
        if (chosen) {
          clientBox.replaceChildren(h('div', { class: 'chosen' }, h('b', {}, chosen.full_name), ` · ${chosen.phone}`, chosen.birth_date ? ` · ${fmtDate(chosen.birth_date)}` : '',
            h('button', { type: 'button', class: 'link', onclick: () => { chosen = null; drawClient(); } }, 'другой клиент')));
          carSel.replaceChildren(...chosen.cars.map((c) => h('option', { value: c.id }, `${c.title}${c.plate ? ` · ${c.plate}` : ''}${c.vin ? ` · ${c.vin}` : ''}`)), h('option', { value: '' }, '+ Другая машина'));
          carBox.replaceChildren(field('Машина', carSel), newCarFields);
          const toggle = () => { newCarFields.style.display = carSel.value ? 'none' : ''; carF.brand.required = !carSel.value; };
          carSel.onchange = toggle; toggle();
        } else {
          clientBox.replaceChildren(h('h3', { class: 'sec' }, 'Клиент (из паспорта)'),
            h('div', { class: 'row three' }, field('Фамилия', cf.last_name), field('Имя', cf.first_name), field('Отчество', cf.middle_name)),
            h('div', { class: 'row three' }, field('Дата рождения', cf.birth_date), field('Телефон', cf.phone), field('Паспорт', cf.passport)),
            field('Кем и когда выдан паспорт', cf.passport_issued));
          carF.brand.required = true;
          newCarFields.style.display = '';
          carBox.replaceChildren(newCarFields);
        }
      };
      const newCarFields = h('div', {}, h('h3', { class: 'sec' }, 'Машина (из техпаспорта)'),
        h('div', { class: 'row three' }, field('Марка', carF.brand), field('Модель', carF.model), field('Год', carF.year)),
        h('div', { class: 'row three' }, field('VIN-код', carF.vin), field('Госномер', carF.plate), field('Техпаспорт', carF.tech_passport)));
      let timer;
      search.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const q = search.value.trim();
          if (q.length < 2) { found.replaceChildren(); return; }
          const list = await api(`/clients?q=${encodeURIComponent(q)}`);
          clients.splice(0, clients.length, ...list);
          found.replaceChildren(...(list.length ? list.slice(0, 6).map((c) => h('button', { type: 'button', class: 'found-item', onclick: () => { chosen = c; found.replaceChildren(); search.value = ''; drawClient(); } },
            h('b', {}, c.full_name), ` · ${c.phone}`, c.cars.length ? h('div', { class: 'muted' }, c.cars.map((x) => `${x.title} ${x.plate}`).join(', ')) : null))
            : [h('div', { class: 'hint' }, 'Не нашли. Заполните нового клиента ниже.')]));
        }, 250);
      });
      const complaint = h('textarea', { rows: 2, required: true, placeholder: 'Со слов клиента: что случилось' });
      const mileage = h('input', { type: 'number', min: 0, placeholder: 'км' });
      const master = h('select', {}, meta.masters.map((m) => h('option', { value: m.id }, m.full_name)), h('option', { value: '' }, 'Пока не отправлять мастеру'));
      form.append(field('Найти клиента, который уже был', search), found, clientBox, carBox,
        h('h3', { class: 'sec' }, 'Заявка'), field('Жалоба клиента', complaint),
        h('div', { class: 'row two' }, field('Пробег', mileage), field('Мастер на осмотр', master)),
        meta.masters.length ? '' : h('div', { class: 'hint' }, 'Мастеров пока нет: добавьте сотрудника с должностью «Мастер» в разделе «Сотрудники и зарплата».'));
      drawClient();
      return () => {
        const body = { complaint: complaint.value, mileage: mileage.value, master_id: master.value ? Number(master.value) : null };
        if (chosen) { body.client_id = chosen.id; if (carSel.value) body.car_id = Number(carSel.value); }
        else body.client = Object.fromEntries(Object.entries(cf).map(([k, el]) => [k, el.value]));
        if (!body.car_id) body.car = Object.fromEntries(Object.entries(carF).map(([k, el]) => [k, el.value]));
        return body;
      };
    }, async (body) => {
      const r = await api('/repairs', 'POST', body);
      toast(r.status === 'check' ? `Заявка №${r.id} создана и отправлена мастеру` : `Заявка №${r.id} создана`);
      after?.(r);
    }, 'Создать заявку');
  }

  /* ---------- Карточка заявки (администратор, директор) ---------- */
  async function openRepair(id, after) {
    const r = await api(`/repairs/${id}`);
    const reload = () => { after?.(); openRepair(id, after); };
    const act = (action, body = {}) => api(`/repairs/${id}/action`, 'POST', { action, ...body });
    const btn = (text, onclick, cls = '') => h('button', { type: 'button', class: cls, onclick }, text);
    const ask = (title, build, run, okLabel) => openForm(title, build, async (d) => { await run(d); reload(); }, okLabel, () => openRepair(id, after));
    const actions = [];
    if (r.status === 'new') actions.push(btn('Отправить мастеру на осмотр', () => ask('Отправить на осмотр', (f) => {
      const s = h('select', {}, meta.masters.map((m) => h('option', { value: m.id, selected: m.id === r.master_id }, m.full_name)));
      f.append(field('Мастер', s)); return () => ({ master_id: Number(s.value) });
    }, (d) => act('send_check', d), 'Отправить'), 'primary'));
    if (r.status === 'review') {
      actions.push(btn('Клиент согласен', () => ask('Клиент согласен на ремонт', (f) => {
        const p = h('input', { type: 'number', min: 0, step: 'any', value: Math.round(r.total * meta.prepay_percent / 100) });
        f.append(h('p', {}, `Сумма ремонта: `, h('b', {}, money(r.total))), field('Предоплата (0, если без предоплаты)', p),
          h('div', { class: 'hint' }, 'Клиент пойдёт в кассу. После оплаты мастер сразу получит машину в ремонт.'));
        return () => ({ prepay: Number(p.value) || 0 });
      }, (d) => act('agree', d), 'Отправить в кассу'), 'primary'));
    }
    if (r.status === 'parts') {
      actions.push(btn('Клиент согласен на доплату', () => ask('Доплата за запчасть', (f) => {
        const a = h('input', { type: 'number', min: 0, step: 'any', value: r.pending_total });
        f.append(field('Сколько клиент доплачивает сейчас', a), h('div', { class: 'hint' }, 'Клиент оплачивает в кассе, затем ремонт продолжается.'));
        return () => ({ amount: Number(a.value) || 0 });
      }, (d) => act('agree_parts', d), 'Отправить в кассу'), 'primary'));
      actions.push(btn('Без запчасти, продолжить ремонт', () => confirmDialog('Клиент не берёт запчасть. Убрать её из накладной и вернуть машину мастеру?', async () => { await act('decline_parts'); reload(); }, 'Да, продолжить')));
    }
    if (['new', 'check', 'review', 'parts'].includes(r.status)) {
      actions.push(btn('Клиент отказался', () => ask('Клиент отказался', (f) => {
        const reason = h('textarea', { rows: 2, required: true, placeholder: 'Например: дорого, сделает в другом месте' });
        f.append(field('Причина отказа', reason)); return () => ({ reason: reason.value });
      }, (d) => act('refuse', d), 'Отметить отказ'), 'danger'));
    }
    if (r.status === 'done') actions.push(btn('Клиенту сообщили: на оплату остатка', async () => { try { await act('to_payment'); reload(); } catch (e) { toast(e.message); } }, 'primary'));
    if (r.status === 'closed') actions.push(btn('Выдать машину клиенту', () => confirmDialog(`Выдать ${r.car.title} клиенту ${r.client.full_name}?`, async () => { await act('issue'); reload(); printAct(r, await companyOf()); }, 'Выдать'), 'primary'));
    if (r.status === 'refused' && !r.log.some((l) => l.note === 'Машина выдана клиенту')) actions.push(btn('Машину забрали', async () => { await act('issue'); reload(); }));
    if (canPay() && r.due > 0) actions.push(btn(`Принять оплату ${money(r.due)}`, () => payDialog(r, reload), 'primary'));

    const editItems = () => {
      let ed;
      openForm(`Накладная по заявке №${r.id}`, (f) => {
        dialog.classList.add('wide');
        ed = itemsEditor(r.items);
        f.append(h('div', { class: 'hint' }, 'Можно поправить цены или добавить строку. Оплаченную сумму уменьшить нельзя.'), ed.el);
        return () => ({ items: ed.read() });
      }, async (d) => { await api(`/repairs/${id}/items`, 'PUT', d); reload(); }, 'Сохранить', () => openRepair(id, after));
    };
    const editInfo = () => ask(`Заявка №${r.id}`, (f) => {
      const c = h('textarea', { rows: 2, required: true }, r.complaint);
      const m = h('input', { type: 'number', min: 0, value: r.mileage ?? '' });
      const ms = h('select', {}, meta.masters.map((x) => h('option', { value: x.id, selected: x.id === r.master_id }, x.full_name)));
      f.append(field('Жалоба клиента', c), h('div', { class: 'row two' }, field('Пробег', m), field('Мастер', ms)));
      return () => ({ complaint: c.value, mileage: m.value, master_id: Number(ms.value) || undefined });
    }, (d) => api(`/repairs/${id}`, 'PUT', d), 'Сохранить');

    const open = !['closed', 'issued', 'refused'].includes(r.status);
    const back = () => openRepair(id, after);
    const info = (pairs) => h('dl', { class: 'kv' }, pairs.filter(([, v]) => v !== '' && v != null).flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
    const edit = (onclick, text = 'Изменить') => h('button', { type: 'button', class: 'link edit', onclick }, text);
    const docsCount = 2 + (['closed', 'issued'].includes(r.status) ? 1 : 0);
    dialog.classList.add('wide', 'repair-dlg');
    dialog.replaceChildren(
      h('div', { class: 'r-head' },
        h('div', { class: 'r-title' }, h('h2', {}, `Заявка №${r.id}`), badge(r.status), h('span', { class: 'muted' }, `в статусе ${ago(r.status_at)}`)),
        h('div', { class: 'r-head-btns' },
          h('button', { type: 'button', class: 'docs-btn', onclick: () => docsDialog(r, back) }, docIcon(), ` Документы `, h('b', { class: 'docs-n' }, docsCount)),
          h('button', { type: 'button', onclick: () => smsDialog(r, { new: 'accepted', check: 'accepted', review: 'price', parts: 'parts', done: 'ready', final_pay: 'ready' }[r.status]) }, 'SMS'),
          h('button', { type: 'button', class: 'link close-x', onclick: () => dialog.close(), 'aria-label': 'Закрыть' }, '✕'))),
      h('div', { class: `next ${['admin', 'cashier'].includes(r.owner) ? 'mine' : ''}` }, NEXT[r.status], r.refusal_reason ? h('div', {}, h('b', {}, 'Причина: '), r.refusal_reason) : null,
        actions.length ? h('div', { class: 'next-actions' }, actions) : null),
      h('div', { class: 'r-grid' },
        h('section', { class: 'panel' },
          h('div', { class: 'p-head' }, h('h3', {}, 'Клиент'), edit(() => clientForm(r.client, back, back))),
          h('div', { class: 'p-big' }, r.client.full_name),
          info([['Телефон', r.client.phone], ['Дата рождения', r.client.birth_date ? fmtDate(r.client.birth_date) : ''],
            ['Паспорт', [r.client.passport, r.client.passport_issued].filter(Boolean).join(', ')], ['Адрес', r.client.address]])),
        h('section', { class: 'panel' },
          h('div', { class: 'p-head' }, h('h3', {}, 'Машина'), edit(() => carForm(r.client.id, r.car, back, back))),
          h('div', { class: 'p-big' }, r.car.title, ' ', plate(r.car)),
          info([['VIN', r.car.vin], ['Техпаспорт', r.car.tech_passport], ['Цвет', r.car.color], ['Пробег', r.mileage != null ? `${fmt(r.mileage)} км` : ''], ['Мастер', r.master_name]])),
        h('section', { class: 'panel money-panel' },
          h('div', { class: 'p-head' }, h('h3', {}, 'Деньги')),
          h('div', { class: 'p-big' }, money(r.total)),
          info([['Ждёт согласия', r.pending_total ? money(r.pending_total) : ''], ['Оплачено', money(r.paid)],
            ['Осталось', money(Math.max(0, r.balance))], ['К оплате сейчас', r.due ? money(r.due) : '']]))),
      h('div', { class: 'r-text' },
        h('section', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Жалоба клиента'), open ? edit(editInfo) : null), h('p', {}, r.complaint)),
        h('section', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, `Осмотр мастера${r.master_name ? `: ${r.master_name}` : ''}`)),
          h('p', {}, r.diagnosis || h('span', { class: 'muted' }, 'Осмотра ещё нет')), r.master_note ? h('p', { class: 'muted' }, `Комментарий: ${r.master_note}`) : null)),
      h('section', { class: 'invoice' },
        h('div', { class: 'invoice-head' }, h('span', {}, docIcon(), ' Накладная'), h('span', { class: 'spacer' }), h('b', {}, money(r.total + (r.pending_total || 0))),
          open && r.status !== 'final_pay' ? h('button', { type: 'button', class: 'invoice-edit', onclick: editItems }, 'Изменить') : null),
        itemsTable(r.items)),
      r.payments.length ? h('details', { open: true }, h('summary', {}, `Оплаты (${r.payments.length})`), h('ul', { class: 'log' }, r.payments.map((p) => h('li', {}, `${fmtDate(p.entry_date)} · ${p.number} · ${p.category} · `, h('b', {}, money(p.amount_tjs)), ` · принял ${p.responsible}`)))) : null,
      r.sms.length ? h('details', {}, h('summary', {}, `SMS (${r.sms.length})`), h('ul', { class: 'log' }, r.sms.map((x) => h('li', {}, `${when(x.at)} · ${x.status === 'sent' ? 'отправлено' : 'не отправлено'} · ${x.text}`)))) : null,
      h('details', {}, h('summary', {}, 'История заявки'), h('ul', { class: 'log' }, r.log.map((l) => h('li', {}, `${when(l.at)} · ${l.user_name} · `,
        l.from_status === l.to_status ? '' : h('b', {}, label(l.to_status)), l.note ? ` · ${l.note}` : '')))));
    if (!dialog.open) dialog.showModal();
  }

  /* ---------- Документы заявки: договор, накладная, акт ---------- */
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function docIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'ico'); svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm7 1.5V8h4.5M8 12h8M8 16h8M8 8h3');
    path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'currentColor'); path.setAttribute('stroke-width', '1.7'); path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    return svg;
  }
  const DOC_CSS = `.doc{font:14px/1.5 system-ui,sans-serif;color:#111;background:#fff;padding:28px 32px}
    .doc pre{white-space:pre-wrap;font:inherit;margin:0}.doc .head{display:flex;justify-content:space-between;gap:20px;border-bottom:2px solid #111;padding-bottom:10px;margin-bottom:16px}
    .doc .head b{font-size:20px}.doc .sig{margin-top:24px;display:flex;gap:40px;align-items:flex-end;flex-wrap:wrap}.doc .sig img{height:90px;border-bottom:1px solid #111}
    .doc table{width:100%;border-collapse:collapse;margin:10px 0}.doc td,.doc th{border:1px solid #999!important;padding:5px 8px;text-align:left;background:#fff}.doc th{text-transform:none;letter-spacing:normal;color:#111;font-size:13px;font-weight:600;background:#f1f3f6}.doc td.n{text-align:right;white-space:nowrap}
    .doc .tot{font-size:18px;font-weight:700;margin-top:8px}`;
  const docHead = (company, right) => `<div class="head"><div><b>${esc(company.company_name)}</b><div>${nl(company.company_details)}</div></div><div>${right}</div></div>`;
  const itemRows = (list) => list.map((i, k) => `<tr><td>${k + 1}</td><td>${esc(i.name)}</td><td>${i.kind === 'part' ? 'Запчасть' : 'Работа'}</td><td class="n">${fmt(i.quantity)}</td><td class="n">${esc(money(i.price))}</td><td class="n">${esc(money(i.sum))}</td></tr>`).join('');
  const carLine = (r) => `${esc(r.car.title)}, VIN ${esc(r.car.vin || '—')}, госномер ${esc(r.car.plate || '—')}, пробег ${esc(r.mileage ?? '—')} км`;
  function invoiceHtml(r, company) {
    const done = r.items.filter((i) => i.stage !== 'parts_pending');
    const wait = r.items.filter((i) => i.stage === 'parts_pending');
    return docHead(company, `Накладная<br>по заявке <b>№${r.id}</b><br>${esc(fmtDate(today()))}`)
      + `<p>Заказчик: <b>${esc(r.client.full_name)}</b>, тел. ${esc(r.client.phone)}<br>Автомобиль: ${carLine(r)}</p>`
      + `<table><tr><th>№</th><th>Наименование</th><th>Тип</th><th>Кол-во</th><th>Цена</th><th>Сумма</th></tr>${itemRows(done) || '<tr><td colspan="6">Строк пока нет</td></tr>'}</table>`
      + (wait.length ? `<p><b>Ждёт согласия клиента:</b></p><table>${itemRows(wait)}</table>` : '')
      + `<div class="tot">Итого: ${esc(money(r.total))}</div><p>Оплачено: ${esc(money(r.paid))}. Осталось: ${esc(money(Math.max(0, r.balance)))}</p>`
      + `<div class="sig"><div>Исполнитель: ________</div><div>Заказчик: ________ ${esc(r.client.full_name)}</div></div>`;
  }
  function actHtml(r, company) {
    return docHead(company, `Акт выполненных работ<br>по заявке <b>№${r.id}</b><br>${esc(fmtDate(today()))}`)
      + `<p>Заказчик: <b>${esc(r.client.full_name)}</b>, тел. ${esc(r.client.phone)}<br>Автомобиль: ${carLine(r)}</p>`
      + `<table><tr><th>№</th><th>Наименование</th><th>Тип</th><th>Кол-во</th><th>Цена</th><th>Сумма</th></tr>${itemRows(r.items.filter((i) => i.stage !== 'parts_pending'))}</table>`
      + `<div class="tot">Итого: ${esc(money(r.total))}. Оплачено: ${esc(money(r.paid))}</div>`
      + '<p>Работы выполнены полностью, автомобиль получен. Претензий к объёму, качеству и срокам работ не имею.</p>'
      + `<div class="sig"><div>Исполнитель: ________</div><div>Заказчик: ________ ${esc(r.client.full_name)}</div></div>`;
  }
  const contractHtml = (c, signed) => docHead(c, signed ? `Договор №${esc(signed.number)}<br>подписан ${esc(when(signed.signed_at))}` : 'Договор<br><b>ещё не подписан</b>')
    + `<pre>${esc(signed ? signed.body : c.draft)}</pre>`
    + (signed ? `<div class="sig"><div>Подпись заказчика:<br><img src="${signed.signature}" alt="подпись"></div><div>Исполнитель: ________ ${esc(signed.signed_by_user)}</div></div>` : '');

  // PDF собирается в браузере: библиотека грузится только при первом скачивании.
  let pdfLib = null;
  const loadPdfLib = () => pdfLib ??= new Promise((ok, fail) => {
    const sc = document.createElement('script');
    sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js';
    sc.onload = () => ok(window.html2pdf); sc.onerror = () => { pdfLib = null; fail(new Error('Не удалось загрузить PDF. Проверьте интернет или нажмите «Печать» → «Сохранить как PDF».')); };
    document.head.append(sc);
  });
  async function downloadPdf(html, filename) {
    toast('Готовлю PDF…');
    try {
      const lib = await loadPdfLib();
      const holder = h('div', { style: 'position:fixed;left:-10000px;top:0;width:794px' });
      holder.innerHTML = `<style>${DOC_CSS}</style><div class="doc">${html}</div>`;
      document.body.append(holder);
      try {
        const blob = await lib().set({ margin: 8, filename, image: { type: 'jpeg', quality: 0.95 }, html2canvas: { scale: 2, useCORS: true }, jsPDF: { unit: 'mm', format: 'a4' } }).from(holder.querySelector('.doc')).outputPdf('blob');
        const a = h('a', { href: URL.createObjectURL(blob), download: filename });
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      }
      finally { holder.remove(); }
    } catch (e) { toast(e.message); }
  }
  function showDoc(title, html, filename, back, extra = []) {
    dialog.classList.add('wide', 'repair-dlg');
    const sheet = h('div', { class: 'doc-sheet' });
    sheet.innerHTML = `<style>${DOC_CSS}</style><div class="doc">${html}</div>`;
    dialog.replaceChildren(
      h('div', { class: 'r-head' }, h('div', { class: 'r-title' }, h('button', { type: 'button', class: 'link', onclick: back }, '← Назад'), h('h2', {}, title)),
        h('div', { class: 'r-head-btns' }, ...extra,
          h('button', { type: 'button', onclick: () => printPage(title, html) }, 'Печать'),
          h('button', { type: 'button', class: 'primary', onclick: () => downloadPdf(html, filename) }, 'Скачать PDF'))),
      sheet);
    if (!dialog.open) dialog.showModal();
  }
  async function docsDialog(r, back) {
    const company = await companyOf();
    const c = await api(`/repairs/${r.id}/contract`);
    const again = () => docsDialog(r, back);
    const docs = [
      { name: 'Договор', state: c.signed ? `Подписан ${when(c.signed.signed_at)}` : 'Не подписан', ok: !!c.signed,
        open: () => showDoc(c.signed ? `Договор №${c.signed.number}` : 'Договор', contractHtml(c, c.signed), `EcoCars-dogovor-${r.id}.pdf`, again,
          [h('button', { type: 'button', class: c.signed ? '' : 'primary', onclick: () => contractDialog(r, () => openRepair(r.id), again) }, c.signed ? 'Подписать заново' : 'Подписать')]) },
      { name: 'Накладная', state: `${r.items.length} строк · ${money(r.total)}`, ok: r.items.length > 0,
        open: () => showDoc(`Накладная №${r.id}`, invoiceHtml(r, company), `EcoCars-nakladnaya-${r.id}.pdf`, again) },
      ...(['closed', 'issued'].includes(r.status) ? [{ name: 'Акт выполненных работ', state: 'Для выдачи машины', ok: true,
        open: () => showDoc(`Акт №${r.id}`, actHtml(r, company), `EcoCars-akt-${r.id}.pdf`, again) }] : []),
    ];
    dialog.classList.add('wide', 'repair-dlg');
    dialog.replaceChildren(
      h('div', { class: 'r-head' }, h('div', { class: 'r-title' }, h('button', { type: 'button', class: 'link', onclick: back }, '← К заявке'), h('h2', {}, `Документы · заявка №${r.id}`)),
        h('div', { class: 'r-head-btns' }, h('button', { type: 'button', class: 'link close-x', onclick: () => dialog.close(), 'aria-label': 'Закрыть' }, '✕'))),
      h('div', { class: 'doc-list' }, docs.map((d) => h('button', { type: 'button', class: 'doc-card', onclick: d.open },
        docIcon(), h('span', { class: 'doc-name' }, d.name), h('span', { class: `doc-state${d.ok ? ' ok' : ''}` }, d.state), h('span', { class: 'doc-open' }, 'Открыть и скачать →')))));
    if (!dialog.open) dialog.showModal();
  }
  const companyOf = async () => ({ company_name: meta.company_name, company_details: meta.company_details ?? '' });

  /* ---------- Касса: принять оплату ---------- */
  let accountsCache = null;
  async function payDialog(r, after) {
    const accounts = (accountsCache = await api('/accounts')).filter((a) => a.active && a.currency === 'TJS');
    openForm(`Оплата по заявке №${r.id}`, (f) => {
      const acc = h('select', {}, accounts.map((a) => h('option', { value: a.id }, a.name)));
      const amount = h('input', { type: 'number', min: 0, step: 'any', required: true, value: r.due });
      f.append(h('div', { class: 'pay-sum' }, h('div', { class: 'muted' }, r.category || label(r.status)), h('div', { class: 'big' }, money(r.due))),
        h('p', {}, `${r.client_name ?? r.client?.full_name} · ${r.car.title}${r.car.plate ? ` · ${r.car.plate}` : ''}`),
        h('div', { class: 'row two' }, field('Куда приняли деньги', acc), field('Сумма', amount)),
        h('div', { class: 'hint' }, 'После оплаты заявка сама перейдёт дальше, и нужный сотрудник получит уведомление.'));
      return () => ({ account_id: Number(acc.value), amount: Number(amount.value) });
    }, async (d) => {
      const out = await api(`/repairs/${r.id}/pay`, 'POST', d);
      toast(`Оплата принята. Заявка: ${out.status_label}`);
      after?.();
      setTimeout(() => {
        dialog.replaceChildren(h('h2', {}, `Чек ${out.receipt.number}`), h('div', { class: 'pay-sum' }, h('div', { class: 'big' }, money(out.receipt.amount_tjs))),
          h('p', {}, `${out.receipt.client} · ${out.receipt.car}`), h('p', { class: 'muted' }, `Осталось оплатить по заявке: ${money(out.receipt.left)}`),
          h('div', { class: 'dialog-actions' }, h('button', { onclick: () => dialog.close() }, 'Готово'), h('button', { class: 'primary', onclick: () => printReceipt(out.receipt) }, 'Печать чека')));
        dialog.showModal();
      }, 50);
    }, 'Принять оплату');
  }

  /* ---------- Страница «Заявки» ---------- */
  let repairFilter = 'mine';
  async function renderRepairs() {
    const list = await api('/repairs');
    const search = h('input', { type: 'search', placeholder: 'Поиск: №, клиент, телефон, госномер', style: 'max-width:340px' });
    // Три простые вкладки; точный статус — в выпадающем списке, только если нужен.
    const chips = h('div', { class: 'list-tabs' });
    const body = h('div');
    const counts = (fn) => list.filter(fn).length;
    const isMine = (r) => ['admin', 'cashier'].includes(r.owner);
    const TABS = [
      ['mine', 'Нужно действие', isMine],
      ['active', 'В сервисе', (r) => !['issued', 'refused', 'closed'].includes(r.status)],
      ['all', 'Все', () => true],
    ];
    const statusSel = h('select', { 'aria-label': 'Статус', onchange: () => { repairFilter = statusSel.value || 'all'; draw(); } },
      h('option', { value: '' }, 'Любой статус'), meta.statuses.filter((x) => counts((r) => r.status === x.key)).map((x) => h('option', { value: x.key }, `${x.label} (${counts((r) => r.status === x.key)})`)));
    const draw = () => {
      statusSel.value = meta.statuses.some((x) => x.key === repairFilter) ? repairFilter : '';
      chips.replaceChildren(...TABS.map(([k, t, fn]) =>
        h('button', { type: 'button', class: `chip${repairFilter === k ? ' on' : ''}${k === 'mine' && counts(fn) ? ' hot' : ''}`, onclick: () => { repairFilter = k; draw(); } }, `${t} `, h('b', {}, counts(fn)))), statusSel);
      const fn = TABS.find(([k]) => k === repairFilter)?.[2] ?? (meta.statuses.some((x) => x.key === repairFilter) ? (r) => r.status === repairFilter : () => true);
      const q = search.value.trim().toLowerCase();
      const rows = list.filter(fn).filter((r) => !q || String(r.id) === q.replace('№', '') || r.client_name.toLowerCase().includes(q) || r.phone.replace(/\D/g, '').includes(q.replace(/\D/g, '') || '#')
        || (r.car.plate ?? '').toLowerCase().replace(/\s/g, '').includes(q.replace(/\s/g, '')) || r.car.title.toLowerCase().includes(q));
      body.replaceChildren(h('div', { class: 'card' }, rows.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, '№'), h('th', {}, 'Клиент'), h('th', {}, 'Машина'), h('th', {}, 'Мастер'), h('th', {}, 'Статус'), h('th', { class: 'num' }, 'Сумма'), h('th', { class: 'num' }, 'Оплачено'))),
        h('tbody', {}, rows.map((r) => h('tr', { class: `clickable${isMine(r) ? ' mine' : ''}`, onclick: () => openRepair(r.id, renderRepairs) },
          h('td', {}, h('b', {}, r.id), h('div', { class: 'muted' }, when(r.created_at))),
          h('td', {}, r.client_name, h('div', { class: 'muted' }, r.phone)),
          h('td', {}, r.car.title, ' ', plate(r.car)),
          h('td', {}, r.master_name || h('span', { class: 'muted' }, '—')),
          h('td', {}, badge(r.status), h('div', { class: `muted${late(r) ? ' late' : ''}` }, ago(r.status_at))),
          h('td', { class: 'num' }, r.total ? money(r.total) : '—', r.pending_total ? h('div', { class: 'muted' }, `+ ${money(r.pending_total)} ждёт`) : null),
          h('td', { class: 'num' }, r.paid ? money(r.paid) : '—', r.due ? h('div', { class: 'muted' }, `к оплате ${money(r.due)}`) : null)))))
        : h('div', { class: 'empty' }, repairFilter === 'mine' ? 'Сейчас от вас ничего не ждут.' : 'Заявок нет.')));
    };
    search.addEventListener('input', draw);
    view.replaceChildren(h('h1', {}, 'Заявки'), h('p', { class: 'sub-title' }, 'Каждая машина в сервисе. Жёлтым отмечены заявки, где нужно ваше действие: позвонить, принять оплату, выдать машину.'),
      h('div', { class: 'toolbar' }, h('button', { class: 'primary big', onclick: () => newRepair((r) => { renderRepairs(); openRepair(r.id, renderRepairs); }) }, '+ Новая заявка'), search),
      chips, body);
    draw();
  }

  /* ---------- Клиенты ---------- */
  const clientForm = (c, after, onCancel) => openForm(c ? 'Изменить клиента' : 'Новый клиент', (f) => {
    const v = (k, attrs = {}) => h('input', { value: c?.[k] ?? '', ...attrs });
    const el = { last_name: v('last_name', { required: true }), first_name: v('first_name', { required: true }), middle_name: v('middle_name'), birth_date: v('birth_date', { type: 'date' }),
      phone: v('phone', { required: true, type: 'tel' }), passport: v('passport'), passport_issued: v('passport_issued'), address: v('address') };
    const note = h('textarea', { rows: 2 }, c?.note ?? '');
    f.append(h('div', { class: 'row three' }, field('Фамилия', el.last_name), field('Имя', el.first_name), field('Отчество', el.middle_name)),
      h('div', { class: 'row three' }, field('Дата рождения', el.birth_date), field('Телефон', el.phone), field('Паспорт', el.passport)),
      field('Кем и когда выдан паспорт', el.passport_issued), field('Адрес', el.address), field('Заметка', note));
    return () => ({ ...Object.fromEntries(Object.entries(el).map(([k, x]) => [k, x.value])), note: note.value });
  }, async (d) => { const out = c ? await api(`/clients/${c.id}`, 'PUT', d) : await api('/clients', 'POST', d); toast('Сохранено'); after?.(out); }, 'Сохранить', onCancel);
  const carForm = (clientId, car, after, onCancel) => openForm(car ? 'Изменить машину' : 'Добавить машину', (f) => {
    const v = (k, attrs = {}) => h('input', { value: car?.[k] ?? '', ...attrs });
    const el = { brand: v('brand', { required: true }), model: v('model'), year: v('year', { type: 'number' }), vin: v('vin', { maxlength: 17, style: 'text-transform:uppercase' }),
      plate: v('plate', { style: 'text-transform:uppercase' }), tech_passport: v('tech_passport'), color: v('color') };
    f.append(h('div', { class: 'row three' }, field('Марка', el.brand), field('Модель', el.model), field('Год', el.year)),
      h('div', { class: 'row two' }, field('VIN-код', el.vin), field('Госномер', el.plate)), h('div', { class: 'row two' }, field('Техпаспорт', el.tech_passport), field('Цвет', el.color)));
    return () => Object.fromEntries(Object.entries(el).map(([k, x]) => [k, x.value]));
  }, async (d) => { if (car) await api(`/cars/${car.id}`, 'PUT', d); else await api(`/clients/${clientId}/cars`, 'POST', d); toast('Сохранено'); after?.(); }, 'Сохранить', onCancel);

  async function openClient(id, after) {
    const c = await api(`/clients/${id}`);
    const again = () => { after?.(); openClient(id, after); };
    dialog.classList.add('wide');
    dialog.replaceChildren(h('div', { class: 'r-head' }, h('h2', {}, c.full_name), h('span', { class: 'spacer' }), h('button', { class: 'link', onclick: () => dialog.close() }, '✕')),
      h('dl', { class: 'kv' }, [['Телефон', c.phone], ['Дата рождения', c.birth_date ? fmtDate(c.birth_date) : '—'], ['Паспорт', [c.passport, c.passport_issued].filter(Boolean).join(', ') || '—'],
        ['Адрес', c.address || '—'], ['Заметка', c.note || '—']].flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      h('div', { class: 'r-tools' }, h('button', { onclick: () => clientForm(c, again) }, 'Изменить данные'),
        h('button', { class: 'primary', onclick: () => newRepair((r) => openRepair(r.id, after), { client: c }) }, '+ Новая заявка'),
        h('button', { onclick: () => carForm(c.id, null, again) }, '+ Машина')),
      h('h3', {}, 'Машины'), h('div', { class: 'card' }, h('table', {}, h('tbody', {}, c.cars.map((x) => h('tr', {},
        h('td', {}, x.title, ' ', plate(x)), h('td', {}, x.vin || h('span', { class: 'muted' }, 'VIN не указан')), h('td', { class: 'actions' }, h('button', { class: 'link', onclick: () => carForm(c.id, x, again) }, 'Изменить'))))))),
      h('h3', {}, 'Заявки'), c.repairs.length ? h('div', { class: 'card' }, h('table', {}, h('tbody', {}, c.repairs.map((r) => h('tr', { class: 'clickable', onclick: () => openRepair(r.id, after) },
        h('td', {}, `№${r.id}`), h('td', {}, fmtDate(r.created_at.slice(0, 10))), h('td', {}, r.car.title), h('td', {}, badge(r.status)), h('td', { class: 'num' }, money(r.total))))))) : h('p', { class: 'muted' }, 'Заявок нет'));
    if (!dialog.open) dialog.showModal();
  }
  async function renderClients() {
    const search = h('input', { type: 'search', placeholder: 'Фамилия, телефон, VIN или госномер', style: 'max-width:340px' });
    const body = h('div');
    const draw = async () => {
      const list = await api(`/clients?q=${encodeURIComponent(search.value.trim())}`);
      body.replaceChildren(h('div', { class: 'card' }, list.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Клиент'), h('th', {}, 'Телефон'), h('th', {}, 'Машины'), h('th', { class: 'num' }, 'Заявок'), h('th', { class: 'num' }, 'Оплатил'))),
        h('tbody', {}, list.map((c) => h('tr', { class: 'clickable', onclick: () => openClient(c.id, draw) }, h('td', {}, h('b', {}, c.full_name)), h('td', {}, c.phone),
          h('td', {}, c.cars.map((x) => h('div', {}, x.title, ' ', plate(x)))), h('td', { class: 'num' }, c.repairs), h('td', { class: 'num' }, money(c.paid)))))) : h('div', { class: 'empty' }, 'Клиентов не найдено')));
    };
    let t; search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(draw, 250); });
    view.replaceChildren(h('h1', {}, 'Клиенты'), h('p', { class: 'sub-title' }, 'Данные из паспорта и техпаспорта, все машины и заявки клиента.'),
      h('div', { class: 'toolbar' }, h('button', { class: 'primary', onclick: () => clientForm(null, draw) }, '+ Клиент'), search), body);
    draw();
  }

  /* ---------- Касса: к оплате ---------- */
  async function renderTopay() {
    const [list, cash] = await Promise.all([api('/repairs?pay=1'), api('/cash')]);
    const queue = list.filter((r) => r.due > 0);
    const todays = cash.filter((e) => e.repair_id && e.kind === 'income' && e.entry_date === today());
    view.replaceChildren(h('h1', {}, 'К оплате'), h('p', { class: 'sub-title' }, 'Клиенты, которые сейчас должны заплатить. Нажмите «Принять оплату», сумма уже подставлена.'),
      queue.length ? h('div', { class: 'pay-grid' }, queue.map((r) => h('div', { class: 'pay-card' },
        h('div', { class: 'muted' }, `Заявка №${r.id} · ${r.category || label(r.status)}`),
        h('div', { class: 'pay-who' }, r.client_name), h('div', {}, r.car.title, ' ', plate(r.car)),
        h('div', { class: 'big' }, money(r.due)),
        h('button', { class: 'primary big', onclick: async () => payDialog(r, renderTopay) }, 'Принять оплату'))))
        : h('div', { class: 'card' }, h('div', { class: 'empty' }, 'Сейчас никто не ждёт оплаты.')),
      h('h3', {}, `Принято сегодня по заявкам: ${money(todays.reduce((t, e) => t + e.amount_tjs, 0))}`),
      todays.length ? h('div', { class: 'card' }, h('table', {}, h('tbody', {}, todays.map((e) => h('tr', {}, h('td', {}, e.number), h('td', {}, e.counterparty), h('td', {}, e.category),
        h('td', {}, e.account_name), h('td', { class: 'num' }, money(e.amount_tjs))))))) : null);
  }

  /* ---------- Экран мастера ---------- */
  async function renderMaster() {
    const list = await api('/repairs?mine=1');
    const todo = list.filter((r) => ['check', 'repair'].includes(r.status)).sort((a, b) => a.status_at.localeCompare(b.status_at));
    const waiting = list.filter((r) => !['check', 'repair'].includes(r.status));
    const WAIT = { review: 'Администратор звонит клиенту', prepay: 'Ждём предоплату', parts: 'Ждём ответ клиента по запчасти', extra_pay: 'Ждём доплату за запчасть', done: 'Сдана, ждём клиента', final_pay: 'Сдана, клиент оплачивает', closed: 'Сдана' };
    const card = (r) => h('div', { class: `m-card s-${r.status}` },
      h('div', { class: 'm-top' }, h('div', { class: 'm-car' }, r.car.title), plate(r.car)),
      r.car.vin ? h('div', { class: 'muted' }, `VIN ${r.car.vin}`) : null,
      h('div', { class: 'm-what' }, r.status === 'check' ? 'Осмотреть: ' : 'Ремонт: ', h('b', {}, r.status === 'check' ? r.complaint : (r.diagnosis || r.complaint))),
      r.status === 'repair' ? h('ul', { class: 'm-items' }, r.items.filter((i) => i.stage !== 'parts_pending').map((i) => h('li', {}, i.name))) : null,
      h('div', { class: 'muted' }, `${r.status === 'check' ? 'Ждёт осмотра' : 'В ремонте'} ${ago(r.status_at)}`),
      r.status === 'check' ? h('button', { class: 'primary huge', onclick: () => masterDiagnosis(r) }, 'Написать осмотр и цену')
        : h('div', { class: 'm-btns' }, h('button', { class: 'primary huge', onclick: () => masterFinish(r) }, '✓ Готово'),
          h('button', { class: 'huge', onclick: () => masterParts(r) }, 'Нужна запчасть')));
    view.replaceChildren(h('div', { class: 'm-head' }, h('div', {}, h('h1', {}, 'Мои машины'), h('div', { class: 'muted' }, me.full_name)),
      h('button', { onclick: () => renderMaster() }, 'Обновить')),
      todo.length ? h('div', { class: 'm-list' }, todo.map(card)) : h('div', { class: 'm-empty' }, 'Сейчас машин для вас нет. Когда администратор отправит машину, телефон пискнет.'),
      waiting.length ? h('details', { class: 'm-wait' }, h('summary', {}, `Ждут клиента (${waiting.length})`), h('ul', {}, waiting.map((r) => h('li', {}, h('b', {}, r.car.title), ' ', plate(r.car), ` — ${WAIT[r.status] ?? r.status_label}`)))) : null);
  }
  const masterSend = async (r, body) => { await api(`/repairs/${r.id}/action`, 'POST', body); toast('Отправлено администратору'); renderMaster(); };
  function masterDiagnosis(r) {
    let ed; const d = h('textarea', { rows: 3, required: true, placeholder: 'Например: изношены передние колодки, люфт стойки стабилизатора' });
    openForm(`Осмотр: ${r.car.title} ${r.car.plate ?? ''}`, (f) => {
      dialog.classList.add('wide', 'master-dlg');
      ed = itemsEditor([], { big: true });
      f.append(h('p', { class: 'muted' }, `Жалоба: ${r.complaint}`), field('Что нашли', d), h('label', {}, 'Что нужно сделать и сколько стоит'), ed.el);
      return () => ({ action: 'submit_diagnosis', diagnosis: d.value, items: ed.read() });
    }, (b) => masterSend(r, b), 'Отправить администратору');
  }
  function masterParts(r) {
    let ed; const n = h('textarea', { rows: 2, placeholder: 'Почему нужна (необязательно)' });
    openForm(`Нужна запчасть: ${r.car.title}`, (f) => {
      dialog.classList.add('wide', 'master-dlg');
      ed = itemsEditor([{ kind: 'part' }], { kinds: ['part', 'work'], big: true });
      f.append(h('label', {}, 'Какая запчасть и сколько стоит'), ed.el, field('Комментарий', n), h('div', { class: 'hint' }, 'Администратор позвонит клиенту. Пока ждём, машину можно оставить.'));
      return () => ({ action: 'request_parts', note: n.value, items: ed.read() });
    }, (b) => masterSend(r, b), 'Отправить администратору');
  }
  const masterFinish = (r) => confirmDialog(`${r.car.title} ${r.car.plate ?? ''}: ремонт закончен?`, () => masterSend(r, { action: 'finish' }), 'Да, готово');

  /* ---------- SMS журнал ---------- */
  async function renderSms() {
    const list = await api('/sms');
    const ST = { sent: 'Отправлено', failed: 'Ошибка', not_configured: 'Не отправлено' };
    view.replaceChildren(h('h1', {}, 'SMS'), h('p', { class: 'sub-title' }, 'Все SMS клиентам. Отправить SMS можно из карточки заявки.'),
      h('div', { class: 'card' }, list.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Когда'), h('th', {}, 'Телефон'), h('th', {}, 'Текст'), h('th', {}, 'Статус'), h('th', {}, 'Кто'))),
        h('tbody', {}, list.map((s) => h('tr', { class: s.repair_id ? 'clickable' : '', onclick: () => s.repair_id && openRepair(s.repair_id) },
          h('td', {}, when(s.at)), h('td', {}, `+${s.phone}`), h('td', {}, s.text), h('td', {}, h('span', { class: `badge sms-${s.status}`, title: s.error }, ST[s.status] ?? s.status)), h('td', {}, s.user_name)))))
        : h('div', { class: 'empty' }, 'SMS ещё не отправляли')));
  }

  /* ---------- Пользователи ---------- */
  const SEC_SHORT = { dashboard: 'Дашборд', repairs: 'Заявки', clients: 'Клиенты', sms: 'SMS', master: 'Мастер', topay: 'Приём оплаты', cash: 'Касса', reports: 'Бухгалтерия', staff: 'Сотрудники', access: 'Доступ'};
  async function renderUsers() {
    const list = await api('/users');
    const edit = (u) => openForm(u ? 'Изменить доступ' : 'Новый пользователь', (f) => {
      const name = h('input', { required: true, value: u?.full_name ?? '' });
      const login = h('input', { required: true, value: u?.login ?? '', autocomplete: 'off', placeholder: 'латиницей, например bahtiyor' });
      const pass = h('input', { type: 'text', autocomplete: 'new-password', required: !u, placeholder: u ? 'Оставьте пустым, чтобы не менять' : 'Не короче 4 символов' });
      const role = h('select', {}, meta.roles.filter((r) => r.key !== 'director' || me.role === 'director' || u?.role === 'director').map((r) => h('option', { value: r.key, selected: (u?.role ?? 'master') === r.key }, r.label)));
      // Галочки разделов: главный админ сам решает, что видит каждый сотрудник.
      let chosen = new Set(u?.sections ?? meta.role_sections[role.value] ?? []);
      const box = h('div', { class: 'sec-checks' });
      const drawBox = () => {
        const full = role.value === 'director';
        box.replaceChildren(...(full ? [h('div', { class: 'hint' }, 'Главный админ видит всё и раздаёт доступы.')] : meta.sections.map((sct) => {
          const cb = h('input', { type: 'checkbox', checked: chosen.has(sct.key), onchange: () => { if (cb.checked) chosen.add(sct.key); else chosen.delete(sct.key); } });
          return h('label', { class: 'check' }, cb, ' ', sct.label);
        })));
      };
      role.addEventListener('change', () => { chosen = new Set(meta.role_sections[role.value] ?? []); drawBox(); });
      drawBox();
      const phone = h('input', { value: u?.phone ?? '' });
      const active = h('input', { type: 'checkbox', checked: u ? !!u.active : true });
      f.append(field('Имя', name), h('div', { class: 'row two' }, field('Должность', role), field('Телефон', phone)), h('div', { class: 'row two' }, field('Логин', login), field('Пароль', pass)),
        h('label', { class: 'check' }, active, ' Может входить в CRM'),
        h('h3', { class: 'sec' }, 'Какие разделы видит'), box,
        h('div', { class: 'hint' }, 'Должность отмечает разделы по умолчанию, дальше меняйте галочки как нужно. Мастер в любом случае не видит данные клиента.'));
      return () => ({ full_name: name.value, login: login.value, password: pass.value, role: role.value, phone: phone.value, active: active.checked, sections: [...chosen] });
    }, async (d) => { if (u) await api(`/users/${u.id}`, 'PUT', d); else await api('/users', 'POST', d); toast('Сохранено'); await loadMeta(); renderUsers(); });
    view.replaceChildren(h('h1', {}, 'Доступ в CRM'), h('p', { class: 'sub-title' }, 'Логины сотрудников и какие разделы CRM открыты каждому.'),
      h('div', { class: 'toolbar' }, h('button', { class: 'primary', onclick: () => edit(null) }, '+ Пользователь')),
      h('div', { class: 'card' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Имя'), h('th', {}, 'Должность'), h('th', {}, 'Разделы'), h('th', {}, 'Логин'), h('th', {}, 'Телефон'), h('th', {}, ''))),
        h('tbody', {}, list.map((u) => h('tr', { class: `clickable${u.active ? '' : ' off'}`, onclick: () => edit(u) }, h('td', {}, h('b', {}, u.full_name)), h('td', {}, u.role_label), h('td', { class: 'muted' }, u.role === 'director' ? 'все' : u.sections.map((k) => SEC_SHORT[k] ?? k).join(', ')), h('td', {}, u.login), h('td', {}, u.phone),
          h('td', {}, u.active ? '' : h('span', { class: 'badge' }, 'отключён'))))))));
  }

  /* ---------- Настройки ---------- */
  async function renderSettings() {
    const s = await api('/settings');
    const inp = (v, attrs = {}) => h('input', { value: v ?? '', ...attrs });
    const ta = (v, rows = 3) => h('textarea', { rows }, v ?? '');
    const el = { company_name: inp(s.company_name), company_details: ta(s.company_details), warranty: inp(s.warranty), prepay_percent: inp(s.prepay_percent, { type: 'number', min: 0, max: 100 }),
      contract_template: ta(s.contract_template, 18), sms_mode: h('select', {}, h('option', { value: 'off', selected: s.sms_mode !== 'http' }, 'Выключено (SMS только в журнал)'), h('option', { value: 'http', selected: s.sms_mode === 'http' }, 'Отправлять через шлюз')),
      sms_method: h('select', {}, ['GET', 'POST'].map((m) => h('option', { value: m, selected: s.sms_method === m }, m))), sms_url: inp(s.sms_url, { placeholder: 'https://шлюз/send?login=...&phone={phone}&text={text}' }), sms_body: ta(s.sms_body, 2) };
    const tpls = Object.fromEntries(Object.entries(s.sms_templates).map(([k, v]) => [k, ta(v, 2)]));
    const err = h('div', { class: 'error' });
    const save = async () => {
      err.textContent = '';
      try {
        await api('/settings', 'PUT', { ...Object.fromEntries(Object.entries(el).map(([k, x]) => [k, x.value])), sms_templates: Object.fromEntries(Object.entries(tpls).map(([k, x]) => [k, x.value])) });
        await loadMeta(); toast('Настройки сохранены');
      } catch (e) { err.textContent = e.message; }
    };
    view.replaceChildren(h('h1', {}, 'Настройки'), h('p', { class: 'sub-title' }, 'Реквизиты для договора и чека, шаблоны договора и SMS.'),
      h('div', { class: 'settings' },
        h('section', { class: 'panel' }, h('h3', {}, 'Компания'), field('Название', el.company_name), field('Реквизиты (адрес, ИНН, телефон, банк)', el.company_details),
          h('div', { class: 'row two' }, field('Предоплата по умолчанию, %', el.prepay_percent), field('Гарантия', el.warranty))),
        h('section', { class: 'panel' }, h('h3', {}, 'Договор'), h('div', { class: 'hint' }, 'Подставляются: {номер} {дата} {компания} {клиент} {дата_рождения} {паспорт} {телефон} {авто} {vin} {госномер} {техпаспорт} {пробег} {работы} {сумма} {предоплата} {гарантия} {администратор} {реквизиты}'),
          el.contract_template),
        h('section', { class: 'panel' }, h('h3', {}, 'SMS'), field('Режим', el.sms_mode), h('div', { class: 'row two' }, field('Метод', el.sms_method), field('Адрес шлюза', el.sms_url)),
          field('Тело запроса для POST (необязательно)', el.sms_body),
          h('div', { class: 'hint' }, 'В адресе и теле {phone} заменяется номером (992...), {text} текстом. Логин и ключ шлюза впишите прямо в адрес. Шаблоны: {компания} {номер} {авто} {госномер} {сумма} {предоплата} {доплата} {остаток} {клиент}'),
          Object.entries(tpls).map(([k, x]) => field(SMS_NAMES[k] ?? k, x)))),
      err, h('div', { class: 'toolbar' }, h('button', { class: 'primary', onclick: save }, 'Сохранить настройки')));
  }

  /* ---------- Дашборд директора и работа мастеров ---------- */
  async function renderDashboard() {
    const [list, accounts] = await Promise.all([api('/repairs'), api('/accounts')]);
    const month = today().slice(0, 7);
    const live = list.filter((r) => !['issued', 'refused', 'closed'].includes(r.status));
    const closedM = list.filter((r) => r.closed_at?.slice(0, 7) === month && ['closed', 'issued'].includes(r.status));
    const refusedM = list.filter((r) => r.closed_at?.slice(0, 7) === month && r.status === 'refused');
    const dueNow = list.reduce((t, r) => t + r.due, 0);
    const cashNow = accounts.reduce((t, a) => t + (a.value ?? a.balance_tjs ?? 0), 0);
    const tile = (t, v, sub, href) => h('a', { class: 'tile', href }, h('div', { class: 'tile-label' }, t), h('div', { class: 'tile-value' }, v), sub ? h('div', { class: 'tile-sub' }, sub) : null);
    const flow = meta.statuses.filter((s) => !['issued', 'refused'].includes(s.key));
    const max = Math.max(1, ...flow.map((s) => list.filter((r) => r.status === s.key).length));
    const stuck = live.filter(late).sort((a, b) => a.status_at.localeCompare(b.status_at)).slice(0, 8);
    view.replaceChildren(h('h1', {}, 'Дашборд'), h('p', { class: 'sub-title' }, `${meta.company_name}: сервис и деньги на сегодня`),
      h('div', { class: 'tiles' },
        tile('Машин в сервисе', live.length, `${list.filter((r) => r.owner === 'admin').length} ждут администратора`, '#/repairs'),
        tile('Ждут оплаты в кассе', money(dueNow), `${list.filter((r) => r.due > 0).length} клиентов`, '#/topay'),
        tile('Выручка за месяц', money(closedM.reduce((t, r) => t + r.total, 0)), `${closedM.length} машин сделано`, '#/pnl'),
        tile('Отказы за месяц', refusedM.length, refusedM.length ? 'причины в заявках' : 'отказов нет', '#/repairs'),
        tile('Деньги на счетах', money(cashNow), 'касса и банки', '#/accounts')),
      h('div', { class: 'dash-cols' },
        h('section', { class: 'panel' }, h('h3', {}, 'Где сейчас машины'), flow.map((s) => {
          const n = list.filter((r) => r.status === s.key).length;
          return h('div', { class: 'flow-row' }, h('span', {}, s.label), h('span', { class: 'flow-bar' }, h('i', { class: `rs-${s.key}`, style: `width:${(n / max) * 100}%` })), h('b', {}, n));
        })),
        h('section', { class: 'panel' }, h('h3', {}, 'Застряли дольше 3 часов'), stuck.length ? h('ul', { class: 'dash-list' }, stuck.map((r) => h('li', { class: 'clickable', onclick: () => openRepair(r.id, renderDashboard) },
          h('b', {}, `№${r.id} `), `${r.car.title} `, plate(r.car), ' ', badge(r.status), h('span', { class: 'muted late' }, ` ${ago(r.status_at)}`)))) : h('div', { class: 'hint' }, 'Всё движется.'))));
  }
  async function renderMasters() {
    const list = await api('/repairs');
    const month = today().slice(0, 7);
    const rows = meta.masters.map((m) => {
      const mine = list.filter((r) => r.master_id === m.id);
      const doneM = mine.filter((r) => ['closed', 'issued'].includes(r.status) && r.closed_at?.slice(0, 7) === month);
      return { m, now: mine.filter((r) => ['check', 'repair'].includes(r.status)).length, done: doneM.length, sum: doneM.reduce((t, r) => t + r.total, 0) };
    });
    view.replaceChildren(h('h1', {}, 'Работа мастеров'), h('p', { class: 'sub-title' }, 'Сколько машин у каждого мастера сейчас и сколько сделано за месяц (по завершённым заявкам).'),
      h('div', { class: 'card' }, rows.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Мастер'), h('th', { class: 'num' }, 'Сейчас в работе'), h('th', { class: 'num' }, 'Сделано за месяц'), h('th', { class: 'num' }, 'На сумму'))),
        h('tbody', {}, rows.map((x) => h('tr', {}, h('td', {}, h('b', {}, x.m.full_name)), h('td', { class: 'num' }, x.now), h('td', { class: 'num' }, x.done), h('td', { class: 'num' }, money(x.sum))))))
        : h('div', { class: 'empty' }, 'Мастеров пока нет. Добавьте их в разделе «Доступ в CRM».')));
  }

  /* ---------- Вход ---------- */
  function renderLogin(state, onDone) {
    const setup = state.setup_needed;
    const name = h('input', { required: true, autocomplete: 'name' });
    const login = h('input', { required: true, autocomplete: 'username', autocapitalize: 'off' });
    const pass = h('input', { required: true, type: 'password', autocomplete: setup ? 'new-password' : 'current-password' });
    const err = h('div', { class: 'error' });
    const form = h('form', { class: 'login-card' }, h('div', { class: 'login-brand' }, state.company || 'EcoCars', h('small', {}, 'CRM автосервиса')),
      setup ? h('p', { class: 'hint' }, 'Первый запуск. Создайте учётную запись директора: он добавит остальных сотрудников.') : null,
      setup ? field('Ваше имя', name) : null, field('Логин', login), field('Пароль', pass), err,
      h('button', { class: 'primary big', type: 'submit' }, setup ? 'Создать и войти' : 'Войти'));
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); err.textContent = '';
      try {
        const out = setup ? await api('/auth/setup', 'POST', { full_name: name.value, login: login.value, password: pass.value })
          : await api('/auth/login', 'POST', { login: login.value, password: pass.value });
        onDone(out.user);
      } catch (ex) { err.textContent = ex.message; }
    });
    document.body.classList.add('login-mode');
    view.replaceChildren(form);
    (setup ? name : login).focus();
  }
  function changePassword() {
    openForm('Сменить пароль', (f) => {
      const o = h('input', { type: 'password', required: true, autocomplete: 'current-password' });
      const n = h('input', { type: 'password', required: true, autocomplete: 'new-password' });
      f.append(field('Старый пароль', o), field('Новый пароль', n));
      return () => ({ old_password: o.value, password: n.value });
    }, async (d) => { await api('/auth/password', 'PUT', d); toast('Пароль изменён'); });
  }

  return {
    loadMeta, setUser, pollTasks, renderLogin, changePassword, openRepair,
    pages: { repairs: renderRepairs, clients: renderClients, topay: renderTopay, master: renderMaster, sms: renderSms, users: renderUsers, settings: renderSettings, dashboard: renderDashboard, masters: renderMasters },
  };
}
