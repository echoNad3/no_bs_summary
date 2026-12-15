package dev.echonad3.nobssummary;

import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.widget.TextView;

import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.WindowCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    private static final String SHARE_URL =
            "https://no-bs-summary.echonad3.workers.dev/share";
    private volatile boolean keepLaunchSplash = true;
    private String pendingShare;
    private View loadError;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen launchSplash = SplashScreen.installSplashScreen(this);
        registerPlugin(AppUpdaterPlugin.class);
        registerPlugin(LaunchScreenPlugin.class);
        super.onCreate(savedInstanceState);

        // A failed WebView load must never leave the startup screen stuck.
        long splashDeadline = SystemClock.elapsedRealtime() + 8000;
        launchSplash.setKeepOnScreenCondition(() ->
                keepLaunchSplash && SystemClock.elapsedRealtime() < splashDeadline);
        launchSplash.setOnExitAnimationListener(splashScreenView -> splashScreenView.remove());

        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);

        WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView())
                .setAppearanceLightStatusBars(false);
        WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView())
                .setAppearanceLightNavigationBars(false);

        // BridgeActivity.load already calls onNewIntent for the initial launch.
        if (getBridge() == null) {
            hideLaunchSplash();
            return;
        }
        getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request.isForMainFrame()) showLoadError(request.getUrl(), R.string.connection_help);
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse error) {
                super.onReceivedHttpError(view, request, error);
                if (request.isForMainFrame()) showLoadError(request.getUrl(), R.string.server_help);
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openSharedVideo(intent);
    }

    void hideLaunchSplash() {
        // A late ready signal from the outgoing home page must not cancel a share.
        if (pendingShare != null) {
            String url = getBridge().getWebView().getUrl();
            if (url == null || !url.startsWith(SHARE_URL)) return;
        }
        keepLaunchSplash = false;
        pendingShare = null;
    }

    private void showLoadError(Uri failed, int help) {
        // Ignore an interrupted home navigation when Android has already sent a share.
        if (pendingShare != null && !failed.buildUpon().fragment(null).build()
                .equals(Uri.parse(pendingShare).buildUpon().fragment(null).build())) return;
        keepLaunchSplash = false;
        if (loadError == null) {
            ViewGroup content = findViewById(android.R.id.content);
            loadError = getLayoutInflater().inflate(R.layout.activity_main, content, false);
            content.addView(loadError);
            loadError.findViewById(R.id.retry_load).setOnClickListener(v -> {
                if (pendingShare == null) {
                    navigate(getBridge().getAppUrl());
                    return;
                }
                // Reusing the exact URL with a fragment can scroll the error page
                // instead of requesting the app again after an HTTP error.
                pendingShare = shareUrl(Uri.parse(pendingShare).getEncodedFragment());
                navigate(pendingShare);
            });
        }
        TextView message = loadError.findViewById(R.id.connection_help);
        message.setText(help);
        getBridge().getWebView().setVisibility(View.INVISIBLE);
        loadError.setVisibility(View.VISIBLE);
        loadError.findViewById(R.id.retry_load).requestFocus();
    }

    private void navigate(String targetUrl) {
        if (loadError != null) loadError.setVisibility(View.GONE);
        getBridge().getWebView().setVisibility(View.VISIBLE);
        getBridge().getWebView().loadUrl(targetUrl);
    }

    private void openSharedVideo(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) {
            return;
        }
        String type = intent.getType();
        if (type == null || !type.startsWith("text/")) {
            return;
        }

        CharSequence sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        CharSequence sharedTitle = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT);
        if ((sharedText == null || sharedText.length() == 0) &&
                (sharedTitle == null || sharedTitle.length() == 0)) {
            return;
        }

        Uri.Builder share = new Uri.Builder();
        if (sharedText != null && sharedText.length() > 0) {
            share.appendQueryParameter("text", sharedText.toString());
        }
        if (sharedTitle != null && sharedTitle.length() > 0) {
            share.appendQueryParameter("title", sharedTitle.toString());
        }

        String targetUrl = shareUrl(share.build().getEncodedQuery());
        if (getBridge() == null) return;
        pendingShare = targetUrl;
        getBridge().getWebView().post(() -> {
            if (!targetUrl.equals(pendingShare)) return;
            navigate(targetUrl);
        });
    }

    // Keep the full share on the device. Only the launch counter reaches the server.
    private static String shareUrl(String encodedShare) {
        return Uri.parse(SHARE_URL).buildUpon()
                .appendQueryParameter("launch", Long.toString(SystemClock.elapsedRealtime()))
                .encodedFragment(encodedShare)
                .build().toString();
    }
}
