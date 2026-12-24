package me.hyunseob.droidpod;

import static org.junit.Assert.assertEquals;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;

/** The parallel install must not share the original app's identity or loopback listeners. */
@RunWith(RobolectricTestRunner.class)
public class ParallelInstanceIsolationTest {
    @Test
    public void usesItsOwnPackageAndLoopbackPorts() {
        assertEquals("me.hyunseob.droidpod.parallel", TestApp.app().getPackageName());
        assertEquals(TestApp.app().getPackageName(), BridgeService.PACKAGE);
        assertEquals(28787, BridgeService.LOCAL_RPC_PORT);
        assertEquals(28788, BridgeService.LOCAL_CONTROL_PORT);
        org.junit.Assert.assertTrue(BridgeService.isDroidPodPackage("me.hyunseob.droidpod"));
        org.junit.Assert.assertTrue(BridgeService.isDroidPodPackage("me.hyunseob.droidpod.parallel"));
        org.junit.Assert.assertFalse(BridgeService.isDroidPodPackage("com.whatsapp"));
    }
}
