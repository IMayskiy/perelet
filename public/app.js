import { addDays, calendarDate, daysBetween, defaultSearch, departuresFor, directionKey, exactForDeparture, hasAutomaticRoute, isFlexible, placeNames, searchKey, sourceId, sourceUrl } from '/search.mjs';
import { connectPlaceField, loadPlaces, placeName } from '/places.js';

const get = id => document.getElementById(id);
const searchForm = get('search-form');
const manualForm = get('manual-form');
const dateLong = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const dateShort = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const timeStamp = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const priceFormats = new Map();
const fullTime = new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' });
const localDay = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });
const historyMonth = new Intl.DateTimeFormat('ru', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const historyDay = new Intl.DateTimeFormat('ru', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const historyTime = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });
const plural = new Intl.PluralRules('ru');
const sourceOrder = new Intl.Collator('ru', { sensitivity: 'base', ignorePunctuation: true });
const statusLabels = { found: 'Найдены варианты', empty: 'Подходящих вариантов нет', partial: 'Проверено частично', blocked: 'Доступ ограничен', error: 'Проверка не удалась' };

let state = { searches: [], history: [], sources: [], historyRows: [], activeCheck: null };
let currentId = localStorage.getItem('tickets-active-search');
let offerSearchId = null;
let localCheck = false;
let editingId = null;
let refreshTimer;
let selectedHistoryQuery = '';
let renderedHistory = '';
const historyExpansion = new Map();

const currentSearch = () => state.searches.find(search => search.id === currentId);
const place = code => placeName(code) || placeNames[code] || code;
const fromField = connectPlaceField(get('place-from'), get('places-from'), place);
const toField = connectPlaceField(get('place-to'), get('places-to'), place);
function money(price, currency = 'RUB') {
  if (!/^[A-Z]{3}$/.test(currency)) return String(price);
  if (!priceFormats.has(currency)) {
    priceFormats.set(currency, new Intl.NumberFormat('ru', { style: 'currency', currency, minimumFractionDigits: 0, maximumFractionDigits: 2 }));
  }
  return priceFormats.get(currency).format(price);
}
const dateValue = text => new Date(text + 'T00:00:00Z');
const reported = status => ['empty', 'found', 'partial'].includes(status);
const canCheck = (source, search) => source.automatic && hasAutomaticRoute(source, search);

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

function travelDates(search) {
  const departure = dateValue(search.departure);
  const end = search.departureEnd || search.returnDate;
  if (!end) return dateLong.format(departure);
  return dateLong.formatRange(departure, dateValue(end));
}

function checkedAt(check) {
  return timeStamp.format(new Date(check.checkedAt));
}

function routeLabel(search) {
  return place(search.from) + ' → ' + place(search.to);
}

function setNotice(text, error = false) {
  const notice = get('notice');
  notice.textContent = text;
  notice.hidden = !text;
  notice.classList.toggle('error', error);
}

function setFormError(id, text = '') {
  const error = get(id);
  error.textContent = text;
  error.hidden = !text;
}

async function api(path, method = 'GET', payload) {
  const options = { method };
  if (payload) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(payload);
  }
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Не удалось выполнить действие.');
  return result;
}

async function refresh() {
  const loaded = await api('/api/state');
  if (!Array.isArray(loaded.sources) || !Array.isArray(loaded.historyRows) || loaded.historyRows.some(row => !row.query)) {
    setNotice('Перезапустите приложение, чтобы загрузить рабочий список площадок и общую историю.', true);
    return;
  }
  state = { ...loaded, sources: [...loaded.sources].sort((a, b) => sourceOrder.compare(a.name, b.name)) };
  if (!currentSearch()) currentId = state.searches[0]?.id ?? null;
  if (currentId) localStorage.setItem('tickets-active-search', currentId);
  render();
  clearTimeout(refreshTimer);
  if (state.activeCheck && !localCheck) {
    refreshTimer = setTimeout(() => refresh().catch(error => setNotice(error.message, true)), 2200);
  }
}

function checksFor(search) {
  const key = searchKey(search);
  return state.history.filter(check => check.searchId === search.id && searchKey(check.parameters) === key);
}

function sourceView(source, checks) {
  const items = checks.flatMap(check => check.results.filter(item => sourceId(item.source) === source).map(item => ({ item, check })));
  const latest = items[0];
  if (!latest || reported(latest.item.status)) return { latest, display: latest };
  const display = items.find(({ item }) => reported(item.status));
  return { latest, display };
}

