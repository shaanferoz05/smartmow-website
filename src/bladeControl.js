// Blade (cutting deck) control: state machine, telemetry adapters and the
// SIMULATION transport. Plain JavaScript, no React, so it can be unit-tested
// with `npm test` (node --test).
//
// SAFETY: this file never talks to the Arduino. The simulation transport has
// no fetch(), no Web Serial and no reference to useMower/useBenchSerial; its
// "motors" are numbers in memory. The hardware transport is a locked stub.
// See BLADE_AND_CAMERA_SETUP.md before changing any of this.

// ---- Hardware lock ---------------------------------------------------------
// Physical blade start is not implemented in any firmware env and has not been
// validated. Leave this false until the team and advisor have approved a
// firmware interface AND completed the supervised hardware acceptance test.
// Flipping it alone does nothing useful: createHardwareTransport() still throws.
export const HARDWARE_BLADE_CONTROL_ENABLED = false;

// ---- States ----------------------------------------------------------------
export const DECK = {
  DISCONNECTED: 'Hardware Disconnected',
  DISABLED: 'Disabled',
  READY: 'Ready',
  STARTING: 'Starting',
  RUNNING: 'Running',
  STOPPING: 'Stopping',
  STOPPED: 'Stopped',
  FAULT: 'Fault',
  UNKNOWN: 'Status Unknown',
};

// Per-motor phases use the firmware's names (web_control.cpp phaseName()).
export const PHASE = {OFF: 'OFF', PWM_REQ: 'PWM_REQ', RUN: 'RUN', STOPPING: 'STOPPING'};

// Timing used by the UI. Telemetry from the GIGA arrives every 100 ms (TPDOs)
// and the website polls once a second, so 2.5 s without data = unknown.
export const STALE_MS = 2500;
export const START_CONFIRM_MS = 8000;   // Running must be confirmed by feedback within this
export const STOP_CONFIRM_MS = 8000;    // Stopped must be confirmed by feedback within this
// A motor counts as "running" only when it reports RUN and at least this
// fraction of the commanded rpm. Feedback, not the button press, decides.
export const RUN_FRACTION = 0.9;

// ---- Per-motor status ------------------------------------------------------
// motor: {id, name, phase, rpm, targetRpm, fault, faultText} or null
export function motorStatus(m, stale) {
  if (!m) return 'No data';
  if (stale) return 'Status Unknown';
  if (m.fault) return 'Fault';
  if (m.phase === PHASE.STOPPING) return 'Stopping';
  if (m.phase === PHASE.PWM_REQ) return 'Starting';
  if (m.phase === PHASE.RUN) {
    return m.targetRpm && Math.abs(m.rpm) >= RUN_FRACTION * Math.abs(m.targetRpm) ? 'Running' : 'Starting';
  }
  return m.rpm !== 0 ? 'Stopping' : 'Stopped';   // OFF but still coasting
}

// Which simulated/firmware interlocks block a start. Returns human-readable reasons.
export function interlockProblems(il) {
  if (!il) return ['Safety status unknown'];
  const p = [];
  if (il.estopPressed !== false) p.push(il.estopPressed ? 'E-stop pressed' : 'E-stop state unknown');
  if (il.ignitionOn !== true) p.push(il.ignitionOn === false ? 'Ignition off' : 'Ignition state unknown');
  if (il.canHealthy !== true) p.push(il.canHealthy === false ? 'CAN bus not healthy' : 'CAN state unknown');
  return p;
}

