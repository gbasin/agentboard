import XCTest

/// Some buttons that open a sheet also show the Large Content Viewer, which
/// iOS enables at accessibility text sizes (the dark shards run at AX5). The
/// viewer is a long-press interaction. XCTest synthesizes a tap as a touch down
/// and a touch up. On a starved runner the app can receive the touch up after
/// the long-press threshold. The viewer then takes the touch, the button action
/// never runs, and the viewer closes on touch up without a trace. A real user
/// hold has the same result, so the app is correct; the test must recognize
/// the misread.
extension XCUIApplication {
    /// Tap a button that presents a sheet and wait for the sheet. Tap again only
    /// when no sheet appeared and the button is still uncovered: a sheet that is
    /// still presenting covers the button, and the next tap must not reach the
    /// sheet. The button only sets its sheet to shown, so a second tap cannot undo
    /// a first tap that arrived.
    func tapPresentingSheet(_ button: XCUIElement, sheet: XCUIElement, timeout: TimeInterval, attempts: Int = 2) -> Bool {
        for _ in 0..<attempts {
            button.tap()
            if waitUntil(timeout: timeout, { sheet.exists }) { return true }
            guard button.exists && button.isHittable else { return false }
            let attachment = XCTAttachment(screenshot: screenshot())
            attachment.name = "sheet-button-tap-opened-nothing"; attachment.lifetime = .keepAlways
            XCTContext.runActivity(named: "Tap opened no sheet and the button is uncovered; tap again") { $0.add(attachment) }
        }
        return sheet.exists
    }
}
