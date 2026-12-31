# 3D flow simulator

The browser runs a D3Q19 lattice Boltzmann simulation on WebGPU. Blood compiles to WebAssembly for STL import, voxelization, initial conditions and WGSL generation. The page processes files locally in a worker.

- [CHANGELOG.md](CHANGELOG.md): version history from the first plan on.
- [docs/KNOWLEDGE.md](docs/KNOWLEDGE.md): how the solver is built, why each rule is there, and what not to repeat.
- [docs/MEASUREMENTS.md](docs/MEASUREMENTS.md): measured links between angle, wind speed, size, forces and wake frequency.
- [2_5d_coupled_slice_flow_simulator_plan.md](2_5d_coupled_slice_flow_simulator_plan.md): the original plan, kept for history. The simulator is fully 3D now.

## Run

Open **https://exitusmaximus.github.io/PhysicSim/** in a WebGPU browser. Nothing to install, and STL files stay on your computer.

To run it locally, serve the included build on loopback from the repository root.

```sh
python3 -m http.server 8080 --bind 127.0.0.1
```

Then open `http://127.0.0.1:8080/web/`. The sphere starts in external flow. Select **Venturi pipe** for internal flow, **Cylinder** for crossflow, **4-into-1 exhaust** for a header built from 31 bodies (a 4 MB download), or **Load STL** for a binary or ASCII mesh.

- **Up axis** picks the STL axis that points up on screen, Z by default. It only turns the view; **Flow axis** sets where the air goes. An STL without ports that would be blown along the up axis loads with level flow instead.
- **Rotate part** turns the part by up to 90° each way about the fixed STL axes, first X, then Y, then Z. The enclosure refits at every step while the air keeps moving. Ports turn with the part. Each step carries the flow over at base-cell detail, so small eddies need a moment to form again. Loading a part or choosing a preset resets the angles.
- Drag to orbit, Shift-drag or right-drag to pan, and scroll to zoom. On touchscreens, pan with two fingers and pinch to zoom. The focused canvas also accepts arrow keys, Shift-arrows, +/− and Home.
- Pause freezes the simulation while keeping the camera and visualization controls active. Restart restores the initial field. Changing the geometry, flow conditions or grid also restarts the simulation.
- **Enclosure size** scales each side of the padded box from 1× to 3×. The STL and cell counts stay fixed. Larger enclosures leave fewer cells across the model. The slider previews the base cell size and restarts the simulation on release.
- In **Full 3D**, toggle the volume, particle trails, isosurface and velocity vectors independently. Trails and 3D arrows are colored by the selected field: speed, turbulence, pressure, vortices, deflection or source. Over pressure and vortices, trails brighten where the field is strong. They are dense where speed and pressure change quickly and sparse in calm air. In the pressure view they also gather where pressure has built up; dots mark air that is standing still. Choose a translucent, wireframe or hidden mesh to see inside a pipe.

## Inspect a section

Choose **X section**, **Y section** or **Z section** under **View**. Each plane is perpendicular to the named STL axis. **Section position** runs from the low to the high face of the enclosure. The coordinate is measured from the low face in STL units. The arrows beside it label the horizontal and vertical axes.

Drag to pan and scroll to zoom. Point or tap to read speed, turbulence and relative pressure together. With **Deflection** selected, the reading shows the speed across the flow and its part along the up axis instead. The arrow keys pan beneath a centered marker. Optional velocity arrows show the component in the plane. The scalar fields use the full 3D flow. Pause to compare fields at the same instant. Returning to **Full 3D** restores the orbit and layers.

**Pressure** uses blue for negative values, pale gray for zero and orange to red for positive values. In 3D, near-zero pressure becomes transparent and can look dark against the background. The section shows the color directly. Pressure changes can occur without rotation.

**Vortices** shows where air really rotates, using the Q criterion, which leaves out the shear along walls. It is scaled to equal the vorticity of air turning like a solid body. Turn on **Isosurface** to draw each vortex as a tube; its slider sets how strong a vortex must be to show.

**Deflection** shows where the part pushes air off its path. The color gives the direction (orange up, blue-violet down, green sideways, along the chosen up axis) and gets stronger with the sideways speed. The particle trails gather there too. If the flow itself runs along the up axis, another axis is used, and the legend names it. In a duct, everything that runs across the source direction counts as deflected.

**Turbulence** shows vorticity, the magnitude of the curl of velocity. It is not a turbulence intensity: strong steady shear along a surface can dominate the wake. A square-root color scale makes weaker rotation visible. The legend and point readings give the original values. At a refinement boundary the curl uses a centered stencil on the base grid when the fine stencil would mix cell spacings.

## Adaptive refinement

**Refinement** defaults to a budget of 1024 blocks. Turn on **Refined blocks** to see their outlines and the active count. Each block covers up to 4 × 4 × 4 base cells with 8 × 8 × 8 fine cells. The budget limits memory usage. Pick **Off · Uniform** to run only the base grid.

