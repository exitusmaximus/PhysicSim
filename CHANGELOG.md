# Version history

Newest first. Git starts at 0.7.0, so older versions cannot be checked out. Their entries were written afterwards from the plan and the work log. Dates are local time.

## 0.16.1 · 2026-12-31

- Fixed: recording could freeze the graphics of the whole browser, because 0.16.0 gave the graphics card work faster than it could finish.

## 0.16.0 · 2026-12-31

- Trails show moving air only. Air slower than about 2% of the set speed shows nothing, instead of dots.
- Recording stops the live picture and shows a banner. The button then turns into Stop and Play, and the restart button goes back to the live run.

## 0.15.1 · 2026-12-31

- Cells, walls and Reynolds number are always visible in the Air box.
- Reloading the page starts with the default settings. Firefox used to keep the last ones, so it could still open with fine walls.

## 0.15.0 · 2026-12-31

- Runs start with coarse walls. Fine cells are a choice under Accuracy and speed.
- The Deflection and Source views are gone.

## 0.14.2 · 2026-12-31

- Coarse walls follow the same wall friction as fine ones. Before, air stuck to every coarse wall, which made wakes about 35% too wide.
- The panel says "Simulated at 128 km/h, displayed at 1.1 km/h", and the same in rpm or Hz for pulses.
- Accuracy and speed moved into the Air box.

## 0.14.1 · 2026-12-31

- **On screen, in slow motion** gives the speed of the air in the picture in km/h, next to Air speed. It replaces the fraction of the real speed.
- The built-in sphere, pipe and cylinder count as about 10 cm wide instead of 1 mm, so their speeds, rotation and pulse timing make sense.

## 0.14.0 · 2026-12-31

One air speed, and wind from either side.

- **Air speed**, in km/h, replaces Real air speed and Air speed on the grid. It drives the flow, so faster air moves faster on screen. Changing it keeps the air moving instead of starting again.
- The control stops at the highest speed the part allows. Before, it kept the number you asked for and used a lower one.
- **Wind along** has both directions of each axis.
- Steady flow also runs as fast as the computer manages, about 800 steps a second around a wing (Apple M5) where a 60 Hz screen used to allow 180, and the panel says how much slower than reality that is.
- Speeds and pressures are always shown in real units.

## 0.13.0 · 2026-12-31

Faster, and at real speed on request.

- The solver runs about 1.7 times as fast: 270 instead of 156 steps a second on the 4-into-1 exhaust, 745 instead of about 400 with coarse walls (Apple M5). It stores the air in half precision where the browser allows it, and each frame does as many steps as fit.
- **Shown at** tells how fast the picture really moves, in rpm or Hz and as a share of the real speed.
- **Animation**: type how many seconds you want and press Record. The page waits until the cycles repeat, records one and plays it at the real speed. Shown at then slows it down.

## 0.12.0 · 2026-12-31

Simpler controls.

- The panel follows the work: Part, Air, what drives it, Accuracy and speed, Port readings, View. Only controls that do something in the chosen setup are shown.
- One control per thing: Driven by replaces Air source and Cycle, Space around the part replaces Enclosure size and Domain padding, and Volume (10 to 500%) sets all inlets together.
- Sliders for engine speed and frequency.
- Changing the space, grid or angle no longer closes up narrow pipes.
- Engine pulses start with the sharp burst of an opening exhaust valve and last 240° (four-stroke) or 180° (two-stroke).
- The top bar shows how much slower than real pulses play, and spare GPU time goes into playing them faster.

## 0.11.0 · 2026-12-31

Engine speed that behaves like an engine.

- Each pulse carries one cylinder of gas, set by the new Cylinder size. Higher rpm makes the gas move faster until the pipes are full. Before, every pulse had the same strength, so higher rpm pushed in less gas.
- Port curves for engines cover a fixed 80 ms, so pulses visibly close up with rpm.
- Inlets deliver a fixed amount of air against back pressure instead of a fixed speed. Push and pull still fixes the speed.
- Pressures up to twice the outside density, instead of 1.5 times.
- The color scale fits pulses better.

