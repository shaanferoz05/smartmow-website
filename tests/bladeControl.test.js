// Blade control logic tests (simulation only). Run: npm test
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  DECK, PHASE, createSimTransport, createHardwareTransport, deriveDeckState, motorStatus,
  interlockProblems, realDeckInverters, canStartFrom, HARDWARE_BLADE_CONTROL_ENABLED,
} from '../src/bladeControl.js';

// Simulated clock: the transport only advances when we call advance().
function rig() {
  let t = 1_000_000;
  const tr = createSimTransport({now: () => t, setIntervalFn: () => 0, clearIntervalFn: () => {}});
  let tel = null;
  tr.subscribe(s => { tel = s });
  const advance = (ms) => { for (let i = 0; i < ms / 100; i++) { t += 100; tr.keepalive(); tr.sim.step() } };
  const advanceQuiet = (ms) => { for (let i = 0; i < ms / 100; i++) { t += 100; tr.sim.step() } };
  const state = (o = {}) => deriveDeckState({tel, stale: false, enabled: true, pending: null, everRan: false, ...o});
  return {tr, advance, advanceQuiet, state, get tel() { return tel }};
}

test('hardware blade control is locked', () => {
  assert.equal(HARDWARE_BLADE_CONTROL_ENABLED, false);
  assert.throws(() => createHardwareTransport(), /locked/);
});

