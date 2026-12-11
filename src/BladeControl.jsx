import React, {useEffect, useState} from 'react';
import {Fan, Play, Square, ShieldCheck, ShieldAlert, AlertTriangle, FlaskConical, Lock, Unplug, Plug, Activity, X} from 'lucide-react';
import useBladeControl from './useBladeControl.js';
import {DECK, motorStatus, SIM_TARGET_RPM} from './bladeControl.js';

// Cutting Deck Control panel (Remote Control page). Kept separate from the
// traction controls: it shares nothing with the D-pad, arm/disarm or speed.
// SIMULATION ONLY: see src/bladeControl.js and BLADE_AND_CAMERA_SETUP.md.

const tone = (s) => ({
  [DECK.RUNNING]: 'run', [DECK.STARTING]: 'busy', [DECK.STOPPING]: 'busy', [DECK.READY]: 'ok', [DECK.STOPPED]: 'ok',
  [DECK.FAULT]: 'bad', [DECK.DISCONNECTED]: 'bad', [DECK.UNKNOWN]: 'warn', [DECK.DISABLED]: 'off',
  Running: 'run', Starting: 'busy', Stopping: 'busy', Stopped: 'ok', Fault: 'bad', 'Status Unknown': 'warn', 'No data': 'off',
}[s] || 'off');

const yesNo = (v, yes, no, unknown = 'Unknown') => v === true ? yes : v === false ? no : unknown;

