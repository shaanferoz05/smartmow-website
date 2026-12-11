import {useCallback, useEffect, useRef, useState} from 'react';
import {
  DECK, HARDWARE_BLADE_CONTROL_ENABLED, START_CONFIRM_MS, STOP_CONFIRM_MS, STALE_MS,
  canStartFrom, createSimTransport, deriveDeckState, interlockProblems, realDeckInverters,
} from './bladeControl.js';

// useBladeControl: state for the Cutting Deck Control panel.
//
// Commands go ONLY to the simulation transport (src/bladeControl.js). The
// `mower` link (useMowerLink) is read for telemetry and is never given a
// blade command: real deck-inverter rows from /status or the USB bench
// report are shown read-only.
//
// Rules this hook enforces:
//  * starts Disabled after every page load; nothing is stored between visits,
//    so a refresh can never restart the blades,
//  * Start needs: controls enabled, confirmed stop, interlocks OK, no command
//    in flight, and an explicit confirmation (handled by BladeControl.jsx),
//  * Running is shown only when motor feedback says so,
//  * no automatic retries; a start that is not confirmed in time sends Stop,
//  * comm loss, disconnection or a fault disables the controls; after
//    recovery the operator has to enable and confirm again.
export default function useBladeControl(mower) {
  // One simulation transport per mounted panel; a fresh one (all motors
  // stopped) after every page load or remount.
  const [transport, setTransport] = useState(null);

  const [tel, setTel] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [pending, setPending] = useState(null);       // 'start' | 'stop' | null
  const [everRan, setEverRan] = useState(false);
  const [message, setMessage] = useState('');
  const [events, setEvents] = useState([]);
  const [now, setNow] = useState(Date.now());
  const busy = useRef(false);                          // one command at a time
  const pendingSince = useRef(0);
  const lastTelAt = useRef(0);

  const addEvent = useCallback((text) => setEvents(e => [{time: Date.now(), text}, ...e].slice(0, 8)), []);

  useEffect(() => {
    const t = createSimTransport();
    setTransport(t);
    const off = t.subscribe(s => { lastTelAt.current = Date.now(); setTel(s) });
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => { off(); clearInterval(id); t.dispose() };
  }, []);

  const stale = !tel || now - lastTelAt.current > STALE_MS;
  const state = deriveDeckState({tel, stale, enabled, pending, everRan});

  // Keep-alive while the deck is not idle (the simulated firmware stops the
  // blades without it, as the real firmware must).
  useEffect(() => {
    if (!transport || (state !== DECK.STARTING && state !== DECK.RUNNING && state !== DECK.STOPPING)) return;
    const id = setInterval(() => transport.keepalive(), 250);
    return () => clearInterval(id);
  }, [state, transport]);

  // Feedback-driven transitions and safety reactions.
  const prev = useRef(state);
  useEffect(() => {
    const was = prev.current;
    prev.current = state;
    if (state === DECK.RUNNING && pending === 'start') { setPending(null); setEverRan(true); addEvent('Running confirmed by motor feedback') }
    if (pending === 'stop' && (state === DECK.STOPPED || state === DECK.READY || state === DECK.DISABLED)) { setPending(null); addEvent('Stopped confirmed by motor feedback') }
    if (state === was) return;
    if (state === DECK.FAULT) { setEnabled(false); setPending(null); setMessage('Inverter fault: blades stopped. Controls disabled.'); addEvent('Fault reported') }
    if (state === DECK.UNKNOWN && was !== DECK.UNKNOWN && tel) { setEnabled(false); setPending(null); setMessage('Communication lost. Status unknown. The firmware must stop the blades on its own; use the physical E-stop if in doubt.'); addEvent('Telemetry lost') }
    if (state === DECK.DISCONNECTED) { setEnabled(false); setPending(null); setMessage('Hardware disconnected. Controls disabled.'); addEvent('Hardware disconnected') }
    if (was === DECK.UNKNOWN && state !== DECK.UNKNOWN && tel) addEvent('Telemetry restored: blades were NOT restarted');
    if ((was === DECK.RUNNING || was === DECK.STARTING) && state === DECK.STOPPING && pending !== 'stop' && tel?.lastStopReason) addEvent('Firmware stopped blades: ' + tel.lastStopReason);
    if (state === DECK.DISABLED && enabled && interlockProblems(tel?.interlocks).length) {
      setEnabled(false); setEverRan(false);
      setMessage('Safety interlock open: ' + interlockProblems(tel.interlocks).join(', ') + '. Controls disabled.');
      addEvent('Interlock open: ' + interlockProblems(tel.interlocks).join(', '));
    }
  }, [state, pending, tel, enabled, addEvent]);

  // Commands that are never confirmed by feedback.
  useEffect(() => {
    if (!pending) return;
    const limit = pending === 'start' ? START_CONFIRM_MS : STOP_CONFIRM_MS;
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
  }, [now, pending, transport, addEvent]);

  const problems = tel ? interlockProblems(tel.interlocks) : ['Safety status unknown'];
  const startAllowed = !!transport && enabled && !busy.current && !pending && canStartFrom(state) && problems.length === 0;

  const enable = useCallback((on) => {
    setEnabled(on);
    setMessage('');
    if (!on) setEverRan(false);
    addEvent(on ? 'Blade controls enabled (simulation)' : 'Blade controls disabled');
  }, [addEvent]);

  // Called only after the operator confirmed in the dialog.
  const start = useCallback(async () => {
    if (!startAllowed) return;
    busy.current = true;
    setMessage('');
    pendingSince.current = Date.now();
    setPending('start');
    addEvent('Start requested (simulation)');
    const r = await transport.requestStart();
    busy.current = false;
    if (!r.accepted) {
      setPending(null);
      setMessage('Start rejected: ' + r.reason);
      addEvent('Start rejected: ' + r.reason);
    }
  }, [startAllowed, transport, addEvent]);

  // Stop is always allowed, in every state.
  const stop = useCallback(async () => {
    if (!transport) return;
    pendingSince.current = Date.now();
    setPending('stop');
    addEvent('Stop requested');
    const r = await transport.requestStop();
    if (!r.accepted) {
      setPending(null);
      setMessage('Stop not acknowledged: ' + r.reason + '. Use the physical E-stop.');
      addEvent('Stop not acknowledged');
    }
  }, [transport, addEvent]);

  // Real hardware, read only.
  const realDeck = realDeckInverters(mower?.status);

  return {
    mode: 'simulation',
    hardwareEnabled: HARDWARE_BLADE_CONTROL_ENABLED,
    state, tel, stale, enabled, pending, message, events, problems,
    motors: tel?.motors || [],
    startAllowed, enable, start, stop,
    sim: transport?.sim,
    realLink: {online: !!mower?.online, transport: mower?.link || mower?.transport, host: mower?.host, armed: !!mower?.armed},
    realDeck,
  };
}
