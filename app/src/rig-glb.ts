// Write a skeleton into a GLB that has none (the counterpart of rig-templates.ts).
//
// Pure bytes in, bytes out: no DOM and no three.js, so it runs in Studio and in
// Node (a CLI or MCP tool) alike.
//
// "Skeleton only": glTF allows a skin only on meshes that carry JOINTS_0 and
// WEIGHTS_0, so every vertex is given weight 1 on the first joint (the root).
// The model looks and exports exactly as before; real weights come later.
//
// What it adds: one node per joint (translation only, parent-first), a skin
// with their inverse bind matrices, JOINTS_0/WEIGHTS_0 on every primitive,
// and `skin` on every mesh node. Existing bytes in the binary chunk (mesh,
// textures) stay where they are; the new data is appended after them.

import type { Box, RigJoint } from "./rig-templates";

const MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const ARRAY_BUFFER = 34962;
const UNSIGNED_BYTE = 5121;
const FLOAT = 5126;

interface Node {
  name?: string;
  children?: number[];
  mesh?: number;
  skin?: number;
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
}
interface Accessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: string;
  min?: number[];
  max?: number[];
}
interface Gltf {
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: Node[];
  meshes?: { primitives: { attributes: Record<string, number> }[] }[];
  skins?: { joints: number[]; inverseBindMatrices?: number; skeleton?: number; name?: string }[];
  accessors?: Accessor[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number; target?: number }[];
  buffers?: { byteLength: number; uri?: string }[];
}

/** A 4x4 matrix, column-major like glTF. */
type M4 = number[];
const IDENTITY: M4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function mul(a: M4, b: M4): M4 {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return out;
}

function translation(x: number, y: number, z: number): M4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}

/** A node's local matrix from `matrix` or its translation / rotation / scale. */
function localMatrix(n: Node): M4 {
  if (n.matrix) return [...n.matrix];
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

const apply = (m: M4, p: number[]): [number, number, number] => [
  m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
  m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
  m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
];

interface Glb {
  json: Gltf;
  bin: Uint8Array;
  /** Any chunks after BIN, kept as they are. */
  rest: Uint8Array;
}

function readGlb(bytes: Uint8Array): Glb {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 20 || view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== 2) throw new Error("not a glTF 2.0 binary (.glb)");
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== CHUNK_JSON) throw new Error("the GLB has no JSON chunk");
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))) as Gltf;
  const binAt = 20 + jsonLength;
  if (bytes.length < binAt + 8 || view.getUint32(binAt + 4, true) !== CHUNK_BIN) throw new Error("the GLB has no binary chunk");
  const binEnd = binAt + 8 + view.getUint32(binAt, true);
  return { json, bin: bytes.slice(binAt + 8, binEnd), rest: bytes.slice(binEnd) };
}

function writeGlb({ json, bin, rest }: Glb): Uint8Array {
  const enc = new TextEncoder();
  let text = JSON.stringify(json);
  while (enc.encode(text).length % 4) text += " ";
  const jsonBytes = enc.encode(text);
  const total = 12 + 8 + jsonBytes.length + 8 + bin.length + rest.length;
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint32(0, MAGIC, true);
  v.setUint32(4, 2, true);
  v.setUint32(8, total, true);
  v.setUint32(12, jsonBytes.length, true);
  v.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  const binAt = 20 + jsonBytes.length;
  v.setUint32(binAt, bin.length, true);
  v.setUint32(binAt + 4, CHUNK_BIN, true);
  out.set(bin, binAt + 8);
  out.set(rest, binAt + 8 + bin.length);
  return out;
}

/** World matrix of every node (scene roots have identity parents). */
function worldMatrices(json: Gltf): M4[] {
  const nodes = json.nodes ?? [];
  const parent = new Map<number, number>();
  nodes.forEach((n, i) => n.children?.forEach((c) => parent.set(c, i)));
  const cache = new Map<number, M4>();
  const world = (i: number): M4 => {
    const hit = cache.get(i);
    if (hit) return hit;
    const p = parent.get(i);
    const m = mul(p === undefined ? IDENTITY : world(p), localMatrix(nodes[i]));
    cache.set(i, m);
    return m;
  };
  return nodes.map((_, i) => world(i));
}

/** What a model needs before a skeleton can be added, and its bounds for placing one. */
export interface SkeletonTarget {
  /** Bounds of all meshes, in mesh coordinates (where the joints are built). */
  box: Box;
  /** Number of mesh nodes that will be skinned. */
  meshNodes: number;
}

/**
 * Check that a skeleton can be added, and measure the model.
 * @throws when the model already has a skin, has no mesh, or has meshes placed differently
 *         (one skin can only follow meshes that share one transform).
 */
export function skeletonTarget(glb: Uint8Array): SkeletonTarget {
  return inspect(readGlb(glb).json).target;
}

function inspect(json: Gltf): { target: SkeletonTarget; meshNodes: number[]; world: M4 } {
  if (json.skins?.length) throw new Error("this model already has a skeleton");
  const nodes = json.nodes ?? [];
  const meshNodes = nodes.flatMap((n, i) => (n.mesh !== undefined ? [i] : []));
  if (!meshNodes.length) throw new Error("this model has no mesh");
  const worlds = worldMatrices(json);
  const world = worlds[meshNodes[0]];
  for (const i of meshNodes) {
    if (worlds[i].some((v, k) => Math.abs(v - world[k]) > 1e-6)) {
      throw new Error("this model's meshes are placed separately; a skeleton for it isn't supported yet");
    }
  }
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const i of meshNodes) {
    for (const prim of json.meshes?.[nodes[i].mesh!]?.primitives ?? []) {
      const acc = json.accessors?.[prim.attributes.POSITION];
      if (!acc?.min || !acc.max) throw new Error("a mesh has no position bounds");
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], acc.min[a]);
        max[a] = Math.max(max[a], acc.max[a]);
      }
    }
  }
  if (!Number.isFinite(min[0])) throw new Error("this model has no vertices");
  const box: Box = { min: min as Box["min"], max: max as Box["max"] };
  return { target: { box, meshNodes: meshNodes.length }, meshNodes, world };
}

/** Append bytes to the binary chunk at a 4-byte boundary; returns their offset. */
function append(parts: Uint8Array[], length: { n: number }, data: Uint8Array): number {
  const pad = (4 - (length.n % 4)) % 4;
  if (pad) parts.push(new Uint8Array(pad));
  const at = length.n + pad;
  parts.push(data);
  length.n = at + data.length;
  return at;
}

/**
 * Add a skeleton to a GLB that has none.
 *
 * @param glb    The model (not modified).
 * @param build  Makes the joints for the model's bounds, e.g. `(box) => buildRig(options, box)`.
 * @returns      A new GLB with the skeleton, every vertex bound to the first joint.
 */
