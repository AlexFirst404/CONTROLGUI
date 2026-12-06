'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Readable } = require('stream');

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'controlgui-directory-api-'));
process.env.CONTROLGUI_DATA = path.join(fixture, 'panel');
const { handleApi } = require('../lib/api');
const { SERVERS_DIR, DATA_DIR, REGISTRY_FILE, serverDir } = require('../lib/paths');
const store = require('../lib/store');
const manager = require('../lib/manager');
const directories = require('../lib/serverdirectories');
const downloads = require('../lib/download');

let port = 27000;
function folder(name) { return fs.mkdtempSync(path.join(fixture, name)); }

async function request(url, method = 'GET', body, options = {}) {
  const result = await new Promise((resolve) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url, method, headers: {}, cgLocal: true, cgUser: { admin: true, perms: { admin: true } }, ...options });
    const res = { headersSent: false,
      writeHead(status) { this.status = status; this.headersSent = true; },
      end(payload) { resolve({ status: this.status, body: JSON.parse(payload) }); },
    };
    handleApi(req, res);
  });
  // HTTP-обработчик освобождает lock в finally, после отправки JSON.
  await new Promise(setImmediate);
  return result;
}

function create(fields) {
  return request('/api/servers', 'POST', {
    name: 'Проверочный сервер', type: 'custom', eulaAccepted: true, port: ++port, ...fields,
  });
}

function move(id, directory, options) { return request('/api/servers/' + id + '/move', 'POST', { directory }, options); }

test('выбор папок и перенос доступны только владельцу с loopback', async () => {
  const response = await request('/api/local-directories');
  assert.equal(response.status, 200);
  assert.ok(response.body.entries.some(({ path: dir }) => dir === fs.realpathSync.native(SERVERS_DIR)));
  for (const options of [{ cgRemote: true }, { cgLocal: false }, { cgUser: { perms: { 'server.create': true, 'settings.edit': true } } }]) {
    assert.equal((await request('/api/local-directories', 'GET', undefined, options)).status, 403);
    const existing = (await create()).body;
    assert.equal((await move(existing.id, fixture, options)).status, 403);
    const rejected = await request('/api/servers', 'POST', {
      name: 'Нельзя создать', type: 'custom', port: ++port, eulaAccepted: true, directory: fixture,
    }, options);
    assert.equal(rejected.status, 403);
  }
});

test('новый сервер и прокси создаются в выбранной папке, удаление не трогает родителя', async (t) => {
  const parent = folder('Игровые серверы ');
  const marker = path.join(parent, 'не удалять.txt');
  fs.writeFileSync(marker, 'важный файл');
  const creation = await create({ directory: parent });
  assert.equal(creation.status, 201);
  const { id } = creation.body;
  const target = path.join(fs.realpathSync.native(parent), id);
  assert.equal(creation.body.path, target);
  assert.equal(creation.body.inPlace, false);
  assert.equal(store.get(id).managedDir, target);
  assert.match(fs.readFileSync(path.join(target, 'server.properties'), 'utf8'), /server-port=/);
  assert.equal(fs.existsSync(path.join(SERVERS_DIR, id)), false);
  assert.equal((await request('/api/servers/' + id, 'DELETE')).status, 200);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'важный файл');

  t.mock.method(downloads, 'resolveServerUrl', async () => 'https://example.invalid/server.jar');
  t.mock.method(downloads, 'downloadFile', async (_, file) => fs.writeFileSync(file, 'ядро'));
  const proxy = await create({ name: 'Прокси', type: 'velocity', version: 'test', directory: parent });
  assert.equal(proxy.status, 201);
  const proxyDirectory = path.join(fs.realpathSync.native(parent), proxy.body.id);
  assert.equal(proxy.body.path, proxyDirectory);
  assert.ok(fs.existsSync(path.join(proxyDirectory, 'velocity.toml')));
  assert.ok(fs.existsSync(path.join(proxyDirectory, 'server.jar')));
  assert.equal(fs.existsSync(path.join(SERVERS_DIR, proxy.body.id)), false);
});

test('переносит мир, настройки и локальную Java, сохраняет ID, бэкапы и статистику', async () => {
  const { id, path: origin } = (await create()).body;
  const world = path.join(origin, 'world', 'region');
  fs.mkdirSync(world, { recursive: true });
  fs.writeFileSync(path.join(world, 'r.0.0.mca'), 'регион');
  fs.writeFileSync(path.join(origin, 'server.jar'), 'ядро');
  fs.mkdirSync(path.join(origin, 'java'));
  const javaPath = path.join(origin, 'java', 'launcher');
  fs.writeFileSync(javaPath, 'java');
  store.update(id, { javaPath });
  const backupDirectory = path.join(process.env.CONTROLGUI_DATA, 'backups', id);
  const statsDirectory = path.join(DATA_DIR, 'server-statistics');
  fs.mkdirSync(backupDirectory, { recursive: true });
  fs.mkdirSync(statsDirectory, { recursive: true });
  fs.writeFileSync(path.join(backupDirectory, '2026-01-01.tar.gz'), 'архив');
  fs.writeFileSync(path.join(statsDirectory, id + '.json'), 'статистика');

  const parent = folder('новый диск ');
  const moved = await move(id, parent);
  assert.equal(moved.status, 200);
  assert.equal(moved.body.moveWarning, undefined);
  const target = path.join(fs.realpathSync.native(parent), id);
  assert.equal(moved.body.id, id);
  assert.equal(moved.body.path, target);
  assert.equal(moved.body.jarReady, true);
  assert.equal(moved.body.moving, false);
  assert.equal(moved.body.javaPath, path.join(target, 'java', 'launcher'));
  assert.equal(serverDir(id), target);
  assert.equal(fs.existsSync(origin), false);
  assert.equal(fs.readFileSync(path.join(target, 'world', 'region', 'r.0.0.mca'), 'utf8'), 'регион');
  assert.equal(fs.readFileSync(path.join(backupDirectory, '2026-01-01.tar.gz'), 'utf8'), 'архив');
  assert.equal(fs.readFileSync(path.join(statsDirectory, id + '.json'), 'utf8'), 'статистика');
  const back = await move(id, SERVERS_DIR);
  assert.equal(back.status, 200);
  assert.equal(back.body.path, origin);
  assert.equal(fs.existsSync(target), false);
});

