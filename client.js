/**
 * Browser half of the session cleanup plugin: a "delete session" action in the sidebar session menu.
 *
 * Contributes through the structured context-menu registry instead of a rendered slot row, so the
 * host draws the entry with its own menu geometry, icon cell, and keyboard handling; only the
 * glyph is ours. Selecting it opens a confirmation dialog in `shell.overlay`. The Host performs the
 * deletion over the authenticated `/api` carrier, so the browser never touches session files.
 * @module @local/dsh-session-clean/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-clean',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'sessionClean'
    const RPC_ENDPOINT = 'dsh-session-clean/delete'
    /** Keyed glyph this plugin contributes for its own menu action. */
    const ICON_KEY = 'session-clean.delete'
    /** Menu order: inside the footer group, right after the archive row (600). */
    const MENU_ORDER = 650

    /** Dialog styles, mounted with the dialog it describes. */
    const DIALOG_CSS = `
      .sc-root{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}
      .sc-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur)}
      .sc-dialog{position:relative;z-index:1;box-sizing:border-box;display:flex;flex-direction:column;gap:20px;width:min(400px,100%);padding:24px;border:0;border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent)}
      .sc-dialog:focus{outline:none}
      .sc-title{margin:0;font-size:16px;line-height:24px;font-weight:500}
      .sc-body{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
      .sc-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
      .sc-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px}
      .sc-btn{box-sizing:border-box;height:32px;padding:0 16px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:18px;cursor:pointer}
      .sc-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
      .sc-btn:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
      .sc-btn:disabled{opacity:.5;cursor:default}
      .sc-btn.sc-danger{border-color:transparent;background:var(--dsw-alias-state-error-primary);color:#fff;font-weight:500}
      .sc-btn.sc-danger:hover:not(:disabled){opacity:.9}
    `

    /** Copy for the menu action and its confirmation dialog. */
    const DICT = {
      zh: {
        menuDelete: '删除会话',
        title: '删除会话？',
        body: '「{title}」将被永久删除：会话记录与本地缓存都会清掉，无法恢复。',
        bodyUntitled: '该会话将被永久删除：会话记录与本地缓存都会清掉，无法恢复。',
        cancel: '取消',
        confirm: '删除',
        deleting: '正在删除…',
        failed: '删除失败：',
      },
      en: {
        menuDelete: 'Delete session',
        title: 'Delete this session?',
        body: '“{title}” will be permanently deleted, including its stored log and local cache. This cannot be undone.',
        bodyUntitled: 'This session will be permanently deleted, including its stored log and local cache. This cannot be undone.',
        cancel: 'Cancel',
        confirm: 'Delete',
        deleting: 'Deleting…',
        failed: 'Delete failed: ',
      },
    }

    /**
     * One pending delete request shared by the menu action and the dialog.
     * The store lives inside `apply`, so a plugin reload replaces it instead of pinning stale state.
     * @returns the request store.
     */
    function createRequestStore() {
      let current = null
      const listeners = new Set()
      const publish = (next) => {
        current = next
        for (const listener of [...listeners]) {
          try {
            listener(current)
          } catch (error) {
            console.error('[session-clean] listener failed:', error)
          }
        }
      }
      return {
        get: () => current,
        open: request => publish(request),
        close: () => publish(null),
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    /**
     * Subscribe a component to the request store.
     * @param store - request store.
     * @returns the current request, or null.
     */
    function useRequest(store) {
      const [request, setRequest] = React.useState(store.get())
      React.useEffect(() => {
        setRequest(store.get())
        return store.subscribe(setRequest)
      }, [store])
      return request
    }

    /**
     * Trash glyph for the menu row. The host supplies the 16px cell and its colour, so the drawing
     * only needs the outline: `currentColor` keeps it in step with the neighbouring glyphs.
     * @returns the icon element.
     */
    function TrashIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true, focusable: false, fill: 'none',
      },
      h('path', {
        d: 'M3 4.5h10M6.3 4.5V3h3.4v1.5M4.5 4.5l.5 7.6h6l.5-7.6M6.7 6.6v3.7M9.3 6.6v3.7',
        stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round',
      }))
    }

    /**
     * Ask the Host to delete one session over the authenticated carrier.
     * @param ctx - client context carrying the connection.
     * @param sessionId - session to delete.
     * @returns the Host result.
     * @throws when the Host refuses or the carrier fails.
     */
    async function requestDelete(ctx, sessionId) {
      let result
      try {
        result = await ctx.connection.rpc.call('/api', RPC_ENDPOINT, { method: 'delete', payload: { sessionId } })
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error))
      }
      if (result === null || typeof result !== 'object' || result.ok !== true) {
        const message = result?.error?.message
        throw new Error(typeof message === 'string' && message !== '' ? message : 'Host 拒绝了删除请求')
      }
      return result.value
    }

    /**
     * Fall back to the empty "no session" state when the deleted Session is the one on screen.
     *
     * The Host's `api-session/removed` drops the sidebar row, but the conversation pane keeps the
     * selected Session until navigation clears it. `clearMain()` is the app's own cleanup path (the
     * one "archive current session" uses), so the deleted conversation does not stay on screen.
     * @param ctx - client context.
     * @param sessionId - deleted Session identity.
     */
    function leaveDeletedSession(ctx, sessionId) {
      try {
        const uiWorkspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
        if (uiWorkspace === undefined || uiWorkspace.mainReference?.sessionId !== sessionId) return
        uiWorkspace.clearMain?.()
      } catch (error) {
        console.warn('[session-clean] clearing the deleted Session view failed:', error)
      }
    }

    /**
     * Confirmation dialog for one pending request; settles the store when it closes.
     * @param props - client context, request store, and locale text.
     * @returns the overlay, or null while nothing is pending.
     */
    function DeleteDialog({ ctx, store, t }) {
      const request = useRequest(store)
      if (request === null) return null
      return h(DialogForm, { key: request.sessionId, ctx, request, store, t })
    }

    /**
     * One request's dialog: in-flight and error state die with it.
     * @param props - client context, the pending request, request store, and locale text.
     * @returns the dialog.
     */
    function DialogForm({ ctx, request, store, t }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const cancelRef = React.useRef(null)
      const title = request.displayTitle === '' ? '' : request.displayTitle

      const close = () => {
        if (busy) return
        store.close()
      }

      React.useEffect(() => {
        cancelRef.current?.focus()
      }, [])

      React.useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            if (!busy) store.close()
          }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => { window.removeEventListener('keydown', onKeyDown) }
      }, [busy, store])

      const confirm = () => {
        setBusy(true)
        setError(null)
        requestDelete(ctx, request.sessionId).then(async () => {
          store.close()
          leaveDeletedSession(ctx, request.sessionId)
          try {
            await ctx.sessions.refresh()
          } catch (cause) {
            console.warn('[session-clean] session list refresh failed:', cause)
          }
        }).catch((cause) => {
          setBusy(false)
          setError(cause instanceof Error ? cause.message : String(cause))
        })
      }

      return h('div', { className: 'sc-root' },
        h('style', null, DIALOG_CSS),
        h('div', { className: 'sc-mask', onClick: close, 'aria-hidden': true }),
        h('div', {
          className: 'sc-dialog',
          role: 'alertdialog',
          'aria-modal': 'true',
          'aria-labelledby': 'sc-dialog-title',
          'aria-describedby': 'sc-dialog-body',
          tabIndex: -1,
        },
        h('h2', { id: 'sc-dialog-title', className: 'sc-title' }, t('title')),
        h('p', { id: 'sc-dialog-body', className: 'sc-body' },
          title === '' ? t('bodyUntitled') : t('body', { title })),
        error !== null && h('p', { className: 'sc-error', role: 'alert' }, `${t('failed')}${error}`),
        h('div', { className: 'sc-footer' },
          h('button', {
            type: 'button', ref: cancelRef, className: 'sc-btn', disabled: busy, onClick: close,
          }, t('cancel')),
          h('button', {
            type: 'button', className: 'sc-btn sc-danger', disabled: busy, onClick: confirm,
          }, busy ? t('deleting') : t('confirm')))),
      )
    }

    return {
      inject: ['slots', 'locale', 'connection', 'sessions', 'contextMenus'],
      apply(ctx) {
        const store = createRequestStore()
        ctx.effect(() => ctx.locale.register(NS, DICT), 'session-clean: dictionaries')
        const t = ctx.locale.bind(NS)

        ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon',
          key: ICON_KEY,
        }, TrashIcon)), 'session-clean: menu glyph')

        ctx.effect(() => ctx.contextMenus.register({
          id: 'session-clean.delete',
          target: 'session',
          order: MENU_ORDER,
          resolve: target => [{
            id: 'delete',
            label: t('menuDelete'),
            icon: { key: ICON_KEY },
            // Destructive action: the host renders the row in its error tone.
            danger: true,
            // Footer group: the menu keeps this beside the archive row instead of among the
            // ordinary actions above the divider.
            afterContent: true,
            run: () => { store.open({ sessionId: target.sessionId, displayTitle: target.displayTitle }) },
          }],
        }), 'session-clean: menu action')

        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-clean-dialog',
        }, () => h(DeleteDialog, { ctx, store, t }))), 'session-clean: delete dialog')
      },
    }
  },
})
