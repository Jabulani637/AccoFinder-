import React, { useMemo, useState } from 'react';
import { FlatList, Pressable, ScrollView, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Badge, Button, Checkbox, Chip, Divider, Empty, Field, Loading, Notice, Row, Screen, Sheet, Touch, Tx,
} from '../../components/kit';
import { Icon } from '../../components/Icon';
import { ListingCard } from '../../components/ListingCard';
import * as Client from '../../api/client';
import { budgetBands, sortValues } from '../../api/platform';
import { distinct } from '../../state/counts';
import { useResource } from '../../state/useResource';
import { rand, useTheme } from '../../theme';

/**
 * The sorts the repository implements come from `SearchQuery.SORTS` through
 * src/api/platform.js, so a phone can never offer one the server would silently drop. The
 * prototype's "Relevance" and "Closest to me" are not in that list: `recent` is newest-first
 * and no route sorts by distance, so neither label is written here either.
 */
const SORT_LABELS = {
  recent: { label: 'Newest', note: 'Latest listings first' },
  price_asc: { label: 'Price, low to high', note: 'Cheapest on top' },
  price_desc: { label: 'Price, high to low', note: 'Most expensive on top' },
};
const SORTS = sortValues.filter((value) => SORT_LABELS[value])
  .map((value) => ({ value, ...SORT_LABELS[value] }));
/** The web's own budget chips, generated from services/web/src/models/Budget.js. */
const BUDGETS = budgetBands;
const ROOMS = [1, 2, 3];
const LEASES = [1, 3, 6, 12];
/** `capacity` is sleepers (`l.capacity >= n`), a different column from bedrooms. */
const SLEEPERS = [1, 2, 4, 6];

/**
 * Hi-fi C1–C4: the search field, the type rail, the result feed and the sort-and-filter
 * sheet.
 *
 * A category, type, area or word arriving from Home is a new intent, so the screen is
 * re-keyed and rebuilt instead of patching its filters from an effect.
 */
export default function Find() {
  const params = useLocalSearchParams();
  const cat = params.cat ? String(params.cat) : '';
  const type = params.type ? String(params.type) : '';
  const city = params.city ? String(params.city) : '';
  const q = params.q ? String(params.q) : '';
  return <Search key={`${cat}|${type}|${city}|${q}`} initialCat={cat} initialType={type} initialCity={city} initialQ={q} />;
}

