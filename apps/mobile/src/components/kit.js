import React, { forwardRef } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Icon } from './Icon';
import { useTheme } from '../theme';

/**
 * The primitives the handoff's mobile screens are built from, styled only with tokens
 * from `src/theme/tokens.js`. Nothing here knows about a specific screen.
 */

export function Tx({ t = 'body', color, style, children, ...rest }) {
  const theme = useTheme();
  return (
    <Text style={[theme.type[t], { color: color || theme.c.ink900 }, style]} {...rest}>
      {children}
    </Text>
  );
}

export function Row({ gap, center, between, wrap, style, children }) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.row,
        gap !== undefined && { gap: typeof gap === 'number' ? gap : theme.space.s3 },
        center && styles.center,
        between && styles.between,
        wrap && styles.wrap,
        style,
      ]}
    >
      {children}
    </View>
  );
}

export const Spacer = () => <View style={styles.spacer} />;

export function Screen({ scroll, padded = true, header, footer, style, children }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const body = padded
    ? <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>{children}</View>
    : children;
  const wrap = (node) => (
    <View style={[styles.screen, { backgroundColor: theme.c.canvas }, style]}>
      {header}
      {node}
      {footer ? (
        <View style={{ backgroundColor: theme.c.canvas, paddingBottom: insets.bottom + theme.space.s4 }}>
          {footer}
        </View>
      ) : null}
    </View>
  );
  if (scroll === false) return wrap(body);
  return wrap(
    <ScrollView
      contentContainerStyle={{ paddingBottom: theme.space.s6 }}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      {body}
    </ScrollView>,
  );
}

export function Header({ title, subtitle, back, left, right, onBack }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.header, { height: theme.size.headerMobile + insets.top, paddingTop: insets.top, backgroundColor: theme.c.canvas }]}>
      {back !== false ? (
        <Touch icon="chevron-left" label="Back" onPress={onBack} size={theme.size.iconLg} />
      ) : <View style={styles.headerSlot} />}
      <View style={[styles.headerTitle, left && styles.headerTitleLeft]}>
        <Tx t="heading" numberOfLines={1}>{title}</Tx>
        {subtitle ? <Tx t="caption" color={theme.c.ink600} numberOfLines={1}>{subtitle}</Tx> : null}
      </View>
      <View style={styles.headerRight}>{right}</View>
    </View>
  );
}

/** A text link in a header's right slot — the prototype's "Create account" and "Filter". */
export function Link({ label, onPress, disabled }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      onPress={disabled ? undefined : onPress}
      hitSlop={8}
      style={({ pressed }) => [
        styles.link,
        { opacity: disabled ? 0.4 : pressed ? 0.6 : 1, padding: theme.space.s1 },
      ]}
    >
      <Tx t="label" color={theme.c.primary600} style={styles.linkLabel}>{label}</Tx>
    </Pressable>
  );
}

export const Button = forwardRef(function Button(
  { label, variant = 'primary', size = 'md', icon, iconRight, busy, disabled, style, onPress, children },
  ref,
) {
  const theme = useTheme();
  const off = Boolean(disabled) || Boolean(busy);
  const palette = {
    primary: { bg: theme.c.primary600, fg: theme.c.onPrimary, border: theme.c.primary600 },
    secondary: { bg: theme.c.surface, fg: theme.c.primary600, border: theme.c.borderControl },
    ghost: { bg: 'transparent', fg: theme.c.primary600, border: 'transparent' },
    danger: { bg: theme.c.danger100, fg: theme.c.danger700, border: theme.c.danger100 },
    /** A decision that grants something: the same success pair Badge and Notice already use. */
    success: { bg: theme.c.success700, fg: theme.c.onPrimary, border: theme.c.success700 },
  }[variant] || {};
  const height = size === 'sm' ? theme.size.buttonHeightSm : theme.size.buttonHeight;
  return (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityState={{ disabled: off, busy: off }}
      onPress={off ? undefined : onPress}
      style={({ pressed }) => [
        styles.button,
        {
          height,
          paddingHorizontal: size === 'sm' ? theme.space.s3 : theme.space.s4,
          borderRadius: theme.radius.radiusControl,
          backgroundColor: off ? theme.c.disabledBg : palette.bg,
          borderColor: off ? theme.c.disabledBg : palette.border,
          opacity: pressed && !off ? 0.9 : 1,
        },
        style,
      ]}
    >
      {busy
        ? <ActivityIndicator color={palette.fg} />
        : (
          <View style={styles.buttonInner}>
            {icon ? <Icon name={icon} size={theme.size.iconMd} color={off ? theme.c.disabledFg : palette.fg} /> : null}
            {children || <Tx t="button" color={off ? theme.c.disabledFg : palette.fg}>{label}</Tx>}
            {iconRight ? <Icon name={iconRight} size={theme.size.iconMd} color={off ? theme.c.disabledFg : palette.fg} /> : null}
          </View>
        )}
    </Pressable>
  );
});

