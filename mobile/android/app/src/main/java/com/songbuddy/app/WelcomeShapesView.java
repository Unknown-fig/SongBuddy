package com.songbuddy.app;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Typeface;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.AttributeSet;
import android.view.View;
import android.view.animation.LinearInterpolator;
import androidx.annotation.Nullable;
import java.util.ArrayList;
import java.util.List;

/**
 * The welcome screen's 3x3 tile garden. Every tile is drawn from a 120-point
 * radial contour that morphs between organic shapes on a staggered timeline.
 * The centre tile carries the SongBuddy waveform mark.
 */
public class WelcomeShapesView extends View {

    private static final int SAMPLES = 120;
    private static final float MORPH_FRACTION = 0.17f;
    private static final double TWO_PI = Math.PI * 2.0;
    private static final long STATIC_FRAME_MS = 2400L;

    private static final int BONE = 0xFFF1ECFF;
    private static final int VIOLET = 0xFF6C52E3;
    private static final int CORAL = 0xFFFF7597;
    private static final int CYAN = 0xFF3ADCF8;
    private static final int PINK = 0xFFFF5E9E;
    private static final int PEACH = 0xFFFFB294;
    private static final int BLUE = 0xFF6E89FF;
    private static final int LAVENDER = 0xFFCBC1FF;
    private static final int TILE_DARK = 0xFF1D173D;
    private static final int TILE_DARK_2 = 0xFF1C1839;

    private enum ShapeKind {
        CIRCLE,
        FLOWER8,
        FLOWER6,
        HEART,
        SQUIRCLE,
        SQUIRCLE_SOFT,
        STARBURST,
        BLOB,
        DIAMOND
    }

    private static final float[][] SHAPES = new float[ShapeKind.values().length][];

    static {
        for (ShapeKind kind : ShapeKind.values()) {
            SHAPES[kind.ordinal()] = buildShape(kind);
        }
    }

    private static final class Layer {
        final int cell;
        final int color;
        final float scale;
        final float dx;
        final float dy;
        final float rotation;
        final float wobble;
        final long periodMs;
        final long offsetMs;
        final ShapeKind[] kinds;

        Layer(int cell, int color, float scale, float dx, float dy, float rotation, float wobble,
              long periodMs, long offsetMs, ShapeKind... kinds) {
            this.cell = cell;
            this.color = color;
            this.scale = scale;
            this.dx = dx;
            this.dy = dy;
            this.rotation = rotation;
            this.wobble = wobble;
            this.periodMs = periodMs;
            this.offsetMs = offsetMs;
            this.kinds = kinds;
        }
    }

    private final List<Layer>[] layersByCell;
    private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint markPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path shapePath = new Path();
    private final Path clipPath = new Path();
    private final Path markPath = new Path();
    private final float[] scratch = new float[SAMPLES * 2];

    private ValueAnimator animator;
    private long tickStartMs;
    private long timeBaseMs;

    @SuppressWarnings("unchecked")
    public WelcomeShapesView(Context context) {
        this(context, null);
    }

    @SuppressWarnings("unchecked")
    public WelcomeShapesView(Context context, @Nullable AttributeSet attrs) {
        this(context, attrs, 0);
    }

    @SuppressWarnings("unchecked")
    public WelcomeShapesView(Context context, @Nullable AttributeSet attrs, int defStyleAttr) {
        super(context, attrs, defStyleAttr);
        layersByCell = new List[9];
        for (int i = 0; i < layersByCell.length; i++) {
            layersByCell[i] = new ArrayList<>();
        }
        buildCells();

        fillPaint.setStyle(Paint.Style.FILL);
        markPaint.setStyle(Paint.Style.STROKE);
        markPaint.setStrokeWidth(5.6f);
        markPaint.setStrokeCap(Paint.Cap.ROUND);
        markPaint.setStrokeJoin(Paint.Join.ROUND);
        markPaint.setColor(0xFF1A1338);
        buildMarkPath();
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }

