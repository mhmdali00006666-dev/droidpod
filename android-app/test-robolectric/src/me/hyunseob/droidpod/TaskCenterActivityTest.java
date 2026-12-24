package me.hyunseob.droidpod;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.net.Uri;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;

@RunWith(RobolectricTestRunner.class)
public class TaskCenterActivityTest {
    @Test public void managerAndWallUseOnlyLoopbackCompanion() {
        assertEquals("http://127.0.0.1:8789/", TaskCenterActivity.pageUrl(TaskCenterActivity.PAGE_MANAGER));
        assertEquals("http://127.0.0.1:8789/viewer", TaskCenterActivity.pageUrl(TaskCenterActivity.PAGE_WALL));
        assertTrue(TaskCenterActivity.isLocalTaskCenterUri(Uri.parse("http://127.0.0.1:8789/api/health")));
        assertFalse(TaskCenterActivity.isLocalTaskCenterUri(Uri.parse("http://127.0.0.1:8790/api/health")));
        assertFalse(TaskCenterActivity.isLocalTaskCenterUri(Uri.parse("http://127.0.0.1.evil:8789/")));
        assertFalse(TaskCenterActivity.isLocalTaskCenterUri(Uri.parse("https://127.0.0.1:8789/")));
        assertFalse(TaskCenterActivity.isLocalTaskCenterUri(Uri.parse("http://user@127.0.0.1:8789/")));
    }

    @Test public void externalSessionLinksMustUseHttps() {
        assertTrue(TaskCenterActivity.isSafeExternalWebUri(Uri.parse("https://session.example.test")));
        assertFalse(TaskCenterActivity.isSafeExternalWebUri(Uri.parse("http://session.example.test")));
        assertFalse(TaskCenterActivity.isSafeExternalWebUri(Uri.parse("file:///data/local/tmp/page.html")));
        assertFalse(TaskCenterActivity.isSafeExternalWebUri(Uri.parse("javascript:alert(1)")));
        assertFalse(TaskCenterActivity.isSafeExternalWebUri(Uri.parse("https://user@session.example.test")));
    }

    @Test public void activityStartsOnRequestedPageAndDisablesFileAccess() {
        TaskCenterActivity activity = Robolectric.buildActivity(TaskCenterActivity.class,
                new android.content.Intent().putExtra(TaskCenterActivity.EXTRA_PAGE, TaskCenterActivity.PAGE_WALL))
                .setup().get();
        assertEquals(TaskCenterActivity.PAGE_WALL, activity.currentPageForTest());
        assertFalse(activity.webViewForTest().getSettings().getAllowFileAccess());
        assertFalse(activity.webViewForTest().getSettings().getAllowContentAccess());
        assertTrue(activity.webViewForTest().getSettings().getJavaScriptEnabled());
        activity.finish();
    }
}
