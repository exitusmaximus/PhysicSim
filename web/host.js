// The same module runs in a worker for Blood/WASM geometry and on the page for WebGPU.
const $ = id => document.getElementById(id);
const TRAIL = 40, PARTICLES = 6144, SUBSTEPS = 3, REGRID_STEPS = 24, MAX_BLOCKS = 1024;
const axes = ["YZX", "ZXY", "XYZ"];
const padding = mode => [[1.5, 1.75, 0.75], [0.08, 0.08, 0.08], [0.5, 0.5, 0.5]][mode];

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
      const params = () => [c.up, c.down, c.side, c.inlet, c.re, c.enclosure];
      let rc = 0, shaders;
      if (!sim) {
        wasm = (await ready).instance.exports;
        wasm.__wasm_call_ctors?.();
        sim = wasm.sim_init(c.grid, preset, c.mode, c.inlet, c.re, c.up, c.down, c.side, c.enclosure);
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
          const load = () => wasm.sim_load_stl(sim, ptr, file.size, ...args(), ...params());
          rc = load();
          if (c.mode && (rc === -23 || rc === -24)) {
            c.mode = 0;
            [c.up, c.down, c.side] = padding(0);
            // Meet a solid part with level air, not from below or above.
            if (c.axis === c.vertical) c.axis = c.level;
            rc = load();
          }
        } finally { wasm.blood_free(ptr, file.size); }
      } else if (preset != null) {
        rc = wasm.sim_load_preset(sim, preset, ...args(), ...params());
      } else {
        rc = wasm.sim_rebuild(sim, ...args(), c.inPort, c.outPort, ...params(), c.turnX, c.turnY, c.turnZ);
      }
      if (rc === -23) throw Error("This mode needs at least two open ports.");
      if (rc === -24) throw Error("No connected flow path. Choose another port pair or increase grid resolution.");
      if (rc === -40) throw Error("Too many cells for the GPU. Reduce the grid resolution.");
      if (rc) throw Error("Unable to load this geometry. Check the STL for missing or invalid triangles.");
      wasm.sim_set_wind(sim, c.wind);
      const n = wasm.sim_get_field_len(sim);
      const arrays = {
        info: copy(wasm.sim_get_domain_info, 23),
        ports: copy(wasm.sim_copy_openings, wasm.sim_get_opening_count(sim) * 8),
        mesh: copy(wasm.sim_copy_mesh_verts, wasm.sim_get_mesh_vertex_count(sim) * 6),
        inlets: copy(wasm.sim_copy_inlet_cells, wasm.sim_get_inlet_cell_count(sim), Uint32Array),
        cells: copy(c.budget ? wasm.sim_copy_amr_cells : wasm.sim_copy_cell_type, n, Uint32Array),
        f: live ? new Float32Array() : copy(wasm.sim_copy_f_src, wasm.sim_get_f_len(sim)),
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

async function buildPipelines(shaders) {
  const modules = {};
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
    compute("detail_fields", "vorticity", "detail_fields"),
    compute("carry", "lbm", "carry"), compute("carry_trails", "particle_step", "carry_trails"),
    compute("sample_point", "volume_render", "sample_point"),
    render("solid", "mesh", "triangle-list", true), render("shell", "mesh", "triangle-list"),
    render("volume", "volume", "triangle-list"), render("line", "line", "line-list"),
    render("particles", "particle", "line-list"), render("vectors", "vector", "line-list"),
  ]);
}