export default function BladeControl({mower}) {
  const b = useBladeControl(mower);
  const [confirming, setConfirming] = useState(false);
  const il = b.tel?.interlocks;
  const simIn = b.sim?.inputs() || {};

  // The confirmation closes itself if starting stops being allowed.
  useEffect(() => { if (!b.startAllowed) setConfirming(false) }, [b.startAllowed]);

  return (
    <section className="panel deck-panel" aria-label="Cutting Deck Control">
      <div className="panelhead">
        <h3><Fan size={17} className="deck-headicon" /> Cutting Deck Control</h3>
        <span className="deck-sim-pill" data-testid="sim-pill"><FlaskConical size={14} /> SIMULATION MODE</span>
      </div>

      <div className="deck-simnotice">
        <FlaskConical size={20} />
        <div><b>Simulation mode: no motor commands are sent.</b>
          <p>Start / Stop Blades drive simulated deck motors in this browser only. The Arduino never receives a blade command from this website. Physical blade start is <b>locked</b> until the firmware interface is approved and the supervised hardware test is complete.</p></div>
      </div>

      <div className="deck-main">
        <div className={'deck-state t-' + tone(b.state)} data-testid="deck-state">
          <span className="eyebrow">OVERALL DECK STATUS (SIM)</span>
          <strong>{b.state.toUpperCase()}</strong>
          <small>{b.pending === 'start' ? 'Waiting for motor feedback…' : b.pending === 'stop' ? 'Waiting for motors to stop…'
            : b.state === DECK.DISABLED ? (b.problems.length ? 'Blocked: ' + b.problems.join(', ') : 'Enable blade controls to allow a start')
            : b.state === DECK.RUNNING ? 'Confirmed by motor feedback' : b.state === DECK.UNKNOWN ? 'No fresh telemetry' : ' '}</small>
        </div>
        <div className="deck-buttons">
          <button className="primary deck-start" data-testid="start-blades" disabled={!b.startAllowed} onClick={() => setConfirming(true)}>
            <Play size={17} /> Start Blades
          </button>
          <button className="danger deck-stop" data-testid="stop-blades" onClick={() => { setConfirming(false); b.stop() }}>
            <Square size={17} fill="currentColor" /> Stop Blades
          </button>
        </div>
        <label className="cam-toggle deck-enable">
          <input type="checkbox" data-testid="enable-blades" checked={b.enabled} onChange={e => b.enable(e.target.checked)}
            disabled={b.state === DECK.RUNNING || b.state === DECK.STARTING || b.state === DECK.STOPPING} />
          <span>Enable blade controls <small className="ok">(simulation)</small></span>
        </label>
        {b.message && <div className="notice compact deck-msg" data-testid="deck-msg"><AlertTriangle size={18} /><span>{b.message}</span></div>}
      </div>

      {confirming && (
        <div className="deck-confirm" role="dialog" aria-modal="true" data-testid="confirm-dialog">
          <div className="deck-confirm-box">
            <button className="deck-x" onClick={() => setConfirming(false)} aria-label="Close"><X size={18} /></button>
            <h3>Start blades? (simulation)</h3>
            <p>This starts the <b>simulated</b> deck motors only. No command is sent to the Arduino or the inverters.</p>
            <ul>
              <li>On real hardware this would also require: area clear of people and pets, physical E-stop within reach, ignition on, and verified firmware interlocks.</li>
              <li>The camera view alone does not show that blade operation is safe.</li>
            </ul>
            <div className="deck-confirm-actions">
              <button className="secondary" onClick={() => setConfirming(false)}>Cancel</button>
              <button className="primary" data-testid="confirm-start" onClick={() => { setConfirming(false); b.start() }}><Play size={16} /> Confirm simulated start</button>
            </div>
          </div>
        </div>
      )}

      <div className="deck-motors">
        {[0, 1].map(i => {
          const m = b.motors[i];
          const s = motorStatus(m, b.stale);
          return (
            <div className={'deck-motor t-' + tone(s)} key={i} data-testid={'motor-' + (i + 1)}>
              <div className="deck-motorhead"><Fan size={16} className={s === 'Running' || s === 'Starting' ? 'spin' : ''} /> <b>Deck Motor {i + 1}</b><span className="deck-chip">{s}</span></div>
              <div className="info"><span>RPM (sim)</span><b>{m && !b.stale ? `${m.rpm} / ${m.targetRpm}` : '—'}</b></div>
              <div className="info"><span>Phase</span><b>{m && !b.stale ? m.phase : '—'}</b></div>
              <div className="info"><span>Inverter fault</span><b className={m?.fault ? 'bad' : ''}>{m ? (m.fault ? `${m.fault}: ${m.faultText}` : 'None') : '—'}</b></div>
            </div>
          );
        })}
      </div>

      <div className="deck-cols">
        <div>
          <h4><ShieldCheck size={15} /> Safety interlocks (simulated)</h4>
          <div className="info"><span>E-stop</span><b className={il?.estopPressed ? 'bad' : ''}>{yesNo(il?.estopPressed, 'PRESSED', 'Released')}</b></div>
          <div className="info"><span>Ignition</span><b className={il?.ignitionOn === false ? 'bad' : ''}>{yesNo(il?.ignitionOn, 'On', 'Off')}</b></div>
          <div className="info"><span>CAN bus</span><b className={il?.canHealthy === false ? 'bad' : ''}>{yesNo(il?.canHealthy, 'Healthy', 'Not healthy')}</b></div>
          <div className="info"><span>Interlock result</span><b className={b.problems.length ? 'bad' : 'okc'}>{b.problems.length ? b.problems.join(', ') : 'All closed'}</b></div>
        </div>
        <div>
          <h4><Plug size={15} /> Hardware connection (real, read-only)</h4>
          <div className="info"><span>GIGA link</span><b>{b.realLink.online ? `Online (${b.realLink.transport === 'usb' ? 'USB' : 'Wi-Fi'})` : 'Offline'}</b></div>
          {b.realDeck.length === 0 && <div className="info"><span>Deck inverters</span><b>{b.realLink.online ? 'Not reported' : 'No data'}</b></div>}
          {b.realDeck.map(i => (
            <div className="info" key={i.name}><span>{i.name}</span>
              <b>{i.present === false ? 'Not enabled in firmware' : `${i.rpm} rpm · ${i.phase} · ${i.healthy ? 'OK' : 'fault ' + i.fault + '/L' + i.level}`}</b></div>
          ))}
          <div className="info"><span>Remote blade command</span><b className="bad"><Lock size={12} /> Not in firmware</b></div>
          <div className="info"><span>Physical blade start</span><b className="bad"><Lock size={12} /> Locked</b></div>
        </div>
      </div>

      <details className="deck-sim" data-testid="sim-tools">
        <summary><FlaskConical size={15} /> Simulation test controls</summary>
        <p className="hint cam-left">These change the simulated mower only. Use them to check how the panel reacts.</p>
        <div className="deck-simgrid">
          <button className="secondary" data-testid="sim-fault-1" onClick={() => b.sim?.injectFault(1)}><AlertTriangle size={15} /> Fault motor 1</button>
          <button className="secondary" data-testid="sim-fault-2" onClick={() => b.sim?.injectFault(2)}><AlertTriangle size={15} /> Fault motor 2</button>
          <button className="secondary" data-testid="sim-clear" onClick={() => b.sim?.clearFaults()}><ShieldCheck size={15} /> Clear faults</button>
          <button className={'secondary' + (simIn.estopPressed ? ' on' : '')} data-testid="sim-estop" onClick={() => b.sim?.set({estopPressed: !simIn.estopPressed})}><ShieldAlert size={15} /> {simIn.estopPressed ? 'Release E-stop' : 'Press E-stop'}</button>
          <button className={'secondary' + (!simIn.ignitionOn ? ' on' : '')} data-testid="sim-ignition" onClick={() => b.sim?.set({ignitionOn: !simIn.ignitionOn})}><Activity size={15} /> {simIn.ignitionOn ? 'Ignition off' : 'Ignition on'}</button>
          <button className={'secondary' + (!simIn.canHealthy ? ' on' : '')} data-testid="sim-can" onClick={() => b.sim?.set({canHealthy: !simIn.canHealthy})}><Activity size={15} /> {simIn.canHealthy ? 'Break CAN' : 'Restore CAN'}</button>
          <button className={'secondary' + (!simIn.link ? ' on' : '')} data-testid="sim-link" onClick={() => b.sim?.set({link: !simIn.link})}>{simIn.link ? <Unplug size={15} /> : <Plug size={15} />} {simIn.link ? 'Disconnect hardware' : 'Reconnect hardware'}</button>
          <button className={'secondary' + (simIn.commLoss ? ' on' : '')} data-testid="sim-comm" onClick={() => b.sim?.set({commLoss: !simIn.commLoss})}><Unplug size={15} /> {simIn.commLoss ? 'Restore comms' : 'Lose comms'}</button>
        </div>
        <h4>Deck event log</h4>
        {b.events.length === 0 && <div className="info"><span>No events yet</span><b>—</b></div>}
        <div data-testid="deck-log">{b.events.map((e, i) => <div className="info" key={i}><span>{new Date(e.time).toLocaleTimeString()}</span><b>{e.text}</b></div>)}</div>
        <p className="hint cam-left">Simulated target {SIM_TARGET_RPM} rpm. Not a real motor value.</p>
      </details>
    </section>
  );
}
