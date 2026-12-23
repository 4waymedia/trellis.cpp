// "New skeleton" panel: pick a default rig (rig-templates.ts) and its options
// for a model that has no skeleton. main.ts does the rest: it writes the rig
// into a copy of the GLB (rig-glb.ts) and opens it in the Rig view, where the
// joints are fitted with the handles.

import {
  defaultOptions,
  FOOT_TYPES,
  footHasToes,
  RIG_KINDS,
  type FootType,
  type ChainDirection,
  type HumanoidOptions,
  type QuadrupedOptions,
  type RigKind,
  type RigOptions,
} from "./rig-templates";

interface Choice<T> {
  value: T;
  label: string;
  title?: string;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** Foot type (3 x 2 grid), plus a toe count when the type has toes. Changing the type redraws the fields. */
function footFields(o: { foot: FootType; toes: number }, redraw: () => void): HTMLElement[] {
  const type = segField("Feet", FOOT_TYPES, o.foot, (v) => {
    o.foot = v;
    redraw();
  });
  type.querySelector(".seg")?.classList.add("rig-grid3");
  if (!footHasToes(o.foot)) return [type];
  return [type, segField("Toes per foot", nums([1, 2, 3, 4, 5]), o.toes, (v) => (o.toes = v))];
}

/** Label above a segmented control; picking a choice calls onPick. */
function segField<T>(label: string, choices: Choice<T>[], value: T, onPick: (v: T) => void): HTMLElement {
  const wrap = el("div", "field");
  const seg = el("div", "seg compact");
  seg.setAttribute("role", "radiogroup");
  seg.setAttribute("aria-label", label);
  const buttons = choices.map((c) => {
    const b = el("button", "seg-opt", c.label);
    b.type = "button";
    b.setAttribute("role", "radio");
    if (c.title) b.title = c.title;
    b.addEventListener("click", () => {
      buttons.forEach((o, i) => {
        o.classList.toggle("on", choices[i].value === c.value);
        o.setAttribute("aria-checked", String(choices[i].value === c.value));
      });
      onPick(c.value);
    });
    const on = c.value === value;
    b.classList.toggle("on", on);
    b.setAttribute("aria-checked", String(on));
    return b;
  });
  seg.append(...buttons);
  wrap.append(el("span", "field-label", label), seg);
  return wrap;
}

function textField(label: string, value: string, onInput: (v: string) => void): HTMLElement {
  const wrap = el("label", "field ctl");
  const input = el("input");
  input.value = value;
  input.spellcheck = false;
  input.addEventListener("input", () => onInput(input.value));
  wrap.append(el("span", "field-label", label), input);
  return wrap;
}

const nums = (values: number[]): Choice<number>[] => values.map((v) => ({ value: v, label: String(v) }));
const onOff: Choice<boolean>[] = [
  { value: false, label: "Off" },
  { value: true, label: "On" },
];

export class RigCreator {
  private kind: RigKind = "humanoid";
  /** Options per kind, so switching kinds and back keeps what was set. */
  private options = new Map<RigKind, RigOptions>(RIG_KINDS.map((k) => [k.value, defaultOptions(k.value)]));
  private fields = el("div", "rig-create-fields");
  private createBtn = el("button", "primary-btn small", "Create skeleton");

  /**
   * @param panel    The card to fill.
   * @param onCreate Called with the chosen options; resolves when the rigged model is shown.
   */
  constructor(
    private panel: HTMLElement,
    private onCreate: (options: RigOptions) => Promise<void>,
  ) {
    const title = el("span", "rig-title", "New skeleton");
    const intro = el(
      "span",
      "rig-detail",
      "This model has no skeleton. Pick a starting rig; it's placed inside the model's bounds, then you fit the joints with the handles.",
    );
    const kinds = segField("Rig", RIG_KINDS, this.kind, (k) => {
      this.kind = k;
      this.renderFields();
    });
    kinds.querySelector(".seg")?.classList.add("rig-kinds");
    const note = el(
      "span",
      "rig-detail",
      "Skeleton only: every vertex follows the root bone until weights are added. Save GLB writes <name>_rig.glb.",
    );
    this.createBtn.type = "button";
    this.createBtn.addEventListener("click", () => void this.create());
    panel.replaceChildren(title, intro, kinds, this.fields, note, this.createBtn);
    this.renderFields();
  }

  setOpen(open: boolean): void {
    this.panel.classList.toggle("hidden", !open);
  }

