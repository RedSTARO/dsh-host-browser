import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Script } from 'node:vm'
import { parse } from 'parse5'
import { buildPage } from '../src/viewer.js'
import { rewriteScript, frameSandbox } from '../src/dynamic.js'

function nodes(tree,name) {
  return [ ...(tree.tagName===name?[tree]:[]), ...(tree.childNodes||[]).flatMap(n=>nodes(n,name)) ]
}
const attr=(node,key)=>node.attrs.find(a=>a.name===key)?.value
const doc=(url,txt,type='text/html')=>({url,bytes:new TextEncoder().encode(txt),type,status:200})

test('dynamic proxy isolates scripts, retains defer order, and rewrites the router',async()=>{
  const root='http://[2001:db8::42]:8888/'
  const input=doc(root,`<html><head><script>var mode=localStorage.getItem('mode')</script>
    <script defer src="/a.js"></script><script defer src="/b.js"></script></head>
    <body><div id="root" translate="no"></div></body></html>`)
  const js=['let a=(void 0)??("u">typeof document?window:void 0),u=a.history.pushState;const path=a.location.pathname;',
    `fetch('/api/status').then(r=>r.json()).then(data=>{document.getElementById('root').textContent=data.name+window.location.origin})`]
  const result=await buildPage(input,async url=>doc(url,js[url.endsWith('a.js')?0:1],'text/javascript'),new AbortController().signal,()=>{},'abc123')
  const iframe=nodes(parse(result.src),'iframe')[0]
  assert.equal(attr(iframe,'sandbox'),frameSandbox)
  const html=attr(iframe,'srcdoc')
  assert.match(html,/connect-src 'none'/)
  const dom=parse(html)
  const scripts=nodes(dom,'script')
  assert.equal(scripts.length,4)
  assert.equal(attr(nodes(dom,'div')[0],'id'),'root')
  new Script(scripts[0].childNodes[0].value)
  const files=scripts.slice(2).map(s=>{
    assert.equal(attr(s,'defer'),'')
    const src=attr(s,'src');assert.ok(src.startsWith('data:text/javascript;'))
    const text=Buffer.from(src.split(',')[1],'base64').toString()
    new Script(text)
    return text
  })
  assert.match(files[0],/window\.__hbWindow/)
  assert.match(files[1],/window\.__hbLocation\.origin/)
  assert.equal(result.failed,0)
})

test('form events are enabled in both frames but native submission cannot bypass the relay',async()=>{
  const root='http://localhost:8000/'
  const input=doc(root,'<form action="/save" method="post"><input name="sample"><button type="submit">OK</button></form>')
  const result=await buildPage(input,()=>assert.fail('No external resources expected'),new AbortController().signal)
  const guard=parse(result.src)
  const iframe=nodes(guard,'iframe')[0]
  for(const flags of [frameSandbox,attr(iframe,'sandbox')]){
    assert.match(flags,/\ballow-forms\b/)
    assert.doesNotMatch(flags,/allow-same-origin|allow-top-navigation/)
  }
  const inner=parse(attr(iframe,'srcdoc'))
  for(const tree of [guard,inner]){
    const csp=nodes(tree,'meta').find(n=>attr(n,'http-equiv')==='Content-Security-Policy')
    assert.match(attr(csp,'content'),/form-action 'none'/)
  }
  const form=nodes(inner,'form')[0]
  assert.equal(attr(form,'action'),root+'save')
  assert.equal(attr(form,'method'),'post')
  assert.equal(attr(nodes(form,'button')[0],'type'),'submit')
})

test('module imports and import.meta resolve against the host URL',async()=>{
  const code=await rewriteScript(`import {a} from './shared.js';console.log(import.meta.url);import('./lazy.js')`,'https://example.org/app/index.js',async url=>{
    assert.equal(url,'https://example.org/app/shared.js'); return doc(url,'export const a=1','text/javascript')
  },[],true)
  assert.match(code,/from 'data:text\/javascript/)
  assert.match(code,/window\.__hbImport/)
  assert.match(code,/console.log\("https:\/\/example.org\/app\/index.js"\)/)
})
