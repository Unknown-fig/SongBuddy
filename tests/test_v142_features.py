"""v1.4.2 regression checks: real listening stats, Device Control, sideload updates.

These are static/contract tests that run without Android tooling or a device.
"""
import hashlib
import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
ANDROID = ROOT / "mobile" / "android" / "app"
ANDROID_NS = "{http://schemas.android.com/apk/res/android}"

APP_JS = (PUBLIC / "app.js").read_text(encoding="utf-8")
INDEX_HTML = (PUBLIC / "index.html").read_text(encoding="utf-8")
STYLES = (PUBLIC / "styles.css").read_text(encoding="utf-8")
API_CONFIG = (PUBLIC / "api-config.js").read_text(encoding="utf-8")
SW_JS = (PUBLIC / "sw.js").read_text(encoding="utf-8")
MANIFEST = (ANDROID / "src" / "main" / "AndroidManifest.xml").read_text(encoding="utf-8")
FILE_PATHS = (ANDROID / "src" / "main" / "res" / "xml" / "file_paths.xml").read_text(encoding="utf-8")
APP_GRADLE = (ANDROID / "build.gradle").read_text(encoding="utf-8")
MAIN_ACTIVITY = (ANDROID / "src" / "main" / "java" / "com" / "songbuddy" / "app" / "MainActivity.java").read_text(encoding="utf-8")
UPDATE_PLUGIN = (ANDROID / "src" / "main" / "java" / "com" / "songbuddy" / "app" / "AppUpdatePlugin.java").read_text(encoding="utf-8")
BLUETOOTH_PLUGIN = (ANDROID / "src" / "main" / "java" / "com" / "songbuddy" / "app" / "BluetoothDevicesPlugin.java").read_text(encoding="utf-8")


def _app_slice(start_marker, end_marker):
    start = APP_JS.index(start_marker)
    end = APP_JS.index(end_marker, start)
    return APP_JS[start:end]


STATS_JS = _app_slice("// Listening Stats: real played seconds tracker", "// Device Control: nearby Bluetooth discovery")
BLUETOOTH_JS = _app_slice("// Device Control: nearby Bluetooth discovery", "// App Updates: sideloaded Android update check")
UPDATE_JS = _app_slice("// App Updates: sideloaded Android update check", "// Spotify APK-Inspired Upgrades")


def _deps():
    values = {}
    for match in re.finditer(r"^\s+([A-Za-z_][\w]*)\s*=\s*([^\n]+)$", APP_GRADLE, re.M):
        values[match.group(1)] = match.group(2).strip()
    return values


# ---------------------------------------------------------------------------
# Wrapped removal + Stats / Device Control / Updates UI shells
# ---------------------------------------------------------------------------

def test_wrapped_feature_removed_but_palette_tokens_kept():
    for name, text in (("app.js", APP_JS), ("index.html", INDEX_HTML), ("styles.css", STYLES)):
        assert "wrapped" not in text.lower(), f"{name} still references Wrapped"
    for selector in ("wrap-edition-chip", "wrap-nav-pill", "wrapped-story-modal", "nav-wrapped", "btn-menu-wrapped"):
        assert selector not in INDEX_HTML
        assert selector not in STYLES
    # Locked palette tokens and shared kicker styling remain.
    assert "--wrap-acid: #c8f536;" in STYLES
    assert "--wrap-coral: #e11d48;" in STYLES
    assert "--wrap-ink: #0b0b12;" in STYLES
    assert ".wrap-section-kicker" in STYLES
    assert 'data-theme="neumorphic"' in STYLES and 'data-theme="neumorphic"' in INDEX_HTML


