// trellis-rig: skeletons for GLB files from the command line.
//
//   trellis-rig templates [--json]
//   trellis-rig info <model.glb> [--json]
//   trellis-rig add  <model.glb> --kind humanoid [options] [-o out.glb] [--overwrite] [--json]
//   trellis-rig move <model.glb> --joint hand_l (--by x,y,z | --to x,y,z) [--alone]
//                    (-o out.glb | --in-place) [--overwrite] [--json]
//   trellis-rig weights <model.glb> (-o out.glb | --in-place) [--overwrite] [--json]
//   trellis-rig assign <model.glb> --joint hand_r --box x0,y0,z0,x1,y1,z1 (-o out.glb | --in-place)
//
// Exit codes: 0 done, 1 the command failed (message on stderr), 2 bad usage.

import { parseArgs } from "node:util";
import { add, assign, info, move, parseVec, templates, weights } from "./commands";
import { OPTION_SPECS, flagOf } from "./options";

const USAGE = `trellis-rig: add, inspect and fit skeletons in GLB files

Commands
  templates                 List rig kinds, their options and defaults
  info <model.glb>          Joints, hierarchy, positions, weighted vertices
  add <model.glb>           Add a default skeleton to a model without one
      --kind <k>            humanoid | quadruped | chain | single (required)
      -o, --output <file>   Default: <model>_rig.glb
  move <model.glb>          Move a joint; the mesh stays where it is
      --joint <name>        Joint to move (see info)
      --by <x,y,z>          Offset in scene units, or
      --to <x,y,z>          Position in the scene
      --alone               Leave its children where they are (default: they move along)
      -o, --output <file>   Write here, or
      --in-place            update the input file
  weights <model.glb>       Weight every vertex from the skeleton as it stands
                            (nearest bones share it); replaces the current weights
      --method <m>          geodesic (default: measured through the body) | distance
      -o, --output <file> | --in-place
  assign <model.glb>        Everything inside a box follows one joint 100%
      --joint <name>        e.g. the hand that holds a staff
      --box <x0,y0,z0,x1,y1,z1>  Corners in scene units (info shows the model's box)
      --smooth <f>          Blend beyond the box, as a fraction of the model's size
                            (0 hard, 0.03 soft, 0.06 softer; max 0.2)
      -o, --output <file> | --in-place

Common
  --overwrite               Replace an existing output file
  --json                    Print the result as JSON (for scripts and agents)
  -h, --help

Options for add (Studio's defaults when left out)
${OPTION_SPECS.map((s) => {
  const v = s.type === "enum" ? s.values.join("|") : s.type === "int" ? `${s.min}-${s.max}` : s.type === "bool" ? "on|off" : "text";
  return `  --${flagOf(s.key).padEnd(14)} ${v.padEnd(36)} ${s.help} [${s.kinds.join(", ")}]`;
}).join("\n")}

Examples
  trellis-rig add reaper.glb --kind humanoid --body chibi --hand fingers --fingers 3 --foot shoe
  trellis-rig info reaper_rig.glb
  trellis-rig move reaper_rig.glb --joint hand_l --by 0,-0.04,0 --in-place
  trellis-rig weights reaper_rig.glb --in-place
  trellis-rig assign reaper_rig.glb --joint hand_r --box -0.7,0,-0.6,-0.33,1.2,0.6 --smooth 0.03 --in-place
`;

class UsageError extends Error {}

/** Let number lists start with a minus ("--box -0.7,0,..."): Node's parser would read that as a flag. */
function joinNumberArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    if (["--box", "--by", "--to"].includes(argv[i]) && next !== undefined && /^-[\d.]/.test(next)) {
      out.push(`${argv[i]}=${next}`);
      i++;
    } else out.push(argv[i]);
  }
  return out;
}

