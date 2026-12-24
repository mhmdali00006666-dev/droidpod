'use strict';
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { TaskCenterWorker } = require('../lib/worker-client');
const PORT = Number(process.env.GECKODRIVER_PORT || 4444);
const BASE = process.env.TASK_CENTER_URL || 'http://127.0.0.1:8789';
const TOKEN_FILE = process.env.TASK_CENTER_WORKER_TOKEN || `${process.env.HOME}/droidpod-task-center/data/worker.token`;
const WORKER_NAME = process.env.WORKER_NAME || `Firefox background browser ${PORT}`;
const WIDTH = 960, HEIGHT = 540, FRAME_MS = 200, MAX_SESSION_MS = 15 * 60 * 1000;
function safeTarget(task) {
  const explicit = String(task.description || '').match(/https:\/\/[^\s<>"']+/i)?.[0]?.replace(/[),.;]+$/, '');
  const byName = /youtube/i.test(task.name) ? 'https://www.youtube.com/' : /deepseek/i.test(task.name) ? 'https://chat.deepseek.com/' : /gemini/i.test(task.name) ? 'https://gemini.google.com/' : /tiktok/i.test(task.name) ? 'https://www.tiktok.com/' : null;
  const candidate = explicit || byName;
  if (!candidate) throw new Error('browser_task_requires_https_url');
  const url = new URL(candidate), host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || !host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) throw new Error('browser_target_not_allowed');
  return url.href;
}
async function wd(port, route, method = 'GET', body) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`webdriver_${response.status}_${data.value?.error || 'request_failed'}`);
  return data.value ?? data;
}
async function waitDriver(child, signal) {
  for (let i = 0; i < 80; i++) { if (signal.aborted) throw signal.reason || new Error('cancelled'); if (child.exitCode !== null) throw new Error(`geckodriver_exited_${child.exitCode}`); try { const s = await wd(PORT, '/status'); if (s.ready) return; } catch { } await sleep(250, undefined, { signal }); }
  throw new Error('geckodriver_start_timeout');
}
async function runBrowserTask(task, ctx) {
  const target = safeTarget(task), demoScroll = /demo\s*=\s*scroll/i.test(task.description || ''), demoPlay = /demo\s*=\s*play/i.test(task.description || '');
  const gecko = spawn('geckodriver', ['--host', '127.0.0.1', '--port', String(PORT), '--log', 'fatal'], { stdio: ['ignore', 'ignore', 'ignore'], env: process.env });
  const root = '/session', startAt = Date.now(); let sessionId = null, width = WIDTH, height = HEIGHT, frames = 0, lastAction = 0, videoOpened = false, videoPlayAttempted = false;
  try {
    await waitDriver(gecko, ctx.signal);
    const created = await wd(PORT, root, 'POST', { capabilities: { alwaysMatch: { browserName: 'firefox', pageLoadStrategy: 'eager', 'moz:firefoxOptions': { args: ['--headless', `--width=${WIDTH}`, `--height=${HEIGHT}`], prefs: { 'media.autoplay.default': 0, 'media.autoplay.blocking_policy': 0 } } } } });
    sessionId = created.sessionId; if (!sessionId) throw new Error('webdriver_session_missing');
    const path = `${root}/${sessionId}`;
    await wd(PORT, `${path}/url`, 'POST', { url: target });
    await ctx.report({ type: 'url', url: target, content: `جلسة Firefox مستقلة: ${new URL(target).hostname}` });
    await ctx.report({ type: 'message', role: 'system', content: 'فتح الموقع داخل متصفح Firefox مخفي مستقل؛ لم تتغير شاشة الهاتف.' });
    await ctx.report({ type: 'progress', progress: 10, content: 'تم فتح جلسة المتصفح المستقلة' });
    await sleep(1200, undefined, { signal: ctx.signal });
    try { const d = await wd(PORT, `${path}/execute/sync`, 'POST', { script: 'return {width:window.innerWidth,height:window.innerHeight};', args: [] }); if (Number.isInteger(d.width) && d.width > 0) width = d.width; if (Number.isInteger(d.height) && d.height > 0) height = d.height; } catch { }
    await ctx.reportAction({ action: 'other', target: `فتح ${new URL(target).hostname}` });
    while (!ctx.signal.aborted && Date.now() - startAt < MAX_SESSION_MS) {
      if (demoPlay && !videoOpened && !videoPlayAttempted && frames >= 4) {
        videoPlayAttempted = true;
        const found = await wd(PORT, `${path}/execute/sync`, 'POST', { script: 'const here=new URL(location.href);if(here.hostname.endsWith("youtube.com")&&here.pathname==="/watch"&&here.searchParams.has("v"))return {href:location.href,direct:true,x:Math.floor(innerWidth/2),y:Math.floor(innerHeight/2),width:innerWidth,height:innerHeight};const a=[...document.querySelectorAll("a")].find(x=>{try{const u=new URL(x.href,location.href);return u.hostname.endsWith("youtube.com")&&u.pathname==="/watch"&&u.searchParams.has("v")&&x.getClientRects().length>0}catch(e){return false}});if(!a)return {href:null,links:[...document.querySelectorAll("a")].length};const r=a.getBoundingClientRect();return {href:a.href,direct:false,x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),width:innerWidth,height:innerHeight};', args: [] }).catch(() => null);
        if (found && found.href) {
          if (!found.direct) {
            await wd(PORT, `${path}/actions`, 'POST', { actions: [{ type:'pointer', id:'mouse', parameters:{pointerType:'mouse'}, actions:[{type:'pointerMove',duration:150,x:found.x,y:found.y},{type:'pointerDown',button:0},{type:'pointerUp',button:0}] }] }).catch(() => {});
            await ctx.reportAction({ action:'click', x:found.x, y:found.y, width:found.width, height:found.height, target:'اختيار أول فيديو من نتائج YouTube' });
            await sleep(3500, undefined, { signal:ctx.signal });
          }
          const first = await wd(PORT, `${path}/execute/sync`, 'POST', { script:'const v=document.querySelector("video");if(!v)return {found:false};v.muted=true;v.loop=true;v.play().catch(()=>{});return {found:true,paused:v.paused,loop:v.loop,readyState:v.readyState,currentTime:v.currentTime};', args:[] }).catch(() => ({found:false}));
          await sleep(1200, undefined, { signal:ctx.signal });
          const second = await wd(PORT, `${path}/execute/sync`, 'POST', { script:'const v=document.querySelector("video");return v?{found:true,paused:v.paused,readyState:v.readyState,currentTime:v.currentTime}:{found:false};', args:[] }).catch(() => ({found:false}));
          const playing = Boolean(first.found && second.found && !second.paused && second.currentTime > first.currentTime);
          await ctx.report({ type:'message', role:'tool', content: playing ? 'الفيديو بدأ التشغيل فعلياً داخل الجلسة المستقلة.' : 'فُتح الفيديو، لكن لم أتحقق بعد من تقدّم وقت التشغيل.' });
          const currentUrl = await wd(PORT, `${path}/url`).catch(() => found.href);
          await ctx.report({ type:'url', url:currentUrl, content:'فيديو YouTube داخل الجلسة المستقلة' });
          videoOpened = true;
        } else {
          await ctx.report({ type:'message', role:'tool', content:`لم أعثر على رابط فيديو ظاهر بعد؛ عدد الروابط في الصفحة ${found?.links ?? 0}.` });
        }
      }
      if (demoScroll && !videoOpened && Date.now() - lastAction > 6500) {
        const x = Math.floor(width * .72), y = Math.floor(height * .72);
        await wd(PORT, `${path}/actions`, 'POST', { actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', duration: 250, x, y }] }] }).catch(() => {});
        await ctx.reportAction({ action: 'other', x, y, width, height, target: 'تحريك مؤشر الماوس داخل جلسة المتصفح' });
        await wd(PORT, `${path}/execute/sync`, 'POST', { script: 'window.scrollBy({top:Math.max(180,Math.floor(window.innerHeight*.55)),behavior:"smooth"});return true;', args: [] }).catch(() => {});
        await ctx.reportAction({ action: 'scroll', x, y, width, height, target: 'تمرير صفحة الموقع' }); lastAction = Date.now();
      }
      const image = await wd(PORT, `${path}/screenshot`); if (typeof image !== 'string' || !image) throw new Error('browser_frame_missing');
      await ctx.reportScreen(`data:image/png;base64,${image}`, { width, height }); frames++;
      if (frames % 12 === 0) await ctx.report({ type: 'progress', progress: Math.min(95, 15 + Math.floor((Date.now() - startAt) / 9000)), content: `الجلسة المستقلة تعمل — ${frames} لقطة شاشة` });
      await sleep(FRAME_MS, undefined, { signal: ctx.signal });
    }
  } finally { if (sessionId) await wd(PORT, `${root}/${sessionId}`, 'DELETE').catch(() => {}); gecko.kill('SIGTERM'); }
}
(async () => { const token = require('node:fs').readFileSync(TOKEN_FILE, 'utf8').trim(); const worker = new TaskCenterWorker({ baseUrl: BASE, token, name: WORKER_NAME, capabilities: ['browser'], pollMs: 500, heartbeatMs: 5000 }); process.on('SIGTERM', () => worker.stop()); process.on('SIGINT', () => worker.stop()); await worker.connect(); process.stdout.write(`registered ${WORKER_NAME}\n`); await worker.run(runBrowserTask); })().catch(error => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
