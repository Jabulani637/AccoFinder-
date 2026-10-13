import React from 'react';
import { Pressable, View } from 'react-native';
import { router } from 'expo-router';
import {
  Badge, Button, Card, Header, Notice, Row, Screen, Tx, Touch,
} from '../../components/kit';
import { Icon } from '../../components/Icon';
import * as Client from '../../api/client';
import { useShortlist } from '../../state/shortlist';
import { useResource } from '../../state/useResource';
import { useSession } from '../../state/session';
import { STATUS_TONES, STATUS_WORDS, initials, priceText, useTheme } from '../../theme';

/**
 * Hi-fi G1.
 *
 * The prototype's profile line is "email · phone". `/api/me` publishes
 * `id, full_name, email, role, is_verified, is_suspended` and keeps the phone number in the
 * staff-only record, so the line carries the email alone rather than inventing a number.
 */
export default function Account() {
  const theme = useTheme();
  const session = useSession();
  const shortlist = useShortlist();
  const readiness = useResource(
    () => (session.isMember ? Client.tenantProfile() : Promise.resolve(null)),
    session.isMember,
  );
  const apps = useResource(
    () => (session.isMember ? Client.applications() : Promise.resolve({ applications: [] })),
    session.isMember,
  );
  const bell = useResource(() => Client.notifications(), session.isMember);
  const percent = readiness.data?.readiness?.percent;
  const unread = bell.data?.unread || 0;
  const recent = (apps.data?.applications || [])[0] || null;

  const headerRight = (
    <>
      <Touch icon="bell" dot={unread > 0} label={unread ? `${unread} unread notifications` : 'Notifications'} onPress={() => router.push('/notifications')} />
      <Touch icon="messages" label="Messages" onPress={() => router.push('/messages')} />
    </>
  );

  if (session.status === 'offline') {
    return (
      <Screen padded={false} scroll={false} header={<Header back={false} title="Account" />}>
        <View style={{ padding: theme.space.s4 }}>
          <Notice
            tone="warning"
            title="The server is not answering"
            action={<Button label="Diagnostics" variant="secondary" size="sm" onPress={() => router.push('/diagnostics')} />}
          >
            {'The app could not read your session. Check the address in Diagnostics.'}
          </Notice>
        </View>
      </Screen>
    );
  }

  if (!session.isMember) {
    return (
      <Screen padded={false} scroll={false} header={<Header back={false} title="Account" right={headerRight} />}>
        <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>
          <Card style={{ gap: theme.space.s3, alignItems: 'flex-start' }}>
            <Tx t="heading">Not signed in</Tx>
            <Tx t="supporting" color={theme.c.ink600}>
              Listings and search stay open to everyone. An account is what lets you apply and track a decision.
            </Tx>
            <Button label="Log in" style={{ alignSelf: 'stretch' }} onPress={() => router.push('/auth/login')} />
            <Button label="Create an account" variant="secondary" style={{ alignSelf: 'stretch' }} onPress={() => router.push('/auth/register')} />
          </Card>
          <Tx t="caption" color={theme.c.ink600}>Signed in on the website? Use the same email here.</Tx>
        </View>
      </Screen>
    );
  }

  const user = session.user;
  return (
    <Screen padded={false} scroll={false} header={<Header back={false} title="Account" right={headerRight} />}>
      <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>
        <Row gap={theme.space.s3} center>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Settings"
            onPress={() => router.push('/settings')}
            style={({ pressed }) => [styles.avatar, {
              width: theme.size.avatarLg,
              height: theme.size.avatarLg,
              borderRadius: theme.size.avatarLg / 2,
              backgroundColor: theme.c.primary600,
              opacity: pressed ? 0.85 : 1,
            }]}
          >
            <Tx t="heading" color={theme.c.onPrimary}>{initials(user.full_name)}</Tx>
          </Pressable>
          <View style={{ flex: 1, gap: 2 }}>
            <Tx t="heading" numberOfLines={1}>{user.full_name}</Tx>
            <Tx t="caption" color={theme.c.ink600} numberOfLines={1}>{user.email}</Tx>
            {user.is_verified ? <Badge label="Verified" tone="success" /> : <Badge label="Not verified" tone="warning" />}
          </View>
        </Row>

        <Row between center>
          <Tx t="heading">Recent application</Tx>
          <Button label="All applications" variant="ghost" size="sm" onPress={() => router.push('/applications')} />
        </Row>

        {recent ? (
          <Card style={{ gap: theme.space.s3 }}>
            <Row between center>
              <Row gap={theme.space.s2} center>
                <Icon name="file" size={theme.size.iconMd} color={theme.c.primary600} />
                <View style={{ gap: 2 }}>
                  <Tx t="subheading">Application {recent.id}</Tx>
                  <Tx t="caption" color={theme.c.ink600}>{recent.created_at ? String(recent.created_at).slice(0, 10) : ''}</Tx>
                </View>
              </Row>
              <Badge
                label={STATUS_WORDS[recent.status] || recent.status}
                tone={STATUS_TONES[recent.status] || 'neutral'}
              />
            </Row>
            <Row between center>
              <Tx t="supporting" color={theme.c.ink600} numberOfLines={1} style={{ flex: 1 }}>
                {recent.listing?.title || 'Listing removed'}
              </Tx>
              {recent.listing ? <Tx t="label">{priceText(recent.listing)}</Tx> : null}
            </Row>
            <Row gap={theme.space.s3} center>
              <Button label="Message" variant="secondary" style={{ flex: 1 }} onPress={() => router.push('/messages')} />
              <Button label="Track" variant="ghost" onPress={() => router.push(`/applications/${recent.id}`)} />
            </Row>
          </Card>
        ) : (
          <Card style={{ gap: theme.space.s2 }}>
            <Tx t="subheading">No application yet</Tx>
            <Tx t="supporting" color={theme.c.ink600}>
              Shortlist a place and send the note — the landlord answers here and in their portal.
            </Tx>
            <Button label="Find a place" onPress={() => router.navigate('/(tabs)/find')} />
          </Card>
        )}

        <Tx t="label" color={theme.c.ink600}>YOUR ACCOUNT</Tx>
        <Card style={{ padding: 0, gap: 0 }}>
          <Item
            icon="applications"
            label="Application history"
            note={`${(apps.data?.applications || []).length} application${(apps.data?.applications || []).length === 1 ? '' : 's'}`}
            onPress={() => router.push('/applications')}
          />
          <Item
            icon="heart"
            label="Saved places"
            note={`${shortlist.count} on this phone`}
            onPress={() => router.push('/shortlist')}
          />
          <Item
            icon="card"
            label="Payment methods"
            note="the payments service is not running on this machine"
            disabled
          />
          <Item
            icon="settings"
            label="Settings"
            note="text size, appearance and the server this app talks to"
            onPress={() => router.push('/settings')}
            last
          />
        </Card>

        {session.isLandlord ? (
          <>
            <Tx t="label" color={theme.c.ink600}>LANDLORD</Tx>
            <Card style={{ padding: 0, gap: 0 }}>
              <Item
                icon="house"
                label="Landlord tools"
                note="your portfolio, unit dates and the applications waiting on you"
                onPress={() => router.push('/landlord')}
                last
              />
            </Card>
          </>
        ) : null}

        {typeof percent === 'number' && percent < 100 ? (
          <Card style={{ gap: theme.space.s1 }}>
            <Row between center>
              <Tx t="label" color={theme.c.ink700}>Rental profile</Tx>
              <Tx t="label">{percent}%</Tx>
            </Row>
            <View style={[styles.track, { height: 6, borderRadius: 3, backgroundColor: theme.c.borderFaint }]}>
              <View style={{ width: `${Math.max(2, Math.min(100, percent))}%`, height: 6, borderRadius: 3, backgroundColor: theme.c.primary600 }} />
            </View>
            <Tx t="caption" color={theme.c.ink600}>
              A landlord cannot assess what is missing. The profile form is 30-odd questions and
              is still filled in on the website.
            </Tx>
          </Card>
        ) : null}

        <Button label="Log out" variant="secondary" icon="key" onPress={async () => { await session.signOut(); }} />
      </View>
    </Screen>
  );
}

function Item({ icon, label, note, onPress, disabled, last }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      onPress={disabled ? undefined : onPress}
      style={({ pressed }) => [
        styles.item,
        { paddingHorizontal: theme.space.s4, paddingVertical: theme.space.s3, gap: theme.space.s3, borderBottomWidth: last ? 0 : 1, borderBottomColor: theme.c.borderFaint, opacity: disabled ? 0.45 : pressed ? 0.7 : 1 },
      ]}
    >
      <Icon name={icon} size={theme.size.iconMd} color={theme.c.primary600} />
      <View style={{ flex: 1 }}>
        <Tx t="subheading">{label}</Tx>
        {note ? <Tx t="caption" color={theme.c.ink600}>{note}</Tx> : null}
      </View>
      <Icon name="chevron-right" size={theme.size.iconSm} color={theme.c.ink600} />
    </Pressable>
  );
}

const styles = {
  avatar: { alignItems: 'center', justifyContent: 'center' },
  item: { flexDirection: 'row', alignItems: 'center' },
  track: { overflow: 'hidden' },
};
