import React, { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import {
  Badge, Button, Card, Divider, Field, Header, Loading, Notice, Row, Screen, Tx,
} from '../../components/kit';
import { Icon } from '../../components/Icon';
import * as Client from '../../api/client';
import { useResource } from '../../state/useResource';
import { useSession } from '../../state/session';
import { priceText, useTheme } from '../../theme';

/**
 * Hi-fi D2 and E1: the application the API actually accepts.
 *
 * The mock's later steps (documents, holding fee, card payment) have no endpoint on this
 * machine — the payments and provider services are not running — so this screen submits
 * the real payload and says plainly that those steps are not part of it.
 */
export default function Apply() {
  const theme = useTheme();
  const { id } = useLocalSearchParams();
  const session = useSession();
  const [form, setForm] = useState({ message: '', move_in_date: '', occupants: '1', employment: '', monthly_income: '' });
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [justSent, setJustSent] = useState(null);
  const [serverBlock, setServerBlock] = useState(null);
  const [actionError, setActionError] = useState(null);

  const resource = useResource(async () => {
    const result = await Client.listing(id);
    // A failed readiness read is not fatal: the server re-checks it when the apply posts.
    const tenant = session.isMember ? await Client.tenantProfile().catch(() => null) : null;
    return { result, tenant };
  }, `${id}|${session.isMember ? 'member' : 'guest'}`);

  const listing = resource.data?.result.listing || null;
  const sent = justSent || resource.data?.result.my_application || null;
  const readiness = serverBlock || resource.data?.tenant?.readiness || null;
  const fatal = resource.error || actionError;

  const set = (key) => (value) => { setForm((f) => ({ ...f, [key]: value })); setErrors((e) => ({ ...e, [key]: undefined })); };

  const submit = async () => {
    setBusy(true);
    setErrors({});
    try {
      const result = await Client.applyTo(id, {
        message: form.message.trim(),
        move_in_date: form.move_in_date.trim(),
        occupants: Number(form.occupants) || 1,
        employment: form.employment.trim(),
        monthly_income: form.monthly_income.trim(),
      });
      setJustSent(result.application);
    } catch (err) {
      if (err.code === 'profile_incomplete') {
        setServerBlock({ percent: err.details?.percent ?? 0, missing: err.details?.missing_labels || err.details?.missing || [] });
      }
      setErrors(err.fieldErrors || {});
      if (!Object.keys(err.fieldErrors || {}).length) setActionError(err);
    } finally {
      setBusy(false);
    }
  };

  if (fatal && !listing) {
    return (
      <Screen scroll={false} header={<Header title="Apply" onBack={() => router.back()} />}>
        <Notice tone="danger" title="Cannot start the application">{fatal.message}</Notice>
      </Screen>
    );
  }
  if (!listing) {
    return <Screen scroll={false} header={<Header title="Apply" onBack={() => router.back()} />}><Loading label="Loading…" /></Screen>;
  }

  if (sent) {
    return (
      <Screen header={<Header back={false} title="Application sent" />}>
        <Card style={{ alignItems: 'center', gap: theme.space.s3, paddingVertical: theme.space.s6 }}>
          <Icon name="check" size={theme.size.iconLg} color={theme.c.success700} strokeWidth={3} />
          <Tx t="heading">Sent to the landlord</Tx>
          <Tx t="supporting" color={theme.c.ink600} style={{ textAlign: 'center' }}>
            Nothing else was charged and no document was uploaded — the app files the same application the website does.
          </Tx>
        </Card>
        <Row gap={theme.space.s3}>
          <Button label="Track it" style={{ flex: 1 }} onPress={() => router.replace(`/applications/${sent.id}`)} />
          <Button label="Close" variant="secondary" style={{ flex: 1 }} onPress={() => router.replace(`/listing/${listing.id}`)} />
        </Row>
      </Screen>
    );
  }

  const blocked = readiness && readiness.percent < 100;

  return (
    <Screen
      padded={false}
      scroll={false}
      header={<Header title={`Apply to ${listing.type?.name || 'listing'}`} subtitle={listing.title} onBack={() => router.back()} />}
      footer={(
        <View style={{ paddingHorizontal: theme.space.s4, gap: theme.space.s2 }}>
          <Button label="Send application" busy={busy} onPress={submit} />
          <Tx t="caption" color={theme.c.ink600} style={{ textAlign: 'center' }}>
            Step 1 of 1 · the landlord sees it in their portal
          </Tx>
        </View>
      )}
    >
      <ScrollView contentContainerStyle={{ padding: theme.space.s4, gap: theme.space.s4, paddingBottom: theme.space.s7 }}>
        <Card style={{ gap: theme.space.s2 }}>
          <Row between center>
            <Tx t="subheading" numberOfLines={1}>{listing.title}</Tx>
            <Tx t="label">{priceText(listing)}</Tx>
          </Row>
          <Tx t="caption" color={theme.c.ink600}>{listing.address || listing.city}</Tx>
        </Card>

        <Steps />

        {!session.isMember ? (
          <Notice
            tone="warning"
            title="Sign in first"
            action={<Button label="Sign in" size="sm" variant="secondary" onPress={() => router.push('/auth/login')} />}
          >
            The application belongs to a member account.
          </Notice>
        ) : null}

        {blocked ? (
          <Notice tone="warning" title={`Your details are ${readiness.percent}% complete`}>
            {'The server refuses an application until the rental profile is finished. It is a long form, so it is still filled in on the website:'}
            {'\n'}
            {(readiness.missing || []).slice(0, 6).map((label) => `· ${label}`).join('\n')}
          </Notice>
        ) : null}

        <Field
          label="Note for the landlord"
          hint="At least 20 characters. Say who will live there and when you can start."
          error={errors.message}
          value={form.message}
          onChangeText={set('message')}
          multiline
          maxLength={2000}
        />
        <Field
          label="Move-in date"
          hint="YYYY-MM-DD"
          error={errors.move_in_date}
          value={form.move_in_date}
          onChangeText={set('move_in_date')}
          placeholder="2026-12-01"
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

        {fatal ? <Notice tone="danger" title="Nothing was sent">{fatal.message}</Notice> : null}
      </ScrollView>
    </Screen>
  );
}

function Steps() {
  const theme = useTheme();
  const done = ['Sent'];
  return (
    <View style={{ gap: theme.space.s2 }}>
      <Row between center>
        {['Details', 'Landlord', 'Decision'].map((label) => (
          <View key={label} style={{ alignItems: 'center', gap: theme.space.s1 }}>
            <View style={{ width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: done.includes(label) ? theme.c.success100 : theme.c.primary100 }}>
              <Icon name={done.includes(label) ? 'check' : 'chevron-right'} size={14} color={theme.c.primary800} />
            </View>
            <Tx t="caption" color={theme.c.ink600}>{label}</Tx>
          </View>
        ))}
      </Row>
      <Divider />
    </View>
  );
}
