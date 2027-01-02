/**
 * SongBuddy Cross-Platform Integration & Device Bridge
 * Supports Web, Electron Desktop, and Capacitor Android
 */

(function () {
  'use strict';

  // Detect Platform Environment
  const isElectron = !!(window.electronAPI && window.electronAPI.isElectron);
  const isCapacitor = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  // Hosted SongBuddy backend (Vercel). The Android app ships pointed here so a
  // fresh install works on a phone with zero server setup. A saved LAN/emulator
  // URL still takes priority and the runtime falls back here if it is unreachable.
  const HOSTED_BACKEND_URL = 'https://songbuddy-swart.vercel.app';
  const STARTUP_TEST_TIMEOUT_MS = 4500;
  const APP_BUILD = '1.4.2';

  // Resolves once native bridge startup checks (including any hosted fallback)
  // have settled. app.js awaits this before its first API call so the runtime
  // baseUrl is final before trending/search/radio fetches go out.
  let resolveApiReady;
  const apiReadyPromise = new Promise((resolve) => {
    resolveApiReady = resolve;
  });

  // ---------------------------------------------------------------------------
  // Android 17+ (API 37) Local Network Protection helpers
  // ---------------------------------------------------------------------------
  function normalizeServerUrl(raw) {
    let val = (raw || '').trim();
    if (val && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(val)) {
      val = `http://${val}`;
    }
    return val.replace(/\/+$/, '');
  }

  function extractHostname(raw) {
    const normalized = normalizeServerUrl(raw);
    if (!normalized) return '';
    try {
      return new URL(normalized).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    } catch (e) {
      return '';
    }
  }

  function parseIPv4(host) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
    const parts = host.split('.').map((part) => Number(part));
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return parts;
  }

  function isLoopbackHost(host) {
    const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!h) return false;
    if (h === 'localhost' || h === '::1') return true;
    const ip = parseIPv4(h);
    return !!ip && ip[0] === 127;
  }

  // True for RFC1918, CGNAT, link-local, IPv6 ULA/link-local, mDNS, and single-label LAN hosts.
  function isLocalNetworkHost(rawUrl) {
    const host = extractHostname(rawUrl);
    if (!host || isLoopbackHost(host)) return false;
    const ip = parseIPv4(host);
    if (ip) {
      const [a, b] = ip;
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 169 && b === 254) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      if (a === 0 && ip[1] === 0 && ip[2] === 0 && ip[3] === 0) return true;
      return false;
    }
    if (host.includes(':')) {
      return /^(f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/.test(host);
    }
    if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home.arpa')) return true;
    // Single-label hostnames (e.g. "my-pc") only resolve through local DNS / mDNS.
    return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host);
  }

  function getLocalNetworkPlugin() {
    if (!isCapacitor) return null;
    const cap = window.Capacitor;
    return (cap && cap.Plugins && cap.Plugins.LocalNetwork) || null;
  }

  async function checkLocalNetworkPermission() {
    const plugin = getLocalNetworkPlugin();
    if (!plugin || typeof plugin.check !== 'function') {
      return { granted: true, required: false, supported: false };
    }
    try {
      const res = await plugin.check();
      return { granted: !!(res && res.granted), required: !!(res && res.required), supported: true };
    } catch (e) {
      console.warn('LocalNetwork permission check failed:', e);
      // Fail open; the actual network request will surface any real block.
      return { granted: true, required: false, supported: false };
    }
  }

  async function requestLocalNetworkPermission() {
    const plugin = getLocalNetworkPlugin();
    if (!plugin || typeof plugin.request !== 'function') {
      return { granted: true, required: false, supported: false };
    }
    try {
      const res = await plugin.request();
      return { granted: !!(res && res.granted), required: !!(res && res.required), supported: true };
    } catch (e) {
      console.warn('LocalNetwork permission request failed:', e);
      return { granted: false, required: true, supported: false };
    }
  }

  /**
   * Makes sure the app may reach a LAN server on Android 17+.
   * Prompts for ACCESS_LOCAL_NETWORK when the target is a local-network address, or when
   * forcePrompt is set (used after a public-looking hostname fails and may resolve locally).
   */
  async function ensureLocalNetworkAccess(rawUrl, options) {
    const opts = options || {};
    const targetIsLocal = isLocalNetworkHost(rawUrl);
    const base = { ok: true, granted: true, required: false, prompted: false, denied: false, targetIsLocal };
    if (!isCapacitor) return base;

    const current = await checkLocalNetworkPermission();
    if (!current.required) return base;
    if (current.granted) return { ...base, required: true };
    if (!targetIsLocal && !opts.forcePrompt) {
      // Do not interrupt for public hosts; the caller can retry with forcePrompt on failure.
      return { ...base, granted: false, required: true };
    }

    const requested = await requestLocalNetworkPermission();
    return {
      ok: requested.granted,
      granted: requested.granted,
      required: true,
      prompted: true,
      denied: !requested.granted,
      targetIsLocal
    };
  }

  // Persistent server configuration for mobile & desktop
  let savedApiUrl = '';
  try {
    const storedRaw = normalizeServerUrl(localStorage.getItem('songbuddy_api_url') || '');
    if (storedRaw && isValidHttpUrl(storedRaw)) {
      savedApiUrl = storedRaw;
    } else if (storedRaw) {
      // Drop tampered/legacy values (e.g. non-http schemes or embedded credentials).
      localStorage.removeItem('songbuddy_api_url');
    }
  } catch (e) {
    savedApiUrl = '';
  }
  let defaultBase = '';
  if (isCapacitor) {
    // Saved LAN/emulator server first; otherwise the hosted backend (works on a
    // physical phone out of the box).
    defaultBase = savedApiUrl || HOSTED_BACKEND_URL;
  } else if (isElectron) {
    defaultBase = savedApiUrl || 'http://127.0.0.1:8000';
  } else {
    defaultBase = savedApiUrl || '';
  }

  function formatTimeoutSeconds(timeoutMs) {
    const secs = timeoutMs / 1000;
    return Number.isInteger(secs) ? String(secs) : secs.toFixed(1);
  }

  const apiConfig = {
    isElectron,
    isCapacitor,
    isStandalone,
    build: APP_BUILD,
    hostedBase: HOSTED_BACKEND_URL,
    baseUrl: defaultBase.replace(/\/+$/, ''),
    ready: apiReadyPromise,

    /**
     * Resolves an API endpoint with the proper protocol/host.
     */
    url(endpoint) {
      if (!endpoint) return '';
      if (endpoint.startsWith('http://') || endpoint.startsWith('https://') || endpoint.startsWith('data:')) {
        return endpoint;
      }
      const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
      if (!this.baseUrl) {
        return cleanEndpoint;
      }
      return `${this.baseUrl}${cleanEndpoint}`;
    },

    normalizeServerUrl,
    extractHostname,
    isLoopbackHost,
    isLocalNetworkHost,
    checkLocalNetworkPermission,
    requestLocalNetworkPermission,
    ensureLocalNetworkAccess,

    setBaseUrl(url) {
      const normalized = normalizeServerUrl(url);
      if (normalized && !isValidHttpUrl(normalized)) {
        throw new Error('Invalid server URL. Use https:// or a local http:// address.');
      }
      this.baseUrl = normalized;
      try {
        if (this.baseUrl) {
          localStorage.setItem('songbuddy_api_url', this.baseUrl);
        } else {
          localStorage.removeItem('songbuddy_api_url');
        }
      } catch (e) {
        // Storage unavailable; the in-memory baseUrl is still updated.
      }
    },

    /**
     * Test connection to configured backend
     */
    async testConnection(testUrl, options) {
      const opts = options || {};
      const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 6000;
      const target = normalizeServerUrl(testUrl || this.baseUrl || '');
      if (!target) {
        return { success: false, error: 'No server URL configured', latency: 0 };
      }
      const healthEndpoint = `${target}/api/health`;
      const startTime = performance.now();
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        const response = await fetch(healthEndpoint, {
          method: 'GET',
          cache: 'no-cache',
          signal: controller ? controller.signal : undefined
        });
        const latency = Math.round(performance.now() - startTime);
        if (response.ok) {
          const data = await response.json();
          return { success: true, latency, data };
        }
        return { success: false, status: response.status, latency };
      } catch (err) {
        const timedOut = err && err.name === 'AbortError';
        return {
          success: false,
          error: timedOut ? `Connection timed out after ${formatTimeoutSeconds(timeoutMs)}s` : (err && err.message) || 'Network error',
          latency: Math.round(performance.now() - startTime)
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  };

  window.songBuddyApi = apiConfig;

  // Add platform markers to DOM root
  function onDomReady() {
    const root = document.documentElement;
    if (isElectron) root.classList.add('is-electron');
    if (isCapacitor) root.classList.add('is-capacitor', 'is-android');
    if (isStandalone) root.classList.add('is-standalone');

    if (isElectron) {
      setupElectronBridge();
    }

    // Setup global server settings modal trigger
    setupServerSettingsUI();

    if (isCapacitor) {
      setupCapacitorBridge()
        .catch((e) => console.warn('Capacitor bridge setup failed:', e))
        .then(() => {
          if (typeof resolveApiReady === 'function') resolveApiReady();
        });
    } else if (typeof resolveApiReady === 'function') {
      resolveApiReady();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onDomReady);
  } else {
    onDomReady();
  }

  function setupElectronBridge() {
    // Wire up titlebar buttons if present
    const minBtn = document.getElementById('win-min-btn');
    const maxBtn = document.getElementById('win-max-btn');
    const closeBtn = document.getElementById('win-close-btn');

    if (minBtn) minBtn.addEventListener('click', () => window.electronAPI.minimize());
    if (maxBtn) maxBtn.addEventListener('click', () => window.electronAPI.maximize());
    if (closeBtn) closeBtn.addEventListener('click', () => window.electronAPI.close());

    // Listen for hardware/taskbar media keys from Electron
    window.electronAPI.onMediaControl((action) => {
      console.log('[Native Media Control Action]:', action);
      if (window.songBuddyControls) {
        switch (action) {
          case 'playpause':
            window.songBuddyControls.togglePlay();
            break;
          case 'next':
            window.songBuddyControls.nextTrack();
            break;
          case 'prev':
            window.songBuddyControls.prevTrack();
            break;
          case 'stop':
            window.songBuddyControls.stopTrack();
            break;
        }
      }
    });
  }

  async function setupCapacitorBridge() {
    console.log('[SongBuddy Android Native Bridge Initialized]');

    // Style Android status bar to match the locked Light mist surface
    if (window.Capacitor.Plugins && window.Capacitor.Plugins.StatusBar) {
      try {
        const { StatusBar } = window.Capacitor.Plugins;
        await StatusBar.setBackgroundColor({ color: '#f7f7fc' });
        await StatusBar.setStyle({ style: 'LIGHT' });
      } catch (e) {
        console.warn('StatusBar plugin error:', e);
      }
    }

    // Handle Android Hardware Back Button
    if (window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
      const { App } = window.Capacitor.Plugins;
      let lastBackPress = 0;

      App.addListener('backButton', ({ canGoBack }) => {
        const controls = window.songBuddyControls || {};

        // Every back press that closes something or steps back a level resets
        // the exit timer, so a later press on Home always needs a fresh double-tap.
        const consumed = () => {
          lastBackPress = 0;
        };

        // 1. Close Lyrics view if open
        const lyricsOverlay = document.getElementById('lyrics-overlay');
        if (lyricsOverlay && !lyricsOverlay.classList.contains('hidden')) {
          if (typeof controls.toggleLyrics === 'function') {
            controls.toggleLyrics();
            consumed();
            return;
          }
        }

        // 2. Close mobile search drawer if open
        const mobileSearchDrawer = document.getElementById('mobile-search-drawer');
        if (mobileSearchDrawer && !mobileSearchDrawer.classList.contains('hidden')) {
          if (typeof controls.closeMobileSearch === 'function') {
            controls.closeMobileSearch();
          } else {
            mobileSearchDrawer.classList.add('hidden');
            mobileSearchDrawer.setAttribute('aria-hidden', 'true');
          }
          consumed();
          return;
        }

        // 3. Close Server Modal if open
        const serverModal = document.getElementById('server-settings-modal');
        if (serverModal && serverModal.classList.contains('active')) {
          serverModal.classList.remove('active');
          serverModal.setAttribute('aria-hidden', 'true');
          consumed();
          return;
        }

        // 4. Close mobile queue drawer if open
        const queueOverlay = document.getElementById('queue-drawer-overlay');
        if (queueOverlay && !queueOverlay.classList.contains('hidden')) {
          if (typeof controls.closeQueueDrawer === 'function') {
            controls.closeQueueDrawer();
          } else {
            queueOverlay.classList.add('hidden');
            queueOverlay.setAttribute('aria-hidden', 'true');
          }
          consumed();
          return;
        }

        // 5. Close dock account popover if open
        const dockPopover = document.getElementById('dock-user-popover');
        if (dockPopover && !dockPopover.classList.contains('hidden')) {
          if (typeof controls.closeDockPopover === 'function') {
            controls.closeDockPopover();
          } else {
            dockPopover.classList.add('hidden');
            document.body.classList.remove('dock-popover-open');
          }
          consumed();
          return;
        }

        // 6. Close sign-in overlay if open
        const authOverlay = document.getElementById('auth-overlay');
        if (authOverlay && !authOverlay.classList.contains('hidden')) {
          if (typeof controls.closeAuthModal === 'function') {
            controls.closeAuthModal();
          } else {
            authOverlay.classList.add('hidden');
            authOverlay.setAttribute('aria-hidden', 'true');
          }
          consumed();
          return;
        }

        // 7. Close TV / Cinema Ambilight mode if open
        const cinemaModal = document.getElementById('cinema-ambilight-modal');
        if (cinemaModal && !cinemaModal.classList.contains('hidden')) {
          if (typeof controls.closeCinema === 'function') {
            controls.closeCinema();
          } else {
            cinemaModal.classList.add('hidden');
            cinemaModal.setAttribute('aria-hidden', 'true');
          }
          consumed();
          return;
        }

        // 8. Close Stats, Device Control, and App Update sheets if open
        const sheetModals = [
          ['profile-edit-sheet', 'closeProfileEditSheet'],
          ['stats-modal', 'closeStatsModal'],
          ['bluetooth-modal', 'closeBluetoothModal'],
          ['app-update-modal', 'closeAppUpdateModal']
        ];
        for (const [modalId, closeFnName] of sheetModals) {
          const sheetModal = document.getElementById(modalId);
          if (sheetModal && !sheetModal.classList.contains('hidden')) {
            if (typeof controls[closeFnName] === 'function') {
              controls[closeFnName]();
            } else {
              sheetModal.classList.add('hidden');
              sheetModal.setAttribute('aria-hidden', 'true');
            }
            consumed();
            return;
          }
        }

        // 9. On phones, back from the Now Playing tab (or any non-Home view)
        // returns to the Home tab first instead of leaving the app.
        if (typeof controls.goHomeTab === 'function' && controls.goHomeTab()) {
          consumed();
          return;
        }

        // 10. Return to home view if in search/library/radio
        if (window.state && window.state.activeView !== 'home') {
          if (typeof window.switchView === 'function') {
            window.switchView('home');
            consumed();
            return;
          }
        }

        // 11. Double tap to exit app
        const now = Date.now();
        if (now - lastBackPress < 2000) {
          App.exitApp();
        } else {
          lastBackPress = now;
          if (window.showToast) {
            window.showToast('Press back again to exit', 'info');
          } else {
            console.log('Press back again to exit');
          }
        }
      });
    }

    // Startup check: make sure LAN access is granted (Android 17+), verify the backend,
    // and fall back to the hosted backend at runtime when a saved LAN server is unreachable.
    // Returns a promise that settles when the runtime baseUrl is final.
    const runStartupConnectionCheck = async () => {
      const hasSavedUrl = !!savedApiUrl;
      const target = apiConfig.baseUrl;
      const isHostedTarget = target === HOSTED_BACKEND_URL;

      const openModalWith = (message, extraClass) => {
        setTimeout(() => {
          if (typeof window.openServerSettings === 'function') {
            window.openServerSettings();
            const resultDiv = document.getElementById('server-test-result');
            if (resultDiv) {
              if (extraClass === 'permission') {
                showLocalNetworkError(resultDiv);
              } else {
                resultDiv.className = 'sb-test-result error';
                resultDiv.textContent = message;
              }
            }
          }
        }, 700);
      };

      const isStaleLocalAlias = (rawUrl) => {
        const host = extractHostname(rawUrl);
        return !!host && (isLoopbackHost(host) || host === '10.0.2.2' || host === '10.0.3.2');
      };

      const tryHostedFallback = async () => {
        if (isHostedTarget) return false;
        const hostedRes = await apiConfig.testConnection(HOSTED_BACKEND_URL, { timeoutMs: STARTUP_TEST_TIMEOUT_MS });
        if (!hostedRes || !hostedRes.success) return false;
        // Runtime-only switch for real LAN servers: keep the user's saved URL so
        // their own server is tried again next launch, but every API call now
        // goes to SongBuddy Cloud.
        apiConfig.baseUrl = HOSTED_BACKEND_URL;
        if (savedApiUrl && isStaleLocalAlias(savedApiUrl)) {
          // Loopback and Android-emulator host aliases (localhost, 127.x,
          // 10.0.2.2, 10.0.3.2) can never reach a server from a physical phone.
          // Drop the stale value so the next launch starts directly on SongBuddy
          // Cloud instead of waiting out the health-check timeout again.
          savedApiUrl = '';
          try {
            localStorage.removeItem('songbuddy_api_url');
          } catch (e) {
            // Storage unavailable; the runtime switch still keeps the app usable.
          }
        }
        if (window.showToast) {
          window.showToast('Your server is unreachable — using SongBuddy Cloud for now.', 3600);
        }
        return true;
      };

      let perm = await apiConfig.ensureLocalNetworkAccess(target);
      if (perm.denied) {
        if (await tryHostedFallback()) return;
        openModalWith('', 'permission');
        return;
      }
      if (perm.prompted && perm.granted) {
        // The WebView started fetching before permission existed, so reload once with access.
        if (!sessionStorage.getItem('sb_lnp_reloaded')) {
          sessionStorage.setItem('sb_lnp_reloaded', '1');
          if (typeof resolveApiReady === 'function') resolveApiReady();
          window.location.reload();
          return;
        }
      }
      sessionStorage.removeItem('sb_lnp_reloaded');

      let res = await apiConfig.testConnection(target, { timeoutMs: STARTUP_TEST_TIMEOUT_MS });
      if (res && res.success) return;

      // A saved hostname that looked public may resolve to a LAN address (local DNS,
      // mDNS, split-horizon). Ask for Nearby devices permission and retry once.
      // Skip this for the hosted default: it is a real public service and needs no
      // local-network permission to fail over.
      if (perm.required && !perm.granted && !isHostedTarget) {
        perm = await apiConfig.ensureLocalNetworkAccess(target, { forcePrompt: true });
        if (perm.denied) {
          if (await tryHostedFallback()) return;
          openModalWith('', 'permission');
          return;
        }
        if (perm.granted) {
          if (!sessionStorage.getItem('sb_lnp_reloaded')) {
            sessionStorage.setItem('sb_lnp_reloaded', '1');
            if (typeof resolveApiReady === 'function') resolveApiReady();
            window.location.reload();
            return;
          }
          res = await apiConfig.testConnection(target, { timeoutMs: STARTUP_TEST_TIMEOUT_MS });
          if (res && res.success) return;
        }
      }

      // Saved LAN/emulator/custom server failed: fall back to hosted so the app stays usable.
      if (await tryHostedFallback()) return;

      if (!hasSavedUrl && !isHostedTarget) {
        // Only a local/self-hosted default should ask the user to start server.py.
        openModalWith(`No server answered at ${apiConfig.baseUrl || 'the current origin'}. Start server.py, then tap Test Connection.`);
      } else if (hasSavedUrl && window.showToast) {
        window.showToast('Cannot reach your SongBuddy server. Tap your avatar → Server Connection.');
      }
      // Hosted cloud unreachable on a cold/weak connection: stay silent and let
      // the app fall back to its built-in catalog instead of popping a setup modal.
    };

    await runStartupConnectionCheck().catch((e) => console.warn('Startup connection check failed:', e));
  }

  function showLocalNetworkError(resultDiv) {
    if (!resultDiv) return;
    resultDiv.className = 'sb-test-result error';
    resultDiv.textContent = 'Local network access is blocked. SongBuddy needs the Nearby devices permission to reach a server on your Wi-Fi/LAN. Allow it in Android Settings → Apps → SongBuddy → Permissions → Nearby devices, then try again.';
    const plugin = getLocalNetworkPlugin();
    if (plugin && typeof plugin.openSettings === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sb-permission-btn';
      btn.textContent = 'Open App Settings';
      btn.addEventListener('click', () => {
        Promise.resolve(plugin.openSettings()).catch((e) => console.warn('openSettings failed:', e));
      });
      resultDiv.appendChild(document.createTextNode(' '));
      resultDiv.appendChild(btn);
    }
  }

  function escapeHtmlAttr(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  // Base URL policy: https for public hosts; http only for loopback/LAN targets
  // (localhost, 127.x, 10.x, 172.16-31.x, 192.168.x, emulator aliases, mDNS).
  // Credentials, query strings, and non-http(s) schemes are rejected.
  function parseServerUrl(raw) {
    const normalized = normalizeServerUrl(raw);
    if (!normalized) return null;
    let parsed;
    try {
      parsed = new URL(normalized);
    } catch (e) {
      return null;
    }
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.search || parsed.hash) return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return null;
    if (protocol === 'http:' && !isLoopbackHost(host) && !isLocalNetworkHost(normalized)) {
      return null;
    }
    return normalized;
  }

  function isValidHttpUrl(val) {
    return !!parseServerUrl(val);
  }

  function setupServerSettingsUI() {
    // Inject Server Settings Modal into body
    const modalHtml = `
      <div id="server-settings-modal" class="sb-modal-overlay">
        <div class="sb-modal-card">
          <div class="sb-modal-header">
            <div class="sb-modal-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="2" y="2" width="20" height="8" rx="2" ry="2"></rect>
                <rect x="2" y="14" width="20" height="8" rx="2" ry="2"></rect>
                <line x1="6" y1="6" x2="6.01" y2="6"></line>
                <line x1="6" y1="18" x2="6.01" y2="18"></line>
              </svg>
              <span>App Backend Connection</span>
            </div>
            <button id="close-server-modal-btn" class="sb-modal-close" aria-label="Close">&times;</button>
          </div>
          <div class="sb-modal-body">
            <p class="sb-modal-desc">
              ${isCapacitor
                ? 'SongBuddy Cloud works out of the box with no setup. To use your own server instead, start server.py on your computer and enter its Wi-Fi address (e.g. http://192.168.1.20:8000), or use http://10.0.2.2:8000 on the Android emulator.'
                : 'Connect to your local SongBuddy Python streaming server, home network IP, or the hosted SongBuddy Cloud backend.'}
            </p>
            <p class="sb-build-tag">App build ${APP_BUILD} · Cloud: ${HOSTED_BACKEND_URL.replace(/^https?:\/\//, '')}</p>
            <div class="sb-input-group">
              <label for="server-url-input">Server API URL</label>
              <input type="text" id="server-url-input" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="e.g. http://192.168.1.100:8000 or https://songbuddy-swart.vercel.app" value="${escapeHtmlAttr(apiConfig.baseUrl)}" />
            </div>
            <div class="sb-quick-presets">
              <span>Quick Presets:</span>
              ${isCapacitor ? '' : '<button type="button" class="preset-pill" data-url="http://127.0.0.1:8000">Local (127.0.0.1)</button>'}
              <button type="button" class="preset-pill" data-url="${HOSTED_BACKEND_URL}">SongBuddy Cloud</button>
              <button type="button" class="preset-pill" data-url="http://10.0.2.2:8000">Android Emulator</button>
              ${isCapacitor ? '' : '<button type="button" class="preset-pill" data-url="">Current Origin</button>'}
            </div>
            <div id="server-test-result" class="sb-test-result"></div>
          </div>
          <div class="sb-modal-footer">
            <button id="test-server-btn" class="sb-btn sb-btn-outline">Test Connection</button>
            <button id="save-server-btn" class="sb-btn sb-btn-primary">Save & Connect</button>
          </div>
        </div>
      </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);

    const modal = document.getElementById('server-settings-modal');
    const input = document.getElementById('server-url-input');
    const resultDiv = document.getElementById('server-test-result');
    const closeBtn = document.getElementById('close-server-modal-btn');
    const testBtn = document.getElementById('test-server-btn');
    const saveBtn = document.getElementById('save-server-btn');

    closeBtn.addEventListener('click', () => modal.classList.remove('active'));
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.remove('active');
    });

    document.querySelectorAll('.preset-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        input.value = pill.getAttribute('data-url');
      });
    });

    testBtn.addEventListener('click', async () => {
      const target = apiConfig.normalizeServerUrl(input.value);
      if (!target) {
        resultDiv.className = 'sb-test-result error';
        resultDiv.textContent = 'Enter a server URL first.';
        return;
      }
      if (!isValidHttpUrl(target)) {
        resultDiv.className = 'sb-test-result error';
        resultDiv.textContent = 'That does not look like a valid server URL. Use http://host:port.';
        return;
      }
      input.value = target;

      resultDiv.className = 'sb-test-result testing';
      resultDiv.textContent = 'Testing connection...';
      let perm = await apiConfig.ensureLocalNetworkAccess(target);
      if (perm.denied) {
        showLocalNetworkError(resultDiv);
        return;
      }

      let res = await apiConfig.testConnection(target);
      if (!res.success && perm.required && !perm.granted) {
        // Public-looking hostname that may resolve onto the LAN: request access and retry once.
        perm = await apiConfig.ensureLocalNetworkAccess(target, { forcePrompt: true });
        if (perm.denied) {
          showLocalNetworkError(resultDiv);
          return;
        }
        if (perm.granted) {
          resultDiv.className = 'sb-test-result testing';
          resultDiv.textContent = 'Testing connection...';
          res = await apiConfig.testConnection(target);
        }
      }

      if (res.success) {
        resultDiv.className = 'sb-test-result success';
        resultDiv.textContent = `Connected! Latency: ${res.latency}ms (Status: Healthy)`;
      } else {
        resultDiv.className = 'sb-test-result error';
        resultDiv.textContent = `Connection failed: ${res.error || `HTTP ${res.status}`}`;
      }
    });

    saveBtn.addEventListener('click', async () => {
      const val = apiConfig.normalizeServerUrl(input.value);
      if (isCapacitor && !val) {
        resultDiv.className = 'sb-test-result error';
        resultDiv.textContent = `Enter a server URL, or tap SongBuddy Cloud (${HOSTED_BACKEND_URL}) for the hosted backend. For a local server use http://10.0.2.2:8000 (emulator) or http://192.168.x.x:8000 (phone on the same Wi-Fi).`;
        return;
      }
      if (val && !isValidHttpUrl(val)) {
        resultDiv.className = 'sb-test-result error';
        resultDiv.textContent = 'That does not look like a valid server URL. Use http://host:port.';
        return;
      }
      input.value = val;

      if (isCapacitor) {
        const perm = await apiConfig.ensureLocalNetworkAccess(val);
        if (perm.denied) {
          showLocalNetworkError(resultDiv);
          return;
        }
      }

      apiConfig.setBaseUrl(val);
      modal.classList.remove('active');

      if (isCapacitor) {
        // Reload so every view refetches from the newly selected backend.
        window.location.reload();
        return;
      }
      if (window.showToast) {
        window.showToast(`Server URL updated: ${val || 'Current Origin'}`, 'success');
      }
    });

    // Provide global open trigger
    window.openServerSettings = function () {
      input.value = apiConfig.baseUrl;
      resultDiv.className = 'sb-test-result';
      resultDiv.textContent = '';
      modal.classList.add('active');
      modal.setAttribute('aria-hidden', 'false');
    };

    // Bind dropdown entry here (no inline onclick attribute; CSP blocks those).
    const serverConnBtn = document.getElementById('btn-server-connection');
    if (serverConnBtn) {
      serverConnBtn.addEventListener('click', () => {
        if (typeof window.openServerSettings === 'function') window.openServerSettings();
      });
    }
  }
})();
