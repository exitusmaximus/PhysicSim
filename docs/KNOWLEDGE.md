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
| `web/index.html`, `web/host.js` | The page, the geometry worker, the frame loop, the sequencer and the port readings |
| `tests/` | Blood tests for geometry, solver and shaders; `sequencer.mjs` for the pulse shapes |
| `CHANGELOG.md` | Version history. Add an entry and a git tag `vX.Y.Z` with each version |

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

In inlet cells bits 12–15 hold the inlet's number instead, set by `upload` in `host.js`.

Solid cells carry direction bits too, so compare the type with `& 7u`.

## Solver rules

### Open faces (`open_air`)

The box ends the simulation, not the air. Air at a face is split into the wave going out, taken from inside, and the one coming in, which drifts towards the undisturbed outside. The upstream face settles at the wind speed and the others at the outside pressure. Wind the other way has a negative `wind` in the solver; the part, the camera and the sections stay where they are. The voxelizer always puts the open inlet at the start of the axis, so `upload` in `host.js` moves it to the end.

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
- Coarse walls need the surface direction too (`sim_copy_cell_type`). Until 0.14.1 they went without, so air stuck to them. Area of slow air (under 70% of the wind) half a length behind the cylinder at 128 km/h, over the frontal area: 1.05 with 160 cells and fine walls, 1.08 with 96 and fine walls, 0.89 with coarse walls at either size, 1.42 with the old coarse walls.
- The view cannot change the flow: with and without turning the camera, air and trails are identical bit for bit at the same step. Only the number of steps per second changes, by about 6%.
- The floor `tau = 0.503` prevents pressure stripes along stepped walls.

### Refinement

Blocks of 4³ base cells become 8³ fine cells, up to 1024 blocks, chosen again every 24 steps. The CPU solver does not have this, so the tests do not cover it.

### Inlets and pulses

`signal` in `host.js` gives each inlet's strength, and `drive` writes it to the shader once per frame (3 steps). An inlet cell copies the density of the air beside it and holds its mass flow (`driven` 1), or in push and pull its speed (`driven` 2). Holding the speed of a strong pulse instead feeds in more air the more it is squeezed, and the pressure ran into its limit. Either way, at zero speed it reflects sound like a shut valve. The CPU solver only knows one steady inlet direction.

A step lasts `0.57735 × cell size / speed of sound`. This fixes real time, so real speeds follow from the inlet speed: 0.1 is 17% of the speed of sound.

Checks with one pulse into air at rest, 20 °C, measured from the zero crossings of the pressure at the inlet (default refinement):

| Part | Cell | Measured | Calculated |
|---|---|---|---|
| Pipe, 400 mm long, 48 mm bore, open at one end | 8.3 mm | 195 Hz | 203–207 Hz |
| Same | 5 mm | 199 Hz | 205–207 Hz |
| Box of 7.3 L with a port 55 mm wide, 110 mm long | 6.3 mm | 72 Hz | about 79 Hz |

Without refinement the pipe rang about 14% slow and died out faster (measured before coarse walls got their wall friction in 0.14.2). The calculated values include the usual end corrections, which are estimates for the box.

Each inlet's speed is trimmed, by −20% to +60%, for the way the grid rounds its opening: identical pipes six cells wide otherwise got up to 12% different air, and thin walls, which are thickened to 1.44 cells, take a third of a narrow bore. Port areas come from the mesh itself (`measure_hole`), not from cells. On such pipes the outflow reads about 7% below the inflow.

Outlets are metered two cells inside the mouth: air flowing back in reaches the mouth from all sides, so a meter there misses part of it.

For engines `setPulseSpeed` sets the peak speed so that a pulse carries one cylinder of gas, up to 0.36 cells per step at the inlet cells, 0.25 for a speaker (`maxDrive`). At 0.42 a valve pulse at full volume took the density to its limit of 2. Valve pulses, since 0.12.0, start with a burst (`signal`, last argument), and `VALVE` is their mean over their peak. The 4-into-1 exhaust with 250 cm³ cylinders at 500 °C, smooth half-turn pulses as in 0.11.0:

