/**
 * Capacitor shell configuration. `npx cap add ios|android` after installing the
 * Capacitor CLI turns the web build into a native shell with background BLE and
 * Android overlay permissions implemented by the GreenWave native plugin.
 */
const config = {
  appId: 'co.greenwave.v2v',
  appName: 'GreenWave V2V',
  webDir: 'dist',
  backgroundColor: '#05070B',
  android: {
    allowMixedContent: false,
    captureInput: true,
    webContentsDebuggingEnabled: false,
  },
  ios: {
    contentInset: 'never',
    scrollEnabled: false,
    limitsNavigationsToAppBoundDomains: true,
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 800,
      backgroundColor: '#05070B',
      androidScaleType: 'CENTER_CROP',
      showSpinner: false,
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#05070B',
      overlaysWebView: true,
    },
    BackgroundRunner: {
      label: 'co.greenwave.mesh',
      src: 'native/mesh-runner.js',
      event: 'heartbeat',
      repeat: true,
      interval: 15,
      autoStart: true,
    },
    GreenWave: {
      enableAndroidOverlay: true,
      enableBlePeripheralAdvertise: true,
      enableCarPlayDashboard: true,
      obdReadOnly: true,
    },
  },
};

export default config;
