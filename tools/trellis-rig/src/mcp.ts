// trellis-rig-mcp: the same commands as the CLI, as MCP tools over stdio, so an
// AI agent can add a skeleton to a model and fit it.
//
// Tools: rig_templates, rig_info, rig_add, rig_move, rig_weights, rig_assign. They read and write GLB
// files on this machine by path; nothing leaves it. Results come back as JSON text.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z, type ZodTypeAny } from "zod";
import { add, assign, info, move, templates, weights } from "./commands";
import { KINDS, OPTION_SPECS } from "./options";

const server = new McpServer({ name: "trellis-rig", version: "0.1.0" });

/** A tool result: JSON on success, a readable error (isError) on failure. */
function run(fn: () => unknown) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(fn(), null, 2) }] };
  } catch (e) {
    return { content: [{ type: "text" as const, text: `Error: ${(e as Error).message}` }], isError: true };
  }
}

const vec3 = z.array(z.number()).length(3);
const path = z.string().describe("Path of a .glb file on this machine (absolute is safest)");

server.registerTool(
  "rig_templates",
  {
    title: "List skeleton templates",
    description: "The default skeletons rig_add can create (humanoid, quadruped, chain, single), with every option, its range and its default.",
    inputSchema: {},
  },
  async () => run(() => templates()),
);

server.registerTool(
  "rig_info",
  {
    title: "Read a model's skeleton",
    description:
      "Joints of a GLB's skeleton: name, parent, position in the scene, and how many vertices each one moves (0 = moving it alone changes nothing). " +
      "Also the model's bounding box, to judge where joints belong. A model without a skeleton reports skins: 0.",
    inputSchema: { path },
  },
  async ({ path: p }) => run(() => info(p)),
);

// One optional input per template option, from the shared specs.
const optionShape: Record<string, ZodTypeAny> = Object.fromEntries(
  OPTION_SPECS.map((s) => {
    const base =
      s.type === "enum" ? z.enum(s.values as [string, ...string[]])
      : s.type === "int" ? z.number().int().min(s.min).max(s.max)
      : s.type === "bool" ? z.boolean()
      : z.string();
    return [s.key, base.optional().describe(`${s.help} (${s.kinds.join(", ")})`)];
  }),
);

server.registerTool(
  "rig_add",
  {
    title: "Add a default skeleton",
    description:
      "Add a skeleton to a GLB that has none and write it to a new file (default <input>_rig.glb). Joints start inside the model's bounding box " +
      "with standard proportions; check them with rig_info and fit them with rig_move. Skeleton only: every vertex follows the root joint " +
      "until weights are added. Leave options out to use the defaults (see rig_templates).",
    inputSchema: {
      path,
      kind: z.enum(KINDS as [string, ...string[]]),
      output: z.string().optional().describe("Where to write; default <input>_rig.glb"),
      overwrite: z.boolean().optional().describe("Replace the output file if it exists"),
      ...optionShape,
    },
  },
  async ({ path: p, kind, output, overwrite, ...options }) => run(() => add({ input: p, kind, options, output, overwrite })),
);

server.registerTool(
  "rig_move",
  {
    title: "Move a joint",
    description:
      "Move one joint of a GLB's skeleton without moving the mesh (its inverse bind matrices are updated to match). Give `by` (an offset in " +
      "scene units) or `to` (a position in the scene). Children move along unless children is false. Write to `output`, or set in_place to update the file.",
    inputSchema: {
      path,
      joint: z.string().describe("Joint name, as rig_info lists it"),
      by: vec3.optional().describe("Offset [x, y, z]; +Y is up, the model faces +Z, its left is +X"),
      to: vec3.optional().describe("Target position [x, y, z] in the scene"),
      children: z.boolean().optional().describe("Move the children along (default true)"),
      output: z.string().optional(),
      in_place: z.boolean().optional().describe("Update the input file instead of writing a new one"),
      overwrite: z.boolean().optional(),
    },
  },
  async ({ path: p, joint, by, to, children, output, in_place, overwrite }) =>
    run(() => move({ input: p, joint, by, to, children, output, inPlace: in_place, overwrite })),
);

server.registerTool(
  "rig_weights",
  {
    title: "Compute weights",
    description:
      "Weight every vertex of a rigged GLB from its skeleton as it stands: each vertex is shared among its nearest bones (measured " +
      "through the body by default), so the mesh " +
      "bends with them. Run after fitting the joints (rig_move); it replaces the current weights and keeps the mesh at rest where it is. " +
      "The floor root and prop bones are left out. `unweighted` lists joints that move nothing (often outside the mesh: move them in, run again).",
    inputSchema: {
      path,
      method: z.enum(["geodesic", "distance"]).optional().describe("geodesic (default): distance measured through the body, so limbs near the torso don't pull on it; distance: straight line, faster"),
      output: z.string().optional(),
      in_place: z.boolean().optional().describe("Update the input file instead of writing a new one"),
      overwrite: z.boolean().optional(),
    },
  },
  async ({ path: p, method, output, in_place, overwrite }) => run(() => weights({ input: p, method, output, inPlace: in_place, overwrite })),
);

server.registerTool(
  "rig_assign",
  {
    title: "Assign a box to one joint",
    description:
      "Give every vertex inside an axis-aligned box (scene coordinates, like rig_info's positions and box) 100% weight on one joint; " +
      "other vertices keep theirs. For parts that must move rigidly with one bone: a staff or weapon with the hand that holds it, a " +
      "helmet with the head. Run after rig_weights (which would replace it). The mesh at rest doesn't move.",
    inputSchema: {
      path,
      joint: z.string().describe("Joint name, as rig_info lists it"),
      min: vec3.describe("Box corner [x, y, z] with the smallest values"),
      max: vec3.describe("Box corner [x, y, z] with the largest values"),
      smooth: z.number().min(0).max(0.2).optional().describe("Blend beyond the box along the surface, as a fraction of the model's size: 0 hard edge (default), 0.03 soft, 0.06 softer"),
      output: z.string().optional(),
      in_place: z.boolean().optional().describe("Update the input file instead of writing a new one"),
      overwrite: z.boolean().optional(),
    },
  },
  async ({ path: p, joint, min, max, smooth, output, in_place, overwrite }) =>
    run(() => assign({ input: p, joint, min, max, smooth, output, inPlace: in_place, overwrite })),
);

await server.connect(new StdioServerTransport());
