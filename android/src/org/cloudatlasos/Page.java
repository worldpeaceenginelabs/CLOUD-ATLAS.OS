package org.cloudatlasos;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/** The one WebView. It belongs to the process, not to the screen, so the page keeps living. */
final class Page {
    private static final String HOST = "cloudatlasos.org";

    private static WebView view;
    /** The screen is not showing the app. The page itself cannot tell, see AwakeWebView. */
    static volatile boolean hidden;

    private Page() {}

    /** A WebView that never learns that its window is hidden, otherwise the page gets paused. */
    private static final class AwakeWebView extends WebView {
        AwakeWebView(Context context) {
            super(context);
        }

        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            super.onWindowVisibilityChanged(View.VISIBLE);
        }
    }

    /** What the page can call as "window.CaosShell". */
    public static final class Shell {
        private final Context app;

        Shell(Context app) {
            this.app = app;
        }

        @JavascriptInterface
        public void alert() {
            KeepService.alert(app);
        }

        @JavascriptInterface
        public boolean hidden() {
            return Page.hidden;
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    static WebView get(Context context) {
        if (view != null) {
            ((MutableContextWrapper) view.getContext()).setBaseContext(context);
            return view;
        }
        Context app = context.getApplicationContext();
        view = new AwakeWebView(new MutableContextWrapper(context));
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setGeolocationEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        // Without this, a link for a new window loads over the page: the page gets "beforeunload" and the
        // app tears itself down, although the link then opens somewhere else.
        settings.setSupportMultipleWindows(true);
        view.addJavascriptInterface(new Shell(app), "CaosShell");
        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                if (ours(request.getUrl())) return false;
                openOutside(v.getContext(), request.getUrl());
                return true;
            }

            /** Android can end the page's process to free memory. Load it again instead of crashing. */
            @Override
            public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                ViewGroup parent = (ViewGroup) v.getParent();
                Context base = ((MutableContextWrapper) v.getContext()).getBaseContext();
                destroy();
                WebView fresh = get(base);
                if (parent != null) parent.addView(fresh);
                return true;
            }
        });
        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView v, boolean dialog, boolean userGesture, Message result) {
                // A throwaway WebView learns where the new window wants to go; the page is not touched.
                WebView popup = new WebView(v.getContext());
                popup.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView w, WebResourceRequest request) {
                        openOutside(v.getContext(), request.getUrl());
                        // Not View.post: a view that was never attached would not run it.
                        new Handler(Looper.getMainLooper()).post(w::destroy);
                        return true;
                    }
                });
                ((WebView.WebViewTransport) result.obj).setWebView(popup);
                result.sendToTarget();
                return true;
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                boolean granted = app.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED;
                callback.invoke(origin, granted && ours(Uri.parse(origin)), false);
            }
        });
        view.loadUrl("https://" + HOST + "/");
        return view;
    }

    /**
     * Tells the page that it is in front again, as a browser would. The app then builds its relay
     * connections anew, because a socket may be dead although it looks open.
     */
    static void wake() {
        if (view != null) view.evaluateJavascript("document.dispatchEvent(new Event('visibilitychange'))", null);
    }

    /** Called when the screen goes away, so that the WebView does not hold on to it. */
    static void detach(Context app) {
        if (view != null) ((MutableContextWrapper) view.getContext()).setBaseContext(app);
    }

    static void destroy() {
        if (view == null) return;
        if (view.getParent() != null) ((ViewGroup) view.getParent()).removeView(view);
        view.destroy();
        view = null;
    }

    private static void openOutside(Context context, Uri url) {
        try {
            context.startActivity(new Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (ActivityNotFoundException ignored) {
            // No app on this device opens such a link, so the tap does nothing.
        }
    }

    private static boolean ours(Uri uri) {
        String host = uri.getHost();
        return "https".equals(uri.getScheme()) && host != null
            && (host.equals(HOST) || host.endsWith("." + HOST));
    }
}
