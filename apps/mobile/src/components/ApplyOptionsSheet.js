import React, { useState } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { Button, Checkbox, Divider, Field, Sheet, Tx } from './kit';
import { addToShortlist } from '../state/shortlist';
import { priceText, useTheme } from '../theme';

/**
 * Hi-fi D2: the apply-options sheet.
 *
 * Only three of the prototype's controls map onto the application the API accepts
 * (`message`, `move_in_date`, `occupants` — see `Application.validate` in services/web).
 * The four tick-boxes have no fields, so ticking one writes a sentence into the note the
 * landlord actually reads instead of pretending to book, charge or share anything.
 */

const OPTIONS = [
  { key: 'viewing', label: 'Book a viewing', note: 'Ask for the next free slot', pill: 'free', sentence: 'I would like to arrange a viewing.' },
  { key: 'housemate', label: 'Add a housemate', note: 'They apply with you', pill: '+ 1 person', sentence: 'I am applying with one housemate.' },
  { key: 'pet', label: 'I have a pet', note: 'The landlord sets any pet deposit', pill: 'ask', sentence: 'I have a small pet.' },
  { key: 'references', label: 'Include references', note: 'Share your last landlord', pill: 'free', sentence: 'A reference from my last landlord is available.' },
];

export function ApplyOptionsSheet({ visible, listing, onClose }) {
  const theme = useTheme();
  const [ticked, setTicked] = useState({});
  const [note, setNote] = useState('');
  const [moveIn, setMoveIn] = useState('');
  const [full, setFull] = useState(false);

  if (!listing) return null;

  const toggle = (key) => (value) => setTicked((t) => ({ ...t, [key]: value }));
  const chosen = OPTIONS.filter((option) => ticked[option.key]);

  const add = async () => {
    const result = await addToShortlist(listing, {
      move_in_date: moveIn.trim(),
      note: note.trim(),
      options: chosen.map((option) => option.sentence),
    });
    if (!result.ok) {
      setFull(true);
      return;
    }
    onClose();
    router.push('/shortlist');
  };

  return (
    <Sheet
      visible={visible}
      title={`Apply to ${listing.type?.name || 'this place'}`}
      onClose={onClose}
      footer={(
        <View style={{ gap: theme.space.s2 }}>
          <Button label={`Add to shortlist · ${priceText(listing)}`} onPress={add} />
          {full ? (
            <Tx t="caption" color={theme.c.danger700}>
              A shortlist holds 20 places, which is the most one application can be sent to.
            </Tx>
          ) : null}
        </View>
      )}
    >
      <View style={{ gap: theme.space.s1 }}>
        {OPTIONS.map((option, index) => (
          <View key={option.key} style={{ gap: theme.space.s1 }}>
            {index ? <Divider /> : null}
            <Checkbox
              label={option.label}
              note={option.note}
              pill={option.pill}
              checked={Boolean(ticked[option.key])}
              onChange={toggle(option.key)}
            />
          </View>
        ))}
        <Tx t="caption" color={theme.c.ink600}>
          Nothing is booked or charged here. Each box you tick is written into the note the
          landlord reads, because the application has no separate field for it.
        </Tx>
      </View>

      <Field
        label="Anything the landlord should know?"
        placeholder="Optional, 120 characters"
        value={note}
        onChangeText={setNote}
        multiline
        maxLength={120}
      />
      <Field
        label="Move-in date"
        hint="YYYY-MM-DD"
        value={moveIn}
        onChangeText={setMoveIn}
        placeholder="2026-11-01"
        autoCapitalize="none"
        keyboardType="numbers-and-punctuation"
      />
      <Button
        label="Send just this application"
        variant="ghost"
        onPress={() => {
          onClose();
          router.push(`/apply/${listing.id}`);
        }}
      />
    </Sheet>
  );
}
