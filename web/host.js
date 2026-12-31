// The same module runs in a worker for Blood/WASM geometry and on the page for WebGPU.
const $ = id => document.getElementById(id);
const TRAIL = 40, PARTICLES = 6144, SUBSTEPS = 3, REGRID_STEPS = 24, MAX_BLOCKS = 1024;
const axes = ["YZX", "ZXY", "XYZ"];
const padding = mode => [[1.5, 1.75, 0.75], [0.08, 0.08, 0.08], [0.5, 0.5, 0.5]][mode];

// Numbers per port from the worker: id, center, outward normal, radius, area.
const PORT = 9, SLOTS = 16, WINDOW = 256;
// Base cells across the narrowest port: what a new part or mode starts with, and what the box never goes below.
const GOOD_ACROSS = 4, MIN_ACROSS = 3.5;
// One color per inlet, the same as SOURCE in the particle shader. Inlets after the eighth share gray.
const sources = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263", "#9bacbf"];
const sourceColor = slot => sources[Math.min(slot, 8)];

// Strength of an inlet at time t, counted in columns of its sequencer row. Neighboring active columns
// make one pulse. Without a gap, a push holds steady and a push-pull is a pure tone.
// An exhaust valve lets out a sharp burst first, then what the piston pushes out. It carries VALVE of its peak on average.
function signal(on, t, width, pull, valve) {
  const n = on.length;
  if (on.every(Boolean)) return pull ? Math.sin(2 * Math.PI * t / n) : 1;
  let best = 0;
  for (let i = 0; i < n; i++) {
    if (!on[i] || on[(i + n - 1) % n]) continue;
    let run = 1;
    while (on[(i + run) % n]) run++;
    const x = (((t - i) % n + n) % n) / (run * width);
    const v = x >= 1 ? 0 : valve ? (10 * x * Math.exp(1 - 10 * x) + 0.4 * Math.sin(Math.PI * x)) / 1.1313 : Math.sin((pull ? 2 : 1) * Math.PI * x);
    if (Math.abs(v) > Math.abs(best)) best = v;
  }
  return best;
}

// Ports side by side on one flange, as a bit set. 0 when no two share a flange or nothing would be left to blow out of.
function flange(ports) {
  const list = [];
  for (let i = 0; i < Math.min(ports.length, 32 * PORT); i += PORT) list.push(ports.subarray(i, i + PORT));
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let best = [];
  for (const p of list) {
    const n = p.subarray(4, 7);
    const same = list.filter(q => dot(n, q.subarray(4, 7)) > 0.95 && Math.abs(dot(n, q.subarray(1, 4)) - dot(n, p.subarray(1, 4))) < 0.5 * p[7]);
    if (same.length > best.length) best = same;
  }
  return best.length > 1 && best.length < ports.length / PORT && best.length <= SLOTS ? best.reduce((sum, q) => sum + 2 ** q[0], 0) : 0;
}

function geometryWorker() {
  const ready = WebAssembly.instantiateStreaming(fetch("../dist/flow_sim.wasm", { cache: "no-cache" }), {});
  let wasm, sim;

  function copy(fn, length, Type = Float32Array) {
    if (!length) return new Type();
    const bytes = length * Type.BYTES_PER_ELEMENT;
    const ptr = wasm.blood_alloc(bytes, 16) >>> 0;
    if (!ptr) throw Error("Insufficient WASM memory for this grid.");
    try {
      const n = fn.length === 3 ? fn(sim, ptr, length) : fn(ptr, length);
      if (n < 0 || n > length || (Type !== Uint8Array && n !== length)) throw Error("Invalid WASM output.");
      return new Type(wasm.memory.buffer, ptr, n).slice();
    } finally { wasm.blood_free(ptr, bytes); }
  }

  self.onmessage = async ({ data: { config: c, file, preset, live } }) => {
    try {
      const args = () => [c.axis, c.mode, c.grid];
      // The box is laid out along the axis, so wind the other way swaps its front and back.
      const against = () => c.reverse && (c.mode === 0 || (c.mode === 2 && c.wind > 0));
      const params = () => [...(against() ? [c.down, c.up] : [c.up, c.down]), c.side, c.inlet, c.re, 1];
      const build = () => wasm.sim_rebuild(sim, ...args(), c.inPort, c.outPort, ...params(), c.turnX, c.turnY, c.turnZ, c.inlets, c.closed, c.drive);
      const share = () => {
        const inlets = c.mode === 2 && !c.inlets ? flange(copy(wasm.sim_copy_openings, wasm.sim_get_opening_count(sim) * PORT)) : 0;
        if (inlets) c.inPort = 31 - Math.clz32(inlets & -inlets);
        return c.inlets ||= inlets;
      };
      // Refines the grid until the narrowest port of the loaded part is wide enough to carry the flow.
      // A new part also gets a tighter box. When the largest grid is not enough, the space gives way.
      const fit = () => {
        if (wasm.sim_get_opening_count(sim) < 2) return -23;
        const info = copy(wasm.sim_get_domain_info, 23), base = c.grid, width = info[21] * info[3];
        const [x, y, z] = [4, 5, 6].map(i => info[i + 3] - info[i]), size = Math.max(x, y, z);
        const wide = () => Math.max(x, y) + 2 * c.side * size, long = () => z + (c.up + c.down) * size;
        const across = () => width * c.grid / Math.max(wide(), long());
        const enough = c.fit ? GOOD_ACROSS : MIN_ACROSS;
        let rc = -24;
        delete c.base;
        delete c.limited;
        share();
        for (const grid of [0, 96, 128, 160]) {
          c.grid = Math.max(base, grid);
          if (grid && c.fit && c.mode === 2) c.up = c.down = c.side = 0.25;
          if (across() < enough) {
            if (grid < 160) continue;
            while (across() < MIN_ACROSS) {
              const id = wide() > long() ? "side" : c.up > c.down ? "up" : "down";
              if (c[id] < 0.1) break;
              c[id] = +(c[id] - 0.02).toFixed(2);
              c.limited = true;
            }
          }
          rc = build();
          if (rc !== -24) break;
        }
        if (c.grid !== base) c.base = base;
        return rc;
      };
      let rc = 0, shaders;
      if (!sim) {
        wasm = (await ready).instance.exports;
        wasm.__wasm_call_ctors?.();
        sim = wasm.sim_init(c.grid, preset, c.mode, c.inlet, c.re, c.up, c.down, c.side, 1);
        if (!sim) throw Error("Could not initialize the flow solver.");
        const decoder = new TextDecoder();
        shaders = {};
        for (const key of ["lbm", "vorticity", "particle_step", "mesh_render", "volume_render", "particle_render", "vector_render", "line_render"]) {
          shaders[key] = decoder.decode(copy(wasm["sim_copy_wgsl_" + key], 32768, Uint8Array));
        }
      } else if (file) {
        if (!file.size) throw Error("The STL file is empty.");
        const ptr = wasm.blood_alloc(file.size, 16) >>> 0;
        if (!ptr) throw Error("Insufficient WASM memory for this STL.");
        try {
          new Uint8Array(wasm.memory.buffer, ptr, file.size).set(new Uint8Array(await file.arrayBuffer()));
          // The outside always builds, so load the part there first and then look for a way through it.
          rc = wasm.sim_load_stl(sim, ptr, file.size, c.axis, 0, c.grid, ...padding(0), c.inlet, c.re, 1);
          const start = { ...c };
          if (!rc) rc = fit();
          if (rc === -23 || rc === -24) {
            Object.assign(c, start, { mode: 0 });
            delete c.base;
            [c.up, c.down, c.side] = padding(0);
            // Meet a solid part with level air, not from below or above.
            if (c.axis === c.vertical) c.axis = c.level;
            rc = build();
          }
        } finally { wasm.blood_free(ptr, file.size); }
      } else if (preset != null) {
        rc = wasm.sim_load_preset(sim, preset, ...args(), ...params());
      } else {
        rc = c.mode ? fit() : build();
        if (!rc && !c.inlets && share()) rc = build();
      }
      // A new setup starts where the solver is accurate, also in the narrowest port.
      if (!rc && c.fit) {
        const info = copy(wasm.sim_get_domain_info, 23);
        if (info[14] * info[20] > 0.1) {
          c.inlet = 0.1 / info[20];
          rc = build();
        }
      }
      delete c.fit;
      if (rc === -23) throw Error("This mode needs at least two open ports.");
      if (rc === -24) throw Error("No connected flow path. Choose other ports or increase grid resolution.");
      if (rc === -40) throw Error("Too many cells for the GPU. Reduce the grid resolution.");
      if (rc) throw Error("Unable to load this geometry. Check the STL for missing or invalid triangles.");
      wasm.sim_set_wind(sim, (c.mode ? c.wind : 1) * (c.reverse ? -1 : 1));
      const n = wasm.sim_get_field_len(sim);
      const arrays = {
        info: copy(wasm.sim_get_domain_info, 23),
        ports: copy(wasm.sim_copy_openings, wasm.sim_get_opening_count(sim) * PORT),
        mesh: copy(wasm.sim_copy_mesh_verts, wasm.sim_get_mesh_vertex_count(sim) * 6),
        mouths: copy(wasm.sim_copy_mouths, n, Uint32Array),
        inlets: copy(wasm.sim_copy_inlet_cells, wasm.sim_get_inlet_cell_count(sim), Uint32Array),
        cells: copy(c.budget ? wasm.sim_copy_amr_cells : wasm.sim_copy_cell_type, n, Uint32Array),
        moments: copy(wasm.sim_copy_moments, 4 * n),
      };
      const dims = [wasm.sim_get_nx(sim), wasm.sim_get_ny(sim), wasm.sim_get_nz(sim)];
      self.postMessage({ ...arrays, dims, shaders, live, config: c }, Object.values(arrays).map(a => a.buffer));
    } catch (err) {
      self.postMessage({ error: err.message, live });
    }
  };
}