function renderSearchList() {
  const buttons = state.searches.map(search => {
    const button = node('button', 'saved-search');
    button.type = 'button';
    button.setAttribute('aria-current', String(search.id === currentId));
    button.append(node('strong', '', routeLabel(search)), node('small', '', travelDates(search)));
    button.addEventListener('click', () => {
      currentId = search.id;
      localStorage.setItem('tickets-active-search', currentId);
      selectedHistoryQuery = searchKey(search);
      setNotice('');
      render();
    });
    return button;
  });
  get('search-list').replaceChildren(...buttons);
}

function legNode(leg) {
  const result = node('div', 'leg');
  const start = [leg.from, leg.time].filter(Boolean).join(' ');
  const end = [leg.to, leg.arrivalTime].filter(Boolean).join(' ');
  const transfers = leg.stops === null ? '' : leg.stops === 0 ? 'без пересадок' : leg.stops + ' ' + ({ one: 'пересадка', few: 'пересадки', many: 'пересадок' }[plural.select(leg.stops)] || 'пересадки');
  const day = leg.arrivalDate && leg.arrivalDate !== leg.date
    ? dateShort.format(dateValue(leg.date)) + ' → ' + dateShort.format(dateValue(leg.arrivalDate))
    : dateShort.format(dateValue(leg.date));
  result.append(node('strong', '', start + ' → ' + end), node('span', 'cell-secondary', [day, transfers, leg.via].filter(Boolean).join(' · ')));
  return result;
}

