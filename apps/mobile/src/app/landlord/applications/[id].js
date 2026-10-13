import React, { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import {
  Badge, Button, Card, Divider, Empty, Field, Header, Loading, Notice, Row, Screen, Sheet, Tx,
} from '../../../components/kit';
import * as Landlord from '../../../api/LandlordGateway';
import { useResource } from '../../../state/useResource';
import { useSession } from '../../../state/session';
import { STATUS_TONES, STATUS_WORDS, dateLabel, initials, rand, stampDay, useTheme } from '../../../theme';

/**
 * M3 — the applicant card, decided here.
 *
 * The two facts this screen exists to put next to each other: the day the applicant asked for, and
 * what the landlord's own calendar has drawn over it. The verdict arrives from the portal
 * (`GET /api/applications/:id`), computed by the same chain the browser's L7 and the seeker's
 * availability search run — the phone renders it and invents nothing.
 *
 * Identity is the one panel that does not come from this database. It opens only on a tap, only
 * through the grant the applicant chose to hand over, and it closes again without being cached.
 */

const ID_GROUPS = [
  {
    title: 'Who they are',
    rows: [
      ['Name', (t) => [t.first_name, t.last_name].filter(Boolean).join(' ')],
      ['Identification', (t) => ({ sa_id: 'South African ID number', passport: 'Passport', refugee_permit: 'Refugee permit', none: 'None given' })[t.id_type] || t.id_type],
      ['ID number', (t) => t.id_number],
      ['Date of birth', (t) => dateLabel(t.date_of_birth)],
      ['Nationality', (t) => t.nationality],
      ['Gender', (t) => ({ female: 'Female', male: 'Male', other: 'Other' })[t.gender] || t.gender],
    ],
  },
  {
    title: 'Where they live now',
    rows: [('Address', (t) => [t.street, t.suburb, t.city, t.province, t.postal_code, t.country].filter(Boolean).join(' · '))],
  },
  {
    title: 'How they pay',
    rows: [
      ['Employment', (t) => ({ employed: 'Employed', self_employed: 'Self-employed', part_time: 'Part-time', student: 'Student', retired: 'Retired', unemployed: 'Between jobs', other: 'Other' })[t.employment_status] || t.employment_status],
      ['Occupation', (t) => t.occupation],
      ['Employer', (t) => t.employer_name],
      ['Employer phone', (t) => t.employer_phone],
      ['Monthly income', (t) => (t.monthly_income ? `${rand(t.monthly_income)}/mo` : '')],
      ['Bank', (t) => t.bank_name],
      ['Account number', (t) => t.bank_account],
      ['Branch code', (t) => t.bank_branch_code],
    ],
  },
  {
    title: 'Who and what they bring',
    rows: [
      ['People moving in', (t) => (t.occupants ? String(t.occupants) : '')],
      ['Vehicle', (t) => (t.has_vehicle ? t.vehicle_desc || 'Yes' : 'No')],
      ['Pets', (t) => (t.has_pets ? t.pet_desc || 'Yes' : 'No')],
      ['Smokes', (t) => (t.smokes ? 'Yes' : 'No')],
      ['What they like', (t) => t.likes],
    ],
  },
  {
    title: 'Next of kin',
    rows: [
      ['Name', (t) => t.kin_name],
      ['Relationship', (t) => t.kin_relation],
      ['Phone', (t) => t.kin_phone],
      ['Email', (t) => t.kin_email],
      ['Address', (t) => t.kin_address],
    ],
  },
];

const IDENTITY_CLOSED = {
  not_shared: 'No rental details were sent with this application. Their message, move-in date and occupant count are what you have.',
  expired: 'This applicant has withdrawn their rental details. They can share them again from their own AccoFinder profile. Nothing you can decide about this application has changed.',
  unavailable: 'AccoFinder could not reach the account service just now. Nothing was lost — you can still decide on their message and dates above.',
};

function calendarLine(moveIn, unit) {
  const asked = dateLabel(moveIn.status === 'unknown' ? '' : (moveIn.asked_for || ''));
  if (moveIn.status === 'blocked') {
    return {
      tone: 'warning',
      title: 'Their date is blocked',
      body: `Your calendar has ${unit.title} ${moveIn.reason} until ${dateLabel(moveIn.until)}. It is free again from ${dateLabel(moveIn.next_free)}.`,
    };
  }
  if (moveIn.status === 'free') {
    return { tone: 'success', title: 'Their date is free', body: `${asked} is open on your calendar for ${unit.title}, which is advertised from ${dateLabel(unit.available_from)}.` };
  }
  if (moveIn.status === 'passed') {
    return { tone: 'info', title: 'That date has gone', body: `They asked for ${asked}. Nothing is blocking this unit — it is free from ${dateLabel(unit.next_free)} — so agree a date with them before you accept.` };
  }
  return { tone: 'info', title: 'No date given', body: 'The applicant did not state a move-in date, so there is nothing to check against your calendar.' };
}

export default function ApplicantCard() {
  const theme = useTheme();
  const { id } = useLocalSearchParams();
  const session = useSession();
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [outcome, setOutcome] = useState(null);
  const [details, setDetails] = useState(null);
  const [detailsBusy, setDetailsBusy] = useState(false);

  const header = <Header title="Applicant" onBack={() => router.back()} />;
  const record = useResource(
    () => (session.isLandlord ? Landlord.application(id) : Promise.resolve(null)),
    session.isLandlord,
  );

  if (!session.ready) {
    return <Screen scroll={false} padded={false} header={header}><Loading label="Checking your session…" /></Screen>;
  }
  if (!session.isLandlord) {
    return (
      <Screen header={header}>
        <Empty
          icon="applications"
          title="This is a landlord’s screen"
          body="An applicant card belongs to the landlord a place is listed under. Sign in with that account to decide."
          action={<Button label="Account" variant="secondary" onPress={() => router.replace('/(tabs)/account')} />}
        />
      </Screen>
    );
  }
  if (record.loading && !record.data) {
    return <Screen scroll={false} padded={false} header={header}><Loading label="Loading the applicant…" /></Screen>;
  }
  if (record.error) {
    const denied = record.error.status === 401 || record.error.status === 403;
    return (
      <Screen header={header}>
        <Empty
          icon={denied ? 'lock' : 'alert'}
          title={denied ? 'Sign in as the landlord of this unit' : 'That applicant did not load'}
          body={denied ? 'The portal answers 401 for a session it cannot read as a landlord.' : record.error.message}
          action={(
            <Button
              label={denied ? 'Log in' : 'Try again'}
              variant={denied ? 'primary' : 'secondary'}
              onPress={() => (denied ? router.push('/auth/login') : record.refetch())}
            />
          )}
        />
      </Screen>
    );
  }
  if (!record.data || !record.data.application) {
    return (
      <Screen header={header}>
        <Empty
          icon="applications"
          title="No such application"
          body="It may belong to another landlord’s listing, or it was removed."
          action={<Button label="Back" variant="secondary" onPress={() => router.back()} />}
        />
      </Screen>
    );
  }

  const app = record.data.application;
  const unit = record.data.unit;
  const moveIn = { ...record.data.moveIn ?? record.data.move_in, asked_for: app.move_in_date };
  const line = calendarLine(moveIn, unit);
  const pending = app.status === 'pending';
  const decided = app.status === 'accepted' || app.status === 'declined';

  const openDetails = async () => {
    setDetailsBusy(true);
    setActionError(null);
    try {
      const answer = await Landlord.identity(app.id);
      setDetails(answer);
    } catch (err) {
      setActionError(err);
    } finally {
      setDetailsBusy(false);
    }
  };

  const runDecision = async (decision) => {
    setActing(true);
    setActionError(null);
    try {
      const answer = await Landlord.decide(app.id, { decision, note });
      setOutcome(answer);
      setConfirming(false);
      setNote('');
      await record.refetch();
    } catch (err) {
      setActionError(err);
      setConfirming(false);
    } finally {
      setActing(false);
    }
  };

  return (
    <Screen header={header}>
      <Card style={{ gap: theme.space.s2 }}>
        <Row gap={theme.space.s3} center>
          <View style={[styles.avatar, { backgroundColor: theme.c.primary800 }]}>
            <Tx t="label" color={theme.c.onPrimary}>{initials(app.applicant?.name)}</Tx>
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <Tx t="subheading" numberOfLines={2}>{app.applicant?.name || 'Applicant'}</Tx>
            <Tx t="caption" color={theme.c.ink600}>
              {unit.title}
              {app.unit?.property_name ? ` · ${app.unit.property_name}` : ''}
            </Tx>
          </View>
          <Badge label={STATUS_WORDS[app.status] || app.status} tone={STATUS_TONES[app.status] || 'neutral'} />
        </Row>
        <Divider />
        <Tx t="supporting" color={theme.c.ink600}>
          {`Applied ${stampDay(app.created_at) || '—'}`}
        </Tx>
      </Card>

      <Card style={{ gap: theme.space.s2 }}>
        <Tx t="subheading">What they asked for</Tx>
        <Line label="Move-in date" value={dateLabel(app.move_in_date) || 'Not stated'} />
        <Line label="Occupants" value={app.occupants != null ? String(app.occupants) : 'Not stated'} />
        <Line label="Stated income" value={app.monthly_income == null ? 'Not stated' : `${rand(app.monthly_income)}/mo`} />
        <Line label="Employment" value={app.employment || 'Not stated'} />
        <Line label="Unit advertised free from" value={dateLabel(unit.available_from) || '—'} />
        <Line label="Calendar says free from" value={dateLabel(unit.next_free) || '—'} />
        <View style={{ gap: theme.space.s1 }}>
          <Tx t="supporting" color={theme.c.ink600}>Their message</Tx>
          <Tx t="body">{app.message || 'They left no message.'}</Tx>
        </View>
      </Card>

      <Notice tone={line.tone} title={line.title}>{line.body}</Notice>

      {app.decision_letter ? (
        <Card style={{ gap: theme.space.s2 }}>
          <Tx t="subheading">The letter that went out</Tx>
          <Tx t="body">{app.decision_letter}</Tx>
          {app.decision_note ? <Tx t="supporting" color={theme.c.ink600}>Your note: {app.decision_note}</Tx> : null}
        </Card>
      ) : null}

      {details ? (
        <Card style={{ gap: theme.space.s2 }}>
          <Row between center>
            <Tx t="subheading">Rental details</Tx>
            <Button label="Hide" variant="ghost" onPress={() => setDetails(null)} />
          </Row>
          {details.available ? (
            <>
              <Tx t="caption" color={theme.c.ink600}>
                {`Sent to you by the applicant · shared ${stampDay(details.shared_at) || '—'} · taken from their AccoFinder profile, not verified by us`}
              </Tx>
              {ID_GROUPS.map((group) => {
                const filled = group.rows
                  .map(([label, read]) => [label, String(read(details.tenant || {}) ?? '').trim()])
                  .filter(([, value]) => value !== '');
                if (!filled.length) return null;
                return (
                  <View key={group.title} style={{ gap: theme.space.s1 }}>
                    <Tx t="supporting" color={theme.c.ink600}>{group.title}</Tx>
                    {filled.map(([label, value]) => (
                      <Line key={label} label={label} value={value} />
                    ))}
                  </View>
                );
              })}
              {(details.tenant?.referees || []).length ? (
                <View style={{ gap: theme.space.s1 }}>
                  <Tx t="supporting" color={theme.c.ink600}>Referees</Tx>
                  {details.tenant.referees.map((ref, index) => (
                    <Tx key={`${ref.name || 'referee'}-${index}`} t="body">
                      {[ref.name, ref.relation, ref.phone].filter(Boolean).join(' · ')}
                    </Tx>
                  ))}
                </View>
              ) : null}
              <Tx t="caption" color={theme.c.ink600}>
                These are the details as the applicant typed them when they applied. Later edits on their profile do
                not change what you see, and this is the only place their ID number and bank details appear.
              </Tx>
            </>
          ) : (
            <Tx t="body">{IDENTITY_CLOSED[details.reason] || IDENTITY_CLOSED.unavailable}</Tx>
          )}
        </Card>
      ) : null}

      {!details && app.disclosure_shared ? (
        <View style={{ gap: theme.space.s1 }}>
          <Button
            label="Rental details"
            variant="secondary"
            icon="file"
            busy={detailsBusy}
            onPress={openDetails}
          />
          <Tx t="caption" color={theme.c.ink600}>
            Their ID number, income and bank details open only here, only for as long as their grant lasts.
          </Tx>
        </View>
      ) : null}

      {actionError ? <Notice tone="danger" title="That did not go through">{actionError.message}</Notice> : null}
      {outcome ? (
        <Notice tone="success" title={outcome.to === 'accepted' ? 'Accepted' : 'Declined'}>
          {outcome.to === 'accepted'
            ? `Your acceptance letter went out by ${(outcome.letter_channels || []).length ? outcome.letter_channels.join(' + ') : 'in-app'}. The applicant reads the same text you do.`
            : 'The applicant has been told. This decision cannot be undone.'}
        </Notice>
      ) : null}

      {pending ? (
        <Card style={{ gap: theme.space.s3 }}>
          <Tx t="subheading">Decide</Tx>
          <Field
            label="Note to the applicant"
            hint="Optional, up to 1000 characters. It is kept on this record and they read it."
            multiline
            value={note}
            onChangeText={setNote}
            placeholder="e.g. Lease starts 1 December, viewing Saturday 10:00."
          />
          <Row gap={theme.space.s2} wrap>
            <Button
              label="Accept"
              variant="success"
              icon="check"
              style={{ flex: 1 }}
              disabled={acting}
              onPress={() => setConfirming(true)}
            />
            <Button
              label="Decline"
              variant="danger"
              icon="close"
              style={{ flex: 1 }}
              busy={acting}
              onPress={() => runDecision('decline')}
            />
          </Row>
          <Tx t="caption" color={theme.c.ink600}>
            Accepting sends the letter this unit’s listing is set to use, and stores the copy on this application.
          </Tx>
        </Card>
      ) : null}

      {decided ? (
        <Tx t="supporting" color={theme.c.ink600}>
          {`You ${app.status} this on ${stampDay(app.decided_at) || '—'}. An application can only be decided once.`}
        </Tx>
      ) : null}

      {app.status === 'withdrawn' ? (
        <Tx t="supporting" color={theme.c.ink600}>The applicant withdrew.</Tx>
      ) : null}

      <Sheet visible={confirming} title="Accept this applicant?" onClose={() => setConfirming(false)}>
        <View style={{ gap: theme.space.s3 }}>
          <Tx t="body">
            {`${app.applicant?.name || 'They'} asked for ${dateLabel(app.move_in_date) || 'a date they did not give'} on ${unit.title}. `}
          </Tx>
          {moveIn.status === 'blocked' ? (
            <Notice tone="warning" title="Your calendar disagrees with that date">
              {`${unit.title} is ${moveIn.reason} until ${dateLabel(moveIn.until)}. Accepting now does not clear the block.`}
            </Notice>
          ) : null}
          <Tx t="caption" color={theme.c.ink600}>
            The letter is written by the portal when you press Accept, from this unit’s own wording. You will read the
            exact copy on this screen the moment it has gone.
          </Tx>
          <Row gap={theme.space.s2}>
            <Button label="Cancel" variant="secondary" style={{ flex: 1 }} onPress={() => setConfirming(false)} />
            <Button label="Accept and send" variant="success" style={{ flex: 1 }} busy={acting} onPress={() => runDecision('accept')} />
          </Row>
        </View>
      </Sheet>
    </Screen>
  );
}

function Line({ label, value }) {
  const theme = useTheme();
  return (
    <View style={{ gap: 2 }}>
      <Row between center gap={theme.space.s3}>
        <Tx t="supporting" color={theme.c.ink600} style={{ flex: 1 }}>{label}</Tx>
        <Tx t="supporting" style={{ textAlign: 'right', flexShrink: 1 }}>{value}</Tx>
      </Row>
      <Divider />
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
