import React from 'react';
import { Pressable, View } from 'react-native';
import { router, usePathname } from 'expo-router';
import { Icon } from './Icon';
import { Tx } from './kit';
import { useTheme } from '../theme';

/**
 * Landlord mode's four destinations (design package 2-screens/03 §"How a landlord gets in"):
 * Overview · Units · Applications · Messages.
 *
 * The package draws this as a tab bar. Here it is a bottom bar each landlord screen renders in its
 * own `Screen` footer, over the stack the app already navigates with, because that keeps the OS back
 * gesture doing what the design says it should — leaving landlord mode — and the detail routes
 * (`/landlord/units/:id`, `/landlord/applications/:id`) stay pushed on top of the screen a landlord
 * came from instead of becoming tabs. Same four presses, same one bar on screen.
 *
 * Messages is the seeker's own screen, not a landlord copy of it: one account, one conversation list.
 */
const DESTINATIONS = [
  { path: '/landlord', icon: 'home', label: 'Overview' },
  { path: '/landlord/units', icon: 'house', label: 'Units' },
  { path: '/landlord/applications', icon: 'applications', label: 'Applications' },
  { path: '/landlord/messages', icon: 'messages', label: 'Messages' },
];

export function LandlordBar() {
  const theme = useTheme();
  const pathname = usePathname() || '';
  // A unit or an applicant is not a fifth destination: the bar marks the section it belongs to.
  const active = DESTINATIONS
    .filter((d) => pathname === d.path || pathname.startsWith(`${d.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0];

  return (
    <View style={{ flexDirection: 'row', backgroundColor: theme.c.surface, borderTopWidth: 1, borderTopColor: theme.c.borderSubtle }}>
      {DESTINATIONS.map((d) => {
        const selected = active?.path === d.path;
        return (
          <Pressable
            key={d.path}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => router.navigate(d.path)}
            style={({ pressed }) => [styles.cell, {
              paddingVertical: theme.space.s2,
              gap: 2,
              opacity: pressed ? 0.7 : 1,
            }]}
          >
            <Icon name={d.icon} size={theme.size.iconMd} color={selected ? theme.c.primary600 : theme.c.ink600} />
            <Tx t="caption" color={selected ? theme.c.primary800 : theme.c.ink600} numberOfLines={1}>
              {d.label}
            </Tx>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = {
  cell: { flex: 1, alignItems: 'center', justifyContent: 'center' },
};
