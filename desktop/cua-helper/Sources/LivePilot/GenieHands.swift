import AppKit
import ApplicationServices

struct HandsError: Error {
    let code: String
    let message: String
    static func stale(_ what: String = "target") -> HandsError { HandsError(code: "stale", message: "\(what) not found or no longer on screen") }
    static let interrupted = HandsError(code: "interrupted", message: "user took over the mouse/keyboard; task paused")
    static let cancelled = HandsError(code: "cancelled", message: "cancelled by the user (Esc)")
    static let halted = HandsError(code: "halted", message: "hands are paused; call hands.resume after the user agrees")
    static func bad(_ m: String) -> HandsError { HandsError(code: "bad_request", message: m) }
}

/// Executes the operations advertised by LivePilot. Harness renders the cursor and annotations.
final class Hands {
    static let shared = Hands()
    let queue = DispatchQueue(label: "genie.hands", qos: .userInitiated)

    enum Interrupt { case user, cancel }
    private let lock = NSLock()
    private var interruptFlag: Interrupt?
    private var haltReason: Interrupt?
    var enabled = true

    private var lastActionPoint: CGPoint?
    private var lastActionTime: CFTimeInterval = 0
    private var cursorOrigin: CGPoint?
    private var movedCursor = false
    private var userTouchedCursor = false
    private var inputSequence: UInt64 = 0
    func notePhysicalInput() { lock.lock(); inputSequence &+= 1; lock.unlock() }
    var physicalInput: UInt64 { lock.lock(); defer { lock.unlock() }; return inputSequence }

    // MARK: Control (called from main thread)

    /// Physical user input or Esc while acting.
    func interrupt(_ i: Interrupt) {
        lock.lock()
        interruptFlag = i; haltReason = i
        if i == .user { userTouchedCursor = true }
        lock.unlock()
    }
    func noteUserMouse() { lock.lock(); userTouchedCursor = true; lock.unlock() }

    func beginTask() {
        lock.lock(); haltReason = nil; interruptFlag = nil; lock.unlock()
        queue.sync { self.cursorOrigin = Synth.cursor; self.movedCursor = false; self.userTouchedCursor = false }
    }

    /// "借用光标，归还光标" (06 §3.2).
    func endTask() {
        queue.sync {
            defer { self.cursorOrigin = nil; self.movedCursor = false }
            guard let o = self.cursorOrigin, self.movedCursor, !self.userTouchedCursor, self.haltReason == nil else { return }
            try? self.glide(to: o)
        }
    }

    private func checkInterrupt() throws {
        lock.lock(); let f = interruptFlag; lock.unlock()
        if let f { throw f == .user ? HandsError.interrupted : HandsError.cancelled }
    }
    private func wait(_ s: Double) throws {
        var left = s
        while left > 0 { try checkInterrupt(); let d = min(left, 0.01); Thread.sleep(forTimeInterval: d); left -= d }
        try checkInterrupt()
    }

    // MARK: Entry point

    func run(_ method: String, _ p: [String: Any], completion: @escaping (Result<[String: Any], HandsError>) -> Void) {
        queue.async {
            let result: Result<[String: Any], HandsError>
            self.lock.lock()
            let halted = self.haltReason
            self.lock.unlock()
            if !self.enabled {
                result = .failure(HandsError(code: "disabled", message: "the user turned Genie's hands off"))
            } else if !AX.trusted {
                result = .failure(HandsError(code: "no_permission", message: "Accessibility permission not granted"))
            } else if halted != nil {
                result = .failure(halted == .user ? .halted : .cancelled)
            } else {
                do { result = .success(try self.dispatch(method, p)) }
                catch let e as HandsError { result = .failure(e) }
                catch { result = .failure(HandsError(code: "error", message: "\(error)")) }
                self.lock.lock(); self.interruptFlag = nil; self.lock.unlock()
            }
            DispatchQueue.main.async { completion(result) }
        }
    }

    /// A user can take over between two RPCs, including during a group delay.
    private func checkGroup(_ p: [String: Any]) throws {
        guard let seq = p.str("group_input") else { return }
        try checkInterrupt()
        guard seq == String(physicalInput), enabled, !Router.screenLocked, !Synth.secureInputActive,
              let rawPID = p.int("expected_pid"), let pid = pid_t(exactly: rawPID),
              let rawWin = p.int("expected_win"), let win = CGWindowID(exactly: rawWin),
              NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
              Windows.list(titles: false).first(where: { $0.pid == pid })?.id == win
        else { throw HandsError.interrupted }
        if let id = p.dict("target")?.str("el") {
            guard let el = AXRegistry.shared.get(id), AX.pid(el) == pid, Windows.windowId(for: el) == win,
                  AX.bool(el, kAXEnabledAttribute) != false else { throw HandsError.stale("group element") }
        }
    }

