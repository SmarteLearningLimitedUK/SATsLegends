import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync, openSync, closeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve, join} from 'node:path';
import {IOS_APP_ID, IOS_BUNDLE_ID, IOS_TEAM_ID, NATIVE_PROJECT, signingConfiguration, connectToken, nextBuild, exportOptions} from './ios-testflight-config.mjs';
import {subscriptionConfiguration, verifyLiveSubscriptions} from './subscription-config.mjs';

// Apply the project entitlement only to the disposable archive. Distribution
// must be signed by Apple for this team and the exported app must still carry it.
function checkAppleEntitlements(signed, team, bundle) {
  const grants = signed?.['com.apple.developer.applesignin'];
  return {
    appleSignIn: Array.isArray(grants) && grants.length===1 && grants[0]==='Default',
    appIdentifier: signed?.['application-identifier']===team+'.'+bundle,
    teamIdentifier: signed?.['com.apple.developer.team-identifier']===team,
    nonDebuggable: (signed?.['get-task-allow']??false)===false
  };
}
function expectedAppleSignIn(request) {
  const grants = request?.['com.apple.developer.applesignin'];
  return Array.isArray(grants) && grants.length===1 && grants[0]==='Default' &&
    Object.keys(request).length===1;
}

const mode = process.argv[2];
if (process.argv.length !== 3 || !['--simulator','--upload'].includes(mode)) throw Error('Use --simulator or --upload.');
if (process.platform !== 'darwin') throw Error('Native compilation requires the macOS runner.');
const release = JSON.parse(readFileSync(new URL('../release/candidate.json', import.meta.url), 'utf8'));
if (!/^[a-f0-9]{64}$/.test(release.sha256) || release.bundleId !== IOS_BUNDLE_ID || release.minimumIOS !== '16.4') throw Error('Invalid candidate manifest.');
const zipPath = resolve(process.env.CANDIDATE_ZIP || '');
if (!process.env.CANDIDATE_ZIP || !existsSync(zipPath)) throw Error('Download the pinned candidate first.');
const out = resolve('qa-artifacts/ios-matharia', mode.slice(2));
mkdirSync(out,{recursive:true});
const work = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(),'matharia-native-'));
const nativeRoot = join(work,'candidate');
mkdirSync(nativeRoot);

function run(command,args,{cwd=nativeRoot,log,timeout=1800000,env=process.env}={}) {
  // Keep raw tool logs in the disposable workspace for the signing job.
  const logRoot = mode === '--upload' ? work : out;
  const fd = log ? openSync(join(logRoot,log),'w') : null;
  env = Object.fromEntries(Object.entries(env).filter(([key])=>!key.startsWith('ASC_')));
  let result;
  try {result = spawnSync(command,args,{cwd,env,encoding:'utf8',timeout,killSignal:'SIGKILL',maxBuffer:32*1024*1024,
    stdio:log?['ignore',fd,fd]:'pipe'});}
  finally {if (fd !== null) closeSync(fd);}
  if (result.error || result.status !== 0) {
    if (log) console.error(readFileSync(join(logRoot,log),'utf8').split('\n').slice(-65).join('\n'));
    else console.error((result.stderr || '').slice(-4000));
    throw Error(`${command} ${args[0]} failed (${result.error?.code || `exit ${result.status}`}; timeout ${timeout/1000}s); inspect ${log || 'the step output'}.`);
  }
  return result.stdout?.trim() || '';
}
// Prepare the existing iOS draft using only this upload. Never replace another selection,
// change the release choice, submit for review or change any TestFlight membership.
async function selectReleaseBuild(api, proof) {
  const {appleBuildId, appId, bundleId, version, build} = proof;
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  if (appId!=='6825120444' || bundleId!=='com.smartelearning.satslegends' || version!=='1.0' ||
      !uuid.test(appleBuildId) || !/^\d{1,4}\.\d{1,2}\.\d{1,2}$/.test(build) ||
      proof.candidateSha256!=='139dddc62c17ed3dd2c495e40002347eb87f5d026431f82e301b229bf068d694' ||
      proof.standardAccess!==true || proof.internalTestingOnly!==false ||
      proof.signedIPAVerified!==true || proof.uploadCommandSucceeded!==true ||
      proof.processingState!=='VALID') throw Error('Missing verified release evidence.');
  const response = await api(`/v1/builds/${appleBuildId}?include=app,preReleaseVersion`);
  const binary = response.data;
  const app = response.included?.find(x=>x.type==='apps' && x.id===appId);
  const train = response.included?.find(x=>x.type==='preReleaseVersions' &&
    x.id===binary?.relationships?.preReleaseVersion?.data?.id);
  if (app?.attributes?.bundleId!==bundleId || binary?.relationships?.app?.data?.id!==appId ||
      binary.type!=='builds' || binary.id!==appleBuildId || binary.attributes?.version!==build ||
      train?.attributes?.platform!=='IOS' || train.attributes.version!==version)
    throw Error('Unexpected Apple app, build or version.');
  const info = binary.attributes;
  if (info.processingState!=='VALID' || info.expired!==false ||
      info.buildAudienceType!=='APP_STORE_ELIGIBLE' || info.usesNonExemptEncryption!==false ||
      !/^16\.4(?:\.0)?$/.test(info.minOsVersion)) throw Error('Review build eligibility, minimum OS and export information in App Store Connect.');
  const versions = await api(`/v1/apps/${appId}/appStoreVersions?limit=200`);
  const match = versions.data.filter(x=>x.type==='appStoreVersions' &&
    x.attributes?.platform==='IOS' && x.attributes.versionString===version);
  if (versions.links?.next || match.length!==1 || !uuid.test(match[0].id)) throw Error('Expected one iOS 1.0 record.');
  const v = match[0].attributes;
  if ((v.appVersionState ?? v.appStoreState)!=='PREPARE_FOR_SUBMISSION') throw Error('Expected a version still in preparation.');
  const link = `/v1/appStoreVersions/${match[0].id}/relationships/build`;
  const target = {type:'builds',id:appleBuildId};
  const selected = data => data?.type===target.type && data.id===target.id;
  const before = await api(link);
  if (selected(before?.data)) return 'already-selected';
  if (before?.data!==null) throw Error('Build selection is occupied or could not be read. Nothing replaced.');
  // PATCH only a blank build relationship. A failed response is never retried as another write.
  await api(link,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:target})});
  if (!selected((await api(link))?.data)) throw Error('Apple has not confirmed the selection. Verify before retrying.');
  return 'selected-and-verified';
}


