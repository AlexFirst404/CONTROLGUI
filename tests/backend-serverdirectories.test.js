'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'controlgui-directory-test-')));
const dataRoot = path.join(root, 'panel-data');
const external = path.join(root, 'Папки серверов');
fs.mkdirSync(external);
process.env.CONTROLGUI_DATA = dataRoot;

const { ROOT, DATA_DIR, SERVERS_DIR } = require('../lib/paths');
const { browse, canonicalDirectory, pathWithin, validateDestination, validateSource, copyDirectory } = require('../lib/serverdirectories');

function createFolder(name, parent = external) {
  return fs.mkdtempSync(path.join(parent, name + '-'));
}

test('выбор папки видит каталоги и скрытые подпапки, не файлы, и возвращает точные пути', async () => {
  const folder = createFolder('выбор');
  for (const name of ['Мир 10', 'Мир 2', '.скрытая']) fs.mkdirSync(path.join(folder, name));
  fs.writeFileSync(path.join(folder, 'не папка.txt'), 'файл');
  const roots = await browse(null);
  assert.equal(roots.path, null);
  assert.ok(roots.entries.some((item) => item.path === SERVERS_DIR));
  assert.ok(roots.entries.some((item) => item.path === path.parse(root).root));
  assert.deepEqual(await browse(folder), {
    path: folder,
    parent: external,
    entries: ['.скрытая', 'Мир 2', 'Мир 10'].map((name) => ({ name, path: path.join(folder, name) })),
  });
});

test('относительные пути, файлы и запрещённые Windows-пути не принимаются', async () => {
  assert.throws(() => canonicalDirectory('relative'), { status: 400 });
  assert.throws(() => canonicalDirectory(external + '\0'), { status: 400 });
  assert.throws(() => canonicalDirectory(path.join(external, 'нет такой папки')), { status: 404 });
  const folder = createFolder('file-check');
  const file = path.join(folder, 'file.txt');
  fs.writeFileSync(file, '');
  await assert.rejects(browse(file), { status: 400 });
  if (process.platform === 'win32') {
    for (const invalid of ['C:relative', '\\rooted', '\\\\localhost\\share', '\\\\?\\C:\\',
      'C:\\Users::$DATA', 'C:\\COM1.txt', 'C:\\dir.', 'C:\\dir ']) {
      assert.throws(() => canonicalDirectory(invalid), { status: 400 }, invalid);
    }
  }
});

test('назначение — новая папка по id; служебные папки и пересечения отклоняются', () => {
  assert.equal(validateDestination(external, 'my-server'), path.join(external, 'my-server'));
  assert.equal(validateDestination(SERVERS_DIR, 'my-server'), path.join(SERVERS_DIR, 'my-server'));
  assert.throws(() => validateDestination(external, '..'), { status: 400 });
  for (const folder of [ROOT, DATA_DIR, dataRoot]) {
    assert.throws(() => validateDestination(folder, 'my-server'), { status: 400 });
  }
  const existing = createFolder('existing');
  const child = createFolder('child', existing);
  assert.throws(() => validateDestination(external, path.basename(existing)), { status: 409, code: 'EEXIST' });
  assert.throws(() => validateDestination(external, 'new-parent', [path.join(external, 'new-parent', 'child')]), { status: 409 });
  assert.throws(() => validateDestination(child, 'new-child', [existing]), { status: 409 });
  assert.equal(pathWithin(path.join(external, '..safe', 'd'), external), true);
  assert.equal(pathWithin(path.join(root, 'another-directory'), external), false);
});

test('исходная папка может быть штатной или импортированной, но не родителем другого сервера', () => {
  const local = path.join(SERVERS_DIR, 'moved-id');
  fs.mkdirSync(local);
  const imported = createFolder('imported');
  const nested = createFolder('nested', imported);
  assert.equal(validateSource(local, 'moved-id'), local);
  assert.equal(validateSource(imported, 'another-id'), imported);
  assert.throws(() => validateSource(local, 'different-id'), { status: 400 });
  assert.throws(() => validateSource(imported, 'another-id', [nested]), { status: 409 });
  assert.throws(() => validateSource(nested, 'another-id', [imported]), { status: 409 });
  assert.throws(() => validateSource(path.parse(root).root, 'another-id'), { status: 400 });
});

test('junction и ссылки не открывают путь в служебные или чужие папки', async () => {
  const parent = createFolder('link-parent');
  const alias = path.join(parent, 'alias');
  fs.symlinkSync(DATA_DIR, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => validateDestination(alias, 'new-server'), { status: 400 });
  assert.throws(() => validateSource(alias, 'new-server'), { status: 400 });
  assert.throws(() => validateDestination(parent, 'alias'), { status: 409, code: 'EEXIST' });
  assert.deepEqual((await browse(parent)).entries, []);
  const source = createFolder('source-with-link');
  const linkName = path.join(source, 'external-directory');
  fs.symlinkSync(external, linkName, process.platform === 'win32' ? 'junction' : 'dir');
  const destination = path.join(parent, 'copy');
  await assert.rejects(copyDirectory(source, destination), { status: 400 });
  assert.equal(fs.existsSync(path.join(destination, path.basename(linkName))), false);
  assert.equal(fs.lstatSync(linkName).isSymbolicLink(), true);
});

