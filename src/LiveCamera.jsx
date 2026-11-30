import React, {createContext, useCallback, useContext, useEffect, useRef, useState} from 'react';
import {CameraOff, Play, Square, Maximize, Minimize, AlertTriangle, ShieldCheck, ShieldAlert, Volume2, VolumeX, Settings} from 'lucide-react';

// Live camera + collision detection (vision prototype).
//
// Camera: getUserMedia() on the computer running the browser (for the expo,
// the MacBook's camera). The UI always shows the real camera name.
// Detection: MediaPipe Object Detector (EfficientDet-Lite0, 80 COCO classes)
// running in the browser. The model and WASM are served from public/vision/,
// so it works offline. Nothing leaves this computer and nothing is recorded.
//
// Collision warning (one camera, so no true distance): an object is rated by
//  * size: how much of the view it fills (bigger = closer),
//  * path: whether it is inside the mower's forward path (the green zone),
//  * approach: whether it is growing quickly between frames.
// Levels: Clear / Caution / Danger, with a short hold so the alert does not flicker.
// Optional: on Danger, send the existing /stop command to the mower (useMower).
// This is a driver aid, not a safety system: the physical E-stop stays primary.

const SETTINGS_KEY = 'smartmow.vision.v1';
const DEFAULTS = {deviceId: '', detect: true, peopleOnly: false, sensitivity: 50, sound: true, showPath: true, autoStop: false};
const BASE = import.meta.env.BASE_URL;
const DETECT_INTERVAL_MS = 66;   // ~15 detections per second
const STALE_MS = 2000;           // no new camera frame for this long = stale
const HOLD_MS = 700;             // keep a raised alert at least this long
const LEVELS = ['Clear', 'Caution', 'Danger'];

const loadSettings = () => {
  try { return {...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')} } catch { return DEFAULTS }
};

// Loads the detector once per page load (shared by every view). GPU first, CPU fallback.
let detectorPromise = null;
function loadDetector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      const {FilesetResolver, ObjectDetector} = await import('@mediapipe/tasks-vision');
      const fileset = await FilesetResolver.forVisionTasks(BASE + 'vision/wasm');
      const options = (delegate) => ({
        baseOptions: {modelAssetPath: BASE + 'vision/efficientdet_lite0.tflite', delegate},
        runningMode: 'VIDEO', scoreThreshold: 0.4, maxResults: 10,
      });
      try { return await ObjectDetector.createFromOptions(fileset, options('GPU')) }
      catch { return await ObjectDetector.createFromOptions(fileset, options('CPU')) }
    })();
    detectorPromise.catch(() => { detectorPromise = null });
  }
  return detectorPromise;
}

// Size thresholds (fraction of the view an object fills) from the sensitivity slider.
const thresholds = (s) => ({caution: 0.45 - 0.25 * s / 100, danger: 0.75 - 0.35 * s / 100});

// Forward path: a trapezoid, narrow far away (top), wide close up (bottom).
const PATH_TOP = 0.3;
const pathHalfWidth = (y) => 0.16 + 0.24 * Math.max(0, (y - PATH_TOP) / (1 - PATH_TOP));

function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

// Rates every detection; `prev` holds the previous frame's objects for the approach check.
function assess(raw, vw, vh, prev, now, s) {
  const t = thresholds(s.sensitivity);
  return raw.map(d => {
    const c = d.categories[0];
    const bb = d.boundingBox;
    const box = {x: bb.originX / vw, y: bb.originY / vh, w: bb.width / vw, h: bb.height / vh};
    const size = Math.min(1, Math.max(box.w, box.h));
    const bottom = Math.min(1, box.y + box.h), hw = pathHalfWidth(bottom);
    const inPath = bottom > PATH_TOP && box.x < 0.5 + hw && box.x + box.w > 0.5 - hw;
    const match = prev.find(p => p.label === c.categoryName && iou(p.box, box) > 0.3);
    let rate = 0;
    if (match) {
      const dt = Math.max(0.03, (now - match.t) / 1000);
      rate = 0.6 * match.rate + 0.4 * ((size - match.size) / dt);
    }
    const approaching = rate > 0.2;
    let level = size >= t.danger ? 2 : size >= t.caution ? 1 : 0;
    if (!inPath) level = Math.max(0, level - 1);
    else if (approaching && size >= t.caution * 0.75) level = Math.min(2, level + 1);
    return {label: c.categoryName, score: c.score, box, size, inPath, approaching, rate, level, t: now};
  });
}

