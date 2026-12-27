package com.songbuddy.app;

import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Capacitor bridge for the native playback session.
 *
 * JS calls start/update/stop to drive the foreground service and notification.
 * Native notification, lock-screen, headset, and screen events arrive back in JS
 * as "action" listener events: { action, positionMs }.
 */
@CapacitorPlugin(
    name = "Playback",
    permissions = {
        @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" })
    }
)
public class PlaybackPlugin extends Plugin implements PlaybackService.ActionSink {

    private static final int POST_NOTIFICATIONS_API = 33;

    private boolean notificationsGranted() {
        if (Build.VERSION.SDK_INT < POST_NOTIFICATIONS_API) return true;
        return getPermissionState("notifications") == PermissionState.GRANTED;
    }

    private PlaybackService.State readState(PluginCall call) {
        PlaybackService.State state = new PlaybackService.State();
        JSObject data = call != null ? call.getData() : null;
        if (data == null) return state;
        state.title = data.optString("title", "");
        state.artist = data.optString("artist", "");
        state.album = data.optString("album", "");
        state.artworkUrl = data.optString("artworkUrl", "");
        state.durationMs = data.optLong("durationMs", 0L);
        state.positionMs = data.optLong("positionMs", 0L);
        state.playing = data.optBoolean("isPlaying", false);
        return state;
    }

    private JSObject statusObject() {
        JSObject ret = new JSObject();
        ret.put("active", PlaybackService.isActive());
        ret.put("playing", PlaybackService.isPlayingNow());
        ret.put("positionMs", PlaybackService.getPositionMsNow());
        ret.put("notificationPermission", notificationsGranted());
        return ret;
    }

    @Override
    public void load() {
        PlaybackService.setActionSink(this);
        android.util.Log.d(PlaybackService.TAG, "PlaybackPlugin loaded; action sink attached");
    }

    @Override
    protected void handleOnDestroy() {
        android.util.Log.d(PlaybackService.TAG, "PlaybackPlugin destroyed; detaching action sink");
        PlaybackService.detachActionSink(this);
        try {
            if (getContext() != null) {
                PlaybackService.stopFromPlugin(getContext());
            }
        } catch (Exception ignored) {
        }
        super.handleOnDestroy();
    }

    @Override
    public void onPlaybackAction(String action, long positionMs) {
        if (action == null || action.isEmpty()) return;
        try {
            JSObject data = new JSObject();
            data.put("action", action);
            data.put("positionMs", positionMs);
            android.util.Log.d(PlaybackService.TAG, "Dispatching action to JS: " + action + " @" + positionMs);
            notifyListeners("action", data);
        } catch (Exception e) {
            android.util.Log.w(PlaybackService.TAG, "Action dispatch failed", e);
        }
    }

    @PluginMethod
    public void start(PluginCall call) {
        PlaybackService.startOrUpdate(getContext(), readState(call));
        call.resolve(statusObject());
    }

    @PluginMethod
    public void update(PluginCall call) {
        PlaybackService.update(getContext(), readState(call));
        call.resolve(statusObject());
    }

    @PluginMethod
    public void stop(PluginCall call) {
        PlaybackService.stopFromPlugin(getContext());
        JSObject ret = new JSObject();
        ret.put("active", false);
        ret.put("playing", false);
        ret.put("positionMs", 0);
        ret.put("notificationPermission", notificationsGranted());
        call.resolve(ret);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(statusObject());
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (notificationsGranted()) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
    }

    @PermissionCallback
    private void notificationPermissionCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", notificationsGranted());
        call.resolve(ret);
    }
}