test('копирование сохраняет содержимое миров, скрытые файлы, пустые папки, режим и время записи', async () => {
  const source = createFolder('world-source');
  const destination = path.join(external, 'copied-world');
  const world = path.join(source, 'world');
  fs.mkdirSync(world);
  fs.mkdirSync(path.join(world, 'empty-dir'));
  const data = Buffer.alloc(2 * 1024 * 1024 + 27, 0x86);
  data[0] = 0x12;
  data[data.length - 1] = 0x34;
  const region = path.join(world, 'Мир.mca');
  fs.writeFileSync(region, data, { mode: 0o640 });
  fs.writeFileSync(path.join(source, '.hidden'), 'данные');
  fs.writeFileSync(path.join(world, 'empty-file'), '');
  const time = new Date('2024-01-02T03:04:05.000Z');
  fs.utimesSync(region, time, time);
  fs.utimesSync(world, time, time);
  let claimed;
  await copyDirectory(source, destination, (stat) => { claimed = stat; });
  const claimedNow = fs.statSync(destination, { bigint: true });
  assert.equal(claimed.ino, claimedNow.ino);
  assert.equal(claimed.dev, claimedNow.dev);
  const copiedWorld = path.join(destination, 'world');
  const copiedRegion = path.join(copiedWorld, 'Мир.mca');
  assert.deepEqual(fs.readFileSync(copiedRegion), data);
  assert.equal(fs.statSync(copiedRegion).mtimeMs, time.getTime());
  assert.equal(fs.statSync(copiedWorld).mtimeMs, time.getTime());
  if (process.platform !== 'win32') assert.equal(fs.statSync(copiedRegion).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(path.join(destination, '.hidden'), 'utf8'), 'данные');
  assert.equal(fs.statSync(path.join(copiedWorld, 'empty-file')).size, 0);
  assert.deepEqual(fs.readdirSync(path.join(copiedWorld, 'empty-dir')), []);
  assert.deepEqual(fs.readFileSync(region), data);
});

test('чужая папка не трогается даже при коллизии после валидации', async () => {
  const source = createFolder('source-for-collision');
  const destination = createFolder('existing-target');
  const file = path.join(destination, 'keep');
  fs.writeFileSync(file, 'не трогать');
  let claimed = false;
  await assert.rejects(copyDirectory(source, destination, () => { claimed = true; }), { status: 409, code: 'EEXIST' });
  assert.equal(claimed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'не трогать');
  await assert.rejects(copyDirectory(source, path.join(source, 'copy')), { status: 400 });
});

test('изменение уже прочитанного файла во время переноса прекращает операцию', async () => {
  const source = createFolder('live-source');
  const destination = path.join(external, 'changing-copy');
  const first = path.join(source, 'a-old');
  fs.writeFileSync(first, 'содержимое');
  fs.writeFileSync(path.join(source, 'z-later'), 'следующий файл');
  const original = fs.promises.open;
  fs.promises.open = function open(file, flags, ...args) {
    if (file === path.join(destination, 'z-later')) fs.appendFileSync(first, ' изменилось');
    return original.call(this, file, flags, ...args);
  };
  try { await assert.rejects(copyDirectory(source, destination), { status: 409 }); }
  finally { fs.promises.open = original; }
  assert.equal(fs.readFileSync(first, 'utf8'), 'содержимое изменилось');
  assert.equal(fs.readFileSync(path.join(destination, 'a-old'), 'utf8'), 'содержимое');
});

test('проверка перед удалением принимает переименование и отклоняет новые изменения мира', async () => {
  const source = createFolder('retire-source');
  const destination = path.join(external, 'retire-copy');
  const staged = path.join(createFolder('retire-stage'), 'old-server');
  fs.mkdirSync(path.join(source, 'world'));
  fs.writeFileSync(path.join(source, 'world', 'level.dat'), 'сохранённый мир');
  const verifyRetired = await copyDirectory(source, destination);
  fs.renameSync(source, staged);
  await verifyRetired(staged);
  fs.appendFileSync(path.join(staged, 'world', 'level.dat'), ' изменён после переноса');
  await assert.rejects(verifyRetired(staged), { status: 409 });
  assert.equal(fs.readFileSync(path.join(destination, 'world', 'level.dat'), 'utf8'), 'сохранённый мир');
});

test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
