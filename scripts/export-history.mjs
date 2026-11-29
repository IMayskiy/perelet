import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { historyCsv, readProjectHistory, saveHistory } from '../lib/history.mjs';
import { readSources } from '../lib/sources.mjs';
import { historyWorkbookWriter } from '../lib/history-workbook.mjs';

const root = new URL('../', import.meta.url);
const stateFile = new URL('data/state.json', root);
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { history: [] };
const archive = fileURLToPath(new URL('Билет_Вьетнам/snapshots/', root));
const { rows, errors } = readProjectHistory(state, readSources(), archive);
if (errors.length) throw new Error('Не удалось прочитать снимки: ' + errors.join(', '));
saveHistory(fileURLToPath(new URL('data/history.csv', root)), historyCsv(rows));
await historyWorkbookWriter(fileURLToPath(new URL('data/history.xlsx', root)))(rows);
console.log('Записей в общей истории: ' + rows.length);
