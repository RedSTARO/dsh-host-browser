import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { apply, inject } from '../index.js'

test('a failed mount or unload releases only the owning relay, including its sweep timer', async t => {
  const timers = new Set(), routes = new Map()
  t.mock.method(globalThis, 'setInterval', () => {
    const timer = { unref: () => timer }
    timers.add(timer)
    return timer
  })
  t.mock.method(globalThis, 'clearInterval', timer => timers.delete(timer))
  function mount() {
    let stop
    apply({
      effect(start) { stop = start() },
      connection: { fetch: { register(route) {
        if (routes.has(route.path)) throw Error('already registered')
        routes.set(route.path, route)
        return async () => routes.delete(route.path)
      } } },
    })
    return stop
  }
  assert.deepEqual(inject, ['connection'])
  const stop = mount()
  const route = routes.get('/api/local-host-browser')
  assert.deepEqual(route.methods, ['POST'])
  assert.throws(mount, /already registered/)
  assert.equal(timers.size, 1)
  assert.equal(routes.get(route.path), route)
  await stop()
  assert.equal(timers.size, 0)
  assert.equal(routes.size, 0)
  const again = mount()
  const request = new Request('http://localhost/api/local-host-browser')
  assert.equal((await route.fetch(request)).status, 503)
  assert.equal((await routes.get(route.path).fetch(request)).status, 400)
  await again()
  assert.equal(timers.size, 0)
})

test('the standalone Client owns only its tab, closes by occurrence and cleans up the registry', async () => {
  const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')
  const { name } = JSON.parse(await read('package.json'))
  const window = new EventTarget(), effects = [], tabs = new Map(), slots = new Map()
  const requests = []
  let module, locale, unmount, submit, address
  const fetch = (path, options) => {
    requests.push({ path, options })
    return new Promise(() => {})
  }
  window.__ModuleLoader__ = { load(value) { module = value } }
  runInNewContext(await read('client.js'), { window, crypto, TextDecoder, TextEncoder, URL, AbortController, fetch }, { timeout: 1000 })
  assert.equal(module.id, name)
  const client = module.factory(id => {
    assert.equal(id, 'react')
    return {
      createElement(type, props) {
        if (type === 'input') props.ref.current = { blur() {} }
        if (type === 'form') submit = props.onSubmit
      },
      useRef: current => ({ current }),
      useState(initial) {
        const value = address ?? (typeof initial === 'function' ? initial() : initial)
        address = undefined
        return [value, () => {}]
      },
      useEffect(setup) { const off = setup(); if (off) unmount.push(off) },
    }
  })
  assert.deepEqual([...client.inject].sort(), ['locale', 'sidebarRightTabs', 'slots'])
  const effect = start => effects.push(start())
  client.apply({
    effect,
    locale: { register(ns) { locale = ns; return () => { locale = undefined } }, bind: () => key => key },
    sidebarRightTabs: { register(def) { tabs.set(def.id, def); return () => tabs.delete(def.id) } },
    slots: {
      inject(_, start) { effect(start) },
      register(options, body) {
        assert.equal(options.key, name)
        assert.equal(options.locale, locale)
        slots.set(options.name, body)
        return () => slots.delete(options.name)
      },
    },
  })
  assert.equal(tabs.get(name).kind, 'local-host-browser')
  assert.equal(tabs.get(name).keepMounted, true)
  assert.equal(tabs.get(name).multiple, true)
  assert.deepEqual([...slots.keys()], ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'])
  function panel() {
    const close = new AbortController()
    unmount = []
    address = 'https://example.test/'
    slots.get('sidebar.right.pane.tab')({ t: key => key, useTabInfo: () => ({ tab: { signal: close.signal } }) })
    const cleanup = unmount, navigate = submit
    return { close, visit: () => navigate({ preventDefault() {} }), dispose: () => cleanup.forEach(off => off()) }
  }
  const messages = () => getEventListeners(window, 'message').length
  const a = panel(), b = panel()
  assert.equal(messages(), 2)
  a.visit(); b.visit()
  assert.equal(requests.length, 2)
  for (const { path, options } of requests) {
    assert.equal(path, '/api/local-host-browser')
    assert.equal(options.mode, 'same-origin')
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.redirect, 'error')
  }
  assert.notEqual(JSON.parse(requests[0].options.body).tab, JSON.parse(requests[1].options.body).tab)
  a.close.abort()
  a.visit()
  assert.equal(requests.length, 2)
  assert.equal(requests[0].options.signal.aborted, true)
  assert.equal(requests[1].options.signal.aborted, false)
  assert.equal(messages(), 1)
  a.dispose(); b.dispose()
  assert.equal(requests[1].options.signal.aborted, true)
  assert.equal(messages(), 0)
  assert.equal(getEventListeners(b.close.signal, 'abort').length, 0)
  for (const off of effects.reverse()) off()
  assert.equal(tabs.size, 0)
  assert.equal(slots.size, 0)
  assert.equal(locale, undefined)
})

