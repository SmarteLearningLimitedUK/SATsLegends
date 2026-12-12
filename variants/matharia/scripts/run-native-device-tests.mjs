import {createHash} from 'node:crypto';
import {createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, openSync, closeSync, rmSync} from 'node:fs';
import {spawnSync, spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {resolve, join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const deviceTypes = {
  compact: 'com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation',
  mini: 'com.apple.CoreSimulator.SimDeviceType.iPhone-13-mini',
  reference: 'com.apple.CoreSimulator.SimDeviceType.iPhone-12',
  large: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro-Max',
  'iphone-17': 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
  'ipad-mini': 'com.apple.CoreSimulator.SimDeviceType.iPad-mini-A17-Pro',
  'ipad-large': 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M4-16GB',
};

export function selectRuntime(runtimes, requested = 'latest', deviceType) {
  const available = runtimes.filter(runtime => runtime.isAvailable
    && runtime.identifier.includes('.iOS-')
    && (!deviceType || !Array.isArray(runtime.supportedDeviceTypes)
      || runtime.supportedDeviceTypes.some(type => type.identifier === deviceType)));
  if (requested !== 'latest') return available.find(r => r.version === requested) ?? null;
  return available.sort((a, b) => b.version.localeCompare(a.version, undefined, {numeric: true}))[0] ?? null;
}

function expectedTestCount(gameCases, scope) {
  return scope === 'rotation' ? 3 : gameCases + 5 + (scope === 'smoke' ? 0 : 6);
}

// The simulator XCTest can read the current rendered state across its sandbox
// without enumerating the entire WK accessibility tree. Only the hosted Mac's
// loopback interface is bound, and the endpoint admits no writes or file paths.
function serveCoordinateState(stateFile, readyFile) {
  const server = createServer((request, response) => {
    response.setHeader('Connection', 'close');
    response.setHeader('Cache-Control', 'no-store');
    if (request.method !== 'GET' || request.url !== '/state') {
      response.writeHead(404).end();
      return;
    }
    try {
      const state = readFileSync(stateFile, 'utf8');
      JSON.parse(state);
      response.writeHead(200, {'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(state)}).end(state);
    } catch {
      response.writeHead(503).end();
    }
  });
  server.listen(17641, '127.0.0.1', () => writeFileSync(readyFile, 'ready'));
}

export function smokeShardCases(shard, cases) {
  if (shard == null || shard === '') return null;
  const names = {
    games: cases.map((game, index) => `testGame_${String(index).padStart(3, '0')}_${game.key}`),
    navigation: ['testIslandGameCarousel', 'testPortraitDefaultWhenLaunchedSideways',
      'testUnsubscribedPaidAccessRemainsLocked', 'testWelcomeOpensNativeAdventure'],
    completion: ['testLavaPathCompletesWithTouchKeypad'],
  };
  if (!Object.hasOwn(names, shard)) throw Error('Unknown smoke shard.');
  return names[shard];
}

export function completeTestEvidence(summary, gameCases, scope) {
  const expected = expectedTestCount(gameCases, scope);
  return !!summary && summary.totalTestCount === expected && summary.passedTests === expected &&
    summary.failedTests === 0 && summary.skippedTests === 0;
}

async function hash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

async function main() {
  if (process.platform !== 'darwin') throw Error('Native tests require a Mac with Xcode. No simulated success on Windows.');
  const profile = process.env.QA_DEVICE || 'reference';
  if (!deviceTypes[profile]) throw Error('Unknown device profile.');
  const through = process.env.QA_THROUGH === '1';
  const inApp = process.env.QA_IN_APP === '1';
  const direct = process.env.QA_DIRECT === '1';
  if (direct && (!through || !inApp)) throw Error('Simulator app snapshots require --in-app and QA_THROUGH');
  const supported = process.env.QA_SUPPORTED === '1';
  const nativeFile = name => fileURLToPath(new URL('./native-device-tests/' + name, import.meta.url));
  const scope = process.env.QA_SCOPE || 'games';
  if (!['smoke', 'games', 'all-tiers', 'rotation'].includes(scope)) throw Error('Unknown test scope.');
  const manifest = JSON.parse(readFileSync(process.env.QA_CANDIDATE_MANIFEST || 'variants/matharia/release/device-qa-candidate.json', 'utf8'));
  const zip = resolve(process.env.CANDIDATE_ZIP || '');
  if (!process.env.CANDIDATE_ZIP || !existsSync(zip)) throw Error('Download the pinned candidate first.');
  const out = resolve(`qa-artifacts/native-device-qa/${profile}`);
  mkdirSync(out, {recursive: true});
  const work = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'matharia-device-qa-'));
  const candidateRoot = join(work, 'candidate');
  mkdirSync(candidateRoot);
  const result = {profile, requestedDeviceType: deviceTypes[profile], requestedRuntime: process.env.QA_IOS || 'latest',
    shard: process.env.QA_SMOKE_SHARD || null,
    coordinateJourney: process.env.QA_COORDINATE_JOURNEY === '1',
    diagnosticOnly: process.env.QA_CANARY_ONLY === '1',
    gameplayAccessFixture: process.env.QA_GAMEPLAY_ACCESS_FIXTURE === '1',
    supportCondition: process.env.QA_GAMEPLAY_ACCESS_FIXTURE === '1'
      ? 'Isolated learner: No Time Limit and Relaxed Practice' : 'Standard defaults',
    scope, candidateSha256: manifest.sha256, ciCommit: process.env.GITHUB_SHA, ciRun: process.env.GITHUB_RUN_ID,
    startedAt: new Date().toISOString(), status: 'running', phase: 'candidate-verification', physicalDeviceVerified: false,
    limitations: ['Simulator does not establish hardware performance, haptics, real payment or Apple sign-in correctness.',
      'Screenshots require visual review; this suite does not automatically certify all text contrast or animation frames.',
      scope === 'rotation' ? 'Focused rotation regression only: opening upright, turning back upright during play, background/resume, already-sideways entry and leaving the prompt to usable island controls. No general orientation-lock, game-completion or purchase certification.' : 'Game checks cover launch/help/rotation/background/navigation and available numeric entry, not every winning strategy.']};
  const save = () => {
    writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(`[${new Date().toISOString()}] ${profile}: ${result.phase} (${result.status})`);
  };
  const run = (command, args, {cwd = candidateRoot, log, allowed = false, timeout = scope === 'rotation' ? 900000 : 3600000} = {}) => {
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
    return {status: p.status, error: p.error?.message, stdout: p.stdout?.trim() || '', stderr: p.stderr || ''};
  };
  let device;
  let video;
  let coordinateServer;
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
    if (manifest.sourceFingerprint && candidate.sourceFingerprint !== manifest.sourceFingerprint) throw Error('Working-source inventory mismatch.');
    result.sourceFingerprint = candidate.sourceFingerprint;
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
    save();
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
    result.phase = 'test-project-preparation';
    const prepare = fileURLToPath(new URL('./native-device-tests/prepare-project.py', import.meta.url));
    const fixtureArgs = result.gameplayAccessFixture ? ['--gameplay-access-fixture'] : [];
    if (result.diagnosticOnly) fixtureArgs.push('--canary');
    if (result.coordinateJourney) {
      if (result.shard || result.diagnosticOnly || !result.gameplayAccessFixture || scope !== 'smoke') throw Error('Coordinate mode requires an isolated smoke run.');
      fixtureArgs.push('--coordinate-journey');
    }
    run('python3', [prepare, candidateRoot, '--scope', scope, ...fixtureArgs]);
    if (through) {
      if (scope !== 'smoke' || !result.gameplayAccessFixture || result.diagnosticOnly || result.coordinateJourney || result.shard) throw Error('Incompatible test flags');
      const driver = resolve(process.env.QA_DRIVER || '');
      if (!manifest.driverSha256 || await hash(driver) !== manifest.driverSha256) throw Error('Driver checksum mismatch');
      result.driverSha256 = manifest.driverSha256;
      result.supportCondition = supported ? 'No Time Limit and Relaxed Practice' : 'Standard gameplay, isolated unlocked profile';
      result.scope = direct?'simctl-playthrough':'playthrough';
      result.input = inApp?'simulator-dom':'xcuitest';
      if (direct) result.limitations.push('Native Simulator app snapshots with in-app scripted events. No XCTest or system gesture verification.');
      else if (inApp) result.limitations.push('Input events dispatched in the native simulator WebView. XCTest captures the screen and verifies completion. No OS gesture certification.');
      result.limitations[2] = 'Measures sampled question, interaction and result states. Uses a fresh test profile per route.';
      const catalogue = JSON.parse(readFileSync(nativeFile('catalogue.json'),'utf8'));
      const name = profile.startsWith('ipad-') ? 'tablet' : 'phone';
      const all = catalogue.map(game => ({...game, id:[name,game.key,game.practice?'practice':game.boss?'quiz':game.tier].join('-')}));
      const ids = process.env.QA_CASES?.split(',').filter(Boolean);
      const shard = Number(process.env.QA_PART || 0), total = Number(process.env.QA_PARTS || 1);
      if (!Number.isInteger(shard) || !Number.isInteger(total) || shard < 0 || shard >= total) throw Error('Invalid partition');
      const selected = all.filter((g,i)=>ids?.length ? ids.includes(g.id) || ids.includes(g.id.slice(name.length+1)) : i%total===shard);
      if (!selected.length || new Set(selected.map(g=>g.id)).size!==selected.length || (ids?.length && ids.length!==selected.length)) throw Error('Empty, unknown or duplicate cases');
      const list = join(work,'through-cases.json');
      writeFileSync(list, JSON.stringify(selected));
      result.cases=selected.map(g=>g.id);
      run('python3',[nativeFile('prepare-through.py'),candidateRoot,driver,list,...(inApp?['--in-app']:[]),...(supported?['--supported']:[])]);
      if (direct) run('python3',[nativeFile('prepare-direct.py'),candidateRoot]);
    }
    const cases = JSON.parse(readFileSync(join(candidateRoot, 'selected-native-cases.json'), 'utf8'));
    if (result.shard && (scope !== 'smoke' || result.diagnosticOnly)) throw Error('Shards apply only to a full native smoke run.');
    const selectedMethods = direct?null:smokeShardCases(through ? 'games' : result.shard, cases);
    if (selectedMethods) result.requiredMethods = selectedMethods;
    writeFileSync(join(out, 'selected-cases.json'), JSON.stringify(cases, null, 2));
    result.plannedGameCases = cases.length;
    run('plutil', ['-lint', project]);
    device = run('xcrun', ['simctl', 'create', `Matharia QA ${profile}`, type.identifier, runtime.identifier]).stdout;
    result.simulatorUDID = device;
    const derived = join(work, 'DerivedData');
    const common = ['-project', join(native, 'App.xcodeproj'), '-scheme', 'MathariaDeviceQA', '-configuration', 'Debug',
      '-destination', `platform=iOS Simulator,id=${device}`, '-derivedDataPath', derived,
      'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGNING_REQUIRED=YES', 'CODE_SIGN_IDENTITY=-',
      'CODE_SIGN_STYLE=Manual', 'DEVELOPMENT_TEAM='];
    if (through && !direct) {
      result.phase = 'starting-simulator-input';
      save();
      const ready = join(work, 'through.ready');
      coordinateServer = spawn(process.execPath, [nativeFile('through-server.mjs'),join(work,'through-cases.json'),join(out,'through'),ready,profile,result.input], {stdio:'inherit'});
      const deadline=Date.now()+120000;
      while (!existsSync(ready) && coordinateServer.exitCode===null && Date.now()<deadline) await new Promise(r=>setTimeout(r,100));
      if (!existsSync(ready)) throw Error('Simulator input server failed to start, exit=' + coordinateServer.exitCode + ', signal=' + coordinateServer.signalCode);
    }
    result.phase = 'native-compilation';
    save();
    run('xcodebuild', [...common, 'build-for-testing'], {log: 'build.log', ...(scope === 'smoke' ? {timeout: 600000} : {})});
    result.compiled = true;
    const app = join(derived, 'Build/Products/Debug-iphonesimulator/App.app');
    run('codesign', ['--verify', '--deep', '--strict', app]);
    const signature = run('codesign', ['-d', '--verbose=4', app]);
    if (!signature.stderr.includes('Signature=adhoc')) throw Error('Simulator app must have an ad-hoc signature; no developer credential is used.');
    result.simulatorAdHocSignatureVerified = true;
    result.phase = 'simulator-boot';
    save();
    run('xcrun', ['simctl', 'boot', device]);
    run('xcrun', ['simctl', 'bootstatus', device, '-b'], {timeout: through ? 600000 : 300000});
    if (direct) {
      const {playInstalled}=await import('./native-device-tests/through-direct.mjs');
      await playInstalled({run,app,device,out,manifest,cases,result,save,common});
      return;
    }
    if (result.gameplayAccessFixture && (result.coordinateJourney || process.env.QA_WARM_WEBKIT === '1')) {
      result.phase = 'cold-native-webview';
      save();
      run('xcrun', ['simctl', 'install', device, app], {timeout:120000});
      const started = Date.now();
      const bootstrapRoute = result.coordinateJourney ? '/game/6/3' : '/play';
      run('env', ['SIMCTL_CHILD_MATHARIA_QA_ROUTE=' + bootstrapRoute, 'SIMCTL_CHILD_MATHARIA_QA_ACCESS=unlocked', 'xcrun', 'simctl', 'launch',
        device, manifest.bundleId, '--matharia-native-ui-test'], {timeout:120000});
      const container = run('xcrun', ['simctl','get_app_container',device,manifest.bundleId,'data']);
      const trace = join(container.stdout, 'Documents', 'matharia-simulator-trace.log');
      const readyPattern = result.coordinateJourney ? /"stage":"[^"]*game-type-unit-mixer/ : /"buttons":\[[^\]]*"(Skip intro|Start adventure)"/;
      let surfaceReady = false;
      const deadline = Date.now() + 90000;
      do {
        if (existsSync(trace) && readyPattern.test(readFileSync(trace, 'utf8'))) {
          surfaceReady = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      } while (Date.now() < deadline);
      result[result.coordinateJourney ? 'coordinateBootstrap' : 'coldWelcome'] = {route: bootstrapRoute, ready: surfaceReady, elapsedMs: Date.now()-started, launch: 'simctl without XCTest'};
      save();
      if (!result.coordinateJourney) run('xcrun', ['simctl','terminate',device,manifest.bundleId], {allowed:true,timeout:30000});
      if (result.coordinateJourney) {
        const ready = join(work, 'coordinate-server.ready');
        const stateFile = join(container.stdout,'Documents','matharia-coordinate-state.json');
        coordinateServer = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve-coordinate-state', stateFile, ready], {stdio:'inherit'});
        const deadline = Date.now() + 12000;
        while (!existsSync(ready) && coordinateServer.exitCode === null && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
        if (!existsSync(ready)) throw Error('Local simulator state readout did not start.');
      }
    }
    if (through && coordinateServer.exitCode!==null) throw Error('Input server terminated while booting');
    const xcresult = join(out, 'DeviceTests.xcresult');
    result.phase = 'native-ui-tests';
    save();
    if (scope === 'smoke' && process.env.QA_RECORD_VIDEO === '1') {
      video = spawn('xcrun', ['simctl', 'io', device, 'recordVideo', '--codec=h264', join(out, 'native-smoke.mp4')], {stdio: 'ignore'});
      video.on('error', error => {result.videoError = error.message;});
    }
    const methods = result.coordinateJourney ? ['testCoordinateJourney'] : result.diagnosticOnly ? ['testReadinessScreens'] : selectedMethods || [];
    const filter = methods.map(name => `-only-testing:MathariaUITests/MathariaUITests/${name}`);
    // Reserve time for result/trace export and cleanup before the CI job ends.
    const testTimeout = through ? 150 * 60000 : scope === 'smoke' ? 1500000 : scope === 'rotation' ? 900000 : 6300000;
    const execution = run('xcodebuild', [...common, ...filter, '-resultBundlePath', xcresult, '-parallel-testing-enabled', 'NO',
      '-maximum-concurrent-test-simulator-destinations', '1', 'test-without-building'], {log: 'tests.log', allowed: true, timeout: testTimeout});
    result.testExitCode = execution.status;
    if (execution.error) result.testExecutionError = execution.error;
    result.phase = 'collecting-native-evidence';
    save();
    if (existsSync(xcresult)) {
      const summary = run('xcrun', ['xcresulttool', 'get', 'test-results', 'summary', '--path', xcresult], {allowed: true, timeout:through?300000:60000});
      if (summary.status === 0) {writeFileSync(join(out, 'test-summary.json'), summary.stdout); result.tests = JSON.parse(summary.stdout);}
      save();
      if (through && !result.tests) result.exportError = summary.error || summary.stderr.slice(-600) || 'Summary missing';
      if (!through) run('xcrun', ['xcresulttool', 'export', 'attachments', '--path', xcresult, '--output-path', join(out, 'screenshots')], {allowed: true, timeout:120000});
    }
    if (!through) run('xcrun', ['simctl', 'spawn', device, 'log', 'show', '--last', '15m', '--style', 'compact', '--predicate', 'process == "App" AND (eventMessage CONTAINS "Matharia access" OR eventMessage CONTAINS "Matharia QA:" OR messageType == error)'], {log: 'app-system.log', allowed: true, timeout:90000});
    if (result.gameplayAccessFixture) {
      const container = run('xcrun', ['simctl','get_app_container',device,manifest.bundleId,'data'], {allowed:true});
      const trace = join(container.stdout,'Documents','matharia-simulator-trace.log');
      if (container.status===0 && existsSync(trace)) writeFileSync(join(out,'gameplay-view.log'),readFileSync(trace));
    }
    result.expectedTests = methods.length || expectedTestCount(cases.length, scope);
    const complete = methods.length
      ? result.tests?.totalTestCount === methods.length && result.tests?.passedTests === methods.length && result.tests?.failedTests === 0 && result.tests?.skippedTests === 0
      : completeTestEvidence(result.tests, cases.length, scope);
    if (through) result.completedCases = cases.filter(c => {
      const file=join(out,'through',c.id+'.json');
      return existsSync(file) && JSON.parse(readFileSync(file,'utf8')).completed;
    }).length;
    result.status = execution.status === 0 && complete && (!through || result.completedCases === cases.length) ? 'passed' : 'failed';
    result.nativeShardChecksPassed = Boolean(result.shard) && result.status === 'passed';
    result.nativeCoordinateJourneyPassed = result.coordinateJourney && result.status === 'passed';
    result.nativeUIFlowChecksPassed = !through && !result.shard && !result.coordinateJourney && !result.diagnosticOnly && result.status === 'passed';
    if (result.status !== 'passed') throw Error('Native XCTest checks failed or required test evidence is incomplete; inspect xcresult and screenshots.');
  } catch (error) {
    if (result.status !== 'unavailable') result.status = 'failed';
    result.error = error.message;
    process.exitCode = 1;
  } finally {
    if (coordinateServer) coordinateServer.kill();
    if (video && video.exitCode === null) {
      const closed = new Promise(resolve => video.once('close', resolve));
      video.kill('SIGINT');
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 5000))]);
      result.videoCaptured = existsSync(join(out, 'native-smoke.mp4'));
    }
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--serve-coordinate-state') serveCoordinateState(process.argv[3], process.argv[4]);
  else await main();
}
