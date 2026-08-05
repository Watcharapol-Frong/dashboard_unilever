/**
 * Standalone bulk-load script — runs outside Next.js/Vercel, no timeout.
 * Use this for large uploads (100k+ rows) that would time out on Vercel.
 *
 * Usage:
 *   DATABASE_URL=... npx tsx scripts/bulk-load.ts --type offline_sales --file /path/to/data.csv
 *   DATABASE_URL=... npx tsx scripts/bulk-load.ts --type online_sales  --file /path/to/data.csv
 *
 * Optional flags:
 *   --dry-run          Parse + validate only, no DB writes
 *   --chunk <n>        Rows per upsert batch (default: 2000)
 *   --skip-dedup       Skip file-hash duplicate check (useful for partial re-runs)
 *
 * Supported types: online_sales, offline_sales, leads, products, telesales,
 *                  targets, costs, incentives, agent_headcount
 */

import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import Papa from 'papaparse'
import { FILE_TYPE_CONFIGS, validateHeaders } from '../src/lib/upload-config'
import type { UploadFileType } from '../src/lib/upload-config'
import { transformRows } from '../src/lib/etl'
import { query, queryOne } from '../src/lib/db'

// ── CLI args ──────────────────────────────────────────────────────────────────

function arg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx !== -1 ? process.argv[idx + 1] : undefined
}
function hasFlag(flag: string): boolean {
  return process.argv.includes(flag)
}

const fileType = arg('--type') as UploadFileType | undefined
const filePath = arg('--file')
const dryRun   = hasFlag('--dry-run')
const skipDedup = hasFlag('--skip-dedup')
const chunkArg  = arg('--chunk')
const CHUNK     = chunkArg ? Math.max(100, Math.min(5000, parseInt(chunkArg, 10))) : 2000

