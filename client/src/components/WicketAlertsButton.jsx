import { useEffect, useState } from 'react';
import {
  getVapidPublicKeyApi,
  subscribePushApi,
  unsubscribePushApi,
} from '../auth/api.js';
import { isPushSupported, urlBase64ToUint8Array } from '../utils/webPush.js';
import { IconBell, IconBellOff } from './Icons.jsx';

export default function WicketAlertsButton({ matchId, user, isOffline = false }) {
  const supported = isPushSupported();
  const [status, setStatus] = useState('off'); // 'off' | 'on' | 'denied' | 'busy'
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!supported || !user) return;
    if (window.Notification.permission === 'denied') {
      setStatus('denied');
      return;
    }

    let cancelled = false;
    navigator.serviceWorker.getRegistration('/sw.js').then(async (reg) => {
      if (!reg || cancelled) return;
      const existing = await reg.pushManager.getSubscription();
      if (!cancelled) {
        setStatus(existing ? 'on' : 'off');
      }
    }).catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [supported, user]);

  if (!supported || !user || !matchId) {
    return null;
  }

  async function handleToggle() {
    if (isOffline || status === 'busy') return;
    setMessage('');

    if (window.Notification.permission === 'denied') {
      setStatus('denied');
      setMessage('Notifications are blocked. Enable them in your browser settings.');
      return;
    }

    setStatus('busy');
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();

      if (existing) {
        await unsubscribePushApi(existing.endpoint).catch(() => {});
        await existing.unsubscribe();
        setStatus('off');
        setMessage('Wicket alerts turned off.');
        return;
      }

      const permission = await window.Notification.requestPermission();
      if (permission !== 'granted') {
        setStatus(permission === 'denied' ? 'denied' : 'off');
        setMessage(
          permission === 'denied'
            ? 'Notifications denied. Enable them in your browser settings.'
            : 'Notification permission was dismissed.'
        );
        return;
      }

      const vapid = await getVapidPublicKeyApi();
      if (!vapid?.enabled || !vapid?.publicKey) {
        setStatus('off');
        setMessage('Push alerts are not configured on the server yet (missing VAPID keys).');
        return;
      }

      const subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapid.publicKey),
      });

      await subscribePushApi(matchId, subscription.toJSON());
      setStatus('on');
      setMessage('Wicket alerts enabled!');
    } catch (err) {
      setStatus('off');
      setMessage(err.message || 'Could not update wicket alerts.');
    }
  }

  const label =
    status === 'on'
      ? 'Alerts on'
      : status === 'denied'
      ? 'Alerts blocked'
      : status === 'busy'
      ? 'Updating…'
      : 'Wicket alerts';

  return (
    <div className="alert-bell-wrap">
      <button
        type="button"
        className={`bell-btn ${status === 'on' ? 'bell-btn-on' : ''} ${status === 'denied' ? 'bell-btn-denied' : ''}`}
        aria-pressed={status === 'on'}
        aria-label={
          status === 'on'
            ? 'Disable wicket alerts'
            : status === 'denied'
            ? 'Wicket alerts blocked by browser'
            : 'Enable wicket alerts'
        }
        disabled={isOffline || status === 'busy'}
        onClick={handleToggle}
      >
        {status === 'denied' ? <IconBellOff size={15} /> : <IconBell size={15} />}
        <span>{label}</span>
      </button>
      {message && (
        <span className="bell-note" role="status" aria-live="polite">
          {message}
        </span>
      )}
    </div>
  );
}
