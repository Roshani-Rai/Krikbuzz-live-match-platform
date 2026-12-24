export function getSpeechRecognitionCtor(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return null;
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

export function isSpeechRecognitionSupported(win = typeof window !== 'undefined' ? window : null) {
  return Boolean(getSpeechRecognitionCtor(win));
}

export function isSpeechSynthesisSupported(win = typeof window !== 'undefined' ? window : null) {
  return Boolean(win && win.speechSynthesis && typeof win.SpeechSynthesisUtterance === 'function');
}

export function extractTranscript(event) {
  const raw = event?.results?.[0]?.[0]?.transcript;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function getSpeechErrorMessage(errorCode) {
  switch (errorCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone permission denied. Please allow microphone access in your browser settings or type your question.';
    case 'no-speech':
      return 'No speech detected. Please try again or type your question.';
    case 'audio-capture':
      return 'No microphone was found. Please check your device or type your question.';
    case 'network':
      return 'Speech recognition network error. Please try again or type your question.';
    case 'aborted':
      return '';
    default:
      return 'Could not capture voice input. Please try again or type your question.';
  }
}

export function createVoiceRecognizer({
  win = typeof window !== 'undefined' ? window : null,
  lang = 'en-IN',
  onStart,
  onResult,
  onError,
  onEnd,
} = {}) {
  const Ctor = getSpeechRecognitionCtor(win);
  if (!Ctor) return null;

  const recognition = new Ctor();
  recognition.lang = lang;
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  recognition.continuous = false;

  recognition.onstart = () => {
    if (onStart) onStart();
  };

  recognition.onresult = (event) => {
    const transcript = extractTranscript(event);
    if (!transcript) {
      if (onError) onError('no-speech', getSpeechErrorMessage('no-speech'));
      return;
    }
    if (onResult) onResult(transcript);
  };

  recognition.onerror = (event) => {
    const code = event?.error || 'unknown';
    const message = getSpeechErrorMessage(code);
    if (message && onError) {
      onError(code, message);
    }
  };

  recognition.onend = () => {
    if (onEnd) onEnd();
  };

  return {
    start() {
      recognition.start();
    },
    stop() {
      if (typeof recognition.stop === 'function') {
        recognition.stop();
      }
    },
  };
}

export function speakAnswer(
  text,
  {
    win = typeof window !== 'undefined' ? window : null,
    muted = false,
  } = {}
) {
  if (muted || !text || !isSpeechSynthesisSupported(win)) {
    return false;
  }
  try {
    win.speechSynthesis.cancel();
    const utterance = new win.SpeechSynthesisUtterance(String(text));
    utterance.rate = 1;
    win.speechSynthesis.speak(utterance);
    return true;
  } catch {
    return false;
  }
}

export function cancelSpeech(win = typeof window !== 'undefined' ? window : null) {
  if (win?.speechSynthesis && typeof win.speechSynthesis.cancel === 'function') {
    try {
      win.speechSynthesis.cancel();
    } catch {
      // Ignore synthesis cancel errors.
    }
  }
}
