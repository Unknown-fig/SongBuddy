/**
 * SongBuddy Firebase Auth & Cloud Firestore Sync Bridge
 *
 * Provides real Firebase Authentication (Email/Password + Google) and
 * Cloud Firestore user library persistence (`users/{uid}`) so liked tracks,
 * custom playlists, and listening history survive browser cache/storage clears.
 */

const FIREBASE_SDK_VERSION = '11.1.0';
const SDK_BASE = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;

let _initPromise = null;
let _auth = null;
let _db = null;
let _sdk = null;
let _currentUser = null;
const _authListeners = new Set();
const LOCAL_AVATAR_FALLBACK = '/assets/avatar-guest.svg';

function markCloudReady() {
  try {
    window.dispatchEvent(new CustomEvent('songbuddy:cloud-ready'));
  } catch (_) {}
}

function getConfig() {
  const cfg = window.SONGBUDDY_FIREBASE_CONFIG;
  if (!cfg || typeof cfg !== 'object') return null;
  if (!cfg.apiKey || !cfg.projectId || !cfg.appId) return null;
  return cfg;
}

function isConfigured() {
  return Boolean(window.__SONGBUDDY_FIREBASE_ADAPTER__ || getConfig());
}

function mapUser(fbUser) {
  if (!fbUser) return null;
  const email = fbUser.email || '';
  const fallbackName = email ? email.split('@')[0] : 'Listener';
  return {
    id: fbUser.uid,
    uid: fbUser.uid,
    name: fbUser.displayName || fallbackName,
    email,
    avatar: fbUser.photoURL || LOCAL_AVATAR_FALLBACK,
    plan: 'Cloud Synced',
    provider: fbUser.providerData?.[0]?.providerId || 'password'
  };
}

function notifyAuthListeners(user) {
  _currentUser = user;
  for (const cb of _authListeners) {
    try {
      cb(user);
    } catch (err) {
      console.warn('[SongBuddy Cloud] Auth listener error:', err);
    }
  }
}

async function ensureInitialized() {
  if (window.__SONGBUDDY_FIREBASE_ADAPTER__) {
    if (!_initPromise) {
      _initPromise = Promise.resolve().then(() => {
        const adapter = window.__SONGBUDDY_FIREBASE_ADAPTER__;
        if (typeof adapter.onAuthStateChanged === 'function') {
          adapter.onAuthStateChanged((u) => notifyAuthListeners(mapUser(u)));
        }
        markCloudReady();
        return { adapter };
      });
    }
    return _initPromise;
  }

  const cfg = getConfig();
  if (!cfg) {
    const err = new Error('Firebase is not configured yet. Add your Firebase project keys in public/firebase-config.js.');
    err.code = 'songbuddy/firebase-not-configured';
    throw err;
  }

  if (!_initPromise) {
    _initPromise = (async () => {
      const [appMod, authMod, fsMod] = await Promise.all([
        import(`${SDK_BASE}/firebase-app.js`),
        import(`${SDK_BASE}/firebase-auth.js`),
        import(`${SDK_BASE}/firebase-firestore.js`)
      ]);

      const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(cfg);
      const auth = authMod.getAuth(app);
      const db = fsMod.getFirestore(app);

      _auth = auth;
      _db = db;
      _sdk = { appMod, authMod, fsMod };

      authMod.onAuthStateChanged(auth, (fbUser) => {
        notifyAuthListeners(mapUser(fbUser));
      });

      markCloudReady();
      return { app, auth, db, sdk: _sdk };
    })().catch((err) => {
      _initPromise = null;
      throw err;
    });
  }

  return _initPromise;
}

function formatAuthError(err) {
  const code = err?.code || '';
  const map = {
    'songbuddy/firebase-not-configured': err.message,
    'auth/invalid-email': 'Please enter a valid email address.',
    'auth/user-disabled': 'This account has been disabled.',
    'auth/user-not-found': 'No account found with that email.',
    'auth/wrong-password': 'Incorrect password.',
    'auth/invalid-credential': 'Invalid email or password.',
    'auth/email-already-in-use': 'An account with this email already exists.',
    'auth/weak-password': 'Password must be at least 6 characters.',
    'auth/popup-closed-by-user': 'Sign-in popup was closed before completing.',
    'auth/unauthorized-domain': `Domain "${window.location.hostname}" is not authorized in Firebase Console (Authentication > Settings > Authorized domains).`,
    'auth/network-request-failed': 'Network error while contacting Firebase Authentication.'
  };
  return map[code] || err?.message || 'Authentication failed.';
}

async function signInWithEmail(email, password) {
  const ctx = await ensureInitialized();
  if (ctx.adapter) {
    const u = await ctx.adapter.signInWithEmail(email, password);
    return mapUser(u);
  }
  const cred = await _sdk.authMod.signInWithEmailAndPassword(_auth, email, password);
  return mapUser(cred.user);
}

