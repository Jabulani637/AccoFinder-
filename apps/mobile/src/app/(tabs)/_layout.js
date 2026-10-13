import React from 'react';
import { Tabs } from 'expo-router';
import { Icon } from '../../components/Icon';
import { useTheme } from '../../theme';

/** Home · Find · Community · Account — the same four destinations as the web tab bar. */
export default function TabsLayout() {
  const theme = useTheme();
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: theme.c.primary600,
        tabBarInactiveTintColor: theme.c.ink600,
        tabBarStyle: {
          backgroundColor: theme.c.surface,
          borderTopColor: theme.c.borderSubtle,
          height: theme.size.tabbar + theme.space.s2,
        },
        tabBarLabelStyle: { fontSize: theme.type.caption.fontSize, fontWeight: '600' },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          tabBarIcon: ({ color, size }) => <Icon name="home" size={size} color={color} />,
        }}
      />
      <Tabs.Screen
        name="find"
        options={{
          title: 'Find',
          tabBarIcon: ({ color, size }) => <Icon name="search" size={size} color={color} />,
        }}
      />
      <Tabs.Screen
        name="community"
        options={{
          title: 'Community',
          tabBarIcon: ({ color, size }) => <Icon name="community" size={size} color={color} />,
        }}
      />
      <Tabs.Screen
        name="account"
        options={{
          title: 'Account',
          tabBarIcon: ({ color, size }) => <Icon name="person" size={size} color={color} />,
        }}
      />
    </Tabs>
  );
}
