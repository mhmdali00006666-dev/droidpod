'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const MAX_TASKS = 10;
const MAX_EVENTS = 100;
const MAX_BACKGROUND = 3;
const MAX_BROWSER = 2;
const WORKER_TTL_MS = 60_000;
const FRAME_LIMIT = 900 * 1024;
const JSON_LIMIT = 2 * 1024 * 1024;
const KINDS = new Set(['background', 'browser', 'phone']);
const EVENT_TYPES = new Set(['log', 'message', 'progress', 'screen', 'url', 'action']);
const TASK_STATUSES = new Set(['idle', 'queued', 'running', 'paused', 'stopped', 'completed', 'failed']);

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(body);
}

function safeId() { return crypto.randomBytes(9).toString('base64url'); }
function cleanText(value, max = 4000) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
function validFrame(value) {
  if (typeof value !== 'string' || value.length > FRAME_LIMIT * 1.5 || Buffer.byteLength(value, 'utf8') > FRAME_LIMIT) return false;
  const match = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return false;
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > FRAME_LIMIT) return false;
  if (match[1] === 'png') return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (match[1] === 'jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}
function safeHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password
      ? parsed.href : null;
  } catch { return null; }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > JSON_LIMIT) throw Object.assign(new Error('body_too_large'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('invalid_json'), { status: 400 }); }
}

function publicTask(task) {
  return {
    id: task.id, slot: task.slot, name: task.name, kind: task.kind,
    description: task.description, status: task.status, createdAt: task.createdAt,
    queuedAt: task.queuedAt, startedAt: task.startedAt, finishedAt: task.finishedAt,
    workerId: task.workerId, summary: task.summary, progress: task.progress,
    screenLeaseHeld: Boolean(task.screenLeaseWorkerId),
    screenLeasePendingRelease: Boolean(task.screenLeaseWorkerId && task.screenLeasePendingRelease),
    screenLeaseWorkerName: task.screenLeaseWorkerName || null,
    events: task.events.slice(-MAX_EVENTS), lastFrameAt: task.lastFrameAt, sessionUrl: task.sessionUrl,
    hasFrame: Boolean(task.lastFrame), frameWidth: task.frameWidth || null, frameHeight: task.frameHeight || null,
    lastAction: task.lastAction || null
  };
}

