package me.hyunseob.droidpod;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.TypedValue;
import android.util.Log;
import android.view.Gravity;
import android.view.Surface;
import android.graphics.SurfaceTexture;
import android.view.TextureView;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * A passive preview tile. It is an accessibility overlay only:
 * - no input, no touch, no focus, no screen lease;
 * - hidden for private/own apps;
 * - suppressed while taking a screenshot to avoid capturing itself.
 */
final class AgentMonitorOverlay {
    static final String WINDOW_TITLE = "DroidPodMonitorOverlay";
    private final Context context;
    private final WindowManager windowManager;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final int bg = Color.rgb(13, 20, 31);
    private FrameLayout root;
    private ImageView image;
    private TextureView video;
    private Surface videoSurface;
    private TextView title, footer;
    private WindowManager.LayoutParams params;
    private volatile boolean attached;
    private volatile String lastAttachError = "";
    private boolean suppressed;
    private Bitmap currentBitmap;
    private boolean desiredVisible;
    private long fpsWindowStartedAt;
    private int fpsWindowFrames;
    private volatile int currentVideoFps;

    AgentMonitorOverlay(Context context) {
        this.context = context;
        this.windowManager = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
    }

    boolean isAttached() { return attached; }
    String lastAttachError() { return lastAttachError; }

    void update(String packageName, String summary, String base64, String capturedAt, boolean visible) {
        if (!visible) {
            main.post(() -> {
                desiredVisible = false;
                hideViewOnly();
                imageSafeClear();
            });
            return;
        }
        Bitmap decoded = AgentMonitorVideoService.isRunning() ? null : decode(base64);
        main.post(() -> {
            desiredVisible = true;
            if (suppressed) {
                if (decoded != null) decoded.recycle();
                return;
            }
            ensureAttached();
            if (!attached || root == null) {
                if (decoded != null) decoded.recycle();
                return;
            }
            title.setText("مراقبة مباشرة · " + shortPackage(packageName)
                    + (AgentMonitorVideoService.isRunning() ? " · " + currentVideoFps + "fps" : ""));
            footer.setText(summary == null || summary.isEmpty() ? "بانتظار بيانات الشاشة" : summary);
            boolean liveVideo = AgentMonitorVideoService.isRunning();
            video.setVisibility(liveVideo ? android.view.View.VISIBLE : android.view.View.GONE);
            image.setVisibility(liveVideo ? android.view.View.GONE : android.view.View.VISIBLE);
            if (liveVideo && videoSurface != null) AgentMonitorVideoService.attachSurface(videoSurface);
            if (decoded != null) {
                Bitmap old = currentBitmap;
                currentBitmap = decoded;
                image.setImageBitmap(decoded);
                if (old != null && old != decoded && !old.isRecycled()) old.recycle();
            }
        });
    }

