import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { defaultSearch, directionKey } from './search.mjs';

const outbound = { from: 'SVO', to: 'HAN', date: '2027-06-07', time: '19:30', arrivalDate: '2027-06-08', arrivalTime: '11:55', stops: 1, via: 'PEK' };
const inbound = { from: 'HAN', to: 'SVO', date: '2027-06-22', time: '04:30', arrivalDate: '2027-06-22', arrivalTime: '15:45', stops: 1, via: 'PEK' };

function initialState() {
  const checks = [['trip.com', 'Trip.com', 114376, 'Багаж включён в обе стороны'], ['aviasales', 'Авиасейлс', 123614, '2 места по 23 кг']];
  return {
    searches: [{ id: 'moscow-hanoi', ...defaultSearch }],
    history: [{
      id: 'baseline', searchId: 'moscow-hanoi', parameters: defaultSearch,
      checkedAt: '2026-11-20T20:01:22.000Z', recorded: true,
      results: checks.map(([source, sourceName, price, baggageLabel]) => ({
        source, sourceName, status: 'found', offers: [{
          source, price, carrier: 'Air China', legs: [outbound, inbound],
          baggage: 'included', baggageLabel,
        }],
      })),
    }],
  };
}

export function createStore(file, onChange = () => {}) {
  mkdirSync(dirname(file), { recursive: true });
  let state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : initialState();

  function commit(next) {
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
    renameSync(temporary, file);
    state = next;
    onChange(state);
  }

  if (!existsSync(file)) commit(state);
  return {
    read: () => state,
    saveSearch(input, id = randomUUID()) {
      const search = { id, ...input };
      const existing = state.searches.some(item => item.id === id);
      const searches = existing ? state.searches.map(item => item.id === id ? search : item) : [...state.searches, search];
      commit({ ...state, searches });
      return search;
    },
    removeSearch(id) {
      commit({ ...state, searches: state.searches.filter(search => search.id !== id) });
    },
    removeDirection(route) {
      const key = directionKey(route);
      const keeps = search => directionKey(search) !== key;
      commit({
        ...state,
        searches: state.searches.filter(keeps),
        history: state.history.filter(check => keeps(check.parameters)),
        deletedArchiveDirections: [...new Set([...(state.deletedArchiveDirections ?? []), key])],
      });
    },
    appendCheck(search, results, extra = {}) {
      const check = { id: randomUUID(), searchId: search.id, parameters: search, checkedAt: new Date().toISOString(), results, ...extra };
      commit({ ...state, history: [check, ...state.history] });
      return check;
    },
    updateCheck(check) {
      commit({ ...state, history: state.history.map(item => item.id === check.id ? check : item) });
    },
  };
}
