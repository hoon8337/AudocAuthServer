package com.audoc.authsv;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

public class MainActivity extends Activity {
    private static final String APP_VER = "5.0.1";
    private static final String BASE_PWA_URL = "https://hoon8337.github.io/AudocAuthServer/";
    private static final String VERSION_JSON_URL = "https://hoon8337.github.io/AudocAuthServer/version.json";
    private static final int FILE_CHOOSER_REQ = 1001;

    private FrameLayout rootContainer;
    private WebView webView;
    private ValueCallback<Uri[]> fileCallback;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private long activeOtaDownloadId = -1L;
    private String pendingOtaApkUrl = null;
    private String pendingOtaVer = null;
    private boolean otaReceiverRegistered = false;

    private String buildOtaStartUrl() {
        return BASE_PWA_URL + "?app=apk&ota=1&v=" + APP_VER + "&t=" + System.currentTimeMillis();
    }

    private static int compareSemver(String a, String b) {
        try {
            String[] pa = a.replaceFirst("^[vV]", "").split("\\.");
            String[] pb = b.replaceFirst("^[vV]", "").split("\\.");
            int len = Math.max(pa.length, pb.length);
            for (int i = 0; i < len; i++) {
                int na = (i < pa.length) ? Integer.parseInt(pa[i].replaceAll("[^0-9]", "")) : 0;
                int nb = (i < pb.length) ? Integer.parseInt(pb[i].replaceAll("[^0-9]", "")) : 0;
                if (na != nb) return na - nb;
            }
        } catch (Exception ignored) {}
        return 0;
    }

