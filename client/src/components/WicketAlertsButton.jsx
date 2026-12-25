import { useEffect, useState } from 'react';
import {
  getVapidPublicKeyApi,
  sendTestPushApi,
  subscribePushApi,
  unsubscribePushApi,
} from '../auth/api.js';
import { isPushSupported, urlBase64ToUint8Array } from '../utils/webPush.js';
import { IconBell, IconBellOff } from './Icons.jsx';

async function ensureActiveServiceWorker(timeoutMs = 10_000) {
  let reg = await navigator.serviceWorker.getRegistration('/sw.js');
  if (!reg) {
    reg = await navigator.serviceWorker.register('/sw.js');
  }
  const readyPromise = navigator.serviceWorker.ready;
  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Service worker took too long to activate.')), timeoutMs)
  );
  return Promise.race([readyPromise, timeoutPromise]);
}

export default function WicketAlertsButton({ matchId, user, isOffline = false }) {
  const supported = isPushSupported();
  const [status, setStatus] = useState(() => {
    if (!supported) return 'unsupported';
    if (typeof window !== 'undefined' && window.Notification?.permission === 'denied') {
      return 'denied';
    }
    return 'off';
  }); // 'off' | 'on' | 'denied' | 'unsupported' | 'error' | 'busy'
  const [errorReason, setErrorReason] = useState('');
  const [message, setMessage] = useState('');
  const [testing, setTesting] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);

  // Tick down the 30-second client-side cooldown timer after a test alert is sent.
  useEffect(() => {
    if (cooldownSeconds <= 0) return undefined;
    const timer = setTimeout(() => {
      setCooldownSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [cooldownSeconds]);

  // Always sync UI state from the real browser subscription on load.
  useEffect(() => {
    if (!supported) {
      setStatus('unsupported');
      return;
    }
    if (!user) return;
    if (window.Notification.permission === 'denied') {
      setStatus('denied');
      return;
    }

    let cancelled = false;
    async function syncSubscription() {
      try {
        const reg = await navigator.serviceWorker.getRegistration('/sw.js');
        if (!reg) {
          if (!cancelled) setStatus('off');
          return;
        }
        const existing = await reg.pushManager.getSubscription();
        if (!cancelled) {
          setStatus(existing ? 'on' : 'off');
          setErrorReason('');
        }
      } catch (err) {
        if (!cancelled) {
          setErrorReason(err?.message || 'Unable to check subscription');
          setStatus('error');
        }
      }
    }

    syncSubscription();
    return () => {
      cancelled = true;
    };
  }, [supported, user]);

  if (!user || !matchId) {
    return null;
  }

  if (!supported) {
    return (
      <div className="alert-bell-wrap">
        <button type="button" className="bell-btn" disabled aria-label="Push alerts not supported">
          <IconBellOff size={15} />
          <span>Not supported</span>
        </button>
      </div>
    );
  }

  async function handleToggle() {
    if (isOffline || status === 'busy') return;
    setMessage('');
    setErrorReason('');

    if (window.Notification.permission === 'denied') {
      setStatus('denied');
      setMessage('Blocked in browser settings. Enable notifications for this site to turn on alerts.');
      return;
    }

    setStatus('busy');
    try {
      const reg = await ensureActiveServiceWorker();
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
            ? 'Blocked in browser settings.'
            : 'Notification permission was dismissed.'
        );
        return;
      }

      const vapid = await getVapidPublicKeyApi();
      if (!vapid?.enabled || !vapid?.publicKey) {
        const reason = vapid?.reason || 'Server VAPID keys are missing or invalid';
        setErrorReason(reason);
        setStatus('error');
        return;
      }

      const subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapid.publicKey),
      });

      await subscribePushApi(matchId, subscription.toJSON());
      setStatus('on');
      setErrorReason('');
      setMessage('Wicket alerts enabled!');
    } catch (err) {
      const reason = err?.message || 'Could not update wicket alerts';
      setErrorReason(reason);
      setStatus('error');
    }
  }

  async function handleSendTest() {
    if (isOffline || testing || cooldownSeconds > 0 || status !== 'on') return;
    setTesting(true);
    setMessage('');
    try {
      await sendTestPushApi();
      setCooldownSeconds(30);
      setMessage('Sent. Check your notifications.');
    } catch (err) {
      if (err?.status === 429) {
        setCooldownSeconds((prev) => (prev > 0 ? prev : 30));
      }
      setMessage(`Error: ${err?.message || 'Could not send test alert.'}`);
    } finally {
      setTesting(false);
    }
  }

  const label =
    status === 'on'
      ? 'Alerts on'
      : status === 'denied'
      ? 'Blocked in browser settings'
      : status === 'error'
      ? `Error: ${errorReason}`
      : status === 'busy'
      ? 'Updating…'
      : 'Alerts off';

  return (
    <div className="alert-bell-wrap">
      <button
        type="button"
        className={`bell-btn ${status === 'on' ? 'bell-btn-on' : ''} ${
          status === 'denied' || status === 'error' ? 'bell-btn-denied' : ''
        }`}
        aria-pressed={status === 'on'}
        aria-label={
          status === 'on'
            ? 'Alerts on. Click to disable wicket alerts.'
            : status === 'denied'
            ? 'Blocked in browser settings'
            : status === 'error'
            ? `Error: ${errorReason}. Click to retry.`
            : 'Alerts off. Click to enable wicket alerts.'
        }
        disabled={isOffline || status === 'busy'}
        onClick={handleToggle}
      >
        {status === 'denied' ? <IconBellOff size={15} /> : <IconBell size={15} />}
        <span>{label}</span>
      </button>

      {status === 'on' && (
        <button
          type="button"
          className="bell-test-btn"
          disabled={isOffline || testing || cooldownSeconds > 0}
          onClick={handleSendTest}
        >
          {testing
            ? 'Sending…'
            : cooldownSeconds > 0
            ? `Send test alert (${cooldownSeconds}s)`
            : 'Send test alert'}
        </button>
      )}

      {message && (
        <span className="bell-note" role="status" aria-live="polite">
          {message}
        </span>
      )}
    </div>
  );
}