// Only the disposable runner's Matharia simulator is inspected. Keep termination
// reasons and symbols, never the full system log, environment or raw crash files.
function launchDiagnostics(device,kind,pid) {
  const report = {kind,pid,crashes:[],events:[]};
  const home=process.env.HOME;
  const redact=x=>String(x||'').replace(/(?:https?|file):\S+|\b[\w.-]+@\S+|[A-Za-z0-9+/=_-]{40,}/g,'[omitted]').slice(0,560);
  const inspect=dir=>{
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir).filter(n=>/^(?:App|Matharia)[-_].*\.ips$/i.test(n)).sort().slice(-7)) {
      try {
        const raw=readFileSync(join(dir,file),'utf8');
        const d=JSON.parse(raw.slice(raw.indexOf('\n')+1));
        if(d.procName!=='App' || d.bundleInfo?.CFBundleIdentifier!==IOS_BUNDLE_ID || (pid && String(d.pid)!==String(pid)))continue;
        const reasons=d.termination?.reasons||[];
        const thread=d.threads?.find(t=>t.triggered)??d.threads?.[d.faultingThread??0];
        const summary={pid:d.pid,exception:d.exception?.type,signal:d.exception?.signal,
          namespace:d.termination?.namespace,code:d.termination?.code,
          reason:[d.termination?.indicator,...reasons].filter(Boolean).map(redact).slice(0,5),
          main:d.threads?.[0]?.frames?.slice(0,36).map(f=>redact(f.symbol||d.usedImages?.[f.imageIndex]?.name)),
          fault:thread?.frames?.slice(0,15).map(f=>redact(f.symbol||d.usedImages?.[f.imageIndex]?.name))};
        report.crashes.push(summary);
        console.log(kind+' app exit: '+JSON.stringify({exception:summary.exception,code:summary.code,reason:summary.reason}).slice(0,600));
      }catch{}
    }
  };
  try {
    const predicate='(process == "SpringBoard" OR process == "runningboardd" OR process == "ReportCrash" OR process == "watchdogd" OR process == "frontboardd") AND (eventMessage CONTAINS[c] "'+IOS_BUNDLE_ID+'" OR eventMessage CONTAINS "App['+(pid||'?')+']")';
    const logs=spawnSync('xcrun',['simctl','spawn',device.udid,'log','show','--last','6m','--style','compact','--predicate',predicate],
      {encoding:'utf8',timeout:70000,maxBuffer:10*1024*1024,killSignal:'SIGKILL'});
    report.events=(logs.stdout||'').split('\n').filter(l=>
      /termination|exited|watchdog|exception|crash|launch failed|process died|0x8badf00d|jetsam|failure|kill|signal/i.test(l)
      && !/secret|token|cookie|authorization|password|keychain/i.test(l)).slice(-28).map(redact);
    if(logs.error)report.logStatus=logs.error.code;
  }catch{}
  try {
    inspect(join(home,'Library/Logs/DiagnosticReports'));
    inspect(join(home,'Library/Logs/DiagnosticReports/Retired'));
    inspect(join(home,'Library/Developer/CoreSimulator/Devices',device.udid,'data/Library/Logs/CrashReporter'));
  }catch{}
  writeFileSync(join(out,kind+'-diagnostics.json'),JSON.stringify(report,null,2)+'\n');
  console.log(kind+' exit diagnostics: '+report.crashes.length+' matching incidents, '+report.events.length+' filtered system events.');
}


