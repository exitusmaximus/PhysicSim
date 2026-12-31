# How it works and why

Lengths are in base grid cells and times in base steps unless noted. "Wind" is the inlet speed.

## Files

| File | Role |
|---|---|
| `src/stl_parser.blood` | Reads STL files, builds the presets and sizes the box around the part |
| `src/voxelizer.blood` | Turns the mesh into cells, finds openings, stores wall directions |
| `src/lbm_field.blood` | Flow state, viscosity limits and the wall law |
| `src/lbm_cpu.blood` | CPU reference solver (uniform grid only), used by the tests |
| `src/wgsl_emit.blood` | All WebGPU shaders: solver, refinement, particles and views |
| `src/main.blood` | WebAssembly exports and the native command line |
| `src/effects.blood`, `src/verifier.blood` | Effect interfaces and field checks |
| `web/index.html`, `web/host.js` | The page, the geometry worker and the frame loop |

**The page takes its shaders from `dist/flow_sim.wasm`.** Editing `dist/wgsl/*.wgsl` changes nothing. Rebuild the WebAssembly after every shader change.

**A physics rule exists twice**, in `wgsl_emit.blood` and `lbm_cpu.blood`. Change both.

## Cell flags

| Bits | Meaning |
|---|---|
| 0–2 | 0 fluid, 1 solid, 2 inlet, 3 outlet, 4 open face |
| 3–10 | which of the eight half-size children contain air |
| 11 | near a wall |
| 12–29 | direction of the real STL surface, three times six bits |
| 30 | sheltered: inside a duct or cavity |

Solid cells carry direction bits too, so compare the type with `& 7u`.

## Solver rules

### Open faces (`open_air`)

The box ends the simulation, not the air. Air at a face is split into the wave going out, taken from inside, and the one coming in, which drifts towards the undisturbed outside. The upstream face settles at the wind speed and the others at the outside pressure.

The drift rate is `1 / longest axis`. It was tuned on a wing tilted by 28°, against a much larger box with the same cell size:

| Rate × longest axis | Pressure swing ahead of the wing | In the wake |
|---|---|---|
| 0.3 | 0.0147 | 0.187 |
| **1** | **0.0015** | **0.032** |
| 3 | 0.0016 | 0.069 |
| 10 | 0.0128 | 0.123 |
| Larger box | 0.0017 | 0.011 |

Values are RMS pressure coefficients. Too soft lets the box pressure wander and shake the wake; too stiff echoes. The large-box run covered a somewhat different time window.

The test `a pressure wave leaves through the faces` covers a short pulse only. It passed while slow swings still echoed, so check slow swings separately.

### Calming layer (`calm`)

The outer eighth next to open faces has extra viscosity, up to 0.3 in `tau`. Without it, vortices crossing a face turn into false pressure.

### Ripple limit (`collide`)

`tau` never drops below about `0.5 + 0.8 u²`, with `u` the local speed.

With thin, fast air, ripples about three cells long grow by themselves and drift with the wind. They looked like stripes ahead of the part. At wind 0.100 with refinement off and a tall box they reached 25% of the wind; at 0.050 they did not appear. Their period (37–40 steps) did not depend on the box height.

A linear stability analysis of this collision gives a limit of `tau − 0.5 ≈ 0.75 u²` for flow along a grid axis, and about 0.4–0.5 for diagonal flow. The factor 0.8 adds a small margin. The test `ripples of the grid die out` fails without the limit.

The price is thicker air at high inlet speed. Below about 0.06 the fixed floor `tau = 0.503` decides instead, so wakes are sharpest near 0.06.

### High inlet speed

Sound travels at 0.577 cells per step. A cube gave these drag values early in the run (987 steps), so read them as a comparison only:

| Inlet speed | 0.06 | 0.10 | 0.15 | 0.20 | 0.25 | 0.30 | 0.40 | 0.50 |
|---|---|---|---|---|---|---|---|---|
| Drag | 0.90 | 0.95 | 0.88 | 0.97 | 1.07 | 1.17 | 1.27 | 1.29 |

The stability analysis finds growing ripples somewhere between 0.40 and 0.45, whatever the viscosity. At 0.5 some cells hit the density limits (0.5 and 1.5). Local speed is capped at 0.55 along each axis.

### Walls (`slide`)

Air slides along the real STL surface with the friction of the Werner-Wengle wall law at the chosen Reynolds number. If the grid resolves the slow layer, air sticks instead.

- The factor 0.8 is deliberate: with full sliding, a sphere had no wake.
- In sheltered cells the wall conserves air exactly. An earlier version lost 45% of the air in a pipe bend.
- On outer surfaces a few percent of the faced air can leak.
- A cell that is mostly wall can hold a small pocket of air in the refined grid. It must carry the "inside" mark when its surface faces air inside a duct. Without it, pockets along a pipe bend used the outdoor rule and reached six times the inlet speed. Internal mode marks every wall, so check Sealed inlet with refinement on.
- The floor `tau = 0.503` prevents pressure stripes along stepped walls.

### Refinement

Blocks of 4³ base cells become 8³ fine cells, up to 1024 blocks, chosen again every 24 steps. The CPU solver does not have this, so the tests do not cover it.

## Views

- **Deflection** is the speed across the flow axis. It is hidden below about 2% of the wind (4% of the full-color speed in external flow).
- **Vortices** uses the Q criterion, so shear along walls does not count.
- Trails gather where speed or pressure changes, where pressure has built up (pressure view), or where air is deflected (deflection view).

## Mistakes not to repeat

- Do not filter or correlate a pattern before checking that it is air. Vary the box size, wind speed and refinement first: a real wake follows the part and the wind speed.
- Do not trust a new test until it fails without the fix. The first ripple tests passed either way, because the faces had not been set moving and the limit was too loose.
- The pressure at a box face is not a sound test of openness; compare with a much larger box.

## Known limits

- Treat results as qualitative. Away from walls the air behaves like a Reynolds number from a few hundred to a few thousand, whatever is set; the panel shows the value.
- Stall angles and drag are estimates.
- Automated checks ran in Chromium. The page is used in Firefox but has no automated check there.
- Nothing in the page measures forces or frequencies yet.
