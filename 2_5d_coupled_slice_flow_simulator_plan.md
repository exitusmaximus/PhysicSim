# PLAN.md: 2.5D Coupled-Slice AI/Physics Flow Simulator in Blood

## 1. Objective & Scope
Build a browser-native, general-purpose **2.5D coupled-slice fluid flow simulator** written from the ground up in **Blood**.
- **Domain:** A virtual pipe along the $z$-axis containing an uploaded STL mesh.
- **Discretization:** $N_z$ parallel 2D planes $(x, y, z_k)$ stored as contiguous slices / WebGPU `texture_2d_array` layers.
- **Physics/AI Core:** Factorized **2D+1D operator** (in-plane 2D update on $(u, v, p)$ per slice + 1D axial coupling on $(w, \partial p / \partial z)$ across $z_{k-1}, z_k, z_{k+1}$).
- **Execution:** Core geometry, operator IR, and WGSL emitter in Blood; minimal JS/HTML host strictly for `WebAssembly.instantiate`, File API handoff, and WebGPU queue submission.

## 2. Hard Constraints & Agent Rules
1. **No external solver dependencies:** Do not import legacy CFD libraries, Python, ONNX Runtime, or Three.js.
2. **Blood-first separation:** All state machines, STL slicing, SDF rasterization, tensor/operator graphs, and WGSL codegen live in `.bl` modules.
3. **Explicit effects:** Separate pure math/geometry from I/O, GPU dispatch, logging, and validation via Blood algebraic effects.
4. **Verify every milestone:** Do not advance to Phase $N+1$ until Phase $N$ passes its deterministic test contract.
5. **Fallback discipline:** If the installed Blood compiler lacks `wasm32` or `simd128` codegen for a construct, keep the Blood logic pure and emit a minimal C-ABI stub—do not rewrite the architecture in Rust/JS.

## 3. Repository Layout
```text
/
├── PLAN.md
├── src/
│   ├── main.bl            # Entry points, effect wiring, wasm exports
│   ├── effects.bl         # Algebraic effects: GpuDispatch, Clock, Log, InvariantCheck
│   ├── stl_parser.bl      # Binary & ASCII STL parser into flat typed arrays
│   ├── slicer.bl          # Plane-triangle intersection -> 2D contours -> 2D SDF mask
│   ├── field.bl           # 2.5D state layout: (u, v, w, p, sdf) across N_z slices
│   ├── operator_2d1d.bl   # Factorized 2D in-plane + 1D axial coupling operator
│   ├── wgsl_emit.bl       # Blood IR -> WGSL compute & render shader text generator
│   └── verifier.bl        # Mass conservation, divergence, and NaN/Inf contract checks
├── web/
│   ├── index.html         # Canvas + STL file input + pipe controls
│   └── host.js            # Minimal bootstrap: loads wasm32, passes ArrayBuffer & WebGPU handles
└── tests/
    ├── test_stl.bl        # Unit cube & pipe cylinder slice verification
    ├── test_sdf.bl        # Signed distance sign/magnitude verification
    └── test_flow.bl       # Empty pipe Poiseuille symmetry & mass flux conservation
```

## 4. Core Effect Signatures (`src/effects.bl`)
Define minimal effect boundaries so the agent can run headless tests on CPU and swap to WebGPU in the browser:
- `effect GpuDispatch`: `upload_slice(layer, ptr, len)`, `dispatch(shader_id, x, y, z)`, `readback(buf_id, ptr, len)`
- `effect InvariantCheck`: `assert_finite(field_ptr, len)`, `assert_flux_conservation(inlet_flux, outlet_flux, tol)`
- `effect SimConfig`: `grid_dims() -> (nx, ny, nz)`, `dt() -> f32`, `reynolds() -> f32`

## 5. Phased Implementation Instructions

### Phase 1: STL Ingestion & Bounding Pipe Normalization
- **Tasks:**
  1. Implement `src/stl_parser.bl` to detect binary vs. ASCII STL from raw bytes and output contiguous `Vec<Triangle>` (`v0, v1, v2, normal`).
  2. Compute the axis-aligned bounding box (AABB), orient or map the chosen flow axis to $z$, and normalize coordinates into the pipe cylinder/box $[0, L_x] \times [0, L_y] \times [0, L_z]$.
