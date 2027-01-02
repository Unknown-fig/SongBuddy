package com.songbuddy.app;

import android.content.Context;
import android.content.SharedPreferences;

/** First-run flags owned by the native welcome screen. */
final class OnboardingPrefs {

    private static final String PREFS_NAME = "songbuddy_onboarding";
    private static final String KEY_WELCOME_SEEN = "welcome_seen_v1";

    private OnboardingPrefs() {}

    static boolean hasSeenWelcome(Context context) {
        return prefs(context).getBoolean(KEY_WELCOME_SEEN, false);
    }

    static void markWelcomeSeen(Context context) {
        prefs(context).edit().putBoolean(KEY_WELCOME_SEEN, true).apply();
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }
}
