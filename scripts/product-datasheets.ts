/**
 * Attaches the Key Automation datasheet (PDF) to every product, taken from keyautomation.com.
 *
 * Run on the server (it needs internet access to keyautomation.com):
 *   npm run products:datasheets -- --dry-run      # only shows what would be attached, changes nothing
 *   npm run products:datasheets                   # attaches the datasheets
 *
 * Options:
 *   --dry-run        show the matches, change nothing
 *   --force          also replace datasheets that are already set in the CMS
 *   --manuals        also add the installation manual (PDF) under "Ostali dokumenti"
 *   --only=CODE,...  run only for these product codes (e.g. --only=KSUN5024EK,ALT4K)
 *   --dir=FOLDER     take the PDFs from a folder on the server instead of keyautomation.com.
 *                    Name each file by product code (ALT4K.pdf), motor code (SUN5024.pdf, also
 *                    used for its kits) or series (TURBO-S.pdf, SUN.pdf, RAY.pdf, STORM.pdf…).
 *
 * How a product is matched:
 *   1. its page on keyautomation.com is found by product code (page address ends in the code,
 *      usually with the "900" prefix, e.g. …/900sun5024), first from the sitemap, then by
 *      browsing the product catalogue;
 *   2. a kit without its own page (KSUN5024EK, KTUS4324ES…) falls back to the page of its motor
 *      (SUN5024, TUS4324…), which links the same series datasheet;
 *   3. codes listed in scripts/catalog/datasheets.json are used as given:
 *      { "KSUN5024EK": "https://…/SUNKIT_EN.pdf" } or a product page address.
 * The English datasheet is preferred (then Italian). A PDF shared by a whole series is uploaded once.
 */
import 'dotenv/config'
import fs from 'node:fs'
import path from 'node:path'
import { getPayload, type Payload } from 'payload'
import config from '../src/payload.config'
import { seriesFromCode } from '../src/lib/series'

const SITE = (process.env.KEY_SITE || 'https://keyautomation.com').replace(/\/$/, '')
const UA = 'Mozilla/5.0 (compatible; parkingrampe.rs datasheet import; +https://parkingrampe.rs)'
const MAX_CRAWL_PAGES = 2000

const args = process.argv.slice(2)
const DRY = args.includes('--dry-run')
const FORCE = args.includes('--force')
const MANUALS = args.includes('--manuals')
const DIR = args.find((a) => a.startsWith('--dir='))?.slice(6)
const ONLY = new Set(
  (args.find((a) => a.startsWith('--only='))?.slice(7) ?? '')
    .split(',')
    .map((c) => norm(c))
    .filter(Boolean),
)

function norm(s: string | null | undefined) {
  return (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function get(url: string, tries = 2): Promise<Response | null> {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(30_000) })
      if (res.ok) return res
      if (res.status === 404) return null
    } catch {
      /* retry */
    }
    await sleep(800)
  }
  return null
}

async function getText(url: string) {
  const res = await get(url)
  return res ? res.text() : null
}

/* ---------- finding product pages ---------- */

/** Last path segment of a product page, as a product code key: "900sun5024" → "900SUN5024". */
const segmentOf = (url: string) => norm(new URL(url).pathname.replace(/\/$/, '').split('/').pop())

/** Page keys a product code can have on keyautomation.com. */
function pageKeys(code: string) {
  const c = norm(code)
  return /^\d{3}/.test(c) ? [c] : [`900${c}`, c]
}

/** Motor code a kit is based on: KSUN5024FEK → SUN5024F, KTUS4324ES → TUS4324, KSN5024B → SN5024, HA8PP → HA8. */
function motorOfKit(code: string) {
  const c = norm(code)
  const ha = c.match(/^(HA\d+)(PP|SS)$/) // garage door kits HA8PP → HA8
  if (ha) return ha[1]
  if (!/^K[A-Z]{2,}\d/.test(c)) return null
  const m = c.slice(1).replace(/(EK|ES|B)$/, '')
  return m !== c.slice(1) ? m : null
}

