import React, { useState } from 'react';
import { Linking, Platform, View } from 'react-native';
import { router } from 'expo-router';
import {
  Button, Card, Divider, Header, Notice, Row, Screen, Segmented, Switch, Tx,
} from '../components/kit';
import { Icon } from '../components/Icon';
import { api, hostSource } from '../api/config';
import { useAppearance } from '../state/appearance';
import { useSession } from '../state/session';
import { TEXT_SIZE_LABELS, initials, useTheme } from '../theme';

/**
 * Hi-fi G3: the settings that exist on this machine.
 *
 * Text size and reduce motion are real: both are stored in src/state/appearance.js and
 * read through useTheme(), so the size multiplies every type role app-wide and reduce
 * motion takes the slide off the sheets and the screen transitions. The channel switches
 * need the notify engine, which is not running here, so they are rendered disabled with
 * the reason beside them — the same rule the Messages row on Account follows.
 */
const APPEARANCE_LABELS = { system: 'System', light: 'Light', dark: 'Dark' };

export default function Settings() {
  const theme = useTheme();
  const { mode, setMode, modes, textSize, setTextSize, textSizes, reduceMotion, setReduceMotion } = useAppearance();
  const session = useSession();
  // Held on the screen only: no service stores either choice here, and both switches are
  // disabled, so a cold start cannot promise a setting that was never written.
  const [smsUpdates, setSmsUpdates] = useState(false);
  const [newPlacesByEmail, setNewPlacesByEmail] = useState(false);
  const [communityReplies, setCommunityReplies] = useState(false);
  const [dataSaver, setDataSaver] = useState(false);

  return (
    <Screen
      padded={false}
      scroll={false}
      header={<Header left title="Settings" onBack={() => router.back()} />}
      footer={(
        <View style={{ paddingHorizontal: theme.space.s5 }}>
          <Button label="Done" variant="secondary" onPress={() => router.back()} />
        </View>
      )}
    >
      <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>
        <Section title="Appearance">
          <View style={{ gap: theme.space.s1 }}>
            <Tx t="subheading">Text size</Tx>
            <Tx t="caption" color={theme.c.ink600}>{`Current: ${TEXT_SIZE_LABELS[textSize]}`}</Tx>
          </View>
          <Segmented
            label="Text size"
            value={textSize}
            onChange={setTextSize}
            options={textSizes.map((value) => ({ value, label: TEXT_SIZE_LABELS[value] }))}
          />
          <Card style={{ backgroundColor: theme.c.disabledBg, borderColor: theme.c.disabledBg, gap: theme.space.s1 }}>
            <Tx t="caption" color={theme.c.ink600}>LIVE PREVIEW</Tx>
            <Tx t="heading">Studio to let</Tx>
            <Tx t="price">R6 500 p.m.</Tx>
            <Tx t="supporting" color={theme.c.ink600}>
              This line grows with the setting above, so you can check readability.
            </Tx>
            <Tx t="caption" color={theme.c.ink600}>
              Sample words only — this box shows the type sizes, not a live listing.
            </Tx>
          </Card>

          <Divider />

          <View style={{ gap: theme.space.s1 }}>
            <Tx t="subheading">Theme</Tx>
            <Tx t="caption" color={theme.c.ink600}>
              {mode === 'system' ? `Following the phone, which is in ${theme.scheme} right now.` : `Locked to ${mode}.`}
            </Tx>
          </View>
          <Segmented
            label="Theme"
            value={mode}
            onChange={setMode}
            options={modes.map((value) => ({ value, label: APPEARANCE_LABELS[value] }))}
          />
        </Section>

        <Section title="Notifications">
          <Toggle
            title="Application updates by SMS"
            note={`Text at ${session.user?.phone || 'the number on your account'} · Off and disabled: writing a channel choice needs the notify service, and it is not running on this machine.`}
            value={smsUpdates}
            onValueChange={setSmsUpdates}
            disabled
          />
          <Divider />
          <Toggle
            title="New places by email"
            note="Saved searches and price drops · Off and disabled for the same reason — the engine that reads this preference is not here, so switching it on would do nothing."
            value={newPlacesByEmail}
            onValueChange={setNewPlacesByEmail}
            disabled
          />
          <Divider />
          <Toggle
            title="Community replies"
            note="Comments and messages · Off and disabled: the community feed has no backend on this server yet."
            value={communityReplies}
            onValueChange={setCommunityReplies}
            disabled
          />
          <Tx t="caption" color={theme.c.ink600}>
            In-app notifications are unaffected: they are the bell, and the bell is this app&apos;s own list.
          </Tx>
        </Section>

        <Section title="Data and motion">
          <Toggle
            title="Data saver"
            note="Loads smaller photos · Off and disabled: the photos come from the listing API at one size, and nothing here asks for a smaller one."
            value={dataSaver}
            onValueChange={setDataSaver}
            disabled
          />
          <Divider />
          <Toggle
            title="Reduce motion"
            note={`Stops sheets and pages from sliding · ${reduceMotion ? 'On' : 'Off'}`}
            value={reduceMotion}
            onValueChange={setReduceMotion}
          />
        </Section>

        <Section title="Server">
          {api.ready ? (
            <React.Fragment>
              <Mono label="Host" value={api.host} />
              <Mono label="Web API" value={api.web} />
              <Mono label="Account service" value={api.account} />
              <Mono label="Found from" value={hostSource()} />
            </React.Fragment>
          ) : (
            <Mono label="Host" value={`not resolved — ${hostSource()}`} />
          )}
          {api.deployed ? (
            <Tx t="caption" color={theme.c.ink600}>
              {'This build dials the deployed platform, where each service is its own host: '}
              {api.web}{' for listings and '}{api.account}{' for sign-in. One domain carries the '
              + 'session cookie, which is why the same sign-in works in both.'}
            </Tx>
          ) : (
            <Tx t="caption" color={theme.c.ink600}>
              One host carries both services, because the session cookie is set for the host the
              phone typed. This run uses port {api.ports.web} for the web API and{' '}
              {api.ports.account} for sign-in, which is the same pair a browser on this network
              gets its listings from.
            </Tx>
          )}
          {!api.ready ? (
            <Notice tone="warning" title="This phone does not know where to find AccoFinder">
              {'Open Diagnostics and enter the computer\'s Wi-Fi address, or the domain the '
              + 'platform is deployed on.'}
            </Notice>
          ) : null}
          <Button label="Diagnostics" variant="secondary" icon="wrench" onPress={() => router.push('/diagnostics')} />
        </Section>

        <Section title="Account">
          {session.isMember ? (
            <React.Fragment>
              <Row gap={theme.space.s3} center>
                <View style={[styles.avatar, { width: theme.size.avatarMd, height: theme.size.avatarMd, borderRadius: theme.radius.radiusFull, backgroundColor: theme.c.primary100 }]}>
                  <Tx t="label" color={theme.c.primary800}>{initials(session.user.full_name)}</Tx>
                </View>
                <View style={{ flex: 1, gap: theme.space.s1 }}>
                  <Tx t="subheading">{session.user.full_name}</Tx>
                  <Tx t="caption" color={theme.c.ink600}>{session.user.email}</Tx>
                </View>
              </Row>
              <Divider />
              <Tx t="caption" color={theme.c.ink600}>
                {`This is the platform's own account, not an app-only one: the same email and`
                  + ` password sign you in on the website, and the listings, applications and`
                  + ` notifications you see here are the same records. It lives at ${api.publicUrl}.`}
              </Tx>
              <Button
                label="Open my account in the browser"
                variant="ghost"
                icon="share"
                onPress={() => Linking.openURL(api.publicUrl).catch(() => {
                  // No browser on this device is a fact about the phone, not a fault to fix.
                })}
              />
              <Button
                label="Log out"
                variant="secondary"
                onPress={async () => {
                  await session.signOut();
                  router.replace('/(tabs)');
                }}
              />
            </React.Fragment>
          ) : (
            <React.Fragment>
              <Tx t="supporting" color={theme.c.ink600}>
                Browsing and search stay open without an account. Applying and the bell need one.
              </Tx>
              <Button label="Log in" onPress={() => router.push('/auth/login')} />
              <Button label="Create an account" variant="secondary" onPress={() => router.push('/auth/register')} />
            </React.Fragment>
          )}
        </Section>

        <Card pressable onPress={() => router.push('/diagnostics')} style={{ padding: theme.space.s3 }}>
          <Row gap={theme.space.s3} center>
            <Icon name="wrench" size={theme.size.iconMd} color={theme.c.primary600} />
            <View style={{ flex: 1, gap: theme.space.s1 }}>
              <Tx t="subheading">Diagnostics</Tx>
              <Tx t="caption" color={theme.c.ink600}>
                Set the computer&apos;s address and check that both services answer.
              </Tx>
            </View>
            <Icon name="chevron-right" size={theme.size.iconSm} color={theme.c.ink600} />
          </Row>
        </Card>
      </View>
    </Screen>
  );
}

/** The prototype's flat section: an uppercase eyebrow, then the rows. */
function Section({ title, children }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.s3 }}>
      <Tx t="label" color={theme.c.ink600}>{title.toUpperCase()}</Tx>
      {children}
    </View>
  );
}

function Mono({ label, value }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.s1 }}>
      <Tx t="label" color={theme.c.ink600}>{label}</Tx>
      <Tx t="caption" style={styles.mono}>{value}</Tx>
    </View>
  );
}

function Toggle({ title, note, value, onValueChange, disabled }) {
  const theme = useTheme();
  return (
    <Row gap={theme.space.s3} center>
      <View style={{ flex: 1, gap: theme.space.s1 }}>
        <Tx t="subheading" color={disabled ? theme.c.disabledFg : theme.c.ink900}>{title}</Tx>
        <Tx t="caption" color={theme.c.ink600}>{note}</Tx>
      </View>
      <Switch value={value} onValueChange={onValueChange} disabled={disabled} />
    </Row>
  );
}

const styles = {
  avatar: { alignItems: 'center', justifyContent: 'center' },
  mono: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
};
