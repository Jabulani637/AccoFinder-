import React, { useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native';
import { router } from 'expo-router';
import { Button, Field, Header, Link, Notice, Screen, Tx } from '../../components/kit';
import { Icon } from '../../components/Icon';
import * as Client from '../../api/client';
import { useSession } from '../../state/session';
import { useTheme } from '../../theme';

/** The same four rules the identity service applies, so the tick means "this will pass". */
const isName = (value) => { const v = value.trim(); return v.length >= 2 && v.length <= 120; };
const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value).trim());
const isPhone = (value) => /^\+?[0-9][0-9\s\-()]{5,19}$/.test(String(value).trim());
const isPassword = (value) => value.length >= 8 && value.length <= 200;

/** 0-3, computed here on the phone: length first, then mixed classes. Nothing is sent. */
function strengthOf(value) {
  const v = String(value);
  if (v.length < 6) return 0;
  let score = 1;
  if (/[0-9]/.test(v) && /[a-zA-Z]/.test(v)) score += 1;
  if (v.length >= 12 || /[^A-Za-z0-9]/.test(v)) score += 1;
  return Math.min(score, 3);
}

const STRENGTH_WORDS = ['', 'Weak', 'Fair', 'Strong'];

/**
 * Hi-fi A5. The app is the seeker app, so the role is fixed rather than asked. A 409 from a
 * taken email or number is answered with the door that exists for that member — sign in —
 * rather than only a sentence.
 */
export default function Register() {
  const theme = useTheme();
  const session = useSession();
  const [form, setForm] = useState({ full_name: '', phone: '', email: '', password: '' });
  const [agreed, setAgreed] = useState(false);
  const [errors, setErrors] = useState({});
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);

  const set = (key) => (value) => { setForm((f) => ({ ...f, [key]: value })); setErrors((e) => ({ ...e, [key]: undefined })); };

  const ok = {
    full_name: isName(form.full_name),
    phone: form.phone.trim() === '' || isPhone(form.phone),
    email: isEmail(form.email),
    password: isPassword(form.password),
  };
  const ready = ok.full_name && ok.phone && ok.email && ok.password;
  const strength = strengthOf(form.password);

  const submit = async () => {
    setBusy(true);
    setErrors({});
    setMessage(null);
    try {
      const result = await Client.register({
        full_name: form.full_name.trim(),
        email: form.email.trim().toLowerCase(),
        phone: form.phone.trim(),
        password: form.password,
        role: 'seeker',
      });
      const params = {
        email: form.email.trim(),
        phone: form.phone.trim(),
        dev_codes: JSON.stringify(result.verification?.dev_codes || {}),
        // The code screen counts down the service's own resend window rather than a number
        // picked at build time; register() reports it, so the wait starts here.
        cooldown: String(result.verification?.cooldown_seconds || ''),
      };
      if (result.verification?.required) {
        router.push({ pathname: '/auth/verify', params });
        return;
      }
      // Registration does not mint a session; the member has to log in to get one.
      await session.signIn(form.email.trim(), form.password);
      router.replace('/(tabs)');
    } catch (err) {
      setErrors(err.fieldErrors || {});
      setMessage(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      padded={false}
      scroll={false}
      header={<Header left title="Create your account" onBack={() => router.back()} />}
    >
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView
          contentContainerStyle={{ padding: theme.space.s5, gap: theme.space.s4 }}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {message?.code === 'email_taken' || message?.code === 'phone_taken' ? (
            <Notice
              tone="warning"
              title={message.code === 'email_taken' ? 'That email already has an account' : 'That number is already registered'}
              action={message.code === 'email_taken' ? (
                <Button
                  label="Log in with that email"
                  variant="secondary"
                  onPress={() => router.replace({ pathname: '/auth/login', params: { email: form.email.trim() } })}
                />
              ) : null}
            >
              {message.code === 'email_taken'
                ? `${message.message} Log in with it, or use a different address if this account is not yours.`
                : `${message.message} Use a different number, or sign in to the account that has it.`}
            </Notice>
          ) : message ? (
            <Notice tone="danger" title="Could not create the account">{message.message}</Notice>
          ) : null}

          <Field
            label="Full name"
            value={form.full_name}
            onChangeText={set('full_name')}
            error={errors.full_name}
            valid={ok.full_name}
            iconRight={ok.full_name ? 'check' : null}
            autoComplete="name"
            placeholder="Thabo Daluzu"
          />
          <Field
            label="Mobile number"
            value={form.phone}
            onChangeText={set('phone')}
            error={errors.phone}
            valid={form.phone.trim() !== '' && ok.phone}
            iconRight={form.phone.trim() !== '' && ok.phone ? 'check' : null}
            keyboardType="phone-pad"
            autoComplete="tel"
            placeholder="082 555 0148"
            hint="We text your application updates here."
          />
          <Field
            label="Email address"
            value={form.email}
            onChangeText={set('email')}
            error={errors.email}
            valid={ok.email}
            iconRight={ok.email ? 'check' : null}
            keyboardType="email-address"
            autoCapitalize="none"
            autoComplete="username"
            placeholder="you@example.com"
            hint="We only use it for your application receipts."
          />
          <View style={{ gap: theme.space.s1 }}>
            <Field
              label="Password"
              value={form.password}
              onChangeText={set('password')}
              error={errors.password}
              secureTextEntry
              autoComplete="new-password"
              placeholder="At least 8 characters"
            />
            <View style={{ flexDirection: 'row', gap: theme.space.s2 }}>
              {[1, 2, 3].map((segment) => (
                <View
                  key={segment}
                  style={{
                    flex: 1,
                    height: theme.space.s1,
                    borderRadius: theme.radius.radiusFull,
                    backgroundColor: strength >= segment
                      ? [theme.c.danger700, theme.c.warning700, theme.c.success700][strength - 1]
                      : theme.c.borderSubtle,
                  }}
                />
              ))}
            </View>
            <Tx t="caption" color={theme.c.ink600}>
              {strength ? `That is a ${STRENGTH_WORDS[strength].toLowerCase()} password.` : 'Strength shows after 6 characters.'}
            </Tx>
          </View>

          <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: agreed }} onPress={() => setAgreed(!agreed)} style={{ flexDirection: 'row', gap: theme.space.s2, alignItems: 'flex-start' }}>
            <View style={[styles.box, { width: theme.size.checkbox, height: theme.size.checkbox, borderRadius: theme.radius.radiusSm, borderColor: agreed ? theme.c.primary600 : theme.c.borderControl, backgroundColor: agreed ? theme.c.primary600 : theme.c.surface }]}>
              {agreed ? <Icon name="check" size={theme.size.iconSm} color={theme.c.onPrimary} strokeWidth={3} /> : null}
            </View>
            <Tx t="supporting" color={theme.c.ink700} style={{ flex: 1 }}>
              I agree to the AccoFinder terms of use and privacy notice.
            </Tx>
          </Pressable>

          <Button label="Send me a code" busy={busy} disabled={!ready || !agreed} onPress={submit} />

          <Link label="Already have an account? Log in" onPress={() => router.replace('/auth/login')} />
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = {
  box: { borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
};