    private func dispatch(_ m: String, _ p: [String: Any]) throws -> [String: Any] {
        try checkInterrupt()
        guard !Router.screenLocked else { throw HandsError.cancelled }
        try checkGroup(p)
        switch m {
        case "act.click": return try click(p)
        case "act.move": return try move(p)
        case "act.drag": return try drag(p)
        case "act.scroll": return try scroll(p)
        case "act.type": return try type(p)
        case "act.key": return try key(p)
        case "act.press": return try press(p)
        case "act.set_value": return try setValue(p)
        case "act.window_frame": return try windowFrame(p)
        case "act.window_tile": return try windowTile(p)
        case "act.window_min": return try windowMin(p)
        case "act.window_close": return try windowClose(p)
        case "act.window_fullscreen": return try windowFullscreen(p)
        case "act.screenshot": return try screenshot(p)
        case "act.open": return try open(p)
        default: throw HandsError.bad("unknown action \(m)")
        }
    }

    // MARK: Preview & motion

    private func target(_ p: [String: Any], _ key: String = "target") throws -> Target {
        guard let t = Target.parse(p[key]) else { throw HandsError.bad("missing or invalid \(key)") }
        return t
    }

    private func leadTime(_ p: [String: Any], near pt: CGPoint) -> Double {
        if let ms = p.num("lead_ms") { return ms / 1000 }
        if let last = lastActionPoint, last.distance(to: pt) < 220, CACurrentMediaTime() - lastActionTime < 2.5 { return 0.12 }
        return 0.35
    }

    /// Show intent: reticle on the target + ghost hand, then hold the lead time (user may abort).
    private func preview(_ t: Target, rect: CGRect, point: CGPoint?, lead: Double) throws {
        try wait(lead)
    }

    /// Moves the real cursor along a gentle curve (06 §5).
    private func glide(to dest: CGPoint, dragging: CGMouseButton? = nil, flags: CGEventFlags = []) throws {
        let start = Synth.cursor
        let d = start.distance(to: dest)
        movedCursor = true
        guard d > 1 else { Synth.move(to: dest, dragging: dragging, flags: flags); return }
        let dur = min(max(0.22 + Double(d) / 3000, 0.22), 0.5)
        let steps = max(Int(dur * 120), 8)
        let mid = CGPoint(x: (start.x + dest.x) / 2, y: (start.y + dest.y) / 2)
        let perp = CGPoint(x: -(dest.y - start.y) / d, y: (dest.x - start.x) / d)
        let ctrl = mid + perp * (d * CGFloat.random(in: 0.06...0.13) * (Bool.random() ? 1 : -1))
        for i in 1...steps {
            try checkInterrupt()
            let t = Ease.emerge(CGFloat(i) / CGFloat(steps))
            let u = 1 - t
            let p = CGPoint(x: u * u * start.x + 2 * u * t * ctrl.x + t * t * dest.x,
                            y: u * u * start.y + 2 * u * t * ctrl.y + t * t * dest.y)
            Synth.move(to: p, dragging: dragging, flags: flags)
            Thread.sleep(forTimeInterval: dur / Double(steps))
        }
        Synth.move(to: dest, dragging: dragging, flags: flags)
    }

    private func remember(_ pt: CGPoint) { lastActionPoint = pt; lastActionTime = CACurrentMediaTime() }

    private func observe() -> [String: Any] {
        var d: [String: Any] = [:]
        if let app = NSWorkspace.shared.frontmostApplication { d["front_app"] = app.localizedName ?? "" }
        if let f = AX.focusedElement() {
            var fd = AX.describe(f)
            fd.removeValue(forKey: "actions")
            d["focused"] = fd
        }
        return d
    }

    private func flags(_ p: [String: Any]) -> CGEventFlags {
        guard let mods = p["modifiers"] as? [String] else { return [] }
        return Synth.parse(mods.joined(separator: "+") + "+a")?.flags ?? []
    }

    // MARK: Mouse actions

    /// Only the native Skydive path supplies a window binding. Validate *before* the
    /// preview as well as at dispatch. A stale AX row can be on another display.
    private func checkAim(_ p: [String: Any], _ t: Target, _ rect: CGRect, _ pt: CGPoint,
                          landed: Bool) throws -> AXUIElement? {
        guard p.bool("skydive") == true else { return nil }
        guard let pid = p.int("expected_pid"), let win = p.int("expected_win") else { throw HandsError.stale("wrong_window") }
        func miss(_ reason: String) -> HandsError {
            return .stale(reason)
        }
        guard !Router.screenLocked, enabled, let app = NSWorkspace.shared.frontmostApplication, Int(app.processIdentifier) == pid,
              let w = Windows.window(at: pt), Int(w.pid) == pid, Int(w.id) == win else { throw miss("wrong_window") }
        guard t.resolve() == rect, rect.isEmpty ? pt == rect.origin : rect.contains(pt) else { throw miss("target_moved") }
        if let expected = CGPoint(json: p["expected_point"]), pt.distance(to: expected) > 1 { throw miss("target_moved") }
        let hit = AX.element(at: pt)
        if let hit, AX.pid(hit) != pid { throw miss("covered") }
        if case .element(let h) = t {
            guard let el = AXRegistry.shared.get(h), AX.pid(el) == pid, AX.bool(el, kAXEnabledAttribute) != false,
                  let clip = AX.viewport(of: el), clip.contains(pt) else { throw miss("outside_view") }
            guard let hit, AX.matchesHit(hit, target: el) else { throw miss("different_control") }
        }
        if landed && Synth.cursor.distance(to: pt) > 2 { throw miss("pointer_missed") }
        return hit
    }

