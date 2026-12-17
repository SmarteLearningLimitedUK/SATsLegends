import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync, openSync, closeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve, join} from 'node:path';
import {IOS_APP_ID, IOS_BUNDLE_ID, NATIVE_PROJECT} from './ios-testflight-config.mjs';
import {subscriptionConfiguration} from './subscription-config.mjs';

const mode = process.argv[2];
if (process.argv.length !== 3 || mode !== '--simulator') throw Error('Simulator-only verification.');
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
  const fd = log ? openSync(join(out,log),'w') : null;
  let result;
  try {result = spawnSync(command,args,{cwd,env,encoding:'utf8',timeout,killSignal:'SIGKILL',maxBuffer:32*1024*1024,
    stdio:log?['ignore',fd,fd]:'pipe'});}
  finally {if (fd !== null) closeSync(fd);}
  if (result.error || result.status !== 0) {
    if (log) console.error(readFileSync(join(out,log),'utf8').split('\n').slice(-65).join('\n'));
    else console.error((result.stderr || '').slice(-4000));
    throw Error(`${command} ${args[0]} failed (${result.error?.code || `exit ${result.status}`}; timeout ${timeout/1000}s); inspect ${log || 'the step output'}.`);
  }
  return result.stdout?.trim() || '';
}
async function hash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}
const plist = (path,key) => run('plutil',['-extract',key,'raw','-o','-',path]);
const requiredSdk = '27.2';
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
  if (candidate.internalTestingOnly === true && release.internalTestingOnly !== true) throw Error('An internal review candidate must retain its internal-only export restriction.');
  if (candidate.closedBetaOnly === true && (release.closedBetaOnly !== true || release.internalTestingOnly === true)) throw Error('Closed-beta candidate must retain its explicit external closed-beta scope.');
  if (candidate.allGamesUnlockedForReview === true && release.internalTestingOnly !== true && !(candidate.closedBetaOnly === true && release.closedBetaOnly === true)) throw Error('An unlocked review bundle must be internal-only or explicitly scoped to a closed beta.');
  if (candidate.bundleId !== IOS_BUNDLE_ID || candidate.minimumIOS !== '16.4') throw Error('Wrong native candidate identity.');
  if (candidate.sourceGitHead !== release.sourceGitHead) throw Error('Candidate source provenance mismatch.');
  if ([candidate.internalTestingOnly,candidate.closedBetaOnly,candidate.allGamesUnlockedForReview].some(v=>v!==false)) throw Error('Expected a standard-access candidate.');
  result.standardAccess=true;
  result.buildConfiguration='Release';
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

  // Capture fresh evidence, even when the original beta has stored launch receipts.
  if (mode === '--simulator') {
    const derived = join(work,'DerivedData');
    run('xcodebuild',['-project',NATIVE_PROJECT,'-scheme','App','-configuration','Release',
      '-sdk','iphonesimulator','-destination','generic/platform=iOS Simulator','-derivedDataPath',derived,
      '-jobs','3','CODE_SIGNING_ALLOWED=NO','build'],{log:'build.log',timeout:720000});
    const app = join(derived,'Build/Products/Release-iphonesimulator/App.app');
    const info = join(app,'Info.plist');
    if (plist(info,'CFBundleIdentifier') !== IOS_BUNDLE_ID || plist(info,'MinimumOSVersion') !== '16.4' ||
        plist(info,'DTSDKName') !== `iphonesimulator${requiredSdk}`) throw Error('Simulator app has wrong identity, minimum OS or SDK.');
    result.nativeCompiled = true; save();
    console.log('Native compilation passed; discovering simulator devices.');
    const devices = Object.entries(JSON.parse(run('xcrun',['simctl','list','devices','available','--json'])).devices)
      .filter(([runtime])=>runtime.endsWith(`.iOS-${requiredSdk.replaceAll('.','-')}`)).flatMap(([,items])=>items);
    result.devices = [];
    result.captures = [];
    for (const kind of ['iPad']) {
      // Prefer a standard display on shared virtual Macs. Both device families
      // still require a real boot, installation, launch and live app process.
      const family = devices.filter(d=>d.isAvailable && d.name.startsWith(kind));
      const preferred = kind === 'iPad' ? 'iPad (A16)' : 'iPhone 17';
      const device = family.find(d=>d.name===preferred)
        ?? family.find(d=>!/(Max|13-inch|Pro)/.test(d.name))
        ?? family[0];
      if (!device) throw Error(`No ${kind} simulator is available.`);
      const ownBoot = device.state !== 'Booted';
      let appLaunched = false;
      const sim = (stage,args,timeout) => {
        console.log(`${kind}: ${stage} (${device.name}; timeout ${timeout/1000}s).`);
        result.simulatorStage = {kind,name:device.name,stage,startedAt:new Date().toISOString()}; save();
        return run('xcrun',['simctl',...args],{timeout});
      };
      try {
        if (ownBoot) sim('boot',['boot',device.udid],480000);
        sim('wait for boot',['bootstatus',device.udid,'-b'],720000);
        sim('install',['install',device.udid,app],480000);
        const launched = sim('launch',['launch',`--stdout=${join(out,kind+'-stdout.log')}`,`--stderr=${join(out,kind+'-stderr.log')}`,device.udid,IOS_BUNDLE_ID],180000);
        const pid = launched.match(/:\s*(\d+)\s*$/)?.[1];
        if (!pid) throw Error(`No ${kind} launch PID.`);
        appLaunched = true;
        await new Promise(done=>setTimeout(done,12000));
        const processName = run('ps',['-p',pid,'-o','comm='],{timeout:15000});
        if (!processName.includes('App.app/App')) throw Error(`${kind} app did not survive launch.`);
        // A surviving process alone does not prove the simulator rendered a frame.
        const capture = async label => {
          const file = `${kind.toLowerCase()}-native-${label}.png`;
          const path = join(out,file);
          rmSync(path,{force:true});
          sim('capture '+label,['io',device.udid,'screenshot',path],360000);
          const png = readFileSync(path);
          if (png.length < 33 || png.subarray(0,8).toString('hex') !== '89504e470d0a1a0a' ||
              png.toString('ascii',12,16) !== 'IHDR' || png.subarray(-12).toString('hex') !== '0000000049454e44ae426082') {
            throw Error(`${kind}: missing or incomplete ${label} screenshot.`);
          }
          const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
          const info = run('sips',['-g','pixelWidth','-g','pixelHeight',path],{timeout:90000});
          if (!width || !height || !info.includes('pixelWidth: '+width) || !info.includes('pixelHeight: '+height)) {
            throw Error(`${kind}: unreadable ${label} screenshot.`);
          }
          const processName = run('ps',['-p',pid,'-o','comm='],{timeout:20000});
          if (!processName.includes('App.app/App')) throw Error(`${kind} app closed during ${label}.`);
          result.captures.push({file,kind,width,height,bytes:png.length,sha256:await hash(path)});
          save();
        };
        await capture('launch');
        // Check a second time after the intro, including a cold WebKit launch.
        await new Promise(done=>setTimeout(done,44000));
        await capture('settled');
        // End only the process that this isolated simulator just launched.
        // The simulator is otherwise also trying to composite the animated
        // title screen while CoreSimulator tears down the guest on a busy VM.
        if (ownBoot) {
          try {
            const path = run('ps',['-p',pid,'-o','comm='],{timeout:20000}).trim();
            if (path.includes('/'+device.udid+'/') && path.endsWith('/App.app/App')) {
              process.kill(Number(pid),'SIGTERM');
              appLaunched=false;
            }
          } catch { /* Fall back to simctl for this bundle on this simulator. */ }
        }
        result.devices.push({name:device.name,kind,processSurvived:true});
        save(); console.log(kind+' app installed, running, two PNGs saved.');
      } catch(error) {
        result.simulatorFailure = {...result.simulatorStage,error:error.message}; save();
        throw error;
      } finally {
        if (ownBoot) {
          if (appLaunched) {
            try {sim('terminate app',['terminate',device.udid,IOS_BUNDLE_ID],60000);}
            catch(error) {
              (result.simulatorCleanupWarnings ||= []).push({kind,name:device.name,error:error.message}); save();
              console.warn(`${kind}: app termination failed; attempting simulator shutdown.`);
            }
          }
          try {sim('shutdown',['shutdown',device.udid],180000);}
          catch(error) {
            (result.simulatorCleanupWarnings ||= []).push({kind,name:device.name,error:error.message}); save();
            console.warn(`${kind}: simulator cleanup failed or timed out; validation results are retained.`);
          }
        }
      }
    }
    result.nativeCompiled = true;
    result.nativeInstallAndLaunchVerified = true;
    result.nativeGameplayVerified = false;
    result.nativeIOS164RuntimeVerified = false;
    result.scope = 'Isolated iPad installation, launch and screenshot. Visual inspection is separate.';
    console.log('Fresh iPad launch and capture passed.');
  }
  result.success = true; save();
} catch (error) {
  result.success = false; result.error = error.message; save(); throw error;
} finally {
  // Only this exact private temporary directory, created by mkdtemp above.
  rmSync(work,{recursive:true,force:true});
}