// A *failed* first launch may be reproduced once in LLDB to get a useful
// symbolicated stack. A debugger launch can never count as a passing test.
function reproduceLaunchFailure(device,kind) {
  const record={kind,scope:'Only the failed Matharia simulator app, stack frames only.'};
  const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('ASC_')));
  const command=(file,args,timeout)=>spawnSync(file,args,{cwd:nativeRoot,env:environment,encoding:'utf8',killSignal:'SIGKILL',timeout,maxBuffer:8*1024*1024});
  const sim=(args,timeout)=>command('xcrun',['simctl',...args],timeout);
  let child;
  try {
    const check=sim(['get_app_container',device.udid,IOS_BUNDLE_ID,'app'],35000);
    const installed=check.stdout?.trim();
    if(check.status!==0||!installed?.endsWith('/App.app')||!existsSync(join(installed,'App')) ||
        plist(join(installed,'Info.plist'),'CFBundleIdentifier')!==IOS_BUNDLE_ID) return;
    const launched=sim(['launch','--wait-for-debugger',device.udid,IOS_BUNDLE_ID],110000);
    const pid=launched.stdout?.match(/:\s*(\d+)\s*$/)?.[1];
    record.started=Boolean(pid);
    if(!pid||launched.status!==0)return;
    child=pid;
    const target=command('ps',['-p',pid,'-o','comm='],10000).stdout?.trim();
    if(!target?.endsWith('/App.app/App') || !(target.toLowerCase().includes(device.udid.toLowerCase()) || target.includes(installed.split('/').slice(-2).join('/')+'/App'))) {record.identityMismatch=true;return;}
    const args=['lldb','--batch','--no-lldbinit','-p',pid];
    // LLDB discovers the image and its dSYM from the simulator process.
    args.push('-o','process continue','-k','thread backtrace -c 90','-k','thread backtrace all -c 10','-o','thread backtrace -c 90');
    const trace=command('xcrun',args,210000);
    record.exit=trace.status;record.error=trace.error?.code;
    record.stack=(String(trace.stdout||'')+'\n'+String(trace.stderr||'')).split('\n')
      .filter(l=>/(frame #|stop reason|thread #|^error:|^warning:|EXC_BAD_ACCESS|SIGSEGV|stack overflow|failed to attach|exited with status|process exited)/i.test(l)
        && !/authorization|token=|cookie|password|secret|private key|bearer/i.test(l))
      .map(l=>l.replace(/0x[0-9a-f]{7,}/gi,'<addr>').replace(/https?:\S+|\S+@\S+|[A-Za-z0-9+/=_-]{56,}/g,'[omitted]').slice(0,380)).slice(0,220);
    for(const line of record.stack.filter(l=>/stop reason|EXC_BAD_ACCESS|SIGSEGV|error:|frame #(?:[0-9]|1[0-4]):/.test(l)).slice(0,18))console.log(kind+' diagnostic '+line);
  }catch{record.diagnosticUnavailable=true;}
  finally{
    if(child)sim(['terminate',device.udid,IOS_BUNDLE_ID],35000);
    writeFileSync(join(out,kind+'-launch-stack.json'),JSON.stringify(record,null,2)+'\n');
  }
}

async function hash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}
const plist = (path,key) => run('plutil',['-extract',key,'raw','-o','-',path]);
const requiredSdk = '26.5';
const result = {app:'Matharia',appId:IOS_APP_ID,bundleId:IOS_BUNDLE_ID,minimumIOS:'16.4',
  candidateSha256:release.sha256,sourceGitHead:release.sourceGitHead,ciCommit:process.env.GITHUB_SHA,
  ciRun:process.env.GITHUB_RUN_ID,createdAt:new Date().toISOString(),scope:mode.slice(2)};
const save = () => writeFileSync(join(out,'result.json'),JSON.stringify(result,null,2)+'\n');

try {
  if (await hash(zipPath) !== release.sha256) throw Error('Candidate checksum mismatch.');
  // Reject traversal/symlink entries before extracting this exact checksum-pinned package.
  run('python3',['-c',`import sys,zipfile,pathlib,stat
with zipfile.ZipFile(sys.argv[1]) as z:
 for i in z.infolist():
  p=pathlib.PurePosixPath(i.filename)
  assert not p.is_absolute() and '..' not in p.parts and '\\\\' not in i.filename
  assert not stat.S_ISLNK(i.external_attr>>16)
 z.extractall(sys.argv[2])`,zipPath,nativeRoot]);
  const candidate = JSON.parse(readFileSync(join(nativeRoot,'MATHARIA-CANDIDATE.json'),'utf8'));
  if (candidate.internalTestingOnly !== false || candidate.closedBetaOnly !== false ||
      candidate.allGamesUnlockedForReview !== false || release.closedBetaOnly !== false ||
      release.internalTestingOnly !== false || release.nativeLaunchEvidence !== undefined ||
      !/^[a-f0-9]{64}$/.test(release.sourceFingerprint) || candidate.sourceFingerprint !== release.sourceFingerprint)
    throw Error('Expected the pinned standard-access Matharia release, with fresh simulator checks.');
  result.standardAccess = true;
  result.sourceFingerprint = candidate.sourceFingerprint;
  result.buildConfiguration = 'Release';
  if (candidate.bundleId !== IOS_BUNDLE_ID || candidate.minimumIOS !== '16.4') throw Error('Wrong native candidate identity.');
  if (candidate.sourceGitHead !== release.sourceGitHead) throw Error('Candidate source provenance mismatch.');
  const subscriptions = subscriptionConfiguration(nativeRoot);
  // The CI checkout contains scripts/catalog only; native source stays in the
  // private checksum-pinned candidate rather than requiring public source files.
  const expectedSubscriptions = JSON.parse(readFileSync(new URL('../release/subscriptions.json', import.meta.url), 'utf8'));
  if (JSON.stringify(subscriptions) !== JSON.stringify(expectedSubscriptions)) throw Error('Candidate subscription configuration is stale.');
  const project = join(nativeRoot,NATIVE_PROJECT,'project.pbxproj');
  if (await hash(project) !== candidate.nativeProjectSha256) throw Error('Native source hash mismatch.');
  const pbx = readFileSync(project,'utf8');
  if ((pbx.match(/IPHONEOS_DEPLOYMENT_TARGET = 16\.4;/g)||[]).length !== 4 ||
      (pbx.match(/PRODUCT_BUNDLE_IDENTIFIER = com\.smartelearning\.satslegends;/g)||[]).length !== 2) throw Error('Native identity or minimum OS mismatch.');
  const config = JSON.parse(readFileSync(join(nativeRoot,'variants/matharia/native/ios/App/App/capacitor.config.json'),'utf8'));
  if (config.appId !== IOS_BUNDLE_ID || config.appName !== 'Matharia' || config.server?.url) throw Error('Candidate must contain the locally bundled Matharia app.');
  const publicRoot = join(nativeRoot,'variants/matharia/native/ios/App/App/public');
  const webFiles = Object.entries(candidate.webFiles);
  if (webFiles.length < 500) throw Error('Candidate web manifest is incomplete.');
  for (const [relative,expected] of webFiles) {
    const file = resolve(publicRoot,relative);
    if (!file.startsWith(publicRoot+'/') || await hash(file) !== expected) throw Error(`Web asset failed verification: ${relative}`);
  }
  result.verifiedWebFiles = webFiles.length;
  const xcode = run('xcodebuild',['-version']);
  result.xcode = xcode;
  const sdk = mode === '--simulator' ? 'iphonesimulator' : 'iphoneos';
  result.sdkVersion = run('xcrun',['--sdk',sdk,'--show-sdk-version']);
  if (result.sdkVersion !== requiredSdk) throw Error(`iOS SDK ${requiredSdk} is required. Found ${result.sdkVersion}.`);
  console.log(`Verified candidate and ${webFiles.length} web files. ${xcode.replaceAll('\n','; ')}`);

  if (mode === '--simulator') {
    const derived = join(work,'DerivedData');
    run('xcodebuild',['-project',NATIVE_PROJECT,'-scheme','App','-configuration','Release',
      '-sdk','iphonesimulator','-destination','generic/platform=iOS Simulator','-derivedDataPath',derived,
      'CODE_SIGNING_ALLOWED=YES','CODE_SIGNING_REQUIRED=YES','CODE_SIGN_IDENTITY=-',
      'CODE_SIGN_STYLE=Manual','DEVELOPMENT_TEAM=','build'],{log:'build.log'});
    const app = join(derived,'Build/Products/Release-iphonesimulator/App.app');
    // Match the existing simulator QA project's ad hoc signature. No signing
    // credentials are present in this job. Distribution signing is separate.
    run('codesign',['--verify','--deep','--strict',app]);
    const simSignature=spawnSync('codesign',['-d','--verbose=4',app],{encoding:'utf8',timeout:30000});
    if(simSignature.status!==0 || !simSignature.stderr.includes('Signature=adhoc'))throw Error('Simulator signature unavailable.');
    result.simulatorAdHocSignatureVerified=true;
    const info = join(app,'Info.plist');
    if (plist(info,'CFBundleIdentifier') !== IOS_BUNDLE_ID || plist(info,'MinimumOSVersion') !== '16.4' ||
        plist(info,'DTSDKName') !== `iphonesimulator${requiredSdk}`) throw Error('Simulator app has wrong identity, minimum OS or SDK.');
    result.nativeCompiled = true; save();
    console.log('Native compilation passed; discovering simulator devices.');
    const devices = Object.entries(JSON.parse(run('xcrun',['simctl','list','devices','available','--json'])).devices)
      .filter(([runtime])=>runtime.endsWith(`.iOS-${requiredSdk.replaceAll('.','-')}`)).flatMap(([,items])=>items);
    result.devices = [];
    for (const kind of ['iPad','iPhone']) {
      // Prefer a standard display on shared virtual Macs. Both device families
      // still require a real boot, installation, launch and live app process.
      const family = devices.filter(d=>d.isAvailable && d.name.startsWith(kind));
      const preferred = kind === 'iPad' ? 'iPad (A16)' : 'iPhone 17';
      const device = family.find(d=>d.name===preferred)
        ?? family.find(d=>!/(Max|13-inch|Pro)/.test(d.name))
        ?? family[0];
      if (!device) throw Error(`No ${kind} simulator is available.`);
      const ownBoot = device.state !== 'Booted';
      let appLaunched = false, pid;
      const sim = (stage,args,timeout) => {
        console.log(`${kind}: ${stage} (${device.name}; timeout ${timeout/1000}s).`);
        result.simulatorStage = {kind,name:device.name,stage,startedAt:new Date().toISOString()}; save();
        return run('xcrun',['simctl',...args],{timeout});
      };
      const wait=ms=>new Promise(done=>setTimeout(done,ms));
      const waitForDevice=async()=>{
        result.simulatorStage={kind,name:device.name,stage:'wait for boot',startedAt:new Date().toISOString()};save();
        const started=Date.now(), bootLog=join(work,kind+'-startup.log');
        const fd=openSync(bootLog,'w');
        let proc;
        try{
          const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('ASC_')));
          proc=spawn('xcrun',['simctl','bootstatus',device.udid,'-b'],{cwd:nativeRoot,env,stdio:['ignore',fd,fd]});
        } finally {closeSync(fd);}
        console.log(kind+': waiting for simulator startup, maximum 12 minutes.');
        await new Promise((resolveBoot,rejectBoot)=>{
          let finished=false;
          const beat=setInterval(()=>console.log(kind+': still starting simulator ('+Math.floor((Date.now()-started)/1000)+'s).'),60000);
          const finish=error=>{
            if(finished)return;
            finished=true;clearInterval(beat);clearTimeout(timer);
            if(error)rejectBoot(error);else resolveBoot();
          };
          const timer=setTimeout(()=>{
            try{proc.kill('SIGKILL');proc.unref();}catch{}
            finish(Error(kind+' simulator did not finish starting in 12 minutes.'));
          },720000);
          proc.once('error',finish);
          proc.once('exit',(code,signal)=>finish(code===0?null:Error(kind+' simulator startup failed: '+String(signal||code))));
        });
        console.log(kind+': simulator boot completed in '+Math.floor((Date.now()-started)/1000)+'s.');
      };
      const stillAlive=()=>{
        const live=spawnSync('ps',['-p',pid,'-o','comm='],{encoding:'utf8',timeout:15000});
        return live.status===0 && live.stdout.includes('App.app/App');
      };
      try {
        if (ownBoot) sim('boot',['boot',device.udid],480000);
        await waitForDevice();
        // A fresh virtual device is still initialising WebKit and the compositor
        // at bootstatus. Start the system browser, without loading a URL, before
        // installing the app for its first launch. No app data is pre-populated.
        try {
          sim('initialise the simulator browser',['launch',device.udid,'com.apple.mobilesafari'],140000);
          await wait(20000);
          sim('close the simulator browser',['terminate',device.udid,'com.apple.mobilesafari'],65000);
        }catch{console.warn(kind+': system browser warm-up unavailable. Normal app checks still required.');}
        try {sim('initialise screenshot service',['io',device.udid,'screenshot',join(work,kind+'-system.png')],80000);}catch{}
        sim('install',['install',device.udid,app],300000);
        await wait(15000);
        const launched = sim('launch', ['launch',`--stdout=${join(out,kind+'-stdout.log')}`,`--stderr=${join(out,kind+'-stderr.log')}`,device.udid,IOS_BUNDLE_ID],180000);
        pid = launched.match(/:\s*(\d+)\s*$/)?.[1];
        if (!pid) throw Error(`No ${kind} launch PID.`);
        appLaunched = true;
        const start=Date.now();
        result.simulatorStage.stage='post-launch survival';save();
        await wait(20000);
        if(!stillAlive()) throw Error(kind+' exited during startup.');
        const shot=join(out,kind.toLowerCase()+'-native-launch.png');
        sim('capture app after launch',['io',device.udid,'screenshot',shot],120000);
        if (readFileSync(shot).length<10000) throw Error(kind+' simulator screenshot unavailable.');
        await wait(Math.max(5000,45000-(Date.now()-start)));
        if(!stillAlive()) throw Error(kind+' exited during screenshot or stability check.');
        // Intro playback and model loading can outlast the first screenshot
        // on the hosted simulator. Preserve both frames for visual inspection.
        await wait(Math.max(6000,78000-(Date.now()-start)));
        const settled=join(out,kind.toLowerCase()+'-native-settled.png');
        sim('capture after intro',['io',device.udid,'screenshot',settled],90000);
        if (readFileSync(settled).length<10000 || !stillAlive()) throw Error(kind+' did not survive the second screenshot.');
        const survivalSeconds=Math.floor((Date.now()-start)/1000);
        result.devices.push({name:device.name,kind,processSurvived:true,survivalSeconds,screenshotSha256:await hash(shot),settledSha256:await hash(settled)});
        save();console.log(kind+': app installed and survived launch, screenshot and '+survivalSeconds+'s stability check.');
      } catch(error) {
        const failure = {...result.simulatorStage,error:error.message};
        (result.simulatorFailures ||= []).push(failure); save();
        console.error(kind+': '+error.message);
        if(pid) {
          launchDiagnostics(device,kind,pid);
          if (!stillAlive()) reproduceLaunchFailure(device,kind);
        }
      } finally {
        if (ownBoot) {
          if (appLaunched && stillAlive()) {
            try {sim('terminate app',['terminate',device.udid,IOS_BUNDLE_ID],60000);}
            catch(error) {
              (result.simulatorCleanupWarnings ||= []).push({kind,name:device.name,error:error.message});save();
            }
          }
          try {sim('shutdown',['shutdown',device.udid],90000);}
          catch(error) {
            (result.simulatorCleanupWarnings ||= []).push({kind,name:device.name,error:error.message});save();
            console.warn(kind+': simulator cleanup failed or timed out.');
          }
        }
      }
    }
    if (result.simulatorFailures?.length || result.devices.length!==2)
      throw Error('Both simulator installs, post-screenshot process checks and at least 45 seconds of stability are required.');
    result.nativeCompiled = true;
    result.nativeInstallAndLaunchVerified = true;
    result.nativeGameplayVerified = false;
    result.nativeIOS164RuntimeVerified = false;
    result.scope = 'Native compilation, iPhone/iPad install, launch and process survival on runner runtimes. Screenshots require inspection. No native gameplay, StoreKit or iOS 16.4 runtime certification.';
    console.log('Native iPhone and iPad launch checks passed.');
  } else {
    const signing = signingConfiguration(process.env);
    const transientAppleError = error => ['TimeoutError','TypeError'].includes(error.name) || /HTTP (429|5\d\d)\b/.test(error.message);
    async function apple(path,options={},readAttempts=3) {
      const url = new URL(path,'https://api.appstoreconnect.apple.com');
      if (url.origin !== 'https://api.appstoreconnect.apple.com') throw Error('Unexpected Apple API origin.');
      const attempts = (options.method || 'GET') === 'GET' ? readAttempts : 1;
      for (let attempt=1; attempt<=attempts; attempt++) {
        try {
          const response = await fetch(url,{...options,headers:{Authorization:`Bearer ${connectToken(signing)}`,...options.headers},
            redirect:'error',signal:AbortSignal.timeout(35000)});
          if (!response.ok) throw Error(`Apple record check failed (HTTP ${response.status}).`);
          return response.status===204?null:await response.json();
        } catch (error) {
          if (attempt===attempts || !transientAppleError(error)) throw error;
          console.warn(`Temporary App Store Connect read failure on ${url.pathname}; retrying.`);
          await new Promise(done=>setTimeout(done,2000*attempt));
        }
      }
    }
    let appleApp;
    try {
      appleApp = (await apple(`/v1/apps/${IOS_APP_ID}`,{},1)).data;
    } catch (error) {
      if (!transientAppleError(error)) throw error;
      const filter = encodeURIComponent(IOS_BUNDLE_ID);
      const apps = await apple(`/v1/apps?filter[bundleId]=${filter}&fields[apps]=bundleId,name&limit=2`);
      appleApp = apps.data?.find(app=>app.id===IOS_APP_ID);
    }
    if (appleApp?.id !== IOS_APP_ID || appleApp.attributes?.bundleId !== IOS_BUNDLE_ID) throw Error('Live Apple app does not match the existing SATs Legends record.');
    result.appStoreConnectRecordVerified = true;
    try {
      const bundles = await apple('/v1/bundleIds?filter[identifier]='+encodeURIComponent(IOS_BUNDLE_ID)+'&limit=2');
      if (bundles.data.length!==1 || bundles.data[0].attributes.identifier!==IOS_BUNDLE_ID) throw Error('Check the Matharia signing identifier.');
      const caps = await apple('/v1/bundleIds/'+bundles.data[0].id+'/bundleIdCapabilities?limit=200');
      result.appleSignInEnabled = caps.data.some(x=>x.attributes.capabilityType==='SIGN_IN_WITH_APPLE');
      save();
    } catch (error) {
      console.warn('Bundle capability lookup unavailable. The signed entitlement check remains mandatory.');
    }
    if(result.appleSignInEnabled === false) throw Error('Sign in with Apple is unavailable on the selected bundle ID.');
    result.verifiedSubscriptionProducts = await verifyLiveSubscriptions(apple,subscriptions);
    result.subscriptionVerification = {mode:'live'};
    result.appleAppName = appleApp.attributes.name;
    let page = await apple(`/v1/builds?filter[app]=${IOS_APP_ID}&sort=-uploadedDate&limit=200&include=preReleaseVersion`);
    const latest = page.data?.[0], included = page.included || [];
    const preRelease = included.find(item=>item.id===latest?.relationships?.preReleaseVersion?.data?.id && item.type==='preReleaseVersions');
    const version = preRelease?.attributes?.version || '1.0';
    if (!/^\d{1,4}(\.\d{1,4}){1,2}$/.test(version)) throw Error('Current Apple marketing version needs review.');
    if (version !== '1.0') throw Error('Unexpected marketing version.');
    const builds = [...(page.data || [])];
    let pages = 1;
    while (page.links?.next) {
      if (++pages > 25) throw Error('Build history requires a larger explicit review.');
      page = await apple(page.links.next); builds.push(...(page.data || []));
    }
    const build = nextBuild(builds.map(item=>item.attributes.version),process.env.GITHUB_RUN_NUMBER,process.env.GITHUB_RUN_ATTEMPT);
    Object.assign(result,{version,build,internalTestingOnly:release.internalTestingOnly===true,uploadCommandSucceeded:false}); save();
    const keyPath = join(work,`AuthKey_${signing.keyId}.p8`),optionsPath = join(work,'ExportOptions.plist');
    writeFileSync(keyPath,signing.privateKey,{mode:0o600});
    writeFileSync(optionsPath,exportOptions(signing,{internalOnly:result.internalTestingOnly}).replace('<string>upload</string>','<string>export</string>'),{mode:0o600});
    let archive = join(work,'Matharia.xcarchive');
    const auth = ['-allowProvisioningUpdates','-authenticationKeyPath',keyPath,'-authenticationKeyID',signing.keyId,'-authenticationKeyIssuerID',signing.issuer];
    console.log(`Archiving Matharia ${version} (${build}) for existing app ${IOS_APP_ID}.`);
    const archiveRelease = signingAllowed => run('xcodebuild',['-project',NATIVE_PROJECT,'-scheme','App','-configuration','Release',
      '-destination','generic/platform=iOS','-archivePath',archive,...auth,
      `DEVELOPMENT_TEAM=${IOS_TEAM_ID}`,'CODE_SIGN_STYLE=Automatic','CODE_SIGNING_ALLOWED='+signingAllowed,
      `CURRENT_PROJECT_VERSION=${build}`,`PRODUCT_BUNDLE_IDENTIFIER=${IOS_BUNDLE_ID}`,`MARKETING_VERSION=${version}`,'archive'],{log:'archive.log'});
    // Prefer an automatic archive that contains the app target's full entitlements.
    try {
      archiveRelease('YES');
      result.archiveSigning = 'automatic';
    } catch (error) {
      const failure=readFileSync(join(work,'archive.log'),'utf8');
      if(!/no profiles for|no devices|no signing certificate|no account for team|no registered devices|requires a provisioning profile|failed to register bundle identifier|unable to find a valid signing identity/i.test(failure)) throw error;
      // The existing runner also supports signing during App Store export.
      // The final IPA has the same mandatory signature and entitlement checks in either case.
      console.log('Development profile unavailable on the runner. Trying automatic signing at distribution export.');
      archive=join(work,'MathariaExport.xcarchive');
      archiveRelease('NO');
      // Unsigned archives have no signature from which Xcode can inherit
      // Sign in with Apple. Stage only this project's requested entitlement.
      // The local signature is temporary and is never eligible for upload.
      const requested=join(nativeRoot,NATIVE_PROJECT,'..','App','App.entitlements');
      const grants=JSON.parse(run('plutil',['-convert','json','-o','-',requested]));
      if(!expectedAppleSignIn(grants)) throw Error('Unexpected capabilities in the app entitlement file.');
      const archiveApp=join(archive,'Products/Applications/App.app');
      const frameworks=join(archiveApp,'Frameworks');
      if (existsSync(frameworks)) {
        for (const name of readdirSync(frameworks)) {
          if (!/\.(?:framework|dylib)$/.test(name)) continue;
          run('codesign',['--force','--sign','-','--timestamp=none',join(frameworks,name)]);
        }
      }
      run('codesign',['--force','--sign','-','--timestamp=none','--generate-entitlement-der','--entitlements',requested,archiveApp]);
      const archivedGrants=join(work,'archive-entitlements.plist');
      run('codesign',['-d','--entitlements',archivedGrants,'--xml',archiveApp]);
      if (!expectedAppleSignIn(JSON.parse(run('plutil',['-convert','json','-o','-',archivedGrants])))) {
        throw Error('The temporary archive failed to preserve the Sign in with Apple entitlement.');
      }
      result.archiveAppleEntitlementVerified=true;
      console.log('Verified Sign in with Apple on the temporary archive. Apple distribution signing is still required.');
      result.archiveSigning='automatic-at-export';
    }
    save();
    const info = join(archive,'Products/Applications/App.app/Info.plist');
    for (const [key,expected] of [['CFBundleIdentifier',IOS_BUNDLE_ID],['CFBundleVersion',build],['CFBundleShortVersionString',version],['MinimumOSVersion','16.4'],['DTSDKName',`iphoneos${requiredSdk}`]]) {
      if (plist(info,key) !== expected) throw Error(`Archive ${key} mismatch.`);
    }
    result.archiveSdk = plist(info,'DTSDKName');
    result.nativeArchiveVerified = true; save();
    const exported = join(work,'export');
    run('xcodebuild',['-exportArchive','-archivePath',archive,'-exportPath',exported,'-exportOptionsPlist',optionsPath,...auth],{log:'export.log'});
    const ipas = readdirSync(exported).filter(file=>file.endsWith('.ipa'));
    if (ipas.length!==1) throw Error('Expected one signed Matharia IPA.');
    const ipa = join(exported,ipas[0]);
    const checked = join(work,'verified-ipa');
    run('ditto',['-x','-k',ipa,checked]);
    const exportedApp = join(checked,'Payload/App.app');
    const ipaInfo = join(exportedApp,'Info.plist');
    for (const [key,expected] of [['CFBundleIdentifier',IOS_BUNDLE_ID],['CFBundleVersion',build],['CFBundleShortVersionString',version],['MinimumOSVersion','16.4'],['DTSDKName',`iphoneos${requiredSdk}`]]) {
      if (plist(ipaInfo,key) !== expected) throw Error(`Exported IPA ${key} mismatch.`);
    }
    result.signedIPASdk = plist(ipaInfo,'DTSDKName');
    const shippedInfo = JSON.parse(run('plutil',['-convert','json','-o','-',ipaInfo]));
    if (shippedInfo.ITSAppUsesNonExemptEncryption !== false ||
        shippedInfo.CFBundleDisplayName !== 'Matharia' ||
        shippedInfo.MathariaSubscriptionProductIDs?.length !== subscriptions.products.length) {
      throw Error('Signed app metadata differs from the approved release inputs.');
    }
    result.releaseInfoVerified = true;
    run('codesign',['--verify','--strict',exportedApp],{log:'codesign.log'});
    const entFile=join(work,'signed-entitlements.plist');
    run('codesign',['-d','--entitlements',entFile,'--xml',exportedApp]);
    const signed = JSON.parse(run('plutil',['-convert','json','-o','-',entFile]));
    result.signedEntitlementChecks=checkAppleEntitlements(signed,IOS_TEAM_ID,IOS_BUNDLE_ID);
    save();
    const failed=Object.entries(result.signedEntitlementChecks).filter(([,passed])=>!passed).map(([key])=>key);
    if (failed.length) throw Error('Exported distribution entitlement checks failed: '+failed.join(', ')+'.');
    // Reject temporary or developer-local signatures, including any copy of
    // the ad hoc archive. Require an Apple-issued signature on the final IPA.
    run('codesign',['--verify','--strict','-R=anchor apple generic',exportedApp],{log:'distribution.log'});
    result.appleIssuedSignatureVerified=true;
    console.log('Verified Apple distribution signature, team, app identifier and Sign in with Apple on the exported IPA.');
    result.signInWithApple = true;
    save();
    const privacy=join(exportedApp,'PrivacyInfo.xcprivacy');
    run('plutil',['-lint',privacy]);
    const pd = JSON.parse(run('plutil',['-convert','json','-o','-',privacy]));
    const categories = ['EmailAddress','UserID','GameplayContent','PurchaseHistory','ProductInteraction','OtherDiagnosticData'];
    if (pd.NSPrivacyTracking!==false || pd.NSPrivacyCollectedDataTypes.length!==categories.length ||
        !categories.every(type=>pd.NSPrivacyCollectedDataTypes.some(entry=>entry.NSPrivacyCollectedDataType==='NSPrivacyCollectedDataType'+type && entry.NSPrivacyCollectedDataTypeLinked===true && entry.NSPrivacyCollectedDataTypeTracking===false)) ||
        !pd.NSPrivacyAccessedAPITypes.some(entry=>entry.NSPrivacyAccessedAPIType==='NSPrivacyAccessedAPICategorySystemBootTime' && entry.NSPrivacyAccessedAPITypeReasons.includes('35F9.1'))) throw Error('Privacy manifest mismatch.');
    if (pd.NSPrivacyTrackingDomains?.length !== 0 || !pd.NSPrivacyCollectedDataTypes.every(entry =>
      entry.NSPrivacyCollectedDataTypePurposes?.length === 1 &&
      entry.NSPrivacyCollectedDataTypePurposes[0] === 'NSPrivacyCollectedDataTypePurposeAppFunctionality'
    )) throw Error('Signed privacy purposes or tracking domains differ from the release questionnaire.');
    result.privacyManifestVerified = true;
    for(const [idx,sub] of subscriptions.products.entries())if(plist(ipaInfo,'MathariaSubscriptionProductIDs.'+idx)!==sub.id)throw Error('Unexpected product in signed IPA.');
    for(const [relative,expected] of webFiles) {
      if(await hash(join(exportedApp,'public',relative))!==expected)throw Error('Signed IPA differs from verified web bundle: '+relative);
    }
    result.signedWebFiles = webFiles.length;
    result.signedIPAVerified = true; save();
    console.log('Verified the signed IPA. Uploading through Apple altool.');
    run('xcrun',['altool','--upload-app','-f',ipa,'-t','ios','--apiKey',signing.keyId,'--apiIssuer',signing.issuer],{
      log:'upload.log',env:{...process.env,API_PRIVATE_KEYS_DIR:work}
    });
    result.uploadCommandSucceeded = true; save();
    console.log('Apple upload command succeeded; waiting for the uploaded build record.');
    for (let attempt=0; attempt<30; attempt++) {
      await new Promise(done=>setTimeout(done,20000));
      const uploaded = await apple(`/v1/builds?filter[app]=${IOS_APP_ID}&filter[version]=${encodeURIComponent(build)}&limit=1`);
      const record = uploaded.data?.[0];
      if (!record) continue;
      Object.assign(result,{appleBuildId:record.id,processingState:record.attributes.processingState,
        usesNonExemptEncryption:record.attributes.usesNonExemptEncryption,expired:record.attributes.expired}); save();
      if (result.processingState === 'VALID') break;
      if (['FAILED','INVALID'].includes(result.processingState)) throw Error(`Apple processing returned ${result.processingState}.`);
    }
    result.processingState ||= 'PENDING';
    // App Store release preparation only. Leave all TestFlight groups and review submissions unchanged.
    if (result.processingState==='VALID') {
      try {
        result.draftBuildSelection = await selectReleaseBuild(apple,result);
        console.log('App Store Connect iOS 1.0 build selection: '+result.draftBuildSelection+'.');
      } catch (error) {
        // The upload has succeeded. Never re-upload a binary to fix an Apple form.
        result.draftBuildSelection='verify-in-app-store-connect';
        const reason = /^(?:Apple record check failed|Missing verified release evidence|Review build eligibility|Expected one iOS|Unexpected Apple app|Expected a version|Build selection is occupied|Apple has not confirmed)/.test(error.message) ? error.message : 'Unable to confirm the selection with Apple.';
        console.warn('iOS 1.0 build selection: '+reason);
      }
      save();
    }
    console.log(`Uploaded ${version} (${build}). Apple processing: ${result.processingState}.`);
  }
  result.success = true; save();
} catch (error) {
  result.success = false; result.error = error.message; save(); throw error;
} finally {
  // Only this exact private temporary directory, created by mkdtemp above.
  rmSync(work,{recursive:true,force:true});
}
