import {useEffect, useState} from 'react';
import useMower from './useMower.js';
import useBenchSerial from './useBenchSerial.js';

// Chooses how the website talks to the GIGA:
//  'usb'  - USB cable + the team's bench firmware (giga_r1_m7_can_bench).
//           Drives both wheels forward/reverse even if a deck inverter is faulted.
//  'wifi' - Wi-Fi + the web-control firmware (giga_r1_m7_web), via useMower().
// Both hooks always run (React rules); only the selected one is returned.
const LINK_KEY = 'smartmow.link.v1';

export default function useMowerLink(speedPct) {
  const [link, setLinkState] = useState(() => {
    try { return localStorage.getItem(LINK_KEY) || 'usb' } catch { return 'usb' }
  });
  const wifi = useMower(speedPct);
  const usb = useBenchSerial(speedPct);

  const setLink = (l) => {
    if (l === link) return;
    (link === 'usb' ? usb : wifi).release();   // never leave a wheel running
    setLinkState(l);
    try { localStorage.setItem(LINK_KEY, l) } catch {}
  };

  // USB: reopen a GIGA this site was already allowed to use.
  useEffect(() => { if (link === 'usb') usb.autoConnect() }, [link]);

  const m = link === 'usb' ? usb : {...wifi, transport: 'wifi', canTurn: true, deadman: true, minRpm: 0};
  return {...m, link, setLink};
}
