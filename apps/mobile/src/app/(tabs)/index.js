import React, { useCallback, useMemo, useState } from 'react';
import { Dimensions, FlatList, Pressable, RefreshControl, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Badge, Button, Card, Chip, Empty, Loading, Notice, Row, Screen, Touch, Tx } from '../../components/kit';
import { AreaSheet } from '../../components/AreaSheet';
import { BrandMark } from '../../components/BrandMark';
import { Icon } from '../../components/Icon';
import { ListingCard } from '../../components/ListingCard';
import * as Client from '../../api/client';
import { api } from '../../api/config';
import { useResource } from '../../state/useResource';
import { useArea, saveArea, areaLabel } from '../../state/area';
import { distinct, placeCount } from '../../state/counts';
import { readRecent, clearRecent } from '../../state/recent';
import { useSession } from '../../state/session';
import { useTheme, STATUS_WORDS } from '../../theme';

/** Hi-fi B1/B3: what is live in the chosen area, the types that exist, and where you left off. */
export default function Home() {
  const theme = useTheme();
  const session = useSession();
  const area = useArea();
  const [areaOpen, setAreaOpen] = useState(false);
  const feed = useResource(() => Client.listings(area ? { city: area } : undefined), area);
  const tax = useResource(() => Client.taxonomy());
  const apps = useResource(() => (session.isMember ? Client.applications() : Promise.resolve({ applications: [] })), session.isMember);
  const bell = useResource(() => Client.notifications());
  const unread = Number(bell.data?.unread || 0);
  const updateCount = (bell.data?.items || []).length;
  const [recent, setRecent] = useState([]);

  useFocusEffect(useCallback(() => {
    readRecent().then(setRecent);
  }, []));

  const open = (id) => router.push(`/listing/${id}`);
  const items = (feed.data?.listings || []).slice(0, 6);
  const firstName = (session.user?.full_name || '').trim().split(/\s+/)[0];

  /**
   * The only counts the API gives are per query, so the tiles are built from the types and
   * categories that actually appear in the live feed and each asks for its own total.
   */
  const facets = useMemo(() => ({
    types: distinct(feed.data?.listings, (l) => l.type?.slug && `${l.type.slug}|${l.type.name}`, 6)
      .map((pair) => { const [slug, name] = pair.split('|'); return { slug, name }; }),
    cats: distinct(feed.data?.listings, (l) => l.category?.slug && `${l.category.slug}|${l.category.name}`, 7)
      .map((pair) => { const [slug, name] = pair.split('|'); return { slug, name }; }),
  }), [feed.data]);

  const scope = area ? { city: area } : {};
  const places = useResource(async () => {
    const entries = await Promise.all([
      ...facets.types.map((t) => placeCount({ ...scope, type: t.slug }).then((n) => [`type:${t.slug}`, n])),
      ...facets.cats.map((c) => placeCount({ ...scope, cat: c.slug }).then((n) => [`cat:${c.slug}`, n])),
    ]);
    return Object.fromEntries(entries);
  }, JSON.stringify([facets, area]));

  const browse = (params) => router.push({ pathname: '/(tabs)/find', params: { ...params, ...(area ? { city: area } : {}) } });
  const tileWidth = (Dimensions.get('window').width - theme.space.s4 * 2 - theme.space.s3) / 2;

  return (
    <>
      <Screen
        padded={false}
        scroll={false}
        header={(
          <HomeHeader
            greeting={session.isMember && firstName ? `Hi ${firstName}` : 'AccoFinder'}
            branded={!(session.isMember && firstName)}
            area={areaLabel(area)}
            unread={unread}
            onArea={() => setAreaOpen(true)}
          />
        )}
      >
        <FlatList
          data={items}
          keyExtractor={(item) => String(item.id)}
          contentContainerStyle={{ padding: theme.space.s4, gap: theme.space.s4 }}
          showsVerticalScrollIndicator={false}
          refreshControl={(
            <RefreshControl
              refreshing={feed.loading}
              tintColor={theme.c.primary600}
              onRefresh={() => { feed.refetch(); tax.refetch(); apps.refetch(); places.refetch(); bell.refetch(); }}
            />
          )}
          ListHeaderComponent={(
            <View style={{ gap: theme.space.s4 }}>
              {!api.ready || session.status === 'offline' ? (
                <Notice
                  tone="warning"
                  title="Not connected"
                  action={<Button label="Diagnostics" variant="secondary" size="sm" onPress={() => router.push('/diagnostics')} />}
                >
                  {'This phone cannot reach the server yet. Open Diagnostics to set the address of the computer running AccoFinder.'}
                </Notice>
              ) : null}

              {session.isMember && !session.user.is_verified ? (
                <Card pressable onPress={() => router.push('/auth/verify')} style={{ gap: theme.space.s1 }}>
                  <Row gap={theme.space.s3} center>
                    <Icon name="shield-check" size={theme.size.iconMd} color={theme.c.primary600} />
                    <View style={{ flex: 1 }}>
                      <Tx t="subheading">Verify your account to apply</Tx>
                      <Tx t="caption" color={theme.c.ink600}>Takes under a minute</Tx>
                    </View>
                    <Icon name="chevron-right" size={theme.size.iconSm} color={theme.c.ink600} />
                  </Row>
                </Card>
              ) : null}

              <Card pressable onPress={() => router.push('/updates')} style={{ padding: theme.space.s3 }}>
                <Row gap={theme.space.s3} center>
                  <Icon name="bell" size={theme.size.iconMd} color={theme.c.primary600} />
                  <View style={{ flex: 1 }}>
                    <Tx t="subheading">Updates for you</Tx>
                    <Tx t="caption" color={theme.c.ink600}>
                      {updateCount
                        ? `${updateCount} update${updateCount === 1 ? '' : 's'}${unread ? ` · ${unread} unread` : ''}`
                        : 'Nothing new from landlords or staff yet'}
                    </Tx>
                  </View>
                  <Icon name="chevron-right" size={theme.size.iconSm} color={theme.c.ink600} />
                </Row>
              </Card>

              {recent.length ? (
                <Section
                  title="Continue looking"
                  note="on this device"
                  action={{ label: 'All saved', onPress: () => router.push('/shortlist') }}
                >
                  <FlatList
                    horizontal
                    data={recent}
                    keyExtractor={(item) => String(item.id)}
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={{ gap: theme.space.s3 }}
                    renderItem={({ item }) => (
                      <View style={{ width: 200 }}>
                        <ListingCard listing={item} compact onPress={() => open(item.id)} />
                      </View>
                    )}
                  />
                  <Pressable accessibilityRole="button" onPress={async () => { await clearRecent(); setRecent([]); }}>
                    <Tx t="caption" color={theme.c.ink600}>Clear this device’s history</Tx>
                  </Pressable>
                </Section>
              ) : null}

              {session.isMember && (apps.data?.applications || []).length ? (
                <Section title="Your applications" action={{ label: 'See all', onPress: () => router.push('/applications') }}>
                  {apps.data.applications.slice(0, 3).map((row) => (
                    <ApplicationRow key={row.id} row={row} />
                  ))}
                </Section>
              ) : null}
            </View>
          )}
          ListEmptyComponent={feed.loading ? <Loading label="Loading listings…" /> : (
            <Empty
              title={area ? `Nothing live in ${area}` : 'No live listings yet'}
              body={area
                ? 'This area has no place on the market right now. Choose Everywhere to see the whole stock.'
                : 'When a landlord publishes a room or flat it appears here.'}
              action={area ? <Button label="Choose an area" variant="secondary" onPress={() => setAreaOpen(true)} /> : null}
            />
          )}
          ItemSeparatorComponent={() => <View style={{ height: theme.space.s3 }} />}
          renderItem={({ item }) => <ListingCard listing={item} onPress={() => open(item.id)} />}
          ListFooterComponent={(
            <View style={{ gap: theme.space.s4, paddingTop: theme.space.s4 }}>
              <Section title="Browse by type" note={area ? `in ${area}` : 'live stock'}>
                {facets.types.length ? (
                  <View style={{ gap: theme.space.s3 }}>
                    <Row gap={theme.space.s3} wrap>
                      {facets.types.map((t) => (
                        <View key={t.slug} style={{ width: tileWidth }}>
                          <TypeTile
                            name={t.name}
                            places={places.data?.[`type:${t.slug}`]}
                            onPress={() => browse({ type: t.slug })}
                          />
                        </View>
                      ))}
                    </Row>
                  </View>
                ) : <Tx t="supporting" color={theme.c.ink600}>No live place to group yet.</Tx>}
              </Section>

              <Section title="Browse by category" note="the taxonomy the site publishes">
                <Row gap={theme.space.s2} wrap>
                  {facets.cats.length ? facets.cats.map((c) => (
                    <Chip
                      key={c.slug}
                      label={places.data?.[`cat:${c.slug}`] === undefined
                        ? c.name
                        : `${c.name} (${places.data[`cat:${c.slug}`] ?? 0})`}
                      onPress={() => browse({ cat: c.slug })}
                    />
                  )) : (tax.data?.categories || []).map((cat) => (
                    <Chip key={cat.slug} label={cat.name} onPress={() => browse({ cat: cat.slug })} />
                  ))}
                </Row>
              </Section>

              <Button label="Search everything" variant="secondary" icon="search" onPress={() => router.navigate('/(tabs)/find')} />
            </View>
          )}
        />
      </Screen>

      <AreaSheet
        visible={areaOpen}
        onClose={() => setAreaOpen(false)}
        current={area}
        onConfirm={async (city) => { await saveArea(city); setAreaOpen(false); }}
        onSearch={(q) => router.push({ pathname: '/(tabs)/find', params: { q } })}
      />
    </>
  );
}

