// Rig view: shows a rigged model's skeleton over the viewer. You can turn one
// joint at a time to test how the mesh bends, and move joints with an X/Y/Z
// handle on the selected joint (or drag the joint itself across the screen).
// A moved joint takes its children along; its parent stays where it is.
//
// Turning is a test pose only; it is never saved. Moving a joint changes the
// rig: the mesh stays where it is, the joint's inverse bind matrix is updated
// to match, and exportGlb() writes both into a copy of the GLB.
//
// The skeleton is drawn as an SVG on top of <model-viewer>, projected with the
// viewer's own camera every frame. That keeps bones visible through the mesh
// and joints clickable at a fixed size, while drags anywhere else still orbit.

// Minimal structural types for the three.js objects involved. They come from
// model-viewer's bundled three.js, so new math objects are built from existing
// ones' constructors (same approach as the wireframe in viewer.ts).
interface Mat4 {
  clone(): Mat4;
  copy(m: Mat4): Mat4;
  equals(m: Mat4): boolean;
  invert(): Mat4;
  multiply(m: Mat4): Mat4;
  premultiply(m: Mat4): Mat4;
  fromArray(a: ArrayLike<number>, offset?: number): Mat4;
  toArray(a: number[], offset?: number): number[];
}
interface Vec3 {
  x: number;
  y: number;
  z: number;
  set(x: number, y: number, z: number): Vec3;
  clone(): Vec3;
  copy(v: Vec3): Vec3;
  equals(v: Vec3): boolean;
  setFromMatrixPosition(m: Mat4): Vec3;
  project(camera: unknown): Vec3;
  unproject(camera: unknown): Vec3;
}
interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
  clone(): Quat;
  copy(q: Quat): Quat;
  multiply(q: Quat): Quat;
  setFromEuler(e: unknown): Quat;
}
interface Bone {
  isBone?: boolean;
  name: string;
  parent: Bone | null;
  children: Bone[];
  position: Vec3;
  quaternion: Quat;
  scale: Vec3;
  rotation: object;
  matrixWorld: Mat4;
  updateMatrixWorld(force?: boolean): void;
  updateWorldMatrix(parents: boolean, children: boolean): void;
  worldToLocal(v: Vec3): Vec3;
}
interface BufferAttr {
  count: number;
  getComponent(vertex: number, component: number): number;
}
interface SkinnedMesh {
  isSkinnedMesh?: boolean;
  skeleton: { bones: Bone[]; boneInverses: Mat4[] };
  geometry: Geometry;
  material: unknown;
  matrixWorld: Mat4;
  bindMatrix: Mat4;
  bindMatrixInverse: Mat4;
}
interface Camera {
  projectionMatrix: Mat4;
  matrixWorldInverse: Mat4;
}
/** What the Assign area box hands to main.ts: the joint and the region for rig-glb.ts assignWeights. */
export interface AssignRequest {
  /** The joint's place in the file's skin (skin.joints order). */
  joint: number;
  /** Its name as shown here, for messages. */
  label: string;
  /** Mesh coordinates to clip space, column-major. */
  matrix: number[];
  /** [x0, y0, x1, y1] in normalized device coordinates. */
  rect: number[];
  through: boolean;
  /** Smooth edge: blend reach as a fraction of the model's size (0 = hard edge). */
  smooth: number;
}

/** Edge choices for Assign area: how far the blend reaches beyond the box. */
const EDGES = [
  { smooth: 0, label: "Hard", title: "Exactly the box: a sharp line where it meets the next part" },
  { smooth: 0.03, label: "Soft", title: "Vertices just outside blend towards the joint, so the seam bends softly" },
  { smooth: 0.06, label: "Softer", title: "A wider blend beyond the box" },
];
interface Geometry {
  attributes: Record<string, BufferAttr | undefined>;
  setAttribute(name: string, attribute: unknown): void;
  deleteAttribute(name: string): void;
}
/** The material the weight view draws with (built from the model's own material class). */
interface HeatMaterial {
  vertexColors: boolean;
  metalness: number;
  roughness: number;
  color: { setRGB(r: number, g: number, b: number): void };
  dispose(): void;
}
/** A colour attribute for the weight view. */
interface ColorAttr {
  needsUpdate: boolean;
}
/** One mesh while the weight view is on: what to put back when it goes off. */
interface HeatMesh {
  mesh: SkinnedMesh;
  material: unknown;
  color: BufferAttr | undefined;
  heat: HeatMaterial;
  colors: Float32Array;
  attr: ColorAttr;
}

/**
 * Weight colours, 0 to 1: dark blue (no weight), blue, cyan, green, yellow, red (full).
 * Exported for the legend's CSS gradient to match.
 */
export const HEAT_STOPS: [number, number, number, number][] = [
  [0, 0.08, 0.1, 0.32],
  [0.05, 0.1, 0.3, 0.85],
  [0.3, 0.1, 0.8, 0.9],
  [0.5, 0.2, 0.85, 0.3],
  [0.75, 0.95, 0.85, 0.15],
  [1, 0.95, 0.15, 0.1],
];
function heatColor(w: number, out: Float32Array, at: number): void {
  let i = 1;
  while (i < HEAT_STOPS.length - 1 && w > HEAT_STOPS[i][0]) i++;
  const [t0, r0, g0, b0] = HEAT_STOPS[i - 1];
  const [t1, r1, g1, b1] = HEAT_STOPS[i];
  const t = Math.max(0, Math.min(1, (w - t0) / (t1 - t0 || 1)));
  out[at] = r0 + (r1 - r0) * t;
  out[at + 1] = g0 + (g1 - g0) * t;
  out[at + 2] = b0 + (b1 - b0) * t;
}
/**
 * Joint positions, test rotations and inverse bind matrices, by joint name: what Ctrl+Z
 * puts back. By name, so it still applies after the file is reloaded (e.g. undoing Auto weights).
 */
export type RigState = { name: string; position: number[]; turn: [number, number, number]; inverse: number[] | null }[];

/** The parts of model-viewer's scene the rig view uses (see Viewer.rigScene). */
export interface RigScene {
  camera: unknown;
  traverse(fn: (o: unknown) => void): void;
  queueRender(): void;
}

