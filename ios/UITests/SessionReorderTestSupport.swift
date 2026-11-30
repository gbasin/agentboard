import XCTest

/// Drives the session list's native manual reorder: Edit, drag one row's
/// reorder handle above another row, and verify the new order.
///
/// Two CI failures shape this helper:
/// - Edit animates the reorder handles into place. Under load, a query made
///   during that transition can read a handle whose activation point is not
///   valid yet, and `isHittable` fails the test ("Failed to determine
///   hittability"). Wait until the handles are inside the window and their
///   frames stop changing, and never ask a handle for `isHittable`.
/// - A synthesized drag can end without moving the row and leave the list
///   displaced: a row stays where the drop happened instead of in its slot.
///   A retry that reuses the drop point measured before that drag can land on
///   the wrong place. Before each attempt, wait for the rows to return to
///   their slots (leave and re-enter Edit if they do not) and measure again.
struct SessionReorder {
    let app: XCUIApplication
    /// Session names as they appear in the rows' accessibility labels.
    let moving: String
    let anchor: String

    private var handles: XCUIElementQuery { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Reorder")) }
    private func handle(_ name: String) -> XCUIElement { handles.matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch }
    private func row(_ name: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "session-", name)).firstMatch
    }
    private var done: XCUIElement { app.buttons["Done"] }

    /// True when the moving row's handle is above the anchor row's handle.
    var moved: Bool {
        let movingHandle = handle(moving), anchorHandle = handle(anchor)
        return movingHandle.exists && anchorHandle.exists && movingHandle.frame.midY < anchorHandle.frame.midY
    }

    /// Row and handle frames, or nil while any is missing, empty or outside
    /// the window horizontally (a handle that is still sliding in).
    private func frames() -> [CGRect]? {
        let elements = [row(moving), row(anchor), handle(moving), handle(anchor)]
        guard elements.allSatisfy(\.exists) else { return nil }
        let window = app.frame
        let frames = elements.map(\.frame)
        let valid = frames.allSatisfy {
            $0.minX.isFinite && $0.minY.isFinite && $0.width > 0 && $0.height > 0
                && $0.minX >= window.minX && $0.maxX <= window.maxX
        }
        return valid ? frames : nil
    }

    /// A condition that holds once `frames()` returns the same value on two
    /// consecutive polls and that value passes `accept`.
    private func settled(_ accept: @escaping ([CGRect]) -> Bool = { _ in true }) -> () -> Bool {
        var last: [CGRect]?
        return {
            let now = frames()
            defer { last = now }
            guard let now, now == last else { return false }
            return accept(now)
        }
    }

    /// The vertical gap between the two rows when both sit in their slots.
    /// `beginEditing` records it; a displaced row changes it.
    private static func gap(_ frames: [CGRect]) -> CGFloat {
        let (a, b) = (frames[0], frames[1])
        return a.minY < b.minY ? b.minY - a.maxY : a.minY - b.maxY
    }

    /// Tap Edit and wait for settled reorder handles. A tap that the app
    /// does not receive leaves Edit on screen, so tap again in that case.
    /// Returns the resting gap between the rows, or nil.
    func beginEditing() -> CGFloat? {
        var gap: CGFloat?
        for _ in 0..<2 {
            if !done.exists { app.buttons["Edit"].tap() }
            if waitUntil(timeout: 10, settled({ gap = Self.gap($0); return true })) && done.exists { return gap }
        }
        return nil
    }

    private func endEditing() -> Bool {
        if done.exists { done.tap() }
        return waitUntil(timeout: 10) { app.buttons["Edit"].exists && !handles.firstMatch.exists }
    }

    /// The list area between the navigation bar and the bottom toolbar.
    private func visibleBand() -> ClosedRange<CGFloat> {
        app.navigationBars["Sessions"].frame.maxY...(done.frame.minY - 8)
    }

    /// Scroll until the moving handle is fully inside the visible list area.
    private func revealMovingHandle() -> Bool {
        let list = app.collectionViews.firstMatch
        for _ in 0..<8 {
            let band = visibleBand(), frame = handle(moving).frame
            if band.contains(frame.minY) && band.contains(frame.maxY) { return true }
            if frame.minY < band.lowerBound { list.swipeDown(velocity: .slow) } else { list.swipeUp(velocity: .slow) }
            _ = waitUntil(timeout: 5, settled())
        }
        return false
    }

    /// Press the moving handle and drag it above the anchor row's midpoint.
    /// A center-to-center drop can stop exactly on the unchanged-order
    /// threshold, so drop a quarter row above the anchor's midpoint. At
    /// accessibility text sizes the anchor row is partly under the navigation
    /// bar; keep the drop inside the visible list. Coordinates are absolute so
    /// the press does not resolve the handle's hit point again.
    /// Returns nil after the drag, or why no drag was possible.
    private func drag() -> String? {
        let anchorHandle = handle(anchor).frame, anchorRow = row(anchor).frame, source = handle(moving).frame
        let band = visibleBand()
        let targetY = max(band.lowerBound + 12, anchorHandle.midY - anchorRow.height * 0.25)
        guard band.contains(targetY), targetY < anchorHandle.midY else {
            return "No drop point above the anchor row is inside the visible list (list \(band), anchor handle \(anchorHandle), drop y \(targetY))"
        }
        let window = app.frame
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let start = origin.withOffset(.init(dx: source.midX - window.minX, dy: source.midY - window.minY))
        let target = origin.withOffset(.init(dx: anchorHandle.midX - window.minX, dy: targetY - window.minY))
        start.press(forDuration: 1, thenDragTo: target, withVelocity: .slow, thenHoldForDuration: 0.5)
        return nil
    }

    private func record(_ name: String) {
        XCTContext.runActivity(named: name) { activity in
            let screenshot = XCTAttachment(screenshot: app.screenshot())
            screenshot.name = "reorder-" + name; screenshot.lifetime = .keepAlways; activity.add(screenshot)
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = "reorder-tree-" + name; tree.lifetime = .keepAlways; activity.add(tree)
        }
    }

    /// Enter Edit, drag until the moving row is above the anchor, and stay in
    /// Edit. Each attempt starts from rows at rest and measures the drop
    /// point again. Returns false with an explanation on failure.
    func moveAboveAnchor(attempts: Int = 3) -> (Bool, String) {
        guard var restGap = beginEditing() else { return (false, "Edit did not show settled reorder handles") }
        for attempt in 1...attempts {
            let atRest = settled { abs(Self.gap($0) - restGap) < 1 }
            if !waitUntil(timeout: 10, atRest) {
                record("rows-not-at-rest-before-attempt-\(attempt)")
                guard endEditing(), let gap = beginEditing() else { return (moved, "Could not restart Edit after a displaced drag") }
                restGap = gap
            }
            if moved { return (true, "") }
            guard revealMovingHandle() else { return (false, "The moving reorder handle stayed outside the visible list") }
            if let problem = drag() { return (false, problem) }
            if waitUntil(timeout: 5, { moved }) { return (true, "") }
            record("drag-attempt-\(attempt)-did-not-move")
        }
        return (moved, "The native drag did not move the row after \(attempts) attempts")
    }
}
