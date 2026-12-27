import {parse as lex} from 'es-module-lexer/js'
import {bridge} from './bridge.js'
import {decode,resolveWeb} from './viewer.js'

const jsText=(s)=>JSON.stringify(s).replaceAll('<','\\u003c')
export function base64(bytes) {
  let raw=''
  for(let i=0;i<bytes.length;i+=16384)raw+=String.fromCharCode(...bytes.subarray(i,i+16384))
  return btoa(raw)
}
const scriptURL=src=>'data:text/javascript;charset=utf-8;base64,'+base64(new TextEncoder().encode(src))

export function checkAsset(doc,kind) {
  const type=doc.type.split(';')[0].trim().toLowerCase()
  if(kind==='image' && !/^image\/(png|jpeg|gif|webp|avif|svg\+xml|bmp|x-icon|vnd.microsoft.icon)$/.test(type))throw Error('format')
  if(kind==='style' && type!=='text/css')throw Error('format')
  if((kind==='script'||kind==='module') && !/^(text|application)\/(?:x-)?(java|ecma)script$/.test(type))throw Error('format')
  return doc
}

// Only transform references to browser globals, not e.g. router.location.
export function rewriteGlobals(text) {
  return text.replace(/\b(?:window|document|globalThis|self)\.location\b/g,'window.__hbLocation')
    .replace(/(?<![\w$.])location\.(?=href\b|origin\b|pathname\b|search\b|hash\b|host\b|hostname\b|protocol\b|port\b|replace\(|assign\(|reload\()/g,'window.__hbLocation.')
    .replace(/(typeof document\?)window(:void 0\),[\w$]+=[\w$]+\.history\.)/g,'$1window.__hbWindow$2')
    .replace(/\bdocument\.baseURI\b/g,'window.__hbLocation.href')
}

export async function rewriteScript(source,url,get,ancestors=[],module=false) {
  if(!module&&!/\bimport\s*[(.]/.test(source))return rewriteGlobals(source)
  let imports
  try{[imports]=lex(source)}catch{return rewriteGlobals(source)}
  const edits=[]
  for(const entry of imports) {
    if(entry.type==='import-meta') {
      if(source.slice(entry.end,entry.end+4)==='.url')edits.push([entry.start,entry.end+4,jsText(url)])
    } else if(entry.type==='dynamic') {
      edits.push([entry.importStart,entry.dynamicStart+1,`((s)=>window.__hbImport(s,${jsText(url)}))(`])
    } else if(entry.type==='static') {
      const target=resolveWeb(entry.specifier,url)
      if(!target||ancestors.includes(target)||ancestors.length>14)throw Error('module')
      const asset=checkAsset(await get(target),'module')
      const child=await rewriteScript(decode(asset),asset.url,get,[...ancestors,url],true)
      edits.push([entry.start,entry.end,scriptURL(child)])
    }
  }
  for(const [a,b,value] of edits.sort((l,r)=>r[0]-l[0])) {
    if(source.length+value.length>16*1024*1024)throw Error('large')
    source=source.slice(0,a)+value+source.slice(b)
  }
  return rewriteGlobals(source)
}

export async function scriptTag(node,from,get,escape) {
  const attributes=Object.fromEntries(node.attrs.map(a=>[a.name,a.value]))
  const type=(attributes.type||'').toLowerCase().split(';')[0].trim()
  const source=node.childNodes.map(n=>n.value||'').join('')
  if(type==='application/json'||type==='application/ld+json')return `<script type="${type}" id="${escape(attributes.id||'')}">${source.replaceAll('<','\\u003c')}</script>`
  if('nomodule' in attributes || (type && type!=='module' && !/^(text|application)\/(java|ecma)script$/.test(type)))return ''
  const remote=attributes.src?resolveWeb(attributes.src,from):null
  const file=remote?checkAsset(await get(remote),'script'):null
  const js=await rewriteScript(file?decode(file):source,file?.url||from,get,[],type==='module')
  let attrs=type==='module'?' type="module"':''
  if(attributes.id)attrs+=` id="${escape(attributes.id)}"`
  if(file) {
    attrs+=` data-hb-src="${escape(file.url)}"`
    if('async' in attributes)attrs+=' async'
    else if('defer' in attributes)attrs+=' defer'
  }
  return `<script${attrs} src="${scriptURL(js)}"></script>`
}

export function bootstrap(root,base,nonce) {
  const args=[root,base,nonce].map(jsText).join(',')
  return `<script>(${bridge.toString()})(${args})</script>`
}

// Sandbox flags are inherited. Both frames must allow the submit event to
// reach the site's handlers. CSP still blocks non-proxied form navigation.
export const frameSandbox='allow-scripts allow-forms'

export function wrapFrame(source) {
  // The outer frame's frame-src also constrains cross-document navigations of the inner frame.
  const escaped=source.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;')
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`+
    `<style>html,body,iframe{margin:0;border:none;width:100%;height:100%;display:block;overflow:hidden}</style>`+
    `<iframe sandbox="${frameSandbox}" referrerpolicy="no-referrer" srcdoc="${escaped}"></iframe>`
}
