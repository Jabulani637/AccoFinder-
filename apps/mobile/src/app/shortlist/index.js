import React, { useState } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import {
  Badge, Button, Card, Divider, Empty, Field, Header, Row, Screen, Stepper, Tx,
} from '../../components/kit';
import { Icon } from '../../components/Icon';
import { useShortlist } from '../../state/shortlist';
import { dateLabel, priceText, rand, useTheme } from '../../theme';

/**
 * Hi-fi D3 and D4: the shortlist.
 *
 * The list itself is device-local (no save endpoint exists in services/web), which the
 * header says out loud. The costs are not decoration: rent and deposit come from the
 * listing records the places were added from. The one line the prototype shows that this
 * system has no source for is the application fee, so it reads R0 with the reason.
 */

export default function Shortlist() {
  const theme = useTheme();
  const { items, remove, clear } = useShortlist();
  const [editing, setEditing] = useState(false);

  const rent = items.reduce((sum, item) => sum + (Number(item.rent_zar) || 0), 0);
  const depositKnown = items.filter((item) => Number.isFinite(Number(item.deposit_zar)) && item.deposit_zar !== null);
  const deposits = depositKnown.reduce((sum, item) => sum + Number(item.deposit_zar), 0);
  const depositMissing = items.length - depositKnown.length;

  return (
    <Screen
      padded={false}
      scroll={false}
      header={(
        <Header
          title="Your shortlist"
          onBack={() => router.back()}
          right={items.length ? (
            <Button
              label={editing ? 'Done' : 'Edit'}
              variant="ghost"
              size="sm"
              onPress={() => (editing ? setEditing(false) : setEditing(true))}
            />
          ) : null}
        />
      )}
      footer={items.length ? (
        <View style={{ paddingHorizontal: theme.space.s4, gap: theme.space.s3 }}>
          <Stepper steps={STEPS} current={0} />
          <Button label="Continue to application" onPress={() => router.push('/shortlist/details')} />
        </View>
      ) : null}
    >
      <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>
        {!items.length ? (
          <Empty
            icon="heart"
            title="No places on the shortlist yet"
            body="Open a place and choose Apply options, then Add to shortlist. Places you add are kept on this phone."
            action={<Button label="Browse places" onPress={() => router.navigate('/(tabs)/find')} />}
          />
        ) : null}

        {items.length ? (
          <Card style={{ gap: theme.space.s3 }}>
            <Row between center>
              <Tx t="heading">Places</Tx>
              <Tx t="caption" color={theme.c.ink600}>{items.length} place{items.length === 1 ? '' : 's'}</Tx>
            </Row>
            {items.map((item, index) => (
              <View key={item.id} style={{ gap: theme.space.s3 }}>
                {index ? <Divider /> : null}
                <Row gap={theme.space.s3} center>
                  <PlaceTile item={item} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Tx t="subheading" numberOfLines={1}>{item.title}</Tx>
                    <Tx t="caption" color={theme.c.ink600} numberOfLines={1}>
                      {`${item.move_in_date ? `Move in ${dateLabel(item.move_in_date)} · ` : ''}${priceText(item)}`}
                    </Tx>
                  </View>
                  {editing ? (
                    <Row gap={theme.space.s2} center>
                      <Button
                        label="Remove"
                        variant="ghost"
                        size="sm"
                        icon="trash"
                        onPress={() => remove(item.id)}
                      />
                    </Row>
                  ) : (
                    <Icon name="chevron-right" size={theme.size.iconMd} color={theme.c.ink600} />
                  )}
                </Row>
              </View>
            ))}
            {editing ? (
              <Button label="Clear the whole shortlist" variant="secondary" onPress={clear} />
            ) : null}
          </Card>
        ) : null}

        {items.length ? (
          <Card style={{ gap: theme.space.s2 }}>
            <Tx t="subheading">What it would cost</Tx>
            <Cost label={`Monthly rent (${items.length})`} value={rand(rent)} />
            <Cost
              label="Deposits"
              value={depositKnown.length ? rand(deposits) : 'Not stated'}
              note={depositMissing ? `${depositMissing} place${depositMissing === 1 ? '' : 's'} do not state a deposit.` : ''}
            />
            <Cost label="Application fees" value={rand(0)} note="AccoFinder does not charge an application fee." />
            <Divider style={{ marginVertical: theme.space.s2 }} />
            <Row between center>
              <Tx t="heading">Due on approval</Tx>
              <Tx t="heading">{rand(rent + deposits)}</Tx>
            </Row>
            <Tx t="caption" color={theme.c.ink600}>
              An estimate from what each listing publishes. The landlord confirms the real
              figures before anything is signed.
            </Tx>
          </Card>
        ) : null}

        {items.length ? (
          <View style={{ gap: theme.space.s1 }}>
            <Field
              label="Referral or student code"
              placeholder="Enter a code"
              editable={false}
              value=""
              hint="No referral scheme is connected on this system, so no code can be applied."
            />
            <Row gap={theme.space.s2} center>
              <Badge label="Not available" />
              <Tx t="caption" color={theme.c.ink600}>The website has no fee to waive.</Tx>
            </Row>
          </View>
        ) : null}
      </View>
    </Screen>
  );
}

const STEPS = ['Shortlist', 'Details', 'Documents', 'Sent'];

function PlaceTile({ item }) {
  const theme = useTheme();
  return (
    <View
      style={{
        width: theme.size.avatarLg,
        height: theme.size.avatarLg,
        borderRadius: theme.radius.radiusControl,
        backgroundColor: theme.c.primary100,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Icon name="house" size={theme.size.iconLg} color={theme.c.primary600} />
    </View>
  );
}

function Cost({ label, value, note }) {
  const theme = useTheme();
  return (
    <View style={{ gap: 2 }}>
      <Row between center>
        <Tx t="body" color={theme.c.ink700}>{label}</Tx>
        <Tx t="body">{value}</Tx>
      </Row>
      {note ? <Tx t="caption" color={theme.c.ink600}>{note}</Tx> : null}
    </View>
  );
}
