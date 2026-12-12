import Foundation
import UIKit
import XCTest

/// Each case starts a fresh simulator-only local profile. The in-app observer supplies
/// coordinates. XCTest captures the actual framebuffer in both native and DOM input modes.
final class MathariaUITests: XCTestCase {
    private let useInAppInput = false

    private struct Command: Decodable {
        let id: String
        let type: String
        let sequence: Int
        let x, y, x2, y2, seconds: Double?
        let label, error: String?
        let shot, completed: Bool?
    }

    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ reason: String) { errorDescription = reason }
    }

    private let server = URL(string: "http://127.0.0.1:17641")!
    private let session = URLSession(configuration: .ephemeral)

    private func next(_ id: String) async throws -> Command? {
        var request = URLRequest(url: server.appendingPathComponent("next").appending(queryItems: [
            URLQueryItem(name: "id", value: id)
        ]))
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 8
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode
        if status == 204 { return nil }
        guard status == 200 else { throw Failure("Simulator command unavailable for \(id)") }
        let command = try JSONDecoder().decode(Command.self, from: data)
        guard command.id == id else { throw Failure("Wrong route for simulator command") }
        return command
    }

    private func acknowledge(_ command: Command, image: String?, error: String?) async throws {
        var payload: [String: Any] = ["id": command.id, "type": command.type, "sequence": command.sequence]
        if let image { payload["image"] = image }
        if let error { payload["error"] = error }
        var request = URLRequest(url: server.appendingPathComponent("done"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        request.timeoutInterval = 110
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw Failure("Simulator acknowledgement rejected: " + String(decoding: data.prefix(500), as: UTF8.self))
        }
    }

    @MainActor
    private func select(_ label: String, in app: XCUIApplication) throws {
        // WKWebView uses a native menu, popover or picker depending on the OS and device.
        let menuItem = app.menuItems[label].firstMatch
        if menuItem.waitForExistence(timeout: 0.7) {
            menuItem.tap()
            return
        }
        let wheel = app.pickerWheels.firstMatch
        if wheel.exists {
            wheel.adjust(toPickerWheelValue: label)
            let done = app.buttons["Done"].firstMatch
            if done.exists { done.tap() }
            return
        }
        for item in [app.buttons[label], app.cells[label], app.staticTexts[label]] {
            if item.firstMatch.exists {
                item.firstMatch.tap()
                return
            }
        }
        throw Failure("Native selection unavailable for \(label)")
    }

    @MainActor
    private func execute(_ command: Command, in app: XCUIApplication) throws -> String? {
        func point(_ x: Double?, _ y: Double?) throws -> XCUICoordinate {
            guard let x, let y, (0..<1).contains(x), (0..<1).contains(y) else {
                throw Failure("Invalid normalised coordinate")
            }
            return app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
        }

        switch command.type {
        case "tap":
            try point(command.x, command.y).tap()
        case "drag":
            let start = try point(command.x, command.y)
            let finish = try point(command.x2, command.y2)
            let velocity: XCUIGestureVelocity = (command.seconds ?? 0.3) < 0.2 ? .fast : .default
            start.press(forDuration: 0.08, thenDragTo: finish, withVelocity: velocity, thenHoldForDuration: 0.06)
        case "select":
            guard let label = command.label else { throw Failure("No selection label") }
            try point(command.x, command.y).tap()
            try select(label, in: app)
        case "frame", "end":
            if command.shot == true || command.type == "end" {
                guard let data = XCUIScreen.main.screenshot().image.jpegData(compressionQuality: 0.85) else {
                    throw Failure("Cannot encode native screenshot")
                }
                return data.base64EncodedString()
            }
        default:
            throw Failure("Unknown native command \(command.type)")
        }
        return nil
    }

    @MainActor
    private func play(id: String, route: String, landscape: Bool, encodedGame: String) async throws {
        guard let game = Data(base64Encoded: encodedGame) else { throw Failure("Missing game descriptor") }
        let app = XCUIApplication(bundleIdentifier: "com.smartelearning.satslegends")
        XCUIDevice.shared.orientation = landscape ? .landscapeLeft : .portrait
        app.launchArguments = ["--matharia-native-ui-test"]
        app.launchEnvironment = [
            "MATHARIA_QA_ROUTE": route,
            "MATHARIA_QA_ACCESS": "unlocked",
            "MATHARIA_QA_GAME": String(decoding: game, as: UTF8.self)
        ]
        if useInAppInput { app.launchEnvironment["MATHARIA_IN_APP_QA"] = "1" }
        app.launch()
        defer { app.terminate() }
        // Do not enumerate the full accessibility tree between taps. The WKWebView
        // reports when it is ready, including animation and navigation boundaries.
        let deadline = Date().addingTimeInterval(1800)
        var idleDeadline = Date().addingTimeInterval(270)
        var previous = 0
        while Date() < deadline && Date() < idleDeadline {
            let command: Command
            do {
                guard let action = try await next(id) else { continue }
                command = action
            } catch let error as URLError where [.timedOut, .networkConnectionLost, .cannotConnectToHost].contains(error.code) {
                // GET is safe to repeat. Never replay a touch after losing an acknowledgement.
                try await Task.sleep(nanoseconds: 250_000_000)
                continue
            }
            guard command.sequence > previous else { throw Failure("Repeated command \(command.sequence)") }
            previous = command.sequence
            let image: String?
            do {
                image = try execute(command, in: app)
            } catch {
                try await acknowledge(command, image: nil, error: error.localizedDescription)
                throw error
            }
            try await acknowledge(command, image: image, error: nil)
            if command.type == "end" {
                XCTAssertTrue(command.completed == true, command.error ?? "Incomplete simulator run \(id)")
                return
            }
            idleDeadline = Date().addingTimeInterval(90)
        }
        let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        capture.name = "\(id)-timeout"
        capture.lifetime = .keepAlways
        add(capture)
        throw Failure("Simulator timeout \(id), last native command \(previous)")
    }

    // The iPad simulator needs a physical pose change before landscape play.
    // This rotates the simulated device without forcing the app's interface.
    @MainActor func testTurnTablet() throws {
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(XCUIDevice.shared.orientation.isLandscape)
    }

// GENERATED_GAME_TESTS
}
