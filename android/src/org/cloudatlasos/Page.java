package org.cloudatlasos;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.provider.MediaStore;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** The one WebView. It belongs to the process, not to the screen, so the page keeps living. */
final class Page {
    /** The page is served from the device under this name. It never resolves, so no request ever leaves for it. */
    private static final String HOST = "app.cloudatlasos.invalid";
    /** Made at every start and written into our own page only: without it nobody gets the functions of Shell. */
    private static final String WORD = word();

    private static AwakeWebView view;
    /** The screen is not showing the app. While `awake`, the page itself cannot tell, see AwakeWebView. */
    static volatile boolean hidden;
    /** A LIVE ride is running: no update is taken then. */
    static volatile boolean live;
    /** A LIVE ride runs or its last message still waits: the page and the phone stay awake in the background. */
    static volatile boolean awake;
    /** The path of a link that was tapped outside and waits for the page. */
    static volatile String link;
    /** How long a freshly shown version has to say that it runs. */
    private static final int START_DEADLINE_MS = 30_000;
    private static final Handler DEADLINE = new Handler(Looper.getMainLooper());
    /** The version that was loaded last. */
    private static volatile long loaded;
    /** The version whose deadline runs, 0 if none. */
    private static long awaited;

    /** What the screen hears about the start of the page. */
    interface Screen {
        /** A page is loading; the message stays until it runs. */
        void starting(String message);

        /** The web app has reported that it runs. */
        void running();

        /** It did not in time, and there is no version to go back to. */
        void notStarted();
    }

    /** The screen that shows the app, null while there is none. */
    static Screen screen;
    /** The page that was loaded last has reported that it runs. */
    static volatile boolean running;
    /** It did not in time and there was nothing to go back to: the next visit loads it again. */
    static boolean failed;

    private Page() {}

    /** While `awake`, the WebView never learns that its window is hidden, otherwise the page gets paused. */
    private static final class AwakeWebView extends WebView {
        /** The visibility that Android reported last. */
        private int window = View.VISIBLE;

        AwakeWebView(Context context) {
            super(context);
        }

        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            window = visibility;
            follow();
        }

