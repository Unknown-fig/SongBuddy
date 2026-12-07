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

    setBaseUrl(url) {
      this.baseUrl = (url || '').trim().replace(/\/+$/, '');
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
      const target = (testUrl || this.baseUrl || '').replace(/\/+$/, '');
      const healthEndpoint = `${target}/api/health`;
      const startTime = performance.now();
      try {
        const response = await fetch(healthEndpoint, { method: 'GET', cache: 'no-cache' });
        const latency = Math.round(performance.now() - startTime);
        if (response.ok) {
          const data = await response.json();
          return { success: true, latency, data };
        }
        return { success: false, status: response.status, latency };
      } catch (err) {
        return { success: false, error: err.message, latency: Math.round(performance.now() - startTime) };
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

    // Style Android status bar
    if (window.Capacitor.Plugins && window.Capacitor.Plugins.StatusBar) {
      try {
        const { StatusBar, Style } = window.Capacitor.Plugins;
        await StatusBar.setBackgroundColor({ color: '#0f1015' });
        await StatusBar.setStyle({ style: 'DARK' });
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
              Connect to your local SongBuddy Python streaming server, home network IP, or production hosted cloud backend.
            </p>
            <div class="sb-input-group">
              <label for="server-url-input">Server API URL</label>
              <input type="text" id="server-url-input" placeholder="e.g. http://192.168.1.100:8000 or http://127.0.0.1:8000" value="${apiConfig.baseUrl}" />
            </div>
            <div class="sb-quick-presets">
              <span>Quick Presets:</span>
              <button type="button" class="preset-pill" data-url="http://127.0.0.1:8000">Local (127.0.0.1)</button>
              <button type="button" class="preset-pill" data-url="http://10.0.2.2:8000">Android Emulator</button>
              <button type="button" class="preset-pill" data-url="">Current Origin</button>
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
      resultDiv.className = 'sb-test-result testing';
      resultDiv.textContent = 'Testing connection...';
      const res = await apiConfig.testConnection(input.value.trim());
      if (res.success) {
        resultDiv.className = 'sb-test-result success';
        resultDiv.textContent = `Connected! Latency: ${res.latency}ms (Status: Healthy)`;
      } else {
        resultDiv.className = 'sb-test-result error';
        resultDiv.textContent = `Connection failed: ${res.error || `HTTP ${res.status}`}`;
      }
    });

    saveBtn.addEventListener('click', () => {
      const val = input.value.trim();
      apiConfig.setBaseUrl(val);
      modal.classList.remove('active');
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
