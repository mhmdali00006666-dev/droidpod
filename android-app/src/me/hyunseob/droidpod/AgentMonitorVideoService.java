package me.hyunseob.droidpod;
import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.hardware.display.*;
import android.media.projection.*;
import android.os.*;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.*;
public final class AgentMonitorVideoService extends Service {
    private static final String TAG="DroidPod-MonitorVideo", CHANNEL="droidpod-monitor-video";
    private static final int NOTICE=4103;
    static final String EXTRA_CODE="monitor_result_code", EXTRA_DATA="monitor_result_data";
    static final int VIDEO_WIDTH=480, VIDEO_HEIGHT=1067;
    private static final Object LOCK=new Object();
    private static volatile AgentMonitorVideoService active;
    private static volatile Surface pendingSurface;
    private HandlerThread thread;
    private Handler worker;
    private MediaProjection projection;
    private VirtualDisplay display;
    private Surface output;
    private volatile boolean started, paused;
    private boolean tearingDown;

    static boolean isRunning(){ AgentMonitorVideoService s=active; return s!=null&&s.started&&!s.tearingDown; }
    static boolean isPaused(){ AgentMonitorVideoService s=active; return s==null||s.paused; }
    static void start(Context c,int code,Intent data){
        if(c==null||data==null)return;
        Intent i=new Intent(c,AgentMonitorVideoService.class).putExtra(EXTRA_CODE,code).putExtra(EXTRA_DATA,data);
        if(Build.VERSION.SDK_INT>=26)c.startForegroundService(i);else c.startService(i);
    }
    static void stop(Context c){ AgentMonitorVideoService s=active; if(s!=null)s.stopSelf();else if(c!=null)c.stopService(new Intent(c,AgentMonitorVideoService.class)); }
    static void attachSurface(Surface surface){
        AgentMonitorVideoService s;
        synchronized(LOCK){pendingSurface=surface;s=active;}
        if(s!=null&&s.worker!=null)s.worker.post(()->s.applySurface(surface));
    }
    static void detachSurface(Surface surface){
        AgentMonitorVideoService s;
        synchronized(LOCK){if(pendingSurface==surface)pendingSurface=null;s=active;}
        if(s!=null&&s.worker!=null)s.worker.post(()->{
            if(s.output==surface){s.output=null;if(s.display!=null)s.display.setSurface(null);}
        });
    }
    static void pauseOutput(){AgentMonitorVideoService s=active;if(s!=null&&s.worker!=null)s.worker.post(()->s.setPaused(true));}
    static void resumeOutput(){AgentMonitorVideoService s=active;if(s!=null&&s.worker!=null)s.worker.post(()->s.setPaused(false));}

    @Override public void onCreate(){
        super.onCreate();
        if(Build.VERSION.SDK_INT>=26){
            NotificationManager nm=getSystemService(NotificationManager.class);
            if(nm!=null)nm.createNotificationChannel(new NotificationChannel(CHANNEL,"مراقبة فيديو الشاشة",NotificationManager.IMPORTANCE_LOW));
        }
        thread=new HandlerThread("droidpod-monitor-video");thread.start();worker=new Handler(thread.getLooper());
    }
    @Override public int onStartCommand(Intent intent,int flags,int startId){
        if(intent==null){stopSelf(startId);return START_NOT_STICKY;}
        int code=intent.getIntExtra(EXTRA_CODE,0);
        Intent data=Build.VERSION.SDK_INT>=33?intent.getParcelableExtra(EXTRA_DATA,Intent.class):intent.getParcelableExtra(EXTRA_DATA);
        if(data==null){stopSelf(startId);return START_NOT_STICKY;}
        try{
            Intent open=new Intent(this,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK|Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi=PendingIntent.getActivity(this,NOTICE,open,PendingIntent.FLAG_IMMUTABLE|PendingIntent.FLAG_UPDATE_CURRENT);
            Notification.Builder nb=Build.VERSION.SDK_INT>=26?new Notification.Builder(this,CHANNEL):new Notification.Builder(this);
            Notification n=nb.setSmallIcon(R.drawable.ic_stat_droidpod).setContentTitle("مراقبة فيديو مباشرة")
                    .setContentText("بث الشاشة إلى نافذة المراقبة المصغّرة").setContentIntent(pi).setOngoing(true).build();
            if(Build.VERSION.SDK_INT>=29)startForeground(NOTICE,n,ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);else startForeground(NOTICE,n);
            MediaProjectionManager m=(MediaProjectionManager)getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            projection=m==null?null:m.getMediaProjection(code,data);
            if(projection==null){stopSelf(startId);return START_NOT_STICKY;}
            projection.registerCallback(new MediaProjection.Callback(){@Override public void onStop(){Log.i(TAG,"projection stopped");stopSelf();}},worker);
            synchronized(LOCK){active=this;started=true;paused=false;}
            PhoneAccessibilityService.setMonitorVideoActive(true);
            Surface s=pendingSurface;if(s!=null)worker.post(()->applySurface(s));
            Log.i(TAG,"continuous monitor video started");
            return START_NOT_STICKY;
        }catch(Throwable e){Log.e(TAG,"video start failed",e);stopSelf(startId);return START_NOT_STICKY;}
    }
    private void applySurface(Surface surface){
        if(!started||tearingDown||projection==null||surface==null||!surface.isValid())return;
        try{
            output=surface;if(paused)return;
            if(display==null){
                DisplayMetrics dm=new DisplayMetrics();
                WindowManager wm=(WindowManager)getSystemService(WINDOW_SERVICE);
                if(wm!=null&&wm.getDefaultDisplay()!=null)wm.getDefaultDisplay().getRealMetrics(dm);
                int dpi=dm.densityDpi>0?dm.densityDpi:getResources().getDisplayMetrics().densityDpi;
                display=projection.createVirtualDisplay("DroidPod Agent Monitor Video",VIDEO_WIDTH,VIDEO_HEIGHT,dpi,
                        DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,surface,null,worker);
                if(display==null)throw new IllegalStateException("VirtualDisplay unavailable");
            }else display.setSurface(surface);
        }catch(Throwable e){Log.e(TAG,"surface attach failed",e);paused=true;PhoneAccessibilityService.setMonitorVideoPaused(true);}
    }
    private void setPaused(boolean value){
        if(!started||tearingDown||paused==value)return;
        paused=value;
        try{if(display!=null)display.setSurface(value?null:output);PhoneAccessibilityService.setMonitorVideoPaused(value);}
        catch(Throwable e){Log.w(TAG,"video pause change failed",e);}
    }
    private void release(){
        if(tearingDown)return;tearingDown=true;started=false;
        try{if(display!=null)display.release();}catch(Throwable ignored){}
        display=null;
        try{if(projection!=null)projection.stop();}catch(Throwable ignored){}
        projection=null;output=null;
        synchronized(LOCK){if(active==this)active=null;}
        PhoneAccessibilityService.setMonitorVideoActive(false);
        try{stopForeground(STOP_FOREGROUND_REMOVE);}catch(Throwable ignored){}
        if(thread!=null)thread.quitSafely();thread=null;worker=null;
    }
    @Override public void onDestroy(){release();super.onDestroy();}
    @Override public IBinder onBind(Intent intent){return null;}
}
