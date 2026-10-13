import React, { useState } from 'react';
import { Pressable, SectionList, View } from 'react-native';
import { router } from 'expo-router';
import {
  Button, Empty, Header, Loading, Notice, Screen, Tx,
} from '../components/kit';
import { NotificationRow } from '../components/NotificationRow';
import * as Client from '../api/client';
import { groupRows } from '../state/notify';
import { useResource } from '../state/useResource';
import { useSession } from '../state/session';
import { useTheme } from '../theme';

/**
 * Hi-fi F1: the member's bell, grouped by what the engine actually sends.
 *
 * The rows are exactly what `GET /api/notifications` returns (see `state/notify.js` for
 * the kind catalog behind the headers), and each row's own `href` decides whether the tap
 * goes to E7, D1, or nowhere. The prototype's per-row dismiss is not here because no
 * route deletes a notification; read state is the closest real affordance.
 */
export default function Notifications() {
  const theme = useTheme();
  const session = useSession();
  const bell = useResource(() => Client.notifications());
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState(null);

  const items = bell.data?.items || [];
  const unread = Number(bell.data?.unread || 0);
  const off = busy || !items.length;
  const sections = groupRows(items);

  const markAllRead = async () => {
    setBusy(true);
    try {
      // The engine owns read state, so the answer says whether anything moved.
      setOutcome(await Client.markNotificationsRead());
      await bell.refetch();
    } catch (err) {
      setOutcome({ ok: false, problem: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      padded={false}
      scroll={false}
      header={(
        <Header
          title="Notifications"
          subtitle={unread ? `${unread} unread` : 'Answers to you'}
          onBack={() => router.back()}
          right={(
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Mark all read"
              accessibilityState={{ disabled: off, busy }}
              onPress={off ? undefined : markAllRead}
              hitSlop={theme.space.s2}
              style={{ paddingHorizontal: theme.space.s1 }}
            >
              <Tx t="label" color={off ? theme.c.disabledFg : theme.c.primary600} numberOfLines={1}>
                {busy ? 'Marking…' : 'Mark all read'}
              </Tx>
            </Pressable>
          )}
        />
      )}
    >
      <SectionList
        sections={sections}
        keyExtractor={(item) => String(item.id)}
        contentContainerStyle={{ padding: theme.space.s4, gap: theme.space.s3 }}
        showsVerticalScrollIndicator={false}
        stickySectionHeadersEnabled={false}
        ListHeaderComponent={(
          <View style={{ gap: theme.space.s3 }}>
            {bell.error ? (
              <Notice
                tone="danger"
                title="The bell did not load"
                action={<Button label="Try again" variant="secondary" size="sm" onPress={bell.refetch} />}
              >
                {bell.error.message}
              </Notice>
            ) : null}

            {outcome ? (
              outcome.ok ? (
                <Notice tone="success" title="Read state written">
                  {`${outcome.updated} row(s) marked read, ${outcome.unread || 0} still unread.`}
                </Notice>
              ) : (
                <Notice tone="warning" title="Nothing was marked read">
                  {outcome.problem || 'The notification engine did not answer.'}
                </Notice>
              )
            ) : null}

            {!session.isMember ? (
              <Notice tone="info" title="No member is signed in">
                {'The bell is a person\'s post: while this app is a guest, the server answers an empty list by design.'}
              </Notice>
            ) : null}
          </View>
        )}
        ListEmptyComponent={bell.loading && !bell.data
          ? <Loading label="Reading your notifications…" />
          : (bell.error ? null : (
            <Empty
              icon="bell"
              title="Nothing to read"
              body="A notification arrives when a landlord answers you. The notify service is not running on this machine, so this list can legitimately be empty."
              action={!session.isMember ? (
                <Button label="Log in" variant="secondary" size="sm" onPress={() => router.push('/auth/login')} />
              ) : (
                <Button label="Updates for you" variant="secondary" size="sm" onPress={() => router.push('/updates')} />
              )}
            />
          ))}
        renderItem={({ item }) => <NotificationRow item={item} />}
        renderSectionHeader={({ section }) => (
          <Tx t="label" color={theme.c.ink600} style={styles.eyebrow}>
            {`${section.title.toUpperCase()} · ${section.data.length}`}
          </Tx>
        )}
        ItemSeparatorComponent={() => <View style={{ height: theme.space.s1 }} />}
        SectionSeparatorComponent={() => <View style={{ height: theme.space.s3 }} />}
      />
    </Screen>
  );
}

const styles = {
  eyebrow: { letterSpacing: 0.6 },
};
