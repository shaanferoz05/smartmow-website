// Blade control logic tests (simulation only). Run: npm test
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  DECK, PHASE, createSimTransport, createHardwareTransport, deriveDeckState, motorStatus,
  interlockProblems, realDeckInverters, canStartFrom, hardwareTelemetry,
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

test('hardware transport needs the mower link and sends exactly one command per click', async () => {
  assert.throws(() => createHardwareTransport(), /mower link/);
  const sent = [];
  const tr = createHardwareTransport({bladeOn: async () => { sent.push('b'); return true }, bladeOff: async () => { sent.push('B'); return true }});
  assert.equal(tr.sendsToHardware, true);
  assert.deepEqual(await tr.requestStart(), {accepted: true});
  assert.deepEqual(await tr.requestStop(), {accepted: true});
  assert.deepEqual(sent, ['b', 'B']);
  const fail = createHardwareTransport({bladeOn: async () => { sent.push('b2'); return false }, bladeOff: async () => false});
  assert.equal((await fail.requestStart()).accepted, false);
  assert.deepEqual(sent, ['b', 'B', 'b2'], 'a failed start is not retried');
});

test('simulation never reaches the Arduino', () => {
  const src = readFileSync(new URL('../src/bladeControl.js', import.meta.url), 'utf8');
  const code = src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(code, /fetch\(|XMLHttpRequest|navigator\.serial|WebSocket|useMower|useBenchSerial/);
  const hook = readFileSync(new URL('../src/useBladeControl.js', import.meta.url), 'utf8')
    .split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  // The only mower methods the deck hook may call are bladeOn / bladeOff (hardware transport).
  const calls = [...hook.matchAll(/mower(?:Ref\.current)?\??\.(\w+)\??\.?\(/g)].map(m => m[1]);
  assert.deepEqual([...new Set(calls)].sort(), ['bladeOff', 'bladeOn']);
  assert.equal(createSimTransport({setIntervalFn: () => 0, clearIntervalFn: () => {}}).sendsToHardware, false);
});

// /status inverter rows (web firmware shape).
const row = (name, o = {}) => ({name, present: true, healthy: true, phase: 'OFF', fault: 0, level: 0, rpm: 0, dc: 52.1, ...o});
const hwStatus = (deckOpts = [{}, {}], rx = 'ok') => ({armed: true, rx, inverters: [
  row('INV1 deck', deckOpts[0]), row('INV2 deck', deckOpts[1]), row('INV3 drive L'), row('INV4 drive R')]});
const hwTel = (o = {}) => hardwareTelemetry({connected: true, online: true, armed: true, status: hwStatus(), targetRpm: 200, ...o});

test('hardware telemetry: deck rows -> motors, start conditions', () => {
  const t = hwTel();
  assert.deepEqual(t.motors.map(m => m.name), ['INV1 deck', 'INV2 deck']);
  assert.equal(deriveDeckState({tel: t, stale: false, enabled: true}), DECK.READY);
  assert.equal(deriveDeckState({tel: hwTel({armed: false}), stale: false, enabled: true}), DECK.DISABLED);
  assert.match(interlockProblems(hwTel({armed: false}).interlocks).join(), /Arm controls/);
  assert.match(interlockProblems(hwTel({status: hwStatus([{}, {}], 'none')}).interlocks).join(), /CAN/);
  const noInv1 = hwTel({status: {armed: true, rx: 'ok', inverters: [row('INV2 deck'), row('INV3 drive L')]}});
  assert.match(interlockProblems(noInv1.interlocks).join(), /Deck motor 2 inverter not reported/);
  const silent = hwTel({status: hwStatus([{healthy: false}, {}])});
  assert.match(interlockProblems(silent.interlocks).join(), /INV1 deck not communicating/);
  assert.equal(hardwareTelemetry({connected: true, online: false, status: null}), null, 'no fresh report = unknown');
  assert.equal(deriveDeckState({tel: hardwareTelemetry({connected: false}), stale: false}), DECK.DISCONNECTED);
});

test('hardware: TM4 warning/limiting levels do not block; blocking/stopping do', () => {
  const at = (a) => hwTel({status: hwStatus([a, {}])});
  for (const level of [3, 4]) {
    const t = at({fault: 91, level});
    assert.equal(t.motors[0].fault, 0);
    assert.match(t.motors[0].warning, /91/);
    assert.equal(deriveDeckState({tel: t, stale: false, enabled: true}), DECK.READY, 'level ' + level);
  }
  for (const level of [1, 2]) assert.equal(deriveDeckState({tel: at({fault: 74, level}), stale: false, enabled: true}), DECK.FAULT, 'level ' + level);
});

test('hardware: Running only when both deck inverters report RUN near target rpm', () => {
  const at = (a, b) => hwTel({status: hwStatus([a, b])});
  assert.equal(deriveDeckState({tel: at({}, {}), stale: false, enabled: true, pending: 'start'}), DECK.STARTING);
  assert.equal(deriveDeckState({tel: at({phase: 'RUN', rpm: 120}, {phase: 'RUN', rpm: 199}), stale: false, enabled: true, pending: 'start'}), DECK.STARTING);
  assert.equal(deriveDeckState({tel: at({phase: 'RUN', rpm: 198}, {phase: 'RUN', rpm: -201}), stale: false, enabled: true, pending: 'start'}), DECK.RUNNING);
  assert.equal(deriveDeckState({tel: at({phase: 'RUN', rpm: 198}, {fault: 110, level: 2}), stale: false, enabled: true}), DECK.FAULT);
  assert.equal(deriveDeckState({tel: at({phase: 'STOPPING', rpm: 90}, {phase: 'OFF', rpm: 40}), stale: false, enabled: true, pending: 'stop'}), DECK.STOPPING);
  assert.equal(deriveDeckState({tel: at({healthy: false}, {}), stale: false, enabled: true, everRan: true}), DECK.UNKNOWN, 'lost inverter after running is not Stopped');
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