async function sitemapUrls(): Promise<string[]> {
  const found = new Set<string>()
  const queue = [`${SITE}/sitemap.xml`, `${SITE}/sitemap_index.xml`]
  const robots = await getText(`${SITE}/robots.txt`)
  for (const m of robots?.matchAll(/^sitemap:\s*(\S+)/gim) ?? []) queue.unshift(m[1])
  const seen = new Set<string>()
  while (queue.length && seen.size < 50) {
    const url = queue.shift()!
    if (seen.has(url)) continue
    seen.add(url)
    const xml = await getText(url)
    if (!xml) continue
    for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
      const loc = m[1].replace(/&amp;/g, '&')
      if (/\.xml(\?|$)/i.test(loc)) queue.push(loc)
      else if (/\/products\//i.test(loc)) found.add(loc)
    }
  }
  return [...found]
}

function linksIn(html: string, base: string) {
  const out: string[] = []
  for (const m of html.matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)) {
    try {
      out.push(new URL(m[1].replace(/&amp;/g, '&'), base).toString())
    } catch {
      /* ignore */
    }
  }
  return out
}

/** Browses the product catalogue (English pages) and returns every product page address found. */
async function crawlProducts(wanted: Set<string>, pages: Map<string, string>) {
  const host = new URL(SITE).host
  const start = [`${SITE}/en/products`, `${SITE}/en/products/`]
  const queue = [...start]
  const seen = new Set<string>()
  while (queue.length && seen.size < MAX_CRAWL_PAGES) {
    if ([...wanted].every((k) => pages.has(k))) break
    const batch = queue.splice(0, 4).filter((u) => !seen.has(u))
    batch.forEach((u) => seen.add(u))
    const htmls = await Promise.all(batch.map(async (u) => [u, await getText(u)] as const))
    for (const [u, html] of htmls) {
      if (!html) continue
      const key = segmentOf(u)
      if (!pages.has(key)) pages.set(key, u)
      for (const l of linksIn(html, u)) {
        const url = new URL(l)
        url.search = ''
        if (url.host !== host || !/^\/en\/products(\/|$)/i.test(url.pathname) || /\.(pdf|jpe?g|png|webp|zip)$/i.test(url.pathname)) continue
        const s = url.toString()
        if (!seen.has(s)) queue.push(s)
      }
    }
    await sleep(150)
  }
  console.log(`  pregledano ${seen.size} strana kataloga`)
}

/* ---------- picking the PDFs on a product page ---------- */

type Pdf = { url: string; text: string }

function pdfsOn(html: string, base: string): Pdf[] {
  const map = new Map<string, Pdf>()
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+?\.pdf)(?:\?[^"']*)?["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const url = new URL(m[1].replace(/&amp;/g, '&'), base).toString()
      map.set(url, { url, text: m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() })
    } catch {
      /* ignore */
    }
  }
  // PDF addresses outside <a> tags (data attributes, scripts)
  for (const m of html.matchAll(/["'(]((?:https?:)?\/?[^"'()\s<>]+?\.pdf)["')]/gi)) {
    try {
      const url = new URL(m[1].replace(/&amp;/g, '&'), base).toString()
      if (!map.has(url)) map.set(url, { url, text: '' })
    } catch {
      /* ignore */
    }
  }
  return [...map.values()]
}

const isDatasheet = (p: Pdf) =>
  /\/sheets?\//i.test(p.url) || /data\s*-?sheet|scheda|technical sheet|fiche|product sheet/i.test(p.text) || /(datasheet|scheda)/i.test(p.url)
const isManual = (p: Pdf) => /\/manuals?\//i.test(p.url) || /manual|istruzioni|instructions/i.test(p.text)

