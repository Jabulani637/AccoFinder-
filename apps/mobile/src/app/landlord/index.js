import React, { useState } from 'react';
import { Linking, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import {
  Badge, Button, Card, Divider, Empty, Header, Loading, Notice, Row, Screen, Sheet, Touch, Tx,
} from '../../components/kit';
import { UnitSheet } from '../../components/UnitSheet';
import { LandlordBar } from '../../components/LandlordBar';
import { SeekerMode } from '../../components/SeekerMode';
import * as Landlord from '../../api/LandlordGateway';
import { api } from '../../api/config';
import { useResource } from '../../state/useResource';
import { useSession } from '../../state/session';
import { dateLabel, priceText, useTheme } from '../../theme';

/**
 * M1 — the landlord's home on a phone (2-screens/03 §M1).
 *
 * Every number on this screen is the portal's. The counts come from `GET /api/dashboard`, which is
 * the same read L1's stat tiles and attention band render, so "waiting more than 3 days" is counted
 * once for both interfaces rather than re-derived from timestamps here — a phone that subtracted
 * dates would be a second implementation of the landlord's own queue, and the two would drift.
 *
 * The property switcher only exists when there is something to switch between (§M1's empty rule).
 * The vacant list reads `GET /api/properties/:id`, the same unit rows L2 draws with the calendar's
 * derived dates.
 *
 * Offline is a state this screen claims out loud: the tiles stay readable, every action is disabled,
 * and the strip says when the data was last seen (3-states/01 §M1 offline).
 */

function Section({ title, note, action, children }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.s2 }}>
      <Row between center>
        <Row gap={theme.space.s2} center>
          <Tx t="subheading">{title}</Tx>
          {note ? <Tx t="caption" color={theme.c.ink600}>{note}</Tx> : null}
        </Row>
        {action ? (
          <Pressable accessibilityRole="button" onPress={action.onPress} disabled={action.disabled} hitSlop={8}>
            <Tx t="label" color={action.disabled ? theme.c.ink600 : theme.c.primary600}>{action.label}</Tx>
          </Pressable>
        ) : null}
      </Row>
      {children}
    </View>
  );
}

/** One line of the Today band: what the portal counted, and where a press goes. */
function Attention({ text, onPress, disabled }) {
  const theme = useTheme();
  return (
    <Card pressable={!disabled} onPress={disabled ? undefined : onPress} style={{ padding: theme.space.s3 }}>
      <Row between center gap={theme.space.s2}>
        <Tx t="body" style={{ flex: 1 }}>{text}</Tx>
        <Tx t="label" color={disabled ? theme.c.ink600 : theme.c.primary600}>Open</Tx>
      </Row>
    </Card>
  );
}

