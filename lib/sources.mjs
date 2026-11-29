import { readFileSync } from 'node:fs';

export const sourcesFile = new URL('../sources.csv', import.meta.url);

function csvRows(text) {
  const rows = [];
  let row = [];
  let value = '';
  let quoted = false;
  const input = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < input.length; index++) {
    const character = input[index];
    if (character === '"' && quoted && input[index + 1] === '"') {
      value += '"';
      index++;
    } else if (character === '"') quoted = !quoted;
    else if (!quoted && character === ',') {
      row.push(value);
      value = '';
    } else if (!quoted && character === '\n') {
      row.push(value);
      if (row.some(field => field.trim())) rows.push(row);
      row = [];
      value = '';
    } else if (quoted || character !== '\r') value += character;
  }
  if (quoted) throw new Error('В sources.csv обнаружена незакрытая кавычка.');
  row.push(value);
  if (row.some(field => field.trim())) rows.push(row);
  return rows;
}

export function parseSources(text) {
  const [headers, ...rows] = csvRows(text);
  const fields = ['id', 'name', 'url', 'unit', 'currency'];
  const columns = fields.map(field => headers?.findIndex(header => header.trim() === field) ?? -1);
  if (columns.includes(-1)) throw new Error('В sources.csv нужны столбцы id, name, url, unit и currency.');
  const searchColumn = headers.findIndex(field => field.trim() === 'search_url');
  const routesColumn = headers.findIndex(field => field.trim() === 'route_codes');
  const seen = new Set();
  return rows.map((row, index) => {
    const [id, name, address, unit, currency] = columns.map(column => row[column]?.trim() ?? '');
    let url;
    try { url = new URL(address); } catch {}
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(id) || seen.has(id) || !name || !unit || !/^[A-Z]{3}$/.test(currency)
      || url?.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Проверьте источник в строке ' + (index + 2) + ' файла sources.csv.');
    }
    seen.add(id);
    const searchAddress = row[searchColumn]?.trim() || '';
    const routeCodes = {};
    if (row[routesColumn]?.trim()) {
      for (const value of row[routesColumn].trim().split(';')) {
        const hit = id === 'yandex-travel' ? value.match(/^([A-Z]{3}):(c\d+)$/)
          : value.match(/^([A-Z]{3}):(\d+):([A-Za-z0-9-]+)$/);
        if (!hit || Object.hasOwn(routeCodes, hit[1])) throw new Error('Проверьте route_codes в строке ' + (index + 2) + ' файла sources.csv.');
        routeCodes[hit[1]] = { code: hit[2], slug: hit[3] };
      }
    }
    if (!searchAddress) return { id, name, url: url.href, unit, currency };
    let searchUrl;
    try { searchUrl = new URL(searchAddress); } catch {}
    if (searchUrl?.protocol !== 'https:' || searchUrl.username || searchUrl.password) {
      throw new Error('Проверьте search_url в строке ' + (index + 2) + ' файла sources.csv.');
    }
    return { id, name, url: url.href, unit, currency, searchUrl: searchUrl.href, routeCodes };
  });
}

export function readSources(file = sourcesFile) {
  return parseSources(readFileSync(file, 'utf8'));
}
