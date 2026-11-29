import { departuresFor, exactForDeparture, sourceId, sourceUrl } from './search.mjs';

function summarizeSource(source, search, range) {
  const items = range.days.flatMap(day => day.results.filter(item => item.source === source.id));
  const checked = items.filter(item => ['found', 'empty'].includes(item.status)).length;
  const offers = items.flatMap(item => item.offer ? [item.offer] : []).sort((a, b) => a.price - b.price);
  const problem = items.find(item => item.status === 'blocked') ?? items.find(item => item.status === 'error');
  const url = sourceUrl(source, exactForDeparture(search));
  const details = { source: source.id, sourceName: source.name, sourceUrl: source.url, currency: source.currency, url, checked, total: range.total, offers };
  if (checked === range.total) return { ...details, status: offers.length ? 'found' : 'empty' };
  if (checked) return { ...details, status: 'partial', message: problem?.message };
  if (problem) return { ...details, status: problem.status, message: problem.message };
  return null;
}

export async function runDateRange({ search, run, signal, store, initial, sources }) {
  const dates = departuresFor(search).map(departure => exactForDeparture(search, departure));
  const days = [];
  function publish(status) {
    const range = { total: dates.length, status, days: [...days] };
    const results = sources.map(source => summarizeSource(source, search, range)).filter(Boolean);
    store.updateCheck({ ...initial, range, results });
  }
  let failed = false;
  try {
    await run(dates, (date, results) => {
      days.push({
        departure: date.departure, returnDate: date.returnDate,
        results: results.flatMap(item => {
          const source = sources.find(entry => entry.id === sourceId(item.source));
          if (!source) return [];
          return [{
            source: source.id, sourceName: source.name, sourceUrl: source.url, currency: source.currency,
            url: item.url || sourceUrl(source, date), checkedAt: new Date().toISOString(),
            status: item.status, message: item.message, offer: item.offers[0],
          }];
        }),
      });
      publish('running');
    }, signal, sources);
  } catch (error) {
    failed = true;
    process.stderr.write(`Date range: ${error.message}\n`);
  } finally {
    const status = signal.aborted ? 'cancelled' : !failed && days.length === dates.length ? 'complete' : 'interrupted';
    publish(status);
  }
}