Every 24 base steps, WebGPU ranks blocks using distance to the STL, local velocity differences and rotation in the downstream wake. Active blocks get a small preference to avoid repeated switching. Quiet regions return to the base resolution. The solver keeps distributions only for the base grid and a fixed pool of fine blocks.

In adaptive mode the worker voxelizes the STL at half spacing and records which of each base cell's eight children contain fluid. Port locations stay on the base grid. The fine grid takes two half-steps per base step with `tau_fine = 0.5 + 2 × (tau_base − 0.5)`. Both levels follow the same two half-links across an interface. New blocks inherit the parent distributions, and each covered parent receives the mean over its fluid children after every step. This keeps fluid volume fixed as blocks move. Passages must still resolve on the base grid for initial port selection.

## Geometry and flow

The selected STL axis maps to simulation +Z. The domain retains the original mesh scale. Padding enlarges the box and the grid rounds outward to whole cubic cells. The longest axis is adjustable from 24 to 160 cells. The panel warns when the narrowest opening has fewer than eight cells across. The other axes have a minimum of 12 cells.

A closed STL is solid only where cell centers lie inside the mesh, so holes, bores and open cavities carry flow and walls keep their thickness. Walls thinner than about 1.44 cells are thickened to that size to stop leaks. A hole needs at least one cell across it, so raise the grid resolution or shrink the enclosure for small features. Sealed voids stay solid. An STL with open boundary loops has no inside, so its surface is still treated as a wall about 1.44 cells thick.

A part may consist of several bodies that overlap, touch or fit together, such as flanges, pipes, welds and bolts. Overlaps count as solid, and joints with a gap up to a quarter of a cell are sealed. Every body has to be a closed mesh.

When a part is loaded, or the mode changes to sealed inlet or internal flow, the page tightens the box and refines the grid, up to 160 cells, until the narrowest port is about four base cells wide. Ports side by side on one flange start as inlets together; change that under **Ports**.

**Sealed inlet** drives air into the inlet port from a sealed source, such as a fan, a hose or ram air, and simulates the air outside with it, so the exhaust can be followed after it leaves. **Outside air speed** makes that air flow past the part along the flow axis, independently of the source, so it bends the jet and presses it against the part. At 0, the default, the air is present but still, and only the jet sets it in motion. Under **Ports**, set each port to inlet, outlet or closed. Up to 16 inlets can blow at once, all at the inlet speed. Ports after the 32nd stay outlets. The source keeps delivering the same amount of air against back pressure (in push and pull, the same speed), and a solid plate behind it stops air escaping backwards. Padding factors multiply the largest mesh extent; raise **Sides** or **Downstream** to follow a jet further. A loaded STL with at least two ports starts in this mode.

**Inlet speed** is in grid cells per time step: at 0.060 the air crosses 6 cells in 100 steps. It sets how finely time is cut, not a real speed. Sound crosses 0.577 cells per step, so stay at 0.2 or below for air well under the speed of sound. The slider goes to 0.5 and the panel warns above 0.2; above 0.4 the solver becomes unstable. Use **Real air speed** for a speed in km/h.

**Air source** decides how the inlets of a sealed part blow: steadily, in **Pulses** like an exhaust, or in **Push and pull** like a speaker. The last two open the **Sequencer**, one row per inlet:

- **Cycle** sets the columns: 4 or 2 strokes for engines, or 1 to 16 free steps. Tick the steps in which an inlet blows. Neighboring steps join into one pulse. An inlet at rest is a shut valve and reflects waves.
- **Delay** shifts a row by any angle, in crank degrees for engines (720° for four strokes), else in degrees of the cycle. **Vol. %** scales its pulses. The note below gives the air per cycle in cm³.
- **Engine speed** or **Cycles per second** and **Gas temperature** set the real time scale through the speed of sound, so waves and resonances keep their real timing. This assumes an STL in millimeters, and replaces **Real air speed**.
- **Cylinder size**, for engines: every pulse pushes out one cylinder of air, drawn in at 20 °C and expanded to the gas temperature. The gas therefore moves faster as the engine speeds up, and this replaces **Inlet speed**. Above a limit the panel says what share of the gas still gets in. That limit is the solver's, not the real choking point.
- For a pure tone, choose **Push and pull**, **Free** and one step per cycle.

**Port readings** show flow or pressure at every open port over the last 80 ms for engines, so pulses close up as the engine speeds up, and otherwise over the last two cycles. Flow counts the amount of air, as its volume at outside pressure. The figures cover the last cycle: mean flow, share of the total outflow, and the part that flows back. In push and pull they give the peak. Point at a curve to read a moment. The **Source** field colors trails by the inlet they came from.

Tested on a straight pipe, its resonance came out 2–6% below the calculated one, and that of a ported box about 10% below. Pulses are smooth and the gas has one temperature, so the shock-like first burst of a real exhaust valve, cooling along the pipe and engine power are out of reach. Only the front of a speaker cone is simulated. In pipes about six cells wide, outflow reads about 7% below inflow, so use a finer grid to compare small differences, and keep refinement on.

