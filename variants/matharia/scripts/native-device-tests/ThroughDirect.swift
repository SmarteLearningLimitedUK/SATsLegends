#if DEBUG && targetEnvironment(simulator)
// Disposable simulator only. The driver interacts inside WKWebView, with no
// XCUITest client or HTTP server. A JSON file is the commit marker for its JPEG.
@MainActor
private final class MathariaThrough: NSObject, WKScriptMessageHandlerWithReply {
    private struct Game: Decodable {
        let id, route, orientation: String
    }
    private struct Event: Decodable {
        let id, type, input: String
        let sequence: Int
        let shot: Bool?
    }

    static private(set) var requestedPose: UIDeviceOrientation?
    private let gameID: String
    private let directory: URL
    private var lastSequence = 0
    private var writing = false
    private var finished = false

    private init(id: String, directory: URL) {
        self.gameID = id
        self.directory = directory
        super.init()
    }

    static func install(in webView: WKWebView) {
        let process = ProcessInfo.processInfo
        let env = process.environment
        guard process.arguments.contains("--matharia-native-ui-test"),
              env["MATHARIA_IN_APP_QA"] == "1", env["MATHARIA_QA_ACCESS"] == "unlocked",
              let json = env["MATHARIA_QA_GAME"],
              let game = try? JSONDecoder().decode(Game.self, from: Data(json.utf8)),
              game.route == env["MATHARIA_QA_ROUTE"],
              game.id.range(of: "^[A-Za-z0-9_-]{1,160}$", options: .regularExpression) != nil,
              ["portrait", "landscape"].contains(game.orientation),
              let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first,
              let url = Bundle.main.url(forResource: "qa-through", withExtension: "js", subdirectory: "public"),
              let driver = try? String(contentsOf: url, encoding: .utf8) else {
            MathariaQATrace.record("Invalid direct simulator configuration")
            return
        }
        let through = documents.appendingPathComponent("through", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: through, withIntermediateDirectories: true)
        } catch {
            MathariaQATrace.record("Cannot initialise direct simulator output: " + error.localizedDescription)
            return
        }
        // simctl launches don't send a physical rotation. Supply the requested pose to
        // the app's existing geometry reconciliation when landscape is actually allowed.
        requestedPose = game.orientation == "landscape" ? .landscapeLeft : .portrait
        let controller = webView.configuration.userContentController
        let handler = MathariaThrough(id: game.id, directory: through)
        controller.addScriptMessageHandler(handler, contentWorld: .page, name: "mathariaThrough")
        let script = "if(location.protocol==='capacitor:'){window.__mathariaGame=" + json
            + ";\nwindow.__mathariaDOMInput=true;\n" + driver + "\n}"
        controller.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        MathariaQATrace.record("Direct simulator ready " + game.id + " " + game.orientation)
    }

    private func capture(_ view: WKWebView) async throws -> Data {
        let config = WKSnapshotConfiguration()
        config.rect = view.bounds
        config.afterScreenUpdates = true
        guard !config.rect.isEmpty, view.window != nil else {
            throw CocoaError(.fileReadUnknown)
        }
        let image = try await view.takeSnapshot(configuration: config)
        guard let bytes = image.jpegData(compressionQuality: 0.88), bytes.count > 1024 else {
            throw CocoaError(.fileWriteUnknown)
        }
        return bytes
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard !finished, !writing, message.frameInfo.isMainFrame,
              let view = message.webView, view.url?.scheme == "capacitor",
              let json = message.body as? String,
              let event = try? JSONDecoder().decode(Event.self, from: Data(json.utf8)),
              event.id == gameID, event.input == "simulator-dom",
              event.sequence == lastSequence + 1,
              event.type == "frame" || event.type == "end" else {
            replyHandler(nil, "Invalid or unordered direct simulator event")
            return
        }
        lastSequence = event.sequence
        writing = true
        Task { @MainActor in
            defer { writing = false }
            do {
                let stem = gameID + "-" + String(format: "%03d", event.sequence)
                let base = directory.appendingPathComponent(stem)
                if event.shot == true || event.type == "end" {
                    let jpeg = try await capture(view)
                    try jpeg.write(to: base.appendingPathExtension("jpg"), options: .atomic)
                }
                try Data(json.utf8).write(to: base.appendingPathExtension("json"), options: .atomic)
                finished = event.type == "end"
                replyHandler(true, nil)
            } catch {
                let reason = "Direct simulator event \(event.sequence) failed: " + error.localizedDescription
                MathariaQATrace.record(reason)
                replyHandler(nil, reason)
            }
        }
    }
}
#endif