function offerLink(source, search, label) {
  const link = node('a', 'fare-link', label);
  link.href = sourceUrl(source, search);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function offerGroup(search, source, { latest, display }, latestCheck, expanded) {
  const offers = [...(display?.item.offers ?? [])].sort((a, b) => a.price - b.price);
  const currency = display?.item.currency || source.currency;
  const stale = display && (latest.check.id !== display.check.id || (latestCheck?.range && latestCheck.id !== display.check.id));
  const status = latest?.item.status;
  const issue = ['blocked', 'error'].includes(status);
  const message = latest?.item.message;
  const hasDetails = Boolean(offers.length || message);
  const card = node('article', 'offer-group');
  card.dataset.source = source.id;
  const heading = node('div', 'offer-group-heading');
  const summary = node(hasDetails ? 'button' : 'div', 'offer-summary');
  const summaryText = node('span', 'offer-group-name');
  summaryText.append(node('strong', '', source.name));
  const count = historyCount(offers.length, { one: 'вариант', few: 'варианта', many: 'вариантов' });
  let label = statusLabels[status] || (canCheck(source, search) ? 'Ещё не проверено' : 'Ручная проверка');
  if (status === 'found' && offers.length && !stale) label = count;
  if (status === 'partial' && offers.length && !stale) label += ' · ' + count;
  if (latest?.check.recorded) label = 'Ручная сверка · ' + count;
  if (latest?.item.manual) label = 'Ручная запись · ' + count;
  if (latest?.item.total) label += ' · ' + latest.item.checked + ' из ' + latest.item.total + ' дат';
  if (latest) label += ' · ' + checkedAt(latest.check);
  summaryText.append(node('span', issue ? 'cell-secondary offer-warning' : 'cell-secondary', label));
  if (stale && offers.length) {
    summaryText.append(node('span', 'cell-secondary', count + ' с прошлой проверки · ' + checkedAt(display.check)));
  }
  summary.append(summaryText, node('span', offers.length && !stale ? 'price best-price' : 'price',
    offers.length ? 'от ' + money(offers[0].price, currency) : '—'));
  const firstDate = isFlexible(search) && canCheck(source, search);
  const link = offerLink(source, exactForDeparture(search), firstDate ? 'Первая дата' : 'Открыть сайт');
  link.className = 'offer-site';
  link.setAttribute('aria-label', 'Открыть поиск на ' + source.name + (firstDate ? ' на первую дату' : ''));
  heading.append(summary, link);
  card.append(heading);
  if (!hasDetails) return card;

  const body = node('div', 'offer-group-body');
  body.id = 'offers-' + source.id;
  body.hidden = !expanded;
  summary.type = 'button';
  summary.setAttribute('aria-controls', body.id);
  summary.setAttribute('aria-expanded', String(expanded));
  summary.addEventListener('click', () => {
    body.hidden = !body.hidden;
    summary.setAttribute('aria-expanded', String(!body.hidden));
  });
  if (message) body.append(node('p', issue ? 'offer-message offer-warning' : 'offer-message', message));
  if (offers.length) {
    const table = get('offer-table-template').content.firstElementChild.cloneNode(true);
    table.setAttribute('aria-label', 'Предложения на ' + source.name);
    const wrap = node('div', 'table-wrap');
    const { check, item } = display;
    const rows = offers.map(offer => {
      const row = node('tr');
      const airline = node('td');
      airline.append(node('strong', 'cell-primary', offer.carrier || 'Авиакомпания не указана'));
      const details = [offer.seller, item.manual ? 'ручная запись' : check.recorded ? 'ручная сверка' : ''].filter(Boolean).join(' · ');
      if (details) airline.append(node('span', 'cell-secondary', details));
      const legs = node('td');
      legs.append(...offer.legs.map(legNode));
      const bag = node('td', '', offer.baggageLabel || (offer.baggage === 'included' ? 'Включён' : 'Не подтверждён'));
      const value = node('td');
      const best = !stale && offer.price === offers[0].price;
      value.append(node('strong', best ? 'price best-price' : 'price', money(offer.price, currency)));
      if (!stale && currency === 'RUB' && search.target && offer.price <= search.target) {
        value.append(node('span', 'price-label', 'В пределах бюджета'));
      }
      if (isFlexible(search)) {
        value.append(offerLink(source, exactForDeparture(search, offer.legs[0].date), 'Поиск на эти даты'));
      }
      row.append(airline, legs, bag, value);
      return row;
    });
    table.tBodies[0].replaceChildren(...rows);
    wrap.append(table);
    body.append(wrap);
  }
  card.append(body);
  return card;
}

function renderOffers(search, views, latestCheck) {
  const container = get('offer-groups');
  const open = new Set(offerSearchId === search.id
    ? [...container.querySelectorAll('button[aria-expanded="true"]')].map(button => button.closest('.offer-group').dataset.source)
    : []);
  offerSearchId = search.id;
  const focused = document.activeElement?.closest('.offer-group')?.dataset.source;
  const focusSelector = document.activeElement?.matches('.offer-site') ? '.offer-site' : 'button.offer-summary';
  const cards = state.sources.map(source => offerGroup(search, source, views[source.id], latestCheck, open.has(source.id)));
  container.replaceChildren(...cards);
  if (focused) cards.find(card => card.dataset.source === focused)?.querySelector(focusSelector)?.focus({ preventScroll: true });
  const empty = get('result-empty');
  empty.hidden = !!cards.length;
  empty.textContent = 'Нет площадок для поиска.';
  const caption = 'Цена за всех взрослых' + (latestCheck?.range ? ' · по проверенным датам' : '');
  get('results-caption').textContent = search.target ? caption + ' · бюджет ' + money(search.target) : caption;
}

function renderDateCoverage(search, check) {
  const coverage = get('date-coverage');
  coverage.hidden = !isFlexible(search);
  if (coverage.hidden) return;
  const departures = departuresFor(search);
  const days = new Map((check?.range?.days ?? []).map(day => [day.departure, day]));
  const columns = ['Даты поездки', ...state.sources.map(source => source.name)].map(name => {
    const cell = node('th', '', name);
    cell.scope = 'col';
    return cell;
  });
  get('date-columns').replaceChildren(...columns);
  get('date-coverage-summary').textContent = 'Цены по датам · обработано ' + days.size + ' из ' + departures.length;
  const rows = departures.map(departure => {
    const route = exactForDeparture(search, departure);
    const row = node('tr');
    row.append(node('td', '', travelDates(route)));
    for (const source of state.sources) {
      const item = days.get(departure)?.results.find(result => sourceId(result.source) === source.id);
      const text = item?.offer ? money(item.offer.price, item.currency)
        : { empty: 'Нет вариантов', error: 'Сбой', blocked: 'Доступ ограничен' }[item?.status]
          || (canCheck(source, route) ? 'Не проверено' : 'Открыть сайт');
      const link = node('a', '', text);
      link.href = sourceUrl(source, route);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.setAttribute('aria-label', text + ' · ' + source.name + ' · ' + travelDates(route));
      const value = node('td');
      value.append(link);
      row.append(value);
    }
    return row;
  });
  get('date-rows').replaceChildren(...rows);
}

function historyOptions(select, options, label) {
  const value = select.value;
  select.replaceChildren(new Option(label, ''), ...[...options].map(([key, name]) => new Option(name, key)));
  select.value = options.has(value) ? value : '';
}

function historyPeriods(entries) {
  const savedRuns = new Map(state.history.map(check => [check.id, check.startedAt || check.checkedAt]));
  const runs = new Map();
  for (const item of entries) {
    const storedId = item.key.split('/')[0];
    const id = item.runId || storedId;
    if (!runs.has(id)) runs.set(id, { id, time: Date.parse(item.runAt || savedRuns.get(storedId) || item.checkedAt), rows: [] });
    runs.get(id).rows.push(item);
  }
  const timeValue = run => Number.isFinite(run.time) ? run.time : -Infinity;
  const months = new Map();
  for (const run of [...runs.values()].sort((a, b) => timeValue(b) - timeValue(a))) {
    const day = Number.isFinite(run.time) ? localDay.format(run.time) : '';
    const month = day.slice(0, 7);
    if (!months.has(month)) months.set(month, new Map());
    const days = months.get(month);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(run);
  }
  return [...months];
}

function historyCount(count, words) {
  return count + ' ' + (words[plural.select(count)] ?? words.many);
}

const countRuns = count => historyCount(count, { one: 'проверка', few: 'проверки', many: 'проверок' });
const countRows = count => historyCount(count, { one: 'запись', few: 'записи', many: 'записей' });

function historyGroup(level, id, label, count, expanded = false, subtitle = '') {
  const details = node('details', 'history-' + level);
  const key = level + ':' + id;
  details.dataset.historyGroup = key;
  details.open = historyExpansion.get(key) ?? expanded;
  const summary = node('summary');
  const title = node('span', 'history-group-label', label);
  if (subtitle) title.append(node('span', 'history-run-kind', subtitle));
  summary.append(title, node('span', 'history-group-count', count));
  details.append(summary);
  return details;
}

function historyRow(item) {
  const row = node('tr');
  const timestamp = node('td');
  const time = Date.parse(item.checkedAt);
  timestamp.append(node('strong', 'cell-primary', Number.isFinite(time) ? fullTime.format(time) : item.checkedAt || '—'),
    node('span', 'cell-secondary', item.kind));
  const route = node('td');
  route.append(node('strong', 'cell-primary', routeLabel({ from: item.route[0], to: item.route[1] })));
  if (item.departure) route.append(node('span', 'cell-secondary', travelDates(item)));
  if (item.adults) route.append(node('span', 'cell-secondary', item.adults + (item.adults === 1 ? ' взрослый' : ' взрослых')));
  const source = node('td');
  if (item.url) {
    const link = node('a', '', item.name);
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    source.append(link);
  } else {
    source.textContent = item.name;
  }
  const price = node('td');
  price.append(node('strong', 'cell-primary', item.price == null ? '—' : money(item.price, item.currency)));
  if (item.price != null) price.append(node('span', 'cell-secondary', item.unit));
  const result = node('td');
  result.append(node('span', 'cell-primary', item.status));
  if (item.note) result.append(node('span', 'cell-secondary', item.note));
  row.append(timestamp, route, source, price, result);
  return row;
}

function renderHistoryPeriods(entries) {
  const container = get('history-groups');
  for (const details of container.querySelectorAll('details')) {
    historyExpansion.set(details.dataset.historyGroup, details.open);
  }
  let totalRuns = 0;
  const months = historyPeriods(entries).map(([month, days], monthIndex) => {
    const runCount = [...days.values()].reduce((sum, runs) => sum + runs.length, 0);
    totalRuns += runCount;
    const monthLabel = month ? historyMonth.format(dateValue(month + '-01')) : 'Дата не указана';
    const monthGroup = historyGroup('month', month, monthLabel, countRuns(runCount), monthIndex === 0);
    const monthBody = node('div', 'history-month-body');
    for (const [day, runs] of days) {
      const dayLabel = day ? historyDay.format(dateValue(day)) : 'Неизвестный день';
      const dayGroup = historyGroup('day', day, dayLabel, countRuns(runs.length), day === days.keys().next().value);
      const dayBody = node('div', 'history-day-body');
      for (const run of runs) {
        const { query, kind } = run.rows[0];
        const timeLabel = Number.isFinite(run.time) ? historyTime.format(run.time) : 'Время не указано';
        const label = [timeLabel, routeLabel(query), travelDates(query)].join(' · ');
        const runGroup = historyGroup('run', run.id, label, countRows(run.rows.length), false, kind === 'Приложение' ? '' : kind);
        const table = get('history-table-template').content.firstElementChild.cloneNode(true);
        table.tBodies[0].replaceChildren(...run.rows.map(historyRow));
        table.setAttribute('aria-label', 'Результаты проверки ' + label);
        const tableWrap = node('div', 'table-wrap');
        tableWrap.append(table);
        runGroup.append(tableWrap);
        dayBody.append(runGroup);
      }
      dayGroup.append(dayBody);
      monthBody.append(dayGroup);
    }
    monthGroup.append(monthBody);
    return monthGroup;
  });
  const focused = document.activeElement?.parentElement?.dataset.historyGroup;
  container.replaceChildren(...months);
  if (focused) [...container.querySelectorAll('details')].find(group => group.dataset.historyGroup === focused)
    ?.firstElementChild.focus({ preventScroll: true });
  container.hidden = !entries.length;
  get('history-empty').hidden = !!entries.length;
  get('history-count').textContent = countRuns(totalRuns) + ' · ' + countRows(entries.length);
}

function renderHistory() {
  const queryFilter = get('history-query');
  const providerFilter = get('history-source');
  const all = state.historyRows;
  const queries = new Map(all.filter(item => item.query).map(item => [item.query.id, item.query]));
  if (!queries.has(selectedHistoryQuery)) selectedHistoryQuery = '';
  queryFilter.replaceChildren(new Option('Все запросы', ''), ...[...queries.values()].map(query => {
    const period = (query.departureEnd ? 'вылет ' : '') + travelDates(query);
    const extras = query.archive ? 'архив' : [
      query.departureEnd && query.stayDays != null ? query.stayDays + ' дн.' : '',
      query.checkedBag ? 'с багажом' : 'багаж необязателен',
      query.maxStops === 'any' ? '' : 'до ' + query.maxStops + ' пересадок',
    ].filter(Boolean).join(' · ');
    return new Option([routeLabel(query), period, query.adults + ' взр.', extras].filter(Boolean).join(' · '), query.id);
  }));
  queryFilter.value = selectedHistoryQuery;
  queryFilter.disabled = !queries.size;
  get('delete-history-direction').hidden = !selectedHistoryQuery;
  const entries = selectedHistoryQuery ? all.filter(item => item.query.id === selectedHistoryQuery) : all;
  historyOptions(providerFilter, new Map(entries.map(item => [item.id, item.name])), 'Все площадки');
  providerFilter.disabled = !entries.length;
  const rows = providerFilter.value ? entries.filter(item => providerFilter.value === item.id) : entries;
  const signature = JSON.stringify(rows);
  if (signature !== renderedHistory) {
    renderHistoryPeriods(rows);
    renderedHistory = signature;
  }
  const message = state.historyErrors?.length ? 'Некоторые снимки не удалось прочитать. ' : '';
  const warning = get('history-error');
  warning.textContent = (message + (state.exportError || '')).trim();
  warning.hidden = !warning.textContent;
}

function render() {
  renderSearchList();
  renderHistory();
  get('sources-error').hidden = !state.sourceError;
  get('sources-error').textContent = state.sourceError || '';
  const search = currentSearch();
  get('workspace').hidden = !search;
  get('no-search').hidden = !!search;
  get('edit-search').hidden = !search;
  if (!search) return;

  const ongoing = !!state.activeCheck || localCheck;
  const flexible = isFlexible(search);
  const thisRange = flexible && state.activeCheck === search.id;
  get('check-now').disabled = ongoing || !state.sources.some(source => canCheck(source, search));
  get('check-now').setAttribute('aria-busy', String(ongoing));
  get('check-label').textContent = ongoing ? 'Идёт проверка…' : 'Проверить сейчас';
  get('manual-open').disabled = ongoing || !state.sources.length;
  get('manual-open').hidden = flexible;
  get('stop-check').hidden = !thisRange;
  if (!thisRange) get('stop-check').disabled = false;
  get('edit-search').disabled = ongoing;
  const returnTrip = flexible ? search.stayDays != null : search.returnDate;
  const tripType = returnTrip ? 'Туда и обратно' : 'В одну сторону';
  get('route-type').textContent = flexible ? 'Гибкие даты · ' + tripType.toLowerCase() + ' · эконом' : tripType + ' · эконом';
  get('route-from').textContent = place(search.from);
  get('route-to').textContent = place(search.to);
  get('route-dates').textContent = (flexible ? 'Вылет ' : '') + travelDates(search)
    + (flexible && returnTrip ? ' · дней между вылетами: ' + search.stayDays : '');
  get('route-passengers').textContent = search.adults + (search.adults === 1 ? ' взрослый' : ' взрослых');
  get('route-baggage').textContent = search.checkedBag ? 'С багажом' : 'Любой багаж';

  const checks = checksFor(search);
  const views = Object.fromEntries(state.sources.map(({ id }) => [id, sourceView(id, checks)]));
  const range = checks[0]?.range;
  const yandex = state.sources.find(source => source.id === 'yandex-travel');
  const yandexHint = (localCheck || state.activeCheck === search.id) && yandex && canCheck(yandex, search)
    ? ' · если Яндекс попросит подтверждение, пройдите его в окне Edge'
    : '';
  if (range) {
    const label = { running: 'Проверяем даты', interrupted: 'Проверка прервана', cancelled: 'Проверка остановлена', complete: 'Проверка завершена' }[range.status];
    get('route-activity').textContent = label + ' · ' + range.days.length + ' из ' + range.total + yandexHint;
  } else {
    get('route-activity').textContent = ongoing ? 'Проверяем площадки в Edge' + yandexHint : checks[0] ? 'Последняя проверка ' + checkedAt(checks[0]) : 'Поиск запускается по кнопке';
  }
  renderOffers(search, views, checks[0]);
  renderDateCoverage(search, checks[0]);
}

const formField = name => searchForm.elements.namedItem(name);

function toggleDateMode() {
  const flexible = formField('dateMode').value === 'flexible';
  if (flexible && !formField('flexDeparture').value && formField('departure').value) {
    const departure = formField('departure').value;
    const end = new Date(departure.slice(0, 7) + '-01T00:00:00Z');
    end.setUTCMonth(end.getUTCMonth() + 1);
    const monthStart = departure.slice(0, 7) + '-01';
    formField('flexDeparture').value = monthStart < calendarDate() ? calendarDate() : monthStart;
    formField('departureEnd').value = addDays(end.toISOString().slice(0, 10), -1);
    formField('stayDays').value = formField('returnDate').value ? daysBetween(departure, formField('returnDate').value) : '';
  }
  get('exact-dates').hidden = flexible;
  get('flexible-dates').hidden = !flexible;
  for (const field of ['departure', 'returnDate']) formField(field).disabled = flexible;
  for (const field of ['flexDeparture', 'departureEnd', 'stayDays']) formField(field).disabled = !flexible;
  formField('departureEnd').min = formField('flexDeparture').value || calendarDate();
}

function searchDialog(search = null) {
  editingId = search?.id || null;
  const values = search || { ...defaultSearch, departure: '', returnDate: '', adults: 1 };
  searchForm.reset();
  fromField.set(values.from);
  toField.set(values.to);
  const exact = exactForDeparture(values);
  for (const field of ['departure', 'returnDate', 'adults', 'maxStops', 'target']) {
    formField(field).value = exact[field] ?? '';
  }
  if (isFlexible(values)) {
    formField('flexDeparture').value = values.departure;
    formField('departureEnd').value = values.departureEnd;
    formField('stayDays').value = values.stayDays ?? '';
  }
  formField('dateMode').value = isFlexible(values) ? 'flexible' : 'exact';
  formField('checkedBag').checked = values.checkedBag;
  formField('departure').min = calendarDate();
  formField('returnDate').min = values.departure || calendarDate();
  formField('flexDeparture').min = calendarDate();
  toggleDateMode();
  get('search-form-title').textContent = search ? 'Настройки поиска' : 'Добавить поиск';
  get('delete-search').hidden = !search;
  setFormError('search-error');
  get('search-dialog').showModal();
}

searchForm.querySelectorAll('input[name="dateMode"]').forEach(input => input.addEventListener('change', toggleDateMode));
formField('flexDeparture').addEventListener('change', toggleDateMode);
get('search-form').elements.namedItem('departure').addEventListener('change', event => {
  searchForm.elements.namedItem('returnDate').min = event.target.value || calendarDate();
});
get('add-search').addEventListener('click', () => searchDialog());
get('empty-add').addEventListener('click', () => searchDialog());
get('edit-search').addEventListener('click', () => searchDialog(currentSearch()));
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => get(button.dataset.close).close()));

