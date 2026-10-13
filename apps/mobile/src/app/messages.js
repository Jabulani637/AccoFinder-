import React from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { Button, Header, Notice, Screen, Tx } from '../components/kit';
import { LandlordBar } from '../components/LandlordBar';
import { SeekerMode } from '../components/SeekerMode';
import { useTheme } from '../theme';

/**
 * Hi-fi H2/H3: messages. The chat service is offline on this machine, so any conversation
 * request would fail. This screen is honest about that instead of fabricating a list.
 *
 * Landlord mode renders the same component (`app/landlord/messages.js`) with `landlordMode` set,
 * because a landlord and a seeker are in the same conversation and switching sides must not
 * manufacture a second inbox. Only the chrome differs: in landlord mode the bottom bar navigates,
 * so there is no back arrow and no "Back to account".
 */
export default function Messages({ landlordMode = false }) {
  const theme = useTheme();
  return (
    <Screen
      padded={false}
      scroll={false}
      footer={landlordMode ? <LandlordBar /> : null}
      header={(
        <Header
          title="Messages"
          back={!landlordMode}
          right={landlordMode ? <SeekerMode /> : null}
          onBack={() => router.back()}
        />
      )}
    >
      <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>
        <Notice tone="warning" title="Conversations need the chat service">
          Messages run on a separate chat service that is not running on this machine, so
          there are no conversations to load. Landlord replies are shown on each application
          instead.
        </Notice>
        <Tx t="supporting" color={theme.c.ink600}>
          Nothing here is faked — when the chat service is up, this screen will list your real
          conversations.
        </Tx>
        {landlordMode ? null : (
          <Button label="Back to account" variant="secondary" onPress={() => router.back()} />
        )}
      </View>
    </Screen>
  );
}