function main(argv: string[]): number {
  const optionFlags = Object.fromEntries(OPTION_SPECS.map((s) => [flagOf(s.key), { type: "string" as const }]));
  const { values, positionals } = parseArgs({
    args: joinNumberArgs(argv),
    allowPositionals: true,
    strict: true,
    options: {
      ...optionFlags,
      kind: { type: "string" },
      output: { type: "string", short: "o" },
      overwrite: { type: "boolean" },
      joint: { type: "string" },
      by: { type: "string" },
      to: { type: "string" },
      alone: { type: "boolean" },
      "in-place": { type: "boolean" },
      json: { type: "boolean" },
      method: { type: "string" },
      box: { type: "string" },
      smooth: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, file, ...extra] = positionals;
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return command || values.help ? 0 : 2;
  }
  if (extra.length) throw new UsageError(`unexpected argument: ${extra[0]}`);
  const needFile = () => {
    if (!file) throw new UsageError(`${command} needs a .glb file`);
    return file;
  };
  const print = (result: unknown, text: () => string) =>
    process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : `${text()}\n`);
  const flags = values as Record<string, string | boolean | undefined>;
  const usedOptions = Object.fromEntries(
    OPTION_SPECS.filter((s) => flags[flagOf(s.key)] !== undefined).map((s) => [s.key, flags[flagOf(s.key)]]),
  );
  if (command !== "add" && Object.keys(usedOptions).length) {
    throw new UsageError(`--${flagOf(Object.keys(usedOptions)[0])} is an option for add`);
  }

  switch (command) {
    case "templates": {
      const t = templates();
      print(t, () =>
        t.map((k) => `${k.kind}\n${k.options.map((o) => `  ${o.flag.padEnd(16)} default ${JSON.stringify((k.defaults as unknown as Record<string, unknown>)[o.key])}`).join("\n") || "  (no options)"}`).join("\n\n"),
      );
      return 0;
    }
    case "info": {
      const r = info(needFile());
      print(r, () => {
        if (!r.skins) return `${r.file}\nno skeleton (add one with: trellis-rig add ${file} --kind humanoid)`;
        const depth = (i: number): number => (r.joints[i].parent < 0 ? 0 : 1 + depth(r.joints[i].parent));
        const lines = r.joints.map(
          (j, i) => `${"  ".repeat(depth(i))}${j.name}  [${j.position.join(", ")}]  ${j.vertices ? `${j.vertices} verts` : "no weights"}`,
        );
        return `${r.file}\n${r.joints.length} joints, ${r.vertices} skinned vertices${r.skins > 1 ? ` (first of ${r.skins} skins)` : ""}\n${lines.join("\n")}`;
      });
      return 0;
    }
    case "add": {
      if (!values.kind) throw new UsageError("add needs --kind (humanoid, quadruped, chain or single)");
      const r = add({ input: needFile(), kind: values.kind, options: usedOptions, output: values.output, overwrite: values.overwrite });
      print(r, () => `wrote ${r.output}\n${r.joints.length} joints: ${r.joints.map((j) => j.name).join(", ")}\n${r.note}`);
      return 0;
    }
    case "move": {
      if (!values.joint) throw new UsageError("move needs --joint");
      if (!values.by === !values.to) throw new UsageError("move needs exactly one of --by or --to");
      const r = move({
        input: needFile(),
        joint: values.joint,
        by: values.by ? parseVec(values.by, "--by") : undefined,
        to: values.to ? parseVec(values.to, "--to") : undefined,
        children: !values.alone,
        output: values.output,
        inPlace: values["in-place"],
        overwrite: values.overwrite,
      });
      print(r, () => `wrote ${r.output}\n${r.joint}: [${r.from.join(", ")}] -> [${r.to.join(", ")}] (${r.moved.length} joints moved)`);
      return 0;
    }
    case "weights": {
      const r = weights({ input: needFile(), method: values.method, output: values.output, inPlace: values["in-place"], overwrite: values.overwrite });
      print(r, () =>
        `wrote ${r.output}\nweighted ${r.vertices} vertices across ${r.joints.length} joints` +
        (r.skipped.length ? ` (left out: ${r.skipped.join(", ")})` : "") +
        (r.unweighted.length ? `\nno vertices: ${r.unweighted.join(", ")}` : ""),
      );
      return 0;
    }
    case "assign": {
      if (!values.joint) throw new UsageError("assign needs --joint");
      if (!values.box) throw new UsageError("assign needs --box x0,y0,z0,x1,y1,z1");
      const v = values.box.split(/[,\s]+/).filter(Boolean).map(Number);
      if (v.length !== 6 || v.some((n) => !Number.isFinite(n))) throw new UsageError("--box needs six numbers: x0,y0,z0,x1,y1,z1");
      const smooth = values.smooth === undefined ? 0 : Number(values.smooth);
      if (!Number.isFinite(smooth)) throw new UsageError("--smooth needs a number, e.g. 0.03");
      const r = assign({ input: needFile(), joint: values.joint, min: v.slice(0, 3), max: v.slice(3), smooth, output: values.output, inPlace: values["in-place"], overwrite: values.overwrite });
      print(r, () => `wrote ${r.output}\n${r.vertices} vertices now follow ${r.joint} fully${r.blended ? `, ${r.blended} around them blend in` : ""}`);
      return 0;
    }
    default:
      throw new UsageError(`unknown command "${command}" (templates, info, add, move, weights, assign)`);
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  const usage = e instanceof UsageError || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
  process.stderr.write(`trellis-rig: ${(e as Error).message}${usage ? "\nrun trellis-rig --help for usage" : ""}\n`);
  process.exitCode = usage ? 2 : 1;
}
