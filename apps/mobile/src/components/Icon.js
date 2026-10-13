import React from 'react';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import { glyphs, iconStroke, iconViewBox } from '../icons/glyphs';
import { useTheme } from '../theme';

/**
 * Draws a handoff glyph natively instead of loading the web sprite: `src/icons/glyphs.js`
 * is generated from `shared/ui/icons.svg`, so the app's icons are the same path data the
 * browser renders and neither side carries its own copy.
 *
 * `name` accepts the sprite id with or without its `i-` prefix.
 */
export function Icon({ name, size = 24, color, style, strokeWidth }) {
  const theme = useTheme();
  const key = String(name || '').startsWith('i-') ? name : `i-${name}`;
  const shapes = glyphs[key] || glyphs[`i-${name}`];
  if (!shapes) return null;
  const stroke = color || theme.c.ink700;
  return (
    <Svg
      width={size}
      height={size}
      viewBox={iconViewBox}
      style={style}
      fill="none"
      stroke={stroke}
      strokeWidth={strokeWidth || iconStroke}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {shapes.map((shape, index) => {
        if (shape.type === 'circle') {
          return <Circle key={index} cx={shape.cx} cy={shape.cy} r={shape.r} />;
        }
        if (shape.type === 'rect') {
          return (
            <Rect
              key={index}
              x={shape.x}
              y={shape.y}
              width={shape.width}
              height={shape.height}
              rx={shape.rx}
            />
          );
        }
        return <Path key={index} d={shape.d} />;
      })}
    </Svg>
  );
}

export const hasIcon = (name) => Boolean(glyphs[String(name || '').startsWith('i-') ? name : `i-${name}`]);
