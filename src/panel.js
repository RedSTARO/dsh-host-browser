import { buildPage } from './viewer.js'
import { resolveWeb } from './web.js'
import { base64, rewriteScript, checkAsset, frameSandbox } from './dynamic.js'
import css from './ui.css'

function randomId(){return Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('')}
async function load(url,page,signal,tab,options={}) {
  const res=await fetch('/api/local-host-browser',{
    method:'POST',credentials:'same-origin',mode:'same-origin',redirect:'error',cache:'no-store',signal,
    headers:{'Content-Type':'application/json','X-DSH-Browser':'1'},body:JSON.stringify({url,page,tab,...options}),
  })
  if(!res.ok){
    const reason=(await res.json().catch(()=>null))?.error
    throw Error(reason || ([401,403].includes(res.status)?'denied':'network'))
  }
  if(!res.headers.has('x-page-url'))throw Error('network')
  return {url:decodeURIComponent(res.headers.get('x-page-url')),type:decodeURIComponent(res.headers.get('x-page-type')||''),
    status:Number(res.headers.get('x-page-status')),bytes:new Uint8Array(await res.arrayBuffer())}
}

window.__ModuleLoader__.load({
  id: '@local/dsh-host-browser',
  factory(require) {
    const React = require('react')
    const {createElement:h, useRef, useState, useEffect} = React
    const id = '@local/dsh-host-browser'
    const ns = 'localHostBrowser'
    const dict = {
      zh: {
        title:'主机浏览器', description:'主机代理访问，本机渲染网页', address:'输入网址或 localhost:端口', go:'打开网址',
        back:'后退', forward:'前进', reload:'刷新', stop:'停止加载', edit:'修改网址', retry:'重试',
        hint:'输入网址后按回车。localhost 指向 DSH 主机，不是当前设备。',
        mode:'网页在本机渲染，资源和接口由主机代理。',
        blocked:'脚本环境未能启动，请重新加载或检查浏览器的安全策略。',
        issue:'网页运行异常',
        loading:'正在通过主机加载…',network:'主机无法访问该网址，请检查网络、证书和端口。',
        invalid:'请输入有效的 HTTP 或 HTTPS 网址。', timeout:'主机请求超时，请重试。',
        large:'页面或资源过大，无法预览。',format:'暂不支持这种文件格式。',busy:'主机请求过多，请稍后重试。',
        restricted:'已阻止跨站访问主机内网或受限地址。',redirects:'网页重定向次数过多。',
        host:'主机代理',local:'本机渲染',missing:'未加载资源',denied:'需要 DSH 所有者权限，请检查登录状态。',
      },
      en: {
        title:'Host browser',description:'Host proxy, local rendering',address:'Enter URL or localhost:port',go:'Open URL',
        back:'Back',forward:'Forward',reload:'Reload',stop:'Stop loading',edit:'Edit address',retry:'Retry',
        hint:'Enter an address and press Return. Localhost refers to the DSH host, not this device.',
        mode:'Pages render locally. Assets and API requests use the host proxy.',
        blocked:'The script environment did not start. Reload or check browser security settings.',
        issue:'Page error',
        loading:'Loading through host…',network:'The host could not reach this page. Check the network, certificate and port.',
        invalid:'Enter a valid HTTP or HTTPS address.',timeout:'The host timed out. Try again.',large:'Page or resource too large.',
        format:'This format cannot be displayed.',busy:'Host busy. Try again later.',restricted:'Cross-site private network access or restricted destination blocked.',
        redirects:'Too many redirects.',host:'Host proxy',local:'Local rendering',missing:'Missing assets',denied:'DSH owner access required. Check your sign-in.',
      },
    }
    // Regular-weight glyphs stay self-contained on hosts without the icon sprite.
    const paths = {
      globe:'M14 8a6 6 0 1 1-12 0 6 6 0 1 1 12 0M2 8h12M8 2a2.25 6 0 1 0 0 12 2.25 6 0 1 0 0-12',
      back:'M10 4 6.7 7.3a1 1 0 0 0 0 1.4L10 12', forward:'M6 4l3.3 3.3a1 1 0 0 1 0 1.4L6 12',
      go:'M6.6 9.4a2.5 2.5 0 0 0 3.5 0l2.8-2.8a2.5 2.5 0 0 0-3.5-3.5l-.4.4M9.4 6.6a2.5 2.5 0 0 0-3.5 0L3.1 9.4a2.5 2.5 0 0 0 3.5 3.5l.4-.4',
      reload:'M14.5 8a6.5 6.5 0 1 1-1.9-4.6l1.9 1.8m0-3.7v3.7h-3.7', stop:'M2.5 2.5l11 11m0-11-11 11',
    }
    function Icon({name='globe',size,className,style}) {
      const chevron=name==='back'||name==='forward'
      const pixels=size??(chevron||name==='globe'?14:16)
      return h('svg',{width:pixels,height:pixels,className,style,viewBox:chevron?'1 1 14 14':'0 0 16 16',
        fill:'none',stroke:'currentColor',strokeWidth:pixels>16?1.3:1,strokeLinejoin:'round','aria-hidden':true},
        h('path',{d:paths[name],vectorEffect:'non-scaling-stroke'}))
    }
    function Panel({t,useTabInfo}) {
      // DSH keeps hidden tabs mounted. Only a removed tab or an unmount owns cancellation.
      const {tab:{signal:tabSignal}}=useTabInfo()
      const [url,setUrl]=useState(''),[error,setError]=useState(''),[pending,setPending]=useState(false)
      const [page,setPage]=useState(null),[progress,setProgress]=useState(null)
      const [issue,setIssue]=useState(''),[tab]=useState(randomId)
      const stack=useRef([]),index=useRef(-1),task=useRef(),input=useRef(),frame=useRef(),editing=useRef(false)
      const dispatch=useRef(), inflight=useRef(0), lifetime=useRef(), hops=useRef([]), ready=useRef('')
      const asset=(url,root,signal)=>load(url,root,signal,tab,{kind:'asset'})
      const current=()=>stack.current[index.current]||''
      function record(target,position) {
        if(position===undefined){
          stack.current.splice(index.current+1)
          if(current()!==target)stack.current.push(target)
          if(stack.current.length>100)stack.current.shift()
          index.current=stack.current.length-1
        } else {index.current=position;stack.current[position]=target}
      }
      function cancel() {
        task.current?.abort();task.current=null;setPending(false);setProgress(null);setUrl(current());setError('')
      }
      useEffect(()=>{
        if(tabSignal.aborted)return
        const message=e=>{void dispatch.current(e)}
        const close=()=>{
          window.removeEventListener('message',message)
          tabSignal.removeEventListener('abort',close)
          task.current?.abort();lifetime.current?.abort()
        }
        window.addEventListener('message',message)
        tabSignal.addEventListener('abort',close,{once:true})
        return close
      },[tabSignal])
      useEffect(()=>{
        if(tabSignal.aborted||!page?.nonce||pending||error)return
        const timeout=setTimeout(()=>{if(ready.current!==page.nonce)setIssue(t('blocked'))},10000)
        const clear=()=>clearTimeout(timeout)
        tabSignal.addEventListener('abort',clear,{once:true})
        return ()=>{tabSignal.removeEventListener('abort',clear);clear()}
      },[tabSignal,pending,error,page?.nonce,t])
      async function visit(raw,position,source,options={}) {
        if(tabSignal.aborted)return
        const target=resolveWeb(raw)
        task.current?.abort()
        setError('');setIssue('');setProgress(null);setUrl(raw);editing.current=false
        if(!target){setError('invalid');setPending(false);return}
        const controller=task.current=new AbortController()
        const {signal}=controller
        setPending(true)
        try {
          const doc=await load(target,source,signal,tab,{kind:'navigate',...options})
          const result=await buildPage(doc,asset,signal,(done,total)=>{if(!signal.aborted)setProgress({done,total})},randomId())
          if(signal.aborted)return
          // buildPage's CSS loader retains this signal. Hand it over to the
          // displayed page so cancelling address edits cannot disable it.
          lifetime.current?.abort();lifetime.current=controller;task.current=null
          record(doc.url,position)
          setPage({...result,url:doc.url,status:doc.status})
          if(!editing.current)setUrl(doc.url)
        }catch(e){
          if(!signal.aborted)setError(Object.hasOwn(dict.en,e.message)?e.message:'network')
        }finally{if(!signal.aborted){setPending(false);setProgress(null)}}
      }
      dispatch.current=async event=>{
        const m=event.data
        if(!page?.nonce||pending||error||m?.hb!==page.nonce||event.origin!=='null'||!event.source)return
        const outer=frame.current?.contentWindow
        if(!outer||!outer.length||event.source!==outer[0])return
        if(m.kind==='ready'){ready.current=page.nonce;setIssue(v=>v===t('blocked')?'':v);return}
        if(m.kind==='error') {setIssue(String(m.error||'').slice(0,140));return}
        const target=resolveWeb(m.url,page.url)
        if(!target)return
        if(m.kind==='navigate'){
          const now=Date.now()
          hops.current=hops.current.filter(when=>now-when<6000)
          if(hops.current.length>=5){setIssue(t('redirects'));return}
          hops.current.push(now)
          const opts=m.method==='POST' && m.body instanceof Uint8Array ? {method:'POST',body:base64(m.body),headers:m.headers}:{}
          void visit(target,undefined,page.url,opts);return
        }
        if(m.kind==='route'){
          if(new URL(target).origin!==new URL(page.url).origin||target===current())return
          record(target,m.replace?index.current:undefined)
          if(!editing.current)setUrl(target)
          return
        }
        if(m.kind!=='request'||!Number.isSafeInteger(m.id))return
        const reply=(value,transfer=[])=>event.source.postMessage({hb:page.nonce,id:m.id,...value},'*',transfer)
        const signal=lifetime.current.signal
        if(inflight.current>=32){reply({error:'busy'});return}
        inflight.current++
        try{
          const isAsset=['script','module','style','image'].includes(m.asset)
          const options=isAsset?{kind:'asset'}:{kind:'api',method:m.method,headers:m.headers}
          if(!isAsset&&m.body!=null){
            if(!(m.body instanceof Uint8Array)||m.body.length>1048576)throw Error('large')
            options.body=base64(m.body)
          }
          const result=await load(target,page.url,signal,tab,options)
          if(isAsset)checkAsset(result,m.asset)
          if(m.asset==='script'||m.asset==='module'){
            const code=await rewriteScript(new TextDecoder().decode(result.bytes),result.url,u=>asset(u,page.url,signal),[],m.asset==='module')
            result.bytes=new TextEncoder().encode(code);result.type='text/javascript'
          } else if(m.asset==='style'){
            const text=await page.css(new TextDecoder().decode(result.bytes),result.url)
            result.bytes=new TextEncoder().encode(text);result.type='text/css'
          }
          if(!signal.aborted)reply(result,[result.bytes.buffer])
        }catch(e){if(!signal.aborted)reply({error:e.message||'network'})}
        finally{inflight.current--}
      }
      const button=(name,onClick,disabled=false)=>h('button',{className:'lhb-tool',type:name==='go'?'submit':'button',
        title:t(name),'aria-label':t(name),disabled,onClick},h(Icon,{name}))
      const at=index.current
      const invalid=error==='invalid'&&!editing.current
      const warning=page&&!pending&&!error&&[page.status>=400?'HTTP '+page.status:'',page.failed?t('missing')+': '+page.failed:''].filter(Boolean).join(' · ')
      return h('section',{className:'lhb','aria-label':t('title')},h('style',null,css),
        h('form',{className:'lhb-toolbar','aria-label':t('title'),onSubmit:e=>{e.preventDefault();input.current.blur();void visit(url)}},
          button('back',error?cancel:()=>visit(stack.current[at-1],at-1),pending||(error?!page:at<1)),
          button('forward',()=>visit(stack.current[at+1],at+1),at+1>=stack.current.length||pending),
          pending?button('stop',cancel):button('reload',()=>visit(current(),at),at<0),
          h('div',{className:'lhb-address'},h('input',{ref:input,value:url,placeholder:t('address'),'aria-label':t('address'),
            'aria-invalid':invalid||undefined,'aria-describedby':invalid?`lhb-error-${tab}`:undefined,
            spellCheck:false,autoCapitalize:'none',autoComplete:'off',inputMode:'url',enterKeyHint:'go',maxLength:8192,
            onFocus:e=>e.target.select(),onChange:e=>{editing.current=true;setUrl(e.target.value)},
            onKeyDown:e=>{e.stopPropagation();if(e.key==='Escape'&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229){cancel();e.target.blur()}}}),
            button('go',undefined,!url.trim()))),
        h('div',{className:'lhb-screen','aria-busy':pending},
          !pending && !error && page ? h('iframe',{key:page.nonce,ref:frame,title:t('title'),sandbox:frameSandbox,referrerPolicy:'no-referrer',
            srcDoc:page.src,onFocus:()=>{editing.current=false;setUrl(current())}}) :
            h('div',{className:'lhb-message'},error?
              h('div',{className:'lhb-notice'},
                h('span',{role:'alert',id:`lhb-error-${tab}`},t(error)),
                h('button',{type:'button',className:'lhb-action',onClick:()=>error==='invalid'?input.current.focus():visit(url)},t(error==='invalid'?'edit':'retry'))) :
              h('span',{role:'status'},t(pending?'loading':'hint')),
              !error&&!pending&&h('span',{className:'lhb-hint'},t('mode')),
              pending&&progress&&h('span',{'aria-hidden':true},`${progress.done} / ${progress.total}`)),
          pending&&h('progress',{'aria-label':t('loading'),value:progress?.done,max:progress?.total})),
        issue&&!pending&&!error&&h('details',{className:'lhb-issue',open:issue===t('blocked')},h('summary',null,t('issue')),issue),
        h('footer',{title:t('mode')},h(Icon,{size:14}),h('span',null,`${t('host')} · ${t('local')}`),
          warning&&h('span',{className:'lhb-warning',role:'status'},warning)))
    }
    return {
      inject:['slots','sidebarRightTabs','locale'],
      apply(ctx) {
        ctx.effect(()=>ctx.locale.register(ns,dict))
        const t=ctx.locale.bind(ns)
        const title=()=>t('title')
        ctx.effect(()=>ctx.sidebarRightTabs.register({id,kind:'local-host-browser',title,multiple:true,keepMounted:true,
          guide:[{id:'open',order:15,title,description:()=>t('description'),icon:Icon}]}))
        const name='sidebar.right.pane.tab'
        ctx.slots.inject(name,()=>ctx.slots.register({name,key:id,locale:ns},Panel))
        const label='sidebar.right.pane.tab.title'
        ctx.slots.inject(label,()=>ctx.slots.register({name:label,key:id,locale:ns},({t})=>h(React.Fragment,null,h(Icon,{size:14}),t('title'))))
      },
    }
  },
})