/** English first, then Italian, then anything else. */
function langScore(url: string) {
  const f = decodeURIComponent(url.split('/').pop() ?? '').toUpperCase()
  if (/[_\- ]EN(G)?\.PDF$/.test(f)) return 0
  if (/[_\- ]IT(A)?\.PDF$/.test(f)) return 2
  if (/[_\- ][A-Z]{2}\.PDF$/.test(f)) return 3
  return 1 // no language suffix (often multilingual)
}

async function exists(url: string) {
  try {
    const res = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) })
    return res.ok && /pdf/i.test(res.headers.get('content-type') ?? 'pdf')
  } catch {
    return false
  }
}

async function bestDatasheet(pdfs: Pdf[]) {
  const sheets = pdfs.filter(isDatasheet).sort((a, b) => langScore(a.url) - langScore(b.url))
  if (!sheets.length) return null
  const best = sheets[0]
  // Only an Italian sheet is linked: try the English one with the same name.
  if (langScore(best.url) === 2) {
    const en = best.url.replace(/([_\- ])IT(A)?\.pdf$/i, '$1EN.pdf')
    if (en !== best.url && (await exists(en))) return en
  }
  return best.url
}

/* ---------- media in the CMS ---------- */

const mediaCache = new Map<string, number>()

async function pdfMedia(payload: Payload, url: string, alt: { sr: string; en: string }) {
  const name = decodeURIComponent(url.split('/').pop() ?? 'datasheet.pdf').replace(/\s+/g, '-')
  if (mediaCache.has(name)) return mediaCache.get(name)!
  const existing = await payload.find({ collection: 'media', depth: 0, limit: 1, where: { filename: { equals: name } } })
  if (existing.docs[0]) {
    mediaCache.set(name, existing.docs[0].id as number)
    return existing.docs[0].id as number
  }
  let data: Buffer
  if (!/^https?:/i.test(url)) data = fs.readFileSync(url)
  else {
    const res = await get(url)
    if (!res) throw new Error(`ne mogu da preuzmem ${url}`)
    data = Buffer.from(await res.arrayBuffer())
  }
  if (data.subarray(0, 4).toString() !== '%PDF') throw new Error(`${url} nije PDF`)
  const doc = await payload.create({
    collection: 'media',
    locale: 'sr',
    data: { alt: alt.sr },
    file: { data, mimetype: 'application/pdf', name, size: data.length },
  })
  await payload.update({ collection: 'media', id: doc.id, locale: 'en', data: { alt: alt.en } })
  mediaCache.set(name, doc.id as number)
  return doc.id as number
}

/* ---------- run ---------- */

