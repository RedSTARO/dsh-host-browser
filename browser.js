import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { lookup } from 'node:dns/promises'
import { isIP, BlockList } from 'node:net'
import { Readable, Transform, pipeline } from 'node:stream'
import { createGunzip, createBrotliDecompress, createInflate } from 'node:zlib'

const maxBytes = 10 * 1024 * 1024
const maxUpload = 1024 * 1024
const maxEnvelope = Math.ceil(maxUpload / 3) * 4 + 65536
const readOnly = method => method === 'GET' || method === 'HEAD'
const siteHeaders = new Set(['accept','accept-language','content-type','authorization',
  'if-match','if-none-match','if-modified-since','if-unmodified-since','range','cache-control','pragma',
  'new-api-user','x-requested-with','x-api-key','x-csrf-token','x-xsrf-token','idempotency-key'])

function ranges(entries) {
  const list = new BlockList()
  for (const [ip, prefix] of entries) list.addSubnet(ip, prefix, isIP(ip)===6?'ipv6':'ipv4')
  return ip => list.check(ip, isIP(ip)===6?'ipv6':'ipv4')
}
const localIP = ranges([['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.168.0.0',16],['::1',128],['fc00::',7],['fe80::',10]])
// Also cover IPv4-mapped IPv6 literals. Never allow metadata, special-purpose or tunnel destinations.
const blockedIP = ranges([['0.0.0.0',8],['100.100.100.200',32],['168.63.129.16',32],
  ['169.254.169.0',24],['169.254.170.0',24],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3],['fd00:ec2::254',128],
  ['2001::',32],['2001:db8::',32],['2002::',16]])
const globalV6 = ranges([['2000::',3]])
const hostname = url => url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'')
function localPage(page) {
  const host = hostname(page)
  return isIP(host) ? localIP(host) : /^[a-z0-9_-]+$/.test(host) || host.endsWith('.local')
}

export function address(raw) {
  if (typeof raw !== 'string' || raw.length > 8192) return null
  try {
    const u = new URL(raw)
    if (!['http:','https:'].includes(u.protocol) || u.username || u.password || !hostname(u)) return null
    return u
  } catch { return null }
}

function reject(code) { throw new Error(code) }
async function parseRequest(request) {
  if (Number(request.headers.get('content-length')) > maxEnvelope) reject('large')
  const chunks = []
  let size = 0
  for await (const chunk of request.body ?? []) {
    size += chunk.length
    if (size > maxEnvelope) reject('large')
    chunks.push(chunk)
  }
  const input = JSON.parse(Buffer.concat(chunks).toString())
  const url = address(input?.url)
  if (!url) reject('invalid')
  const {tab, headers = {}, body:encoded, method:rawMethod = 'GET'} = input
  const method = typeof rawMethod === 'string' && rawMethod.toUpperCase()
  // Preserve the old {url} navigation and {url,page} asset calls. Only the trusted panel
  // may omit page for a top-level visit; untrusted site code must never choose page or tab.
  const {kind = input.method !== undefined || input.headers !== undefined || encoded !== undefined
    ? 'api' : input.page === undefined ? 'navigate' : 'asset'} = input
  const page = input.page === undefined && kind === 'navigate' && readOnly(method) ? url : address(input.page)
  if (!page || !['api','asset','navigate'].includes(kind) || !['GET','HEAD','POST','PUT','PATCH','DELETE'].includes(method) ||
      (kind === 'asset' && !readOnly(method)) || (tab !== undefined && (typeof tab !== 'string' || !/^[0-9a-f]{32}$/i.test(tab)))) reject('invalid')
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) reject('invalid')
  const fields = Object.create(null)
  let length = 0
  for (const [name,value] of Object.entries(headers)) {
    if (typeof value !== 'string' || /[^\t\x20-\x7e\x80-\xff]/.test(value)) reject('invalid')
    length += name.length + value.length + 4
    if (length > 16384) reject('large')
    const key = name.toLowerCase()
    if (siteHeaders.has(key)) fields[key] = value
  }
  let body
  if (encoded !== undefined) {
    if (typeof encoded !== 'string' || readOnly(method)) reject('invalid')
    body = Buffer.from(encoded,'base64')
    if (body.length > maxUpload) reject('large')
    if (body.toString('base64') !== encoded) reject('invalid')
  }
  return {url,page,kind,tab,method,fields,body}
}

