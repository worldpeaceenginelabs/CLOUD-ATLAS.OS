package org.cloudatlasos;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.RSAPublicKeySpec;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Brings the newest web app onto the device: asks GitHub and relays for latest.json, checks the signature,
 * downloads the archive, checks its hash and unpacks it. Page serves the files from there. The version before
 * stays until the new one reports that it runs. Runs without the page, so a broken page cannot hold an update
 * back. It also keeps the diagnosis list, because every other part already knows it.
 */
final class Updater {
    private static final String RELEASES = "https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/releases/";
    /** Where latest.json is published besides the relays. */
    static final String LATEST = RELEASES + "latest/download/latest.json";
    private static final int CHECK_TIMEOUT_MS = 5_000;
    private static final int DOWNLOAD_TIMEOUT_MS = 30_000;
    /** The relay search gives its relays 5 seconds; this also covers loading its page. */
    private static final int RELAY_SEARCH_MS = 10_000;
    /** The relay search is served to its own WebView under this name. It never resolves. */
    private static final String SEARCH_HOST = "update.cloudatlasos.invalid";
    private static final int DIAGNOSIS_LINES = 1000;
    private static final String DIAGNOSIS_FILE = "diagnosis.txt";
    private static final String TIME_FORMAT = "yyyy-MM-dd HH:mm:ss";
    /** Every line of the diagnosis list starts with the time and two spaces. */
    private static final int TIME_PREFIX = TIME_FORMAT.length() + 2;

    /** Reports the download in percent. */
    interface Progress {
        void percent(int percent);
    }

    /** What a search for updates ended with. NONE: nothing to install. FAILED: a version could not be installed. */
    enum Result { NONE, INSTALLED, FAILED }

    /** A latest.json with a valid signature. */
    private static final class Offer {
        long version;
        String sha256;
        final List<String> zip = new ArrayList<>();
    }

    private Updater() {}

    private static File root(Context context) {
        return new File(context.getFilesDir(), "app");
    }

    /**
     * The version numbers that are kept, each in a file of its own: "current" is shown, "confirmed" has reported
     * that it runs, "broken" never did and is not installed again. 0 if there is none.
     */
    private static long number(File root, String name) {
        try (InputStream in = new FileInputStream(new File(root, name))) {
            return Long.parseLong(readText(in).trim());
        } catch (IOException | NumberFormatException e) {
            return 0;
        }
    }

    /** Switches with one rename, so a stop in between leaves the old number. */
    private static void setNumber(File root, String name, long value) throws IOException {
        File next = new File(root, name + ".tmp");
        try (OutputStream out = new FileOutputStream(next)) {
            out.write(Long.toString(value).getBytes(StandardCharsets.UTF_8));
        }
        if (!next.renameTo(new File(root, name))) throw new IOException("Cannot write " + name);
    }

    static long currentVersion(Context context) {
        return number(root(context), "current");
    }

    /** The folder of the web app that is shown, or null as long as none has been downloaded. */
    static File current(Context context) {
        long version = currentVersion(context);
        return version > 0 ? new File(root(context), Long.toString(version)) : null;
    }

    /** An error with its causes: a failed request may name the real one only further inside. */
    private static String why(Throwable e) {
        return e.getCause() == null ? e.toString() : e + " <- " + why(e.getCause());
    }

