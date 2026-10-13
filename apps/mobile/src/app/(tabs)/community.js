import React from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { Button, Empty, Header, Screen } from '../../components/kit';
import { useTheme } from '../../theme';

/**
 * Hi-fi H1: the community tab. There is no community feed API in this system — the
 * website's /community route is a static page — so this screen says so plainly and offers
 * only the actions that actually exist. No invented posts, avatars or counts.
 */
export default function Community() {
  const theme = useTheme();
  return (
    <Screen
      padded={false}
      scroll={false}
      header={<Header back={false} title="Community" />}
    >
      <View style={{ flex: 1, padding: theme.space.s4, justifyContent: 'center' }}>
        <Empty
          icon="community"
          title="Community is not connected yet"
          body="The community feed has no backend on this system, so there is nothing to show here. The website keeps a static community page in the meantime."
          action={(
            <View style={{ gap: theme.space.s3, alignSelf: 'stretch', marginTop: theme.space.s2 }}>
              <Button label="Look for a room" onPress={() => router.navigate('/(tabs)/find')} />
              <Button label="Browse listings" variant="secondary" onPress={() => router.navigate('/(tabs)/find')} />
            </View>
          )}
        />
      </View>
    </Screen>
  );
}