// A bounded, host-only session store. Never read the connection's cookies, expose Set-Cookie
// to the page, share cookies between ports/schemes, or accept a broader Domain scope.
const idle = 30 * 60 * 1000
function storeCookie(jar, url, line, now) {
  if (line.length > 4096) return
  const [pair,...parts] = line.split(';')
  const eq = pair.indexOf('=')
  if (eq < 1) return
  const name = pair.slice(0,eq).trim(), value = pair.slice(eq+1).trim()
  if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name) || /[^\x21-\x7e]/.test(value)) return
  const attrs = new Map()
  for (const part of parts) {
    const [key,...rest] = part.split('=')
    attrs.set(key.trim().toLowerCase(),rest.join('=').trim())
  }
  if (attrs.has('domain') && attrs.get('domain').replace(/^\./,'').toLowerCase() !== url.hostname) return
  const secure = attrs.has('secure')
  if (secure && url.protocol !== 'https:') return
  if (/^__secure-/i.test(name) && !secure) return
  if (/^__host-/i.test(name) && (!secure || attrs.has('domain') || attrs.get('path') !== '/')) return
  const path = attrs.get('path')?.startsWith('/') ? attrs.get('path') : url.pathname.slice(0,url.pathname.lastIndexOf('/')) || '/'
  const age = attrs.get('max-age')
  const expires = /^-?\d+$/.test(age) ? now + Number(age)*1000 : Date.parse(attrs.get('expires'))
  const key = `${name} ${path}`
  if (expires <= now) jar.delete(key)
  else jar.set(key,{path,expires,pair:`${name}=${value}`})
  if (jar.size > 32) jar.delete(jar.keys().next().value)
}
function cookieStore() {
  const jars = new Map()
  const sweep = () => {
    for (const [key,entry] of jars) if (Date.now()-entry.used >= idle) jars.delete(key)
  }
  const timer = setInterval(sweep,60000).unref()
  function access(key, url, cookies = []) {
    const now = Date.now()
    const entry = jars.get(key)
    if (!entry && !cookies.length) return
    const jar = entry && now-entry.used < idle ? entry.jar : new Map()
    jars.delete(key)
    for (const [id,cookie] of jar) if (cookie.expires <= now) jar.delete(id)
    for (const line of cookies) storeCookie(jar,url,line,now)
    if (!jar.size) return
    jars.set(key,{jar,used:now})
    if (jars.size > 128) jars.delete(jars.keys().next().value)
    const matches = [...jar.values()].filter(({path}) => url.pathname === path ||
      url.pathname.startsWith(path.endsWith('/') ? path : path+'/')).sort((a,b)=>b.path.length-a.path.length)
    const header = matches.map(c=>c.pair).join('; ')
    if (header.length <= 8192) return header
  }
  return {access,dispose(){clearInterval(timer);jars.clear()}}
}

async function send(url, allowLocal, signal, method, headers, body) {
  // Resolve every hop, pin the checked address, and do not reuse a pooled socket.
  const [target] = await lookup(hostname(url), {all:true,verbatim:false})
  const {address:ip, family} = target
  if (blockedIP(ip) || (localIP(ip) ? !allowLocal : family === 6 && !globalV6(ip))) reject('restricted')
  signal.throwIfAborted()
  return new Promise((resolve,reject)=>{
    const transport = url.protocol === 'https:' ? https : http
    const req = transport(url, {
      signal, method, headers, family, agent:false, autoSelectFamily:false,
      lookup:(_name,_opts,done)=>done(null,ip,family),
    },resolve)
    req.once('error', reject)
    req.end(body)
  })
}