    /**
     * Installs a newer version if there is one. `chosen` is null for the automatic search, LATEST for the latest
     * release, also if it is older than what is here, or the link to a ZIP file, whose latest.json lies next to
     * it. Whatever goes wrong, the version that is here stays.
     */
    static Result refresh(Context context, String chosen, Progress progress) {
        boolean latest = LATEST.equals(chosen);
        String link = latest ? null : chosen;
        if (link != null && !link.matches("https://\\S+\\.zip")) {
            note(context, "not an https:// link to a ZIP file: " + link);
            return Result.FAILED;
        }
        // The relays are asked while GitHub is. What was chosen has one source only.
        Search search = chosen == null ? new Search(context) : null;
        String source = link == null ? LATEST : link.substring(0, link.lastIndexOf('/') + 1) + "latest.json";
        List<String> texts = new ArrayList<>();
        try {
            texts.add(readText(open(source + "?t=" + System.currentTimeMillis(), CHECK_TIMEOUT_MS).getInputStream()));
        } catch (IOException e) {
            note(context, "no latest.json from " + source + ": " + why(e));
        }
        if (search != null) texts.addAll(search.answers(context));

        File root = root(context);
        long broken = number(root, "broken");
        List<Offer> offers = new ArrayList<>();
        for (String text : texts) {
            try {
                Offer offer = read(context, text);
                // A version that did not start is only tried again when it is chosen.
                if (chosen != null || offer.version != broken) offers.add(offer);
            } catch (IOException | GeneralSecurityException | JSONException e) {
                note(context, "latest.json not usable: " + e);
            }
        }
        // The highest version wins; every address that any of its files names is tried.
        Offer best = null;
        for (Offer offer : offers) {
            if (best == null || offer.version > best.version) best = offer;
        }
        if (best == null) return chosen == null ? Result.NONE : Result.FAILED;
        long stored = number(root, "current");
        // Only the latest release may go back to an older version: old archives carry a valid signature too.
        if (latest ? best.version == stored : best.version <= stored) {
            note(context, "nothing to install (found " + best.version + ", here " + stored + ")");
            return Result.NONE;
        }
        Set<String> addresses = new LinkedHashSet<>();
        for (Offer offer : offers) {
            if (offer.version == best.version && offer.sha256.equals(best.sha256)) addresses.addAll(offer.zip);
        }
        // A link is fetched from where it points, not from the addresses in its latest.json.
        if (link != null) {
            addresses.clear();
            addresses.add(link);
        }
        root.mkdirs();
        File archive = new File(root, "download.tmp");
        for (String address : addresses) {
            try {
                download(address, best.sha256, archive, progress);
                install(archive, root, best.version);
                note(context, "installed version " + best.version + " from " + address);
                return Result.INSTALLED;
            } catch (IOException | GeneralSecurityException e) {
                // This address gave nothing usable; the next one may.
                note(context, "update failed from " + address + ": " + why(e));
            } finally {
                archive.delete();
            }
        }
        return Result.FAILED;
    }

    /** The page of this version says that it runs: the versions before it are not needed any more. */
    static synchronized void confirm(Context context, long version) {
        File root = root(context);
        if (version != number(root, "current") || version == number(root, "confirmed")) return;
        try {
            setNumber(root, "confirmed", version);
        } catch (IOException e) {
            note(context, "version " + version + " not confirmed: " + e);
            return;
        }
        deleteVersionsExcept(root, version, version);
        note(context, "version " + version + " runs");
    }

    /**
     * The page of this version has not said in time that it runs: the last one that did is shown again, and this
     * one is not installed again. False if nothing changed.
     */
    static synchronized boolean rollBack(Context context, long version) {
        File root = root(context);
        long confirmed = number(root, "confirmed");
        if (confirmed == 0 || confirmed == version || version != number(root, "current")) return false;
        try {
            setNumber(root, "broken", version);
            setNumber(root, "current", confirmed);
        } catch (IOException e) {
            note(context, "cannot go back to version " + confirmed + ": " + e);
            return false;
        }
        deleteVersionsExcept(root, confirmed, confirmed);
        note(context, "version " + version + " did not start, back to " + confirmed);
        return true;
    }

    /**
     * Asks relays for latest.json with update.html (see update/update.js) in a WebView that is never shown.
     * The page gets the relay list of the web app; the built-in one lies next to it in the assets.
     */
    public static final class Search {
        private final Handler ui = new Handler(Looper.getMainLooper());
        private final CountDownLatch done = new CountDownLatch(1);
        private volatile String answer = "[]";
        private final String input;
        private WebView view;

        Search(Context context) {
            Context app = context.getApplicationContext();
            String saved = app.getSharedPreferences("caos", Context.MODE_PRIVATE).getString("relays", "[]");
            String text = null;
            try {
                text = "{\"key\":\"" + key(app).getString("nostr") + "\",\"saved\":" + saved + "}";
            } catch (IOException | JSONException e) {
                note(app, "no relay search: " + why(e));
                done.countDown();
            }
            input = text;
            if (input != null) ui.post(() -> start(app));
        }

        @SuppressLint("SetJavaScriptEnabled")
        private void start(Context app) {
            view = new WebView(app);
            view.getSettings().setJavaScriptEnabled(true);
            view.addJavascriptInterface(this, "CaosUpdate");
            view.setWebViewClient(new WebViewClient() {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
                    if (!SEARCH_HOST.equals(request.getUrl().getHost())) return null;
                    String name = request.getUrl().getLastPathSegment();
                    try {
                        return new WebResourceResponse(Page.mime(name), "utf-8", app.getAssets().open(name));
                    } catch (IOException e) {
                        note(app, "relay search: " + why(e));
                        return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
                    }
                }
            });
            view.loadUrl("https://" + SEARCH_HOST + "/update.html");
        }

