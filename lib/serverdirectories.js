'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { ROOT, DATA_ROOT, DATA_DIR, SERVERS_DIR } = require('./paths');

const WINDOWS = process.platform === 'win32';
const FOLDER_LIMIT = 10000;
const DRIVE_PROBE_TIMEOUT_MS = 850;

function fail(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

function folderError(error, fallback) {
  if (error.status) return error;
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return fail(404, 'Папка не найдена', error.code);
  if (error.code === 'EEXIST') return fail(409, 'Папка назначения уже существует. Выберите другую папку', error.code);
  if (error.code === 'ENOSPC' || error.code === 'EDQUOT') return fail(507, 'Недостаточно места в папке назначения', error.code);
  if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EROFS') {
    return fail(403, 'Нет доступа к папке или её файлам. Проверьте права на чтение и запись', error.code);
  }
  if (error.code === 'EBUSY' || error.code === 'ETXTBSY') {
    return fail(409, 'Папка или её файлы заняты другой программой', error.code);
  }
  return fail(500, fallback, error.code);
}

function windowsReserved(name) {
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
}

function absoluteDirectory(value) {
  if (typeof value !== 'string' || value.length > 32767 || value.includes('\0') ||
      !path.isAbsolute(value) || (WINDOWS && !/^[a-z]:[\\/]/i.test(value))) {
    throw fail(400, 'Укажите абсолютный путь к локальной папке');
  }
  if (WINDOWS && value.slice(3).split(/[\\/]+/).some((part) =>
    part !== '.' && part !== '..' && (/[\x00-\x1f<>:"|?*]|[. ]$/.test(part) || windowsReserved(part)))) {
    // Имена устройств, NTFS-потоки и неоднозначные Win32-суффиксы не папки.
    throw fail(400, 'Путь содержит недопустимое имя папки');
  }
  return path.resolve(value);
}

function pathKey(value) {
  // Считаем регистр нечувствительным и на macOS: на APFS по умолчанию
  // отличается только написание; более строгий отказ на case-sensitive томе безопасен.
  return WINDOWS || process.platform === 'darwin' ? value.normalize('NFC').toLowerCase() : value;
}

function pathWithin(candidate, parent) {
  const rel = path.relative(pathKey(parent), pathKey(candidate));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function overlap(a, b) { return pathWithin(a, b) || pathWithin(b, a); }

function canonicalDirectory(input) {
  const value = absoluteDirectory(input);
  try {
    const real = absoluteDirectory(fs.realpathSync.native(value));
    if (!fs.statSync(real).isDirectory()) throw fail(400, 'Указанный путь не является папкой');
    return real;
  } catch (error) {
    throw folderError(error, 'Не удалось открыть выбранную папку');
  }
}

function comparablePath(input) {
  const value = path.resolve(input);
  try { return fs.realpathSync.native(value); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const parent = path.dirname(value);
    return parent === value ? value : path.join(comparablePath(parent), path.basename(value));
  }
}

function assertId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id) || (WINDOWS && windowsReserved(id))) {
    throw fail(400, 'Недопустимый идентификатор сервера');
  }
}

function checkLocation(candidate, id, serverRoots) {
  const defaultRoot = comparablePath(SERVERS_DIR);
  const defaultChild = path.join(defaultRoot, id);
  // Если корень установки — корень тома, резервируем только известные папки
  // приложения, иначе запрет поглотит весь том. Штатный child/id разрешён,
  // но не пересечение с реестром, бэкапами, Java или другими серверами.
  const dataRoot = comparablePath(DATA_ROOT);
  const codeRoot = comparablePath(ROOT);
  const protectedRoots = [DATA_DIR, ...['app', 'backups', 'runtime'].map((name) => path.join(DATA_ROOT, name))]
    .map(comparablePath);
  const standardChild = pathKey(candidate) === pathKey(defaultChild);
  if (standardChild && pathKey(path.join(dataRoot, path.basename(SERVERS_DIR))) !== pathKey(defaultRoot)) {
    throw fail(400, 'Штатная папка серверов указывает на другой каталог');
  }
  if (protectedRoots.some((root) => overlap(candidate, root)) ||
      (!standardChild && (overlap(candidate, defaultRoot) ||
        [dataRoot, codeRoot].some((root) => root !== path.parse(root).root && overlap(candidate, root))))) {
    throw fail(400, 'Нельзя использовать служебную папку CONTROLGUI или пересекающийся с ней путь');
  }
  if (serverRoots.some((root) => overlap(candidate, comparablePath(root)))) {
    throw fail(409, 'Выбранный путь пересекается с папкой существующего сервера');
  }
}

function validateDestination(parent, id, serverRoots = []) {
  assertId(id);
  const destination = path.join(canonicalDirectory(parent), id);
  try {
    checkLocation(destination, id, serverRoots);
    try { fs.lstatSync(destination); }
    catch (error) { if (error.code === 'ENOENT') return destination; throw error; }
    throw fail(409, 'Папка назначения уже существует. Выберите другую папку', 'EEXIST');
  } catch (error) {
    throw folderError(error, 'Не удалось проверить папку назначения');
  }
}

function validateSource(source, id, otherServerRoots = []) {
  assertId(id);
  const original = absoluteDirectory(source);
  try {
    const stat = fs.lstatSync(original);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw fail(400, 'Исходная папка сервера не должна быть символической ссылкой или файлом');
    }
    const canonical = canonicalDirectory(original);
    const parent = path.dirname(canonical);
    if (pathKey(parent) === pathKey(canonical) || fs.statSync(parent).dev !== stat.dev) {
      throw fail(400, 'Нельзя перемещать корень диска или точку подключения вместо папки сервера');
    }
    checkLocation(canonical, id, otherServerRoots);
    assertNoMounts(canonical);
    return canonical;
  } catch (error) {
    throw folderError(error, 'Не удалось проверить исходную папку сервера');
  }
}