export function Touch({ icon, label, onPress, disabled, size, color, style, dot }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={disabled ? undefined : onPress}
      hitSlop={8}
      style={({ pressed }) => [
        styles.touch,
        { width: size || theme.size.targetMin, height: size || theme.size.targetMin, opacity: disabled ? 0.4 : pressed ? 0.6 : 1 },
        style,
      ]}
    >
      <Icon name={icon} size={theme.size.iconMd} color={color || theme.c.ink700} />
      {dot ? (
        <View
          style={{
            position: 'absolute',
            top: theme.space.s1,
            right: theme.space.s1,
            width: theme.space.s2,
            height: theme.space.s2,
            borderRadius: theme.space.s2 / 2,
            backgroundColor: theme.c.danger700,
          }}
        />
      ) : null}
    </Pressable>
  );
}

export function Card({ pressable, onPress, style, children }) {
  const theme = useTheme();
  const inner = [
    styles.card,
    {
      backgroundColor: theme.c.surface,
      borderColor: theme.c.borderFaint,
      borderRadius: theme.radius.radiusCard,
      padding: theme.space.s4,
      gap: theme.space.s2,
    },
    style,
  ];
  if (!pressable) return <View style={inner}>{children}</View>;
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [inner, pressed && styles.pressed]}>
      {children}
    </Pressable>
  );
}

export function Field({ label, hint, error, valid, icon, iconRight, iconRightLabel = 'Action', onIconRightPress, multiline, style, inputRef, ...rest }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.s1 }}>
      {label ? <Tx t="label" color={theme.c.ink700}>{label}</Tx> : null}
      <View style={{ position: 'relative' }}>
        {icon ? (
          <View style={[styles.fieldIcon, { left: theme.space.s3 }]}>
            <Icon name={icon} size={theme.size.iconSm} color={theme.c.ink600} />
          </View>
        ) : null}
        {iconRight ? (
          onIconRightPress ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={iconRightLabel}
              onPress={onIconRightPress}
              hitSlop={8}
              style={[
                styles.fieldIconRight,
                { right: theme.space.s3, width: theme.size.targetMin, height: theme.size.inputHeight },
              ]}
            >
              <Icon name={iconRight} size={theme.size.iconSm} color={valid ? theme.c.success700 : theme.c.ink700} />
            </Pressable>
          ) : (
            <View style={[styles.fieldIconRight, { right: theme.space.s3 }]}>
              <Icon name={iconRight} size={theme.size.iconSm} color={valid ? theme.c.success700 : theme.c.ink700} />
            </View>
          )
        ) : null}
        <TextInput
          ref={inputRef}
          multiline={multiline}
          placeholderTextColor={theme.c.ink600}
          style={[
            styles.input,
            {
              minHeight: multiline ? theme.space.s7 : theme.size.inputHeight,
              paddingHorizontal: icon ? theme.space.s7 : theme.space.s3,
              paddingRight: iconRight ? theme.space.s7 : undefined,
              borderRadius: theme.radius.radiusControl,
              borderColor: error ? theme.c.danger700 : valid ? theme.c.success700 : theme.c.borderSubtle,
              backgroundColor: theme.c.surface,
              ...theme.type.body,
              color: theme.c.ink900,
            },
            style,
          ]}
          {...rest}
        />
      </View>
      {error ? <Tx t="caption" color={theme.c.danger700}>{error}</Tx> : hint ? <Tx t="caption" color={theme.c.ink600}>{hint}</Tx> : null}
    </View>
  );
}

