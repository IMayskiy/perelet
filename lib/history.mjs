import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { directionKey, exactForDeparture, searchKey, sourceId, sourceUrl } from './search.mjs';

const labels = {
  found: 'Есть предложение', ok: 'Есть предложение', empty: 'Нет подходящих вариантов',
  blocked: 'Доступ ограничен', error: 'Сбой проверки', unavailable: 'Недоступно',
  partial: 'Частичная проверка', manual: 'Нужна ручная проверка',
};

export function historyQuery(parameters, archive = false) {
  const { from, to, departure, departureEnd, returnDate, adults, checkedBag, maxStops, stayDays } = parameters;
  return {
    id: archive ? 'archive|' + [from, to, departure, returnDate, adults, parameters.cabin].join('|') : searchKey(parameters),
    from, to, departure, departureEnd, returnDate, adults, checkedBag, maxStops, stayDays, archive,
    cabin: parameters.cabin || 'economy',
  };
}

export function groupHistory(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.query.id)) groups.set(row.query.id, { query: row.query, rows: [] });
    groups.get(row.query.id).rows.push(row);
  }
  return [...groups.values()];
}

function publicUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    for (const key of [...url.searchParams.keys()]) {
      if (/token|session|auth|password|secret|searchboxarg/i.test(key)) url.searchParams.delete(key);
    }
    url.hash = '';
    return url.href;
  } catch { return ''; }
}

function itinerary(offer) {
  return (offer?.legs ?? []).filter(leg => leg.time || leg.arrivalTime).map(leg =>
    [leg.from, leg.time].filter(Boolean).join(' ') + ' → ' + [leg.to, leg.arrivalTime].filter(Boolean).join(' '));
}

function projectRows(history, directory) {
  return history.flatMap(check => {
    const parameters = check.parameters;
    const query = historyQuery(parameters);
    const rows = [];
    const add = (item, departure, returnDate, index) => {
      const id = sourceId(item.source);
      const source = directory.find(entry => entry.id === id);
      const fallback = source ? sourceUrl(source, { ...exactForDeparture(parameters, departure), departure, returnDate }) : '';
      for (const [offerIndex, offer] of (item.offers?.length ? item.offers : [null]).entries()) {
        rows.push({
          key: [check.id, index, offerIndex].join('/'), runId: 'app:' + check.id,
          runAt: check.startedAt || check.checkedAt, checkedAt: item.checkedAt || check.checkedAt, query,
          route: [parameters.from, parameters.to], departure: offer?.legs?.[0]?.date || departure,
          returnDate: offer?.legs?.[1]?.date || returnDate, adults: parameters.adults,
          id, name: item.sourceName || source?.name || id, url: publicUrl(item.url || fallback || item.sourceUrl),
          price: offer?.observedPrice ?? offer?.price ?? null, currency: item.currency || 'RUB', unit: item.priceUnit || 'за всех',
          kind: check.recorded ? 'Контрольная сверка' : item.manual ? 'Ручная запись' : 'Приложение',
          status: labels[item.status] || item.status || 'Неизвестно',
          note: [offer?.carrier, ...itinerary(offer), offer?.baggageLabel, item.message].filter(Boolean).join(' · '),
        });
      }
    };
    if (check.range) {
      for (const day of check.range.days) {
        const date = day.departure;
        for (const item of day.results) add({ ...item, offers: item.offer ? [item.offer] : [] }, date, day.returnDate, date + '/' + item.source);
      }
    } else {
      for (const item of check.results) add(item, parameters.departure, parameters.returnDate, item.source);
    }
    return rows;
  });
}

function archiveRows(directory, deletedDirections) {
  if (!directory || !existsSync(directory)) return { rows: [], errors: [] };
  const rows = [];
  const errors = [];
  const seen = new Set();
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    try {
      const snapshot = JSON.parse(readFileSync(join(directory, file.name), 'utf8').replace(/^\uFEFF/, ''));
      if (!snapshot.route || !Array.isArray(snapshot.observations)) throw new Error('Invalid shape');
      const query = historyQuery({
        from: snapshot.route.origin, to: snapshot.route.destination, departure: snapshot.route.departure_date,
        returnDate: snapshot.route.return_date, adults: snapshot.route.adults, cabin: snapshot.route.cabin,
      }, true);
      if (deletedDirections.has(directionKey(query))) continue;
      const run = snapshot.run_id || file.name;
      for (const [index, item] of snapshot.observations.entries()) {
        const key = [run, sourceId(item.id), item.checked_at, index].join('/');
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({
          key, runId: 'archive:' + run, runAt: snapshot.checked_at,
          checkedAt: item.checked_at || snapshot.checked_at, query,
          route: [snapshot.route.origin, snapshot.route.destination], departure: snapshot.route.departure_date,
          returnDate: snapshot.route.return_date, adults: snapshot.route.adults,
          id: sourceId(item.id), name: item.name || item.id, url: publicUrl(item.url || item.source_url),
          price: typeof item.price === 'number' ? item.price : null, currency: item.currency || '',
          unit: item.unit === 'пассажир' ? 'за пассажира' : item.unit || '',
          kind: 'Снимок наблюдений',
          status: item.status === 'ok' && item.available === false ? 'Мест нет' : labels[item.status] || item.status || 'Неизвестно',
          note: item.evidence?.replace(/\s+/g, ' ').trim() || '',
        });
      }
    } catch {
      errors.push(file.name);
    }
  }
  return { rows, errors };
}

export function readProjectHistory(state, sources, archiveDirectory) {
  const archive = archiveRows(archiveDirectory, new Set(state.deletedArchiveDirections));
  const rows = [...projectRows(state.history, sources), ...archive.rows].sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt));
  return { rows, errors: archive.errors };
}

function csvValue(value) {
  if (typeof value === 'number') return String(value);
  let text = String(value ?? '');
  if (/^\s*[=+\-@]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function historyCsv(rows) {
  const columns = ['Проверено (UTC)', 'Откуда', 'Куда', 'Вылет', 'Обратно', 'Взрослые', 'Источник', 'Цена', 'Валюта', 'За кого', 'Статус', 'Запись', 'Примечание', 'Ссылка'];
  const entries = rows.map(row => [
    Number.isFinite(Date.parse(row.checkedAt)) ? new Date(row.checkedAt).toISOString() : row.checkedAt,
    ...row.route, row.departure, row.returnDate, row.adults, row.name, row.price, row.currency, row.unit, row.status, row.kind, row.note, row.url,
  ]);
  return '\uFEFF' + [columns, ...entries].map(row => row.map(csvValue).join(';')).join('\r\n') + '\r\n';
}

export function saveHistory(file, data) {
  if (existsSync(file) && readFileSync(file, 'utf8') === data) return;
  mkdirSync(dirname(file), { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, data, 'utf8');
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}