const downloadDialog = get('history-download-dialog');
const downloadForm = get('history-download-form');
const downloadSubmit = get('history-download-save');
const downloadCancel = get('history-download-cancel');
const downloadProgress = get('history-download-progress');
const downloadStatus = get('history-download-status');
const historyFolder = downloadForm.elements.namedItem('folder');
const folderDialog = get('history-folder-dialog');
const pickerPath = get('folder-picker-path');
const pickerList = get('folder-picker-list');
const pickerParent = get('folder-picker-parent');
const pickerSelect = get('folder-picker-select');
let pickerLocation;
let folderRequest = 0;

async function browseHistoryFolder(path = '', computer = false) {
  const request = ++folderRequest;
  const previousPath = pickerPath.value;
  setFormError('folder-picker-error');
  pickerSelect.disabled = true;
  pickerList.setAttribute('aria-busy', 'true');
  try {
    const query = computer ? '?computer=1' : path ? '?folder=' + encodeURIComponent(path) : '';
    const result = await api('/api/history/folders' + query);
    if (request !== folderRequest || !folderDialog.open || pickerPath.value !== previousPath) return;
    pickerLocation = result;
    pickerPath.value = result.folder || '';
    pickerSelect.disabled = !result.folder;
    pickerParent.disabled = !result.folder;
    pickerList.setAttribute('aria-label', result.folder ? 'Папки в текущем расположении' : 'Диски компьютера');
    const entries = result.directories.map(({ name, path }) => {
      const button = node('button', 'folder-entry', name);
      button.type = 'button';
      button.addEventListener('click', () => void browseHistoryFolder(path));
      return button;
    });
    pickerList.replaceChildren(...(entries.length ? entries : [node('p', 'folder-list-note', result.folder ? 'Нет вложенных папок' : 'Нет доступных дисков')]));
    pickerList.scrollTop = 0;
  } catch (error) {
    if (request === folderRequest && folderDialog.open) setFormError('folder-picker-error', error.message);
  } finally {
    if (request === folderRequest) pickerList.removeAttribute('aria-busy');
  }
}

