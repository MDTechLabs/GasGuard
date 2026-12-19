import { CID } from 'multiformats/cid'
import { sha256 } from 'multiformats/hashes/sha2'
import { equals } from 'multiformats/bytes'
import * as raw from 'multiformats/codecs/raw'
import * as dagPb from '@ipld/dag-pb'
import { CarBlockIterator } from '@ipld/car'

export type VerifyFailure =
  | 'hash_mismatch'      // content does not hash to its CID: CORRUPTION / SUBSTITUTION
  | 'invalid_car'        // root not in CAR or CAR unparsable
  | 'missing_blocks'     // DAG links point to blocks not returned
  | 'unsupported_codec'
  | 'unsupported_hash'
  | 'too_large'
  | 'fetch_failed'       // network/HTTP problem: NOT evidence of corruption

export type VerifyResult =
  | { ok: true; blocks: number; bytes: number }
  | { ok: false; reason: VerifyFailure; detail: string }

class VerifyError extends Error {
  constructor(public reason: VerifyFailure, detail: string) { super(detail) }
}

const HASHERS: Record<number, { digest(b: Uint8Array): Promise<{ digest: Uint8Array }> | { digest: Uint8Array } }> = {
  [sha256.code]: sha256,
}

async function verifyBlock(cid: CID, bytes: Uint8Array): Promise<void> {
  if (cid.multihash.code === 0x00) { // identity CID: bytes are the CID itself
    if (!equals(cid.multihash.digest, bytes)) throw new VerifyError('hash_mismatch', `identity ${cid}`)
    return
  }
  const hasher = HASHERS[cid.multihash.code]
  if (!hasher) throw new VerifyError('unsupported_hash', `multihash 0x${cid.multihash.code.toString(16)} for ${cid}`)
  const { digest } = await hasher.digest(bytes)
  if (!equals(digest, cid.multihash.digest)) {
    throw new VerifyError('hash_mismatch', `block ${cid} content does not match its CID`)
  }
}

function linksOf(cid: CID, bytes: Uint8Array): CID[] {
  if (cid.code === raw.code) return []
  if (cid.code === dagPb.code) return dagPb.decode(bytes).Links.map((l) => l.Hash)
  throw new VerifyError('unsupported_codec', `codec 0x${cid.code.toString(16)} for ${cid}`)
}

export async function verifyCarStream(
  rootCid: CID,
  car: AsyncIterable<Uint8Array>,
  opts: { maxBytes?: number } = {},
): Promise<VerifyResult> {
  const maxBytes = opts.maxBytes ?? 256 * 1024 * 1024
  try {
    let reader: CarBlockIterator
    try {
      reader = await CarBlockIterator.fromIterable(car)
    } catch (e) {
      throw new VerifyError('invalid_car', String(e))
    }
    const roots = await reader.getRoots()
    if (!roots.some((r) => r.equals(rootCid))) {
      throw new VerifyError('invalid_car', `CAR roots do not include ${rootCid}`)
    }

    const graph = new Map<string, CID[]>()
    let total = 0
    for await (const { cid, bytes } of reader) {
      total += bytes.length
      if (total > maxBytes) throw new VerifyError('too_large', `exceeded ${maxBytes} bytes`)
      await verifyBlock(cid, bytes)            // 1. every block matches its own CID
      graph.set(cid.toString(), linksOf(cid, bytes))
    }

    // 2. every block reachable from the root must be present
    const visited = new Set<string>()
    const stack: CID[] = [rootCid]
    while (stack.length) {
      const c = stack.pop()!
      const k = c.toString()
      if (visited.has(k) || c.multihash.code === 0x00) continue
      visited.add(k)
      const links = graph.get(k)
      if (!links) throw new VerifyError('missing_blocks', `block ${k} not returned`)
      stack.push(...links)
    }
    return { ok: true, blocks: graph.size, bytes: total }
  } catch (e) {
    if (e instanceof VerifyError) return { ok: false, reason: e.reason, detail: e.message }
    return { ok: false, reason: 'fetch_failed', detail: String(e) }
  }
}

export async function verifyPinnedCid(
  cidStr: string,
  opts: { gatewayUrl: string; timeoutMs?: number; maxBytes?: number; fetchImpl?: typeof fetch },
): Promise<VerifyResult> {
  const f = opts.fetchImpl ?? fetch
  let cid: CID
  try { cid = CID.parse(cidStr) } catch (e) {
    return { ok: false, reason: 'invalid_car', detail: `bad CID ${cidStr}` }
  }
  try {
    const res = await f(`${opts.gatewayUrl.replace(/\/$/, '')}/ipfs/${cid}?format=car&dag-scope=all`, {
      headers: { Accept: 'application/vnd.ipld.car' },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    })
    if (!res.ok || !res.body) return { ok: false, reason: 'fetch_failed', detail: `HTTP ${res.status}` }
    return await verifyCarStream(cid, res.body as unknown as AsyncIterable<Uint8Array>, { maxBytes: opts.maxBytes })
  } catch (e) {
    return { ok: false, reason: 'fetch_failed', detail: String(e) }
  }
}
