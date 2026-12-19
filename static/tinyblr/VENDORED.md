Vendored from https://github.com/notacp/tiny-blr at commit dee2e84 (GPL-2.0-or-later, see LICENSE and NOTICE).
Updated 2026-12-19 from bc5d670: brings the real liveries (doors, windows, cockpit glazing, titles, fin art per
airline), thrust reversers, moving wing panels, light positions and the turnaround vehicles.

Copied unmodified from the upstream public/ folder: aircraft3d.js, shared/ (types, airframes, landmarks, laws,
footprint, geo, cards, layout, line, measure, net, skips, visit, gestures, bus-station), models/vehicles.json,
vendor/three.min.js and vendor/three.LICENSE.txt (three.js r187, MIT). Only aircraft3d.js and the shared files it
imports (types, airframes, landmarks, laws, footprint, geo) plus cards.js are loaded here; the rest ship so the
shared folder matches upstream.
NOTICE's paths (public/...) refer to the upstream layout; here public/ is static/tinyblr/.

Used by ../tinymodels.js (glTF for deck.gl) and ../fleet3d.js (three.js toon layer).
Rendering ideas in ../fleet3d.js (toon tones, ink outline, scene grade, night tint) follow upstream public/models.js
and docs/BLEND.md; that file is GPL-2.0-or-later as a derived work.
