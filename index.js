/**
 * Model-facing session cleanup tool.
 *
 * Lists stored sessions and permanently deletes one by session id: the session's own artifact
 * directory plus its projection cache entry. The id may be pasted in any of the forms users
 * copy from the UI (full `session-<uuid>`, bare uuid, or a session URL), so the tool normalizes
 * first and reports what it matched.
 *
 * Every deletion is guarded: the executing session itself is refused, a session this process
 * still holds is stopped and then removed, and a session another process owns is detected by
 * probing the storage write lock instead of guessing from file mtimes.
 * @module @local/dsh-session-clean
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFile, readdir, rm, stat as fsStat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pruneLiveRegistry, pruneWorkspaceIndex } from './lib/workspace-index.mjs'

/** Reported at load so a running Host can say which code it actually has. */
const REVISION = '1.2.6'

const name = 'tool-session-clean'
const inject = ['tools', 'sessions', 'agents', 'sessionPersistence', 'connection', 'workspaceRegistry']

/** Delay before the boot-time index sweep, so the Workspace registry has bootstrapped. */
const STARTUP_SWEEP_DELAY_MS = 5_000

/** Grace period for the cache's detach flush before the record is deleted for the second time. */
const CACHE_SETTLE_MS = 50

/** Web-panel RPC endpoint and its authenticated carrier path. */
const RPC_ENDPOINT = 'dsh-session-clean/delete'
const RPC_PATH = '/api/dsh-session-clean/delete'

/** UUID body shared by every session id form; the prefix is optional in user input. */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

/** Default number of sessions returned by `list`. */
const DEFAULT_LIST_LIMIT = 30

/** Upper bound for one `list` call, so a big store cannot flood the model context. */
const MAX_LIST_LIMIT = 100

/**
 * Normalize one pasted session reference to its storage id.
 * Accepts a full `session-<uuid>` id, a bare uuid, any `session-<name>` id, or text that contains
 * one (a URL, a quoted line, a list entry).
 * @param raw - one raw caller-supplied string.
 * @returns the storage id, or undefined when the text holds no session reference.
 */
function normalizeId(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return undefined
  const prefixed = text.match(new RegExp(`session-[0-9a-zA-Z][0-9a-zA-Z._-]*`))
  if (prefixed !== null) return prefixed[0]
  const bare = text.match(new RegExp(UUID, 'i'))
  if (bare !== null) return bare[0].toLowerCase()
  return undefined
}

/**
 * Candidate storage ids for one normalized reference.
 * A bare uuid may be stored either with the `session-` prefix or as plain uuid (older sessions),
 * so both are tried and the one the storage knows wins.
 * @param id - normalized reference that may lack the prefix.
 * @returns ids to probe, most likely first.
 */
function idCandidates(id) {
  if (id.startsWith('session-')) return [id, id.slice('session-'.length)]
  return [`session-${id}`, id]
}

/**
 * Resolve the DSH home directory from a stored session artifact path.
 * Layout: `<home>/sessions/<project>/<id>/session.v4.jsonl.zstd`, so three levels up.
 * @param artifactPath - absolute path of one session's log file.
 * @returns the harness home directory, or undefined when the layout is unexpected.
 */
function homeOf(artifactPath) {
  const sessionDir = dirname(artifactPath)
  const projectDir = dirname(sessionDir)
  const sessionsRoot = dirname(projectDir)
  if (basename(sessionsRoot) !== 'sessions') return undefined
  return dirname(sessionsRoot)
}

/**
 * Byte size of one file or directory tree.
 * Unreadable entries count as zero: sizing must never block a cleanup.
 * @param path - absolute path to measure.
 * @returns total size in bytes.
 */
async function sizeOf(path) {
  try {
    const stats = await fsStat(path)
    if (!stats.isDirectory()) return stats.size
    const entries = await readdir(path, { withFileTypes: true })
    let total = 0
    for (const entry of entries) total += await sizeOf(join(path, entry.name))
    return total
  } catch {
    return 0
  }
}

/**
 * Read one session's projection cache record.
 * The cache carries the title and last-prompt time that the UI shows, which are cheap to
 * surface in `list` and unavailable without replaying the compressed event log.
 * @param home - harness home directory.
 * @param id - session id.
 * @returns cache rows and creation identity, or undefined when absent or unreadable.
 */
