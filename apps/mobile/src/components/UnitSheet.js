import React, { useState } from 'react';
import { Linking, View } from 'react-native';
import { router } from 'expo-router';
import { Badge, Button, Divider, Field, Notice, Row, Sheet, Tx } from './kit';
import * as Landlord from '../api/LandlordGateway';
import { api } from '../api/config';
import { rentReviewRule } from '../api/platform';
import { useResource } from '../state/useResource';
import { dateLabel, priceText, useTheme } from '../theme';

/**
 * M5 — the unit sheet (2-screens/03 §M5).
 *
 * Three real writes, all of them the portal's own: pause, put back live, change the rent. The rent
 * goes up as one field in a `PUT /api/listings/:id` body, because the portal merges it over the
 * stored row and re-runs its validation — the phone holds no copy of the fourteen fields it is not
 * touching, and therefore cannot get any of them out of date.
 *
 * A big rise on a live unit is not a quiet edit: the portal sends it back to the review queue, so
 * this sheet warns while the amount is still being typed (on the platform's own tolerance, not a
 * number invented here) and shows the queue in a warning tone after the press, with the portal's
 * sentence about what moved.
 *
 * Two affordances deliberately stay on the web, and say so rather than pretending:
 * photos (the app has no picker installed, and `expo-image-picker` is not in the check chain) and
 * the unit editor itself, which 2-screens/03 puts on the phone's "not here" list.
 *
 * A unit staff took down has no reactivate control at all: `ListingService.reactivate` refuses it
 * (only staff can put it back), so offering the button would offer a 403.
 */
export function UnitSheet({ unitId, visible, onClose, onChanged }) {
  // Unmounting on close is what clears the half-typed rent and the last notice. An effect that
  // reset those five states by hand would only be re-implementing what React already discards.
  if (!visible) return null;
  return <UnitSheetBody unitId={unitId} onClose={onClose} onChanged={onChanged} />;
}