    private func click(_ p: [String: Any]) throws -> [String: Any] {
        let t = try target(p)
        guard let rect = t.resolve() else { throw HandsError.stale() }
        let pt = CGPoint(json: p["at"]) ?? rect.center
        let button: CGMouseButton = p.str("button") == "right" ? .right : .left
        let count = max(1, min(p.int("count") ?? 1, 3))
        let fl = flags(p)
        // The orb has a real hit panel. Move it before AX checks who owns the click.
        let initial = try checkAim(p, t, rect, pt, landed: false)
        try preview(t, rect: rect, point: pt, lead: leadTime(p, near: pt))
        try glide(to: pt)
        if p.bool("skydive") == true {
            try wait(0.02)
            let landed = try checkAim(p, t, rect, pt, landed: true)
            if let initial, landed.map({ AX.matchesHit($0, target: initial) }) != true {
                throw HandsError.stale("different_control")
            }
        }
        try checkInterrupt()
        for i in 1...count {
            Synth.button(true, at: pt, button: button, clickState: Int64(i), flags: fl)
            Thread.sleep(forTimeInterval: 0.035)
            Synth.button(false, at: pt, button: button, clickState: Int64(i), flags: fl)
            if i < count { Thread.sleep(forTimeInterval: 0.07) }
        }
        remember(pt)
        Thread.sleep(forTimeInterval: p.bool("skydive") == true ? 0.065 : 0.18)
        return ["ok": true, "point": pt.jsonArray, "observed": observe()]
    }

    private func move(_ p: [String: Any]) throws -> [String: Any] {
        let t = try target(p)
        guard let pt = CGPoint(json: p["at"]) ?? t.resolvePoint() else { throw HandsError.stale() }
        try glide(to: pt)
        remember(pt)
        return ["ok": true, "point": pt.jsonArray]
    }

    private func drag(_ p: [String: Any]) throws -> [String: Any] {
        let from = try target(p, "from"), to = try target(p, "to")
        guard let a = from.resolvePoint(), let b = to.resolvePoint() else { throw HandsError.stale() }
        let fl = flags(p)
        try wait(leadTime(p, near: a))
        try glide(to: a)
        Synth.button(true, at: a, flags: fl)
        Thread.sleep(forTimeInterval: 0.08)
        do {
            try glide(to: b, dragging: .left, flags: fl)
            Thread.sleep(forTimeInterval: 0.06)
        } catch {
            Synth.button(false, at: Synth.cursor, flags: fl)   // never leave the button stuck down
            throw error
        }
        Synth.button(false, at: b, flags: fl)
        remember(b)
        return ["ok": true, "from": a.jsonArray, "to": b.jsonArray, "observed": observe()]
    }

    private func scroll(_ p: [String: Any]) throws -> [String: Any] {
        let t = try target(p)
        guard let rect = t.resolve() else { throw HandsError.stale() }
        let pt = rect.center
        let dx = p.num("dx") ?? 0, dy = p.num("dy") ?? 0
        let fast = p.bool("skydive") == true
        if fast && !(abs(dx) <= 1_000_000 && abs(dy) <= 1_000_000 && max(abs(dx), abs(dy)) >= 1) {
            throw HandsError.bad("invalid scroll amount")
        }
        let delta = abs(dy) >= abs(dx) ? dy : dx
        let hit = try checkAim(p, t, rect, pt, landed: false)
        let initial = hit.flatMap { ScrollEvidence.find(at: $0, vertical: abs(dy) >= abs(dx)) }
        if initial?.atLimit(delta) == true { throw HandsError.stale("scroll_limit") }
        if Synth.cursor.distance(to: pt) > (fast ? 2 : 4) { try glide(to: pt) }
        let landed = try checkAim(p, t, rect, pt, landed: true)
        let evidence = landed.flatMap { ScrollEvidence.find(at: $0, vertical: abs(dy) >= abs(dx)) }
        if initial == nil && evidence != nil { throw HandsError.stale("target_moved") }
        if let initial {
            guard let evidence, CFEqual(initial.area, evidence.area), initial.frame == evidence.frame,
                  initial.value == evidence.value else { throw HandsError.stale("target_moved") }
        }
        if evidence?.atLimit(delta) == true { throw HandsError.stale("scroll_limit") }
        let steps = fast ? min(5, Int(abs(delta))) : 14
        for i in 0..<steps {
            do { try checkInterrupt() } catch where fast && i > 0 { throw HandsError.cancelled }
            Synth.scroll(dx: Int32(dx / Double(steps)), dy: Int32(dy / Double(steps)))
            Thread.sleep(forTimeInterval: fast ? 0.009 : 0.014)
        }
        remember(pt)
        if fast {
            var result: [String: Any] = ["ok": true, "point": pt.jsonArray, "dispatched": true]
            if let evidence {
                result["viewport"] = evidence.frame.jsonArray
                for _ in 0..<4 {
                    Thread.sleep(forTimeInterval: 0.035)
                    do { try checkInterrupt() } catch { throw HandsError.cancelled }
                    guard let w = Windows.window(at: pt), Int(w.id) == p.int("expected_win"),
                          Int(w.pid) == p.int("expected_pid"), NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid,
                          !Router.screenLocked, Synth.cursor.distance(to: pt) <= 2, AX.frame(evidence.area) == evidence.frame
                    else { throw HandsError(code: "not_verified", message: "Scroll target changed after dispatch") }
                    if let movement = evidence.receipt(delta) {
                        result.merge(movement) { _, new in new }
                        result["verified"] = true
                        break
                    }
                }
            }
            return result
        }
        return ["ok": true]
    }

