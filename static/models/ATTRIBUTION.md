# 3D model attribution

| File | Source | License | Changes |
|---|---|---|---|
| a320.glb, b737.glb, b787.glb, a350.glb, a380.glb | [amvlab/aircraft-models](https://github.com/amvlab/aircraft-models) (`*_nologo.glb`) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Re-oriented (nose +Y, up +Z), rescaled to real length in metres, wheels at z = 0; B737 green fuselage texture repainted white so airline tints show. See `tools/prepare_models.py`. |
| fallback.glb | [CesiumGS Cesium_Air](https://github.com/CesiumGS/cesium/tree/main/Apps/SampleData/models/CesiumAir) | Sample data in the Apache-2.0 CesiumJS repository | Re-oriented and scaled to 37.6 m. Used only if another model fails to load. |
