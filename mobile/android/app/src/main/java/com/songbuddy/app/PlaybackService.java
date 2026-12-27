package com.songbuddy.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.drawable.Icon;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Android playback session for SongBuddy.
 *
 * The WebView owns the actual audio transport (YouTube iframe or backend stream),
 * which cannot expose a MediaSession or a foreground notification by itself. This
 * service keeps the process alive with a mediaPlayback foreground service and a
 * partial wake lock while audio is playing, publishes platform MediaSession
 * metadata and a MediaStyle notification with lock-screen controls, and forwards
 * notification / headset / screen events back to the WebView through the
 * PlaybackPlugin action sink.
 *
 * No AndroidX media dependency is required: everything here uses platform APIs
 * available since API 26 (the app's minSdk).
 */
public class PlaybackService extends Service {

    static final String TAG = "SongBuddyPlayback";

    public static final String CHANNEL_ID = "songbuddy_playback";
    private static final String CHANNEL_NAME = "Playback";
    private static final int NOTIFICATION_ID = 4201;

    private static final String ACTION_START = "com.songbuddy.app.playback.START";
    private static final String ACTION_PLAY = "com.songbuddy.app.playback.PLAY";
    private static final String ACTION_PAUSE = "com.songbuddy.app.playback.PAUSE";
    private static final String ACTION_TOGGLE = "com.songbuddy.app.playback.TOGGLE";
    private static final String ACTION_NEXT = "com.songbuddy.app.playback.NEXT";
    private static final String ACTION_PREV = "com.songbuddy.app.playback.PREV";
    private static final String ACTION_STOP = "com.songbuddy.app.playback.STOP";

    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_ARTIST = "artist";
    private static final String EXTRA_ALBUM = "album";
    private static final String EXTRA_ARTWORK_URL = "artworkUrl";
    private static final String EXTRA_DURATION_MS = "durationMs";
    private static final String EXTRA_POSITION_MS = "positionMs";
    private static final String EXTRA_PLAYING = "playing";

    private static final long MAX_DURATION_MS = 24L * 60L * 60L * 1000L;
    private static final long MAX_POSITION_MS = 24L * 60L * 60L * 1000L;
    private static final int MAX_TEXT_LENGTH = 220;
    private static final int MAX_URL_LENGTH = 2048;
    private static final int MAX_ARTWORK_BYTES = 6 * 1024 * 1024;
    private static final int MAX_ARTWORK_EDGE_PX = 384;
    private static final int MAX_ARTWORK_REDIRECTS = 3;
    private static final long NOISY_THROTTLE_MS = 1200L;

    private static final Map<String, Bitmap> ART_CACHE = new LinkedHashMap<String, Bitmap>(8, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Bitmap> eldest) {
            return size() > 6;
        }
    };

    public interface ActionSink {
        void onPlaybackAction(String action, long positionMs);
    }

    /** Snapshot passed from the plugin to the service. */
    public static final class State {
        public String title = "";
        public String artist = "";
        public String album = "";
        public String artworkUrl = "";
        public long durationMs = 0L;
        public long positionMs = 0L;
        public boolean playing = false;
    }

    private static volatile PlaybackService sInstance;
    private static volatile ActionSink sActionSink;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    // State fields are volatile because getStatus()/getPositionMsNow() can be
    // read from a plugin thread. All mutations happen on the main thread.
    private volatile String title = "";
    private volatile String artist = "";
    private volatile String album = "";
    private volatile String artworkUrl = "";
    private volatile long durationMs = 0L;
    private volatile long positionMs = 0L;
    private volatile long positionSetAtElapsed = 0L;
    private volatile boolean playing = false;

    private boolean foregroundStarted = false;
    private boolean stopping = false;
    private boolean receiverRegistered = false;
    private long lastNoisySentAt = 0L;

    private MediaSession mediaSession;
    private PowerManager.WakeLock wakeLock;
    private NotificationManager notificationManager;
    private ExecutorService artworkExecutor;
    private BroadcastReceiver screenReceiver;

    private String displayedArtworkUrl = "";
    private Bitmap artworkBitmap;
    private Bitmap fallbackArtwork;
    private long artworkToken = 0L;
    private String lastNotificationKey = "";

    // ------------------------------------------------------------------------
    // Static bridge API
    // ------------------------------------------------------------------------

    public static void setActionSink(ActionSink sink) {
        sActionSink = sink;
    }

    public static void detachActionSink(ActionSink sink) {
        if (sActionSink == sink) {
            sActionSink = null;
        }
    }

    public static boolean isActive() {
        return sInstance != null;
    }

    public static boolean isPlayingNow() {
        PlaybackService instance = sInstance;
        return instance != null && instance.playing;
    }

    public static long getPositionMsNow() {
        PlaybackService instance = sInstance;
        return instance == null ? 0L : instance.currentPositionMs();
    }

    public static void startOrUpdate(Context context, State state) {
        if (context == null || state == null) return;
        final Context app = context.getApplicationContext();
        final State clean = normalizeState(state);
        final PlaybackService existing = sInstance;
        if (existing != null && !existing.stopping) {
            existing.mainHandler.post(() -> existing.applyState(clean, true));
            return;
        }
        Intent intent = new Intent(app, PlaybackService.class);
        intent.setAction(ACTION_START);
        putState(intent, clean);
        try {
            app.startForegroundService(intent);
        } catch (Exception e) {
            Log.w(TAG, "Could not start playback foreground service", e);
        }
    }

    public static void update(Context context, State state) {
        if (state == null) return;
        final PlaybackService existing = sInstance;
        if (existing == null) return;
        final State clean = normalizeState(state);
        existing.mainHandler.post(() -> existing.applyState(clean, false));
    }

    public static void stopFromPlugin(Context context) {
        if (context == null) return;
        final PlaybackService existing = sInstance;
        if (existing != null) {
            existing.mainHandler.post(existing::stopPlaybackAndSelf);
            return;
        }
        try {
            context.getApplicationContext().stopService(new Intent(context.getApplicationContext(), PlaybackService.class));
        } catch (Exception e) {
            Log.w(TAG, "Could not stop playback service", e);
        }
    }

    private static State normalizeState(State input) {
        State out = new State();
        out.title = normalizeText(input.title, "Unknown Title");
        out.artist = normalizeText(input.artist, "Unknown Artist");
        out.album = normalizeText(input.album, "");
        out.artworkUrl = normalizeArtworkUrl(input.artworkUrl);
        out.durationMs = clamp(input.durationMs, 0L, MAX_DURATION_MS);
        long upper = out.durationMs > 0 ? out.durationMs : MAX_POSITION_MS;
        out.positionMs = clamp(input.positionMs, 0L, upper);
        out.playing = input.playing;
        return out;
    }

    private static String normalizeText(String raw, String fallback) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) return fallback;
        if (value.length() > MAX_TEXT_LENGTH) {
            value = value.substring(0, MAX_TEXT_LENGTH).trim();
        }
        return value;
    }

    private static String normalizeArtworkUrl(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty() || value.length() > MAX_URL_LENGTH) return "";
        try {
            URL url = new URL(value);
            return isAllowedArtworkUrl(url) ? value : "";
        } catch (Exception e) {
            return "";
        }
    }

    private static boolean isAllowedArtworkUrl(URL url) {
        if (url == null) return false;
        if (!"https".equalsIgnoreCase(url.getProtocol())) return false;
        String host = url.getHost();
        if (host == null || host.isEmpty()) return false;
        // Embedded credentials are never valid for remote artwork and can confuse parsers.
        return url.getUserInfo() == null || url.getUserInfo().isEmpty();
    }

    private static long clamp(long value, long min, long max) {
        if (value < min) return min;
        if (value > max) return max;
        return value;
    }

    private static void putState(Intent intent, State state) {
        intent.putExtra(EXTRA_TITLE, state.title);
        intent.putExtra(EXTRA_ARTIST, state.artist);
        intent.putExtra(EXTRA_ALBUM, state.album);
        intent.putExtra(EXTRA_ARTWORK_URL, state.artworkUrl);
        intent.putExtra(EXTRA_DURATION_MS, state.durationMs);
        intent.putExtra(EXTRA_POSITION_MS, state.positionMs);
        intent.putExtra(EXTRA_PLAYING, state.playing);
    }

    private static State readState(Intent intent) {
        State state = new State();
        if (intent == null) return state;
        state.title = intent.getStringExtra(EXTRA_TITLE);
        state.artist = intent.getStringExtra(EXTRA_ARTIST);
        state.album = intent.getStringExtra(EXTRA_ALBUM);
        state.artworkUrl = intent.getStringExtra(EXTRA_ARTWORK_URL);
        state.durationMs = intent.getLongExtra(EXTRA_DURATION_MS, 0L);
        state.positionMs = intent.getLongExtra(EXTRA_POSITION_MS, 0L);
        state.playing = intent.getBooleanExtra(EXTRA_PLAYING, false);
        return state;
    }

    // ------------------------------------------------------------------------
    // Lifecycle
    // ------------------------------------------------------------------------

    @Override
    public void onCreate() {
        super.onCreate();
        sInstance = this;
        notificationManager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        createNotificationChannel();
        createMediaSession();
        initWakeLock();
        artworkExecutor = Executors.newSingleThreadExecutor();
        registerScreenReceiver();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            return START_NOT_STICKY;
        }
        String action = intent.getAction();
        if (action == null) action = ACTION_START;

        if (ACTION_START.equals(action)) {
            // A fresh start may arrive on an instance that was already stopping
            // (stop then quick replay); clear the stop latch before applying.
            stopping = false;
            applyState(normalizeState(readState(intent)), true);
            return START_NOT_STICKY;
        }

        if (!foregroundStarted && !ACTION_STOP.equals(action)) {
            // Every non-stop action PendingIntent is a getForegroundService intent;
            // satisfy the startForeground() contract even if state was empty.
            enterForeground();
        }

        switch (action) {
            case ACTION_PLAY:
                setPlayingOptimistic(true);
                sendAction("play", currentPositionMs());
                break;
            case ACTION_PAUSE:
                setPlayingOptimistic(false);
                sendAction("pause", currentPositionMs());
                break;
            case ACTION_TOGGLE: {
                boolean nextPlaying = !playing;
                setPlayingOptimistic(nextPlaying);
                sendAction(nextPlaying ? "play" : "pause", currentPositionMs());
                break;
            }
            case ACTION_NEXT:
                sendAction("next", currentPositionMs());
                break;
            case ACTION_PREV:
                sendAction("prev", currentPositionMs());
                break;
            case ACTION_STOP:
                sendAction("stop", currentPositionMs());
                stopPlaybackAndSelf();
                break;
            default:
                Log.w(TAG, "Ignoring unknown playback action: " + action);
                break;
        }
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        stopping = true;
        if (sInstance == this) {
            sInstance = null;
        }
        releaseWakeLock();
        if (receiverRegistered && screenReceiver != null) {
            try {
                unregisterReceiver(screenReceiver);
            } catch (Exception e) {
                Log.w(TAG, "Receiver unregister failed", e);
            }
        }
        receiverRegistered = false;
        screenReceiver = null;
        if (mediaSession != null) {
            try {
                mediaSession.setActive(false);
                mediaSession.release();
            } catch (Exception e) {
                Log.w(TAG, "MediaSession release failed", e);
            }
            mediaSession = null;
        }
        if (artworkExecutor != null) {
            artworkExecutor.shutdownNow();
            artworkExecutor = null;
        }
        if (notificationManager != null) {
            try {
                notificationManager.cancel(NOTIFICATION_ID);
            } catch (Exception e) {
                Log.w(TAG, "Notification cancel failed", e);
            }
        }
        mainHandler.removeCallbacksAndMessages(null);
        foregroundStarted = false;
        super.onDestroy();
    }

    // ------------------------------------------------------------------------
    // State application & optimistic UI updates
    // ------------------------------------------------------------------------

    private void applyState(State state, boolean allowRestart) {
        if (stopping) {
            if (allowRestart) {
                startOrUpdate(getApplicationContext(), state);
            }
            return;
        }
        boolean artChanged = !state.artworkUrl.equals(artworkUrl);
        title = state.title;
        artist = state.artist;
        album = state.album;
        artworkUrl = state.artworkUrl;
        durationMs = state.durationMs;
        positionMs = state.positionMs;
        positionSetAtElapsed = SystemClock.elapsedRealtime();
        playing = state.playing;

        if (playing) {
            acquireWakeLock();
        } else {
            releaseWakeLock();
        }

        if (!foregroundStarted) {
            prepareArtworkForBuild(artworkUrl);
            enterForeground();
            updateMediaSession();
            return;
        }

        if (artChanged) {
            requestArtwork(artworkUrl);
        }
        updateMediaSession();
        String key = buildNotificationKey();
        if (!key.equals(lastNotificationKey)) {
            refreshNotification();
        }
    }

    private void setPlayingOptimistic(boolean nowPlaying) {
        if (playing == nowPlaying) {
            refreshNotification();
            return;
        }
        positionMs = currentPositionMs();
        positionSetAtElapsed = SystemClock.elapsedRealtime();
        playing = nowPlaying;
        if (playing) {
            acquireWakeLock();
        } else {
            releaseWakeLock();
        }
        updatePlaybackState();
        refreshNotification();
    }

    private long currentPositionMs() {
        long pos = positionMs;
        if (playing) {
            long elapsed = SystemClock.elapsedRealtime() - positionSetAtElapsed;
            if (elapsed > 0) pos += elapsed;
        }
        long max = durationMs > 0 ? durationMs : MAX_POSITION_MS;
        if (pos > max) pos = max;
        if (pos < 0) pos = 0;
        return pos;
    }

    private void seekTo(long requestedMs) {
        long max = durationMs > 0 ? durationMs : MAX_POSITION_MS;
        positionMs = clamp(requestedMs, 0L, max);
        positionSetAtElapsed = SystemClock.elapsedRealtime();
        updatePlaybackState();
        sendAction("seek", positionMs);
    }

    private void stopPlaybackAndSelf() {
        stopping = true;
        positionMs = currentPositionMs();
        positionSetAtElapsed = SystemClock.elapsedRealtime();
        playing = false;
        releaseWakeLock();
        if (mediaSession != null) {
            try {
                PlaybackState.Builder builder = new PlaybackState.Builder()
                    .setState(PlaybackState.STATE_STOPPED, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 0.0f);
                mediaSession.setPlaybackState(builder.build());
            } catch (Exception e) {
                Log.w(TAG, "MediaSession stop state failed", e);
            }
        }
        if (foregroundStarted) {
            try {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } catch (Exception e) {
                Log.w(TAG, "stopForeground failed", e);
            }
            foregroundStarted = false;
        }
        if (notificationManager != null) {
            try {
                notificationManager.cancel(NOTIFICATION_ID);
            } catch (Exception e) {
                Log.w(TAG, "Notification cancel failed", e);
            }
        }
        stopSelf();
    }

    // ------------------------------------------------------------------------
    // MediaSession
    // ------------------------------------------------------------------------

    @SuppressWarnings("deprecation")
    private void createMediaSession() {
        try {
            mediaSession = new MediaSession(this, "SongBuddy");
            mediaSession.setFlags(
                MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS
            );
            mediaSession.setCallback(new MediaSession.Callback() {
                @Override
                public void onPlay() {
                    dispatchSessionAction("play");
                }

                @Override
                public void onPause() {
                    dispatchSessionAction("pause");
                }

                @Override
                public void onSkipToNext() {
                    dispatchSessionAction("next");
                }

                @Override
                public void onSkipToPrevious() {
                    dispatchSessionAction("prev");
                }

                @Override
                public void onStop() {
                    sendAction("stop", currentPositionMs());
                    stopPlaybackAndSelf();
                }

                @Override
                public void onSeekTo(long pos) {
                    if (stopping) return;
                    seekTo(pos);
                }
            }, mainHandler);
            mediaSession.setActive(true);
        } catch (Exception e) {
            Log.w(TAG, "MediaSession creation failed", e);
            mediaSession = null;
        }
    }

    private void dispatchSessionAction(String action) {
        if (stopping) return;
        if ("play".equals(action)) {
            setPlayingOptimistic(true);
        } else if ("pause".equals(action)) {
            setPlayingOptimistic(false);
        }
        sendAction(action, currentPositionMs());
    }

    private void updateMediaSession() {
        if (mediaSession == null) return;
        try {
            MediaMetadata.Builder metadata = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title.isEmpty() ? "SongBuddy" : title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, artist.isEmpty() ? "SongBuddy Studio" : artist)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, album.isEmpty() ? "SongBuddy" : album)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs);
            if (artworkBitmap != null) {
                metadata.putBitmap(MediaMetadata.METADATA_KEY_ART, artworkBitmap);
                metadata.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, artworkBitmap);
            }
            mediaSession.setMetadata(metadata.build());
        } catch (Exception e) {
            Log.w(TAG, "MediaSession metadata update failed", e);
        }
        updatePlaybackState();
    }

    private void updatePlaybackState() {
        if (mediaSession == null) return;
        try {
            long actions = PlaybackState.ACTION_PLAY
                | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_STOP
                | PlaybackState.ACTION_SKIP_TO_NEXT
                | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                | PlaybackState.ACTION_SEEK_TO;
            PlaybackState.Builder builder = new PlaybackState.Builder()
                .setActions(actions)
                .setState(
                    playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                    currentPositionMs(),
                    playing ? 1.0f : 0.0f,
                    SystemClock.elapsedRealtime()
                );
            mediaSession.setPlaybackState(builder.build());
        } catch (Exception e) {
            Log.w(TAG, "MediaSession playback state update failed", e);
        }
    }

    // ------------------------------------------------------------------------
    // Notification
    // ------------------------------------------------------------------------

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || notificationManager == null) return;
        try {
            NotificationChannel existing = notificationManager.getNotificationChannel(CHANNEL_ID);
            if (existing != null) return;
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                CHANNEL_NAME,
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Playback controls and now playing information");
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            channel.enableVibration(false);
            channel.setSound(null, null);
            notificationManager.createNotificationChannel(channel);
        } catch (Exception e) {
            Log.w(TAG, "Notification channel creation failed", e);
        }
    }

    private void enterForeground() {
        try {
            Notification notification = buildNotification();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foregroundStarted = true;
            lastNotificationKey = buildNotificationKey();
        } catch (Exception e) {
            Log.w(TAG, "Could not enter foreground", e);
        }
    }

    private void refreshNotification() {
        if (stopping || !foregroundStarted || notificationManager == null) return;
        try {
            Notification notification = buildNotification();
            lastNotificationKey = buildNotificationKey();
            notificationManager.notify(NOTIFICATION_ID, notification);
        } catch (Exception e) {
            Log.w(TAG, "Notification refresh failed", e);
        }
    }

    private String buildNotificationKey() {
        return title + "|" + artist + "|" + album + "|" + artworkUrl + "|" + durationMs + "|" + playing;
    }

    private PendingIntent actionPendingIntent(int requestCode, String action, boolean plainService) {
        Intent intent = new Intent(this, PlaybackService.class);
        intent.setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        if (plainService) {
            return PendingIntent.getService(this, requestCode, intent, flags);
        }
        return PendingIntent.getForegroundService(this, requestCode, intent, flags);
    }

    private Notification buildNotification() {
        PendingIntent contentIntent = null;
        try {
            Intent launch = new Intent(this, MainActivity.class);
            launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            contentIntent = PendingIntent.getActivity(
                this,
                1,
                launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
        } catch (Exception e) {
            Log.w(TAG, "Launch intent creation failed", e);
        }

        PendingIntent prevIntent = actionPendingIntent(2, ACTION_PREV, false);
        PendingIntent toggleIntent = actionPendingIntent(3, ACTION_TOGGLE, false);
        PendingIntent nextIntent = actionPendingIntent(4, ACTION_NEXT, false);
        PendingIntent stopIntent = actionPendingIntent(5, ACTION_STOP, true);

        Notification.Action prevAction = new Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_media_prev), "Previous", prevIntent
        ).build();
        Notification.Action toggleAction = new Notification.Action.Builder(
            Icon.createWithResource(this, playing ? R.drawable.ic_media_pause : R.drawable.ic_media_play),
            playing ? "Pause" : "Play",
            toggleIntent
        ).build();
        Notification.Action nextAction = new Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_media_next), "Next", nextIntent
        ).build();
        Notification.Action stopAction = new Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_media_stop), "Stop", stopIntent
        ).build();

        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_note)
            .setContentTitle(title.isEmpty() ? "SongBuddy" : title)
            .setContentText(artist.isEmpty() ? "SongBuddy Studio" : artist)
            .setSubText("SongBuddy")
            .setContentIntent(contentIntent)
            .setDeleteIntent(stopIntent)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(playing)
            .setAutoCancel(false)
            .setLocalOnly(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setColor(Color.parseColor("#E11D48"))
            .addAction(prevAction)
            .addAction(toggleAction)
            .addAction(nextAction)
            .addAction(stopAction);

        Bitmap largeIcon = artworkBitmap != null ? artworkBitmap : getFallbackArtwork();
        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }

        Notification.MediaStyle style = new Notification.MediaStyle();
        if (mediaSession != null) {
            try {
                style.setMediaSession(mediaSession.getSessionToken());
            } catch (Exception e) {
                Log.w(TAG, "MediaStyle token failed", e);
            }
        }
        style.setShowActionsInCompactView(0, 1, 2);
        builder.setStyle(style);
        return builder.build();
    }

    // ------------------------------------------------------------------------
    // Artwork loading
    // ------------------------------------------------------------------------

    private Bitmap getFallbackArtwork() {
        if (fallbackArtwork == null) {
            try {
                fallbackArtwork = BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher);
            } catch (Exception e) {
                Log.w(TAG, "Fallback artwork decode failed", e);
            }
        }
        return fallbackArtwork;
    }

    private void prepareArtworkForBuild(String url) {
        if (url.isEmpty()) {
            artworkBitmap = null;
            displayedArtworkUrl = "";
            artworkToken++;
            return;
        }
        Bitmap cached = ART_CACHE.get(url);
        if (cached != null) {
            artworkBitmap = cached;
            displayedArtworkUrl = url;
            return;
        }
        artworkBitmap = null;
        displayedArtworkUrl = "";
        startArtworkFetch(url);
    }

    private void requestArtwork(String url) {
        if (url.isEmpty()) {
            artworkToken++;
            artworkBitmap = null;
            displayedArtworkUrl = "";
            return;
        }
        Bitmap cached = ART_CACHE.get(url);
        if (cached != null) {
            artworkToken++;
            artworkBitmap = cached;
            displayedArtworkUrl = url;
            updateMediaSession();
            refreshNotification();
            return;
        }
        artworkBitmap = null;
        displayedArtworkUrl = "";
        startArtworkFetch(url);
    }

    private void startArtworkFetch(final String url) {
        final long token = ++artworkToken;
        final ExecutorService executor = artworkExecutor;
        if (executor == null || executor.isShutdown()) return;
        try {
            executor.execute(() -> {
                final Bitmap bitmap = fetchArtwork(url);
                mainHandler.post(() -> {
                    if (stopping || token != artworkToken) return;
                    if (!url.equals(artworkUrl)) return;
                    if (bitmap == null) {
                        // Remember the attempt so routine updates do not retry a dead URL.
                        displayedArtworkUrl = url;
                        return;
                    }
                    synchronized (ART_CACHE) {
                        ART_CACHE.put(url, bitmap);
                    }
                    artworkBitmap = bitmap;
                    displayedArtworkUrl = url;
                    updateMediaSession();
                    refreshNotification();
                });
            });
        } catch (Exception e) {
            Log.w(TAG, "Artwork fetch queue failed", e);
        }
    }

    private Bitmap fetchArtwork(String urlString) {
        HttpURLConnection connection = null;
        try {
            if (urlString == null || urlString.length() > MAX_URL_LENGTH) return null;
            String currentUrl = urlString;
            for (int hop = 0; hop <= MAX_ARTWORK_REDIRECTS; hop++) {
                URL url = new URL(currentUrl);
                // HTTPS only, including every redirect hop: never downgrade to cleartext.
                if (!isAllowedArtworkUrl(url)) return null;
                connection = (HttpURLConnection) url.openConnection();
                connection.setConnectTimeout(4000);
                connection.setReadTimeout(5000);
                connection.setInstanceFollowRedirects(false);
                connection.setRequestProperty("User-Agent", "SongBuddy-Android/1.4.1");
                connection.setRequestProperty("Accept", "image/*");
                int code = connection.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM
                        || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == HttpURLConnection.HTTP_SEE_OTHER
                        || code == 307
                        || code == 308) {
                    String location = connection.getHeaderField("Location");
                    disconnectQuietly(connection);
                    connection = null;
                    if (location == null || location.trim().isEmpty() || hop == MAX_ARTWORK_REDIRECTS) {
                        return null;
                    }
                    currentUrl = new URL(url, location.trim()).toString();
                    if (currentUrl.length() > MAX_URL_LENGTH) return null;
                    continue;
                }
                if (code < 200 || code >= 300) return null;
                long contentLength = connection.getContentLengthLong();
                if (contentLength > MAX_ARTWORK_BYTES) return null;
                byte[] data;
                try (InputStream stream = connection.getInputStream()) {
                    data = readLimited(stream, MAX_ARTWORK_BYTES);
                }
                disconnectQuietly(connection);
                connection = null;
                if (data == null || data.length == 0) return null;

                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;
                BitmapFactory.decodeByteArray(data, 0, data.length, bounds);
                int width = bounds.outWidth;
                int height = bounds.outHeight;
                if (width <= 0 || height <= 0) return null;
                int sampleSize = 1;
                while ((Math.max(width, height) / sampleSize) > MAX_ARTWORK_EDGE_PX) {
                    sampleSize *= 2;
                }
                BitmapFactory.Options options = new BitmapFactory.Options();
                options.inSampleSize = sampleSize;
                options.inPreferredConfig = Bitmap.Config.ARGB_8888;
                return BitmapFactory.decodeByteArray(data, 0, data.length, options);
            }
            return null;
        } catch (Exception e) {
            Log.d(TAG, "Artwork fetch failed: " + e.getMessage());
            return null;
        } finally {
            disconnectQuietly(connection);
        }
    }

    private static void disconnectQuietly(HttpURLConnection connection) {
        if (connection == null) return;
        try {
            connection.disconnect();
        } catch (Exception ignored) {
        }
    }

    private static byte[] readLimited(InputStream stream, int maxBytes) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int total = 0;
        int read;
        while ((read = stream.read(buffer)) != -1) {
            total += read;
            if (total > maxBytes) return null;
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    // ------------------------------------------------------------------------
    // Wake lock
    // ------------------------------------------------------------------------

    private void initWakeLock() {
        try {
            PowerManager powerManager = (PowerManager) getSystemService(POWER_SERVICE);
            if (powerManager != null) {
                wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SongBuddy:playback");
                wakeLock.setReferenceCounted(false);
            }
        } catch (Exception e) {
            Log.w(TAG, "Wake lock init failed", e);
            wakeLock = null;
        }
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire();
            }
        } catch (Exception e) {
            Log.w(TAG, "Wake lock acquire failed", e);
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception e) {
            Log.w(TAG, "Wake lock release failed", e);
        }
    }

    // ------------------------------------------------------------------------
    // Screen, headset, and audio-routing events
    // ------------------------------------------------------------------------

    private void registerScreenReceiver() {
        if (receiverRegistered) return;
        screenReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null || intent.getAction() == null) return;
                String action = intent.getAction();
                if (Intent.ACTION_SCREEN_OFF.equals(action)) {
                    sendAction("screen_off", currentPositionMs());
                } else if (Intent.ACTION_SCREEN_ON.equals(action)) {
                    sendAction("screen_on", currentPositionMs());
                } else if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(action)) {
                    handleNoisyEvent();
                } else if (Intent.ACTION_HEADSET_PLUG.equals(action)) {
                    int eventState = intent.getIntExtra("state", 1);
                    if (eventState == 0) {
                        handleNoisyEvent();
                    }
                }
            }
        };
        IntentFilter filter = new IntentFilter();
        filter.addAction(Intent.ACTION_SCREEN_OFF);
        filter.addAction(Intent.ACTION_SCREEN_ON);
        filter.addAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        filter.addAction(Intent.ACTION_HEADSET_PLUG);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(screenReceiver, filter);
            }
            receiverRegistered = true;
        } catch (Exception e) {
            Log.w(TAG, "Screen/audio receiver registration failed", e);
            screenReceiver = null;
        }
    }

    private void handleNoisyEvent() {
        if (!playing) return;
        long now = SystemClock.elapsedRealtime();
        if (now - lastNoisySentAt < NOISY_THROTTLE_MS) return;
        lastNoisySentAt = now;
        setPlayingOptimistic(false);
        sendAction("noisy", currentPositionMs());
    }

    // ------------------------------------------------------------------------
    // Action sink
    // ------------------------------------------------------------------------

    private void sendAction(String action, long posMs) {
        ActionSink sink = sActionSink;
        if (sink == null) {
            Log.w(TAG, "Action '" + action + "' dropped: no action sink attached");
            return;
        }
        try {
            sink.onPlaybackAction(action, posMs);
        } catch (Exception e) {
            Log.w(TAG, "Action sink delivery failed", e);
        }
    }
}
