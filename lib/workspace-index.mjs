/**
 * Workspace index maintenance shared by the delete path and the audit script.
 *
 * The session store keeps two independent records: the per-session artifact directory and the
 * workspace index (`<home>/storages/workspace.json`) that drives the Web session list. Removing
 * only the directory leaves a ghost row that the panel still resolves, so every deletion also
 * prunes the index. The write is atomic (temp file + rename) and skipped when nothing matches.
 *
 * The live entry itself is the delete path's business (`detachLiveEntry` in `index.js`): pruning
 * only settles the durable bookkeeping.
 * @module @local/dsh-session-clean/workspace-index
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Index file path under one DSH home. */
export function workspaceIndexPath(home) {
  return join(home, 'storages', 'workspace.json')
}

/**
 * Read the workspace index.
 * @param home - DSH home directory.
 * @returns the parsed index, or undefined when the file is missing or unparsable.
 */
export async function readWorkspaceIndex(home) {
  try {
    return JSON.parse(await readFile(workspaceIndexPath(home), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Every session id the index still references, split by where it is referenced.
 * @param index - parsed workspace index.
 * @returns session ids keyed by `listed`, `archived`, and `pinned`.
 */
export function indexedSessionIds(index) {
  const listed = new Set()
  for (const workspace of Object.values(index?.tables?.workspaces ?? {})) {
    for (const id of workspace?.sessionIds ?? []) listed.add(id)
  }
  const archived = new Set(index?.global?.archivedSessionIds ?? [])
  const pinned = new Set(index?.global?.pinnedSessionIds ?? [])
  return { listed, archived, pinned }
}

/**
 * Remove one session id from the host's live workspace registry.
 *
 * The running Host keeps the index in memory and writes it back on its own schedule, so pruning
 * the file alone is temporary: the next registry write restores the id from memory. Detaching,
 * unpinning, and unarchiving through the registry API mutates that authoritative state and
 * persists it, which is the only way the removal survives.
 * @param ctx - plugin context carrying the `workspaceRegistry` service.
 * @param id - storage session id.
 * @returns descriptions of the registry changes; empty when it was not referenced.
 */
export async function pruneLiveRegistry(ctx, id) {
  const registry = ctx?.workspaceRegistry
  if (registry === undefined) return []
  const pruned = []

  for (const workspace of registry.list() ?? []) {
    if (!(workspace.sessionIds ?? []).includes(id)) continue
    await workspace.detachSession(id)
    pruned.push(`workspace ${workspace.id} sessionIds`)
  }
  if ((registry.pinnedSessionIds ?? []).includes(id)) {
    await registry.unpinSession(id)
    pruned.push('pinnedSessionIds')
  }
  if ((registry.archivedSessionIds ?? []).includes(id)) {
    // Unarchiving only drops the bookkeeping entry; it never re-attaches a session to a
    // workspace, so a deleted session leaves no visible row behind.
    await registry.unarchiveSession(id)
    pruned.push('archivedSessionIds')
  }
  return pruned
}

/**
 * Remove one session id from every index location that references it.
 * @param home - DSH home directory.
 * @param id - storage session id.
 * @returns the index locations that were pruned; empty when the id was not indexed.
 */
export async function pruneWorkspaceIndex(home, id) {
  const index = await readWorkspaceIndex(home)
  if (index === undefined) return []
  const pruned = []

  for (const [workspaceId, workspace] of Object.entries(index?.tables?.workspaces ?? {})) {
    const ids = workspace?.sessionIds
    if (!Array.isArray(ids) || !ids.includes(id)) continue
    workspace.sessionIds = ids.filter((entry) => entry !== id)
    pruned.push(`tables.workspaces.${workspaceId}.sessionIds`)
  }
  for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
    const ids = index?.global?.[key]
    if (!Array.isArray(ids) || !ids.includes(id)) continue
    index.global[key] = ids.filter((entry) => entry !== id)
    pruned.push(`global.${key}`)
  }
  if (pruned.length === 0) return []

  const target = workspaceIndexPath(home)
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(index, undefined, 2)}\n`, 'utf8')
  await rename(temporary, target)
  return pruned
}
