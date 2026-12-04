#!/usr/bin/env node
/**
 * Audit (and optionally repair) the session store for leftovers.
 *
 * Deleting a session touches three records that can drift apart: the artifact directory under
 * `<home>/sessions/<project>/<id>/`, the projection cache under
 * `<home>/storages/session_projcache/sessions/<id>.json`, and the workspace index in
 * `<home>/storages/workspace.json`. This script reports every mismatch and can prune the two
 * kinds that are safe to remove automatically.
 *
 * Usage: node scripts/audit.mjs [--home <dir>] [--fix]
 *   --home  DSH home directory (default: $DSH_HOME or ~/.dsh)
 *   --fix   also prune ghost index entries and orphan projection caches
 * @module @local/dsh-session-clean/audit
 */
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { indexedSessionIds, pruneWorkspaceIndex, readWorkspaceIndex } from '../lib/workspace-index.mjs'

const args = process.argv.slice(2)
const fix = args.includes('--fix')
const homeIndex = args.indexOf('--home')
const home = homeIndex === -1 ? (process.env.DSH_HOME ?? join(homedir(), '.dsh')) : args[homeIndex + 1]

if (home === undefined) {
  console.error('--home needs a directory')
  process.exit(2)
}

/** Directory names under one parent, or an empty list when the parent is missing. */
async function entries(parent) {
  try {
    return (await readdir(parent, { withFileTypes: true })).map((entry) => entry)
  } catch {
    return []
  }
}

// 1. Artifact directories: <home>/sessions/<project>/<id>/
const sessionDirs = new Set()
for (const project of (await entries(join(home, 'sessions'))).filter((entry) => entry.isDirectory())) {
  for (const session of (await entries(join(home, 'sessions', project.name))).filter((entry) => entry.isDirectory())) {
    sessionDirs.add(session.name)
  }
}

// 2. Projection cache entries.
const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
const cached = new Set(
  (await entries(cacheDir))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => basename(entry.name, '.json')),
)

// 3. Workspace index references.
const index = await readWorkspaceIndex(home)
if (index === undefined) {
  console.error(`cannot read ${join(home, 'storages', 'workspace.json')}`)
  process.exit(1)
}
const { listed, archived, pinned } = indexedSessionIds(index)
const indexed = new Set([...listed, ...archived, ...pinned])

/** Size of one session directory, tolerating races with the running host. */
async function sizeOf(path) {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

const ghosts = [...indexed].filter((id) => !sessionDirs.has(id)).sort()
const orphanDirs = [...sessionDirs].filter((id) => id.startsWith('session-') && !indexed.has(id)).sort()
const orphanCaches = [...cached].filter((id) => !sessionDirs.has(id)).sort()
const subagentDirs = [...sessionDirs].filter((id) => !id.startsWith('session-')).sort()

console.log(`DSH home: ${home}`)
console.log(`磁盘会话目录 ${sessionDirs.size} | 投影缓存 ${cached.size} | 索引 ${indexed.size}（列表 ${listed.size} / 归档 ${archived.size} / 置顶 ${pinned.size}）`)
console.log(`\n[幽灵索引] ${ghosts.length}（索引有、目录已删，面板可能仍显示）`)
for (const id of ghosts) console.log(`  - ${id}`)
console.log(`\n[野目录] ${orphanDirs.length}（目录在、索引没有，面板看不到）`)
for (const id of orphanDirs) console.log(`  - ${id}`)
console.log(`\n[孤儿投影缓存] ${orphanCaches.length}（目录已删，缓存残留）`)
for (const id of orphanCaches) console.log(`  - ${id} (${await sizeOf(join(cacheDir, `${id}.json`))} B)`)
if (subagentDirs.length > 0) {
  console.log(`\n[子会话目录] ${subagentDirs.length}（子代理产物，不进索引，正常）`)
  for (const id of subagentDirs) console.log(`  - ${id}`)
}

if (!fix) {
  const total = ghosts.length + orphanDirs.length + orphanCaches.length
  console.log(total === 0 ? '\n✅ 一致，无残留' : '\n加 --fix 可自动清理幽灵索引与孤儿缓存（野目录需人工确认）')
  process.exit(total === 0 ? 0 : 1)
}

for (const id of ghosts) {
  const pruned = await pruneWorkspaceIndex(home, id)
  console.log(`  索引已清理 ${id} → ${pruned.join(', ') || '（无变更）'}`)
}
for (const id of orphanCaches) {
  await rm(join(cacheDir, `${id}.json`), { force: true })
  console.log(`  缓存已删除 ${id}`)
}
console.log('\n注意：运行中的 Host 会按内存会话表重写投影缓存，孤儿缓存可能在下次写入后再现；幽灵索引修完后需刷新或重启面板。')