export function Chip({ label, active, icon, onPress, disabled }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: Boolean(active), disabled: Boolean(disabled) }}
      onPress={disabled ? undefined : onPress}
      style={({ pressed }) => [
        styles.chip,
        {
          height: theme.size.chipHeight,
          paddingHorizontal: theme.space.s3,
          borderRadius: theme.radius.radiusPill,
          backgroundColor: active ? theme.c.primary100 : theme.c.surface,
          borderColor: active ? theme.c.primary600 : theme.c.borderSubtle,
          opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
        },
      ]}
    >
      {icon ? <Icon name={icon} size={theme.size.iconSm} color={active ? theme.c.primary800 : theme.c.ink700} /> : null}
      <Tx t="label" color={active ? theme.c.primary800 : theme.c.ink700}>{label}</Tx>
    </Pressable>
  );
}

/** G3's three-way text-size control: one track, one raised segment. */
export function Segmented({ options, value, onChange, label }) {
  const theme = useTheme();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={[
        styles.segmented,
        {
          backgroundColor: theme.c.disabledBg,
          borderRadius: theme.radius.radiusControl,
          padding: theme.space.s1,
          gap: theme.space.s1,
        },
      ]}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(option.value)}
            style={[
              styles.segment,
              {
                height: theme.size.buttonHeightSm,
                borderRadius: theme.radius.radiusControl - 2,
                backgroundColor: active ? theme.c.surface : 'transparent',
                borderColor: active ? theme.c.borderFaint : 'transparent',
              },
            ]}
          >
            <Tx t="label" color={active ? theme.c.ink900 : theme.c.ink600} numberOfLines={1}>{option.label}</Tx>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Badge({ label, tone = 'neutral', style }) {
  const theme = useTheme();
  const tones = {
    neutral: { bg: theme.c.borderFaint, fg: theme.c.ink700 },
    info: { bg: theme.c.primary100, fg: theme.c.primary800 },
    success: { bg: theme.c.success100, fg: theme.c.success700 },
    warning: { bg: theme.c.warning100, fg: theme.c.warning700 },
    danger: { bg: theme.c.danger100, fg: theme.c.danger700 },
  }[tone] || {};
  return (
    <View style={[styles.badge, { backgroundColor: tones.bg, borderRadius: theme.radius.radiusFull, paddingHorizontal: theme.space.s2, paddingVertical: theme.space.s0 + 2 }, style]}>
      <Tx t="caption" color={tones.fg} style={styles.badgeText}>{label}</Tx>
    </View>
  );
}

export const Divider = ({ style }) => {
  const theme = useTheme();
  return <View style={[{ height: StyleSheet.hairlineWidth, backgroundColor: theme.c.borderSubtle }, style]} />;
};

export function Notice({ tone = 'info', title, children, icon, action }) {
  const theme = useTheme();
  const tones = {
    info: { bg: theme.c.primary100, fg: theme.c.primary800, border: theme.c.primary200 },
    success: { bg: theme.c.success100, fg: theme.c.success700, border: theme.c.success100 },
    warning: { bg: theme.c.warning100, fg: theme.c.warning700, border: theme.c.warning100 },
    danger: { bg: theme.c.danger100, fg: theme.c.danger700, border: theme.c.danger100 },
  }[tone] || {};
  const glyph = icon || { info: 'alert', success: 'check', warning: 'alert', danger: 'alert' }[tone];
  return (
    <View style={[styles.notice, { backgroundColor: tones.bg, borderColor: tones.border, borderRadius: theme.radius.radiusControl, padding: theme.space.s3, gap: theme.space.s2 }]}>
      <Row gap="s2" center>
        <Icon name={glyph} size={theme.size.iconMd} color={tones.fg} />
        <Tx t="subheading" color={tones.fg}>{title}</Tx>
      </Row>
      {children ? <Tx t="supporting" color={tones.fg}>{children}</Tx> : null}
      {action ? <View>{action}</View> : null}
    </View>
  );
}

