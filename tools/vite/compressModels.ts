import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { MeshoptEncoder } from "meshoptimizer/encoder"
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js"
import type { Plugin } from "vite"

/**
 * Makes the models in dist/ smaller to download without changing them.
 *
 * A .glb is a JSON description plus blocks of numbers (positions, normals,
 * weights, morph targets, triangle lists, animation curves). `npm run build`
 * rewrites those blocks with the meshopt codec (KHR_meshopt_compression),
 * which the loaders undo with three's MeshoptDecoder. Nothing is rounded,
 * reordered, merged or dropped: every block decodes to the bytes it had, and
 * each file is decoded and compared before it is written. (A triangle may be
 * listed starting from another of its corners: the same triangle, facing the
 * same way.)
 *
 * The files in public/ stay plain, so Blender and other tools can open them.
 */

const KHR = "KHR_meshopt_compression"
const EXT = "EXT_meshopt_compression"
/** the second vertex codec, which the KHR extension added, at its smallest setting */
const CODEC_VERSION = 1
const LEVEL = 3

type Mode = "ATTRIBUTES" | "TRIANGLES" | "INDICES"
type Packed = { buffer: number; byteOffset?: number; byteLength: number; byteStride: number; count: number; mode: Mode; filter?: string }
type View = { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number; extensions?: Record<string, unknown> }
type Accessor = {
  bufferView?: number; componentType: number; type: string
  sparse?: { indices: { bufferView: number; componentType: number }; values: { bufferView: number } }
}
type Gltf = {
  buffers?: Array<{ byteLength: number; extensions?: Record<string, unknown> }>
  bufferViews?: View[]
  accessors?: Accessor[]
  meshes?: Array<{ primitives: Array<{ indices?: number; mode?: number }> }>
  extensionsUsed?: string[]
  extensionsRequired?: string[]
}
type Model = { json: Gltf; bin: Buffer }
type Use = { strides: Set<number>; kinds: Set<Mode> }

const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }
const pad4 = (n: number): number => (n + 3) & ~3

const readGlb = (bytes: Buffer): Model => {
  if (bytes.length < 28 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2) throw new Error("not a binary glTF 2.0 file")
  const at = 20 + bytes.readUInt32LE(12)
  return { json: JSON.parse(bytes.toString("utf8", 20, at)) as Gltf, bin: bytes.subarray(at + 8, at + 8 + bytes.readUInt32LE(at)) }
}

const writeGlb = (json: Gltf, chunks: Uint8Array[], binLength: number): Buffer => {
  const text = Buffer.from(JSON.stringify(json))
  const padding = Buffer.alloc(pad4(text.length) - text.length, " ")
  const jsonLength = text.length + padding.length
  const head = Buffer.alloc(20)
  head.writeUInt32LE(0x46546c67, 0)
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(28 + jsonLength + binLength, 8)
  head.writeUInt32LE(jsonLength, 12)
  head.writeUInt32LE(0x4e4f534a, 16)
  const binHead = Buffer.alloc(8)
  binHead.writeUInt32LE(binLength, 0)
  binHead.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([head, text, padding, binHead, ...chunks])
}

const packing = (view: View): Packed | undefined => (view.extensions?.[KHR] ?? view.extensions?.[EXT]) as Packed | undefined

/** Every buffer view's bytes as a loader sees them, decoded where compressed. */
const decodedViews = ({ json, bin }: Model): Buffer[] => (json.bufferViews ?? []).map((view) => {
  const packed = packing(view)
  const { byteOffset = 0, byteLength } = packed ?? view
  const stored = bin.subarray(byteOffset, byteOffset + byteLength)
  if (!packed) return stored
  const out = Buffer.alloc(packed.count * packed.byteStride)
  MeshoptDecoder.decodeGltfBuffer(out, packed.count, packed.byteStride, stored, packed.mode, packed.filter)
  return out.subarray(0, view.byteLength)
})

/** What each view holds: the size of one element, and whether it lists triangles. */
const describeViews = (json: Gltf): Use[] => {
  const uses = (json.bufferViews ?? []).map((): Use => ({ strides: new Set(), kinds: new Set() }))
  const note = (view: number, stride: number, kind: Mode): void => { uses[view].strides.add(stride); uses[view].kinds.add(kind) }
  const indexKind = new Map<number, Mode>()
  for (const mesh of json.meshes ?? []) for (const { indices, mode = 4 } of mesh.primitives) {
    if (indices === undefined) continue
    indexKind.set(indices, mode === 4 && indexKind.get(indices) !== "INDICES" ? "TRIANGLES" : "INDICES")
  }
  json.accessors?.forEach((a, i) => {
    const size = COMPONENT_BYTES[a.componentType] * COMPONENTS[a.type]
    if (a.bufferView !== undefined) note(a.bufferView, json.bufferViews![a.bufferView].byteStride ?? size, indexKind.get(i) ?? "ATTRIBUTES")
    if (a.sparse) {
      note(a.sparse.indices.bufferView, COMPONENT_BYTES[a.sparse.indices.componentType], "INDICES")
      note(a.sparse.values.bufferView, size, "ATTRIBUTES")
    }
  })
  return uses
}