/** B1's bar is left-aligned with the area pill, so it is not the shared centred Header. */
function HomeHeader({ greeting, branded, area, unread, onArea }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View style={{ paddingTop: insets.top + theme.space.s3, paddingBottom: theme.space.s2, paddingHorizontal: theme.space.s4, backgroundColor: theme.c.canvas, gap: theme.space.s2 }}>
      {branded ? (
        <Row gap={theme.space.s2} center>
          <BrandMark size={theme.size.iconSm} />
          <Tx t="caption" color={theme.c.ink600}>{greeting}</Tx>
        </Row>
      ) : (
        <Tx t="caption" color={theme.c.ink600}>{greeting}</Tx>
      )}
      <Row gap={theme.space.s2} center>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Area: ${area}. Choose an area`}
          onPress={onArea}
          style={({ pressed }) => [
            styles.pill,
            {
              height: theme.size.targetMin,
              paddingHorizontal: theme.space.s3,
              borderRadius: theme.radius.radiusPill,
              backgroundColor: pressed ? theme.c.primary100 : theme.c.borderFaint,
              gap: theme.space.s2,
              flex: 1,
            },
          ]}
        >
          <Icon name="pin" size={theme.size.iconMd} color={theme.c.primary600} />
          <Tx t="subheading" style={{ flex: 1 }} numberOfLines={1}>{area}</Tx>
          <Icon name="chevron-down" size={theme.size.iconSm} color={theme.c.ink600} />
        </Pressable>
        <Bell unread={unread} />
        <Touch icon="messages" label="Messages" onPress={() => router.push('/messages')} />
      </Row>
    </View>
  );
}

function TypeTile({ name, places, onPress }) {
  const theme = useTheme();
  return (
    <Card pressable onPress={onPress} style={{ gap: theme.space.s3, padding: theme.space.s3 }}>
      <View style={{
        height: 72,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.c.primary100,
        borderRadius: theme.radius.radiusControl,
      }}
      >
        <Icon name={typeGlyph(name)} size={theme.size.iconLg} color={theme.c.primary600} />
      </View>
      <Tx t="subheading" numberOfLines={1}>{name}</Tx>
      <Tx t="caption" color={theme.c.ink600}>
        {places === undefined || places === null ? 'counting…' : `${places} place${places === 1 ? '' : 's'}`}
      </Tx>
    </Card>
  );
}

function typeGlyph(name) {
  const text = String(name || '').toLowerCase();
  if (/room|hostel|bed/.test(text)) return 'bed';
  if (/student|share|communit|co-?liv|dorm/.test(text)) return 'community';
  if (/house|cottage|villa|townhouse/.test(text)) return 'house';
  return 'key';
}

function Bell({ unread }) {
  return <Touch icon="bell" label="Notifications" dot={unread > 0} onPress={() => router.push('/notifications')} />;
}

function ApplicationRow({ row }) {
  const theme = useTheme();
  const tone = { pending: 'warning', accepted: 'success', declined: 'danger', withdrawn: 'neutral' }[row.status] || 'neutral';
  return (
    <Card pressable onPress={() => router.push(`/applications/${row.id}`)} style={{ padding: theme.space.s3 }}>
      <Row between center>
        <Tx t="supporting" style={{ flex: 1 }} numberOfLines={1}>{row.listing?.title || `Listing ${row.listing_id}`}</Tx>
        <Badge label={STATUS_WORDS[row.status] || row.status} tone={tone} />
      </Row>
    </Card>
  );
}

function Section({ title, note, action, children }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.s2 }}>
      <Row between center>
        <Row gap={theme.space.s2} center>
          <Tx t="subheading">{title}</Tx>
          {note ? <Tx t="caption" color={theme.c.ink600}>{note}</Tx> : null}
        </Row>
        {action ? <Pressable accessibilityRole="button" onPress={action.onPress} hitSlop={8}><Tx t="label" color={theme.c.primary600}>{action.label}</Tx></Pressable> : null}
      </Row>
      {children}
    </View>
  );
}

const styles = {
  pill: { flexDirection: 'row', alignItems: 'center' },
};