export function addSkeleton(glb: Uint8Array, build: (box: Box) => RigJoint[]): Uint8Array {
  const file = readGlb(glb);
  const json = file.json;
  if (json.buffers?.[0]?.uri !== undefined) throw new Error("the GLB's first buffer isn't its binary chunk");
  const { target, meshNodes, world } = inspect(json);
  const joints = build(target.box);
  if (!joints.length) throw new Error("the rig has no joints");
  if (joints.length > 255) throw new Error("rigs are limited to 255 joints");
  joints.forEach((j, i) => {
    if (j.parent >= i) throw new Error(`joint "${j.name}" is listed before its parent`);
  });

  // Joint world positions: the joints were built in mesh coordinates.
  const at = joints.map((j) => apply(world, j.position));
  json.nodes ??= [];
  const first = json.nodes.length;
  joints.forEach((j, i) => {
    const p = at[i];
    const q = j.parent >= 0 ? at[j.parent] : [0, 0, 0];
    json.nodes!.push({ name: j.name, translation: [p[0] - q[0], p[1] - q[1], p[2] - q[2]] });
  });
  joints.forEach((j, i) => {
    if (j.parent < 0) return;
    const parent = json.nodes![first + j.parent];
    (parent.children ??= []).push(first + i);
  });
  const scene = (json.scenes ??= [{}])[json.scene ?? 0] ?? json.scenes[0];
  scene.nodes ??= [];
  joints.forEach((j, i) => {
    if (j.parent < 0) scene.nodes!.push(first + i);
  });

  // Binary data: inverse bind matrices, then joints (all 0) and weights (1, 0, 0, 0) per vertex.
  // A skinned vertex is placed by jointWorld x IBM; IBM = inv(jointWorld) x meshWorld keeps
  // every vertex exactly where the mesh node put it.
  const parts: Uint8Array[] = [file.bin];
  const length = { n: file.bin.length };
  const ibm = new Float32Array(joints.length * 16);
  at.forEach((p, i) => ibm.set(mul(translation(-p[0], -p[1], -p[2]), world), i * 16));
  json.bufferViews ??= [];
  json.accessors ??= [];
  const ibmView = json.bufferViews.push({ buffer: 0, byteOffset: append(parts, length, new Uint8Array(ibm.buffer)), byteLength: ibm.byteLength }) - 1;
  const ibmAccessor = json.accessors.push({ bufferView: ibmView, componentType: FLOAT, count: joints.length, type: "MAT4" }) - 1;

  const positions = new Set<number>();
  for (const i of meshNodes) for (const prim of json.meshes![json.nodes[i].mesh!].primitives) positions.add(prim.attributes.POSITION);
  const maxCount = Math.max(...[...positions].map((p) => json.accessors![p].count));
  const weights = new Uint8Array(maxCount * 4);
  for (let v = 0; v < maxCount; v++) weights[v * 4] = 255;
  const jointsView = json.bufferViews.push({ buffer: 0, byteOffset: append(parts, length, new Uint8Array(maxCount * 4)), byteLength: maxCount * 4, target: ARRAY_BUFFER }) - 1;
  const weightsView = json.bufferViews.push({ buffer: 0, byteOffset: append(parts, length, weights), byteLength: maxCount * 4, target: ARRAY_BUFFER }) - 1;
  const skinAttrs = new Map<number, { JOINTS_0: number; WEIGHTS_0: number }>();
  for (const p of positions) {
    const count = json.accessors[p].count;
    skinAttrs.set(p, {
      JOINTS_0: json.accessors.push({ bufferView: jointsView, componentType: UNSIGNED_BYTE, count, type: "VEC4" }) - 1,
      WEIGHTS_0: json.accessors.push({ bufferView: weightsView, componentType: UNSIGNED_BYTE, normalized: true, count, type: "VEC4" }) - 1,
    });
  }

  const skin = (json.skins ??= []).push({
    name: "Armature",
    joints: joints.map((_, i) => first + i),
    inverseBindMatrices: ibmAccessor,
    skeleton: first,
  }) - 1;
  for (const i of meshNodes) {
    const node = json.nodes[i];
    node.skin = skin;
    for (const prim of json.meshes![node.mesh!].primitives) Object.assign(prim.attributes, skinAttrs.get(prim.attributes.POSITION));
  }

  const pad = (4 - (length.n % 4)) % 4;
  if (pad) parts.push(new Uint8Array(pad));
  const bin = new Uint8Array(length.n + pad);
  let o = 0;
  for (const part of parts) {
    bin.set(part, o);
    o += part.length;
  }
  (json.buffers ??= [{ byteLength: 0 }])[0].byteLength = bin.length;
  return writeGlb({ json, bin, rest: file.rest });
}

// ---- reading and moving the joints of a rigged GLB (no three.js; used by tools/trellis-rig) ----

/** One joint of a GLB's skin, as `readRig` reports it. */
export interface RigInfoJoint {
  name: string;
  /** Index of the parent joint in the same list, or -1. */
  parent: number;
  /** Position in the scene. */
  position: [number, number, number];
  /** Vertices with any weight on this joint. 0 = moving or turning it alone moves nothing. */
  vertices: number;
}

export interface RigInfo {
  /** Skins in the file; the joints below are from the first one. 0 = no skeleton. */
  skins: number;
  joints: RigInfoJoint[];
  /** Vertices in the meshes that use the first skin. */
  vertices: number;
  box: Box;
}

function invert(m: M4): M4 {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-20) throw new Error("a joint's matrix can't be inverted (zero scale?)");
  const d = 1 / det;
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * d, (a02 * b10 - a01 * b11 - a03 * b09) * d, (a31 * b05 - a32 * b04 + a33 * b03) * d, (a22 * b04 - a21 * b05 - a23 * b03) * d,
    (a12 * b08 - a10 * b11 - a13 * b07) * d, (a00 * b11 - a02 * b08 + a03 * b07) * d, (a32 * b02 - a30 * b05 - a33 * b01) * d, (a20 * b05 - a22 * b02 + a23 * b01) * d,
    (a10 * b10 - a11 * b08 + a13 * b06) * d, (a01 * b08 - a00 * b10 - a03 * b06) * d, (a30 * b04 - a31 * b02 + a33 * b00) * d, (a21 * b02 - a20 * b04 - a23 * b00) * d,
    (a11 * b07 - a10 * b09 - a12 * b06) * d, (a00 * b09 - a01 * b07 + a02 * b06) * d, (a31 * b01 - a30 * b03 - a32 * b00) * d, (a20 * b03 - a21 * b01 + a22 * b00) * d,
  ];
}

/** A direction (no translation) through a matrix's 3x3 part. */
const turn = (m: M4, v: number[]): [number, number, number] => [
  m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
  m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
  m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
];

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const SIZES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

/** An accessor's values, one array per element; normalized integers come back as 0..1. */
function readAccessor(json: Gltf, bin: Uint8Array, index: number): number[][] {
  const acc = json.accessors?.[index];
  if (!acc || acc.bufferView === undefined) return [];
  const bv = json.bufferViews![acc.bufferView];
  if (bv.buffer !== 0) throw new Error("accessor data outside the GLB's binary chunk isn't supported");
  const n = COMPONENTS[acc.type];
  const size = SIZES[acc.componentType];
  const stride = bv.byteStride ?? n * size;
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const max = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535, 5125: 1 }[acc.componentType as 5120] ?? 1;
  const get = (o: number): number => {
    switch (acc.componentType) {
      case 5120: return view.getInt8(o);
      case 5121: return view.getUint8(o);
      case 5122: return view.getInt16(o, true);
      case 5123: return view.getUint16(o, true);
      case 5125: return view.getUint32(o, true);
      default: return view.getFloat32(o, true);
    }
  };
  const out: number[][] = [];
  for (let i = 0; i < acc.count; i++) {
    const row: number[] = [];
    for (let c = 0; c < n; c++) {
      const v = get(base + i * stride + c * size);
      row.push(acc.normalized ? Math.max(v / max, -1) : v);
    }
    out.push(row);
  }
  return out;
}

