 import { chromium } from 'playwright-core';
import { hasAutomaticRoute, matchingOffer, sourceUrl } from './search.mjs';
import { oneTwoTripCard, tutuOffer, yandexOffer } from './vendor-results.mjs';

const tripCardSelector = '[data-testid^="u-flight-card-"]:has([data-testid^="flight-time-"]):visible';
const aviaCardSelector = '[data-test-id^="bdui-ticket-preview-normal-"]:visible';
const limit = 8;
const carrierNames = {
  CA: 'Air China', MU: 'China Eastern Airlines', CZ: 'China Southern Airlines', VN: 'Vietnam Airlines',
  SU: 'Аэрофлот', TK: 'Turkish Airlines', QR: 'Qatar Airways', EY: 'Etihad Airways', EK: 'Emirates',
  HU: 'Hainan Airlines', '3U': 'Sichuan Airlines', GF: 'Gulf Air', HY: 'Uzbekistan Airways',
};

const months = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function dateFromRussian(text) {
  const match = text.match(/(\d{1,2})\s+([а-я]{3})[а-я.]*\s+(\d{4})/iu);
  if (!match) return '';
  const [, day, month, year] = match;
  const monthNumber = months.indexOf(month.toLowerCase().replace('мая', 'май')) + 1;
  return monthNumber ? `${year}-${String(monthNumber).padStart(2, '0')}-${day.padStart(2, '0')}` : '';
}

function rubles(text) {
  const match = text.match(/(\d[\d\s]*)\s*₽/u);
  return match ? Number(match[1].replace(/\s/g, '')) : null;
}

function toOfferList(offers, search) {
  const unique = new Map();
  for (const offer of offers.filter(item => matchingOffer(item, search))) {
    const key = JSON.stringify([offer.price, offer.legs, offer.carrier, offer.baggageLabel]);
    unique.set(key, offer);
  }
  return [...unique.values()].sort((a, b) => a.price - b.price).slice(0, limit);
}

export function parseAviasales(cards, search) {
  return toOfferList(cards.map(card => {
    const legs = card.legs.map(leg => ({
      date: dateFromRussian(leg.departure), time: leg.departure.match(/\d{2}:\d{2}/)?.[0] ?? '',
      arrivalDate: dateFromRussian(leg.arrival), arrivalTime: leg.arrival.match(/\d{2}:\d{2}/)?.[0] ?? '',
      from: leg.from, to: leg.to, stops: leg.from && leg.to ? leg.via.length : null,
      via: leg.via.join(', '),
    }));
    const baggageLabel = card.baggage.split('\n').find(line => /^(?:багаж(?:\s|$)|\d[\d\s]*₽\s+с багажом)/iu.test(line.trim()))?.trim() ?? '';
    const pieces = Number(baggageLabel.match(/(\d+)\s*(?:шт|мест)/iu)?.[1]);
    const baggage = /\d+\s*кг/iu.test(baggageLabel) && (pieces >= search.adults || search.adults === 1 && !pieces)
      ? 'included' : 'unknown';
    const baggagePrice = /₽\s+с багажом/iu.test(baggageLabel) ? rubles(baggageLabel) : null;
    const price = search.checkedBag && baggagePrice !== null ? baggagePrice : rubles(card.price);
    const includedAtPrice = baggage === 'included' && (baggagePrice === null || baggagePrice === price);
    const carrier = [...new Set(card.carriers)].map(code => carrierNames[code] ?? code).join(' / ');
    return { source: 'aviasales', price, carrier, baggage: includedAtPrice ? 'included' : 'unknown', baggageLabel, legs };
  }), search);
}

function parseTripLeg(card) {
  const timestamps = card.times.map(item => item.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/));
  const [depart, arrive] = timestamps;
  const description = [card.stopText, card.description].filter(Boolean).join(' ');
  const count = description.match(/(\d+)\s*(?:пересад|останов)/iu)?.[1];
  let stops = count === undefined ? null : Number(count);
  if (/без пересадок|прямой рейс/iu.test(description)) stops = 0;
  if (stops === null && /включая пересадку|с пересадкой/iu.test(description)) stops = 1;
  return {
    from: card.airports[0] ?? '', to: card.airports.at(-1) ?? '',
    date: depart?.[1] ?? '', time: depart?.[2] ?? '', arrivalDate: arrive?.[1] ?? '', arrivalTime: arrive?.[2] ?? '',
    stops, via: card.airports.slice(1, -1).join(', '),
  };
}

