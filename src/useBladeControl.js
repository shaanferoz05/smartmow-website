import {useCallback, useEffect, useRef, useState} from 'react';
import {
  DECK, HARDWARE_BLADE_CONTROL_ENABLED, START_CONFIRM_MS, STOP_CONFIRM_MS, HW_START_CONFIRM_MS, HW_STOP_CONFIRM_MS,
  STALE_MS, canStartFrom, createHardwareTransport, createSimTransport, deriveDeckState, hardwareTelemetry,
  interlockProblems, realDeckInverters,
} from './bladeControl.js';

// useBladeControl: state for the Cutting Deck Control panel.
//
// Two modes:
//  * 'simulation' (default after every page load): commands go to the
//    in-memory simulation only; nothing reaches the Arduino.
//  * 'hardware': commands go to the GIGA's Wi-Fi firmware (/blade) through
//    useMower; status comes from /status. Only on the Wi-Fi link, with
//    firmware that reports "deckOn" (branch website-wifi-blades).
//
// Rules in both modes:
//  * nothing is stored between visits: a refresh never restarts the blades,
//  * Start needs: controls enabled, a confirmed stop, interlocks OK, no
//    command in flight, and an explicit confirmation (BladeControl.jsx),
//  * Running is shown only when motor feedback says so,
//  * no automatic retries; a start that is not confirmed in time sends Stop,
//  * comm loss, disconnection, an open interlock or a fault disables the
//    controls; the operator must enable and confirm again.
export default function useBladeControl(mower) {
  const [mode, setModeState] = useState('simulation');
  const [simT, setSimT] = useState(null);
  const [simTel, setSimTel] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [pending, setPending] = useState(null);       // 'start' | 'stop' | null
  const [everRan, setEverRan] = useState(false);
  const [message, setMessage] = useState('');
  const [events, setEvents] = useState([]);
  const [now, setNow] = useState(Date.now());
  const busy = useRef(false);                          // one command at a time
  const pendingSince = useRef(0);
  const lastSimAt = useRef(0);
  const mowerRef = useRef(mower); mowerRef.current = mower;

  const addEvent = useCallback((text) => setEvents(e => [{time: Date.now(), text}, ...e].slice(0, 8)), []);

  // Simulation transport: a fresh one (all motors stopped) per mount.
  useEffect(() => {
    const t = createSimTransport();
    setSimT(t);
    const off = t.subscribe(s => { lastSimAt.current = Date.now(); setSimTel(s) });
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => { off(); clearInterval(id); t.dispose() };
  }, []);

  // Hardware transport: created once; always calls the CURRENT mower link.
  const hwRef = useRef(null);
  if (HARDWARE_BLADE_CONTROL_ENABLED && !hwRef.current) {
    hwRef.current = createHardwareTransport({
      bladeOn: () => mowerRef.current?.bladeOn?.() ?? Promise.resolve(false),
      bladeOff: () => mowerRef.current?.bladeOff?.() ?? Promise.resolve(false),
    });
  }

  const hwAvailable = HARDWARE_BLADE_CONTROL_ENABLED && mower?.link === 'wifi' && !!mower?.online && !!mower?.bladeSupported;
  const hwReason = !HARDWARE_BLADE_CONTROL_ENABLED ? 'Hardware blade control is switched off in the code'
    : mower?.link !== 'wifi' ? 'select Wi-Fi (web firmware) under Connection'
    : !mower?.online ? 'the mower is not reachable over Wi-Fi yet'
    : !mower?.bladeSupported ? 'the Arduino runs firmware without blade control (flash website-wifi-blades)' : '';

  const hw = mode === 'hardware';
  const transport = hw ? hwRef.current : simT;
  const tel = hw
    ? hardwareTelemetry({connected: !!mower?.online, online: !!mower?.online, armed: !!mower?.armed, status: mower?.status, targetRpm: mower?.deckTargetRpm})
    : simTel;
  const stale = hw ? !tel : (!simTel || now - lastSimAt.current > STALE_MS);
  const state = deriveDeckState({tel, stale, enabled, pending, everRan});
  const moving = state === DECK.STARTING || state === DECK.RUNNING || state === DECK.STOPPING;

  // Keep-alive for the simulated firmware (the bench firmware has none).
  useEffect(() => {
    if (hw || !simT || !moving) return;
    const id = setInterval(() => simT.keepalive(), 250);
    return () => clearInterval(id);
  }, [hw, simT, moving]);

  // Feedback-driven transitions and safety reactions.
  const prev = useRef(state);
  useEffect(() => {
    const was = prev.current;
    prev.current = state;
    if (state === DECK.RUNNING && pending === 'start') { setPending(null); setEverRan(true); addEvent('Running confirmed by motor feedback') }
    if (pending === 'stop' && (state === DECK.STOPPED || state === DECK.READY || state === DECK.DISABLED)) { setPending(null); addEvent('Stopped confirmed by motor feedback') }
    if (state === was) return;
    if (state === DECK.FAULT) { setEnabled(false); setPending(null); setMessage('Inverter fault: blades stopped. Controls disabled.'); addEvent('Fault reported') }
    if (state === DECK.UNKNOWN && was !== DECK.UNKNOWN && (hw || simTel)) {
      setEnabled(false); setPending(null);
      setMessage(hw ? 'No status from the mower. Its firmware switches the blades off within 1.5 s without keep-alives; check that they have stopped, and use the physical E-stop if in doubt.'
        : 'Communication lost. Status unknown. The firmware must stop the blades on its own; use the physical E-stop if in doubt.');
      addEvent('Telemetry lost');
    }
    if (state === DECK.DISCONNECTED) {
      setEnabled(false); setPending(null);
      setMessage(hw && (was === DECK.RUNNING || was === DECK.STARTING) ? 'Lost Wi-Fi to the mower while the blades were on. The firmware switches them off within 1.5 s; check that they have stopped and use the physical E-stop if in doubt.' : 'Mower not reachable. Controls disabled.');
      addEvent('Hardware disconnected');
    }
    if (was === DECK.UNKNOWN && state !== DECK.UNKNOWN && tel) addEvent('Telemetry restored: blades were NOT restarted');
    if ((was === DECK.RUNNING || was === DECK.STARTING) && state === DECK.STOPPING && pending !== 'stop' && tel?.lastStopReason) addEvent('Firmware stopped blades: ' + tel.lastStopReason);
    if ((was === DECK.RUNNING || was === DECK.STARTING) && state === DECK.STOPPING && pending !== 'stop' && hw) addEvent('Blades stopping (stop sent outside this panel, e.g. Stop / Disarm)');
    if (state === DECK.DISABLED && enabled && interlockProblems(tel?.interlocks).length) {
      setEnabled(false); setEverRan(false);
      setMessage('Safety interlock open: ' + interlockProblems(tel.interlocks).join(', ') + '. Controls disabled.');
      addEvent('Interlock open: ' + interlockProblems(tel.interlocks).join(', '));
    }
  }, [state, pending, tel, enabled, hw, simTel, addEvent]);

  // Commands that are never confirmed by feedback.
  useEffect(() => {
    if (!pending) return;
    const limit = pending === 'start' ? (hw ? HW_START_CONFIRM_MS : START_CONFIRM_MS) : (hw ? HW_STOP_CONFIRM_MS : STOP_CONFIRM_MS);
    if (now - pendingSince.current < limit) return;
    if (pending === 'start') {
      setPending(null); setEnabled(false);
      setMessage('Start was not confirmed by motor feedback. Stop sent. Not retried.');
      addEvent('Start not confirmed: stop sent');
      transport?.requestStop();
    } else {
      setPending(null);
      setMessage('Stop was not confirmed by motor feedback. Use the physical E-stop.');
      addEvent('Stop NOT confirmed');
    }
  }, [now, pending, hw, transport, addEvent]);

  const problems = tel ? interlockProblems(tel.interlocks) : ['Safety status unknown'];
  const startAllowed = !!transport && enabled && !busy.current && !pending && canStartFrom(state) && problems.length === 0;

  const enable = useCallback((on) => {
    setEnabled(on);
    setMessage('');
    if (!on) setEverRan(false);
    addEvent(on ? `Blade controls enabled (${mode})` : 'Blade controls disabled');
  }, [addEvent, mode]);

  // Mode change only while nothing is moving or pending; always disables.
  const realDeck = realDeckInverters(mower?.status);
  const realMoving = realDeck.some(i => i.rpm !== 0 || i.phase === 'RUN' || i.phase === 'PWM_REQ');
  const canChangeMode = !moving && !pending && !(hw && realMoving);
  const setMode = useCallback((m) => {
    if (m === mode || !canChangeMode) return false;
    if (m === 'hardware' && !hwAvailable) return false;
    setModeState(m); setEnabled(false); setPending(null); setEverRan(false); setMessage('');
    addEvent(m === 'hardware' ? 'HARDWARE mode: real blade commands over Wi-Fi' : 'Simulation mode');
    return true;
  }, [mode, canChangeMode, hwAvailable, addEvent]);

  // Leaving the Remote Control page (panel unmounts) in Hardware mode stops
  // the real blades: the Stop Blades button would no longer be on screen.
  const hwModeRef = useRef(false); hwModeRef.current = hw;
  useEffect(() => () => { if (hwModeRef.current) mowerRef.current?.bladeOff?.() }, []);

  // Leaving the Wi-Fi link drops back to simulation (and stops the blades).
  useEffect(() => {
    if (hw && mower?.link !== 'wifi') { setModeState('simulation'); setEnabled(false); setPending(null); addEvent('Wi-Fi link left: back to Simulation mode') }
  }, [hw, mower?.link, addEvent]);

  // Called only after the operator confirmed in the dialog.
  const start = useCallback(async () => {
    if (!startAllowed) return;
    busy.current = true;
    setMessage('');
    pendingSince.current = Date.now();
    setPending('start');
    addEvent(hw ? 'Start sent to mower (/blade?on=1)' : 'Start requested (simulation)');
    const r = await transport.requestStart();
    busy.current = false;
    if (!r.accepted) {
      setPending(null);
      setMessage('Start rejected: ' + r.reason);
      addEvent('Start rejected: ' + r.reason);
    }
  }, [startAllowed, transport, hw, addEvent]);

  // Stop is always allowed, in every state.
  const stop = useCallback(async () => {
    if (!transport) return;
    pendingSince.current = Date.now();
    setPending('stop');
    addEvent(hw ? 'Stop sent to mower (/blade?on=0)' : 'Stop requested');
    const r = await transport.requestStop();
    if (!r.accepted) {
      setPending(null);
      setMessage('Stop not acknowledged: ' + r.reason + '. Use the physical E-stop.');
      addEvent('Stop not acknowledged');
    }
  }, [transport, hw, addEvent]);

  return {
    mode, setMode, canChangeMode, hwAvailable, hwReason,
    hardwareEnabled: HARDWARE_BLADE_CONTROL_ENABLED,
    state, tel, stale, enabled, pending, message, events, problems,
    motors: tel?.motors || [],
    startAllowed, enable, start, stop,
    sim: hw ? null : simT?.sim,
    realLink: {online: !!mower?.online, transport: mower?.link || mower?.transport, host: mower?.host, armed: !!mower?.armed},
    realDeck, realMoving,
  };
}
