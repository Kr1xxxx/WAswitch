// 真鼠标：click.swift x y [次数]  在屏幕坐标 (x, y) 点 n 下（2 = 双击选词）
import Foundation
import CoreGraphics
let a = CommandLine.arguments
let p = CGPoint(x: Double(a[1])!, y: Double(a[2])!)
let n = a.count > 3 ? Int(a[3])! : 1
let src = CGEventSource(stateID: .hidSystemState)
CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
usleep(60000)
for i in 1...n {
  let d = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: p, mouseButton: .left)!
  d.setIntegerValueField(.mouseEventClickState, value: Int64(i))
  d.post(tap: .cghidEventTap)
  usleep(30000)
  let u = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: p, mouseButton: .left)!
  u.setIntegerValueField(.mouseEventClickState, value: Int64(i))
  u.post(tap: .cghidEventTap)
  usleep(60000)
}