function domainLines(info, ports, internal) {
  const lines = [];
  const corners = Array.from({ length: 8 }, (_, i) => [0, 1, 2].map(j => i & (1 << j) ? info[j] : 0));
  const edge = [0.21, 0.33, 0.45];
  corners.forEach((start, i) => {
    for (const bit of [1, 2, 4]) if (!(i & bit)) lines.push(...start, ...edge, ...corners[i + bit], ...edge);
  });
  if (internal) for (let i = 0; i < ports.length; i += 8) {
    const [id, x, y, z, nx, ny, nz, radius] = ports.subarray(i, i + 8);
    const col = id === info[16] ? [0.38, 0.95, 0.81] : id === info[17] ? [1, 0.55, 0.29] : edge;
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

function upload(data) {
  const { dims, info, cells, ports, mesh, inlets } = data;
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
  const sim = new Float32Array(26), ints = new Uint32Array(sim.buffer);
  const views = new Float32Array(56), flags = new Uint32Array(views.buffer);
  const speed = info[14], dir = info.subarray(10, 13);
  const wind = [speed, 0, data.config.wind][data.config.mode];
  // Offer the openings as starting points for trails too, so the flow inside is visible.
  const seeds = Array.from(inlets), mouths = [];
  if (data.config.mode !== 1) for (let p = 0; p < ports.length; p += 8) {
    const [, x, y, z, u, v, w, radius] = ports.subarray(p, p + 8);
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
  sim[21] = wind ? info[9] / h : nz;
  const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
  ints[22] = +!!data.config.mode;
  sim[23] = wind;
  sim[25] = info[22];
  const params = buffer("simulation", sim, uniform), view = buffer("camera", views, uniform);
  const bytes = cells.length * 19 * 4;
  const f = buffer("distributions A", data.live ? bytes : data.f), g = buffer("distributions B", bytes);
  const types = buffer("cell types", cells);
  const moments = buffer("moments", data.moments, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, fineCells * 16);
  const fine = ["fine A", "fine B", "half step"].map(label => buffer(label, fineCells * 19 * 4));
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
  const trails = buffer("trails", PARTICLES * TRAIL * 16);
  const lines = domainLines(info, ports, data.config.mode);
  const stride = Math.max(2, Math.round(Math.cbrt(info[15] / 550))), start = Math.floor(stride / 2);
  const samples = [];
  for (let z = start; z < nz; z += stride) for (let y = start; y < ny; y += stride) for (let x = start; x < nx; x += stride) {
    const i = (z * ny + y) * nx + x;
    if ((cells[i] & 7) !== 1) samples.push(i);
  }
  views.set([lx, ly, lz, Math.max(speed * [3.2, Math.max(4.5, 1.8 * info[20]), Math.max(3.2, 1.8 * info[20])][data.config.mode], 2.5 * wind)], 36);
  flags.set([...dims, !wind], 40);
  views.set([h, stride * 0.57, 0.64], 52);
  // The mean corner is the same point of the part however it is turned.
  const pivot = [0, 0, 0];
  for (let i = 0; i < mesh.length; i++) if (i % 6 < 3) pivot[i % 6] += mesh[i] * 6 / mesh.length;
  // Take over the moving air and the trails of the scene this one replaces.
  function carryOver(from) {
    const old = new Float32Array(7);
    new Uint32Array(old.buffer).set(from.dims);
    old.set([from.info[3], ...pivot.map((x, i) => from.pivot[i] - x)], 3);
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
  }
  return {
    types, trails, pivot, carryOver, info, wind, dims, groups, capacity, grid, stats, moments, inletCell: inlets[inlets.length >> 1], stages, step: 0, sim, ints, params, view, views, flags,
    mesh: buffer("mesh", mesh, GPUBufferUsage.VERTEX), vertices: mesh.length / 6,
    lines: buffer("domain", lines, GPUBufferUsage.VERTEX), lineCount: lines.length / 6, vectorCount: samples.length,
    score: capacity && bind("score", params, types, null, null, moments, grid),
    regrid: capacity && bind("regrid", null, null, null, null, null, grid),
    vorticity: bind("vorticity", params, types, moments, fields),
    detail_fields: capacity && bind("detail_fields", params, types, moments, null, address, grid, detail),
    particle_step: bind("particle_step", params, types, moments, address, buffer("inlets", new Uint32Array(seeds)), trails),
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

// The same for deflection, which is measured across the flow: a flow along the up axis needs another one.
const liftAxis = () => upAxis() === 2 ? 1 : upAxis();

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

// Factors from lattice units to m/s and Pa. Blank keeps lattice units.
// The entered speed is that of the air outside. When that is still, it is the speed whose ram
// pressure equals the measured inlet pressure, static plus dynamic.
function realScale() {
  const kmh = +$("real").value;
  if (!(kmh > 0) || !$("real").validity.valid) return null;
  const u = scene.info[14], back = config.mode ? Math.max(0, scene.back ?? 0) : 0;
  const speed = kmh / 3.6 / (scene.wind || Math.sqrt(u * u + 2 * back));
  // STL files carry no unit. CAD programs write millimeters.
  return { inlet: u * speed, speed, pressure: 1.2 * speed * speed, curl: speed / (scene.info[3] / 1000) };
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
  const max = [views[39], speed * (config.mode ? 2 : 1), config.mode ? Math.max(speed * speed * info[20] ** 2, 1.2 * (scene.back ?? 0), scene.wind ** 2) : 1.5 * speed * speed, , speed * (config.mode ? 1 : 0.5)][field] ?? speed * (config.mode ? 2 : 1);
  views[35] = max;
  flags.set([section ? 2 : volume, iso, field, TRAIL], 44);
  if (section) sectionView(section, width / height);
  else orbitView(width / height);
  views.set([scene.wind || speed, +$("threshold").value, +$("opacity").value, mesh === "solid" ? 1 : mesh === "glass" ? 0.2 : 0], 48);
  views[55] = mesh === "wire" ? 1 : 0;
  device.queue.writeBuffer(view, 0, views);

  const min = field === 2 ? -max : 0;
  const real = realScale();
  const unit = real ? [real.speed, real.curl, real.pressure, real.curl, real.speed][field] : 1;
  // Every field but speed has a root scale, on both sides of zero for pressure.
  const value = t => {
    const x = min ? 2 * t - 1 : t;
    return +(max * unit * (field ? x * Math.abs(x) : x)).toPrecision(3);
  };
  $("realNote").hidden = !real;
  if (real) $("realNote").textContent = config.mode === 2 && scene.wind
    ? "Air outside. The source blows in at " + +(real.inlet * 3.6).toPrecision(2) + " km/h"
    : config.mode
    ? "Ram pressure " + Math.round(0.6 * (+$("real").value / 3.6) ** 2) + " Pa pushes air in at " + +(real.inlet * 3.6).toPrecision(2) + " km/h"
    : "Wind speed around the part";
  if (real) $("realNote").textContent += ". Converts the numbers; the flow picture stays the same.";
  $("quantity").textContent = [real ? "Speed · m/s" : "Speed · cells/step", "Vorticity · 1/" + (real ? "s" : "step") + " · √ scale",
    (real ? "Relative pressure · Pa" : "Relative pressure · lattice units") + " · √ scale", "Vortex strength · 1/" + (real ? "s" : "step") + " · √ scale"][field];
  $("low").textContent = value(0);
  $("mid").textContent = value(0.5);
  $("high").textContent = value(1);
  if (field === 4) {
    const up = axes[config.axis][liftAxis()];
    $("quantity").textContent = "Deflection · full color at " + value(1) + (real ? " m/s" : " cells/step");
    $("low").textContent = "−" + up;
    $("mid").textContent = "sideways";
    $("high").textContent = "+" + up;
  }
  $("legend").classList.toggle("deflection", field === 4);
  $("legend").classList.toggle("vorticity", field === 1 || field === 3);
  $("legend").classList.toggle("pressure", field === 2);
  $("legend").hidden = !(section || volume || iso || $("vectors").checked || $("particles").checked);
  $("threshold").title = "Isosurface at " + value(views[49]);
  $("threshold").setAttribute("aria-valuetext", $("threshold").title);
  dirty = false;
}

function frame() {
  if (stopped) return;
  const s = scene;
  if (s && (playing || dirty)) {
    if (dirty) updateView();
    const enc = device.createCommandEncoder();
    const regrid = s.capacity && (!s.ready || (playing && s.step > 0 && s.step % REGRID_STEPS === 0));
    const canRead = s.stats.mapState === "unmapped";
    const readCount = regrid && canRead;
    const sample = canRead && cursor;
    const readInlet = canRead && playing && config.mode && s.step % REGRID_STEPS === 0;
    // A zoom or plane change can arrive while a paused frame is still reading back.
    if (cursor && !canRead && !playing) dirty = true;
    const field = +$("field").value, shown = field + 8 * liftAxis();
    if (playing || !s.ready || s.ints[24] !== shown) {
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
      if (playing) {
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
      dispatch("vorticity", ...s.groups);
      if (s.capacity) dispatch("detail_fields", 16, s.capacity);
      if (playing) dispatch("particle_step", Math.ceil(PARTICLES / 64));
      cp.end();
      if (readCount) enc.copyBufferToBuffer(s.grid, 0, s.stats, 0, 16);
      s.ready = true;
    }
    if (sample) {
      const cp = enc.beginComputePass();
      cp.setPipeline(pipes.sample_point);
      cp.setBindGroup(0, s.sample_point);
      cp.dispatchWorkgroups(1);
      cp.end();
      enc.copyBufferToBuffer(s.point, 0, s.stats, 16, 16);
    }
    if (readInlet) enc.copyBufferToBuffer(s.moments, s.inletCell * 16, s.stats, 32, 16);
    const rp = enc.beginRenderPass({
      colorAttachments: [{ view: color.createView(), resolveTarget: ctx.getCurrentTexture().createView(),
        clearValue: [0, 0, 0, 0], loadOp: "clear", storeOp: "discard" }],
      depthStencilAttachment: { view: depth.createView(), depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "discard" },
    });
    function draw(key, count, instances = 1, vertexBuffer) {
      rp.setPipeline(pipes[key]);
      rp.setBindGroup(0, s[key]);
      if (vertexBuffer) rp.setVertexBuffer(0, vertexBuffer);
      rp.draw(count, instances);
    }
    if ($("section").value) {
      draw("volume", 3);
      if ($("vectors").checked) draw("vectors", 6, s.flags[45] * s.flags[47]);
    } else {
      const mesh = $("mesh").value;
      if ($("volume").checked || $("iso").checked) draw("volume", 3);
      if (mesh === "solid") draw("solid", s.vertices, 1, s.mesh);
      if ($("particles").checked) draw("particles", (TRAIL - 1) * 2, PARTICLES);
      if ($("vectors").checked) draw("vectors", 6, s.vectorCount);
      if (mesh === "glass" || mesh === "wire") draw("shell", s.vertices, 1, s.mesh);
      draw("line", s.lineCount, 1, s.lines);
      if (s.capacity && $("blocks").checked) rp.draw(24, s.capacity, 0, 1);
    }
    rp.end();
    device.queue.submit([enc.finish()]);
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
          if ($("real").value || $("field").value === "2") dirty = true;
        }
        if (readCount) $("active").value = count + " / " + s.capacity;
        if (cursor && sample !== cursor) { dirty = true; return; }
        if (sample && cursor) {
          $("hint").hidden = fluid >= 0;
          $("reading").hidden = fluid < 0;
          const real = realScale();
          const number = x => (x && Math.abs(x) < 0.0001 ? x.toExponential(2) : +x.toPrecision(3)).toString().padStart(10);
          $("reading").textContent = fluid < 0.5 ? "Outside fluid" :
            "Speed    " + number(speed * (real?.speed ?? 1)) + (real ? " m/s" : "") + (field === 4
              ? "\nDeflected" + number(curl * (real?.speed ?? 1)) + (real ? " m/s" : "") +
                "\nAlong +" + axes[config.axis][liftAxis()] + " " + number(pressure * (real?.speed ?? 1)) + (real ? " m/s" : "")
              : (field === 3 ? "\nVortex   " : "\nVorticity") + number(curl * (real?.curl ?? 1)) + (real ? " 1/s" : "") +
                "\nPressure " + number(pressure * (real?.pressure ?? 1)) + (real ? " Pa" : ""));
        }
      }).catch(err => { if (scene === s && !stopped) fail(err); });
    }
    $("steps").textContent = "Step " + s.step.toLocaleString();
  }
  requestAnimationFrame(frame);
}

const turns = ["turnX", "turnY", "turnZ"];
const fields = ["axis", "mode", "enclosure", "up", "down", "side", ...turns, "inlet", "wind", "grid", "budget", "re", "inPort", "outPort"];

function showStatus(message, error = false) {
  $("status").classList.toggle("error", error);
  $("status").textContent = message;
}

function fail(err) {
  stopped = true;
  showStatus(err.message, true);
  $("setup").disabled = $("display").disabled = $("toggle").disabled = $("restart").disabled = true;
  worker?.terminate();
  console.error(err);
}

function showEnclosure() {
  const size = +$("enclosure").value;
  $("enclosureVal").value = size.toFixed(2) + "×";
  $("cellSize").textContent = +(scene.info[3] * size / config.enclosure).toPrecision(4) + " STL units per base cell";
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
  for (const id of fields) if (!live || !turns.includes(id)) $(id).value = config[id];
  showTurn();
  showEnclosure();
  $("preset").value = config.preset;
  $("gridVal").value = config.grid + " cells";
  $("inletVal").value = config.inlet.toFixed(3) + " cells/step";
  const minima = [[0.2, 0.3, 0.15], [0.04, 0.04, 0.04], [0.2, 0.2, 0.2]][config.mode];
  $("windVal").value = config.wind.toFixed(3) + " cells/step";
  $("windRow").hidden = config.mode !== 2;
  $("outPort").disabled = config.mode === 2;
  ["up", "down", "side"].forEach((id, i) => { $(id).min = minima[i]; });
  $("setup").disabled = $("restart").disabled = false;
}

// Turns the part while the air keeps moving. Slider moves during a rebuild collapse into the next one.
function turnPart() {
  showTurn();
  if (turning || !scene || $("setup").disabled) { turnAgain = true; return; }
  turning = true;
  turnAgain = false;
  worker.postMessage({ config: { ...config, ...Object.fromEntries(turns.map(id => [id, +$(id).value])) }, live: true });
}

function rebuild(source) {
  if (turns.includes(source)) return;
  const file = source === "stl" ? $("stl").files[0] : null;
  if (source === "stl" && !file) return;
  for (const id of fields) if (!$(id).reportValidity()) return;
  const c = Object.fromEntries(fields.map(id => [id, +$(id).value]));
  c.vertical = $("vertical").selectedIndex;
  c.level = c.vertical === 1 ? 2 : 1;
  const preset = source === "preset" ? +$("preset").value : null;
  c.preset = file ? "file" : $("preset").value;
  c.name = file ? file.name : preset != null ? $("preset").selectedOptions[0].text : config.name;
  if (preset != null || file) for (const id of turns) c[id] = 0;
  if (preset != null) {
    c.mode = preset === 1 ? 1 : 0;
    c.axis = [c.level, 2, 0][preset];
  }
  // A new part starts from Z, whatever the last one used.
  if (file && file.name !== config.name) c.axis = 2;
  // The worker falls back to external flow when a file has no usable ports.
  if (file) c.mode = 2;
  else if (!c.mode && (source === "inPort" || source === "outPort")) c.mode = 1;
  if (preset != null || c.mode !== config.mode) [c.up, c.down, c.side] = padding(c.mode);
  if (source === "axis" || preset != null || file) {
    c.inPort = c.outPort = -1;
  } else if (c.inPort === c.outPort && c.mode) {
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
  if (data.live) next.carryOver(scene);
  scene?.destroy();
  scene = next;
  config = c;
  $("blockRow").hidden = !scene.capacity;
  $("active").value = "";
  const count = ports.length / 8;
  $("internal").disabled = $("fan").disabled = count < 2;
  $("detected").textContent = count ? count + (count === 1 ? " opening" : " openings") : "Closed mesh";
  $("ports").hidden = count < 2;
  $("ports").open = !!c.mode;
  for (const id of ["inPort", "outPort"]) {
    $(id).replaceChildren();
    for (let i = 0; i < ports.length; i += 8) {
      const n = ports.subarray(i + 4, i + 7);
      const weights = n.map(Math.abs);
      const axis = weights.indexOf(Math.max(...weights));
      const direction = (n[axis] < 0 ? "−" : "+") + axes[c.axis][axis];
      $(id).add(new Option("Port " + (ports[i] + 1) + " · " + direction, ports[i]));
    }
  }
  c.inPort = info[16];
  c.outPort = info[17];
  const limits = [];
  if (info[14] < c.inlet - 1e-6) limits.push("Inlet speed held at " + info[14].toFixed(3) + ": air leaves about " + info[20].toFixed(1) + "× faster than it enters");
  if (info[14] * info[20] > 0.2 + 1e-6) limits.push("Above 0.2 cells/step the air compresses as it does near the speed of sound (0.577), so forces are only rough" + (info[14] * info[20] > 0.4 + 1e-6 ? ". Above 0.4 the solver also becomes unstable" : ""));
  if (Math.abs(info[19] / c.re - 1) > 0.01) limits.push("Friction at walls follows this Reynolds number. Wakes away from walls act like Re ≈ " + (+info[19].toPrecision(3)));
  const across = info[21] * (scene.capacity ? 2 : 1);
  if (across && across < 8) limits.push("The narrowest opening is only about " + across.toFixed(1) + " cells wide, so its flow is choked. Raise the longest base axis or shrink the enclosure");
  $("effective").hidden = !limits.length;
  $("effective").textContent = limits.join(". ");
  $("name").textContent = c.name;
  $("dimensions").textContent = ["External flow", "Internal flow", "Sealed inlet, open outlets"][c.mode] + "  ·  " + dims.join(" × ") + " cells\n" +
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
  device = await adapter.requestDevice({ requiredLimits: { maxBufferSize, maxStorageBufferBindingSize } });
  device.addEventListener("uncapturederror", e => fail(e.error));
  device.lost.then(() => fail(Error("WebGPU device lost. Reload the page to restart.")));
  canvas = $("view");
  ctx = canvas.getContext("webgpu");
  format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: "premultiplied" });
  cameraControls();
  showViewControls();
  worker = new Worker(import.meta.url, { type: "module" });
  worker.onmessage = e => receive(e.data).catch(fail);
  worker.onerror = e => fail(Error(e.message || "The geometry worker could not start."));
  $("setup").onchange = e => rebuild(e.target.id);
  $("enclosure").oninput = showEnclosure;
  $("grid").oninput = e => { $("gridVal").value = e.target.value + " cells"; };
  $("inlet").oninput = e => { $("inletVal").value = (+e.target.value).toFixed(3) + " cells/step"; };
  for (const id of turns) $(id).oninput = turnPart;
  $("wind").oninput = e => { $("windVal").value = (+e.target.value).toFixed(3) + " cells/step"; };
  $("display").oninput = e => {
    $("opacity").disabled = !$("volume").checked;
    $("threshold").disabled = !$("iso").checked;
    if (e.target.id === "field") $("threshold").value = [0.38, 0.35, 0.6, 0.45, 0.6][+$("field").value];
    if (e.target.id === "vertical") fitView(true);
    if (e.target.id === "section") {
      showViewControls();
      if ($("section").value) fitView();
    }
    dirty = true;
  };
  $("toggle").onclick = () => {
    playing = !playing;
    $("playText").textContent = playing ? "Pause" : "Play";
    $("playIcon").setAttribute("d", playing ? "M5 4h5v16H5zM14 4h5v16h-5z" : "M6 3v18l15-9z");
    dirty = true;
  };
  $("restart").onclick = () => rebuild("restart");
  rebuild("preset");
  requestAnimationFrame(frame);
}

if (typeof document === "undefined") geometryWorker();
else boot().catch(fail);
