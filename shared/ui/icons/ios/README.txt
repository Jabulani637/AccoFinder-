iOS usage
Drag Icons.xcassets into the Xcode project. Images are single-scale vector (preserve vector data) and render as templates.
  UIKit:   UIImageView(image: UIImage(named: "ic-search")); tintColor = .afPrimary600
  SwiftUI: Image("ic-search").renderingMode(.template).foregroundStyle(Color.afPrimary600)
Give icon-only controls an accessibilityLabel and a 48 x 48 pt hit area.
