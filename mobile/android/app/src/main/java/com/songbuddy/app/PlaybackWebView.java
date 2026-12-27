package com.songbuddy.app;

import android.content.Context;
import android.util.AttributeSet;
import android.view.View;
import com.getcapacitor.CapacitorWebView;

/**
 * Keeps the WebView's page in the "visible" state while native playback is
 * running. Without this, locking the screen marks the page hidden and the
 * YouTube IFrame player stalls on the vivo/Android 12 WebView even though the
 * foreground service and wake lock are held.
 */
public class PlaybackWebView extends CapacitorWebView {

    public PlaybackWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        if (visibility != View.VISIBLE && PlaybackService.isPlayingNow()) {
            super.onWindowVisibilityChanged(View.VISIBLE);
            return;
        }
        super.onWindowVisibilityChanged(visibility);
    }
}
