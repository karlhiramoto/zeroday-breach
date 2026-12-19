# ZERO DAY BREACH — Native Mobile Wrapper (Capacitor Android & iOS)

This directory contains the standalone Capacitor native wrapper for **ZERO DAY BREACH** (`com.zerodaybreach.game`).
It is intentionally kept outside the root npm `workspaces` array so web CI and browser development never download heavy Android/iOS native toolchains.

## Transport Priority Cascade (Zero Server Gameplay Relay)

1. **Local LAN (`_zdb._tcp` mDNS + Local Socket / QR IP Fallback)** — 0 cloud, up to 4 players on the same Wi-Fi or phone hotspot.
2. **Bluetooth LE GATT (Android ↔ iOS)** — 0 cloud, 2-player proximity play (~10–30 m).
3. **Internet WebRTC DataChannel (`stun:stun.cloudflare.com:3478`)** — Pure STUN-only, signaling WS closes immediately once P2P opens.

## Local Setup & Build

```powershell
# 1. Build the production PWA bundle from the repository root
npm run build

# 2. Install Capacitor dependencies inside mobile/
Set-Location mobile
npm install

# 3. Add native platforms (first time only)
npx cap add android
npx cap add ios

# 4. Sync web assets + native plugins
npx cap sync
```

## Required Native Permissions

See [platform-permissions.json](./platform-permissions.json) for the machine-readable manifest.

### Android (`android/app/src/main/AndroidManifest.xml`)
Add the following `<uses-permission>` entries before `<application>`:
- `android.permission.INTERNET`
- `android.permission.ACCESS_NETWORK_STATE`
- `android.permission.ACCESS_WIFI_STATE`
- `android.permission.CHANGE_WIFI_MULTICAST_STATE` *(mDNS `_zdb._tcp` discovery)*
- `android.permission.BLUETOOTH_SCAN` (`android:usesPermissionFlags="neverForLocation"`)
- `android.permission.BLUETOOTH_CONNECT`
- `android.permission.BLUETOOTH_ADVERTISE`
- `android.permission.ACCESS_FINE_LOCATION` (`android:maxSdkVersion="30"`, Android <= 11 BLE scanning only)

> **Native LAN mDNS / TCP Plugins**: `@capacitor-community/bluetooth-le`, `@capacitor/haptics`, and `@capacitor/share` are installed directly from npm (Capacitor 6). For Local LAN (`_zdb._tcp`) mDNS + TCP socket transport, register your platform-native `Zeroconf` + `TcpClient` Capacitor plugins implementing the `LanNativeBridge` contract in `apps/client/src/net/capacitorBridges.ts`.

Build debug APK locally (requires JDK 17 + Android SDK):
```powershell
Set-Location mobile\android
.\gradlew.bat assembleDebug
```

### iOS (`ios/App/App/Info.plist`)
Add the following keys to `Info.plist`:
- `NSBluetoothAlwaysUsageDescription`
- `NSBluetoothPeripheralUsageDescription`
- `NSLocalNetworkUsageDescription`
- `NSBonjourServices`: `<array><string>_zdb._tcp</string></array>`

Open in Xcode on macOS:
```bash
cd mobile && npx cap open ios
```
