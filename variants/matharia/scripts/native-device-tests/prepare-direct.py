"""Install a no-server, simctl-only bridge after prepare-through.py --in-app."""
import argparse
from pathlib import Path


def prepare(candidate):
    root = candidate.resolve()
    templates = Path(__file__).resolve().parent
    app = root / 'variants/matharia/native/ios/App'
    scene = app / 'App/SceneDelegate.swift'
    tests = app / 'MathariaUITests/MathariaUITests.swift'
    if (not (root / 'MATHARIA-CANDIDATE.json').is_file()
            or not (app / 'App/public/qa-through.js').is_file()
            or not tests.is_file()
            or 'private let useInAppInput = true' not in tests.read_text(encoding='utf-8')):
        raise ValueError('Use an extracted candidate after prepare-through.py --in-app.')
    source = scene.read_text(encoding='utf-8')
    server = (templates / 'ThroughBridge.swift').read_text(encoding='utf-8').strip()
    direct = (templates / 'ThroughDirect.swift').read_text(encoding='utf-8').strip()
    pose = '            switch UIDevice.current.orientation {'
    if (source.count(server) != 1 or source.count(pose) != 1
            or source.count('MathariaThrough.install(in: webView)') != 1
            or not direct.startswith('#if DEBUG && targetEnvironment(simulator)')):
        raise ValueError('Unknown simulator fixture. No files changed.')
    # Only supply a pose at the existing orientation switch, after the app has
    # allowed landscape. Keep the native geometry request, masks and cover intact.
    replacement = '''            #if DEBUG && targetEnvironment(simulator)
            let pose = MathariaThrough.requestedPose ?? UIDevice.current.orientation
            #else
            let pose = UIDevice.current.orientation
            #endif
            switch pose {'''
    patched = source.replace(server, direct).replace(pose, replacement)
    if '127.0.0.1:17641' in patched:
        raise ValueError('Stale test server reference. No files changed.')
    scene.write_text(patched, encoding='utf-8')
    print('Direct simulator bridge prepared. Events and WKWebView snapshots go to Documents/through.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('candidate', type=Path)
    prepare(parser.parse_args().candidate)
