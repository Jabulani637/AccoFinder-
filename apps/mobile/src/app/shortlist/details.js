import React, { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { router } from 'expo-router';
import {
  Badge, Button, Card, Divider, Field, Header, Notice, Row, Screen, Stepper, Tx,
} from '../../components/kit';
import { Icon } from '../../components/Icon';
import * as Client from '../../api/client';
import { removeFromShortlistAll, useShortlist } from '../../state/shortlist';
import { useSession } from '../../state/session';
import { dateLabel, priceText, useTheme } from '../../theme';

/**
 * Hi-fi E1: the one note that goes to every place on the shortlist.
 *
 * The prototype's next steps are Documents and Holding fee. Neither has an endpoint on this
 * system, so this screen does not offer a "Continue to documents" button — it sends the
 * application the API actually accepts and says what is missing.
 */

export default function ShortlistDetails() {
  const theme = useTheme();
  const session = useSession();
  const { items } = useShortlist();
  const [form, setForm] = useState(() => ({
    message: composeNote(items),
    move_in_date: (items.find((item) => item.move_in_date) || {}).move_in_date || '',
    occupants: '1',
    employment: '',
    monthly_income: '',
  }));
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [block, setBlock] = useState(null);
  const [actionError, setActionError] = useState(null);

  const set = (key) => (value) => {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };

  const submit = async () => {
    setBusy(true);
    setErrors({});
    setActionError(null);
    try {
      const result = await Client.bulkApply({
        listing_ids: items.map((item) => item.id),
        message: form.message.trim(),
        move_in_date: form.move_in_date.trim(),
        occupants: Number(form.occupants) || 1,
        employment: form.employment.trim(),
        monthly_income: form.monthly_income.trim(),
      });
      const done = (result.results || [])
        .filter((row) => row.outcome === 'applied' || row.outcome === 'already_applied')
        .map((row) => row.listing_id);
      await removeFromShortlistAll(done);
      const ids = (result.results || []).map((row) => row.application_id).filter(Boolean).join(',');
      router.replace(`/shortlist/sent?ids=${ids}&sent=${result.applied || 0}`);
    } catch (err) {
      if (err.code === 'profile_incomplete') {
        setBlock({ percent: err.details?.percent ?? 0, missing: err.details?.missing_labels || err.details?.missing || [] });
      }
      setErrors(err.fieldErrors || {});
      if (!Object.keys(err.fieldErrors || {}).length) setActionError(err);
    } finally {
      setBusy(false);
    }
  };

  if (!items.length) {
    return (
      <Screen header={<Header title="Your details" onBack={() => router.replace('/shortlist')} />}>
        <Notice tone="warning" title="The shortlist is empty">
          Add a place first, then come back to this step.
        </Notice>
        <Button label="Browse places" onPress={() => router.navigate('/(tabs)/find')} />
      </Screen>
    );
  }

  return (
    <Screen
      padded={false}
      scroll={false}
      header={<Header title="Your details" subtitle={`${items.length} place${items.length === 1 ? '' : 's'} in this application`} onBack={() => router.back()} />}
      footer={(
        <View style={{ paddingHorizontal: theme.space.s4, gap: theme.space.s2 }}>
          <Stepper steps={STEPS} current={1} />
          <Button label={`Send to ${items.length} landlord${items.length === 1 ? '' : 's'}`} busy={busy} onPress={submit} />
          <Tx t="caption" color={theme.c.ink600} style={{ textAlign: 'center' }}>
            Step 2 of 4 · one note goes to every place on the list
          </Tx>
        </View>
      )}
    >
      <ScrollView contentContainerStyle={{ padding: theme.space.s4, gap: theme.space.s4, paddingBottom: theme.space.s7 }}>
        <Card style={{ gap: theme.space.s3 }}>
          {items.map((item, index) => (
            <View key={item.id} style={{ gap: theme.space.s3 }}>
              {index ? <Divider /> : null}
              <Row between center>
                <Tx t="subheading" numberOfLines={1} style={{ flex: 1 }}>{item.title}</Tx>
                <Tx t="label">{priceText(item)}</Tx>
              </Row>
              {item.move_in_date ? (
                <Tx t="caption" color={theme.c.ink600}>Asked for {dateLabel(item.move_in_date)}</Tx>
              ) : null}
            </View>
          ))}
        </Card>

        {!session.isMember ? (
          <Notice
            tone="warning"
            title="Sign in first"
            action={<Button label="Sign in" size="sm" variant="secondary" onPress={() => router.push('/auth/login')} />}
          >
            An application belongs to a member account, and the server only accepts it from a
            verified one.
          </Notice>
        ) : null}

        {block ? (
          <Notice tone="warning" title={`Your details are ${block.percent}% complete`}>
            {'The server refuses an application until the rental profile is finished. It is a long form, so it is still filled in on the website:'}
            {'\n'}
            {(block.missing || []).slice(0, 6).map((label) => `· ${label}`).join('\n')}
          </Notice>
        ) : null}

        <Field
          label="Anything the landlord should know?"
          hint="At least 20 characters. This same note is sent to every place on the shortlist."
          error={errors.message}
          value={form.message}
          onChangeText={set('message')}
          multiline
          maxLength={2000}
        />
        <Field
          label="Move-in date"
          hint="YYYY-MM-DD · one date for the whole application"
          error={errors.move_in_date}
          value={form.move_in_date}
          onChangeText={set('move_in_date')}
          placeholder="2026-11-01"
          autoCapitalize="none"
          keyboardType="numbers-and-punctuation"
        />
        <Field
          label="Occupants"
          error={errors.occupants}
          value={form.occupants}
          onChangeText={set('occupants')}
          keyboardType="number-pad"
        />
        <Field
          label="Employment"
          hint="Optional — e.g. Contract, IT, Cape Town"
          error={errors.employment}
          value={form.employment}
          onChangeText={set('employment')}
        />
        <Field
          label="Monthly income (R)"
          hint="Optional — only sent if you type it"
          error={errors.monthly_income}
          value={form.monthly_income}
          onChangeText={set('monthly_income')}
          keyboardType="number-pad"
        />

        <Card style={{ gap: theme.space.s2 }}>
          <Tx t="subheading">Not in this step</Tx>
          {[
            ['file', 'Documents', 'Proof of income and ID upload live on the website; no endpoint accepts them yet.'],
            ['card', 'Holding fee and card payment', 'The payments service is not running on this machine, so nothing is charged here.'],
          ].map(([icon, title, note]) => (
            <View key={title} style={{ gap: theme.space.s1 }}>
              <Row gap={theme.space.s2} center>
                <Icon name={icon} size={theme.size.iconSm} color={theme.c.ink600} />
                <Tx t="label">{title}</Tx>
                <Badge label="Not available" />
              </Row>
              <Tx t="caption" color={theme.c.ink600}>{note}</Tx>
            </View>
          ))}
        </Card>

        {actionError ? <Notice tone="danger" title="Nothing was sent">{actionError.message}</Notice> : null}
      </ScrollView>
    </Screen>
  );
}

const STEPS = ['Shortlist', 'Details', 'Documents', 'Sent'];

/** The D2 tick-boxes have no API field, so they become sentences in the note that does. */
function composeNote(items) {
  const parts = [];
  for (const item of items) {
    if (item.note) parts.push(item.note);
    for (const sentence of item.options || []) parts.push(sentence);
  }
  return [...new Set(parts)].join(' ');
}
