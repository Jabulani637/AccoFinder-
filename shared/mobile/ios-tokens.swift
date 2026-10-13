// AccoFinder tokens v1.0. Add colour sets to Assets.xcassets (Any / Dark) or use the dynamic initialiser below.
import SwiftUI
import UIKit

extension UIColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
    }
    static func af(_ light: UInt32, _ dark: UInt32) -> UIColor {
        UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) }
    }
}

enum AfColor {
    static let primary600 = UIColor.af(0x0B5FD1, 0x5AA2FF) // rgb(11, 95, 209)
    static let primary700 = UIColor.af(0x0A55BA, 0x7AB5FF) // rgb(10, 85, 186)
    static let primary800 = UIColor.af(0x08429A, 0x9CC8FF) // rgb(8, 66, 154)
    static let primary200 = UIColor.af(0xCFE3FB, 0x3B5C85) // rgb(207, 227, 251)
    static let primary100 = UIColor.af(0xE7F3FF, 0x263951) // rgb(231, 243, 255)
    static let onPrimary = UIColor.af(0xFFFFFF, 0x0B0B0B) // rgb(255, 255, 255)
    static let success700 = UIColor.af(0x1E7B34, 0x66D18A) // rgb(30, 123, 52)
    static let success100 = UIColor.af(0xE6F4EA, 0x1F3B2A) // rgb(230, 244, 234)
    static let danger700 = UIColor.af(0xC0102F, 0xFF8A9B) // rgb(192, 16, 47)
    static let danger800 = UIColor.af(0x8C0A21, 0xFFB3BE) // rgb(140, 10, 33)
    static let danger100 = UIColor.af(0xFDE8EC, 0x4A1D26) // rgb(253, 232, 236)
    static let warning700 = UIColor.af(0xB45309, 0xF6B26B) // rgb(180, 83, 9)
    static let warning100 = UIColor.af(0xFFF4DB, 0x4A3515) // rgb(255, 244, 219)
    static let ink900 = UIColor.af(0x1C1E21, 0xE4E6EB) // rgb(28, 30, 33)
    static let ink700 = UIColor.af(0x4B4D52, 0xB0B3B8) // rgb(75, 77, 82)
    static let ink600 = UIColor.af(0x65676B, 0x9A9DA3) // rgb(101, 103, 107)
    static let borderControl = UIColor.af(0x767A80, 0x8A8D91) // rgb(118, 122, 128)
    static let borderSubtle = UIColor.af(0xCED0D4, 0x3E4042) // rgb(206, 208, 212)
    static let borderFaint = UIColor.af(0xE4E6EB, 0x3A3B3C) // rgb(228, 230, 235)
    static let canvas = UIColor.af(0xF0F2F5, 0x18191A) // rgb(240, 242, 245)
    static let surface = UIColor.af(0xFFFFFF, 0x242526) // rgb(255, 255, 255)
    static let disabledBg = UIColor.af(0xE4E6EB, 0x3A3B3C) // rgb(228, 230, 235)
    static let disabledFg = UIColor.af(0x767A80, 0x8A8D91) // rgb(118, 122, 128)
    static let focusRing = UIColor.af(0x0B5FD1, 0x5AA2FF) // rgb(11, 95, 209)
}

extension Color {
    static let afPrimary600 = Color(AfColor.primary600)
    static let afPrimary700 = Color(AfColor.primary700)
    static let afPrimary800 = Color(AfColor.primary800)
    static let afPrimary200 = Color(AfColor.primary200)
    static let afPrimary100 = Color(AfColor.primary100)
    static let afOnPrimary = Color(AfColor.onPrimary)
    static let afSuccess700 = Color(AfColor.success700)
    static let afSuccess100 = Color(AfColor.success100)
    static let afDanger700 = Color(AfColor.danger700)
    static let afDanger800 = Color(AfColor.danger800)
    static let afDanger100 = Color(AfColor.danger100)
    static let afWarning700 = Color(AfColor.warning700)
    static let afWarning100 = Color(AfColor.warning100)
    static let afInk900 = Color(AfColor.ink900)
    static let afInk700 = Color(AfColor.ink700)
    static let afInk600 = Color(AfColor.ink600)
    static let afBorderControl = Color(AfColor.borderControl)
    static let afBorderSubtle = Color(AfColor.borderSubtle)
    static let afBorderFaint = Color(AfColor.borderFaint)
    static let afCanvas = Color(AfColor.canvas)
    static let afSurface = Color(AfColor.surface)
    static let afDisabledBg = Color(AfColor.disabledBg)
    static let afDisabledFg = Color(AfColor.disabledFg)
    static let afFocusRing = Color(AfColor.focusRing)
}

enum AfSpace {
    static let space0: CGFloat = 0
    static let space1: CGFloat = 4
    static let space2: CGFloat = 8
    static let space3: CGFloat = 12
    static let space4: CGFloat = 16
    static let space5: CGFloat = 24
    static let space6: CGFloat = 32
    static let space7: CGFloat = 48
    static let space8: CGFloat = 64
}

enum AfRadius {
    static let sm: CGFloat = 8
    static let control: CGFloat = 10
    static let card: CGFloat = 16
    static let sheet: CGFloat = 20
    static let pill: CGFloat = 24
    static let full: CGFloat = 999
}

enum AfSize {
    static let targetMin: CGFloat = 48
    static let buttonHeight: CGFloat = 48
    static let buttonHeightSm: CGFloat = 40
    static let inputHeight: CGFloat = 48
    static let chipHeight: CGFloat = 36
    static let tagHeight: CGFloat = 24
    static let headerMobile: CGFloat = 56
    static let tabbar: CGFloat = 56
    static let navDesktop: CGFloat = 64
    static let iconSm: CGFloat = 20
    static let iconMd: CGFloat = 24
    static let iconLg: CGFloat = 32
    static let avatarSm: CGFloat = 32
    static let avatarMd: CGFloat = 40
    static let avatarLg: CGFloat = 56
    static let avatarXl: CGFloat = 72
    static let checkbox: CGFloat = 24
    static let switchW: CGFloat = 48
    static let switchH: CGFloat = 28
}

/// Dynamic Type: sizes scale with the user text size. Use UIFontMetrics so layouts grow up to 200 %.
enum AfFont {
    static func scaled(_ size: CGFloat, weight: UIFont.Weight, style: UIFont.TextStyle) -> UIFont {
        UIFontMetrics(forTextStyle: style).scaledFont(for: UIFont.systemFont(ofSize: size, weight: weight))
    }
    static var display: UIFont { scaled(28, weight: .heavy, style: .largeTitle) } // line 34
    static var title: UIFont { scaled(24, weight: .heavy, style: .title1) } // line 30
    static var heading: UIFont { scaled(20, weight: .bold, style: .title2) } // line 26
    static var subheading: UIFont { scaled(16, weight: .bold, style: .headline) } // line 22
    static var body: UIFont { scaled(16, weight: .regular, style: .body) } // line 24
    static var supporting: UIFont { scaled(14, weight: .regular, style: .subheadline) } // line 20
    static var label: UIFont { scaled(13, weight: .semibold, style: .footnote) } // line 18
    static var caption: UIFont { scaled(12, weight: .regular, style: .caption1) } // line 16
    static var button: UIFont { scaled(15, weight: .bold, style: .headline) } // line 20
    static var price: UIFont { scaled(24, weight: .heavy, style: .title2) } // line 28
}