        /** Hands on the window's visibility, or "visible" while `awake`. */
        void follow() {
            super.onWindowVisibilityChanged(awake ? View.VISIBLE : window);
        }
    }

    private static String word() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return Base64.encodeToString(bytes, Base64.NO_WRAP | Base64.URL_SAFE | Base64.NO_PADDING);
    }

    /**
     * What every document in the WebView sees as "window.CaosGate", frames of other sites included (the video in
     * About). It hands out the functions only for the word, which only our own page has (see page).
     */
    public static final class Gate {
        private final Shell shell;

        Gate(Context app) {
            shell = new Shell(app);
        }

        @JavascriptInterface
        public Shell open(String word) {
            return WORD.equals(word) ? shell : null;
        }
    }

    /** What our page can call as "window.CaosShell". */
    public static final class Shell {
        private final Context app;

        Shell(Context app) {
            this.app = app;
        }

        @JavascriptInterface
        public void alert() {
            // In the foreground the page's vibration is enough.
            if (Page.hidden) KeepService.alert(app);
        }

        /** The web app runs: its version stays, and its relay list is kept for the update search. */
        @JavascriptInterface
        public void started(String relays) {
            Updater.confirm(app, loaded);
            Page.saveRelays(app, relays);
            running = true;
            new Handler(Looper.getMainLooper()).post(() -> {
                failed = false;
                if (screen != null) screen.running();
            });
        }

        /** The link that waits for the page, once; empty if there is none. */
        @JavascriptInterface
        public String takeLink() {
            String path = Page.link;
            Page.link = null;
            if (path == null) return "";
            Updater.note(app, "link handed to the page: " + path);
            return path;
        }

        /** The page's public key, which goes into the user agent. */
        @JavascriptInterface
        public void identify(String pubkey) {
            if (pubkey.matches("[0-9a-f]{64}")) Page.identify(app, pubkey);
        }

        /** The page says whether a LIVE ride runs and whether its last message still waits. */
        @JavascriptInterface
        public void live(boolean ride, boolean sending) {
            Page.live = ride;
            // JavaScript calls arrive on another thread.
            new Handler(Looper.getMainLooper()).post(() -> {
                Page.awake = ride || sending;
                if (view != null) view.follow();
                KeepService.follow();
            });
        }

        /** The page's key record, decrypted; empty if there is none or it cannot be read. */
        @JavascriptInterface
        public String loadKey() {
            return Page.loadKey(app);
        }

        /** The page's key record, stored encrypted; false if that did not work. */
        @JavascriptInterface
        public boolean saveKey(String record) {
            return Page.saveKey(app, record);
        }

        /** The app, its version, the update that runs and the device, for the page's diagnosis. */
        @JavascriptInterface
        public String info() {
            try {
                PackageInfo info = app.getPackageManager().getPackageInfo(app.getPackageName(), 0);
                PackageInfo web = WebView.getCurrentWebViewPackage();
                return new JSONObject()
                    .put("platform", "Android")
                    .put("version", info.versionName)
                    .put("update", loaded)
                    .put("device", Build.MANUFACTURER + " " + Build.MODEL + ", Android " + Build.VERSION.RELEASE
                        + " (API " + Build.VERSION.SDK_INT + "), WebView " + (web == null ? "none" : web.versionName))
                    .toString();
            } catch (PackageManager.NameNotFoundException | JSONException e) {
                throw new IllegalStateException(e);
            }
        }

        /** Writes a text file of the page into the downloads folder; empty if saved, else why not. */
        @JavascriptInterface
        public String save(String name, String text) {
            return Page.saveDownload(app, name, text);
        }
    }

    private static String saveDownload(Context app, String name, String text) {
        ContentResolver files = app.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, "text/plain");
        // Other apps see the file only once it is complete.
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri file = null;
        try {
            file = files.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (file == null) return "the downloads folder did not take the file";
            try (OutputStream out = files.openOutputStream(file)) {
                out.write(text.getBytes(StandardCharsets.UTF_8));
            }
            values.clear();
            values.put(MediaStore.MediaColumns.IS_PENDING, 0);
            files.update(file, values, null, null);
            return "";
        } catch (IOException | RuntimeException e) {
            if (file != null) files.delete(file, null, null);
            return e.toString();
        }
    }

    /** Keeps the addresses of the list that are plain wss:// addresses; they go into the relay search as they are. */
    private static void saveRelays(Context app, String relays) {
        try {
            JSONArray list = new JSONArray(relays);
            StringBuilder kept = new StringBuilder("[");
            for (int i = 0; i < list.length(); i++) {
                String address = list.getString(i);
                if (!address.matches("wss://[^\\s\"\\\\<>]+")) continue;
                if (kept.length() > 1) kept.append(',');
                kept.append('"').append(address).append('"');
            }
            app.getSharedPreferences("caos", Context.MODE_PRIVATE).edit()
                .putString("relays", kept.append(']').toString()).apply();
        } catch (JSONException e) {
            Updater.note(app, "relay list not readable: " + e.getMessage());
        }
    }

    private static final String KEY_ALIAS = "caos-key";

    /** The AES key in the Android Keystore that protects the key record. It never leaves the Keystore; made on first use. */
    private static SecretKey keystoreKey() throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(KEY_ALIAS)) return (SecretKey) store.getKey(KEY_ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return generator.generateKey();
    }

    /** What is stored is the 12 byte IV followed by the encrypted record, in Base64. */
    private static String loadKey(Context app) {
        String stored = app.getSharedPreferences("caos", Context.MODE_PRIVATE).getString("key", null);
        if (stored == null) return "";
        try {
            byte[] bytes = Base64.decode(stored, Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), new GCMParameterSpec(128, bytes, 0, 12));
            return new String(cipher.doFinal(bytes, 12, bytes.length - 12), StandardCharsets.UTF_8);
        } catch (GeneralSecurityException | IOException | RuntimeException e) {
            Updater.note(app, "key not readable: " + e.getClass().getSimpleName());
            return "";
        }
    }

    private static boolean saveKey(Context app, String record) {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, keystoreKey());
            byte[] iv = cipher.getIV();
            byte[] encrypted = cipher.doFinal(record.getBytes(StandardCharsets.UTF_8));
            byte[] bytes = new byte[iv.length + encrypted.length];
            System.arraycopy(iv, 0, bytes, 0, iv.length);
            System.arraycopy(encrypted, 0, bytes, iv.length, encrypted.length);
            return app.getSharedPreferences("caos", Context.MODE_PRIVATE).edit()
                .putString("key", Base64.encodeToString(bytes, Base64.NO_WRAP)).commit();
        } catch (GeneralSecurityException | IOException | RuntimeException e) {
            Updater.note(app, "key not stored: " + e.getClass().getSimpleName());
            return false;
        }
    }

    private static String agent(Context app, String pubkey) {
        return WebSettings.getDefaultUserAgent(app) + " " + pubkey;
    }

    private static void identify(Context app, String pubkey) {
        app.getSharedPreferences("caos", Context.MODE_PRIVATE).edit().putString("pubkey", pubkey).apply();
        // JavaScript calls arrive on another thread; WebView settings belong to the main one.
        new Handler(Looper.getMainLooper()).post(() -> {
            if (view != null) view.getSettings().setUserAgentString(agent(app, pubkey));
        });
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
        // The device's font size setting would enlarge the text only, not the layout, and cut it off.
        settings.setTextZoom(100);
        // Without this, a link for a new window loads over the page: the page gets "beforeunload" and the
        // app tears itself down, although the link then opens somewhere else.
        settings.setSupportMultipleWindows(true);
        String pubkey = app.getSharedPreferences("caos", Context.MODE_PRIVATE).getString("pubkey", null);
        if (pubkey != null) settings.setUserAgentString(agent(app, pubkey));
        view.addJavascriptInterface(new Gate(app), "CaosGate");
        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                if (ours(request.getUrl())) return false;
                openOutside(v.getContext(), request.getUrl());
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
                return ours(request.getUrl()) ? serve(app, request) : null;
            }

            /** Android can end the page's process to free memory. Load it again instead of crashing. */
            @Override
            public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                Updater.note(app, "page process ended (crashed: " + detail.didCrash() + ")");
                ViewGroup parent = (ViewGroup) v.getParent();
                Context base = ((MutableContextWrapper) v.getContext()).getBaseContext();
                destroy();
                WebView fresh = get(base);
                // Under everything else, as before.
                if (parent != null) parent.addView(fresh, 0);
                load(MainActivity.STARTING);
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
        return view;
    }

    /** Shows the web app that is on the device, from its first page. The message stays until it runs. */
    static void load(String message) {
        running = false;
        failed = false;
        if (screen != null) screen.starting(message);
        Context app = view.getContext().getApplicationContext();
        loaded = Updater.currentVersion(app);
        // A new deadline only for another version: a page that keeps crashing does not push it back.
        if (awaited != loaded) {
            endDeadline();
            long version = loaded;
            awaited = version;
            DEADLINE.postDelayed(() -> {
                awaited = 0;
                if (running || view == null) return;
                if (Updater.rollBack(app, version)) {
                    load(MainActivity.WENT_BACK);
                } else {
                    failed = true;
                    if (screen != null) screen.notStarted();
                }
            }, START_DEADLINE_MS);
        }
        view.clearCache(true);
        view.loadUrl("https://" + HOST + "/");
    }

    /** The app is closed: the version is tried again at the next start, with a new deadline. */
    static void endDeadline() {
        DEADLINE.removeCallbacksAndMessages(null);
        awaited = 0;
    }

    /** One file of the web app, with the range that a video asks for. */
    private static WebResourceResponse serve(Context app, WebResourceRequest request) {
        File root = Updater.current(app);
        String path = request.getUrl().getPath();
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("Accept-Ranges", "bytes");
        try {
            File file = root == null ? null : new File(root, "/".equals(path) ? "index.html" : path);
            if (file == null || !file.getCanonicalPath().startsWith(root.getCanonicalPath() + File.separator) || !file.isFile()) {
                Updater.note(app, "404 " + path);
                return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers, new ByteArrayInputStream(new byte[0]));
            }
            // Only the page the WebView itself shows gets the word, no frame.
            if (request.isForMainFrame() && "/".equals(path)) return page(file, headers);
            long length = file.length();
            long from = 0;
            long to = length - 1;
            int status = 200;
            String range = request.getRequestHeaders().get("Range");
            if (range != null && range.matches("bytes=\\d+-\\d*")) {
                String[] bounds = range.substring(6).split("-");
                from = Long.parseLong(bounds[0]);
                if (bounds.length > 1) to = Math.min(Long.parseLong(bounds[1]), length - 1);
                if (from > to) {
                    headers.put("Content-Range", "bytes */" + length);
                    return new WebResourceResponse("text/plain", "utf-8", 416, "Range Not Satisfiable", headers, new ByteArrayInputStream(new byte[0]));
                }
                status = 206;
                headers.put("Content-Range", "bytes " + from + "-" + to + "/" + length);
            }
            headers.put("Content-Length", Long.toString(to - from + 1));
            FileInputStream in = new FileInputStream(file);
            in.getChannel().position(from);
            final long[] left = {to - from + 1};
            InputStream body = new FilterInputStream(in) {
                @Override
                public int read() throws IOException {
                    if (left[0] <= 0) return -1;
                    int b = super.read();
                    if (b >= 0) left[0]--;
                    return b;
                }

                @Override
                public int read(byte[] buffer, int offset, int count) throws IOException {
                    if (left[0] <= 0) return -1;
                    int n = super.read(buffer, offset, (int) Math.min(count, left[0]));
                    if (n > 0) left[0] -= n;
                    return n;
                }
            };
            String type = mime(file.getName());
            return new WebResourceResponse(type, type.startsWith("text/") || type.endsWith("json") || type.endsWith("javascript") ? "utf-8" : null,
                status, status == 206 ? "Partial Content" : "OK", headers, body);
        } catch (IOException e) {
            Updater.note(app, "500 " + path + ": " + e);
            return new WebResourceResponse("text/plain", "utf-8", 500, "Error", headers, new ByteArrayInputStream(new byte[0]));
        }
    }

    /** The web app's first page with the word. Its script comes first, so the functions are there before the web app starts. */
    private static WebResourceResponse page(File file, Map<String, String> headers) throws IOException {
        String html = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
        byte[] body = html.replaceFirst("<head>", "<head><script>window.CaosShell=window.CaosGate.open('" + WORD + "')</script>")
            .getBytes(StandardCharsets.UTF_8);
        headers.put("Content-Length", Integer.toString(body.length));
        return new WebResourceResponse("text/html", "utf-8", 200, "OK", headers, new ByteArrayInputStream(body));
    }

    /** There is no web server to say what a file is, so the page gets it from here. */
    static String mime(String name) {
        String extension = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        switch (extension) {
            case "js":
            case "mjs":
                return "text/javascript";
            case "wasm":
                return "application/wasm";
            case "json":
                return "application/json";
            default:
                String type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
                return type != null ? type : "application/octet-stream";
        }
    }

    /**
     * Tells a page that did not learn that it was hidden that it is in front again, as a browser would. The app
     * then builds its relay connections anew, because a socket may be dead although it looks open.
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
        running = false;
        failed = false;
    }

    /** Only web addresses leave the app: another scheme could start other apps with what a stranger wrote. */
    private static void openOutside(Context context, Uri url) {
        Uri web = url.normalizeScheme();
        if (!"https".equals(web.getScheme()) && !"http".equals(web.getScheme())) return;
        try {
            context.startActivity(new Intent(Intent.ACTION_VIEW, web).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (ActivityNotFoundException ignored) {
            // No app on this device opens such a link, so the tap does nothing.
        }
    }

    private static boolean ours(Uri uri) {
        return "https".equals(uri.getScheme()) && HOST.equals(uri.getHost());
    }
}
