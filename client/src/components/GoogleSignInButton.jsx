import { useEffect, useRef, useState } from 'react';
import { getPublicConfigApi, googleLoginApi } from '../auth/api.js';

const GSI_SCRIPT_SRC = 'https://accounts.google.com/gsi/client';
let cachedClientId = null;
let gsiLoadPromise = null;

function loadGoogleScript() {
  if (window.google?.accounts?.id) {
    return Promise.resolve();
  }
  if (gsiLoadPromise) {
    return gsiLoadPromise;
  }

  gsiLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GSI_SCRIPT_SRC}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Failed to load Google Sign-In')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = GSI_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gsiLoadPromise = null;
      reject(new Error('Failed to load Google Sign-In. Please check your connection or ad blocker.'));
    };
    document.head.appendChild(script);
  });

  return gsiLoadPromise;
}

export default function GoogleSignInButton({ onSuccess, onError, disabled = false }) {
  const [clientId, setClientId] = useState(cachedClientId || '');
  const [loading, setLoading] = useState(false);
  const [ready, setReady] = useState(false);
  const [scriptError, setScriptError] = useState('');
  const buttonContainerRef = useRef(null);
  const onSuccessRef = useRef(onSuccess);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    onSuccessRef.current = onSuccess;
    onErrorRef.current = onError;
  }, [onSuccess, onError]);

  useEffect(() => {
    let cancelled = false;
    if (cachedClientId !== null) {
      setClientId(cachedClientId);
      return undefined;
    }

    getPublicConfigApi()
      .then((cfg) => {
        const id = (cfg?.googleClientId || '').trim();
        cachedClientId = id;
        if (!cancelled) {
          setClientId(id);
        }
      })
      .catch(() => {
        cachedClientId = '';
        if (!cancelled) {
          setClientId('');
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!clientId) return undefined;
    let cancelled = false;

    async function initGsi() {
      try {
        await loadGoogleScript();
        if (cancelled || !window.google?.accounts?.id) return;

        window.google.accounts.id.initialize({
          client_id: clientId,
          callback: async (response) => {
            if (!response?.credential) {
              const msg = 'Google sign-in was cancelled or blocked. Please try again.';
              if (onErrorRef.current) onErrorRef.current(msg);
              return;
            }
            setLoading(true);
            try {
              const data = await googleLoginApi(response.credential);
              if (onSuccessRef.current) onSuccessRef.current(data);
            } catch (err) {
              if (onErrorRef.current) {
                onErrorRef.current(err.message || 'Google sign-in failed. Please try again.');
              }
            } finally {
              setLoading(false);
            }
          },
        });

        if (buttonContainerRef.current) {
          buttonContainerRef.current.innerHTML = '';
          const targetWidth = Math.min(340, Math.max(220, buttonContainerRef.current.offsetWidth || 300));
          window.google.accounts.id.renderButton(buttonContainerRef.current, {
            theme: 'outline',
            size: 'large',
            shape: 'pill',
            text: 'continue_with',
            width: targetWidth,
          });
        }
        setReady(true);
        setScriptError('');
      } catch (err) {
        if (!cancelled) {
          setScriptError(err.message || 'Google Sign-In is unavailable right now.');
        }
      }
    }

    initGsi();
    return () => {
      cancelled = true;
    };
  }, [clientId]);

  // Hide completely when GOOGLE_CLIENT_ID is not configured on the server.
  if (!clientId) {
    return null;
  }

  return (
    <div className="google-auth-wrap" aria-busy={loading}>
      <div className="auth-divider" role="separator">
        <span>or</span>
      </div>

      {scriptError ? (
        <button
          type="button"
          className="btn btn-secondary google-fallback-btn"
          onClick={() => {
            if (onErrorRef.current) {
              onErrorRef.current(scriptError);
            }
          }}
          disabled={disabled || loading}
        >
          Continue with Google
        </button>
      ) : (
        <div
          className={`google-btn-slot ${disabled || loading ? 'google-btn-disabled' : ''}`}
          ref={buttonContainerRef}
          aria-label="Continue with Google"
        />
      )}

      {loading && (
        <p className="google-loading-note" role="status" aria-live="polite">
          Signing in with Google…
        </p>
      )}
      {!ready && !scriptError && !loading && (
        <p className="google-loading-note" role="status">
          Loading Google Sign-In…
        </p>
      )}
    </div>
  );
}
