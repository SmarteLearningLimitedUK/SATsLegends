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
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      String(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8')).inputs?.upload) !== 'false') throw Error('This test requires upload=false.');
  // Simulator-only, two-file compatibility delta. Do not edit or repackage the original archive.
  const plugin = join(nativeRoot,'variants/matharia/native/ios/App/App/MathariaServicesPlugin.swift');
  const beforeSha = 'b3ee9e22da927f50a18b88e127b305393b1f75dba62f20fe084e3c9e2226de18';
  const testedSha = 'f65a0aad04c0deed53103e11e52c5547f1a7fddc78dfd2c39f6adeeccaea029d';
  if (release.sha256 !== 'ade1292956832e752fc717fc9f01dd3c94bf4114451b0395f5d1ac8053bc89cb' ||
      await hash(plugin) !== beforeSha) throw Error('Unexpected Swift regression baseline.');
  const original = readFileSync(plugin,'utf8');
  const call = 'periodName(period.unit)';
  if (original.split(call).length !== 2) throw Error('Expected one reference.');
  const tested = original.replace(call,'self.' + call);
  if (createHash('sha256').update(tested).digest('hex') !== testedSha) throw Error('Swift regression delta mismatch.');
  writeFileSync(plugin,tested);
  if (await hash(plugin) !== testedSha) throw Error('Swift source write failed.');
  result.swiftSource = {beforeSha,testedSha,change:'Explicit instance reference in subscription period formatting'};
  result.archiveIsUnmodifiedBaseline = true;
  if ((pbx.match(/SWIFT_VERSION = 5\.0;/g)||[]).length !== 2) throw Error('Unexpected language configuration.');
  save();
  const appDelegate = join(nativeRoot,'variants/matharia/native/ios/App/App/AppDelegate.swift');
  const delegateBefore = '53785d9d55e942a241161010b161698901b1fe6edcb1443042055ffb3fe225e2';
  const delegateAfter = '1b72cca38f2d234057e378baa2753d18090c3b27441205befae8bb3e2cccb930';
  if (await hash(appDelegate)!==delegateBefore) throw Error('Unexpected delegate baseline.');
  const originalDelegate = readFileSync(appDelegate,'utf8');
  writeFileSync(appDelegate,originalDelegate.replace('@UIApplicationMain','@main'));
  if (await hash(appDelegate)!==delegateAfter) throw Error('Delegate hash mismatch.');
  result.appDelegate = {beforeSha:delegateBefore,testedSha:delegateAfter};
  save();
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
    if (await hash(plugin) !== testedSha) throw Error('Built plugin differs from expected source.');
    const log = readFileSync(join(out,'build.log'),'utf8');
    if (!log.includes('** BUILD SUCCEEDED **') || !log.includes('MathariaServicesPlugin.swift') ||
        !log.includes('-swift-version 5') || /implicit use of 'self'|\.swift:\d+:\d+: (warning|error):/i.test(log)) {
      throw Error('Check application Swift build diagnostics.');
    }
    result.swiftCompiler = run('xcrun',['swiftc','--version']).split('\n')[0];
    result.releaseSwift = {mode:5,swiftWarnings:0};
    save();
    const sdkPath = run('xcrun',['--sdk',sdk,'--show-sdk-path']);
    const products = join(derived,'Build/Products/Release-iphonesimulator');
    const flags = ['--sdk',sdk,'swiftc','-sdk',sdkPath,'-target','arm64-apple-ios16.4-simulator',
      '-I',products,'-F',join(products,'PackageFrameworks'),'-F',products,'-parse-as-library',
      '-whole-module-optimization','-O','-emit-object','-module-name','App'];
    // Include the compiler passes after type checking. Only report diagnostic
    // headers and keep the source, objects and scratch paths local to the VM.
    function compile(files,label,mode,opts=[]) {
      const obj=join(work,label+'.o');
      const res = spawnSync('xcrun',[...flags,'-swift-version',mode,...opts,...files,'-o',obj],{cwd:work,encoding:'utf8',timeout:220000});
      if (res.error || res.signal) throw Error('Swift compiler could not run.');
      const lines = res.stderr.split('\n').filter(l=>/^(?:\S+\.swift:\d+:\d+: |<unknown>: )?(?:error|warning): /.test(l))
        .map(l=>l.replace(/^.*\/([^/]+\.swift:\d+:\d+: )/,'$1').replaceAll(work,'<work>').slice(0,290));
      return {passed:res.status===0 && existsSync(obj),exitCode:res.status,diagnostics:[...new Set(lines)]};
    }
    const appFolder = join(nativeRoot,'variants/matharia/native/ios/App/App');
    const sources = readdirSync(appFolder).filter(f=>f.endsWith('.swift'));
    const appFiles=sources.map(f=>join(appFolder,f));

    result.scope='Swift compiler comparison only. No app launch was requested.';
    result.nativeInstallAndLaunchVerified=false;
    result.probes={};
    function adapt(source, variant = 'main') {
  const lines = [''].concat(source.split('\r\n'));
  if (lines.length !== 483) throw Error('Unexpected baseline length.');
  const indent = (start,end) => {for (let i=start;i<=end;i++) lines[i]='    '+lines[i];};
  lines[12] = '    // Capacitor reads registration metadata and invokes selectors on its own queue.\n'+lines[12].replace('public let','public nonisolated let');
  lines[13] = lines[13].replace('public let','public nonisolated let');
  lines[14] = lines[14].replace('public let','public nonisolated var').replace(' = [',' {\n        [');
  indent(15,26);
  lines[26]+='\n    }';
  lines[38] = lines[38].replace('override func','nonisolated override func');
  lines[39] = '        Task { @MainActor [weak self] in self?.observeTransactions() }\n    }\n\n    @MainActor private func observeTransactions() {\n        guard updateTask == nil else { return }\n'+lines[39].replace('Task { [','Task { @MainActor [');
  lines[45] = lines[45].replace('await MainActor.run { ','').replace(/ \}$/,'');
  lines[51] = lines[51].replace('private static','private nonisolated static');
  lines[53] = lines[53].replace('private func','private nonisolated func').replace('call: CAPPluginCall, operation: @escaping ()','call: sending CAPPluginCall,\n                                           operation: @escaping @Sendable ()');
  lines[56] = '        Task { @MainActor in\n            do {\n                let response: JSObject = try await withCheckedThrowingContinuation { reply in\n                    Self.parentGateQueue.async {\n                        do { reply.resume(returning: try operation()) }\n                        catch { reply.resume(throwing: error) }\n                    }\n                }';
  lines[57] = '                call.resolve(response)';
  lines[58] = lines[58].replace('catch','} catch');
  for (const n of [73,80,85,93,99,105,147,185,221,236,244]) {
    lines[n] = lines[n].replace('@objc func','@objc nonisolated func').replace('call: CAPPluginCall','call: sending CAPPluginCall');
  }
  for (const n of [110,245]) lines[n]=lines[n].replace('DispatchQueue.main.async {','Task { @MainActor');
  for (const n of [119,164]) lines[n]=lines[n].replace('private func','@MainActor private func');
  lines[174] = lines[174].replace('periodName(', 'self.periodName(');
  lines[327] = '    // Construct a private query per operation, keeping the Keychain identity unchanged.\n'+lines[327].replace('static let','static var').replace(' = [',' {\n        [');
  indent(328,332);
  lines[332] += '\n    }';
  if (variant === 'delivered') lines[53] = lines[53].replace('throws -> JSObject', 'throws -> sending JSObject');
  return lines.slice(1).join('\n').replaceAll('\n','\r\n');
}
    for(const mode of ["main","delivered"]) {
      const dir=join(work,mode);
      mkdirSync(dir);
      const proposal=join(dir,'MathariaServicesPlugin.swift');
      writeFileSync(proposal,adapt(original,mode));
      const hashProposal=await hash(proposal);
      if(mode==='main' && hashProposal !== '0c1e4c086470718e28120c8ea1128fe5d9585a2de752649ebd733bbfcf346b46') throw Error('Local and remote test candidates differ.');
      const files=appFiles.map(f=>f===plugin?proposal:f);
      const swift6=compile(files,mode+'Six','6',['-warnings-as-errors']);
      const swift5=compile(files,mode+'Five','5',['-warnings-as-errors']);
      result.probes[mode]={hashProposal,swift6,swift5};
      save();
      console.log(mode,'Swift 6',swift6.passed,swift6.diagnostics.length,'Swift 5',swift5.passed,swift5.diagnostics.length);
    }
    const testedModes=result.probes['main'];
    if(!testedModes.swift6.passed || !testedModes.swift5.passed) throw Error('Additional Swift bridge diagnostics. Inspect the compiler report.');

  }
  result.success = true; save();
} catch (error) {
  result.success = false; result.error = error.message; save(); throw error;
} finally {
  // Only this exact private temporary directory, created by mkdtemp above.
  rmSync(work,{recursive:true,force:true});
}