export function parseTrip(cards, search, outbound = null) {
  return toOfferList(cards.map(card => {
    const legs = outbound ? [parseTripLeg(outbound), parseTripLeg(card)] : [parseTripLeg(card)];
    const carrier = [...new Set([outbound?.carrier, card.carrier].filter(Boolean))].join(' / ');
    const checkedBag = card.baggageIncluded && (!outbound || outbound.baggageIncluded);
    return {
      source: 'trip', price: rubles(card.total), carrier, baggage: checkedBag ? 'included' : 'unknown',
      baggageLabel: checkedBag ? 'Зарегистрированный багаж включён' : '', legs,
    };
  }), search);
}

class SourceIssue extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function waitForCards(page, selector) {
  const cards = typeof selector === 'string' ? page.locator(selector) : selector;
  const noFlights = page.getByText(/билеты на эти даты не найдены|не нашли билет(?:ы|ов)|нет подходящих рейсов|рейсы не найдены|нет рейсов по выбранным параметрам/iu).first();
  const challenge = page.getByText(/whaleguard block|access denied|подтвердите, что (?:вы не робот|запросы отправляли вы)|проверка браузера|слишком много запросов/iu).first();
  try {
    await cards.first().or(noFlights).or(challenge).first().waitFor({ timeout: 40000 });
  } catch {
    throw new SourceIssue('error', 'Страница не показала предложения вовремя. Откройте выдачу для ручной проверки.');
  }
  if (await challenge.isVisible()) throw new SourceIssue('blocked', 'Сайт ограничил доступ к выдаче в этом окне.');
  return cards;
}

async function readTripCards(cards) {
  await cards.first().waitFor({ timeout: 12000 });
  return cards.evaluateAll(elements => elements.filter(card => card.getClientRects().length).map(card => {
    const read = selector => card.querySelector(selector)?.textContent?.trim() ?? '';
    const details = [...card.querySelectorAll('[aria-label]')].map(element => element.getAttribute('aria-label'));
    const total = details.find(label => /(?:туда и обратно|в одну сторону)\s*—\s*цена:/iu.test(label))
      ?? details.find(label => /цена:\s*\d.*₽/iu.test(label)) ?? '';
    const route = card.querySelector('[data-testid="flt-info-stop__wrapper"]')?.innerText ?? '';
    const airports = [...route.matchAll(/\b[A-Z]{3}\b/g)].map(match => match[0]);
    const times = [...card.querySelectorAll('[data-testid^="flight-time-"]')].map(element => element.getAttribute('data-testid').slice(12));
    const baggage = card.querySelector('[data-testid="list_label_baggages_merge"] [data-label-track="FREE_CHECKED_BAGGAGE"]');
    return {
      id: card.getAttribute('data-testid'), total,
      carrier: read('[data-testid="flights-name"]'), stopText: read('[data-testid="stopInfoText"]') || route,
      description: details.find(label => /^вылет рейса/iu.test(label)) ?? '', airports, times,
      baggageIncluded: Boolean(baggage?.getClientRects().length),
    };
  }).filter(card => card.total && card.times.length >= 2));
}

async function checkTrip(page, search, origin) {
  const outboundCards = await waitForCards(page, tripCardSelector);
  if (!(await outboundCards.count())) return { status: 'empty', offers: [] };
  const cards = await readTripCards(outboundCards);
  if (!cards.length) throw new SourceIssue('error', 'Формат карточек Trip.com изменился или выдача неполная.');
  if (!search.returnDate) return { status: 'found', offers: parseTrip(cards, search) };

  const candidate = cards.filter(card => {
    const leg = parseTripLeg(card);
    return leg.date === search.departure && (!search.checkedBag || card.baggageIncluded)
      && (search.maxStops === 'any' || leg.stops !== null && leg.stops <= Number(search.maxStops));
  }).sort((a, b) => rubles(a.total) - rubles(b.total))[0];
  if (!candidate) return { status: 'empty', offers: [] };
  await page.getByTestId(candidate.id).getByRole('button', { name: 'Выбрать этот тариф', exact: true }).first().click({ timeout: 8000 });
  await page.waitForURL(url => url.origin === origin && /\/flights\/showfarenext/i.test(url.pathname), { timeout: 18000 });
  const returnCards = await waitForCards(page, tripCardSelector);
  if (!(await returnCards.count())) return { status: 'empty', offers: [] };
  const returnOptions = await readTripCards(returnCards);
  if (!returnOptions.length) throw new SourceIssue('error', 'Не удалось прочитать итоговую цену обратных вариантов.');
  return { status: 'found', offers: parseTrip(returnOptions, search, candidate) };
}

