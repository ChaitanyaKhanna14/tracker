// Images (compress before upload), voice recording, and speech-to-text dictation.

// ---------- Images ----------
export async function compressImage(file, maxSide = 1600, quality = 0.82) {
  if (file.type === 'image/gif' || file.type === 'image/svg+xml') return { blob: file, ext: file.type === 'image/gif' ? 'gif' : 'svg' };
  let bmp;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    // Fallback for browsers without createImageBitmap support for this file
    bmp = await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = URL.createObjectURL(file);
    });
  }
  const w = bmp.width, h = bmp.height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.round(w * scale), ch = Math.round(h * scale);
  const canvas = document.createElement('canvas');
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(bmp, 0, 0, cw, ch);
  const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', quality));
  if (!blob) return { blob: file, ext: (file.name.split('.').pop() || 'jpg').toLowerCase() };
  // Keep the original if compression made it bigger (already small images)
  if (blob.size > file.size && file.type === 'image/jpeg') return { blob: file, ext: 'jpg' };
  return { blob, ext: 'jpg' };
}

// ---------- Voice recording ----------
export const canRecord = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);

function pickMime() {
  const opts = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
  for (const m of opts) if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) return m;
  return '';
}

export async function startRecording() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const mimeType = pickMime();
  const rec = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 32000 } : { audioBitsPerSecond: 32000 });
  const chunks = [];
  const started = Date.now();
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.start(1000);
  return {
    started,
    stop: () => new Promise(res => {
      rec.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        const type = rec.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type: type.split(';')[0] });
        const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
        res({ blob, ext, duration: Math.round((Date.now() - started) / 1000) });
      };
      rec.stop();
    }),
    cancel: () => { try { rec.stop(); } catch {} stream.getTracks().forEach(t => t.stop()); },
  };
}

// ---------- Dictation (speech to text) ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const canDictate = () => !!SR;

export function startDictation(onText, onEnd, lang = 'en-IN') {
  const r = new SR();
  r.lang = lang;
  r.continuous = true;
  r.interimResults = true;
  let stopped = false, ended = false;
  const end = err => { if (ended) return; ended = true; onEnd(err); };
  r.onresult = e => {
    let finalText = '', interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalText += t; else interim += t;
    }
    onText(finalText, interim);
  };
  r.onerror = e => { if (e.error !== 'no-speech') { stopped = true; end(e.error); } };
  // Mobile browsers end the session after a pause; restart until the user stops.
  r.onend = () => { if (!stopped) { try { r.start(); } catch { end(); } } else end(); };
  r.start();
  return { stop: () => { stopped = true; try { r.stop(); } catch {} } };
}
