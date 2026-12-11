const http=require('http');
const pino=require('pino');
const QR=require('qrcode');
const B=require('@whiskeysockets/baileys');
const {default:makeWASocket,DisconnectReason,initAuthCreds,BufferJSON,proto,fetchLatestBaileysVersion,makeCacheableSignalKeyStore,downloadMediaMessage,Browsers}=B;
const SB=process.env.SB_URL, ANON=process.env.SB_ANON, TOK=process.env.DEVICE_TOKEN;
const log=pino({level:'warn'});
async function rpc(fn,args){
  const r=await fetch(SB+'/rest/v1/rpc/'+fn,{method:'POST',headers:{apikey:ANON,Authorization:'Bearer '+ANON,'Content-Type':'application/json'},body:JSON.stringify({p_token:TOK,...args})});
  const t=await r.text(); if(!r.ok) throw new Error(fn+' '+r.status+' '+t.slice(0,200)); return t?JSON.parse(t):{};
}
http.createServer((q,s)=>{s.writeHead(200,{'content-type':'text/plain'});s.end('ok');}).listen(process.env.PORT||3000);
let status='starting';
const labels=new Map(); // jid -> {chat,group}
const gcache=new Map();
async function loadAuth(){
  const all=await rpc('wk_ba_all',{});
  const cache={}; for(const k in all){ cache[k]=JSON.parse(all[k],BufferJSON.reviver); }
  const pend={}; let timer=null;
  const flush=async()=>{timer=null; const it=pend_take(); if(Object.keys(it).length) try{await rpc('wk_ba_set',{p_items:it});}catch(e){console.error('save',e.message); Object.assign(pend,it);} };
  const pend_take=()=>{const o={};for(const k of Object.keys(pend)){o[k]=pend[k];delete pend[k];}return o;};
  const put=(k,v)=>{ if(v==null){delete cache[k];pend[k]=null;} else {cache[k]=v;pend[k]=JSON.stringify(v,BufferJSON.replacer);} if(!timer) timer=setTimeout(flush,1500); };
  const creds=cache.creds||initAuthCreds();
  const keys={get:async(type,ids)=>{const o={};for(const id of ids){let v=cache[type+'-'+id]; if(v&&type==='app-state-sync-key') v=proto.Message.AppStateSyncKeyData.fromObject(v); o[id]=v;}return o;},
    set:async(d)=>{for(const t in d)for(const id in d[t])put(t+'-'+id,d[t][id]);}};
  return {creds,keys,saveCreds:async()=>put('creds',creds),flush};
}
let cur=null, off=false, starting=false;
async function setQr(img,st,want){status=st; try{const r=await rpc('wk_qr_set',{p_img:img,p_status:st,p_want:want===undefined?null:want}); return r;}catch(e){console.error('qr',e.message);} return null;}
async function goOff(){ off=true; try{ if(cur){ try{await cur.logout();}catch(e){} try{cur.end(undefined);}catch(e){} cur=null; } }catch(e){} await rpc('wk_ba_reset',{}).catch(()=>{}); await setQr(null,'off',false); }
async function tick(){ // every 15s: heartbeat and on/off control
  try{
    const r=await rpc('wk_qr_ping',{});
    const want=!(r&&r.want===false);
    if(!want && !off) await goOff();
    else if(want && off){ off=false; status='starting'; start(); }
  }catch(e){console.error('tick',e.message);}
}
function text(m){const x=m.message||{};
  return x.conversation||x.extendedTextMessage?.text||x.imageMessage?.caption||x.videoMessage?.caption||x.documentMessage?.caption||
   (x.imageMessage?'📷 صورة':x.videoMessage?'🎥 فيديو':x.audioMessage?'🎤 رسالة صوتية':x.documentMessage?('📄 '+(x.documentMessage.fileName||'ملف')):x.stickerMessage?'استيكر':'')||'';}