function beep(ctx) {
  if (!ctx || ctx.state !== 'running') return;
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.frequency.value = 880; o.type = 'square';
  g.gain.setValueAtTime(0.08, ctx.currentTime);
  g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.15);
  o.connect(g).connect(ctx.destination);
  o.start(); o.stop(ctx.currentTime + 0.16);
}

// ---- Shared camera session -------------------------------------------------
const CameraContext = createContext(null);
const useCamera = () => useContext(CameraContext);

export function CameraProvider({children}) {
  const [settings, setSettingsState] = useState(loadSettings);
  const [stream, setStream] = useState(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [devices, setDevices] = useState([]);
  const [vision, setVision] = useState({level: 0, objects: [], detFps: 0, fps: 0, model: 'idle', w: 0, h: 0, lastFrame: 0});
  const [events, setEvents] = useState([]);   // recent warnings, newest first
  const streamRef = useRef(null);
  const audioRef = useRef(null);
  const viewers = useRef(0);

  const setSettings = useCallback((patch) => setSettingsState(s => {
    const next = {...s, ...patch};
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)) } catch {}
    return next;
  }), []);

  const stop = useCallback(() => {
    streamRef.current?.getTracks().forEach(t => { t.onended = null; t.stop() });
    streamRef.current = null;
    setStream(null); setStarting(false);
    setVision(v => ({...v, level: 0, objects: [], fps: 0, detFps: 0}));
  }, []);

  const start = useCallback(async (deviceId) => {
    setError('');
    // Sound needs a user gesture to unlock; Start is that gesture.
    try {
      audioRef.current = audioRef.current || new (window.AudioContext || window.webkitAudioContext)();
      audioRef.current.resume();
    } catch {}
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setError('Camera needs http://localhost or an HTTPS site.'); return;
    }
    streamRef.current?.getTracks().forEach(t => { t.onended = null; t.stop() });
    setStarting(true);
    const id = deviceId ?? settings.deviceId;
    const video = {width: {ideal: 1280}, height: {ideal: 720}, frameRate: {ideal: 30}};
    try {
      let s;
      try { s = await navigator.mediaDevices.getUserMedia({audio: false, video: id ? {...video, deviceId: {exact: id}} : video}) }
      catch (e) {
        if (id && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) s = await navigator.mediaDevices.getUserMedia({audio: false, video});
        else throw e;
      }
      const track = s.getVideoTracks()[0];
      track.onended = () => { stop(); setError('Camera disconnected or taken by another app. Press Start camera to retry.') };
      streamRef.current = s;
      setStream(s);
      setDevices((await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput'));
    } catch (e) {
      setError({
        NotAllowedError: 'Camera permission denied. Allow the camera in the browser address bar, and in macOS System Settings → Privacy & Security → Camera for your browser.',
        NotFoundError: 'No camera found on this computer.',
        NotReadableError: 'Camera is busy. Quit FaceTime, Photo Booth, Zoom or other camera apps, then press Start camera.',
      }[e.name] || 'Camera error: ' + (e.message || e.name));
    } finally { setStarting(false) }
  }, [settings.deviceId, stop]);

  const chooseDevice = useCallback((deviceId) => {
    setSettings({deviceId});
    if (streamRef.current) start(deviceId);
  }, [setSettings, start]);

  // Views register while on screen; the camera is released when none is.
  // Deferred so moving between Live Camera and Remote Control keeps it on.
  const registerViewer = useCallback(() => {
    viewers.current += 1;
    return () => { viewers.current -= 1; setTimeout(() => { if (viewers.current === 0) stop() }, 0) };
  }, [stop]);

  const addEvent = useCallback((text) => setEvents(e => [{time: Date.now(), text}, ...e].slice(0, 6)), []);

  useEffect(() => () => streamRef.current?.getTracks().forEach(t => t.stop()), []);

  const value = {settings, setSettings, stream, starting, error, devices, start, stop, chooseDevice,
    registerViewer, vision, setVision, events, addEvent, audioRef};
  return <CameraContext.Provider value={value}>{children}</CameraContext.Provider>;
}

