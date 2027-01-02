package com.songbuddy.app;

import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.OvershootInterpolator;
import android.widget.TextView;
import androidx.activity.EdgeToEdge;
import androidx.appcompat.app.AppCompatActivity;
import androidx.appcompat.widget.AppCompatButton;
import androidx.core.content.res.ResourcesCompat;
import androidx.core.graphics.Insets;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

/**
 * First-run welcome screen. Shown once per install, before the Capacitor bridge
 * is created, then hands off to MainActivity.
 */
public class WelcomeActivity extends AppCompatActivity {

    private boolean launching;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        super.onCreate(savedInstanceState);

        if (OnboardingPrefs.hasSeenWelcome(this)) {
            openMain(false);
            return;
        }

        EdgeToEdge.enable(this);
        setContentView(R.layout.activity_welcome);
        configureWindow();
        bindContent();
    }

    private void configureWindow() {
        Window window = getWindow();
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setAppearanceLightStatusBars(false);
        controller.setAppearanceLightNavigationBars(false);
    }

    private void bindContent() {
        final View root = findViewById(R.id.welcome_root);
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            Insets bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return insets;
        });
        ViewCompat.requestApplyInsets(root);

        Typeface extrabold = manrope(800, Typeface.BOLD);
        Typeface bold = manrope(700, Typeface.BOLD);
        Typeface medium = manrope(500, Typeface.NORMAL);

        TextView title = findViewById(R.id.welcome_title);
        title.setTypeface(extrabold);
        title.setLetterSpacing(-0.025f);

        TextView subtitle = findViewById(R.id.welcome_subtitle);
        subtitle.setTypeface(medium);

        AppCompatButton signIn = findViewById(R.id.welcome_signin);
        signIn.setTypeface(bold);
        signIn.setOnClickListener(v -> openMain(true));

        AppCompatButton cta = findViewById(R.id.welcome_cta);
        cta.setTypeface(extrabold);
        cta.setOnClickListener(v -> openMain(false));

        if (!WelcomeShapesView.reducedMotion(this)) {
            attachPressScale(cta);
            attachPressScale(signIn);
            playEntrance();
        }
    }

    private Typeface manrope(int weight, int fallbackStyle) {
        Typeface base = null;
        try {
            base = ResourcesCompat.getFont(this, R.font.manrope);
        } catch (Exception ignored) {
            // Fall through to the platform rounded face.
        }
        if (base == null) {
            return Typeface.create("sans-serif-rounded", fallbackStyle);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return Typeface.create(base, weight, false);
        }
        return Typeface.create(base, fallbackStyle);
    }

    private void playEntrance() {
        animateIn(findViewById(R.id.welcome_heading), 0L, 14f);
        animateIn(findViewById(R.id.welcome_shapes), 90L, 26f);
        animateIn(findViewById(R.id.welcome_footer), 170L, 14f);
    }

    private void animateIn(View view, long delayMs, float distanceDp) {
        float dy = distanceDp * getResources().getDisplayMetrics().density;
        view.setAlpha(0f);
        view.setTranslationY(dy);
        view.animate()
                .alpha(1f)
                .translationY(0f)
                .setStartDelay(delayMs)
                .setDuration(560L)
                .setInterpolator(new DecelerateInterpolator())
                .start();
    }

    private void attachPressScale(View view) {
        final float pressed = 0.975f;
        view.setOnTouchListener((v, event) -> {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    v.animate().scaleX(pressed).scaleY(pressed)
                            .setDuration(90L).setInterpolator(new DecelerateInterpolator()).start();
                    break;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    v.animate().scaleX(1f).scaleY(1f)
                            .setDuration(220L).setInterpolator(new OvershootInterpolator(2.2f)).start();
                    break;
                default:
                    break;
            }
            return false;
        });
    }

    private void openMain(boolean openSignIn) {
        if (launching) {
            return;
        }
        launching = true;
        OnboardingPrefs.markWelcomeSeen(this);

        Intent intent = new Intent(this, MainActivity.class);
        if (openSignIn) {
            intent.putExtra(MainActivity.EXTRA_OPEN_SIGN_IN, true);
        }
        startActivity(intent);
        overridePendingTransition(android.R.anim.fade_in, android.R.anim.fade_out);
        finish();
    }
}
