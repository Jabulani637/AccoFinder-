import React, { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import {
  Badge, Button, Card, Divider, Empty, Header, Loading, Notice, Row, Screen, Tx,
} from '../../components/kit';
import { Icon } from '../../components/Icon';
import * as Client from '../../api/client';
import { useResource } from '../../state/useResource';
import { useSession } from '../../state/session';
import { STATUS_TONES, STATUS_WORDS, useTheme } from '../../theme';

function day(value) {
  if (!value) return '';
  const match = String(value).match(/^\d{4}-\d{2}-\d{2}/);
  if (match) return match[0];
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

function money(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return null;
  return `R${n.toLocaleString('en-ZA').replace(/,/g, ' ')}`;
}

/** Hi-fi E7: track one application through the four stages the API can actually prove. */
export default function ApplicationDetail() {
  const theme = useTheme();
  const { id } = useLocalSearchParams();
  const session = useSession();
  const [withdrawing, setWithdrawing] = useState(false);
  const [actionError, setActionError] = useState(null);

  // There is no single-application endpoint, so the record is read from the member's list.
  const apps = useResource(
    () => (session.isMember ? Client.applications() : Promise.resolve({ applications: [] })),
    session.isMember,
  );
  const app = (apps.data?.applications || []).find((a) => String(a.id) === String(id)) || null;

  const header = <Header title="Application" onBack={() => router.back()} />;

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
          title="Sign in to track this application"
          body="Applications belong to a member account."
          action={<Button label="Log in" style={{ marginTop: theme.space.s2 }} onPress={() => router.push('/auth/login')} />}
        />
      </Screen>
    );
  }

  if (apps.loading && !apps.data) {
    return (
      <Screen scroll={false} padded={false} header={header}>
        <Loading label="Loading application…" />
      </Screen>
    );
  }

  if (apps.error) {
    return (
      <Screen header={header}>
        <Empty
          icon="alert"
          title="That application did not load"
          body={apps.error.message}
          action={<Button label="Try again" variant="secondary" onPress={apps.refetch} />}
        />
      </Screen>
    );
  }

  if (!app) {
    return (
      <Screen header={header}>
        <Empty
          icon="applications"
          title="Application not found"
          body="It may belong to another account or have been removed."
          action={<Button label="Back to history" variant="secondary" onPress={() => router.replace('/applications')} />}
        />
      </Screen>
    );
  }

  const decided = app.status === 'accepted' || app.status === 'declined';
  const stages = [
    { title: 'Sent', reached: Boolean(app.created_at), note: app.created_at ? `On ${day(app.created_at)}` : null },
    { title: 'Reviewed', reached: decided, note: decided ? 'The landlord has reviewed it' : null },
    {
      title: 'Decision',
      reached: decided,
      note: decided
        ? `${STATUS_WORDS[app.status] || app.status}${app.decided_at ? ` on ${day(app.decided_at)}` : ''}`
        : null,
    },
    { title: 'Reply', reached: false, note: 'Chat runs on a service not running here' },
  ];

  const confirmWithdraw = () => {
    Alert.alert('Withdraw application', 'This tells the landlord you are no longer interested. It cannot be undone.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Withdraw', style: 'destructive', onPress: doWithdraw },
    ]);
  };

  const doWithdraw = async () => {
    setWithdrawing(true);
    setActionError(null);
    try {
      await Client.withdraw(id);
      await apps.refetch();
    } catch (err) {
      setActionError(err);
    } finally {
      setWithdrawing(false);
    }
  };

  return (
    <Screen header={header}>
      <Card style={{ gap: theme.space.s2 }}>
        <Row between center>
          <Tx t="subheading" style={{ flex: 1 }} numberOfLines={2}>
            {app.listing?.title || 'Listing removed'}
          </Tx>
          <Badge label={STATUS_WORDS[app.status] || app.status} tone={STATUS_TONES[app.status] || 'neutral'} />
        </Row>
        {app.listing?.city ? (
          <Row gap={theme.space.s1} center>
            <Icon name="pin" size={theme.size.iconSm} color={theme.c.ink600} />
            <Tx t="supporting" color={theme.c.ink600}>{app.listing.city}</Tx>
          </Row>
        ) : null}
      </Card>

      <Card style={{ gap: theme.space.s4 }}>
        <Tx t="subheading">Progress</Tx>
        <View style={{ gap: 0 }}>
          {stages.map((stage, index) => (
            <Stage
              key={stage.title}
              title={stage.title}
              note={stage.note}
              reached={stage.reached}
              last={index === stages.length - 1}
            />
          ))}
        </View>
      </Card>

      <Card style={{ gap: theme.space.s3 }}>
        <Tx t="subheading">What you sent</Tx>
        <Line label="Move-in date" value={app.move_in_date || 'Not stated'} />
        <Line label="Occupants" value={app.occupants != null ? String(app.occupants) : 'Not stated'} />
        <Line label="Monthly income" value={money(app.monthly_income) || 'Not stated'} />
        <Line label="Employment" value={app.employment || 'Not stated'} />
        <View style={{ gap: theme.space.s1 }}>
          <Tx t="supporting" color={theme.c.ink600}>Your message</Tx>
          <Tx t="body">{app.message || 'You did not write a message.'}</Tx>
        </View>
      </Card>

      {(app.decision_note || app.decision_letter) ? (
        <Card style={{ gap: theme.space.s2 }}>
          <Tx t="subheading">The landlord’s reply</Tx>
          {app.decision_note ? <Tx t="body">{app.decision_note}</Tx> : null}
          {app.decision_letter ? <Tx t="supporting" color={theme.c.ink600}>{app.decision_letter}</Tx> : null}
        </Card>
      ) : null}

      {actionError ? (
        <Notice tone="danger" title="Could not withdraw the application">{actionError.message}</Notice>
      ) : null}

      {app.can_withdraw ? (
        <Button label="Withdraw application" variant="danger" icon="close" busy={withdrawing} onPress={confirmWithdraw} />
      ) : null}

      <View style={{ gap: theme.space.s1 }}>
        <Button label="Message the landlord" variant="secondary" icon="messages" disabled />
        <Tx t="caption" color={theme.c.ink600}>
          Chat runs on a separate service that is not running on this machine.
        </Tx>
      </View>
    </Screen>
  );
}