// ---- Video + detection view ------------------------------------------------
function useFullscreen(ref) {
  const [full, setFull] = useState(false);
  useEffect(() => {
    const on = () => setFull(!!(document.fullscreenElement || document.webkitFullscreenElement));
    document.addEventListener('fullscreenchange', on);
    document.addEventListener('webkitfullscreenchange', on);
    return () => { document.removeEventListener('fullscreenchange', on); document.removeEventListener('webkitfullscreenchange', on) };
  }, []);
  const toggle = () => {
    const el = ref.current;
    if (document.fullscreenElement || document.webkitFullscreenElement) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else if (el?.requestFullscreen) el.requestFullscreen().catch(() => {});
    else el?.webkitRequestFullscreen?.();
  };
  return [full, toggle];
}

function CameraStage({mower, compact}) {
  const cam = useCamera();
  const {stream, settings, vision} = cam;
  const stageRef = useRef(null), videoRef = useRef(null), canvasRef = useRef(null);
  const [full, toggleFull] = useFullscreen(stageRef);
  const settingsRef = useRef(settings); settingsRef.current = settings;
  const mowerRef = useRef(mower); mowerRef.current = mower;
  const [, setTick] = useState(0);

  useEffect(() => cam.registerViewer(), [cam.registerViewer]);

  // Camera frames + detection loop.
  useEffect(() => {
    const v = videoRef.current, canvas = canvasRef.current;
    if (!v || !stream) return;
    v.srcObject = stream;
    v.play().catch(() => {});
    let alive = true, frameId = null, detector = null, lastDetect = 0, prev = [];
    let frames = 0, fpsStart = performance.now(), dets = 0, detStart = performance.now();
    let fps = 0, detFps = 0, shown = 0, holdUntil = 0;
    const lastFrame = {t: 0};

    cam.setVision(x => ({...x, model: settingsRef.current.detect ? 'loading' : 'off'}));
    loadDetector().then(d => { if (alive) { detector = d; cam.setVision(x => ({...x, model: 'ready'})) } })
      .catch(() => alive && cam.setVision(x => ({...x, model: 'error'})));

    const draw = (objects, w, h) => {
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      const g = canvas.getContext('2d');
      g.clearRect(0, 0, w, h);
      const s = settingsRef.current;
      if (s.showPath && s.detect) {
        const yt = PATH_TOP * h, hwT = pathHalfWidth(PATH_TOP) * w, hwB = pathHalfWidth(1) * w;
        g.beginPath();
        g.moveTo(w / 2 - hwT, yt); g.lineTo(w / 2 + hwT, yt); g.lineTo(w / 2 + hwB, h); g.lineTo(w / 2 - hwB, h); g.closePath();
        g.fillStyle = 'rgba(43,209,126,0.10)'; g.fill();
        g.setLineDash([w / 80, w / 120]); g.lineWidth = Math.max(1.5, w / 640); g.strokeStyle = 'rgba(43,209,126,0.75)'; g.stroke(); g.setLineDash([]);
      }
      const fs = Math.max(12, Math.round(w / 55));
      g.font = `700 ${fs}px "DM Sans", sans-serif`;
      for (const o of objects) {
        const col = ['#2bd17e', '#f3b13b', '#ff4d4d'][o.level];
        const x = o.box.x * w, y = o.box.y * h, bw = o.box.w * w, bh = o.box.h * h;
        g.lineWidth = Math.max(2, w / 320); g.strokeStyle = col; g.strokeRect(x, y, bw, bh);
        const text = `${o.label} ${Math.round(o.score * 100)}%${o.approaching ? ' ▲' : ''}`;
        const tw = g.measureText(text).width + fs * 0.8;
        const ty = y > fs * 1.6 ? y - fs * 1.5 : y;
        g.fillStyle = col; g.fillRect(x, ty, tw, fs * 1.5);
        g.fillStyle = o.level === 1 ? '#3a2a05' : '#fff'; g.fillText(text, x + fs * 0.4, ty + fs * 1.1);
      }
    };

    const onFrame = (now) => {
      if (!alive) return;
      frames++; lastFrame.t = Date.now();
      if (now - fpsStart >= 1000) { fps = Math.round(frames * 10000 / (now - fpsStart)) / 10; frames = 0; fpsStart = now }
      const s = settingsRef.current, w = v.videoWidth, h = v.videoHeight;
      if (s.detect && detector && w && now - lastDetect >= DETECT_INTERVAL_MS) {
        lastDetect = now;
        let objects = [];
        try {
          const res = detector.detectForVideo(v, now);
          const raw = res.detections.filter(d => d.categories[0] && (!s.peopleOnly || d.categories[0].categoryName === 'person'));
          objects = assess(raw, w, h, prev, now, s);
        } catch {}
        prev = objects; dets++;
        if (now - detStart >= 1000) { detFps = Math.round(dets * 10000 / (now - detStart)) / 10; dets = 0; detStart = now }
        // Alert level with a short hold so it does not flicker.
        const raw = objects.reduce((m, o) => Math.max(m, o.level), 0);
        if (raw >= shown) { if (raw > shown) onLevelUp(raw, objects); shown = raw; holdUntil = now + HOLD_MS }
        else if (now > holdUntil) shown = raw;
        draw(objects, w, h);
        cam.setVision(x => ({...x, level: shown, objects, fps, detFps, w, h, lastFrame: lastFrame.t}));
      } else if (!s.detect || !detector) {
        if (!s.detect && prev.length) { prev = []; shown = 0 }
        draw([], w || 1, h || 1);
        if (frames === 0) cam.setVision(x => ({...x, level: 0, objects: [], fps, detFps: 0, w, h, lastFrame: lastFrame.t}));
      }
      schedule();
    };

    const onLevelUp = (level, objects) => {
      const worst = objects.filter(o => o.level === level).sort((a, b) => b.size - a.size)[0];
      const what = worst ? `${worst.label}${worst.inPath ? ' in path' : ''}${worst.approaching ? ', approaching' : ''}` : '';
      cam.addEvent(`${LEVELS[level]}: ${what}`);
      if (level === 2) {
        const m = mowerRef.current;
        if (settingsRef.current.autoStop && m?.online) { m.stop(); cam.addEvent('Stop sent to mower') }
      }
    };

    const schedule = () => {
      if (v.requestVideoFrameCallback) frameId = v.requestVideoFrameCallback(onFrame);
      else frameId = requestAnimationFrame(onFrame);
    };
    schedule();
    const tick = setInterval(() => setTick(t => t + 1), 500);   // re-check stale state

    return () => {
      alive = false; clearInterval(tick);
      if (v.cancelVideoFrameCallback && frameId != null) v.cancelVideoFrameCallback(frameId); else cancelAnimationFrame(frameId);
      v.srcObject = null;
      canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    };
  }, [stream, cam.setVision, cam.addEvent]);

  // Repeating beep while in Danger.
  useEffect(() => {
    if (!stream || vision.level !== 2 || !settings.sound || !settings.detect) return;
    beep(cam.audioRef.current);
    const id = setInterval(() => beep(cam.audioRef.current), 600);
    return () => clearInterval(id);
  }, [stream, vision.level, settings.sound, settings.detect]);

  const stale = stream && vision.lastFrame && Date.now() - vision.lastFrame > STALE_MS;
  const live = stream && vision.lastFrame && !stale;
  const level = settings.detect && live ? vision.level : -1;

  return (
    <div className={'cam-stage' + (compact ? ' compact' : '') + (full ? ' full' : '') + (level === 2 ? ' danger' : '')} ref={stageRef}>
      <div className="cam-inner" style={vision.w ? {aspectRatio: `${vision.w}/${vision.h}`} : undefined}>
        <video ref={videoRef} autoPlay muted playsInline style={{visibility: stream ? 'visible' : 'hidden'}} />
        <canvas ref={canvasRef} />
      </div>
      {stream && (
        <div className="cam-top">
          <span className={'cam-badge ' + (live ? 'live' : 'stale')}>{live && <i className="cam-dot" />}{live ? 'Live' : stale ? 'Video stale' : 'Starting'}</span>
          {level >= 0 && <span className={'cam-alert l' + level}>{level === 2 ? <ShieldAlert size={14} /> : level === 1 ? <AlertTriangle size={14} /> : <ShieldCheck size={14} />}{level === 2 ? 'COLLISION WARNING' : level === 1 ? 'Caution: object near' : 'Path clear'}</span>}
        </div>
      )}
      {!stream && (
        <div className="cam-message">
          {cam.starting ? <><span className="cam-spinner" /><b>Starting camera…</b><span>Allow camera access if the browser asks.</span></>
            : cam.error ? <><AlertTriangle size={28} /><b>Camera unavailable</b><span>{cam.error}</span></>
            : <><CameraOff size={30} /><b>Camera is off</b><span>Press Start camera.</span></>}
        </div>
      )}
      {stream && settings.detect && vision.model === 'loading' && <div className="cam-model">Loading detection model…</div>}
      {stream && settings.detect && vision.model === 'error' && <div className="cam-model err">Detection model failed to load</div>}
      {stream && (
        <div className="cam-bottom">{vision.w}×{vision.h} · {vision.fps || '—'} fps{settings.detect && vision.detFps ? ` · detect ${vision.detFps}/s` : ''}</div>
      )}
      <button className="cam-fsbtn" onClick={toggleFull} disabled={!stream} title={full ? 'Exit fullscreen' : 'Fullscreen'}>
        {full ? <Minimize size={17} /> : <Maximize size={17} />}
      </button>
    </div>
  );
}