async function checkAviasales(page, search) {
  const cards = await waitForCards(page, aviaCardSelector);
  if (!(await cards.count())) return { status: 'empty', offers: [] };
  const details = await cards.evaluateAll(elements => elements.filter(card => card.getClientRects().length).map(card => {
    const read = (element, name) => element.querySelector(`[data-test-id="${name}"]`)?.innerText?.trim() ?? '';
    return {
      price: read(card, 'bdui-ticket-preview-prices'), baggage: read(card, 'secondary-badges'),
      carriers: [...card.querySelectorAll('[data-test-id="bdui-ticket-preview-carrier-logo"] img')].map(image => image.getAttribute('src')?.match(/\/([A-Z\d]{2})@/i)?.[1]?.toUpperCase()).filter(Boolean),
      legs: [...card.querySelectorAll('[data-test-id="bdui-ticket-preview-segment"]')].map(segment => ({
        departure: read(segment, 'bdui-ticket-preview-segment-origin'), arrival: read(segment, 'bdui-ticket-preview-segment-destination'),
        from: read(segment, 'bdui-ticket-preview-route-origin-iata'), to: read(segment, 'bdui-ticket-preview-route-destination-iata'),
        via: [...segment.querySelectorAll('[data-test-id="bdui-ticket-preview-route-stop-iata"]')].map(stop => stop.innerText.trim()),
      })),
    };
  }));
  if (!details.some(card => card.price && card.legs.length)) throw new SourceIssue('error', 'Формат карточек Авиасейлс изменился или выдача неполная.');
  return { status: 'found', offers: parseAviasales(details, search) };
}

async function checkTutu(page, search) {
  const cards = await waitForCards(page, '[data-ti="offer-card"]:visible');
  if (!(await cards.count())) return { status: 'empty', offers: [] };
  const details = await cards.evaluateAll(elements => elements.map(card => {
    const all = (node, id) => [...node.querySelectorAll('[data-ti="' + id + '"]')].filter(el => el.getClientRects().length);
    const read = (node, id) => all(node, id)[0]?.innerText ?? '';
    const departures = all(card, 'departure');
    const arrivals = all(card, 'arrival');
    const times = all(card, 'departure-time');
    const arrivalTimes = all(card, 'arrival-time');
    const tariff = all(card, 'tariff')[0];
    return {
      price: tariff ? read(tariff, 'first-price') : '', tariff: tariff?.innerText ?? '',
      baggage: read(card, 'baggage-banner'),
      carriers: all(card, 'carrier-badge').map(element => element.innerText.trim()),
      legs: departures.slice(0, arrivals.length).map((departure, index) => {
        const arrival = arrivals[index];
        let leg = departure.parentElement;
        while (leg && leg !== card && !leg.contains(arrival)) leg = leg.parentElement;
        const transfers = leg && leg !== card
          ? read(leg, 'transfer-amount') || read(leg, 'transfer-info') || leg.innerText
          : '';
        return {
          departure: read(departure, 'date'), arrival: read(arrival, 'date'),
          from: read(departure, 'place'), to: read(arrival, 'place'),
          time: times[index]?.innerText ?? '', arrivalTime: arrivalTimes[index]?.innerText ?? '',
          transfers,
        };
      }),
    };
  }));
  const offers = details.map(card => tutuOffer(card, search)).filter(Boolean);
  if (!offers.some(offer => matchingOffer(offer, { ...search, checkedBag: false, maxStops: 'any' }))) {
    throw new SourceIssue('error', 'Не удалось подтвердить цену и даты в карточках Туту.');
  }
  return { status: 'found', offers: toOfferList(offers, search) };
}

const oneTwoSelector = '[role="button"]:has([aria-label="Отрезки маршрута"]):visible';

async function oneTwoCards(page, departure, adults, stage, checkedBag = false) {
  const cards = await waitForCards(page, oneTwoSelector);
  const raw = await cards.allInnerTexts();
  const entries = raw.map((text, index) => ({ entry: oneTwoTripCard(text, departure, adults, stage, checkedBag), index, text }))
    .filter(item => item.entry);
  if (raw.length && !entries.length && !(stage === 'single' && checkedBag
    && raw.some(text => oneTwoTripCard(text, departure, adults, stage)))) {
    throw new SourceIssue('error', 'OneTwoTrip не показал подтверждённую цену за всех пассажиров.');
  }
  return { cards, entries };
}

