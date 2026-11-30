import {useCallback, useEffect, useRef, useState} from 'react';

// useBenchSerial: drives the mower through the team's UNMODIFIED bench firmware
// (dana-mower-firmware, PlatformIO env giga_r1_m7_can_bench) over the GIGA's
// USB cable, using Chrome's Web Serial API. It sends exactly the commands the
// team types in the serial monitor:
//   s       staged 2→4→6 power-up of all present inverters (contactor)
//   <rpm>   both drive wheels at this motor rpm (negative = reverse); the
//           firmware applies each wheel's direction and never runs the deck
//   w <l> <r> per-wheel rpm for turning (added on firmware branch
//           bench-turn-command); Left = left back / right forward
//   x       stop the wheels (streaming continues)
// and parses the firmware's once-a-second report lines for telemetry.
//
// Limits of the bench firmware (not changed here):
//  * NO dead-man timeout: wheels keep turning until 'x' arrives. This hook
//    sends 'x' on button release, window blur, tab hide and page close, but
//    a pulled cable or crashed browser cannot send it; the E-stop is the backstop.
//
// Returns the same shape as useMower(), so the Remote Control page works unchanged.

const ARDUINO_VID = 0x2341;
const MIN_RPM = 200;    // bench_can_test.cpp POT_MIN_RPM: inverter hunts below ~200 rpm
const MAX_RPM = 1000;   // bench_can_test.cpp POT_MAX_RPM (two-wheel test ~985 rpm)
const STALE_MS = 3000;  // reports arrive every 1 s; none for this long = offline
const PHASES = ['OFF', 'PWM_REQ', 'RUN', 'STOPPING'];
const INV_RE = /^(INV\d[^:]*): healthy=(\d) phase=(\d)( PWM-CONFIRM-TIMEOUT)? mains=(\d+) fault=(\d+) level=(\d+) pwm=(\d) mstate=(\d+) rpm=(-?\d+) dc=(-?[\d.]+)/;

export const serialSupported = () => typeof navigator !== 'undefined' && 'serial' in navigator;