**Real air speed** converts the legend and readings to m/s, Pa and, for turbulence and vortices, 1/s, for air at 1.2 kg/m³. Rotation assumes an STL in millimeters. In external flow it is the wind or vehicle speed. For a sealed inlet it is the speed of the outside air, and the panel shows the matching inlet speed. With still outside air, and in internal flow, it is the speed whose ram pressure equals the measured inlet pressure; let the flow settle first. The conversion changes the numbers, not the flow picture. It does not change the Reynolds number either, which you set separately.

**External flow** surrounds the object with a wind tunnel along the selected axis. Open cavities take part: wind can enter one mouth and leave through another. The upstream and downstream padding factors multiply the axial extent, and side padding scales with the transverse extents. Thin objects receive a minimum margin, and flat ones get side room according to their length and width.

**Internal flow** needs a connected cavity with at least two mouths. A closed CAD part with real walls works directly: ports are found where the sheltered air inside meets open air, always at 96 cells, and mouths smaller than about four of those cells are ignored. An open shell uses its open boundary loops. In the internal and sealed inlet modes the inlet speed is held down when the outlet is narrower, so that air leaves at no more than about 0.1 cells per step on average, or at the speed you set if that is higher. The panel reports it. Padding factors multiply the largest mesh extent. The solver initially chooses ports at opposite ends of the selected axis. Use **Ports** to change the inlet (teal) and outlet (orange). Other ports are sealed. On open shells the port caps approximate planar openings with disks. A sealed STL or an unresolved passage can prevent internal flow. Imported meshes that cannot support the current internal setup open in external mode.

The solver uses regularized BGK collision with Smagorinsky viscosity, which away from walls carries Reynolds numbers of a few thousand at most. The faster the air moves in cells per step, the more viscosity the grid needs to stop ripples about three cells long from growing, so wakes are sharpest at an inlet speed of about 0.06. At walls, air slides along the real direction of the STL surface with the friction of a turbulent layer at the Reynolds number you set (Werner-Wengle wall law), so smooth parts keep the flow attached as they do at road or flight speeds. At a low Reynolds number, where the grid resolves the slow layer itself, air sticks to the wall instead and separates early. The wall law cannot tell where a real layer turns turbulent or lets go early, so treat stall angles and drag as estimates. Inside ducts and cavities the wall conserves air exactly. On outer surfaces it follows the real shape through the steps of the grid instead, which can add or lose a few percent of the air the part faces. Vortices and jets clinging to walls (the Coanda effect) emerge from the flow, but walls are still stepped, so jets let go of curved walls earlier than in reality, above all when the jet is under about eight cells thick. It has bounce-back walls and open faces: the box only ends the simulation, so pressure waves pass out through it instead of echoing, and the air there drifts slowly back to the undisturbed state outside. In the outer eighth of the box next to those faces the air gets gradually thicker, which calms vortices before they leave, so judge the wake inside that margin. The outlet port of an internal flow uses a zero-gradient velocity. Speed is in cells per step, vorticity is in inverse base steps and relative pressure is `(rho - 1) / 3` in lattice units. The panel reports when the relaxation-time limits change the requested Reynolds number. Narrow passages and high speeds can reach the velocity clamp. Treat results as qualitative.

## Verify and rebuild

The project uses Blood 0.0.26 and `wasm-ld`. The command below uses the local Homebrew linker path unless `BLOOD_WASM_LD` is set. Run it from the repository root.

```sh
PATH="$HOME/.blood/bin:$PATH" \
BLOOD_WASM_LD="${BLOOD_WASM_LD:-$(brew --prefix lld@22)/bin/wasm-ld}" \
sh -ec '
  blood check
  blood lint || true  # one known warning: empty_tunnel_voxels is used only by the tests
  blood test
  node tests/sequencer.mjs
  blood run
  mkdir -p dist/wgsl
  blood build --target wasm32-unknown-unknown --emit cdylib -o dist/flow_sim.wasm
  blood run -- wgsl-lbm > dist/wgsl/lbm_step.wgsl
  blood run -- wgsl-vort > dist/wgsl/vorticity.wgsl
  blood run -- wgsl-particle-step > dist/wgsl/particle_step.wgsl
  blood run -- wgsl-particle-render > dist/wgsl/particle_render.wgsl
  for layer in volume mesh vector line; do
    blood run -- "wgsl-$layer" > "dist/wgsl/${layer}_render.wgsl"
  done
'
```

The browser reads all eight shader modules directly from `dist/flow_sim.wasm`. The files under `dist/wgsl/` are inspectable copies. The native runner exercises the uniform Blood CPU reference solver on both the sphere and Venturi pipe. The adaptive solver runs on WebGPU.

## License

[MIT](LICENSE)