test('simulation transport has no network or serial access', () => {
  const src = readFileSync(new URL('../src/bladeControl.js', import.meta.url), 'utf8');
  const code = src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(code, /fetch\(|XMLHttpRequest|navigator\.serial|WebSocket|useMower|useBenchSerial/);
  const hook = readFileSync(new URL('../src/useBladeControl.js', import.meta.url), 'utf8')
    .split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  // The hook may READ mower.status/online/link/host/armed, but never call a mower method.
  assert.doesNotMatch(hook, /mower\??\.(arm|disarm|stop|press|release|connect|setHost|setLink)\b/);
  assert.equal(createSimTransport({setIntervalFn: () => 0, clearIntervalFn: () => {}}).sendsToHardware, false);
});

test('default state after load is not running and start requires enabling', () => {
  const r = rig();
  assert.equal(r.state({enabled: false}), DECK.DISABLED);
  assert.ok(!canStartFrom(DECK.DISABLED));
  assert.equal(r.state(), DECK.READY);
  assert.ok(r.tel.motors.every(m => m.phase === PHASE.OFF && m.rpm === 0));
});

test('1+3: Start: Stopped -> Starting -> Running, only from motor feedback; motors individual', async () => {
  const r = rig();
  assert.equal(r.state({everRan: true}), DECK.STOPPED);
  assert.deepEqual(await r.tr.requestStart(), {accepted: true});
  assert.equal(r.state({pending: 'start', everRan: true}), DECK.STARTING);
  r.advance(700);   // motor 1 out of PWM request, motor 2 lags 250 ms
  assert.equal(motorStatus(r.tel.motors[0]), 'Starting');
  assert.equal(r.tel.motors[0].phase, PHASE.RUN);
  assert.equal(r.tel.motors[1].phase, PHASE.PWM_REQ);
  r.advance(1300);
  assert.equal(r.state({pending: 'start'}), DECK.STARTING, 'ramping is not Running');
  r.advance(1500);
  assert.equal(motorStatus(r.tel.motors[0]), 'Running');
  r.advance(500);
  assert.deepEqual(r.tel.motors.map(m => motorStatus(m)), ['Running', 'Running']);
  assert.equal(r.state({pending: 'start'}), DECK.RUNNING);
});

test('2: Stop: Running -> Stopping -> Stopped', async () => {
  const r = rig();
  await r.tr.requestStart(); r.advance(5000);
  assert.equal(r.state(), DECK.RUNNING);
  await r.tr.requestStop();
  assert.equal(r.state({pending: 'stop', everRan: true}), DECK.STOPPING);
  r.advance(500);
  assert.deepEqual(r.tel.motors.map(m => motorStatus(m)), ['Stopping', 'Stopping']);
  r.advance(2000);
  assert.ok(r.tel.motors.every(m => m.rpm === 0 && m.phase === PHASE.OFF));
  assert.equal(r.state({everRan: true}), DECK.STOPPED);
});

test('4: injected inverter fault shows Fault and stops both motors', async () => {
  const r = rig();
  await r.tr.requestStart(); r.advance(5000);
  r.tr.sim.injectFault(2);
  assert.equal(r.state(), DECK.FAULT);
  assert.equal(motorStatus(r.tel.motors[1]), 'Fault');
  assert.ok(r.tel.motors[1].fault > 0 && /Simulated/.test(r.tel.motors[1].faultText));
  r.advance(3000);
  assert.ok(r.tel.motors.every(m => m.rpm === 0));
  assert.equal((await r.tr.requestStart()).accepted, false, 'cannot start while faulted');
  r.tr.sim.clearFaults();
  assert.equal(r.state({enabled: false}), DECK.DISABLED);
});

test('5: hardware disconnected blocks start and stops blades', async () => {
  const r = rig();
  await r.tr.requestStart(); r.advance(5000);
  r.tr.sim.set({link: false});
  assert.equal(r.state(), DECK.DISCONNECTED);
  const res = await r.tr.requestStart();
  assert.equal(res.accepted, false);
  assert.match(res.reason, /disconnected/i);
  r.advanceQuiet(3000);
  r.tr.sim.set({link: true});
  assert.ok(r.tel.motors.every(m => m.rpm === 0 && m.phase === PHASE.OFF), 'not restarted after reconnect');
});

test('interlocks: E-stop / ignition / CAN block start and stop running blades', async () => {
  for (const patch of [{estopPressed: true}, {ignitionOn: false}, {canHealthy: false}]) {
    const r = rig();
    await r.tr.requestStart(); r.advance(5000);
    r.tr.sim.set(patch);
    r.advance(3000);
    assert.ok(r.tel.motors.every(m => m.rpm === 0), JSON.stringify(patch));
    assert.equal(r.state(), DECK.DISABLED);
    assert.equal((await r.tr.requestStart()).accepted, false);
  }
  assert.deepEqual(interlockProblems(null), ['Safety status unknown']);
  assert.ok(interlockProblems({estopPressed: undefined, ignitionOn: true, canHealthy: true}).length === 1);
});

test('7: communication loss -> Status Unknown, firmware-side stop, no restart on recovery', async () => {
  const r = rig();
  await r.tr.requestStart(); r.advance(5000);
  r.tr.sim.set({commLoss: true});
  const frozen = r.tel;
  r.advanceQuiet(3000);
  assert.equal(r.tel, frozen, 'no telemetry during comm loss');
  assert.equal(deriveDeckState({tel: r.tel, stale: true, enabled: true, pending: null}), DECK.UNKNOWN);
  assert.equal((await r.tr.requestStart()).accepted, false);
  r.tr.sim.set({commLoss: false});
  r.advance(2000);
  assert.ok(r.tel.motors.every(m => m.rpm === 0 && m.phase === PHASE.OFF), 'keep-alive timeout stopped blades; not restarted');
  assert.equal(r.state({enabled: false, everRan: true}), DECK.DISABLED);
});

test('8: a second start while starting is rejected', async () => {
  const r = rig();
  assert.equal((await r.tr.requestStart()).accepted, true);
  r.advance(300);
  assert.equal(canStartFrom(r.state({pending: 'start'})), false);
  assert.equal((await r.tr.requestStart()).accepted, false);
});

test('9: stop works during startup', async () => {
  const r = rig();
  await r.tr.requestStart(); r.advance(1200);
  assert.equal(r.state({pending: 'start'}), DECK.STARTING);
  assert.equal((await r.tr.requestStop()).accepted, true);
  assert.equal(r.state({pending: 'stop'}), DECK.STOPPING);
  r.advance(3000);
  assert.ok(r.tel.motors.every(m => m.rpm === 0 && m.phase === PHASE.OFF));
});

test('stale telemetry is never shown as Running', async () => {
  const r = rig();
  await r.tr.requestStart(); r.advance(5000);
  assert.equal(deriveDeckState({tel: r.tel, stale: true, enabled: true}), DECK.UNKNOWN);
  assert.equal(motorStatus(r.tel.motors[0], true), 'Status Unknown');
  assert.equal(deriveDeckState({tel: null}), DECK.UNKNOWN);
});

test('real deck telemetry is picked read-only from web and bench status shapes', () => {
  const web = {inverters: [{name: 'INV1 deck', role: 'deck', present: false}, {name: 'INV2 deck', role: 'deck', present: true}, {name: 'INV3 drive L', role: 'left'}]};
  assert.deepEqual(realDeckInverters(web).map(i => i.name), ['INV1 deck', 'INV2 deck']);
  const bench = {inverters: [{name: 'INV2 deck'}, {name: 'INV3 drive L'}, {name: 'INV4 drive R'}]};
  assert.deepEqual(realDeckInverters(bench).map(i => i.name), ['INV2 deck']);
  assert.deepEqual(realDeckInverters(null), []);
});
