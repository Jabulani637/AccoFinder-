import React, { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Badge, Button, Divider, Field, Row, Sheet, Tx } from './kit';
import { Icon } from './Icon';
import * as Client from '../api/client';
import { distinct, placeCount } from '../state/counts';
import { useResource } from '../state/useResource';
import { useTheme } from '../theme';

/**
 * Hi-fi B3: pick the area the app searches.
 *
 * The prototype's list is suburbs; the backend's only location filter is the listing's
 * `city` column, so this sheet offers the cities that have live stock and sends any other
 * word — a suburb, a campus, a street — to the `q` search, which the repository runs
 * against title, description and address. The distances and "Popular" tags drawn in the
 * prototype have no data behind them anywhere in the system, so they are not rendered.
 */
export function AreaSheet({ visible, onClose, current, onConfirm, onSearch }) {
  const theme = useTheme();
  /** Null until the visitor touches a row, so the sheet always opens on the live choice. */
  const [picked, setPicked] = useState(null);
  const [term, setTerm] = useState('');
  const chosen = picked === null ? (current || '') : picked;

  const dismiss = () => {
    setPicked(null);
    setTerm('');
    onClose();
  };

  const areas = useResource(async () => {
    if (!visible) return [];
    const feed = await Client.listings();
    const cities = distinct(feed.listings, (l) => l.city);
    const totals = await Promise.all(cities.map((city) => placeCount({ city })));
    return cities
      .map((city, i) => ({ city, places: totals[i] }))
      .sort((a, b) => (b.places || 0) - (a.places || 0) || String(a.city).localeCompare(String(b.city)));
  }, visible ? 'areas' : null);

  const needle = term.trim().toLowerCase();
  const rows = (areas.data || []).filter((row) => !needle || row.city.toLowerCase().includes(needle));
  const matches = needle && rows.length > 0;

  return (
    <Sheet
      visible={visible}
      title="Choose an area"
      onClose={dismiss}
      footer={(
        <View style={{ gap: theme.space.s2 }}>
          <Button label="Confirm area" onPress={() => { onConfirm(chosen); dismiss(); }} />
          <Tx t="caption" color={theme.c.ink600} style={{ textAlign: 'center' }}>
            {chosen ? `Home will show places in ${chosen}` : 'Home will show every live place'}
          </Tx>
        </View>
      )}
    >
      <Field
        icon="search"
        placeholder="Suburb, campus or street"
        value={term}
        onChangeText={setTerm}
        autoCorrect={false}
        onSubmitEditing={() => { if (needle && !matches) { onSearch(term.trim()); dismiss(); } }}
        returnKeyType="search"
      />

      <View style={{ gap: theme.space.s2 }}>
        <AreaRow
          label="Everywhere"
          note="no area filter"
          selected={chosen === ''}
          onPress={() => setPicked('')}
        />
        {rows.map((row) => (
          <AreaRow
            key={row.city}
            label={row.city}
            note={row.places === null ? 'count unavailable' : `${row.places} place${row.places === 1 ? '' : 's'}`}
            selected={chosen === row.city}
            onPress={() => setPicked(row.city)}
          />
        ))}
        {needle && !matches ? (
          <AreaRow
            icon="search"
            label={`Search “${term.trim()}”`}
            note="in titles, descriptions and addresses"
            onPress={() => { onSearch(term.trim()); dismiss(); }}
          />
        ) : null}
        {visible && !areas.loading && !rows.length && !needle ? (
          <Tx t="supporting" color={theme.c.ink600}>
            {areas.error ? areas.error.message : 'No city has a live place on this server right now.'}
          </Tx>
        ) : null}
      </View>

      <Tx t="caption" color={theme.c.ink600}>
        An area is the city a listing is published under — the same value the website filters
        on. Suburbs are not a separate field, so they are searched as text.
      </Tx>
    </Sheet>
  );
}

function AreaRow({ label, note, selected, onPress, icon }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: Boolean(selected) }}
      onPress={onPress}
      style={({ pressed }) => [
        {
          minHeight: theme.size.targetMin,
          paddingLeft: theme.space.s3,
          paddingRight: theme.space.s2,
          paddingVertical: theme.space.s2,
          borderLeftWidth: selected ? 3 : 0,
          borderLeftColor: theme.c.primary600,
          backgroundColor: selected ? theme.c.primary100 : pressed ? theme.c.surface : 'transparent',
          borderRadius: theme.radius.radiusControl,
        },
      ]}
    >
      <Row between center gap={theme.space.s2}>
        <Row gap={theme.space.s2} center style={{ flex: 1 }}>
          {icon ? <Icon name={icon} size={theme.size.iconSm} color={theme.c.ink600} /> : null}
          <View style={{ flex: 1 }}>
            <Tx t="subheading">{label}</Tx>
            {note ? <Tx t="caption" color={theme.c.ink600}>{note}</Tx> : null}
          </View>
        </Row>
        {selected ? <Badge label="Chosen" tone="info" /> : null}
      </Row>
      <Divider />
    </Pressable>
  );
}