    void suppressForScreenshot(boolean value) {
        if (AgentMonitorVideoService.isRunning()) return;
        final boolean[] wasAttached = new boolean[1];
        Runnable apply = () -> {
            suppressed = value;
            wasAttached[0] = attached;
            if (value) hideViewOnly();
            else if (desiredVisible && root != null && !attached) ensureAttached();
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            apply.run();
            return;
        }
        CountDownLatch latch = new CountDownLatch(1);
        main.post(() -> {
            apply.run();
            latch.countDown();
        });
        try {
            if (latch.await(300, TimeUnit.MILLISECONDS) && value && wasAttached[0]) {
                Thread.sleep(40);
            }
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    void setVideoActive(boolean enabled) {
        main.post(() -> {
            if (enabled) { fpsWindowStartedAt = 0L; fpsWindowFrames = 0; currentVideoFps = 0; }
            if (root == null) return;
            if (enabled && desiredVisible && !suppressed) ensureAttached();
            if (video != null) video.setVisibility(enabled ? android.view.View.VISIBLE : android.view.View.GONE);
            if (image != null) image.setVisibility(enabled ? android.view.View.GONE : android.view.View.VISIBLE);
            if (enabled && videoSurface != null) AgentMonitorVideoService.attachSurface(videoSurface);
            if (!enabled && videoSurface != null) AgentMonitorVideoService.detachSurface(videoSurface);
        });
    }

    void setVideoPaused(boolean paused) {
        main.post(() -> {
            if (video != null) video.setVisibility(paused ? android.view.View.GONE : android.view.View.VISIBLE);
            if (image != null) image.setVisibility(paused ? android.view.View.VISIBLE : android.view.View.GONE);
            if (paused && footer != null) footer.setText("بث الفيديو متوقف مؤقتاً لحماية الشاشة");
        });
    }

    int videoFps() { return currentVideoFps; }

    void hideNow() {
        main.post(() -> {
            desiredVisible = false;
            hideViewOnly();
        });
    }

    void destroy() {
        main.post(() -> {
            hideViewOnly();
            if (currentBitmap != null && !currentBitmap.isRecycled()) currentBitmap.recycle();
            currentBitmap = null;
            desiredVisible = false;
            root = null;
            if (videoSurface != null) {
                AgentMonitorVideoService.detachSurface(videoSurface);
                try { videoSurface.release(); } catch (Throwable ignored) {}
                videoSurface = null;
            }
            image = null;
            video = null;
            title = null;
            footer = null;
        });
    }

    private void ensureAttached() {
        if (attached || suppressed || windowManager == null) return;
        if (root == null) buildView();
        try {
            int w = dp(224), h = dp(154);
            params = new WindowManager.LayoutParams(
                    w, h,
                    WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                            | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                            | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                            | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                            | WindowManager.LayoutParams.FLAG_SECURE,
                    PixelFormat.TRANSLUCENT);
            params.gravity = Gravity.TOP | Gravity.END;
            params.x = dp(10);
            params.y = dp(112);
            params.setTitle(WINDOW_TITLE);
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                params.layoutInDisplayCutoutMode =
                        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            }
            windowManager.addView(root, params);
            attached = true;
            lastAttachError = "";
        } catch (Throwable error) {
            attached = false;
            lastAttachError = error.getClass().getSimpleName() + ": " + String.valueOf(error.getMessage());
            Log.w("DroidPod-AgentMonitor", "Preview overlay attach failed: " + lastAttachError, error);
        }
    }

    private void buildView() {
        root = new FrameLayout(context);
        GradientDrawable shell = new GradientDrawable();
        shell.setColor(0xE6101724);
        shell.setCornerRadius(dp(13));
        shell.setStroke(dp(1), 0xAA6AA6E8);
        root.setBackground(shell);
        root.setElevation(dp(8));

        LinearLayout column = new LinearLayout(context);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setPadding(dp(5), dp(5), dp(5), dp(5));

        title = new TextView(context);
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        title.setSingleLine(true);
        title.setGravity(Gravity.CENTER_VERTICAL);
        title.setPadding(dp(5), 0, dp(5), 0);
        column.addView(title, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(22)));

        video = new TextureView(context);
        video.setOpaque(false);
        video.setVisibility(android.view.View.GONE);
        video.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
            @Override public void onSurfaceTextureAvailable(SurfaceTexture texture, int width, int height) {
                texture.setDefaultBufferSize(AgentMonitorVideoService.VIDEO_WIDTH, AgentMonitorVideoService.VIDEO_HEIGHT);
                videoSurface = new Surface(texture);
                applyVideoTransform();
                if (AgentMonitorVideoService.isRunning()) AgentMonitorVideoService.attachSurface(videoSurface);
            }
            @Override public void onSurfaceTextureSizeChanged(SurfaceTexture texture, int width, int height) {
                applyVideoTransform();
            }
            @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture texture) {
                if (videoSurface != null) {
                    AgentMonitorVideoService.detachSurface(videoSurface);
                    try { videoSurface.release(); } catch (Throwable ignored) {}
                    videoSurface = null;
                }
                return true;
            }
            @Override public void onSurfaceTextureUpdated(SurfaceTexture texture) {
                long now = SystemClock.elapsedRealtime();
                if (fpsWindowStartedAt == 0L) fpsWindowStartedAt = now;
                fpsWindowFrames++;
                long elapsed = now - fpsWindowStartedAt;
                if (elapsed >= 1000L) {
                    currentVideoFps = Math.round(fpsWindowFrames * 1000f / Math.max(1L, elapsed));
                    fpsWindowFrames = 0;
                    fpsWindowStartedAt = now;
                    if (title != null && AgentMonitorVideoService.isRunning()) {
                        title.setText("مراقبة فيديو مباشرة · " + currentVideoFps + "fps");
                    }
                }
            }
        });
        column.addView(video, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(96)));

        image = new ImageView(context);
        image.setScaleType(ImageView.ScaleType.CENTER_CROP);
        GradientDrawable empty = new GradientDrawable();
        empty.setColor(0xFF202B3A);
        empty.setCornerRadius(dp(8));
        image.setBackground(empty);
        column.addView(image, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(96)));

        footer = new TextView(context);
        footer.setTextColor(0xFFCAD5E3);
        footer.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9);
        footer.setMaxLines(2);
        footer.setPadding(dp(5), dp(3), dp(5), 0);
        column.addView(footer, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(25)));

        root.addView(column, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));
    }

    private void applyVideoTransform() {
        if (video == null || video.getWidth() <= 0 || video.getHeight() <= 0) return;
        float sx = video.getWidth() / (float) AgentMonitorVideoService.VIDEO_WIDTH;
        float sy = video.getHeight() / (float) AgentMonitorVideoService.VIDEO_HEIGHT;
        float scale = Math.max(sx, sy);
        float dx = (video.getWidth() - AgentMonitorVideoService.VIDEO_WIDTH * scale) * 0.5f;
        float dy = (video.getHeight() - AgentMonitorVideoService.VIDEO_HEIGHT * scale) * 0.5f;
        Matrix matrix = new Matrix();
        matrix.setScale(scale, scale);
        matrix.postTranslate(dx, dy);
        video.setTransform(matrix);
    }

    private void hideViewOnly() {
        if (attached && root != null && windowManager != null) {
            try { windowManager.removeViewImmediate(root); } catch (Throwable error) {
                lastAttachError = "removeView: " + error.getClass().getSimpleName();
            }
        }
        attached = false;
    }

    private void imageSafeClear() {
        if (image != null) image.setImageDrawable(null);
        if (currentBitmap != null && !currentBitmap.isRecycled()) currentBitmap.recycle();
        currentBitmap = null;
    }

    private Bitmap decode(String base64) {
        if (base64 == null || base64.isEmpty() || base64.length() > 1400 * 1024) return null;
        try {
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inPreferredConfig = Bitmap.Config.RGB_565;
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private String shortPackage(String value) {
        if (value == null || value.isEmpty()) return "الهاتف";
        return value.length() > 24 ? value.substring(0, 24) : value;
    }

    private int dp(float value) {
        return (int) (value * context.getResources().getDisplayMetrics().density + 0.5f);
    }
}