if (!fileType || !filePath) {
  console.error('Usage: npx tsx scripts/bulk-load.ts --type <type> --file <path>')
  console.error('Types: online_sales, offline_sales, leads, products, telesales,')
  console.error('       targets, costs, incentives, agent_headcount')
  process.exit(1)
}
if (!FILE_TYPE_CONFIGS[fileType]) {
  console.error(`Unknown type: ${fileType}`)
  process.exit(1)
}
if (!fs.existsSync(filePath)) {
  console.error(`File not found: ${filePath}`)
  process.exit(1)
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const cfg = FILE_TYPE_CONFIGS[fileType!]
  const absPath = path.resolve(filePath!)
  const filename = path.basename(absPath)

  console.log(`[bulk-load] type       : ${fileType}`)
  console.log(`[bulk-load] file       : ${absPath}`)
  console.log(`[bulk-load] target     : ${cfg.table}`)
  console.log(`[bulk-load] chunk size : ${CHUNK}`)
  console.log(`[bulk-load] dry-run    : ${dryRun}`)
  console.log('')

  // 1. Read file
  console.log('[bulk-load] Reading file…')
  const text = fs.readFileSync(absPath, 'utf-8')
  const fileSizeMB = (Buffer.byteLength(text, 'utf-8') / 1024 / 1024).toFixed(1)
  console.log(`[bulk-load] File size  : ${fileSizeMB} MB`)

  // 2. Parse CSV
  console.log('[bulk-load] Parsing CSV…')
  const t0 = Date.now()
  const { data: rows, errors: parseErrors } = Papa.parse<Record<string, string>>(text, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim(),
  })
  if (parseErrors.length > 0) {
    console.error('[bulk-load] CSV parse errors:')
    parseErrors.slice(0, 5).forEach(e => console.error(' ', e.message))
    process.exit(1)
  }
  console.log(`[bulk-load] Parsed     : ${rows.length.toLocaleString()} rows in ${Date.now() - t0}ms`)

  // 3. Validate headers
  const headers = Object.keys(rows[0] ?? {})
  const { ok, error: headerError, extraColumns } = validateHeaders(headers, fileType!)
  if (!ok) {
    console.error(`[bulk-load] Header error: ${headerError}`)
    process.exit(1)
  }
  if (extraColumns.length > 0) {
    console.log(`[bulk-load] Extra cols (ignored): ${extraColumns.join(', ')}`)
  }

  // 4. Duplicate-file check
  if (!skipDedup && !dryRun) {
    console.log('[bulk-load] Computing file hash…')
    const fileHash = createHash('sha256').update(text, 'utf-8').digest('hex')
    const duplicate = await queryOne<{ id: string }>(
      `SELECT id FROM upload_batches WHERE file_hash = $1 LIMIT 1`,
      [fileHash]
    ).catch(() => null)
    if (duplicate) {
      console.error('[bulk-load] This exact file was already uploaded (batch id:', duplicate.id + ')')
      console.error('[bulk-load] Add --skip-dedup to force re-process.')
      process.exit(1)
    }
    console.log('[bulk-load] No duplicate found ✓')
  }

  // 5. ETL transform
  console.log('[bulk-load] Transforming rows…')
  const batchId = 'bulk-load-' + Date.now()   // synthetic, no FK in upload_batches for script loads
  const { transformed, errors: etlErrors } = transformRows(rows, fileType!, batchId)
  if (etlErrors.length > 0) {
    console.warn(`[bulk-load] ETL warnings: ${etlErrors.length}`)
    etlErrors.slice(0, 5).forEach(e => console.warn('  ', e))
  }
  console.log(`[bulk-load] Transformed: ${transformed.length.toLocaleString()} rows (${etlErrors.length} skipped)`)

  // 6. Dedup within file (same conflict key)
  const conflictKey = cfg.conflictKey
  const keys = conflictKey.split(',').map(k => k.trim())
  const seen = new Map<string, Record<string, unknown>>()
  for (const row of transformed) {
    const composite = keys.map(k => String((row as Record<string, unknown>)[k] ?? '')).join('|')
    seen.set(composite, row as Record<string, unknown>)
  }
  const upsertRows = Array.from(seen.values())
  if (upsertRows.length !== transformed.length) {
    console.log(`[bulk-load] Deduped    : ${transformed.length - upsertRows.length} duplicates removed within file`)
  }

  if (dryRun) {
    console.log(`\n[bulk-load] DRY RUN — would upsert ${upsertRows.length.toLocaleString()} rows into ${cfg.table}`)
    console.log('[bulk-load] Done (no changes made)')
    process.exit(0)
  }

  // 7. Upsert in chunks
  const totalChunks = Math.ceil(upsertRows.length / CHUNK)
  console.log(`\n[bulk-load] Upserting ${upsertRows.length.toLocaleString()} rows in ${totalChunks} chunks of ${CHUNK}…`)
  const tUpsert = Date.now()

  let inserted = 0
  let chunkNum  = 0
  for (let i = 0; i < upsertRows.length; i += CHUNK) {
    chunkNum++
    const chunk = upsertRows.slice(i, i + CHUNK) as Record<string, unknown>[]
    const cols = Object.keys(chunk[0]).filter(c => c !== 'id')
    const conflictCols = keys
    const updateCols = cols.filter(c => !conflictCols.includes(c))

    const values: unknown[] = []
    const valuePlaceholders = chunk.map((row) => {
      const rowVals = cols.map(c => { values.push(row[c]); return `$${values.length}` })
      return `(${rowVals.join(', ')})`
    })

    const onConflict = updateCols.length > 0
      ? `ON CONFLICT (${conflictCols.join(', ')}) DO UPDATE SET ${updateCols.map(c => `${c} = EXCLUDED.${c}`).join(', ')}`
      : `ON CONFLICT (${conflictCols.join(', ')}) DO NOTHING`

    try {
      await query(
        `INSERT INTO ${cfg.table} (${cols.join(', ')}) VALUES ${valuePlaceholders.join(', ')} ${onConflict}`,
        values
      )
      inserted += chunk.length

      // Progress every 10 chunks or last chunk
      if (chunkNum % 10 === 0 || chunkNum === totalChunks) {
        const pct = ((inserted / upsertRows.length) * 100).toFixed(1)
        const elapsed = ((Date.now() - tUpsert) / 1000).toFixed(1)
        const eta = inserted > 0
          ? (((Date.now() - tUpsert) / inserted) * (upsertRows.length - inserted) / 1000).toFixed(0)
          : '?'
        console.log(`  chunk ${chunkNum}/${totalChunks} — ${inserted.toLocaleString()} rows (${pct}%) — ${elapsed}s elapsed, ~${eta}s left`)
      }
    } catch (err) {
      console.error(`[bulk-load] FAILED at chunk ${chunkNum}/${totalChunks} (rows ${i}–${i + chunk.length - 1}):`)
      console.error(' ', (err as Error).message)
      console.error(`[bulk-load] Committed ${inserted.toLocaleString()} rows before failure.`)
      process.exit(1)
    }
  }

  const totalMs = Date.now() - tUpsert
  console.log(`\n[bulk-load] ✓ Done — ${inserted.toLocaleString()} rows → ${cfg.table}`)
  console.log(`[bulk-load] Time: ${(totalMs / 1000).toFixed(1)}s  (${(inserted / (totalMs / 1000)).toFixed(0)} rows/s)`)
  console.log('[bulk-load] Run "npm run build-mart" next to rebuild the mart tables.')
  process.exit(0)
}

main().catch(err => {
  console.error('[bulk-load] Unexpected error:', err)
  process.exit(1)
})