get('browse-history-folder').addEventListener('click', () => {
  pickerLocation = null;
  pickerPath.value = historyFolder.value.trim();
  pickerParent.disabled = true;
  pickerList.replaceChildren(node('p', 'folder-list-note', 'Загружаем папки…'));
  folderDialog.showModal();
  void browseHistoryFolder(pickerPath.value);
});
get('history-folder-navigation').addEventListener('submit', event => {
  event.preventDefault();
  void browseHistoryFolder(pickerPath.value.trim());
});
get('folder-picker-downloads').addEventListener('click', () => void browseHistoryFolder());
get('folder-picker-computer').addEventListener('click', () => void browseHistoryFolder('', true));
pickerParent.addEventListener('click', () => {
  if (pickerLocation) void browseHistoryFolder(pickerLocation.parent || '', !pickerLocation.parent);
});
pickerPath.addEventListener('input', () => {
  pickerSelect.disabled = !pickerLocation?.folder || pickerPath.value !== pickerLocation.folder;
});
pickerSelect.addEventListener('click', () => {
  if (!pickerLocation?.folder) return;
  historyFolder.value = pickerLocation.folder;
  setFormError('history-download-error');
  folderDialog.close();
});

get('history-download').addEventListener('click', async () => {
  setFormError('history-download-error');
  downloadStatus.hidden = true;
  downloadDialog.showModal();
  if (historyFolder.value) return;
  try {
    const initial = await api('/api/history/folders');
    if (downloadDialog.open && !historyFolder.value) historyFolder.value = initial.folder;
  } catch {
    // The picker also works from an empty path and reports errors in its own dialog.
  }
});
downloadDialog.addEventListener('cancel', event => {
  if (downloadSubmit.disabled) event.preventDefault();
});
downloadForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (downloadSubmit.disabled) return;
  const format = downloadForm.elements.namedItem('format').value;
  const folder = historyFolder.value.trim();
  setFormError('history-download-error');
  downloadSubmit.disabled = downloadCancel.disabled = true;
  downloadProgress.hidden = false;
  try {
    const { name } = await api('/api/history/save', 'POST', { format, folder });
    downloadDialog.close();
    downloadStatus.textContent = 'Файл сохранён · ' + name + ' · ' + folder;
    downloadStatus.hidden = false;
  } catch (error) {
    setFormError('history-download-error', error.message);
  } finally {
    downloadProgress.hidden = true;
    downloadSubmit.disabled = downloadCancel.disabled = false;
    if (downloadDialog.open) downloadSubmit.focus();
  }
});