function CameraButtons() {
  const cam = useCamera();
  return (
    <div className="cam-buttons">
      <button className="primary" onClick={() => cam.start()} disabled={!!cam.stream || cam.starting}><Play size={16} /> Start camera</button>
      <button className="secondary" onClick={cam.stop} disabled={!cam.stream}><Square size={15} /> Stop camera</button>
      <button className={'secondary' + (cam.settings.sound ? '' : ' muted')} onClick={() => cam.setSettings({sound: !cam.settings.sound})} title="Warning sound">
        {cam.settings.sound ? <Volume2 size={16} /> : <VolumeX size={16} />} {cam.settings.sound ? 'Sound on' : 'Sound off'}
      </button>
    </div>
  );
}

const Toggle = ({checked, onChange, children}) => (
  <label className="cam-toggle"><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} /><span>{children}</span></label>
);

// Compact view for the Remote Control page.
export function CameraPanel({mower, onOpenSettings}) {
  return (
    <section className="panel cam-panel">
      <div className="panelhead">
        <h3>Live Camera</h3>
        <button className="cam-link" onClick={onOpenSettings}><Settings size={14} /> Detection settings</button>
      </div>
      <CameraStage mower={mower} compact />
      <CameraButtons />
    </section>
  );
}

// Full Live Camera page.
export function LiveCameraPage({mower}) {
  const cam = useCamera();
  const {settings, setSettings, vision, stream} = cam;
  const t = thresholds(settings.sensitivity);
  const level = stream && settings.detect ? vision.level : -1;
  const objects = [...vision.objects].sort((a, b) => b.level - a.level || b.size - a.size);

  return <>
    <div className="twocol cam-layout">
      <section className="panel">
        <div className="panelhead"><h3>Live Camera</h3></div>
        <CameraStage mower={mower} />
        <CameraButtons />
      </section>
      <section className="panel">
        <div className="panelhead"><h3>Collision detection</h3></div>
        <div className={'cam-level l' + level}>
          {level === 2 ? <ShieldAlert size={30} /> : level === 1 ? <AlertTriangle size={30} /> : <ShieldCheck size={30} />}
          <div><span className="eyebrow">COLLISION STATUS</span><strong>{level < 0 ? (stream ? 'Detection off' : 'Camera off') : LEVELS[level].toUpperCase()}</strong>
            <small>{level === 2 ? 'Object very close in the path' : level === 1 ? 'Object nearby: slow down' : level === 0 ? `${vision.objects.length} object${vision.objects.length === 1 ? '' : 's'} tracked, none close` : 'Start the camera to begin'}</small></div>
        </div>
        <div className="cam-objects">
          {stream && settings.detect && objects.length === 0 && <div className="info"><span>Detected objects</span><b>None</b></div>}
          {objects.slice(0, 5).map((o, i) => (
            <div className="info" key={i}><span><i className={'cam-chip l' + o.level} />{o.label} <small>{Math.round(o.score * 100)}%</small></span>
              <b>fills {Math.round(o.size * 100)}% · {o.inPath ? 'in path' : 'off path'}{o.approaching ? ' · approaching' : ''}</b></div>
          ))}
        </div>
        <div className="divider" />
        <h4>Detection settings</h4>
        <Toggle checked={settings.detect} onChange={v => setSettings({detect: v})}>Collision detection on</Toggle>
        <Toggle checked={settings.peopleOnly} onChange={v => setSettings({peopleOnly: v})}>Only warn about people</Toggle>
        <Toggle checked={settings.showPath} onChange={v => setSettings({showPath: v})}>Show mower path zone</Toggle>
        <Toggle checked={settings.autoStop} onChange={v => setSettings({autoStop: v})}>Send Stop to mower on Danger <small className={mower?.online ? 'ok' : ''}>({mower?.online ? 'mower online' : 'mower offline, inactive'})</small></Toggle>
        <div className="rangehead cam-range"><b>Sensitivity</b><strong>{settings.sensitivity}%</strong></div>
        <input type="range" min="0" max="100" step="5" value={settings.sensitivity} onChange={e => setSettings({sensitivity: +e.target.value})} />
        <p className="hint cam-left">Caution when an object fills {Math.round(t.caution * 100)}% of the view, Danger at {Math.round(t.danger * 100)}% (in the path, or sooner if it is approaching fast).</p>
        <label className="hostfield">Camera
          <select value={settings.deviceId} onChange={e => cam.chooseDevice(e.target.value)}>
            <option value="">Default camera</option>
            {cam.devices.map((d, i) => <option key={d.deviceId || i} value={d.deviceId}>{d.label || `Camera ${i + 1}`}</option>)}
          </select>
        </label>
        <div className="divider" />
        <h4>Recent warnings</h4>
        {cam.events.length === 0 && <div className="info"><span>None yet</span><b>—</b></div>}
        {cam.events.map((e, i) => <div className="info" key={i}><span>{new Date(e.time).toLocaleTimeString()}</span><b>{e.text}</b></div>)}
      </section>
    </div>
  </>;
}
