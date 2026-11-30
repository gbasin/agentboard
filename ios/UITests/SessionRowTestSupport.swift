import XCTest

/// Session list rows carry a context menu. XCTest synthesizes a tap as a touch
/// down and a touch up. On a starved runner the app can receive the touch up
/// after the long-press threshold, so the row opens its context menu instead of
/// running the tapped action. The tap then blocks about 60 seconds waiting for
/// an idle app, and the expected screen never appears. A real user hold has the
/// same result, so the app is correct; the test must recognize the misread.
extension XCUIApplication {
    private static let sessionRowMenuActions = ["Rename session", "Duplicate session", "End session", "Hibernate session"]

    private var sessionRowMenuItems: XCUIElementQuery {
        buttons.matching(NSPredicate(format: "label IN %@", Self.sessionRowMenuActions))
    }

    /// Tap a control in a session row and wait for the screen it opens. If the
    /// tap opened the row's context menu instead, dismiss the menu and tap again.
    /// Each attempt waits `timeout` for the destination; a tap that neither opens
    /// the destination nor the menu is not repeated.
    func tapSessionRowControl(_ control: XCUIElement, session id: String, opening destination: XCUIElement,
                              timeout: TimeInterval, attempts: Int = 3) -> Bool {
        let menu = sessionRowMenuItems.firstMatch
        for _ in 0..<attempts {
            control.tap()
            waitUntil(timeout: timeout) { destination.exists || menu.exists }
            if destination.exists { return true }
            guard menu.exists else { return false }
            let attachment = XCTAttachment(screenshot: screenshot())
            attachment.name = "session-row-tap-opened-context-menu"; attachment.lifetime = .keepAlways
            XCTContext.runActivity(named: "Tap opened the session row context menu; dismiss and retry") { $0.add(attachment) }
            guard dismissSessionRowMenu(session: id) else { return false }
        }
        return destination.exists
    }

    /// Tap the dimmed backdrop in the larger gap above or below the menu and
    /// the lifted row preview. Any touch outside them closes the menu. While
    /// the menu is open the row's controls exist twice, in the list and in the
    /// preview, so read every match instead of resolving one element.
    private func dismissSessionRowMenu(session id: String) -> Bool {
        let row = buttons.matching(NSPredicate(format: "identifier IN %@",
                                               ["session-" + id, "activity-" + id, "pull-requests-" + id]))
        let frames = (sessionRowMenuItems.allElementsBoundByIndex + row.allElementsBoundByIndex).map(\.frame)
        let visible = frames.filter { $0.minX.isFinite && $0.minY.isFinite && $0.width > 0 && $0.height > 0 }
        guard let first = visible.first else { return false }
        // The preview card pads its controls; keep clear of its edge.
        let covered = visible.dropFirst().reduce(first) { $0.union($1) }.insetBy(dx: 0, dy: -24)
        let window = frame
        let above = covered.minY - window.minY
        let below = window.maxY - covered.maxY
        let y = above >= below ? window.minY + above / 2 : covered.maxY + below / 2
        coordinate(withNormalizedOffset: .zero).withOffset(.init(dx: window.width / 2, dy: y - window.minY)).tap()
        return waitUntil(timeout: 10) { !self.sessionRowMenuItems.firstMatch.exists }
    }
}
