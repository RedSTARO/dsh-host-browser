// Serialized into the inner srcdoc. Keep all dependencies inside this function.
export function bridge(initial, base, nonce) {
  const host = window.parent.parent
  const post = message => host.postMessage({ hb: nonce, ...message }, '*')
  const report = error => post({ kind: 'error', error: String(error?.message || error).slice(0, 240) })
  const define = (object, key, descriptor) => Object.defineProperty(object, key, {
    configurable: true, enumerable: true, ...descriptor,
  })
  let current = new URL(initial)
  const fixedBase = base && base !== initial ? new URL(base, initial).href : ''
  const baseURL = () => fixedBase || current.href
  const absolute = (value, from = baseURL()) => new URL(String(value), from).href
  const remote = url => /^https?:\/\//i.test(url)

  // The outer srcdoc is just a navigation guard. Only the panel answers requests.
  const pending = new Map()
  let serial = 0
  window.addEventListener('message', event => {
    const msg = event.data
    if (event.source !== host || msg?.hb !== nonce) return
    pending.get(msg.id)?.(msg)
  })
  function request(url, asset = '', method = 'GET', headers = {}, body = null, signal) {
    return new Promise((resolve, reject) => {
      if (!remote(url)) throw new TypeError('Unsupported URL scheme')
      if (signal?.aborted) throw signal.reason
      const id = ++serial
      const abort = () => finish(null, signal.reason)
      const timer = setTimeout(() => finish(null, new TypeError('Request timed out')), 90000)
      function finish(result, error) {
        pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (error || !result) reject(error)
        else if (result.error) reject(new TypeError(result.error))
        else resolve(result)
      }
      pending.set(id, finish)
      signal?.addEventListener('abort', abort, { once: true })
      try {
        post({ kind: 'request', id, url, method, headers, body, asset })
      } catch (error) { finish(null, error) }
    })
  }

  // Let Request serialize FormData (including its boundary), JSON strings, etc.
  const NativeRequest = window.Request
  window.Request = class Request extends NativeRequest {
    constructor(input, init) {
      super(input instanceof NativeRequest ? input : absolute(input), init)
    }
  }
  async function fetchPage(input, init) {
    const req = new window.Request(input, init)
    const body = req.body ? new Uint8Array(await req.arrayBuffer()) : null
    const result = await request(req.url, '', req.method, Object.fromEntries(req.headers), body, req.signal)
    const { status, type, bytes, url } = result
    const empty = req.method === 'HEAD' || [204, 205, 304].includes(status)
    const response = new Response(empty ? null : bytes, {
      status, headers: type ? { 'content-type': type } : {},
    })
    define(response, 'url', { value: url || req.url })
    define(response, 'redirected', { value: !!url && url !== req.url })
    return response
  }
  window.fetch = fetchPage

  // Libraries such as axios use both addEventListener and the onloadend property.
  class XHR extends EventTarget {
    constructor() {
      super()
      this.readyState = 0
      this.responseType = ''
      this.timeout = 0
      this.withCredentials = false
      this.upload = new EventTarget()
      for (const name of ['readystatechange', 'loadstart', 'progress', 'load', 'loadend', 'abort', 'timeout', 'error']) {
        this['on' + name] = null
      }
      this._reset()
    }
    _reset() {
      this.status = 0
      this.statusText = this.responseText = this.responseURL = ''
      this.response = this.responseXML = null
      this._responseHeaders = new Headers()
    }
    _emit(type, loaded = 0) {
      const event = type === 'readystatechange' ? new Event(type)
        : new ProgressEvent(type, { loaded, total: loaded, lengthComputable: !!loaded })
      this.dispatchEvent(event)
      try { this['on' + type]?.(event) } catch (error) { report(error) }
    }
    _state(value) {
      this.readyState = value
      this._emit('readystatechange')
    }
    open(method, url, async = true) {
      if (!async) throw new DOMException('Only asynchronous requests are supported', 'NotSupportedError')
      this._controller?.abort()
      this._controller = null
      this._reset()
      this._url = absolute(url)
      this._method = String(method).toUpperCase()
      this._headers = new Headers()
      this._state(1)
    }
    setRequestHeader(name, value) { this._headers.append(name, value) }
    getResponseHeader(name) { return this._responseHeaders.get(name) }
    getAllResponseHeaders() {
      return Array.from(this._responseHeaders, ([k, v]) => `${k}: ${v}\r\n`).join('')
    }
    overrideMimeType(type) { this._mime = type }
    abort() {
      if (this._controller) this._fail('abort')
      this.readyState = 0
    }
    _fail(type) {
      this._controller.abort()
      this._controller = null
      this._reset()
      this._state(4)
      this._emit(type)
      this._emit('loadend')
    }
    send(data = null) {
      if (this.readyState !== 1 || this._controller) throw new DOMException('Not opened', 'InvalidStateError')
      const controller = this._controller = new AbortController()
      const active = () => controller === this._controller
      const timer = this.timeout > 0 && setTimeout(() => {
        if (active()) this._fail('timeout')
      }, this.timeout)
      this._emit('loadstart')
      const method = this._method
      fetchPage(this._url, {
        method, headers: this._headers, signal: controller.signal,
        body: method === 'GET' || method === 'HEAD' ? null : data,
      }).then(async response => {
        if (!active()) return
        this.status = response.status
        this.statusText = response.statusText
        this.responseURL = response.url
        this._responseHeaders = response.headers
        this._state(2)
        const buffer = await response.arrayBuffer()
        if (!active()) return
        this._state(3)
        if (!active()) return
        const mime = this._mime || this.getResponseHeader('content-type') || ''
        if (this.responseType === 'arraybuffer') this.response = buffer
        else if (this.responseType === 'blob') this.response = new Blob([buffer], { type: mime })
        else {
          const text = new TextDecoder().decode(buffer)
          if (this.responseType === 'json') {
            try { this.response = JSON.parse(text) } catch { this.response = null }
          } else if (this.responseType === 'document') {
            this.response = this.responseXML = new DOMParser().parseFromString(text,
              mime.includes('html') ? 'text/html' : 'application/xml')
          } else this.response = this.responseText = text
        }
        this._emit('progress', buffer.byteLength)
        if (!active()) return
        this._controller = null
        this._state(4)
        this._emit('load', buffer.byteLength)
        this._emit('loadend', buffer.byteLength)
      }).catch(() => {
        if (active()) this._fail('error')
      }).finally(() => clearTimeout(timer))
    }
  }
  const states = { UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 }
  Object.assign(XHR, states)
  Object.assign(XHR.prototype, states)
  window.XMLHttpRequest = XHR

  // Opaque origins throw on native storage access. Never use the panel's storage
  // or pass document.cookie through to the network.
  function storage() {
    const values = new Map()
    const methods = {
      get length() { return values.size },
      key: i => [...values.keys()][i] ?? null,
      getItem: key => values.get(String(key)) ?? null,
      setItem(key, value) { values.set(String(key), String(value)) },
      removeItem(key) { values.delete(String(key)) },
      clear() { values.clear() },
    }
    return new Proxy(Object.create(methods), {
      get: (obj, key) => key in obj ? obj[key] : values.get(key),
      has: (obj, key) => key in obj || values.has(key),
      set(obj, key, value) { methods.setItem(key, value); return true },
      deleteProperty(obj, key) { values.delete(key); return true },
      ownKeys: () => [...values.keys()],
      getOwnPropertyDescriptor: (obj, key) => values.has(key)
        ? { configurable: true, enumerable: true, writable: true, value: values.get(key) } : undefined,
    })
  }
  define(window, 'localStorage', { value: storage() })
  define(window, 'sessionStorage', { value: storage() })
  // Opaque origins cannot rely on cross-tab channels or direct peer transport.
  for (const key of ['BroadcastChannel','RTCPeerConnection','webkitRTCPeerConnection','WebTransport']) {
    try { define(window, key, { value: undefined }) } catch {}
  }
  const cookies = new Map()
  define(document, 'cookie', {
    get: () => [...cookies].map(([k, v]) => k + '=' + v).join('; '),
    set(value) {
      const [pair, ...options] = String(value).split(';')
      const split = pair.indexOf('=')
      if (split <= 0) return
      const key = pair.slice(0, split).trim()
      if (options.some(opt => /^\s*max-age\s*=\s*(?:0|-)/i.test(opt)
        || (/^\s*expires=/i.test(opt) && Date.parse(opt.split('=')[1]) <= Date.now()))) cookies.delete(key)
      else cookies.set(key, pair.slice(split + 1).trim())
    },
  })

  // Use a virtual history instead of navigating the srcdoc or its ancestors.
  const entries = [{ url: current.href, state: null }]
  let index = 0
  function update(state, value, replace) {
    const url = value == null || value === '' ? current : new URL(value, baseURL())
    if (url.origin !== current.origin) throw new DOMException('Cross-origin history URL', 'SecurityError')
    const entry = { url: url.href, state: structuredClone(state) }
    if (replace) entries[index] = entry
    else entries.splice(++index, Infinity, entry)
    current = url
    post({ kind: 'route', url: entry.url, replace })
  }
  function changed(previous) {
    const newURL = current.href
    const state = entries[index].state
    setTimeout(() => {
      window.dispatchEvent(new PopStateEvent('popstate', { state }))
      if (previous.hash !== new URL(newURL).hash) {
        window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL: previous.href, newURL }))
      }
    }, 0)
  }
  function go(delta = 0) {
    const next = index + Math.trunc(Number(delta))
    if (next === index) return post({ kind: 'navigate', url: current.href })
    if (!entries[next]) return
    const previous = current
    index = next
    current = new URL(entries[index].url)
    post({ kind: 'route', url: current.href, replace: true })
    changed(previous)
  }
  define(history, 'state', { get: () => entries[index].state })
  define(history, 'length', { get: () => entries.length })
  Object.assign(history, {
    pushState: (state, title, url) => update(state, url, false),
    replaceState: (state, title, url) => update(state, url, true),
    go, back: () => go(-1), forward: () => go(1),
  })
  function navigate(value, replace = false) {
    const url = new URL(value, baseURL())
    if (!remote(url.href)) return report('Unsupported navigation scheme')
    if (url.href.split('#')[0] === current.href.split('#')[0] && url.href !== current.href) {
      const previous = current
      update(null, url.href, replace)
      changed(previous)
      try { document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView() } catch {}
    } else post({ kind: 'navigate', url: url.href })
  }
  const locationView = {
    assign: value => navigate(value), replace: value => navigate(value, true),
    reload: () => go(0), toString: () => current.href,
    get origin() { return current.origin },
    get href() { return current.href }, set href(value) { navigate(value) },
  }
  for (const field of ['protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
    define(locationView, field, {
      get: () => current[field],
      set(value) {
        const next = new URL(current.href)
        next[field] = value
        if (next.href !== current.href) navigate(next.href)
      },
    })
  }
  define(window, '__hbLocation', { get: () => locationView, set: value => navigate(value) })
  for (const key of ['URL', 'documentURI']) define(document, key, { get: () => current.href })
  define(document, 'baseURI', { get: baseURL })
  window.open = value => { if (value) navigate(value); return null }
  // A separate view only for rewritten window aliases. Unforgeable native
  // window.location cannot be replaced or safely used as a Proxy target.
  const bound = new WeakMap()
  window.__hbWindow = new Proxy({}, {
    get(target, key) {
      if (key === 'location') return locationView
      if (key === 'origin') return current.origin
      if (key === 'window' || key === 'self') return window.__hbWindow
      const value = window[key]
      if (typeof value !== 'function' || value.prototype) return value
      if (!bound.has(value)) bound.set(value, value.bind(window))
      return bound.get(value)
    },
    set(target, key, value) {
      if (key === 'location') navigate(value)
      else window[key] = value
      return true
    },
    has: (target, key) => key in window,
  })

  // Bubble after application listeners so React/TanStack can handle their links.
  function click(event) {
    if (event.defaultPrevented) return
    const link = event.composedPath().find(node => node.matches?.('a[href],area[href]'))
    if (!link) return
    event.preventDefault()
    navigate(link.getAttribute('href'))
  }
  window.addEventListener('click', click)
  window.addEventListener('auxclick', event => { if (event.button === 1) click(event) })
  async function submit(form, button) {
    const method = button?.getAttribute('formmethod') ?? form.getAttribute('method') ?? 'get'
    const action = button?.getAttribute('formaction') ?? form.getAttribute('action')
    const url = new URL(action || current.href, baseURL())
    const params = new URLSearchParams()
    const data=new FormData(form,button)
    for (const [k, v] of data) params.append(k, v instanceof File ? v.name : v)
    if (method.toLowerCase()==='post') {
      const body=form.enctype==='multipart/form-data'?data:params
      const req=new NativeRequest(url.href,{method:'POST',body})
      post({kind:'navigate',url:url.href,method:'POST',headers:Object.fromEntries(req.headers),body:new Uint8Array(await req.arrayBuffer())})
      return
    }
    url.search = params.toString()
    navigate(url.href)
  }
  window.addEventListener('submit', event => {
    if (event.defaultPrevented) return
    event.preventDefault()
    submit(event.target, event.submitter)
  })
  HTMLFormElement.prototype.submit = function () { submit(this) }

  async function assetBlob(url, asset) {
    const { status, bytes, type } = await request(url, asset)
    if (status < 200 || status >= 300) throw new TypeError(`HTTP ${status} loading ${asset}`)
    const mime = asset === 'image' ? type : asset === 'style' ? 'text/css' : 'text/javascript'
    return URL.createObjectURL(new Blob([bytes], { type: mime }))
  }
  const modules = new Map()
  window.__hbImport = async (specifier, referrer) => {
    const url = absolute(specifier, referrer || baseURL())
    if (/^(data|blob):/i.test(url)) return import(url)
    if (!modules.has(url)) {
      modules.set(url, assetBlob(url, 'module').then(async blob => {
        try { return await import(blob) } finally { URL.revokeObjectURL(blob) }
      }).catch(error => { modules.delete(url); throw error }))
    }
    return modules.get(url)
  }

  // Intercept src BEFORE native script preparation: a failed direct request
  // consumes the script's single execution opportunity. Commit only the blob,
  // on the original element, preserving webpack's load/error handlers and nonce.
  const get = Element.prototype.getAttribute
  const set = Element.prototype.setAttribute
  const remove = Element.prototype.removeAttribute
  const assets = new WeakMap()
  let ordered = Promise.resolve()
  function schedule(node, record) {
    if (record.started || assets.get(node) !== record) return
    const image = node.localName === 'img'
    if (!node.isConnected && !image) return
    const script = node.localName === 'script'
    if (!image && !script && !node.relList.contains('stylesheet')) return
    record.started = true
    const kind = image ? 'image' : script ? (node.type === 'module' ? 'module' : 'script') : 'style'
    const load = async () => {
      if (assets.get(node) !== record) return
      try {
        const blob = await assetBlob(record.url, kind)
        if (assets.get(node) !== record) return URL.revokeObjectURL(blob)
        record.blob = blob
        if (!image) remove.call(node, 'integrity')
        set.call(node, record.attr, blob)
      } catch (error) {
        if (assets.get(node) !== record) return
        node.dispatchEvent(new Event('error'))
        if (script) report(error)
      }
    }
    if (script && !node.async) ordered = ordered.then(load)
    else load()
  }
  function forget(node, attr) {
    const old = assets.get(node)
    if (old?.blob) URL.revokeObjectURL(old.blob)
    assets.delete(node)
    remove.call(node, 'data-hb-' + attr)
  }
  function intercept(node, attr, value) {
    const raw = String(value)
    let url
    try { if (raw) url = absolute(raw) } catch {}
    const previous = assets.get(node)
    if (previous && previous.url === url) return
    forget(node, attr)
    if (!url || !remote(url)) return set.call(node, attr, raw)
    remove.call(node, attr)
    const record = { attr, url, raw }
    assets.set(node, record)
    // Allow rel, type and async to be assigned after href/src in the same task.
    queueMicrotask(() => schedule(node, record))
  }
  for (const [proto, attr] of [
    [HTMLScriptElement.prototype, 'src'], [HTMLImageElement.prototype, 'src'],
    [HTMLLinkElement.prototype, 'href'],
  ]) {
    const native = Object.getOwnPropertyDescriptor(proto, attr)
    define(proto, attr, {
      get() { return assets.get(this)?.url ?? get.call(this, 'data-hb-' + attr) ?? native.get.call(this) },
      set(value) { intercept(this, attr, value) },
    })
    proto.setAttribute = function (name, value) {
      if (String(name).toLowerCase() === attr) intercept(this, attr, value)
      else set.call(this, name, value)
    }
    proto.getAttribute = function (name) {
      if (String(name).toLowerCase() === attr) {
        return assets.get(this)?.raw ?? get.call(this, 'data-hb-' + attr) ?? get.call(this, attr)
      }
      return get.call(this, name)
    }
    proto.removeAttribute = function (name) {
      if (String(name).toLowerCase() === attr) forget(this, attr)
      remove.call(this, name)
    }
  }
  function inserted(node) {
    const record = assets.get(node)
    if (record) return schedule(node, record)
    const attr = node.localName === 'link' ? 'href' : 'src'
    const raw = get.call(node, attr)
    if (!raw || /^\s*(data|blob):/i.test(raw)) return
    try { if (remote(absolute(raw))) intercept(node, attr, raw) } catch {}
  }
  const selector = 'img,script,link'
  new MutationObserver(mutations => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        if (mutation.target.matches(selector)) inserted(mutation.target)
        continue
      }
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue
        if (node.matches(selector)) inserted(node)
        node.querySelectorAll(selector).forEach(inserted)
      }
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href', 'rel'] })

  window.addEventListener('error', event => { if (event.message) report(event.message) })
  window.addEventListener('unhandledrejection', event => { if (event.reason) report(event.reason) })
  post({ kind: 'ready' })
}