// Overall deck state from the latest telemetry. Pure function.
//   tel:      latest telemetry snapshot or null
//   stale:    true if telemetry is older than STALE_MS
//   enabled:  operator enabled blade controls (default false)
//   pending:  'start' | 'stop' | null (command sent, not yet confirmed)
//   everRan:  a start was confirmed since enabling (Stopped vs Ready)
export function deriveDeckState({tel, stale, enabled, pending, everRan}) {
  if (!tel) return DECK.UNKNOWN;
  if (stale) return DECK.UNKNOWN;
  if (!tel.link) return DECK.DISCONNECTED;
  const motors = tel.motors || [];
  if (motors.length === 0) return DECK.UNKNOWN;
  const st = motors.map(m => motorStatus(m, false));
  if (st.includes('Fault')) return DECK.FAULT;
  // Anything moving is reported as it is, regardless of the UI's own flags.
  if (st.every(s => s === 'Running')) return pending === 'stop' ? DECK.STOPPING : DECK.RUNNING;
  const moving = st.some(s => s === 'Running' || s === 'Starting' || s === 'Stopping');
  if (moving) {
    if (pending === 'stop' || (st.includes('Stopping') && pending !== 'start')) return DECK.STOPPING;
    return DECK.STARTING;
  }
  // All motors confirmed stopped.
  if (pending === 'start') return DECK.STARTING;   // command sent, no feedback yet
  if (!enabled || interlockProblems(tel.interlocks).length) return DECK.DISABLED;
  return everRan ? DECK.STOPPED : DECK.READY;
}

// Start is offered only from these states, with no command in flight.
export const canStartFrom = (state) => state === DECK.READY || state === DECK.STOPPED;

// ---- Read-only real telemetry ----------------------------------------------
// Picks the deck inverters out of the existing /status JSON (web firmware) or
// the bench serial report (useBenchSerial). READ ONLY: nothing is sent.
// Web firmware rows carry role:"deck"; bench rows only carry the name
// ("INV1 deck", "INV2 deck" from tm4_config.h).
export function realDeckInverters(status) {
  const inv = status?.inverters || [];
  return inv.filter(i => i.role === 'deck' || /deck/i.test(i.name || ''));
}

// ---- Simulation transport --------------------------------------------------
// Models what the approved firmware SHOULD do, so the UI can be exercised:
//  * start accepted only with ignition on, E-stop released, CAN healthy, link up,
//    no faults; PWM request ~0.6 s, then ramp to the target rpm,
//  * a fault on either deck motor stops both,
//  * E-stop / ignition off / CAN loss / link loss / missing keep-alive stop both,
//  * stop ramps both to 0.
// SIM_TARGET_RPM mirrors TM4_DECK_RPM (tm4_config.h) only to look realistic.
export const SIM_TARGET_RPM = 200;
const SIM_TICK_MS = 100;               // like the inverters' 100 ms TPDOs
const SIM_PWM_DELAY_MS = 600;
const SIM_RAMP_UP = 120;               // rpm per second
const SIM_RAMP_DOWN = 160;
const SIM_KEEPALIVE_MS = 1500;         // "firmware" stops blades if the UI goes quiet

