/**
 * server/src/tools/ext/cryptomatte.ts
 *
 * Cryptomatte with After Effects' own effect:
 * - ae_cryptomatte_list (read): the Cryptomatte layers (CryptoObject, CryptoMaterial, CryptoAsset...) of
 *   an EXR footage layer and the object names in their manifests, read from the file's header (and the
 *   middle and last frame of a sequence, where objects can appear later), plus the Cryptomatte effects
 *   already on the layer.
 * - ae_cryptomatte_select (guarded write): picks objects by name, pattern or a word of their name and
 *   puts AE's Cryptomatte effect on the layer with that selection and the Output asked for (Matte Only by
 *   default), or in place of a Cryptomatte effect that is there.
 *
 * The effect keeps its selection in a parameter scripts cannot set (cryptomatte-math.ts), so the write
 * applies a one-effect preset made for the call and removed after it. The effect reads the channels of
 * its own layer's source: it goes on the EXR footage layer itself, never a precomp of it.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { ExpectSchema, LayerSelectorSchema, type ToolContext, type ToolDefinition, AGENT_SAFETY_GUIDANCE } from "../common.js";
import { buildJsxCall } from "../../jsx.js";
import type { ReceiptMismatch } from "../../receipts.js";
import { compareValues } from "../../receipts.js";
import {
  CRYPTO_OUTPUT,
  cryptomatteArb,
  cryptomatteFfx,
  cryptomatteLayers,
  MAX_CRYPTO_LAYER_NAME,
  nameParts,
  readExrHeader,
  resolveNames,
  selectionText,
  sequenceSamples,
  type CryptoLayer,
  type CryptoOutput,
  type MatchMode,
} from "./cryptomatte-math.js";
import { effectAt, effectCount, EffectSelectorSchema, runEffectWrite } from "./effects.js";

const CRYPTO_OUTPUT_PARAM = "Cryptomatte-0002";
const DEFAULT_MAX_NAMES = 300;

// ---------- schemas ----------

export const AeCryptomatteListSchema = z.object({
  comp_id: z.number().int().describe("The comp the EXR layer is in."),
  layer: LayerSelectorSchema.describe("The EXR footage layer that holds the Cryptomatte channels (not a precomp of it)."),
  filter: z.string().min(1).max(200).optional().describe("Only names containing this text (case aside)."),
  max_names: z.number().int().min(1).max(5000).optional().describe(`Most names listed per Cryptomatte layer (default ${DEFAULT_MAX_NAMES}); the count is always given.`),
});
export type AeCryptomatteListArgs = z.infer<typeof AeCryptomatteListSchema>;

export const AeCryptomatteSelectSchema = z.object({
  expect: ExpectSchema,
  comp_id: z.number().int().describe("The comp the EXR layer is in."),
  layer: LayerSelectorSchema.describe("The EXR footage layer that holds the Cryptomatte channels (not a precomp of it)."),
  select: z
    .array(z.string().min(1).max(500))
    .min(1)
    .max(200)
    .describe(
      "What to select. Each entry is a whole object name from ae_cryptomatte_list, a pattern with * and ? (\"*Outer Shell.*\"), or a word: a part of the name between dots, slashes or colons (\"Screen\" picks \"SCENE.DEVICE.Screen\"), else any piece of it. Case aside, except with match 'exact'."
    ),
  exclude: z.array(z.string().min(1).max(500)).max(200).optional().describe("Names, patterns or words to leave out of what `select` picks."),
  match: z
    .enum(["auto", "exact"])
    .optional()
    .describe("'auto' (default): names, patterns and words as above. 'exact': whole names only; on a sequence, a whole name the frames read do not list goes to the effect as given (an object that appears only in other frames)."),
  cryptomatte_layer: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(`Which Cryptomatte layer (CryptoObject, CryptoMaterial, CryptoAsset, CryptoMesh...). Needed when the file has more than one. The effect takes at most ${MAX_CRYPTO_LAYER_NAME} UTF-8 bytes (not characters) of layer name.`),
  output: z
    .enum(["matte_only", "matted_rgba", "matted_colors", "colors"])
    .optional()
    .describe("The effect's Output: 'matte_only' (default: white where selected), 'matted_rgba' (the layer's picture cut out by the selection), 'matted_colors', 'colors' (the ID colours, to check)."),
  replace: EffectSelectorSchema.optional().describe("A Cryptomatte effect already on the layer to put this one in place of (same place in the stack). Default: add a new effect at the end."),
  name: z.string().min(1).max(200).optional().describe("The effect's name. Default 'Cryptomatte: <first object>' (+N when there are more)."),
});
export type AeCryptomatteSelectArgs = z.infer<typeof AeCryptomatteSelectSchema>;

// ---------- reading the source ----------

export interface CryptoSourceInfo {
  comp_id: number;
  layer_id: number;
  layer_index: number;
  layer_name: string;
  locked: boolean;
  source_kind: "footage" | "comp" | "other" | "none";
  footage: { id: number; name: string; path: string | null; still: boolean; missing: boolean } | null;
  effects: Array<{ index: number; name: string; enabled: boolean; output: number | null }>;
  effect_count: number;
}

type Refusal = { ok: false; error: string; message: string; [k: string]: unknown };

/**
 * The merged Cryptomatte layers of a footage file (and its sequence's sampled frames), or why there are none.
 * `sampled`: the names come from a few frames of a sequence, so an object seen only in its other frames is missing.
 */
