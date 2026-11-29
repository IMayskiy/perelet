export const sourceId = id => id === 'trip' ? 'trip.com' : id;
export const directionKey = ({ from, to }) => from + '-' + to;

export const defaultSearch = {
  from: 'MOW', to: 'HAN', departure: '2027-06-07', returnDate: '2027-06-22',
  adults: 2, checkedBag: true, maxStops: 'any', target: null,
};

export const placeNames = {
  MOW: 'Москва', HAN: 'Ханой', SVO: 'Шереметьево', DME: 'Домодедово',
  VKO: 'Внуково', ZIA: 'Жуковский', PEK: 'Пекин', PKX: 'Пекин',
};

export class InputError extends Error {}

function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export function calendarDate(date = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function addDays(value, days) {
  const date = new Date(value + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function daysBetween(first, last) {
  return (Date.parse(last) - Date.parse(first)) / 86400000;
}

export function isFlexible(search) {
  return Boolean(search.departureEnd);
}

export function exactForDeparture(search, departure = search.departure) {
  if (!isFlexible(search)) return search;
  const { departureEnd, stayDays, ...common } = search;
  return { ...common, departure, returnDate: stayDays == null ? '' : addDays(departure, stayDays) };
}

export function departuresFor(search) {
  if (!isFlexible(search)) return [search.departure];
  return Array.from({ length: daysBetween(search.departure, search.departureEnd) + 1 }, (_, index) => addDays(search.departure, index));
}

export function validateSearch(input, today = calendarDate()) {
  const from = String(input?.from ?? '').trim().toUpperCase();
  const to = String(input?.to ?? '').trim().toUpperCase();
  const departure = String(input?.departure ?? '');
  const flexible = input?.dateMode === 'flexible' || Boolean(input?.departureEnd);
  const departureEnd = flexible ? String(input?.departureEnd ?? '') : '';
  const stayDays = flexible && input?.stayDays != null && input.stayDays !== '' ? Number(input.stayDays) : null;
  const returnDate = flexible ? '' : String(input?.returnDate ?? '');
  const adults = Number(input?.adults);
  const checkedBag = input?.checkedBag === true;
  const maxStops = String(input?.maxStops ?? 'any');
  const target = input?.target == null || input.target === '' ? null : Number(input.target);

  if (![from, to].every(code => /^[A-Z]{3}$/.test(code)) || from === to) {
    throw new InputError('Введите разные трёхбуквенные коды городов или аэропортов.');
  }
  if (!isDate(departure) || departure < today) throw new InputError('Укажите сегодняшнюю или будущую дату вылета.');
  if (flexible && (!isDate(departureEnd) || departureEnd < departure || daysBetween(departure, departureEnd) >= 31)) {
    throw new InputError('Укажите период вылета до 31 дня включительно.');
  }
  if (stayDays !== null && (!Number.isInteger(stayDays) || stayDays < 0 || stayDays > 364)) {
    throw new InputError('Укажите целое число дней между вылетами или оставьте поле пустым.');
  }
  if (returnDate && (!isDate(returnDate) || returnDate < departure)) {
    throw new InputError('Выберите дату возвращения не раньше вылета.');
  }
  const lastDate = flexible ? addDays(departureEnd, stayDays ?? 0) : returnDate || departure;
  if (lastDate > addDays(today, 364)) {
    throw new InputError('Выберите даты в пределах ближайших 365 календарных дней.');
  }
  if (!Number.isInteger(adults) || adults < 1 || adults > 9) throw new InputError('Укажите от 1 до 9 взрослых.');
  if (!['any', '0', '1'].includes(maxStops)) throw new InputError('Выберите допустимое число пересадок.');
  if (target !== null && (!Number.isInteger(target) || target < 1 || target > 99999999)) {
    throw new InputError('Укажите положительный бюджет целым числом в рублях.');
  }
  const search = { from, to, departure, returnDate, adults, checkedBag, maxStops, target };
  return flexible ? { ...search, departureEnd, stayDays } : search;
}

export function sourceUrl(source, search) {
  const base = new URL(source.url);
  const compactDate = date => date ? date.slice(8, 10) + date.slice(5, 7) : '';
  if (source.id === 'aviasales') {
    base.pathname = '/search/' + search.from + compactDate(search.departure) + search.to + compactDate(search.returnDate) + search.adults;
    base.search = '';
  } else if (source.id === 'trip.com') {
    const params = new URLSearchParams({
      dcity: search.from.toLowerCase(), acity: search.to.toLowerCase(), ddate: search.departure,
      triptype: search.returnDate ? 'rt' : 'ow', class: 'y', quantity: String(search.adults),
      childqty: '0', babyqty: '0', locale: base.searchParams.get('locale') || 'ru-RU', curr: source.currency,
    });
    if (search.returnDate) params.set('rdate', search.returnDate);
    base.pathname = '/flights/showfarefirst';
    base.search = params;
  } else if (source.id === 'onetwotrip') {
    base.pathname = '/ru/f/search/' + compactDate(search.departure) + search.from + search.to + compactDate(search.returnDate);
    base.search = new URLSearchParams({ sc: 'E', p: search.adults + '_0_0' });
  } else if (source.id === 'tutu' && hasAutomaticRoute(source, search)) {
    const url = new URL(source.searchUrl);
    const from = source.routeCodes[search.from];
    const to = source.routeCodes[search.to];
    const tutuDate = date => compactDate(date) + date.slice(0, 4);
    url.pathname = '/f/' + from.slug + '/' + to.slug + '/';
    url.searchParams.set('class', 'Y');
    url.searchParams.set('travelers', String(search.adults));
    url.searchParams.set('route[0]', [from.code, tutuDate(search.departure), to.code].join('-'));
    if (search.returnDate) url.searchParams.set('route[1]', [to.code, tutuDate(search.returnDate), from.code].join('-'));
    return url.href;
  } else if (source.id === 'yandex-travel' && hasAutomaticRoute(source, search)) {
    const url = new URL(source.searchUrl);
    url.search = new URLSearchParams({
      fromId: source.routeCodes[search.from].code, toId: source.routeCodes[search.to].code,
      when: search.departure, adult_seats: String(search.adults), children_seats: '0', infant_seats: '0',
      klass: 'economy', oneway: search.returnDate ? '2' : '1', salesChannel: 'B2C',
    });
    if (search.returnDate) url.searchParams.set('return_date', search.returnDate);
    return url.href;
  }
  return base.href;
}

export function hasAutomaticRoute(source, search) {
  if (!['tutu', 'yandex-travel'].includes(source.id)) return true;
  return Boolean(source.searchUrl && source.routeCodes?.[search.from] && source.routeCodes?.[search.to]);
}

export function matchingOffer(offer, search) {
  return Number.isSafeInteger(offer.price) && offer.price > 0
    && offer.legs.length === (search.returnDate ? 2 : 1)
    && offer.legs.every(leg => /^[A-Z]{3}$/.test(leg.from) && /^[A-Z]{3}$/.test(leg.to))
    && offer.legs[0].date === search.departure
    && (!search.returnDate || offer.legs[1].date === search.returnDate)
    && (!search.checkedBag || offer.baggage === 'included')
    && (search.maxStops === 'any' || offer.legs.every(leg => leg.stops !== null && leg.stops <= Number(search.maxStops)));
}

export function searchKey(search) {
  const { from, to, departure, returnDate, adults, checkedBag, maxStops } = search;
  const parts = [from, to, departure, returnDate, adults, checkedBag, maxStops];
  if (isFlexible(search)) parts.push(search.departureEnd, search.stayDays ?? 'one-way');
  return parts.join('|');
}
