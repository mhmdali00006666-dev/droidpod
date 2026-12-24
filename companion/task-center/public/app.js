'use strict';
const wall = document.getElementById('taskWall');
const workersList = document.getElementById('workersList');
const form = document.getElementById('taskForm');
const createButton = document.getElementById('createButton');
const toast = document.getElementById('toast');
const loginGate = document.getElementById('loginGate');
const loginForm = document.getElementById('loginForm');
const loginInput = document.getElementById('dashboardToken');
const loginError = document.getElementById('loginError');
let authenticated = false;
const labels = { idle: 'جاهزة', queued: 'في الطابور', running: 'قيد التنفيذ', paused: 'متوقفة مؤقتاً', stopped: 'متوقفة', completed: 'مكتملة', failed: 'فشلت', background: 'خلفية', browser: 'متصفح', phone: 'شاشة الهاتف' };
let latestState = null;
let toastTimer;
function showToast(message) { toast.textContent = message; toast.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.classList.remove('show'), 2600); }
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, credentials: 'same-origin', headers: { 'content-type': 'application/json', ...(options.headers || {}) }, cache: 'no-store' });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/api/auth') { authenticated = false; loginGate.hidden = false; }
  if (!response.ok) throw new Error(body.error || `http_${response.status}`);
  return body;
}
function el(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
function renderSummary(state) {
  const counts = state.counts || {};
  document.getElementById('totalCount').textContent = `${state.tasks.length} / 10`;
  document.getElementById('runningCount').textContent = counts.running || 0;
  document.getElementById('queuedCount').textContent = counts.queued || 0;
  document.getElementById('screenLease').textContent = state.screenLease?.held ? (state.screenLease.pendingRelease ? 'محجوزة — بانتظار الإيقاف' : 'محجوزة') : 'متاحة';
  document.getElementById('screenLease').title = state.screenLease?.held ? `المهمة: ${state.screenLease.taskId || '—'} · العامل: ${state.screenLease.workerName || 'غير معروف'}` : 'لا توجد مهمة تحتفظ بالشاشة';
  document.getElementById('workerCount').textContent = `${state.workers.length} عامل متصل`;
  document.getElementById('slotLimit').textContent = `${10 - state.tasks.length} خانات متاحة`;
  createButton.disabled = state.tasks.length >= 10;
}
function renderWorkers(workers) {
  workersList.replaceChildren();
  if (!workers.length) { workersList.append(el('p', 'empty-text', 'لا يوجد عامل متصل حالياً. ستبقى المهام في الطابور حتى يتصل عامل متوافق.')); return; }
  for (const worker of workers) {
    const chip = el('div', 'worker-chip');
    chip.classList.toggle('offline', !worker.online);
    chip.append(el('strong', '', worker.name), el('span', '', `${worker.capabilities.map(c => labels[c] || c).join(' · ')} — ${!worker.online ? 'غير متصل' : worker.busy ? 'مشغول' : 'متاح'}`));
    workersList.append(chip);
  }
}
function renderTask(task) {
  const card = el('article', 'task-card');
  const top = el('div', 'task-card-top');
  const title = el('div', 'task-title');
  title.append(el('h3', '', task.name), el('p', '', `${labels[task.kind]}${task.description ? ` · ${task.description}` : ''}`));
  const status = el('span', `status ${task.status}`, labels[task.status] || task.status);
  const slot = el('span', 'slot-tag', `#${task.slot}`);
  const right = el('div'); right.append(status, el('div', 'slot-tag', slot.textContent));
  top.append(title, right); card.append(top);

  const view = el('div', 'task-view');
  if (task.hasFrame) {
    const frame = el('img', 'task-frame'); frame.alt = 'آخر صورة شاشة أرسلها العامل'; frame.loading = 'lazy'; frame.src = `/api/tasks/${encodeURIComponent(task.id)}/frame?ts=${encodeURIComponent(task.lastFrameAt || '')}`;
    view.append(frame);
  } else {
    const empty = el('div', 'no-feed');
    empty.append(el('strong', '', task.kind === 'background' ? 'سجل التنفيذ' : 'بانتظار صورة أو جلسة فعلية'), el('span', '', task.status === 'running' ? 'المهمة قيد التنفيذ، لكن العامل لم يرسل صورة بعد.' : 'لا يوجد بث حالياً. لن نعرض صورة مصطنعة.'));
    view.append(empty);
  }
  card.append(view);
  const meta = el('div', 'task-feed-meta');
  if (task.sessionUrl) {
    const link = el('a', 'session-link', 'فتح جلسة المتصفح الفعلية ↗'); link.href = task.sessionUrl; link.target = '_blank'; link.rel = 'noopener noreferrer'; meta.append(link);
  } else meta.textContent = task.lastFrameAt ? `آخر صورة: ${new Date(task.lastFrameAt).toLocaleTimeString('ar-IQ')}` : 'لا توجد جلسة متصفح مرتبطة.';
  card.append(meta);
  if (task.screenLeaseHeld) {
    const warning = el('div', 'lease-warning', task.screenLeasePendingRelease
      ? `حجز الشاشة ما زال قائماً (${task.screenLeaseWorkerName || 'العامل'}). أوقف DroidPod من الهاتف أولاً، ثم أكّد التحرير هنا.`
      : `شاشة الهاتف محجوزة بواسطة ${task.screenLeaseWorkerName || 'عامل متصل'}.`);
    card.append(warning);
  }

  if (task.kind !== 'phone' || task.status === 'running') {
    const track = el('div', 'progress-track'); const fill = el('div', 'progress-fill'); fill.style.width = `${Math.max(0, Math.min(100, task.progress || 0))}%`; track.append(fill);
    const progress = el('div', 'progress-row'); progress.append(el('span', '', task.summary || 'التقدم المُبلّغ من العامل'), el('span', '', `${task.progress || 0}%`));
    card.append(progress, track);
  }

  const events = el('div', 'events');
  for (const event of (task.events || []).slice(-24)) {
    const item = el('div', `event ${event.role || 'tool'}`);
    const date = el('time', '', event.at ? new Date(event.at).toLocaleTimeString('ar-IQ') : '');
    item.append(date, el('div', 'event-content', event.content || ''));
    if (event.url) {
      const a = el('a', 'session-link', 'فتح الرابط'); a.href = event.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; item.append(a);
    }
    events.append(item);
  }
  if (!events.childElementCount) events.append(el('div', 'event system', 'لا توجد أحداث بعد.'));
  card.append(events);

  const actions = el('div', 'task-actions');
  const addAction = (label, action, css, disabled = false) => { const b = el('button', css || '', label); b.type = 'button'; b.disabled = disabled; b.addEventListener('click', async () => { try { await api(`/api/tasks/${encodeURIComponent(task.id)}/${action}`, { method: 'POST', body: '{}' }); await refresh(); showToast('تم تحديث حالة المهمة.'); } catch (e) { showToast(`تعذر تنفيذ الإجراء: ${e.message}`); } }); actions.append(b); };
  if (['idle', 'paused'].includes(task.status)) addAction(task.status === 'paused' ? 'استئناف' : 'تشغيل', task.status === 'paused' ? 'resume' : 'start', 'start');
  if (['queued', 'running'].includes(task.status)) addAction('إيقاف مؤقت', 'pause');
  if (['queued', 'running', 'paused'].includes(task.status)) addAction('إيقاف نهائي', 'stop', 'stop');
  if (task.screenLeaseHeld && ['paused', 'stopped'].includes(task.status)) {
    const release = el('button', 'stop', 'تحرير الشاشة بعد إيقاف DroidPod'); release.type = 'button';
    release.addEventListener('click', async () => {
      const confirmed = window.confirm('قبل التحرير: افتح DroidPod على الهاتف واضغط Pause لإيقاف التحكم عن بُعد. هل أوقفت DroidPod فعلاً؟');
      if (!confirmed) return;
      try { await api(`/api/tasks/${encodeURIComponent(task.id)}/release-screen`, { method: 'POST', body: JSON.stringify({ confirmDroidPodPaused: true }) }); await refresh(); showToast('حُرر حجز الشاشة بعد تأكيدك.'); }
      catch (e) { showToast(`تعذر تحرير الشاشة: ${e.message}`); }
    }); actions.append(release);
  }
  if (['idle', 'paused', 'stopped', 'completed', 'failed'].includes(task.status) && !task.screenLeaseHeld) {
    const remove = el('button', 'stop', 'حذف الخانة'); remove.type = 'button'; remove.addEventListener('click', async () => { try { await api(`/api/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE' }); await refresh(); showToast('حُذفت المهمة.'); } catch (e) { showToast(`تعذر الحذف: ${e.message}`); } }); actions.append(remove);
  }
  card.append(actions);
  return card;
}
function renderWall(tasks) {
  wall.replaceChildren();
  if (!tasks.length) {
    const empty = el('div', 'empty-wall'); empty.append(el('div', 'empty-icon', '▦'), el('h3', '', 'لا توجد مهام بعد'), el('p', '', 'أضف مهمة من الجانب لتظهر نافذتها هنا.')); wall.append(empty); return;
  }
  tasks.forEach(task => wall.append(renderTask(task)));
}
async function refresh() {
  try {
    const state = await api('/api/state'); latestState = state;
    renderSummary(state); renderWorkers(state.workers); renderWall(state.tasks);
  } catch (error) { showToast(`انقطع الاتصال بالمدير: ${error.message}`); }
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  const payload = { name: document.getElementById('taskName').value, kind: document.getElementById('taskKind').value, description: document.getElementById('taskDescription').value };
  try {
    await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
    form.reset(); await refresh(); showToast('أُضيفت المهمة إلى مدير المهام.');
  } catch (error) { showToast(error.message === 'slot_limit_reached' ? 'اكتملت الخانات العشر. احذف مهمة منتهية أولاً.' : `تعذرت إضافة المهمة: ${error.message}`); }
});
loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  loginError.textContent = '';
  try {
    await api('/api/auth', { method: 'POST', body: JSON.stringify({ token: loginInput.value.trim() }) });
    authenticated = true; loginGate.hidden = true; loginInput.value = ''; await refresh();
  } catch (error) { loginError.textContent = error.message === 'invalid_dashboard_key' ? 'المفتاح غير صحيح. اعرض المفتاح من Termux وحاول مجدداً.' : 'تعذر فتح اللوحة. تحقق من اتصال الخدمة.'; }
});
loginGate.hidden = false;
setInterval(() => { if (authenticated) refresh(); }, 2500);
