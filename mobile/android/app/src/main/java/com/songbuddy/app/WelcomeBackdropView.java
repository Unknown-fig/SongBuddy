package com.songbuddy.app;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.Shader;
import android.util.AttributeSet;
import android.widget.FrameLayout;
import androidx.annotation.Nullable;

/**
 * Full-screen welcome backdrop: deep indigo wash with two soft colour glows.
 * It is a FrameLayout so it can host the scrolling-free welcome column directly.
 */
public class WelcomeBackdropView extends FrameLayout {

    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

    public WelcomeBackdropView(Context context) {
        super(context);
        init();
    }

    public WelcomeBackdropView(Context context, @Nullable AttributeSet attrs) {
        super(context, attrs);
        init();
    }

    public WelcomeBackdropView(Context context, @Nullable AttributeSet attrs, int defStyleAttr) {
        super(context, attrs, defStyleAttr);
        init();
    }

    private void init() {
        setWillNotDraw(false);
    }

    @Override
    protected void onDraw(Canvas canvas) {
        float w = getWidth();
        float h = getHeight();
        if (w <= 0 || h <= 0) {
            super.onDraw(canvas);
            return;
        }

        paint.setShader(new LinearGradient(
                0f, 0f, w * 0.25f, h,
                new int[] { Color.parseColor("#241A56"), Color.parseColor("#1B1546"), Color.parseColor("#120E2E") },
                new float[] { 0f, 0.52f, 1f },
                Shader.TileMode.CLAMP));
        canvas.drawRect(0f, 0f, w, h, paint);

        paint.setShader(new RadialGradient(
                w * 0.86f, h * 0.18f, w * 0.56f,
                new int[] { Color.parseColor("#2AFF5C9A"), Color.parseColor("#0AFF5C9A"), Color.TRANSPARENT },
                new float[] { 0f, 0.45f, 1f },
                Shader.TileMode.CLAMP));
        canvas.drawRect(0f, 0f, w, h, paint);

        paint.setShader(new RadialGradient(
                w * 0.10f, h * 0.8f, w * 0.66f,
                new int[] { Color.parseColor("#247C5CFF"), Color.parseColor("#0A7C5CFF"), Color.TRANSPARENT },
                new float[] { 0f, 0.5f, 1f },
                Shader.TileMode.CLAMP));
        canvas.drawRect(0f, 0f, w, h, paint);

        paint.setShader(null);
        super.onDraw(canvas);
    }
}
