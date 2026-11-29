import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server.mjs';
import { addDays, calendarDate, defaultSearch, departuresFor, exactForDeparture, InputError, sourceUrl, validateSearch } from '../lib/search.mjs';
import { parseAviasales, parseTrip, supportsAutomatic } from '../lib/flight-pages.mjs';
import { parseSources, readSources } from '../lib/sources.mjs';
import { groupHistory, historyCsv, historyQuery, readProjectHistory } from '../lib/history.mjs';
import { oneTwoTripCard, tutuOffer, yandexOffer } from '../lib/vendor-results.mjs';

test('Both links preserve Moscow airports, exact dates and passenger count', () => {
  const search = validateSearch(defaultSearch, '2026-11-20');
  const sources = readSources();
  const trip = new URL(sourceUrl(sources.find(source => source.id === 'trip.com'), search));
  assert.equal(trip.hostname, 'ru.trip.com');
  assert.equal(trip.searchParams.get('dcity'), 'mow');
  assert.equal(trip.searchParams.get('rdate'), '2027-06-22');
  assert.equal(trip.searchParams.get('quantity'), '2');
  assert.equal(sourceUrl(sources.find(source => source.id === 'aviasales'), search), 'https://www.aviasales.ru/search/MOW0706HAN22062');
});

test('CSV supplies the source name and URL, including quoted names', () => {
  const [source] = parseSources('\uFEFFid,name,url,unit,currency\r\naviasales,"Название, ""тест""",https://test.example/?params=STW1,пассажир,RUB\r\n');
  assert.equal(source.name, 'Название, "тест"');
  assert.equal(sourceUrl(source, defaultSearch), 'https://test.example/search/MOW0706HAN22062');
  assert.throws(() => parseSources('id,name,url,unit,currency\nabc,Тест,javascript:alert(1),пассажир,RUB'));
});

test('Yandex opens the configured route with exact dates and extracts only a clearly labeled party total', () => {
  const yandex = readSources().find(source => source.id === 'yandex-travel');
  const link = new URL(sourceUrl(yandex, defaultSearch));
  assert.equal(link.pathname, '/avia/search/result/');
  assert.deepEqual(['fromId', 'toId', 'when', 'return_date', 'adult_seats'].map(key => link.searchParams.get(key)),
    ['c213', 'c10552', '2027-06-07', '2027-06-22', '2']);
  assert.equal(supportsAutomatic(yandex, defaultSearch), true);
  assert.equal(supportsAutomatic(yandex, { ...defaultSearch, from: 'STW' }), false);
  const card = { price: '123\u202f082 ₽', text: [
    'лучшая цена', 'Air China', '18:10', '13 ч 45 м', '11:55', '8 июня', 'Шереметьево', 'SVO',
    'PEK 2 ч 20 м', 'Нойбей', 'HAN', '04:30', '16 ч 50 м', '17:20', 'Нойбей', 'HAN',
    'PEK 4 ч 45 м', 'Шереметьево', 'SVO', 'Ручная кладь 1×5 кг', 'С багажом', '123\u202f082 ₽', 'цена за всех пассажиров',
  ].join('\n') };
  const offer = yandexOffer(card, defaultSearch);
  assert.equal(offer.price, 123082);
  assert.equal(offer.carrier, 'Air China');
  assert.equal(offer.baggage, 'included');
  assert.deepEqual(offer.legs.map(leg => [leg.from, leg.to, leg.date, leg.arrivalDate, leg.stops]), [
    ['SVO', 'HAN', '2027-06-07', '2027-06-08', 1], ['HAN', 'SVO', '2027-06-22', '2027-06-22', 1],
  ]);
  assert.equal(yandexOffer({ ...card, text: card.text.replace('С багажом\n', '') }, defaultSearch).baggage, 'unknown');
  assert.equal(yandexOffer({ ...card, text: card.text.replace('за всех пассажиров', 'за одного') }, defaultSearch), null);
});

