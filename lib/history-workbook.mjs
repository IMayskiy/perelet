import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { groupHistory } from './history.mjs';

export function spreadsheetTools() {
  const modules = process.env.TICKETS_SPREADSHEET_MODULES
    || join(homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules');
  const resolve = createRequire(join(modules, '_tickets.cjs')).resolve;
  try {
    return import(pathToFileURL(resolve('@oai/artifact-tool')).href);
  } catch {
    throw new Error('Для файла Excel нужен комплект библиотек Codex или путь TICKETS_SPREADSHEET_MODULES.');
  }
}

function shortDate(date) {
  return date ? date.slice(8, 10) + '.' + date.slice(5, 7) : '';
}

function sheetName(query, used) {
  const dates = [query.departure, query.departureEnd || query.returnDate].filter(Boolean).map(shortDate).join('–');
  const base = (query.from + '-' + query.to + ' ' + dates + (query.departureEnd ? ' гибк.' : '')).slice(0, 27).trim();
  let name = base;
  for (let i = 2; used.has(name); i++) name = base + ' ' + i;
  used.add(name);
  return name;
}

function excelDate(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed) : null;
}

function text(value) {
  return typeof value === 'string' && value.startsWith('=') ? "'" + value : value;
}

export async function buildHistoryWorkbook(rows) {
  const { Workbook } = await spreadsheetTools();
  const workbook = Workbook.create();
  const used = new Set();
  for (const { query, rows: entries } of groupHistory(rows)) {
    const sheet = workbook.worksheets.add(sheetName(query, used));
    sheet.showGridLines = false;
    sheet.getRange('A2').values = [[query.from + ' → ' + query.to]];
    sheet.getRange('A2').format.font = { name: 'Arial', size: 15, bold: true, color: '#203e34' };
    const window = [query.departure, query.departureEnd || query.returnDate].filter(Boolean).join(' — ');
    const confirmations = query.archive ? 'архив наблюдений' : [
      query.departureEnd ? (query.stayDays == null ? 'в одну сторону' : 'дней между вылетами: ' + query.stayDays) : '',
      query.checkedBag ? 'с багажом' : 'багаж необязателен',
      query.maxStops === 'any' ? '' : 'пересадок до ' + query.maxStops,
    ].filter(Boolean).join(' · ');
    sheet.getRange('A3').values = [[(query.departureEnd ? 'Период вылета ' : 'Даты поездки ') + window + ' · взрослых: ' + query.adults + ' · ' + confirmations]];
    sheet.getRange('A3').format.font = { name: 'Arial', size: 10, italic: true, color: '#54655d' };
    const headers = ['Проверено, UTC', 'Вылет', 'Возврат', 'Площадка', 'Цена', 'Валюта', 'За кого', 'Результат', 'Тип записи', 'Детали', 'Адрес выдачи'];
    const last = entries.length + 5;
    sheet.getRange('A5:K5').values = [headers];
    sheet.getRange('A5:K5').format = {
      fill: '#29483c', font: { name: 'Arial', size: 10, bold: true, color: '#ffffff' },
      horizontalAlignment: 'center', verticalAlignment: 'center', rowHeightPx: 30,
    };
    const values = entries.map(row => [
      excelDate(row.checkedAt), excelDate(row.departure), excelDate(row.returnDate),
      row.name, row.price, row.currency, row.unit, row.status, row.kind, row.note, row.url,
    ].map(text));
    sheet.getRange('A6:K' + last).values = values;
    sheet.getRange('A6:K' + last).format = { font: { name: 'Arial', size: 10, color: '#20322b' }, rowHeightPx: 24, verticalAlignment: 'center' };
    sheet.getRange('A6:A' + last).setNumberFormat('yyyy-mm-dd hh:mm:ss');
    sheet.getRange('B6:C' + last).setNumberFormat('yyyy-mm-dd');
    sheet.getRange('E6:E' + last).setNumberFormat('#,##0');
    sheet.getRange('A6:C' + last).format.horizontalAlignment = 'center';
    sheet.getRange('F6:F' + last).format.horizontalAlignment = 'center';
    const widths = [154, 102, 102, 126, 100, 75, 108, 190, 145, 480, 260];
    widths.forEach((width, index) => { sheet.getRangeByIndexes(4, index, entries.length + 1, 1).format.columnWidthPx = width; });
    for (let i = 0; i < entries.length; i++) {
      const row = i + 6;
      if (i % 2 === 1) sheet.getRange('A' + row + ':K' + row).format.fill = '#f0f5f1';
      if (entries[i].price != null && !Number.isInteger(entries[i].price)) sheet.getRange('E' + row).setNumberFormat('#,##0.00');
      if (entries[i].note?.length > 65) {
        sheet.getRange('J' + row).format.wrapText = true;
        sheet.getRange('J' + row).format.rowHeightPx = 20 * Math.ceil(entries[i].note.length / 65);
      }
    }
    sheet.freezePanes.freezeRows(5);
  }
  if (!used.size) workbook.worksheets.add('История').getRange('A2').values = [['Пока нет проверок']];
  workbook.recalculate();
  return workbook;
}

export function historyWorkbookWriter(file) {
  let signature;
  let pending = Promise.resolve();
  return function write(rows) {
    const next = JSON.stringify(rows);
    pending = pending.catch(() => {}).then(async () => {
      if (signature === next) {
        try { return await readFile(file); } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error; }
      }
      const { SpreadsheetFile } = await spreadsheetTools();
      const workbook = await buildHistoryWorkbook(rows);
      const xlsx = await SpreadsheetFile.exportXlsx(workbook);
      await mkdir(dirname(file), { recursive: true });
      const temp = file + '.' + randomUUID() + '.tmp.xlsx';
      try {
        await xlsx.save(temp);
        const bytes = await readFile(temp);
        await rename(temp, file);
        signature = next;
        return bytes;
      } finally {
        await unlink(temp).catch(() => {});
        await unlink(temp + '.inspect.ndjson').catch(() => {});
      }
    });
    return pending;
  };
}