def test_profile_menu_and_dock_expose_stats_bluetooth_and_updates():
    for element_id in (
        "btn-menu-stats", "btn-menu-bluetooth", "btn-menu-updates",
        "dock-action-stats", "dock-action-bluetooth", "dock-action-updates",
        "badge-menu-updates", "badge-dock-updates",
    ):
        assert f'id="{element_id}"' in INDEX_HTML
    for modal_id in ("stats-modal", "bluetooth-modal", "app-update-modal"):
        assert f'id="{modal_id}"' in INDEX_HTML
        assert f'id="{modal_id}-backdrop"' in INDEX_HTML
        pattern = rf'<div class="sb-sheet-overlay hidden" id="{modal_id}" role="dialog" aria-modal="true"'
        assert re.search(pattern, INDEX_HTML), modal_id
    for close_id in ("btn-close-stats", "btn-close-bluetooth", "btn-close-update"):
        assert f'id="{close_id}"' in INDEX_HTML
    for label in ("Stats", "Device Control", "Check for Updates"):
        assert label in INDEX_HTML


def test_modal_back_button_handling_closes_new_sheets():
    handler = API_CONFIG[API_CONFIG.index("backButton"):API_CONFIG.index("Double tap to exit app")]
    for modal_id, fn_name in (
        ("profile-edit-sheet", "closeProfileEditSheet"),
        ("stats-modal", "closeStatsModal"),
        ("bluetooth-modal", "closeBluetoothModal"),
        ("app-update-modal", "closeAppUpdateModal"),
    ):
        assert f"'{modal_id}'" in handler
        assert f"'{fn_name}'" in handler
    assert "document.getElementById(modalId)" in handler
    assert "controls[closeFnName]" in handler
    assert handler.index("stats-modal") < handler.index("goHomeTab")


# ---------------------------------------------------------------------------
# Listening stats: real played seconds
# ---------------------------------------------------------------------------

def test_listening_stats_use_dedicated_key_and_never_track_duration():
    assert "const LISTENING_STATS_STORAGE_KEY = 'songbuddy_listening_stats';" in STATS_JS
    assert "localStorage.getItem(LISTENING_STATS_STORAGE_KEY)" in STATS_JS
    assert "localStorage.setItem(LISTENING_STATS_STORAGE_KEY" in STATS_JS
    # Stats must never add full track duration; only capped wall-clock deltas.
    dur_tokens = {t.lower() for t in re.findall(r"[A-Za-z_]*duration[A-Za-z_]*", STATS_JS, re.I)}
    assert dur_tokens <= {"formatlisteningduration"}, dur_tokens
    assert "getPlaybackDurationSeconds" not in STATS_JS
    assert "document.hidden ? 15 : 5" in STATS_JS
    assert "if (delta > maxDelta) delta = maxDelta;" in STATS_JS


def test_listening_stats_only_accrue_while_transport_is_playing():
    assert "if (state.isPlaying && isListeningTransportPlaying())" in STATS_JS
    assert "ytPlayer.getPlayerState() === 1" in STATS_JS
    assert "!audio.paused && !audio.ended && audio.readyState >= 2" in STATS_JS
    # Play is counted once per session after at least one accrued second.
    assert "if (!listeningTracker.playCounted && listeningTracker.sessionSeconds >= 1)" in STATS_JS
    assert "stats.totalPlays = Math.floor(Number(stats.totalPlays || 0)) + 1;" in STATS_JS
    assert "entry.plays = Math.floor(Number(entry.plays || 0)) + 1;" in STATS_JS
    # Sub-second fragments with no counted play are hidden from the visible lists.
    assert "if (seconds < 1 && plays <= 0) return;" in STATS_JS


def test_listening_stats_expose_all_profile_sections():
    for fn_name in (
        "computeListeningStats", "renderStatsModal", "openStatsModal", "closeStatsModal",
        "initListeningStats", "initStatsFeature", "formatListeningDuration",
    ):
        assert f"function {fn_name}(" in STATS_JS
    for field in ("totalSeconds", "totalPlays", "uniqueTracks", "likedCount", "playlistCount", "topArtists", "topTracks", "likedTracks", "playlists"):
        assert field in STATS_JS
    for label in ("Listening time", "Plays", "Unique tracks", "Favourites", "Top artists", "Top tracks", "Liked tracks", "Playlists"):
        assert label in STATS_JS
    assert "openAccessibleModal(modal, $('btn-close-stats')" in STATS_JS
    assert "closeAccessibleModal(modal)" in STATS_JS


