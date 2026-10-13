import React, { useEffect, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { Redirect, Stack } from 'expo-router';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppearanceProvider, useAppearance } from '../state/appearance';
import { SessionProvider, useSession } from '../state/session';
import { isOnboarded } from '../state/onboarded';
import { BrandBoot } from '../components/BrandBoot';
import { useTheme } from '../theme';

/* The OS splash has to hand over to something, so it is held until the app has read its own
   first-run flag and its session. Nothing calls `show()` — the cover is `BrandBoot`. */
SplashScreen.preventAutoHideAsync().catch(() => {});

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <AppearanceProvider>
        <SessionProvider>
          <Navigation />
        </SessionProvider>
      </AppearanceProvider>
    </SafeAreaProvider>
  );
}

/** Inside the providers, so the navigator chrome uses the same palette as the screens. */
function Navigation() {
  const theme = useTheme();
  const { reduceMotion } = useAppearance();
  const session = useSession();
  const [welcome, setWelcome] = useState(false);
  const [decided, setDecided] = useState(false);

  const booting = !session.ready || !decided;

  useEffect(() => {
    let cancelled = false;
    isOnboarded().then((done) => {
      if (!cancelled) {
        setWelcome(!done);
        setDecided(true);
      }
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (booting) return;
    SplashScreen.hideAsync().catch(() => {});
  }, [booting]);

  // The first run goes to the hi-fi A1 brand screen; every later start opens straight on Home.
  // The navigator stays mounted beside the redirect so nothing can land on an empty route, and
  // the brand cover sits over both until the two reads above are back.
  return (
    <>
      <StatusBar style={theme.dark ? 'light' : 'dark'} />
      {welcome ? <Redirect href="/onboarding" /> : null}
      <Stack
        screenOptions={{
          headerShown: false,
          animation: reduceMotion ? 'none' : 'slide_from_right',
          contentStyle: { backgroundColor: theme.c.canvas },
        }}
      >
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="listing/[id]" />
        <Stack.Screen name="apply/[id]" />
        <Stack.Screen name="shortlist" />
        <Stack.Screen name="applications" />
        <Stack.Screen name="auth/login" options={{ presentation: 'modal' }} />
        <Stack.Screen name="auth/register" options={{ presentation: 'modal' }} />
        <Stack.Screen name="auth/verify" options={{ presentation: 'modal' }} />
        <Stack.Screen name="notifications" />
        <Stack.Screen name="updates" />
        <Stack.Screen name="settings" />
        <Stack.Screen name="messages" />
        <Stack.Screen name="diagnostics" />
        <Stack.Screen name="goal" />
        <Stack.Screen name="onboarding" options={{ gestureEnabled: false }} />
      </Stack>
      <BrandBoot booting={booting} />
    </>
  );
}
