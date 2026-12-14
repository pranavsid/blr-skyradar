# 3D model attribution

| File | Source model | License | Changes |
|---|---|---|---|
| a320.glb, a321.glb, b737.glb (from b738), b787.glb (from b788), a330.glb (from a333), a350.glb (from a359), b777.glb (from b773), a380.glb, atr.glb (from atr42), bizjet.glb (from citation) | [Flightradar24/fr24-3d-models](https://github.com/Flightradar24/fr24-3d-models) | [GPL-2.0](https://github.com/Flightradar24/fr24-3d-models/blob/master/LICENSE) | Converted glTF 1.0 to 2.0, saturated livery pixels repainted light grey so airline tints show, textures capped at 1024 px, re-oriented (nose +Y, up +Z), rescaled to real length in metres, wheels at z = 0, optimised with gltf-transform. `atr.glb` is stretched to ATR 72 length and span. See `tools/prepare_models.py`. Then split into livery zones (triangles re-ordered, one primitive and material per zone) by `tools/paint_zones.py`. |
| fallback.glb | [CesiumGS Cesium_Air](https://github.com/CesiumGS/cesium/tree/main/Apps/SampleData/models/CesiumAir) | Sample data in the Apache-2.0 CesiumJS repository | Re-oriented and scaled to 37.6 m. Used only if another model fails to load. |

The Flightradar24 models are GPL-2.0. The modified files stay under GPL-2.0, and
`tools/prepare_models.py` and `tools/paint_zones.py` are the source for the modifications. Keep this file and the map
attribution if you redistribute them.
