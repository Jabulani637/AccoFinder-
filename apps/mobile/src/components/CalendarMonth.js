import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Tx } from './kit';
import { blockReasonWords, blockReasons } from '../api/platform';
import { useTheme } from '../theme';

/**
 * CalendarMonth — the phone's half of 3-states/02-calendar-lanes.md.
 *
 * It draws one unit's month from `GET /api/listings/:id/availability` and nothing else: the cells
 * come from the server's own `days` list, the tint from the block list it already ordered, and
 * `free from …`, `next_free` and `stale_from` are read, never recomputed here. That is the whole
 * point of the component — a phone that counted where October starts for itself would be a second
 * calendar, and P2's acceptance criterion is that the two interfaces agree.
 *
 * Two things differ from the browser's grid, both because of the screen rather than by taste:
 * one lane per card (§7's "not a squeezed L5"), and the four reasons told apart by *shape* as
 * well as fill — §4's patterns are CSS `repeating-linear-gradient`s, which have no equivalent on
 * this side, so each reason gets a mark drawn from Views. Neither reason nor status is ever
 * carried by colour alone: the legend, the block rows and every cell's label all say the word.
 */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

/** The same two spellings the browser's calendar uses, so "4 October" is one phrase on both. */
export const calDay = (iso) => `${Number(String(iso).slice(8, 10))} ${MONTHS[Number(String(iso).slice(5, 7)) - 1]}`;
export const calMonth = (iso) => `${MONTHS[Number(String(iso).slice(5, 7)) - 1]} ${String(iso).slice(0, 4)}`;

/** The block painting this day — first match in the server's own order, exactly as L5 picks it. */
const covering = (blocks, iso) => blocks.find((b) => b.starts_on <= iso && iso <= b.ends_on) || null;

/**
 * fill + ink are the token pairs §4 measures; `mark` is this component's substitute for the CSS
 * pattern, so a reason survives a colour-blind viewer, a dark-mode inversion and a screen reader.
 */
const REASON_STYLES = {
  occupied: { fill: 'primary100', ink: 'primary800', mark: 'disc' },
  renovation: { fill: 'warning100', ink: 'warning700', mark: 'dots' },
  owner_use: { fill: 'success100', ink: 'success700', mark: 'square' },
  manual: { fill: 'disabledBg', ink: 'ink700', mark: 'rules' },
};

function Mark({ reason, color }) {
  const theme = useTheme();
  const style = REASON_STYLES[reason] || REASON_STYLES.manual;
  const dot = { width: 4, height: 4, borderRadius: 2, backgroundColor: color || theme.c[style.ink] };
  if (style.mark === 'disc') return <View style={{ ...dot, width: 7, height: 7, borderRadius: 4 }} />;
  if (style.mark === 'square') return <View style={{ width: 6, height: 6, backgroundColor: color || theme.c[style.ink] }} />;
  if (style.mark === 'dots') {
    return (
      <View style={{ flexDirection: 'row', gap: 2 }}>
        {[0, 1, 2].map((i) => <View key={i} style={dot} />)}
      </View>
    );
  }
  return (
    <View style={{ gap: 2 }}>
      <View style={{ width: 10, height: 2, backgroundColor: color || theme.c[style.ink] }} />
      <View style={{ width: 10, height: 2, backgroundColor: color || theme.c[style.ink] }} />
    </View>
  );
}

export function CalendarLegend({ style }) {
  const theme = useTheme();
  const free = { bg: theme.c.surface, edge: theme.c.borderSubtle };
  return (
    <View style={[styles.legend, style]}>
      {blockReasons.map((reason) => {
        const look = REASON_STYLES[reason] || REASON_STYLES.manual;
        return (
          <View key={reason} style={styles.legendItem}>
            <View style={[styles.swatch, { borderColor: theme.c.borderControl, backgroundColor: theme.c[look.fill] }]}>
              <Mark reason={reason} />
            </View>
            <Tx t="caption" color={theme.c.ink700}>{blockReasonWords[reason] || reason}</Tx>
          </View>
        );
      })}
      <View style={styles.legendItem}>
        <View style={[styles.swatch, { backgroundColor: free.bg, borderColor: free.edge }]} />
        <Tx t="caption" color={theme.c.ink700}>free</Tx>
      </View>
    </View>
  );
}