export function createSimTransport({now = () => Date.now(), setIntervalFn = setInterval, clearIntervalFn = clearInterval} = {}) {
  const motors = [1, 2].map(id => ({id, name: `Deck motor ${id} (SIM)`, phase: PHASE.OFF, rpm: 0, targetRpm: SIM_TARGET_RPM, fault: 0, faultText: '', pwmAt: 0, lag: id === 2 ? 250 : 0}));
  const inputs = {link: true, commLoss: false, estopPressed: false, ignitionOn: true, canHealthy: true};
  const listeners = new Set();
  const log = [];          // every command this transport ever received (tests read it)
  let lastKeepalive = now();
  let lastTick = now();
  let lastStopReason = '';

  const interlocks = () => ({estopPressed: inputs.estopPressed, ignitionOn: inputs.ignitionOn, canHealthy: inputs.canHealthy});
  const anyFault = () => motors.some(m => m.fault);
  const forceStop = (why) => {
    let changed = false;
    for (const m of motors) if (m.phase === PHASE.RUN || m.phase === PHASE.PWM_REQ) { m.phase = PHASE.STOPPING; changed = true }
    if (changed) lastStopReason = why;
  };

  const snapshot = () => ({
    source: 'simulation', time: now(), link: inputs.link,
    interlocks: interlocks(), lastStopReason,
    motors: motors.map(({id, name, phase, rpm, targetRpm, fault, faultText}) => ({id, name, phase, rpm: Math.round(rpm), targetRpm, fault, faultText})),
  });

  const emit = () => {
    if (!inputs.link || inputs.commLoss) {
      if (!inputs.link) { const s = snapshot(); listeners.forEach(l => l(s)) }   // "GIGA reports disconnected"
      return;                                                                     // comm loss: silence
    }
    const s = snapshot();
    listeners.forEach(l => l(s));
  };

  const step = () => {
    const t = now(), dt = Math.max(0, (t - lastTick) / 1000);
    lastTick = t;
    // Firmware-side fail-safes (what the real firmware must enforce on its own).
    if (inputs.estopPressed) forceStop('E-stop pressed');
    else if (!inputs.ignitionOn) forceStop('Ignition off');
    else if (!inputs.canHealthy) forceStop('CAN bus lost');
    else if (!inputs.link) forceStop('Link lost');
    else if (anyFault()) forceStop('Inverter fault');
    else if (t - lastKeepalive > SIM_KEEPALIVE_MS) forceStop('Keep-alive timeout');
    for (const m of motors) {
      if (m.fault && m.phase !== PHASE.OFF && m.phase !== PHASE.STOPPING) m.phase = PHASE.STOPPING;
      if (m.phase === PHASE.PWM_REQ && t >= m.pwmAt) m.phase = PHASE.RUN;
      if (m.phase === PHASE.RUN) m.rpm = Math.min(m.targetRpm, m.rpm + SIM_RAMP_UP * dt);
      if (m.phase === PHASE.STOPPING || m.phase === PHASE.OFF) {
        m.rpm = Math.max(0, m.rpm - SIM_RAMP_DOWN * dt);
        if (m.rpm === 0) m.phase = PHASE.OFF;
      }
    }
    emit();
  };

  const timer = setIntervalFn(step, SIM_TICK_MS);

  return {
    kind: 'simulation',
    sendsToHardware: false,
    log,
    subscribe(fn) { listeners.add(fn); fn(snapshot()); return () => listeners.delete(fn) },
    // Commands. Each returns {accepted, reason}. Never retried by the caller.
    async requestStart() {
      log.push({cmd: 'start', time: now()});
      if (inputs.commLoss) return {accepted: false, reason: 'No response (simulated communication loss)'};
      if (!inputs.link) return {accepted: false, reason: 'Hardware disconnected'};
      const p = interlockProblems(interlocks());
      if (p.length) return {accepted: false, reason: 'Interlock: ' + p.join(', ')};
      if (anyFault()) return {accepted: false, reason: 'Clear inverter faults first'};
      if (motors.some(m => m.phase !== PHASE.OFF || m.rpm !== 0)) return {accepted: false, reason: 'Deck not fully stopped'};
      lastKeepalive = now();
      lastStopReason = '';
      for (const m of motors) { m.phase = PHASE.PWM_REQ; m.pwmAt = now() + SIM_PWM_DELAY_MS + m.lag }
      return {accepted: true};
    },
    async requestStop() {
      log.push({cmd: 'stop', time: now()});
      if (inputs.commLoss) return {accepted: false, reason: 'No response (simulated communication loss)'};
      forceStop('Stop requested');
      return {accepted: true};
    },
    keepalive() { if (!inputs.commLoss && inputs.link) lastKeepalive = now() },
    // Simulation-only controls (test panel).
    sim: {
      inputs: () => ({...inputs}),
      set(patch) { Object.assign(inputs, patch); if (patch.commLoss === false || patch.link === true) lastKeepalive = now(); step() },
      injectFault(id) {
        const m = motors.find(x => x.id === id);
        if (m) { m.fault = 9000 + id; m.faultText = `Simulated inverter fault on deck motor ${id}` }
        step();
      },
      clearFaults() { for (const m of motors) { m.fault = 0; m.faultText = '' } step() },
      step,
    },
    dispose() { clearIntervalFn(timer); listeners.clear() },
  };
}

// ---- Hardware transport (LOCKED) -------------------------------------------
// Placeholder for the future approved firmware interface. It deliberately
// cannot be created: there is no deck command in any firmware env today
// (web_control.cpp forces DECK inverters off; bench_can_test.cpp never runs
// them; main.cpp runs them only from the physical deck switch on D4).
// When the team has an approved interface, implement subscribe / requestStart /
// requestStop / keepalive here with the same shape as createSimTransport().
export function createHardwareTransport() {
  throw new Error('Hardware blade control is locked: no approved firmware interface exists. See BLADE_AND_CAMERA_SETUP.md.');
}