async function readCache(home, id) {
  try {
    const raw = await readFile(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), 'utf8')
    const parsed = JSON.parse(raw)
    const record = parsed?.record
    if (record === undefined || record === null) return undefined
    return { rows: record.rows ?? {}, identity: record.identity ?? {} }
  } catch {
    return undefined
  }
}

/**
 * Read one row value out of a projection cache record.
 * @param cache - cache record, possibly absent.
 * @param key - row name.
 * @returns the row value, or undefined.
 */
function rowValue(cache, key) {
  const row = cache?.rows?.[key]
  return row?.val
}

/**
 * Human-readable byte size.
 * @param bytes - size in bytes.
 * @returns text such as `812 KB`.
 */
function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/**
 * Milliseconds to an ISO timestamp.
 * @param value - epoch milliseconds, absent when unknown.
 * @returns ISO string, or empty string.
 */
function isoTime(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  return new Date(value).toISOString()
}

/** Longest wait for a stopped session's running turn to reach quiescence. */
const STOP_TIMEOUT_MS = 10_000

/**
 * Wait for `promise` to settle, giving up after `ms`.
 * @param promise - promise whose outcome is irrelevant, only its settlement.
 * @param ms - timeout in milliseconds.
 * @returns whether it settled in time; a rejection counts as settled.
 */
