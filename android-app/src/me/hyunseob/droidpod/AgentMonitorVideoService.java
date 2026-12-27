package me.hyunseob.droidpod;
import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.*;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.*;
import android.os.*;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;
import java.nio.ByteBuffer;

/** Continuous owner-authorized screen frames for the floating monitor. */
public final class AgentMonitorVideoService extends Service {
    private static final String TAG="DroidPod-MonitorVideo", CHANNEL="droidpod-monitor-video";
    private static final int NOTICE=4103;
    static final String EXTRA_CODE="monitor_result_code", EXTRA_DATA="monitor_result_data";
    static final int VIDEO_WIDTH=480, VIDEO_HEIGHT=1067;
    private static volatile AgentMonitorVideoService active;
    private HandlerThread thread;
    private Handler worker;
    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private volatile boolean started, paused, tearingDown;
    private volatile int fps, meanLuma, meanDiff;
    private volatile long frameCount;
    private long fpsWindowAt, lastFrameAt;
    private int fpsWindowFrames;
    private int[] previousSamples;
    private boolean notifiedFrameError;

    static boolean isRunning(){ AgentMonitorVideoService s=active; return s!=null&&s.started&&!s.tearingDown; }
    static boolean isPaused(){ AgentMonitorVideoService s=active; return s==null||s.paused; }
    static int fps(){ AgentMonitorVideoService s=active; return s==null?0:s.fps; }
    static int meanLuma(){ AgentMonitorVideoService s=active; return s==null?0:s.meanLuma; }
    static int meanDiff(){ AgentMonitorVideoService s=active; return s==null?0:s.meanDiff; }
    static long frameCount(){ AgentMonitorVideoService s=active; return s==null?0:s.frameCount; }
    static void start(Context c,int code,Intent data){
        if(c==null||data==null)return;
        Intent i=new Intent(c,AgentMonitorVideoService.class).putExtra(EXTRA_CODE,code).putExtra(EXTRA_DATA,data);
        if(Build.VERSION.SDK_INT>=26)c.startForegroundService(i);else c.startService(i);
    }
    static void stop(Context c){ AgentMonitorVideoService s=active; if(s!=null)s.stopSelf();else if(c!=null)c.stopService(new Intent(c,AgentMonitorVideoService.class)); }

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
            reader=ImageReader.newInstance(VIDEO_WIDTH,VIDEO_HEIGHT,PixelFormat.RGBA_8888,3);
            reader.setOnImageAvailableListener(this::consumeFrame,worker);
            DisplayMetrics dm=new DisplayMetrics();
            WindowManager wm=(WindowManager)getSystemService(WINDOW_SERVICE);
            if(wm!=null&&wm.getDefaultDisplay()!=null)wm.getDefaultDisplay().getRealMetrics(dm);
            int dpi=dm.densityDpi>0?dm.densityDpi:getResources().getDisplayMetrics().densityDpi;
            display=projection.createVirtualDisplay("DroidPod Agent Monitor Video",VIDEO_WIDTH,VIDEO_HEIGHT,dpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,reader.getSurface(),null,worker);
            if(display==null)throw new IllegalStateException("VirtualDisplay unavailable");
            active=this;started=true;paused=false;
            PhoneAccessibilityService.setMonitorVideoActive(true);
            Log.i(TAG,"ImageReader video started at "+VIDEO_WIDTH+"x"+VIDEO_HEIGHT);
            return START_NOT_STICKY;
        }catch(Throwable e){Log.e(TAG,"video start failed",e);stopSelf(startId);return START_NOT_STICKY;}
    }

    private void consumeFrame(ImageReader source){
        Image image=null; Bitmap bitmap=null;
        try{
            if(tearingDown)return;
            image=source.acquireLatestImage(); if(image==null)return;
            if(!started||paused)return; // Always drain ImageReader while paused.
            long now=SystemClock.elapsedRealtime();
            if(now-lastFrameAt<40L)return; // up to 25 actual frames per second
            int w=image.getWidth(),h=image.getHeight();
            Image.Plane[] planes=image.getPlanes();
            if(planes==null||planes.length==0)throw new IllegalStateException("projection frame has no plane");
            Image.Plane plane=planes[0]; ByteBuffer buffer=plane.getBuffer();
            int ps=plane.getPixelStride(),rs=plane.getRowStride(),base=buffer.position();
            if(ps<4||rs<ps*w||w<=0||h<=0)throw new IllegalStateException("projection frame has invalid stride");
            int[] pixels=new int[w*h]; long lum=0; int sampleEvery=Math.max(1,pixels.length/1024);
            int[] samplesNow=new int[1024]; int sampleN=0;
            for(int y=0,idx=0;y<h;y++){
                int row=base+y*rs;
                for(int x=0;x<w;x++,idx++){
                    int off=row+x*ps;
                    int r=buffer.get(off)&255, g=buffer.get(off+1)&255, b=buffer.get(off+2)&255, a=buffer.get(off+3)&255;
                    pixels[idx]=(a<<24)|(r<<16)|(g<<8)|b;
                    if(idx%sampleEvery==0&&sampleN<samplesNow.length){
                        int y8=(r*77+g*150+b*29)>>8; lum+=y8; samplesNow[sampleN++]=y8;
                    }
                }
            }
            bitmap=Bitmap.createBitmap(w,h,Bitmap.Config.ARGB_8888);
            bitmap.setPixels(pixels,0,w,0,0,w,h);
            meanLuma=sampleN==0?0:(int)(lum/sampleN);
            int diff=0;
            if(previousSamples!=null&&previousSamples.length==sampleN){
                for(int i=0;i<sampleN;i++)diff+=Math.abs(samplesNow[i]-previousSamples[i]);
                meanDiff=sampleN==0?0:diff/sampleN;
            }
            previousSamples=samplesNow;
            frameCount++; fpsWindowFrames++;
            if(fpsWindowAt==0L)fpsWindowAt=now;
            long elapsed=now-fpsWindowAt;
            if(elapsed>=1000L){fps=(int)Math.round(fpsWindowFrames*1000.0/elapsed);fpsWindowFrames=0;fpsWindowAt=now;}
            lastFrameAt=now; notifiedFrameError=false;
            PhoneAccessibilityService.setMonitorVideoFrame(bitmap);
            bitmap=null; // overlay takes ownership
            if(frameCount==1||meanLuma<3)Log.i(TAG,"frame="+frameCount+" fps="+fps+" luma="+meanLuma+" diff="+meanDiff);
        }catch(Throwable e){
            if(!notifiedFrameError){notifiedFrameError=true;Log.e(TAG,"frame read/render failed",e);}
        }finally{
            if(image!=null)image.close();
            if(bitmap!=null&&!bitmap.isRecycled())bitmap.recycle();
        }
    }

    private void setPaused(boolean value){
        if(!started||tearingDown||paused==value)return;
        paused=value;
        try{
            if(display!=null)display.setSurface(value?null:(reader==null?null:reader.getSurface()));
            PhoneAccessibilityService.setMonitorVideoPaused(value);
        }catch(Throwable e){Log.w(TAG,"video pause change failed",e);}
    }
    static void pauseOutput(){AgentMonitorVideoService s=active;if(s!=null&&s.worker!=null)s.worker.post(()->s.setPaused(true));}
    static void resumeOutput(){AgentMonitorVideoService s=active;if(s!=null&&s.worker!=null)s.worker.post(()->s.setPaused(false));}

    private void release(){
        if(tearingDown)return;tearingDown=true;started=false;
        try{if(display!=null)display.release();}catch(Throwable ignored){}
        display=null;
        try{if(reader!=null)reader.close();}catch(Throwable ignored){}
        reader=null;
        try{if(projection!=null)projection.stop();}catch(Throwable ignored){}
        projection=null;
        if(active==this)active=null;
        PhoneAccessibilityService.setMonitorVideoActive(false);
        try{stopForeground(STOP_FOREGROUND_REMOVE);}catch(Throwable ignored){}
        if(thread!=null)thread.quitSafely();thread=null;worker=null;
    }
    @Override public void onDestroy(){release();super.onDestroy();}
    @Override public IBinder onBind(Intent intent){return null;}
}
