import React from 'react';
import { router } from 'expo-router';
import { Touch } from './kit';

/**
 * The way out of landlord mode: one press, no logout, no second cookie, no second session.
 *
 * The design package asks for this control in the landlord tab bar's overflow. A React Native tab
 * bar has no overflow menu, so it sits in the header of each landlord tab screen instead — which is
 * what the rule is actually for: leaving a landlord's own data is always one press away. A unit or
 * an application screen is reached from one of those four, so its back arrow returns to a header
 * that carries this; nothing in landlord mode is two presses from the way out. It never signs
 * anyone out.
 */
export function SeekerMode() {
  return <Touch icon="person" label="Seeker mode" onPress={() => router.navigate('/(tabs)')} />;
}