/** Report the first skin's joints: names, hierarchy, positions and how many vertices each one moves. */
export function readRig(glb: Uint8Array): RigInfo {
  const { json, bin } = readGlb(glb);
  const skins = json.skins ?? [];
  const nodes = json.nodes ?? [];
  const worlds = worldMatrices(json);
  const meshNodes = nodes.flatMap((n, i) => (n.mesh !== undefined ? [i] : []));
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const i of meshNodes) {
    for (const prim of json.meshes?.[nodes[i].mesh!]?.primitives ?? []) {
      const acc = json.accessors?.[prim.attributes.POSITION];
      if (!acc?.min || !acc.max) continue;
      // Corners through the node's transform, so the box is in scene coordinates.
      for (let k = 0; k < 8; k++) {
        const p = apply(worlds[i], [k & 1 ? acc.max[0] : acc.min[0], k & 2 ? acc.max[1] : acc.min[1], k & 4 ? acc.max[2] : acc.min[2]]);
        for (let a = 0; a < 3; a++) {
          min[a] = Math.min(min[a], p[a]);
          max[a] = Math.max(max[a], p[a]);
        }
      }
    }
  }
  const box: Box = { min: min as Box["min"], max: max as Box["max"] };
  if (!skins.length) return { skins: 0, joints: [], vertices: 0, box };

  const skin = skins[0];
  const slot = new Map(skin.joints.map((node, i) => [node, i]));
  const parentOf = new Map<number, number>();
  nodes.forEach((n, i) => n.children?.forEach((c) => parentOf.set(c, i)));
  const jointParent = (node: number): number => {
    for (let p = parentOf.get(node); p !== undefined; p = parentOf.get(p)) if (slot.has(p)) return slot.get(p)!;
    return -1;
  };
  const counts = new Array(skin.joints.length).fill(0);
  let vertices = 0;
  const seen = new Set<number>();
  for (const i of meshNodes) {
    if (nodes[i].skin !== 0) continue;
    for (const prim of json.meshes![nodes[i].mesh!].primitives) {
      const j = prim.attributes.JOINTS_0;
      const w = prim.attributes.WEIGHTS_0;
      if (j === undefined || w === undefined || seen.has(j)) continue;
      seen.add(j);
      const js = readAccessor(json, bin, j);
      const ws = readAccessor(json, bin, w);
      vertices += js.length;
      js.forEach((row, v) => {
        const hit = new Set<number>();
        row.forEach((joint, c) => {
          if (ws[v][c] > 1e-4) hit.add(joint);
        });
        hit.forEach((joint) => counts[joint]++);
      });
    }
  }
  return {
    skins: skins.length,
    vertices,
    box,
    joints: skin.joints.map((node, i) => {
      const m = worlds[node];
      return { name: nodes[node].name ?? `joint ${i}`, parent: jointParent(node), position: [m[12], m[13], m[14]], vertices: counts[i] };
    }),
  };
}

export interface MoveResult {
  glb: Uint8Array;
  from: [number, number, number];
  to: [number, number, number];
  /** Every joint whose position changed (the joint, plus its children unless they stayed). */
  moved: string[];
}

/**
 * Move a joint without moving the mesh: the same edit as dragging it in Studio's Rig view.
 *
 * Its children go along (default) or stay where they are. Each moved joint's
 * world matrix B becomes T(d) x B, and its inverse bind matrix becomes
 * inv(B) x T(-d) x B x IBM, so B' x IBM' = B x IBM and every vertex stays put.
 *
 * @param target `{ by: [dx, dy, dz] }` in scene units, or `{ to: [x, y, z] }` in the scene.
 * @throws when the joint isn't found or its name is used twice.
 */
export function moveJoint(
  glb: Uint8Array,
  joint: string,
  target: { by: number[] } | { to: number[] },
  withChildren = true,
): MoveResult {
  const file = readGlb(glb);
  const { json, bin } = file;
  const nodes = json.nodes ?? [];
  const skins = json.skins ?? [];
  const jointNodes = new Set(skins.flatMap((s) => s.joints));
  const matches = [...jointNodes].filter((i) => nodes[i].name === joint);
  if (!matches.length) throw new Error(`no joint named "${joint}"`);
  if (matches.length > 1) throw new Error(`more than one joint is named "${joint}"`);
  const index = matches[0];
  const worlds = worldMatrices(json);
  const parentOf = new Map<number, number>();
  nodes.forEach((n, i) => n.children?.forEach((c) => parentOf.set(c, i)));

  const B = worlds[index];
  const from: [number, number, number] = [B[12], B[13], B[14]];
  const d = "to" in target ? target.to.map((v, a) => v - from[a]) : [...target.by];
  if (d.length !== 3 || d.some((v) => !Number.isFinite(v))) throw new Error("the move needs three numbers (x, y, z)");

  // The joint's local translation changes by d seen from its parent.
  const shift = (node: Node, local: number[]) => {
    if (node.matrix) {
      for (let a = 0; a < 3; a++) node.matrix[12 + a] += local[a];
    } else {
      const t = node.translation ?? [0, 0, 0];
      node.translation = [t[0] + local[0], t[1] + local[1], t[2] + local[2]];
    }
  };
  const parent = parentOf.get(index);
  shift(nodes[index], parent === undefined ? d : turn(invert(worlds[parent]), d));

  // Which joints end up somewhere else.
  const affected: number[] = [index];
  if (withChildren) {
    const stack = [...(nodes[index].children ?? [])];
    while (stack.length) {
      const c = stack.pop()!;
      if (jointNodes.has(c)) affected.push(c);
      stack.push(...(nodes[c].children ?? []));
    }
  } else {
    // Children keep their world place: their local translation takes the opposite shift.
    const back = turn(invert(B), d).map((v) => -v);
    for (const c of nodes[index].children ?? []) shift(nodes[c], back);
  }

  // Inverse bind matrices of the affected joints, in every skin that uses them (each matrix once).
  const done = new Set<string>();
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  for (const skin of skins) {
    if (skin.inverseBindMatrices === undefined) continue;
    const acc = json.accessors![skin.inverseBindMatrices];
    const bv = acc.bufferView !== undefined ? json.bufferViews![acc.bufferView] : undefined;
    if (!bv || bv.buffer !== 0 || acc.componentType !== FLOAT || acc.type !== "MAT4") {
      throw new Error("the file's inverse bind matrices can't be edited");
    }
    const stride = bv.byteStride ?? 64;
    const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    skin.joints.forEach((node, i) => {
      const key = `${skin.inverseBindMatrices}:${i}`;
      if (!affected.includes(node) || done.has(key)) return;
      done.add(key);
      const Bk = worlds[node];
      const fix = mul(invert(Bk), mul(translation(-d[0], -d[1], -d[2]), Bk));
      const at = start + i * stride;
      const ibm: M4 = [];
      for (let c = 0; c < 16; c++) ibm.push(view.getFloat32(at + c * 4, true));
      mul(fix, ibm).forEach((v, c) => view.setFloat32(at + c * 4, v, true));
    });
  }

  return {
    glb: writeGlb(file),
    from,
    to: [from[0] + d[0], from[1] + d[1], from[2] + d[2]],
    moved: affected.map((i) => nodes[i].name ?? `node ${i}`),
  };
}