function Search({ initialCat, initialType, initialCity, initialQ }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [term, setTerm] = useState(initialQ || '');
  const [submitted, setSubmitted] = useState(initialQ || '');
  const [filters, setFilters] = useState({
    cat: initialCat,
    type: initialType ? [initialType] : [],
    city: initialCity,
    min: null,
    max: null,
    lease: null,
    rooms: null,
    capacity: null,
    sort: 'recent',
  });
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState({ key: null, items: [], next: 2, hasNext: false, busy: false, error: null });

  const query = useMemo(() => ({
    q: submitted || undefined,
    cat: filters.cat || undefined,
    type: filters.type.length ? filters.type.join(',') : undefined,
    city: filters.city || undefined,
    min: filters.min ?? undefined,
    max: filters.max ?? undefined,
    lease: filters.lease ?? undefined,
    rooms: filters.rooms ?? undefined,
    capacity: filters.capacity ?? undefined,
    sort: filters.sort,
  }), [submitted, filters]);

  const queryKey = JSON.stringify(query);
  const results = useResource(() => Client.listings(query), queryKey);
  const tax = useResource(() => Client.taxonomy());
  /**
   * The type rail and the area chips list what has stock, read from the unfiltered newest
   * page — the taxonomy holds 71 types and almost all of them are empty.
   */
  const stock = useResource(() => Client.listings(), 'stock');

  const staleMore = more.key !== queryKey;
  const listings = (results.data?.listings || []).concat(staleMore ? [] : more.items);
  const hasNext = staleMore ? Boolean(results.data?.pagination?.has_next) : more.hasNext;
  const hasMore = hasNext && !more.busy;

  const pairs = (pick, limit) => distinct(stock.data?.listings, pick, limit)
    .map((pair) => {
      const [slug, name] = pair.split('|');
      return { slug, name };
    });
  const typeFacets = pairs((l) => l.type?.slug && `${l.type.slug}|${l.type.name}`, 12);
  const cityFacets = distinct(stock.data?.listings, (l) => l.city, 12);

  const loadMore = async () => {
    const page = staleMore ? 2 : more.next;
    setMore((m) => ({ ...m, busy: true }));
    try {
      const next = await Client.listings({ ...query, page });
      setMore({
        key: queryKey,
        items: (staleMore ? [] : more.items).concat(next.listings),
        next: page + 1,
        hasNext: Boolean(next.pagination.has_next),
        busy: false,
        error: null,
      });
    } catch (err) {
      setMore((m) => ({ ...m, busy: false, error: err }));
    }
  };

  const category = (tax.data?.categories || []).find((c) => c.slug === filters.cat);
  const typeName = (slug) => typeFacets.find((t) => t.slug === slug)?.name
    || (tax.data?.categories || []).flatMap((c) => c.types).find((t) => t.slug === slug)?.name
    || slug;
  const activeCount = [filters.cat, filters.city, filters.min, filters.max, filters.lease, filters.rooms, filters.capacity].filter((v) => v !== null && v !== undefined && v !== '').length
    + filters.type.length;

  const patch = (next) => { setFilters((f) => ({ ...f, ...next })); };
  const toggleType = (slug) => patch({
    type: filters.type.includes(slug) ? filters.type.filter((s) => s !== slug) : [...filters.type, slug],
  });
  const clearAll = () => {
    patch({ cat: '', type: [], city: '', min: null, max: null, lease: null, rooms: null, capacity: null, sort: 'recent' });
    setSubmitted('');
    setTerm('');
  };
  const clearTerm = () => { setTerm(''); setSubmitted(''); };
  const submitTerm = () => setSubmitted(term.trim());

  const total = results.data?.pagination?.total;
  const cheapest = listings.length && !hasNext
    ? Math.min(...listings.map((l) => Number(l.rent_zar) || Infinity))
    : null;
  const summary = results.loading && !results.data
    ? 'Searching…'
    : `${total ?? 0} place${total === 1 ? '' : 's'}${filters.city ? ` in ${filters.city}` : ''}${cheapest && Number.isFinite(cheapest) ? ` · from ${rand(cheapest)}` : ''}`;
  const title = filters.type.length === 1 ? typeName(filters.type[0]) : category?.name || 'Find';
  const narrow = Boolean(submitted || filters.type.length || filters.cat);

  return (
    <Screen
      padded={false}
      scroll={false}
      header={(
        <View style={{ paddingTop: insets.top + theme.space.s3, paddingHorizontal: theme.space.s4, paddingBottom: theme.space.s2, backgroundColor: theme.c.canvas }}>
          <Row gap={theme.space.s2} center>
            {narrow ? <Touch icon="chevron-left" label="Clear the search and filters" onPress={clearAll} /> : null}
            <Tx t="title" style={{ flex: 1 }} numberOfLines={1}>{title}</Tx>
          </Row>
        </View>
      )}
    >
      <View style={{ padding: theme.space.s4, gap: theme.space.s3 }}>
        <Field
          placeholder="Search rooms, flats, suburbs"
          hint={'Try “studio”, “Rondebosch” or “R5000”'}
          value={term}
          onChangeText={setTerm}
          onSubmitEditing={submitTerm}
          returnKeyType="search"
          autoCorrect={false}
          iconRight={term ? 'close' : 'search'}
          iconRightLabel={term ? 'Clear search' : 'Search'}
          onIconRightPress={term ? clearTerm : submitTerm}
        />

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.space.s2 }}>
          <Chip label="All" active={!filters.type.length} onPress={() => patch({ type: [] })} />
          {typeFacets.map((t) => (
            <Chip key={t.slug} label={t.name} active={filters.type.includes(t.slug)} onPress={() => toggleType(t.slug)} />
          ))}
        </ScrollView>

        <Row between center>
          <Tx t="supporting" color={theme.c.ink600} style={{ flex: 1 }} numberOfLines={1}>{summary}</Tx>
          <Chip label="Filters" icon="filter" active={activeCount > 0} onPress={() => setOpen(true)} />
        </Row>

        {(filters.cat || filters.city || filters.min !== null || filters.max !== null || filters.rooms || filters.capacity || filters.lease) ? (
          <Row gap={theme.space.s2} wrap>
            {filters.cat ? <Badge label={category?.name || filters.cat} tone="info" /> : null}
            {filters.city ? <Chip label={`in ${filters.city}`} icon="pin" active onPress={() => patch({ city: '' })} /> : null}
            {(filters.min !== null || filters.max !== null)
              ? <Chip label={`${filters.min !== null ? rand(filters.min) : 'any'} – ${filters.max !== null ? rand(filters.max) : 'any'}`} active onPress={() => patch({ min: null, max: null })} /> : null}
            {filters.rooms ? <Chip label={`${filters.rooms}+ bed`} active onPress={() => patch({ rooms: null })} /> : null}
            {filters.capacity ? <Chip label={`${filters.capacity}+ sleepers`} active onPress={() => patch({ capacity: null })} /> : null}
            {filters.lease ? <Chip label={`${filters.lease}+ months`} active onPress={() => patch({ lease: null })} /> : null}
          </Row>
        ) : null}
      </View>

      {results.error ? (
        <View style={{ paddingHorizontal: theme.space.s4 }}>
          <Notice tone="danger" title="Search failed">{results.error.message}</Notice>
          <Button label="Try again" variant="secondary" onPress={results.refetch} style={{ marginTop: theme.space.s3 }} />
        </View>
      ) : null}

      <FlatList
        data={listings}
        keyExtractor={(item) => String(item.id)}
        numColumns={2}
        columnWrapperStyle={{ gap: theme.space.s3 }}
        contentContainerStyle={{ paddingHorizontal: theme.space.s4, paddingBottom: theme.space.s6, gap: theme.space.s3 }}
        showsVerticalScrollIndicator={false}
        ListEmptyComponent={results.loading ? <Loading label="Searching…" /> : (
          <Empty
            title="Nothing matches that"
            body="Try widening the budget, clearing a type, or choosing Everywhere as the area — the live stock is small right now."
            action={activeCount || submitted ? <Button label="Clear all" variant="secondary" size="sm" onPress={clearAll} /> : null}
          />
        )}
        onEndReached={() => { if (hasMore) loadMore(); }}
        onEndReachedThreshold={0.4}
        ListFooterComponent={more.busy ? (
          <Loading label="More places…" />
        ) : (
          more.error ? <Tx t="caption" color={theme.c.danger700}>{more.error.message}</Tx> : null
        )}
        renderItem={({ item }) => (
          <View style={{ flex: 1 }}>
            <ListingCard listing={item} onPress={() => router.push(`/listing/${item.id}`)} />
          </View>
        )}
      />

      <Sheet
        visible={open}
        title="Sort and filter"
        onClose={() => setOpen(false)}
        footer={(
          <Row gap={theme.space.s3}>
            <Button label="Clear all" variant="secondary" onPress={clearAll} />
            <Button label={`Show ${total ?? 0} results`} style={{ flex: 1 }} onPress={() => setOpen(false)} />
          </Row>
        )}
      >
        <View style={{ gap: theme.space.s2 }}>
          <Tx t="label" color={theme.c.ink700}>Sort by</Tx>
          {SORTS.map((option) => (
            <Radio
              key={option.value}
              label={option.label}
              note={option.note}
              active={filters.sort === option.value}
              onPress={() => patch({ sort: option.value })}
            />
          ))}
        </View>

        <View style={{ gap: theme.space.s2 }}>
          <Tx t="label" color={theme.c.ink700}>Property type</Tx>
          {typeFacets.length ? typeFacets.map((t) => (
            <Checkbox
              key={t.slug}
              label={t.name}
              checked={filters.type.includes(t.slug)}
              onChange={() => toggleType(t.slug)}
            />
          )) : <Tx t="caption" color={theme.c.ink600}>No live place to offer a type from yet.</Tx>}
        </View>

        <View style={{ gap: theme.space.s2 }}>
          <Tx t="label" color={theme.c.ink700}>Area</Tx>
          <Row gap={theme.space.s2} wrap>
            <Chip label="Everywhere" active={!filters.city} onPress={() => patch({ city: '' })} />
            {cityFacets.map((c) => (
              <Chip key={c} label={c} icon="pin" active={filters.city === c} onPress={() => patch({ city: c })} />
            ))}
          </Row>
        </View>

        <View style={{ gap: theme.space.s2 }}>
          <Tx t="label" color={theme.c.ink700}>Budget</Tx>
          <Row gap={theme.space.s2} wrap>
            <Chip label="Any" active={filters.min === null && filters.max === null} onPress={() => patch({ min: null, max: null })} />
            {BUDGETS.map((b) => (
              <Chip
                key={b.label}
                label={b.label}
                active={filters.min === b.min && filters.max === b.max}
                onPress={() => patch(filters.min === b.min && filters.max === b.max ? { min: null, max: null } : { min: b.min, max: b.max })}
              />
            ))}
          </Row>
        </View>

        <View style={{ gap: theme.space.s2 }}>
          <Tx t="label" color={theme.c.ink700}>Category</Tx>
          <Row gap={theme.space.s2} wrap>
            <Chip label="Any" active={!filters.cat} onPress={() => patch({ cat: '', type: [] })} />
            {(tax.data?.categories || []).map((c) => (
              <Chip key={c.slug} label={c.name} active={filters.cat === c.slug} onPress={() => patch({ cat: c.slug, type: [] })} />
            ))}
          </Row>
        </View>

        <View style={{ gap: theme.space.s2 }}>
          <Tx t="label" color={theme.c.ink700}>Bedrooms</Tx>
          <Row gap={theme.space.s2} wrap>
            <Chip label="Any" active={!filters.rooms} onPress={() => patch({ rooms: null })} />
            {ROOMS.map((n) => <Chip key={n} label={`${n}+`} active={filters.rooms === n} onPress={() => patch({ rooms: n })} />)}
          </Row>
        </View>

        <View style={{ gap: theme.space.s2 }}>
          <Tx t="label" color={theme.c.ink700}>Sleeps</Tx>
          <Row gap={theme.space.s2} wrap>
            <Chip label="Any" active={!filters.capacity} onPress={() => patch({ capacity: null })} />
            {SLEEPERS.map((n) => <Chip key={n} label={`${n}+`} active={filters.capacity === n} onPress={() => patch({ capacity: n })} />)}
          </Row>
        </View>

        <View style={{ gap: theme.space.s2 }}>
          <Tx t="label" color={theme.c.ink700}>Minimum lease</Tx>
          <Row gap={theme.space.s2} wrap>
            <Chip label="Any" active={!filters.lease} onPress={() => patch({ lease: null })} />
            {LEASES.map((n) => <Chip key={n} label={`${n} months`} active={filters.lease === n} onPress={() => patch({ lease: n })} />)}
          </Row>
        </View>
      </Sheet>
    </Screen>
  );
}

