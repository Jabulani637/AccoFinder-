import React, { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native';
import { router } from 'expo-router';
import { Button, Field, Header, Link, Notice, Screen, Tx } from '../../components/kit';
import * as Client from '../../api/client';
import { useArea, areaLabel } from '../../state/area';
import { useSession } from '../../state/session';
import { useTheme } from '../../theme';

const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value).trim());

/**
 * Hi-fi A4. Email and password is the only sign-in this screen offers: social providers are
 * switched off on the account service, so their buttons are not drawn at all.
 */
export default function Login() {
  const theme = useTheme();
  const session = useSession();
  const area = useArea();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState({});
  const [message, setMessage] = useState(null);
  const [resetNote, setResetNote] = useState(null);
  const [busy, setBusy] = useState(false);

  const emailOk = isEmail(email);
  const passwordOk = password.length >= 8;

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
    } finally {
      setBusy(false);
    }
  };

  const forgot = async () => {
    setErrors({});
    setMessage(null);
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

          {message ? <Notice tone="danger" title={message.code === 'invalid_credentials' ? 'Check the email or password' : 'Could not log in'}>{message.message}</Notice> : null}
          {message?.code === 'account_unverified' ? (
            <Button label="Enter your verification code" variant="secondary" onPress={() => router.push('/auth/verify')} />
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
          <Button label="Log in" busy={busy} disabled={!emailOk || !passwordOk} onPress={submit} />

          <View style={{ gap: theme.space.s3 }}>
            <Link label="Continue as guest" onPress={dismiss} />
            <Link label="New to AccoFinder? Create an account" onPress={() => router.replace('/auth/register')} />
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}
