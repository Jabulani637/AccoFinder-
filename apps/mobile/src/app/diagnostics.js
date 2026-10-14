import React, { useState } from 'react';
import { Platform, View } from 'react-native';
import { router } from 'expo-router';
import {
  Badge, Button, Card, Divider, Field, Header, Notice, Row, Screen, Tx,
} from '../components/kit';
import {
  api, clearHostOverride, discoveredHost, hostSource, portSource, setHostOverride,
} from '../api/config';
import { useSession } from '../state/session';
import { useTheme } from '../theme';

/**
 * Diagnostics: the screen that answers "why can't my phone see my PC?".
 *
 * Expo Go hands the app the dev server's LAN address, so discovery is automatic there —
 * but nowhere else, and a phone on the Wi-Fi cannot resolve `web.accofinder.localhost`
 * either. So this screen shows which host won and why, lets the device store its own
 * address, and probes both services with plain `fetch` so the answer is the network's,
 * not the app's. A failed probe prints the exact message React Native gave: a refused
 * connection and a timeout are different faults with different fixes.
 */
const PROBES = [
  {
    key: 'web',
    label: 'Web API',
    url: () => `${api.web}/api/health`,
    up: 'Listing search, listing pages, the bell and applications all read this service.',
    down: 'No listings: search and every listing page stay empty while this is down.',
  },
  {
    key: 'account',
    label: 'Account service',
    url: () => `${api.account}/api/health`,
    up: 'Sign-in, registration, verification and the session cookie live here.',
    down: 'You cannot sign in or verify. Browsing continues as a guest.',
  },
];

/** Long enough for a busy PC, short enough that a dead port is obvious inside a breath. */
const PROBE_TIMEOUT_MS = 8000;

const SESSION_STATE = {
  loading: { label: 'reading session', tone: 'neutral' },
  member: { label: 'signed in', tone: 'success' },
  guest: { label: 'guest', tone: 'neutral' },
  offline: { label: 'server not answering', tone: 'danger' },
};

export default function Diagnostics() {
  const theme = useTheme();
  const session = useSession();
  const [draft, setDraft] = useState(api.host);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const [checking, setChecking] = useState(false);
  const [results, setResults] = useState({});

  const state = SESSION_STATE[session.status] || SESSION_STATE.loading;

  const save = async () => {
    setSaving(true);
    try {
      const saved = await setHostOverride(draft);
      await session.refresh();
      setMessage(saved
        ? {
          tone: 'success',
          title: 'Address saved',
          body: api.deployed
            ? `This phone now talks to the deployed platform at ${api.host}: ${api.web} for the web API and ${api.account} for sign-in. If the checks still fail, that name's DNS or certificate is the problem, not the phone.`
            : `This phone now talks to ${api.host}. If the checks still fail, the PC or its firewall is the problem, not the address.`,
        }
        : { tone: 'warning', title: 'Override cleared', body: 'An empty field stores nothing, so the app is back on the address it found on its own.' });
    } catch (err) {
      setMessage({ tone: 'danger', title: 'Could not store the address', body: err.message });
    } finally {
      setSaving(false);
    }
  };

  const useWhatExpoFound = async () => {
    setSaving(true);
    try {
      await clearHostOverride();
      await session.refresh();
      setDraft(discoveredHost);
      setMessage(discoveredHost
        ? { tone: 'success', title: 'Back on the discovered address', body: `Expo handed over ${discoveredHost}, and that is what the app is using now.` }
        : { tone: 'warning', title: 'Nothing to fall back to', body: 'This build has no discovered address — Expo Go is the only thing that supplies one. Keep the override typed in instead.' });
    } catch (err) {
      setMessage({ tone: 'danger', title: 'Could not clear the override', body: err.message });
    } finally {
      setSaving(false);
    }
  };

  const runChecks = async () => {
    setChecking(true);
    const started = Date.now();
    const settled = await Promise.all(PROBES.map((probe) => probeOne(probe, started)));
    setResults(Object.fromEntries(settled.map((row) => [row.key, row])));
    setChecking(false);
  };

  return (
    <Screen
      padded={false}
      scroll={false}
      header={<Header title="Diagnostics" subtitle={api.ready ? api.host : 'no host resolved'} onBack={() => router.back()} />}
    >
      <View style={{ padding: theme.space.s4, gap: theme.space.s4 }}>
        <Notice tone="info" title="What this screen is for">
          {'A phone can only use AccoFinder if it can reach the services. On your Wi-Fi that means the computer running them, by its IP address; once the platform is deployed it means the domain, by name. Auto-discovery works in Expo Go, because the dev server URL already carries this machine\'s LAN address; a standalone build has nothing to discover, so it needs the value below.'}
        </Notice>

        <Card style={{ gap: theme.space.s3 }}>
          <Tx t="subheading">What this app is using</Tx>
          <Line label="Host" value={api.ready ? api.host : hostSource()} />
          <Line label="Source" value={hostSource()} />
          <Line label="Web API" value={api.ready ? api.web : 'no host'} />
          <Line label="Port from" value={portSource('web')} />
          <Line label="Account service" value={api.ready ? api.account : 'no host'} />
          <Line label="Port from" value={portSource('account')} />
          <Line label="Links point at" value={api.publicUrl || 'nothing yet'} />
          <Row gap={theme.space.s2} center wrap>
            <Tx t="caption" color={theme.c.ink600}>Session</Tx>
            <Badge label={state.label} tone={state.tone} />
          </Row>
          {session.error ? (
            <Tx t="caption" color={theme.c.danger700}>{session.error.message}</Tx>
          ) : null}
        </Card>

        <Card style={{ gap: theme.space.s3 }}>
          <Tx t="subheading">Tell this phone where AccoFinder is</Tx>
          <Field
            label="Computer's IP address, or the deployed domain"
            value={draft}
            onChangeText={setDraft}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder="192.168.0.18, or accofinder.co.za"
            hint="Either form works, and there is nothing else to set: an address on your Wi-Fi means one machine reached by port over http, while a domain means each service by name over https — the web API on the domain itself, sign-in on account.<domain>, the landlord portal on portal.<domain>. Stored on this device only. The session cookie is set for the host the phone used, so the services must all hang off the one address or the one domain."
          />
          <Button label="Save" busy={saving} disabled={!draft.trim()} onPress={save} />
          <Button label="Use what Expo found" variant="ghost" busy={saving} onPress={useWhatExpoFound} />
          <View style={{ gap: theme.space.s1 }}>
            <Tx t="label" color={theme.c.ink600}>Discovered by Expo Go</Tx>
            {discoveredHost ? (
              <Tx t="caption" style={styles.mono} selectable>{discoveredHost}</Tx>
            ) : (
              <Tx t="caption" color={theme.c.ink600}>
                Nothing. This build is not running under Expo Go, so there is no dev server address to copy.
              </Tx>
            )}
          </View>
          {message ? <Notice tone={message.tone} title={message.title}>{message.body}</Notice> : null}
        </Card>

        <Card style={{ gap: theme.space.s3 }}>
          <Tx t="subheading">Reachability</Tx>
          <Tx t="supporting" color={theme.c.ink600}>
            Each check is one plain request to that service&apos;s own health route. The service answers whether or not its database is up, so a green light here means the phone reached the process.
          </Tx>
          <Button label="Run checks" icon="refresh" busy={checking} disabled={!api.ready} onPress={runChecks} />
          {!api.ready ? (
            <Tx t="caption" color={theme.c.ink600}>Save an address first — there is nothing to probe yet.</Tx>
          ) : null}

          {PROBES.map((probe) => (
            results[probe.key] ? <ProbeCard key={probe.key} probe={probe} result={results[probe.key]} /> : null
          ))}
        </Card>

        <Divider />

        <Card style={{ gap: theme.space.s2 }}>
          <Tx t="subheading">If a check fails</Tx>
          {api.deployed ? (
            <Tx t="supporting" color={theme.c.ink600}>
              {'This build dials the deployed platform by name: '}{api.web}{' for the web API and '}
              {api.account}{' for the account service, each over https with no port to open. A '
              + 'failure is therefore about that name, not your PC — the DNS record has not '
              + 'propagated, the certificate is not bound yet, or the service has not been '
              + 'deployed. Nothing on this screen can fix that from a phone except typing the '
              + 'right domain above.'}
            </Tx>
          ) : (
            <>
              <Tx t="supporting" color={theme.c.ink600}>
                Both services have to be running on the same PC, started before the phone asks: the
                web API on port {api.ports.web} and the account service on port {api.ports.account}.
                The Expo dev server on 8081 is the third port involved, and it is already open to this
                phone — it is how this screen loaded at all.
              </Tx>
              <Tx t="supporting" color={theme.c.ink600}>
                A refused connection with the right address is normally Windows dropping the inbound
                port. Run tools/open-phone-port.cmd from the repository root on the PC and accept the
                User Account Control prompt: you open that rule yourself, and it allows only those two
                service ports, only to devices already on this Wi-Fi subnet.
              </Tx>
              <Tx t="caption" color={theme.c.ink600}>
                A PC that answers on its own address but not on the LAN IP is on a network Windows
                calls Public, which silently drops every inbound port.
              </Tx>
            </>
          )}
        </Card>
      </View>
    </Screen>
  );
}

