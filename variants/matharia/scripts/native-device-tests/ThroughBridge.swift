#if DEBUG && targetEnvironment(simulator)
// Only installed in a disposable simulator project, inside the existing QA launch guard.
// The WKWebView cannot choose the HTTP destination. Never connect to a deployed service.
@MainActor
private final class MathariaThrough: NSObject, WKScriptMessageHandlerWithReply {
    private let session = URLSession(configuration: .ephemeral)

    static func install(in webView: WKWebView) {
        guard let game = ProcessInfo.processInfo.environment["MATHARIA_QA_GAME"],
              let url = Bundle.main.url(forResource: "qa-through", withExtension: "js", subdirectory: "public"),
              let driver = try? String(contentsOf: url, encoding: .utf8) else {
            MathariaQATrace.record("Missing simulator game or driver")
            return
        }
        let controller = webView.configuration.userContentController
        controller.addScriptMessageHandler(MathariaThrough(), contentWorld: .page, name: "mathariaThrough")
        let dom = ProcessInfo.processInfo.environment["MATHARIA_IN_APP_QA"] == "1"
        let script = "if(location.protocol==='capacitor:'){window.__mathariaGame=" + game
            + ";\nwindow.__mathariaDOMInput=\(dom);\n" + driver + "\n}"
        controller.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.webView?.url?.scheme == "capacitor",
              let json = message.body as? String else {
            replyHandler(nil, "Invalid simulator message")
            return
        }
        Task { @MainActor in
            do {
                var request = URLRequest(url: URL(string: "http://127.0.0.1:17641/event")!)
                request.httpMethod = "POST"
                request.httpBody = Data(json.utf8)
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.timeoutInterval = 160
                let (data, response) = try await session.data(for: request)
                guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    replyHandler(nil, "Simulator event rejected: " + String(decoding: data.prefix(500), as: UTF8.self))
                    return
                }
                replyHandler(true, nil)
            } catch {
                replyHandler(nil, "Simulator event failed: " + error.localizedDescription)
            }
        }
    }
}
#endif
