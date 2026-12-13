// For layout QA on a booted iOS Simulator without XCTest's continuous video
// recorder. Each launch gets a fresh learner. Generated inputs are in-app
// events, never counted as native system gestures.
import {readFileSync,writeFileSync,existsSync,copyFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

export function collectEvent(row,e,game,file,output){
  if(e.id!==game.id||e.sequence!==row.events+1||e.input!=='simulator-dom'||
    !['frame','end'].includes(e.type))throw Error('Bad event identity or sequence');
  if(!Number.isInteger(e.gestures)||e.gestures<row.gestures)throw Error('Missing gesture record');
  row.gestures=e.gestures;
  let shot;
  if(e.shot||e.type==='end'){
    const jpeg=readFileSync(file+'.jpg');
    if(jpeg.length<1024||jpeg.readUInt16BE(0)!==0xffd8||jpeg.readUInt16BE(jpeg.length-2)!==0xffd9)throw Error('No valid simulator capture');
    shot=game.id+'-'+String(e.sequence).padStart(3,'0')+'.jpg';
    writeFileSync(join(output,shot),jpeg);
    row.screenshots++;
  }
  row.events++;
  if(e.type==='frame'){
    const {phase,label,text,glyphs,notes,viewport,scroll}=e;
    if(!Array.isArray(notes)||!viewport)throw Error('Incomplete measurement');
    if(phase==='question')row.questions++;
    if(notes.length)row.flags++;
    row.frames.push({phase,label,text,glyphs,notes,viewport,scroll,shot,supportEnabled:e.supportEnabled});
    return;
  }
  const last=row.frames.at(-1);
  Object.assign(row,{endShot:shot,taps:e.taps,outcome:e.outcome,result:e.result,error:e.error,viewport:e.viewport,live:e.live,last:e.last,stack:e.stack});
  row.completed=!!(e.completed&&!e.error&&e.route===game.route&&e.result?.trim()&&row.questions>0&&
    row.frames.length===e.frames&&e.questions===row.questions&&row.gestures>0&&e.taps>0&&
    last?.phase==='result'&&last.shot&&row.frames.some(f=>f.phase==='question'&&f.shot)&&
    row.frames.every(f=>(!f.notes.length||f.shot)&&f.viewport.width>0&&f.viewport.height>0&&
      (f.viewport.width>f.viewport.height)===(game.orientation==='landscape')&&
      (!['question','result'].includes(f.phase)||f.glyphs>0))&&
    (game.boss?row.questions===30&&e.outcome==='review':e.outcome==='victory'));
  if(!row.completed&&!row.error)row.error='Incomplete simulator evidence';
}

export async function playInstalled({run,app,device,out,manifest,cases,result,save,common}){
  if(process.platform!=='darwin'||!result.simulatorAdHocSignatureVerified||!result.simulatorUDID||result.simulatorUDID!==device)throw Error('No signed Simulator app');
  const bundleId=manifest.bundleId;
  const output=join(out,'through');
  mkdirSync(output,{recursive:true});
  result.phase='simulator-layout-playthroughs';
  result.directEvidence={};
  result.completedCases=0;
  save();
  run('xcrun',['simctl','install',device,app],{timeout:240000});
  let sandbox=run('xcrun',['simctl','get_app_container',device,bundleId,'data']).stdout;
  if(!sandbox||!sandbox.includes(device))throw Error('Unexpected simulator data container');
  let dir=join(sandbox,'Documents','through');
  const deadline=Date.now()+146*60000;
  const tablet=result.profile.startsWith('ipad');
  let recovered=0;
  const order=[...cases].sort((a,b)=>b.orientation.localeCompare(a.orientation));
  for (const game of order){
    if(tablet && game.orientation==='landscape' && !result.turnTest){
      run('xcrun',['simctl','terminate',device,bundleId],{allowed:true,timeout:30000});
      const turn=run('xcodebuild',[...common,'-only-testing:MathariaUITests/MathariaUITests/testTurnTablet',
        '-parallel-testing-enabled','NO','test-without-building'],{log:'turn.log',timeout:540000,allowed:true});
      result.turnTest={status:turn.status,error:turn.error};
      sandbox=run('xcrun',['simctl','get_app_container',device,bundleId,'data']).stdout;
      if(!sandbox.includes(device))throw Error('Lost simulator container after device turn');
      dir=join(sandbox,'Documents','through');
      save();
      run('xcrun',['simctl','io',device,'screenshot',join(output,'tablet-after-turn.png')],{timeout:20000,allowed:true});
    }
    if(Date.now()>deadline)break;
    const {id,key,route,title}=game;
    if(!/^(phone|tablet)-[a-z0-9_]+-(practice|[1-5]|quiz)$/.test(id))throw Error('Invalid simulator case');
    const row={id,key,route,title,tier:game.practice?'practice':game.boss?'quiz':game.tier,device:result.profile,name:id.split('-')[0],
      engine:'simulator',input:'simulator-dom',frames:[],flags:0,taps:0,gestures:0,screenshots:0,events:0,questions:0,errors:[],completed:false};
    const info=result.directEvidence[id]={id,bundleId,ended:false};
    const store=()=>{
      info.events=row.events;
      info.screenshots=row.screenshots;
      writeFileSync(join(output,id+'.json'),JSON.stringify(row));
    };
    try{
      // Give SpringBoard time to retire the previous scene before requesting
      // another portrait launch. Back-to-back --terminate-running-process
      // returned a PID with a black framebuffer and no app events on iPhone.
      if(!tablet && game!==order[0]){
        run('xcrun',['simctl','terminate',device,bundleId],{allowed:true,timeout:30000});
        await wait(1800);
      }
      const launch=()=>run('env',['SIMCTL_CHILD_MATHARIA_QA_GAME='+JSON.stringify(game),
        'SIMCTL_CHILD_MATHARIA_QA_ACCESS=unlocked','SIMCTL_CHILD_MATHARIA_IN_APP_QA=1',
        'SIMCTL_CHILD_MATHARIA_QA_ROUTE='+route,'xcrun','simctl','launch','--terminate-running-process',
        device,bundleId,'--matharia-native-ui-test'],{timeout:180000,allowed:true});
      let launched=launch();
      if(launched.status!==0 && recovered<2 && !existsSync(join(dir,id+'-001.json'))){
        // CoreSimulator may shut down mid-batch. Only retry a failed process
        // launch, never a move or a case that already produced measurements.
        recovered++;
        info.initialLaunchError=launched.error||launched.stderr.slice(-400);
        console.log('Checking device after launch failure',id,info.initialLaunchError);
        run('xcrun',['simctl','bootstatus',device,'-b'],{timeout:540000});
        const current=run('xcrun',['simctl','get_app_container',device,bundleId,'data']).stdout;
        if(current!==sandbox||existsSync(join(dir,id+'-001.json')))throw Error('Simulator changed or first attempt already produced events');
        launched=launch();
      }
      if(launched.status!==0)throw Error(launched.error||launched.stderr.slice(-400)||'Simulator launch failed');
      info.pid=Number(launched.stdout.match(/:\s*(\d+)\s*$/)?.[1]);
      if(!info.pid||!launched.stdout.includes(bundleId))throw Error('No simulator launch PID');
      let idle=Date.now()+260000;
      // Compare the display with WKWebView snapshots if capture stalls
      // during a pyramid transition. Never tap or advance the game here.
      const displayCheck=id==='phone-problem_pyramid-4';
      const captured=new Set();
      let lastEvent=Date.now();
      while(Date.now()<deadline&&Date.now()<idle&&row.events<1600){
        const file=join(dir,id+'-'+String(row.events+1).padStart(3,'0'));
        if(displayCheck&&row.events>0&&row.events<=16&&Date.now()-lastEvent>4000&&!captured.has(row.events)){
          captured.add(row.events);
          run('xcrun',['simctl','io',device,'screenshot',join(output,id+'-pending-'+row.events+'.png')],{timeout:10000,allowed:true});
        }
        if(!existsSync(file+'.json')){await wait(200);continue}
        const event=JSON.parse(readFileSync(file+'.json','utf8'));
        collectEvent(row,event,game,file,output);
        store();
        lastEvent=Date.now();
        if(displayCheck&&row.events<=16&&event.phase==='question'&&event.shot){
          run('xcrun',['simctl','io',device,'screenshot',join(output,id+'-display-'+row.events+'.png')],{timeout:10000,allowed:true});
        }
        if(event.type==='end'){info.ended=true;break}
        idle=Date.now()+130000;
      }
      if(!info.ended)throw Error('No final event from simulator');
      if(row.completed)result.completedCases++;
    }catch(err){
      row.completed=false;
      row.errors.push(err.message);
      run('xcrun',['simctl','io',device,'screenshot',join(output,id+'-error.png')],{timeout:20000,allowed:true});
    }
    store();
    console.log(id,row.completed?'complete':'unfinished',row.questions,'questions',row.gestures,'events',row.flags,'flagged',row.error||row.errors.join(', '));
    save();
  }
  const trace=join(sandbox,'Documents','matharia-simulator-trace.log');
  if(existsSync(trace))copyFileSync(trace,join(out,'gameplay-view.log'));
  if(result.completedCases!==cases.length)throw Error('Some simulator playthroughs are incomplete');
  result.status='passed';
  result.phase='simulator-layout-complete';
  save();
}
