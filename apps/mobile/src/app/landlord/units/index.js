import React, { useState } from 'react';
import { Linking, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import {
  Badge, Button, Card, Empty, Header, Loading, Notice, Row, Screen, Tx,
} from '../../../components/kit';
import { UnitSheet } from '../../../components/UnitSheet';
import { LandlordBar } from '../../../components/LandlordBar';
import { SeekerMode } from '../../../components/SeekerMode';
import * as Landlord from '../../../api/LandlordGateway';
import { api } from '../../../api/config';
import { useResource } from '../../../state/useResource';
import { useSession } from '../../../state/session';
import { dateLabel, priceText, useTheme } from '../../../theme';

/**
 * Every unit the landlord owns, in one list, with the dates the calendar derived.
 *
 * M1 shows one building at a time, so this is where "See all units" lands and where a landlord with
 * several buildings sees the whole portfolio at once. The rows come from the same
 * `GET /api/properties/:id` read L2 draws, so `next_free`, `stale_from` and `vacant_30` are the
 * portal's resolution rather than a phone-side guess, and a unit that was never grouped under a
 * building still appears — under "Not grouped yet", because it is still the landlord's unit and
 * still has a date seekers are reading.
 */

function UnitRow({ unit, onOpen, onManage, disabled }) {
  const theme = useTheme();
  return (
    <Card style={{ padding: theme.space.s3, gap: theme.space.s2 }}>
      <Pressable accessibilityRole="button" disabled={disabled} onPress={onOpen}>
        <Row between center gap={theme.space.s2}>
          <View style={{ flex: 1, gap: 2 }}>
            <Tx t="subheading" numberOfLines={2}>{unit.title}</Tx>
            <Tx t="caption" color={theme.c.ink600} numberOfLines={2}>
              {`${priceText(unit)} · ${unit.next_free ? `free from ${dateLabel(unit.next_free)}` : 'no date yet'}`}
            </Tx>
            {unit.property_name ? null : <Tx t="caption" color={theme.c.ink600}>Not grouped under a property yet</Tx>}
          </View>
          <View style={{ gap: theme.space.s1, alignItems: 'flex-end' }}>
            <Badge
              label={unit.status}
              tone={unit.status === 'live' ? 'success' : unit.status === 'deactivated' ? 'danger' : 'neutral'}
            />
            {unit.stale_from ? <Badge label="date to publish" tone="warning" /> : null}
            {unit.blocked_today ? <Badge label="blocked today" tone="neutral" /> : null}
          </View>
        </Row>
      </Pressable>
      <Row gap={theme.space.s2} wrap>
        <Button label="Calendar" size="sm" disabled={disabled} onPress={onOpen} />
        <Button label="Manage" variant="secondary" size="sm" disabled={disabled} onPress={onManage} />
      </Row>
    </Card>
  );
}

export default function AllUnits() {
  const theme = useTheme();
  const session = useSession();
  const [sheet, setSheet] = useState(null);

  const feed = useResource(
    async () => {
      const p = await Landlord.properties();
      const perProperty = await Promise.all(p.properties.map((x) => Landlord.property(x.id)));
      const rows = perProperty.flatMap((r) => (r.units || []).map((u) => ({ ...u, property_name: r.property.name })));
      const ungrouped = (p.unassigned || []).map((u) => ({ ...u, property_name: null }));
      return { rows, ungrouped, buildings: p.properties, seen_at: new Date() };
    },
    String(session.isLandlord),
  );

  // The loading, signed-out and failed states are still landlord mode, so they keep the bar and the
  // way out; only the loaded list can add the counts to the title.
  const header = <Header title="Units" back={false} right={<SeekerMode />} />;

  if (!session.ready) return <Screen scroll={false} padded={false} footer={<LandlordBar />}><Loading label="Checking your session…" /></Screen>;
  if (!session.isLandlord) {
    return (
      <Screen scroll={false} header={header} footer={<LandlordBar />}>
        <Empty
          icon="house"
          title="These are a landlord’s own units"
          body="A unit and its calendar belong to the landlord it is listed under. Sign in with that account to see yours."
          action={<Button label="Log in" onPress={() => router.push('/auth/login')} />}
        />
      </Screen>
    );
  }
  if (feed.loading && !feed.data) {
    return <Screen scroll={false} header={header} footer={<LandlordBar />}><Loading label="Loading your units…" /></Screen>;
  }
  if (!feed.data) {
    return (
      <Screen scroll={false} header={header} footer={<LandlordBar />}>
        <Notice
          tone="danger"
          title="Your units did not load"
          action={<Button label="Try again" size="sm" onPress={feed.refetch} />}
        >
          {feed.error ? feed.error.message : 'The portal gave the phone nothing to draw.'}
        </Notice>
      </Screen>
    );
  }

  const { rows, ungrouped, buildings } = feed.data;
  const all = [...rows, ...ungrouped];
  const offline = Boolean(feed.error);
  const byProperty = all.reduce((acc, u) => {
    const key = u.property_name || 'Not grouped yet';
    (acc[key] = acc[key] || []).push(u);
    return acc;
  }, {});
  const groups = Object.entries(byProperty);

  // L4 opens with the building already chosen, so the phone never hands the landlord a form that
  // asks them to find it again. `?property_id=` is only sent for a building this account owns;
  // the portal drops a guessed one and opens unassigned instead of erroring, so this is courtesy,
  // not authority.
  const newUnitLink = (propertyId) => `${api.portal}/listings/new${propertyId ? `?property_id=${propertyId}` : ''}`;
  // With several buildings there is no honest guess; with one, it is the only answer.
  const onlyBuilding = buildings && buildings.length === 1 ? buildings[0].id : null;

  return (
    <Screen
      scroll
      footer={<LandlordBar />}
      header={(
        <Header
          title="Units"
          subtitle={`${all.length} unit${all.length === 1 ? '' : 's'} · ${all.filter((u) => u.vacant_30).length} vacant inside 30 days`}
          back={false}
          right={<SeekerMode />}
        />
      )}
    >
      <View style={{ gap: theme.space.s4 }}>
        {offline ? (
          <Notice tone="warning" title="You’re offline">
            This is what you last saw. Actions are turned off until the phone can reach the portal again.
          </Notice>
        ) : null}

        {all.length === 0 ? (
          <Empty
            icon="house"
            title="No units yet."
            body="A unit is one place you can rent out — a flat, a room, a back-of-plot place. Creating one is a web step in this build."
            action={(
              <Row gap={theme.space.s2} wrap>
                <Button label="Create a unit on web" onPress={() => Linking.openURL(newUnitLink(onlyBuilding)).catch(() => {})} />
                <Button label="Landlord home" variant="secondary" onPress={() => router.push('/landlord')} />
              </Row>
            )}
          />
        ) : groups.map(([name, list]) => {
          const groupId = list[0] && list[0].property_id ? String(list[0].property_id) : null;
          return (
            <View key={name} style={{ gap: theme.space.s2 }}>
              <Row between center gap={theme.space.s2}>
                <Tx t="subheading">{name}</Tx>
                {groupId && !offline ? (
                  <Button
                    label="Add a unit"
                    variant="secondary"
                    size="sm"
                    onPress={() => Linking.openURL(newUnitLink(groupId)).catch(() => {})}
                  />
                ) : null}
              </Row>
              {list.map((u) => (
                <UnitRow
                  key={u.id}
                  unit={u}
                  disabled={offline}
                  onOpen={() => router.push(`/landlord/units/${u.id}`)}
                  onManage={() => setSheet(u.id)}
                />
              ))}
            </View>
          );
        })}

        <Tx t="caption" color={theme.c.ink600}>
          Adding a unit and editing its fourteen fields stay on the web in this build; a calendar, a
          pause and a price change are what the phone is for.
        </Tx>
      </View>

      <UnitSheet unitId={sheet} visible={Boolean(sheet)} onClose={() => setSheet(null)} onChanged={feed.refetch} />
    </Screen>
  );
}
