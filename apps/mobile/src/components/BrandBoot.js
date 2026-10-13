import React, { useEffect, useState } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';
import { useAppearance } from '../state/appearance';
import { logoMark } from '../brand/logo';
import { useTheme } from '../theme';

/**
 * The brand moment between the launch screen and the first real one.
 *
 * The word "AccoFinder" under the icon on a phone launch is drawn by the platform — Expo Go's
 * project screen, or Android 12's own splash label — and no app code can delete it. What this
 * component owns is the beat straight after it: the mark on primary blue with four travelling
 * squares in place of a word, held while the session and the first-run flag are being read.
 *
 * MIN_VISIBLE_MS exists because both reads can be back in well under a second on a warm start,
 * and a cover that flashes is worse than one that never appears.
 */

const DOT_SIZE = 7;
const DOT_GAP = 6;
const DOT_COUNT = 4;
const RISE_MS = 260;
const FALL_MS = 420;
const CYCLE_MS = 1000;
const STAGGER_MS = 120;
const MIN_VISIBLE_MS = 900;

export function BrandBoot({ booting }) {
  const theme = useTheme();
  const { reduceMotion } = useAppearance();
  const [fade] = useState(() => new Animated.Value(1));
  const [mountedAt] = useState(() => Date.now());
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (booting) return undefined;
    const anim = Animated.timing(fade, {
      toValue: 0,
      duration: reduceMotion ? 0 : 180,
      easing: Easing.out(Easing.quad),
      useNativeDriver: true,
    });
    /* A cover that faded out but stayed mounted would still be a full-screen box over the first
       tab, so it takes itself off the tree once the fade lands. */
    const hold = Math.max(0, MIN_VISIBLE_MS - (Date.now() - mountedAt));
    const timer = setTimeout(() => {
      anim.start(({ finished }) => { if (finished) setHidden(true); });
    }, hold);
    return () => { clearTimeout(timer); anim.stop(); };
  }, [booting, fade, mountedAt, reduceMotion]);

  if (hidden) return null;

  return (
    <Animated.View
      pointerEvents={booting ? 'auto' : 'none'}
      style={[StyleSheet.absoluteFill, styles.cover, { backgroundColor: theme.c.primary600, opacity: fade }]}
      accessibilityLabel="Loading AccoFinder"
      accessibilityViewIsModal
    >
      <Svg width={styles.mark.width} height={styles.mark.height} viewBox={logoMark.viewBox} style={styles.mark}>
        <Circle cx={logoMark.disc.cx} cy={logoMark.disc.cy} r={logoMark.disc.r} fill={logoMark.discFill} />
        <Path d={logoMark.glyphD} fill={logoMark.glyphFill} />
      </Svg>
      <View style={styles.dots} accessibilityElementsHidden>
        {Array.from({ length: DOT_COUNT }, (_, index) => (
          <BootDot key={index} index={index} reduceMotion={reduceMotion} color={theme.c.onPrimary} />
        ))}
      </View>
    </Animated.View>
  );
}

/** One square of the loader. The stagger is a delay inside the loop, so it repeats forever. */
function BootDot({ index, reduceMotion, color }) {
  const [value] = useState(() => new Animated.Value(0));

  useEffect(() => {
    if (reduceMotion) {
      value.setValue(0.55);
      return undefined;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.delay(index * STAGGER_MS),
        Animated.timing(value, {
          toValue: 1, duration: RISE_MS, easing: Easing.out(Easing.quad), useNativeDriver: true,
        }),
        Animated.timing(value, {
          toValue: 0, duration: FALL_MS, easing: Easing.in(Easing.quad), useNativeDriver: true,
        }),
        Animated.timing(value, {
          toValue: 0, duration: CYCLE_MS - RISE_MS - FALL_MS, useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [index, reduceMotion, value]);

  return (
    <Animated.View
      style={{
        ...styles.dot,
        backgroundColor: color,
        opacity: value.interpolate({ inputRange: [0, 1], outputRange: [0.28, 1] }),
        transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [0, -4] }) }],
      }}
    />
  );
}

const styles = StyleSheet.create({
  cover: { alignItems: 'center', justifyContent: 'center' },
  /* 88 rather than the 200 the old full-bleed A was drawn at: the mark is the same artwork as
     the icon, and it reads as a logo once it has air around it. */
  mark: { width: 88, height: 88, marginBottom: 22 },
  dots: { flexDirection: 'row', gap: DOT_GAP, height: DOT_SIZE + 4 },
  dot: { width: DOT_SIZE, height: DOT_SIZE },
});
