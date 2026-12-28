package com.songbuddy.app;

import android.Manifest;
import android.bluetooth.BluetoothA2dp;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.location.LocationManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Public-API Bluetooth bridge for Device Control.
 *
 * Lists bonded devices, performs classic discovery, requests pairing via
 * createBond(), reports the OS-routed A2DP connected device and opens the system
 * Bluetooth settings screen (public Android APIs expose no direct per-device
 * A2DP connect call). Android 12+ uses BLUETOOTH_SCAN/CONNECT; Android 8-11
 * falls back to ACCESS_FINE_LOCATION for discovery.
 */
@CapacitorPlugin(
    name = "BluetoothDevices",
    permissions = {
        @Permission(alias = "scan", strings = { "android.permission.BLUETOOTH_SCAN" }),
        @Permission(alias = "connect", strings = { "android.permission.BLUETOOTH_CONNECT" }),
        @Permission(alias = "location", strings = { "android.permission.ACCESS_FINE_LOCATION" })
    }
)
public class BluetoothDevicesPlugin extends Plugin {

    private static final String TAG = "SongBuddyBluetooth";
    private static final int BLUETOOTH_RUNTIME_API = 31;
    private static final long A2DP_TIMEOUT_MS = 1500L;
    private static final String MAC_PATTERN = "^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$";

    private final Map<String, JSObject> discoveredDevices = new LinkedHashMap<>();
    private boolean receiverRegistered = false;

