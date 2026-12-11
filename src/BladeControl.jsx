import React, {useEffect, useState} from 'react';
import {Fan, Play, Square, ShieldCheck, ShieldAlert, AlertTriangle, FlaskConical, Lock, Unplug, Plug, Activity, X, Zap} from 'lucide-react';
import useBladeControl from './useBladeControl.js';
import {DECK, motorStatus, SIM_TARGET_RPM} from './bladeControl.js';

// Cutting Deck Control panel (Remote Control page). Kept separate from the
// traction controls: driving and blades work at the same time and share
// nothing except the Stop / Disarm button (which stops everything).
// Simulation mode by default; Hardware mode uses the GIGA's /blade over Wi-Fi.

const tone = (s) => ({
  [DECK.RUNNING]: 'run', [DECK.STARTING]: 'busy', [DECK.STOPPING]: 'busy', [DECK.READY]: 'ok', [DECK.STOPPED]: 'ok',
  [DECK.FAULT]: 'bad', [DECK.DISCONNECTED]: 'bad', [DECK.UNKNOWN]: 'warn', [DECK.DISABLED]: 'off',
  Running: 'run', Starting: 'busy', Stopping: 'busy', Stopped: 'ok', Fault: 'bad', 'Status Unknown': 'warn', 'No data': 'off', 'No comms': 'warn',
}[s] || 'off');

const yesNo = (v, yes, no, unknown = 'Unknown') => v === true ? yes : v === false ? no : unknown;

