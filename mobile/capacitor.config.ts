import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.zerodaybreach.game',
  appName: 'ZERO DAY BREACH',
  webDir: '../apps/client/dist',
  backgroundColor: '#05070d',
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor',
  },
  android: {
    backgroundColor: '#05070d',
    webContentsDebuggingEnabled: false,
  },
  ios: {
    backgroundColor: '#05070d',
    contentInset: 'always',
    allowsLinkPreview: false,
    preferredContentMode: 'mobile',
  },
  plugins: {
    BluetoothLe: {
      displayStrings: {
        scanning: 'Scanning for nearby ZERO DAY BREACH operatives...',
        cancel: 'Cancel',
        availableDevices: 'Nearby Operatives (BLE)',
        noDeviceFound: 'No nearby operatives found',
      },
    },
  },
};

export default config;