  get isOpen(): boolean {
    return !this.panel.classList.contains("hidden");
  }

  private async create(): Promise<void> {
    this.createBtn.disabled = true;
    try {
      await this.onCreate({ ...this.options.get(this.kind)! });
    } finally {
      this.createBtn.disabled = false;
    }
  }

  /** Options shown for the current kind. Each control writes straight into its options object. */
  private renderFields(): void {
    const o = this.options.get(this.kind)!;
    const rows: HTMLElement[] = [];
    switch (o.kind) {
      case "humanoid": {
        const h = o as HumanoidOptions;
        const hs = <K extends keyof HumanoidOptions>(key: K) => (v: HumanoidOptions[K]) => (h[key] = v);
        rows.push(
          segField("Bone names", [
            { value: "ue5", label: "UE5", title: "Unreal Mannequin: pelvis, spine_01, upperarm_l…" },
            { value: "mixamo", label: "Mixamo", title: "mixamorig:Hips, mixamorig:LeftArm…" },
            { value: "simple", label: "Simple", title: "Hips, Spine1, LeftUpperArm…" },
          ], h.naming, hs("naming")),
          segField("Body", [
            { value: "realistic", label: "Realistic" },
            { value: "chibi", label: "Chibi", title: "Big head, short legs" },
          ], h.body, hs("body")),
          segField("Arms", [
            { value: "a", label: "A-pose", title: "Arms angled down 45°" },
            { value: "t", label: "T-pose", title: "Arms straight out" },
          ], h.arms, hs("arms")),
          segField("Spine bones", nums([2, 3, 4, 5]), h.spine, hs("spine")),
          segField("Neck bones", nums([1, 2]), h.neck, hs("neck")),
          segField<HumanoidOptions["hand"]>("Hands", [
            { value: "simple", label: "Simple", title: "The hand bone only: enough to hold, wave and swing" },
            { value: "fingers", label: "Fingers", title: "Fingers and thumb with their own bones" },
          ], h.hand, (v) => {
            h.hand = v;
            this.renderFields();
          }),
        );
        if (h.hand === "fingers") {
          rows.push(
            segField("Fingers (besides the thumb)", nums([1, 2, 3, 4]), h.fingers, hs("fingers")),
            segField("Thumb", onOff, h.thumb, hs("thumb")),
            segField("Bones per finger", nums([1, 2, 3]), h.fingerBones, hs("fingerBones")),
          );
        }
        rows.push(
          ...footFields(h, () => this.renderFields()),
          segField("Tail bones", nums([0, 2, 3, 4, 6, 8]), h.tail, hs("tail")),
          segField("Prop bone (right hand)", onOff, h.prop, hs("prop")),
        );
        break;
      }
      case "quadruped": {
        const q = o as QuadrupedOptions;
        const qs = <K extends keyof QuadrupedOptions>(key: K) => (v: QuadrupedOptions[K]) => (q[key] = v);
        rows.push(
          segField("Bone names", [
            { value: "ue5", label: "UE5 style", title: "pelvis, spine_01, thigh_l…" },
            { value: "simple", label: "Simple", title: "Hips, Spine1, LeftBackUpperLeg…" },
          ], q.naming, qs("naming")),
          segField("Spine bones", nums([2, 3, 4, 5]), q.spine, qs("spine")),
          segField("Neck bones", nums([1, 2, 3]), q.neck, qs("neck")),
          segField("Tail bones", nums([0, 2, 3, 4, 6, 8]), q.tail, qs("tail")),
          ...footFields(q, () => this.renderFields()),
        );
        break;
      }
      case "chain":
        rows.push(
          textField("Bone name prefix", o.prefix, (v) => (o.prefix = v)),
          segField("Bones", nums([2, 3, 4, 6, 8, 12, 16]), o.bones, (v) => (o.bones = v)),
          segField<ChainDirection>("Runs", [
            { value: "up", label: "Up" },
            { value: "down", label: "Down" },
            { value: "forward", label: "Fwd", title: "Forward (+Z)" },
            { value: "back", label: "Back" },
            { value: "left", label: "Left", title: "+X" },
            { value: "right", label: "Right", title: "-X" },
          ], o.direction, (v) => (o.direction = v)),
        );
        rows[rows.length - 1].querySelector(".seg")?.classList.add("rig-grid3");
        break;
      case "single":
        rows.push(textField("Bone name", o.name, (v) => (o.name = v)));
        break;
    }
    this.fields.replaceChildren(...rows);
  }
}