def test_listening_stats_lifecycle_is_wired_into_playback_and_init():
    for hook in (
        "initListeningStats();",
        "beginListeningSession(",
        "markListeningPlaybackStart();",
        "flushListeningStats();",
        "resetListeningPlaySession();",
        "resetListeningSession();",
    ):
        assert hook in APP_JS
    assert "closeStatsModal: () => closeStatsModal()," in APP_JS
    assert "closeBluetoothModal: () => closeBluetoothModal()," in APP_JS
    assert "closeAppUpdateModal: () => closeAppUpdateModal()," in APP_JS


# ---------------------------------------------------------------------------
# Device Control: Bluetooth plugin + UI
# ---------------------------------------------------------------------------

def test_bluetooth_plugin_contract():
    assert '@CapacitorPlugin(' in BLUETOOTH_PLUGIN
    assert 'name = "BluetoothDevices"' in BLUETOOTH_PLUGIN
    for method in ("getState", "requestPermissions", "startDiscovery", "stopDiscovery", "pairDevice", "openBluetoothSettings"):
        assert f"public void {method}(PluginCall call)" in BLUETOOTH_PLUGIN
    assert "createBond()" in BLUETOOTH_PLUGIN
    assert "BluetoothDevice.ACTION_FOUND" in BLUETOOTH_PLUGIN
    assert "BluetoothProfile.A2DP" in BLUETOOTH_PLUGIN
    assert "Settings.ACTION_BLUETOOTH_SETTINGS" in BLUETOOTH_PLUGIN
    assert "BLUETOOTH_SCAN" in BLUETOOTH_PLUGIN and "BLUETOOTH_CONNECT" in BLUETOOTH_PLUGIN
    assert "ACCESS_FINE_LOCATION" in BLUETOOTH_PLUGIN
    # The UI must know which runtime permission model the OS uses instead of
    # guessing from grant booleans (API 31+ reports location as "not required").
    assert 'ret.put("legacyLocationPermission", Build.VERSION.SDK_INT < BLUETOOTH_RUNTIME_API);' in BLUETOOTH_PLUGIN


def test_bluetooth_ui_uses_native_plugin_and_falls_back_on_web():
    assert "cap.Plugins.BluetoothDevices" in BLUETOOTH_JS
    assert "openAccessibleModal(modal, $('btn-close-bluetooth')" in BLUETOOTH_JS
    assert "closeAccessibleModal(modal)" in BLUETOOTH_JS
    assert "Play on Device" in BLUETOOTH_JS
    assert "Device Control lives in SongBuddy for Android" in BLUETOOTH_JS
    assert "legacyLocationPermission: src.legacyLocationPermission === true" in BLUETOOTH_JS
    assert "const usesLegacyLocation = st.legacyLocationPermission;" in BLUETOOTH_JS
    # Android 12+ cannot read adapter state before BLUETOOTH_CONNECT is granted,
    # so the permission card must render before the "turned off" state.
    assert BLUETOOTH_JS.index("} else if (!st.permissions.all) {") < BLUETOOTH_JS.index("} else if (!st.enabled) {")
    assert "Android 12 and newer asks for Nearby devices permission" in BLUETOOTH_JS
    assert "const isModern = st.permissions.scan" not in BLUETOOTH_JS
    # Stop Scan must remain actionable while a discovery is running.
    assert 'data-bt-action="stop-scan" disabled' not in BLUETOOTH_JS
    assert 'data-bt-action="stop-scan" ${bluetoothUi.busy ? \'disabled\' : \'\'}' in BLUETOOTH_JS
    for action in ("refresh", "grant", "scan", "stop-scan", "pair", "settings", "play"):
        assert f"case '{action}':" in BLUETOOTH_JS