get('history-query').addEventListener('change', event => {
  selectedHistoryQuery = event.target.value;
  get('history-source').value = '';
  renderHistory();
});
get('history-source').addEventListener('change', renderHistory);
document.querySelector('.history-nav').addEventListener('click', () => {
  selectedHistoryQuery = '';
  get('history-source').value = '';
  renderHistory();
});

searchForm.addEventListener('submit', async event => {
  event.preventDefault();
  setFormError('search-error');
  const button = event.submitter;
  const fields = Object.fromEntries(new FormData(searchForm));
  fields.from = fromField.value();
  fields.to = toField.value();
  if (!fields.from || !fields.to) return setFormError('search-error', 'Выберите город или аэропорт из подсказок либо введите трёхбуквенный код.');
  if (fields.dateMode === 'flexible') fields.departure = fields.flexDeparture;
  button.disabled = true;
  try {
    const search = await api('/api/searches', 'POST', { ...fields, checkedBag: !!fields.checkedBag, id: editingId });
    currentId = search.id;
    get('search-dialog').close();
    await refresh();
    setNotice('Параметры поиска сохранены.');
  } catch (error) {
    if (get('search-dialog').open) setFormError('search-error', error.message);
    else setNotice(error.message, true);
  } finally {
    button.disabled = false;
  }
});

