// MeetMaxxing Extension Config
// Detect environment: dev if unpacked extension, prod otherwise
var _isDevHost = false;

var MEETMAXXING_CONFIG = globalThis.MEETMAXXING_CONFIG || {
  BASE_URL_BACKEND: _isDevHost ? "http://localhost:8000" : "https://meetmaxxing-api.onrender.com",
  BASE_URL_WEB: _isDevHost ? "http://localhost:3000" : "https://meetmaxxing.vercel.app",
  WS_URL: _isDevHost ? "ws://localhost:8000" : "wss://meetmaxxing-api.onrender.com",
};

if (typeof globalThis !== 'undefined') {
  globalThis.MEETMAXXING_CONFIG = MEETMAXXING_CONFIG;
}
if (typeof window !== 'undefined') {
  window.MEETMAXXING_CONFIG = MEETMAXXING_CONFIG;
}
