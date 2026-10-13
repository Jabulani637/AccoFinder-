import React from 'react';
import { Linking, View } from 'react-native';
import { router } from 'expo-router';
import { Badge, Card, Row, Tx } from './kit';
import { Icon, hasIcon } from './Icon';
import { absoluteTime, linkTarget } from '../state/notify';
import { useTheme } from '../theme';

/** One bell row. F1 lists them under group headers; B2 lists them flat. */
export function NotificationRow({ item }) {
  const theme = useTheme();
  const absolute = absoluteTime(item.at);
  const when = item.ago || absolute;
  const glyph = hasIcon(item.icon) ? item.icon : 'bell';
  const target = linkTarget(item.href);
  const open = !target ? undefined
    : () => (target.screen ? router.push(target.screen) : Linking.openURL(target.browser).catch(() => {}));
  return (
    <Card pressable={Boolean(target)} onPress={open} style={{ gap: theme.space.s3 }}>
      <Row gap={theme.space.s3}>
        <View
          style={{
            width: theme.size.avatarSm,
            height: theme.size.avatarSm,
            borderRadius: theme.radius.radiusFull,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: item.unread ? theme.c.primary100 : theme.c.borderFaint,
          }}
        >
          <Icon name={glyph} size={theme.size.iconSm} color={item.unread ? theme.c.primary800 : theme.c.ink600} />
        </View>
        <View style={{ flex: 1, gap: theme.space.s1 }}>
          <Row between gap={theme.space.s2}>
            <Tx t="subheading" style={{ flex: 1 }}>{item.title}</Tx>
            {item.unread ? <Badge label="New" tone="info" /> : null}
          </Row>
          <Tx t="supporting" color={theme.c.ink700}>{item.body}</Tx>
          <Row gap={theme.space.s2} center wrap>
            {when ? <Tx t="caption" color={theme.c.ink600}>{when}</Tx> : null}
            {absolute && absolute !== when ? <Tx t="caption" color={theme.c.ink600}>{`· ${absolute}`}</Tx> : null}
            {item.type ? <Tx t="caption" color={theme.c.ink600}>{`· ${item.type}`}</Tx> : null}
          </Row>
        </View>
        {target ? <Icon name="chevron-right" size={theme.size.iconSm} color={theme.c.ink600} /> : null}
      </Row>
    </Card>
  );
}
