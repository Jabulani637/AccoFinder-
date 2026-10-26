import React, { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, TextInput, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Button, Field, Header, Link, Notice, Screen, Tx } from '../../components/kit';
import * as Client from '../../api/client';
import { useSession } from '../../state/session';
import { useTheme } from '../../theme';

const LENGTH = 6;
const EMPTY = ['', '', '', '', '', ''];

/** 0:28 — the countdown the prototype prints. */
function clock(seconds) {
  const left = Math.max(0, Number(seconds) || 0);
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

/**
 * Hi-fi A6 — a code is confirmed before any session exists. The resend countdown is the
 * service's number, not one invented here: /api/register and /api/verify/resend both answer
 * cooldown_seconds, and a 429 answers retry_after.
 */
export default function Verify() {
  const theme = useTheme();
  const params = useLocalSearchParams();
  const session = useSession();
  const [email, setEmail] = useState(String(params.email || ''));
  const [digits, setDigits] = useState(EMPTY);
  const [focused, setFocused] = useState(0);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [seconds, setSeconds] = useState(() => Math.max(0, Number(params.cooldown) || 0));
  const [devCodes, setDevCodes] = useState(() => {
    try { return JSON.parse(String(params.dev_codes || '{}')); } catch { return {}; }
  });
  const boxes = useRef([]);
  const timer = useRef(null);
  const phone = String(params.phone || '');

  const code = digits.join('');

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (seconds <= 0) return;
    timer.current = setTimeout(() => setSeconds((s) => s - 1), 1000);
    return () => clearTimeout(timer.current);
  }, [seconds]);

  const fill = (index, text) => {
    const clean = String(text).replace(/\D/g, '');
    if (clean.length > 1) {
      const pasted = clean.slice(0, LENGTH).padEnd(LENGTH, ' ').split('').map((ch) => (ch === ' ' ? '' : ch));
      setDigits(pasted);
      boxes.current[Math.min(clean.length, LENGTH - 1)]?.focus();
      return;
    }
    setDigits((prev) => {
      const next = prev.slice();
      next[index] = clean;
      return next;
    });
    if (clean && index < LENGTH - 1) boxes.current[index + 1]?.focus();
  };

  const back = (index) => {
    if (index > 0) boxes.current[index - 1]?.focus();
  };

  const clear = () => {
    setDigits(EMPTY);
    boxes.current[0]?.focus();
  };

  const resend = async () => {
    setError(null);
    if (!email.trim() || seconds > 0) return;
    try {
      const result = await Client.resendCode({ email: email.trim().toLowerCase() });
      if (result.dev_codes) setDevCodes(result.dev_codes);
      // The service owns the resend window, so it says how long this wait is. Printing a
      // countdown it did not hand over would promise a wait that is not there — and let a
      // member who asked twice beat a clock that was never real.
      setSeconds(Number(result.cooldown_seconds) || 60);
    } catch (err) {
      if (err.retryAfter > 0) {
        // 429 with the seconds left on the server's own clock; the line below says the same.
        setSeconds(err.retryAfter);

        return;
      }
      setError(err);
    }
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await Client.verifyCode({ email: email.trim().toLowerCase(), code: code.trim() });
      if (result.user) {
        await session.afterVerification();
        router.replace('/(tabs)');
        return;
      }
      // Some answers carry no user, so re-read the session the service just minted.
      await session.refresh();
      router.replace('/(tabs)');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      padded={false}
      scroll={false}
      header={(
        <Header
          title=""
          onBack={() => router.back()}
          right={<Link label="Change number" onPress={() => router.replace('/auth/register')} />}
        />
      )}
    >
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <View style={{ padding: theme.space.s5, gap: theme.space.s4 }}>
          <View style={{ gap: theme.space.s2 }}>
            <Tx t="label" color={theme.c.ink600} style={styles.center}>STEP 2 OF 2</Tx>
            <Tx t="title" style={styles.center}>Enter your 6-digit code</Tx>
            <Tx t="supporting" color={theme.c.ink600} style={styles.center}>
              {phone
                ? `We texted a code to ${phone}.`
                : email
                  ? `We sent a code to ${email}.`
                  : 'Enter the address on the account and we will send a code.'}
            </Tx>
          </View>

          {error ? (
            <Notice tone="danger" title={
              error.code === 'invalid_code' ? 'That code is not right'
                : error.code === 'too_many_attempts' ? 'Too many wrong codes'
                  : 'Could not verify'
            }>
              {error.message}
            </Notice>
          ) : null}
          {Object.keys(devCodes).length ? (
            <Notice tone="info" title="Development codes">
              {'This identity service is configured to print its codes, so they are listed here too:'}
              {'\n'}
              {Object.entries(devCodes).map(([channel, value]) => `${channel}: ${value}`).join('\n')}
            </Notice>
          ) : null}

          {!email ? (
            <Field label="Email address" value={email} onChangeText={(v) => { setEmail(v); setError(null); }} keyboardType="email-address" autoCapitalize="none" />
          ) : null}

          <View style={{ flexDirection: 'row', gap: theme.space.s2 }}>
            {digits.map((value, index) => (
              <TextInput
                key={index}
                ref={(node) => { boxes.current[index] = node; }}
                value={value}
                onChangeText={(text) => fill(index, text)}
                onKeyPress={(event) => { if (event.nativeEvent.key === 'Backspace' && !value) back(index); }}
                onFocus={() => setFocused(index)}
                keyboardType="number-pad"
                maxLength={1}
                autoFocus={index === 0}
                selectTextOnFocus
                autoComplete="sms-otp"
                textContentType="oneTimeCode"
                accessibilityLabel={`Digit ${index + 1}`}
                placeholder="-"
                style={[
                  styles.box,
                  {
                    flex: 1,
                    height: theme.size.inputHeight + theme.space.s2,
                    borderRadius: theme.radius.radiusControl,
                    borderWidth: focused === index ? 2 : 1,
                    borderColor: focused === index ? theme.c.primary600 : theme.c.borderSubtle,
                    backgroundColor: theme.c.surface,
                    color: theme.c.ink900,
                    ...theme.type.title,
                    textAlign: 'center',
                    paddingVertical: theme.space.s1,
                  },
                ]}
              />
            ))}
          </View>

          <Tx t="caption" color={theme.c.ink600} style={styles.center}>
            Auto-advances as you type. Paste fills all six.
          </Tx>

          <Button label="Verify" busy={busy} disabled={code.length !== LENGTH} onPress={submit} />

          {seconds > 0 ? (
            <Tx t="supporting" color={theme.c.ink600} style={styles.center}>
              {`Resend code in ${clock(seconds)}`}
            </Tx>
          ) : (
            <View style={{ alignItems: 'center', gap: theme.space.s2 }}>
              <Link label="Resend code" onPress={resend} disabled={!email.trim()} />
              <Link label="Start over" onPress={clear} />
            </View>
          )}
        </View>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = {
  center: { textAlign: 'center' },
  box: { borderWidth: 1 },
};