/**
 * @param {string[]}   days   the server's `days` — whole Monday-first weeks, already padded
 * @param {string}     today  the server's `today`
 * @param {string}     month  `YYYY-MM` the grid is labelled with
 * @param {object}     lane   one lane from the availability payload (`blocks` are painted rows)
 * @param {function}   onPressDay (dayIso, coveringBlock | null) => void
 */
export function CalendarMonth({ days = [], today, month, lane, onPressDay, style }) {
  const theme = useTheme();
  const blocks = lane?.blocks || [];
  const weeks = [];
  for (let i = 0; i < days.length; i += 7) weeks.push(days.slice(i, i + 7));
  const monthKey = String(month || days[0] || '').slice(0, 7);
  // §6: reason and label, never a colour word — the same sentence the browser puts in aria-label.
  const cellLabel = (iso, block) => [
    [lane?.title, calDay(iso)].filter(Boolean).join(', '),
    block
      ? `${blockReasonWords[block.reason] || block.reason}${block.label ? `: ${block.label}` : ''}`
      : 'free',
  ].join(', ');

  return (
    <View style={[styles.grid, { borderColor: theme.c.borderFaint }, style]}>
      <View style={styles.weekRow}>
        {WEEKDAYS.map((w) => (
          <View key={w} style={styles.weekday}>
            <Tx t="caption" color={theme.c.ink600} style={styles.weekdayText}>{w}</Tx>
          </View>
        ))}
      </View>

      {weeks.map((week) => (
        <View key={week[0]} style={styles.weekRow}>
          {week.map((day) => {
            const block = covering(blocks, day);
            const look = block ? (REASON_STYLES[block.reason] || REASON_STYLES.manual) : null;
            const past = !!today && day < today;
            const isToday = !!today && day === today;
            const outside = !!monthKey && day.slice(0, 7) !== monthKey;
            const cell = [
              styles.cell,
              {
                backgroundColor: past && !block ? theme.c.canvas : look ? theme.c[look.fill] : theme.c.surface,
                borderColor: isToday ? theme.c.focusRing : theme.c.borderFaint,
              },
              past && !block && styles.past,
              outside && styles.outside,
              isToday && styles.today,
            ];
            const text = block && !past ? theme.c[look.ink] : theme.c[past && !block ? 'ink600' : 'ink900'];
            const body = (
              <View style={cell}>
                <Tx t="caption" color={text} style={styles.dayText}>{Number(day.slice(8, 10))}</Tx>
                {block ? <Mark reason={block.reason} /> : null}
              </View>
            );
            // §4: past days are shown, not selectable — there is nothing to block in the past, and a
            // cell that looks tappable but opens a refusal is worse than one that plainly is not.
            const selectable = Boolean(block) || (!today || day >= today);
            if (!onPressDay || !selectable) {
              return (
                <View
                  key={day}
                  accessibilityLabel={cellLabel(day, block)}
                  accessibilityHint={selectable ? undefined : 'This day has already passed'}
                  style={styles.cellWrap}
                >
                  {body}
                </View>
              );
            }
            return (
              <Pressable
                key={day}
                accessibilityRole="button"
                accessibilityLabel={cellLabel(day, block)}
                onPress={() => onPressDay(day, block)}
                style={({ pressed }) => [styles.cellWrap, pressed && styles.pressed]}
              >
                {body}
              </Pressable>
            );
          })}
        </View>
      ))}

      <CalendarLegend style={styles.legendInCard} />
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 8, gap: 4 },
  weekRow: { flexDirection: 'row', gap: 3 },
  weekday: { flex: 1, alignItems: 'center' },
  weekdayText: { fontWeight: '700' },
  cellWrap: { flex: 1 },
  cell: {
    aspectRatio: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  today: { borderWidth: 2 },
  past: { opacity: 0.75 },
  outside: { opacity: 0.55 },
  dayText: { fontWeight: '700' },
  pressed: { opacity: 0.7 },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, paddingTop: 4 },
  legendInCard: { paddingTop: 8 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  swatch: {
    width: 14,
    height: 14,
    borderWidth: 1,
    borderRadius: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
