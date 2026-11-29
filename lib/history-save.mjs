import { open, readdir, realpath, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { InputError } from './search.mjs';

const localPath = path => typeof path === 'string' && isAbsolute(path)
  && (process.platform !== 'win32' || /^[A-Z]:[\\/]/i.test(path));

async function directoryPath(path) {
  if (!localPath(path)) throw new InputError('Укажите полный путь к локальной папке.');
  try {
    const resolved = await realpath(path);
    if (localPath(resolved) && (await stat(resolved)).isDirectory()) return resolved;
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes(error.code)) throw error;
  }
  throw new InputError('Папка не найдена или недоступна.');
}

export async function historyFolders(requested, project, computer = false) {
  if (computer) {
    const roots = process.platform === 'win32' ? [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => letter + ':\\') : ['/'];
    const directories = await Promise.all(roots.map(async root => {
      try { return { name: root, path: await directoryPath(root) }; }
      catch { return null; }
    }));
    return { folder: null, parent: null, directories: directories.filter(Boolean) };
  }
  const folder = requested
    ? await directoryPath(requested)
    : await directoryPath(join(homedir(), 'Downloads')).catch(() => directoryPath(project));
  let entries;
  try { entries = await readdir(folder, { withFileTypes: true }); }
  catch { throw new InputError('Не удалось открыть папку. Выберите другую.'); }
  const directories = entries.filter(item => item.isDirectory() && !item.name.startsWith('.'))
    .map(item => ({ name: item.name, path: join(folder, item.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
  const parent = dirname(folder);
  return { folder, parent: parent === folder ? null : parent, directories };
}

export async function saveHistoryCopy(folder, format, contents) {
  const directory = await directoryPath(folder);
  for (let copy = 0; copy < 1000; copy++) {
    const name = 'history' + (copy ? ' (' + copy + ')' : '') + '.' + format;
    const destination = join(directory, name);
    let handle;
    try { handle = await open(destination, 'wx'); }
    catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    try {
      await handle.writeFile(contents);
      await handle.close();
      return name;
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(destination).catch(() => {});
      throw error;
    }
  }
  throw new InputError('В этой папке слишком много одноимённых файлов. Выберите другую.');
}