export default function BladeControl({mower}) {
  const b = useBladeControl(mower);
  const [confirming, setConfirming] = useState(false);
  const [confirmHw, setConfirmHw] = useState(false);
  const hw = b.mode === 'hardware';
  const il = b.tel?.interlocks;
  const simIn = b.sim?.inputs() || {};

  // The confirmation closes itself if starting stops being allowed.
  useEffect(() => { if (!b.startAllowed) setConfirming(false) }, [b.startAllowed]);

  return (
    <section className={'panel deck-panel' + (hw ? ' hw' : '')} aria-label="Cutting Deck Control">
      <div className="panelhead">
        <h3><Fan size={17} className="deck-headicon" /> Cutting Deck Control</h3>
        {hw ? <span className="deck-hw-pill" data-testid="sim-pill"><Zap size={14} /> HARDWARE MODE: REAL BLADES</span>
          : <span className="deck-sim-pill" data-testid="sim-pill"><FlaskConical size={14} /> SIMULATION MODE</span>}
      </div>

      <div className="mode deck-mode">
        <button className={!hw ? 'selected' : ''} data-testid="mode-sim" disabled={hw && !b.canChangeMode} onClick={() => b.setMode('simulation')}><FlaskConical size={14} /> Simulation</button>
        <button className={hw ? 'selected hwsel' : ''} data-testid="mode-hw" disabled={!hw && (!b.hwAvailable || !b.canChangeMode)} title={b.hwReason} onClick={() => setConfirmHw(true)}><Zap size={14} /> Hardware (Wi-Fi)</button>
      </div>
      {!hw && b.hwReason && <p className="hint cam-left deck-why">Hardware mode: {b.hwReason}.</p>}

      {hw ? (
        <div className="deck-hwnotice">
          <ShieldAlert size={20} />
          <div><b>Hardware mode: Start Blades spins the real deck motors (INV1 + INV2).</b>
            <p>The website keeps the blades alive several times a second; if Wi-Fi drops or this tab closes, the firmware switches them off within 1.5 s. The Wi-Fi firmware <b>does not read the E-stop or ignition inputs</b>: the physical E-stop must cut inverter power. Releasing a drive button and the D-pad centre square stop only the wheels; <b>Stop Blades</b> stops the blades; <b>Stop / Disarm</b> stops everything. Switching to another window or tab also stops the blades.</p></div>
        </div>
      ) : (
        <div className="deck-simnotice">
          <FlaskConical size={20} />
          <div><b>Simulation mode: no motor commands are sent.</b>
            <p>Start / Stop Blades drive simulated deck motors in this browser only. Switch to Hardware (Wi-Fi) to run the real blades.</p></div>
        </div>
      )}
      {!hw && b.realMoving && <div className="notice compact deck-msg"><AlertTriangle size={18} /><span>The REAL deck motors report movement. Switch to Hardware mode and press Stop Blades, or use Stop / Disarm.</span></div>}

      <div className="deck-main">
        <div className={'deck-state t-' + tone(b.state)} data-testid="deck-state">
          <span className="eyebrow">OVERALL DECK STATUS ({hw ? 'REAL' : 'SIM'})</span>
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
          <span>Enable blade controls <small className={hw ? '' : 'ok'}>({hw ? 'REAL HARDWARE' : 'simulation'})</small></span>
        </label>
        {b.message && <div className="notice compact deck-msg" data-testid="deck-msg"><AlertTriangle size={18} /><span>{b.message}</span></div>}
      </div>

      {confirmHw && (
        <div className="deck-confirm" role="dialog" aria-modal="true" data-testid="confirm-hw">
          <div className="deck-confirm-box">
            <button className="deck-x" onClick={() => setConfirmHw(false)} aria-label="Close"><X size={18} /></button>
            <h3>Switch to Hardware mode?</h3>
            <p>Start Blades will then spin the <b>real</b> cutting blades over Wi-Fi.</p>
            <ul>
              <li>For the first tests, <b>remove the blades</b> and keep the mower off the ground.</li>
              <li>Keep everyone clear of the deck. A person stays at the <b>physical E-stop</b>.</li>
              <li>The Wi-Fi firmware does not read the E-stop button: it must cut power on its own.</li>
            </ul>
            <div className="deck-confirm-actions">
              <button className="secondary" onClick={() => setConfirmHw(false)}>Cancel</button>
              <button className="danger" data-testid="confirm-hw-yes" onClick={() => { setConfirmHw(false); b.setMode('hardware') }}><Zap size={16} /> Use real hardware</button>
            </div>
          </div>
        </div>
      )}

      {confirming && (
        <div className="deck-confirm" role="dialog" aria-modal="true" data-testid="confirm-dialog">
          <div className="deck-confirm-box">
            <button className="deck-x" onClick={() => setConfirming(false)} aria-label="Close"><X size={18} /></button>
            {hw ? <>
              <h3>Start the REAL blades?</h3>
              <p>Both deck motors will spin up to {b.motors[0]?.targetRpm ?? 200} rpm.</p>
              <ul>
                <li>Area clear of people and pets; hands and feet away from the deck.</li>
                <li>Physical E-stop within reach.</li>
                <li>The camera view does not show that it is safe.</li>
              </ul>
            </> : <>
              <h3>Start blades? (simulation)</h3>
              <p>This starts the <b>simulated</b> deck motors only. No command is sent to the Arduino or the inverters.</p>
            </>}
            <div className="deck-confirm-actions">
              <button className="secondary" onClick={() => setConfirming(false)}>Cancel</button>
              <button className={hw ? 'danger' : 'primary'} data-testid="confirm-start" onClick={() => { setConfirming(false); b.start() }}><Play size={16} /> {hw ? 'Start real blades' : 'Confirm simulated start'}</button>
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
              <div className="deck-motorhead"><Fan size={16} className={s === 'Running' || s === 'Starting' ? 'spin' : ''} /> <b>Deck Motor {i + 1}{hw && m ? ` · ${m.name}` : ''}</b><span className="deck-chip">{s}</span></div>
              <div className="info"><span>RPM ({hw ? 'real' : 'sim'})</span><b>{m && !b.stale ? `${m.rpm} / ${m.targetRpm}` : '—'}</b></div>
              <div className="info"><span>Phase</span><b>{m && !b.stale ? m.phase : '—'}</b></div>
              <div className="info"><span>Inverter fault</span><b className={m?.fault ? 'bad' : ''}>{m ? (m.fault ? m.faultText : m.warning ? `None (warning: ${m.warning})` : 'None') : '—'}</b></div>
            </div>
          );
        })}
      </div>

      <div className="deck-cols">
        <div>
          {hw ? <>
            <h4><ShieldCheck size={15} /> Start conditions (real)</h4>
            {(il?.checks || []).map(c => <div className="info" key={c.label}><span>{c.name}</span><b className={c.ok ? 'okc' : 'bad'}>{c.ok ? 'OK' : c.label}</b></div>)}
            <div className="info"><span>E-stop / ignition</span><b className="bad">Not read by Wi-Fi firmware</b></div>
          </> : <>
            <h4><ShieldCheck size={15} /> Safety interlocks (simulated)</h4>
            <div className="info"><span>E-stop</span><b className={il?.estopPressed ? 'bad' : ''}>{yesNo(il?.estopPressed, 'PRESSED', 'Released')}</b></div>
            <div className="info"><span>Ignition</span><b className={il?.ignitionOn === false ? 'bad' : ''}>{yesNo(il?.ignitionOn, 'On', 'Off')}</b></div>
            <div className="info"><span>CAN bus</span><b className={il?.canHealthy === false ? 'bad' : ''}>{yesNo(il?.canHealthy, 'Healthy', 'Not healthy')}</b></div>
          </>}
          <div className="info"><span>Interlock result</span><b className={b.problems.length ? 'bad' : 'okc'}>{b.problems.length ? b.problems.join(', ') : 'All OK'}</b></div>
        </div>
        <div>
          <h4><Plug size={15} /> Hardware connection (real)</h4>
          <div className="info"><span>GIGA link</span><b>{b.realLink.online ? `Online (${b.realLink.transport === 'usb' ? 'USB' : 'Wi-Fi'})` : 'Offline'}</b></div>
          <div className="info"><span>Powered up (Arm)</span><b>{b.realLink.armed ? 'Yes' : 'No'}</b></div>
          {b.realDeck.length === 0 && <div className="info"><span>Deck inverters</span><b>{b.realLink.online ? 'Not reported' : 'No data'}</b></div>}
          {b.realDeck.map(i => (
            <div className="info" key={i.name}><span>{i.name}</span>
              <b>{i.present === false ? 'Not enabled in firmware' : `${i.rpm} rpm · ${i.phase} · ${i.healthy ? (i.fault ? 'fault ' + i.fault + '/L' + i.level : 'OK') : 'no comms'}`}</b></div>
          ))}
          <div className="info"><span>Blade commands</span><b className={b.hwAvailable || hw ? 'okc' : 'bad'}>{b.hwAvailable || hw ? 'Wi-Fi: /blade' : <><Lock size={12} /> Needs Wi-Fi + blade firmware</>}</b></div>
        </div>
      </div>

      <details className="deck-sim" data-testid="sim-tools">
        <summary>{hw ? <><Activity size={15} /> Deck event log</> : <><FlaskConical size={15} /> Simulation test controls</>}</summary>
        {!hw && <>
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
        </>}
        <h4>Deck event log</h4>
        {b.events.length === 0 && <div className="info"><span>No events yet</span><b>—</b></div>}
        <div data-testid="deck-log">{b.events.map((e, i) => <div className="info" key={i}><span>{new Date(e.time).toLocaleTimeString()}</span><b>{e.text}</b></div>)}</div>
        {!hw && <p className="hint cam-left">Simulated target {SIM_TARGET_RPM} rpm. Not a real motor value.</p>}
      </details>
    </section>
  );
}
