import React, { useState } from 'react';
import { Pressable, View } from 'react-native';
import { router } from 'expo-router';
import {
  Badge, Button, Card, Chip, Empty, Header, Loading, Notice, Row, Screen, Tx,
} from '../../../components/kit';
import { SeekerMode } from '../../../components/SeekerMode';
import { LandlordBar } from '../../../components/LandlordBar';
import { Icon } from '../../../components/Icon';
import * as Landlord from '../../../api/LandlordGateway';
import { useResource } from '../../../state/useResource';
import { useSession } from '../../../state/session';
import { STATUS_TONES, STATUS_WORDS, dateLabel, initials, stampDay, useTheme } from '../../../theme';

/**
 * M3's list — everyone who has applied to this landlord's units, in the order the portal sent.
 *
 * Two things are deliberately not done on the phone. The rows are not re-sorted: the portal already
 * returns them newest-first, and a phone re-ordering its own copy is how two interfaces end up
 * showing a landlord different lists. And the filter is a query string, not a pass over loaded rows
 * — `?status=pending` is the portal's own `forLandlord` filter, so the waiting count a landlord taps
 * is the same number the dashboard band counts rather than whatever happened to be loaded.
 */

export default function LandlordApplications() {
  const theme = useTheme();
  const session = useSession();
  const [waiting, setWaiting] = useState(false);

  const feed = useResource(
    () => Landlord.applications(waiting ? { status: 'pending' } : {}),
    `applications|${waiting ? 'pending' : 'all'}|${session.isLandlord}`,
  );
  // The waiting count is the dashboard's, not a length of this page: the list is capped at 200
  // rows by the portal, and a count read off a capped page would quietly understate it.
  const band = useResource(() => (session.isLandlord ? Landlord.dashboard() : Promise.resolve(null)), `dash|${session.isLandlord}`);
  const pending = (band.data && band.data.applications && band.data.applications.pending) || 0;

  const header = (
    <Header title="Applications" back={false} right={<SeekerMode />} />
  );
  const footer = <LandlordBar />;

  if (!session.ready) {
    return <Screen scroll={false} padded={false} header={header} footer={footer}><Loading label="Checking your session…" /></Screen>;
  }
  if (!session.isLandlord) {
    return (
      <Screen scroll={false} header={header} footer={footer}>
        <Empty
          icon="applications"
          title="Applications arrive for a landlord"
          body="This is the list of people who have applied to your units. Your own applications are under Account."
          action={<Button label="Log in" onPress={() => router.push('/auth/login')} />}
        />
      </Screen>
    );
  }
  if (feed.loading && !feed.data) {
    return <Screen scroll={false} header={header} footer={footer}><Loading label="Loading applications…" /></Screen>;
  }
  if (!feed.data) {
    return (
      <Screen scroll={false} header={header} footer={footer}>
        <Notice
          tone="danger"
          title="The applications did not load"
          action={<Button label="Try again" size="sm" onPress={feed.refetch} />}
        >
          {feed.error ? feed.error.message : 'The portal gave the phone nothing to draw.'}
        </Notice>
      </Screen>
    );
  }

  const rows = feed.data.applications || [];
  const offline = Boolean(feed.error);

  return (
    <Screen scroll header={header} footer={footer}>
      <View style={{ gap: theme.space.s3 }}>
        <Row gap={theme.space.s2} wrap>
          <Chip label="All" active={!waiting} onPress={() => setWaiting(false)} />
          <Chip label={waiting ? `Waiting · ${pending}` : `Waiting (${pending})`} active={waiting} onPress={() => setWaiting(true)} />
        </Row>

        {offline ? (
          <Notice tone="warning" title="You’re offline">
            This is what you last saw. The portal is not answering, so a decision pressed now would
            not reach it.
          </Notice>
        ) : null}

        {rows.length === 0 ? (
          <Empty
            icon="applications"
            title={waiting ? 'Nothing is waiting on you.' : 'No applications yet.'}
            body={waiting
              ? 'Every application you have received has been decided. New ones land here and in your bell.'
              : 'When a seeker applies to one of your units it appears here, newest first.'}
            action={waiting
              ? <Button label="Show all" variant="secondary" onPress={() => setWaiting(false)} />
              : <Button label="See your units" onPress={() => router.push('/landlord/units')} />}
          />
        ) : rows.map((a) => (
          <Card key={a.id} style={{ padding: 0 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push(`/landlord/applications/${a.id}`)}
              style={({ pressed }) => [{
                padding: theme.space.s3,
                gap: theme.space.s2,
                opacity: pressed ? 0.75 : 1,
              }]}
            >
              <Row gap={theme.space.s3} center>
                <View style={[styles.avatar, {
                  width: theme.size.avatarMd,
                  height: theme.size.avatarMd,
                  borderRadius: theme.size.avatarMd / 2,
                  backgroundColor: theme.c.primary100,
                }]}
                >
                  <Tx t="label" color={theme.c.primary800}>{initials(a.applicant && a.applicant.name)}</Tx>
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                  <Tx t="subheading" numberOfLines={1}>{(a.applicant && a.applicant.name) || 'An applicant'}</Tx>
                  <Tx t="caption" color={theme.c.ink600} numberOfLines={1}>
                    {a.unit?.title || a.listing_title || 'A unit you no longer list'}
                  </Tx>
                </View>
                <Badge
                  label={STATUS_WORDS[a.status] || a.status}
                  tone={STATUS_TONES[a.status] || 'neutral'}
                />
              </Row>
              <Row gap={theme.space.s2} between center>
                <Tx t="caption" color={theme.c.ink600}>
                  {`Applied ${stampDay(a.created_at)} · wants ${dateLabel(a.move_in_date) || 'no date given'}`}
                </Tx>
                <Icon name="chevron-right" size={theme.size.iconSm} color={theme.c.ink600} />
              </Row>
            </Pressable>
          </Card>
        ))}

        <Tx t="caption" color={theme.c.ink600}>
          Opening one shows what the applicant shared and what your own calendar says about the day
          they asked for — accept and decline are the portal’s, the same two buttons the web has.
        </Tx>
      </View>
    </Screen>
  );
}

const styles = {
  avatar: { alignItems: 'center', justifyContent: 'center' },
};