async function chatLabel(sock,m){
  const jid=m.key.remoteJid; const grp=jid.endsWith('@g.us');
  let chat;
  if(grp){ if(!gcache.has(jid)){try{gcache.set(jid,(await sock.groupMetadata(jid)).subject);}catch{gcache.set(jid,jid.split('@')[0]);}} chat=gcache.get(jid); }
  else if(m.key.fromMe){ const prev=labels.get(jid); chat=(prev&&prev.chat)||jid.split('@')[0]; } // his own sends must not rename the chat to his own pushName
  else chat=m.pushName||jid.split('@')[0];
  const sender=grp?(m.pushName||(m.key.participant||'').split('@')[0]):null;
  labels.set(jid,{chat,grp}); return {chat,sender,grp};
}
async function handle(sock,m){
  if(!m.message||!m.key||m.key.remoteJid==='status@broadcast'||m.key.remoteJid.endsWith('@newsletter')) return;
  const x=m.message;
  if(x.viewOnceMessage||x.viewOnceMessageV2||x.viewOnceMessageV2Extension) return; // boundary: no view-once
  const pm=x.protocolMessage;
  const ts=Number(m.messageTimestamp||Date.now()/1000)*1000;
  if(pm&&pm.type===0){ // sender deleted for everyone (incoming only, as before)
    if(m.key.fromMe) return;
    const l=labels.get(m.key.remoteJid)||await chatLabel(sock,m);
    await rpc('wk_ingest',{p_items:[{uid:'wq-del-'+pm.key.id,chat:l.chat,sender:l.sender||null,body:'🚫 رسالة اتمسحت',kind:'deleted',ts,group:!!l.grp,app:'wa',jid:m.key.remoteJid}]}); return; }
  if(pm) return;
  const body=text(m); if(!body) return;
  const l=await chatLabel(sock,m); const uid='wq-'+m.key.id;
  const sender=m.key.fromMe?'أنا':l.sender; // own sends are stored with this marker so the platform can count replies
  await rpc('wk_ingest',{p_items:[{uid,chat:l.chat,sender,body,ts,group:l.grp,app:'wa',jid:m.key.remoteJid}]});
  if(!m.key.fromMe) pullSoon(sock);
  const mt=x.imageMessage?['image',x.imageMessage]:x.videoMessage?['video',x.videoMessage]:x.audioMessage?['voice',x.audioMessage]:x.documentMessage?['doc',x.documentMessage]:null;
  if(mt){ try{
    const sz=Number(mt[1].fileLength||0); if(sz>9e6) return;
    const buf=await downloadMediaMessage(m,'buffer',{},{logger:log,reuploadRequest:sock.updateMediaMessage});
    await rpc('wk_put_file',{p_uid:'wqf-'+m.key.id,p_kind:mt[0],p_mime:mt[1].mimetype||'',p_name:mt[1].fileName||'',p_ts:ts,p_b64:buf.toString('base64'),p_msg_uid:uid});
  }catch(e){console.error('media',e.message);} }
}
// history import: store older messages the phone sends us (text only, no media)
async function importHist(sock,messages){
  let n=0;
  for(const m of (messages||[])){
    try{
      if(!m.message||!m.key||!m.key.remoteJid) continue;
      const j=m.key.remoteJid; if(j==='status@broadcast'||j.endsWith('@newsletter')) continue;
      const x=m.message;
      if(x.viewOnceMessage||x.viewOnceMessageV2||x.viewOnceMessageV2Extension) continue;
      if(x.protocolMessage) continue;
      const body=text(m); if(!body) continue;
      const ts=Number(m.messageTimestamp||0)*1000; if(!ts) continue;
      const l=await chatLabel(sock,m);
      const sender=m.key.fromMe?'أنا':l.sender;
      await rpc('wk_ingest',{p_items:[{uid:'wq-'+m.key.id,chat:l.chat,sender,body,ts,group:!!l.grp,app:'wa',jid:j}]});
      n++; histN++;
    }catch(e){console.error('hist',e.message);}
  }
  return n;
}
let histRunning=false, lastPullAt=0, histTimer=null, histN=0;
function pullSoon(sock){ clearTimeout(histTimer); histTimer=setTimeout(()=>{ if(Date.now()-lastPullAt>30*60e3){ lastPullAt=Date.now(); pullOlder(sock); } },120000); }
async function pullOlder(sock){ // best effort: ask the phone for older messages per chat, a few rounds
  if(histRunning||off||cur!==sock) return; histRunning=true;
  try{
    for(let round=0;round<4;round++){
      let anchors=[]; try{anchors=await rpc('wk_anchor',{});}catch(e){console.error('anchor',e.message);break;}
      if(!anchors.length) break;
      let any=false;
      for(const a of anchors){
        if(off||cur!==sock) throw new Error('session-changed'); // release the lock so a reconnect can pull again
        try{
          const before=histN; // wk_stats needs a web session, the device token cannot read it
          await sock.fetchMessageHistory(50,{remoteJid:a.jid,id:String(a.uid).replace(/^wq-/,''),fromMe:false},Number(a.ts));
          await new Promise(r=>setTimeout(r,20000)); // give the phone time to answer
          if(histN>before) any=true;
        }catch(e){console.error('fetchHist',a.chat,e.message);}
        await new Promise(r=>setTimeout(r,3000));
      }
      if(!any) break;
    }
  }catch(e){console.error('pullOlder',e.message);}
  finally{ histRunning=false; lastPullAt=Date.now(); }
}
// outbox: send replies the admin queued (gated by wk.cfg.send_on, never retried)
let obRunning=false;
async function outboxTick(sock){
  if(obRunning||off||cur!==sock) return; obRunning=true;
  try{
    for(let i=0;i<3;i++){
      let row=null;
      try{ row=await rpc('wk_outbox_claim',{}); }catch(e){ console.error('outbox-claim',e.message); break; }
      if(!row||!row.id) break;
      let jid=row.jid;
      if(jid==='self'){ const me=(sock.user&&sock.user.id)||''; jid=String(me).split(':')[0].split('@')[0]+'@s.whatsapp.net'; }
      try{
        const sent=await sock.sendMessage(jid,{text:row.body});
        const mid=(sent&&sent.key&&sent.key.id)||'';
        await rpc('wk_outbox_done',{p_id:row.id,p_msg_id:mid});
        if(mid&&row.chat!=='__self__'){
          await rpc('wk_ingest',{p_items:[{uid:'wq-'+mid,chat:row.chat,sender:'أنا',body:row.body,ts:Date.now(),group:String(jid).endsWith('@g.us'),app:'wa',jid}]}).catch(()=>{});
        }
        console.error('outbox-sent',row.id,row.chat,mid);
      }catch(e){
        const m=String((e&&e.message)||e).slice(0,300);
        console.error('outbox-fail',row.id,m);
        await rpc('wk_outbox_fail',{p_id:row.id,p_error:m}).catch(()=>{});
      }
      await new Promise(r=>setTimeout(r,4000)); // human pacing between sends
    }
  }catch(e){ console.error('outbox',e.message); }
  obRunning=false;
}
setInterval(()=>{ if(cur&&!off) outboxTick(cur).catch(()=>{}); },5000);
let fails=0;
async function start(){
  if(off) return; if(cur){ try{cur.end(undefined);}catch(e){} cur=null; }
  let a; try{a=await loadAuth();}catch(e){console.error('auth',e.message); setTimeout(start,15000); return;}
  const {version}=await fetchLatestBaileysVersion().catch(()=>({version:undefined}));
  const sock=makeWASocket({version,auth:{creds:a.creds,keys:makeCacheableSignalKeyStore(a.keys,log)},logger:log,browser:Browsers.ubuntu('Chrome'),printQRInTerminal:false,syncFullHistory:false,markOnlineOnConnect:false,generateHighQualityLinkPreview:false});
  cur=sock;
  sock.ev.on('creds.update',a.saveCreds);
  sock.ev.on('connection.update',async u=>{
    if(off||cur!==sock) return;
    if(u.qr){ const img=await QR.toDataURL(u.qr,{margin:2,width:320}); await setQr(img,'qr'); }
    if(u.connection==='open'){ fails=0; await setQr(null,'connected');
      try{ const as=await rpc('wk_anchor',{}); for(const a of (as||[])){ if(a&&a.jid&&a.chat&&!labels.has(a.jid)) labels.set(a.jid,{chat:a.chat,grp:String(a.jid).endsWith('@g.us')}); } }catch(e){console.error('labels',e.message);}
      setTimeout(()=>pullOlder(sock),45000); }
    if(u.connection==='close'){
      const code=u.lastDisconnect?.error?.output?.statusCode;
      if(code===DisconnectReason.loggedOut){ off=true; cur=null; await rpc('wk_ba_reset',{}).catch(()=>{}); await setQr(null,'off',false); }
      else { const fast=(code===408||code===515||code===DisconnectReason.restartRequired||code===DisconnectReason.timedOut); await setQr(null,'reconnecting'); setTimeout(start,fast?1500:Math.min(60000,3000*(++fails))); }
    }});
  sock.ev.on('messages.upsert',async({messages,type})=>{ if(type!=='notify'&&type!=='append')return; for(const m of messages){ if(type==='append'&&!(m&&m.key&&m.key.fromMe))continue; try{await handle(sock,m);}catch(e){console.error('msg',e.message);} } });
  sock.ev.on('messaging-history.set',async({messages,syncType})=>{ if(off||cur!==sock) return; try{const n=await importHist(sock,messages); if(n)console.error('history-import',syncType,n);}catch(e){console.error('history',e.message);} });
}
setInterval(tick,15000);
process.on('unhandledRejection',e=>console.error('unh',e&&e.message));
(async()=>{ try{ const r=await rpc('wk_qr_ping',{}); if(r&&r.want===false){ off=true; await setQr(null,'off',false); return; } }catch(e){} start(); })();