const headers = {'content-type':'application/octet-stream','cache-control':'no-store',
  'content-security-policy':"default-src 'none'; sandbox", 'x-content-type-options':'nosniff'}
const failure = (error,status) => Response.json({error},{status,headers:{'cache-control':'no-store'}})
function forward(response,url,method,release) {
  const status = response.statusCode
  const info = {...headers, 'x-page-url':encodeURIComponent(url.href), 'x-page-status':String(status),
    'x-page-type':encodeURIComponent((response.headers['content-type']||'').slice(0,512))}
  if (method === 'HEAD' || [204,205,304].includes(status)) {
    response.destroy(); release()
    return new Response(null,{headers:info})
  }
  if (Number(response.headers['content-length']) > maxBytes) {
    response.destroy(); reject('large')
  }
  const encoding = response.headers['content-encoding']
  const decoder = encoding==='gzip'?createGunzip():encoding==='br'?createBrotliDecompress():encoding==='deflate'?createInflate():null
  let count=0
  const bytes = new Transform({ transform(chunk,_,done){
    count+=chunk.length
    done(count>maxBytes ? new Error('large') : null,chunk)
  }})
  bytes.once('close',release)
  pipeline(response,...(decoder ? [decoder] : []),bytes,err=>{if(err) release()})
  return new Response(Readable.toWeb(bytes),{headers:info})
}

export function createBrowserService() {
  const lifetime = new AbortController()
  const cookies = cookieStore()
  let active = 0
  async function fetch(request) {
    if (lifetime.signal.aborted) return failure('network',503)
    if (request.method !== 'POST' || request.headers.get('x-dsh-browser') !== '1' ||
        request.headers.get('content-type') !== 'application/json') return failure('invalid',400)
    if (active >= 32) return failure('busy',429)
    const signal = AbortSignal.any([request.signal,lifetime.signal,AbortSignal.timeout(18000)])
    active++
    let released = false
    const release = () => { if (!released) { active--; released=true } }
    try {
      signal.throwIfAborted()
      let {url,page,kind,tab,method,fields,body} = await parseRequest(request)
      let cross = false
      for (let hop=0;hop<=6;hop++) {
        signal.throwIfAborted()
        // Once a chain leaves the page origin it may not regain credentials or local access.
        cross ||= url.origin !== page.origin
        if (cross && !readOnly(method)) reject('restricted')
        const api = cross && kind === 'api'
        const outgoing = {'accept':'*/*','accept-encoding':'identity'}
        if (!cross) Object.assign(outgoing,fields)
        if (api || !readOnly(method)) outgoing.origin = page.origin
        if (body) outgoing['content-length'] = String(body.length)
        const key = !cross && tab && tab+page.origin
        const cookie = key && cookies.access(key,url)
        if (cookie) outgoing.cookie = cookie
        const response = await send(url,!cross && localPage(page),signal,method,outgoing,body)
        if (api && !['*',page.origin].includes(response.headers['access-control-allow-origin'])) {
          response.destroy(); reject('restricted')
        }
        if (key && response.headers['set-cookie'] && !lifetime.signal.aborted) cookies.access(key,url,response.headers['set-cookie'])
        const status = response.statusCode
        const location = response.headers.location
        if (!location || ![301,302,303,307,308].includes(status)) return forward(response,url,method,release)
        response.destroy()
        try { url = address(new URL(location,url).href) } catch { reject('restricted') }
        if (!url) reject('restricted')
        if (([301,302].includes(status) && method === 'POST') || (status === 303 && !readOnly(method))) {
          method = 'GET'; body = undefined; delete fields['content-type']
        }
      }
      reject('redirects')
    } catch(e) {
      release()
      if (e instanceof SyntaxError || e.message === 'invalid') return failure('invalid',400)
      const reason = ['large','restricted','redirects'].includes(e.message) ? e.message : signal.aborted?'timeout':'network'
      return failure(reason,reason==='restricted'?403:reason==='large'?413:502)
    }
  }
  return { fetch, dispose:()=>{lifetime.abort();cookies.dispose()} }
}
