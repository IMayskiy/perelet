import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStore } from './lib/store.mjs';
import { checkFlightPages, checkFlightRange, supportsAutomatic } from './lib/flight-pages.mjs';
import { InputError, departuresFor, directionKey, isFlexible, sourceId, sourceUrl, validateSearch } from './lib/search.mjs';
import { runDateRange } from './lib/date-range.mjs';
import { readSources, sourcesFile } from './lib/sources.mjs';
import { historyCsv, readProjectHistory, saveHistory } from './lib/history.mjs';
import { historyWorkbookWriter } from './lib/history-workbook.mjs';
import { historyFolders, saveHistoryCopy } from './lib/history-save.mjs';

const root = new URL('./', import.meta.url);
const defaultFile = fileURLToPath(new URL('data/state.json', root));
const instance = createHash('sha256').update(root.href).digest('hex');
const workbookWriteError = 'Не удалось обновить файл Excel. Закройте его, если он открыт, и повторите скачивание.';
const assets = new Map([
  ['/', ['public/index.html', 'text/html']], ['/style.css', ['public/style.css', 'text/css']],
  ['/app.js', ['public/app.js', 'text/javascript']], ['/search.mjs', ['lib/search.mjs', 'text/javascript']],
  ['/places.js', ['public/places.js', 'text/javascript']], ['/places.json', ['public/places.json', 'application/json']],
]);

function send(response, status, body, type = 'application/json') {
  response.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    'Referrer-Policy': 'no-referrer',
  });
  response.end(type === 'application/json' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body);
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new InputError('Ожидается запрос в формате JSON.');
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 16384) throw new InputError('Запрос слишком большой.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InputError('Переданы некорректные данные.');
  }
}

function validateManual(input, search, sources) {
  const source = sources.find(item => item.id === sourceId(input?.source));
  const price = Number(input?.price);
  const carrier = String(input?.carrier ?? '').trim();
  const baggageLabel = String(input?.baggageLabel ?? '').trim();
  const perPerson = input?.priceBasis === 'person';
  if (!source) throw new InputError('Выберите площадку из sources.csv.');
  if (!Number.isSafeInteger(price) || price < 1 || price > 99999999) throw new InputError('Укажите итоговую цену на всех взрослых в валюте площадки.');
  if (carrier.length > 100 || baggageLabel.length > 120) throw new InputError('Сократите сведения о рейсе и багаже.');
  if (search.checkedBag && input.checkedBag !== true) throw new InputError('Подтвердите багаж для всех взрослых на всём маршруте.');
  const stops = input.stops == null || input.stops === '' ? null : Number(input.stops);
  if (stops !== null && (!Number.isInteger(stops) || stops < 0 || stops > 8)) throw new InputError('Укажите от 0 до 8 пересадок.');
  if (search.maxStops !== 'any' && (stops === null || stops > Number(search.maxStops))) {
    throw new InputError('Укажите число пересадок, соответствующее фильтру.');
  }
  const legs = [{ from: search.from, to: search.to, date: search.departure, stops }];
  if (search.returnDate) legs.push({ from: search.to, to: search.from, date: search.returnDate, stops });
  return {
    source: source.id, sourceName: source.name, sourceUrl: source.url, currency: source.currency,
    priceUnit: perPerson ? 'за пассажира' : 'за всех',
    url: sourceUrl(source, search), status: 'found', manual: true,
    offers: [{
      source: source.id, price: perPerson ? price * search.adults : price, observedPrice: price,
      carrier, baggage: input.checkedBag === true ? 'included' : 'unknown', baggageLabel, legs,
    }],
  };
}

