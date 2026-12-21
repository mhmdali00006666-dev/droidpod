package me.hyunseob.droidpod;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertSame;

import android.app.PendingIntent;
import android.content.Intent;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;

/** Verifies DroidPod uses Termux's documented, explicit RUN_COMMAND contract. */
@RunWith(RobolectricTestRunner.class)
public class TermuxCommandTest {
    @Test
    public void buildsExplicitBackgroundBashCommand() {
        Intent callback = new Intent(TestApp.app(), TermuxResultReceiver.class)
                .setAction(TermuxCommand.RESULT_ACTION);
        PendingIntent pending = PendingIntent.getBroadcast(
                TestApp.app(), 99, callback, PendingIntent.FLAG_UPDATE_CURRENT);
        Intent run = TermuxCommand.buildRunIntent(
                TestApp.app(), "printf 'hello\\n'", "/data/data/com.termux/files/home", "input", pending);

        assertEquals(TermuxCommand.RUN_ACTION, run.getAction());
        assertEquals(TermuxCommand.TERMUX_PACKAGE, run.getComponent().getPackageName());
        assertEquals(TermuxCommand.RUN_SERVICE, run.getComponent().getClassName());
        assertEquals(TermuxCommand.BASH_PATH, run.getStringExtra(TermuxCommand.EXTRA_COMMAND_PATH));
        assertArrayEquals(new String[] {"-lc", "printf 'hello\\n'"},
                run.getStringArrayExtra(TermuxCommand.EXTRA_ARGUMENTS));
        assertEquals("app-shell", run.getStringExtra(TermuxCommand.EXTRA_RUNNER));
        assertEquals("/data/data/com.termux/files/home", run.getStringExtra(TermuxCommand.EXTRA_WORKDIR));
        assertEquals("input", run.getStringExtra(TermuxCommand.EXTRA_STDIN));
        assertEquals("DroidPod MCP", run.getStringExtra(TermuxCommand.EXTRA_COMMAND_LABEL));
        assertSame(pending, run.getParcelableExtra(TermuxCommand.EXTRA_PENDING_INTENT));
    }
}
