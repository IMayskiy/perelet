import { placeNames } from './search.mjs';

const russianMonths = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const travelers = new Map([['одного', 1], ['двоих', 2], ['троих', 3], ['четверых', 4], ['пятерых', 5], ['шестерых', 6], ['семерых', 7], ['восьмерых', 8], ['девятерых', 9]]);
const airportCodes = new Map(Object.entries(placeNames).map(([code, name]) => [name.toLowerCase(), code]));
airportCodes.set('нойбай', 'HAN');
airportCodes.set('нойбей', 'HAN');

export function visibleText(value = '') {
  return value.replace(/[\u200b-\u200f\u2060]/gu, '').replace(/[\u00a0\u202f\u2009]/gu, ' ').trim();
}

export function amountRubles(value) {
  const match = visibleText(value).match(/^\s*(\d[\d ]*)\s*₽\s*$/u);
  return match ? Number(match[1].replaceAll(' ', '')) : null;
}

export function flightDate(label, anchor, nextYear = false) {
  const match = visibleText(label).match(/(\d{1,2})\s+([а-яё]{3})[а-яё.]*(?:\s+(\d{4}))?/iu);
  if (!match) return '';
  const month = russianMonths.indexOf(match[2].toLowerCase().replace('мая', 'май')) + 1;
  if (!month) return '';
  const year = Number(match[3] || anchor.slice(0, 4));
  const suffix = '-' + String(month).padStart(2, '0') + '-' + match[1].padStart(2, '0');
  const candidate = year + suffix;
  return nextYear && !match[3] && candidate < anchor ? (year + 1) + suffix : candidate;
}

export function stopCount(label) {
  if (/прямой|без пересадок/iu.test(label)) return 0;
  const count = visibleText(label).match(/(\d+)\s*пересад/iu);
  return count ? Number(count[1]) : null;
}

export function yandexOffer(card, search) {
  const lines = visibleText(card.text).split('\n').map(line => line.trim()).filter(Boolean);
  const dates = [search.departure, search.returnDate].filter(Boolean);
  const times = lines.flatMap((line, index) => /^\d{2}:\d{2}$/.test(line) ? [index] : []);
  const price = amountRubles(card.price);
  if (!price || times.length !== dates.length * 2 || !lines.some(line => /^цена за всех пассажиров$/iu.test(line))) return null;
  const priceIndex = lines.findIndex(line => amountRubles(line) === price);
  if (priceIndex <= times.at(-1)) return null;
  const legs = dates.map((expected, index) => {
    const departure = times[index * 2];
    const arrival = times[index * 2 + 1];
    const end = times[(index + 1) * 2] ?? priceIndex;
    const details = lines.slice(arrival + 1, end);
    const codes = details.filter(line => /^[A-Z]{3}$/.test(line));
    if (codes.length < 2) return null;
    const transferCodes = details.flatMap(line => line.match(/^([A-Z]{3})\s+\d+\s*(?:ч|м)/u)?.slice(1) ?? []);
    const via = [...new Set([...codes.slice(1, -1), ...transferCodes])];
    return {
      date: flightDate(lines[departure + 1] ?? '', expected) || expected, time: lines[departure],
      arrivalDate: flightDate(details[0] ?? '', expected, true) || expected, arrivalTime: lines[arrival],
      from: codes[0], to: codes.at(-1), stops: stopCount(details.join(' ')) ?? (via.length || null), via: via.join(', '),
    };
  });
  if (legs.some(leg => !leg)) return null;
  const withBag = lines.some(line => /^с багажом$/iu.test(line));
  const withoutBag = lines.some(line => /^без багажа$/iu.test(line));
  const included = withBag && !withoutBag;
  const carrier = lines.slice(0, times[0]).filter(line =>
    !/^(?:лучшая цена|самый деш[её]вый|самый быстрый|оптимальный|рекомендуем|выгодно)$/iu.test(line)).at(-1) ?? '';
  return {
    source: 'yandex-travel', price, carrier, baggage: included ? 'included' : withoutBag ? 'excluded' : 'unknown',
    baggageLabel: included ? 'С багажом' : withoutBag ? 'Без багажа' : '', legs,
  };
}

