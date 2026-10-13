import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Hi-fi G3 offers System / Light / Dark for the palette, System / Large / Extra large for
 * text, and a reduce-motion switch. All three are stored here and read through
 * `useTheme()`, so a change repaints the whole app rather than one screen.
 */

const KEY = 'accofinder.appearance';
const TEXT_KEY = 'accofinder.textSize';
const MOTION_KEY = 'accofinder.reduceMotion';
const MODES = ['system', 'light', 'dark'];
export const TEXT_SIZES = ['system', 'large', 'xlarge'];

const AppearanceContext = createContext({
  mode: 'system',
  setMode: () => {},
  modes: MODES,
  textSize: 'system',
  setTextSize: () => {},
  textSizes: TEXT_SIZES,
  reduceMotion: false,
  setReduceMotion: () => {},
});

export function AppearanceProvider({ children }) {
  const [mode, setModeState] = useState('system');
  const [textSize, setTextSizeState] = useState('system');
  const [reduceMotion, setReduceMotionState] = useState(false);

  useEffect(() => {
    Promise.all([
      AsyncStorage.getItem(KEY),
      AsyncStorage.getItem(TEXT_KEY),
      AsyncStorage.getItem(MOTION_KEY),
    ]).then(([storedMode, storedText, storedMotion]) => {
      if (MODES.includes(storedMode)) setModeState(storedMode);
      if (TEXT_SIZES.includes(storedText)) setTextSizeState(storedText);
      setReduceMotionState(storedMotion === 'true');
    }).catch(() => {});
  }, []);

  const setMode = useCallback((next) => {
    const value = MODES.includes(next) ? next : 'system';
    setModeState(value);
    AsyncStorage.setItem(KEY, value).catch(() => {});
  }, []);

  const setTextSize = useCallback((next) => {
    const value = TEXT_SIZES.includes(next) ? next : 'system';
    setTextSizeState(value);
    AsyncStorage.setItem(TEXT_KEY, value).catch(() => {});
  }, []);

  const setReduceMotion = useCallback((next) => {
    const value = Boolean(next);
    setReduceMotionState(value);
    AsyncStorage.setItem(MOTION_KEY, value ? 'true' : 'false').catch(() => {});
  }, []);

  const value = useMemo(() => ({
    mode,
    setMode,
    modes: MODES,
    textSize,
    setTextSize,
    textSizes: TEXT_SIZES,
    reduceMotion,
    setReduceMotion,
  }), [mode, setMode, textSize, setTextSize, reduceMotion, setReduceMotion]);
  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance() {
  return useContext(AppearanceContext);
}