export default function useBenchSerial(speedPct) {
  const [connected, setConnected] = useState(false);
  const [inverters, setInverters] = useState({});   // name -> parsed report row
  const [lastLine, setLastLine] = useState(0);       // time of last report line
  const [canRx, setCanRx] = useState(true);          // false after "No CAN message received."
  const [message, setMessage] = useState('');
  const [armed, setArmed] = useState(false);         // 's' sent since connect
  const [, tick] = useState(0);
  const portRef = useRef(null), writerRef = useRef(null), readerRef = useRef(null);
  const driving = useRef(false);
  const speedRef = useRef(speedPct); speedRef.current = speedPct;

  const send = useCallback(async (cmd) => {
    const w = writerRef.current;
    if (!w) return false;
    try { await w.write(new TextEncoder().encode(cmd + '\n')); return true }
    catch { setMessage('USB write failed'); return false }
  }, []);

  const handleLine = useCallback((line) => {
    const m = INV_RE.exec(line);
    setLastLine(Date.now());
    if (m) {
      setCanRx(true);
      const [, name, healthy, phase, pwmTo, mains, fault, level, , , rpm, dc] = m;
      setInverters(inv => ({...inv, [name]: {
        name, present: true, healthy: healthy === '1', phase: PHASES[+phase] || phase,
        pwmTimeout: !!pwmTo, mains: +mains, fault: +fault, level: +level, rpm: +rpm, dc: +dc,
      }}));
    } else if (line.startsWith('No CAN message received')) {
      setCanRx(false);
    } else if (!line.startsWith('handle=') && line.trim()) {
      setMessage(line.trim());   // firmware replies: "Motor request: 480 rpm" etc.
    }
  }, []);

  const disconnect = useCallback(async () => {
    if (driving.current) { driving.current = false; await send('x') }
    const port = portRef.current;
    portRef.current = null;   // tells the read loop this was on purpose
    try { await readerRef.current?.cancel() } catch {}
    try { writerRef.current?.releaseLock() } catch {}
    await new Promise(r => setTimeout(r, 50));   // let the read loop release its lock
    try { await port?.close() } catch {}
    writerRef.current = readerRef.current = null;
    setConnected(false); setArmed(false); setInverters({}); setMessage('USB disconnected');
  }, [send]);

  const open = useCallback(async (port) => {
    try {
      await port.open({baudRate: 115200});
    } catch (e) {
      setMessage(/already open|in use|Failed to open/i.test(e.message) ? 'USB port busy: close the Arduino serial monitor / other tabs' : 'USB open failed: ' + e.message);
      return;
    }
    portRef.current = port;
    writerRef.current = port.writable.getWriter();
    setConnected(true); setArmed(false); setMessage('USB connected');
    // Read loop: split the byte stream into lines.
    (async () => {
      const decoder = new TextDecoder();
      let buf = '';
      while (port.readable && portRef.current === port) {
        const reader = port.readable.getReader();
        readerRef.current = reader;
        try {
          for (;;) {
            const {value, done} = await reader.read();
            if (done) break;
            buf += decoder.decode(value, {stream: true});
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { handleLine(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1) }
            if (buf.length > 4096) buf = '';
          }
        } catch { /* device lost */ }
        finally { try { reader.releaseLock() } catch {} }
        break;
      }
      if (portRef.current === port) {
        portRef.current = writerRef.current = null;
        driving.current = false;
        setConnected(false); setArmed(false);
        setMessage('USB disconnected. If a wheel was turning, use the E-stop.');
      }
    })();
  }, [handleLine]);

  // Button: pick the GIGA (Chrome shows a port chooser).
  const connect = useCallback(async () => {
    if (!serialSupported()) { setMessage('Use Chrome or Edge: this browser has no Web Serial'); return }
    try { await open(await navigator.serial.requestPort({filters: [{usbVendorId: ARDUINO_VID}]})) }
    catch (e) { if (e.name !== 'NotFoundError') setMessage('USB: ' + e.message) }
  }, [open]);

  // Reconnect automatically to a GIGA this site was already allowed to use.
  const autoConnect = useCallback(async () => {
    if (!serialSupported() || portRef.current) return;
    const ports = await navigator.serial.getPorts();
    const giga = ports.find(p => p.getInfo().usbVendorId === ARDUINO_VID);
    if (giga) open(giga);
  }, [open]);

  const rpmNow = () => {
    const s = Math.max(0, Math.min(100, speedRef.current));
    return s === 0 ? 0 : Math.round(MIN_RPM + (MAX_RPM - MIN_RPM) * s / 100);
  };

  // Hold-to-drive: one rpm command on press, 'x' on release.
  const press = useCallback((dir) => {
    if (!armed) return;
    const rpm = rpmNow();
    const cmd = {Forward: String(rpm), Reverse: String(-rpm), Left: `w ${-rpm} ${rpm}`, Right: `w ${rpm} ${-rpm}`}[dir];
    if (!rpm || !cmd) return;
    driving.current = true;
    send(cmd);
  }, [armed, send]);

  const release = useCallback(() => {
    if (!driving.current) return;
    driving.current = false;
    send('x');
  }, [send]);

  // Losing focus, hiding the tab, or closing the page while driving stops the wheels.
  useEffect(() => {
    const onHide = () => release();
    window.addEventListener('blur', onHide);
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('blur', onHide);
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onHide);
    };
  }, [release]);

  useEffect(() => {
    if (!serialSupported()) return;
    const onDisconnect = (e) => { if (e.target === portRef.current) disconnect() };
    navigator.serial.addEventListener('disconnect', onDisconnect);
    return () => navigator.serial.removeEventListener('disconnect', onDisconnect);
  }, [disconnect]);

  // Re-render each second so "online" goes false when reports stop.
  useEffect(() => { const id = setInterval(() => tick(t => t + 1), 1000); return () => clearInterval(id) }, []);

  const invList = Object.values(inverters).sort((a, b) => a.name.localeCompare(b.name));
  const online = connected && Date.now() - lastLine < STALE_MS;
  const drive = invList.filter(i => /drive/i.test(i.name));
  const status = online ? {
    armed, inverters: invList, timeoutMs: null,
    canHealthy: canRx && drive.length > 0 && drive.every(i => i.healthy),
    tx: '—', rx: canRx ? 'ok' : 'none',
  } : null;

  return {
    transport: 'usb', autoConnect, connect, disconnect, connected,
    host: connected ? 'USB (bench firmware)' : 'USB not connected',
    setHost: () => {}, status, online, armed,
    error: message, canTurn: true, deadman: false,
    minRpm: MIN_RPM, maxRpm: MAX_RPM,
    arm: async () => { if (await send('s')) setArmed(true) },
    disarm: async () => { driving.current = false; await send('x'); setArmed(false) },
    stop: async () => { driving.current = false; await send('x') },
    press, release,
  };
}
