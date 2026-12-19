// How each aircraft carries itself between polls: attitude, wheels, flaps, spoilers, reversers and nose-wheel
// steering. Ported from Tiny BLR's public/motion.js (notacp/tiny-blr, GPL-2.0-or-later) and adapted to positions
// that arrive every few seconds instead of a timed line: in the air it holds its nose up on the approach, flares
// over the threshold and rotates before lift-off; its wheels come up once it is climbing away and go down again on
// the way in. On the ground the nose wheel turns with the plane, and after touchdown the spoilers stand up and the
// reversers open while it slows.
// This file is a derived work of Tiny BLR, distributed under the same licence (GPL-2.0-or-later).
(function () {
  const D = Math.PI / 180;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const wrap = (d) => ((((d % 360) + 540) % 360) - 180);
  const toward = (v, want, rate, dt) => v + clamp(want - v, -rate * dt, rate * dt);
  const states = new Map();

  /**
   * Advances plane `p` (the tracker's record) shown at `d` (lon, lat, alt, track, pitch = path angle, roll) to
   * `nowS` seconds. `agl` is metres above the field, `L` the aircraft's length in metres. Returns
   * { pitch, roll, gear: 0 up to 1 down, steer: degrees, flaps, spoilers: 0 to 1, reverser: 0 or 1, sinceTouch: s }.
   */
  function step(p, d, agl, nowS, L) {
    let m = states.get(p.icao24);
    const first = !m;
    if (first) m = {t: nowS, pitch: d.pitch || 0, track: d.track, yaw: 0, ground: p.on_ground, touch: -1e9, speed: p.velocity || 0, gain: 0};
    const dt = clamp(nowS - m.t, 0, 0.5);
    m.t = nowS;
    m.seen = nowS;
    states.set(p.icao24, m);
    const blend = (tc) => (first ? 1 : 1 - Math.exp(-dt / tc));
    const speed = p.velocity || 0, climb = p.vertical_rate || 0;
    const arriving = p.category === 'arrival', leaving = p.category === 'departure';
    const flying = !p.on_ground && agl > 1.5;

    // speeding up? (polls are seconds apart, so measured against the last poll's speed)
    if (speed !== m.speed) {
      const span = Math.max(1, (p.t0 || nowS) - (m.speedAt || nowS - 5));
      m.gain = (speed - m.speed) / span;
      m.speed = speed;
      m.speedAt = p.t0 || nowS;
    }
    // touchdown: the moment it is first reported on the ground, or already rolling out when first seen
    if (p.on_ground && (!m.ground || (first && arriving && speed > 30))) m.touch = nowS;
    m.ground = p.on_ground;
    const sinceTouch = nowS - m.touch;

    const track = Number.isFinite(d.track) ? d.track : m.track;
    const turning = first || dt <= 0 || !Number.isFinite(track - m.track) ? 0 : wrap(track - m.track) / dt;
    m.track = track;
    m.yaw += (clamp(turning, -20, 20) - m.yaw) * blend(0.9);

    // pitch: the path angle, nose higher when slow, a flare in the last few metres, rotation on the take-off run
    let nose;
    if (flying) {
      const path = d.pitch || 0;
      nose = clamp(path + 1 + 5 * clamp((95 - speed) / 35, 0, 1) + (agl < 15 && climb < 0 ? 3 : 0), -4, 16);
    } else if (leaving && speed > 58 && m.gain > 0.3) nose = 10 * clamp((speed - 58) / 14, 0, 1);
    else nose = sinceTouch < 4 ? 4 * (1 - sinceTouch / 4) : 0; // the nose wheel comes down after the mains
    m.pitch += (nose - m.pitch) * blend(flying ? 0.9 : speed > 40 ? 1.1 : 0.5);

    // wheels: down on the ground and on the way in, up once it is climbing away; 5 s to travel
    const down = !flying || agl < 25 || (agl < 520 && climb < 1) || (arriving && agl < 700 && climb < 0) ? 1 : 0;
    m.gear = m.gear === undefined ? down : toward(m.gear, down, 1 / 5, dt);

    // flaps: take-off setting from taxi-out to climb, approach to full on the way in, up after the roll-out
    let fl = 0;
    if (flying) {
      if (arriving) fl = agl < 600 ? 1 : agl < 1500 ? 0.6 : agl < 3000 ? 0.25 : 0;
      else if (leaving) fl = agl < 400 ? 0.4 : agl < 1200 ? 0.2 : 0;
    } else if (leaving) fl = speed > 0.5 ? 0.4 : 0;
    else if (arriving && sinceTouch < 60) fl = 1;
    m.flaps = m.flaps === undefined ? fl : toward(m.flaps, fl, 1 / 8, dt);

    // spoilers and reversers right after touchdown while it is still fast
    const braking = p.on_ground && sinceTouch < 25 && speed > 18;
    m.spoilers = m.spoilers === undefined ? (braking ? 1 : 0) : toward(m.spoilers, braking ? 1 : 0, braking ? 1 / 0.8 : 1 / 3, dt);
    const reverser = p.on_ground && sinceTouch > 1 && sinceTouch < 22 && speed > 30 ? 1 : 0;

    // nose wheel: the angle that turns a plane of this wheelbase at this rate (a bicycle), only at taxi speed
    let steer = 0;
    if (p.on_ground && speed > 0.5 && speed < 20) {
      const wb = 0.4 * (L || 38);
      steer = clamp(Math.atan((wb * m.yaw * D) / Math.max(speed, 2)) / D, -65, 65);
    }
    m.steer = (m.steer ?? 0) + (steer - (m.steer ?? 0)) * blend(0.4);

    return {pitch: m.pitch, roll: d.roll || 0, gear: m.gear, steer: m.steer, flaps: m.flaps, spoilers: m.spoilers, reverser, sinceTouch};
  }

  /** Forgets aircraft not stepped for a minute. */
  function sweep(nowS) {
    for (const [k, m] of states) if (nowS - m.seen > 60) states.delete(k);
  }

  window.Motion = {step, sweep};
})();