async function settledWithin(promise, ms) {
  let timer
  const deadline = new Promise((resolve) => { timer = setTimeout(() => { resolve(false) }, ms) })
  try {
    return await Promise.race([promise.then(() => true, () => true), deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Stop one session this process still holds so its files can be removed.
 *
 * A Session stays attached to the Host for the rest of the process lifetime even after its page
 * is closed, so refusing an attached session left rows that could never be deleted without a
 * restart. Deletion therefore stops the session instead: a running turn is cancelled the way the
 * user's own stop button cancels it, then the log goes through its durability barrier. The store
 * entry itself can only be dropped by its owner, but the log writer opens the file per append, so
 * no descriptor keeps the removed file alive.
 * @param ctx - plugin context carrying the session and agent services.
 * @param id - storage session id.
 * @param session - the live session object taken from the store.
 * @param options - caller's cancellation signal.
 * @returns `{ ok: true }`, or the reason the session could not be stopped.
 */
async function stopLiveSession(ctx, id, session, { signal }) {
  signal?.throwIfAborted()
  const agent = ctx.agents?.get(id)
  if (agent !== undefined && agent.status === 'running') {
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    let idle = false
    try {
      idle = await settledWithin(agent.whenIdle(), STOP_TIMEOUT_MS)
    } catch {
      idle = false
    }
    if (!idle) {
      return { ok: false, reason: `会话仍在运行，${STOP_TIMEOUT_MS / 1000} 秒内没有停下来，请稍后重试` }
    }
  }
  // Durability barrier: every buffered event reaches the log before its files disappear.
  try {
    await ctx.sessions.flush(session)
  } catch {
    // A session that detached between the lookup and the barrier has nothing left to drain.
  }
  return { ok: true }
}

/**
 * Take one live entry out of a runtime store the way the official teardown does.
 *
 * `SessionStore` and `AgentRegistry` both expose `detachEntered(entry)` — the same method their own
 * shutdown path calls — which removes the entry and emits the paired `session/disposed` /
 * `agent/disposed` edge. That edge is what makes the Session controller broadcast
 * `api-session/removed` (the row disappears without a page reload) and what lets persistence flush
 * and close its write handle before the files go away.
 *
 * The detach capability itself belongs to the creating fiber, so no public API can drop an entry
 * this plugin did not create; these two fields are the runtime internals (`store`, `detachEntered`)
 * the official code path uses, feature-detected because they are not part of the service contract.
 * @param ctx - plugin context, for the fallback warning.
 * @param service - session store or agent registry.
 * @param id - storage session id.
 * @returns whether the store emitted a `disposed` edge (the caller needs it to avoid a duplicate).
 */
function detachLiveEntry(ctx, service, id) {
  const store = service?.store
  if (!(store instanceof Map)) return false
  const entry = store.get(id)
  if (entry === undefined) return false
  if (typeof service.detachEntered === 'function') {
    try {
      service.detachEntered(entry)
    } catch (error) {
      ctx.logger?.warn?.(`session-clean: detachEntered failed for "${id}": ${String(error)}`)
    }
    if (!store.has(id)) return true
  }
  // Cross-version fallback: at least stop the entry from being listed again. The caller relays the
  // removal itself when this path runs, because nothing emitted it.
  store.delete(id)
  return false
}

/**
 * Drop one Session's projection-cache record, in memory and on disk.
 *
 * The cache flushes a detached Session on its `session/disposed` edge, which is the very edge the
 * delete path relies on, so a plain file removal races that write and the entry comes back. Going
 * through the service's own KV table deletes the record it keeps in memory too; a small delay lets
 * the detach flush land first, and the second call covers a write that slipped in.
 * @param ctx - plugin context carrying the projection cache service.
 * @param id - storage session id.
 * @param home - DSH home directory; the file fallback is skipped when unknown.
 * @returns when the record is gone from both faces.
 */
async function dropProjectionCache(ctx, id, home) {
  const cachePath = home === undefined ? undefined : join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
  const forget = async () => {
    // Optional service: the cache is derived data, so a deployment without it (or a refusal) must
    // never fail a deletion that already removed the log.
    let table
    try {
      table = ctx.get?.('sessionProjectionCache')?.table
    } catch (error) {
      ctx.logger?.warn?.(`session-clean: projection cache unavailable for "${id}": ${String(error)}`)
    }
    if (table !== undefined && typeof table.delete === 'function') {
      try {
        await table.delete(id)
      } catch (error) {
        ctx.logger?.warn?.(`session-clean: projection cache delete failed for "${id}": ${String(error)}`)
      }
    }
    if (cachePath !== undefined) await rm(cachePath, { force: true }).catch(() => undefined)
  }
  await forget()
  // The detach flush is `void`-ed by the cache, so it can land just after the first delete.
  await new Promise(resolve => setTimeout(resolve, CACHE_SETTLE_MS))
  await forget()
}

/**
 * One session row for `list`, built from the storage snapshot and its projection cache.
 * @param ctx - registrant context, used for liveness.
 * @param home - harness home directory; absent when the artifact layout is unknown, which skips the cache.
 * @param snapshot - storage snapshot for this session.
 * @returns compact session summary.
 */
async function describe(ctx, home, snapshot) {
  const id = snapshot.header.id
  const cache = home === undefined ? undefined : await readCache(home, id)
  const title = rowValue(cache, 'title')
  const lastPromptAt = rowValue(cache, 'sessionListMetadata')?.lastPromptAt
  return {
    id,
    title: typeof title === 'string' ? title : '',
    cwd: String(cache?.identity?.cwd ?? snapshot.header.cwd ?? ''),
    createdAt: isoTime(cache?.identity?.createdAt ?? snapshot.header.createdAt),
    lastPromptAt: isoTime(lastPromptAt),
    sizeBytes: snapshot.sizeBytes ?? 0,
    live: ctx.sessions.get(id) !== undefined,
  }
}

/**
 * Delete one stored session after every safety check.
 * Shared by the agent tool and the Web panel action, so both paths refuse the same cases with the
 * same wording.
 * A Session this Host still holds is detached from the runtime first, so the row leaves the panel
 * with the store's own `session/disposed` edge and never comes back as an Ungrouped leftover.
 * @param ctx - registrant context carrying the session services.
 * @param snapshot - storage snapshot of the session to remove.
 * @param options - the caller's session id, cancellation, and dry-run switch.
 * @returns the deleted identity, its freed bytes, and whether the Host still held it, or the
 *   reason it was left alone.
 */
async function deleteOne(ctx, snapshot, { currentId, signal, dryRun }) {
  const id = snapshot.header.id
  if (currentId !== undefined && id === currentId) {
    return { ok: false, id, reason: '这是正在执行的会话，不能删除自己' }
  }
  // Attached sessions are stopped first, then their files are removed. A dry run touches
  // nothing, so it only reports what a real run would do.
  const live = ctx.sessions.get(id)
  if (live !== undefined && !dryRun) {
    const stopped = await stopLiveSession(ctx, id, live, { signal })
    if (!stopped.ok) return { ok: false, id, reason: stopped.reason }
  }
  const artifactPath = snapshot.location?.path
  if (artifactPath === undefined) {
    return { ok: false, id, reason: '会话尚未落盘，没有可清理的文件' }
  }
  const sessionDir = dirname(artifactPath)
  const sessionsRoot = dirname(dirname(sessionDir))
  if (basename(sessionDir) !== id || basename(sessionsRoot) !== 'sessions') {
    return { ok: false, id, reason: `存储路径不符合预期，已放弃删除：${artifactPath}` }
  }

  // Probing write ownership proves the session is neither written by this process nor held by
  // another one; closing the probe handle immediately releases the claim. A session live in this
  // process already gave up its work above, so only the cross-process case is probed.
  if (live === undefined) {
    let probed
    try {
      probed = await ctx.sessionPersistence.open(id, 'write', { signal })
    } catch (error) {
      if (error?.name === 'SessionAlreadyOwnedError') {
        return { ok: false, id, reason: '会话正被其他进程写入（可能正在运行），请先结束它' }
      }
      return { ok: false, id, reason: `无法确认会话状态，已放弃删除：${error?.message ?? String(error)}` }
    }
    await probed.close()
  }

  const home = homeOf(artifactPath)
  const freed = await sizeOf(sessionDir)
  const cache = home === undefined ? undefined : await readCache(home, id)
  const titleValue = rowValue(cache, 'title')
  let pruned = []
  let disposed = false

  if (!dryRun) {
    // Take the Session out of the runtime before its files go: `session.list` unions persisted
    // rows with attached Sessions, so a live entry keeps the row alive after the files are gone
    // and, with its Workspace membership pruned, resurfaces under Ungrouped until the Host
    // restarts. Detaching emits `session/disposed`, which is what makes the Session controller
    // broadcast `api-session/removed` and lets persistence close the write handle.
    // The Session detaches before its Agent: `agent/disposed` republishes `api-session/added`
    // while `ctx.sessions` still holds the id.
    disposed = detachLiveEntry(ctx, ctx.sessions, id)
    detachLiveEntry(ctx, ctx.agents, id)

    await rm(sessionDir, { recursive: true, force: true })
    await dropProjectionCache(ctx, id, home)
    if (home !== undefined) {
      // The panel list reads the workspace index, so deleting only the artifacts would leave a
      // row that no longer resolves. The live registry is authoritative and rewrites the file
      // from memory, so prune it first; the on-disk prune then covers a Host that is not running.
      // Both are best effort: an index failure must not roll back a deletion that already removed
      // the data.
      pruned = await pruneLiveRegistry(ctx, id).catch(() => [])
      pruned.push(...await pruneWorkspaceIndex(home, id).catch(() => []))
    }
    // Relay the removal only when the store did not already (fallback path, or a cold Session).
    // Emitting twice records two removals on the client.
    if (!disposed) ctx.emit('api-session/removed', id)
  }
  return {
    ok: true,
    id,
    title: typeof titleValue === 'string' ? titleValue : '',
    freedBytes: freed,
    pruned,
    disposed,
  }
}

/**
 * Accept one `reply` envelope the connection RPC expects.
 * @param rpcId - request correlation id.
 * @param result - `{ ok: true, value }` or `{ ok: false, error }`.
 * @returns the JSON response.
 */
function reply(rpcId, result) {
  const value = result.ok === false
    ? { ...result, error: { ...result.error, details: result.error.details ?? {} } }
    : result
  return Response.json({ type: 'server-response', rpcId, result: value })
}

/**
 * Serve one Web-panel deletion request: validate the envelope, resolve the session, delete it.
 * @param ctx - plugin context.
 * @param message - parsed request envelope.
 * @returns an RPC result envelope.
 */
async function deleteRequest(ctx, message) {
  const payload = message?.payload?.payload
  const rawId = payload !== null && typeof payload === 'object' ? payload.sessionId : undefined
  if (typeof rawId !== 'string' || rawId.trim() === '') {
    return { ok: false, error: { code: 'dsh-session-clean/bad-request', message: '缺少 sessionId' } }
  }
  const normalized = normalizeId(rawId)
  if (normalized === undefined) {
    return { ok: false, error: { code: 'dsh-session-clean/bad-request', message: `看不出 session id：${rawId}` } }
  }
  const snapshots = await ctx.sessionPersistence.list()
  let snapshot
  for (const candidate of idCandidates(normalized)) {
    snapshot = snapshots.find(entry => entry.header.id === candidate)
    if (snapshot !== undefined) break
  }
  if (snapshot === undefined) {
    return { ok: false, error: { code: 'dsh-session-clean/not-found', message: '没有这个会话（可能已删除）' } }
  }
  const outcome = await deleteOne(ctx, snapshot, { currentId: undefined, signal: undefined, dryRun: false })
  if (!outcome.ok) {
    return { ok: false, error: { code: 'dsh-session-clean/refused', message: outcome.reason } }
  }
  return {
    ok: true,
    value: {
      id: outcome.id,
      title: outcome.title,
      freedBytes: outcome.freedBytes,
      // Whether the runtime entry was detached: the panel uses it only for diagnostics.
      disposed: outcome.disposed === true,
    },
  }
}

/**
 * Clear what a deletion can leave behind in the runtime and the index.
 *
 * Two leftovers matter, and a Host restart used to be the only cure:
 *  - a Session whose storage is gone but whose runtime entry is still attached (an older delete
 *    path kept it, so the row stayed in `session.list` and, without a Workspace, resurfaced under
 *    Ungrouped). The entry is detached here, exactly as the delete path does;
 *  - an index or projection-cache record pointing at a Session neither storage nor the runtime
 *    holds. Projection-cache records are bound to one log identity, so those can never be read.
 * Running this at startup (and on every plugin reload) keeps the index free of tombstones instead
 * of waiting for a manual `repair`.
 * @param ctx - plugin context carrying the session and workspace services.
 * @returns the ids pruned from the index and from the projection cache.
 */
async function sweepStaleIndex(ctx) {
  const registry = ctx.workspaceRegistry
  if (registry === undefined) return { index: [], caches: [] }
  const snapshots = await ctx.sessionPersistence.list()
  const stored = new Set(snapshots.map(snapshot => snapshot.header.id))
  let live = new Set((ctx.sessions?.list?.() ?? []).map(session => session.id))
  const candidates = new Set([
    ...(registry.list?.() ?? []).flatMap(workspace => workspace.sessionIds ?? []),
    ...(registry.pinnedSessionIds ?? []),
    ...(registry.archivedSessionIds ?? []),
  ])
  const home = snapshots.map(homeOfLocation).find(entry => entry !== undefined)
    ?? process.env.DSH_HOME
  const unkept = [...candidates].filter(id => !stored.has(id)).sort()
  const pruned = []
  for (const id of unkept) {
    // A resident entry is what keeps the row alive after its files are gone; drop it first so the
    // panel loses the row now, then prune the bookkeeping that would bring it back.
    if (live.has(id)) {
      detachLiveEntry(ctx, ctx.sessions, id)
      detachLiveEntry(ctx, ctx.agents, id)
    }
    const locations = await pruneLiveRegistry(ctx, id).catch(() => [])
    if (home !== undefined) locations.push(...await pruneWorkspaceIndex(home, id).catch(() => []))
    pruned.push({ id, locations })
  }
  // Detaching the resident leftovers changed the live set; the cache pass must see them as gone.
  live = new Set((ctx.sessions?.list?.() ?? []).map(session => session.id))
  const caches = []
  const table = ctx.get?.('sessionProjectionCache')?.table
  if (table !== undefined && typeof table.keys === 'function') {
    for (const key of [...table.keys()]) {
      if (stored.has(key) || live.has(key)) continue
      await dropProjectionCache(ctx, key, home)
      caches.push(key)
    }
  }
  return { index: pruned, caches }
}

/**
 * Register the session cleanup tool on `ctx.tools`.
 * @param ctx - registrant context carrying the tool registry and session services.
 * @param _config - this bundle declares no configuration.
 * @returns when the tool is registered.
 */
function apply(ctx, _config) {
  ctx.logger?.info?.(`session-clean: loaded revision ${REVISION}`)

  /* ---- Web panel RPC over the authenticated /api carrier ---- */

  const fetchRegistry = ctx.connection?.fetch
  if (typeof fetchRegistry?.register === 'function') {
    ctx.effect(() => fetchRegistry.register({
      path: RPC_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
        if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return new Response('content type must be application/json', { status: 415 })
        }
        // The panel sends one id; anything larger is hostile.
        const declared = Number(request.headers.get('content-length') ?? '0')
        if (Number.isFinite(declared) && declared > 8 * 1024) {
          return new Response('body too large', { status: 413 })
        }
        let message
        try {
          message = await request.json()
        } catch {
          return new Response('body is not JSON', { status: 400 })
        }
        const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid-request'
        const valid = message !== null && typeof message === 'object' && message.type === 'client-request'
          && typeof message.rpcId === 'string' && message.method === RPC_ENDPOINT
          && message.payload !== null && typeof message.payload === 'object'
          && message.payload.method === 'delete'
        if (!valid) {
          return reply(rpcId, { ok: false, error: { code: 'gateway/bad-request', message: 'Invalid session cleanup request.' } })
        }
        try {
          return reply(rpcId, await deleteRequest(ctx, message))
        } catch (error) {
          return reply(rpcId, {
            ok: false,
            error: { code: 'dsh-session-clean/failed', message: error instanceof Error ? error.message : String(error) },
          })
        }
      },
    }), 'dsh-session-clean: delete RPC')
  }


  // Startup hygiene: an interrupted or older deletion can leave a resident entry whose files are
  // gone, plus index and cache records that point at nothing. Sweep them shortly after the
  // Workspace registry finished bootstrapping instead of waiting for a manual `repair`.
  ctx.effect(() => {
    const timer = setTimeout(() => {
      void sweepStaleIndex(ctx).catch((error) => {
        ctx.logger?.warn?.(`session-clean: startup index sweep failed: ${String(error)}`)
      })
    }, STARTUP_SWEEP_DELAY_MS)
    return () => { clearTimeout(timer) }
  }, 'session-clean: startup index sweep')

  /**
   * Resolve one user reference against every stored session.
   * @param reference - raw pasted value.
   * @param snapshots - all stored session snapshots.
   * @returns the matching snapshot, or undefined with the normalized id for diagnostics.
   */
  function resolve(reference, snapshots) {
    const normalized = normalizeId(reference)
    if (normalized === undefined) return { normalized }
    for (const candidate of idCandidates(normalized)) {
      const snapshot = snapshots.find(entry => entry.header.id === candidate)
      if (snapshot !== undefined) return { normalized, snapshot }
    }
    return { normalized }
  }

  ctx.tools.register(defineTool({
    name: 'session_clean',
    description: '列出或删除本机 DSH 会话。delete 按 session id 精确删除该会话的存储目录、投影缓存与工作区索引引用（永久删除、不可恢复）；本进程仍活跃的会话会先停止其运行中的回合再删除，删完把它的行从面板移除（宿主仍持有的会话会停进归档集，默认视图不显示，Host 重启后自然消失）；正在执行的会话与被其他进程占用的会话会被拒绝。',
    parameters: {
      action: {
        type: 'string',
        description: 'list 列出会话；delete 删除 ids 中的会话；repair 清理索引里指向已不存在会话的残留条目。',
        enum: ['list', 'delete', 'repair'],
      },
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'delete 要删除的会话：可粘贴完整 id（session-…）、裸 UUID 或带 id 的会话链接，一次可传多个。',
      },
      query: {
        type: 'string',
        description: 'list 的过滤词，匹配标题、工作目录和 id。',
      },
      limit: {
        type: 'integer',
        description: `list 返回条数，默认 ${DEFAULT_LIST_LIMIT}，最多 ${MAX_LIST_LIMIT}。`,
      },
      dryRun: {
        type: 'boolean',
        description: 'delete 时只演练并报告将释放的空间；repair 时只报告不清理。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true, description: '实际执行的动作：list 或 delete。' },
          sessions: {
            type: 'array',
            required: true,
            description: 'list 结果的会话摘要，按创建时间倒序。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true, description: '会话 id。' },
                title: { type: 'string', required: true, description: '会话标题，空串表示尚未生成。' },
                cwd: { type: 'string', required: true, description: '会话的工作目录。' },
                createdAt: { type: 'string', required: true, description: '创建时间（ISO），未知为空串。' },
                lastPromptAt: { type: 'string', required: true, description: '最后一次提问时间（ISO），未知为空串。' },
                sizeBytes: { type: 'integer', required: true, description: '会话日志字节数。' },
                live: { type: 'boolean', required: true, description: '是否仍在本进程活跃。' },
              },
            },
          },
          deleted: {
            type: 'array',
            required: true,
            description: '已删除（或 dryRun 下将删除）的会话。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true, description: '会话 id。' },
                title: { type: 'string', required: true, description: '会话标题。' },
                freedBytes: { type: 'integer', required: true, description: '释放的字节数。' },
              },
            },
          },
          skipped: {
            type: 'array',
            required: true,
            description: '未删除的会话及原因。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true, description: '用户给出的引用或其归一化 id。' },
                reason: { type: 'string', required: true, description: '未删除的原因。' },
              },
            },
          },
          freedBytes: { type: 'integer', required: true, description: '本次释放（或演练释放）的总字节数。' },
          repaired: {
            type: 'array',
            description: 'repair 处理的残留索引条目。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true, description: '残留的会话 id。' },
                pruned: { type: 'array', required: true, items: { type: 'string' }, description: '已清理的位置。' },
              },
            },
          },
          dryRun: { type: 'boolean', required: true, description: 'true 表示本次只演练、没有真正删除。' },
        },
      },
      render: (_args, value) => {
        if (value.action === 'repair') {
          const rows = value.repaired ?? []
          if (rows.length === 0) return [{ type: 'text', text: '索引与存储一致，没有残留条目。' }]
          const head = value.dryRun
            ? `发现 ${rows.length} 条残留索引（演练，未清理）：`
            : `已清理 ${rows.length} 条残留索引：`
          return [{ type: 'text', text: `${head}\n${rows.map(row => `- ${row.id}${row.pruned.length === 0 ? '' : ` → ${row.pruned.join('、')}`}`).join('\n')}` }]
        }
        if (value.action === 'list') {
          if (value.sessions.length === 0) return [{ type: 'text', text: '没有匹配的会话。' }]
          const lines = value.sessions.map((entry) => {
            const title = entry.title === '' ? '（无标题）' : entry.title
            const when = entry.lastPromptAt || entry.createdAt
            const day = when === '' ? '未知时间' : when.slice(0, 16).replace('T', ' ')
            const flags = entry.live ? ' · 活跃' : ''
            return `- ${entry.id}｜${title}｜${day}｜${formatBytes(entry.sizeBytes)}${flags}\n  目录 ${entry.cwd}`
          })
          return [{ type: 'text', text: `共 ${value.sessions.length} 个会话（按创建时间倒序）：\n${lines.join('\n')}` }]
        }
        const verb = value.dryRun ? '将删除（演练，未真正删除）' : '已删除'
        const head = value.deleted.length === 0
          ? (value.dryRun ? '没有可删除的会话。' : '没有删除任何会话。')
          : `${value.deleted.length === 1 ? verb : `${verb} ${value.deleted.length} 个会话`}，共释放 ${formatBytes(value.freedBytes)}：\n${
            value.deleted.map(entry => `- ${entry.id}｜${entry.title === '' ? '（无标题）' : entry.title}｜${formatBytes(entry.freedBytes)}`).join('\n')}`
        const tail = value.skipped.length === 0
          ? ''
          : `\n未删除 ${value.skipped.length} 项：\n${value.skipped.map(entry => `- ${entry.id}：${entry.reason}`).join('\n')}`
        return [{ type: 'text', text: `${head}${tail}` }]
      },
    },
    presentCall: args => ({
      card: 'generic',
      title: args.action === 'delete' ? '清理会话' : '列出会话',
      kind: 'other',
      rawInput: {},
    }),
    async execute(args, exec) {
      const action = args.action === 'delete' || args.action === 'repair' ? args.action : 'list'
      const snapshots = await ctx.sessionPersistence.list({ signal: exec.signal })

      if (action === 'repair') {
        // A Host rewrites the index from memory, so a stale id can only be dropped through the
        // live registry; the on-disk prune covers a Host that is not running.
        // A Session this Host still holds has no files left but is not stale: the Host keeps
        // listing it until it restarts, so repair leaves its parked entry alone.
        const known = new Set([
          ...snapshots.map(snapshot => snapshot.header.id),
          ...(ctx.sessions?.list?.() ?? []).map(session => session.id),
        ])
        const registry = ctx.workspaceRegistry
        const candidates = new Set([
          ...(registry?.list?.() ?? []).flatMap(workspace => workspace.sessionIds ?? []),
          ...(registry?.pinnedSessionIds ?? []),
          ...(registry?.archivedSessionIds ?? []),
        ])
        const stale = [...candidates].filter(id => !known.has(id)).sort()
        // Derive the home from any live snapshot; a store with no sessions left falls back to
        // DSH_HOME so the on-disk prune still runs.
        const home = snapshots.map(homeOfLocation).find(entry => entry !== undefined)
          ?? process.env.DSH_HOME
        const repaired = []
        for (const id of stale) {
          if (args.dryRun === true) { repaired.push({ id, pruned: [] }); continue }
          const pruned = await pruneLiveRegistry(ctx, id).catch(() => [])
          if (home !== undefined) pruned.push(...await pruneWorkspaceIndex(home, id).catch(() => []))
          repaired.push({ id, pruned })
        }
        return {
          action: 'repair',
          sessions: [],
          deleted: [],
          skipped: [],
          freedBytes: 0,
          dryRun: args.dryRun === true,
          repaired,
        }
      }

      if (action === 'list') {
        const rawLimit = Number(args.limit)
        const limit = Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(Math.floor(rawLimit), MAX_LIST_LIMIT)
          : DEFAULT_LIST_LIMIT
        const needle = String(args.query ?? '').trim().toLowerCase()
        const rows = await Promise.all(snapshots.map(snapshot => describe(ctx, homeOfLocation(snapshot), snapshot)))
        const filtered = needle === ''
          ? rows
          : rows.filter(row => row.id.toLowerCase().includes(needle)
        || row.title.toLowerCase().includes(needle)
        || row.cwd.toLowerCase().includes(needle))
        filtered.sort((left, right) => (right.lastPromptAt || right.createdAt).localeCompare(left.lastPromptAt || left.createdAt))
        return {
          action: 'list',
          sessions: filtered.slice(0, limit),
          deleted: [],
          skipped: [],
          freedBytes: 0,
          dryRun: false,
        }
      }

      const rawIds = Array.isArray(args.ids) ? args.ids : (args.ids === undefined ? [] : [args.ids])
      if (rawIds.length === 0) throw new Error('delete 需要 ids：请粘贴要删除的 session id')

      const currentId = exec.agent?.sessionId
      const dryRun = args.dryRun === true
      const deleted = []
      const skipped = []
      let freedBytes = 0

      for (const raw of rawIds) {
        const { normalized, snapshot } = resolve(raw, snapshots)
        if (normalized === undefined) {
          skipped.push({ id: String(raw ?? ''), reason: '看不出 session id：请粘贴完整 id（session-…）' })
          continue
        }
        if (snapshot === undefined) {
          skipped.push({ id: normalized, reason: '没有这个会话（可能已删除，或 id 属于其他 profile）' })
          continue
        }
        const outcome = await deleteOne(ctx, snapshot, { currentId, signal: exec.signal, dryRun })
        if (!outcome.ok) {
          skipped.push({ id: outcome.id, reason: outcome.reason })
          continue
        }
        freedBytes += outcome.freedBytes
        deleted.push({ id: outcome.id, title: outcome.title, freedBytes: outcome.freedBytes })
      }

      return { action: 'delete', sessions: [], deleted, skipped, freedBytes, dryRun }
    },
  }))
}

/**
 * Walk up from a snapshot's artifact path to the harness home directory.
 * @param snapshot - one storage snapshot.
 * @returns the home directory, or undefined when the session has no artifact path.
 */
function homeOfLocation(snapshot) {
  const path = snapshot.location?.path
  return path === undefined ? undefined : homeOf(path)
}

export { apply, inject, name }