function oneTwoOffer(first, last) {
  const baggage = first.included && (!last || last.included);
  return {
    source: 'onetwotrip', price: last?.price ?? first.price,
    carrier: [...new Set([first.carrier, last?.carrier].filter(Boolean))].join(' / '),
    baggage: baggage ? 'included' : 'unknown',
    baggageLabel: baggage ? [...new Set([first.baggageLabel, last?.baggageLabel].filter(Boolean))].join(' / ') : '',
    legs: last ? [first.leg, last.leg] : [first.leg],
  };
}

async function checkOneTwoTrip(page, search, origin) {
  const cookie = page.getByRole('button', { name: 'Обязательные', exact: true });
  if (await cookie.isVisible()) await cookie.click({ timeout: 3000 }).catch(() => {});
  const { cards, entries } = await oneTwoCards(page, search.departure, search.adults, search.returnDate ? 'outbound' : 'single', search.checkedBag);
  if (!entries.length) return { status: 'empty', offers: [] };
  if (!search.returnDate) return { status: 'found', offers: toOfferList(entries.map(({ entry }) => oneTwoOffer(entry)), search) };

  const candidate = entries.filter(({ entry }) => (!search.checkedBag || entry.included)
    && (search.maxStops === 'any' || entry.leg.stops !== null && entry.leg.stops <= Number(search.maxStops)))
    .sort((a, b) => a.entry.price - b.entry.price)[0];
  if (!candidate) return { status: 'empty', offers: [] };
  const outboundHeading = page.getByRole('heading', { name: 'Туда', exact: true });
  const card = cards.nth(candidate.index);
  if (!(await outboundHeading.isVisible()) || await card.innerText() !== candidate.text) {
    throw new SourceIssue('error', 'Выдача OneTwoTrip обновилась до выбора вылета.');
  }
  const priceButton = card.locator('button').filter({ hasText: /Туда[-– ]обратно/iu });
  if (await priceButton.count() !== 1) throw new SourceIssue('error', 'Не удалось открыть список обратных рейсов.');
  if (await cookie.isVisible()) await cookie.click({ timeout: 3000 }).catch(() => {});
  await priceButton.click({ timeout: 8000 });
  await page.getByRole('heading', { name: 'Обратно', exact: true }).waitFor({ timeout: 25000 });
  if (new URL(page.url()).origin !== origin) throw new SourceIssue('error', 'OneTwoTrip сменил адрес выдачи.');
  const inbound = await oneTwoCards(page, search.returnDate, search.adults, 'return');
  return { status: 'found', offers: toOfferList(inbound.entries.map(({ entry }) => oneTwoOffer(candidate.entry, entry)), search) };
}

export async function checkYandex(page, search, origin, expectedUrl) {
  const prices = await waitForCards(page, page.getByRole('button', { name: /^\d[\d\s]*\s*₽$/u }));
  const target = new URL(expectedUrl);
  const actual = new URL(page.url());
  if (actual.origin !== origin || actual.pathname !== target.pathname
    || [...target.searchParams].some(([key, value]) => actual.searchParams.get(key) !== value)
    || !search.returnDate && Boolean(actual.searchParams.get('return_date'))) {
    throw new SourceIssue('error', 'Яндекс открыл выдачу с другими параметрами поиска.');
  }
  if (!(await prices.count())) return { status: 'empty', offers: [] };
  const raw = await prices.evaluateAll((buttons, minimumTimes) => {
    const amount = /^\d[\d\s]*\s*₽$/u;
    const priceText = button => (button.innerText || button.getAttribute('aria-label') || '').trim();
    return buttons.flatMap(button => {
      const price = priceText(button);
      if (!amount.test(price)) return [];
      for (let card = button.parentElement; card && card !== document.body; card = card.parentElement) {
        const priceButtons = [...card.querySelectorAll('button')].filter(element => amount.test(priceText(element)));
        if (priceButtons.length > 1) break;
        const text = card.innerText;
        const times = text.match(/^\s*\d{2}:\d{2}\s*$/gmu)?.length ?? 0;
        if (times === minimumTimes && /цена за всех пассажиров/iu.test(text)) return [{ price, text }];
      }
      return [];
    });
  }, search.returnDate ? 4 : 2);
  const parsed = raw.map(card => yandexOffer(card, search)).filter(Boolean);
  if (!parsed.length) throw new SourceIssue('error', 'Не удалось подтвердить цену за всех пассажиров и данные рейса в выдаче Яндекса.');
  const offers = toOfferList(parsed, search);
  if (!offers.length) {
    return { status: 'partial', offers, message: 'В открытых карточках Яндекса не удалось подтвердить все условия поиска.' };
  }
  return { status: 'found', offers };
}

