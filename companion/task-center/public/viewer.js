'use strict';
const $=id=>document.getElementById(id);
const labels={idle:'جاهزة',queued:'بالانتظار',running:'تعمل الآن',paused:'متوقفة مؤقتاً',stopped:'متوقفة',completed:'مكتملة',failed:'فشلت'};
let latestState=null;
function findWorker(task,workers){return task?(task.workerId?workers.find(w=>w.id===task.workerId):workers.find(w=>w.name===task.screenLeaseWorkerName)):null;}
function node(tag,cls,value){const n=document.createElement(tag);if(cls)n.className=cls;if(value!==undefined)n.textContent=value;return n;}
function zoomCamera(card){
 const overlay=node('div','camera-modal');overlay.setAttribute('role','dialog');overlay.setAttribute('aria-modal','true');
 const panel=node('div','camera-modal-panel');const close=node('button','camera-modal-close','×');close.type='button';close.setAttribute('aria-label','إغلاق التكبير');
 const task=latestState?.tasks?.find(t=>t.id===card.dataset.taskId);const workers=latestState?.workers||[];const enlarged=task?camera(task,task.slot,findWorker(task,workers),false):card.cloneNode(true);enlarged.classList.add('camera-zoomed');overlay.dataset.taskId=card.dataset.taskId||'';panel.append(close,enlarged);overlay.append(panel);
 const finish=()=>{document.removeEventListener('keydown',onKey);overlay.remove();};
 const onKey=e=>{if(e.key==='Escape')finish();};close.addEventListener('click',finish);overlay.addEventListener('click',e=>{if(e.target===overlay)finish();});document.addEventListener('keydown',onKey);document.body.append(overlay);close.focus();
}
function camera(task,slot,worker,allowZoom=true){
 const card=node('article','camera '+(task&&task.status==='running'&&worker&&worker.online&&worker.busy?'active':'off'));card.dataset.taskId=task?task.id:'';if(allowZoom){card.tabIndex=0;card.setAttribute('role','button');card.setAttribute('aria-label','تكبير '+(task?task.name:'كاميرا '+slot));card.addEventListener('click',()=>zoomCamera(card));card.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();zoomCamera(card);}});}
 const live=card.classList.contains('active'),head=node('div','camera-head'),name=node('div','camera-title');
 name.append(node('b','camera-slot',`CAM ${String(slot).padStart(2,'0')}`),node('strong','',task?task.name:'لا توجد مهمة'));
 const state=!task?'متوقف':live?'مباشر':task.status==='running'?'انقطع العامل':(labels[task.status]||task.status);
 head.append(name,node('span','camera-state',state));card.append(head);
 const view=node('div','camera-view');
 if(live&&task.hasFrame){
  const w=task.frameWidth||task.lastAction?.width||16,h=task.frameHeight||task.lastAction?.height||9,r=w/h,vr=16/9,stage=node('div','camera-stage');
  stage.style.width=(r>vr?100:r/vr*100)+'%';stage.style.height=(r>vr?vr/r*100:100)+'%';
  const img=node('img','');img.alt='لقطة الشاشة الحقيقية';img.src='/api/viewer/tasks/'+encodeURIComponent(task.id)+'/frame?ts='+encodeURIComponent(task.lastFrameAt||'');stage.append(img);
  const a=task.lastAction,fresh=!!a;
  if(fresh&&Number.isFinite(a.x)&&Number.isFinite(a.y)&&a.width>0&&a.height>0){const point=node('i','pointer '+(['click','tap','double_click'].includes(a.action)?'click':''));point.style.left=Math.max(0,Math.min(100,a.x/a.width*100))+'%';point.style.top=Math.max(0,Math.min(100,a.y/a.height*100))+'%';stage.append(point);}
  if(fresh){const act={click:'نقر',tap:'لمس',double_click:'نقر مزدوج',scroll:'تمرير',type:'كتابة',key:'مفتاح',drag:'سحب',other:'تفاعل'};view.append(node('span','action-tag',(act[a.action]||'تفاعل')+(a.target?' · '+a.target:'')));}
  view.append(stage);
 }else{
  const blank=node('div','camera-blank');blank.append(node('b','',live?'العامل متصل — بانتظار أول صورة':'لا يوجد بث'),node('small','',!task?'الخانة متاحة':live?'بانتظار لقطة الشاشة الفعلية':state));view.append(blank);
 }
 card.append(view);
 const meta=node('div','camera-meta');meta.append(node('span','',live?'العامل: '+worker.name:task?task.kind:'خانة فارغة'),node('span','',live&&task.lastFrameAt?new Date(task.lastFrameAt).toLocaleTimeString('ar-IQ'):task?((task.progress||0)+'%'):'—'));card.append(meta);
 const bar=node('div','camera-bar');const fill=node('i','');fill.style.width=Math.max(0,Math.min(100,Number(task&&task.progress)||0))+'%';bar.append(fill);card.append(bar);
 return card;
}
function render(state){
 latestState=state;const tasks=Array.isArray(state.tasks)?state.tasks:[],workers=Array.isArray(state.workers)?state.workers:[],counts=state.counts||{};
 $('running').textContent=counts.running||0;$('queued').textContent=counts.queued||0;$('workers').textContent=workers.filter(w=>w.online).length;$('slots').textContent=tasks.length+'/'+(Number(state.maxTasks)||10);
 $('lease').textContent=state.screenLease?.held?'شاشة الهاتف محجوزة'+(state.screenLease.workerName?' بواسطة '+state.screenLease.workerName:''):'شاشة الهاتف متاحة';
 const bySlot=new Map(tasks.map(t=>[t.slot,t])),byWorker=new Map(workers.map(w=>[w.id,w])),root=$('cards');root.replaceChildren();
 for(let i=1;i<=10;i++){const task=bySlot.get(i)||null,worker=findWorker(task,workers);root.append(camera(task,i,worker));}
 const modal=document.querySelector('.camera-modal');if(modal){const task=tasks.find(t=>t.id===modal.dataset.taskId);if(task){const fresh=camera(task,task.slot,findWorker(task,workers),false);fresh.classList.add('camera-zoomed');modal.querySelector('.camera-modal-panel .camera')?.replaceWith(fresh);}}
 $('live').textContent='متصل';$('live').classList.remove('bad');$('updated').textContent='آخر تحديث '+new Date().toLocaleTimeString('ar-IQ');
}
async function refresh(){try{const r=await fetch('/api/viewer-state',{cache:'no-store'});if(!r.ok)throw new Error('HTTP '+r.status);render(await r.json());}catch(e){$('live').textContent='غير متصل';$('live').classList.add('bad');}}
refresh();setInterval(refresh,200);
if('serviceWorker'in navigator)navigator.serviceWorker.register('/viewer-sw.js').catch(()=>{});