export function Empty({ icon = 'search', title, body, action }) {
  const theme = useTheme();
  return (
    <View style={styles.empty}>
      <View style={[styles.emptyIcon, { backgroundColor: theme.c.primary100, borderRadius: theme.radius.radiusFull }]}>
        <Icon name={icon} size={theme.size.iconLg} color={theme.c.primary600} />
      </View>
      <Tx t="heading" style={styles.centerText}>{title}</Tx>
      {body ? <Tx t="supporting" color={theme.c.ink600} style={[styles.centerText, styles.narrow]}>{body}</Tx> : null}
      {action}
    </View>
  );
}

export function Loading({ label }) {
  const theme = useTheme();
  return (
    <View style={styles.loading}>
      <ActivityIndicator color={theme.c.primary600} />
      {label ? <Tx t="supporting" color={theme.c.ink600}>{label}</Tx> : null}
    </View>
  );
}

/** The modal sheet the hi-fi set uses for filters, apply options and area picking. */
export function Sheet({ visible, title, onClose, children, footer }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType={theme.motion.sheetIn ? 'slide' : 'none'} onRequestClose={onClose}>
      <Pressable style={styles.scrim} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close">
        <Pressable
          style={[
            styles.sheet,
            {
              backgroundColor: theme.c.surface,
              borderTopLeftRadius: theme.radius.radiusSheet,
              borderTopRightRadius: theme.radius.radiusSheet,
              paddingBottom: insets.bottom + theme.space.s4,
              gap: theme.space.s4,
            },
          ]}
          onPress={(event) => event.stopPropagation?.()}
        >
          <View style={styles.sheetHandle}>
            <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: theme.c.borderSubtle }} />
          </View>
          <Row between center>
            <Tx t="heading">{title}</Tx>
            <Touch icon="close" label="Close" onPress={onClose} />
          </Row>
          <ScrollView style={styles.sheetBody} contentContainerStyle={{ padding: theme.space.s4, gap: theme.space.s4 }}>
            {children}
          </ScrollView>
          {footer ? <View style={{ paddingHorizontal: theme.space.s4 }}>{footer}</View> : null}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

/** The square tick the prototype uses in the apply-options and filter sheets. */
export function Checkbox({ label, note, pill, checked, onChange, disabled }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: Boolean(checked), disabled: Boolean(disabled) }}
      onPress={disabled ? undefined : () => onChange(!checked)}
      style={({ pressed }) => [
        styles.row,
        { gap: theme.space.s3, alignItems: 'flex-start', paddingVertical: theme.space.s2, opacity: disabled ? 0.45 : pressed ? 0.7 : 1 },
      ]}
    >
      <View
        style={{
          width: theme.size.checkbox,
          height: theme.size.checkbox,
          borderRadius: theme.radius.radiusControl,
          borderWidth: 1,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: checked ? theme.c.primary600 : theme.c.surface,
          borderColor: checked ? theme.c.primary600 : theme.c.borderControl,
        }}
      >
        {checked ? <Icon name="check" size={14} color={theme.c.onPrimary} strokeWidth={3} /> : null}
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <Tx t="subheading">{label}</Tx>
        {note ? <Tx t="supporting" color={theme.c.ink600}>{note}</Tx> : null}
      </View>
      {pill ? <Badge label={pill} /> : null}
    </Pressable>
  );
}

