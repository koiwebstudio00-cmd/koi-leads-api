import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { get, Agent } from 'node:https'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'

export type Reader = (url: URL, type: 'html' | 'image') => Promise<Buffer>
export function approvedUrl(value: string, hosts: string[], base?: URL) {
  const url = new URL(value, base)
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !hosts.includes(url.hostname) ||
    isIP(url.hostname) ||
    !url.hostname.includes('.') ||
    !/^[a-z0-9.-]+$/.test(url.hostname) ||
    url.href.length > 1500 ||
    url.search
  )
    throw Error('source_host')
  url.hash = ''
  return url
}
export function publicAddress(address: string) {
  return ipaddr.process(address).range() === 'unicast'
}
export function sourceReader(hosts: string[], signal: AbortSignal): Reader {
  return async (url, type) => {
    approvedUrl(url.href, hosts)
    const budget = type === 'html' ? 1500000 : 2400000
    // Explicit offline mode. No live fallback, no user-supplied file paths.
    const snapshot = process.env.KOI_GIFT_SNAPSHOT_DIR
    if (snapshot) {
      const key = createHash('sha256').update(url.href).digest('hex')
      const file = await open(join(snapshot, key))
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > budget) throw Error('source_limit')
        return await file.readFile()
      } finally {
        await file.close()
      }
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)])
    // Managed egress must independently restrict destinations and block private IPs.
    const proxy = process.env.KOI_GIFT_MANAGED_PROXY === 'true'
    // Production must resolve and pin an external IP locally, even when HTTP proxy variables exist.
    if (proxy && process.env.NODE_ENV === 'production')
      throw Error('source_host')
    const address = proxy
      ? undefined
      : (await lookup(url.hostname, { family: 4 })).address
    if (address && !publicAddress(address)) throw Error('source_host')
    if (proxy && !process.env.HTTPS_PROXY && !process.env.https_proxy)
      throw Error('source_host')
    return new Promise<Buffer>((resolve, reject) => {
      const req = get(
        url,
        {
          signal: deadline,
          headers: {
            Accept: type === 'html' ? 'text/html' : 'image/jpeg,image/png',
            'Accept-Encoding': 'identity',
            'User-Agent': 'KoiPreview/1.0',
          },
          ...(address
            ? {
                agent: false as const,
                family: 4,
                lookup: (_host, _opts, cb) => cb(null, address, 4),
              }
            : {
                agent: new Agent({
                  proxyEnv: {
                    HTTPS_PROXY:
                      process.env.HTTPS_PROXY || process.env.https_proxy,
                  },
                  keepAlive: false,
                }),
              }),
        },
        (res) => {
          const mime = res.headers['content-type']?.split(';')[0]?.trim() || ''
          if (
            res.statusCode !== 200 ||
            !(type === 'html'
              ? mime === 'text/html'
              : ['image/jpeg', 'image/png'].includes(mime)) ||
            Number(res.headers['content-length']) > budget
          ) {
            res.destroy()
            reject(Error('source_unavailable'))
            return
          }
          let total = 0
          const chunks: Buffer[] = []
          res.on('error', reject)
          res.on('data', (part: Buffer) => {
            total += part.length
            if (total > budget) {
              res.destroy(Error('source_limit'))
              return
            }
            chunks.push(part)
          })
          res.on('end', () => resolve(Buffer.concat(chunks)))
        },
      )
      req.on('error', reject)
    })
  }
}