## 0.10.0 · 2026-12-31

Parts made of several bodies.

- New part to choose: a 4-into-1 exhaust header made of 31 bodies.
- The box and grid adapt to the part, so narrow pipes no longer close up and drop to external flow.
- Ports side by side on one flange start as inlets together.
- Port areas are measured on the mesh. In thin-walled pipes they were about 30% too small, and too little air went in.
- Hairline gaps between fitted bodies no longer leak.

## 0.9.0 · 2026-12-31

Several inlets, pulses and resonance, all in **Sealed inlet** mode.

- Each port can be an inlet, an outlet or closed, with up to 16 inlets.
- Air source: steady, pulses, or push and pull.
- Sequencer with 4 strokes, 2 strokes or 1 to 16 free steps. Delay and volume are set per inlet; rate, pulse length and gas temperature for all.
- Real time scale from the speed of sound, for STL files in millimeters.
- Flow and pressure curves for every open port.
- New Source field: trails colored by the inlet they came from.
- Vorticity is now called Turbulence. The calculation is the same.
- Checked against calculated resonances of a pipe (2–6% low) and a ported box (about 10% low).

## 0.8.0 · 2026-12-31

Public release.

- Runs from GitHub Pages, under the MIT license.
- Inlet speed shows its unit, cells per step, and goes up to 0.5, with warnings above 0.2 and 0.4.
- Real air speed also converts vorticity and vortices.
- Choosing Vortices no longer switches the isosurface on.
- Fixed: air pockets in duct walls ran at up to six times the inlet speed in Sealed inlet mode with refinement on. This came in with 0.5.0.
- Fixed: browsers could keep an old script for ten minutes after an update.

## 0.7.0 · 2026-12-31

First version in git.

- Fixed: ripples about three cells long grew by themselves in fast, thin air and showed as stripes ahead of the part.
- Measured links between angle, wind speed, size, forces and wake frequency in ten cases: [docs/MEASUREMENTS.md](docs/MEASUREMENTS.md).
- Solver rules and the reasons for them: [docs/KNOWLEDGE.md](docs/KNOWLEDGE.md).

## 0.6.0 · 2026-12-30

- New Deflection field: where the part pushes air off its path, and which way.
- Box faces retuned. Slow pressure swings still echoed in 0.5.0 and shook the wake.

## 0.5.0 · 2026-12-30

- Box faces are open, so pressure waves leave instead of bouncing back.
- Air slides along the real STL surface with friction set by the Reynolds number, instead of stopping at every wall. The default Reynolds number rose from 5,000 to 200,000.
- Flat parts get more room above and below.

## 0.4.0 · 2026-12-30

- Up axis can be chosen, Z by default. Solid parts load with level flow.
- New Vortices field, and a pressure scale that shows weak wakes.
- The part can be turned live by up to 90° each way while the air keeps moving.

## 0.3.0 · 2026-12-30

- Much thinner air: jets break up and wakes swirl.
- Outside air speed for a sealed inlet. It starts still.
- Trails take the color of the chosen field and gather where speed and pressure change.
- Warning when an opening is too narrow for the grid.

## 0.2.0 · 2026-12-30

- Closed STL files keep their real holes, bores and wall thickness. Before, walls grew by about 1.44 cells and narrow holes closed.
- Openings are found on CAD parts with real walls, not only on open mesh edges.
- New Sealed inlet mode: the inside and the air outside in one simulation.
- Real air speed in km/h converts the readings to m/s and Pa.

## 0.1.0 · 2026-12-30

First working simulator: 3D lattice Boltzmann flow on WebGPU, written in Blood, with STL import, sphere, pipe and cylinder presets, external and internal flow, adaptive refinement and section views.

## 0.0.0 · 2026-12-29

The [original plan](2_5d_coupled_slice_flow_simulator_plan.md), for coupled 2D slices. The simulator became fully 3D instead.
