/* Airline liveries for the zoned aircraft models (tools/paint_zones.py).
 *
 * Each model's paintable parts are split into five zones: body, belly, tail, engine, winglet.
 * A livery gives a colour per zone; anything missing falls back to the defaults below. These are
 * simplified "diorama" liveries (main colours only, no logos or cheatlines), picked from public
 * photos of each carrier's current scheme.
 */
window.Liveries = (() => {
  'use strict';

  const WHITE = '#f4f5f7';
  const DEFAULT = {body: WHITE, belly: null, tail: '#94a3b8', engine: '#dfe2e6', winglet: null};

  // ICAO airline code -> zone colours. belly and winglet default to body and tail.
  const TABLE = {
    IGO: {tail: '#1a1f8c', engine: '#1a1f8c'},                        // IndiGo
    AIC: {tail: '#b3122e', engine: '#7a1131', winglet: '#c9a227'},     // Air India (2023 scheme)
    AKJ: {tail: '#ff6a13', engine: '#ff6a13'},                        // Akasa Air
    AXB: {tail: '#f15a22', engine: '#f15a22'},                        // Air India Express
    IAD: {tail: '#f15a22', engine: '#f15a22'},
    SEJ: {tail: '#e2231a', engine: WHITE},                            // SpiceJet
    VTI: {tail: '#5c2161', engine: '#5c2161'},                        // Vistara
    UAE: {tail: '#d71921', engine: WHITE, winglet: '#d71921'},         // Emirates
    DLH: {tail: '#0a1d4d', engine: '#0a1d4d'},                        // Lufthansa
    QTR: {body: '#e9e9eb', tail: '#5c0632', engine: '#c9c9cc'},       // Qatar Airways
    SIA: {tail: '#0b2a6f', engine: WHITE, winglet: '#f2a900'},         // Singapore Airlines
    ETD: {body: '#efebe3', tail: '#b28a3b', engine: '#efebe3'},       // Etihad
    BAW: {belly: '#1c2a5a', tail: '#1c2a5a', engine: '#c9ccd3'},      // British Airways
    AFR: {tail: '#002157', engine: WHITE},                            // Air France
    KLM: {body: '#00a1de', belly: WHITE, tail: '#00a1de', engine: '#00a1de'},
    THA: {tail: '#5b2c86', engine: WHITE, winglet: '#d4a017'},         // Thai
    MAS: {tail: '#00338d', engine: WHITE, winglet: '#cc0000'},         // Malaysia
    ALK: {tail: '#1f3f8f', engine: WHITE},                            // SriLankan
    FDB: {belly: '#0b3b7a', tail: '#f26522', engine: '#0b3b7a'},      // flydubai
    OMA: {tail: '#0c7b78', engine: WHITE},                            // Oman Air
    LLR: {tail: '#c8102e', engine: WHITE},                            // Alliance Air
    QFA: {tail: '#e40000', engine: WHITE},                            // Qantas
    CPA: {tail: '#006564', engine: '#c9ccd3'},                        // Cathay Pacific
    BDA: {tail: '#1e3a8a', engine: '#1e3a8a'},                        // Blue Dart
  };

  const ZONES = ['body', 'belly', 'tail', 'engine', 'winglet'];

  function resolve(l) {
    const body = l.body || DEFAULT.body;
    const tail = l.tail || DEFAULT.tail;
    return {body, belly: l.belly || body, tail, engine: l.engine || DEFAULT.engine, winglet: l.winglet || tail};
  }

  /** {key, colors}: a known carrier's livery, else a white jet with the backend's airline colour on the fin. */
  function forPlane(p) {
    const code = p.airline_code || '';
    if (TABLE[code]) return {key: code, colors: resolve(TABLE[code])};
    const tail = /^#[0-9a-f]{6}$/i.test(p.color || '') ? p.color.toLowerCase() : DEFAULT.tail;
    return {key: `c${tail.slice(1)}`, colors: resolve({tail})};
  }

  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  /** '#rrggbb' -> linear-light RGBA, which is what glTF baseColorFactor expects. */
  function linear(hex) {
    const h = hex.replace('#', '');
    return [0, 2, 4].map((i) => lin(parseInt(h.slice(i, i + 2), 16))).concat(1);
  }

  /** Copy of a loaders.gl glTF whose zone materials ("name#zone") carry the livery colours. */
  function paint(gltf, colors) {
    const json = JSON.parse(JSON.stringify(gltf.json));
    for (const m of json.materials || []) {
      const zone = (m.name || '').split('#')[1];
      if (!ZONES.includes(zone)) continue;
      m.pbrMetallicRoughness = {...(m.pbrMetallicRoughness || {}), baseColorFactor: linear(colors[zone])};
    }
    return {...gltf, json};
  }

  return {TABLE, ZONES, forPlane, paint};
})();