def test_bluetooth_manifest_permissions_and_feature_are_declared():
    root = ET.fromstring(MANIFEST)
    perms = {}
    for node in root.findall("uses-permission"):
        name = node.get(ANDROID_NS + "name")
        perms[name] = node.attrib
    for name in (
        "android.permission.BLUETOOTH",
        "android.permission.BLUETOOTH_ADMIN",
        "android.permission.ACCESS_FINE_LOCATION",
    ):
        assert name in perms, name
        assert perms[name].get(ANDROID_NS + "maxSdkVersion") == "30", name
    assert perms["android.permission.BLUETOOTH_SCAN"].get(ANDROID_NS + "usesPermissionFlags") == "neverForLocation"
    assert "android.permission.BLUETOOTH_CONNECT" in perms
    assert "android.permission.REQUEST_INSTALL_PACKAGES" in perms
    features = root.findall("uses-feature")
    assert any(
        f.get(ANDROID_NS + "name") == "android.hardware.bluetooth" and f.get(ANDROID_NS + "required") == "false"
        for f in features
    )


# ---------------------------------------------------------------------------
# Sideload update delivery
# ---------------------------------------------------------------------------

def test_app_update_manifest_defaults_are_safe():
    manifest = json.loads((PUBLIC / "app-update.json").read_text(encoding="utf-8"))
    assert manifest["schemaVersion"] == 1
    assert manifest["enabled"] is False
    assert manifest["versionCode"] == 7
    assert manifest["versionName"] == "1.4.2"
    assert manifest["apkUrl"] == ""
    assert manifest["sha256"] == ""
    assert manifest["sizeBytes"] == 0
    assert manifest["publishedAt"] and manifest["releaseNotes"]


def test_update_plugin_verifies_download_before_installing():
    assert '@CapacitorPlugin(name = "AppUpdate")' in UPDATE_PLUGIN
    for method in ("getInfo", "openInstallPermissionSettings", "downloadAndInstall"):
        assert f"public void {method}(PluginCall call)" in UPDATE_PLUGIN
    assert 'MessageDigest.getInstance("SHA-256")' in UPDATE_PLUGIN
    assert "actualSha.equals(expectedSha)" in UPDATE_PLUGIN
    assert "downloaded != expectedSize" in UPDATE_PLUGIN
    assert "archiveCode <= installedCode" in UPDATE_PLUGIN
    assert "!archive.packageName.equals(pkg)" in UPDATE_PLUGIN
    assert "application/vnd.android.package-archive" in UPDATE_PLUGIN
    assert "FileProvider.getUriForFile" in UPDATE_PLUGIN
    assert 'new File(getContext().getCacheDir(), "updates")' in UPDATE_PLUGIN
    assert "Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES" in UPDATE_PLUGIN
    assert "validateDownloadUrl" in UPDATE_PLUGIN and '"https".equals(scheme)' in UPDATE_PLUGIN


def test_update_file_provider_and_plugin_registration():
    assert 'authorities="${applicationId}.fileprovider"' in MANIFEST
    assert '<cache-path name="app_updates" path="updates/" />' in FILE_PATHS
    assert 'name="capture_images"' in FILE_PATHS
    assert "external-path" not in FILE_PATHS
    assert "registerPlugin(AppUpdatePlugin.class);" in MAIN_ACTIVITY
    assert "registerPlugin(BluetoothDevicesPlugin.class);" in MAIN_ACTIVITY
    assert MAIN_ACTIVITY.index("registerPlugin(AppUpdatePlugin.class)") < MAIN_ACTIVITY.index("super.onCreate(savedInstanceState)")


def test_update_client_checks_manifest_and_supports_qa_override():
    assert "cap.Plugins.AppUpdate" in UPDATE_JS
    assert "app-update.json" in UPDATE_JS
    assert "window.__sbUpdateManifestUrl" in UPDATE_JS
    assert "cache: 'no-store'" in UPDATE_JS
    assert "downloadAndInstall" in UPDATE_JS
    assert "hasValidUpdateDownload" in UPDATE_JS and "/^[0-9a-f]{64}$/" in UPDATE_JS
    assert "openAccessibleModal(modal, $('btn-close-update')" in UPDATE_JS
    assert "checkForAppUpdate({ manual: false })" in UPDATE_JS
    assert "checkForAppUpdate({ manual: true })" in UPDATE_JS
    assert "Update manifest publishedAt" not in UPDATE_JS
    vercel = json.loads((ROOT / "vercel.json").read_text(encoding="utf-8"))
    update_rule = [r for r in vercel["headers"] if r["source"] == "/app-update.json"]
    assert len(update_rule) == 1
    headers = {h["key"]: h["value"] for h in update_rule[0]["headers"]}
    assert headers["Cache-Control"] == "no-cache, no-store, must-revalidate"
    assert headers["Access-Control-Allow-Origin"] == "*"


