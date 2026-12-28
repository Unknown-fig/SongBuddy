package com.songbuddy.app;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * In-app sideload update bridge.
 *
 * Downloads a signed APK from a manifest URL, verifies its exact byte size and
 * SHA-256 digest, confirms the archive belongs to this package and is newer than
 * the installed build, then hands it to the system installer through FileProvider.
 * Progress and failures are streamed to JS as "updateProgress" / "updateError".
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {

    private static final String TAG = "SongBuddyUpdate";
    private static final int MAX_REDIRECTS = 5;
    private static final long MAX_APK_BYTES = 300L * 1024L * 1024L;
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloading = new AtomicBoolean(false);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile HttpURLConnection activeConnection;

    private long installedVersionCode() {
        try {
            PackageManager pm = getContext().getPackageManager();
            PackageInfo info = pm.getPackageInfo(getContext().getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= 28) return info.getLongVersionCode();
            return info.versionCode;
        } catch (Exception e) {
            return 0L;
        }
    }

    private boolean canRequestPackageInstalls() {
        try {
            PackageManager pm = getContext().getPackageManager();
            return pm.canRequestPackageInstalls();
        } catch (Exception e) {
            return false;
        }
    }

    private JSObject infoObject() {
        JSObject ret = new JSObject();
        ret.put("versionCode", installedVersionCode());
        String versionName = "";
        String packageName = "";
        try {
            PackageManager pm = getContext().getPackageManager();
            packageName = getContext().getPackageName();
            PackageInfo info = pm.getPackageInfo(packageName, 0);
            versionName = info.versionName != null ? info.versionName : "";
        } catch (Exception ignored) {
        }
        ret.put("versionName", versionName);
        ret.put("packageName", packageName);
        ret.put("canRequestPackageInstalls", canRequestPackageInstalls());
        return ret;
    }

    private void emit(String event, JSObject data) {
        mainHandler.post(() -> {
            try {
                notifyListeners(event, data);
            } catch (Exception e) {
                android.util.Log.w(TAG, "Listener dispatch failed: " + event, e);
            }
        });
    }

    private void emitError(String code, String message, Integer httpStatus) {
        JSObject data = new JSObject();
        data.put("code", code);
        data.put("message", message);
        if (httpStatus != null) data.put("httpStatus", httpStatus);
        emit("updateError", data);
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        call.resolve(infoObject());
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not open install permission settings", "SETTINGS_UNAVAILABLE", e);
        }
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String rawUrl = call.getString("url", "");
        String sha = normalizeSha256(call.getString("sha256", ""));
        long sizeBytes = readLongArg(call, "sizeBytes");

        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            call.reject("Missing APK URL", "INVALID_URL");
            return;
        }
        final String url = rawUrl.trim();
        try {
            validateDownloadUrl(new URL(url));
        } catch (Exception e) {
            call.reject("Update URL must use HTTPS (HTTP is only allowed for loopback/LAN development servers)", "INVALID_URL");
            return;
        }
        if (sha.isEmpty()) {
            call.reject("A valid SHA-256 checksum is required", "INVALID_SHA256");
            return;
        }
        if (sizeBytes <= 0L || sizeBytes > MAX_APK_BYTES) {
            call.reject("Update size is missing or exceeds the 300 MB limit", "INVALID_SIZE");
            return;
        }
        if (!canRequestPackageInstalls()) {
            call.reject("Allow SongBuddy to install unknown apps first", "INSTALL_PERMISSION_REQUIRED");
            return;
        }
        if (!downloading.compareAndSet(false, true)) {
            call.reject("An update download is already in progress", "BUSY");
            return;
        }
        JSObject started = new JSObject();
        started.put("started", true);
        call.resolve(started);
        executor.execute(() -> performDownload(url, sha, sizeBytes));
    }

    private void performDownload(String url, String expectedSha, long expectedSize) {
        File partFile = null;
        HttpURLConnection conn = null;
        try {
            File updatesDir = new File(getContext().getCacheDir(), "updates");
            if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                emitError("STORAGE_ERROR", "Could not prepare the update cache folder.", null);
                return;
            }
            partFile = new File(updatesDir, "update.apk.part");
            File apkFile = new File(updatesDir, "update.apk");
            if (partFile.exists() && !partFile.delete()) {
                emitError("STORAGE_ERROR", "Could not clear the previous partial download.", null);
                return;
            }

            conn = openConnection(url);
            activeConnection = conn;
            int status = conn.getResponseCode();
            if (status != 200) {
                emitError("HTTP_ERROR", "Update server returned HTTP " + status + ".", status);
                return;
            }
            long contentLength = conn.getContentLengthLong();
            if (contentLength > 0 && contentLength != expectedSize) {
                emitError("SIZE_MISMATCH", "Update size does not match the published manifest.", null);
                return;
            }

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long downloaded = 0L;
            long lastEmitAt = 0L;
            byte[] buffer = new byte[16384];
            try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(partFile)) {
                int read;
                while ((read = in.read(buffer)) != -1) {
                    if (Thread.currentThread().isInterrupted()) {
                        emitError("CANCELLED", "Update download was interrupted.", null);
                        return;
                    }
                    downloaded += read;
                    if (downloaded > expectedSize || downloaded > MAX_APK_BYTES) {
                        emitError("SIZE_MISMATCH", "Downloaded APK exceeded the expected size.", null);
                        return;
                    }
                    out.write(buffer, 0, read);
                    digest.update(buffer, 0, read);
                    long now = SystemClock.elapsedRealtime();
                    if (now - lastEmitAt >= 150L || downloaded == expectedSize) {
                        lastEmitAt = now;
                        emitProgress("downloading", downloaded, expectedSize);
                    }
                }
                out.flush();
            }

            if (downloaded != expectedSize) {
                emitError("SIZE_MISMATCH", "Downloaded APK size did not match the manifest.", null);
                return;
            }

            emitProgress("verifying", downloaded, expectedSize);
            String actualSha = toHex(digest.digest());
            if (!actualSha.equals(expectedSha)) {
                emitError("SHA256_MISMATCH", "Downloaded APK failed checksum verification.", null);
                return;
            }

            String archiveError = verifyArchive(partFile);
            if (archiveError != null) {
                emitError("INVALID_APK", archiveError, null);
                return;
            }

            if (apkFile.exists() && !apkFile.delete()) {
                emitError("STORAGE_ERROR", "Could not replace the previous update file.", null);
                return;
            }
            if (!partFile.renameTo(apkFile)) {
                emitError("STORAGE_ERROR", "Could not finalize the downloaded update.", null);
                return;
            }
            partFile = null;

            emitProgress("installing", expectedSize, expectedSize);
            try {
                Uri apkUri = FileProvider.getUriForFile(
                    getContext(),
                    getContext().getPackageName() + ".fileprovider",
                    apkFile
                );
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
            } catch (SecurityException se) {
                emitError("INSTALL_PERMISSION_REQUIRED", "Allow SongBuddy to install unknown apps first.", null);
            } catch (Exception e) {
                emitError("INSTALL_FAILED", "Could not open the Android installer.", null);
            }
        } catch (HttpStatusException he) {
            emitError("HTTP_ERROR", "Update server returned HTTP " + he.status + ".", he.status);
        } catch (Exception e) {
            android.util.Log.w(TAG, "Update download failed", e);
            emitError("DOWNLOAD_FAILED", "Update download failed: " + safeMessage(e), null);
        } finally {
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {
                }
            }
            activeConnection = null;
            if (partFile != null && partFile.exists()) {
                try {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                } catch (Exception ignored) {
                }
            }
            downloading.set(false);
        }
    }

    private void emitProgress(String phase, long downloaded, long total) {
        JSObject data = new JSObject();
        data.put("phase", phase);
        data.put("downloaded", downloaded);
        data.put("total", total);
        int percent = total > 0 ? (int) Math.min(100L, Math.round((downloaded * 100.0) / total)) : 0;
        data.put("percent", percent);
        emit("updateProgress", data);
    }

    private String verifyArchive(File apkFile) {
        try {
            PackageManager pm = getContext().getPackageManager();
            PackageInfo archive = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
            if (archive == null) return "Downloaded file is not a valid Android APK.";
            String pkg = getContext().getPackageName();
            if (archive.packageName == null || !archive.packageName.equals(pkg)) {
                return "Downloaded APK belongs to a different application.";
            }
            long archiveCode = Build.VERSION.SDK_INT >= 28 ? archive.getLongVersionCode() : archive.versionCode;
            long installedCode = installedVersionCode();
            if (archiveCode <= installedCode) {
                return "Downloaded APK is not newer than the installed build.";
            }
            return null;
        } catch (Exception e) {
            return "Could not read the downloaded APK.";
        }
    }

    private HttpURLConnection openConnection(String rawUrl) throws Exception {
        String current = rawUrl;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            URL url = new URL(current);
            validateDownloadUrl(url);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Accept", "application/octet-stream");
            conn.setRequestProperty("Cache-Control", "no-cache");
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty()) {
                    throw new IllegalStateException("Redirect without a Location header");
                }
                current = new URL(url, location.trim()).toString();
                continue;
            }
            if (code != 200) {
                conn.disconnect();
                throw new HttpStatusException(code);
            }
            return conn;
        }
        throw new IllegalStateException("Too many redirects");
    }

    private static void validateDownloadUrl(URL url) {
        String scheme = url.getProtocol() != null ? url.getProtocol().toLowerCase(Locale.US) : "";
        String host = url.getHost() != null ? url.getHost().toLowerCase(Locale.US) : "";
        if (host.isEmpty()) throw new IllegalArgumentException("Missing host");
        if ("https".equals(scheme)) return;
        if ("http".equals(scheme) && isLoopbackOrLanHost(host)) return;
        throw new IllegalArgumentException("Insecure update URL");
    }

    private static boolean isLoopbackOrLanHost(String host) {
        if ("localhost".equals(host) || "::1".equals(host) || "[::1]".equals(host) || "127.0.0.1".equals(host)) return true;
        if (host.startsWith("127.")) return true;
        if (host.startsWith("10.")) return true;
        if (host.startsWith("192.168.")) return true;
        if (host.startsWith("172.")) {
            String[] parts = host.split("\\.");
            if (parts.length >= 2) {
                try {
                    int second = Integer.parseInt(parts[1]);
                    return second >= 16 && second <= 31;
                } catch (NumberFormatException ignored) {
                    return false;
                }
            }
        }
        return false;
    }

    private static long readLongArg(PluginCall call, String key) {
        try {
            JSObject data = call.getData();
            Object value = data != null ? data.opt(key) : null;
            if (value instanceof Number) return ((Number) value).longValue();
            if (value instanceof String) return Long.parseLong(((String) value).trim());
        } catch (Exception ignored) {
        }
        return 0L;
    }

    private static String normalizeSha256(String raw) {
        if (raw == null) return "";
        String value = raw.trim().toLowerCase(Locale.US);
        if (!value.matches("^[0-9a-f]{64}$")) return "";
        return value;
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    private static String safeMessage(Exception e) {
        String message = e.getMessage();
        if (message == null || message.trim().isEmpty()) return e.getClass().getSimpleName();
        return message.length() > 180 ? message.substring(0, 180) : message;
    }

    @Override
    protected void handleOnDestroy() {
        HttpURLConnection conn = activeConnection;
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
        }
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private static final class HttpStatusException extends Exception {
        final int status;

        HttpStatusException(int status) {
            super("HTTP " + status);
            this.status = status;
        }
    }
}