async function registerWithEmail(name, email, password) {
  const ctx = await ensureInitialized();
  if (ctx.adapter) {
    const u = await ctx.adapter.registerWithEmail(name, email, password);
    return mapUser(u);
  }
  const cred = await _sdk.authMod.createUserWithEmailAndPassword(_auth, email, password);
  if (name && cred.user) {
    await _sdk.authMod.updateProfile(cred.user, { displayName: name });
  }
  return mapUser(cred.user);
}

async function signInWithGoogle() {
  const ctx = await ensureInitialized();
  if (ctx.adapter) {
    const u = await ctx.adapter.signInWithGoogle();
    return mapUser(u);
  }
  const provider = new _sdk.authMod.GoogleAuthProvider();
  const cred = await _sdk.authMod.signInWithPopup(_auth, provider);
  return mapUser(cred.user);
}

async function sendPasswordReset(email) {
  const ctx = await ensureInitialized();
  if (ctx.adapter) {
    return ctx.adapter.sendPasswordReset?.(email);
  }
  return _sdk.authMod.sendPasswordResetEmail(_auth, email);
}

async function sendMagicLink(email) {
  const ctx = await ensureInitialized();
  if (ctx.adapter) {
    return ctx.adapter.sendMagicLink?.(email);
  }
  const actionCodeSettings = {
    url: window.location.origin + window.location.pathname,
    handleCodeInApp: true
  };
  await _sdk.authMod.sendSignInLinkToEmail(_auth, email, actionCodeSettings);
  try {
    window.localStorage.setItem('songbuddy_magic_email', email);
  } catch (_) {}
}

async function completeMagicLinkIfPresent() {
  if (!isConfigured()) return null;
  // Only load the Firebase SDK at startup when this page load is a magic-link
  // callback; normal launches stay free of third-party auth scripts.
  const params = new URLSearchParams(window.location.search || '');
  if (params.get('mode') !== 'signIn' || !params.get('oobCode')) return null;
  const ctx = await ensureInitialized();
  if (ctx.adapter || !_sdk?.authMod?.isSignInWithEmailLink) return null;
  if (!_sdk.authMod.isSignInWithEmailLink(_auth, window.location.href)) return null;
  let email = '';
  try {
    email = window.localStorage.getItem('songbuddy_magic_email') || '';
  } catch (_) {}
  if (!email) return null;
  const cred = await _sdk.authMod.signInWithEmailLink(_auth, email, window.location.href);
  try {
    window.localStorage.removeItem('songbuddy_magic_email');
    window.history.replaceState({}, document.title, window.location.pathname);
  } catch (_) {}
  return mapUser(cred.user);
}

async function signOutUser() {
  if (!isConfigured()) {
    notifyAuthListeners(null);
    return;
  }
  const ctx = await ensureInitialized();
  if (ctx.adapter) {
    await ctx.adapter.signOut();
    return;
  }
  await _sdk.authMod.signOut(_auth);
}

async function loadLibraryFromCloud(uid) {
  if (!uid) return null;
  const ctx = await ensureInitialized();
  if (ctx.adapter) {
    return ctx.adapter.loadLibrary(uid);
  }
  const ref = _sdk.fsMod.doc(_db, 'users', uid);
  const snap = await _sdk.fsMod.getDoc(ref);
  return snap.exists() ? snap.data() : null;
}

async function syncLibraryToCloud(uid, libraryData) {
  if (!uid) return false;
  const ctx = await ensureInitialized();
  const payload = {
    likedTracks: Array.isArray(libraryData.likedTracks) ? libraryData.likedTracks.slice(0, 500) : [],
    customPlaylists: Array.isArray(libraryData.customPlaylists) ? libraryData.customPlaylists.slice(0, 100) : [],
    history: Array.isArray(libraryData.history) ? libraryData.history.slice(0, 200) : [],
    email: String(libraryData.email || '').slice(0, 320),
    displayName: String(libraryData.displayName || '').slice(0, 120),
    updatedAt: new Date().toISOString()
  };
  if (ctx.adapter) {
    await ctx.adapter.saveLibrary(uid, payload);
    return true;
  }
  const ref = _sdk.fsMod.doc(_db, 'users', uid);
  await _sdk.fsMod.setDoc(ref, payload, { merge: true });
  return true;
}

function onAuthChange(cb) {
  if (typeof cb !== 'function') return () => {};
  _authListeners.add(cb);
  if (_currentUser !== null) {
    cb(_currentUser);
  }
  return () => _authListeners.delete(cb);
}

window.SongBuddyCloud = {
  isConfigured,
  init: () => (isConfigured() ? ensureInitialized().catch((e) => console.warn('[SongBuddy Cloud] Init failed:', e)) : Promise.resolve()),
  signInWithEmail,
  registerWithEmail,
  signInWithGoogle,
  sendPasswordReset,
  sendMagicLink,
  completeMagicLinkIfPresent,
  signOutUser,
  loadLibraryFromCloud,
  syncLibraryToCloud,
  onAuthChange,
  formatAuthError,
  getCurrentUser: () => _currentUser
};
