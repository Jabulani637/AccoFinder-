import React from 'react';
import { View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import {
  Button, Card, Divider, Header, Loading, Notice, Row, Screen, Stepper, Tx, Badge,
} from '../../components/kit';
import { Icon } from '../../components/Icon';
import * as Client from '../../api/client';
import { useResource } from '../../state/useResource';
import { STATUS_TONES, STATUS_WORDS, priceText, useTheme } from '../../theme';

/**
 * Hi-fi E6: the receipt. The reference numbers are the application ids the server issued —
 * this system has no separate booking-reference field, so nothing invented goes in their place.
 */
export default function ShortlistSent() {
  const theme = useTheme();
  const params = useLocalSearchParams();
  const ids = String(params.ids || '').split(',').map(Number).filter(Boolean);

  const resource = useResource(async () => {
    const all = await Client.applications();
    return (all.applications || []).filter((row) => ids.includes(Number(row.id)));
  }, String(params.ids || ''));

  const rows = resource.data || [];
  const first = rows[0] || null;

  return (
    <Screen
      padded={false}
      scroll={false}
      header={<Header back={false} title="Application sent" />}
      footer={(
        <View style={{ paddingHorizontal: theme.space.s4, gap: theme.space.s3 }}>
          <Stepper steps={STEPS} current={3} />
          <Button
            label="Track my application"
            disabled={!first}
            onPress={() => router.replace(`/applications/${first.id}`)}
          />
          <Button label="View all applications" variant="secondary" onPress={() => router.replace('/applications')} />
        </View>
      )}
    >
      <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>
        <Card style={{ alignItems: 'center', gap: theme.space.s3, paddingVertical: theme.space.s6 }}>
          <Icon name="check" size={theme.size.iconLg} color={theme.c.success700} strokeWidth={3} />
          <Tx t="heading">{params.sent === '0' ? 'Nothing new was sent' : `${params.sent || rows.length} application${params.sent === '1' && rows.length === 1 ? '' : 's'} sent`}</Tx>
          <Tx t="supporting" color={theme.c.ink600} style={{ textAlign: 'center' }}>
            The landlords see them in their portal. Nothing was charged and no document was
            uploaded, because this system has no endpoint for either yet.
          </Tx>
        </Card>

        {resource.loading ? <Loading label="Reading back your applications…" /> : null}
        {resource.error ? (
          <Notice
            tone="danger"
            title="The receipt could not be read back"
            action={<Button label="Try again" size="sm" variant="secondary" onPress={resource.refetch} />}
          >
            {resource.error.message}
          </Notice>
        ) : null}

        {!resource.loading && !resource.error && !rows.length ? (
          <Notice tone="warning" title="No application to show">
            The server accepted the request but none of those applications are on your account
            now. Open Application history to see what is there.
          </Notice>
        ) : null}

        {rows.length ? (
          <Card style={{ gap: theme.space.s3 }}>
            <Tx t="subheading">What the landlords received</Tx>
            {rows.map((row, index) => (
              <View key={row.id} style={{ gap: theme.space.s2 }}>
                {index ? <Divider /> : null}
                <Row between center>
                  <Tx t="label" color={theme.c.ink600}>Application {row.id}</Tx>
                  <Badge label={STATUS_WORDS[row.status] || row.status} tone={STATUS_TONES[row.status] || 'neutral'} />
                </Row>
                <Row between center>
                  <Tx t="subheading" numberOfLines={1} style={{ flex: 1 }}>{row.listing?.title || 'Listing removed'}</Tx>
                  {row.listing?.rent_zar ? <Tx t="label">{priceText({ rent_zar: row.listing.rent_zar })}</Tx> : null}
                </Row>
              </View>
            ))}
          </Card>
        ) : null}
      </View>
    </Screen>
  );
}

const STEPS = ['Shortlist', 'Details', 'Documents', 'Sent'];