    private final BroadcastReceiver bluetoothReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || intent.getAction() == null) return;
            String action = intent.getAction();
            try {
                if (BluetoothDevice.ACTION_FOUND.equals(action)) {
                    BluetoothDevice device = extractDevice(intent);
                    if (device == null) return;
                    JSObject data = deviceObject(device, connectGranted());
                    String address = data.getString("address", "");
                    short rssi = intent.getShortExtra(BluetoothDevice.EXTRA_RSSI, Short.MIN_VALUE);
                    if (rssi != Short.MIN_VALUE) data.put("rssi", (int) rssi);
                    if (!address.isEmpty()) discoveredDevices.put(address, data);
                    notifyListeners("deviceFound", data);
                    emitDiscoveryUpdate();
                } else if (BluetoothAdapter.ACTION_DISCOVERY_FINISHED.equals(action)) {
                    JSObject data = new JSObject();
                    BluetoothAdapter adapter = getAdapter();
                    data.put("discovering", adapter != null && adapter.isDiscovering());
                    data.put("devices", discoveredArray());
                    notifyListeners("discoveryFinished", data);
                } else if (BluetoothDevice.ACTION_BOND_STATE_CHANGED.equals(action)) {
                    BluetoothDevice device = extractDevice(intent);
                    if (device == null) return;
                    int state = intent.getIntExtra(BluetoothDevice.EXTRA_BOND_STATE, BluetoothDevice.ERROR);
                    int previous = intent.getIntExtra(BluetoothDevice.EXTRA_PREVIOUS_BOND_STATE, BluetoothDevice.ERROR);
                    JSObject data = deviceObject(device, connectGranted());
                    data.put("bondState", bondStateName(state));
                    data.put("previousBondState", bondStateName(previous));
                    data.put("bonded", state == BluetoothDevice.BOND_BONDED);
                    notifyListeners("bondStateChanged", data);
                } else if (BluetoothAdapter.ACTION_STATE_CHANGED.equals(action)) {
                    int state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR);
                    boolean enabled = state == BluetoothAdapter.STATE_ON;
                    if (!enabled) discoveredDevices.clear();
                    JSObject data = new JSObject();
                    data.put("enabled", enabled);
                    notifyListeners("adapterStateChanged", data);
                }
            } catch (Exception e) {
                android.util.Log.w(TAG, "Bluetooth broadcast handling failed", e);
            }
        }
    };

    @Override
    public void load() {
        registerReceivers();
    }

    @Override
    protected void handleOnDestroy() {
        BluetoothAdapter adapter = getAdapter();
        if (adapter != null) {
            try {
                if (adapter.isDiscovering() && scanGranted()) adapter.cancelDiscovery();
            } catch (Exception ignored) {
            }
        }
        unregisterReceivers();
        super.handleOnDestroy();
    }

    private BluetoothAdapter getAdapter() {
        try {
            Context context = getContext();
            if (context == null) return null;
            BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
            return manager != null ? manager.getAdapter() : null;
        } catch (Exception e) {
            return null;
        }
    }

    private boolean scanGranted() {
        if (Build.VERSION.SDK_INT < BLUETOOTH_RUNTIME_API) return true;
        return hasPermission(Manifest.permission.BLUETOOTH_SCAN);
    }

    private boolean connectGranted() {
        if (Build.VERSION.SDK_INT < BLUETOOTH_RUNTIME_API) return true;
        return hasPermission(Manifest.permission.BLUETOOTH_CONNECT);
    }

    private boolean locationGranted() {
        if (Build.VERSION.SDK_INT >= BLUETOOTH_RUNTIME_API) return true;
        return hasPermission(Manifest.permission.ACCESS_FINE_LOCATION);
    }

    private boolean hasPermission(String permission) {
        try {
            Context context = getContext();
            if (context == null) return false;
            return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED;
        } catch (Exception e) {
            return false;
        }
    }

    private boolean needsLocationServices() {
        if (Build.VERSION.SDK_INT >= BLUETOOTH_RUNTIME_API) return false;
        try {
            Context context = getContext();
            if (context == null) return false;
            LocationManager lm = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
            if (lm == null) return false;
            if (Build.VERSION.SDK_INT >= 28) return !lm.isLocationEnabled();
            boolean gps = false;
            boolean network = false;
            try {
                gps = lm.isProviderEnabled(LocationManager.GPS_PROVIDER);
            } catch (Exception ignored) {
            }
            try {
                network = lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
            } catch (Exception ignored) {
            }
            return !gps && !network;
        } catch (Exception e) {
            return false;
        }
    }

    private void registerReceivers() {
        if (receiverRegistered) return;
        try {
            Context context = getContext();
            if (context == null) return;
            IntentFilter filter = new IntentFilter();
            filter.addAction(BluetoothDevice.ACTION_FOUND);
            filter.addAction(BluetoothAdapter.ACTION_DISCOVERY_FINISHED);
            filter.addAction(BluetoothDevice.ACTION_BOND_STATE_CHANGED);
            filter.addAction(BluetoothAdapter.ACTION_STATE_CHANGED);
            if (Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(bluetoothReceiver, filter, Context.RECEIVER_EXPORTED);
            } else {
                context.registerReceiver(bluetoothReceiver, filter);
            }
            receiverRegistered = true;
        } catch (Exception e) {
            android.util.Log.w(TAG, "Bluetooth receiver registration failed", e);
        }
    }

    private void unregisterReceivers() {
        if (!receiverRegistered) return;
        try {
            Context context = getContext();
            if (context != null) context.unregisterReceiver(bluetoothReceiver);
        } catch (Exception ignored) {
        }
        receiverRegistered = false;
    }

    private static BluetoothDevice extractDevice(Intent intent) {
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                return intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice.class);
            }
            @SuppressWarnings("deprecation")
            BluetoothDevice device = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
            return device;
        } catch (Exception e) {
            return null;
        }
    }

    private static int safeBondState(BluetoothDevice device) {
        try {
            return device.getBondState();
        } catch (Exception e) {
            return BluetoothDevice.BOND_NONE;
        }
    }

    private static String bondStateName(int state) {
        if (state == BluetoothDevice.BOND_BONDED) return "bonded";
        if (state == BluetoothDevice.BOND_BONDING) return "bonding";
        return "none";
    }

    private JSObject deviceObject(BluetoothDevice device, boolean canReadIdentity) {
        JSObject obj = new JSObject();
        String address = "";
        String name = "";
        int bondState = safeBondState(device);
        if (canReadIdentity) {
            try {
                address = device.getAddress() != null ? device.getAddress().toUpperCase(Locale.US) : "";
            } catch (SecurityException ignored) {
            }
            try {
                name = device.getName() != null ? device.getName() : "";
            } catch (SecurityException ignored) {
            }
        }
        int type = 0;
        try {
            type = device.getType();
        } catch (Exception ignored) {
        }
        obj.put("address", address);
        obj.put("name", name);
        obj.put("type", type);
        obj.put("bondState", bondStateName(bondState));
        obj.put("bonded", bondState == BluetoothDevice.BOND_BONDED);
        return obj;
    }

    private JSArray bondedArray(BluetoothAdapter adapter) {
        JSArray list = new JSArray();
        if (adapter == null || !connectGranted()) return list;
        List<BluetoothDevice> devices;
        try {
            devices = new ArrayList<>(adapter.getBondedDevices());
        } catch (Exception e) {
            return list;
        }
        devices.sort(Comparator.comparing((BluetoothDevice d) -> {
            try {
                String n = d.getName();
                return n != null ? n.toLowerCase(Locale.US) : "";
            } catch (Exception e) {
                return "";
            }
        }));
        for (BluetoothDevice device : devices) {
            JSObject obj = deviceObject(device, true);
            if (!obj.getString("address", "").isEmpty()) list.put(obj);
        }
        return list;
    }

    private JSArray discoveredArray() {
        JSArray list = new JSArray();
        for (JSObject obj : discoveredDevices.values()) list.put(obj);
        return list;
    }

    private void emitDiscoveryUpdate() {
        BluetoothAdapter adapter = getAdapter();
        JSObject data = new JSObject();
        data.put("discovering", adapter != null && adapter.isDiscovering());
        data.put("devices", discoveredArray());
        notifyListeners("discoveryUpdate", data);
    }

    private JSObject buildStateObject() {
        BluetoothAdapter adapter = getAdapter();
        JSObject ret = new JSObject();
        ret.put("supported", adapter != null);
        boolean enabled = false;
        if (adapter != null && connectGranted()) {
            try {
                enabled = adapter.isEnabled();
            } catch (Exception ignored) {
            }
        }
        ret.put("enabled", enabled);
        boolean discovering = false;
        try {
            discovering = adapter != null && adapter.isDiscovering();
        } catch (Exception ignored) {
        }
        ret.put("discovering", discovering);
        boolean scan = scanGranted();
        boolean connect = connectGranted();
        boolean location = locationGranted();
        JSObject permissions = new JSObject();
        permissions.put("scan", scan);
        permissions.put("connect", connect);
        permissions.put("location", location);
        permissions.put("all", scan && connect && location);
        ret.put("permissions", permissions);
        ret.put("needsLocationServices", needsLocationServices());
        // Before Android 12 the runtime permission is ACCESS_FINE_LOCATION;
        // Android 12+ uses BLUETOOTH_SCAN/BLUETOOTH_CONNECT instead.
        ret.put("legacyLocationPermission", Build.VERSION.SDK_INT < BLUETOOTH_RUNTIME_API);
        ret.put("bonded", bondedArray(adapter));
        ret.put("discovered", discoveredArray());
        return ret;
    }

    private void resolveState(final PluginCall call) {
        final JSObject ret = buildStateObject();
        final BluetoothAdapter adapter = getAdapter();
        if (adapter == null || !connectGranted() || !adapter.isEnabled()) {
            call.resolve(ret);
            return;
        }
        final AtomicBoolean finished = new AtomicBoolean(false);
        final Handler mainHandler = new Handler(Looper.getMainLooper());
        final BluetoothProfile.ServiceListener listener = new BluetoothProfile.ServiceListener() {
            @Override
            public void onServiceConnected(int profile, BluetoothProfile proxy) {
                if (profile != BluetoothProfile.A2DP) return;
                JSObject connected = null;
                try {
                    List<BluetoothDevice> devices = proxy.getConnectedDevices();
                    if (devices != null && !devices.isEmpty()) {
                        connected = deviceObject(devices.get(0), true);
                        connected.put("connected", true);
                    }
                } catch (Exception ignored) {
                }
                try {
                    adapter.closeProfileProxy(BluetoothProfile.A2DP, proxy);
                } catch (Exception ignored) {
                }
                if (finished.compareAndSet(false, true)) {
                    if (connected != null) ret.put("connectedDevice", connected);
                    call.resolve(ret);
                }
            }

            @Override
            public void onServiceDisconnected(int profile) {
            }
        };
        mainHandler.postDelayed(() -> {
            if (finished.compareAndSet(false, true)) {
                call.resolve(ret);
            }
        }, A2DP_TIMEOUT_MS);
        boolean requested = false;
        try {
            requested = adapter.getProfileProxy(getContext(), listener, BluetoothProfile.A2DP);
        } catch (Exception ignored) {
        }
        if (!requested && finished.compareAndSet(false, true)) {
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void getState(PluginCall call) {
        registerReceivers();
        resolveState(call);
    }

    @PluginMethod
    public void requestPermissions(PluginCall call) {
        registerReceivers();
        if (Build.VERSION.SDK_INT >= BLUETOOTH_RUNTIME_API) {
            if (scanGranted() && connectGranted()) {
                resolveState(call);
                return;
            }
            requestPermissionForAliases(new String[] { "scan", "connect" }, call, "permissionsCallback");
        } else {
            if (locationGranted()) {
                resolveState(call);
                return;
            }
            requestPermissionForAlias("location", call, "permissionsCallback");
        }
    }

    @PermissionCallback
    private void permissionsCallback(PluginCall call) {
        resolveState(call);
    }

    @PluginMethod
    public void startDiscovery(PluginCall call) {
        registerReceivers();
        BluetoothAdapter adapter = getAdapter();
        if (adapter == null) {
            call.reject("Bluetooth is not supported on this device", "UNSUPPORTED");
            return;
        }
        if (!scanGranted() || !connectGranted() || !locationGranted()) {
            call.reject("Bluetooth permission is required", "PERMISSION_REQUIRED");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("Bluetooth is turned off", "BLUETOOTH_DISABLED");
            return;
        }
        try {
            if (adapter.isDiscovering()) adapter.cancelDiscovery();
            discoveredDevices.clear();
            boolean started = adapter.startDiscovery();
            JSObject ret = new JSObject();
            ret.put("started", started);
            ret.put("discovering", adapter.isDiscovering());
            ret.put("devices", discoveredArray());
            call.resolve(ret);
        } catch (SecurityException e) {
            call.reject("Bluetooth permission is required", "PERMISSION_REQUIRED", e);
        } catch (Exception e) {
            call.reject("Could not start Bluetooth scan", "SCAN_FAILED", e);
        }
    }

    @PluginMethod
    public void stopDiscovery(PluginCall call) {
        BluetoothAdapter adapter = getAdapter();
        boolean discovering = false;
        if (adapter != null) {
            try {
                if (adapter.isDiscovering() && scanGranted()) adapter.cancelDiscovery();
                discovering = adapter.isDiscovering();
            } catch (Exception ignored) {
            }
        }
        JSObject ret = new JSObject();
        ret.put("discovering", discovering);
        call.resolve(ret);
    }

    @PluginMethod
    public void pairDevice(PluginCall call) {
        String rawAddress = call.getString("address", "");
        String address = rawAddress != null ? rawAddress.trim().toUpperCase(Locale.US) : "";
        if (!address.matches(MAC_PATTERN)) {
            call.reject("Invalid Bluetooth device address", "INVALID_ADDRESS");
            return;
        }
        BluetoothAdapter adapter = getAdapter();
        if (adapter == null) {
            call.reject("Bluetooth is not supported on this device", "UNSUPPORTED");
            return;
        }
        if (!connectGranted()) {
            call.reject("Bluetooth permission is required", "PERMISSION_REQUIRED");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("Bluetooth is turned off", "BLUETOOTH_DISABLED");
            return;
        }
        try {
            BluetoothDevice device = adapter.getRemoteDevice(address);
            int bondState = device.getBondState();
            JSObject ret = new JSObject();
            ret.put("address", address);
            if (bondState == BluetoothDevice.BOND_BONDED) {
                ret.put("bonded", true);
                ret.put("bondState", "bonded");
                call.resolve(ret);
                return;
            }
            boolean started = true;
            if (bondState != BluetoothDevice.BOND_BONDING) {
                started = device.createBond();
                bondState = device.getBondState();
            }
            ret.put("bonded", bondState == BluetoothDevice.BOND_BONDED);
            ret.put("bondState", bondStateName(bondState));
            ret.put("started", started);
            if (!started && bondState != BluetoothDevice.BOND_BONDED && bondState != BluetoothDevice.BOND_BONDING) {
                call.reject("Could not start pairing with this device", "PAIR_FAILED");
                return;
            }
            call.resolve(ret);
        } catch (SecurityException e) {
            call.reject("Bluetooth permission is required", "PERMISSION_REQUIRED", e);
        } catch (Exception e) {
            call.reject("Could not pair with this device", "PAIR_FAILED", e);
        }
    }

    @PluginMethod
    public void openBluetoothSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_BLUETOOTH_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not open Bluetooth settings", "SETTINGS_UNAVAILABLE", e);
        }
    }
}