/** The smallest encoding of a view's bytes, or null to store them as they are. */
const encodeView = (bytes: Buffer, use: Use): { mode: Mode; data: Uint8Array; stride: number; count: number } | null => {
  if (use.strides.size !== 1 || use.kinds.size !== 1) return null
  const [stride] = use.strides
  const [kind] = use.kinds
  if (bytes.length % stride) return null
  const count = bytes.length / stride
  const candidates: Array<[Mode, Uint8Array]> = []
  if (kind === "ATTRIBUTES") {
    if (stride % 4 || stride > 256) return null
    candidates.push([kind, MeshoptEncoder.encodeVertexBufferLevel(bytes, count, stride, LEVEL, CODEC_VERSION)])
  } else {
    if (stride !== 2 && stride !== 4) return null
    if (kind === "TRIANGLES" && count % 3 === 0) candidates.push([kind, MeshoptEncoder.encodeIndexBuffer(bytes, count, stride)])
    candidates.push(["INDICES", MeshoptEncoder.encodeIndexSequence(bytes, count, stride)])
  }
  const [mode, data] = candidates.reduce((a, b) => (b[1].length < a[1].length ? b : a))
  return data.length < bytes.length ? { mode, data, stride, count } : null
}

const others = (list: string[] = []): string[] => list.filter((name) => name !== KHR && name !== EXT)

export const compressGlb = (bytes: Buffer): Buffer => {
  const model = readGlb(bytes)
  const views = decodedViews(model)
  const uses = describeViews(model.json)
  const json = structuredClone(model.json)
  const chunks: Uint8Array[] = []
  let length = 0
  let unpacked = 0
  const store = (data: Uint8Array): number => {
    const at = length
    chunks.push(data, Buffer.alloc(pad4(data.length) - data.length))
    length += pad4(data.length)
    return at
  }
  json.bufferViews?.forEach((view, i) => {
    const encoded = encodeView(views[i], uses[i])
    const extensions = { ...view.extensions }
    delete extensions[EXT]
    delete extensions[KHR]
    if (encoded) {
      const { data, stride, count, mode } = encoded
      extensions[KHR] = { buffer: 0, byteOffset: store(data), byteLength: data.length, byteStride: stride, count, mode } satisfies Packed
      view.buffer = 1
      view.byteOffset = unpacked
      unpacked += pad4(view.byteLength)
    } else {
      view.buffer = 0
      view.byteOffset = store(views[i])
    }
    if (Object.keys(extensions).length) view.extensions = extensions
    else delete view.extensions
  })
  json.buffers = [{ byteLength: length }]
  // where the format says the unpacked data would be; nothing is stored for it
  if (unpacked) json.buffers.push({ byteLength: unpacked, extensions: { [KHR]: { fallback: true } } })
  for (const key of ["extensionsUsed", "extensionsRequired"] as const) {
    const names = [...others(json[key]), ...(unpacked ? [KHR] : [])]
    if (names.length) json[key] = names
    else delete json[key]
  }
  return writeGlb(json, chunks, length)
}

/** Everything in the description except how the blocks are stored. */
const description = (json: Gltf): string => JSON.stringify({
  ...json,
  buffers: undefined,
  extensionsUsed: others(json.extensionsUsed),
  extensionsRequired: others(json.extensionsRequired),
  bufferViews: json.bufferViews?.map(({ byteLength, byteStride, extensions, ...view }) =>
    ({ ...view, buffer: 0, byteOffset: 0, byteLength, byteStride, extensions: { ...extensions, [KHR]: undefined, [EXT]: undefined } })),
})

const sameTriangles = (before: Buffer, after: Buffer, stride: number): boolean => {
  const corners = (b: Buffer, i: number): number[] => [0, 1, 2].map((c) => b.readUIntLE((i + c) * stride, stride))
  for (let i = 0; i < before.length / stride; i += 3) {
    const [a, b, c] = corners(before, i)
    const turned = corners(after, i).join()
    if (turned !== [a, b, c].join() && turned !== [b, c, a].join() && turned !== [c, a, b].join()) return false
  }
  return true
}

/** Throws unless `after` describes and decodes to exactly what `before` does. */
export const assertSameModel = (before: Buffer, after: Buffer): void => {
  const a = readGlb(before)
  const b = readGlb(after)
  if (description(a.json) !== description(b.json)) throw new Error("the description changed")
  const unpacked = decodedViews(b)
  decodedViews(a).forEach((bytes, i) => {
    if (bytes.equals(unpacked[i])) return
    const packed = packing(b.json.bufferViews![i])
    if (packed?.mode === "TRIANGLES" && bytes.length === unpacked[i].length && sameTriangles(bytes, unpacked[i], packed.byteStride)) return
    throw new Error(`block ${i} changed`)
  })
}

export const compressModelsPlugin = (): Plugin => {
  let from = ""
  let to = ""
  return {
    name: "compress-models",
    apply: "build",
    configResolved(config) {
      from = config.publicDir
      to = resolve(config.root, config.build.outDir)
    },
    // after Vite has copied public/ into the output folder
    async closeBundle() {
      await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready])
      let before = 0
      let after = 0
      for (const name of readdirSync(from, { recursive: true, encoding: "utf8" })) {
        if (!name.endsWith(".glb")) continue
        const bytes = readFileSync(join(from, name))
        const packed = compressGlb(bytes)
        try { assertSameModel(bytes, packed) } catch (error) { throw new Error(`${name} did not survive compression`, { cause: error }) }
        const best = packed.length < bytes.length ? packed : bytes
        writeFileSync(join(to, name), best)
        before += bytes.length
        after += best.length
      }
      this.info(`models: ${(before / 1e6).toFixed(1)} MB, compressed to ${(after / 1e6).toFixed(1)} MB`)
    },
  }
}
