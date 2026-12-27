package me.hyunseob.droidpod;

import android.os.SystemClock;
import android.util.Log;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import org.json.JSONArray;
import org.json.JSONObject;

/** Android-native, read-only Agent Core inside the existing foreground service. */
final class AgentCoreRuntime {
    static final int PORT = 28789;
    static final String VERSION = "0.3.3-android";
    private static final String TAG = "DroidPod-AgentCore";
    private static final int MAX_BODY = 256 * 1024, MAX_TASKS = 500, MAX_EVENTS = 100;
    private static final long OBSERVE_MS = 3000L;
    private static volatile AgentCoreRuntime active;
    private final BridgeService service;
    private final File root, stateFile, monitorFile;
    private final Object lock = new Object();
    private final ScheduledExecutorService scheduler = Executors.newScheduledThreadPool(2, r -> {
        Thread t = new Thread(r, "agent-core-native"); t.setDaemon(true); return t;
    });
    private final ExecutorService clients = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "agent-core-http"); t.setDaemon(true); return t;
    });
    private volatile boolean running;
    private volatile ServerSocket server;
    private volatile JSONObject latestObservation;
    private volatile String latestFrameBase64, latestFrameAt, lastMonitorError = "", lastFrameError = "";
    private volatile int latestFrameWidth, latestFrameHeight;
    private final JSONArray tasks = new JSONArray(), events = new JSONArray();
    private String activeTaskId = "";
    private long monitorSequence;
    private String lastObservedPackage = "";
    private int lastObservedSummaryHash;
    private String lastReportedFrameError = "";

    private static JSONArray makeAgents() {
        JSONArray a = new JSONArray();
        try {
            a.put(new JSONObject().put("id","observer").put("name","المراقب").put("responsibility","قراءة الواجهة وتلخيصها دون تفاعل").put("enabled",true));
            a.put(new JSONObject().put("id","planner").put("name","المخطط").put("responsibility","تحليل الهدف واقتراح خطوة قابلة للموافقة والتنفيذ الفردي").put("enabled",true));
            a.put(new JSONObject().put("id","executor").put("name","المنفذ").put("responsibility","تنفيذ نقرة واحدة على هدف مطابق تماماً بعد موافقة صريحة؛ بلا ملكية شاشة").put("enabled",true));
            a.put(new JSONObject().put("id","verifier").put("name","المتحقق").put("responsibility","التحقق من النتائج دون تغيير الشاشة").put("enabled",true));
            a.put(new JSONObject().put("id","recovery").put("name","التعافي").put("responsibility","تشخيص الأخطاء ومنع الإعادة العمياء").put("enabled",true));
            a.put(new JSONObject().put("id","feeder").put("name","المغذي").put("responsibility","معطّل؛ لا يجلب مهاماً تلقائياً").put("enabled",false));
        } catch (Exception ignored) {}
        return a;
    }
    private static final JSONArray AGENTS = makeAgents();

    AgentCoreRuntime(BridgeService service) {
        this.service = service;
        root = new File(service.getFilesDir(), "agent-core");
        stateFile = new File(root, "state.json");
        monitorFile = new File(root, "monitor-latest.json");
    }

    void start() {
        synchronized (lock) {
            if (running) return;
            if (!root.exists() && !root.mkdirs()) { Log.e(TAG,"state directory unavailable"); return; }
            loadStateLocked(); running = true; active = this;
        }
        startHttpServer();
        scheduler.scheduleWithFixedDelay(this::observeSafely, 500, OBSERVE_MS, TimeUnit.MILLISECONDS);
        scheduler.scheduleWithFixedDelay(this::runNextSafely, 1200, 1200, TimeUnit.MILLISECONDS);
        try { addEvent("core.started", new JSONObject().put("version", VERSION)); } catch (Exception ignored) {}
        Log.i(TAG, "Android-native Agent Core started; screen ownership and input disabled");
    }

    void stop() {
        running = false;
        if (server != null) try { server.close(); } catch (Exception ignored) {}
        scheduler.shutdownNow(); clients.shutdownNow();
        synchronized (lock) { if (active == this) active = null; persistLocked(); }
    }

    static String statusSummary() {
        AgentCoreRuntime c = active;
        if (c == null) return "النواة الأصلية غير متصلة";
        try { JSONObject s = c.status(); return "Agent Core " + VERSION + " · وكلاء 6 · بانتظار "
                + s.optInt("ready") + " · قيد التنفيذ " + s.optInt("running") + " · مكتمل " + s.optInt("completed")
                + " · قراءة فقط"; } catch (Exception e) { return "النواة الأصلية غير جاهزة"; }
    }

    static String monitorSummary() {
        AgentCoreRuntime c = active;
        if (c == null) return "المراقب غير متصل";
        JSONObject o = c.latestObservation;
        if (o == null) return "بانتظار أول قراءة آمنة للشاشة";
        return o.optString("foregroundPackage","غير معروف") + "\n" + o.optString("summary","لا يوجد نص");
    }

    private void startHttpServer() {
        Thread t = new Thread(() -> {
            while (running) {
                try (ServerSocket listener = new ServerSocket(PORT, 16, InetAddress.getByName("127.0.0.1"))) {
                    server = listener;
                    while (running) {
                        Socket socket = listener.accept();
                        try { clients.execute(() -> handleSocket(socket)); }
                        catch (RuntimeException e) { try { socket.close(); } catch (Exception ignored) {} }
                    }
                } catch (Exception e) {
                    if (!running) break;
                    Log.e(TAG,"API listener failed; retrying",e);
                    sleep(1000);
                }
            }
        }, "agent-core-api");
        t.setDaemon(true); t.start();
    }

    private void handleSocket(Socket socket) {
        try (Socket c = socket) {
            c.setSoTimeout(5000);
            if (!c.getInetAddress().isLoopbackAddress()) { write(c,403,err("loopback_only")); return; }
            BufferedInputStream in = new BufferedInputStream(c.getInputStream());
            String request = line(in,4096);
            if (request == null) return;
            String[] p = request.split(" ",3);
            if (p.length != 3 || !("HTTP/1.1".equals(p[2]) || "HTTP/1.0".equals(p[2]))) { write(c,400,err("invalid_request")); return; }
            String host = "", localSecret = ""; int length = 0; boolean chunked = false;
            for (int i=0;i<80;i++) {
                String h=line(in,8192); if (h==null || h.isEmpty()) break;
                int x=h.indexOf(':'); if (x<=0) continue;
                String k=h.substring(0,x).trim().toLowerCase(Locale.ROOT), v=h.substring(x+1).trim();
                if ("host".equals(k)) host=v.toLowerCase(Locale.ROOT);
                if ("x-droidpod-local-secret".equals(k)) localSecret=v;
                if ("content-length".equals(k)) try { length=Integer.parseInt(v); } catch(Exception e) { length=-1; }
                if ("transfer-encoding".equals(k) && v.toLowerCase(Locale.ROOT).contains("chunked")) chunked=true;
            }
            if (!BridgeService.localSecret.equals(localSecret)) {
                write(c,403,err("local_auth_required")); return;
            }
            if (!(host.equals("127.0.0.1:"+PORT)||host.equals("localhost:"+PORT)) || chunked || length<0 || length>MAX_BODY) {
                write(c,400,err("invalid_local_http_request")); return;
            }
            byte[] raw = length==0 ? new byte[0] : exact(in,length);
            if (raw==null) { write(c,400,err("truncated_body")); return; }
            JSONObject body = raw.length==0 ? new JSONObject() : new JSONObject(new String(raw,StandardCharsets.UTF_8));
            Response r=route(p[0],p[1],body); write(c,r.status,r.body);
        } catch (Exception e) { Log.w(TAG,"API request rejected: "+e.getClass().getSimpleName()); }
    }

    private static final class Response {
        final int status; final JSONObject body;
        Response(int status, JSONObject body) { this.status=status; this.body=body; }
    }

    private Response route(String method,String rawPath,JSONObject body) throws Exception {
        String path=rawPath.split("\\?",2)[0];
        if ("GET".equals(method) && "/health".equals(path))
            return ok(new JSONObject().put("service","agent-core-android").put("version",VERSION).put("screenOwnership","disabled"));
        if ("GET".equals(method) && "/v1/status".equals(path)) return ok(status());
        if ("GET".equals(method) && "/v1/agents".equals(path)) return ok(new JSONObject().put("agents",cloneArray(AGENTS)));
        if ("GET".equals(method) && "/v1/tasks".equals(path))
            return ok(new JSONObject().put("tasks",recentTasks(queryInt(rawPath,"limit",30,1,100))));
        if ("GET".equals(method) && "/v1/monitor/latest".equals(path)) {
            JSONObject o=latestObservation;
            return ok(new JSONObject().put("available",o!=null)
                    .put("observation",o==null?JSONObject.NULL:new JSONObject(o.toString()))
                    .put("lastError",lastMonitorError).put("hasFrame",latestFrameBase64!=null)
                    .put("frameAt",latestFrameAt==null?JSONObject.NULL:latestFrameAt)
                    .put("frameError",lastFrameError).put("frameWidth",latestFrameWidth)
                    .put("frameHeight",latestFrameHeight)
                    .put("previewAttached",PhoneAccessibilityService.instance!=null
                            && PhoneAccessibilityService.instance.isMonitorPreviewAttached())
                    .put("previewError",PhoneAccessibilityService.instance==null?"accessibility_unavailable"
                            :PhoneAccessibilityService.instance.monitorPreviewError())
                    .put("previewVideoActive",AgentMonitorVideoService.isRunning())
                    .put("previewVideoPaused",AgentMonitorVideoService.isPaused())
                    .put("previewVideoFps",AgentMonitorVideoService.fps())
                    .put("previewVideoFrameCount",AgentMonitorVideoService.frameCount())
                    .put("previewVideoMeanLuma",AgentMonitorVideoService.meanLuma())
                    .put("previewVideoMeanDiff",AgentMonitorVideoService.meanDiff())
                    .put("screenOwnership","disabled"));
        }
        if ("GET".equals(method) && "/v1/monitor/frame".equals(path)) return latestFrame();
        if ("GET".equals(method) && "/v1/monitor/events".equals(path)) return monitorEvents(queryInt(rawPath,"limit",30,1,100));
        if ("POST".equals(method) && "/v1/monitor/capture".equals(path)) return captureFrame();
        if ("POST".equals(method) && "/v1/screen-plan".equals(path)) {
            String goal=body.optString("goal","").trim();
            JSONObject tree=body.optJSONObject("tree");
            if (tree==null && latestObservation!=null) tree=latestObservation.optJSONObject("screen");
            if (goal.length()<6 || goal.length()>600 || tree==null) return error(400,"goal_and_current_tree_required");
            return ok(new JSONObject().put("plan",planReadOnly(goal,tree)));
        }
        if ("POST".equals(method) && "/v1/tasks".equals(path)) return createTask(body,false);
        if ("POST".equals(method) && "/v1/commands".equals(path)) return createTask(body,true);
        if ("POST".equals(method) && path.startsWith("/v1/tasks/") && path.endsWith("/approve"))
            return approveTask(path.substring(10,path.length()-8));
        if ("POST".equals(method) && path.startsWith("/v1/tasks/") && path.endsWith("/cancel"))
            return cancelTask(path.substring(10,path.length()-7));
        return error(404,"not_found");
    }

    private Response captureFrame() throws Exception {
        try {
            PhoneAccessibilityService ax=PhoneAccessibilityService.instance;
            if (ax==null) return error(503,"accessibility_unavailable");
            if (!ax.isScreenOn() || ax.isLocked()) return error(423,"screen_locked_or_off");
            String pkg=ax.screenContext().fgPkg;
            if (isPrivatePackage(pkg)) return error(403,"private_app_excluded");
            captureLatestFrame(ax);
            return latestFrame();
        } catch(Exception e) {
            lastFrameError=classifyError(e);
            return error(423,"screen_capture_unavailable");
        }
    }

    private void captureLatestFrame(PhoneAccessibilityService ax) throws Exception {
        ax.guardScreen(false,SystemClock.uptimeMillis()+2500);
        ax.guardPixels();
        JSONObject f=ax.takeScreenshotBase64(new JSONObject().put("max_width",480)
                .put("quality",48).put("grid",false));
        String b64=f.optString("base64","");
        if (b64.isEmpty() || b64.length()>1400*1024) throw new IllegalStateException("frame_unavailable");
        latestFrameBase64=b64;
        latestFrameAt=java.time.Instant.now().toString();
        latestFrameWidth=f.optInt("image_width");
        latestFrameHeight=f.optInt("image_height");
        lastFrameError="";
    }

    private Response latestFrame() throws Exception {
        String b64=latestFrameBase64;
        if (b64==null || b64.isEmpty()) return error(404,"frame_not_available");
        return ok(new JSONObject().put("mimeType","image/jpeg").put("data",b64)
                .put("width",latestFrameWidth).put("height",latestFrameHeight)
                .put("capturedAt",latestFrameAt).put("screenOwnership","disabled"));
    }

    private Response monitorEvents(int limit) throws Exception {
        JSONArray result=new JSONArray();
        synchronized(lock) {
            for(int i=Math.max(0,events.length()-limit);i<events.length();i++) {
                JSONObject event=events.optJSONObject(i);
                if(event!=null) result.put(new JSONObject(event.toString()));
            }
        }
        return ok(new JSONObject().put("events",result).put("count",result.length())
                .put("screenOwnership","disabled"));
    }

    private void observeSafely() {
        if (!running) return;
        if (Prefs.isPaused(service)) {
            AgentMonitorVideoService.pauseOutput();
            latestFrameBase64=null; latestFrameAt=null;
            PhoneAccessibilityService axPaused=PhoneAccessibilityService.instance;
            if (axPaused!=null) axPaused.hideMonitorPreview();
            lastMonitorError="paused";
            return;
        }
        PhoneAccessibilityService ax=PhoneAccessibilityService.instance;
        if (ax==null) {
            AgentMonitorVideoService.pauseOutput();
            latestFrameBase64=null; latestFrameAt=null;
            lastMonitorError="accessibility_unavailable";
            return;
        }
        if (!ax.isScreenOn() || ax.isLocked()) {
            AgentMonitorVideoService.pauseOutput();
            latestFrameBase64=null; latestFrameAt=null;
            ax.hideMonitorPreview();
            lastMonitorError="screen_off_or_locked";
            return;
        }
        try {
            String pkg=ax.screenContext().fgPkg;
            if (isPrivatePackage(pkg)) {
                AgentMonitorVideoService.pauseOutput();
                latestFrameBase64=null; latestFrameAt=null;
                latestFrameWidth=0; latestFrameHeight=0;
                JSONObject hidden=new JSONObject().put("sequence",++monitorSequence)
                        .put("capturedAt",java.time.Instant.now().toString()).put("foregroundPackage",pkg)
                        .put("available",false).put("privateAppExcluded",true).put("screenOwnership","disabled")
                        .put("summary","تم إخفاء محتوى هذا التطبيق المحمي");
                latestObservation=hidden; persistMonitor(hidden);
                ax.updateMonitorPreview(pkg,hidden.optString("summary"),null,null,false);
                if (!"private_app_excluded".equals(lastFrameError)) {
                    try { addEvent("monitor.private_app_hidden",new JSONObject().put("privateAppExcluded",true)); }
                    catch(Exception ignored) {}
                }
                lastObservedPackage="";
                lastMonitorError=""; lastFrameError="private_app_excluded"; return;
            }
            AgentMonitorVideoService.resumeOutput();
            long deadline=SystemClock.uptimeMillis()+2500;
            ax.guardScreen(false,deadline);
            JSONObject wrapped=ax.getTree(new JSONObject().put("format","json").put("max_nodes",220)
                    .put("only_interactive",false).put("settle","fast"),deadline);
            JSONObject screen=wrapped.optJSONObject("screen");
            if (screen==null) throw new IllegalStateException("screen_tree_unavailable");
            String summary=summarize(screen);
            JSONObject observation=new JSONObject().put("sequence",++monitorSequence)
                    .put("capturedAt",java.time.Instant.now().toString())
                    .put("foregroundPackage",pkg==null?JSONObject.NULL:pkg)
                    .put("available",true).put("screen",screen).put("summary",summary)
                    .put("screenOwnership","disabled");
            latestObservation=observation; persistMonitor(observation); lastMonitorError="";
            int summaryHash=summary.hashCode();
            if (!String.valueOf(pkg).equals(lastObservedPackage) || summaryHash!=lastObservedSummaryHash) {
                lastObservedPackage=String.valueOf(pkg);
                lastObservedSummaryHash=summaryHash;
                try {
                    addEvent("monitor.screen_changed",new JSONObject()
                            .put("sequence",monitorSequence)
                            .put("package",pkg==null?JSONObject.NULL:pkg)
                            .put("summary",summary.length()>700?summary.substring(0,700):summary));
                } catch(Exception ignored) {}
            }
            try {
                captureLatestFrame(ax);
                try {
                    addEvent("monitor.frame_updated",new JSONObject()
                            .put("sequence",monitorSequence).put("capturedAt",latestFrameAt)
                            .put("width",latestFrameWidth).put("height",latestFrameHeight));
                } catch(Exception ignored) {}
                lastReportedFrameError="";
            } catch(Exception frameError) {
                lastFrameError=classifyError(frameError);
                if (!lastFrameError.equals(lastReportedFrameError)) {
                    lastReportedFrameError=lastFrameError;
                    try { addEvent("monitor.frame_unavailable",new JSONObject().put("reason",lastFrameError)); }
                    catch(Exception ignored) {}
                }
            }
            ax.updateMonitorPreview(pkg,summary,latestFrameBase64,latestFrameAt,true);
        } catch(Exception e) {
            AgentMonitorVideoService.pauseOutput();
            lastMonitorError=classifyError(e);
            ax.updateMonitorPreview(null,lastMonitorError,null,null,true);
        }
    }

    private static boolean isPrivatePackage(String pkg) {
        return "com.openai.chatgpt".equals(pkg) || "me.hyunseob.droidpod".equals(pkg)
                || "me.hyunseob.droidpod.parallel".equals(pkg)
                || "com.android.systemui".equals(pkg)
                || "com.android.permissioncontroller".equals(pkg)
                || "com.google.android.permissioncontroller".equals(pkg)
                || "com.miui.systemui".equals(pkg)
                || "com.miui.securitycenter".equals(pkg)
                || "com.miui.packageinstaller".equals(pkg)
                || "com.google.android.packageinstaller".equals(pkg)
                || "com.android.packageinstaller".equals(pkg);
    }

    private static String summarize(JSONObject screen) {
        JSONArray nodes=screen.optJSONArray("nodes");
        if (nodes==null) return screen.optString("package","لا توجد عناصر نصية");
        StringBuilder out=new StringBuilder();
        for(int i=0;i<nodes.length() && i<24;i++) {
            JSONObject n=nodes.optJSONObject(i); if(n==null) continue;
            String t=n.optString("text","");
            if(t.isEmpty()) t=n.optString("desc","");
            if(t.isEmpty()) t=n.optString("hint","");
            if(t.isEmpty()) continue;
            if(out.length()>0) out.append(" · ");
            out.append(t.length()>90?t.substring(0,90):t);
            if(out.length()>1300) break;
        }
        return out.length()==0?screen.optString("package","الشاشة متاحة بلا نص ظاهر"):out.toString();
    }

    private Response createTask(JSONObject body,boolean command) throws Exception {
        String role=body.optString("role",command?"":"observer").trim();
        String kind=body.optString("kind","observe").trim();
        String goal=body.optString(command?"command":"goal","").trim();
        if(command && goal.isEmpty()) goal=body.optString("goal","").trim();
        String title=body.optString("title",command?"توجيه إلى "+role:"مهمة "+kind).trim();
        String targetText=body.optString("targetText","").trim();
        String expectedPackage=body.optString("expectedPackage","").trim();
        if(!validRole(role)||"feeder".equals(role)) return error(400,"invalid_or_disabled_role");
        if(!Arrays.asList("observe","check","plan","tap").contains(kind)) return error(400,"unsupported_task_kind");
        if(goal.length()<6||goal.length()>600||title.isEmpty()||title.length()>160) return error(400,"invalid_task_text");
        boolean approval=body.optBoolean("requiresApproval",command);
        if("tap".equals(kind)) {
            if(!"executor".equals(role)) return error(400,"tap_requires_executor_role");
            if(targetText.isEmpty()||targetText.length()>120) return error(400,"invalid_target_text");
            if(!expectedPackage.matches("[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)+"))
                return error(400,"expected_package_required");
            if(!approval) return error(400,"explicit_approval_required_for_tap");
            PhoneAccessibilityService ax=PhoneAccessibilityService.instance;
            if(ax==null||!ax.isScreenOn()||ax.isLocked()) return error(423,"screen_unavailable");
            String foreground=ax.screenContext().fgPkg;
            if(isPrivatePackage(foreground)) return error(403,"private_app_excluded");
            if(!expectedPackage.equals(foreground)) return error(409,"foreground_package_mismatch");
        }
        JSONObject task=new JSONObject().put("id",UUID.randomUUID().toString()).put("title",title)
                .put("role",role).put("kind",kind).put("goal",goal)
                .put("requiresApproval",approval).put("approved",!approval)
                .put("status",approval?"needs_approval":"queued")
                .put("createdAt",java.time.Instant.now().toString()).put("updatedAt",java.time.Instant.now().toString())
                .put("attempts",0).put("result",JSONObject.NULL).put("error",JSONObject.NULL)
                .put("dispatchStarted",false).put("screenActionsAllowed","tap".equals(kind))
                .put("screenOwnershipRequested",false);
        if("tap".equals(kind)) task.put("targetText",targetText).put("expectedPackage",expectedPackage);
        synchronized(lock) {
            if(tasks.length()>=MAX_TASKS) trimTasksLocked();
            if(tasks.length()>=MAX_TASKS) return error(507,"task_store_full");
            tasks.put(task); persistLocked();
        }
        addEvent(command?"agent.command_queued":"task.queued",
                new JSONObject().put("taskId",task.optString("id")).put("role",role).put("kind",kind));
        return ok(new JSONObject().put("task",new JSONObject(task.toString())));
    }

    private Response approveTask(String id) throws Exception {
        synchronized(lock) {
            JSONObject task=findTaskLocked(id);
            if(task==null) return error(404,"task_not_found");
            if(!"needs_approval".equals(task.optString("status"))) return error(409,"task_not_awaiting_approval");
            task.put("approved",true).put("status","queued").put("updatedAt",java.time.Instant.now().toString());
            persistLocked();
            addEvent("task.approved",new JSONObject().put("taskId",id));
            return ok(new JSONObject().put("task",new JSONObject(task.toString())));
        }
    }

    private Response cancelTask(String id) throws Exception {
        synchronized(lock) {
            JSONObject task=findTaskLocked(id);
            if(task==null) return error(404,"task_not_found");
            String state=task.optString("status");
            if(Arrays.asList("succeeded","failed","cancelled").contains(state)) return error(409,"task_already_finished");
            if("tap".equals(task.optString("kind")) && task.optBoolean("dispatchStarted"))
                return error(409,"tap_already_dispatched_or_dispatching");
            task.put("status","cancelled").put("updatedAt",java.time.Instant.now().toString());
            persistLocked();
            addEvent("task.cancelled",new JSONObject().put("taskId",id));
            return ok(new JSONObject().put("task",new JSONObject(task.toString())));
        }
    }

    private void runNextSafely() {
        if(!running) return;
        JSONObject selected=null;
        synchronized(lock) {
            if(!activeTaskId.isEmpty()) return;
            for(int i=0;i<tasks.length();i++) {
                JSONObject t=tasks.optJSONObject(i);
                if(t==null || !"queued".equals(t.optString("status"))) continue;
                if(t.optBoolean("requiresApproval") && !t.optBoolean("approved")) continue;
                try {
                    selected=new JSONObject(t.toString()); activeTaskId=t.optString("id");
                    t.put("status","running").put("attempts",t.optInt("attempts")+1)
                            .put("updatedAt",java.time.Instant.now().toString());
                    persistLocked();
                } catch(Exception e) { activeTaskId=""; selected=null; }
                break;
            }
        }
        if(selected==null) return;
        try {
            JSONObject result=executeTask(selected);
            boolean success=!"tap".equals(selected.optString("kind"))
                    || BridgeException.SENT.equals(result.optString("outcome"));
            synchronized(lock) {
                JSONObject stored=findTaskLocked(selected.optString("id"));
                if(stored!=null && !"cancelled".equals(stored.optString("status")))
                    stored.put("status",success?"succeeded":"failed").put("result",result)
                            .put("error",success?JSONObject.NULL:result.optString("errorCode",result.optString("error_code","input_not_sent")))
                            .put("updatedAt",java.time.Instant.now().toString());
                persistLocked();
            }
            addEvent(success?"task.succeeded":"task.action_not_sent",
                    new JSONObject().put("taskId",selected.optString("id"))
                            .put("outcome",result.optString("outcome","unknown")));
        } catch(Exception e) {
            synchronized(lock) {
                JSONObject stored=findTaskLocked(selected.optString("id"));
                if(stored!=null && !"cancelled".equals(stored.optString("status"))) {
                    try { stored.put("status","failed").put("error",classifyError(e)).put("updatedAt",java.time.Instant.now().toString()); }
                    catch(Exception ignored) {}
                }
                persistLocked();
            }
            try { addEvent("task.failed",new JSONObject().put("taskId",selected.optString("id")).put("error",classifyError(e))); }
            catch(Exception ignored) {}
        } finally { synchronized(lock) { activeTaskId=""; } }
    }

    private JSONObject executeTask(JSONObject task) throws Exception {
        String role=task.optString("role"), kind=task.optString("kind"), goal=task.optString("goal");
        if("feeder".equals(role)) throw new IllegalStateException("feeder_disabled");
        if("tap".equals(kind)) return executeApprovedTap(task);
        if("observe".equals(kind)||"check".equals(kind)) {
            JSONObject o=latestObservation;
            if(o==null) { observeSafely(); o=latestObservation; }
            if(o==null) throw new IllegalStateException(lastMonitorError.isEmpty()?"no_observation":lastMonitorError);
            return new JSONObject().put("kind",kind).put("role",role)
                    .put("observationSequence",o.optLong("sequence"))
                    .put("foregroundPackage",o.optString("foregroundPackage"))
                    .put("summary",o.optString("summary")).put("verified",true)
                    .put("screenActionsExecuted",0).put("screenOwnershipRequested",false)
                    .put("goalPresent",kind.equals("check") && o.optString("summary").contains(goal));
        }
        if("plan".equals(kind)) {
            JSONObject o=latestObservation, screen=o==null?null:o.optJSONObject("screen");
            if(screen==null) return new JSONObject().put("available",false).put("reason","private_or_unavailable_screen");
            return new JSONObject().put("kind","read_only_plan").put("goal",goal)
                    .put("plan",planReadOnly(goal,screen)).put("screenActionsExecuted",0)
                    .put("screenOwnershipRequested",false);
        }
        throw new IllegalStateException("unsupported_read_only_task");
    }

    private JSONObject executeApprovedTap(JSONObject task) throws Exception {
        if(!"executor".equals(task.optString("role")) || !task.optBoolean("approved")
                || !task.optBoolean("requiresApproval"))
            throw new IllegalStateException("explicit_approval_required");
        String id=task.optString("id");
        synchronized(lock) {
            JSONObject stored=findTaskLocked(id);
            if(stored==null||"cancelled".equals(stored.optString("status")))
                throw new IllegalStateException("task_cancelled_before_dispatch");
            if(stored.optBoolean("dispatchStarted"))
                throw new IllegalStateException("tap_dispatch_already_started");
            stored.put("dispatchStarted",true).put("updatedAt",java.time.Instant.now().toString());
            persistLocked();
        }
        String expectedPackage=task.optString("expectedPackage","");
        String targetText=task.optString("targetText","");
        JSONObject result=service.rpc.executeAgentTap(expectedPackage,targetText,
                SystemClock.uptimeMillis()+7000);
        result.put("taskId",id).put("screenOwnershipRequested",false)
                .put("screenActionsExecuted",BridgeException.SENT.equals(result.optString("outcome"))?1:0);
        if(BridgeException.SENT.equals(result.optString("outcome"))) {
            try { addEvent("agent.input_sent",new JSONObject().put("taskId",id)
                    .put("package",expectedPackage).put("targetText",targetText)); }
            catch(Exception ignored) {}
        } else {
            try { addEvent("agent.input_not_sent",new JSONObject().put("taskId",id)
                    .put("outcome",result.optString("outcome","unknown"))
                    .put("errorCode",result.optString("error_code",result.optString("errorCode","unknown")))); }
            catch(Exception ignored) {}
        }
        return result;
    }

    private JSONObject planReadOnly(String goal,JSONObject screen) throws Exception {
        JSONArray nodes=screen.optJSONArray("nodes");
        String wanted=normalize(goal), selected="", selectedClass="";
        double best=0;
        boolean selectedClickable=false;
        if(nodes!=null) for(int i=0;i<nodes.length()&&i<300;i++) {
            JSONObject n=nodes.optJSONObject(i);
            if(n==null||!n.optBoolean("enabled",true)) continue;
            String label=n.optString("text","");
            if(label.isEmpty()) label=n.optString("desc","");
            if(label.isEmpty()) label=n.optString("hint","");
            if(label.isEmpty()) continue;
            String norm=normalize(label); double score=0;
            if(!norm.isEmpty()&&wanted.contains(norm)) score+=0.35;
            if(!wanted.isEmpty()&&norm.contains(wanted)) score+=0.25;
            for(String word:wanted.split("\\s+")) if(word.length()>1&&norm.contains(word)) score+=0.08;
            boolean clickable=n.optBoolean("clickable",false);
            if(clickable) score+=0.08;
            if(score>best) { best=score; selected=label; selectedClass=n.optString("class",""); selectedClickable=clickable; }
        }
        int exactMatches=0;
        if(nodes!=null&&!selected.isEmpty()) for(int i=0;i<nodes.length()&&i<300;i++) {
            JSONObject n=nodes.optJSONObject(i);
            if(n==null||!n.optBoolean("enabled",true)||!n.optBoolean("clickable",false)) continue;
            String label=n.optString("text","");
            if(label.isEmpty()) label=n.optString("desc","");
            if(selected.equals(label)) exactMatches++;
        }
        boolean canTap=selectedClickable && exactMatches==1 && best>=0.65;
        return new JSONObject().put("mode","supervised_single_step").put("goal",goal)
                .put("recommendation",canTap?"tap":"inspect")
                .put("candidateLabel",selected).put("candidateClass",selectedClass)
                .put("candidateMatches",exactMatches).put("confidence",Math.min(0.95,best))
                .put("reason",canTap
                        ?"هدف نصي فريد؛ يمكن إرسال نقرة واحدة بعد الموافقة الصريحة"
                        :"لا يوجد هدف فريد وواضح بما يكفي؛ يلزم فحص إضافي")
                .put("canExecute",canTap).put("requiresApproval",true)
                .put("screenActionsAllowed",canTap).put("screenOwnershipRequested",false);
    }

    private static String normalize(String s) {
        return s==null?"":s.toLowerCase(Locale.ROOT).replaceAll("\\s+"," ").trim();
    }
    private static boolean validPackageName(String value) {
        if(value==null||value.length()<3||value.length()>160) return false;
        String[] parts=value.split("\\.",-1);
        if(parts.length<2) return false;
        for(String part:parts) {
            if(part.isEmpty()) return false;
            for(int i=0;i<part.length();i++) {
                char c=part.charAt(i);
                if(!(c=='_'||(c>='a'&&c<='z')||(c>='A'&&c<='Z')
                        ||(i>0&&c>='0'&&c<='9'))) return false;
            }
        }
        return true;
    }

    private static boolean validRole(String role) {
        return Arrays.asList("observer","planner","executor","verifier","recovery","feeder").contains(role);
    }

    private JSONObject status() throws Exception {
        int queued=0, approval=0, executing=0, completed=0, failed=0, cancelled=0;
        synchronized(lock) {
            for(int i=0;i<tasks.length();i++) {
                JSONObject t=tasks.optJSONObject(i); if(t==null) continue;
                switch(t.optString("status")) {
                    case "queued": queued++; break;
                    case "needs_approval": approval++; break;
                    case "running": executing++; break;
                    case "succeeded": completed++; break;
                    case "failed": failed++; break;
                    case "cancelled": cancelled++; break;
                }
            }
        }
        return new JSONObject().put("version",VERSION).put("mode","android-native-no-llm")
                .put("agents",6).put("agentIds",new JSONArray().put("observer").put("planner").put("executor")
                        .put("verifier").put("recovery").put("feeder"))
                .put("ready",queued).put("awaitingApproval",approval).put("running",executing)
                .put("completed",completed).put("failed",failed).put("cancelled",cancelled)
                .put("monitorAvailable",latestObservation!=null).put("monitorFrameAvailable",latestFrameBase64!=null)
                .put("monitorFrameAt",latestFrameAt==null?JSONObject.NULL:latestFrameAt)
                .put("feederEnabled",false).put("llmModels",0)
                .put("termuxRequired",false).put("screenOwnership","disabled").put("screenActionsAllowed",true)
                .put("screenActionsRequireApproval",true).put("screenActionsExecuted",screenActionsExecutedLocked())
                .put("daemonEnabled",running);
    }

    private int screenActionsExecutedLocked() {
        int count=0;
        synchronized(lock) {
            for(int i=0;i<tasks.length();i++) {
                JSONObject task=tasks.optJSONObject(i);
                if(task==null) continue;
                JSONObject result=task.optJSONObject("result");
                if(result!=null) count+=result.optInt("screenActionsExecuted",0);
            }
        }
        return count;
    }

    private JSONArray recentTasks(int limit) throws Exception {
        JSONArray result=new JSONArray();
        synchronized(lock) {
            for(int i=tasks.length()-1;i>=0&&result.length()<limit;i--) {
                JSONObject t=tasks.optJSONObject(i);
                if(t!=null) result.put(new JSONObject(t.toString()));
            }
        }
        return result;
    }

    private JSONObject findTaskLocked(String id) {
        for(int i=0;i<tasks.length();i++) {
            JSONObject t=tasks.optJSONObject(i);
            if(t!=null&&id.equals(t.optString("id"))) return t;
        }
        return null;
    }

    private void trimTasksLocked() {
        for(int i=0;i<tasks.length()&&tasks.length()>=MAX_TASKS;) {
            JSONObject t=tasks.optJSONObject(i);
            String state=t==null?"":t.optString("status");
            if(Arrays.asList("succeeded","failed","cancelled").contains(state)) tasks.remove(i);
            else i++;
        }
    }

    private void addEvent(String event,JSONObject data) throws Exception {
        synchronized(lock) {
            events.put(new JSONObject().put("at",java.time.Instant.now().toString()).put("event",event)
                    .put("data",data==null?new JSONObject():data));
            while(events.length()>MAX_EVENTS) events.remove(0);
            persistLocked();
        }
    }

    private void loadStateLocked() {
        if(!stateFile.isFile()) return;
        try(FileInputStream in=new FileInputStream(stateFile)) {
            ByteArrayOutputStream out=new ByteArrayOutputStream(); byte[] b=new byte[8192]; int n;
            while((n=in.read(b))>0 && out.size()<2*1024*1024) out.write(b,0,n);
            JSONObject saved=new JSONObject(new String(out.toByteArray(),StandardCharsets.UTF_8));
            JSONArray old=saved.optJSONArray("tasks");
            if(old!=null) for(int i=0;i<old.length();i++) {
                JSONObject t=old.optJSONObject(i); if(t==null) continue;
                if("running".equals(t.optString("status"))) {
                    if("tap".equals(t.optString("kind")) && t.optBoolean("dispatchStarted")) {
                        t.put("status","failed").put("error","execution_interrupted_outcome_unknown")
                                .put("result",new JSONObject().put("outcome","unknown")
                                        .put("errorCode","execution_interrupted_outcome_unknown")
                                        .put("screenActionsExecuted",0).put("screenOwnershipRequested",false));
                    } else {
                        t.put("status","queued");
                    }
                }
                tasks.put(t);
            }
            JSONArray oldEvents=saved.optJSONArray("events");
            if(oldEvents!=null) for(int i=Math.max(0,oldEvents.length()-MAX_EVENTS);i<oldEvents.length();i++) {
                JSONObject e=oldEvents.optJSONObject(i); if(e!=null) events.put(e);
            }
        } catch(Exception e) {
            Log.e(TAG,"State file unreadable; preserving damaged copy",e);
            stateFile.renameTo(new File(root,"state-unreadable-"+System.currentTimeMillis()+".json"));
        }
    }

    private void persistLocked() {
        try {
            JSONObject saved=new JSONObject().put("schema",1).put("version",VERSION).put("tasks",tasks).put("events",events);
            writeAtomic(stateFile,saved.toString());
        } catch(Exception e) { Log.e(TAG,"State persist failed",e); }
    }

    private static void writeAtomic(File target,String value) throws Exception {
        File parent=target.getParentFile();
        if(parent!=null&&!parent.exists()&&!parent.mkdirs()) throw new IOException("mkdir_failed");
        File tmp=new File(parent,target.getName()+".tmp");
        try(FileOutputStream out=new FileOutputStream(tmp,false)) {
            out.write(value.getBytes(StandardCharsets.UTF_8)); out.getFD().sync();
        }
        if(!tmp.renameTo(target)) {
            if(target.exists()&&!target.delete()) throw new IOException("replace_failed");
            if(!tmp.renameTo(target)) throw new IOException("rename_failed");
        }
    }

    private static void persistMonitorSafe(File file,JSONObject observation) {
        try { writeAtomic(file,observation.toString()); } catch(Exception ignored) {}
    }
    private void persistMonitor(JSONObject observation) { persistMonitorSafe(monitorFile,observation); }

    private static Response ok(JSONObject body) throws Exception { return new Response(200,body.put("ok",true)); }
    private static Response error(int status,String text) throws Exception { return new Response(status,err(text)); }
    private static JSONObject err(String text) throws Exception { return new JSONObject().put("ok",false).put("error",text); }

    private static void write(Socket socket,int status,JSONObject body) throws Exception { writeResponse(socket.getOutputStream(),status,body); }
    private static void writeResponse(OutputStream out,int status,JSONObject body) throws Exception {
        byte[] data=body.toString().getBytes(StandardCharsets.UTF_8);
        String reason=status==200?"OK":status==400?"Bad Request":status==403?"Forbidden":status==404?"Not Found":
                status==409?"Conflict":status==423?"Locked":status==507?"Insufficient Storage":
                status==502?"Bad Gateway":status==503?"Service Unavailable":"Error";
        String headers="HTTP/1.1 "+status+" "+reason+"\r\nContent-Type: application/json; charset=utf-8\r\n"
                +"Content-Length: "+data.length+"\r\nCache-Control: no-store\r\nConnection: close\r\n"
                +"X-Content-Type-Options: nosniff\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.US_ASCII)); out.write(data); out.flush();
    }

    private static String line(InputStream in,int max) throws Exception {
        ByteArrayOutputStream out=new ByteArrayOutputStream(); int c;
        while((c=in.read())!=-1) {
            if(c=='\n') break;
            if(c!='\r') out.write(c);
            if(out.size()>max) throw new IOException("header_too_large");
        }
        if(c==-1&&out.size()==0) return null;
        return new String(out.toByteArray(),StandardCharsets.US_ASCII);
    }

    private static byte[] exact(InputStream in,int length) throws Exception {
        byte[] b=new byte[length]; int p=0;
        while(p<length) { int n=in.read(b,p,length-p); if(n<0) return null; p+=n; }
        return b;
    }

    private static int queryInt(String path,String key,int fallback,int min,int max) {
        int q=path.indexOf('?'); if(q<0) return fallback;
        for(String item:path.substring(q+1).split("&")) {
            String[] kv=item.split("=",2);
            if(kv.length==2&&key.equals(kv[0])) try {
                return Math.max(min,Math.min(max,Integer.parseInt(kv[1])));
            } catch(Exception ignored) { return fallback; }
        }
        return fallback;
    }

    private static JSONArray cloneArray(JSONArray input) {
        try { return new JSONArray(input.toString()); } catch(Exception e) { return new JSONArray(); }
    }

    private static String classifyError(Exception e) {
        String m=e.getMessage();
        if(m==null||m.isEmpty()) return e.getClass().getSimpleName();
        if(m.length()>180) return m.substring(0,180);
        return m;
    }

    private static void sleep(long millis) {
        try { Thread.sleep(millis); } catch(InterruptedException e) { Thread.currentThread().interrupt(); }
    }
}
