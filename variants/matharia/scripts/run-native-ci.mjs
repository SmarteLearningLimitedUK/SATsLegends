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
  // Simulator-only, two-file native bridge compatibility delta. Do not edit or repackage the original archive.
  const plugin = join(nativeRoot,'variants/matharia/native/ios/App/App/MathariaServicesPlugin.swift');
  const beforeSha = 'b3ee9e22da927f50a18b88e127b305393b1f75dba62f20fe084e3c9e2226de18';
  const testedSha = '0c1e4c086470718e28120c8ea1128fe5d9585a2de752649ebd733bbfcf346b46';
  if (release.sha256 !== 'ade1292956832e752fc717fc9f01dd3c94bf4114451b0395f5d1ac8053bc89cb' ||
      await hash(plugin) !== beforeSha) throw Error('Unexpected Swift regression baseline.');
function adapt(source) {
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
  return lines.slice(1).join('\n').replaceAll('\n','\r\n');
}
  const original = readFileSync(plugin,'utf8');
  const call = 'periodName(period.unit)';
  if (original.split(call).length !== 2) throw Error('Expected one reference.');
  const tested = adapt(original);
  if (createHash('sha256').update(tested).digest('hex') !== testedSha) throw Error('Swift regression delta mismatch.');
  writeFileSync(plugin,tested);
  if (await hash(plugin) !== testedSha) throw Error('Swift source write failed.');
  result.swiftSource = {beforeSha,testedSha,change:'Explicit capture, main-thread isolation and serial credential operations'};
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
    const beforeDir=join(work,'before');
    mkdirSync(beforeDir);
    const beforeFiles=sources.map(f=>{
      const path=join(beforeDir,f);
      if (f==='MathariaServicesPlugin.swift') writeFileSync(path,original);
      else if (f==='AppDelegate.swift') writeFileSync(path,originalDelegate);
      else writeFileSync(path,readFileSync(join(appFolder,f)));
      return path;
    });
    result.baseline = compile(beforeFiles,'baseline','5');
    save();
    result.reproducedBaselineWarning = result.baseline.passed && result.baseline.diagnostics.some(d=>d.includes("implicit use of 'self'"));
    result.migrationInventory={files:sources,...compile(appFiles,'swift6','6',['-warnings-as-errors'])};
    save();
    console.log('Swift 6 inventory: ',result.migrationInventory.diagnostics.length,'diagnostics.');

    if (!result.migrationInventory.passed || !result.reproducedBaselineWarning) throw Error('Swift 6 module or prior warning check failed.');
    if (await hash(appDelegate)!==delegateAfter || await hash(plugin)!==testedSha) throw Error('Source drift.');
    // Check migration in a separate simulator build. Never change the real
    // project, bundle identity or StoreKit configuration on disk in the archive.
    const testBundle=IOS_BUNDLE_ID+'.diagnostics'+process.env.GITHUB_RUN_ID;
    const derived6 = join(work,'Derived6');
    const pbx6 = pbx.replaceAll('SWIFT_VERSION = 5.0;', 'SWIFT_VERSION = 6.0;')
      .replaceAll('PRODUCT_BUNDLE_IDENTIFIER = '+IOS_BUNDLE_ID+';', 'PRODUCT_BUNDLE_IDENTIFIER = '+testBundle+';');
    const scene=join(appFolder,'SceneDelegate.swift');
    const originalScene=readFileSync(scene,'utf8');
    const anchor='bridge?.registerPluginInstance(MathariaServicesPlugin())';
    if(originalScene.split(anchor).length!==2) throw Error('Need a unique test hook.');
    try {
      writeFileSync(scene,originalScene.replace(anchor,a=>a+"\n        #if targetEnvironment(simulator)\n        if ProcessInfo.processInfo.arguments.contains(\"--swift-bridge-smoke\") {\n            SwiftCheckSink.checkKeychain()\n            SwiftCheckSink.record(#\"{\"s\":\"Running controller\",\"done\":[]}\"#)\n            let host = webView?.configuration.userContentController\n            host?.add(SwiftCheckSink(), name: \"swiftCheck\")\n            let diagnostics = #\"\"\"\n(async()=>{\n  let stage='initialise';\n  const done=[];\n  const report=s=>window.webkit.messageHandlers.swiftCheck.postMessage(JSON.stringify({s,done}));\n  const assert=(condition,label)=>{if(!condition)throw Error(label);done.push(label);report('Running '+stage);};\n  try {report('Running web view ready');\n    const c=window.Capacitor;\n    const methods=['status','purchase','restore','signInWithApple','parentGateStatus','createParentPin','verifyParentPin','changeParentPin','resetParentPin','manageSubscriptions','setOrientation'];\n    assert(methods.every(m=>typeof c?.Plugins?.MathariaServices?.[m]==='function'),'All 11 plugin actions registered');\n    const call=(m,o={})=>{stage=m;report('Running '+m);return c.nativePromise('MathariaServices',m,o)};\n    const reject=async(m,options,code)=>{try{await call(m,options);return false}catch(e){return e.code===code}};\n    await call('setOrientation',{orientation:'portrait'});\n    assert(await reject('setOrientation',{orientation:'invalid'},'INVALID_ORIENTATION'),'Orientation accepted and invalid input rejected');\n    const initial=await call('parentGateStatus');\n    assert(initial.configured===false,'Empty test Keychain confirmed');\n    assert(await reject('createParentPin',{pin:'invalid'},'INVALID_PIN'),'Invalid PIN rejected');\n    const random=crypto.getRandomValues(new Uint32Array(1))[0]%1000000;\n    const pin=String(random).padStart(6,'0');\n    const next=String((random+1)%1000000).padStart(6,'0');\n    const last=String((random+2)%1000000).padStart(6,'0');\n    const created=await call('createParentPin',{pin});\n    assert(!!created.recoveryCode && (await call('parentGateStatus')).configured===true,'Test PIN saved and read');\n    assert(await reject('createParentPin',{pin:next},'PIN_ALREADY_SET'),'Duplicate creation rejected');\n    assert((await call('verifyParentPin',{pin:next})).verified===false && (await call('verifyParentPin',{pin})).verified===true,'Incorrect and correct PIN checks');\n    const changed=await call('changeParentPin',{currentPin:pin,pin:next});\n    assert(changed.changed===true && !!changed.recoveryCode && (await call('verifyParentPin',{pin:next})).verified===true,'PIN change verified');\n    const reset=await call('resetParentPin',{recoveryCode:changed.recoveryCode,pin:last});\n    assert(!!reset.recoveryCode && (await call('verifyParentPin',{pin:last})).verified===true,'PIN recovery verified');\n    assert((await Promise.all(Array.from({length:6},()=>call('parentGateStatus')))).every(v=>v.configured),'Six concurrent replies received');\n    const status=await call('status');\n    assert(typeof status.active==='boolean' && Array.isArray(status.plans),'Read-only subscription status returned');\n    report('PASS');\n  }catch(e){report('FAIL '+stage+' '+(String(e.code||'unexpected result').slice(0,48)));}\n})();\n\"\"\"#\n            host?.addUserScript(WKUserScript(source: diagnostics, injectionTime: .atDocumentEnd, forMainFrameOnly: true))\n        }\n        #endif")+"\n// This only runs in the temporary simulator test build with the private test ID.\n#if targetEnvironment(simulator)\nimport Security\n@MainActor private final class SwiftCheckSink: NSObject, WKScriptMessageHandler {\n    static func checkKeychain() {\n        let lookup: [String: Any] = [kSecClass as String: kSecClassGenericPassword,\n            kSecAttrService as String: \"SimulatorQA.\" + UUID().uuidString, kSecMatchLimit as String: kSecMatchLimitOne]\n        let code=SecItemCopyMatching(lookup as CFDictionary,nil)\n        FileHandle.standardError.write(Data((\"\\nQA_LOOKUP=\" + String(code) + \"\\n\").utf8))\n        try? String(code).write(to: URL.documentsDirectory.appending(path:\"qa-keychain-status.txt\"), atomically:true, encoding:.utf8)\n    }\n    static func record(_ text: String) {\n        FileHandle.standardError.write(Data((\"\\nQA_BRIDGE=\" + text + \"\\n\").utf8))\n        let path=URL.documentsDirectory.appending(path:\"matharia-swift-test.json\")\n        try? text.write(to:path,atomically:true,encoding:.utf8)\n    }\n    func userContentController(_ controller: WKUserContentController,didReceive message:WKScriptMessage) {\n        if message.frameInfo.isMainFrame, let text=message.body as? String, text.count<2048 {\n            Self.record(text)\n        }\n    }\n}\n#endif\n");
      writeFileSync(project,pbx6);
      run('xcodebuild',['-project',NATIVE_PROJECT,'-scheme','App','-configuration','Release',
        '-sdk','iphonesimulator','-destination','generic/platform=iOS Simulator','-derivedDataPath',derived6,
        '-clonedSourcePackagesDirPath',join(derived,'SourcePackages'),
        '-jobs','3','CODE_SIGNING_ALLOWED=YES','CODE_SIGNING_REQUIRED=YES','CODE_SIGN_IDENTITY=-',
        'CODE_SIGN_STYLE=Manual','DEVELOPMENT_TEAM=','build'],{log:'swift6-build.log',timeout:640000});
    } finally {
      writeFileSync(scene,originalScene);
      writeFileSync(project,pbx);
    }
    if (await hash(project)!==candidate.nativeProjectSha256) throw Error('Project not restored.');
    const swift6App=join(derived6,'Build/Products/Release-iphonesimulator/App.app');
    const log6=readFileSync(join(out,'swift6-build.log'),'utf8');
    if(!log6.includes('** BUILD SUCCEEDED **') || !log6.includes('MathariaServicesPlugin.swift') ||
       !log6.split('\n').some(line=>line.includes('swiftc -module-name App ')&&line.includes('-swift-version 6')) ||
       /\.swift:\d+:\d+: (warning|error):/i.test(log6) || plist(join(swift6App,'Info.plist'),'CFBundleIdentifier')!==testBundle) {
      throw Error('Swift 6 app verification failed.');
    }
    run('codesign',['--verify','--deep','--strict',swift6App]);
    const identity=spawnSync('codesign',['-d','--verbose=4',swift6App],{encoding:'utf8',timeout:25000});
    if (identity.status!==0 || !identity.stderr.includes('Signature=adhoc')) throw Error('Only local simulator identity accepted.');
    result.swift6App={isolatedBundle:true,simulatorAdHocSignatureVerified:true,simulatorObserver:true,mode:6,compiled:true,swiftWarnings:0};
    save();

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
        if(testBundle===IOS_BUNDLE_ID || await hash(join(swift6App,'public','index.html'))!==candidate.webFiles['index.html'])throw Error('Expected original app start page.');
        sim('install',['install',device.udid,swift6App],480000);
        const launched = sim('launch',['launch',`--stdout=${join(out,kind+'-stdout.log')}`,`--stderr=${join(out,kind+'-stderr.log')}`,device.udid,testBundle,'--swift-bridge-smoke'],180000);
        const pid = launched.match(/:\s*(\d+)\s*$/)?.[1];
        if (!pid) throw Error(`No ${kind} launch PID.`);
        appLaunched = true;
        await new Promise(done=>setTimeout(done,12000));
        const trace=join(out,kind+'-stderr.log');
        const readReport=()=>{
          if(existsSync(trace)){
            const text=readFileSync(trace,'utf8');
            const lookup=text.match(/QA_LOOKUP=(-?\d+)/)?.[1];
            if(lookup)result.swift6App.testLookupStatus=Number(lookup);
            const reports=[...text.matchAll(/QA_BRIDGE=(\{[^\n]*\})\s*$/gm)];
            if(reports.length)result.swift6App.bridge=JSON.parse(reports.at(-1)[1]);
            if(!reports.length){
              const container=text.match(/file:\/\/(\/[^\s]+\/Containers\/Data\/Application\/[a-fA-F0-9-]+)\/Library\/Cookies\//)?.[1];
              if(container?.includes('/'+device.udid+'/')){
                const p=join(container,'Documents','matharia-swift-test.json');
                if(existsSync(p))result.swift6App.bridge=JSON.parse(readFileSync(p,'utf8'));
              }
            }
            save();
          }
          return result.swift6App.bridge?.s || 'Awaiting controller';
        };
        for(let n=0;n<42;n++) {
          const status=readReport();
          if(status==='PASS'||status.startsWith('FAIL '))break;
          if(n%8===0)console.log('Checking native callbacks:',status);
          const live=spawnSync('ps',['-p',pid,'-o','comm='],{encoding:'utf8',timeout:10000});
          if(live.status===1)throw Error('Probe stopped before all replies arrived.');
          await new Promise(done=>setTimeout(done,4500));
        }
        readReport();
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
        if (readReport()!=='PASS' || result.swift6App.bridge?.done?.length!==11)throw Error('Check native callback evidence.');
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
        result.failedStage=result.simulatorStage;
        result.simulatorFailure = {...result.simulatorStage,error:error.message}; save();
        throw error;
      } finally {
        if (ownBoot) {
          if (appLaunched) {
            try {sim('terminate app',['terminate',device.udid,testBundle],180000);}
            catch(error) {
              (result.simulatorCleanupWarnings ||= []).push({kind,name:device.name,error:error.message}); save();
              console.warn(`${kind}: app termination failed; attempting simulator shutdown.`);
            }
          }
          try {sim('uninstall test container',['uninstall',device.udid,testBundle],160000);}catch{console.warn('Test app cleanup deferred to runner teardown.');}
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
    result.scope = 'Swift 5 and 6 Release compiles, isolated Swift 6 simulator with a passive test observer and original start page.';
    console.log('Fresh iPad launch and capture passed.');
  }
  result.success = true; save();
} catch (error) {
  result.success = false; result.error = error.message; save(); throw error;
} finally {
  // Only this exact private temporary directory, created by mkdtemp above.
  rmSync(work,{recursive:true,force:true});
}