test('History lists all stored offers and leaves failed prices empty', () => {
  const state = { history: [{
    id: 'one', parameters: defaultSearch, startedAt: '2026-11-22T20:12:00.000Z', checkedAt: '2026-11-22T20:13:03.940Z',
    results: [{ source: 'trip', status: 'found', offers: [{ price: 100001 }, { price: 100002 }] },
      { source: 'aviasales', status: 'error', offers: [], message: '=1+1', checkedAt: '2026-11-22T20:13:00.000Z' }],
  }] };
  const { rows } = readProjectHistory(state, readSources());
  assert.deepEqual(rows.map(row => [row.id, row.price]), [['trip.com', 100001], ['trip.com', 100002], ['aviasales', null]]);
  assert.ok(rows.every(row => row.unit === 'за всех'));
  assert.ok(rows.every(row => row.runId === 'app:one' && row.runAt === state.history[0].startedAt));
  assert.equal(rows[2].checkedAt, '2026-11-22T20:13:00.000Z');
  assert.match(historyCsv(rows), /"Сбой проверки";"Приложение";"'=1\+1"/);
});

test('Each distinct search has its own history group, including archived and flexible searches', () => {
  const base = historyQuery(defaultSearch);
  const rows = [
    { query: base, price: 2 }, { query: historyQuery({ ...defaultSearch, target: 999 }), price: 1 },
    { query: historyQuery({ ...defaultSearch, adults: 1 }), price: 3 },
    { query: historyQuery({ ...defaultSearch, checkedBag: false }), price: 4 },
    { query: historyQuery({ ...defaultSearch, departureEnd: '2027-06-09', returnDate: '', stayDays: 15 }), price: 5 },
    { query: historyQuery(defaultSearch, true), price: 6 },
  ];
  assert.deepEqual(groupHistory(rows).map(group => group.rows.map(row => row.price)), [[2, 1], [3], [4], [5], [6]]);
});

test('History folders list directories and exports preserve existing files in the selected folder', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tickets-vietnam-save-'));
  const file = join(directory, 'state.json');
  const folder = join(directory, 'Выгрузки');
  const destination = join(folder, 'history.csv');
  const second = join(folder, 'history (1).csv');
  await mkdir(folder);
  const server = createApp({ file });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await unlink(file);
    for (const saved of [destination, second]) await unlink(saved).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(folder);
    await rmdir(directory);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const save = body => fetch(base + '/api/history/save', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const listing = await (await fetch(base + '/api/history/folders?folder=' + encodeURIComponent(directory))).json();
  assert.deepEqual(listing.directories.map(entry => entry.name), ['Выгрузки']);
  assert.equal((await save({ format: 'pdf', folder })).status, 400);
  assert.equal((await save({ format: 'csv', folder: 'relative-folder' })).status, 400);
  assert.equal((await save({ format: 'csv', folder: file })).status, 400);
  await assert.rejects(readFile(destination), { code: 'ENOENT' });
  await writeFile(destination, 'existing');
  assert.deepEqual(await (await save({ format: 'csv', folder })).json(), { name: 'history (1).csv' });
  const download = await fetch(base + '/history.csv');
  assert.equal(await readFile(destination, 'utf8'), 'existing');
  assert.deepEqual(await readFile(second), Buffer.from(await download.arrayBuffer()));
});

