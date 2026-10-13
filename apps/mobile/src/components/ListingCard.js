import React, { useState } from 'react';
import { Image, Pressable, StyleSheet, View } from 'react-native';
import { Badge, Card, Row, Tx } from './kit';
import { Icon } from './Icon';
import { SHORTLIST_MAX, addToShortlist, removeFromShortlist, useShortlist } from '../state/shortlist';
import { priceText, useTheme } from '../theme';

/**
 * One listing, the way hi-fi B1/C1/C3 draw it: a tile, then title, meta line and price,
 * with the shortlist affordance the prototype puts on every card. The tile is a photo when
 * the record has one and the handoff's house glyph when it does not — the dev database's
 * listings have no photos yet, so the fallback is the normal case locally, not an error.
 *
 * The heart and the plus are the same action, because the shortlist is one list: a device
 * copy that `POST /api/listings/bulk-apply` later sends as one application.
 */
export function ListingCard({ listing, onPress, compact, saveable = true }) {
  const theme = useTheme();
  const { items } = useShortlist();
  const [full, setFull] = useState(false);
  const saved = items.some((item) => String(item.id) === String(listing.id));
  const photo = Array.isArray(listing.photos) ? listing.photos.find(Boolean) : null;
  const meta = [
    listing.type?.name,
    listing.rooms ? `${listing.rooms} bed` : null,
    listing.bathrooms ? `${listing.bathrooms} bath` : null,
    listing.city,
  ].filter(Boolean).join(' · ');

  const toggle = async () => {
    if (saved) {
      await removeFromShortlist(listing.id);
      setFull(false);
      return;
    }
    const result = await addToShortlist(listing);
    setFull(Boolean(result.full));
  };

  return (
    <Card pressable onPress={onPress} style={{ padding: theme.space.s3, gap: theme.space.s2 }}>
      <View style={[styles.tile, { height: compact ? 72 : 104, backgroundColor: theme.c.primary100, borderRadius: theme.radius.radiusControl }]}>
        {photo
          ? <Image source={{ uri: photo }} style={StyleSheet.absoluteFill} resizeMode="cover" />
          : <Icon name="house" size={compact ? 32 : 44} color={theme.c.primary600} />}
        {saveable ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={saved ? 'Remove from shortlist' : 'Add to shortlist'}
            onPress={toggle}
            hitSlop={6}
            style={[styles.save, {
              width: theme.size.avatarSm,
              height: theme.size.avatarSm,
              backgroundColor: theme.c.surface,
              borderRadius: theme.radius.radiusFull,
            }]}
          >
            <Icon name="heart" size={theme.size.iconSm} color={saved ? theme.c.danger700 : theme.c.ink600} strokeWidth={saved ? 3 : 2} />
          </Pressable>
        ) : null}
      </View>
      <Tx t="subheading" numberOfLines={1}>{listing.title}</Tx>
      <Row between center>
        <Tx t="caption" color={theme.c.ink600} numberOfLines={1} style={{ flex: 1 }}>{meta}</Tx>
        <Tx t="label" color={theme.c.ink900}>{priceText(listing)}</Tx>
        {saveable && !compact ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={saved ? 'Remove from shortlist' : 'Add to shortlist'}
            onPress={toggle}
            hitSlop={6}
            style={({ pressed }) => [styles.add, {
              width: theme.size.buttonHeightSm,
              height: theme.size.buttonHeightSm,
              borderRadius: theme.radius.radiusControl,
              backgroundColor: saved ? theme.c.primary100 : theme.c.primary600,
              opacity: pressed ? 0.85 : 1,
            }]}
          >
            <Icon name={saved ? 'check' : 'plus'} size={theme.size.iconSm} color={saved ? theme.c.primary800 : theme.c.onPrimary} strokeWidth={3} />
          </Pressable>
        ) : null}
      </Row>
      {full ? (
        <Tx t="caption" color={theme.c.warning700}>
          {`A shortlist carries ${SHORTLIST_MAX} places at most — that is what one bulk application accepts. Remove one to add this.`}
        </Tx>
      ) : null}
      {listing.availability_label || listing.min_lease_months ? (
        <Row gap={theme.space.s2} wrap>
          {listing.available_from ? <Badge label={`From ${listing.available_from}`} tone="info" /> : null}
          {listing.min_lease_months ? <Badge label={`${listing.min_lease_months}+ months`} /> : null}
        </Row>
      ) : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  tile: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  save: {
    position: 'absolute',
    top: 6,
    right: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  add: { alignItems: 'center', justifyContent: 'center' },
});