- **Verification Gate:** `tests/test_stl.bl` parses a binary unit cube (12 triangles) and confirms exact AABB bounds and triangle count.

### Phase 2: Parallel 2D Plane Slicing & SDF Rasterization
- **Tasks:**
  1. Implement `src/slicer.bl`: for each slice plane $z_k = k \cdot \Delta z$ ($k \in [0, N_z-1]$), intersect every triangle whose $z$-span straddles $z_k$ to produce 2D line segments.
  2. Rasterize each slice into an $N_x \times N_y$ 2D grid storing signed distance $d(x, y, z_k)$ (negative inside solid, positive in fluid) using exact segment distance + ray-casting/winding parity for sign.
- **Verification Gate:** `tests/test_sdf.bl` slices a centered sphere/cylinder and verifies:
  - Interior points return `d < 0`.
  - Exterior points return `d > 0`.
  - Boundary crossings occur at the analytical radius within $\pm 1.0\,\Delta x$.

### Phase 3: 2.5D Field Layout & CPU Reference Stepper
- **Tasks:**
  1. Implement `src/field.bl` with Structure-of-Arrays (SoA) flat buffers indexed as `(z * ny + y) * nx + x` for `u`, `v`, `w`, `p`, and `sdf`.
  2. Implement `src/operator_2d1d.bl` on CPU first:
     - **In-plane 2D pass:** Update `(u, v)` and in-plane pressure correction on each slice $z_k$ independently; enforce no-slip where `sdf <= 0`.
     - **Axial 1D coupling pass:** Exchange `w` and `dp/dz` across `[k-1, k, k+1]` using stencil/attention coupling with inlet Dirichlet `w = w_in` at `k = 0` and zero-gradient outlet at `k = N_z - 1`.
  3. Wire `src/verifier.bl` to check finite values and axial mass flux $\sum_{x,y} w(x,y,z_k)$ drift across slices.
- **Verification Gate:** `tests/test_flow.bl` runs 200 steps on an empty pipe and verifies zero NaNs, symmetric radial velocity profile, and inlet-to-outlet flux delta $< 2\%$.

### Phase 4: Blood-to-WGSL Compute Emitter
- **Tasks:**
  1. Implement `src/wgsl_emit.bl` to generate WGSL compute shaders directly from Blood IR parameters (`nx, ny, nz`, coupling weights, boundary flags):
     - `in_plane_step.wgsl`: 2D workgroup `(8, 8, 1)` dispatched over `(ceil(nx/8), ceil(ny/8), nz)` operating on `texture_2d_array<f32>` or flat storage buffers.
     - `axial_couple.wgsl`: 1D/3D workgroup exchanging `z_k ± 1` values.
     - `slice_render.wgsl`: Renders selectable slice planes, velocity magnitude colormap, and SDF contour overlay.
  2. Keep all buffers under 256 MB (WebGPU default `maxStorageBufferBindingSize`).
- **Verification Gate:** Generated WGSL strings pass syntax validation (e.g., `naga` or browser `device.createShaderModule` with zero compilation errors).

### Phase 5: Minimal Browser Host (`web/`)
- **Tasks:**
  1. Compile Blood project to `wasm32` (`dist/flow_sim.wasm`).
  2. Build `web/host.js` (<150 lines) solely to:
     - Instantiate `flow_sim.wasm` and bind `GpuDispatch` imports.
     - Read uploaded `.stl` file as `ArrayBuffer` into WASM linear memory.
     - Upload generated 2D SDF slices to WebGPU storage buffers / `texture_2d_array`.
     - Loop `requestAnimationFrame` dispatching `in_plane_step` -> `axial_couple` -> `slice_render`.
  3. Add minimal controls in `web/index.html`: STL file picker, slice slider (`z_k`), inlet velocity slider, play/pause.
- **Verification Gate:** Load an arbitrary `.stl` in a WebGPU-enabled browser, observe interactive slice rendering with flow deflecting around/inside the sliced contours, and confirm UI remains responsive.

## 6. Done Criteria
- All 5 phases pass their verification gates.
- Zero external JS/C++ physics or geometry dependencies.
- Reproducible build via a single command documented in `README.md`.