/**
 * For every skin, every joint's world matrix times its inverse bind matrix.
 * These decide where each vertex sits at rest, so an edit that leaves them
 * unchanged leaves the mesh where it was (tools/trellis-rig tests use this).
 */
export function skinMatrices(glb: Uint8Array): number[][][] {
  const { json, bin } = readGlb(glb);
  const worlds = worldMatrices(json);
  return (json.skins ?? []).map((skin) => {
    const ibms = skin.inverseBindMatrices !== undefined ? readAccessor(json, bin, skin.inverseBindMatrices) : [];
    return skin.joints.map((node, i) => mul(worlds[node], ibms[i] ?? IDENTITY));
  });
}

// ---- automatic weights ----

export interface WeightsResult {
  glb: Uint8Array;
  /** Vertices given new weights. */
  vertices: number;
  /** Vertices each joint now moves (same order as the skin). */
  joints: { name: string; vertices: number }[];
  /** Joints left out because they shouldn't bend the mesh (the floor root, prop bones). */
  skipped: string[];
}

interface Segment {
  joint: number;
  a: number[];
  b: number[];
}

/** Voxels along the model's longest side, for geodesic weights (~1 cm on a 1 m model). */
const VOXELS = 112;

/**
 * Geodesic distance from every joint, through the model's voxels.
 *
 * 1. Mark the voxels the triangles pass through (the surface), then flood the empty
 *    space from outside; whatever the flood can't reach is inside. Surface and inside
 *    voxels are "body"; an open mesh (cloth) is just its surface shell.
 * 2. For each joint, start at the body voxels its segments pass through (or, for a
 *    segment that lies outside the body, the body voxel nearest to it) and spread
 *    to neighbouring body voxels (26 directions), one step at a time. Each voxel keeps
 *    its 4 nearest joints; a spread stops where it can't beat a voxel's 4th, which
 *    keeps it fast.
 *
 * @returns for a point, its voxel's nearest joints and their distances (in voxel steps,
 *          plus 1 so a joint at distance 0 still divides), or [] outside the grid.
 */
function geodesicField(points: number[][], triangles: number[][][], segments: Segment[], jointCount: number): (p: number[]) => [number, number][] {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k], p[k]);
    max[k] = Math.max(max[k], p[k]);
  }
  const h = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / VOXELS || 1;
  const pad = 2;
  const o = min.map((v) => v - pad * h);
  const [nx, ny, nz] = [0, 1, 2].map((k) => Math.ceil((max[k] - min[k]) / h) + 2 * pad + 1);
  const total = nx * ny * nz;
  const cell = (x: number, y: number, z: number) => x + nx * (y + ny * z);
  const voxelOf = (p: number[]) => {
    const x = Math.floor((p[0] - o[0]) / h), y = Math.floor((p[1] - o[1]) / h), z = Math.floor((p[2] - o[2]) / h);
    return x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz ? -1 : cell(x, y, z);
  };

  // 1. Surface, then outside, then body = not outside.
  const SURFACE = 1, OUTSIDE = 2;
  const grid = new Uint8Array(total);
  for (const [a, b, c] of triangles) {
    const edge = Math.max(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]), Math.hypot(c[0] - b[0], c[1] - b[1], c[2] - b[2]));
    const n = Math.max(1, Math.ceil(edge / (0.5 * h)));
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n - i; j++) {
      const u = i / n, v = j / n, w = 1 - u - v;
      const v0 = voxelOf([a[0] * w + b[0] * u + c[0] * v, a[1] * w + b[1] * u + c[1] * v, a[2] * w + b[2] * u + c[2] * v]);
      if (v0 >= 0) grid[v0] = SURFACE;
    }
  }
  const queue = new Int32Array(total);
  let head = 0, tail = 0;
  queue[tail++] = 0;
  grid[0] = OUTSIDE;
  const NX = [1, -1, nx, -nx, nx * ny, -nx * ny];
  while (head < tail) {
    const c = queue[head++];
    const x = c % nx, y = Math.floor(c / nx) % ny, z = Math.floor(c / (nx * ny));
    for (let k = 0; k < 6; k++) {
      if ((k === 0 && x === nx - 1) || (k === 1 && x === 0) || (k === 2 && y === ny - 1) || (k === 3 && y === 0) || (k === 4 && z === nz - 1) || (k === 5 && z === 0)) continue;
      const m = c + NX[k];
      if (grid[m] === 0) {
        grid[m] = OUTSIDE;
        queue[tail++] = m;
      }
    }
  }
  const body = (c: number) => c >= 0 && grid[c] !== OUTSIDE;
  const bodyCells: number[] = [];
  for (let c = 0; c < total; c++) if (grid[c] !== OUTSIDE) bodyCells.push(c);

  // 2. Spread each joint's distance through the body, keeping the 4 nearest joints per voxel.
  const K = 4;
  const bestD = new Uint16Array(total * K).fill(0xffff);
  const bestJ = new Uint16Array(total * K);
  const dist = new Uint16Array(total).fill(0xffff);
  // 26 neighbours with their step lengths in tenths of a voxel (face 10, edge 14, corner 17), so
  // distances follow the shape instead of counting every step the same.
  const offsets: number[] = [];
  const costs: number[] = [];
  for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!(dx || dy || dz)) continue;
    offsets.push(dx, dy, dz);
    costs.push([0, 10, 14, 17][Math.abs(dx) + Math.abs(dy) + Math.abs(dz)]);
  }
  const offer = (c: number, j: number, d: number): boolean => {
    const at = c * K;
    if (d >= bestD[at + K - 1]) return false;
    // A joint already listed for this voxel only moves up if this path is shorter.
    for (let k = 0; k < K; k++) {
      if (bestD[at + k] === 0xffff) break;
      if (bestJ[at + k] === j) {
        if (bestD[at + k] <= d) return false;
        for (let m = k; m < K - 1; m++) {
          bestD[at + m] = bestD[at + m + 1];
          bestJ[at + m] = bestJ[at + m + 1];
        }
        bestD[at + K - 1] = 0xffff;
        break;
      }
    }
    let k = K - 1;
    while (k > 0 && bestD[at + k - 1] > d) {
      bestD[at + k] = bestD[at + k - 1];
      bestJ[at + k] = bestJ[at + k - 1];
      k--;
    }
    bestD[at + k] = d;
    bestJ[at + k] = j;
    return true;
  };
  const byJoint = new Map<number, Segment[]>();
  for (const s of segments) byJoint.set(s.joint, [...(byJoint.get(s.joint) ?? []), s]);
  for (let j = 0; j < jointCount; j++) {
    const segs = byJoint.get(j);
    if (!segs) continue;
    // Seeds: body voxels along the segments; for a segment outside the body, the nearest body voxel.
    const seeds = new Set<number>();
    for (const { a, b } of segs) {
      const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      const steps = Math.max(1, Math.ceil(len / (0.5 * h)));
      let any = false;
      for (let t = 0; t <= steps; t++) {
        const c = voxelOf([a[0] + ((b[0] - a[0]) * t) / steps, a[1] + ((b[1] - a[1]) * t) / steps, a[2] + ((b[2] - a[2]) * t) / steps]);
        if (body(c)) {
          seeds.add(c);
          any = true;
        }
      }
      if (!any && bodyCells.length) {
        let nearest = bodyCells[0], bestD2 = Infinity;
        for (const c of bodyCells) {
          const cx = o[0] + ((c % nx) + 0.5) * h, cy = o[1] + ((Math.floor(c / nx) % ny) + 0.5) * h, cz = o[2] + (Math.floor(c / (nx * ny)) + 0.5) * h;
          const d = segmentDistance([cx, cy, cz], a, b);
          if (d < bestD2) {
            bestD2 = d;
            nearest = c;
          }
        }
        seeds.add(nearest);
      }
    }
    // Shortest paths through the body (Dijkstra with buckets: every step costs 10, 14 or 17).
    const touched: number[] = [];
    const buckets: number[][] = [];
    for (const c of seeds) {
      if (offer(c, j, 0)) {
        dist[c] = 0;
        touched.push(c);
        (buckets[0] ??= []).push(c);
      }
    }
    for (let d0 = 0; d0 < buckets.length; d0++) {
      const bucket = buckets[d0];
      if (!bucket) continue;
      for (let q = 0; q < bucket.length; q++) {
        const c = bucket[q];
        if (dist[c] !== d0) continue; // already reached by a shorter path
        const x = c % nx, y = Math.floor(c / nx) % ny, z = Math.floor(c / (nx * ny));
        for (let k = 0, s = 0; k < offsets.length; k += 3, s++) {
          const X = x + offsets[k], Y = y + offsets[k + 1], Z = z + offsets[k + 2];
          if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) continue;
          const m = cell(X, Y, Z);
          const d = d0 + costs[s];
          if (grid[m] === OUTSIDE || dist[m] <= d || d >= 0xffff) continue;
          if (dist[m] === 0xffff) touched.push(m);
          dist[m] = d;
          if (offer(m, j, d)) (buckets[d] ??= []).push(m);
        }
      }
      buckets[d0] = undefined as unknown as number[];
    }
    for (const c of touched) dist[c] = 0xffff;
  }

  return (p: number[]) => {
    let c = voxelOf(p);
    if (!body(c) || bestD[c * K] === 0xffff) {
      // A vertex whose own voxel isn't body (rounding at the surface): use the closest body neighbour.
      const x = Math.floor((p[0] - o[0]) / h), y = Math.floor((p[1] - o[1]) / h), z = Math.floor((p[2] - o[2]) / h);
      c = -1;
      for (let k = 0; k < offsets.length && c < 0; k += 3) {
        const m = cell(x + offsets[k], y + offsets[k + 1], z + offsets[k + 2]);
        if (m >= 0 && m < total && body(m) && bestD[m * K] !== 0xffff) c = m;
      }
      if (c < 0) return [];
    }
    const out: [number, number][] = [];
    for (let k = 0; k < K && bestD[c * K + k] !== 0xffff; k++) out.push([bestJ[c * K + k], bestD[c * K + k] + 10]);
    return out;
  };
}