function assertNoMounts(source) {
  if (process.platform !== 'linux') return;
  let contents;
  try { contents = fs.readFileSync('/proc/self/mountinfo', 'utf8'); }
  catch (error) {
    // У некоторых контейнеров /proc недоступен. Остаются проверки dev и
    // realpath при обходе; /proc не считается обязательным для запуска панели.
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return;
    throw error;
  }
  for (const line of contents.split('\n')) {
    const raw = line.split(' ', 6)[4];
    if (!raw) continue;
    const mount = raw.replace(/\\([0-7]{3})/g, (match, octal) => String.fromCharCode(parseInt(octal, 8)));
    if (pathWithin(mount, source)) throw unsupported();
  }
}

async function realDirectory(input) {
  const real = absoluteDirectory(await fsp.realpath(absoluteDirectory(input)));
  if (!(await fsp.stat(real)).isDirectory()) throw fail(400, 'Указанный путь не является папкой');
  return real;
}

async function rootEntry(entry) {
  let timeout;
  try {
    const resolved = realDirectory(entry.path).then((folder) => ({ name: entry.name, path: folder }), () => null);
    if (!WINDOWS) return await resolved;
    // Недоступный съёмный или сетевой диск не должен задерживать весь список.
    return await Promise.race([resolved, new Promise((resolve) => {
      timeout = setTimeout(() => resolve(null), DRIVE_PROBE_TIMEOUT_MS);
    })]);
  } finally { clearTimeout(timeout); }
}

async function browse(input) {
  try {
    if (input == null || input === '') {
      const candidates = [
        { name: 'Домашняя папка', path: os.homedir() },
        { name: 'Папка серверов CONTROLGUI', path: SERVERS_DIR },
        ...(WINDOWS ? Array.from('CDEFGHIJKLMNOPQRSTUVWXYZ', (letter) => ({ name: letter + ':', path: letter + ':\\' }))
          : [{ name: 'Файловая система', path: path.parse(ROOT).root }]),
      ];
      const roots = await Promise.all(candidates.map(rootEntry));
      return { path: null, parent: null, entries: roots.filter(Boolean) };
    }
    const folder = await realDirectory(input);
    const entries = [];
    const dirs = await fsp.opendir(folder);
    // opendir закрывается итератором даже при досрочном прекращении цикла.
    for await (const entry of dirs) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entries.length >= FOLDER_LIMIT) throw fail(400, 'Слишком много папок. Введите точный путь к нужной папке');
      entries.push({ name: entry.name, path: path.join(folder, entry.name) });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
    const parent = path.dirname(folder);
    return { path: folder, parent: pathKey(parent) === pathKey(folder) ? null : parent, entries };
  } catch (error) {
    throw folderError(error, 'Не удалось прочитать список папок');
  }
}

function sameObject(a, b) { return a.dev === b.dev && a.ino === b.ino; }

function signature(stat, includeCtime = true) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, includeCtime && stat.ctimeNs].join(':');
}

function changed() {
  return fail(409, 'Файлы сервера изменились во время переноса. Закройте программы, работающие с ними, и повторите попытку');
}

function unsupported() {
  return fail(400, 'Перенос не поддерживает символические ссылки, точки подключения и специальные файлы внутри папки сервера');
}

async function statEntry(file) {
  return fsp.lstat(file, { bigint: true });
}

async function assertUnchanged(file, before) {
  let after;
  try { after = await statEntry(file); }
  catch (error) { if (error.code === 'ENOENT') throw changed(); throw error; }
  if (signature(before) !== signature(after)) throw changed();
}

function setTimes(target, stat) {
  const atime = Number(stat.atimeNs) / 1e9;
  const mtime = Number(stat.mtimeNs) / 1e9;
  return typeof target === 'string' ? fsp.utimes(target, atime, mtime) : target.utimes(atime, mtime);
}