    // MARK: Keyboard actions

    private func focusIfNeeded(_ p: [String: Any]) throws {
        guard p["target"] != nil else { return }
        let t = try target(p)
        if case .element(let h) = t, let el = AXRegistry.shared.get(h) {
            if AX.bool(el, kAXFocusedAttribute) == true { return }
            guard let rect = AX.frame(el) else { throw HandsError.stale() }
            try preview(t, rect: rect, point: rect.center, lead: leadTime(p, near: rect.center))
            if !AX.set(el, kAXFocusedAttribute, kCFBooleanTrue) {
                try glide(to: rect.center)
                Synth.button(true, at: rect.center); Thread.sleep(forTimeInterval: 0.03); Synth.button(false, at: rect.center)
            }
            Thread.sleep(forTimeInterval: 0.12)
            remember(rect.center)
        } else if let rect = t.resolve() {
            try preview(t, rect: rect, point: rect.center, lead: leadTime(p, near: rect.center))
            try glide(to: rect.center)
            Synth.button(true, at: rect.center); Thread.sleep(forTimeInterval: 0.03); Synth.button(false, at: rect.center)
            Thread.sleep(forTimeInterval: 0.12)
            remember(rect.center)
        }
    }

    private func type(_ p: [String: Any]) throws -> [String: Any] {
        guard let text = p.str("text"), !text.isEmpty else { throw HandsError.bad("text is required") }
        try focusIfNeeded(p)
        if Synth.secureInputActive || AX.focusedElement().map(AX.protected) == true {
            throw HandsError(code: "refused", message: "a password field has focus; Genie never types into password fields")
        }
        let usePaste = text.count > 40 || p.bool("paste") == true
        if usePaste {
            let saved: [NSPasteboardItem] = onMainSync {
                let pb = NSPasteboard.general
                let items = pb.pasteboardItems?.map { item -> NSPasteboardItem in
                    let copy = NSPasteboardItem()
                    for t in item.types { if let d = item.data(forType: t) { copy.setData(d, forType: t) } }
                    return copy
                } ?? []
                pb.clearContents(); pb.setString(text, forType: .string)
                return items
            }
            try pressCombo(Synth.parse("cmd+v")!)
            Thread.sleep(forTimeInterval: 0.35)
            onMainSync { let pb = NSPasteboard.general; pb.clearContents(); if !saved.isEmpty { pb.writeObjects(saved) } }
        } else {
            var i = 0
            for ch in text {
                try checkInterrupt()
                if ch == "\n" { Synth.key(CGKeyCode(36), down: true); Synth.key(CGKeyCode(36), down: false) }
                else { Synth.unicode(String(ch)) }
                i += 1
                Thread.sleep(forTimeInterval: Double.random(in: 0.012...0.028))
            }
        }
        Thread.sleep(forTimeInterval: 0.1)
        return ["ok": true, "chars": text.count, "mode": usePaste ? "paste" : "keys", "observed": observe()]
    }


    private func pressCombo(_ c: Synth.Combo) throws {
        var held: CGEventFlags = []
        let order: [(CGKeyCode, CGEventFlags)] = c.modifierCodes.map { code in
            switch Int(code) {
            case 55: return (code, .maskCommand)
            case 56: return (code, .maskShift)
            case 58: return (code, .maskAlternate)
            default: return (code, .maskControl)
            }
        }
        for (code, f) in order { held.insert(f); Synth.key(code, down: true, flags: held) }
        Synth.key(c.code, down: true, flags: c.flags)
        Thread.sleep(forTimeInterval: 0.02)
        Synth.key(c.code, down: false, flags: c.flags)
        for (code, f) in order.reversed() { held.remove(f); Synth.key(code, down: false, flags: held) }
    }

    private func key(_ p: [String: Any]) throws -> [String: Any] {
        guard let combo = p.str("combo"), let c = Synth.parse(combo) else { throw HandsError.bad("unknown key combo") }
        try focusIfNeeded(p)
        guard !Synth.secureInputActive, AX.focusedElement().map(AX.protected) != true else { throw HandsError.bad("protected input") }
        let times = max(1, min(p.int("repeat") ?? 1, 40))
        if p.str("group_input") != nil, times == 1 {
            // Keep the key-down/up interval; skip the standalone preview and settle pauses.
            try checkInterrupt()
            guard !Router.screenLocked else { throw HandsError.cancelled }
            try checkGroup(p)
            try pressCombo(c)
            try wait(0.025)
        } else {
            try wait(c.flags.isEmpty ? 0.05 : 0.18)
            for _ in 0..<times { try checkInterrupt(); try pressCombo(c); Thread.sleep(forTimeInterval: 0.04) }
            Thread.sleep(forTimeInterval: 0.12)
        }
        return ["ok": true, "observed": observe()]
    }

    // MARK: Element actions