        @JavascriptInterface
        public String input() {
            return input;
        }

        @JavascriptInterface
        public void done(String found) {
            answer = found;
            done.countDown();
        }

        /** Waits for the page and ends it. */
        List<String> answers(Context context) {
            List<String> texts = new ArrayList<>();
            try {
                boolean answered = done.await(RELAY_SEARCH_MS, TimeUnit.MILLISECONDS);
                if (!answered) note(context, "relay search: no answer");
                JSONArray found = new JSONArray(answer);
                // Without an input there was no search, and that is noted already.
                if (answered && input != null && found.length() == 0) note(context, "relay search: nothing found");
                for (int i = 0; i < found.length(); i++) texts.add(found.getString(i));
            } catch (InterruptedException | JSONException e) {
                note(context, "relay search failed: " + why(e));
            }
            ui.post(() -> {
                if (view != null) view.destroy();
            });
            return texts;
        }
    }

    /**
     * Adds a line to the diagnosis list, which keeps the last DIAGNOSIS_LINES lines in a file. The same text
     * twice in a row only moves the time of the last line, so a check at every start does not push out the rest.
     */
    static synchronized void note(Context context, String text) {
        File file = new File(context.getFilesDir(), DIAGNOSIS_FILE);
        List<String> lines = new ArrayList<>();
        try {
            if (file.isFile()) lines.addAll(Files.readAllLines(file.toPath(), StandardCharsets.UTF_8));
            String line = new SimpleDateFormat(TIME_FORMAT, Locale.ROOT).format(new Date()) + "  " + text.replace('\n', ' ');
            int last = lines.size() - 1;
            if (last >= 0 && lines.get(last).length() >= TIME_PREFIX
                    && lines.get(last).substring(TIME_PREFIX).equals(line.substring(TIME_PREFIX))) {
                lines.set(last, line);
            } else {
                lines.add(line);
            }
            while (lines.size() > DIAGNOSIS_LINES) lines.remove(0);
            Files.write(file.toPath(), lines, StandardCharsets.UTF_8);
        } catch (IOException e) {
            // The list only helps to find faults; losing a line must never cause one.
        }
    }

    /** What "Diagnose" shows: the device and the app, then the list, newest line first. */
    static synchronized String report(Context context) {
        StringBuilder text = new StringBuilder();
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            text.append("Cloud Atlas OS ").append(info.versionName).append(" (").append(info.getLongVersionCode()).append(")\n");
        } catch (PackageManager.NameNotFoundException e) {
            throw new IllegalStateException(e);
        }
        text.append("Android ").append(Build.VERSION.RELEASE).append(" (API ").append(Build.VERSION.SDK_INT).append("), ")
            .append(Build.MANUFACTURER).append(' ').append(Build.MODEL).append('\n');
        PackageInfo web = WebView.getCurrentWebViewPackage();
        text.append("WebView ").append(web == null ? "none" : web.packageName + " " + web.versionName).append('\n');
        long version = currentVersion(context);
        text.append("Web app version here: ").append(version);
        // The number of a version is the time it was packed, in seconds.
        if (version > 0) text.append(" (").append(new SimpleDateFormat(TIME_FORMAT, Locale.ROOT).format(new Date(version * 1000))).append(')');
        text.append('\n');
        text.append("LIVE ride running: ").append(Page.live ? "yes" : "no").append("\n\n");
        text.append("Events, newest first:\n");
        try {
            File file = new File(context.getFilesDir(), DIAGNOSIS_FILE);
            List<String> lines = file.isFile() ? Files.readAllLines(file.toPath(), StandardCharsets.UTF_8) : new ArrayList<>();
            for (int i = lines.size() - 1; i >= 0; i--) text.append(lines.get(i)).append('\n');
            if (lines.isEmpty()) text.append("(none yet)\n");
        } catch (IOException e) {
            text.append("(cannot read the list: ").append(e).append(")\n");
        }
        return text.toString();
    }

    private static HttpURLConnection open(String address, int timeout) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(address).openConnection();
        connection.setConnectTimeout(timeout);
        connection.setReadTimeout(timeout);
        connection.setRequestProperty("Cache-Control", "no-cache");
        if (connection.getResponseCode() != 200) throw new IOException("HTTP " + connection.getResponseCode());
        return connection;
    }

    private static String readText(InputStream in) throws IOException {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            StringBuilder text = new StringBuilder();
            char[] buffer = new char[4096];
            for (int n; (n = reader.read(buffer)) > 0; ) text.append(buffer, 0, n);
            return text.toString();
        }
    }

    /** The public keys are in res/raw/update_key as {"n": ..., "e": ..., "nostr": ...}; n and e are base64url. */
    private static JSONObject key(Context context) throws IOException, JSONException {
        try (InputStream in = context.getResources().openRawResource(R.raw.update_key)) {
            return new JSONObject(readText(in));
        }
    }

    /** latest.json as an offer, if it is complete and signed with the own key. */
    private static Offer read(Context context, String text) throws IOException, GeneralSecurityException, JSONException {
        JSONObject manifest = new JSONObject(text);
        Offer offer = new Offer();
        offer.version = manifest.getLong("version");
        offer.sha256 = manifest.getString("sha256");
        if (!offer.sha256.matches("[0-9a-f]{64}")) throw new IOException("Unexpected checksum");
        StringBuilder message = new StringBuilder().append(offer.version).append('\n').append(offer.sha256);
        JSONArray zip = manifest.getJSONArray("zip");
        for (int i = 0; i < zip.length(); i++) {
            String address = zip.getString(i);
            if (!address.matches("https://\\S+")) throw new IOException("Unexpected ZIP address");
            offer.zip.add(address);
            message.append('\n').append(address);
        }

        JSONObject key = key(context);
        BigInteger modulus = new BigInteger(1, Base64.decode(key.getString("n"), Base64.URL_SAFE));
        BigInteger exponent = new BigInteger(1, Base64.decode(key.getString("e"), Base64.URL_SAFE));
        PublicKey publicKey = KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(modulus, exponent));
        Signature check = Signature.getInstance("SHA256withRSA");
        check.initVerify(publicKey);
        check.update(message.toString().getBytes(StandardCharsets.UTF_8));
        if (!check.verify(Base64.decode(manifest.getString("signature"), Base64.DEFAULT))) {
            throw new GeneralSecurityException("Bad signature");
        }
        return offer;
    }

    private static void download(String address, String sha256, File target, Progress progress)
            throws IOException, GeneralSecurityException {
        HttpURLConnection connection = open(address, DOWNLOAD_TIMEOUT_MS);
        long total = connection.getContentLengthLong();
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream in = connection.getInputStream(); OutputStream out = new FileOutputStream(target)) {
            byte[] buffer = new byte[64 * 1024];
            long done = 0;
            int shown = -1;
            for (int n; (n = in.read(buffer)) > 0; ) {
                out.write(buffer, 0, n);
                digest.update(buffer, 0, n);
                done += n;
                int percent = total > 0 ? (int) (done * 100 / total) : 0;
                if (percent != shown) progress.percent(shown = percent);
            }
        }
        StringBuilder hex = new StringBuilder();
        for (byte b : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", b));
        if (!hex.toString().equals(sha256)) throw new GeneralSecurityException("Bad hash");
    }

    /**
     * Unpacks next to the old version and switches to it. The version that last reported that it runs stays
     * until the new one does.
     */
    private static void install(File archive, File root, long version) throws IOException {
        File folder = new File(root, version + ".tmp");
        delete(folder);
        String base = folder.getCanonicalPath() + File.separator;
        try {
            unpack(archive, folder, base);
            synchronized (Updater.class) {
                File target = new File(root, Long.toString(version));
                delete(target);
                if (!folder.renameTo(target)) throw new IOException("Cannot move the new version");
                setNumber(root, "current", version);
                deleteVersionsExcept(root, version, number(root, "confirmed"));
            }
        } finally {
            delete(folder);
        }
    }

    private static void deleteVersionsExcept(File root, long first, long second) {
        File[] others = root.listFiles((dir, name) -> name.matches("\\d+")
            && !name.equals(Long.toString(first)) && !name.equals(Long.toString(second)));
        if (others != null) for (File other : others) delete(other);
    }

    private static void unpack(File archive, File folder, String base) throws IOException {
        try (ZipInputStream zip = new ZipInputStream(new FileInputStream(archive))) {
            for (ZipEntry entry; (entry = zip.getNextEntry()) != null; ) {
                File file = new File(folder, entry.getName());
                if (!file.getCanonicalPath().startsWith(base)) throw new IOException("Unexpected path in archive");
                if (entry.isDirectory()) continue;
                file.getParentFile().mkdirs();
                try (OutputStream out = new FileOutputStream(file)) {
                    byte[] buffer = new byte[64 * 1024];
                    for (int n; (n = zip.read(buffer)) > 0; ) out.write(buffer, 0, n);
                }
            }
        }
        if (!new File(folder, "index.html").isFile()) throw new IOException("No index.html in archive");
    }

    private static void delete(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) delete(child);
        file.delete();
    }
}
