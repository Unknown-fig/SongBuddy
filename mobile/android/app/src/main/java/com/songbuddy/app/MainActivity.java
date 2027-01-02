package com.songbuddy.app;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.os.Bundle;
import android.os.SystemClock;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    /** Set when the welcome screen's sign-in link launches us. */
    public static final String EXTRA_OPEN_SIGN_IN = "open_sign_in";
    private static final long SIGN_IN_ATTEMPT_TIMEOUT_MS = 20000L;
    private static final String OPEN_SIGN_IN_JS =
            "(function(){try{"
                    + "var w=window,o=document.getElementById('auth-overlay');"
                    + "if(typeof w.openAuthModal!=='function'||!o)return 'waiting';"
                    + "var s=w.__songbuddyWelcomeSignIn;"
                    + "if(s==='opened'&&!o.classList.contains('hidden'))return 'opened';"
                    + "if(s==='pending')return 'pending';"
                    + "w.__songbuddyWelcomeSignIn='pending';"
                    + "var touched=false;"
                    + "o.addEventListener('pointerdown',function(){touched=true;},{capture:true,once:true});"
                    + "o.addEventListener('keydown',function(){touched=true;},{capture:true,once:true});"
                    + "var open=function(){if(touched)return;try{w.openAuthModal();}catch(e){}"
                    + "if(!o.classList.contains('hidden'))w.__songbuddyWelcomeSignIn='opened';};"
                    + "var start=function(){open();var checks=0;"
                    + "var timer=setInterval(function(){checks++;"
                    + "if(touched||checks>20){clearInterval(timer);"
                    + "if(touched){w.__songbuddyWelcomeSignIn=o.classList.contains('hidden')?'dismissed':'opened';}return;}"
                    + "if(o.classList.contains('hidden')){w.__songbuddyWelcomeSignIn='pending';open();}},600);};"
                    + "var c=w.SongBuddyCloud;"
                    + "if(c&&typeof c.init==='function'){Promise.resolve(c.init()).catch(function(){}).then(start);}"
                    + "else{start();}"
                    + "return 'pending';"
                    + "}catch(e){return 'waiting';}})()";

    private boolean pendingOpenSignIn;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(LocalNetworkPlugin.class);
        registerPlugin(PlaybackPlugin.class);
        registerPlugin(AppUpdatePlugin.class);
        registerPlugin(BluetoothDevicesPlugin.class);
        super.onCreate(savedInstanceState);
        hardenWebView();
        EdgeToEdge.enable(this);
        handleSignInIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent != null) {
            setIntent(intent);
        }
        handleSignInIntent(intent);
    }

    private void handleSignInIntent(Intent intent) {
        if (intent == null || !intent.getBooleanExtra(EXTRA_OPEN_SIGN_IN, false)) {
            return;
        }
        intent.removeExtra(EXTRA_OPEN_SIGN_IN);
        if (pendingOpenSignIn) {
            return;
        }
        pendingOpenSignIn = true;
        scheduleOpenSignIn();
    }

    /**
     * The legacy web client is a classic script, so the welcome screen's "Sign in"
     * link waits for the global openAuthModal() hook and calls it once the page is ready.
     */
    private void scheduleOpenSignIn() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            pendingOpenSignIn = false;
            return;
        }
        final long deadline = SystemClock.uptimeMillis() + SIGN_IN_ATTEMPT_TIMEOUT_MS;
        final Runnable[] attempt = new Runnable[1];
        attempt[0] = () -> {
            if (!pendingOpenSignIn || isFinishing() || isDestroyed()) {
                return;
            }
            webView.evaluateJavascript(OPEN_SIGN_IN_JS, value -> {
                if (value != null && (value.contains("opened") || value.contains("dismissed"))) {
                    pendingOpenSignIn = false;
                    return;
                }
                if (pendingOpenSignIn && SystemClock.uptimeMillis() < deadline) {
                    webView.postDelayed(attempt[0], 300L);
                } else {
                    pendingOpenSignIn = false;
                }
            });
        };
        webView.postDelayed(attempt[0], 450L);
    }

    /**
     * The app is served from Capacitor's http://localhost server, so the WebView
     * never needs file:// access. Content access stays enabled because the
     * system file chooser hands content:// URIs to <input type="file"> uploads.
     */
    private void hardenWebView() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            WebSettings settings = webView.getSettings();
            settings.setAllowFileAccess(false);
            settings.setAllowFileAccessFromFileURLs(false);
            settings.setAllowUniversalAccessFromFileURLs(false);
            settings.setGeolocationEnabled(false);
            settings.setSaveFormData(false);
            // WebView rejects navigator.clipboard.readText() ("Read permission denied"),
            // so the search box's Paste button reads the clipboard through this bridge.
            webView.addJavascriptInterface(new ClipboardBridge(), "songBuddyClipboard");
        }
        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        // Debug builds keep DevTools for local QA; release builds expose no remote inspector.
        WebView.setWebContentsDebuggingEnabled(debuggable);
    }

    @Override
    public void setContentView(int layoutResID) {
        if (layoutResID == com.getcapacitor.android.R.layout.capacitor_bridge_layout_main) {
            super.setContentView(R.layout.songbuddy_bridge_layout);
            return;
        }
        super.setContentView(layoutResID);
    }

    /** Exposes the system clipboard's text to the local web UI's Paste button. */
    private final class ClipboardBridge {
        @JavascriptInterface
        public String readText() {
            try {
                ClipboardManager manager = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (manager == null || !manager.hasPrimaryClip()) {
                    return "";
                }
                ClipData clip = manager.getPrimaryClip();
                if (clip == null || clip.getItemCount() == 0) {
                    return "";
                }
                CharSequence text = clip.getItemAt(0).coerceToText(MainActivity.this);
                return text != null ? text.toString() : "";
            } catch (Exception e) {
                return "";
            }
        }
    }
}