/** The prototype's sort rows: a ring, the word for the sort, and what it does. */
function Radio({ label, note, active, onPress }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.s1 }}>
      <Pressable
        accessibilityRole="radio"
        accessibilityState={{ selected: active }}
        onPress={onPress}
        style={({ pressed }) => [
          { flexDirection: 'row', alignItems: 'center', gap: theme.space.s3, paddingVertical: theme.space.s2, opacity: pressed ? 0.7 : 1 },
        ]}
      >
        <View style={{
          width: theme.size.checkbox,
          height: theme.size.checkbox,
          borderRadius: theme.size.checkbox / 2,
          borderWidth: 1,
          borderColor: active ? theme.c.primary600 : theme.c.borderControl,
          alignItems: 'center',
          justifyContent: 'center',
        }}
        >
          {active ? <View style={{ width: theme.space.s2, height: theme.space.s2, borderRadius: theme.space.s2 / 2, backgroundColor: theme.c.primary600 }} /> : null}
        </View>
        <View style={{ flex: 1 }}>
          <Tx t="subheading">{label}</Tx>
          {note ? <Tx t="caption" color={theme.c.ink600}>{note}</Tx> : null}
        </View>
        {active ? <Icon name="check" size={theme.size.iconSm} color={theme.c.primary600} /> : null}
      </Pressable>
      <Divider />
    </View>
  );
}