/** Bones that never get weights unless they're the only bone: the floor root (UE5 "root") and held-prop bones. */
const NO_DEFORM = (name: string) => /^(root|mixamorig:?root)$/i.test(name) || /prop/i.test(name);

/** Distance from p to the segment a-b. */
function segmentDistance(p: number[], a: number[], b: number[]): number {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
  const len2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
  const t = len2 > 0 ? Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / len2)) : 0;
  const dx = ap[0] - ab[0] * t, dy = ap[1] - ab[1] * t, dz = ap[2] - ab[2] * t;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Give every vertex weights from the skeleton as it stands: each vertex is shared
 * among its 4 nearest bones (joint to child joints; a joint without children
 * reaches half its parent bone's length further).
 *
 * "geodesic" (default): distance is measured through the body, not through the air.
 * The model is filled with small cubes (voxels), and each bone's distance spreads
 * from the voxels it passes through, cube to cube, never across empty space. So an
 * arm held in front of the chest doesn't drive the chest: the way from the arm bone
 * to a chest vertex goes round through the shoulder. A bone outside the mesh (not
 * fitted yet) starts from the nearest part of the body. This is the idea behind
 * Maya's "geodesic voxel" binding.
 * "distance": plain distance to each bone; faster, but limbs near the body pull on it.
 *
 * Closer bones count far more ((nearest / this)^falloff), so the middle of the
 * forearm follows the forearm, and the elbow blends upper and lower arm.
 *
 * Replaces the first skin's weights; joints and inverse bind matrices are untouched,
 * so the mesh at rest stays exactly where it was.
 *
 * @param method "geodesic" (default) or "distance"; see above. A mesh without triangles falls back to "distance".
 * @throws when there's no skeleton, or the rig's bind pose differs per joint (then new
 *         weights would move the mesh at rest).
 */
export function autoWeights(glb: Uint8Array, method: "geodesic" | "distance" = "geodesic"): WeightsResult {
  const file = readGlb(glb);
  const { json, bin } = file;
  const skin = json.skins?.[0];
  if (!skin) throw new Error("this model has no skeleton; add one first");
  const nodes = json.nodes ?? [];
  const worlds = worldMatrices(json);
  const ibms = skin.inverseBindMatrices !== undefined ? readAccessor(json, bin, skin.inverseBindMatrices) : [];
  const products = skin.joints.map((node, i) => mul(worlds[node], ibms[i] ?? IDENTITY));
  // Rest position = sum of w_i x (B_i x IBM_i) x v. New weights keep it only if every product is the same.
  const rest = products[0];
  const spread = Math.max(...products.map((m) => Math.max(...m.map((v, k) => Math.abs(v - rest[k])))));
  if (spread > 1e-3) throw new Error("this rig's joints don't share one bind pose, so new weights would move the mesh; re-export it in its bind pose");

  // Joint tree within the skin, and each joint's segments.
  const slot = new Map(skin.joints.map((node, i) => [node, i]));
  const parentOf = new Map<number, number>();
  nodes.forEach((n, i) => n.children?.forEach((c) => parentOf.set(c, i)));
  const jointParent = skin.joints.map((node) => {
    for (let p = parentOf.get(node); p !== undefined; p = parentOf.get(p)) if (slot.has(p)) return slot.get(p)!;
    return -1;
  });
  const at = skin.joints.map((node) => [worlds[node][12], worlds[node][13], worlds[node][14]]);
  const names = skin.joints.map((node, i) => nodes[node].name ?? `joint ${i}`);
  const children = skin.joints.map((_, i) => jointParent.flatMap((p, c) => (p === i ? [c] : [])));
  const skip = names.map((n) => skin.joints.length > 1 && NO_DEFORM(n));
  if (skip.every(Boolean)) skip.fill(false);
  const segments: Segment[] = [];
  at.forEach((a, i) => {
    if (skip[i]) return;
    if (children[i].length) {
      for (const c of children[i]) segments.push({ joint: i, a, b: at[c] });
    } else if (jointParent[i] >= 0) {
      const p = at[jointParent[i]];
      segments.push({ joint: i, a, b: [a[0] + (a[0] - p[0]) * 0.5, a[1] + (a[1] - p[1]) * 0.5, a[2] + (a[2] - p[2]) * 0.5] });
    } else {
      segments.push({ joint: i, a, b: a });
    }
  });

  // Every vertex at rest, per POSITION accessor (primitives that share positions share weights).
  const meshNodes = nodes.flatMap((n, i) => (n.mesh !== undefined && n.skin === 0 ? [i] : []));
  const restPositions = new Map<number, number[][]>();
  const triangles: number[][][] = [];
  for (const i of meshNodes) {
    for (const prim of json.meshes![nodes[i].mesh!].primitives as { attributes: Record<string, number>; indices?: number; mode?: number }[]) {
      const posIndex = prim.attributes.POSITION;
      if (!restPositions.has(posIndex)) restPositions.set(posIndex, readAccessor(json, bin, posIndex).map((v) => apply(rest, v)));
      if ((prim.mode ?? 4) !== 4) continue; // triangles only
      const pts = restPositions.get(posIndex)!;
      const idx = prim.indices !== undefined ? readAccessor(json, bin, prim.indices).map((r) => r[0]) : pts.map((_, k) => k);
      for (let t = 0; t + 2 < idx.length; t += 3) triangles.push([pts[idx[t]], pts[idx[t + 1]], pts[idx[t + 2]]]);
    }
  }
  const allPoints = [...restPositions.values()].flat();
  // Distance of a point to each joint: through the voxelized body, or plain.
  const field = method === "geodesic" && triangles.length ? geodesicField(allPoints, triangles, segments, skin.joints.length) : null;
  const falloff = field ? 4 : 6;

  const perPositions = new Map<number, { joints: Uint8Array | Uint16Array; weights: Uint8Array }>();
  const counts = new Array(skin.joints.length).fill(0);
  const wide = skin.joints.length > 255;
  let vertices = 0;
  {
    for (const [posIndex, positions] of restPositions) {
      const js = wide ? new Uint16Array(positions.length * 4) : new Uint8Array(positions.length * 4);
      const ws = new Uint8Array(positions.length * 4);
      const best = new Map<number, number>();
      positions.forEach((p, n) => {
        best.clear();
        if (field) {
          for (const [j, d] of field(p)) best.set(j, d);
        }
        if (!best.size) {
          for (const { joint: j, a, b } of segments) {
            const d = segmentDistance(p, a, b);
            const prev = best.get(j);
            if (prev === undefined || d < prev) best.set(j, d);
          }
        }
        const top = [...best].sort((x, y) => x[1] - y[1]).slice(0, 4);
        const eps = 1e-6 + top[0][1] * 1e-3;
        let raw = top.map(([j, d]) => [j, ((top[0][1] + eps) / (d + eps)) ** falloff] as [number, number]);
        raw = raw.filter(([, w]) => w >= 0.02);
        const sum = raw.reduce((s, [, w]) => s + w, 0);
        // Bytes that add up to exactly 255; the largest takes the rounding.
        const bytes = raw.map(([, w]) => Math.round((w / sum) * 255));
        bytes[0] += 255 - bytes.reduce((s, b) => s + b, 0);
        raw.forEach(([j], k) => {
          js[n * 4 + k] = j;
          ws[n * 4 + k] = bytes[k];
          if (bytes[k] > 0) counts[j]++;
        });
      });
      vertices += positions.length;
      perPositions.set(posIndex, { joints: js, weights: ws });
    }
  }

  const out = writeWeights(file, meshNodes, perPositions, wide);
  return {
    glb: out,
    vertices,
    joints: names.map((name, i) => ({ name, vertices: counts[i] })),
    skipped: names.filter((_, i) => skip[i]),
  };
}

/**
 * Put new JOINTS_0 / WEIGHTS_0 (4 joints per vertex; weights as bytes adding up to 255) on every
 * primitive of the given mesh nodes, per POSITION accessor, and drop the old ones (compact).
 */
function writeWeights(
  file: Glb,
  meshNodes: number[],
  perPositions: Map<number, { joints: Uint8Array | Uint16Array; weights: Uint8Array }>,
  wide: boolean,
): Uint8Array {
  const { json, bin } = file;
  const nodes = json.nodes ?? [];
  const parts: Uint8Array[] = [bin];
  const length = { n: bin.length };
  const made = new Map<number, { JOINTS_0: number; WEIGHTS_0: number }>();
  for (const [posIndex, { joints, weights }] of perPositions) {
    const count = json.accessors![posIndex].count;
    const jBytes = new Uint8Array(joints.buffer, joints.byteOffset, joints.byteLength);
    const jView = json.bufferViews!.push({ buffer: 0, byteOffset: append(parts, length, jBytes), byteLength: jBytes.length, target: ARRAY_BUFFER }) - 1;
    const wView = json.bufferViews!.push({ buffer: 0, byteOffset: append(parts, length, weights), byteLength: weights.length, target: ARRAY_BUFFER }) - 1;
    made.set(posIndex, {
      JOINTS_0: json.accessors!.push({ bufferView: jView, componentType: wide ? 5123 : UNSIGNED_BYTE, count, type: "VEC4" }) - 1,
      WEIGHTS_0: json.accessors!.push({ bufferView: wView, componentType: UNSIGNED_BYTE, normalized: true, count, type: "VEC4" }) - 1,
    });
  }
  for (const i of meshNodes) {
    for (const prim of json.meshes![nodes[i].mesh!].primitives) {
      const m = made.get(prim.attributes.POSITION);
      if (!m) continue;
      delete prim.attributes.JOINTS_1;
      delete prim.attributes.WEIGHTS_1;
      Object.assign(prim.attributes, m);
    }
  }
  const pad = (4 - (length.n % 4)) % 4;
  if (pad) parts.push(new Uint8Array(pad));
  const joined = new Uint8Array(length.n + pad);
  let o = 0;
  for (const part of parts) {
    joined.set(part, o);
    o += part.length;
  }
  const out = compact(json, joined);
  json.buffers![0].byteLength = out.length;
  return writeGlb({ json, bin: out, rest: file.rest });
}

// ---- assigning an area to one joint ----

/**
 * Which vertices to assign. `box`: an axis-aligned box in scene coordinates (as readRig reports
 * positions). `screen`: a rectangle on screen; `matrix` (column-major) takes a vertex in mesh
 * coordinates to clip space, `rect` is [x0, y0, x1, y1] in normalized device coordinates (-1..1),
 * and `through` takes hidden vertices too (default: only those facing the camera in the rectangle).
 */
export type AssignRegion =
  | { box: { min: number[]; max: number[] } }
  | { screen: { matrix: number[]; rect: number[]; through?: boolean } };

export interface AssignResult {
  glb: Uint8Array;
  joint: string;
  /** Vertices that now follow the joint 100%. */
  vertices: number;
  /** Vertices around them that now blend towards it (Smooth edge). */
  blended: number;
}

/** Smooth edge: how far the blend reaches beyond the region, as a fraction of the model's size (its box diagonal). */
export const SMOOTH_MAX = 0.2;

/**
 * Give every vertex in a region 100% weight on one joint; all other vertices keep their weights.
 * Joints and inverse bind matrices are untouched, so the mesh at rest stays where it is.
 * @throws when there's no skeleton, the joint isn't in it, or the rig's bind pose differs per joint.
 */
export function assignWeights(glb: Uint8Array, joint: string | number, region: AssignRegion, smooth = 0): AssignResult {
  if (!(smooth >= 0 && smooth <= SMOOTH_MAX)) throw new Error(`smooth must be from 0 to ${SMOOTH_MAX} (a fraction of the model's size)`);
  const file = readGlb(glb);
  const { json, bin } = file;
  const skin = json.skins?.[0];
  if (!skin) throw new Error("this model has no skeleton; add one first");
  const nodes = json.nodes ?? [];
  // By name, or by place in the skin (Studio: three.js changes some names, e.g. drops ":").
  const matches = typeof joint === "number" ? (skin.joints[joint] !== undefined ? [joint] : []) : skin.joints.flatMap((node, i) => (nodes[node].name === joint ? [i] : []));
  if (!matches.length) throw new Error(typeof joint === "number" ? `no joint number ${joint}` : `no joint named "${joint}"`);
  if (matches.length > 1) throw new Error(`more than one joint is named "${joint}"`);
  const target = matches[0];
  const targetName = nodes[skin.joints[target]].name ?? `joint ${target}`;
  const worlds = worldMatrices(json);
  const ibms = skin.inverseBindMatrices !== undefined ? readAccessor(json, bin, skin.inverseBindMatrices) : [];
  const products = skin.joints.map((node, i) => mul(worlds[node], ibms[i] ?? IDENTITY));
  const rest = products[0];
  if (Math.max(...products.map((m) => Math.max(...m.map((v, k) => Math.abs(v - rest[k]))))) > 1e-3) {
    throw new Error("this rig's joints don't share one bind pose, so weights can't be edited safely");
  }

  const meshNodes = nodes.flatMap((n, i) => (n.mesh !== undefined && n.skin === 0 ? [i] : []));
  const wide = skin.joints.length > 255;
  // Current weights per POSITION accessor, as 4 joints + bytes per vertex.
  const data = new Map<number, { positions: number[][]; joints: Uint8Array | Uint16Array; weights: Uint8Array }>();
  for (const i of meshNodes) {
    for (const prim of json.meshes![nodes[i].mesh!].primitives) {
      const posIndex = prim.attributes.POSITION;
      if (data.has(posIndex)) continue;
      const positions = readAccessor(json, bin, posIndex);
      const js = wide ? new Uint16Array(positions.length * 4) : new Uint8Array(positions.length * 4);
      const ws = new Uint8Array(positions.length * 4);
      const oldJ = prim.attributes.JOINTS_0 !== undefined ? readAccessor(json, bin, prim.attributes.JOINTS_0) : [];
      const oldW = prim.attributes.WEIGHTS_0 !== undefined ? readAccessor(json, bin, prim.attributes.WEIGHTS_0) : [];
      positions.forEach((_, v) => {
        const w = oldW[v] ?? [1, 0, 0, 0];
        const sum = w.reduce((a, b) => a + Math.max(0, b), 0) || 1;
        const bytes = w.map((x) => Math.round((Math.max(0, x) / sum) * 255));
        bytes[0] += 255 - bytes.reduce((a, b) => a + b, 0);
        for (let c = 0; c < 4; c++) {
          // A weight that rounds to 0 lets go of its joint too (glTF validators flag a joint with no weight).
          js[v * 4 + c] = bytes[c] > 0 ? oldJ[v]?.[c] ?? 0 : 0;
          ws[v * 4 + c] = bytes[c];
        }
      });
      data.set(posIndex, { positions, joints: js, weights: ws });
    }
  }

  // Pick the vertices.
  const picked: [number, number][] = []; // [POSITION accessor, vertex]
  if ("box" in region) {
    const { min, max } = region.box;
    for (const [posIndex, { positions }] of data) {
      positions.forEach((v, n) => {
        const p = apply(rest, v);
        if (p.every((x, k) => x >= Math.min(min[k], max[k]) && x <= Math.max(min[k], max[k]))) picked.push([posIndex, n]);
      });
    }
  } else {
    const { matrix: m, rect, through } = region.screen;
    const [x0, x1] = [Math.min(rect[0], rect[2]), Math.max(rect[0], rect[2])];
    const [y0, y1] = [Math.min(rect[1], rect[3]), Math.max(rect[1], rect[3])];
    const inside: { key: [number, number]; x: number; y: number; depth: number }[] = [];
    let near = Infinity, far = -Infinity;
    for (const [posIndex, { positions }] of data) {
      positions.forEach((v, n) => {
        const w = m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15]; // distance in front of the camera
        if (w <= 0) return;
        near = Math.min(near, w);
        far = Math.max(far, w);
        const x = (m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12]) / w;
        const y = (m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13]) / w;
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) inside.push({ key: [posIndex, n], x, y, depth: w });
      });
    }
    if (through) {
      for (const p of inside) picked.push(p.key);
    } else {
      // Facing the camera: within a small depth of the nearest vertex in the same small cell of the
      // rectangle (a coarse depth buffer of the vertices themselves).
      const cells = 160;
      const sx = cells / Math.max(x1 - x0, y1 - y0, 1e-9);
      const gw = Math.ceil((x1 - x0) * sx) + 1;
      const gh = Math.ceil((y1 - y0) * sx) + 1;
      const front = new Float64Array(gw * gh).fill(Infinity);
      const cellOf = (p: { x: number; y: number }) => Math.floor((p.x - x0) * sx) + gw * Math.floor((p.y - y0) * sx);
      for (const p of inside) front[cellOf(p)] = Math.min(front[cellOf(p)], p.depth);
      const tolerance = 0.04 * (far - near);
      for (const p of inside) if (p.depth <= front[cellOf(p)] + tolerance) picked.push(p.key);
    }
  }

  // Smooth edge: around the region, blend towards the joint by distance along the surface.
  const blend = smooth > 0 && picked.length ? edgeBlend(json, bin, meshNodes, data, rest, picked, smooth) : [];
  for (const [posIndex, n] of picked) {
    const { joints, weights } = data.get(posIndex)!;
    joints.set([target, 0, 0, 0], n * 4);
    weights.set([255, 0, 0, 0], n * 4);
  }
  for (const [posIndex, n, t] of blend) {
    const { joints, weights } = data.get(posIndex)!;
    // Old weights scaled by (1 - t), plus t on the joint; then the 4 largest, as bytes adding up to 255.
    const mix = new Map<number, number>();
    for (let c = 0; c < 4; c++) {
      const w = weights[n * 4 + c] / 255;
      if (w > 0) mix.set(joints[n * 4 + c], (mix.get(joints[n * 4 + c]) ?? 0) + w * (1 - t));
    }
    mix.set(target, (mix.get(target) ?? 0) + t);
    const top = [...mix].sort((a, b) => b[1] - a[1]).slice(0, 4);
    const sum = top.reduce((a, [, w]) => a + w, 0) || 1;
    const bytes = top.map(([, w]) => Math.round((w / sum) * 255));
    bytes[0] += 255 - bytes.reduce((a, b) => a + b, 0);
    for (let c = 0; c < 4; c++) {
      const b = bytes[c] ?? 0;
      joints[n * 4 + c] = b > 0 ? top[c][0] : 0;
      weights[n * 4 + c] = b;
    }
  }
  return {
    glb: picked.length ? writeWeights(file, meshNodes, data, wide) : glb,
    joint: targetName,
    vertices: picked.length,
    blended: blend.length,
  };
}