test('Confirmed direction deletion removes saved searches and history, including old queries, without reimporting archive rows', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tickets-vietnam-delete-'));
  const file = join(directory, 'state.json');
  const archiveDirectory = join(directory, 'snapshots');
  const snapshot = join(archiveDirectory, 'past.json');
  const historyFile = join(directory, 'history.csv');
  const departure = calendarDate();
  const route = { ...defaultSearch, departure, returnDate: '' };
  const reverse = { ...route, from: route.to, to: route.from };
  const saved = [
    { id: 'a', ...route },
    { id: 'b', ...route, departure: addDays(departure, 1) },
    { id: 'c', ...reverse },
  ];
  const checkedAt = '2026-11-20T20:01:22.000Z';
  const history = [...saved, { id: 'previous-search', ...route }].map(search => ({
    id: 'check-' + search.id, searchId: search.id, parameters: search, checkedAt,
    results: [{ source: 'trip.com', status: 'found', offers: [{ price: 120000 }] }],
  }));
  const archive = JSON.stringify({
    route: { origin: route.from, destination: route.to, departure_date: route.departure, adults: 2, cabin: 'economy' },
    checked_at: checkedAt, observations: [{ id: 'trip.com', price: 100000, status: 'ok' }],
  });
  await mkdir(archiveDirectory);
  await writeFile(file, JSON.stringify({ searches: saved, history }));
  await writeFile(snapshot, archive);
  const server = createApp({ file, archiveDirectory, historyFile });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await Promise.all([file, snapshot, historyFile].map(path => unlink(path)));
    await rmdir(archiveDirectory);
    await rmdir(directory);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body) => fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const target = { from: route.from, to: route.to };
  assert.equal((await post('/api/directions/delete', target)).status, 400);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).history.length, 4);
  assert.equal((await post('/api/directions/delete', { ...target, confirm: true })).status, 200);
  assert.equal((await post('/api/directions/delete', { ...target, confirm: true })).status, 404);
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(stored.searches.map(search => search.id), ['c']);
  assert.deepEqual(stored.history.map(check => check.id), ['check-c']);
  assert.equal(await readFile(snapshot, 'utf8'), archive);
  assert.deepEqual(readProjectHistory(stored, readSources(), archiveDirectory).rows.map(row => row.route), [[reverse.from, reverse.to]]);
  assert.doesNotMatch(await readFile(historyFile, 'utf8'), /"MOW";"HAN"/);
  const recreated = await post('/api/searches', route);
  assert.equal(recreated.status, 200);
  const { id } = await recreated.json();
  assert.equal((await post('/api/checks/manual', { id, source: 'trip.com', price: 95000, checkedBag: true })).status, 200);
  const updated = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(readProjectHistory(updated, readSources(), archiveDirectory).rows.map(row => row.price), [95000, 120000]);
});

test('Tutu uses the displayed total for the requested party and distinguishes checked baggage', () => {
  const source = readSources().find(item => item.id === 'tutu');
  const link = new URL(sourceUrl(source, defaultSearch));
  assert.equal(link.host, 'avia.tutu.ru');
  assert.equal(link.searchParams.get('route[1]'), '452-22062027-491');
  assert.equal(link.searchParams.get('travelers'), '2');
  const card = {
    price: '130 ⁠752 ₽', tariff: '130 ⁠752 ₽\nс багажом, за двоих\nВыбрать билет',
    baggage: '20 кг × 2', carriers: ['Air China'],
    legs: [
      { departure: '7 июн, пн', arrival: '8 июн, вт', from: 'Шереметьево', to: 'Нойбай', time: '19:30', arrivalTime: '11:55', transfers: '1 пересадка' },
      { departure: '22 июн, вт', arrival: '22 июн, вт', from: 'Нойбай', to: 'Шереметьево', time: '04:30', arrivalTime: '15:45', transfers: 'Прямой' },
    ],
  };
  const result = tutuOffer(card, defaultSearch);
  assert.equal(result.price, 130752);
  assert.equal(result.baggage, 'included');
  assert.equal(result.legs[0].arrivalDate, '2027-06-08');
  assert.equal(result.legs[1].stops, 0);
  assert.equal(tutuOffer({ ...card, tariff: 'с багажом, за одного' }, defaultSearch), null);
  assert.equal(tutuOffer({ ...card, tariff: 'без багажа, за двоих' }, defaultSearch).baggage, 'excluded');
});

