Tokens
tokens.json            single source of truth (hex, rgb, hsl, light + dark, typography, space, radius, elevation, motion, size, breakpoints)
web/tokens.css         CSS custom properties with dark mode and reduced motion
android/values*/       colors.xml (day and night), dimens.xml, type_styles.xml
ios/AccoFinderTokens.swift   dynamic colours, spacing, radius, sizes, Dynamic Type fonts
Never hard-code a value that has a token. If a design needs a new value, add a token first.
