import React from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { Button, Card, Empty, Header, Loading, Notice, Row, Screen, Tx } from '../components/kit';
import { Icon } from '../components/Icon';
import { NotificationRow } from '../components/NotificationRow';
import * as Client from '../api/client';
import { useArea } from '../state/area';
import { daysAgo } from '../state/notify';
import { useResource } from '../state/useResource';
import { useShortlist } from '../state/shortlist';
import { useSession } from '../state/session';
import { priceText, useTheme } from '../theme';

const NEW_WITHIN_DAYS = 7;

/**
 * Hi-fi B2: the two things the app can honestly call a recommendation, plus the bell.
 *
 * The prototype's "Price drop" card needs a price history and "Matches your saved search"
 * needs a saved-search table; neither exists on this server, so the "For you" pair is
 * built from what does: places published in the last week in the chosen area, and the
 * member's applications that are still waiting on a landlord.
 */
export default function Updates() {
  const theme = useTheme();
  const session = useSession();
  const area = useArea();
  const bell = useResource(() => Client.notifications());
  const feed = useResource(() => Client.listings(area ? { city: area } : undefined), area);
  const apps = useResource(() => (session.isMember ? Client.applications() : Promise.resolve({ applications: [] })), session.isMember);
  const shortlist = useShortlist();

  const items = bell.data?.items || [];
  const unread = Number(bell.data?.unread || 0);
  const fresh = (feed.data?.listings || []).filter((l) => {
    const age = daysAgo(l.created_at);
    return age !== null && age <= NEW_WITHIN_DAYS;
  });
  const waiting = (apps.data?.applications || []).filter((row) => row.status === 'pending');
  const newest = fresh[0];

  return (
    <Screen
      padded={false}
      scroll={false}
      header={(
        <Header
          title="Updates for you"
          subtitle={unread ? `${unread} unread` : 'Landlords and staff'}
          onBack={() => router.back()}
          right={<Icon name="bell" size={theme.size.iconMd} color={theme.c.ink700} />}
        />
      )}
      footer={(
        <View style={{ paddingHorizontal: theme.space.s4, gap: theme.space.s2 }}>
          <Row between center>
            <Tx t="supporting" color={theme.c.ink600}>Shortlist</Tx>
            <Tx t="subheading">{`${shortlist.count} place${shortlist.count === 1 ? '' : 's'}`}</Tx>
          </Row>
          <Button
            label="Review shortlist"
            icon="heart"
            disabled={!shortlist.count}
            onPress={() => router.push('/shortlist')}
          />
        </View>
      )}
    >
      <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>
        <Tx t="supporting" color={theme.c.ink600}>
          Every alert and offer from landlords and staff appears here.
        </Tx>

        <View style={{ gap: theme.space.s2 }}>
          <Tx t="heading">For you</Tx>
          {feed.loading && !feed.data ? <Loading label="Reading the live stock…" /> : null}
          {newest ? (
            <Card style={{ gap: theme.space.s2 }}>
              <Row gap={theme.space.s2} center>
                <Icon name="bell" size={theme.size.iconMd} color={theme.c.primary600} />
                <Tx t="subheading">{`${fresh.length} new place${fresh.length === 1 ? '' : 's'} ${area ? `in ${area}` : 'live'}`}</Tx>
              </Row>
              <Tx t="caption" color={theme.c.ink600}>
                {`Published in the last ${NEW_WITHIN_DAYS} days. Newest: ${newest.title} · ${priceText(newest)}`}
              </Tx>
              <Button
                label="See places"
                size="sm"
                style={{ alignSelf: 'flex-start' }}
                onPress={() => router.push({ pathname: '/(tabs)/find', params: area ? { city: area } : {} })}
              />
            </Card>
          ) : null}
          {session.isMember && waiting.length ? (
            <Card style={{ gap: theme.space.s2 }}>
              <Row gap={theme.space.s2} center>
                <Icon name="applications" size={theme.size.iconMd} color={theme.c.warning700} />
                <Tx t="subheading">{`${waiting.length} application${waiting.length === 1 ? '' : 's'} still waiting`}</Tx>
              </Row>
              <Tx t="caption" color={theme.c.ink600}>The landlord has not answered these yet.</Tx>
              <Button
                label="Track them"
                variant="secondary"
                size="sm"
                style={{ alignSelf: 'flex-start' }}
                onPress={() => router.push('/applications')}
              />
            </Card>
          ) : null}
          {!feed.loading && !newest && !(session.isMember && waiting.length) ? (
            <Tx t="supporting" color={theme.c.ink600}>
              Nothing to surface yet. This server has no live place published in the last
              {' '}{NEW_WITHIN_DAYS} days{session.isMember ? ', and none of your applications is pending.' : '.'}
            </Tx>
          ) : null}
        </View>

        <View style={{ gap: theme.space.s2 }}>
          <Row between center>
            <Tx t="heading">All updates</Tx>
            <Tx t="caption" color={theme.c.ink600}>{`${items.length} update${items.length === 1 ? '' : 's'}`}</Tx>
          </Row>
          {bell.error ? <Notice tone="danger" title="The bell did not load">{bell.error.message}</Notice> : null}
          {bell.loading && !bell.data ? <Loading label="Reading your updates…" /> : null}
          {items.length ? items.slice(0, 8).map((item) => <NotificationRow key={String(item.id)} item={item} />) : null}
          {!bell.loading && !items.length && !bell.error ? (
            <Empty
              icon="bell"
              title="No updates yet"
              body="A row appears when a landlord or the staff answers you. The notify service is not running on this machine, so the bell is legitimately empty."
              action={<Button label="Log in" variant="secondary" size="sm" onPress={() => router.push('/auth/login')} />}
            />
          ) : null}
          {items.length > 8 ? (
            <Button label="Review all notifications" variant="secondary" onPress={() => router.push('/notifications')} />
          ) : null}
        </View>
      </View>
    </Screen>
  );
}