| Engine speed | Peak inlet speed | Outflow over a cycle, cells/step | Highest pressure at an inlet, lattice units |
|---|---|---|---|
| 3000 rpm | 85 m/s | −0.015 to 0.079: stops and reverses between pulses | 0.05 |
| 9000 rpm | 255 m/s | 0.014 to 0.154: pulses overlap, never stops | 0.33 |

The 3000 rpm row was measured before the inlets held mass flow, which matters little at that pressure. At 9000 rpm, after two cycles, the outflow was 8% below the inflow.

Speed of play: one time step is about 7 µs of real time on this part, and the test Mac does about 170 steps a second with fine walls, so 6000 rpm runs 850 to 1200 times slower than real. Without them it reached 360 times. `keepPace` adds steps per frame while the picture stays smooth. With coarse walls the outlet reads about 17% below the inlets.

### Parts made of several bodies

The 4-into-1 exhaust (`parts/`, 31 overlapping bodies, bores about 39 mm, walls about 2 mm) failed in 0.9.0 because the default box left it 12 mm cells. The bores closed on the grid and the page fell back to external flow. `fit` in the worker now picks the box and grid, on every rebuild. At 128 cells (6.9 mm) the outflow is within 1% of the inflow.

A gap between two bodies leaks if a layer of cell centers lands in it, so it depends on the grid. `seal_thin_walls` closes gaps up to a quarter of a cell.

## Views

- **Deflection** is the speed across the flow axis. It is hidden below about 2% of the wind (4% of the full-color speed in external flow).
- **Vortices** uses the Q criterion, so shear along walls does not count.
- **Turbulence** is the size of the curl. The code still calls it vorticity. Steady shear along walls counts too.
- **Source** colors only the trails; volume and sections show speed. A trail carries its inlet's number in `w`, as brightness + 2 × number. The colors are in `SOURCE` (particle shader) and `sources` (`host.js`); change both.
- Trails gather where speed or pressure changes, where pressure has built up (pressure view), or where air is deflected (deflection view).

## Mistakes not to repeat

- Do not filter or correlate a pattern before checking that it is air. Vary the box size, wind speed and refinement first: a real wake follows the part and the wind speed.
- Do not trust a new test until it fails without the fix. The first ripple tests passed either way, because the faces had not been set moving and the limit was too loose.
- The pressure at a box face is not a sound test of openness; compare with a much larger box.

## Known limits

- Treat results as qualitative. Away from walls the air behaves like a Reynolds number from a few hundred to a few thousand, whatever is set; the panel shows the value.
- Stall angles and drag are estimates.
- Pulses are smooth and weak next to a real exhaust valve, whose first burst is close to a shock wave. The gas has one temperature. Only the front of a speaker cone moves air.
- Several inlets, pulses and port readings run on the GPU only. The Blood tests cover their geometry, not their flow.
- Automated checks ran in Chromium. The page is used in Firefox but has no automated check there.
- Nothing in the page measures forces or finds frequencies by itself yet. The port readings show curves only.

## Speed

Measured on an Apple M5 with the 4-into-1 exhaust (97 × 78 × 128 cells, 740 fine blocks), 2026-12-31. Memory traffic limits the solver, not arithmetic:

| Change | Main pass |
|---|---|
| Before | 2.4 ms |
| Collision unrolled by hand | 2.4 ms |
| Cells visited in rows instead of 4 × 4 × 4 groups | 2.0 ms |
| Half precision | 1.2 ms |
| Half precision, in rows | 1.3 ms |

- The solver stores each population as its difference from air at rest, times 64, in `f16` (`load` and `store`). `host.js` swaps the `Stored` alias when the browser has `shader-f16`, else it stays `f32`. After 3600 steps the outflow of the exhaust differs by 0.1% between the two, the total energy by 0.4%; after 3000 steps it differs by 0.2% around the sphere and by 0.7% around a wing tilted by 25°, whose wake swings.
- A test that loads a file must check the part name on the page: a missing file leaves the sphere without an error.
- Do not retry: skipping blocks of still air. Sound reaches the whole box within a cycle, so nothing sleeps. Taking addresses inside a fine block from the position instead of the table made the fine passes slower.
- A recording keeps the velocities, pressures and trails of up to 48 moments of one cycle, at most 1 GB, and freezes the fine blocks meanwhile. A cycle counts as settled when the mean, lowest and highest flow of every port change by less than 3% of the peak.