test('OneTwoTrip accepts the confirmed total for two travelers and keeps the intermediate fare separate', () => {
  const outbound = 'Sichuan Airlines\nДетали\n21:55\nSVO\n20 ч 5 мин в пути\nЧэнду 10 ч 5 мин\n2 мар\n22:00\nHAN\nС багажом: 23 кг\n122 542 ₽\nТуда-обратно за всех';
  const inbound = 'Air China\nДетали\n02:50\nHAN\n18 ч 50 мин в пути\nХанчжоу 3 ч 10 мин\nПекин 1 ч 55 мин\n17:40\nSVO\nС багажом: 23 кг\n+0 ₽\nИтого за всех: 122 542 ₽';
  assert.equal(oneTwoTripCard(outbound, '2027-03-01', 2, 'return'), null);
  assert.equal(oneTwoTripCard(outbound, '2027-03-01', 2, 'outbound').leg.arrivalDate, '2027-03-02');
  const observed = oneTwoTripCard(inbound, '2027-03-14', 2, 'return');
  assert.deepEqual([observed.price, observed.included, observed.leg.stops], [122542, true, 2]);
  assert.equal(oneTwoTripCard(inbound.replace('Итого за всех', 'Итого'), '2027-03-14', 2, 'return'), null);
  const single = 'Pobeda\nДетали\n12:10\nSTW\n3 ч 20 мин в пути\nПрямой\n15:30\nSVO\nБез багажа\n9 926 ₽\nС багажом: 10 кг\n13 205 ₽';
  assert.equal(oneTwoTripCard(single, '2026-12-30', 1, 'single').price, 9926);
  assert.equal(oneTwoTripCard(single, '2026-12-30', 1, 'single', true).price, 13205);
  assert.equal(oneTwoTripCard(single, '2026-12-30', 2, 'single'), null);
});

test('Validation rejects impossible, past and ambiguous dates', () => {
  for (const dates of [
    { departure: '2027-02-30' }, { departure: '2026-11-19' }, { returnDate: '2027-06-06' },
    { departure: '2027-11-20', returnDate: '2027-11-25' },
  ]) {
    assert.throws(() => validateSearch({ ...defaultSearch, ...dates }, '2026-11-20'), InputError);
  }
});

test('Flexible dates include both ends and preserve the stay across months', () => {
  const form = { ...defaultSearch, dateMode: 'flexible', departure: '2027-06-01', departureEnd: '2027-06-30', stayDays: 15 };
  const search = validateSearch(form, '2026-11-20');
  assert.equal(departuresFor(search).length, 30);
  assert.equal(departuresFor(search).at(-1), '2027-06-30');
  assert.equal(exactForDeparture(search, '2027-06-30').returnDate, '2027-07-15');
  assert.equal(exactForDeparture(validateSearch({ ...form, stayDays: '' }, '2026-11-20')).returnDate, '');
  assert.throws(() => validateSearch({ ...form, departureEnd: '2027-07-02' }, '2026-11-20'), InputError);
});

test('Trip uses the round-trip total and preserves next-day arrival', () => {
  const outbound = {
    carrier: 'Air China', stopText: '1 пересадка', airports: ['SVO', 'PEK', 'HAN'], baggageIncluded: true,
    times: ['2027-06-07 19:30:00', '2027-06-08 11:55:00'],
  };
  const inbound = {
    carrier: 'Air China', stopText: '1 пересадка', airports: ['HAN', 'PEK', 'SVO'], baggageIncluded: true,
    times: ['2027-06-22 04:30:00', '2027-06-22 15:45:00'], total: 'Туда и обратно — цена: 114 376 ₽',
  };
  const [offer] = parseTrip([inbound], defaultSearch, outbound);
  assert.equal(offer.price, 114376);
  assert.equal(offer.legs[0].arrivalDate, '2027-06-08');
  assert.equal(offer.legs[1].time, '04:30');
  assert.equal(parseTrip([inbound], { ...defaultSearch, maxStops: '0' }, outbound).length, 0);
  assert.equal(parseTrip([{ ...inbound, baggageIncluded: false }], defaultSearch, outbound).length, 0);
});

test('Aviasales checks the exact dates and baggage for each adult', () => {
  const incoming = { departure: '04:30\nХаной\n22 июн 2027, вт', arrival: '15:45\nМосква\n22 июн 2027, вт', from: 'HAN', to: 'SVO', via: ['PEK'] };
  const card = {
    price: '123 614 ₽', baggage: 'Багаж 23 кг — 2 шт\nРучная кладь 5 кг — 2 шт', carriers: ['CA', 'CA'],
    legs: [
      { departure: '19:30\nМосква\n7 июн 2027, пн', arrival: '11:55\nХаной\n8 июн 2027, вт', from: 'SVO', to: 'HAN', via: ['PEK'] },
      incoming,
    ],
  };
  const [offer] = parseAviasales([card, card], defaultSearch);
  assert.equal(offer.price, 123614);
  assert.equal(offer.carrier, 'Air China');
  assert.equal(offer.baggage, 'included');
  assert.equal(parseAviasales([{ ...card, baggage: 'Ручная кладь 5 кг' }], defaultSearch).length, 0);
  const extraBaggage = { ...card, baggage: '140 053 ₽ с багажом 25 кг — 2 шт' };
  assert.equal(parseAviasales([extraBaggage], defaultSearch)[0].price, 140053);
  assert.equal(parseAviasales([extraBaggage], { ...defaultSearch, checkedBag: false })[0].baggage, 'unknown');
  assert.equal(parseAviasales([{ ...card, legs: [card.legs[0], { ...incoming, departure: '04:30\nХаной\n23 июн 2027' }] }], defaultSearch).length, 0);
});

