// Simulator-only rendezvous. The in-app observer cannot advance until XCTest
// acknowledges the requested native gesture or framebuffer capture.
import {createServer} from 'node:http';
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
const [list, out, ready, device, input='xcuitest'] = process.argv.slice(2);
const games = JSON.parse(readFileSync(list, 'utf8'));
mkdirSync(out, {recursive:true});
const sessions = new Map();
for (const game of games) {
  const {id,key,title,island,route,practice,boss}=game;
  if(!/^(phone|tablet)-[a-z0-9_]+-(practice|[1-5]|quiz)$/.test(id)||sessions.has(id))throw Error('Invalid case ID');
  const row={id,input,key,title,route,device,name:id.split('-')[0],engine:'simulator',group:['','forest','forest','glacier','glacier','operations','ratio','ratio','ratio'][island],
    tier:practice?'practice':boss?'quiz':game.tier,completed:false,questions:0,taps:0,gestures:0,frames:[],flags:0,errors:[],outcome:'incomplete'};
  sessions.set(id,{row,game,seq:0,save:()=>writeFileSync(join(out,id+'.json'),JSON.stringify(row))});
}
function reply(res,status=200,data={ok:true}){
  if(!res.writableEnded)res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(status===204?'':JSON.stringify(data));
}
function deliver(s){
  if(!s.poll||!s.active)return;
  const res=s.poll;
  s.poll=null;
  reply(res,200,s.active.event);
}
function finish(s,msg){
  const {event:e,res,timer}=s.active, r=s.row;
  clearTimeout(timer);
  s.active=null;
  try {
    if(msg.error)throw Error(msg.error);
    if(e.type==='end'||e.shot===true){
      const bytes=Buffer.from(msg.image||'','base64');
      if(bytes.length<1024||bytes.readUInt16BE(0)!==0xffd8||bytes.readUInt16BE(bytes.length-2)!==0xffd9)throw Error('Missing native JPEG');
      const file=r.id+'-'+String(e.sequence).padStart(3,'0')+'.jpg';
      writeFileSync(join(out,file),bytes);
      if(e.type==='frame')r.frames.at(-1).shot=file;
      else r.endShot=file;
    }
    if(e.type==='end'){
      s.ended=true;
      const last=r.frames.at(-1);
      Object.assign(r,{taps:e.taps||0,outcome:e.outcome,error:e.error,result:e.result,live:e.live,viewport:e.viewport,last:e.last,stack:e.stack});
      if(input==='simulator-dom' && Number.isInteger(e.gestures))r.gestures=e.gestures;
      r.completed=!!(e.completed&&e.route===r.route&&r.taps>0&&(input==='simulator-dom'?e.input===input&&r.gestures>0:r.gestures>0)&&r.questions===e.questions&&
        r.frames.length===e.frames&&r.questions>0&&last?.phase==='result'&&last.shot&&last.glyphs>0&&
        r.frames.some(f=>f.phase==='question'&&f.shot&&f.glyphs>0)&&r.result?.trim()&&!r.errors.length&&
        (s.game.boss?r.questions===30&&e.outcome==='review':e.outcome==='victory'));
      console.log(r.id,r.completed?'finished':'incomplete',r.questions,'questions',r.gestures,'gestures',r.flags,'flagged frames',r.error||'');
    }else if(e.type!=='frame')r.gestures++;
    s.save();
    reply(res);
  }catch(error){
    r.errors.push(error.message);
    s.save();
    reply(res,422,{error:error.message});
    throw error;
  }
}
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://127.0.0.1');
    if(req.method==='GET'&&url.pathname==='/next'){
      const s=sessions.get(url.searchParams.get('id'));
      if(!s)return reply(res,404,{error:'Unknown case'});
      if(s.poll)reply(s.poll,204);
      s.poll=res;
      const timer=setTimeout(()=>{if(s.poll===res){s.poll=null;reply(res,204)}},600);
      res.on('close',()=>{clearTimeout(timer);if(s.poll===res)s.poll=null});
      deliver(s);
      return;
    }
    if(req.method!=='POST'||!['/done','/event'].includes(url.pathname))return reply(res,404,{});
    let bytes=0;
    const chunks=[];
    for await(const b of req){
      bytes+=b.length;
      if(bytes>12*1024*1024)throw Error('Oversized payload');
      chunks.push(b);
    }
    const e=JSON.parse(Buffer.concat(chunks).toString('utf8')), s=sessions.get(e.id);
    if(!s||s.ended)throw Error('No open case');
    if(url.pathname==='/done'){
      if(!s.active||s.active.event.sequence!==e.sequence||s.active.event.type!==e.type)throw Error('Mismatched acknowledgement');
      finish(s,e);
      return reply(res);
    }
    if(s.active||e.sequence!==s.seq+1||!['tap','drag','select','frame','end'].includes(e.type))throw Error('Out-of-sequence command');
    s.seq=e.sequence;
    if(e.type==='frame'){
      const {phase,label,text,glyphs,notes,viewport,scroll}=e;
      s.row.frames.push({phase,label,text,glyphs,notes,viewport,scroll});
      if(phase==='question')s.row.questions++;
      if(notes?.length)s.row.flags++;
      s.save();
      if(!e.shot)return reply(res);
    }
    const timer=setTimeout(()=>{
      try{finish(s,{error:'No native acknowledgement for '+e.type+' '+e.sequence})}catch(err){console.error(s.row.id,err.message)}
    },135000);
    s.active={event:e,res,timer};
    deliver(s);
  }catch(error){reply(res,400,{error:error.message})}
});
server.listen(17641,'127.0.0.1',()=>writeFileSync(ready,'ready'));