let device, ctx, format, canvas, color, depth, worker, scene, config;
let playing = true, dirty = true, stopped = false, camera, slice, cursor, turning = false, turnAgain = false;
const pipes = {};
const blend = { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" };
const premultiplied = { srcFactor: "one", dstFactor: "one-minus-src-alpha" };

// Half precision moves half the memory per step and makes the solver about 1.5 times as fast.
const half = () => device.features.has("shader-f16");

async function buildPipelines(shaders) {
  const modules = {};
  if (half()) shaders.lbm = "enable f16;\n" + shaders.lbm.replace("alias Stored = f32;", "alias Stored = f16;");
  for (const [label, code] of Object.entries(shaders)) modules[label] = device.createShaderModule({ label, code });
  const compute = async (key, shader = key, entryPoint = "main") => {
    pipes[key] = await device.createComputePipelineAsync({
      label: key, layout: "auto", compute: { module: modules[shader], entryPoint },
    });
  };
  const render = async (key, shader, topology, writesDepth = false) => {
    const module = modules[shader + "_render"];
    const buffers = shader === "mesh" || shader === "line" ? [{
      arrayStride: 24,
      attributes: [0, 1].map(shaderLocation => ({ shaderLocation, offset: shaderLocation * 12, format: "float32x3" })),
    }] : [];
    pipes[key] = await device.createRenderPipelineAsync({
      label: key, layout: "auto", vertex: { module, entryPoint: "vs_main", buffers },
      fragment: { module, entryPoint: "fs_main", targets: [{
        format, blend: { color: key === "volume" ? premultiplied : blend, alpha: premultiplied },
      }] },
      primitive: { topology },
      depthStencil: { format: "depth24plus", depthWriteEnabled: writesDepth, depthCompare: "less-equal" },
      multisample: { count: 4 },
    });
  };
  await Promise.all([
    compute("lbm"), compute("vorticity"), compute("particle_step"),
    ...["score", "regrid", "remap", "advance_half", "advance_full", "restrict_cells"].map(k => compute(k, "lbm", k)),
    compute("detail_fields", "vorticity", "detail_fields"), compute("measure", "vorticity", "measure"),
    compute("carry", "lbm", "carry"), compute("fill", "lbm", "fill"), compute("carry_trails", "particle_step", "carry_trails"),
    compute("sample_point", "volume_render", "sample_point"),
    render("solid", "mesh", "triangle-list", true), render("shell", "mesh", "triangle-list"),
    render("volume", "volume", "triangle-list"), render("line", "line", "line-list"),
    render("particles", "particle", "line-list"), render("vectors", "vector", "line-list"),
  ]);
}

function domainLines(info, ports, internal, inlets, closed) {
  const lines = [];
  const corners = Array.from({ length: 8 }, (_, i) => [0, 1, 2].map(j => i & (1 << j) ? info[j] : 0));
  const edge = [0.21, 0.33, 0.45];
  corners.forEach((start, i) => {
    for (const bit of [1, 2, 4]) if (!(i & bit)) lines.push(...start, ...edge, ...corners[i + bit], ...edge);
  });
  if (internal) for (let i = 0; i < ports.length; i += PORT) {
    const [id, x, y, z, nx, ny, nz, radius] = ports.subarray(i, i + PORT);
    const slot = inlets.indexOf(id);
    const col = internal === 2 ? slot >= 0 ? rgb(sourceColor(slot)) : hasPort(closed, id) ? edge : [0.92, 0.95, 0.98] : id === info[16] ? [0.38, 0.95, 0.81] : id === info[17] ? [1, 0.55, 0.29] : edge;
    const a = Math.abs(nz) < 0.9 ? [-ny, nx, 0] : [0, -nz, ny];
    const [u, v, w] = a.map(k => k / Math.hypot(...a));
    const point = t => {
      const c = radius * Math.cos(t), s = radius * Math.sin(t);
      return [x + u*c + (ny*w - nz*v)*s, y + v*c + (nz*u - nx*w)*s, z + w*c + (nx*v - ny*u)*s];
    };
    for (let j = 0; j < 64; j++) lines.push(...point(j * Math.PI / 32), ...col, ...point((j + 1) * Math.PI / 32), ...col);
  }
  return new Float32Array(lines);
}

const hasPort = (set, id) => id < 32 && (set >>> id & 1) === 1;
const bits = x => x ? (x & 1) + bits(x >> 1) : 0;
const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);