function createManager(options = {}) {
  const dataDir = options.dataDir || path.join(__dirname, 'data');
  const host = options.host || '127.0.0.1';
  if (!['127.0.0.1', '::1'].includes(host) || net.isIP(host) === 0) throw new Error('loopback_host_required');
  const port = options.port ?? Number(process.env.PORT || 8789);
  const workerTtlMs = options.workerTtlMs ?? WORKER_TTL_MS;
  const tasks = [];
  const workers = new Map();
  const tokenPath = path.join(dataDir, 'worker.token');
  const dashboardTokenPath = path.join(dataDir, 'dashboard.token');
  const sessions = new Map();
  const statePath = path.join(dataDir, 'tasks.json');
  let workerToken = '';
  let dashboardToken = '';
  let persistChain = Promise.resolve();

  async function persist() {
    const payload = tasks.map(task => ({ ...task, lastFrame: null }));
    const tmp = `${statePath}.${process.pid}.tmp`;
    persistChain = persistChain.catch(() => {}).then(async () => {
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      await fs.rename(tmp, statePath);
    });
    return persistChain;
  }

  async function initialize() {
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    await fs.chmod(dataDir, 0o700);
    try { workerToken = (await fs.readFile(tokenPath, 'utf8')).trim(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!/^[a-f0-9]{64}$/i.test(workerToken)) {
      workerToken = crypto.randomBytes(32).toString('hex');
      const tokenTmp = `${tokenPath}.${process.pid}.tmp`;
      await fs.writeFile(tokenTmp, `${workerToken}\n`, { mode: 0o600 });
      await fs.rename(tokenTmp, tokenPath);
    }
    await fs.chmod(tokenPath, 0o600);
    try { dashboardToken = (await fs.readFile(dashboardTokenPath, 'utf8')).trim(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!/^[a-f0-9]{64}$/i.test(dashboardToken)) {
      dashboardToken = crypto.randomBytes(32).toString('hex');
      const dashboardTmp = `${dashboardTokenPath}.${process.pid}.tmp`;
      await fs.writeFile(dashboardTmp, `${dashboardToken}\n`, { mode: 0o600 });
      await fs.rename(dashboardTmp, dashboardTokenPath);
    }
    await fs.chmod(dashboardTokenPath, 0o600);
    try {
      const stored = JSON.parse(await fs.readFile(statePath, 'utf8'));
      if (Array.isArray(stored)) {
        for (const raw of stored.slice(0, MAX_TASKS)) {
          if (!raw || typeof raw !== 'object' || !KINDS.has(raw.kind)) continue;
          const now = new Date().toISOString();
          const recovered = {
            id: cleanText(raw.id, 80) || safeId(), slot: tasks.length + 1,
            name: cleanText(raw.name, 80) || 'مهمة بلا اسم', kind: raw.kind,
            description: cleanText(raw.description, 1000),
            status: ['queued', 'running'].includes(raw.status) ? 'paused' : (TASK_STATUSES.has(raw.status) ? raw.status : 'idle'),
            createdAt: raw.createdAt || now, queuedAt: null, startedAt: null,
            finishedAt: raw.finishedAt || null, workerId: null,
            screenLeaseWorkerId: raw.screenLeaseWorkerId || (raw.kind === 'phone' && raw.status === 'running' ? raw.workerId : null) || null,
            screenLeaseWorkerName: cleanText(raw.screenLeaseWorkerName, 60) || (raw.kind === 'phone' && raw.status === 'running' ? 'عامل مستعاد' : null),
            screenLeasePendingRelease: Boolean(raw.screenLeaseWorkerId || (raw.kind === 'phone' && raw.status === 'running' && raw.workerId)),
            summary: cleanText(raw.summary, 1000), progress: Number.isFinite(raw.progress) ? Math.max(0, Math.min(100, raw.progress)) : 0,
            events: Array.isArray(raw.events) ? raw.events.slice(-MAX_EVENTS).map(e => ({
              at: e.at || now, type: EVENT_TYPES.has(e.type) && e.type !== 'screen' ? e.type : 'log',
              role: ['assistant', 'user', 'system', 'tool'].includes(e.role) ? e.role : 'system',
              content: cleanText(e.content, 4000), url: safeHttpUrl(e.url || '') || undefined
            })) : [],
            lastFrame: null, lastFrameAt: null, sessionUrl: safeHttpUrl(raw.sessionUrl || ''),
            frameWidth: Number.isInteger(raw.frameWidth) ? raw.frameWidth : null, frameHeight: Number.isInteger(raw.frameHeight) ? raw.frameHeight : null,
            lastAction: raw.lastAction && typeof raw.lastAction === 'object' && ['click','tap','double_click','scroll','type','key','drag','other'].includes(raw.lastAction.action) ? { at: raw.lastAction.at || now, action: raw.lastAction.action, x: Number.isFinite(raw.lastAction.x) ? raw.lastAction.x : null, y: Number.isFinite(raw.lastAction.y) ? raw.lastAction.y : null, width: Number.isFinite(raw.lastAction.width) ? raw.lastAction.width : null, height: Number.isFinite(raw.lastAction.height) ? raw.lastAction.height : null, target: cleanText(raw.lastAction.target, 160) } : null
          };
          if (recovered.screenLeaseWorkerId && recovered.kind === 'phone') {
            recovered.status = 'paused';
            recovered.events.push({ at: now, type: 'log', role: 'system', content: 'أُعيد تشغيل المدير أثناء حجز شاشة الهاتف؛ بقي الحجز محفوظاً حتى يؤكد العامل الإيقاف أو يحرره المالك بعد إيقاف DroidPod.' });
            workers.set(recovered.screenLeaseWorkerId, { id: recovered.screenLeaseWorkerId, name: recovered.screenLeaseWorkerName || 'عامل مستعاد', capabilities: ['phone'], activeTaskId: recovered.id, cancelTaskId: recovered.id, lastSeen: 0, offline: true });
          } else if (recovered.status === 'paused') {
            recovered.events.push({ at: now, type: 'log', role: 'system', content: 'أعيد تشغيل المدير؛ أوقفت المهمة مؤقتاً حتى يعاود العامل الاتصال.' });
          }
          tasks.push(recovered);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  function pruneWorkers() {
    const cutoff = Date.now() - workerTtlMs;
    let changed = false;
    for (const [id, worker] of workers) {
      if (worker.offline || worker.lastSeen >= cutoff) continue;
      const task = worker.activeTaskId ? tasks.find(t => t.id === worker.activeTaskId) : null;
      worker.offline = true;
      if (task && task.kind === 'phone' && task.screenLeaseWorkerId === worker.id) {
        if (task.status === 'running') task.status = 'paused';
        task.workerId = null;
        task.screenLeasePendingRelease = true;
        worker.cancelTaskId = task.id;
        task.events.push({ at: new Date().toISOString(), type: 'log', role: 'system', content: 'انقطع العامل أثناء امتلاك شاشة الهاتف؛ بقي حجز الشاشة قائماً للأمان حتى تأكيد الإيقاف.' });
        if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS);
      } else {
        if (task && task.status === 'running') {
          task.status = 'paused'; task.workerId = null; task.finishedAt = null;
          task.events.push({ at: new Date().toISOString(), type: 'log', role: 'system', content: 'انقطع العامل؛ أُوقفت المهمة مؤقتاً وأُطلقت مواردها.' });
          if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS);
        }
        workers.delete(id);
      }
      changed = true;
    }
    if (changed) void persist().catch(() => {});
  }

  function taskCounts() {
    return tasks.reduce((acc, task) => { acc[task.status] = (acc[task.status] || 0) + 1; return acc; }, {});
  }

  function canWorkerRun(worker, task) {
    if (!worker.capabilities.includes(task.kind)) return false;
    if (task.kind === 'phone') {
      if (task.screenLeaseWorkerId && task.screenLeaseWorkerId !== worker.id) return false;
      return !tasks.some(t => t.id !== task.id && Boolean(t.screenLeaseWorkerId));
    }
    if (task.kind === 'background') {
      return tasks.filter(t => t.status === 'running' && t.kind === 'background').length < MAX_BACKGROUND;
    }
    if (task.kind === 'browser') {
      return tasks.filter(t => t.status === 'running' && t.kind === 'browser').length < MAX_BROWSER;
    }
    return false;
  }

  function state() {
    pruneWorkers();
    return {
      maxTasks: MAX_TASKS,
      limits: { background: MAX_BACKGROUND, browser: MAX_BROWSER, phoneScreen: 1 },
      counts: taskCounts(),
      workers: [...workers.values()].map(w => ({ id: w.id, name: w.name, capabilities: w.capabilities, busy: Boolean(w.activeTaskId), online: !w.offline && w.lastSeen >= Date.now() - workerTtlMs, lastSeen: w.lastSeen ? new Date(w.lastSeen).toISOString() : null })),
      screenLease: { held: tasks.some(t => Boolean(t.screenLeaseWorkerId)), pendingRelease: tasks.some(t => Boolean(t.screenLeaseWorkerId && t.screenLeasePendingRelease)), taskId: tasks.find(t => t.screenLeaseWorkerId)?.id || null, workerName: tasks.find(t => t.screenLeaseWorkerId)?.screenLeaseWorkerName || null },
      tasks: tasks.map(publicTask)
    };
  }

  function authorizeWorker(req) {
    const supplied = typeof req.headers['x-worker-token'] === 'string' ? req.headers['x-worker-token'] : '';
    return Boolean(workerToken) && supplied.length === workerToken.length && crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(workerToken));
  }

  function ownerSession(req) {
    const raw = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
    const match = raw.match(/(?:^|;\s*)tc_session=([A-Za-z0-9_-]{40,80})(?:;|$)/);
    if (!match) return false;
    const expiry = sessions.get(match[1]);
    if (!expiry || expiry < Date.now()) { sessions.delete(match[1]); return false; }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const origin = req.headers.origin;
      if (origin) {
        const hostHeader = req.headers.host || '';
        let originUrl;
        try { originUrl = new URL(origin); } catch { return json(res, 403, { error: 'origin_not_allowed' }); }
        if (originUrl.host !== hostHeader || !['http:', 'https:'].includes(originUrl.protocol)) {
          return json(res, 403, { error: 'origin_not_allowed' });
        }
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS', 'access-control-allow-headers': 'content-type,x-worker-token', 'cache-control': 'no-store' });
        return res.end();
      }
      const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { return json(res, 400, { error: 'invalid_path' }); }

      if (req.method === 'GET' && pathname === '/api/health') {
        return json(res, 200, { ok: true, name: 'DroidPod Task Center', version: '0.3.1', localOnly: ['127.0.0.1', '::1'].includes(host) });
      }
      // Read-only companion viewer; the manager binds to loopback only.
      if (req.method === 'GET' && pathname === '/api/viewer-state') {
        const snapshot = state();
        return json(res, 200, { maxTasks: snapshot.maxTasks, counts: snapshot.counts,
          workers: snapshot.workers.map(w => ({ id: w.id, name: w.name, busy: w.busy, online: w.online, capabilities: w.capabilities })),
          screenLease: { held: snapshot.screenLease.held, pendingRelease: snapshot.screenLease.pendingRelease, workerName: snapshot.screenLease.workerName },
          tasks: snapshot.tasks.map(t => ({ id: t.id, slot: t.slot, name: t.name, kind: t.kind, description: t.description, status: t.status, summary: t.summary, progress: t.progress, startedAt: t.startedAt, finishedAt: t.finishedAt, screenLeaseHeld: t.screenLeaseHeld, screenLeasePendingRelease: t.screenLeasePendingRelease, screenLeaseWorkerName: t.screenLeaseWorkerName, workerId: t.workerId, events: (t.events || []).slice(-8), lastFrameAt: t.lastFrameAt, sessionUrl: t.sessionUrl, hasFrame: t.hasFrame, frameWidth: t.frameWidth, frameHeight: t.frameHeight, lastAction: t.lastAction })) });
      }
      const viewerFrameRoute = pathname.match(/^\/api\/viewer\/tasks\/([A-Za-z0-9_-]+)\/frame$/);
      if (req.method === 'GET' && viewerFrameRoute) {
        const task = tasks.find(t => t.id === viewerFrameRoute[1]);
        if (!task || !task.lastFrame) return json(res, 404, { error: 'frame_not_available' });
        const match = task.lastFrame.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
        if (!match) return json(res, 404, { error: 'frame_not_available' });
        const bytes = Buffer.from(match[2], 'base64');
        if (bytes.length > FRAME_LIMIT) return json(res, 413, { error: 'frame_too_large' });
        res.writeHead(200, { 'content-type': 'image/' + match[1], 'content-length': bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return res.end(bytes);
      }
      if (req.method === 'POST' && pathname === '/api/auth') {
        const body = await readBody(req);
        const supplied = typeof body.token === 'string' ? body.token : '';
        const valid = Boolean(dashboardToken) && supplied.length === dashboardToken.length && crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(dashboardToken));
        if (!valid) return json(res, 401, { error: 'invalid_dashboard_key' });
        const session = crypto.randomBytes(32).toString('base64url');
        sessions.set(session, Date.now() + 24 * 60 * 60 * 1000);
        res.setHeader('set-cookie', `tc_session=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
        return json(res, 200, { ok: true, expiresIn: 86400 });
      }
      if ((pathname === '/api/state' || pathname === '/api/tasks' || pathname.startsWith('/api/tasks/')) && !ownerSession(req)) {
        return json(res, 401, { error: 'dashboard_auth_required' });
      }
      if (req.method === 'GET' && pathname === '/api/state') return json(res, 200, state());

      if (req.method === 'POST' && pathname === '/api/tasks') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'invalid_task_payload' });
        if (tasks.length >= MAX_TASKS) return json(res, 409, { error: 'slot_limit_reached', maxTasks: MAX_TASKS });
        const name = cleanText(body.name, 80);
        if (!name) return json(res, 400, { error: 'task_name_required' });
        if (!KINDS.has(body.kind)) return json(res, 400, { error: 'invalid_task_kind' });
        const now = new Date().toISOString();
        const task = {
          id: safeId(), slot: tasks.length + 1, name, kind: body.kind,
          description: cleanText(body.description, 1000), status: 'idle',
          createdAt: now, queuedAt: null, startedAt: null, finishedAt: null,
          workerId: null, screenLeaseWorkerId: null, screenLeaseWorkerName: null, screenLeasePendingRelease: false, summary: '', progress: 0, events: [],
          lastFrame: null, lastFrameAt: null, sessionUrl: null, frameWidth: null, frameHeight: null, lastAction: null
        };
        tasks.push(task); await persist();
        return json(res, 201, { task: publicTask(task) });
      }

      const frameRoute = pathname.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)\/frame$/);
      if (req.method === 'GET' && frameRoute) {
        const task = tasks.find(t => t.id === frameRoute[1]);
        if (!task || !task.lastFrame) return json(res, 404, { error: 'frame_not_available' });
        const match = task.lastFrame.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
        if (!match) return json(res, 404, { error: 'frame_not_available' });
        const bytes = Buffer.from(match[2], 'base64');
        if (bytes.length > FRAME_LIMIT) return json(res, 413, { error: 'frame_too_large' });
        const etag = `\"${crypto.createHash('sha256').update(bytes).digest('hex')}\"`;
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag, 'cache-control': 'private, max-age=3' }); return res.end(); }
        res.writeHead(200, { 'content-type': `image/${match[1]}`, 'content-length': bytes.length, etag, 'cache-control': 'private, max-age=3', 'x-content-type-options': 'nosniff' });
        return res.end(bytes);
      }

      const taskRoute = pathname.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)(?:\/(start|pause|resume|stop|release-screen))?$/);
      if (taskRoute) {
        const task = tasks.find(t => t.id === taskRoute[1]);
        if (!task) return json(res, 404, { error: 'task_not_found' });
        if (req.method === 'DELETE' && !taskRoute[2]) {
          if (task.screenLeaseWorkerId) return json(res, 409, { error: 'screen_lease_still_held' });
          if (['queued', 'running'].includes(task.status)) return json(res, 409, { error: 'stop_task_before_removing' });
          tasks.splice(tasks.indexOf(task), 1);
          tasks.forEach((t, i) => { t.slot = i + 1; });
          await persist(); return json(res, 200, { ok: true });
        }
        if (req.method !== 'POST' || !taskRoute[2]) return json(res, 405, { error: 'method_not_allowed' });
        const action = taskRoute[2];
        const now = new Date().toISOString();
        if (action === 'release-screen') {
          const body = await readBody(req);
          if (task.kind !== 'phone' || !task.screenLeaseWorkerId) return json(res, 409, { error: 'screen_lease_not_held' });
          if (!['paused', 'stopped'].includes(task.status) || body.confirmDroidPodPaused !== true) {
            return json(res, 409, { error: 'confirm_droidpod_paused_first' });
          }
          const leaseWorker = workers.get(task.screenLeaseWorkerId);
          if (leaseWorker) { leaseWorker.cancelTaskId = task.id; leaseWorker.offline = true; }
          task.screenLeaseWorkerId = null;
          task.screenLeaseWorkerName = null;
          task.screenLeasePendingRelease = false;
          task.workerId = null;
          task.events.push({ at: now, type: 'log', role: 'system', content: 'حرّر المالك حجز الشاشة بعد تأكيد إيقاف DroidPod يدوياً.' });
          await persist();
          return json(res, 200, { task: publicTask(task), ok: true });
        }
        if (action === 'start' || action === 'resume') {
          if (['completed', 'failed'].includes(task.status)) return json(res, 409, { error: 'finished_task_cannot_restart' });
          if (task.status === 'running' || task.status === 'queued') return json(res, 200, { task: publicTask(task) });
          if (task.kind === 'phone' && task.screenLeaseWorkerId) return json(res, 409, { error: 'screen_lease_still_held' });
          task.status = 'queued'; task.queuedAt = now; task.finishedAt = null;
          task.events.push({ at: now, type: 'log', role: 'system', content: 'أُضيفت المهمة إلى طابور التنفيذ.' });
        } else if (action === 'pause') {
          if (!['running', 'queued'].includes(task.status)) return json(res, 409, { error: 'task_not_active' });
          task.status = 'paused'; task.workerId = null; task.finishedAt = null;
          const worker = [...workers.values()].find(w => w.activeTaskId === task.id);
          if (worker) { worker.cancelTaskId = task.id; if (task.kind === 'phone') task.screenLeasePendingRelease = true; }
          task.events.push({ at: now, type: 'log', role: 'system', content: worker ? 'طُلب من العامل إيقاف المهمة؛ يبقى حجز الشاشة حتى يؤكد الإيقاف.' : 'أوقف المالك المهمة مؤقتاً وأُطلقت مواردها.' });
        } else if (action === 'stop') {
          if (!['running', 'queued', 'paused'].includes(task.status)) return json(res, 409, { error: 'task_not_active' });
          const worker = [...workers.values()].find(w => w.activeTaskId === task.id);
          if (worker) { worker.cancelTaskId = task.id; if (task.kind === 'phone') task.screenLeasePendingRelease = true; }
          task.status = 'stopped'; task.workerId = null; task.finishedAt = now;
          task.events.push({ at: now, type: 'log', role: 'system', content: worker ? 'أُرسل طلب الإيقاف للعامل؛ لن تُمنح شاشة الهاتف لمهمة أخرى قبل تأكيده.' : 'أوقف المالك المهمة.' });
        }
        await persist(); return json(res, 200, { task: publicTask(task) });
      }

      if (req.method === 'POST' && pathname === '/api/workers/register') {
        if (!authorizeWorker(req)) return json(res, 401, { error: 'worker_auth_required' });
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'invalid_worker_payload' });
        if (workers.size >= 32) return json(res, 429, { error: 'worker_limit_reached' });
        const name = cleanText(body.name, 60);
        if (!name) return json(res, 400, { error: 'worker_name_required' });
        const capabilities = Array.isArray(body.capabilities) ? [...new Set(body.capabilities.filter(c => KINDS.has(c)))] : [];
        if (!capabilities.length) return json(res, 400, { error: 'worker_capability_required' });
        const worker = { id: safeId(), name, capabilities, activeTaskId: null, cancelTaskId: null, lastSeen: Date.now() };
        workers.set(worker.id, worker);
        return json(res, 201, { worker: { id: worker.id, name, capabilities } });
      }

      if (pathname.startsWith('/api/workers/')) {
        if (!authorizeWorker(req)) return json(res, 401, { error: 'worker_auth_required' });
        const workerRoute = pathname.match(/^\/api\/workers\/([A-Za-z0-9_-]+)\/(next|events|complete|heartbeat)$/);
        if (!workerRoute) return json(res, 404, { error: 'worker_route_not_found' });
        const worker = workers.get(workerRoute[1]);
        if (!worker) return json(res, 404, { error: 'worker_not_found' });
        worker.lastSeen = Date.now();
        worker.offline = false;
        const action = workerRoute[2];
        if (req.method === 'GET' && action === 'next') {
          if (worker.activeTaskId) {
            const current = tasks.find(t => t.id === worker.activeTaskId && t.status === 'running');
            if (current) return json(res, 200, { task: publicTask(current), alreadyAssigned: true });
            if (worker.cancelTaskId === worker.activeTaskId) return json(res, 200, { task: null, cancelTaskId: worker.cancelTaskId });
            worker.activeTaskId = null;
          }
          const next = tasks.filter(t => t.status === 'queued')
            .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt))
            .find(t => canWorkerRun(worker, t));
          if (!next) return json(res, 200, { task: null });
          next.status = 'running'; next.workerId = worker.id; next.startedAt = new Date().toISOString();
          if (next.kind === 'phone') { next.screenLeaseWorkerId = worker.id; next.screenLeaseWorkerName = worker.name; next.screenLeasePendingRelease = false; }
          next.events.push({ at: next.startedAt, type: 'log', role: 'system', content: `بدأ العامل ${worker.name} تنفيذ المهمة.` });
          worker.activeTaskId = next.id;
          await persist();
          return json(res, 200, { task: publicTask(next), alreadyAssigned: false });
        }
        if (req.method === 'POST' && action === 'heartbeat') {
          const body = await readBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'invalid_heartbeat_payload' });
          if (body.ackCancelTaskId && body.ackCancelTaskId === worker.cancelTaskId) {
            const cancelledTask = tasks.find(t => t.id === worker.cancelTaskId);
            if (cancelledTask && cancelledTask.screenLeaseWorkerId === worker.id) {
              cancelledTask.screenLeaseWorkerId = null;
              cancelledTask.screenLeaseWorkerName = null;
              cancelledTask.screenLeasePendingRelease = false;
              cancelledTask.events.push({ at: new Date().toISOString(), type: 'log', role: 'system', content: 'أكد العامل إيقاف التحكم؛ أصبحت شاشة الهاتف متاحة.' });
            }
            worker.activeTaskId = null; worker.cancelTaskId = null;
            await persist();
          }
          return json(res, 200, { ok: true, serverTime: new Date().toISOString(), cancelTaskId: worker.cancelTaskId || null });
        }
        if (req.method === 'POST' && action === 'events') {
          const body = await readBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'invalid_event_payload' });
          const task = tasks.find(t => t.id === body.taskId);
          if (!task || task.status !== 'running' || worker.activeTaskId !== task.id) return json(res, 409, { error: 'worker_does_not_own_running_task' });
          if (!EVENT_TYPES.has(body.type)) return json(res, 400, { error: 'invalid_event_type' });
          const now = new Date().toISOString();
          if (body.type === 'screen') {
            if (!validFrame(body.image)) return json(res, 400, { error: 'invalid_or_oversized_frame' });
            task.lastFrame = body.image; task.lastFrameAt = now;
            if (Number.isInteger(body.width) && body.width > 0 && body.width <= 20000 && Number.isInteger(body.height) && body.height > 0 && body.height <= 20000) { task.frameWidth = body.width; task.frameHeight = body.height; }
            task.events.push({ at: now, type: 'log', role: 'tool', content: 'وصلت صورة شاشة حقيقية من العامل.' });
          } else if (body.type === 'action') {
            const actions = ['click', 'tap', 'double_click', 'scroll', 'type', 'key', 'drag', 'other'];
            if (!actions.includes(body.action)) return json(res, 400, { error: 'invalid_action_kind' });
            const hasPoint = body.x !== undefined || body.y !== undefined;
            const x = Number(body.x), y = Number(body.y), width = Number(body.width), height = Number(body.height);
            if (hasPoint && (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 20000 || height > 20000 || x < 0 || y < 0 || x >= width || y >= height)) return json(res, 400, { error: 'invalid_action_coordinates' });
            const target = cleanText(body.target, 160);
            task.lastAction = { at: now, action: body.action, x: hasPoint ? x : null, y: hasPoint ? y : null, width: hasPoint ? width : null, height: hasPoint ? height : null, target };
            const names = { click: 'نقر', tap: 'لمس', double_click: 'نقر مزدوج', scroll: 'تمرير', type: 'كتابة', key: 'ضغط مفتاح', drag: 'سحب', other: 'تفاعل' };
            task.events.push({ at: now, type: 'action', role: 'tool', content: `${names[body.action]}${target ? ` — ${target}` : ''}`, action: body.action, x: hasPoint ? x : undefined, y: hasPoint ? y : undefined });
          } else if (body.type === 'url') {
            const target = safeHttpUrl(body.url);
            if (!target) return json(res, 400, { error: 'invalid_session_url' });
            task.sessionUrl = target;
            task.events.push({ at: now, type: 'url', role: 'tool', content: cleanText(body.content, 1000) || 'رابط جلسة المتصفح', url: target });
          } else {
            const content = cleanText(body.content, body.type === 'message' ? 6000 : 3000);
            if (!content) return json(res, 400, { error: 'event_content_required' });
            const role = ['assistant', 'user', 'system', 'tool'].includes(body.role) ? body.role : (body.type === 'message' ? 'assistant' : 'tool');
            task.events.push({ at: now, type: body.type, role, content });
            if (body.type === 'progress') task.progress = Math.max(0, Math.min(100, Number(body.progress) || 0));
          }
          if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS);
          await persist();
          return json(res, 200, { ok: true });
        }
        if (req.method === 'POST' && action === 'complete') {
          const body = await readBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'invalid_completion_payload' });
          const task = tasks.find(t => t.id === body.taskId);
          if (!task || task.status !== 'running' || worker.activeTaskId !== task.id) return json(res, 409, { error: 'worker_does_not_own_running_task' });
          const result = body.status === 'failed' ? 'failed' : 'completed';
          task.status = result; task.summary = cleanText(body.summary, 1000);
          task.progress = result === 'completed' ? 100 : task.progress;
          task.finishedAt = new Date().toISOString(); task.workerId = null;
          task.events.push({ at: task.finishedAt, type: 'log', role: 'system', content: result === 'completed' ? 'اكتمل التنفيذ وأُطلقت الموارد.' : 'انتهى التنفيذ بحالة فشل وأُطلقت الموارد.' });
          if (task.screenLeaseWorkerId === worker.id) { task.screenLeaseWorkerId = null; task.screenLeaseWorkerName = null; task.screenLeasePendingRelease = false; }
          worker.activeTaskId = null; worker.cancelTaskId = null; await persist();
          return json(res, 200, { task: publicTask(task) });
        }
        return json(res, 405, { error: 'method_not_allowed' });
      }



      if (req.method === 'GET' && pathname === '/viewer') {
        const html = await fs.readFile(path.join(__dirname, 'public', 'viewer.html'));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': html.length, 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
        return res.end(html);
      }
      if (req.method === 'GET' && ['/viewer.js', '/viewer.css', '/viewer.webmanifest', '/viewer-sw.js', '/viewer-icon.svg'].includes(pathname)) {
        const files = { '/viewer.js': ['viewer.js', 'text/javascript; charset=utf-8'], '/viewer.css': ['viewer.css', 'text/css; charset=utf-8'], '/viewer.webmanifest': ['viewer.webmanifest', 'application/manifest+json; charset=utf-8'], '/viewer-sw.js': ['viewer-sw.js', 'text/javascript; charset=utf-8'], '/viewer-icon.svg': ['viewer-icon.svg', 'image/svg+xml'] };
        const [file, type] = files[pathname];
        const content = await fs.readFile(path.join(__dirname, 'public', file));
        res.writeHead(200, { 'content-type': type, 'content-length': content.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return res.end(content);
      }
      if (req.method === 'GET' && pathname === '/') {
        const html = await fs.readFile(path.join(__dirname, 'public', 'index.html'));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': html.length, 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
        return res.end(html);
      }
      if (req.method === 'GET' && ['/app.js', '/styles.css'].includes(pathname)) {
        const file = pathname === '/app.js' ? 'app.js' : 'styles.css';
        const content = await fs.readFile(path.join(__dirname, 'public', file));
        res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8', 'content-length': content.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return res.end(content);
      }
      return json(res, 404, { error: 'not_found' });
    } catch (error) {
      if (!res.headersSent) json(res, error.status || 500, { error: error.message === 'body_too_large' || error.message === 'invalid_json' ? error.message : 'internal_error' });
      else res.destroy();
    }
  });

  return {
    server,
    initialize,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.removeListener('error', reject); resolve(server.address()); });
    }),
    close: () => new Promise(resolve => server.close(() => resolve())),
    getWorkerToken: () => workerToken,
    getDashboardToken: () => dashboardToken,
    snapshot: state
  };
}

if (require.main === module) {
  const manager = createManager();
  manager.initialize().then(async () => {
    const address = await manager.listen();
    console.log(`DroidPod Task Center listening at http://${address.address}:${address.port}`);
    console.log('Worker authentication token is stored in data/worker.token (not printed).');
    console.log('Local-only server. Do not expose this port through a public tunnel.');
  }).catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { createManager, MAX_TASKS, MAX_BACKGROUND, MAX_BROWSER };