const deleteDialog = get('delete-dialog');
const confirmDelete = get('confirm-delete');
const cancelDelete = get('cancel-delete');
let directionToDelete;

function confirmDirectionDeletion(route) {
  if (!route) return;
  const { from, to } = route;
  directionToDelete = { from, to };
  get('delete-route').textContent = place(from) + ' (' + from + ') → ' + place(to) + ' (' + to + ')';
  setFormError('delete-error');
  deleteDialog.showModal();
}

get('delete-search').addEventListener('click', () => {
  confirmDirectionDeletion(state.searches.find(search => search.id === editingId));
});
get('delete-history-direction').addEventListener('click', () => {
  confirmDirectionDeletion(state.historyRows.find(row => row.query.id === selectedHistoryQuery)?.query);
});
deleteDialog.addEventListener('cancel', event => {
  if (confirmDelete.disabled) event.preventDefault();
});

get('delete-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (confirmDelete.disabled || !directionToDelete) return;
  const route = directionToDelete;
  setFormError('delete-error');
  confirmDelete.disabled = cancelDelete.disabled = true;
  try {
    const { exportError } = await api('/api/directions/delete', 'POST', { ...route, confirm: true });
    const wasInSettings = get('search-dialog').open;
    deleteDialog.close();
    if (wasInSettings) get('search-dialog').close();
    const stillSelected = state.historyRows.find(row => row.query.id === selectedHistoryQuery);
    if (stillSelected && directionKey(stillSelected.query) === directionKey(route)) selectedHistoryQuery = '';
    setNotice('Направление и его история удалены.' + (exportError ? ' ' + exportError : ''), !!exportError);
    await refresh();
    const focus = wasInSettings ? (currentSearch() ? 'edit-search' : 'empty-add')
      : (state.historyRows.length ? 'history-query' : 'add-search');
    get(focus).focus({ preventScroll: true });
  } catch (error) {
    if (deleteDialog.open) setFormError('delete-error', error.message);
    else setNotice('Направление удалено. Не удалось обновить страницу. ' + error.message, true);
  } finally {
    confirmDelete.disabled = cancelDelete.disabled = false;
  }
});

