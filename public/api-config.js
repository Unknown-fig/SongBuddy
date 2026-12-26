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

  // ---------------------------------------------------------------------------
  // Android 17+ (API 37) Local Network Protection helpers
  // ---------------------------------------------------------------------------
  function normalizeServerUrl(raw) {
    let val = (raw || '').trim();
    if (val && !/^https?:\/\//i.test(val)) {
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

  function isLoopbackHost(host) {
    if (!host) return false;
    return host === 'localhost' || host === '::1' || /^127\./.test(host);
  }

  // True for RFC1918, CGNAT, link-local, IPv6 ULA/link-local, mDNS, and single-label LAN hosts.
  function isLocalNetworkHost(rawUrl) {
    const host = extractHostname(rawUrl);
    if (!host || isLoopbackHost(host)) return false;
    if (/^(10|127)\./.test(host)) return true;
    if (/^192\.168\./.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
    if (/^169\.254\./.test(host)) return true;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true;
    if (host === '0.0.0.0') return true;
    if (/^(f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/.test(host)) return true;
    if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home.arpa')) return true;
    // Single-label hostnames (e.g. "my-pc") only resolve through local DNS / mDNS.
    return !host.includes('.') && !host.includes(':');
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
  const savedApiUrl = localStorage.getItem('songbuddy_api_url');
  let defaultBase = '';
  if (isCapacitor) {
    // Default Android emulator loopback or stored local network IP
    defaultBase = savedApiUrl || 'http://10.0.2.2:8000';
  } else if (isElectron) {
    defaultBase = savedApiUrl || 'http://127.0.0.1:8000';
  } else {
    defaultBase = savedApiUrl || '';
  }

  const apiConfig = {
    isElectron,
    isCapacitor,
    isStandalone,
    baseUrl: defaultBase.replace(/\/+$/, ''),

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
      this.baseUrl = normalizeServerUrl(url);
      if (this.baseUrl) {
        localStorage.setItem('songbuddy_api_url', this.baseUrl);
      } else {
        localStorage.removeItem('songbuddy_api_url');
      }
    },

    /**
     * Test connection to configured backend
     */
    async testConnection(testUrl) {
      const target = normalizeServerUrl(testUrl || this.baseUrl || '');
      if (!target) {
        return { success: false, error: 'No server URL configured', latency: 0 };
      }
      const healthEndpoint = `${target}/api/health`;
      const startTime = performance.now();
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 6000) : null;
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
          error: timedOut ? 'Connection timed out after 6s' : (err && err.message) || 'Network error',
          latency: Math.round(performance.now() - startTime)
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  };

  window.songBuddyApi = apiConfig;

  // Add platform markers to DOM root
  document.addEventListener('DOMContentLoaded', () => {
    const root = document.documentElement;
    if (isElectron) root.classList.add('is-electron');
    if (isCapacitor) root.classList.add('is-capacitor', 'is-android');
    if (isStandalone) root.classList.add('is-standalone');

      if (isElectron) {
      setupElectronBridge();
    }

      if (isCapacitor) {
      setupCapacitorBridge();
    }

    // Setup global server settings modal trigger
    setupServerSettingsUI();
  });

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

    // Style Android status bar to match the locked Editorial Light paper surface
    if (window.Capacitor.Plugins && window.Capacitor.Plugins.StatusBar) {
      try {
        const { StatusBar } = window.Capacitor.Plugins;
        await StatusBar.setBackgroundColor({ color: '#f6f1e6' });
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
        // 1. Close Lyrics view if open
        const lyricsOverlay = document.getElementById('lyrics-overlay');
        if (lyricsOverlay && !lyricsOverlay.classList.contains('hidden')) {
          if (window.songBuddyControls && window.songBuddyControls.toggleLyrics) {
            window.songBuddyControls.toggleLyrics();
            return;
          }
        }

        // 2. Close Server Modal if open
        const serverModal = document.getElementById('server-settings-modal');
        if (serverModal && serverModal.classList.contains('active')) {
          serverModal.classList.remove('active');
          return;
        }

        // 3. Close mobile queue drawer if open
        const queueOverlay = document.getElementById('queue-drawer-overlay');
        if (queueOverlay && !queueOverlay.classList.contains('hidden')) {
          if (window.songBuddyControls && window.songBuddyControls.closeQueueDrawer) {
            window.songBuddyControls.closeQueueDrawer();
          } else {
            queueOverlay.classList.add('hidden');
            queueOverlay.setAttribute('aria-hidden', 'true');
          }
          return;
        }

        // 4. Return to home view if in search/library
        if (window.state && window.state.activeView !== 'home') {
          if (typeof window.switchView === 'function') {
            window.switchView('home');
            return;
          }
        }

        // 5. Double tap to exit app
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

    // Startup check: make sure LAN access is granted (Android 17+), then verify the backend.
    (async () => {
      const target = apiConfig.baseUrl;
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

      let perm = await apiConfig.ensureLocalNetworkAccess(target);
      if (perm.denied) {
        openModalWith('', 'permission');
        return;
      }
      if (perm.prompted && perm.granted) {
        // The WebView started fetching before permission existed, so reload once with access.
        if (!sessionStorage.getItem('sb_lnp_reloaded')) {
          sessionStorage.setItem('sb_lnp_reloaded', '1');
          window.location.reload();
          return;
        }
      }
      sessionStorage.removeItem('sb_lnp_reloaded');

      let res = await apiConfig.testConnection(target);
      if (res && res.success) return;

      // A hostname that looked public may resolve to a LAN address; ask for permission and retry.
      if (perm.required && !perm.granted) {
        perm = await apiConfig.ensureLocalNetworkAccess(target, { forcePrompt: true });
        if (perm.denied) {
          openModalWith('', 'permission');
          return;
        }
        if (perm.granted) {
          if (!sessionStorage.getItem('sb_lnp_reloaded')) {
            sessionStorage.setItem('sb_lnp_reloaded', '1');
            window.location.reload();
            return;
          }
          res = await apiConfig.testConnection(target);
          if (res && res.success) return;
        }
      }

      if (!localStorage.getItem('songbuddy_api_url')) {
        openModalWith(`No server answered at ${apiConfig.baseUrl || 'the current origin'}. Start server.py, then tap Test Connection.`);
      } else if (window.showToast) {
        window.showToast('Cannot reach your SongBuddy server. Tap your avatar → Server Connection.');
      }
    })().catch((e) => console.warn('Startup connection check failed:', e));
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

  function isValidHttpUrl(val) {
    try {
      const parsed = new URL(val);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (e) {
      return false;
    }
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
                ? 'Point the app at your SongBuddy streaming server. On the Android emulator use http://10.0.2.2:8000. On a phone, start server.py on your computer and enter its Wi-Fi address, e.g. http://192.168.1.20:8000.'
                : 'Connect to your local SongBuddy Python streaming server, home network IP, or production hosted cloud backend.'}
            </p>
            <div class="sb-input-group">
              <label for="server-url-input">Server API URL</label>
              <input type="text" id="server-url-input" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="e.g. http://192.168.1.100:8000 or http://127.0.0.1:8000" value="${apiConfig.baseUrl}" />
            </div>
            <div class="sb-quick-presets">
              <span>Quick Presets:</span>
              ${isCapacitor ? '' : '<button type="button" class="preset-pill" data-url="http://127.0.0.1:8000">Local (127.0.0.1)</button>'}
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
        resultDiv.textContent = 'Enter a server URL, e.g. http://10.0.2.2:8000 (emulator) or http://192.168.1.20:8000 (phone on the same Wi-Fi).';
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
    };
  }
})();
