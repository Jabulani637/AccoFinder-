import React from 'react';
import Svg, { Path } from 'react-native-svg';
import { logoMark } from '../brand/logo';
import { useTheme } from '../theme';

/**
 * Use the AccoFinder glyph itself — the blue capital A without the circular badge.
 * This matches the brand asset while keeping the app logo crisp at any density.
 */
export function BrandMark({ size = 96, style }) {
  const theme = useTheme();
  return (
    <Svg
      width={size}
      height={size}
      viewBox={logoMark.viewBox}
      style={style}
      accessibilityLabel="AccoFinder"
    >
      <Path d={logoMark.glyphD} fill={theme.c.primary600} />
    </Svg>
  );
}
