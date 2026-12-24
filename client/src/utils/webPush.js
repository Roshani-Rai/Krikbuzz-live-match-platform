export function isSecurePushOrigin(win = typeof window !== 'undefined' ? window : null) {
  if (!win || !win.location) return false;
  const { protocol, hostname } = win.location;
  if (protocol === 'https:') return true;
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export function isPushSupported(win = typeof window !== 'undefined' ? window : null) {
  if (!isSecurePushOrigin(win)) return false;
  const nav = win.navigator;
  return Boolean(
    nav &&
      'serviceWorker' in nav &&
      'PushManager' in win &&
      'Notification' in win
  );
}

export function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}
