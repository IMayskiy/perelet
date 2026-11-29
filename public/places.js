const countries = new Intl.DisplayNames(['ru'], { type: 'region', fallback: 'none' });
const items = [];
const byCode = new Map();

function normalize(text) {
  return text.toLowerCase().replaceAll('ё', 'е').normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\d]+/gu, ' ').trim();
}

export async function loadPlaces() {
  const response = await fetch('/places.json');
  if (!response.ok) throw new Error('Справочник аэропортов недоступен.');
  for (const [code, name, english, country, cityCode] of await response.json()) {
    const item = { code, name, english, country, cityCode, names: [normalize(name), normalize(english)].filter(Boolean) };
    items.push(item);
    if (!cityCode || !byCode.has(code)) byCode.set(code, item);
  }
}

export function placeName(code) {
  return byCode.get(code)?.name;
}

function matches(input) {
  const query = normalize(input);
  if (query.length < 2) return [];
  const ranked = [];
  for (const item of items) {
    const code = item.code.toLowerCase();
    const city = byCode.get(item.cityCode);
    const terms = item.names;
    let rank = 0;
    if (code === query || terms.includes(query)) rank = 6;
    else if (terms.some(name => name.startsWith(query))) rank = 5;
    else if (city?.names.includes(query)) rank = 4;
    else if (code.startsWith(query)) rank = 3;
    else if (terms.some(name => name.split(' ').some(term => term.startsWith(query)))) rank = 2;
    else if (city?.names.some(name => name.startsWith(query))) rank = 1;
    if (rank) ranked.push({ item, rank });
  }
  return ranked.sort((a, b) => b.rank - a.rank || Number(Boolean(a.item.cityCode)) - Number(Boolean(b.item.cityCode))
    || a.item.name.localeCompare(b.item.name, 'ru')).slice(0, 8).map(({ item }) => item);
}

export function connectPlaceField(field, list, fallbackName) {
  let options = [];
  let selected = -1;
  let chosenCode = '';

  function close() {
    list.replaceChildren();
    list.hidden = true;
    field.setAttribute('aria-expanded', 'false');
    field.removeAttribute('aria-activedescendant');
    options = [];
    selected = -1;
  }

  function setValue(code, name) {
    chosenCode = code;
    field.value = name && name !== code ? name + ' (' + code + ')' : code;
    close();
  }

  function select(index) {
    selected = index;
    for (const [position, option] of Array.from(list.children).entries()) {
      option.setAttribute('aria-selected', String(position === index));
    }
    field.setAttribute('aria-activedescendant', list.children[index].id);
    list.children[index].scrollIntoView({ block: 'nearest' });
  }

  function show() {
    close();
    options = matches(field.value);
    if (!options.length) return;
    for (const [index, item] of options.entries()) {
      const option = document.createElement('li');
      option.id = list.id + '-' + index;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      const title = document.createElement('strong');
      title.textContent = item.name + ' · ' + item.code;
      const detail = document.createElement('small');
      const region = /^[A-Z]{2}$/.test(item.country) ? countries.of(item.country) : '';
      const kind = item.cityCode ? (placeName(item.cityCode) || 'Аэропорт') : 'Все аэропорты города';
      detail.textContent = [kind, region].filter(Boolean).join(' · ');
      option.append(title, detail);
      option.addEventListener('pointerdown', event => event.preventDefault());
      option.addEventListener('click', () => setValue(item.code, item.name));
      list.append(option);
    }
    list.hidden = false;
    field.setAttribute('aria-expanded', 'true');
  }

  field.addEventListener('input', () => {
    chosenCode = '';
    show();
  });
  field.addEventListener('blur', close);
  field.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !list.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (list.hidden) show();
      if (list.hidden) return;
      event.preventDefault();
      const next = event.key === 'ArrowDown' ? Math.min(selected + 1, options.length - 1) : Math.max(selected - 1, 0);
      select(next);
    } else if (event.key === 'Enter' && !list.hidden && selected >= 0) {
      event.preventDefault();
      setValue(options[selected].code, options[selected].name);
    }
  });

  return {
    set: code => setValue(code, placeName(code) || fallbackName(code)),
    value() {
      if (chosenCode) return chosenCode;
      const typed = field.value.trim();
      const codes = new Set(items.filter(item => item.names.includes(normalize(typed))).map(item => item.code));
      if (codes.size === 1) return [...codes][0];
      return /^[a-z]{3}$/i.test(typed) ? typed.toUpperCase() : '';
    },
    refresh() {
      if (!chosenCode && document.activeElement === field) show();
    },
  };
}