    private void buildCells() {
        // Row 1
        add(0, new Layer(0, BONE, 1.00f, 0f, 0f, 0f, 0f, 5800, 0,
                ShapeKind.FLOWER8, ShapeKind.CIRCLE, ShapeKind.BLOB, ShapeKind.FLOWER6));
        add(0, new Layer(0, VIOLET, 0.72f, 0.07f, 0.05f, -8f, 9f, 4600, 1400,
                ShapeKind.HEART, ShapeKind.FLOWER8, ShapeKind.SQUIRCLE_SOFT, ShapeKind.BLOB));
        add(0, new Layer(0, CORAL, 0.35f, -0.26f, 0.27f, -14f, 7f, 5200, 900,
                ShapeKind.HEART, ShapeKind.SQUIRCLE_SOFT, ShapeKind.HEART));

        add(1, new Layer(1, 0xFF4C38A8, 0.96f, 0f, 0.01f, 0f, 0f, 5600, 700,
                ShapeKind.HEART, ShapeKind.FLOWER8, ShapeKind.FLOWER6, ShapeKind.HEART));

        add(2, new Layer(2, 0xFF3A2C88, 0.96f, 0f, 0f, 0f, 0f, 5600, 2100,
                ShapeKind.HEART, ShapeKind.FLOWER8, ShapeKind.SQUIRCLE_SOFT, ShapeKind.DIAMOND));

        // Row 2
        add(3, new Layer(3, 0xFF34277A, 0.99f, 0f, 0f, 0f, 0f, 5200, 1700,
                ShapeKind.FLOWER8, ShapeKind.FLOWER6, ShapeKind.SQUIRCLE_SOFT, ShapeKind.BLOB));

        add(4, new Layer(4, BONE, 1.05f, 0f, 0f, 0f, 0f, 5600, 500,
                ShapeKind.FLOWER8, ShapeKind.FLOWER6, ShapeKind.CIRCLE, ShapeKind.SQUIRCLE_SOFT, ShapeKind.BLOB));

        // Middle-right tile: dark rounded square, cyan blob, pink starburst.
        add(5, new Layer(5, TILE_DARK, 1.03f, 0f, 0f, 0f, 0f, 6000, 0, ShapeKind.SQUIRCLE));
        add(5, new Layer(5, CYAN, 0.48f, -0.27f, 0.29f, 0f, 0f, 4200, 300,
                ShapeKind.BLOB, ShapeKind.SQUIRCLE_SOFT, ShapeKind.CIRCLE, ShapeKind.SQUIRCLE_SOFT));
        add(5, new Layer(5, PINK, 0.64f, 0.16f, 0f, 8f, 6f, 3600, 0, ShapeKind.STARBURST));

        // Row 3
        add(6, new Layer(6, LAVENDER, 0.96f, 0f, 0f, 0f, 0f, 5400, 1000,
                ShapeKind.SQUIRCLE, ShapeKind.SQUIRCLE_SOFT, ShapeKind.FLOWER8, ShapeKind.DIAMOND));

        // Bottom-middle tile: dark rounded square, blue blob, peach pebble.
        add(7, new Layer(7, TILE_DARK_2, 1.03f, 0f, 0f, 0f, 0f, 6000, 0, ShapeKind.SQUIRCLE));
        add(7, new Layer(7, BLUE, 0.72f, 0.16f, 0.11f, 0f, 0f, 4600, 600,
                ShapeKind.BLOB, ShapeKind.FLOWER6, ShapeKind.HEART, ShapeKind.CIRCLE));
        add(7, new Layer(7, PEACH, 0.38f, -0.25f, 0.29f, 0f, 0f, 4800, 1500,
                ShapeKind.BLOB, ShapeKind.SQUIRCLE_SOFT, ShapeKind.HEART));

        add(8, new Layer(8, 0xFF4B389F, 0.95f, 0f, 0f, 0f, 0f, 5600, 2800,
                ShapeKind.CIRCLE, ShapeKind.FLOWER8, ShapeKind.BLOB, ShapeKind.SQUIRCLE_SOFT));
    }

    private void add(int cell, Layer layer) {
        layersByCell[cell].add(layer);
    }

    private void buildMarkPath() {
        markPath.moveTo(13f, 36.5f);
        markPath.cubicTo(18.2f, 36.5f, 18.0f, 24.0f, 23.2f, 24.0f);
        markPath.cubicTo(28.4f, 24.0f, 28.0f, 42.5f, 33.2f, 42.5f);
        markPath.cubicTo(38.4f, 42.5f, 38.2f, 17.5f, 43.4f, 17.5f);
        markPath.cubicTo(48.6f, 17.5f, 48.2f, 30.0f, 53.4f, 30.0f);
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        float width = getWidth();
        float height = getHeight();
        if (width <= 0f || height <= 0f) {
            return;
        }

        final float gapRatio = 0.16f;
        final float cell = (float) (Math.min(width, height) * 0.985 / (3.0 + 2.0 * gapRatio));
        final float gap = cell * gapRatio;
        final float pitch = cell + gap;
        final float gridSize = cell * 3f + gap * 2f;
        final float gridLeft = (width - gridSize) / 2f;
        final float gridTop = (height - gridSize) / 2f;
        final long nowMs = currentFrameTimeMs();

        for (int cellIndex = 0; cellIndex < 9; cellIndex++) {
            int col = cellIndex % 3;
            int row = cellIndex / 3;
            float cx = gridLeft + col * pitch + cell / 2f;
            float cy = gridTop + row * pitch + cell / 2f;

            boolean clipped = cellIndex == 5 || cellIndex == 7;
            canvas.save();
            if (clipped) {
                clipPath.reset();
                float radius = cell * 0.22f;
                clipPath.addRoundRect(cx - cell / 2f, cy - cell / 2f, cx + cell / 2f, cy + cell / 2f,
                        radius, radius, Path.Direction.CW);
                canvas.clipPath(clipPath);
            }

            for (Layer layer : layersByCell[cellIndex]) {
                drawLayer(canvas, layer, cx, cy, cell, nowMs);
            }

            if (cellIndex == 4) {
                drawMark(canvas, cx, cy, cell);
            }
            canvas.restore();
        }
    }