function UnitSheetBody({ unitId, onClose, onChanged }) {
  const theme = useTheme();
  const [editingRent, setEditingRent] = useState(false);
  const [rent, setRent] = useState('');
  const [busy, setBusy] = useState(null);
  const [said, setSaid] = useState(null);
  const [wrong, setWrong] = useState(null);

  const record = useResource(
    () => Promise.all([Landlord.unit(unitId), Landlord.photoCount(unitId)])
      .then(([r, photos]) => ({ ...r.listing, photos, history: r.history })),
    String(unitId ?? ''),
  );

  const run = async (key, fn) => {
    setBusy(key);
    setWrong(null);
    try {
      const result = await fn();
      setSaid(answer(result));
      record.refetch();
      if (onChanged) onChanged();
      return true;
    } catch (err) {
      setWrong(err);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const listing = record.data;
  const takenDown = Boolean(listing && listing.taken_down_by);
  // The portal's own tolerance, generated into `src/api/platform.js` from ListingService: above this
  // number the save is a material change and the row leaves the live index. Said here before the
  // press, because the landlord is the one who has to decide whether to press it.
  const live = Boolean(listing && listing.status === 'live');
  const riseLimit = listing ? Number(listing.rent_zar) * (1 + rentReviewRule.risePct / 100) : 0;
  const bigRise = live && rent !== '' && Number(rent) > riseLimit;
  // `GET /api/listings/:id` answers the status history newest-first, with the person's own name on
  // each line, so "last change" is the portal's record rather than a timestamp the phone guessed.
  const last = listing && listing.history && listing.history.length ? listing.history[0] : null;

  return (
    <Sheet visible title={listing ? `${listing.title} · ${listing.status}` : 'Unit'} onClose={onClose}>
      {!listing && !record.error ? <Tx t="body">Loading this unit…</Tx> : null}
      {!listing && record.error ? (
        <Notice tone="danger" title="This unit did not load">{record.error.message}</Notice>
      ) : null}

      {listing ? (
        <View style={{ gap: theme.space.s3 }}>
          <Row between center>
            <View style={{ gap: 2 }}>
              <Tx t="subheading">{priceText(listing)}</Tx>
              <Tx t="caption" color={theme.c.ink600}>
                {listing.available_from ? `Advertised free from ${dateLabel(listing.available_from)}` : 'No advertised date yet'}
              </Tx>
            </View>
            <Badge label={`${listing.photos} photo${listing.photos === 1 ? '' : 's'}`} tone={listing.photos ? 'success' : 'neutral'} />
          </Row>

          <Tx t="caption" color={theme.c.ink600}>
            {last
              ? `Last change: ${last.to_status || '—'} by ${last.by_user_name || '—'}`
              : 'No recorded status change yet.'}
          </Tx>

          {said ? <Notice tone={said.queued ? 'warning' : 'success'} title={said.queued ? 'Back with AccoFinder for review' : 'Done'}>{said.message}</Notice> : null}
          {wrong ? <Notice tone="danger" title="The portal refused this">{refusal(wrong)}</Notice> : null}

          {takenDown ? (
            <Notice tone="danger" title="Staff took this down">
              {listing.reject_reason
                ? `Their reason: ${listing.reject_reason}. Only staff can put a unit like this back live.`
                : 'Only staff can put a unit like this back live.'}
            </Notice>
          ) : (
            <Row gap={theme.space.s2} wrap>
              {listing.status === 'live' ? (
                <Button
                  label="Pause this unit"
                  variant="secondary"
                  size="sm"
                  busy={busy === 'pause'}
                  disabled={busy !== null}
                  onPress={() => run('pause', () => Landlord.deactivate(listing.id))}
                />
              ) : null}
              {listing.status === 'deactivated' ? (
                <Button
                  label="Put it back live"
                  size="sm"
                  busy={busy === 'reactivate'}
                  disabled={busy !== null}
                  onPress={() => run('reactivate', () => Landlord.reactivate(listing.id))}
                />
              ) : null}
              <Button
                label="Change price"
                variant="ghost"
                size="sm"
                onPress={() => { setEditingRent((v) => !v); setRent(String(listing.rent_zar)); }}
              />
            </Row>
          )}

          {editingRent ? (
            <View style={{ gap: theme.space.s2 }}>
              <Field
                label="New monthly rent (R)"
                hint="Digits only. The portal checks the amount and keeps every other field as it is."
                value={rent}
                onChangeText={setRent}
                keyboardType="number-pad"
                inputRef={(el) => { if (el) el.focus(); }}
              />
              {bigRise ? (
                <Notice tone="warning" title={`More than ${rentReviewRule.risePct}% above the current rent`}>
                  This saves, but it goes back to AccoFinder for review and seekers stop seeing the unit
                  until staff approve it.
                </Notice>
              ) : null}
              <Button
                label="Save the new price"
                size="sm"
                busy={busy === 'rent'}
                disabled={busy !== null || rent === ''}
                onPress={async () => {
                  const done = await run('rent', () => Landlord.changeRent(listing.id, rent));
                  if (done) setEditingRent(false);
                }}
              />
            </View>
          ) : null}

          <Divider />

          <Row gap={theme.space.s2} wrap>
            <Button
              label="Calendar and blocks"
              variant="ghost"
              size="sm"
              onPress={() => { onClose(); router.push(`/landlord/units/${listing.id}`); }}
            />
            <Button
              label="Edit the unit on web"
              variant="ghost"
              size="sm"
              onPress={() => Linking.openURL(`${api.portal}/listings/${listing.id}/edit`).catch(() => {})}
            />
            <Button
              label="Open the listing"
              variant="ghost"
              size="sm"
              onPress={() => Linking.openURL(api.link(`listing/${listing.id}`)).catch(() => {})}
            />
          </Row>
          <Tx t="caption" color={theme.c.ink600}>
            Photos and the full unit editor stay on the web in this build: the app has no image picker
            installed, and a 14-field form with an amenity grid is a web job (§“not on the phone”).
          </Tx>
        </View>
      ) : null}
    </Sheet>
  );
}

/**
 * What the portal said, and whether it put the unit in the review queue while saying it.
 *
 * A save that requeued carries its sentence in the body's `requeued.message` — the same words the
 * web's flash strip shows, including every cause (a rent rise and an earlier date in one press).
 * The lifecycle writes answer with a top-level `message` instead, because `Controller.done` merges
 * it into the JSON for the phone. A plain rent change has no platform sentence at all: the web has a
 * flash for it, the API body has the saved row, so this screen words its own confirmation rather
 * than staying silent.
 */
function answer(result) {
  const requeued = result && result.requeued;
  if (requeued && requeued.message) return { queued: true, message: requeued.message };
  if (result && result.message) return { queued: false, message: result.message };
  return { queued: false, message: 'Saved.' };
}

/**
 * The portal's top message is the generic "Changes could not be saved"; what a landlord can act on * is the per-field text underneath it. `available_from` is the one field the sheet never sends and
 * can still be refused over: the portal will not save a unit advertising a day that has gone by, so
 * on those units a rent change is blocked by the date, not the amount — and the calendar screen is
 * where the date lives.
 */
function refusal(err) {
  const fields = err.fieldErrors || {};
  if (fields.available_from) {
    return `${fields.available_from} The rent is not the field at fault here — put that date right on `
      + 'the calendar below and this saves.';
  }
  const messages = Object.values(fields);
  return messages.length ? messages.join(' ') : err.message;
}
