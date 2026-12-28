// @vitest-environment happy-dom
// UI tests for the gunk extension: item browser, App/Doc/Data/History tabs, share mode toggle, and watch toggle.
import { afterEach, describe, expect, it } from 'vitest'
import { mountUi, testDaemon, type TestDaemon, type TestWindow } from 'superego/testing'
import { gunkExtension } from './daemon.ts'
import { Draft } from './draft.ts'
import ui from './ui.tsx'
import { KEY, PANE, REFS_VALUE, type GunkItemMeta, type GunkOpenView, type GunkThreadState } from './shared.ts'
import type { WebSocketLike } from './watch.ts'

let daemon: TestDaemon | undefined
let window: TestWindow | undefined

afterEach(async () => {
  await window?.unmount()
  await daemon?.close()
  window = daemon = undefined
})

class StubSocket implements WebSocketLike {
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor() {
    queueMicrotask(() => this.onopen?.({}))
  }
  close(code = 1000, reason = '') {
    this.onclose?.({ code, reason })
  }
}

function makeFakeFetch(app = true, role: 'read' | 'write' = 'write'): typeof fetch {
  const meta: GunkItemMeta = {
    id: '01UIITEM000000000000000001',
    slug: 'triage',
    title: 'Triage Board',
    tags: ['ops'],
    linkAccess: 'none',
    viewToken: null,
    editToken: null,
    accessVersion: 1,
    pinned: false,
    expiresAt: null,
    textRev: 3,
    dataRev: 5,
    hasIndexHtml: app,
    fileCount: 1,
    totalBytes: 42,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }

  let markdown = '# Triage Notes\n\nAll systems **nominal**.'
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (new Headers(init?.headers).get('authorization') !== 'Bearer gk_ui_token') {
      return Response.json({ error: { code: 'unauthorized', message: 'bad token' } }, { status: 401 })
    }
    if (method === 'GET' && url.pathname === '/api/items') {
      return Response.json({ items: [meta], cursor: null })
    }
    if (method === 'GET' && url.pathname === `/api/items/${meta.id}`) {
      return Response.json({
        item: meta,
        body: markdown,
        data: { submitted: false, count: 3 },
        files: [{ path: 'index.html', contentType: 'text/html', size: 42, etag: '"e1"', updatedAt: meta.updatedAt }],
      })
    }
    if (method === 'PUT' && url.pathname === `/api/items/${meta.id}/text`) {
      if (new Headers(init?.headers).get('if-match') !== `"t${meta.textRev}"`) {
        return Response.json({ error: { code: 'conflict', message: 'stale' } }, { status: 409 })
      }
      markdown = String(init?.body)
      return Response.json({ textRev: ++meta.textRev })
    }
    if (method === 'POST' && url.pathname === `/api/items/${meta.id}/open`) {
      return Response.json({
        url: `https://gunk.work/c/cap_v${meta.accessVersion}/`,
        expiresAt: '2026-01-01T01:00:00Z',
        role,
      })
    }
    if (method === 'GET' && url.pathname === `/api/items/${meta.id}/history`) {
      return Response.json([
        { id: 7, createdAt: '2026-01-01T00:00:00Z', textRev: 2, dataRev: 4, actor: 'owner', preview: 'Earlier snapshot' },
      ])
    }
    if (method === 'POST' && url.pathname === `/api/items/${meta.id}/share`) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { linkAccess?: GunkItemMeta['linkAccess'] }
      if (body.linkAccess) {
        meta.linkAccess = body.linkAccess
        meta.accessVersion += 1
        meta.viewToken = body.linkAccess === 'none' ? null : `${meta.id}.v${meta.accessVersion}`
        meta.editToken = body.linkAccess === 'write' ? `${meta.id}.e${meta.accessVersion}` : null
      }
      return Response.json({
        item: meta,
        viewUrl: meta.viewToken ? `https://gunk.work/s/${meta.viewToken}/` : null,
        editUrl: meta.editToken ? `https://gunk.work/s/${meta.editToken}/` : null,
      })
    }
    return Response.json({ error: { code: 'not_found', message: 'not found' } }, { status: 404 })
  }
}

