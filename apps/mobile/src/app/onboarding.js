import React, { useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import { router } from 'expo-router';
import { markOnboarded } from '../state/onboarded';
import { Button, Header, Row, Screen, Tx } from '../components/kit';
import { BrandMark } from '../components/BrandMark';
import { Icon } from '../components/Icon';
import { useArea } from '../state/area';
import { useTheme } from '../theme';

/**
 * Hi-fi A1 and A2/A2b/A2c: the brand moment and the three value pages.
 *
 * A1 is a screen rather than the OS splash because the prototype puts a "Get started"
 * button on it; the native splash still covers the cold start before this mounts. Every
 * way out of here — Skip, Get started, or the last page's button — lands on A3, which is
 * where the first-run flag is written.
 */
const PAGES = [
  {
    icon: 'search',
    title: 'Find a place in three taps',
    body: 'Search by suburb, price and type. Save what you like and apply without leaving the app.',
  },
  {
    icon: 'community',
    title: 'Talk to real people first',
    body: 'Ask landlords and past tenants questions in the community feed before you apply.',
  },
  {
    icon: 'file',
    title: 'Track every application',
    body: 'See when your landlord reviews, books a viewing and decides, all in one timeline.',
  },
];

export default function Onboarding() {
  const [brand, setBrand] = useState(true);
  const area = useArea();
  const theme = useTheme();

  const toGoal = async () => {
    await markOnboarded();
    router.replace('/goal');
  };

  if (brand) {
    return (
      <Screen
        padded={false}
        scroll={false}
        footer={(
          <View style={{ paddingHorizontal: theme.space.s5, gap: theme.space.s3 }}>
            <Button label="Get started" onPress={() => setBrand(false)} />
            <Tx t="caption" color={theme.c.ink600} style={styles.center}>
              Finding places and people near you…
            </Tx>
          </View>
        )}
      >
        <View style={[styles.brand, { padding: theme.space.s5, gap: theme.space.s3 }]}>
          <BrandMark size={theme.size.avatarXl * 1.5} />
          <Tx t="display" color={theme.c.primary600} style={styles.center}>AccoFinder</Tx>
          <Tx t="supporting" color={theme.c.ink600} style={styles.center}>
            {area || 'South Africa'}
          </Tx>
        </View>
      </Screen>
    );
  }

  return <Pager onDone={toGoal} />;
}

function Pager({ onDone }) {
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const scrollRef = useRef(null);
  const [page, setPage] = useState(0);
  const last = page === PAGES.length - 1;

  const next = () => {
    if (last) { onDone(); return; }
    scrollRef.current?.scrollTo({ x: (page + 1) * width, animated: theme.motion.base > 0 });
  };

  const header = (
    <Header
      back={false}
      title="Welcome"
      right={last ? null : (
        <Pressable accessibilityRole="button" accessibilityLabel="Skip onboarding" onPress={onDone} hitSlop={8}>
          <Tx t="subheading" color={theme.c.primary600}>Skip</Tx>
        </Pressable>
      )}
    />
  );

  return (
    <Screen padded={false} scroll={false} header={header}>
      <View style={{ flex: 1 }}>
        <ScrollView
          ref={scrollRef}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          scrollEventThrottle={16}
          onMomentumScrollEnd={(event) => setPage(Math.round(event.nativeEvent.contentOffset.x / width))}
          style={{ flex: 1 }}
        >
          {PAGES.map((item) => (
            <Page key={item.title} width={width}>
              <View
                style={[
                  styles.tile,
                  {
                    backgroundColor: theme.c.primary100,
                    borderRadius: theme.radius.radiusCard,
                    marginHorizontal: theme.space.s6,
                    paddingVertical: theme.space.s7,
                  },
                ]}
              >
                <Icon name={item.icon} size={theme.size.iconLg * 2} color={theme.c.primary600} strokeWidth={1.5} />
              </View>
              <Tx t="title" style={styles.center}>{item.title}</Tx>
              <Tx t="supporting" color={theme.c.ink600} style={[styles.center, styles.narrow]}>{item.body}</Tx>
            </Page>
          ))}
        </ScrollView>

        <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>
          <Row gap={theme.space.s2} center style={styles.dots}>
            {PAGES.map((item, index) => (
              <View
                key={item.title}
                style={{
                  width: index === page ? theme.space.s4 : theme.space.s2,
                  height: theme.space.s2,
                  borderRadius: theme.radius.radiusFull,
                  backgroundColor: index === page ? theme.c.primary600 : theme.c.borderSubtle,
                }}
              />
            ))}
          </Row>
          <Button label={last ? 'Get started' : 'Next'} onPress={next} />
          <Tx t="caption" color={theme.c.ink600} style={styles.center}>
            {last ? 'You can change your answers later in Settings.' : 'Swipe left or tap Next.'}
          </Tx>
        </View>
      </View>
    </Screen>
  );
}

function Page({ width, children }) {
  const theme = useTheme();
  return (
    <View
      style={{
        width,
        paddingHorizontal: theme.space.s5,
        paddingVertical: theme.space.s6,
        flex: 1,
        gap: theme.space.s4,
        justifyContent: 'center',
        alignItems: 'center',
      }}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  brand: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  center: { textAlign: 'center' },
  narrow: { maxWidth: 320 },
  tile: { alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch' },
  dots: { justifyContent: 'center' },
});