/** D3/E1/E2/E3/E6 share this rail: Shortlist · Details · Documents · Sent. */
export function Stepper({ steps, current }) {
  const theme = useTheme();
  return (
    <Row style={{ justifyContent: 'space-between' }}>
      {steps.map((label, index) => {
        const done = index < current;
        const active = index === current;
        return (
          <View key={label} style={{ alignItems: 'center', gap: theme.space.s1, flex: 1 }}>
            <View
              style={{
                width: theme.size.stepperDot,
                height: theme.size.stepperDot,
                borderRadius: theme.size.stepperDot / 2,
                alignItems: 'center',
                justifyContent: 'center',
                borderWidth: active || done ? 0 : 1,
                borderColor: theme.c.borderControl,
                backgroundColor: active ? theme.c.primary600 : done ? theme.c.primary100 : theme.c.surface,
              }}
            >
              {done
                ? <Icon name="check" size={14} color={theme.c.primary800} strokeWidth={3} />
                : <Tx t="caption" color={active ? theme.c.onPrimary : theme.c.ink600} style={styles.stepperNumber}>{index + 1}</Tx>}
            </View>
            <Tx t="caption" color={active ? theme.c.ink900 : theme.c.ink600} style={active ? styles.stepperActive : null}>{label}</Tx>
          </View>
        );
      })}
    </Row>
  );
}

export function Switch({ value, onValueChange, disabled }) {
  const theme = useTheme();
  const on = Boolean(value);
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: on, disabled: Boolean(disabled) }}
      onPress={disabled ? undefined : () => onValueChange(!on)}
      style={[
        styles.switch,
        {
          width: theme.size.switchW,
          height: theme.size.switchH,
          borderRadius: theme.size.switchH / 2,
          backgroundColor: on ? theme.c.primary600 : theme.c.borderSubtle,
          justifyContent: on ? 'flex-end' : 'flex-start',
        },
      ]}
    >
      <View style={{ width: theme.size.switchH - 6, height: theme.size.switchH - 6, borderRadius: (theme.size.switchH - 6) / 2, backgroundColor: theme.c.surface, marginHorizontal: 3 }} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  row: { flexDirection: 'row' },
  center: { alignItems: 'center' },
  between: { justifyContent: 'space-between' },
  wrap: { flexWrap: 'wrap' },
  spacer: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 4 },
  headerSlot: { width: 48, alignItems: 'center' },
  headerTitle: { flex: 1, alignItems: 'center' },
  headerTitleLeft: { alignItems: 'flex-start' },
  headerRight: { minWidth: 48, flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 4 },
  link: { justifyContent: 'center' },
  linkLabel: { fontWeight: '700' },
  button: { justifyContent: 'center', borderWidth: 1 },
  buttonInner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  touch: { alignItems: 'center', justifyContent: 'center' },
  card: { borderWidth: StyleSheet.hairlineWidth },
  pressed: { opacity: 0.85 },
  input: { borderWidth: 1, paddingVertical: Platform.OS === 'ios' ? 12 : 8 },
  fieldIcon: { position: 'absolute', left: 12, top: 0, bottom: 0, justifyContent: 'center', zIndex: 1 },
  fieldIconRight: { position: 'absolute', right: 12, top: 0, bottom: 0, justifyContent: 'center', zIndex: 1 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1 },
  segmented: { flexDirection: 'row' },
  segment: { flex: 1, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  badge: { alignSelf: 'flex-start' },
  badgeText: { fontWeight: '700' },
  notice: { borderWidth: 1 },
  empty: { alignItems: 'center', gap: 12, paddingVertical: 32, paddingHorizontal: 16 },
  emptyIcon: { width: 64, height: 64, alignItems: 'center', justifyContent: 'center' },
  centerText: { textAlign: 'center' },
  narrow: { maxWidth: 320 },
  loading: { paddingVertical: 32, alignItems: 'center', gap: 8 },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  sheet: { maxHeight: '86%' },
  sheetHandle: { alignItems: 'center', paddingTop: 8 },
  sheetBody: { flexGrow: 0 },
  switch: { flexDirection: 'row', alignItems: 'center' },
  stepperNumber: { fontWeight: '700' },
  stepperActive: { fontWeight: '700' },
});
