# SmartMow: Camera Switching and Blade (Cutting Deck) Control

This covers the camera-switching feature and the Cutting Deck Control panel. The panel starts in **Simulation mode** after every page load. **Hardware (Wi-Fi) mode** runs the real deck motors over Wi-Fi, the same way the wheels are driven, through the GIGA's web firmware (`/blade` endpoint, dana-mower-firmware branch `website-wifi-blades`).

---

## 1. Start the website

```bash
cd ~/smartmow-website
npm install        # first time only
npm run dev        # http://localhost:5173
npm test           # blade-control logic tests (node --test)
npm run build      # production build into dist/
```

The camera also works on the deployed HTTPS site (https://smartmow-website.vercel.app/), because browsers allow cameras on `https://` and `http://localhost`. Mower control over the `/mower` proxy works only with `npm run dev` / `npm run preview`.

Use **Chrome or Edge** for everything. USB mower control (Web Serial) needs them. The camera also works in Safari and Firefox.

## 2. Connect the Logitech webcam

1. Plug the Logitech HD 1080p webcam into a USB port on the computer (on a USB-C-only Mac, use an adapter).
2. Close other apps that might be using it: Zoom, Teams, FaceTime, Photo Booth, Logi Tune, or the Windows Camera app. **Windows lets only one app use a webcam at a time.**
3. Leave the SmartMow tab open. The site detects the new camera automatically and shows *"New camera detected: … Press Switch camera to use it."*

## 3. Grant camera permission

The first time you press **Start camera** or **Switch camera**, the browser asks for permission. Click **Allow**.

If you blocked it by mistake:
- **Browser:** click the camera icon at the right of the address bar, choose *Allow*, and reload.
- **macOS:** System Settings → Privacy & Security → Camera → turn on your browser, then quit and reopen the browser.
- **Windows:** Settings → Privacy & security → Camera → turn on *Camera access* and *Let desktop apps access your camera*.

Browsers hide camera names until permission is granted, so the list says "Camera names appear after permission is granted" until then.

## 4. Switch cameras

The camera bar appears under the video on both the **Remote Control** and **Live Camera** pages.

- **Switch camera** moves to the next camera. With the built-in camera and the Logitech webcam, it toggles between the two. If the camera is off, it asks for permission first and then switches.
- A **camera dropdown** appears when more than two cameras are found (for example, an iPhone Continuity Camera or OBS). The Live Camera page also keeps its full camera list under *Detection settings*.
- The bar shows the **actual camera name** and a tag (Logitech USB / Built-in / External USB / iPhone / Virtual), the **resolution**, the **frame rate the camera reports**, and the **measured frame rate**.
- **720p / 1080p** selects the requested resolution. The camera may deliver less, and the displayed value is what it actually delivers.
- The site remembers your last explicit choice. If that camera is unplugged at the next start, the site uses the default camera **and says so**. It never silently substitutes one camera for another.
- If the active camera is unplugged, the video stops with a message naming that camera. The site does **not** switch on its own.

How the Logitech webcam is identified: labels containing "Logitech"/"Logi", the Logitech USB vendor ID `046d` (macOS Chrome reports e.g. `HD Pro Webcam C920 (046d:082d)`), or common model names (C920, C270, Brio…).

## 5. Test the camera controls (by hand)

| # | Step | Expected |
|---|------|----------|
| 1 | Logitech unplugged. Remote Control → **Switch camera** | Built-in camera opens; notice "Only one camera found" |
| 2 | Plug in the Logitech webcam | "New camera detected: …" appears within ~1 s |
| 3 | **Switch camera** | Logitech feed shows; name tagged *Logitech USB*; built-in camera light turns **off** |
| 4 | **Switch camera** again | Back to built-in; Logitech light off |
| 5 | Fullscreen button (bottom right of the video) | Video fills the screen; Esc exits |
| 6 | With Logitech active, unplug it | Video stops with "… was disconnected"; it does **not** jump to the built-in camera |
| 7 | Reload the page, press **Start camera** (Logitech still unplugged) | Built-in opens with "Preferred camera … is not connected. Showing … instead." |
| 8 | Plug Logitech back in, reload, **Start camera** | Logitech opens (preference remembered) |
| 9 | **Stop camera** | Camera light turns off |

## 6. Test blade controls in simulation mode

Go to **Remote Control → Cutting Deck Control**. The purple **SIMULATION MODE** badge and notice are always shown.

1. The state starts at **DISABLED**, and **Start Blades** is greyed out.
2. Tick **Enable blade controls (simulation)** → **READY**.
3. **Start Blades** opens a confirmation dialog → **Confirm simulated start** → **STARTING**. The deck motors go through PWM_REQ, then ramp up. The status changes to **RUNNING** only when both simulated motors report RUN at ≥ 90 % of the target rpm.
4. **Stop Blades** → **STOPPING** → **STOPPED**.
5. Open **Simulation test controls** to inject problems:
   - *Fault motor 1 / 2*: **FAULT**, both motors stop, and the controls disable themselves.
   - *Press E-stop / Ignition off / Break CAN*: the blades stop and Start is blocked.
   - *Disconnect hardware*: **HARDWARE DISCONNECTED**.
   - *Lose comms*: **STATUS UNKNOWN** after 2.5 s. The simulated firmware stops the blades on its own (keep-alive timeout). After *Restore comms*, the blades stay stopped and the controls must be re-enabled.
6. Reload the page while RUNNING: it comes back **DISABLED** with the motors stopped.

The *Deck event log* records every transition.

Automated checks: `npm test` runs 13 logic tests. A 68-check browser run (real Chrome with fake cameras) was also done during development.

## 6b. Run the REAL blades and drive at the same time (Wi-Fi)

**Before you start:** blades removed for the first tests, mower off the ground, everyone clear of the deck, and one person at the **physical E-stop**. The Wi-Fi firmware does **not** read the E-stop or ignition inputs; the physical E-stop must cut inverter power by itself.

1. The GIGA must run the **web firmware with blade support** (PlatformIO env `giga_r1_m7_web`, branch `website-wifi-blades`). It joins the phone hotspot set in `web_secrets.h` (currently "Shaan") and prints its IP on the serial monitor.
2. Turn on the phone hotspot and join it from the Mac as well. Start the website with `npm run dev` (if the GIGA's IP is not 172.20.10.13: `MOWER_URL=http://<ip> npm run dev`).
3. Remote Control → Connection: select **Wi-Fi (web firmware)**. The status should show Online, CAN healthy, and all four inverters OK.
4. Press **Arm controls** (`/arm`).
5. Cutting Deck Control → **Hardware (Wi-Fi)** → confirm → tick **Enable blade controls** → **Start Blades** → confirm. This sends one `/blade?on=1`, then a `/blade?keep=1` keep-alive every 300 ms. The status reads STARTING, then RUNNING once both deck inverters report RUN near 200 rpm.
6. Drive with the arrows while the blades run. Releasing an arrow and the centre square send `/stop`, which stops **only the wheels**.
7. **Stop Blades** sends `/blade?on=0`. **Stop / Disarm** sends `/disarm` (wheels **and** blades).

Fail-safes: if keep-alives stop for 1.5 s (Wi-Fi drop, browser closed, laptop asleep), the **firmware** switches the blades off, and they are never restarted automatically (a keep-alive can't start them). The website also sends `/blade?on=0` when the window loses focus, the tab is hidden, or you leave the Remote Control page. A reload always comes back in Simulation mode with nothing sent. A start that isn't confirmed by feedback within 15 s sends `/blade?on=0`, and it is never retried. CAN loss while armed disarms everything (existing behaviour).

## 7. Verified existing Arduino interfaces

Updated 2026-12-11 for the team's `main` commit `a025cc6` ("Full electrification"), plus branch `website-wifi-blades`, which only adds `/blade` to `web_control.cpp` / `web_config.h`.

**Inverter map** (`firmware/arduino/src/tm4_config.h`), CAN 250 kbit/s:

| Inverter | Role | Slave ID | RPDO IDs | TPDO1/3/4 | `present` | Direction |
|---|---|---|---|---|---|---|
| INV1 deck | DECK (blade) | 2 | 0x201/0x301/0x401/0x501 (fixed in a025cc6) | 0x182/0x382/0x482 | true | +1 |
| INV2 deck | DECK (blade) | 3 | 0x203…0x503 | 0x183/0x383/0x483 | true | +1 |
| INV3 drive L | DRIVE_LEFT | 4 | 0x204…0x504 | 0x184/0x384/0x484 | true | −1 |
| INV4 drive R | DRIVE_RIGHT | 5 | 0x205…0x505 | 0x185/0x385/0x485 | true | +1 |

`TM4_DECK_RPM = 200`. INV2 must be present because the contactor KM1 is wired through it.

**Deck motor control by firmware environment:**

| Env | Deck behaviour |
|---|---|
| `giga_r1_m7` (full controller, `main.cpp` + `hal_arduino.cpp`) | Deck runs only in MANUAL state **and** the physical deck switch (D4) is on: `inv.request(enable && deckOn, TM4_DECK_RPM)`. Drive can only be *entered* with the deck switch off. |
| `giga_r1_m7_web` (`web_control.cpp`) | On `main`: deck **always off**. On `website-wifi-blades`: deck runs at `TM4_DECK_RPM` only while armed, after `/blade?on=1`, and while `/blade?keep=1` arrives within 1.5 s. `/disarm` and CAN loss stop it. |
| `giga_r1_m7_can_bench` (`bench_can_test.cpp`) | Serial monitor: `b` = deck ON at `TM4_DECK_RPM`, `B` = deck OFF, `x` = everything off. **No E-stop/ignition input and no dead-man.** Not used by the website for blades. |

**HTTP API** (web env only, all GET, no authentication): `/status`, `/arm`, `/drive?l=&r=`, `/stop`, `/disarm`, and on `website-wifi-blades` also `/blade?on=1|0`, `/blade?keep=1`. `/status` then adds `deckOn`, `deckRpm`, `deckTimeoutMs`.

**Deck telemetry that already exists** (read-only): `/status` lists every inverter with `role:"deck"`, `present`, `healthy`, `phase`, `rpm`, `fault`, `level`, `dc`. The bench firmware's serial report prints the same fields for present inverters. The panel's *Hardware connection (real, read-only)* section shows these rows when the website is connected.

**Safety mechanisms that already exist:**
- *Full controller* (`common/src/safety.cpp`): E-stop pressed, ignition off, or CAN lost after it was healthy **latches a FAULT**. Clearing it needs ignition off → on, with E-stop released, healthy CAN, neutral handles, and the deck switch off. In FAULT, `hal_forceMotorsOff()` runs. Power Ready is requested only with ignition on and E-stop released.
- *Web env*: a 500 ms dead-man timeout on `/drive`, and losing CAN health while armed disarms. It **ignores the ignition, E-stop and deck switch inputs**, so the physical E-stop must cut inverter power.
- *Bench env*: no dead-man timeout.
- *Inverters*: fault if RPDOs are missing for 100 ms, and Fault 74 if SYNC is lost.

## 8. Remaining firmware work (for team and advisor review)

Blade control now works over Wi-Fi with a firmware keep-alive. Still open:

1. **Which env.** The full controller has the interlocks but no HTTP. The web env has HTTP but ignores ignition, E-stop and the deck switch. A remote deck command must not go into an env that bypasses those inputs.
2. **Command interface** (proposal only, not implemented): for example `/deck/start`, `/deck/stop`, and a deck block in `/status`. Start must be refused unless ignition is on, the E-stop is released, CAN is healthy, there are no deck faults, both deck inverters are present, and (if the team requires it) the physical deck switch is on.
3. **Keep-alive.** The blades must stop if the website stops sending, as `/drive` does (the simulation uses 1.5 s; the real value is the team's decision).
4. **Authentication.** The current API is open to anyone on the Wi-Fi. Blade commands need authentication.
5. **Feedback.** Report per-deck-motor phase, actual rpm, fault code and level, plus the interlock inputs, so the UI can show RUNNING only from feedback.
6. **Fault handling.** A fault on either deck inverter stops both, and recovery needs an explicit operator action.
7. **INV1.** Configure and bench-test INV1 in SmartView, then set `present=true`.
8. Confirm deck direction, rpm, ramp and torque limits with the team (`TM4_DECK_RPM`, `TM4_TORQUE_LIMIT_PCT`). The frontend does not choose these values.

**Frontend:** `createHardwareTransport()` in `src/bladeControl.js` calls `bladeOn`/`bladeOff` from `src/useMower.js`, which also sends the keep-alives. `HARDWARE_BLADE_CONTROL_ENABLED = false` removes Hardware mode entirely.

## 9. Required safety interlocks (hardware, independent of the website)

- A physical E-stop that removes inverter power or enable in hardware, not through software.
- Firmware-enforced interlocks (ignition, E-stop input, CAN health, deck faults) that the website cannot override.
- A fail-safe stop when communication is lost (keep-alive timeout), and no automatic restart after recovery.
- Authenticated control.
- Running status taken only from verified inverter feedback.
- **A browser button is not an emergency stop.** The camera view does not establish that the area is safe.

## 10. What teammates must complete before hardware testing

- [ ] Agree on which env carries remote deck control and review the interface (section 8) with the advisor.
- [ ] Implement it in firmware on a separate branch, with code review.
- [x] Configure and bench-test INV1 (done by the team in a025cc6).
- [ ] Review and merge `website-wifi-blades` (adds `/blade` to the web firmware) into the team firmware.
- [ ] Verify the E-stop, ignition and deck-switch input circuits (`pins.h` says "after bench test").
- [ ] Add authentication to the HTTP API.
- [ ] Wire the frontend hardware transport to the approved interface.

## 11. Supervised hardware acceptance-test checklist

Run this with the team present and the advisor's approval, in a clear test area, with the **cutting blades removed** for the initial motor tests and a person at the physical E-stop.

- [ ] Blades removed; deck motors unloaded; area clear; E-stop within reach and tested first.
- [ ] Page load and refresh never start the motors.
- [ ] Start is refused when each interlock is open in turn (E-stop, ignition off, CAN disconnected, deck fault).
- [ ] Start → both deck motors reach the target rpm; the UI shows RUNNING only after the inverters report it.
- [ ] Stop → both motors stop; the UI shows STOPPED only after rpm reaches 0.
- [ ] The physical E-stop stops both motors immediately, whatever the website shows.
- [ ] Wi-Fi off, USB unplugged, or browser closed while running → the motors stop within the keep-alive time and do not restart on reconnect.
- [ ] An injected or real inverter fault on either deck motor stops both and shows FAULT.
- [ ] Repeated Start clicks send only one command; there are no automatic retries.
- [ ] Traction drive still works and is unaffected by deck commands.
- [ ] Record the results, firmware commit and inverter parameter files. Fit the blades only after the team and advisor sign off on a separate test.

## 12. Known limitations

- The website's Hardware mode was tested only against a fake GIGA web server that follows the new firmware rules. The firmware compiles but has **not yet run on the GIGA**, and **no test of real blades driven from the website has been done yet.**
- The Wi-Fi firmware ignores the E-stop/ignition inputs, and its HTTP API has no authentication: anyone on the hotspot can send commands.
- Simulation values (200 rpm target, ramp rates, fault codes 9001/9002, 1.5 s keep-alive) are illustrative and **not** real motor parameters.
- The simulation resets when you leave the Remote Control page or reload. In Hardware mode, leaving the Remote Control page sends `/blade?on=0`.
- Camera feeds come from the computer running the browser. Remote (on-mower) MJPEG streaming is not implemented.
- Safari may change camera IDs between sessions. The site falls back to matching by camera name.
- Windows: a webcam that is open in another app or tab cannot be opened (the site shows "Camera is busy").
- Camera names, and therefore the Logitech tag, appear only after camera permission is granted.