    private func element(_ p: [String: Any]) throws -> (String, AXUIElement) {
        guard case .element(let h) = try target(p), let el = AXRegistry.shared.get(h) else {
            throw HandsError.bad("target must be an element handle {\"el\": \"el_N\"}")
        }
        return (h, el)
    }

    private func press(_ p: [String: Any]) throws -> [String: Any] {
        let t = try target(p)
        guard case .element(let h) = t, let el = AXRegistry.shared.get(h) else { return try click(p) }
        guard let rect = AX.frame(el) else { throw HandsError.stale("element") }
        try preview(t, rect: rect, point: rect.center, lead: leadTime(p, near: rect.center))
        let acts = AX.actions(el)
        if p.bool("show_menu") == true, acts.contains("AXShowMenu"), AX.perform(el, "AXShowMenu") {
            // a menu item that owns a submenu needs AXShowMenu to open it; AXPress alone often just
            // highlights/closes it
            remember(rect.center)
            Thread.sleep(forTimeInterval: 0.18)
            return ["ok": true, "via": "ax_show_menu", "observed": observe()]
        }
        let action = acts.contains(kAXPressAction) ? kAXPressAction : (acts.contains("AXConfirm") ? "AXConfirm" : nil)
        if p.str("group_input") != nil {
            try checkInterrupt()
            guard !Router.screenLocked else { throw HandsError.cancelled }
            try checkGroup(p)
            guard AX.frame(el) == rect, let action, AX.perform(el, action)
            else { throw HandsError.stale("group element") }
            remember(rect.center)
            try wait(0.035)
            return ["ok": true, "via": "ax"]
        }
        if let action, AX.perform(el, action) {
            remember(rect.center)
            Thread.sleep(forTimeInterval: 0.18)
            return ["ok": true, "via": "ax", "observed": observe()]
        }
        // Fallback: real click.
        try glide(to: rect.center)
        Synth.button(true, at: rect.center); Thread.sleep(forTimeInterval: 0.035); Synth.button(false, at: rect.center)
        remember(rect.center)
        Thread.sleep(forTimeInterval: 0.18)
        return ["ok": true, "via": "click", "observed": observe()]
    }

    private func setValue(_ p: [String: Any]) throws -> [String: Any] {
        let (h, el) = try element(p)
        guard let text = p.str("text") else { throw HandsError.bad("text is required") }
        if AX.protected(el) || Synth.secureInputActive {
            throw HandsError(code: "refused", message: "Genie never writes into password fields")
        }
        guard let rect = AX.frame(el) else { throw HandsError.stale("element") }
        try preview(.element(h), rect: rect, point: nil, lead: leadTime(p, near: rect.center))
        try checkInterrupt()
        guard !Router.screenLocked else { throw HandsError.cancelled }
        try checkGroup(p)
        let role = AX.string(el, kAXRoleAttribute) ?? ""
        var numeric: Double? = nil
        if role == "AXSlider" || role == "AXIncrementor",
           let d = Double(text.trimmingCharacters(in: .whitespaces)) {
            // sliders take a numeric AXValue; a string fails with -25205
            numeric = d
            guard AX.set(el, kAXValueAttribute, NSNumber(value: d)) else {
                if p.str("group_input") != nil { throw HandsError.stale("group value") }
                return try type(p)   // fall back to typing
            }
        } else {
            guard AX.set(el, kAXValueAttribute, text as CFString) else {
                if p.str("group_input") != nil { throw HandsError.stale("group value") }
                return try type(p)   // fall back to typing
            }
        }
        Thread.sleep(forTimeInterval: 0.08)
        let now = AX.string(el, kAXValueAttribute)
        if let n = numeric, let v = AX.attr(el, kAXValueAttribute) as? NSNumber {
            return ["ok": true, "verified": abs(v.doubleValue - n) < 0.01, "value": v.doubleValue]
        }
        return ["ok": true, "verified": now == text]
    }

    // MARK: Windows

    private func window(_ p: [String: Any], _ key: String = "win") throws -> (CGWindowID, WinInfo, AXUIElement) {
        var id: CGWindowID?
        if let n = p.int(key) { id = CGWindowID(exactly: n) }
        else if case .window(let w)? = Target.parse(p["target"]) { id = w }
        else if case .element(let h)? = Target.parse(p["target"]), let el = AXRegistry.shared.get(h) { id = Windows.windowId(for: el) }
        guard let id, let info = Windows.info(id) else { throw HandsError.stale("window") }
        let pinned = p.dict("expected_windows")?[String(id)] as? [String: Any]
        if let pinned, pinned.int("pid") != Int(info.pid) || pinned.str("title") != info.title {
            throw HandsError.stale("document window")
        }
        guard let ax = pinned != nil ? Windows.layoutWindow(info) : Windows.axWindow(pid: info.pid, frame: info.frame) else {
            throw HandsError(code: "no_ax_window", message: "window \(id) is not controllable via Accessibility")
        }
        return (id, info, ax)
    }

    private func activate(_ pid: pid_t, window ax: AXUIElement) {
        let app = AX.app(pid)
        AX.set(app, kAXFrontmostAttribute, kCFBooleanTrue)
        NSRunningApplication(processIdentifier: pid)?.activate(options: [])
        AX.set(ax, kAXMainAttribute, kCFBooleanTrue)
        AX.perform(ax, kAXRaiseAction)
    }