describe('gunk UI pane', () => {
  it('browses items, opens one, switches App/Doc/Data/History tabs, and toggles sharing and watching', async () => {
    daemon = await testDaemon({
      extensions: [gunkExtension({ fetch: makeFakeFetch(), wsFactory: () => new StubSocket() })],
    })
    await daemon.dispatch('settings.set', { key: KEY.url, value: 'https://gunk.work' })
    await daemon.setSecret(KEY.token, 'gk_ui_token')

    const thread = await daemon.thread()
    window = await mountUi({ machines: [daemon], extensions: [ui], select: { thread: thread.id } })

    // Open with no item -> browser list
    const pane = await window.render({ pane: { kind: PANE }, thread: thread.id })
    await window.until(() => pane.text().includes('Triage Board'), 'browser listed item')
    await pane.click('Triage Board')

    // App tab iframe
    await window.until(() => Boolean(pane.find('iframe.gunk-pane__frame')), 'iframe rendered')
    const iframe = pane.find('iframe.gunk-pane__frame') as HTMLIFrameElement
    expect(iframe.src).toBe('https://gunk.work/c/cap_v1/')

    await pane.click('Doc')
    await window.until(() => pane.text().includes('Triage Notes'), 'doc rendered')
    expect(pane.find('[role="textbox"][contenteditable="true"][data-language="markdown"]')).toBeTruthy()

    const line = pane.find('.cm-line:last-child')!
    line.textContent = 'Edited in the pane'
    await window.until(() => pane.text().includes('textRev 4'), 'autosaved the edit')
    const saved = await daemon.call<GunkOpenView>('gunk.open', { target: '01UIITEM000000000000000001', thread: thread.id })
    expect(saved.state === 'ok' && saved.body).toContain('Edited in the pane')

    await pane.click('Data')
    await window.until(() => pane.text().includes('"count": 3'), 'data rendered')

    await pane.click('History')
    await window.until(() => pane.text().includes('Earlier snapshot'), 'history rendered')

    await pane.click('App')
    await pane.click('Watch')
    await window.until(() => pane.text().includes('Watching'), 'watch enabled')

    await pane.click('Write')
    await window.until(() => pane.text().includes('Copy edit link'), 'switched to write')
    const refreshed = pane.find('iframe.gunk-pane__frame') as HTMLIFrameElement
    expect(refreshed.src).toBe('https://gunk.work/c/cap_v2/')

    // Back to the browser: the item is now this thread's reference, to open or forget.
    await pane.click('All items')
    await window.until(() => pane.text().includes('In this thread'), 'thread references listed')
    expect(pane.text()).toMatch(/g_[a-z2-7]{8}/)
    await daemon.dispatch('gunk.clear', { thread: thread.id })
    await window.until(() => !pane.text().includes('In this thread'), 'linked items cleared')
    expect(pane.text()).toContain('Triage Board')
  })

  async function plainDoc(fetch = makeFakeFetch(false)) {
    daemon = await testDaemon({ extensions: [gunkExtension({ fetch })] })
    await daemon.dispatch('settings.set', { key: KEY.url, value: 'https://gunk.work' })
    await daemon.setSecret(KEY.token, 'gk_ui_token')
    const thread = (await daemon.thread()).id
    window = await mountUi({ machines: [daemon], extensions: [ui], select: { thread } })
    return { host: daemon, thread, app: window }
  }

  it('keeps a conflicting draft across tabs until explicitly discarded', async () => {
    const { host, thread, app } = await plainDoc()
    const opened = await host.call<GunkOpenView>('gunk.open', { target: '01UIITEM000000000000000001', thread })
    if (opened.state !== 'ok') throw new Error(opened.message)
    const item = opened.ref.alias
    const pane = await app.render({ pane: { kind: PANE, params: { ref: item } }, thread })
    await app.until(() => pane.text().includes('Triage Notes'), 'loaded revision 3')
    await host.dispatch('gunk.saveText', { item, thread, editKey: opened.editKey, ifRev: 3, body: 'Remote edit' })
    pane.find('.cm-line:last-child')!.textContent = 'Local edit'
    await app.until(() => pane.text().includes('changed elsewhere'), 'conflict shown')
    await pane.click('App')
    await app.until(() => Boolean(pane.find('iframe')), 'app opened')
    await pane.click('Doc')
    await app.until(() => pane.text().includes('Local edit'), 'draft retained')
    await pane.unmount()
    const reopened = await app.render({ pane: { kind: PANE, params: { ref: item } }, thread })
    await app.until(() => reopened.text().includes('Local edit'), 'conflict survives pane close')
    expect(reopened.text()).toContain('changed elsewhere')
    await reopened.click('Discard edits and reload')
    await app.until(() => reopened.text().includes('Remote edit'), 'fresh copy loaded')
  })

  it('reattaches to a pending save, retains an offline draft and releases it after retry', async () => {
    const serve = makeFakeFetch(false)
    let fail!: () => void
    const pending = new Promise<void>((resolve) => { fail = resolve })
    let puts = 0
    const { thread, app } = await plainDoc(async (input, init) => {
      if (init?.method === 'PUT' && ++puts === 1) {
        await pending
        throw new Error('offline')
      }
      return serve(input, init)
    })
    const open = () => app.render({ pane: { kind: PANE, params: { item: '01UIITEM000000000000000001' } }, thread })
    const first = await open()
    await app.until(() => first.text().includes('Triage Notes'), 'doc loaded')
    first.find('.cm-line:last-child')!.textContent = 'Unsynced edit'
    await app.until(() => puts === 1, 'save pending')
    await first.unmount()
    const second = await open()
    await app.until(() => second.text().includes('Unsynced edit'), 'pending edits visible')
    expect(second.text()).toContain('Saving…')
    fail()
    await app.until(() => second.text().includes('Retry save'), 'failure reaches reopened pane')
    await second.unmount()
    const third = await open()
    await app.until(() => third.text().includes('Unsynced edit'), 'offline draft retained')
    expect(puts).toBe(1)
    await third.click('Retry save')
    await app.until(() => third.text().includes('textRev 4'), 'retry saved')
    expect(puts).toBe(2)
  })

  it('opens plain documents in the editor by default and respects read-only access', async () => {
    const { thread, app } = await plainDoc(makeFakeFetch(false, 'read'))
    const pane = await app.render({ pane: { kind: PANE, params: { item: '01UIITEM000000000000000001' } }, thread })
    await app.until(() => pane.text().includes('Triage Notes'), 'plain doc opened')
    expect(pane.find('[role="textbox"][contenteditable="false"]')).toBeTruthy()
    await pane.click('Data')
    await app.until(() => pane.text().includes('"count": 3'), 'explicit tab kept')
  })

  it('serializes saves, keeps edits through refresh and conflict, and ignores stale echoes', async () => {
    const writes: [string, number][] = []
    const update = () => {}
    const draft = Draft.open('serialization', 'initial', 2, update)
    const write = async (body: string, rev: number) => {
      writes.push([body, rev])
      if (rev === 3) throw new Error('conflict')
      return rev + 1
    }
    draft.change('first', write)
    const saving = draft.save(write)
    draft.change('second', write)
    draft.refresh('elsewhere', 4)
    await saving
    expect(writes).toEqual([['first', 2], ['second', 3]])
    expect(draft.error).toBe('conflict')
    draft.refresh('elsewhere', 4)
    expect(draft.value).toBe('second')
    expect(draft.rev).toBe(3)
    draft.change('first', write)
    await draft.save(write)
    draft.refresh('initial', 2)
    expect(draft.value).toBe('first')
    draft.refresh('elsewhere', 4)
    expect(draft.value).toBe('elsewhere')
    draft.close(update, write)
    const fresh = Draft.open('serialization', 'new session', 1, update)
    expect(fresh.value).toBe('new session')
    fresh.close(update, write)
  })

  it('shows why a reference can’t open, keeps it until forgotten, and offers references to @', async () => {
    daemon = await testDaemon({
      extensions: [gunkExtension({ fetch: makeFakeFetch(), wsFactory: () => new StubSocket() })],
    })
    await daemon.dispatch('settings.set', { key: KEY.url, value: 'https://gunk.work' })
    await daemon.setSecret(KEY.token, 'gk_ui_token')
    const thread = await daemon.thread()
    const opened = await daemon.call<GunkOpenView>('gunk.open', { target: '01UIITEM000000000000000001', thread: thread.id })
    const alias = opened.ref!.alias

    window = await mountUi({ machines: [daemon], extensions: [ui], select: { thread: thread.id } })
    const source = window.registry.mentions.find((m) => m.kind === 'gunk')!
    const machine = window.machines[0]!.entry
    const offered = await source.list!({ machine, cwd: thread.cwd, thread: thread.id } as never, { signal: new AbortController().signal } as never)
    expect(offered.map((o) => o.id)).toEqual([alias])

    // The server now says it's gone (or this token can't see it): the pane says so, and makes nothing new.
    await daemon.setSecret(KEY.token, 'gk_nobody')
    const pane = await window.render({ pane: { kind: PANE, params: { ref: alias } }, thread: thread.id })
    await window.until(() => pane.text().includes('No access'), 'denied state')
    expect(pane.text()).toContain('Triage Board')
    await pane.click('Forget')
    const refs = await daemon.watch<GunkThreadState | null>(REFS_VALUE, { scope: thread.id })
    await refs.until((v) => v !== null && v.refs.length === 0, 'reference forgotten')
    await refs.stop()
  })
})