/** One joint: its bone, its place in the tree and its test rotation. */
interface Joint {
  bone: Bone;
  label: string;
  depth: number;
  /** Index of the nearest ancestor joint, or -1 for a root. */
  parent: number;
  /** Vertices this joint has any weight on. 0 = turning it alone moves nothing. */
  verts: number;
  /** Rotation in the file, and the test rotation on top of it (degrees, joint's own axes). */
  rest: Quat;
  turn: [number, number, number];
  /** Position in the file (local to its parent), to tell moved joints apart and to undo moves. */
  home: Vec3;
  row: HTMLButtonElement;
  dot: SVGCircleElement;
  line: SVGLineElement | null;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const AXES = ["X", "Y", "Z"] as const;
/** Weights at or below this are treated as none. */
const MIN_WEIGHT = 1e-4;
/** Pointer travel (px) before a press on a joint becomes a drag. */
const DRAG_START_PX = 3;
/** Length of the X/Y/Z handle arms on screen (px). */
const ARM_PX = 64;
/** An axis pointing at the camera shorter than this (px per arm) is hidden: it can't be dragged usefully. */
const MIN_ARM_PX = 10;
const AXIS_VECTORS: [number, number, number][] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/** glTF JSON fields that exportGlb() reads or writes. */
interface GltfNode {
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  matrix?: number[];
}
interface Gltf {
  nodes?: GltfNode[];
  skins?: { joints: number[]; inverseBindMatrices?: number }[];
  accessors?: { bufferView?: number; byteOffset?: number; count: number; componentType: number; type: string }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteStride?: number }[];
}
const FLOAT = 5126;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

/** "mixamorig:LeftArm" -> "LeftArm"; other names are kept as they are. */
const shortName = (name: string) => name.replace(/^mixamorig\d*:?/, "") || name || "(unnamed)";

/** Count the vertices each bone has weight on, across all skinned meshes. */
function countVertices(meshes: SkinnedMesh[]): Map<Bone, number> {
  const counts = new Map<Bone, number>();
  for (const mesh of meshes) {
    const { skinIndex, skinWeight } = mesh.geometry.attributes;
    if (!skinIndex || !skinWeight) continue;
    for (let v = 0; v < skinWeight.count; v++) {
      const seen = new Set<number>(); // a joint can fill two slots of one vertex
      for (let c = 0; c < 4; c++) {
        if (skinWeight.getComponent(v, c) > MIN_WEIGHT) seen.add(skinIndex.getComponent(v, c));
      }
      for (const i of seen) {
        const bone = mesh.skeleton.bones[i];
        if (bone) counts.set(bone, (counts.get(bone) ?? 0) + 1);
      }
    }
  }
  return counts;
}

export class RigView {
  private scene: RigScene | null = null;
  private joints: Joint[] = [];
  private selected = -1;
  private open = false;
  private frame = 0;
  /** Bones in the file's skin order (skin.joints), for exportGlb(). */
  private skinBones: Bone[] = [];
  /** Every inverse bind matrix of each bone (one per skinned mesh, shared ones once), and its value in the file. */
  private inverses = new Map<Bone, Mat4[]>();
  private fileInverse = new Map<Bone, Mat4>();
  /**
   * The drag in progress, from pointerdown to pointerup. axis -1 = the joint
   * dragged across the screen; 0/1/2 = along world X/Y/Z by its handle.
   */
  private drag: {
    index: number;
    axis: number;
    pointer: number;
    x: number;
    y: number;
    withChildren: boolean;
    started: boolean;
    depth: number;
    start: Vec3 | null;
    /** Axis drags: the axis direction on screen (unit) and pixels per world unit along it. */
    dir: [number, number];
    pxPerUnit: number;
  } | null = null;
  /** The X/Y/Z handle drawn on the selected joint. */
  private gizmo = document.createElementNS(SVG_NS, "g");
  private arms: { line: SVGLineElement; tip: SVGCircleElement; text: SVGTextElement }[] = [];

  private svg = document.createElementNS(SVG_NS, "svg");
  private label = document.createElementNS(SVG_NS, "text");
  private tree = document.createElement("div");
  private title = document.createElement("span");
  private detail = document.createElement("span");
  private sliders: { input: HTMLInputElement; value: HTMLElement }[] = [];
  private resetJointBtn = document.createElement("button");
  private resetPoseBtn = document.createElement("button");
  private resetMovesBtn = document.createElement("button");
  private removeBtn = document.createElement("button");
  private removeHandler: (() => void) | null = null;
  private weightsBtn = document.createElement("button");
  private weightsNote = document.createElement("span");
  private weightsHandler: (() => void) | null = null;
  /** The skinned meshes of the loaded model (one per geometry). */
  private meshes: SkinnedMesh[] = [];
  /** Whether the weight view is wanted; it stays on across reloads (e.g. after Auto weights). */
  private heatOn = false;
  private heatMeshes: HeatMesh[] = [];
  private heatBtn = document.createElement("button");
  private legend = document.createElement("div");
  /** Assign area: drawing a box assigns what's inside to the selected joint. Stays on across reloads. */
  private assignOn = false;
  private assignThrough = false;
  private assignSmooth = 0.03;
  private assignHandler: ((r: AssignRequest) => void) | null = null;
  private assignBtn = document.createElement("button");
  private assignOptions = document.createElement("div");
  private catcher = document.createElementNS(SVG_NS, "rect");
  private box = document.createElementNS(SVG_NS, "rect");
  private boxStart: { x: number; y: number; pointer: number } | null = null;
  /** A slider drag in progress (one undo step per drag, not per tick). */
  private sliding = false;
  /** Called just before every edit (move, turn, reset) with the state to go back to; main.ts keeps the undo history. */
  onEdit: ((before: RigState) => void) | null = null;
  private moved = document.createElement("span");