function upload(data) {
  const { dims, info, cells, ports, mesh, inlets, mouths: mouthOf } = data;
  const [nx, ny, nz] = dims, [lx, ly, lz, h] = info;
  const resources = [];
  function buffer(label, source, usage = GPUBufferUsage.STORAGE, extraBytes = 0) {
    const mappedAtCreation = typeof source !== "number";
    const size = Math.max(4, mappedAtCreation ? source.byteLength + extraBytes : source);
    if (size > device.limits.maxBufferSize || (usage & GPUBufferUsage.STORAGE && size > device.limits.maxStorageBufferBindingSize))
      throw Error("This grid exceeds GPU memory limits. Reduce the grid resolution.");
    const b = device.createBuffer({ label, size, usage, mappedAtCreation });
    resources.push(b);
    if (mappedAtCreation) {
      new source.constructor(b.getMappedRange()).set(source);
      b.unmap();
    }
    return b;
  }
  const bind = (key, ...list) => device.createBindGroup({
    label: key, layout: pipes[key].getBindGroupLayout(0),
    entries: list.map((item, binding) => item && ({
      binding, resource: item instanceof GPUBuffer ? { buffer: item } : item,
    })).filter(Boolean),
  });
  const groups = dims.map(x => Math.ceil(x / 4));
  const blockCount = groups[0] * groups[1] * groups[2];
  const capacity = Math.min(data.config.budget, blockCount, MAX_BLOCKS);
  const fineCells = 512 * capacity;
  const sim = new Float32Array(28 + 4 * SLOTS), ints = new Uint32Array(sim.buffer);
  const views = new Float32Array(56), flags = new Uint32Array(views.buffer);
  const speed = info[14], dir = info.subarray(10, 13);
  const wind = [speed, 0, data.config.wind][data.config.mode], against = wind && data.config.reverse;
  // The voxelizer puts the open inlet at the start of the axis. Wind the other way enters at the end.
  if (against && !data.config.mode) for (let i = 0, end = nx * ny * (nz - 1); i < nx * ny; i++) {
    inlets[i] = i + end;
    cells[i] = cells[i] & ~7 | 4;
    cells[i + end] = cells[i + end] & ~7 | 2;
  }
  // Offer the openings as starting points for trails too, so the flow inside is visible.
  const seeds = Array.from(inlets), mouths = [];
  const inletPorts = data.config.mode === 2 ? [...new Set(Array.from(inlets, i => mouthOf[i] - 1))].sort((a, b) => a - b) : [];
  if (inletPorts.length > SLOTS) throw Error("At most " + SLOTS + " inlets can blow at once.");
  if (inletPorts.length) for (const i of inlets) cells[i] |= inletPorts.indexOf(mouthOf[i] - 1) << 12;
  if (data.config.mode !== 1) for (let p = 0; p < ports.length; p += PORT) {
    const [, x, y, z, u, v, w, radius] = ports.subarray(p, p + PORT);
    for (let i = 0; i < cells.length; i++) {
      if ((cells[i] & 7) !== 0) continue;
      const a = (i % nx + 0.5) * h - x, b = (Math.floor(i / nx) % ny + 0.5) * h - y, c = (Math.floor(i / nx / ny) + 0.5) * h - z;
      const axial = a * u + b * v + c * w;
      if (Math.abs(axial) < h && a * a + b * b + c * c - axial * axial < radius * radius) mouths.push(i);
    }
  }
  for (let i = 0; mouths.length && i < inlets.length; i++) seeds.push(mouths[i % mouths.length]);
  ints.set([...dims, seeds.length]);
  sim.set([...dir.map(x => x * speed), speed, info[13], info[18], lx, ly, lz, h, 0, SUBSTEPS, ...dir], 4);
  ints[19] = TRAIL;
  ints[20] = capacity;
  sim[21] = wind ? info[against ? 6 : 9] / h : nz;
  const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
  // What the source holds: 1 the amount of air, 2 its speed, as a speaker cone does.
  ints[22] = data.config.mode === 2 && data.config.drive === 2 ? 2 : +!!data.config.mode;
  sim[23] = against ? -wind : wind;
  sim[25] = info[22];
  sim.set([...dir, speed], 28);
  inletPorts.forEach((id, slot) => sim.set([...ports.subarray(id * PORT + 4, id * PORT + 7)].map(x => -x), 28 + 4 * slot));
  const params = buffer("simulation", sim, uniform), view = buffer("camera", views, uniform);
  const word = half() ? 2 : 4, bytes = cells.length * 19 * word;
  const f = buffer("distributions A", bytes), g = buffer("distributions B", bytes);
  const types = buffer("cell types", cells);
  const moments = buffer("moments", data.moments, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST, fineCells * 16);
  const fine = ["fine A", "fine B", "half step"].map(label => buffer(label, fineCells * 19 * word));
  const address = buffer("cell addresses", capacity ? cells.length * 8 : 8);
  const table = new Uint32Array(4 + MAX_BLOCKS + 2 * blockCount);
  table[3] = capacity;
  const grid = buffer("block map", table, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const stats = buffer("readback", 48, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const point = buffer("point", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  // Both levels swap together. Keep the old fine state until all coarse links have read it.
  const stages = [0, 1].map(i => {
    const inputs = [params, types, i ? g : f, i ? f : g, moments, grid, fine[i], fine[2], fine[1-i], address];
    const stage = (key, ...indices) => bind(key, ...inputs.map((item, j) => indices.includes(j) ? item : null));
    const lbm = stage("lbm", 0, 1, 2, 3, 4, 6, 7, 9);
    if (!capacity) return { lbm };
    return {
      lbm, remap: stage("remap", 0, 1, 2, 4, 5, 6, 9),
      advance_half: stage("advance_half", 0, 1, 2, 4, 5, 6, 7, 8, 9),
      advance_full: stage("advance_full", 0, 1, 2, 4, 5, 6, 7, 8, 9),
      restrict_cells: stage("restrict_cells", 0, 1, 3, 4, 5, 8),
    };
  });
  function texture(label, size) {
    const tex = device.createTexture({
      label, size, dimension: "3d", format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    resources.push(tex);
    return tex.createView();
  }
  const fields = texture("flow fields", dims);
  const detail = texture("fine fields", capacity ? [80, 80, 10 * Math.ceil(capacity / 64)] : [1, 1, 1]);
  const sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
  const trails = buffer("trails", PARTICLES * TRAIL * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const lines = domainLines(info, ports, data.config.mode, inletPorts, data.config.closed);
  // Every open port of a sealed inlet is metered: inlets where they blow, outlets two cells inside,
  // since air drawn back in reaches the mouth itself from all sides.
  const meters = [];
  if (data.config.mode === 2) for (let p = 0; p < ports.length; p += PORT) {
    const id = ports[p];
    if (!hasPort(data.config.closed, id)) meters.push({ id, slot: inletPorts.indexOf(id), area: 0, normal: ports.subarray(p + 4, p + 7), cells: [], flow: [], pressure: [] });
  }
  for (let i = 0; meters.length && i < cells.length; i++) {
    const m = mouthOf[i] && (cells[i] & 7) !== 1 && meters.find(m => m.id === mouthOf[i] - 1);
    if (!m) continue;
    const size = m.normal.map(Math.abs), axis = size.indexOf(Math.max(...size));
    const inside = m.slot < 0 ? i - 2 * Math.sign(m.normal[axis]) * [1, nx, nx * ny][axis] : i;
    const at = (cells[inside] & 7) === 1 ? i : inside;
    if (m.cells.includes(at)) continue;
    m.cells.push(at);
    m.area += (bits(cells[at] >> 3 & 255) / 8 || 1) * h * h / size[axis];
  }
  // The grid rounds each opening to whole cells. Make up for it, so that equal ports deliver equal air.
  for (const m of meters) {
    const real = ports[PORT * m.id + 8] / Math.max(...m.normal.map(Math.abs));
    m.gain = 1;
    m.trim = Math.max(0.8, Math.min(1.6, real / m.area)) || 1;
    // From here on in mm².
    m.area *= mm(data.config) ** 2;
    if (m.slot >= 0) sim[31 + 4 * m.slot] = speed * m.trim;
  }
  const meterData = new Float32Array(5 * Math.max(1, meters.length)), meterInts = new Uint32Array(meterData.buffer);
  const meterCells = [];
  meters.forEach((m, i) => {
    meterData.set(m.normal, 5 * i);
    meterInts.set([meterCells.length, meterCells.length + m.cells.length], 5 * i + 3);
    meterCells.push(...m.cells);
  });
  const record = buffer("record", WINDOW * 8 * Math.max(1, meters.length), GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const recordRead = buffer("record readback", record.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const stride = Math.max(2, Math.round(Math.cbrt(info[15] / 550))), start = Math.floor(stride / 2);
  const samples = [];
  for (let z = start; z < nz; z += stride) for (let y = start; y < ny; y += stride) for (let x = start; x < nx; x += stride) {
    const i = (z * ny + y) * nx + x;
    if ((cells[i] & 7) !== 1) samples.push(i);
  }
  views.set([lx, ly, lz], 36);
  // An engine changes the inlet speed while the air keeps moving, and with it the color scale.
  function setSpeed(u) {
    info[14] = u;
    sim.set([...dir.map(x => x * u), u], 4);
    // Pulses peak at the inlet and hardly speed up behind it.
    const peak = data.config.drive ? 1.8 : 3.2;
    views[39] = Math.max(u * [3.2, Math.max(4.5, 1.8 * info[20]), Math.max(peak, 1.8 * info[20])][data.config.mode], 2.5 * wind);
  }
  setSpeed(speed);
  if (!data.live) {
    const enc = device.createCommandEncoder(), cp = enc.beginComputePass();
    cp.setPipeline(pipes.fill);
    cp.setBindGroup(0, bind("fill", params, null, null, f, moments));
    cp.dispatchWorkgroups(...groups);
    cp.end();
    device.queue.submit([enc.finish()]);
  }
  flags.set([...dims, !wind], 40);
  views.set([h, stride * 0.57, 0.64], 52);
  // The mean corner is the same point of the part however it is turned.
  const pivot = [0, 0, 0];
  for (let i = 0; i < mesh.length; i++) if (i % 6 < 3) pivot[i % 6] += mesh[i] * 6 / mesh.length;
  // Take over the moving air and the trails of the scene this one replaces.
  function carryOver(from) {
    const old = new Float32Array(8);
    new Uint32Array(old.buffer).set(from.dims);
    old.set([from.info[3], ...pivot.map((x, i) => from.pivot[i] - x), pulsing() ? 1 : speed / from.speed], 3);
    const past = buffer("carry", old, uniform);
    const enc = device.createCommandEncoder(), cp = enc.beginComputePass();
    cp.setPipeline(pipes.carry);
    for (const target of [f, g]) {
      cp.setBindGroup(0, bind("carry", params, types, null, target, moments, null, null, null, null, null, past, from.types, from.moments));
      cp.dispatchWorkgroups(...groups);
    }
    cp.setPipeline(pipes.carry_trails);
    cp.setBindGroup(0, bind("carry_trails", null, null, null, null, null, trails, past, from.trails));
    cp.dispatchWorkgroups(Math.ceil(PARTICLES * TRAIL / 64));
    cp.end();
    device.queue.submit([enc.finish()]);
    this.step = from.step;
    this.back = from.back;
    this.cycle = from.cycle;
  }
  return {
    types, trails, pivot, carryOver, setSpeed, speed, info, wind, dims, groups, capacity, grid, stats, moments, inletCell: inlets[inlets.length >> 1], stages, step: 0, cycle: 0, inletPorts, meters, record, recordRead, seen: -1, sim, ints, params, view, views, flags,
    mesh: buffer("mesh", mesh, GPUBufferUsage.VERTEX), vertices: mesh.length / 6,
    lines: buffer("domain", lines, GPUBufferUsage.VERTEX), lineCount: lines.length / 6, vectorCount: samples.length,
    score: capacity && bind("score", params, types, null, null, moments, grid),
    regrid: capacity && bind("regrid", null, null, null, null, null, grid),
    vorticity: bind("vorticity", params, types, moments, fields),
    detail_fields: capacity && bind("detail_fields", params, types, moments, null, address, grid, detail),
    particle_step: bind("particle_step", params, types, moments, address, buffer("inlets", new Uint32Array(seeds)), trails),
    measure: meters.length && bind("measure", params, types, moments, null, null, null, null, buffer("meters", meterData), buffer("meter cells", new Uint32Array(meterCells)), record),
    volume: bind("volume", view, fields, sampler, grid, detail),
    point, sample_point: bind("sample_point", view, fields, sampler, grid, detail, point),
    solid: bind("solid", view), shell: bind("shell", view), line: bind("line", view, grid),
    particles: bind("particles", view, trails, fields, sampler, grid, detail),
    vectors: bind("vectors", view, types, moments, buffer("samples", new Uint32Array(samples)), address, params, fields, sampler, grid, detail),
    destroy: () => resources.forEach(r => r.destroy()),
  };
}

function fitView(both = false) {
  if (both || !$("section").value) camera = { yaw: -112, pitch: 16, x: 0, y: 0, zoom: 1 };
  if (both || $("section").value) slice = { x: 0, y: 0, zoom: 1 };
  dirty = true;
}

function cameraControls() {
  fitView(true);
  $("fit").onclick = () => fitView();
  const active = () => $("section").value ? slice : camera;
  const zoom = factor => {
    const c = active();
    c.zoom = Math.max(0.35, Math.min(7, c.zoom * factor));
    dirty = true;
  };
  function drag(dx, dy, pan) {
    const c = active();
    if (pan || c === slice) {
      c.x -= dx / canvas.clientHeight;
      c.y += dy / canvas.clientHeight;
    } else {
      camera.yaw -= dx * 0.35;
      camera.pitch = Math.max(-89, Math.min(89, camera.pitch + dy * 0.35));
    }
    dirty = true;
  }
  function inspect(e) {
    if (!$("section").value) return;
    const x = e ? e.offsetX / canvas.clientWidth : 0.5;
    const y = e ? e.offsetY / canvas.clientHeight : 0.5;
    cursor = [2 * x - 1, 1 - 2 * y];
    $("marker").hidden = !!e && e.pointerType !== "touch";
    $("marker").style.left = x * 100 + "%";
    $("marker").style.top = y * 100 + "%";
    dirty = true;
  }
  const pointers = new Map();
  canvas.onpointerleave = e => { if (e.pointerType !== "touch") clearReading(); };
  canvas.onblur = clearReading;
  canvas.onpointerdown = e => {
    inspect(e);
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, e);
  };
  canvas.onlostpointercapture = e => pointers.delete(e.pointerId);
  canvas.onpointermove = e => {
    inspect(e);
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    pointers.set(e.pointerId, e);
    const dx = e.clientX - prev.clientX, dy = e.clientY - prev.clientY;
    if (pointers.size === 1) drag(dx, dy, e.shiftKey || e.buttons === 2);
    if (pointers.size === 2) {
      const [a, b] = pointers.values(), other = a === e ? b : a;
      const span = p => Math.max(1, Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY));
      zoom(span(e) / span(prev));
      drag(dx / 2, dy / 2, true);
    }
  };
  canvas.oncontextmenu = e => e.preventDefault();
  canvas.onwheel = e => { e.preventDefault(); zoom(Math.exp(-e.deltaY * 0.0015)); };
  canvas.onkeydown = e => {
    const arrows = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] };
    if (arrows[e.key]) drag(...arrows[e.key], e.shiftKey);
    else if (e.key === "+" || e.key === "=") zoom(1.15);
    else if (e.key === "-") zoom(1 / 1.15);
    else if (e.key === "Home") fitView();
    else return;
    inspect();
    e.preventDefault();
  };
  new ResizeObserver(() => { dirty = true; }).observe(canvas);
}

// Simulation axis that points up on screen.
const upAxis = () => axes[config.axis].indexOf($("vertical").value);

function orbitView(aspect) {
  const { info, views } = scene;
  const [lx, ly, lz] = info, f = 2.8;
  // Cycle the axes so that the camera's Y is the chosen one. The extra turn keeps a level flow running left to right.
  const vertical = upAxis(), base = new Array(16).fill(0);
  for (let i = 0; i < 3; i++) base[4 * i + (i + vertical + 2) % 3] = 1;
  base[15] = 1;
  const rotation = (yaw, pitch) => new DOMMatrix(base).rotate(0, yaw + (vertical ? 0 : 90), 0).rotate(-pitch, 0, 0);
  if (!camera.fit) {
    const initial = rotation(-112, 16).inverse();
    let distance = 0;
    for (const x of [-lx/2, lx/2]) for (const y of [-ly/2, ly/2]) for (const z of [-lz/2, lz/2]) {
      const p = initial.transformPoint({ x, y, z });
      distance = Math.max(distance, p.z + f * Math.max(Math.abs(p.x) / (aspect * 0.85), Math.abs(p.y) / 0.74));
    }
    camera.fit = distance;
  }
  const distance = camera.fit / camera.zoom;
  const scale = 2 * distance / f;
  const eye = new DOMMatrix().translate(lx/2, ly/2, lz/2).multiply(rotation(camera.yaw, camera.pitch))
    .translate(camera.x * scale, camera.y * scale, distance);
  const near = camera.fit / 500, far = camera.fit * 6, zScale = far / (near - far);
  const proj = new DOMMatrix([f/aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, zScale, -1, 0, 0, near*zScale, 0]);
  const vp = proj.multiply(eye.inverse());
  views.set(vp.toFloat32Array());
  views.set(vp.inverse().toFloat32Array(), 16);
  views.set([eye.m41, eye.m42, eye.m43], 32);
}

function sectionView(section, aspect) {
  const { info, views, flags } = scene;
  const names = axes[config.axis], normal = names.indexOf(section);
  // Seen along the up axis, keep the flow horizontal.
  const vertical = upAxis();
  const up = vertical !== normal ? vertical : normal === 1 ? 0 : 1, right = 3 - normal - up;
  const available = Math.max(0.46, 1 - 220 / canvas.clientHeight);
  const span = Math.max(info[right] / (aspect * 0.9), info[up] / available) / slice.zoom;
  const at = info[normal] * +$("position").value / 100;
  // Map screen coordinates at depth zero directly onto the selected plane.
  const plane = new Array(16).fill(0);
  plane[right] = span * aspect / 2;
  plane[4 + up] = span / 2;
  plane[8 + normal] = 1;
  plane[12 + right] = info[right] / 2 + span * slice.x;
  plane[12 + up] = info[up] / 2 + span * (slice.y + 0.025);
  plane[12 + normal] = at;
  plane[15] = 1;
  views.set(new DOMMatrix(plane).inverse().toFloat32Array());
  views.set(plane, 16);
  if (cursor) views.set(cursor, 32);
  flags[45] = Math.max(1, Math.round(canvas.clientWidth / 25));
  flags[47] = Math.max(1, Math.round(canvas.clientHeight / 25));
  $("positionVal").value = $("position").value + "%";
  $("plane").textContent = section + " = " + +at.toPrecision(4) + " STL units  ·  " + names[right] + " →  " + names[up] + " ↑";
}

// Millimeters in a unit of length. STL files carry none, and CAD programs write millimeters. The built-in
// shapes are about one unit across and count as 10 cm, which also suits the Reynolds number they start with.
const mm = c => ["0", "1", "2"].includes(c.preset) ? 100 : 1;

// Factors from lattice units to m/s, Pa and 1/s. Sound crosses 0.577 cells per step, which fixes them all.
function realScale() {
  const speed = soundSpeed() / 0.57735;
  return { inlet: scene.info[14] * speed, speed, pressure: airDensity() * speed * speed, curl: speed / (scene.info[3] * mm(config) / 1000) };
}

function updateView() {
  const { info, views, flags, view } = scene;
  const speed = info[14], section = $("section").value;
  const ratio = Math.min(devicePixelRatio, 2, Math.sqrt(1700000 / Math.max(1, canvas.clientWidth * canvas.clientHeight)));
  const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
  const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
  if (!color || canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    color?.destroy();
    depth?.destroy();
    const texture = format => device.createTexture({
      size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT, sampleCount: 4,
    });
    color = texture(format);
    depth = texture("depth24plus");
    camera.fit = 0;
  }
  const volume = $("volume").checked, iso = $("iso").checked, mesh = $("mesh").value;
  const field = +$("field").value;
  const pulsed = pulsing();
  const max = [views[39], speed * (config.mode ? 2 : 1), pulsed ? 0.6 * speed : config.mode ? Math.max(speed * speed * info[20] ** 2, 1.2 * (scene.back ?? 0), scene.wind ** 2) : 1.5 * speed * speed][field] ?? speed * (config.mode ? 2 : 1);
  views[35] = max;
  flags.set([section ? 2 : volume, iso, field, TRAIL], 44);
  if (section) sectionView(section, width / height);
  else orbitView(width / height);
  views.set([scene.wind || speed, +$("threshold").value, +$("opacity").value, mesh === "solid" ? 1 : mesh === "glass" ? 0.2 : 0], 48);
  views[55] = mesh === "wire" ? 1 : 0;
  device.queue.writeBuffer(view, 0, views);

  const min = field === 2 ? -max : 0;
  const real = realScale();
  const unit = [real.speed, real.curl, real.pressure, real.curl][field];
  // Every field but speed has a root scale, on both sides of zero for pressure.
  const value = t => {
    const x = min ? 2 * t - 1 : t;
    return +(max * unit * (field ? x * Math.abs(x) : x)).toPrecision(3);
  };
  $("quantity").textContent = ["Speed · m/s", "Turbulence · 1/s · √ scale", "Relative pressure · Pa · √ scale", "Vortex strength · 1/s · √ scale"][field];
  $("low").textContent = value(0);
  $("mid").textContent = value(0.5);
  $("high").textContent = value(1);
  $("legend").classList.toggle("vorticity", field === 1 || field === 3);
  $("legend").classList.toggle("pressure", field === 2);
  $("legend").hidden = !(section || volume || iso || $("vectors").checked || $("particles").checked);
  $("threshold").title = "Isosurface at " + value(views[49]);
  $("threshold").setAttribute("aria-valuetext", $("threshold").title);
  dirty = false;
}

// One frame of flow: a few time steps, then the fields and trails that show them.
function simulate(s, enc, regrid, shown, visible = true) {
  s.ints[24] = shown;
  s.ints[14] = s.step;
  device.queue.writeBuffer(s.params, 0, s.sim);
  const cp = enc.beginComputePass();
  function dispatch(key, ...size) {
    cp.setPipeline(pipes[key]);
    cp.setBindGroup(0, s[key] || s.stages[s.step & 1][key]);
    cp.dispatchWorkgroups(...size);
  }
  if (regrid) {
    dispatch("score", ...s.groups);
    dispatch("regrid", 1);
    dispatch("remap", ...s.groups);
  }
  if (running()) {
    for (let i = 0; i < SUBSTEPS; i++) {
      if (s.capacity) {
        dispatch("advance_half", 8, s.capacity);
        dispatch("advance_full", 8, s.capacity);
      }
      dispatch("lbm", ...s.groups);
      if (s.capacity) dispatch("restrict_cells", 1, s.capacity);
      s.step++;
    }
  }
  if (visible) dispatch("vorticity", ...s.groups);
  if (visible && s.capacity) dispatch("detail_fields", 16, s.capacity);
  if (running()) dispatch("particle_step", Math.ceil(PARTICLES / 64));
  if (running() && s.measure) dispatch("measure", s.meters.length);
  cp.end();
  s.ready = true;
  if (running()) recordLoop(s, enc);
}

// A recording keeps the same fine blocks from its first picture to its last.
const regridDue = s => s.capacity && (!s.ready || (running() && !loop?.pictures && s.step > 0 && s.step % REGRID_STEPS === 0));

// The flow plays in slow motion. Each frame runs as many batches of steps as fit in it, at 22 to 33 frames a second.
const pace = { scene: null, batches: 1, frames: 0, since: 0, step: 0, speed: 0 };

function keepPace(s) {
  const now = performance.now();
  if (pace.scene !== s) Object.assign(pace, { scene: s, batches: s.step ? pace.batches : 1, frames: 0, speed: 0 });
  if (!pace.frames++) {
    pace.since = now;
    pace.step = s.step;
  }
  if (pace.frames <= 30) return;
  const each = (now - pace.since) / 30;
  pace.speed = (s.step - pace.step) / (now - pace.since) * 1000;
  pace.frames = 0;
  if (each > 45) pace.batches = Math.max(1, Math.floor(pace.batches * 33 / each));
  else if (each < 30) pace.batches = Math.max(pace.batches + 1, Math.floor(pace.batches * Math.min(1.5, 30 / each)));
}

// One picture of the scene.
function draw(s, enc) {
  const rp = enc.beginRenderPass({
    colorAttachments: [{ view: color.createView(), resolveTarget: ctx.getCurrentTexture().createView(),
      clearValue: [0, 0, 0, 0], loadOp: "clear", storeOp: "discard" }],
    depthStencilAttachment: { view: depth.createView(), depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "discard" },
  });
  function layer(key, count, instances = 1, vertexBuffer) {
    rp.setPipeline(pipes[key]);
    rp.setBindGroup(0, s[key]);
    if (vertexBuffer) rp.setVertexBuffer(0, vertexBuffer);
    rp.draw(count, instances);
  }
  if ($("section").value) {
    layer("volume", 3);
    if ($("vectors").checked) layer("vectors", 6, s.flags[45] * s.flags[47]);
  } else {
    const mesh = $("mesh").value;
    if ($("volume").checked || $("iso").checked) layer("volume", 3);
    if (mesh === "solid") layer("solid", s.vertices, 1, s.mesh);
    if ($("particles").checked) layer("particles", (TRAIL - 1) * 2, PARTICLES);
    if ($("vectors").checked) layer("vectors", 6, s.vectorCount);
    if (mesh === "glass" || mesh === "wire") layer("shell", s.vertices, 1, s.mesh);
    layer("line", s.lineCount, 1, s.lines);
    if (s.capacity && $("blocks").checked) rp.draw(24, s.capacity, 0, 1);
  }
  rp.end();
}

// Pictures the graphics card has not finished. A recording draws nothing, so the screen does not hold it back
// and the queue would grow until everything freezes. Firefox reports late, so a limit of two is too slow there.
let unfinished = 0;

function frame() {
  if (stopped) return;
  const s = scene;
  if (s && (playing || dirty) && unfinished < 8) {
    const field = +$("field").value;
    if (loop?.done) replayLoop(s);
    if (running()) {
      keepPace(s);
      for (let i = 1; i < pace.batches && running(); i++) {
        const enc = device.createCommandEncoder();
        drive(s);
        simulate(s, enc, regridDue(s), field, false);
        device.queue.submit([enc.finish()]);
      }
    } else pace.frames = 0;
    const live = running(), recording = loop && !loop.done;
    if (live) drive(s);
    const size = color;
    if (dirty) updateView();
    const enc = device.createCommandEncoder();
    const regrid = regridDue(s);
    const canRead = s.stats.mapState === "unmapped";
    const readCount = s.capacity && canRead && (live || regrid);
    const sample = canRead && cursor;
    const readInlet = canRead && live && config.mode;
    // A zoom or plane change can arrive while a paused frame is still reading back.
    if (cursor && !canRead && !playing) dirty = true;
    if (live || !s.ready || s.ints[24] !== field) {
      simulate(s, enc, regrid, field, !recording);
      if (readCount) enc.copyBufferToBuffer(s.grid, 0, s.stats, 0, 16);
    }
    if (sample) {
      const cp = enc.beginComputePass();
      cp.setPipeline(pipes.sample_point);
      cp.setBindGroup(0, s.sample_point);
      cp.dispatchWorkgroups(1);
      cp.end();
      enc.copyBufferToBuffer(s.point, 0, s.stats, 16, 16);
    }
    const readRecord = live && s.measure && s.recordRead.mapState === "unmapped";
    if (readRecord) enc.copyBufferToBuffer(s.record, 0, s.recordRead, 0, s.record.size);
    if (readInlet) enc.copyBufferToBuffer(s.moments, s.inletCell * 16, s.stats, 32, 16);
    // The last picture stays behind the banner, which leaves the whole graphics card to the recording.
    // A new window size clears it.
    if (!recording || color !== size) draw(s, enc);
    device.queue.submit([enc.finish()]);
    unfinished++;
    device.queue.onSubmittedWorkDone().then(() => unfinished--, () => {});
    if (readRecord) readMeters(s, s.step / SUBSTEPS - 1);
    if (readCount || sample || readInlet) {
      s.stats.mapAsync(GPUMapMode.READ).then(() => {
        const data = s.stats.getMappedRange();
        const [count] = new Uint32Array(data);
        const [speed, curl, pressure, fluid] = new Float32Array(data, 16, 4);
        const density = new Float32Array(data, 32)[3];
        s.stats.unmap();
        if (scene !== s) return;
        if (readInlet) {
          // Average out pressure waves while the flow settles.
          s.back = (s.back ?? 0) + 0.05 * ((density - 1) / 3 - (s.back ?? 0));
          if ($("field").value === "2") dirty = true;
        }
        if (readCount) $("active").value = count + " / " + s.capacity;
        if (cursor && sample !== cursor) { dirty = true; return; }
        if (sample && cursor) {
          $("hint").hidden = fluid >= 0;
          $("reading").hidden = fluid < 0;
          const real = realScale();
          const number = x => (x && Math.abs(x) < 0.0001 ? x.toExponential(2) : +x.toPrecision(3)).toString().padStart(10);
          $("reading").textContent = fluid < 0.5 ? "Outside fluid" :
            "Speed    " + number(speed * real.speed) + " m/s" +
            (field === 3 ? "\nVortex   " : "\nTurbulent") + number(curl * real.curl) + " 1/s" +
            "\nPressure " + number(pressure * real.pressure) + " Pa";
        }
      }).catch(err => { if (scene === s && !stopped) fail(err); });
    }
    $("steps").textContent = (loop?.done ? "Replay" : "Step " + s.step.toLocaleString());
    if (pulsing()) showSpeed(s);
    else showAir(s);
  }
  requestAnimationFrame(frame);
}

// ---- Sequencer: when and how hard each inlet blows ----

// Rows are kept per port, so they survive rebuilds. Delay is in degrees of the crank or of the cycle.
const sequence = { source: 0, kind: 4, columns: 4, rate: 3000, width: 1, celsius: 500, cylinder: 250, level: 1, rows: new Map() };
// Only pulses have a temperature of their own.
const celsius = () => pulsing() ? sequence.celsius : 20;
const soundSpeed = () => Math.sqrt(1.4 * 287 * (celsius() + 273.15));
const airDensity = () => 101325 / (287 * (celsius() + 273.15));
const cycleDegrees = () => sequence.kind === 4 ? 720 : 360;
const cyclesPerSecond = () => sequence.kind ? sequence.rate / 60 / (sequence.kind / 2) : sequence.rate;
const cycleSteps = () => soundSpeed() / (0.57735 * scene.info[3] * mm(config) / 1000 * cyclesPerSecond());

const VALVE = 0.4653;
// Peak speed in m/s that pushes one cylinder of gas out in one pulse. The gas was drawn in at 20 °C and has expanded.
const pulseSpeed = (cylinder, celsius, area, seconds) => cylinder * 1000 * (celsius + 273.15) / 293.15 / (area * seconds * VALVE) / 1000;
// Cells per step an inlet can blow at before the density reaches its limit of 2. A speaker holds its speed, which squeezes more.
const maxDrive = () => config.drive === 2 ? 0.25 : 0.36;
// What drives the inlets: 0 steady air, 1 pulses, 2 a speaker, 3 a two-stroke and 4 a four-stroke engine.
const pulsing = () => config.mode === 2 && config.drive > 0;
const engine = () => config.mode === 2 && config.drive > 2;
// Peak speed of pulses and speakers at a volume of 100%, in cells per step: 10% of the speed of sound.
const PULSE = 0.06;
// Settings a source starts with. The rate is in rpm for engines, else in Hz. A valve stays open for 240° or 180°.
const starts = {
  1: { title: "Pulses", kind: 0, columns: 8, rate: 50, celsius: 20, width: 1, rates: [1, 2000] },
  2: { title: "Speaker", kind: 0, columns: 1, rate: 50, celsius: 20, width: 1, rates: [1, 2000] },
  3: { title: "2-stroke engine", kind: 2, columns: 2, rate: 6000, celsius: 500, width: 1, rates: [300, 20000] },
  4: { title: "4-stroke engine", kind: 4, columns: 4, rate: 6000, celsius: 500, width: 4 / 3, rates: [300, 20000] },
};

// An engine pushes out the same gas per pulse at any speed, so the air has to move faster as the pulses get shorter.
// Returns the share of the gas that gets through.
function setPulseSpeed() {
  const inlets = scene.meters.filter(m => m.slot >= 0), size = m => m.trim * m.area;
  for (const m of inlets) m.gain = engine() ? Math.min(...inlets.map(size)) / size(m) : 1;
  if (!pulsing()) { scene.setSpeed(scene.speed); return 1; }
  const seconds = sequence.width / sequence.columns / cyclesPerSecond();
  const u = sequence.level * (engine() ? pulseSpeed(sequence.cylinder, sequence.celsius, Math.min(...inlets.map(size)), seconds) * 0.57735 / soundSpeed() : PULSE);
  const share = Math.min(1, maxDrive() / Math.max(...inlets.map(m => m.trim * m.gain)) / u);
  scene.setSpeed(u * share);
  return share;
}

// Air speed of an inlet as a share of the inlet speed, at a point of the cycle from 0 to 1.
function strength(row, cycle) {
  return row.volume * signal(row.on, (cycle - row.delay / cycleDegrees()) * sequence.columns, sequence.width, config.drive === 2, engine());
}

function drive(s) {
  if (!pulsing()) return;
  s.cycle += SUBSTEPS / cycleSteps();
  s.inletPorts.forEach((id, slot) => {
    const row = sequence.rows.get(id), m = s.meters.find(m => m.id === id);
    s.sim[31 + 4 * slot] = s.info[14] * m.gain * m.trim * strength(row, s.cycle);
    const at = (s.cycle - row.delay / cycleDegrees()) % 1, now = Math.floor((at + 1) % 1 * sequence.columns);
    if (row.now !== now) {
      row.cells[row.now]?.classList.remove("now");
      row.cells[now]?.classList.add("now");
      row.now = now;
    }
  });
}

// Inlets take turns: in the usual 1-3-4-2 order for four on a four-stroke, else evenly spread.
function resetRows() {
  const ids = scene.inletPorts, n = sequence.columns;
  ids.forEach((id, i) => {
    const row = { on: new Array(n).fill(config.drive === 2), delay: 0, volume: 1 };
    // Speakers play together.
    if (config.drive !== 2) {
      if (n % ids.length === 0) row.on[(ids.length === 4 && sequence.kind === 4 ? [0, 3, 1, 2][i] : i) * n / ids.length] = true;
      else {
        row.on[0] = true;
        row.delay = Math.round(cycleDegrees() * i / ids.length);
      }
    }
    sequence.rows.set(id, row);
  });
}

function buildSequencer() {
  const ids = scene.inletPorts, table = $("sequence");
  const shown = pulsing(), start = starts[config.drive];
  $("timing").hidden = !shown;
  $("timing").disabled = false;
  if (!shown) return;
  if (sequence.source !== config.drive) {
    const { kind, columns, rate, celsius, width } = start;
    Object.assign(sequence, { source: config.drive, kind, columns, rate, celsius, width });
    resetRows();
  }
  if (ids.some(id => sequence.rows.get(id)?.on.length !== sequence.columns) || sequence.count !== ids.length) resetRows();
  sequence.count = ids.length;
  table.replaceChildren();
  const element = (tag, parent, props = {}) => Object.assign(parent.appendChild(document.createElement(tag)), props);
  const head = element("tr", table);
  const unit = sequence.kind ? "crank degrees" : "degrees of the cycle";
  element("th", head, { textContent: "Inlet" });
  element("th", head, { textContent: sequence.kind ? "Stroke" : "Step", colSpan: sequence.columns });
  element("th", head, { textContent: "Delay °", title: "Later by this many " + unit });
  element("th", head, { textContent: "Share %", title: "Strength of this inlet, as a share of the volume above" });
  ids.forEach((id, slot) => {
    const row = sequence.rows.get(id), line = element("tr", table), name = scene.names[id];
    const label = element("th", line, { textContent: id + 1, title: name, className: "key" });
    label.style.setProperty("--key", sourceColor(slot));
    row.now = -1;
    row.cells = row.on.map((on, k) => {
      const box = element("input", element("td", line), { type: "checkbox", checked: on });
      box.setAttribute("aria-label", name + ", " + (sequence.kind ? "stroke " : "step ") + (k + 1));
      box.onchange = () => { row.on[k] = box.checked; showTiming(); };
      return box;
    });
    for (const [key, max, scale] of [["delay", cycleDegrees(), 1], ["volume", 100, 0.01]]) {
      const input = element("input", element("td", line), { type: "number", min: 0, max, step: "any", required: true, value: Math.round(row[key] / scale) });
      input.setAttribute("aria-label", name + ", " + key);
      input.onchange = () => { if (input.reportValidity()) { row[key] = input.value * scale; showTiming(); } };
    }
  });
  $("source").textContent = start.title;
  $("columns").value = sequence.columns;
  $("columnsRow").hidden = $("cylinderRow").hidden = false;
  $(sequence.kind ? "columnsRow" : "cylinderRow").hidden = true;
  $("pattern").firstElementChild.textContent = sequence.kind ? "Firing order" : "Pattern";
  $("rateLabel").textContent = sequence.kind ? "Engine speed · rpm" : "Frequency · Hz";
  [$("rate").min, $("rate").max] = start.rates;
  [$("rateSlide").min, $("rateSlide").max] = start.rates.map(Math.log10);
  $("celsius").value = sequence.celsius;
  $("cylinder").value = sequence.cylinder;
  $("width").value = sequence.width;
  $("widthLabel").textContent = sequence.kind ? "Exhaust valve open" : "Pulse length";
  showTiming();
}

function showTiming() {
  endLoop();
  $("widthVal").value = sequence.kind ? Math.round(180 * sequence.width) + "°" : Math.round(100 * sequence.width) + "%";
  $("rate").value = sequence.rate;
  $("rateSlide").value = Math.log10(sequence.rate);
  $("level").value = 100 * sequence.level;
  $("levelVal").value = Math.round(100 * sequence.level) + "%";
  const share = setPulseSpeed();
  const steps = cycleSteps(), scale = soundSpeed() / 0.57735, rate = cyclesPerSecond();
  // Air pushed in over a cycle. Square millimeters times m/s is cm³ per second.
  let pulses = 0;
  const volumes = scene.meters.filter(m => m.slot >= 0).map(m => {
    const row = sequence.rows.get(m.id);
    let sum = 0;
    for (let i = 0; i < 720; i++) sum += Math.max(0, strength(row, i / 720)) / 720;
    pulses += row.on.filter((on, k) => on && (row.on.every(Boolean) ? !k : !row.on.at(k - 1))).length;
    return +(sum * scene.info[14] * scale * m.gain * m.trim * m.area / rate).toPrecision(3);
  });
  const digits = x => +x.toPrecision(3);
  $("cycleNote").textContent = (sequence.kind ? "Each cylinder fires " + digits(rate) + " times a second, " + digits(rate * pulses) + " pulses in all. " : "A cycle takes " + digits(1000 / rate) + " ms. ") +
    "Air goes in at up to " + Math.round(scene.info[14] * scale) + " m/s, per cycle and inlet " + [...new Set(volumes)].join(", ") + " cm³.";
  // Shorter pulses than this are too coarse in time and as waves on the grid.
  const short = steps / sequence.columns * Math.min(1, sequence.width) < 40;
  const warnings = [];
  if (share < 0.995) warnings.push("The ports are full: only " + Math.round(100 * share) + "% of the air gets in. It is held at " +
    Math.round(scene.info[14] * scale) + " m/s, the fastest the solver can handle");
  else if (scene.info[14] > 0.2) warnings.push("The gas enters at up to " + Math.round(100 * scene.info[14] / 0.57735) + "% of the speed of sound, where pressures are only rough");
  if (short) warnings.push("Pulses this short are too fast for the grid. Lower the rate or use a finer grid");
  $("cycleWarning").hidden = !warnings.length;
  $("cycleWarning").textContent = warnings.join(". ");
  dirty = true;
}

function sequencerControls() {
  $("columns").onchange = e => {
    if (!e.target.reportValidity()) return;
    sequence.columns = +e.target.value;
    resetRows();
    buildSequencer();
  };
  for (const id of ["rate", "celsius", "cylinder"]) $(id).onchange = e => {
    if (!e.target.reportValidity()) return;
    sequence[id] = +e.target.value;
    showTiming();
  };
  $("record").onclick = () => startLoop().catch(fail);
  showLoop();
  $("rateSlide").oninput = e => { sequence.rate = +(10 ** e.target.value).toPrecision(2); showTiming(); };
  $("level").oninput = e => { sequence.level = e.target.value / 100; showTiming(); };
  $("width").oninput = e => { sequence.width = +e.target.value; showTiming(); };
}

function showRoles() {
  $("roles").replaceChildren(...scene.names.map((name, id) => {
    const label = document.createElement("label"), text = document.createElement("span"), select = document.createElement("select");
    const slot = scene.inletPorts.indexOf(id), closed = hasPort(config.closed, id);
    label.className = "row";
    text.className = "key";
    text.textContent = name;
    text.style.setProperty("--key", slot >= 0 ? sourceColor(slot) : closed ? "#405369" : "#eaf1fa");
    select.id = "role" + id;
    select.dataset.port = id;
    // shortcut: roles are one bit per port, so ports after the 32nd stay outlets. Send a list if parts need more.
    select.disabled = id > 31;
    select.append(new Option("Inlet", "in"), new Option("Outlet", "out"), new Option("Closed", "closed"));
    select.value = slot >= 0 ? "in" : closed ? "closed" : "out";
    label.append(text, select);
    return label;
  }));
}

// ---- Meters: flow and pressure at each open port over time ----

function readMeters(s, frame) {
  s.recordRead.mapAsync(GPUMapMode.READ).then(() => {
    const data = new Float32Array(s.recordRead.getMappedRange());
    const n = s.meters.length;
    // Start over rather than close up a gap, which would shift the pulses in time.
    if (frame - s.seen > WINDOW) for (const m of s.meters) m.flow.length = m.pressure.length = 0;
    for (let k = Math.max(s.seen + 1, frame - WINDOW + 1); k <= frame; k++) s.meters.forEach((m, i) => {
      m.flow.push(data[2 * (k % WINDOW * n + i)]);
      m.pressure.push(data[2 * (k % WINDOW * n + i) + 1]);
    });
    s.seen = frame;
    s.recordRead.unmap();
    const keep = Math.max(meterSpan(), meterWindow());
    for (const m of s.meters) for (const list of [m.flow, m.pressure]) if (list.length > 2 * keep) list.splice(0, list.length - keep);
    if (scene === s) drawMeters();
  }).catch(err => { if (scene === s && !stopped) fail(err); });
}

// Frames averaged for the figures: a whole cycle, so that pulses do not make them wander.
const meterSpan = () => Math.max(2, Math.round((pulsing() ? cycleSteps() : 1500) / SUBSTEPS));

// Frames the curves cover. A fixed time for engines, so that the pulses close up as the engine speeds up.
const meterWindow = () => engine() ? Math.max(2, Math.round(0.08 * cyclesPerSecond() * cycleSteps() / SUBSTEPS)) : 2 * meterSpan();

function buildMeters() {
  $("meters").hidden = !scene.meters.length;
  $("meterRows").replaceChildren(...scene.meters.map(m => {
    const row = document.createElement("div"), head = document.createElement("div"), name = document.createElement("span");
    const color = m.slot >= 0 ? sourceColor(m.slot) : "#eaf1fa";
    m.color = color;
    m.text = document.createElement("span");
    m.canvas = document.createElement("canvas");
    head.className = "row";
    name.className = "key";
    name.style.setProperty("--key", color);
    name.textContent = scene.names[m.id].split(" · ")[0] + (m.slot >= 0 ? " in" : " out");
    m.text.className = "mono";
    head.append(name, m.text);
    row.append(head, m.canvas);
    m.canvas.onpointermove = e => { meterAt = e.offsetX / m.canvas.clientWidth; drawMeters(); };
    m.canvas.onpointerleave = () => { meterAt = null; drawMeters(); };
    return row;
  }));
}

let meterAt = null;

function drawMeters() {
  const meters = scene.meters, real = realScale(), span = meterSpan(), wide = meterWindow(), pressure = $("meterField").value === "pressure";
  if (!meters.length || !meters[0].flow.length) return;
  // Square millimeters times m/s is a thousandth of a liter per second.
  const flowOf = (m, u) => (m.slot >= 0 ? -u : u) * real.speed * m.area / 1000;
  const unit = pressure ? " Pa" : " L/s";
  const series = meters.map(m => pressure ? m.pressure.slice(-wide).map(p => p * real.pressure) : m.flow.slice(-wide).map(u => flowOf(m, u)));
  const peak = Math.max(1e-9, ...series.map(list => list.reduce((a, x) => Math.max(a, Math.abs(x)), 0)));
  const show = x => +(Math.abs(x) < peak / 1000 ? 0 : x).toPrecision(3);
  const mean = (list, map = x => x) => list.reduce((a, x) => a + map(x), 0) / list.length;
  const out = meters.map(m => m.slot >= 0 ? 0 : Math.max(0, mean(m.flow.slice(-span)) * m.area)), total = out.reduce((a, x) => a + x, 0);
  $("meterScale").textContent = "±" + show(peak) + unit + " · last " + (engine() ? "80 ms" : pulsing() ? "two cycles" : (wide * SUBSTEPS).toLocaleString() + " steps");
  meters.forEach((m, i) => {
    const list = series[i], recent = (pressure ? m.pressure.slice(-span).map(p => p * real.pressure) : m.flow.slice(-span).map(u => flowOf(m, u))), { canvas } = m;
    if (meterAt != null) m.text.textContent = show(list[Math.max(0, Math.min(list.length - 1, Math.floor(list.length - wide + meterAt * wide)))]) + unit;
    else if (config.drive === 2 && !pressure) m.text.textContent = "±" + show(recent.reduce((a, x) => Math.max(a, Math.abs(x)), 0)) + unit;
    else if (pressure) m.text.textContent = show(Math.min(...recent)) + " to " + show(Math.max(...recent)) + unit;
    else {
      const back = mean(recent, x => Math.max(0, -x)), forth = mean(recent, x => Math.max(0, x));
      m.text.textContent = show(mean(recent)) + unit + (m.slot < 0 && total > 0 ? " · " + Math.round(100 * out[i] / total) + "%" : "") +
        (back > 0.01 * forth ? " · back " + Math.round(100 * back / Math.max(forth + back, 1e-9)) + "%" : "");
    }
    const ratio = Math.min(devicePixelRatio, 2), w = Math.round(canvas.clientWidth * ratio), h = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
    const c = canvas.getContext("2d");
    c.clearRect(0, 0, w, h);
    c.fillStyle = "#273443";
    c.fillRect(0, h / 2, w, 1);
    if (meterAt != null) c.fillRect(meterAt * w, 0, 1, h);
    c.strokeStyle = m.color;
    c.lineWidth = 2 * ratio;
    c.lineJoin = "round";
    c.beginPath();
    const every = Math.max(1, Math.floor(wide / 2 / w));
    for (let k = 0; k < list.length; k += every) c.lineTo((k + wide - list.length) / wide * w, h / 2 - list[k] / peak * (h / 2 - 2 * ratio));
    c.stroke();
  });
}

// ---- Loop: one settled cycle, recorded and repeated at up to the real speed ----

const LOOP_PICTURES = 48, LOOP_BYTES = 2 ** 30, LOOP_TRIES = 8;
// done: it plays. pictures: it records. Neither: it waits until the cycles repeat.
let loop = null;
const running = () => playing && !loop?.done;

// What each port did over the last cycle. The same twice in a row means that the air has settled.
function lastCycle(s) {
  const span = meterSpan();
  if (s.meters.some(m => m.flow.length < span)) return null;
  return s.meters.map(m => {
    const list = m.flow.slice(-span);
    return [list.reduce((a, x) => a + x, 0) / span, Math.min(...list), Math.max(...list)].map(u => u * m.area);
  });
}

function change(a, b) {
  if (!a || !b) return Infinity;
  const peak = Math.max(1e-9, ...b.flat().map(Math.abs));
  return Math.max(...b.flat().map((x, i) => Math.abs(x - a.flat()[i]))) / peak;
}

async function startLoop() {
  if (loop?.done) { $("toggle").click(); return; }
  if (loop) { endLoop(); return; }
  if (!$("loopTime").reportValidity()) return;
  const s = scene, size = s.moments.size + s.trails.size;
  const count = Math.max(8, Math.min(LOOP_PICTURES, Math.floor(LOOP_BYTES / size)));
  $("record").disabled = true;
  device.pushErrorScope("out-of-memory");
  // One more than the cycle has, to go on from where the live run stopped.
  const buffers = Array.from({ length: count + 1 }, () =>
    device.createBuffer({ label: "loop", size, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }));
  const failed = await device.popErrorScope();
  $("record").disabled = false;
  if (failed || scene !== s) {
    buffers.forEach(b => b.destroy());
    if (failed) $("loopNote").textContent = "The graphics card has too little free memory to record. Use a coarser grid.";
    return;
  }
  loop = { scene: s, buffers, count, from: s.cycle, last: lastCycle(s), tries: 0, off: Infinity, pictures: 0, done: false };
  if (!playing) $("toggle").click();
  showLoop();
}

function copyLoop(s, enc, k, back) {
  const store = loop.buffers[k], split = s.moments.size;
  if (back) {
    enc.copyBufferToBuffer(store, 0, s.moments, 0, split);
    enc.copyBufferToBuffer(store, split, s.trails, 0, s.trails.size);
  } else {
    enc.copyBufferToBuffer(s.moments, 0, store, 0, split);
    enc.copyBufferToBuffer(s.trails, 0, store, split, s.trails.size);
  }
}

// Runs after each batch of steps.
function recordLoop(s, enc) {
  if (loop?.scene !== s) return;
  const passed = s.cycle - loop.from;
  if (loop.pictures) {
    if (passed >= 1) {
      copyLoop(s, enc, loop.count);
      Object.assign(loop, { done: true, time: 0, then: performance.now(), shown: -1, frames: 60 });
      $("speedSlide").value = 0;
      showLoop();
    } else if (passed * loop.count >= loop.pictures) copyLoop(s, enc, loop.pictures++);
  } else if (passed >= 1) {
    const now = lastCycle(s);
    loop.off = change(loop.last, now);
    loop.last = now;
    loop.from = s.cycle;
    if (loop.off < 0.03 || ++loop.tries === LOOP_TRIES) copyLoop(s, enc, loop.pictures++);
  }
}

// Whole cycles, so that the animation starts over without a jump.
const loopCycles = () => Math.max(1, Math.round($("loopTime").value * cyclesPerSecond()));

function replayLoop(s) {
  const now = performance.now(), passed = (now - loop.then) / 1000, rate = cyclesPerSecond();
  loop.then = now;
  if (!playing) return;
  loop.frames += 0.05 * (1 / Math.max(passed, 0.001) - loop.frames);
  loop.time = (loop.time + passed * 10 ** $("speedSlide").value) % (loopCycles() / rate);
  const k = Math.min(loop.count - 1, Math.floor(loop.time * rate % 1 * loop.count));
  if (k === loop.shown) return;
  loop.shown = k;
  const enc = device.createCommandEncoder();
  copyLoop(s, enc, k, true);
  device.queue.submit([enc.finish()]);
  // The fields on screen are out of date.
  s.ints[24] = 99;
}

function endLoop() {
  if (!loop) return;
  const { scene: s, buffers, done } = loop;
  if (done && scene === s) {
    const enc = device.createCommandEncoder();
    copyLoop(s, enc, loop.count, true);
    device.queue.submit([enc.finish()]);
  }
  s.ints[24] = 99;
  buffers.forEach(b => b.destroy());
  loop = null;
  dirty = true;
  showLoop();
}

function showLoop() {
  $("record").textContent = !loop ? "Record" : !loop.done ? "Cancel" : playing ? "Stop" : "Play";
  $("banner").hidden = !loop || loop.done;
  $("speedSlide").disabled = !loop?.done;
  if (!loop) $("loopNote").textContent = "Records the flow once it repeats, then plays it at the real speed.";
}

// How fast the picture really moves, next to the rate that is being calculated.
function showSpeed(s) {
  const digits = x => +x.toPrecision(2), rate = cyclesPerSecond();
  // Steps in a second of real time, against the steps done in one.
  const live = pace.scene === s ? pace.speed / (rate * cycleSteps()) : 0;
  const speed = loop?.done ? 10 ** $("speedSlide").value : live;
  if (!loop?.done && live) $("speedSlide").value = Math.log10(live);
  const unit = sequence.kind ? " rpm" : " Hz";
  $("speedVal").textContent = "Simulated at " + sequence.rate.toLocaleString() + unit + ", displayed at " +
    (!speed ? "…" : speed > 0.995 ? "the real speed" : digits(speed * sequence.rate).toLocaleString() + unit);
  if (!loop) return;
  const cycle = live ? 1 / rate / live : 0, passed = s.cycle - loop.from;
  if (loop.done) {
    const each = loop.frames / rate / speed;
    $("loopNote").textContent = loop.time.toFixed(2) + " of " + digits(loopCycles() / rate) + " s · " + loopCycles() + (loopCycles() > 1 ? " cycles." : " cycle.") +
      (each < 8 ? " The screen only shows about " + digits(each) + " pictures per cycle at this speed. Slow it down to follow single pulses." : "") +
      (loop.off < 0.03 ? "" : " The flow had not fully settled: the last two cycles differ by " + (loop.off < 9 ? Math.round(100 * loop.off) + "%." : "an unknown amount."));
  } else $("loopNote").textContent = (loop.pictures ? "Recording" : "Waiting until the flow repeats, cycle " + (loop.tries + 1) + " of at most " + LOOP_TRIES) +
    (live ? " · " + Math.ceil((1 - passed) * cycle) + " s left" + (loop.pictures ? "" : " in this cycle") : "") +
    (loop.off < 9 && !loop.pictures ? " · last change " + Math.round(100 * loop.off) + "%" : "");
}

const turns = ["turnX", "turnY", "turnZ"];
const fields = ["axis", "mode", "up", "down", "side", ...turns, "inlet", "wind", "grid", "budget", "re", "inPort", "outPort", "drive"];

function showStatus(message, error = false) {
  $("status").classList.toggle("error", error);
  $("status").textContent = message;
}

function fail(err) {
  stopped = true;
  showStatus(err.message, true);
  $("setup").disabled = $("display").disabled = $("timing").disabled = $("toggle").disabled = $("restart").disabled = true;
  worker?.terminate();
  console.error(err);
}

function showSpace() {
  for (const id of ["up", "down", "side"]) $(id + "Val").value = (+$(id).value).toFixed(2) + "×";
  $("cellSize").textContent = "In part lengths. One cell is " + +scene.info[3].toPrecision(3) + " STL units.";
}

// Slider values are in cells per step, as the solver counts.
const kmh = u => Math.round(3.6 * u * realScale().speed);

function showWind() {
  $("windVal").value = kmh(+$("wind").value) + " km/h";
}

function showInlet() {
  $("speed").value = kmh(+$("inlet").value);
}

// How fast the air moves past the part in the picture. It follows the slider, since the slow motion stays the same.
function showAir(s) {
  if (!pace.speed || pace.scene !== s) return;
  const slower = soundSpeed() / (0.57735 * s.info[3] * mm(config) / 1000 * pace.speed);
  $("shownRow").textContent = "Simulated at " + kmh(s.info[14]) + " km/h, displayed at " + +(kmh(s.info[14]) / slower).toPrecision(2) + " km/h";
}

function clearReading() {
  cursor = null;
  $("marker").hidden = true;
  $("reading").hidden = true;
  $("hint").hidden = false;
}

function showViewControls() {
  clearReading();
  const section = !!$("section").value;
  canvas.classList.toggle("section", section);
  $("plane").hidden = $("positionRow").hidden = !section;
  $("layers").hidden = section;
  $("vectorLabel").textContent = section ? "In-plane velocity vectors" : "Velocity vectors";
  $("hint").textContent = section ? "Point to inspect  ·  Drag to pan  ·  Scroll to zoom" :
    "Drag to orbit  ·  Shift + drag to pan  ·  Scroll to zoom";
  canvas.setAttribute("aria-label", (section ? "Flow section. Point or tap to inspect. Drag or use arrow keys to pan." :
    "3D flow. Drag or use arrow keys to orbit. Hold Shift to pan.") + " Scroll or press plus and minus to zoom.");
}

function showTurn() {
  for (const id of turns) $(id + "Val").value = $(id).value + "°";
}

function showSettings(live) {
  // Leave the sliders alone while the user is still turning the part.
  for (const id of fields) if (!live || ![...turns, "inlet"].includes(id)) $(id).value = config[id];
  $("axis").value = config.axis + (config.reverse ? 3 : 0);
  showTurn();
  $("preset").value = config.preset;
  $("gridVal").value = config.grid + "";
  showInlet();
  const minima = [[0.2, 0.3, 0.15], [0.04, 0.04, 0.04], [0.2, 0.2, 0.2]][config.mode];
  showWind();
  $("windRow").hidden = config.mode !== 2;
  $("axisRow").hidden = config.mode === 1 || config.mode === 2 && !config.wind;
  $("inletRow").hidden = $("shownRow").hidden = pulsing();
  $("speedLabel").textContent = config.mode ? "Air speed at the inlet · km/h" : "Air speed · km/h";
  $("pair").hidden = config.mode === 2;
  $("roles").hidden = $("driveRow").hidden = config.mode !== 2;
  showRoles();
  ["up", "down", "side"].forEach((id, i) => { $(id).min = minima[i]; $(id).value = config[id]; });
  showSpace();
  $("setup").disabled = $("restart").disabled = false;
}

// Turns the part while the air keeps moving. Slider moves during a rebuild collapse into the next one.
function turnPart() {
  showTurn();
  if (turning || !scene || $("setup").disabled) { turnAgain = true; return; }
  turning = true;
  turnAgain = false;
  worker.postMessage({ config: { ...config, grid: config.base ?? config.grid, ...Object.fromEntries([...turns, "inlet"].map(id => [id, +$(id).value])) }, live: true });
}

// Parts that come with the site load like the user's own files.
async function loadPart(option) {
  $("setup").disabled = $("restart").disabled = true;
  showStatus("Downloading the part…");
  try {
    const res = await fetch("../parts/" + option.value + ".gz");
    if (!res.ok) throw Error(res.status);
    const stl = await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).blob();
    rebuild("stl", new File([stl], option.text), option.value);
  } catch {
    showSettings();
    showStatus("The part could not be downloaded.", true);
  }
}

function rebuild(source, file = source === "stl" ? $("stl").files[0] : null, part = "file") {
  if (turns.includes(source) || source === "inlet") return;
  if (source === "stl" && !file) return;
  for (const id of fields) if (!$(id).reportValidity()) return;
  const c = Object.fromEntries(fields.map(id => [id, +$(id).value]));
  // The last three choices are the same axes the other way.
  c.reverse = c.axis > 2;
  c.axis %= 3;
  c.vertical = $("vertical").selectedIndex;
  c.level = c.vertical === 1 ? 2 : 1;
  c.inlets = config?.inlets ?? 0;
  c.closed = config?.closed ?? 0;
  if (source.startsWith?.("role")) {
    const roles = [...$("roles").querySelectorAll("select")], set = role => roles.reduce((sum, r) => r.value === role ? sum + 2 ** r.dataset.port : sum, 0);
    c.inlets = set("in");
    c.closed = set("closed");
    if (!c.inlets) {
      showRoles();
      showStatus("At least one port has to be an inlet.", true);
      return;
    }
    c.inPort = 31 - Math.clz32(c.inlets & -c.inlets);
  }
  const preset = source === "preset" ? +$("preset").value : null;
  c.preset = file ? part : $("preset").value;
  c.name = file ? file.name : preset != null ? $("preset").selectedOptions[0].text : config.name;
  if (preset != null || file) for (const id of turns) c[id] = 0;
  if (preset != null) {
    c.mode = preset === 1 ? 1 : 0;
    c.axis = [c.level, 2, 0][preset];
    c.reverse = false;
  }
  // A new part starts from Z, whatever the last one used.
  if (file && file.name !== config.name) Object.assign(c, { axis: 2, reverse: false });
  // The worker falls back to external flow when a file has no usable ports.
  if (file) c.mode = 2;
  else if (!c.mode && (source === "inPort" || source === "outPort")) c.mode = 1;
  // Start from the chosen grid again if it was only refined for the last box.
  if (config?.base && c.grid === config.grid) c.grid = config.base;
  if (preset != null || file || c.mode !== config.mode) {
    [c.up, c.down, c.side] = padding(c.mode);
    c.fit = c.mode > 0;
    c.inlet = 0.06;
  }
  if ((source === "axis" && c.axis !== config.axis) || preset != null || file) {
    c.inPort = c.outPort = -1;
    c.inlets = c.closed = 0;
  } else if (c.inPort === c.outPort && c.mode === 1) {
    if (source === "inPort") c.outPort = config.inPort;
    else c.inPort = config.outPort;
  }
  $("setup").disabled = $("restart").disabled = true;
  $("stl").value = "";
  showStatus(file ? "Reading STL and detecting openings…" : "Building flow domain…");
  worker.postMessage({ config: c, file, preset });
}

async function receive(data) {
  if (stopped) return;
  if (data.live) turning = false;
  if (data.error) {
    if (!scene) throw Error(data.error);
    showSettings(data.live);
    showStatus(data.error, true);
    if (turnAgain) turnPart();
    return;
  }
  if (data.shaders) await buildPipelines(data.shaders);
  const next = upload(data);
  const { info, ports, dims } = data;
  const c = data.config;
  if (!scene || c.name !== config.name || c.mode !== config.mode || c.axis !== config.axis) {
    fitView(true);
    $("mesh").value = ports.length ? "glass" : "solid";
  } else camera.fit = 0;
  endLoop();
  if (data.live) next.carryOver(scene);
  scene?.destroy();
  scene = next;
  config = c;
  $("blockRow").hidden = !scene.capacity;
  $("active").value = "";
  const count = ports.length / PORT;
  $("internal").disabled = $("fan").disabled = count < 2;
  $("detected").textContent = count ? count + (count === 1 ? " opening" : " openings") : "Closed mesh";
  $("ports").hidden = count < 2;
  $("ports").open = !!c.mode;
  const names = [];
  for (let i = 0; i < ports.length; i += PORT) {
    const n = ports.subarray(i + 4, i + 7);
    const weights = n.map(Math.abs);
    const axis = weights.indexOf(Math.max(...weights));
    names.push("Port " + (ports[i] + 1) + " · " + (n[axis] < 0 ? "−" : "+") + axes[c.axis][axis]);
  }
  for (const id of ["inPort", "outPort"]) {
    $(id).replaceChildren();
    names.forEach((name, i) => $(id).add(new Option(name, i)));
  }
  c.inPort = info[16];
  c.outPort = info[17];
  // Leaving another mode or loading a part starts with the one inlet the solver picked.
  if (c.mode === 2 && !hasPort(c.inlets, c.inPort)) c.inlets = 2 ** c.inPort;
  scene.names = names;
  buildSequencer();
  buildMeters();
  const limits = [];
  if (!pulsing() && info[14] < c.inlet - 1e-6) limits.push("The inlet can blow at up to " + kmh(info[14]) + " km/h here: air leaves about " + info[20].toFixed(1) + "× faster than it enters");
  if (!pulsing() && info[14] * info[20] > 0.2 + 1e-6) limits.push("Air this fast compresses as it does near the speed of sound (" + kmh(0.57735) + " km/h), so forces are only rough" + (info[14] * info[20] > 0.4 + 1e-6 ? ". Above " + kmh(0.4) + " km/h the solver also becomes unstable" : ""));
  const notes = [];
  if (Math.abs(info[19] / c.re - 1) > 0.01) notes.push("Friction at walls follows this Reynolds number. Wakes away from walls act like Re ≈ " + (+info[19].toPrecision(3)));
  const across = info[21] * (scene.capacity ? 2 : 1);
  if (across && across < 8) notes.push("The narrowest port is about " + across.toFixed(1) + " cells wide. From 8 on, the flow in it gets reliable");
  $("gridNote").textContent = notes.join(". ");
  // The control shows the speed that is really used.
  if (!pulsing() && info[14] < c.inlet) $("inlet").value = c.inlet = info[14];
  showInlet();
  if (c.limited) limits.push("The space around the part was reduced, because more would close up its narrowest pipe");
  $("effective").hidden = !limits.length;
  $("effective").textContent = limits.join(". ");
  $("name").textContent = c.name;
  $("dimensions").textContent = ["Around the part", "Inside only", "Through the part"][c.mode] + "  ·  " + dims.join(" × ") + " cells\n" +
    Array.from(info.slice(0, 3), x => +x.toPrecision(4)).join(" × ") + " STL units";
  showSettings(data.live);
  $("display").disabled = $("toggle").disabled = false;
  showStatus("");
  dirty = true;
  if (turnAgain) turnPart();
}

async function boot() {
  if (!navigator.gpu) throw Error("WebGPU is unavailable. Use a WebGPU browser on localhost or HTTPS.");
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw Error("No WebGPU adapter found. Check browser hardware acceleration.");
  // Fine grids need larger buffers than the WebGPU defaults.
  const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits;
  device = await adapter.requestDevice({ requiredFeatures: ["shader-f16"].filter(f => adapter.features.has(f)), requiredLimits: { maxBufferSize, maxStorageBufferBindingSize } });
  device.addEventListener("uncapturederror", e => fail(e.error));
  device.lost.then(() => fail(Error("WebGPU device lost. Reload the page to restart.")));
  // Firefox keeps the last choices over a reload. Start from the defaults instead.
  for (const e of document.querySelectorAll("input:not([type=file]), select")) {
    if (e.options) e.selectedIndex = Math.max(0, [...e.options].findIndex(o => o.defaultSelected));
    else if (e.type === "checkbox") e.checked = e.defaultChecked;
    else e.value = e.defaultValue;
  }
  canvas = $("view");
  ctx = canvas.getContext("webgpu");
  format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: "premultiplied" });
  cameraControls();
  showViewControls();
  worker = new Worker(import.meta.url, { type: "module" });
  worker.onmessage = e => receive(e.data).catch(fail);
  worker.onerror = e => fail(Error(e.message || "The geometry worker could not start."));
  $("setup").onchange = e => {
    if (e.target.id === "speed" || e.target.closest("#timing")) return;
    const option = e.target.id === "preset" && e.target.selectedOptions[0];
    if (option && option.value.endsWith(".stl")) loadPart(option);
    else rebuild(e.target.id);
  };
  for (const id of ["up", "down", "side"]) $(id).oninput = showSpace;
  $("speed").onchange = e => {
    if (!e.target.reportValidity()) return;
    $("inlet").value = e.target.value / 3.6 / realScale().speed;
    turnPart();
  };
  $("grid").oninput = e => { $("gridVal").value = e.target.value; };
  $("inlet").oninput = () => { showInlet(); turnPart(); };
  for (const id of turns) $(id).oninput = turnPart;
  $("wind").oninput = showWind;
  $("display").oninput = e => {
    $("opacity").disabled = !$("volume").checked;
    $("threshold").disabled = !$("iso").checked;
    if (e.target.id === "field") $("threshold").value = [0.38, 0.35, 0.6, 0.45][+$("field").value];
    if (e.target.id === "vertical") fitView(true);
    if (e.target.id === "section") {
      showViewControls();
      if ($("section").value) fitView();
    }
    dirty = true;
  };
  sequencerControls();
  $("toggle").onclick = () => {
    playing = !playing;
    $("playText").textContent = playing ? "Pause" : "Play";
    $("playIcon").setAttribute("d", playing ? "M5 4h5v16H5zM14 4h5v16h-5z" : "M6 3v18l15-9z");
    dirty = true;
    showLoop();
  };
  // Also the way back from a recording to the live run.
  $("restart").onclick = () => {
    endLoop();
    if (!playing) $("toggle").click();
    rebuild("restart");
  };
  rebuild("preset");
  requestAnimationFrame(frame);
}

if (typeof document === "undefined") geometryWorker();
else boot().catch(fail);