    static func layoutRect(_ name: String, in v: CGRect) -> CGRect? {
        let g: CGFloat = 8
        let r = v.insetBy(dx: g, dy: g)
        let hw = (r.width - g) / 2, hh = (r.height - g) / 2, tw = (r.width - 2 * g) / 3
        switch name {
        case "left", "left-half": return CGRect(x: r.minX, y: r.minY, width: hw, height: r.height)
        case "right", "right-half": return CGRect(x: r.minX + hw + g, y: r.minY, width: hw, height: r.height)
        case "top", "top-half": return CGRect(x: r.minX, y: r.minY, width: r.width, height: hh)
        case "bottom", "bottom-half": return CGRect(x: r.minX, y: r.minY + hh + g, width: r.width, height: hh)
        case "top-left": return CGRect(x: r.minX, y: r.minY, width: hw, height: hh)
        case "top-right": return CGRect(x: r.minX + hw + g, y: r.minY, width: hw, height: hh)
        case "bottom-left": return CGRect(x: r.minX, y: r.minY + hh + g, width: hw, height: hh)
        case "bottom-right": return CGRect(x: r.minX + hw + g, y: r.minY + hh + g, width: hw, height: hh)
        case "left-third": return CGRect(x: r.minX, y: r.minY, width: tw, height: r.height)
        case "center-third": return CGRect(x: r.minX + tw + g, y: r.minY, width: tw, height: r.height)
        case "right-third": return CGRect(x: r.minX + 2 * (tw + g), y: r.minY, width: tw, height: r.height)
        case "left-two-thirds": return CGRect(x: r.minX, y: r.minY, width: 2 * tw + g, height: r.height)
        case "right-two-thirds": return CGRect(x: r.minX + tw + g, y: r.minY, width: 2 * tw + g, height: r.height)
        case "maximize", "fill", "full": return r
        case "center": return CGRect(x: r.midX - r.width * 0.32, y: r.midY - r.height * 0.36, width: r.width * 0.64, height: r.height * 0.72)
        default: return nil
        }
    }

    /// Animated move/resize with a dotted preview of the destination.
    private func animateFrame(_ ax: AXUIElement, from: CGRect, to dest: CGRect, key: String) throws -> CGRect {
        try wait(0.28)
        let steps = 12
        for i in 1...steps {
            try checkInterrupt()
            let t = Ease.inOut(CGFloat(i) / CGFloat(steps))
            let r = CGRect(x: from.minX + (dest.minX - from.minX) * t, y: from.minY + (dest.minY - from.minY) * t,
                           width: from.width + (dest.width - from.width) * t, height: from.height + (dest.height - from.height) * t)
            AX.setPosition(ax, r.origin)
            AX.setSize(ax, r.size)
            Thread.sleep(forTimeInterval: 0.018)
        }
        AX.setSize(ax, dest.size); AX.setPosition(ax, dest.origin); AX.setSize(ax, dest.size)
        Thread.sleep(forTimeInterval: 0.08)
        return AX.frame(ax) ?? dest
    }

    private func windowFrame(_ p: [String: Any]) throws -> [String: Any] {
        let (id, info, ax) = try window(p)
        let screen = Geo.screen(for: info.frame) ?? NSScreen.screens[0]
        let visible = Geo.visibleFrame(of: screen)
        var dest: CGRect
        if let r = CGRect(json: p["frame"]) { dest = r }
        else if let l = p.str("layout"), let r = Hands.layoutRect(l, in: visible) { dest = r }
        else { throw HandsError.bad("need frame [x,y,w,h] or layout") }
        if AX.bool(ax, kAXMinimizedAttribute) == true { AX.set(ax, kAXMinimizedAttribute, kCFBooleanFalse) }
        try preview(.window(id), rect: info.frame, point: nil, lead: 0.15)
        let old = AX.frame(ax) ?? info.frame
        var final = try animateFrame(ax, from: old, to: dest, key: "w\(id)")
        let checkSize = p.bool("skydive") == true
        if checkSize {
            for _ in 0..<5 {
                if let frame = AX.frame(ax) {
                    final = frame
                    if Self.matches(frame, dest) { break }
                }
                try wait(0.05)
            }
        }
        let ok = abs(final.minX - dest.minX) < 8 && abs(final.minY - dest.minY) < 8
            && (!checkSize || (abs(final.width - dest.width) < 8 && abs(final.height - dest.height) < 8 && AX.frame(ax) != nil))
        return ["ok": true, "verified": ok, "frame": final.jsonArray,
                "note": ok ? "" : "the app constrained the window size/position"]
    }

    private static func matches(_ rect: CGRect, _ goal: CGRect) -> Bool {
        zip(rect.jsonArray, goal.jsonArray).allSatisfy { abs($0 - $1) < 8 }
    }