def test_service_worker_bumps_cache_and_skips_update_manifest_precache():
    assert "CACHE_NAME = 'songbuddy-app-v43'" in SW_JS
    assert "/app-update.json" not in SW_JS
    for asset in (
        "/styles.css?v=90",
        "/api-config.js?v=86",
        "/direct-stream.js?v=1",
        "/secondary-playback.js?v=1",
        "/app.js?v=94",
    ):
        assert f"'{asset}'" in SW_JS


# ---------------------------------------------------------------------------
# Version consistency + CSS coverage
# ---------------------------------------------------------------------------

def test_version_1_4_2_is_consistent_across_surfaces():
    assert "const APP_BUILD = '1.4.2';" in APP_JS
    assert "const APP_BUILD = '1.4.2';" in API_CONFIG
    for asset in ("styles.css?v=90", "api-config.js?v=86", "secondary-playback.js?v=1", "app.js?v=94"):
        assert asset in INDEX_HTML
    assert "Version: 1.4.2" in SW_JS
    assert re.search(r"\bversionCode\s+7\b", APP_GRADLE)
    assert re.search(r'\bversionName\s+"1\.4\.2"', APP_GRADLE)
    mobile_pkg = json.loads((ROOT / "mobile" / "package.json").read_text(encoding="utf-8"))
    mobile_lock = json.loads((ROOT / "mobile" / "package-lock.json").read_text(encoding="utf-8"))
    assert mobile_pkg["version"] == "1.4.2"
    assert mobile_lock["version"] == "1.4.2"
    assert mobile_lock["packages"][""]["version"] == "1.4.2"
    for name in ("android-direct.json", "android-test.json", "android-play.json"):
        contract = json.loads((ROOT / "release" / "contracts" / name).read_text(encoding="utf-8"))
        assert contract["application"]["versionName"] == "1.4.2", name
        assert contract["application"]["versionCode"] == 7, name
        assert contract["upgradeContract"]["previous"] == {"versionName": "1.4.1", "versionCode": 6}, name
        assert contract["signing"]["identity"]["sha256"] == "UNPROVISIONED", name


def test_toolchain_lock_matches_package_lock_hash():
    lock = json.loads((ROOT / "release" / "toolchain.lock.json").read_text(encoding="utf-8"))
    actual = hashlib.sha256((ROOT / "mobile" / "package-lock.json").read_bytes()).hexdigest()
    assert lock["capacitor"]["lockfileSha256"] == actual


def test_new_ui_classes_have_styles():
    tokens = set()

    def collect_classes(text):
        for match in re.finditer(r'class="([^"]+)"', text):
            for raw in match.group(1).split():
                cls = re.split(r"[^A-Za-z0-9_-]", raw, maxsplit=1)[0]
                if cls.startswith("sb-"):
                    tokens.add(cls)

    for text in (STATS_JS, BLUETOOTH_JS, UPDATE_JS):
        collect_classes(text)
    modal_block = INDEX_HTML[INDEX_HTML.index('id="stats-modal"'):INDEX_HTML.index('id="drop-notepad-input"')]
    collect_classes(modal_block)
    missing = sorted(t for t in tokens if f".{t}" not in STYLES)
    assert missing == [], f"Classes without CSS: {missing}"
    assert ".sb-sheet-overlay.hidden" in STYLES
    assert "[data-theme=\"neumorphic\"]" in STYLES
    assert ".sb-update-dot" in STYLES
