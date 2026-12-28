package com.songbuddy.app;

import android.content.pm.ApplicationInfo;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(LocalNetworkPlugin.class);
        registerPlugin(PlaybackPlugin.class);
        registerPlugin(AppUpdatePlugin.class);
        registerPlugin(BluetoothDevicesPlugin.class);
        super.onCreate(savedInstanceState);
        hardenWebView();
        EdgeToEdge.enable(this);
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
}