get('check-now').addEventListener('click', async () => {
  const search = currentSearch();
  if (!search || state.activeCheck || localCheck) return;
  localCheck = true;
  render();
  setNotice('');
  try {
    const check = await api('/api/checks', 'POST', { id: search.id });
    if (check.range) {
      get('date-coverage').open = true;
      return;
    }
    const found = check.results.filter(item => item.status === 'found').length;
    const failures = check.results.filter(item => ['blocked', 'error'].includes(item.status)).length;
    let message = found ? 'Проверка завершена. Результаты сохранены.' : 'На проверенных площадках подходящих предложений нет.';
    if (failures) message = found
      ? 'Частичная проверка. Результаты доступной площадки сохранены.'
      : 'Свежих предложений получить не удалось. Статус каждой площадки указан ниже.';
    setNotice(message, failures === check.results.length);
  } catch (error) {
    setNotice(error.message, true);
  } finally {
    localCheck = false;
    await refresh().catch(error => setNotice(error.message, true));
  }
});

get('stop-check').addEventListener('click', async event => {
  event.currentTarget.disabled = true;
  try {
    await api('/api/checks/stop', 'POST');
    await refresh();
  } catch (error) {
    setNotice(error.message, true);
    await refresh().catch(() => {});
  }
});

const manualSource = manualForm.elements.namedItem('source');
function updateManualCurrency() {
  const source = state.sources.find(source => source.id === manualSource.value);
  get('manual-price-label').textContent = source ? 'Цена, ' + source.currency : 'Цена';
  manualForm.elements.namedItem('priceBasis').value = source?.unit.toLowerCase() === 'пассажир' ? 'person' : 'total';
}
manualSource.addEventListener('change', updateManualCurrency);
get('manual-open').addEventListener('click', () => {
  manualForm.reset();
  setFormError('manual-error');
  manualSource.replaceChildren(...state.sources.map(source => new Option(source.name, source.id)));
  updateManualCurrency();
  get('manual-dialog').showModal();
});

manualForm.addEventListener('submit', async event => {
  event.preventDefault();
  setFormError('manual-error');
  const button = event.submitter;
  const fields = Object.fromEntries(new FormData(manualForm));
  button.disabled = true;
  try {
    await api('/api/checks/manual', 'POST', { ...fields, id: currentId, checkedBag: !!fields.checkedBag });
    get('manual-dialog').close();
    await refresh();
    setNotice('Цена добавлена в историю.');
  } catch (error) {
    if (get('manual-dialog').open) setFormError('manual-error', error.message);
    else setNotice(error.message, true);
  } finally {
    button.disabled = false;
  }
});

refresh().catch(error => setNotice(error.message, true));
loadPlaces().then(() => {
  fromField.refresh();
  toField.refresh();
  renderedHistory = '';
  render();
}).catch(() => {});
