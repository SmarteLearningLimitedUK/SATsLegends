import {createHash} from 'node:crypto';
import {createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, openSync, closeSync, rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {resolve, join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const deviceTypes = {
  compact: 'com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation',
  mini: 'com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini',
  reference: 'com.apple.CoreSimulator.SimDeviceType.iPhone-12',
  large: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro-Max',
  'ipad-mini': 'com.apple.CoreSimulator.SimDeviceType.iPad-mini-A17-Pro',
  'ipad-large': 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M4-16GB',
};

export function selectRuntime(runtimes, requested = 'latest', deviceType) {
  const available = runtimes.filter(r => r.isAvailable && r.identifier.includes('.iOS-') &&
    (!deviceType || r.supportedDeviceTypes?.some(d => d.identifier === deviceType)));
  if (requested !== 'latest') return available.find(r => r.version === requested) ?? null;
  return available.sort((a, b) => b.version.localeCompare(a.version, undefined, {numeric: true}))[0] ?? null;
}

export function verifyStarts(r) {
  const alive = run => run.alive === true && run.frames?.length > 0 &&
    run.frames.some(frame => Number.isSafeInteger(frame.bytes) && frame.bytes >= 260000 &&
      Number.isFinite(frame.seconds) && frame.seconds > 0 && /^[0-9a-f]{64}$/.test(frame.sha256));
  return r.restarts?.length === 3 && r.restarts.every((item,idx)=>item.attempt===idx+1 && alive(item));
}
const delay = seconds => new Promise(done=>setTimeout(done,seconds*1000));
const counts = s => Object.fromEntries(Object.entries({
  launched:/application did finish|AppDelegate|SceneDelegate/i, capacitor:/capacitor/i, webReady:/WebView loaded|didFinishNavigation/i,
  swiftCalls:/To Native|TO JS/i, active:/didBecomeActive|willEnterForeground/i, jsError:/javascript error|uncaught|referenceerror|syntaxerror|typeerror/i,
  webProcess:/WebContent Process|com.apple.WebKit.WebContent/i,
  webExit:/webContentProcessDidTerminate|web process (?:crashed|terminated)|WebProcessProxy.*terminate/i,
  launchFailure:/watchdog|jetsam|0x8badf00d|didFailProvisionalNavigation|failed to load resource|termination reason/i,
  media:/AVAsset|AVPlayer|AVFoundation/i, store:/StoreKit/i
}).map(([k,rx])=>[k,s.split('\n').filter(l=>rx.test(l)).length]));

async function hash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

async function main() {
  if (process.platform !== 'darwin') throw Error('Native tests require a Mac with Xcode. No simulated success on Windows.');
  const profile = process.env.QA_DEVICE || 'reference';
  if (!deviceTypes[profile]) throw Error('Unknown device profile.');
  const scope = process.env.QA_SCOPE;
  if (scope !== 'relaunch') throw Error('Unknown test scope.');
  const manifest = JSON.parse(readFileSync(process.env.QA_CANDIDATE_MANIFEST || 'variants/matharia/release/device-qa-candidate.json', 'utf8'));
  if ((profile !== 'mini' || process.env.QA_IOS !== '27.2' ||
      manifest.sha256 !== '285fd85f5ab307484d91dda036398f0b2a57cceb9f69bb8b8e85e0cef07a1b8a' ||
      manifest.internalTestingOnly !== false || manifest.closedBetaOnly !== false ||
      ['QA_GAMEPLAY_ACCESS_FIXTURE','MATHARIA_QA_ACCESS','MATHARIA_QA_ROUTE','SIMCTL_CHILD_MATHARIA_QA_ACCESS','SIMCTL_CHILD_MATHARIA_QA_ROUTE'].some(k => process.env[k]))) {
    throw Error('Cold launch QA requires the QA73 release candidate and a fresh, unmodified iPhone 13 mini simulator.');
  }
  const zip = resolve(process.env.CANDIDATE_ZIP || '');
  if (!process.env.CANDIDATE_ZIP || !existsSync(zip)) throw Error('Download the pinned candidate first.');
  const out = resolve(`qa-artifacts/native-device-qa/${profile}`);
  mkdirSync(out, {recursive: true});
  const work = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'matharia-device-qa-'));
  const candidateRoot = join(work, 'candidate');
  mkdirSync(candidateRoot);
  const result = {profile, requestedDeviceType: deviceTypes[profile], requestedRuntime: process.env.QA_IOS || 'latest',
    scope, candidateSha256: manifest.sha256, ciCommit: process.env.GITHUB_SHA, ciRun: process.env.GITHUB_RUN_ID,
    startedAt: new Date().toISOString(), status: 'running', phase: 'candidate-verification', physicalDeviceVerified: false,
    limitations: ['Simulator does not establish hardware performance, haptics, real payment or Apple sign-in correctness.',
      'Screenshots require visual review; this suite does not automatically certify all text contrast or animation frames.',
      'Three independent Release starts, without UI automation. File size flags uniformly blank captures. Inspect content separately.']};
  const save = () => writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  const run = (command, args, {cwd = candidateRoot, log, allowed = false, timeout = 720000} = {}) => {
    const fd = log ? openSync(join(out, log), 'w') : null;
    let p;
    try { p = spawnSync(command, args, {cwd, encoding: 'utf8', timeout, killSignal:'SIGKILL', maxBuffer: 64 * 1024 * 1024,
      stdio: fd === null ? 'pipe' : ['ignore', fd, fd]}); }
    finally { if (fd !== null) closeSync(fd); }
    if (p.error || p.status !== 0) {
      if (!allowed) {
        console.error(log ? readFileSync(join(out, log), 'utf8').split('\n').slice(-65).join('\n') : p.stderr?.slice(-5000));
        throw Error(`${command} ${args[0]} failed (${p.status}); see ${log || 'output'}`);
      }
    }
    return {status: p.status, stdout: p.stdout?.trim() || '', stderr: p.stderr || ''};
  };
  let device;
  
  save();
  try {
    if (!/^[a-f0-9]{64}$/.test(manifest.sha256) || manifest.bundleId !== 'com.smartelearning.satslegends' || await hash(zip) !== manifest.sha256) throw Error('Candidate identity/checksum mismatch.');
    run('python3', ['-c', `import sys,zipfile,pathlib,stat
with zipfile.ZipFile(sys.argv[1]) as z:
 for i in z.infolist():
  p=pathlib.PurePosixPath(i.filename)
  assert not p.is_absolute() and '..' not in p.parts and '\\\\' not in i.filename and not stat.S_ISLNK(i.external_attr>>16)
 z.extractall(sys.argv[2])`, zip, candidateRoot]);
    const candidate = JSON.parse(readFileSync(join(candidateRoot, 'MATHARIA-CANDIDATE.json'), 'utf8'));
    if (candidate.sourceGitHead !== manifest.sourceGitHead || candidate.minimumIOS !== '16.4' || candidate.bundleId !== manifest.bundleId) throw Error('Candidate provenance mismatch.');
    const native = join(candidateRoot, 'variants/matharia/native/ios/App');
    const project = join(native, 'App.xcodeproj/project.pbxproj');
    if (await hash(project) !== candidate.nativeProjectSha256) throw Error('Native project checksum mismatch.');
    const publicRoot = join(native, 'App/public');
    if (Object.keys(candidate.webFiles).length < 500) throw Error('Incomplete candidate.');
    for (const [relative, expected] of Object.entries(candidate.webFiles)) {
      const file = resolve(publicRoot, relative);
      if (!file.startsWith(publicRoot + '/') || await hash(file) !== expected) throw Error(`Web checksum mismatch: ${relative}`);
    }
    result.verifiedWebFiles = Object.keys(candidate.webFiles).length;
    result.phase = 'simulator-discovery';
    result.xcode = run('xcodebuild', ['-version']).stdout;
    const inventory = {
      runtimes: JSON.parse(run('xcrun', ['simctl', 'list', 'runtimes', '--json']).stdout).runtimes,
      deviceTypes: JSON.parse(run('xcrun', ['simctl', 'list', 'devicetypes', '--json']).stdout).devicetypes,
    };
    writeFileSync(join(out, 'simulator-inventory.json'), JSON.stringify(inventory, null, 2));
    result.minimumIOS164RuntimeAvailable = !!selectRuntime(inventory.runtimes, '16.4');
    const runtime = selectRuntime(inventory.runtimes, result.requestedRuntime, deviceTypes[profile]);
    const type = inventory.deviceTypes.find(t => t.identifier === deviceTypes[profile]);
    if (!runtime || !type) {
      result.status = 'unavailable';
      result.reason = !runtime ? 'Requested iOS runtime is not installed; no substitute counted as passed.' : 'Requested device type is unavailable; no substitute counted as passed.';
      save();
      throw Error(result.reason);
    }
    result.runtime = runtime;
    result.device = type;
    result.phase = 'native-compilation'; save();
    run('plutil',['-lint',project]);
    const derived = join(work,'DerivedData');
    run('xcodebuild',['-project',join(native,'App.xcodeproj'),'-scheme','App','-configuration','Release',
      '-sdk','iphonesimulator','-destination','generic/platform=iOS Simulator','-derivedDataPath',derived,
      'CODE_SIGNING_ALLOWED=YES','CODE_SIGNING_REQUIRED=YES','CODE_SIGN_IDENTITY=-',
      'CODE_SIGN_STYLE=Manual','DEVELOPMENT_TEAM=','build'],{log:'build.log'});
    const app = join(derived,'Build/Products/Release-iphonesimulator/App.app');
    run('codesign',['--verify','--deep','--strict',app]);
    if(!run('codesign',['-d','--verbose=4',app]).stderr.includes('Signature=adhoc')) throw Error('Simulator signature unavailable.');
    result.simulatorAdHocSignatureVerified=true;
    const prop = key => run('plutil',['-extract',key,'raw','-o','-',join(app,'Info.plist')]).stdout;
    if (prop('CFBundleIdentifier') !== manifest.bundleId || prop('MinimumOSVersion') !== '16.4' || prop('DTSDKName') !== 'iphonesimulator27.2') throw Error('Simulator app has wrong identity, minimum OS or SDK.');
    result.configuration='Release';
    result.phase='simulator-boot';
    const sim=(...args)=>run('xcrun',['simctl',...args],{timeout:240000});
    device=sim('create','Matharia cold launch',type.identifier,runtime.identifier).stdout;
    if(!/^[a-f0-9-]{36}$/i.test(device)) throw Error('Unknown simulator.');
    sim('boot',device);
    sim('bootstatus',device,'-b');
    sim('install',device,app);
    result.phase='launch';
    result.restarts=[];
    for (let i=1;i<=3;i++){
      const item={attempt:i,startedAt:new Date().toISOString(),frames:[],alive:false};
      result.restarts.push(item); save();
      const started=Date.now();
      const launch=sim('launch',device,manifest.bundleId).stdout;
      const pid=Number(launch.match(/:\s*(\d+)\s*$/)?.[1]);
      if (!Number.isSafeInteger(pid)||pid<=1) throw Error('No App process.');
      const alive=()=>{const p=spawnSync('ps',['-p',String(pid),'-o','comm='],{encoding:'utf8',timeout:15000});return p.status===0 && p.stdout.includes('App.app/App');};
      const path=join(out,'screenshots');mkdirSync(path,{recursive:true});
      for (const mark of [24,70,125,180]) {
        await delay(Math.max(0,mark-(Date.now()-started)/1000));
        const name='launch-'+i+'-'+mark+'.png', image=join(path,name);
        sim('io',device,'screenshot',image);
        const bytes=readFileSync(image).length;
        const frame={name,seconds:(Date.now()-started)/1000,bytes,sha256:await hash(image)};
        item.frames.push(frame);
        item.alive=alive();
        save();console.log('Release startup',i,frame.name,frame.seconds,frame.bytes,item.alive);
        if(!item.alive || (bytes>=260000 && mark>=70))break;
      }
      // Only fixed counters leave this throwaway simulator. No device logs or app data.
      const diag=run('xcrun',['simctl','spawn',device,'log','show','--last','5m','--style','compact','--predicate','process == "App" AND processIdentifier == '+pid],{allowed:true,timeout:30000});
      item.eventCounts=diag.status===0?counts(diag.stdout):null;
      save();
      if (item.alive) sim('terminate',device,manifest.bundleId);
      await delay(6);
    }
    result.phase='evidence';
    if (!verifyStarts(result)) throw Error('Release failed to survive and produce substantive frames on all three starts.');
    result.status='passed';
  } catch (error) {
    if (result.status !== 'unavailable') result.status = 'failed';
    result.error = error.message;
    process.exitCode = 1;
  } finally {
    if (device) {
      save();
      run('xcrun', ['simctl', 'shutdown', device], {allowed: true, timeout:45000});
      run('xcrun', ['simctl', 'delete', device], {allowed: true, timeout:45000});
    }
    result.finishedAt = new Date().toISOString();
    save();
    console.log(JSON.stringify(result, null, 2));
    rmSync(work, {recursive: true, force: true});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
