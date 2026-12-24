package me.hyunseob.droidpod;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.ByteArrayInputStream;
import org.json.JSONObject;

/** A loopback-only WebView entry point for the Task Center companion. */
public final class TaskCenterActivity extends Activity {
    static final String EXTRA_PAGE = "task_center_page";
    static final String PAGE_MANAGER = "manager";
    static final String PAGE_WALL = "wall";
    static final String BASE_URL = "http://127.0.0.1:8789";
    private static final int BG = Color.rgb(16, 21, 31);
    private static final int SURFACE = Color.rgb(28, 35, 48);
    private static final int TEXT = Color.rgb(241, 243, 245);
    private static final int MUTED = Color.rgb(168, 179, 194);
    private static final int ACCENT = Color.rgb(63, 185, 80);

    private final Handler handler = new Handler(Looper.getMainLooper());
    private WebView webView;
    private LinearLayout offlinePanel;
    private TextView offlineTitle;
    private TextView offlineDescription;
    private Button startButton;
    private Button retryButton;
    private Button managerTab;
    private Button wallTab;
    private String currentPage = PAGE_MANAGER;
    private boolean starting;

    static String pageUrl(String page) {
        return BASE_URL + (PAGE_WALL.equals(page) ? "/viewer" : "/");
    }

    static boolean isLocalTaskCenterUri(Uri uri) {
        return uri != null && "http".equalsIgnoreCase(uri.getScheme())
                && "127.0.0.1".equals(uri.getHost()) && uri.getPort() == 8789
                && uri.getEncodedUserInfo() == null;
    }

    static boolean isSafeExternalWebUri(Uri uri) {
        return uri != null && "https".equalsIgnoreCase(uri.getScheme())
                && uri.getHost() != null && !uri.getHost().isEmpty()
                && uri.getEncodedUserInfo() == null;
    }