/**
 * The vertices around a picked region and how much each should blend towards it: t = 1 right at
 * the edge, falling smoothly to 0 at `fraction` of the model's size, measured along the surface
 * (triangle edges, with split vertices at UV seams joined by position), so the blend runs up the
 * sleeve and doesn't jump across a gap to a nearby part.
 * @returns [POSITION accessor, vertex, t] for each vertex outside the region within reach.
 */
function edgeBlend(
  json: Gltf,
  bin: Uint8Array,
  meshNodes: number[],
  data: Map<number, { positions: number[][] }>,
  rest: M4,
  picked: [number, number][],
  fraction: number,
): [number, number, number][] {
  // One id per distinct position, across all primitives.
  const world = new Map<number, number[][]>();
  for (const [posIndex, { positions }] of data) world.set(posIndex, positions.map((v) => apply(rest, v)));
  const all = [...world.values()].flat();
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of all) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k], p[k]);
    max[k] = Math.max(max[k], p[k]);
  }
  const size = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  const reach = fraction * size;
  const snap = size * 1e-6;
  const ids = new Map<string, number>();
  const idOf = new Map<number, Int32Array>();
  const points: number[][] = [];
  for (const [posIndex, ps] of world) {
    const out = new Int32Array(ps.length);
    ps.forEach((p, n) => {
      const key = `${Math.round(p[0] / snap)},${Math.round(p[1] / snap)},${Math.round(p[2] / snap)}`;
      let id = ids.get(key);
      if (id === undefined) {
        id = points.length;
        ids.set(key, id);
        points.push(p);
      }
      out[n] = id;
    });
    idOf.set(posIndex, out);
  }
  // Neighbours from the triangles.
  const nbr: number[][] = points.map(() => []);
  const nodes = json.nodes ?? [];
  const seenPrim = new Set<string>();
  for (const i of meshNodes) {
    for (const prim of json.meshes![nodes[i].mesh!].primitives as { attributes: Record<string, number>; indices?: number; mode?: number }[]) {
      const posIndex = prim.attributes.POSITION;
      const key = `${posIndex}:${prim.indices}`;
      if (seenPrim.has(key) || (prim.mode ?? 4) !== 4) continue;
      seenPrim.add(key);
      const id = idOf.get(posIndex)!;
      const idx = prim.indices !== undefined ? readAccessor(json, bin, prim.indices).map((r) => r[0]) : [...id.keys()];
      for (let t = 0; t + 2 < idx.length; t += 3) {
        const [a, b, c] = [id[idx[t]], id[idx[t + 1]], id[idx[t + 2]]];
        nbr[a].push(b, c);
        nbr[b].push(a, c);
        nbr[c].push(a, b);
      }
    }
  }
  // Shortest distance along the surface from the region (Dijkstra with a binary heap, stopping at reach).
  const dist = new Float64Array(points.length).fill(Infinity);
  const inside = new Uint8Array(points.length);
  const heap: number[] = []; // ids, ordered by dist
  const push = (id: number) => {
    heap.push(id);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (dist[heap[p]] <= dist[heap[i]]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && dist[heap[l]] < dist[heap[m]]) m = l;
        if (r < heap.length && dist[heap[r]] < dist[heap[m]]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (const [posIndex, n] of picked) {
    const id = idOf.get(posIndex)![n];
    if (inside[id]) continue;
    inside[id] = 1;
    dist[id] = 0;
    push(id);
  }
  const done = new Uint8Array(points.length);
  while (heap.length) {
    const a = pop();
    if (done[a]) continue;
    done[a] = 1;
    const pa = points[a];
    for (const b of nbr[a]) {
      if (done[b]) continue;
      const pb = points[b];
      const d = dist[a] + Math.hypot(pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]);
      if (d < dist[b] && d < reach) {
        dist[b] = d;
        push(b);
      }
    }
  }
  const out: [number, number, number][] = [];
  for (const [posIndex, id] of idOf) {
    id.forEach((v, n) => {
      if (inside[v] || !(dist[v] < reach)) return;
      const x = 1 - dist[v] / reach;
      out.push([posIndex, n, x * x * (3 - 2 * x)]); // smoothstep: soft at both ends of the blend
    });
  }
  return out;
}

