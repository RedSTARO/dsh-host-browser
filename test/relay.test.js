import {test} from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import dns from 'node:dns/promises'
import {gzipSync} from 'node:zlib'
import {syncBuiltinESMExports} from 'node:module'
import {once} from 'node:events'
import {createBrowserService} from '../browser.js'

const tab = 'a'.repeat(32)
const invoke = (service,data) => service.fetch(new Request('http://localhost/api/local-host-browser',{
  method:'POST',body:JSON.stringify(data),headers:{'x-dsh-browser':'1','content-type':'application/json',
    cookie:'dsh=secret',authorization:'Bearer dsh','x-dsh-secret':'secret',referer:'https://dsh.invalid/'},
}))
async function listen(t,handler) {
  const server=http.createServer(handler)
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  t.after(async()=>{server.closeAllConnections();await new Promise(done=>server.close(done))})
  return `http://127.0.0.1:${server.address().port}`
}
function service(t) {
  const relay = createBrowserService()
  t.after(()=>relay.dispose())
  return relay
}

test('relay: preserve bytes and approved site headers; never copy connection or system headers',async t=>{
  const relay=service(t), hits=[]
  const page=await listen(t,async(req,res)=>{
    const chunks=[]
    for await(const chunk of req) chunks.push(chunk)
    const bytes=Buffer.concat(chunks)
    hits.push({method:req.method,headers:req.headers,bytes})
    res.writeHead(202,{'Content-Type':'application/octet-stream','Set-Cookie':'private=key',
      ...(req.method==='HEAD'?{'Content-Length':12000000,'Content-Encoding':'gzip'}:{})})
    res.end(bytes)
  })
  for(const method of ['POST','PUT','PATCH','DELETE','GET','HEAD']) {
    const write=!['GET','HEAD'].includes(method)
    const data=write?Buffer.from([0,255,128,0,42]):Buffer.alloc(0)
    const res=await invoke(relay,{url:page+'/api',page,kind:'api',method,body:write?data.toString('base64'):undefined,
      headers:{Authorization:'Bearer site','Content-Type':'application/octet-stream','New-Api-User':'19','X-Requested-With':'XMLHttpRequest',
        'X-Api-Key':'site',Cookie:'fake=1',Host:'evil.test',Origin:'https://evil.test',Referer:'https://evil.test',
        'X-Forwarded-For':'fake','X-DSH-Secret':'fake','Content-Length':'100','Proxy-Authorization':'fake','Sec-Fetch-Site':'fake'}})
    assert.equal(res.status,200)
    assert.equal(res.headers.get('x-page-status'),'202')
    assert.equal(res.headers.get('set-cookie'),null)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),data)
    const hit=hits.at(-1),h=hit.headers
    assert.equal(hit.method,method);assert.deepEqual(hit.bytes,data)
    assert.equal(h.authorization,'Bearer site');assert.equal(h['new-api-user'],'19')
    assert.equal(h['x-requested-with'],'XMLHttpRequest');assert.equal(h['x-api-key'],'site')
    assert.equal(h.host,new URL(page).host);assert.equal(h.origin,write?page:undefined)
    for(const key of ['cookie','referer','x-forwarded-for','x-dsh-browser','x-dsh-secret','proxy-authorization','sec-fetch-site']) assert.equal(h[key],undefined)
  }
})

test('relay: enforce 1 MiB decoded upload, canonical base64, header and method bounds',async t=>{
  const relay=service(t)
  let hits=0
  const page=await listen(t,async(req,res)=>{hits++;let n=0;for await(const c of req)n+=c.length;res.end(String(n))})
  const data={url:page,page,method:'POST'}
  const max=1024*1024
  const ok=await invoke(relay,{...data,body:Buffer.alloc(max).toString('base64')})
  assert.equal(await ok.text(),String(max))
  for(const n of [max+1,2*max]) assert.equal((await invoke(relay,{...data,body:Buffer.alloc(n).toString('base64')})).status,413)
  for(const fields of [{method:'TRACE'},{method:'GET',body:'Zg=='},{headers:[]},{headers:{Accept:'a\r\nb'}},
    {body:'bad!'},{body:'AA'},{body:123},{kind:'unknown'},{tab:'not-a-tab'},{page:undefined}]) {
    assert.equal((await invoke(relay,{...data,...fields})).status,400)
  }
  assert.equal(hits,1)
})

test('relay: redirect semantics, private and metadata IP checks, and exact origin isolation',async t=>{
  const relay=service(t), hits=[]
  const other=await listen(t,(req,res)=>{hits.push('unexpected');res.end()})
  const page=await listen(t,async(req,res)=>{
    if(req.url==='/foreign') res.writeHead(307,{location:other})
    else if(req.url==='/foreign-get') res.writeHead(303,{location:other})
    else if(req.url==='/scheme') res.writeHead(302,{location:'file:///bad'})
    else if(req.url==='/loop') res.writeHead(302,{location:'/loop'})
    else if(req.url!=='/end') res.writeHead(Number(req.url.slice(1)),{location:'/end'})
    else {
      let data='';for await(const chunk of req)data+=chunk
      hits.push([req.method,data,req.headers['content-type']])
    }
    res.end()
  })
  const data={page,kind:'api',headers:{'Content-Type':'text/plain'},method:'POST',body:'eA=='}
  for(const code of [301,302,303,307,308]) {
    const res=await invoke(relay,{...data,url:`${page}/${code}`})
    assert.equal(decodeURIComponent(res.headers.get('x-page-url')),page+'/end');await res.text()
    assert.deepEqual(hits.at(-1),code<307?['GET','',undefined]:['POST','x','text/plain'])
  }
  for(const url of [other,page+'/foreign',page+'/foreign-get',page+'/scheme','http://public.invalid/']) {
    assert.equal((await invoke(relay,{...data,url})).status,403)
  }
  for(const url of ['http://169.254.169.254','http://100.100.100.200','http://[::ffff:a9fe:a9fe]','http://[fd00:ec2::254]','http://[64:ff9b::7f00:1]']) {
    assert.equal((await invoke(relay,{url})).status,403)
  }
  assert.equal((await invoke(relay,{url:page+'/loop'})).status,502)
  assert.equal(hits.length,5)
})

