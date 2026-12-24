'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

class TaskCenterWorker {
  constructor({ baseUrl = 'http://127.0.0.1:8789', token, name, capabilities = ['background'], pollMs = 1500, heartbeatMs = 15000 }) {
    if (!token || !name) throw new Error('token_and_name_required');
    this.baseUrl = new URL(baseUrl).origin;
    this.token = token;
    this.name = name;
    this.capabilities = [...new Set(capabilities)];
    this.pollMs = Math.max(500, pollMs);
    this.heartbeatMs = Math.max(5000, heartbeatMs);
    this.workerId = null;
    this.stopped = false;
    this.activeController = null;
  }

  async request(route, { method = 'GET', body } = {}) {
    const response = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: { 'x-worker-token': this.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `http_${response.status}`);
    return data;
  }

  async connect() {
    const { worker } = await this.request('/api/workers/register', {
      method: 'POST', body: { name: this.name, capabilities: this.capabilities }
    });
    this.workerId = worker.id;
    return worker;
  }

  async report(taskId, event) {
    if (!this.workerId) throw new Error('worker_not_connected');
    return this.request(`/api/workers/${encodeURIComponent(this.workerId)}/events`, {
      method: 'POST', body: { taskId, ...event }
    });
  }

  async reportScreen(taskId, image, { width, height } = {}) {
    return this.report(taskId, { type: 'screen', image, width, height });
  }

  async reportAction(taskId, { action, x, y, width, height, target = '' } = {}) {
    return this.report(taskId, { type: 'action', action, x, y, width, height, target });
  }

  async finish(taskId, status = 'completed', summary = '') {
    return this.request(`/api/workers/${encodeURIComponent(this.workerId)}/complete`, {
      method: 'POST', body: { taskId, status, summary }
    });
  }

  async heartbeat(ackCancelTaskId) {
    return this.request(`/api/workers/${encodeURIComponent(this.workerId)}/heartbeat`, {
      method: 'POST', body: ackCancelTaskId ? { ackCancelTaskId } : {}
    });
  }

  async run(handler) {
    if (typeof handler !== 'function') throw new Error('task_handler_required');
    if (!this.workerId) await this.connect();
    this.stopped = false;
    while (!this.stopped) {
      let assigned;
      try {
        assigned = await this.request(`/api/workers/${encodeURIComponent(this.workerId)}/next`);
      } catch (error) {
        await sleep(this.pollMs);
        continue;
      }

      if (assigned.cancelTaskId) {
        await this.heartbeat(assigned.cancelTaskId).catch(() => {});
        await sleep(this.pollMs);
        continue;
      }
      if (!assigned.task) { await sleep(this.pollMs); continue; }

      const task = assigned.task;
      const controller = new AbortController();
      this.activeController = controller;
      let cancelTaskId = null;
      let heartbeatBusy = false;
      const heartbeatTimer = setInterval(async () => {
        if (heartbeatBusy || this.stopped) return;
        heartbeatBusy = true;
        try {
          const beat = await this.heartbeat();
          if (beat.cancelTaskId) {
            cancelTaskId = beat.cancelTaskId;
            controller.abort(new Error('task_cancelled_by_owner'));
          }
        } catch { /* The server's lease recovery protects phone-screen exclusivity. */ }
        finally { heartbeatBusy = false; }
      }, this.heartbeatMs);

      let result = { status: 'completed', summary: '' };
      try {
        await handler(task, {
          signal: controller.signal,
          report: event => this.report(task.id, event),
          reportScreen: (image, dimensions) => this.reportScreen(task.id, image, dimensions),
          reportAction: action => this.reportAction(task.id, action),
          heartbeat: () => this.heartbeat()
        });
      } catch (error) {
        if (!controller.signal.aborted) result = { status: 'failed', summary: String(error?.message || error).slice(0, 1000) };
        else if (this.stopped && !cancelTaskId) result = { status: 'failed', summary: 'worker_stopped' };
      } finally {
        clearInterval(heartbeatTimer);
        this.activeController = null;
      }

      if (cancelTaskId) {
        // Acknowledge only after the handler has returned and stopped doing work.
        await this.heartbeat(cancelTaskId).catch(() => {});
      } else {
        await this.finish(task.id, this.stopped ? 'failed' : result.status, this.stopped ? 'worker_stopped' : result.summary).catch(() => {});
      }
    }
  }

  stop() { this.stopped = true; this.activeController?.abort(new Error('worker_stopped')); }
}

module.exports = { TaskCenterWorker };