export default function LandlordHome() {
  const theme = useTheme();
  const session = useSession();
  const [chosen, setChosen] = useState(null);
  const [switcher, setSwitcher] = useState(false);
  const [sheet, setSheet] = useState(null);

  const feed = useResource(
    () => (session.isLandlord
      ? Promise.all([Landlord.dashboard(), Landlord.properties(), Landlord.applications()])
        .then(([d, p, a]) => ({ ...d, ...p, recent: a.applications || [], seen_at: new Date() }))
      : Promise.resolve(null)),
    String(session.isLandlord),
  );
  const data = feed.data;
  const offline = Boolean(feed.error && data);

  const properties = data ? data.properties : [];
  const property = properties.find((x) => x.id === chosen) || properties[0] || null;
  const units = useResource(
    () => (property && session.isLandlord ? Landlord.property(property.id) : Promise.resolve(null)),
    property ? property.id : 'none',
  );
  const rows = (units.data && units.data.units) || [];
  const vacant = rows.filter((u) => u.vacant_30);

  const pending = (data ? data.recent : []).filter((a) => a.status === 'pending');
  // The server answers newest-first, so the most overdue one is the last of the pending rows.
  const oldestPending = pending.length ? pending[pending.length - 1] : null;

  // Every state of this route is landlord mode, including the ones that have nothing to show, so
  // the bar and the way out are in all of them — a screen that drops the bar is a dead end.
  const header = (
    <Header
      title="Landlord"
      subtitle={data?.portfolio ? `${data.portfolio.totals.properties} propert${data.portfolio.totals.properties === 1 ? 'y' : 'ies'} · ${data.portfolio.totals.units} unit${data.portfolio.totals.units === 1 ? '' : 's'}` : ''}
      back={false}
      right={<SeekerMode />}
    />
  );
  const bar = <LandlordBar />;

  if (!session.ready) return <Screen scroll={false} padded={false} footer={bar}><Loading label="Checking your session…" /></Screen>;
  if (!session.isLandlord) {
    return (
      <Screen scroll={false} header={header} footer={bar}>
        <Empty
          icon="house"
          title="This is a landlord’s own data"
          body="An application belongs to the landlord a unit is listed under, and so does a calendar. Sign in with that account to see yours."
          action={<Button label="Log in" onPress={() => router.push('/auth/login')} />}
        />
      </Screen>
    );
  }
  if (!data && feed.loading) return <Screen scroll={false} header={header} footer={bar}><Loading label="Loading your portfolio…" /></Screen>;
  if (!data) {
    return (
      <Screen scroll={false} header={header} footer={bar}>
        <Notice
          tone="danger"
          title="Your portfolio did not load"
          action={<Button label="Try again" size="sm" busy={feed.loading} onPress={feed.refetch} />}
        >
          {feed.error ? feed.error.message : 'The portal gave the phone nothing to draw.'}
        </Notice>
      </Screen>
    );
  }

  const clock = data.seen_at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const staleCount = (data.attention && data.attention.stale_applications) || 0;
  const pastDates = (data.attention && data.attention.past_dates) || 0;
  const publishWanted = (data.portfolio && data.portfolio.stale) || 0;
  // No date maths here: the property tile's `next_free` is the calendar's own resolution, and the
  // unit whose resolved date equals it is the one that "becomes free".
  const freesNext = property ? rows.find((u) => property.next_free && u.next_free === property.next_free) : null;

  const band = [
    staleCount ? {
      key: 'waiting',
      text: `${staleCount} application${staleCount === 1 ? '' : 's'} have been waiting more than 3 days`,
      onPress: () => (oldestPending ? router.push(`/landlord/applications/${oldestPending.id}`) : router.push('/landlord/applications')),
    } : null,
    property && freesNext ? {
      key: 'frees',
      text: `${freesNext.title} becomes free on ${dateLabel(freesNext.next_free)}`,
      onPress: () => router.push(`/landlord/units/${freesNext.id}`),
    } : null,
    publishWanted ? {
      key: 'publish',
      text: `${publishWanted} unit${publishWanted === 1 ? '' : 's'} advertise a date your own calendar has already moved past`,
      onPress: () => router.push('/landlord/units'),
    } : null,
    pastDates ? {
      key: 'past',
      text: `${pastDates} unit${pastDates === 1 ? '' : 's'} still advertise a day that has gone by`,
      onPress: () => router.push('/landlord/units'),
    } : null,
  ].filter(Boolean);

  return (
    <Screen
      scroll
      footer={bar}
      header={header}
    >
      <View style={{ gap: theme.space.s4 }}>
        {offline ? (
          <Notice tone="warning" title="You’re offline">
            {`This is what you last saw at ${clock}. Nothing here has been sent — actions are turned off until the phone can reach the portal again.`}
          </Notice>
        ) : null}

        {properties.length === 0 ? (
          <Empty
            icon="house"
            title="You have no properties yet."
            body="A property is the building its units belong to. The form for one is on the web portal — this opens it, and the building shows up here after it is saved."
            action={(
              <Row gap={theme.space.s2} wrap>
                <Button label="Add your first property" onPress={() => Linking.openURL(`${api.portal}/properties/new`).catch(() => {})} />
                {data.unassigned && data.unassigned.length ? (
                  <Button label={`${data.unassigned.length} unit(s) not grouped yet`} variant="secondary" onPress={() => router.push('/landlord/units')} />
                ) : null}
              </Row>
            )}
          />
        ) : (
          <>
            <View style={{ gap: theme.space.s1 }}>
              {properties.length > 1 ? (
                <Touch
                  icon="chevron-down"
                  label={property.name}
                  disabled={offline}
                  onPress={() => setSwitcher(true)}
                  style={{ alignSelf: 'flex-start', padding: 0 }}
                />
              ) : (
                <Tx t="subheading">{property.name}</Tx>
              )}
              <Tx t="caption" color={theme.c.ink600}>
                {`${property.units} units · ${property.vacant_30} vacant · ${property.applicants_waiting} waiting`}
              </Tx>
              {/* L2's Add a unit, handed to the browser the same way: the form has fourteen fields and
                  a photo picker, and this build keeps both on the web. The id travels so L4 opens with
                  this building already chosen. */}
              <Button
                label="Add a unit on web"
                variant="ghost"
                size="sm"
                disabled={offline}
                onPress={() => Linking.openURL(`${api.portal}/listings/new?property_id=${property.id}`).catch(() => {})}
              />
            </View>

            <Section title="Today">
              {band.length === 0 ? (
                <Tx t="body" color={theme.c.ink600}>Nothing is waiting on you today.</Tx>
              ) : band.map((row) => (
                <Attention key={row.key} text={row.text} onPress={row.onPress} disabled={offline} />
              ))}
            </Section>

            <Section
              title="Vacant units"
              action={{ label: 'See all units', onPress: () => router.push('/landlord/units'), disabled: offline }}
            >
              {units.loading && !units.data ? <Loading label="Loading this property…" /> : null}
              {units.error && units.data === null ? (
                <Notice tone="danger" title="These units did not load" action={<Button label="Try again" size="sm" onPress={units.refetch} />}>
                  {units.error.message}
                </Notice>
              ) : null}
              {vacant.length === 0 ? (
                <View style={{ gap: theme.space.s2 }}>
                  <Tx t="body" color={theme.c.ink600}>Nothing is vacant right now.</Tx>
                  <Button label="See all units" variant="ghost" size="sm" onPress={() => router.push('/landlord/units')} />
                </View>
              ) : vacant.map((u) => (
                <Card key={u.id} style={{ padding: theme.space.s3, gap: theme.space.s2 }}>
                  <Pressable accessibilityRole="button" disabled={offline} onPress={() => router.push(`/landlord/units/${u.id}`)}>
                    <Row between center gap={theme.space.s2}>
                      <View style={{ flex: 1, gap: 2 }}>
                        <Tx t="subheading" numberOfLines={2}>{u.title}</Tx>
                        <Tx t="caption" color={theme.c.ink600}>
                          {`${priceText(u)} · ${u.next_free ? `next free ${dateLabel(u.next_free)}` : 'no date yet'}`}
                        </Tx>
                      </View>
                      <Badge label={u.status} tone={u.status === 'live' ? 'success' : 'neutral'} />
                    </Row>
                  </Pressable>
                  <Row gap={theme.space.s2} wrap>
                    <Button label="Calendar" size="sm" disabled={offline} onPress={() => router.push(`/landlord/units/${u.id}`)} />
                    <Button label="Manage" variant="secondary" size="sm" disabled={offline} onPress={() => setSheet(u.id)} />
                  </Row>
                </Card>
              ))}
            </Section>

            <Section
              title="Recent applications"
              note={data.waiting ? `${data.waiting} waiting` : ''}
              action={{ label: 'See all', onPress: () => router.push('/landlord/applications'), disabled: offline }}
            >
              {(data.recent || []).length === 0 ? (
                <Tx t="body" color={theme.c.ink600}>No one has applied to one of your units yet.</Tx>
              ) : (data.recent || []).slice(0, 5).map((a) => (
                <Card key={a.id} pressable={!offline} onPress={offline ? undefined : () => router.push(`/landlord/applications/${a.id}`)} style={{ padding: theme.space.s3 }}>
                  <Row between center gap={theme.space.s2}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Tx t="body" numberOfLines={1}>{a.applicant.name}</Tx>
                      <Tx t="caption" color={theme.c.ink600} numberOfLines={1}>
                        {`${a.unit.title || a.listing_title}${a.move_in_date ? ` · wants ${dateLabel(a.move_in_date)}` : ''}`}
                      </Tx>
                    </View>
                    <Badge label={a.status} tone={a.status === 'pending' ? 'warning' : 'neutral'} />
                  </Row>
                </Card>
              ))}
            </Section>

            <Divider />
            <Tx t="caption" color={theme.c.ink600}>
              {`Read from the portal at ${clock}. The dates here are the ones seekers are reading, not a copy kept for the phone.`}
            </Tx>
          </>
        )}
      </View>

      <Sheet visible={switcher} title="Choose a property" onClose={() => setSwitcher(false)}>
        <View style={{ gap: theme.space.s2 }}>
          {properties.map((p) => (
            <Touch
              key={p.id}
              icon={p.id === (property && property.id) ? 'check' : 'house'}
              label={`${p.name} · ${p.units} units`}
              onPress={() => { setChosen(p.id); setSwitcher(false); }}
            />
          ))}
        </View>
      </Sheet>

      <UnitSheet unitId={sheet} visible={Boolean(sheet)} onClose={() => setSheet(null)} onChanged={units.refetch} />
    </Screen>
  );
}