function ProbeCard({ probe, result }) {
  const theme = useTheme();
  return (
    <Card style={{ gap: theme.space.s2 }}>
      <Row between gap={theme.space.s2} center>
        <Tx t="subheading" style={{ flex: 1 }}>{probe.label}</Tx>
        <Badge label={result.ok ? 'Answering' : 'No answer'} tone={result.ok ? 'success' : 'danger'} />
      </Row>
      <Tx t="caption" style={styles.mono}>{result.url}</Tx>
      <Tx t="caption" color={result.ok ? theme.c.ink600 : theme.c.danger700}>
        {result.ok
          ? `HTTP ${result.status} · ${result.ms} ms${result.detail ? ` · ${result.detail}` : ''}`
          : `${result.error} · after ${result.ms} ms`}
      </Tx>
      <Tx t="supporting" color={theme.c.ink600}>{result.ok ? probe.up : probe.down}</Tx>
    </Card>
  );
}

function Line({ label, value }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space.s1 }}>
      <Tx t="label" color={theme.c.ink600}>{label}</Tx>
      <Tx t="caption" style={styles.mono} selectable>{value}</Tx>
    </View>
  );
}

/**
 * One probe, no ApiError wrapper: this screen exists to report what the network said, so
 * it reads the raw response and the raw exception. `AbortError` is the timeout; anything
 * else is React Native's own message ("Network request failed" is a refused or dropped
 * connection), kept verbatim because the difference is the diagnosis.
 */
async function probeOne(probe, started) {
  const url = probe.url();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const body = await response.json().catch(() => null);
    return {
      key: probe.key,
      url,
      ok: response.ok,
      status: response.status,
      detail: body ? [body.status, body.service].filter(Boolean).join(' ') : null,
      error: null,
      ms: Date.now() - started,
    };
  } catch (err) {
    const timedOut = Boolean(err) && err.name === 'AbortError';
    return {
      key: probe.key,
      url,
      ok: false,
      status: null,
      detail: null,
      error: timedOut ? `No answer within ${PROBE_TIMEOUT_MS / 1000} s` : (err && err.message ? err.message : 'Network request failed'),
      ms: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
  }
}

const styles = {
  mono: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
};
