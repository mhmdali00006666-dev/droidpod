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
function renderTask(task, slot, worker) {
  const card=el('article','camera-tile'), live=!!(task&&task.status==='running'&&worker&&worker.online&&worker.busy);
  card.classList.add(live?'is-live':'is-dark');
  const head=el('div','camera-head'), left=el('div','camera-head-left');
  left.append(el('span','camera-number',`CAM ${String(slot).padStart(2,'0')}`),el('strong','camera-name',task?task.name:'لا توجد مهمة'));
  const label=!task?'متوقف':live?'مباشر':task.status==='running'?'انقطع العامل':(labels[task.status]||task.status);
  head.append(left,el('span',`camera-state ${live?'live':'off'}`,label)); card.append(head);
  const view=el('div','camera-view');
  if(live&&task.hasFrame){
    const w=task.frameWidth||task.lastAction?.width||16,h=task.frameHeight||task.lastAction?.height||9,r=w/h,vr=16/9;
    const stage=el('div','camera-frame-stage');
    stage.style.width=`${r>vr?100:r/vr*100}%`; stage.style.height=`${r>vr?vr/r*100:100}%`;
    const img=el('img','camera-frame'); img.alt=`الشاشة الفعلية للمهمة ${task.name}`;
    img.src=`/api/tasks/${encodeURIComponent(task.id)}/frame?ts=${encodeURIComponent(task.lastFrameAt||'')}`; stage.append(img);
    const act=task.lastAction, fresh=act&&Date.now()-Date.parse(act.at)<9000;
    if(fresh&&Number.isFinite(act.x)&&Number.isFinite(act.y)&&act.width>0&&act.height>0){
      const ptr=el('span',`camera-pointer ${['click','tap','double_click'].includes(act.action)?'click':''}`);
      ptr.style.left=`${Math.max(0,Math.min(100,act.x/act.width*100))}%`; ptr.style.top=`${Math.max(0,Math.min(100,act.y/act.height*100))}%`; ptr.title=`${act.action} · ${act.target||''}`; stage.append(ptr);
    }
    if(fresh){const names={click:'نقر',tap:'لمس',double_click:'نقر مزدوج',scroll:'تمرير',type:'كتابة',key:'مفتاح',drag:'سحب',other:'تفاعل'};view.append(el('span','camera-action-label',`${names[act.action]||'تفاعل'}${act.target?' · '+act.target:''}`));}
    view.append(stage);
  }else{
    const blank=el('div','camera-blank'); blank.append(el('span','camera-off-icon','▣'));
    blank.append(el('strong','',live?'العامل نشط — بانتظار أول صورة':'لا يوجد بث'));
    blank.append(el('small','',!task?'هذه الخانة متاحة لمهمة جديدة':live?'ستظهر الشاشة عند إرسال العامل لقطة فعلية':label)); view.append(blank);
  }
  card.append(view);
  const foot=el('div','camera-footer'); foot.append(el('span','',live?`العامل: ${worker.name}`:task?`المهمة: ${labels[task.kind]||task.kind}`:'الخانة فارغة'));
  foot.append(el('span','',live&&task.lastFrameAt?`آخر تحديث ${new Date(task.lastFrameAt).toLocaleTimeString('ar-IQ')}`:task?`${task.progress||0}%`:'—')); card.append(foot);
  if(task){
    const track=el('div','camera-progress'),fill=el('span','');fill.style.width=`${Math.max(0,Math.min(100,task.progress||0))}%`;track.append(fill);card.append(track);
    const controls=el('div','camera-controls');
    const action=(txt,verb,css)=>{const btn=el('button',css||'',txt);btn.type='button';btn.addEventListener('click',async()=>{try{await api(`/api/tasks/${encodeURIComponent(task.id)}/${verb}`,{method:'POST',body:'{}'});await refresh();showToast('تم تحديث حالة المهمة.');}catch(e){showToast(`تعذر تنفيذ الإجراء: ${e.message}`);}});controls.append(btn);};
    if(['idle','paused'].includes(task.status))action(task.status==='paused'?'استئناف':'تشغيل',task.status==='paused'?'resume':'start','start');
    if(['queued','running'].includes(task.status))action('إيقاف مؤقت','pause');
    if(['queued','running','paused'].includes(task.status))action('إيقاف نهائي','stop','stop');
    if(task.screenLeaseHeld&&['paused','stopped'].includes(task.status)){const btn=el('button','stop','تحرير حجز الشاشة');btn.type='button';btn.addEventListener('click',async()=>{if(!window.confirm('أوقف DroidPod على الهاتف أولاً. هل أوقفت التحكم فعلاً؟'))return;try{await api(`/api/tasks/${encodeURIComponent(task.id)}/release-screen`,{method:'POST',body:JSON.stringify({confirmDroidPodPaused:true})});await refresh();}catch(e){showToast(e.message);}});controls.append(btn);}
    if(['idle','paused','stopped','completed','failed'].includes(task.status)&&!task.screenLeaseHeld){const btn=el('button','stop','حذف');btn.type='button';btn.addEventListener('click',async()=>{try{await api(`/api/tasks/${encodeURIComponent(task.id)}`,{method:'DELETE'});await refresh();}catch(e){showToast(e.message);}});controls.append(btn);}
    if(controls.childElementCount)card.append(controls);
    const details=el('details','camera-events');details.append(el('summary','',`سجل النشاط (${(task.events||[]).length})`));const list=el('div','camera-event-list');
    for(const ev of (task.events||[]).slice(-8).reverse()){const item=el('div','camera-event');item.append(el('time','',ev.at?new Date(ev.at).toLocaleTimeString('ar-IQ'):''),el('b','',ev.type==='action'?'تحكم':ev.type==='message'?'رسالة':ev.type==='progress'?'تقدم':'حدث'),el('span','',ev.content||''));list.append(item);}
    if(!list.childElementCount)list.append(el('p','','لا توجد أحداث بعد.'));details.append(list);card.append(details);
  }
  return card;
}
function renderWall(tasks,workers){
  wall.replaceChildren();const slots=new Map(tasks.map(t=>[t.slot,t])),agents=new Map(workers.map(w=>[w.id,w]));
  for(let n=1;n<=10;n++){const task=slots.get(n)||null,worker=task&&task.workerId?agents.get(task.workerId):null;wall.append(renderTask(task,n,worker));}
}
async function refresh() {
  try {
    const state = await api('/api/state'); latestState = state;
    renderSummary(state); renderWorkers(state.workers); renderWall(state.tasks,state.workers);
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
setInterval(() => { if (authenticated) refresh(); }, 1000);