    private final BroadcastReceiver otaDownloadReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null) return;
            long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L);
            if (id != -1L && id == activeOtaDownloadId) {
                activeOtaDownloadId = -1L;
                installDownloadedApk(id);
            }
        }
    };

    private void registerOtaReceiver() {
        if (otaReceiverRegistered) return;
        try {
            IntentFilter filter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(otaDownloadReceiver, filter, Context.RECEIVER_EXPORTED);
            } else {
                registerReceiver(otaDownloadReceiver, filter);
            }
            otaReceiverRegistered = true;
        } catch (Exception ignored) {}
    }

    private void installDownloadedApk(long downloadId) {
        try {
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) return;
            Uri apkUri = dm.getUriForDownloadedFile(downloadId);
            if (apkUri == null) {
                Toast.makeText(this, "다운로드 파일을 찾지 못해 브라우저로 엽니다.", Toast.LENGTH_SHORT).show();
                if (pendingOtaApkUrl != null) {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(pendingOtaApkUrl)));
                }
                return;
            }
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(installIntent);
        } catch (Exception e) {
            Toast.makeText(this, "설치 화면 열기 실패 — 다운로드 링크로 이동합니다.", Toast.LENGTH_LONG).show();
            if (pendingOtaApkUrl != null) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(pendingOtaApkUrl)));
                } catch (Exception ignored) {}
            }
        }
    }

    private void startNativeApkOtaDownload(final String apkUrl, final String targetVer) {
        if (apkUrl == null || apkUrl.trim().isEmpty()) {
            Toast.makeText(this, "업데이트 다운로드 URL이 없습니다.", Toast.LENGTH_SHORT).show();
            return;
        }
        pendingOtaApkUrl = apkUrl.trim();
        pendingOtaVer = (targetVer != null && !targetVer.trim().isEmpty()) ? targetVer.trim() : "latest";

        // Android 8+ 출처를 알 수 없는 앱 설치 권한 확인 및 자동 안내
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                if (!getPackageManager().canRequestPackageInstalls()) {
                    new AlertDialog.Builder(MainActivity.this)
                        .setTitle("OTA 업데이트 권한 필요")
                        .setMessage("앱 안에서 바로 최신 버전(v" + pendingOtaVer + ")을 설치하려면 '출처를 알 수 없는 앱 설치' 허용이 필요합니다.\n설정에서 허용 후 돌아오면 자동 설치됩니다.")
                        .setPositiveButton("설정으로 이동", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                try {
                                    Intent intent = new Intent(
                                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                        Uri.parse("package:" + getPackageName())
                                    );
                                    startActivity(intent);
                                } catch (Exception ex) {
                                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(pendingOtaApkUrl)));
                                }
                            }
                        })
                        .setNegativeButton("브라우저로 받기", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(pendingOtaApkUrl)));
                            }
                        })
                        .show();
                    return;
                }
            } catch (Exception ignored) {}
        }

        try {
            registerOtaReceiver();
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(pendingOtaApkUrl)));
                return;
            }
            String fileName = "AuDoc_Auth_Server_v" + pendingOtaVer + ".apk";
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(pendingOtaApkUrl));
            req.setTitle("오독인증서버 v" + pendingOtaVer + " OTA 업데이트");
            req.setDescription("최신 APK를 다운로드하는 중입니다...");
            req.setMimeType("application/vnd.android.package-archive");
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            req.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, fileName);
            activeOtaDownloadId = dm.enqueue(req);
            Toast.makeText(this, "v" + pendingOtaVer + " OTA 다운로드 시작! 완료되면 설치 화면이 자동으로 열립니다.", Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(pendingOtaApkUrl)));
            } catch (Exception ignored) {}
        }
    }

    private void checkNativeOtaAsync(final boolean showIfLatest) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                try {
                    URL url = new URL(VERSION_JSON_URL + "?t=" + System.currentTimeMillis());
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(8000);
                    conn.setReadTimeout(8000);
                    conn.setUseCaches(false);
                    conn.setRequestProperty("Cache-Control", "no-cache");
                    if (conn.getResponseCode() != 200) return;

                    BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), "UTF-8"));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = br.readLine()) != null) sb.append(line);
                    br.close();

                    JSONObject obj = new JSONObject(sb.toString());
                    final String latestVer = obj.optString("version", obj.optString("latest_version", APP_VER)).replaceFirst("^[vV]", "");
                    final String notes = obj.optString("releaseNotes", obj.optString("release_notes", "최신 기능 및 안정성 업데이트"));
                    String apkUrl = obj.optString("apk_download_url", "");
                    if (apkUrl.isEmpty()) {
                        String apkName = obj.optString("apkFileName", "AuDoc_Auth_Server_v" + latestVer + ".apk");
                        apkUrl = "https://github.com/hoon8337/AudocAuthServer/releases/download/v" + latestVer + "/" + apkName;
                    }
                    final String finalApkUrl = apkUrl;

                    if (compareSemver(latestVer, APP_VER) > 0) {
                        mainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                if (isFinishing()) return;
                                new AlertDialog.Builder(MainActivity.this)
                                    .setTitle("오독인증서버 v" + latestVer + " OTA 업데이트")
                                    .setMessage("현재 버전: v" + APP_VER + "\n최신 버전: v" + latestVer + "\n\n" + notes)
                                    .setPositiveButton("지금 OTA 업데이트", new DialogInterface.OnClickListener() {
                                        @Override
                                        public void onClick(DialogInterface dialog, int which) {
                                            startNativeApkOtaDownload(finalApkUrl, latestVer);
                                        }
                                    })
                                    .setNegativeButton("나중에", null)
                                    .show();
                            }
                        });
                    } else if (showIfLatest) {
                        mainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                Toast.makeText(MainActivity.this, "현재 최신 버전(v" + APP_VER + ")입니다.", Toast.LENGTH_SHORT).show();
                            }
                        });
                    }
                } catch (Exception ignored) {
                } finally {
                    if (conn != null) {
                        try { conn.disconnect(); } catch (Exception ignored) {}
                    }
                }
            }
        }).start();
    }

    public class AndroidOtaBridge {
        @JavascriptInterface
        public String getNativeVersion() {
            return APP_VER;
        }

        @JavascriptInterface
        public boolean isOtaSupported() {
            return true;
        }

        @JavascriptInterface
        public void checkUpdate() {
            checkNativeOtaAsync(true);
        }

        @JavascriptInterface
        public void installUpdate(final String apkUrl, final String targetVer) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    startNativeApkOtaDownload(apkUrl, targetVer);
                }
            });
        }

        @JavascriptInterface
        public void reloadLatestWeb() {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (webView != null) {
                        webView.clearCache(true);
                        webView.loadUrl(buildOtaStartUrl());
                    }
                }
            });
        }
    }

    private void initWebView() {
        rootContainer = new FrameLayout(this);
        rootContainer.setBackgroundColor(Color.parseColor("#0F172A"));
        rootContainer.setFitsSystemWindows(true);

        WebView.setWebContentsDebuggingEnabled(true);
        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#F8FAFC"));
        webView.setFocusable(true);
        webView.setFocusableInTouchMode(true);
        webView.setClickable(true);
        webView.setLongClickable(true);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        rootContainer.addView(webView);
        setContentView(rootContainer);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT_WATCH) {
            rootContainer.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
                @Override
                public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                    int top = insets.getSystemWindowInsetTop();
                    int bottom = insets.getSystemWindowInsetBottom();
                    int left = insets.getSystemWindowInsetLeft();
                    int right = insets.getSystemWindowInsetRight();
                    v.setPadding(left, top, right, bottom);
                    return insets.consumeSystemWindowInsets();
                }
            });
        }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            cm.setAcceptThirdPartyCookies(webView, true);
        }

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setSupportMultipleWindows(false);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setSupportZoom(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        // OTA 실시간 반영 우선: 캐시 대신 네트워크 최신본 우선 사용
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        }

        // JS <-> Android 네이티브 OTA 브릿지 등록
        webView.addJavascriptInterface(new AndroidOtaBridge(), "AuDocAndroidOTA");

        try {
            SharedPreferences prefs = getSharedPreferences("audoc_auth_prefs", MODE_PRIVATE);
            String lastVer = prefs.getString("last_ver", "");
            if (!APP_VER.equals(lastVer)) {
                webView.clearCache(true);
                prefs.edit().putString("last_ver", APP_VER).apply();
            }
        } catch (Exception ignored) {}

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith("http://") || url.startsWith("https://")) {
                    if (url.endsWith(".apk")) {
                        startNativeApkOtaDownload(url, "latest");
                        return true;
                    }
                    if (url.contains("github.com") && url.contains("/releases/")) {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                        return true;
                    }
                    return false;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                } catch (Exception ignored) {}
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                try {
                    view.requestFocus();
                } catch (Exception ignored) {}
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    String html = "<!doctype html><html><body style='margin:0;background:#0F172A;color:#F8FAFC;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center;padding:24px;'>"
                        + "<div><h2 style='margin:0 0 10px'>인증서버 연결 지연</h2>"
                        + "<p style='color:#94A3B8;font-size:14px;margin:0 0 18px'>네트워크 상태를 확인하고 다시 시도해 주세요.</p>"
                        + "<button onclick=\"location.href='" + buildOtaStartUrl() + "'\" style='background:#2563EB;color:#fff;border:none;border-radius:10px;padding:12px 22px;font-size:15px;font-weight:bold'>다시 접속</button></div></body></html>";
                    view.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                try {
                    if (webView != null) {
                        webView.destroy();
                        webView = null;
                    }
                    initWebView();
                } catch (Exception ignored) {}
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = filePathCallback;
                try {
                    startActivityForResult(params.createIntent(), FILE_CHOOSER_REQ);
                    return true;
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
                try {
                    new AlertDialog.Builder(MainActivity.this)
                        .setTitle("오독인증서버")
                        .setMessage(message)
                        .setPositiveButton("확인", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface dialog, int which) { result.confirm(); }
                        })
                        .setCancelable(false)
                        .show();
                    return true;
                } catch (Exception e) {
                    result.confirm();
                    return true;
                }
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
                try {
                    new AlertDialog.Builder(MainActivity.this)
                        .setTitle("오독인증서버")
                        .setMessage(message)
                        .setPositiveButton("확인", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface dialog, int which) { result.confirm(); }
                        })
                        .setNegativeButton("취소", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface dialog, int which) { result.cancel(); }
                        })
                        .setCancelable(false)
                        .show();
                    return true;
                } catch (Exception e) {
                    result.cancel();
                    return true;
                }
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String ua, String cd, String mime, long len) {
                if (url != null && url.endsWith(".apk")) {
                    startNativeApkOtaDownload(url, "latest");
                    return;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                } catch (Exception ignored) {}
            }
        });

        webView.requestFocus();
        webView.loadUrl(buildOtaStartUrl());
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            getWindow().setStatusBarColor(Color.parseColor("#0F172A"));
            getWindow().setNavigationBarColor(Color.parseColor("#FFFFFF"));
        }
        initWebView();
        // 앱 시작 2.5초 후 자동으로 네이티브 APK OTA 버전 확인
        mainHandler.postDelayed(new Runnable() {
            @Override
            public void run() {
                checkNativeOtaAsync(false);
            }
        }, 2500);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
            webView.requestFocus();
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.onPause();
        }
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (otaReceiverRegistered) {
            try {
                unregisterReceiver(otaDownloadReceiver);
            } catch (Exception ignored) {}
            otaReceiverRegistered = false;
        }
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQ && fileCallback != null) {
            Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            fileCallback.onReceiveValue(results);
            fileCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
