'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createManager } = require('../server');
const { TaskCenterWorker } = require('../lib/worker-client');

async function fixture(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'droidpod-task-center-'));
  const manager = createManager({ dataDir, port: 0, ...options });
  await manager.initialize();
  const address = await manager.listen();
  const base = `http://${address.address}:${address.port}`;
  const loginResponse = await fetch(base + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: manager.getDashboardToken() }) });
  const ownerCookie = (loginResponse.headers.get('set-cookie') || '').split(';')[0];
  if (loginResponse.status !== 200 || !ownerCookie) throw new Error('test_owner_login_failed');
  t.after(async () => { await manager.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  async function request(route, { method = 'GET', body, token, owner = true } = {}) {
    const response = await fetch(base + route, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { 'x-worker-token': token } : {}), ...(owner ? { cookie: ownerCookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  return { manager, request, base, dataDir, ownerCookie };
}

test('health endpoint is served locally', async t => {
  const { request } = await fixture(t);
  const result = await request('/api/health');
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.localOnly, true);
});

test('manager enforces the ten-slot limit and frees a slot on deletion', async t => {
  const { request } = await fixture(t);
  for (let i = 1; i <= 10; i++) {
    const created = await request('/api/tasks', { method: 'POST', body: { name: `Task ${i}`, kind: 'background' } });
    assert.equal(created.status, 201);
  }
  assert.equal((await request('/api/tasks', { method: 'POST', body: { name: 'Extra', kind: 'background' } })).status, 409);
  const first = (await request('/api/state')).body.tasks[0];
  assert.equal((await request(`/api/tasks/${first.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await request('/api/tasks', { method: 'POST', body: { name: 'Replacement', kind: 'background' } })).status, 201);
  assert.equal((await request('/api/state')).body.tasks.length, 10);
});

test('worker authentication is required and a worker can claim a compatible task', async t => {
  const { request, manager } = await fixture(t);
  const created = await request('/api/tasks', { method: 'POST', body: { name: 'Background job', kind: 'background' } });
  await request(`/api/tasks/${created.body.task.id}/start`, { method: 'POST', body: {} });
  assert.equal((await request('/api/workers/register', { method: 'POST', body: { name: 'worker-1', capabilities: ['background'] } })).status, 401);
  const token = manager.getWorkerToken();
  const registered = await request('/api/workers/register', { method: 'POST', token, body: { name: 'worker-1', capabilities: ['background'] } });
  assert.equal(registered.status, 201);
  const workerId = registered.body.worker.id;
  const claimed = await request(`/api/workers/${workerId}/next`, { token });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.task.status, 'running');
  assert.equal(claimed.body.task.id, created.body.task.id);
});

test('physical phone screen lease is exclusive', async t => {
  const { request, manager } = await fixture(t);
  const token = manager.getWorkerToken();
  const workers = [];
  for (let i = 1; i <= 2; i++) {
    const reg = await request('/api/workers/register', { method: 'POST', token, body: { name: `phone-worker-${i}`, capabilities: ['phone'] } });
    workers.push(reg.body.worker.id);
  }
  const ids = [];
  for (let i = 1; i <= 2; i++) {
    const task = await request('/api/tasks', { method: 'POST', body: { name: `Phone ${i}`, kind: 'phone' } });
    ids.push(task.body.task.id);
    await request(`/api/tasks/${ids[i - 1]}/start`, { method: 'POST', body: {} });
  }
  const first = await request(`/api/workers/${workers[0]}/next`, { token });
  const second = await request(`/api/workers/${workers[1]}/next`, { token });
  assert.equal(first.body.task.id, ids[0]);
  assert.equal(second.body.task, null);
});

test('worker can report transcript and a real screenshot without leaking frame data to state storage', async t => {
  const { request, manager, dataDir, ownerCookie } = await fixture(t);
  const token = manager.getWorkerToken();
  const reg = await request('/api/workers/register', { method: 'POST', token, body: { name: 'browser-worker', capabilities: ['browser'] } });
  const workerId = reg.body.worker.id;
  const created = await request('/api/tasks', { method: 'POST', body: { name: 'Browser task', kind: 'browser' } });
  const taskId = created.body.task.id;
  await request(`/api/tasks/${taskId}/start`, { method: 'POST', body: {} });
  await request(`/api/workers/${workerId}/next`, { token });
  assert.equal((await request(`/api/workers/${workerId}/events`, { method: 'POST', token, body: { taskId, type: 'message', role: 'assistant', content: 'تم تحليل الصفحة.' } })).status, 200);
  const screenshot = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lV8AAAAASUVORK5CYII=';
  assert.equal((await request(`/api/workers/${workerId}/events`, { method: 'POST', token, body: { taskId, type: 'screen', image: screenshot } })).status, 200);
  const state = (await request('/api/state')).body;
  assert.equal(state.tasks[0].hasFrame, true);
  assert.equal(state.tasks[0].events.some(e => e.content === 'تم تحليل الصفحة.'), true);
  const saved = await fs.readFile(path.join(dataDir, 'tasks.json'), 'utf8');
  assert.equal(saved.includes(screenshot), false);
  const frame = await fetch(`http://${manager.server.address().address}:${manager.server.address().port}/api/tasks/${taskId}/frame`, { headers: { cookie: ownerCookie } });
  assert.equal(frame.status, 200);
  assert.equal(frame.headers.get('content-type'), 'image/png');
  assert.equal((await frame.arrayBuffer()).byteLength > 0, true);
  const cachedFrame = await fetch(`http://${manager.server.address().address}:${manager.server.address().port}/api/tasks/${taskId}/frame`, { headers: { 'if-none-match': frame.headers.get('etag'), cookie: ownerCookie } });
  assert.equal(cachedFrame.status, 304);
});

test('camera wall exposes ten slots with real frame dimensions and worker click markers', async t => {
  const { request, manager, base } = await fixture(t);
  const worker = new TaskCenterWorker({ baseUrl: base, token: manager.getWorkerToken(), name: 'wall-worker', capabilities: ['browser'] });
  const registered = await worker.connect();
  const task = (await request('/api/tasks', { method: 'POST', body: { name: 'Live browser task', kind: 'browser' } })).body.task;
  await request(`/api/tasks/${task.id}/start`, { method: 'POST', body: {} });
  await worker.request(`/api/workers/${registered.id}/next`);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lV8AAAAASUVORK5CYII=';
  await worker.reportScreen(task.id, png, { width: 1280, height: 720 });
  await worker.reportAction(task.id, { action: 'click', x: 640, y: 360, width: 1280, height: 720, target: 'زر الدخول' });
  const state = (await request('/api/state')).body;
  const reported = state.tasks[0];
  assert.equal(reported.hasFrame, true);
  assert.equal(reported.frameWidth, 1280);
  assert.equal(reported.frameHeight, 720);
  assert.equal(reported.lastAction.action, 'click');
  assert.equal(reported.lastAction.x, 640);
  assert.equal(reported.lastAction.target, 'زر الدخول');
  assert.equal(state.workers[0].online, true);
  const viewer = await fetch(base + '/api/viewer-state');
  const wall = await viewer.json();
  assert.equal(wall.workers[0].id, registered.id);
  assert.equal(wall.tasks[0].workerId, registered.id);
  assert.equal(wall.tasks[0].lastAction.action, 'click');
  assert.equal(wall.tasks[0].frameWidth, 1280);
  assert.match(await (await fetch(base + '/viewer')).text(), /جدار مراقبة المهام/);
});

test('invalid task kinds and malformed frames are rejected', async t => {
  const { request, manager } = await fixture(t);
  assert.equal((await request('/api/tasks', { method: 'POST', body: { name: 'Invalid', kind: 'shell' } })).status, 400);
  const token = manager.getWorkerToken();
  const reg = await request('/api/workers/register', { method: 'POST', token, body: { name: 'phone-worker', capabilities: ['phone'] } });
  const task = await request('/api/tasks', { method: 'POST', body: { name: 'Phone task', kind: 'phone' } });
  await request(`/api/tasks/${task.body.task.id}/start`, { method: 'POST', body: {} });
  await request(`/api/workers/${reg.body.worker.id}/next`, { token });
  const bad = await request(`/api/workers/${reg.body.worker.id}/events`, { method: 'POST', token, body: { taskId: task.body.task.id, type: 'screen', image: 'data:image/svg+xml;base64,PHN2Zz4=' } });
  assert.equal(bad.status, 400);
});

test('background and browser concurrency limits are respected', async t => {
  const { request, manager } = await fixture(t);
  const token = manager.getWorkerToken();
  const workerIds = [];
  for (let i = 1; i <= 4; i++) {
    const reg = await request('/api/workers/register', { method: 'POST', token, body: { name: `worker-${i}`, capabilities: ['background', 'browser'] } });
    workerIds.push(reg.body.worker.id);
  }
  const backgroundIds = [];
  for (let i = 1; i <= 4; i++) {
    const task = await request('/api/tasks', { method: 'POST', body: { name: `BG ${i}`, kind: 'background' } });
    backgroundIds.push(task.body.task.id);
    await request(`/api/tasks/${task.body.task.id}/start`, { method: 'POST', body: {} });
  }
  const backgroundClaims = [];
  for (const workerId of workerIds) backgroundClaims.push((await request(`/api/workers/${workerId}/next`, { token })).body.task);
  assert.equal(backgroundClaims.filter(Boolean).length, 3);
  assert.deepEqual(backgroundClaims.filter(Boolean).map(t => t.id), backgroundIds.slice(0, 3));
});

test('browser session URLs reject unsafe schemes and are retained as links', async t => {
  const { request, manager } = await fixture(t);
  const token = manager.getWorkerToken();
  const reg = await request('/api/workers/register', { method: 'POST', token, body: { name: 'browser-worker', capabilities: ['browser'] } });
  const created = await request('/api/tasks', { method: 'POST', body: { name: 'Browser', kind: 'browser' } });
  const taskId = created.body.task.id;
  await request(`/api/tasks/${taskId}/start`, { method: 'POST', body: {} });
  await request(`/api/workers/${reg.body.worker.id}/next`, { token });
  const bad = await request(`/api/workers/${reg.body.worker.id}/events`, { method: 'POST', token, body: { taskId, type: 'url', url: 'javascript:alert(1)' } });
  assert.equal(bad.status, 400);
  const good = await request(`/api/workers/${reg.body.worker.id}/events`, { method: 'POST', token, body: { taskId, type: 'url', url: 'https://example.org/session' } });
  assert.equal(good.status, 200);
  assert.equal((await request('/api/state')).body.tasks[0].sessionUrl, 'https://example.org/session');
});


test('paused phone task keeps the screen reserved until the worker confirms cancellation', async t => {
  const { request, manager } = await fixture(t);
  const token = manager.getWorkerToken();
  const worker1 = (await request('/api/workers/register', { method: 'POST', token, body: { name: 'screen-one', capabilities: ['phone'] } })).body.worker.id;
  const worker2 = (await request('/api/workers/register', { method: 'POST', token, body: { name: 'screen-two', capabilities: ['phone'] } })).body.worker.id;
  const task1 = (await request('/api/tasks', { method: 'POST', body: { name: 'Screen one', kind: 'phone' } })).body.task.id;
  const task2 = (await request('/api/tasks', { method: 'POST', body: { name: 'Screen two', kind: 'phone' } })).body.task.id;
  await request(`/api/tasks/${task1}/start`, { method: 'POST', body: {} });
  await request(`/api/tasks/${task2}/start`, { method: 'POST', body: {} });
  await request(`/api/workers/${worker1}/next`, { token });
  await request(`/api/tasks/${task1}/pause`, { method: 'POST', body: {} });
  const pending = await request(`/api/workers/${worker1}/next`, { token });
  assert.equal(pending.body.cancelTaskId, task1);
  const blocked = await request(`/api/workers/${worker2}/next`, { token });
  assert.equal(blocked.body.task, null);
  const ack = await request(`/api/workers/${worker1}/heartbeat`, { method: 'POST', token, body: { ackCancelTaskId: task1 } });
  assert.equal(ack.body.cancelTaskId, null);
  const afterRelease = await request(`/api/workers/${worker2}/next`, { token });
  assert.equal(afterRelease.body.task.id, task2);
});

test('stale phone worker remains offline while its physical screen lease is retained', async t => {
  const { request, manager } = await fixture(t, { workerTtlMs: 10 });
  const token = manager.getWorkerToken();
  const registered = await request('/api/workers/register', { method: 'POST', token, body: { name: 'phone-worker', capabilities: ['phone'] } });
  const workerId = registered.body.worker.id;
  const task = (await request('/api/tasks', { method: 'POST', body: { name: 'Phone work', kind: 'phone' } })).body.task;
  await request(`/api/tasks/${task.id}/start`, { method: 'POST', body: {} });
  await request(`/api/workers/${workerId}/next`, { token });
  await new Promise(resolve => setTimeout(resolve, 30));
  const state = (await request('/api/state')).body;
  assert.equal(state.tasks[0].status, 'paused');
  assert.equal(state.screenLease.held, true);
  assert.equal(state.screenLease.pendingRelease, true);
  assert.equal(state.workers[0].online, false);
  const ack = await request(`/api/workers/${workerId}/heartbeat`, { method: 'POST', token, body: { ackCancelTaskId: task.id } });
  assert.equal(ack.status, 200);
  assert.equal((await request('/api/state')).body.screenLease.held, false);
});

test('phone screen lease survives manager restart until worker acknowledgement', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'droidpod-task-center-restart-'));
  const first = createManager({ dataDir, port: 0 });
  await first.initialize();
  const firstAddress = await first.listen();
  const base1 = `http://${firstAddress.address}:${firstAddress.port}`;
  const token = first.getWorkerToken();
  const auth1 = await fetch(base1 + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: first.getDashboardToken() }) });
  let ownerCookie = (auth1.headers.get('set-cookie') || '').split(';')[0];
  const call = async (base, route, method = 'GET', body) => {
    const response = await fetch(base + route, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'x-worker-token': token, cookie: ownerCookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const worker = (await call(base1, '/api/workers/register', 'POST', { name: 'persistent-phone', capabilities: ['phone'] })).body.worker;
  const task = (await call(base1, '/api/tasks', 'POST', { name: 'Persistent screen task', kind: 'phone' })).body.task;
  await call(base1, `/api/tasks/${task.id}/start`, 'POST', {});
  await call(base1, `/api/workers/${worker.id}/next`);
  await first.close();

  const second = createManager({ dataDir, port: 0 });
  await second.initialize();
  const secondAddress = await second.listen();
  const base2 = `http://${secondAddress.address}:${secondAddress.port}`;
  const auth2 = await fetch(base2 + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: second.getDashboardToken() }) });
  ownerCookie = (auth2.headers.get('set-cookie') || '').split(';')[0];
  t.after(async () => { await second.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const state = (await call(base2, '/api/state')).body;
  assert.equal(state.screenLease.held, true);
  assert.equal(state.screenLease.pendingRelease, true);
  assert.equal(state.tasks[0].status, 'paused');
  assert.equal(state.workers[0].online, false);
  const pending = await call(base2, `/api/workers/${worker.id}/next`);
  assert.equal(pending.body.task, null);
  assert.equal(pending.body.cancelTaskId, task.id);
  await call(base2, `/api/workers/${worker.id}/heartbeat`, 'POST', { ackCancelTaskId: task.id });
  assert.equal((await call(base2, '/api/state')).body.screenLease.held, false);
});

test('owner can release a retained screen lease only after explicit pause confirmation', async t => {
  const { request, manager } = await fixture(t);
  const token = manager.getWorkerToken();
  const worker = (await request('/api/workers/register', { method: 'POST', token, body: { name: 'phone-worker', capabilities: ['phone'] } })).body.worker;
  const task = (await request('/api/tasks', { method: 'POST', body: { name: 'Phone screen', kind: 'phone' } })).body.task;
  await request(`/api/tasks/${task.id}/start`, { method: 'POST', body: {} });
  await request(`/api/workers/${worker.id}/next`, { token });
  await request(`/api/tasks/${task.id}/pause`, { method: 'POST', body: {} });
  assert.equal((await request(`/api/tasks/${task.id}`, { method: 'DELETE' })).status, 409);
  assert.equal((await request(`/api/tasks/${task.id}/release-screen`, { method: 'POST', body: { confirmDroidPodPaused: false } })).status, 409);
  const released = await request(`/api/tasks/${task.id}/release-screen`, { method: 'POST', body: { confirmDroidPodPaused: true } });
  assert.equal(released.status, 200);
  assert.equal((await request('/api/state')).body.screenLease.held, false);
  assert.equal((await request(`/api/tasks/${task.id}`, { method: 'DELETE' })).status, 200);
});

test('a resumed phone task cannot be claimed by a second worker while old lease remains', async t => {
  const { request, manager } = await fixture(t);
  const token = manager.getWorkerToken();
  const worker1 = (await request('/api/workers/register', { method: 'POST', token, body: { name: 'screen-one', capabilities: ['phone'] } })).body.worker;
  const worker2 = (await request('/api/workers/register', { method: 'POST', token, body: { name: 'screen-two', capabilities: ['phone'] } })).body.worker;
  const task = (await request('/api/tasks', { method: 'POST', body: { name: 'Protected phone task', kind: 'phone' } })).body.task;
  await request(`/api/tasks/${task.id}/start`, { method: 'POST', body: {} });
  await request(`/api/workers/${worker1.id}/next`, { token });
  await request(`/api/tasks/${task.id}/pause`, { method: 'POST', body: {} });
  const resume = await request(`/api/tasks/${task.id}/resume`, { method: 'POST', body: {} });
  assert.equal(resume.status, 409);
  const second = await request(`/api/workers/${worker2.id}/next`, { token });
  assert.equal(second.body.task, null);
});

test('worker SDK can register, report a transcript, and complete a task', async t => {
  const { request, manager, base } = await fixture(t);
  const worker = new TaskCenterWorker({ baseUrl: base, token: manager.getWorkerToken(), name: 'sdk-test', capabilities: ['background'] });
  const registered = await worker.connect();
  const task = (await request('/api/tasks', { method: 'POST', body: { name: 'SDK task', kind: 'background' } })).body.task;
  await request(`/api/tasks/${task.id}/start`, { method: 'POST', body: {} });
  const assigned = await worker.request(`/api/workers/${registered.id}/next`);
  assert.equal(assigned.task.id, task.id);
  await worker.report(task.id, { type: 'message', role: 'assistant', content: 'Worker SDK is connected.' });
  await worker.finish(task.id, 'completed', 'SDK test finished');
  const state = (await request('/api/state')).body;
  assert.equal(state.tasks[0].status, 'completed');
  assert.equal(state.tasks[0].events.some(event => event.content === 'Worker SDK is connected.'), true);
});

test('dashboard and static assets are served', async t => {
  const { base, request } = await fixture(t);
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /مدير المهام وجدار المراقبة/);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  assert.equal((await fetch(base + '/styles.css')).status, 200);
  assert.equal((await request('/api/state', { method: 'GET' })).status, 200);
});