async function copyRegular(source, destination, before, buffer) {
  // O_NONBLOCK на POSIX исключает зависание при подмене файла именованным
  // каналом между lstat и open. На Windows перепроверяем открытый дескриптор.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const input = await fsp.open(source, flags);
  let output;
  try {
    if (signature(await input.stat({ bigint: true })) !== signature(before)) throw changed();
    output = await fsp.open(destination, 'wx', 0o600);
    // Держим свои дескрипторы для fstat/метаданных после копирования;
    // чтение ровно исходного объёма не зависнет на растущем файле.
    for (let remaining = before.size; remaining > 0n;) {
      const length = remaining < BigInt(buffer.length) ? Number(remaining) : buffer.length;
      const { bytesRead } = await input.read(buffer, 0, length, null);
      if (!bytesRead) throw changed();
      for (let offset = 0; offset < bytesRead;) {
        const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, null);
        if (!bytesWritten) throw fail(500, 'Запись файла прервана до завершения переноса');
        offset += bytesWritten;
      }
      remaining -= BigInt(bytesRead);
    }
    if (signature(await input.stat({ bigint: true })) !== signature(before) ||
        (await output.stat({ bigint: true })).size !== before.size) throw changed();
    await setTimes(output, before);
    await output.chmod(Number(before.mode & 0o777n));
  } finally {
    try { if (output) await output.close(); } finally { await input.close(); }
  }
}

// Контрольная сумма метаданных — без массива на весь мир. Повторный проход
// замечает также файлы, изменившиеся уже после их индивидуального копирования.
async function walk(source, destination, before, device, relative, hash, buffer) {
  if (before.dev !== device || before.isSymbolicLink() || (!before.isDirectory() && !before.isFile())) {
    throw unsupported();
  }
  // Переименование исходного корня в staging на POSIX меняет его ctime;
  // у вложенных объектов изменение ctime по-прежнему прерывает удаление.
  hash.update(JSON.stringify([relative, signature(before, !!relative)]) + '\n');
  if (before.isDirectory()) {
    if (pathKey(await fsp.realpath(source)) !== pathKey(source)) throw unsupported();
    const names = (await fsp.readdir(source)).sort();
    for (const name of names) {
      const child = path.join(source, name);
      const target = destination && path.join(destination, name);
      const stat = await statEntry(child);
      if (stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === device && target) await fsp.mkdir(target, { mode: 0o700 });
      await walk(child, target, stat, device, relative + '/' + name, hash, buffer);
    }
    if (destination) {
      await setTimes(destination, before);
      await fsp.chmod(destination, Number(before.mode & 0o777n));
    }
  } else if (destination) {
    await copyRegular(source, destination, before, buffer);
  }
  await assertUnchanged(source, before);
}

async function copyDirectory(source, destination, onClaim) {
  try {
    if (overlap(source, destination)) throw fail(400, 'Исходная папка и папка назначения пересекаются');
    assertNoMounts(source);
    const before = await statEntry(source);
    if (!before.isDirectory() || before.isSymbolicLink()) throw unsupported();
    const parent = path.dirname(destination);
    const originalParent = await statEntry(parent);
    if (!originalParent.isDirectory() || originalParent.isSymbolicLink() ||
        pathKey(await fsp.realpath(parent)) !== pathKey(parent)) throw unsupported();
    // Нельзя удалять или перезаписывать чужую папку при коллизии. Вызывающая
    // сторона получает подтверждённую личность только после своего mkdir.
    await fsp.mkdir(destination, { mode: 0o700 });
    const claimed = await statEntry(destination);
    if (!claimed.isDirectory() || claimed.isSymbolicLink() || !sameObject(originalParent, await statEntry(parent))) throw changed();
    if (onClaim) onClaim(claimed);
    const copied = crypto.createHash('sha256');
    await walk(source, destination, before, before.dev, '', copied, Buffer.allocUnsafe(1024 * 1024));
    const verified = crypto.createHash('sha256');
    await walk(source, null, before, before.dev, '', verified);
    assertNoMounts(source);
    const snapshot = copied.digest('hex');
    if (snapshot !== verified.digest('hex') || !sameObject(claimed, await statEntry(destination)) ||
        !sameObject(originalParent, await statEntry(parent))) throw changed();
    return async function verifyRetired(stagedSource) {
      assertNoMounts(stagedSource);
      const current = await statEntry(stagedSource);
      if (signature(current, false) !== signature(before, false)) throw changed();
      const hash = crypto.createHash('sha256');
      await walk(stagedSource, null, current, current.dev, '', hash);
      assertNoMounts(stagedSource);
      if (snapshot !== hash.digest('hex')) throw changed();
    };
  } catch (error) {
    throw folderError(error, 'Не удалось скопировать папку сервера');
  }
}

module.exports = { browse, canonicalDirectory, pathWithin, validateDestination, validateSource, assertNoMounts, copyDirectory };