async function run() {
  const payload = await getPayload({ config })
  const { docs } = await payload.find({ collection: 'products', locale: 'sr', depth: 0, limit: 2000, pagination: false })
  const products = docs.filter((p) => p.code && (!ONLY.size || ONLY.has(norm(p.code))))
  console.log(`Proizvoda sa šifrom: ${products.length}${DRY ? ' (probni rad – ništa se ne menja)' : ''}`)

  if (DIR) return runFromFolder(payload, products)

  const manualFile = path.resolve('scripts/catalog/datasheets.json')
  const manual: Record<string, string> = fs.existsSync(manualFile)
    ? Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(manualFile, 'utf8')) as Record<string, string>).map(([k, v]) => [norm(k), v]))
    : {}

  // product page addresses on keyautomation.com, by page key (e.g. "900SUN5024")
  const pages = new Map<string, string>()
  const addPage = (u: string) => {
    const key = segmentOf(u)
    const prev = pages.get(key)
    if (!prev || (/\/en\//.test(u) && !/\/en\//.test(prev))) pages.set(key, u)
  }
  console.log('Tražim stranice proizvoda na keyautomation.com…')
  ;(await sitemapUrls()).forEach(addPage)
  console.log(`  iz sitemap-a: ${pages.size} strana`)

  const wanted = new Set<string>()
  for (const p of products) {
    pageKeys(p.code!).forEach((k) => wanted.add(k))
    const motor = motorOfKit(p.code!)
    if (motor) pageKeys(motor).forEach((k) => wanted.add(k))
  }
  const findPage = (code: string) => pageKeys(code).map((k) => pages.get(k)).find(Boolean)
  if (products.some((p) => !manual[norm(p.code)] && !findPage(p.code!) && !(motorOfKit(p.code!) && findPage(motorOfKit(p.code!)!)))) {
    await crawlProducts(wanted, pages)
  }

  const pageCache = new Map<string, Pdf[]>()
  const pdfsOf = async (url: string) => {
    if (!pageCache.has(url)) {
      const html = await getText(url)
      pageCache.set(url, html ? pdfsOn(html, url) : [])
      await sleep(150)
    }
    return pageCache.get(url)!
  }

  const report: string[][] = [['Šifra', 'Rezultat', 'Datasheet', 'Strana na keyautomation.com']]
  let attached = 0, kept = 0, notFound = 0, failed = 0, manualsAdded = 0

  for (const p of products) {
    const code = p.code!.trim()
    if (p.datasheet && !FORCE && !MANUALS) {
      kept++
      report.push([code, 'već ima datasheet', '', ''])
      continue
    }
    try {
      let pageUrl: string | undefined
      let sheet: string | null = null
      let manualPdf: string | null = null
      let via = ''
      const given = manual[norm(code)]
      if (given && /\.pdf(\?|$)/i.test(given)) sheet = given
      else {
        pageUrl = given || findPage(code)
        if (pageUrl) {
          const pdfs = await pdfsOf(pageUrl)
          sheet = await bestDatasheet(pdfs)
          manualPdf = pdfs.filter(isManual).sort((a, b) => langScore(a.url) - langScore(b.url))[0]?.url ?? null
        }
        const motor = motorOfKit(code)
        const motorPage = motor ? findPage(motor) : undefined
        if (motorPage && (!sheet || (MANUALS && !manualPdf))) {
          const pdfs = await pdfsOf(motorPage)
          if (!sheet && (sheet = await bestDatasheet(pdfs))) via = ` (preko motora ${motor})`
          manualPdf ??= pdfs.filter(isManual).sort((a, b) => langScore(a.url) - langScore(b.url))[0]?.url ?? null
          pageUrl ??= motorPage
        }
      }

      if (!sheet) {
        notFound++
        report.push([code, pageUrl ? 'strana nađena, nema datasheet' : 'nije nađen na keyautomation.com', '', pageUrl ?? ''])
        continue
      }

      const series = (p as { series?: string | null }).series?.trim()
      const label = series ? `Key ${series}` : code
      if (!DRY) {
        const data: Record<string, unknown> = {}
        if (!p.datasheet || FORCE) {
          data.datasheet = await pdfMedia(payload, sheet, { sr: `Datasheet – ${label} (Key Automation)`, en: `Datasheet – ${label} (Key Automation)` })
        }
        const downloads = (p.downloads ?? []) as { file: number | { id: number }; label: string; id?: string }[]
        if (MANUALS && manualPdf) {
          const fileId = await pdfMedia(payload, manualPdf, { sr: `Uputstvo za ugradnju – ${label}`, en: `Installation manual – ${label}` })
          if (!downloads.some((d) => (typeof d.file === 'object' ? d.file.id : d.file) === fileId)) {
            const sr = await payload.update({
              collection: 'products',
              id: p.id,
              locale: 'sr',
              data: { downloads: [...downloads.map((d) => ({ ...d, file: typeof d.file === 'object' ? d.file.id : d.file })), { label: 'Uputstvo za ugradnju (PDF)', file: fileId }] },
            })
            const added = (sr.downloads ?? []).at(-1) as { id?: string } | undefined
            const enDocs = await payload.findByID({ collection: 'products', id: p.id, locale: 'en', depth: 0 })
            await payload.update({
              collection: 'products',
              id: p.id,
              locale: 'en',
              data: {
                downloads: (enDocs.downloads ?? []).map((d) => (d.id === added?.id ? { ...d, label: 'Installation manual (PDF)' } : d)),
              },
            })
            manualsAdded++
          }
        }
        if (Object.keys(data).length) await payload.update({ collection: 'products', id: p.id, data })
      }
      if (!p.datasheet || FORCE) attached++
      else kept++
      report.push([code, `${p.datasheet && !FORCE ? 'već ima datasheet' : DRY ? 'biće dodat' : 'dodat'}${via}`, sheet, pageUrl ?? ''])
    } catch (e) {
      failed++
      report.push([code, `greška: ${(e as Error).message}`, '', ''])
    }
  }

  const out = path.resolve('scripts/catalog/datasheets-izvestaj.csv')
  fs.writeFileSync(out, report.map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(';')).join('\n'))
  for (const r of report.slice(1)) console.log(`  ${r[0].padEnd(14)} ${r[1]}${r[2] ? `  ${r[2]}` : ''}`)
  console.log(
    `\n${DRY ? 'Biće dodato' : 'Dodato'}: ${attached}, već ima: ${kept}, nije nađeno: ${notFound}, greške: ${failed}` +
      (MANUALS ? `, uputstava dodato: ${manualsAdded}` : ''),
  )
  console.log(`Izveštaj: ${path.relative(process.cwd(), out)}`)
  if (notFound) console.log('Za proizvode koji nisu nađeni upišite link ka PDF-u u scripts/catalog/datasheets.json i pokrenite ponovo.')
  process.exit(0)
}

