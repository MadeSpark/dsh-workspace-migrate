/**
 * 工作区菜单上的「迁移工作区」和「设置新工作区」。
 * 菜单项本身不做文件操作；确认后才调用 Host。
 * @module @local/dsh-workspace-migrate/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-workspace-migrate',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    const PLUGIN = '@local/dsh-workspace-migrate'
    const NS = 'workspaceMigrate'
    const ROUTE = '/api/dsh-workspace-migrate.apply'
    const STYLE_ID = PLUGIN + '/styles.css'

    const zh = {
      'menu.move': '迁移工作区',
      'menu.retarget': '设置新工作区',
      'move.title': '迁移工作区',
      'move.desc': '把这个工作区文件夹移动到新路径，DSH 里的目录和已归入的会话记录会跟着走。文件夹里的内容不变。目标必须在同一块磁盘上，而且路径还不存在。',
      'retarget.title': '设置新工作区',
      'retarget.desc': '不移动、不复制、不删除当前文件夹里的任何文件。只把 DSH 登记的工作区目录改成另一个文件夹，并把已归入此工作区的会话记录改到新目录。之后这些会话在新文件夹里工作，旧文件夹原样留下。',
      'field.current': '当前目录',
      'field.next': '新目录',
      'field.placeholder': '绝对路径，例如 D:\\Work\\项目',
      'browse': '浏览…',
      'cancel': '取消',
      'close': '关闭',
      'confirm.move': '移动文件夹',
      'confirm.retarget': '只改登记目录',
      'pending': '正在处理…',
      'done.move': '已把工作区移动到 {path}',
      'done.retarget': '已把工作区目录改为 {path}',
      'error.generic': '操作失败：{message}',
    }
    const en = {
      'menu.move': 'Move workspace',
      'menu.retarget': 'Point workspace at another folder',
      'move.title': 'Move workspace',
      'move.desc': 'Move this workspace folder to a new path. DSH updates the registered directory and the sessions that belong to it. The folder contents stay as they are. The destination must be on the same drive and must not already exist.',
      'retarget.title': 'Point workspace at another folder',
      'retarget.desc': 'No file in the current folder is moved, copied, or deleted. Only the directory DSH has registered for this workspace changes, and sessions already filed under it are retargeted. Later turns use the new folder; the old folder is left in place.',
      'field.current': 'Current directory',
      'field.next': 'New directory',
      'field.placeholder': 'Absolute path, for example D:\\Work\\project',
      'browse': 'Browse…',
      'cancel': 'Cancel',
      'close': 'Close',
      'confirm.move': 'Move folder',
      'confirm.retarget': 'Change registered directory',
      'pending': 'Working…',
      'done.move': 'Moved the workspace to {path}',
      'done.retarget': 'Workspace directory is now {path}',
      'error.generic': 'Failed: {message}',
    }

    const flow = {
      current: null,
      listeners: new Set(),
    }

    function publish(next) {
      flow.current = next
      for (const listener of flow.listeners) listener()
    }

    function useFlow() {
      return React.useSyncExternalStore(
        (listener) => {
          flow.listeners.add(listener)
          return () => flow.listeners.delete(listener)
        },
        () => flow.current,
        () => flow.current,
      )
    }

    function routePath(relative) {
      try {
        const url = new URL(relative, document.baseURI)
        return url.pathname + url.search
      } catch {
        return relative
      }
    }

    async function callHost(body) {
      const response = await fetch(routePath(ROUTE), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error('HTTP ' + String(response.status))
      }
      if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
        const message = payload && payload.error && payload.error.message
        throw new Error(message || ('HTTP ' + String(response.status)))
      }
      return payload.value
    }

    function IconMove() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M3 8h10M9.5 4.5 13 8l-3.5 3.5',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
    }

    function IconRetarget() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M3 4.5h4.5A3.5 3.5 0 0 1 11 8v0a3.5 3.5 0 0 1-3.5 3.5H3',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M10 6.5 12.5 4 10 1.5',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
    }

    function basename(value) {
      const parts = String(value).split(/[\\/]/)
      return parts[parts.length - 1] || value
    }

    function joinPath(parent, name) {
      const base = String(parent).replace(/[\\/]+$/, '')
      const sep = base.includes('\\') || /^[A-Za-z]:/.test(base) ? '\\' : '/'
      return base + sep + name
    }

    function MigrateDialog({ pickDirectory, t }) {
      const request = useFlow()
      const [draft, setDraft] = React.useState('')
      const [phase, setPhase] = React.useState('edit')
      const [error, setError] = React.useState(null)
      const [toast, setToast] = React.useState(null)
      const requestKey = request === null ? '' : request.workspaceId + ':' + request.mode

      React.useEffect(() => {
        if (request === null) return undefined
        setDraft(request.mode === 'move' ? '' : '')
        setPhase('edit')
        setError(null)
        return undefined
      }, [requestKey])

      if (request === null) {
        return toast === null ? null : h(primitives.Toast, {
          text: toast,
          onDone: () => setToast(null),
        })
      }

      const close = () => {
        if (phase === 'busy') return
        publish(null)
      }
      const browse = () => {
        setError(null)
        Promise.resolve(pickDirectory()).then((picked) => {
          if (typeof picked !== 'string' || picked.length === 0) return
          if (request.mode === 'move') setDraft(joinPath(picked, basename(request.path)))
          else setDraft(picked)
        }).catch((reason) => {
          setError(reason instanceof Error ? reason.message : String(reason))
        })
      }
      const confirm = () => {
        const destination = draft.trim()
        if (destination.length === 0) {
          setError(t('field.next'))
          return
        }
        setPhase('busy')
        setError(null)
        callHost({
          workspaceId: request.workspaceId,
          mode: request.mode,
          destination,
        }).then((result) => {
          setToast(t(request.mode === 'move' ? 'done.move' : 'done.retarget', { path: result.to || destination }))
          publish(null)
        }).catch((reason) => {
          setPhase('edit')
          setError(t('error.generic', { message: reason instanceof Error ? reason.message : String(reason) }))
        })
      }

      return h(React.Fragment, null,
        h(primitives.Modal, {
          open: true,
          onClose: close,
          closeLabel: t('close'),
          title: t(request.mode === 'move' ? 'move.title' : 'retarget.title'),
          description: t(request.mode === 'move' ? 'move.desc' : 'retarget.desc'),
          footer: h(React.Fragment, null,
            h(primitives.Button, { variant: 'outline', disabled: phase === 'busy', onClick: close }, t('cancel')),
            h(primitives.Button, {
              variant: 'primary',
              disabled: phase === 'busy',
              onClick: confirm,
            }, phase === 'busy' ? t('pending') : t(request.mode === 'move' ? 'confirm.move' : 'confirm.retarget')),
          ),
        },
          h('label', { className: 'dsh-workspace-migrate__label' }, t('field.current')),
          h('div', { className: 'dsh-workspace-migrate__current', title: request.path }, request.path),
          h('label', { className: 'dsh-workspace-migrate__label', htmlFor: 'dsh-workspace-migrate-path' }, t('field.next')),
          h('div', { className: 'dsh-workspace-migrate__row' },
            h('input', {
              id: 'dsh-workspace-migrate-path',
              className: 'dsh-workspace-migrate__input',
              value: draft,
              placeholder: t('field.placeholder'),
              disabled: phase === 'busy',
              'data-modal-autofocus': true,
              onChange: (event) => {
                setDraft(event.target.value)
                setError(null)
              },
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  confirm()
                }
              },
            }),
            h(primitives.Button, { variant: 'outline', disabled: phase === 'busy', onClick: browse }, t('browse')),
          ),
          error === null ? null : h('div', { className: 'dsh-workspace-migrate__error', role: 'alert' }, error),
        ),
        toast === null ? null : h(primitives.Toast, { text: toast, onDone: () => setToast(null) }),
      )
    }

    const CSS = [
      '.dsh-workspace-migrate__label{display:block;margin:10px 0 4px;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.dsh-workspace-migrate__current{font-family:var(--dsw-font-family-mono,ui-monospace,monospace);font-size:12px;word-break:break-all;color:var(--dsw-alias-label-primary)}',
      '.dsh-workspace-migrate__row{display:flex;gap:8px;align-items:center}',
      '.dsh-workspace-migrate__input{flex:1;min-width:0;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit}',
      '.dsh-workspace-migrate__error{margin-top:8px;color:var(--dsw-alias-state-error-primary,#d33);font-size:12px;word-break:break-word}',
    ].join('')

    const inject = ['slots', 'locale', 'contextMenus', 'uiWorkspace']

    function apply(ctx) {
      ctx.effect(() => {
        const tag = document.createElement('style')
        tag.dataset.plugin = PLUGIN
        tag.dataset.pluginCss = STYLE_ID
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => tag.remove()
      }, PLUGIN + ': styles')
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), PLUGIN + ': dictionaries')

      const t = () => ctx.locale.bind(NS)
      const open = (mode) => (target) => {
        publish({
          mode,
          workspaceId: target.workspaceId,
          path: target.path,
          displayTitle: target.displayTitle,
        })
      }

      ctx.slots.inject('contextMenu.icon', function* () {
        yield ctx.slots.register({ name: 'contextMenu.icon', key: 'workspace-migrate.move' }, IconMove)
        yield ctx.slots.register({ name: 'contextMenu.icon', key: 'workspace-migrate.retarget' }, IconRetarget)
      })
      ctx.effect(() => ctx.contextMenus.register({
        id: 'workspace-migrate.move',
        target: 'workspace',
        order: 240,
        resolve: (target) => [{
          id: 'move',
          label: t()('menu.move'),
          icon: { key: 'workspace-migrate.move' },
          run: () => open('move')(target),
        }],
      }), PLUGIN + ': move menu')
      ctx.effect(() => ctx.contextMenus.register({
        id: 'workspace-migrate.retarget',
        target: 'workspace',
        order: 260,
        resolve: (target) => [{
          id: 'retarget',
          label: t()('menu.retarget'),
          icon: { key: 'workspace-migrate.retarget' },
          run: () => open('retarget')(target),
        }],
      }), PLUGIN + ': retarget menu')
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'workspace-migrate',
        locale: NS,
        inject: () => ({ pickDirectory: () => ctx.uiWorkspace.pickDirectory() }),
      }, MigrateDialog))
    }

    return { name: PLUGIN, inject, apply }
  },
})