test('relay: tab and origin scoped cookie jar, redirects, path, expiry, Secure and disposal',async t=>{
  const relay=service(t)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const handler=(req,res)=>{
    if(req.url==='/login') res.writeHead(303,{Location:'/api/me','Set-Cookie':[
      'session=ok; Path=/; HttpOnly','csrf=token; Path=/api','secure=no; Secure','bad=domain; Domain=other.invalid',
      'gone=old; Expires=Wed, 21 Oct 2015 07:28:00 GMT']})
    if(req.url==='/logout') res.setHeader('Set-Cookie','session=; Path=/; Max-Age=0')
    res.end(req.headers.cookie || '-')
  }
  const page=await listen(t,handler),other=await listen(t,handler)
  const load=async (path,extra={})=>(await invoke(relay,{tab,page,url:page+path,...extra})).text()
  assert.equal(await load('/login',{method:'POST'}),'csrf=token; session=ok')
  assert.equal(await load('/api'),'csrf=token; session=ok')
  assert.equal(await load('/api2'),'session=ok')
  assert.equal(await load('/api',{url:other+'/api',page:other}),'-')
  assert.equal(await load('/api',{tab:'b'.repeat(32)}),'-')
  assert.equal(await load('/api',{tab:undefined}),'-')
  await load('/logout');assert.equal(await load('/api'),'csrf=token')
  now+=30*60*1000
  assert.equal(await load('/api'),'-')
  await load('/login')
  relay.dispose()
  assert.equal(await (await invoke(service(t),{tab,page,url:page+'/api'})).text(),'-')
})

test('relay: streamed byte responses, decoded size limit and no-body status',async t=>{
  const relay=service(t)
  const bytes=Buffer.from([0,255,10,1,231])
  const page=await listen(t,(req,res)=>{
    res.setHeader('Content-Encoding','gzip')
    if(req.url==='/empty'){res.writeHead(204);res.end();return}
    res.end(gzipSync(req.url==='/large'?Buffer.alloc(10*1024*1024+1):bytes))
  })
  const load=path=>invoke(relay,{url:page+path})
  assert.deepEqual(Buffer.from(await (await load('/ok')).arrayBuffer()),bytes)
  const empty=await load('/empty')
  assert.equal(empty.headers.get('x-page-status'),'204')
  assert.equal(await empty.text(),'')
  await assert.rejects((await load('/large')).arrayBuffer(),/large/)
})

test('relay: DNS pinning, rebinding and cross-origin CORS (mocked public addresses, loopback traffic only)',async t=>{
  const relay=service(t),hits=[]
  const origin='http://site.test',remote='http://cdn.test'
  const server=await listen(t,(req,res)=>{
    hits.push(req.headers)
    if(req.url==='/allow')res.setHeader('Access-Control-Allow-Origin',origin)
    if(req.url==='/wrong')res.setHeader('Access-Control-Allow-Origin',remote)
    if(req.url==='/wild')res.setHeader('Access-Control-Allow-Origin','*')
    if(req.url==='/redirect')res.writeHead(302,{Location:remote+'/allow'})
    if(req.url==='/login')res.setHeader('Set-Cookie','session=ok')
    if(req.url==='/rebind')res.writeHead(302,{Location:'/end'})
    res.end('ok')
  })
  const request=http.request
  let rebind=false
  t.mock.method(dns,'lookup',async host=>{
    const isPrivate=host==='private.test'||(host==='switch.test'&&rebind)
    if (host==='switch.test')rebind=true
    return [{address:isPrivate?'127.0.0.1':'93.184.216.34',family:4}]
  })
  t.mock.method(http,'request',(url,opts,done)=>{
    opts.lookup(url.hostname,{},(err,ip,family)=>{assert.equal(ip,'93.184.216.34');assert.equal(family,4)})
    return request(new URL(url.pathname,server),opts,done)
  })
  syncBuiltinESMExports()
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()})
  for (const url of ['http://private.test/','http://switch.test/rebind']) assert.equal((await invoke(relay,{url})).status,403)
  assert.equal(hits.length,1)
  const data={tab,page:origin,kind:'api',headers:{Authorization:'Bearer site','X-API-Key':'key'}}
  await (await invoke(relay,{...data,url:origin+'/login'})).text()
  for (const path of ['/allow','/wild']) {
    assert.equal(await (await invoke(relay,{...data,url:remote+path})).text(),'ok')
    assert.equal(hits.at(-1).origin,origin)
    for (const h of ['authorization','cookie','x-api-key'])assert.equal(hits.at(-1)[h],undefined)
  }
  for(const path of ['/missing','/wrong','/redirect'])assert.equal((await invoke(relay,{...data,url:remote+path})).status,403)
  assert.equal(await (await invoke(relay,{...data,url:origin+'/redirect'})).text(),'ok')
  assert.equal(hits.at(-2).cookie,'session=ok');assert.equal(hits.at(-1).cookie,undefined)
  assert.equal(hits.at(-1).authorization,undefined)
  for(const kind of ['navigate','asset'])assert.equal(await (await invoke(relay,{...data,url:remote+'/',kind})).text(),'ok')
})
