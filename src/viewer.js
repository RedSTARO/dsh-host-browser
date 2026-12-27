import {parse} from 'parse5'
import cssValues from 'postcss-value-parser'
import {scriptTag,bootstrap,wrapFrame,rewriteGlobals,base64} from './dynamic.js'

// Parse untrusted markup without a live DOM or a browser preload scanner.
const skip = new Set('iframe object embed portal frameset frame noscript base meta'.split(' '))
const escape = s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const attr = (n,k)=>n.attrs?.find(a=>a.name===k && !a.prefix)?.value
const mime = type=>type.split(';')[0].trim().toLowerCase()
const image = /^image\/(?:png|jpeg|gif|webp|bmp|avif|svg\+xml|x-icon)$/

export function resolveWeb(value, base) {
  if (typeof value!=='string' || !value.trim() || value.length>8192) return null
  let raw=value.trim()
  if (!base && !/^https?:\/\//i.test(raw)) {
    if (/^[a-z][\w+.-]*:/i.test(raw) && !/^[\w.-]+:\d+(?:[/?#]|$)/.test(raw)) return null
    const local=/^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?:[/:?#]|$)/i
    raw=(local.test(raw)?'http://':'https://')+raw
  }
  try {
    const u=new URL(raw,base)
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : null
  } catch { return null }
}

export function decode({bytes,type}) {
  const label=type.match(/charset\s*=\s*["']?([\w.-]+)/i)?.[1] ||
    new TextDecoder().decode(bytes.slice(0,2048)).match(/<meta\b[^>]*charset\s*=\s*["']?([\w.-]+)/i)?.[1]
  try { return new TextDecoder(label).decode(bytes) } catch { return new TextDecoder().decode(bytes) }
}

function inline(bytes,type) {
  return `data:${type};base64,${base64(bytes)}`
}

export async function buildPage(doc, load, signal, progress=()=>{}, nonce=crypto.randomUUID()) {
  const cache=new Map(), waiting=[]
  let count=0, running=0, failed=0, done=0, expanded=0
  const reserve=text=>{
    expanded+=text.length
    if(expanded>48*1024*1024)throw Error('large')
    return text
  }
  const root=doc.url
  let base=root
  // Both CSS and HTML share the same bounded queue. Never fall back to a remote URL.
  async function get(url) {
    if(cache.has(url))return cache.get(url)
    count++
    const work=(async()=>{
      if(running>=6) await new Promise(ok=>waiting.push(ok))
      running++
      try {
        signal.throwIfAborted()
        const asset=await load(url,root,signal)
        if(asset.status>=400) throw Error('resource')
        return asset
      } finally {
        running--;waiting.shift()?.();progress(++done,count)
      }
    })()
    cache.set(url,work)
    return work
  }
  async function resource(raw,from,depth=0,stylesheet=false) {
    if(!raw) return ''
    if(!stylesheet && /^data:(?:image|font)\//i.test(raw))return raw
    if(!stylesheet && /^#[\w-]+$/.test(raw))return raw
    try {
      const url=resolveWeb(raw,from)
      if(!url || depth>3)throw Error('resource')
      const a=await get(url)
      const type=mime(a.type)
      if(stylesheet && type==='text/css') {
        const text=await css(decode(a),a.url,depth+1)
        return reserve(inline(new TextEncoder().encode(text),'text/css'))
      }
      if(!stylesheet && (image.test(type) || /^font\/(?:ttf|otf|woff2?)$/.test(type)))return reserve(inline(a.bytes,type))
    } catch { signal.throwIfAborted() }
    failed++;return ''
  }
  async function css(text,from,depth) {
    // Keep all styles under the viewer CSP. No raw CSS is placed inside a style tag.
    const ast=cssValues(text)
    const work=[]
    let isImport=false
    ast.walk(n=>{
      if(n.type==='space'||n.type==='comment')return
      const importing=isImport
      isImport=n.type==='word' && /@import$/i.test(n.value)
      const fn=n.type==='function' && n.value.toLowerCase()==='url'
      if(!fn && !(importing && n.type==='string'))return
      const raw=fn?n.nodes[0]?.value:n.value
      work.push(resource(raw,from,depth,importing).then(url=>{
        n.type='word';n.value=`url("${url.replaceAll('"','%22')}")`
      }))
      return false
    })
    await Promise.all(work)
    return ast.toString()
  }
  async function style(text,from) {
    const value=await css(text,from,0)
    return `<link rel="stylesheet" href="${reserve(inline(new TextEncoder().encode(value),'text/css'))}">`
  }
  let nodes=0
  async function render(node,level=0) {
    if(level>140 || ++nodes>60000) throw Error('large')
    if(node.nodeName==='#text')return escape(node.value)
    const tag=node.tagName
    if(tag==='script') {
      try{return reserve(await scriptTag(node,base,get,escape))}
      catch(e){signal.throwIfAborted();failed++;return ''}
    }
    if(skip.has(tag))return ''
    if(tag==='style')return style(node.childNodes.map(n=>n.value||'').join(''),base)
    if(tag==='link' && /(?:^|\s)stylesheet(?:\s|$)/i.test(attr(node,'rel')||'')) {
      const url=await resource(attr(node,'href'),base,0,true)
      return url?`<link rel="stylesheet" href="${url}" media="${escape(attr(node,'media')||'all')}">`:''
    }
    if(tag==='link')return ''
    const children=async()=> (await Promise.all((node.content?.childNodes||node.childNodes||[]).map(n=>render(n,level+1)))).join('')
    if(!tag)return children()
    let out=`<${tag}`
    for(const a of node.attrs) {
      if(/^(?:src|srcdoc|srcset|ping|background|poster|target|action|formaction|integrity|crossorigin|manifest)$/.test(a.name))continue
      if(a.name==='href' && !a.value.startsWith('#')){
        if(tag==='a')out+=` href="${escape(resolveWeb(a.value,base)||'#')}"`
        continue
      }
      const value=a.name==='style'?await css(a.value,base,0):a.name.startsWith('on')?rewriteGlobals(a.value):a.value
      out+=` ${a.prefix?a.prefix+':':''}${a.name}="${escape(value)}"`
    }
    if(tag==='form'){
      out+=` action="${escape(resolveWeb(attr(node,'action'),base)||root)}"`
    }
    if(tag==='img') {
      const raw=attr(node,'data-src')||attr(node,'src')||attr(node,'srcset')?.trim().split(/[,\s]/)[0]
      const url=await resource(raw,base)
      if(url)out+=` src="${escape(url)}"`
    }
    if(['img','br','hr','wbr','col','input','area','source','track','param'].includes(tag))return out+'>'
    return out+'>'+await children()+`</${tag}>`
  }
  const type=mime(doc.type)
  let content
  if(image.test(type))content=`<img src="${inline(doc.bytes,type)}">`
  else if(['','text/html','application/xhtml+xml'].includes(type)) {
    const tree=parse(decode(doc))
    const html=tree.childNodes.find(n=>n.tagName==='html')
    const head=html.childNodes.find(n=>n.tagName==='head')
    base=resolveWeb(attr(head?.childNodes.find(n=>n.tagName==='base')||{},'href'),root)||root
    content=await render(tree)
  } else if(type.startsWith('text/') || type==='application/json' || type==='application/xml') {
    content=`<pre style="white-space:pre-wrap;overflow-wrap:anywhere">${escape(decode(doc))}</pre>`
  } else throw Error('format')
  signal.throwIfAborted()
  const policy=`default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'`
  const meta=`<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off">`+bootstrap(root,base===root?'':base,nonce)
  const src=/^<html[ >]/.test(content) ? content.replace(/<head(?: [^>]*)?>/,m=>m+meta) : meta+content
  if(!src.includes(meta))throw Error('format')
  const inner='<!doctype html>'+src
  return {src:wrapFrame(inner),failed,nonce,css:async(text,url)=>css(text,url,0)}
}