    @Override protected void onCreate(android.os.Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);
        getWindow().setFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE,
                android.view.WindowManager.LayoutParams.FLAG_SECURE);
        currentPage = normalizePage(getIntent() == null ? null : getIntent().getStringExtra(EXTRA_PAGE));
        buildUi();
        loadCurrentPage();
    }

    @Override protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String requested = normalizePage(intent == null ? null : intent.getStringExtra(EXTRA_PAGE));
        if (!requested.equals(currentPage)) {
            currentPage = requested;
            updateTabs();
            loadCurrentPage();
        }
    }

    private static String normalizePage(String page) {
        return PAGE_WALL.equals(page) ? PAGE_WALL : PAGE_MANAGER;
    }

    private void buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        LinearLayout top = new LinearLayout(this);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setPadding(dp(14), dp(8), dp(14), dp(8));
        TextView back = new TextView(this);
        back.setText("‹");
        back.setTextColor(TEXT);
        back.setTextSize(30);
        back.setGravity(Gravity.CENTER);
        back.setContentDescription(getString(R.string.task_center_back));
        top.addView(back, new LinearLayout.LayoutParams(dp(44), dp(48)));
        back.setOnClickListener(v -> finish());
        TextView title = new TextView(this);
        title.setText(getString(R.string.task_center_activity_title));
        title.setTextColor(TEXT);
        title.setTextSize(18);
        title.setTypeface(android.graphics.Typeface.DEFAULT, android.graphics.Typeface.BOLD);
        top.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        root.addView(top);

        LinearLayout tabs = new LinearLayout(this);
        tabs.setPadding(dp(12), dp(4), dp(12), dp(10));
        tabs.setOrientation(LinearLayout.HORIZONTAL);
        managerTab = tabButton(getString(R.string.task_center_tab_manager));
        wallTab = tabButton(getString(R.string.task_center_tab_wall));
        tabs.addView(managerTab, new LinearLayout.LayoutParams(0, dp(44), 1f));
        LinearLayout.LayoutParams wallLp = new LinearLayout.LayoutParams(0, dp(44), 1f);
        wallLp.leftMargin = dp(8);
        tabs.addView(wallTab, wallLp);
        managerTab.setOnClickListener(v -> selectPage(PAGE_MANAGER));
        wallTab.setOnClickListener(v -> selectPage(PAGE_WALL));
        root.addView(tabs);

        FrameLayout content = new FrameLayout(this);
        webView = new WebView(this);
        webView.setBackgroundColor(BG);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, false);
        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return routeNavigation(request.getUrl());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return routeNavigation(Uri.parse(url));
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return isLocalTaskCenterUri(request.getUrl()) ? null : blockedResponse();
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (isLocalTaskCenterUri(Uri.parse(url))) {
                    offlinePanel.setVisibility(View.GONE);
                    setBusy(false);
                }
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) showOffline();
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onJsAlert(WebView view, String url, String message,
                    android.webkit.JsResult result) {
                if (!isLocalTaskCenterUri(Uri.parse(url))) {
                    result.cancel();
                    return true;
                }
                new AlertDialog.Builder(TaskCenterActivity.this).setMessage(message)
                        .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
            @Override public boolean onJsConfirm(WebView view, String url, String message,
                    android.webkit.JsResult result) {
                if (!isLocalTaskCenterUri(Uri.parse(url))) {
                    result.cancel();
                    return true;
                }
                new AlertDialog.Builder(TaskCenterActivity.this).setMessage(message)
                        .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                        .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
        });
        content.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        offlinePanel = new LinearLayout(this);
        offlinePanel.setOrientation(LinearLayout.VERTICAL);
        offlinePanel.setGravity(Gravity.CENTER);
        offlinePanel.setPadding(dp(28), dp(24), dp(28), dp(24));
        offlinePanel.setBackgroundColor(BG);
        offlineTitle = new TextView(this);
        offlineTitle.setText(getString(R.string.task_center_service_offline));
        offlineTitle.setTextColor(TEXT);
        offlineTitle.setTextSize(18);
        offlineTitle.setGravity(Gravity.CENTER);
        offlineTitle.setTypeface(android.graphics.Typeface.DEFAULT, android.graphics.Typeface.BOLD);
        offlinePanel.addView(offlineTitle);
        offlineDescription = new TextView(this);
        offlineDescription.setText(getString(R.string.task_center_service_offline_desc));
        offlineDescription.setTextColor(MUTED);
        offlineDescription.setTextSize(14);
        offlineDescription.setGravity(Gravity.CENTER);
        offlineDescription.setPadding(0, dp(10), 0, dp(16));
        offlinePanel.addView(offlineDescription);
        startButton = actionButton(getString(R.string.task_center_start_service), true);
        startButton.setOnClickListener(v -> startLocalService());
        offlinePanel.addView(startButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(48)));
        retryButton = actionButton(getString(R.string.task_center_retry), false);
        retryButton.setOnClickListener(v -> loadCurrentPage());
        offlinePanel.addView(retryButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(48)));
        content.addView(offlinePanel, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        offlinePanel.setVisibility(View.GONE);

        root.addView(content, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(root);
        updateTabs();
    }

    private boolean routeNavigation(Uri uri) {
        if (isLocalTaskCenterUri(uri)) return false;
        if (isSafeExternalWebUri(uri)) {
            try {
                startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW, uri));
            } catch (RuntimeException ignored) {
                // Keep the local dashboard open if no browser can handle the link.
            }
        }
        return true;
    }

    private static WebResourceResponse blockedResponse() {
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked",
                java.util.Collections.singletonMap("Cache-Control", "no-store"),
                new ByteArrayInputStream(new byte[0]));
    }

    private void selectPage(String page) {
        String normalized = normalizePage(page);
        if (normalized.equals(currentPage)) return;
        currentPage = normalized;
        updateTabs();
        loadCurrentPage();
    }

    private void updateTabs() {
        if (managerTab == null || wallTab == null) return;
        styleTab(managerTab, PAGE_MANAGER.equals(currentPage));
        styleTab(wallTab, PAGE_WALL.equals(currentPage));
    }

    private void loadCurrentPage() {
        if (webView == null) return;
        offlinePanel.setVisibility(View.GONE);
        setBusy(true);
        webView.loadUrl(pageUrl(currentPage));
    }

    private void showOffline() {
        if (offlinePanel == null) return;
        setBusy(false);
        offlinePanel.setVisibility(View.VISIBLE);
        startButton.setEnabled(!starting);
        retryButton.setEnabled(!starting);
    }

    private void setBusy(boolean busy) {
        if (startButton != null && !starting) startButton.setEnabled(!busy);
        if (retryButton != null) retryButton.setEnabled(!busy);
    }
    private void startLocalService() {
        if (starting) return;
        starting = true;
        startButton.setEnabled(false);
        retryButton.setEnabled(false);
        offlineTitle.setText(getString(R.string.task_center_starting));
        offlineDescription.setText(getString(R.string.task_center_service_offline_desc));
        new Thread(() -> {
            boolean success;
            try {
                JSONObject request = new JSONObject()
                        .put("command", "$HOME/droidpod-task-center/bin/start.sh")
                        .put("timeout_ms", 15000);
                JSONObject result = TermuxCommand.dispatch(
                        getApplicationContext(), request, SystemClock.uptimeMillis() + 18000L);
                success = result.optInt("exit_code", -1) == 0;
            } catch (Exception ignored) {
                success = false;
            }
            final boolean started = success;
            runOnUiThread(() -> {
                starting = false;
                if (isFinishing()) return;
                if (started) {
                    offlineTitle.setText(getString(R.string.task_center_starting));
                    offlineDescription.setText(getString(R.string.task_center_service_offline_desc));
                    handler.postDelayed(this::loadCurrentPage, 700);
                } else {
                    offlineTitle.setText(getString(R.string.task_center_service_offline));
                    offlineDescription.setText(getString(R.string.task_center_start_failed));
                    startButton.setEnabled(true);
                    retryButton.setEnabled(true);
                }
            });
        }, "droidpod-task-center-start").start();
    }

    private Button tabButton(String label) {
        Button b = new Button(this);
        b.setAllCaps(false);
        b.setText(label);
        b.setTextSize(13);
        return b;
    }

    private Button actionButton(String label, boolean primary) {
        Button b = new Button(this);
        b.setAllCaps(false);
        b.setText(label);
        b.setTextSize(14);
        b.setTextColor(TEXT);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(10));
        bg.setColor(primary ? ACCENT : SURFACE);
        b.setBackground(bg);
        return b;
    }

    private void styleTab(Button button, boolean selected) {
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(10));
        bg.setColor(selected ? ACCENT : SURFACE);
        button.setBackground(bg);
        button.setTextColor(TEXT);
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    @Override public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override protected void onDestroy() {
        if (webView != null) {
            webView.stopLoading();
            webView.setWebChromeClient(null);
            webView.setWebViewClient(null);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    String currentPageForTest() { return currentPage; }
    WebView webViewForTest() { return webView; }
}
