'use strict';
const $ = id => document.getElementById(id);
const labels = {idle:'جاهزة',queued:'بالانتظار',running:'تعمل الآن',paused:'متوقفة مؤقتاً',stopped:'متوقفة',completed:'مكتملة',failed:'فشلت'};
const kindLabels = {background:'خلفية',browser:'متصفح',phone:'هاتف'};
function node(tag, cls, value){const n=document.createElement(tag);if(cls)n.className=cls;if(value!==undefined)n.textContent=value;return n;}
function renderTask(task){
  const card=node('article','task');const head=node('div','task-head');
  head.append(node('span','slot','الخانة '+task.slot));head.append(node('span','task-name',task.name||'مهمة بلا اسم'));
  head.append(node('span','status '+task.status,labels[task.status]||task.status));card.append(head);
  card.append(node('div','desc',(kindLabels[task.kind]||task.kind)+' · '+(task.description||'لا يوجد وصف')));
  if(task.hasFrame){const img=node('img','frame');img.alt='آخر لقطة فعلية من شاشة المهمة';img.loading='lazy';img.src='/api/viewer/tasks/'+encodeURIComponent(task.id)+'/frame?ts='+encodeURIComponent(task.lastFrameAt||'');card.append(img);}
  else card.append(node('div','empty-frame','لا توجد صورة شاشة فعلية بعد'));
  const meta=node('div','meta');meta.append(node('span','',task.progress+'%'));
  meta.append(node('span','',task.lastFrameAt?'آخر لقطة: '+new Date(task.lastFrameAt).toLocaleTimeString('ar-IQ'):'لم تصل لقطة'));card.append(meta);
  const bar=node('div','bar');const fill=node('i','');fill.style.width=Math.max(0,Math.min(100,Number(task.progress)||0))+'%';bar.append(fill);card.append(bar);
  const last=(task.events||[]).slice(-1)[0];if(last)card.append(node('div','event',last.content||last.type||''));
  return card;
}
function render(state){
  const tasks=Array.isArray(state.tasks)?state.tasks:[];const max=Number(state.maxTasks)||10;const counts=state.counts||{};
  $('running').textContent=counts.running||0;$('queued').textContent=counts.queued||0;
  $('workers').textContent=(state.workers||[]).filter(w=>w.online).length;$('slots').textContent=tasks.length+'/'+max;
  $('lease').textContent=state.screenLease?.held?'شاشة الهاتف محجوزة'+(state.screenLease.workerName?' بواسطة '+state.screenLease.workerName:''):'شاشة الهاتف متاحة';
  const root=$('cards');root.replaceChildren();const bySlot=new Map(tasks.map(t=>[t.slot,t]));
  for(let i=1;i<=max;i++){const t=bySlot.get(i);if(t)root.append(renderTask(t));else{const p=node('article','task placeholder');p.append(node('span','slot','الخانة '+i));p.append(node('span','desc','لا توجد مهمة في هذه الخانة'));root.append(p);}}
  $('live').textContent='متصل';$('live').classList.remove('bad');$('updated').textContent='تحديث '+new Date().toLocaleTimeString('ar-IQ');
}
async function refresh(){try{const r=await fetch('/api/viewer-state',{cache:'no-store'});if(!r.ok)throw new Error('HTTP '+r.status);render(await r.json());}
catch(e){$('live').textContent='غير متصل';$('live').classList.add('bad');$('cards').replaceChildren(node('div','error','تعذر الاتصال بمركز المهام المحلي.'));}}
refresh();setInterval(refresh,2000);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/viewer-sw.js').catch(()=>{});