/** --dir mode: PDFs named by product code, motor code or series. */
async function runFromFolder(payload: Payload, products: Awaited<ReturnType<Payload['find']>>['docs']) {
  const dir = path.resolve(DIR!)
  if (!fs.existsSync(dir)) {
    console.log(`Folder ${dir} ne postoji.`)
    process.exit(1)
  }
  const files = new Map<string, string>()
  for (const f of fs.readdirSync(dir)) if (/\.pdf$/i.test(f)) files.set(norm(f.replace(/\.pdf$/i, '')), path.join(dir, f))
  console.log(`PDF fajlova u ${dir}: ${files.size}`)
  const used = new Set<string>()
  let attached = 0, kept = 0, notFound = 0
  const missing: string[] = []
  for (const p of products as { id: number; code: string; datasheet?: unknown; series?: string | null }[]) {
    const code = p.code.trim()
    const series = p.series?.trim() || seriesFromCode(code)
    const motor = motorOfKit(code)
    const keys: [string, string][] = [[norm(code), 'šifra'], ...(motor ? [[norm(motor), `motor ${motor}`] as [string, string]] : []), ...(series ? [[norm(series), `serija ${series}`] as [string, string]] : [])]
    const hit = keys.find(([k]) => files.has(k))
    if (!hit) {
      notFound++
      missing.push(code)
      continue
    }
    const file = files.get(hit[0])!
    used.add(file)
    if (p.datasheet && !FORCE) {
      kept++
      continue
    }
    const label = series ? `Key ${series}` : code
    if (!DRY) {
      const id = await pdfMedia(payload, file, { sr: `Datasheet – ${label} (Key Automation)`, en: `Datasheet – ${label} (Key Automation)` })
      await payload.update({ collection: 'products', id: p.id, data: { datasheet: id } })
    }
    attached++
    console.log(`  ${code.padEnd(14)} ${DRY ? 'biće dodat' : 'dodat'}  ${path.basename(file)}  (${hit[1]})`)
  }
  for (const f of files.values()) if (!used.has(f)) console.log(`  nije upotrebljen: ${path.basename(f)} (ime ne odgovara nijednoj šifri ni seriji)`)
  console.log(`\n${DRY ? 'Biće dodato' : 'Dodato'}: ${attached}, već ima: ${kept}, bez PDF-a: ${notFound}`)
  if (missing.length) console.log(`Bez PDF-a: ${missing.join(', ')}`)
  process.exit(0)
}

void run()