    private void drawLayer(Canvas canvas, Layer layer, float cx, float cy, float cell, long nowMs) {
        int count = layer.kinds.length;
        float[] from = SHAPES[layer.kinds[0].ordinal()];
        float[] to = from;

        double cycle = (((nowMs + layer.offsetMs) % layer.periodMs) + layer.periodMs) % layer.periodMs;
        float phase = (float) (cycle / (double) layer.periodMs);
        if (count > 1) {
            float pos = phase * count;
            int index = Math.min((int) pos, count - 1);
            float local = pos - index;
            from = SHAPES[layer.kinds[index].ordinal()];
            to = SHAPES[layer.kinds[(index + 1) % count].ordinal()];
            float mix = local < MORPH_FRACTION ? smooth(local / MORPH_FRACTION) : 1f;
            for (int i = 0; i < SAMPLES * 2; i++) {
                scratch[i] = from[i] + (to[i] - from[i]) * mix;
            }
        } else {
            System.arraycopy(from, 0, scratch, 0, SAMPLES * 2);
        }

        shapePath.reset();
        shapePath.moveTo(scratch[0], scratch[1]);
        for (int i = 1; i < SAMPLES; i++) {
            shapePath.lineTo(scratch[i * 2], scratch[i * 2 + 1]);
        }
        shapePath.close();

        float breathe = 1f + 0.014f * (float) Math.sin(TWO_PI * (phase + layer.offsetMs * 0.00013));
        float rotation = layer.rotation;
        if (layer.wobble != 0f) {
            rotation += layer.wobble * (float) Math.sin(TWO_PI * phase);
        }

        canvas.save();
        canvas.translate(cx + layer.dx * cell, cy + layer.dy * cell);
        canvas.rotate(rotation);
        float scale = cell * 0.5f * layer.scale * breathe;
        canvas.scale(scale, scale);
        fillPaint.setColor(layer.color);
        canvas.drawPath(shapePath, fillPaint);
        canvas.restore();
    }

    private void drawMark(Canvas canvas, float cx, float cy, float cell) {
        float scale = cell * 0.64f / 64f;
        canvas.save();
        canvas.translate(cx, cy);
        canvas.scale(scale, scale);
        canvas.translate(-33.0f, -30.0f);
        canvas.drawPath(markPath, markPaint);
        canvas.restore();
    }

    private static float smooth(float t) {
        return t * t * (3f - 2f * t);
    }

    // ---------------------------------------------------------------------
    // Shape construction
    // ---------------------------------------------------------------------

