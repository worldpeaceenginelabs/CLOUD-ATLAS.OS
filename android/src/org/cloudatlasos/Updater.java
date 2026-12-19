package org.cloudatlasos;

import android.content.Context;
import android.util.Base64;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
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
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.RSAPublicKeySpec;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Brings the newest web app onto the device: reads latest.json, checks the signature, downloads the archive,
 * checks its hash and unpacks it. Page serves the files from there. Runs without the page, so a broken page
 * cannot hold an update back.
 */
final class Updater {
    /** Where the signed archives are published, tried in this order. Each ends with a slash. */
    private static final String[] SOURCES = {
        "https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/releases/latest/download/",
    };
    private static final int TIMEOUT_MS = 5_000;

    /** Reports the download in percent. */
    interface Progress {
        void percent(int percent);
    }

    private Updater() {}

    private static File root(Context context) {
        return new File(context.getFilesDir(), "app");
    }

    private static long storedVersion(File root) {
        try (InputStream in = new FileInputStream(new File(root, "current"))) {
            return Long.parseLong(readText(in).trim());
        } catch (IOException | NumberFormatException e) {
            return 0;
        }
    }

    /** The folder of the web app that is shown, or null as long as none has been downloaded. */
    static File current(Context context) {
        File root = root(context);
        long version = storedVersion(root);
        return version > 0 ? new File(root, Long.toString(version)) : null;
    }

    /** True if a newer version was installed. Whatever goes wrong, the version that is here stays. */
    static boolean refresh(Context context, Progress progress) {
        File root = root(context);
        long stored = storedVersion(root);
        for (String source : SOURCES) {
            try {
                JSONObject manifest = new JSONObject(readText(open(source + "latest.json?t=" + System.currentTimeMillis())));
                long version = manifest.getLong("version");
                if (version <= stored) return false;
                String file = manifest.getString("file");
                String sha256 = manifest.getString("sha256");
                if (!file.matches("app-[0-9a-f]{12}\\.zip") || !sha256.matches("[0-9a-f]{64}")) {
                    throw new IOException("Unexpected manifest");
                }
                verify(context, version + "\n" + file + "\n" + sha256, manifest.getString("signature"));
                root.mkdirs();
                File archive = download(source + file, sha256, new File(root, "download.tmp"), progress);
                install(archive, root, version);
                return true;
            } catch (IOException | GeneralSecurityException | JSONException e) {
                // This source gave nothing usable; the next one may.
            } finally {
                new File(root, "download.tmp").delete();
            }
        }
        return false;
    }

    private static InputStream open(String address) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(address).openConnection();
        connection.setConnectTimeout(TIMEOUT_MS);
        connection.setReadTimeout(TIMEOUT_MS);
        connection.setRequestProperty("Cache-Control", "no-cache");
        if (connection.getResponseCode() != 200) throw new IOException("HTTP " + connection.getResponseCode());
        return connection.getInputStream();
    }

    private static String readText(InputStream in) throws IOException {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            StringBuilder text = new StringBuilder();
            char[] buffer = new char[4096];
            for (int n; (n = reader.read(buffer)) > 0; ) text.append(buffer, 0, n);
            return text.toString();
        }
    }

    /** The public key is in res/raw/update_key as {"n": ..., "e": ...}, both base64url. */
    private static void verify(Context context, String message, String signature)
            throws IOException, GeneralSecurityException, JSONException {
        JSONObject key;
        try (InputStream in = context.getResources().openRawResource(R.raw.update_key)) {
            key = new JSONObject(readText(in));
        }
        BigInteger modulus = new BigInteger(1, Base64.decode(key.getString("n"), Base64.URL_SAFE));
        BigInteger exponent = new BigInteger(1, Base64.decode(key.getString("e"), Base64.URL_SAFE));
        PublicKey publicKey = KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(modulus, exponent));
        Signature check = Signature.getInstance("SHA256withRSA");
        check.initVerify(publicKey);
        check.update(message.getBytes(StandardCharsets.UTF_8));
        if (!check.verify(Base64.decode(signature, Base64.DEFAULT))) throw new GeneralSecurityException("Bad signature");
    }

    private static File download(String address, String sha256, File target, Progress progress)
            throws IOException, GeneralSecurityException {
        HttpURLConnection connection = (HttpURLConnection) new URL(address).openConnection();
        connection.setConnectTimeout(TIMEOUT_MS);
        connection.setReadTimeout(TIMEOUT_MS);
        if (connection.getResponseCode() != 200) throw new IOException("HTTP " + connection.getResponseCode());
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
        return target;
    }

    /** Unpacks next to the old version and switches with one rename, so a stop in between loses nothing. */
    private static void install(File archive, File root, long version) throws IOException {
        File folder = new File(root, version + ".tmp");
        delete(folder);
        String base = folder.getCanonicalPath() + File.separator;
        try {
            unpack(archive, folder, base);
            if (!folder.renameTo(new File(root, Long.toString(version)))) throw new IOException("Cannot move the new version");
        } finally {
            delete(folder);
        }
        File pointer = new File(root, "current.tmp");
        try (OutputStream out = new FileOutputStream(pointer)) {
            out.write(Long.toString(version).getBytes(StandardCharsets.UTF_8));
        }
        if (!pointer.renameTo(new File(root, "current"))) throw new IOException("Cannot switch to the new version");
        File[] others = root.listFiles((dir, name) -> name.matches("\\d+") && !name.equals(Long.toString(version)));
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
