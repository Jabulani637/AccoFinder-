import React, { useState } from 'react';
import { Alert, Image, Share as RNShare, ScrollView, StyleSheet, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import {
  Badge, Button, Card, Divider, Empty, Header, Loading, Notice, Row, Screen, Tx, Touch,
} from '../../components/kit';
import { ApplyOptionsSheet } from '../../components/ApplyOptionsSheet';
import { Icon } from '../../components/Icon';
import * as Client from '../../api/client';
import { api } from '../../api/config';
import { rememberListing } from '../../state/recent';
import { useShortlist } from '../../state/shortlist';
import { useResource } from '../../state/useResource';
import { useSession } from '../../state/session';
import { priceText, STATUS_WORDS, useTheme } from '../../theme';

/** Hi-fi D1: everything a listing record actually carries, plus the apply entry point. */
export default function ListingDetail() {
  const theme = useTheme();
  const { id } = useLocalSearchParams();
  const session = useSession();
  const shortlist = useShortlist();
  const [options, setOptions] = useState(false);
  const resource = useResource(async () => {
    const result = await Client.listing(id);
    rememberListing(result.listing);
    return result;
  }, id);
  const { data, error, loading } = resource;

  if (loading && !data) {
    return (
      <Screen scroll={false} padded={false} header={<Header title="Listing" onBack={() => router.back()} />}>
        <Loading label="Opening listing…" />
      </Screen>
    );
  }
  if (error || !data) {
    return (
      <Screen scroll={false} padded={false} header={<Header title="Listing" onBack={() => router.back()} />}>
        <Empty icon="alert" title="That listing did not load" body={error?.message || 'It may have been taken down.'} action={<Button label="Try again" variant="secondary" onPress={resource.refetch} />} />
      </Screen>
    );
  }

  const listing = data.listing;
  const mine = data.my_application;
  const photo = (listing.photos || []).find(Boolean);

  return (
    <>
    <Screen
      padded={false}
      scroll={false}
      header={(
        <Header
          title={listing.type?.name || 'Listing'}
          subtitle={listing.city}
          onBack={() => router.back()}
          right={(
            <Touch
              icon="share"
              label="Share this listing"
              onPress={() => RNShare.share({
                message: `${listing.title} — ${api.link(`listing/${listing.id}`)}`,
              }).catch(() => {
                // Cancelled sheet is the normal outcome, not a fault to report.
              })}
            />
          )}
        />
      )}
      footer={(
        <View style={{ paddingHorizontal: theme.space.s4 }}>
          {mine ? (
            <Button
              label={mine.status === 'pending' ? 'Application sent' : `Application ${STATUS_WORDS[mine.status] || mine.status}`}
              variant="secondary"
              onPress={() => router.push(`/applications/${mine.id}`)}
            />
          ) : (
            <Button
              label={session.canApply ? `Apply · ${priceText(listing)}` : 'Sign in to apply'}
              onPress={() => (session.canApply ? setOptions(true) : router.push(session.isMember ? '/auth/verify' : '/auth/login'))}
            />
          )}
          {!session.isMember ? (
            <Tx t="caption" color={theme.c.ink600} style={{ textAlign: 'center', marginTop: theme.space.s2 }}>
              Browsing is open to everyone. Applying needs an account.
            </Tx>
          ) : null}
        </View>
      )}
    >
      <ScrollView contentContainerStyle={{ gap: theme.space.s4, padding: theme.space.s4, paddingBottom: theme.space.s7 }}>
        <View style={[styles.hero, { height: 220, backgroundColor: theme.c.primary100, borderRadius: theme.radius.radiusCard }]}>
          {photo
            ? <Image source={{ uri: photo }} style={StyleSheet.absoluteFill} resizeMode="cover" />
            : <Icon name="house" size={72} color={theme.c.primary600} />}
        </View>

        <View style={{ gap: theme.space.s2 }}>
          <Tx t="title">{listing.title}</Tx>
          <Row gap={theme.space.s2} center wrap>
            <Tx t="price" color={theme.c.primary800}>{priceText(listing)}</Tx>
            {listing.status === 'live' ? <Badge label="Available" tone="success" /> : <Badge label={listing.status} />}
          </Row>
          <Row gap={theme.space.s2} center>
            <Icon name="pin" size={theme.size.iconSm} color={theme.c.ink600} />
            <Tx t="supporting" color={theme.c.ink600}>{listing.address || listing.city}</Tx>
          </Row>
        </View>

        <Card
          pressable
          onPress={() => (session.canApply ? setOptions(true) : router.push(session.isMember ? '/auth/verify' : '/auth/login'))}
          style={{ gap: theme.space.s1 }}
        >
          <Row between center>
            <Tx t="subheading">Apply options</Tx>
            <Icon name="chevron-right" size={theme.size.iconMd} color={theme.c.ink600} />
          </Row>
          <Tx t="caption" color={theme.c.ink600}>
            {shortlist.items.some((item) => String(item.id) === String(listing.id))
              ? 'Already on your shortlist — change what the landlord reads.'
              : 'A viewing, a housemate, a pet and references all go into the note the landlord reads.'}
          </Tx>
        </Card>

        <Row gap={theme.space.s2} wrap>
          <Spec icon="bed" label={`${listing.rooms ?? '—'} room${listing.rooms === 1 ? '' : 's'}`} />
          <Spec icon="drop" label={`${listing.bathrooms ?? '—'} bath`} />
          <Spec icon="person" label={`${listing.capacity ?? '—'} sleepers`} />
          {listing.area_sqm ? <Spec icon="house" label={`${listing.area_sqm} m² inside`} /> : null}
        </Row>

        <Notice tone="info" title={`Source: ${data.source}`}>
          {data.source === 'fixtures'
            ? 'The database is not answering, so this is the handoff sample data.'
            : 'Read live from the AccoFinder database.'}
        </Notice>

        {listing.description ? (
          <Section title="About this place">
            <Tx t="body">{listing.description}</Tx>
          </Section>
        ) : null}

        <Section title="Lease, deposit and rules">
          <Line label="Available from" value={listing.available_from || 'Not stated'} />
          <Line label="Available until" value={listing.available_to || 'No end date'} />
          <Line label="Minimum lease" value={listing.min_lease_months ? `${listing.min_lease_months} months` : 'Not stated'} />
          <Line label="Deposit" value={listing.deposit_zar ? `R${Number(listing.deposit_zar).toLocaleString('en-ZA').replace(/,/g, ' ')}` : 'Not stated'} />
          <Line label="Rent period" value={listing.period || 'month'} />
        </Section>

        <Section title="Amenities">
          {(listing.amenities || []).length ? (
            <Row gap={theme.space.s2} wrap>
              {listing.amenities.map((a) => <Badge key={a.slug} label={a.name} tone="info" />)}
            </Row>
          ) : <Tx t="supporting" color={theme.c.ink600}>The landlord has not tagged any amenities.</Tx>}
        </Section>

        <Section title="Who is letting it">
          {listing.landlord ? (
            <Row gap={theme.space.s3} center>
              <View style={[styles.avatar, { backgroundColor: theme.c.primary100, borderRadius: theme.radius.radiusFull }]}>
                <Tx t="subheading" color={theme.c.primary800}>{(listing.landlord.full_name || '?').slice(0, 1)}</Tx>
              </View>
              <View style={{ flex: 1 }}>
                <Tx t="subheading">{listing.landlord.full_name}</Tx>
                <Tx t="caption" color={theme.c.ink600}>{listing.landlord.role}</Tx>
              </View>
            </Row>
          ) : <Tx t="supporting" color={theme.c.ink600}>No landlord record is attached to this listing.</Tx>}
        </Section>

        <Button
          label="Report this listing"
          variant="ghost"
          icon="alert"
          onPress={() => Alert.alert('Report a listing', 'Tell the staff what is wrong.', [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Send',
              onPress: async () => {
                try {
                  const result = await Client.post('web', `/api/listings/${listing.id}/report`, { reason: 'Reported from the mobile app' });
                  Alert.alert(result.message || 'Sent');
                } catch (err) {
                  Alert.alert('Could not send', err.message);
                }
              },
            },
          ])}
        />
      </ScrollView>
    </Screen>
      <ApplyOptionsSheet visible={options} listing={listing} onClose={() => setOptions(false)} />
    </>
  );
}

function Section({ title, children }) {
  const theme = useTheme();
  return (
    <Card style={{ gap: theme.space.s3 }}>
      <Tx t="subheading">{title}</Tx>
      {children}
    </Card>
  );
}

function Line({ label, value }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.s1 }}>
      <Row between center>
        <Tx t="supporting" color={theme.c.ink600}>{label}</Tx>
        <Tx t="supporting">{value}</Tx>
      </Row>
      <Divider />
    </View>
  );
}

function Spec({ icon, label }) {
  const theme = useTheme();
  return (
    <View style={[styles.spec, { backgroundColor: theme.c.surface, borderColor: theme.c.borderFaint, borderRadius: theme.radius.radiusControl, paddingHorizontal: theme.space.s3, paddingVertical: theme.space.s2, gap: theme.space.s1 }]}>
      <Icon name={icon} size={theme.size.iconSm} color={theme.c.primary600} />
      <Tx t="caption" color={theme.c.ink700}>{label}</Tx>
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  avatar: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  spec: { flexDirection: 'row', alignItems: 'center', borderWidth: StyleSheet.hairlineWidth },
});
