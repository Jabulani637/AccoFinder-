import React, { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Button, Field, Header, Link, Notice, Screen, Tx } from '../../components/kit';
import * as Client from '../../api/client';
import { useArea, areaLabel } from '../../state/area';
import { useSession } from '../../state/session';
import { useTheme } from '../../theme';

const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value).trim());

/** 0:28 — the countdown the prototype prints. */
function clock(seconds) {
  const left = Math.max(0, Number(seconds) || 0);
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

/**
 * Hi-fi A4. Email and password is the only sign-in this screen offers: social providers are
 * switched off on the account service, so their buttons are not drawn at all.
 * A refusal is not a dead end here. /api/login answers a pending account with the door that
 * finishes the job and a throttle with the seconds left on its clock (retry_after), so this
 * screen counts down what the service measured instead of letting the member spend their
 * remaining tries on a paste of the same password.
 */
export default function Login() {
  const theme = useTheme();
  const session = useSession();
  const area = useArea();
  const params = useLocalSearchParams();
  const [email, setEmail] = useState(String(params.email || ''));
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState({});
  const [message, setMessage] = useState(null);
  const [resetNote, setResetNote] = useState(null);
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(0);
  const tick = useRef(null);

  const emailOk = isEmail(email);
  const passwordOk = password.length >= 8;

  useEffect(() => () => clearTimeout(tick.current), []);
  useEffect(() => {
    if (wait <= 0) return undefined;
    tick.current = setTimeout(() => setWait((s) => s - 1), 1000);
    return () => clearTimeout(tick.current);
  }, [wait]);

  const dismiss = () => {
    if (typeof router.canGoBack === 'function' && router.canGoBack()) { router.back(); return; }
    router.replace('/(tabs)');
  };

  const submit = async () => {
    setBusy(true);
    setErrors({});
    setMessage(null);
    try {
      const user = await session.signIn(email.trim(), password);
      if (!user.is_verified) {
        router.replace({ pathname: '/auth/verify', params: { email: email.trim() } });
        return;
      }
      dismiss();
    } catch (err) {
      setErrors(err.fieldErrors || {});
      setMessage(err);
      // The block is the server's, so its clock is the one to show and to obey here.
      setWait(err.retryAfter > 0 ? err.retryAfter : 0);
    } finally {
      setBusy(false);
    }
  };

  const forgot = async () => {
    setErrors({});
    setMessage(null);
    setWait(0);
    try {
      await Client.forgotPassword({ email: email.trim().toLowerCase() });
      setResetNote('If that address has an account, a reset link is on its way. Open it in a browser on this phone.');
    } catch (err) {
      setMessage(err);
    }
  };

  return (
    <Screen
      padded={false}
      scroll={false}
      header={(
        <Header
          left
          title="Log in"
          onBack={() => router.back()}
          right={<Link label="Create account" onPress={() => router.replace('/auth/register')} />}
        />
      )}
    >
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView
          contentContainerStyle={{ padding: theme.space.s5, gap: theme.space.s4 }}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View style={{ gap: theme.space.s2 }}>
            <Tx t="title">Welcome back</Tx>
            <Tx t="supporting" color={theme.c.ink600}>
              {'Looking for a place · '}
              {areaLabel(area)}
            </Tx>
          </View>

          {message?.code === 'account_unverified' ? (
            <Notice
              tone="warning"
              title="Confirm your account first"
              action={(
                <Button
                  label="Enter your verification code"
                  variant="secondary"
                  onPress={() => router.push({ pathname: '/auth/verify', params: { email: email.trim() } })}
                />
              )}
            >
              {message.message}
            </Notice>
          ) : wait > 0 ? (
            <Notice tone="warning" title="Too many wrong passwords">
              {`${message?.message || 'Sign-in for this address is briefly paused.'} Try again in ${clock(wait)}.`}
            </Notice>
          ) : message ? (
            <Notice
              tone="danger"
              title={
                message.code === 'invalid_credentials' ? 'Check the email or password'
                  : message.code === 'account_suspended' ? 'Account suspended'
                    : 'Could not log in'
              }
            >
              {message.message}
            </Notice>
          ) : null}
          {resetNote ? <Notice tone="success" title="Reset link sent">{resetNote}</Notice> : null}

          <Field
            label="Email address"
            value={email}
            onChangeText={setEmail}
            error={errors.email}
            valid={emailOk}
            iconRight={emailOk ? 'check' : null}
            keyboardType="email-address"
            autoCapitalize="none"
            autoComplete="username"
            placeholder="you@example.com"
            hint="We only use it for your application receipts."
          />
          <Field
            label="Password"
            value={password}
            onChangeText={setPassword}
            error={errors.password}
            valid={passwordOk}
            iconRight={passwordOk ? 'check' : null}
            secureTextEntry
            autoComplete="password"
            placeholder="At least 8 characters"
            hint="Must be at least 8 characters."
            onSubmitEditing={submit}
          />

          <Link label="Forgot password?" onPress={forgot} disabled={!emailOk} />
          <Button label="Log in" busy={busy} disabled={!emailOk || !passwordOk || wait > 0} onPress={submit} />

          <View style={{ gap: theme.space.s3 }}>
            <Link label="Continue as guest" onPress={dismiss} />
            <Link label="New to AccoFinder? Create an account" onPress={() => router.replace('/auth/register')} />
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}
