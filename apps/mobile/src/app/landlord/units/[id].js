import React, { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import {
  Badge, Button, Card, Chip, Divider, Empty, Field, Header, Loading, Notice, Row, Screen, Sheet, Touch, Tx,
} from '../../../components/kit';
import { CalendarLegend, CalendarMonth, calDay, calMonth } from '../../../components/CalendarMonth';
import * as Landlord from '../../../api/LandlordGateway';
import { blockReasonWords, blockReasons, blockRule } from '../../../api/platform';
import { useResource } from '../../../state/useResource';
import { useSession } from '../../../state/session';
import { dateLabel, useTheme } from '../../../theme';

/**
 * M4 — one unit's month, on a phone.
 *
 * The grid, the tinting and every date come from `GET /api/listings/:id/availability` — the same
 * lane object the browser's L5 paints — which is why this screen holds no date maths: `next_free`,
 * `stale_from` and the day list arrive resolved (P2's acceptance criterion is that the two
 * interfaces cannot disagree about what "free from 1 December" means).
 *
 * What the landlord does here is draw a block, clear one, or publish the date their own calendar
 * already proves. None of those writes needs a confirmation, because a block can only ever move the
 * advertised date later (§3), and the sentence the write answers with is the portal's own — the
 * JSON body now carries the same one the browser's flash strip shows.
 *
 * The app validates no date locally, not even the shape. The portal answers 400 naming one field,
 * 409 naming the existing block or the applicant in the way, and §5's rule — the sheet stays open
 * with its values intact so a second press is possible — needs no copy of the platform's rules.
 */

const newBlock = (day) => ({ starts_on: day || '', ends_on: day || '', reason: blockReasons[0], note: '' });

export default function UnitCalendar() {
  const theme = useTheme();
  const { id } = useLocalSearchParams();
  const session = useSession();
  const [month, setMonth] = useState(null);
  const [draft, setDraft] = useState(null);
  const [mark, setMark] = useState(null);
  const [busyOn, setBusyOn] = useState(null);
  const [formError, setFormError] = useState(null);
  const [didWrite, setDidWrite] = useState(null);

  const grid = useResource(
    () => (session.isLandlord ? Landlord.unitCalendar(id, { month }) : Promise.resolve(null)),
    `${id}|${month ?? ''}`,
  );
  const data = grid.data;
  const lane = data && data.lanes ? data.lanes[0] : null;

  const closeDraft = () => { setDraft(null); setFormError(null); };

  const run = async (key, fn, then) => {
    setBusyOn(key);
    setFormError(null);
    try {
      const result = await fn();
      setDidWrite(result && result.message ? result.message : 'Saved.');
      then();
      await grid.refetch();
    } catch (err) {
      setFormError(err);
    } finally {
      setBusyOn(null);
    }
  };

  const header = (
    <Header
      title={lane ? lane.title : 'Calendar'}
      subtitle={data ? calMonth(data.month) : ''}
      right={(
        <>
          <Touch icon="chevron-left" label="Previous month" disabled={!data || busyOn !== null} onPress={() => setMonth(data.prev_month)} />
          <Touch icon="chevron-right" label="Next month" disabled={!data || busyOn !== null} onPress={() => setMonth(data.next_month)} />
        </>
      )}
    />
  );

  if (!session.ready) {
    return <Screen scroll={false} padded={false} header={header}><Loading label="Checking your session…" /></Screen>;
  }
  if (!session.isLandlord) {
    return (
      <Screen header={header}>
        <Empty
          icon="cal"
          title="This is a landlord’s calendar"
          body="Blocked dates belong to the landlord a unit is listed under. Sign in with that account to manage them."
          action={<Button label="Account" variant="secondary" onPress={() => router.replace('/(tabs)/account')} />}
        />
      </Screen>
    );
  }
  if (grid.loading && !data) {
    return <Screen scroll={false} padded={false} header={header}><Loading label="Loading the calendar…" /></Screen>;
  }
  if (grid.error) {
    const denied = grid.error.status === 401 || grid.error.status === 403;
    return (
      <Screen header={header}>
        <Empty
          icon={denied ? 'key' : 'alert'}
          title={denied ? 'Sign in as the landlord of this unit' : 'That calendar did not load'}
          body={denied ? 'The portal answers 401 for a session it cannot read as a landlord.' : grid.error.message}
          action={(
            <Button
              label={denied ? 'Log in' : 'Try again'}
              variant={denied ? 'primary' : 'secondary'}
              onPress={() => (denied ? router.push('/auth/login') : grid.refetch())}
            />
          )}
        />
      </Screen>
    );
  }
  if (!lane) {
    return (
      <Screen header={header}>
        <Empty
          icon="cal"
          title="No such unit"
          body="It may belong to another landlord’s account, or it was removed."
          action={<Button label="Back" variant="secondary" onPress={() => router.back()} />}
        />
      </Screen>
    );
  }

  const pressDay = (day, block) => {
    setDidWrite(null);
    if (block && block.source === 'application') {
      setMark(block);
      return;
    }
    setMark(null);
    // A block is removed or kept, never edited: the portal has no update, and a date range is one
    // transaction to clear and one to draw. So the sheet only ever creates, and the row removes.
    setDraft(newBlock(day));
  };

  const openApplication = (applicationId) => router.push({
    pathname: '/landlord/applications/[id]',
    params: { id: String(applicationId) },
  });

  return (
    <Screen header={header}>
      <Card style={{ gap: theme.space.s2 }}>
        <Row between center gap={theme.space.s3}>
          <Tx t="subheading" style={{ flex: 1 }} numberOfLines={2}>{lane.title}</Tx>
          {lane.free_now
            ? <Badge label="Free now" tone="success" />
            : (
              <Badge
                label={lane.next_free ? `Free ${dateLabel(lane.next_free)}` : 'No date yet'}
                tone={lane.next_free ? 'info' : 'neutral'}
              />
            )}
        </Row>
        <Line label="Advertised free from" value={dateLabel(lane.available_from) || '—'} />
        <Line label="Your calendar says free from" value={dateLabel(lane.next_free) || 'No date yet'} />
        <Line label="Dates marked" value={String(lane.blocks.length)} />
        <Line label="Applicants waiting" value={String(lane.applicants_waiting || 0)} />
        <Tx t="caption" color={theme.c.ink600}>
            {`Status: ${lane.status}. Blocking dates can only move the advertised date later, so nothing here asks you to confirm.`}
        </Tx>
      </Card>

      {lane.stale_from ? (
        <Notice
          tone="danger"
          title="Seekers are reading a date that is not real"
          action={(
            <Button
              label={`Publish ${dateLabel(lane.stale_from)}`}
              size="sm"
              busy={busyOn === 'publish'}
              disabled={busyOn !== null}
              onPress={() => run('publish', () => Landlord.publishUnit(id), closeDraft)}
            />
          )}
        >
          {`This unit is advertised as free from ${dateLabel(lane.available_from)}, but your own calendar cannot free it until ${dateLabel(lane.stale_from)}.`}
        </Notice>
      ) : null}

      <Card style={{ padding: theme.space.s2 }}>
        <CalendarMonth
          days={data.days}
          today={data.today}
          month={data.month}
          lane={lane}
          onPressDay={pressDay}
        />
        <Tx t="caption" color={theme.c.ink600} style={{ paddingTop: theme.space.s2 }}>
          Tap a free day to mark it. A blocked day shows what is blocking it. Days that have gone
          are not tappable — there is nothing to block in the past.
        </Tx>
      </Card>

      {mark ? (
        <Notice
          tone="info"
          title="That date is an application, not a block"
          action={mark.application_id ? (
            <Button label="Open the application" variant="secondary" size="sm" onPress={() => openApplication(mark.application_id)} />
          ) : null}
        >
          {`${mark.label || 'An applicant'} · ${calDay(mark.starts_on)}. Freeing a unit somebody is standing in is a decision with a letter, not a gesture on a grid.`}
        </Notice>
      ) : null}

      <Card style={{ gap: theme.space.s3 }}>
        <Tx t="subheading">Marked dates</Tx>
        {!lane.blocks.length ? (
          <Tx t="supporting" color={theme.c.ink600}>No dates marked on this unit yet.</Tx>
        ) : lane.blocks.map((block) => (
          <View key={block.id} style={{ gap: theme.space.s2 }}>
            <Row gap={theme.space.s2} center wrap>
              <View style={[styles.swatch, { backgroundColor: theme.c[reasonFill(block.reason)], borderColor: theme.c.borderControl }]} />
              <Tx t="body" style={{ flex: 1, flexShrink: 1 }}>
                {block.starts_on === block.ends_on ? calDay(block.starts_on) : `${calDay(block.starts_on)} – ${calDay(block.ends_on)}`}
              </Tx>
              <Tx t="caption" color={theme.c.ink600}>{blockReasonWords[block.reason] || block.reason}</Tx>
            </Row>
            {block.label ? <Tx t="supporting" color={theme.c.ink600}>{block.label}</Tx> : null}
            {block.removable ? (
              <Button
                label="Remove"
                variant="danger"
                size="sm"
                icon="trash"
                busy={busyOn === block.id}
                disabled={busyOn !== null}
                onPress={() => run(block.id, () => Landlord.removeBlock(block.id), closeDraft)}
              />
            ) : (
              <Row gap={theme.space.s2} center wrap>
                <Tx t="caption" color={theme.c.ink600} style={{ flex: 1, flexShrink: 1 }}>
                  Decide this on the application, not here.
                </Tx>
                {block.application_id ? (
                  <Button label="Open" variant="ghost" size="sm" onPress={() => openApplication(block.application_id)} />
                ) : null}
              </Row>
            )}
            {block !== lane.blocks[lane.blocks.length - 1] ? <Divider /> : null}
          </View>
        ))}
        <Button
          label="Add a block"
          variant="secondary"
          icon="plus"
          onPress={() => { setDidWrite(null); setMark(null); setDraft(newBlock(null)); }}
        />
      </Card>

      {didWrite ? <Notice tone="success" title="Done">{didWrite}</Notice> : null}

      <CalendarLegend />

      <Sheet visible={Boolean(draft)} title="Mark dates on this unit" onClose={closeDraft}>
        {draft ? (
          <View style={{ gap: theme.space.s3 }}>
            <View style={{ gap: theme.space.s2 }}>
              <Tx t="label" color={theme.c.ink700}>Reason</Tx>
              <Row gap={theme.space.s2} wrap>
                {blockReasons.map((reason) => (
                  <Chip
                    key={reason}
                    label={blockReasonWords[reason] || reason}
                    active={draft.reason === reason}
                    onPress={() => setDraft({ ...draft, reason })}
                  />
                ))}
              </Row>
            </View>
            <Field
              label="First day"
              hint={blockRule.starts_on}
              placeholder={data.today}
              autoCapitalize="none"
              value={draft.starts_on}
              onChangeText={(v) => setDraft({ ...draft, starts_on: v })}
            />
            <Field
              label="Last day"
              hint={blockRule.ends_on}
              placeholder={draft.starts_on || data.today}
              autoCapitalize="none"
              value={draft.ends_on}
              onChangeText={(v) => setDraft({ ...draft, ends_on: v })}
            />
            <Field
              label="Note"
              hint={`Optional, up to ${blockRule.noteMax} characters. Only you see this.`}
              multiline
              maxLength={blockRule.noteMax}
              value={draft.note}
              onChangeText={(v) => setDraft({ ...draft, note: v })}
            />
            <Tx t="caption" color={theme.c.ink600}>
              A block never moves the advertised date earlier. If it overtakes the date seekers are
              reading, this screen says so and raises it in the same step.
            </Tx>
            {formError ? (
              <View style={{ gap: theme.space.s2 }}>
                <Tx t="caption" color={theme.c.danger700}>{formError.message}</Tx>
                {formError.code === 'block_conflicts_application' && formError.details && formError.details.application_id ? (
                  <Button label="Open that application" variant="secondary" size="sm" onPress={() => openApplication(formError.details.application_id)} />
                ) : null}
              </View>
            ) : null}
            <Row gap={theme.space.s2}>
              <Button label="Cancel" variant="secondary" style={{ flex: 1 }} disabled={busyOn !== null} onPress={closeDraft} />
              <Button
                label="Save"
                style={{ flex: 1 }}
                busy={busyOn === 'save'}
                disabled={busyOn !== null}
                onPress={() => run('save', () => Landlord.saveBlock(id, draft), closeDraft)}
              />
            </Row>
          </View>
        ) : null}
      </Sheet>
    </Screen>
  );
}

/** The cell's own fill token, so a row's swatch and the grid never disagree. */
function reasonFill(reason) {
  return { occupied: 'primary100', renovation: 'warning100', owner_use: 'success100', manual: 'disabledBg' }[reason] || 'disabledBg';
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
  swatch: { width: 12, height: 12, borderRadius: 3, borderWidth: 1 },
});