function Stage({ title, note, reached, last }) {
  const theme = useTheme();
  return (
    <View style={{ flexDirection: 'row', gap: theme.space.s3 }}>
      <View style={{ alignItems: 'center', width: theme.space.s5 }}>
        <View
          style={[
            styles.dot,
            {
              width: theme.space.s5,
              height: theme.space.s5,
              borderRadius: theme.space.s5 / 2,
              backgroundColor: reached ? theme.c.success100 : theme.c.surface,
              borderColor: reached ? theme.c.success700 : theme.c.borderSubtle,
            },
          ]}
        >
          {reached ? (
            <Icon name="check" size={theme.size.iconSm} color={theme.c.success700} />
          ) : null}
        </View>
        {!last ? (
          <View style={{ flex: 1, width: StyleSheet.hairlineWidth, backgroundColor: theme.c.borderSubtle }} />
        ) : null}
      </View>
      <View style={{ flex: 1, gap: theme.space.s1, paddingBottom: last ? 0 : theme.space.s4, paddingTop: theme.space.s1 }}>
        <Tx t="subheading" color={reached ? theme.c.ink900 : theme.c.ink600}>{title}</Tx>
        {note ? <Tx t="caption" color={theme.c.ink600}>{note}</Tx> : null}
        {!reached && !note ? <Tx t="caption" color={theme.c.ink600}>Not reached yet</Tx> : null}
      </View>
    </View>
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

const styles = StyleSheet.create({
  dot: { alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
});