test('server refuses to bind to a non-loopback interface', async () => {
  assert.throws(() => createManager({ host: '0.0.0.0', port: 0 }), /loopback_host_required/);
});

test('browser concurrency is capped at two independent worker assignments', async t => {
  const { request, manager } = await fixture(t);
  const token = manager.getWorkerToken();
  const workerIds = [];
  for (let i = 1; i <= 3; i++) {
    const reg = await request('/api/workers/register', { method: 'POST', token, body: { name: `browser-${i}`, capabilities: ['browser'] } });
    workerIds.push(reg.body.worker.id);
    const task = await request('/api/tasks', { method: 'POST', body: { name: `Browser ${i}`, kind: 'browser' } });
    await request(`/api/tasks/${task.body.task.id}/start`, { method: 'POST', body: {} });
  }
  const results = [];
  for (const id of workerIds) results.push((await request(`/api/workers/${id}/next`, { token })).body.task);
  assert.equal(results.filter(Boolean).length, 2);
});

test('worker token file is private and does not appear in health response', async t => {
  const { request, manager, dataDir } = await fixture(t);
  const tokenPath = path.join(dataDir, 'worker.token');
  const stat = await fs.stat(tokenPath);
  assert.equal(stat.mode & 0o777, 0o600);
  const health = await request('/api/health');
  assert.equal(JSON.stringify(health.body).includes(manager.getWorkerToken()), false);
});

test('foreign browser origins are rejected', async t => {
  const { base } = await fixture(t);
  const response = await fetch(base + '/api/tasks', { method: 'POST', headers: { origin: 'https://attacker.example', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Injected', kind: 'background' }) });
  assert.equal(response.status, 403);
});


test('dashboard API requires the owner key and issues an HttpOnly SameSite session', async t => {
  const { request, manager, base, dataDir } = await fixture(t);
  assert.equal((await request('/api/state', { owner: false })).status, 401);
  assert.equal((await request('/api/tasks', { method: 'POST', owner: false, body: { name: 'Blocked', kind: 'background' } })).status, 401);
  const bad = await fetch(base + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) });
  assert.equal(bad.status, 401);
  const keyStat = await fs.stat(path.join(dataDir, 'dashboard.token'));
  assert.equal(keyStat.mode & 0o777, 0o600);
  const good = await fetch(base + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: manager.getDashboardToken() }) });
  assert.equal(good.status, 200);
  assert.match(good.headers.get('set-cookie') || '', /HttpOnly/);
  assert.match(good.headers.get('set-cookie') || '', /SameSite=Strict/);
});