    private static float[] buildShape(ShapeKind kind) {
        double[] xs = new double[SAMPLES];
        double[] ys = new double[SAMPLES];

        for (int i = 0; i < SAMPLES; i++) {
            double theta = TWO_PI * i / SAMPLES;
            double x;
            double y;
            switch (kind) {
                case CIRCLE:
                    x = Math.cos(theta);
                    y = Math.sin(theta);
                    break;
                case FLOWER8:
                    x = Math.cos(theta);
                    y = Math.sin(theta);
                    double r8 = 1.0 - 0.28 * (1.0 - Math.pow(0.5 + 0.5 * Math.cos(8.0 * theta), 0.62));
                    x *= r8;
                    y *= r8;
                    break;
                case FLOWER6:
                    x = Math.cos(theta);
                    y = Math.sin(theta);
                    double r6 = 1.0 - 0.26 * (1.0 - Math.pow(0.5 + 0.5 * Math.cos(6.0 * theta), 0.62));
                    x *= r6;
                    y *= r6;
                    break;
                case HEART: {
                    // Classic cardioid-like heart, started on the right side so it morphs cleanly from round shapes.
                    double t = theta + Math.PI / 2.0;
                    double hx = 16.0 * Math.pow(Math.sin(t), 3.0);
                    double hy = 13.0 * Math.cos(t) - 5.0 * Math.cos(2.0 * t)
                            - 2.0 * Math.cos(3.0 * t) - Math.cos(4.0 * t);
                    x = hx;
                    y = -hy;
                    break;
                }
                case SQUIRCLE: {
                    double c = Math.cos(theta);
                    double s = Math.sin(theta);
                    double exponent = 2.0 / 4.4;
                    x = Math.signum(c) * Math.pow(Math.abs(c), exponent);
                    y = Math.signum(s) * Math.pow(Math.abs(s), exponent);
                    break;
                }
                case SQUIRCLE_SOFT: {
                    double c = Math.cos(theta);
                    double s = Math.sin(theta);
                    double exponent = 2.0 / 2.9;
                    x = Math.signum(c) * Math.pow(Math.abs(c), exponent);
                    y = Math.signum(s) * Math.pow(Math.abs(s), exponent);
                    break;
                }
                case STARBURST: {
                    double spikes = 12.0;
                    double spikePhase = (theta * spikes / TWO_PI) % 1.0;
                    double r = 0.46 + (1.0 - 0.46) * Math.abs(2.0 * spikePhase - 1.0);
                    x = r * Math.cos(theta);
                    y = r * Math.sin(theta);
                    break;
                }
                case BLOB: {
                    double r = 1.0
                            + 0.11 * Math.sin(2.0 * theta + 0.6)
                            + 0.075 * Math.cos(3.0 * theta - 0.4)
                            + 0.035 * Math.sin(5.0 * theta + 0.2);
                    x = r * Math.cos(theta);
                    y = r * Math.sin(theta);
                    break;
                }
                case DIAMOND:
                default: {
                    double c = Math.cos(theta);
                    double s = Math.sin(theta);
                    double exponent = 2.0 / 1.45;
                    x = Math.signum(c) * Math.pow(Math.abs(c), exponent);
                    y = Math.signum(s) * Math.pow(Math.abs(s), exponent);
                    break;
                }
            }
            xs[i] = x;
            ys[i] = y;
        }

        double minX = Double.MAX_VALUE;
        double maxX = -Double.MAX_VALUE;
        double minY = Double.MAX_VALUE;
        double maxY = -Double.MAX_VALUE;
        for (int i = 0; i < SAMPLES; i++) {
            minX = Math.min(minX, xs[i]);
            maxX = Math.max(maxX, xs[i]);
            minY = Math.min(minY, ys[i]);
            maxY = Math.max(maxY, ys[i]);
        }
        double centerX = (minX + maxX) / 2.0;
        double centerY = (minY + maxY) / 2.0;
        double extent = Math.max(maxX - minX, maxY - minY) / 2.0;
        if (extent <= 0.0) {
            extent = 1.0;
        }

        float[] points = new float[SAMPLES * 2];
        for (int i = 0; i < SAMPLES; i++) {
            points[i * 2] = (float) ((xs[i] - centerX) / extent);
            points[i * 2 + 1] = (float) ((ys[i] - centerY) / extent);
        }
        return points;
    }

    // ---------------------------------------------------------------------
    // Motion lifecycle
    // ---------------------------------------------------------------------

    /** True when the system animator scale is set to "off". */
    public static boolean reducedMotion(Context context) {
        try {
            float scale = Settings.Global.getFloat(
                    context.getContentResolver(), Settings.Global.ANIMATOR_DURATION_SCALE, 1f);
            return scale == 0f;
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean motionEnabled() {
        return !reducedMotion(getContext());
    }

    private long currentFrameTimeMs() {
        if (!motionEnabled()) {
            return STATIC_FRAME_MS;
        }
        if (animator != null) {
            return timeBaseMs + (SystemClock.uptimeMillis() - tickStartMs);
        }
        return timeBaseMs;
    }

    private void startTicker() {
        if (!motionEnabled() || animator != null) {
            return;
        }
        tickStartMs = SystemClock.uptimeMillis();
        animator = ValueAnimator.ofFloat(0f, 1f);
        animator.setDuration(1000L);
        animator.setRepeatCount(ValueAnimator.INFINITE);
        animator.setInterpolator(new LinearInterpolator());
        animator.addUpdateListener(animation -> invalidate());
        animator.start();
    }

    private void stopTicker() {
        if (animator == null) {
            return;
        }
        timeBaseMs += SystemClock.uptimeMillis() - tickStartMs;
        animator.cancel();
        animator = null;
    }

    @Override
    protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        if (getWindowVisibility() == VISIBLE) {
            startTicker();
        }
    }

    @Override
    protected void onDetachedFromWindow() {
        stopTicker();
        super.onDetachedFromWindow();
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        super.onWindowVisibilityChanged(visibility);
        if (visibility == VISIBLE) {
            startTicker();
        } else {
            stopTicker();
            invalidate();
        }
    }
}