export function createApp({
  server = createServer(),
  file = defaultFile, sourceFile = sourcesFile, check = checkFlightPages, checkRange = checkFlightRange,
  archiveDirectory = file === defaultFile ? fileURLToPath(new URL('Билет_Вьетнам/snapshots/', root)) : undefined,
  historyFile = file === defaultFile ? fileURLToPath(new URL('data/history.csv', root)) : undefined,
  workbookFile = file === defaultFile ? fileURLToPath(new URL('data/history.xlsx', root)) : undefined,
} = {}) {
  const writeWorkbook = workbookFile ? historyWorkbookWriter(workbookFile) : null;
  let workbookError = '';
  function directory() {
    try {
      return { sources: readSources(sourceFile).map(source => ({ ...source, automatic: supportsAutomatic(source) })), sourceError: '' };
    } catch (error) {
      return { sources: [], sourceError: error.code === 'ENOENT' ? 'Файл sources.csv не найден.' : error.message };
    }
  }
  function updateHistory(state, sources = directory().sources) {
    const history = readProjectHistory(state, sources, archiveDirectory);
    const csv = historyCsv(history.rows);
    const canExport = !history.errors.length || Boolean(state.deletedArchiveDirections?.length);
    let exportError = '';
    if (historyFile && canExport) {
      try { saveHistory(historyFile, csv); }
      catch { exportError = 'Файл истории занят или недоступен для записи. Свежую копию можно скачать.'; }
    }
    const savedWorkbook = writeWorkbook && canExport
      ? writeWorkbook(history.rows).then(() => { workbookError = ''; return ''; }).catch(error => {
        workbookError = workbookWriteError;
        process.stderr.write('History workbook: ' + error.message + '\n');
        return workbookError;
      })
      : Promise.resolve('');
    const exportMessage = workbook => [exportError, workbook].filter(Boolean).join(' ');
    return { ...history, csv, exportError: exportMessage(workbookError), exportsReady: savedWorkbook.then(exportMessage) };
  }
  const store = createStore(file, state => {
    try { updateHistory(state); }
    catch (error) { process.stderr.write('History: ' + error.message + '\n'); }
  });
  for (const item of store.read().history.filter(entry => entry.range?.status === 'running')) {
    store.updateCheck({ ...item, range: { ...item.range, status: 'interrupted' } });
  }
  if (historyFile) updateHistory(store.read());
  async function workbookBytes() {
    const state = store.read();
    const history = readProjectHistory(state, directory().sources, archiveDirectory);
    return history.errors.length && !state.deletedArchiveDirections?.length
      ? readFile(workbookFile) : writeWorkbook(history.rows);
  }
  let activeCheck = null;
  let rangeController = null;
  return server.on('request', async (request, response) => {
    const { method, headers } = request;
    if (!/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(headers.host ?? '')) {
      send(response, 403, { error: 'Приложение доступно на этом компьютере.' });
      return;
    }
    if (headers.origin && headers.origin !== `http://${headers.host}`) {
      send(response, 403, { error: 'Запрос должен поступать из приложения.' });
      return;
    }
    const { pathname, searchParams } = new URL(request.url, 'http://localhost');
    try {
      if (method === 'GET' && assets.has(pathname)) {
        const [path, type] = assets.get(pathname);
        send(response, 200, await readFile(new URL(path, root)), type);
      } else if (method === 'GET' && pathname === '/api/health') {
        send(response, 200, { instance });
      } else if (method === 'GET' && pathname === '/api/state') {
        const config = directory();
        const history = updateHistory(store.read(), config.sources);
        send(response, 200, { ...store.read(), ...config, activeCheck, historyRows: history.rows, historyErrors: history.errors, exportError: history.exportError });
      } else if (method === 'GET' && pathname === '/history.csv') {
        response.setHeader('Content-Disposition', 'attachment; filename="history.csv"');
        send(response, 200, updateHistory(store.read()).csv, 'text/csv');
      } else if (method === 'GET' && pathname === '/history.xlsx') {
        if (!writeWorkbook) return send(response, 404, { error: 'Файл Excel не настроен.' });
        const bytes = await workbookBytes();
        response.setHeader('Content-Disposition', 'attachment; filename="history.xlsx"');
        send(response, 200, bytes, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      } else if (method === 'GET' && pathname === '/api/history/folders') {
        send(response, 200, await historyFolders(searchParams.get('folder'), fileURLToPath(root), searchParams.get('computer') === '1'));
      } else if (method === 'POST' && pathname === '/api/history/save') {
        const { format, folder } = await readJson(request) ?? {};
        if (format !== 'xlsx' && format !== 'csv') throw new InputError('Выберите формат Excel или CSV.');
        if (typeof folder !== 'string' || !folder) throw new InputError('Выберите папку сохранения.');
        if (format === 'xlsx' && !writeWorkbook) return send(response, 404, { error: 'Файл Excel не настроен.' });
        try {
          const contents = format === 'xlsx' ? await workbookBytes() : updateHistory(store.read()).csv;
          const name = await saveHistoryCopy(folder, format, contents);
          send(response, 200, { name });
        } catch (error) {
          if (error instanceof InputError) throw error;
          send(response, 500, { error: 'Не удалось сохранить файл. Проверьте, доступна ли папка, и повторите попытку.' });
        }
      } else if (method === 'POST' && pathname === '/api/checks/stop') {
        if (!rangeController) return send(response, 409, { error: 'Поиск по диапазону уже завершён.' });
        rangeController.abort();
        send(response, 202, { stopping: true });
      } else if (method === 'POST' && pathname === '/api/searches') {
        const input = await readJson(request);
        if (input?.id && !store.read().searches.some(search => search.id === input.id)) {
          return send(response, 404, { error: 'Поиск не найден.' });
        }
        if (input?.id && activeCheck === input.id) return send(response, 409, { error: 'Идёт проверка этого поиска.' });
        const search = store.saveSearch(validateSearch(input), input?.id || undefined);
        send(response, 200, search);
      } else if (method === 'DELETE' && pathname.startsWith('/api/searches/')) {
        const id = pathname.split('/').at(-1);
        if (activeCheck === id) return send(response, 409, { error: 'Идёт проверка этого поиска.' });
        if (!store.read().searches.some(search => search.id === id)) return send(response, 404, { error: 'Поиск не найден.' });
        store.removeSearch(id);
        send(response, 200, { removed: id });
      } else if (method === 'POST' && pathname === '/api/directions/delete') {
        const input = await readJson(request);
        if (input?.confirm !== true || ![input.from, input.to].every(code => typeof code === 'string' && /^[A-Z]{3}$/.test(code)) || input.from === input.to) {
          throw new InputError('Укажите направление и подтвердите удаление.');
        }
        const matches = search => directionKey(search) === directionKey(input);
        const state = store.read();
        if (state.searches.some(search => search.id === activeCheck && matches(search))) {
          return send(response, 409, { error: 'Остановите проверку этого направления или дождитесь её завершения.' });
        }
        if (!state.searches.some(matches) && !state.history.some(check => matches(check.parameters))
          && !readProjectHistory(state, directory().sources, archiveDirectory).rows.some(row => matches(row.query))) {
          return send(response, 404, { error: 'Направление не найдено. Обновите страницу.' });
        }
        store.removeDirection(input);
        const exportError = await updateHistory(store.read()).exportsReady;
        send(response, 200, { exportError });
      } else if (method === 'POST' && ['/api/checks', '/api/checks/manual'].includes(pathname)) {
        const input = await readJson(request);
        const search = store.read().searches.find(item => item.id === input?.id);
        if (!search) return send(response, 404, { error: 'Сначала сохраните поиск.' });
        if (activeCheck) return send(response, 409, { error: 'Дождитесь завершения текущей проверки.' });
        validateSearch(search);
        const { sources, sourceError } = directory();
        if (sourceError) throw new InputError(sourceError);
        if (pathname.endsWith('/manual')) {
          if (isFlexible(search)) throw new InputError('Для ручной записи сохраните поиск на конкретные даты.');
          return send(response, 200, store.appendCheck(search, [validateManual(input, search, sources)]));
        }
        if (!sources.some(source => supportsAutomatic(source, search))) throw new InputError('Для этого маршрута в sources.csv нет площадок с автоматической проверкой.');
        if (isFlexible(search)) {
          const initial = store.appendCheck(search, [], { range: { total: departuresFor(search).length, status: 'running', days: [] } });
          rangeController = new AbortController();
          activeCheck = search.id;
          const signal = rangeController.signal;
          void runDateRange({ search, run: checkRange, signal, store, initial, sources })
            .catch(error => process.stderr.write(`Date range: ${error.message}\n`))
            .finally(() => {
              activeCheck = null;
              rangeController = null;
            });
          return send(response, 202, initial);
        }
        activeCheck = search.id;
        const startedAt = new Date().toISOString();
        try {
          const results = (await check(search, sources)).flatMap(item => {
            const source = sources.find(entry => entry.id === sourceId(item.source));
            if (!source) return [];
            return [{
              ...item, source: source.id, sourceName: source.name, sourceUrl: source.url,
              currency: source.currency, url: item.url || sourceUrl(source, search),
            }];
          });
          send(response, 200, store.appendCheck(search, results, { startedAt }));
        } finally {
          activeCheck = null;
        }
      } else {
        send(response, 404, { error: 'Страница не найдена.' });
      }
    } catch (error) {
      const expected = error instanceof InputError;
      if (!expected) process.stderr.write(`${error.name}: ${error.message}\n`);
      send(response, expected ? 400 : 500, { error: expected ? error.message : 'Не удалось завершить действие. Повторите попытку.' });
    }
  });
}

async function existingInstance(url) {
  try {
    const response = await fetch(url + '/api/health', { signal: AbortSignal.timeout(1800), redirect: 'error' });
    return response.ok && (await response.json()).instance === instance;
  } catch {
    return false;
  }
}

function openBrowser(url) {
  execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true }, error => {
    if (error) console.error(`Откройте адрес ${url} в браузере.`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.TICKETS_PORT || 4173);
  const shouldOpen = process.platform === 'win32' && process.argv.includes('--open');
  const server = createServer();
  server.on('error', async error => {
    const url = `http://127.0.0.1:${port}`;
    if (error.code === 'EADDRINUSE' && await existingInstance(url)) {
      console.log(`Приложение уже запущено. ${url}`);
      if (shouldOpen) openBrowser(url);
      return;
    }
    console.error(error.code === 'EADDRINUSE'
      ? `Порт ${port} занят. Если открыта предыдущая версия приложения, закройте её и запустите снова.`
      : error.message);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    createApp({ server });
    const url = `http://127.0.0.1:${server.address().port}`;
    console.log(`Трекер авиабилетов открыт на ${url}`);
    if (shouldOpen) openBrowser(url);
  });
}