/**
 * Rebuild the binary chunk with only the data something still uses: accessors that meshes,
 * skins or animations reference, and the buffer views those accessors and images need.
 * Indices are renumbered everywhere they appear. So replacing weights again and again doesn't
 * grow the file. Files with compression or other extensions that point at data are left as they are.
 */
function compact(json: Gltf, bin: Uint8Array): Uint8Array {
  const j = json as Gltf & Record<string, unknown>;
  const ext = (j.extensionsUsed as string[] | undefined) ?? [];
  if (ext.some((e) => /draco|meshopt|instancing|basisu/i.test(e))) return bin; // these point at data in ways not handled here
  type Prim = { attributes: Record<string, number>; indices?: number; targets?: Record<string, number>[] };
  type Anim = { samplers: { input: number; output: number }[] };
  const prims = (json.meshes ?? []).flatMap((m) => m.primitives as Prim[]);
  const anims = (j.animations as Anim[] | undefined) ?? [];
  const images = (j.images as { bufferView?: number }[] | undefined) ?? [];
  const accessors = json.accessors ?? [];
  const views = json.bufferViews ?? [];

  const usedAcc = new Set<number>();
  for (const p of prims) {
    Object.values(p.attributes).forEach((a) => usedAcc.add(a));
    if (p.indices !== undefined) usedAcc.add(p.indices);
    p.targets?.forEach((t) => Object.values(t).forEach((a) => usedAcc.add(a)));
  }
  for (const s of json.skins ?? []) if (s.inverseBindMatrices !== undefined) usedAcc.add(s.inverseBindMatrices);
  for (const a of anims) for (const s of a.samplers) usedAcc.add(s.input).add(s.output);
  const usedView = new Set<number>();
  usedAcc.forEach((a) => accessors[a]?.bufferView !== undefined && usedView.add(accessors[a].bufferView!));
  images.forEach((im) => im.bufferView !== undefined && usedView.add(im.bufferView));
  if (views.some((v) => v.buffer !== 0)) return bin;

  const accMap = new Map<number, number>();
  const viewMap = new Map<number, number>();
  const parts: Uint8Array[] = [];
  const length = { n: 0 };
  const newViews: typeof views = [];
  views.forEach((v, i) => {
    if (!usedView.has(i)) return;
    viewMap.set(i, newViews.length);
    const off = v.byteOffset ?? 0;
    newViews.push({ ...v, byteOffset: append(parts, length, bin.subarray(off, off + v.byteLength)) });
  });
  json.accessors = accessors.filter((a, i) => {
    if (!usedAcc.has(i)) return false;
    accMap.set(i, accMap.size);
    if (a.bufferView !== undefined) a.bufferView = viewMap.get(a.bufferView);
    return true;
  });
  json.bufferViews = newViews;
  images.forEach((im) => {
    if (im.bufferView !== undefined) im.bufferView = viewMap.get(im.bufferView);
  });
  const re = (i: number) => accMap.get(i)!;
  for (const p of prims) {
    for (const k of Object.keys(p.attributes)) p.attributes[k] = re(p.attributes[k]);
    if (p.indices !== undefined) p.indices = re(p.indices);
    p.targets?.forEach((t) => Object.keys(t).forEach((k) => (t[k] = re(t[k]))));
  }
  for (const s of json.skins ?? []) if (s.inverseBindMatrices !== undefined) s.inverseBindMatrices = re(s.inverseBindMatrices);
  for (const a of anims) for (const s of a.samplers) {
    s.input = re(s.input);
    s.output = re(s.output);
  }
  const pad = (4 - (length.n % 4)) % 4;
  if (pad) parts.push(new Uint8Array(pad));
  const out = new Uint8Array(length.n + pad);
  let o = 0;
  for (const part of parts) {
    out.set(part, o);
    o += part.length;
  }
  return out;
}
