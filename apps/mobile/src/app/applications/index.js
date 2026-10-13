import React, { useState } from 'react';
import { SectionList, View } from 'react-native';
import { router } from 'expo-router';
import {
  Badge, Button, Card, Chip, Empty, Field, Header, Link, Loading, Notice, Row, Screen, Tx,
} from '../../components/kit';
import { Icon } from '../../components/Icon';
import * as Client from '../../api/client';
import { useResource } from '../../state/useResource';
import { useSession } from '../../state/session';
import { STATUS_TONES, STATUS_WORDS, rand, useTheme } from '../../theme';

/** The status set is the backend's, so a new server-side status cannot go unfilterable. */
const FILTERS = Object.keys(STATUS_WORDS);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function moment(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { stamp: String(value || ''), month: '' };
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const yesterday = new Date(today.getTime() - 86400000).toDateString() === date.toDateString();
  const prefix = sameDay ? 'Today' : yesterday ? 'Yesterday' : `${date.getDate()} ${MONTHS[date.getMonth()].slice(0, 3)}`;
  return {
    stamp: `${prefix}, ${time}`,
    month: `${MONTHS[date.getMonth()]} ${date.getFullYear()}`,
  };
}

/**
 * Hi-fi G2: the member's own application history, read from the web API.
 *
 * The mock prints a reference like ACC-OBS-48219 per row. The `application` table has no
 * reference column — the id is the only handle the service gives out — so the rows print
 * that instead of inventing a code that no landlord could quote back.
 */
export default function ApplicationHistory() {
  const theme = useTheme();
  const session = useSession();
  const [term, setTerm] = useState('');
  const [showFilter, setShowFilter] = useState(false);
  const [statusFilter, setStatusFilter] = useState(null);

  const apps = useResource(
    () => (session.isMember ? Client.applications() : Promise.resolve({ applications: [], count: 0 })),
    session.isMember,
  );

  const header = (
    <Header
      left
      title="Application history"
      onBack={() => router.back()}
      right={(
        <Chip
          label="Filter"
          icon="filter"
          active={Boolean(statusFilter)}
          onPress={() => setShowFilter((v) => !v)}
        />
      )}
    />
  );

  if (!session.ready) {
    return (
      <Screen scroll={false} padded={false} header={header}>
        <Loading label="Checking your session…" />
      </Screen>
    );
  }

  if (!session.isMember) {
    return (
      <Screen header={header}>
        <Empty
          icon="applications"
          title="Sign in to see your applications"
          body="Applications belong to a member account. Browsing listings stays open to everyone."
          action={<Button label="Log in" style={{ marginTop: theme.space.s2 }} onPress={() => router.push('/auth/login')} />}
        />
      </Screen>
    );
  }

  const all = apps.data?.applications || [];
  const needle = term.trim().toLowerCase();
  const rows = all.filter((a) => {
    if (statusFilter && a.status !== statusFilter) return false;
    if (!needle) return true;
    return [a.listing?.title, a.listing?.city, `#${a.id}`]
      .some((value) => String(value || '').toLowerCase().includes(needle));
  });

  const sections = [];
  for (const app of rows) {
    const { month } = moment(app.created_at);
    const last = sections[sections.length - 1];
    if (last && last.title === month) last.data.push(app);
    else sections.push({ title: month || 'Undated', data: [app] });
  }

  return (
    <Screen padded={false} scroll={false} header={header}>
      <View style={{ padding: theme.space.s4, gap: theme.space.s3 }}>
        <Field
          placeholder="Search by place, number or suburb"
          value={term}
          onChangeText={setTerm}
          iconRight="search"
          autoCapitalize="none"
          autoCorrect={false}
        />
        {apps.error ? <Notice tone="danger" title="Could not load your applications">{apps.error.message}</Notice> : null}
        {showFilter ? (
          <Row gap={theme.space.s2} wrap>
            <Chip label="All" active={!statusFilter} onPress={() => setStatusFilter(null)} />
            {FILTERS.map((status) => (
              <Chip
                key={status}
                label={STATUS_WORDS[status]}
                active={statusFilter === status}
                onPress={() => setStatusFilter(statusFilter === status ? null : status)}
              />
            ))}
          </Row>
        ) : null}
      </View>

      {apps.loading && !apps.data ? <Loading label="Loading applications…" /> : null}

      <SectionList
        sections={sections}
        keyExtractor={(item) => String(item.id)}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={{ paddingHorizontal: theme.space.s4, paddingBottom: theme.space.s6, gap: theme.space.s3 }}
        showsVerticalScrollIndicator={false}
        ListEmptyComponent={apps.loading || !all.length ? null : (
          statusFilter || needle ? (
            <Empty
              icon="filter"
              title="Nothing matches that"
              body="Clear the search or the filter to see the rest of your history."
              action={(
                <Button
                  label="Clear both"
                  variant="secondary"
                  onPress={() => { setStatusFilter(null); setTerm(''); }}
                />
              )}
            />
          ) : (
            <Empty
              icon="applications"
              title="No applications yet"
              body="When you apply to a listing it shows up here so you can track the decision."
              action={<Button label="Find a place" onPress={() => router.navigate('/(tabs)/find')} />}
            />
          )
        )}
        renderSectionHeader={({ section }) => (
          <Tx t="label" color={theme.c.ink600} style={{ paddingTop: theme.space.s1 }}>{section.title.toUpperCase()}</Tx>
        )}
        renderItem={({ item }) => {
          const price = rand(item.listing?.rent_zar);
          const { stamp } = moment(item.created_at);
          return (
            <Card style={{ gap: theme.space.s2 }}>
              <Row gap={theme.space.s3} center>
                <Icon name="file" size={theme.size.iconMd} color={theme.c.primary600} />
                <View style={{ flex: 1, gap: 2 }}>
                  <Tx t="subheading">{`Application #${item.id}`}</Tx>
                  <Tx t="caption" color={theme.c.ink600}>{stamp}</Tx>
                </View>
                <Badge label={STATUS_WORDS[item.status] || item.status} tone={STATUS_TONES[item.status] || 'neutral'} />
              </Row>

              <Row between center>
                <Tx t="supporting" color={theme.c.ink600} style={{ flex: 1 }} numberOfLines={1}>
                  {item.listing?.title || 'Listing removed'}
                </Tx>
                <Tx t="subheading">{price || '—'}</Tx>
              </Row>

              {item.listing?.city ? (
                <Row gap={theme.space.s1} center>
                  <Icon name="pin" size={theme.size.iconSm} color={theme.c.ink600} />
                  <Tx t="caption" color={theme.c.ink600}>{item.listing.city}</Tx>
                </Row>
              ) : null}

              <Row gap={theme.space.s3} center>
                <Button
                  label="Re-apply"
                  variant="secondary"
                  disabled={!item.listing_id}
                  style={{ flex: 1 }}
                  onPress={() => router.push(`/listing/${item.listing_id}`)}
                />
                <Link label="Track" onPress={() => router.push(`/applications/${item.id}`)} />
              </Row>
            </Card>
          );
        }}
      />
    </Screen>
  );
}
