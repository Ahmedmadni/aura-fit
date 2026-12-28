package com.aurafit.offline;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import android.util.Base64;

import androidx.webkit.WebViewAssetLoader;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.Arrays;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;

/**
 * Air-gapped training shell: JavaScript/CSS/exercise catalog served from APK.
 * No INTERNET permission, no external navigation, no file:// and no remote JS.
 * Only bridge: explicit user-selected Android backup export through SAF.
 * WebView localStorage is NOT shared with Chrome/TWA.
 */
public final class OfflineActivity extends Activity {
    private static final String LOCAL_HOST = "appassets.androidplatform.net";
    private static final String START_URL =
        "https://" + LOCAL_HOST + "/assets/web/index.html";
    private static final String BACKUP_STATE = "aura_pending_backup_file";
    private static final int CHOOSE_BACKUP = 4121;
    private static final int SAVE_BACKUP = 4122;
    private static final int SAVE_ARCHIVE = 4123;
    private static final String ARCHIVE_PENDING_STATE = "aura_pending_binary_archive";
    private static final long MAX_ARCHIVE_BYTES = 512L * 1024L * 1024L;
    private WebView webView;
    private ValueCallback<Uri[]> fileChooser;
    private File pendingExport;
    private final java.util.concurrent.atomic.AtomicBoolean jsonExportInProgress =
        new java.util.concurrent.atomic.AtomicBoolean(false);
    private static final int MAX_JSON_BYTES = 10 * 1024 * 1024;
    private File pendingArchive;
    private File archiveStaging;
    private FileOutputStream archiveOutput;
    private long archiveExpected;
    private long archiveWritten;
    private String archiveToken;
    private final Object archiveGuard = new Object();

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null && state.getString(BACKUP_STATE) != null) {
            File candidate = new File(state.getString(BACKUP_STATE));
            if (candidate.getParentFile() != null &&
                candidate.getParentFile().equals(getCacheDir()) &&
                candidate.getName().startsWith("aura_backup_") && candidate.isFile()) {
                pendingExport = candidate;
                jsonExportInProgress.set(true);
            }
        }

        // Chrome DevTools is enabled only for debuggable APKs so CI can
        // inspect the REAL Android WebView with airplane-mode networking.
        // Production/release builds never expose the debugging socket.
        if ((getApplicationInfo().flags &
            android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        if (state != null && state.getString(ARCHIVE_PENDING_STATE) != null) {
            File candidate = new File(state.getString(ARCHIVE_PENDING_STATE));
            if (candidate.getParentFile() != null &&
                candidate.getParentFile().equals(getCacheDir()) &&
                candidate.getName().startsWith("aura_full_archive_") &&
                candidate.isFile()) {
                pendingArchive = candidate;
            }
        }

        webView = new WebView(this);
        webView.setLayoutParams(new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        // Exercise MP4 loops must start when the workout timer advances,
        // not only after tapping each separate video. Only APK/user-selected
        // local media can load, and the HTML player is always muted.
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        // The Android system document picker returns content:// URIs.
        // A false value makes the restore form unable to read selected JSON.
        // Only bundled HTTPS app assets can navigate, and network loads stay blocked.
        settings.setAllowContentAccess(true);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setBlockNetworkLoads(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        webView.setOverScrollMode(WebView.OVER_SCROLL_NEVER);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        webView.addJavascriptInterface(new LocalBackupBridge(), "AuraLocalBackup");
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                WebView view,
                ValueCallback<Uri[]> callback,
                FileChooserParams params
            ) {
                if (fileChooser != null) fileChooser.onReceiveValue(null);
                fileChooser = callback;
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    // Backup JSON and licensed exercise MP4/WebM/GIF must
                    // open in the same WebView SAF picker. Never grant broad
                    // filesystem access: user explicitly picks one document.
                    boolean motion = false;
                    boolean archive = false;
                    String[] accepted = params.getAcceptTypes();
                    if (accepted != null) {
                        for (String type : accepted) {
                            if (type == null) continue;
                            String lower = type.toLowerCase(java.util.Locale.ROOT);
                            if (lower.contains(".afbackup") ||
                                lower.contains("application/octet-stream")) {
                                archive = true;
                            }
                            if (lower.contains("video/") || lower.contains("image/gif") ||
                                lower.contains(".mp4") || lower.contains(".webm") ||
                                lower.contains(".gif")) {
                                motion = true;
                                break;
                            }
                        }
                    }
                    if (archive) {
                        // .afbackup is a custom binary extension; many SAF
                        // providers return application/octet-stream or no
                        // registered MIME. Permit choosing files, then verify
                        // the archive magic, exact length and SHA-256 in JS.
                        intent.setType("*/*");
                    } else if (motion) {
                        intent.setType("*/*");
                        intent.putExtra(Intent.EXTRA_MIME_TYPES,
                            new String[]{"video/mp4", "video/webm", "image/gif"});
                        if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                        }
                    } else {
                        intent.setType("application/json");
                    }
                    startActivityForResult(intent, CHOOSE_BACKUP);
                } catch (Exception error) {
                    fileChooser = null;
                    callback.onReceiveValue(null);
                    showToast("تعذر فتح اختيار الملف المحلي.");
                }
                return true;
            }
        });

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
            .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(
                WebView view, WebResourceRequest request
            ) {
                Uri url = request.getUrl();
                if (!isBundledResource(url)) return blocked();
                WebResourceResponse response = loader.shouldInterceptRequest(url);
                return response != null ? response : blocked();
            }

            @Override
            public boolean shouldOverrideUrlLoading(
                WebView view, WebResourceRequest request
            ) {
                if (isAppDocument(request.getUrl())) return false;
                showToast("هذا الرابط غير متاح في النسخة المحلية.");
                return true;
            }
        });

        if (state != null && webView.restoreState(state) != null) return;
        webView.loadUrl(START_URL);
    }

    /**
     * No file paths from JavaScript; the Android system asks the user where to
     * save. Data are validated and staged in app-private cache before SAF.
     */
    private final class LocalBackupBridge {
        @JavascriptInterface
        public boolean saveBackup(String jsonText) {
            if (!jsonExportInProgress.compareAndSet(false, true)) return false;
            File temp = null;
            try {
                if (jsonText == null || jsonText.length() > MAX_JSON_BYTES) {
                    throw new IllegalArgumentException("Invalid backup size");
                }
                byte[] encoded = jsonText.getBytes(StandardCharsets.UTF_8);
                // Restore validates byte length, not UTF-16 character count.
                if (encoded.length > MAX_JSON_BYTES) {
                    throw new IllegalArgumentException("Invalid backup byte size");
                }
                JSONObject parsed = new JSONObject(jsonText);
                if (!"aura-fit-local-backup".equals(parsed.optString("format")) ||
                    parsed.optInt("version", -1) != 1) {
                    throw new IllegalArgumentException("Invalid backup format");
                }
                temp = File.createTempFile("aura_backup_", ".json", getCacheDir());
                try (FileOutputStream file = new FileOutputStream(temp)) {
                    file.write(encoded);
                }
                final File prepared = temp;
                runOnUiThread(() -> {
                    if (webView == null) {
                        prepared.delete();
                        jsonExportInProgress.set(false);
                        return;
                    }
                    pendingExport = prepared;
                    Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                    save.addCategory(Intent.CATEGORY_OPENABLE);
                    save.setType("application/json");
                    save.putExtra(Intent.EXTRA_TITLE,
                        "aura-fit-backup-" + new java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US).format(new java.util.Date()) + ".json");
                    try {
                        startActivityForResult(save, SAVE_BACKUP);
                    } catch (Exception error) {
                        clearPendingExport();
                        reportJsonResult("failed", 0);
                    }
                });
                return true;
            } catch (Exception error) {
                if (temp != null) temp.delete();
                jsonExportInProgress.set(false);
                return false;
            }
        }

        /**
         * Stream a large binary archive from the trusted embedded WebView into
         * a private cache file. No multi-hundred-MB JS bridge string and no
         * file-system permissions; the user chooses destination through SAF.
         */
        @JavascriptInterface
        public boolean beginArchive(String token, long expectedBytes) {
            synchronized (archiveGuard) {
                if (archiveOutput != null || pendingArchive != null ||
                    token == null || !token.matches("[A-Za-z0-9_-]{12,64}") ||
                    expectedBytes < 29 || expectedBytes > MAX_ARCHIVE_BYTES) {
                    return false;
                }
                try {
                    File staging = File.createTempFile(
                        "aura_full_archive_", ".afbackup", getCacheDir()
                    );
                    archiveOutput = new FileOutputStream(staging);
                    archiveStaging = staging;
                    archiveExpected = expectedBytes;
                    archiveWritten = 0;
                    archiveToken = token;
                    return true;
                } catch (Exception error) {
                    clearArchiveStaging();
                    return false;
                }
            }
        }

        @JavascriptInterface
        public boolean appendArchiveChunk(String token, String chunkBase64) {
            synchronized (archiveGuard) {
                if (archiveOutput == null || !java.util.Objects.equals(archiveToken, token) ||
                    chunkBase64 == null || chunkBase64.length() > 50000) {
                    return false;
                }
                try {
                    byte[] bytes = Base64.decode(chunkBase64, Base64.NO_WRAP);
                    if (bytes.length == 0 || bytes.length > 24576 ||
                        archiveWritten + bytes.length > archiveExpected) {
                        clearArchiveStaging();
                        return false;
                    }
                    archiveOutput.write(bytes);
                    archiveWritten += bytes.length;
                    return true;
                } catch (Exception error) {
                    clearArchiveStaging();
                    return false;
                }
            }
        }

        @JavascriptInterface
        public boolean finishArchive(String token) {
            synchronized (archiveGuard) {
                if (archiveOutput == null || !java.util.Objects.equals(archiveToken, token) ||
                    archiveWritten != archiveExpected || archiveStaging == null) {
                    clearArchiveStaging();
                    return false;
                }
                try {
                    archiveOutput.getFD().sync();
                    archiveOutput.close();
                    archiveOutput = null;
                    pendingArchive = archiveStaging;
                    archiveStaging = null;
                    archiveToken = null;
                    archiveExpected = archiveWritten = 0;
                    runOnUiThread(() -> {
                        Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                        save.addCategory(Intent.CATEGORY_OPENABLE);
                        save.setType("application/octet-stream");
                        save.putExtra(Intent.EXTRA_TITLE,
                            "aura-fit-complete-" +
                            new java.text.SimpleDateFormat(
                                "yyyy-MM-dd", java.util.Locale.US
                            ).format(new java.util.Date()) + ".afbackup");
                        try {
                            startActivityForResult(save, SAVE_ARCHIVE);
                        } catch (Exception error) {
                            clearPendingArchive();
                            reportArchiveResult("failed", 0);
                            showToast("تعذر فتح نافذة حفظ الحزمة.");
                        }
                    });
                    return true;
                } catch (Exception error) {
                    clearArchiveStaging();
                    return false;
                }
            }
        }

        @JavascriptInterface
        public void cancelArchive(String token) {
            synchronized (archiveGuard) {
                if (archiveOutput != null && java.util.Objects.equals(archiveToken, token)) {
                    clearArchiveStaging();
                }
            }
        }
    }

    private void clearArchiveStaging() {
        // Only call under archiveGuard, including on activity teardown.
        try { if (archiveOutput != null) archiveOutput.close(); }
        catch (Exception ignored) {}
        archiveOutput = null;
        if (archiveStaging != null) archiveStaging.delete();
        archiveStaging = null;
        archiveToken = null;
        archiveExpected = archiveWritten = 0;
    }

    private void clearPendingArchive() {
        synchronized (archiveGuard) {
            if (pendingArchive != null) {
                pendingArchive.delete();
                pendingArchive = null;
            }
        }
    }

    /**
     * A native SAF operation is not complete when the picker first opens.
     * Report terminal success/cancel/failure to the trusted local WebView so
     * React never labels an unfinished export as a completed backup.
     * Only static status tokens cross the JavaScript bridge: no file contents
     * or local filesystem paths are exposed.
     */
    private void reportArchiveResult(String status, long bytes) {
        runOnUiThread(() -> {
            if (webView == null) return;
            String safeStatus = "saved".equals(status) ? "saved" :
                "cancelled".equals(status) ? "cancelled" : "failed";
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('aura-offline-archive-save-result'," +
                "{detail:{status:'" + safeStatus + "',bytes:" + Math.max(0,bytes) + "}}));",
                null
            );
        });
    }

    // The legacy JSON backup has the same verified-destination rule as the
    // full archive. Keep I/O off the main thread and only signal saved after
    // reopening precisely the document selected by the user.
    private long writeVerifiedJsonBackup(File source, Uri destination) throws Exception {
        long expected = source.length();
        if (expected <= 0 || expected > MAX_JSON_BYTES)
            throw new IllegalStateException("Unexpected JSON backup size");
        MessageDigest written = MessageDigest.getInstance("SHA-256");
        long bytesWritten = 0;
        try (InputStream input = new FileInputStream(source);
             OutputStream output = getContentResolver().openOutputStream(destination, "wt")) {
            if (output == null) throw new IllegalStateException("No file output");
            byte[] chunk = new byte[8192];
            int count;
            while ((count = input.read(chunk)) != -1) {
                output.write(chunk, 0, count);
                written.update(chunk, 0, count);
                bytesWritten += count;
            }
            output.flush();
        }
        if (bytesWritten != expected)
            throw new IllegalStateException("JSON backup source changed during export");
        MessageDigest actual = MessageDigest.getInstance("SHA-256");
        long bytesRead = 0;
        try (InputStream input = getContentResolver().openInputStream(destination)) {
            if (input == null) throw new IllegalStateException("No destination readback");
            byte[] chunk = new byte[8192];
            int count;
            while ((count = input.read(chunk)) != -1) {
                bytesRead += count;
                if (bytesRead > expected)
                    throw new IllegalStateException("Destination is larger than the JSON backup");
                actual.update(chunk, 0, count);
            }
        }
        if (bytesRead != expected || !matchingSha256(written.digest(), actual.digest()))
            throw new IllegalStateException("JSON backup destination checksum mismatch");
        return bytesWritten;
    }

    private void reportJsonResult(String status, long bytes) {
        runOnUiThread(() -> {
            jsonExportInProgress.set(false);
            String safeStatus = "saved".equals(status) ? "saved" :
                "cancelled".equals(status) ? "cancelled" : "failed";
            if (webView != null) {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('aura-offline-json-save-result'," +
                    "{detail:{status:'" + safeStatus + "',bytes:" + Math.max(0,bytes) + "}}));",
                    null
                );
            }
            showToast("saved".equals(safeStatus) ? "تم حفظ ملف JSON والتحقق من سلامته." :
                "cancelled".equals(safeStatus) ? "أُلغي حفظ ملف JSON." :
                "فشل التحقق من ملف JSON. لا تحذف التطبيق القديم.");
        });
    }

    private static boolean matchingSha256(byte[] first, byte[] second) {
        return MessageDigest.isEqual(first, second);
    }

    private void showToast(String message) {
        runOnUiThread(() ->
            Toast.makeText(OfflineActivity.this, message, Toast.LENGTH_SHORT).show()
        );
    }

    private void clearPendingExport() {
        if (pendingExport != null) {
            pendingExport.delete();
            pendingExport = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent intent) {
        super.onActivityResult(requestCode, resultCode, intent);
        if (requestCode == CHOOSE_BACKUP) {
            if (fileChooser != null) {
                Uri[] selected = null;
                if (resultCode == RESULT_OK && intent != null) {
                    android.content.ClipData clips = intent.getClipData();
                    if (clips != null && clips.getItemCount() > 0 &&
                        clips.getItemCount() <= 60) {
                        selected = new Uri[clips.getItemCount()];
                        for (int index = 0; index < clips.getItemCount(); index++) {
                            selected[index] = clips.getItemAt(index).getUri();
                        }
                    } else if (intent.getData() != null) {
                        selected = new Uri[]{intent.getData()};
                    }
                }
                fileChooser.onReceiveValue(selected);
                fileChooser = null;
            }
        } else if (requestCode == SAVE_ARCHIVE) {
            final File completed = pendingArchive;
            pendingArchive = null;
            final Uri destination = resultCode == RESULT_OK && intent != null
                ? intent.getData() : null;
            if (completed == null || destination == null) {
                if (completed != null) completed.delete();
                reportArchiveResult("cancelled", 0);
            } else {
                // Run all SAF I/O outside the Android UI thread. A provider
                // can truncate a file or return failure only during close.
                new Thread(() -> {
                    long bytesWritten = 0;
                    boolean verified = false;
                    try {
                        MessageDigest writtenDigest = MessageDigest.getInstance("SHA-256");
                        try (InputStream source = new FileInputStream(completed);
                             OutputStream destinationStream =
                                 getContentResolver().openOutputStream(destination, "wt")) {
                            if (destinationStream == null)
                                throw new IllegalStateException("SAF provider returned no output stream");
                            byte[] buffer = new byte[64 * 1024];
                            int read;
                            while ((read = source.read(buffer)) != -1) {
                                destinationStream.write(buffer, 0, read);
                                writtenDigest.update(buffer, 0, read);
                                bytesWritten += read;
                            }
                            destinationStream.flush();
                        }
                        if (bytesWritten != completed.length())
                            throw new IllegalStateException("SAF source length changed during export");

                        // Reopen the actual user-selected document, not the
                        // source cache, and verify a full SHA256 readback.
                        MessageDigest actualDigest = MessageDigest.getInstance("SHA-256");
                        long bytesVerified = 0;
                        try (InputStream readback = getContentResolver().openInputStream(destination)) {
                            if (readback == null)
                                throw new IllegalStateException("SAF provider cannot read back saved file");
                            byte[] buffer = new byte[64 * 1024];
                            int count;
                            while ((count = readback.read(buffer)) != -1) {
                                actualDigest.update(buffer, 0, count);
                                bytesVerified += count;
                            }
                        }
                        verified = bytesWritten == bytesVerified &&
                            matchingSha256(writtenDigest.digest(), actualDigest.digest());
                        if (!verified)
                            throw new IllegalStateException("SAF saved content failed SHA256 comparison");
                    } catch (Exception error) {
                        // Partial provider files are not ever marked saved.
                        // Warn users that SAF may leave a corrupt destination.
                        showToast("فشل التحقق من الملف المحفوظ. لا تحذف التطبيق القديم.");
                    } finally {
                        completed.delete();
                    }
                    if (verified) {
                        reportArchiveResult("saved", bytesWritten);
                        showToast("تم حفظ حزمة Aura Fit والتحقق من سلامتها.");
                    } else {
                        reportArchiveResult("failed", 0);
                    }
                }, "AuraOfflineVerifiedArchiveSave").start();
            }
        } else if (requestCode == SAVE_BACKUP) {
            final File completed = pendingExport;
            pendingExport = null;
            final Uri destination = resultCode == RESULT_OK && intent != null
                ? intent.getData() : null;
            if (resultCode != RESULT_OK) {
                if (completed != null) completed.delete();
                reportJsonResult("cancelled", 0);
            } else if (completed == null || destination == null) {
                if (completed != null) completed.delete();
                reportJsonResult("failed", 0);
            } else {
                new Thread(() -> {
                    long verifiedBytes = 0;
                    try {
                        verifiedBytes = writeVerifiedJsonBackup(completed, destination);
                    } catch (Exception error) {
                        // A provider can leave a partial file; do not report success.
                    } finally {
                        completed.delete();
                    }
                    reportJsonResult(verifiedBytes > 0 ? "saved" : "failed", verifiedBytes);
                }, "AuraOfflineVerifiedJsonSave").start();
            }
        }
    }

    private static boolean isBundledResource(Uri uri) {
        return "https".equals(uri.getScheme())
            && LOCAL_HOST.equals(uri.getHost())
            && uri.getPath() != null
            && uri.getPath().startsWith("/assets/web/")
            && uri.getUserInfo() == null
            && uri.getPort() == -1
            && uri.getQuery() == null;
    }

    private static boolean isAppDocument(Uri uri) {
        return isBundledResource(uri) &&
            "/assets/web/index.html".equals(uri.getPath());
    }

    private static WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "UTF-8",
            new ByteArrayInputStream(new byte[0]));
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        if (pendingExport != null) state.putString(BACKUP_STATE, pendingExport.getAbsolutePath());
        if (pendingArchive != null) state.putString(
            ARCHIVE_PENDING_STATE, pendingArchive.getAbsolutePath()
        );
        webView.saveState(state);
        super.onSaveInstanceState(state);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        synchronized (archiveGuard) {
            clearArchiveStaging();
        }
        if (fileChooser != null) {
            fileChooser.onReceiveValue(null);
            fileChooser = null;
        }
        if (webView != null) {
            webView.stopLoading();
            webView.removeJavascriptInterface("AuraLocalBackup");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