  /**
   * @param mount The viewer mount; the skeleton is drawn over it.
   * @param panel The card holding the joint tree and the rotation controls.
   */
  constructor(mount: HTMLElement, private panel: HTMLElement) {
    this.svg.classList.add("rig-overlay", "hidden");
    // Assign area: a see-through layer that takes the drag instead of the camera, and the box itself.
    this.catcher.classList.add("rig-catcher", "hidden");
    this.catcher.setAttribute("width", "100%");
    this.catcher.setAttribute("height", "100%");
    this.box.classList.add("rig-box", "hidden");
    this.catcher.addEventListener("pointerdown", (e) => this.startBox(e));
    this.catcher.addEventListener("pointermove", (e) => this.moveBox(e));
    this.catcher.addEventListener("pointerup", (e) => this.endBox(e));
    this.catcher.addEventListener("pointercancel", () => this.cancelBox());
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.assignOn) this.setAssignMode(false);
    });
    this.label.classList.add("rig-label");
    this.buildGizmo();
    mount.appendChild(this.svg);
    this.buildPanel();
  }

  /** Whether the loaded model has a skeleton. */
  get hasRig(): boolean {
    return this.joints.length > 0;
  }

  /** Joints in the loaded model. */
  get jointCount(): number {
    return this.joints.length;
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** Show a "Remove skeleton" button that calls this (a rig added in Studio), or hide it (null). */
  set onRemove(handler: (() => void) | null) {
    this.removeHandler = handler;
    this.removeBtn.classList.toggle("hidden", !handler);
  }

  /** Show the Auto weights button, which calls this. */
  set onWeights(handler: (() => void) | null) {
    this.weightsHandler = handler;
    this.weightsBtn.classList.toggle("hidden", !handler);
  }

  /** Show that Auto weights is running (it takes a second or two on big models). */
  setWeightsBusy(busy: boolean): void {
    this.weightsBtn.disabled = busy;
    this.weightsBtn.textContent = busy ? "Computing…" : "Auto weights";
  }

  /** Show the Assign area button, which hands each box to this. */
  set onAssign(handler: ((r: AssignRequest) => void) | null) {
    this.assignHandler = handler;
    this.assignBtn.classList.toggle("hidden", !handler);
    if (!handler) this.setAssignMode(false);
  }

  /**
   * Turn Assign area on or off. On: the camera stops taking drags (a box is drawn instead), the
   * test pose is reset so the box matches the rest pose, and the weight view comes on.
   */
  setAssignMode(on: boolean): void {
    const was = this.assignOn;
    this.assignOn = on && this.hasRig && !!this.assignHandler;
    this.assignBtn.classList.toggle("on", this.assignOn);
    this.assignBtn.setAttribute("aria-pressed", String(this.assignOn));
    this.assignBtn.textContent = this.assignOn ? "Done assigning" : "Assign area";
    this.assignOptions.classList.toggle("hidden", !this.assignOn);
    this.catcher.classList.toggle("hidden", !this.assignOn);
    this.cancelBox();
    if (this.assignOn && !was) {
      if (this.joints.some((j) => j.turn.some((d) => d !== 0))) {
        this.edit();
        this.resetPose();
      }
      if (!this.heatOn) this.setWeightView(true);
    }
  }

  private svgPoint(e: PointerEvent): { x: number; y: number } {
    const r = this.svg.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private startBox(e: PointerEvent): void {
    if (e.button !== 0 || !this.assignOn) return;
    e.preventDefault();
    e.stopPropagation();
    this.boxStart = { ...this.svgPoint(e), pointer: e.pointerId };
    this.catcher.setPointerCapture(e.pointerId);
    this.drawBox(this.boxStart, this.boxStart);
    this.box.classList.remove("hidden");
  }

  private moveBox(e: PointerEvent): void {
    if (!this.boxStart || this.boxStart.pointer !== e.pointerId) return;
    this.drawBox(this.boxStart, this.svgPoint(e));
  }

  private drawBox(a: { x: number; y: number }, b: { x: number; y: number }): void {
    this.box.setAttribute("x", String(Math.min(a.x, b.x)));
    this.box.setAttribute("y", String(Math.min(a.y, b.y)));
    this.box.setAttribute("width", String(Math.abs(a.x - b.x)));
    this.box.setAttribute("height", String(Math.abs(a.y - b.y)));
  }

  private cancelBox(): void {
    this.boxStart = null;
    this.box.classList.add("hidden");
  }

  /** Box done: turn it into a region in the mesh's own coordinates and hand it over. */
  private endBox(e: PointerEvent): void {
    const start = this.boxStart;
    if (!start || start.pointer !== e.pointerId) return;
    const end = this.svgPoint(e);
    this.cancelBox();
    const joint = this.joints[this.selected];
    const mesh = this.meshes[0];
    const camera = this.scene?.camera as Camera | undefined;
    if (!joint || !mesh || !camera || Math.abs(end.x - start.x) < 4 || Math.abs(end.y - start.y) < 4) return;
    // Rendered position = mesh.matrixWorld x bindMatrixInverse x (B x IBM) x bindMatrix x v, and at rest
    // B x IBM is the same for every joint, so the root's will do.
    const root = this.joints[0];
    root.bone.updateWorldMatrix(true, false);
    const inverse = this.inverses.get(root.bone)?.[0];
    if (!inverse) return;
    const matrix = camera.projectionMatrix.clone()
      .multiply(camera.matrixWorldInverse)
      .multiply(mesh.matrixWorld)
      .multiply(mesh.bindMatrixInverse)
      .multiply(root.bone.matrixWorld)
      .multiply(inverse)
      .multiply(mesh.bindMatrix)
      .toArray([]);
    const { clientWidth: w, clientHeight: h } = this.svg;
    const ndc = (p: { x: number; y: number }) => [(p.x / w) * 2 - 1, 1 - (p.y / h) * 2];
    const index = this.skinBones.indexOf(joint.bone);
    if (index < 0) return;
    this.assignHandler?.({ joint: index, label: joint.label, matrix, rect: [...ndc(start), ...ndc(end)], through: this.assignThrough, smooth: this.assignSmooth });
  }

  /** Joints, test rotations and inverse bind matrices as they are now (see RigState). */
  snapshot(): RigState {
    return this.joints.map((j) => ({
      name: j.bone.name,
      position: [j.bone.position.x, j.bone.position.y, j.bone.position.z],
      turn: [...j.turn],
      inverse: this.inverses.get(j.bone)?.[0]?.toArray([]) ?? null,
    }));
  }

  /** Put back a snapshot; joints are matched by name, and ones it doesn't list stay as they are. */
  restoreState(state: RigState): void {
    const byName = new Map(state.map((s) => [s.name, s]));
    for (const j of this.joints) {
      const s = byName.get(j.bone.name);
      if (!s) continue;
      j.bone.position.set(s.position[0], s.position[1], s.position[2]);
      j.turn = [...s.turn];
      this.apply(j);
      if (s.inverse) for (const m of this.inverses.get(j.bone) ?? []) m.fromArray(s.inverse);
    }
    for (const j of this.joints) if (j.parent < 0) j.bone.updateMatrixWorld(true);
    this.refreshControls();
    this.scene?.queueRender();
  }

  /** Record the state before an edit, for undo. */
  private edit(): void {
    this.onEdit?.(this.snapshot());
  }

  /** Whether any joint has been moved (Save GLB then writes the edited rig). */
  get isEdited(): boolean {
    return this.joints.some((j) => !j.bone.position.equals(j.home));
  }

  /** Read the skeleton of a newly loaded model (null scene = nothing to read). */
  attach(scene: RigScene | null): void {
    const keep = this.joints[this.selected]?.bone.name;
    this.heatMeshes = []; // the old model and its materials are gone
    this.scene = scene;
    this.joints = [];
    this.selected = -1;
    this.skinBones = [];
    this.inverses.clear();
    this.fileInverse.clear();
    this.drag = null;
    this.tree.replaceChildren();
    this.svg.replaceChildren();
    const meshes: SkinnedMesh[] = [];
    const seen = new Set<unknown>(); // the wireframe overlay shares its mesh's geometry
    scene?.traverse((o) => {
      const mesh = o as SkinnedMesh;
      if (!mesh.isSkinnedMesh || seen.has(mesh.geometry)) return;
      seen.add(mesh.geometry);
      meshes.push(mesh);
    });
    this.meshes = meshes;
    if (meshes.length) {
      this.readJoints(meshes);
      this.readInverses(meshes);
    }
    // Keep the same joint selected across reloads (Auto weights, Assign area, undo).
    const again = keep ? this.joints.findIndex((j) => j.bone.name === keep) : -1;
    this.select(again >= 0 ? again : this.joints.length ? 0 : -1);
    if (this.assignOn) this.setAssignMode(this.hasRig);
    if (!this.hasRig) this.setOpen(false);
    else if (this.heatOn && this.open) this.applyHeat();
  }

  /** Show or hide the skeleton and its panel. Closing puts the model back in its original pose. */
  setOpen(open: boolean): void {
    this.open = open && this.hasRig;
    this.svg.classList.toggle("hidden", !this.open);
    this.panel.classList.toggle("hidden", !this.open);
    cancelAnimationFrame(this.frame);
    if (this.open) {
      this.draw();
      if (this.heatOn) this.applyHeat();
    } else {
      this.resetPose();
      this.removeHeat(); // the model's own look outside the Rig view
    }
  }

  // ---- weight view ----

  /** Colour the model by the selected joint's weights (true), or show its own materials (false). */
  setWeightView(on: boolean): void {
    this.heatOn = on;
    this.heatBtn.classList.toggle("on", on);
    this.heatBtn.setAttribute("aria-pressed", String(on));
    this.heatBtn.textContent = on ? "Hide weights" : "Show weights";
    this.legend.classList.toggle("hidden", !on);
    if (on && this.open) this.applyHeat();
    else this.removeHeat();
  }

  /**
   * Swap each skinned mesh's material for a plain one that draws per-vertex colours, and give its
   * geometry a colour attribute. Classes come from the model's own objects (model-viewer's three.js).
   * Being a skinned mesh still, it bends with the test pose.
   */
  private applyHeat(): void {
    if (!this.heatMeshes.length) {
      for (const mesh of this.meshes) {
        const attrs = mesh.geometry.attributes;
        const source = attrs.skinWeight as (BufferAttr & { isInterleavedBufferAttribute?: boolean }) | undefined;
        const plain = [attrs.skinWeight, attrs.position, attrs.skinIndex].find(
          (a) => a && !(a as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute,
        );
        if (!source || !plain) continue;
        const AttrCtor = plain.constructor as new (array: Float32Array, itemSize: number) => ColorAttr;
        const MatCtor = (mesh.material as object).constructor as new () => HeatMaterial;
        const colors = new Float32Array(source.count * 3);
        const attr = new AttrCtor(colors, 3);
        const heat = new MatCtor();
        heat.vertexColors = true;
        heat.color.setRGB(1, 1, 1);
        heat.metalness = 0;
        heat.roughness = 0.75;
        this.heatMeshes.push({ mesh, material: mesh.material, color: attrs.color, heat, colors, attr });
        mesh.geometry.setAttribute("color", attr);
        mesh.material = heat;
      }
    }
    this.paintHeat();
  }

  /** Fill the colours from the selected joint's weight on each vertex. */
  private paintHeat(): void {
    if (!this.heatMeshes.length) return;
    const bone = this.joints[this.selected]?.bone;
    for (const { mesh, colors, attr } of this.heatMeshes) {
      const index = bone ? mesh.skeleton.bones.indexOf(bone) : -1;
      const { skinIndex, skinWeight } = mesh.geometry.attributes;
      if (!skinIndex || !skinWeight) continue;
      for (let v = 0; v < skinWeight.count; v++) {
        let w = 0;
        for (let c = 0; c < 4; c++) if (skinIndex.getComponent(v, c) === index) w += skinWeight.getComponent(v, c);
        heatColor(w, colors, v * 3);
      }
      attr.needsUpdate = true;
    }
    this.scene?.queueRender();
  }

  /** Put the model's own materials (and any colour attribute it had) back. */
  private removeHeat(): void {
    for (const { mesh, material, color, heat } of this.heatMeshes) {
      mesh.material = material;
      if (color) mesh.geometry.setAttribute("color", color);
      else mesh.geometry.deleteAttribute("color");
      heat.dispose();
    }
    if (this.heatMeshes.length) this.scene?.queueRender();
    this.heatMeshes = [];
  }

  // ---- reading the skeleton ----

  private readJoints(meshes: SkinnedMesh[]): void {
    const bones = new Set(meshes.flatMap((m) => m.skeleton.bones));
    const counts = countVertices(meshes);
    const add = (bone: Bone, parent: number, depth: number) => {
      const index = this.joints.length;
      this.joints.push(this.makeJoint(bone, index, parent, depth, counts.get(bone) ?? 0));
      walk(bone, index, depth + 1);
    };
    // Bones may sit under plain nodes, so look through those for the next bone.
    const walk = (node: Bone, parent: number, depth: number) => {
      for (const child of node.children) {
        if (bones.has(child)) add(child, parent, depth);
        else walk(child, parent, depth);
      }
    };
    const hasBoneAbove = (bone: Bone) => {
      for (let p = bone.parent; p; p = p.parent) if (bones.has(p)) return true;
      return false;
    };
    for (const bone of bones) if (!hasBoneAbove(bone)) add(bone, -1, 0);
    // Assign catcher at the back (so joints stay clickable), then lines, dots (never covered by a
    // bone), label and the X/Y/Z handle; the Assign box on top.
    this.svg.append(this.catcher, ...this.joints.flatMap((j) => (j.line ? [j.line] : [])));
    this.svg.append(...this.joints.map((j) => j.dot), this.label, this.gizmo, this.box);
    this.tree.append(...this.joints.map((j) => j.row));
  }

  private readInverses(meshes: SkinnedMesh[]): void {
    this.skinBones = meshes[0].skeleton.bones;
    for (const mesh of meshes) {
      mesh.skeleton.bones.forEach((bone, i) => {
        const m = mesh.skeleton.boneInverses[i];
        const list = this.inverses.get(bone) ?? [];
        if (m && !list.includes(m)) list.push(m);
        this.inverses.set(bone, list);
        if (m && !this.fileInverse.has(bone)) this.fileInverse.set(bone, m.clone());
      });
    }
  }

  private makeJoint(bone: Bone, index: number, parent: number, depth: number, verts: number): Joint {
    const label = shortName(bone.name);
    const row = document.createElement("button");
    row.type = "button";
    row.className = "rig-row" + (verts ? "" : " empty");
    row.style.paddingLeft = `${8 + depth * 8}px`;
    row.textContent = label;
    row.title = `${bone.name} · ${verts.toLocaleString("en-US")} vertices`;
    row.addEventListener("click", () => this.select(index));

    const dot = document.createElementNS(SVG_NS, "circle");
    dot.classList.add("rig-joint");
    dot.classList.toggle("empty", !verts);
    dot.addEventListener("pointerdown", (e) => this.startDrag(index, -1, e));
    dot.addEventListener("pointermove", (e) => this.moveDrag(e));
    dot.addEventListener("pointerup", (e) => this.endDrag(e));
    dot.addEventListener("pointercancel", (e) => this.endDrag(e));

    const line = parent >= 0 ? document.createElementNS(SVG_NS, "line") : null;
    line?.classList.add("rig-bone");
    return {
      bone, label, depth, parent, verts, row, dot, line,
      rest: bone.quaternion.clone(),
      turn: [0, 0, 0],
      home: bone.position.clone(),
    };
  }

  // ---- panel ----

  private buildPanel(): void {
    this.tree.className = "rig-tree";
    this.title.className = "rig-title";
    this.detail.className = "rig-detail";
    const rows = AXES.map((axis, a) => {
      const row = document.createElement("label");
      row.className = "rig-slider";
      const input = document.createElement("input");
      input.type = "range";
      input.min = "-180";
      input.max = "180";
      input.step = "1";
      input.setAttribute("aria-label", `Rotate ${axis}`);
      const value = document.createElement("span");
      value.className = "mono";
      input.addEventListener("input", () => {
        if (!this.sliding) this.edit(); // one undo step per drag of the slider
        this.sliding = true;
        this.turn(a, Number(input.value));
      });
      input.addEventListener("change", () => (this.sliding = false));
      row.append(axis, input, value);
      this.sliders.push({ input, value });
      return row;
    });
    const button = (btn: HTMLButtonElement, text: string, onClick: () => void) => {
      btn.type = "button";
      btn.className = "ghost-btn";
      btn.textContent = text;
      btn.addEventListener("click", onClick);
      return btn;
    };
    const buttons = document.createElement("div");
    buttons.className = "rig-buttons";
    buttons.append(
      button(this.resetJointBtn, "Reset joint", () => {
        this.edit();
        this.resetJoint();
      }),
      button(this.resetPoseBtn, "Reset pose", () => {
        this.edit();
        this.resetPose();
      }),
    );
    const note = document.createElement("span");
    note.className = "rig-detail";
    note.textContent = "Turning is a test pose and is never saved.";
    const moveHead = document.createElement("span");
    moveHead.className = "rig-title";
    moveHead.textContent = "Move joints";
    const moveNote = document.createElement("span");
    moveNote.className = "rig-detail";
    moveNote.textContent =
      "Drag the X, Y or Z handle on the selected joint, or the joint itself across the screen. " +
      "Its children move with it and the mesh stays put. Hold Shift to move the joint alone.";
    this.moved.className = "rig-detail";
    const moveButtons = document.createElement("div");
    moveButtons.className = "rig-buttons";
    moveButtons.append(
      button(this.resetMovesBtn, "Undo all moves", () => {
        this.edit();
        this.resetMoves();
      }),
      button(this.removeBtn, "Remove skeleton", () => this.removeHandler?.()),
    );
    this.removeBtn.classList.add("hidden");
    const weightsHead = document.createElement("span");
    weightsHead.className = "rig-title";
    weightsHead.textContent = "Weights";
    this.weightsNote.className = "rig-detail";
    const weightButtons = document.createElement("div");
    weightButtons.className = "rig-buttons";
    weightButtons.append(
      button(this.heatBtn, "Show weights", () => this.setWeightView(!this.heatOn)),
      button(this.weightsBtn, "Auto weights", () => this.weightsHandler?.()),
    );
    // Assign area: button, then (while on) Visible only / Through and a hint.
    const assignRow = document.createElement("div");
    assignRow.className = "rig-buttons";
    assignRow.append(button(this.assignBtn, "Assign area", () => this.setAssignMode(!this.assignOn)));
    this.assignBtn.setAttribute("aria-pressed", "false");
    this.assignBtn.title = "Drag a box on the model: everything inside follows the selected joint 100%";
    this.assignBtn.classList.add("hidden");
    this.assignOptions.className = "rig-assign hidden";
    const seg = document.createElement("div");
    seg.className = "seg compact";
    const opts = [
      { through: false, label: "Visible only", title: "Only what faces you inside the box" },
      { through: true, label: "Through", title: "Everything inside the box, front to back" },
    ].map((o) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "seg-opt" + (o.through === this.assignThrough ? " on" : "");
      b.textContent = o.label;
      b.title = o.title;
      b.addEventListener("click", () => {
        this.assignThrough = o.through;
        opts.forEach((x, i) => x.classList.toggle("on", [false, true][i] === o.through));
      });
      return b;
    });
    seg.append(...opts);
    const edgeSeg = document.createElement("div");
    edgeSeg.className = "seg compact";
    edgeSeg.setAttribute("aria-label", "Edge");
    const edgeOpts = EDGES.map((o) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "seg-opt" + (o.smooth === this.assignSmooth ? " on" : "");
      b.textContent = o.label;
      b.title = o.title;
      b.addEventListener("click", () => {
        this.assignSmooth = o.smooth;
        edgeOpts.forEach((x, i) => x.classList.toggle("on", EDGES[i].smooth === o.smooth));
      });
      return b;
    });
    edgeSeg.append(...edgeOpts);
    const edgeLabel = document.createElement("span");
    edgeLabel.className = "field-label";
    edgeLabel.textContent = "Edge";
    const hint = document.createElement("span");
    hint.className = "rig-detail";
    hint.textContent = "Drag a box on the model: inside follows the selected joint 100%. Click a joint to switch. Esc or the button again to stop.";
    this.assignOptions.append(seg, edgeLabel, edgeSeg, hint);
    this.heatBtn.setAttribute("aria-pressed", "false");
    this.heatBtn.title = "Colour the model by how much the selected joint moves each part: blue none, red full";
    this.weightsBtn.classList.add("hidden");
    // Legend: the same colours as heatColor().
    this.legend.className = "rig-legend hidden";
    const bar = document.createElement("span");
    bar.className = "rig-legend-bar";
    bar.style.background = `linear-gradient(to right, ${HEAT_STOPS.map(([t, r, g, b]) => `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}) ${t * 100}%`).join(", ")})`;
    const ends = document.createElement("span");
    ends.className = "rig-legend-ends";
    ends.innerHTML = "<span>none</span><span>selected joint's weight</span><span>full</span>";
    this.legend.append(bar, ends);
    const undoNote = document.createElement("span");
    undoNote.className = "rig-detail";
    undoNote.textContent = "Ctrl+Z undoes the last change.";
    this.panel.append(
      this.tree, this.title, this.detail, ...rows, buttons, note,
      moveHead, moveNote, this.moved, moveButtons,
      weightsHead, this.weightsNote, weightButtons, this.legend, assignRow, this.assignOptions, undoNote,
    );
  }

  private select(index: number): void {
    this.selected = index;
    this.joints.forEach((j, i) => {
      j.row.classList.toggle("on", i === index);
      j.dot.classList.toggle("on", i === index);
    });
    const joint = this.joints[index];
    // Scroll the tree only; scrollIntoView could also shift the page.
    if (this.heatMeshes.length) this.paintHeat();
    if (joint && this.open) {
      const top = joint.row.offsetTop - this.tree.offsetTop;
      const visible = top >= this.tree.scrollTop && top + joint.row.offsetHeight <= this.tree.scrollTop + this.tree.clientHeight;
      if (!visible) this.tree.scrollTop = top - this.tree.clientHeight / 2;
    }
    this.refreshControls();
  }

  private refreshControls(): void {
    const joint = this.joints[this.selected];
    this.title.textContent = joint?.label ?? "";
    this.label.textContent = joint?.label ?? "";
    this.detail.textContent = !joint
      ? ""
      : joint.verts
        ? `Has weight on ${joint.verts.toLocaleString("en-US")} vertices`
        : "No vertices follow this joint directly";
    this.sliders.forEach(({ input, value }, a) => {
      const deg = joint?.turn[a] ?? 0;
      input.value = String(deg);
      value.textContent = `${deg}°`;
    });
    this.resetJointBtn.disabled = !joint || joint.turn.every((d) => d === 0);
    this.resetPoseBtn.disabled = this.joints.every((j) => j.turn.every((d) => d === 0));
    const moved = this.joints.filter((j) => !j.bone.position.equals(j.home)).length;
    this.resetMovesBtn.disabled = moved === 0;
    this.moved.textContent = moved ? `${moved} joint${moved > 1 ? "s" : ""} changed. Save GLB writes them.` : "";
    const weighted = this.joints.filter((j) => j.verts > 0).length;
    this.weightsNote.textContent =
      weighted <= 1 && this.joints.length > 1
        ? "No weights yet: turning shows the bones only. Fit the joints, then Auto weights."
        : "Auto weights shares each vertex among its nearest bones, measured through the body, from the joints as they are now. It replaces the current weights.";
    this.weightsNote.classList.toggle("rig-warn", weighted <= 1 && this.joints.length > 1);
  }

  // ---- moving joints ----

  private buildGizmo(): void {
    this.gizmo.classList.add("rig-gizmo");
    AXES.forEach((axis, a) => {
      const line = document.createElementNS(SVG_NS, "line");
      const tip = document.createElementNS(SVG_NS, "circle");
      const text = document.createElementNS(SVG_NS, "text");
      for (const el of [line, tip, text]) el.classList.add("rig-axis", `axis-${axis.toLowerCase()}`);
      tip.setAttribute("r", "7");
      text.textContent = axis;
      for (const el of [line, tip]) {
        el.addEventListener("pointerdown", (e) => this.startDrag(this.selected, a, e as PointerEvent));
        el.addEventListener("pointermove", (e) => this.moveDrag(e as PointerEvent));
        el.addEventListener("pointerup", (e) => this.endDrag(e as PointerEvent));
        el.addEventListener("pointercancel", (e) => this.endDrag(e as PointerEvent));
      }
      this.gizmo.append(line, text, tip);
      this.arms.push({ line, tip, text });
    });
  }

  /** World position -> pixel position over the viewer (and depth, -1..1). */
  private toScreen(v: Vec3): { x: number; y: number; z: number } {
    const p = v.clone().project(this.scene!.camera);
    return { x: ((p.x + 1) / 2) * this.svg.clientWidth, y: ((1 - p.y) / 2) * this.svg.clientHeight, z: p.z };
  }

  private worldPos(bone: Bone): Vec3 {
    bone.updateWorldMatrix(true, false);
    return bone.position.clone().setFromMatrixPosition(bone.matrixWorld);
  }

  /** How world axis `a` looks on screen at `at`: unit direction and pixels per world unit. */
  private axisOnScreen(at: Vec3, a: number): { dir: [number, number]; pxPerUnit: number } {
    const step = 0.01; // small enough that perspective is near-linear over it
    const [ax, ay, az] = AXIS_VECTORS[a];
    const p0 = this.toScreen(at);
    const p1 = this.toScreen(at.clone().set(at.x + ax * step, at.y + ay * step, at.z + az * step));
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy) || 1e-9;
    return { dir: [dx / len, dy / len], pxPerUnit: len / step };
  }

  private startDrag(index: number, axis: number, e: PointerEvent): void {
    if (e.button !== 0 || !this.joints[index] || !this.scene) return;
    e.preventDefault();
    e.stopPropagation();
    if (index !== this.selected) this.select(index);
    this.drag = {
      index, axis, pointer: e.pointerId, x: e.clientX, y: e.clientY,
      withChildren: !e.shiftKey, started: false, depth: 0, start: null, dir: [0, 0], pxPerUnit: 1,
    };
    (e.target as Element).setPointerCapture(e.pointerId);
  }

  private moveDrag(e: PointerEvent): void {
    const drag = this.drag;
    if (!drag || drag.pointer !== e.pointerId || !this.scene) return;
    const joint = this.joints[drag.index];
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_START_PX) return;
      this.edit();
      this.resetPose(); // moves are made in the file's pose
      drag.started = true;
      drag.start = this.worldPos(joint.bone);
      drag.depth = this.toScreen(drag.start).z;
      if (drag.axis >= 0) Object.assign(drag, this.axisOnScreen(drag.start, drag.axis));
      this.svg.classList.add("dragging");
    }
    let world: Vec3;
    if (drag.axis >= 0) {
      // Along one world axis: the pointer's travel projected onto that axis on screen.
      const t = ((e.clientX - drag.x) * drag.dir[0] + (e.clientY - drag.y) * drag.dir[1]) / drag.pxPerUnit;
      const [ax, ay, az] = AXIS_VECTORS[drag.axis];
      const s = drag.start!;
      world = s.clone().set(s.x + ax * t, s.y + ay * t, s.z + az * t);
    } else {
      // Across the screen, keeping the joint's depth from the camera.
      const rect = this.svg.getBoundingClientRect();
      const x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const y = 1 - ((e.clientY - rect.top) / rect.height) * 2;
      world = drag.start!.clone().set(x, y, drag.depth).unproject(this.scene.camera);
    }
    this.moveJoint(drag.index, world, drag.withChildren);
    this.refreshControls();
    this.scene.queueRender();
  }

  private endDrag(e: PointerEvent): void {
    if (!this.drag || this.drag.pointer !== e.pointerId) return;
    this.svg.classList.remove("dragging");
    this.drag = null;
  }

  /**
   * Put a joint at a world position without moving the mesh.
   *
   * Only translation changes, so each affected bone's world matrix B becomes
   * B' with the same rotation. Keeping its skinning matrix B x IBM unchanged
   * needs IBM' = inv(B') x B x IBM, which is what keeps the mesh in place.
   * Without children, they are given new local positions so they stay where
   * they are in the world; with them, they move along and get the same fix.
   */
  private moveJoint(index: number, world: Vec3, withChildren: boolean): void {
    const joint = this.joints[index];
    const bone = joint.bone;
    bone.updateWorldMatrix(true, true);
    const affected = withChildren ? this.subtree(index) : [joint];
    const before = affected.map((j) => j.bone.matrixWorld.clone());
    const kids = withChildren ? [] : this.joints.filter((j) => j.bone.parent === bone);
    const kidsAt = kids.map((k) => k.bone.position.clone().setFromMatrixPosition(k.bone.matrixWorld));

    bone.position.copy(bone.parent ? bone.parent.worldToLocal(world.clone()) : world);
    bone.updateMatrixWorld(true);
    kids.forEach((k, i) => k.bone.position.copy(bone.worldToLocal(kidsAt[i])));
    bone.updateMatrixWorld(true);

    affected.forEach((j, i) => {
      const fix = j.bone.matrixWorld.clone().invert().multiply(before[i]);
      for (const m of this.inverses.get(j.bone) ?? []) m.premultiply(fix);
    });
  }

  /** A joint and all joints below it (the list is in depth-first order). */
  private subtree(index: number): Joint[] {
    const depth = this.joints[index].depth;
    let end = index + 1;
    while (end < this.joints.length && this.joints[end].depth > depth) end++;
    return this.joints.slice(index, end);
  }

  /** Put every joint back where the file has it. */
  private resetMoves(): void {
    this.resetPose();
    for (const j of this.joints) {
      j.bone.position.copy(j.home);
      for (const m of this.inverses.get(j.bone) ?? []) m.copy(this.fileInverse.get(j.bone)!);
    }
    for (const j of this.joints) if (j.parent < 0) j.bone.updateMatrixWorld(true);
    this.refreshControls();
    this.scene?.queueRender();
  }

  /**
   * A copy of the loaded GLB with the moved joints: their translations in the
   * nodes, and their inverse bind matrices. Everything else (mesh, weights,
   * textures, other nodes) is copied byte for byte.
   *
   * @param glb The file the viewer loaded; it isn't modified.
   * @throws for files this can't write safely (not one skin, matrices missing or not float).
   */
  async exportGlb(glb: Blob): Promise<Blob> {
    this.resetPose(); // the test pose is never saved
    const bytes = new Uint8Array(await glb.arrayBuffer());
    const view = new DataView(bytes.buffer);
    const jsonLength = view.getUint32(12, true);
    if (view.getUint32(16, true) !== CHUNK_JSON) throw new Error("not a GLB with a JSON chunk");
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))) as Gltf;
    const binAt = 20 + jsonLength;
    if (bytes.length < binAt + 8 || view.getUint32(binAt + 4, true) !== CHUNK_BIN) throw new Error("the GLB has no binary chunk");
    const binEnd = binAt + 8 + view.getUint32(binAt, true);
    const bin = bytes.slice(binAt + 8, binEnd);
    const after = bytes.subarray(binEnd);

    const skin = json.skins?.length === 1 ? json.skins[0] : null;
    if (!skin) throw new Error("saving moved joints needs a model with exactly one skin");
    if (skin.joints.length !== this.skinBones.length) throw new Error("the skeleton doesn't match the file");
    const acc = skin.inverseBindMatrices !== undefined ? json.accessors?.[skin.inverseBindMatrices] : undefined;
    const bv = acc?.bufferView !== undefined ? json.bufferViews?.[acc.bufferView] : undefined;
    if (!acc || !bv || bv.buffer !== 0 || acc.componentType !== FLOAT || acc.type !== "MAT4") {
      throw new Error("the file's inverse bind matrices can't be edited");
    }
    const stride = bv.byteStride ?? 64;
    const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const floats = new DataView(bin.buffer);

    this.skinBones.forEach((bone, i) => {
      const joint = this.joints.find((j) => j.bone === bone);
      const node = json.nodes?.[skin.joints[i]];
      if (!joint || !node || bone.position.equals(joint.home)) return;
      node.translation = [bone.position.x, bone.position.y, bone.position.z];
      if (node.matrix) {
        delete node.matrix; // three.js already split it into the same TRS
        node.rotation = [joint.rest.x, joint.rest.y, joint.rest.z, joint.rest.w];
        node.scale = [bone.scale.x, bone.scale.y, bone.scale.z];
      }
    });
    this.skinBones.forEach((bone, i) => {
      const now = this.inverses.get(bone)?.[0];
      const was = this.fileInverse.get(bone);
      if (!now || !was || now.equals(was)) return;
      const fix = now.clone().multiply(was.clone().invert());
      const at = start + i * stride;
      const cells: number[] = [];
      for (let c = 0; c < 16; c++) cells.push(floats.getFloat32(at + c * 4, true));
      const out = now.clone().fromArray(cells).premultiply(fix).toArray([]);
      out.forEach((v, c) => floats.setFloat32(at + c * 4, v, true));
    });

    let text = JSON.stringify(json);
    while (new TextEncoder().encode(text).length % 4) text += " ";
    const jsonBytes = new TextEncoder().encode(text);
    const head = new DataView(new ArrayBuffer(20));
    const total = 20 + jsonBytes.length + 8 + bin.length + after.length;
    head.setUint32(0, 0x46546c67, true);
    head.setUint32(4, 2, true);
    head.setUint32(8, total, true);
    head.setUint32(12, jsonBytes.length, true);
    head.setUint32(16, CHUNK_JSON, true);
    const binHead = new DataView(new ArrayBuffer(8));
    binHead.setUint32(0, bin.length, true);
    binHead.setUint32(4, CHUNK_BIN, true);
    return new Blob([head.buffer, jsonBytes, binHead.buffer, bin, after], { type: "model/gltf-binary" });
  }

  // ---- posing ----

  private turn(axis: number, degrees: number): void {
    const joint = this.joints[this.selected];
    if (!joint) return;
    joint.turn[axis] = degrees;
    this.apply(joint);
    this.refreshControls();
    this.scene?.queueRender();
  }

  /** Set the bone to its original rotation followed by the test rotation. */
  private apply({ bone, rest, turn }: Joint): void {
    const EulerCtor = bone.rotation.constructor as new (x: number, y: number, z: number) => object;
    const [x, y, z] = turn.map((d) => (d * Math.PI) / 180);
    bone.quaternion.copy(rest).multiply(rest.clone().setFromEuler(new EulerCtor(x, y, z)));
  }

  private resetJoint(): void {
    const joint = this.joints[this.selected];
    if (joint) this.restore([joint]);
  }

  /** Put every joint back to the rotation stored in the file. */
  resetPose(): void {
    this.restore(this.joints);
  }

  private restore(joints: Joint[]): void {
    for (const j of joints) {
      j.turn = [0, 0, 0];
      j.bone.quaternion.copy(j.rest);
    }
    this.refreshControls();
    this.scene?.queueRender();
  }

  // ---- drawing ----

  /** Project every joint to the screen; repeats each frame while open so it follows the camera. */
  private draw = (): void => {
    if (!this.open || !this.scene) return;
    this.frame = requestAnimationFrame(this.draw);
    const { clientWidth: w, clientHeight: h } = this.svg;
    const at = this.joints.map(({ bone }) => {
      const VecCtor = bone.position.constructor as new () => Vec3;
      const p = new VecCtor().setFromMatrixPosition(bone.matrixWorld).project(this.scene!.camera);
      return { x: ((p.x + 1) / 2) * w, y: ((1 - p.y) / 2) * h };
    });
    this.joints.forEach((j, i) => {
      const p = at[i];
      j.dot.setAttribute("cx", String(p.x));
      j.dot.setAttribute("cy", String(p.y));
      j.dot.setAttribute("r", i === this.selected ? "6" : "4");
      if (!j.line) return;
      j.line.setAttribute("x1", String(at[j.parent].x));
      j.line.setAttribute("y1", String(at[j.parent].y));
      j.line.setAttribute("x2", String(p.x));
      j.line.setAttribute("y2", String(p.y));
    });
    const s = at[this.selected];
    this.gizmo.classList.toggle("hidden", !s);
    if (!s) return;
    this.label.setAttribute("x", String(s.x + 11));
    this.label.setAttribute("y", String(s.y - 10));
    const here = this.worldPos(this.joints[this.selected].bone);
    const onScreen = AXES.map((_, a) => this.axisOnScreen(here, a));
    const longest = Math.max(...onScreen.map((o) => o.pxPerUnit));
    this.arms.forEach(({ line, tip, text }, a) => {
      const { dir, pxPerUnit } = onScreen[a];
      // Foreshortened like the axis itself; one seen end-on is hidden, as it can't be dragged usefully.
      const len = (ARM_PX * pxPerUnit) / longest;
      const hidden = len < MIN_ARM_PX;
      for (const el of [line, tip, text]) el.classList.toggle("hidden", hidden);
      const ex = s.x + dir[0] * len;
      const ey = s.y + dir[1] * len;
      line.setAttribute("x1", String(s.x));
      line.setAttribute("y1", String(s.y));
      line.setAttribute("x2", String(ex));
      line.setAttribute("y2", String(ey));
      tip.setAttribute("cx", String(ex));
      tip.setAttribute("cy", String(ey));
      text.setAttribute("x", String(ex + dir[0] * 13 - 4));
      text.setAttribute("y", String(ey + dir[1] * 13 + 4));
    });
  };
}
