import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {parse} from 'parse5'
import {createBrowserService} from '../browser.js'
import {resolveWeb,buildPage} from '../src/viewer.js'

const invoke=(service,body,headers={'content-type':'application/json','x-dsh-browser':'1'})=>service.fetch(new Request('http://localhost/api/local-host-browser', {method:'POST',headers,body:JSON.stringify(body)}))

test('web only; localhost and private addresses default to HTTP',()=>{
  assert.equal(resolveWeb(' localhost:8000 '),'http://localhost:8000/')
  assert.equal(resolveWeb('[::1]:8081'),'http://[::1]:8081/')
  assert.equal(resolveWeb('192.168.0.2:5000/path'),'http://192.168.0.2:5000/path')
  assert.equal(resolveWeb('example.org'),'https://example.org/')
  for(const v of [null,'','file:///etc/passwd','javascript:alert(1)','data:text/html,x','https://u:p@server','chrome://settings','ftp://example.org']) assert.equal(resolveWeb(v),null)
})

test('require explicit JSON requests, reject non-web and cross-origin private resources',async t=>{
  const s=createBrowserService();t.after(()=>s.dispose())
  assert.equal((await invoke(s,{},{})).status,400)
  assert.equal((await invoke(s,{url:'file:///tmp/'})).status,400)
  assert.equal((await invoke(s,{url:'http://127.0.0.1:5000',page:'https://example.org/'})).status,403)
  assert.equal((await invoke(s,{url:'http://[::1]/',page:'https://example.org/'})).status,403)
})

test('host relay + client transformation: redirects, HTML, CSS, images, scripts, fonts, links', {timeout:10000},async t=>{
  const hits=[]
  const binary=Buffer.from([0,128,255,24,15])
  const server=createServer((req,res)=>{
    hits.push({path:req.url,ip:req.socket.remoteAddress,cookie:req.headers.cookie,auth:req.headers.authorization})
    res.setHeader('Set-Cookie','private=site')
    if(req.url==='/'){res.writeHead(302,{Location:'/docs/home'});res.end();return}
    if(req.url==='/docs/home'){
      res.setHeader('Content-Type','text/html; charset=utf-8')
      res.end(`<!doctype html><html lang="zh"><head><base href="../assets/"><link rel="stylesheet" href="main.css">
        <meta http-equiv="refresh" content="0;url=https://example.org/"><link rel="preconnect" href="https://example.org">
        <script src="/app.js"></script></head><body onload="x()"><h1>主机</h1><img src="pic.png" srcset="evil.png 2x">
        <a href="/next?q=1&amp;v=2" target="_top" ping="/ping">Next</a><a href="javascript:alert()">No</a>
        <iframe src="https://example.org/"></iframe><form action="/post"><input></form></body></html>`)
    }else if(req.url==='/app.js'){
      res.setHeader('Content-Type','text/javascript');res.end('function x(){}')
    }else if(req.url==='/assets/main.css'){
      res.setHeader('Content-Type','text/css');res.end(`@import "sub.css";body{background-image:url(pic.png)}`)
    }else if(req.url==='/assets/sub.css'){
      res.setHeader('Content-Type','text/css');res.end('@font-face{font-family:X;src:url(../f.woff2)}')
    }else{
      res.setHeader('Content-Type',req.url.endsWith('woff2')?'font/woff2':'image/png');res.end(binary)
    }
  })
  const s=createBrowserService()
  t.after(async()=>{s.dispose();server.closeAllConnections();await new Promise(ok=>server.close(ok))})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const origin=`http://127.0.0.1:${server.address().port}`
  const relay=async (url,page)=>{
    const res=await invoke(s,{url,page},{'content-type':'application/json','x-dsh-browser':'1',cookie:'dsh=test',authorization:'test'})
    assert.equal(res.status,200);assert.equal(res.headers.get('set-cookie'),null)
    return {url:decodeURIComponent(res.headers.get('x-page-url')),type:decodeURIComponent(res.headers.get('x-page-type')),status:Number(res.headers.get('x-page-status')),bytes:new Uint8Array(await res.arrayBuffer())}
  }
  const doc=await relay(origin+'/')
  assert.equal(doc.url,origin+'/docs/home')
  assert.match(new TextDecoder().decode(doc.bytes),/<script src=/)
  const result=await buildPage(doc,relay,new AbortController().signal)
  assert.equal(result.failed,0)
  const frame=parse(result.src).childNodes.at(-1).childNodes.at(-1).childNodes[0]
  const html=frame.attrs.find(a=>a.name==='srcdoc').value
  assert.ok(html.includes(origin+'/next?q=1&amp;v=2'))
  assert.match(html,/default-src 'none'/);assert.match(html,/<h1>主机<\/h1>/)
  assert.ok(html.includes('data:image/png;base64,'+binary.toString('base64')))
  assert.match(html,/<form /);assert.match(html,/onload="x\(\)"/)
  assert.doesNotMatch(html,/ src="https?:|srcset=|<iframe|http-equiv="refresh"|ping=|_top/)
  assert.deepEqual(hits.map(v=>v.path).sort(),['/','/docs/home','/app.js','/assets/main.css','/assets/sub.css','/assets/pic.png','/f.woff2'].sort())
  assert.ok(hits.every(h=>h.ip==='127.0.0.1'&&!h.cookie&&!h.auth))
})

test('script-only pages and inline events are always enabled',async()=>{
  const render=html=>buildPage({url:'https://example.org/guide',type:'text/html',bytes:new TextEncoder().encode(html)},
    ()=>assert.fail('No network expected'), new AbortController().signal)
  const data=await render('<body><div id="app"></div><script>document.getElementById("app").textContent="ok"</script><noscript>fallback-only</noscript>')
  assert.match(data.src,/data:text\/javascript/);assert.doesNotMatch(data.src,/fallback-only/)
})
