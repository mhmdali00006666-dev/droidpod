package me.hyunseob.droidpod;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import java.util.Iterator;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/** Adapter for Termux's documented RUN_COMMAND service. */
final class TermuxCommand {
    static final String PACKAGE="com.termux", ACTION="com.termux.RUN_COMMAND";
    static final String SERVICE="com.termux.app.RunCommandService", PERMISSION="com.termux.permission.RUN_COMMAND";
    static final String BASH="/data/data/com.termux/files/usr/bin/bash";
    static final String PATH="com.termux.RUN_COMMAND_PATH", ARGS="com.termux.RUN_COMMAND_ARGUMENTS";
    static final String STDIN="com.termux.RUN_COMMAND_STDIN", WORKDIR="com.termux.RUN_COMMAND_WORKDIR";
    static final String RUNNER="com.termux.RUN_COMMAND_RUNNER", BACKGROUND="com.termux.RUN_COMMAND_BACKGROUND", CALLBACK="com.termux.RUN_COMMAND_PENDING_INTENT";
    static final String LABEL="com.termux.RUN_COMMAND_COMMAND_LABEL";
    static final String RESULT_ACTION="me.hyunseob.droidpod.parallel.TERMUX_RESULT";
    private static final int MAX_OUT=16384;
    private static final ConcurrentHashMap<String, Pending> PENDING=new ConcurrentHashMap<>();
    private static final class Pending { final CountDownLatch latch=new CountDownLatch(1); volatile Bundle result; }

    static JSONObject dispatch(Context ctx, JSONObject p, long deadline) throws Exception {
        validateKeys(p);
        String command=p.optString("command","");
        if(command.trim().isEmpty() || command.length()>8192) throw BridgeException.notSent("invalid_args","command must be non-empty and at most 8192 characters.");
        String cwd=p.has("cwd")?p.optString("cwd",null):null, stdin=p.has("stdin")?p.optString("stdin",null):null;
        if(cwd!=null && (cwd.trim().isEmpty() || cwd.length()>2048)) throw BridgeException.notSent("invalid_args","cwd must be non-blank and at most 2048 characters.");
        if(stdin!=null && stdin.length()>16384) throw BridgeException.notSent("invalid_args","stdin exceeds 16384 characters.");
        long timeout=p.has("timeout_ms")?p.optLong("timeout_ms",-1):15000;
        if(timeout<1000 || timeout>40000 || (p.has("timeout_ms") && p.optDouble("timeout_ms")!=timeout)) throw BridgeException.notSent("invalid_args","timeout_ms must be an integer from 1000 to 40000.");
        if(ctx.getPackageManager().checkPermission(PERMISSION,ctx.getPackageName())!=PackageManager.PERMISSION_GRANTED) throw BridgeException.notSent("termux_permission_missing","Grant DroidPod the Termux RUN_COMMAND Android permission.");
        try { ctx.getPackageManager().getPackageInfo(PACKAGE,0); } catch(PackageManager.NameNotFoundException e) { throw BridgeException.notSent("termux_not_installed","Termux (com.termux) is not installed."); }
        long wait=Math.min(timeout,deadline-SystemClock.uptimeMillis()-500);
        if(wait<1000) throw BridgeException.notSent("deadline_exceeded","Not enough time remains to start the Termux command.");
        String id=UUID.randomUUID().toString(); Pending pending=new Pending(); PENDING.put(id,pending);
        Intent callback=new Intent(ctx,TermuxResultReceiver.class).setAction(RESULT_ACTION).setData(Uri.parse("droidpod-termux://result/"+id));
        int flags=PendingIntent.FLAG_CANCEL_CURRENT | (Build.VERSION.SDK_INT>=31?PendingIntent.FLAG_MUTABLE:0);
        PendingIntent result=PendingIntent.getBroadcast(ctx,id.hashCode(),callback,flags);
        try {
            Intent runIntent = buildIntent(command,cwd,stdin,result);
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(runIntent); else ctx.startService(runIntent);
        } catch(RuntimeException e) {
            PENDING.remove(id); result.cancel();
            throw BridgeException.notSent("termux_start_failed","Android refused to start Termux RUN_COMMAND: "+e.getClass().getSimpleName());
        }
        boolean received;
        try { received=pending.latch.await(wait,TimeUnit.MILLISECONDS); }
        catch(InterruptedException e) { Thread.currentThread().interrupt(); throw BridgeException.unknown("termux_wait_interrupted","Command was sent but waiting was interrupted; inspect Termux before retrying."); }
        finally { PENDING.remove(id); result.cancel(); }
        if(!received) throw BridgeException.unknown("termux_timeout","Termux may still be running this command. Inspect Termux before retrying.").put("command_may_still_be_running",true);
        Bundle b=pending.result;
        if (b == null) {
            throw BridgeException.unknown("termux_result_incomplete","Termux returned no result bundle; inspect Termux before retrying.");
        }
        if (hasTermuxError(b)) {
            String err=b.getString("errmsg","");
            throw BridgeException.unknown("termux_execution_unknown","Termux did not confirm successful execution; the command may have started. Inspect Termux before retrying. "+err);
        }
        if (!b.containsKey("exitCode")) {
            throw BridgeException.unknown("termux_result_incomplete","Termux returned no exit code; inspect Termux before retrying.");
        }
        String stdout=b.getString("stdout",""), stderr=b.getString("stderr","");
        return new JSONObject().put("outcome",BridgeException.SENT).put("exit_code",b.getInt("exitCode"))
          .put("stdout",clip(stdout)).put("stderr",clip(stderr))
          .put("stdout_original_length",b.getString("stdout_original_length",String.valueOf(stdout.length())))
          .put("stderr_original_length",b.getString("stderr_original_length",String.valueOf(stderr.length())));
    }

    // Termux uses Activity.RESULT_OK (-1), not zero, for a successful result.
    static boolean hasTermuxError(Bundle result) {
        // Absence of the status code cannot confirm that Termux delivered a clean result.
        return result == null || !result.containsKey("err")
                || result.getInt("err", Activity.RESULT_CANCELED) != Activity.RESULT_OK;
    }

    static Intent buildIntent(String command,String cwd,String stdin,PendingIntent result) {
        Intent i=new Intent(ACTION).setComponent(new ComponentName(PACKAGE,SERVICE));
        i.putExtra(PATH,BASH).putExtra(ARGS,new String[]{"-lc",command}).putExtra(RUNNER,"app-shell").putExtra(BACKGROUND,true).putExtra(LABEL,"DroidPod MCP").putExtra(CALLBACK,result);
        if(cwd!=null)i.putExtra(WORKDIR,cwd); if(stdin!=null)i.putExtra(STDIN,stdin); return i;
    }

    static void deliver(Intent intent) {
        if(intent==null || intent.getData()==null)return;
        String id=intent.getData().getLastPathSegment(); Pending p=PENDING.remove(id);
        if(p!=null){p.result=intent.getBundleExtra("result");p.latch.countDown();}
    }
    private static void validateKeys(JSONObject p) throws BridgeException {
        for(Iterator<String> it=p.keys();it.hasNext();) {
            String k=it.next();
            if(!"command".equals(k)&&!"cwd".equals(k)&&!"stdin".equals(k)&&!"timeout_ms".equals(k)&&!"_caller_id".equals(k))
                throw BridgeException.notSent("invalid_args","Unknown Termux argument: "+k+".");
        }
    }
    private static String clip(String s) { if(s==null)return ""; return s.length()<=MAX_OUT?s:s.substring(0,MAX_OUT)+"\n… (truncated by DroidPod)"; }
}