export function tutuOffer(card, search) {
  const fare = visibleText(card.tariff).split('\n').map(line => line.trim());
  const caption = fare.find(line => /^(с багажом|без багажа),\s*за /iu.test(line));
  if (!caption) return null;
  const countText = caption.match(/за\s+([а-яё]+|\d+)/iu)?.[1]?.toLowerCase().replaceAll('ё', 'е');
  const count = travelers.get(countText) || Number(countText);
  if (count !== search.adults && countText !== 'всех') return null;
  const price = amountRubles(card.price);
  if (!price) return null;
  const legs = card.legs.map((leg, index) => {
    const expected = index ? search.returnDate : search.departure;
    if (!expected) return null;
    const expectedFrom = index ? search.to : search.from;
    const expectedTo = index ? search.from : search.to;
    return {
      date: flightDate(leg.departure, expected), time: visibleText(leg.time),
      arrivalDate: flightDate(leg.arrival, expected, true), arrivalTime: visibleText(leg.arrivalTime),
      from: airportCodes.get(visibleText(leg.from).toLowerCase()) || expectedFrom,
      to: airportCodes.get(visibleText(leg.to).toLowerCase()) || expectedTo,
      stops: stopCount(leg.transfers),
    };
  });
  if (legs.some(leg => !leg)) return null;
  const included = /^с багажом/iu.test(caption);
  return {
    source: 'tutu', price, carrier: [...new Set(card.carriers.filter(Boolean))].join(' / '),
    baggage: included ? 'included' : 'excluded',
    baggageLabel: included ? visibleText(card.baggage) || 'Багаж включён' : 'Без багажа',
    legs,
  };
}

export function oneTwoTripCard(raw, date, adults, stage, checkedBag = false) {
  const lines = visibleText(raw).split('\n').map(line => line.trim()).filter(Boolean);
  const timePattern = /^\d{2}:\d{2}$/;
  const positions = lines.map((line, index) => timePattern.test(line) ? index : -1).filter(index => index !== -1);
  if (positions.length !== 2) return null;
  const [departure, arrival] = positions;
  const [from, to] = [lines[departure + 1], lines[arrival + 1]];
  if (![from, to].every(code => /^[A-Z]{3}$/.test(code || ''))) return null;
  const route = lines.slice(departure + 2, arrival);
  const dateLabels = route.filter(line => /^\d{1,2}\s+[а-яё]{3,}/iu.test(line));
  const arrivalDate = dateLabels.length ? flightDate(dateLabels.at(-1), date, true) : date;
  if (!arrivalDate) return null;
  const stops = route.some(line => /^(прямой|без пересадок)$/iu.test(line)) ? 0
    : route.filter(line => /^[а-яё].+\d\s*(?:ч|мин)/iu.test(line) && !/в пути/iu.test(line)).length || null;
  const fareLabel = /^(с багажом|без багажа)(?:\s|:|$)/iu;
  let baggageLabel = lines.find(line => fareLabel.test(line)) || '';
  const last = lines.at(-1);
  let amount;
  if (stage === 'return') {
    const total = lines.find(line => adults === 1 ? /^итого(?: за всех)?:/iu.test(line) : /^итого за всех:/iu.test(line));
    amount = total ? total.slice(total.indexOf(':') + 1) : '';
  } else {
    const caption = stage === 'outbound' ? /^туда[-– ]обратно(?: за всех)?$/iu : /^(?:в одну сторону(?: за всех)?|за всех|за одного)$/iu;
    const matchingParty = adults === 1 || /за всех/iu.test(last);
    amount = caption.test(last) && matchingParty ? lines.at(-2) : '';
    if (stage === 'single' && !amount && adults === 1) {
      const fares = lines.flatMap((label, index) => {
        if (!fareLabel.test(label) || (checkedBag && !/^с багажом/iu.test(label))) return [];
        const price = amountRubles(lines[index + 1]);
        return price ? [{ label, price }] : [];
      }).sort((a, b) => a.price - b.price);
      if (fares.length) {
        baggageLabel = fares[0].label;
        amount = fares[0].price + ' ₽';
      }
    }
  }
  const price = amountRubles(amount);
  if (!price) return null;
  return {
    price, baggageLabel, included: /^с багажом/iu.test(baggageLabel),
    carrier: lines[0], leg: { from, to, time: lines[departure], arrivalTime: lines[arrival], date, arrivalDate, stops },
  };
}