    private func windowTile(_ p: [String: Any]) throws -> [String: Any] {
        guard let ids = (p["wins"] as? [Any])?.compactMap({ ($0 as? NSNumber)?.uint32Value }), !ids.isEmpty else {
            throw HandsError.bad("wins: [id, ...] required")
        }
        var layouts = (p["layouts"] as? [String]) ?? []
        if layouts.isEmpty {
            switch (p.str("layout") ?? "columns", ids.count) {
            case (_, 1): layouts = ["maximize"]
            case ("rows", 2): layouts = ["top", "bottom"]
            case ("grid", 3...4), (_, 4): layouts = ["top-left", "top-right", "bottom-left", "bottom-right"]
            case (_, 2): layouts = ["left", "right"]
            case (_, 3): layouts = ["left-third", "center-third", "right-third"]
            default: layouts = []
            }
        }
        var results: [[String: Any]] = []
        var items: [(CGWindowID, AXUIElement, CGRect, CGRect)] = []
        var tileScreen: NSScreen?
        for (i, id) in ids.enumerated() {
            var params: [String: Any] = ["win": Int(id)]
            params["expected_windows"] = p["expected_windows"]
            let (_, info, ax) = try window(params)
            let screen = tileScreen ?? Geo.screen(for: info.frame) ?? NSScreen.screens[0]
            if p.bool("skydive") == true && p["expected_windows"] != nil { tileScreen = screen }
            let visible = Geo.visibleFrame(of: screen)
            let dest: CGRect
            if i < layouts.count, let r = Hands.layoutRect(layouts[i], in: visible) { dest = r }
            else {
                let cols = Int(ceil(Double(ids.count).squareRoot())), rows = Int(ceil(Double(ids.count) / Double(cols)))
                let w = visible.width / CGFloat(cols), h = visible.height / CGFloat(rows)
                dest = CGRect(x: visible.minX + CGFloat(i % cols) * w, y: visible.minY + CGFloat(i / cols) * h, width: w, height: h).insetBy(dx: 6, dy: 6)
            }
            items.append((id, ax, AX.frame(ax) ?? info.frame, dest))
        }
        try wait(0.35)
        for (id, ax, from, dest) in items {
            let final = try animateFrame(ax, from: from, to: dest, key: "w\(id)")
            results.append(["win": Int(id), "frame": final.jsonArray])
        }
        if let first = items.first, let info = Windows.info(first.0) { activate(info.pid, window: first.1) }
        if p.bool("skydive") == true {
            var applied: [String: String] = [:]
            for (i, item) in items.enumerated() {
                guard let current = AX.frame(item.1), Self.matches(current, item.3), applied[String(item.0)] == nil else {
                    return ["ok": true, "verified": false, "windows": results]
                }
                applied[String(item.0)] = i < layouts.count ? layouts[i] : "grid"
            }
            return ["ok": true, "verified": true, "layouts": applied, "windows": results]
        }
        return ["ok": true, "windows": results]
    }

    private func windowMin(_ p: [String: Any]) throws -> [String: Any] {
        let (id, info, ax) = try window(p)
        let on = p.bool("on") ?? true
        try preview(.window(id), rect: info.frame, point: nil, lead: 0.2)
        AX.set(ax, kAXMinimizedAttribute, on ? kCFBooleanTrue : kCFBooleanFalse)
        return ["ok": true]
    }

    private func windowClose(_ p: [String: Any]) throws -> [String: Any] {
        let (id, info, ax) = try window(p)
        try preview(.window(id), rect: info.frame, point: nil, lead: 0.4)
        guard let btn = AX.element(ax, kAXCloseButtonAttribute), AX.perform(btn, kAXPressAction) else {
            throw HandsError(code: "failed", message: "window has no close button")
        }
        return ["ok": true]
    }

    private func windowFullscreen(_ p: [String: Any]) throws -> [String: Any] {
        let (id, info, ax) = try window(p)
        try preview(.window(id), rect: info.frame, point: nil, lead: 0.2)
        AX.set(ax, "AXFullScreen", (p.bool("on") ?? true) ? kCFBooleanTrue : kCFBooleanFalse)
        return ["ok": true]
    }

    // MARK: Generic screen capture

