import React, { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import { Button, Card, Header, Notice, Row, Screen, Tx } from '../components/kit';
import { Icon } from '../components/Icon';
import { useArea } from '../state/area';
import { useTheme } from '../theme';

/**
 * Hi-fi A3: choose a goal. This client is the seeker app, so only "Find a place" can be
 * continued here — the other two journeys exist on the website, and the screen says so
 * instead of opening a lane that has no screens behind it.
 */
const GOALS = [
  { key: 'find', icon: 'search', title: 'Find a place', note: 'Rooms, flats and houses to rent', detail: 'near' },
  { key: 'list', icon: 'house', title: 'List a place', note: 'Landlords publish and get applications', detail: 'Staff review before it goes live' },
  { key: 'serve', icon: 'wrench', title: 'Offer services', note: 'Plumbers, electricians and cleaners', detail: 'Get quote requests nearby' },
];

export default function Goal() {
  const theme = useTheme();
  const area = useArea();
  const [picked, setPicked] = useState(null);

  const goal = GOALS.find((g) => g.key === picked);
  const seeker = goal?.key === 'find';
  const continueToLogin = () => router.replace('/auth/login');

  const header = <Header title="What do you want to do?" onBack={() => router.back()} />;

  return (
    <Screen
      padded={false}
      scroll={false}
      header={header}
      footer={(
        <View style={{ paddingHorizontal: theme.space.s5, gap: theme.space.s2 }}>
          <Button label="Continue" disabled={!seeker} onPress={continueToLogin} />
          <Button label="Maybe later" variant="ghost" onPress={continueToLogin} />
        </View>
      )}
    >
      <View style={{ padding: theme.space.s4, gap: theme.space.s3 }}>
        {GOALS.map((item) => {
          const active = picked === item.key;
          return (
            <Card key={item.key} pressable onPress={() => setPicked(item.key)} style={{ gap: theme.space.s3 }}>
              <Row gap={theme.space.s3} center>
                <View
                  style={[
                    styles.mark,
                    {
                      width: theme.size.avatarLg,
                      height: theme.size.avatarLg,
                      borderRadius: theme.radius.radiusCard,
                      backgroundColor: theme.c.primary100,
                      borderColor: active ? theme.c.primary600 : theme.c.borderFaint,
                    },
                  ]}
                >
                  <Icon name={item.icon} size={theme.size.iconMd} color={theme.c.primary600} />
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                  <Tx t="heading">{item.title}</Tx>
                  <Tx t="supporting" color={theme.c.ink600}>{item.note}</Tx>
                  <Tx t="label">
                    {item.detail === 'near' ? `Near ${area || 'every live place'}` : item.detail}
                  </Tx>
                </View>
              </Row>
            </Card>
          );
        })}

        {goal && !seeker ? (
          <Notice tone="info" title="That journey is on the website">
            {'This app is the seeker client: it finds and applies to places. Listing a property and offering a service are done on accofinder, where the landlord and tradesperson tools live.'}
          </Notice>
        ) : null}

        <Tx t="caption" color={theme.c.ink600} style={styles.center}>
          {goal ? 'Continue opens the seeker sign-in.' : 'Pick one to continue.'}
        </Tx>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  mark: { alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
  center: { textAlign: 'center' },
});