// Test-only: execute the installed sidebar and renderer registrations, without
// a UI, saved tab state, web server, profile, network adapter or real sessions.
test('DSH Connection, SlotRegistry and the official sidebar mount and release both halves',
  { skip: !process.env.DSH_INSTALL_DIR }, async t => {
    const require = createRequire(`${process.env.DSH_INSTALL_DIR}/package.json`)
    const cordis = require('@deepseek-ai/cordis')
    const host = new cordis.Context(), ui = new cordis.Context()
    t.after(() => host.fiber.dispose())
    t.after(() => ui.fiber.dispose())
    await host.plugin(require('@deepseek-ai/dsh-client-connection'))
    const relay = host.plugin({ apply, inject })
    await relay
    const handler = host.connection.createSharedFetchHandler('/api')
    const post = peer => handler.fetch(new Request('http://localhost/api/local-host-browser', { method: 'POST' }), peer)
    assert.equal((await post({ principal: { kind: 'guest' } })).status, 403)
    assert.equal((await post(host.connection.browserPeer)).status, 400) // Empty input must not leave the process.
    await relay.dispose()
    assert.equal((await post(host.connection.browserPeer)).status, 404)

    const noop = () => {}
    const snapshot = value => ({ getSnapshot: () => value, set(next) { value = next }, subscribe: () => noop })
    const modules = {
      '@deepseek-ai/cordis': cordis, zod: require('zod'),
      react: { Component: class {}, createContext: () => ({}), memo: fn => fn, forwardRef: fn => fn },
      '@deepseek-ai/dsh-client-store': { createSnapshotStore: snapshot, defineStore: () => ({}), notifySubscribers: noop },
    }
    async function load(path) {
      let entry
      const window = { __ModuleLoader__: { load(value) { entry = value } } }
      runInNewContext(await readFile(path, 'utf8'), { window, queueMicrotask, AbortController, TextDecoder, TextEncoder }, { timeout: 1000 })
      return entry.factory(id => modules[id] ?? {})
    }
    const slots = '@deepseek-ai/dsh-client-ui-slots/client'
    modules[slots] = await load(require.resolve(slots))
    const { SlotRegistry } = await load(require.resolve('@deepseek-ai/dsh-client-ui-renderer/client'))
    await ui.plugin(SlotRegistry)
    ui.slots.register({ name: 'root', children: { rightbar: { kind: 'single', scope: 'root' } } }, () => null)
    const services = {
      locale: { register: () => noop, bind: () => key => key }, contextMenus: { register: () => noop },
      layout: { panelInfo: snapshot({ activePanelId: null }), closeRightbar: noop },
      uiSession: { adapter: { current: snapshot({}) } }, shortcuts: { register: () => noop },
      resources: {}, sessions: {}, uiResponsive: {},
    }
    for (const [name, value] of Object.entries(services)) ui.reflect.provide(name, value)
    await ui.plugin(await load(require.resolve('@deepseek-ai/dsh-client-ui-sidebar-right/client')))
    const browser = ui.plugin(await load(new URL('../client.js', import.meta.url)))
    await browser
    const kinds = () => Array.from(ui.sidebarRightTabs.entries(), entry => entry.kind)
    assert.deepEqual(kinds(), ['guide', 'local-host-browser'])
    for (const name of ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']) {
      assert.equal(typeof ui.slots.spec(name).inject.hooks.tabInfo, 'function')
      assert.ok(ui.slots.entriesOfSlot(name).some(entry => entry.options.key === '@local/dsh-host-browser'))
    }
    await browser.dispose()
    assert.deepEqual(kinds(), ['guide'])
    assert.equal(ui.slots.entriesOfSlot('sidebar.right.pane.tab').length, 1)
  })