test('перенос импортированной папки сохраняет правило удаления только записи', async () => {
  const source = folder('импорт ');
  fs.writeFileSync(path.join(source, 'server.jar'), 'существующий файл');
  const imported = await create({ import: true, importMode: 'inplace', importPath: source });
  assert.equal(imported.status, 201);
  const moved = await move(imported.body.id, folder('перенос импорта '));
  assert.equal(moved.status, 200);
  assert.equal(moved.body.inPlace, true);
  assert.equal(fs.existsSync(source), false);
  assert.equal((await request('/api/servers/' + imported.body.id, 'DELETE')).status, 200);
  assert.equal(fs.readFileSync(path.join(moved.body.path, 'server.jar'), 'utf8'), 'существующий файл');
});

test('занятый сервер и существующее назначение не меняют пути или файлы', async () => {
  const { id, path: source } = (await create()).body;
  const parent = folder('занято ');
  const runtime = manager.getState(id);
  for (const [field, value] of [['proc', {}], ['backupCreating', true], ['restoring', true], ['javaInstalling', true]]) {
    const previous = runtime[field];
    runtime[field] = value;
    try { assert.equal((await move(id, parent)).status, 409); }
    finally { runtime[field] = previous; }
  }
  const occupied = path.join(parent, id);
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, 'не удалять'), 'чужие данные');
  assert.equal((await move(id, parent)).status, 409);
  assert.equal(serverDir(id), source);
  assert.equal(fs.readFileSync(path.join(occupied, 'не удалять'), 'utf8'), 'чужие данные');
});

test('ошибка реестра сохраняет оригинал и снимает блокировку, незавершённая копия очищена', async (t) => {
  const { id, path: source } = (await create()).body;
  const parent = folder('неудача ');
  const originalRename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === REGISTRY_FILE) throw Object.assign(new Error('Ошибка тестового диска'), { code: 'ENOSPC' });
    return originalRename(from, to);
  });
  const failed = await move(id, parent);
  assert.equal(failed.status, 503);
  assert.match(failed.body.error, /Исходная папка осталась/);
  assert.equal(serverDir(id), source);
  assert.match(fs.readFileSync(path.join(source, 'server.properties'), 'utf8'), /server-port=/);
  assert.equal(fs.existsSync(path.join(parent, id)), false);
  assert.equal(manager.getState(id).moving, false);
  mocked.mock.restore();
  assert.equal((await move(id, parent)).status, 200);
});

test('во время копирования нельзя запустить сервер, писать в него или импортировать временную папку', async (t) => {
  const { id, path: source } = (await create()).body;
  const parent = folder('параллельный ');
  const target = path.join(parent, id);
  const copy = directories.copyDirectory;
  let release;
  let reached;
  const barrier = new Promise((resolve) => { release = resolve; });
  const reachedCopy = new Promise((resolve) => { reached = resolve; });
  t.mock.method(directories, 'copyDirectory', async (...args) => {
    const verify = await copy(...args);
    reached();
    await barrier;
    return verify;
  });
  const operation = move(id, parent);
  try {
    await reachedCopy;
    const summary = await request('/api/servers/' + id);
    assert.equal(summary.body.moving, true);
    assert.equal(summary.body.path, source);
    assert.equal((await request('/api/servers/' + id + '/start', 'POST')).status, 409);
    assert.equal((await request('/api/servers/' + id + '/file', 'PUT', { path: 'example', content: 'новое' })).status, 409);
    assert.equal((await create({ import: true, importMode: 'inplace', importPath: target })).status, 409);
  } finally { release(); }
  assert.equal((await operation).status, 200);
});

test('если исходник изменился после фиксации, старая папка не удаляется молча', async (t) => {
  const { id, path: source } = (await create()).body;
  const originalUpdate = store.update;
  const file = 'server.properties';
  t.mock.method(store, 'update', (serverId, patch) => {
    const result = originalUpdate(serverId, patch);
    if (serverId === id && patch.managedDir) fs.appendFileSync(path.join(source, file), 'edited=true\n');
    return result;
  });
  const response = await move(id, folder('предупреждение '));
  assert.equal(response.status, 200);
  assert.match(response.body.moveWarning, /не удалось очистить старую папку/);
  const retired = response.body.moveWarning.split('Проверьте: ')[1];
  assert.match(fs.readFileSync(path.join(retired, file), 'utf8'), /edited=true/);
  assert.doesNotMatch(fs.readFileSync(path.join(response.body.path, file), 'utf8'), /edited=true/);
});

test.after(() => {
  for (const { id } of store.all()) manager.dropState(id);
  fs.rmSync(fixture, { recursive: true, force: true });
});
