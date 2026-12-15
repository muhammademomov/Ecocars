// Раздел автосервиса EcoCars: заявки, клиенты, экран мастера, касса «К оплате», договор с подписью, SMS, пользователи.
export function initService(ui) {
  const { h, api, toast, openForm, field, confirmDialog, money, fmt, fmtDate, today, view, dialog } = ui;
  let meta = { statuses: [], old_statuses: {}, masters: [], prepay_percent: 20, sms_templates: {} };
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
  const label = (k) => meta.statuses.find((s) => s.key === k)?.label ?? meta.old_statuses?.[k] ?? k;
  const badge = (k) => h('span', { class: `badge rs rs-${k}` }, label(k));
  // «застряла»: любая незакрытая заявка, которая дольше 3 часов в одном статусе (считает сервер)
  const late = (r) => !!r.late;
  const has = (k) => !!me?.sections?.includes(k);
  const isOffice = () => has('repairs');
  const canPay = () => has('topay');
  const plate = (car) => (car.plate ? h('span', { class: 'plate' }, car.plate) : null);
  const NEXT = {
    new: 'Выберите мастера и отправьте машину на диагностику.',
    check: 'Диагностика: мастер осматривает машину. Как только он напишет осмотр и цену, заявка вернётся к вам.',
    review: 'Запрос: позвоните клиенту, скажите диагноз, цену и предоплату. Подпишите договор и нажмите «Договорились».',
    wait: 'Договорились. Ждём предоплату: клиент вносит её в кассе (ПКО «Предоплата за ремонт» с номером заявки), и машина сама уйдёт мастеру в ремонт.',
    repair: 'Машина в ремонте у мастера.',
    parts: 'Мастеру нужна запчасть. Позвоните клиенту: запчасть покупает сервис (с доплатой) или клиент привезёт сам.',
    done: 'Ремонт готов. Позвоните клиенту (или отправьте SMS). Клиент оплачивает остаток в кассе и забирает машину.',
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
  // Количество не меньше 1. Итог в окне считается так же, как на сервере: что видно, то и сохранится.
  // withCost — колонка «Закупка» для запчастей (её видит администратор, по ней считается себестоимость).
  function itemsEditor(list = [], { kinds = ['work', 'part'], big = false, withCost = false } = {}) {
    const rows = h('div', { class: `items-ed${big ? ' big' : ''}` });
    const totalEl = h('div', { class: 'items-total' });
    const cents = (x) => Math.round(x * 100) / 100;
    const recalc = () => {
      let bad = false;
      const t = [...rows.children].reduce((s, r) => {
        const q = r.querySelector('.q'); const n = Number(q.value);
        const wrong = q.value === '' || !(n >= 1);
        q.classList.toggle('invalid', wrong); bad ||= wrong && r.querySelector('.n').value.trim() !== '';
        return s + (wrong ? 0 : cents(n * (Number(r.querySelector('.p').value) || 0)));
      }, 0);
      totalEl.textContent = `Итого: ${money(t)}${bad ? ' · количество должно быть не меньше 1' : ''}`;
      totalEl.classList.toggle('error', bad);
    };
    const add = (it = {}) => {
      const kind = h('select', { class: 'k', 'aria-label': 'Тип' }, kinds.map((k) => h('option', { value: k, selected: (it.kind ?? kinds[0]) === k }, k === 'work' ? 'Работа' : 'Запчасть')));
      const cost = withCost ? h('input', { class: 'c', type: 'number', min: 0, step: 'any', placeholder: 'Закупка', value: it.cost || '', 'aria-label': 'Закупочная цена', title: 'Закупочная цена запчасти (для себестоимости)' }) : null;
      const row = h('div', { class: `item-row${withCost ? ' with-cost' : ''}`, 'data-id': it.id ?? '' },
        kind,
        h('input', { class: 'n', placeholder: 'Что сделать или какая деталь', value: it.name ?? '', 'aria-label': 'Название' }),
        h('input', { class: 'q', type: 'number', min: 1, step: 'any', required: true, value: it.quantity ?? 1, 'aria-label': 'Количество', title: 'Количество (не меньше 1)' }),
        h('input', { class: 'p', type: 'number', min: 0, step: 'any', placeholder: 'Цена', value: it.price ?? '', 'aria-label': 'Цена' }),
        cost,
        h('button', { type: 'button', class: 'link danger', title: 'Убрать строку', onclick: () => { row.remove(); recalc(); } }, '✕'));
      const syncCost = () => { if (cost) cost.style.visibility = kind.value === 'part' ? '' : 'hidden'; };
      kind.addEventListener('change', syncCost); syncCost();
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
      quantity: r.querySelector('.q').value === '' ? '' : Number(r.querySelector('.q').value), price: r.querySelector('.p').value === '' ? '' : Number(r.querySelector('.p').value),
      ...(withCost ? { cost: Number(r.querySelector('.c').value) || 0 } : {}) })).filter((i) => i.name);
    return { el, read };
  }
  const itemsTable = (items, { pendingNote = true } = {}) => h('div', { class: 'card' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Работа / запчасть'), h('th', {}, 'Тип'), h('th', { class: 'num' }, 'Кол-во'), h('th', { class: 'num' }, 'Цена'), h('th', { class: 'num' }, 'Сумма'))),
    h('tbody', {}, items.length ? items.map((i) => h('tr', { class: i.stage === 'parts_pending' ? 'pending' : '' },
      h('td', {}, i.name, i.stage === 'parts_pending' && pendingNote ? h('div', { class: 'muted' }, 'ждёт согласия клиента') : null),
      h('td', {}, i.kind === 'part' ? 'Запчасть' : 'Работа'), h('td', { class: 'num' }, fmt(i.quantity)), h('td', { class: 'num' }, money(i.price)), h('td', { class: 'num' }, money(i.sum))))
      : h('tr', {}, h('td', { colspan: 5, class: 'muted' }, 'Мастер ещё не написал накладную')))));

  /* ---------- Печать ---------- */
  // Печать через скрытый фрейм: без нового окна и без блокировки страницы. Вызывается только кнопкой «Печать».
  function printPage(title, bodyHtml) {
    document.querySelector('iframe.print-frame')?.remove();
    const fr = h('iframe', { class: 'print-frame', title, style: 'position:fixed;right:0;bottom:0;width:0;height:0;border:0' });
    document.body.append(fr);
    const d = fr.contentDocument;
    d.open();
    d.write(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
      body{font:14px/1.5 system-ui,sans-serif;color:#111;max-width:760px;margin:24px auto;padding:0 16px}
      pre{white-space:pre-wrap;font:inherit}.head{display:flex;justify-content:space-between;gap:20px;border-bottom:2px solid #111;padding-bottom:10px;margin-bottom:16px}
      .head b{font-size:20px}.sig{margin-top:24px;display:flex;gap:40px;align-items:flex-end}.sig img{height:90px;border-bottom:1px solid #111}
      table{width:100%;border-collapse:collapse;margin:10px 0}td,th{border:1px solid #999;padding:5px 8px;text-align:left}td.n{text-align:right;white-space:nowrap}
      .tot{font-size:18px;font-weight:700;margin-top:8px}</style></head><body>${bodyHtml}</body></html>`);
    d.close();
    setTimeout(() => { try { fr.contentWindow.focus(); fr.contentWindow.print(); } catch { toast('Не удалось открыть печать'); } }, 200);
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
        c.missing?.length ? h('div', { class: 'warn-box' }, `В реквизитах компании не заполнено: ${c.missing.join(', ')}. Заполните их в «Настройках», иначе в договоре будет прочерк.`) : null,
        h('pre', { class: 'contract' }, c.draft),
        h('label', {}, 'Подпись клиента'), pad.el, err,
        h('div', { class: 'dialog-actions' }, h('button', { onclick: () => (back ? back() : dialog.close()) }, back ? 'Назад' : 'Закрыть'),
          h('button', { class: 'primary', onclick: async (ev) => {
            if (pad.isEmpty()) { err.textContent = 'Клиент ещё не расписался'; return; }
            if (ev.currentTarget.disabled) return;
            const b = ev.currentTarget; b.disabled = true; b.classList.add('busy');
            try {
              await api(`/repairs/${r.id}/contract`, 'POST', { signature: pad.data() });
              toast('Договор подписан');
              if (back) back(); else { dialog.close(); after?.(); }
            } catch (e) { err.textContent = e.message; b.disabled = false; b.classList.remove('busy'); }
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

  /* ---------- Телефон с маской +992 XX XXX XX XX ---------- */
  const maskPhone = (v) => {
    let d = String(v ?? '').replace(/\D/g, '');
    if (d.startsWith('992')) d = d.slice(3);
    d = d.slice(0, 9);
    const p = [d.slice(0, 2), d.slice(2, 5), d.slice(5, 7), d.slice(7, 9)].filter(Boolean);
    return `+992 ${p.join(' ')}`.trimEnd();
  };
  function phoneInput(value = '', attrs = {}) {
    const el = h('input', { type: 'tel', inputmode: 'numeric', placeholder: '+992 93 123 45 67', pattern: '\\+992 \\d{2} \\d{3} \\d{2} \\d{2}',
      title: '+992 и 9 цифр', value: value ? maskPhone(value) : '', ...attrs });
    el.addEventListener('focus', () => { if (!el.value) el.value = '+992 '; });
    el.addEventListener('input', () => { el.value = maskPhone(el.value); });
    el.addEventListener('blur', () => { if (el.value.trim() === '+992') el.value = ''; });
    return el;
  }
  // Сервер нашёл похожего клиента (тот же телефон, VIN или госномер): показываем его и даём выбрать.
  function duplicateChoice(err, { onPick, onForce, onBack }) {
    const matches = err.extra?.matches ?? [];
    dialog.replaceChildren(h('h2', {}, 'Такой клиент уже есть'),
      h('p', {}, 'Совпадают данные с клиентом в базе. Выберите его, чтобы не создавать дубль.'),
      h('div', { class: 'dup-list' }, matches.map((m) => h('button', { type: 'button', onclick: () => onPick(m) },
        h('b', {}, m.full_name), ` · ${m.phone} · совпадает: ${m.why.join(', ')}`,
        m.cars.length ? h('div', { class: 'muted' }, m.cars.map((c) => `${c.title} ${c.plate}`).join(', ')) : null))),
      h('div', { class: 'dialog-actions' }, h('button', { onclick: onBack }, 'Назад'), h('button', { class: 'primary', onclick: onForce }, 'Нет, это другой человек')));
    if (!dialog.open) dialog.showModal();
  }

  /* ---------- Новая заявка ---------- */
  // Заявка создаётся в статусе «Новый», без мастера: мастера назначают кнопкой «Отправить на диагностику».
  // Паспорт обязателен: серия и номер, кем и когда выдан.
  async function newRepair(after, preset = {}) {
    let chosen = preset.client ?? null;
    let draft = preset.draft ?? null;
    openForm('Новая заявка', (form) => {
      dialog.classList.add('wide');
      const search = h('input', { placeholder: 'Телефон, фамилия, VIN или госномер', type: 'search' });
      const found = h('div', { class: 'found' });
      const clientBox = h('div');
      const carBox = h('div');
      const v = (attrs, k, src) => h('input', { ...attrs, value: src?.[k] ?? '' });
      const dc = draft?.client; const dcar = draft?.car;
      const cf = { last_name: v({ required: true }, 'last_name', dc), first_name: v({ required: true }, 'first_name', dc), middle_name: v({}, 'middle_name', dc), birth_date: v({ type: 'date' }, 'birth_date', dc),
        phone: phoneInput(dc?.phone ?? '', { required: true }), passport: v({ placeholder: 'Серия и номер', required: true }, 'passport', dc), passport_issued: v({ placeholder: 'Кем и когда выдан', required: true }, 'passport_issued', dc),
        note: v({ placeholder: 'Например: просит звонить после 18:00' }, 'note', dc) };
      const pass = { passport: h('input', { placeholder: 'Серия и номер', required: true }), passport_issued: h('input', { placeholder: 'Кем и когда выдан', required: true }) };
      const carF = { brand: v({ required: true, placeholder: 'BYD, Zeekr, Tesla...' }, 'brand', dcar), model: v({}, 'model', dcar), year: v({ type: 'number', min: 1980, max: 2100 }, 'year', dcar),
        vin: v({ maxlength: 17, placeholder: '17 знаков', style: 'text-transform:uppercase' }, 'vin', dcar), plate: v({ placeholder: '0000 AA 01', style: 'text-transform:uppercase' }, 'plate', dcar), tech_passport: v({ placeholder: 'Номер техпаспорта' }, 'tech_passport', dcar) };
      const carSel = h('select');
      const drawClient = () => {
        if (chosen) {
          const needPass = !chosen.passport || !chosen.passport_issued;
          pass.passport.value = chosen.passport ?? ''; pass.passport_issued.value = chosen.passport_issued ?? '';
          pass.passport.required = needPass; pass.passport_issued.required = needPass;
          clientBox.replaceChildren(h('div', { class: 'chosen' }, h('b', {}, chosen.full_name), ` · ${chosen.phone}`, chosen.birth_date ? ` · ${fmtDate(chosen.birth_date)}` : '',
            h('button', { type: 'button', class: 'link', onclick: () => { chosen = null; drawClient(); } }, 'другой клиент')),
            chosen.note ? h('div', { class: 'note-box' }, h('b', {}, 'Заметка о клиенте: '), chosen.note) : null,
            needPass ? h('div', {}, h('div', { class: 'warn-box' }, 'У клиента не заполнен паспорт: без него заявку не создать.'),
              h('div', { class: 'row two' }, field('Паспорт: серия и номер', pass.passport), field('Кем и когда выдан', pass.passport_issued))) : null);
          carSel.replaceChildren(...chosen.cars.map((c) => h('option', { value: c.id }, `${c.title}${c.plate ? ` · ${c.plate}` : ''}${c.vin ? ` · ${c.vin}` : ''}`)), h('option', { value: '' }, '+ Другая машина'));
          carBox.replaceChildren(field('Машина', carSel), newCarFields);
          const toggle = () => { newCarFields.style.display = carSel.value ? 'none' : ''; carF.brand.required = !carSel.value; };
          carSel.onchange = toggle; toggle();
          Object.values(cf).forEach((x) => { x.required = false; });
        } else {
          cf.last_name.required = cf.first_name.required = cf.phone.required = cf.passport.required = cf.passport_issued.required = true;
          clientBox.replaceChildren(h('h3', { class: 'sec' }, 'Клиент (из паспорта)'),
            h('div', { class: 'row three' }, field('Фамилия', cf.last_name), field('Имя', cf.first_name), field('Отчество', cf.middle_name)),
            h('div', { class: 'row three' }, field('Дата рождения', cf.birth_date), field('Телефон', cf.phone), field('Паспорт: серия и номер', cf.passport)),
            field('Кем и когда выдан паспорт', cf.passport_issued), field('Заметка о клиенте', cf.note));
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
          found.replaceChildren(...(list.length ? list.slice(0, 6).map((c) => h('button', { type: 'button', class: 'found-item', onclick: () => { chosen = c; found.replaceChildren(); search.value = ''; drawClient(); } },
            h('b', {}, c.full_name), ` · ${c.phone}`, c.cars.length ? h('div', { class: 'muted' }, c.cars.map((x) => `${x.title} ${x.plate}`).join(', ')) : null))
            : [h('div', { class: 'hint' }, 'Не нашли. Заполните нового клиента ниже.')]));
        }, 250);
      });
      const complaint = h('textarea', { rows: 2, required: true, placeholder: 'Со слов клиента: что случилось' }, draft?.complaint ?? '');
      const mileage = h('input', { type: 'number', min: 0, placeholder: 'км', value: draft?.mileage ?? '' });
      form.append(field('Найти клиента, который уже был', search), found, clientBox, carBox,
        h('h3', { class: 'sec' }, 'Заявка'), field('Жалоба клиента', complaint), field('Пробег', mileage),
        h('div', { class: 'hint' }, 'Заявка появится в статусе «Новый». Мастера вы выберете кнопкой «Отправить на диагностику».'));
      drawClient();
      return () => {
        const body = { complaint: complaint.value, mileage: mileage.value };
        if (chosen) { body.client_id = chosen.id; if (carSel.value) body.car_id = Number(carSel.value); body.passport = { passport: pass.passport.value, passport_issued: pass.passport_issued.value }; }
        else body.client = Object.fromEntries(Object.entries(cf).map(([k, el]) => [k, el.value]));
        if (!body.car_id) body.car = Object.fromEntries(Object.entries(carF).map(([k, el]) => [k, el.value]));
        draft = body;
        return body;
      };
    }, async (body) => {
      let r;
      try { r = await api('/repairs', 'POST', body); } catch (err) {
        if (err.code !== 'duplicate') throw err;
        const again = (extra) => newRepair(after, { client: chosen, draft: { ...body, ...extra } });
        duplicateChoice(err, {
          onBack: () => newRepair(after, { client: chosen, draft: body }),
          onPick: async (m) => newRepair(after, { client: await api(`/clients/${m.id}`), draft: body }),
          onForce: async () => {
            try { const out = await api('/repairs', 'POST', { ...body, force_new: true }); dialog.close(); toast(`Заявка №${out.id} создана`); after?.(out); } catch (e2) { toast(e2.message); again(); }
          },
        });
        return;
      }
      toast(`Заявка №${r.id} создана`);
      after?.(r);
    }, 'Создать заявку');
  }

  // Предоплата: процент от суммы накладной (по умолчанию из настроек) или сумма вручную. Пусто — без предоплаты.
  function prepayInputs(r) {
    const pct = h('input', { type: 'number', min: 0, max: 100, step: 'any', inputmode: 'decimal', value: r.prepay_manual ? '' : (r.prepay_pct ?? meta.prepay_percent) });
    const sum = h('input', { type: 'number', min: 0, step: 'any', inputmode: 'decimal', value: r.prepay ?? '' });
    let manual = !!r.prepay_manual;
    pct.addEventListener('input', () => { manual = false; sum.value = pct.value === '' ? 0 : Math.round(r.total * Number(pct.value) / 100 * 100) / 100; });
    sum.addEventListener('input', () => { manual = true; pct.value = ''; });
    return {
      el: h('div', {}, h('div', { class: 'row two' }, field('Предоплата, %', pct), field('Предоплата, сомони', sum)),
        h('div', { class: 'hint' }, 'Впишите процент — сумма посчитается от накладной. Или сразу сумму. Пусто или 0 — без предоплаты.')),
      read: () => (manual && sum.value !== '' ? { prepay: Number(sum.value) } : { prepay_pct: pct.value }),
    };
  }

  /* ---------- Карточка заявки (администратор, директор, бухгалтер — только просмотр) ---------- */
  // Заявка — отдельная страница #/repairs/<id>. Повторный вызов на той же странице — просто перерисовка.
  function openRepair(id) {
    if (dialog.open) dialog.close();
    if (location.hash !== `#/repairs/${id}`) { location.hash = `#/repairs/${id}`; return; }
    return renderRepairPage(id);
  }
  const repairTab = {}; // какая вкладка открыта в заявке (сохраняется при перерисовке)
  async function renderRepairPage(id, after) {
    const r = await api(`/repairs/${id}`);
    const reload = () => { if (dialog.open) dialog.close(); renderRepairPage(id); };
    const act = (action, body = {}) => api(`/repairs/${id}/action`, 'POST', { action, ...body });
    const btn = (text, onclick, cls = '') => h('button', { type: 'button', class: cls, onclick }, text);
    const ask = (title, build, run, okLabel) => openForm(title, build, async (d) => { await run(d); reload(); }, okLabel, () => reload());
    const office = isOffice();
    const director = me.role === 'director';
    const masterSel = (sel) => h('select', { required: true }, h('option', { value: '' }, '— выберите мастера —'), meta.masters.map((m) => h('option', { value: m.id, selected: m.id === sel }, m.full_name)));
    const signFirst = () => contractDialog(r, reload, reload);
    const actions = [];
    if (office && r.status === 'new') actions.push(btn('Отправить на диагностику', () => ask('Отправить на диагностику', (f) => {
      const s = masterSel(r.master_id);
      f.append(field('Мастер (обязательно)', s), meta.masters.length ? null : h('div', { class: 'warn-box' }, 'Мастеров нет: дайте сотруднику вход с ролью «Мастер» в его карточке.'));
      return () => ({ master_id: Number(s.value) });
    }, (d) => act('send_check', d), 'Отправить'), 'primary'));
    if (office && r.status === 'review' && !r.wait_prepay) {
      actions.push(btn('Договорились', () => ask('Клиент согласен на ремонт', (f) => {
        const pe = prepayInputs(r);
        const s = masterSel(r.master_id);
        const mode = h('select', {}, h('option', { value: 'wait' }, 'Ждать предоплату в кассе'), h('option', { value: 'repair' }, 'Сразу в ремонт, без предоплаты'));
        const reason = h('textarea', { rows: 2, placeholder: 'Почему в ремонт без предоплаты (запишется в историю)' });
        const rf = field('Причина (обязательно)', reason);
        const sync = () => { rf.hidden = mode.value !== 'repair'; reason.required = mode.value === 'repair'; };
        mode.addEventListener('change', sync); sync();
        f.append(h('p', {}, 'Сумма по накладной: ', h('b', {}, money(r.total))), pe.el,
          field('Что дальше', mode), rf,
          field('Ответственный за ремонт мастер', s), h('div', { class: 'hint' }, 'По умолчанию — мастер, который делал диагностику. Если предоплата 0 — машина сразу уходит в ремонт.'),
          r.contract ? null : h('div', { class: 'warn-box' }, 'Договор ещё не подписан. Без подписанного договора дальше нельзя. ',
            h('button', { type: 'button', class: 'link', onclick: signFirst }, 'Подписать договор')));
        return () => ({ ...pe.read(), mode: mode.value, reason: reason.value, master_id: Number(s.value) });
      }, (d) => act('agree', d), 'Дальше'), 'primary'));
    }
    if (director && r.status === 'review' && r.wait_prepay) actions.push(btn('В ремонт без предоплаты', () => ask('В ремонт без предоплаты', (f) => {
      const reason = h('textarea', { rows: 2, required: true, placeholder: 'Почему не ждём предоплату' });
      f.append(field('Причина (обязательно)', reason));
      return () => ({ mode: 'repair', reason: reason.value });
    }, (d) => act('agree', d), 'В ремонт')));
    if (office && ['review', 'repair', 'parts', 'done'].includes(r.status) && !r.contract) actions.push(btn('Подписать договор', signFirst, 'primary'));
    if (office && r.status === 'parts' && r.parts_mode !== 'client') {
      actions.push(btn('Запчасть покупает сервис', () => ask('Запчасть покупает сервис', (f) => {
        const pend = r.items.filter((i) => i.stage === 'parts_pending');
        const a = h('input', { type: 'number', min: 0, step: 'any', value: r.pending_total });
        const costs = pend.filter((i) => i.kind === 'part').map((i) => ({ i, el: h('input', { type: 'number', min: 0, step: 'any', placeholder: 'Закупка', value: i.cost || '' }) }));
        f.append(h('p', {}, 'Будет оформлена отдельная накладная на запчасти (появится в «Документах»).'),
          ...costs.map(({ i, el }) => field(`Закупочная цена: ${i.name}`, el)),
          field('Сколько клиент доплачивает', a), h('div', { class: 'hint' }, 'Клиент оплачивает в кассе, затем ремонт продолжается.'));
        return () => ({ amount: Number(a.value) || 0, costs: costs.map(({ i, el }) => ({ id: i.id, cost: Number(el.value) || 0 })) });
      }, (d) => act('agree_parts', d), 'Оформить'), 'primary'));
      actions.push(btn('Клиент привезёт сам', () => confirmDialog('Клиент привезёт запчасть сам: доплаты нет. Когда привезёт, отметьте «Запчасть получена».', async () => { await act('parts_client'); reload(); }, 'Да, привезёт сам', { danger: false })));
      actions.push(btn('Без запчасти, продолжить ремонт', () => confirmDialog('Клиент не берёт запчасть. Убрать её из накладной и вернуть машину мастеру?', async () => { await act('decline_parts'); reload(); }, 'Да, продолжить', { danger: false })));
    }
    if (office && r.status === 'parts' && r.parts_mode === 'client') actions.push(btn('Запчасть получена', () => confirmDialog('Клиент привёз запчасть? Машина вернётся мастеру в ремонт.', async () => { await act('parts_received'); reload(); }, 'Да, получена', { danger: false }), 'primary'));
    const issued = async (d = {}) => {
      await act('issue', d); after?.();
      const fresh = await api(`/repairs/${id}`);
      showDoc(`Акт №${id}`, actHtml(fresh, await companyOf()), `EcoCars-akt-${id}.pdf`, reload);
      toast('Машина выдана. Распечатайте акт кнопкой «Печать»');
    };
    // выдача: всё оплачено — администратор; есть долг — только руководитель и с причиной
    if (office && r.status === 'done' && r.balance <= 0) actions.push(btn('Выдать машину клиенту', () => confirmDialog(`Выдать ${r.car.title} клиенту ${r.client.full_name}?`, () => issued(), 'Выдать', { danger: false }), 'primary'));
    if (office && r.status === 'done' && r.balance > 0) actions.push(director
      ? btn(`Выдать с долгом ${money(r.balance)}`, () => openForm('Выдать машину с долгом', (f) => {
        const reason = h('textarea', { rows: 2, required: true, placeholder: 'Почему выдаём без полной оплаты (запишется в историю)' });
        f.append(h('div', { class: 'warn-box' }, `Клиент не доплатил ${money(r.balance)}. Долг останется в заявке и в «К оплате».`), field('Причина (обязательно)', reason));
        return () => ({ reason: reason.value });
      }, (d) => issued(d), 'Выдать с долгом', reload), 'danger')
      : btn('Выдать машину', () => toast(`Клиент не доплатил ${money(r.balance)}. Примите оплату. Выдать с долгом может только руководитель`)));
    if (office && r.status === 'refused' && !r.log.some((l) => l.note === 'Машина выдана клиенту')) actions.push(btn('Машину забрали', async (ev) => { ev.target.disabled = true; await act('issue'); reload(); }));
    if (canPay() && r.due > 0) actions.push(btn(`Принять оплату ${money(r.due)}`, () => (r.contract ? payDialog(r, reload) : toast('Сначала подпишите договор')), 'primary'));
    else if (canPay() && r.balance > 0 && r.contract && r.status !== 'refused') actions.push(btn('Принять оплату', () => payDialog({ ...r, due: r.balance }, reload)));
    if (office && r.refusable) actions.push(btn('Клиент отказался', () => refuseDialog(r, reload), 'danger'));
    if (director) actions.push(btn('Сменить статус вручную', () => ask('Сменить статус вручную', (f) => {
      const st = h('select', {}, meta.statuses.filter((x) => x.key !== r.status).map((x) => h('option', { value: x.key }, x.label)));
      const reason = h('textarea', { rows: 2, required: true, placeholder: 'Почему меняете статус (запишется в историю)' });
      const ms = masterSel(r.master_id);
      const mf = field('Мастер', ms);
      const sync = () => { const need = meta.statuses.find((x) => x.key === st.value)?.master_required; mf.hidden = !need; ms.required = !!need; };
      st.addEventListener('change', sync); sync();
      f.append(h('p', {}, 'Сейчас: ', badge(r.status)), field('Новый статус', st), mf, field('Причина (обязательно)', reason));
      return () => ({ status: st.value, reason: reason.value, master_id: ms.value ? Number(ms.value) : undefined });
    }, (d) => act('set_status', d), 'Сменить')));

    const editItems = () => {
      let ed;
      openForm(`Накладная по заявке №${r.id}`, (f) => {
        dialog.classList.add('wide');
        ed = itemsEditor(r.items, { withCost: true });
        f.append(h('div', { class: 'hint' }, 'Можно поправить цены или добавить строку. «Закупка» — сколько сервис заплатил за запчасть: по ней считается себестоимость. Оплаченную сумму уменьшить нельзя.'), ed.el);
        return () => ({ items: ed.read() });
      }, async (d) => { await api(`/repairs/${id}/items`, 'PUT', d); reload(); }, 'Сохранить', reload);
    };
    const editInfo = () => ask(`Заявка №${r.id}`, (f) => {
      const c = h('textarea', { rows: 2, required: true }, r.complaint);
      const m = h('input', { type: 'number', min: 0, value: r.mileage ?? '' });
      const ms = h('select', {}, h('option', { value: '' }, '— нет —'), meta.masters.map((x) => h('option', { value: x.id, selected: x.id === r.master_id }, x.full_name)));
      f.append(field('Жалоба клиента', c), h('div', { class: 'row two' }, field('Пробег', m), field('Мастер', ms)));
      return () => ({ complaint: c.value, mileage: m.value, master_id: ms.value ? Number(ms.value) : null });
    }, (d) => api(`/repairs/${id}`, 'PUT', d), 'Сохранить');

    const open = !['issued', 'refused'].includes(r.status);
    const back = () => reload();
    const info = (pairs) => h('dl', { class: 'kv' }, pairs.filter(([, v]) => v !== '' && v != null).flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
    const edit = (onclick, text = 'Изменить') => (office ? h('button', { type: 'button', class: 'link edit', onclick }, text) : null);
    const batches = [...new Set(r.items.filter((i) => i.batch).map((i) => i.batch))];
    const docsCount = 2 + batches.length + (r.status === 'issued' ? 1 : 0);
    const commentText = h('textarea', { rows: 2, placeholder: 'Комментарий для мастера и администратора' });
    const sendComment = h('button', { type: 'button', onclick: async () => {
      if (!commentText.value.trim()) return;
      sendComment.disabled = true;
      try { await api(`/repairs/${id}/comments`, 'POST', { text: commentText.value }); back(); } catch (e) { toast(e.message); sendComment.disabled = false; }
    } }, 'Добавить');
    const works = r.items.filter((i) => i.kind !== 'part');
    const parts = r.items.filter((i) => i.kind === 'part');
    const canEditItems = office && open && r.status !== 'new';
    const canEditPrepay = (office || canPay()) && ['check', 'review'].includes(r.status) && !r.wait_prepay;
    const editPrepay = () => ask('Предоплата', (f) => { const pe = prepayInputs(r); f.append(h('p', {}, 'Сумма по накладной: ', h('b', {}, money(r.total))), pe.el); return pe.read; }, (d) => act('set_prepay', d), 'Сохранить');
    const itemsBlock = (title, list, empty) => h('section', { class: 'rsec' },
      h('div', { class: 'rsec-head' }, h('h3', {}, title, list.length ? h('span', { class: 'cnt' }, list.length) : null), h('span', { class: 'spacer' }),
        list.length ? h('b', { class: 'num' }, money(list.reduce((t, i) => t + i.sum, 0))) : null),
      list.length ? h('ul', { class: 'lines' }, list.map((i) => h('li', { class: i.stage === 'parts_pending' ? 'pending' : '' },
        h('div', { class: 'l-name' }, i.name, i.stage === 'parts_pending' ? h('div', { class: 'muted' }, 'ждёт согласия клиента') : null, i.batch ? h('div', { class: 'muted' }, `накладная на запчасти №${r.id}-${i.batch}`) : null),
        h('div', { class: 'l-qty muted' }, `${fmt(i.quantity)} × ${money(i.price)}`), h('div', { class: 'l-sum' }, money(i.sum))))) : h('div', { class: 'hint' }, empty));
    // ---------- Страница заявки ----------
    const lastLog = r.log[r.log.length - 1];
    const nextText = NEXT[r.status === 'review' && r.wait_prepay ? 'wait' : r.status];
    const kv = (pairs) => h('div', { class: 'rp-kv' }, pairs.filter(Boolean).filter(([, v]) => v !== '' && v != null).flatMap(([k, v]) => [h('div', { class: 'rp-k' }, k), h('div', { class: 'rp-v' }, v)]));
    const prepayCell = h('span', {}, r.prepay_manual ? money(r.prepay) : `${fmt(r.prepay_pct)}% = ${money(r.prepay)}`,
      canEditPrepay ? h('button', { type: 'button', class: 'link edit', onclick: editPrepay }, ' Изменить') : null,
      r.wait_prepay ? h('span', { class: 'tag warn' }, 'ждём в кассе') : null);
    const dueLabel = { prepay: 'К оплате: предоплата', extra_pay: 'К оплате: доплата за запчасти', final_pay: 'К оплате: остаток' }[r.pay_kind] ?? 'К оплате сейчас';
    const [mainAct, ...restAct] = actions;

    // вкладки карточки заявки
    const tabRequest = () => h('div', { class: 'rp-box' },
      kv([['Сумма по накладной', h('b', {}, money(r.total))], r.pending_total ? ['Ждёт согласия клиента', `+ ${money(r.pending_total)}`] : null,
        ['Предоплата', prepayCell], ['Внесено', money(r.paid)], ['Остаток', money(Math.max(0, r.balance))],
        r.due ? [dueLabel, h('b', { class: 'neg' }, money(r.due))] : null,
        ['Мастер', r.master_name || h('span', { class: 'muted' }, 'не назначен')], ['Принята', when(r.created_at)],
        ['Пробег', r.mileage != null ? `${fmt(r.mileage)} км` : ''], ['Жалоба клиента', r.complaint], ['Осмотр мастера', r.diagnosis || h('span', { class: 'muted' }, 'ещё нет')], ['Комментарий мастера', r.master_note],
        r.refusal_reason ? ['Причина отказа', r.refusal_reason] : null, r.kept_amount ? ['Оставлено за диагностику', money(r.kept_amount)] : null]),
      open && office ? h('div', { class: 'rp-box-tools' }, h('button', { type: 'button', class: 'small', onclick: editInfo }, 'Изменить жалобу, пробег, мастера')) : null,
      actions.length ? h('div', { class: 'rp-actions' }, restAct.length ? h('div', { class: 'rp-actions-row' }, restAct) : null, mainAct ? h('div', { class: 'rp-main-act' }, mainAct) : null) : null);
    const tabHistory = () => h('ul', { class: 'timeline' }, [...r.log].reverse().map((l) => h('li', {},
      h('div', { class: 'tl-when' }, when(l.at)), h('div', {}, h('b', {}, l.user_name || '—'), l.from_status === l.to_status ? '' : [' → ', badge(l.to_status)], l.note ? h('div', { class: 'muted' }, l.note) : null))));
    const tabPays = () => r.payments.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Дата'), h('th', {}, 'Документ'), h('th', {}, 'Вид оплаты'), h('th', {}, 'Кто принял'), h('th', { class: 'num' }, 'Сумма'))),
      h('tbody', {}, r.payments.map((p) => h('tr', {}, h('td', {}, fmtDate(p.entry_date)), h('td', {}, p.number), h('td', {}, p.category), h('td', {}, p.responsible),
        h('td', { class: 'num' }, h('b', { class: p.kind === 'expense' ? 'neg' : 'pos' }, `${p.kind === 'expense' ? '−' : ''}${money(p.amount_tjs)}`))))))) : h('div', { class: 'empty' }, 'Оплат пока не было');
    const tabSms = () => h('div', {}, office ? h('div', { class: 'rp-box-tools' }, h('button', { type: 'button', class: 'small primary', onclick: () => smsDialog(r, { new: 'accepted', check: 'accepted', review: 'price', parts: 'parts', repair: r.due ? 'parts' : undefined, done: 'ready' }[r.status]) }, 'Отправить SMS')) : null,
      r.sms.length ? h('ul', { class: 'timeline' }, r.sms.map((x) => h('li', {}, h('div', { class: 'tl-when' }, when(x.at)), h('div', {}, h('span', { class: `tag ${x.status === 'sent' ? 'good' : 'warn'}` }, x.status === 'sent' ? 'отправлено' : 'не отправлено'), ' ', x.text)))) : h('div', { class: 'empty' }, 'SMS не отправлялись'));
    const TABS = [['req', 'Заявка', tabRequest], ['hist', `История ${r.log.length}`, tabHistory], ['pay', `Оплаты ${r.payments.length}`, tabPays], ['sms', `SMS ${r.sms.length}`, tabSms]];
    const tabBar = h('div', { class: 'cp-tabs', role: 'tablist' });
    const tabBody = h('div', { class: 'cp-tab-body' });
    const showTab = (k) => {
      repairTab[id] = k;
      tabBar.replaceChildren(...TABS.map(([key, t]) => h('button', { type: 'button', role: 'tab', class: key === k ? 'on' : '', 'aria-selected': String(key === k), onclick: () => showTab(key) }, t)));
      tabBody.replaceChildren(TABS.find((t) => t[0] === k)[2]());
    };
    showTab(repairTab[id] && TABS.some((t) => t[0] === repairTab[id]) ? repairTab[id] : 'req');

    const mainCard = h('section', { class: 'panel rp-card' },
      h('div', { class: 'rp-head' },
        h('div', {}, h('h2', { class: 'rp-title' }, `Заявка №${r.id}: ${r.car.title}`),
          h('div', { class: 'rp-sub' }, lastLog ? `Обновлено: ${lastLog.user_name || '—'}, ${when(lastLog.at)}` : `Создана ${when(r.created_at)}`)),
        h('div', { class: 'rp-head-right' }, badge(r.status), r.contract ? h('span', { class: 'tag good' }, 'Договор подписан') : h('span', { class: 'tag warn' }, 'Договор не подписан'),
          h('span', { class: `muted small${late(r) ? ' late' : ''}` }, ago(r.status_at)))),
      h('div', { class: 'rp-who' },
        me.sections.includes('clients') ? h('a', { href: `#/clients/${r.client.id}`, class: 'xlink' }, r.client.full_name) : h('b', {}, r.client.full_name),
        r.client.phone ? h('a', { href: `tel:${r.client.phone.replace(/\s/g, '')}`, class: 'xlink muted' }, r.client.phone) : null,
        plate(r.car), r.balance > 0.005 && r.status !== 'refused' ? h('span', { class: 'tag bad' }, `долг ${money(r.balance)}`) : null),
      r.client.note ? h('div', { class: 'note-box' }, h('b', {}, 'Заметка о клиенте: '), r.client.note) : null,
      tabBar, tabBody);

    // накладная — таблица работ и запчастей
    const itemRows = r.items.map((i) => h('tr', { class: i.stage === 'parts_pending' ? 'pending' : '' },
      h('td', {}, i.name, i.stage === 'parts_pending' ? h('div', { class: 'muted small' }, 'ждёт согласия клиента') : null, i.batch ? h('div', { class: 'muted small' }, `накладная на запчасти №${r.id}-${i.batch}`) : null),
      h('td', {}, h('span', { class: `tag ${i.kind === 'part' ? 'info' : ''}` }, i.kind === 'part' ? 'запчасть' : 'работа')),
      h('td', { class: 'num' }, fmt(i.quantity)), h('td', { class: 'num' }, money(i.price)), h('td', { class: 'num' }, h('b', {}, money(i.sum)))));
    const invoiceCard = h('section', { class: 'panel rp-card' },
      h('div', { class: 'p-head' }, h('div', {}, h('h3', {}, 'Накладная'), h('div', { class: 'rp-sub' }, `Работ: ${works.length} · запчастей: ${parts.length}`)),
        canEditItems ? h('button', { type: 'button', class: 'small', onclick: editItems }, r.items.length ? 'Изменить' : '+ Добавить') : null),
      r.items.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'rp-items' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Наименование'), h('th', {}, 'Тип'), h('th', { class: 'num' }, 'Кол-во'), h('th', { class: 'num' }, 'Цена'), h('th', { class: 'num' }, 'Сумма'))),
        h('tbody', {}, itemRows))) : h('div', { class: 'empty' }, r.status === 'new' ? 'Накладную пишет мастер после диагностики' : 'Работ и запчастей пока нет'),
      h('div', { class: 'rp-total' }, canEditItems ? h('button', { type: 'button', class: 'primary small', onclick: editItems }, '+ Добавить') : h('span'),
        h('div', {}, 'Итого: ', h('b', { class: 'pos' }, money(r.total)), r.pending_total ? h('span', { class: 'muted' }, ` (+ ${money(r.pending_total)} ждёт согласия)`) : null)));

    // правая колонка: сворачиваемые блоки
    const side = (title, body, opened = true) => h('details', { class: 'panel rp-side', open: opened }, h('summary', {}, title), h('div', { class: 'rp-side-body' }, body));
    const sideStatus = side('Статус', [h('div', { class: 'rp-box' }, kv([['Статус', badge(r.status)], ['С этого статуса', `${when(r.status_at)} · ${ago(r.status_at)}`], ['Создана', when(r.created_at)], ['Мастер', r.master_name || '—']])),
      h('div', { class: 'rp-side-tools' }, h('button', { type: 'button', class: 'small', onclick: () => showTab('hist') }, 'История'))]);
    const sideContract = side('Договор', [h('div', { class: 'rp-box' }, kv([['Номер', r.contract?.number ?? '—'], ['Статус', r.contract ? h('span', { class: 'tag good' }, 'Подписан') : h('span', { class: 'tag warn' }, 'Не подписан')],
      ['Дата', r.contract ? when(r.contract.signed_at) : '—']])),
      h('div', { class: 'rp-side-tools' }, office && !r.contract && ['review', 'repair', 'parts', 'done'].includes(r.status) ? h('button', { type: 'button', class: 'small primary', onclick: signFirst }, 'Подписать') : null,
        h('button', { type: 'button', class: 'small', onclick: () => docsDialog(r, back) }, docIcon(), ` Документы (${docsCount})`))]);
    const sideTodo = side('Что сделать', h('div', { class: `rp-box rp-todo${r.needs_action ? ' mine' : ''}` }, nextText,
      r.status === 'parts' && r.parts_mode === 'client' ? h('div', {}, 'Клиент везёт запчасть сам.') : null));
    const sideCar = side('Автомобиль', [h('div', { class: 'rp-box' }, kv([['Машина', h('span', {}, r.car.title, ' ', plate(r.car))], ['VIN', r.car.vin || '—'], ['Техпаспорт', r.car.tech_passport || '—'], ['Цвет', r.car.color || '—']])),
      office ? h('div', { class: 'rp-side-tools' }, h('button', { type: 'button', class: 'small', onclick: () => carForm(r.client.id, r.car, back, back) }, 'Изменить')) : null], false);
    const sideComments = side(`Комментарии${r.comments.length ? ` (${r.comments.length})` : ''}`, [
      r.comments.length ? h('ul', { class: 'comments' }, r.comments.map((c) => h('li', {}, h('div', { class: 'who' }, `${c.user_name} · ${when(c.at)}`), c.text))) : h('div', { class: 'rp-box empty-sm' }, 'Комментариев нет'),
      office ? h('div', { class: 'comment-add' }, commentText, sendComment) : null]);

    view.replaceChildren(
      h('div', { class: 'rp-top' },
        h('nav', { class: 'crumbs', 'aria-label': 'Навигация' }, h('a', { href: '#/repairs' }, 'Заявки'), h('span', {}, '›'),
          me.sections.includes('clients') ? h('a', { href: `#/clients/${r.client.id}` }, r.client.full_name) : h('span', {}, r.client.full_name), h('span', {}, '›'), h('span', {}, `Заявка №${r.id}`)),
        h('div', { class: 'rp-quick' },
          h('button', { type: 'button', class: 'small', onclick: () => docsDialog(r, back), title: 'Документы' }, docIcon(), h('span', { class: 'hide-sm' }, ' Документы')),
          office ? h('button', { type: 'button', class: 'small', onclick: () => showTab('sms') }, 'SMS') : null)),
      h('div', { class: 'rp-grid' },
        h('div', { class: 'rp-main' }, mainCard, invoiceCard),
        h('div', { class: 'rp-aside' }, sideTodo, sideStatus, sideContract, sideCar, sideComments)));
  }

  // Отказ: причина обязательна. Если клиент уже платил — вернуть деньги (РКО «Возврат клиенту») или оставить за диагностику.
  async function refuseDialog(r, done) {
    const accounts = r.paid > 0 ? (await api('/accounts')).filter((a) => a.active && a.currency === 'TJS') : [];
    let reveal = () => {};
    openForm(`Клиент отказался · заявка №${r.id}`, (f) => {
      const reason = h('textarea', { rows: 2, required: true, placeholder: 'Например: дорого, сделает в другом месте' });
      f.append(field('Причина отказа (обязательно)', reason));
      if (!(r.paid > 0)) return () => ({ reason: reason.value });
      const mode = h('select', {}, h('option', { value: 'refund' }, 'Вернуть деньги клиенту'), h('option', { value: 'keep' }, 'Оставить как оплату за диагностику'), h('option', { value: 'part' }, 'Вернуть часть, остальное — за диагностику'));
      const amount = h('input', { type: 'number', min: 0, max: r.paid, step: 'any', value: r.paid });
      const acc = h('select', {}, accounts.map((a) => h('option', { value: a.id, selected: a.key === 'cash' }, a.name)));
      const force = h('input', { type: 'checkbox' });
      const forceRow = h('label', { class: 'check warn-row', hidden: true }, force, ' Всё равно провести, даже если на счёте не хватает денег');
      const amtField = field('Сумма возврата', amount); const accField = field('Откуда вернуть', acc);
      const sync = () => {
        amtField.hidden = mode.value !== 'part'; accField.hidden = mode.value === 'keep';
        if (mode.value === 'refund') amount.value = r.paid;
        if (mode.value === 'keep') amount.value = 0;
      };
      mode.addEventListener('change', sync); sync();
      f.append(h('p', {}, 'Клиент уже заплатил ', h('b', {}, money(r.paid)), '.'), field('Что сделать с оплатой', mode), amtField, accField, forceRow,
        h('div', { class: 'hint' }, 'Возврат оформится расходным ордером «Возврат клиенту». Оставленная сумма попадёт в выручку как диагностика.'));
      reveal = (code) => { if (code === 'balance') forceRow.hidden = false; };
      return () => ({ reason: reason.value, refund: Number(amount.value) || 0, account_id: Number(acc.value), force: force.checked });
    }, async (d) => {
      try { await api(`/repairs/${r.id}/action`, 'POST', { action: 'refuse', ...d }); } catch (err) { reveal(err.code); throw err; }
      toast('Отказ записан'); done?.();
    }, 'Записать отказ', () => openRepair(r.id));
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
  // Отдельная накладная на запчасти, которые покупает сервис (оформляется при «Запчасть покупает сервис»)
  function partsInvoiceHtml(r, company, batch) {
    const list = r.items.filter((i) => i.batch === batch);
    const sum = list.reduce((t, i) => t + i.sum, 0);
    return docHead(company, `Накладная на запчасти<br><b>№${r.id}-${batch}</b> к заявке №${r.id}<br>${esc(fmtDate(today()))}`)
      + `<p>Заказчик: <b>${esc(r.client.full_name)}</b>, тел. ${esc(r.client.phone)}<br>Автомобиль: ${carLine(r)}</p>`
      + `<table><tr><th>№</th><th>Наименование</th><th>Тип</th><th>Кол-во</th><th>Цена</th><th>Сумма</th></tr>${itemRows(list)}</table>`
      + `<div class="tot">Итого к доплате за запчасти: ${esc(money(sum))}</div>`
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
          isOffice() && !['issued', 'refused'].includes(r.status) ? [h('button', { type: 'button', class: c.signed ? '' : 'primary', onclick: () => contractDialog(r, () => openRepair(r.id), again) }, c.signed ? 'Подписать заново' : 'Подписать')] : []) },
      { name: 'Накладная', state: `${r.items.length} строк · ${money(r.total)}`, ok: r.items.length > 0,
        open: () => showDoc(`Накладная №${r.id}`, invoiceHtml(r, company), `EcoCars-nakladnaya-${r.id}.pdf`, again) },
      ...[...new Set(r.items.filter((i) => i.batch).map((i) => i.batch))].map((b) => ({ name: `Накладная на запчасти №${r.id}-${b}`, state: 'Запчасти покупает сервис', ok: true,
        open: () => showDoc(`Накладная на запчасти №${r.id}-${b}`, partsInvoiceHtml(r, company, b), `EcoCars-zapchasti-${r.id}-${b}.pdf`, again) })),
      ...(['done', 'issued'].includes(r.status) ? [{ name: 'Акт выполненных работ', state: 'Для выдачи машины', ok: true,
        open: () => showDoc(`Акт №${r.id}`, actHtml(r, company), `EcoCars-akt-${r.id}.pdf`, again) }] : []),
    ];
    dialog.classList.add('wide', 'repair-dlg');
    dialog.replaceChildren(
      h('div', { class: 'r-head' }, h('div', { class: 'r-title' }, h('button', { type: 'button', class: 'link', onclick: back }, '← К заявке'), h('h2', {}, `Документы · заявка №${r.id}`)),
        h('div', { class: 'r-head-btns' }, h('button', { type: 'button', class: 'link close-x', onclick: () => dialog.close(), 'aria-label': 'Закрыть' }, '✕'))),
      h('div', { class: 'doc-list' }, docs.map((d) => h('button', { type: 'button', class: 'doc-card', onclick: d.open },
        docIcon(), h('span', { class: 'doc-name' }, d.name), h('span', { class: `doc-state${d.ok ? ' ok' : ''}` }, d.state), h('span', { class: 'doc-open' }, 'Открыть и скачать →')))),
      c.missing?.length ? h('div', { class: 'warn-box' }, `В реквизитах компании не заполнено: ${c.missing.join(', ')}. Заполните в «Настройках» — иначе в документах будет прочерк.`) : null);
    if (!dialog.open) dialog.showModal();
  }
  const companyOf = async () => ({ company_name: meta.company_name,
    company_details: [meta.company_details, meta.company_inn ? `ИНН: ${meta.company_inn}` : '', meta.company_phone ? `Тел.: ${meta.company_phone}` : ''].filter(Boolean).join('\n') });

  /* ---------- Касса: принять оплату ---------- */
  let accountsCache = null;
  async function payDialog(r, after) {
    const accounts = (accountsCache = await api('/accounts')).filter((a) => a.active && a.currency === 'TJS');
    openForm(`Оплата по заявке №${r.id}`, (f) => {
      const acc = h('select', {}, accounts.map((a) => h('option', { value: a.id }, a.name)));
      const amount = h('input', { type: 'number', min: 0, step: 'any', required: true, value: r.due });
      const cats = ['Предоплата за ремонт', 'Доплата за запчасти', 'Оплата за ремонт'];
      const defCat = { prepay: cats[0], extra_pay: cats[1], final_pay: cats[2] }[r.pay_kind] ?? r.category ?? cats[2];
      const cat = h('select', {}, cats.map((c) => h('option', { value: c, selected: c === defCat }, c)));
      f.append(h('div', { class: 'pay-sum' }, h('div', { class: 'muted' }, defCat), h('div', { class: 'big' }, money(r.due))),
        h('p', {}, `${r.client_name ?? r.client?.full_name} · ${r.car.title}${r.car.plate ? ` · ${r.car.plate}` : ''}`),
        h('div', { class: 'row two' }, field('Вид оплаты', cat), field('Куда приняли деньги', acc)), field('Сумма', amount),
        h('div', { class: 'hint' }, 'Оплата появится в кассе (ПКО), в заявке и в истории клиента. Внесённая предоплата сама отправит машину мастеру в ремонт.'));
      return () => ({ account_id: Number(acc.value), amount: Number(amount.value), category: cat.value });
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
  async function renderRepairs(id) {
    if (id) return renderRepairPage(id);
    const list = await api('/repairs');
    const search = h('input', { type: 'search', placeholder: 'Поиск: №, клиент, телефон, госномер, VIN', class: 'search' });
    // Три простые вкладки; точный статус — в выпадающем списке, только если нужен.
    const chips = h('div', { class: 'list-tabs' });
    const body = h('div');
    const counts = (fn) => list.filter(fn).length;
    const isMine = (r) => r.needs_action; // та же функция, что у бейджа «Заявки» и дашборда
    if (!isOffice() && repairFilter === 'mine') repairFilter = 'active';
    const TABS = [
      ['mine', 'Нужно действие', isMine],
      ['active', 'В сервисе', (r) => !['issued', 'refused'].includes(r.status)],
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
      // поиск идёт по всем заявкам, какая бы вкладка ни была выбрана
      const hit = (r) => String(r.id) === q.replace('№', '') || r.client_name.toLowerCase().includes(q) || r.phone.replace(/\D/g, '').includes(q.replace(/\D/g, '') || '#')
        || (r.car.plate ?? '').toLowerCase().replace(/\s/g, '').includes(q.replace(/\s/g, '')) || r.car.title.toLowerCase().includes(q) || (r.car.vin ?? '').toLowerCase().includes(q);
      const rows = q ? list.filter(hit) : list.filter(fn);
      chips.classList.toggle('dim', !!q);
      // на телефоне вместо широкой таблицы — карточки: №, машина, госномер, клиент, статус, деньги
      const cards = rows.length ? h('div', { class: 'r-cards mob-only' }, rows.map((r) => h('button', { type: 'button', class: `r-card${isMine(r) ? ' mine' : ''}`, onclick: () => openRepair(r.id, renderRepairs) },
        h('div', { class: 'rc-top' }, h('b', {}, `№${r.id}`), badge(r.status), h('span', { class: `rc-ago${late(r) ? ' late' : ''}` }, ago(r.status_at))),
        h('div', { class: 'rc-car' }, r.car.title, ' ', plate(r.car)),
        h('div', { class: 'rc-client' }, r.client_name, r.master_name ? h('span', { class: 'muted' }, ` · ${r.master_name}`) : null),
        r.total || r.due ? h('div', { class: 'rc-money' }, r.total ? h('span', {}, money(r.total)) : null, r.due ? h('span', { class: 'rc-due' }, `к оплате ${money(r.due)}`) : r.paid ? h('span', { class: 'muted' }, `оплачено ${money(r.paid)}`) : null) : null))) : null;
      body.replaceChildren(...[cards].filter(Boolean), h('div', { class: `card${rows.length ? ' desk-only' : ''}` }, rows.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, '№'), h('th', {}, 'Клиент'), h('th', {}, 'Машина'), h('th', {}, 'Мастер'), h('th', {}, 'Статус'), h('th', { class: 'num' }, 'Сумма'), h('th', { class: 'num' }, 'Оплачено'))),
        h('tbody', {}, rows.map((r) => h('tr', { class: `clickable${isMine(r) ? ' mine' : ''}`, onclick: () => openRepair(r.id, renderRepairs) },
          h('td', {}, h('b', {}, r.id), h('div', { class: 'muted' }, when(r.created_at))),
          h('td', {}, r.client_name, h('div', { class: 'muted' }, r.phone)),
          h('td', {}, r.car.title, ' ', plate(r.car)),
          h('td', {}, r.master_name || h('span', { class: 'muted' }, '—')),
          h('td', {}, badge(r.status), h('div', { class: `muted${late(r) ? ' late' : ''}` }, ago(r.status_at))),
          h('td', { class: 'num' }, r.total ? money(r.total) : '—', r.pending_total ? h('div', { class: 'muted' }, `+ ${money(r.pending_total)} ждёт`) : null),
          h('td', { class: 'num' }, r.paid ? money(r.paid) : '—', r.due ? h('div', { class: 'muted' }, `к оплате ${money(r.due)}`) : null)))))
        : h('div', { class: 'empty' }, q ? 'Ничего не найдено.' : repairFilter === 'mine' ? 'Сейчас от вас ничего не ждут.' : 'Заявок нет.')));
    };
    search.addEventListener('input', draw);
    view.replaceChildren(h('h1', {}, 'Заявки'), isOffice() ? null : h('p', { class: 'sub-title' }, 'Только просмотр.'),
      h('div', { class: 'toolbar' }, search, isOffice() ? h('button', { class: 'primary fab', onclick: () => newRepair((r) => { renderRepairs(); openRepair(r.id, renderRepairs); }) }, '+ Новая заявка') : null),
      chips, body);
    draw();
  }

  /* ---------- Клиенты ---------- */
  // Телефон только +992 и 9 цифр (маска). Если такой телефон уже есть у другого клиента, предлагаем открыть его.
  const clientForm = (c, after, onCancel, draft = null) => {
    let data = null;
    openForm(c ? 'Изменить клиента' : 'Новый клиент', (f) => {
      const src = draft ?? c;
      const v = (k, attrs = {}) => h('input', { value: src?.[k] ?? '', ...attrs });
      const el = { last_name: v('last_name', { required: true }), first_name: v('first_name', { required: true }), middle_name: v('middle_name'), birth_date: v('birth_date', { type: 'date' }),
        phone: phoneInput(src?.phone ?? '', { required: true }), passport: v('passport', { placeholder: 'Серия и номер' }), passport_issued: v('passport_issued', { placeholder: 'Кем и когда выдан' }), address: v('address') };
      const note = h('textarea', { rows: 2, placeholder: 'Видна в карточке заявки и при создании заявки' }, src?.note ?? '');
      f.append(h('div', { class: 'row three' }, field('Фамилия', el.last_name), field('Имя', el.first_name), field('Отчество', el.middle_name)),
        h('div', { class: 'row three' }, field('Дата рождения', el.birth_date), field('Телефон', el.phone), field('Паспорт: серия и номер', el.passport)),
        field('Кем и когда выдан паспорт', el.passport_issued), field('Адрес', el.address), field('Заметка о клиенте', note));
      return () => (data = { ...Object.fromEntries(Object.entries(el).map(([k, x]) => [k, x.value])), note: note.value });
    }, async (d) => {
      const save = (extra = {}) => (c ? api(`/clients/${c.id}`, 'PUT', { ...d, ...extra }) : api('/clients', 'POST', { ...d, ...extra }));
      try { const out = await save(); toast('Сохранено'); after?.(out); } catch (err) {
        if (err.code !== 'duplicate') throw err;
        duplicateChoice(err, {
          onBack: () => clientForm(c, after, onCancel, data),
          onPick: (m) => openClient(m.id),
          onForce: async () => { try { const out = await save({ force_new: true }); dialog.close(); toast('Сохранено'); after?.(out); } catch (e2) { toast(e2.message); } },
        });
      }
    }, 'Сохранить', onCancel);
  };
  const carForm = (clientId, car, after, onCancel) => openForm(car ? 'Изменить машину' : 'Добавить машину', (f) => {
    const v = (k, attrs = {}) => h('input', { value: car?.[k] ?? '', ...attrs });
    const el = { brand: v('brand', { required: true }), model: v('model'), year: v('year', { type: 'number', min: 1980, max: 2100 }), vin: v('vin', { maxlength: 17, style: 'text-transform:uppercase' }),
      plate: v('plate', { style: 'text-transform:uppercase' }), tech_passport: v('tech_passport'), color: v('color') };
    f.append(h('div', { class: 'row three' }, field('Марка', el.brand), field('Модель', el.model), field('Год', el.year)),
      h('div', { class: 'row two' }, field('VIN-код', el.vin), field('Госномер', el.plate)), h('div', { class: 'row two' }, field('Техпаспорт', el.tech_passport), field('Цвет', el.color)));
    return () => Object.fromEntries(Object.entries(el).map(([k, x]) => [k, x.value]));
  }, async (d) => {
    if (car) await api(`/cars/${car.id}`, 'PUT', d);
    else {
      try { await api(`/clients/${clientId}/cars`, 'POST', d); } catch (err) {
        if (err.code !== 'duplicate') throw err;
        const m = err.extra?.matches?.[0];
        throw new Error(`Машина с таким госномером или VIN уже есть у клиента ${m?.full_name ?? ''}. Проверьте данные.`);
      }
    }
    toast('Сохранено'); after?.();
  }, 'Сохранить', onCancel);

  // Клиент открывается отдельной страницей #/clients/<id>: ссылку можно переслать, «Назад» в браузере работает.
  function openClient(id) {
    if (dialog.open) dialog.close();
    location.hash = `#/clients/${id}`;
  }
  const initials = (c) => `${(c.last_name || '')[0] ?? ''}${(c.first_name || '')[0] ?? ''}`.toUpperCase();
  const ageOf = (d) => {
    if (!d) return null;
    const b = new Date(`${d}T00:00:00`); const n = new Date();
    let a = n.getFullYear() - b.getFullYear();
    if (n.getMonth() < b.getMonth() || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) a -= 1;
    return a >= 0 && a < 130 ? a : null;
  };
  const years = (n) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'год' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'года' : 'лет'}`;
  const telLink = (p) => h('a', { href: `tel:${p.replace(/\s/g, '')}`, class: 'xlink' }, p);
  const copyBtn = (v) => h('button', { type: 'button', class: 'icon-btn', title: 'Скопировать', 'aria-label': 'Скопировать', onclick: async () => { try { await navigator.clipboard.writeText(v); toast('Скопировано'); } catch { toast(v); } } }, '⧉');
  const contactForm = (c, after) => openForm('Дополнительный контакт', (f) => {
    const phone = phoneInput('', { required: true });
    const rel = h('input', { list: 'rel-list', placeholder: 'Брат, жена, друг, коллега…' });
    const note = h('input', { placeholder: 'Например: звонить, если клиент не отвечает' });
    f.append(h('datalist', { id: 'rel-list' }, ['Жена', 'Муж', 'Брат', 'Сестра', 'Отец', 'Мать', 'Сын', 'Дочь', 'Друг', 'Коллега', 'Водитель'].map((x) => h('option', { value: x }))),
      h('div', { class: 'row two' }, field('Телефон', phone), field('Кем приходится', rel)), field('Заметка', note));
    return () => ({ phone: phone.value, relation: rel.value, note: note.value });
  }, async (d) => { await api(`/clients/${c.id}/contacts`, 'POST', d); toast('Контакт добавлен'); after(); }, 'Добавить');

  async function renderClientPage(id) {
    const c = await api(`/clients/${id}`);
    const again = () => renderClientPage(id);
    const live = c.repairs.filter((r) => r.status !== 'refused');
    const total = live.reduce((t, r) => t + (r.total || 0), 0);
    const paid = c.payments.reduce((t, p) => t + (p.kind === 'expense' ? -p.amount_tjs : p.amount_tjs), 0);
    const debt = live.reduce((t, r) => t + Math.max(0, r.balance || 0), 0);
    const done = c.repairs.filter((r) => ['done', 'issued'].includes(r.status));
    const avg = done.length ? done.reduce((t, r) => t + (r.total || 0), 0) / done.length : 0;
    const active = c.repairs.filter((r) => !['issued', 'refused'].includes(r.status));
    const last = c.repairs[0];
    const age = ageOf(c.birth_date);
    const tags = [
      debt > 0.005 ? h('span', { class: 'tag bad' }, `Долг ${money(debt)}`) : null,
      active.length ? h('span', { class: 'tag info' }, `В сервисе: ${active.length}`) : null,
      c.repairs.length >= 3 ? h('span', { class: 'tag good' }, 'Постоянный клиент') : c.repairs.length <= 1 ? h('span', { class: 'tag' }, 'Новый клиент') : null,
    ];
    const cell = (k, v) => h('div', { class: 'cp-cell' }, h('div', { class: 'cp-k' }, k), h('div', { class: 'cp-v' }, v || h('span', { class: 'muted' }, '—')));

    // 1. Карточка клиента
    const profile = h('section', { class: 'panel cp-profile' },
      h('div', { class: 'cp-top' },
        h('div', { class: 'cp-avatar' }, initials(c)),
        h('div', { class: 'cp-who' },
          h('div', { class: 'cp-name' }, c.full_name, h('button', { type: 'button', class: 'icon-btn', title: 'Изменить данные', 'aria-label': 'Изменить данные', onclick: () => clientForm(c, again) }, '✎')),
          h('div', { class: 'muted' }, age != null ? `Возраст: ${years(age)}` : 'Возраст не указан'),
          h('div', { class: 'cp-phone' }, c.phone ? [telLink(c.phone), copyBtn(c.phone)] : h('span', { class: 'muted' }, 'нет телефона')),
          h('div', { class: 'cp-tags' }, tags))),
      h('div', { class: 'cp-grid' },
        cell('Дата рождения', c.birth_date ? fmtDate(c.birth_date) : ''), cell('Паспорт', c.passport), cell('Кем и когда выдан', c.passport_issued),
        cell('Адрес', c.address), cell('Клиент с', fmtDate(c.created_at.slice(0, 10))), cell('Последний визит', last ? fmtDate(last.created_at.slice(0, 10)) : ''),
        c.note ? h('div', { class: 'cp-cell wide' }, h('div', { class: 'cp-k' }, 'Заметка'), h('div', { class: 'cp-v' }, c.note)) : null));

    // 2. Финансы клиента
    const stat = (k, v, cls = '') => h('div', { class: 'cp-stat' }, h('div', { class: 'cp-k' }, k), h('div', { class: `cp-num ${cls}` }, v));
    const finance = h('section', { class: 'panel cp-finance' },
      h('div', { class: 'p-head' }, h('h3', {}, 'Финансы'), debt > 0.005 ? h('span', { class: 'tag bad' }, 'Есть долг') : c.repairs.length ? h('span', { class: 'tag good' }, 'Без долга') : null),
      h('div', { class: 'cp-stats' },
        stat('Всего по накладным', money(total)), stat('Оплачено', money(paid), 'pos'), stat('Долг', money(debt), debt > 0.005 ? 'neg' : ''),
        stat('Средний чек', done.length ? money(avg) : '—'), stat('Заявок', String(c.repairs.length)), stat('Машин', String(c.cars.length))),
      h('div', { class: 'cp-actions' },
        h('button', { class: 'primary', onclick: () => newRepair((r) => openRepair(r.id, again), { client: c }) }, '+ Новая заявка'),
        h('button', { onclick: () => carForm(c.id, null, again) }, '+ Машина')));

    // 3. Вкладки: заявки, машины, оплаты, SMS
    const tabBody = h('div', { class: 'cp-tab-body' });
    const repairsTab = () => {
      const groups = [['all', 'Все', () => true], ['live', 'В сервисе', (r) => !['issued', 'refused'].includes(r.status)], ['issued', 'Выдано', (r) => r.status === 'issued'], ['refused', 'Отказ', (r) => r.status === 'refused']];
      let cur = 'all';
      const box = h('div');
      const pills = h('div', { class: 'pills' });
      const draw = () => {
        const fn = groups.find((g) => g[0] === cur)[2];
        const rows = c.repairs.filter(fn);
        pills.replaceChildren(...groups.map(([k, t, f]) => h('button', { type: 'button', class: `pill${k === cur ? ' on' : ''}`, onclick: () => { cur = k; draw(); } }, `${t} ${c.repairs.filter(f).length}`)));
        box.replaceChildren(rows.length ? h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, '№'), h('th', {}, 'Дата'), h('th', {}, 'Машина'), h('th', {}, 'Мастер'), h('th', {}, 'Статус'), h('th', { class: 'num' }, 'Сумма'), h('th', { class: 'num' }, 'Оплата'))),
          h('tbody', {}, rows.map((r) => h('tr', { class: 'clickable', onclick: () => openRepair(r.id, again) },
            h('td', {}, h('b', {}, `№${r.id}`)), h('td', {}, fmtDate(r.created_at.slice(0, 10))), h('td', {}, r.car.title, ' ', plate(r.car)), h('td', {}, r.master_name || h('span', { class: 'muted' }, '—')),
            h('td', {}, badge(r.status)), h('td', { class: 'num' }, money(r.total)),
            h('td', { class: 'num' }, r.balance > 0.005 && r.status !== 'refused' ? h('span', { class: 'tag bad' }, `долг ${money(r.balance)}`) : r.total ? h('span', { class: 'tag good' }, 'оплачено') : '')))))) : h('div', { class: 'empty' }, 'Заявок нет'));
      };
      draw();
      return [pills, box];
    };
    const carsTab = () => c.cars.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Машина'), h('th', {}, 'Госномер'), h('th', {}, 'VIN'), h('th', {}, 'Техпаспорт'), h('th', {}, 'Цвет'), h('th', { class: 'num' }, 'Заявок'), h('th', {}, ''))),
      h('tbody', {}, c.cars.map((x) => h('tr', {}, h('td', {}, h('b', {}, x.title)), h('td', {}, plate(x)), h('td', {}, x.vin || h('span', { class: 'muted' }, 'не указан')), h('td', {}, x.tech_passport || '—'), h('td', {}, x.color || '—'),
        h('td', { class: 'num' }, String(c.repairs.filter((r) => r.car_id === x.id).length)),
        h('td', { class: 'actions' }, h('button', { class: 'link', onclick: () => carForm(c.id, x, again) }, 'Изменить'))))))) : h('div', { class: 'empty' }, 'Машин нет');
    const payTab = () => c.payments.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Дата'), h('th', {}, 'Документ'), h('th', {}, 'Заявка'), h('th', {}, 'Вид оплаты'), h('th', { class: 'num' }, 'Сумма'))),
      h('tbody', {}, c.payments.map((p) => h('tr', { class: 'clickable', onclick: () => openRepair(p.repair_id, again) }, h('td', {}, fmtDate(p.entry_date)), h('td', {}, p.number), h('td', {}, `№${p.repair_id}`),
        h('td', {}, p.category), h('td', { class: 'num' }, h('b', { class: p.kind === 'expense' ? 'neg' : 'pos' }, `${p.kind === 'expense' ? '−' : ''}${money(p.amount_tjs)}`))))))) : h('div', { class: 'empty' }, 'Оплат пока не было');
    const smsTab = () => c.sms.length ? h('ul', { class: 'log' }, c.sms.map((m) => h('li', {}, h('span', { class: 'muted' }, `${when(m.created_at ?? m.at ?? '')} · `), m.text ?? m.body ?? ''))) : h('div', { class: 'empty' }, 'SMS не отправлялись');
    const TABS = [['repairs', `Заявки ${c.repairs.length}`, repairsTab], ['cars', `Машины ${c.cars.length}`, carsTab], ['pays', `Оплаты ${c.payments.length}`, payTab], ['sms', `SMS ${c.sms.length}`, smsTab]];
    const tabBar = h('div', { class: 'cp-tabs', role: 'tablist' });
    const showTab = (k) => {
      tabBar.replaceChildren(...TABS.map(([key, t]) => h('button', { type: 'button', role: 'tab', class: key === k ? 'on' : '', 'aria-selected': key === k ? 'true' : 'false', onclick: () => showTab(key) }, t)));
      tabBody.replaceChildren(...[TABS.find((t) => t[0] === k)[2]()].flat());
    };
    showTab('repairs');
    const tabs = h('section', { class: 'panel cp-tabs-panel' }, tabBar, tabBody);

    // 4. Документы: паспорт, техпаспорта, договоры по заявкам
    const docRow = (name, state, ok, onclick, date = '') => h('tr', onclick ? { class: 'clickable', onclick } : {},
      h('td', {}, onclick ? h('span', { class: 'xlink' }, name) : name), h('td', {}, h('span', { class: `tag ${ok ? 'good' : 'warn'}` }, state)), h('td', { class: 'muted' }, date));
    const docs = h('section', { class: 'panel' },
      h('div', { class: 'p-head' }, h('h3', {}, 'Документы'), h('button', { class: 'small', onclick: () => clientForm(c, again) }, 'Изменить паспорт')),
      h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Документ'), h('th', {}, 'Статус'), h('th', {}, 'Дата'))),
        h('tbody', {},
          docRow('Паспорт клиента', c.passport ? 'Заполнен' : 'Не заполнен', !!c.passport, null, c.passport_issued),
          c.cars.map((x) => docRow(`Техпаспорт: ${x.title}`, x.tech_passport ? 'Заполнен' : 'Не заполнен', !!x.tech_passport, () => carForm(c.id, x, again), x.tech_passport)),
          c.repairs.filter((r) => r.status !== 'refused' || c.contracts.some((k) => k.repair_id === r.id)).map((r) => {
            const k = c.contracts.find((x) => x.repair_id === r.id);
            return docRow(`Договор · заявка №${r.id}`, k ? 'Подписан' : 'Не подписан', !!k, () => openRepair(r.id, again), k ? when(k.signed_at) : '');
          })))));

    // 5. Контакты: основной телефон и дополнительные
    const contacts = h('section', { class: 'panel' },
      h('div', { class: 'p-head' }, h('h3', {}, 'Контакты'), h('button', { class: 'small primary', onclick: () => contactForm(c, again) }, '+ Добавить')),
      h('ul', { class: 'cp-contacts' },
        c.phone ? h('li', {}, h('div', { class: 'cp-c-main' }, '☎ ', telLink(c.phone), copyBtn(c.phone)), h('span', { class: 'tag info' }, 'Основной')) : null,
        c.contacts.map((x) => h('li', {}, h('div', { class: 'cp-c-main' }, '☎ ', telLink(x.phone), copyBtn(x.phone)),
          h('div', { class: 'cp-c-meta' }, x.relation ? h('span', { class: 'tag' }, x.relation) : null, x.note ? h('span', { class: 'muted' }, x.note) : null,
            h('span', { class: 'muted small' }, fmtDate(x.created_at.slice(0, 10))),
            h('button', { type: 'button', class: 'link danger-link', onclick: () => confirmDialog(`Удалить контакт ${x.phone}?`, async () => { await api(`/client-contacts/${x.id}`, 'DELETE'); toast('Удалено'); again(); }) }, 'Удалить'))))),
      c.contacts.length ? null : h('div', { class: 'hint' }, 'Добавьте телефон родственника или друга — на случай, если клиент не отвечает.'));

    view.replaceChildren(
      h('nav', { class: 'crumbs', 'aria-label': 'Навигация' }, h('a', { href: '#/clients' }, 'Клиенты'), h('span', {}, '›'), h('span', {}, c.full_name)),
      h('h1', { class: 'sr-only' }, c.full_name),
      h('div', { class: 'cp-head' }, profile, finance),
      tabs,
      h('div', { class: 'cp-bottom' }, docs, contacts));
  }
  async function renderClients(id) {
    if (id) return renderClientPage(id);
    const search = h('input', { type: 'search', placeholder: 'Фамилия, телефон, VIN или госномер', class: 'search' });
    const body = h('div');
    const draw = async () => {
      const list = await api(`/clients?q=${encodeURIComponent(search.value.trim())}`);
      body.replaceChildren(h('div', { class: 'card' }, list.length ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Клиент'), h('th', {}, 'Телефон'), h('th', {}, 'Машины'), h('th', { class: 'num' }, 'Заявок'), h('th', { class: 'num' }, 'Оплатил'))),
        h('tbody', {}, list.map((c) => h('tr', { class: 'clickable', onclick: () => openClient(c.id) }, h('td', {}, h('b', {}, c.full_name)), h('td', {}, c.phone),
          h('td', {}, c.cars.map((x) => h('div', {}, x.title, ' ', plate(x)))), h('td', { class: 'num' }, c.repairs), h('td', { class: 'num' }, money(c.paid)))))) : h('div', { class: 'empty' }, 'Клиентов не найдено')));
    };
    let t; search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(draw, 250); });
    view.replaceChildren(h('h1', {}, 'Клиенты'), h('p', { class: 'sub-title' }, 'Данные из паспорта и техпаспорта, все машины и заявки клиента.'),
      h('div', { class: 'toolbar' }, search, h('button', { class: 'primary fab', onclick: () => clientForm(null, draw) }, '+ Клиент')), body);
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
    const todo = list.filter((r) => ['check', 'repair'].includes(r.status) || (r.status === 'parts' && r.parts_mode === 'client')).sort((a, b) => a.status_at.localeCompare(b.status_at));
    const waiting = list.filter((r) => !todo.includes(r));
    const all = me.role === 'director';
    const WAIT = { review: 'Запрос: администратор звонит клиенту', parts: 'Ждём ответ клиента по запчасти', done: 'Сдана, ждём клиента' };
    const card = (r) => h('div', { class: `m-card s-${r.status}` },
      h('div', { class: 'm-top' }, h('div', { class: 'm-car' }, r.car.title), plate(r.car)),
      all ? h('div', {}, h('b', {}, `№${r.id} · ${r.master_name || 'мастер не назначен'}`), ' ', badge(r.status)) : null,
      r.car.vin ? h('div', { class: 'muted' }, `VIN ${r.car.vin}`) : null,
      h('div', { class: 'm-what' }, r.status === 'check' ? 'Осмотреть: ' : 'Ремонт: ', h('b', {}, r.status === 'check' ? r.complaint : (r.diagnosis || r.complaint))),
      r.status === 'repair' ? h('ul', { class: 'm-items' }, r.items.filter((i) => i.stage !== 'parts_pending').map((i) => h('li', {}, i.name))) : null,
      h('div', { class: 'muted' }, `${r.status === 'check' ? 'Ждёт диагностики' : r.status === 'parts' ? 'Клиент везёт запчасть' : 'В ремонте'} ${ago(r.status_at)}`),
      r.comments?.length ? h('ul', { class: 'comments' }, r.comments.slice(-3).map((c) => h('li', {}, h('div', { class: 'who' }, `${c.user_name} · ${when(c.at)}`), c.text))) : null,
      r.status === 'check' ? h('button', { class: 'primary huge', onclick: () => masterDiagnosis(r) }, 'Написать осмотр и цену → Запрос')
        : r.status === 'parts' ? h('button', { class: 'primary huge', onclick: () => confirmDialog('Запчасть от клиента получена? Машина вернётся в ремонт.', () => masterSend(r, { action: 'parts_received' }), 'Да, получена', { danger: false }) }, 'Запчасть получена')
          : h('div', { class: 'm-btns' }, h('button', { class: 'primary huge', onclick: () => masterFinish(r) }, '✓ Сделано'),
            h('button', { class: 'huge', onclick: () => masterParts(r) }, 'Ждём запчасти')),
      h('button', { class: 'link', onclick: () => masterComment(r) }, '+ Комментарий'));
    view.replaceChildren(h('div', { class: 'm-head' }, h('div', {}, h('h1', {}, all ? 'Машины у мастеров' : 'Мои машины'), h('div', { class: 'muted' }, all ? 'Все незакрытые заявки с мастером' : me.full_name)),
      h('button', { onclick: () => renderMaster() }, 'Обновить')),
      todo.length ? h('div', { class: 'm-list' }, todo.map(card)) : h('div', { class: 'm-empty' }, 'Сейчас машин для вас нет. Когда администратор отправит машину, телефон пискнет.'),
      waiting.length ? h('details', { class: 'm-wait' }, h('summary', {}, `Ждут клиента (${waiting.length})`), h('ul', {}, waiting.map((r) => h('li', {}, h('b', {}, r.car.title), ' ', plate(r.car), ` — ${WAIT[r.status] ?? r.status_label}${all && r.master_name ? ` · ${r.master_name}` : ''}`)))) : null);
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
  const masterFinish = (r) => confirmDialog(`${r.car.title} ${r.car.plate ?? ''}: ремонт закончен?`, () => masterSend(r, { action: 'finish' }), 'Да, сделано', { danger: false });
  const masterComment = (r) => openForm(`Комментарий: ${r.car.title}`, (f) => {
    const t = h('textarea', { rows: 3, required: true });
    f.append(field('Текст', t));
    return () => ({ text: t.value });
  }, async (d) => { await api(`/repairs/${r.id}/comments`, 'POST', d); toast('Комментарий добавлен'); renderMaster(); }, 'Добавить');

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
    // Логины сотрудников создаются в карточке сотрудника (Сотрудники → Логин). Здесь — обзор, сброс пароля и отключение.
    const edit = (u) => openForm(`Доступ: ${u.full_name}`, (f) => {
      const pass = h('input', { type: 'text', autocomplete: 'new-password', placeholder: 'Новый пароль (пусто — не менять)' });
      const active = h('input', { type: 'checkbox', checked: !!u.active });
      f.append(h('div', { class: 'hint' }, `Логин: ${u.login} · ${u.role_label}`), field('Сбросить пароль', pass),
        u.role === 'director' && u.id === me.id ? null : h('label', { class: 'check' }, active, ' Может входить в CRM'),
        h('div', { class: 'hint' }, 'Роль и логин меняются в карточке сотрудника (раздел «Сотрудники»).'));
      return () => ({ password: pass.value, active: u.role === 'director' && u.id === me.id ? true : active.checked });
    }, async (d) => { await api(`/users/${u.id}`, 'PUT', d); toast('Сохранено'); renderUsers(); });
    view.replaceChildren(h('h1', {}, 'Доступ в CRM'), h('p', { class: 'sub-title' }, 'Кто может входить. Новый логин: Сотрудники → карточка → «Логин и роль».'),
      h('div', { class: 'toolbar' }, h('a', { class: 'btn-link', href: '#/employees' }, 'Открыть сотрудников →')),
      h('div', { class: 'card' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Имя'), h('th', {}, 'Роль'), h('th', {}, 'Логин'), h('th', {}, 'Телефон'), h('th', {}, ''))),
        h('tbody', {}, list.map((u) => h('tr', { class: `clickable${u.active ? '' : ' off'}`, onclick: () => edit(u) }, h('td', {}, h('b', {}, u.full_name)), h('td', {}, u.role_label), h('td', {}, u.login), h('td', {}, u.phone ?? ''),
          h('td', {}, u.active ? '' : h('span', { class: 'badge' }, 'отключён'))))))));
  }

  /* ---------- Настройки ---------- */
  async function renderSettings() {
    const s = await api('/settings');
    const inp = (v, attrs = {}) => h('input', { value: v ?? '', ...attrs });
    const ta = (v, rows = 3) => h('textarea', { rows }, v ?? '');
    const el = { company_name: inp(s.company_name), company_inn: inp(s.company_inn, { inputmode: 'numeric', placeholder: '9–12 цифр' }), company_phone: phoneInput(s.company_phone), company_details: ta(s.company_details), warranty: inp(s.warranty), prepay_percent: inp(s.prepay_percent, { type: 'number', min: 0, max: 100 }),
      contract_template: ta(s.contract_template, 18), sms_mode: h('select', {}, h('option', { value: 'off', selected: s.sms_mode !== 'http' }, 'Выключено (SMS только в журнал)'), h('option', { value: 'http', selected: s.sms_mode === 'http' }, 'Отправлять через шлюз')),
      sms_method: h('select', {}, ['GET', 'POST'].map((m) => h('option', { value: m, selected: s.sms_method === m }, m))), sms_url: inp(s.sms_url, { placeholder: 'https://шлюз/send?login=...&phone={phone}&text={text}' }), sms_body: ta(s.sms_body, 2) };
    const tpls = Object.fromEntries(Object.entries(s.sms_templates).map(([k, v]) => [k, ta(v, 2)]));
    const err = h('div', { class: 'error' });
    const save = async (ev) => {
      err.textContent = '';
      const btn = ev?.currentTarget; busy(btn, true);
      try {
        await api('/settings', 'PUT', { ...Object.fromEntries(Object.entries(el).map(([k, x]) => [k, x.value])), sms_templates: Object.fromEntries(Object.entries(tpls).map(([k, x]) => [k, x.value])) });
        await loadMeta(); toast('Настройки сохранены'); renderSettings();
      } catch (e) { err.textContent = e.message; } finally { busy(btn, false); }
    };
    const miss = s.missing ?? [];
    view.replaceChildren(h('h1', {}, 'Настройки'), h('p', { class: 'sub-title' }, 'Реквизиты для договора и чека, шаблоны договора и SMS.'),
      h('div', { class: 'settings' },
        h('section', { class: 'panel' }, h('h3', {}, 'Компания'),
          miss.length ? h('div', { class: 'warn-box' }, `Не заполнено: ${miss.join(', ')}. В договоре будет предупреждение.`) : null,
          field('Название', el.company_name), h('div', { class: 'row two' }, field('ИНН', el.company_inn), field('Телефон компании', el.company_phone)), field('Реквизиты (адрес, банк)', el.company_details),
          h('div', { class: 'row two' }, field('Предоплата по умолчанию, %', el.prepay_percent), field('Гарантия', el.warranty))),
        h('section', { class: 'panel' }, h('h3', {}, 'Договор'), h('div', { class: 'hint' }, 'Подставляются: {номер} {дата} {компания} {клиент} {дата_рождения} {паспорт} {телефон} {авто} {vin} {госномер} {техпаспорт} {пробег} {работы} {сумма} {предоплата} {гарантия} {администратор} {реквизиты} {инн} {тел_компании}'),
          el.contract_template),
        h('section', { class: 'panel' }, h('h3', {}, 'SMS'), field('Режим', el.sms_mode), h('div', { class: 'row two' }, field('Метод', el.sms_method), field('Адрес шлюза', el.sms_url)),
          field('Тело запроса для POST (необязательно)', el.sms_body),
          h('div', { class: 'hint' }, 'В адресе и теле {phone} заменяется номером (992...), {text} текстом. Логин и ключ шлюза впишите прямо в адрес. Шаблоны: {компания} {номер} {авто} {госномер} {сумма} {предоплата} {доплата} {остаток} {клиент}'),
          Object.entries(tpls).map(([k, x]) => field(SMS_NAMES[k] ?? k, x)))),
      err, h('div', { class: 'toolbar' }, h('button', { class: 'primary', onclick: save }, 'Сохранить настройки')),
      me.role === 'director' ? h('section', { class: 'panel danger-zone' }, h('h3', {}, 'Начать с чистого листа'),
        h('div', { class: 'hint' }, 'Удалить всех клиентов, машины, заявки, кассу, переводы, сотрудников, основные средства и всех пользователей, кроме вас. Настройки компании, счета и курсы останутся.'),
        h('div', { class: 'toolbar' }, h('a', { class: 'btn', style: 'text-decoration:none', href: '/api/backup', download: '' }, 'Скачать копию базы'), h('button', { class: 'danger', onclick: ui.wipeDialog }, 'Очистить всё'))) : null);
  }

  /* ---------- Дашборд директора и работа мастеров ---------- */
  async function renderDashboard() {
    const [list, accounts] = await Promise.all([api('/repairs'), api('/accounts')]);
    const month = today().slice(0, 7);
    const live = list.filter((r) => !['issued', 'refused'].includes(r.status));
    const issuedM = list.filter((r) => r.closed_at?.slice(0, 7) === month && r.status === 'issued');
    // выручка — по деньгам в кассе (как в ОПиУ)
    const pnl = await api(`/reports?from=${month}-01&to=${today()}`).then((x) => x.pnl).catch(() => null);
    const refusedM = list.filter((r) => r.closed_at?.slice(0, 7) === month && r.status === 'refused');
    const dueNow = list.reduce((t, r) => t + r.due, 0);
    const cashNow = accounts.reduce((t, a) => t + (a.value ?? a.balance_tjs ?? 0), 0);
    const tile = (t, v, sub, href) => h('a', { class: 'tile', href }, h('div', { class: 'tile-label' }, t), h('div', { class: 'tile-value' }, v), sub ? h('div', { class: 'tile-sub' }, sub) : null);
    const flow = meta.statuses.filter((s) => !['issued', 'refused'].includes(s.key));
    const stuck = live.filter(late).sort((a, b) => a.status_at.localeCompare(b.status_at)).slice(0, 8);
    const goStatus = (k) => { repairFilter = k; location.hash = '#/repairs'; };
    view.replaceChildren(h('h1', {}, 'Дашборд'),
      h('div', { class: 'tiles' },
        tile('В сервисе', live.length, `${list.filter((r) => r.needs_action).length} ждут администратора`, '#/repairs'),
        tile('Ждут оплаты', money(dueNow), `${list.filter((r) => r.due > 0).length} клиентов`, '#/topay'),
        pnl ? tile('Выручка за месяц', money(pnl.revenue), `выдано ${issuedM.length} машин`, '#/pnl') : null,
        tile('Отказы за месяц', refusedM.length, null, '#/repairs'),
        tile('На счетах', money(cashNow), null, '#/accounts')),
      h('div', { class: 'dash-cols' },
        h('section', { class: 'panel' }, h('h3', {}, 'Где сейчас машины'), h('ul', { class: 'dash-list' }, flow.map((s) => {
          const n = list.filter((r) => r.status === s.key).length;
          return h('li', { class: `clickable${n ? '' : ' zero'}`, onclick: () => goStatus(s.key) }, h('span', {}, badge(s.key)), h('b', {}, n));
        }))),
        h('section', { class: 'panel' }, h('h3', {}, 'Застряли дольше 3 часов'), stuck.length ? h('ul', { class: 'dash-list' }, stuck.map((r) => h('li', { class: 'clickable', onclick: () => openRepair(r.id, renderDashboard) },
          h('span', {}, h('b', {}, `№${r.id} `), `${r.car.title} `, plate(r.car)), h('span', {}, badge(r.status), h('span', { class: 'late' }, ` ${ago(r.status_at)}`))))) : h('div', { class: 'hint' }, 'Всё движется.'))));
  }
  async function renderMasters() {
    const list = await api('/repairs');
    const month = today().slice(0, 7);
    const rows = meta.masters.map((m) => {
      const mine = list.filter((r) => r.master_id === m.id);
      const doneM = mine.filter((r) => ['done', 'issued'].includes(r.status) && r.closed_at?.slice(0, 7) === month);
      return { m, now: mine.filter((r) => !['done', 'issued', 'refused'].includes(r.status)).length, done: doneM.length, sum: doneM.reduce((t, r) => t + r.total, 0) };
    });
    view.replaceChildren(h('h1', {}, 'Работа мастеров'), h('p', { class: 'sub-title' }, '«Сейчас в работе» — незаконченные заявки мастера. «Сделано» — выданные клиентам за месяц.'),
      h('div', { class: 'card' }, rows.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Мастер'), h('th', { class: 'num' }, 'Сейчас в работе'), h('th', { class: 'num' }, 'Сделано за месяц'), h('th', { class: 'num' }, 'На сумму'))),
        h('tbody', {}, rows.map((x) => h('tr', {}, h('td', {}, h('b', {}, x.m.full_name)), h('td', { class: 'num' }, x.now), h('td', { class: 'num' }, x.done), h('td', { class: 'num' }, money(x.sum))))))
        : h('div', { class: 'empty' }, 'Мастеров пока нет. Добавьте сотрудника с должностью «Мастер» и создайте ему логин.')));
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