const adapters = { aviasales: checkAviasales, 'trip.com': checkTrip, tutu: checkTutu, onetwotrip: checkOneTwoTrip, 'yandex-travel': checkYandex };

export function supportsAutomatic(source, search) {
  return source.currency === 'RUB' && Object.hasOwn(adapters, source.id)
    && (search ? hasAutomaticRoute(source, search) : !['tutu', 'yandex-travel'].includes(source.id) || Boolean(source.searchUrl));
}

function sourceResult(source, search, status, message) {
  return { source: source.id, url: sourceUrl(source, search), status, offers: [], message };
}

async function readYandexAfterChallenge(page, search, url, allowWait) {
  const target = new URL(url);
  if (allowWait()) {
    const returned = await page.waitForURL(actual => actual.origin === target.origin && actual.pathname === target.pathname,
      { timeout: 60000, waitUntil: 'domcontentloaded' }).then(() => true, () => false);
    if (returned) {
      try { return await checkYandex(page, search, target.origin, url); }
      catch (error) {
        if (new URL(page.url()).pathname !== '/showcaptcha') throw error;
      }
    }
  }
  throw new SourceIssue('blocked', 'Яндекс попросил подтвердить, что вы не робот. Откройте выдачу для ручной проверки.');
}

async function readSource(browser, source, search, allowYandexWait) {
  const url = sourceUrl(source, search);
  const origin = new URL(url).origin;
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1440, height: 1020 } });
  try {
    const page = await context.newPage();
    let result;
    try {
      const response = await page.goto(url, { timeout: 25000, waitUntil: 'domcontentloaded' });
      if ([401, 403, 429].includes(response?.status())) throw new SourceIssue('blocked', 'Сайт ограничил доступ к выдаче в этом окне.');
      if (!response?.ok() || new URL(page.url()).origin !== origin) throw new SourceIssue('error', 'Не удалось открыть страницу поиска.');
      result = await adapters[source.id](page, search, origin, url);
    } catch (error) {
      const current = new URL(page.url());
      if (source.id !== 'yandex-travel' || current.origin !== origin || current.pathname !== '/showcaptcha') throw error;
      result = await readYandexAfterChallenge(page, search, url, allowYandexWait);
    }
    if (!result.offers.length && result.status === 'found') result.status = 'empty';
    return { source: source.id, url, ...result };
  } catch (error) {
    return {
      source: source.id, url, status: error.status ?? 'error', offers: [],
      message: error instanceof SourceIssue ? error.message : 'Сайт не завершил проверку. Откройте выдачу и проверьте параметры.',
    };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function checkFlightRange(searches, onDate, signal, sources) {
  const automatic = sources.filter(source => supportsAutomatic(source, searches[0]));
  if (!automatic.length) return;
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.TICKETS_BROWSER || 'msedge', headless: false, timeout: 15000 });
  } catch {
    const search = searches[0];
    if (search && !signal?.aborted) onDate(search, automatic.map(source =>
      sourceResult(source, search, 'error', 'Не удалось запустить Microsoft Edge. Проверьте установку браузера.')));
    return;
  }
  const stopBrowser = () => { void browser.close().catch(() => {}); };
  signal?.addEventListener('abort', stopBrowser, { once: true });
  const blocked = new Set();
  let waitedForYandex = false;
  const allowYandexWait = () => {
    if (waitedForYandex || signal?.aborted) return false;
    waitedForYandex = true;
    return true;
  };
  try {
    for (const search of searches) {
      if (signal?.aborted || !browser.isConnected() || blocked.size === automatic.length) break;
      const results = [];
      for (const source of automatic) {
        if (signal?.aborted) break;
        if (blocked.has(source.id)) continue;
        let result;
        try {
          result = await readSource(browser, source, search, allowYandexWait);
        } catch {
          result = sourceResult(source, search, 'error', 'Окно браузера было закрыто или не открылось.');
        }
        if (!signal?.aborted) results.push(result);
        if (result.status === 'blocked') blocked.add(source.id);
      }
      if (results.length) onDate(search, results);
    }
  } finally {
    signal?.removeEventListener('abort', stopBrowser);
    await browser.close().catch(() => {});
  }
}

export async function checkFlightPages(search, sources) {
  let results = [];
  await checkFlightRange([search], (_date, items) => { results = items; }, undefined, sources);
  if (!results.length) return sources.filter(source => supportsAutomatic(source, search)).map(source =>
    sourceResult(source, search, 'error', 'Окно браузера закрылось до завершения проверки.'));
  return results;
}