    private func screenshot(_ p: [String: Any]) throws -> [String: Any] {
        guard !Router.screenLocked else { throw HandsError(code: "locked", message: "screen is locked") }
        guard #available(macOS 14, *) else { throw HandsError.bad("screenshot needs macOS 14+") }
        guard Capture.permitted else { throw HandsError(code: "no_permission", message: "Screen Recording permission not granted") }
        let scope = (p.str("scope") ?? "screen").lowercased()
        guard ["element", "rect", "window", "screen"].contains(scope) else { throw HandsError.bad("scope must be element, rect, window, or screen") }
        let maxDim = CGFloat(max(256, min(8000, p.int("max_dim") ?? 2400)))
        let sem = DispatchSemaphore(value: 0)
        var shot: Capture.Shot?
        var failure: Error?
        Task.detached {
            do {
                switch scope {
                case "element":
                    guard let target = Target.parse(p["target"]), case .element(let handle) = target,
                          let element = AXRegistry.shared.get(handle), let rect = AX.frame(element),
                          rect.width >= 2, rect.height >= 2 else {
                        throw HandsError.bad("element screenshot needs a live AX element target")
                    }
                    shot = try await Capture.region(rect, maxDim: maxDim, quality: 0.9, includeSelf: false, showCursor: false)
                case "rect":
                    guard let rect = CGRect(json: p["rect"]), rect.width >= 2, rect.height >= 2 else {
                        throw HandsError.bad("rect must be [x,y,width,height]")
                    }
                    shot = try await Capture.region(rect, maxDim: maxDim, quality: 0.9, includeSelf: false, showCursor: false)
                case "window":
                    guard let value = p.int("win"), value > 0 else { throw HandsError.bad("window screenshot needs win") }
                    guard let id = CGWindowID(exactly: value) else { throw HandsError.bad("invalid window id") }
                    shot = try await Capture.window(id, maxDim: maxDim)
                default:
                    let screen: NSScreen?
                    if let index = p.int("screen"), index >= 0, index < NSScreen.screens.count {
                        screen = NSScreen.screens[index]
                    } else {
                        screen = Geo.screen(containing: Geo.mouse())
                    }
                    guard let screen else { throw HandsError.stale("screen") }
                    shot = try await Capture.region(Geo.toCG(screen.frame), maxDim: maxDim, quality: 0.9,
                                                    includeSelf: false, showCursor: false)
                }
            } catch { failure = error }
            sem.signal()
        }
        guard sem.wait(timeout: .now() + 20) == .success else { throw HandsError(code: "capture_timeout", message: "screenshot timed out") }
        if let e = failure {
            if let e = e as? HandsError { throw e }
            throw HandsError(code: "capture_failed", message: e.localizedDescription)
        }
        guard let shot else { throw HandsError(code: "capture_failed", message: "screenshot returned no image") }
        let copied = p.bool("copy") ?? false
        if copied {
            let wrote = onMainSync { () -> Bool in
                let pb = NSPasteboard.general
                pb.clearContents()
                guard let image = NSImage(data: shot.png), pb.writeObjects([image]) else { return false }
                // AppKit publishes TIFF for NSImage. Add the original PNG too so clients
                // that prefer PNG can consume it while ordinary paste targets keep working.
                pb.setData(shot.png, forType: NSPasteboard.PasteboardType("public.png"))
                let types = pb.types ?? []
                return types.contains(.tiff) || types.contains(NSPasteboard.PasteboardType("public.png"))
            }
            guard wrote else { throw HandsError(code: "clipboard_failed", message: "could not write screenshot image to clipboard") }
        }
        return ["ok": true, "scope": scope, "rect": shot.rect.jsonArray,
                "pixels": [shot.pixelSize.width, shot.pixelSize.height], "copied": copied]
    }

    // MARK: Apps

    private func open(_ p: [String: Any]) throws -> [String: Any] {
        if let urlStr = p.str("url"), let url = URL(string: urlStr) {
            guard ["http", "https"].contains(url.scheme?.lowercased() ?? ""), NSWorkspace.shared.open(url)
            else { throw HandsError.bad("expected a valid HTTP(S) URL") }
            Thread.sleep(forTimeInterval: 0.6)
            return ["ok": true, "observed": observe()]
        }
        if let path = p.str("path") {
            let url = URL(fileURLWithPath: (path as NSString).expandingTildeInPath).resolvingSymlinksInPath()
            guard FileManager.default.fileExists(atPath: url.path) else { throw HandsError.bad("no such file: \(path)") }
            guard !["command", "sh", "app", "scpt", "pkg", "workflow", "terminal"].contains(url.pathExtension.lowercased()),
                  !FileManager.default.isExecutableFile(atPath: url.path) || url.hasDirectoryPath else { throw HandsError.bad("use app names to launch applications") }
            guard NSWorkspace.shared.open(url) else { throw HandsError(code: "failed", message: "系统没有打开 \(path)") }
            Thread.sleep(forTimeInterval: 0.6)
            return ["ok": true, "observed": observe()]
        }
        guard let name = p.str("app"), !name.trimmingCharacters(in: .whitespaces).isEmpty, !name.contains("/") else { throw HandsError.bad("expected an application name") }
        let exact = p.bool("skydive_exact") == true
        guard let appURL = AppFinder.url(for: name, exact: exact) else {
            throw exact ? HandsError(code: "app_not_found", message: "No exact application match") : HandsError.bad("app not found")
        }
        let sem = DispatchSemaphore(value: 0)
        var launched: NSRunningApplication?
        let cfg = NSWorkspace.OpenConfiguration(); cfg.activates = true
        NSWorkspace.shared.openApplication(at: appURL, configuration: cfg) { app, _ in launched = app; sem.signal() }
        _ = sem.wait(timeout: .now() + 6)
        guard let app = launched else { throw HandsError(code: "failed", message: "could not launch \(name)") }
        if exact {
            guard let expected = Bundle(url: appURL)?.bundleIdentifier, expected == app.bundleIdentifier
            else { throw HandsError(code: "not_verified", message: "Unexpected application identity") }
            app.activate(options: [])
            return ["ok": true, "pid": Int(app.processIdentifier), "bundle": expected]
        }
        // Wait for a window to appear, then frame it.
        var win: WinInfo?
        for _ in 0..<30 {
            try checkInterrupt()
            if let w = Windows.list(titles: false).first(where: { $0.pid == app.processIdentifier }) { win = Windows.info(w.id); break }
            Thread.sleep(forTimeInterval: 0.1)
        }
        app.activate(options: [])
        if let w = win {
            return ["ok": true, "app": app.localizedName ?? name, "window": w.json]
        }
        return ["ok": true, "app": app.localizedName ?? name, "note": "launched; no window yet"]
    }
}
