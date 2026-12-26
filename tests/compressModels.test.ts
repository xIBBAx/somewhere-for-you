/// <reference types="node" />
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js"
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js"
import { MeshoptEncoder } from "meshoptimizer/encoder"
import type * as THREE from "three"
import { beforeAll, describe, expect, it } from "vitest"
import { assertSameModel, compressGlb } from "../tools/vite/compressModels"
import { withoutTextures } from "./glbHelpers"

const files = (folder: string, type: RegExp): string[] =>
  readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => type.test(name)).map((name) => join(folder, name))

/** A digest of an array's type and bytes: comparing the numbers one by one takes seconds. */
const digest = (a: ArrayBufferView): string =>
  `${a.constructor.name} ${createHash("sha1").update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)).digest("hex")}`

beforeAll(() => Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]))

describe("the build's model compression", () => {
  it.each(files("public/assets", /\.glb$/))("makes %s smaller and leaves it the same model", (file) => {
    const bytes = readFileSync(file)
    const packed = compressGlb(bytes)
    expect(packed.length).toBeLessThan(bytes.length)
    expect(() => assertSameModel(bytes, packed)).not.toThrow()
  })

  // a skinned rig; sparse morph targets, a clip and an already compressed file; a rig with textures
  it.each(["animals/duck-lod1.glb", "deer/roe-fawn-lod1.glb", "horses/onyx-lod1.glb"])("gives three.js the same geometry for %s", async (name) => {
    const bytes = readFileSync(`public/assets/${name}`)
    const numbers = async (glb: Buffer): Promise<Map<string, string>> => {
      const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(withoutTextures(glb), "")
      const out = new Map<string, string>()
      gltf.scene.traverse((o) => {
        const mesh = o as THREE.SkinnedMesh
        if (!mesh.isMesh) return
        const { attributes, morphAttributes } = mesh.geometry
        for (const [k, a] of Object.entries(attributes)) out.set(`${o.name} ${k}`, digest(a.array))
        for (const [k, list] of Object.entries(morphAttributes)) list?.forEach((a, i) => out.set(`${o.name} ${k} ${i}`, digest(a.array)))
        if (mesh.isSkinnedMesh) out.set(`${o.name} bind`, digest(new Float64Array(mesh.skeleton.boneInverses.flatMap((m) => m.elements))))
      })
      for (const clip of gltf.animations) for (const t of clip.tracks) out.set(`${clip.name} ${t.name}`, digest(t.times) + digest(t.values))
      return out
    }
    const before = await numbers(bytes)
    expect(before.size).toBeGreaterThan(4)
    expect(await numbers(compressGlb(bytes))).toEqual(before)
  })

  it("refuses a model whose numbers or description changed", () => {
    const bytes = readFileSync("public/assets/animals/duck-lod1.glb")
    const nudged = Buffer.from(bytes)
    nudged[28 + nudged.readUInt32LE(12)] ^= 1
    expect(() => assertSameModel(bytes, nudged)).toThrow(/block 0 changed/)
    const renamed = Buffer.from(bytes)
    renamed.write("X", renamed.indexOf('"name":"') + 8)
    expect(() => assertSameModel(bytes, renamed)).toThrow(/description/)
  })

  // the development server sends plain models, so a loader that cannot decode them would only fail once deployed
  it("reaches only loaders that can decode it", () => {
    for (const file of files("src", /\.tsx?$/)) {
      const code = readFileSync(file, "utf8")
      const loaders = code.match(/new GLTFLoader\(\)|useLoader\(GLTFLoader/g)?.length ?? 0
      expect(code.match(/\.setMeshoptDecoder\(MeshoptDecoder\)/g)?.length ?? 0, file).toBe(loaders)
      expect(code, `${file}: drei's loader cannot read KHR_meshopt_compression`).not.toMatch(/useGLTF/)
    }
  })
})