test('A failed source preserves the prior check and a manual price survives restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tickets-vietnam-test-'));
  const file = join(directory, 'state.json');
  const server = createApp({ file, check: async () => [
    { source: 'trip', status: 'empty', offers: [] },
    { source: 'aviasales', status: 'blocked', offers: [], message: 'Доступ ограничен.' },
  ] });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await unlink(file);
    await rmdir(directory);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (path, body) => fetch(base + path, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const saved = await request('/api/searches', { ...defaultSearch, departure: calendarDate(), returnDate: '' });
  assert.equal(saved.status, 200);
  const { id } = await saved.json();
  const started = await request('/api/checks', { id });
  assert.equal(started.status, 200);
  const after = await (await request('/api/state')).json();
  assert.deepEqual(after.history[0].results.map(result => result.status), ['empty', 'blocked']);
  assert.equal(after.history[1].id, 'baseline');
  const invalid = await request('/api/checks/manual', { id, source: 'aviasales', price: 123614, checkedBag: false });
  assert.equal(invalid.status, 400);
  const manual = await request('/api/checks/manual', {
    id, source: 'aviasales', price: 123614, carrier: 'Air China', checkedBag: true,
  });
  assert.equal(manual.status, 200);
  const reopened = createApp({ file });
  reopened.listen(0, '127.0.0.1');
  await once(reopened, 'listening');
  try {
    const state = await (await fetch('http://127.0.0.1:' + reopened.address().port + '/api/state')).json();
    assert.equal(state.history[0].results[0].manual, true);
    assert.equal(state.history[0].results[0].offers[0].price, 123614);
  } finally {
    await new Promise(resolve => reopened.close(resolve));
  }
});

test('A cancelled range keeps completed dates and does not report unchecked dates as empty', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tickets-vietnam-range-'));
  const file = join(directory, 'state.json');
  const server = createApp({ file, checkRange: async (dates, record, signal) => {
    record(dates[0], [
      { source: 'trip', status: 'found', offers: [{ price: 99000 }] },
      { source: 'aviasales', status: 'blocked', offers: [], message: 'Доступ ограничен' },
    ]);
    if (!signal.aborted) await once(signal, 'abort');
  } });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await unlink(file);
    await rmdir(directory);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const departure = calendarDate();
  const created = await post('/api/searches', { ...defaultSearch, departure, departureEnd: addDays(departure, 2), stayDays: 15 });
  assert.equal(created.status, 200);
  const { id } = await created.json();
  assert.equal((await post('/api/checks', { id })).status, 202);
  assert.equal((await post('/api/directions/delete', { from: 'MOW', to: 'HAN', confirm: true })).status, 409);
  assert.equal((await post('/api/checks/stop', {})).status, 202);
  const state = await (await fetch(base + '/api/state')).json();
  const [check] = state.history;
  assert.equal(state.activeCheck, null);
  assert.equal(check.range.status, 'cancelled');
  assert.equal(check.range.total, 3);
  assert.equal(check.range.days.length, 1);
  assert.equal(check.range.days[0].returnDate, addDays(departure, 15));
  const resultBySource = Object.fromEntries(check.results.map(item => [item.source, item]));
  assert.equal(resultBySource['trip.com'].status, 'partial');
  assert.equal(resultBySource['trip.com'].offers[0].price, 99000);
  assert.equal(resultBySource.aviasales.status, 'blocked');
});