export function readCryptoLayers(
  src: CryptoSourceInfo,
  read: (file: string) => CryptoLayer[] = (f) => cryptomatteLayers(readExrHeader(f), f)
): { layers: CryptoLayer[]; files: string[]; notes: string[]; sampled: boolean } | Refusal {
  if (src.source_kind !== "footage" || !src.footage || !src.footage.path) {
    const what = src.source_kind === "comp" ? "a precomp" : src.source_kind === "none" ? "no source (a text, shape, light or camera layer)" : "not a footage file";
    return {
      ok: false,
      error: "not_exr_footage",
      message: `Layer "${src.layer_name}" is ${what}. The Cryptomatte effect reads the channels of its own layer's source: put it on the EXR footage layer itself (import the render if it is not in the project).`,
    };
  }
  const file = src.footage.path;
  if (!/\.(exr|sxr)$/i.test(file)) {
    return { ok: false, error: "not_exr_footage", message: `Layer "${src.layer_name}" shows ${path.basename(file)}, not an OpenEXR file. Cryptomatte travels in EXR renders.` };
  }
  if (src.footage.missing || !fs.existsSync(file)) {
    return { ok: false, error: "footage_missing", message: `The footage file ${file} is missing: relink it first (ae_collect_relink).` };
  }
  const samples = sequenceSamples(file, src.footage.still);
  const merged = new Map<string, CryptoLayer>();
  const notes: string[] = [];
  const files: string[] = [];
  for (const f of samples) {
    let found: CryptoLayer[];
    try {
      found = read(f);
    } catch (e) {
      notes.push(`${path.basename(f)} could not be read: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    files.push(f);
    for (const l of found) {
      const have = merged.get(l.name);
      if (!have) {
        merged.set(l.name, { ...l, manifest: l.manifest ? { ...l.manifest } : null });
        continue;
      }
      have.levels = Math.max(have.levels, l.levels);
      if (l.manifest) {
        have.manifest = { ...(have.manifest ?? {}), ...l.manifest };
        if (have.manifest_source === "none") have.manifest_source = l.manifest_source;
      }
    }
  }
  if (files.length === 0) return { ok: false, error: "unreadable_exr", message: `No frame of ${file} could be read. ${notes.join(" ")}` };
  if (merged.size === 0) {
    return {
      ok: false,
      error: "no_cryptomatte",
      message: `${path.basename(file)} has no Cryptomatte layer (no cryptomatte/<id>/name in its header). Render a Cryptomatte AOV (CryptoObject, CryptoMaterial or CryptoAsset) into the EXR, or import the file that has it.`,
      files_read: files,
    };
  }
  const sampled = samples.length > 1;
  if (sampled) {
    notes.push(
      `Names come from ${files.length} frames of the sequence (first, middle, last): objects that appear only in other frames are not listed. ` +
        "Select one of those by its whole name with match: 'exact': it goes to the effect as given, which finds it by the name's hash in any frame."
    );
  }
  return { layers: [...merged.values()], files, notes, sampled };
}

async function readSource(ctx: ToolContext, args: { comp_id: number; layer: unknown }, toolName: string): Promise<CryptoSourceInfo> {
  const res = await ctx.bridge.evalRaw<CryptoSourceInfo>({
    id: `${ctx.bridge.newOpId()}_crypto_src`,
    script: buildJsxCall("cryptomatteSource", { comp_id: args.comp_id, layer: args.layer }),
    label: `${toolName} (source)`,
    mutates: false,
    toolName,
  });
  return res.result as CryptoSourceInfo;
}

/** The effect's default name: its first object's last part (without a renderer's @id), +N for the rest. */
export function defaultEffectName(names: string[]): string {
  const parts = nameParts(names[0] ?? "");
  const last = (parts[parts.length - 1] ?? names[0] ?? "").replace(/@[0-9a-f]{6,}$/i, "");
  const base = `Cryptomatte: ${last}`.slice(0, 60);
  return names.length > 1 ? `${base} +${names.length - 1}` : base;
}

function pickLayer(layers: CryptoLayer[], wanted: string | undefined): CryptoLayer | Refusal {
  if (wanted) {
    const l = layers.find((x) => x.name === wanted) ?? layers.find((x) => x.name.toLowerCase() === wanted.toLowerCase());
    if (l) return l;
    return { ok: false, error: "unknown_cryptomatte_layer", message: `No Cryptomatte layer "${wanted}" in this file. It has: ${layers.map((x) => x.name).join(", ")}.`, cryptomatte_layers: layers.map((x) => x.name) };
  }
  if (layers.length === 1) return layers[0];
  return {
    ok: false,
    error: "pick_cryptomatte_layer",
    message: `This file has ${layers.length} Cryptomatte layers: ${layers.map((x) => x.name).join(", ")}. Say which with cryptomatte_layer (objects, materials and assets are named differently in each; ae_cryptomatte_list shows them).`,
    cryptomatte_layers: layers.map((x) => x.name),
  };
}

/** Up to `n` names that share a part with the term (case aside): what the user may have meant. */
function closeNames(all: string[], term: string, n = 10): string[] {
  const words = term.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  if (words.length === 0) return [];
  return all.filter((name) => words.some((w) => name.toLowerCase().includes(w))).slice(0, n);
}

// ---------- tools ----------

export const cryptomatteTools: ToolDefinition<any>[] = [
  {
    name: "ae_cryptomatte_list",
    description:
      "List what can be selected with Cryptomatte on an EXR footage layer: its Cryptomatte layers (CryptoObject, CryptoMaterial, CryptoAsset, CryptoMesh...) with the object names in their manifests, read from the file's header (for a sequence, its first, middle and last frame), and the Cryptomatte effects already on the layer with their Output. " +
      "Use the names to pick what the user means (\"the phone's screen\"), then ae_cryptomatte_select. A file without a manifest lists no names; exact names still work. An object that appears only in a sequence's other frames is not listed; select it by its whole name with match 'exact'. Read-only.",
    schema: AeCryptomatteListSchema,
    handler: async (args: AeCryptomatteListArgs, ctx: ToolContext) => {
      const src = await readSource(ctx, args, "ae_cryptomatte_list");
      const read = readCryptoLayers(src);
      const effects = src.effects.map((e) => ({ ...e, output_name: outputName(e.output) }));
      if ("ok" in read) return { ...read, layer: { id: src.layer_id, index: src.layer_index, name: src.layer_name }, effects };
      const max = args.max_names ?? DEFAULT_MAX_NAMES;
      const needle = args.filter?.toLowerCase();
      return {
        ok: true,
        layer: { id: src.layer_id, index: src.layer_index, name: src.layer_name },
        file: src.footage?.path,
        files_read: read.files,
        cryptomatte_layers: read.layers.map((l) => {
          const all = Object.keys(l.manifest ?? {});
          const shown = needle ? all.filter((n) => n.toLowerCase().includes(needle)) : all;
          return {
            name: l.name,
            levels: l.levels,
            manifest: l.manifest_source,
            ...(l.manifest_error ? { manifest_error: l.manifest_error } : {}),
            names_count: all.length,
            ...(needle ? { matching: shown.length } : {}),
            names: shown.slice(0, max),
            ...(shown.length > max ? { truncated: true } : {}),
          };
        }),
        effects,
        ...(read.notes.length ? { notes: read.notes } : {}),
        next: "Pick the names the user means (a word of a name is enough: 'Screen'), then ae_cryptomatte_select { select: [...] } with expect.project_path. Ask the user in the chat if it is not clear which objects they mean.",
      };
    },
  },
  {
    name: "ae_cryptomatte_select",
    description:
      "Select objects on an EXR footage layer with After Effects' own Cryptomatte effect, by name, pattern or a word of their name, in one undo group guarded by `expect`. " +
      "Puts a Cryptomatte effect on the layer with that selection, its Cryptomatte layer and its manifest, and the Output asked for (default Matte Only: white where the objects are, for a track matte or a holdout; matted_rgba cuts the picture out), or puts it in place of a Cryptomatte effect already there (`replace`). " +
      "The effect's selection is a parameter scripts cannot set, so it goes in through a one-effect preset made for the call (the layer is selected alone for it and the user's selection is restored); the user can still change it with the effect's own picker afterwards. " +
      "Names come from the file's manifest (ae_cryptomatte_list); a term that matches nothing is refused with the closest names, and nothing changes, except a whole name with match 'exact' on a sequence, which goes to the effect as given (its names come from three frames). The effect reads the channels of its own layer's source: it must go on the EXR footage layer itself, not a precomp of it. " +
      AGENT_SAFETY_GUIDANCE,
    schema: AeCryptomatteSelectSchema,
    handler: async (args: AeCryptomatteSelectArgs, ctx: ToolContext) => {
      const src = await readSource(ctx, args, "ae_cryptomatte_select");
      const read = readCryptoLayers(src);
      if ("ok" in read) return { ...read, applied: false };
      const layer = pickLayer(read.layers, args.cryptomatte_layer);
      if ("ok" in layer) return { ...layer, applied: false };
      if (Buffer.byteLength(layer.name, "utf8") > MAX_CRYPTO_LAYER_NAME) {
        return {
          ok: false,
          error: "layer_name_too_long",
          applied: false,
          message: `The Cryptomatte layer name "${layer.name}" is ${Buffer.byteLength(layer.name, "utf8")} UTF-8 bytes; the Cryptomatte effect takes at most ${MAX_CRYPTO_LAYER_NAME} bytes (a CJK character is 3), so it cannot be selected. Nothing was changed.`,
          cryptomatte_layers: read.layers.map((x) => x.name),
        };
      }
      if (args.replace && !src.effects.some((e) => (args.replace!.index !== undefined ? e.index === args.replace!.index : e.name === args.replace!.name))) {
        return { ok: false, error: "not_cryptomatte", applied: false, message: "`replace` must name a Cryptomatte effect on this layer.", effects: src.effects };
      }
      const mode: MatchMode = args.match ?? "auto";
      const all = Object.keys(layer.manifest ?? {});
      let names: string[];
      let terms: unknown = undefined;
      let excluded: string[] = [];
      const notes = [...read.notes];
      if (all.length === 0) {
        // No manifest: the effect hashes the names itself, so they must be whole names.
        names = [...new Set(args.select)].filter((n) => !(args.exclude ?? []).includes(n));
        notes.push(`The ${layer.name} layer has no manifest${layer.manifest_error ? ` (${layer.manifest_error})` : ""}: the names are used as given and the effect hashes them, so they must be whole names as the renderer wrote them.`);
      } else {
        const r = resolveNames(all, args.select, args.exclude ?? [], mode);
        // A sequence's names come from a few of its frames. Under 'exact', a whole name they lack goes to the effect
        // as given (the plug-in hashes a name, manifest or not): an object that appears only in other frames.
        const passThrough = read.sampled && mode === "exact";
        const asGiven = passThrough ? [...new Set(r.unmatched)].filter((t) => !(args.exclude ?? []).includes(t)) : [];
        const unmatched = passThrough ? [] : r.unmatched;
        if (unmatched.length > 0) {
          const elsewhere = read.sampled ? " The names come from the sequence's first, middle and last frames only: for an object that appears only in other frames, give its whole name with match: 'exact'." : "";
          return {
            ok: false,
            error: "names_not_found",
            applied: false,
            message: `Nothing in ${layer.name} matches ${unmatched.map((t) => `"${t}"`).join(", ")}. Nothing was changed.${elsewhere}`,
            unmatched: unmatched.map((t) => ({ term: t, close: closeNames(all, t) })),
            names_count: all.length,
          };
        }
        names = [...r.names, ...asGiven];
        terms = r.terms.map((t) => (asGiven.includes(t.term) ? { term: t.term, how: "as_given", matched: 1 } : { term: t.term, how: t.how, matched: t.matched.length }));
        excluded = r.excluded;
        if (asGiven.length > 0) {
          notes.push(`${asGiven.map((t) => `"${t}"`).join(", ")} ${asGiven.length === 1 ? "is" : "are"} not in the manifests of the frames read: passed to the effect as given, which selects what has that name in any frame (nothing, if it is not the whole name the renderer wrote).`);
        }
        const loose = read.sampled ? r.terms.filter((t) => t.how === "part" || t.how === "contains") : [];
        if (loose.length > 0) {
          notes.push(`${loose.map((t) => `"${t.term}"`).join(", ")} matched by a word or a piece of the names in the frames read; for the whole name of an object that appears only in other frames, use match: 'exact'.`);
        }
      }
      if (names.length === 0) return { ok: false, error: "nothing_selected", applied: false, message: "The exclusions leave nothing selected. Nothing was changed.", excluded };
      const output: CryptoOutput = args.output ?? "matte_only";
      const effectName = args.name ?? defaultEffectName(names);
      const manifest = layer.manifest ? JSON.stringify(layer.manifest) : "";
      const selection = selectionText(names);
      const dir = path.join(os.tmpdir(), "chroma-ae-mcp", "cryptomatte");
      fs.mkdirSync(dir, { recursive: true });
      const ffxPath = path.join(dir, `crypto_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.ffx`);
      fs.writeFileSync(ffxPath, cryptomatteFfx(cryptomatteArb(layer.name, selection, manifest)));
      try {
        return await runEffectWrite(args, ctx, {
          toolName: "ae_cryptomatte_select",
          label: `ae_cryptomatte_select(${names.length} object${names.length === 1 ? "" : "s"})`,
          host: "cryptomatteApply",
          hostArgs: (a, expect) => ({
            comp_id: a.comp_id,
            layer: a.layer,
            ffx_path: ffxPath.replace(/\\/g, "/"),
            output: CRYPTO_OUTPUT[output],
            name: effectName,
            ...(a.replace ? { replace: a.replace } : {}),
            expect,
          }),
          check: (a, before, after, w) => {
            const m: ReceiptMismatch[] = [];
            const want = effectCount(before) + (a.replace ? 0 : 1);
            if (effectCount(after) !== want) m.push({ path: "effects.length", expected: want, actual: effectCount(after), message: "The effect count is not what the write should give" });
            const fx = effectAt(after, w.index as number);
            compareValues("Cryptomatte", fx?.matchName, "effect.matchName", m);
            compareValues(effectName, fx?.name, "effect.name", m);
            const out = fx?.params.find((p) => p.matchName === CRYPTO_OUTPUT_PARAM);
            compareValues(CRYPTO_OUTPUT[output], out?.value, "effect.output", m);
            if (w.layers_added !== 0) m.push({ path: "layers_added", expected: 0, actual: w.layers_added, message: "Applying the preset added a layer" });
            return m;
          },
          present: (_a, _before, after, w) => {
            const fx = effectAt(after, w.index as number);
            return {
              effect: { index: w.index, name: fx?.name ?? w.name, matchName: fx?.matchName ?? w.matchName, output },
              ...(w.replaced ? { replaced: w.replaced } : {}),
              cryptomatte_layer: layer.name,
              selected: names,
              ...(terms ? { terms } : {}),
              ...(excluded.length ? { excluded } : {}),
              manifest_names: all.length,
              files_read: read.files,
              ...(notes.length ? { notes } : {}),
              next:
                output === "matte_only"
                  ? "Look at it (ae_snapshot_frame of the comp, or ae_matte_check on the layer) before building on it. To use it as a matte, precompose the EXR layer and set it as the track matte (Luma) of the layer it should cut, or use matted_rgba to cut the picture itself."
                  : "Look at it (ae_snapshot_frame) before building on it.",
            };
          },
        });
      } finally {
        try {
          fs.rmSync(ffxPath, { force: true });
        } catch {
          // a leftover preset in the temp folder is harmless
        }
      }
    },
  },
];

function outputName(v: number | null): string | null {
  const hit = Object.entries(CRYPTO_OUTPUT).find(([, n]) => n === v);
  return hit ? hit[0] : null;
}
