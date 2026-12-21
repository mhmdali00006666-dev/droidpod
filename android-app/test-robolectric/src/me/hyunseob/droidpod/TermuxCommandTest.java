package me.hyunseob.droidpod;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Bundle;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;

/** Verifies DroidPod uses Termux's documented, explicit RUN_COMMAND contract. */
@RunWith(RobolectricTestRunner.class)
public class TermuxCommandTest {
    @Test
    public void interpretsTermuxResultStatusCodesCorrectly() {
        Bundle success = new Bundle();
        success.putInt("err", android.app.Activity.RESULT_OK);
        success.putInt("exitCode", 7);
        assertFalse(TermuxCommand.hasTermuxError(success));

        Bundle rejected = new Bundle();
        rejected.putInt("err", android.app.Activity.RESULT_CANCELED);
        rejected.putString("errmsg", "allow-external-apps is disabled");
        assertTrue(TermuxCommand.hasTermuxError(rejected));

        assertTrue(TermuxCommand.hasTermuxError(new Bundle()));
        assertTrue(TermuxCommand.hasTermuxError(null));
    }

    @Test
    public void buildsExplicitBackgroundBashCommand() {
        Intent callback = new Intent(TestApp.app(), TermuxResultReceiver.class)
                .setAction(TermuxCommand.RESULT_ACTION);
        PendingIntent pending = PendingIntent.getBroadcast(
                TestApp.app(), 99, callback, PendingIntent.FLAG_UPDATE_CURRENT);
        Intent run = TermuxCommand.buildIntent(
                "printf 'hello\\n'", "/data/data/com.termux/files/home", "input", pending);

        assertEquals(TermuxCommand.ACTION, run.getAction());
        assertEquals(TermuxCommand.PACKAGE, run.getComponent().getPackageName());
        assertEquals(TermuxCommand.SERVICE, run.getComponent().getClassName());
        assertEquals(TermuxCommand.BASH, run.getStringExtra(TermuxCommand.PATH));
        assertArrayEquals(new String[] {"-lc", "printf 'hello\\n'"},
                run.getStringArrayExtra(TermuxCommand.ARGS));
        assertEquals("app-shell", run.getStringExtra(TermuxCommand.RUNNER));
        assertTrue(run.getBooleanExtra(TermuxCommand.BACKGROUND, false));
        assertEquals("/data/data/com.termux/files/home", run.getStringExtra(TermuxCommand.WORKDIR));
        assertEquals("input", run.getStringExtra(TermuxCommand.STDIN));
        assertEquals("DroidPod MCP", run.getStringExtra(TermuxCommand.LABEL));
        assertSame(pending, run.getParcelableExtra(TermuxCommand.CALLBACK));
    }
}
