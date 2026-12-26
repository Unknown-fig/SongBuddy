package com.songbuddy.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Android 17 (API 37+) Local Network Protection bridge.
 *
 * Apps targeting SDK 37 must hold the runtime ACCESS_LOCAL_NETWORK permission before the
 * WebView can reach LAN addresses (for example a SongBuddy server on 192.168.x.x). On older
 * releases the permission does not exist, so every call resolves as already granted.
 */
@CapacitorPlugin(
    name = "LocalNetwork",
    permissions = {
        @Permission(alias = "localNetwork", strings = { "android.permission.ACCESS_LOCAL_NETWORK" })
    }
)
public class LocalNetworkPlugin extends Plugin {

    private static final int LOCAL_NETWORK_PERMISSION_API = 37;

    private boolean isPermissionRequired() {
        return Build.VERSION.SDK_INT >= LOCAL_NETWORK_PERMISSION_API;
    }

    private boolean isGranted() {
        return !isPermissionRequired() || getPermissionState("localNetwork") == PermissionState.GRANTED;
    }

    private JSObject result() {
        JSObject ret = new JSObject();
        ret.put("granted", isGranted());
        ret.put("required", isPermissionRequired());
        return ret;
    }

    @PluginMethod
    public void check(PluginCall call) {
        call.resolve(result());
    }

    @PluginMethod
    public void request(PluginCall call) {
        if (isGranted()) {
            call.resolve(result());
            return;
        }
        requestPermissionForAlias("localNetwork", call, "localNetworkCallback");
    }

    @PermissionCallback
    private void localNetworkCallback(PluginCall call) {
        call.resolve(result());
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.fromParts("package", getContext().getPackageName(), null));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception ex) {
            call.reject("Could not open app settings", ex);
        }
    }
}
